/**
 * Rate Limit Management
 *
 * Handles rate limit tracking and state management for accounts.
 * Rate limits are model-specific (`modelRateLimits[modelId]`), plus an
 * account-wide cooldown (`coolingDownUntil`) used for temporary backoff
 * that is not tied to one model.
 *
 * Email identity is case-insensitive: every lookup normalizes with
 * trim+lowercase. If legacy data contains duplicate accounts with the same
 * normalized email, mutations (mark invalid / rate-limited / cooldown /
 * failure counters) apply to ALL duplicates so no copy stays usable by
 * accident; reads return the first matching copy.
 */

import { DEFAULT_COOLDOWN_MS } from '../constants.js';
import { formatDuration } from '../utils/helpers.js';
import { logger } from '../utils/logger.js';

/** Normalize an email for identity comparisons; '' for non-strings. */
export function normalizeEmail(email) {
    return typeof email === 'string' ? email.trim().toLowerCase() : '';
}

/** All accounts whose normalized email matches (usually zero or one). */
export function findAccountsByEmail(accounts, email) {
    const key = normalizeEmail(email);
    if (!key || !Array.isArray(accounts)) return [];
    return accounts.filter(acc => normalizeEmail(acc?.email) === key);
}

function firstAccountByEmail(accounts, email) {
    return findAccountsByEmail(accounts, email)[0] || null;
}

function modelLimitWaitMs(account, modelId, now) {
    if (!modelId || typeof modelId !== 'string') return 0;
    const limit = account?.modelRateLimits?.[modelId];
    if (!limit?.isRateLimited) return 0;
    const resetTime = Number(limit.resetTime);
    return Number.isFinite(resetTime) ? Math.max(0, resetTime - now) : 0;
}

/**
 * Milliseconds until this account could serve `modelId` again, considering
 * both the account-wide cooldown and the model rate limit (both must
 * expire). 0 when the account is available now. Invalid/disabled accounts
 * are NOT "waiting to recover" — see isAllRateLimited/getMinWaitTimeMs.
 */
function recoverableWaitMs(account, modelId, now) {
    return Math.max(getCooldownRemaining(account, now), modelLimitWaitMs(account, modelId, now));
}

function isPermanentlyUnavailable(account) {
    return Boolean(account?.isInvalid) || account?.enabled === false;
}

/**
 * Check whether every account is unavailable for `modelId` AND waiting
 * could plausibly fix it (at least one enabled, valid account is blocked
 * only by a cooldown / model rate limit that will expire).
 *
 * Returns false when some account is available now, and also false when
 * all accounts are invalid/disabled/empty: waiting is pointless there, so
 * callers should fail fast with a "no accounts" style error instead of
 * sleeping and retrying forever.
 *
 * @param {Array} accounts - Array of account objects
 * @param {string} [modelId] - Model ID to check rate limits for
 * @returns {boolean}
 */
export function isAllRateLimited(accounts, modelId = null) {
    if (!Array.isArray(accounts) || accounts.length === 0) return false;
    const now = Date.now();
    let anyRecoverable = false;
    for (const acc of accounts) {
        if (isPermanentlyUnavailable(acc)) continue;
        if (recoverableWaitMs(acc, modelId, now) > 0) {
            anyRecoverable = true;
            continue;
        }
        return false; // an account is available right now
    }
    return anyRecoverable;
}

/**
 * Get list of available accounts for a model: enabled, not invalid, not in
 * account-wide cooldown, and not rate-limited for `modelId`.
 *
 * @param {Array} accounts - Array of account objects
 * @param {string} [modelId] - Model ID to filter by
 * @returns {Array} Array of available account objects
 */
export function getAvailableAccounts(accounts, modelId = null) {
    const now = Date.now();
    return (accounts || []).filter(acc => {
        if (isPermanentlyUnavailable(acc)) return false;
        if (getCooldownRemaining(acc, now) > 0) return false;
        if (modelLimitWaitMs(acc, modelId, now) > 0) return false;
        return true;
    });
}

