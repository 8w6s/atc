/**
 * Base Strategy
 *
 * Abstract base class defining the interface for account selection strategies.
 * All strategies must implement the selectAccount method.
 */

import { isAccountCoolingDown, normalizeEmail } from '../rate-limits.js';

/**
 * @typedef {Object} SelectionResult
 * @property {Object|null} account - The selected account or null if none available
 * @property {number} index - The index of the selected account
 * @property {number} [waitMs] - Optional wait time before account becomes available
 */

/**
 * Clamp a possibly-corrupt index (negative, float, NaN, out of range) to a
 * valid position. Out-of-range high wraps to 0, matching the historical
 * storage behavior; anything unusable becomes 0.
 */
export function clampIndex(index, length) {
    if (!Number.isFinite(length) || length <= 0) return 0;
    const n = Math.floor(Number(index));
    if (!Number.isFinite(n) || n < 0 || n >= length) return 0;
    return n;
}

export class BaseStrategy {
    #runtimeBlockedEmails = null;

    /**
     * Create a new BaseStrategy
     * @param {Object} config - Strategy configuration
     */
    constructor(config = {}) {
        if (new.target === BaseStrategy) {
            throw new Error('BaseStrategy is abstract and cannot be instantiated directly');
        }
        this.config = config;
    }

    /**
     * Emails (any case) temporarily blocked by the manager's runtime rules
     * (hourly cap, quota floors, verify pause). Stored normalized so
     * case differences between the pool and the block set cannot leak.
     */
    setRuntimeBlockedEmails(emailSet) {
        if (emailSet instanceof Set && emailSet.size > 0) {
            this.#runtimeBlockedEmails = new Set([...emailSet].map(normalizeEmail).filter(Boolean));
            if (this.#runtimeBlockedEmails.size === 0) this.#runtimeBlockedEmails = null;
        } else {
            this.#runtimeBlockedEmails = null;
        }
    }

    /**
     * Select an account for a request
     * @param {Array} accounts - Array of account objects
     * @param {string} modelId - The model ID for the request
     * @param {Object} options - Additional options
     * @param {number} options.currentIndex - Current account index
     * @param {string} [options.sessionId] - Session ID for cache continuity
     * @param {Function} [options.onSave] - Callback to save changes
     * @returns {SelectionResult} The selected account and index
     */
    selectAccount(accounts, modelId, options = {}) {
        throw new Error('selectAccount must be implemented by subclass');
    }

    /** Called after a successful request. Default: no-op. */
    onSuccess(account, modelId) {}

    /** Called when a request is rate-limited. Default: no-op. */
    onRateLimit(account, modelId) {}

    /** Called when a request fails (non-rate-limit error). Default: no-op. */
    onFailure(account, modelId) {}

    /**
     * Check if an account is usable for a specific model: enabled, not
     * invalid, not runtime-blocked, not cooling down, and not rate-limited
     * for exactly this model.
     */
    isAccountUsable(account, modelId) {
        if (!account || account.isInvalid) return false;
        if (account.enabled === false) return false;

        if (this.#runtimeBlockedEmails && this.#runtimeBlockedEmails.has(normalizeEmail(account.email))) {
            return false;
        }

        if (isAccountCoolingDown(account)) return false;

        if (modelId && account.modelRateLimits && account.modelRateLimits[modelId]) {
            const limit = account.modelRateLimits[modelId];
            if (limit.isRateLimited && Number(limit.resetTime) > Date.now()) {
                return false;
            }
        }

        return true;
    }

    /** All usable accounts for a model, with their original indices. */
    getUsableAccounts(accounts, modelId) {
        return accounts
            .map((account, index) => ({ account, index }))
            .filter(({ account }) => this.isAccountUsable(account, modelId));
    }
}

export default BaseStrategy;
