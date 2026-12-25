import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

// Isolate HOME before importing server.js: importing it constructs an
// AccountManager and loads config from disk (but does not initialize the
// account pool or touch the network until a request needs it).
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-server-test-'));
delete process.env.ATC_HOST;
delete process.env.ATC_PORT;

const {
    default: app,
    validateMessagesRequest,
    controlRequestBlockReason,
    apiKeyRequired,
    isLoopbackHostname,
    isLoopbackBindHost,
    pinnedAccountFromBinding,
    parseError,
    errorMessageOf,
    diagnoseNoAccounts,
    createCollectionCoalescer,
    parseStrategyOverride
} = await import('../src/server.js');
const { config } = await import('../src/config.js');

const validBody = () => ({
    model: 'claude-sonnet-4-6',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 1024,
    stream: false
});

test('validateMessagesRequest accepts a well-formed request', () => {
    assert.equal(validateMessagesRequest(validBody()), null);
    assert.equal(validateMessagesRequest({
        model: 'gemini-3.8-flash-high',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }]
    }), null);
});

test('validateMessagesRequest rejects malformed input with a message', () => {
    const cases = [
        [null, /JSON object/],
        [[], /JSON object/],
        ['nope', /JSON object/],
        [{ messages: [{ role: 'user', content: 'hi' }] }, /model/],
        [{ model: '', messages: [{ role: 'user', content: 'hi' }] }, /model/],
        [{ model: 42, messages: [{ role: 'user', content: 'hi' }] }, /model/],
        [{ model: 'm' }, /messages/],
        [{ model: 'm', messages: [] }, /messages/],
        [{ model: 'm', messages: 'hi' }, /messages/],
        [{ model: 'm', messages: [null] }, /messages\[0\]/],
        [{ model: 'm', messages: [{ content: 'hi' }] }, /role/],
        [{ model: 'm', messages: [{ role: 'user' }] }, /content/],
        [{ model: 'm', messages: [{ role: 'user', content: [] }] }, /content/],
        [{ model: 'm', messages: [{ role: 'user', content: [null] }] }, /content\[0\]/],
        [{ model: 'm', messages: [{ role: 'user', content: [{ text: 'hi' }] }] }, /type/],
        [{ ...validBody(), max_tokens: 0 }, /max_tokens/],
        [{ ...validBody(), max_tokens: -5 }, /max_tokens/],
        [{ ...validBody(), max_tokens: 1.5 }, /max_tokens/],
        [{ ...validBody(), max_tokens: '1024' }, /max_tokens/],
        [{ ...validBody(), stream: 'yes' }, /stream/],
        [{ ...validBody(), stream: 1 }, /stream/]
    ];
    for (const [body, pattern] of cases) {
        assert.match(validateMessagesRequest(body) || '', pattern, JSON.stringify(body));
    }
});

function fakeReq({ remoteAddress = '127.0.0.1', headers = {} } = {}) {
    return { socket: { remoteAddress }, headers };
}

test('control endpoints: local CLI without Origin is allowed', () => {
    assert.equal(controlRequestBlockReason(fakeReq({ headers: { host: '127.0.0.1:43128' } }), {}), null);
    assert.equal(controlRequestBlockReason(fakeReq({ headers: { host: 'localhost:43128' } }), {}), null);
    assert.equal(controlRequestBlockReason(fakeReq({ headers: {} }), {}), null);
    assert.equal(
        controlRequestBlockReason(fakeReq({ headers: { host: '[::1]:43128', origin: 'http://localhost:3000' } }), {}),
        null
    );
});

test('control endpoints: cross-origin browser requests are blocked (CSRF)', () => {
    assert.equal(
        controlRequestBlockReason(fakeReq({ headers: { host: '127.0.0.1:43128', origin: 'https://evil.example' } }), {}),
        'cross-origin'
    );
    assert.equal(
        controlRequestBlockReason(fakeReq({ headers: { host: '127.0.0.1:43128', origin: 'null' } }), {}),
        'cross-origin'
    );
    assert.equal(
        controlRequestBlockReason(fakeReq({ headers: { host: '127.0.0.1:43128', referer: 'https://evil.example/page' } }), {}),
        'cross-origin-referer'
    );
    assert.equal(
        controlRequestBlockReason(fakeReq({ headers: { host: '127.0.0.1:43128', 'sec-fetch-site': 'cross-site' } }), {}),
        'cross-site-fetch'
    );
});

