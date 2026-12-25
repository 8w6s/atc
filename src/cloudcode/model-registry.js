/**
 * Model Registry
 *
 * Records per-model metadata from Cloud Code's fetchAvailableModels response so
 * model family / thinking support can be resolved from what the backend reports
 * (apiProvider, supportsThinking) when the model id itself doesn't say - e.g. a
 * new model shipped under a codename without "gemini" or "claude" in its id.
 *
 * Deliberately has no imports: constants.js reads from it, and model-api.js
 * (which imports constants.js) writes to it.
 */

const registry = new Map();
const MAX_REGISTRY_MODELS = 1000;

/**
 * Map a Cloud Code apiProvider value to a model family.
 * @param {string} apiProvider - e.g. 'API_PROVIDER_GOOGLE_GEMINI'
 * @returns {'claude' | 'gemini' | null}
 */
function familyFromProvider(apiProvider) {
    const provider = String(apiProvider || '').toUpperCase();
    if (provider.includes('GOOGLE_GEMINI')) return 'gemini';
    if (provider.includes('ANTHROPIC')) return 'claude';
    return null;
}

/**
 * Collect the ids the backend offers as selectable agent models
 * (agentModelSorts groups and tieredModelIds). Internal/tab-completion
 * models (tab_*, chat_*) never appear in these lists.
 * @param {Object} data - fetchAvailableModels response
 * @returns {Set<string>}
 */
function collectAgentModelIds(data) {
    const ids = new Set();
    const sorts = Array.isArray(data?.agentModelSorts) ? data.agentModelSorts : [];
    for (const sort of sorts) {
        const groups = Array.isArray(sort?.groups) ? sort.groups : [];
        for (const group of groups) {
            const modelIds = Array.isArray(group?.modelIds) ? group.modelIds : [];
            for (const id of modelIds) {
                if (typeof id === 'string') ids.add(id);
            }
        }
    }
    const tiered = data?.tieredModelIds && typeof data.tieredModelIds === 'object'
        ? data.tieredModelIds
        : {};
    for (const list of Object.values(tiered)) {
        if (Array.isArray(list)) {
            list.forEach(id => { if (typeof id === 'string') ids.add(id); });
        }
    }
    return ids;
}

/**
 * Whether the model id names its family itself (legacy name-based detection).
 * @param {string} modelId
 * @returns {boolean}
 */
function hasFamilyInName(modelId) {
    const lower = (modelId || '').toLowerCase();
    return lower.includes('claude') || lower.includes('gemini');
}

/**
 * Record model metadata from a fetchAvailableModels response.
 * Ids whose name already identifies the family are always recorded; other ids
 * only when the backend lists them as agent models with a Gemini/Anthropic
 * provider, so internal models (tab_*, chat_*) and other providers (gpt-oss)
 * stay excluded.
 * @param {Object} data - fetchAvailableModels response
 */
export function recordModels(data) {
    if (!data || !data.models || typeof data.models !== 'object' || Array.isArray(data.models)) return;
    const agentIds = collectAgentModelIds(data);

    for (const [modelId, modelData] of Object.entries(data.models)) {
        const family = familyFromProvider(modelData?.apiProvider);
        if (!hasFamilyInName(modelId) && !(family && agentIds.has(modelId))) continue;

        // Merge with what is already known instead of overwriting blindly:
        // responses differ per account/tier and may omit fields, and a
        // later sparse response must not erase a family/thinking flag an
        // earlier response established (that flipped codename models back
        // to family 'unknown'). Explicit values still win.
        const previous = registry.get(modelId);
        const maxOutputTokens = typeof modelData?.maxOutputTokens === 'number' &&
            Number.isFinite(modelData.maxOutputTokens) && modelData.maxOutputTokens > 0
            ? modelData.maxOutputTokens
            : (previous?.maxOutputTokens ?? null);

        registry.delete(modelId);
        registry.set(modelId, {
            family: family || previous?.family || null,
            supportsThinking: typeof modelData?.supportsThinking === 'boolean'
                ? modelData.supportsThinking
                : (previous?.supportsThinking ?? false),
            maxOutputTokens,
            displayName: (typeof modelData?.displayName === 'string' && modelData.displayName)
                ? modelData.displayName
                : (previous?.displayName ?? null)
        });
    }

    while (registry.size > MAX_REGISTRY_MODELS) {
        const oldestId = registry.keys().next().value;
        if (oldestId === undefined) break;
        registry.delete(oldestId);
    }
}

/**
 * Get recorded metadata for a model id.
 * @param {string} modelId
 * @returns {{family: 'claude'|'gemini'|null, supportsThinking: boolean, maxOutputTokens: number|null, displayName: string|null} | undefined}
 */
export function getRegisteredModel(modelId) {
    const entry = registry.get(modelId);
    // Return a copy so callers cannot mutate registry state.
    return entry ? { ...entry } : undefined;
}

/**
 * Clear all recorded metadata (used by tests).
 */
export function clearModelRegistry() {
    registry.clear();
}
