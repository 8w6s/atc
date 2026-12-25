import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Isolate HOME/config and provide OAuth client config before importing modules.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-auth-test-'));
process.env.GOOGLE_OAUTH_CLIENT_ID = 'test-client-id';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'test-client-secret';

let oauth;

before(async () => {
    oauth = await import('../src/auth/oauth.js');
});

function jsonResponse(status, body) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

function fetchReturning(response) {
    return async () => response;
}

test('refreshAccessToken: invalid_grant is permanent with structured fields', async () => {
    const fetchImpl = fetchReturning(jsonResponse(400, {
        error: 'invalid_grant',
        error_description: 'Token has been expired or revoked.',
    }));
    await assert.rejects(
        oauth.refreshAccessToken('old-refresh|proj|managed', { fetchImpl }),
        (err) => {
            assert.equal(err.code, 'invalid_grant');
            assert.equal(err.status, 400);
            assert.equal(err.permanent, true);
            assert.match(err.message, /invalid_grant/);
            return true;
        }
    );
});

test('refreshAccessToken: invalid_client / 429 / 5xx are NOT permanent', async () => {
    for (const [status, body] of [
        [401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' }],
        [429, { error: 'rate_limit_exceeded' }],
        [500, { error: 'server_error' }],
        [503, {}],
    ]) {
        await assert.rejects(
            oauth.refreshAccessToken('rt', { fetchImpl: fetchReturning(jsonResponse(status, body)) }),
            (err) => {
                assert.equal(err.status, status);
                assert.equal(err.permanent, false, `status ${status} must not be permanent`);
                return true;
            }
        );
    }
});

test('refreshAccessToken: network failure preserves code and is not permanent', async () => {
    const cause = Object.assign(new Error('getaddrinfo ENOTFOUND oauth2.googleapis.com'), { code: 'ENOTFOUND' });
    const fetchImpl = async () => { throw Object.assign(new TypeError('fetch failed'), { cause }); };
    await assert.rejects(
        oauth.refreshAccessToken('rt', { fetchImpl }),
        (err) => {
            assert.equal(err.code, 'ENOTFOUND');
            assert.equal(err.permanent, false);
            return true;
        }
    );
});

test('refreshAccessToken: validates access_token and returns rotated refresh token', async () => {
    await assert.rejects(
        oauth.refreshAccessToken('rt', { fetchImpl: fetchReturning(jsonResponse(200, { expires_in: 3600 })) }),
        /missing a valid access_token/
    );

    const tokens = await oauth.refreshAccessToken('rt|proj|managed', {
        fetchImpl: fetchReturning(jsonResponse(200, {
            access_token: 'at-1',
            refresh_token: 'rt-rotated',
            expires_in: 3599,
        })),
    });
    assert.equal(tokens.accessToken, 'at-1');
    assert.equal(tokens.refreshToken, 'rt-rotated');
    assert.equal(tokens.expiresIn, 3599);
});

test('exchangeCode: requires both access_token and refresh_token', async () => {
    await assert.rejects(
        oauth.exchangeCode('code', 'verifier', null, {
            fetchImpl: fetchReturning(jsonResponse(200, { access_token: 'at', expires_in: 3600 })),
        }),
        /missing a valid refresh_token/
    );
    await assert.rejects(
        oauth.exchangeCode('code', 'verifier', null, {
            fetchImpl: fetchReturning(jsonResponse(200, { refresh_token: 'rt' })),
        }),
        /missing a valid access_token/
    );

    let sentBody;
    const tokens = await oauth.exchangeCode('code', 'verifier', 'http://localhost:51122/oauth-callback', {
        fetchImpl: async (url, options) => {
            sentBody = options.body;
            return jsonResponse(200, { access_token: 'at', refresh_token: 'rt', expires_in: 3600 });
        },
    });
    assert.equal(tokens.refreshToken, 'rt');
    assert.equal(sentBody.get('redirect_uri'), 'http://localhost:51122/oauth-callback');
});

test('getUserEmail: missing email is an error, not undefined', async () => {
    await assert.rejects(
        oauth.getUserEmail('at', { fetchImpl: fetchReturning(jsonResponse(200, { name: 'No Email' })) }),
        /missing a valid email/
    );
    const email = await oauth.getUserEmail('at', {
        fetchImpl: fetchReturning(jsonResponse(200, { email: 'user@example.com' })),
    });
    assert.equal(email, 'user@example.com');
});

test('callback: ?error= with wrong/missing state is ignored, correct code still completes', async () => {
    const { promise, ready, abort } = oauth.startCallbackServer('expected-state', 10000, {
        ports: [0],
        host: '127.0.0.1',
    });
    try {
        const { port } = await ready;
        const base = `http://127.0.0.1:${port}/oauth-callback`;

        const wrongState = await fetch(`${base}?error=access_denied&state=attacker`);
        assert.equal(wrongState.status, 400);
        await wrongState.text();

        const missingState = await fetch(`${base}?error=access_denied`);
        assert.equal(missingState.status, 400);
        await missingState.text();

        const wrongCode = await fetch(`${base}?code=evil&state=attacker`);
        assert.equal(wrongCode.status, 400);
        await wrongCode.text();

        // Promise must still be pending after those requests.
        const settled = await Promise.race([
            promise.then(() => 'resolved', () => 'rejected'),
            new Promise((r) => setTimeout(() => r('pending'), 100)),
        ]);
        assert.equal(settled, 'pending');

        const ok = await fetch(`${base}?code=real-code&state=expected-state`);
        assert.equal(ok.status, 200);
        await ok.text();
        assert.equal(await promise, 'real-code');
    } finally {
        abort();
    }
});

test('callback: ?error= with correct state rejects', async () => {
    const { promise, ready, abort } = oauth.startCallbackServer('s1', 10000, { ports: [0], host: '127.0.0.1' });
    try {
        const { port } = await ready;
        const res = await fetch(`http://127.0.0.1:${port}/oauth-callback?error=access_denied&state=s1`);
        assert.equal(res.status, 400);
        await res.text();
        await assert.rejects(promise, (err) => err.code === 'access_denied');
    } finally {
        abort();
    }
});

test('callback: abort() settles the promise and closes the server', async () => {
    const { promise, ready, abort } = oauth.startCallbackServer('s2', 10000, { ports: [0], host: '127.0.0.1' });
    const { port } = await ready;
    abort();
    await assert.rejects(promise, (err) => err.code === 'oauth_aborted' && /abort/i.test(err.message));
    // Server must no longer accept connections.
    await assert.rejects(fetch(`http://127.0.0.1:${port}/oauth-callback?code=x&state=s2`));
});

test('callback: abort() during bind leaves no live server', async () => {
    // Find a free port first.
    const probe = http.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));

    const { promise, abort } = oauth.startCallbackServer('s3', 10000, { ports: [port], host: '127.0.0.1' });
    abort(); // bind is still in flight
    await assert.rejects(promise, (err) => err.code === 'oauth_aborted');

    // Give the pending listen() a chance to complete; the port must be free.
    await new Promise((r) => setTimeout(r, 150));
    const rebind = http.createServer();
    await new Promise((resolve, reject) => {
        rebind.once('error', reject);
        rebind.listen(port, '127.0.0.1', resolve);
    });
    await new Promise((r) => rebind.close(r));
});

