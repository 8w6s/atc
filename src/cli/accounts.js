#!/usr/bin/env node

/**
 * Account Management CLI
 *
 * Interactive CLI for adding and managing Google accounts
 * for the Antigravity Claude Proxy.
 *
 * Usage:
 *   node src/cli/accounts.js          # Interactive mode
 *   node src/cli/accounts.js add      # Add new account(s)
 *   node src/cli/accounts.js list     # List all accounts
 *   node src/cli/accounts.js clear    # Remove all accounts
 *
 * Storage goes through account-manager/storage.js (atomic, 0600) via the
 * strict wrappers in terminal-manager.js: a corrupt accounts.json aborts
 * with a backup instead of being overwritten, every save reloads first and
 * applies by email, and all account fields (enabled/isInvalid/verifyUrl/
 * subscription/quota/manual apiKey/source) plus settings/activeIndex are
 * preserved.
 */
import '../utils/proxy.js';
import { createInterface } from 'readline/promises';
import { stdin, stdout } from 'process';
import { fileURLToPath } from 'url';
import { resolve } from 'path';
import { realpathSync } from 'fs';
import net from 'net';
import { ACCOUNT_CONFIG_PATH, MAX_ACCOUNTS } from '../constants.js';
import { config } from '../config.js';
import {
    getAuthorizationUrl,
    prepareOAuthLogin,
    completeOAuthFlow,
    refreshAccessToken,
    getUserEmail,
    extractCodeFromInput
} from '../auth/oauth.js';
import { openBrowser, activeIndexAfterRemoval } from './safe-fs.js';
import {
    getProxyPort,
    isAtcHealthPayload,
    loadAccountsStrict,
    saveAccountsPreserving,
    applyLoginResult,
    validateOAuthState,
    classifyProbeError,
    isAccountEnabled
} from './terminal-manager.js';

/**
 * Probe the proxy port on 127.0.0.1 (never "localhost", which may resolve
 * to ::1 while the daemon binds IPv4).
 * Returns:
 *  - { state: 'free' }                       nothing listening
 *  - { state: 'atc', health }                verified atc daemon (/health
 *                                            carries pid + capabilities)
 *  - { state: 'foreign' }                    port occupied by another app
 *  - { state: 'unverified', health }         answered like atc but without
 *                                            pid/capabilities (e.g. apiKey
 *                                            mismatch on control endpoint)
 */
export async function probeProxyPort(port = getProxyPort()) {
    const occupied = await new Promise((resolve) => {
        const socket = new net.Socket();
        socket.setTimeout(1000);
        socket.on('connect', () => { socket.destroy(); resolve(true); });
        socket.on('timeout', () => { socket.destroy(); resolve(false); });
        socket.on('error', () => { socket.destroy(); resolve(false); });
        socket.connect(port, '127.0.0.1');
    });
    if (!occupied) return { state: 'free', port };

    try {
        const headers = {};
        if (config?.apiKey) {
            headers['x-api-key'] = config.apiKey;
            headers.Authorization = `Bearer ${config.apiKey}`;
        }
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
            headers,
            signal: AbortSignal.timeout(2000)
        });
        const health = await res.json().catch(() => null);
        if (res.ok && isAtcHealthPayload(health)) return { state: 'atc', port, health };
        if (res.ok && health?.status === 'ok') return { state: 'unverified', port, health };
        return { state: 'foreign', port };
    } catch {
        return { state: 'foreign', port };
    }
}

/**
 * Enforce that the atc server is stopped before mutating accounts directly.
 * A foreign app on the port is reported clearly and does not block account
 * management; a verified atc daemon does.
 * Returns true when it is safe to proceed.
 */
