/**
 * Regression tests for src/config.js + src/constants.js:
 * env secrets are not persisted, corrupt config is preserved (not
 * overwritten), atomic 0600 writes, proxy password redaction,
 * deepMerge isolation from DEFAULT_CONFIG, cwd config opt-in,
 * constants refresh honoring 0 and rejecting invalid values.
 * HOME and env secrets are set before importing the modules.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-config-home-'));
process.env.HOME = tmpHome;
process.env.GOOGLE_OAUTH_CLIENT_ID = 'env-client-id';
process.env.GOOGLE_OAUTH_CLIENT_SECRET = 'env-client-secret';
process.env.API_KEY = 'env-api-key';
delete process.env.ATC_ALLOW_CWD_CONFIG;

const configFile = path.join(tmpHome, '.config', 'atc', 'config.json');
let cfg;
let constants;

before(async () => {
    cfg = await import('../src/config.js');
    constants = await import('../src/constants.js');
});

function readDiskConfig() {
    return JSON.parse(fs.readFileSync(configFile, 'utf8'));
}

test('env secrets are usable in memory but not persisted to config.json', () => {
    assert.equal(cfg.config.oauth.clientSecret, 'env-client-secret');
    assert.equal(cfg.config.apiKey, 'env-api-key');

    assert.equal(cfg.saveConfig({ maxRetries: 4 }), true);
    const disk = readDiskConfig();
    assert.equal(disk.oauth.clientSecret, '');
    assert.equal(disk.oauth.clientId, '');
    assert.equal(disk.apiKey, '');
    assert.equal(disk.maxRetries, 4);
    // Still available in memory after save.
    assert.equal(cfg.config.oauth.clientSecret, 'env-client-secret');
    assert.equal(cfg.config.apiKey, 'env-api-key');
    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(configFile).mode & 0o777, 0o600);
    }

    // Explicitly passed different values ARE persisted.
    assert.equal(cfg.saveConfig({
        apiKey: 'disk-api-key',
        oauth: { clientId: 'disk-client-id', clientSecret: 'disk-client-secret' }
    }), true);
    const disk2 = readDiskConfig();
    assert.equal(disk2.apiKey, 'disk-api-key');
    assert.equal(disk2.oauth.clientId, 'disk-client-id');
    assert.equal(disk2.oauth.clientSecret, 'disk-client-secret');
    // Env still wins in memory.
    assert.equal(cfg.config.apiKey, 'env-api-key');

    // Values already on disk survive a later unrelated save.
    assert.equal(cfg.saveConfig({ maxRetries: 3 }), true);
    assert.equal(readDiskConfig().oauth.clientSecret, 'disk-client-secret');
    assert.equal(readDiskConfig().apiKey, 'disk-api-key');

    // Reset for later tests.
    cfg.saveConfig({ apiKey: '', oauth: { clientId: '', clientSecret: '' } });
});

test('corrupt config on disk is preserved before save, not silently overwritten', () => {
    fs.writeFileSync(configFile, '{corrupt!!', 'utf8');
    assert.equal(cfg.saveConfig({ maxRetries: 7 }), true);
    const siblings = fs.readdirSync(path.dirname(configFile));
    const preserved = siblings.find(name => name.includes('.corrupt-'));
    assert.ok(preserved, 'corrupt config preserved');
    assert.equal(fs.readFileSync(path.join(path.dirname(configFile), preserved), 'utf8'), '{corrupt!!');
    assert.equal(readDiskConfig().maxRetries, 7);
});

test('loadConfig with corrupt file keeps defaults and leaves the file untouched', () => {
    fs.writeFileSync(configFile, 'not json at all', 'utf8');
    cfg.reloadConfig();
    assert.equal(cfg.config.maxRetries, 2); // default
    assert.equal(fs.readFileSync(configFile, 'utf8'), 'not json at all');
    // Restore a valid config for later tests.
    cfg.saveConfig({ maxRetries: 2 });
});

test('getPublicConfig redacts proxy passwords, apiKey and oauth secret', () => {
    cfg.saveConfig({
        proxyIpPool: [
            'http://user:proxypass@1.2.3.4:8080',
            'https://user:p%40ss@proxy.example.com:3128/path',
            'http://1.2.3.4:8080'
        ]
    });
    const pub = cfg.getPublicConfig();
    assert.deepEqual(pub.proxyIpPool, [
        'http://user:********@1.2.3.4:8080',
        'https://user:********@proxy.example.com:3128/path',
        'http://1.2.3.4:8080'
    ]);
    assert.equal(pub.apiKey, '********');
    assert.equal(pub.oauth.clientSecret, '********');
    // Live config still has the real proxy password.
    assert.ok(cfg.config.proxyIpPool[0].includes('proxypass'));
});

test('mutating live config does not corrupt defaults; reload restores them', () => {
    cfg.saveConfig({ modelMapping: { 'claude-x': 'gemini-y' } });
    cfg.config.accountSelection.healthScore.initial = 1;
    cfg.config.accountSelection.strategy = 'mutated';
    cfg.config.capacityBackoffTiersMs.push(999999);
    cfg.config.modelMapping['claude-x'] = 'mutated';
    cfg.config.proxyIpPool.push('http://evil:pass@6.6.6.6:1');

    cfg.reloadConfig();
    assert.equal(cfg.config.accountSelection.healthScore.initial, 70);
    assert.equal(cfg.config.accountSelection.strategy, 'pipelined');
    assert.ok(!cfg.config.capacityBackoffTiersMs.includes(999999));
    assert.equal(cfg.config.modelMapping['claude-x'], 'gemini-y');
    assert.ok(!cfg.config.proxyIpPool.some(u => u.includes('evil')));
});

test('deepMerge blocks __proto__/constructor pollution via updates', () => {
    cfg.saveConfig(JSON.parse('{"__proto__": {"polluted": true}, "constructor": {"polluted": true}}'));
    assert.equal({}.polluted, undefined);
    assert.equal(cfg.config.polluted, undefined);
});

test('constants refresh on save/reload, honor 0, reject invalid values', () => {
    cfg.saveConfig({
        maxRetries: 0,
        defaultCooldownMs: 0,
        maxCapacityRetries: 0,
        switchAccountDelayMs: 0,
        capacityBackoffTiersMs: [0, 5]
    });
    assert.equal(constants.MAX_RETRIES, 0);
    assert.equal(constants.DEFAULT_COOLDOWN_MS, 0);
    assert.equal(constants.MAX_CAPACITY_RETRIES, 0);
    assert.equal(constants.SWITCH_ACCOUNT_DELAY_MS, 0);
    assert.deepEqual(constants.CAPACITY_BACKOFF_TIERS_MS, [0, 5]);
    assert.equal(constants.default.MAX_RETRIES, 0);

    cfg.saveConfig({ maxRetries: -5, defaultCooldownMs: 'soon', port: 99999, maxAccounts: NaN });
    assert.equal(constants.MAX_RETRIES, 2); // config.js default
    assert.equal(constants.DEFAULT_COOLDOWN_MS, 10000);
    assert.equal(constants.DEFAULT_PORT, 43128);
    assert.equal(constants.MAX_ACCOUNTS, 10);

    // Reload path: hand-edited config file.
    fs.writeFileSync(configFile, JSON.stringify({
        maxWaitBeforeErrorMs: 0,
        accountConfigPath: '/tmp/atc-test-accounts.json',
        requestBodyLimit: '10mb'
    }), 'utf8');
    cfg.reloadConfig();
    assert.equal(constants.MAX_WAIT_BEFORE_ERROR_MS, 0);
    assert.equal(constants.ACCOUNT_CONFIG_PATH, '/tmp/atc-test-accounts.json');
    assert.equal(constants.REQUEST_BODY_LIMIT, '10mb');
});

test('onConfigReload fires on save and can unsubscribe', () => {
    let calls = 0;
    const off = cfg.onConfigReload(() => { calls++; });
    cfg.saveConfig({ maxRetries: 2 });
    assert.equal(calls, 1);
    off();
    cfg.saveConfig({ maxRetries: 2 });
    assert.equal(calls, 1);
});

test('config.json in cwd is ignored unless ATC_ALLOW_CWD_CONFIG=true', async () => {
    const home2 = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-config-home2-'));
    const cwdDir = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-config-cwd-'));
    fs.writeFileSync(path.join(cwdDir, 'config.json'),
        JSON.stringify({ apiKey: 'cwd-key', maxRetries: 42 }), 'utf8');

    const prevCwd = process.cwd();
    const prevHome = process.env.HOME;
    const prevApiKey = process.env.API_KEY;
    try {
        process.env.HOME = home2;
        delete process.env.API_KEY;
        delete process.env.ATC_ALLOW_CWD_CONFIG;
        process.chdir(cwdDir);

        const untrusted = await import('../src/config.js?cwd-untrusted');
        assert.equal(untrusted.config.maxRetries, 2);
        assert.equal(untrusted.config.apiKey, '');

        process.env.ATC_ALLOW_CWD_CONFIG = 'true';
        const trusted = await import('../src/config.js?cwd-trusted');
        assert.equal(trusted.config.maxRetries, 42);
        assert.equal(trusted.config.apiKey, 'cwd-key');
    } finally {
        process.chdir(prevCwd);
        process.env.HOME = prevHome;
        if (prevApiKey !== undefined) process.env.API_KEY = prevApiKey;
        delete process.env.ATC_ALLOW_CWD_CONFIG;
    }
});
