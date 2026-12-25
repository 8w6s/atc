import fs from 'fs';
import path from 'path';
import { ACCOUNT_CONFIG_PATH } from '../constants.js';
import { config, reloadConfig, saveConfig } from '../config.js';
import { loadAccounts } from '../account-manager/storage.js';
import { getClientVersion, generateSmartUserAgent } from '../utils/version-detector.js';
import { getProxyPort, getServicePid } from './terminal-manager.js';
import { getHomeDir, parsePort, readJsonStrict, writeJsonAtomic } from './safe-fs.js';

const c = {
    reset: '\x1b[0m',
    bold: '\x1b[1m',
    dim: '\x1b[2m',
    red: '\x1b[31m',
    green: '\x1b[32m',
    yellow: '\x1b[33m',
    cyan: '\x1b[36m',
    magenta: '\x1b[35m',
    gray: '\x1b[90m',
    bGreen: '\x1b[92m',
    bYellow: '\x1b[93m',
    bCyan: '\x1b[96m',
    bRed: '\x1b[91m'
};

const DEFAULT_PORT = 43128;
// Well-known placeholder keys must never count as "strong" protection for a
// LAN bind: they are printed in docs/source, so anyone on the network knows them.
const KNOWN_WEAK_KEYS = new Set(['atc-local-key', 'changeme', 'change-me', 'password', 'secret', 'test', 'default']);

function maskEmail(email) {
    if (!email || typeof email !== 'string') return 'n/a';
    const [local, domain] = email.split('@');
    if (!domain) return email;
    if (local.length <= 4) return `${local[0] || '*'}***@${domain}`;
    return `${local.slice(0, 3)}..${local.slice(-2)}@${domain}`;
}

function fmtTokens(n) {
    const val = Number(n) || 0;
    if (val >= 1_000_000) return `${(val / 1_000_000).toFixed(2)}M`;
    if (val >= 1_000) return `${(val / 1_000).toFixed(1)}k`;
    return String(val);
}

/** Port from terminal-manager, validated; falls back to the default port. */
export function resolveProxyPort() {
    return parsePort(getProxyPort()) ?? DEFAULT_PORT;
}

/** Headers for local daemon calls, including the API key when configured. */
export function localApiHeaders(extra = {}) {
    const headers = { ...extra };
    if (config.apiKey) headers['x-api-key'] = config.apiKey;
    return headers;
}

async function localFetch(port, pathname, { timeoutMs = 3000, ...init } = {}) {
    return fetch(`http://127.0.0.1:${port}${pathname}`, {
        ...init,
        headers: localApiHeaders(init.headers || {}),
        signal: AbortSignal.timeout(timeoutMs)
    });
}

export function isStrongApiKey(key) {
    if (typeof key !== 'string') return false;
    const trimmed = key.trim();
    return trimmed.length >= 16 && !KNOWN_WEAK_KEYS.has(trimmed.toLowerCase());
}

function isLoopbackHost(host) {
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]';
}

/**
 * Plan `doctor --fix` config repairs. Only values that are clearly invalid or
 * dangerous are patched; deliberate settings (quota floor disabled with 0,
 * LAN bind protected by a strong API key, retries above the recommended 3,
 * hourly cap 0 = unlimited, ...) are kept and reported as warnings instead.
 * Pure: takes a config snapshot, returns { patch, changes, warnings } where
 * each change is { key, from, to, reason }.
 */
