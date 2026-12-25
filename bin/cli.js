#!/usr/bin/env node

import { fileURLToPath } from 'url';
import { dirname, join, resolve, delimiter } from 'path';
import { readFileSync, writeFileSync, existsSync, unlinkSync, mkdirSync, openSync, closeSync, realpathSync } from 'fs';
import { spawn, execFile } from 'child_process';
import { randomUUID } from 'crypto';
import { constants as osConstants } from 'os';
import { createInterface } from 'readline';
import { logger } from '../src/utils/logger.js';
import {
  getHomeDir,
  getConfigDir,
  getClaudeDir,
  readJsonStrict,
  updateJsonFile,
  parsePort,
  resolveAccountIndex,
  compareSemver
} from '../src/cli/safe-fs.js';
{
  // --log only counts before a `--claude` passthrough; args after
  // `atc --claude <account>` belong to Claude Code, not to atc.
  const argv = process.argv.slice(2);
  const claudeIdx = argv.indexOf('--claude');
  const headArgs = claudeIdx === -1 ? argv : argv.slice(0, claudeIdx);
  if (!headArgs.includes('--log')) {
    logger.info = () => {};
    logger.warn = () => {};
  }
}
import { runInteractiveDashboard } from '../src/cli/interactive-dashboard.js';
import { showInteractiveChangelog, syncUserChangelog } from '../src/cli/changelog-viewer.js';
import {
  showAccountStatus,
  switchAccount,
  checkAccounts,
  loginAccount,
  removeAccount,
  toggleAccount,
  showModelMappings,
  showBackendModels
} from '../src/cli/terminal-manager.js';
import {
  runDoctor,
  showTelemetryStats,
  showLiveLogs,
  toggleSingleAccountLock
} from '../src/cli/diagnostics.js';
import {
  getClaudeDesktopConfigPath,
  getClaudeDesktopBridgeStatus,
  syncClaudeDesktopIntegration,
  getClaudeDesktopLauncherPath
} from '../src/utils/claude-config.js';
import { getDisplayWidth, renderRoundedBox } from '../src/utils/terminal-box.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Read package.json for version
const packageJson = JSON.parse(
  readFileSync(join(__dirname, '..', 'package.json'), 'utf-8')
);

// ANSI Colors & Styles
const c = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  italic: '\x1b[3m',
  underline: '\x1b[4m',
  cyan: '\x1b[36m',
  bCyan: '\x1b[96m',
  magenta: '\x1b[35m',
  bMagenta: '\x1b[95m',
  green: '\x1b[32m',
  bGreen: '\x1b[92m',
  yellow: '\x1b[33m',
  bYellow: '\x1b[93m',
  red: '\x1b[31m',
  bRed: '\x1b[91m',
  gray: '\x1b[90m',
  white: '\x1b[97m'
};

/**
 * Render a perfectly aligned rounded box with unified 67-column width
 */
function printBox(contentLines, width = 67) {
  const rendered = renderRoundedBox(contentLines, {
    innerWidth: width - 2,
    borderColor: c.cyan,
    reset: c.reset
  });
  process.stdout.write(rendered);
}

// PID & config file locations. Home resolution is unified through safe-fs;
// when no home directory can be determined these stay null and every command
// that needs them fails loudly instead of falling back to a cwd-relative path.
const HOME_DIR = getHomeDir();
const CONFIG_DIR = getConfigDir();
const CLAUDE_DIR = getClaudeDir();
const PID_FILE = CONFIG_DIR ? join(CONFIG_DIR, 'server.pid') : null;
const CONFIG_FILE = CONFIG_DIR ? join(CONFIG_DIR, 'config.json') : null;
const CLAUDE_SETTINGS = CLAUDE_DIR ? join(CLAUDE_DIR, 'settings.json') : null;
const DEFAULT_PORT = 43128;
const LOCAL_API_KEY = 'atc-local-key';

const args = process.argv.slice(2);
const command = args[0];

function requireHomeDir() {
  if (!HOME_DIR || !CONFIG_DIR || !CLAUDE_DIR) {
    throw new Error(
      'Cannot determine your home directory (HOME/USERPROFILE unset and os.homedir() is empty). ' +
      'Refusing to use a path relative to the current directory. Set HOME and retry.'
    );
  }
  return HOME_DIR;
}

// Ensure config directory exists
function ensureConfigDir() {
  requireHomeDir();
  mkdirSync(CONFIG_DIR, { recursive: true });
}

/**
 * Strictly read ~/.config/atc/config.json for paths that write config or act
 * on its apiKey. A corrupt file throws (with a backup preserved by safe-fs)
 * instead of being silently treated as {} and overwritten.
 */
function readAtcConfigStrict() {
  requireHomeDir();
  const { value } = readJsonStrict(CONFIG_FILE, {});
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Invalid atc config at ${CONFIG_FILE}: expected a JSON object. Fix or remove it manually, then retry.`);
  }
  return value;
}

let warnedCorruptConfig = false;
/** Lenient read for read-only discovery (port/key) so `atc stop` still works. */
function readAtcConfigLenient() {
  if (!CONFIG_FILE) return {};
  try {
    return readAtcConfigStrict();
  } catch (err) {
    if (!warnedCorruptConfig) {
      warnedCorruptConfig = true;
      console.error(`${c.yellow}▲ ${err.message}${c.reset}`);
    }
    return {};
  }
}

const warnedInvalidPorts = new Set();
function warnInvalidPort(source, raw) {
  const key = `${source}:${raw}`;
  if (warnedInvalidPorts.has(key)) return;
  warnedInvalidPorts.add(key);
  console.error(`${c.yellow}▲ Ignoring invalid ${source} port ${JSON.stringify(String(raw))} (must be 1-65535); falling back.${c.reset}`);
}

/**
 * Current port: ATC_PORT, then config.port, then the default. Both sources
 * are validated to 1-65535; invalid values warn and fall back.
 */
function getPort() {
  if (process.env.ATC_PORT) {
    const envPort = parsePort(process.env.ATC_PORT);
    if (envPort) return envPort;
    warnInvalidPort('ATC_PORT', process.env.ATC_PORT);
  }
  const cfg = readAtcConfigLenient();
  if (cfg.port !== undefined && cfg.port !== null && cfg.port !== '') {
    const cfgPort = parsePort(cfg.port);
    if (cfgPort) return cfgPort;
    warnInvalidPort('config.port', cfg.port);
  }
  return DEFAULT_PORT;
}

/** Effective API key: API_KEY env (as in src/config.js), then config.apiKey. */
function getApiKeyInfo(cfg = null) {
  const envKey = (process.env.API_KEY || '').trim();
  if (envKey) return { key: envKey, source: 'env' };
  const config = cfg ?? readAtcConfigLenient();
  const key = typeof config.apiKey === 'string' ? config.apiKey.trim() : '';
  return key ? { key, source: 'config' } : { key: null, source: null };
}

function getApiKey(cfg = null) {
  return getApiKeyInfo(cfg).key;
}

function authHeaders() {
  const key = getApiKey();
  return key ? { 'x-api-key': key, Authorization: `Bearer ${key}` } : {};
}

/** Check whether a PID is still running (EPERM means it exists). */
function isPidRunning(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function getServicePid() {
  if (!PID_FILE || !existsSync(PID_FILE)) return null;
  try {
    const pid = Number(readFileSync(PID_FILE, 'utf-8').trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * A pid file is only cleaned up when its process is gone (or the content is
 * not a PID at all). A live-but-unverified PID keeps its file: it may be an
 * unrelated process that reused the PID, and deleting the file would hide it.
 */
function isServiceRunning() {
  const pid = getServicePid();
  if (!pid) {
    if (PID_FILE && existsSync(PID_FILE)) cleanupPidFile();
    return false;
  }
  if (isPidRunning(pid)) return true;
  cleanupPidFile(pid);
  return false;
}

function savePid(pid) {
  ensureConfigDir();
  writeFileSync(PID_FILE, String(pid), { encoding: 'utf-8', mode: 0o600 });
}

/** Remove the PID file; with expectedPid, only if it still holds that PID. */
function cleanupPidFile(expectedPid = null) {
  if (!PID_FILE || !existsSync(PID_FILE)) return;
  if (expectedPid !== null && getServicePid() !== expectedPid) return;
  try {
    unlinkSync(PID_FILE);
  } catch {
    // Ignore cleanup errors
  }
}

async function findNextFreePort(startPort = DEFAULT_PORT + 1) {
  const { createServer } = await import('net');
  const first = Math.max(1024, Number(startPort) || DEFAULT_PORT + 1);
  for (let candidate = first; candidate <= Math.min(65535, first + 50); candidate++) {
    const busy = await isPortInUse(candidate);
    if (busy) continue;
    const canBind = await new Promise((resolveBind) => {
      const srv = createServer();
      srv.once('error', () => resolveBind(false));
      srv.listen(candidate, '127.0.0.1', () => {
        srv.close(() => resolveBind(true));
      });
    });
    if (canBind) return candidate;
  }
  return null;
}

/**
 * Persist a relocated port to config.json and re-sync Claude Code settings.
 * Both files are strict-parsed first; a corrupt file aborts (with backup)
 * instead of being overwritten with {}. Throws on failure so the caller can
 * report it instead of claiming success.
 */
function persistRelocatedPort(newPort) {
  requireHomeDir();
  const port = parsePort(newPort);
  if (!port) throw new Error(`Invalid relocated port: ${newPort}`);
  readJsonStrict(CLAUDE_SETTINGS, {}); // fail before touching config.json
  const cfg = updateJsonFile(CONFIG_FILE, (current) => {
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
      throw new Error(`Invalid atc config at ${CONFIG_FILE}: expected a JSON object.`);
    }
    current.port = port;
    return current;
  });
  const keyInfo = getApiKeyInfo(cfg);
  return configureClaudeCode(port, keyInfo.key, keyInfo.source);
}

async function fetchHealthJson(port = getPort(), timeoutMs = 2500) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    const json = await res.json().catch(() => null);
    return json && typeof json === 'object' ? json : null;
  } catch {}
  return null;
}

/**
 * A /health payload only proves the service is the atc daemon when it has
 * the full shape src/server.js emits: status ok, a real pid, uptimeSec and
 * the capabilities list. Anything else is treated as a foreign service.
 */
function isAtcHealth(health) {
  return !!health && typeof health === 'object'
    && health.status === 'ok'
    && Number.isInteger(health.pid) && health.pid > 0
    && typeof health.uptimeSec === 'number' && Number.isFinite(health.uptimeSec) && health.uptimeSec >= 0
    && Array.isArray(health.capabilities) && health.capabilities.includes('isolated-tls');
}

/** Does a process command line look like the atc daemon? */
function isAtcCommandLine(cmdline) {
  if (!cmdline || typeof cmdline !== 'string') return false;
  const normalized = cmdline.replace(/\\/g, '/');
  if (/(^|[\s"'])(\S*\/)?src\/index\.js([\s"']|$)/.test(normalized)) return true;
  if (/(^|[\s"'])atc(\.js|\.cmd)?[\s"']+daemon([\s"']|$)/.test(normalized)) return true;
  return false;
}

function execFileText(cmd, cmdArgs, timeoutMs = 3000) {
  return new Promise((resolveText) => {
    execFile(cmd, cmdArgs, { timeout: timeoutMs, windowsHide: true, shell: false }, (err, stdout) => {
      if (err) return resolveText(null);
      const text = String(stdout || '').trim();
      resolveText(text || null);
    });
  });
}

/** Read a process command line without a shell, per platform. */
async function getProcessCommandLine(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (process.platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf-8');
      const cmdline = raw.split('\0').filter(Boolean).join(' ');
      if (cmdline) return cmdline;
    } catch {}
  }
  if (process.platform === 'win32') {
    // pid is a validated integer, so interpolating it cannot inject.
    const ps = await execFileText('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" | Select-Object -ExpandProperty CommandLine`
    ], 5000);
    if (ps) return ps;
    const wmic = await execFileText('wmic', ['process', 'where', `processid=${pid}`, 'get', 'commandline', '/value'], 5000);
    if (wmic) {
      const match = wmic.match(/CommandLine=(.+)/);
      if (match) return match[1].trim();
    }
    return null;
  }
  return execFileText('ps', ['-o', 'command=', '-p', String(pid)]);
}

