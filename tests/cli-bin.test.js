import test from 'node:test';
import assert from 'node:assert/strict';
import {
    isAtcHealth,
    isAtcCommandLine,
    extractDaemonArgs,
    mainFlagAction,
    signalExitCode,
    escapeSystemdValue,
    quoteSystemdArg,
    FLEX_LEGACY_ENV_VALUES
} from '../bin/cli.js';

const validHealth = {
    status: 'ok',
    pid: 1234,
    uptimeSec: 42,
    capabilities: ['isolated-tls', 'pacer']
};

test('isAtcHealth accepts only the full atc daemon shape', () => {
    assert.equal(isAtcHealth(validHealth), true);
    assert.equal(isAtcHealth(null), false);
    assert.equal(isAtcHealth({ status: 'ok' }), false);
    assert.equal(isAtcHealth({ ...validHealth, status: 'error' }), false);
    assert.equal(isAtcHealth({ ...validHealth, pid: '1234' }), false);
    assert.equal(isAtcHealth({ ...validHealth, pid: 0 }), false);
    assert.equal(isAtcHealth({ ...validHealth, uptimeSec: undefined }), false);
    assert.equal(isAtcHealth({ ...validHealth, capabilities: [] }), false);
    assert.equal(isAtcHealth({ ...validHealth, capabilities: ['other'] }), false);
});

test('isAtcCommandLine recognizes the daemon and rejects unrelated processes', () => {
    assert.equal(isAtcCommandLine('node /home/u/atc/src/index.js --fallback'), true);
    assert.equal(isAtcCommandLine('/usr/bin/node src/index.js'), true);
    assert.equal(isAtcCommandLine('node C:\\Users\\u\\atc\\src\\index.js'), true);
    assert.equal(isAtcCommandLine('atc daemon'), true);
    assert.equal(isAtcCommandLine('sleep 100'), false);
    assert.equal(isAtcCommandLine('node /home/u/other/server.js'), false);
    assert.equal(isAtcCommandLine(''), false);
    assert.equal(isAtcCommandLine(null), false);
});

test('extractDaemonArgs forwards only daemon flags', () => {
    assert.deepEqual(
        extractDaemonArgs(['--fix', '--fallback', '--strategy=sticky', '--log', 'restart']),
        ['--fallback', '--strategy=sticky']
    );
    assert.deepEqual(extractDaemonArgs(['--strategy', 'warmup', '--unknown']), ['--strategy', 'warmup']);
    assert.deepEqual(extractDaemonArgs(['--strategy']), []);
    assert.deepEqual(extractDaemonArgs(['--strategy=']), []);
    assert.deepEqual(extractDaemonArgs([]), []);
});

test('mainFlagAction only treats a leading flag as help/version', () => {
    assert.equal(mainFlagAction(['--help']), 'help');
    assert.equal(mainFlagAction(['-h']), 'help');
    assert.equal(mainFlagAction(['help']), 'help');
    assert.equal(mainFlagAction(['--version']), 'version');
    assert.equal(mainFlagAction(['-v']), 'version');
    // Flags after --claude <account> belong to Claude Code.
    assert.equal(mainFlagAction(['--claude', '1', '--help']), null);
    assert.equal(mainFlagAction(['--claude', 'a@b.c', '--version']), null);
    assert.equal(mainFlagAction(['start', '--help']), 'help');
    assert.equal(mainFlagAction(['--help', '--claude', '1']), 'help');
    assert.equal(mainFlagAction([]), null);
});

test('signalExitCode maps signals to 128+signo', () => {
    assert.equal(signalExitCode('SIGTERM'), 143);
    assert.equal(signalExitCode('SIGINT'), 130);
    assert.equal(signalExitCode('SIGKILL'), 137);
    assert.equal(signalExitCode('NOPE'), 1);
});

test('systemd escaping handles % and whitespace', () => {
    assert.equal(escapeSystemdValue('/home/u/100%/atc'), '/home/u/100%%/atc');
    assert.equal(quoteSystemdArg('/home/u/atc'), '/home/u/atc');
    assert.equal(quoteSystemdArg('/home/my user/atc'), '"/home/my user/atc"');
    assert.equal(quoteSystemdArg('/home/100%/my atc'), '"/home/100%%/my atc"');
    assert.equal(quoteSystemdArg('/home/u/a"b'), '"/home/u/a\\"b"');
});

test('flex legacy env values are the exact pairs old flex wrote', () => {
    assert.deepEqual(Object.keys(FLEX_LEGACY_ENV_VALUES).sort(), [
        'ANTHROPIC_DEFAULT_HAIKU',
        'ANTHROPIC_DEFAULT_OPUS',
        'ANTHROPIC_DEFAULT_SONNET',
        'CLAUDE_CODE_SUBAGENT'
    ]);
});