export function planDoctorConfigFixes(cfg = {}) {
    const patch = {};
    const changes = [];
    const warnings = [];
    const apply = (key, to, reason) => {
        patch[key] = to;
        changes.push({ key, from: cfg[key], to, reason });
    };

    // maxRetries: valid range 0..10 (recommended <= 3). Only repair values
    // outside the valid range; 4..10 is a deliberate choice, warn only.
    const retries = cfg.maxRetries ?? 2;
    if (typeof retries !== 'number' || !Number.isFinite(retries) || retries < 0 || retries > 10) {
        apply('maxRetries', 2, `maxRetries=${JSON.stringify(cfg.maxRetries)} is outside the valid range 0-10`);
    } else if (!Number.isInteger(retries)) {
        apply('maxRetries', Math.round(retries), 'maxRetries must be an integer');
    } else if (retries > 3) {
        warnings.push(`maxRetries=${retries} is above the recommended maximum of 3 (kept as configured)`);
    }

    // globalQuotaThreshold: documented 0 = disabled, 0.01..0.50 = floor.
    // 0 is a deliberate opt-out (warn unless single-account lock covers it);
    // only out-of-range values are repaired.
    const floor = cfg.globalQuotaThreshold ?? 0.10;
    if (typeof floor !== 'number' || !Number.isFinite(floor) || floor < 0 || floor > 1) {
        apply('globalQuotaThreshold', 0.10, `globalQuotaThreshold=${JSON.stringify(cfg.globalQuotaThreshold)} is outside the valid range 0-1`);
    } else if (floor > 0 && floor < 0.01) {
        apply('globalQuotaThreshold', 0.01, 'globalQuotaThreshold below the documented minimum floor of 0.01');
    } else if (floor > 0.50) {
        warnings.push(`globalQuotaThreshold=${floor} is above the documented maximum of 0.50 (kept as configured)`);
    } else if (floor === 0 && !cfg.singleAccountLock) {
        warnings.push('globalQuotaThreshold=0 disables the quota floor and single-account lock is OFF (kept as configured; consider "atc lock on" or a floor >= 0.01)');
    }

    // bindHost: missing/invalid -> loopback. Wildcard/LAN bind is kept when a
    // strong API key protects it (deliberate LAN setup), repaired otherwise.
    const bindHost = typeof cfg.bindHost === 'string' ? cfg.bindHost.trim() : cfg.bindHost;
    if (!bindHost || typeof bindHost !== 'string') {
        apply('bindHost', '127.0.0.1', 'bindHost is missing or not a string');
    } else if (!isLoopbackHost(bindHost)) {
        if (isStrongApiKey(cfg.apiKey)) {
            warnings.push(`bindHost=${bindHost} exposes the proxy beyond loopback; kept because a strong apiKey is configured — make sure LAN clients are trusted`);
        } else {
            apply('bindHost', '127.0.0.1', `bindHost=${bindHost} exposes the proxy beyond loopback without a strong apiKey`);
        }
    }

    // pacerDelayMs / hourlyAccountCap: undefined means "use default" and is
    // left alone; only present-but-invalid values are repaired.
    // hourlyAccountCap 0 = unlimited is deliberate.
    if (cfg.pacerDelayMs !== undefined) {
        const pacer = cfg.pacerDelayMs;
        if (typeof pacer !== 'number' || !Number.isFinite(pacer) || pacer < 0 || pacer > 60000) {
            apply('pacerDelayMs', 250, `pacerDelayMs=${JSON.stringify(pacer)} is outside the valid range 0-60000`);
        }
    }
    if (cfg.hourlyAccountCap !== undefined) {
        const cap = cfg.hourlyAccountCap;
        if (typeof cap !== 'number' || !Number.isFinite(cap) || cap < 0) {
            apply('hourlyAccountCap', 120, `hourlyAccountCap=${JSON.stringify(cap)} is invalid (0 = unlimited, otherwise a positive number)`);
        }
    }

    return { patch, changes, warnings };
}

/**
 * Decide whether the Antigravity version looks really detected or is just the
 * hardcoded fallback constant. version-detector only exposes the resolved
 * string, so: an explicit env/config override counts as user-specified, a
 * version different from the fallback constant must have been detected, and a
 * version exactly equal to the fallback constant is unconfirmable (reported
 * as unknown/warn instead of a false green).
 */
