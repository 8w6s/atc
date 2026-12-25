import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate HOME/config and provide OAuth client config before importing modules.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-auth-test-'));
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';

let credentials;
let onboarding;
let tokenExtractor;

before(async () => {
    credentials = await import('../src/account-manager/credentials.js');
    onboarding = await import('../src/account-manager/onboarding.js');
    tokenExtractor = await import('../src/auth/token-extractor.js');
});

function jsonResponse(status, body) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function oauthAccount(overrides = {}) {
    return {
        email: 'user@example.com',
        source: 'oauth',
        refreshToken: 'rt-1',
        isInvalid: false,
        invalidReason: null,
        ...overrides,
    };
}

test('transient refresh failures (500/429/invalid_client/network) do not mark invalid', async () => {
    const scenarios = [
        async () => jsonResponse(500, { error: 'server_error' }),
        async () => jsonResponse(429, { error: 'rate_limit_exceeded' }),
        async () => jsonResponse(401, { error: 'invalid_client' }),
        async () => {
            const cause = Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
            throw Object.assign(new TypeError('fetch failed'), { cause });
        },
    ];
    for (const fetchImpl of scenarios) {
        const account = oauthAccount();
        const cache = new Map();
        let invalidCalls = 0;
        let saveCalls = 0;
        await assert.rejects(
            credentials.getTokenForAccount(
                account, cache,
                () => { invalidCalls++; },
                async () => { saveCalls++; },
                { fetchImpl }
            ),
            (err) => {
                assert.equal(err.permanent, false);
                assert.match(err.message, /AUTH_(NETWORK|TRANSIENT)_ERROR/);
                assert.doesNotMatch(err.message, /AUTH_INVALID/);
                return true;
            }
        );
        assert.equal(invalidCalls, 0, 'onInvalid must not be called for transient errors');
        assert.equal(saveCalls, 0, 'nothing may be persisted for transient errors');
        assert.equal(account.isInvalid, false);
        assert.equal(cache.size, 0);
    }
});

test('invalid_grant marks invalid exactly once and throws AUTH_INVALID', async () => {
    const account = oauthAccount();
    const invalid = [];
    await assert.rejects(
        credentials.getTokenForAccount(
            account, new Map(),
            (email, reason) => invalid.push([email, reason]),
            async () => {},
            { fetchImpl: async () => jsonResponse(400, { error: 'invalid_grant', error_description: 'revoked' }) }
        ),
        (err) => {
            assert.equal(err.code, 'invalid_grant');
            assert.equal(err.permanent, true);
            assert.match(err.message, /^AUTH_INVALID:/);
            return true;
        }
    );
    assert.equal(invalid.length, 1);
    assert.equal(invalid[0][0], 'user@example.com');
    assert.match(invalid[0][1], /invalid_grant/);
});

test('account invalid due to invalid_client can refresh again after config fix', async () => {
    const account = oauthAccount({
        isInvalid: true,
        invalidReason: 'Token refresh failed: invalid_client (HTTP 401)',
    });
    let saveCalls = 0;
    const token = await credentials.getTokenForAccount(
        account, new Map(),
        () => { throw new Error('onInvalid must not be called'); },
        async () => { saveCalls++; },
        { fetchImpl: async () => jsonResponse(200, { access_token: 'at-new', expires_in: 3600 }) }
    );
    assert.equal(token, 'at-new');
    assert.equal(account.isInvalid, false);
    assert.equal(account.invalidReason, null);
    assert.equal(saveCalls, 1, 'cleared invalid state must be persisted');
});

test('account invalid due to invalid_grant stays blocked by safety shield', async () => {
    const account = oauthAccount({
        isInvalid: true,
        invalidReason: 'Token refresh failed: invalid_grant: revoked (HTTP 400)',
    });
    let fetchCalls = 0;
    await assert.rejects(
        credentials.getTokenForAccount(account, new Map(), null, null, {
            fetchImpl: async () => { fetchCalls++; return jsonResponse(200, { access_token: 'x' }); },
        }),
        /SAFETY SHIELD/
    );
    assert.equal(fetchCalls, 0);
});

test('concurrent refreshes for one account hit the token endpoint once', async () => {
    const account = oauthAccount();
    const cache = new Map();
    let fetchCalls = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const fetchImpl = async () => {
        fetchCalls++;
        await gate;
        return jsonResponse(200, { access_token: 'at-shared', expires_in: 3600 });
    };
    const pending = Array.from({ length: 5 }, () =>
        credentials.getTokenForAccount(account, cache, null, null, { fetchImpl }));
    release();
    const tokens = await Promise.all(pending);
    assert.deepEqual(tokens, Array(5).fill('at-shared'));
    assert.equal(fetchCalls, 1);
});

