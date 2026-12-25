/**
 * Thinking Block Utilities
 * Handles thinking block processing, validation, and filtering
 */

import { MIN_SIGNATURE_LENGTH } from '../constants.js';
import { getCachedSignature, getCachedSignatureFamily } from './signature-cache.js';
import { logger } from '../utils/logger.js';

// ============================================================================
// Gemini Thinking Budget Limits (Issue #289)
// ============================================================================

// Max thinking budget per Gemini model version
// Gemini 2.5 Flash: max 24,576 (API error: "supported values are integers from 1 to 24576")
const GEMINI_THINKING_BUDGET_LIMITS = {
    '2.5': 24576,
};
const GEMINI_DEFAULT_THINKING_BUDGET = 16000;
const GEMINI_DEFAULT_THINKING_BUDGET_LIMIT = 128000;

/**
 * Clamp thinking budget to the maximum supported by a Gemini model.
 * Different Gemini versions have different limits (e.g., 2.5 Flash max is 24,576).
 *
 * @param {string} modelName - The Gemini model name
 * @param {number|undefined} budget - Requested thinking budget from the client
 * @returns {number} Clamped thinking budget
 */
export function clampGeminiThinkingBudget(modelName, budget) {
    const requestedBudget = budget || GEMINI_DEFAULT_THINKING_BUDGET;
    const lower = (modelName || '').toLowerCase();

    // Extract version like "2.5" or "3" from "gemini-2.5-flash-thinking"
    const versionMatch = lower.match(/gemini-(\d+(?:\.\d+)?)/);
    let maxBudget = GEMINI_DEFAULT_THINKING_BUDGET_LIMIT;

    if (versionMatch) {
        const version = versionMatch[1];
        // Check exact version (e.g., "2.5")
        if (GEMINI_THINKING_BUDGET_LIMITS[version]) {
            maxBudget = GEMINI_THINKING_BUDGET_LIMITS[version];
        } else {
            // Check major version (e.g., "2" for "2.5")
            const major = version.split('.')[0];
            if (GEMINI_THINKING_BUDGET_LIMITS[major]) {
                maxBudget = GEMINI_THINKING_BUDGET_LIMITS[major];
            }
        }
    }

    if (requestedBudget > maxBudget) {
        logger.debug(`[ThinkingUtils] Clamping Gemini thinking budget from ${requestedBudget} to ${maxBudget} for ${modelName}`);
        return maxBudget;
    }

    return requestedBudget;
}

// ============================================================================
// Cache Control Cleaning (Issue #189)
// ============================================================================

/**
 * Remove cache_control fields from all content blocks in messages.
 * This is a critical fix for Issue #189 where Claude Code CLI sends cache_control
 * fields that the Cloud Code API rejects with "Extra inputs are not permitted".
 *
 * Inspired by Antigravity-Manager's clean_cache_control_from_messages() approach,
 * this function proactively strips cache_control from ALL block types at the
 * entry point of the conversion pipeline.
 *
 * @param {Array<Object>} messages - Array of messages in Anthropic format
 * @returns {Array<Object>} Messages with cache_control fields removed
 */
export function cleanCacheControl(messages) {
    if (!Array.isArray(messages)) return messages;

    let removedCount = 0;

    const cleaned = messages.map(message => {
        if (!message || typeof message !== 'object') return message;

        // Handle string content (no cache_control possible)
        if (typeof message.content === 'string') return message;

        // Handle array content
        if (!Array.isArray(message.content)) return message;

        const cleanedContent = message.content.map(block => {
            if (!block || typeof block !== 'object') return block;

            // Check if cache_control exists before destructuring
            if (block.cache_control === undefined) return block;

            // Create a shallow copy without cache_control
            const { cache_control, ...cleanBlock } = block;
            removedCount++;

            return cleanBlock;
        });

        return {
            ...message,
            content: cleanedContent
        };
    });

    if (removedCount > 0) {
        logger.debug(`[ThinkingUtils] Removed cache_control from ${removedCount} block(s)`);
    }

    return cleaned;
}

/**
 * Check if a part is a thinking block
 * @param {Object} part - Content part to check
 * @returns {boolean} True if the part is a thinking block
 */
