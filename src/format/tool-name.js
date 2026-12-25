/**
 * Tool Name Sanitization
 *
 * Single source of truth for converting client tool names to the name
 * upstream (Google Cloud Code) accepts. Declarations, history
 * (tool_use / tool_result) and responses MUST all pass through this
 * function so the names match each other exactly.
 *
 * Rules:
 * - Allowed characters: [a-zA-Z0-9_-], max 64 chars, must not start
 *   with a digit (Google function names start with a letter/underscore).
 * - A name that already satisfies the rules is returned unchanged
 *   (idempotent: sanitize(sanitize(x)) === sanitize(x)).
 * - A name that had to be changed (invalid chars replaced, digit
 *   prefix, or truncation past 64 chars) gets a short hash suffix
 *   derived from the ORIGINAL name, so distinct originals that would
 *   collapse to the same sanitized form (e.g. "a.b" vs "a/b", or two
 *   long names sharing a 64-char prefix) stay distinct.
 */

import crypto from 'crypto';

export const MAX_TOOL_NAME_LENGTH = 64;

const VALID_TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/**
 * Sanitize a tool name for upstream, deterministically.
 * @param {*} name - Original tool name (any type; coerced to string)
 * @returns {string} Upstream-safe tool name, <= 64 chars
 */
export function sanitizeToolName(name) {
    const original = name === null || name === undefined ? '' : String(name);

    if (original.length > 0
        && original.length <= MAX_TOOL_NAME_LENGTH
        && VALID_TOOL_NAME.test(original)) {
        return original;
    }

    let base = original.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (!base) base = 'tool';
    if (/^[0-9]/.test(base)) base = `_${base}`;

    const hash = crypto.createHash('sha256').update(original).digest('hex').slice(0, 8);
    const suffix = `_${hash}`;
    return base.slice(0, MAX_TOOL_NAME_LENGTH - suffix.length) + suffix;
}
