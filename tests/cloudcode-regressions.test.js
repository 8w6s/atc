import test from 'node:test';
import assert from 'node:assert/strict';
import { parseThinkingSSEResponse } from '../src/cloudcode/sse-parser.js';
import { streamSSEResponse } from '../src/cloudcode/sse-streamer.js';
import { deriveSessionId, clearSessionStore } from '../src/cloudcode/session-manager.js';
import { parseResetTime, MAX_RESET_MS } from '../src/cloudcode/rate-limit-parser.js';
import { getRateLimitBackoff, clearRateLimitState, calculateSmartBackoff } from '../src/cloudcode/rate-limit-state.js';
import { isValidModel, getSubscriptionTier, seedModelCacheFromAccounts, clearModelCache } from '../src/cloudcode/model-api.js';
import { recordModels, getRegisteredModel, clearModelRegistry } from '../src/cloudcode/model-registry.js';
import { EmptyResponseError } from '../src/errors.js';

function mockResponse(chunks) {
    const encoder = new TextEncoder();
    let idx = 0;
    const stream = new ReadableStream({
        pull(controller) {
            if (idx < chunks.length) {
                const chunk = chunks[idx++];
                controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
            } else {
                controller.close();
            }
        }
    });
    return new Response(stream);
}

function sse(payload, newline = '\n\n') {
    return 'data: ' + JSON.stringify(payload) + newline;
}

async function collectEvents(response, streamState = {}, options = null) {
    const events = [];
    for await (const ev of streamSSEResponse(response, 'claude-sonnet-5-5', streamState, options)) {
        events.push(ev);
    }
    return events;
}

// ---------- SSE parser ----------

test('sse-parser - final buffer without newline keeps last tool call', async () => {
    const res = mockResponse([
        sse({ response: { candidates: [{ content: { parts: [{ text: 'checking' }] } }] } }),
        // No trailing newline on the final chunk
        sse({
            response: {
                candidates: [{
                    content: { parts: [{ functionCall: { name: 'lookup', args: { q: 1 } } }] },
                    finishReason: 'STOP'
                }],
                usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, thoughtsTokenCount: 3 }
            }
        }, '')
    ]);
    const result = await parseThinkingSSEResponse(res, 'claude-sonnet-5-5');
    const toolUse = result.content.find(b => b.type === 'tool_use');
    assert.ok(toolUse, 'tool call from final unterminated chunk must survive');
    assert.equal(toolUse.name, 'lookup');
    assert.equal(result.stop_reason, 'tool_use');
    assert.equal(result.usage.output_tokens, 8, 'thoughtsTokenCount included in output');
});

test('sse-parser - error payload throws instead of empty success', async () => {
    const res = mockResponse([
        sse({ error: { code: 429, message: 'RESOURCE_EXHAUSTED quota', status: 'RESOURCE_EXHAUSTED' } })
    ]);
    await assert.rejects(
        () => parseThinkingSSEResponse(res, 'claude-sonnet-5-5'),
        /RESOURCE_EXHAUSTED/
    );
});

test('sse-parser - SAFETY without parts maps to refusal', async () => {
    const res = mockResponse([
        sse({ response: { candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] } })
    ]);
    const result = await parseThinkingSSEResponse(res, 'claude-sonnet-5-5');
    assert.equal(result.stop_reason, 'refusal');
});

test('sse-parser - MALFORMED_FUNCTION_CALL maps to stop_sequence', async () => {
    const res = mockResponse([
        sse({ response: { candidates: [{ content: { parts: [{ text: 'x' }] }, finishReason: 'MALFORMED_FUNCTION_CALL' }] } })
    ]);
    const result = await parseThinkingSSEResponse(res, 'claude-sonnet-5-5');
    assert.equal(result.stop_reason, 'stop_sequence');
});

test('sse-parser - decoder flushes split multi-byte characters in final chunk', async () => {
    const encoder = new TextEncoder();
    const bytes = encoder.encode(sse({
        response: { candidates: [{ content: { parts: [{ text: 'héllo→world' }] }, finishReason: 'STOP' }] }
    }, ''));
    // Split inside the multi-byte '→' sequence
    const splitAt = bytes.length - 12;
    const res = mockResponse([bytes.slice(0, splitAt), bytes.slice(splitAt)]);
    const result = await parseThinkingSSEResponse(res, 'claude-sonnet-5-5');
    assert.equal(result.content.find(b => b.type === 'text')?.text, 'héllo→world');
});

