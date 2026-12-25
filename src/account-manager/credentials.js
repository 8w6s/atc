/**
 * Credentials Management
 *
 * Handles OAuth token handling and project discovery.
 *
 * Failure classification: an account is marked invalid ONLY when the refresh
 * token itself is dead (`invalid_grant`, err.permanent === true). Transient
 * failures — 429/5xx, `invalid_client`/missing client config, DNS/network
 * errors — are thrown to the caller for retry/rotation without touching the
 * account's invalid state, so fixing the config or network lets the next
 * refresh succeed.
 */

import {
    ANTIGRAVITY_DB_PATH,
    TOKEN_REFRESH_INTERVAL_MS,
    LOAD_CODE_ASSIST_ENDPOINTS,
    LOAD_CODE_ASSIST_HEADERS,
    CLIENT_METADATA,
    DEFAULT_PROJECT_ID
} from '../constants.js';
import { refreshAccessToken, parseRefreshParts, formatRefreshParts } from '../auth/oauth.js';
import { getAuthStatus } from '../auth/database.js';
import { logger } from '../utils/logger.js';
import { throttledFetch } from '../utils/helpers.js';
import { onboardUser, getDefaultTierId } from './onboarding.js';
import { parseTierId } from '../cloudcode/model-api.js';

// Track accounts currently fetching subscription to avoid duplicate calls
const subscriptionFetchInProgress = new Set();

// In-flight OAuth refreshes, keyed by email: concurrent requests for the same
// account share a single token-endpoint call.
const inFlightRefreshes = new Map();

const NETWORK_ERROR_CODES = new Set([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'EPIPE',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'ECONNABORTED',
]);

function errorCode(error) {
    return error?.code || error?.cause?.code || null;
}

/**
 * Local network-error classification (helpers.isNetworkError misses DNS codes
 * such as ENOTFOUND/EAI_AGAIN and undici UND_ERR_* codes).
 */
export function isNetworkLikeError(error) {
    const code = errorCode(error);
    if (code && (NETWORK_ERROR_CODES.has(code) || String(code).startsWith('UND_ERR_'))) {
        return true;
    }
    const msg = String(error?.message || '').toLowerCase();
    return (
        msg.includes('fetch failed') ||
        msg.includes('network error') ||
        msg.includes('socket hang up') ||
        msg.includes('enotfound') ||
        msg.includes('eai_again') ||
        msg.includes('econnrefused') ||
        msg.includes('econnreset') ||
        msg.includes('etimedout')
    );
}

/** True only when the refresh token itself is revoked/expired. */
export function isPermanentAuthError(error) {
    return error?.permanent === true || errorCode(error) === 'invalid_grant';
}

function wrapAuthError(prefix, account, error) {
    const wrapped = new Error(`${prefix}: ${account.email}: ${error?.message || String(error)}`, { cause: error });
    wrapped.code = errorCode(error);
    wrapped.status = error?.status ?? null;
    wrapped.permanent = isPermanentAuthError(error);
    return wrapped;
}

const TOKEN_CACHE_SAFETY_MS = 60 * 1000;
const TOKEN_CACHE_MAX_TTL_MS = 60 * 60 * 1000;

/**
 * Cache TTL derived from the token's actual expires_in: lifetime minus a
 * ~60s safety margin, capped at 1h. Falls back to the configured interval
 * only when expires_in is absent/invalid.
 */
export function tokenCacheTtlMs(expiresIn) {
    if (Number.isFinite(expiresIn) && expiresIn > 0) {
        return Math.min(
            TOKEN_CACHE_MAX_TTL_MS,
            Math.max(1000, expiresIn * 1000 - TOKEN_CACHE_SAFETY_MS)
        );
    }
    return TOKEN_REFRESH_INTERVAL_MS;
}

function cacheToken(tokenCache, email, token, expiresIn) {
    const now = Date.now();
    const ttlMs = tokenCacheTtlMs(expiresIn);
    tokenCache.set(email, {
        token,
        extractedAt: now,
        expiresAt: now + ttlMs,
        ttlMs,
    });
}

