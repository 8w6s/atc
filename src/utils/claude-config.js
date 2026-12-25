/**
 * Claude CLI Configuration Utility
 *
 * Handles reading and writing to the global Claude CLI settings file.
 * Location: ~/.claude/settings.json (Windows: %USERPROFILE%\.claude\settings.json)
 *
 * When running as a system service (e.g. systemd), os.homedir() resolves to the
 * service user's home directory, not the actual user's. Set CLAUDE_CONFIG_PATH to
 * the real user's ~/.claude directory to fix this.
 *
 * Safety rule for every config file touched here: if the existing file
 * cannot be parsed (JSONC comments, trailing commas, truncation) or has
 * the wrong shape, reads throw instead of returning an empty default —
 * so an update can never silently overwrite the user's settings/MCP
 * servers with a near-empty object. Writes are atomic (temp + rename).
 */

import fs from 'fs/promises';
import { existsSync } from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { logger } from './logger.js';
import { DEFAULT_PRESETS } from '../constants.js';

const DENIED_MERGE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isObject(item) {
    return (item && typeof item === 'object' && !Array.isArray(item));
}

function cloneJson(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function invalidConfigError(filePath, detail) {
    const error = new Error(
        `Refusing to overwrite ${filePath}: existing file is not valid JSON (${detail}). ` +
        'Fix or remove the file manually, then retry.'
    );
    error.code = 'ATC_INVALID_CONFIG';
    return error;
}

/** Parse a config file body that must be a JSON object. Throws on invalid. */
function parseConfigObject(content, filePath) {
    let parsed;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        throw invalidConfigError(filePath, error.message);
    }
    if (!isObject(parsed)) {
        throw invalidConfigError(filePath, 'top level is not a JSON object');
    }
    return parsed;
}

/** Validate a presets array; returns deep-cloned valid entries. Throws on bad shape. */
function parsePresetsArray(content, filePath) {
    let parsed;
    try {
        parsed = JSON.parse(content);
    } catch (error) {
        throw invalidConfigError(filePath, error.message);
    }
    if (!Array.isArray(parsed)) {
        throw invalidConfigError(filePath, 'top level is not a JSON array');
    }
    for (const entry of parsed) {
        if (!isObject(entry) || typeof entry.name !== 'string' || !entry.name) {
            throw invalidConfigError(filePath, 'preset entry without a string name');
        }
        if (entry.config !== undefined && !isObject(entry.config)) {
            throw invalidConfigError(filePath, `preset "${entry.name}" has a non-object config`);
        }
    }
    return cloneJson(parsed);
}

