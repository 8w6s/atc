import fs from 'fs';
import path from 'path';
import os from 'os';
import { logger } from './utils/logger.js';

function isObject(item) {
    return (item && typeof item === 'object' && !Array.isArray(item));
}

const DENIED_KEYS = ['__proto__', 'constructor', 'prototype'];

const REPLACE_WHOLE_KEYS = new Set(['modelMapping']);

/** Deep-clone plain data (objects/arrays); denied keys are dropped. */
function cloneDeep(value) {
    if (Array.isArray(value)) return value.map(cloneDeep);
    if (isObject(value)) {
        const out = {};
        for (const key of Object.keys(value)) {
            if (DENIED_KEYS.includes(key)) continue;
            out[key] = cloneDeep(value[key]);
        }
        return out;
    }
    return value;
}

/**
 * Deep-merge `source` over `target`. The result never shares nested
 * objects/arrays with either input (in particular not with
 * DEFAULT_CONFIG), so mutating the live config cannot corrupt defaults
 * or the caller's update object. `undefined` in source deletes the key.
 */
function deepMerge(target, source) {
    const output = isObject(target) ? cloneDeep(target) : {};
    if (isObject(source)) {
        Object.keys(source).forEach(key => {
            if (DENIED_KEYS.includes(key)) return;
            if (source[key] === undefined) {
                delete output[key];
                return;
            }
            if (REPLACE_WHOLE_KEYS.has(key) && isObject(source[key])) {
                output[key] = cloneDeep(source[key]);
            } else if (isObject(source[key])) {
                output[key] = deepMerge(isObject(target?.[key]) ? target[key] : {}, source[key]);
            } else {
                // Primitives and arrays (arrays replace wholesale, cloned).
                output[key] = cloneDeep(source[key]);
            }
        });
    }
    return output;
}

// Reload listeners (e.g. constants.js refreshConstants). Notified after a
// successful loadConfig/saveConfig. Re-entrant notifications are dropped
// so a listener that itself reloads/saves cannot loop forever.
const configReloadListeners = new Set();
let notifyingReload = false;

export function onConfigReload(fn) {
    if (typeof fn !== 'function') return () => {};
    configReloadListeners.add(fn);
    return () => configReloadListeners.delete(fn);
}

function notifyConfigReload() {
    if (notifyingReload) return;
    notifyingReload = true;
    try {
        for (const fn of [...configReloadListeners]) {
            try {
                fn(config);
            } catch (err) {
                logger.error('[Config] onConfigReload listener failed:', err);
            }
        }
    } finally {
        notifyingReload = false;
    }
}

