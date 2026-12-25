import { BaseStrategy, clampIndex } from './base-strategy.js';
import { normalizeEmail } from '../rate-limits.js';
import { logger } from '../../utils/logger.js';

const WARMUP_AGE_MS = 48 * 60 * 60 * 1000; // 48 hours since account added
const WARMUP_DRIP_CAP = 5;                  // Max 5 drip requests per window on fresh accounts
const WARMUP_COOLDOWN_MS = 45 * 60 * 1000;  // Drip window length
const SEASONED_MIN_STAY_MS = 10 * 60 * 1000;
// A fresh account may receive at most one drip per this gap, so the cap is
// spread across the whole window instead of bursting at its start.
const DRIP_MIN_GAP_MS = Math.floor(WARMUP_COOLDOWN_MS / WARMUP_DRIP_CAP);
// Seasoned selections required between two drips, so fresh traffic is
// interleaved with seasoned traffic even when requests arrive back-to-back.
const SEASONED_BETWEEN_DRIPS = 4;

function sanitizeNonNegative(value, fallback) {
    return (typeof value === 'number' && Number.isFinite(value) && value >= 0) ? value : fallback;
}

/*
 * Shield newly linked accounts (<48h old) from immediate high-velocity
 * bursts that often trigger 403 VALIDATION_REQUIRED checks: fresh accounts
 * receive only light warm-up drips while seasoned accounts absorb main load.
 *
 * A drip is due only when ALL of these hold for some fresh account:
 *   - it is under the per-window drip cap,
 *   - at least DRIP_MIN_GAP_MS passed since its last drip (time spread), and
 *   - at least SEASONED_BETWEEN_DRIPS seasoned selections happened since the
 *     previous drip (request interleaving).
 * So a fresh account can never receive consecutive requests while a
 * seasoned account is usable.
 *
 * When the whole usable pool is fresh, the cap is SOFT: under-cap accounts
 * are preferred (least drips first), but if every fresh account is at cap
 * the least-dripped one is still selected rather than failing the request —
 * there is no alternative, and stalling would not protect the accounts.
 *
 * Optional tuning via config.warmup = { freshAgeMs, dripCap, windowMs,
 * minDripGapMs, seasonedBetweenDrips, seasonedMinStayMs }.
 */
export class WarmupStrategy extends BaseStrategy {
    #dripState = new Map(); // normalized email -> { count, windowStart, lastDripAt }
    #boundSeasonedEmail = null; // normalized
    #boundSince = 0;
    #seasonedSinceDrip;
    #freshAgeMs;
    #dripCap;
    #windowMs;
    #minDripGapMs;
    #seasonedBetweenDrips;
    #seasonedMinStayMs;

