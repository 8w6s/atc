/**
 * Express Server - Anthropic-compatible API
 * Proxies to Google Cloud Code via Antigravity
 * Supports multi-account load balancing
 */

import express from 'express';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';
import { sendMessage, sendMessageStream, listModels, getModelQuotas, getSubscriptionTier, isValidModel } from './cloudcode/index.js';
import { config, reloadConfig } from './config.js';
import { getPackageVersion, formatDuration, sleep } from './utils/helpers.js';
import { estimateAnthropicInputTokens } from './utils/token-counter.js';
import { resetVersionCache } from './utils/version-detector.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
import { forceRefresh } from './auth/token-extractor.js';
import { REQUEST_BODY_LIMIT } from './constants.js';
import { AccountManager } from './account-manager/index.js';
import { isValidStrategy, STRATEGY_NAMES } from './account-manager/strategies/index.js';
import { clearThinkingSignatureCache } from './format/signature-cache.js';
import { logger } from './utils/logger.js';
import usageStats from './modules/usage-stats.js';

// Parse fallback flag directly from command line args to avoid circular dependency
const args = process.argv.slice(2);
const FALLBACK_ENABLED = args.includes('--fallback') || process.env.FALLBACK === 'true';

/**
 * Parse and validate the --strategy flag (format: --strategy=sticky or
 * --strategy sticky). This is the single source of truth for the override:
 * index.js imports STRATEGY_OVERRIDE from here instead of re-parsing argv,
 * so the value the banner reports is the value actually handed to
 * AccountManager.initialize(). Invalid values are rejected (null) rather
 * than silently passed through to the strategy factory.
 */
export function parseStrategyOverride(argv, customModes = [], onInvalid = null) {
    let raw = null;
    const list = Array.isArray(argv) ? argv : [];
    for (let i = 0; i < list.length; i++) {
        if (typeof list[i] !== 'string') continue;
        if (list[i].startsWith('--strategy=')) {
            raw = list[i].split('=').slice(1).join('=');
        } else if (list[i] === '--strategy' && list[i + 1]) {
            raw = list[i + 1];
        }
    }
    if (!raw) return null;
    const value = raw.trim();
    if (!value) return null;
    if (!isValidStrategy(value, Array.isArray(customModes) ? customModes : [])) {
        if (typeof onInvalid === 'function') onInvalid(value);
        return null;
    }
    return value;
}

export const STRATEGY_OVERRIDE = parseStrategyOverride(args, config.customModes || [], (bad) => {
    logger.warn(`[Server] Invalid strategy "${bad}". Valid options: ${STRATEGY_NAMES.join(', ')} (or custom:<id>). Using default.`);
});

/** Normalise any thrown value (Error, string, null, plain object) to a message. */
export function errorMessageOf(error) {
    if (error === null || error === undefined) return 'Unknown error';
    if (typeof error === 'string') return error || 'Unknown error';
    if (typeof error?.message === 'string' && error.message) return error.message;
    try {
        const text = String(error);
        return text && text !== '[object Object]' ? text : 'Unknown error';
    } catch {
        return 'Unknown error';
    }
}

export function isLoopbackHostname(hostname) {
    if (!hostname || typeof hostname !== 'string') return false;
    let host = hostname.trim().toLowerCase();
    if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    if (host === '::1') return true;
    if (host.startsWith('::ffff:')) host = host.slice('::ffff:'.length);
    const parts = host.split('.');
    if (parts.length === 4 && parts.every(p => /^\d{1,3}$/.test(p) && Number(p) <= 255)) {
        return Number(parts[0]) === 127;
    }
    return false;
}

/** Hostname from a Host header value ("127.0.0.1:43128", "[::1]:43128"). */
export function hostnameFromHostHeader(hostHeader) {
    if (!hostHeader || typeof hostHeader !== 'string') return null;
    const value = hostHeader.trim();
    if (!value) return null;
    if (value.startsWith('[')) {
        const end = value.indexOf(']');
        return end > 0 ? value.slice(1, end) : null;
    }
    return value.split(':')[0] || null;
}

function hostnameFromUrlHeader(value) {
    try {
        return new URL(value).hostname || null;
    } catch {
        return null;
    }
}

export function isLoopbackBindHost(host) {
    if (host === null || host === undefined || host === '') return true;
    return isLoopbackHostname(String(host));
}

export function getEffectiveBindHost(cfg = config, env = process.env) {
    return env?.ATC_HOST || cfg?.bindHost || '127.0.0.1';
}

/**
 * Whether /v1 must reject requests because no apiKey is configured.
 * Binding beyond loopback always requires a key (LAN must not get free
 * quota); ATC_ALLOW_NO_API_KEY only opts out of the production check on
 * loopback binds, it does not re-open a non-loopback bind.
 */
export function apiKeyRequired({ bindHost, apiKey, nodeEnv, allowNoApiKey } = {}) {
    if (apiKey) return false;
    if (!isLoopbackBindHost(bindHost)) return true;
    return nodeEnv === 'production' && allowNoApiKey !== 'true';
}

/**
 * Session binding -> pinnedAccount for the message handlers.
 * accountIndex is 1-based (as written by the CLI session commands and
 * resolved by the handlers). A pin needs a usable email or a valid
 * 1-based index; with neither, routing falls back to the strategy.
 */
export function pinnedAccountFromBinding(binding) {
    if (!binding || typeof binding !== 'object') return null;
    const email = typeof binding.accountEmail === 'string' && binding.accountEmail.trim()
        ? binding.accountEmail.trim()
        : null;
    const index = Number.isInteger(binding.accountIndex) && binding.accountIndex >= 1
        ? binding.accountIndex
        : null;
    if (!email && index === null) return null;
    return { email, index };
}

/**
 * Basic shape validation for POST /v1/messages. Runs before any network
 * work (including model validation) so malformed input is a cheap 400,
 * never a 500 or an upstream call. Returns an error message or null.
 */
export function validateMessagesRequest(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return 'Request body must be a JSON object';
    }
    if (typeof body.model !== 'string' || !body.model.trim()) {
        return 'model is required and must be a non-empty string';
    }
    if (!Array.isArray(body.messages) || body.messages.length === 0) {
        return 'messages is required and must be a non-empty array';
    }
    for (let i = 0; i < body.messages.length; i++) {
        const msg = body.messages[i];
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            return `messages[${i}] must be an object`;
        }
        if (typeof msg.role !== 'string' || !msg.role.trim()) {
            return `messages[${i}].role is required and must be a non-empty string`;
        }
        if (typeof msg.content === 'string') continue;
        if (!Array.isArray(msg.content) || msg.content.length === 0) {
            return `messages[${i}].content must be a string or a non-empty array of content blocks`;
        }
        for (let j = 0; j < msg.content.length; j++) {
            const block = msg.content[j];
            if (!block || typeof block !== 'object' || Array.isArray(block)) {
                return `messages[${i}].content[${j}] must be an object`;
            }
            if (typeof block.type !== 'string' || !block.type.trim()) {
                return `messages[${i}].content[${j}].type is required and must be a non-empty string`;
            }
        }
    }
    if (body.max_tokens !== undefined && (!Number.isInteger(body.max_tokens) || body.max_tokens <= 0)) {
        return 'max_tokens must be a positive integer';
    }
    if (body.stream !== undefined && typeof body.stream !== 'boolean') {
        return 'stream must be a boolean';
    }
    return null;
}

/**
 * Classify an error for the Anthropic-shaped error response.
 * Priority: anchored internal prefixes (QUOTA_EXHAUSTED: etc.), then a
 * real numeric status (error.status/statusCode), then anchored numeric
 * prefixes ("401 AUTH_INVALID ..."), then word-boundary markers.
 * Bare substrings like '400' are never matched: "4000 tokens" is not a 400.
 */
