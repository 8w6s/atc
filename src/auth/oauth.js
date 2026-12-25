/**
 * Google OAuth with PKCE for Antigravity
 *
 * Implements the same OAuth flow as opencode-antigravity-auth
 * to obtain refresh tokens for multiple Google accounts.
 * Uses a local callback server to automatically capture the auth code.
 */

import crypto from 'crypto';
import http from 'http';
import {
    LOAD_CODE_ASSIST_ENDPOINTS,
    LOAD_CODE_ASSIST_HEADERS,
    CLIENT_METADATA,
    OAUTH_CONFIG,
    OAUTH_REDIRECT_URI,
    getPlatformUserAgent
} from '../constants.js';
import { logger } from '../utils/logger.js';
import { throttledFetch } from '../utils/helpers.js';
import { onboardUser, getDefaultTierId } from '../account-manager/onboarding.js';

/**
 * Build an Error carrying structured OAuth failure information.
 *
 * `permanent` is true ONLY for `invalid_grant` (the refresh token itself was
 * revoked/expired). Everything else — 429, 5xx, `invalid_client`, missing
 * client configuration, network failures — is transient/config-related and
 * must never permanently invalidate an account: after the operator fixes the
 * config or the network recovers, a retry has to be able to succeed.
 */
export function oauthError(message, { code = null, status = null, permanent = false, cause = undefined } = {}) {
    const err = new Error(message, cause !== undefined ? { cause } : undefined);
    err.code = code;
    err.status = status;
    err.permanent = permanent === true;
    return err;
}

function assertClientConfigured() {
    if (!OAUTH_CONFIG.clientId || !OAUTH_CONFIG.clientSecret) {
        throw oauthError(
            'Google OAuth credentials not configured. Please define "oauth": { "clientId": "...", "clientSecret": "..." } in ~/.config/atc/config.json or set GOOGLE_OAUTH_CLIENT_ID / GOOGLE_OAUTH_CLIENT_SECRET.',
            { code: 'missing_oauth_client_config', permanent: false }
        );
    }
}

/**
 * Parse an OAuth/API error response body into { code, description }.
 * Handles the token-endpoint shape ({error: "invalid_grant",
 * error_description: "..."}) and the googleapis shape
 * ({error: {code: 401, status: "UNAUTHENTICATED", message: "..."}}).
 */
function parseErrorBody(text) {
    if (!text) return { code: null, description: null };
    try {
        const data = JSON.parse(text);
        if (typeof data?.error === 'string') {
            return { code: data.error, description: data.error_description || data.errorDescription || null };
        }
        if (data?.error && typeof data.error === 'object') {
            return {
                code: data.error.status || (data.error.code != null ? String(data.error.code) : null),
                description: data.error.message || null,
            };
        }
        if (typeof data?.error_description === 'string') {
            return { code: null, description: data.error_description };
        }
    } catch {
        // Non-JSON body: fall through, caller keeps the raw text in the message.
    }
    return { code: null, description: null };
}

async function throwForErrorResponse(response, label) {
    const text = await response.text().catch(() => '');
    const { code, description } = parseErrorBody(text);
    const detail = [code, description].filter(Boolean).join(': ') || text || response.statusText || 'unknown error';
    throw oauthError(`${label} failed: ${detail} (HTTP ${response.status})`, {
        code,
        status: response.status,
        permanent: code === 'invalid_grant',
    });
}

/**
 * Run a fetch for an OAuth endpoint, normalizing transport failures into a
 * structured, non-permanent error that preserves the underlying network code
 * (ENOTFOUND, ECONNRESET, UND_ERR_*, ...) for caller classification.
 */
async function oauthFetch(fetchImpl, url, options, label) {
    try {
        return await fetchImpl(url, options);
    } catch (error) {
        if (error && typeof error === 'object' && 'permanent' in error) throw error;
        const code = error?.code || error?.cause?.code || null;
        throw oauthError(`${label} failed: ${error?.message || String(error)}`, {
            code,
            status: error?.status ?? null,
            permanent: false,
            cause: error,
        });
    }
}

function resolveFetch(options) {
    return options?.fetchImpl || throttledFetch;
}