/**
 * Verify a PID really is the atc daemon via its command line. Used when
 * /health is unreachable or does not match the PID file (PID reuse guard).
 */
async function verifyPidIsAtcDaemon(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return { verified: false, reason: 'invalid or self PID' };
  }
  if (!isPidRunning(pid)) return { verified: false, dead: true, reason: 'process does not exist' };
  const cmdline = await getProcessCommandLine(pid);
  if (!cmdline) return { verified: false, reason: 'could not read the process command line' };
  return isAtcCommandLine(cmdline)
    ? { verified: true, via: 'cmdline', commandLine: cmdline }
    : { verified: false, reason: 'its command line does not look like the atc daemon', commandLine: cmdline };
}

/**
 * Check if TCP port is in use
 */
async function isPortInUse(port = getPort()) {
  return new Promise((resolveInUse) => {
    import('net').then(({ createConnection }) => {
      const socket = createConnection({ port: Number(port), host: '127.0.0.1' }, () => {
        socket.destroy();
        resolveInUse(true);
      });
      socket.on('error', () => {
        resolveInUse(false);
      });
      socket.setTimeout(500, () => {
        socket.destroy();
        resolveInUse(false);
      });
    }).catch(() => resolveInUse(false));
  });
}

/**
 * Wait until /health verifies as the atc daemon (optionally a specific PID).
 * A foreign service answering 200 on the port does not count as healthy.
 */
async function waitForDaemonHealth(port, timeoutMs, { expectedPid = null, getChildState = null } = {}) {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    const childState = getChildState ? getChildState() : null;
    if (childState && childState.exited) return { healthy: false, exited: true, ...childState };
    const health = await fetchHealthJson(port, 1500);
    if (isAtcHealth(health) && (!expectedPid || health.pid === expectedPid)) {
      return { healthy: true, health };
    }
    await new Promise(r => setTimeout(r, 300));
  }
  const childState = getChildState ? getChildState() : null;
  if (childState && childState.exited) return { healthy: false, exited: true, ...childState };
  return { healthy: false, timeout: true };
}

async function checkProxyHealth(port = getPort(), timeoutMs = 10000) {
  const result = await waitForDaemonHealth(port, timeoutMs);
  return result.healthy;
}

/** Only flags src/index.js understands may be forwarded to the daemon. */
function extractDaemonArgs(argv) {
  const out = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--fallback') {
      out.push(arg);
    } else if (arg.startsWith('--strategy=')) {
      if (arg.length > '--strategy='.length) out.push(arg);
    } else if (arg === '--strategy' && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      out.push(arg, argv[++i]);
    }
    // Everything else (--fix, --log, command names, ...) is dropped.
  }
  return out;
}

function signalExitCode(signal) {
  const signo = osConstants.signals ? osConstants.signals[signal] : null;
  return Number.isInteger(signo) ? 128 + signo : 1;
}

async function waitPidExit(pid, timeoutMs) {
  const startTime = Date.now();
  while (Date.now() - startTime < timeoutMs) {
    if (!isPidRunning(pid)) return true;
    await new Promise(r => setTimeout(r, 200));
  }
  return !isPidRunning(pid);
}

/**
 * Start the server as a background process (or foreground with --log)
 */
async function startServer({ forceFresh = false } = {}) {
  requireHomeDir();
  const logMode = args.includes('--log');
  let port = getPort();

  // Process-level Singleton: Check if port is already active
  const inUse = await isPortInUse(port);
  if (inUse) {
    const healthJson = await fetchHealthJson(port, 2000);

    if (isAtcHealth(healthJson) && !forceFresh) {
      if (!logMode) {
        console.log('');
        printBox([`  ◆ ${c.bold + c.bCyan}atc proxy is already in orbit${c.reset}`], 67);
        console.log('');
        console.log(`   ${c.cyan}├─${c.reset} PID:       ${c.bYellow}${healthJson.pid}${c.reset}`);
        console.log(`   ${c.cyan}├─${c.reset} Endpoint:  ${c.underline}http://localhost:${port}${c.reset}`);
        console.log(`   ${c.cyan}└─${c.reset} TUI:       Run "atc" or "atc dash"\n`);
      }
      return { success: true, pid: healthJson.pid, port, alreadyRunning: true };
    }

    if (isAtcHealth(healthJson) && forceFresh) {
      // Verified atc daemon: safe to stop it (stopServer re-verifies).
      const stopResult = await stopServer({ silent: true, targetPort: port });
      if (!stopResult.stopped && !stopResult.notRunning) {
        console.error(`\n${c.red}▲ Could not stop the existing verified atc daemon on port ${port}; not starting another.${c.reset}\n`);
        return { success: false, port };
      }
    } else {
      // Foreign or unverified service on the port: NEVER stop it. Relocate
      // to a free port (when the port was not pinned via ATC_PORT) or fail.
      if (!parsePort(process.env.ATC_PORT)) {
        const nextPort = await findNextFreePort(port + 1);
        if (!nextPort) {
          console.error(`\n${c.red}▲ Port ${port} is occupied by another application and no fallback port could be bound.${c.reset}\n`);
          return { success: false, port };
        }
        try {
          persistRelocatedPort(nextPort);
        } catch (err) {
          console.error(`\n${c.red}▲ Port ${port} is occupied by another application, and relocating to ${nextPort} failed: ${err.message}${c.reset}\n`);
          return { success: false, port };
        }
        console.log(`\n${c.yellow}▲ Port ${port} is held by a process that did not verify as the atc daemon; leaving it untouched.${c.reset}`);
        console.log(`  ${c.green}✓${c.reset} Auto-relocated atc proxy & Claude Code endpoint to port ${c.bYellow}${nextPort}${c.reset}.`);
        port = nextPort;
      } else {
        console.error(`\n${c.red}▲ Port ${port} is occupied by another application (it did not verify as the atc daemon, so it was left untouched).${c.reset}\n`);
        return { success: false, port };
      }
    }
  }

  if (isServiceRunning() && !logMode) {
    const healthJson = await fetchHealthJson(port, 2000);
    if (isAtcHealth(healthJson)) {
      console.log('');
      printBox([`  ◆ ${c.bold + c.bCyan}atc proxy is already in orbit${c.reset}`], 67);
      console.log('');
      console.log(`   ${c.cyan}├─${c.reset} PID:       ${c.bYellow}${healthJson.pid}${c.reset}`);
      console.log(`   ${c.cyan}├─${c.reset} Endpoint:  ${c.underline}http://localhost:${port}${c.reset}`);
      console.log(`   ${c.cyan}└─${c.reset} TUI:       Run "atc" or "atc dash"\n`);
      return { success: true, pid: healthJson.pid, port, alreadyRunning: true };
    }
    console.log(`\n${c.yellow}▲${c.reset} Existing PID file does not answer as a healthy atc daemon; verifying before recycling...`);
    const stopResult = await stopServer({ silent: true });
    if (stopResult.refused) {
      console.error(`${c.red}▲ Refusing to start: PID ${stopResult.pid} in ${PID_FILE} could not be verified as the atc daemon (${stopResult.reason || 'unverified'}), so it was not killed.${c.reset}`);
      console.error(`  If you are certain that PID file is stale, remove it manually and retry: ${c.cyan}rm ${PID_FILE}${c.reset}\n`);
      return { success: false, port };
    }
    if (!stopResult.stopped && !stopResult.notRunning) {
      console.error(`${c.red}▲ Could not stop the existing atc daemon; not starting another.${c.reset}\n`);
      return { success: false, port };
    }
  }

  console.log('');
  if (logMode) {
    console.log(`${c.bCyan}🌌 Launching atc proxy (foreground mode)...${c.reset}`);
    console.log(`   ${c.gray}Press Ctrl+C to stop${c.reset}\n`);
  } else {
    console.log(`${c.bCyan}🌌 Launching atc proxy...${c.reset}`);
  }

  const serverScript = join(__dirname, '..', 'src', 'index.js');
  const rawDaemonArgs = args.slice(1).filter(arg => arg !== '--log');
  const serverArgs = extractDaemonArgs(rawDaemonArgs);
  const droppedArgs = rawDaemonArgs.filter(arg => !serverArgs.includes(arg));
  if (droppedArgs.length > 0) {
    console.log(`   ${c.gray}Ignoring non-daemon flag(s): ${droppedArgs.join(' ')}${c.reset}`);
  }

  if (logMode) {
    const serverProcess = spawn(process.execPath, [serverScript, ...serverArgs], {
      stdio: 'inherit',
      shell: false,
      env: { ...process.env, ATC_PORT: port.toString() }
    });

    let spawnFailed = false;
    serverProcess.on('error', (error) => {
      spawnFailed = true;
      console.error(`\n${c.red}▲ Launch failed:${c.reset} ${error.message}\n`);
      process.exit(1);
    });

    // Forward termination signals so the daemon shuts down with us.
    for (const signal of ['SIGINT', 'SIGTERM']) {
      process.on(signal, () => {
        try { serverProcess.kill(signal); } catch {}
      });
    }

    serverProcess.on('exit', (code, signal) => {
      if (spawnFailed) return;
      console.log(`\n${c.gray}🌙 atc proxy has exited${c.reset}\n`);
      if (signal) process.exit(signalExitCode(signal));
      process.exit(Number.isInteger(code) ? code : 1);
    });

    return { success: true, pid: serverProcess.pid, port };
  }

  // Background detached mode with log redirection
  ensureConfigDir();
  const logFile = join(CONFIG_DIR, 'daemon.log');
  const logFd = openSync(logFile, 'a');

  const serverProcess = spawn(process.execPath, [serverScript, ...serverArgs], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
    shell: false,
    env: { ...process.env, ATC_PORT: port.toString() }
  });
  try { closeSync(logFd); } catch {}

  // Watch the child so a daemon that dies on startup is reported at once
  // instead of after the full health-check timeout.
  const childState = { exited: false, code: null, signal: null, error: null };
  serverProcess.on('error', (error) => {
    childState.exited = true;
    childState.error = error;
  });
  serverProcess.on('exit', (code, signal) => {
    childState.exited = true;
    childState.code = code;
    childState.signal = signal;
  });

  if (!serverProcess.pid) {
    await new Promise(r => setTimeout(r, 300));
    console.error(`\n${c.red}▲ Launch failed:${c.reset} ${childState.error ? childState.error.message : 'could not spawn the daemon process'}\n`);
    return { success: false, port };
  }

  savePid(serverProcess.pid);
  serverProcess.unref();

  const waitResult = await waitForDaemonHealth(port, 12000, {
    expectedPid: serverProcess.pid,
    getChildState: () => childState
  });

  if (waitResult.healthy) {
    console.log('');
    printBox([`  ▸ ${c.bold + c.bGreen}atc proxy is now in orbit!${c.reset}`], 67);
    console.log('');
    console.log(`   ${c.cyan}├─${c.reset} Process ID: ${c.bYellow}${serverProcess.pid}${c.reset}`);
    console.log(`   ${c.cyan}├─${c.reset} Endpoint:   ${c.underline}http://localhost:${port}${c.reset}`);
    console.log(`   ${c.cyan}└─${c.reset} TUI:        Run "atc" in terminal\n`);
    console.log(`   ${c.bold}Quick Commands:${c.reset}`);
    console.log(`   • ${c.cyan}atc${c.reset}           → Open interactive TUI dashboard`);
    console.log(`   • ${c.cyan}atc status${c.reset}    → View proxy health & quotas`);
    console.log(`   • ${c.cyan}atc stop${c.reset}      → Shut down proxy\n`);
    return { success: true, pid: serverProcess.pid, port };
  }

  if (waitResult.exited) {
    // Do not leave a stale PID file behind for a daemon that already died.
    cleanupPidFile(serverProcess.pid);
    const detail = childState.error
      ? childState.error.message
      : childState.signal
        ? `terminated by ${childState.signal}`
        : `exit code ${childState.code}`;
    console.error(`\n${c.red}▲ atc proxy daemon died during startup (${detail}).${c.reset}`);
    console.log(`   See the daemon log: ${c.cyan}${logFile}${c.reset}`);
    console.log(`   Or run with logs: ${c.cyan}atc start --log${c.reset}\n`);
    return { success: false, pid: serverProcess.pid, port };
  }

  console.error(`\n${c.yellow}▲ Proxy launched but health check timed out${c.reset}`);
  console.log(`   Verify manually: ${c.cyan}curl http://localhost:${port}/health${c.reset}`);
  console.log(`   Or run with logs: ${c.cyan}atc start --log${c.reset}\n`);
  return { success: false, pid: serverProcess.pid, port };
}

