/**
 * Quota Tracker
 *
 * Tracks per-account quota levels to prioritize accounts with available quota.
 * Uses quota data from account.quota.models[modelId].remainingFraction for
 * exactly the requested model — another model's quota never substitutes.
 * Accounts at/below the critical threshold are excluded from selection,
 * unless the threshold is 0, which disables the critical check entirely.
 */

import { getModelQuotaFraction } from '../quota-utils.js';

const DEFAULT_CONFIG = {
    lowThreshold: 0.10,
    criticalThreshold: 0.05,
    staleMs: 300000,
    unknownScore: 50
};

function sanitizeThreshold(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.min(1, Math.max(0, value));
}

export class QuotaTracker {
    #config;

    constructor(config = {}) {
        this.#config = {
            lowThreshold: sanitizeThreshold(config?.lowThreshold, DEFAULT_CONFIG.lowThreshold),
            criticalThreshold: sanitizeThreshold(config?.criticalThreshold, DEFAULT_CONFIG.criticalThreshold),
            staleMs: (typeof config?.staleMs === 'number' && Number.isFinite(config.staleMs) && config.staleMs >= 0)
                ? config.staleMs
                : DEFAULT_CONFIG.staleMs,
            unknownScore: (typeof config?.unknownScore === 'number' && Number.isFinite(config.unknownScore))
                ? Math.min(100, Math.max(0, config.unknownScore))
                : DEFAULT_CONFIG.unknownScore
        };
    }

    /**
     * Remaining fraction (0-1) for exactly `modelId`, or null if unknown.
     */
    getQuotaFraction(account, modelId) {
        const fraction = getModelQuotaFraction(account, modelId);
        return fraction === null ? null : Math.min(1, Math.max(0, fraction));
    }

    isQuotaFresh(account) {
        const lastChecked = account?.quota?.lastChecked;
        if (typeof lastChecked !== 'number' || !Number.isFinite(lastChecked)) return false;
        return (Date.now() - lastChecked) < this.#config.staleMs;
    }

    /**
     * True when quota for `modelId` is known, fresh, and at/below the
     * effective threshold. Threshold resolution: a finite
     * `thresholdOverride` (per-model / per-account / global, resolved by
     * the caller) wins over the tracker default; a threshold of 0 (or
     * negative, clamped to 0) DISABLES the check at every level, including
     * a tracker criticalThreshold of 0. Unknown or stale quota is never
     * critical.
     */
    isQuotaCritical(account, modelId, thresholdOverride) {
        const threshold = (typeof thresholdOverride === 'number' && Number.isFinite(thresholdOverride))
            ? Math.min(1, Math.max(0, thresholdOverride))
            : this.#config.criticalThreshold;
        if (threshold <= 0) return false;

        const fraction = this.getQuotaFraction(account, modelId);
        if (fraction === null) return false;
        if (!this.isQuotaFresh(account)) return false;
        return fraction <= threshold;
    }

    isQuotaLow(account, modelId) {
        const fraction = this.getQuotaFraction(account, modelId);
        if (fraction === null) return false;
        return fraction <= this.#config.lowThreshold && fraction > this.#config.criticalThreshold;
    }

    /** Score 0-100 for an account's quota on `modelId`; always finite. */
    getScore(account, modelId) {
        const fraction = this.getQuotaFraction(account, modelId);
        if (fraction === null) return this.#config.unknownScore;
        let score = fraction * 100;
        if (!this.isQuotaFresh(account)) score *= 0.9;
        return Math.min(100, Math.max(0, score));
    }

    getCriticalThreshold() {
        return this.#config.criticalThreshold;
    }

    getLowThreshold() {
        return this.#config.lowThreshold;
    }
}

export default QuotaTracker;
