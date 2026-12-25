/**
 * Response Converter
 * Converts Google Generative AI responses to Anthropic Messages API format
 */

import crypto from 'crypto';
import { MIN_SIGNATURE_LENGTH, getModelFamily } from '../constants.js';
import { cacheSignature, cacheThinkingSignature } from './signature-cache.js';
import { sanitizeToolName } from './tool-name.js';

// finishReasons that mean the upstream refused/blocked the content.
// Mirrors the streaming converter (sse-streamer), which maps these to
// stop_reason "refusal" — the non-streaming path must agree instead of
// reporting an empty success.
const REFUSAL_FINISH_REASONS = new Set([
    'SAFETY',
    'BLOCKLIST',
    'PROHIBITED_CONTENT',
    'SPII',
    'IMAGE_SAFETY',
    'IMAGE_PROHIBITED_CONTENT',
    'IMAGE_RECITATION'
]);

function upstreamError(message, status) {
    const err = new Error(message);
    err.status = status;
    err.statusCode = status;
    return err;
}

function nonNegativeInt(value) {
    const n = typeof value === 'number' ? value : Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * Convert Google Generative AI response to Anthropic Messages API format
 *
 * Throws (with .status/.statusCode) on an upstream error payload or a
 * response with no candidates at all, rather than fabricating an empty
 * successful message. Safety blocks map to stop_reason "refusal",
 * consistent with streaming.
 *
 * @param {Object} googleResponse - Google format response (the inner response object)
 * @param {string} model - The model name used
 * @param {Object} [options]
 * @param {string} [options.scope] - session/account scope for the signature cache
 * @returns {Object} Anthropic format response
 */
export function convertGoogleToAnthropic(googleResponse, model, options = {}) {
    if (!googleResponse || typeof googleResponse !== 'object') {
        throw upstreamError('Empty response from upstream', 502);
    }
    const scope = options?.scope;

    // Error payloads can appear at the wrapper level or inside `response`.
    const response = (googleResponse.response && typeof googleResponse.response === 'object')
        ? googleResponse.response
        : googleResponse;
    const errorPayload = response.error || googleResponse.error;
    if (errorPayload) {
        const STATUS_BY_NAME = {
            INVALID_ARGUMENT: 400, UNAUTHENTICATED: 401, PERMISSION_DENIED: 403,
            NOT_FOUND: 404, RESOURCE_EXHAUSTED: 429, INTERNAL: 500, UNAVAILABLE: 503
        };
        const status = nonNegativeInt(errorPayload.code)
            || nonNegativeInt(errorPayload.status)
            || STATUS_BY_NAME[errorPayload.status]
            || 502;
        const message = typeof errorPayload.message === 'string' && errorPayload.message
            ? errorPayload.message
            : `Upstream error${errorPayload.status ? `: ${errorPayload.status}` : ''}`;
        throw upstreamError(message, status >= 400 && status < 600 ? status : 502);
    }

    const candidates = Array.isArray(response.candidates) ? response.candidates : [];
    const blockReason = response.promptFeedback?.blockReason;

    if (candidates.length === 0 && !blockReason) {
        throw upstreamError('Upstream returned no candidates', 502);
    }

    const firstCandidate = (candidates[0] && typeof candidates[0] === 'object') ? candidates[0] : {};
    const parts = Array.isArray(firstCandidate.content?.parts) ? firstCandidate.content.parts : [];

    // Convert parts to Anthropic content blocks
    const anthropicContent = [];
    let hasToolCalls = false;

    for (const part of parts) {
        if (!part || typeof part !== 'object') continue;

        if (part.text !== undefined && part.text !== null) {
            const text = typeof part.text === 'string' ? part.text : String(part.text);
            if (part.thought === true) {
                const signature = typeof part.thoughtSignature === 'string' ? part.thoughtSignature : '';

                if (signature.length >= MIN_SIGNATURE_LENGTH) {
                    cacheThinkingSignature(signature, getModelFamily(model), scope);
                }

                anthropicContent.push({
                    type: 'thinking',
                    thinking: text,
                    signature
                });
            } else {
                anthropicContent.push({ type: 'text', text });
            }
        } else if (part.functionCall && typeof part.functionCall === 'object') {
            const toolId = part.functionCall.id || `toolu_${crypto.randomBytes(12).toString('hex')}`;
            const args = part.functionCall.args;
            const toolUseBlock = {
                type: 'tool_use',
                id: toolId,
                // Same sanitization as declarations/history so the name
                // the client sends back matches the declared tool.
                name: sanitizeToolName(part.functionCall.name),
                input: (args && typeof args === 'object' && !Array.isArray(args))
                    ? args
                    : (args === null || args === undefined ? {} : { value: args })
            };

            if (typeof part.thoughtSignature === 'string' && part.thoughtSignature.length >= MIN_SIGNATURE_LENGTH) {
                toolUseBlock.thoughtSignature = part.thoughtSignature;
                cacheSignature(toolId, part.thoughtSignature, scope);
            }

            anthropicContent.push(toolUseBlock);
            hasToolCalls = true;
        } else if (part.inlineData && typeof part.inlineData === 'object') {
            anthropicContent.push({
                type: 'image',
                source: {
                    type: 'base64',
                    media_type: part.inlineData.mimeType,
                    data: part.inlineData.data
                }
            });
        }
    }

    // Determine stop reason. Refusal/malformed outcomes must never be
    // reported as a plain successful end_turn.
    const finishReason = firstCandidate.finishReason;
    let stopReason;
    if (blockReason || REFUSAL_FINISH_REASONS.has(finishReason)) {
        stopReason = 'refusal';
    } else if (finishReason === 'MALFORMED_FUNCTION_CALL') {
        // Matches streaming (sse-streamer maps this to stop_sequence).
        stopReason = 'stop_sequence';
    } else if (finishReason === 'MAX_TOKENS') {
        stopReason = 'max_tokens';
    } else if (finishReason === 'TOOL_USE' || hasToolCalls) {
        stopReason = 'tool_use';
    } else if (!finishReason || finishReason === 'STOP') {
        stopReason = 'end_turn';
    } else if (anthropicContent.length === 0) {
        // Unknown terminal reason with no content: surface it as an
        // upstream failure instead of an empty success.
        throw upstreamError(`Upstream finished with reason ${finishReason} and no content`, 502);
    } else {
        stopReason = 'end_turn';
    }

    // Usage. promptTokenCount is the TOTAL (includes cached) while
    // Anthropic's input_tokens excludes cached, hence the subtraction —
    // clamped so inconsistent upstream numbers never go negative.
    // Thinking tokens are billed as output, so thoughtsTokenCount is
    // added to candidatesTokenCount.
    const usageMetadata = (response.usageMetadata && typeof response.usageMetadata === 'object')
        ? response.usageMetadata
        : {};
    const promptTokens = nonNegativeInt(usageMetadata.promptTokenCount);
    const cachedTokens = nonNegativeInt(usageMetadata.cachedContentTokenCount);
    const outputTokens = nonNegativeInt(usageMetadata.candidatesTokenCount)
        + nonNegativeInt(usageMetadata.thoughtsTokenCount);

    return {
        id: `msg_${crypto.randomBytes(16).toString('hex')}`,
        type: 'message',
        role: 'assistant',
        content: anthropicContent.length > 0 ? anthropicContent : [{ type: 'text', text: '' }],
        model,
        stop_reason: stopReason,
        stop_sequence: null,
        usage: {
            input_tokens: Math.max(0, promptTokens - cachedTokens),
            output_tokens: outputTokens,
            cache_read_input_tokens: cachedTokens,
            cache_creation_input_tokens: 0
        }
    };
}