test('control endpoints: non-loopback Host is blocked (DNS rebinding)', () => {
    assert.equal(
        controlRequestBlockReason(fakeReq({ headers: { host: 'evil.example:43128' } }), {}),
        'non-loopback-host'
    );
    assert.equal(
        controlRequestBlockReason(fakeReq({ headers: { host: '192.168.1.10:43128' } }), {}),
        'non-loopback-host'
    );
});

test('control endpoints: non-loopback socket needs a valid apiKey', () => {
    const cfg = { apiKey: 'secret-key' };
    assert.equal(
        controlRequestBlockReason(fakeReq({ remoteAddress: '192.168.1.5', headers: { host: '192.168.1.10:43128' } }), cfg),
        'not-loopback'
    );
    assert.equal(
        controlRequestBlockReason(fakeReq({
            remoteAddress: '192.168.1.5',
            headers: { host: '192.168.1.10:43128', authorization: 'Bearer secret-key' }
        }), cfg),
        null
    );
    assert.equal(
        controlRequestBlockReason(fakeReq({
            remoteAddress: '192.168.1.5',
            headers: { host: '192.168.1.10:43128', 'x-api-key': 'wrong' }
        }), cfg),
        'not-loopback'
    );
});

test('apiKeyRequired: non-loopback bind always requires a key', () => {
    assert.equal(apiKeyRequired({ bindHost: '0.0.0.0', apiKey: '' }), true);
    assert.equal(apiKeyRequired({ bindHost: '192.168.1.10', apiKey: '', nodeEnv: 'development' }), true);
    assert.equal(apiKeyRequired({ bindHost: '::', apiKey: '', allowNoApiKey: 'true' }), true);
    assert.equal(apiKeyRequired({ bindHost: '0.0.0.0', apiKey: 'k' }), false);
    assert.equal(apiKeyRequired({ bindHost: '127.0.0.1', apiKey: '' }), false);
    assert.equal(apiKeyRequired({ bindHost: 'localhost', apiKey: '', nodeEnv: 'production' }), true);
    assert.equal(apiKeyRequired({ bindHost: '127.0.0.1', apiKey: '', nodeEnv: 'production', allowNoApiKey: 'true' }), false);
});

test('loopback hostname helpers', () => {
    for (const h of ['localhost', '127.0.0.1', '127.5.0.9', '::1', '[::1]', '::ffff:127.0.0.1']) {
        assert.equal(isLoopbackHostname(h), true, h);
    }
    for (const h of ['0.0.0.0', '192.168.1.1', 'evil.example', '128.0.0.1', '', null]) {
        assert.equal(isLoopbackHostname(h), false, String(h));
    }
    assert.equal(isLoopbackBindHost(undefined), true);
    assert.equal(isLoopbackBindHost('0.0.0.0'), false);
});

test('pinnedAccountFromBinding wires valid bindings and drops invalid ones', () => {
    assert.deepEqual(
        pinnedAccountFromBinding({ accountEmail: 'a@example.com', accountIndex: 2 }),
        { email: 'a@example.com', index: 2 }
    );
    assert.deepEqual(
        pinnedAccountFromBinding({ accountEmail: 'a@example.com', accountIndex: null }),
        { email: 'a@example.com', index: null }
    );
    assert.deepEqual(
        pinnedAccountFromBinding({ accountEmail: null, accountIndex: 1 }),
        { email: null, index: 1 }
    );
    assert.equal(pinnedAccountFromBinding(null), null);
    assert.equal(pinnedAccountFromBinding({}), null);
    assert.equal(pinnedAccountFromBinding({ accountEmail: '', accountIndex: 0 }), null);
    assert.equal(pinnedAccountFromBinding({ accountEmail: 42, accountIndex: 'x' }), null);
});