function requireTokenField(value, field, label, status) {
    if (typeof value !== 'string' || value.length === 0) {
        throw oauthError(`${label} response is missing a valid ${field}`, {
            code: 'invalid_token_response',
            status: status ?? null,
            permanent: false,
        });
    }
    return value;
}

/**
 * Redirect URI for a concrete callback port. The authorization URL and the
 * token exchange MUST use the URI matching the port actually bound.
 */
export function redirectUriForPort(port) {
    return `http://localhost:${port}/oauth-callback`;
}

/**
 * Render modern dark-themed OAuth result page
 */
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderAuthHtml({ success, title, subtitle, hint }) {
    const safeTitle = escapeHtml(title);
    const safeSubtitle = escapeHtml(subtitle);
    const safeHint = escapeHtml(hint);
    const accentColor = success ? '#10b981' : '#ef4444';
    const accentBg = success ? 'rgba(16, 185, 129, 0.12)' : 'rgba(239, 68, 68, 0.12)';
    const iconSvg = success
        ? `<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#10b981" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M22 11.08V12a10 10 0 1 1-5.93-9.14"></path><polyline points="22 4 12 14.01 9 11.01"></polyline></svg>`
        : `<svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="#ef4444" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"></circle><line x1="15" y1="9" x2="9" y2="15"></line><line x1="9" y1="9" x2="15" y2="15"></line></svg>`;

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${safeTitle} · atc</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body {
            background: radial-gradient(circle at 50% 18%, #1e293b 0%, #0f172a 50%, #020617 100%);
            color: #f1f5f9;
            font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", sans-serif;
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 24px;
        }
        .card {
            background: rgba(18, 24, 38, 0.88);
            backdrop-filter: blur(24px);
            -webkit-backdrop-filter: blur(24px);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: 24px;
            padding: 44px 36px;
            max-width: 460px;
            width: 100%;
            text-align: center;
            box-shadow: 0 20px 40px -15px rgba(0, 0, 0, 0.7);
            animation: fadeIn 0.4s cubic-bezier(0.16, 1, 0.3, 1);
        }
        @keyframes fadeIn {
            from { opacity: 0; transform: translateY(16px) scale(0.97); }
            to { opacity: 1; transform: translateY(0) scale(1); }
        }
        .icon-wrap {
            width: 80px;
            height: 80px;
            margin: 0 auto 24px;
            background: ${accentBg};
            border: 1.5px solid ${accentColor}33;
            border-radius: 50%;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        .badge {
            display: inline-flex;
            align-items: center;
            gap: 6px;
            padding: 4px 12px;
            border-radius: 9999px;
            font-size: 11px;
            font-weight: 600;
            letter-spacing: 0.5px;
            text-transform: uppercase;
            background: rgba(255, 255, 255, 0.05);
            border: 1px solid rgba(255, 255, 255, 0.1);
            color: #94a3b8;
            margin-bottom: 16px;
        }
        .badge-dot {
            width: 6px;
            height: 6px;
            border-radius: 50%;
            background: ${accentColor};
            box-shadow: 0 0 6px ${accentColor};
        }
        h1 {
            font-size: 24px;
            font-weight: 700;
            letter-spacing: -0.4px;
            color: #ffffff;
            margin-bottom: 10px;
        }
        .subtitle {
            font-size: 14px;
            color: #94a3b8;
            line-height: 1.5;
            margin-bottom: 20px;
        }
        .divider {
            height: 1px;
            background: rgba(255, 255, 255, 0.08);
            margin: 20px 0;
        }
        .hint {
            font-size: 13px;
            color: #64748b;
            line-height: 1.5;
            margin-bottom: 24px;
        }
        .btn {
            display: inline-block;
            background: #1e293b;
            border: 1px solid rgba(255, 255, 255, 0.12);
            color: #f8fafc;
            font-size: 14px;
            font-weight: 600;
            padding: 10px 24px;
            border-radius: 12px;
            cursor: pointer;
            transition: all 0.2s ease;
        }
        .btn:hover {
            background: #334155;
            border-color: rgba(255, 255, 255, 0.25);
            transform: translateY(-1px);
        }
        .footer-note {
            margin-top: 18px;
            font-size: 12px;
            color: #475569;
        }
    </style>
</head>
<body>
    <div class="card">
        <div class="icon-wrap">
            ${iconSvg}
        </div>
        <div class="badge">
            <span class="badge-dot"></span>
            atc · antigravity to claude
        </div>
        <h1>${safeTitle}</h1>
        <p class="subtitle">${safeSubtitle}</p>
        <div class="divider"></div>
        <p class="hint">${safeHint}</p>
        <button class="btn" onclick="attemptCloseOrRedirect()">Close Window</button>
        ${success ? '<p class="footer-note" id="timer">Closing tab in 5 seconds...</p>' : ''}
    </div>
    <script>
        function attemptCloseOrRedirect() {
            try {
                window.open('', '_self', '');
                window.close();
            } catch (e) {}

            const btn = document.querySelector('.btn');
            if (btn) {
                btn.textContent = '✓ Tab safe to close · Return to Terminal';
                btn.style.background = '#059669';
                btn.style.borderColor = '#10b981';
            }
            const el = document.getElementById('timer');
            if (el) {
                el.textContent = '✓ Authenticated! Switch back to your Terminal or VS Code.';
                el.style.color = '#34d399';
            }
        }

        ${success ? `
        attemptCloseOrRedirect();
        let s = 3;
        const el = document.getElementById('timer');
        const iv = setInterval(() => {
            s--;
            if (s > 0) {
                if (el) el.textContent = 'Authorized! Switch back to Terminal / VS Code (' + s + 's)...';
            } else {
                clearInterval(iv);
                attemptCloseOrRedirect();
            }
        }, 1000);
        ` : ''}
    </script>
</body>
</html>`;
}

/**
 * Parse refresh token parts (aligned with opencode-antigravity-auth)
 * Format: refreshToken|projectId|managedProjectId
 *
 * @param {string} refresh - Composite refresh token string
 * @returns {{refreshToken: string, projectId: string|undefined, managedProjectId: string|undefined}}
 */
export function parseRefreshParts(refresh) {
    const [refreshToken = '', projectId = '', managedProjectId = ''] = (refresh ?? '').split('|');
    return {
        refreshToken,
        projectId: projectId || undefined,
        managedProjectId: managedProjectId || undefined,
    };
}

/**
 * Format refresh token parts back into composite string
 *
 * @param {{refreshToken: string, projectId?: string|undefined, managedProjectId?: string|undefined}} parts
 * @returns {string} Composite refresh token
 */
export function formatRefreshParts(parts) {
    const projectSegment = parts.projectId ?? '';
    const base = `${parts.refreshToken}|${projectSegment}`;
    return parts.managedProjectId ? `${base}|${parts.managedProjectId}` : base;
}

/**
 * Generate PKCE code verifier and challenge
 */
function generatePKCE() {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto
        .createHash('sha256')
        .update(verifier)
        .digest('base64url');
    return { verifier, challenge };
}

/**
 * Generate authorization URL for Google OAuth
 * Returns the URL and the PKCE verifier (needed for token exchange)
 *
 * @param {string} [customRedirectUri] - Optional custom redirect URI (e.g. for WebUI)
 * @returns {{url: string, verifier: string, state: string}} Auth URL and PKCE data
 */
export function getAuthorizationUrl(customRedirectUri = null, existing = null) {
    assertClientConfigured();
    // `existing` ({verifier, state}) lets a caller rebuild the URL with the
    // redirect_uri of the port actually bound (fallback port) without
    // invalidating the PKCE verifier / CSRF state already in flight.
    let verifier;
    let challenge;
    let state;
    if (existing?.verifier && existing?.state) {
        verifier = existing.verifier;
        state = existing.state;
        challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    } else {
        ({ verifier, challenge } = generatePKCE());
        state = crypto.randomBytes(16).toString('hex');
    }

    const params = new URLSearchParams({
        client_id: OAUTH_CONFIG.clientId,
        redirect_uri: customRedirectUri || OAUTH_REDIRECT_URI,
        response_type: 'code',
        scope: OAUTH_CONFIG.scopes.join(' '),
        access_type: 'offline',
        prompt: 'consent',
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state: state
    });

    return {
        url: `${OAUTH_CONFIG.authUrl}?${params.toString()}`,
        verifier,
        state
    };
}

/**
 * Extract authorization code and state from user input.
 * User can paste either:
 * - Full callback URL: http://localhost:51121/oauth-callback?code=xxx&state=xxx
 * - Just the code parameter: 4/0xxx...
 *
 * @param {string} input - User input (URL or code)
 * @returns {{code: string, state: string|null}} Extracted code and optional state
 */
export function extractCodeFromInput(input) {
    if (!input || typeof input !== 'string') {
        throw new Error('No input provided');
    }

    const trimmed = input.trim();

    // Check if it looks like a URL
    if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        try {
            const url = new URL(trimmed);
            const code = url.searchParams.get('code');
            const state = url.searchParams.get('state');
            const error = url.searchParams.get('error');

            if (error) {
                throw new Error(`OAuth error: ${error}`);
            }

            if (!code) {
                throw new Error('No authorization code found in URL');
            }

            return { code, state };
        } catch (e) {
            if (e.message.includes('OAuth error') || e.message.includes('No authorization code')) {
                throw e;
            }
            throw new Error('Invalid URL format');
        }
    }

    // Assume it's a raw code
    // Google auth codes typically start with "4/" and are long
    if (trimmed.length < 10) {
        throw new Error('Input is too short to be a valid authorization code');
    }

    return { code: trimmed, state: null };
}

/**
 * Attempt to bind server to a specific port
 * @param {http.Server} server - HTTP server instance
 * @param {number} port - Port to bind to (0 = ephemeral)
 * @param {string} host - Host to bind to
 * @returns {Promise<number>} Resolves with the actual bound port, rejects on error
 */
function tryBindPort(server, port, host = '127.0.0.1') {
    return new Promise((resolve, reject) => {
        const onError = (err) => {
            server.removeListener('listening', onSuccess);
            reject(err);
        };
        const onSuccess = () => {
            server.removeListener('error', onError);
            resolve(server.address()?.port ?? port);
        };
        server.once('error', onError);
        server.once('listening', onSuccess);
        server.listen(port, host);
    });
}

/**
 * Start a local server to receive the OAuth callback.
 * Implements automatic port fallback for Windows compatibility (issue #176).
 *
 * The returned `ready` promise resolves once a port is actually bound, with
 * `{ port, redirectUri }` for that port — callers must build/rebuild the
 * authorization URL from that redirectUri (see prepareOAuthLogin), otherwise
 * a fallback port can never receive Google's redirect.
 *
 * `abort()` settles `promise` with an `oauth_aborted` rejection and closes
 * the server, including when called while binding is still in flight.
 *
 * @param {string} expectedState - Expected state parameter for CSRF protection
 * @param {number} timeoutMs - Timeout in milliseconds (default 120000)
 * @param {{ports?: number[], host?: string}} [options] - Port/host overrides
 * @returns {{promise: Promise<string>, ready: Promise<{port: number, redirectUri: string}>, abort: Function, getPort: Function, getRedirectUri: Function}}
 */
export function startCallbackServer(expectedState, timeoutMs = 120000, options = {}) {
    const host = options.host || process.env.ATC_OAUTH_HOST || '127.0.0.1';
    const portsToTry = options.ports?.length
        ? [...options.ports]
        : [OAUTH_CONFIG.callbackPort, ...(OAUTH_CONFIG.callbackFallbackPorts || [])];

    let server = null;
    let timeoutId = null;
    let actualPort = null;
    let settled = false;
    let aborted = false;

    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
    });

    let resolveReady;
    let rejectReady;
    const ready = new Promise((resolve, reject) => {
        resolveReady = resolve;
        rejectReady = reject;
    });
    // `ready` is optional for legacy callers; don't surface an unhandled
    // rejection when nobody awaits it (the same failure rejects `promise`).
    ready.catch(() => {});
    // A rejection (error callback / abort / timeout) can land before the
    // caller attaches its handler (e.g. while opening the browser). Mark it
    // handled here; awaiters still observe the rejection normally.
    promise.catch(() => {});

    const clearTimer = () => {
        if (timeoutId) {
            clearTimeout(timeoutId);
            timeoutId = null;
        }
    };

    const closeServer = (force = false) => {
        if (!server) return;
        if (server.listening) {
            server.close();
            if (force) server.closeAllConnections?.();
        }
    };

    const settleResolve = (code) => {
        if (settled) return;
        settled = true;
        clearTimer();
        closeServer();
        resolvePromise(code);
    };

    const settleReject = (err) => {
        if (settled) return;
        settled = true;
        clearTimer();
        closeServer(true);
        rejectReady(err);
        rejectPromise(err);
    };

    const abort = () => {
        if (settled || aborted) return;
        aborted = true;
        logger.info('[OAuth] Callback server aborted');
        // If binding is still in flight, the bind loop sees `aborted` as soon
        // as listen() completes and closes the server immediately; settle now
        // so awaiters never hang.
        settleReject(oauthError('OAuth callback aborted', { code: 'oauth_aborted', permanent: false }));
    };

    server = http.createServer((req, res) => {
        const url = new URL(req.url, `http://${host === '0.0.0.0' ? 'localhost' : host}:${actualPort ?? portsToTry[0]}`);

        if (url.pathname !== '/oauth-callback') {
            res.writeHead(404, { Connection: 'close' });
            res.end('Not found');
            return;
        }

        const code = url.searchParams.get('code');
        const state = url.searchParams.get('state');
        const error = url.searchParams.get('error');

        // State is verified before ANY other handling: a request with a
        // missing/mismatched state (including ?error=...) is ignored — it
        // must not close the server or settle the login promise, otherwise
        // any local process/web page could kill an in-progress login.
        if (state !== expectedState) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
            res.end(renderAuthHtml({
                success: false,
                title: 'Security Verification Failed',
                subtitle: 'State mismatch detected (possible CSRF attack).',
                hint: 'Please use the latest login URL from your terminal.'
            }));
            return;
        }

        if (error) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
            res.end(renderAuthHtml({
                success: false,
                title: 'Authentication Denied',
                subtitle: `OAuth error: ${error}`,
                hint: 'Please return to terminal and try again.'
            }));
            settleReject(oauthError(`OAuth error: ${error}`, { code: error, permanent: false }));
            return;
        }

        if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
            res.end(renderAuthHtml({
                success: false,
                title: 'Authentication Incomplete',
                subtitle: 'No authorization code received from Google.',
                hint: 'Please ensure permissions are granted and try again.'
            }));
            return;
        }

        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', Connection: 'close' });
        res.end(renderAuthHtml({
            success: true,
            title: 'Authentication Successful',
            subtitle: 'Google account linked to atc (Antigravity to Claude)',
            hint: 'Credentials saved securely. You can now return to your terminal.'
        }));
        settleResolve(code);
    });
    // Never let a late socket error crash the process after settle. Bind
    // failures are reported by the bind loop, so only log once bound.
    server.on('error', (err) => {
        if (actualPort != null) {
            logger.warn(`[OAuth] Callback server error: ${err.message}`);
        }
    });

    (async () => {
        const errors = [];
        let boundSuccessfully = false;

        for (const port of portsToTry) {
            if (aborted || settled) return;
            try {
                actualPort = await tryBindPort(server, port, host);
                boundSuccessfully = true;
                break;
            } catch (err) {
                if (aborted || settled) return;
                const errMsg = err.code === 'EACCES'
                    ? `Permission denied on port ${port}`
                    : err.code === 'EADDRINUSE'
                    ? `Port ${port} already in use`
                    : `Failed to bind port ${port}: ${err.message}`;
                errors.push(errMsg);
                logger.warn(`[OAuth] ${errMsg}`);
            }
        }

        if (aborted || settled) {
            // abort() raced with listen(): do not leave a live server behind.
            closeServer(true);
            return;
        }

        if (!boundSuccessfully) {
            const isWindows = process.platform === 'win32';
            let errorMsg = `Failed to start OAuth callback server.\nTried ports: ${portsToTry.join(', ')}\n\nErrors:\n${errors.join('\n')}`;
            if (isWindows) {
                errorMsg += `\n
================== WINDOWS TROUBLESHOOTING ==================
The default port range may be reserved by Hyper-V/WSL2/Docker.

Option 1: Use a custom port
  Set OAUTH_CALLBACK_PORT=3456 in your environment or .env file

Option 2: Reset Windows NAT (run as Administrator)
  net stop winnat && net start winnat

Option 3: Check reserved port ranges
  netsh interface ipv4 show excludedportrange protocol=tcp

Option 4: Exclude port from reservation (run as Administrator)
  netsh int ipv4 add excludedportrange protocol=tcp startport=51121 numberofports=1
==============================================================`;
            } else {
                errorMsg += `\n\nTry setting a custom port: OAUTH_CALLBACK_PORT=3456`;
            }
            settleReject(oauthError(errorMsg, { code: 'oauth_callback_bind_failed', permanent: false }));
            return;
        }

        if (actualPort !== portsToTry[0]) {
            logger.warn(`[OAuth] Primary port ${portsToTry[0]} unavailable, using fallback port ${actualPort}`);
        } else {
            logger.info(`[OAuth] Callback server listening on ${host}:${actualPort}`);
        }

        resolveReady({ port: actualPort, redirectUri: redirectUriForPort(actualPort) });

        if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
            timeoutId = setTimeout(() => {
                settleReject(oauthError('OAuth callback timeout - no response received', {
                    code: 'oauth_callback_timeout',
                    permanent: false,
                }));
            }, timeoutMs);
            timeoutId.unref?.();
        }
    })();

    return {
        promise,
        ready,
        abort,
        getPort: () => actualPort,
        getRedirectUri: () => (actualPort == null ? null : redirectUriForPort(actualPort)),
    };
}

