/**
 * SSE Parser for Cloud Code
 *
 * Parses SSE responses for non-streaming thinking models.
 * Accumulates all parts and returns a single response.
 */

import { convertGoogleToAnthropic } from '../format/index.js';
import { EmptyResponseError } from '../errors.js';
import { logger } from '../utils/logger.js';

// finishReasons that mean the upstream refused/blocked the content. These
// must surface as an Anthropic `refusal` stop reason, never as an empty
// successful `end_turn` (convertGoogleToAnthropic does not map them).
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
 * Parse SSE response for thinking models and accumulate all parts
 *
 * @param {Response} response - The HTTP response with SSE body
 * @param {string} originalModel - The original model name
 * @param {Object} [options]
 * @param {AbortSignal} [options.signal] - Aborts reading and cancels the upstream body
 * @returns {Promise<Object>} Anthropic-format response object
 * @throws {Error} On an upstream `{error}` payload (never an empty success)
 * @throws {EmptyResponseError} When the stream ends with no content parts
 *   and no refusal/malformed finish reason
 */
export async function parseThinkingSSEResponse(response, originalModel, options = null) {
    let accumulatedThinkingText = '';
    let accumulatedThinkingSignature = '';
    let accumulatedText = '';
    const finalParts = [];
    let usageMetadata = {};
    let finishReason = 'STOP';
    let blockReason = null;

    const flushThinking = () => {
        if (accumulatedThinkingText || accumulatedThinkingSignature) {
            finalParts.push({
                thought: true,
                text: accumulatedThinkingText,
                thoughtSignature: accumulatedThinkingSignature
            });
            accumulatedThinkingText = '';
            accumulatedThinkingSignature = '';
        }
    };

    const flushText = () => {
        if (accumulatedText) {
            finalParts.push({ text: accumulatedText });
            accumulatedText = '';
        }
    };

    const processData = (data) => {
        // Error payloads can appear at the top level or inside the wrapper.
        // They must throw, not be swallowed as an empty successful response.
        const innerResponse = data?.response || data;
        const errorPayload = data?.error || innerResponse?.error;
        if (errorPayload) {
            throw upstreamError(errorPayload);
        }
        if (!innerResponse || typeof innerResponse !== 'object') return;

        if (innerResponse.usageMetadata) {
            usageMetadata = innerResponse.usageMetadata;
        }

        // Prompt-level block (no candidates at all, e.g. SAFETY on input)
        if (innerResponse.promptFeedback?.blockReason) {
            blockReason = innerResponse.promptFeedback.blockReason;
        }

        const candidates = innerResponse.candidates || [];
        const firstCandidate = candidates[0] || {};
        if (firstCandidate.finishReason) {
            finishReason = firstCandidate.finishReason;
        }

        const parts = firstCandidate.content?.parts || [];
        for (const part of parts) {
            if (!part || typeof part !== 'object') continue;
            if (part.thought === true) {
                flushText();
                accumulatedThinkingText += (part.text || '');
                if (part.thoughtSignature) {
                    accumulatedThinkingSignature = part.thoughtSignature;
                }
            } else if (part.functionCall) {
                flushThinking();
                flushText();
                finalParts.push(part);
            } else if (part.inlineData) {
                // Handle image content
                flushThinking();
                flushText();
                finalParts.push(part);
            } else if (part.text !== undefined) {
                if (!part.text) continue;
                flushThinking();
                accumulatedText += part.text;
            }
        }
    };

    const processLine = (line) => {
        const trimmed = line.replace(/\r$/, '');
        if (!trimmed.startsWith('data:')) return;
        const jsonText = trimmed.slice(5).trim();
        if (!jsonText || jsonText === '[DONE]') return;

        let data;
        try {
            data = JSON.parse(jsonText);
        } catch (e) {
            logger.debug('[CloudCode] SSE parse warning:', e.message, 'Raw:', jsonText.slice(0, 100));
            return;
        }
        // Outside the JSON try/catch: upstream error payloads must propagate.
        processData(data);
    };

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
                processLine(line);
            }
        }

        if (signal?.aborted) {
            throw signal.reason || new Error('Aborted');
        }

        // Flush any bytes the decoder is still holding (split multi-byte
        // characters) and process the final line even when the stream did
        // not end with a newline - it can carry the last tool call.
        buffer += decoder.decode();
        if (buffer) {
            for (const line of buffer.split('\n')) {
                processLine(line);
            }
            buffer = '';
        }
    } finally {
        signal?.removeEventListener?.('abort', onAbort);
        if (!streamDone) {
            // Error/abort path: cancel so the upstream socket is released
            // instead of leaking until the server closes it.
            try { await reader.cancel(); } catch { /* already closed */ }
        }
        try { reader.releaseLock(); } catch { /* lock already released */ }
    }

    flushThinking();
    flushText();

    const isRefusal = REFUSAL_FINISH_REASONS.has(finishReason) ||
        (blockReason && REFUSAL_FINISH_REASONS.has(blockReason));
    const isMalformed = MALFORMED_FINISH_REASONS.has(finishReason);

    if (finalParts.length === 0 && !isRefusal && !isMalformed) {
        throw new EmptyResponseError('No content parts received from API');
    }

    const accumulatedResponse = {
        candidates: [{ content: { parts: finalParts }, finishReason }],
        usageMetadata
    };

    const partTypes = finalParts.map(p => p.thought ? 'thought' : (p.functionCall ? 'functionCall' : (p.inlineData ? 'inlineData' : 'text')));
    logger.debug('[CloudCode] Response received (SSE), part types:', partTypes);
    if (finalParts.some(p => p.thought)) {
        const thinkingPart = finalParts.find(p => p.thought);
        logger.debug('[CloudCode] Thinking signature length:', thinkingPart?.thoughtSignature?.length || 0);
    }

    const result = convertGoogleToAnthropic(accumulatedResponse, originalModel);

    // convertGoogleToAnthropic only maps STOP/MAX_TOKENS/TOOL_USE; apply the
    // refusal/malformed mapping here so SAFETY never becomes empty end_turn.
    // A real tool call still wins over a malformed marker.
    if (isRefusal) {
        result.stop_reason = 'refusal';
    } else if (isMalformed && result.stop_reason !== 'tool_use') {
        result.stop_reason = 'stop_sequence';
    }

    // thoughtsTokenCount is billed output that candidatesTokenCount omits.
    // Set (not +=) so the total is correct whether or not the converter
    // already included thinking tokens.
    const thoughtsTokens = Number(usageMetadata?.thoughtsTokenCount) || 0;
    if (thoughtsTokens > 0 && result.usage) {
        const candidatesTokens = Number(usageMetadata?.candidatesTokenCount) || 0;
        result.usage.output_tokens = candidatesTokens + thoughtsTokens;
    }
    if (result.usage && result.usage.input_tokens < 0) {
        result.usage.input_tokens = 0;
    }

    return result;
}
