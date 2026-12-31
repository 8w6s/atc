import test from 'node:test';
import assert from 'node:assert/strict';
import { buildCloudCodeRequest } from '../src/cloudcode/request-builder.js';
import { convertAnthropicToGoogle } from '../src/format/request-converter.js';
import { cleanSchema, assertToolSchemaDepth, MAX_TOOL_SCHEMA_DEPTH } from '../src/format/schema-sanitizer.js';
import { scrubClientIdentity } from '../src/format/client-identity.js';
import { LOAD_CODE_ASSIST_ENDPOINTS, ANTIGRAVITY_SYSTEM_INSTRUCTION, OAUTH_CONFIG } from '../src/constants.js';
import { resolveUserAgentVersion } from '../src/utils/version-detector.js';
import { isAccountBanned, isBanInvalidReason, isValidationRequired, isServiceDisabledProject } from '../src/cloudcode/rate-limit-state.js';
import { invalidateStoredProject, pickStoredProject } from '../src/account-manager/credentials.js';

const CLAUDE_CODE_SYSTEM = "You are Claude Code, Anthropic's official CLI for Claude.\nFollow the security testing policy.";

test('compat - caller system prompt rides in first user turn, not systemInstruction', () => {
    const payload = buildCloudCodeRequest({
        model: 'gemini-3.8-flash-high',
        max_tokens: 1024,
        system: [{ type: 'text', text: CLAUDE_CODE_SYSTEM }],
        messages: [{ role: 'user', content: 'hi' }]
    }, 'proj', 'a@b.c');

    // systemInstruction carries only the Antigravity identity (cloak 'strip')
    assert.equal(payload.request.systemInstruction.parts.length, 1);
    assert.equal(payload.request.systemInstruction.parts[0].text, ANTIGRAVITY_SYSTEM_INSTRUCTION);

    // Caller prompt is prepended to the first user turn, identity-scrubbed
    const firstPart = payload.request.contents[0].parts[0].text;
    assert.match(firstPart, /^<system-instructions>/);
    assert.doesNotMatch(firstPart, /Claude Code/);
    assert.doesNotMatch(firstPart, /Anthropic/);
    assert.match(firstPart, /security testing policy/);
    assert.equal(payload.request.contents[0].parts[1].text, 'hi');
});

test('compat - system prompt gets its own turn when history starts with tool_result', () => {
    const payload = buildCloudCodeRequest({
        model: 'gemini-3.8-flash-high',
        max_tokens: 1024,
        system: 'Be terse.',
        messages: [
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'ok' }] }
        ]
    }, 'proj', 'a@b.c');

    assert.match(payload.request.contents[0].parts[0].text, /Be terse/);
    assert.ok(payload.request.contents[2].parts[0].functionResponse);
});

test('compat - cloakMode none drops systemInstruction entirely', () => {
    process.env.ANTIGRAVITY_CLOAK_MODE = 'none';
    try {
        const payload = buildCloudCodeRequest({
            model: 'gemini-3.8-flash-high',
            max_tokens: 64,
            system: 'Be terse.',
            messages: [{ role: 'user', content: 'hi' }]
        }, 'proj', 'a@b.c');
        assert.equal(payload.request.systemInstruction, undefined);
    } finally {
        delete process.env.ANTIGRAVITY_CLOAK_MODE;
    }
});

test('compat - identity scrub is whole-word and case-sensitive', () => {
    assert.equal(
        scrubClientIdentity('Claude Code by Anthropic; convertAnthropicToGoogle stays; CLAUDE.md stays'),
        'the assistant by the vendor; convertAnthropicToGoogle stays; CLAUDE.md stays'
    );
});

