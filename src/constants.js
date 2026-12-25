/**
 * Constants for Antigravity Cloud Code API integration
 * Based on: https://github.com/NoeFabris/opencode-antigravity-auth
 */

import { homedir, platform, arch } from 'os';
import { join } from 'path';
import { config, onConfigReload } from './config.js';
import { generateSmartUserAgent } from './utils/version-detector.js';
import { getRegisteredModel } from './cloudcode/model-registry.js';

/**
 * Get the Antigravity database path based on the current platform.
 * - macOS: ~/Library/Application Support/Antigravity/...
 * - Windows: ~/AppData/Roaming/Antigravity/...
 * - Linux/other: ~/.config/Antigravity/...
 * @returns {string} Full path to the Antigravity state database
 */
function getAntigravityDbPath() {
    const home = homedir();
    switch (platform()) {
        case 'darwin':
            return join(home, 'Library/Application Support/Antigravity/User/globalStorage/state.vscdb');
        case 'win32':
            return join(home, 'AppData/Roaming/Antigravity/User/globalStorage/state.vscdb');
        default: // linux, freebsd, etc.
            return join(home, '.config/Antigravity/User/globalStorage/state.vscdb');
    }
}

/**
 * Generate platform-specific User-Agent string.
 * @returns {string} User-Agent in format "antigravity/hub/version os/arch"
 */
export function getPlatformUserAgent() {
    return generateSmartUserAgent();
}

// IDE Type enum (numeric values as expected by Cloud Code API)
// Reference: Antigravity binary analysis - google.internal.cloud.code.v1internal.ClientMetadata.IdeType
export const IDE_TYPE = {
    UNSPECIFIED: 0,
    JETSKI: 10,        // Internal codename for Gemini CLI
    ANTIGRAVITY: 9,
    PLUGINS: 7
};

// Platform enum (as specified in Antigravity binary)
export const PLATFORM = {
    UNSPECIFIED: 0,
    DARWIN_AMD64: 1,
    DARWIN_ARM64: 2,
    LINUX_AMD64: 3,
    LINUX_ARM64: 4,
    WINDOWS_AMD64: 5
};

// Plugin type enum (as specified in Antigravity binary)
export const PLUGIN_TYPE = {
    UNSPECIFIED: 0,
    CLOUD_CODE: 1,
    GEMINI: 2
};

/**
 * Get the platform enum value based on the current OS.
 * @returns {number} Platform enum value
 */
function getPlatformEnum() {
    const os = platform();
    const architecture = arch();

    if (os === 'darwin') {
        return architecture === 'arm64' ? PLATFORM.DARWIN_ARM64 : PLATFORM.DARWIN_AMD64;
    } else if (os === 'linux') {
        return architecture === 'arm64' ? PLATFORM.LINUX_ARM64 : PLATFORM.LINUX_AMD64;
    } else if (os === 'win32') {
        return PLATFORM.WINDOWS_AMD64;
    }
    return PLATFORM.UNSPECIFIED;
}

// Centralized client metadata (used in request bodies for loadCodeAssist, onboardUser, etc.)
// Using numeric enum values as expected by the Cloud Code API
export const CLIENT_METADATA = {
    ideType: IDE_TYPE.ANTIGRAVITY,   // 6 - identifies as Antigravity client
    platform: getPlatformEnum(),      // Runtime platform detection
    pluginType: PLUGIN_TYPE.GEMINI    // 2
};

// Cloud Code API endpoints (in fallback order)
const ANTIGRAVITY_ENDPOINT_DAILY = 'https://daily-cloudcode-pa.googleapis.com';
const ANTIGRAVITY_ENDPOINT_PROD = 'https://cloudcode-pa.googleapis.com';

// Endpoint fallback order (daily → prod)
export const ANTIGRAVITY_ENDPOINT_FALLBACKS = [
    ANTIGRAVITY_ENDPOINT_DAILY,
    ANTIGRAVITY_ENDPOINT_PROD
];

export const ANTIGRAVITY_HEADERS = {
    get 'User-Agent'() {
        return getPlatformUserAgent();
    },
    'Content-Type': 'application/json'
};

export const LOAD_CODE_ASSIST_ENDPOINTS = ANTIGRAVITY_ENDPOINT_FALLBACKS;

// Endpoint order for onboardUser (same as generateContent fallbacks)
export const ONBOARD_USER_ENDPOINTS = ANTIGRAVITY_ENDPOINT_FALLBACKS;

