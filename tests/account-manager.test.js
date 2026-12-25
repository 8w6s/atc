import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-account-test-'));
process.env.HOME = tmpHome;
process.chdir(tmpHome);

const { config } = await import('../src/config.js');
const { AccountManager } = await import('../src/account-manager/index.js');

let fileCounter = 0;
function writeAccounts(accounts, activeIndex = 0) {
    const file = path.join(tmpHome, `accounts-${++fileCounter}.json`);
    fs.writeFileSync(file, JSON.stringify({ accounts, settings: {}, activeIndex }));
    return file;
}
const oauth = (email, extra = {}) => ({
    email, source: 'oauth', refreshToken: `refresh-${email}`, enabled: true, ...extra
});

test('hourly cap counts at selection: parallel burst and failures are capped', async () => {
    const savedCap = config.hourlyAccountCap;
    config.hourlyAccountCap = 2;
    try {
        const file = writeAccounts([oauth('a@example.com')]);
        const manager = new AccountManager(file);
        await manager.initialize('sticky');

        // Two selections without any success notification already fill the cap.
        const first = manager.selectAccount('opus');
        assert.equal(first.account.email, 'a@example.com');
        manager.notifyFailure(first.account, 'opus'); // failure still counts
        const second = manager.selectAccount('opus');
        assert.equal(second.account.email, 'a@example.com');
        assert.equal(manager.getHourlyRequestCount('a@example.com'), 2);
        const third = manager.selectAccount('opus');
        assert.equal(third.account, null, 'burst beyond hourly cap must be blocked at select time');
    } finally {
        config.hourlyAccountCap = savedCap;
    }
});

test('hourly reservation can be released before upstream, not after settle', async () => {
    const file = writeAccounts([oauth('a@example.com')]);
    const manager = new AccountManager(file);
    await manager.initialize('sticky');

    const r = manager.selectAccount('opus');
    assert.ok(r.reservationId);
    assert.equal(manager.getHourlyRequestCount('a@example.com'), 1);
    assert.equal(manager.releaseHourlyReservation(r.reservationId), true);
    assert.equal(manager.getHourlyRequestCount('a@example.com'), 0);
    assert.equal(manager.releaseHourlyReservation(r.reservationId), false);

    const r2 = manager.selectAccount('opus');
    manager.notifySuccess(r2.account, 'opus');
    assert.equal(manager.releaseHourlyReservation(r2.reservationId), false);
    assert.equal(manager.getHourlyRequestCount('a@example.com'), 1);
});

test('cooldown: availability, isAllRateLimited and min-wait agree', async () => {
    const file = writeAccounts([oauth('a@example.com')]);
    const manager = new AccountManager(file);
    await manager.initialize('sticky');

    manager.markRateLimited('A@EXAMPLE.com', 60_000, null); // account-wide cooldown, case-insensitive
    const account = manager.getAllAccounts()[0];
    assert.deepEqual(Object.keys(account.modelRateLimits || {}), []);
    assert.equal(manager.getAvailableAccounts('opus').length, 0);
    assert.equal(manager.isAllRateLimited('opus'), true);
    const wait = manager.getMinWaitTimeMs('opus');
    assert.ok(wait > 50_000 && wait <= 60_000, `wait=${wait}`);
    assert.equal(manager.selectAccount('opus').account, null);

    manager.clearAccountCooldown('a@example.com');
    assert.equal(manager.getAvailableAccounts('opus').length, 1);
    assert.equal(manager.isAllRateLimited('opus'), false);
    assert.equal(manager.getMinWaitTimeMs('opus'), 0);
});

test('all invalid: min-wait 0 and not reported as rate-limited', async () => {
    const file = writeAccounts([oauth('a@example.com', { isInvalid: true })]);
    const manager = new AccountManager(file);
    await manager.initialize('sticky');
    assert.equal(manager.isAllAccountsInvalid(), true);
    assert.equal(manager.isAllRateLimited('opus'), false);
    assert.equal(manager.getMinWaitTimeMs('opus'), 0);
});