/**
 * Correct OAuth login flow: bind the callback server FIRST, then build the
 * authorization URL with the redirect_uri of the port actually bound
 * (primary or fallback). Pass the returned `redirectUri` to
 * completeOAuthFlow/exchangeCode so the token exchange matches.
 *
 * Legacy callers that call getAuthorizationUrl() before
 * startCallbackServer(state) keep working on the primary port, but cannot
 * benefit from fallback ports — migrate them to this helper.
 *
 * @param {{timeoutMs?: number, ports?: number[], host?: string, customRedirectUri?: string|null}} [options]
 * @returns {Promise<{url: string, verifier: string, state: string, redirectUri: string, port: number, promise: Promise<string>, abort: Function, getPort: Function, ready: Promise}>}
 */
export async function prepareOAuthLogin(options = {}) {
    const { timeoutMs = 120000, ports, host, customRedirectUri = null } = options;
    const provisional = getAuthorizationUrl(customRedirectUri);
    const callback = startCallbackServer(provisional.state, timeoutMs, { ports, host });
    try {
        const { port, redirectUri: boundRedirectUri } = await callback.ready;
        const redirectUri = customRedirectUri || boundRedirectUri;
        const { url } = getAuthorizationUrl(redirectUri, provisional);
        return {
            url,
            verifier: provisional.verifier,
            state: provisional.state,
            redirectUri,
            port,
            promise: callback.promise,
            ready: callback.ready,
            abort: callback.abort,
            getPort: callback.getPort,
        };
    } catch (err) {
        // Nobody will await the callback promise on this path.
        callback.promise.catch(() => {});
        throw err;
    }
}

