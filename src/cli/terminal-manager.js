import readline from 'readline';
import { existsSync, readFileSync, unlinkSync } from 'fs';
import { dirname, join } from 'path';
import { createInterface } from 'readline/promises';
import { stdin, stdout } from 'process';
import { ACCOUNT_CONFIG_PATH, DEFAULT_PORT, MAX_ACCOUNTS } from '../constants.js';
import {
    getAuthorizationUrl,
    prepareOAuthLogin,
    completeOAuthFlow,
    refreshAccessToken,
    getUserEmail,
    extractCodeFromInput
} from '../auth/oauth.js';
import { loadAccounts, saveAccounts } from '../account-manager/storage.js';
import { getTokenForAccount, getProjectForAccount } from '../account-manager/credentials.js';
import { fetchAvailableModels, getModelQuotas, getSubscriptionTier } from '../cloudcode/model-api.js';
import { sleep } from '../utils/helpers.js';
import { config } from '../config.js';
import {
    getConfigDir,
    readJsonStrict,
    readJsonLenient,
    backupCorruptFile,
    parsePort,
    resolveAccountIndex,
    activeIndexAfterRemoval,
    openBrowser
} from './safe-fs.js';

// Home/config paths come from safe-fs (os.homedir based) so every CLI surface
// agrees; fall back to the accounts file's directory only if home is unknown.
const CONFIG_DIR = getConfigDir() || dirname(ACCOUNT_CONFIG_PATH);
const PID_FILE = join(CONFIG_DIR, 'server.pid');
const CONFIG_FILE = join(CONFIG_DIR, 'config.json');
const FALLBACK_PORT = 43128;

// ANSI Terminal Colors
const c = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    blue: '\x1b[34m',
    magenta: '\x1b[35m',
    cyan: '\x1b[36m',
    gray: '\x1b[90m',
    brightGreen: '\x1b[92m',
    brightYellow: '\x1b[93m',
    brightCyan: '\x1b[96m',
    brightRed: '\x1b[91m'
};

/* ------------------------------------------------------------------ *
 * Pure helpers (exported for unit tests)
 * ------------------------------------------------------------------ */

/** Legacy accounts without an `enabled` field are enabled. */
export function isAccountEnabled(acc) {
    return acc?.enabled !== false;
}

export function isAccountUsable(acc) {
    return !!acc && isAccountEnabled(acc) && !acc.isInvalid;
}

/** First usable account index other than excludeIndex, or -1. */
export function pickUsableIndex(accounts, excludeIndex = -1) {
    return (accounts || []).findIndex((a, i) => i !== excludeIndex && isAccountUsable(a));
}

const TRANSIENT_CODES = new Set([
    'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT',
    'ECONNABORTED', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT'
]);

/**
 * Classify a credential-probe failure.
 *  - 'transient': network blip / 429 / 5xx — must NOT mark the account invalid.
 *  - 'auth': real credential failure (401, invalid_grant, 403 validation/banned).
 *  - 'unknown': anything else — also must not mark invalid (fail safe).
 */
export function classifyProbeError(err) {
    if (!err) return 'unknown';
    const code = String(err.code || err.cause?.code || '').toUpperCase();
    const status = Number(err.status ?? err.statusCode ?? err.response?.status);
    const msg = String(err.message || err || '');
    const lower = msg.toLowerCase();

    if (TRANSIENT_CODES.has(code)) return 'transient';
    if (status === 429 || (status >= 500 && status <= 599)) return 'transient';
    if (
        lower.includes('fetch failed') ||
        lower.includes('network') && (lower.includes('error') || lower.includes('timeout')) ||
        lower.includes('socket hang up') ||
        lower.includes('timed out') ||
        lower.includes('timeout') && !lower.includes('invalid') ||
        /\b(429|500|502|503|504)\b/.test(msg) && !lower.includes('invalid_grant')
    ) {
        // A bare 5xx/429 mention is transient unless it is an auth payload.
        if (!lower.includes('invalid_grant') && !lower.includes('validation_required')) {
            return 'transient';
        }
    }
    if (
        status === 401 ||
        lower.includes('invalid_grant') ||
        lower.includes('invalid_client') ||
        lower.includes('unauthorized') ||
        lower.includes('validation_required') ||
        lower.includes('account_banned') ||
        lower.includes('account_forbidden') ||
        lower.includes('invalid token') ||
        lower.includes('token expired') && lower.includes('revoked') ||
        (status === 403 && (lower.includes('valid') || lower.includes('verif') ||
            lower.includes('permission') || lower.includes('forbidden') || lower.includes('banned'))) ||
        /\b401\b/.test(msg) ||
        (/\b403\b/.test(msg) && (lower.includes('valid') || lower.includes('verif') ||
            lower.includes('forbidden') || lower.includes('banned') || lower.includes('terms')))
    ) {
        return 'auth';
    }
    return 'unknown';
}

/**
 * True only for a permanent credential failure: the OAuth layer sets
 * err.permanent exclusively for invalid_grant (refresh token revoked /
 * expired). Everything else — 401/403 validation or banned signals,
 * invalid_client config errors, 429/5xx, network failures — must not
 * permanently mark an account invalid from a probe; those states are
 * recorded by the request path (safety shield) or fixed by config.
 */
export function isPermanentProbeError(err) {
    if (!err) return false;
    if (err.permanent === true) return true;
    const code = String(err.code || err.cause?.code || '').toLowerCase();
    if (code === 'invalid_grant') return true;
    return String(err.message || '').toLowerCase().includes('invalid_grant');
}

/**
 * Validate the OAuth `state` from a pasted callback URL. A bare code carries
 * no state and is rejected: without it the flow cannot be CSRF-checked.
 * Returns true when valid, throws otherwise.
 */
export function validateOAuthState(extractedState, expectedState) {
    if (!extractedState) {
        throw new Error(
            'Missing OAuth state. Paste the ENTIRE redirect URL (it contains the state parameter), not just the code.'
        );
    }
    if (extractedState !== expectedState) {
        throw new Error('State mismatch detected. Aborting login for security reasons.');
    }
    return true;
}

/** True when a /health payload really looks like the atc daemon. */
export function isAtcHealthPayload(data) {
    if (!data || typeof data !== 'object') return false;
    const hasPid = Number.isInteger(data.pid) && data.pid > 0;
    const hasCaps = Array.isArray(data.capabilities) && data.capabilities.length > 0;
    const hasCounts = data.counts && typeof data.counts === 'object' &&
        Number.isInteger(data.counts.total);
    return data.status === 'ok' && hasPid && (hasCaps || hasCounts);
}

/**
 * Plan a toggle without touching disk.
 * Disabling the active account moves active to another usable account when
 * one exists; otherwise the toggle still happens but carries a warning.
 */
export function planToggle(accounts, idx, activeIndex) {
    const acc = accounts?.[idx];
    if (!acc) return { ok: false, error: 'Account not found.' };
    const enabled = !isAccountEnabled(acc);
    let nextActive = activeIndex;
    let warning = null;
    if (!enabled && idx === activeIndex) {
        const alt = pickUsableIndex(accounts, idx);
        if (alt !== -1) {
            nextActive = alt;
        } else {
            warning = 'No other usable account; the active account is now disabled.';
        }
    }
    return { ok: true, email: acc.email, enabled, activeIndex: nextActive, warning };
}