async function ensureServerStopped() {
    const probe = await probeProxyPort();
    if (probe.state === 'atc') {
        console.error(`
\x1b[31mError: atc proxy server is currently running on 127.0.0.1:${probe.port} (pid ${probe.health.pid}).\x1b[0m

Please stop the server before adding or managing accounts here,
so the daemon cannot overwrite your changes.
`);
        return false;
    }
    if (probe.state === 'unverified') {
        console.error(`
\x1b[31mError: something on 127.0.0.1:${probe.port} answers /health like atc but could not be verified\x1b[0m
(no pid/capabilities — possibly an apiKey mismatch). Stop it or fix the
apiKey in config.json before managing accounts here.
`);
        return false;
    }
    if (probe.state === 'foreign') {
        console.log(
            `\n\x1b[33m⚠ Port ${probe.port} is occupied by another application (not atc). ` +
            `Continuing: account changes are saved to disk and apply when atc next starts.\x1b[0m`
        );
    }
    return true;
}

/**
 * Line reader with an internal queue: lines that arrive while we await
 * something else (server probe, disk load) are buffered instead of being
 * swallowed by readline, which matters for piped stdin. EOF resolves null
 * so callers abort instead of hanging or defaulting into an OAuth flow.
 */
function createRL() {
    const rl = createInterface({ input: stdin, output: stdout });
    const queue = [];
    const waiters = [];
    let closed = false;
    rl.on('line', (line) => {
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else queue.push(line);
    });
    rl.on('close', () => {
        closed = true;
        while (waiters.length) waiters.shift()(null);
    });
    return {
        question(prompt) {
            stdout.write(prompt);
            if (queue.length) return Promise.resolve(queue.shift());
            if (closed) return Promise.resolve(null);
            return new Promise((resolve) => waiters.push(resolve));
        },
        close() { rl.close(); }
    };
}

async function ask(rl, prompt) {
    const answer = await rl.question(prompt);
    if (answer === null) throw new Error('Input closed before an answer was given; aborting.');
    return answer;
}

function displayAccounts(accounts) {
    if (accounts.length === 0) {
        console.log('\nNo accounts configured.');
        return;
    }
    console.log(`\n${accounts.length} account(s) saved:`);
    accounts.forEach((acc, i) => {
        const tags = [];
        if (!isAccountEnabled(acc)) tags.push('disabled');
        if (acc.isInvalid) tags.push('invalid');
        if (acc.source && acc.source !== 'oauth') tags.push(acc.source);
        const hasActiveLimit = Object.values(acc.modelRateLimits || {}).some(
            limit => limit.isRateLimited && limit.resetTime > Date.now()
        );
        if (hasActiveLimit) tags.push('rate-limited');
        console.log(`  ${i + 1}. ${acc.email}${tags.length ? ` (${tags.join(', ')})` : ''}`);
    });
}

/**
 * Persist an OAuth result: reload immediately before saving and apply by
 * email, so concurrent changes are honoured. An existing account keeps its
 * enabled state unless the user explicitly confirmed re-enabling it.
 * With freshStart, the pool is replaced only after a successful login.
 */
async function persistLoginResult(result, { freshStart = false, enableExisting = false } = {}) {
    const fresh = await loadAccountsStrict();
    const base = freshStart ? [] : fresh.accounts;
    const applied = applyLoginResult(base, result, { enableExisting });
    if (!applied.ok) {
        console.error(`\n✗ ${applied.error}`);
        return applied;
    }
    const activeIndex = freshStart
        ? 0
        : Math.min(fresh.activeIndex || 0, Math.max(0, applied.accounts.length - 1));
    await saveAccountsPreserving(applied.accounts, fresh.settings, activeIndex);
    console.log(
        applied.action === 'updated'
            ? `\n✓ Updated existing account ${applied.email}${applied.enabled ? '' : ' (still disabled)'}`
            : `\n✓ Successfully authenticated: ${applied.email}`
    );
    console.log(`✓ Saved ${applied.accounts.length} account(s) to ${ACCOUNT_CONFIG_PATH}`);
    return applied;
}