test('compat - functionResponse.name is the tool name and is_error survives (Gemini)', () => {
    const google = convertAnthropicToGoogle({
        model: 'gemini-3.8-flash-high',
        max_tokens: 1024,
        messages: [
            { role: 'user', content: 'run it' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_123', name: 'Bash', input: { command: 'ls' } }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_123', is_error: true, content: 'boom' }] }
        ],
        tools: [{ name: 'Bash', description: 'run', input_schema: { type: 'object', properties: { command: { type: 'string' } } } }]
    });

    const functionResponse = google.contents[2].parts[0].functionResponse;
    assert.equal(functionResponse.name, 'Bash');
    assert.deepEqual(functionResponse.response, { error: 'boom' });
});

test('compat - Claude models keep result shape and tool_use id', () => {
    const google = convertAnthropicToGoogle({
        model: 'claude-sonnet-5-5-medium',
        max_tokens: 1024,
        messages: [
            { role: 'user', content: 'run it' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_9', name: 'Read', input: {} }] },
            { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_9', is_error: true, content: 'nope' }] }
        ]
    });

    const functionResponse = google.contents[2].parts[0].functionResponse;
    assert.equal(functionResponse.name, 'Read');
    assert.equal(functionResponse.id, 'toolu_9');
    assert.deepEqual(functionResponse.response, { result: 'nope' });
});

test('compat - cleanSchema does not duplicate enum hints per nesting level', () => {
    let schema = { type: 'string', enum: ['a', 'b'], description: 'leaf' };
    for (let i = 0; i < 12; i++) {
        schema = { type: 'object', properties: { child: schema } };
    }
    const out = cleanSchema(JSON.parse(JSON.stringify(schema)));
    let node = out;
    while (node.properties?.child) node = node.properties.child;
    assert.equal(node.description, 'leaf (Allowed: a, b)');
    assert.equal(node.type, 'STRING');
});

test('compat - tool schema depth cap rejects pathological nesting', () => {
    let node = { type: 'string' };
    for (let i = 0; i < MAX_TOOL_SCHEMA_DEPTH + 10; i++) {
        node = { type: 'object', properties: { child: node } };
    }
    assert.throws(
        () => assertToolSchemaDepth([{ name: 'deep', input_schema: node }]),
        /invalid_request_error/
    );
    assert.doesNotThrow(() => assertToolSchemaDepth([
        { name: 'ok', input_schema: { type: 'object', properties: { x: { type: 'array', items: { type: 'string' } } } } }
    ]));
    assert.doesNotThrow(() => assertToolSchemaDepth(undefined));
});

test('compat - OAuth client defaults exist so fresh installs can log in', () => {
    assert.ok(OAUTH_CONFIG.clientId.length > 0);
    assert.ok(OAUTH_CONFIG.clientSecret.length > 0);

    process.env.GOOGLE_OAUTH_CLIENT_ID = 'override-id';
    try {
        assert.equal(OAUTH_CONFIG.clientId, 'override-id');
    } finally {
        delete process.env.GOOGLE_OAUTH_CLIENT_ID;
    }
});

test('compat - loadCodeAssist tries prod before daily', () => {
    assert.match(LOAD_CODE_ASSIST_ENDPOINTS[0], /^https:\/\/cloudcode-pa\./);
    assert.match(LOAD_CODE_ASSIST_ENDPOINTS[1], /^https:\/\/daily-cloudcode-pa\./);
});

test('compat - fallback User-Agent version is current', () => {
    assert.deepEqual(resolveUserAgentVersion({}), { version: '2.32.0', source: 'fallback' });
});


test('compat - only a ToS-disabled account counts as banned', () => {
    assert.equal(isAccountBanned('This service has been disabled in this account due to a violation of Terms of Service'), true);
    // Project/service-level and recoverable 403 markers are not account bans
    assert.equal(isAccountBanned('{"error":{"status":"PERMISSION_DENIED","details":[{"reason":"SERVICE_DISABLED"}]}}'), false);
    assert.equal(isAccountBanned('terms_of_service'), false);
    assert.equal(isAccountBanned('policy_violation'), false);
    assert.equal(isAccountBanned('account_suspended'), false);
    assert.equal(isAccountBanned('VALIDATION_REQUIRED: verify your account'), false);
    assert.equal(isAccountBanned(''), false);
});

test('compat - ban invalid-reason matching is word-boundary', () => {
    assert.equal(isBanInvalidReason('Account suspended / ToS restriction by Google'), true);
    assert.equal(isBanInvalidReason('tos_violation'), true);
    assert.equal(isBanInvalidReason('Token refresh failed: photos quota'), false);
    assert.equal(isBanInvalidReason(null), false);
});

test('compat - generic PERMISSION_DENIED is not a validation checkpoint', () => {
    assert.equal(isValidationRequired('403 VALIDATION_REQUIRED'), true);
    assert.equal(isValidationRequired('{"error":{"status":"PERMISSION_DENIED"}}'), false);
    assert.equal(isValidationRequired('access_denied'), false);
});

test('compat - SERVICE_DISABLED project 403 is detected, not a ban', () => {
    const body = '{"error":{"code":403,"message":"Cloud Code Private API has not been used in project 446547648892 before or it is disabled.","status":"PERMISSION_DENIED","details":[{"reason":"SERVICE_DISABLED"}]}}';
    assert.equal(isServiceDisabledProject(body), true);
    assert.equal(isAccountBanned(body), false);
    assert.equal(isServiceDisabledProject('VALIDATION_REQUIRED'), false);
});

test('compat - invalidateStoredProject drops every stored project id', () => {
    const account = {
        email: 'a@example.com',
        refreshToken: 'refresh-token|446547648892|managed-xyz',
        projectId: '446547648892',
        subscription: { tier: 'pro', projectId: '446547648892' }
    };
    const cache = new Map([[account.email, '446547648892']]);
    invalidateStoredProject(account, cache);
    assert.equal(account.refreshToken, 'refresh-token');
    assert.equal(account.projectId, null);
    assert.equal(account.subscription.projectId, null);
    assert.equal(account.subscription.tier, 'pro');
    assert.equal(cache.has(account.email), false);
});

import { validateGcpProjectId, projectSetupUrls } from '../src/utils/gcp-project.js';

test('project - atc init project id validation', () => {
    assert.equal(validateGcpProjectId('delta-carving-519413-r8').ok, true);
    assert.equal(validateGcpProjectId('').ok, false);
    assert.equal(validateGcpProjectId('My Project').ok, false);
    assert.equal(validateGcpProjectId('-bad-').ok, false);
    const numeric = validateGcpProjectId('446547648892');
    assert.equal(numeric.ok, true);
    assert.match(numeric.warning, /project number/);
    assert.match(projectSetupUrls('delta-carving-519413-r8').geminiApi, /cloudaicompanion\.googleapis\.com/);
});

test('project - managed project wins over configured user project', () => {
    // Regression: forcing the init project billed cloudcode-pa to a
    // project Google never provisioned for the private API, so every
    // request died with 403 SERVICE_DISABLED naming the user's project.
    assert.equal(pickStoredProject({ cached: null, managedProjectId: 'managed-xyz', legacyProjectId: null, configuredProject: 'delta-carving-519413-r8' }), 'managed-xyz');
    assert.equal(pickStoredProject({ cached: 'cached-1', managedProjectId: 'managed-xyz', legacyProjectId: null, configuredProject: 'delta-carving-519413-r8' }), 'cached-1');
    assert.equal(pickStoredProject({ cached: null, managedProjectId: null, legacyProjectId: null, configuredProject: null }), null);
    // Poisoned stored state: managed id saved while init forced the user project.
    assert.equal(pickStoredProject({ cached: 'delta-carving-519413-r8', managedProjectId: 'delta-carving-519413-r8', legacyProjectId: null, configuredProject: 'delta-carving-519413-r8' }), null);
});