/** Atomic write: temp file in the same directory, then rename over target. */
export async function atomicWriteFile(filePath, content, mode = 0o600) {
    const dir = path.dirname(filePath);
    await fs.mkdir(dir, { recursive: true });
    const tmpPath = path.join(
        dir,
        `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
    );
    try {
        await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode });
        await fs.rename(tmpPath, filePath);
        // rename preserves the temp file mode; enforce for pre-existing
        // files whose mode might have been looser on some filesystems.
        await fs.chmod(filePath, mode).catch(() => {});
    } catch (error) {
        await fs.unlink(tmpPath).catch(() => {});
        throw error;
    }
}

/**
 * Simple deep merge for objects. Source values are cloned so callers'
 * objects (and module-level defaults) are never mutated or aliased.
 */
function deepMerge(target, source) {
    const output = isObject(target) ? { ...target } : {};
    if (!isObject(source)) return output;
    for (const key of Object.keys(source)) {
        if (DENIED_MERGE_KEYS.has(key)) continue;
        if (isObject(source[key]) && isObject(output[key])) {
            output[key] = deepMerge(output[key], source[key]);
        } else {
            output[key] = cloneJson(source[key]);
        }
    }
    return output;
}

// ==========================================
// Claude CLI settings (~/.claude/settings.json)
// ==========================================

/**
 * Get the path to the global Claude CLI settings file.
 *
 * Resolution order:
 * 1. CLAUDE_CONFIG_PATH env var (path to .claude directory, e.g. /home/user/.claude)
 * 2. Default: os.homedir()/.claude/settings.json
 *
 * @returns {string} Absolute path to settings.json
 */
export function getClaudeConfigPath() {
    const configDir = process.env.CLAUDE_CONFIG_PATH;
    if (configDir) {
        return path.join(configDir, 'settings.json');
    }
    return path.join(os.homedir(), '.claude', 'settings.json');
}

/**
 * Read the global Claude CLI configuration.
 * Missing/empty file -> { env: {} }. Invalid JSON/shape -> throws
 * (ATC_INVALID_CONFIG) so callers cannot overwrite it by accident.
 * @returns {Promise<Object>}
 */
export async function readClaudeConfig() {
    const configPath = getClaudeConfigPath();
    let content;
    try {
        content = await fs.readFile(configPath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return { env: {} };
        throw error;
    }
    if (!content.trim()) return { env: {} };
    return parseConfigObject(content, configPath);
}

/**
 * Update the global Claude CLI configuration (deep merge, atomic write).
 * Aborts without touching the file if the existing config is invalid.
 * @param {Object} updates - The partial configuration to merge in
 * @returns {Promise<Object>} The updated full configuration
 */
export async function updateClaudeConfig(updates) {
    if (!isObject(updates)) throw new TypeError('updateClaudeConfig: updates must be an object');
    const configPath = getClaudeConfigPath();
    const currentConfig = await readClaudeConfig();
    const newConfig = deepMerge(currentConfig, updates);
    await atomicWriteFile(configPath, JSON.stringify(newConfig, null, 2) + '\n');
    logger.info(`[ClaudeConfig] Updated config at ${configPath}`);
    return newConfig;
}

/**
 * Replace the global Claude CLI configuration entirely (atomic write).
 * Still refuses to clobber an existing invalid file implicitly: callers
 * replacing on purpose must pass { force: true }.
 * @param {Object} config - The new configuration to write
 * @param {{force?: boolean}} [options]
 * @returns {Promise<Object>} The written configuration
 */
export async function replaceClaudeConfig(config, { force = false } = {}) {
    if (!isObject(config)) throw new TypeError('replaceClaudeConfig: config must be an object');
    const configPath = getClaudeConfigPath();
    if (!force) {
        // Throws ATC_INVALID_CONFIG when the current file is unparseable.
        await readClaudeConfig();
    }
    await atomicWriteFile(configPath, JSON.stringify(config, null, 2) + '\n');
    logger.info(`[ClaudeConfig] Replaced config at ${configPath}`);
    return config;
}

// ==========================================
// Claude CLI Presets
// ==========================================

/**
 * Get the path to the presets file.
 * ATC_PRESETS_PATH overrides (used by tests / alternate homes).
 * @returns {string} Absolute path to claude-presets.json
 */
export function getPresetsPath() {
    if (process.env.ATC_PRESETS_PATH) return process.env.ATC_PRESETS_PATH;
    return path.join(os.homedir(), '.config', 'atc', 'claude-presets.json');
}

/**
 * Read all Claude CLI presets.
 * Creates the file with default presets if it doesn't exist.
 * Always returns deep clones — mutating the result never touches
 * DEFAULT_PRESETS. Invalid file content throws instead of being
 * silently replaced on the next save.
 * @returns {Promise<Array>} Array of preset objects
 */
export async function readPresets() {
    const presetsPath = getPresetsPath();
    let content;
    try {
        content = await fs.readFile(presetsPath, 'utf8');
    } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        const defaults = cloneJson(DEFAULT_PRESETS);
        try {
            await atomicWriteFile(presetsPath, JSON.stringify(defaults, null, 2) + '\n');
            logger.info(`[ClaudePresets] Created presets file with defaults at ${presetsPath}`);
        } catch (writeError) {
            logger.warn(`[ClaudePresets] Could not create presets file: ${writeError.message}`);
        }
        return defaults;
    }
    if (!content.trim()) return cloneJson(DEFAULT_PRESETS);
    return parsePresetsArray(content, presetsPath);
}

/**
 * Save a preset (add or update)
 * @param {string} name - Preset name
 * @param {Object} config - Environment variables to save
 * @returns {Promise<Array>} Updated array of presets
 */
export async function savePreset(name, config) {
    if (typeof name !== 'string' || !name.trim()) throw new TypeError('savePreset: name must be a non-empty string');
    if (!isObject(config)) throw new TypeError('savePreset: config must be an object');
    const presetsPath = getPresetsPath();
    const presets = await readPresets();

    const existingIndex = presets.findIndex(p => p.name === name);
    const newPreset = { name, config: cloneJson(config) };

    if (existingIndex >= 0) {
        presets[existingIndex] = newPreset;
        logger.info(`[ClaudePresets] Updated preset: ${name}`);
    } else {
        presets.push(newPreset);
        logger.info(`[ClaudePresets] Created preset: ${name}`);
    }

    await atomicWriteFile(presetsPath, JSON.stringify(presets, null, 2) + '\n');
    return presets;
}

/**
 * Delete a preset by name
 * @param {string} name - Preset name to delete
 * @returns {Promise<Array>} Updated array of presets
 */
export async function deletePreset(name) {
    const presetsPath = getPresetsPath();
    const presets = await readPresets();
    const remaining = presets.filter(p => p.name !== name);

    if (remaining.length === presets.length) {
        logger.warn(`[ClaudePresets] Preset not found: ${name}`);
        return presets;
    }

    await atomicWriteFile(presetsPath, JSON.stringify(remaining, null, 2) + '\n');
    logger.info(`[ClaudePresets] Deleted preset: ${name}`);
    return remaining;
}

// ==========================================
// Claude Desktop Integration
// ==========================================

/**
 * Get path to Claude Desktop configuration file
 * @returns {string} Absolute path to claude_desktop_config.json
 */
export function getClaudeDesktopConfigPath() {
    if (process.env.CLAUDE_DESKTOP_CONFIG_PATH) {
        return process.env.CLAUDE_DESKTOP_CONFIG_PATH;
    }
    const home = os.homedir();
    const plat = process.platform;
    if (plat === 'win32') {
        const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
        return path.join(appData, 'Claude', 'claude_desktop_config.json');
    }
    if (plat === 'darwin') {
        return path.join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
    }
    // linux / bsd
    const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
    return path.join(configHome, 'Claude', 'claude_desktop_config.json');
}

/** Absolute path of the packaged MCP bridge server script. */
export function getMcpBridgePath() {
    return fileURLToPath(new URL('./mcp-bridge.js', import.meta.url));
}

/**
 * Read Claude Desktop configuration.
 * Missing/empty file -> { mcpServers: {} }. Invalid JSON/shape throws
 * (ATC_INVALID_CONFIG) so an update never wipes other MCP servers.
 * @returns {Promise<Object>}
 */
export async function readClaudeDesktopConfig() {
    const desktopPath = getClaudeDesktopConfigPath();
    let content;
    try {
        content = await fs.readFile(desktopPath, 'utf8');
    } catch (error) {
        if (error.code === 'ENOENT') return { mcpServers: {} };
        throw error;
    }
    if (!content.trim()) return { mcpServers: {} };
    const parsed = parseConfigObject(content, desktopPath);
    if (parsed.mcpServers !== undefined && !isObject(parsed.mcpServers)) {
        throw invalidConfigError(desktopPath, 'mcpServers is not a JSON object');
    }
    return parsed;
}

/**
 * Update Claude Desktop configuration with deep merge (atomic write).
 * Aborts without touching the file if the existing config is invalid.
 * @param {Object} updates
 * @returns {Promise<Object>}
 */
export async function updateClaudeDesktopConfig(updates) {
    if (!isObject(updates)) throw new TypeError('updateClaudeDesktopConfig: updates must be an object');
    const desktopPath = getClaudeDesktopConfigPath();
    const current = await readClaudeDesktopConfig();
    const merged = deepMerge(current, updates);
    await atomicWriteFile(desktopPath, JSON.stringify(merged, null, 2) + '\n');
    logger.info(`[ClaudeDesktop] Synchronized configuration at ${desktopPath}`);
    return merged;
}

function shellSingleQuote(value) {
    return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function cmdSetValue(value) {
    // Inside a .cmd file, %VAR% expands at runtime; %% is a literal %.
    // Quotes/newlines are rejected by the caller.
    return String(value).replace(/%/g, '%%');
}

/**
 * Synchronize Claude Desktop integration:
 * - Registers the real atc MCP bridge (src/utils/mcp-bridge.js) in
 *   claude_desktop_config.json, preserving other MCP servers/settings.
 * - Generates a desktop launcher script with proxy environment variables.
 *
 * On failure (e.g. existing desktop config is invalid JSON) nothing is
 * overwritten and { success: false, error } is returned.
 *
 * @param {Object} params
 * @param {number} params.port - Proxy listen port
 * @param {string} params.apiKey - Local secret bearer key
 * @returns {Promise<{configPath: string, launcherPath: string, bridgePath: string, success: boolean, error?: string}>}
 */
export async function syncClaudeDesktopIntegration({ port = 43128, apiKey = 'atc-local-key' } = {}) {
    const desktopPath = getClaudeDesktopConfigPath();
    const launcherPath = getClaudeDesktopLauncherPath();
    const bridgePath = getMcpBridgePath();

    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
        return { configPath: desktopPath, launcherPath, bridgePath, success: false, error: `Invalid proxy port: ${port}` };
    }
    if (typeof apiKey !== 'string' || !apiKey || /[\r\n"]/.test(apiKey)) {
        return { configPath: desktopPath, launcherPath, bridgePath, success: false, error: 'Invalid API key for Claude Desktop integration' };
    }

    try {
        // 1. Sync MCP server configuration (real bridge, absolute node path
        //    so GUI launches without a shell PATH still find it).
        await updateClaudeDesktopConfig({
            mcpServers: {
                atc: {
                    command: process.execPath,
                    args: [bridgePath],
                    env: {
                        ANTHROPIC_BASE_URL: `http://localhost:${portNum}`,
                        ANTHROPIC_API_KEY: apiKey
                    }
                }
            }
        });

        // 2. Generate OS-specific Claude Desktop launcher script.
        //    It embeds the API key, so keep it owner-only.
        if (process.platform === 'win32') {
            const script = `@echo off\r\n` +
                `title Claude Desktop with atc Proxy\r\n` +
                `set "ANTHROPIC_BASE_URL=http://localhost:${portNum}"\r\n` +
                `set "ANTHROPIC_API_KEY=${cmdSetValue(apiKey)}"\r\n` +
                `echo [atc] Starting Claude Desktop connected to http://localhost:${portNum}...\r\n` +
                `start "" "%LOCALAPPDATA%\\Programs\\Claude\\Claude.exe"\r\n`;
            await atomicWriteFile(launcherPath, script, 0o600);
        } else {
            const script = `#!/bin/sh\n` +
                `export ANTHROPIC_BASE_URL=${shellSingleQuote(`http://localhost:${portNum}`)}\n` +
                `export ANTHROPIC_API_KEY=${shellSingleQuote(apiKey)}\n` +
                `echo "[atc] Launching Claude Desktop with ANTHROPIC_BASE_URL=http://localhost:${portNum}"\n` +
                `open -a "Claude" 2>/dev/null || claude-desktop 2>/dev/null || echo "Please launch Claude Desktop manually."\n`;
            await atomicWriteFile(launcherPath, script, 0o700);
        }
    } catch (error) {
        logger.error(`[ClaudeDesktop] Sync failed: ${error.message}`);
        return { configPath: desktopPath, launcherPath, bridgePath, success: false, error: error.message };
    }

    return { configPath: desktopPath, launcherPath, bridgePath, success: true };
}