/** Ask before re-enabling a disabled account that just re-logged in. */
async function maybeConfirmEnable(rl, result) {
    const { accounts } = await loadAccountsStrict();
    const existing = accounts.find(
        (a) => String(a.email || '').toLowerCase() === String(result.email || '').toLowerCase()
    );
    if (!existing || isAccountEnabled(existing)) return false;
    const answer = await ask(rl, 
        `\nAccount ${existing.email} is currently disabled. Re-enable it? [y/N]: `
    );
    return answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes';
}

async function addAccount() {
    console.log('\n=== Add Google Account ===\n');
    const rawTimeout = Number(config?.loginTimeoutSec);
    const loginTimeoutSec = Number.isInteger(rawTimeout) && rawTimeout > 0 ? rawTimeout : 120;
    const timeoutDesc = loginTimeoutSec >= 60 && loginTimeoutSec % 60 === 0
        ? `${loginTimeoutSec / 60}m`
        : `${loginTimeoutSec}s`;

    // Bind the callback server FIRST (prepareOAuthLogin), so the auth URL
    // carries the redirect_uri of the port actually bound — including a
    // fallback port when the primary is occupied. The callback server
    // validates `state` against the value issued here.
    let login;
    try {
        login = await prepareOAuthLogin({ timeoutMs: loginTimeoutSec * 1000 });
    } catch (error) {
        console.error(`\n✗ ${error.message}`);
        return null;
    }
    const { url, verifier, redirectUri, promise } = login;

    console.log('Opening browser for Google sign-in...');
    console.log('(If browser does not open, copy this URL manually)\n');
    console.log(`   ${url}\n`);
    if (!openBrowser(url)) {
        console.log('⚠ Could not open browser automatically. Open the URL above manually.');
    }
    console.log(`Waiting for authentication on localhost:${login.port} (timeout: ${timeoutDesc})...\n`);

    try {
        const code = await promise;
        console.log('Received authorization code. Exchanging for tokens...');
        return await completeOAuthFlow(code, verifier, redirectUri);
    } catch (error) {
        console.error(`\n✗ Authentication failed: ${error.message}`);
        return null;
    }
}

async function addAccountNoBrowser(rl) {
    // Manual flow: no local callback server, auth URL uses the primary
    // redirect_uri and exchange uses that same default URI.
    console.log('\n=== Add Google Account (No-Browser Mode) ===\n');
    let url, verifier, state;
    try {
        ({ url, verifier, state } = getAuthorizationUrl());
    } catch (error) {
        console.error(`\n✗ ${error.message}`);
        return null;
    }

    console.log('Copy the following URL and open it in a browser on another device:\n');
    console.log(`   ${url}\n`);
    console.log('After signing in, you will be redirected to a localhost URL.');
    console.log('Copy the ENTIRE redirect URL (it contains the state parameter we must validate).\n');

    const input = await ask(rl, 'Paste the callback URL: ');

    try {
        const { code, state: extractedState } = extractCodeFromInput(input);
        validateOAuthState(extractedState, state);
        console.log('\nExchanging authorization code for tokens...');
        return await completeOAuthFlow(code, verifier);
    } catch (error) {
        console.error(`\n✗ Authentication failed: ${error.message}`);
        return null;
    }
}

