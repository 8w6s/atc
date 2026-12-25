/**
 * Regression tests for src/account-manager/storage.js:
 * cross-process lock + three-way merge, credential preservation,
 * corrupt/schema-invalid handling, save error propagation.
 * HOME is redirected to a temp dir before importing the module so the
 * real ~/.config/atc is never touched.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-storage-home-'));
process.env.HOME = tmpHome;

let storage;
before(async () => {
    storage = await import('../src/account-manager/storage.js');
});

function tmpAccountsPath(name) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `atc-storage-${name}-`));
    return path.join(dir, 'accounts.json');
}

function writePool(file, pool) {
    fs.writeFileSync(file, JSON.stringify(pool, null, 2), 'utf8');
}

function readPool(file) {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('saveAccounts keeps credentials regardless of source and preserves state/unknown fields', async () => {
    const file = tmpAccountsPath('creds');
    await storage.loadAccounts(file);
    await storage.saveAccounts(file, [
        { email: 'legacy@example.com', source: 'legacy-import', refreshToken: 'tok-legacy', consecutiveFailures: 2, coolingDownUntil: 123, cooldownReason: '429', invalidAt: 456, customField: { a: 1 } },
        { email: 'nosrc@example.com', apiKey: 'key-nosrc' },
        { email: 'both@example.com', source: 'oauth', refreshToken: 'tok', apiKey: 'key' }
    ], {}, 0);

    const disk = readPool(file);
    const byEmail = Object.fromEntries(disk.accounts.map(a => [a.email, a]));
    assert.equal(byEmail['legacy@example.com'].refreshToken, 'tok-legacy');
    assert.equal(byEmail['legacy@example.com'].consecutiveFailures, 2);
    assert.equal(byEmail['legacy@example.com'].coolingDownUntil, 123);
    assert.equal(byEmail['legacy@example.com'].cooldownReason, '429');
    assert.equal(byEmail['legacy@example.com'].invalidAt, 456);
    assert.deepEqual(byEmail['legacy@example.com'].customField, { a: 1 });
    assert.equal(byEmail['nosrc@example.com'].apiKey, 'key-nosrc');
    assert.equal(byEmail['both@example.com'].refreshToken, 'tok');
    assert.equal(byEmail['both@example.com'].apiKey, 'key');

    if (process.platform !== 'win32') {
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.equal(fs.statSync(`${file}.bak`).mode & 0o777, 0o600);
    }
    // .bak mirrors the just-saved file
    assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), fs.readFileSync(file, 'utf8'));
});

test('three-way merge: other-process additions kept, own deletions stick, field changes combine', async () => {
    const file = tmpAccountsPath('merge');
    writePool(file, {
        accounts: [
            { email: 'a@example.com', source: 'oauth', refreshToken: 'tokA', enabled: true, lastUsed: 1 },
            { email: 'b@example.com', source: 'oauth', refreshToken: 'tokB', enabled: true }
        ],
        settings: { x: 1, y: 1 },
        activeIndex: 0
    });
    const loaded = await storage.loadAccounts(file);

    // Another process: modifies A's lastUsed, adds C, changes settings y,
    // adds settings z, switches active to C.
    const diskNow = readPool(file);
    diskNow.accounts[0].lastUsed = 999;
    diskNow.accounts.push({ email: 'c@example.com', source: 'oauth', refreshToken: 'tokC', enabled: true });
    diskNow.settings = { x: 1, y: 2, z: 3 };
    diskNow.activeIndex = 2;
    writePool(file, diskNow);

    // This process: disables A (and its copy lacks the credential),
    // deletes B, changes settings x, active unchanged (still A).
    const incomingA = { ...loaded.accounts[0], enabled: false };
    delete incomingA.refreshToken;
    const merged = await storage.saveAccounts(file, [incomingA], { x: 9, y: 1 }, 0);

    const emails = merged.accounts.map(a => a.email);
    assert.deepEqual(emails, ['a@example.com', 'c@example.com']); // B deleted, C kept
    const a = merged.accounts[0];
    assert.equal(a.enabled, false); // our change
    assert.equal(a.lastUsed, 999); // their change
    assert.equal(a.refreshToken, 'tokA'); // credential never lost
    assert.deepEqual(merged.settings, { x: 9, y: 2, z: 3 });
    assert.equal(merged.accounts[merged.activeIndex].email, 'c@example.com'); // disk active kept

    // Now this process deliberately switches active back to A.
    const merged2 = await storage.saveAccounts(file, merged.accounts, merged.settings, 0);
    assert.equal(merged2.accounts[merged2.activeIndex].email, 'a@example.com');
});

test('account deleted by another process is not resurrected by an unchanged save', async () => {
    const file = tmpAccountsPath('resurrect');
    writePool(file, {
        accounts: [
            { email: 'a@example.com', source: 'oauth', refreshToken: 'tokA' },
            { email: 'b@example.com', source: 'oauth', refreshToken: 'tokB' }
        ],
        settings: {},
        activeIndex: 0
    });
    const loaded = await storage.loadAccounts(file);

    // Other process deletes B.
    const diskNow = readPool(file);
    diskNow.accounts = diskNow.accounts.filter(a => a.email !== 'b@example.com');
    writePool(file, diskNow);

    const merged = await storage.saveAccounts(file, loaded.accounts, loaded.settings, 0);
    assert.deepEqual(merged.accounts.map(a => a.email), ['a@example.com']);
});

test('schema-invalid main file is preserved and restored from .bak', async () => {
    const file = tmpAccountsPath('schema');
    writePool(`${file}.bak`, {
        accounts: [{ email: 'bak@example.com', source: 'oauth', refreshToken: 'tokBak' }],
        settings: {},
        activeIndex: 0
    });
    fs.writeFileSync(file, JSON.stringify({ accounts: 'not-an-array' }), 'utf8');

    const loaded = await storage.loadAccounts(file);
    assert.deepEqual(loaded.accounts.map(a => a.email), ['bak@example.com']);
    assert.equal(loaded.accounts[0].refreshToken, 'tokBak');

    const siblings = fs.readdirSync(path.dirname(file));
    assert.ok(siblings.some(name => name.includes('.corrupt-')), 'corrupt file preserved');
    // Main file restored from backup so other processes see the pool.
    assert.deepEqual(readPool(file).accounts.map(a => a.email), ['bak@example.com']);
});

test('corrupt main + corrupt/missing backup throws instead of returning an empty pool', async () => {
    const file = tmpAccountsPath('bothbad');
    fs.writeFileSync(file, 'null', 'utf8'); // JSON root null = schema corrupt
    await assert.rejects(() => storage.loadAccounts(file), /corrupt/);
    const siblings = fs.readdirSync(path.dirname(file));
    assert.ok(siblings.some(name => name.includes('.corrupt-')), 'corrupt file preserved');

    const file2 = tmpAccountsPath('bothbad2');
    fs.writeFileSync(file2, '{broken json', 'utf8');
    fs.writeFileSync(`${file2}.bak`, JSON.stringify({ accounts: [null] }), 'utf8');
    await assert.rejects(() => storage.loadAccounts(file2), /backup/);
});

test('load dedups case-insensitive emails, skips invalid entries, validates activeIndex/settings', async () => {
    const file = tmpAccountsPath('dedup');
    writePool(file, {
        accounts: [
            { email: 'Dup@Example.com', source: 'oauth' },
            { email: 'dup@example.com', source: 'oauth', refreshToken: 'tokDup' },
            { source: 'oauth', refreshToken: 'no-email' },
            { email: 'not-an-email' },
            { email: 'ok@example.com', source: 'manual', apiKey: 'k' }
        ],
        settings: 'nope',
        activeIndex: 99
    });
    const loaded = await storage.loadAccounts(file);
    assert.equal(loaded.accounts.length, 2);
    const dup = loaded.accounts.find(a => a.email.toLowerCase() === 'dup@example.com');
    assert.equal(dup.refreshToken, 'tokDup'); // credential-bearing copy kept
    assert.deepEqual(loaded.settings, {});
    assert.equal(loaded.activeIndex, 0);

    writePool(file, { accounts: [{ email: 'a@example.com' }], settings: {}, activeIndex: -1 });
    assert.equal((await storage.loadAccounts(file)).activeIndex, 0);
    writePool(file, { accounts: [{ email: 'a@example.com' }], settings: {}, activeIndex: 0.5 });
    assert.equal((await storage.loadAccounts(file)).activeIndex, 0);
});

test('saveAccounts throws on lock timeout and breaks stale locks', async () => {
    const file = tmpAccountsPath('lock');
    await storage.loadAccounts(file);

    // Fresh lock held by "another process" -> timeout, no unlocked write.
    fs.writeFileSync(`${file}.lock`, '999999:held', 'utf8');
    process.env.ATC_ACCOUNT_LOCK_TIMEOUT_MS = '300';
    process.env.ATC_ACCOUNT_LOCK_STALE_MS = '60000';
    try {
        await assert.rejects(
            () => storage.saveAccounts(file, [{ email: 'a@example.com' }], {}, 0),
            /Timed out/
        );
        assert.equal(fs.existsSync(file), false);

        // Same lock, now stale -> broken and save proceeds.
        const old = new Date(Date.now() - 120000);
        fs.utimesSync(`${file}.lock`, old, old);
        process.env.ATC_ACCOUNT_LOCK_STALE_MS = '1000';
        await storage.saveAccounts(file, [{ email: 'a@example.com' }], {}, 0);
        assert.equal(readPool(file).accounts.length, 1);
        assert.equal(fs.existsSync(`${file}.lock`), false); // released
    } finally {
        delete process.env.ATC_ACCOUNT_LOCK_TIMEOUT_MS;
        delete process.env.ATC_ACCOUNT_LOCK_STALE_MS;
        fs.rmSync(`${file}.lock`, { force: true });
    }
});

test('saveAccounts propagates write failures instead of swallowing them', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-storage-blocked-'));
    const blocker = path.join(dir, 'blocker');
    fs.writeFileSync(blocker, 'file, not a directory', 'utf8');
    await assert.rejects(
        () => storage.saveAccounts(path.join(blocker, 'accounts.json'), [{ email: 'a@example.com' }], {}, 0)
    );
    await assert.rejects(
        () => storage.saveAccounts(tmpAccountsPath('badinput'), [{ source: 'oauth' }], {}, 0),
        /valid email/
    );
});
