import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildProgram, runCli, type CliRuntimeOptions } from '../../src/index.js';
import { NON_RESULT_BYPASS_COMMAND_IDS, PUBLIC_RESULT_COMMAND_IDS } from '../../src/output/public-command-ids.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

async function invoke(argv: string[], options: CliRuntimeOptions = {}) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, { ...options, io: {
    stdout: (value) => { stdout += value; },
    stderr: (value) => { stderr += value; },
  } });
  return { code, stdout, stderr };
}

describe('public CLI presentation boundary', () => {
  it('publishes the three self update leaves and their request constraints', async () => {
    const prefix = ['self', 'update'];
    const help = async (...tail: string[]) => JSON.parse((await invoke([...prefix, ...tail, '--help', '--json'])).stdout).data;
    expect((await help()).commands.map((child: { name: string }) => child.name).sort()).toEqual(['apply', 'check', 'config']);
    for (const leaf of ['apply', 'check', 'config']) {
      const data = await help(leaf);
      expect(data.commands).toEqual([]);
      expect(data.description).toBeTruthy();
      expect(data.examples[0].slice(0, 4)).toEqual(['aw', ...prefix, leaf]);
    }
    expect((await help('apply')).options).toContainEqual(expect.objectContaining({ flags: '--dry-run', conflicts: ['--yes'] }));
    expect((await invoke([...prefix, 'config', '--auto-update', 'bad', '-j'])).code).toBe(2);
    expect((await invoke([...prefix, 'check', '--channel', 'bad', '-j'])).code).toBe(2);
  });

  it('covers the real public command tree in both directions', () => {
    const leaves = (command: ReturnType<typeof buildProgram>, prefix = ''): string[] =>
      command.commands.flatMap((child) => {
        const id = prefix ? prefix + '.' + child.name() : child.name();
        return child.commands.length ? leaves(child, id) : [id];
      });
    const actual = leaves(buildProgram());
    expect(NON_RESULT_BYPASS_COMMAND_IDS.filter((id) => id.startsWith('dev.eval.')).sort()).toEqual([
      'dev.eval.cases', 'dev.eval.compare', 'dev.eval.config', 'dev.eval.doctor', 'dev.eval.drivers',
      'dev.eval.pricing', 'dev.eval.reconcile', 'dev.eval.regrade', 'dev.eval.report', 'dev.eval.run', 'dev.eval.runs', 'dev.eval.status', 'dev.eval.version',
    ]);
    expect(actual.sort()).toEqual([...PUBLIC_RESULT_COMMAND_IDS.filter((id) => id !== 'help' && id !== 'version'),
      ...NON_RESULT_BYPASS_COMMAND_IDS].sort());
  });

  it('rejects --dry-run with --yes on every command that offers both', async () => {
    const visit = async (command: ReturnType<typeof buildProgram>, path: string[]) => {
      const flags = command.options.map((option) => option.long);
      if (flags.includes('--dry-run') && flags.includes('--yes')) {
        const args = command.registeredArguments.filter((arg) => arg.required).map(() => 'example');
        const result = await invoke([...path, ...args, '--dry-run', '--yes', '--json']);
        expect(result.code, path.join(' ')).toBe(2);
        expect(JSON.parse(result.stdout).diagnostics[0].code).toBe('invalidArguments');
      }
      for (const child of command.commands) await visit(child, [...path, child.name()]);
    };
    await visit(buildProgram(), []);
  });

  it('advertises profile option conflicts in machine-readable help', async () => {
    for (const [verb, flags, other] of [['update', '--no-apply', '--sync'], ['edit', '--dry-run', '--yes'], ['apply', '--dry-run', '--yes'],
      ['apply', '--no-apply', '--sync']] as const) {
      const help = JSON.parse((await invoke(['config', 'profile', verb, '--help', '--json'])).stdout);
      expect.soft(help.data.options).toContainEqual(expect.objectContaining({ flags, conflicts: expect.arrayContaining([other]) }));
    }
  });

  it('moves only non-JSON diagnostics into the document before Next', async () => {
    const human = await invoke(['plugin', 'install', '--bogus', '--verbose', '--no-progress']);
    expect(human.code).toBe(2);
    expect(human.stdout).toContain('[invalidArguments]');
    expect(human.stderr).toBe('');
    const machine = await invoke(['plugin', 'install', '--bogus', '--json']);
    expect(machine.code).toBe(2);
    const result = JSON.parse(machine.stdout);
    expect(result.schemaVersion).toBe(2);
    expect(result.diagnostics[0].code).toBe('invalidArguments');
    expect(machine.stderr).toContain('invalidArguments:');
    expect(machine.stdout.trim().split('\n')).toHaveLength(1);
  });

  it.each([
    { args: ['source', 'sync', 'absent'], diagnostic: 'catalogGenerationSourceMissing' },
    { args: ['plugin', 'config', 'set', 'absent/demo', 'example', '--value-json', 'true'], diagnostic: 'catalogSourceUnavailable' },
    { args: ['source', 'sync', '目录'], diagnostic: 'catalogGenerationSourceMissing',
      projected: 'The operation reported catalogGenerationSourceMissing.', raw: 'Catalog source "目录" is not configured.' },
  ])('does not replay result diagnostics as human verbose logs (%j)', async ({ args, diagnostic, projected, raw }) => {
    const message = projected ?? 'Catalog source "absent" is not configured.';
    const human = await invoke([...args, '--verbose', '--no-progress']);
    expect(human.code).toBe(3);
    expect(human.stdout).toContain(`[${diagnostic}]`);
    expect(human.stdout).toContain(message);
    expect(human.stderr).toBe('');

    const machine = await invoke([...args, '--json', '--verbose', '--no-progress']);
    expect(machine.code).toBe(3);
    expect(JSON.parse(machine.stdout)).toMatchObject({
      schemaVersion: 2, status: 'blocked',
      diagnostics: [expect.objectContaining({ code: diagnostic, message })],
    });
    // Preserve the legacy JSON verbose stderr contract, including its raw log.
    expect(machine.stderr).toBe(`${diagnostic}: ${message}\n${raw ?? message}\n`);
  });

  it('retains genuine verbose runtime messages when a result diagnostic is present', async () => {
    const { layout } = getCurrentSourceTestIsolation();
    const result = await invoke(['plugin', 'config', 'set', 'absent/demo', 'example', '--value-json', 'true',
      '--verbose', '--debug', '--log-file', path.join(layout.fixtureCwd, 'debug.log'), '--no-progress']);
    expect(result.code).toBe(3);
    expect(result.stdout).toContain('[catalogSourceUnavailable]');
    expect(result.stderr).toContain('Debug log:');
    expect(result.stderr).not.toContain('Catalog source "absent" is not configured.');
  });

  it('does not echo raw Commander errors in human verbose output', async () => {
    const args = ['plugin', '--bogus', '--verbose', '--no-progress'];
    const human = await invoke(args);
    expect(human.code).toBe(2);
    expect(human.stdout).toContain('Unknown option --bogus.');
    expect(human.stderr).toBe('');
    const machine = await invoke([...args, '--json']);
    expect(machine.code).toBe(2);
    expect(machine.stderr).toBe("invalidArguments: Unknown option --bogus.\nerror: unknown option '--bogus'\n");
  });

  it('isolates injected IO and honors explicit no-color over FORCE_COLOR', async () => {
    const env = { ...process.env, FORCE_COLOR: '1', NO_COLOR: '1' };
    const captured = await invoke(['--version'], { env });
    expect(captured.stdout).not.toContain('\x1b[');
    const tty = { stdout: { isTTY: true, columns: 80 }, promptOutputSink: { isTTY: true, columns: 80, write: () => {} }, env };
    expect((await invoke(['--version'], tty)).stdout).toContain('\x1b[1;32m');
    const disabled = await invoke(['--no-color', '--version'], tty);
    expect(disabled.code).toBe(0);
    expect(disabled.stdout).not.toContain('\x1b[');
    expect((await invoke(['--version'], { ...tty, env: { ...env, FORCE_COLOR: '0' } })).stdout).not.toContain('\x1b[');
    expect((await invoke(['--version'], { ...tty, env: { ...env, FORCE_COLOR: '', NO_COLOR: '1' } })).stdout).not.toContain('\x1b[');
    expect((await invoke(['--version', '--json'], tty)).stdout).not.toContain('\x1b[');
  });

  it('rejects unknown commands even when --version or -V is passed', async () => {
    for (const args of [
      ['bogus', '--version'],
      ['dev', 'bogus', '--version'],
      ['dev', 'bogus', '-V'],
      ['dev', 'eval', 'bogus', '--version'],
    ]) {
      const human = await invoke(args);
      expect(human.code, args.join(' ')).toBe(2);
      expect(human.stdout, args.join(' ')).toContain('Unknown command.');
      const machine = await invoke([...args, '--json']);
      expect(machine.code, `${args.join(' ')} --json`).toBe(2);
      expect(JSON.parse(machine.stdout)).toMatchObject({
        status: 'failed',
        diagnostics: [{ code: 'invalidArguments', message: 'Unknown command.' }],
      });
    }
  });

  it('accepts display options on public commands and advertises them only for non-passthrough commands', async () => {
    const bareHelp = await invoke(['--no-color', '--no-progress', '--help'], { interactive: false });
    expect(bareHelp.code).toBe(0);
    expect(bareHelp.stdout).toContain('Usage: aw');
    expect(bareHelp.stdout).not.toContain('\x1b[');
    expect(bareHelp.stderr).toBe('');
    const blocked = await invoke(['plugin', 'list', '--no-color', '--no-progress'], { interactive: false });
    expect(blocked.code).toBe(3);
    expect(blocked.stdout).toContain('! BLOCKED  plugin list');
    expect(blocked.stdout).toContain('[sourceActiveUnavailable]');
    expect(blocked.stdout).not.toContain('\x1b[');
    expect(blocked.stderr).toBe('');
    const flags = (output: string) => JSON.parse(output).data.options.map((option: { flags: string }) => option.flags);
    const help = await invoke(['--help', '--json']);
    expect(flags(help.stdout)).toContain('--no-color');
    expect(flags(help.stdout)).toContain('--no-progress');
    const passthroughHelp = await invoke(['command', 'run', '--help', '--json']);
    expect(flags(passthroughHelp.stdout)).not.toContain('--no-color');
    expect(flags(passthroughHelp.stdout)).not.toContain('--no-progress');
    const plain = await invoke(['command', 'run', '--help']);
    expect(plain.stdout).not.toContain('--no-color');
    expect(plain.stdout).not.toContain('--no-progress');
  });

  it('keeps the recognized group ID in argument errors (JSON compatibility)', async () => {
    const result = await invoke(['plugin', '--bogus', '--json']);
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout).command).toBe('plugin');
  });
});

it('keeps malformed profile progress requests machine-readable, even without an explicit JSON option', async () => {
  const result = await invoke(['config', 'profile', 'apply', 'demo', '--progress-jsonl', '--no-apply', '--apply-only', '--verbose']);
  expect(result.code).toBe(2);
  expect(result.stderr).toBe('');
  expect(JSON.parse(result.stdout)).toMatchObject({ command: 'config.profile.apply', status: 'failed' });
});
