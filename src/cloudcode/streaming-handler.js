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
    isServiceDisabledProject,
    calculateSmartBackoff
} from './rate-limit-state.js';
import crypto from 'crypto';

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

export async function* sendMessageStream(anthropicRequest, accountManager, fallbackEnabled = false, onAccountSelected = null) {
    const rawModel = anthropicRequest.model || '';
    const model = rawModel.replace(/\[\d+[kmbKMB]?\]$/, '');
    const singleLock = Boolean(config?.singleAccountLock || accountManager?.isSingleAccountLocked?.());
    const cfgMaxRetries = Number.isFinite(config?.maxRetries) ? config.maxRetries : MAX_RETRIES;
    const cfgMaxWaitMs = Number.isFinite(config?.maxWaitBeforeErrorMs) ? config.maxWaitBeforeErrorMs : MAX_WAIT_BEFORE_ERROR_MS;
    const cfgMaxCapRetries = Number.isFinite(config?.maxCapacityRetries) ? config.maxCapacityRetries : MAX_CAPACITY_RETRIES;

    const maxAttempts = singleLock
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
                            const fallbackRequest = { ...anthropicRequest, model: fallbackModel };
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
                await sleep(minWaitMs + 500);
                accountManager.clearExpiredLimits();

                attempt--;
                continue;
            }

            const hourlyCap = Number(config?.hourlyAccountCap) || 0;
            if (hourlyCap > 0) {
                throw new Error(
                    `RESOURCE_EXHAUSTED: Hourly request cap (${hourlyCap}/h per account) reached on ${model}. Adjust Hourly Cap in "atc settings" if needed.`
                );
            }

            throw new Error('No accounts available');
        }

        // Select account using configured strategy
        const { account, waitMs } = accountManager.selectAccount(model);

        // If strategy returns a wait time without an account, sleep and retry
        if (!account && waitMs > 0) {
            logger.info(`[CloudCode] Waiting ${formatDuration(waitMs)} for account...`);
            await sleep(waitMs + 500);
            attempt--; // CRITICAL FIX: Don't count strategy wait as failure
            continue;
        }

        // If strategy returns an account with throttle wait (fallback mode), apply delay
        // This prevents overwhelming the API when using emergency/lastResort fallbacks
        if (account && waitMs > 0) {
            logger.debug(`[CloudCode] Throttling request (${waitMs}ms) - fallback mode active`);
            await sleep(waitMs);
        }

        if (!account) {
            logger.warn(`[CloudCode] Strategy returned no account for ${model} (attempt ${attempt + 1}/${maxAttempts})`);
            continue;
        }

        if (typeof onAccountSelected === 'function') {
            onAccountSelected(account.email, model);
        }

        try {
            // Get token and project for this account
            const token = await accountManager.getTokenForAccount(account);
            const project = await accountManager.getProjectForAccount(account, token);
            const payload = buildCloudCodeRequest(anthropicRequest, project, account.email);

            logger.debug(`[CloudCode] Starting stream for model: ${model}`);

            // Try each endpoint with index-based loop for capacity retry support
            let lastError = null;
            let capacityRetryCount = 0;
            let projectRediscovered = false;
            let endpointIndex = 0;

            while (endpointIndex < ANTIGRAVITY_ENDPOINT_FALLBACKS.length) {
                const endpoint = ANTIGRAVITY_ENDPOINT_FALLBACKS[endpointIndex];
                try {
                    const url = `${endpoint}/v1internal:streamGenerateContent?alt=sse`;

                    const response = await throttledFetch(url, {
                        method: 'POST',
                        headers: buildHeaders(token),
                        body: JSON.stringify(payload),
                        accountKey: account.email
                    });

                    if (!response.ok) {
                        const errorText = await response.text();
                        logger.warn(`[CloudCode] Stream error at ${endpoint}: ${response.status} - ${errorText}`);

                        if (response.status === 401) {
                            // Check for permanent auth failures
                            if (isPermanentAuthFailure(errorText)) {
                                logger.error(`[CloudCode] Permanent auth failure for ${account.email}: ${errorText.substring(0, 100)}`);
                                accountManager.markInvalid(account.email, 'Token revoked - re-authentication required');
                                throw new Error(`AUTH_INVALID_PERMANENT: ${errorText}`);
                            }

                            // Transient auth error - clear caches and retry
                            accountManager.clearTokenCache(account.email);
                            accountManager.clearProjectCache(account.email);
                            endpointIndex++;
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
                                    await sleep(waitMs);
                                    continue;
                                }
                                logger.warn(`[CloudCode] Max capacity retries (${cfgMaxCapRetries}) exceeded, switching account`);
                            }

                            // For very short rate limits (< 1 second), wait and retry same endpoint
                            if (resetMs !== null && resetMs < 1000 && capacityRetryCount < 5) { capacityRetryCount++;
                                logger.info(`[CloudCode] Short rate limit on ${account.email} (${resetMs}ms), waiting and retrying...`);
                                await sleep(resetMs);
                                continue;
                            }

                            // Long-term quota exhaustion or rate limit: mark account and switch
                            const smartBackoffMs = resetMs || calculateSmartBackoff(errorText, resetMs, consecutiveFailures);
                            logger.warn(`[CloudCode] Quota/Capacity exhausted for ${account.email} (${formatDuration(smartBackoffMs)}), rotating to next account...`);
                            accountManager.markRateLimited(account.email, smartBackoffMs, model);
                            throw new Error(`QUOTA_EXHAUSTED: ${errorText}`);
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
                                await sleep(waitMs);
                                continue;
                            }
                            logger.warn(`[CloudCode] Max capacity retries (${cfgMaxCapRetries}) exceeded on ${response.status}, switching account`);
                            accountManager.markRateLimited(account.email, BACKOFF_BY_ERROR_TYPE.MODEL_CAPACITY_EXHAUSTED, model);
                            throw new Error(`CAPACITY_EXHAUSTED: ${errorText}`);
                        }

                        // 400 errors are client syntax errors - fail immediately, don't retry or switch accounts
                        // (Only true syntax errors, since quota errors were handled above)
                        if (response.status === 400) {
                            logger.error(`[CloudCode] Invalid request (400): ${errorText.substring(0, 200)}`);
                            throw new Error(`invalid_request_error: ${errorText}`);
                        }

                        // 403: only a true ToS ban or a validation checkpoint is an
                        // account-level answer worth marking invalid. Any other 403
                        // (project/endpoint-level PERMISSION_DENIED etc.) falls
                        // through to the next endpoint below, matching
                        // antigravity-claude-proxy — marking the account invalid
                        // for those is how healthy accounts ended up [banned].
                        // 403 SERVICE_DISABLED: the stored project does not serve
                        // Cloud Code. Drop it, rediscover the managed project and
                        // retry once instead of failing every model fallback.
                        if (response.status === 403 && !projectRediscovered && isServiceDisabledProject(errorText)) {
                            projectRediscovered = true;
                            logger.warn(`[CloudCode] SERVICE_DISABLED for stored project of ${account.email}; rediscovering managed project and retrying once`);
                            await accountManager.invalidateProject(account);
                            const freshProject = await accountManager.getProjectForAccount(account, token);
                            payload.project = freshProject;
                            endpointIndex = 0;
                            continue;
                        }
                        if (response.status === 403 && isAccountBanned(errorText)) {
                            logger.error(`[ATC SAFETY SHIELD] 403 ToS ban on ${account.email}: Account suspended / ToS restriction by Google`);
                            accountManager.markInvalid(account.email, 'Account suspended / ToS restriction by Google');
                            accountManager.saveToDisk().catch(() => {});
                            throw new AccountForbiddenError(
                                `[ATC SAFETY SHIELD] Account ${account.email} received 403 Forbidden (Account suspended / ToS restriction by Google). Rotation halted immediately to protect remaining accounts.`,
                                account.email
                            );
                        }
                        if (response.status === 403 && isValidationRequired(errorText)) {
                            const verifyUrl = extractVerificationUrl(errorText);
                            logger.error(`[ATC SAFETY SHIELD] 403 validation required on ${account.email}`);
                            accountManager.markInvalid(account.email, 'Account requires verification (403)', verifyUrl);
                            accountManager.saveToDisk().catch(() => {});
                            throw new AccountForbiddenError(
                                `[ATC SAFETY SHIELD] Account ${account.email} received 403 Forbidden (Account requires verification (403)). Rotation halted immediately to protect remaining accounts.`,
                                account.email
                            );
                        }

                        lastError = new Error(`API error ${response.status}: ${errorText}`);

                        if (response.status === 404) {
                            logger.warn(`[CloudCode] ${response.status} at ${endpoint}..`);
                        } else if (response.status >= 500) {
                            logger.warn(`[CloudCode] ${response.status} stream error, waiting 1s before retry...`);
                            await sleep(1000);
                        }

                        endpointIndex++;
                        continue;
                    }

                    // Stream the response with retry logic for empty responses
                    let currentResponse = response;
                    const streamState = { hasEmittedAnyEvent: false };

                    for (let emptyRetries = 0; emptyRetries <= MAX_EMPTY_RESPONSE_RETRIES; emptyRetries++) {
                        try {
                            yield* streamSSEResponse(currentResponse, anthropicRequest.model, streamState);
                            logger.debug('[CloudCode] Stream completed');
                            // Clear rate limit state on success
                            clearRateLimitState(account.email, model);
                            accountManager.notifySuccess(account, model);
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
                            await sleep(backoffMs);

                            // Refetch the response
                            currentResponse = await throttledFetch(url, {
                                method: 'POST',
                                headers: buildHeaders(token),
                                body: JSON.stringify(payload),
                                accountKey: account.email
                            });

                            // Handle specific error codes on retry
                            if (!currentResponse.ok) {
                                const retryErrorText = await currentResponse.text();

                                // Rate limit error - mark account and throw to trigger account switch
                                if (currentResponse.status === 429) {
                                    const resetMs = parseResetTime(currentResponse, retryErrorText);
                                    accountManager.markRateLimited(account.email, resetMs, model);
                                    throw new Error(`429 RESOURCE_EXHAUSTED during retry: ${retryErrorText}`);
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
                                    throw new Error(`401 AUTH_INVALID during retry: ${retryErrorText}`);
                                }

                                // For 5xx errors, continue retrying
                                if (currentResponse.status >= 500) {
                                    logger.warn(`[CloudCode] Retry got ${currentResponse.status}, will retry...`);
                                    await sleep(1000);
                                    currentResponse = await throttledFetch(url, {
                                        method: 'POST',
                                        headers: buildHeaders(token),
                                        body: JSON.stringify(payload),
                                        accountKey: account.email
                                    });
                                    if (currentResponse.ok) {
                                        continue;
                                    }
                                }

                                throw new Error(`Empty response retry failed: ${currentResponse.status} - ${retryErrorText}`);
                            }
                        }
                    }

                } catch (endpointError) {
                    const msg = (endpointError.message || '').toLowerCase();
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
                    // 400 errors are client syntax errors - re-throw immediately, don't retry (only true syntax errors)
                    if (endpointError.message?.includes('400') && !isQuotaErr) {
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

        } catch (error) {
            const errLower = (error.message || '').toLowerCase();
            const isRateOrQuota = isRateLimitError(error) ||
                errLower.includes('resource_exhausted') ||
                errLower.includes('quota_exhausted') ||
                errLower.includes('exhausted your capacity') ||
                errLower.includes('quota will reset');

            if (isRateOrQuota) {
                accountManager.notifyRateLimit(account, model);
                const resetMs = parseResetTime(null, error.message) || 60000;
                accountManager.markRateLimited(account.email, resetMs, model);

                if (singleLock || attempt + 1 >= maxAttempts) {
                    throw new Error(
                        `RESOURCE_EXHAUSTED: Rate limited on ${model}. Quota will reset after ${formatDuration(resetMs)}.`
                    );
                }

                const switchDelay = getSwitchDelayWithJitter();
                logger.info(`[CloudCode] Account ${account.email} quota/rate-limited, cooling ${switchDelay}ms before switching account...`);
                if (switchDelay > 0) await sleep(switchDelay);

                if (error.message?.includes('RATE_LIMITED_DEDUP')) {
                    attempt--;
                }
                continue;
            }
            if (isAuthError(error)) {
                if (singleLock) throw error;
                logger.warn(`[CloudCode] Account ${account.email} has invalid credentials, trying next...`);
                const switchDelay = getSwitchDelayWithJitter();
                if (switchDelay > 0) await sleep(switchDelay);
                continue;
            }
            if (isAccountForbiddenError(error)) {
                // Fail closed: Stop immediately, do NOT cycle through remaining accounts!
                logger.error(`[ATC SAFETY SHIELD] Circuit breaker triggered for ${account.email}. Aborting streaming request without rotating.`);
                throw error;
            }
            // Handle 5xx errors
            if (error.message.includes('API error 5') || error.message.includes('500') || error.message.includes('503')) {
                accountManager.notifyFailure(account, model);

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
                accountManager.notifyFailure(account, model);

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
                await sleep(1000);
                continue;
            }

            throw error;
        }
    }

    // All retries exhausted - try fallback model if enabled
    if (fallbackEnabled) {
        const fallbackModel = getFallbackModel(model);
        if (fallbackModel) {
            logger.warn(`[CloudCode] All retries exhausted for ${model}. Attempting fallback to ${fallbackModel} (streaming)`);
            const fallbackRequest = { ...anthropicRequest, model: fallbackModel };
            yield* sendMessageStream(fallbackRequest, accountManager, false, onAccountSelected);
            return;
        }
    }

    throw new Error('Max retries exceeded');
}

/**
 * Emit a fallback message when all retry attempts fail with empty response
 * @param {string} model - The model name
 * @yields {Object} Anthropic-format SSE events for empty response fallback
 */
function* emitEmptyResponseFallback(model) {
    // Use proper message ID format consistent with Anthropic API
    const messageId = `msg_${crypto.randomBytes(16).toString('hex')}`;

    yield {
        type: 'message_start',
        message: {
            id: messageId,
            type: 'message',
            role: 'assistant',
            content: [],
            model: model,
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 0, output_tokens: 0 }
        }
    };

    yield {
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '' }
    };

    yield {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: '[No response after retries - please try again]' }
    };

    yield { type: 'content_block_stop', index: 0 };

    yield {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 0 }
    };

    yield { type: 'message_stop' };
}
