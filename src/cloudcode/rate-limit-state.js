/**
 * Rate Limit State Management
 *
 * Shared utilities for rate limit tracking, backoff calculation,
 * and error classification. Used by both streaming and non-streaming handlers.
 */

import {
    RATE_LIMIT_DEDUP_WINDOW_MS,
    RATE_LIMIT_STATE_RESET_MS,
    FIRST_RETRY_DELAY_MS,
    BACKOFF_BY_ERROR_TYPE,
    QUOTA_EXHAUSTED_BACKOFF_TIERS_MS,
    MIN_BACKOFF_MS,
    CAPACITY_JITTER_MAX_MS
} from '../constants.js';
import { generateJitter } from '../utils/helpers.js';
import { logger } from '../utils/logger.js';
import { parseRateLimitReason, MAX_RESET_MS } from './rate-limit-parser.js';

/**
 * Rate limit deduplication - prevents thundering herd on concurrent rate limits.
 * Tracks rate limit state per account+model including consecutive429 count and timestamps.
 *
 * This is a singleton Map shared across all handlers (streaming and non-streaming).
 */
const rateLimitStateByAccountModel = new Map(); // `${email}:${model}` -> { consecutive429, lastAt }

/**
 * Get deduplication key for rate limit tracking
 * @param {string} email - Account email
 * @param {string} model - Model ID
 * @returns {string} Dedup key
 */
export function getDedupKey(email, model) {
    return `${email}:${model}`;
}

/**
 * Get rate limit backoff with deduplication and exponential backoff (matches opencode-antigravity-auth)
 *
 * Deduplication wiring: when the same account+model is rate-limited again
 * inside RATE_LIMIT_DEDUP_WINDOW_MS, the result has `isDuplicate: true` and
 * carries `code: 'RATE_LIMITED_DEDUP'` plus a ready-to-throw `message`
 * containing that marker. Handlers that rotate accounts on quota errors can
 * throw `new Error(result.message)` so their existing RATE_LIMITED_DEDUP
 * check (don't count this attempt against the account-switch budget) fires;
 * previously nothing ever produced that marker, so the check was dead code.
 * The dedup window is anchored at the first hit (lastAt is not refreshed by
 * duplicates) so a steady stream of 429s cannot extend it forever.
 *
 * @param {string} email - Account email
 * @param {string} model - Model ID
 * @param {number|null} serverRetryAfterMs - Server-provided retry time
 * @returns {{attempt: number, delayMs: number, isDuplicate: boolean, code: string|null, message: string|null}} Backoff info
 */
export function getRateLimitBackoff(email, model, serverRetryAfterMs) {
    const now = Date.now();
    const stateKey = getDedupKey(email, model);
    const previous = rateLimitStateByAccountModel.get(stateKey);

    const baseDelay = (typeof serverRetryAfterMs === 'number' &&
        Number.isFinite(serverRetryAfterMs) && serverRetryAfterMs > 0)
        ? Math.min(serverRetryAfterMs, MAX_RESET_MS)
        : FIRST_RETRY_DELAY_MS;
    const delayForAttempt = (attempt) => Math.min(
        Math.max(baseDelay, Math.min(baseDelay * Math.pow(2, attempt - 1), 60000)),
        MAX_RESET_MS
    );

    // Check if within dedup window - return duplicate status
    if (previous && (now - previous.lastAt < RATE_LIMIT_DEDUP_WINDOW_MS)) {
        logger.debug(`[CloudCode] Rate limit on ${email}:${model} within dedup window, attempt=${previous.consecutive429}, isDuplicate=true`);
        return {
            attempt: previous.consecutive429,
            delayMs: delayForAttempt(previous.consecutive429),
            isDuplicate: true,
            code: 'RATE_LIMITED_DEDUP',
            message: `RATE_LIMITED_DEDUP: ${email}:${model} already rate-limited within dedup window`
        };
    }

    // Determine attempt number - reset after RATE_LIMIT_STATE_RESET_MS of inactivity
    const attempt = previous && (now - previous.lastAt < RATE_LIMIT_STATE_RESET_MS)
        ? previous.consecutive429 + 1
        : 1;

    // Update state (refreshing Map order), pruning if it ever grows large
    // between interval cleanups.
    rateLimitStateByAccountModel.delete(stateKey);
    rateLimitStateByAccountModel.set(stateKey, { consecutive429: attempt, lastAt: now });
    if (rateLimitStateByAccountModel.size > 1000) {
        const cutoff = now - RATE_LIMIT_STATE_RESET_MS;
        for (const [key, state] of rateLimitStateByAccountModel.entries()) {
            if (state.lastAt < cutoff) rateLimitStateByAccountModel.delete(key);
        }
        while (rateLimitStateByAccountModel.size > 1000) {
            const oldestKey = rateLimitStateByAccountModel.keys().next().value;
            if (oldestKey === undefined) break;
            rateLimitStateByAccountModel.delete(oldestKey);
        }
    }

    logger.debug(`[CloudCode] Rate limit backoff for ${email}:${model}: attempt=${attempt}, delayMs=${delayForAttempt(attempt)}`);
    return { attempt, delayMs: delayForAttempt(attempt), isDuplicate: false, code: null, message: null };
}

