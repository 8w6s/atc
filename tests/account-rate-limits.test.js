import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolate HOME before importing anything that loads config from disk.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atc-account-test-'));
process.chdir(process.env.HOME);

const {
    getAvailableAccounts,
    isAllRateLimited,
    getMinWaitTimeMs,
    markRateLimited,
    markInvalid,
    clearInvalid,
    getRateLimitInfo,
    markAccountCoolingDown,
    normalizeEmail
} = await import('../src/account-manager/rate-limits.js');
const { getModelQuotaFraction, getWeeklyQuotaFraction } = await import('../src/account-manager/strategies/quota-utils.js');
const { TokenBucketTracker } = await import('../src/account-manager/strategies/trackers/token-bucket-tracker.js');
const { HealthTracker } = await import('../src/account-manager/strategies/trackers/health-tracker.js');
const { QuotaTracker } = await import('../src/account-manager/strategies/trackers/quota-tracker.js');

const acc = (email, extra = {}) => ({ email, enabled: true, isInvalid: false, modelRateLimits: {}, ...extra });

test('cooldown excludes account from available and drives min-wait', () => {
    const a = acc('a@example.com');
    const b = acc('b@example.com');
    markAccountCoolingDown([a, b], 'a@example.com', 60_000);
    assert.deepEqual(getAvailableAccounts([a, b], 'model-x').map(x => x.email), ['b@example.com']);
    assert.equal(isAllRateLimited([a, b], 'model-x'), false);
    assert.equal(getMinWaitTimeMs([a, b], 'model-x'), 0);

    markAccountCoolingDown([a, b], 'b@example.com', 30_000);
    assert.equal(getAvailableAccounts([a, b], 'model-x').length, 0);
    assert.equal(isAllRateLimited([a, b], 'model-x'), true);
    const wait = getMinWaitTimeMs([a, b], 'model-x');
    assert.ok(wait > 20_000 && wait <= 30_000, `wait=${wait}`);
});

test('min-wait is max(cooldown, model limit) per account, min across accounts', () => {
    const a = acc('a@example.com');
    const b = acc('b@example.com');
    markRateLimited([a], 'a@example.com', 10_000, 'model-x');
    markAccountCoolingDown([a], 'a@example.com', 50_000); // a recovers at 50s
    markRateLimited([b], 'b@example.com', 20_000, 'model-x'); // b recovers at 20s
    assert.equal(isAllRateLimited([a, b], 'model-x'), true);
    const wait = getMinWaitTimeMs([a, b], 'model-x');
    assert.ok(wait > 10_000 && wait <= 20_000, `wait=${wait}`);
    // A different model is only blocked by a's account-wide cooldown.
    assert.equal(isAllRateLimited([a, b], 'model-y'), false);
    assert.deepEqual(getAvailableAccounts([a, b], 'model-y').map(x => x.email), ['b@example.com']);
});

test('all invalid/disabled: waiting is pointless (not rate-limited, min-wait 0)', () => {
    const invalid = acc('a@example.com', { isInvalid: true });
    const disabled = acc('b@example.com', { enabled: false });
    assert.equal(isAllRateLimited([invalid, disabled], 'model-x'), false);
    assert.equal(getMinWaitTimeMs([invalid, disabled], 'model-x'), 0);
    assert.equal(isAllRateLimited([], 'model-x'), false);
    assert.equal(getMinWaitTimeMs([], 'model-x'), 0);
});

test('markRateLimited with null/undefined model applies account cooldown, no bogus keys', () => {
    for (const modelId of [null, undefined, '']) {
        const a = acc('a@example.com');
        assert.equal(markRateLimited([a], 'a@example.com', 45_000, modelId), true);
        assert.deepEqual(Object.keys(a.modelRateLimits), []);
        assert.ok(a.coolingDownUntil > Date.now() + 40_000);
        assert.equal(getAvailableAccounts([a], 'any-model').length, 0);
        const info = getRateLimitInfo([a], 'a@example.com', 'any-model');
        assert.equal(info.isRateLimited, true);
        assert.ok(info.waitMs > 40_000);
    }
});

test('email lookups are case-insensitive and duplicates are all mutated', () => {
    const a1 = acc('User@Example.com');
    const a2 = acc('user@example.com');
    const other = acc('other@example.com');
    const pool = [a1, a2, other];
    assert.equal(normalizeEmail('  User@Example.COM '), 'user@example.com');

    markRateLimited(pool, 'USER@example.com', 60_000, 'model-x');
    assert.ok(a1.modelRateLimits['model-x'].isRateLimited);
    assert.ok(a2.modelRateLimits['model-x'].isRateLimited);
    assert.deepEqual(Object.keys(other.modelRateLimits), []);

    markInvalid(pool, 'user@EXAMPLE.com', 'revoked');
    assert.equal(a1.isInvalid, true);
    assert.equal(a2.isInvalid, true);
    assert.equal(other.isInvalid, false);
    clearInvalid(pool, 'User@example.com');
    assert.equal(a1.isInvalid, false);
    assert.equal(a2.isInvalid, false);
});

