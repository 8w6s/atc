/**
 * Request Converter
 * Converts Anthropic Messages API requests to Google Generative AI format
 */

import {
    GEMINI_MAX_OUTPUT_TOKENS,
    getModelFamily,
    isThinkingModel
} from '../constants.js';
import { convertContentToParts, convertRole } from './content-converter.js';
import { sanitizeSchema, cleanSchema } from './schema-sanitizer.js';
import { sanitizeToolName } from './tool-name.js';
import {
    restoreThinkingSignatures,
    removeTrailingThinkingBlocks,
    reorderAssistantContent,
    filterUnsignedThinkingBlocks,
    hasGeminiHistory,
    hasUnsignedThinkingBlocks,
    hasOrphanedToolUse,
    needsThinkingRecovery,
    closeToolLoopForThinking,
    cleanCacheControl,
    clampGeminiThinkingBudget
} from './thinking-utils.js';
import { logger } from '../utils/logger.js';

// Claude Code injects a billing pseudo-header as a system prompt block, e.g.
// "x-anthropic-billing-header: cc_version=2.1.274.834; cc_entrypoint=sdk-cli;".
// Cloud Code API answers any request containing it with a 429 RESOURCE_EXHAUSTED
// even when quota remains (Issue #375).
const BILLING_HEADER_LINE = /^x-anthropic-billing-header:[^\n]*\n?/gim;

function stripBillingHeader(text) {
    if (typeof text !== 'string' || !/x-anthropic-billing-header:/i.test(text)) return text;
    return text.replace(BILLING_HEADER_LINE, '').trim();
}

function validationError(message) {
    const err = new Error(message);
    err.status = 400;
    err.statusCode = 400;
    err.code = 'VALIDATION_ERROR';
    return err;
}

/**
 * Map Anthropic tool_choice to Google toolConfig.
 *
 * - {type:'tool', name} -> mode ANY + allowedFunctionNames [name]
 *   (Google only honours allowedFunctionNames in ANY mode)
 * - {type:'any'}        -> mode ANY (must call some tool)
 * - {type:'none'}       -> mode NONE (must not call tools)
 * - {type:'auto'} / absent -> Claude keeps VALIDATED (strict parameter
 *   validation, matches opencode-antigravity-auth); Gemini omits the
 *   config, which defaults to AUTO upstream.
 */
function buildToolConfig(toolChoice, isClaudeModel) {
    let type = null;
    let name = null;
    if (typeof toolChoice === 'string') {
        type = toolChoice;
    } else if (toolChoice && typeof toolChoice === 'object') {
        type = toolChoice.type;
        name = toolChoice.name;
    }

    switch (type) {
        case 'none':
            return { functionCallingConfig: { mode: 'NONE' } };
        case 'any':
        case 'required':
            return { functionCallingConfig: { mode: 'ANY' } };
        case 'tool': {
            const config = { mode: 'ANY' };
            if (name) config.allowedFunctionNames = [sanitizeToolName(name)];
            return { functionCallingConfig: config };
        }
        case 'auto':
        default:
            return isClaudeModel
                ? { functionCallingConfig: { mode: 'VALIDATED' } }
                : null;
    }
}

/**
 * Convert Anthropic Messages API request to the format expected by Cloud Code
 *
 * Semantics honoured here:
 * - `max_tokens` is a hard ceiling: maxOutputTokens never exceeds it,
 *   and any thinking budget is clamped to fit inside it (with output
 *   headroom reserved) instead of inflating the ceiling.
 * - `thinking: {type:'disabled'}` really disables thinking
 *   (includeThoughts false, budget 0).
 * - `tool_choice` is mapped to toolConfig (see buildToolConfig).
 *
 * @param {Object} anthropicRequest - Anthropic format request
 * @param {Object} [options]
 * @param {string} [options.scope] - session/account scope for signature cache
 * @returns {Object} Request body for Cloud Code API
 */