// Headers for loadCodeAssist API
// Matches the minimal headers seen in the binary's u() method
export const LOAD_CODE_ASSIST_HEADERS = ANTIGRAVITY_HEADERS;

// Default project ID if none can be discovered
export const DEFAULT_PROJECT_ID = 'rising-fact-p41fc';

/*
 * Config-derived constants. These are `let` live bindings recomputed by
 * refreshConstants() whenever the config is loaded/saved (registered via
 * onConfigReload below), so editing config.json + reload takes effect
 * without a restart for code that reads the imported binding at use time.
 * (Code that copies a value into its own const at module init will still
 * hold the old value.)
 *
 * Validation: a configured 0 is honored where it is meaningful
 * (maxRetries, cooldowns, delays, ...). Negative, NaN, infinite or
 * non-number values fall back to the defaults from config.js.
 */
export let TOKEN_REFRESH_INTERVAL_MS = 5 * 60 * 1000;
export let REQUEST_BODY_LIMIT = '50mb';
export const ANTIGRAVITY_AUTH_PORT = 9092;
export let DEFAULT_PORT = 43128;

// Multi-account configuration
export let ACCOUNT_CONFIG_PATH = join(homedir(), '.config/atc/accounts.json');

// Usage history persistence path
export const USAGE_HISTORY_PATH = join(
    homedir(),
    '.config/atc/usage-history.json'
);

// Antigravity app database path (for legacy single-account token extraction)
// Uses platform-specific path detection
export const ANTIGRAVITY_DB_PATH = getAntigravityDbPath();

export let DEFAULT_COOLDOWN_MS = 10 * 1000;
export let MAX_RETRIES = 2; // matches config.js default maxRetries
export const MAX_EMPTY_RESPONSE_RETRIES = 2; // Max retries for empty API responses (from upstream)
export let MAX_ACCOUNTS = 10;

// Rate limit wait thresholds
export let MAX_WAIT_BEFORE_ERROR_MS = 90000; // matches config.js default

// Retry deduplication - prevents thundering herd on concurrent rate limits
export let RATE_LIMIT_DEDUP_WINDOW_MS = 2000; // 2 seconds
export let RATE_LIMIT_STATE_RESET_MS = 120000; // 2 minutes - reset consecutive429 after inactivity
export let FIRST_RETRY_DELAY_MS = 1000; // Quick 1s retry on first 429
export let SWITCH_ACCOUNT_DELAY_MS = 5000; // Delay before switching accounts

// Consecutive failure tracking - extended cooldown after repeated failures
export let MAX_CONSECUTIVE_FAILURES = 3;
export let EXTENDED_COOLDOWN_MS = 60000; // 1 minute

// Capacity exhaustion - progressive backoff tiers for model capacity issues
export let CAPACITY_BACKOFF_TIERS_MS = [5000, 10000, 20000, 30000, 60000];
export let MAX_CAPACITY_RETRIES = 2; // matches config.js default

/** Finite number >= min (0 allowed), optionally floored; else fallback. */
function numOr(value, fallback, { min = 0, integer = false } = {}) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min) return fallback;
    return integer ? Math.floor(value) : value;
}

/** Recompute every config-derived constant from the current config. */
export function refreshConstants() {
    TOKEN_REFRESH_INTERVAL_MS = numOr(config?.tokenCacheTtlMs ?? undefined, 5 * 60 * 1000);
    REQUEST_BODY_LIMIT = (typeof config?.requestBodyLimit === 'string' && config.requestBodyLimit.trim())
        ? config.requestBodyLimit
        : numOr(config?.requestBodyLimit ?? undefined, '50mb', { min: 1 });
    const port = numOr(config?.port ?? undefined, 43128, { min: 1, integer: true });
    DEFAULT_PORT = port <= 65535 ? port : 43128;
    ACCOUNT_CONFIG_PATH = (typeof config?.accountConfigPath === 'string' && config.accountConfigPath.trim())
        ? config.accountConfigPath
        : join(homedir(), '.config/atc/accounts.json');
    DEFAULT_COOLDOWN_MS = numOr(config?.defaultCooldownMs ?? undefined, 10000);
    MAX_RETRIES = numOr(config?.maxRetries ?? undefined, 2, { integer: true });
    MAX_ACCOUNTS = numOr(config?.maxAccounts ?? undefined, 10, { integer: true });
    MAX_WAIT_BEFORE_ERROR_MS = numOr(config?.maxWaitBeforeErrorMs ?? undefined, 90000);
    RATE_LIMIT_DEDUP_WINDOW_MS = numOr(config?.rateLimitDedupWindowMs ?? undefined, 2000);
    RATE_LIMIT_STATE_RESET_MS = numOr(config?.rateLimitStateResetMs ?? undefined, 120000);
    FIRST_RETRY_DELAY_MS = numOr(config?.firstRetryDelayMs ?? undefined, 1000);
    SWITCH_ACCOUNT_DELAY_MS = numOr(config?.switchAccountDelayMs ?? undefined, 5000);
    MAX_CONSECUTIVE_FAILURES = numOr(config?.maxConsecutiveFailures ?? undefined, 3, { integer: true });
    EXTENDED_COOLDOWN_MS = numOr(config?.extendedCooldownMs ?? undefined, 60000);
    const tiers = config?.capacityBackoffTiersMs;
    CAPACITY_BACKOFF_TIERS_MS = (Array.isArray(tiers) && tiers.length > 0 &&
        tiers.every(t => typeof t === 'number' && Number.isFinite(t) && t >= 0))
        ? [...tiers]
        : [5000, 10000, 20000, 30000, 60000];
    MAX_CAPACITY_RETRIES = numOr(config?.maxCapacityRetries ?? undefined, 2, { integer: true });
}

