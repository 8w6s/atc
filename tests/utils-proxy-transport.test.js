import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import https from 'https';
import net from 'net';
import { ProxyPoolManager, redactProxyUrl } from '../src/utils/proxy-pool.js';
import { getEnvProxyUrl, shouldBypassProxy } from '../src/utils/env-proxy.js';
import { redactSecrets, logger } from '../src/utils/logger.js';
import { upstreamFetch, clearUpstreamPools } from '../src/utils/upstream-transport.js';
import { config } from '../src/config.js';

// Self-signed test fixture (CN=localhost, SAN 127.0.0.1/localhost), test-only.
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIDJTCCAg2gAwIBAgIUfaA3NtU7Upt4XXKuZRzmbegMX9QwDQYJKoZIhvcNAQEL
BQAwFDESMBAGA1UEAwwJbG9jYWxob3N0MB4XDTI2MTIyNTEwNTUxNFoXDTM2MTIy
MjEwNTUxNFowFDESMBAGA1UEAwwJbG9jYWxob3N0MIIBIjANBgkqhkiG9w0BAQEF
AAOCAQ8AMIIBCgKCAQEAs7UP9CIG5OT+lr3h2PuE6YYc8JkSuoik1TR/rJwRxCMv
IVHUwFrb3WkjN1mvNjNdFvyIZweojlSAUlmZrmdj+kzC400JsFI7NWcUPeHm1bTR
nqK2nK572IFhLFoQV4cXgjCbKp7iiyKcb86cfezL32phxXz01S2mI4szqfYhEU++
4Y0VWNh6VftbEaHkmJ0bG4xSzqxLyOeinvumqOdzsgI5SVl7QFjelzTciofLUNp6
ika5aDf7Q2aACRP4zRWZ0+Vu/JS7z8D+I89rkoHS35iGxoLq67zTPQ3d3Hqu6M9T
CNceArjeTS5neD6t2T+KBNdUMI7J2nv4Zgk2Ujuz/wIDAQABo28wbTAdBgNVHQ4E
FgQUCahl3/cz35O4OcJD/RXxTVJrDZ8wHwYDVR0jBBgwFoAUCahl3/cz35O4OcJD
/RXxTVJrDZ8wDwYDVR0TAQH/BAUwAwEB/zAaBgNVHREEEzARhwR/AAABgglsb2Nh
bGhvc3QwDQYJKoZIhvcNAQELBQADggEBAG+22AawfcyBSprxulEkOfikzVOysx4c
z06VcA6cG7o1/kIhTEeHxdau9ZPco1RuVzjf7i4tyJkGyg2K13dIBEj/O96cdumb
L/ljkJZIXlSx9+jMuhSMkCDYbXsu3W3Mq5adC2p3eXYW8ssLLSui0OoB6dk277IG
MjxUWMGUacsXK6X+q6qOuwT14onkQcpr2anuhYzvHDuTHyOnteNqrpLNB3t46wp7
I1B8mGoabOpEP9HUAb0WmWymjlFeqnmvLrW9I6d4lthPsJ22nVjLlGLzOxPiH2MQ
m00iDsxG87V/qC4w1iATpiE+JmoseMLeGjqgH2gjptnRyGmxecunR6w=
-----END CERTIFICATE-----`;
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvwIBADANBgkqhkiG9w0BAQEFAASCBKkwggSlAgEAAoIBAQCztQ/0Igbk5P6W
veHY+4TphhzwmRK6iKTVNH+snBHEIy8hUdTAWtvdaSM3Wa82M10W/IhnB6iOVIBS
WZmuZ2P6TMLjTQmwUjs1ZxQ94ebVtNGeoracrnvYgWEsWhBXhxeCMJsqnuKLIpxv
zpx97MvfamHFfPTVLaYjizOp9iERT77hjRVY2HpV+1sRoeSYnRsbjFLOrEvI56Ke
+6ao53OyAjlJWXtAWN6XNNyKh8tQ2nqKRrloN/tDZoAJE/jNFZnT5W78lLvPwP4j
z2uSgdLfmIbGgurrvNM9Dd3ceq7oz1MI1x4CuN5NLmd4Pq3ZP4oE11Qwjsnae/hm
CTZSO7P/AgMBAAECggEAVIXmXYy9kl40cmEX/075qj6GkRFmMi7/3DnHjT+QyaBE
1BahiuGRRPfk9O0tUEBjWeLoIxGCkYMkIdd7xYBikUEWbwN2eaSLrafwaNS+Fijo
aQUd/96/aEseEdbAlfJ3t6e165t0cT2Tt7DFgSLllwz5tIH7w+KnIFOiNqAJ2JJQ
C1NVBNNrqUgOE/1fYCiHhULcMJe0g4WsEHClTNE7pOv8wLkeZ/0gbo5Hf0NEYeXF
qdBlSOZaisf/u+FXz0Uod0bzqcJZH6KDhm9r0QOXhllMxuSRS2x/c3AkOUmltN2Z
pH+2rcK/fFNW1gWleDok63b6acVylLWZS+lk/lWJpQKBgQDey6ya0yxmcHeVKoO6
vwft1nAsKsKaHWGI1i/MixScnEov+Yp3TNFayXoWk3PtW6bAAroIwZqHpbEhNPrW
j+A+eVWtt+2VAHqQk7Vx1ogU127R3nXivb9x4O8ockcUXNTTgwhbCALKzetparsP
qGsMxcJEiov/UffFIGm6ByllMwKBgQDOfXAoZnMhP9sKNSPsllVGqywPSnr/tPLU
g9ACyFsQicGjxratIyrCnQse0RRkqBV9RC6ySvRxlZcE9dDws9am7BeY90yffr91
9KKKzchMNQMGUt9GBxUJ0ybaxp4RDDkY/dE6Db0hGJiBG67Inkkx998GbpJMz0QS
khP3D6xeBQKBgQC2+u5S5jckFyCPmTBBct2PP7w2+hODwbe2S7tMMboG+fGQP1Gy
s5uKBclIu2fNvKVSM6sYv/ErkTDOBhYxnE7e4IY2u8Xbx13iWf3+deSjwV/Z6+xE
AfU3ETc6r8ii968v3AFDymuIpuC+XpMtw/PPtKfd5TAfzPFCrGFJENK1swKBgQDE
weJNnNG3rREa+OfyWI2JeTHSoDXz0ohQ2AktnZyodZt+Y6tN72SfbOVbx/6Wq1NO
udmFKsciNFhi8ZjWw4aWKAGUUJFCqZPm4eTAPrXNZ/Yp4G3AXJ8/bWRoszmLJQqD
NdhYaR7+mmE3JRm3MJyucHKjvljJt/Y1e9xqXxTvwQKBgQCRg7MjiREyYoK6O8bq
NvhFlNt/hSzrXmclwo457CTVPH/fuaWSwYDDH6g2NdYegn8oeSdbSMa8v+peL/3F
9DTFCYMcIJ0kQE4E2InLDhTOs6NffOG3IofBEQcGi5t2TqOdOzaqqXYhTgiz5nb2
AyrHHgMqsCryYWyXr24xztF0Gg==
-----END PRIVATE KEY-----`;

