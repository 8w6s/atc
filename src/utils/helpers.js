import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';
import { config } from '../config.js';
import { shouldUseUpstreamTransport, upstreamFetch } from './upstream-transport.js';

/**
 * Shared Utility Functions
 *
 * General-purpose helper functions used across multiple modules.
 */

/**
 * Get the package version from package.json
 * @param {string} [defaultVersion='1.0.0'] - Default version if package.json cannot be read
 * @returns {string} The package version
 */
export function getPackageVersion(defaultVersion = '1.0.0') {
    try {
        const __filename = fileURLToPath(import.meta.url);
        const __dirname = path.dirname(__filename);
        const packageJsonPath = path.join(__dirname, '../../package.json');
        const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'));
        return packageJson.version || defaultVersion;
    } catch {
        return defaultVersion;
    }
}

/**
 * Format duration in milliseconds to human-readable string
 * @param {number} ms - Duration in milliseconds
 * @returns {string} Human-readable duration (e.g., "1h23m45s")
 */
export function formatDuration(ms) {
    const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    const seconds = Math.floor(safeMs / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    const secs = seconds % 60;

    if (hours > 0) {
        return `${hours}h${minutes}m${secs}s`;
    } else if (minutes > 0) {
        return `${minutes}m${secs}s`;
    }
    return `${secs}s`;
}


/**
 * Sleep for specified milliseconds
 * @param {number} ms - Duration to sleep in milliseconds
 * @returns {Promise<void>} Resolves after the specified duration
 */
export function sleep(ms) {
    const safeMs = Number.isFinite(ms) ? Math.max(0, ms) : 0;
    return new Promise(resolve => setTimeout(resolve, safeMs));
}

const NETWORK_ERROR_CODES = new Set([
    'ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED',
    'ETIMEDOUT', 'EPIPE', 'EHOSTUNREACH', 'ENETUNREACH', 'ENETDOWN',
    'EHOSTDOWN', 'EADDRNOTAVAIL', 'EPROTO', 'ERR_SOCKET_CLOSED',
    'ERR_STREAM_PREMATURE_CLOSE', 'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
    'UND_ERR_ABORTED', 'UND_ERR_DESTROYED', 'UND_ERR_CLOSED'
]);

const NETWORK_ERROR_PATTERNS = [
    'fetch failed', 'network error', 'econnreset', 'econnrefused',
    'enotfound', 'eai_again', 'etimedout', 'epipe', 'socket hang up',
    'getaddrinfo', 'proxy connect', 'connection refused',
    'connection reset', 'connection timed out', 'network is unreachable',
    'socket timeout', 'upstream socket timeout'
];

/**
 * Check if an error is a network error (transient).
 * Matches on error.code first (DNS/connect failures carry codes like
 * ENOTFOUND/ECONNREFUSED that never appear in the message), walks the
 * `cause` chain and AggregateError members, and is null-safe.
 * @param {*} error - The error to check
 * @returns {boolean} True if it is a network error
 */
export function isNetworkError(error, _seen = new Set()) {
    if (!error || typeof error !== 'object' || _seen.has(error)) return false;
    _seen.add(error);

    const code = typeof error.code === 'string' ? error.code.toUpperCase() : '';
    if (code && (NETWORK_ERROR_CODES.has(code) || code.startsWith('UND_ERR_'))) {
        return true;
    }

    const msg = typeof error.message === 'string' ? error.message.toLowerCase() : '';
    if (msg && NETWORK_ERROR_PATTERNS.some((pattern) => msg.includes(pattern))) {
        return true;
    }
    // Bare "timeout" only counts when it is not an HTTP status error:
    // a 408/504 from upstream is handled by status, not as a socket failure.
    if (msg.includes('timeout') && !/\bhttp\s*[45]\d\d\b/.test(msg)) {
        return true;
    }

    if (Array.isArray(error.errors) && error.errors.some((e) => isNetworkError(e, _seen))) {
        return true;
    }
    if (error.cause && error.cause !== error) {
        return isNetworkError(error.cause, _seen);
    }
    return false;
}

/**
 * Throttled fetch that applies a configurable delay before each request
 * Only applies delay when requestThrottlingEnabled is true
 * @param {string|URL} url - The URL to fetch
 * @param {RequestInit} [options] - Fetch options
 * @returns {Promise<Response>} Fetch response
 */
export async function throttledFetch(url, options = {}) {
    if (config.requestThrottlingEnabled) {
        const baseDelayMs = config.requestDelayMs || 200;
        if (baseDelayMs > 0) {
            const jitteredMs = Math.round(baseDelayMs * (0.75 + Math.random() * 0.5));
            await sleep(jitteredMs);
        }
    }
    if (shouldUseUpstreamTransport(url, options)) {
        return upstreamFetch(url, options);
    }
    return fetch(url, options);
}

/**
 * Generate random jitter for backoff timing (Thundering Herd Prevention)
 * Prevents all clients from retrying at the exact same moment after errors.
 * @param {number} maxJitterMs - Maximum jitter range (result will be ±maxJitterMs/2)
 * @returns {number} Random jitter value between -maxJitterMs/2 and +maxJitterMs/2
 */
export function generateJitter(maxJitterMs) {
    const safeMax = Number.isFinite(maxJitterMs) ? Math.max(0, maxJitterMs) : 0;
    return Math.random() * safeMax - (safeMax / 2);
}