// Default config
const DEFAULT_CONFIG = {
    apiKey: '',
    bindHost: '127.0.0.1',
    debug: false,
    devMode: false,
    logLevel: 'info',
    maxRetries: 2,
    retryBaseMs: 1000,
    retryMaxMs: 30000,
    persistTokenCache: false,
    defaultCooldownMs: 10000,  // 10 seconds
    maxWaitBeforeErrorMs: 90000, // 90 seconds
    maxAccounts: 10, // Maximum number of accounts allowed
    globalQuotaThreshold: 0.10, // 0 = disabled, 0.01-0.50 = 5h safety quota floor before rotating away
    weeklyQuotaThreshold: 0.05, // 0 = disabled, 0.01-0.50 = weekly safety quota floor before rotating away
    singleAccountLock: false, // Hard-lock traffic to active account (never auto-rotate)
    showTips: true, // Show scrolling safety/operational tips banner on dashboard startup
    tipsDismissScope: 'session', // 'session' | 'permanent' when pressing X on dashboard
    tipsScrollSpeed: 'normal', // 'slow' | 'normal' | 'fast' | 'static'
    maskEmails: false, // Redact middle characters of account emails on TUI for safe screenshots
    shimmerTitle: true, // Animate metallic sheen on dashboard header title
    hourlyAccountCap: 120, // Soft hourly request cap per account (0 = unlimited)
    pacerDelayMs: 250, // Per-account burst stagger gap in ms (0ms latency when idle, spaces parallel bursts)
    pacerJitterPct: 30, // Random jitter percentage (0-80%) applied around pacerDelayMs
    keepAliveIdleSec: 30, // Per-account HTTP/1.1 keep-alive idle socket timeout in seconds
    sanitizeClientPrompts: true, // Strip third-party SDK billing/identity markers from system prompts
    pauseOnVerifyReq: true, // Hold routing to accounts with pending 403 VALIDATION_REQUIRED link
    upstreamTimeoutSec: 300, // Active upstream stream socket timeout in seconds
    requestThrottlingEnabled: false, // Legacy global pre-request sleep
    requestDelayMs: 200, // Delay in ms when legacy global throttling is enabled
    // Rate limit handling (matches opencode-antigravity-auth)
    rateLimitDedupWindowMs: 2000,  // 2 seconds - prevents concurrent retry storms
    maxConsecutiveFailures: 3,     // Before applying extended cooldown
    extendedCooldownMs: 60000,     // 1 minute extended cooldown
    maxCapacityRetries: 2,         // Max retries for capacity exhaustion
    switchAccountDelayMs: 5000,    // Delay before switching accounts on rate limit
    capacityBackoffTiersMs: [5000, 10000, 20000, 30000, 60000], // Progressive backoff tiers for capacity exhaustion
    modelMapping: {},
    // Antigravity client version sent to Cloud Code (X-Client-Version / User-Agent).
    // Empty = auto-detect from local Antigravity install, then hardcoded fallback.
    // The backend hides newer models from outdated client versions.
    antigravityClientVersion: '',
    antigravityIdeVersion: '',
    oauth: {
        clientId: process.env.GOOGLE_OAUTH_CLIENT_ID || '',
        clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET || ''
    },
    loginTimeoutSec: 120, // OAuth login callback timeout in seconds (default 120s / 2m)
    quotaRefreshTtlSec: 300, // Cache lifetime for live quota probes (seconds)
    // Outbound forward proxy IP pool configuration
    proxyPoolEnabled: false, // Enable outbound proxy IP rotation
    proxyIpPool: [], // List of HTTP/HTTPS proxy URLs (e.g. http://user:pass@ip:port)
    proxyRotationStrategy: 'sticky-account', // 'sticky-account' | 'round-robin' | 'random'
    proxyFallbackDirect: true, // Fallback to direct connection if all proxies fail
    proxyTimeoutMs: 10000, // Proxy CONNECT timeout in milliseconds
    // Claude Desktop integration
    claudeDesktopSync: true, // Automatically synchronize proxy config to Claude Desktop
    claudeDesktopConfigPath: '', // Custom path to claude_desktop_config.json (empty = auto)
    burstDefenseLimit: 15, // Max bursts per 10s window before safety pacer enforces delay
    tipsHighContrast: true, // High-contrast styling for safety tips ribbon
    customModes: [], // User-defined custom load balancer strategy profiles
    // Account selection strategy configuration
    accountSelection: {
        strategy: 'pipelined',        // Built-in mode name or 'custom:<id>'
        stepThreshold: 0.05,          // 5% quota step before proactive rotation
        requestThreshold: 20,         // Fallback request cap if quota telemetry lags
        minStaySec: 180,              // Minimum stay time (seconds) before proactive rotation
        idleBreakSec: 180,            // Quiet gap (seconds) between prompts for session/custom handover
        // Hybrid strategy tuning (optional - sensible defaults)
        healthScore: {
            initial: 70,              // Starting score for new accounts
            successReward: 1,         // Points on successful request
            rateLimitPenalty: -10,    // Points on rate limit
            failurePenalty: -20,      // Points on other failures
            recoveryPerHour: 10,      // Passive recovery rate (matches health-tracker.js)
            minUsable: 50,            // Minimum score to be selected
            maxScore: 100             // Maximum score cap
        },
        tokenBucket: {
            maxTokens: 50,            // Maximum token capacity
            tokensPerMinute: 6,       // Regeneration rate
            initialTokens: 50         // Starting tokens
        },
        quota: {
            lowThreshold: 0.10,       // 10% - reduce score
            criticalThreshold: 0.05,  // 5% - exclude from candidates
            staleMs: 300000           // 5 min - max age of quota data to trust
        },
        weights: {
            health: 2,                // Weight for health score component
            tokens: 5,                // Weight for token bucket component
            quota: 3,                 // Weight for quota awareness component
            lru: 0.1                  // Weight for LRU freshness component
        }
    }
};

// Config locations
const HOME_DIR = os.homedir();
const CONFIG_DIR = path.join(HOME_DIR, '.config', 'atc');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');

// Ensure config dir exists
if (!fs.existsSync(CONFIG_DIR)) {
    try {
        fs.mkdirSync(CONFIG_DIR, { recursive: true });
    } catch (err) {
        // Ignore
    }
}

