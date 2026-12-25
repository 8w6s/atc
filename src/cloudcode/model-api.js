/**
 * Model API for Cloud Code
 *
 * Handles model listing and quota retrieval from the Cloud Code API.
 */

import {
    ANTIGRAVITY_ENDPOINT_FALLBACKS,
    ANTIGRAVITY_HEADERS,
    LOAD_CODE_ASSIST_ENDPOINTS,
    LOAD_CODE_ASSIST_HEADERS,
    CLIENT_METADATA,
    getModelFamily,
    MODEL_VALIDATION_CACHE_TTL_MS
} from '../constants.js';
import crypto from 'crypto';
import { logger } from '../utils/logger.js';
import { throttledFetch } from '../utils/helpers.js';
import { recordModels } from './model-registry.js';
import { isAccountBanned, extractVerificationUrl } from './rate-limit-state.js';

// Model validation cache, keyed per account/project/token. Model
// availability differs by account tier, so a single shared cache let one
// account's model list validate (or reject) another account's requests,
// and concurrent populates for different accounts shared one fetch.
// Key: cacheKey -> { validModels, lastFetched, lastAttempt, fetchPromise }
// Map insertion order doubles as LRU order.
const modelCaches = new Map();
const MAX_MODEL_CACHES = 200;
// After a failed populate, don't refetch on every validation for a while;
// validation fails open in the meantime.
const FETCH_FAILURE_COOLDOWN_MS = 30 * 1000;

/**
 * Derive the cache key for an account. Prefers the explicit accountKey
 * (email) callers already pass, then project, then a token fingerprint
 * (never the raw token) so distinct accounts never share an entry even
 * when callers omit accountKey.
 */
function modelCacheKey(token, projectId = null, accountKey = null) {
    if (accountKey) {
        return projectId ? `acct:${accountKey}:${projectId}` : `acct:${accountKey}`;
    }
    const fingerprint = token
        ? crypto.createHash('sha256').update(String(token)).digest('hex').substring(0, 16)
        : 'no-token';
    return projectId ? `tok:${fingerprint}:${projectId}` : `tok:${fingerprint}`;
}

function getModelCacheEntry(key) {
    let entry = modelCaches.get(key);
    if (entry) {
        // Refresh LRU position
        modelCaches.delete(key);
        modelCaches.set(key, entry);
        return entry;
    }
    entry = { validModels: new Set(), lastFetched: 0, lastAttempt: 0, fetchPromise: null };
    modelCaches.set(key, entry);
    while (modelCaches.size > MAX_MODEL_CACHES) {
        const oldestKey = modelCaches.keys().next().value;
        if (oldestKey === undefined) break;
        modelCaches.delete(oldestKey);
    }
    return entry;
}

/**
 * Clear all per-account model validation caches (tests / explicit reset).
 */
export function clearModelCache() {
    modelCaches.clear();
}

/**
 * Check if a model is supported (Claude or Gemini, by name or backend provider)
 * @param {string} modelId - Model ID to check
 * @returns {boolean} True if model is supported
 */
function isSupportedModel(modelId) {
    const family = getModelFamily(modelId);
    return family === 'claude' || family === 'gemini';
}

/**
 * Whether a model id is an old Gemini generation (version below 3.5),
 * hidden from the /v1/models listing in favor of the current line. Claude
 * ids aren't versioned this way and are unaffected.
 * @param {string} modelId
 * @returns {boolean}
 */
function isOldGemini(modelId) {
    // 'gemini-pro-agent' carries no version number in its id at all - it's
    // an unversioned duplicate alias of gemini-3.1-pro-high, so it's always
    // old regardless of what the version regex below would say.
    if (modelId === 'gemini-pro-agent') return true;

    const match = modelId.match(/^gemini-(\d+(?:\.\d+)?)/);
    return !!match && parseFloat(match[1]) < 3.5;
}