export function assessAntigravityFingerprint({ clientVersion, userAgent, env = process.env, cfg = config } = {}) {
    const fallbackClient = env.ANTIGRAVITY_CLIENT_VERSION_FALLBACK || '2.28.2';
    const fallbackUa = env.FALLBACK_ANTIGRAVITY_VERSION || '2.28.2';
    const uaVersion = (String(userAgent || '').match(/antigravity\/hub\/([0-9][^\s(]*)/) || [])[1] || null;
    const hasCl = String(userAgent || '').includes('cl=');

    const explicit = Boolean(
        env.ANTIGRAVITY_CLIENT_VERSION || cfg?.antigravityClientVersion ||
        env.FALLBACK_ANTIGRAVITY_VERSION || cfg?.antigravityIdeVersion
    );
    if (explicit) {
        return { ok: true, warn: false, source: 'override', detail: `${clientVersion} (explicit env/config override${hasCl ? ', matched changelist tuple' : ''})` };
    }
    const detected = (clientVersion && clientVersion !== fallbackClient) ||
        (uaVersion && uaVersion !== fallbackUa);
    if (detected) {
        return { ok: true, warn: false, source: 'detected', detail: `${clientVersion} (detected from local Antigravity install${hasCl ? ', matched changelist tuple' : ', no changelist tuple'})` };
    }
    return {
        ok: false,
        warn: true,
        source: 'fallback',
        detail: `unknown — no local Antigravity install detected, using fallback version ${clientVersion || fallbackClient} (fingerprint not verified)`
    };
}

export async function runDoctor({ fix = false, restartDaemon = null } = {}) {
    reloadConfig();
    let port = resolveProxyPort();
    const home = getHomeDir();
    const claudeSettingsPath = home ? path.join(home, '.claude', 'settings.json') : null;
    const checks = [];
    const appliedChanges = [];
    const fixWarnings = [];

    console.log(`\n${c.bold + c.bCyan}🩺 atc System & Anti-Ban Hygiene Doctor${c.reset}\n`);

    // 1. Antigravity installation & UA tuple check
    const fingerprint = assessAntigravityFingerprint({
        clientVersion: getClientVersion(),
        userAgent: generateSmartUserAgent()
    });
    checks.push({
        ok: fingerprint.ok,
        warn: fingerprint.warn,
        label: 'Antigravity Binary Fingerprint',
        detail: fingerprint.detail
    });

    // Probe the daemon BEFORE changing anything: --fix must never start a
    // daemon the user deliberately stopped; it may only restart one that was
    // already running (or reload it after a config repair).
    let health = null;
    try {
        const res = await localFetch(port, '/health', { timeoutMs: 2500 });
        if (res.ok) health = await res.json();
    } catch {}
    const pidOnDisk = getServicePid();
    const daemonWasRunning = Boolean(health || pidOnDisk);
    const hasModernCaps = () => Array.isArray(health?.capabilities) && health.capabilities.includes('isolated-tls');

    // 2. Config safety guards check (+ conservative --fix)
    let plan = planDoctorConfigFixes(config);
    let configChanged = false;
    let bindHostChanged = false;
    if (fix && plan.changes.length > 0) {
        if (saveConfig(plan.patch)) {
            reloadConfig();
            configChanged = true;
            bindHostChanged = plan.changes.some((ch) => ch.key === 'bindHost');
            appliedChanges.push(...plan.changes.map((ch) => ({
                ...ch,
                describe: `config.${ch.key}: ${JSON.stringify(ch.from)} -> ${JSON.stringify(ch.to)} (${ch.reason})`
            })));
        } else {
            fixWarnings.push('failed to save config repairs; config left unchanged');
        }
    }
    if (configChanged) plan = planDoctorConfigFixes(config);
    fixWarnings.push(...plan.warnings);

    const guardsOk = plan.changes.length === 0;
    checks.push({
        ok: guardsOk && plan.warnings.length === 0,
        warn: guardsOk && plan.warnings.length > 0,
        label: 'Anti-Burst & Quota Floor Guards',
        detail: `floor=${Math.round((config.globalQuotaThreshold ?? 0) * 100)}%, pacer=${config.pacerDelayMs ?? 250}ms, stay=${config.accountSelection?.minStaySec ?? 180}s, retries=${config.maxRetries ?? 2}, cap=${config.hourlyAccountCap ?? 120}/h, lock=${config.singleAccountLock ? 'ON' : 'OFF'}, bind=${config.bindHost || '127.0.0.1'}` +
            (plan.changes.length > 0 && !fix ? ` — ${plan.changes.length} invalid value(s), run "atc doctor --fix"` : '')
    });

    // 3. Live daemon health & engine generation check
    let daemonNote = '';
    if (fix && daemonWasRunning && (!health || !hasModernCaps() || bindHostChanged)) {
        // Daemon was already running but is legacy/unreachable, or a bindHost
        // repair needs a rebind: restarting it is safe.
        if (typeof restartDaemon === 'function') {
            const restartRes = await restartDaemon();
            port = parsePort(restartRes?.port) ?? resolveProxyPort();
            appliedChanges.push({ describe: `restarted already-running daemon on port ${port} (${bindHostChanged ? 'bindHost changed' : 'legacy/unreachable daemon'})` });
            health = null;
            try {
                const res = await localFetch(port, '/health', { timeoutMs: 3000 });
                if (res.ok) health = await res.json();
            } catch {}
        } else {
            daemonNote = 'run "atc restart" to apply';
        }
    } else if (fix && configChanged && health && hasModernCaps()) {
        try {
            await localFetch(port, '/reload', { method: 'POST', timeoutMs: 1500 });
            appliedChanges.push({ describe: 'reloaded running daemon to apply config repairs' });
        } catch {
            daemonNote = 'config repaired but daemon reload failed; run "atc restart"';
        }
    } else if (fix && !daemonWasRunning) {
        // Deliberately do NOT auto-start: the user may have stopped it on purpose.
        daemonNote = 'daemon is offline and was NOT auto-started (it may be stopped on purpose); run "atc start" if you want it running';
    }

    const modernNow = hasModernCaps();
    checks.push({
        ok: Boolean(health && modernNow),
        label: 'Proxy Daemon & Isolated TLS Engine',
        detail: health
            ? (modernNow
                ? `online on 127.0.0.1:${port} (PID ${health.pid || pidOnDisk || 'active'}, ${health.latencyMs}ms cached /health)`
                : `legacy daemon on port ${port} missing isolated-tls capabilities (run "atc doctor --fix" or "atc restart")`)
            : `offline on port ${port} (run "atc start")${daemonNote ? ` — ${daemonNote}` : ''}`
    });

    // 4. Token counter endpoint check
    let countTokensOk = false;
    if (health) {
        try {
            const ctRes = await localFetch(port, '/v1/messages/count_tokens', {
                method: 'POST',
                timeoutMs: 2000,
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [{ role: 'user', content: 'ping' }] })
            });
            if (ctRes.ok) {
                const ctJson = await ctRes.json();
                countTokensOk = typeof ctJson.input_tokens === 'number' && ctJson.input_tokens > 0;
            }
        } catch {}
    }
    checks.push({
        ok: countTokensOk,
        label: 'Local Token Counter (/v1/messages/count_tokens)',
        detail: countTokensOk ? '200 OK (offline estimation, 0 upstream calls)' : 'unavailable (daemon offline or outdated)'
    });

    // 5. Claude Code settings alignment. --fix only repairs settings that
    // already point at a local atc endpoint (stale port/key from a previous
    // sync) or creates the file when missing; a deliberate third-party
    // endpoint is kept and warned about, never overwritten.
    let claudeAligned = false;
    let claudeWarn = false;
    let claudeDetail = claudeSettingsPath ? '~/.claude/settings.json missing' : 'home directory unknown, cannot locate ~/.claude/settings.json';
    const expectedUrl = `http://localhost:${port}`;
    const expectedKey = config.apiKey || 'atc-local-key';
    if (!config.apiKey) {
        fixWarnings.push('config.apiKey is empty; Claude Code settings use the well-known placeholder key — set a real apiKey in config');
    }

    if (claudeSettingsPath && fs.existsSync(claudeSettingsPath)) {
        try {
            const { value: cs } = readJsonStrict(claudeSettingsPath, {});
            const curUrl = cs?.env?.ANTHROPIC_BASE_URL || '';
            const curKey = cs?.env?.ANTHROPIC_API_KEY || '';
            claudeAligned = (curUrl === expectedUrl || curUrl === `http://127.0.0.1:${port}`) && curKey === expectedKey;
            const pointsAtLocalAtc = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(curUrl);
            if (!claudeAligned && fix && pointsAtLocalAtc) {
                const next = { ...cs, env: { ...(cs.env || {}) } };
                const changes = [];
                if (next.env.ANTHROPIC_BASE_URL !== expectedUrl) {
                    changes.push(`~/.claude/settings.json env.ANTHROPIC_BASE_URL: ${JSON.stringify(curUrl)} -> ${JSON.stringify(expectedUrl)}`);
                    next.env.ANTHROPIC_BASE_URL = expectedUrl;
                }
                if (next.env.ANTHROPIC_API_KEY !== expectedKey) {
                    changes.push('~/.claude/settings.json env.ANTHROPIC_API_KEY: (stale key) -> (current config apiKey)');
                    next.env.ANTHROPIC_API_KEY = expectedKey;
                }
                writeJsonAtomic(claudeSettingsPath, next);
                appliedChanges.push(...changes.map((describe) => ({ describe })));
                claudeAligned = true;
                claudeDetail = `repaired stale local endpoint -> ${expectedUrl}`;
            } else if (!claudeAligned && curUrl && !pointsAtLocalAtc) {
                claudeWarn = true;
                claudeDetail = `points at ${curUrl} (not local atc) — kept as configured, not overwritten`;
            } else {
                claudeDetail = claudeAligned ? `synced (${curUrl})` : `mismatch (found ${curUrl || 'unset'}, expected ${expectedUrl})`;
            }
        } catch (err) {
            claudeDetail = `invalid JSON, left untouched: ${err.message}`;
        }
    } else if (claudeSettingsPath && fix) {
        writeJsonAtomic(claudeSettingsPath, { env: { ANTHROPIC_BASE_URL: expectedUrl, ANTHROPIC_API_KEY: expectedKey } });
        appliedChanges.push({ describe: `created ~/.claude/settings.json -> ${expectedUrl}` });
        claudeAligned = true;
        claudeDetail = `created -> ${expectedUrl}`;
    }

    checks.push({
        ok: claudeAligned,
        warn: claudeWarn,
        label: 'Claude Code CLI Endpoint Sync',
        detail: claudeDetail
    });

    // 6. Account pool health check
    const { accounts } = await loadAccounts(ACCOUNT_CONFIG_PATH);
    const enabledAccs = accounts.filter((a) => a.enabled !== false);
    const invalidAccs = enabledAccs.filter((a) => a.isInvalid);
    const verifyAccs = invalidAccs.filter((a) => a.verifyUrl);
    checks.push({
        ok: enabledAccs.length > 0 && invalidAccs.length === 0,
        warn: enabledAccs.length > 0 && invalidAccs.length > 0 && invalidAccs.length < enabledAccs.length,
        label: 'Saved Google Account Pool',
        detail: `${enabledAccs.length} enabled, ${enabledAccs.length - invalidAccs.length} healthy, ${invalidAccs.length} flagged${verifyAccs.length > 0 ? ` (${verifyAccs.length} need browser verify)` : ''}`
    });

    for (const item of checks) {
        const icon = item.ok ? `${c.bGreen}✓${c.reset}` : (item.warn ? `${c.bYellow}▲${c.reset}` : `${c.bRed}✗${c.reset}`);
        console.log(`  ${icon} ${c.bold}${item.label}:${c.reset} ${item.detail}`);
    }

    if (appliedChanges.length > 0) {
        console.log(`\n  ${c.bold}Changes applied by --fix:${c.reset}`);
        for (const ch of appliedChanges) console.log(`    ${c.cyan}-${c.reset} ${ch.describe}`);
    }
    if (fixWarnings.length > 0) {
        console.log(`\n  ${c.bold}Warnings (kept as configured):${c.reset}`);
        for (const w of fixWarnings) console.log(`    ${c.bYellow}▲${c.reset} ${w}`);
    }

    const failed = checks.filter((x) => !x.ok && !x.warn);
    const warned = checks.filter((x) => !x.ok && x.warn);
    console.log('');
    if (failed.length === 0 && warned.length === 0) {
        console.log(`  ${c.bGreen}All core checks healthy.${c.reset}\n`);
    } else if (failed.length === 0) {
        console.log(`  ${c.bYellow}Core checks pass with ${warned.length} warning(s) above.${c.reset}\n`);
    } else if (!fix) {
        console.log(`  ${c.bYellow}${failed.length} issue(s) detected.${c.reset} Run ${c.bCyan}atc doctor --fix${c.reset} to repair automatically.\n`);
    } else {
        console.log(`  ${c.bYellow}${failed.length} issue(s) still require attention.${c.reset}\n`);
    }

    return { ok: failed.length === 0, checks, port, changes: appliedChanges, warnings: fixWarnings };
}

