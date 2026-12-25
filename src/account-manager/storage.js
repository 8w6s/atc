/**
 * Account Storage
 *
 * Handles loading and saving account configuration to disk.
 *
 * Concurrency model (daemon + TUI + CLI may all write accounts.json):
 *  - An in-process mutex serializes saves within this process.
 *  - A cross-process lockfile (`<configPath>.lock`, created with 'wx')
 *    serializes the read-merge-write critical section across processes.
 *    Stale locks (mtime older than the stale threshold) are broken;
 *    waiting is bounded by a timeout after which saveAccounts throws
 *    instead of writing unlocked. Thresholds can be tuned via
 *    ATC_ACCOUNT_LOCK_TIMEOUT_MS / ATC_ACCOUNT_LOCK_STALE_MS.
 *  - Writes are three-way merged against the snapshot this process last
 *    loaded/saved ("base"): accounts another process added meanwhile are
 *    kept, accounts this process deliberately deleted stay deleted,
 *    accounts deleted by another process are not resurrected unless this
 *    process modified them, and per-field changes from both sides are
 *    combined. Credentials on disk are never dropped just because the
 *    incoming copy lacks them.
 *  - If this process never loaded the file, the incoming pool is
 *    authoritative (still written under the lock).
 */

import { readFile, writeFile, mkdir, access, rename, unlink, chmod, open, stat } from 'fs/promises';
import { constants as fsConstants } from 'fs';
import { dirname, resolve } from 'path';
import { ACCOUNT_CONFIG_PATH } from '../constants.js';
import { getAuthStatus } from '../auth/database.js';
import { logger } from '../utils/logger.js';

let writeLock = null;
let tmpCounter = 0;

// Last loaded/saved snapshot per resolved path, used as the merge base.
const baseSnapshots = new Map();

const CREDENTIAL_FIELDS = ['refreshToken', 'apiKey'];

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clone(value) {
    if (value === undefined) return undefined;
    return typeof structuredClone === 'function'
        ? structuredClone(value)
        : JSON.parse(JSON.stringify(value));
}

function deepEqual(a, b) {
    if (a === b) return true;
    if (typeof a !== typeof b) return false;
    if (a === null || b === null || typeof a !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) {
        return a.length === b.length && a.every((item, i) => deepEqual(item, b[i]));
    }
    const keysA = Object.keys(a);
    const keysB = Object.keys(b);
    if (keysA.length !== keysB.length) return false;
    return keysA.every(key => Object.hasOwn(b, key) && deepEqual(a[key], b[key]));
}

function isValidEmail(email) {
    return typeof email === 'string' && /^\S+@\S+$/.test(email.trim());
}

function emailKey(email) {
    return String(email).trim().toLowerCase();
}

/**
 * Normalize one account for storage/loading. Unknown fields are preserved
 * (spread first, then known fields are canonicalized) so new/legacy state
 * fields (consecutiveFailures, coolingDownUntil, cooldownReason,
 * invalidAt, ...) survive a save instead of being dropped by a whitelist.
 * Credentials are kept whenever present, regardless of `source`.
 */
function normalizeAccount(acc) {
    // JSON round-trip drops undefined/functions and detaches nested objects.
    const out = JSON.parse(JSON.stringify({ ...acc }));

    out.email = typeof acc.email === 'string' ? acc.email.trim() : acc.email;
    out.enabled = acc.enabled !== false; // Default to true if not specified
    if (out.dbPath === undefined) out.dbPath = null;
    // Keep credentials if present, whatever the source claims to be.
    for (const field of CREDENTIAL_FIELDS) {
        if (!out[field]) delete out[field];
    }
    if (!out.projectId) delete out.projectId;
    if (!out.addedAt) delete out.addedAt;
    out.isInvalid = Boolean(acc.isInvalid);
    out.invalidReason = acc.invalidReason || null;
    out.verifyUrl = acc.verifyUrl || null;
    out.modelRateLimits = isPlainObject(acc.modelRateLimits) ? out.modelRateLimits : {};
    out.lastUsed = acc.lastUsed ?? null;
    out.subscription = isPlainObject(acc.subscription)
        ? out.subscription
        : { tier: 'unknown', projectId: null, detectedAt: null };
    out.quota = isPlainObject(acc.quota) ? out.quota : { models: {}, lastChecked: null };
    if (acc.quotaThreshold === undefined) delete out.quotaThreshold;
    if (!isPlainObject(acc.modelQuotaThresholds) || Object.keys(acc.modelQuotaThresholds).length === 0) {
        delete out.modelQuotaThresholds;
    }
    return out;
}