/**
 * Exchange authorization code for tokens.
 * Both access_token AND refresh_token are required — an account must never
 * be saved without a refresh credential.
 *
 * @param {string} code - Authorization code from OAuth callback
 * @param {string} verifier - PKCE code verifier
 * @param {string|null} [customRedirectUri] - Redirect URI used in the auth URL
 *   (must match the callback port actually bound; see prepareOAuthLogin)
 * @param {{fetchImpl?: Function}} [options]
 * @returns {Promise<{accessToken: string, refreshToken: string, expiresIn: number|null}>}
 */
export async function exchangeCode(code, verifier, customRedirectUri = null, options = {}) {
    assertClientConfigured();
    const response = await oauthFetch(resolveFetch(options), OAUTH_CONFIG.tokenUrl, {
        method: 'POST',
        headers: {
            'User-Agent': getPlatformUserAgent(),
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
            client_id: OAUTH_CONFIG.clientId,
            client_secret: OAUTH_CONFIG.clientSecret,
            code: code,
            code_verifier: verifier,
            grant_type: 'authorization_code',
            redirect_uri: customRedirectUri || OAUTH_REDIRECT_URI
        })
    }, 'Token exchange');

    if (!response.ok) {
        logger.error(`[OAuth] Token exchange failed: HTTP ${response.status}`);
        await throwForErrorResponse(response, 'Token exchange');
    }

    const tokens = await response.json().catch(() => null);
    const accessToken = requireTokenField(tokens?.access_token, 'access_token', 'Token exchange', response.status);
    const refreshToken = requireTokenField(tokens?.refresh_token, 'refresh_token', 'Token exchange', response.status);

    logger.info(`[OAuth] Token exchange successful, access_token length: ${accessToken.length}`);

    return {
        accessToken,
        refreshToken,
        expiresIn: Number.isFinite(tokens.expires_in) ? tokens.expires_in : null
    };
}

