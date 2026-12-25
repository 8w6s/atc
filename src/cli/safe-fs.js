/**
 * Shared safe filesystem / CLI helpers.
 *
 * Centralizes the rules every CLI surface must follow:
 *  - home directory resolution is identical everywhere (os.homedir)
 *  - a JSON file that does not parse is NEVER overwritten with defaults;
 *    the caller aborts and a timestamped backup copy is preserved
 *  - writes are atomic (tmp file in same dir + rename) with restrictive mode
 *  - read-modify-write reloads the file immediately before saving
 *  - URLs are opened via spawn without a shell
 */
import {
    existsSync, readFileSync, writeFileSync, mkdirSync, renameSync,
    unlinkSync, copyFileSync, chmodSync, openSync, fsyncSync, closeSync,
} from 'fs';
import { dirname, join } from 'path';
import os from 'os';
import { spawn } from 'child_process';

let tmpCounter = 0;

/** Single source of truth for the user's home directory. Returns null when unknown. */
export function getHomeDir() {
    const home = os.homedir();
    if (home && home.trim()) return home;
    const envHome = process.platform === 'win32'
        ? (process.env.USERPROFILE || process.env.HOME)
        : (process.env.HOME || process.env.USERPROFILE);
    return envHome && envHome.trim() ? envHome : null;
}

export function getConfigDir() {
    const home = getHomeDir();
    return home ? join(home, '.config', 'atc') : null;
}

export function getClaudeDir() {
    const home = getHomeDir();
    return home ? join(home, '.claude') : null;
}

export class CorruptJsonError extends Error {
    constructor(filePath, backupPath, cause) {
        super(
            `Refusing to overwrite ${filePath}: it is not valid JSON (${cause.message}). ` +
            (backupPath ? `A backup copy was preserved at ${backupPath}. ` : '') +
            'Fix or remove the file manually, then retry.'
        );
        this.name = 'CorruptJsonError';
        this.filePath = filePath;
        this.backupPath = backupPath;
        this.cause = cause;
    }
}

/** Copy a corrupt file aside (never move: original stays for inspection). Returns backup path or null. */
export function backupCorruptFile(filePath) {
    try {
        const backupPath = `${filePath}.corrupt-${Date.now()}`;
        copyFileSync(filePath, backupPath);
        try { chmodSync(backupPath, 0o600); } catch {}
        return backupPath;
    } catch {
        return null;
    }
}

/**
 * Read and parse a JSON file strictly.
 * - Missing file  -> { exists: false, value: defaultValue }
 * - Empty file    -> treated as missing (common after a crash mid-create)
 * - Parse failure -> throws CorruptJsonError after preserving a backup copy.
 *   Callers must abort instead of writing defaults over user data.
 */
export function readJsonStrict(filePath, defaultValue = {}) {
    if (!existsSync(filePath)) return { exists: false, value: defaultValue };
    const raw = readFileSync(filePath, 'utf-8');
    if (!raw.trim()) return { exists: true, value: defaultValue };
    try {
        return { exists: true, value: JSON.parse(raw) };
    } catch (err) {
        throw new CorruptJsonError(filePath, backupCorruptFile(filePath), err);
    }
}

