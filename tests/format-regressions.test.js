import test from 'node:test';
import assert from 'node:assert/strict';

import { convertAnthropicToGoogle } from '../src/format/request-converter.js';
import { convertGoogleToAnthropic } from '../src/format/response-converter.js';
import { convertContentToParts } from '../src/format/content-converter.js';
import { cleanSchema, sanitizeSchema } from '../src/format/schema-sanitizer.js';
import { sanitizeToolName } from '../src/format/tool-name.js';
import {
    reorderAssistantContent,
    closeToolLoopForThinking,
    hasOrphanedToolUse
} from '../src/format/thinking-utils.js';
import {
    cacheSignature,
    getCachedSignature,
    clearSignatureCache,
    getSignatureCacheStats,
    sweepExpiredSignatures,
    SIGNATURE_CACHE_MAX_ENTRIES
} from '../src/format/signature-cache.js';

const CLAUDE = 'claude-sonnet-4-thinking';
const GEMINI = 'gemini-3-flash';
const userMsg = (content = 'hi') => [{ role: 'user', content }];

function toolParams(schema, model = CLAUDE) {
    const req = convertAnthropicToGoogle({
        model,
        max_tokens: 4096,
        messages: userMsg(),
        tools: [{ name: 'my_tool', description: 'd', input_schema: schema }]
    });
    return req.tools[0].functionDeclarations[0].parameters;
}

// ---------------------------------------------------------------- schema

test('schema: anyOf property does not collapse into mandatory {reason}', () => {
    const params = toolParams({
        type: 'object',
        properties: {
            value: { anyOf: [{ type: 'string' }, { type: 'integer' }] }
        },
        required: ['value']
    });
    assert.equal(params.properties.value.type, 'STRING');
    assert.match(params.properties.value.description, /Accepts: string \| integer/);
    assert.equal(params.properties.reason, undefined);
    assert.deepEqual(params.required, ['value']);
});

test('schema: oneOf nullable keeps the non-null type', () => {
    const params = toolParams({
        type: 'object',
        properties: {
            value: { oneOf: [{ type: 'integer' }, { type: 'null' }] }
        }
    });
    assert.equal(params.properties.value.type, 'INTEGER');
    assert.equal(params.properties.reason, undefined);
});

test('schema: anyOf object variants keep properties from every variant', () => {
    const params = toolParams({
        type: 'object',
        properties: {
            target: {
                anyOf: [
                    { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
                    { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] }
                ]
            }
        }
    });
    assert.equal(params.properties.target.properties.path.type, 'STRING');
    assert.equal(params.properties.target.properties.url.type, 'STRING');
    // Neither field is required by both variants.
    assert.equal(params.properties.target.required, undefined);
});

test('schema: allOf is merged', () => {
    const params = toolParams({
        type: 'object',
        allOf: [
            { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] },
            { type: 'object', properties: { b: { type: 'integer' } } }
        ]
    });
    assert.equal(params.properties.a.type, 'STRING');
    assert.equal(params.properties.b.type, 'INTEGER');
    assert.deepEqual(params.required, ['a']);
});

test('schema: internal $ref/$defs are resolved by inlining', () => {
    const params = toolParams({
        type: 'object',
        properties: {
            item: { $ref: '#/$defs/Thing' },
            items: { type: 'array', items: { $ref: '#/definitions/Thing' } }
        },
        required: ['item'],
        $defs: {
            Thing: {
                type: 'object',
                properties: { x: { type: 'string' } },
                required: ['x']
            }
        },
        definitions: {
            Thing: {
                type: 'object',
                properties: { x: { type: 'string' } },
                required: ['x']
            }
        }
    });
    assert.equal(params.properties.item.type, 'OBJECT');
    assert.equal(params.properties.item.properties.x.type, 'STRING');
    assert.deepEqual(params.properties.item.required, ['x']);
    assert.equal(params.properties.items.items.properties.x.type, 'STRING');
    assert.equal(params.$defs, undefined);
});

test('schema: map object (additionalProperties schema) survives pipeline', () => {
    const params = toolParams({
        type: 'object',
        properties: {
            labels: { type: 'object', additionalProperties: { type: 'integer' } }
        }
    });
    assert.equal(params.properties.labels.type, 'OBJECT');
    assert.equal(params.properties.labels.additionalProperties.type, 'INTEGER');
    assert.equal(params.properties.labels.properties, undefined);

    const rootMap = toolParams({ type: 'object', additionalProperties: { type: 'string' } });
    assert.equal(rootMap.additionalProperties.type, 'STRING');
    assert.equal(rootMap.properties, undefined);
    assert.equal(rootMap.required, undefined);
});

