import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, statSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
    readJsonStrict, writeJsonAtomic, updateJsonFile, parsePort,
    resolveAccountIndex, activeIndexAfterRemoval, compareSemver,
    CorruptJsonError, isReservedKey, slugifyProfile,
} from '../src/cli/safe-fs.js';

function tmp() {
    return mkdtempSync(join(tmpdir(), 'atc-safe-fs-'));
}

test('readJsonStrict refuses corrupt JSON and preserves a backup', () => {
    const dir = tmp();
    const file = join(dir, 'settings.json');
    writeFileSync(file, '{"permissions": {},}'); // trailing comma (JSONC)
    assert.throws(() => readJsonStrict(file, {}), CorruptJsonError);
    // Original untouched, backup preserved
    assert.equal(readFileSync(file, 'utf-8'), '{"permissions": {},}');
    assert.ok(readdirSync(dir).some((f) => f.includes('.corrupt-')));
});

test('updateJsonFile reloads before writing and keeps unrelated keys', () => {
    const dir = tmp();
    const file = join(dir, 'config.json');
    writeFileSync(file, JSON.stringify({ apiKey: 'secret', port: 43128 }));
    updateJsonFile(file, (cfg) => { cfg.port = 43129; });
    const saved = JSON.parse(readFileSync(file, 'utf-8'));
    assert.equal(saved.apiKey, 'secret');
    assert.equal(saved.port, 43129);
    if (process.platform !== 'win32') {
        assert.equal(statSync(file).mode & 0o777, 0o600);
    }
});

test('updateJsonFile aborts on corrupt file instead of overwriting', () => {
    const dir = tmp();
    const file = join(dir, 'config.json');
    writeFileSync(file, 'not json');
    assert.throws(() => updateJsonFile(file, (c) => { c.x = 1; }), CorruptJsonError);
    assert.equal(readFileSync(file, 'utf-8'), 'not json');
});

test('writeJsonAtomic creates parent dirs', () => {
    const dir = tmp();
    const file = join(dir, 'a', 'b', 'settings.json');
    writeJsonAtomic(file, { ok: true });
    assert.ok(existsSync(file));
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf-8')), { ok: true });
});

test('parsePort validates bounds', () => {
    assert.equal(parsePort('43128'), 43128);
    assert.equal(parsePort(8080), 8080);
    assert.equal(parsePort('99999'), null);
    assert.equal(parsePort('-1'), null);
    assert.equal(parsePort('abc'), null);
    assert.equal(parsePort(''), null);
    assert.equal(parsePort(0), null);
});

test('resolveAccountIndex matches exactly, never substring', () => {
    const accounts = [{ email: 'alice@gmail.com' }, { email: 'bob@gmail.com' }];
    assert.equal(resolveAccountIndex(accounts, '1'), 0);
    assert.equal(resolveAccountIndex(accounts, 'bob@gmail.com'), 1);
    assert.equal(resolveAccountIndex(accounts, 'BOB@GMAIL.COM'), 1);
    assert.equal(resolveAccountIndex(accounts, 'gmail.com'), -1);
    assert.equal(resolveAccountIndex(accounts, '1abc'), -1);
    assert.equal(resolveAccountIndex(accounts, '2.9'), -1);
    assert.equal(resolveAccountIndex(accounts, '3'), -1);
});

test('activeIndexAfterRemoval shifts correctly', () => {
    // [a,b,c], active b(1), remove a(0) -> active stays b, now index 0
    assert.equal(activeIndexAfterRemoval(1, 0, 2), 0);
    // remove active itself -> clamp to last
    assert.equal(activeIndexAfterRemoval(2, 2, 2), 1);
    // remove after active -> unchanged
    assert.equal(activeIndexAfterRemoval(0, 2, 2), 0);
    assert.equal(activeIndexAfterRemoval(0, 0, 0), 0);
});

test('compareSemver handles prerelease numbers', () => {
    assert.ok(compareSemver('1.0.0-alpha.10', '1.0.0-alpha.2') > 0);
    assert.ok(compareSemver('1.0.0', '1.0.0-alpha.10') > 0);
    assert.ok(compareSemver('v1.2.0', '1.10.0') < 0);
    assert.equal(compareSemver('1.0.1', '1.0.1'), 0);
});

test('reserved keys and slugify', () => {
    assert.ok(isReservedKey('__proto__'));
    assert.ok(isReservedKey('constructor'));
    assert.ok(!isReservedKey('my-alias'));
    assert.equal(slugifyProfile('My Profile!'), 'my-profile');
    assert.equal(slugifyProfile('日本語'), 'custom-profile');
});