/**
 * Apply an OAuth login result to a (freshly reloaded) account list.
 * Pure: returns a new array, never mutates the input.
 *  - targetEmail mismatch  -> ok:false, nothing changes (token not saved)
 *  - target existed at login start but is gone now -> ok:false (no resurrection)
 *  - existing email        -> update that account, keep its enabled state
 *                             (unless opts.enableExisting, i.e. user confirmed)
 *  - new email             -> append, enforcing MAX_ACCOUNTS
 */
export function applyLoginResult(accounts, result, opts = {}) {
    const list = Array.isArray(accounts) ? accounts : [];
    const email = result?.email;
    if (!email || !result?.refreshToken) {
        return { ok: false, email: email || null, error: 'OAuth result missing email or refresh token; nothing saved.' };
    }
    const targetEmail = opts.targetEmail || null;
    if (targetEmail && email.toLowerCase() !== String(targetEmail).toLowerCase()) {
        return {
            ok: false,
            email,
            error: `Logged in as ${email} but re-login was for ${targetEmail}. Token NOT saved.`
        };
    }
    const existingIndex = list.findIndex(
        (a) => String(a?.email || '').toLowerCase() === email.toLowerCase()
    );
    if (existingIndex === -1 && targetEmail && opts.targetExisted) {
        return {
            ok: false,
            email,
            error: `Account ${targetEmail} was removed while login was in progress. Token NOT saved.`
        };
    }
    const maxAccounts = opts.maxAccounts ?? MAX_ACCOUNTS;
    if (existingIndex === -1 && list.length >= maxAccounts) {
        return {
            ok: false,
            email,
            error: `Maximum of ${maxAccounts} accounts reached. ${email} was NOT added.`
        };
    }
    const next = list.map((a) => ({ ...a }));
    if (existingIndex !== -1) {
        const acc = next[existingIndex];
        acc.refreshToken = result.refreshToken;
        acc.source = 'oauth';
        acc.isInvalid = false;
        acc.invalidReason = null;
        acc.verifyUrl = null;
        // Never silently re-enable a disabled account; only an explicit
        // user confirmation (opts.enableExisting) may flip it back on.
        acc.enabled = opts.enableExisting ? true : isAccountEnabled(acc);
        if (result.projectId && !acc.projectId) acc.projectId = result.projectId;
        return { ok: true, email: acc.email, action: 'updated', enabled: acc.enabled, accounts: next };
    }
    const created = {
        email,
        source: 'oauth',
        refreshToken: result.refreshToken,
        projectId: result.projectId || undefined,
        addedAt: new Date().toISOString(),
        enabled: true,
        isInvalid: false,
        invalidReason: null,
        verifyUrl: null,
        modelRateLimits: {}
    };
    next.push(created);
    return { ok: true, email, action: 'added', enabled: true, accounts: next };
}

/* ------------------------------------------------------------------ *
 * Storage wrappers: strict parse (abort + backup, never overwrite),
 * reload immediately before save, apply changes by email.
 * ------------------------------------------------------------------ */

export async function loadAccountsStrict() {
    // storage.loadAccounts() treats corrupt JSON as "restore .bak or empty",
    // which a later save would turn into data loss. Pre-check strictly:
    // unparseable or wrong-shaped accounts.json aborts with a backup copy.
    const { exists, value } = readJsonStrict(ACCOUNT_CONFIG_PATH, {});
    if (exists && value && typeof value === 'object' && Object.keys(value).length > 0) {
        const badShape = Array.isArray(value) ||
            (value.accounts !== undefined && !Array.isArray(value.accounts));
        if (badShape) {
            const backup = backupCorruptFile(ACCOUNT_CONFIG_PATH);
            throw new Error(
                `Refusing to overwrite ${ACCOUNT_CONFIG_PATH}: unexpected shape (accounts is not a list).` +
                (backup ? ` A backup copy was preserved at ${backup}.` : '') +
                ' Fix or remove the file manually, then retry.'
            );
        }
    }
    return loadAccounts(ACCOUNT_CONFIG_PATH);
}

/**
 * Infer a missing `source` from the credential present so storage.js does
 * not drop refreshToken/apiKey of legacy accounts on save. Accounts with an
 * explicit source are passed through untouched with all their fields.
 */
function normalizeForSave(accounts) {
    for (const acc of accounts || []) {
        if (!acc || acc.source) continue;
        if (acc.refreshToken) acc.source = 'oauth';
        else if (acc.apiKey) acc.source = 'manual';
    }
    return accounts;
}

export async function saveAccountsPreserving(accounts, settings, activeIndex) {
    return saveAccounts(ACCOUNT_CONFIG_PATH, normalizeForSave(accounts), settings, activeIndex);
}

/**
 * Reload accounts, let `mutator(fresh)` decide, save only when it returns
 * { save: true, ... }. Mutator works on the fresh snapshot and should apply
 * changes by email so a concurrent delete/add is honoured, not clobbered.
 */
async function mutateAccounts(mutator) {
    const fresh = await loadAccountsStrict();
    const outcome = await mutator(fresh);
    if (outcome?.save) {
        await saveAccountsPreserving(
            outcome.accounts ?? fresh.accounts,
            fresh.settings,
            outcome.activeIndex ?? fresh.activeIndex
        );
    }
    return outcome;
}

function findByEmail(accounts, email) {
    const lower = String(email || '').toLowerCase();
    return (accounts || []).findIndex((a) => String(a?.email || '').toLowerCase() === lower);
}

/* ------------------------------------------------------------------ *
 * Port / pid / proxy notification
 * ------------------------------------------------------------------ */

const warnedPorts = new Set();
function warnBadPort(source, raw) {
    const key = `${source}:${raw}`;
    if (warnedPorts.has(key)) return;
    warnedPorts.add(key);
    console.error(
        `${c.yellow}Warning:${c.reset} ignoring invalid ${source} port "${raw}"; falling back to ${FALLBACK_PORT}.`
    );
}

/**
 * Read current proxy port from ATC_PORT / config.json, validating bounds.
 * An explicitly configured but invalid port falls back to 43128 with a
 * one-time warning instead of producing a nonsense URL.
 */
export function getProxyPort() {
    if (process.env.ATC_PORT !== undefined && process.env.ATC_PORT !== '') {
        const envPort = parsePort(process.env.ATC_PORT);
        if (envPort) return envPort;
        warnBadPort('ATC_PORT', process.env.ATC_PORT);
        return FALLBACK_PORT;
    }
    const raw = readJsonLenient(CONFIG_FILE);
    if (raw && raw.port !== undefined && raw.port !== null && raw.port !== '') {
        const filePort = parsePort(raw.port);
        if (filePort) return filePort;
        warnBadPort('config.port', raw.port);
        return FALLBACK_PORT;
    }
    return parsePort(DEFAULT_PORT) || FALLBACK_PORT;
}

function readConfiguredApiKey() {
    const raw = readJsonLenient(CONFIG_FILE);
    if (raw && typeof raw.apiKey === 'string' && raw.apiKey) return raw.apiKey;
    return typeof config?.apiKey === 'string' && config.apiKey ? config.apiKey : null;
}

function controlHeaders() {
    const key = readConfiguredApiKey();
    return key ? { 'x-api-key': key, Authorization: `Bearer ${key}` } : {};
}

/**
 * Check if the background proxy service is active.
 * EPERM means the process exists (owned by someone else) — keep the pid
 * file. Only ESRCH (no such process) clears a stale pid file.
 */