test('schema: numeric/boolean enums are not coerced to strings', () => {
    const params = toolParams({
        type: 'object',
        properties: {
            level: { type: 'integer', enum: [1, 2, 3] },
            ratio: { type: 'number', enum: [0.5, 1.5] },
            flag: { type: 'boolean', enum: [true, false] },
            mode: { type: 'string', enum: ['a', 'b'] }
        }
    });
    assert.deepEqual(params.properties.level.enum, [1, 2, 3]);
    assert.deepEqual(params.properties.ratio.enum, [0.5, 1.5]);
    assert.deepEqual(params.properties.flag.enum, [true, false]);
    assert.deepEqual(params.properties.mode.enum, ['a', 'b']);
});

test('schema: sanitizeSchema alone preserves union/ref/map keywords', () => {
    const sanitized = sanitizeSchema({
        type: 'object',
        properties: {
            v: { anyOf: [{ type: 'string' }, { type: 'integer' }] },
            m: { type: 'object', additionalProperties: { type: 'integer' } },
            r: { $ref: '#/$defs/Thing' }
        },
        $defs: { Thing: { type: 'object', properties: { x: { type: 'string' } } } }
    });
    assert.equal(sanitized.properties.v.anyOf.length, 2);
    assert.equal(sanitized.properties.m.additionalProperties.type, 'integer');
    assert.equal(sanitized.properties.r.$ref, '#/$defs/Thing');
    assert.ok(sanitized.$defs.Thing);
    assert.equal(sanitized.properties.reason, undefined);
});

test('schema: cleanSchema does not mutate enum values', () => {
    const cleaned = cleanSchema({ type: 'integer', enum: [1, 2] });
    assert.deepEqual(cleaned.enum, [1, 2]);
    assert.equal(cleaned.type, 'INTEGER');
});

// ------------------------------------------------------------ tool_choice

const twoTools = [
    { name: 'alpha', input_schema: { type: 'object', properties: {} } },
    { name: 'beta.tool', input_schema: { type: 'object', properties: {} } }
];

function toolConfigFor(toolChoice, model = CLAUDE) {
    return convertAnthropicToGoogle({
        model, max_tokens: 4096, messages: userMsg(), tools: twoTools, tool_choice: toolChoice
    }).toolConfig;
}

test('tool_choice: specific tool maps to ANY + allowedFunctionNames (sanitized)', () => {
    const config = toolConfigFor({ type: 'tool', name: 'beta.tool' });
    assert.equal(config.functionCallingConfig.mode, 'ANY');
    assert.deepEqual(config.functionCallingConfig.allowedFunctionNames, [sanitizeToolName('beta.tool')]);
});

test('tool_choice: none -> NONE, any -> ANY, auto -> VALIDATED for Claude', () => {
    assert.equal(toolConfigFor({ type: 'none' }).functionCallingConfig.mode, 'NONE');
    assert.equal(toolConfigFor({ type: 'any' }).functionCallingConfig.mode, 'ANY');
    assert.equal(toolConfigFor({ type: 'auto' }).functionCallingConfig.mode, 'VALIDATED');
    assert.equal(toolConfigFor(undefined).functionCallingConfig.mode, 'VALIDATED');
});

test('tool_choice: Gemini honours none/any/tool; auto omits config (AUTO default)', () => {
    assert.equal(toolConfigFor({ type: 'none' }, GEMINI).functionCallingConfig.mode, 'NONE');
    assert.equal(toolConfigFor({ type: 'any' }, GEMINI).functionCallingConfig.mode, 'ANY');
    assert.deepEqual(
        toolConfigFor({ type: 'tool', name: 'alpha' }, GEMINI).functionCallingConfig.allowedFunctionNames,
        ['alpha']
    );
    assert.equal(toolConfigFor({ type: 'auto' }, GEMINI), undefined);
});

// --------------------------------------------------------------- is_error