/**
 * Clear rate limit state after successful request
 * @param {string} email - Account email
 * @param {string} model - Model ID
 */
export function clearRateLimitState(email, model) {
    const key = getDedupKey(email, model);
    rateLimitStateByAccountModel.delete(key);
}

/**
 * Detect permanent authentication failures that require re-authentication.
 * These should mark the account as invalid rather than just clearing cache.
 * @param {string} errorText - Error message from API
 * @returns {boolean} True if permanent auth failure
 */
export function isPermanentAuthFailure(errorText) {
    const lower = (errorText || '').toLowerCase();
    return lower.includes('invalid_grant') ||
        lower.includes('token revoked') ||
        lower.includes('token has been expired or revoked') ||
        lower.includes('token_revoked') ||
        lower.includes('invalid_client') ||
        lower.includes('credentials are invalid');
}

/**
 * Detect if 403 error is due to VALIDATION_REQUIRED or PERMISSION_DENIED.
 * These are account-level errors that should trigger account rotation,
 * not just endpoint rotation. The account needs validation (e.g., captcha,
 * terms acceptance) which cannot be resolved by trying different endpoints.
 * @param {string} errorText - Error message from API
 * @returns {boolean} True if validation/permission error requiring account rotation
 */
export function isValidationRequired(errorText) {
    const lower = (errorText || '').toLowerCase();
    return lower.includes('validation_required') ||
        lower.includes('account_disabled') ||
        lower.includes('user_disabled') ||
        lower.includes('permission_denied') ||
        lower.includes('access_denied') ||
        lower.includes('consumer plan');
}

/**
 * Extract the Google verification URL from an error message.
 * The 403 VALIDATION_REQUIRED error contains a URL the user must visit.
 * @param {string} errorText - Error message from the API
 * @returns {string|null} The verification URL, or null if not found
 */
export function extractVerificationUrl(errorText) {
    if (!errorText) return null;
    // Try structured JSON first — the 403 response often has details[].metadata.validation_url
    try {
        const parsed = JSON.parse(errorText);
        const details = parsed?.error?.details || [];
        for (const detail of details) {
            if (detail?.metadata?.validation_url) {
                return detail.metadata.validation_url;
            }
        }
    } catch {
        // Not valid JSON or no structured field — fall through to regex
    }
    // Fallback: regex match for verification URL in unstructured text
    const raw = errorText.match(/https:\/\/accounts\.google\.com\/signin\/continue\?[^\s"\\]+/);
    if (!raw) return null;
    return raw[0].replace(/[,.)}>\]]+$/, '');
}

