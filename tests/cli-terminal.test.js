import test from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyProbeError,
    isPermanentProbeError,
    validateOAuthState,
    isAtcHealthPayload,
    isAccountEnabled,
    isAccountUsable,
    pickUsableIndex,
    planToggle,
    applyLoginResult,
    getProxyPort
} from '../src/cli/terminal-manager.js';
import { resolveAccountIndex, activeIndexAfterRemoval } from '../src/cli/safe-fs.js';

const accounts = () => ([
    { email: 'alice@gmail.com', source: 'oauth', refreshToken: 'r1', enabled: true },
    { email: 'bob@gmail.com', source: 'oauth', refreshToken: 'r2', enabled: false },
    { email: 'carol@work.example', source: 'manual', apiKey: 'k3' } // legacy: no enabled
]);

test('resolveAccountIndex - exact index or full email only', () => {
    const list = accounts();
    assert.equal(resolveAccountIndex(list, '1'), 0);
    assert.equal(resolveAccountIndex(list, '3'), 2);
    assert.equal(resolveAccountIndex(list, 'BOB@gmail.com'), 1);
    // Substrings and loose numbers must not match.
    assert.equal(resolveAccountIndex(list, 'gmail.com'), -1);
    assert.equal(resolveAccountIndex(list, 'alice'), -1);
    assert.equal(resolveAccountIndex(list, '1abc'), -1);
    assert.equal(resolveAccountIndex(list, '2.9'), -1);
    assert.equal(resolveAccountIndex(list, '0'), -1);
    assert.equal(resolveAccountIndex(list, '4'), -1);
    assert.equal(resolveAccountIndex(list, ''), -1);
    assert.equal(resolveAccountIndex(list, null), -1);
});

test('activeIndexAfterRemoval - keeps pointing at the same account', () => {
    assert.equal(activeIndexAfterRemoval(2, 0, 2), 1); // removed before active
    assert.equal(activeIndexAfterRemoval(0, 2, 2), 0); // removed after active
    assert.equal(activeIndexAfterRemoval(2, 2, 2), 1); // removed active (last)
    assert.equal(activeIndexAfterRemoval(1, 1, 2), 1); // removed active (middle)
    assert.equal(activeIndexAfterRemoval(0, 0, 0), 0); // pool empty
});

test('classifyProbeError - transient failures are not auth failures', () => {
    for (const code of ['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT']) {
        const err = new Error(`getaddrinfo ${code} oauth2.googleapis.com`);
        err.code = code;
        assert.equal(classifyProbeError(err), 'transient', code);
    }
    assert.equal(classifyProbeError(new Error('fetch failed')), 'transient');
    assert.equal(classifyProbeError(new Error('Request failed with status 429')), 'transient');
    assert.equal(classifyProbeError(new Error('upstream 503 Service Unavailable')), 'transient');
    const e500 = new Error('boom'); e500.status = 500;
    assert.equal(classifyProbeError(e500), 'transient');
});

test('classifyProbeError - real auth failures', () => {
    assert.equal(classifyProbeError(new Error('Token refresh failed: {"error":"invalid_grant"}')), 'auth');
    assert.equal(classifyProbeError(new Error('Failed to get user info: 401')), 'auth');
    assert.equal(classifyProbeError(new Error('VALIDATION_REQUIRED: verify')), 'auth');
    assert.equal(classifyProbeError(new Error('ACCOUNT_BANNED: tos')), 'auth');
    const e403 = new Error('403 validation required'); e403.status = 403;
    assert.equal(classifyProbeError(e403), 'auth');
    assert.equal(classifyProbeError(new Error('something entirely different')), 'unknown');
    assert.equal(classifyProbeError(null), 'unknown');
});

test('isPermanentProbeError - only invalid_grant is permanent', () => {
    const perm = new Error('Token refresh failed'); perm.permanent = true; perm.code = 'invalid_grant';
    assert.equal(isPermanentProbeError(perm), true);
    assert.equal(isPermanentProbeError(new Error('{"error":"invalid_grant"}')), true);
    const byCode = new Error('nope'); byCode.code = 'invalid_grant';
    assert.equal(isPermanentProbeError(byCode), true);
    // Auth-looking but not permanent: must not mark invalid from a probe.
    assert.equal(isPermanentProbeError(new Error('Failed to get user info: 401')), false);
    assert.equal(isPermanentProbeError(new Error('VALIDATION_REQUIRED: verify')), false);
    assert.equal(isPermanentProbeError(new Error('invalid_client: bad secret')), false);
    const e500 = new Error('boom'); e500.status = 500; e500.permanent = false;
    assert.equal(isPermanentProbeError(e500), false);
    assert.equal(isPermanentProbeError(null), false);
});

test('validateOAuthState - requires matching state', () => {
    assert.equal(validateOAuthState('abc', 'abc'), true);
    assert.throws(() => validateOAuthState('xyz', 'abc'), /State mismatch/);
    assert.throws(() => validateOAuthState(null, 'abc'), /Missing OAuth state/);
    assert.throws(() => validateOAuthState('', 'abc'), /Missing OAuth state/);
});