/**
 * Spawn the registered bridge and verify it answers initialize + ping
 * over stdio. Resolves { ok, detail } and never hangs past timeoutMs.
 */
export function probeMcpBridge({ command, args = [], env = {}, timeoutMs = 3000 } = {}) {
    return new Promise((resolve) => {
        if (!command) {
            resolve({ ok: false, detail: 'no bridge command registered' });
            return;
        }
        let child;
        try {
            child = spawn(command, args, {
                env: { ...process.env, ...env },
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true
            });
        } catch (error) {
            resolve({ ok: false, detail: error.message });
            return;
        }

        const seen = new Set();
        let buffer = '';
        let settled = false;
        const finish = (ok, detail) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { child.stdin.end(); } catch { /* already closed */ }
            try { child.kill(); } catch { /* already exited */ }
            resolve({ ok, detail });
        };
        const timer = setTimeout(() => finish(false, `bridge did not answer within ${timeoutMs}ms`), timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();

        child.on('error', (error) => finish(false, error.message));
        child.on('exit', (code) => {
            if (!settled) finish(false, `bridge exited early (code ${code})`);
        });
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
            buffer += chunk;
            let idx;
            while ((idx = buffer.indexOf('\n')) !== -1) {
                const line = buffer.slice(0, idx).trim();
                buffer = buffer.slice(idx + 1);
                if (!line) continue;
                try {
                    const msg = JSON.parse(line);
                    if (msg && (msg.id === 1 || msg.id === 2) && !msg.error) seen.add(msg.id);
                } catch { /* ignore non-JSON noise */ }
            }
            if (seen.has(1) && seen.has(2)) finish(true, 'bridge answered initialize + ping');
        });
        child.stderr.resume();

        child.stdin.write(`${JSON.stringify({
            jsonrpc: '2.0', id: 1, method: 'initialize',
            params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'atc-status', version: '1.0.0' } }
        })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' })}\n`);
    });
}