test('parseError classifies by status code, not message substrings', () => {
    const withStatus = (status, message) => Object.assign(new Error(message), { status });
    assert.equal(parseError(withStatus(404, 'model not found, 4000 tokens')).statusCode, 404);
    assert.equal(parseError(withStatus(400, 'bad request')).errorType, 'invalid_request_error');
    assert.equal(parseError(withStatus(401, 'nope')).errorType, 'authentication_error');
    assert.equal(parseError(withStatus(429, 'slow down')).errorType, 'rate_limit_error');
    assert.equal(parseError(withStatus(503, 'upstream down')).statusCode, 503);
    assert.equal(parseError({ statusCode: 403, message: 'denied' }).statusCode, 403);

    // Numbers inside a message are not a status.
    assert.equal(parseError(new Error('prompt has 4000 tokens, limit 401000')).statusCode, 500);
    assert.equal(parseError(new Error('saw 4294967295 bytes')).statusCode, 500);
});

test('parseError handles anchored internal prefixes and non-Error throws', () => {
    assert.equal(parseError(new Error('QUOTA_EXHAUSTED: {}')).statusCode, 429);
    assert.equal(parseError(new Error('RESOURCE_EXHAUSTED: Rate limited on gemini-x. Quota will reset after 1h2m3s')).statusCode, 429);
    assert.equal(parseError(new Error('CAPACITY_EXHAUSTED: {}')).statusCode, 503);
    assert.equal(parseError(new Error('invalid_request_error: bad model')).statusCode, 400);
    const permanent = parseError(new Error('AUTH_INVALID_PERMANENT: revoked'));
    assert.equal(permanent.statusCode, 401);
    assert.equal(permanent.isPermanentAuth, true);
    assert.equal(parseError(new Error('401 AUTH_INVALID during retry: x')).statusCode, 401);
    assert.equal(parseError(new Error('No accounts available')).statusCode, 503);

    assert.equal(parseError(null).statusCode, 500);
    assert.equal(parseError(undefined).errorMessage, 'Unknown error');
    assert.equal(parseError('plain string failure').errorMessage, 'plain string failure');
    assert.equal(parseError({}).statusCode, 500);
    assert.equal(errorMessageOf(null), 'Unknown error');
    assert.equal(errorMessageOf('x'), 'x');
});

test('diagnoseNoAccounts names the structural cause', () => {
    assert.equal(diagnoseNoAccounts([]).reason, 'none-configured');
    assert.equal(diagnoseNoAccounts([{ email: 'a', enabled: false }]).reason, 'all-disabled');
    assert.equal(diagnoseNoAccounts([{ email: 'a', isInvalid: true }]).reason, 'all-invalid');
    assert.equal(diagnoseNoAccounts([{ email: 'a' }]), null);
    assert.equal(diagnoseNoAccounts([{ email: 'a', enabled: false }, { email: 'b' }]), null);
});

test('parseStrategyOverride validates against known strategies', () => {
    assert.equal(parseStrategyOverride(['--strategy=sticky'], []), 'sticky');
    assert.equal(parseStrategyOverride(['--strategy', 'round-robin'], []), 'round-robin');
    assert.equal(parseStrategyOverride([], []), null);
    let invalid = null;
    assert.equal(parseStrategyOverride(['--strategy=banana'], [], (v) => { invalid = v; }), null);
    assert.equal(invalid, 'banana');
});