/**
 * Refresh access token using refresh token.
 * Handles composite refresh tokens (refreshToken|projectId|managedProjectId).
 *
 * Failures throw a structured error: `err.code` is the OAuth error code from
 * the response body (e.g. invalid_grant, invalid_client) or the network
 * error code, `err.status` the HTTP status, and `err.permanent` is true only
 * for invalid_grant. If Google rotates the refresh token, the new one is
 * returned as `refreshToken` and the caller must persist it.
 *
 * @param {string} compositeRefresh - OAuth refresh token (may be composite)
 * @param {{fetchImpl?: Function}} [options]
 * @returns {Promise<{accessToken: string, expiresIn: number|null, refreshToken: string|undefined}>}
 */
export async function refreshAccessToken(compositeRefresh, options = {}) {
    assertClientConfigured();
    const parts = parseRefreshParts(compositeRefresh);
    if (!parts.refreshToken) {
        throw oauthError('Token refresh failed: missing refresh token', {
            code: 'missing_refresh_token',
            permanent: false,
        });
    }

    const response = await oauthFetch(resolveFetch(options), OAUTH_CONFIG.tokenUrl, {
        method: 'POST',
        headers: {
            'User-Agent': getPlatformUserAgent(),
            'Content-Type': 'application/x-www-form-urlencoded'
        },
        body: new URLSearchParams({
            client_id: OAUTH_CONFIG.clientId,
            client_secret: OAUTH_CONFIG.clientSecret,
            refresh_token: parts.refreshToken,
            grant_type: 'refresh_token'
        })
    }, 'Token refresh');

    if (!response.ok) {
        await throwForErrorResponse(response, 'Token refresh');
    }

    const tokens = await response.json().catch(() => null);
    const accessToken = requireTokenField(tokens?.access_token, 'access_token', 'Token refresh', response.status);

    return {
        accessToken,
        expiresIn: Number.isFinite(tokens.expires_in) ? tokens.expires_in : null,
        refreshToken: typeof tokens.refresh_token === 'string' && tokens.refresh_token.length > 0
            ? tokens.refresh_token
            : undefined
    };
}