export async function showTelemetryStats() {
    reloadConfig();
    const port = resolveProxyPort();
    let snap = null;
    try {
        const res = await localFetch(port, '/api/telemetry?limit=20', { timeoutMs: 3000 });
        if (res.ok) snap = await res.json();
    } catch {}

    console.log(`\n${c.bold + c.bCyan}📊 atc Proxy Telemetry & Token Usage${c.reset}\n`);

    if (!snap) {
        console.log(`  ${c.yellow}▲ Telemetry unavailable on port ${port}.${c.reset} Ensure modern daemon is running (${c.cyan}atc doctor --fix${c.reset}).\n`);
        return { ok: false, port };
    }

    const w24 = snap.window24h || {};
    const w7 = snap.window7d || {};
    const err24 = (w24.errors?.['429'] || 0) + (w24.errors?.['403'] || 0) + (w24.errors?.['5xx'] || 0) + (w24.errors?.other || 0);

    console.log(`  ${c.bold}LAST 24 HOURS${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} Requests:      ${c.bGreen}${w24.totalRequests || 0}${c.reset}  ${c.gray}(7d: ${w7.totalRequests || 0})${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} Input Tokens:  ${c.bCyan}${fmtTokens(w24.inputTokens)}${c.reset}  ${c.gray}(7d: ${fmtTokens(w7.inputTokens)})${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} Output Tokens: ${c.magenta}${fmtTokens(w24.outputTokens)}${c.reset}  ${c.gray}(7d: ${fmtTokens(w7.outputTokens)})${c.reset}`);
    console.log(`  ${c.cyan}└─${c.reset} Upstream Errs: ${err24 > 0 ? c.bYellow : c.green}${err24}${c.reset} ${c.gray}(429: ${w24.errors?.['429'] || 0}, 403: ${w24.errors?.['403'] || 0}, 5xx: ${w24.errors?.['5xx'] || 0})${c.reset}\n`);

    const modelEntries = Object.entries(w24.byModel || {}).sort((a, b) => b[1] - a[1]);
    if (modelEntries.length > 0) {
        console.log(`  ${c.bold}BY TARGET MODEL (24H)${c.reset}`);
        for (const [m, count] of modelEntries) {
            console.log(`  • ${c.cyan}${m.padEnd(28)}${c.reset} ${c.bold}${count}${c.reset} reqs`);
        }
        console.log('');
    }

    const accEntries = Object.entries(w24.byAccount || {}).sort((a, b) => b[1].requests - a[1].requests);
    if (accEntries.length > 0) {
        console.log(`  ${c.bold}BY ACCOUNT (24H)${c.reset}`);
        for (const [email, st] of accEntries) {
            console.log(
                `  • ${c.bCyan}${maskEmail(email).padEnd(22)}${c.reset} ` +
                `${String(st.requests).padStart(4)} reqs | in:${fmtTokens(st.inputTokens).padStart(6)} | out:${fmtTokens(st.outputTokens).padStart(6)} | errs:${st.errors}`
            );
        }
        console.log('');
    }
    return { ok: true, port };
}