function isThinkingPart(part) {
    if (!part || typeof part !== 'object') return false;
    return part.type === 'thinking' ||
        part.type === 'redacted_thinking' ||
        part.thinking !== undefined ||
        part.thought === true;
}

function isRedactedThinking(part) {
    return !!part && typeof part === 'object'
        && part.type === 'redacted_thinking' && part.data !== undefined;
}

/**
 * Check if a thinking part has a valid signature (>= MIN_SIGNATURE_LENGTH chars)
 */
function hasValidSignature(part) {
    if (!part || typeof part !== 'object') return false;
    // Redacted thinking carries its encrypted payload in `data`; it is a
    // complete, valid block and must never be treated as "unsigned".
    if (isRedactedThinking(part)) return true;
    const signature = part.thought === true ? part.thoughtSignature : part.signature;
    return typeof signature === 'string' && signature.length >= MIN_SIGNATURE_LENGTH;
}

/**
 * Check if conversation history contains Gemini-style messages.
 * Gemini puts thoughtSignature on tool_use blocks, Claude puts signature on thinking blocks.
 * @param {Array<Object>} messages - Array of messages
 * @returns {boolean} True if any tool_use has thoughtSignature (Gemini pattern)
 */
export function hasGeminiHistory(messages) {
    if (!Array.isArray(messages)) return false;
    return messages.some(msg =>
        msg && Array.isArray(msg.content) &&
        msg.content.some(block =>
            block && block.type === 'tool_use' && block.thoughtSignature !== undefined
        )
    );
}

/**
 * Check if conversation has unsigned thinking blocks that will be dropped.
 * These cause "Expected thinking but found text" errors.
 * @param {Array<Object>} messages - Array of messages
 * @returns {boolean} True if any assistant message has unsigned thinking blocks
 */
export function hasUnsignedThinkingBlocks(messages) {
    if (!Array.isArray(messages)) return false;
    return messages.some(msg => {
        if (!msg || (msg.role !== 'assistant' && msg.role !== 'model')) return false;
        if (!Array.isArray(msg.content)) return false;
        return msg.content.some(block =>
            isThinkingPart(block) && !hasValidSignature(block)
        );
    });
}

/**
 * Sanitize a thinking part by keeping only allowed fields
 */
function sanitizeThinkingPart(part) {
    if (part.type === 'redacted_thinking') {
        return sanitizeAnthropicThinkingBlock(part);
    }

    // Gemini-style thought blocks: { thought: true, text, thoughtSignature }
    if (part.thought === true) {
        const sanitized = { thought: true };
        if (part.text !== undefined) sanitized.text = part.text;
        if (part.thoughtSignature !== undefined) sanitized.thoughtSignature = part.thoughtSignature;
        return sanitized;
    }

    // Anthropic-style thinking blocks: { type: "thinking", thinking, signature }
    if (part.type === 'thinking' || part.thinking !== undefined) {
        const sanitized = { type: 'thinking' };
        if (part.thinking !== undefined) sanitized.thinking = part.thinking;
        if (part.signature !== undefined) sanitized.signature = part.signature;
        return sanitized;
    }

    return part;
}

/**
 * Sanitize a thinking block by removing extra fields like cache_control.
 * Only keeps: type, thinking, signature (for thinking) or type, data (for redacted_thinking)
 */
function sanitizeAnthropicThinkingBlock(block) {
    if (!block) return block;

    if (block.type === 'thinking') {
        const sanitized = { type: 'thinking' };
        if (block.thinking !== undefined) sanitized.thinking = block.thinking;
        if (block.signature !== undefined) sanitized.signature = block.signature;
        return sanitized;
    }

    if (block.type === 'redacted_thinking') {
        const sanitized = { type: 'redacted_thinking' };
        if (block.data !== undefined) sanitized.data = block.data;
        return sanitized;
    }

    return block;
}

/**
 * Sanitize a text block by removing extra fields like cache_control.
 * Only keeps: type, text
 * @param {Object} block - Text block to sanitize
 * @returns {Object} Sanitized text block
 */
function sanitizeTextBlock(block) {
    if (!block || block.type !== 'text') return block;

    const sanitized = { type: 'text' };
    if (block.text !== undefined) sanitized.text = block.text;
    return sanitized;
}