test('sse-parser - empty stream throws EmptyResponseError', async () => {
    await assert.rejects(
        () => parseThinkingSSEResponse(mockResponse([]), 'claude-sonnet-5-5'),
        EmptyResponseError
    );
});

// ---------- SSE streamer ----------

test('sse-streamer - final chunk without newline emits tool call', async () => {
    const res = mockResponse([
        sse({ response: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } }),
        sse({
            response: {
                candidates: [{
                    content: { parts: [{ functionCall: { name: 'lookup', args: { q: 2 } } }] },
                    finishReason: 'STOP'
                }]
            }
        }, '')
    ]);
    const events = await collectEvents(res);
    const toolStart = events.find(e => e.type === 'content_block_start' && e.content_block.type === 'tool_use');
    assert.ok(toolStart, 'tool call from final unterminated chunk must be emitted');
    assert.equal(toolStart.content_block.name, 'lookup');
    assert.equal(events.find(e => e.type === 'message_delta').delta.stop_reason, 'tool_use');
});

test('sse-streamer - final chunk without newline emits thinking and image parts', async () => {
    const thinkingRes = mockResponse([
        sse({
            response: {
                candidates: [{
                    content: { parts: [{ thought: true, text: 'pondering' }, { text: 'answer' }] },
                    finishReason: 'STOP'
                }]
            }
        }, '')
    ]);
    const thinkingEvents = await collectEvents(thinkingRes);
    assert.ok(thinkingEvents.some(e => e.delta?.type === 'thinking_delta' && e.delta.thinking === 'pondering'));
    assert.ok(thinkingEvents.some(e => e.delta?.type === 'text_delta' && e.delta.text === 'answer'));

    const imageRes = mockResponse([
        sse({
            response: {
                candidates: [{
                    content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'aGk=' } }] },
                    finishReason: 'STOP'
                }]
            }
        }, '')
    ]);
    const imageEvents = await collectEvents(imageRes);
    assert.ok(imageEvents.some(e => e.type === 'content_block_start' && e.content_block.type === 'image'));
});

test('sse-streamer - empty-text-only stream emits nothing and throws EmptyResponseError', async () => {
    const streamState = { hasEmittedAnyEvent: false };
    const events = [];
    const res = mockResponse([
        sse({ response: { candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'STOP' }] } })
    ]);
    await assert.rejects(async () => {
        for await (const ev of streamSSEResponse(res, 'claude-sonnet-5-5', streamState)) {
            events.push(ev);
        }
    }, EmptyResponseError);
    assert.equal(events.length, 0, 'no bare message_start for empty text');
    assert.equal(streamState.hasEmittedAnyEvent, false, 'empty-retry must stay possible');
});

test('sse-streamer - SAFETY without parts completes as refusal, not empty error', async () => {
    const streamState = {};
    const res = mockResponse([
        sse({ response: { candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] } })
    ]);
    const events = await collectEvents(res, streamState);
    assert.equal(streamState.hasEmittedAnyEvent, true);
    assert.equal(events[0].type, 'message_start');
    assert.equal(events.find(e => e.type === 'message_delta').delta.stop_reason, 'refusal');
    assert.equal(events.at(-1).type, 'message_stop');
});

test('sse-streamer - error payload throws without emitting message_start', async () => {
    const streamState = { hasEmittedAnyEvent: false };
    const events = [];
    const res = mockResponse([
        sse({ error: { code: 403, message: 'PERMISSION_DENIED', status: 'PERMISSION_DENIED' } })
    ]);
    await assert.rejects(async () => {
        for await (const ev of streamSSEResponse(res, 'claude-sonnet-5-5', streamState)) {
            events.push(ev);
        }
    }, /PERMISSION_DENIED/);
    assert.equal(events.length, 0);
    assert.equal(streamState.hasEmittedAnyEvent, false);
});