test('activeIndex negative/float/out-of-range is clamped', async () => {
    // Float may be floored by the manager or rejected to 0 by storage
    // validation; either way it must land on a valid account.
    for (const [activeIndex, expected] of [[-3, 0], [99, 0], ['junk', 0]]) {
        const file = writeAccounts([oauth('a@example.com'), oauth('b@example.com')], activeIndex);
        const manager = new AccountManager(file);
        await manager.initialize('sticky');
        assert.equal(manager.getCurrentIndex(), expected, `activeIndex=${activeIndex}`);
        assert.ok(manager.getCurrentAccount());
    }
    const floatFile = writeAccounts([oauth('a@example.com'), oauth('b@example.com')], 1.9);
    const floatManager = new AccountManager(floatFile);
    await floatManager.initialize('sticky');
    assert.ok([0, 1].includes(floatManager.getCurrentIndex()));
    assert.ok(floatManager.getCurrentAccount());
});

test('reload keeps CLI strategy override and strategy state', async () => {
    const file = writeAccounts([oauth('a@example.com'), oauth('b@example.com')]);
    const manager = new AccountManager(file);
    await manager.initialize('hybrid');
    const account = manager.getAllAccounts()[0];
    manager.notifyFailure(account, 'opus'); // health 70 -> ~50 (plus passive recovery)
    const damaged = manager.getHealthTracker().getScore(account.email);
    assert.ok(damaged > 49 && damaged < 51, `score=${damaged}`);

    await manager.reload();
    assert.equal(manager.getStrategyName(), 'hybrid', 'CLI override must survive reload');
    const afterReload = manager.getHealthTracker().getScore(account.email);
    assert.ok(afterReload > 49 && afterReload < 51,
        `strategy state must not reset when nothing changed (score=${afterReload})`);

    // Repeat initialize with no change is a no-op for state as well.
    await manager.initialize();
    const afterInit = manager.getHealthTracker().getScore(account.email);
    assert.ok(afterInit > 49 && afterInit < 51, `score=${afterInit}`);
});

test('reload clears hourly/cache state of replaced credentials only', async () => {
    const file = writeAccounts([oauth('a@example.com'), oauth('b@example.com')]);
    const manager = new AccountManager(file);
    await manager.initialize('sticky');
    manager.selectAccount('opus'); // reserves hourly for a
    assert.equal(manager.getHourlyRequestCount('a@example.com'), 1);

    // Same credentials on disk: hourly count survives reload.
    await manager.reload();
    assert.equal(manager.getHourlyRequestCount('a@example.com'), 1);

    // Same email, different credential (delete + re-add): stale state cleared.
    fs.writeFileSync(file, JSON.stringify({
        accounts: [oauth('a@example.com', { refreshToken: 'brand-new-credential' }), oauth('b@example.com')],
        settings: {},
        activeIndex: 0
    }));
    await manager.reload();
    assert.equal(manager.getHourlyRequestCount('a@example.com'), 0);
});

test('concurrent initialize/reload are serialized and consistent', async () => {
    const file = writeAccounts([oauth('a@example.com'), oauth('b@example.com')]);
    const manager = new AccountManager(file);
    await Promise.all([
        manager.initialize('sticky'),
        manager.initialize('sticky'),
        manager.reload(),
        manager.initialize()
    ]);
    assert.equal(manager.getAccountCount(), 2);
    assert.equal(manager.getStrategyName(), 'sticky');
    assert.ok(manager.selectAccount('opus').account);
});

test('quota floor uses exact model: other model depletion does not block', async () => {
    const savedFloor = config.globalQuotaThreshold;
    const savedWeekly = config.weeklyQuotaThreshold;
    config.globalQuotaThreshold = 0.10;
    config.weeklyQuotaThreshold = 0.05;
    try {
        const depletedFlash = oauth('a@example.com', {
            quota: {
                lastChecked: Date.now(),
                models: {
                    'gemini-3.8-flash-high': { remainingFraction: 0.01 },
                    'argon-weekly': { remainingFraction: 0.01, resetTime: new Date(Date.now() + 7 * 24 * 3600e3).toISOString() }
                }
            }
        });
        const healthy = oauth('b@example.com', {
            quota: { lastChecked: Date.now(), models: { opus: { remainingFraction: 0.9 } } }
        });
        const file = writeAccounts([depletedFlash, healthy]);
        const manager = new AccountManager(file);
        await manager.initialize('sticky');
        // Sticky on a: opus quota unknown for a, so floors must not block it.
        const r = manager.selectAccount('opus');
        assert.equal(r.account.email, 'a@example.com');
    } finally {
        config.globalQuotaThreshold = savedFloor;
        config.weeklyQuotaThreshold = savedWeekly;
    }
});