/**
 * Sanitize a tool_use block by removing extra fields like cache_control.
 * Only keeps: type, id, name, input, thoughtSignature (for Gemini)
 * @param {Object} block - Tool_use block to sanitize
 * @returns {Object} Sanitized tool_use block
 */
function sanitizeToolUseBlock(block) {
    if (!block || block.type !== 'tool_use') return block;

    const sanitized = { type: 'tool_use' };
    if (block.id !== undefined) sanitized.id = block.id;
    if (block.name !== undefined) sanitized.name = block.name;
    if (block.input !== undefined) sanitized.input = block.input;
    // Preserve thoughtSignature for Gemini models
    if (block.thoughtSignature !== undefined) sanitized.thoughtSignature = block.thoughtSignature;
    return sanitized;
}

/**
 * Filter content array, keeping only thinking blocks with valid signatures.
 */
function filterContentArray(contentArray) {
    const filtered = [];

    for (const item of contentArray) {
        if (!item || typeof item !== 'object') {
            filtered.push(item);
            continue;
        }

        if (!isThinkingPart(item)) {
            filtered.push(item);
            continue;
        }

        // Keep items with valid signatures
        if (hasValidSignature(item)) {
            filtered.push(sanitizeThinkingPart(item));
            continue;
        }

        // Drop unsigned thinking blocks
        logger.debug('[ThinkingUtils] Dropping unsigned thinking block');
    }

    return filtered;
}

/**
 * Filter unsigned thinking blocks from contents (Gemini format)
 *
 * @param {Array<{role: string, parts: Array}>} contents - Array of content objects in Gemini format
 * @returns {Array<{role: string, parts: Array}>} Filtered contents with unsigned thinking blocks removed
 */
export function filterUnsignedThinkingBlocks(contents) {
    return contents.map(content => {
        if (!content || typeof content !== 'object') return content;

        if (Array.isArray(content.parts)) {
            return { ...content, parts: filterContentArray(content.parts) };
        }

        return content;
    });
}

/**
 * Remove trailing unsigned thinking blocks from assistant messages.
 * Claude/Gemini APIs require that assistant messages don't end with unsigned thinking blocks.
 *
 * @param {Array<Object>} content - Array of content blocks
 * @returns {Array<Object>} Content array with trailing unsigned thinking blocks removed
 */
export function removeTrailingThinkingBlocks(content) {
    if (!Array.isArray(content)) return content;
    if (content.length === 0) return content;

    // Work backwards from the end, removing thinking blocks
    let endIndex = content.length;
    for (let i = content.length - 1; i >= 0; i--) {
        const block = content[i];
        if (!block || typeof block !== 'object') break;

        // Check if it's a thinking block (any format)
        const isThinking = isThinkingPart(block);

        if (isThinking) {
            // Check if it has a valid signature
            if (!hasValidSignature(block)) {
                endIndex = i;
            } else {
                break; // Stop at signed thinking block
            }
        } else {
            break; // Stop at first non-thinking block
        }
    }

    if (endIndex < content.length) {
        logger.debug('[ThinkingUtils] Removed', content.length - endIndex, 'trailing unsigned thinking blocks');
        return content.slice(0, endIndex);
    }

    return content;
}

/**
 * Filter thinking blocks: keep only those with valid signatures.
 * Blocks without signatures are dropped (API requires signatures).
 * Also sanitizes blocks to remove extra fields like cache_control.
 *
 * @param {Array<Object>} content - Array of content blocks
 * @returns {Array<Object>} Filtered content with only valid signed thinking blocks
 */
export function restoreThinkingSignatures(content) {
    if (!Array.isArray(content)) return content;

    const originalLength = content.length;
    const filtered = [];

    for (const block of content) {
        if (!block || block.type !== 'thinking') {
            filtered.push(block);
            continue;
        }

        // Keep blocks with valid signatures (>= MIN_SIGNATURE_LENGTH chars), sanitized
        if (block.signature && block.signature.length >= MIN_SIGNATURE_LENGTH) {
            filtered.push(sanitizeAnthropicThinkingBlock(block));
        }
        // Unsigned thinking blocks are dropped
    }

    if (filtered.length < originalLength) {
        logger.debug(`[ThinkingUtils] Dropped ${originalLength - filtered.length} unsigned thinking block(s)`);
    }

    return filtered;
}