refreshConstants();
onConfigReload(refreshConstants);

// Smart backoff by error type
export const BACKOFF_BY_ERROR_TYPE = {
    RATE_LIMIT_EXCEEDED: 30000,      // 30 seconds
    MODEL_CAPACITY_EXHAUSTED: 15000, // 15 seconds
    SERVER_ERROR: 20000,             // 20 seconds
    UNKNOWN: 60000                   // 1 minute
};

// Progressive backoff tiers for QUOTA_EXHAUSTED (60s, 5m, 30m, 2h)
export const QUOTA_EXHAUSTED_BACKOFF_TIERS_MS = [60000, 300000, 1800000, 7200000];

// Minimum backoff floor to prevent "Available in 0s" loops (matches opencode-antigravity-auth)
export const MIN_BACKOFF_MS = 2000;

// Jitter range for capacity backoff (Thundering Herd Prevention)
// Applied to MODEL_CAPACITY_EXHAUSTED to stagger client retries
export const CAPACITY_JITTER_MAX_MS = 10000; // ±5s jitter range

// Thinking model constants
export const MIN_SIGNATURE_LENGTH = 50; // Minimum valid thinking signature length

// Account selection strategies
export const SELECTION_STRATEGIES = [
    'locked',
    'day-split',
    'shift-split',
    'session',
    'weekly-guard',
    'sticky',
    'warmup',
    'pipelined',
    'hybrid',
    'round-robin'
];
export const DEFAULT_SELECTION_STRATEGY = 'pipelined';

// Strategy display labels
export const STRATEGY_LABELS = {
    'locked': 'Single-Account Lock (Zero Auto-Rotation)',
    'day-split': 'Daily Primary + Standby (Max 2 Accounts/Day)',
    'shift-split': 'Workday 2x12h Shift (AM / PM Slot Split)',
    'session': 'Idle-Aware Session Shift (45m + Idle Break)',
    'weekly-guard': 'Weekly-Cap Preserver (Argon / Opus Guard)',
    'sticky': 'Sticky Drain-to-Floor (Cache Continuity)',
    'warmup': 'Gradual Clone Warm-Up (48h New-Account Shield)',
    'pipelined': 'Pipelined (5% Staggered Quota Rotation)',
    'hybrid': 'Hybrid (Multi-factor Smart Scoring)',
    'round-robin': 'Round Robin (Per-Request Cycling)'
};

// Gemini-specific limits (Gemini 3.8 / Gemini 4 Argon support up to 65536 output tokens)
export const GEMINI_MAX_OUTPUT_TOKENS = 65536;

// Gemini signature handling
// Sentinel value to skip thought signature validation when Claude Code strips the field
// See: https://ai.google.dev/gemini-api/docs/thought-signatures
export const GEMINI_SKIP_SIGNATURE = 'skip_thought_signature_validator';

// Cache TTL for Gemini thoughtSignatures (2 hours)
export const GEMINI_SIGNATURE_CACHE_TTL_MS = 2 * 60 * 60 * 1000;

// Cache TTL for model validation (5 minutes)
export const MODEL_VALIDATION_CACHE_TTL_MS = 5 * 60 * 1000;