test('collection coalescer: refresh during a run queues a fresh run', async () => {
    let runs = 0;
    const gates = [];
    const schedule = createCollectionCoalescer(async (flags) => {
        const run = ++runs;
        await new Promise((resolve) => gates.push(resolve));
        return { run, flags };
    });

    const first = schedule({ forceLive: false });
    const joined = schedule({ forceLive: false });
    const refreshed = schedule({ forceLive: true });
    const refreshedAgain = schedule({ forceSub: true });

    // Let the first run start, then release it.
    await new Promise((r) => setImmediate(r));
    assert.equal(runs, 1);
    gates.shift()();

    assert.equal((await first).run, 1);
    assert.equal((await joined).run, 1);

    // The refresh callers must not get run 1's (possibly cached) result.
    await new Promise((r) => setImmediate(r));
    assert.equal(runs, 2);
    gates.shift()();
    const fresh = await refreshed;
    assert.equal(fresh.run, 2);
    assert.deepEqual(fresh.flags, { forceLive: true, forceSub: true });
    assert.equal((await refreshedAgain).run, 2);
});

function rawRequest(port, { method = 'POST', path: reqPath, headers = {}, body = '' } = {}) {
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: '127.0.0.1', port, method, path: reqPath, headers },
            (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => resolve({ status: res.statusCode, body: data }));
            }
        );
        req.on('error', reject);
        req.end(body);
    });
}

test('HTTP: validation, CSRF guard, and non-loopback apiKey without upstream', async (t) => {
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    t.after(() => new Promise((resolve) => server.close(resolve)));
    const port = server.address().port;
    const jsonHeaders = { 'content-type': 'application/json', host: `127.0.0.1:${port}` };

    // Malformed shape -> 400 invalid_request_error before any upstream work.
    let res = await rawRequest(port, {
        path: '/v1/messages',
        headers: jsonHeaders,
        body: JSON.stringify({ model: 42, messages: [] })
    });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error.type, 'invalid_request_error');

    res = await rawRequest(port, {
        path: '/v1/messages',
        headers: jsonHeaders,
        body: JSON.stringify({ model: 'claude-sonnet-4-6', messages: [null], max_tokens: -1 })
    });
    assert.equal(res.status, 400);

    // Malformed JSON -> 400 JSON error, not Express HTML.
    res = await rawRequest(port, {
        path: '/v1/messages',
        headers: jsonHeaders,
        body: '{not json'
    });
    assert.equal(res.status, 400);
    assert.equal(JSON.parse(res.body).error.type, 'invalid_request_error');

    // CSRF: cross-origin POST to a control endpoint is blocked...
    res = await rawRequest(port, {
        path: '/api/sessions',
        headers: { ...jsonHeaders, origin: 'https://evil.example' },
        body: JSON.stringify({ uuid: 'test-session-1', accountIndex: 1, accountEmail: 'a@example.com' })
    });
    assert.equal(res.status, 403);

    // ...as is a rebound Host header...
    res = await rawRequest(port, {
        path: '/api/sessions',
        headers: { 'content-type': 'application/json', host: 'evil.example' },
        body: JSON.stringify({ uuid: 'test-session-1', accountIndex: 1, accountEmail: 'a@example.com' })
    });
    assert.equal(res.status, 403);

    // ...while a local CLI-style request (no Origin, loopback Host) works.
    res = await rawRequest(port, {
        path: '/api/sessions',
        headers: jsonHeaders,
        body: JSON.stringify({ uuid: 'test-session-1', accountIndex: 1, accountEmail: 'a@example.com' })
    });
    assert.equal(res.status, 201);
    res = await rawRequest(port, {
        method: 'DELETE',
        path: '/api/sessions/test-session-1',
        headers: jsonHeaders
    });
    assert.equal(res.status, 200);

    // Non-loopback bind without apiKey -> /v1 is 401 even outside production.
    const savedBindHost = config.bindHost;
    const savedApiKey = config.apiKey;
    try {
        config.bindHost = '0.0.0.0';
        config.apiKey = '';
        res = await rawRequest(port, {
            path: '/v1/messages',
            headers: jsonHeaders,
            body: JSON.stringify(validBody())
        });
        assert.equal(res.status, 401);
        assert.equal(JSON.parse(res.body).error.type, 'authentication_error');
    } finally {
        config.bindHost = savedBindHost;
        config.apiKey = savedApiKey;
    }
});
