/**
 * Streaming Handler for Cloud Code
 *
 * Handles streaming message requests with multi-account support,
 * retry logic, and endpoint failover.
 */

import {
    ANTIGRAVITY_ENDPOINT_FALLBACKS,
    MAX_RETRIES,
    MAX_EMPTY_RESPONSE_RETRIES,
    MAX_WAIT_BEFORE_ERROR_MS,
    DEFAULT_COOLDOWN_MS,
    SWITCH_ACCOUNT_DELAY_MS,
    MAX_CONSECUTIVE_FAILURES,
    EXTENDED_COOLDOWN_MS,
    CAPACITY_BACKOFF_TIERS_MS,
    MAX_CAPACITY_RETRIES,
    BACKOFF_BY_ERROR_TYPE
} from '../constants.js';
import { config } from '../config.js';
import { isRateLimitError, isAuthError, isEmptyResponseError, isAccountForbiddenError, AccountForbiddenError } from '../errors.js';
import { formatDuration, sleep, isNetworkError, throttledFetch } from '../utils/helpers.js';
import { logger } from '../utils/logger.js';
import { parseResetTime } from './rate-limit-parser.js';
import { buildCloudCodeRequest, buildHeaders } from './request-builder.js';
import { streamSSEResponse } from './sse-streamer.js';
import { getFallbackModel } from '../fallback-config.js';
import {
    getRateLimitBackoff,
    clearRateLimitState,
    isPermanentAuthFailure,
    isModelCapacityExhausted,
    isValidationRequired,
    extractVerificationUrl,
    isAccountBanned,
    calculateSmartBackoff
} from './rate-limit-state.js';

/**
 * Send a streaming request to Cloud Code with multi-account support
 * Streams events in real-time as they arrive from the server
 *
 * @param {Object} anthropicRequest - The Anthropic-format request
 * @param {string} anthropicRequest.model - Model name to use
 * @param {Array} anthropicRequest.messages - Array of message objects
 * @param {number} [anthropicRequest.max_tokens] - Maximum tokens to generate
 * @param {Object} [anthropicRequest.thinking] - Thinking configuration
 * @param {import('../account-manager/index.js').default} accountManager - The account manager instance
 * @yields {Object} Anthropic-format SSE events (message_start, content_block_start, content_block_delta, etc.)
 * @throws {Error} If max retries exceeded or no accounts available
 */
function getSwitchDelayWithJitter() {
    const base = Number.isFinite(config?.switchAccountDelayMs) ? config.switchAccountDelayMs : SWITCH_ACCOUNT_DELAY_MS;
    if (base <= 0) return 0;
    return Math.round(base * (0.85 + Math.random() * 0.3));
}


// --- Bug-fix helpers (shared semantics with streaming/message handler) ---
function errMsg(e) { return (e && typeof e.message === 'string') ? e.message : String(e ?? 'Unknown error'); }
function normalizeError(e) { return e instanceof Error ? e : new Error(errMsg(e)); }
function errStatus(e) {
    const s = e?.status ?? e?.statusCode ?? e?.response?.status;
    return Number.isFinite(s) ? s : null;
}
function httpError(status, text, prefix) {
    const err = new Error(prefix ? `${prefix}: ${text}` : `API error ${status}: ${text}`);
    err.status = status;
    err.errorText = text;
    return err;
}
function abortError(signal) {
    const err = new Error('Request aborted by client');
    err.name = 'AbortError';
    err.code = 'ABORT_ERR';
    if (signal?.reason instanceof Error) err.cause = signal.reason;
    return err;
}
function throwIfAborted(signal) { if (signal?.aborted) throw abortError(signal); }
function isAbortError(e, signal) {
    return Boolean(signal?.aborted) || e?.name === 'AbortError' || e?.code === 'ABORT_ERR';
}
async function abortableSleep(ms, signal) {
    throwIfAborted(signal);
    if (!signal || ms <= 0) { await sleep(Math.max(0, ms)); return; }
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => { signal.removeEventListener?.('abort', onAbort); resolve(); }, ms);
        const onAbort = () => { clearTimeout(timer); reject(abortError(signal)); };
        signal.addEventListener?.('abort', onAbort, { once: true });
    });
    throwIfAborted(signal);
}
function resolvePinnedAccount(accountManager, pinnedAccount, availableAccounts) {
    if (!pinnedAccount || (typeof pinnedAccount !== 'object')) return null;
    let email = typeof pinnedAccount.email === 'string' && pinnedAccount.email ? pinnedAccount.email : null;
    if (!email && Number.isInteger(pinnedAccount.index) && pinnedAccount.index >= 1) {
        const all = typeof accountManager.getAllAccounts === 'function' ? accountManager.getAllAccounts() : [];
        email = all[pinnedAccount.index - 1]?.email || null;
    }
    if (!email) return null;
    const found = (availableAccounts || []).find(a => a?.email?.toLowerCase() === email.toLowerCase());
    if (!found) {
        const err = new Error(`Pinned account ${email} is not available (disabled, invalid, rate-limited, or not in pool). Refusing to rotate to another account for this session.`);
        err.code = 'PINNED_ACCOUNT_UNAVAILABLE';
        throw err;
    }
    return found;
}
function noAccountsDiagnosis(accountManager, model) {
    try {
        const all = typeof accountManager.getAllAccounts === 'function' ? accountManager.getAllAccounts() : [];
        if (all.length === 0) return 'No accounts configured. Run "atc" to add an account.';
        const enabled = all.filter(a => a.enabled !== false);
        if (enabled.length === 0) return 'All accounts are disabled. Enable an account in "atc" to continue.';
        const usable = enabled.filter(a => !a.isInvalid);
        const hourlyCap = Number(config?.hourlyAccountCap) || 0;
        if (hourlyCap > 0 && usable.length > 0 && usable.every(a => accountManager.getHourlyRequestCount(a.email) >= hourlyCap)) {
            return `RESOURCE_EXHAUSTED: Hourly request cap (${hourlyCap}/h per account) reached on ${model}. Adjust Hourly Cap in "atc settings" if needed.`;
        }
        if (usable.length === 0) return 'All enabled accounts are invalid. Run "atc" to re-authenticate accounts.';
    } catch { /* fall through to generic */ }
    return 'No accounts available';
}