test('cache TTL follows expires_in, not a fixed interval', async () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
        // Short-lived token: expires_in=120 -> TTL 60s (120 - 60 safety).
        const shortAccount = oauthAccount({ email: 'short@example.com' });
        const shortCache = new Map();
        let shortCalls = 0;
        const shortFetch = async () => {
            shortCalls++;
            return jsonResponse(200, { access_token: `at-${shortCalls}`, expires_in: 120 });
        };
        assert.equal(await credentials.getTokenForAccount(shortAccount, shortCache, null, null, { fetchImpl: shortFetch }), 'at-1');
        now += 30 * 1000;
        assert.equal(await credentials.getTokenForAccount(shortAccount, shortCache, null, null, { fetchImpl: shortFetch }), 'at-1');
        assert.equal(shortCalls, 1);
        now += 31 * 1000; // 61s after issue: past the 60s TTL
        assert.equal(await credentials.getTokenForAccount(shortAccount, shortCache, null, null, { fetchImpl: shortFetch }), 'at-2');
        assert.equal(shortCalls, 2);

        // Long-lived token stays cached well past the old fixed 5-minute TTL.
        const longAccount = oauthAccount({ email: 'long@example.com' });
        const longCache = new Map();
        let longCalls = 0;
        const longFetch = async () => {
            longCalls++;
            return jsonResponse(200, { access_token: 'at-long', expires_in: 3600 });
        };
        await credentials.getTokenForAccount(longAccount, longCache, null, null, { fetchImpl: longFetch });
        now += 10 * 60 * 1000;
        assert.equal(await credentials.getTokenForAccount(longAccount, longCache, null, null, { fetchImpl: longFetch }), 'at-long');
        assert.equal(longCalls, 1);
    } finally {
        Date.now = realNow;
    }
});

test('empty/undefined tokens are never cached', async () => {
    const account = oauthAccount();
    const cache = new Map([['user@example.com', { token: '', extractedAt: Date.now(), expiresAt: Date.now() + 60000 }]]);
    const token = await credentials.getTokenForAccount(account, cache, null, null, {
        fetchImpl: async () => jsonResponse(200, { access_token: 'at-real', expires_in: 3600 }),
    });
    assert.equal(token, 'at-real');
    assert.equal(cache.get('user@example.com').token, 'at-real');
});

test('rotated refresh token is persisted via onSave, preserving project segments', async () => {
    const account = oauthAccount({ refreshToken: 'rt-old|proj-1|managed-1' });
    let savedRefreshToken = null;
    const token = await credentials.getTokenForAccount(
        account, new Map(), null,
        async () => { savedRefreshToken = account.refreshToken; },
        { fetchImpl: async () => jsonResponse(200, { access_token: 'at', refresh_token: 'rt-new', expires_in: 3600 }) }
    );
    assert.equal(token, 'at');
    assert.equal(account.refreshToken, 'rt-new|proj-1|managed-1');
    assert.equal(savedRefreshToken, 'rt-new|proj-1|managed-1');
});

test('onSave failure propagates instead of being swallowed', async () => {
    const account = oauthAccount({ refreshToken: 'rt-old|proj|managed' });
    const cache = new Map();
    await assert.rejects(
        credentials.getTokenForAccount(
            account, cache, null,
            async () => { throw new Error('disk full'); },
            { fetchImpl: async () => jsonResponse(200, { access_token: 'at', refresh_token: 'rt-new', expires_in: 3600 }) }
        ),
        /disk full/
    );
    assert.equal(cache.size, 0, 'token must not be cached when persistence failed');
});

test('discoverProject: daily 200 without project falls through to prod, known tier wins', async () => {
    const fetchImpl = async (url) => {
        if (url.includes('daily-')) return jsonResponse(200, { allowedTiers: [{ id: 'free-tier', isDefault: true }] });
        return jsonResponse(200, {
            cloudaicompanionProject: 'prod-project',
            paidTier: { id: 'g1-pro-tier' },
        });
    };
    const { project, subscription } = await credentials.discoverProject('at', undefined, 'user@example.com', { fetchImpl });
    assert.equal(project, 'prod-project');
    assert.equal(subscription.tier, 'pro');
});

test('discoverProject: daily 401/403 falls through to prod', async () => {
    for (const status of [400, 401, 403]) {
        const fetchImpl = async (url) => {
            if (url.includes('daily-')) return jsonResponse(status, { error: { status: 'PERMISSION_DENIED' } });
            return jsonResponse(200, { cloudaicompanionProject: { id: 'prod-project' } });
        };
        const { project } = await credentials.discoverProject('at', undefined, null, { fetchImpl });
        assert.equal(project, 'prod-project', `daily ${status} must fall through`);
    }
});