export function getServicePid() {
    if (!existsSync(PID_FILE)) return null;
    let raw;
    try {
        raw = readFileSync(PID_FILE, 'utf-8').trim();
    } catch {
        return null;
    }
    if (!/^\d+$/.test(raw)) return null;
    const pid = Number(raw);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    try {
        process.kill(pid, 0);
        return pid;
    } catch (err) {
        if (err.code === 'EPERM') return pid;
        if (err.code === 'ESRCH') {
            try { unlinkSync(PID_FILE); } catch {}
        }
        return null;
    }
}

/**
 * Notify running proxy to reload accounts from disk.
 * Sends the configured API key (loopback only) to the correct port.
 */
async function notifyProxyReload(port = getProxyPort()) {
    try {
        const res = await fetch(`http://127.0.0.1:${port}/api/accounts/reload`, {
            method: 'POST',
            headers: controlHeaders(),
            signal: AbortSignal.timeout(2000)
        });
        return res.ok;
    } catch {
        return false; // proxy might be offline
    }
}

/* ------------------------------------------------------------------ *
 * Formatting helpers
 * ------------------------------------------------------------------ */

function formatDuration(ms) {
    if (ms <= 0 || isNaN(ms)) return '0s';
    const sec = Math.floor(ms / 1000);
    const min = Math.floor(sec / 60);
    const hrs = Math.floor(min / 60);
    const days = Math.floor(hrs / 24);
    if (days > 0) return `${days}d ${hrs % 24}h`;
    if (hrs > 0) return `${hrs}h ${min % 60}m`;
    if (min > 0) return `${min}m ${sec % 60}s`;
    return `${sec}s`;
}

function formatTimeAgo(isoString) {
    if (!isoString) return 'never';
    const diff = Date.now() - new Date(isoString).getTime();
    if (diff < 0) return 'just now';
    return `${formatDuration(diff)} ago`;
}

function formatPercentage(str, fraction) {
    if (typeof fraction === 'number') {
        if (fraction >= 0.5) return `${c.green}${str}${c.reset}`;
        if (fraction >= 0.2) return `${c.yellow}${str}${c.reset}`;
        return `${c.red}${str}${c.reset}`;
    }
    return `${c.green}${str}${c.reset}`;
}

/* ------------------------------------------------------------------ *
 * Status display
 * ------------------------------------------------------------------ */

export async function showAccountStatus() {
    const port = getProxyPort();
    const pid = getServicePid();
    const { accounts, activeIndex } = await loadAccountsStrict();

    let proxyData = null;
    let foreignApp = false;
    let pingLatency = null;

    const start = Date.now();
    try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, {
            headers: controlHeaders(),
            signal: AbortSignal.timeout(5000)
        });
        if (res.ok) {
            const data = await res.json().catch(() => null);
            if (isAtcHealthPayload(data)) {
                proxyData = data;
                pingLatency = Date.now() - start;
            } else if (data) {
                foreignApp = true; // something answered, but it is not atc
            }
        }
    } catch {
        // offline
    }

    console.log(`\n${c.bold}${c.brightCyan}atc${c.reset} ${c.gray}(Antigravity to Claude)${c.reset}`);
    console.log(`${c.bold}Accounts (${accounts.length})${c.reset}`);
    console.log(`${c.gray}Storage:${c.reset} ${ACCOUNT_CONFIG_PATH}`);
    if (proxyData) {
        const pidStr = proxyData.pid ? `, pid: ${proxyData.pid}` : (pid ? `, pid: ${pid}` : '');
        console.log(`Proxy:   http://127.0.0.1:${port} [${c.brightGreen}active${c.reset}${pidStr}, latency: ${c.cyan}${pingLatency}ms${c.reset}]`);
        if (proxyData.summary) {
            const coloredSummary = String(proxyData.summary)
                .replace(/(\d+ total)/, `${c.bold}$1${c.reset}`)
                .replace(/(\d+ available)/, `${c.green}$1${c.reset}`)
                .replace(/(\d+ rate-limited)/, (m) => m.startsWith('0') ? `${c.gray}${m}${c.reset}` : `${c.yellow}${m}${c.reset}`)
                .replace(/(\d+ invalid)/, (m) => m.startsWith('0') ? `${c.gray}${m}${c.reset}` : `${c.red}${m}${c.reset}`);
            console.log(`Summary: ${coloredSummary}`);
        }
    } else if (foreignApp) {
        console.log(`Proxy:   http://127.0.0.1:${port} [${c.yellow}port occupied by another app (not atc)${c.reset}]`);
    } else {
        console.log(`Proxy:   http://127.0.0.1:${port} [${c.red}offline${c.reset}]`);
    }

    if (accounts.length === 0) {
        console.log(`\n${c.yellow}No accounts configured. Run "atc login" to link a Google account.${c.reset}\n`);
        return { ok: true, accounts: 0 };
    }

    const liveAccountsMap = new Map();
    if (proxyData && Array.isArray(proxyData.accounts)) {
        for (const la of proxyData.accounts) liveAccountsMap.set(la.email, la);
    }

    let bestCandidate = null;
    let bestScore = -1;

    console.log('');
    accounts.forEach((acc, i) => {
        const isCurrent = i === activeIndex;
        const live = liveAccountsMap.get(acc.email) || {};
        const isInvalid = acc.isInvalid || live.status === 'invalid';
        const isLimited = Object.values(acc.modelRateLimits || {}).some(
            l => l.isRateLimited && l.resetTime > Date.now()
        ) || (live.rateLimitCooldownRemaining > 0);

        const stateTags = [];
        if (isCurrent) stateTags.push(`${c.bold}${c.brightGreen}current${c.reset}`);
        if (!isAccountEnabled(acc)) stateTags.push(`${c.gray}disabled${c.reset}`);
        else if (isInvalid) stateTags.push(`${c.bold}${c.brightRed}invalid${c.reset}`);
        else if (isLimited) stateTags.push(`${c.yellow}rate-limited${c.reset}`);
        else stateTags.push(`${c.green}ready${c.reset}`);

        const tagStr = `[${stateTags.join(', ')}]`;
        const lastUsedStr = formatTimeAgo(acc.lastUsed);

        const planTier = (acc.subscription?.tier || 'free').toLowerCase();
        let planColor = c.gray;
        if (planTier === 'ultra') planColor = c.brightYellow;
        else if (planTier === 'pro' || planTier === 'standard') planColor = c.brightCyan;
        else if (planTier === 'plus') planColor = c.brightGreen;
        const planStr = `${planColor}[${planTier}]${c.reset}`;

        console.log(`${c.bold}${c.cyan}${i + 1}.${c.reset} Account ${i + 1} (${c.bold}${acc.email}${c.reset}) ${planStr} ${tagStr} ${c.gray}last used ${lastUsedStr}${c.reset}`);

        const models = (live.models && Object.keys(live.models).length > 0) ? live.models : (acc.quota?.models || {});
        const modelKeys = Object.keys(models);
        let fiveHour = null;
        let weekly = null;

        if (modelKeys.length > 0) {
            const now = Date.now();
            for (const [mId, mInfo] of Object.entries(models)) {
                if (!mInfo || typeof mInfo.remainingFraction !== 'number') continue;
                const rMs = mInfo.resetTime ? Math.max(0, new Date(mInfo.resetTime).getTime() - now) : 0;
                const isWeekly = rMs > 24 * 3600 * 1000 || mId.toLowerCase().includes('argon') || mId.toLowerCase().includes('weekly');
                if (isWeekly) {
                    if (!weekly || mInfo.remainingFraction < weekly.remainingFraction) {
                        weekly = { ...mInfo, modelId: mId, resetMs: rMs };
                    }
                } else if (!fiveHour || mId.includes('flash-high') || mInfo.remainingFraction < fiveHour.remainingFraction) {
                    fiveHour = { ...mInfo, modelId: mId, resetMs: rMs };
                }
            }

            const fiveStr = fiveHour
                ? `${formatPercentage(`${Math.round(fiveHour.remainingFraction * 100)}%`, fiveHour.remainingFraction)} ${fiveHour.resetMs > 0 ? c.gray + '(resets in ' + formatDuration(fiveHour.resetMs) + ')' + c.reset : ''}`
                : `${c.gray}ready${c.reset}`;
            const weekStr = weekly
                ? (weekly.remainingFraction === 0
                    ? `${c.bold}${c.red}0% [EXHAUSTED - resets in ${formatDuration(weekly.resetMs)}]${c.reset}`
                    : `${formatPercentage(`${Math.round(weekly.remainingFraction * 100)}%`, weekly.remainingFraction)} ${c.gray}(resets in ${formatDuration(weekly.resetMs)})${c.reset}`)
                : `${c.gray}100% (unrestricted)${c.reset}`;

            console.log(`   ${c.gray}quota 5h:${c.reset} ${fiveStr}  ${c.gray}weekly:${c.reset} ${weekStr}`);
        } else if (acc.isInvalid) {
            console.log(`   ${c.red}status: invalid (${acc.invalidReason || 'verification needed'})${c.reset}`);
        } else {
            console.log(`   ${c.gray}quota: live stats not cached; run "atc check" to probe${c.reset}`);
        }

        if (isAccountEnabled(acc) && !isInvalid && !isLimited) {
            let score = 50;
            if (fiveHour && typeof fiveHour.remainingFraction === 'number') {
                score += Math.round(fiveHour.remainingFraction * 40);
            }
            if (weekly) {
                if (weekly.remainingFraction === 0) score = Math.max(5, score - 60);
                else score += Math.round(weekly.remainingFraction * 10);
            }
            if (score > bestScore) {
                bestScore = score;
                bestCandidate = { index: i + 1, email: acc.email, score };
            }
        }
    });

    console.log('');
    if (bestCandidate) {
        console.log(`${c.bold}Forecast suggestion:${c.reset} ${c.brightCyan}Account ${bestCandidate.index} (${bestCandidate.email})${c.reset} [${c.green}readiness score ${bestCandidate.score}/100${c.reset}].`);
    }
    console.log(`${c.bold}Current active account:${c.reset} ${c.brightGreen}Account ${activeIndex + 1} (${accounts[activeIndex]?.email || 'none'})${c.reset}\n`);
    return { ok: true, accounts: accounts.length, activeIndex };
}