/** Read JSON but return null on any problem (for read-only display paths). Never writes. */
export function readJsonLenient(filePath) {
    try {
        if (!existsSync(filePath)) return null;
        const raw = readFileSync(filePath, 'utf-8');
        if (!raw.trim()) return null;
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

/** Atomic JSON write: tmp file in the same directory, fsync, rename, chmod. */
export function writeJsonAtomic(filePath, value, { mode = 0o600 } = {}) {
    const dir = dirname(filePath);
    mkdirSync(dir, { recursive: true });
    const json = JSON.stringify(value, null, 2) + '\n';
    JSON.parse(json); // never persist unparseable data
    const tmpPath = `${filePath}.${process.pid}.${++tmpCounter}.tmp`;
    try {
        writeFileSync(tmpPath, json, { encoding: 'utf-8', mode });
        try {
            const fd = openSync(tmpPath, 'r');
            try { fsyncSync(fd); } finally { closeSync(fd); }
        } catch {}
        renameSync(tmpPath, filePath);
    } catch (err) {
        try { unlinkSync(tmpPath); } catch {}
        throw err;
    }
    if (process.platform !== 'win32') {
        try { chmodSync(filePath, mode); } catch {}
    }
    return filePath;
}

/**
 * Read-modify-write with reload immediately before saving, so a snapshot
 * taken minutes ago (OAuth flow, settings screen) cannot clobber newer data.
 * The mutator receives the freshly loaded value and returns the value to
 * persist (or mutates in place and returns undefined). Throwing inside the
 * mutator aborts without writing. Parse errors abort with a backup.
 */
export function updateJsonFile(filePath, mutator, { defaultValue = {}, mode = 0o600 } = {}) {
    const { value } = readJsonStrict(filePath, defaultValue);
    const next = mutator(value);
    const toWrite = next === undefined ? value : next;
    writeJsonAtomic(filePath, toWrite, { mode });
    return toWrite;
}

/** Validate a TCP port. Returns the integer port or null. */
export function parsePort(raw, { min = 1, max = 65535 } = {}) {
    if (raw === null || raw === undefined || raw === '') return null;
    const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
    if (!Number.isInteger(n) || n < min || n > max) return null;
    return n;
}

/**
 * Resolve an account target exactly: a 1-based index ("3") or a full email
 * (case-insensitive). Substring matches are intentionally NOT accepted.
 * Returns the 0-based index or -1.
 */
export function resolveAccountIndex(accounts, target) {
    if (!Array.isArray(accounts) || target === null || target === undefined) return -1;
    const t = String(target).trim();
    if (!t) return -1;
    if (/^\d+$/.test(t)) {
        const idx = Number(t) - 1;
        return idx >= 0 && idx < accounts.length ? idx : -1;
    }
    const lower = t.toLowerCase();
    return accounts.findIndex((a) => String(a?.email || '').toLowerCase() === lower);
}

/** activeIndex after removing removedIndex from a list. */
export function activeIndexAfterRemoval(activeIndex, removedIndex, newLength) {
    if (newLength <= 0) return 0;
    let next = Number.isInteger(activeIndex) ? activeIndex : 0;
    if (removedIndex < next) next -= 1;
    if (next >= newLength) next = newLength - 1;
    if (next < 0) next = 0;
    return next;
}

/** Open a URL in the browser via spawn without a shell. Only http(s) allowed. */
export function openBrowser(url) {
    let parsed;
    try {
        parsed = new URL(String(url));
    } catch {
        return false;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    const href = parsed.href;
    let cmd;
    let cmdArgs;
    if (process.platform === 'win32') {
        // rundll32 avoids cmd.exe entirely, so &, %, ^ in the URL are inert.
        cmd = 'rundll32';
        cmdArgs = ['url.dll,FileProtocolHandler', href];
    } else if (process.platform === 'darwin') {
        cmd = 'open';
        cmdArgs = [href];
    } else {
        cmd = 'xdg-open';
        cmdArgs = [href];
    }
    try {
        const child = spawn(cmd, cmdArgs, { stdio: 'ignore', detached: true, shell: false });
        child.on('error', () => {});
        child.unref();
        return true;
    } catch {
        return false;
    }
}

/** Slug used for custom profile ids. */
export function slugifyProfile(name) {
    const slug = String(name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 28)
        .replace(/-+$/g, '');
    return slug || 'custom-profile';
}

/** Reserved keys that must never be used as plain-object map keys from user input. */
export function isReservedKey(key) {
    return key === '__proto__' || key === 'constructor' || key === 'prototype';
}

/** Correct semver comparison including prerelease identifiers (alpha.10 > alpha.2). */
export function compareSemver(a, b) {
    const parse = (v) => {
        const clean = String(v || '').trim().replace(/^v/i, '');
        const [core, pre] = clean.split('-', 2);
        const nums = core.split('.').map((n) => {
            const num = parseInt(n, 10);
            return Number.isFinite(num) ? num : 0;
        });
        while (nums.length < 3) nums.push(0);
        return { nums, pre: pre ? pre.split('.') : null };
    };
    const pa = parse(a);
    const pb = parse(b);
    for (let i = 0; i < 3; i++) {
        if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] < pb.nums[i] ? -1 : 1;
    }
    if (!pa.pre && !pb.pre) return 0;
    if (!pa.pre) return 1; // release > prerelease
    if (!pb.pre) return -1;
    const len = Math.max(pa.pre.length, pb.pre.length);
    for (let i = 0; i < len; i++) {
        if (i >= pa.pre.length) return -1; // shorter prerelease list is smaller
        if (i >= pb.pre.length) return 1;
        const xa = pa.pre[i];
        const xb = pb.pre[i];
        const na = /^\d+$/.test(xa) ? Number(xa) : null;
        const nb = /^\d+$/.test(xb) ? Number(xb) : null;
        if (na !== null && nb !== null) {
            if (na !== nb) return na < nb ? -1 : 1;
        } else if (na !== null) {
            return -1; // numeric identifiers sort before alphanumeric
        } else if (nb !== null) {
            return 1;
        } else if (xa !== xb) {
            return xa < xb ? -1 : 1;
        }
    }
    return 0;
}