function cachedTokenIfValid(tokenCache, email) {
    const cached = tokenCache.get(email);
    if (!cached || typeof cached.token !== 'string' || cached.token.length === 0) {
        return null;
    }
    const now = Date.now();
    if (Number.isFinite(cached.expiresAt)) {
        return now < cached.expiresAt ? cached.token : null;
    }
    // Legacy entries without expiresAt.
    if (Number.isFinite(cached.extractedAt) && (now - cached.extractedAt) < TOKEN_REFRESH_INTERVAL_MS) {
        return cached.token;
    }
    return null;
}

/**
 * Persist via onSave, propagating (and logging) any failure. Save errors are
 * never swallowed: callers must learn that state was not persisted.
 */
async function saveOrThrow(onSave, account, what) {
    if (!onSave) {
        logger.warn(`[AccountManager] ${what} for ${account.email} but no onSave callback to persist it`);
        return;
    }
    try {
        await onSave();
    } catch (saveError) {
        logger.error(`[AccountManager] Failed to persist ${what} for ${account.email}: ${saveError.message}`);
        throw saveError;
    }
}

function isKnownSubscription(subscription) {
    return !!subscription && typeof subscription.tier === 'string' && subscription.tier !== 'unknown';
}

/**
 * Fetch subscription tier and save it (blocking)
 * Used when we have a cached project but missing subscription data.
 * A discovered 'unknown' tier never overwrites a known tier. Save failures
 * propagate to the caller.
 */
async function fetchAndSaveSubscription(token, account, onSave, options = {}) {
    if (subscriptionFetchInProgress.has(account.email)) {
        return;
    }
    subscriptionFetchInProgress.add(account.email);

    try {
        let subscription;
        try {
            ({ subscription } = await discoverProject(token, account.projectId, account.email, options));
        } catch (e) {
            logger.debug(`[AccountManager] Subscription fetch failed for ${account.email}: ${e.message}`);
            return;
        }
        if (isKnownSubscription(subscription)) {
            account.subscription = subscription;
            await saveOrThrow(onSave, account, 'subscription tier');
            logger.info(`[AccountManager] Updated subscription tier for ${account.email}: ${subscription.tier}`);
        }
    } finally {
        subscriptionFetchInProgress.delete(account.email);
    }
}

/**
 * Perform one OAuth refresh for an account (deduped by the caller).
 * Handles invalid marking (permanent failures only), rotated refresh tokens,
 * and clearing a stale invalid flag after a successful refresh.
 */
async function refreshOAuthToken(account, tokenCache, onInvalid, onSave, options) {
    const refreshImpl = options.refreshAccessToken || refreshAccessToken;
    let tokens;
    try {
        tokens = await refreshImpl(account.refreshToken, { fetchImpl: options.fetchImpl });
    } catch (error) {
        if (isPermanentAuthError(error)) {
            logger.error(`[AccountManager] Refresh token permanently invalid for ${account.email}: ${error.message}`);
            if (onInvalid) {
                try {
                    await onInvalid(account.email, error.message);
                } catch (saveError) {
                    logger.error(`[AccountManager] Failed to persist invalid state for ${account.email}: ${saveError.message}`);
                    saveError.code = saveError.code || errorCode(error);
                    saveError.permanent = true;
                    throw saveError;
                }
            }
            throw wrapAuthError('AUTH_INVALID', account, error);
        }

        // Transient: 429/5xx, invalid_client / missing client config, DNS or
        // network failure. Do NOT mark invalid and do NOT persist anything —
        // throw so the caller can retry/rotate; a later refresh may succeed.
        const prefix = isNetworkLikeError(error) ? 'AUTH_NETWORK_ERROR' : 'AUTH_TRANSIENT_ERROR';
        logger.warn(`[AccountManager] Transient token refresh failure for ${account.email} (${prefix}): ${error.message}`);
        throw wrapAuthError(prefix, account, error);
    }

    const token = tokens?.accessToken;
    if (typeof token !== 'string' || token.length === 0) {
        const err = new Error('Token refresh response is missing a valid access_token');
        err.code = 'invalid_token_response';
        err.permanent = false;
        throw wrapAuthError('AUTH_TRANSIENT_ERROR', account, err);
    }

    let needsSave = false;
    let saveWhat = null;

    // Rotated refresh token: persist it in place of the old one, preserving
    // the project segments of the composite token.
    if (typeof tokens.refreshToken === 'string' && tokens.refreshToken.length > 0) {
        const parts = parseRefreshParts(account.refreshToken);
        if (tokens.refreshToken !== parts.refreshToken) {
            account.refreshToken = formatRefreshParts({
                refreshToken: tokens.refreshToken,
                projectId: parts.projectId,
                managedProjectId: parts.managedProjectId,
            });
            needsSave = true;
            saveWhat = 'rotated refresh token';
            logger.info(`[AccountManager] Refresh token rotated for ${account.email}`);
        }
    }

    if (account.isInvalid) {
        account.isInvalid = false;
        account.invalidReason = null;
        needsSave = true;
        saveWhat = saveWhat ? `${saveWhat} and cleared invalid state` : 'cleared invalid state';
    }

    if (needsSave) {
        // Save before caching: if persistence fails the error propagates and
        // the next call retries (with the in-memory rotated token) instead of
        // serving a cached token while the new credential is lost on restart.
        await saveOrThrow(onSave, account, saveWhat);
    }

    cacheToken(tokenCache, account.email, token, tokens.expiresIn);
    logger.success(`[AccountManager] Refreshed OAuth token for: ${account.email}`);
    return token;
}

