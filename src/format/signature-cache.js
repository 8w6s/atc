/**
 * Signature Cache
 * In-memory cache for Gemini thoughtSignatures
 *
 * Gemini models require thoughtSignature on tool calls, but Claude Code
 * strips non-standard fields. This cache stores signatures by tool_use_id
 * so they can be restored in subsequent requests.
 *
 * Also caches thinking block signatures with model family for cross-model
 * compatibility checking.
 *
 * Bounds: each cache is capped (oldest entries evicted first) and expired
 * entries are swept proactively — on every set and by an unref'd timer —
 * so a long-running daemon does not leak memory on entries that are never
 * looked up again.
 *
 * Scoping: callers may pass an optional scope (session id / account id)
 * as the last argument so identical tool_use_ids from different
 * sessions/accounts cannot restore each other's signatures. Existing
 * callers that pass no scope keep the previous unscoped behaviour.
 */

import { GEMINI_SIGNATURE_CACHE_TTL_MS, MIN_SIGNATURE_LENGTH } from '../constants.js';

export const SIGNATURE_CACHE_MAX_ENTRIES = 1000;

const signatureCache = new Map();
const thinkingSignatureCache = new Map();

function scopedKey(key, scope) {
    return scope === null || scope === undefined || scope === ''
        ? String(key)
        : `${scope}\u0000${key}`;
}

/**
 * Remove expired entries from a cache and enforce the size cap
 * (Map iteration order is insertion order, so oldest evicts first).
 */
function pruneCache(cache, now = Date.now()) {
    for (const [key, entry] of cache) {
        if (now - entry.timestamp > GEMINI_SIGNATURE_CACHE_TTL_MS) {
            cache.delete(key);
        }
    }
    while (cache.size > SIGNATURE_CACHE_MAX_ENTRIES) {
        const oldest = cache.keys().next().value;
        cache.delete(oldest);
    }
}

/**
 * Sweep expired entries from both caches. Exported for tests/maintenance.
 * @param {number} [now] - Timestamp to compare against (defaults to now)
 */
export function sweepExpiredSignatures(now = Date.now()) {
    pruneCache(signatureCache, now);
    pruneCache(thinkingSignatureCache, now);
}

// Proactive TTL cleanup; unref so it never keeps the process alive.
const sweepTimer = setInterval(() => sweepExpiredSignatures(), 10 * 60 * 1000);
if (typeof sweepTimer.unref === 'function') sweepTimer.unref();

function setBounded(cache, key, entry) {
    // Delete first so re-setting an existing key refreshes its eviction order.
    cache.delete(key);
    cache.set(key, entry);
    pruneCache(cache, entry.timestamp);
}

/**
 * Store a signature for a tool_use_id
 * @param {string} toolUseId - The tool use ID
 * @param {string} signature - The thoughtSignature to cache
 * @param {string} [scope] - Optional session/account scope
 */
export function cacheSignature(toolUseId, signature, scope) {
    if (!toolUseId || !signature) return;
    setBounded(signatureCache, scopedKey(toolUseId, scope), {
        signature,
        timestamp: Date.now()
    });
}

/**
 * Get a cached signature for a tool_use_id
 * @param {string} toolUseId - The tool use ID
 * @param {string} [scope] - Optional session/account scope; when given,
 *   only entries stored under the same scope are returned
 * @returns {string|null} The cached signature or null if not found/expired
 */
export function getCachedSignature(toolUseId, scope) {
    if (!toolUseId) return null;
    const key = scopedKey(toolUseId, scope);
    const entry = signatureCache.get(key);
    if (!entry) return null;

    if (Date.now() - entry.timestamp > GEMINI_SIGNATURE_CACHE_TTL_MS) {
        signatureCache.delete(key);
        return null;
    }

    return entry.signature;
}

/**
 * Cache a thinking block signature with its model family
 * @param {string} signature - The thinking signature to cache
 * @param {string} modelFamily - The model family ('claude' or 'gemini')
 * @param {string} [scope] - Optional session/account scope
 */
export function cacheThinkingSignature(signature, modelFamily, scope) {
    if (!signature || signature.length < MIN_SIGNATURE_LENGTH) return;
    setBounded(thinkingSignatureCache, scopedKey(signature, scope), {
        modelFamily,
        timestamp: Date.now()
    });
}

/**
 * Get the cached model family for a thinking signature
 * @param {string} signature - The signature to look up
 * @param {string} [scope] - Optional session/account scope. Falls back to
 *   the unscoped entry: a signature string is itself unique, and the
 *   family tag is not sensitive, so legacy unscoped writes stay visible.
 * @returns {string|null} 'claude', 'gemini', or null if not found/expired
 */
export function getCachedSignatureFamily(signature, scope) {
    if (!signature) return null;
    const keys = scope ? [scopedKey(signature, scope), String(signature)] : [String(signature)];
    for (const key of keys) {
        const entry = thinkingSignatureCache.get(key);
        if (!entry) continue;
        if (Date.now() - entry.timestamp > GEMINI_SIGNATURE_CACHE_TTL_MS) {
            thinkingSignatureCache.delete(key);
            continue;
        }
        return entry.modelFamily;
    }
    return null;
}

/**
 * Clear all entries from the thinking signature cache.
 * Used for testing cold cache scenarios.
 */
export function clearThinkingSignatureCache() {
    thinkingSignatureCache.clear();
}

/** Clear the tool signature cache (tests/maintenance). */
export function clearSignatureCache() {
    signatureCache.clear();
}

/** Current cache sizes (tests/observability). */
export function getSignatureCacheStats() {
    return {
        signatures: signatureCache.size,
        thinkingSignatures: thinkingSignatureCache.size,
        maxEntries: SIGNATURE_CACHE_MAX_ENTRIES
    };
}