/**
 * Stop the running server gracefully.
 *
 * Identity is verified before anything is killed or POSTed to:
 *  - /health must match the atc shape (status/pid/uptimeSec/capabilities)
 *    and, when a PID file exists, its pid is cross-checked against it;
 *  - otherwise the PID file's process command line must look like the atc
 *    daemon (src/index.js / atc daemon);
 *  - if neither verifies, nothing is killed, no shutdown request is sent,
 *    and the PID file is kept while that process still exists (PID reuse).
 */
async function stopServer({ silent = false, targetPort = null } = {}) {
  requireHomeDir();
  const port = targetPort || getPort();
  const pid = getServicePid();
  const pidAlive = pid ? isPidRunning(pid) : false;
  const health = await fetchHealthJson(port, 2000);
  const healthIsAtc = isAtcHealth(health);

  if (!healthIsAtc && !pidAlive) {
    if (pid) cleanupPidFile(pid);
    else if (PID_FILE && existsSync(PID_FILE)) cleanupPidFile();
    if (!silent) {
      if (await isPortInUse(port)) {
        console.log(`\n${c.yellow}▲ Something is listening on port ${port}, but it did not verify as the atc daemon; leaving it untouched.${c.reset}\n`);
      } else {
        console.log(`\n${c.gray}• atc proxy is not running.${c.reset}\n`);
      }
    }
    return { stopped: false, notRunning: true, port, pid: null };
  }

  let targetPid = null;
  let canShutdown = false;
  let canKillTarget = false;
  let via = null;
  const pidFileMismatch = !!(healthIsAtc && pid && pid !== health.pid);

  if (healthIsAtc) {
    canShutdown = true;
    targetPid = health.pid;
    via = 'health';
    if (!pid || pid === health.pid) canKillTarget = true;
  }

  // When health is missing/mismatched, the PID file's process must prove
  // itself via its command line before it may be killed.
  let pidFileVerified = false;
  let pidFileReason = null;
  if (pid && pidAlive && (!healthIsAtc || pidFileMismatch)) {
    const verification = await verifyPidIsAtcDaemon(pid);
    pidFileVerified = verification.verified;
    pidFileReason = verification.reason || null;
    if (!healthIsAtc && verification.verified) {
      targetPid = pid;
      canKillTarget = true;
      via = 'cmdline';
    }
  }

  if (!healthIsAtc && !canKillTarget) {
    if (!silent) {
      console.error(`\n${c.red}▲ Refusing to stop PID ${pid}: could not verify it is the atc daemon (${pidFileReason || 'no verified /health response'}).${c.reset}`);
      console.error(`  The process was NOT killed and no shutdown request was sent.`);
      console.error(`  If you are certain the PID file is stale, remove it manually: ${c.cyan}rm ${PID_FILE}${c.reset}\n`);
    }
    return { stopped: false, refused: true, port, pid, reason: pidFileReason };
  }

  // Only a verified atc service ever receives the shutdown request.
  if (canShutdown) {
    try {
      await fetch(`http://127.0.0.1:${port}/api/shutdown`, {
        method: 'POST',
        headers: authHeaders(),
        signal: AbortSignal.timeout(1500)
      });
    } catch {}
  }

  let stopped = targetPid ? await waitPidExit(targetPid, canShutdown ? 2000 : 0) : false;

  if (!stopped && targetPid) {
    let killOk = canKillTarget;
    if (!killOk) {
      const verification = await verifyPidIsAtcDaemon(targetPid);
      killOk = verification.verified;
    }
    if (killOk && targetPid > 1 && targetPid !== process.pid) {
      try { process.kill(targetPid, 'SIGTERM'); } catch {}
      stopped = await waitPidExit(targetPid, 3000);
      if (!stopped) {
        try { process.kill(targetPid, 'SIGKILL'); } catch {}
        stopped = await waitPidExit(targetPid, 1000);
      }
    }
  }

  // A mismatched PID file pointing at a second verified daemon: stop it too.
  // Pointing at an unrelated process: leave that process completely alone.
  let mismatchLeftAlive = false;
  if (pidFileMismatch && pidAlive && isPidRunning(pid)) {
    if (pidFileVerified) {
      try { process.kill(pid, 'SIGTERM'); } catch {}
      if (!(await waitPidExit(pid, 3000))) {
        try { process.kill(pid, 'SIGKILL'); } catch {}
        await waitPidExit(pid, 1000);
      }
    } else {
      mismatchLeftAlive = true;
    }
  }

  if (stopped) {
    // The daemon is gone; the PID file is stale even if its PID was reused
    // by an unrelated process (which we did not touch).
    const healthAfter = await fetchHealthJson(port, 1000);
    if (isAtcHealth(healthAfter)) {
      stopped = false;
    } else {
      cleanupPidFile();
    }
  } else if (pid && !isPidRunning(pid)) {
    cleanupPidFile(pid);
  }

  if (!silent) {
    if (stopped) {
      console.log(`\n${c.green}✓${c.reset} atc proxy daemon has been taken offline.\n`);
      if (mismatchLeftAlive) {
        console.log(`${c.yellow}▲ Note: the PID file pointed at unrelated PID ${pid}, which was left untouched; the stale PID file was removed.${c.reset}\n`);
      }
    } else {
      console.error(`\n${c.red}▲ Could not stop the verified atc daemon (PID ${targetPid}).${c.reset}\n`);
    }
  }
  return { stopped, refused: false, port, pid: targetPid, via, pidFileMismatch, mismatchLeftAlive };
}

/**
 * Restart the server. If the existing process cannot be verified/stopped,
 * no second daemon is started on top of it.
 */
async function restartServer() {
  console.log(`\n${c.bCyan}♻️  Restarting atc proxy...${c.reset}`);
  const stopResult = await stopServer({ silent: true });
  if (stopResult.refused) {
    console.error(`${c.red}▲ Restart aborted: PID ${stopResult.pid} could not be verified as the atc daemon (${stopResult.reason || 'unverified'}), so it was not killed.${c.reset}`);
    console.error(`  If you are certain the PID file is stale, remove it manually: ${c.cyan}rm ${PID_FILE}${c.reset}\n`);
    return { success: false, refused: true };
  }
  if (!stopResult.stopped && !stopResult.notRunning) {
    console.error(`${c.red}▲ Restart aborted: the existing atc daemon could not be stopped.${c.reset}\n`);
    return { success: false };
  }
  const result = await startServer({ forceFresh: true });
  // Dashboard port/bindHost changes are "pending restart": Claude settings
  // keep pointing at the old port until the daemon actually listens on the
  // new one. Now that it does, sync settings to the effective port/key.
  if (result && result.success && isConfigInitialized()) {
    try {
      const cfg = readAtcConfigStrict();
      const keyInfo = getApiKeyInfo(cfg);
      configureClaudeCode(getPort(), keyInfo.key, keyInfo.source);
    } catch (err) {
      console.error(`${c.yellow}▲ Daemon restarted, but Claude Code settings could not be synced: ${err.message}${c.reset}`);
    }
  }
  return result;
}

function isConfigInitialized() {
  if (!CONFIG_FILE || !existsSync(CONFIG_FILE)) return false;
  return !!readAtcConfigStrict().initialized;
}

/**
 * Persist the initialized flag via reload-before-write. Never creates a
 * config file just to record `false` (uninstall must not resurrect config).
 */
function setConfigInitialized(val = true) {
  requireHomeDir();
  if (!existsSync(CONFIG_FILE)) {
    if (!val) return false;
    ensureConfigDir();
  }
  updateJsonFile(CONFIG_FILE, (cfg) => {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error(`Invalid atc config at ${CONFIG_FILE}: expected a JSON object.`);
    }
    cfg.initialized = val;
    return cfg;
  });
  return true;
}

/**
 * One shared readline interface for a whole command, with its own line
 * queue so piped input (`printf 'y\ny\n'`) is not lost between questions.
 * ask() resolves to null on EOF/closed input; callers must cancel then.
 */
class PromptSession {
  constructor() {
    this.lines = [];
    this.waiters = [];
    this.closed = false;
    this.rl = createInterface({ input: process.stdin, terminal: false });
    this.rl.on('line', (line) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.lines.push(line);
    });
    this.rl.on('close', () => {
      this.closed = true;
      for (const waiter of this.waiters.splice(0)) waiter(null);
    });
  }

  async ask(question) {
    process.stdout.write(question);
    if (this.lines.length > 0) return this.lines.shift();
    if (this.closed) return null;
    return new Promise((resolveAnswer) => this.waiters.push(resolveAnswer));
  }

  close() {
    try { this.rl.close(); } catch {}
  }
}

function eofCancelled(what) {
  console.error(`\n${c.red}▲ Input closed (EOF) while waiting for confirmation; ${what} cancelled. No changes were made.${c.reset}\n`);
  process.exitCode = 1;
}

/**
 * Show server status
 */
function showStatus() {
  console.log('');
  printBox([`  ◆ ${c.bold + c.bCyan}atc (Antigravity to Claude)${c.reset} ${c.bMagenta}v${packageJson.version}${c.reset}`], 67);
  console.log('');

  if (isServiceRunning()) {
    const pid = getServicePid();
    const port = getPort();
    console.log(`  ${c.bold}STATUS${c.reset}`);
    console.log(`  ${c.green}⚡ Proxy is active${c.reset}\n`);
    console.log(`  ${c.bold}DETAILS${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} PID:       ${c.bYellow}${pid}${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} Port:      ${c.bYellow}${port}${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} API:       ${c.underline}http://localhost:${port}${c.reset}`);
    console.log(`  ${c.cyan}└─${c.reset} TUI:       Run "atc" or "atc dash"\n`);
    console.log(`  ${c.bold}AVAILABLE COMMANDS${c.reset}`);
    console.log(`  • ${c.cyan}atc${c.reset}            Open interactive TUI dashboard`);
    console.log(`  • ${c.cyan}atc restart${c.reset}    Relaunch proxy`);
    console.log(`  • ${c.cyan}atc stop${c.reset}       Take offline`);
  } else {
    console.log(`  ${c.bold}STATUS${c.reset}`);
    console.log(`  ${c.gray}🌑 Proxy is offline${c.reset}\n`);
    console.log(`  ${c.bold}TO LAUNCH${c.reset}`);
    console.log(`  • ${c.cyan}atc start${c.reset}      Bring proxy online`);
  }
  console.log('');
}

function runCommandInherit(cmd, cmdArgs) {
  return new Promise((resolveCode) => {
    const child = spawn(cmd, cmdArgs, { stdio: 'inherit', shell: false, windowsHide: true });
    child.on('error', (err) => {
      console.error(`${c.red}${cmd} error: ${err.message}${c.reset}`);
      resolveCode(1);
    });
    child.on('exit', (code, signal) => resolveCode(signal ? signalExitCode(signal) : (code ?? 1)));
  });
}

/**
 * Resolve the freshly installed global atc CLI, so a post-update restart
 * runs the new code instead of this (old) process's __dirname.
 */
async function resolveInstalledAtcCli() {
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const root = await execFileText(npmCmd, ['root', '-g'], 10000);
  if (!root) return null;
  const candidate = join(root.split('\n').pop().trim(), '@8w6s', 'atc', 'bin', 'cli.js');
  return existsSync(candidate) ? candidate : null;
}

