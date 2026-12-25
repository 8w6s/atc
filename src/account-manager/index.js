/**
 * Account Manager
 * Manages multiple Antigravity accounts with configurable selection strategies,
 * automatic failover, and smart cooldown for rate-limited accounts.
 *
 * Contracts with storage (src/account-manager/storage.js):
 * - saveAccounts() throws on write failure; saveToDisk() propagates that to
 *   callers who await it. Fire-and-forget internal saves log the failure
 *   loudly instead of crashing on an unhandled rejection or swallowing it.
 * - loadAccounts() may throw when the accounts file is corrupt beyond
 *   recovery; initialize()/reload() log and rethrow, leaving any previously
 *   loaded pool untouched rather than silently continuing with an empty one.
 */

import { ACCOUNT_CONFIG_PATH } from '../constants.js';
import { config, reloadConfig } from '../config.js';
import { loadAccounts, loadDefaultAccount, saveAccounts } from './storage.js';
import {
    isAllRateLimited as checkAllRateLimited,
    getAvailableAccounts as getAvailable,
    getInvalidAccounts as getInvalid,
    clearExpiredLimits as clearLimits,
    resetAllRateLimits as resetLimits,
    markRateLimited as markLimited,
    markInvalid as markAccountInvalid,
    clearInvalid as clearAccountInvalid,
    getMinWaitTimeMs as getMinWait,
    getRateLimitInfo as getLimitInfo,
    getConsecutiveFailures as getFailures,
    resetConsecutiveFailures as resetFailures,
    incrementConsecutiveFailures as incrementFailures,
    markAccountCoolingDown as markCoolingDown,
    isAccountCoolingDown as checkCoolingDown,
    clearAccountCooldown as clearCooldown,
    getCooldownRemaining as getCooldownMs,
    normalizeEmail,
    findAccountsByEmail,
    CooldownReason
} from './rate-limits.js';
import {
    getTokenForAccount as fetchToken,
    getProjectForAccount as fetchProject,
    clearProjectCache as clearProject,
    clearTokenCache as clearToken
} from './credentials.js';
import { createStrategy, getStrategyLabel, DEFAULT_STRATEGY } from './strategies/index.js';
import { clampIndex } from './strategies/base-strategy.js';
import { getModelQuotaFraction, getWeeklyQuotaFraction } from './strategies/quota-utils.js';
import { seedModelCacheFromAccounts } from '../cloudcode/model-api.js';
import { logger } from '../utils/logger.js';

const ONE_HOUR_MS = 60 * 60 * 1000;

function finitePositive(value) {
    const n = Number(value);
    return (Number.isFinite(n) && n > 0) ? n : 0;
}

function quotaFloor(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0; // 0 / invalid = disabled
    return Math.min(0.95, n);
}

/** Identity of the credential behind an account, for cache invalidation. */
function credentialFingerprint(account) {
    return JSON.stringify([
        account?.source || '',
        account?.refreshToken || '',
        account?.apiKey || '',
        account?.projectId || '',
        account?.subscription?.projectId || ''
    ]);
}

export class AccountManager {
    #accounts = [];
    #currentIndex = 0;
    #configPath;
    #settings = {};
    #initialized = false;
    #strategy = null;
    #strategyName = DEFAULT_STRATEGY;
    #strategyOverride = null; // CLI/env override, preserved across reload()
    #strategyConfigKey = null;
    #lifecycleChain = Promise.resolve(); // mutex for initialize()/reload()

    // Per-account caches (keys are account emails as stored; lookups and
    // invalidation compare normalized emails)
    #tokenCache = new Map(); // email -> { token, extractedAt }
    #projectCache = new Map(); // email -> projectId
    #hourlyWindow = new Map(); // normalized email -> number[] (timestamps, last 60m)
    #hourlyReservations = new Map(); // reservationId -> { emailKey, timestamp }
    #reservationCounter = 0;

    constructor(configPath = ACCOUNT_CONFIG_PATH, strategyName = null) {
        this.#configPath = configPath;
        if (strategyName) {
            this.#strategyName = strategyName;
        }
    }

