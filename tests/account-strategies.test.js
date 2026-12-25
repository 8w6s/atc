import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-account-test-'));
process.chdir(process.env.HOME);

const { config } = await import('../src/config.js');
const { WarmupStrategy } = await import('../src/account-manager/strategies/warmup-strategy.js');
const { CustomStrategy } = await import('../src/account-manager/strategies/custom-strategy.js');
const { HybridStrategy } = await import('../src/account-manager/strategies/hybrid-strategy.js');
const { PipelinedStrategy } = await import('../src/account-manager/strategies/pipelined-strategy.js');
const { SessionStrategy } = await import('../src/account-manager/strategies/session-strategy.js');
const { WeeklyGuardStrategy } = await import('../src/account-manager/strategies/weekly-guard-strategy.js');
const { findCustomProfile, listCustomProfiles } = await import('../src/account-manager/strategies/index.js');

const acc = (email, extra = {}) => ({ email, enabled: true, isInvalid: false, modelRateLimits: {}, lastUsed: 0, ...extra });
const fresh = (email, extra = {}) => acc(email, { addedAt: new Date().toISOString(), ...extra });
const seasoned = (email, extra = {}) => acc(email, { addedAt: new Date(Date.now() - 7 * 24 * 3600e3).toISOString(), ...extra });

test('warmup: fresh account never bursts while a seasoned account exists', () => {
    const pool = [seasoned('old@example.com'), fresh('new@example.com')];
    const strategy = new WarmupStrategy({});
    const picks = [];
    let idx = 0;
    for (let i = 0; i < 12; i++) {
        const r = strategy.selectAccount(pool, 'opus', { currentIndex: idx });
        assert.ok(r.account);
        picks.push(r.account.email);
        idx = r.index;
    }
    const freshPicks = picks.filter(e => e === 'new@example.com').length;
    assert.ok(freshPicks >= 1 && freshPicks <= 2, `fresh picks=${freshPicks} in ${picks}`);
    for (let i = 1; i < picks.length; i++) {
        assert.ok(!(picks[i] === 'new@example.com' && picks[i - 1] === 'new@example.com'),
            `consecutive fresh picks in ${picks}`);
    }
});

test('warmup: drips interleave with seasoned selections', () => {
    const pool = [seasoned('old@example.com'), fresh('new@example.com')];
    const strategy = new WarmupStrategy({ warmup: { minDripGapMs: 0, seasonedBetweenDrips: 2, dripCap: 10 } });
    const picks = [];
    let idx = 0;
    for (let i = 0; i < 9; i++) {
        const r = strategy.selectAccount(pool, 'opus', { currentIndex: idx });
        picks.push(r.account.email === 'new@example.com' ? 'F' : 'S');
        idx = r.index;
    }
    // One drip, then at least two seasoned, repeat — never F,F.
    assert.equal(picks.join(''), 'FSSFSSFSS');
});

test('warmup: all-fresh pool respects cap distribution, cap is soft at the limit', () => {
    const pool = [fresh('f1@example.com'), fresh('f2@example.com')];
    const strategy = new WarmupStrategy({ warmup: { minDripGapMs: 0, dripCap: 2, windowMs: 45 * 60e3 } });
    const picks = [];
    for (let i = 0; i < 6; i++) {
        const r = strategy.selectAccount(pool, 'opus', { currentIndex: 0 });
        assert.ok(r.account, 'must not stall when only fresh accounts exist');
        picks.push(r.account.email);
    }
    // First four are spread across both accounts (cap 2 each), not f1 x4.
    assert.deepEqual(picks.slice(0, 4).sort(), ['f1@example.com', 'f1@example.com', 'f2@example.com', 'f2@example.com']);
});