// Load config. `config` keeps a stable identity (importers hold the
// reference); its contents are replaced wholesale on load/save. It is a
// deep clone of the defaults, never the defaults object itself.
let config = cloneDeep(DEFAULT_CONFIG);

function replaceConfig(next) {
    for (const k of Object.keys(config)) {
        delete config[k];
    }
    Object.assign(config, next);
}

/** Env overrides apply to the in-memory config only, never to disk. */
function applyEnvOverrides(target) {
    if (process.env.API_KEY) target.apiKey = process.env.API_KEY;
    if (process.env.GOOGLE_OAUTH_CLIENT_ID) {
        target.oauth = { ...(target.oauth || {}), clientId: process.env.GOOGLE_OAUTH_CLIENT_ID };
    }
    if (process.env.GOOGLE_OAUTH_CLIENT_SECRET) {
        target.oauth = { ...(target.oauth || {}), clientSecret: process.env.GOOGLE_OAUTH_CLIENT_SECRET };
    }
    if (process.env.DEBUG === 'true') target.debug = true;
    if (process.env.DEV_MODE === 'true') target.devMode = true;
    if (target.debug && !target.devMode) target.devMode = true;
    return target;
}

function loadConfig() {
    let next = cloneDeep(DEFAULT_CONFIG);
    try {
        let configPath = null;
        if (fs.existsSync(CONFIG_FILE)) {
            configPath = CONFIG_FILE;
        } else if (process.env.ATC_ALLOW_CWD_CONFIG === 'true') {
            // A config.json in the current working directory is NOT trusted
            // by default: running atc inside an untrusted checkout must not
            // silently adopt its apiKey/proxy/oauth settings. Opt in
            // explicitly with ATC_ALLOW_CWD_CONFIG=true.
            const localConfigPath = path.resolve('config.json');
            if (fs.existsSync(localConfigPath)) configPath = localConfigPath;
        }

        if (configPath) {
            const userConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
            if (!isObject(userConfig)) {
                throw new Error(`config root is not an object in ${configPath}`);
            }
            next = deepMerge(DEFAULT_CONFIG, userConfig);
        }
    } catch (error) {
        // Corrupt/unreadable config: keep defaults, log, and leave the
        // file untouched (never delete or overwrite it here).
        logger.error('[Config] Error loading config (keeping defaults, file left untouched):', error);
        next = cloneDeep(DEFAULT_CONFIG);
    }
    replaceConfig(applyEnvOverrides(next));
    notifyConfigReload();
}

// Initial load
loadConfig();

/** Redact the password in a proxy URL, keeping scheme/user/host/port. */
function redactProxyUrl(entry) {
    if (typeof entry !== 'string') return entry;
    // scheme://user:password@host... — password may not contain raw '/' or '@'
    // in a well-formed URL (those must be percent-encoded).
    return entry.replace(
        /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/@:]+):([^/@]*)@/,
        '$1:********@'
    );
}

export function getPublicConfig() {
    // Create a deep copy and redact sensitive fields
    const publicConfig = JSON.parse(JSON.stringify(config));

    // Redact sensitive values
    if (publicConfig.apiKey) publicConfig.apiKey = '********';
    if (publicConfig.oauth?.clientSecret) publicConfig.oauth.clientSecret = '********';
    if (Array.isArray(publicConfig.proxyIpPool)) {
        publicConfig.proxyIpPool = publicConfig.proxyIpPool.map(redactProxyUrl);
    }

    return publicConfig;
}

let configTmpCounter = 0;

/** Atomically write config.json: temp file (0600) in the same dir + rename. */
function writeConfigFileAtomic(json) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true });
    const tmpPath = path.join(CONFIG_DIR, `config.json.${process.pid}.${++configTmpCounter}.tmp`);
    fs.writeFileSync(tmpPath, json, { encoding: 'utf8', mode: 0o600 });
    let renamed = false;
    let lastErr = null;
    for (let attempt = 1; attempt <= 4 && !renamed; attempt++) {
        try {
            fs.renameSync(tmpPath, CONFIG_FILE);
            renamed = true;
        } catch (err) {
            lastErr = err;
            if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') {
                // Windows: transient reader handles; brief sync backoff.
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 35 * attempt);
                continue;
            }
            try { fs.unlinkSync(tmpPath); } catch {}
            throw err;
        }
    }
    if (!renamed) {
        // Fallback in-place write, still 0600.
        try {
            fs.writeFileSync(CONFIG_FILE, json, { encoding: 'utf8', mode: 0o600 });
        } finally {
            try { fs.unlinkSync(tmpPath); } catch {}
        }
        if (lastErr && process.env.DEBUG) {
            logger.warn(`[Config] Atomic rename fallback used (${lastErr.code})`);
        }
    }
    if (process.platform !== 'win32') {
        try { fs.chmodSync(CONFIG_FILE, 0o600); } catch {}
    }
}

