/**
 * Token Bucket Tracker
 *
 * Client-side rate limiting using the token bucket algorithm.
 * Each account has a bucket of tokens that regenerate over time.
 * Requests consume tokens; accounts without tokens are deprioritized.
 *
 * Config edges are validated: an explicit 0 is honored (maxTokens=0 means
 * no tokens ever; tokensPerMinute=0 means no regeneration), negatives
 * clamp to 0, and NaN/Infinity/non-numbers fall back to defaults so token
 * counts and scores can never become NaN/Infinity.
 */

import { normalizeEmail } from '../../rate-limits.js';

const DEFAULT_CONFIG = {
    maxTokens: 50,
    tokensPerMinute: 6,
    initialTokens: 50
};

function sanitizeNonNegative(value, fallback) {
    if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
    return Math.max(0, value);
}

export class TokenBucketTracker {
    #buckets = new Map(); // normalized email -> { tokens, lastUpdated }
    #config;

    constructor(config = {}) {
        const maxTokens = sanitizeNonNegative(config?.maxTokens, DEFAULT_CONFIG.maxTokens);
        this.#config = {
            maxTokens,
            tokensPerMinute: sanitizeNonNegative(config?.tokensPerMinute, DEFAULT_CONFIG.tokensPerMinute),
            initialTokens: Math.min(
                maxTokens,
                sanitizeNonNegative(config?.initialTokens, DEFAULT_CONFIG.initialTokens)
            )
        };
    }

    /** Current token count for an account (regeneration applied). */
    getTokens(email) {
        const bucket = this.#buckets.get(normalizeEmail(email));
        if (!bucket) return this.#config.initialTokens;

        const minutesElapsed = Math.max(0, (Date.now() - bucket.lastUpdated) / (1000 * 60));
        const regenerated = minutesElapsed * this.#config.tokensPerMinute;
        return Math.min(this.#config.maxTokens, Math.max(0, bucket.tokens + regenerated));
    }

    /** True if the account has at least 1 token. */
    hasTokens(email) {
        return this.getTokens(email) >= 1;
    }

    /**
     * Consume tokens from an account's bucket.
     * @returns {boolean} True if consumed, false if not enough available
     */
    consume(email, amount = 1) {
        const cost = sanitizeNonNegative(amount, 1);
        if (cost === 0) return true;
        const currentTokens = this.getTokens(email);
        if (currentTokens < cost) return false;
        this.#buckets.set(normalizeEmail(email), {
            tokens: currentTokens - cost,
            lastUpdated: Date.now()
        });
        return true;
    }

    /**
     * Refund tokens to an account's bucket (capped at maxTokens). Callers
     * must only refund tokens a selection actually consumed; refunding a
     * bucket that never consumed would mint free tokens up to the cap.
     */
    refund(email, amount = 1) {
        const credit = sanitizeNonNegative(amount, 1);
        if (credit === 0) return;
        const currentTokens = this.getTokens(email);
        this.#buckets.set(normalizeEmail(email), {
            tokens: Math.min(this.#config.maxTokens, currentTokens + credit),
            lastUpdated: Date.now()
        });
    }

    getMaxTokens() {
        return this.#config.maxTokens;
    }

    reset(email) {
        this.#buckets.set(normalizeEmail(email), {
            tokens: this.#config.initialTokens,
            lastUpdated: Date.now()
        });
    }

    clear() {
        this.#buckets.clear();
    }

    /**
     * Milliseconds until the next token is available; 0 if available now,
     * Infinity when tokensPerMinute is 0 (the bucket never refills —
     * callers converting this to a sleep must treat Infinity as "do not
     * wait", not as a duration).
     */
    getTimeUntilNextToken(email) {
        const currentTokens = this.getTokens(email);
        if (currentTokens >= 1) return 0;
        if (this.#config.tokensPerMinute <= 0 || this.#config.maxTokens < 1) return Infinity;
        const tokensNeeded = 1 - currentTokens;
        const minutesNeeded = tokensNeeded / this.#config.tokensPerMinute;
        return Math.ceil(minutesNeeded * 60 * 1000);
    }

    /** Minimum wait until any listed account has a token (may be Infinity). */
    getMinTimeUntilToken(emails) {
        if (!emails || emails.length === 0) return 0;
        let minWait = Infinity;
        for (const email of emails) {
            const wait = this.getTimeUntilNextToken(email);
            if (wait === 0) return 0;
            minWait = Math.min(minWait, wait);
        }
        return minWait;
    }
}

export default TokenBucketTracker;