test('custom: disabling the daily slot mid-day backfills another account', () => {
    const a = acc('a@example.com');
    const b = acc('b@example.com');
    const c = acc('c@example.com');
    const strategy = new CustomStrategy(
        { name: 'Daily One', baseCore: 'day-slots', maxDailyAccounts: 1, minStaySec: 0, requireIdleGap: false, floor5hPct: 0, floorWeeklyPct: 0 },
        {}
    );
    let r = strategy.selectAccount([a, b, c], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'a@example.com');

    a.enabled = false; // daily slot disabled mid-day
    r = strategy.selectAccount([a, b, c], 'opus', { currentIndex: 0 });
    assert.ok(r.account, 'must not return null for the rest of the day');
    assert.notEqual(r.account.email, 'a@example.com');

    // Deleting the slot account entirely also backfills.
    const pool2 = [acc('x@example.com'), acc('y@example.com')];
    const s2 = new CustomStrategy(
        { name: 'Daily One 2', baseCore: 'day-slots', maxDailyAccounts: 1, minStaySec: 0, requireIdleGap: false, floor5hPct: 0, floorWeeklyPct: 0 },
        {}
    );
    r = s2.selectAccount(pool2, 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'x@example.com');
    r = s2.selectAccount([pool2[1]], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'y@example.com');
});

test('custom: current account outside daily set does not exceed daily cap', () => {
    const a = acc('a@example.com');
    const b = acc('b@example.com');
    const strategy = new CustomStrategy(
        { name: 'Daily One', baseCore: 'day-slots', maxDailyAccounts: 1, minStaySec: 0, requireIdleGap: false, floor5hPct: 0, floorWeeklyPct: 0 },
        {}
    );
    let r = strategy.selectAccount([a, b], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'a@example.com');
    // External state now points at b, but b is outside today's set and a
    // is usable: selection must come back to a, not serve from b.
    r = strategy.selectAccount([a, b], 'opus', { currentIndex: 1 });
    assert.equal(r.account.email, 'a@example.com');
});

test('custom: outside-daily current serves only when no in-set alternative', () => {
    const a = acc('a@example.com');
    const b = acc('b@example.com');
    const strategy = new CustomStrategy(
        { name: 'Daily One', baseCore: 'day-slots', maxDailyAccounts: 1, minStaySec: 0, requireIdleGap: false, floor5hPct: 0, floorWeeklyPct: 0 },
        {}
    );
    let r = strategy.selectAccount([a, b], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'a@example.com');
    a.modelRateLimits = { opus: { isRateLimited: true, resetTime: Date.now() + 3600e3 } };
    r = strategy.selectAccount([a, b], 'opus', { currentIndex: 1 });
    assert.equal(r.account.email, 'b@example.com'); // no alternative: soft cap
});

test('custom slug collisions resolve to distinct profiles (incl. unicode names)', () => {
    const profiles = [
        { name: 'My Mode!', maxDailyAccounts: 1 },
        { name: 'My Mode?', maxDailyAccounts: 2 },
        { name: '日本語モード', maxDailyAccounts: 3 },
        { name: '한국어 모드', maxDailyAccounts: 4 },
        { name: 'Unique Mode', maxDailyAccounts: 5 }
    ];
    const listed = listCustomProfiles(profiles);
    const ids = listed.map(p => p.id);
    assert.equal(new Set(ids).size, ids.length, `ids not unique: ${ids}`);
    assert.equal(listed[4].id, 'unique-mode'); // non-colliding slug unchanged

    for (let i = 0; i < profiles.length; i++) {
        const found = findCustomProfile(`custom:${ids[i]}`, profiles);
        assert.equal(found.name, profiles[i].name);
        assert.equal(found.maxDailyAccounts, profiles[i].maxDailyAccounts);
        assert.equal(found.id, ids[i]);
    }
    // Legacy plain slug still resolves (first match) instead of failing.
    assert.equal(findCustomProfile('custom:unique-mode', profiles).name, 'Unique Mode');

    const identical = listCustomProfiles([{ name: 'Same', maxDailyAccounts: 1 }, { name: 'Same', maxDailyAccounts: 1 }]);
    assert.notEqual(identical[0].id, identical[1].id);
});

