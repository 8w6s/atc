/**
 * Outbound Proxy IP Pool Manager
 *
 * Distributes requests across a pool of HTTP/HTTPS forward proxies to prevent
 * multi-account Google Cloud Code rate limiting, IP correlation, and regional blocks.
 *
 * Supports:
 * - sticky-account: Rendezvous (highest-random-weight) hashing maps each
 *   account to a dedicated proxy IP. Removing/cooling one proxy only moves
 *   the accounts that were on that proxy — everyone else keeps their IP.
 * - round-robin: Cycles through healthy proxies sequentially
 * - random: Selects randomly among healthy proxies
 * - Automatic proxy health monitoring, cooldowns, and direct IP fallback
 * - HTTP CONNECT tunneling (over TLS for https:// proxies, so
 *   Proxy-Authorization is never sent in plaintext) with TLS upgrade
 */

import net from 'net';
import tls from 'tls';
import crypto from 'crypto';
import { config } from '../config.js';
import { logger } from './logger.js';
import { isValidProxyUrl, redactProxyUrl } from './env-proxy.js';

export { redactProxyUrl };

const MAX_CONNECT_HEADER_BYTES = 64 * 1024;

class ProxyPoolManager {
    constructor(options = {}) {
        this.overrideEnabled = options.enabled !== undefined ? options.enabled : null;
        this.overrideProxies = options.proxies || null;
        this.overrideStrategy = options.strategy || null;
        this.overrideFallbackDirect = options.fallbackDirect !== undefined ? options.fallbackDirect : null;
        this.healthState = new Map(); // proxyUrl -> { failures: 0, lastFailure: 0, cooldownUntil: 0 }
        this.roundRobinIndex = 0;
        this.COOLDOWN_MS = 60 * 1000; // 60s cooldown for failing proxies
        this.MAX_FAILURES_BEFORE_COOLDOWN = 2;
    }

    /**
     * Get parsed list of configured proxies
     * @returns {Array<{ protocol: string, host: string, port: number, auth: string|null, url: string }>}
     */
    get proxies() {
        return this.getConfiguredProxies().map(p => this.parseProxy(p)).filter(Boolean);
    }