export function parseError(error) {
    const message = errorMessageOf(error);

    const quotaMessage = () => {
        const resetMatch = message.match(/quota will reset after ([\dh\dm\ds]+)/i);
        const modelMatch = message.match(/Rate limited on ([^.]+)\./)
            || message.match(/"model":\s*"([^"]+)"/)
            || message.match(/on ([a-zA-Z0-9._-]+)\./);
        const model = modelMatch ? modelMatch[1] : 'the model';
        return resetMatch
            ? `RESOURCE_EXHAUSTED: You have exhausted your capacity on ${model}. Quota will reset after ${resetMatch[1]}.`
            : `RESOURCE_EXHAUSTED: You have exhausted your capacity on ${model}. Please wait for your quota to reset.`;
    };
    const upstreamMessage = () => {
        const msgMatch = message.match(/"message":\s*"([^"]+)"/);
        return msgMatch ? msgMatch[1] : message;
    };
    const byStatus = (statusCode) => {
        switch (statusCode) {
            case 400: return { errorType: 'invalid_request_error', statusCode, errorMessage: upstreamMessage() };
            case 401: return { errorType: 'authentication_error', statusCode, errorMessage: 'Authentication failed. Make sure Antigravity is running with a valid token.' };
            case 403: return { errorType: 'permission_error', statusCode, errorMessage: upstreamMessage() };
            case 404: return { errorType: 'not_found_error', statusCode, errorMessage: upstreamMessage() };
            case 429: return { errorType: 'rate_limit_error', statusCode, errorMessage: quotaMessage() };
            case 529: return { errorType: 'overloaded_error', statusCode, errorMessage: upstreamMessage() };
            default: return { errorType: 'api_error', statusCode, errorMessage: upstreamMessage() };
        }
    };

    if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') {
        return { errorType: 'api_error', statusCode: 499, errorMessage: 'Request aborted by client' };
    }
    if (/^(QUOTA_EXHAUSTED|RESOURCE_EXHAUSTED|RATE_LIMITED):/.test(message) || /^Rate limited\b/.test(message)) {
        return { errorType: 'rate_limit_error', statusCode: 429, errorMessage: quotaMessage() };
    }
    if (/^CAPACITY_EXHAUSTED:/.test(message)) {
        return { errorType: 'api_error', statusCode: 503, errorMessage: 'Upstream capacity exhausted. Please retry shortly.' };
    }
    if (/^AUTH_INVALID_PERMANENT:/.test(message)) {
        return { errorType: 'authentication_error', statusCode: 401, errorMessage: message.replace(/^AUTH_INVALID_PERMANENT:\s*/, ''), isPermanentAuth: true };
    }
    if (/^(ACCOUNT_BANNED|VALIDATION_REQUIRED):/.test(message)) {
        return { errorType: 'permission_error', statusCode: 403, errorMessage: message.replace(/^(ACCOUNT_BANNED|VALIDATION_REQUIRED):\s*/, ''), isPermanentAuth: true };
    }
    if (/^invalid_request_error:/.test(message)) {
        return { errorType: 'invalid_request_error', statusCode: 400, errorMessage: upstreamMessage().replace(/^invalid_request_error:\s*/, '') };
    }
    if (/^All accounts are invalid\b/.test(message)) {
        return { errorType: 'api_error', statusCode: 503, errorMessage: message, isPermanentAuth: true };
    }
    if (/^No accounts available\b/.test(message) || error?.code === 'PINNED_ACCOUNT_UNAVAILABLE') {
        return { errorType: 'api_error', statusCode: 503, errorMessage: message };
    }
    if (message.includes('All endpoints failed')) {
        return { errorType: 'api_error', statusCode: 503, errorMessage: 'Unable to connect to Claude API. Check that Antigravity is running.' };
    }

    const rawStatus = [error?.status, error?.statusCode, error?.response?.status]
        .find(s => Number.isInteger(s) && s >= 400 && s <= 599);
    if (rawStatus) return byStatus(rawStatus);

    const prefixStatus = message.match(/^(400|401|403|404|429|500|502|503|529)\b/);
    if (prefixStatus) return byStatus(Number(prefixStatus[1]));

    if (/\bUNAUTHENTICATED\b/.test(message)) return byStatus(401);
    if (/\bRESOURCE_EXHAUSTED\b/.test(message)) return byStatus(429);
    if (/\bINVALID_ARGUMENT\b/.test(message)) return byStatus(400);
    if (/\bPERMISSION_DENIED\b/.test(message)) return byStatus(403);

    return { errorType: 'api_error', statusCode: 500, errorMessage: message };
}

/**
 * When the pool cannot serve a request for a structural reason (nothing
 * configured / everything disabled / everything invalid), say so instead
 * of blaming rate limits or the hourly cap. Returns null when at least
 * one enabled, valid account exists, i.e. the original error stands.
 */
export function diagnoseNoAccounts(accounts) {
    if (!Array.isArray(accounts) || accounts.length === 0) {
        return { reason: 'none-configured', message: 'No accounts are configured. Run "atc" to add an account.' };
    }
    const enabled = accounts.filter(a => a && a.enabled !== false);
    if (enabled.length === 0) {
        return { reason: 'all-disabled', message: `All ${accounts.length} account(s) are disabled. Enable an account in "atc" before sending requests.` };
    }
    if (enabled.every(a => a.isInvalid)) {
        return { reason: 'all-invalid', message: 'All enabled accounts are invalid. Run "atc" to inspect and re-authenticate accounts.' };
    }
    return null;
}

/**
 * Coalesce an expensive collection (account limits) across concurrent
 * callers without silently dropping a refresh request:
 * - no run in flight: start one;
 * - run in flight, caller does not need fresh data: join it;
 * - run in flight, caller asked for refresh: queue exactly one follow-up
 *   run (further refresh callers join/upgrade that queued run), so a
 *   refresh never receives the possibly-cached in-flight result.
 */
export function createCollectionCoalescer(runCollection) {
    let inFlight = null;
    let queued = null;

    function start(flags) {
        const entry = { flags: { ...flags }, promise: null };
        entry.promise = (async () => {
            try {
                return await runCollection(entry.flags);
            } finally {
                if (inFlight === entry) inFlight = null;
            }
        })();
        inFlight = entry;
        return entry;
    }

    return function schedule(flags = {}) {
        const wantsRefresh = Boolean(flags.forceLive || flags.forceSub);
        if (queued) {
            queued.flags.forceLive = queued.flags.forceLive || Boolean(flags.forceLive);
            queued.flags.forceSub = queued.flags.forceSub || Boolean(flags.forceSub);
            return queued.promise;
        }
        if (!inFlight) return start(flags).promise;
        if (!wantsRefresh) return inFlight.promise;
        const entry = {
            flags: { forceLive: Boolean(flags.forceLive), forceSub: Boolean(flags.forceSub) },
            promise: null
        };
        queued = entry;
        const previous = inFlight.promise;
        entry.promise = (async () => {
            try { await previous; } catch { /* follow-up still runs */ }
            if (queued === entry) queued = null;
            return start(entry.flags).promise;
        })();
        return entry.promise;
    };
}

function isLoopbackRequest(req) {
    const addr = req?.socket?.remoteAddress || req?.ip || '';
    return isLoopbackHostname(addr);
}

function hasValidApiKey(req, cfg) {
    if (!cfg?.apiKey) return false;
    const authHeader = req?.headers?.['authorization'];
    const xApiKey = req?.headers?.['x-api-key'];
    const provided = typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7)
        : xApiKey;
    return typeof provided === 'string' && provided.length > 0 && provided === cfg.apiKey;
}

/**
 * CSRF / DNS-rebinding guard for control endpoints. Returns null when the
 * request is authorized, otherwise a short reason string.
 * - A valid apiKey authorizes from anywhere (a cross-origin browser page
 *   cannot attach Authorization/x-api-key without a CORS preflight, and
 *   CORS here only allows loopback origins).
 * - Otherwise the socket must be loopback AND any Origin/Referer the
 *   browser sent must be loopback AND the Host header must be loopback
 *   (a rebound DNS name pointing at 127.0.0.1 fails the Host check).
 * - Local CLI tools send no Origin/Referer and a loopback Host: allowed.
 */
export function controlRequestBlockReason(req, cfg = config) {
    if (hasValidApiKey(req, cfg)) return null;
    if (!isLoopbackRequest(req)) return 'not-loopback';
    const headers = req?.headers || {};
    if (headers.origin) {
        const host = hostnameFromUrlHeader(headers.origin);
        if (!host || !isLoopbackHostname(host)) return 'cross-origin';
    }
    if (headers.referer) {
        const host = hostnameFromUrlHeader(headers.referer);
        if (host && !isLoopbackHostname(host)) return 'cross-origin-referer';
    }
    if (headers.host) {
        const host = hostnameFromHostHeader(headers.host);
        if (!host || !isLoopbackHostname(host)) return 'non-loopback-host';
    }
    if (headers['sec-fetch-site'] === 'cross-site') return 'cross-site-fetch';
    return null;
}

export function isAuthorizedControlRequest(req, cfg = config) {
    return controlRequestBlockReason(req, cfg) === null;
}

const app = express();

// Disable x-powered-by header for security
app.disable('x-powered-by');

// Initialize account manager (will be fully initialized on first request or startup)
export const accountManager = new AccountManager();

// Track initialization status
let isInitialized = false;
let initError = null;
let initPromise = null;

/**
 * Ensure account manager is initialized (with race condition protection)
 */
