import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sendMessage } from '../src/cloudcode/message-handler.js';
import { sendMessageStream } from '../src/cloudcode/streaming-handler.js';

function mockManager(accounts, available) {
    return {
        getAccountCount: () => accounts.length,
        getAllAccounts: () => accounts,
        getAvailableAccounts: () => available,
        clearExpiredLimits: () => 0,
        isAllAccountsInvalid: () => false,
        isAllRateLimited: () => false,
        getMinWaitTimeMs: () => 0,
        getHourlyRequestCount: () => 0,
        selectAccount: () => ({ account: available[0] || null, waitMs: 0 }),
        isSingleAccountLocked: () => false,
    };
}

const req = (extra = {}) => ({
    model: 'gemini-3-flash',
    messages: [{ role: 'user', content: 'hi' }],
    max_tokens: 16,
    ...extra,
});

test('pinned account unavailable refuses to rotate silently', async () => {
    const accounts = [{ email: 'a@example.com', enabled: true }, { email: 'b@example.com', enabled: true }];
    const mgr = mockManager(accounts, [accounts[1]]);
    await assert.rejects(
        sendMessage(req({ pinnedAccount: { email: 'a@example.com', index: 1 } }), mgr),
        /Pinned account a@example\.com is not available/
    );
});

test('pinned account by 1-based index resolves via full account list', async () => {
    const accounts = [{ email: 'a@example.com', enabled: true }, { email: 'b@example.com', enabled: true }];
    const mgr = mockManager(accounts, [accounts[1]]);
    await assert.rejects(
        sendMessage(req({ pinnedAccount: { index: 1 } }), mgr),
        /Pinned account a@example\.com is not available/
    );
});

test('all disabled accounts diagnosed as disabled, not hourly cap', async () => {
    const accounts = [{ email: 'a@example.com', enabled: false }];
    const mgr = mockManager(accounts, []);
    await assert.rejects(sendMessage(req(), mgr), /All accounts are disabled/);
});

test('no accounts configured diagnosed clearly', async () => {
    const mgr = mockManager([], []);
    await assert.rejects(sendMessage(req(), mgr), /No accounts configured/);
});

test('already-aborted signal rejects before selecting account', async () => {
    const accounts = [{ email: 'a@example.com', enabled: true }];
    const mgr = mockManager(accounts, accounts);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
        sendMessage(req({ signal: controller.signal }), mgr),
        (err) => err.name === 'AbortError'
    );
});

test('streaming pinned unavailable also refuses rotation', async () => {
    const accounts = [{ email: 'a@example.com', enabled: true }, { email: 'b@example.com', enabled: true }];
    const mgr = mockManager(accounts, [accounts[1]]);
    await assert.rejects(
        (async () => {
            for await (const _ of sendMessageStream(req({ pinnedAccount: { email: 'a@example.com' } }), mgr)) { /* drain */ }
        })(),
        /Pinned account a@example\.com is not available/
    );
});

test('hourly reservation released when token fetch fails before upstream', async () => {
    const accounts = [{ email: 'a@example.com', enabled: true }];
    const released = [];
    const settled = [];
    const mgr = {
        ...mockManager(accounts, accounts),
        selectAccount: () => ({ account: accounts[0], waitMs: 0, reservationId: 'hr-1' }),
        releaseHourlyReservation: (id) => { released.push(id); return true; },
        settleHourlyReservation: (id) => { settled.push(id); return true; },
        getTokenForAccount: async () => { throw new Error('token endpoint unreachable'); },
    };
    await assert.rejects(sendMessage(req(), mgr), /token endpoint unreachable/);
    assert.deepEqual(released, ['hr-1']);
    assert.deepEqual(settled, []);
});

test('pinned account reserves hourly slot and releases it before upstream', async () => {
    const accounts = [{ email: 'a@example.com', enabled: true }];
    const released = [];
    let reservedFor = null;
    const mgr = {
        ...mockManager(accounts, accounts),
        reserveHourlyReservation: (acc) => { reservedFor = acc.email; return 'hr-pin'; },
        releaseHourlyReservation: (id) => { released.push(id); return true; },
        settleHourlyReservation: () => true,
        getTokenForAccount: async () => { throw new Error('token endpoint unreachable'); },
    };
    await assert.rejects(
        sendMessage(req({ pinnedAccount: { email: 'a@example.com' } }), mgr),
        /token endpoint unreachable/
    );
    assert.equal(reservedFor, 'a@example.com');
    assert.deepEqual(released, ['hr-pin']);
});

test('pinned account at hourly cap is refused before upstream', async () => {
    const accounts = [{ email: 'a@example.com', enabled: true }];
    const mgr = {
        ...mockManager(accounts, accounts),
        reserveHourlyReservation: () => null,
        getTokenForAccount: async () => { throw new Error('must not be called'); },
    };
    await assert.rejects(
        sendMessage(req({ pinnedAccount: { email: 'a@example.com' } }), mgr),
        /Hourly request cap .* pinned account/
    );
});

test('streaming hourly reservation released when token fetch fails', async () => {
    const accounts = [{ email: 'a@example.com', enabled: true }];
    const released = [];
    const mgr = {
        ...mockManager(accounts, accounts),
        selectAccount: () => ({ account: accounts[0], waitMs: 0, reservationId: 'hr-stream' }),
        releaseHourlyReservation: (id) => { released.push(id); return true; },
        settleHourlyReservation: () => true,
        getTokenForAccount: async () => { throw new Error('token endpoint unreachable'); },
    };
    await assert.rejects(
        (async () => {
            for await (const _ of sendMessageStream(req(), mgr)) { /* drain */ }
        })(),
        /token endpoint unreachable/
    );
    assert.deepEqual(released, ['hr-stream']);
});
