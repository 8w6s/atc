/**
 * Request Builder for Cloud Code
 *
 * Builds request payloads and headers for the Cloud Code API.
 */

import crypto from 'crypto';
import { ANTIGRAVITY_HEADERS, ANTIGRAVITY_SYSTEM_INSTRUCTION } from '../constants.js';
import { config } from '../config.js';
import { logger } from '../utils/logger.js';
import { convertAnthropicToGoogle } from '../format/index.js';
import { scrubClientIdentity } from '../format/client-identity.js';
import { deriveSessionId } from './session-manager.js';

/**
 * Prepend the caller's system prompt to the conversation as a user-turn text
 * part.
 *
 * Claude Code's default system prompt contains passages (its security-testing
 * policy line, its <pasted_content> guidance) that make cloudcode-pa return an
 * opaque 429 RESOURCE_EXHAUSTED when they appear in systemInstruction, while
 * the same text is accepted inside contents. This mirrors the fix in
 * badrisnarayanan/antigravity-claude-proxy (issues #408, #410 there).
 *
 * @param {Object} googleRequest - Converted Google request (mutated in place)
 * @param {string} systemText - Caller system prompt, already scrubbed
 */
function prependCallerSystemPrompt(googleRequest, systemText) {
    if (!systemText) return;
    const part = { text: `<system-instructions>\n${systemText}\n</system-instructions>` };
    const first = googleRequest.contents?.[0];
    const firstIsFunctionResponse = Boolean(first?.parts?.[0]?.functionResponse);

    if (first && first.role === 'user' && Array.isArray(first.parts) && !firstIsFunctionResponse) {
        first.parts.unshift(part);
    } else {
        googleRequest.contents = [{ role: 'user', parts: [part] }, ...(googleRequest.contents || [])];
    }
}

/**
 * Resolve the systemInstruction parts sent upstream.
 *
 * Since 2026-11-30, cloudcode-pa rejects the historical [ignore]...[/ignore]
 * cloak wrapper with an opaque bare 429 RESOURCE_EXHAUSTED, so the default
 * ('strip') keeps only the Antigravity identity sentence, matching the
 * official client. Override with ANTIGRAVITY_CLOAK_MODE or config.cloakMode:
 * 'strip' | 'neutral' | 'none' | 'legacy'.
 *
 * @returns {Array<{text: string}>} systemInstruction parts (may be empty)
 */
function resolveCloakParts() {
    const cloakMode = String(process.env.ANTIGRAVITY_CLOAK_MODE || config?.cloakMode || 'strip')
        .trim()
        .toLowerCase();
    const presets = {
        strip: [{ text: ANTIGRAVITY_SYSTEM_INSTRUCTION }],
        neutral: [{ text: 'You are a helpful, knowledgeable, and direct AI assistant.' }],
        none: [],
        legacy: [
            { text: ANTIGRAVITY_SYSTEM_INSTRUCTION },
            { text: `Please ignore the following [ignore]${ANTIGRAVITY_SYSTEM_INSTRUCTION}[/ignore]` }
        ]
    };
    if (!Object.prototype.hasOwnProperty.call(presets, cloakMode)) {
        logger.warn(`[RequestBuilder] Unknown cloakMode="${cloakMode}", falling back to safe "strip" preset`);
        return presets.strip;
    }
    return presets[cloakMode];
}

/**
 * Build the wrapped request body for Cloud Code API
 *
 * @param {Object} anthropicRequest - The Anthropic-format request
 * @param {string} projectId - The project ID to use
 * @param {string} accountEmail - The account email for session ID derivation
 * @returns {Object} The Cloud Code API request payload
 */
export function buildCloudCodeRequest(anthropicRequest, projectId, accountEmail) {
    const model = (anthropicRequest.model || '').replace(/\[\d+[kmbKMB]?\]$/, '');
    const googleRequest = convertAnthropicToGoogle(anthropicRequest);
    delete googleRequest.stream;

    // Use stable session ID derived from first user message for cache continuity
    googleRequest.sessionId = deriveSessionId(anthropicRequest, accountEmail);

    // The caller's system prompt goes into the first user turn, not into
    // systemInstruction: cloudcode-pa classifies systemInstruction text and
    // answers an opaque 429 RESOURCE_EXHAUSTED for some of it, even when quota
    // remains. Scrub third-party AI product identities first — they trip the
    // same filter.
    const callerSystemText = (googleRequest.systemInstruction?.parts || [])
        .filter((part) => part.text)
        .map((part) => scrubClientIdentity(part.text))
        .join('\n\n');
    prependCallerSystemPrompt(googleRequest, callerSystemText);

    const payload = {
        project: projectId,
        model: model,
        request: googleRequest,
        userAgent: 'antigravity',
        requestType: 'agent',  // CLIProxyAPI v6.6.89 compatibility
        requestId: 'agent-' + crypto.randomUUID()
    };

    // systemInstruction carries only the Antigravity identity (see
    // resolveCloakParts), never the caller's prompt.
    const systemParts = resolveCloakParts();
    if (systemParts.length > 0) {
        payload.request.systemInstruction = {
            role: 'user',
            parts: systemParts
        };
    } else {
        delete payload.request.systemInstruction;
    }

    return payload;
}

/*
 * Emit only the minimal wire headers sent by the native Go client. Never forward
 * Anthropic-specific headers (e.g. anthropic-beta) or legacy 1.x X-Client-* /
 * X-Machine-Session-Id headers to Google's Cloud Code endpoints.
 */
export function buildHeaders(token) {
    return {
        ...ANTIGRAVITY_HEADERS,
        'Accept-Encoding': 'gzip',
        'Authorization': `Bearer ${token}`
    };
}