async function updateCommand() {
  console.log(`\n${c.bold}Checking for updates for @8w6s/atc...${c.reset}`);
  const currentVersion = packageJson.version || '1.0.0';

  try {
    const res = await fetch('https://registry.npmjs.org/@8w6s/atc/latest', {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(5000)
    });

    if (res.status === 404) {
      console.log(`\n${c.yellow}ℹ️  Package @8w6s/atc is in local development (not yet published to npm).${c.reset}`);
      console.log(`   Current local version: ${c.bold + c.cyan}v${currentVersion}${c.reset}\n`);
      return;
    }

    if (!res.ok) {
      throw new Error(`Registry returned HTTP ${res.status}`);
    }

    const data = await res.json();
    const latestVersion = data.version;

    if (!latestVersion || compareSemver(latestVersion, currentVersion) <= 0) {
      console.log(`\n${c.green}✓ atc is already on the latest version (v${currentVersion}).${c.reset}\n`);
      return;
    }

    console.log(`\n${c.yellow}★ Update available:${c.reset} ${c.gray}v${currentVersion}${c.reset} → ${c.bGreen}v${latestVersion}${c.reset}`);
    console.log(`Updating via npm: ${c.cyan}npm i -g @8w6s/atc@latest${c.reset} ...\n`);

    const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
    const installCode = await runCommandInherit(npmCmd, ['i', '-g', '@8w6s/atc@latest']);
    if (installCode !== 0) {
      console.error(`\n${c.red}▲ npm install failed (exit ${installCode}); atc was not updated.${c.reset}\n`);
      process.exitCode = 1;
      return;
    }

    try { syncUserChangelog(); } catch {}

    const port = getPort();
    const health = await fetchHealthJson(port, 2000);
    const daemonRunning = isAtcHealth(health) || isServiceRunning();

    if (daemonRunning) {
      console.log(`\n${c.cyan}Restarting proxy daemon with the newly installed version...${c.reset}`);
      const newCli = await resolveInstalledAtcCli();
      if (!newCli) {
        console.error(`${c.yellow}▲ Package updated to v${latestVersion}, but the newly installed atc could not be located (npm root -g), so the running daemon is still v${currentVersion}.${c.reset}`);
        console.error(`  Restart it manually with the new binary: ${c.cyan}atc restart${c.reset}\n`);
        process.exitCode = 1;
        return;
      }
      const restartCode = await runCommandInherit(process.execPath, [newCli, 'restart']);
      const healthAfter = restartCode === 0 ? await fetchHealthJson(getPort(), 3000) : null;
      if (restartCode !== 0 || !isAtcHealth(healthAfter)) {
        console.error(`${c.red}▲ Package updated to v${latestVersion}, but restarting the daemon with the new version failed; it may still be running v${currentVersion}.${c.reset}`);
        console.error(`  Restart it manually: ${c.cyan}atc restart${c.reset}\n`);
        process.exitCode = 1;
        return;
      }
      console.log(`${c.green}✓ Proxy daemon restarted with v${latestVersion}.${c.reset}`);
    }

    console.log(`\n${c.green + c.bold}✓ Successfully updated to v${latestVersion}!${c.reset}`);
    console.log(`Run ${c.cyan}atc changelog${c.reset} to see what's new.\n`);

  } catch (err) {
    console.error(`\n${c.red}Failed to check for updates:${c.reset} ${err.message}`);
    console.error(`You can run manually: ${c.cyan}npm i -g @8w6s/atc@latest${c.reset}\n`);
    process.exitCode = 1;
  }
}

function showHelp() {
  console.log('');
  printBox([
    `  ◆ ${c.bold + c.bCyan}atc (Antigravity to Claude)${c.reset} ${c.bMagenta}v${packageJson.version}${c.reset}`
  ], 67);

  console.log(`
Route Claude Code CLI through Antigravity's multi-model API
with intelligent load balancing across Google accounts.

${c.bold + c.cyan}USAGE${c.reset}
  ${c.bCyan}atc${c.reset} <command> [options]

${c.bold + c.bCyan}━━━ LIFECYCLE ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}
  ${c.cyan}init, initialize${c.reset}    Configure atc for Claude Code & Windows startup
  ${c.cyan}reinit${c.reset}              Repair configuration & restart proxy daemon
  ${c.cyan}defuse${c.reset}              Remove Windows startup & Claude Code integration
  ${c.cyan}start [--log]${c.reset}       Launch proxy daemon in background (or live log)
  ${c.cyan}stop${c.reset}                Shut down active proxy daemon
  ${c.cyan}restart${c.reset}             Restart proxy daemon
  ${c.cyan}daemon${c.reset}              Run deep health & latency diagnostic on daemon
  ${c.cyan}doctor [--fix]${c.reset}      Audit anti-ban guards, port sync, and auto-repair
  ${c.cyan}stats${c.reset}               Show 24h/7d request, token, and error telemetry
  ${c.cyan}logs [-f]${c.reset}           Inspect or follow recent proxied model requests
  ${c.cyan}lock [on|off]${c.reset}       Pin traffic to single active account (no rotation)
  ${c.cyan}uninstall${c.reset}           Completely remove atc from PC (clean/keep config)

${c.bold + c.bCyan}━━━ DASHBOARD & ACCOUNTS ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}
  ${c.cyan}atc, dash${c.reset}           Open interactive TUI dashboard (default)
  ${c.cyan}accounts, status${c.reset}    List all accounts with ID, Plan, 5h-Cap & Weekly
  ${c.cyan}add [--no-browser]${c.reset}  Link new Google account via OAuth browser or URL
  ${c.cyan}remove <id>${c.reset}         Remove account from pool by index (1-9) or email
  ${c.cyan}switch <id>${c.reset}         Switch active account by index (1-9) or email
  ${c.cyan}toggle <id>${c.reset}         Enable or disable account in rotation pool
  ${c.cyan}check, probe${c.reset}        Probe all accounts and refresh live quota stats

${c.bold + c.bCyan}━━━ MODELS & SETTINGS ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}
  ${c.cyan}models [id] [--refresh]${c.reset}  List available Antigravity models (specific ID or top plan)
  ${c.cyan}mapid, map${c.reset}          List Claude Code fake model ID mappings
  ${c.cyan}desktop [setup|launch]${c.reset} Connect proxy & MCP bridge to Claude Desktop
  ${c.cyan}flex${c.reset}                Auto-bind Claude 3.7 Sonnet & Opus to Google backend
  ${c.cyan}settings, config${c.reset}    Directly open proxy engine & secret key settings

${c.bold + c.bCyan}━━━ UPDATES & CHANGELOG ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}
  ${c.cyan}changelog, cl${c.reset}       Browse version changelogs interactively (Book viewer)
  ${c.cyan}update, upgrade${c.reset}     Check and update atc to latest version from npm

${c.bold + c.bCyan}━━━ OPTIONS ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}
  ${c.yellow}-h, -H, --help${c.reset}      Show this help
  ${c.yellow}-v, --version${c.reset}       Show version
  ${c.yellow}--log${c.reset}               Run in foreground with live stream logs
  ${c.yellow}--strategy=NAME${c.reset}     Load balancer strategy: locked, day-split, shift-split,
                      session, weekly-guard, sticky, warmup, pipelined,
                      hybrid, round-robin, or custom:<profile-id>
`);
}

function showVersion() {
  console.log(packageJson.version);
}

// Windows Startup location (null when neither APPDATA nor home is known).
const STARTUP_DIR = (() => {
  const roaming = process.env.APPDATA || (HOME_DIR ? join(HOME_DIR, 'AppData', 'Roaming') : null);
  return roaming ? join(roaming, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup') : null;
})();
const STARTUP_VBS = STARTUP_DIR ? join(STARTUP_DIR, 'atc-proxy.vbs') : null;

/**
 * Point Claude Code at the atc proxy. The real configured apiKey (config or
 * env) is written when present; the public local default is only used when
 * no key is configured and settings has none either. A corrupt settings
 * file aborts with a backup instead of being overwritten. Returns the
 * effective key + its source so callers print what was actually written.
 */
function configureClaudeCode(port = getPort(), apiKey = null, apiKeySource = null) {
  requireHomeDir();
  const validPort = parsePort(port);
  if (!validPort) throw new Error(`Invalid port for Claude Code configuration: ${port}`);
  let effectiveKey = null;
  let source = null;
  updateJsonFile(CLAUDE_SETTINGS, (settings) => {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error(`Invalid Claude Code settings at ${CLAUDE_SETTINGS}: expected a JSON object.`);
    }
    if (settings.env !== undefined && (!settings.env || typeof settings.env !== 'object' || Array.isArray(settings.env))) {
      throw new Error(`Invalid Claude Code settings at ${CLAUDE_SETTINGS}: "env" is not an object.`);
    }
    settings.env = settings.env || {};
    settings.env.ANTHROPIC_BASE_URL = `http://localhost:${validPort}`;
    if (apiKey) {
      settings.env.ANTHROPIC_API_KEY = apiKey;
      effectiveKey = apiKey;
      source = apiKeySource || 'config';
    } else if (settings.env.ANTHROPIC_API_KEY) {
      effectiveKey = settings.env.ANTHROPIC_API_KEY;
      source = effectiveKey === LOCAL_API_KEY ? 'local-default' : 'existing-settings';
    } else {
      settings.env.ANTHROPIC_API_KEY = LOCAL_API_KEY;
      effectiveKey = LOCAL_API_KEY;
      source = 'local-default';
    }
    return settings;
  });
  return { port: validPort, apiKey: effectiveKey, source };
}

function describeApiKey(info) {
  if (!info) return '(unknown)';
  if (info.source === 'config') return 'custom key from ~/.config/atc/config.json';
  if (info.source === 'env') return 'custom key from the API_KEY environment variable';
  if (info.source === 'existing-settings') return 'existing key already in ~/.claude/settings.json (config.json has no apiKey)';
  return `${LOCAL_API_KEY} (no apiKey in config.json; local default)`;
}

/**
 * Remove atc's entries from Claude Code settings. Only an atc-style local
 * base URL and atc's own key (local default or the configured key) are
 * removed; a corrupt settings file aborts instead of being overwritten.
 */
function unconfigureClaudeCode() {
  requireHomeDir();
  const result = { existed: false, removedBaseUrl: false, removedApiKey: false };
  if (!existsSync(CLAUDE_SETTINGS)) return result;
  result.existed = true;
  const { value: settings } = readJsonStrict(CLAUDE_SETTINGS, {});
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error(`Invalid Claude Code settings at ${CLAUDE_SETTINGS}: expected a JSON object.`);
  }
  const env = settings.env;
  if (!env || typeof env !== 'object' || Array.isArray(env)) return result;
  const configuredKey = getApiKey();
  const baseIsAtc = typeof env.ANTHROPIC_BASE_URL === 'string'
    && /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(env.ANTHROPIC_BASE_URL);
  const keyIsAtc = env.ANTHROPIC_API_KEY === LOCAL_API_KEY
    || (!!configuredKey && env.ANTHROPIC_API_KEY === configuredKey);
  if (!baseIsAtc && !keyIsAtc) return result;
  updateJsonFile(CLAUDE_SETTINGS, (current) => {
    if (current && typeof current === 'object' && current.env && typeof current.env === 'object') {
      if (baseIsAtc) delete current.env.ANTHROPIC_BASE_URL;
      if (keyIsAtc) delete current.env.ANTHROPIC_API_KEY;
    }
    return current;
  });
  result.removedBaseUrl = baseIsAtc;
  result.removedApiKey = keyIsAtc;
  return result;
}