test('isAtcHealthPayload - requires pid plus capabilities/counts', () => {
    assert.equal(isAtcHealthPayload({
        status: 'ok', pid: 123, capabilities: ['isolated-tls']
    }), true);
    assert.equal(isAtcHealthPayload({
        status: 'ok', pid: 123, counts: { total: 2 }
    }), true);
    assert.equal(isAtcHealthPayload({ status: 'ok', timestamp: 'x' }), false);
    assert.equal(isAtcHealthPayload({ status: 'ok', pid: '123', capabilities: ['x'] }), false);
    assert.equal(isAtcHealthPayload({ hello: 'world' }), false);
    assert.equal(isAtcHealthPayload(null), false);
});

test('enabled semantics - legacy account without enabled is enabled', () => {
    assert.equal(isAccountEnabled({}), true);
    assert.equal(isAccountEnabled({ enabled: false }), false);
    assert.equal(isAccountUsable({ isInvalid: true }), false);
    assert.equal(pickUsableIndex(accounts(), 0), 2); // bob disabled, carol usable
    assert.equal(pickUsableIndex([{ enabled: false }], -1), -1);
});

test('planToggle - disabling active moves to usable account or warns', () => {
    const list = accounts();
    const moved = planToggle(list, 0, 0);
    assert.equal(moved.enabled, false);
    assert.equal(moved.activeIndex, 2);
    assert.equal(moved.warning, null);

    const lonely = [{ email: 'a@x', enabled: true }, { email: 'b@x', enabled: false }];
    const warned = planToggle(lonely, 0, 0);
    assert.equal(warned.enabled, false);
    assert.match(warned.warning, /No other usable/);

    const enabling = planToggle(list, 1, 0);
    assert.equal(enabling.enabled, true);
    assert.equal(enabling.activeIndex, 0);
});

test('applyLoginResult - targetEmail mismatch saves nothing', () => {
    const list = accounts();
    const res = applyLoginResult(list,
        { email: 'mallory@gmail.com', refreshToken: 'new' },
        { targetEmail: 'alice@gmail.com', targetExisted: true });
    assert.equal(res.ok, false);
    assert.match(res.error, /NOT saved/);
    assert.equal(list[0].refreshToken, 'r1'); // input untouched
});

test('applyLoginResult - re-login updates in place and keeps disabled state', () => {
    const list = accounts();
    list[1].isInvalid = true;
    list[1].verifyUrl = 'https://example.com/verify';
    const res = applyLoginResult(list,
        { email: 'BOB@gmail.com', refreshToken: 'fresh' },
        { targetEmail: 'bob@gmail.com', targetExisted: true });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'updated');
    assert.equal(res.enabled, false); // not silently re-enabled
    assert.equal(res.accounts.length, 3);
    assert.equal(res.accounts[1].refreshToken, 'fresh');
    assert.equal(res.accounts[1].isInvalid, false);
    assert.equal(res.accounts[1].verifyUrl, null);
    assert.equal(list[1].refreshToken, 'r2'); // pure: input not mutated
});

test('applyLoginResult - explicit confirmation may re-enable', () => {
    const res = applyLoginResult(accounts(),
        { email: 'bob@gmail.com', refreshToken: 'fresh' },
        { enableExisting: true });
    assert.equal(res.ok, true);
    assert.equal(res.enabled, true);
});

test('applyLoginResult - new account, MAX_ACCOUNTS, deleted target', () => {
    const added = applyLoginResult(accounts(),
        { email: 'dave@gmail.com', refreshToken: 'r4' }, {});
    assert.equal(added.ok, true);
    assert.equal(added.action, 'added');
    assert.equal(added.accounts.length, 4);
    assert.equal(added.accounts[3].enabled, true);

    const full = applyLoginResult(accounts(),
        { email: 'dave@gmail.com', refreshToken: 'r4' }, { maxAccounts: 3 });
    assert.equal(full.ok, false);
    assert.match(full.error, /Maximum of 3/);
    // ...but updating an existing account at the cap is fine.
    const updateAtCap = applyLoginResult(accounts(),
        { email: 'alice@gmail.com', refreshToken: 'r9' }, { maxAccounts: 3 });
    assert.equal(updateAtCap.ok, true);

    const deleted = applyLoginResult(accounts(),
        { email: 'gone@gmail.com', refreshToken: 'r5' },
        { targetEmail: 'gone@gmail.com', targetExisted: true });
    assert.equal(deleted.ok, false);
    assert.match(deleted.error, /removed while login/);
});

test('getProxyPort - invalid ATC_PORT falls back to 43128', () => {
    const prev = process.env.ATC_PORT;
    try {
        process.env.ATC_PORT = '99999';
        assert.equal(getProxyPort(), 43128);
        process.env.ATC_PORT = 'not-a-port';
        assert.equal(getProxyPort(), 43128);
        process.env.ATC_PORT = '45678';
        assert.equal(getProxyPort(), 45678);
    } finally {
        if (prev === undefined) delete process.env.ATC_PORT;
        else process.env.ATC_PORT = prev;
    }
});