export function convertAnthropicToGoogle(anthropicRequest, options = {}) {
    if (!anthropicRequest || typeof anthropicRequest !== 'object' || Array.isArray(anthropicRequest)) {
        throw validationError('Request body must be an object');
    }
    if (anthropicRequest.messages !== undefined && !Array.isArray(anthropicRequest.messages)) {
        throw validationError('messages must be an array');
    }
    if (anthropicRequest.tools !== undefined && anthropicRequest.tools !== null
        && !Array.isArray(anthropicRequest.tools)) {
        throw validationError('tools must be an array');
    }

    const { system, max_tokens, temperature, top_p, top_k, stop_sequences, tools, tool_choice, thinking } = anthropicRequest;

    // max_tokens ceiling validation (server validates too; never crash
    // with an opaque TypeError or forward a nonsense ceiling upstream).
    let maxTokensCeiling = null;
    if (max_tokens !== undefined && max_tokens !== null) {
        if (typeof max_tokens !== 'number' || !Number.isFinite(max_tokens) || max_tokens <= 0) {
            throw validationError('max_tokens must be a positive number');
        }
        maxTokensCeiling = Math.floor(max_tokens);
    }

    const thinkingDisabled = thinking?.type === 'disabled';
    const thinkingRequested = thinking?.type === 'enabled'
        || thinking?.type === 'adaptive'
        || (typeof thinking?.budget_tokens === 'number' && thinking.budget_tokens > 0);

    // [CRITICAL FIX] Pre-clean all cache_control fields from messages (Issue #189)
    const messages = cleanCacheControl(anthropicRequest.messages || []);
    messages.forEach((msg, idx) => {
        if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
            throw validationError(`messages[${idx}] must be an object`);
        }
    });

    const modelName = typeof anthropicRequest.model === 'string' ? anthropicRequest.model : '';
    const modelFamily = getModelFamily(modelName);
    const isClaudeModel = modelFamily === 'claude';
    const isGeminiModel = modelFamily === 'gemini';
    const isThinking = isThinkingModel(modelName);

    const googleRequest = {
        contents: [],
        generationConfig: {}
    };

    // Handle system instruction
    if (system) {
        let systemParts = [];
        if (typeof system === 'string') {
            systemParts = [{ text: stripBillingHeader(system) }];
        } else if (Array.isArray(system)) {
            systemParts = system
                .filter(block => block && typeof block === 'object'
                    && block.type === 'text' && typeof block.text === 'string')
                .map(block => ({ text: stripBillingHeader(block.text) }));
        }
        systemParts = systemParts.filter(part => part.text);
        if (systemParts.length > 0) {
            googleRequest.systemInstruction = { parts: systemParts };
        }
    }

    const validTools = Array.isArray(tools)
        ? tools.filter(tool => tool && typeof tool === 'object')
        : [];

    // Interleaved thinking hint — only when thinking is actually on.
    if (isClaudeModel && isThinking && !thinkingDisabled && validTools.length > 0) {
        const hint = 'Interleaved thinking is enabled. You may think between tool calls and after receiving tool results before deciding the next action or final answer.';
        if (!googleRequest.systemInstruction) {
            googleRequest.systemInstruction = { parts: [{ text: hint }] };
        } else {
            const parts = googleRequest.systemInstruction.parts;
            const lastPart = parts[parts.length - 1];
            if (lastPart && lastPart.text) {
                lastPart.text = `${lastPart.text}\n\n${hint}`;
            } else {
                parts.push({ text: hint });
            }
        }
    }

    // Thinking recovery / orphaned tool_use closing. Orphans are invalid
    // for every model family, thinking or not.
    let processedMessages = messages;
    const orphaned = hasOrphanedToolUse(messages);
    if (orphaned || (isGeminiModel && isThinking && needsThinkingRecovery(messages))) {
        logger.debug('[RequestConverter] Applying thinking recovery for Gemini');
        processedMessages = closeToolLoopForThinking(messages, isClaudeModel ? 'claude' : isGeminiModel ? 'gemini' : null);
    } else if (isClaudeModel && isThinking
        && (hasGeminiHistory(messages) || hasUnsignedThinkingBlocks(messages))
        && needsThinkingRecovery(messages)) {
        logger.debug('[RequestConverter] Applying thinking recovery for Claude');
        processedMessages = closeToolLoopForThinking(messages, 'claude');
    }

    // tool_use_id -> sanitized tool name, so tool_result can emit a
    // functionResponse.name matching the functionCall (Gemini requires
    // the name, Anthropic tool_result only carries the id).
    const toolNameById = new Map();
    for (const msg of processedMessages) {
        if (!Array.isArray(msg.content)) continue;
        for (const block of msg.content) {
            if (block && block.type === 'tool_use' && block.id) {
                toolNameById.set(block.id, sanitizeToolName(block.name));
            }
        }
    }

    for (const msg of processedMessages) {
        let msgContent = msg.content;

        if ((msg.role === 'assistant' || msg.role === 'model') && Array.isArray(msgContent)) {
            msgContent = restoreThinkingSignatures(msgContent);
            msgContent = removeTrailingThinkingBlocks(msgContent);
            // Sanitize blocks in place; interleaved order is preserved.
            msgContent = reorderAssistantContent(msgContent);
        }

        const parts = convertContentToParts(msgContent, isClaudeModel, isGeminiModel, {
            toolNameById,
            scope: options?.scope
        });

        // Google API requires at least one part per content message
        // (e.g. all thinking blocks were filtered out as unsigned).
        if (parts.length === 0) {
            logger.warn('[RequestConverter] WARNING: Empty parts array after filtering, adding placeholder');
            parts.push({ text: '.' });
        }

        googleRequest.contents.push({
            role: convertRole(msg.role),
            parts
        });
    }

    if (isClaudeModel) {
        googleRequest.contents = filterUnsignedThinkingBlocks(googleRequest.contents);
    }

    // Generation config. max_tokens is the client's ceiling — never
    // inflate it to fit a thinking budget; clamp the budget instead.
    if (maxTokensCeiling !== null) {
        googleRequest.generationConfig.maxOutputTokens = isGeminiModel
            ? Math.min(maxTokensCeiling, GEMINI_MAX_OUTPUT_TOKENS)
            : maxTokensCeiling;
    }
    if (typeof temperature === 'number' && Number.isFinite(temperature)) {
        googleRequest.generationConfig.temperature = temperature;
    }
    if (typeof top_p === 'number' && Number.isFinite(top_p)) {
        googleRequest.generationConfig.topP = top_p;
    }
    if (typeof top_k === 'number' && Number.isFinite(top_k)) {
        googleRequest.generationConfig.topK = top_k;
    }
    if (Array.isArray(stop_sequences) && stop_sequences.length > 0) {
        googleRequest.generationConfig.stopSequences = stop_sequences.filter(s => typeof s === 'string');
    }

    if (isThinking && (isClaudeModel || isGeminiModel)) {
        if (thinkingDisabled) {
            googleRequest.generationConfig.thinkingConfig = isClaudeModel
                ? { include_thoughts: false, thinking_budget: 0 }
                : { includeThoughts: false, thinkingBudget: 0 };
            logger.debug('[RequestConverter] Thinking explicitly disabled by client');
        } else {
            // Reserve output headroom inside the ceiling so thinking
            // cannot consume the entire max_tokens budget.
            const clampBudgetToCeiling = (budget) => {
                if (maxTokensCeiling === null) return budget;
                const reserve = Math.min(1024, Math.max(1, Math.floor(maxTokensCeiling / 4)));
                return Math.max(0, Math.min(budget, maxTokensCeiling - reserve));
            };

            if (isClaudeModel) {
                // Cloud Code requires thinking_budget to actually produce
                // thinking blocks; default 32000 (e.g. adaptive mode),
                // clamped inside the client's max_tokens ceiling.
                const requested = (typeof thinking?.budget_tokens === 'number' && thinking.budget_tokens > 0)
                    ? Math.floor(thinking.budget_tokens)
                    : 32000;
                const thinkingBudget = clampBudgetToCeiling(requested);
                if (thinkingBudget < requested) {
                    logger.debug(`[RequestConverter] Clamped Claude thinking budget ${requested} -> ${thinkingBudget} to fit max_tokens ceiling ${maxTokensCeiling}`);
                }
                googleRequest.generationConfig.thinkingConfig = {
                    include_thoughts: thinkingBudget > 0,
                    thinking_budget: thinkingBudget
                };
            } else {
                // Gemini: callers that did not explicitly request thinking
                // and asked for small max_tokens get a minimal budget so
                // thinking does not consume the whole output budget.
                const requestedBudget = thinkingRequested && thinking?.budget_tokens
                    ? clampGeminiThinkingBudget(modelName, thinking.budget_tokens)
                    : (!thinkingRequested && maxTokensCeiling !== null && maxTokensCeiling <= 1024
                        ? 32
                        : clampGeminiThinkingBudget(modelName, thinking?.budget_tokens || undefined));
                const includeThoughts = Boolean(
                    thinkingRequested || maxTokensCeiling === null || maxTokensCeiling > 256
                );
                const thinkingBudget = includeThoughts ? clampBudgetToCeiling(requestedBudget) : 0;
                if (thinkingBudget < requestedBudget) {
                    logger.debug(`[RequestConverter] Clamped Gemini thinking budget ${requestedBudget} -> ${thinkingBudget} to fit max_tokens ceiling ${maxTokensCeiling}`);
                }
                googleRequest.generationConfig.thinkingConfig = {
                    includeThoughts: includeThoughts && thinkingBudget > 0,
                    thinkingBudget
                };
            }
        }
    }

    // Convert tools to Google format
    if (validTools.length > 0) {
        const functionDeclarations = validTools.map((tool, idx) => {
            const name = tool.name || tool.function?.name || tool.custom?.name || `tool-${idx}`;
            const description = tool.description || tool.function?.description || tool.custom?.description || '';
            const schema = tool.input_schema
                || tool.function?.input_schema
                || tool.function?.parameters
                || tool.custom?.input_schema
                || tool.parameters
                || { type: 'object' };

            // Order matters: cleanSchema first (resolves $ref/$defs,
            // merges allOf, flattens anyOf/oneOf, preserves map
            // additionalProperties), then the sanitizeSchema allowlist.
            // The reverse order stripped union/ref/map keywords before
            // they could be resolved, collapsing properties into a
            // mandatory {reason} placeholder.
            const parameters = sanitizeSchema(cleanSchema(schema));

            return {
                name: sanitizeToolName(name),
                description: typeof description === 'string' ? description : String(description),
                parameters
            };
        });

        googleRequest.tools = [{ functionDeclarations }];
        logger.debug(`[RequestConverter] Tools: ${JSON.stringify(googleRequest.tools).substring(0, 300)}`);

        const toolConfig = buildToolConfig(tool_choice, isClaudeModel);
        if (toolConfig) {
            googleRequest.toolConfig = toolConfig;
        }
    }

    return googleRequest;
}