    /**
     * Initialize the account manager by loading config.
     * Concurrent initialize()/reload() calls are serialized (mutex) and a
     * repeat initialize() with no change is a no-op, so strategy state is
     * not reset gratuitously. Throws when accounts cannot be loaded.
     * @param {string} [strategyOverride] - Override strategy name (CLI flag/env)
     */
    async initialize(strategyOverride = null) {
        return this.#enqueueLifecycle(() => this.#doInitialize(strategyOverride, false));
    }

    /**
     * Reload accounts/config from disk. The CLI strategy override is kept,
     * caches belonging to removed/replaced credentials are cleared, and
     * the strategy instance (with its state) is reused when the strategy
     * name and configuration are unchanged. On failure the previous pool
     * stays in place and the error propagates to the caller.
     */
    async reload() {
        return this.#enqueueLifecycle(async () => {
            reloadConfig();
            await this.#doInitialize(null, true);
            logger.info('[AccountManager] Accounts reloaded from disk');
        });
    }

    #enqueueLifecycle(fn) {
        const run = this.#lifecycleChain.then(fn, fn);
        // Keep the chain alive after a failure without swallowing it for
        // the actual caller, who receives `run`.
        this.#lifecycleChain = run.catch(() => {});
        return run;
    }

    async #doInitialize(strategyOverride, forceReload) {
        if (this.#initialized && !forceReload
            && (strategyOverride == null || strategyOverride === this.#strategyOverride)) {
            return; // nothing changed; keep strategy state
        }
        if (strategyOverride != null) {
            this.#strategyOverride = strategyOverride;
        }

        let loaded;
        try {
            loaded = await loadAccounts(this.#configPath);
        } catch (err) {
            logger.error(`[AccountManager] Failed to load accounts from ${this.#configPath}: ${err.message}`);
            throw err;
        }
        let { accounts, settings, activeIndex } = loaded;
        let fallbackTokenCache = null;

        if (!accounts || accounts.length === 0) {
            logger.warn('[AccountManager] No accounts in config. Falling back to Antigravity database');
            try {
                const fallback = loadDefaultAccount();
                accounts = fallback.accounts;
                fallbackTokenCache = fallback.tokenCache;
            } catch (err) {
                logger.error(`[AccountManager] Failed to load default account: ${err.message}`);
                throw err;
            }
        }
        accounts = Array.isArray(accounts) ? accounts : [];

        // Strategy precedence: CLI override > env var > config > constructor/default
        const configStrategy = config?.accountSelection?.strategy;
        const envStrategy = process.env.ACCOUNT_STRATEGY;
        const strategyName = this.#strategyOverride || envStrategy || configStrategy || this.#strategyName;
        const strategyConfig = {
            ...(config?.accountSelection || {}),
            customModes: Array.isArray(config?.customModes) ? config.customModes : []
        };
        const strategyConfigKey = `${strategyName}\0${JSON.stringify(strategyConfig)}`;

        // Clear caches of credentials that were removed or replaced
        // (including delete-then-re-add of the same email with a different
        // credential): they must not serve tokens/projects/hourly counts
        // belonging to the old credential.
        this.#invalidateStaleCaches(accounts);

        this.#accounts = accounts;
        this.#settings = settings || {};
        this.#currentIndex = clampIndex(activeIndex, accounts.length);
        if (fallbackTokenCache) {
            this.#tokenCache = fallbackTokenCache;
        }

        if (this.#strategy && this.#strategyConfigKey === strategyConfigKey) {
            // Same strategy + config: reuse the instance so daily slots,
            // bound accounts, drip/health/token state survive the reload.
            this.#strategy.config = strategyConfig;
        } else {
            this.#strategy = createStrategy(strategyName, strategyConfig);
            this.#strategyConfigKey = strategyConfigKey;
            logger.info(`[AccountManager] Using ${getStrategyLabel(strategyName)} selection strategy`);
        }
        this.#strategyName = strategyName;

        this.clearExpiredLimits();
        seedModelCacheFromAccounts(this.#accounts);
        this.#initialized = true;
    }

    #invalidateStaleCaches(nextAccounts) {
        if (!this.#initialized && this.#accounts.length === 0) return;
        const nextByEmail = new Map();
        for (const acc of nextAccounts) {
            const key = normalizeEmail(acc?.email);
            if (key && !nextByEmail.has(key)) nextByEmail.set(key, acc);
        }
        const staleKeys = new Set();
        for (const old of this.#accounts) {
            const key = normalizeEmail(old?.email);
            if (!key) continue;
            const next = nextByEmail.get(key);
            if (!next || credentialFingerprint(next) !== credentialFingerprint(old)) {
                staleKeys.add(key);
            }
        }
        if (staleKeys.size === 0) return;

        for (const cache of [this.#tokenCache, this.#projectCache]) {
            for (const key of [...cache.keys()]) {
                if (staleKeys.has(normalizeEmail(key))) cache.delete(key);
            }
        }
        for (const key of staleKeys) this.#hourlyWindow.delete(key);
        for (const [id, reservation] of [...this.#hourlyReservations]) {
            if (staleKeys.has(reservation.emailKey)) this.#hourlyReservations.delete(id);
        }
        logger.info(`[AccountManager] Cleared cached credentials for ${staleKeys.size} removed/replaced account(s)`);
    }

    isSingleAccountLocked() {
        return Boolean(config?.singleAccountLock || this.#strategyName === 'locked');
    }

    getAccountCount() {
        return this.#accounts.length;
    }

    /**
     * True only when waiting could help: every account is unavailable and
     * at least one is blocked solely by an expiring cooldown/rate limit.
     * All-invalid/disabled/empty pools return false (fail fast instead).
     */
    isAllRateLimited(modelId = null) {
        return checkAllRateLimited(this.#accounts, modelId);
    }

    getHourlyRequestCount(email) {
        const key = normalizeEmail(email);
        if (!key) return 0;
        const arr = this.#hourlyWindow.get(key);
        if (!arr || arr.length === 0) return 0;
        const cutoff = Date.now() - ONE_HOUR_MS;
        let firstValid = 0;
        while (firstValid < arr.length && arr[firstValid] <= cutoff) firstValid++;
        if (firstValid > 0) arr.splice(0, firstValid);
        return arr.length;
    }

    /**
     * Reserve an hourly-cap slot at selection time. Counting here (not on
     * success) means parallel bursts and failed attempts are all counted
     * before the next selection runs. Returns a reservation id that the
     * caller can pass to releaseHourlyReservation() if the request is
     * cancelled before reaching upstream.
     */
    #reserveHourly(email) {
        const key = normalizeEmail(email);
        if (!key) return null;
        const now = Date.now();
        this.getHourlyRequestCount(email); // prune expired timestamps
        const arr = this.#hourlyWindow.get(key) || [];
        arr.push(now);
        this.#hourlyWindow.set(key, arr);
        const id = `hr-${now}-${++this.#reservationCounter}`;
        this.#hourlyReservations.set(id, { emailKey: key, timestamp: now });
        // Drop reservation records that have aged out of the window.
        for (const [rid, r] of this.#hourlyReservations) {
            if (r.timestamp <= now - ONE_HOUR_MS) this.#hourlyReservations.delete(rid);
        }
        return id;
    }

    /** Settle the oldest outstanding reservation for an email (keeps counting). */
    #settleHourlyReservation(email) {
        const key = normalizeEmail(email);
        for (const [id, r] of this.#hourlyReservations) {
            if (r.emailKey === key) {
                this.#hourlyReservations.delete(id);
                return true;
            }
        }
        return false;
    }

    /**
     * Release a reservation made by selectAccount() when the request will
     * not reach upstream (e.g. cancelled before sending), so it does not
     * consume hourly cap. Accepts the reservationId from selectAccount(),
     * an object carrying it, or an account/email (releases that account's
     * oldest outstanding reservation). Settled reservations (already
     * notified success/failure/rate-limit) cannot be released.
     * @returns {boolean} True if a reservation was released
     */
    releaseHourlyReservation(reservation) {
        let id = null;
        if (typeof reservation === 'string' && reservation.startsWith('hr-')) {
            id = reservation;
        } else if (reservation && typeof reservation === 'object') {
            id = reservation.reservationId || reservation.id || null;
            if (!id && reservation.email) return this.releaseHourlyReservation(reservation.email);
        } else if (typeof reservation === 'string') {
            const key = normalizeEmail(reservation);
            for (const [rid, r] of this.#hourlyReservations) {
                if (r.emailKey === key) { id = rid; break; }
            }
        }
        if (!id) return false;
        const record = this.#hourlyReservations.get(id);
        if (!record) return false;
        this.#hourlyReservations.delete(id);
        const arr = this.#hourlyWindow.get(record.emailKey);
        if (arr) {
            const at = arr.indexOf(record.timestamp);
            if (at >= 0) arr.splice(at, 1);
        }
        return true;
    }

    /** Settle one specific reservation (keeps it counting toward the cap). */
    #settleHourlyReservationById(id) {
        if (!id || !this.#hourlyReservations.has(id)) return false;
        this.#hourlyReservations.delete(id);
        return true;
    }

    /**
     * Reserve an hourly-cap slot for a specific account chosen outside
     * selectAccount() (e.g. a pinned session account). Returns the
     * reservationId, or null when the hourly cap is already reached.
     */
    reserveHourlyReservation(accountOrEmail) {
        const email = typeof accountOrEmail === 'string' ? accountOrEmail : accountOrEmail?.email;
        if (!normalizeEmail(email)) return null;
        const hourlyCap = finitePositive(config?.hourlyAccountCap);
        if (hourlyCap > 0 && this.getHourlyRequestCount(email) >= hourlyCap) return null;
        return this.#reserveHourly(email);
    }

    /**
     * Settle a specific reservation after the request reached upstream
     * (success, failure, or abort mid-flight): it keeps counting toward
     * the hourly cap and can no longer be released.
     */
    settleHourlyReservation(reservation) {
        const id = typeof reservation === 'string'
            ? reservation
            : (reservation?.reservationId || reservation?.id || null);
        return this.#settleHourlyReservationById(id);
    }

    /**
     * Runtime blocks on top of basic usability: verify-pause, hourly cap,
     * and quota floors. Quota is evaluated for exactly `modelId` (weekly:
     * that model's weekly window or an explicit weekly field); unknown
     * quota never blocks. Returned set contains normalized emails.
     */
    #computeRuntimeBlockedEmails(modelId = null) {
        const blocked = new Set();
        const hourlyCap = finitePositive(config?.hourlyAccountCap);
        const floor = quotaFloor(config?.globalQuotaThreshold);
        const weeklyFloor = quotaFloor(config?.weeklyQuotaThreshold);
        const pauseOnVerify = config?.pauseOnVerifyReq !== false;

        const rawAvail = getAvailable(this.#accounts, modelId);
        const keyOf = (acc) => normalizeEmail(acc.email);

        if (pauseOnVerify) {
            const hasUnflagged = rawAvail.some(a => !a.verifyUrl);
            if (hasUnflagged) {
                for (const acc of rawAvail) {
                    if (acc.verifyUrl) blocked.add(keyOf(acc));
                }
            }
        }

        if (hourlyCap > 0) {
            for (const acc of rawAvail) {
                if (this.getHourlyRequestCount(acc.email) >= hourlyCap) {
                    blocked.add(keyOf(acc));
                }
            }
        }

        if (floor > 0) {
            const unblocked = rawAvail.filter(a => !blocked.has(keyOf(a)));
            const hasAboveFloor = unblocked.some(a => {
                const frac = getModelQuotaFraction(a, modelId);
                return frac === null || frac > floor;
            });
            if (hasAboveFloor) {
                for (const acc of unblocked) {
                    const frac = getModelQuotaFraction(acc, modelId);
                    if (frac !== null && frac <= floor) blocked.add(keyOf(acc));
                }
            }
        }

        if (weeklyFloor > 0) {
            const unblocked = rawAvail.filter(a => !blocked.has(keyOf(a)));
            const hasAboveWeekly = unblocked.some(a => {
                const wFrac = getWeeklyQuotaFraction(a, modelId);
                return wFrac === null || wFrac > weeklyFloor;
            });
            if (hasAboveWeekly) {
                for (const acc of unblocked) {
                    const wFrac = getWeeklyQuotaFraction(acc, modelId);
                    if (wFrac !== null && wFrac <= weeklyFloor) blocked.add(keyOf(acc));
                }
            }
        }

        return blocked;
    }

    getAvailableAccounts(modelId = null) {
        if (this.isSingleAccountLocked()) {
            const locked = this.getCurrentAccount();
            if (!locked) return [];
            const avail = getAvailable([locked], modelId);
            if (avail.length === 0) return [];
            const hourlyCap = finitePositive(config?.hourlyAccountCap);
            if (hourlyCap > 0 && this.getHourlyRequestCount(locked.email) >= hourlyCap) {
                return [];
            }
            return avail;
        }
        const raw = getAvailable(this.#accounts, modelId);
        const hourlyCap = finitePositive(config?.hourlyAccountCap);
        if (hourlyCap <= 0) return raw;
        return raw.filter(acc => this.getHourlyRequestCount(acc.email) < hourlyCap);
    }

    getInvalidAccounts() {
        return getInvalid(this.#accounts);
    }

    isAllAccountsInvalid() {
        const enabled = this.#accounts.filter(a => a.enabled !== false);
        return enabled.length > 0 && enabled.every(a => a.isInvalid);
    }

    clearExpiredLimits() {
        const cleared = clearLimits(this.#accounts);
        if (cleared > 0) this.#saveQuietly('clearExpiredLimits');
        return cleared;
    }

    resetAllRateLimits() {
        resetLimits(this.#accounts);
    }

    /**
     * Select an account using the configured strategy. The hourly cap is
     * reserved immediately for the selected account; the returned
     * reservationId can be released via releaseHourlyReservation() if the
     * request is cancelled before reaching upstream. notifySuccess /
     * notifyFailure / notifyRateLimit settle the reservation.
     * @returns {{account: Object|null, waitMs: number, reservationId: string|null}}
     */
    selectAccount(modelId = null, options = {}) {
        if (!this.#strategy) {
            throw new Error('AccountManager not initialized. Call initialize() first.');
        }

        if (this.isSingleAccountLocked()) {
            const idx = clampIndex(this.#currentIndex, this.#accounts.length);
            const locked = this.#accounts[idx] || null;
            const hourlyCap = finitePositive(config?.hourlyAccountCap);
            const capHit = locked && hourlyCap > 0 && this.getHourlyRequestCount(locked.email) >= hourlyCap;
            if (locked && !capHit && this.#strategy.isAccountUsable(locked, modelId)) {
                locked.lastUsed = Date.now();
                this.#currentIndex = idx;
                const reservationId = this.#reserveHourly(locked.email);
                this.#saveQuietly('selectAccount(locked)');
                return { account: locked, waitMs: 0, reservationId };
            }
            return { account: null, waitMs: 0, reservationId: null };
        }

        const blockedEmails = this.#computeRuntimeBlockedEmails(modelId);
        this.#strategy.setRuntimeBlockedEmails?.(blockedEmails);
        try {
            const result = this.#strategy.selectAccount(this.#accounts, modelId, {
                currentIndex: clampIndex(this.#currentIndex, this.#accounts.length),
                onSave: () => this.#saveQuietly('strategy select'),
                ...options
            });

            this.#currentIndex = clampIndex(result.index, this.#accounts.length);
            const reservationId = result.account ? this.#reserveHourly(result.account.email) : null;
            return { account: result.account, waitMs: result.waitMs || 0, reservationId };
        } finally {
            this.#strategy.setRuntimeBlockedEmails?.(null);
        }
    }

    notifySuccess(account, modelId, reservationId = null) {
        if (this.#strategy) {
            this.#strategy.onSuccess(account, modelId);
        }
        if (account?.email) {
            // Already counted at selection; only count here for legacy
            // callers that notify without a preceding selectAccount().
            const settled = reservationId
                ? this.#settleHourlyReservationById(reservationId)
                : this.#settleHourlyReservation(account.email);
            if (!settled && !reservationId) {
                this.#reserveHourly(account.email);
                this.#settleHourlyReservation(account.email);
            }
            resetFailures(this.#accounts, account.email);
        }
    }

    notifyRateLimit(account, modelId, reservationId = null) {
        if (this.#strategy) {
            this.#strategy.onRateLimit(account, modelId);
        }
        if (account?.email) {
            if (reservationId) this.#settleHourlyReservationById(reservationId);
            else this.#settleHourlyReservation(account.email);
        }
    }

    notifyFailure(account, modelId, reservationId = null) {
        if (this.#strategy) {
            this.#strategy.onFailure(account, modelId);
        }
        // The attempt was counted at selection time; settle so it cannot
        // later be released as if it never reached upstream.
        if (account?.email) {
            if (reservationId) this.#settleHourlyReservationById(reservationId);
            else this.#settleHourlyReservation(account.email);
        }
    }

    getConsecutiveFailures(email) {
        return getFailures(this.#accounts, email);
    }

    incrementConsecutiveFailures(email) {
        return incrementFailures(this.#accounts, email);
    }

    getCurrentAccount() {
        if (this.#accounts.length === 0) return null;
        this.#currentIndex = clampIndex(this.#currentIndex, this.#accounts.length);
        return this.#accounts[this.#currentIndex] || null;
    }

    getCurrentIndex() {
        this.#currentIndex = clampIndex(this.#currentIndex, this.#accounts.length);
        return this.#currentIndex;
    }

    getStrategyName() {
        return this.#strategyName;
    }

    getStrategyLabel() {
        return getStrategyLabel(this.#strategyName);
    }

    getHealthTracker() {
        if (this.#strategy && typeof this.#strategy.getHealthTracker === 'function') {
            return this.#strategy.getHealthTracker();
        }
        return null;
    }

    /**
     * Mark an account rate-limited. With no modelId this applies an
     * account-wide cooldown (see rate-limits.markRateLimited).
     */
    markRateLimited(email, resetMs = null, modelId = null) {
        markLimited(this.#accounts, email, resetMs, modelId);
        this.#saveQuietly('markRateLimited');
    }

    markInvalid(email, reason = 'Unknown error', verifyUrl = null) {
        markAccountInvalid(this.#accounts, email, reason, verifyUrl);
        // Return the (error-logging) save promise so async callers such as
        // credentials.js can await persistence; sync callers may ignore it
        // safely because #saveQuietly never rejects.
        return this.#saveQuietly('markInvalid');
    }

    clearInvalid(email) {
        clearAccountInvalid(this.#accounts, email);
        return this.#saveQuietly('clearInvalid');
    }

    /**
     * Minimum wait until some account recovers (cooldowns included).
     * 0 means either an account is available now or waiting cannot help
     * (all invalid/disabled) — distinguish via isAllRateLimited().
     */
    getMinWaitTimeMs(modelId = null) {
        return getMinWait(this.#accounts, modelId);
    }

    getRateLimitInfo(email, modelId) {
        return getLimitInfo(this.#accounts, email, modelId);
    }

    markAccountCoolingDown(email, cooldownMs, reason = CooldownReason.RATE_LIMIT) {
        markCoolingDown(this.#accounts, email, cooldownMs, reason);
    }

    isAccountCoolingDown(email) {
        const account = findAccountsByEmail(this.#accounts, email)[0];
        return account ? checkCoolingDown(account) : false;
    }

    clearAccountCooldown(email) {
        for (const account of findAccountsByEmail(this.#accounts, email)) {
            clearCooldown(account);
        }
    }

    getCooldownRemaining(email) {
        const account = findAccountsByEmail(this.#accounts, email)[0];
        return account ? getCooldownMs(account) : 0;
    }

    async getTokenForAccount(account) {
        return fetchToken(
            account,
            this.#tokenCache,
            (email, reason) => this.markInvalid(email, reason),
            // Propagate save failures to credentials.js (rotated refresh
            // tokens must not be silently lost).
            () => this.saveToDisk()
        );
    }

    async getProjectForAccount(account, token) {
        return fetchProject(account, token, this.#projectCache, () => this.saveToDisk());
    }

    clearProjectCache(email = null) {
        this.#clearCacheForEmail(this.#projectCache, email, clearProject);
    }

    clearTokenCache(email = null) {
        this.#clearCacheForEmail(this.#tokenCache, email, clearToken);
    }

    #clearCacheForEmail(cache, email, clearFn) {
        if (!email) {
            clearFn(cache, null);
            return;
        }
        const key = normalizeEmail(email);
        for (const cacheKey of [...cache.keys()]) {
            if (normalizeEmail(cacheKey) === key) cache.delete(cacheKey);
        }
    }

    /**
     * Save current state to disk. Rejects when the write fails — callers
     * who need durability must await this and handle the error.
     */
    async saveToDisk() {
        try {
            const merged = await saveAccounts(this.#configPath, this.#accounts, this.#settings, this.getCurrentIndex());
            // Adopt accounts another process added (three-way merge result)
            // without replacing existing account objects that in-flight
            // requests may still reference.
            if (merged && Array.isArray(merged.accounts)) {
                const known = new Set(this.#accounts.map(a => normalizeEmail(a.email)));
                for (const acc of merged.accounts) {
                    if (!known.has(normalizeEmail(acc.email))) this.#accounts.push(acc);
                }
                if (merged.settings && typeof merged.settings === 'object') {
                    this.#settings = merged.settings;
                }
            }
            return merged;
        } catch (err) {
            logger.error(`[AccountManager] Failed to save accounts to ${this.#configPath}: ${err.message}`);
            throw err;
        }
    }

    /**
     * Fire-and-forget save for synchronous paths (selection, marking).
     * Failures are logged as errors, never silently swallowed and never
     * left as unhandled rejections.
     */
    #saveQuietly(context) {
        return this.saveToDisk().catch(err => {
            logger.error(`[AccountManager] Save after ${context} failed; in-memory state may diverge from disk: ${err.message}`);
        });
    }

    getStatus() {
        const available = this.getAvailableAccounts();
        const invalid = this.getInvalidAccounts();
        const now = Date.now();

        const rateLimited = this.#accounts.filter(a => {
            const modelLimited = a.modelRateLimits && Object.values(a.modelRateLimits).some(
                limit => limit.isRateLimited && Number(limit.resetTime) > now
            );
            return modelLimited || getCooldownMs(a, now) > 0;
        });

        return {
            total: this.#accounts.length,
            available: available.length,
            rateLimited: rateLimited.length,
            invalid: invalid.length,
            summary: `${this.#accounts.length} total, ${available.length} available, ${rateLimited.length} rate-limited, ${invalid.length} invalid`,
            accounts: this.#accounts.map(a => ({
                email: a.email,
                source: a.source,
                enabled: a.enabled !== false,
                projectId: a.projectId || null,
                modelRateLimits: a.modelRateLimits || {},
                coolingDownUntil: getCooldownMs(a, now) > 0 ? a.coolingDownUntil : null,
                isInvalid: a.isInvalid || false,
                invalidReason: a.invalidReason || null,
                verifyUrl: a.verifyUrl || null,
                lastUsed: a.lastUsed,
                quotaThreshold: a.quotaThreshold,
                modelQuotaThresholds: a.modelQuotaThresholds || {}
            }))
        };
    }

    getSettings() {
        return { ...this.#settings };
    }

    getStrategyHealthData() {
        const strategyName = this.#strategyName;

        if (!this.#strategy || typeof this.#strategy.getHealthTracker !== 'function') {
            return { strategy: strategyName, trackers: null };
        }

        const healthTracker = this.#strategy.getHealthTracker();
        const tokenBucketTracker = this.#strategy.getTokenBucketTracker();

        const accounts = this.#accounts
            .filter(a => a.enabled !== false)
            .map(account => {
                const email = account.email;
                const healthScore = healthTracker ? healthTracker.getScore(email) : null;
                const isUsable = healthTracker ? healthTracker.isUsable(email) : null;
                const consecutiveFailures = healthTracker ? healthTracker.getConsecutiveFailures(email) : 0;
                const tokens = tokenBucketTracker ? tokenBucketTracker.getTokens(email) : null;
                const hasTokens = tokenBucketTracker ? tokenBucketTracker.hasTokens(email) : null;
                const maxTokens = tokenBucketTracker ? tokenBucketTracker.getMaxTokens() : null;

                return {
                    email,
                    healthScore: healthScore != null ? Math.round(healthScore * 10) / 10 : null,
                    isUsable,
                    consecutiveFailures,
                    tokens: tokens != null ? Math.round(tokens * 10) / 10 : null,
                    hasTokens,
                    maxTokens
                };
            });

        return {
            strategy: strategyName,
            trackers: { accounts }
        };
    }

    getAllAccounts() {
        return this.#accounts;
    }
}

export { CooldownReason };

export default AccountManager;
