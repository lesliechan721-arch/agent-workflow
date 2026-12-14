import path from 'node:path';

import fs from 'fs-extra';
import { describe, expect, it } from 'vitest';

import { runCli } from '../../src/index.js';
import { createCapturedCliIo } from '../helpers/cli-entry.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

describe('CLI root entry', () => {
  it.each([false, true])('shows help for bare aw regardless of interactivity (interactive=%s)', async (interactive) => {
    const captured = createCapturedCliIo();
    const exitCode = await runCli([], {
      interactive,
      io: captured.io,
    });

    expect(exitCode).toBe(0);
    expect(captured.readStderr()).toBe('');
    expect(captured.readStdout()).toContain('Usage: aw');
    expect(captured.readStdout()).toContain('plugin');
    expect(captured.readStdout()).not.toMatch(/^\s+tui\b/mu);
  });

  it.each([false, true])('returns Schema v2 JSON help for bare aw --json (interactive=%s)', async (interactive) => {
    const captured = createCapturedCliIo();
    const exitCode = await runCli(['--json'], {
      interactive,
      io: captured.io,
    });

    expect(exitCode).toBe(0);
    expect(captured.readStderr()).toBe('');
    const payload = JSON.parse(captured.readStdout());
    expect(payload).toMatchObject({
      schemaVersion: 2,
      command: 'help',
      status: 'success',
      data: {
        usage: expect.stringContaining('aw'),
      },
    });
    expect(payload.data.commands.map((sub: { name: string }) => sub.name)).not.toContain('tui');
  });

  it.each([
    { argv: ['tui'], json: false },
    { argv: ['tui', '--json'], json: true },
  ])('rejects the removed tui command ($argv) with exit code 2', async ({ argv, json }) => {
    const captured = createCapturedCliIo();
    const exitCode = await runCli(argv, {
      interactive: true,
      io: captured.io,
    });

    expect(exitCode).toBe(2);
    if (json) {
      expect(JSON.parse(captured.readStdout())).toMatchObject({
        schemaVersion: 2,
        status: 'failed',
        diagnostics: [expect.objectContaining({ code: 'invalidArguments' })],
      });
    } else {
      expect(captured.readStdout()).toContain('invalidArguments');
      expect(captured.readStdout()).toMatch(/unknown command/iu);
      expect(captured.readStderr()).not.toContain('invalidArguments');
    }
  });

  it('does not start any console when given bare --debug without a subcommand', async () => {
    const captured = createCapturedCliIo();
    const exitCode = await runCli(['--debug'], {
      interactive: true,
      io: captured.io,
    });

    expect(exitCode).toBe(2);
    expect(captured.readStdout()).toContain('invalidArguments');
    expect(captured.readStdout()).toContain('Missing command. Run "aw --help" for usage.');
    expect(captured.readStdout()).not.toContain('(outputHelp)');
    expect(captured.readStdout()).not.toContain('\u001B[');

    const groupCaptured = createCapturedCliIo();
    expect(await runCli(['plugin'], {
      interactive: true,
      io: groupCaptured.io,
    })).toBe(2);
    expect(groupCaptured.readStdout()).toContain('Missing subcommand. Run "aw plugin --help" for usage.');
    expect(groupCaptured.readStdout()).not.toContain('(outputHelp)');

    const jsonCaptured = createCapturedCliIo();
    expect(await runCli(['--debug', '--json'], {
      interactive: true,
      io: jsonCaptured.io,
    })).toBe(0);
    expect(JSON.parse(jsonCaptured.readStdout())).toMatchObject({
      schemaVersion: 2,
      command: 'help',
      status: 'success',
    });
  });

  it('does not persist config values from argv in a real debug log', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const captured = createCapturedCliIo();
    const logFile = path.join(isolation.layout.debugLogsDir, 'config-value.log');
    const secret = 'unknown-config-secret-value';

    const exitCode = await runCli([
      'plugin', 'config', 'set', 'missing/demo', 'unknown-sensitive-key',
      '--context', 'user', '--value-json', JSON.stringify(secret),
      '--debug', '--log-file', logFile,
    ], {
      cwd: isolation.layout.fixtureCwd,
      env: isolation.env,
      interactive: false,
      io: captured.io,
    });

    expect(exitCode).toBe(3);
    const debugLog = await fs.readFile(logFile, 'utf8');
    expect(debugLog).not.toContain(secret);
    expect(debugLog).not.toContain('unknown-sensitive-key');
  });

  it(
    'rejects a bare log file option without its required value',
    async () => {
      const captured = createCapturedCliIo();
      const exitCode = await runCli(['--log-file'], {
        interactive: true,
        io: captured.io,
      });

      expect(exitCode).toBe(2);
      expect(captured.readStdout()).toContain('invalidArguments');
      expect(captured.readStderr()).not.toContain('invalidArguments');
    },
  );

  it('rejects a generic invalid command', async () => {
    const captured = createCapturedCliIo();
    const exitCode = await runCli(['invalid-command'], { io: captured.io });

    expect(exitCode).toBe(2);
    expect(captured.readStdout()).toMatch(/unknown command/iu);
    expect(captured.readStderr()).not.toMatch(/unknown command/iu);
    expect(captured.readStdout()).toContain('FAILED');
  });
});