    /**
     * Parse proxy URL into structured component object
     * @param {string} proxyUrl
     * @returns {{ protocol: string, host: string, port: number, auth: string|null, url: string }|null}
     */
    parseProxy(proxyUrl) {
        try {
            const parsed = new URL(proxyUrl);
            if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
                return null;
            }
            const port = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
            if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
            const auth = (parsed.username || parsed.password)
                ? `${decodeURIComponent(parsed.username || '')}:${decodeURIComponent(parsed.password || '')}`
                : null;
            return {
                protocol: parsed.protocol,
                host: parsed.hostname,
                port,
                auth,
                url: proxyUrl
            };
        } catch {
            return null;
        }
    }

    /**
     * Get configured proxy list from memory or config.
     * Invalid entries are dropped here so selection never hands out a
     * proxy that cannot even be parsed.
     * @returns {string[]} Array of normalized proxy URLs
     */
    getConfiguredProxies() {
        const source = Array.isArray(this.overrideProxies)
            ? this.overrideProxies
            : (Array.isArray(config?.proxyIpPool) ? config.proxyIpPool : []);
        const seen = new Set();
        const out = [];
        for (const entry of source) {
            const url = String(entry ?? '').trim();
            if (!url || seen.has(url) || !isValidProxyUrl(url) || !this.parseProxy(url)) continue;
            seen.add(url);
            out.push(url);
        }
        return out;
    }

    /**
     * Check if proxy pool feature is enabled and has active proxies
     * @returns {boolean}
     */
    isEnabled() {
        const enabled = this.overrideEnabled !== null ? this.overrideEnabled : !!config?.proxyPoolEnabled;
        return enabled && this.getConfiguredProxies().length > 0;
    }

    /**
     * Filter proxies that are currently healthy or have passed their cooldown period
     * @returns {string[]}
     */
    getHealthyProxies() {
        const all = this.getConfiguredProxies();
        if (all.length === 0) return [];

        const now = Date.now();
        const healthy = all.filter(p => {
            const state = this.healthState.get(p);
            if (!state) return true;
            if (state.cooldownUntil && state.cooldownUntil > now) {
                return false; // Still in cooldown
            }
            return true;
        });

        // If fallback to direct is allowed and all proxies are in cooldown,
        // respect cooldown and return empty so direct IP is used
        const allowFallback = this.overrideFallbackDirect !== null
            ? this.overrideFallbackDirect
            : (config?.proxyFallbackDirect !== false);

        if (healthy.length === 0 && all.length > 0 && !allowFallback) {
            let oldestProxy = all[0];
            let oldestTime = Infinity;
            for (const p of all) {
                const s = this.healthState.get(p);
                const t = s?.lastFailure || 0;
                if (t < oldestTime) {
                    oldestTime = t;
                    oldestProxy = p;
                }
            }
            return [oldestProxy];
        }

        return healthy;
    }

    /**
     * Select a proxy for a given account key and strategy
     * Supports both selectProxy('acc@example.com', 'round-robin') and selectProxy({ accountKey, strategy })
     *
     * @param {string|Object} accountOrOptions - Unique identifier or options object
     * @param {string} [strategyOverride] - 'sticky-account' | 'round-robin' | 'random'
     * @returns {string|null} Selected proxy URL or null if pool disabled
     */
    selectProxy(accountOrOptions = '', strategyOverride = null) {
        if (!this.isEnabled()) return null;

        let accountKey = '';
        let strategy = strategyOverride || this.overrideStrategy || config?.proxyRotationStrategy || 'sticky-account';

        if (typeof accountOrOptions === 'object' && accountOrOptions !== null) {
            accountKey = accountOrOptions.accountKey || '';
            if (accountOrOptions.strategy) strategy = accountOrOptions.strategy;
        } else {
            accountKey = accountOrOptions;
        }

        const healthy = this.getHealthyProxies();
        if (healthy.length === 0) return null;

        if (strategy === 'sticky-account') {
            // Rendezvous hashing: score each (account, proxy) pair and pick
            // the highest. Unlike hash % N, shrinking the healthy set only
            // remaps accounts whose winning proxy disappeared.
            const keyStr = String(accountKey || 'anonymous').toLowerCase();
            let best = healthy[0];
            let bestScore = null;
            for (const proxyUrl of healthy) {
                const score = crypto.createHash('sha256')
                    .update(keyStr)
                    .update('\0')
                    .update(proxyUrl)
                    .digest('hex');
                if (bestScore === null || score > bestScore) {
                    bestScore = score;
                    best = proxyUrl;
                }
            }
            return best;
        }

        if (strategy === 'round-robin') {
            const index = this.roundRobinIndex % healthy.length;
            this.roundRobinIndex = (this.roundRobinIndex + 1) % healthy.length;
            return healthy[index];
        }

        // random
        const randomIndex = Math.floor(Math.random() * healthy.length);
        return healthy[randomIndex];
    }

    recordFailure(proxyUrl, error = null) {
        this.reportResult(proxyUrl, false, error);
    }

    /**
     * Report proxy request outcome to manage health and cooldowns
     *
     * @param {string} proxyUrl - Proxy URL that was used
     * @param {boolean} success - Whether the connection succeeded
     * @param {Error} [error] - Error details if failed
     */
    reportResult(proxyUrl, success, error = null) {
        if (!proxyUrl) return;

        let state = this.healthState.get(proxyUrl);
        if (!state) {
            state = { failures: 0, lastFailure: 0, cooldownUntil: 0 };
            this.healthState.set(proxyUrl, state);
        }

        if (success) {
            if (state.failures > 0) {
                state.failures = 0;
                state.cooldownUntil = 0;
            }
        } else {
            const now = Date.now();
            state.failures++;
            state.lastFailure = now;
            if (state.failures >= this.MAX_FAILURES_BEFORE_COOLDOWN) {
                state.cooldownUntil = now + this.COOLDOWN_MS;
                logger.warn(`[ProxyPool] Proxy ${redactProxyUrl(proxyUrl)} entered cooldown for ${this.COOLDOWN_MS / 1000}s (${error?.message || 'failures'})`);
            }
        }
    }

    /**
     * Establish a CONNECT tunnel to targetHost:targetPort through the proxy,
     * then upgrade the tunnel to TLS for the target.
     *
     * For https:// proxies the CONNECT itself runs inside TLS to the proxy,
     * so Proxy-Authorization is never exposed in plaintext. A single
     * deadline covers proxy connect + CONNECT + target TLS handshake, and
     * any bytes the proxy already sent past the CONNECT headers (`head`,
     * e.g. the start of the TLS ServerHello) are pushed back onto the
     * socket before the TLS upgrade instead of being dropped.
     *
     * @param {Object} options
     * @param {string} options.proxyUrl - Proxy URL (http(s)://user:pass@host:port)
     * @param {string} options.targetHost - Upstream host
     * @param {number} [options.targetPort=443]
     * @param {number} [options.timeoutMs=10000] - Overall deadline
     * @param {string[]} [options.alpnProtocols=['http/1.1']]
     * @param {string} [options.servername] - TLS SNI for the target (defaults to targetHost)
     * @param {Object} [options.proxyTlsOptions] - Extra tls.connect options for https proxies (e.g. ca)
     * @param {Object} [options.targetTlsOptions] - Extra tls.connect options for the target (e.g. ca)
     * @returns {Promise<tls.TLSSocket>}
     */
    createProxiedTLSSocket({
        proxyUrl,
        targetHost,
        targetPort = 443,
        timeoutMs = 10000,
        alpnProtocols = ['http/1.1'],
        servername = null,
        proxyTlsOptions = null,
        targetTlsOptions = null
    } = {}) {
        return new Promise((resolve, reject) => {
            let parsed;
            try {
                parsed = new URL(proxyUrl);
            } catch {
                reject(new Error('Invalid proxy URL'));
                return;
            }
            if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
                reject(new Error(`Unsupported proxy protocol: ${parsed.protocol}`));
                return;
            }
            if (!targetHost || /[\s\r\n]/.test(String(targetHost))) {
                reject(new Error('Invalid proxy target host'));
                return;
            }
            const proxyPort = parsed.port ? parseInt(parsed.port, 10) : (parsed.protocol === 'https:' ? 443 : 80);
            const port = Number(targetPort) || 443;
            const deadlineMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000;
            const authority = net.isIPv6(targetHost) ? `[${targetHost}]:${port}` : `${targetHost}:${port}`;

            let settled = false;
            let transportSocket = null;
            let tlsSocket = null;

            const timer = setTimeout(() => {
                fail(new Error(`Proxy CONNECT timeout after ${deadlineMs}ms`));
            }, deadlineMs);
            if (typeof timer.unref === 'function') timer.unref();

            function cleanupSockets() {
                try { tlsSocket?.destroy(); } catch { /* already gone */ }
                try { transportSocket?.destroy(); } catch { /* already gone */ }
            }
            function fail(err) {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                cleanupSockets();
                reject(err instanceof Error ? err : new Error(String(err)));
            }
            function succeed(socket) {
                if (settled) {
                    try { socket.destroy(); } catch { /* already gone */ }
                    return;
                }
                settled = true;
                clearTimeout(timer);
                resolve(socket);
            }

            const onTransportReady = () => {
                if (settled) return;
                const headers = [
                    `CONNECT ${authority} HTTP/1.1`,
                    `Host: ${authority}`,
                    'Proxy-Connection: keep-alive'
                ];
                if (parsed.username || parsed.password) {
                    let creds;
                    try {
                        creds = `${decodeURIComponent(parsed.username || '')}:${decodeURIComponent(parsed.password || '')}`;
                    } catch {
                        fail(new Error('Invalid proxy credentials encoding'));
                        return;
                    }
                    headers.push(`Proxy-Authorization: Basic ${Buffer.from(creds).toString('base64')}`);
                }
                headers.push('', '');

                let buffer = Buffer.alloc(0);
                const onData = (chunk) => {
                    buffer = Buffer.concat([buffer, chunk]);
                    const headerEnd = buffer.indexOf('\r\n\r\n');
                    if (headerEnd === -1) {
                        if (buffer.length > MAX_CONNECT_HEADER_BYTES) {
                            fail(new Error('Proxy CONNECT response headers too large'));
                        }
                        return;
                    }
                    transportSocket.removeListener('data', onData);
                    const head = buffer.subarray(headerEnd + 4);
                    const statusLine = buffer.subarray(0, headerEnd).toString('latin1').split('\r\n')[0] || '';
                    const statusMatch = statusLine.match(/^HTTP\/\d+(?:\.\d+)?\s+(\d{3})\b/);
                    const statusCode = statusMatch ? Number(statusMatch[1]) : 0;
                    if (statusCode !== 200) {
                        fail(new Error(`Proxy CONNECT rejected with HTTP ${statusCode || 'unknown'}`));
                        return;
                    }
                    // Bytes past the headers belong to the tunneled stream
                    // (start of the target's TLS ServerHello) — put them back.
                    if (head.length > 0) transportSocket.unshift(head);

                    const sni = (servername && !net.isIP(servername))
                        ? servername
                        : (net.isIP(targetHost) ? undefined : targetHost);
                    tlsSocket = tls.connect({
                        ...(targetTlsOptions || {}),
                        socket: transportSocket,
                        servername: sni,
                        ALPNProtocols: alpnProtocols
                    });
                    tlsSocket.once('error', fail);
                    tlsSocket.once('secureConnect', () => succeed(tlsSocket));
                };
                transportSocket.on('data', onData);
                transportSocket.write(headers.join('\r\n'));
            };

            if (parsed.protocol === 'https:') {
                // TLS to the proxy first; CONNECT (and its credentials)
                // only ever travel inside that encrypted channel.
                transportSocket = tls.connect({
                    ...(proxyTlsOptions || {}),
                    host: parsed.hostname,
                    port: proxyPort,
                    servername: net.isIP(parsed.hostname) ? undefined : parsed.hostname
                });
                transportSocket.once('secureConnect', onTransportReady);
            } else {
                transportSocket = net.connect({ host: parsed.hostname, port: proxyPort });
                transportSocket.once('connect', onTransportReady);
            }
            transportSocket.once('error', fail);
            transportSocket.once('close', () => {
                if (!settled) fail(new Error('Proxy connection closed before CONNECT completed'));
            });
        });
    }

    /**
     * Get pool statistics for UI dashboard
     * @returns {{total: number, healthy: number, cooldown: number, strategy: string, enabled: boolean}}
     */
    getStatus() {
        const all = this.getConfiguredProxies();
        const healthy = this.getHealthyProxies();
        return {
            total: all.length,
            healthy: healthy.length,
            cooldown: Math.max(0, all.length - healthy.length),
            strategy: this.overrideStrategy || config?.proxyRotationStrategy || 'sticky-account',
            enabled: this.isEnabled()
        };
    }
}

export const proxyPool = new ProxyPoolManager();
export { ProxyPoolManager };