test('quota fraction is exact-model only; unknown never substitutes', () => {
    const account = acc('a@example.com', {
        quota: {
            lastChecked: Date.now(),
            models: {
                'gemini-3.8-flash-high': { remainingFraction: 0.01, resetTime: new Date(Date.now() + 3600e3).toISOString() },
                'opus': { remainingFraction: 0.9, resetTime: new Date(Date.now() + 3600e3).toISOString() }
            }
        }
    });
    assert.equal(getModelQuotaFraction(account, 'opus'), 0.9);
    assert.equal(getModelQuotaFraction(account, 'sonnet'), null);
    assert.equal(getModelQuotaFraction(account, null), null);
    assert.equal(getModelQuotaFraction(account, undefined), null);
});

test('weekly fraction only from the same model weekly window or explicit field', () => {
    const in7d = new Date(Date.now() + 7 * 24 * 3600e3).toISOString();
    const in2h = new Date(Date.now() + 2 * 3600e3).toISOString();
    const account = acc('a@example.com', {
        quota: {
            models: {
                'argon-weekly': { remainingFraction: 0.05, resetTime: in7d },
                'opus': { remainingFraction: 0.9, resetTime: in2h }
            }
        }
    });
    // opus has no weekly data: the argon weekly cap must not leak into it.
    assert.equal(getWeeklyQuotaFraction(account, 'opus'), null);
    assert.equal(getWeeklyQuotaFraction(account, 'argon-weekly'), 0.05);
    assert.equal(getWeeklyQuotaFraction(account, null), null);

    const explicit = acc('b@example.com', { quota: { weeklyRemainingFraction: 0.33, models: {} } });
    assert.equal(getWeeklyQuotaFraction(explicit, 'opus'), 0.33);
});

test('token bucket config edges: 0 honored, NaN/Infinity defaulted, no NaN counts', () => {
    const zero = new TokenBucketTracker({ maxTokens: 0, tokensPerMinute: 0, initialTokens: 0 });
    assert.equal(zero.getTokens('a@example.com'), 0);
    assert.equal(zero.hasTokens('a@example.com'), false);
    assert.equal(zero.consume('a@example.com'), false);
    zero.refund('a@example.com');
    assert.equal(zero.getTokens('a@example.com'), 0);
    assert.equal(zero.getTimeUntilNextToken('a@example.com'), Infinity);

    const noRefill = new TokenBucketTracker({ maxTokens: 5, tokensPerMinute: 0, initialTokens: 1 });
    assert.equal(noRefill.consume('a@example.com'), true);
    assert.equal(noRefill.getTokens('a@example.com'), 0);
    assert.equal(noRefill.getTimeUntilNextToken('a@example.com'), Infinity);

    const junk = new TokenBucketTracker({ maxTokens: NaN, tokensPerMinute: Infinity, initialTokens: -3 });
    assert.ok(Number.isFinite(junk.getTokens('a@example.com')));
    assert.ok(Number.isFinite(junk.getMaxTokens()));
    assert.equal(junk.getTokens('a@example.com'), 0); // initial clamped to >= 0

    const bucket = new TokenBucketTracker({ maxTokens: 10, tokensPerMinute: 6, initialTokens: 10 });
    bucket.consume('User@Example.com');
    assert.equal(bucket.getTokens('user@example.com'), 9); // case-insensitive key
});

test('health tracker config edges stay finite and clamped', () => {
    const junk = new HealthTracker({ initial: NaN, maxScore: Infinity, minUsable: NaN, recoveryPerHour: Infinity });
    assert.ok(Number.isFinite(junk.getScore('a@example.com')));
    junk.recordFailure('a@example.com');
    assert.ok(Number.isFinite(junk.getScore('a@example.com')));

    const clamped = new HealthTracker({ initial: 500, maxScore: 100, minUsable: 500 });
    assert.equal(clamped.getScore('a@example.com'), 100);
    assert.equal(clamped.getMinUsable(), 100);
    assert.equal(clamped.isUsable('a@example.com'), true);
});

test('quota tracker: threshold 0 disables critical at every level', () => {
    const account = acc('a@example.com', {
        quota: { lastChecked: Date.now(), models: { opus: { remainingFraction: 0.01 } } }
    });
    const tracker = new QuotaTracker({ criticalThreshold: 0.05 });
    assert.equal(tracker.isQuotaCritical(account, 'opus'), true);
    assert.equal(tracker.isQuotaCritical(account, 'opus', 0), false);
    assert.equal(tracker.isQuotaCritical(account, 'opus', 0.2), true);
    assert.equal(new QuotaTracker({ criticalThreshold: 0 }).isQuotaCritical(account, 'opus'), false);
    // Unknown model quota is never critical.
    assert.equal(tracker.isQuotaCritical(account, 'sonnet'), false);
    assert.ok(Number.isFinite(tracker.getScore(account, 'sonnet')));
});