/**
 * Remove env-sourced secrets from the object about to be persisted.
 * A secret is written only if that exact value was already on disk, or
 * the caller explicitly passed a different value in `updates`.
 */
function stripEnvSecrets(toPersist, diskRaw, updates) {
    const fields = [
        {
            env: process.env.API_KEY,
            get: (o) => o?.apiKey,
            set: (o, v) => { o.apiKey = v; },
            diskValue: diskRaw?.apiKey,
            updateValue: updates?.apiKey
        },
        {
            env: process.env.GOOGLE_OAUTH_CLIENT_ID,
            get: (o) => o?.oauth?.clientId,
            set: (o, v) => { o.oauth = { ...(o.oauth || {}), clientId: v }; },
            diskValue: diskRaw?.oauth?.clientId,
            updateValue: updates?.oauth?.clientId
        },
        {
            env: process.env.GOOGLE_OAUTH_CLIENT_SECRET,
            get: (o) => o?.oauth?.clientSecret,
            set: (o, v) => { o.oauth = { ...(o.oauth || {}), clientSecret: v }; },
            diskValue: diskRaw?.oauth?.clientSecret,
            updateValue: updates?.oauth?.clientSecret
        }
    ];
    for (const field of fields) {
        if (!field.env) continue;
        if (field.get(toPersist) !== field.env) continue; // explicit different value
        if (field.diskValue === field.env) continue; // already persisted before
        if (field.updateValue !== undefined && field.updateValue !== field.env) continue;
        // Came from the environment: restore whatever was on disk (or '').
        field.set(toPersist, typeof field.diskValue === 'string' ? field.diskValue : '');
    }
}

export function saveConfig(updates) {
    try {
        /*
         * Re-read CONFIG_FILE before merging so a long-lived TUI window with
         * stale in-memory state cannot clobber port relocations or safety
         * settings written concurrently by CLI commands or the daemon.
         */
        let diskRaw = null;
        if (fs.existsSync(CONFIG_FILE)) {
            let diskParsed = null;
            let diskCorrupt = false;
            try {
                diskParsed = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
                if (!isObject(diskParsed)) diskCorrupt = true;
            } catch {
                diskCorrupt = true;
            }
            if (diskCorrupt) {
                // Never silently overwrite a corrupt config: preserve it
                // first; if preservation fails, abort the save entirely.
                let backupPath = `${CONFIG_FILE}.corrupt-${Date.now()}`;
                for (let i = 1; fs.existsSync(backupPath); i++) {
                    backupPath = `${CONFIG_FILE}.corrupt-${Date.now()}-${process.pid}-${i}`;
                }
                try {
                    fs.renameSync(CONFIG_FILE, backupPath);
                } catch (backupErr) {
                    logger.error(`[Config] Existing config is corrupt and could not be preserved (${backupErr.message}); save aborted, file left untouched`);
                    return false;
                }
                logger.warn(`[Config] Existing config was corrupt; preserved as ${backupPath} and writing a fresh config from defaults + updates`);
            } else {
                diskRaw = diskParsed;
            }
        }

        const diskBase = deepMerge(DEFAULT_CONFIG, diskRaw || {});
        const merged = deepMerge(diskBase, isObject(updates) ? updates : {});

        const toPersist = cloneDeep(merged);
        stripEnvSecrets(toPersist, diskRaw, isObject(updates) ? updates : {});
        writeConfigFileAtomic(JSON.stringify(toPersist, null, 2) + '\n');

        // In-memory config reflects the save plus env overrides (which
        // are intentionally not persisted).
        replaceConfig(applyEnvOverrides(cloneDeep(merged)));
        notifyConfigReload();
        return true;
    } catch (error) {
        logger.error('[Config] Failed to save config:', error);
        return false;
    }
}

export function reloadConfig() {
    loadConfig();
    return config;
}

export { config, loadConfig };
