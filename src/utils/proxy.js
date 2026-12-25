/**
 * HTTP Proxy Support
 *
 * Configures global fetch to use HTTP proxy from environment variables.
 * Supports: http_proxy, HTTP_PROXY, https_proxy, HTTPS_PROXY, NO_PROXY.
 *
 * This module should be imported at the very beginning of the application
 * entry point (src/index.js) before any fetch calls are made.
 *
 * Note: upstream-transport (Google traffic over an isolated https.Agent)
 * resolves the same env proxy via env-proxy.js, so both paths agree.
 */

import { ProxyAgent, setGlobalDispatcher } from 'undici';
import { logger } from './logger.js';
import { getEnvProxyUrl, redactProxyUrl } from './env-proxy.js';

export { getEnvProxyUrl, redactProxyUrl, shouldBypassProxy } from './env-proxy.js';

/**
 * Initialize proxy support from environment variables.
 * Call this once at application startup.
 * @returns {string|null} The proxy URL in use (unredacted), or null.
 */
export function initProxy() {
    const proxyUrl = getEnvProxyUrl({ protocol: 'https:' });
    if (!proxyUrl) {
        // Distinguish "unset" from "set but invalid" for a useful warning.
        const raw = process.env.https_proxy || process.env.HTTPS_PROXY ||
            process.env.http_proxy || process.env.HTTP_PROXY;
        if (raw && String(raw).trim()) {
            logger.warn('[Proxy] Ignoring invalid proxy URL from environment (expected http:// or https://)');
        }
        return null;
    }

    try {
        const proxyAgent = new ProxyAgent(proxyUrl);
        setGlobalDispatcher(proxyAgent);
        logger.info(`[Proxy] Using proxy: ${redactProxyUrl(proxyUrl)}`);
        return proxyUrl;
    } catch (error) {
        logger.error(`[Proxy] Failed to configure proxy: ${error.message}`);
        return null;
    }
}

// Auto-initialize on import
initProxy();
