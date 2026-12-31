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
import { logger } from '../utils/logger.js';
import { throttledFetch } from '../utils/helpers.js';
import { recordModels } from './model-registry.js';
import { isAccountBanned, extractVerificationUrl } from './rate-limit-state.js';

// Model validation cache
const modelCache = {
    validModels: new Set(),
    lastFetched: 0,
    fetchPromise: null  // Prevents concurrent fetches
};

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
export async function listModels(token, projectId = null, accountKey = null) {
    const data = await fetchAvailableModels(token, projectId, accountKey);
    if (!data || !data.models) {
        return { object: 'list', data: [] };
    }

    recordModels(data);
    const supportedEntries = Object.entries(data.models).filter(([modelId]) => isSupportedModel(modelId));

    // Warm the model validation cache with every supported id, unfiltered -
    // isValidModel() (the actual request-time gate) must keep accepting an
    // id a client already has configured even if it's hidden from the
    // listing below.
    modelCache.validModels = new Set(supportedEntries.map(([modelId]) => modelId));
    modelCache.lastFetched = Date.now();

    const modelList = supportedEntries
        .filter(([modelId]) => !isOldGemini(modelId) && !isDisabledPlaceholder(modelId))
        .map(([modelId, modelData]) => ({
            id: modelId,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: 'anthropic',
            description: modelData.displayName || modelId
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
export async function fetchAvailableModels(token, projectId = null, accountKey = null) {
    const headers = {
        ...ANTIGRAVITY_HEADERS,
        'Authorization': `Bearer ${token}`
    };

    // Include project ID in body for accurate quota info (per Quotio implementation)
    const body = projectId ? { project: projectId } : {};

    // A non-ban 403 can be endpoint-specific (daily vs prod), so it is only
    // surfaced after every endpoint has answered 403 — antigravity-claude-proxy
    // likewise keeps trying endpoints and only stops early for a true ban.
    let deferred403 = null;
    for (const endpoint of ANTIGRAVITY_ENDPOINT_FALLBACKS) {
        try {
            const url = `${endpoint}/v1internal:fetchAvailableModels`;
            const response = await throttledFetch(url, {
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
                        deferred403 = err;
                    } else if (!deferred403) {
                        deferred403 = new Error(`ACCOUNT_FORBIDDEN: ${errorText}`);
                    }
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

    if (deferred403) throw deferred403;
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
export async function getModelQuotas(token, projectId = null, accountKey = null) {
    const data = await fetchAvailableModels(token, projectId, accountKey);
    if (!data || !data.models) return {};
    recordModels(data);

    const quotas = {};
    for (const [modelId, modelData] of Object.entries(data.models)) {
        // Only include Claude and Gemini models
        if (!isSupportedModel(modelId)) continue;

        if (modelData.quotaInfo) {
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
    if (!tierId) return 'unknown';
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
 * @returns {Promise<{tier: string, projectId: string|null}>} Subscription tier (free/pro/ultra) and project ID
 */
export async function getSubscriptionTier(token, accountKey = null) {
    const headers = {
        ...LOAD_CODE_ASSIST_HEADERS,
        'Authorization': `Bearer ${token}`
    };

    let deferred403 = null;
    for (const endpoint of LOAD_CODE_ASSIST_ENDPOINTS) {
        try {
            const url = `${endpoint}/v1internal:loadCodeAssist`;
            const response = await throttledFetch(url, {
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
                        deferred403 = err;
                    } else if (!deferred403) {
                        deferred403 = new Error(`ACCOUNT_FORBIDDEN: ${errorText}`);
                    }
                }
                continue;
            }

            const data = await response.json();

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

    if (deferred403) throw deferred403;

    // Fallback: return default values if all endpoints fail
    logger.warn('[CloudCode] Failed to detect subscription tier from all endpoints. Defaulting to free.');
    return { tier: 'free', projectId: null };
}

/**
 * Populate the model validation cache
 * @param {string} token - OAuth access token
 * @param {string} [projectId] - Optional project ID
 * @returns {Promise<void>}
 */
async function populateModelCache(token, projectId = null, accountKey = null) {
    const now = Date.now();

    // Check if cache is fresh
    if (modelCache.validModels.size > 0 && (now - modelCache.lastFetched) < MODEL_VALIDATION_CACHE_TTL_MS) {
        return;
    }

    // If already fetching, wait for it
    if (modelCache.fetchPromise) {
        await modelCache.fetchPromise;
        return;
    }

    // Start fetch
    modelCache.fetchPromise = (async () => {
        try {
            const data = await fetchAvailableModels(token, projectId, accountKey);
            if (data && data.models) {
                recordModels(data);
                const validIds = Object.keys(data.models).filter(modelId => isSupportedModel(modelId));
                modelCache.validModels = new Set(validIds);
                modelCache.lastFetched = Date.now();
                logger.debug(`[CloudCode] Model cache populated with ${validIds.length} models`);
            }
        } catch (error) {
            logger.warn(`[CloudCode] Failed to populate model cache: ${error.message}`);
            // Don't throw - validation should degrade gracefully
        } finally {
            modelCache.fetchPromise = null;
        }
    })();

    await modelCache.fetchPromise;
}

/**
 * Check if a model ID is valid (exists in the available models list)
 * Uses a cached model list with TTL-based refresh
 * @param {string} modelId - Model ID to validate
 * @param {string} token - OAuth access token for cache population
 * @param {string} [projectId] - Optional project ID
 * @returns {Promise<boolean>} True if model is valid
 */
export function seedModelCacheFromAccounts(accounts = []) {
    if (!Array.isArray(accounts) || modelCache.validModels.size > 0) return;
    const ids = new Set();
    for (const acc of accounts) {
        const models = acc?.quota?.models;
        if (!models || typeof models !== 'object') continue;
        for (const modelId of Object.keys(models)) {
            if (isSupportedModel(modelId)) {
                ids.add(modelId);
            }
        }
    }
    if (ids.size >= 3) {
        modelCache.validModels = ids;
        modelCache.lastFetched = Date.now();
    }
}

export async function isValidModel(modelId, token, projectId = null, accountKey = null) {
    try {
        // Populate cache if needed
        await populateModelCache(token, projectId, accountKey);

        // If cache is populated, validate against it
        if (modelCache.validModels.size > 0) {
            return modelCache.validModels.has(modelId);
        }

        // Cache empty (fetch failed) - fail open, let API validate
        return true;
    } catch (error) {
        logger.debug(`[CloudCode] Model validation error: ${error.message}`);
        // Fail open - let the API validate
        return true;
    }
}


/**
 * Fetch grouped quota windows (5-hour / weekly) via retrieveUserQuotaSummary.
 * fetchAvailableModels quotaInfo is per-model pressure only; this endpoint is
 * the only source of the real window buckets. Returns null on failure so
 * callers can fall back to per-model quota.
 */
export async function fetchQuotaSummary(token, projectId = null, accountKey = null) {
    const headers = { ...ANTIGRAVITY_HEADERS, 'Authorization': `Bearer ${token}` };
    const body = projectId ? { project: projectId } : {};
    const endpoints = ['https://daily-cloudcode-pa.sandbox.googleapis.com', ...ANTIGRAVITY_ENDPOINT_FALLBACKS];
    for (const endpoint of endpoints) {
        try {
            const response = await throttledFetch(`${endpoint}/v1internal:retrieveUserQuotaSummary`, {
                method: 'POST', headers, body: JSON.stringify(body), accountKey
            });
            if (!response.ok) {
                logger.warn(`[CloudCode] retrieveUserQuotaSummary error at ${endpoint}: ${response.status}`);
                if (response.status === 429) return null; // stop, do not fan out
                continue;
            }
            const data = await response.json();
            const groups = (data.groups || []).map((g) => ({
                displayName: g.displayName || '',
                buckets: (g.buckets || []).map((b) => ({
                    bucketId: b.bucketId || null,
                    window: b.window || null,
                    remainingFraction: typeof b.remainingFraction === 'number' ? b.remainingFraction : null,
                    resetTime: b.resetTime && new Date(b.resetTime).getTime() > 946684800000 ? b.resetTime : null,
                    displayName: b.displayName || null
                }))
            }));
            return groups.length ? groups : null;
        } catch (error) {
            logger.warn(`[CloudCode] retrieveUserQuotaSummary failed at ${endpoint}:`, error.message);
        }
    }
    return null;
}