function listen(server) {
    server.__sockets = new Set();
    const track = (socket) => {
        server.__sockets.add(socket);
        socket.on('close', () => server.__sockets.delete(socket));
    };
    server.on('connection', track);
    server.on('secureConnection', track);
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
    });
}

function closeServer(server) {
    return new Promise((resolve) => {
        // CONNECT sockets are not always tracked by closeAllConnections;
        // never let teardown hang the suite.
        const timer = setTimeout(resolve, 1500);
        for (const socket of server.__sockets || []) socket.destroy();
        server.closeAllConnections?.();
        server.close(() => { clearTimeout(timer); resolve(); });
    });
}

async function startOrigin() {
    const server = https.createServer({ cert: TEST_CERT, key: TEST_KEY }, (req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('origin-ok');
    });
    const port = await listen(server);
    return { server, port };
}

/** HTTP CONNECT proxy that tunnels to the requested authority. */
async function startConnectProxy() {
    const state = { connectHits: 0, authHeaders: [], authorities: [] };
    const server = http.createServer((req, res) => { res.writeHead(405); res.end(); });
    server.on('connect', (req, clientSocket, head) => {
        state.connectHits++;
        state.authorities.push(req.url);
        state.authHeaders.push(req.headers['proxy-authorization'] || null);
        const [host, portStr] = req.url.split(':');
        const upstream = net.connect(Number(portStr), host, () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
    });
    const port = await listen(server);
    return { server, port, state };
}

test('proxy transport - upstreamFetch really goes through the proxy pool (CONNECT counted)', async () => {
    const origin = await startOrigin();
    const proxy = await startConnectProxy();
    const saved = {
        proxyPoolEnabled: config.proxyPoolEnabled,
        proxyIpPool: config.proxyIpPool,
        proxyFallbackDirect: config.proxyFallbackDirect,
        proxyRotationStrategy: config.proxyRotationStrategy
    };
    config.proxyPoolEnabled = true;
    config.proxyIpPool = [`http://alice:s3cret@127.0.0.1:${proxy.port}`];
    config.proxyFallbackDirect = false;
    config.proxyRotationStrategy = 'sticky-account';
    try {
        const res = await upstreamFetch(`https://127.0.0.1:${origin.port}/hello`, {
            skipPacer: true,
            accountKey: 'dev@example.com',
            _testTlsOptions: { ca: TEST_CERT }
        });
        assert.equal(res.status, 200);
        assert.equal(await res.text(), 'origin-ok');
        assert.equal(proxy.state.connectHits, 1, 'proxy must receive exactly one CONNECT');
        assert.equal(proxy.state.authorities[0], `127.0.0.1:${origin.port}`);
        assert.equal(
            proxy.state.authHeaders[0],
            `Basic ${Buffer.from('alice:s3cret').toString('base64')}`
        );
    } finally {
        Object.assign(config, saved);
        clearUpstreamPools();
        await closeServer(proxy.server);
        await closeServer(origin.server);
    }
});

test('proxy transport - https proxy CONNECT runs inside TLS and works end to end', async () => {
    const origin = await startOrigin();
    const state = { connectHits: 0, authHeaders: [] };
    const proxyServer = https.createServer({ cert: TEST_CERT, key: TEST_KEY });
    proxyServer.on('connect', (req, clientSocket, head) => {
        state.connectHits++;
        state.authHeaders.push(req.headers['proxy-authorization'] || null);
        const [host, portStr] = req.url.split(':');
        const upstream = net.connect(Number(portStr), host, () => {
            clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
            if (head?.length) upstream.write(head);
            upstream.pipe(clientSocket);
            clientSocket.pipe(upstream);
        });
        upstream.on('error', () => clientSocket.destroy());
        clientSocket.on('error', () => upstream.destroy());
    });
    const proxyPort = await listen(proxyServer);
    try {
        const pool = new ProxyPoolManager({ enabled: true, proxies: [] });
        const socket = await pool.createProxiedTLSSocket({
            proxyUrl: `https://bob:hunter2@127.0.0.1:${proxyPort}`,
            targetHost: '127.0.0.1',
            targetPort: origin.port,
            timeoutMs: 5000,
            proxyTlsOptions: { ca: TEST_CERT },
            targetTlsOptions: { ca: TEST_CERT }
        });
        const body = await new Promise((resolve, reject) => {
            let data = '';
            socket.setEncoding('utf8');
            socket.on('data', (chunk) => { data += chunk; });
            socket.on('end', () => resolve(data));
            socket.on('error', reject);
            socket.write('GET / HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
        });
        socket.destroy();
        assert.ok(body.includes('origin-ok'));
        assert.equal(state.connectHits, 1);
        assert.equal(state.authHeaders[0], `Basic ${Buffer.from('bob:hunter2').toString('base64')}`);
    } finally {
        await closeServer(proxyServer);
        await closeServer(origin.server);
    }
});

test('proxy transport - https proxy never sends credentials in plaintext', async () => {
    const captured = [];
    const tcpServer = net.createServer((socket) => {
        socket.on('data', (chunk) => captured.push(chunk));
        socket.on('error', () => {});
    });
    const port = await listen(tcpServer);
    try {
        const pool = new ProxyPoolManager({ enabled: true, proxies: [] });
        await assert.rejects(
            pool.createProxiedTLSSocket({
                proxyUrl: `https://alice:s3cret@127.0.0.1:${port}`,
                targetHost: 'example.com',
                targetPort: 443,
                timeoutMs: 800,
                proxyTlsOptions: { ca: TEST_CERT }
            }),
            /timeout|handshake|TLS|socket|closed/i
        );
        const wire = Buffer.concat(captured).toString('latin1');
        assert.ok(!wire.includes('CONNECT'), 'CONNECT must not appear in plaintext');
        assert.ok(!wire.includes('Proxy-Authorization'));
        assert.ok(!wire.includes(Buffer.from('alice:s3cret').toString('base64')));
        assert.ok(!wire.includes('s3cret'));
    } finally {
        await closeServer(tcpServer);
    }
});

test('proxy transport - TLS handshake after CONNECT has a deadline', async () => {
    const proxyServer = http.createServer();
    proxyServer.on('connect', (req, clientSocket) => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        // then silence: target TLS handshake can never complete
        clientSocket.on('error', () => {});
    });
    const proxyPort = await listen(proxyServer);
    try {
        const pool = new ProxyPoolManager({ enabled: true, proxies: [] });
        const started = Date.now();
        await assert.rejects(
            pool.createProxiedTLSSocket({
                proxyUrl: `http://127.0.0.1:${proxyPort}`,
                targetHost: '127.0.0.1',
                targetPort: 443,
                timeoutMs: 500
            }),
            /timeout/i
        );
        assert.ok(Date.now() - started < 2500, 'must reject near the deadline, not hang');
    } finally {
        await closeServer(proxyServer);
    }
});

test('proxy pool - sticky rendezvous hashing only moves accounts on the removed proxy', () => {
    const proxies = [
        'http://10.0.0.1:8080', 'http://10.0.0.2:8080',
        'http://10.0.0.3:8080', 'http://10.0.0.4:8080'
    ];
    const accounts = Array.from({ length: 200 }, (_, i) => `user${i}@example.com`);
    const pool = new ProxyPoolManager({ enabled: true, strategy: 'sticky-account', proxies });
    const before = new Map(accounts.map(a => [a, pool.selectProxy({ accountKey: a })]));

    const removed = proxies[1];
    const smaller = new ProxyPoolManager({
        enabled: true, strategy: 'sticky-account',
        proxies: proxies.filter(p => p !== removed)
    });
    let movedFromHealthy = 0;
    let movedFromRemoved = 0;
    for (const account of accounts) {
        const after = smaller.selectProxy({ accountKey: account });
        if (before.get(account) === removed) {
            if (after !== removed) movedFromRemoved++;
        } else if (after !== before.get(account)) {
            movedFromHealthy++;
        }
    }
    assert.equal(movedFromHealthy, 0, 'accounts on healthy proxies must keep their IP');
    assert.ok(movedFromRemoved > 0, 'accounts on the removed proxy must move somewhere');

    // Same guarantee when a proxy enters cooldown instead of being removed.
    pool.recordFailure(removed, new Error('down'));
    pool.recordFailure(removed, new Error('down'));
    for (const account of accounts) {
        if (before.get(account) !== removed) {
            assert.equal(pool.selectProxy({ accountKey: account }), before.get(account));
        }
    }
});

test('proxy pool - passwords are redacted from URLs and logs', () => {
    assert.equal(
        redactProxyUrl('http://alice:s3cret@10.0.0.1:8080'),
        'http://alice:***@10.0.0.1:8080'
    );
    const pool = new ProxyPoolManager({
        enabled: true, proxies: ['http://alice:s3cret@10.0.0.1:8080']
    });
    pool.recordFailure('http://alice:s3cret@10.0.0.1:8080', new Error('refused'));
    pool.recordFailure('http://alice:s3cret@10.0.0.1:8080', new Error('refused'));
    const historyText = logger.getHistory().map(e => e.message).join('\n');
    assert.ok(!historyText.includes('s3cret'), 'proxy password must not reach log history');

    assert.equal(
        redactSecrets('Proxy-Authorization: Basic YWxpY2U6czNjcmV0'),
        'Proxy-Authorization: ***'
    );
    assert.ok(!redactSecrets('{"apiKey":"abc123","x":1}').includes('abc123'));
    assert.ok(!redactSecrets('GET http://user:p4ss@host/ HTTP/1.1').includes('p4ss'));
    assert.ok(!redactSecrets('Authorization: Bearer ya29.token-value').includes('ya29'));
});

test('env proxy - resolution, scheme preference and NO_PROXY', () => {
    const env = {
        http_proxy: 'http://http-proxy:3128',
        https_proxy: 'http://https-proxy:3128',
        NO_PROXY: 'localhost,.internal.example.com,10.0.0.5:8443'
    };
    assert.equal(getEnvProxyUrl({ protocol: 'https:', hostname: 'api.googleapis.com', env }), 'http://https-proxy:3128');
    assert.equal(getEnvProxyUrl({ protocol: 'http:', hostname: 'example.com', env }), 'http://http-proxy:3128');
    assert.equal(getEnvProxyUrl({ protocol: 'https:', hostname: 'localhost', env }), null);
    assert.equal(getEnvProxyUrl({ protocol: 'https:', hostname: 'db.internal.example.com', env }), null);
    assert.equal(getEnvProxyUrl({ protocol: 'https:', hostname: '10.0.0.5', port: 8443, env }), null);
    assert.equal(getEnvProxyUrl({ protocol: 'https:', hostname: '10.0.0.5', port: 443, env }), 'http://https-proxy:3128');
    assert.equal(shouldBypassProxy('anything', null, { NO_PROXY: '*' }), true);
    assert.equal(getEnvProxyUrl({ env: { https_proxy: 'not a url' } }), null);
    assert.equal(getEnvProxyUrl({ env: {} }), null);
});
