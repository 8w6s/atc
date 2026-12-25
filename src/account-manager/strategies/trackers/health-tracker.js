/**
 * Health Tracker
 *
 * Tracks per-account health scores to prioritize healthy accounts.
 * Scores increase on success and decrease on failures/rate limits.
 * Passive recovery over time helps accounts recover from temporary issues.
 *
 * Config is validated so scores are always finite and within
 * [0, maxScore]: NaN/Infinity/non-number fields fall back to defaults,
 * maxScore must be positive, and initial/minUsable clamp into range.
 */

import { normalizeEmail } from '../../rate-limits.js';

const DEFAULT_CONFIG = {
    initial: 70,
    successReward: 1,
    rateLimitPenalty: -10,
    failurePenalty: -20,
    recoveryPerHour: 10,
    minUsable: 50,
    maxScore: 100
};

function finiteOr(value, fallback) {
    return (typeof value === 'number' && Number.isFinite(value)) ? value : fallback;
}

export class HealthTracker {
    #scores = new Map(); // normalized email -> { score, lastUpdated, consecutiveFailures }
    #config;

    constructor(config = {}) {
        const maxScoreRaw = finiteOr(config?.maxScore, DEFAULT_CONFIG.maxScore);
        const maxScore = maxScoreRaw > 0 ? maxScoreRaw : DEFAULT_CONFIG.maxScore;
        const clampScore = (v) => Math.min(maxScore, Math.max(0, v));
        this.#config = {
            maxScore,
            initial: clampScore(finiteOr(config?.initial, DEFAULT_CONFIG.initial)),
            successReward: finiteOr(config?.successReward, DEFAULT_CONFIG.successReward),
            rateLimitPenalty: finiteOr(config?.rateLimitPenalty, DEFAULT_CONFIG.rateLimitPenalty),
            failurePenalty: finiteOr(config?.failurePenalty, DEFAULT_CONFIG.failurePenalty),
            recoveryPerHour: Math.max(0, finiteOr(config?.recoveryPerHour, DEFAULT_CONFIG.recoveryPerHour)),
            minUsable: clampScore(finiteOr(config?.minUsable, DEFAULT_CONFIG.minUsable))
        };
    }

    /** Current health score (passive recovery applied), always finite. */
    getScore(email) {
        const record = this.#scores.get(normalizeEmail(email));
        if (!record) return this.#config.initial;

        const hoursElapsed = Math.max(0, (Date.now() - record.lastUpdated) / (1000 * 60 * 60));
        const recovered = record.score + hoursElapsed * this.#config.recoveryPerHour;
        return Math.min(this.#config.maxScore, Math.max(0, recovered));
    }

    recordSuccess(email) {
        const newScore = Math.min(this.#config.maxScore, Math.max(0, this.getScore(email) + this.#config.successReward));
        this.#scores.set(normalizeEmail(email), {
            score: newScore,
            lastUpdated: Date.now(),
            consecutiveFailures: 0
        });
    }

    recordRateLimit(email) {
        this.#recordPenalty(email, this.#config.rateLimitPenalty);
    }

    recordFailure(email) {
        this.#recordPenalty(email, this.#config.failurePenalty);
    }

    #recordPenalty(email, penalty) {
        const key = normalizeEmail(email);
        const record = this.#scores.get(key);
        const newScore = Math.min(this.#config.maxScore, Math.max(0, this.getScore(email) + penalty));
        this.#scores.set(key, {
            score: newScore,
            lastUpdated: Date.now(),
            consecutiveFailures: (record?.consecutiveFailures ?? 0) + 1
        });
    }

    isUsable(email) {
        return this.getScore(email) >= this.#config.minUsable;
    }

    getMinUsable() {
        return this.#config.minUsable;
    }

    getMaxScore() {
        return this.#config.maxScore;
    }

    reset(email) {
        this.#scores.set(normalizeEmail(email), {
            score: this.#config.initial,
            lastUpdated: Date.now(),
            consecutiveFailures: 0
        });
    }

    getConsecutiveFailures(email) {
        return this.#scores.get(normalizeEmail(email))?.consecutiveFailures ?? 0;
    }

    clear() {
        this.#scores.clear();
    }
}

export default HealthTracker;
