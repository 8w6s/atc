import { BaseStrategy, clampIndex } from './base-strategy.js';
import { MAX_WAIT_BEFORE_ERROR_MS } from '../../constants.js';
import { normalizeEmail } from '../rate-limits.js';
import { getModelQuotaFraction, getWeeklyQuotaFraction } from './quota-utils.js';
import { logger } from '../../utils/logger.js';

export const CUSTOM_BASE_CORES = ['locked', 'day-slots', 'session-idle', 'sticky-floor', 'quota-step'];
export const CUSTOM_CANDIDATE_ORDERS = ['highest-5h', 'highest-weekly', 'lru', 'sequential'];
export const CUSTOM_UNAVAILABLE_POLICIES = ['failover', 'wait'];

export function slugifyProfileId(name) {
    const clean = String(name || 'custom')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28);
    return clean || 'custom-profile';
}

/** Stable short hash (FNV-1a) of a profile's full identity. */
function profileIdentityHash(raw = {}) {
    const identity = [
        String(raw.name || ''),
        String(raw.baseCore || ''),
        String(raw.maxDailyAccounts ?? ''),
        String(raw.requireIdleGap ?? ''),
        String(raw.minIdleSec ?? ''),
        String(raw.minStaySec ?? ''),
        String(raw.quotaStepPct ?? ''),
        String(raw.floor5hPct ?? ''),
        String(raw.floorWeeklyPct ?? ''),
        String(raw.candidateOrder || ''),
        String(raw.onUnavailable || '')
    ].join('\n');
    let hash = 0x811c9dc5;
    for (let i = 0; i < identity.length; i++) {
        hash ^= identity.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0').slice(0, 6);
}

/**
 * Unique id for every profile in a list, in list order.
 *
 * Base slugs collide easily ("My Mode!" vs "My Mode?", or any two
 * non-ASCII names, which slugify to the same fallback). When a base slug
 * is shared, each colliding profile gets a stable suffix hashed from its
 * full name + parameters, so `custom:<id>` resolves to exactly one
 * profile. Fully identical duplicates additionally get their duplicate
 * index appended. Non-colliding profiles keep their plain slug, so
 * existing stored strategy names keep working.
 *
 * NOTE for the dashboard (outside this module): profile creation/listing
 * should persist and display these resolved ids (see listCustomProfiles
 * in strategies/index.js); saving a new profile by plain slug can still
 * overwrite a colliding sibling there.
 */
export function resolveCustomProfileIds(profiles = []) {
    const list = Array.isArray(profiles) ? profiles : [];
    const baseSlugs = list.map(p => slugifyProfileId(p?.id || p?.name));
    const slugCounts = new Map();
    for (const slug of baseSlugs) slugCounts.set(slug, (slugCounts.get(slug) || 0) + 1);

    const used = new Set();
    return list.map((profile, index) => {
        const base = baseSlugs[index];
        if (slugCounts.get(base) === 1 && !used.has(base)) {
            used.add(base);
            return base;
        }
        const stem = base.slice(0, 21).replace(/-+$/, '') || 'custom-profile';
        let candidate = `${stem}-${profileIdentityHash(profile)}`;
        if (used.has(candidate)) {
            // Identical name + parameters: disambiguate by list position.
            let n = 2;
            while (used.has(`${candidate}-${n}`)) n++;
            candidate = `${candidate}-${n}`;
        }
        used.add(candidate);
        return candidate;
    });
}

export function normalizeCustomProfile(raw = {}, resolvedId = null) {
    const name = String(raw.name || 'Custom Safe Profile').trim().slice(0, 32) || 'Custom Safe Profile';
    const id = resolvedId || slugifyProfileId(raw.id || name);
    const baseCore = CUSTOM_BASE_CORES.includes(raw.baseCore) ? raw.baseCore : 'day-slots';
    const maxDailyAccounts = Math.max(0, Math.min(10, Number.isFinite(Number(raw.maxDailyAccounts)) ? Math.round(Number(raw.maxDailyAccounts)) : 2));
    const requireIdleGap = raw.requireIdleGap !== undefined ? Boolean(raw.requireIdleGap) : true;
    const minIdleSec = Math.max(0, Math.min(3600, Number.isFinite(Number(raw.minIdleSec)) ? Math.round(Number(raw.minIdleSec)) : 180));
    const minStaySec = Math.max(0, Math.min(7200, Number.isFinite(Number(raw.minStaySec)) ? Math.round(Number(raw.minStaySec)) : 600));
    const quotaStepPct = Math.max(0, Math.min(80, Number.isFinite(Number(raw.quotaStepPct)) ? Math.round(Number(raw.quotaStepPct)) : 10));
    const floor5hPct = Math.max(0, Math.min(50, Number.isFinite(Number(raw.floor5hPct)) ? Math.round(Number(raw.floor5hPct)) : 15));
    const floorWeeklyPct = Math.max(0, Math.min(50, Number.isFinite(Number(raw.floorWeeklyPct)) ? Math.round(Number(raw.floorWeeklyPct)) : 15));
    const candidateOrder = CUSTOM_CANDIDATE_ORDERS.includes(raw.candidateOrder) ? raw.candidateOrder : 'highest-5h';
    const onUnavailable = CUSTOM_UNAVAILABLE_POLICIES.includes(raw.onUnavailable) ? raw.onUnavailable : 'failover';

    return {
        id,
        name,
        baseCore,
        maxDailyAccounts,
        requireIdleGap,
        minIdleSec,
        minStaySec,
        quotaStepPct,
        floor5hPct,
        floorWeeklyPct,
        candidateOrder,
        onUnavailable
    };
}

/*
 * Score a user-authored profile's anti-ban posture directly from its concrete
 * parameters so the TUI and Load Balancer selector always show an honest risk
 * badge ([safest] through [high-risk]) alongside custom profiles.
 */
export function evaluateCustomProfileRisk(rawProfile = {}) {
    const p = normalizeCustomProfile(rawProfile);

    if (p.baseCore === 'locked' || p.maxDailyAccounts === 1 || p.onUnavailable === 'wait') {
        return {
            riskTag: 'safest',
            riskColor: '\x1b[1;38;5;49m',
            summary: 'Single-account isolation or wait-in-place policy; zero automatic multi-account hopping'
        };
    }

    if (
        (p.maxDailyAccounts > 0 && p.maxDailyAccounts <= 2 && (p.minStaySec >= 300 || (p.requireIdleGap && p.minIdleSec >= 120))) ||
        (p.minStaySec >= 600 && p.requireIdleGap && p.minIdleSec >= 120)
    ) {
        return {
            riskTag: 'low-risk',
            riskColor: '\x1b[38;5;120m',
            summary: `Capped daily exposure (${p.maxDailyAccounts || 'all'}/day) with natural stay (${p.minStaySec}s) & idle handover`
        };
    }

    if (p.minStaySec < 60 && !p.requireIdleGap && p.quotaStepPct > 0 && p.quotaStepPct <= 3) {
        return {
            riskTag: 'high-risk',
            riskColor: '\x1b[1;38;5;196m',
            summary: 'Aggressive sub-minute switching on tiny quota steps creates rapid multi-account bursts'
        };
    }

    if (p.minStaySec < 120 && !p.requireIdleGap) {
        return {
            riskTag: 'elevated',
            riskColor: '\x1b[38;5;208m',
            summary: 'Short stay window without idle-gap guard can switch mid-conversation under heavy load'
        };
    }

    return {
        riskTag: 'moderate',
        riskColor: '\x1b[38;5;220m',
        summary: `Controlled rotation (stay >=${p.minStaySec}s, step ${p.quotaStepPct || 'drain'}%, floor ${p.floor5hPct}%/${p.floorWeeklyPct}%)`
    };
}

export class CustomStrategy extends BaseStrategy {
    #profile;
    #dayKey = '';
    #dailyAllowed = new Set(); // normalized emails
    #boundEmail = null; // normalized
    #boundSince = 0;
    #startFiveFrac = null;
    #lastRequestAt = 0;

    constructor(profile = {}, strategyConfig = {}) {
        super(strategyConfig);
        // Preserve an already-resolved unique id (may exceed the 28-char
        // base slug when it carries a collision suffix).
        const resolvedId = (typeof profile?.id === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(profile.id))
            ? profile.id
            : null;
        this.#profile = normalizeCustomProfile(profile, resolvedId);
    }

    getProfile() {
        return this.#profile;
    }

    #todayKey() {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    // Quota for exactly the requested model; unknown (null) never blocks.
    #getFiveFrac(account, modelId) {
        return getModelQuotaFraction(account, modelId);
    }

    // Weekly quota for exactly the requested model / explicit weekly field.
    #getWeeklyFrac(account, modelId) {
        return getWeeklyQuotaFraction(account, modelId);
    }

    #sortCandidates(candidates, modelId, currentIndex) {
        const order = this.#profile.candidateOrder;
        const copy = [...candidates];
        // Unknown quota sorts as neutral; it is not treated as depleted.
        if (order === 'highest-5h') {
            copy.sort((a, b) => ((this.#getFiveFrac(b.account, modelId) ?? 0.5) - (this.#getFiveFrac(a.account, modelId) ?? 0.5)) || (a.index - b.index));
        } else if (order === 'highest-weekly') {
            copy.sort((a, b) => ((this.#getWeeklyFrac(b.account, modelId) ?? 0.8) - (this.#getWeeklyFrac(a.account, modelId) ?? 0.8)) || (a.index - b.index));
        } else if (order === 'lru') {
            copy.sort((a, b) => ((a.account.lastUsed || 0) - (b.account.lastUsed || 0)) || (a.index - b.index));
        } else {
            copy.sort((a, b) => {
                const da = (a.index - currentIndex + 1000) % 1000;
                const db = (b.index - currentIndex + 1000) % 1000;
                return da - db;
            });
        }
        return copy;
    }

    #isAboveCustomFloors(account, modelId) {
        const floor5h = this.#profile.floor5hPct / 100;
        const floorWeekly = this.#profile.floorWeeklyPct / 100;
        if (floor5h > 0) {
            const f5 = this.#getFiveFrac(account, modelId);
            if (f5 !== null && f5 <= floor5h) return false;
        }
        if (floorWeekly > 0) {
            const fw = this.#getWeeklyFrac(account, modelId);
            if (fw !== null && fw <= floorWeekly) return false;
        }
        return true;
    }

    /**
     * Maintain today's daily slot set.
     *
     * On a new day the set is elected from scratch (preferred/current
     * account first). Within a day, slots whose account was deleted,
     * disabled, or marked invalid are released and backfilled with other
     * usable accounts, so disabling a daily slot mid-day cannot strand
     * the strategy returning null until midnight. Transient blocks
     * (rate limit, cooldown, runtime blocks) do NOT release a slot: the
     * account is expected back, and swapping it out would expose an extra
     * account that day for a temporary condition.
     */
    #refreshDailySlots(accounts, preferredIdx, modelId) {
        const cap = this.#profile.maxDailyAccounts;
        const today = this.#todayKey();
        if (this.#dayKey !== today) {
            this.#dayKey = today;
            this.#dailyAllowed.clear();
        }
        if (cap <= 0) return;

        const byEmail = new Map(accounts.map(a => [normalizeEmail(a.email), a]));
        for (const email of [...this.#dailyAllowed]) {
            const acc = byEmail.get(email);
            if (!acc || acc.enabled === false || acc.isInvalid) {
                this.#dailyAllowed.delete(email);
            }
        }
        if (this.#dailyAllowed.size >= cap) return;

        const usable = accounts
            .map((account, index) => ({ account, index }))
            .filter(it => this.isAccountUsable(it.account, modelId)
                && !this.#dailyAllowed.has(normalizeEmail(it.account.email)));
        if (usable.length === 0) return;

        // On first election of the day, keep the current account if usable.
        if (this.#dailyAllowed.size === 0) {
            const preferred = usable.find(u => u.index === preferredIdx);
            if (preferred) this.#dailyAllowed.add(normalizeEmail(preferred.account.email));
        }
        for (const item of this.#sortCandidates(usable, modelId, preferredIdx)) {
            if (this.#dailyAllowed.size >= cap) break;
            this.#dailyAllowed.add(normalizeEmail(item.account.email));
        }
    }

    /**
     * Admit an account into the daily set when there is no in-set
     * alternative. Evicts a currently-unusable slot first so the set size
     * stays within the daily cap whenever possible.
     */
    #admitToDaily(accounts, account, modelId) {
        const cap = this.#profile.maxDailyAccounts;
        const key = normalizeEmail(account.email);
        if (cap <= 0 || this.#dailyAllowed.has(key)) return;
        if (this.#dailyAllowed.size >= cap) {
            const byEmail = new Map(accounts.map(a => [normalizeEmail(a.email), a]));
            for (const email of this.#dailyAllowed) {
                const acc = byEmail.get(email);
                if (!acc || !this.isAccountUsable(acc, modelId)) {
                    this.#dailyAllowed.delete(email);
                    break;
                }
            }
        }
        this.#dailyAllowed.add(key);
    }

    selectAccount(accounts, modelId, options = {}) {
        const { currentIndex = 0, onSave } = options;
        if (!accounts || accounts.length === 0) {
            return { account: null, index: clampIndex(currentIndex, 0), waitMs: 0 };
        }

        const now = Date.now();
        let idx = clampIndex(currentIndex, accounts.length);
        let current = accounts[idx];
        const p = this.#profile;

        /* Core 1: hard single-account lock */
        if (p.baseCore === 'locked') {
            if (current && this.isAccountUsable(current, modelId)) {
                current.lastUsed = now;
                this.#lastRequestAt = now;
                if (onSave) onSave();
                return { account: current, index: idx, waitMs: 0 };
            }
            const limit = modelId ? current?.modelRateLimits?.[modelId] : null;
            const cooldownWaitMs = (typeof current?.coolingDownUntil === 'number' && Number.isFinite(current.coolingDownUntil))
                ? current.coolingDownUntil - now
                : 0;
            if (current && !current.isInvalid && current.enabled !== false
                && ((limit?.isRateLimited && limit.resetTime) || cooldownWaitMs > 0)) {
                const waitMs = Math.max(limit?.resetTime ? limit.resetTime - now : 0, cooldownWaitMs);
                if (waitMs > 0 && waitMs <= MAX_WAIT_BEFORE_ERROR_MS) {
                    return { account: null, index: idx, waitMs };
                }
            }
            return { account: null, index: idx, waitMs: 0 };
        }

        this.#refreshDailySlots(accounts, idx, modelId);

        const currentKey = normalizeEmail(current?.email);
        if (!this.#boundEmail || this.#boundEmail !== currentKey) {
            this.#boundEmail = currentKey || null;
            this.#boundSince = now;
            this.#startFiveFrac = this.#getFiveFrac(current, modelId);
        }

        const usable = this.isAccountUsable(current, modelId);
        const aboveFloors = current ? this.#isAboveCustomFloors(current, modelId) : false;
        const stayElapsedSec = (now - this.#boundSince) / 1000;
        const idleElapsedSec = this.#lastRequestAt > 0 ? (now - this.#lastRequestAt) / 1000 : 0;

        const curFive = this.#getFiveFrac(current, modelId);
        const droppedPct = (this.#startFiveFrac !== null && curFive !== null)
            ? (this.#startFiveFrac - curFive) * 100
            : 0;

        const minStayMet = stayElapsedSec >= p.minStaySec;
        const idleGapMet = !p.requireIdleGap || idleElapsedSec >= p.minIdleSec;

        let proactiveDue = false;
        if (p.baseCore === 'quota-step' && p.quotaStepPct > 0) {
            proactiveDue = minStayMet && idleGapMet && droppedPct >= p.quotaStepPct;
        } else if (p.baseCore === 'session-idle') {
            proactiveDue = minStayMet && idleGapMet && (p.quotaStepPct === 0 || droppedPct >= p.quotaStepPct);
        }

        const dailyActive = p.maxDailyAccounts > 0;
        const alternatives = accounts
            .map((account, index) => ({ account, index }))
            .filter(it => it.index !== idx && this.isAccountUsable(it.account, modelId));
        const dailyAlternatives = dailyActive
            ? alternatives.filter(it => this.#dailyAllowed.has(normalizeEmail(it.account.email)))
            : alternatives;
        // A current account outside today's set must not keep serving
        // (that would exceed the daily cap) while an in-set alternative
        // exists. With no in-set alternative it may serve as a last
        // resort and is admitted to the set (see below).
        const currentOutsideDaily = dailyActive && current && !this.#dailyAllowed.has(currentKey);
        const mustSwitch = !usable || !aboveFloors
            || (currentOutsideDaily && dailyAlternatives.length > 0);

        if (mustSwitch || proactiveDue) {
            if (!usable && p.onUnavailable === 'wait') {
                const limit = modelId ? current?.modelRateLimits?.[modelId] : null;
                const cooldownWaitMs = (typeof current?.coolingDownUntil === 'number' && Number.isFinite(current.coolingDownUntil))
                    ? current.coolingDownUntil - now
                    : 0;
                const waitMs = Math.max(limit?.resetTime ? limit.resetTime - now : 0, cooldownWaitMs);
                return {
                    account: null,
                    index: idx,
                    waitMs: waitMs > 0 && waitMs <= MAX_WAIT_BEFORE_ERROR_MS ? waitMs : 0
                };
            }

            let pool = dailyAlternatives;
            if (pool.length === 0 && mustSwitch && alternatives.length > 0 && !usable) {
                // Every daily slot is transiently blocked and current is
                // unusable: admit the best alternative (evicting an
                // unusable slot) instead of returning null all day.
                const best = this.#sortCandidates(alternatives, modelId, idx)[0];
                this.#admitToDaily(accounts, best.account, modelId);
                pool = [best];
            }

            const floorHealthy = pool.filter(it => this.#isAboveCustomFloors(it.account, modelId));
            // When current is outside the daily set, the daily cap wins
            // over quota floors: an in-set account below its floor is
            // still preferable to exposing an extra account today.
            const candidates = (currentOutsideDaily && pool.length > 0)
                ? pool
                : (floorHealthy.length > 0 ? floorHealthy : (mustSwitch ? pool : []));
            const sorted = this.#sortCandidates(candidates, modelId, idx);

            if (sorted.length > 0) {
                const next = sorted[0];
                logger.info(`[CustomStrategy:${p.name}] Handover -> ${next.account.email}`);
                current = next.account;
                idx = next.index;
                this.#boundEmail = normalizeEmail(current.email);
                this.#boundSince = now;
                this.#startFiveFrac = this.#getFiveFrac(current, modelId);
            }
        }

        if (current && this.isAccountUsable(current, modelId)) {
            if (dailyActive && !this.#dailyAllowed.has(normalizeEmail(current.email))) {
                // No in-set alternative existed; admit the account we are
                // forced to use so the daily set reflects real exposure.
                this.#admitToDaily(accounts, current, modelId);
            }
            current.lastUsed = now;
            this.#lastRequestAt = now;
            if (onSave) onSave();
            return { account: current, index: idx, waitMs: 0 };
        }

        return { account: null, index: idx, waitMs: 0 };
    }
}

export default CustomStrategy;
