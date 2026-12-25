/*
 * Offline token estimator for Anthropic /v1/messages/count_tokens.
 * Claude Code queries count_tokens before deciding when to auto-compact context;
 * computing this locally avoids spending upstream Cloud Code quota or leaking
 * extra metadata requests.
 */

function countStringTokens(text) {
    if (!text || typeof text !== 'string') return 0;
    let asciiChars = 0;
    let nonAsciiChars = 0;
    // Iterate code points so astral characters count once, not per surrogate.
    for (const ch of text) {
        if (ch.codePointAt(0) < 128) asciiChars++;
        else nonAsciiChars++;
    }
    return Math.ceil(asciiChars / 3.7 + nonAsciiChars / 1.7);
}

function safeStringify(value) {
    try {
        return JSON.stringify(value) || '';
    } catch {
        return '';
    }
}

// A typical screenshot/photo costs roughly 1k image tokens on Anthropic
// models; a URL/file reference gives no size signal, so use that midpoint
// instead of the 258 floor (which badly under-counts and delays compaction).
const IMAGE_URL_TOKEN_ESTIMATE = 1024;
// A URL/file document is usually a multi-page PDF; ~2k is a safer midpoint
// than counting the JSON of its source descriptor.
const DOCUMENT_URL_TOKEN_ESTIMATE = 2048;

function countBlockTokens(block) {
    if (!block) return 0;
    if (typeof block === 'string') return countStringTokens(block);
    if (typeof block !== 'object') return countStringTokens(String(block));

    switch (block.type) {
        case 'text':
            return countStringTokens(block.text) + 2;
        case 'thinking':
            return countStringTokens(block.thinking) + 6;
        case 'redacted_thinking':
            return Math.ceil((block.data?.length || 0) / 4) + 6;
        case 'tool_use': {
            const nameToks = countStringTokens(block.name) + 6;
            const inputStr = typeof block.input === 'string'
                ? block.input
                : safeStringify(block.input || {});
            return nameToks + countStringTokens(inputStr);
        }
        case 'tool_result': {
            let inner = 8;
            if (typeof block.content === 'string') {
                inner += countStringTokens(block.content);
            } else if (Array.isArray(block.content)) {
                for (const sub of block.content) inner += countBlockTokens(sub);
            }
            return inner;
        }
        case 'image': {
            const b64Len = typeof block.source?.data === 'string' ? block.source.data.length : 0;
            if (b64Len === 0) return IMAGE_URL_TOKEN_ESTIMATE;
            const approxBytes = (b64Len * 3) / 4;
            return Math.max(258, Math.min(2048, Math.ceil(approxBytes / 750)));
        }
        case 'document': {
            const source = block.source || {};
            if (source.type === 'text' && typeof source.data === 'string') {
                return countStringTokens(source.data) + 16;
            }
            const b64Len = typeof source.data === 'string' ? source.data.length : 0;
            if (b64Len > 0) {
                return Math.max(512, Math.ceil(((b64Len * 3) / 4) / 600));
            }
            // url / file_id source: no size signal available offline.
            return DOCUMENT_URL_TOKEN_ESTIMATE;
        }
        default:
            return countStringTokens(safeStringify(block));
    }
}

export function estimateAnthropicInputTokens(body = {}) {
    if (!body || typeof body !== 'object') return 1;
    let total = 8;

    if (typeof body.system === 'string') {
        total += countStringTokens(body.system) + 4;
    } else if (Array.isArray(body.system)) {
        for (const item of body.system) {
            total += countBlockTokens(item);
        }
        total += 4;
    }

    if (Array.isArray(body.tools) && body.tools.length > 0) {
        total += 16;
        for (const tool of body.tools) {
            total += 10;
            total += countStringTokens(tool?.name);
            total += countStringTokens(tool?.description);
            if (tool?.input_schema) {
                total += countStringTokens(safeStringify(tool.input_schema));
            }
        }
    }

    if (Array.isArray(body.messages)) {
        for (const msg of body.messages) {
            total += 4;
            if (typeof msg?.content === 'string') {
                total += countStringTokens(msg.content);
            } else if (Array.isArray(msg?.content)) {
                for (const part of msg.content) {
                    total += countBlockTokens(part);
                }
            }
        }
    }

    return Math.max(1, total);
}