/**
 * Normalize + dedup an account list by case-insensitive email. When the
 * same email appears twice, fields are combined preferring the fuller
 * copy (one carrying credentials wins) so no credential is lost.
 * Entries without a valid email are skipped (returns them in `skipped`).
 */
function normalizeAccountList(list) {
    const byKey = new Map();
    const order = [];
    let skipped = 0;

    const fullness = (acc) =>
        CREDENTIAL_FIELDS.reduce((n, f) => n + (acc[f] ? 100 : 0), 0) + Object.keys(acc).length;

    for (const raw of list) {
        if (!isPlainObject(raw) || !isValidEmail(raw.email)) {
            skipped++;
            continue;
        }
        const acc = normalizeAccount(raw);
        const key = emailKey(acc.email);
        const existing = byKey.get(key);
        if (!existing) {
            byKey.set(key, acc);
            order.push(key);
        } else {
            const [fuller, other] = fullness(acc) >= fullness(existing)
                ? [acc, existing]
                : [existing, acc];
            const merged = { ...other, ...fuller };
            for (const field of CREDENTIAL_FIELDS) {
                if (!merged[field] && other[field]) merged[field] = other[field];
            }
            byKey.set(key, merged);
        }
    }
    return { accounts: order.map(key => byKey.get(key)), skipped };
}

function validateActiveIndex(activeIndex, length) {
    return Number.isInteger(activeIndex) && activeIndex >= 0 && activeIndex < length
        ? activeIndex
        : 0;
}

/**
 * Validate the parsed on-disk shape. Returns a normalized
 * { accounts, settings, activeIndex } or throws a schema error.
 * A non-object root, a non-array `accounts`, or null/non-object account
 * elements are schema corruption; individual entries without a valid
 * email are skipped without discarding the whole pool.
 */
function parseAccountsConfig(config, sourceLabel) {
    if (!isPlainObject(config)) {
        throw new Error(`${sourceLabel}: root is not an object`);
    }
    if ('accounts' in config && !Array.isArray(config.accounts)) {
        throw new Error(`${sourceLabel}: "accounts" is not an array`);
    }
    const rawAccounts = config.accounts || [];
    for (const entry of rawAccounts) {
        if (!isPlainObject(entry)) {
            throw new Error(`${sourceLabel}: account entry is not an object`);
        }
    }
    const { accounts, skipped } = normalizeAccountList(rawAccounts);
    if (skipped > 0) {
        logger.warn(`[AccountManager] Skipped ${skipped} account entr${skipped === 1 ? 'y' : 'ies'} without a valid email in ${sourceLabel}`);
    }
    return {
        accounts,
        settings: isPlainObject(config.settings) ? clone(config.settings) : {},
        activeIndex: validateActiveIndex(config.activeIndex, accounts.length)
    };
}

function rememberBase(configPath, snapshot) {
    baseSnapshots.set(resolve(configPath), clone(snapshot));
}

async function preserveCorruptFile(configPath) {
    let candidate = `${configPath}.corrupt-${Date.now()}`;
    for (let i = 1; ; i++) {
        try {
            await access(candidate, fsConstants.F_OK);
            candidate = `${configPath}.corrupt-${Date.now()}-${process.pid}-${i}`;
        } catch {
            break; // does not exist
        }
    }
    await rename(configPath, candidate);
    return candidate;
}

/** Read + parse + validate a file. Throws ENOENT if missing. */
async function readAccountsFile(path) {
    const data = await readFile(path, 'utf-8');
    let parsed;
    try {
        parsed = JSON.parse(data);
    } catch (err) {
        throw new Error(`${path}: invalid JSON (${err.message})`);
    }
    return { ...parseAccountsConfig(parsed, path), raw: data };
}

function lockTimeoutMs() {
    const v = Number(process.env.ATC_ACCOUNT_LOCK_TIMEOUT_MS);
    return Number.isFinite(v) && v > 0 ? v : 10000;
}

