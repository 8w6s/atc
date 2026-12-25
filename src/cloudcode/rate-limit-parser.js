/**
 * Rate Limit Parser for Cloud Code
 *
 * Parses reset times from HTTP headers and error messages.
 * Supports various formats: Retry-After, x-ratelimit-reset,
 * quotaResetDelay, quotaResetTimeStamp, and duration strings.
 */

import { formatDuration } from '../utils/helpers.js';
import { logger } from '../utils/logger.js';

// Hard ceiling for any parsed reset delay. A malformed/hostile value
// (e.g. a timestamp misread as a duration) must not lock an account
// out for months or years; real quota resets are at most daily/weekly.
export const MAX_RESET_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

const UNIT_MS = { ms: 1, s: 1000, m: 60 * 1000, h: 60 * 60 * 1000, d: 24 * 60 * 60 * 1000 };

// One duration token: "754ms", "1.5s", "1.5m", "1h23m", "1h23m45.5s", "2d".
// Anchored so trailing letters (e.g. "30sec" handled elsewhere, "30sx")
// do not partially match.
const DURATION_TOKEN = String.raw`\d+(?:\.\d+)?(?:ms|s|m|h|d)(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))*`;

/**
 * Parse a duration token like "1h23m45s" / "1.5m" / "754.4ms" to ms.
 * Returns null unless the whole token is a valid duration.
 */
function parseDurationToken(token) {
    if (!token || !new RegExp(`^${DURATION_TOKEN}$`, 'i').test(token)) return null;
    let total = 0;
    for (const match of token.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi)) {
        total += parseFloat(match[1]) * UNIT_MS[match[2].toLowerCase()];
    }
    return Number.isFinite(total) ? Math.ceil(total) : null;
}

/**
 * Milliseconds from now until an epoch timestamp given in seconds or
 * milliseconds. Magnitude decides the unit: >= 1e11 can only be ms
 * (as seconds it would be year 5138+), >= 1e9 is seconds (2001+),
 * anything smaller is not an epoch timestamp at all.
 * Returns null for non-timestamps and for timestamps far in the past
 * (almost certainly a misparse, not "reset already happened").
 */
function msUntilEpoch(value) {
    if (!Number.isFinite(value) || value <= 0) return null;
    let epochMs;
    if (value >= 1e11) {
        epochMs = value;
    } else if (value >= 1e9) {
        epochMs = value * 1000;
    } else {
        return null;
    }
    const delta = epochMs - Date.now();
    if (delta < -60 * 1000) return null;
    return delta;
}

/**
 * Milliseconds from now until an ISO timestamp, with the same
 * far-past guard as msUntilEpoch. Null when unparseable/stale.
 */
function msUntilIso(isoText) {
    const resetTime = new Date(isoText).getTime();
    if (Number.isNaN(resetTime)) return null;
    const delta = resetTime - Date.now();
    if (delta < -24 * 60 * 60 * 1000) return null;
    return delta;
}

const ISO_TIMESTAMP = String.raw`\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?`;

/**
 * Parse reset time from HTTP response or error
 * Checks headers first, then error message body
 * Returns milliseconds (clamped to MAX_RESET_MS) or null if not found
 *
 * @param {Response|Error} responseOrError - HTTP Response object or Error
 * @param {string} errorText - Optional error body text
 */
