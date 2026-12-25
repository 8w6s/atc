import { BaseStrategy, clampIndex } from './base-strategy.js';
import { normalizeEmail } from '../rate-limits.js';
import { getModelQuotaFraction } from './quota-utils.js';
import { logger } from '../../utils/logger.js';

/*
 * Split each calendar day into two fixed 12-hour shifts (00:00-11:59 AM slot
 * and 12:00-23:59 PM slot). At most two accounts receive traffic on any given
 * day with a single deterministic midday handover instead of back-and-forth
 * ping-pong switching.
 *
 * A slot whose account is deleted/disabled/invalidated mid-day is
 * re-elected from the remaining usable accounts. Quota ranking uses
 * exactly the requested model; unknown quota is neutral.
 */
export class ShiftSplitStrategy extends BaseStrategy {
    #dayKey = '';
    #amEmail = null; // normalized
    #pmEmail = null; // normalized

    constructor(config = {}) {
        super(config);
    }

    #todayKey(now = new Date()) {
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    }

    #usableRanked(accounts, modelId) {
        return accounts
            .map((acc, index) => ({ acc, index, frac: getModelQuotaFraction(acc, modelId) ?? 0.5 }))
            .filter(item => this.isAccountUsable(item.acc, modelId))
            .sort((a, b) => (b.frac - a.frac) || (a.index - b.index));
    }

    #electShiftSlots(accounts, preferredIdx, modelId, nowDate) {
        this.#dayKey = this.#todayKey(nowDate);
        const ranked = this.#usableRanked(accounts, modelId);
        if (ranked.length === 0) {
            this.#amEmail = null;
            this.#pmEmail = null;
            return;
        }
        const preferred = ranked.find(u => u.index === preferredIdx);
        const first = preferred || ranked[0];
        const second = ranked.find(u => normalizeEmail(u.acc.email) !== normalizeEmail(first.acc.email)) || first;
        this.#amEmail = normalizeEmail(first.acc.email);
        this.#pmEmail = normalizeEmail(second.acc.email);
    }

    #repairSlots(accounts, modelId) {
        const byEmail = new Map(accounts.map(a => [normalizeEmail(a.email), a]));
        const slotDead = (email) => {
            if (!email) return true;
            const acc = byEmail.get(email);
            return !acc || acc.enabled === false || Boolean(acc.isInvalid);
        };
        if (!slotDead(this.#amEmail) && !slotDead(this.#pmEmail)) return;
        if (slotDead(this.#amEmail) && slotDead(this.#pmEmail)) return; // full re-elect by caller

        const ranked = this.#usableRanked(accounts, modelId);
        const taken = new Set([this.#amEmail, this.#pmEmail].filter(e => e && !slotDead(e)));
        const replacement = ranked.find(u => !taken.has(normalizeEmail(u.acc.email)));
        const replacementEmail = replacement ? normalizeEmail(replacement.acc.email) : null;
        if (slotDead(this.#amEmail)) this.#amEmail = replacementEmail || this.#pmEmail;
        else if (slotDead(this.#pmEmail)) this.#pmEmail = replacementEmail || this.#amEmail;
    }

    selectAccount(accounts, modelId, options = {}) {
        const { currentIndex = 0, onSave } = options;
        if (!accounts || accounts.length === 0) {
            return { account: null, index: clampIndex(currentIndex, 0), waitMs: 0 };
        }

        const nowDate = new Date();
        const today = this.#todayKey(nowDate);
        const idx = clampIndex(currentIndex, accounts.length);

        if (this.#dayKey !== today || !this.#amEmail) {
            this.#electShiftSlots(accounts, idx, modelId, nowDate);
        } else {
            this.#repairSlots(accounts, modelId);
            if (!this.#amEmail) this.#electShiftSlots(accounts, idx, modelId, nowDate);
        }

        const isAfternoon = nowDate.getHours() >= 12;
        const primaryShiftEmail = isAfternoon ? this.#pmEmail : this.#amEmail;
        const backupShiftEmail = isAfternoon ? this.#amEmail : this.#pmEmail;

        const resolveSlot = (email) => {
            if (!email) return null;
            const i = accounts.findIndex(a => normalizeEmail(a.email) === email);
            return i >= 0 ? { account: accounts[i], index: i } : null;
        };

        const activeSlot = resolveSlot(primaryShiftEmail);
        if (activeSlot && this.isAccountUsable(activeSlot.account, modelId)) {
            activeSlot.account.lastUsed = Date.now();
            if (onSave) onSave();
            return { account: activeSlot.account, index: activeSlot.index, waitMs: 0 };
        }

        const backupSlot = resolveSlot(backupShiftEmail);
        if (backupSlot && this.isAccountUsable(backupSlot.account, modelId)) {
            backupSlot.account.lastUsed = Date.now();
            if (onSave) onSave();
            return { account: backupSlot.account, index: backupSlot.index, waitMs: 0 };
        }

        this.#electShiftSlots(accounts, idx, modelId, nowDate);
        const emergency = resolveSlot(isAfternoon ? this.#pmEmail : this.#amEmail);
        if (emergency && this.isAccountUsable(emergency.account, modelId)) {
            logger.info(`[ShiftSplitStrategy] Both shift slots exhausted; promoted ${emergency.account.email}`);
            emergency.account.lastUsed = Date.now();
            if (onSave) onSave();
            return { account: emergency.account, index: emergency.index, waitMs: 0 };
        }

        return { account: null, index: idx, waitMs: 0 };
    }
}

export default ShiftSplitStrategy;