/* ------------------------------------------------------------------ *
 * Switch / toggle / remove — exact target resolution, reload-before-save,
 * usable return values, no process.exit (the CLI wrapper owns exit codes).
 * ------------------------------------------------------------------ */

function resolveTargetOrReport(accounts, target, usage) {
    if (target === null || target === undefined || String(target).trim() === '') {
        console.error(`${c.red}Usage:${c.reset} ${usage}`);
        return -1;
    }
    const idx = resolveAccountIndex(accounts, target);
    if (idx === -1) {
        console.error(
            `${c.red}Error:${c.reset} No account exactly matches "${target}". ` +
            `Use a 1-based index (1-${accounts.length}) or the full email address.`
        );
    }
    return idx;
}

export async function switchAccount(target) {
    const { accounts } = await loadAccountsStrict();
    if (accounts.length === 0) {
        console.error(`${c.red}Error:${c.reset} No accounts configured in proxy.`);
        return { ok: false, error: 'No accounts configured.' };
    }
    const idx = resolveTargetOrReport(accounts, target, 'atc switch <number | full email>');
    if (idx === -1) return { ok: false, error: `No account exactly matches "${target}".` };
    const email = accounts[idx].email;

    const outcome = await mutateAccounts((fresh) => {
        const freshIdx = findByEmail(fresh.accounts, email);
        if (freshIdx === -1) {
            return { save: false, ok: false, email, error: `Account ${email} was removed in the meantime.` };
        }
        const acc = fresh.accounts[freshIdx];
        if (!isAccountEnabled(acc)) {
            return { save: false, ok: false, email, error: `Account ${email} is disabled; enable it before switching.` };
        }
        if (acc.isInvalid) {
            return {
                save: false, ok: false, email,
                error: `Account ${email} is invalid (${acc.invalidReason || 'verification needed'}); re-login or verify it first.`
            };
        }
        return { save: true, ok: true, email, index: freshIdx, activeIndex: freshIdx };
    });

    delete outcome.save;
    if (!outcome.ok) {
        console.error(`\n${c.red}✗${c.reset} ${outcome.error}\n`);
        return outcome;
    }
    const port = getProxyPort();
    const reloaded = await notifyProxyReload(port);
    console.log(`\n${c.green}✓${c.reset} Switched active account to: [${outcome.index + 1}] ${c.bold}${email}${c.reset}`);
    console.log(reloaded
        ? `  ${c.gray}Proxy daemon notified (hot-reloaded on port ${port}).${c.reset}\n`
        : `  ${c.yellow}Proxy did not confirm reload on port ${port}. Selection saved to disk.${c.reset}\n`);
    return outcome;
}

export async function toggleAccount(target) {
    const { accounts } = await loadAccountsStrict();
    if (accounts.length === 0) {
        console.log(`${c.yellow}No accounts configured.${c.reset}`);
        return { ok: false, error: 'No accounts configured.' };
    }
    const idx = resolveTargetOrReport(accounts, target, 'atc toggle <number | full email>');
    if (idx === -1) return { ok: false, error: `No account exactly matches "${target}".` };
    const email = accounts[idx].email;

    const outcome = await mutateAccounts((fresh) => {
        const freshIdx = findByEmail(fresh.accounts, email);
        if (freshIdx === -1) {
            return { save: false, ok: false, email, error: `Account ${email} was removed in the meantime.` };
        }
        const plan = planToggle(fresh.accounts, freshIdx, fresh.activeIndex);
        fresh.accounts[freshIdx].enabled = plan.enabled;
        return {
            save: true,
            ok: true,
            email,
            enabled: plan.enabled,
            index: freshIdx,
            activeIndex: plan.activeIndex,
            activeEmail: fresh.accounts[plan.activeIndex]?.email || null,
            warning: plan.warning
        };
    });

    delete outcome.save;
    if (!outcome.ok) {
        console.error(`\n${c.red}✗${c.reset} ${outcome.error}\n`);
        return outcome;
    }
    await notifyProxyReload();
    const stateLabel = outcome.enabled ? `${c.green}ENABLED${c.reset}` : `${c.yellow}DISABLED${c.reset}`;
    console.log(`\n${c.green}✓${c.reset} Account [${outcome.index + 1}] ${c.bold}${email}${c.reset} is now ${stateLabel}.`);
    if (outcome.warning) console.log(`  ${c.yellow}⚠ ${outcome.warning}${c.reset}`);
    else if (!outcome.enabled && outcome.activeEmail && outcome.activeEmail !== email) {
        console.log(`  ${c.gray}Active account moved to ${outcome.activeEmail}.${c.reset}`);
    }
    console.log('');
    return outcome;
}