/**
 * Get user email from access token. A response without an email is an error,
 * never a silently-undefined account identity.
 *
 * @param {string} accessToken - OAuth access token
 * @param {{fetchImpl?: Function}} [options]
 * @returns {Promise<string>} User's email address
 */
export async function getUserEmail(accessToken, options = {}) {
    const response = await oauthFetch(resolveFetch(options), OAUTH_CONFIG.userInfoUrl, {
        headers: {
            'User-Agent': getPlatformUserAgent(),
            'Authorization': `Bearer ${accessToken}`
        }
    }, 'Get user info');

    if (!response.ok) {
        logger.error(`[OAuth] getUserEmail failed: HTTP ${response.status}`);
        await throwForErrorResponse(response, 'Get user info');
    }

    const userInfo = await response.json().catch(() => null);
    if (typeof userInfo?.email !== 'string' || userInfo.email.length === 0) {
        throw oauthError('Get user info response is missing a valid email', {
            code: 'missing_email',
            status: response.status,
            permanent: false,
        });
    }
    return userInfo.email;
}

function extractProjectId(data) {
    if (typeof data?.cloudaicompanionProject === 'string' && data.cloudaicompanionProject) {
        return data.cloudaicompanionProject;
    }
    if (data?.cloudaicompanionProject?.id) {
        return data.cloudaicompanionProject.id;
    }
    return null;
}