async function interactiveRemove(rl) {
    while (true) {
        const { accounts } = await loadAccountsStrict();
        if (accounts.length === 0) {
            console.log('\nNo accounts to remove.');
            return;
        }
        displayAccounts(accounts);
        console.log('\nEnter account number to remove (or 0 to cancel)');

        const answer = (await ask(rl, '> ')).trim();
        if (!/^\d+$/.test(answer)) {
            console.log('\n❌ Invalid selection (enter a whole number).');
            continue;
        }
        const index = Number(answer);
        if (index === 0) return;
        if (index > accounts.length) {
            console.log('\n❌ Invalid selection.');
            continue;
        }

        const target = accounts[index - 1];
        const confirm = await ask(rl, `\nAre you sure you want to remove ${target.email}? [y/N]: `);
        if (confirm.trim().toLowerCase() === 'y' || confirm.trim().toLowerCase() === 'yes') {
            // Reload and remove by email: the list may have changed meanwhile.
            const fresh = await loadAccountsStrict();
            const freshIdx = fresh.accounts.findIndex(
                (a) => String(a.email || '').toLowerCase() === String(target.email).toLowerCase()
            );
            if (freshIdx === -1) {
                console.log(`\n⚠ ${target.email} was already removed.`);
            } else {
                fresh.accounts.splice(freshIdx, 1);
                const activeIndex = activeIndexAfterRemoval(
                    fresh.activeIndex, freshIdx, fresh.accounts.length
                );
                await saveAccountsPreserving(fresh.accounts, fresh.settings, activeIndex);
                console.log(`\n✓ Removed ${target.email}`);
            }
        } else {
            console.log('\nCancelled.');
        }

        const removeMore = await ask(rl, '\nRemove another account? [y/N]: ');
        if (removeMore.trim().toLowerCase() !== 'y') break;
    }
}

async function interactiveAdd(rl, noBrowser = false) {
    if (noBrowser) {
        console.log('\n📋 No-browser mode: You will manually paste the callback URL.\n');
    }

    const { accounts } = await loadAccountsStrict();
    let freshStart = false;

    if (accounts.length > 0) {
        displayAccounts(accounts);
        const choice = await ask(rl, '\n(a)dd new, (r)emove existing, (f)resh start, or (e)xit? [a/r/f/e]: ');
        const c = choice.trim().toLowerCase();

        if (c === 'r') {
            await interactiveRemove(rl);
            return;
        } else if (c === 'f') {
            const confirm = await ask(rl, 
                `\nFresh start replaces all ${accounts.length} existing account(s) after a successful login. Continue? [y/N]: `
            );
            if (confirm.trim().toLowerCase() !== 'y' && confirm.trim().toLowerCase() !== 'yes') {
                console.log('\nCancelled.');
                return;
            }
            freshStart = true;
        } else if (c === 'a') {
            console.log('\nAdding to existing accounts.');
        } else if (c === 'e') {
            console.log('\nExiting...');
            return;
        } else {
            console.log('\nInvalid choice, defaulting to add.');
        }
    }

    if (!freshStart && accounts.length >= MAX_ACCOUNTS) {
        console.log(
            `\n⚠ Maximum of ${MAX_ACCOUNTS} accounts reached; ` +
            'only re-login of an existing account can be saved.'
        );
    }

    const result = noBrowser
        ? await addAccountNoBrowser(rl)
        : await addAccount();

    if (!result) {
        // Failed/cancelled login: disk is left exactly as it was
        // (in particular a fresh start does NOT wipe the pool).
        console.log('\nNo changes saved.');
        process.exitCode = 1;
        return;
    }

    const enableExisting = freshStart ? false : await maybeConfirmEnable(rl, result);
    const applied = await persistLoginResult(result, { freshStart, enableExisting });
    if (!applied.ok) {
        process.exitCode = 1;
        return;
    }

    const after = await loadAccountsStrict();
    displayAccounts(after.accounts);
    console.log('\nTo add more accounts, run this command again.');
}

async function listAccounts() {
    const { accounts } = await loadAccountsStrict();
    displayAccounts(accounts);
    if (accounts.length > 0) {
        console.log(`\nConfig file: ${ACCOUNT_CONFIG_PATH}`);
    }
}