/**
 * Sanitize assistant content blocks WITHOUT reordering them.
 *
 * Interleaved thinking order is meaningful (thinking -> tool_use ->
 * thinking -> text ...); partitioning into thinking/text/tool_use
 * buckets rewrote that history. Blocks keep their original relative
 * order; only extra fields (cache_control etc.) are stripped and
 * truly empty text blocks dropped. Whitespace-only text is preserved
 * verbatim instead of vanishing into a '.' placeholder downstream.
 * (Name kept for backward compatibility with existing callers.)
 *
 * @param {Array<Object>} content - Array of content blocks
 * @returns {Array<Object>} Sanitized content array, original order
 */
export function reorderAssistantContent(content) {
    if (!Array.isArray(content)) return content;

    const result = [];
    for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'thinking' || block.type === 'redacted_thinking') {
            result.push(sanitizeAnthropicThinkingBlock(block));
        } else if (block.type === 'tool_use') {
            result.push(sanitizeToolUseBlock(block));
        } else if (block.type === 'text') {
            if (typeof block.text === 'string' && block.text.length > 0) {
                result.push(sanitizeTextBlock(block));
            }
        } else {
            result.push(block);
        }
    }
    return result;
}

// ============================================================================
// Thinking Recovery Functions
// ============================================================================

/**
 * Check if a message has any VALID (signed) thinking blocks.
 * Only counts thinking blocks that have valid signatures, not unsigned ones
 * that will be dropped later.
 *
 * @param {Object} message - Message to check
 * @returns {boolean} True if message has valid signed thinking blocks
 */
function messageHasValidThinking(message) {
    const content = message?.content || message?.parts || [];
    if (!Array.isArray(content)) return false;
    return content.some(block => {
        if (block && (block.type === 'tool_use' || block.functionCall)) {
            if (block.thoughtSignature && block.thoughtSignature.length >= MIN_SIGNATURE_LENGTH) return true;
            if (block.id && getCachedSignature(block.id)) return true;
            return false;
        }
        if (!isThinkingPart(block)) return false;
        if (isRedactedThinking(block)) return true;
        // Check for valid signature (Anthropic style)
        if (block.signature && block.signature.length >= MIN_SIGNATURE_LENGTH) return true;
        // Check for thoughtSignature (Gemini style on functionCall)
        if (block.thoughtSignature && block.thoughtSignature.length >= MIN_SIGNATURE_LENGTH) return true;
        return false;
    });
}

/**
 * Check if a message has tool_result blocks
 * @param {Object} message - Message to check
 * @returns {boolean} True if message has tool_result blocks
 */
function messageHasToolResult(message) {
    const content = message?.content || message?.parts || [];
    if (!Array.isArray(content)) return false;
    return content.some(block =>
        block && (block.type === 'tool_result' || block.functionResponse)
    );
}

/**
 * Check if message is a plain user text message (not tool_result)
 * @param {Object} message - Message to check
 * @returns {boolean} True if message is plain user text
 */
function isPlainUserMessage(message) {
    if (!message || message.role !== 'user') return false;
    const content = message.content ?? message.parts ?? [];
    if (!Array.isArray(content)) return typeof content === 'string';
    if (content.length === 0) return false;
    // Plain = carries an actual user instruction, not only tool results.
    // A message mixing tool_result + text still carries an instruction.
    return content.some(block =>
        block && block.type !== 'tool_result' && !block.functionResponse
    );
}

/**
 * Analyze conversation state to detect if we're in a corrupted state.
 * 1. Tool loop: assistant tool_use answered by tool_results
 * 2. Interrupted/orphaned tool: some tool_use has no matching
 *    tool_result but the conversation moved on (plain user message,
 *    or other tool_results arrived) — upstream rejects orphaned
 *    tool_use blocks, so they must be closed with an error result.
 */