/**
 * Whether a model id is a backend placeholder for a model the account can't
 * use (e.g. 'gemini-4-argon-disabled' on free-tier accounts), hidden from the
 * /v1/models listing since requests to it can't succeed.
 * @param {string} modelId
 * @returns {boolean}
 */
function isDisabledPlaceholder(modelId) {
    return modelId.endsWith('-disabled');
}

/**
 * List available models in Anthropic API format
 * Fetches models dynamically from the Cloud Code API
 *
 * @param {string} token - OAuth access token
 * @returns {Promise<{object: string, data: Array<{id: string, object: string, created: number, owned_by: string, description: string}>}>} List of available models
 */
export async function listModels(token, projectId = null, accountKey = null, options = null) {
    const data = await fetchAvailableModels(token, projectId, accountKey, options);
    if (!data || !data.models || typeof data.models !== 'object') {
        return { object: 'list', data: [] };
    }

    recordModels(data);
    const supportedEntries = Object.entries(data.models).filter(([modelId]) => isSupportedModel(modelId));

    // Warm this account's model validation cache with every supported id,
    // unfiltered - isValidModel() (the actual request-time gate) must keep
    // accepting an id a client already has configured even if it's hidden
    // from the listing below.
    const entry = getModelCacheEntry(modelCacheKey(token, projectId, accountKey));
    entry.validModels = new Set(supportedEntries.map(([modelId]) => modelId));
    entry.lastFetched = Date.now();
    entry.lastAttempt = entry.lastFetched;

    const modelList = supportedEntries
        .filter(([modelId]) => !isOldGemini(modelId) && !isDisabledPlaceholder(modelId))
        .map(([modelId, modelData]) => ({
            id: modelId,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: 'anthropic',
            description: modelData?.displayName || modelId
        }));

    return {
        object: 'list',
        data: modelList
    };
}

/**
 * Fetch available models with quota info from Cloud Code API
 * Returns model quotas including remaining fraction and reset time
 *
 * @param {string} token - OAuth access token
 * @param {string} [projectId] - Optional project ID for accurate quota info
 * @returns {Promise<Object>} Raw response from fetchAvailableModels API
 */
export async function fetchAvailableModels(token, projectId = null, accountKey = null, options = null) {
    const fetchImpl = options?.fetchImpl || throttledFetch;
    const headers = {
        ...ANTIGRAVITY_HEADERS,
        'Authorization': `Bearer ${token}`
    };

    // Include project ID in body for accurate quota info (per Quotio implementation)
    const body = projectId ? { project: projectId } : {};

    for (const endpoint of ANTIGRAVITY_ENDPOINT_FALLBACKS) {
        try {
            const url = `${endpoint}/v1internal:fetchAvailableModels`;
            const response = await fetchImpl(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                accountKey
            });

            if (!response.ok) {
                const errorText = await response.text();
                logger.warn(`[CloudCode] fetchAvailableModels error at ${endpoint}: ${response.status}`);
                if (response.status === 403) {
                    if (isAccountBanned(errorText)) {
                        throw new Error(`ACCOUNT_BANNED: ${errorText}`);
                    }
                    const verifyUrl = extractVerificationUrl(errorText);
                    if (verifyUrl) {
                        const err = new Error(`VALIDATION_REQUIRED: ${errorText}`);
                        err.verifyUrl = verifyUrl;
                        throw err;
                    }
                    throw new Error(`ACCOUNT_FORBIDDEN: ${errorText}`);
                }
                continue;
            }

            return await response.json();
        } catch (error) {
            if (error.message?.startsWith('ACCOUNT_BANNED:') ||
                error.message?.startsWith('VALIDATION_REQUIRED:') ||
                error.message?.startsWith('ACCOUNT_FORBIDDEN:')) {
                throw error;
            }
            logger.warn(`[CloudCode] fetchAvailableModels failed at ${endpoint}:`, error.message);
        }
    }

    throw new Error('Failed to fetch available models from all endpoints');
}