export function parseResetTime(responseOrError, errorText = '') {
    let resetMs = null;

    // If it's a Response object, check headers first
    if (responseOrError && typeof responseOrError.headers?.get === 'function') {
        const headers = responseOrError.headers;

        // Standard Retry-After header (delay-seconds or HTTP date).
        // Strict numeric check: parseInt would read "30s" or a date's
        // leading digits as a bogus delay.
        const retryAfter = headers.get('retry-after');
        if (retryAfter) {
            const trimmed = String(retryAfter).trim();
            if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
                resetMs = Math.ceil(parseFloat(trimmed) * 1000);
                logger.debug(`[CloudCode] Retry-After header: ${trimmed}s`);
            } else {
                const date = new Date(trimmed);
                if (!Number.isNaN(date.getTime())) {
                    const delta = date.getTime() - Date.now();
                    if (delta > 0) {
                        resetMs = delta;
                        logger.debug(`[CloudCode] Retry-After date: ${trimmed}`);
                    }
                }
            }
        }

        // x-ratelimit-reset (epoch seconds or milliseconds; some APIs
        // send a plain duration in seconds instead)
        if (resetMs === null) {
            const ratelimitReset = headers.get('x-ratelimit-reset');
            if (ratelimitReset) {
                const value = Number(String(ratelimitReset).trim());
                if (Number.isFinite(value) && value > 0) {
                    resetMs = msUntilEpoch(value);
                    if (resetMs === null && value < 1e9) {
                        // Too small to be an epoch: treat as seconds-until-reset.
                        resetMs = Math.ceil(value * 1000);
                    }
                    if (resetMs !== null) {
                        logger.debug(`[CloudCode] x-ratelimit-reset: ${ratelimitReset} -> ${resetMs}ms`);
                    }
                }
            }
        }

        // x-ratelimit-reset-after (seconds, may be fractional)
        if (resetMs === null) {
            const resetAfter = headers.get('x-ratelimit-reset-after');
            if (resetAfter) {
                const seconds = Number(String(resetAfter).trim());
                if (Number.isFinite(seconds) && seconds > 0) {
                    resetMs = Math.ceil(seconds * 1000);
                    logger.debug(`[CloudCode] x-ratelimit-reset-after: ${seconds}s`);
                }
            }
        }
    }

    // If no header found, try parsing from error message/body
    if (resetMs === null) {
        const msg = String((responseOrError instanceof Error ? responseOrError.message : errorText) || '');

        // "quotaResetDelay": "754.431528ms" / "1.5s" / "1h23m"
        // Google's preferred format for rate limit reset delay.
        const quotaDelayMatch = msg.match(new RegExp(String.raw`quotaResetDelay["']?\s*[:=]\s*"?(${DURATION_TOKEN})(?![\w.])`, 'i'));
        if (quotaDelayMatch) {
            resetMs = parseDurationToken(quotaDelayMatch[1]);
            if (resetMs !== null) {
                logger.debug(`[CloudCode] Parsed quotaResetDelay from body: ${resetMs}ms`);
            }
        }

        // "quotaResetTimeStamp": "2025-12-31T07:00:47Z" (offsets allowed)
        if (resetMs === null) {
            const quotaTimestampMatch = msg.match(new RegExp(String.raw`quotaResetTimeStamp["']?\s*[:=]\s*"?(${ISO_TIMESTAMP})`, 'i'));
            if (quotaTimestampMatch) {
                resetMs = msUntilIso(quotaTimestampMatch[1]);
                if (resetMs !== null) {
                    logger.debug(`[CloudCode] Parsed quotaResetTimeStamp: ${quotaTimestampMatch[1]} (Delta: ${resetMs}ms)`);
                }
            }
        }

        // "retryDelay": "1.5s" / "1h23m" (Google rpc RetryInfo), or
        // "retry-after-ms": 1500 / "1500ms"
        if (resetMs === null) {
            const retryDelayMatch = msg.match(new RegExp(String.raw`retryDelay["']?\s*[:=]\s*"?(${DURATION_TOKEN})(?![\w.])`, 'i'));
            if (retryDelayMatch) {
                resetMs = parseDurationToken(retryDelayMatch[1]);
                if (resetMs !== null) {
                    logger.debug(`[CloudCode] Parsed retryDelay from body: ${resetMs}ms`);
                }
            }
        }
        if (resetMs === null) {
            // "retry-after-ms": 1500 (plain number = ms) or "1.5s" (duration)
            const msMatch = msg.match(new RegExp(
                String.raw`retry[-_]?after[-_]?ms["']?\s*[:=]\s*"?(${DURATION_TOKEN}|\d+(?:\.\d+)?)(?![\w.])`,
                'i'
            ));
            if (msMatch) {
                resetMs = /[a-z]$/i.test(msMatch[1])
                    ? parseDurationToken(msMatch[1])
                    : Math.ceil(parseFloat(msMatch[1]));
                if (resetMs !== null) {
                    logger.debug(`[CloudCode] Parsed retry-after-ms from body: ${resetMs}ms`);
                }
            }
        }

        // Keyword-anchored durations: "retry after 1h23m", "try again in
        // 1.5m", "quota resets in 45s", "wait 60 seconds", "reset in 2 hours".
        // The keyword anchor is what keeps unrelated text such as
        // "timeout 30s" or "took 1.5s" from being read as a reset delay.
        // Only connector words may sit between the keyword and the
        // duration, so "rate limit exceeded, timeout 30s" does not match.
        const KEYWORD_FILLER = String.raw`(?:\s*(?:after|in|for|within|is|at|time|delay|period|:|=|-))*\s*`;
        const KEYWORDS = String.raw`retry|try again|wait|resets?|quota|rate[- ]?limit|cooldown|available|backoff`;
        if (resetMs === null) {
            const keywordMatch = msg.match(new RegExp(
                String.raw`(?:${KEYWORDS})${KEYWORD_FILLER}(${DURATION_TOKEN})(?![\w.])`,
                'i'
            ));
            if (keywordMatch) {
                resetMs = parseDurationToken(keywordMatch[1]);
                if (resetMs !== null) {
                    logger.debug(`[CloudCode] Parsed keyword duration from body: ${formatDuration(resetMs)}`);
                }
            }
        }
        if (resetMs === null) {
            const longUnitMatch = msg.match(new RegExp(
                String.raw`(?:${KEYWORDS})${KEYWORD_FILLER}(\d+(?:\.\d+)?)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?|days?)\b`,
                'i'
            ));
            if (longUnitMatch) {
                const unit = longUnitMatch[2].toLowerCase();
                const unitMs = unit.startsWith('day') ? UNIT_MS.d
                    : (unit.startsWith('hour') || unit.startsWith('hr')) ? UNIT_MS.h
                    : (unit.startsWith('min')) ? UNIT_MS.m
                    : UNIT_MS.s;
                resetMs = Math.ceil(parseFloat(longUnitMatch[1]) * unitMs);
                logger.debug(`[CloudCode] Parsed long-unit duration from body: ${resetMs}ms`);
            }
        }

        // Bare compound durations ("1h23m", "23m45s") are specific enough
        // to accept without a keyword, unless the surrounding text says
        // they measure something else ("timeout 1h23m", "elapsed 1h23m").
        if (resetMs === null) {
            const compoundRe = /(?<![\w.])(\d+(?:\.\d+)?(?:ms|s|m|h|d)(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+)(?![\w.])/gi;
            for (const compoundMatch of msg.matchAll(compoundRe)) {
                const before = msg.slice(Math.max(0, compoundMatch.index - 24), compoundMatch.index);
                if (/(?:timeout|deadline|elapsed|took|duration)\s+(?:of\s+)?$/i.test(before)) {
                    continue;
                }
                resetMs = parseDurationToken(compoundMatch[1]);
                if (resetMs !== null) {
                    logger.debug(`[CloudCode] Parsed compound duration from body: ${formatDuration(resetMs)}`);
                    break;
                }
            }
        }

        // ISO reset timestamp: "reset: 2025-12-31T07:00:47Z"
        if (resetMs === null) {
            const isoMatch = msg.match(new RegExp(String.raw`reset["']?\s*[:=]?\s*"?(${ISO_TIMESTAMP})`, 'i'));
            if (isoMatch) {
                resetMs = msUntilIso(isoMatch[1]);
                if (resetMs !== null && resetMs > 0) {
                    logger.debug(`[CloudCode] Parsed ISO reset time: ${isoMatch[1]}`);
                } else if (resetMs !== null && resetMs <= 0) {
                    resetMs = null;
                }
            }
        }

        // Epoch reset timestamp in body: "reset: 1767225600" (s) or
        // "resetAt": 1767225600000 (ms) - unit by magnitude.
        if (resetMs === null) {
            const epochMatch = msg.match(/(?:reset|retry)[a-z]*["']?\s*[:=]\s*"?(\d{10,13})(?![\w.])/i);
            if (epochMatch) {
                resetMs = msUntilEpoch(Number(epochMatch[1]));
                if (resetMs !== null) {
                    logger.debug(`[CloudCode] Parsed epoch reset from body: ${resetMs}ms`);
                }
            }
        }
    }

    // SANITY CHECKS
    if (resetMs !== null) {
        if (!Number.isFinite(resetMs)) {
            return null;
        }
        if (resetMs > MAX_RESET_MS) {
            logger.warn(`[CloudCode] Reset time ${resetMs}ms exceeds ${MAX_RESET_MS}ms cap, clamping`);
            resetMs = MAX_RESET_MS;
        } else if (resetMs <= 0) {
            // Reset moment already passed: retry almost immediately.
            logger.debug(`[CloudCode] Reset time invalid (${resetMs}ms), using 500ms default`);
            resetMs = 500;
        } else if (resetMs < 500) {
            // Very short reset - add 200ms buffer for network latency
            logger.debug(`[CloudCode] Short reset time (${resetMs}ms), adding 200ms buffer`);
            resetMs = resetMs + 200;
        }
        // Note: No longer enforcing 2s minimum - this was causing cascading failures
        // when all accounts had short rate limits simultaneously
    }

    return resetMs;
}

/**
 * Parse the rate limit reason from error text
 * Used for smart backoff by error type (matches opencode-antigravity-auth)
 *
 * @param {string} errorText - Error message/body text
 * @param {number} [status] - HTTP status code (optional, for status-based classification)
 * @returns {'RATE_LIMIT_EXCEEDED' | 'QUOTA_EXHAUSTED' | 'MODEL_CAPACITY_EXHAUSTED' | 'SERVER_ERROR' | 'UNKNOWN'} Error reason
 */
export function parseRateLimitReason(errorText, status) {
    // Status code checks FIRST (matches opencode-antigravity-auth Rust parity)
    // 529 = Site Overloaded, 503 = Service Unavailable → Capacity issues
    if (status === 529 || status === 503) return 'MODEL_CAPACITY_EXHAUSTED';
    // 500 = Internal Server Error → Treat as Server Error (soft wait)
    if (status === 500) return 'SERVER_ERROR';

    const lower = String(errorText || '').toLowerCase();

    // Check for quota exhaustion (daily/hourly limits)
    if (lower.includes('quota_exhausted') ||
        lower.includes('quotaresetdelay') ||
        lower.includes('quotaresettimestamp') ||
        lower.includes('resource_exhausted') ||
        lower.includes('daily limit') ||
        lower.includes('quota exceeded')) {
        return 'QUOTA_EXHAUSTED';
    }

    // Check for model capacity issues (temporary, retry quickly)
    if (lower.includes('model_capacity_exhausted') ||
        lower.includes('capacity_exhausted') ||
        lower.includes('model is currently overloaded') ||
        lower.includes('service temporarily unavailable')) {
        return 'MODEL_CAPACITY_EXHAUSTED';
    }

    // Check for rate limiting (per-minute limits)
    if (lower.includes('rate_limit_exceeded') ||
        lower.includes('rate limit') ||
        lower.includes('too many requests') ||
        lower.includes('throttl')) {
        return 'RATE_LIMIT_EXCEEDED';
    }

    // Check for server errors. Word-boundary status codes so e.g.
    // "15030 tokens" or "error 5030" do not classify as a 503.
    if (lower.includes('internal server error') ||
        lower.includes('server error') ||
        /\b50[234]\b/.test(lower)) {
        return 'SERVER_ERROR';
    }

    return 'UNKNOWN';
}