test('sse-streamer - usage output_tokens includes thoughtsTokenCount', async () => {
    const res = mockResponse([
        sse({
            response: {
                candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
                usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, thoughtsTokenCount: 7, cachedContentTokenCount: 30 }
            }
        })
    ]);
    const events = await collectEvents(res);
    assert.equal(events.find(e => e.type === 'message_delta').usage.output_tokens, 17);
    assert.equal(events[0].message.usage.input_tokens, 70);
});

test('sse-streamer - breaking out early cancels the upstream reader', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    let sent = false;
    const stream = new ReadableStream({
        pull(controller) {
            if (!sent) {
                sent = true;
                controller.enqueue(encoder.encode(
                    sse({ response: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } })
                ));
            }
            // Otherwise stay open: upstream would keep streaming.
        },
        cancel() {
            cancelled = true;
        }
    });
    for await (const ev of streamSSEResponse(new Response(stream), 'claude-sonnet-5-5')) {
        if (ev.type === 'message_start') break;
    }
    assert.equal(cancelled, true, 'reader must be cancelled when the generator returns early');
});

test('sse-streamer - AbortSignal cancels upstream and throws', async () => {
    const encoder = new TextEncoder();
    let sent = false;
    let cancelled = false;
    const stream = new ReadableStream({
        pull(controller) {
            if (!sent) {
                sent = true;
                controller.enqueue(encoder.encode(
                    sse({ response: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } })
                ));
            }
        },
        cancel() {
            cancelled = true;
        }
    });
    const controller = new AbortController();
    const gen = streamSSEResponse(new Response(stream), 'claude-sonnet-5-5', {}, { signal: controller.signal });
    const first = await gen.next();
    assert.equal(first.value.type, 'message_start');
    controller.abort();
    // Events already parsed from the first chunk may drain first; the
    // generator must then throw instead of completing normally.
    await assert.rejects(async () => {
        while (true) {
            const { done } = await gen.next();
            if (done) break;
        }
    }, /abort/i);
    assert.equal(cancelled, true);
});

// ---------- Session manager ----------

test('session-manager - same opening, diverging conversations get different sessions', () => {
    clearSessionStore();
    const system = 'You are a helpful assistant.';
    const turn1 = { system, messages: [{ role: 'user', content: 'hi' }] };
    const convA2 = {
        system,
        messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'Hello A' },
            { role: 'user', content: 'question A' }
        ]
    };
    const convB2 = {
        system,
        messages: [
            { role: 'user', content: 'hi' },
            { role: 'assistant', content: 'Hello B' },
            { role: 'user', content: 'question B' }
        ]
    };
    const convA3 = {
        system,
        messages: [...convA2.messages, { role: 'assistant', content: 'answer A' }, { role: 'user', content: 'follow-up' }]
    };

    const idTurn1 = deriveSessionId(turn1, 'a@example.com');
    const idA = deriveSessionId(convA2, 'a@example.com');
    const idB = deriveSessionId(convB2, 'a@example.com');
    assert.equal(idA, idTurn1, 'same conversation keeps its session across turns');
    assert.notEqual(idB, idA, 'diverging conversation must not collide');
    assert.equal(deriveSessionId(convA3, 'a@example.com'), idA, 'later turns stay stable');
    assert.equal(deriveSessionId(convB2, 'a@example.com'), idB, 'retry of same turn is stable');
});

test('session-manager - moving cache_control breakpoint does not change session', () => {
    clearSessionStore();
    const turn1 = {
        system: [{ type: 'text', text: 'sys', cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }]
    };
    const turn2 = {
        system: [{ type: 'text', text: 'sys' }],
        messages: [
            { role: 'user', content: [{ type: 'text', text: 'hi' }] },
            { role: 'assistant', content: 'hello' },
            { role: 'user', content: [{ type: 'text', text: 'next', cache_control: { type: 'ephemeral' } }] }
        ]
    };
    assert.equal(
        deriveSessionId(turn2, 'a@example.com'),
        deriveSessionId(turn1, 'a@example.com')
    );
});