/**
 * Get model quotas for an account
 * Extracts quota info (remaining fraction and reset time) for each model
 *
 * @param {string} token - OAuth access token
 * @param {string} [projectId] - Optional project ID for accurate quota info
 * @param {string|null} [accountKey] - Optional account identifier for socket isolation
 * @returns {Promise<Object>} Map of modelId -> { remainingFraction, resetTime }
 */
export async function getModelQuotas(token, projectId = null, accountKey = null, options = null) {
    const data = await fetchAvailableModels(token, projectId, accountKey, options);
    if (!data || !data.models || typeof data.models !== 'object') return {};
    recordModels(data);

    const quotas = {};
    for (const [modelId, modelData] of Object.entries(data.models)) {
        // Only include Claude and Gemini models
        if (!isSupportedModel(modelId)) continue;

        if (modelData?.quotaInfo) {
            quotas[modelId] = {
                // When remainingFraction is missing but resetTime is present, quota is exhausted (0%)
                remainingFraction: modelData.quotaInfo.remainingFraction ?? (modelData.quotaInfo.resetTime ? 0 : null),
                resetTime: modelData.quotaInfo.resetTime ?? null
            };
        }
    }

    return quotas;
}

/**
 * Parse tier ID string to determine subscription level
 * @param {string} tierId - The tier ID from the API
 * @returns {'free' | 'pro' | 'ultra' | 'unknown'} The subscription tier
 */
export function parseTierId(tierId) {
    if (!tierId || typeof tierId !== 'string') return 'unknown';
    const lower = tierId.toLowerCase();

    // Google AI Plans hierarchy: free < plus < pro < ultra
    if (lower.includes('ultra')) {
        return 'ultra';
    }
    if (lower.includes('pro') || lower.includes('premium') || lower === 'standard-tier') {
        return 'pro';
    }
    if (lower.includes('plus')) {
        return 'plus';
    }
    if (lower.includes('free') || lower === 'free-tier') {
        return 'free';
    }
    return 'unknown';
}

/**
 * Get subscription tier for an account
 * Calls loadCodeAssist API to discover project ID and subscription tier
 *
 * @param {string} token - OAuth access token
 * @param {string|null} [accountKey] - Optional account identifier for socket isolation
 * @param {Object} [options]
 * @param {Function} [options.fetchImpl] - Fetch implementation override (tests)
 * @returns {Promise<{tier: string, projectId: string|null}>} Subscription tier
 *   (free/plus/pro/ultra) and project ID. When every endpoint fails (network
 *   error, 5xx, ...) the tier is 'unknown', NOT 'free': callers persist the
 *   result, and a transient failure must not downgrade a paid account to
 *   free. 'unknown' also reads as "not detected" to existing callers, so
 *   they re-detect instead of trusting a cached downgrade.
 */