test('quota of another model does not rotate session/custom/weekly strategies', () => {
    const lowOther = {
        quota: {
            lastChecked: Date.now(),
            models: {
                'gemini-3.8-flash-high': { remainingFraction: 0.01, resetTime: new Date(Date.now() + 3600e3).toISOString() },
                'argon-weekly': { remainingFraction: 0.01, resetTime: new Date(Date.now() + 7 * 24 * 3600e3).toISOString() }
            }
        }
    };
    const a = acc('a@example.com', lowOther);
    const b = acc('b@example.com', { quota: { lastChecked: Date.now(), models: { opus: { remainingFraction: 0.95 } } } });

    // Session: opus quota unknown for a -> no emergency handover.
    const session = new SessionStrategy({});
    assert.equal(session.selectAccount([a, b], 'opus', { currentIndex: 0 }).account.email, 'a@example.com');
    // But a genuinely low opus quota does hand over.
    const aLow = acc('a@example.com', { quota: { lastChecked: Date.now(), models: { opus: { remainingFraction: 0.01 } } } });
    const session2 = new SessionStrategy({});
    assert.equal(session2.selectAccount([aLow, b], 'opus', { currentIndex: 0 }).account.email, 'b@example.com');

    // Custom floors: flash/argon depletion must not block opus.
    const custom = new CustomStrategy(
        { name: 'Floors', baseCore: 'day-slots', maxDailyAccounts: 0, minStaySec: 0, requireIdleGap: false, floor5hPct: 15, floorWeeklyPct: 15 },
        {}
    );
    assert.equal(custom.selectAccount([a, b], 'opus', { currentIndex: 0 }).account.email, 'a@example.com');

    // Weekly guard: argon weekly depletion must not rotate an opus request.
    const weekly = new WeeklyGuardStrategy({});
    assert.equal(weekly.selectAccount([a, b], 'opus', { currentIndex: 0 }).account.email, 'a@example.com');
});

test('pipelined state is keyed by email+model', () => {
    const a = acc('a@example.com', {
        quota: { lastChecked: Date.now(), models: { opus: { remainingFraction: 0.9 }, flash: { remainingFraction: 0.9 } } }
    });
    const b = acc('b@example.com', {
        quota: { lastChecked: Date.now(), models: { opus: { remainingFraction: 0.9 }, flash: { remainingFraction: 0.9 } } }
    });
    const strategy = new PipelinedStrategy({ minStaySec: 0, stepThreshold: 0.05, requestThreshold: 100 });
    let r = strategy.selectAccount([a, b], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'a@example.com');
    // Opus quota drops 10 points on a, but a flash request must not rotate
    // because of opus consumption.
    a.quota.models.opus.remainingFraction = 0.8;
    r = strategy.selectAccount([a, b], 'flash', { currentIndex: 0 });
    assert.equal(r.account.email, 'a@example.com');
    // The next opus request sees the step consumption and rotates.
    r = strategy.selectAccount([a, b], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'b@example.com');
});

test('hybrid: quotaThreshold=0 disables critical exclusion (per-account and global)', () => {
    const lowQuota = (email, extra = {}) => acc(email, {
        quota: { lastChecked: Date.now(), models: { opus: { remainingFraction: 0.01 } } },
        ...extra
    });
    const healthyUnknown = acc('b@example.com');
    // Weight quota at 0 and health heavily so the low-quota account wins
    // whenever it is not excluded; the other account is health-damaged.
    const makeHybrid = () => {
        const h = new HybridStrategy({ weights: { health: 10, tokens: 5, quota: 0, lru: 0 } });
        h.getHealthTracker().recordFailure('b@example.com');
        return h;
    };
    const savedGlobal = config.globalQuotaThreshold;
    try {
        // Global threshold 0 = disabled: low-quota account stays eligible.
        config.globalQuotaThreshold = 0;
        let r = makeHybrid().selectAccount([lowQuota('a@example.com'), healthyUnknown], 'opus', { currentIndex: 0 });
        assert.equal(r.account.email, 'a@example.com');

        // Global threshold active: low-quota account is excluded.
        config.globalQuotaThreshold = 0.10;
        r = makeHybrid().selectAccount([lowQuota('a@example.com'), healthyUnknown], 'opus', { currentIndex: 0 });
        assert.equal(r.account.email, 'b@example.com');

        // Per-account 0 overrides the active global threshold.
        r = makeHybrid().selectAccount(
            [lowQuota('a@example.com', { quotaThreshold: 0 }), healthyUnknown], 'opus', { currentIndex: 0 });
        assert.equal(r.account.email, 'a@example.com');
    } finally {
        config.globalQuotaThreshold = savedGlobal;
    }
});