// Hourly-cap reservation bookkeeping: release when the request never
// reached upstream (cancelled / token or payload failure), settle once it
// did (it keeps counting). Both are best-effort against older/mock
// managers that may not implement the reservation API.
function releaseHourlyReservation(accountManager, reservationId) {
    if (!reservationId || typeof accountManager?.releaseHourlyReservation !== 'function') return;
    try { accountManager.releaseHourlyReservation(reservationId); }
    catch (err) { logger.warn(`[CloudCode] Failed to release hourly reservation: ${errMsg(err)}`); }
}
function settleHourlyReservation(accountManager, reservationId) {
    if (!reservationId || typeof accountManager?.settleHourlyReservation !== 'function') return;
    try { accountManager.settleHourlyReservation(reservationId); }
    catch (err) { logger.warn(`[CloudCode] Failed to settle hourly reservation: ${errMsg(err)}`); }
}
// Persist an invalid mark (403 safety shield) and log failures loudly
// instead of swallowing them; a save failure must not mask the 403.
async function persistInvalidMark(accountManager, email) {
    if (typeof accountManager?.saveToDisk !== 'function') return;
    try { await accountManager.saveToDisk(); }
    catch (err) { logger.error(`[CloudCode] Failed to persist invalid mark for ${email} to disk: ${errMsg(err)}`); }
}