export async function getSubscriptionTier(token, accountKey = null, options = null) {
    const fetchImpl = options?.fetchImpl || throttledFetch;
    const headers = {
        ...LOAD_CODE_ASSIST_HEADERS,
        'Authorization': `Bearer ${token}`
    };

    for (const endpoint of LOAD_CODE_ASSIST_ENDPOINTS) {
        try {
            const url = `${endpoint}/v1internal:loadCodeAssist`;
            const response = await fetchImpl(url, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    metadata: CLIENT_METADATA,
                    mode: 1
                }),
                accountKey
            });

            if (!response.ok) {
                const errorText = await response.text().catch(() => '');
                logger.warn(`[CloudCode] loadCodeAssist error at ${endpoint}: ${response.status}`);
                if (response.status === 403) {
                    if (isAccountBanned(errorText)) {
                        throw new Error(`ACCOUNT_BANNED: ${errorText}`);
                    }
                    const verifyUrl = extractVerificationUrl(errorText);
                    if (verifyUrl) {
                        const err = new Error(`VALIDATION_REQUIRED: ${errorText}`);
                        err.verifyUrl = verifyUrl;
                        throw err;
                    }
                    throw new Error(`ACCOUNT_FORBIDDEN: ${errorText}`);
                }
                continue;
            }

            const data = (await response.json()) || {};

            // Debug: Log all tier-related fields from the response
            logger.debug(`[CloudCode] loadCodeAssist tier data: paidTier=${JSON.stringify(data.paidTier)}, currentTier=${JSON.stringify(data.currentTier)}, allowedTiers=${JSON.stringify(data.allowedTiers?.map(t => ({ id: t?.id, isDefault: t?.isDefault })))}`);

            // Extract project ID
            let projectId = null;
            if (typeof data.cloudaicompanionProject === 'string') {
                projectId = data.cloudaicompanionProject;
            } else if (data.cloudaicompanionProject?.id) {
                projectId = data.cloudaicompanionProject.id;
            }

            // Extract subscription tier
            // Priority: paidTier > currentTier > allowedTiers
            // - paidTier.id: "g1-pro-tier", "g1-ultra-tier" (Google One subscription)
            // - currentTier.id: "standard-tier" (pro), "free-tier" (free)
            // - allowedTiers: fallback when currentTier is missing
            // Note: paidTier is sometimes missing from the response even for Pro accounts
            let tier = 'unknown';
            let tierId = null;
            let tierSource = null;

            // 1. Check paidTier first (Google One AI subscription - most reliable)
            if (data.paidTier?.id) {
                tierId = data.paidTier.id;
                tier = parseTierId(tierId);
                tierSource = 'paidTier';
            }

            // 2. Fall back to currentTier if paidTier didn't give us a tier
            if (tier === 'unknown' && data.currentTier?.id) {
                tierId = data.currentTier.id;
                tier = parseTierId(tierId);
                tierSource = 'currentTier';
            }

            // 3. Fall back to allowedTiers (find the default or first non-free tier)
            if (tier === 'unknown' && Array.isArray(data.allowedTiers) && data.allowedTiers.length > 0) {
                // First look for the default tier
                let defaultTier = data.allowedTiers.find(t => t?.isDefault);
                if (!defaultTier) {
                    defaultTier = data.allowedTiers[0];
                }
                if (defaultTier?.id) {
                    tierId = defaultTier.id;
                    tier = parseTierId(tierId);
                    tierSource = 'allowedTiers';
                }
            }

            logger.debug(`[CloudCode] Subscription detected: ${tier} (tierId: ${tierId}, source: ${tierSource}), Project: ${projectId}`);

            return { tier, projectId };
        } catch (error) {
            if (error.message?.startsWith('ACCOUNT_BANNED:') ||
                error.message?.startsWith('VALIDATION_REQUIRED:') ||
                error.message?.startsWith('ACCOUNT_FORBIDDEN:')) {
                throw error;
            }
            logger.warn(`[CloudCode] loadCodeAssist failed at ${endpoint}:`, error.message);
        }
    }

    // All endpoints failed: report 'unknown' so callers do not persist a
    // bogus 'free' downgrade over a previously detected paid tier.
    logger.warn('[CloudCode] Failed to detect subscription tier from all endpoints. Returning unknown.');
    return { tier: 'unknown', projectId: null };
}

/**
 * Populate one account's model validation cache. Concurrent populates for
 * the same account share a single fetch; different accounts fetch (and
 * cache) independently, so one account's result never serves another.
 * @param {string} token - OAuth access token
 * @param {string} [projectId] - Optional project ID
 * @param {string|null} [accountKey] - Optional account identifier
 * @param {Object} [options]
 * @returns {Promise<Object>} The account's cache entry
 */