/**
 * Get the model family from model name (dynamic detection, no hardcoded list).
 * Ids without a family in their name resolve via backend metadata (model-registry.js).
 * @param {string} modelName - The model name from the request
 * @returns {'claude' | 'gemini' | 'unknown'} The model family
 */
export function getModelFamily(modelName) {
    const lower = (modelName || '').toLowerCase();
    if (lower.includes('claude')) return 'claude';
    if (lower.includes('gemini')) return 'gemini';
    // Fall back to the provider reported by the backend (codename model ids)
    return getRegisteredModel(modelName)?.family || 'unknown';
}

/**
 * Check if a model supports thinking/reasoning output.
 * @param {string} modelName - The model name from the request
 * @returns {boolean} True if the model supports thinking blocks
 */
export function isThinkingModel(modelName) {
    const lower = (modelName || '').toLowerCase();
    // Claude thinking models have "thinking" in the name
    if (lower.includes('claude') && lower.includes('thinking')) return true;
    // Gemini thinking models: explicit "thinking" in name, OR gemini version 3+
    if (lower.includes('gemini')) {
        if (lower.includes('thinking')) return true;
        // Check for gemini-3 or higher (e.g., gemini-3, gemini-3.5, gemini-4, etc.)
        const versionMatch = lower.match(/gemini-(\d+)/);
        if (versionMatch && parseInt(versionMatch[1], 10) >= 3) return true;
        return false;
    }
    if (lower.includes('claude')) return false;
    // Codename ids: trust the backend's supportsThinking flag
    return getRegisteredModel(modelName)?.supportsThinking === true;
}

// Google OAuth configuration (from opencode-antigravity-auth)
// OAuth callback port - configurable via environment variable for Windows compatibility (issue #176)
// Windows may reserve ports in range 49152-65535 for Hyper-V/WSL2/Docker, causing EACCES errors
const OAUTH_CALLBACK_PORT = parseInt(process.env.OAUTH_CALLBACK_PORT || '51121', 10);
const OAUTH_CALLBACK_FALLBACK_PORTS = [51122, 51123, 51124, 51125, 51126];

export const OAUTH_CONFIG = {
    get clientId() {
        return process.env.GOOGLE_OAUTH_CLIENT_ID || config?.oauth?.clientId || '';
    },
    get clientSecret() {
        return process.env.GOOGLE_OAUTH_CLIENT_SECRET || config?.oauth?.clientSecret || '';
    },
    authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    userInfoUrl: 'https://www.googleapis.com/oauth2/v1/userinfo',
    callbackPort: OAUTH_CALLBACK_PORT,
    callbackFallbackPorts: OAUTH_CALLBACK_FALLBACK_PORTS,
    scopes: [
        'https://www.googleapis.com/auth/cloud-platform',
        'https://www.googleapis.com/auth/userinfo.email',
        'https://www.googleapis.com/auth/userinfo.profile',
        'https://www.googleapis.com/auth/cclog',
        'https://www.googleapis.com/auth/experimentsandconfigs'
    ]
};
export const OAUTH_REDIRECT_URI = `http://localhost:${OAUTH_CONFIG.callbackPort}/oauth-callback`;

// Minimal Antigravity system instruction (from CLIProxyAPI)
// Only includes the essential identity portion to reduce token usage and improve response quality
// Reference: GitHub issue #76, CLIProxyAPI, gcli2api
export const ANTIGRAVITY_SYSTEM_INSTRUCTION = `You are Antigravity, a powerful agentic AI coding assistant designed by the Google Deepmind team working on Advanced Agentic Coding.You are pair programming with a USER to solve their coding task. The task may require creating a new codebase, modifying or debugging an existing codebase, or simply answering a question.**Absolute paths only****Proactiveness**`;

// Model fallback mapping - maps primary model to fallback when quota exhausted
export const MODEL_FALLBACK_MAP = {
    'gemini-3.1-pro-high': 'claude-opus-4-6-thinking',
    'gemini-3.1-pro-low': 'claude-sonnet-4-6',
    'gemini-3-flash': 'claude-sonnet-4-6',
    'claude-opus-4-6-thinking': 'gemini-3.1-pro-high',
    'claude-sonnet-4-6': 'gemini-3-flash'
};

// Default test models for each family (used by test suite)
export const TEST_MODELS = {
    claude: 'claude-sonnet-4-6',
    gemini: 'gemini-3.8-flash-tiered'
};

