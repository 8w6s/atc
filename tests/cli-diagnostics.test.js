import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
    parseSingleAccountLockArg,
    clampLogLimit,
    planDoctorConfigFixes,
    assessAntigravityFingerprint,
    isStrongApiKey
} from '../src/cli/diagnostics.js';
import { compareSemverAsc, syncUserChangelog } from '../src/cli/changelog-viewer.js';
import { SAFETY_TIPS, getTipTickerFrame } from '../src/cli/tips.js';

test('lock arg: valid values parse, banana is invalid and changes nothing', () => {
    assert.deepEqual(parseSingleAccountLockArg('on', false), { ok: true, action: 'set', value: true });
    assert.deepEqual(parseSingleAccountLockArg(' OFF ', true), { ok: true, action: 'set', value: false });
    assert.deepEqual(parseSingleAccountLockArg('true', false), { ok: true, action: 'set', value: true });
    assert.deepEqual(parseSingleAccountLockArg('0', true), { ok: true, action: 'set', value: false });
    assert.deepEqual(parseSingleAccountLockArg('enable', false), { ok: true, action: 'set', value: true });
    assert.deepEqual(parseSingleAccountLockArg('disable', true), { ok: true, action: 'set', value: false });
    assert.deepEqual(parseSingleAccountLockArg(true, false), { ok: true, action: 'set', value: true });
    assert.deepEqual(parseSingleAccountLockArg(0, true), { ok: true, action: 'set', value: false });
    // No argument toggles; status reports only.
    assert.deepEqual(parseSingleAccountLockArg(undefined, true), { ok: true, action: 'set', value: false });
    assert.deepEqual(parseSingleAccountLockArg('', false), { ok: true, action: 'set', value: true });
    assert.deepEqual(parseSingleAccountLockArg('status', true), { ok: true, action: 'status', value: true });
    // Invalid input must be rejected, never treated as a toggle/set.
    for (const bad of ['banana', 'onn', '2', '-1', 'yes', 2, -1]) {
        const parsed = parseSingleAccountLockArg(bad, false);
        assert.equal(parsed.ok, false, `expected ${JSON.stringify(bad)} to be invalid`);
        assert.equal(parsed.action, 'invalid');
    }
});

test('clampLogLimit: clamps to 1..1000, NaN falls back to default', () => {
    assert.equal(clampLogLimit(30), 30);
    assert.equal(clampLogLimit(1), 1);
    assert.equal(clampLogLimit(1000), 1000);
    assert.equal(clampLogLimit(0), 1);
    assert.equal(clampLogLimit(-50), 1);
    assert.equal(clampLogLimit(999999), 1000);
    assert.equal(clampLogLimit(NaN), 30);
    assert.equal(clampLogLimit(undefined), 30);
    assert.equal(clampLogLimit(Infinity), 30);
    assert.equal(clampLogLimit(12.9), 12);
});

test('doctor fix plan: deliberate config is kept with warnings, invalid values repaired', () => {
    // LAN bind + strong key: kept.
    let plan = planDoctorConfigFixes({
        bindHost: '0.0.0.0', apiKey: 'a-very-long-random-key-123456',
        maxRetries: 2, globalQuotaThreshold: 0.1
    });
    assert.equal(plan.patch.bindHost, undefined);
    assert.ok(plan.warnings.some((w) => w.includes('bindHost=0.0.0.0')));

    // LAN bind + weak/known key: repaired to loopback.
    plan = planDoctorConfigFixes({
        bindHost: '0.0.0.0', apiKey: 'atc-local-key',
        maxRetries: 2, globalQuotaThreshold: 0.1
    });
    assert.equal(plan.patch.bindHost, '127.0.0.1');
    const bindChange = plan.changes.find((ch) => ch.key === 'bindHost');
    assert.equal(bindChange.from, '0.0.0.0');
    assert.equal(bindChange.to, '127.0.0.1');

    // Quota floor 0 = deliberate opt-out: kept, warned (lock off).
    plan = planDoctorConfigFixes({ bindHost: '127.0.0.1', maxRetries: 2, globalQuotaThreshold: 0 });
    assert.equal(plan.patch.globalQuotaThreshold, undefined);
    assert.ok(plan.warnings.some((w) => w.includes('globalQuotaThreshold=0')));

    // Retries above recommended but in valid range: kept, warned.
    plan = planDoctorConfigFixes({ bindHost: '127.0.0.1', maxRetries: 5, globalQuotaThreshold: 0.1 });
    assert.equal(plan.patch.maxRetries, undefined);
    assert.ok(plan.warnings.some((w) => w.includes('maxRetries=5')));

    // Out-of-range values: repaired with old/new recorded.
    plan = planDoctorConfigFixes({
        bindHost: '', maxRetries: 999, globalQuotaThreshold: -1,
        pacerDelayMs: -5, hourlyAccountCap: NaN
    });
    assert.equal(plan.patch.maxRetries, 2);
    assert.equal(plan.patch.globalQuotaThreshold, 0.1);
    assert.equal(plan.patch.bindHost, '127.0.0.1');
    assert.equal(plan.patch.pacerDelayMs, 250);
    assert.equal(plan.patch.hourlyAccountCap, 120);
    for (const ch of plan.changes) {
        assert.ok('from' in ch && 'to' in ch && ch.reason);
    }

    // hourlyAccountCap 0 = unlimited and absent pacer/cap: untouched.
    plan = planDoctorConfigFixes({ bindHost: '127.0.0.1', maxRetries: 2, globalQuotaThreshold: 0.1, hourlyAccountCap: 0 });
    assert.deepEqual(plan.patch, {});
});

