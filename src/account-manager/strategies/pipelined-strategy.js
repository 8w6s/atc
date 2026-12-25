import { BaseStrategy, clampIndex } from './base-strategy.js';
import { config as globalConfig } from '../../config.js';
import { normalizeEmail } from '../rate-limits.js';
import { getModelQuotaFraction } from './quota-utils.js';
import { logger } from '../../utils/logger.js';

/*
 * Stagger 5-hour quota recovery across accounts while enforcing a minimum stay
 * floor (+0..20% random jitter) on healthy accounts. Without a time floor,
 * parallel subagent bursts can cycle through all consumer accounts in under a
 * minute from one IP. Rate-limited, invalid, or critically low (<20%) accounts
 * still fail over immediately.
 *
 * Quota is read for exactly the requested model; a model with no quota data
 * is "unknown" and never triggers quota-based rotation (the request-count
 * fallback applies instead). Step state is keyed by email+model so models
 * sharing an account do not corrupt each other's baselines.
 */
export class PipelinedStrategy extends BaseStrategy {
    #stepStates = new Map(); // `${email}\0${modelId}` -> state
    #cursor = 0;
    #stepThreshold = 0.05;
    #requestThreshold = 20;
    #minStaySec = 180;
    #lowQuotaBypass = 0.20;

    /**
     * @param {Object} config
     * @param {number} [config.stepThreshold=0.05]
     * @param {number} [config.requestThreshold=20]
     * @param {number} [config.minStaySec=180]
     */
    constructor(config = {}) {
        super(config);
        if (typeof config.stepThreshold === 'number' && Number.isFinite(config.stepThreshold) && config.stepThreshold > 0) {
            this.#stepThreshold = Math.min(1, config.stepThreshold);
        }
        if (typeof config.requestThreshold === 'number' && Number.isFinite(config.requestThreshold) && config.requestThreshold > 0) {
            this.#requestThreshold = Math.floor(config.requestThreshold);
        }
        if (typeof config.minStaySec === 'number' && Number.isFinite(config.minStaySec) && config.minStaySec >= 0) {
            this.#minStaySec = config.minStaySec;
        }
    }

    #stateKey(email, modelId) {
        return `${normalizeEmail(email)}\0${typeof modelId === 'string' ? modelId : ''}`;
    }

    selectAccount(accounts, modelId, options = {}) {
        const { currentIndex = 0, onSave } = options;

        if (!accounts || accounts.length === 0) {
            return { account: null, index: clampIndex(currentIndex, 0), waitMs: 0 };
        }

        let idx = clampIndex(currentIndex, accounts.length);
        let currentAccount = accounts[idx];

        const isCurrentUsable = this.isAccountUsable(currentAccount, modelId);

        let shouldRotate = false;
        if (isCurrentUsable) {
            const globalFloor = Number(globalConfig?.globalQuotaThreshold);
            const floorBypass = Math.max(
                this.#lowQuotaBypass,
                (Number.isFinite(globalFloor) && globalFloor > 0 ? globalFloor : 0) + 0.05
            );
            const state = this.#getOrCreateState(currentAccount, modelId);
            const currentFraction = getModelQuotaFraction(currentAccount, modelId);
            const elapsedMs = Date.now() - state.lastRotatedAt;
            const isLowQuota = currentFraction !== null && currentFraction < floorBypass;
            const staySatisfied = elapsedMs >= state.minStayMs || isLowQuota;

            if (staySatisfied) {
                if (state.startFraction !== null && currentFraction !== null) {
                    const consumed = state.startFraction - currentFraction;
                    if (consumed >= this.#stepThreshold) {
                        logger.info(`[Pipelined] Account ${currentAccount.email} consumed ${(consumed * 100).toFixed(1)}% quota after ${Math.round(elapsedMs / 1000)}s. Rotating to stagger 5h recovery.`);
                        shouldRotate = true;
                    }
                } else if (state.requestCount >= this.#requestThreshold) {
                    logger.info(`[Pipelined] Account ${currentAccount.email} completed ${state.requestCount} requests after ${Math.round(elapsedMs / 1000)}s. Rotating to stagger cooldown.`);
                    shouldRotate = true;
                }
            }
        } else {
            shouldRotate = true;
        }

        if (shouldRotate || !isCurrentUsable) {
            const nextResult = this.#pickNextUsable(accounts, idx, modelId);
            if (nextResult.account) {
                currentAccount = nextResult.account;
                idx = nextResult.index;
                this.#resetState(currentAccount, modelId);
            }
        }

        if (currentAccount && this.isAccountUsable(currentAccount, modelId)) {
            currentAccount.lastUsed = Date.now();
            this.#cursor = idx;
            if (onSave) onSave();
            return { account: currentAccount, index: idx, waitMs: 0 };
        }

        return { account: null, index: idx, waitMs: 0 };
    }

    onSuccess(account, modelId) {
        if (!account?.email) return;
        if (typeof modelId === 'string' && modelId) {
            const state = this.#stepStates.get(this.#stateKey(account.email, modelId));
            if (state) state.requestCount++;
            return;
        }
        // Legacy callers without a model: count against every tracked
        // model state for the account rather than dropping the signal.
        const prefix = `${normalizeEmail(account.email)}\0`;
        for (const [key, state] of this.#stepStates) {
            if (key.startsWith(prefix)) state.requestCount++;
        }
    }

    onRateLimit(account, modelId) {
        if (!account?.email) return;
        if (typeof modelId === 'string' && modelId) {
            this.#stepStates.delete(this.#stateKey(account.email, modelId));
            return;
        }
        const prefix = `${normalizeEmail(account.email)}\0`;
        for (const key of [...this.#stepStates.keys()]) {
            if (key.startsWith(prefix)) this.#stepStates.delete(key);
        }
    }

    #computeJitteredStayMs() {
        if (this.#minStaySec <= 0) return 0;
        return Math.round(this.#minStaySec * 1000 * (1 + Math.random() * 0.2));
    }

    #getOrCreateState(account, modelId) {
        const key = this.#stateKey(account.email, modelId);
        let state = this.#stepStates.get(key);
        if (!state) {
            state = {
                startFraction: getModelQuotaFraction(account, modelId),
                requestCount: 0,
                lastRotatedAt: Date.now(),
                minStayMs: this.#computeJitteredStayMs()
            };
            this.#stepStates.set(key, state);
        } else if (state.startFraction === null) {
            // Quota telemetry arrived after the state was created; adopt
            // it as the baseline instead of staying on request counting.
            state.startFraction = getModelQuotaFraction(account, modelId);
        }
        return state;
    }

    #resetState(account, modelId) {
        this.#stepStates.set(this.#stateKey(account.email, modelId), {
            startFraction: getModelQuotaFraction(account, modelId),
            requestCount: 0,
            lastRotatedAt: Date.now(),
            minStayMs: this.#computeJitteredStayMs()
        });
    }

    #pickNextUsable(accounts, fromIndex, modelId) {
        for (let i = 1; i <= accounts.length; i++) {
            const targetIdx = (fromIndex + i) % accounts.length;
            const acc = accounts[targetIdx];
            if (this.isAccountUsable(acc, modelId)) {
                return { account: acc, index: targetIdx };
            }
        }
        return { account: null, index: fromIndex };
    }
}

export default PipelinedStrategy;