test('session-manager - system prompt differing after 120 chars distinguishes sessions', () => {
    clearSessionStore();
    const base = 'x'.repeat(200);
    const reqA = { system: base + ' agent A instructions', messages: [{ role: 'user', content: 'hi' }] };
    const reqB = { system: base + ' agent B instructions', messages: [{ role: 'user', content: 'hi' }] };
    assert.notEqual(
        deriveSessionId(reqA, 'a@example.com'),
        deriveSessionId(reqB, 'a@example.com')
    );
});

test('session-manager - LRU eviction refreshes on use', () => {
    clearSessionStore();
    const req = (n) => ({ system: 'sys', messages: [{ role: 'user', content: `conversation ${n}` }] });
    const id0 = deriveSessionId(req(0), 'a@example.com');
    const id1 = deriveSessionId(req(1), 'a@example.com');
    for (let n = 2; n < 500; n++) deriveSessionId(req(n), 'a@example.com');
    // Touch conversation 0 so conversation 1 becomes least-recently-used
    assert.equal(deriveSessionId(req(0), 'a@example.com'), id0);
    deriveSessionId(req(500), 'a@example.com');
    assert.equal(deriveSessionId(req(0), 'a@example.com'), id0, 'recently used session survives eviction');
    assert.notEqual(deriveSessionId(req(1), 'a@example.com'), id1, 'least-recently-used session was evicted');
});

// ---------- parseResetTime ----------

function headerResponse(headers) {
    return { headers: { get: (name) => headers[name.toLowerCase()] ?? null } };
}

test('parseResetTime - caps absurd values at 7 days', () => {
    assert.equal(parseResetTime(headerResponse({ 'retry-after': '999999999' })), MAX_RESET_MS);
    assert.equal(parseResetTime(null, 'quotaResetDelay: "365d"'), MAX_RESET_MS);
    assert.equal(parseResetTime(null, 'retry after 99999h'), MAX_RESET_MS);
});

test('parseResetTime - does not misread unrelated durations', () => {
    assert.equal(parseResetTime(null, 'request timeout 30s'), null);
    assert.equal(parseResetTime(null, 'rate limit exceeded, timeout 30s'), null);
    assert.equal(parseResetTime(null, 'took 1.5s to fail'), null);
});

test('parseResetTime - compound and decimal durations', () => {
    assert.equal(parseResetTime(null, 'retry after 1h23m'), (3600 + 23 * 60) * 1000);
    assert.equal(parseResetTime(null, '1h23m'), (3600 + 23 * 60) * 1000);
    assert.equal(parseResetTime(null, 'try again in 1.5m'), 90000);
    assert.equal(parseResetTime(null, 'retry after 60 seconds'), 60000);
    assert.equal(parseResetTime(null, '"retryDelay": "1.5s"'), 1500);
    assert.equal(parseResetTime(null, '"retry-after-ms": "1.5s"'), 1500);
    assert.equal(parseResetTime(null, '"retry-after-ms": 2500'), 2500);
    assert.equal(parseResetTime(null, 'quota will reset after 23m45s'), (23 * 60 + 45) * 1000);
});

test('parseResetTime - Retry-After HTTP date and epoch s/ms headers', () => {
    const date = new Date(Date.now() + 120000).toUTCString();
    const fromDate = parseResetTime(headerResponse({ 'retry-after': date }));
    assert.ok(fromDate > 100000 && fromDate <= 120000, `HTTP-date delta ${fromDate}`);

    const secValue = Math.floor(Date.now() / 1000) + 60;
    const fromSec = parseResetTime(headerResponse({ 'x-ratelimit-reset': String(secValue) }));
    assert.ok(fromSec > 40000 && fromSec <= 60000, `epoch-seconds delta ${fromSec}`);

    const msValue = Date.now() + 60000;
    const fromMs = parseResetTime(headerResponse({ 'x-ratelimit-reset': String(msValue) }));
    assert.ok(fromMs > 40000 && fromMs <= 60000, `epoch-ms delta ${fromMs}`);
});

// ---------- Rate limit dedup ----------