function formatLogLine(ev) {
    const time = (ev.ts || '').slice(11, 19) || '--:--:--';
    const statusColor = ev.status >= 500 ? c.bRed : (ev.status >= 400 ? c.bYellow : c.bGreen);
    const route = ev.reqModel && ev.reqModel !== ev.targetModel
        ? `${ev.reqModel} -> ${ev.targetModel}`
        : (ev.targetModel || ev.reqModel || 'unknown');
    const acc = maskEmail(ev.account);
    const ttft = ev.ttftMs !== null && ev.ttftMs !== undefined ? `TTFT ${ev.ttftMs}ms` : '';
    const dur = `${ev.durationMs || 0}ms`;
    const timing = ttft ? `${ttft} / ${dur}` : dur;
    return `  ${c.gray}${time}${c.reset}  ${statusColor}${String(ev.status).padEnd(3)}${c.reset}  ${c.cyan}${route.padEnd(38)}${c.reset}  ${acc.padEnd(20)}  ${timing.padEnd(18)}  ${c.dim}in:${fmtTokens(ev.inputTokens)} out:${fmtTokens(ev.outputTokens)}${c.reset}`;
}

/** Clamp a requested log limit to 1..1000; NaN/non-finite falls back to 30. */
export function clampLogLimit(limit, fallback = 30) {
    const n = typeof limit === 'number' ? limit : Number(limit);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(1000, Math.max(1, Math.floor(n)));
}