    constructor(config = {}) {
        super(config);
        const w = (config && typeof config.warmup === 'object' && config.warmup) || {};
        this.#freshAgeMs = sanitizeNonNegative(w.freshAgeMs, WARMUP_AGE_MS);
        this.#dripCap = Math.floor(sanitizeNonNegative(w.dripCap, WARMUP_DRIP_CAP));
        this.#windowMs = sanitizeNonNegative(w.windowMs, WARMUP_COOLDOWN_MS);
        this.#minDripGapMs = sanitizeNonNegative(
            w.minDripGapMs,
            this.#dripCap > 0 ? Math.floor(this.#windowMs / this.#dripCap) : DRIP_MIN_GAP_MS
        );
        this.#seasonedBetweenDrips = Math.floor(sanitizeNonNegative(w.seasonedBetweenDrips, SEASONED_BETWEEN_DRIPS));
        this.#seasonedMinStayMs = sanitizeNonNegative(w.seasonedMinStayMs, SEASONED_MIN_STAY_MS);
        // Start "due" so the first drip can happen promptly — but only one:
        // after it, the counter and time gap enforce the spread.
        this.#seasonedSinceDrip = this.#seasonedBetweenDrips;
    }

    #isFreshAccount(account, now) {
        const added = account?.addedAt ? new Date(account.addedAt).getTime() : 0;
        if (!added || Number.isNaN(added)) return false;
        return (now - added) < this.#freshAgeMs;
    }

    #dripInfo(account, now) {
        const st = this.#dripState.get(normalizeEmail(account.email));
        if (!st || (now - st.windowStart) >= this.#windowMs) {
            return { count: 0, windowStart: now, lastDripAt: st?.lastDripAt || 0, underCap: this.#dripCap > 0 };
        }
        return { ...st, underCap: st.count < this.#dripCap };
    }

    #recordFreshDrip(account, now) {
        const key = normalizeEmail(account.email);
        const st = this.#dripState.get(key);
        if (!st || (now - st.windowStart) >= this.#windowMs) {
            this.#dripState.set(key, { count: 1, windowStart: now, lastDripAt: now });
        } else {
            st.count += 1;
            st.lastDripAt = now;
        }
        this.#seasonedSinceDrip = 0;
    }

    #pickFresh(candidates, now, { requireGap }) {
        const ready = candidates
            .map(item => ({ ...item, drip: this.#dripInfo(item.account, now) }))
            .filter(item => item.drip.underCap
                && (!requireGap || item.drip.lastDripAt === 0 || (now - item.drip.lastDripAt) >= this.#minDripGapMs));
        // Least-dripped first, then longest since its last drip: spreads
        // drips across fresh accounts instead of hammering the first one.
        ready.sort((a, b) => (a.drip.count - b.drip.count)
            || (a.drip.lastDripAt - b.drip.lastDripAt)
            || (a.index - b.index));
        return ready[0] || null;
    }

    selectAccount(accounts, modelId, options = {}) {
        const { currentIndex = 0, onSave } = options;
        if (!accounts || accounts.length === 0) {
            return { account: null, index: clampIndex(currentIndex, 0), waitMs: 0 };
        }

        const now = Date.now();
        const usable = accounts
            .map((account, index) => ({ account, index, fresh: this.#isFreshAccount(account, now) }))
            .filter(item => this.isAccountUsable(item.account, modelId));

        if (usable.length === 0) {
            return { account: null, index: clampIndex(currentIndex, accounts.length), waitMs: 0 };
        }

        const seasoned = usable.filter(u => !u.fresh);
        const fresh = usable.filter(u => u.fresh);

        if (seasoned.length > 0) {
            // One gentle drip, only when interleaving + time gap allow it.
            if (fresh.length > 0 && this.#seasonedSinceDrip >= this.#seasonedBetweenDrips) {
                const drip = this.#pickFresh(fresh, now, { requireGap: true });
                if (drip) {
                    this.#recordFreshDrip(drip.account, now);
                    drip.account.lastUsed = now;
                    if (onSave) onSave();
                    return { account: drip.account, index: drip.index, waitMs: 0 };
                }
            }

            const bound = seasoned.find(s => normalizeEmail(s.account.email) === this.#boundSeasonedEmail);
            const chosen = bound || seasoned[0];
            const chosenKey = normalizeEmail(chosen.account.email);
            if (chosenKey !== this.#boundSeasonedEmail) {
                // Binding changed (first bind, or previous bound account
                // became unusable): the stay clock starts now. A drip in
                // between does NOT touch boundSince, so it cannot make the
                // stay look expired and trigger another drip.
                this.#boundSeasonedEmail = chosenKey;
                this.#boundSince = now;
            } else if ((now - this.#boundSince) >= this.#seasonedMinStayMs) {
                // Stay block completed on the same account: renew the block.
                this.#boundSince = now;
            }
            this.#seasonedSinceDrip += 1;
            chosen.account.lastUsed = now;
            if (onSave) onSave();
            return { account: chosen.account, index: chosen.index, waitMs: 0 };
        }

        // Pool is exclusively fresh accounts. Prefer under-cap accounts;
        // the time gap / interleave rules do not apply (no seasoned
        // alternative to interleave with), but the cap still spreads load
        // across fresh accounts. If all are at cap, the cap is soft: pick
        // the least-dripped account instead of failing the request.
        let chosen = this.#pickFresh(fresh, now, { requireGap: false });
        if (!chosen) {
            const sorted = fresh
                .map(item => ({ ...item, drip: this.#dripInfo(item.account, now) }))
                .sort((a, b) => (a.drip.count - b.drip.count)
                    || (a.drip.windowStart - b.drip.windowStart)
                    || (a.index - b.index));
            chosen = sorted[0];
            logger.warn(`[WarmupStrategy] All fresh accounts at drip cap (${this.#dripCap}/${Math.round(this.#windowMs / 60000)}m); cap is soft with no seasoned alternative, using ${chosen.account.email}`);
        }
        this.#recordFreshDrip(chosen.account, now);
        chosen.account.lastUsed = now;
        if (onSave) onSave();
        return { account: chosen.account, index: chosen.index, waitMs: 0 };
    }
}

export default WarmupStrategy;