test('getProjectForAccount: unknown tier does not overwrite a known subscription', async () => {
    const account = oauthAccount({
        refreshToken: 'rt-only',
        subscription: { tier: 'pro', projectId: 'p', detectedAt: '2026-01-01T00:00:00.000Z' },
    });
    const fetchImpl = async () => jsonResponse(200, { cloudaicompanionProject: 'discovered-project' });
    const project = await credentials.getProjectForAccount(account, 'at', new Map(), async () => {}, { fetchImpl });
    assert.equal(project, 'discovered-project');
    assert.equal(account.subscription.tier, 'pro');
});

test('getProjectForAccount: onSave failure propagates', async () => {
    const account = oauthAccount({ refreshToken: 'rt-only' });
    const fetchImpl = async () => jsonResponse(200, {
        cloudaicompanionProject: 'discovered-project',
        paidTier: { id: 'g1-pro-tier' },
    });
    await assert.rejects(
        credentials.getProjectForAccount(account, 'at', new Map(), async () => { throw new Error('read-only fs'); }, { fetchImpl }),
        /read-only fs/
    );
});

test('onboardUser: daily 403 and done-without-project fall through to prod', async () => {
    const forbiddenThenOk = async (url) => {
        if (url.includes('daily-')) return jsonResponse(403, { error: { status: 'PERMISSION_DENIED' } });
        return jsonResponse(200, { done: true, response: { cloudaicompanionProject: { id: 'managed-prod' } } });
    };
    assert.equal(
        await onboarding.onboardUser('at', 'free-tier', undefined, 2, 1, { fetchImpl: forbiddenThenOk }),
        'managed-prod'
    );

    const doneNoProjectThenOk = async (url) => {
        if (url.includes('daily-')) return jsonResponse(200, { done: true, response: {} });
        return jsonResponse(200, { done: true, response: { cloudaicompanionProject: { id: 'managed-prod-2' } } });
    };
    assert.equal(
        await onboarding.onboardUser('at', 'free-tier', undefined, 2, 1, { fetchImpl: doneNoProjectThenOk }),
        'managed-prod-2'
    );

    let calls = 0;
    const invalidGrant = async () => { calls++; return jsonResponse(400, { error: 'invalid_grant' }); };
    assert.equal(await onboarding.onboardUser('at', 'free-tier', undefined, 2, 1, { fetchImpl: invalidGrant }), null);
    assert.equal(calls, 1);
});

function chatParamsHtml(apiKey) {
    const encoded = Buffer.from(JSON.stringify({ apiKey }), 'utf-8').toString('base64');
    return `<html><script>window.chatParams = '${encoded}'</script></html>`;
}

test('token-extractor: stale extraction finishing after forceRefresh does not overwrite cache', async () => {
    const noDb = () => { throw new Error('no db'); };
    let releaseStale;
    const staleGate = new Promise((r) => { releaseStale = r; });
    let fetchCalls = 0;
    const fetchImpl = async () => {
        fetchCalls++;
        if (fetchCalls === 1) {
            await staleGate;
            return new Response(chatParamsHtml('stale-token'), { status: 200 });
        }
        return new Response(chatParamsHtml('fresh-token'), { status: 200 });
    };

    const stalePromise = tokenExtractor.getToken({ fetchImpl, getAuthStatusImpl: noDb });
    // Let the first extraction reach the fetch.
    await new Promise((r) => setTimeout(r, 20));
    const fresh = await tokenExtractor.forceRefresh({ fetchImpl, getAuthStatusImpl: noDb });
    assert.equal(fresh, 'fresh-token');

    releaseStale();
    const staleResult = await stalePromise;
    assert.equal(staleResult, 'fresh-token', 'stale caller should observe the newer token');

    // Cache still holds the fresh token: no further fetch needed.
    const cached = await tokenExtractor.getToken({ fetchImpl, getAuthStatusImpl: noDb });
    assert.equal(cached, 'fresh-token');
    assert.equal(fetchCalls, 2);
});

test('token-extractor: HTML fetch times out instead of hanging', async () => {
    const noDb = () => { throw new Error('no db'); };
    const hangingFetch = (url, options) => new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => {
            reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        });
    });
    await assert.rejects(
        tokenExtractor.forceRefresh({ fetchImpl: hangingFetch, getAuthStatusImpl: noDb, timeoutMs: 30 }),
        /Timed out after 30ms/
    );
});