test('rate-limit-state - duplicate within window produces RATE_LIMITED_DEDUP', () => {
    clearRateLimitState('dup@example.com', 'claude-sonnet-5-5');
    const first = getRateLimitBackoff('dup@example.com', 'claude-sonnet-5-5', 5000);
    assert.equal(first.isDuplicate, false);
    const second = getRateLimitBackoff('dup@example.com', 'claude-sonnet-5-5', 5000);
    assert.equal(second.isDuplicate, true);
    assert.equal(second.code, 'RATE_LIMITED_DEDUP');
    assert.match(second.message, /RATE_LIMITED_DEDUP/);
    clearRateLimitState('dup@example.com', 'claude-sonnet-5-5');
});

test('rate-limit-state - smart backoff caps server reset time', () => {
    assert.equal(calculateSmartBackoff('quota_exhausted', 365 * 24 * 3600 * 1000, 0), MAX_RESET_MS);
});

// ---------- Model API cache ----------

function modelsFetch(modelsByToken, counter) {
    return async (url, options) => {
        const token = options.headers.Authorization.replace('Bearer ', '');
        counter[token] = (counter[token] || 0) + 1;
        const models = {};
        for (const id of modelsByToken[token] || []) models[id] = { displayName: id };
        return {
            ok: true,
            status: 200,
            json: async () => ({ models }),
            text: async () => ''
        };
    };
}

test('model-api - validation cache is per account, concurrent populates do not cross', async () => {
    clearModelCache();
    const counter = {};
    const fetchImpl = modelsFetch({
        'token-a': ['claude-only-a', 'gemini-shared'],
        'token-b': ['claude-only-b', 'gemini-shared']
    }, counter);

    const [aValid, bValid] = await Promise.all([
        isValidModel('claude-only-a', 'token-a', 'proj-a', 'a@example.com', { fetchImpl }),
        isValidModel('claude-only-a', 'token-b', 'proj-b', 'b@example.com', { fetchImpl })
    ]);
    assert.equal(aValid, true);
    assert.equal(bValid, false, "account B must not validate against account A's model list");
    assert.equal(counter['token-a'], 1);
    assert.equal(counter['token-b'], 1);

    // Cached: second validation for the same account does not refetch
    assert.equal(await isValidModel('gemini-shared', 'token-a', 'proj-a', 'a@example.com', { fetchImpl }), true);
    assert.equal(counter['token-a'], 1);
});

test('model-api - seeded caches stay per account', async () => {
    clearModelCache();
    seedModelCacheFromAccounts([
        {
            email: 'a@example.com',
            subscription: { projectId: 'proj-a' },
            quota: { lastChecked: Date.now(), models: { 'claude-1': {}, 'gemini-1': {}, 'claude-2': {} } }
        },
        {
            email: 'b@example.com',
            subscription: { projectId: 'proj-b' },
            quota: { lastChecked: Date.now(), models: { 'gemini-9': {}, 'claude-9': {}, 'gemini-8': {} } }
        }
    ]);
    const fetchImpl = async () => { throw new Error('must not fetch'); };
    assert.equal(await isValidModel('claude-1', 'token-a', 'proj-a', 'a@example.com', { fetchImpl }), true);
    assert.equal(await isValidModel('claude-1', 'token-b', 'proj-b', 'b@example.com', { fetchImpl }), false);
});

test('model-api - subscription tier network failure returns unknown, not free', async () => {
    const fetchImpl = async () => { throw new Error('fetch failed'); };
    const result = await getSubscriptionTier('token-a', 'a@example.com', { fetchImpl });
    assert.equal(result.tier, 'unknown');
    assert.equal(result.projectId, null);
});

// ---------- Model registry ----------

test('model-registry - sparse later response does not erase known metadata', () => {
    clearModelRegistry();
    recordModels({
        models: {
            'gemini-codename-x': {
                apiProvider: 'API_PROVIDER_GOOGLE_GEMINI',
                supportsThinking: true,
                maxOutputTokens: 65536,
                displayName: 'Codename X'
            }
        }
    });
    recordModels({ models: { 'gemini-codename-x': {} } });
    const entry = getRegisteredModel('gemini-codename-x');
    assert.equal(entry.family, 'gemini');
    assert.equal(entry.supportsThinking, true);
    assert.equal(entry.maxOutputTokens, 65536);
    assert.equal(entry.displayName, 'Codename X');
});
