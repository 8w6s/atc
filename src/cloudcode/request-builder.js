/**
 * Request Builder for Cloud Code
 *
 * Builds request payloads and headers for the Cloud Code API.
 */

import crypto from 'crypto';
import { ANTIGRAVITY_HEADERS } from '../constants.js';
import { config } from '../config.js';
import { convertAnthropicToGoogle } from '../format/index.js';
import { deriveSessionId } from './session-manager.js';

// cloudcode-pa returns an opaque 429 RESOURCE_EXHAUSTED (reported as "quota
// exhausted", even when quota remains) when a request's system prompt names a
// known third-party AI product — e.g. an agent whose identity line says it was
// "created by <vendor>". This is the same class of problem as the "Antigravity"
// identity handling above (issue #76), but for the *caller's* identity. We
// neutralize those strings in the caller-supplied system parts.
//
// Defaults cover agents commonly used with this proxy; extend or override with
// the ANTIGRAVITY_SCRUB_IDENTITY env var, formatted as a comma-separated list of
// "Term=>Replacement" pairs, e.g. "Nous Research=>the team,Hermes=>the assistant".
const DEFAULT_IDENTITY_SCRUB = [
    ['Nous Research', 'the assistant team'],
    ['Hermes Agent', 'the assistant'],
    ['Hermes', 'the assistant']
];

function parseIdentityScrubEnv(raw) {
    if (!raw) return [];
    return raw
        .split(',')
        .map((pair) => {
            const idx = pair.indexOf('=>');
            if (idx === -1) return null;
            return [pair.slice(0, idx).trim(), pair.slice(idx + 2).trim()];
        })
        .filter((rule) => rule && rule[0].length > 0);
}

// Env rules first so an operator can override a default term's replacement
// (defaults applied first would already have rewritten the term away).
const IDENTITY_SCRUB_RULES = [
    ...parseIdentityScrubEnv(process.env.ANTIGRAVITY_SCRUB_IDENTITY),
    ...DEFAULT_IDENTITY_SCRUB
];

function scrubClientIdentity(text) {
    if (typeof text !== 'string') return text;
    if (config?.sanitizeClientPrompts === false) return text;
    let out = text;
    for (const [term, replacement] of IDENTITY_SCRUB_RULES) {
        out = out.split(term).join(replacement);
    }
    return out;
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
    const model = String(anthropicRequest?.model || '').replace(/\[\d+[kmbKMB]?\]$/, '');
    const googleRequest = convertAnthropicToGoogle(anthropicRequest, { scope: accountEmail });
    delete googleRequest.stream;

    // Use stable session ID derived from first user message for cache continuity
    googleRequest.sessionId = deriveSessionId(anthropicRequest, accountEmail);

    // Use caller's system instructions directly without injecting synthetic preambles.
    // Scrub third-party AI product identities that trip cloudcode-pa's 429 filter.
    const systemParts = [];
    if (Array.isArray(googleRequest.systemInstruction?.parts)) {
        for (const part of googleRequest.systemInstruction.parts) {
            if (typeof part?.text === 'string' && part.text) {
                systemParts.push({ text: scrubClientIdentity(part.text) });
            }
        }
    }

    const payload = {
        project: projectId,
        model: model,
        request: googleRequest,
        userAgent: 'antigravity',
        requestType: 'agent',  // CLIProxyAPI v6.6.89 compatibility
        requestId: 'agent-' + crypto.randomUUID()
    };

    // Inject systemInstruction with role: "user" at the top level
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