function installWindowsStartup(cliPath) {
  if (process.platform !== 'win32') return false;
  if (!STARTUP_DIR || !STARTUP_VBS) {
    throw new Error('Cannot determine the Windows Startup folder (APPDATA/home unknown).');
  }
  mkdirSync(STARTUP_DIR, { recursive: true });
  // VBS string literals escape a quote by doubling it; backslashes are literal.
  const vbsPath = cliPath.replace(/"/g, '""');
  const vbsContent = 'Set WshShell = CreateObject("WScript.Shell")\r\nWshShell.Run "node \x22\x22\x22" & "' + vbsPath + '" & "\x22\x22\x22 start", 0, False\r\n';
  writeFileSync(STARTUP_VBS, vbsContent, 'utf-8');
  return true;
}

function removeWindowsStartup() {
  if (!STARTUP_VBS || !existsSync(STARTUP_VBS)) return false;
  unlinkSync(STARTUP_VBS);
  return true;
}

function isWindowsStartupInstalled() {
  return !!STARTUP_VBS && existsSync(STARTUP_VBS);
}

async function initCommand() {
  console.log('');
  printBox([`  ▸ ${c.bold + c.bCyan}Initializing atc (Antigravity to Claude)${c.reset}`], 67);
  console.log('');

  // Strict-validate both files before writing anything.
  const cfg = readAtcConfigStrict();
  readJsonStrict(CLAUDE_SETTINGS, {});
  const port = getPort();
  const keyInfo = getApiKeyInfo(cfg);

  // Singleton guard: if already initialized and healthy, just re-sync settings.
  if (cfg.initialized) {
    const health = await fetchHealthJson(port, 2000);
    if (isAtcHealth(health)) {
      const info = configureClaudeCode(port, keyInfo.key, keyInfo.source);
      console.log(`${c.green}✓${c.reset} ${c.bold + c.bGreen}atc is already initialized and proxy is running healthy!${c.reset}`);
      console.log(`  • Proxy endpoint: ${c.underline}http://localhost:${port}${c.reset}`);
      console.log(`  • ANTHROPIC_API_KEY = ${describeApiKey(info)}`);
      console.log(`  • TUI:            Run "atc" or "atc dash" in terminal\n`);
      console.log(`  To re-sync or change configuration, run: ${c.cyan}atc reinit${c.reset}`);
      console.log(`  To view current accounts and quota, run:  ${c.cyan}atc${c.reset} or ${c.cyan}atc status${c.reset}\n`);
      return;
    }
  }

  let installStartup = false;
  if (process.platform === 'win32') {
    const session = new PromptSession();
    const answer = await session.ask(`${c.bold}Do you want atc to start automatically on Windows boot? [Y/n]:${c.reset} `);
    session.close();
    if (answer === null) {
      eofCancelled('initialization');
      return;
    }
    installStartup = answer.trim().toLowerCase() !== 'n';
  }

  const info = configureClaudeCode(port, keyInfo.key, keyInfo.source);
  console.log(`${c.green}✓${c.reset} ${c.bold}Configuration updated${c.reset} (~/.claude/settings.json):`);
  console.log(`  ${c.cyan}•${c.reset} ANTHROPIC_BASE_URL = http://localhost:${port}`);
  console.log(`  ${c.cyan}•${c.reset} ANTHROPIC_API_KEY  = ${describeApiKey(info)}\n`);

  if (process.platform === 'win32') {
    if (installStartup) {
      try {
        installWindowsStartup(join(__dirname, 'cli.js'));
        console.log(`${c.green}✓${c.reset} Added atc to Windows Startup (runs silently in background on PC boot).\n`);
      } catch (err) {
        console.error(`${c.red}▲ Failed to add Windows Startup entry: ${err.message}${c.reset}\n`);
        process.exitCode = 1;
      }
    } else {
      console.log(`${c.gray}• Skipped Windows Startup configuration.${c.reset}\n`);
    }
  }

  console.log(`${c.bCyan}Starting atc proxy daemon...${c.reset}`);
  const result = await startServer();

  if (result && result.success) {
    try {
      setConfigInitialized(true);
    } catch (err) {
      console.error(`${c.red}▲ Proxy is running, but saving the initialized flag failed: ${err.message}${c.reset}\n`);
      process.exitCode = 1;
      return;
    }
    console.log(`\n🎉 ${c.bold + c.bGreen}Setup complete!${c.reset} Just run "${c.cyan}claude${c.reset}" in any terminal to start using Antigravity models.\n`);
  } else {
    console.error(`\n${c.red}▲${c.reset} ${c.bold + c.red}Proxy failed to start${c.reset}`);
    console.error(`  Configuration has been saved, but the proxy daemon is not responding.`);
    console.error(`  Verify manually: ${c.cyan}curl http://localhost:${port}/health${c.reset}`);
    console.error(`  Or run in foreground: ${c.cyan}atc start --log${c.reset}\n`);
    process.exitCode = 1;
  }
}

async function reinitCommand() {
  console.log('');
  printBox([`  ◆ ${c.bold + c.bCyan}Reinitializing atc Configuration${c.reset}`], 67);
  console.log('');

  const cfg = readAtcConfigStrict();
  readJsonStrict(CLAUDE_SETTINGS, {});
  const keyInfo = getApiKeyInfo(cfg);

  // Controlled cleanup of previous instance: ensure only 1 instance.
  // stopServer verifies identity; an unverified process aborts the reinit.
  console.log(`${c.cyan}•${c.reset} Ensuring any existing proxy daemon is stopped...`);
  const stopResult = await stopServer({ silent: true });
  if (stopResult.refused) {
    console.error(`${c.red}▲ Reinit aborted: PID ${stopResult.pid} could not be verified as the atc daemon (${stopResult.reason || 'unverified'}), so it was not killed and nothing was changed.${c.reset}`);
    console.error(`  If you are certain the PID file is stale, remove it manually: ${c.cyan}rm ${PID_FILE}${c.reset}\n`);
    process.exitCode = 1;
    return;
  }
  if (!stopResult.stopped && !stopResult.notRunning) {
    console.error(`${c.red}▲ Reinit aborted: the existing atc daemon could not be stopped.${c.reset}\n`);
    process.exitCode = 1;
    return;
  }

  const port = getPort();
  const info = configureClaudeCode(port, keyInfo.key, keyInfo.source);
  console.log(`${c.green}✓${c.reset} ${c.bold}Configuration updated:${c.reset} Claude Code re-synced to http://localhost:${port}`);
  console.log(`  ${c.cyan}•${c.reset} ANTHROPIC_API_KEY  = ${describeApiKey(info)}`);

  if (process.platform === 'win32' && isWindowsStartupInstalled()) {
    try {
      installWindowsStartup(join(__dirname, 'cli.js'));
      console.log(`${c.green}✓${c.reset} Refreshed Windows Startup shortcut.`);
    } catch (err) {
      console.error(`${c.red}▲ Failed to refresh Windows Startup entry: ${err.message}${c.reset}`);
      process.exitCode = 1;
    }
  }

  console.log(`\n${c.bCyan}Launching fresh atc proxy instance...${c.reset}`);
  const result = await startServer();

  if (result && result.success) {
    try {
      setConfigInitialized(true);
    } catch (err) {
      console.error(`${c.red}▲ Proxy is running, but saving the initialized flag failed: ${err.message}${c.reset}\n`);
      process.exitCode = 1;
      return;
    }
    console.log(`\n${c.green}✓${c.reset} ${c.bold + c.bGreen}atc proxy successfully reinitialized!${c.reset}\n`);
  } else {
    console.error(`\n${c.red}▲${c.reset} ${c.bold + c.red}Proxy failed to start${c.reset}`);
    console.error(`  Configuration was updated, but the fresh proxy instance did not become healthy.`);
    console.error(`  Run ${c.cyan}atc start --log${c.reset} to diagnose startup errors.\n`);
    process.exitCode = 1;
  }
}

async function defuseCommand() {
  console.log('');
  printBox([`  ◆ ${c.bold + c.bMagenta}Defuse atc from Windows Startup / System${c.reset}`], 67);
  console.log('');

  requireHomeDir();
  const health = await fetchHealthJson(getPort(), 1500);
  const running = isServiceRunning() || isAtcHealth(health);

  // Ask everything first through ONE shared prompt session, so EOF cancels
  // before any change is made.
  const session = new PromptSession();
  let stopDaemon = false;
  if (running) {
    const stopAns = await session.ask(`${c.bold}Do you want to stop the currently running proxy daemon? [Y/n]:${c.reset} `);
    if (stopAns === null) {
      session.close();
      eofCancelled('defuse');
      return;
    }
    stopDaemon = stopAns.trim().toLowerCase() !== 'n';
  }
  const ansClaude = await session.ask(`\n${c.bold}Do you also want to remove atc proxy from Claude Code settings? [y/N]:${c.reset} `);
  session.close();
  if (ansClaude === null) {
    eofCancelled('defuse');
    return;
  }
  const removeClaude = ansClaude.trim().toLowerCase() === 'y';

  let startupRemoved = false;
  if (process.platform === 'win32') {
    try {
      startupRemoved = removeWindowsStartup();
    } catch (err) {
      console.error(`${c.red}▲ Failed to remove Windows Startup entry: ${err.message}${c.reset}`);
      process.exitCode = 1;
    }
  }

  let proxyStopped = false;
  let proxyStopFailed = false;
  if (running && stopDaemon) {
    const stopResult = await stopServer({ silent: true });
    proxyStopped = !!stopResult.stopped;
    if (!proxyStopped && !stopResult.notRunning) {
      proxyStopFailed = true;
      process.exitCode = 1;
      if (stopResult.refused) {
        console.error(`${c.red}▲ Proxy daemon was NOT stopped: PID ${stopResult.pid} could not be verified as the atc daemon (${stopResult.reason || 'unverified'}).${c.reset}`);
      } else {
        console.error(`${c.red}▲ Proxy daemon could not be stopped.${c.reset}`);
      }
    }
  }

  let claudeRemoved = false;
  if (removeClaude) {
    try {
      const result = unconfigureClaudeCode();
      claudeRemoved = result.removedBaseUrl || result.removedApiKey;
    } catch (err) {
      console.error(`${c.red}▲ Failed to update Claude Code settings: ${err.message}${c.reset}`);
      process.exitCode = 1;
    }
  }

  try {
    setConfigInitialized(false);
  } catch (err) {
    console.error(`${c.red}▲ Failed to update atc config: ${err.message}${c.reset}`);
    process.exitCode = 1;
  }

  console.log('');
  if (startupRemoved) {
    console.log(`${c.green}✓${c.reset} Windows Startup integration removed.`);
  } else {
    console.log(`${c.gray}• Windows Startup integration was not present.${c.reset}`);
  }

  if (proxyStopped) {
    console.log(`${c.green}✓${c.reset} Active proxy daemon stopped.`);
  } else if (running && !stopDaemon) {
    console.log(`${c.gray}• Active proxy daemon preserved.${c.reset}`);
  } else if (running && proxyStopFailed) {
    console.log(`${c.red}• Active proxy daemon was not stopped (see above).${c.reset}`);
  } else if (!running) {
    console.log(`${c.gray}• Proxy daemon was not running.${c.reset}`);
  }

  if (claudeRemoved) {
    console.log(`${c.green}✓${c.reset} Removed atc proxy configuration from Claude Code settings.`);
  } else if (removeClaude) {
    console.log(`${c.gray}• No atc proxy configuration found in Claude Code settings.${c.reset}`);
  } else {
    console.log(`${c.gray}• Claude Code configuration preserved.${c.reset}`);
  }

  console.log(`${c.green}•${c.reset} ${c.bold}Existing accounts and credentials preserved${c.reset} (~/.config/atc/).\n`);
  if (!process.exitCode) {
    console.log(`${c.bold}atc has been safely defused.${c.reset}\n`);
  }
}

// Env names an older `atc flex` wrote by mistake, with the exact values it
// wrote. Only those exact pairs are cleaned up; a different value under an
// old name is assumed to be the user's and is left alone.
const FLEX_LEGACY_ENV_VALUES = {
  ANTHROPIC_DEFAULT_SONNET: 'claude-3-7-sonnet-20250219',
  ANTHROPIC_DEFAULT_OPUS: 'claude-3-opus-20240229',
  ANTHROPIC_DEFAULT_HAIKU: 'claude-3-5-haiku-20241022',
  CLAUDE_CODE_SUBAGENT: 'claude-3-5-haiku-20241022'
};

async function flexCommand() {
  console.log('');
  printBox([`  ▸ ${c.bold + c.bCyan}Claude Code Flagship Model Mapping${c.reset}`], 67);
  console.log('');

  ensureConfigDir();
  // Strict-validate both files before writing either of them.
  readAtcConfigStrict();
  readJsonStrict(CLAUDE_SETTINGS, {});

  // 1. Update ~/.config/atc/config.json with premier model mappings
  updateJsonFile(CONFIG_FILE, (cfg) => {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) {
      throw new Error(`Invalid atc config at ${CONFIG_FILE}: expected a JSON object.`);
    }
    if (cfg.modelMapping !== undefined && (!cfg.modelMapping || typeof cfg.modelMapping !== 'object' || Array.isArray(cfg.modelMapping))) {
      throw new Error(`Invalid atc config at ${CONFIG_FILE}: "modelMapping" is not an object.`);
    }
    cfg.modelMapping = cfg.modelMapping || {};
    cfg.modelMapping['claude-3-7-sonnet-20250219'] = 'gemini-3.8-flash-high';
    cfg.modelMapping['claude-3-5-sonnet-20241022'] = 'gemini-3.8-flash-high';
    cfg.modelMapping['claude-3-opus-20240229'] = 'gemini-3.8-flash-high';
    cfg.modelMapping['claude-3-5-haiku-20241022'] = 'gemini-3.1-flash-lite';
    cfg.modelMapping['claude-opus-5-5'] = 'gemini-3.8-flash-high';
    cfg.modelMapping['claude-sonnet-5-5'] = 'gemini-3.8-flash-high';
    cfg.modelMapping['claude-haiku-5-5'] = 'gemini-3.1-flash-lite';
    return cfg;
  });

  // 2. Update ~/.claude/settings.json with the env names the dashboard (and
  // Claude Code) actually read: *_MODEL / CLAUDE_CODE_SUBAGENT_MODEL.
  const preservedLegacyKeys = [];
  updateJsonFile(CLAUDE_SETTINGS, (claudeSettings) => {
    if (!claudeSettings || typeof claudeSettings !== 'object' || Array.isArray(claudeSettings)) {
      throw new Error(`Invalid Claude Code settings at ${CLAUDE_SETTINGS}: expected a JSON object.`);
    }
    if (claudeSettings.env !== undefined && (!claudeSettings.env || typeof claudeSettings.env !== 'object' || Array.isArray(claudeSettings.env))) {
      throw new Error(`Invalid Claude Code settings at ${CLAUDE_SETTINGS}: "env" is not an object.`);
    }
    claudeSettings.env = claudeSettings.env || {};
    claudeSettings.env.ANTHROPIC_MODEL = 'claude-3-7-sonnet-20250219';
    claudeSettings.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-3-7-sonnet-20250219';
    claudeSettings.env.ANTHROPIC_DEFAULT_OPUS_MODEL = 'claude-3-opus-20240229';
    claudeSettings.env.ANTHROPIC_DEFAULT_HAIKU_MODEL = 'claude-3-5-haiku-20241022';
    claudeSettings.env.CLAUDE_CODE_SUBAGENT_MODEL = 'claude-3-5-haiku-20241022';
    for (const [legacyKey, legacyValue] of Object.entries(FLEX_LEGACY_ENV_VALUES)) {
      if (claudeSettings.env[legacyKey] === legacyValue) {
        delete claudeSettings.env[legacyKey];
      } else if (legacyKey in claudeSettings.env) {
        preservedLegacyKeys.push(legacyKey);
      }
    }
    return claudeSettings;
  });

  console.log(`${c.green}✓${c.reset} ${c.bold}Claude Code model variables updated:${c.reset}\n`);
  console.log(`  ${c.cyan}•${c.reset} ANTHROPIC_MODEL              : ${c.bYellow}claude-3-7-sonnet-20250219${c.reset} → gemini-3.8-flash-high`);
  console.log(`  ${c.cyan}•${c.reset} ANTHROPIC_DEFAULT_SONNET_MODEL: ${c.bYellow}claude-3-7-sonnet-20250219${c.reset} → gemini-3.8-flash-high`);
  console.log(`  ${c.cyan}•${c.reset} ANTHROPIC_DEFAULT_OPUS_MODEL  : ${c.bYellow}claude-3-opus-20240229${c.reset}     → gemini-3.8-flash-high`);
  console.log(`  ${c.cyan}•${c.reset} ANTHROPIC_DEFAULT_HAIKU_MODEL : ${c.bYellow}claude-3-5-haiku-20241022${c.reset}  → gemini-3.1-flash-lite`);
  console.log(`  ${c.cyan}•${c.reset} CLAUDE_CODE_SUBAGENT_MODEL    : ${c.bYellow}claude-3-5-haiku-20241022${c.reset}  → gemini-3.1-flash-lite\n`);
  if (preservedLegacyKeys.length > 0) {
    console.log(`  ${c.yellow}▲ Left untouched (old env name with a value atc did not write): ${preservedLegacyKeys.join(', ')}${c.reset}\n`);
  }
  console.log(`  Mappings saved to ~/.config/atc/config.json and ~/.claude/settings.json.\n`);
}