async function populateModelCache(token, projectId = null, accountKey = null, options = null) {
    const entry = getModelCacheEntry(modelCacheKey(token, projectId, accountKey));
    const now = Date.now();

    // Check if cache is fresh
    if (entry.validModels.size > 0 && (now - entry.lastFetched) < MODEL_VALIDATION_CACHE_TTL_MS) {
        return entry;
    }

    // If already fetching for this account, wait for it
    if (entry.fetchPromise) {
        await entry.fetchPromise;
        return entry;
    }

    // A recent failed attempt: fail open without hammering upstream
    if (entry.validModels.size === 0 && entry.lastAttempt &&
        (now - entry.lastAttempt) < FETCH_FAILURE_COOLDOWN_MS) {
        return entry;
    }

    entry.lastAttempt = now;
    const fetchPromise = (async () => {
        try {
            const data = await fetchAvailableModels(token, projectId, accountKey, options);
            if (data && data.models && typeof data.models === 'object') {
                recordModels(data);
                const validIds = Object.keys(data.models).filter(modelId => isSupportedModel(modelId));
                entry.validModels = new Set(validIds);
                entry.lastFetched = Date.now();
                logger.debug(`[CloudCode] Model cache populated with ${validIds.length} models`);
            }
        } catch (error) {
            logger.warn(`[CloudCode] Failed to populate model cache: ${error.message}`);
            // Don't throw - validation should degrade gracefully
        } finally {
            if (entry.fetchPromise === fetchPromise) {
                entry.fetchPromise = null;
            }
        }
    })();
    entry.fetchPromise = fetchPromise;

    await fetchPromise;
    return entry;
}

/**
 * Seed per-account validation caches from persisted account quota data, so
 * validation works before the first live fetch. Each account seeds only
 * its own entry; accounts without an email cannot be keyed and are skipped.
 * A seed never overwrites a fresher live entry, and its freshness is the
 * quota check time, so stale seeds expire via the normal TTL.
 * @param {Array<Object>} accounts
 */
export function seedModelCacheFromAccounts(accounts = []) {
    if (!Array.isArray(accounts)) return;
    for (const acc of accounts) {
        const models = acc?.quota?.models;
        if (!acc?.email || !models || typeof models !== 'object') continue;
        const ids = new Set(
            Object.keys(models).filter(modelId => isSupportedModel(modelId))
        );
        // Quota maps can be partial; require a plausible full list before
        // letting it reject model ids.
        if (ids.size < 3) continue;

        const parsedChecked = typeof acc.quota?.lastChecked === 'number'
            ? acc.quota.lastChecked
            : Date.parse(acc.quota?.lastChecked || '');
        const lastChecked = Number.isFinite(parsedChecked) && parsedChecked > 0
            ? parsedChecked
            : Date.now();
        const projectId = acc.subscription?.projectId || acc.projectId || null;
        const keys = [modelCacheKey(null, null, acc.email)];
        if (projectId) keys.push(modelCacheKey(null, projectId, acc.email));

        for (const key of keys) {
            const entry = getModelCacheEntry(key);
            if (entry.validModels.size > 0 && entry.lastFetched >= lastChecked) continue;
            entry.validModels = new Set(ids);
            entry.lastFetched = lastChecked;
        }
    }
}

/**
 * Check if a model ID is valid for this account (exists in its available
 * models list). Uses that account's cached list with TTL-based refresh.
 * @param {string} modelId - Model ID to validate
 * @param {string} token - OAuth access token for cache population
 * @param {string} [projectId] - Optional project ID
 * @param {string|null} [accountKey] - Optional account identifier
 * @param {Object} [options]
 * @param {Function} [options.fetchImpl] - Fetch implementation override (tests)
 * @returns {Promise<boolean>} True if model is valid (fails open when the
 *   account's model list cannot be fetched)
 */
export async function isValidModel(modelId, token, projectId = null, accountKey = null, options = null) {
    if (!modelId || typeof modelId !== 'string') return false;
    try {
        const entry = await populateModelCache(token, projectId, accountKey, options);

        // If this account's cache is populated, validate against it
        if (entry.validModels.size > 0) {
            return entry.validModels.has(modelId);
        }

        // Cache empty (fetch failed) - fail open, let API validate
        return true;
    } catch (error) {
        logger.debug(`[CloudCode] Model validation error: ${error.message}`);
        // Fail open - let the API validate
        return true;
    }
}