/**
 * Remove an account. By default asks for confirmation on a TTY and refuses
 * on non-TTY stdin. Callers that already confirmed (dashboard) pass
 * { yes: true } (alias { force: true }) to skip the prompt.
 */
export async function removeAccount(target, options = {}) {
    const { accounts } = await loadAccountsStrict();
    if (accounts.length === 0) {
        console.log(`${c.yellow}No accounts configured to remove.${c.reset}`);
        return { ok: false, error: 'No accounts configured.' };
    }
    const idx = resolveTargetOrReport(accounts, target, 'atc remove <number | full email>');
    if (idx === -1) return { ok: false, error: `No account exactly matches "${target}".` };
    const email = accounts[idx].email;

    const preConfirmed = options.yes === true || options.force === true;
    if (!preConfirmed) {
        if (typeof options.confirm === 'function') {
            if (!(await options.confirm(email))) {
                console.log(`\n${c.yellow}Removal cancelled.${c.reset}\n`);
                return { ok: false, email, cancelled: true, error: 'Removal cancelled.' };
            }
        } else if (!stdin.isTTY) {
            const error = `Refusing to remove ${email} without confirmation on non-interactive stdin. Re-run in a terminal or pass { yes: true }.`;
            console.error(`\n${c.red}✗${c.reset} ${error}\n`);
            return { ok: false, email, error };
        } else {
            const rl = createInterface({ input: stdin, output: stdout });
            try {
                const answer = await rl.question(
                    `\nRemove account ${c.bold}${email}${c.reset}? Type "yes" to confirm: `
                );
                if (answer.trim().toLowerCase() !== 'yes') {
                    console.log(`\n${c.yellow}Removal cancelled.${c.reset}\n`);
                    return { ok: false, email, cancelled: true, error: 'Removal cancelled.' };
                }
            } finally {
                rl.close();
            }
        }
    }

    const outcome = await mutateAccounts((fresh) => {
        const freshIdx = findByEmail(fresh.accounts, email);
        if (freshIdx === -1) {
            return { save: false, ok: false, email, error: `Account ${email} was already removed.` };
        }
        fresh.accounts.splice(freshIdx, 1);
        const activeIndex = activeIndexAfterRemoval(fresh.activeIndex, freshIdx, fresh.accounts.length);
        return {
            save: true,
            ok: true,
            email,
            remaining: fresh.accounts.length,
            activeIndex,
            activeEmail: fresh.accounts[activeIndex]?.email || null
        };
    });

    delete outcome.save;
    if (!outcome.ok) {
        console.error(`\n${c.red}✗${c.reset} ${outcome.error}\n`);
        return outcome;
    }
    await notifyProxyReload();
    console.log(`\n${c.green}✓${c.reset} Unlinked account: ${c.bold}${email}${c.reset} (${outcome.remaining} remaining)\n`);
    return outcome;
}

/* ------------------------------------------------------------------ *
 * Credential probing (check / verify)
 * ------------------------------------------------------------------ */

/**
 * Probe one account: refresh token, confirm identity, then quota +
 * subscription. Returns a patch to apply by email; never mutates `acc`.
 * Transient failures leave invalid/verifyUrl untouched.
 */
async function probeAccount(acc) {
    const tokens = await refreshAccessToken(acc.refreshToken);
    const email = await getUserEmail(tokens.accessToken);
    if (email && acc.email && email.toLowerCase() !== acc.email.toLowerCase()) {
        const err = new Error(`Token belongs to ${email}, not ${acc.email} (401 identity mismatch)`);
        err.code = 'IDENTITY_MISMATCH';
        throw err;
    }

    const patch = { isInvalid: false, invalidReason: null, verifyUrl: null };
    let quotaNote = null;
    try {
        const tokenBefore = acc.refreshToken;
        const subBefore = acc.subscription;
        const project = await getProjectForAccount(acc, tokens.accessToken, new Map()).catch(() => null);
        // getProjectForAccount may enrich the snapshot (managedProjectId in
        // the refresh token, discovered subscription); carry that into the
        // patch or the reload-apply step would discard it.
        if (acc.refreshToken && acc.refreshToken !== tokenBefore) patch.refreshToken = acc.refreshToken;
        if (acc.subscription && acc.subscription !== subBefore) patch.subscription = acc.subscription;
        const quotas = await getModelQuotas(tokens.accessToken, project, acc.email);
        if (quotas && Object.keys(quotas).length > 0) {
            patch.quota = { ...(acc.quota || {}), models: quotas, lastChecked: Date.now() };
        }
        const sub = await getSubscriptionTier(tokens.accessToken, acc.email);
        // getSubscriptionTier falls back to {tier:'free',projectId:null} on
        // network failure; do not downgrade a known tier on that signal.
        const knownTier = acc.subscription?.tier && acc.subscription.tier !== 'unknown';
        if (sub?.tier && sub.tier !== 'unknown' && !(sub.tier === 'free' && !sub.projectId && knownTier)) {
            patch.subscription = {
                ...(acc.subscription || {}),
                tier: sub.tier,
                projectId: sub.projectId ?? acc.subscription?.projectId ?? null,
                detectedAt: Date.now()
            };
        }
    } catch (err) {
        if (classifyProbeError(err) === 'auth') throw err; // validation/banned: real failure
        quotaNote = `quota probe unavailable (${err.message})`;
    }
    return { email, patch, quotaNote };
}