async function daemonCheckCommand() {
  console.log('');
  printBox([`  ◆ ${c.bold + c.bCyan}atc Proxy Daemon Diagnostic${c.reset}`], 67);
  console.log('');

  const port = getPort();
  const pid = getServicePid();

  const startPing = Date.now();
  let health = null;
  let latency = null;

  health = await fetchHealthJson(port, 3000);
  latency = Date.now() - startPing;

  if (isAtcHealth(health)) {
    console.log(`  ${c.bold}DAEMON HEALTH${c.reset}`);
    console.log(`  ${c.green}● ACTIVE & RESPONSIVE${c.reset}\n`);
    console.log(`  ${c.bold}METRICS${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} Process PID:  ${c.bYellow}${health.pid || pid || 'managed'}${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} Listen Port:  ${c.bYellow}${port}${c.reset} (${c.underline}http://127.0.0.1:${port}${c.reset})`);
    console.log(`  ${c.cyan}├─${c.reset} Ping Latency: ${c.bGreen}${latency}ms${c.reset}`);
    if (health.activeEmail) {
      console.log(`  ${c.cyan}├─${c.reset} Active Account: ${c.bold + c.bCyan}${health.activeEmail}${c.reset}`);
    }
    if (health.summary) {
      console.log(`  ${c.cyan}├─${c.reset} Pool Summary: ${health.summary}`);
    }
    console.log(`  ${c.cyan}└─${c.reset} Strategy:     ${c.magenta}${health.strategy || 'pipelined'}${c.reset}\n`);
    console.log(`  ${c.bold}VERDICT${c.reset}`);
    console.log(`  ${c.green}✓ Daemon is completely healthy and serving Claude Code CLI traffic.${c.reset}\n`);
  } else {
    console.log(`  ${c.bold}DAEMON HEALTH${c.reset}`);
    console.log(`  ${c.red}○ OFFLINE / UNRESPONSIVE${c.reset}\n`);
    console.log(`  ${c.bold}DIAGNOSTIC${c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} Process PID:  ${pid ? c.yellow + pid + ' (stale)' + c.reset : c.gray + 'none' + c.reset}`);
    console.log(`  ${c.cyan}├─${c.reset} Listen Port:  ${port}`);
    console.log(`  ${c.cyan}└─${c.reset} HTTP Ping:    ${c.red}Failed / Timed out${c.reset}\n`);
    console.log(`  ${c.bold}REMEDY${c.reset}`);
    console.log(`  Run "${c.cyan}atc start${c.reset}" or "${c.cyan}atc restart${c.reset}" to bring proxy online.\n`);
  }
}

async function uninstallCommand() {
  console.log('');
  printBox([`  ▲ ${c.bold + c.bRed}Uninstall atc Completely from System${c.reset}`], 67);
  console.log('');

  requireHomeDir();

  // Ask everything first through ONE shared prompt session, so piped input
  // works and EOF cancels before anything is removed.
  const session = new PromptSession();
  const ansConfirm = await session.ask(`${c.bold}Are you sure you want to uninstall atc from this system? [y/N]:${c.reset} `);
  if (ansConfirm === null) {
    session.close();
    eofCancelled('uninstall');
    return;
  }
  if (ansConfirm.trim().toLowerCase() !== 'y') {
    session.close();
    console.log(`\n${c.gray}• Uninstallation cancelled.${c.reset}\n`);
    return;
  }
  const ansConfig = await session.ask(`\n${c.bold}Do you also want to remove all saved accounts and configs (~/.config/atc)? [y/N]:${c.reset} `);
  session.close();
  if (ansConfig === null) {
    eofCancelled('uninstall');
    return;
  }
  const removeConfig = ansConfig.trim().toLowerCase() === 'y';

  // 1. Stop daemon (identity-verified inside stopServer)
  const health = await fetchHealthJson(getPort(), 1500);
  const daemonWasRunning = isServiceRunning() || isAtcHealth(health);
  let daemonStopped = false;
  if (daemonWasRunning) {
    console.log(`${c.cyan}•${c.reset} Stopping active proxy daemon...`);
    const stopResult = await stopServer({ silent: true });
    daemonStopped = !!stopResult.stopped;
    if (!daemonStopped && !stopResult.notRunning) {
      if (stopResult.refused) {
        console.error(`${c.red}▲ Uninstall aborted: PID ${stopResult.pid} could not be verified as the atc daemon (${stopResult.reason || 'unverified'}), so it was not killed and nothing was removed.${c.reset}`);
        console.error(`  If you are certain the PID file is stale, remove it manually: ${c.cyan}rm ${PID_FILE}${c.reset}\n`);
      } else {
        console.error(`${c.red}▲ Uninstall aborted: the atc daemon could not be stopped; nothing was removed.${c.reset}\n`);
      }
      process.exitCode = 1;
      return;
    }
  }

  // 2. Remove Windows startup
  let startupRemoved = false;
  if (process.platform === 'win32') {
    try {
      startupRemoved = removeWindowsStartup();
    } catch (err) {
      console.error(`${c.red}▲ Failed to remove Windows Startup entry: ${err.message}${c.reset}`);
      process.exitCode = 1;
    }
  }

  // 3. Unconfigure Claude Code settings
  let claudeRemoved = false;
  try {
    const result = unconfigureClaudeCode();
    claudeRemoved = result.removedBaseUrl || result.removedApiKey;
  } catch (err) {
    console.error(`${c.red}▲ Failed to update Claude Code settings: ${err.message}${c.reset}`);
    process.exitCode = 1;
  }

  // 4. Optionally remove ~/.config/atc. The path is asserted to be exactly
  // <home>/.config/atc before any recursive delete.
  let configRemoved = false;
  if (removeConfig) {
    const expectedConfigDir = join(HOME_DIR, '.config', 'atc');
    if (CONFIG_DIR !== expectedConfigDir) {
      console.error(`${c.red}▲ Refusing to delete unexpected config path: ${CONFIG_DIR}${c.reset}\n`);
      process.exitCode = 1;
      return;
    }
    try {
      const { rmSync } = await import('fs');
      if (existsSync(CONFIG_DIR)) {
        rmSync(CONFIG_DIR, { recursive: true, force: true });
        configRemoved = !existsSync(CONFIG_DIR);
        if (!configRemoved) throw new Error(`${CONFIG_DIR} still exists after removal`);
      }
    } catch (err) {
      console.error(`${c.red}▲ Failed to remove ${CONFIG_DIR}: ${err.message}${c.reset}`);
      process.exitCode = 1;
    }
  } else {
    // Config is kept: only clear the initialized flag if the file exists.
    // (When config was removed above, never recreate it here.)
    try {
      setConfigInitialized(false);
    } catch (err) {
      console.error(`${c.red}▲ Failed to update atc config: ${err.message}${c.reset}`);
      process.exitCode = 1;
    }
  }

  console.log('');
  if (daemonStopped) {
    console.log(`${c.green}✓${c.reset} Proxy daemon stopped.`);
  } else {
    console.log(`${c.gray}• Proxy daemon was not running.${c.reset}`);
  }
  if (startupRemoved) {
    console.log(`${c.green}✓${c.reset} Windows Startup integration removed.`);
  } else {
    console.log(`${c.gray}• Windows Startup integration was not present.${c.reset}`);
  }
  if (claudeRemoved) {
    console.log(`${c.green}✓${c.reset} Claude Code proxy configuration removed.`);
  } else {
    console.log(`${c.gray}• No atc proxy configuration found in Claude Code settings.${c.reset}`);
  }
  if (configRemoved) {
    console.log(`${c.green}✓${c.reset} Saved accounts and configuration removed (~/.config/atc).`);
  } else if (removeConfig) {
    console.log(`${c.red}• Saved accounts and configuration could not be removed (see above).${c.reset}`);
  } else {
    console.log(`${c.gray}• Saved accounts preserved at ~/.config/atc.${c.reset}`);
  }

  console.log(`\n${c.bold}To complete total uninstallation, remove the CLI package:${c.reset}`);
  console.log(`  ${c.bCyan}npm uninstall -g @8w6s/atc${c.reset}\n`);
}

