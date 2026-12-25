/**
 * SSE Streamer for Cloud Code
 *
 * Streams SSE events in real-time, converting Google format to Anthropic format.
 * Handles thinking blocks, text blocks, and tool use blocks.
 */

import crypto from 'crypto';
import { MIN_SIGNATURE_LENGTH, getModelFamily } from '../constants.js';
import { EmptyResponseError } from '../errors.js';
import { cacheSignature, cacheThinkingSignature } from '../format/signature-cache.js';
import { logger } from '../utils/logger.js';

// finishReasons that mean the upstream refused/blocked the content.
const REFUSAL_FINISH_REASONS = new Set([
    'SAFETY',
    'BLOCKLIST',
    'PROHIBITED_CONTENT',
    'SPII',
    'IMAGE_SAFETY',
    'RECITATION'
]);

// finishReasons that mean the model produced an unusable tool call.
const MALFORMED_FINISH_REASONS = new Set([
    'MALFORMED_FUNCTION_CALL',
    'UNEXPECTED_TOOL_CALL'
]);

/**
 * Build an Error from an upstream `{ error: {...} }` SSE payload.
 * The message keeps the upstream status/code text so handler-side
 * classification (quota/auth/403 substring checks) keeps working.
 */
function upstreamError(errorPayload) {
    const err = errorPayload && typeof errorPayload === 'object' ? errorPayload : {};
    const detail = err.message || err.status || 'Unknown upstream error';
    const prefix = err.code ? `${err.code} ` : '';
    const error = new Error(`Upstream SSE error: ${prefix}${detail}`);
    if (err.code) error.status = err.code;
    if (err.status) error.upstreamStatus = err.status;
    return error;
}

/**
 * Whether a part carries real content worth opening the message for.
 * Empty text / empty thought parts must not emit a bare message_start:
 * a stream of only those is an empty response and has to stay retryable
 * (streamState.hasEmittedAnyEvent must remain false).
 */
function isMeaningfulPart(part) {
    if (!part || typeof part !== 'object') return false;
    if (part.thought === true) return Boolean(part.text || part.thoughtSignature);
    if (part.functionCall || part.inlineData) return true;
    return typeof part.text === 'string' && part.text !== '';
}

/**
 * Stream SSE response and yield Anthropic-format events
 *
 * @param {Response} response - The HTTP response with SSE body
 * @param {string} originalModel - The original model name
 * @param {Object} [streamState] - Optional state tracking object to signal emitted events
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal] - Aborts streaming and cancels the upstream body
 * @yields {Object} Anthropic-format SSE events
 * @throws {EmptyResponseError} When no meaningful content arrived (nothing
 *   was emitted, so callers may retry); refusal/malformed finishes instead
 *   complete normally with stop_reason refusal/stop_sequence
 * @throws {Error} On an upstream `{error}` payload
 */