function eventKey(ev) {
    if (ev && typeof ev.seq === 'number' && Number.isFinite(ev.seq)) return `seq:${ev.seq}`;
    return `ts:${ev?.ts || ''}|${ev?.account || ''}|${ev?.status || ''}|${ev?.reqModel || ''}|${ev?.durationMs || ''}`;
}

export async function showLiveLogs({ limit = 30, follow = false } = {}) {
    reloadConfig();
    const port = resolveProxyPort();
    const safeLimit = clampLogLimit(limit);
    let lastSeq = 0;
    const seen = new Set();

    const printEvents = (events) => {
        let printed = 0;
        for (const ev of events || []) {
            const key = eventKey(ev);
            if (seen.has(key)) continue;
            if (typeof ev?.seq === 'number' && ev.seq <= lastSeq && seen.size > 0) continue;
            seen.add(key);
            if (typeof ev?.seq === 'number' && ev.seq > lastSeq) lastSeq = ev.seq;
            console.log(formatLogLine(ev));
            printed++;
        }
        return printed;
    };

    try {
        const res = await localFetch(port, `/api/telemetry?limit=${safeLimit}`, { timeoutMs: 3000 });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const snap = await res.json();
        const events = snap.recentRequests || [];

        console.log(`\n${c.bold + c.bCyan}📡 atc Recent Request Stream${c.reset} ${c.gray}(127.0.0.1:${port})${c.reset}\n`);
        if (events.length === 0) {
            console.log(`  ${c.gray}(No requests recorded in this daemon session yet)${c.reset}`);
        } else {
            printEvents(events);
        }
        if (typeof snap.latestSeq === 'number' && snap.latestSeq > lastSeq) lastSeq = snap.latestSeq;
    } catch (err) {
        console.log(`\n  ${c.red}✗ Unable to read live telemetry on port ${port}:${c.reset} ${err.message}\n`);
        return { ok: false, port };
    }

    if (!follow) {
        console.log('');
        return { ok: true, port };
    }

    console.log(`\n  ${c.gray}Following live requests (Ctrl+C to stop)...${c.reset}`);
    let stopped = false;
    let wakeSleep = null;
    const onSignal = () => {
        stopped = true;
        if (wakeSleep) wakeSleep();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
        // Sequential await loop: the next poll only starts after the previous
        // request finished, so slow responses can never overlap/stack up.
        while (!stopped) {
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 1200);
                wakeSleep = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            wakeSleep = null;
            if (stopped) break;
            try {
                const res = await localFetch(port, `/api/telemetry?since=${lastSeq}&limit=${safeLimit}`, { timeoutMs: 2000 });
                if (!res.ok) continue;
                const snap = await res.json();
                printEvents(snap.recentRequests || []);
                if (typeof snap.latestSeq === 'number' && snap.latestSeq > lastSeq) lastSeq = snap.latestSeq;
            } catch {
                // Transient daemon hiccup: keep following, next poll retries.
            }
        }
    } finally {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
        console.log('');
    }
    return { ok: true, port };
}