/** Spawn a detached GUI/launcher process without a shell; report spawn errors. */
function spawnDetached(cmd, cmdArgs, env = null) {
  return new Promise((resolveSpawn) => {
    let settled = false;
    let child;
    try {
      child = spawn(cmd, cmdArgs, {
        detached: true,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
        env: env || process.env
      });
    } catch (err) {
      return resolveSpawn({ ok: false, error: err });
    }
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        resolveSpawn({ ok: false, error: err });
      }
    });
    child.once('spawn', () => {
      if (!settled) {
        settled = true;
        child.unref();
        resolveSpawn({ ok: true, pid: child.pid });
      }
    });
  });
}

async function handleDesktopCommand(subCommand = 'status') {
  // Strict config read: a corrupt config must not silently fall back to the
  // local key and overwrite the desktop integration with wrong values.
  const cfg = readAtcConfigStrict();
  const port = getPort();
  const keyInfo = getApiKeyInfo(cfg);
  const apiKey = keyInfo.key || LOCAL_API_KEY;
  const configPath = getClaudeDesktopConfigPath();
  const launcherPath = getClaudeDesktopLauncherPath();

  if (subCommand === 'setup' || subCommand === 'sync' || subCommand === 'install') {
    console.log(`\n${c.bold + c.bCyan}━━━ CLAUDE DESKTOP INTEGRATION SETUP ━━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}`);
    const res = await syncClaudeDesktopIntegration({ port, apiKey });
    if (res.success) {
      console.log(`  ${c.green}✓${c.reset} Config file:    ${res.configPath}`);
      console.log(`  ${c.green}✓${c.reset} Launcher:       ${res.launcherPath}`);
      console.log(`  ${c.green}✓${c.reset} MCP Bridge:     Registered "atc-bridge" server`);
      console.log(`  ${c.green}✓${c.reset} API key:        ${keyInfo.key ? describeApiKey({ source: keyInfo.source }) : `${LOCAL_API_KEY} (no apiKey in config.json; local default)`}`);
      console.log(`\n  ${c.white}To start Claude Desktop routed through atc proxy:${c.reset}`);
      if (process.platform === 'win32') {
        console.log(`  ${c.cyan}cmd /c "${res.launcherPath}"${c.reset}  (or simply: ${c.bCyan}atc desktop launch${c.reset})\n`);
      } else {
        console.log(`  ${c.cyan}bash "${res.launcherPath}"${c.reset}  (or simply: ${c.bCyan}atc desktop launch${c.reset})\n`);
      }
    } else {
      console.error(`  ${c.red}✗ Setup failed:${c.reset} ${res.error}\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (subCommand === 'launch' || subCommand === 'start') {
    const res = await syncClaudeDesktopIntegration({ port, apiKey });
    if (!res.success) {
      console.error(`\n  ${c.red}✗ Cannot launch Claude Desktop:${c.reset} ${res.error}\n`);
      process.exitCode = 1;
      return;
    }
    const effectiveLauncher = res.launcherPath || launcherPath;
    console.log(`\n${c.bold + c.bCyan}Starting Claude Desktop via atc proxy...${c.reset}`);
    console.log(`  Proxy endpoint: ${c.green}http://localhost:${port}${c.reset}`);
    console.log(`  Launcher:       ${c.gray}${effectiveLauncher}${c.reset}\n`);

    // No shell anywhere: paths with spaces/&/| are inert single arguments.
    let launchResult;
    if (process.platform === 'win32') {
      launchResult = await spawnDetached('rundll32', ['url.dll,FileProtocolHandler', effectiveLauncher]);
    } else if (process.platform === 'darwin') {
      launchResult = await spawnDetached('open', ['-a', 'Claude'], {
        ...process.env,
        ANTHROPIC_BASE_URL: `http://localhost:${port}`,
        ANTHROPIC_API_KEY: apiKey
      });
    } else {
      launchResult = await spawnDetached('bash', [effectiveLauncher]);
    }
    if (!launchResult.ok) {
      console.error(`  ${c.red}✗ Failed to launch Claude Desktop: ${launchResult.error.message}${c.reset}\n`);
      process.exitCode = 1;
    }
    return;
  }

  // Default: status. Probe the registered bridge for real (initialize +
  // ping over stdio) instead of trusting that a config key exists.
  // getClaudeDesktopBridgeStatus never throws: an invalid desktop config
  // comes back as { valid: false, error } and is reported, not crashed on.
  const bridgeStatus = await getClaudeDesktopBridgeStatus();
  if (!bridgeStatus.valid) {
    console.error(`\n  ${c.red}✗ Could not read Claude Desktop config: ${bridgeStatus.error}${c.reset}`);
    console.error(`  ${c.gray}Fix or remove ${bridgeStatus.configPath}, then run "atc desktop setup" again. Nothing was overwritten.${c.reset}\n`);
    process.exitCode = 1;
    return;
  }
  const launcherExists = bridgeStatus.launcherExists;
  let bridgeLine;
  if (!bridgeStatus.configured) {
    bridgeLine = `${c.yellow}NOT CONFIGURED${c.reset}`;
  } else if (bridgeStatus.probe?.ok) {
    bridgeLine = `${c.green}ACTIVE ("atc", probe ok: ${bridgeStatus.probe.detail})${c.reset}`;
  } else {
    bridgeLine = `${c.red}CONFIGURED BUT NOT WORKING (${bridgeStatus.probe?.detail || 'probe failed'})${c.reset}`;
    process.exitCode = 1;
  }

  console.log(`\n${c.bold + c.bCyan}━━━ CLAUDE DESKTOP INTEGRATION STATUS ━━━━━━━━━━━━━━━━━━━━━━━━${c.reset}`);
  console.log(`  Config file:    ${bridgeStatus.configExists ? c.green + configPath : c.gray + configPath + ' (not created yet)'}${c.reset}`);
  console.log(`  MCP Bridge:     ${bridgeLine}`);
  if (bridgeStatus.configured) {
    console.log(`  Bridge file:    ${bridgeStatus.bridgeExists ? c.green + bridgeStatus.bridgePath : c.red + (bridgeStatus.bridgePath || '(none registered)') + ' (missing)'}${c.reset}`);
  }
  console.log(`  Launcher:       ${launcherExists ? c.green + launcherPath : c.gray + 'None (run atc desktop setup)'}${c.reset}`);
  console.log(`  Target proxy:   ${c.cyan}http://localhost:${port}${c.reset}\n`);

  console.log(`  ${c.white}Available commands:${c.reset}`);
  console.log(`    ${c.cyan}atc desktop setup${c.reset}   Sync MCP bridge server and generate launcher script`);
  console.log(`    ${c.cyan}atc desktop launch${c.reset}  Open Claude Desktop routed through atc proxy`);
  console.log(`    ${c.cyan}atc desktop status${c.reset}  Show this status inspection\n`);
}

/**
 * --help/--version only act when they appear before any `--claude`
 * passthrough. In `atc --claude <account> --help` the flag is Claude Code's.
 */
function mainFlagAction(argv) {
  if (!argv || argv.length === 0) return null;
  // Only flags before a `--claude` passthrough belong to atc; everything
  // after `atc --claude <account>` is Claude Code's, including --help.
  const claudeIdx = argv.indexOf('--claude');
  const head = claudeIdx === -1 ? argv : argv.slice(0, claudeIdx);
  for (const arg of head) {
    if (arg === '--help' || arg === '-h' || arg === '-H' || arg === 'help') return 'help';
    if (arg === '--version' || arg === '-v' || arg === 'version') return 'version';
  }
  return null;
}

function findOnPath(names) {
  const dirs = (process.env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Spawn Claude Code without a shell, so &, |, etc. in its arguments are
 * never interpreted. On Windows the real claude.exe/.cmd is resolved from
 * PATH and spawned directly with shell:false; Node >= 20.18.1 (see
 * package.json engines) escapes arguments when launching .cmd/.bat files,
 * which keeps metacharacters inert.
 */
function spawnClaude(claudeArgs, env) {
  if (process.platform === 'win32') {
    const found = findOnPath(['claude.exe', 'claude.cmd', 'claude.bat', 'claude.com']);
    if (found) return spawn(found, claudeArgs, { env, stdio: 'inherit', shell: false });
  }
  return spawn('claude', claudeArgs, { env, stdio: 'inherit', shell: false });
}

/** Escape a value for a systemd unit (% is the specifier introducer). */
function escapeSystemdValue(value) {
  return String(value).replace(/%/g, '%%');
}

/** Quote one systemd argument when it contains whitespace/quotes/backslashes. */
function quoteSystemdArg(value) {
  const escaped = escapeSystemdValue(value);
  if (!/[\s"\\]/.test(escaped)) return escaped;
  return '"' + escaped.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

// Account commands return { ok, error? }; a failed command must exit non-zero.
function applyAccountResult(result) {
  if (result && result.ok === false) process.exitCode = 1;
  return result;
}

async function main() {
  // --help/--version only when they are the main command; everything after
  // `atc --claude <account>` is passed through to Claude Code untouched.
  const flagAction = mainFlagAction(args);
  if (flagAction === 'help') {
    showHelp();
    return;
  }
  if (flagAction === 'version') {
    showVersion();
    return;
  }

  if (!HOME_DIR || !CONFIG_DIR || !CLAUDE_DIR) {
    console.error(`${c.red}▲ Cannot determine your home directory (HOME/USERPROFILE unset and os.homedir() is empty). Refusing to use a path relative to the current directory. Set HOME and retry.${c.reset}`);
    process.exit(1);
  }

  // Handle commands
    switch (command) {
    case '--claude': {
      const target = args[1];
      if (!target) {
        console.error(`${c.red}Usage: atc --claude <account-index|email> [claude args...]${c.reset}`);
        process.exit(1);
      }

      const accountsPath = join(CONFIG_DIR, 'accounts.json');
      if (!existsSync(accountsPath)) {
        console.error(`${c.red}No accounts found at ${accountsPath}${c.reset}`);
        process.exit(1);
      }

      let accounts;
      try {
        const { value: raw } = readJsonStrict(accountsPath, {});
        accounts = Array.isArray(raw) ? raw : (raw.accounts || []);
      } catch (err) {
        console.error(`${c.red}${err.message}${c.reset}`);
        process.exit(1);
      }
      const accountIdx = resolveAccountIndex(accounts, target);
      const account = accountIdx >= 0 ? accounts[accountIdx] : null;
      if (!account) {
        console.error(`${c.red}Account not found: ${target}${c.reset}`);
        process.exit(1);
      }
      const accountIndex = accountIdx + 1;

      // Use the configured port/key, and verify the daemon's identity
      // before registering a session (which sends the account email).
      readAtcConfigStrict();
      const port = getPort();
      const baseUrl = `http://127.0.0.1:${port}`;
      const health = await fetchHealthJson(port, 2500);
      if (!isAtcHealth(health)) {
        console.error(`${c.red}Failed to register session: no verified atc daemon answering at ${baseUrl} (/health did not match the atc daemon shape).${c.reset}`);
        console.error(`${c.dim}Make sure the daemon is running on the configured port (atc start).${c.reset}`);
        process.exit(1);
      }
      const uuid = randomUUID();

      try {
        const regRes = await fetch(`${baseUrl}/api/sessions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders() },
          body: JSON.stringify({
            uuid,
            accountIndex,
            accountEmail: account.email
          }),
          signal: AbortSignal.timeout(5000)
        });
        if (!regRes.ok) {
          const body = (await regRes.text().catch(() => '')).slice(0, 300);
          throw new Error(`HTTP ${regRes.status}${body ? `: ${body}` : ''}`);
        }
      } catch (err) {
        console.error(`${c.red}Failed to register session with atc daemon at ${baseUrl}: ${err.message}${c.reset}`);
        console.error(`${c.dim}Make sure the daemon is running (atc start) and config.json apiKey matches the daemon.${c.reset}`);
        process.exit(1);
      }

      const claudeArgs = args.slice(2);
      const sessionEnv = {
        ...process.env,
        ANTHROPIC_BASE_URL: `${baseUrl}/s/${uuid}`,
        ANTHROPIC_API_KEY: getApiKey() || LOCAL_API_KEY,
        ATC_SESSION_UUID: uuid
      };

      const child = spawnClaude(claudeArgs, sessionEnv);

      let childSettled = false;
      const deleteSession = async () => {
        try {
          await fetch(`${baseUrl}/api/sessions/${uuid}`, {
            method: 'DELETE',
            headers: authHeaders(),
            signal: AbortSignal.timeout(3000)
          });
        } catch {}
      };
      child.on('exit', async (code, signal) => {
        if (childSettled) return;
        childSettled = true;
        await deleteSession();
        if (signal) process.exit(signalExitCode(signal));
        process.exit(Number.isInteger(code) ? code : 1);
      });
      child.on('error', async (err) => {
        if (childSettled) return;
        childSettled = true;
        console.error(`${c.red}Failed to launch claude: ${err.message}${c.reset}`);
        await deleteSession();
        process.exit(1);
      });
      return;
    }

    case 'session': {
      const sub = args[1];
      if (sub === 'bind') {
        const uuid = process.env.ATC_SESSION_UUID;
        if (!uuid) {
          process.exit(0);
        }
        let stdinData = '';
        for await (const chunk of process.stdin) {
          stdinData += chunk;
        }
        let payload = {};
        try {
          payload = stdinData ? JSON.parse(stdinData) : {};
        } catch {}
        const port = getPort();
        try {
          const bindRes = await fetch(`http://127.0.0.1:${port}/api/sessions/${uuid}/bind`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...authHeaders() },
            body: JSON.stringify({
              claudeSessionId: payload.session_id || null,
              cwd: payload.cwd || process.cwd()
            }),
            signal: AbortSignal.timeout(3000)
          });
          if (!bindRes.ok) {
            console.error(`atc session bind failed: HTTP ${bindRes.status} from daemon on port ${port}`);
          }
        } catch (err) {
          // Hook context: report on stderr but never break Claude Code.
          console.error(`atc session bind failed: ${err.message}`);
        }
        process.exit(0);
      }
      console.error(`${c.red}Usage: atc session bind${c.reset}`);
      process.exit(1);
    }

    case 'sessions': {
      const port = getPort();
      const baseUrl = `http://127.0.0.1:${port}`;
      try {
        const res = await fetch(`${baseUrl}/api/sessions`, {
          headers: authHeaders(),
          signal: AbortSignal.timeout(5000)
        });
        if (!res.ok) {
          const body = (await res.text().catch(() => '')).slice(0, 300);
          throw new Error(`HTTP ${res.status}${body ? `: ${body}` : ''}`);
        }
        const data = await res.json();
        const sessions = data.sessions || [];
        if (sessions.length === 0) {
          console.log(`${c.dim}No active sessions.${c.reset}`);
        } else {
          for (const s of sessions) {
            const acc = s.accountIndex ? `#${s.accountIndex} (${s.accountEmail || 'unknown'})` : (s.accountEmail || 'unassigned');
            const cwd = s.cwd ? `  cwd=${s.cwd}` : '';
            console.log(`${c.cyan}${s.uuid}${c.reset}  ${acc}  lastSeen=${s.lastSeenAt}${cwd}`);
          }
        }
      } catch (err) {
        console.error(`${c.red}Failed to query sessions at ${baseUrl}: ${err.message}${c.reset}`);
        process.exit(1);
      }
      break;
    }

    case 'service': {
      if (process.platform !== 'linux') {
        console.error(`${c.yellow}systemd user service commands are only supported on Linux.${c.reset}`);
        process.exit(1);
      }
      const sub = args[1] || 'status';
      const repoRoot = join(__dirname, '..');
      const unitSrc = join(repoRoot, 'deploy', 'systemd', 'atc.service');
      const xdgConfig = process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
        ? process.env.XDG_CONFIG_HOME
        : join(HOME_DIR, '.config');
      const unitDir = join(xdgConfig, 'systemd', 'user');
      const unitDst = join(unitDir, 'atc.service');

      const runSysctl = (ctlArgs) => new Promise((resolveCode) => {
        const child = spawn('systemctl', ['--user', ...ctlArgs], { stdio: 'inherit', shell: false });
        child.on('exit', (code, signal) => resolveCode(signal ? signalExitCode(signal) : (code ?? 1)));
        child.on('error', (err) => {
          console.error(`${c.red}systemctl error: ${err.message}${c.reset}`);
          resolveCode(1);
        });
      });

      if (sub === 'install') {
        if (!existsSync(unitSrc)) {
          console.error(`${c.red}Service template not found: ${unitSrc}${c.reset}`);
          process.exit(1);
        }
        mkdirSync(unitDir, { recursive: true });
        const execStart = `${quoteSystemdArg(process.execPath)} ${quoteSystemdArg(join(repoRoot, 'src', 'index.js'))}`;
        const template = readFileSync(unitSrc, 'utf-8')
          .replace(/^WorkingDirectory=.*$/m, `WorkingDirectory=${quoteSystemdArg(repoRoot)}`)
          .replace(/^ExecStart=.*$/m, `ExecStart=${execStart}`)
          .replace(/^Environment=ATC_PORT=.*$/m, `Environment=ATC_PORT=${getPort()}`);
        writeFileSync(unitDst, template, 'utf-8');

        const reloadCode = await runSysctl(['daemon-reload']);
        if (reloadCode !== 0) {
          console.error(`${c.red}▲ Wrote ${unitDst}, but "systemctl --user daemon-reload" failed (exit ${reloadCode}); the service was not enabled.${c.reset}`);
          process.exit(1);
        }
        const enableCode = await runSysctl(['enable', '--now', 'atc']);
        if (enableCode !== 0) {
          console.error(`${c.red}▲ Wrote ${unitDst}, but "systemctl --user enable --now atc" failed (exit ${enableCode}).${c.reset}`);
          process.exit(1);
        }
        console.log(`${c.green}Installed and enabled systemd user unit at ${unitDst}${c.reset}`);
        break;
      }
      if (sub === 'status') {
        const code = await runSysctl(['status', 'atc']);
        process.exit(code);
      }
      if (sub === 'remove' || sub === 'uninstall') {
        let failed = false;
        if (existsSync(unitDst)) {
          const disableCode = await runSysctl(['disable', '--now', 'atc']);
          if (disableCode !== 0) {
            console.error(`${c.red}▲ "systemctl --user disable --now atc" failed (exit ${disableCode}).${c.reset}`);
            failed = true;
          }
          try {
            unlinkSync(unitDst);
            console.log(`${c.green}Removed ${unitDst}${c.reset}`);
          } catch (err) {
            console.error(`${c.red}▲ Failed to remove ${unitDst}: ${err.message}${c.reset}`);
            failed = true;
          }
          const reloadCode = await runSysctl(['daemon-reload']);
          if (reloadCode !== 0) {
            console.error(`${c.red}▲ "systemctl --user daemon-reload" failed (exit ${reloadCode}).${c.reset}`);
            failed = true;
          }
        } else {
          console.log(`${c.gray}• systemd user unit was not present (${unitDst}).${c.reset}`);
        }
        if (failed) process.exit(1);
        break;
      }
      console.error(`${c.red}Usage: atc service <install|status|remove>${c.reset}`);
      process.exit(1);
    }

    case 'start': {
      const result = await startServer();
      if (!result || !result.success) process.exitCode = 1;
      break;
    }

    case 'stop': {
      const result = await stopServer();
      if (result && result.refused) process.exitCode = 1;
      else if (result && !result.stopped && !result.notRunning) process.exitCode = 1;
      break;
    }

    case 'restart': {
      const result = await restartServer();
      if (!result || !result.success) process.exitCode = 1;
      break;
    }

    case 'dash':
    case 'dashboard':
    case 'tui':
      await runInteractiveDashboard();
      break;

    case 'status':
    case 'list':
      await showAccountStatus();
      break;

    case 'switch':
      applyAccountResult(await switchAccount(args[1]));
      break;

    case 'check':
    case 'probe':
      applyAccountResult(await checkAccounts());
      break;

    case 'login':
    case 'add': {
      const noBrowser = args.includes('--no-browser');
      applyAccountResult(await loginAccount({ noBrowser }));
      break;
    }

    case 'init':
    case 'initialize':
      await initCommand();
      break;

    case 'reinit':
    case 'reinitialize':
      await reinitCommand();
      break;

    case 'defuse':
      await defuseCommand();
      break;

    case 'uninstall':
      await uninstallCommand();
      break;

    case 'flex':
      await flexCommand();
      break;

    case 'daemon':
      await daemonCheckCommand();
      break;

    case 'doctor':
      await runDoctor({ fix: args.includes('--fix'), restartDaemon: () => restartServer() });
      break;

    case 'stats':
    case 'telemetry':
      await showTelemetryStats();
      break;

    case 'logs':
    case 'tail': {
      const follow = args.includes('-f') || args.includes('--follow');
      const nIdx = args.indexOf('-n');
      const limit = nIdx !== -1 && args[nIdx + 1] ? parseInt(args[nIdx + 1], 10) || 30 : 30;
      await showLiveLogs({ limit, follow });
      break;
    }

    case 'lock':
      await toggleSingleAccountLock(args[1]);
      break;

    case 'settings':
    case 'config':
      await runInteractiveDashboard({ initialScreen: 'settings' });
      break;

    case 'desktop':
      await handleDesktopCommand(args[1]);
      break;

    case 'remove':
    case 'rm':
    case 'del':
    case 'delete':
      applyAccountResult(await removeAccount(args[1], { yes: args.includes('--yes') || args.includes('-y') }));
      break;

    case 'toggle':
      applyAccountResult(await toggleAccount(args[1]));
      break;

    case 'models': {
      const target = args.slice(1).find(a => !a.startsWith('-'));
      applyAccountResult(await showBackendModels(target, { refresh: args.includes('--refresh') }));
      break;
    }

    case 'mapid':
    case 'map':
      showModelMappings();
      break;

    case 'changelog':
    case 'changelogs':
    case 'cl':
      await showInteractiveChangelog();
      break;

    case 'update':
    case 'upgrade':
      await updateCommand();
      break;

    case 'ui':
      console.log(`\n${c.cyan}ℹ️  WebUI panel has been removed.${c.reset}`);
      console.log(`   Use the interactive terminal dashboard instead: ${c.bold + c.bGreen}atc${c.reset} (or ${c.cyan}atc dash${c.reset})\n`);
      break;

    case 'accounts': {
      const sub = args[1];
      if (sub === 'list') await showAccountStatus();
      else if (sub === 'switch') applyAccountResult(await switchAccount(args[2]));
      else if (sub === 'verify' || sub === 'check') applyAccountResult(await checkAccounts());
      else if (sub === 'remove') applyAccountResult(await removeAccount(args[2], { yes: args.includes('--yes') || args.includes('-y') }));
      else if (sub === 'add') applyAccountResult(await loginAccount({ noBrowser: args.includes('--no-browser') }));
      else await showAccountStatus();
      break;
    }

    case 'help':
      showHelp();
      break;

    case 'version':
      showVersion();
      break;

    case undefined:
      if (process.stdin.isTTY) {
        await runInteractiveDashboard();
      } else {
        await showAccountStatus();
      }
      break;

    default:
      console.error(`Unknown command: ${command}`);
      console.error('Run "atc --help" for usage information.');
      process.exit(1);
  }
}

// Pure helpers exported for tests; importing this module must not run main.
export {
  isAtcHealth,
  isAtcCommandLine,
  extractDaemonArgs,
  mainFlagAction,
  signalExitCode,
  escapeSystemdValue,
  quoteSystemdArg,
  FLEX_LEGACY_ENV_VALUES
};

const invokedPath = process.argv[1]
  ? (() => { try { return realpathSync(process.argv[1]); } catch { return resolve(process.argv[1]); } })()
  : null;
let selfPath = __filename;
try { selfPath = realpathSync(__filename); } catch {}

if (invokedPath && invokedPath === selfPath) {
  main().catch((err) => {
    console.error('Error:', err.message);
    process.exit(1);
  });
}