export async function* streamSSEResponse(response, originalModel, streamState = null, options = null) {
    const messageId = `msg_${crypto.randomBytes(16).toString('hex')}`;
    let hasEmittedStart = false;
    let blockIndex = 0;
    let currentBlockType = null;
    let currentThinkingSignature = '';
    let inputTokens = 0;
    let candidatesTokens = 0;
    let thoughtsTokens = 0;
    let cacheReadTokens = 0;
    let stopReason = null;

    const signal = options?.signal || null;
    if (signal?.aborted) {
        throw signal.reason || new Error('Aborted');
    }

    if (!response?.body) {
        throw new EmptyResponseError('Response has no body');
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let streamDone = false;

    const onAbort = () => {
        reader.cancel(signal?.reason).catch(() => {});
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    // Close the open block (flushing a pending thinking signature first).
    // Generator because it yields; callers use yield*.
    function* closeCurrentBlock() {
        if (currentBlockType === null) return;
        if (currentBlockType === 'thinking' && currentThinkingSignature) {
            yield {
                type: 'content_block_delta',
                index: blockIndex,
                delta: { type: 'signature_delta', signature: currentThinkingSignature }
            };
            currentThinkingSignature = '';
        }
        yield { type: 'content_block_stop', index: blockIndex };
        blockIndex++;
        currentBlockType = null;
    }

    function* processData(data) {
        const innerResponse = data?.response || data;
        const errorPayload = data?.error || innerResponse?.error;
        if (errorPayload) {
            throw upstreamError(errorPayload);
        }
        if (!innerResponse || typeof innerResponse !== 'object') return;

        // Extract usage metadata (including cache + thinking tokens).
        // thoughtsTokenCount is billed output that candidatesTokenCount omits.
        const usage = innerResponse.usageMetadata;
        if (usage) {
            if (typeof usage.promptTokenCount === 'number') inputTokens = usage.promptTokenCount;
            if (typeof usage.candidatesTokenCount === 'number') candidatesTokens = usage.candidatesTokenCount;
            if (typeof usage.thoughtsTokenCount === 'number') thoughtsTokens = usage.thoughtsTokenCount;
            if (typeof usage.cachedContentTokenCount === 'number') cacheReadTokens = usage.cachedContentTokenCount;
        }

        const candidates = innerResponse.candidates || [];
        const firstCandidate = candidates[0] || {};
        const content = firstCandidate.content || {};
        const parts = content.parts || [];
        const finishReason = firstCandidate.finishReason || null;
        const blockReason = innerResponse.promptFeedback?.blockReason || null;

        const isRefusal = REFUSAL_FINISH_REASONS.has(finishReason) ||
            (blockReason && REFUSAL_FINISH_REASONS.has(blockReason));
        const isMalformed = MALFORMED_FINISH_REASONS.has(finishReason);

        // Record terminal stop reasons before deciding on message_start so
        // a SAFETY finish with no parts still completes as a refusal
        // instead of looking like an empty (retryable) response.
        // Refusal/malformed override a plain end_turn from an earlier chunk,
        // but never a real tool_use.
        if (isRefusal && stopReason !== 'tool_use' && stopReason !== 'refusal') {
            stopReason = 'refusal';
            logger.warn(`[CloudCode] Upstream rejected content (${finishReason || blockReason})`);
        } else if (isMalformed && (!stopReason || stopReason === 'end_turn')) {
            stopReason = 'stop_sequence';
            logger.warn(`[CloudCode] Upstream reported ${finishReason}`);
        } else if (!stopReason) {
            if (finishReason === 'MAX_TOKENS') {
                stopReason = 'max_tokens';
            } else if (finishReason === 'STOP') {
                stopReason = 'end_turn';
            }
        }

        // Emit message_start only on first meaningful content (or a
        // terminal refusal/malformed finish). Empty-text-only streams
        // emit nothing and throw EmptyResponseError below.
        // Note: input_tokens = promptTokenCount - cachedContentTokenCount
        // (Antigravity includes cached in total), clamped at 0.
        if (!hasEmittedStart && (parts.some(isMeaningfulPart) || isRefusal || isMalformed)) {
            hasEmittedStart = true;
            if (streamState) streamState.hasEmittedAnyEvent = true;
            yield {
                type: 'message_start',
                message: {
                    id: messageId,
                    type: 'message',
                    role: 'assistant',
                    content: [],
                    model: originalModel,
                    stop_reason: null,
                    stop_sequence: null,
                    usage: {
                        input_tokens: Math.max(0, inputTokens - cacheReadTokens),
                        output_tokens: 0,
                        cache_read_input_tokens: cacheReadTokens,
                        cache_creation_input_tokens: 0
                    }
                }
            };
        }

        if (!hasEmittedStart) return;

        // Process each part. functionCall/inlineData are checked before
        // text so a part carrying both an empty text field and a tool
        // call is not dropped.
        for (const part of parts) {
            if (!part || typeof part !== 'object') continue;

            if (part.thought === true) {
                // Handle thinking block; skip empty thoughts with no
                // signature (they would open a bare thinking block).
                const text = part.text || '';
                const signature = part.thoughtSignature || '';
                if (!text && !signature) continue;

                if (currentBlockType !== 'thinking') {
                    yield* closeCurrentBlock();
                    currentBlockType = 'thinking';
                    currentThinkingSignature = '';
                    yield {
                        type: 'content_block_start',
                        index: blockIndex,
                        content_block: { type: 'thinking', thinking: '' }
                    };
                }

                if (signature && signature.length >= MIN_SIGNATURE_LENGTH) {
                    currentThinkingSignature = signature;
                    // Cache thinking signature with model family for cross-model compatibility
                    const modelFamily = getModelFamily(originalModel);
                    cacheThinkingSignature(signature, modelFamily);
                }

                if (text) {
                    yield {
                        type: 'content_block_delta',
                        index: blockIndex,
                        delta: { type: 'thinking_delta', thinking: text }
                    };
                }

            } else if (part.functionCall) {
                // Handle tool use
                // For Gemini 3+, capture thoughtSignature from the functionCall part
                // The signature is a sibling to functionCall, not inside it
                const functionCallSignature = part.thoughtSignature || '';

                yield* closeCurrentBlock();
                currentBlockType = 'tool_use';
                stopReason = 'tool_use';

                const toolId = part.functionCall.id || `toolu_${crypto.randomBytes(12).toString('hex')}`;

                // For Gemini, include the thoughtSignature in the tool_use block
                // so it can be sent back in subsequent requests
                const toolUseBlock = {
                    type: 'tool_use',
                    id: toolId,
                    name: part.functionCall.name,
                    input: {}
                };

                // Store the signature in the tool_use block for later retrieval
                if (functionCallSignature && functionCallSignature.length >= MIN_SIGNATURE_LENGTH) {
                    toolUseBlock.thoughtSignature = functionCallSignature;
                    // Cache for future requests (Claude Code may strip this field)
                    cacheSignature(toolId, functionCallSignature);
                }

                yield {
                    type: 'content_block_start',
                    index: blockIndex,
                    content_block: toolUseBlock
                };

                yield {
                    type: 'content_block_delta',
                    index: blockIndex,
                    delta: {
                        type: 'input_json_delta',
                        partial_json: JSON.stringify(part.functionCall.args || {})
                    }
                };
            } else if (part.inlineData) {
                // Handle image content from Google format
                yield* closeCurrentBlock();
                currentBlockType = 'image';

                // Emit image block as a complete block
                yield {
                    type: 'content_block_start',
                    index: blockIndex,
                    content_block: {
                        type: 'image',
                        source: {
                            type: 'base64',
                            media_type: part.inlineData.mimeType,
                            data: part.inlineData.data
                        }
                    }
                };

                yield { type: 'content_block_stop', index: blockIndex };
                blockIndex++;
                currentBlockType = null;
            } else if (part.text !== undefined) {
                // Skip empty text parts (but preserve whitespace-only chunks for proper spacing)
                if (part.text === '') {
                    continue;
                }

                // Handle regular text
                if (currentBlockType !== 'text') {
                    yield* closeCurrentBlock();
                    currentBlockType = 'text';
                    yield {
                        type: 'content_block_start',
                        index: blockIndex,
                        content_block: { type: 'text', text: '' }
                    };
                }

                yield {
                    type: 'content_block_delta',
                    index: blockIndex,
                    delta: { type: 'text_delta', text: part.text }
                };
            }
        }
    }

    function* processLine(line) {
        const trimmed = line.replace(/\r$/, '');
        if (!trimmed.startsWith('data:')) return;
        const jsonText = trimmed.slice(5).trim();
        if (!jsonText || jsonText === '[DONE]') return;

        let data;
        try {
            data = JSON.parse(jsonText);
        } catch (parseError) {
            logger.warn('[CloudCode] SSE parse error:', parseError.message);
            return;
        }
        // Outside the JSON try/catch: upstream error payloads must propagate.
        yield* processData(data);
    }

    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done) {
                streamDone = true;
                break;
            }

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
                yield* processLine(line);
            }
        }

        if (signal?.aborted) {
            throw signal.reason || new Error('Aborted');
        }

        // Flush decoder-held bytes and process the remaining buffer even
        // without a trailing newline, through the same path as every
        // other chunk - the final chunk can carry a tool call, thinking
        // or image part, not just text.
        buffer += decoder.decode();
        if (buffer) {
            for (const line of buffer.split('\n')) {
                yield* processLine(line);
            }
            buffer = '';
        }

        // Handle no meaningful content - throw to trigger empty-retry in
        // streaming-handler. Nothing was emitted (hasEmittedAnyEvent is
        // still false), so retrying cannot duplicate message_start.
        if (!hasEmittedStart) {
            logger.warn('[CloudCode] No content parts received, throwing for retry');
            throw new EmptyResponseError('No content parts received from API');
        }

        // Close any open block
        yield* closeCurrentBlock();

        // Emit message_delta and message_stop
        yield {
            type: 'message_delta',
            delta: { stop_reason: stopReason || 'end_turn', stop_sequence: null },
            usage: {
                output_tokens: candidatesTokens + thoughtsTokens,
                cache_read_input_tokens: cacheReadTokens,
                cache_creation_input_tokens: 0
            }
        };

        yield { type: 'message_stop' };
    } finally {
        signal?.removeEventListener?.('abort', onAbort);
        if (!streamDone) {
            // Consumer broke out early, error, or abort: cancel the reader
            // so the upstream connection is released instead of streaming
            // (and billing quota) to completion.
            try { await reader.cancel(); } catch { /* already closed */ }
        }
        try { reader.releaseLock(); } catch { /* lock already released */ }
    }
}