export async function checkAccounts() {
    const { accounts } = await loadAccountsStrict();
    if (accounts.length === 0) {
        console.log(`${c.yellow}No accounts configured to check.${c.reset}`);
        return { ok: true, total: 0, okCount: 0, failed: 0, transient: 0, skipped: 0, results: [] };
    }

    console.log(`\n${c.bold}Probing ${accounts.length} account credential(s)...${c.reset}\n`);
    const results = [];
    const patches = new Map(); // email -> patch, applied after reload
    let probedCount = 0;

    for (let i = 0; i < accounts.length; i++) {
        const acc = accounts[i];
        process.stdout.write(`  [${i + 1}/${accounts.length}] ${c.bold}${acc.email}${c.reset} ... `);

        if (!acc.refreshToken) {
            const why = acc.source === 'manual' || acc.apiKey
                ? 'manual API-key account'
                : acc.source === 'database'
                    ? 'database account'
                    : 'no refresh token';
            console.log(`${c.gray}SKIPPED (${why}; nothing to probe)${c.reset}`);
            results.push({ email: acc.email, status: 'skipped', reason: why });
            continue;
        }

        const reasonLower = (acc.invalidReason || '').toLowerCase();
        if (acc.isInvalid && (
            reasonLower.includes('tos') ||
            reasonLower.includes('banned') ||
            reasonLower.includes('suspended') ||
            reasonLower.includes('terms of service')
        )) {
            console.log(`${c.red}SKIPPED (ToS restricted — refresh locked)${c.reset}`);
            results.push({ email: acc.email, status: 'skipped', reason: 'ToS restricted' });
            continue;
        }

        if (probedCount > 0) await sleep(350 + Math.floor(Math.random() * 350));
        probedCount++;

        try {
            const { email, patch, quotaNote } = await probeAccount(acc);
            patches.set(acc.email.toLowerCase(), patch);
            console.log(`${c.green}OK${c.reset} ${c.gray}(authenticated as ${email}${quotaNote ? `; ${quotaNote}` : ''})${c.reset}`);
            results.push({ email: acc.email, status: 'ok' });
        } catch (err) {
            const kind = classifyProbeError(err);
            if (isPermanentProbeError(err)) {
                // Only invalid_grant (err.permanent) permanently invalidates
                // an account from a probe.
                patches.set(acc.email.toLowerCase(), {
                    isInvalid: true,
                    invalidReason: err.message,
                    ...(err.verifyUrl ? { verifyUrl: err.verifyUrl } : {})
                });
                console.log(`${c.red}INVALID (${err.message})${c.reset}`);
                results.push({ email: acc.email, status: 'invalid', error: err.message });
            } else {
                // Transient/unknown/auth-but-not-permanent (401/403
                // validation, invalid_client, ...): keep the previous
                // invalid/verifyUrl state; do not mark invalid here.
                const label = kind === 'transient'
                    ? 'TEMPORARY FAILURE'
                    : kind === 'auth'
                        ? 'AUTH FAILURE (not permanent)'
                        : 'FAILED (unknown)';
                console.log(`${c.yellow}${label} — not marked invalid (${err.message})${c.reset}`);
                results.push({ email: acc.email, status: kind, error: err.message });
            }
        }
    }

    if (patches.size > 0) {
        const outcome = await mutateAccounts((fresh) => {
            let applied = 0;
            for (const [emailLower, patch] of patches) {
                const idx = findByEmail(fresh.accounts, emailLower);
                if (idx === -1) continue; // deleted while probing: do not resurrect
                Object.assign(fresh.accounts[idx], patch);
                applied++;
            }
            return { save: applied > 0, applied };
        });
        if (outcome.save) await notifyProxyReload();
    }

    const okCount = results.filter(r => r.status === 'ok').length;
    const failed = results.filter(r => r.status === 'invalid').length;
    const transient = results.filter(r => r.status === 'transient' || r.status === 'unknown' || r.status === 'auth').length;
    const skipped = results.filter(r => r.status === 'skipped').length;
    console.log(
        `\n${c.green}✓${c.reset} Probe finished: ${okCount} ok, ${failed} invalid, ` +
        `${transient} temporary/unknown failure(s), ${skipped} skipped. Run "atc status" to view the pool.\n`
    );
    return { ok: failed === 0 && transient === 0, total: accounts.length, okCount, failed, transient, skipped, results };
}

/**
 * Google security verification: open the link, wait for the user, then
 * really probe the account. Invalid/verifyUrl are cleared only when the
 * probe succeeds; on failure the stored state is kept and the reason shown.
 * Options: { waitForEnter: false } when the caller already confirmed.
 */
export async function verifyAccount(account, options = {}) {
    let email = typeof account === 'string' ? account : account?.email;
    let verifyUrl = typeof account === 'object' ? account?.verifyUrl : null;

    if (!email) {
        console.log(`\n${c.yellow}No account specified for verification.${c.reset}\n`);
        return { ok: false, error: 'No account specified.' };
    }
    if (!verifyUrl) {
        const { accounts } = await loadAccountsStrict();
        const idx = resolveAccountIndex(accounts, email) !== -1
            ? resolveAccountIndex(accounts, email)
            : findByEmail(accounts, email);
        if (idx !== -1) {
            email = accounts[idx].email;
            verifyUrl = accounts[idx].verifyUrl;
        }
    }
    if (!verifyUrl) {
        console.log(`\n${c.yellow}No Google Verification URL required for ${email}.${c.reset}\n`);
        return { ok: false, email, error: 'No verification URL for this account.' };
    }

    console.log(`\n${c.bold}${c.brightCyan}=== Google Security Verification: ${email} ===${c.reset}\n`);
    console.log(`Google requires completing a security check or accepting Terms for this account.`);
    console.log(`Opening verification link in your browser:\n`);
    console.log(`   ${c.cyan}${verifyUrl}${c.reset}\n`);
    if (!openBrowser(verifyUrl)) {
        console.log(`${c.yellow}Could not open the browser automatically; open the link above manually.${c.reset}`);
    }

    if (options.waitForEnter !== false) {
        console.log(`After completing verification in the browser, press Enter to probe and restore the account.`);
        const rl = createInterface({ input: stdin, output: stdout });
        await new Promise((resolve) => {
            rl.once('line', resolve);
            rl.once('close', resolve);
        });
        rl.close();
    }

    // Reload so the probe uses the current token, then apply by email.
    const { accounts } = await loadAccountsStrict();
    const idx = findByEmail(accounts, email);
    if (idx === -1) {
        const error = `Account ${email} was removed in the meantime.`;
        console.error(`\n${c.red}✗${c.reset} ${error}\n`);
        return { ok: false, email, error };
    }
    const acc = accounts[idx];
    if (!acc.refreshToken) {
        const error = `Account ${email} has no refresh token to probe; verification state kept.`;
        console.error(`\n${c.red}✗${c.reset} ${error}\n`);
        return { ok: false, email, error };
    }

    console.log(`Probing ${email}...`);
    let probe;
    try {
        probe = await probeAccount(acc);
        if (probe.quotaNote) {
            // Token works but the quota/validation probe did not complete:
            // do not clear the verification state on a partial probe.
            throw new Error(probe.quotaNote);
        }
    } catch (err) {
        const kind = classifyProbeError(err);
        const error = `Verification probe failed (${kind}): ${err.message}. Account state kept unchanged.`;
        console.error(`\n${c.red}✗${c.reset} ${error}\n`);
        // Record a fresh verifyUrl/reason only on a real auth failure.
        if (kind === 'auth' && err.verifyUrl) {
            await mutateAccounts((fresh) => {
                const freshIdx = findByEmail(fresh.accounts, email);
                if (freshIdx === -1) return { save: false };
                fresh.accounts[freshIdx].isInvalid = true;
                fresh.accounts[freshIdx].invalidReason = err.message;
                fresh.accounts[freshIdx].verifyUrl = err.verifyUrl;
                return { save: true };
            });
        }
        return { ok: false, email, error };
    }

    const outcome = await mutateAccounts((fresh) => {
        const freshIdx = findByEmail(fresh.accounts, email);
        if (freshIdx === -1) return { save: false, ok: false, error: `Account ${email} was removed in the meantime.` };
        Object.assign(fresh.accounts[freshIdx], probe.patch);
        return { save: true, ok: true, email };
    });
    delete outcome.save;
    if (!outcome.ok) {
        console.error(`\n${c.red}✗${c.reset} ${outcome.error}\n`);
        return outcome;
    }
    await notifyProxyReload();
    console.log(`\n${c.green}✓${c.reset} Verification probe succeeded for ${c.bold}${email}${c.reset}; account restored.\n`);
    return { ok: true, email };
}

/* ------------------------------------------------------------------ *
 * OAuth login / re-login
 * ------------------------------------------------------------------ */

async function recordNewAccount(result, { targetEmail = null, targetExisted = false } = {}) {
    const outcome = await mutateAccounts((fresh) => {
        const applied = applyLoginResult(fresh.accounts, result, { targetEmail, targetExisted });
        if (!applied.ok) return { save: false, ...applied };
        return { save: true, ...applied };
    });
    if (!outcome.ok) {
        console.error(`\n${c.red}✗${c.reset} ${outcome.error}\n`);
        return { ok: false, email: outcome.email || result?.email || null, error: outcome.error };
    }
    const port = getProxyPort();
    const reloaded = await notifyProxyReload(port);
    console.log(outcome.action === 'updated'
        ? `\n${c.green}✓${c.reset} Refreshed credentials for existing account: ${c.bold}${outcome.email}${c.reset}` +
          (outcome.enabled ? '' : ` ${c.yellow}(still disabled)${c.reset}`)
        : `\n${c.green}✓${c.reset} Successfully linked account: ${c.bold}${outcome.email}${c.reset}`);
    console.log(reloaded
        ? `  ${c.gray}Hot-reloaded proxy pool on port ${port}.${c.reset}\n`
        : `  ${c.gray}Accounts saved to disk.${c.reset}\n`);
    return { ok: true, email: outcome.email, action: outcome.action, enabled: outcome.enabled };
}

