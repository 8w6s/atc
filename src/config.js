import fs from 'fs';
import path from 'path';
import os from 'os';
import { logger } from './utils/logger.js';

function isObject(item) {
    return (item && typeof item === 'object' && !Array.isArray(item));
}

const DENIED_KEYS = ['__proto__', 'constructor', 'prototype'];

const REPLACE_WHOLE_KEYS = new Set(['modelMapping']);

function deepMerge(target, source) {
    const output = { ...target };
    if (isObject(target) && isObject(source)) {
        Object.keys(source).forEach(key => {
            if (DENIED_KEYS.includes(key)) return;
            if (source[key] === undefined) {
                delete output[key];
                return;
            }
            if (REPLACE_WHOLE_KEYS.has(key) && isObject(source[key])) {
                output[key] = { ...source[key] };
            } else if (isObject(source[key])) {
                if (!(key in target) || !isObject(target[key])) {
                    output[key] = deepMerge({}, source[key]);
                } else {
                    output[key] = deepMerge(target[key], source[key]);
                }
            } else {
                output[key] = source[key];
            }
        });
    }
    return output;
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
    searchBackend: 'grounding', // web_search server tool: 'grounding' (Google) | 'obscura' (local headless browser) | 'off'
    cloakMode: 'strip', // systemInstruction sent upstream: 'strip' (Antigravity identity only) | 'neutral' | 'none' | 'legacy'; caller's prompt always rides in the first user turn
    pauseOnVerifyReq: true, // Hold routing to accounts with pending 403 VALIDATION_REQUIRED link
    thinkingBudgetCap: 0, // Max thinking tokens per request (0 = no cap beyond effort scaling)
    dashboardAutoReloadSec: 10, // Dashboard auto-reload interval seconds (0 = off)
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
    // Required: the user's own Google Cloud project ID, entered during
    // `atc init`. Every Cloud Code request is billed to this project.
    customProjectId: '',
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

// Load config
let config = { ...DEFAULT_CONFIG };
let lastConfigMtimeMs = 0;

function configFileMtimeMs() {
    try {
        return fs.statSync(CONFIG_FILE).mtimeMs;
    } catch {
        return 0;
    }
}

function loadConfig() {
    try {
        let next = { ...DEFAULT_CONFIG };
        if (fs.existsSync(CONFIG_FILE)) {
            const fileContent = fs.readFileSync(CONFIG_FILE, 'utf8');
            const userConfig = JSON.parse(fileContent);
            next = deepMerge(DEFAULT_CONFIG, userConfig);
        } else {
            const localConfigPath = path.resolve('config.json');
            if (fs.existsSync(localConfigPath)) {
                const fileContent = fs.readFileSync(localConfigPath, 'utf8');
                const userConfig = JSON.parse(fileContent);
                next = deepMerge(DEFAULT_CONFIG, userConfig);
            }
        }

        if (process.env.API_KEY) next.apiKey = process.env.API_KEY;
        if (process.env.DEBUG === 'true') next.debug = true;
        if (process.env.DEV_MODE === 'true') next.devMode = true;
        if (next.debug && !next.devMode) next.devMode = true;

        for (const k of Object.keys(config)) {
            delete config[k];
        }
        Object.assign(config, next);
        lastConfigMtimeMs = configFileMtimeMs();
    } catch (error) {
        logger.error('[Config] Error loading config:', error);
    }
}

// Initial load
loadConfig();

export function getPublicConfig() {
    // Create a deep copy and redact sensitive fields
    const publicConfig = JSON.parse(JSON.stringify(config));

    // Redact sensitive values
    if (publicConfig.apiKey) publicConfig.apiKey = '********';
    if (publicConfig.oauth?.clientSecret) publicConfig.oauth.clientSecret = '********';

    return publicConfig;
}

export function saveConfig(updates) {
    try {
        /*
         * Re-read CONFIG_FILE before merging so a long-lived TUI window with
         * stale in-memory state cannot clobber port relocations or safety
         * settings written concurrently by CLI commands or the daemon.
         */
        let diskBase = { ...DEFAULT_CONFIG };
        if (fs.existsSync(CONFIG_FILE)) {
            try {
                const diskJson = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
                diskBase = deepMerge(DEFAULT_CONFIG, diskJson);
            } catch {}
        }
        const merged = deepMerge(diskBase, updates);
        for (const k of Object.keys(config)) {
            delete config[k];
        }
        Object.assign(config, merged);

        fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2) + '\n', 'utf8');
        lastConfigMtimeMs = configFileMtimeMs();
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

/*
 * Pick up manual edits to ~/.config/atc/config.json (e.g. modelMapping)
 * without a daemon restart or an explicit /reload call. Cheap stat check;
 * called at the start of request handlers.
 */
export function reloadConfigIfChanged() {
    const mtimeMs = configFileMtimeMs();
    if (mtimeMs && mtimeMs !== lastConfigMtimeMs) {
        loadConfig();
        logger.info('[Config] Reloaded config.json after external edit');
        return true;
    }
    return false;
}

export { config, loadConfig };