test('tool_result.is_error becomes functionResponse error, not success result', () => {
    const req = convertAnthropicToGoogle({
        model: GEMINI,
        max_tokens: 1024,
        messages: [
            { role: 'user', content: 'go' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'alpha', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'boom', is_error: true }] }
        ],
        tools: twoTools
    });
    const part = req.contents[2].parts.find(p => p.functionResponse);
    assert.equal(part.functionResponse.response.error, 'boom');
    assert.equal(part.functionResponse.response.result, undefined);
    // functionResponse.name is the real tool name, not the tool_use_id.
    assert.equal(part.functionResponse.name, 'alpha');
});

test('tool_result success keeps result; Claude keeps id alongside real name', () => {
    const parts = convertContentToParts(
        [{ type: 'tool_result', tool_use_id: 'toolu_9', content: [{ type: 'text', text: 'ok' }] }],
        true, false, { toolNameById: new Map([['toolu_9', 'alpha']]) }
    );
    assert.equal(parts[0].functionResponse.name, 'alpha');
    assert.equal(parts[0].functionResponse.id, 'toolu_9');
    assert.equal(parts[0].functionResponse.response.result, 'ok');
});

// ---------------------------------------------------- thinking/max_tokens

test('thinking disabled really disables thinking (Claude + Gemini)', () => {
    const claude = convertAnthropicToGoogle({
        model: CLAUDE, max_tokens: 4096, thinking: { type: 'disabled' }, messages: userMsg()
    });
    assert.equal(claude.generationConfig.maxOutputTokens, 4096);
    assert.deepEqual(claude.generationConfig.thinkingConfig, { include_thoughts: false, thinking_budget: 0 });

    const gemini = convertAnthropicToGoogle({
        model: GEMINI, max_tokens: 4096, thinking: { type: 'disabled' }, messages: userMsg()
    });
    assert.equal(gemini.generationConfig.maxOutputTokens, 4096);
    assert.deepEqual(gemini.generationConfig.thinkingConfig, { includeThoughts: false, thinkingBudget: 0 });
});

test('max_tokens is a ceiling: default thinking budget clamps inside it', () => {
    const claude = convertAnthropicToGoogle({ model: CLAUDE, max_tokens: 4096, messages: userMsg() });
    assert.equal(claude.generationConfig.maxOutputTokens, 4096);
    assert.ok(claude.generationConfig.thinkingConfig.thinking_budget < 4096);
    assert.ok(claude.generationConfig.thinkingConfig.thinking_budget > 0);

    const gemini = convertAnthropicToGoogle({ model: GEMINI, max_tokens: 4096, messages: userMsg() });
    assert.equal(gemini.generationConfig.maxOutputTokens, 4096);
    assert.ok(gemini.generationConfig.thinkingConfig.thinkingBudget < 4096);
});

test('explicit thinking budget larger than max_tokens is clamped, ceiling kept', () => {
    const req = convertAnthropicToGoogle({
        model: CLAUDE, max_tokens: 2048,
        thinking: { type: 'enabled', budget_tokens: 32000 },
        messages: userMsg()
    });
    assert.equal(req.generationConfig.maxOutputTokens, 2048);
    assert.ok(req.generationConfig.thinkingConfig.thinking_budget < 2048);
});

test('explicit thinking budget within ceiling is preserved', () => {
    const req = convertAnthropicToGoogle({
        model: CLAUDE, max_tokens: 64000,
        thinking: { type: 'enabled', budget_tokens: 16000 },
        messages: userMsg()
    });
    assert.equal(req.generationConfig.maxOutputTokens, 64000);
    assert.equal(req.generationConfig.thinkingConfig.thinking_budget, 16000);
});

// --------------------------------------------------------- response errors

test('response: upstream error payload throws with status, not empty success', () => {
    assert.throws(
        () => convertGoogleToAnthropic({ error: { code: 403, message: 'forbidden', status: 'PERMISSION_DENIED' } }, GEMINI),
        (err) => err.status === 403 && /forbidden/.test(err.message)
    );
    assert.throws(
        () => convertGoogleToAnthropic({ response: { error: { code: 429, message: 'quota' } } }, GEMINI),
        (err) => err.status === 429
    );
    assert.throws(() => convertGoogleToAnthropic({ candidates: [] }, GEMINI), /no candidates/);
    assert.throws(() => convertGoogleToAnthropic(null, GEMINI), /Empty response/);
});