export async function* sendMessageStream(anthropicRequest, accountManager, fallbackEnabled = false, onAccountSelected = null) {
    const rawModel = anthropicRequest.model || '';
    const model = rawModel.replace(/\[\d+[kmbKMB]?\]$/, '');
    const singleLock = Boolean(config?.singleAccountLock || accountManager?.isSingleAccountLocked?.());
    const cfgMaxRetries = Number.isFinite(config?.maxRetries) ? config.maxRetries : MAX_RETRIES;
    const cfgMaxWaitMs = Number.isFinite(config?.maxWaitBeforeErrorMs) ? config.maxWaitBeforeErrorMs : MAX_WAIT_BEFORE_ERROR_MS;
    const cfgMaxCapRetries = Number.isFinite(config?.maxCapacityRetries) ? config.maxCapacityRetries : MAX_CAPACITY_RETRIES;
    const rawPinned = anthropicRequest.pinnedAccount;
    const pinnedAccount = (rawPinned && typeof rawPinned === 'object' &&
        ((typeof rawPinned.email === 'string' && rawPinned.email) || Number.isInteger(rawPinned.index)))
        ? rawPinned : null;
    const signal = anthropicRequest.signal || null;
    const cleanRequest = { ...anthropicRequest };
    delete cleanRequest.pinnedAccount;
    delete cleanRequest.signal;
    // Cumulative budget for all waiting (strategy waits, rate-limit waits,
    // capacity/short-limit sleeps) so a request can never wait forever.
    const waitBudgetMs = Math.max(cfgMaxWaitMs, 180000);
    let waitedMs = 0;
    const boundedSleep = async (ms) => {
        throwIfAborted(signal);
        if (waitedMs + ms > waitBudgetMs) {
            throw new Error(`RESOURCE_EXHAUSTED: Wait budget (${formatDuration(waitBudgetMs)}) exceeded while waiting for an available account on ${model}.`);
        }
        waitedMs += ms;
        await abortableSleep(ms, signal);
    };
    let lastErrorOverall = null;
    throwIfAborted(signal);

    const maxAttempts = (singleLock || pinnedAccount)
        ? 1
        : Math.max(1, Math.min(Math.max(1, accountManager.getAccountCount()), cfgMaxRetries + 1));

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
        // Clear any expired rate limits before picking
        accountManager.clearExpiredLimits();

        // Get available accounts for this model
        const availableAccounts = accountManager.getAvailableAccounts(model);

        // If no accounts available, check if we should wait or throw error
        if (availableAccounts.length === 0) {
            if (accountManager.isAllAccountsInvalid()) {
                const invalidAccounts = accountManager.getInvalidAccounts();
                const reasons = [...new Set(invalidAccounts.map(a => a.invalidReason).filter(Boolean))];
                throw new Error(
                    `All accounts are invalid: ${reasons.join('; ') || 'unknown reason'}. Run "atc" to inspect and re-authenticate accounts.`
                );
            }

            if (singleLock) {
                const locked = accountManager.getCurrentAccount();
                const lockedEmail = locked?.email || 'active account';
                const limitInfo = locked ? accountManager.getRateLimitInfo(locked.email, model) : null;
                if (limitInfo?.isRateLimited && limitInfo.waitMs > 0) {
                    throw new Error(
                        `RESOURCE_EXHAUSTED: Rate limited on ${model} (Single-Account Lock on ${lockedEmail}). Quota will reset after ${formatDuration(limitInfo.waitMs)}.`
                    );
                }
                const hourlyCap = Number(config?.hourlyAccountCap) || 0;
                if (locked && hourlyCap > 0 && accountManager.getHourlyRequestCount(locked.email) >= hourlyCap) {
                    throw new Error(
                        `RESOURCE_EXHAUSTED: Hourly request cap (${hourlyCap}/h) reached on locked account ${lockedEmail} for ${model}.`
                    );
                }
            }

            if (accountManager.isAllRateLimited(model)) {
                const minWaitMs = accountManager.getMinWaitTimeMs(model);
                const resetTime = new Date(Date.now() + minWaitMs).toISOString();

                if (minWaitMs > cfgMaxWaitMs) {
                    if (fallbackEnabled) {
                        const fallbackModel = getFallbackModel(model);
                        if (fallbackModel) {
                            logger.warn(`[CloudCode] All accounts exhausted for ${model} (${formatDuration(minWaitMs)} wait). Attempting fallback to ${fallbackModel} (streaming)`);
                            const fallbackRequest = { ...cleanRequest, model: fallbackModel, pinnedAccount, signal };
                            yield* sendMessageStream(fallbackRequest, accountManager, false, onAccountSelected);
                            return;
                        }
                    }
                    throw new Error(
                        `RESOURCE_EXHAUSTED: Rate limited on ${model}. Quota will reset after ${formatDuration(minWaitMs)}. Next available: ${resetTime}`
                    );
                }

                const accountCount = accountManager.getAccountCount();
                logger.warn(`[CloudCode] All ${accountCount} account(s) rate-limited. Waiting ${formatDuration(minWaitMs)}...`);
                await boundedSleep(minWaitMs + 500);
                accountManager.clearExpiredLimits();

                attempt--;
                continue;
            }

            throw new Error(noAccountsDiagnosis(accountManager, model));
        }

        // Select account: pinned session account wins and never rotates silently
        let account, waitMs, reservationId = null;
        if (pinnedAccount) {
            account = resolvePinnedAccount(accountManager, pinnedAccount, availableAccounts);
            waitMs = 0;
            // Pinned accounts bypass selectAccount(), so reserve their
            // hourly-cap slot explicitly (cap check included).
            if (typeof accountManager.reserveHourlyReservation === 'function') {
                reservationId = accountManager.reserveHourlyReservation(account);
                if (!reservationId) {
                    const hourlyCap = Number(config?.hourlyAccountCap) || 0;
                    throw new Error(
                        `RESOURCE_EXHAUSTED: Hourly request cap (${hourlyCap}/h) reached on pinned account ${account.email} for ${model}.`
                    );
                }
            }
        } else {
            ({ account, waitMs, reservationId = null } = accountManager.selectAccount(model));
        }

        // If strategy returns a wait time without an account, sleep and retry
        if (!account && waitMs > 0) {
            logger.info(`[CloudCode] Waiting ${formatDuration(waitMs)} for account...`);
            await boundedSleep(waitMs + 500);
            attempt--; // CRITICAL FIX: Don't count strategy wait as failure
            continue;
        }

        // If strategy returns an account with throttle wait (fallback mode), apply delay
        // This prevents overwhelming the API when using emergency/lastResort fallbacks
        if (account && waitMs > 0) {
            logger.debug(`[CloudCode] Throttling request (${waitMs}ms) - fallback mode active`);
            try {
                await boundedSleep(waitMs);
            } catch (err) {
                // Cancelled before reaching upstream: do not consume cap.
                releaseHourlyReservation(accountManager, reservationId);
                throw err;
            }
        }

        if (!account) {
            releaseHourlyReservation(accountManager, reservationId);
            logger.warn(`[CloudCode] Strategy returned no account for ${model} (attempt ${attempt + 1}/${maxAttempts})`);
            continue;
        }

        if (typeof onAccountSelected === 'function') {
            try {
                onAccountSelected(account.email, model);
            } catch (err) {
                releaseHourlyReservation(accountManager, reservationId);
                throw err;
            }
        }

        const streamState = { hasEmittedAnyEvent: false };
        let upstreamAttempted = false;
        try {
            // Get token and project for this account
            let token = await accountManager.getTokenForAccount(account);
            let project = await accountManager.getProjectForAccount(account, token);
            const payload = buildCloudCodeRequest(cleanRequest, project, account.email);

            logger.debug(`[CloudCode] Starting stream for model: ${model}`);

            // Try each endpoint with index-based loop for capacity retry support
            let lastError = null;
            let capacityRetryCount = 0;
            let shortRateLimitRetries = 0;
            let authRetryCount = 0;
            let endpointIndex = 0;

            while (endpointIndex < ANTIGRAVITY_ENDPOINT_FALLBACKS.length) {
                const endpoint = ANTIGRAVITY_ENDPOINT_FALLBACKS[endpointIndex];
                try {
                    const url = `${endpoint}/v1internal:streamGenerateContent?alt=sse`;

                    upstreamAttempted = true;
                    const response = await throttledFetch(url, {
                        method: 'POST',
                        headers: buildHeaders(token),
                        body: JSON.stringify(payload),
                        accountKey: account.email,
                        signal
                    });

                    if (!response.ok) {
                        const errorText = await response.text();
                        logger.warn(`[CloudCode] Stream error at ${endpoint}: ${response.status} - ${errorText}`);

                        if (response.status === 401) {
                            // Check for permanent auth failures
                            if (isPermanentAuthFailure(errorText)) {
                                logger.error(`[CloudCode] Permanent auth failure for ${account.email}: ${errorText.substring(0, 100)}`);
                                accountManager.markInvalid(account.email, 'Token revoked - re-authentication required');
                                throw httpError(401, errorText, 'AUTH_INVALID_PERMANENT');
                            }

                            // Transient auth error - clear caches, refetch a FRESH token, retry same endpoint once
                            lastError = httpError(401, errorText, 'AUTH_INVALID');
                            if (authRetryCount >= 1) throw lastError;
                            authRetryCount++;
                            accountManager.clearTokenCache(account.email);
                            accountManager.clearProjectCache(account.email);
                            token = await accountManager.getTokenForAccount(account);
                            project = await accountManager.getProjectForAccount(account, token);
                            continue;
                        }

                        // Check for Quota / Rate limit (either HTTP 429 or HTTP 400 with RESOURCE_EXHAUSTED)
                        const lowerErrorText = (errorText || '').toLowerCase();
                        const isQuotaOrRateLimit = response.status === 429 ||
                            lowerErrorText.includes('resource_exhausted') ||
                            lowerErrorText.includes('quota_exhausted') ||
                            lowerErrorText.includes('exhausted your capacity') ||
                            lowerErrorText.includes('quota will reset') ||
                            lowerErrorText.includes('quota exceeded') ||
                            lowerErrorText.includes('daily limit');

                        if (isQuotaOrRateLimit) {
                            const resetMs = parseResetTime(response, errorText);
                            const consecutiveFailures = accountManager.getConsecutiveFailures?.(account.email) || 0;

                            if (isModelCapacityExhausted(errorText)) {
                                if (capacityRetryCount < cfgMaxCapRetries) {
                                    const tierIndex = Math.min(capacityRetryCount, CAPACITY_BACKOFF_TIERS_MS.length - 1);
                                    const waitMs = resetMs || CAPACITY_BACKOFF_TIERS_MS[tierIndex];
                                    capacityRetryCount++;
                                    accountManager.incrementConsecutiveFailures(account.email);
                                    logger.info(`[CloudCode] Model capacity exhausted, retry ${capacityRetryCount}/${cfgMaxCapRetries} after ${formatDuration(waitMs)}...`);
                                    await boundedSleep(waitMs);
                                    continue;
                                }
                                logger.warn(`[CloudCode] Max capacity retries (${cfgMaxCapRetries}) exceeded, switching account`);
                            }

                            // For very short rate limits (< 1 second), wait and retry same endpoint
                            if (resetMs !== null && resetMs < 1000 && shortRateLimitRetries < 5) {
                                shortRateLimitRetries++;
                                logger.info(`[CloudCode] Short rate limit on ${account.email} (${resetMs}ms), waiting and retrying (${shortRateLimitRetries}/5)...`);
                                await boundedSleep(resetMs);
                                continue;
                            }

                            // Long-term quota exhaustion or rate limit: mark account and switch
                            const dedup = getRateLimitBackoff(account.email, model, resetMs);
                            if (dedup.isDuplicate) {
                                const dedupErr = httpError(429, `${dedup.message} - ${errorText}`, 'QUOTA_EXHAUSTED');
                                dedupErr.rateLimitMarkedMs = dedup.delayMs;
                                throw dedupErr;
                            }
                            const smartBackoffMs = resetMs || calculateSmartBackoff(errorText, resetMs, consecutiveFailures);
                            logger.warn(`[CloudCode] Quota/Capacity exhausted for ${account.email} (${formatDuration(smartBackoffMs)}), rotating to next account...`);
                            accountManager.markRateLimited(account.email, smartBackoffMs, model);
                            const quotaErr = httpError(429, errorText, 'QUOTA_EXHAUSTED');
                            quotaErr.rateLimitMarkedMs = smartBackoffMs;
                            throw quotaErr;
                        }

                        // Check for 503/529 MODEL_CAPACITY_EXHAUSTED - use progressive backoff like 429 capacity
                        // 529 = Site Overloaded (same treatment as 503)
                        if ((response.status === 503 || response.status === 529) && isModelCapacityExhausted(errorText)) {
                            if (capacityRetryCount < cfgMaxCapRetries) {
                                const tierIndex = Math.min(capacityRetryCount, CAPACITY_BACKOFF_TIERS_MS.length - 1);
                                const waitMs = CAPACITY_BACKOFF_TIERS_MS[tierIndex];
                                capacityRetryCount++;
                                accountManager.incrementConsecutiveFailures(account.email);
                                logger.info(`[CloudCode] ${response.status} Model capacity exhausted, retry ${capacityRetryCount}/${cfgMaxCapRetries} after ${formatDuration(waitMs)}...`);
                                await boundedSleep(waitMs);
                                continue;
                            }
                            logger.warn(`[CloudCode] Max capacity retries (${cfgMaxCapRetries}) exceeded on ${response.status}, switching account`);
                            accountManager.markRateLimited(account.email, BACKOFF_BY_ERROR_TYPE.MODEL_CAPACITY_EXHAUSTED, model);
                            const capErr = httpError(response.status, errorText, 'CAPACITY_EXHAUSTED'); capErr.rateLimitMarkedMs = BACKOFF_BY_ERROR_TYPE.MODEL_CAPACITY_EXHAUSTED; throw capErr;
                        }

                        // 400 errors are client syntax errors - fail immediately, don't retry or switch accounts
                        // (Only true syntax errors, since quota errors were handled above)
                        if (response.status === 400) {
                            logger.error(`[CloudCode] Invalid request (400): ${errorText.substring(0, 200)}`);
                            throw httpError(400, errorText, 'invalid_request_error');
                        }

                        // 403 Forbidden / ToS Restriction / Permission Denied
                        if (response.status === 403) {
                            const isBan = isAccountBanned(errorText);
                            const verifyUrl = extractVerificationUrl(errorText);
                            const reason = isBan
                                ? 'Account suspended / ToS restriction by Google'
                                : (verifyUrl ? 'Account requires verification (403)' : '403 Forbidden / Permission Denied');

                            logger.error(`[ATC SAFETY SHIELD] 403 Restriction on ${account.email}: ${reason}`);
                            accountManager.markInvalid(account.email, reason, verifyUrl);
                            await persistInvalidMark(accountManager, account.email);

                            // CRITICAL: Halt immediately. Do NOT retry other endpoints or cycle to another account!
                            throw new AccountForbiddenError(
                                `[ATC SAFETY SHIELD] Account ${account.email} received 403 Forbidden (${reason}). Rotation halted immediately to protect remaining accounts.`,
                                account.email
                            );
                        }

                        lastError = httpError(response.status, errorText);

                        if (response.status === 404) {
                            logger.warn(`[CloudCode] ${response.status} at ${endpoint}..`);
                        } else if (response.status >= 500) {
                            logger.warn(`[CloudCode] ${response.status} stream error, waiting 1s before retry...`);
                            await abortableSleep(1000, signal);
                        }

                        endpointIndex++;
                        continue;
                    }

                    // Stream the response with retry logic for empty responses
                    let currentResponse = response;

                    for (let emptyRetries = 0; emptyRetries <= MAX_EMPTY_RESPONSE_RETRIES; emptyRetries++) {
                        try {
                            yield* streamSSEResponse(currentResponse, anthropicRequest.model, streamState, { signal });
                            logger.debug('[CloudCode] Stream completed');
                            // Clear rate limit state on success
                            clearRateLimitState(account.email, model);
                            accountManager.notifySuccess(account, model, reservationId);
                            return;
                        } catch (streamError) {
                            // If stream already started emitting events to client, DO NOT retry
                            // Retrying after message_start would inject a duplicated message_start into the client stream
                            if (streamState.hasEmittedAnyEvent) {
                                logger.error('[CloudCode] Stream disconnected mid-flight after message_start, aborting retry to avoid duplicate headers');
                                throw streamError;
                            }

                            // Only retry on EmptyResponseError
                            if (!isEmptyResponseError(streamError)) {
                                throw streamError;
                            }

                            // Check if we have retries left
                            if (emptyRetries >= MAX_EMPTY_RESPONSE_RETRIES) {
                                logger.error(`[CloudCode] Empty response after ${MAX_EMPTY_RESPONSE_RETRIES} retries`);
                                throw streamError;
                            }

                            // Exponential backoff: 500ms, 1000ms, 2000ms
                            const backoffMs = 500 * Math.pow(2, emptyRetries);
                            logger.warn(`[CloudCode] Empty response, retry ${emptyRetries + 1}/${MAX_EMPTY_RESPONSE_RETRIES} after ${backoffMs}ms...`);
                            await boundedSleep(backoffMs);

                            // Refetch the response
                            currentResponse = await throttledFetch(url, {
                                method: 'POST',
                                headers: buildHeaders(token),
                                body: JSON.stringify(payload),
                                accountKey: account.email,
                                signal
                            });

                            // Handle specific error codes on retry
                            if (!currentResponse.ok) {
                                const retryErrorText = await currentResponse.text();

                                // 403 safety shield applies on refetch too: fail closed, never retry banned account
                                if (currentResponse.status === 403) {
                                    const isBan = isAccountBanned(retryErrorText);
                                    const verifyUrl = extractVerificationUrl(retryErrorText);
                                    const reason = isBan
                                        ? 'Account suspended / ToS restriction by Google'
                                        : (verifyUrl ? 'Account requires verification (403)' : '403 Forbidden / Permission Denied');
                                    logger.error(`[ATC SAFETY SHIELD] 403 Restriction on ${account.email} during empty-response retry: ${reason}`);
                                    accountManager.markInvalid(account.email, reason, verifyUrl);
                                    await persistInvalidMark(accountManager, account.email);
                                    throw new AccountForbiddenError(
                                        `[ATC SAFETY SHIELD] Account ${account.email} received 403 Forbidden (${reason}). Rotation halted immediately to protect remaining accounts.`,
                                        account.email
                                    );
                                }

                                if (currentResponse.status === 400) {
                                    throw httpError(400, retryErrorText, 'invalid_request_error');
                                }

                                // Rate limit error - mark account and throw to trigger account switch
                                if (currentResponse.status === 429) {
                                    const resetMs = parseResetTime(currentResponse, retryErrorText);
                                    accountManager.markRateLimited(account.email, resetMs, model);
                                    const rlErr = httpError(429, retryErrorText, 'QUOTA_EXHAUSTED');
                                    rlErr.rateLimitMarkedMs = resetMs;
                                    throw rlErr;
                                }

                                // Auth error - check for permanent failure
                                if (currentResponse.status === 401) {
                                    if (isPermanentAuthFailure(retryErrorText)) {
                                        logger.error(`[CloudCode] Permanent auth failure during retry for ${account.email}`);
                                        accountManager.markInvalid(account.email, 'Token revoked - re-authentication required');
                                        throw new Error(`AUTH_INVALID_PERMANENT: ${retryErrorText}`);
                                    }
                                    accountManager.clearTokenCache(account.email);
                                    accountManager.clearProjectCache(account.email);
                                    token = await accountManager.getTokenForAccount(account);
                                    project = await accountManager.getProjectForAccount(account, token);
                                    currentResponse = await throttledFetch(url, {
                                        method: 'POST',
                                        headers: buildHeaders(token),
                                        body: JSON.stringify(payload),
                                        accountKey: account.email,
                                        signal
                                    });
                                    if (currentResponse.ok) continue;
                                    const secondText = await currentResponse.text().catch(() => '');
                                    throw httpError(currentResponse.status, secondText || retryErrorText, currentResponse.status === 401 ? 'AUTH_INVALID' : undefined);
                                }

                                // For 5xx errors, continue retrying
                                if (currentResponse.status >= 500) {
                                    logger.warn(`[CloudCode] Retry got ${currentResponse.status}, will retry...`);
                                    await abortableSleep(1000, signal);
                                    currentResponse = await throttledFetch(url, {
                                        method: 'POST',
                                        headers: buildHeaders(token),
                                        body: JSON.stringify(payload),
                                        accountKey: account.email,
                                        signal
                                    });
                                    if (currentResponse.ok) {
                                        continue;
                                    }
                                    const thirdStatus = currentResponse.status;
                                    const thirdText = await currentResponse.text().catch(() => '');
                                    throw httpError(thirdStatus, thirdText || retryErrorText, 'Empty response retry failed');
                                }

                                throw httpError(currentResponse.status, retryErrorText, 'Empty response retry failed');
                            }
                        }
                    }

                } catch (rawEndpointError) {
                    const endpointError = normalizeError(rawEndpointError);
                    if (isAbortError(endpointError, signal)) throw endpointError;
                    if (streamState.hasEmittedAnyEvent) throw endpointError;
                    if (errStatus(endpointError) === 401 || errMsg(endpointError).startsWith('AUTH_INVALID')) throw endpointError;
                    if (errStatus(endpointError) === 400) throw endpointError;
                    const msg = errMsg(endpointError).toLowerCase();
                    const isQuotaErr = isRateLimitError(endpointError) ||
                        msg.includes('resource_exhausted') ||
                        msg.includes('quota_exhausted') ||
                        msg.includes('exhausted your capacity') ||
                        msg.includes('quota will reset');

                    if (isQuotaErr) {
                        throw endpointError; // Re-throw to trigger account switch
                    }
                    if (isEmptyResponseError(endpointError)) {
                        throw endpointError;
                    }
                    // 403 account-level errors - re-throw to trigger account rotation
                    if (isAccountForbiddenError(endpointError)) {
                        throw endpointError;
                    }
                    logger.warn(`[CloudCode] Stream error at ${endpoint}:`, endpointError.message);
                    lastError = endpointError;
                    endpointIndex++;
                }
            }

            // If all endpoints failed for this account
            if (lastError) {
                if (lastError.is429) {
                    logger.warn(`[CloudCode] All endpoints rate-limited for ${account.email}`);
                    accountManager.markRateLimited(account.email, lastError.resetMs, model);
                    throw new Error(`Rate limited: ${lastError.errorText}`);
                }
                throw lastError;
            }

        } catch (rawError) {
            const error = normalizeError(rawError);
            if (isAbortError(error, signal)) throw error;
            if (streamState.hasEmittedAnyEvent) throw error;
            lastErrorOverall = error;
            const errLower = errMsg(error).toLowerCase();
            const isRateOrQuota = isRateLimitError(error) ||
                errLower.includes('resource_exhausted') ||
                errLower.includes('quota_exhausted') ||
                errLower.includes('exhausted your capacity') ||
                errLower.includes('quota will reset');

            const isCapacity = errMsg(error).startsWith('CAPACITY_EXHAUSTED:');
            if (isRateOrQuota || isCapacity) {
                accountManager.notifyRateLimit(account, model, reservationId);
                const resetMs = error.rateLimitMarkedMs ?? (parseResetTime(null, error.message) || 60000);
                if (error.rateLimitMarkedMs == null) {
                    accountManager.markRateLimited(account.email, resetMs, model);
                }

                if (singleLock || pinnedAccount || attempt + 1 >= maxAttempts) {
                    throw new Error(
                        `RESOURCE_EXHAUSTED: Rate limited on ${model}. Quota will reset after ${formatDuration(resetMs)}.`
                    );
                }

                const switchDelay = getSwitchDelayWithJitter();
                waitedMs += switchDelay;
                logger.info(`[CloudCode] Account ${account.email} quota/rate-limited, cooling ${switchDelay}ms before switching account...`);
                if (switchDelay > 0) await abortableSleep(switchDelay, signal);

                if (errMsg(error).includes('RATE_LIMITED_DEDUP') && !pinnedAccount && !singleLock && waitedMs < waitBudgetMs) {
                    attempt--;
                }
                continue;
            }
            if (isAuthError(error) || errStatus(error) === 401) {
                if (singleLock || pinnedAccount) throw error;
                logger.warn(`[CloudCode] Account ${account.email} has invalid credentials, trying next...`);
                const switchDelay = getSwitchDelayWithJitter();
                if (switchDelay > 0) await abortableSleep(switchDelay, signal);
                continue;
            }
            if (isAccountForbiddenError(error)) {
                // Fail closed: Stop immediately, do NOT cycle through remaining accounts!
                logger.error(`[ATC SAFETY SHIELD] Circuit breaker triggered for ${account.email}. Aborting streaming request without rotating.`);
                throw error;
            }
            // Handle 5xx errors
            if ((errStatus(error) ?? 0) >= 500 || /^API error 5\d\d:/.test(errMsg(error))) {
                accountManager.notifyFailure(account, model, reservationId);

                // Track 5xx errors for extended cooldown
                // Note: markRateLimited already increments consecutiveFailures internally
                const currentFailures = accountManager.getConsecutiveFailures(account.email);
                if (currentFailures + 1 >= MAX_CONSECUTIVE_FAILURES) {
                    logger.warn(`[CloudCode] Account ${account.email} has ${currentFailures + 1} consecutive failures, applying extended cooldown (${formatDuration(EXTENDED_COOLDOWN_MS)})`);
                    accountManager.markRateLimited(account.email, EXTENDED_COOLDOWN_MS, model);
                } else {
                    accountManager.incrementConsecutiveFailures(account.email);
                    logger.warn(`[CloudCode] Account ${account.email} failed with 5xx stream error (${currentFailures + 1}/${MAX_CONSECUTIVE_FAILURES}), trying next...`);
                }
                continue;
            }

            if (isNetworkError(error)) {
                accountManager.notifyFailure(account, model, reservationId);

                // Track network errors for extended cooldown
                // Note: markRateLimited already increments consecutiveFailures internally
                const currentFailures = accountManager.getConsecutiveFailures(account.email);
                if (currentFailures + 1 >= MAX_CONSECUTIVE_FAILURES) {
                    logger.warn(`[CloudCode] Account ${account.email} has ${currentFailures + 1} consecutive network failures, applying extended cooldown (${formatDuration(EXTENDED_COOLDOWN_MS)})`);
                    accountManager.markRateLimited(account.email, EXTENDED_COOLDOWN_MS, model);
                } else {
                    accountManager.incrementConsecutiveFailures(account.email);
                    logger.warn(`[CloudCode] Network error for ${account.email} (stream) (${currentFailures + 1}/${MAX_CONSECUTIVE_FAILURES}), trying next account... (${error.message})`);
                }
                await abortableSleep(1000, signal);
                continue;
            }

            throw error;
        } finally {
            // Release only when upstream never saw the request; once it
            // did, the attempt counts toward the hourly cap (settle).
            // notify* above already settles this reservation; settling
            // again is a harmless no-op.
            if (upstreamAttempted) settleHourlyReservation(accountManager, reservationId);
            else releaseHourlyReservation(accountManager, reservationId);
        }
    }

    // All retries exhausted - try fallback model if enabled
    if (fallbackEnabled) {
        const fallbackModel = getFallbackModel(model);
        if (fallbackModel) {
            logger.warn(`[CloudCode] All retries exhausted for ${model}. Attempting fallback to ${fallbackModel} (streaming)`);
            const fallbackRequest = { ...cleanRequest, model: fallbackModel, pinnedAccount, signal };
            yield* sendMessageStream(fallbackRequest, accountManager, false, onAccountSelected);
            return;
        }
    }

    throw lastErrorOverall || new Error('Max retries exceeded');
}