/**
 * Add or re-login an account via OAuth.
 * Options:
 *  - noBrowser: paste-the-callback-URL flow (state is validated)
 *  - targetEmail: re-login for this exact account; a different email
 *    returned by Google is rejected and its token is NOT saved
 *  - keepRawMode: caller (dashboard) owns stdin afterwards; we still enable
 *    raw mode during login when stdin is cooked (so ESC/Ctrl+C can cancel),
 *    restore the previous mode in finally, but do not pause stdin. When
 *    stdin is already raw we leave it completely alone.
 * Returns { ok, email, action?: 'added'|'updated', enabled?, error?, cancelled? }.
 * Callers that ignore the return value keep working as before.
 */
export async function loginAccount(options = {}) {
    const noBrowser = !!options.noBrowser;
    const targetEmail = options.targetEmail || null;

    let initial;
    try {
        initial = await loadAccountsStrict();
    } catch (err) {
        console.error(`\n${c.red}✗${c.reset} ${err.message}\n`);
        return { ok: false, email: targetEmail, error: err.message };
    }
    const targetExisted = targetEmail
        ? findByEmail(initial.accounts, targetEmail) !== -1
        : false;
    if (!targetEmail && initial.accounts.length >= MAX_ACCOUNTS) {
        console.log(
            `\n${c.yellow}⚠ Pool already has ${initial.accounts.length}/${MAX_ACCOUNTS} accounts; ` +
            `only re-login of an existing account can be saved.${c.reset}`
        );
    }

    if (targetEmail) {
        console.log(`\n${c.bold}${c.brightCyan}=== Re-authenticating: ${targetEmail} ===${c.reset}\n`);
        console.log(`Please select or log in to ${c.bold}${targetEmail}${c.reset} in the browser.\n`);
    } else {
        console.log(`\n${c.bold}${c.brightCyan}=== Antigravity Account Login ===${c.reset}\n`);
    }

    if (noBrowser) {
        // Manual flow: no local callback server is bound, so the auth URL
        // uses the primary redirect_uri and the pasted callback URL is
        // validated against state. Exchange uses that same default URI.
        let url, verifier, state;
        try {
            ({ url, verifier, state } = getAuthorizationUrl());
        } catch (err) {
            console.error(`\n${c.red}✗${c.reset} ${err.message}\n`);
            return { ok: false, email: targetEmail, error: err.message };
        }

        console.log('Open this URL in a browser on any machine:\n');
        console.log(`   ${c.cyan}${url}${c.reset}\n`);
        console.log('After sign-in, copy the ENTIRE redirect URL (it contains the state parameter).\n');

        const rl = createInterface({ input: stdin, output: stdout });
        let input;
        try {
            input = await rl.question('Paste callback URL: ');
        } finally {
            rl.close();
        }
        try {
            const { code, state: extractedState } = extractCodeFromInput(input);
            validateOAuthState(extractedState, state);
            console.log('\nExchanging authorization code...');
            const result = await completeOAuthFlow(code, verifier);
            return await recordNewAccount(result, { targetEmail, targetExisted });
        } catch (err) {
            console.error(`\n${c.red}✗ Authentication failed: ${err.message}${c.reset}\n`);
            return { ok: false, email: targetEmail, error: err.message };
        }
    }

    const rawTimeout = Number(config?.loginTimeoutSec);
    const loginTimeoutSec = Number.isInteger(rawTimeout) && rawTimeout > 0 ? rawTimeout : 120;
    const timeoutDesc = loginTimeoutSec >= 60 && loginTimeoutSec % 60 === 0
        ? `${loginTimeoutSec / 60}m`
        : `${loginTimeoutSec}s`;

    // Bind the callback server FIRST (prepareOAuthLogin), so the auth URL
    // carries the redirect_uri of the port actually bound — including a
    // fallback port when the primary is occupied.
    let login;
    try {
        login = await prepareOAuthLogin({ timeoutMs: loginTimeoutSec * 1000 });
    } catch (err) {
        console.error(`\n${c.red}✗${c.reset} ${err.message}\n`);
        return { ok: false, email: targetEmail, error: err.message };
    }
    const { url, verifier, redirectUri, promise, abort } = login;

    console.log('Opening browser for Google authorization...');
    console.log(`(Manual link if browser does not open: ${c.cyan}${url}${c.reset})\n`);
    openBrowser(url);

    console.log(`Listening for OAuth callback on localhost:${login.port} (timeout ${timeoutDesc})...`);
    console.log(`${c.dim}Press ESC or Ctrl+C to cancel...${c.reset}\n`);

    // Raw mode ownership: only restore what we enabled. If stdin was already
    // raw, an outer owner (dashboard) holds it and we leave it alone.
    const weEnabledRaw = !!stdin.isTTY && !stdin.isRaw;
    let keyListener = null;
    let isCancelled = false;

    const cancelPromise = new Promise((_, reject) => {
        if (!stdin.isTTY) return; // never settles; callback/timeout decides
        if (weEnabledRaw) stdin.setRawMode(true);
        readline.emitKeypressEvents(stdin);
        stdin.resume();
        keyListener = (str, key) => {
            const isEsc = key?.name === 'escape' || str === '\x1b';
            const isCtrlC = (key?.ctrl && key?.name === 'c') || str === '\x03';
            if (isEsc || isCtrlC) {
                isCancelled = true;
                try { abort(); } catch {}
                reject(new Error('Login cancelled by user'));
            }
        };
        stdin.on('keypress', keyListener);
    });

    try {
        const code = await Promise.race([promise, cancelPromise]);
        console.log('Authorization received. Exchanging for tokens...');
        const result = await completeOAuthFlow(code, verifier, redirectUri);
        return await recordNewAccount(result, { targetEmail, targetExisted });
    } catch (err) {
        if (isCancelled || /cancelled|abort/i.test(err.message || '')) {
            console.log(`\n${c.yellow}⚠ Login cancelled by user.${c.reset}\n`);
            return { ok: false, email: targetEmail, cancelled: true, error: 'Login cancelled by user.' };
        }
        console.error(`\n${c.red}✗ OAuth sign-in error: ${err.message}${c.reset}\n`);
        return { ok: false, email: targetEmail, error: err.message };
    } finally {
        if (keyListener) stdin.removeListener('keypress', keyListener);
        if (weEnabledRaw) {
            try { stdin.setRawMode(false); } catch {}
            if (!options.keepRawMode) stdin.pause();
        }
    }
}

/* ------------------------------------------------------------------ *
 * Model mappings / backend models
 * ------------------------------------------------------------------ */