/**
 * Real status of the Claude Desktop integration: config validity,
 * whether the registered bridge file exists, and (by default) a live
 * initialize+ping probe of the bridge process. Never throws.
 */
export async function getClaudeDesktopBridgeStatus({ probe = true, timeoutMs = 3000 } = {}) {
    const configPath = getClaudeDesktopConfigPath();
    const launcherPath = getClaudeDesktopLauncherPath();
    const base = {
        configPath,
        launcherPath,
        launcherExists: existsSync(launcherPath),
        configExists: existsSync(configPath),
        configured: false,
        valid: true,
        bridgePath: null,
        bridgeExists: false,
        probe: null,
        error: null
    };

    let cfg;
    try {
        cfg = await readClaudeDesktopConfig();
    } catch (error) {
        return { ...base, valid: false, error: error.message };
    }

    const entry = cfg?.mcpServers?.atc || cfg?.mcpServers?.['atc-bridge'];
    if (!entry || typeof entry !== 'object') return base;

    const args = Array.isArray(entry.args) ? entry.args : [];
    const bridgeArg = args.find(a => typeof a === 'string' && /mcp-bridge\.js$|atc-desktop-bridge\.js$/.test(a));
    const result = {
        ...base,
        configured: true,
        bridgePath: bridgeArg || null,
        bridgeExists: !!bridgeArg && existsSync(bridgeArg)
    };

    if (probe) {
        result.probe = result.bridgeExists
            ? await probeMcpBridge({
                command: entry.command,
                args,
                env: isObject(entry.env) ? entry.env : {},
                timeoutMs
            })
            : { ok: false, detail: 'registered bridge file does not exist' };
    }
    return result;
}

export function getClaudeDesktopLauncherPath() {
    const atcConfigDir = path.join(os.homedir(), '.config', 'atc');
    if (process.platform === 'win32') {
        return path.join(atcConfigDir, 'launch-claude-desktop.cmd');
    }
    return path.join(atcConfigDir, 'launch-claude-desktop.sh');
}