test('response: SAFETY / blockReason map to refusal (consistent with streaming)', () => {
    const safety = convertGoogleToAnthropic(
        { candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] }, GEMINI);
    assert.equal(safety.stop_reason, 'refusal');

    const blocked = convertGoogleToAnthropic(
        { promptFeedback: { blockReason: 'SAFETY' }, candidates: [] }, GEMINI);
    assert.equal(blocked.stop_reason, 'refusal');
});

test('response: MALFORMED_FUNCTION_CALL is not a successful end_turn', () => {
    const res = convertGoogleToAnthropic(
        { candidates: [{ content: { parts: [] }, finishReason: 'MALFORMED_FUNCTION_CALL' }] }, GEMINI);
    assert.equal(res.stop_reason, 'stop_sequence');
});

test('response: usage input_tokens never negative; thoughts count as output', () => {
    const res = convertGoogleToAnthropic({
        candidates: [{ content: { parts: [{ text: 'hi' }] }, finishReason: 'STOP' }],
        usageMetadata: {
            promptTokenCount: 10,
            cachedContentTokenCount: 50,
            candidatesTokenCount: 5,
            thoughtsTokenCount: 7
        }
    }, GEMINI);
    assert.equal(res.usage.input_tokens, 0);
    assert.equal(res.usage.output_tokens, 12);
    assert.equal(res.usage.cache_read_input_tokens, 50);
});

test('response: tool_use name is sanitized consistently with declarations', () => {
    const res = convertGoogleToAnthropic({
        candidates: [{
            content: { parts: [{ functionCall: { name: 'beta.tool', args: { a: 1 } } }] },
            finishReason: 'STOP'
        }]
    }, GEMINI);
    assert.equal(res.stop_reason, 'tool_use');
    assert.equal(res.content[0].name, sanitizeToolName('beta.tool'));
});

// -------------------------------------------------------------- tool names

test('tool names: a.b vs a/b do not collide; sanitization is idempotent', () => {
    const a = sanitizeToolName('a.b');
    const b = sanitizeToolName('a/b');
    assert.notEqual(a, b);
    assert.equal(sanitizeToolName(a), a);
    assert.equal(sanitizeToolName('plain_name-1'), 'plain_name-1');
});

test('tool names: long names truncated to 64 with distinguishing hash', () => {
    const prefix = 'x'.repeat(70);
    const a = sanitizeToolName(`${prefix}_aaa`);
    const b = sanitizeToolName(`${prefix}_bbb`);
    assert.equal(a.length, 64);
    assert.equal(b.length, 64);
    assert.notEqual(a, b);
    assert.equal(sanitizeToolName(a), a);
});

test('tool names: declaration, history and tool_choice agree', () => {
    const req = convertAnthropicToGoogle({
        model: GEMINI,
        max_tokens: 1024,
        messages: [
            { role: 'user', content: 'go' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'beta.tool', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] }
        ],
        tools: twoTools,
        tool_choice: { type: 'tool', name: 'beta.tool' }
    });
    const declared = req.tools[0].functionDeclarations.map(d => d.name);
    const historyCall = req.contents[1].parts.find(p => p.functionCall).functionCall.name;
    const historyResponse = req.contents[2].parts.find(p => p.functionResponse).functionResponse.name;
    const allowed = req.toolConfig.functionCallingConfig.allowedFunctionNames[0];
    assert.ok(declared.includes(historyCall));
    assert.equal(historyResponse, historyCall);
    assert.equal(allowed, historyCall);
});

// ------------------------------------------- redacted / reorder / recovery

test('redacted_thinking is preserved, not dropped', () => {
    const parts = convertContentToParts(
        [{ type: 'redacted_thinking', data: 'encrypted-blob' }, { type: 'text', text: 'hi' }],
        true, false
    );
    assert.deepEqual(parts[0], { type: 'redacted_thinking', data: 'encrypted-blob' });
    assert.equal(parts[1].text, 'hi');

    const reordered = reorderAssistantContent([
        { type: 'redacted_thinking', data: 'encrypted-blob' },
        { type: 'text', text: 'hi' }
    ]);
    assert.equal(reordered[0].type, 'redacted_thinking');
});

test('reorder preserves interleaved order and whitespace-only text', () => {
    const content = [
        { type: 'thinking', thinking: 't1', signature: 's'.repeat(60) },
        { type: 'tool_use', id: 'toolu_1', name: 'alpha', input: {} },
        { type: 'text', text: '   ' },
        { type: 'thinking', thinking: 't2', signature: 's'.repeat(60) },
        { type: 'text', text: 'done' }
    ];
    const out = reorderAssistantContent(content);
    assert.deepEqual(out.map(b => b.type), ['thinking', 'tool_use', 'text', 'thinking', 'text']);
    assert.equal(out[2].text, '   ');

    const parts = convertContentToParts([{ type: 'text', text: '   ' }], false, false);
    assert.deepEqual(parts, [{ text: '   ' }]);
});