export function showModelMappings() {
    const raw = readJsonLenient(CONFIG_FILE);
    const mapping = (raw && typeof raw.modelMapping === 'object' && raw.modelMapping) || {};

    console.log(`\n${c.bold}Claude CLI Alias → Backend Model Mappings:${c.reset}`);
    console.log(`${c.gray}${'─'.repeat(60)}${c.reset}`);
    const entries = Object.entries(mapping);
    if (entries.length === 0) {
        console.log('No custom mappings defined in config.json.');
        return { ok: true, count: 0 };
    }
    for (const [alias, target] of entries) {
        const dest = typeof target === 'string' ? target : (target?.mapping || JSON.stringify(target));
        console.log(`  ${c.cyan}${alias.padEnd(28)}${c.reset} ${c.gray}→${c.reset} ${c.brightGreen}${dest}${c.reset}`);
    }
    console.log(`${c.gray}${'─'.repeat(60)}${c.reset}`);
    console.log(`Total: ${c.bold}${entries.length}${c.reset} model aliases configured.\n`);
    return { ok: true, count: entries.length };
}

export async function showBackendModels(target = null, { refresh = false } = {}) {
    const { accounts } = await loadAccountsStrict();
    if (!accounts || accounts.length === 0) {
        console.log(`\n${c.yellow}▲ No Google accounts configured in ATC pool.${c.reset}`);
        console.log(`  To inspect and use Antigravity models, please add an account first:`);
        console.log(`  ${c.brightCyan}atc add${c.reset}\n`);
        return { ok: false, error: 'No accounts configured.' };
    }

    let bestAcc = null;
    let accountDesc = '';

    if (target) {
        const targetIndex = resolveAccountIndex(accounts, target);
        if (targetIndex === -1) {
            const error = `No account exactly matches "${target}". Use a 1-based index or the full email.`;
            console.error(`\n${c.red}Error:${c.reset} ${error} Run "${c.cyan}atc accounts${c.reset}" to view the account list.\n`);
            return { ok: false, error };
        }
        bestAcc = accounts[targetIndex];
        accountDesc = `Account #${targetIndex + 1}`;
    } else {
        const tierRanks = { ultra: 5, pro: 4, standard: 4, plus: 3, free: 2, unknown: 1 };
        const candidates = [...accounts].sort((a, b) => {
            const tierA = (a.subscription?.tier || 'free').toLowerCase();
            const tierB = (b.subscription?.tier || 'free').toLowerCase();
            const diff = (tierRanks[tierB] || 1) - (tierRanks[tierA] || 1);
            if (diff !== 0) return diff;
            if (isAccountEnabled(a) !== isAccountEnabled(b)) return isAccountEnabled(a) ? -1 : 1;
            if (!!a.isInvalid !== !!b.isInvalid) return a.isInvalid ? 1 : -1;
            return 0;
        });
        bestAcc = candidates[0];
        accountDesc = 'Highest plan account in pool';
    }

    const bestTier = (bestAcc.subscription?.tier || 'unknown').toUpperCase();
    console.log(`\n${c.bold + c.brightCyan}atc${c.reset} ${c.gray}(Antigravity to Claude)${c.reset} — ${c.bold}Backend Model Catalog${c.reset}`);
    console.log(`${c.gray}Probing via:${c.reset} ${c.bold}${bestAcc.email}${c.reset} [${c.brightYellow}${bestTier}${c.reset}] (${accountDesc})`);
    console.log(`${c.gray}Status:${c.reset} ${refresh ? 'Fetching fresh model catalog from Google...' : 'Connecting to Antigravity API...'}`);

    try {
        const token = await getTokenForAccount(bestAcc, new Map());
        const project = await getProjectForAccount(bestAcc, token, new Map());
        const raw = await fetchAvailableModels(token, project);
        const models = raw.models || {};
        const entries = Object.entries(models);

        if (entries.length === 0) {
            console.log(`\n${c.yellow}No models returned from Antigravity backend API.${c.reset}\n`);
            return { ok: false, email: bestAcc.email, error: 'No models returned.' };
        }

        // Cache quotas into the account (reload first, apply by email).
        const quotaModels = {};
        for (const [mId, mData] of entries) {
            if (mData.quotaInfo) {
                quotaModels[mId] = {
                    remainingFraction: mData.quotaInfo.remainingFraction ?? (mData.quotaInfo.resetTime ? 0 : null),
                    resetTime: mData.quotaInfo.resetTime ?? null
                };
            }
        }
        if (Object.keys(quotaModels).length > 0) {
            await mutateAccounts((fresh) => {
                const idx = findByEmail(fresh.accounts, bestAcc.email);
                if (idx === -1) return { save: false };
                fresh.accounts[idx].quota = {
                    ...(fresh.accounts[idx].quota || {}),
                    models: quotaModels,
                    lastChecked: Date.now()
                };
                return { save: true };
            });
        }

        console.log(`\n${c.bold}Model ID                         Display Name                      Capabilities          5h-Cap   Weekly${c.reset}`);
        console.log(`${c.gray}${'─'.repeat(97)}${c.reset}`);

        const now = Date.now();
        for (const [mId, mData] of entries) {
            const paddedId = mId.padEnd(32, ' ');
            const dispName = (mData.displayName || mId).slice(0, 32).padEnd(33, ' ');
            const caps = [];
            if (mData.supportsThinking) caps.push('think');
            if (mData.supportsImages || mData.supportsVideo) caps.push('vision');
            if (mData.recommended) caps.push('rec');
            const capStr = (caps.length > 0 ? `[${caps.join(',')}]` : '').padEnd(20, ' ');

            let fiveStr = ' 100% ';
            let weekStr = ' 100% ';
            if (mData.quotaInfo) {
                const frac = mData.quotaInfo.remainingFraction;
                const rTime = mData.quotaInfo.resetTime;
                const rMs = rTime ? Math.max(0, new Date(rTime).getTime() - now) : 0;
                const isWeekly = rMs > 24 * 3600 * 1000 || mId.includes('argon') || mId.includes('weekly');
                if (typeof frac === 'number') {
                    const pct = Math.round(frac * 100);
                    const pctPadded = `${pct}%`.padStart(5, ' ');
                    if (isWeekly) weekStr = pct === 0 ? `${c.red}0%${c.reset}    ` : `${pctPadded} `;
                    else fiveStr = pct === 0 ? `${c.red}0%${c.reset}    ` : `${pctPadded} `;
                }
            }
            console.log(`  ${c.cyan}${paddedId}${c.reset}${dispName}${c.gray}${capStr}${c.reset}  ${c.brightGreen}${fiveStr}${c.reset}   ${c.brightGreen}${weekStr}${c.reset}`);
        }

        console.log(`${c.gray}${'─'.repeat(97)}${c.reset}`);
        console.log(`Total: ${c.bold}${entries.length}${c.reset} models active and accessible.\n`);
        console.log(`Manage models & shortcuts:`);
        console.log(`  • ${c.cyan}atc mapid${c.reset}        Show Claude Code fake model mappings`);
        console.log(`  • ${c.cyan}atc flex${c.reset}         Instantly map flagship Sonnet & Opus to Google infrastructure`);
        console.log(`  • ${c.cyan}atc${c.reset}              Open interactive dashboard\n`);
        return { ok: true, email: bestAcc.email, count: entries.length };
    } catch (err) {
        console.log(`\n${c.red}Failed to retrieve models from Antigravity API:${c.reset} ${err.message}`);
        console.log(`Try refreshing credentials with: ${c.cyan}atc check${c.reset} or ${c.cyan}atc add${c.reset}\n`);
        return { ok: false, email: bestAcc.email, error: err.message };
    }
}
