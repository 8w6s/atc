/**
 * Regression tests for src/errors.js helpers (null-safety) and
 * src/fallback-config.js (Object.hasOwn semantics).
 * HOME is redirected before importing fallback-config (which pulls in
 * constants -> config) so the real ~/.config/atc is never touched.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-errors-home-'));

let errors;
let fallback;

before(async () => {
    errors = await import('../src/errors.js');
    fallback = await import('../src/fallback-config.js');
});

const helpers = [
    'isRateLimitError',
    'isAuthError',
    'isAccountForbiddenError',
    'isCapacityExhaustedError',
    'isEmptyResponseError'
];

test('error helpers are null-safe for any thrown value', () => {
    const junk = [null, undefined, 0, 42, true, {}, [], Object.create(null), Symbol('x'), () => {}];
    for (const name of helpers) {
        for (const value of junk) {
            assert.equal(errors[name](value), false, `${name}(${typeof value})`);
        }
    }
    // Hostile getter must not crash the helper.
    const hostile = {};
    Object.defineProperty(hostile, 'message', { get() { throw new Error('boom'); } });
    for (const name of helpers) {
        assert.equal(errors[name](hostile), false, `${name}(hostile)`);
    }
});

test('error helpers classify strings, plain objects and typed errors', () => {
    assert.equal(errors.isRateLimitError('429 RESOURCE_EXHAUSTED'), true);
    assert.equal(errors.isRateLimitError(new Error('rate limit hit')), true);
    assert.equal(errors.isRateLimitError(new errors.RateLimitError('x')), true);
    assert.equal(errors.isRateLimitError({ code: 'RATE_LIMITED' }), true);
    assert.equal(errors.isRateLimitError({ message: 429 }), true);

    assert.equal(errors.isAuthError('invalid_grant'), true);
    assert.equal(errors.isAuthError(new errors.AuthError('x')), true);
    assert.equal(errors.isAuthError(new Error('token refresh failed')), true);

    assert.equal(errors.isAccountForbiddenError('ACCOUNT_FORBIDDEN: nope'), true);
    assert.equal(errors.isAccountForbiddenError(new errors.AccountForbiddenError('x')), true);
    assert.equal(errors.isAccountForbiddenError(new Error('403 forbidden')), false);

    assert.equal(errors.isCapacityExhaustedError('MODEL_CAPACITY_EXHAUSTED'), true);
    assert.equal(errors.isCapacityExhaustedError(new errors.CapacityExhaustedError()), true);

    assert.equal(errors.isEmptyResponseError(new errors.EmptyResponseError()), true);
    assert.equal(errors.isEmptyResponseError({ name: 'EmptyResponseError' }), true);
});

test('hasFallback/getFallbackModel do not match inherited Object properties', () => {
    for (const name of ['toString', 'constructor', '__proto__', 'hasOwnProperty', 'valueOf']) {
        assert.equal(fallback.hasFallback(name), false, name);
        assert.equal(fallback.getFallbackModel(name), null, name);
    }
    for (const junk of [null, undefined, 42, {}, []]) {
        assert.equal(fallback.hasFallback(junk), false);
        assert.equal(fallback.getFallbackModel(junk), null);
    }
    assert.equal(fallback.hasFallback('claude-sonnet-4-6'), true);
    assert.equal(fallback.getFallbackModel('claude-sonnet-4-6'), 'gemini-3-flash');
    assert.equal(fallback.hasFallback('no-such-model'), false);
    assert.equal(fallback.getFallbackModel('no-such-model'), null);
});
