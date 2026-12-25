/**
 * Token Extractor Module
 * Extracts OAuth tokens from Antigravity's SQLite database
 *
 * The database is automatically updated by Antigravity when tokens refresh,
 * so this approach doesn't require any manual intervention.
 *
 * The HTML fallback fetch has a hard timeout, and cache writes are guarded
 * by a generation/sequence check: a slow extraction that started before a
 * forceRefresh() can never overwrite the newer token when it finally lands.
 */

import {
    TOKEN_REFRESH_INTERVAL_MS,
    ANTIGRAVITY_AUTH_PORT
} from '../constants.js';
import { getAuthStatus } from './database.js';
import { logger } from '../utils/logger.js';

export const TOKEN_EXTRACT_TIMEOUT_MS = 5000;

// Cache for the extracted token
let cachedToken = null;
let tokenExtractedAt = null;
// Bumped by forceRefresh(); extractions from older generations must not
// write the cache.
let generation = 0;
// Monotonic extraction sequence; only the latest extraction may write.
let latestExtractSeq = 0;

/**
 * Extract the chat params from Antigravity's HTML page (fallback method)
 */
async function extractChatParams(timeoutMs = TOKEN_EXTRACT_TIMEOUT_MS, fetchImpl = fetch) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
        const response = await fetchImpl(`http://127.0.0.1:${ANTIGRAVITY_AUTH_PORT}/`, {
            signal: controller.signal,
        });
        const html = await response.text();

        const match = html.match(/window\.chatParams\s*=\s*'([^']+)'/);
        if (!match) {
            throw new Error('Could not find chatParams in Antigravity page');
        }

        const base64Data = match[1];
        const jsonString = Buffer.from(base64Data, 'base64').toString('utf-8');
        return JSON.parse(jsonString);
    } catch (error) {
        if (controller.signal.aborted || error?.name === 'AbortError') {
            const timeoutError = new Error(
                `Timed out after ${timeoutMs}ms connecting to Antigravity on port ${ANTIGRAVITY_AUTH_PORT}. ` +
                'Make sure Antigravity is running.'
            );
            timeoutError.code = 'ETIMEDOUT';
            throw timeoutError;
        }
        if (error?.code === 'ECONNREFUSED' || error?.cause?.code === 'ECONNREFUSED') {
            throw new Error(
                `Cannot connect to Antigravity on port ${ANTIGRAVITY_AUTH_PORT}. ` +
                'Make sure Antigravity is running.'
            );
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Get fresh token data - tries DB first, falls back to HTML page
 */
async function getTokenData(options = {}) {
    const getAuthStatusImpl = options.getAuthStatusImpl || getAuthStatus;
    try {
        const dbData = getAuthStatusImpl();
        if (typeof dbData?.apiKey === 'string' && dbData.apiKey.length > 0) {
            logger.info('[Token] Got fresh token from SQLite database');
            return dbData;
        }
    } catch (err) {
        logger.warn('[Token] DB extraction failed, trying HTML page...');
    }

    let pageError = null;
    try {
        const pageData = await extractChatParams(
            options.timeoutMs ?? TOKEN_EXTRACT_TIMEOUT_MS,
            options.fetchImpl || fetch
        );
        if (typeof pageData?.apiKey === 'string' && pageData.apiKey.length > 0) {
            logger.warn('[Token] Got token from HTML page (may be stale)');
            return pageData;
        }
        pageError = new Error('Antigravity page did not contain an apiKey');
    } catch (err) {
        pageError = err;
        logger.warn(`[Token] HTML page extraction failed: ${err.message}`);
    }

    throw new Error(
        'Could not extract token from Antigravity. ' +
        'Make sure Antigravity is running and you are logged in.' +
        (pageError ? ` (${pageError.message})` : '')
    );
}

function needsRefresh() {
    if (!cachedToken || !tokenExtractedAt) {
        return true;
    }
    return Date.now() - tokenExtractedAt > TOKEN_REFRESH_INTERVAL_MS;
}

async function extractAndCache(gen, options) {
    const seq = ++latestExtractSeq;
    const data = await getTokenData(options);
    if (gen === generation && seq === latestExtractSeq) {
        cachedToken = data.apiKey;
        tokenExtractedAt = Date.now();
        return cachedToken;
    }
    // A forceRefresh (or a newer extraction) superseded this one while it was
    // in flight: never overwrite the newer cached token with this stale one.
    logger.debug('[Token] Discarding stale extraction result superseded by a newer refresh');
    return cachedToken ?? data.apiKey;
}

/**
 * Get the current OAuth token (with caching)
 * @param {{timeoutMs?: number, fetchImpl?: Function, getAuthStatusImpl?: Function}} [options]
 */
export async function getToken(options = {}) {
    if (needsRefresh()) {
        return extractAndCache(generation, options);
    }
    return cachedToken;
}

/**
 * Force refresh the token (useful if requests start failing).
 * Invalidates any extraction still in flight from before this call.
 * @param {{timeoutMs?: number, fetchImpl?: Function, getAuthStatusImpl?: Function}} [options]
 */
export async function forceRefresh(options = {}) {
    generation++;
    cachedToken = null;
    tokenExtractedAt = null;
    return extractAndCache(generation, options);
}

export default {
    getToken,
    forceRefresh
};