// Default Claude CLI presets (used by WebUI settings)
export const DEFAULT_PRESETS = [
    {
        name: 'Claude Thinking',
        config: {
            ANTHROPIC_AUTH_TOKEN: 'test',
            ANTHROPIC_BASE_URL: 'http://localhost:8080',
            ANTHROPIC_MODEL: 'claude-opus-4-6-thinking',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus-4-6-thinking',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-4-6',
            CLAUDE_CODE_SUBAGENT_MODEL: 'claude-sonnet-4-6',
            ENABLE_EXPERIMENTAL_MCP_CLI: 'true'
        }
    },
    {
        name: 'Gemini 1M',
        config: {
            ANTHROPIC_AUTH_TOKEN: 'test',
            ANTHROPIC_BASE_URL: 'http://localhost:8080',
            ANTHROPIC_MODEL: 'gemini-3.1-pro-low',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'gemini-3.1-pro-low',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'gemini-3.5-flash-low',
            ANTHROPIC_DEFAULT_HAIKU_MODEL: 'gemini-3.5-flash-low',
            CLAUDE_CODE_SUBAGENT_MODEL: 'gemini-3.5-flash-low',
            ENABLE_EXPERIMENTAL_MCP_CLI: 'true'
        }
    }
];

/**
 * Built-in server configuration presets.
 * Each preset has builtIn: true and cannot be deleted by users.
 */
export const DEFAULT_SERVER_PRESETS = [
    {
        name: 'Default (3-5 Accounts)',
        builtIn: true,
        descriptionKey: 'presetDefaultDesc',
        config: {
            maxRetries: 5,
            retryBaseMs: 1000,
            retryMaxMs: 30000,
            defaultCooldownMs: 10000,
            maxWaitBeforeErrorMs: 120000,
            maxAccounts: 10,
            globalQuotaThreshold: 0,
            rateLimitDedupWindowMs: 2000,
            maxConsecutiveFailures: 3,
            extendedCooldownMs: 60000,
            maxCapacityRetries: 5,
            switchAccountDelayMs: 5000,
            capacityBackoffTiersMs: [5000, 10000, 20000, 30000, 60000],
            accountSelection: {
                strategy: 'hybrid',
                healthScore: {
                    initial: 70,
                    successReward: 1,
                    rateLimitPenalty: -10,
                    failurePenalty: -20,
                    recoveryPerHour: 10,
                    minUsable: 50,
                    maxScore: 100
                },
                tokenBucket: {
                    maxTokens: 50,
                    tokensPerMinute: 6,
                    initialTokens: 50
                },
                quota: {
                    lowThreshold: 0.10,
                    criticalThreshold: 0.05,
                    staleMs: 300000
                },
                weights: {
                    health: 2,
                    tokens: 5,
                    quota: 3,
                    lru: 0.1
                }
            }
        }
    },
    {
        name: 'Many Accounts (10+)',
        builtIn: true,
        descriptionKey: 'presetManyAccountsDesc',
        config: {
            maxRetries: 3,
            retryBaseMs: 500,
            retryMaxMs: 15000,
            defaultCooldownMs: 5000,
            maxWaitBeforeErrorMs: 60000,
            maxAccounts: 50,
            globalQuotaThreshold: 0.10,
            rateLimitDedupWindowMs: 1000,
            maxConsecutiveFailures: 2,
            extendedCooldownMs: 30000,
            maxCapacityRetries: 3,
            switchAccountDelayMs: 3000,
            capacityBackoffTiersMs: [3000, 6000, 12000, 20000, 40000],
            accountSelection: {
                strategy: 'hybrid',
                healthScore: {
                    initial: 70,
                    successReward: 1,
                    rateLimitPenalty: -15,
                    failurePenalty: -25,
                    recoveryPerHour: 5,
                    minUsable: 40,
                    maxScore: 100
                },
                tokenBucket: {
                    maxTokens: 30,
                    tokensPerMinute: 8,
                    initialTokens: 30
                },
                quota: {
                    lowThreshold: 0.15,
                    criticalThreshold: 0.05,
                    staleMs: 180000
                },
                weights: {
                    health: 5,
                    tokens: 2,
                    quota: 3,
                    lru: 0.01
                }
            }
        }
    },
    {
        name: 'Conservative',
        builtIn: true,
        descriptionKey: 'presetConservativeDesc',
        config: {
            maxRetries: 8,
            retryBaseMs: 2000,
            retryMaxMs: 60000,
            defaultCooldownMs: 20000,
            maxWaitBeforeErrorMs: 240000,
            maxAccounts: 10,
            globalQuotaThreshold: 0.20,
            rateLimitDedupWindowMs: 3000,
            maxConsecutiveFailures: 5,
            extendedCooldownMs: 120000,
            maxCapacityRetries: 8,
            switchAccountDelayMs: 8000,
            capacityBackoffTiersMs: [8000, 15000, 30000, 45000, 90000],
            accountSelection: {
                strategy: 'sticky',
                healthScore: {
                    initial: 80,
                    successReward: 2,
                    rateLimitPenalty: -5,
                    failurePenalty: -10,
                    recoveryPerHour: 3,
                    minUsable: 50,
                    maxScore: 100
                },
                tokenBucket: {
                    maxTokens: 80,
                    tokensPerMinute: 4,
                    initialTokens: 80
                },
                quota: {
                    lowThreshold: 0.20,
                    criticalThreshold: 0.10,
                    staleMs: 300000
                },
                weights: {
                    health: 3,
                    tokens: 4,
                    quota: 2,
                    lru: 0.05
                }
            }
        }
    }
];