/**
 * Get list of invalid accounts
 *
 * @param {Array} accounts - Array of account objects
 * @returns {Array} Array of invalid account objects
 */
export function getInvalidAccounts(accounts) {
    return (accounts || []).filter(acc => acc.isInvalid);
}

/**
 * Clear expired model rate limits and expired account cooldowns.
 *
 * @param {Array} accounts - Array of account objects
 * @returns {number} Number of limits/cooldowns cleared
 */
export function clearExpiredLimits(accounts) {
    const now = Date.now();
    let cleared = 0;

    for (const account of accounts || []) {
        if (account.modelRateLimits) {
            for (const [modelId, limit] of Object.entries(account.modelRateLimits)) {
                if (limit.isRateLimited && !(Number(limit.resetTime) > now)) {
                    limit.isRateLimited = false;
                    limit.resetTime = null;
                    cleared++;
                    logger.success(`[AccountManager] Rate limit expired for: ${account.email} (model: ${modelId})`);
                }
            }
        }
        if (account.coolingDownUntil !== undefined && getCooldownRemaining(account, now) === 0) {
            clearAccountCooldown(account);
            cleared++;
        }
    }

    return cleared;
}

/**
 * Clear all rate limits and cooldowns to force a fresh check
 * (optimistic retry strategy)
 *
 * @param {Array} accounts - Array of account objects
 */
export function resetAllRateLimits(accounts) {
    for (const account of accounts || []) {
        if (account.modelRateLimits) {
            for (const key of Object.keys(account.modelRateLimits)) {
                account.modelRateLimits[key] = { isRateLimited: false, resetTime: null };
            }
        }
        clearAccountCooldown(account);
    }
    logger.warn('[AccountManager] Reset all rate limits for optimistic retry');
}

/**
 * Mark an account as rate-limited.
 *
 * With a modelId this records a model-specific limit. Without one
 * (null/undefined/empty/non-string) it applies an account-wide cooldown
 * instead — it must never write modelRateLimits keys like "null" or
 * "undefined", which no later lookup would ever match.
 *
 * @param {Array} accounts - Array of account objects
 * @param {string} email - Email of the account to mark
 * @param {number|null} resetMs - Time in ms until the limit resets (from API)
 * @param {string} [modelId] - Model ID, or null for an account-wide cooldown
 * @returns {boolean} True if at least one account was found and marked
 */
export function markRateLimited(accounts, email, resetMs = null, modelId = null) {
    const matches = findAccountsByEmail(accounts, email);
    if (matches.length === 0) return false;

    // Store the ACTUAL reset time from the API; this decides wait-vs-switch.
    const actualResetMs = (typeof resetMs === 'number' && Number.isFinite(resetMs) && resetMs > 0)
        ? resetMs
        : DEFAULT_COOLDOWN_MS;
    const resetTime = Date.now() + actualResetMs;
    const hasModel = typeof modelId === 'string' && modelId.length > 0;

    for (const account of matches) {
        if (hasModel) {
            if (!account.modelRateLimits) account.modelRateLimits = {};
            account.modelRateLimits[modelId] = {
                isRateLimited: true,
                resetTime,
                actualResetMs
            };
        } else {
            account.coolingDownUntil = resetTime;
            account.cooldownReason = CooldownReason.RATE_LIMIT;
        }
        // Track consecutive failures for progressive backoff
        account.consecutiveFailures = (account.consecutiveFailures || 0) + 1;
    }

    const scope = hasModel ? `model: ${modelId}` : 'account-wide cooldown';
    if (actualResetMs > DEFAULT_COOLDOWN_MS) {
        logger.warn(`[AccountManager] Quota exhausted: ${email} (${scope}). Resets in ${formatDuration(actualResetMs)}`);
    } else {
        logger.warn(`[AccountManager] Rate limited: ${email} (${scope}). Available in ${formatDuration(actualResetMs)}`);
    }

    return true;
}