test('hybrid: refund only for actually consumed tokens, never repeated', () => {
    const a = acc('a@example.com');
    const hybrid = new HybridStrategy({
        tokenBucket: { maxTokens: 20, tokensPerMinute: 0, initialTokens: 10 }
    });
    const tokens = () => hybrid.getTokenBucketTracker().getTokens('a@example.com');

    // Failure without any selection: no refund minted.
    hybrid.onFailure(a, 'opus');
    assert.equal(tokens(), 10);

    let r = hybrid.selectAccount([a], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'a@example.com');
    assert.equal(tokens(), 9);
    hybrid.onFailure(a, 'opus');
    assert.equal(tokens(), 10);
    hybrid.onFailure(a, 'opus'); // repeated notification must not mint
    assert.equal(tokens(), 10);

    // Drain the bucket via successful selections, then lastResort selects
    // without consuming; its failure must not refund.
    for (let i = 0; i < 10; i++) {
        hybrid.selectAccount([a], 'opus', { currentIndex: 0 });
        hybrid.onSuccess(a, 'opus');
    }
    assert.equal(tokens(), 0);
    r = hybrid.selectAccount([a], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'a@example.com');
    assert.equal(r.waitMs, 500); // lastResort throttle
    hybrid.onFailure(a, 'opus');
    assert.equal(tokens(), 0);
});

test('hybrid: junk tracker/weight config produces finite scores', () => {
    const a = acc('a@example.com');
    const b = acc('b@example.com');
    const hybrid = new HybridStrategy({
        healthScore: { initial: NaN, maxScore: Infinity },
        tokenBucket: { maxTokens: 0, tokensPerMinute: 0, initialTokens: 0 },
        weights: { health: NaN, tokens: Infinity, quota: 3, lru: 0.1 }
    });
    const r = hybrid.selectAccount([a, b], 'opus', { currentIndex: 0 });
    assert.ok(r.account);
});

test('session: idleBreakSec=0 disables the idle gap requirement', () => {
    const realNow = Date.now;
    let now = realNow();
    Date.now = () => now;
    try {
        const run = (idleBreakSec) => {
            const a = acc('a@example.com');
            const b = acc('b@example.com');
            const strategy = new SessionStrategy({ idleBreakSec });
            let idx = 0;
            let switchedAt = null;
            // Requests every 2 minutes for just over an hour: the session
            // block expires while the idle gap is only ever 2 minutes.
            for (let minute = 0; minute <= 62; minute += 2) {
                now = realNow() + minute * 60e3;
                const r = strategy.selectAccount([a, b], 'opus', { currentIndex: idx });
                idx = r.index;
                if (r.account.email === 'b@example.com') { switchedAt = minute; break; }
            }
            return switchedAt;
        };
        assert.ok(run(0) !== null, 'idleBreakSec=0 should allow handover after the session block');
        now = realNow();
        assert.equal(run(180), null, 'idleBreakSec=180 should block handover with only 2m idle gaps');
    } finally {
        Date.now = realNow;
    }
});

test('day-split: disabled primary slot is re-elected mid-day', async () => {
    const { DaySplitStrategy } = await import('../src/account-manager/strategies/day-split-strategy.js');
    const a = acc('a@example.com');
    const b = acc('b@example.com');
    const c = acc('c@example.com');
    const strategy = new DaySplitStrategy({});
    let r = strategy.selectAccount([a, b, c], 'opus', { currentIndex: 0 });
    assert.equal(r.account.email, 'a@example.com');
    a.enabled = false;
    r = strategy.selectAccount([a, b, c], 'opus', { currentIndex: 0 });
    assert.ok(r.account);
    assert.notEqual(r.account.email, 'a@example.com');
});

test('hybrid: rate-limit notification settles without refund', () => {
    const a = acc('a@example.com');
    const hybrid = new HybridStrategy({ tokenBucket: { maxTokens: 20, tokensPerMinute: 0, initialTokens: 10 } });
    const tokens = () => hybrid.getTokenBucketTracker().getTokens('a@example.com');
    hybrid.selectAccount([a], 'opus', { currentIndex: 0 });
    assert.equal(tokens(), 9);
    hybrid.onRateLimit(a, 'opus');
    hybrid.onFailure(a, 'opus'); // already settled: no refund
    assert.equal(tokens(), 9);
});
