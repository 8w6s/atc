import { BaseStrategy, clampIndex } from './base-strategy.js';
import { normalizeEmail } from '../rate-limits.js';
import { getModelQuotaFraction } from './quota-utils.js';
import { logger } from '../../utils/logger.js';

/*
 * Minimize daily IP-to-account fan-out: elect at most one Primary and one
 * Standby account per calendar day, keeping all other configured accounts
 * completely dormant (zero traffic) unless both daily slots fail.
 *
 * A slot whose account is deleted/disabled/invalidated mid-day is
 * re-elected from the remaining usable accounts (the other slot is kept),
 * so the day is not stranded on a dead slot. Transient blocks (rate
 * limit/cooldown) do not re-elect: the standby covers until it recovers.
 * Quota ranking uses exactly the requested model; unknown quota is neutral.
 */
export class DaySplitStrategy extends BaseStrategy {
    #dayKey = '';
    #primaryEmail = null; // normalized
    #standbyEmail = null; // normalized

    constructor(config = {}) {
        super(config);
    }

    #todayKey() {
        const d = new Date();
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    #usableRanked(accounts, modelId) {
        return accounts
            .map((acc, index) => ({ acc, index, frac: getModelQuotaFraction(acc, modelId) ?? 0.5 }))
            .filter(item => this.isAccountUsable(item.acc, modelId))
            .sort((a, b) => (b.frac - a.frac) || (a.index - b.index));
    }

    #electDailyPair(accounts, preferredIdx, modelId) {
        this.#dayKey = this.#todayKey();
        const ranked = this.#usableRanked(accounts, modelId);
        if (ranked.length === 0) {
            this.#primaryEmail = null;
            this.#standbyEmail = null;
            return;
        }
        const preferred = ranked.find(u => u.index === preferredIdx);
        const primary = preferred || ranked[0];
        const standby = ranked.find(u => normalizeEmail(u.acc.email) !== normalizeEmail(primary.acc.email)) || null;
        this.#primaryEmail = normalizeEmail(primary.acc.email);
        this.#standbyEmail = standby ? normalizeEmail(standby.acc.email) : null;
    }

    /** Re-elect a single slot if its account is gone/disabled/invalid. */
    #repairSlots(accounts, modelId) {
        const byEmail = new Map(accounts.map(a => [normalizeEmail(a.email), a]));
        const slotDead = (email) => {
            if (!email) return true;
            const acc = byEmail.get(email);
            return !acc || acc.enabled === false || Boolean(acc.isInvalid);
        };
        if (!slotDead(this.#primaryEmail) && !slotDead(this.#standbyEmail)) return;
        if (slotDead(this.#primaryEmail) && slotDead(this.#standbyEmail)) return; // full re-elect by caller

        const ranked = this.#usableRanked(accounts, modelId);
        const taken = new Set([this.#primaryEmail, this.#standbyEmail].filter(e => e && !slotDead(e)));
        const replacement = ranked.find(u => !taken.has(normalizeEmail(u.acc.email)));
        if (slotDead(this.#primaryEmail)) {
            this.#primaryEmail = replacement ? normalizeEmail(replacement.acc.email) : this.#standbyEmail;
            if (this.#primaryEmail === this.#standbyEmail) this.#standbyEmail = null;
        } else if (slotDead(this.#standbyEmail)) {
            this.#standbyEmail = replacement ? normalizeEmail(replacement.acc.email) : null;
        }
    }

    selectAccount(accounts, modelId, options = {}) {
        const { currentIndex = 0, onSave } = options;
        if (!accounts || accounts.length === 0) {
            return { account: null, index: clampIndex(currentIndex, 0), waitMs: 0 };
        }

        const idx = clampIndex(currentIndex, accounts.length);
        const today = this.#todayKey();
        if (this.#dayKey !== today || !this.#primaryEmail) {
            this.#electDailyPair(accounts, idx, modelId);
        } else {
            this.#repairSlots(accounts, modelId);
            if (!this.#primaryEmail) this.#electDailyPair(accounts, idx, modelId);
        }

        const findByEmail = (email) => {
            if (!email) return null;
            const i = accounts.findIndex(a => normalizeEmail(a.email) === email);
            return i >= 0 ? { account: accounts[i], index: i } : null;
        };

        const primarySlot = findByEmail(this.#primaryEmail);
        if (primarySlot && this.isAccountUsable(primarySlot.account, modelId)) {
            primarySlot.account.lastUsed = Date.now();
            if (onSave) onSave();
            return { account: primarySlot.account, index: primarySlot.index, waitMs: 0 };
        }

        const standbySlot = findByEmail(this.#standbyEmail);
        if (standbySlot && this.isAccountUsable(standbySlot.account, modelId)) {
            standbySlot.account.lastUsed = Date.now();
            if (onSave) onSave();
            return { account: standbySlot.account, index: standbySlot.index, waitMs: 0 };
        }

        /* Both daily slots exhausted — elect a fresh fallback pair */
        this.#electDailyPair(accounts, idx, modelId);
        const emergencySlot = findByEmail(this.#primaryEmail);
        if (emergencySlot && this.isAccountUsable(emergencySlot.account, modelId)) {
            logger.info(`[DaySplitStrategy] Both daily slots depleted; promoted fallback ${emergencySlot.account.email}`);
            emergencySlot.account.lastUsed = Date.now();
            if (onSave) onSave();
            return { account: emergencySlot.account, index: emergencySlot.index, waitMs: 0 };
        }

        return { account: null, index: idx, waitMs: 0 };
    }
}

export default DaySplitStrategy;