/*
 * Distinguish recoverable Google checkpoints (403 VALIDATION_REQUIRED with a
 * browser verification URL) from permanent service / ToS suspensions so
 * verified accounts remain recoverable via the dashboard while true bans lock
 * token refresh immediately.
 */
export function isAccountBanned(errorText) {
    if (!errorText) return false;
    const lower = errorText.toLowerCase();
    if (lower.includes('validation_required') || lower.includes('verify your account') || extractVerificationUrl(errorText)) {
        return false;
    }
    return lower.includes('violation of terms of service') ||
        lower.includes('this service has been disabled in this account') ||
        lower.includes('account has been disabled') ||
        lower.includes('your account has been suspended') ||
        lower.includes('account_deactivated') ||
        lower.includes('account_suspended') ||
        lower.includes('tos_violation') ||
        lower.includes('terms_of_service') ||
        lower.includes('policy_violation') ||
        lower.includes('service_disabled');
}

/**
 * Detect if 429 error is due to model capacity (not user quota).
 * Capacity issues should retry on same account with shorter delay.
 * @param {string} errorText - Error message from API
 * @returns {boolean} True if capacity exhausted (not quota)
 */
export function isModelCapacityExhausted(errorText) {
    const lower = (errorText || '').toLowerCase();
    return lower.includes('model_capacity_exhausted') ||
        lower.includes('capacity_exhausted') ||
        lower.includes('model is currently overloaded') ||
        lower.includes('service temporarily unavailable');
}

/**
 * Calculate smart backoff based on error type (matches opencode-antigravity-auth)
 * @param {string} errorText - Error message
 * @param {number|null} serverResetMs - Reset time from server
 * @param {number} consecutiveFailures - Number of consecutive failures
 * @param {number} [status] - HTTP status code, for status-based classification
 * @returns {number} Backoff time in milliseconds (never above MAX_RESET_MS)
 */
export function calculateSmartBackoff(errorText, serverResetMs, consecutiveFailures = 0, status = undefined) {
    // If server provides a reset time, use it (with minimum floor to
    // prevent loops and the same ceiling parseResetTime applies, so a
    // bogus value cannot lock an account out for months).
    if (typeof serverResetMs === 'number' && Number.isFinite(serverResetMs) && serverResetMs > 0) {
        return Math.min(Math.max(serverResetMs, MIN_BACKOFF_MS), MAX_RESET_MS);
    }

    const failures = Number.isFinite(consecutiveFailures) && consecutiveFailures > 0
        ? Math.floor(consecutiveFailures)
        : 0;
    const reason = parseRateLimitReason(errorText, status);

    switch (reason) {
        case 'QUOTA_EXHAUSTED':
            // Progressive backoff: [60s, 5m, 30m, 2h]
            const tierIndex = Math.min(failures, QUOTA_EXHAUSTED_BACKOFF_TIERS_MS.length - 1);
            return QUOTA_EXHAUSTED_BACKOFF_TIERS_MS[tierIndex];
        case 'RATE_LIMIT_EXCEEDED':
            return BACKOFF_BY_ERROR_TYPE.RATE_LIMIT_EXCEEDED;
        case 'MODEL_CAPACITY_EXHAUSTED':
            // Apply jitter to prevent thundering herd - clients retry at staggered times
            return BACKOFF_BY_ERROR_TYPE.MODEL_CAPACITY_EXHAUSTED + generateJitter(CAPACITY_JITTER_MAX_MS);
        case 'SERVER_ERROR':
            return BACKOFF_BY_ERROR_TYPE.SERVER_ERROR;
        default:
            return BACKOFF_BY_ERROR_TYPE.UNKNOWN;
    }
}

// Periodically clean up stale rate limit state (every 60 seconds)
setInterval(() => {
    const cutoff = Date.now() - RATE_LIMIT_STATE_RESET_MS;
    for (const [key, state] of rateLimitStateByAccountModel.entries()) {
        if (state.lastAt < cutoff) {
            rateLimitStateByAccountModel.delete(key);
        }
    }
}, 60000).unref();