function lockStaleMs() {
    const v = Number(process.env.ATC_ACCOUNT_LOCK_STALE_MS);
    return Number.isFinite(v) && v > 0 ? v : 30000;
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

/**
 * Acquire the cross-process lockfile. Returns an async release function.
 * Throws if the lock cannot be obtained within the timeout.
 */
async function acquireFileLock(configPath) {
    const lockPath = `${configPath}.lock`;
    const token = `${process.pid}:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const deadline = Date.now() + lockTimeoutMs();

    for (;;) {
        try {
            const handle = await open(lockPath, 'wx', 0o600);
            await handle.writeFile(token, 'utf-8').catch(() => {});
            let released = false;
            return async () => {
                if (released) return;
                released = true;
                await handle.close().catch(() => {});
                // Only unlink if the lock is still ours (it may have been
                // broken as stale and re-acquired by another process).
                try {
                    const current = await readFile(lockPath, 'utf-8');
                    if (current === token) await unlink(lockPath);
                } catch { /* already gone */ }
            };
        } catch (err) {
            if (err.code !== 'EEXIST') throw err;
        }

        // Lock held by someone else: break it if stale, else wait.
        try {
            const info = await stat(lockPath);
            if (Date.now() - info.mtimeMs > lockStaleMs()) {
                logger.warn(`[AccountManager] Breaking stale account lock ${lockPath}`);
                await unlink(lockPath).catch(() => {});
                continue;
            }
        } catch (err) {
            if (err.code === 'ENOENT') continue; // released meanwhile
            throw err;
        }

        if (Date.now() >= deadline) {
            throw new Error(
                `[AccountManager] Timed out after ${lockTimeoutMs()}ms waiting for account lock ${lockPath}; refusing to write unlocked`
            );
        }
        await sleep(25 + Math.random() * 25);
    }
}

/**
 * Atomically write `json` to `targetPath` with 0600 permissions:
 * temp file in the same directory (mode 0600) + rename, with a bounded
 * retry and an in-place fallback for Windows reader-handle EPERM.
 */
async function atomicWrite0600(targetPath, json) {
    const tmpPath = `${targetPath}.${process.pid}.${++tmpCounter}.tmp`;
    await writeFile(tmpPath, json, { encoding: 'utf-8', mode: 0o600 });
    let renamed = false;
    let lastRenameErr = null;
    for (let attempt = 1; attempt <= 4; attempt++) {
        try {
            await rename(tmpPath, targetPath);
            renamed = true;
            break;
        } catch (err) {
            lastRenameErr = err;
            if (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY') {
                await sleep(35 * attempt);
                continue;
            }
            await unlink(tmpPath).catch(() => {});
            throw err;
        }
    }
    if (!renamed) {
        try {
            // Fallback in-place write must still be 0600.
            await writeFile(targetPath, json, { encoding: 'utf-8', mode: 0o600 });
        } finally {
            await unlink(tmpPath).catch(() => {});
        }
        if (lastRenameErr && process.env.DEBUG) {
            logger.warn(`[AccountManager] Atomic rename fallback used (${lastRenameErr.code})`);
        }
    }
    if (process.platform !== 'win32') {
        await chmod(targetPath, 0o600).catch(() => {});
    }
}

/**
 * Load accounts from the config file.
 *
 * Corrupt JSON or schema-invalid content is preserved as
 * `<configPath>.corrupt-<ts>` and the `.bak` copy is restored. If neither
 * the main file nor the backup is usable, this throws instead of
 * returning an empty pool (an empty pool would let the next save silently
 * overwrite whatever was recoverable).
 *
 * @param {string} configPath - Path to the config file
 * @returns {Promise<{accounts: Array, settings: Object, activeIndex: number}>}
 */
export async function loadAccounts(configPath = ACCOUNT_CONFIG_PATH) {
    let mainError = null;
    try {
        const loaded = await readAccountsFile(configPath);
        const snapshot = {
            accounts: loaded.accounts,
            settings: loaded.settings,
            activeIndex: loaded.activeIndex
        };
        rememberBase(configPath, snapshot);
        logger.info(`[AccountManager] Loaded ${snapshot.accounts.length} account(s) from config`);
        return clone(snapshot);
    } catch (err) {
        if (err.code !== 'ENOENT') {
            mainError = err;
        }
    }

    if (mainError) {
        // File exists but is corrupt (bad JSON or bad schema): preserve it.
        logger.error(`[AccountManager] Corrupt accounts file ${configPath}: ${mainError.message}`);
        try {
            const preserved = await preserveCorruptFile(configPath);
            logger.warn(`[AccountManager] Preserved corrupt accounts file as ${preserved}`);
        } catch (preserveErr) {
            if (preserveErr.code !== 'ENOENT') {
                throw new Error(
                    `[AccountManager] Accounts file ${configPath} is corrupt (${mainError.message}) ` +
                    `and could not be preserved (${preserveErr.message}); refusing to continue and risk overwriting it`
                );
            }
            // Another process already moved it; fall through to backup.
        }
    }

    // Main file missing (fresh install or just preserved as corrupt):
    // restore from .bak if one exists so a lost main file does not
    // silently empty the pool.
    const bakPath = `${configPath}.bak`;
    let backup = null;
    try {
        backup = await readAccountsFile(bakPath);
    } catch (bakErr) {
        if (bakErr.code === 'ENOENT') {
            if (mainError) {
                throw new Error(
                    `[AccountManager] Accounts file ${configPath} is corrupt (${mainError.message}) ` +
                    `and no backup exists at ${bakPath}. The corrupt file was preserved; ` +
                    `fix or remove it manually, then retry.`
                );
            }
            logger.info('[AccountManager] No config file found. Using Antigravity database (single account mode)');
            const empty = { accounts: [], settings: {}, activeIndex: 0 };
            rememberBase(configPath, empty);
            return clone(empty);
        }
        throw new Error(
            `[AccountManager] Accounts file ${configPath} is unusable` +
            `${mainError ? ` (${mainError.message})` : ' (missing)'} and backup ${bakPath} ` +
            `is also corrupt (${bakErr.message}). Refusing to return an empty pool; ` +
            `inspect the preserved .corrupt-* file and the backup manually.`
        );
    }

    const snapshot = {
        accounts: backup.accounts,
        settings: backup.settings,
        activeIndex: backup.activeIndex
    };
    logger.warn(`[AccountManager] Restored account pool from backup: ${bakPath}`);
    rememberBase(configPath, snapshot);

    // Best-effort: put the backup back as the main file (under the lock,
    // only if it is still missing) so other processes do not see a
    // missing/empty pool and overwrite the backup.
    try {
        await mkdir(dirname(configPath), { recursive: true });
        const release = await acquireFileLock(configPath);
        try {
            try {
                await access(configPath, fsConstants.F_OK);
            } catch {
                await atomicWrite0600(configPath, backup.raw);
            }
        } finally {
            await release();
        }
    } catch (restoreErr) {
        logger.warn(`[AccountManager] Could not restore ${configPath} from backup (continuing with in-memory pool): ${restoreErr.message}`);
    }

    return clone(snapshot);
}

/**
 * Load the default account from Antigravity's database
 *
 * @param {string} dbPath - Optional path to the database
 * @returns {{accounts: Array, tokenCache: Map}}
 */
export function loadDefaultAccount(dbPath) {
    try {
        const authData = getAuthStatus(dbPath);
        if (authData?.apiKey) {
            const account = {
                email: authData.email || 'default@antigravity',
                source: 'database',
                lastUsed: null,
                modelRateLimits: {}
            };

            const tokenCache = new Map();
            tokenCache.set(account.email, {
                token: authData.apiKey,
                extractedAt: Date.now()
            });

            logger.info(`[AccountManager] Loaded default account: ${account.email}`);

            return { accounts: [account], tokenCache };
        }
    } catch (error) {
        logger.error('[AccountManager] Failed to load default account:', error.message);
    }

    return { accounts: [], tokenCache: new Map() };
}

/** Three-way merge of one account's fields (base / incoming / disk). */
function mergeAccountFields(base, incoming, disk) {
    const merged = {};
    const keys = new Set([
        ...Object.keys(base || {}),
        ...Object.keys(incoming || {}),
        ...Object.keys(disk || {})
    ]);
    for (const key of keys) {
        const inBase = base && Object.hasOwn(base, key);
        const inIncoming = incoming && Object.hasOwn(incoming, key);
        const inDisk = disk && Object.hasOwn(disk, key);

        // Credentials on disk are never lost because the incoming copy
        // lacks them (legacy source values, partial objects, ...).
        if (CREDENTIAL_FIELDS.includes(key) && inDisk && disk[key] && !(inIncoming && incoming[key])) {
            merged[key] = clone(disk[key]);
            continue;
        }

        const incomingChanged = inIncoming !== inBase ||
            (inIncoming && !deepEqual(incoming[key], base[key]));
        if (incomingChanged) {
            if (inIncoming) merged[key] = clone(incoming[key]);
            // else: deliberately removed by this process
        } else if (inDisk) {
            merged[key] = clone(disk[key]);
        }
    }
    return merged;
}

/** Shallow three-way merge for settings. */
function mergeSettings(base, incoming, disk) {
    const merged = {};
    const keys = new Set([
        ...Object.keys(base || {}),
        ...Object.keys(incoming || {}),
        ...Object.keys(disk || {})
    ]);
    for (const key of keys) {
        const inBase = base && Object.hasOwn(base, key);
        const inIncoming = incoming && Object.hasOwn(incoming, key);
        const inDisk = disk && Object.hasOwn(disk, key);
        const incomingChanged = inIncoming !== inBase ||
            (inIncoming && !deepEqual(incoming[key], base[key]));
        if (incomingChanged) {
            if (inIncoming) merged[key] = clone(incoming[key]);
        } else if (inDisk) {
            merged[key] = clone(disk[key]);
        }
    }
    return merged;
}

function activeEmailOf(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.accounts) || snapshot.accounts.length === 0) return null;
    const idx = validateActiveIndex(snapshot.activeIndex, snapshot.accounts.length);
    return snapshot.accounts[idx]?.email ?? null;
}

/**
 * Merge the incoming pool with what is currently on disk, relative to
 * the base snapshot. See the module header for the rules.
 */
function mergePools(base, incoming, disk) {
    const baseByKey = new Map(base.accounts.map(acc => [emailKey(acc.email), acc]));
    const diskByKey = new Map(disk.accounts.map(acc => [emailKey(acc.email), acc]));
    const incomingKeys = new Set(incoming.accounts.map(acc => emailKey(acc.email)));

    const accounts = [];
    for (const inc of incoming.accounts) {
        const key = emailKey(inc.email);
        const baseAcc = baseByKey.get(key);
        const diskAcc = diskByKey.get(key);
        if (diskAcc) {
            accounts.push(mergeAccountFields(baseAcc || {}, inc, diskAcc));
        } else if (baseAcc && deepEqual(inc, baseAcc)) {
            // Deleted by another process and untouched here: respect the
            // deletion instead of resurrecting the account.
            continue;
        } else {
            // New here, or modified here after another process deleted it.
            accounts.push(clone(inc));
        }
    }
    // Accounts another process added since our base snapshot: keep them.
    for (const diskAcc of disk.accounts) {
        const key = emailKey(diskAcc.email);
        if (!incomingKeys.has(key) && !baseByKey.has(key)) {
            accounts.push(clone(diskAcc));
        }
        // In base but not incoming = deleted by this process: stays deleted.
    }

    const settings = mergeSettings(base.settings, incoming.settings, disk.settings);

    // activeIndex: follow this process if it changed the active account
    // relative to base, otherwise keep the active account from disk.
    const incomingActive = activeEmailOf(incoming);
    const baseActive = activeEmailOf(base);
    const diskActive = activeEmailOf(disk);
    const wantedEmail = (incomingActive && emailKey(incomingActive) !== (baseActive && emailKey(baseActive)))
        ? incomingActive
        : (diskActive || incomingActive);
    let activeIndex = wantedEmail
        ? accounts.findIndex(acc => emailKey(acc.email) === emailKey(wantedEmail))
        : -1;
    if (activeIndex < 0) {
        activeIndex = validateActiveIndex(incoming.activeIndex, accounts.length);
    }

    return { accounts, settings, activeIndex };
}

/**
 * Save account configuration to disk.
 *
 * Throws on failure (lock timeout, write error, invalid incoming pool)
 * so callers never believe data was persisted when it was not. The
 * `.bak` copy is best-effort but atomic: if it fails, the main file is
 * already safely written, so the error is logged rather than thrown
 * (throwing would make callers retry/roll back a save that succeeded).
 *
 * @param {string} configPath - Path to the config file
 * @param {Array} accounts - Array of account objects
 * @param {Object} settings - Settings object
 * @param {number} activeIndex - Current active account index
 * @returns {Promise<{accounts: Array, settings: Object, activeIndex: number}>}
 *   The pool actually written (after cross-process merge). Callers should
 *   adopt it so accounts added by other processes become visible.
 */
export async function saveAccounts(configPath, accounts, settings, activeIndex) {
    if (!Array.isArray(accounts)) {
        throw new TypeError('[AccountManager] saveAccounts: accounts must be an array');
    }
    for (const acc of accounts) {
        if (!isPlainObject(acc) || !isValidEmail(acc.email)) {
            throw new TypeError(
                `[AccountManager] saveAccounts: refusing to save account without a valid email (${JSON.stringify(acc?.email ?? null)})`
            );
        }
    }
    const incoming = {
        accounts: normalizeAccountList(accounts).accounts,
        settings: isPlainObject(settings) ? clone(settings) : {},
        activeIndex: validateActiveIndex(activeIndex, accounts.length)
    };

    // Serialize writes within this process.
    const previousLock = writeLock;
    let resolveLock;
    writeLock = new Promise(r => { resolveLock = r; });
    try {
        if (previousLock) await previousLock;
    } catch {
        // Previous write failed, proceed anyway
    }

    let releaseFileLock = null;
    try {
        await mkdir(dirname(configPath), { recursive: true });
        releaseFileLock = await acquireFileLock(configPath);

        // Re-read disk under the lock and three-way merge.
        let disk = null;
        try {
            const loaded = await readAccountsFile(configPath);
            disk = { accounts: loaded.accounts, settings: loaded.settings, activeIndex: loaded.activeIndex };
        } catch (err) {
            if (err.code !== 'ENOENT') {
                // Disk content is corrupt: preserve it for manual recovery
                // instead of silently overwriting, then write our pool.
                logger.error(`[AccountManager] Existing ${configPath} is corrupt (${err.message}); preserving it before save`);
                try {
                    const preserved = await preserveCorruptFile(configPath);
                    logger.warn(`[AccountManager] Preserved corrupt accounts file as ${preserved}`);
                } catch (preserveErr) {
                    throw new Error(
                        `[AccountManager] Existing ${configPath} is corrupt (${err.message}) and could not be preserved ` +
                        `(${preserveErr.message}); refusing to overwrite it`
                    );
                }
            }
        }

        const base = baseSnapshots.get(resolve(configPath));
        let merged;
        if (!base) {
            // Never loaded in this process: incoming is authoritative.
            merged = {
                accounts: incoming.accounts,
                settings: incoming.settings,
                activeIndex: validateActiveIndex(incoming.activeIndex, incoming.accounts.length)
            };
        } else if (!disk) {
            merged = mergePools(base, incoming, { accounts: [], settings: {}, activeIndex: 0 });
        } else {
            merged = mergePools(base, incoming, disk);
        }
        merged.accounts = normalizeAccountList(merged.accounts).accounts;
        merged.activeIndex = validateActiveIndex(merged.activeIndex, merged.accounts.length);

        const json = JSON.stringify(merged, null, 2);
        JSON.parse(json); // Validate before writing

        await atomicWrite0600(configPath, json);

        // .bak mirrors the just-written file, atomically. Best-effort:
        // the main file is already durable, so log instead of throwing.
        try {
            await atomicWrite0600(`${configPath}.bak`, json);
        } catch (bakErr) {
            logger.error(`[AccountManager] Saved ${configPath} but failed to update backup ${configPath}.bak: ${bakErr.message}`);
        }

        rememberBase(configPath, merged);
        return clone(merged);
    } catch (error) {
        logger.error('[AccountManager] Failed to save config:', error.message);
        throw error;
    } finally {
        if (releaseFileLock) await releaseFileLock().catch(() => {});
        resolveLock();
    }
}