export default {
    IDE_TYPE,
    PLATFORM,
    PLUGIN_TYPE,
    CLIENT_METADATA,
    ANTIGRAVITY_ENDPOINT_FALLBACKS,
    ANTIGRAVITY_HEADERS,
    LOAD_CODE_ASSIST_ENDPOINTS,
    ONBOARD_USER_ENDPOINTS,
    LOAD_CODE_ASSIST_HEADERS,
    DEFAULT_PROJECT_ID,
    // Getters so the default export also reflects refreshConstants().
    get TOKEN_REFRESH_INTERVAL_MS() { return TOKEN_REFRESH_INTERVAL_MS; },
    get REQUEST_BODY_LIMIT() { return REQUEST_BODY_LIMIT; },
    ANTIGRAVITY_AUTH_PORT,
    get DEFAULT_PORT() { return DEFAULT_PORT; },
    get ACCOUNT_CONFIG_PATH() { return ACCOUNT_CONFIG_PATH; },
    ANTIGRAVITY_DB_PATH,
    get DEFAULT_COOLDOWN_MS() { return DEFAULT_COOLDOWN_MS; },
    get MAX_RETRIES() { return MAX_RETRIES; },
    MAX_EMPTY_RESPONSE_RETRIES,
    get MAX_ACCOUNTS() { return MAX_ACCOUNTS; },
    get MAX_WAIT_BEFORE_ERROR_MS() { return MAX_WAIT_BEFORE_ERROR_MS; },
    get RATE_LIMIT_DEDUP_WINDOW_MS() { return RATE_LIMIT_DEDUP_WINDOW_MS; },
    get RATE_LIMIT_STATE_RESET_MS() { return RATE_LIMIT_STATE_RESET_MS; },
    get FIRST_RETRY_DELAY_MS() { return FIRST_RETRY_DELAY_MS; },
    get SWITCH_ACCOUNT_DELAY_MS() { return SWITCH_ACCOUNT_DELAY_MS; },
    get MAX_CONSECUTIVE_FAILURES() { return MAX_CONSECUTIVE_FAILURES; },
    get EXTENDED_COOLDOWN_MS() { return EXTENDED_COOLDOWN_MS; },
    get CAPACITY_BACKOFF_TIERS_MS() { return CAPACITY_BACKOFF_TIERS_MS; },
    get MAX_CAPACITY_RETRIES() { return MAX_CAPACITY_RETRIES; },
    refreshConstants,
    BACKOFF_BY_ERROR_TYPE,
    QUOTA_EXHAUSTED_BACKOFF_TIERS_MS,
    MIN_BACKOFF_MS,
    CAPACITY_JITTER_MAX_MS,
    MIN_SIGNATURE_LENGTH,
    GEMINI_MAX_OUTPUT_TOKENS,
    GEMINI_SKIP_SIGNATURE,
    GEMINI_SIGNATURE_CACHE_TTL_MS,
    MODEL_VALIDATION_CACHE_TTL_MS,
    getModelFamily,
    isThinkingModel,
    OAUTH_CONFIG,
    OAUTH_REDIRECT_URI,
    STRATEGY_LABELS,
    MODEL_FALLBACK_MAP,
    TEST_MODELS,
    DEFAULT_PRESETS,
    DEFAULT_SERVER_PRESETS,
    ANTIGRAVITY_SYSTEM_INSTRUCTION
};
