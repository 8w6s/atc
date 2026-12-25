import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    getMappingTarget,
    pickBestAccountIndex,
    sanitizeTerminalText,
    maskSecret,
    computeScrollWindow,
    interpretActionResult
} from '../src/cli/interactive-dashboard.js';

test('getMappingTarget: empty mapping falls back without infinite recursion', () => {
    assert.equal(getMappingTarget({}, 'claude-sonnet-5-5'), 'gemini-3.8-flash-high');
    assert.equal(getMappingTarget({}, 'claude-opus-5-5'), 'gemini-3.8-flash-high');
    assert.equal(getMappingTarget({}, 'claude-haiku-5-5'), 'gemini-3.1-flash-lite');
    assert.equal(getMappingTarget(null, 'claude-sonnet-5-5'), 'gemini-3.8-flash-high');
    assert.equal(getMappingTarget(undefined, 'some-other-model'), 'gemini-3.8-flash-high');
    assert.equal(getMappingTarget({}, ''), 'none');
    assert.equal(getMappingTarget({}, null), 'none');
});

test('getMappingTarget: direct, object, lowercase and canonical lookups', () => {
    const mm = {
        'claude-sonnet-5-5': { mapping: 'gemini-3.8-pro' },
        'my-alias': 'gemini-2.5-flash'
    };
    assert.equal(getMappingTarget(mm, 'claude-sonnet-5-5'), 'gemini-3.8-pro');
    assert.equal(getMappingTarget(mm, 'my-alias'), 'gemini-2.5-flash');
    // Unknown sonnet variant resolves via the canonical slot mapping.
    assert.equal(getMappingTarget(mm, 'claude-sonnet-4-5'), 'gemini-3.8-pro');
    // Unknown haiku variant has no canonical mapping -> family fallback.
    assert.equal(getMappingTarget(mm, 'claude-haiku-4-5'), 'gemini-3.1-flash-lite');
    // Inherited properties are not treated as mappings.
    assert.equal(getMappingTarget({}, 'constructor'), 'gemini-3.8-flash-high');
});

test('pickBestAccountIndex: empty / ineligible pool returns -1', () => {
    assert.equal(pickBestAccountIndex([]), -1);
    assert.equal(pickBestAccountIndex(null), -1);
    assert.equal(pickBestAccountIndex([
        { email: 'a@x.com', enabled: false },
        { email: 'b@x.com', enabled: true, isInvalid: true }
    ]), -1);
});

test('pickBestAccountIndex: remainingFraction 0 is exhausted, not 50%', () => {
    const accounts = [
        { email: 'empty@x.com', enabled: true, subscription: { tier: 'ultra' } },
        { email: 'half@x.com', enabled: true, subscription: { tier: 'free' } }
    ];
    const live = new Map([
        ['empty@x.com', { models: { 'gemini-3.8-flash-high': { remainingFraction: 0 } } }],
        ['half@x.com', { models: { 'gemini-3.8-flash-high': { remainingFraction: 0.5 } } }]
    ]);
    // empty: 0*70 + 30 (ultra) = 30; half: 0.5*70 + 0 = 35 -> half wins.
    // With the old `|| 0.5` bug empty would score 65 and win.
    assert.equal(pickBestAccountIndex(accounts, live), 1);
});

test('pickBestAccountIndex: legacy account without enabled counts as enabled; live invalid skipped', () => {
    const accounts = [
        { email: 'legacy@x.com' },
        { email: 'livebad@x.com', enabled: true, subscription: { tier: 'ultra' } }
    ];
    const live = new Map([
        ['livebad@x.com', { status: 'invalid', models: { 'gemini-3.8-flash-high': { remainingFraction: 1 } } }]
    ]);
    assert.equal(pickBestAccountIndex(accounts, live), 0);
});

test('sanitizeTerminalText strips escape and control sequences', () => {
    assert.equal(sanitizeTerminalText('a\x1b[31mred\x1b[0mb'), 'aredb');
    assert.equal(sanitizeTerminalText('x\x1b]8;;http://evil\x07link\x1b]8;;\x07y'), 'xlinky');
    assert.equal(sanitizeTerminalText('a\x00\x07\x1fb'), 'ab');
    assert.equal(sanitizeTerminalText(null), '');
    assert.equal(sanitizeTerminalText('plain@example.com'), 'plain@example.com');
});

test('maskSecret never reveals the value', () => {
    assert.equal(maskSecret('super-secret-key'), '••••••••');
    assert.equal(maskSecret(''), '(none set)');
    assert.equal(maskSecret(null), '(none set)');
});

test('computeScrollWindow keeps the selected row visible', () => {
    assert.equal(computeScrollWindow(5, 4, 10), 0); // fits entirely
    assert.equal(computeScrollWindow(20, 0, 10), 0);
    assert.equal(computeScrollWindow(20, 19, 10), 10);
    const start = computeScrollWindow(20, 12, 10);
    assert.ok(start <= 12 && 12 < start + 10);
    assert.equal(computeScrollWindow(20, 5, 0), 0);
});

test('interpretActionResult: new, legacy and failure shapes', () => {
    assert.equal(interpretActionResult({ ok: true, email: 'a@x.com' }), true);
    assert.equal(interpretActionResult({ ok: false, error: 'nope' }), false);
    assert.equal(interpretActionResult({ email: 'a@x.com', enabled: false }), true);
    assert.equal(interpretActionResult(undefined), null); // legacy: verify from state
    assert.equal(interpretActionResult(null), null);
    assert.equal(interpretActionResult(false), false);
    assert.equal(interpretActionResult('enabled'), true);
    assert.equal(interpretActionResult('failed to toggle'), false);
});