/**
 * Get OAuth token for an account
 *
 * @param {Object} account - Account object with email and credentials
 * @param {Map} tokenCache - Token cache map
 * @param {Function} onInvalid - Callback when account is permanently invalid (email, reason)
 * @param {Function} onSave - Callback to save changes
 * @param {{fetchImpl?: Function, refreshAccessToken?: Function}} [options]
 * @returns {Promise<string>} OAuth access token
 * @throws {Error} AUTH_INVALID (permanent), AUTH_NETWORK_ERROR /
 *   AUTH_TRANSIENT_ERROR (retryable), or a propagated save error
 */
export async function getTokenForAccount(account, tokenCache, onInvalid, onSave, options = {}) {
    /*
     * Block background token refresh on ToS-suspended accounts and permanently
     * revoked refresh tokens (invalid_grant) so the proxy never hammers
     * Google's OAuth endpoint before operator re-authentication.
     *
     * `invalid_client` is deliberately NOT blocked: it means the client
     * configuration was wrong, and once fixed the account must be able to
     * refresh again (success clears the stale invalid flag).
     */
    if (account.isInvalid) {
        const reason = (account.invalidReason || '').toLowerCase();
        if (
            reason.includes('tos') ||
            reason.includes('banned') ||
            reason.includes('suspended') ||
            reason.includes('terms of service') ||
            reason.includes('disabled in this account') ||
            reason.includes('invalid_grant') ||
            reason.includes('revoked')
        ) {
            const err = new Error(`[ATC SAFETY SHIELD] Account ${account.email} is restricted or revoked (${account.invalidReason}). Token refresh blocked until manual re-login.`);
            err.code = 'account_restricted';
            err.permanent = true;
            throw err;
        }
    }

    const cached = cachedTokenIfValid(tokenCache, account.email);
    if (cached) {
        return cached;
    }

    if (account.source === 'oauth' && account.refreshToken) {
        const inFlight = inFlightRefreshes.get(account.email);
        if (inFlight) {
            return inFlight;
        }
        const refreshPromise = refreshOAuthToken(account, tokenCache, onInvalid, onSave, options);
        inFlightRefreshes.set(account.email, refreshPromise);
        try {
            return await refreshPromise;
        } finally {
            if (inFlightRefreshes.get(account.email) === refreshPromise) {
                inFlightRefreshes.delete(account.email);
            }
        }
    }

    let token;
    if (account.source === 'manual' && account.apiKey) {
        token = account.apiKey;
    } else if (account.source === 'database') {
        const dbPath = account.dbPath || ANTIGRAVITY_DB_PATH;
        const authData = getAuthStatus(dbPath);
        if (!authData?.apiKey) {
            throw new Error(`No API key found in database for ${account.email}`);
        }
        token = authData.apiKey;
    } else {
        throw new Error(`Invalid or incomplete credential source for ${account.email}: ${account.source}`);
    }

    if (typeof token !== 'string' || token.length === 0) {
        throw new Error(`Empty credential token for ${account.email}`);
    }
    cacheToken(tokenCache, account.email, token, null);
    return token;
}

