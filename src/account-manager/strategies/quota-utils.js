/**
 * Shared quota helpers for account selection.
 *
 * Quota data is strictly per-model: `account.quota.models[modelId]` is the
 * only source for that model's remaining fraction. When the requested model
 * has no quota entry the fraction is UNKNOWN (null) — callers must not fall
 * back to another model's quota (e.g. a depleted flash model must not block
 * or rotate away from an opus request, and vice versa). Unknown quota never
 * blocks selection; it may only be treated as a neutral value for sorting.
 */

function finiteFraction(value) {
    return (typeof value === 'number' && Number.isFinite(value)) ? value : null;
}

/**
 * Remaining quota fraction (0-1) for exactly `modelId`, or null when unknown
 * (no modelId, no entry for that model, or a non-finite fraction).
 */
export function getModelQuotaFraction(account, modelId) {
    if (!modelId || typeof modelId !== 'string') return null;
    const models = account?.quota?.models;
    if (!models || typeof models !== 'object') return null;
    return finiteFraction(models[modelId]?.remainingFraction);
}

/**
 * Whether a quota entry describes a weekly window rather than a short
 * (e.g. 5-hour) window. Explicit markers win; otherwise a reset more than
 * 24h away, or a model id naming a weekly/argon window, counts as weekly.
 */
function isWeeklyQuotaEntry(modelId, info, now) {
    if (!info || typeof info !== 'object') return false;
    if (info.weekly === true || info.window === 'weekly' || info.period === 'weekly') return true;
    const id = String(modelId || '').toLowerCase();
    if (id.includes('weekly') || id.includes('argon')) return true;
    if (info.resetTime) {
        const resetAt = new Date(info.resetTime).getTime();
        if (Number.isFinite(resetAt) && resetAt - now > 24 * 3600 * 1000) return true;
    }
    return false;
}

/**
 * Weekly remaining fraction for exactly `modelId`, or null when unknown.
 *
 * Sources, in order:
 *  1. An explicit account-level weekly field
 *     (`quota.weeklyRemainingFraction`, `quota.weeklyFraction`, or
 *     `quota.weekly.remainingFraction`).
 *  2. The quota entry for `modelId` itself, but only when that entry is a
 *     weekly window (see isWeeklyQuotaEntry).
 *
 * Other models' entries are never consulted: taking the minimum across all
 * models let an unrelated model's weekly cap block the requested model.
 */
export function getWeeklyQuotaFraction(account, modelId = null) {
    const quota = account?.quota;
    if (!quota || typeof quota !== 'object') return null;

    const explicit = finiteFraction(quota.weeklyRemainingFraction)
        ?? finiteFraction(quota.weeklyFraction)
        ?? finiteFraction(quota.weekly?.remainingFraction);
    if (explicit !== null) return explicit;

    if (!modelId || typeof modelId !== 'string') return null;
    const models = quota.models;
    if (!models || typeof models !== 'object') return null;
    const info = models[modelId];
    if (!isWeeklyQuotaEntry(modelId, info, Date.now())) return null;
    return finiteFraction(info?.remainingFraction);
}