test('prepareOAuthLogin: fallback port is reflected in auth URL redirect_uri', async () => {
    const blocker = http.createServer();
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    const occupiedPort = blocker.address().port;
    try {
        const login = await oauth.prepareOAuthLogin({
            timeoutMs: 10000,
            ports: [occupiedPort, 0],
            host: '127.0.0.1',
        });
        try {
            assert.notEqual(login.port, occupiedPort);
            assert.equal(login.redirectUri, `http://localhost:${login.port}/oauth-callback`);
            const authUrl = new URL(login.url);
            assert.equal(authUrl.searchParams.get('redirect_uri'), login.redirectUri);
            assert.equal(authUrl.searchParams.get('state'), login.state);

            const res = await fetch(`http://127.0.0.1:${login.port}/oauth-callback?code=abc&state=${login.state}`);
            assert.equal(res.status, 200);
            await res.text();
            assert.equal(await login.promise, 'abc');
        } finally {
            login.abort();
        }
    } finally {
        await new Promise((r) => blocker.close(r));
    }
});

test('discoverProjectId: daily 200 without project falls through to prod', async () => {
    const calls = [];
    const fetchImpl = async (url) => {
        calls.push(url);
        if (url.includes('daily-')) return jsonResponse(200, { allowedTiers: [{ id: 'free-tier', isDefault: true }] });
        return jsonResponse(200, { cloudaicompanionProject: 'prod-project' });
    };
    const project = await oauth.discoverProjectId('at', { fetchImpl });
    assert.equal(project, 'prod-project');
    assert.equal(calls.length, 2);
});

test('discoverProjectId: daily 403 falls through to prod; invalid_grant stops early', async () => {
    let calls = 0;
    const fetchImpl = async (url) => {
        calls++;
        if (url.includes('daily-')) return jsonResponse(403, { error: { status: 'PERMISSION_DENIED' } });
        return jsonResponse(200, { cloudaicompanionProject: { id: 'prod-2' } });
    };
    assert.equal(await oauth.discoverProjectId('at', { fetchImpl }), 'prod-2');
    assert.equal(calls, 2);

    calls = 0;
    const invalidGrantFetch = async () => {
        calls++;
        return jsonResponse(400, { error: 'invalid_grant' });
    };
    assert.equal(await oauth.discoverProjectId('at', { fetchImpl: invalidGrantFetch }), null);
    assert.equal(calls, 1);
});