/**
 * Discover project ID for the authenticated user.
 *
 * Every endpoint is tried: a 200 without a project, or a 400/401/403 from the
 * daily endpoint, falls through to the prod endpoint instead of concluding
 * failure. Only an explicit invalid_grant stops the search early. Onboarding
 * is attempted only after all endpoints were checked.
 *
 * @param {string} accessToken - OAuth access token
 * @param {{fetchImpl?: Function, onboardImpl?: Function}} [options]
 * @returns {Promise<string|null>} Project ID or null if not found
 */
export async function discoverProjectId(accessToken, options = {}) {
    const fetchImpl = resolveFetch(options);
    const onboardImpl = options.onboardImpl || onboardUser;
    let loadCodeAssistData = null;

    for (const endpoint of LOAD_CODE_ASSIST_ENDPOINTS) {
        try {
            const response = await fetchImpl(`${endpoint}/v1internal:loadCodeAssist`, {
                method: 'POST',
                headers: {
                    ...LOAD_CODE_ASSIST_HEADERS,
                    'Authorization': `Bearer ${accessToken}`
                },
                body: JSON.stringify({
                    metadata: CLIENT_METADATA,
                    mode: 1
                })
            });

            if (!response.ok) {
                const errorText = await response.text().catch(() => '');
                logger.debug(`[OAuth] loadCodeAssist failed at ${endpoint}: HTTP ${response.status}`);
                if (parseErrorBody(errorText).code === 'invalid_grant' || errorText.includes('invalid_grant')) {
                    return null;
                }
                continue;
            }

            const data = await response.json().catch(() => null);
            if (!data) continue;

            const projectId = extractProjectId(data);
            if (projectId) {
                return projectId;
            }

            // 200 but no project here: remember the payload for onboarding,
            // but still try the remaining endpoint(s) first.
            if (!loadCodeAssistData || (data.allowedTiers?.length && !loadCodeAssistData.allowedTiers?.length)) {
                loadCodeAssistData = data;
            }
            logger.info(`[OAuth] No project in loadCodeAssist response from ${endpoint}, trying next endpoint...`);
        } catch (error) {
            if (error?.code === 'invalid_grant' || error?.permanent) return null;
            logger.warn(`[OAuth] Project discovery failed at ${endpoint}:`, error.message);
        }
    }

    if (loadCodeAssistData) {
        const tierId = getDefaultTierId(loadCodeAssistData.allowedTiers) || 'free-tier';
        logger.info(`[OAuth] Onboarding user with tier: ${tierId}`);

        const onboardedProject = await onboardImpl(accessToken, tierId, undefined, undefined, undefined, { fetchImpl: options.fetchImpl });
        if (onboardedProject) {
            logger.success(`[OAuth] Successfully onboarded, project: ${onboardedProject}`);
            return onboardedProject;
        }
    }

    return null;
}