async function ensureInitialized() {
    if (isInitialized) return;

    // If initialization is already in progress, wait for it
    if (initPromise) return initPromise;

    initPromise = (async () => {
        try {
            await accountManager.initialize(STRATEGY_OVERRIDE);
            isInitialized = true;
            const status = accountManager.getStatus();
            logger.success(`[Server] Account pool initialized: ${status.summary}`);
        } catch (error) {
            initError = error;
            initPromise = null; // Allow retry on failure
            logger.error('[Server] Failed to initialize account manager:', errorMessageOf(error));
            throw error;
        }
    })();

    return initPromise;
}

// Middleware
const allowedCorsOrigins = (process.env.ATC_CORS_ORIGINS || '')
    .split(',')
    .map(o => o.trim())
    .filter(Boolean);
app.use(cors({
    origin(origin, callback) {
        if (!origin) return callback(null, true);
        if (allowedCorsOrigins.length > 0) {
            return callback(null, allowedCorsOrigins.includes(origin));
        }
        try {
            const { hostname } = new URL(origin);
            return callback(null, hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1');
        } catch {
            return callback(null, false);
        }
    }
}));
app.use(express.json({ limit: REQUEST_BODY_LIMIT }));

// Per-session UUID bindings: uuid -> { uuid, accountIndex, accountEmail, claudeSessionId, cwd, createdAt, lastSeenAt }
const sessionBindings = new Map();
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const sessionCleanupTimer = setInterval(() => {
    const cutoff = Date.now() - SESSION_TTL_MS;
    for (const [uuid, binding] of sessionBindings.entries()) {
        if (Date.parse(binding.lastSeenAt) < cutoff) {
            sessionBindings.delete(uuid);
        }
    }
}, 30 * 60 * 1000);
if (typeof sessionCleanupTimer.unref === 'function') {
    sessionCleanupTimer.unref();
}

// Rewrite /s/:uuid/... -> /... and attach bound session metadata
app.use((req, res, next) => {
    const match = req.url.match(/^\/s\/([a-zA-Z0-9_-]+)(\/.*)?$/);
    if (!match) return next();

    const [, uuid, rest] = match;
    const binding = sessionBindings.get(uuid);
    if (!binding) {
        return res.status(404).json({
            type: 'error',
            error: {
                type: 'not_found_error',
                message: `Unknown session UUID: ${uuid}`
            }
        });
    }

    binding.lastSeenAt = new Date().toISOString();
    req.atcSession = binding;
    req.url = rest || '/';
    next();
});

// API Key authentication middleware for /v1/* endpoints
app.use('/v1', (req, res, next) => {
    if (!config.apiKey) {
        const bindHost = getEffectiveBindHost();
        if (apiKeyRequired({
            bindHost,
            apiKey: config.apiKey,
            nodeEnv: process.env.NODE_ENV,
            allowNoApiKey: process.env.ATC_ALLOW_NO_API_KEY
        })) {
            logger.warn(`[API] Rejected request from ${req.ip}: apiKey is not configured (bindHost=${bindHost})`);
            return res.status(401).json({
                type: 'error',
                error: {
                    type: 'authentication_error',
                    message: isLoopbackBindHost(bindHost)
                        ? 'Server API key is not configured'
                        : 'Server API key is not configured; an apiKey is required when binding beyond loopback'
                }
            });
        }
        return next();
    }

    const authHeader = req.headers['authorization'];
    const xApiKey = req.headers['x-api-key'];

    let providedKey = '';
    if (authHeader && authHeader.startsWith('Bearer ')) {
        providedKey = authHeader.substring(7);
    } else if (xApiKey) {
        providedKey = xApiKey;
    }

    if (!providedKey || providedKey !== config.apiKey) {
        logger.warn(`[API] Unauthorized request from ${req.ip}, invalid API key`);
        return res.status(401).json({
            type: 'error',
            error: {
                type: 'authentication_error',
                message: 'Invalid or missing API key'
            }
        });
    }

    next();
});

// Setup usage statistics middleware
usageStats.setupMiddleware(app);

function requireLocalControl(req, res, next) {
    const reason = controlRequestBlockReason(req);
    if (!reason) return next();
    logger.warn(`[API] Blocked control request ${req.method} ${req.originalUrl || req.url}: ${reason}`);
    return res.status(403).json({
        type: 'error',
        error: { type: 'permission_error', message: 'Control endpoints are restricted to local loopback.' }
    });
}

app.use([
    '/api/shutdown',
    '/reload',
    '/api/accounts/reload',
    '/account-limits',
    '/api/telemetry',
    '/api/stats',
    '/api/sessions',
    '/refresh-token',
    '/test/clear-signature-cache'
], requireLocalControl);

/**
 * Per-session UUID binding endpoints
 */
app.get('/api/sessions', (req, res) => {
    res.json({
        status: 'ok',
        sessions: Array.from(sessionBindings.values())
    });
});

app.post('/api/sessions', (req, res) => {
    const { uuid, accountIndex, accountEmail } = req.body || {};
    if (!uuid || typeof uuid !== 'string' || !/^[a-zA-Z0-9_-]{8,128}$/.test(uuid)) {
        return res.status(400).json({ status: 'error', error: 'Invalid or missing session uuid' });
    }
    const now = new Date().toISOString();
    const binding = {
        uuid,
        accountIndex: Number.isInteger(accountIndex) ? accountIndex : null,
        accountEmail: typeof accountEmail === 'string' ? accountEmail : null,
        claudeSessionId: null,
        cwd: null,
        createdAt: now,
        lastSeenAt: now
    };
    sessionBindings.set(uuid, binding);
    res.status(201).json({ status: 'ok', session: binding });
});

app.post('/api/sessions/:uuid/bind', (req, res) => {
    const binding = sessionBindings.get(req.params.uuid);
    if (!binding) {
        return res.status(404).json({ status: 'error', error: 'Session UUID not found' });
    }
    const { claudeSessionId, cwd } = req.body || {};
    if (typeof claudeSessionId === 'string') binding.claudeSessionId = claudeSessionId;
    if (typeof cwd === 'string') binding.cwd = cwd;
    binding.lastSeenAt = new Date().toISOString();
    res.json({ status: 'ok', session: binding });
});

app.delete('/api/sessions/:uuid', (req, res) => {
    const deleted = sessionBindings.delete(req.params.uuid);
    res.json({ status: 'ok', deleted });
});

/**
 * Silent handler for Claude Code CLI root POST requests
 * Claude Code sends heartbeat/event requests to POST / which we don't need
 * Using app.use instead of app.post for earlier middleware interception
 */
app.use((req, res, next) => {
    // Handle Claude Code event logging requests silently
    if (req.method === 'POST' && req.path === '/api/event_logging/batch') {
        return res.status(200).json({ status: 'ok' });
    }
    // Handle Claude Code root POST requests silently
    if (req.method === 'POST' && req.path === '/') {
        return res.status(200).json({ status: 'ok' });
    }
    next();
});

// Minimal JSON root status endpoint (Terminal TUI is the primary interface)
app.get('/', (req, res) => {
    res.json({
        service: 'atc (Antigravity to Claude)',
        version: getPackageVersion(),
        status: 'active',
        interface: 'Terminal TUI dashboard (run "atc" or "atc dash")',
        endpoints: {
            messages: '/v1/messages',
            models: '/v1/models',
            health: '/health',
            accountLimits: '/account-limits'
        }
    });
});

/**
 * parseError + structural no-accounts diagnosis: if the pool is empty /
 * all disabled / all invalid, that is the real cause even when a handler
 * reported a rate limit or hourly cap.
 */
function parseRequestError(error) {
    const parsed = parseError(error);
    const message = errorMessageOf(error);
    if (/^No accounts available\b/.test(message) || /hourly/i.test(message) || parsed.statusCode === 429) {
        try {
            const diagnosis = diagnoseNoAccounts(accountManager.getAllAccounts());
            if (diagnosis) {
                return { errorType: 'api_error', statusCode: 503, errorMessage: diagnosis.message, isPermanentAuth: diagnosis.reason === 'all-invalid' };
            }
        } catch { /* diagnosis is best-effort; keep the original error */ }
    }
    return parsed;
}

function setRetryAfterHeader(res, errorMessage) {
    let retrySec = 60;
    const durMatch = String(errorMessage || '').match(/(\d+)h(\d+)m(\d+)s|(\d+)m(\d+)s|(\d+)s/i);
    if (durMatch) {
        if (durMatch[1]) retrySec = parseInt(durMatch[1], 10) * 3600 + parseInt(durMatch[2], 10) * 60 + parseInt(durMatch[3], 10);
        else if (durMatch[4]) retrySec = parseInt(durMatch[4], 10) * 60 + parseInt(durMatch[5], 10);
        else if (durMatch[6]) retrySec = parseInt(durMatch[6], 10);
    }
    if (!res.headersSent) res.setHeader('Retry-After', retrySec.toString());
}


// Request logging middleware
app.use((req, res, next) => {
    const start = Date.now();

    // Log response on finish
    res.on('finish', () => {
        const duration = Date.now() - start;
        const status = res.statusCode;
        const logMsg = `[${req.method}] ${req.originalUrl} ${status} (${duration}ms)`;

        // Skip standard logging for event logging batch unless in debug mode
        if (req.originalUrl === '/api/event_logging/batch' || req.originalUrl.startsWith('/v1/messages/count_tokens') || req.originalUrl.startsWith('/.well-known/')) {
            if (logger.isDebugEnabled) {
                logger.debug(logMsg);
            }
        } else {
            // Colorize status code
            if (status >= 500) {
                logger.error(logMsg);
            } else if (status >= 400) {
                logger.warn(logMsg);
            } else {
                logger.info(logMsg);
            }
        }
    });

    next();
});

/**
 * Silent handler for Claude Code CLI root POST requests
 * Claude Code sends heartbeat/event requests to POST / which we don't need
 */
app.post('/', (req, res) => {
    res.status(200).json({ status: 'ok' });
});

/**
 * Test endpoint - Clear thinking signature cache
 * Used for testing cold cache scenarios in cross-model tests
 */
app.post('/test/clear-signature-cache', (req, res) => {
    if (process.env.NODE_ENV === 'production') {
        return res.status(404).json({ status: 'error', error: 'Not found' });
    }
    clearThinkingSignatureCache();
    logger.debug('[Test] Cleared thinking signature cache');
    res.json({ success: true, message: 'Thinking signature cache cleared' });
});

/**
 * Reload accounts and config from disk
 */
app.all(['/api/accounts/reload', '/reload'], async (req, res) => {
    try {
        reloadConfig();
        resetVersionCache();
        await accountManager.reload();
        res.json({ status: 'ok', message: 'Accounts and config reloaded from disk' });
    } catch (err) {
        if (!res.headersSent) res.status(500).json({ status: 'error', error: errorMessageOf(err) });
    }
});

/**
 * Graceful shutdown endpoint. index.js registers its shutdown routine
 * (closes the HTTP server, removes only its own pid/lock files) via
 * setShutdownHandler; without a registered handler (server.js used
 * standalone) we fall back to exiting directly.
 */
let shutdownHandler = null;
export function setShutdownHandler(handler) {
    shutdownHandler = typeof handler === 'function' ? handler : null;
}

app.post('/api/shutdown', (req, res) => {
    res.json({ status: 'ok', message: 'Proxy shutting down' });
    setTimeout(() => {
        logger.info('[Server] Gracefully exited via shutdown endpoint');
        if (shutdownHandler) {
            shutdownHandler();
        } else {
            process.exit(0);
        }
    }, 150);
});

function formatQuotaMap(quotas = {}) {
    const formatted = {};
    for (const [modelId, info] of Object.entries(quotas)) {
        if (!info) continue;
        formatted[modelId] = {
            remaining: info.remaining ?? (info.remainingFraction !== null && info.remainingFraction !== undefined
                ? `${Math.round(info.remainingFraction * 100)}%`
                : 'N/A'),
            remainingFraction: info.remainingFraction ?? null,
            resetTime: info.resetTime || null
        };
    }
    return formatted;
}

function classifyInvalidStatus(account) {
    const reason = (account.invalidReason || '').toLowerCase();
    if (account.verifyUrl) return 'verify-required';
    if (reason.includes('tos') || reason.includes('banned') || reason.includes('suspended') || reason.includes('terms of service')) {
        return 'banned';
    }
    return 'invalid';
}

// In-flight /health?refresh=true probe; concurrent refresh callers wait
// for it and then serve the freshly updated cache instead of starting a
// second multi-account upstream probe.
let healthRefreshInFlight = null;

/*
 * Serve /health from in-memory quota state by default (zero upstream Google API
 * calls) so dashboard renders, CLI status checks, and healthchecks never trigger
 * simultaneous multi-account bursts. Pass ?refresh=true for sequential live probe.
 */
app.get('/health', async (req, res) => {
    let releaseHealthRefresh = null;
    try {
        if (!isAuthorizedControlRequest(req)) {
            return res.json({ status: 'ok', timestamp: new Date().toISOString() });
        }
        await ensureInitialized();
        const start = Date.now();
        let liveProbe = req.query.refresh === 'true';
        if (liveProbe) {
            if (healthRefreshInFlight) {
                // Dedup: another refresh is already probing upstream.
                // Wait for it, then answer from the updated cache.
                await healthRefreshInFlight.catch(() => {});
                liveProbe = false;
            } else {
                healthRefreshInFlight = new Promise((resolve) => { releaseHealthRefresh = resolve; });
            }
        }

        const status = accountManager.getStatus();
        const allAccounts = accountManager.getAllAccounts();
        const detailedAccounts = [];
        let didNetworkCall = false;
        let dirty = false;

        for (const account of allAccounts) {
            const activeModelLimits = Object.entries(account.modelRateLimits || {})
                .filter(([_, limit]) => limit.isRateLimited && limit.resetTime > Date.now());
            const isRateLimited = activeModelLimits.length > 0;
            const soonestReset = activeModelLimits.length > 0
                ? Math.min(...activeModelLimits.map(([_, l]) => l.resetTime))
                : null;

            const baseInfo = {
                email: account.email,
                lastUsed: account.lastUsed ? new Date(account.lastUsed).toISOString() : null,
                verifyUrl: account.verifyUrl || null,
                modelRateLimits: account.modelRateLimits || {},
                rateLimitCooldownRemaining: soonestReset ? Math.max(0, soonestReset - Date.now()) : 0
            };

            if (account.isInvalid) {
                detailedAccounts.push({
                    ...baseInfo,
                    status: classifyInvalidStatus(account),
                    error: account.invalidReason,
                    models: {}
                });
                continue;
            }

            if (!liveProbe || account.enabled === false) {
                detailedAccounts.push({
                    ...baseInfo,
                    status: account.enabled === false ? 'disabled' : (isRateLimited ? 'rate-limited' : 'ok'),
                    models: formatQuotaMap(account.quota?.models || {})
                });
                continue;
            }

            if (didNetworkCall) {
                await sleep(300 + Math.floor(Math.random() * 350));
            }

            try {
                didNetworkCall = true;
                const token = await accountManager.getTokenForAccount(account);
                const projectId = account.subscription?.projectId || account.projectId || null;
                const quotas = await getModelQuotas(token, projectId, account.email);
                account.quota = {
                    models: quotas,
                    lastChecked: Date.now()
                };
                dirty = true;

                detailedAccounts.push({
                    ...baseInfo,
                    status: isRateLimited ? 'rate-limited' : 'ok',
                    models: formatQuotaMap(quotas)
                });
            } catch (error) {
                if (errorMessageOf(error).startsWith('ACCOUNT_BANNED:')) {
                    accountManager.markInvalid(account.email, 'Account suspended / ToS restriction by Google');
                    dirty = true;
                    detailedAccounts.push({
                        ...baseInfo,
                        status: 'banned',
                        error: 'Account suspended / ToS restriction by Google',
                        models: {}
                    });
                } else if (errorMessageOf(error).startsWith('VALIDATION_REQUIRED:')) {
                    accountManager.markInvalid(account.email, 'Account requires verification (403)', error?.verifyUrl || null);
                    dirty = true;
                    detailedAccounts.push({
                        ...baseInfo,
                        verifyUrl: error?.verifyUrl || null,
                        status: 'verify-required',
                        error: 'Account requires verification (403)',
                        models: {}
                    });
                } else {
                    detailedAccounts.push({
                        ...baseInfo,
                        status: 'error',
                        error: errorMessageOf(error),
                        models: formatQuotaMap(account.quota?.models || {})
                    });
                }
            }
        }

        if (dirty) {
            accountManager.saveToDisk().catch((err) => {
                logger.error('[Server] Failed to persist health quota snapshot:', err);
            });
        }

        const activeEmail = accountManager.getCurrentAccount()?.email || null;
        const activeIndex = accountManager.getCurrentIndex();

        res.json({
            status: 'ok',
            pid: process.pid,
            uptimeSec: Math.round(process.uptime()),
            timestamp: new Date().toISOString(),
            latencyMs: Date.now() - start,
            activeEmail,
            activeIndex,
            strategy: accountManager.getStrategyName(),
            singleAccountLock: !!config.singleAccountLock,
            pacerDelayMs: config.pacerDelayMs ?? 250,
            globalQuotaThreshold: config.globalQuotaThreshold ?? 0.10,
            hourlyAccountCap: config.hourlyAccountCap ?? 120,
            capabilities: ['isolated-tls', 'pacer', 'count-tokens', 'telemetry'],
            summary: status.summary,
            counts: {
                total: status.total,
                available: status.available,
                rateLimited: status.rateLimited,
                invalid: status.invalid
            },
            accounts: detailedAccounts
        });

    } catch (error) {
        logger.error('[API] Health check failed:', error);
        if (!res.headersSent) {
            res.status(503).json({
                status: 'error',
                error: errorMessageOf(error),
                timestamp: new Date().toISOString()
            });
        }
    } finally {
        if (releaseHealthRefresh) {
            healthRefreshInFlight = null;
            releaseHealthRefresh();
        }
    }
});

/*
 * Probe account limits sequentially with random jitter and a configurable TTL
 * cache (default 300s) instead of firing 2*N parallel Cloud Code requests across
 * all consumer accounts on every UI refresh.
 */
async function collectAccountLimits({ forceLive = false, forceSub = false } = {}) {
        const ttlMs = Math.max(0, (config?.quotaRefreshTtlSec ?? 300) * 1000);
        const subTtlMs = 60 * 60 * 1000;
            const allAccounts = accountManager.getAllAccounts();
            const results = [];
            let didNetworkCall = false;
            let dirty = false;

            for (const account of allAccounts) {
                if (account.isInvalid) {
                    results.push({
                        email: account.email,
                        status: classifyInvalidStatus(account),
                        verifyUrl: account.verifyUrl || null,
                        error: account.invalidReason,
                        subscription: account.subscription || { tier: 'unknown', projectId: null },
                        models: {}
                    });
                    continue;
                }

                const now = Date.now();
                const cachedModels = account.quota?.models;
                const hasCachedModels = cachedModels && Object.keys(cachedModels).length > 0;
                const cacheAgeMs = account.quota?.lastChecked ? (now - account.quota.lastChecked) : Infinity;
                const hasKnownSub = account.subscription?.tier && account.subscription.tier !== 'unknown';

                if (!forceLive && (account.enabled === false || (hasCachedModels && hasKnownSub && cacheAgeMs < ttlMs))) {
                    results.push({
                        email: account.email,
                        status: account.enabled === false ? 'disabled' : 'ok',
                        subscription: account.subscription || { tier: 'unknown', projectId: null },
                        models: cachedModels || {},
                        cached: true
                    });
                    continue;
                }

                if (didNetworkCall) {
                    await sleep(300 + Math.floor(Math.random() * 350));
                }

                try {
                    didNetworkCall = true;
                    const token = await accountManager.getTokenForAccount(account);

                    const subDetectedAt = typeof account.subscription?.detectedAt === 'number'
                        ? account.subscription.detectedAt
                        : (account.subscription?.detectedAt ? new Date(account.subscription.detectedAt).getTime() : 0);
                    const subFresh = hasKnownSub && account.subscription?.projectId && (now - subDetectedAt < subTtlMs);

                    let tier = account.subscription?.tier || 'unknown';
                    let projectId = account.subscription?.projectId || account.projectId || null;

                    if (forceSub || !subFresh) {
                        const sub = await getSubscriptionTier(token, account.email);
                        projectId = sub.projectId || projectId;
                        if (sub.tier && sub.tier !== 'unknown') {
                            tier = sub.tier;
                            account.subscription = {
                                tier,
                                projectId,
                                detectedAt: Date.now()
                            };
                        } else {
                            // Network/upstream failure: keep previously known tier, don't persist 'unknown'
                            tier = account.subscription?.tier || tier || 'unknown';
                        }
                    }

                    const quotas = await getModelQuotas(token, projectId, account.email);
                    account.quota = {
                        models: quotas,
                        lastChecked: Date.now()
                    };
                    dirty = true;

                    results.push({
                        email: account.email,
                        status: 'ok',
                        subscription: account.subscription,
                        models: quotas
                    });
                } catch (error) {
                    if (errorMessageOf(error).startsWith('ACCOUNT_BANNED:')) {
                        const banMsg = 'Account suspended / ToS restriction by Google';
                        accountManager.markInvalid(account.email, banMsg);
                        dirty = true;
                        results.push({
                            email: account.email,
                            status: 'banned',
                            error: banMsg,
                            subscription: account.subscription || { tier: 'unknown', projectId: null },
                            models: {}
                        });
                    } else if (errorMessageOf(error).startsWith('VALIDATION_REQUIRED:')) {
                        const verifyMsg = 'Account requires verification (403)';
                        accountManager.markInvalid(account.email, verifyMsg, error?.verifyUrl || null);
                        dirty = true;
                        results.push({
                            email: account.email,
                            status: 'verify-required',
                            verifyUrl: error?.verifyUrl || null,
                            error: verifyMsg,
                            subscription: account.subscription || { tier: 'unknown', projectId: null },
                            models: {}
                        });
                    } else {
                        results.push({
                            email: account.email,
                            status: 'error',
                            error: errorMessageOf(error),
                            subscription: account.subscription || { tier: 'unknown', projectId: null },
                            models: account.quota?.models || {}
                        });
                    }
                }
            }

            if (dirty) {
                accountManager.saveToDisk().catch((err) => {
                    logger.error('[Server] Failed to save account data:', err);
                });
            }

            return results;
}

// Refresh requests arriving mid-collection queue one follow-up run
// instead of silently receiving the in-flight (possibly cached) result.
const scheduleAccountLimits = createCollectionCoalescer(collectAccountLimits);

app.get('/account-limits', async (req, res) => {
    try {
        await ensureInitialized();
        const format = req.query.format || 'json';
        const includeHistory = req.query.includeHistory === 'true';
        const accountLimits = await scheduleAccountLimits({
            forceLive: req.query.refresh === 'true',
            forceSub: req.query.refreshSubscription === 'true'
        });

        // Collect all unique model IDs
        const allModelIds = new Set();
        for (const account of accountLimits) {
            for (const modelId of Object.keys(account.models || {})) {
                allModelIds.add(modelId);
            }
        }

        const sortedModels = Array.from(allModelIds).sort();

        // Return ASCII table format
        if (format === 'table') {
            res.setHeader('Content-Type', 'text/plain; charset=utf-8');

            // Build table
            const lines = [];
            const timestamp = new Date().toLocaleString();
            lines.push(`Account Limits (${timestamp})`);

            // Get account status info
            const status = accountManager.getStatus();
            lines.push(`Accounts: ${status.total} total, ${status.available} available, ${status.rateLimited} rate-limited, ${status.invalid} invalid`);
            lines.push('');

            // Table 1: Account status
            const accColWidth = 25;
            const statusColWidth = 15;
            const lastUsedColWidth = 25;
            const resetColWidth = 25;

            let accHeader = 'Account'.padEnd(accColWidth) + 'Status'.padEnd(statusColWidth) + 'Last Used'.padEnd(lastUsedColWidth) + 'Quota Reset';
            lines.push(accHeader);
            lines.push('─'.repeat(accColWidth + statusColWidth + lastUsedColWidth + resetColWidth));

            for (const acc of status.accounts) {
                const shortEmail = acc.email.split('@')[0].slice(0, 22);
                const lastUsed = acc.lastUsed ? new Date(acc.lastUsed).toLocaleString() : 'never';

                // Get status and error from accountLimits
                const accLimit = accountLimits.find(a => a.email === acc.email);
                let accStatus;
                if (acc.isInvalid) {
                    accStatus = 'invalid';
                } else if (accLimit?.status === 'error') {
                    accStatus = 'error';
                } else {
                    // Count exhausted models (0% or null remaining)
                    const models = accLimit?.models || {};
                    const modelCount = Object.keys(models).length;
                    const exhaustedCount = Object.values(models).filter(
                        q => q.remainingFraction === 0 || q.remainingFraction === null
                    ).length;

                    if (exhaustedCount === 0) {
                        accStatus = 'ok';
                    } else {
                        accStatus = `(${exhaustedCount}/${modelCount}) limited`;
                    }
                }

                // Get reset time from quota API
                const claudeModel = sortedModels.find(m => m.includes('claude'));
                const quota = claudeModel && accLimit?.models?.[claudeModel];
                const resetTime = quota?.resetTime
                    ? new Date(quota.resetTime).toLocaleString()
                    : '-';

                let row = shortEmail.padEnd(accColWidth) + accStatus.padEnd(statusColWidth) + lastUsed.padEnd(lastUsedColWidth) + resetTime;

                // Add error on next line if present
                if (accLimit?.error) {
                    lines.push(row);
                    lines.push('  └─ ' + accLimit.error);
                } else {
                    lines.push(row);
                }
            }
            lines.push('');

            // Calculate column widths - need more space for reset time info
            const modelColWidth = Math.max(28, ...sortedModels.map(m => m.length)) + 2;
            const accountColWidth = 30;

            // Header row
            let header = 'Model'.padEnd(modelColWidth);
            for (const acc of accountLimits) {
                const shortEmail = acc.email.split('@')[0].slice(0, 26);
                header += shortEmail.padEnd(accountColWidth);
            }
            lines.push(header);
            lines.push('─'.repeat(modelColWidth + accountLimits.length * accountColWidth));

            // Data rows
            for (const modelId of sortedModels) {
                let row = modelId.padEnd(modelColWidth);
                for (const acc of accountLimits) {
                    const quota = acc.models?.[modelId];
                    let cell;
                    if (acc.status !== 'ok' && acc.status !== 'rate-limited') {
                        cell = `[${acc.status}]`;
                    } else if (!quota) {
                        cell = '-';
                    } else if (quota.remainingFraction === 0 || quota.remainingFraction === null) {
                        // Show reset time for exhausted models
                        if (quota.resetTime) {
                            const resetMs = new Date(quota.resetTime).getTime() - Date.now();
                            if (resetMs > 0) {
                                cell = `0% (wait ${formatDuration(resetMs)})`;
                            } else {
                                cell = '0% (resetting...)';
                            }
                        } else {
                            cell = '0% (exhausted)';
                        }
                    } else {
                        const pct = Math.round(quota.remainingFraction * 100);
                        cell = `${pct}%`;
                    }
                    row += cell.padEnd(accountColWidth);
                }
                lines.push(row);
            }

            return res.send(lines.join('\n'));
        }

        // Get account metadata from AccountManager
        const accountStatus = accountManager.getStatus();
        const accountMetadataMap = new Map(
            accountStatus.accounts.map(a => [a.email, a])
        );

        // Build response data
        const responseData = {
            timestamp: new Date().toLocaleString(),
            totalAccounts: accountStatus.accounts.length,
            models: sortedModels,
            modelConfig: config.modelMapping || {},
            globalQuotaThreshold: config.globalQuotaThreshold || 0,
            accounts: accountLimits.map(acc => {
                // Merge quota data with account metadata
                const metadata = accountMetadataMap.get(acc.email) || {};
                return {
                    email: acc.email,
                    status: acc.status,
                    error: acc.error || null,
                    // Include metadata from AccountManager (WebUI needs these)
                    source: metadata.source || 'unknown',
                    enabled: metadata.enabled !== false,
                    projectId: metadata.projectId || null,
                    isInvalid: metadata.isInvalid || false,
                    invalidReason: metadata.invalidReason || null,
                    verifyUrl: metadata.verifyUrl || null,
                    lastUsed: metadata.lastUsed || null,
                    modelRateLimits: metadata.modelRateLimits || {},
                    // Quota threshold settings
                    quotaThreshold: metadata.quotaThreshold,
                    modelQuotaThresholds: metadata.modelQuotaThresholds || {},
                    // Subscription data (new)
                    subscription: acc.subscription || metadata.subscription || { tier: 'unknown', projectId: null },
                    // Quota limits
                    limits: Object.fromEntries(
                        sortedModels.map(modelId => {
                            const quota = acc.models?.[modelId];
                            if (!quota) {
                                return [modelId, null];
                            }
                            return [modelId, {
                                remaining: quota.remainingFraction !== null
                                    ? `${Math.round(quota.remainingFraction * 100)}%`
                                    : 'N/A',
                                remainingFraction: quota.remainingFraction,
                                resetTime: quota.resetTime || null
                            }];
                        })
                    )
                };
            })
        };

        // Optionally include usage history (for dashboard performance optimization)
        if (includeHistory) {
            responseData.history = usageStats.getHistory();
        }

        res.json(responseData);
    } catch (error) {
        if (!res.headersSent) {
            res.status(500).json({
                status: 'error',
                error: errorMessageOf(error)
            });
        }
    }
});

/**
 * Force token refresh endpoint
 */
app.post('/refresh-token', async (req, res) => {
    try {
        await ensureInitialized();
        // Clear all caches
        accountManager.clearTokenCache();
        accountManager.clearProjectCache();
        // Force refresh default token
        await forceRefresh();
        res.json({
            status: 'ok',
            message: 'Token caches cleared and refreshed'
        });
    } catch (error) {
        if (!res.headersSent) {
            res.status(500).json({
                status: 'error',
                error: errorMessageOf(error)
            });
        }
    }
});

/**
 * List models endpoint (OpenAI-compatible format)
 */
app.get('/v1/models', async (req, res) => {
    try {
        await ensureInitialized();
        // Read-only account pick: selectAccount() would advance rotation
        // (and persist lastUsed) on a plain GET. Prefer the current
        // account, else the first usable one, without mutating state.
        const allAccounts = accountManager.getAllAccounts();
        const current = accountManager.getCurrentAccount();
        const account = (current && !current.isInvalid && current.enabled !== false)
            ? current
            : (allAccounts.find(a => a && !a.isInvalid && a.enabled !== false) || null);
        if (!account) {
            const diagnosis = diagnoseNoAccounts(allAccounts);
            return res.status(503).json({
                type: 'error',
                error: {
                    type: 'api_error',
                    message: diagnosis?.message || 'No accounts available'
                }
            });
        }
        const token = await accountManager.getTokenForAccount(account);
        const models = await listModels(token, account.subscription?.projectId || null, account.email);

        // Virtual Anthropic model definitions for clients
        const virtualModels = [
            { id: 'claude-opus-5.5', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Opus 5.5' },
            { id: 'claude-opus-5-5', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Opus 5.5' },
            { id: 'claude-opus-5-5-high', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Opus 5.5 High' },
            { id: 'claude-3-opus-20240229', object: 'model', created: 1709184000, owned_by: 'anthropic', description: 'Claude 3 Opus' },
            { id: 'claude-3-opus', object: 'model', created: 1709184000, owned_by: 'anthropic', description: 'Claude 3 Opus' },
            { id: 'claude-sonnet-5.5', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Sonnet 5.5' },
            { id: 'claude-sonnet-5-5', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Sonnet 5.5' },
            { id: 'claude-sonnet-5-5-medium', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Sonnet 5.5 Medium' },
            { id: 'claude-sonnet-4-6', object: 'model', created: 1730000000, owned_by: 'anthropic', description: 'Claude Sonnet 4.6' },
            { id: 'claude-3-7-sonnet-20250219', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude 3.7 Sonnet (Thinking)' },
            { id: 'claude-3-5-sonnet-20241022', object: 'model', created: 1729555200, owned_by: 'anthropic', description: 'Claude 3.5 Sonnet v2' },
            { id: 'claude-3-5-sonnet', object: 'model', created: 1729555200, owned_by: 'anthropic', description: 'Claude 3.5 Sonnet' },
            { id: 'claude-haiku-4.5', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Haiku 4.5' },
            { id: 'claude-haiku-4-5', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Haiku 4.5' },
            { id: 'claude-haiku-5-5', object: 'model', created: 1740000000, owned_by: 'anthropic', description: 'Claude Haiku 5.5' },
            { id: 'claude-3-5-haiku-20241022', object: 'model', created: 1729555200, owned_by: 'anthropic', description: 'Claude 3.5 Haiku' },
            { id: 'claude-3-5-haiku', object: 'model', created: 1729555200, owned_by: 'anthropic', description: 'Claude 3.5 Haiku' }
        ];

        // Also expose any user-configured custom model mappings
        const modelMapping = config.modelMapping || {};
        for (const [customId, target] of Object.entries(modelMapping)) {
            const targetName = typeof target === 'string' ? target : (target?.mapping || 'custom');
            virtualModels.push({
                id: customId,
                object: 'model',
                created: 1740000000,
                owned_by: 'anthropic',
                description: `Custom mapped -> ${targetName}`
            });
        }

        const existingIds = new Set((models.data || []).map(m => m.id));
        const newVirtual = virtualModels.filter(m => !existingIds.has(m.id));
        models.data = [...newVirtual, ...(models.data || [])];

        res.json(models);
    } catch (error) {
        logger.error('[API] Error listing models:', error);
        if (res.headersSent) return;
        res.status(500).json({
            type: 'error',
            error: {
                type: 'api_error',
                message: errorMessageOf(error)
            }
        });
    }
});

/**
 * Count tokens endpoint - Anthropic Messages API compatible
 * Uses local tokenization with official tokenizers (@anthropic-ai/tokenizer for Claude, @lenml/tokenizer-gemini for Gemini)
 */
app.post('/v1/messages/count_tokens', (req, res) => {
    try {
        // Local estimate only: no upstream call, so no pinnedAccount/signal.
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
            return res.status(400).json({
                type: 'error',
                error: { type: 'invalid_request_error', message: 'Request body must be a JSON object' }
            });
        }
        const inputTokens = estimateAnthropicInputTokens(req.body);
        res.json({ input_tokens: inputTokens });
    } catch (err) {
        res.status(400).json({
            type: 'error',
            error: {
                type: 'invalid_request_error',
                message: errorMessageOf(err) || 'Failed to estimate input tokens'
            }
        });
    }
});

/**
 * Main messages endpoint - Anthropic Messages API compatible
 */


/**
 * Anthropic-compatible Messages API
 * POST /v1/messages
 */
app.post('/v1/messages', async (req, res) => {
    const reqStartMs = Date.now();
    // Validate shape before any init/network work (incl. isValidModel).
    const validationError = validateMessagesRequest(req.body);
    if (validationError) {
        return res.status(400).json({
            type: 'error',
            error: { type: 'invalid_request_error', message: validationError }
        });
    }

    // Abort upstream work when the client goes away. res 'close' (not req
    // 'close', which also fires once the request body has been consumed)
    // with writableEnded still false means the client disconnected.
    const abortController = new AbortController();
    let clientGone = false;
    res.on('close', () => {
        if (!res.writableEnded) {
            clientGone = true;
            abortController.abort();
        }
    });
    const isClientGone = () => clientGone || abortController.signal.aborted || res.destroyed;

    let originalRequestedModel = req.body.model;
    let resolvedModelId = originalRequestedModel;
    let selectedAccountEmail = null;

    try {
        // Ensure account manager is initialized
        await ensureInitialized();

        const {
            model,
            messages,
            stream,
            system,
            max_tokens,
            tools,
            tool_choice,
            thinking,
            top_p,
            top_k,
            temperature
        } = req.body;

        // Resolve model mapping if configured
        originalRequestedModel = model;
        let requestedModel = model || 'claude-3-5-sonnet-20241022';
        const modelMapping = config.modelMapping || {};

        let mappedTarget = null;
        if (modelMapping[requestedModel]) {
            mappedTarget = typeof modelMapping[requestedModel] === 'string'
                ? modelMapping[requestedModel]
                : modelMapping[requestedModel].mapping;
        } else {
            // Flexible fuzzy alias resolution
            const lower = requestedModel.toLowerCase();
            if (lower.includes('opus')) {
                const k = Object.keys(modelMapping).find(key => key.toLowerCase().includes('opus'));
                if (k) mappedTarget = typeof modelMapping[k] === 'string' ? modelMapping[k] : modelMapping[k].mapping;
                else mappedTarget = 'gemini-3.8-flash-high'; // Sensible fast default for opus
            } else if (lower.includes('sonnet')) {
                const k = Object.keys(modelMapping).find(key => key.toLowerCase().includes('sonnet'));
                if (k) mappedTarget = typeof modelMapping[k] === 'string' ? modelMapping[k] : modelMapping[k].mapping;
                else mappedTarget = 'gemini-3.8-flash-high';
            } else if (lower.includes('haiku')) {
                const k = Object.keys(modelMapping).find(key => key.toLowerCase().includes('haiku'));
                if (k) mappedTarget = typeof modelMapping[k] === 'string' ? modelMapping[k] : modelMapping[k].mapping;
                else mappedTarget = 'gemini-3.1-flash-lite';
            }
        }

        if (mappedTarget) {
            logger.info(`[Server] Mapping model ${requestedModel} -> ${mappedTarget}`);
            requestedModel = mappedTarget;
        }

        // Strip client context annotations like [1m] or [200k] for backend routing and validation
        const cleanModel = (requestedModel || '').replace(/\[\d+[kmbKMB]?\]$/, '');
        const modelId = cleanModel;
        resolvedModelId = modelId;
        req.body.model = cleanModel;

        /*
         * Only expire timestamps whose Google-supplied resetTime has genuinely elapsed.
         * Never wipe active rate-limit state across all accounts on every incoming request:
         * doing so turns a legitimate cooldown into a repeated 429 storm across the pool.
         */
        accountManager.clearExpiredLimits();

        // Per-session UUID routing: pin to the bound account when the
        // binding carries a valid email+index, otherwise no pin.
        const pinnedAccount = pinnedAccountFromBinding(req.atcSession);

        // Validate unfamiliar model IDs without mutating strategy rotation state
        const isKnownFamilyPrefix = modelId.startsWith('claude-') || modelId.startsWith('gemini-');
        if (!isKnownFamilyPrefix) {
            const pinned = pinnedAccount
                ? accountManager.getAllAccounts().find(a => a?.email === pinnedAccount.email)
                : null;
            const validationAccount = (pinned && !pinned.isInvalid)
                ? pinned
                : accountManager.getCurrentAccount();
            if (validationAccount && !validationAccount.isInvalid) {
                const token = await accountManager.getTokenForAccount(validationAccount);
                const projectId = validationAccount.subscription?.projectId || null;
                const valid = await isValidModel(modelId, token, projectId, validationAccount.email);
                if (!valid) {
                    throw new Error(`invalid_request_error: Invalid model: ${modelId}. Use /v1/models to see available models.`);
                }
            }
        }

        // Filter out "count" requests (often automated background checks)
        if (messages.length === 1 && messages[0].content === 'count') {
            return res.json({});
        }

        // Build the request object
        const request = {
            model: modelId,
            messages,
            max_tokens: max_tokens || 4096,
            stream,
            system,
            tools,
            tool_choice,
            thinking,
            top_p,
            top_k,
            temperature,
            // Handler contract: optional pinnedAccount {email, index} and
            // an AbortSignal that fires on client disconnect.
            ...(pinnedAccount ? { pinnedAccount } : {}),
            signal: abortController.signal
        };

        logger.info(`[API] Request for model: ${request.model}, stream: ${!!stream}`);

        // Debug: Log message structure to diagnose tool_use/tool_result ordering
        if (logger.isDebugEnabled) {
            logger.debug('[API] Message structure:');
            messages.forEach((msg, i) => {
                const contentTypes = Array.isArray(msg.content)
                    ? msg.content.map(c => c.type || 'text').join(', ')
                    : (typeof msg.content === 'string' ? 'text' : 'unknown');
                logger.debug(`  [${i}] ${msg.role}: ${contentTypes}`);
            });
        }

        const estimatedInTok = estimateAnthropicInputTokens(req.body);
        const onAccountSelected = (email, actualModel) => {
            selectedAccountEmail = email;
            if (actualModel) resolvedModelId = actualModel;
        };

        if (stream) {
            let ttftMs = null;
            let reportedInTok = 0;
            let reportedOutTok = 0;

            // Write one SSE chunk honouring backpressure: when write()
            // returns false, wait for drain (or close) before continuing.
            // Never writes after the response has ended/been destroyed.
            const writeChunk = async (chunk) => {
                if (res.writableEnded || res.destroyed) return false;
                const flushed = res.write(chunk);
                if (res.flush) res.flush();
                if (!flushed) {
                    await new Promise((resolve) => {
                        const done = () => {
                            res.removeListener('drain', done);
                            res.removeListener('close', done);
                            resolve();
                        };
                        res.once('drain', done);
                        res.once('close', done);
                    });
                }
                return !res.writableEnded && !res.destroyed;
            };

            try {
                const generator = sendMessageStream(request, accountManager, FALLBACK_ENABLED, onAccountSelected);
                const firstResult = await generator.next();
                ttftMs = Date.now() - reqStartMs;
                if (isClientGone()) {
                    try { await generator.return?.(); } catch { /* already gone */ }
                    usageStats.recordTelemetry({
                        reqModel: originalRequestedModel || modelId,
                        targetModel: resolvedModelId,
                        account: selectedAccountEmail,
                        status: 499,
                        durationMs: Date.now() - reqStartMs,
                        ttftMs,
                        inputTokens: estimatedInTok,
                        outputTokens: 0,
                        errorType: 'client_disconnected'
                    });
                    return;
                }

                res.status(200);
                res.setHeader('Content-Type', 'text/event-stream');
                res.setHeader('Cache-Control', 'no-cache');
                res.setHeader('Connection', 'keep-alive');
                res.setHeader('X-Accel-Buffering', 'no');
                res.flushHeaders();

                const captureUsage = (event) => {
                    if (!event) return;
                    if (event.type === 'message_start' && event.message?.usage) {
                        reportedInTok = event.message.usage.input_tokens || reportedInTok;
                        reportedOutTok = event.message.usage.output_tokens || reportedOutTok;
                    } else if (event.type === 'message_delta' && event.usage) {
                        if (event.usage.input_tokens) reportedInTok = event.usage.input_tokens;
                        if (event.usage.output_tokens) reportedOutTok = event.usage.output_tokens;
                    }
                };

                const formatEventForClient = (event) => {
                    captureUsage(event);
                    if (originalRequestedModel && event && event.type === 'message_start' && event.message) {
                        return {
                            ...event,
                            message: {
                                ...event.message,
                                model: originalRequestedModel
                            }
                        };
                    }
                    return event;
                };

                if (!firstResult.done) {
                    const evt = formatEventForClient(firstResult.value);
                    await writeChunk(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
                }

                for await (const event of generator) {
                    if (isClientGone()) break;
                    const evt = formatEventForClient(event);
                    const open = await writeChunk(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
                    if (!open) break;
                }

                usageStats.recordTelemetry({
                    reqModel: originalRequestedModel || modelId,
                    targetModel: resolvedModelId,
                    account: selectedAccountEmail,
                    status: isClientGone() ? 499 : 200,
                    durationMs: Date.now() - reqStartMs,
                    ttftMs,
                    inputTokens: reportedInTok || estimatedInTok,
                    outputTokens: reportedOutTok,
                    ...(isClientGone() ? { errorType: 'client_disconnected' } : {})
                });

                if (!res.writableEnded && !res.destroyed) res.end();

            } catch (error) {
                if (isClientGone()) {
                    usageStats.recordTelemetry({
                        reqModel: originalRequestedModel || modelId,
                        targetModel: resolvedModelId,
                        account: selectedAccountEmail,
                        status: 499,
                        durationMs: Date.now() - reqStartMs,
                        ttftMs,
                        inputTokens: reportedInTok || estimatedInTok,
                        outputTokens: reportedOutTok,
                        errorType: 'client_disconnected'
                    });
                    return;
                }
                if (!res.headersSent) {
                    logger.error('[API] Initial stream error:', error);
                    const { errorType, statusCode, errorMessage } = parseRequestError(error);
                    usageStats.recordTelemetry({
                        reqModel: originalRequestedModel || modelId,
                        targetModel: resolvedModelId,
                        account: selectedAccountEmail,
                        status: statusCode,
                        durationMs: Date.now() - reqStartMs,
                        ttftMs,
                        inputTokens: estimatedInTok,
                        outputTokens: 0,
                        errorType
                    });

                    if (statusCode === 429) setRetryAfterHeader(res, errorMessage);

                    return res.status(statusCode).json({
                        type: 'error',
                        error: {
                            type: errorType,
                            message: errorMessage
                        }
                    });
                }

                logger.error('[API] Mid-stream error:', error);
                const { errorType, statusCode, errorMessage } = parseRequestError(error);
                usageStats.recordTelemetry({
                    reqModel: originalRequestedModel || modelId,
                    targetModel: resolvedModelId,
                    account: selectedAccountEmail,
                    status: statusCode,
                    durationMs: Date.now() - reqStartMs,
                    ttftMs,
                    inputTokens: reportedInTok || estimatedInTok,
                    outputTokens: reportedOutTok,
                    errorType
                });

                await writeChunk(`event: error\ndata: ${JSON.stringify({
                    type: 'error',
                    error: { type: errorType, message: errorMessage }
                })}\n\n`);
                if (!res.writableEnded && !res.destroyed) res.end();
            }

        } else {
            const response = await sendMessage(request, accountManager, FALLBACK_ENABLED, onAccountSelected);
            if (isClientGone()) {
                usageStats.recordTelemetry({
                    reqModel: originalRequestedModel || modelId,
                    targetModel: resolvedModelId,
                    account: selectedAccountEmail,
                    status: 499,
                    durationMs: Date.now() - reqStartMs,
                    ttftMs: Date.now() - reqStartMs,
                    inputTokens: estimatedInTok,
                    outputTokens: 0,
                    errorType: 'client_disconnected'
                });
                return;
            }
            const usage = response?.usage || {};
            usageStats.recordTelemetry({
                reqModel: originalRequestedModel || modelId,
                targetModel: resolvedModelId,
                account: selectedAccountEmail,
                status: 200,
                durationMs: Date.now() - reqStartMs,
                ttftMs: Date.now() - reqStartMs,
                inputTokens: usage.input_tokens || estimatedInTok,
                outputTokens: usage.output_tokens || 0
            });
            if (originalRequestedModel && response) {
                response.model = originalRequestedModel;
            }
            if (!res.writableEnded && !res.destroyed) res.json(response);
        }

    } catch (error) {
        if (isClientGone()) {
            usageStats.recordTelemetry({
                reqModel: originalRequestedModel || 'unknown',
                targetModel: resolvedModelId || 'unknown',
                account: selectedAccountEmail,
                status: 499,
                durationMs: Date.now() - reqStartMs,
                ttftMs: null,
                inputTokens: 0,
                outputTokens: 0,
                errorType: 'client_disconnected'
            });
            return;
        }
        logger.error('[API] Error:', error);

        let { errorType, statusCode, errorMessage, isPermanentAuth } = parseRequestError(error);
        usageStats.recordTelemetry({
            reqModel: originalRequestedModel || 'unknown',
            targetModel: resolvedModelId || 'unknown',
            account: selectedAccountEmail,
            status: statusCode,
            durationMs: Date.now() - reqStartMs,
            ttftMs: null,
            inputTokens: 0,
            outputTokens: 0,
            errorType
        });

        // For transient auth errors, clear only the affected account's
        // cache. Permanent auth failures (banned/invalid/re-auth needed)
        // keep their real message instead of a misleading "retry" note.
        if (errorType === 'authentication_error' && !isPermanentAuth) {
            logger.warn('[API] Token might be expired, clearing affected account cache...');
            try {
                accountManager.clearProjectCache(selectedAccountEmail);
                accountManager.clearTokenCache(selectedAccountEmail);
                if (!selectedAccountEmail) await forceRefresh();
                errorMessage = 'Token was expired and has been refreshed. Please retry your request.';
            } catch (refreshError) {
                errorMessage = 'Could not refresh token. Make sure Antigravity is running.';
            }
        }

        logger.warn(`[API] Returning error response: ${statusCode} ${errorType} - ${errorMessage}`);

        // Check if headers have already been sent (for streaming that failed mid-way)
        if (res.headersSent) {
            logger.warn('[API] Headers already sent, writing error as SSE event');
            if (!res.writableEnded && !res.destroyed) {
                res.write(`event: error\ndata: ${JSON.stringify({
                    type: 'error',
                    error: { type: errorType, message: errorMessage }
                })}\n\n`);
                res.end();
            }
        } else if (!res.writableEnded && !res.destroyed) {
            if (statusCode === 429) setRetryAfterHeader(res, errorMessage);

            res.status(statusCode).json({
                type: 'error',
                error: {
                    type: errorType,
                    message: errorMessage
                }
            });
        }
    }
});

/**
 * Catch-all for unsupported endpoints
 */
usageStats.setupRoutes(app);

app.use('*', (req, res) => {
    // Log 404s (use originalUrl since wildcard strips req.path)
    if (logger.isDebugEnabled) {
        logger.debug(`[API] 404 Not Found: ${req.method} ${req.originalUrl}`);
    }
    res.status(404).json({
        type: 'error',
        error: {
            type: 'not_found_error',
            message: `Endpoint ${req.method} ${req.originalUrl} not found`
        }
    });
});

/**
 * Final error handler: body-parser failures (malformed JSON, oversized
 * payload) and anything an async handler let escape become Anthropic-
 * shaped JSON instead of Express's default HTML error page / a hung
 * request (Express 4 does not catch async rejections itself).
 */
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
    if (res.headersSent || res.writableEnded || res.destroyed) return;
    const rawStatus = [err?.status, err?.statusCode]
        .find(s => Number.isInteger(s) && s >= 400 && s <= 599);
    if (err?.type === 'entity.parse.failed' || (err instanceof SyntaxError && rawStatus === 400)) {
        return res.status(400).json({
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Request body is not valid JSON' }
        });
    }
    if (err?.type === 'entity.too.large') {
        return res.status(413).json({
            type: 'error',
            error: { type: 'invalid_request_error', message: 'Request body is too large' }
        });
    }
    const statusCode = rawStatus || 500;
    logger.error('[API] Unhandled error:', err);
    return res.status(statusCode).json({
        type: 'error',
        error: {
            type: statusCode === 400 ? 'invalid_request_error' : 'api_error',
            message: errorMessageOf(err)
        }
    });
});

export default app;