test('isStrongApiKey rejects placeholders and short keys', () => {
    assert.equal(isStrongApiKey('atc-local-key'), false);
    assert.equal(isStrongApiKey('short'), false);
    assert.equal(isStrongApiKey(''), false);
    assert.equal(isStrongApiKey(undefined), false);
    assert.equal(isStrongApiKey('0123456789abcdef0123'), true);
});

test('fingerprint: fallback constant is unknown/warn, detected version is ok', () => {
    const fallback = assessAntigravityFingerprint({
        clientVersion: '2.28.2',
        userAgent: 'antigravity/hub/2.28.2 (aidev_client; os_type=linux; arch=x64; cl=1009437749)',
        env: {},
        cfg: {}
    });
    assert.equal(fallback.ok, false);
    assert.equal(fallback.warn, true);
    assert.equal(fallback.source, 'fallback');

    const detected = assessAntigravityFingerprint({
        clientVersion: '2.31.0',
        userAgent: 'antigravity/hub/2.31.0 (aidev_client; os_type=linux; arch=x64)',
        env: {},
        cfg: {}
    });
    assert.equal(detected.ok, true);
    assert.equal(detected.source, 'detected');

    const override = assessAntigravityFingerprint({
        clientVersion: '2.28.2',
        userAgent: 'antigravity/hub/2.28.2 (aidev_client; os_type=linux; arch=x64)',
        env: { ANTIGRAVITY_CLIENT_VERSION: '2.28.2' },
        cfg: {}
    });
    assert.equal(override.ok, true);
    assert.equal(override.source, 'override');
});

test('compareSemverAsc: prerelease identifiers compare numerically', () => {
    assert.ok(compareSemverAsc('v1.0.0-alpha.2', 'v1.0.0-alpha.10') < 0);
    assert.ok(compareSemverAsc('v1.0.0-alpha.10', 'v1.0.0-alpha.2') > 0);
    assert.ok(compareSemverAsc('v1.0.0-alpha', 'v1.0.0') < 0);
    assert.ok(compareSemverAsc('v1.2.0', 'v1.10.0') < 0);
    assert.equal(compareSemverAsc('v1.0.0', '1.0.0'), 0);
});

test('syncUserChangelog: creates missing dirs, backs up user-edited destination', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-changelog-'));
    try {
        const dest = path.join(dir, 'nested', 'deeper', 'CHANGELOG.md');
        assert.equal(syncUserChangelog(dest), true);
        const synced = fs.readFileSync(dest, 'utf8');
        assert.ok(synced.startsWith('# atc Changelog'));
        // Re-sync of an untouched file: no backup created.
        assert.equal(syncUserChangelog(dest), true);
        assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['CHANGELOG.md']);

        // User edits the synced file: next sync must back it up, not silently lose it.
        fs.writeFileSync(dest, synced + '\nMY OWN NOTES\n', 'utf8');
        assert.equal(syncUserChangelog(dest), true);
        const files = fs.readdirSync(path.dirname(dest));
        const backup = files.find((f) => f.startsWith('CHANGELOG.md.bak-'));
        assert.ok(backup, `expected a backup file, got ${files.join(',')}`);
        assert.ok(fs.readFileSync(path.join(path.dirname(dest), backup), 'utf8').includes('MY OWN NOTES'));
        assert.ok(!fs.readFileSync(dest, 'utf8').includes('MY OWN NOTES'));

        // Fully user-authored destination: also backed up.
        const dest2 = path.join(dir, 'mine.md');
        fs.writeFileSync(dest2, '# My notes\nhello\n', 'utf8');
        assert.equal(syncUserChangelog(dest2), true);
        assert.ok(fs.readdirSync(dir).some((f) => f.startsWith('mine.md.bak-')));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

test('getTipTickerFrame: negative inputs never yield an undefined tip', () => {
    for (const nowMs of [-1, -7000, -123456789, NaN, Infinity]) {
        for (const cycleOffset of [-1, -100, 0, 3]) {
            for (const options of [cycleOffset, { cycleOffset }, { cycleOffset, speed: 'static' }, { cycleOffset, speed: 'fast' }]) {
                const frame = getTipTickerFrame(SAFETY_TIPS, nowMs, 80, options);
                assert.ok(frame.tip, `tip undefined for nowMs=${nowMs} options=${JSON.stringify(options)}`);
                assert.ok(frame.index >= 0 && frame.index < SAFETY_TIPS.length);
                assert.equal(frame.visibleText.length, 80);
            }
        }
    }
    // Small / negative / NaN viewport: no crash, empty frame.
    for (const cols of [-100, -1, 0, 5, 10, NaN]) {
        const frame = getTipTickerFrame(SAFETY_TIPS, 1000, cols);
        assert.equal(frame.tip, null);
        assert.equal(frame.visibleText, '');
    }
    // Empty tip list.
    assert.equal(getTipTickerFrame([], -5, 80).tip, null);
    assert.equal(getTipTickerFrame(null, -5, 80).tip, null);
});