function analyzeConversationState(messages) {
    const empty = {
        inToolLoop: false, interruptedTool: false, orphanedToolUse: false,
        turnHasThinking: false, toolResultCount: 0,
        unansweredToolUses: [], hasPlainUserMessageAfter: false, lastAssistantIdx: -1
    };
    if (!Array.isArray(messages) || messages.length === 0) return empty;

    let lastAssistantIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i] && (messages[i].role === 'assistant' || messages[i].role === 'model')) {
            lastAssistantIdx = i;
            break;
        }
    }
    if (lastAssistantIdx === -1) return empty;

    const lastAssistant = messages[lastAssistantIdx];
    const assistantContent = Array.isArray(lastAssistant.content) ? lastAssistant.content : [];
    const toolUses = assistantContent
        .filter(block => block && (block.type === 'tool_use' || block.functionCall))
        .map(block => ({
            id: block.id || block.functionCall?.id || null,
            name: block.name || block.functionCall?.name || null
        }));

    const answeredIds = new Set();
    let toolResultCount = 0;
    let hasPlainUserMessageAfter = false;
    for (let i = lastAssistantIdx + 1; i < messages.length; i++) {
        const msg = messages[i];
        if (!msg || typeof msg !== 'object') continue;
        if (messageHasToolResult(msg)) toolResultCount++;
        if (isPlainUserMessage(msg)) hasPlainUserMessageAfter = true;
        const content = Array.isArray(msg.content) ? msg.content : [];
        for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            const answeredId = block.tool_use_id || block.functionResponse?.id;
            if (answeredId) answeredIds.add(answeredId);
        }
    }

    const unansweredToolUses = toolUses.filter(tu => !tu.id || !answeredIds.has(tu.id));
    const answeredCount = toolUses.length - unansweredToolUses.length;
    const inToolLoop = toolUses.length > 0 && toolResultCount > 0;
    const interruptedTool = unansweredToolUses.length > 0 && hasPlainUserMessageAfter;
    const orphanedToolUse = unansweredToolUses.length > 0
        && (hasPlainUserMessageAfter || answeredCount > 0);

    return {
        inToolLoop,
        interruptedTool,
        orphanedToolUse,
        turnHasThinking: messageHasValidThinking(lastAssistant),
        toolResultCount,
        unansweredToolUses,
        hasPlainUserMessageAfter,
        lastAssistantIdx
    };
}

/**
 * True when the last assistant turn has tool_use blocks with no matching
 * tool_result while the conversation moved on. Such orphans are invalid
 * upstream regardless of thinking state.
 */
export function hasOrphanedToolUse(messages) {
    return analyzeConversationState(messages).orphanedToolUse;
}

/**
 * Check if conversation needs thinking recovery.
 * Recovery is needed when orphaned tool_use blocks must be closed, or
 * when in a tool loop / interrupted tool without valid thinking.
 */
export function needsThinkingRecovery(messages) {
    const state = analyzeConversationState(messages);
    if (state.orphanedToolUse) return true;
    if (!state.inToolLoop && !state.interruptedTool) return false;
    return !state.turnHasThinking;
}

/**
 * Strip invalid or incompatible thinking blocks from messages.
 * Used before injecting synthetic messages for recovery.
 * Keeps valid thinking blocks to preserve context from previous turns.
 *
 * @param {Array<Object>} messages - Array of messages
 * @param {string} targetFamily - Target model family ('claude' or 'gemini')
 * @returns {Array<Object>} Messages with invalid thinking blocks removed
 */
function stripInvalidThinkingBlocks(messages, targetFamily = null) {
    let strippedCount = 0;

    const result = messages.map(msg => {
        if (!msg || typeof msg !== 'object') return msg;
        const content = msg.content || msg.parts;
        if (!Array.isArray(content)) return msg;

        const filtered = content.filter(block => {
            // Keep non-thinking blocks
            if (!isThinkingPart(block)) return true;

            // Check generic validity (has signature of sufficient length)
            if (!hasValidSignature(block)) {
                strippedCount++;
                return false;
            }

            // Redacted thinking is preserved verbatim for every target.
            if (isRedactedThinking(block)) return true;

            // Check family compatibility only for Gemini targets
            // Claude can validate its own signatures, so we don't drop for Claude
            if (targetFamily === 'gemini') {
                const signature = block.thought === true ? block.thoughtSignature : block.signature;
                const signatureFamily = getCachedSignatureFamily(signature);

                // For Gemini: drop unknown or mismatched signatures
                if (!signatureFamily || signatureFamily !== targetFamily) {
                    strippedCount++;
                    return false;
                }
            }

            return true;
        });

        // Use '.' instead of '' because claude models reject empty text parts
        if (msg.content) {
            return { ...msg, content: filtered.length > 0 ? filtered : [{ type: 'text', text: '.' }] };
        } else if (msg.parts) {
            return { ...msg, parts: filtered.length > 0 ? filtered : [{ text: '.' }] };
        }
        return msg;
    });

    if (strippedCount > 0) {
        logger.debug(`[ThinkingUtils] Stripped ${strippedCount} invalid/incompatible thinking block(s)`);
    }

    return result;
}