/**
 * Parse the `atc lock [arg]` argument. Pure, so it is unit-testable.
 * No arg -> toggle; 'status' -> report only; on/true/1/enable and
 * off/false/0/disable (also boolean/number equivalents) -> set.
 * Anything else is invalid and must not change state.
 */
export function parseSingleAccountLockArg(modeArg, currentValue = false) {
    const current = !!currentValue;
    if (modeArg === undefined || modeArg === null || (typeof modeArg === 'string' && modeArg.trim() === '')) {
        return { ok: true, action: 'set', value: !current };
    }
    if (typeof modeArg === 'boolean') return { ok: true, action: 'set', value: modeArg };
    if (typeof modeArg === 'number') {
        if (modeArg === 1) return { ok: true, action: 'set', value: true };
        if (modeArg === 0) return { ok: true, action: 'set', value: false };
        return { ok: false, action: 'invalid', arg: String(modeArg) };
    }
    const arg = String(modeArg).trim().toLowerCase();
    if (arg === 'status') return { ok: true, action: 'status', value: current };
    if (arg === 'on' || arg === 'true' || arg === '1' || arg === 'enable') return { ok: true, action: 'set', value: true };
    if (arg === 'off' || arg === 'false' || arg === '0' || arg === 'disable') return { ok: true, action: 'set', value: false };
    return { ok: false, action: 'invalid', arg: String(modeArg) };
}