async function clearAccounts(rl) {
    const { accounts } = await loadAccountsStrict();
    if (accounts.length === 0) {
        console.log('No accounts to clear.');
        return;
    }
    displayAccounts(accounts);
    const confirm = await ask(rl, '\nAre you sure you want to remove all accounts? [y/N]: ');
    if (confirm.trim().toLowerCase() === 'y' || confirm.trim().toLowerCase() === 'yes') {
        // Reload so settings survive; only the account list is cleared.
        const fresh = await loadAccountsStrict();
        await saveAccountsPreserving([], fresh.settings, 0);
        console.log('All accounts removed.');
    } else {
        console.log('Cancelled.');
    }
}

/**
 * Verify accounts (test refresh tokens). Read-only: a transient network
 * failure is reported as such and never marks an account invalid here.
 */
async function verifyAccounts() {
    const { accounts } = await loadAccountsStrict();
    if (accounts.length === 0) {
        console.log('No accounts to verify.');
        return;
    }
    console.log('\nVerifying accounts...\n');
    let failures = 0;
    for (const account of accounts) {
        if (!account.refreshToken) {
            const why = account.source === 'manual' || account.apiKey
                ? 'manual API-key account'
                : account.source === 'database'
                    ? 'database account'
                    : 'no refresh token';
            console.log(`  – ${account.email} - SKIPPED (${why})`);
            continue;
        }
        try {
            const tokens = await refreshAccessToken(account.refreshToken);
            const email = await getUserEmail(tokens.accessToken);
            console.log(`  ✓ ${email} - OK`);
        } catch (error) {
            failures++;
            const kind = classifyProbeError(error);
            console.log(
                `  ✗ ${account.email} - ${error.message}` +
                (kind === 'transient' ? ' (temporary failure, account not marked invalid)' : '')
            );
        }
    }
    if (failures > 0) process.exitCode = 1;
}

async function main() {
    const args = process.argv.slice(2);
    const command = args[0] || 'add';
    const noBrowser = args.includes('--no-browser');

    console.log('╔════════════════════════════════════════╗');
    console.log('║        atc Account Manager             ║');
    console.log('║   Use --no-browser for headless mode   ║');
    console.log('╚════════════════════════════════════════╝');

    const rl = createRL();
    try {
        switch (command) {
            case 'add':
                if (!(await ensureServerStopped())) { process.exitCode = 1; break; }
                await interactiveAdd(rl, noBrowser);
                break;
            case 'list':
                await listAccounts();
                break;
            case 'clear':
                if (!(await ensureServerStopped())) { process.exitCode = 1; break; }
                await clearAccounts(rl);
                break;
            case 'verify':
                await verifyAccounts();
                break;
            case 'help':
                console.log('\nUsage:');
                console.log('  node src/cli/accounts.js add     Add new account(s)');
                console.log('  node src/cli/accounts.js list    List all accounts');
                console.log('  node src/cli/accounts.js verify  Verify account tokens');
                console.log('  node src/cli/accounts.js clear   Remove all accounts');
                console.log('  node src/cli/accounts.js help    Show this help');
                console.log('\nOptions:');
                console.log('  --no-browser    Manual callback URL input (for headless servers)');
                break;
            case 'remove':
                if (!(await ensureServerStopped())) { process.exitCode = 1; break; }
                await interactiveRemove(rl);
                break;
            default:
                console.log(`Unknown command: ${command}`);
                console.log('Run with "help" for usage information.');
                process.exitCode = 1;
        }
    } catch (err) {
        // Includes corrupt accounts.json: abort without overwriting it.
        console.error(`\n✗ ${err.message}`);
        process.exitCode = 1;
    } finally {
        rl.close();
    }
}

// Only run as a script, so the module can be imported by tests/tools.
const isMain = (() => {
    if (!process.argv[1]) return false;
    const self = fileURLToPath(import.meta.url);
    const invoked = resolve(process.argv[1]);
    if (invoked === self) return true;
    try { return realpathSync(invoked) === realpathSync(self); } catch { return false; }
})();
if (isMain) {
    main().catch((err) => {
        console.error(err);
        process.exitCode = 1;
    });
}
