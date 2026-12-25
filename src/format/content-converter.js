/**
 * Content Converter
 * Converts Anthropic message content to Google Generative AI parts format
 */

import { MIN_SIGNATURE_LENGTH, GEMINI_SKIP_SIGNATURE } from '../constants.js';
import { getCachedSignature, getCachedSignatureFamily } from './signature-cache.js';
import { sanitizeToolName } from './tool-name.js';
import { logger } from '../utils/logger.js';

/**
 * Convert Anthropic role to Google role
 * @param {string} role - Anthropic role ('user', 'assistant')
 * @returns {string} Google role ('user', 'model')
 */
export function convertRole(role) {
    if (role === 'assistant' || role === 'model') return 'model';
    return 'user'; // Default to user
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalize a tool_result payload into the Struct Google expects as
 * functionResponse.response. Errors are marked with an `error` field
 * (the convention Vertex/Gemini use for failed function calls) instead
 * of being forwarded as a successful `result`.
 */
function normalizeToolResultContent(block) {
    const isError = block.is_error === true;
    const key = isError ? 'error' : 'result';
    const content = block.content;
    const imageParts = [];

    if (typeof content === 'string') {
        return { response: { [key]: content }, imageParts };
    }

    if (Array.isArray(content)) {
        const texts = [];
        for (const item of content) {
            if (!isPlainObject(item)) continue;
            if (item.type === 'image' && item.source?.type === 'base64') {
                imageParts.push({
                    inlineData: {
                        mimeType: item.source.media_type,
                        data: item.source.data
                    }
                });
            } else if (item.type === 'text' && typeof item.text === 'string') {
                texts.push(item.text);
            }
        }
        const text = texts.join('\n');
        return {
            response: { [key]: text || (imageParts.length > 0 ? 'Image attached' : '') },
            imageParts
        };
    }

    if (isPlainObject(content)) {
        // Structured result: keep as-is on success; on error, wrap so the
        // failure is explicit even if the payload has no error field.
        return { response: isError ? { error: content } : content, imageParts };
    }

    if (content === null || content === undefined) {
        return { response: { [key]: '' }, imageParts };
    }

    return { response: { [key]: String(content) }, imageParts };
}

/**
 * Convert Anthropic message content to Google Generative AI parts
 * @param {string|Array} content - Anthropic message content
 * @param {boolean} isClaudeModel - Whether the model is a Claude model
 * @param {boolean} isGeminiModel - Whether the model is a Gemini model
 * @param {Object} [options]
 * @param {Map<string,string>} [options.toolNameById] - tool_use_id ->
 *   sanitized tool name, built from conversation history. Gemini
 *   requires functionResponse.name to match the functionCall.name;
 *   Anthropic tool_result only carries the id, so the real name has
 *   to be recovered from the matching tool_use block.
 * @param {string} [options.scope] - session/account scope for the
 *   signature cache
 * @returns {Array} Google Generative AI parts array
 */
export function convertContentToParts(content, isClaudeModel = false, isGeminiModel = false, options = {}) {
    if (typeof content === 'string') {
        // Keep whitespace-only text as-is; only a truly empty string
        // produces no part (upstream rejects empty text parts).
        return content.length > 0 ? [{ text: content }] : [];
    }

    if (!Array.isArray(content)) {
        if (content === null || content === undefined) return [];
        return [{ text: String(content) }];
    }

    const toolNameById = options?.toolNameById instanceof Map ? options.toolNameById : null;
    const scope = options?.scope;

    const parts = [];
    const deferredInlineData = []; // Collect inlineData to add at the end (Issue #91)

    for (const block of content) {
        if (!isPlainObject(block)) continue;

        if (block.type === 'text') {
            // Drop only truly empty text; whitespace-only text is real
            // content and must not silently become a '.' placeholder.
            if (typeof block.text === 'string' && block.text.length > 0) {
                parts.push({ text: block.text });
            }
        } else if (block.type === 'image' || block.type === 'document') {
            const fallbackMime = block.type === 'image' ? 'image/jpeg' : 'application/pdf';
            if (block.source?.type === 'base64') {
                parts.push({
                    inlineData: {
                        mimeType: block.source.media_type,
                        data: block.source.data
                    }
                });
            } else if (block.source?.type === 'url') {
                parts.push({
                    fileData: {
                        mimeType: block.source.media_type || fallbackMime,
                        fileUri: block.source.url
                    }
                });
            }
        } else if (block.type === 'tool_use') {
            // Same sanitization as tool declarations / responses so the
            // names match exactly in both directions.
            const functionCall = {
                name: sanitizeToolName(block.name),
                args: isPlainObject(block.input) ? block.input : {}
            };

            if (isClaudeModel && block.id) {
                functionCall.id = block.id;
            }

            const part = { functionCall };

            // For Gemini models, include thoughtSignature at the part level
            // This is required by Gemini 3+ for tool calls to work correctly
            if (isGeminiModel) {
                let signature = block.thoughtSignature;

                if (!signature && block.id) {
                    signature = getCachedSignature(block.id, scope);
                    if (signature) {
                        logger.debug(`[ContentConverter] Restored signature from cache for: ${block.id}`);
                    }
                }

                part.thoughtSignature = signature || GEMINI_SKIP_SIGNATURE;
            }

            parts.push(part);
        } else if (block.type === 'tool_result') {
            const { response, imageParts } = normalizeToolResultContent(block);

            // functionResponse.name must be the tool's name (matching the
            // functionCall), not the tool_use_id. Recover it from history
            // when available; fall back to a name on the block itself, and
            // only then to the id (no better information exists then —
            // Claude still matches on the separate `id` field below).
            const knownName = (block.tool_use_id && toolNameById?.get(block.tool_use_id))
                || (block.name ? sanitizeToolName(block.name) : null);

            const functionResponse = {
                name: knownName || block.tool_use_id || 'unknown',
                response
            };

            // For Claude models, the id field must match the tool_use_id
            if (isClaudeModel && block.tool_use_id) {
                functionResponse.id = block.tool_use_id;
            }

            parts.push({ functionResponse });

            // Defer images from the tool result to end of parts array (Issue #91)
            // This ensures all functionResponse parts are consecutive
            deferredInlineData.push(...imageParts);
        } else if (block.type === 'redacted_thinking') {
            // Never drop redacted thinking: preserve the block verbatim
            // (Anthropic shape, which Claude-via-Cloud-Code accepts) so
            // the encrypted reasoning round-trips instead of vanishing.
            if (block.data !== undefined) {
                parts.push({ type: 'redacted_thinking', data: block.data });
            }
        } else if (block.type === 'thinking') {
            // Handle thinking blocks with signature compatibility check
            if (typeof block.signature === 'string' && block.signature.length >= MIN_SIGNATURE_LENGTH) {
                const signatureFamily = getCachedSignatureFamily(block.signature, scope);
                const targetFamily = isClaudeModel ? 'claude' : isGeminiModel ? 'gemini' : null;

                // For Claude: drop unknown or non-Claude signatures.
                // This prevents resumed sessions from forwarding stale signatures that
                // fail upstream validation with "Invalid `signature` in `thinking` block".
                if (isClaudeModel && (!signatureFamily || signatureFamily !== 'claude')) {
                    logger.debug('[ContentConverter] Dropping untrusted thinking signature for Claude model');
                    continue;
                }

                // Drop blocks with incompatible signatures for Gemini (cross-model switch)
                if (isGeminiModel && signatureFamily && targetFamily && signatureFamily !== targetFamily) {
                    logger.debug(`[ContentConverter] Dropping incompatible ${signatureFamily} thinking for ${targetFamily} model`);
                    continue;
                }

                // Drop blocks with unknown signature origin for Gemini (cold cache - safe default)
                if (isGeminiModel && !signatureFamily && targetFamily) {
                    logger.debug(`[ContentConverter] Dropping thinking with unknown signature origin`);
                    continue;
                }

                // Compatible - convert to Gemini format with signature
                parts.push({
                    text: typeof block.thinking === 'string' ? block.thinking : '',
                    thought: true,
                    thoughtSignature: block.signature
                });
            }
            // Unsigned thinking blocks are dropped (existing behavior)
        }
    }

    // Add deferred inlineData at the end (Issue #91)
    // This ensures functionResponse parts are consecutive, which Claude's API requires
    parts.push(...deferredInlineData);

    return parts;
}
