import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

import { USAGE_HISTORY_PATH } from '../constants.js';
import { logger } from '../utils/logger.js';

const HISTORY_FILE = USAGE_HISTORY_PATH;
const DATA_DIR = path.dirname(HISTORY_FILE);
const OLD_DATA_DIR = path.join(process.cwd(), 'data');
const OLD_HISTORY_FILE = path.join(OLD_DATA_DIR, 'usage-history.json');
const MAX_RECENT_EVENTS = 150;

let history = {};
let isDirty = false;
let seqCounter = 0;
let middlewareInstalled = false;
const recentEvents = [];
const routeApps = new WeakSet();

function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function safeNum(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

function getFamily(modelId) {
    const lower = String(modelId || '').toLowerCase();
    if (lower.includes('claude')) return 'claude';
    if (lower.includes('gemini')) return 'gemini';
    return 'other';
}

function getShortName(modelId, family) {
    const id = String(modelId || '');
    if (family === 'other') return id;
    return id.replace(new RegExp(`^${family}-`, 'i'), '');
}

/**
 * Coerce parsed usage-history JSON into a safe shape. Anything that is
 * not { "<iso-hour>": { ...numeric counters / nested counter objects } }
 * is dropped instead of crashing recordTelemetry later.
 */
export function sanitizeUsageHistory(parsed) {
    if (!isPlainObject(parsed)) return {};
    const clean = {};
    for (const [key, bucket] of Object.entries(parsed)) {
        if (Number.isNaN(Date.parse(key)) || !isPlainObject(bucket)) continue;
        clean[key] = sanitizeBucket(bucket);
    }
    return clean;
}

function sanitizeBucket(bucket) {
    const out = {};
    for (const [key, value] of Object.entries(bucket)) {
        if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
        if (typeof value === 'number' && Number.isFinite(value)) {
            out[key] = value;
        } else if (isPlainObject(value)) {
            out[key] = sanitizeBucket(value);
        }
        // strings/arrays/null/NaN in counter positions are dropped
    }
    if (typeof out._total !== 'number') out._total = 0;
    return out;
}

function load() {
    try {
        if (fs.existsSync(OLD_HISTORY_FILE) && !fs.existsSync(HISTORY_FILE)) {
            logger.info('[UsageStats] Migrating legacy usage data...');
            fs.mkdirSync(DATA_DIR, { recursive: true });
            fs.copyFileSync(OLD_HISTORY_FILE, HISTORY_FILE);
            logger.info(`[UsageStats] Migration complete: ${OLD_HISTORY_FILE} -> ${HISTORY_FILE}`);
        }

        fs.mkdirSync(DATA_DIR, { recursive: true });
        if (!fs.existsSync(HISTORY_FILE)) {
            history = {};
            return;
        }
        const data = fs.readFileSync(HISTORY_FILE, 'utf8');
        if (!data.trim()) {
            history = {};
            return;
        }
        let parsed;
        try {
            parsed = JSON.parse(data);
        } catch {
            // Preserve the corrupt file for manual recovery instead of
            // letting the next save silently overwrite 30 days of history.
            const backupPath = `${HISTORY_FILE}.corrupt-${Date.now()}`;
            try {
                fs.renameSync(HISTORY_FILE, backupPath);
                logger.error(`[UsageStats] Corrupt history moved to ${backupPath}`);
            } catch (renameError) {
                logger.error('[UsageStats] Corrupt history could not be preserved:', renameError);
            }
            history = {};
            return;
        }
        history = sanitizeUsageHistory(parsed);
    } catch (err) {
        logger.error('[UsageStats] Failed to load history:', err);
        history = {};
    }
}

function save() {
    if (!isDirty) return;
    const tmpPath = path.join(
        DATA_DIR,
        `.${path.basename(HISTORY_FILE)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    try {
        fs.mkdirSync(DATA_DIR, { recursive: true });
        // Atomic: a crash mid-write can only lose the temp file, never
        // truncate the real history.
        fs.writeFileSync(tmpPath, JSON.stringify(history, null, 2), { mode: 0o600 });
        fs.renameSync(tmpPath, HISTORY_FILE);
        isDirty = false;
    } catch (err) {
        try { fs.unlinkSync(tmpPath); } catch { /* already gone */ }
        logger.error('[UsageStats] Failed to save history:', err);
    }
}

function prune() {
    const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
    let pruned = false;
    for (const key of Object.keys(history)) {
        const ts = Date.parse(key);
        if (Number.isNaN(ts) || ts < cutoff) {
            delete history[key];
            pruned = true;
        }
    }
    if (pruned) isDirty = true;
}

function getHourBucket(date = new Date()) {
    if (!isPlainObject(history)) history = {};
    const d = new Date(date.getTime());
    d.setMinutes(0, 0, 0);
    const key = d.toISOString();
    if (!isPlainObject(history[key])) {
        history[key] = { _total: 0 };
    }
    return history[key];
}

function ensureCounterObject(parent, key, defaults) {
    if (!isPlainObject(parent[key])) parent[key] = { ...defaults };
    return parent[key];
}

function increment(obj, key, by = 1) {
    obj[key] = safeNum(obj[key]) + by;
}

function track(modelId) {
    try {
        if (!modelId || typeof modelId !== 'string') return;
        const hourData = getHourBucket();
        const family = getFamily(modelId);
        const shortName = getShortName(modelId, family);
        const famObj = ensureCounterObject(hourData, family, { _subtotal: 0 });
        increment(famObj, shortName);
        increment(famObj, '_subtotal');
        increment(hourData, '_total');
        isDirty = true;
    } catch (err) {
        logger.error('[UsageStats] Failed to track usage:', err);
    }
}

/**
 * Record one request's telemetry. Called from the response path, so it
 * must never throw — bad input or a corrupt in-memory shape is logged
 * and swallowed rather than masking the real upstream result/error.
 */
function recordTelemetry(entry = {}) {
    try {
        const safeEntry = isPlainObject(entry) ? entry : {};
        const {
            reqModel = 'unknown',
            targetModel = reqModel,
            account = null,
            status = 200,
            durationMs = 0,
            ttftMs = null,
            inputTokens = 0,
            outputTokens = 0,
            errorType = null
        } = safeEntry;

        const inTok = Math.max(0, safeNum(inputTokens));
        const outTok = Math.max(0, safeNum(outputTokens));
        const statusNum = safeNum(status) || 200;

        track(typeof targetModel === 'string' ? targetModel : String(targetModel ?? 'unknown'));

        const hourData = getHourBucket();
        const tokens = ensureCounterObject(hourData, '_tokens', { input: 0, output: 0 });
        increment(tokens, 'input', inTok);
        increment(tokens, 'output', outTok);

        if (statusNum >= 400) {
            const errors = ensureCounterObject(hourData, '_errors', { '429': 0, '403': 0, '5xx': 0, other: 0 });
            if (statusNum === 429) increment(errors, '429');
            else if (statusNum === 403) increment(errors, '403');
            else if (statusNum >= 500) increment(errors, '5xx');
            else increment(errors, 'other');
        }

        const accountKey = (typeof account === 'string' && account) ? account : null;
        if (accountKey) {
            const accounts = ensureCounterObject(hourData, '_accounts', {});
            const accStats = ensureCounterObject(accounts, accountKey, {
                requests: 0, inputTokens: 0, outputTokens: 0, errors: 0
            });
            increment(accStats, 'requests');
            increment(accStats, 'inputTokens', inTok);
            increment(accStats, 'outputTokens', outTok);
            if (statusNum >= 400) increment(accStats, 'errors');
        }

        isDirty = true;

        seqCounter++;
        recentEvents.push({
            seq: seqCounter,
            ts: new Date().toISOString(),
            reqModel: typeof reqModel === 'string' ? reqModel : String(reqModel ?? 'unknown'),
            targetModel: typeof targetModel === 'string' ? targetModel : String(targetModel ?? 'unknown'),
            account: accountKey,
            status: statusNum,
            durationMs: Math.round(safeNum(durationMs)),
            ttftMs: ttftMs !== null && ttftMs !== undefined ? Math.round(safeNum(ttftMs)) : null,
            inputTokens: inTok,
            outputTokens: outTok,
            errorType: typeof errorType === 'string' ? errorType : null
        });
        if (recentEvents.length > MAX_RECENT_EVENTS) {
            recentEvents.splice(0, recentEvents.length - MAX_RECENT_EVENTS);
        }
    } catch (err) {
        logger.error('[UsageStats] Failed to record telemetry:', err);
    }
}

function summarizeWindow(hoursBack) {
    const cutoff = Date.now() - safeNum(hoursBack) * 60 * 60 * 1000;
    let totalRequests = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    const errors = { '429': 0, '403': 0, '5xx': 0, other: 0 };
    const byModel = {};
    const byAccount = {};

    if (!isPlainObject(history)) {
        return { totalRequests, inputTokens, outputTokens, errors, byModel, byAccount };
    }

    for (const [key, bucket] of Object.entries(history)) {
        const ts = Date.parse(key);
        if (Number.isNaN(ts) || ts < cutoff || !isPlainObject(bucket)) continue;

        totalRequests += safeNum(bucket._total);
        if (isPlainObject(bucket._tokens)) {
            inputTokens += safeNum(bucket._tokens.input);
            outputTokens += safeNum(bucket._tokens.output);
        }

        if (isPlainObject(bucket._errors)) {
            errors['429'] += safeNum(bucket._errors['429']);
            errors['403'] += safeNum(bucket._errors['403']);
            errors['5xx'] += safeNum(bucket._errors['5xx']);
            errors.other += safeNum(bucket._errors.other);
        }

        if (isPlainObject(bucket._accounts)) {
            for (const [email, a] of Object.entries(bucket._accounts)) {
                if (!isPlainObject(a)) continue;
                const cur = byAccount[email] || { requests: 0, inputTokens: 0, outputTokens: 0, errors: 0 };
                cur.requests += safeNum(a.requests);
                cur.inputTokens += safeNum(a.inputTokens);
                cur.outputTokens += safeNum(a.outputTokens);
                cur.errors += safeNum(a.errors);
                byAccount[email] = cur;
            }
        }

        for (const [family, famObj] of Object.entries(bucket)) {
            if (family.startsWith('_') || !isPlainObject(famObj)) continue;
            for (const [shortName, cnt] of Object.entries(famObj)) {
                if (shortName.startsWith('_') || typeof cnt !== 'number' || !Number.isFinite(cnt)) continue;
                const fullModel = family === 'other' ? shortName : `${family}-${shortName}`;
                byModel[fullModel] = (byModel[fullModel] || 0) + cnt;
            }
        }
    }

    return { totalRequests, inputTokens, outputTokens, errors, byModel, byAccount };
}

function getTelemetrySnapshot(limit = 50, sinceSeq = 0) {
    const safeLimit = Math.max(1, Math.min(MAX_RECENT_EVENTS, safeNum(limit) || 50));
    const safeSince = Math.max(0, safeNum(sinceSeq));
    const filteredEvents = safeSince > 0
        ? recentEvents.filter((e) => e.seq > safeSince)
        : recentEvents.slice(-safeLimit);

    return {
        window24h: summarizeWindow(24),
        window7d: summarizeWindow(24 * 7),
        latestSeq: seqCounter,
        recentRequests: filteredEvents
    };
}

function setupMiddleware(_app) {
    if (middlewareInstalled) return;
    middlewareInstalled = true;
    load();

    /*
     * Unref periodic persistence timer and flush via 'exit' rather than hijacking
     * SIGINT/SIGTERM from index.js's graceful socket drain handler.
     */
    setInterval(() => {
        save();
        prune();
    }, 60 * 1000).unref();

    process.on('exit', () => {
        save();
    });
}

function setupRoutes(app) {
    if (!app || typeof app.get !== 'function' || routeApps.has(app)) return;
    routeApps.add(app);
    app.get('/api/stats/history', (req, res) => {
        res.json(getHistory());
    });

    app.get('/api/telemetry', (req, res) => {
        const limit = parseInt(req.query.limit, 10) || 50;
        const sinceSeq = parseInt(req.query.since, 10) || 0;
        res.json(getTelemetrySnapshot(limit, sinceSeq));
    });
}

function getHistory() {
    if (!isPlainObject(history)) return {};
    const sortedData = {};
    for (const key of Object.keys(history).sort()) {
        sortedData[key] = history[key];
    }
    return sortedData;
}

export default {
    setupMiddleware,
    setupRoutes,
    track,
    recordTelemetry,
    getTelemetrySnapshot,
    getFamily,
    getShortName,
    getHistory,
    sanitizeUsageHistory
};