export async function toggleSingleAccountLock(modeArg) {
    reloadConfig();
    const current = !!config.singleAccountLock;
    const parsed = parseSingleAccountLockArg(modeArg, current);

    if (!parsed.ok) {
        const message = `Invalid argument "${parsed.arg}" for "atc lock". Use: atc lock [on|off|true|false|1|0|enable|disable|status] (no argument toggles). Lock state unchanged (${current ? 'ON' : 'OFF'}).`;
        console.error(`\n  ${c.bRed}✗${c.reset} ${message}\n`);
        // bin/cli.js awaits this without inspecting the result, so also set
        // the exit code; callers that do check get { ok: false, error }.
        process.exitCode = 1;
        return { ok: false, error: message, value: current };
    }

    if (parsed.action === 'status') {
        console.log(`\n  Single-Account Lock is currently: ${current ? c.bYellow + 'ON (Locked)' : c.bGreen + 'OFF (Pool active)'}${c.reset}\n`);
        return { ok: true, action: 'status', value: current };
    }

    const nextVal = parsed.value;
    if (!saveConfig({ singleAccountLock: nextVal })) {
        const message = 'Failed to save config; Single-Account Lock state unchanged.';
        console.error(`\n  ${c.bRed}✗${c.reset} ${message}\n`);
        process.exitCode = 1;
        return { ok: false, error: message, value: current };
    }
    const port = resolveProxyPort();
    try {
        await localFetch(port, '/reload', { method: 'POST', timeoutMs: 1500 });
    } catch {}

    console.log(
        `\n  ${c.bGreen}✓${c.reset} Single-Account Lock: ${nextVal ? c.bYellow + 'ON (traffic pinned to active account; auto-rotation disabled)' : c.bGreen + 'OFF (pipelined rotation active)'}${c.reset}\n`
    );
    return { ok: true, action: 'set', value: nextVal };
}