test('recovery: no [Continue] appended after a real user instruction', () => {
    const messages = [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'alpha', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] },
        { role: 'user', content: 'now do something else entirely' }
    ];
    const out = closeToolLoopForThinking(messages, 'gemini');
    const texts = out.map(m => JSON.stringify(m.content));
    assert.ok(!texts.some(t => t.includes('[Continue]')));
    assert.equal(out[out.length - 1].content, 'now do something else entirely');
});

test('recovery: interrupted tool_use is closed with error tool_result, not orphaned', () => {
    const messages = [
        { role: 'user', content: 'go' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'alpha', input: {} }] },
        { role: 'user', content: 'stop, do this instead' }
    ];
    assert.equal(hasOrphanedToolUse(messages), true);
    const out = closeToolLoopForThinking(messages, 'gemini');
    const closing = out.find(m => Array.isArray(m.content)
        && m.content.some(b => b.type === 'tool_result' && b.tool_use_id === 'toolu_1'));
    assert.ok(closing, 'synthetic error tool_result present');
    assert.equal(closing.content[0].is_error, true);
    assert.equal(out[out.length - 1].content, 'stop, do this instead');
    assert.equal(hasOrphanedToolUse(out), false);
});

// ----------------------------------------------------------- signature cache

test('signature cache: size is capped with oldest evicted', () => {
    clearSignatureCache();
    for (let i = 0; i < SIGNATURE_CACHE_MAX_ENTRIES + 50; i++) {
        cacheSignature(`toolu_${i}`, `sig-${i}`);
    }
    const stats = getSignatureCacheStats();
    assert.ok(stats.signatures <= SIGNATURE_CACHE_MAX_ENTRIES);
    assert.equal(getCachedSignature('toolu_0'), null);
    assert.equal(getCachedSignature(`toolu_${SIGNATURE_CACHE_MAX_ENTRIES + 49}`),
        `sig-${SIGNATURE_CACHE_MAX_ENTRIES + 49}`);
    clearSignatureCache();
});

test('signature cache: scope isolates identical tool_use_ids; sweep clears expired', () => {
    clearSignatureCache();
    cacheSignature('toolu_1', 'sig-a', 'session-a');
    cacheSignature('toolu_1', 'sig-b', 'session-b');
    assert.equal(getCachedSignature('toolu_1', 'session-a'), 'sig-a');
    assert.equal(getCachedSignature('toolu_1', 'session-b'), 'sig-b');
    assert.equal(getCachedSignature('toolu_1'), null);

    sweepExpiredSignatures(Date.now() + 3 * 60 * 60 * 1000);
    assert.equal(getSignatureCacheStats().signatures, 0);
});

// --------------------------------------------------------------- null input

test('converters do not crash with opaque TypeError on null-ish input', () => {
    assert.throws(() => convertAnthropicToGoogle(null), /must be an object/);
    assert.throws(() => convertAnthropicToGoogle({ messages: 'nope' }), /messages must be an array/);
    assert.throws(
        () => convertAnthropicToGoogle({ model: CLAUDE, max_tokens: -5, messages: userMsg() }),
        /max_tokens must be a positive number/
    );

    const req = convertAnthropicToGoogle({
        model: CLAUDE,
        max_tokens: 1024,
        system: [null, { type: 'text', text: 'sys' }, { type: 'text' }],
        messages: [
            { role: 'user', content: [null, { type: 'text', text: 'hi' }, 'junk', 42] },
            { role: 'assistant', content: [null, { type: 'tool_use', id: 'toolu_1', input: null }] },
            {
                role: 'user',
                content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: [null, { type: 'text', text: 'ok' }] }]
            }
        ],
        tools: [null, { name: 'alpha', input_schema: null }],
        tool_choice: null
    });
    assert.ok(req.contents.length >= 3);
    assert.equal(req.tools[0].functionDeclarations.length, 1);

    assert.deepEqual(convertContentToParts(null), []);
    assert.deepEqual(convertContentToParts([null, undefined]), []);
});
