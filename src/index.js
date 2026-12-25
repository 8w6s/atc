/**
 * Antigravity Claude Proxy
 * Entry point - starts the proxy server
 */

// Initialize proxy support BEFORE any other imports that may use fetch
import './utils/proxy.js';

import app, { accountManager, STRATEGY_OVERRIDE, setShutdownHandler, isLoopbackBindHost } from './server.js';
import { DEFAULT_PORT } from './constants.js';
import { logger } from './utils/logger.js';
import { config } from './config.js';
import { getStrategyLabel, STRATEGY_NAMES } from './account-manager/strategies/index.js';
import { getPackageVersion } from './utils/helpers.js';
import { renderDoubleBox } from './utils/terminal-box.js';
import fs from 'fs';
import path from 'path';
import os from 'os';

const packageVersion = getPackageVersion();

// Parse command line arguments
const args = process.argv.slice(2);
const isDebug = args.includes('--debug') || args.includes('--dev-mode') || process.env.DEBUG === 'true' || process.env.DEV_MODE === 'true';
const isFallbackEnabled = args.includes('--fallback') || process.env.FALLBACK === 'true';

// --strategy is parsed and validated once in server.js (STRATEGY_OVERRIDE);
// that same value is what AccountManager.initialize() receives, so the
// banner below can never disagree with the strategy actually in use.
const strategyOverride = STRATEGY_OVERRIDE;

// Initialize logger and devMode
logger.setDebug(isDebug);

if (isDebug) {
    config.devMode = true;
    config.debug = true;
    logger.debug('Developer mode enabled');
}

if (isFallbackEnabled) {
    logger.info('Model fallback mode enabled');
}

// Export fallback flag for server to use
export const FALLBACK_ENABLED = isFallbackEnabled;

/*
 * Namespace env overrides under ATC_PORT / ATC_HOST so ambient PORT or HOST
 * variables exported by unrelated dev environments or IDE shells cannot hijack
 * the proxy port or expose loopback endpoints to LAN.
 */
function resolvePort() {
    const candidate = parseInt(process.env.ATC_PORT, 10) || config?.port || DEFAULT_PORT;
    if (Number.isInteger(candidate) && candidate >= 1 && candidate <= 65535) return candidate;
    logger.warn(`[Startup] Invalid port "${candidate}", falling back to ${DEFAULT_PORT}`);
    return DEFAULT_PORT;
}
const PORT = resolvePort();
const HOST = process.env.ATC_HOST || config?.bindHost || '127.0.0.1';

if (!isLoopbackBindHost(HOST) && !config.apiKey) {
    logger.warn(`[Startup] Binding ${HOST} beyond loopback without an apiKey: /v1 requests will be rejected with 401 until config.apiKey is set.`);
}

if (process.env.ATC_HOST) {
    logger.info(`[Startup] Using ATC_HOST environment variable: ${process.env.ATC_HOST}`);
}

// Home directory for account storage
const HOME_DIR = os.homedir();
const CONFIG_DIR = path.join(HOME_DIR, '.config', 'atc');
const LOCK_FILE = path.join(CONFIG_DIR, 'daemon.lock');
const PID_FILE = path.join(CONFIG_DIR, 'server.pid');
// Per-port pid file: two daemons on different ports must not silently
// overwrite each other's identity. server.pid stays as the primary
// pointer for existing CLI tooling, but is only claimed when it is free
// or stale; the per-port file always identifies this daemon.
const PORT_PID_FILE = path.join(CONFIG_DIR, `server-${PORT}.pid`);
const STARTED_AT = new Date().toISOString();

// Pid file format: first line is the bare pid (existing readers use
// parseInt), second line is JSON identity metadata for verification.
function pidFileContents() {
    const identity = {
        pid: process.pid,
        port: PORT,
        host: HOST,
        startedAt: STARTED_AT,
        version: packageVersion,
        argv: process.argv.slice(1)
    };
    return `${process.pid}\n${JSON.stringify(identity)}\n`;
}

function readPidFile(file) {
    try {
        const content = fs.readFileSync(file, 'utf-8');
        const pid = parseInt(content, 10);
        let identity = null;
        const secondLine = content.split('\n')[1];
        if (secondLine) {
            try { identity = JSON.parse(secondLine); } catch { /* legacy file */ }
        }
        return { pid: Number.isInteger(pid) ? pid : null, identity };
    } catch {
        return { pid: null, identity: null };
    }
}

function isProcessAlive(pid) {
    if (!pid || pid === process.pid) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === 'EPERM';
    }
}

function claimPidFile(file, { warnIfHeld = false } = {}) {
    const existing = readPidFile(file);
    if (existing.pid && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
        if (warnIfHeld) {
            const heldPort = existing.identity?.port ? ` on port ${existing.identity.port}` : '';
            logger.warn(`[Startup] ${path.basename(file)} is held by live pid ${existing.pid}${heldPort}; not overwriting it. This daemon (pid ${process.pid}, port ${PORT}) is recorded in ${path.basename(PORT_PID_FILE)}.`);
        }
        return false;
    }
    fs.writeFileSync(file, pidFileContents(), 'utf-8');
    return true;
}