/**
 * Mark an account as invalid (credentials need re-authentication).
 * Applies to every duplicate copy of the email.
 *
 * @param {Array} accounts - Array of account objects
 * @param {string} email - Email of the account to mark
 * @param {string} reason - Reason for marking as invalid
 * @param {string|null} verifyUrl - Optional verification URL (for 403 VALIDATION_REQUIRED)
 * @returns {boolean} True if at least one account was found and marked
 */
export function markInvalid(accounts, email, reason = 'Unknown error', verifyUrl = null) {
    const matches = findAccountsByEmail(accounts, email);
    if (matches.length === 0) return false;

    for (const account of matches) {
        account.isInvalid = true;
        account.invalidReason = reason;
        account.invalidAt = Date.now();
        account.verifyUrl = verifyUrl || null;
    }

    logger.error(`[AccountManager] ⚠ Account INVALID: ${email}`);
    logger.error(`[AccountManager]   Reason: ${reason}`);
    if (verifyUrl) {
        logger.error(`[AccountManager]   Verification URL: ${verifyUrl}`);
    }
    logger.error(`[AccountManager]   Run 'npm run accounts' to re-authenticate this account`);

    return true;
}

/**
 * Clear invalid status for an account (after user completes verification).
 * Applies to every duplicate copy of the email.
 *
 * @param {Array} accounts - Array of account objects
 * @param {string} email - Email of the account to clear
 * @returns {boolean} True if at least one account was found and cleared
 */
export function clearInvalid(accounts, email) {
    const matches = findAccountsByEmail(accounts, email);
    if (matches.length === 0) return false;

    for (const account of matches) {
        account.isInvalid = false;
        account.invalidReason = null;
        account.verifyUrl = null;
    }

    logger.info(`[AccountManager] ✓ Account re-enabled: ${email}`);
    return true;
}

/**
 * Minimum wait until some account can serve `modelId` again, counting both
 * model rate limits and account-wide cooldowns (per account, whichever
 * expires last; across accounts, whichever recovers first).
 *
 * Returns 0 when an account is available now, and also 0 when no account
 * can recover by waiting (all invalid/disabled, or empty pool) — callers
 * must distinguish that from a real wait via isAllRateLimited() /
 * getAvailableAccounts() rather than sleeping a made-up default.
 *
 * @param {Array} accounts - Array of account objects
 * @param {string} [modelId] - Model ID to check
 * @returns {number} Wait time in milliseconds
 */
export function getMinWaitTimeMs(accounts, modelId = null) {
    const now = Date.now();
    let minWait = Infinity;
    let soonestAccount = null;

    for (const account of accounts || []) {
        if (isPermanentlyUnavailable(account)) continue;
        const wait = recoverableWaitMs(account, modelId, now);
        if (wait === 0) return 0; // available now
        if (wait < minWait) {
            minWait = wait;
            soonestAccount = account;
        }
    }

    if (soonestAccount) {
        logger.info(`[AccountManager] Shortest wait: ${formatDuration(minWait)} (account: ${soonestAccount.email})`);
        return minWait;
    }
    return 0;
}

/**
 * Rate limit info for a specific account and model, including any
 * account-wide cooldown (waitMs is until BOTH have expired).
 *
 * @param {Array} accounts - Array of account objects
 * @param {string} email - Email of the account
 * @param {string} modelId - Model ID to check
 * @returns {{isRateLimited: boolean, actualResetMs: number|null, waitMs: number}}
 */