/**
 * Get project ID for an account
 * Aligned with opencode-antigravity-auth: parses refresh token for stored project IDs
 *
 * @param {Object} account - Account object
 * @param {string} token - OAuth access token
 * @param {Map} projectCache - Project cache map
 * @param {Function} [onSave] - Callback to save account changes
 * @param {{fetchImpl?: Function, onboardImpl?: Function}} [options]
 * @returns {Promise<string>} Project ID
 */
export async function getProjectForAccount(account, token, projectCache, onSave = null, options = {}) {
    const cached = projectCache.get(account.email);
    if (cached) {
        return cached;
    }

    const parts = account.refreshToken ? parseRefreshParts(account.refreshToken) : { refreshToken: null, projectId: undefined, managedProjectId: undefined };

    if (parts.managedProjectId) {
        projectCache.set(account.email, parts.managedProjectId);
        if (!isKnownSubscription(account.subscription)) {
            await fetchAndSaveSubscription(token, account, onSave, options);
        }
        return parts.managedProjectId;
    }

    if (account.projectId) {
        projectCache.set(account.email, account.projectId);
        if (!isKnownSubscription(account.subscription)) {
            await fetchAndSaveSubscription(token, account, onSave, options);
        }
        return account.projectId;
    }

    const { project, subscription } = await discoverProject(token, parts.projectId, account.email, options);

    let needsSave = false;

    if (project && project !== DEFAULT_PROJECT_ID) {
        if (account.refreshToken) {
            account.refreshToken = formatRefreshParts({
                refreshToken: parts.refreshToken,
                projectId: parts.projectId,
                managedProjectId: project,
            });
            needsSave = true;
        } else if (account.source === 'database' || account.source === 'manual') {
            account.projectId = project;
            needsSave = true;
        }
    }

    // Never overwrite a known tier with 'unknown' from a partial discovery.
    if (isKnownSubscription(subscription)) {
        account.subscription = subscription;
        needsSave = true;
    }

    if (needsSave) {
        await saveOrThrow(onSave, account, 'discovered project/subscription');
    }

    if (project && project !== DEFAULT_PROJECT_ID) {
        projectCache.set(account.email, project);
    }
    return project;
}

/**
 * Discover project ID via Cloud Code API.
 *
 * Every endpoint is tried: a 200 without a project, or a 400/401/403 from the
 * daily endpoint, falls through to the prod endpoint before onboarding or
 * giving up. Only an explicit invalid_grant stops the search early. A known
 * subscription tier from any endpoint wins over 'unknown'.
 *
 * @param {string} token - OAuth access token
 * @param {string} [projectId] - Optional project ID from refresh token (for metadata.duetProject)
 * @param {string|null} [accountKey]
 * @param {{fetchImpl?: Function, onboardImpl?: Function}} [options]
 * @returns {Promise<{project: string, subscription: Object|null}>}
 */