function acquireLock() {
    try {
        if (!fs.existsSync(CONFIG_DIR)) {
            fs.mkdirSync(CONFIG_DIR, { recursive: true });
        }
        claimPidFile(PORT_PID_FILE);
        claimPidFile(PID_FILE, { warnIfHeld: true });
        claimPidFile(LOCK_FILE, { warnIfHeld: true });
    } catch {}
}

function releaseLock() {
    // Only remove files that still name this process; never delete
    // another daemon's pid/lock files.
    for (const f of [LOCK_FILE, PID_FILE, PORT_PID_FILE]) {
        try {
            if (readPidFile(f).pid === process.pid) {
                fs.unlinkSync(f);
            }
        } catch {}
    }
}

const server = app.listen(PORT, HOST, () => {
    acquireLock();
    // Get actual bound address
    const address = server.address();
    const boundHost = typeof address === 'string' ? address : address.address;
    const boundPort = typeof address === 'string' ? null : address.port;

    // Clear console for a clean start only if running in an interactive terminal
    if (process.stdout.isTTY) {
        console.clear();
    }

    const strategyLabel = strategyOverride
        ? getStrategyLabel(strategyOverride, config.customModes || [])
        : accountManager.getStrategyLabel();
    const strategyLineA = `(${STRATEGY_NAMES.slice(0, 4).join('/')}`;
    const strategyLineB = `/${STRATEGY_NAMES.slice(4, 8).join('/')}`;
    const strategyLineC = `/${STRATEGY_NAMES.slice(8).join('/')}/custom:<id>)`;

    const bodyRows = [
        '',
        `  atc proxy daemon running at: http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`,
        `  Bound to: ${boundHost}:${boundPort}`,
        '',
        '  Active Modes:',
        `    * Strategy: ${strategyLabel}`
    ];
    if (isDebug) bodyRows.push('    * Developer mode enabled');
    if (isFallbackEnabled) bodyRows.push('    * Model fallback enabled');
    if (process.env.CLAUDE_CONFIG_PATH) bodyRows.push(`    * Claude config: ${process.env.CLAUDE_CONFIG_PATH}`);

    bodyRows.push(
        '',
        '  Control:',
        '    --strategy=<s>     Set account selection strategy',
        `                       ${strategyLineA}`,
        `                       ${strategyLineB}`,
        `                       ${strategyLineC}`
    );
    if (!isDebug) bodyRows.push('    --dev-mode         Enable developer mode');
    if (!isFallbackEnabled) bodyRows.push('    --fallback         Enable model fallback on quota exhaust');
    bodyRows.push(
        '    Ctrl+C             Stop server',
        '',
        '  Endpoints:',
        '    POST /v1/messages         - Anthropic Messages API',
        '    POST /v1/messages/count_tokens - Token count estimator',
        '    GET  /v1/models           - List available models',
        '    GET  /health              - Cached health & pool status',
        '    GET  /account-limits      - Account status & quotas',
        '    POST /refresh-token       - Force token refresh',
        '',
        '  Configuration:',
        `    Storage: ${CONFIG_DIR}`,
        '',
        '  Usage with Claude Code:',
        `    export ANTHROPIC_BASE_URL=http://localhost:${PORT}`,
        `    export ANTHROPIC_API_KEY=${config.apiKey || 'atc-local-key'}`,
        '    claude',
        '',
        '  Environment Variables:',
        '    ATC_PORT            Server port (default: 43128)',
        '    ATC_HOST            Bind address (default: 127.0.0.1)',
        '    HTTP_PROXY          Route requests through a proxy',
        '    CLAUDE_CONFIG_PATH  Path to .claude dir (for systemd)'
    );

    const banner = renderDoubleBox(
        [
            [{ center: true, text: `atc (Antigravity to Claude) v${packageVersion}` }],
            bodyRows
        ],
        66
    );

    logger.log(`\n${banner}\n`);

    logger.success(`Server started successfully on port ${PORT}`);
    if (isDebug) {
        logger.warn('Running in DEVELOPER mode - verbose logs enabled');
    }
});

// Error handling (e.g. port already bound)
server.on('error', (err) => {
    releaseLock();
    if (err.code === 'EADDRINUSE') {
        logger.error(`[Singleton Guard] Port ${PORT} is already in use. Exiting to prevent duplicate daemon.`);
        process.exit(1);
    } else {
        logger.error(`Server error: ${err.message}`);
        process.exit(1);
    }
});

// Graceful shutdown. Idempotent: repeated signals / shutdown-endpoint
// calls while already shutting down are ignored instead of racing a
// second close (and its spurious force-exit). The force-exit timer is
// cleared on a clean close, so it only fires when connections truly hang.
let shuttingDown = false;
const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('Shutting down server...');
    releaseLock();

    if (!server.listening) {
        logger.success('Server stopped');
        process.exit(0);
    }

    const forceTimer = setTimeout(() => {
        releaseLock();
        logger.error('Could not close connections in time, forcefully shutting down');
        process.exit(1);
    }, 10000);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();

    server.close(() => {
        clearTimeout(forceTimer);
        releaseLock();
        logger.success('Server stopped');
        process.exit(0);
    });
    // Drop idle keep-alive sockets so close() is not held open by them;
    // in-flight requests still get to finish (or hit the force timer).
    if (typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
    }
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
// POST /api/shutdown goes through the same path, so pid/lock cleanup
// happens for endpoint shutdowns too, not only for signals.
setShutdownHandler(shutdown);
