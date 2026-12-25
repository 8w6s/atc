import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { isNetworkError } from '../src/utils/helpers.js';
import { truncateVisible, getDisplayWidth } from '../src/utils/terminal-box.js';
import { estimateAnthropicInputTokens } from '../src/utils/token-counter.js';
import { compareVersions, resolveUserAgentVersion } from '../src/utils/version-detector.js';
import usageStats, { sanitizeUsageHistory } from '../src/modules/usage-stats.js';
import {
    syncClaudeDesktopIntegration,
    getClaudeDesktopBridgeStatus,
    readPresets,
    savePreset
} from '../src/utils/claude-config.js';
import { readServerPresets, saveServerPreset } from '../src/utils/server-presets.js';
import { handleMcpMessage } from '../src/utils/mcp-bridge.js';
import { DEFAULT_PRESETS, DEFAULT_SERVER_PRESETS } from '../src/constants.js';

function tmpDir() {
    return fs.mkdtempSync(path.join(os.tmpdir(), 'atc-utils-test-'));
}

async function withEnv(vars, fn) {
    const saved = {};
    for (const [key, value] of Object.entries(vars)) {
        saved[key] = process.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    try {
        return await fn();
    } finally {
        for (const [key, value] of Object.entries(saved)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    }
}

test('isNetworkError - codes, cause chain, null-safety', () => {
    const dns = new Error('getaddrinfo ENOTFOUND api.googleapis.com');
    dns.code = 'ENOTFOUND';
    assert.equal(isNetworkError(dns), true);
    assert.equal(isNetworkError(Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })), true);
    assert.equal(isNetworkError(Object.assign(new Error('write failed'), { code: 'EPIPE' })), true);
    assert.equal(isNetworkError(Object.assign(new Error('fetch failed'), { cause: dns })), true);
    assert.equal(isNetworkError(new AggregateError([dns], 'all failed')), true);
    assert.equal(isNetworkError(null), false);
    assert.equal(isNetworkError(undefined), false);
    assert.equal(isNetworkError('boom'), false);
    assert.equal(isNetworkError(new Error('invalid_grant')), false);
    assert.equal(isNetworkError(new Error('HTTP 504 gateway timeout')), false);
});

test('truncateVisible - never splits surrogate pairs', () => {
    const out = truncateVisible('ab🚀cd', 4);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out), `lone surrogate in ${JSON.stringify(out)}`);
    assert.ok(getDisplayWidth(out) <= 4);
    assert.equal(truncateVisible('hello', 0), '');
    assert.equal(truncateVisible('hello', 1), '…');
});

test('token counter - URL image/document estimates and circular input', () => {
    const imageUrl = estimateAnthropicInputTokens({
        messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'url', url: 'https://x/y.png' } }] }]
    });
    assert.ok(imageUrl >= 1024, `image URL under-counted: ${imageUrl}`);

    const docUrl = estimateAnthropicInputTokens({
        messages: [{ role: 'user', content: [{ type: 'document', source: { type: 'url', url: 'https://x/y.pdf' } }] }]
    });
    assert.ok(docUrl >= 2048, `document URL under-counted: ${docUrl}`);

    const circular = { name: 'tool' };
    circular.self = circular;
    assert.doesNotThrow(() => estimateAnthropicInputTokens({
        messages: [{ role: 'assistant', content: [{ type: 'tool_use', name: 't', input: circular }] }]
    }));
});

test('version detector - boundary version is accepted', () => {
    assert.equal(compareVersions('2.0.3', '2.0.3'), 0);
    assert.equal(compareVersions('2.0.10', '2.0.3'), 1);
    assert.equal(compareVersions('2.0', '2.0.3'), -1);
    const resolved = resolveUserAgentVersion({ productVersion: '2.0.3' });
    assert.equal(resolved.version, '2.0.3');
    assert.equal(resolved.source, 'product.json');
});

test('usage-stats - sanitize shape and recordTelemetry never throws', () => {
    assert.deepEqual(sanitizeUsageHistory(null), {});
    assert.deepEqual(sanitizeUsageHistory('junk'), {});
    assert.deepEqual(sanitizeUsageHistory([1, 2]), {});
    const cleaned = sanitizeUsageHistory({
        'not-a-date': { _total: 5 },
        '2026-12-25T10:00:00.000Z': 'primitive-bucket',
        '2026-12-25T11:00:00.000Z': { _total: 'NaN-ish', claude: { sonnet: 3, bad: 'x' }, _tokens: null }
    });
    assert.deepEqual(Object.keys(cleaned), ['2026-12-25T11:00:00.000Z']);
    assert.equal(cleaned['2026-12-25T11:00:00.000Z']._total, 0);
    assert.equal(cleaned['2026-12-25T11:00:00.000Z'].claude.sonnet, 3);

    assert.doesNotThrow(() => usageStats.recordTelemetry(null));
    assert.doesNotThrow(() => usageStats.recordTelemetry('junk'));
    assert.doesNotThrow(() => usageStats.recordTelemetry({
        targetModel: 42, account: { evil: true }, status: 'x',
        durationMs: NaN, inputTokens: 'lots'
    }));
    const snapshot = usageStats.getTelemetrySnapshot(5);
    assert.ok(snapshot.window24h.totalRequests >= 1);
});