export async function discoverProject(token, projectId = undefined, accountKey = null, options = {}) {
    const fetchImpl = options.fetchImpl || throttledFetch;
    const onboardImpl = options.onboardImpl || onboardUser;
    let lastError = null;
    let gotSuccessfulResponse = false;
    let loadCodeAssistData = null;
    let bestSubscription = null;

    const metadata = { ...CLIENT_METADATA };
    if (projectId) {
        metadata.duetProject = projectId;
    }

    for (const endpoint of LOAD_CODE_ASSIST_ENDPOINTS) {
        try {
            const response = await fetchImpl(`${endpoint}/v1internal:loadCodeAssist`, {
                method: 'POST',
                headers: {
                    ...LOAD_CODE_ASSIST_HEADERS,
                    'Authorization': `Bearer ${token}`
                },
                body: JSON.stringify({ metadata, mode: 1 }),
                accountKey
            });

            if (!response.ok) {
                const errorText = await response.text().catch(() => '');
                lastError = `${response.status} - ${errorText}`;
                logger.debug(`[AccountManager] loadCodeAssist failed at ${endpoint}: HTTP ${response.status}`);
                if (errorText.includes('invalid_grant')) {
                    break;
                }
                continue;
            }

            const data = await response.json().catch(() => null);
            if (!data) {
                lastError = `Empty loadCodeAssist response from ${endpoint}`;
                continue;
            }
            gotSuccessfulResponse = true;

            const subscription = extractSubscriptionFromResponse(data);
            if (isKnownSubscription(subscription) || !bestSubscription) {
                bestSubscription = subscription;
            }

            if (typeof data.cloudaicompanionProject === 'string' && data.cloudaicompanionProject) {
                logger.success(`[AccountManager] Discovered project: ${data.cloudaicompanionProject}`);
                return { project: data.cloudaicompanionProject, subscription: bestSubscription };
            }
            if (data.cloudaicompanionProject?.id) {
                logger.success(`[AccountManager] Discovered project: ${data.cloudaicompanionProject.id}`);
                return { project: data.cloudaicompanionProject.id, subscription: bestSubscription };
            }

            // 200 but no project here: keep the payload for onboarding, but
            // still try the remaining endpoint(s) first.
            if (!loadCodeAssistData || (data.allowedTiers?.length && !loadCodeAssistData.allowedTiers?.length)) {
                loadCodeAssistData = data;
            }
            logger.info(`[AccountManager] No project in loadCodeAssist response from ${endpoint}, trying next endpoint...`);
        } catch (error) {
            if (isPermanentAuthError(error)) break;
            lastError = error.message;
            logger.debug(`[AccountManager] loadCodeAssist error at ${endpoint}:`, error.message);
        }
    }

    if (gotSuccessfulResponse && loadCodeAssistData) {
        // Only use allowedTiers for onboarding (matching opencode-antigravity-auth and oauth.js)
        // Note: paidTier (g1-pro-tier, g1-ultra-tier) is NOT valid for onboardUser API
        const tierId = getDefaultTierId(loadCodeAssistData.allowedTiers) || 'free-tier';
        logger.info(`[AccountManager] Onboarding user with tier: ${tierId}`);

        const onboardedProject = await onboardImpl(
            token,
            tierId,
            projectId,
            undefined,
            undefined,
            { fetchImpl: options.fetchImpl }
        );
        if (onboardedProject) {
            logger.success(`[AccountManager] Successfully onboarded, project: ${onboardedProject}`);
            return { project: onboardedProject, subscription: bestSubscription };
        }

        logger.warn(`[AccountManager] Onboarding failed - account may not work correctly`);
    }

    if (!gotSuccessfulResponse) {
        logger.warn(`[AccountManager] loadCodeAssist failed for all endpoints: ${lastError}`);
    }

    if (projectId) {
        return { project: projectId, subscription: bestSubscription };
    }
    return { project: DEFAULT_PROJECT_ID, subscription: bestSubscription };
}

/**
 * Extract subscription tier from loadCodeAssist response
 *
 * @param {Object} data - loadCodeAssist response data
 * @returns {{tier: string, projectId: string|null, detectedAt: string}|null} Subscription info
 */
function extractSubscriptionFromResponse(data) {
    if (!data) return null;

    // Priority: paidTier > currentTier (consistent with model-api.js)
    let tier = 'unknown';
    let cloudProject = null;

    if (data.paidTier?.id) {
        tier = parseTierId(data.paidTier.id);
    } else if (data.currentTier?.id) {
        tier = parseTierId(data.currentTier.id);
    }

    if (typeof data.cloudaicompanionProject === 'string') {
        cloudProject = data.cloudaicompanionProject;
    } else if (data.cloudaicompanionProject?.id) {
        cloudProject = data.cloudaicompanionProject.id;
    }

    return {
        tier,
        projectId: cloudProject,
        detectedAt: new Date().toISOString()
    };
}

/**
 * Clear project cache for an account
 *
 * @param {Map} projectCache - Project cache map
 * @param {string|null} email - Email to clear cache for, or null to clear all
 */
export function clearProjectCache(projectCache, email = null) {
    if (email) {
        projectCache.delete(email);
    } else {
        projectCache.clear();
    }
}

/**
 * Clear token cache for an account
 *
 * @param {Map} tokenCache - Token cache map
 * @param {string|null} email - Email to clear cache for, or null to clear all
 */
export function clearTokenCache(tokenCache, email = null) {
    if (email) {
        tokenCache.delete(email);
    } else {
        tokenCache.clear();
    }
}