/**
 * Close tool loop / interrupted tools so upstream accepts the history.
 *
 * - Unanswered tool_use blocks are closed with synthetic error
 *   tool_results (never left orphaned). Tool_use blocks without an id
 *   cannot be answered and are removed.
 * - When the user already gave a real instruction after the tool
 *   results, NO synthetic "[Continue]" is appended after it — that
 *   would override the user's instruction. The synthetic
 *   assistant+"[Continue]" pair is only used when the conversation
 *   ends on tool results and thinking recovery requires a fresh turn.
 *
 * @param {Array<Object>} messages - Array of messages
 * @param {string} targetFamily - Target model family ('claude' or 'gemini')
 * @returns {Array<Object>} Modified messages
 */
export function closeToolLoopForThinking(messages, targetFamily = null) {
    if (!Array.isArray(messages)) return messages;
    const state = analyzeConversationState(messages);
    if (!state.inToolLoop && !state.interruptedTool && !state.orphanedToolUse) {
        return messages;
    }

    let modified = stripInvalidThinkingBlocks(messages, targetFamily);

    // Remove id-less tool_use blocks from the last assistant message:
    // no tool_result can ever reference them.
    const idlessCount = state.unansweredToolUses.filter(tu => !tu.id).length;
    if (idlessCount > 0) {
        const idx = state.lastAssistantIdx;
        const msg = modified[idx];
        if (msg && Array.isArray(msg.content)) {
            const kept = msg.content.filter(block =>
                !(block && block.type === 'tool_use' && !block.id));
            modified[idx] = {
                ...msg,
                content: kept.length > 0 ? kept : [{ type: 'text', text: '[Tool call was interrupted.]' }]
            };
        }
    }

    // Close every unanswered tool_use that has an id with an error result,
    // inserted before the first plain user message that follows (so the
    // user's real instruction stays last), or at the end otherwise.
    const answerable = state.unansweredToolUses.filter(tu => tu.id);
    if (answerable.length > 0) {
        let insertIdx = modified.length;
        for (let i = state.lastAssistantIdx + 1; i < modified.length; i++) {
            if (isPlainUserMessage(modified[i])) { insertIdx = i; break; }
        }
        modified.splice(insertIdx, 0, {
            role: 'user',
            content: answerable.map(tu => ({
                type: 'tool_result',
                tool_use_id: tu.id,
                content: 'Tool call was interrupted before a result was returned.',
                is_error: true
            }))
        });
        if (state.hasPlainUserMessageAfter) {
            // Keep role alternation before the user's real instruction.
            modified.splice(insertIdx + 1, 0, {
                role: 'assistant',
                content: [{ type: 'text', text: '[Tool call was interrupted.]' }]
            });
        }
        logger.debug('[ThinkingUtils] Closed orphaned tool_use block(s) with error tool_result');
        if (state.hasPlainUserMessageAfter || state.turnHasThinking) {
            // User instruction (or valid thinking) drives the next turn;
            // do not append a synthetic "[Continue]" after it.
            return modified;
        }
    } else if (state.hasPlainUserMessageAfter) {
        return modified;
    }

    if (state.inToolLoop && !state.turnHasThinking) {
        // Conversation ends on tool results with corrupted thinking:
        // close the turn and start fresh. There is no real user
        // instruction after this point to override.
        const syntheticText = state.toolResultCount === 1
            ? '[Tool execution completed.]'
            : `[${state.toolResultCount} tool executions completed.]`;
        modified.push({
            role: 'assistant',
            content: [{ type: 'text', text: syntheticText }]
        });
        modified.push({
            role: 'user',
            content: [{ type: 'text', text: '[Continue]' }]
        });
        logger.debug('[ThinkingUtils] Applied thinking recovery for tool loop');
    }

    return modified;
}
