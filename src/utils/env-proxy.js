/**
 * Environment proxy resolution (HTTP_PROXY / HTTPS_PROXY / NO_PROXY).
 *
 * Kept dependency-free (no undici) so upstream-transport can honor the env
 * proxy for Google traffic too — previously only global fetch (undici) saw
 * it, while the isolated https.Agent path silently went direct.
 */

/**
 * Redact the password in a proxy URL for safe logging.
 * http://user:pass@host:8080 -> http://user:***@host:8080
 */
export function redactProxyUrl(proxyUrl) {
    try {
        const parsed = new URL(String(proxyUrl));
        if (parsed.password) parsed.password = '***';
        let out = parsed.toString();
        // URL normalizes a bare origin to ".../"; keep the input's shape.
        if (out.endsWith('/') && parsed.pathname === '/' && !parsed.search && !parsed.hash &&
            !String(proxyUrl).endsWith('/')) {
            out = out.slice(0, -1);
        }
        return out;
    } catch {
        return '(invalid proxy url)';
    }
}

export function isValidProxyUrl(proxyUrl) {
    try {
        const parsed = new URL(String(proxyUrl));
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname;
    } catch {
        return false;
    }
}

/**
 * Whether `hostname` bypasses the proxy per NO_PROXY/no_proxy.
 * Supports '*', exact hosts, '.suffix' / 'suffix' domain matches,
 * and entries with an explicit port (host:port).
 */
export function shouldBypassProxy(hostname, port = null, env = process.env) {
    const raw = env.NO_PROXY || env.no_proxy || '';
    if (!raw.trim()) return false;
    const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return false;

    for (const entryRaw of raw.split(',')) {
        const entry = entryRaw.trim().toLowerCase();
        if (!entry) continue;
        if (entry === '*') return true;

        let entryHost = entry;
        let entryPort = null;
        const portMatch = entry.match(/^(.*):(\d+)$/);
        // Avoid treating a bare IPv6 address as host:port.
        if (portMatch && !entry.startsWith('[') && entry.indexOf(':') === entry.lastIndexOf(':')) {
            entryHost = portMatch[1];
            entryPort = Number(portMatch[2]);
        }
        if (entryPort !== null && port !== null && Number(port) !== entryPort) continue;

        const bare = entryHost.replace(/^\./, '');
        if (host === bare || host.endsWith(`.${bare}`)) return true;
    }
    return false;
}

/**
 * Resolve the env proxy URL for a target, or null when unset/invalid/bypassed.
 * Scheme-specific variables win (https_proxy for https targets).
 */
export function getEnvProxyUrl({ protocol = 'https:', hostname = null, port = null, env = process.env } = {}) {
    if (hostname && shouldBypassProxy(hostname, port, env)) return null;

    const candidates = protocol === 'http:'
        ? [env.http_proxy, env.HTTP_PROXY, env.https_proxy, env.HTTPS_PROXY]
        : [env.https_proxy, env.HTTPS_PROXY, env.http_proxy, env.HTTP_PROXY];

    for (const candidate of candidates) {
        if (candidate && String(candidate).trim()) {
            const url = String(candidate).trim();
            return isValidProxyUrl(url) ? url : null;
        }
    }
    return null;
}