/**
 * Complete OAuth flow: exchange code and get all account info.
 * Throws (saving nothing) if the token response or userinfo is incomplete.
 *
 * @param {string} code - Authorization code from OAuth callback
 * @param {string} verifier - PKCE code verifier
 * @param {string|null} [customRedirectUri] - Redirect URI used in the auth URL
 * @param {{fetchImpl?: Function, onboardImpl?: Function}} [options]
 * @returns {Promise<{email: string, refreshToken: string, accessToken: string, projectId: string|null, expiresIn: number|null}>}
 */
export async function completeOAuthFlow(code, verifier, customRedirectUri = null, options = {}) {
    const tokens = await exchangeCode(code, verifier, customRedirectUri, options);
    const email = await getUserEmail(tokens.accessToken, options);
    const projectId = await discoverProjectId(tokens.accessToken, options);

    return {
        email,
        refreshToken: tokens.refreshToken,
        accessToken: tokens.accessToken,
        projectId,
        expiresIn: tokens.expiresIn
    };
}

export default {
    parseRefreshParts,
    formatRefreshParts,
    getAuthorizationUrl,
    redirectUriForPort,
    extractCodeFromInput,
    startCallbackServer,
    prepareOAuthLogin,
    exchangeCode,
    refreshAccessToken,
    getUserEmail,
    discoverProjectId,
    completeOAuthFlow
};