test('claude desktop - invalid JSONC config is preserved, sync reports failure', async () => {
    const dir = tmpDir();
    const configPath = path.join(dir, 'claude_desktop_config.json');
    const original = `{
        // user comment (JSONC)
        "mcpServers": { "filesystem": { "command": "npx" } },
        "preferences": { "theme": "dark" },
    }`;
    fs.writeFileSync(configPath, original);
    await withEnv({ CLAUDE_DESKTOP_CONFIG_PATH: configPath, HOME: dir }, async () => {
        const res = await syncClaudeDesktopIntegration({ port: 43128, apiKey: 'test-key' });
        assert.equal(res.success, false);
        assert.match(res.error, /Refusing to overwrite/);
        assert.equal(fs.readFileSync(configPath, 'utf8'), original, 'file must be untouched');

        const status = await getClaudeDesktopBridgeStatus();
        assert.equal(status.valid, false);
        assert.equal(status.configured, false);
    });
});

test('claude desktop - sync registers real bridge, preserves other servers, probe passes', async () => {
    const dir = tmpDir();
    const configPath = path.join(dir, 'claude_desktop_config.json');
    fs.writeFileSync(configPath, JSON.stringify({
        mcpServers: { filesystem: { command: 'npx', args: ['-y', 'server-filesystem'] } },
        preferences: { theme: 'dark' }
    }, null, 2));
    await withEnv({ CLAUDE_DESKTOP_CONFIG_PATH: configPath, HOME: dir }, async () => {
        const res = await syncClaudeDesktopIntegration({ port: 43128, apiKey: 'test-key' });
        assert.equal(res.success, true, res.error || '');
        assert.ok(fs.existsSync(res.bridgePath), 'bridge file must exist');
        assert.ok(fs.existsSync(res.launcherPath), 'launcher must exist');

        const written = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        assert.ok(written.mcpServers.filesystem, 'other MCP servers preserved');
        assert.equal(written.preferences.theme, 'dark');
        assert.ok(written.mcpServers.atc.args[0].endsWith('mcp-bridge.js'));
        assert.equal(written.mcpServers.atc.env.ANTHROPIC_BASE_URL, 'http://localhost:43128');

        const status = await getClaudeDesktopBridgeStatus();
        assert.equal(status.valid, true);
        assert.equal(status.configured, true);
        assert.equal(status.bridgeExists, true);
        assert.equal(status.probe.ok, true, status.probe.detail);
    });
});

test('mcp bridge - initialize/ping/tools/list/unknown/notification', async () => {
    const init = await handleMcpMessage({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '1' } }
    });
    assert.equal(init.id, 1);
    assert.equal(init.result.serverInfo.name, 'atc');
    assert.ok(init.result.capabilities.tools);

    const ping = await handleMcpMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    assert.deepEqual(ping.result, {});

    const tools = await handleMcpMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    assert.equal(tools.result.tools[0].name, 'atc_proxy_status');

    const unknown = await handleMcpMessage({ jsonrpc: '2.0', id: 4, method: 'nope/nope' });
    assert.equal(unknown.error.code, -32601);

    const notification = await handleMcpMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(notification, null);
});

test('presets - defaults are never mutated, invalid files are not overwritten', async () => {
    const dir = tmpDir();
    const presetsPath = path.join(dir, 'claude-presets.json');
    const serverPresetsPath = path.join(dir, 'server-presets.json');
    const defaultPresetCount = DEFAULT_PRESETS.length;
    const defaultServerPresetCount = DEFAULT_SERVER_PRESETS.length;

    await withEnv({ ATC_PRESETS_PATH: presetsPath, ATC_SERVER_PRESETS_PATH: serverPresetsPath }, async () => {
        const presets = await readPresets();
        presets.push({ name: 'mutant', config: {} });
        await savePreset('mine', { FOO: 'bar' });
        assert.equal(DEFAULT_PRESETS.length, defaultPresetCount, 'DEFAULT_PRESETS mutated');
        const reread = await readPresets();
        assert.ok(reread.some(p => p.name === 'mine'));
        assert.ok(!reread.some(p => p.name === 'mutant'));

        const serverPresets = await readServerPresets();
        serverPresets[0].name = 'mutated-built-in';
        serverPresets.push({ name: 'mutant', config: {} });
        await saveServerPreset('mine', { maxRetries: 9 });
        assert.equal(DEFAULT_SERVER_PRESETS.length, defaultServerPresetCount);
        assert.notEqual(DEFAULT_SERVER_PRESETS[0].name, 'mutated-built-in');
        const rereadServer = await readServerPresets();
        assert.ok(rereadServer.some(p => p.name === 'mine'));
        assert.ok(!rereadServer.some(p => p.name === 'mutant'));

        // Invalid shape: reads/saves throw and the file survives.
        fs.writeFileSync(presetsPath, '{"not":"an array"}');
        await assert.rejects(readPresets(), /Refusing to overwrite/);
        await assert.rejects(savePreset('x', {}), /Refusing to overwrite/);
        assert.equal(fs.readFileSync(presetsPath, 'utf8'), '{"not":"an array"}');

        fs.writeFileSync(serverPresetsPath, '[null]');
        await assert.rejects(readServerPresets(), /Refusing to overwrite/);
        assert.equal(fs.readFileSync(serverPresetsPath, 'utf8'), '[null]');
    });
});

test('package.json - engines, packaged files, no unused dependency', () => {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.engines.node, '>=20.18.1');
    for (const entry of ['src', 'bin', 'deploy', 'docs']) {
        assert.ok(pkg.files.includes(entry), `files missing ${entry}`);
    }
    assert.ok(!('async-mutex' in pkg.dependencies), 'async-mutex is unused and must be removed');
});