export function getRateLimitInfo(accounts, email, modelId) {
    const account = firstAccountByEmail(accounts, email);
    if (!account) {
        return { isRateLimited: false, actualResetMs: null, waitMs: 0 };
    }
    const now = Date.now();
    const limit = (typeof modelId === 'string' && modelId)
        ? account.modelRateLimits?.[modelId]
        : null;
    const waitMs = recoverableWaitMs(account, modelId, now);

    return {
        isRateLimited: waitMs > 0,
        actualResetMs: limit?.actualResetMs || null,
        waitMs
    };
}

/**
 * Consecutive failure count for an account (first copy if duplicated).
 * Used for progressive backoff calculation.
 */
export function getConsecutiveFailures(accounts, email) {
    return firstAccountByEmail(accounts, email)?.consecutiveFailures || 0;
}

/**
 * Reset the consecutive failure count (all duplicate copies).
 * Called on successful request.
 */
export function resetConsecutiveFailures(accounts, email) {
    const matches = findAccountsByEmail(accounts, email);
    if (matches.length === 0) return false;
    for (const account of matches) account.consecutiveFailures = 0;
    return true;
}

/**
 * Increment the consecutive failure count WITHOUT marking rate limited
 * (all duplicate copies). Returns the first copy's new count.
 */
export function incrementConsecutiveFailures(accounts, email) {
    const matches = findAccountsByEmail(accounts, email);
    if (matches.length === 0) return 0;
    for (const account of matches) {
        account.consecutiveFailures = (account.consecutiveFailures || 0) + 1;
    }
    return matches[0].consecutiveFailures;
}

// ============================================================================
// Cooldown Mechanism (matches opencode-antigravity-auth)
// Separate from rate limits - used for temporary backoff after failures
// ============================================================================

/** Cooldown reasons for debugging/logging */
export const CooldownReason = {
    RATE_LIMIT: 'rate_limit',
    AUTH_FAILURE: 'auth_failure',
    CONSECUTIVE_FAILURES: 'consecutive_failures',
    SERVER_ERROR: 'server_error'
};

/**
 * Mark an account as cooling down for a specified duration (all duplicate
 * copies). A non-finite or non-positive duration is rejected rather than
 * stored as a NaN/past timestamp that later checks would misread.
 *
 * @param {Array} accounts - Array of account objects
 * @param {string} email - Email of the account
 * @param {number} cooldownMs - Duration of cooldown in milliseconds
 * @param {string} [reason] - Reason for the cooldown
 * @returns {boolean} True if at least one account was found and marked
 */
export function markAccountCoolingDown(accounts, email, cooldownMs, reason = CooldownReason.RATE_LIMIT) {
    if (typeof cooldownMs !== 'number' || !Number.isFinite(cooldownMs) || cooldownMs <= 0) {
        return false;
    }
    const matches = findAccountsByEmail(accounts, email);
    if (matches.length === 0) return false;

    const until = Date.now() + cooldownMs;
    for (const account of matches) {
        account.coolingDownUntil = until;
        account.cooldownReason = reason;
    }

    logger.debug(`[AccountManager] Account ${email} cooling down for ${formatDuration(cooldownMs)} (reason: ${reason})`);
    return true;
}

/**
 * Check if an account is currently cooling down.
 * Automatically clears expired or malformed cooldowns.
 */
export function isAccountCoolingDown(account) {
    if (!account || account.coolingDownUntil === undefined) return false;
    if (getCooldownRemaining(account) > 0) return true;
    clearAccountCooldown(account);
    return false;
}

/** Clear the cooldown for an account object. */
export function clearAccountCooldown(account) {
    if (account) {
        delete account.coolingDownUntil;
        delete account.cooldownReason;
    }
}

/**
 * Milliseconds until the account-wide cooldown expires; 0 when not cooling
 * down or when the stored timestamp is malformed (NaN/Infinity/non-number).
 */
export function getCooldownRemaining(account, now = Date.now()) {
    const until = account?.coolingDownUntil;
    if (typeof until !== 'number' || !Number.isFinite(until)) return 0;
    const remaining = until - now;
    return remaining > 0 ? remaining : 0;
}
