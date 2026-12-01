import { describe, expect, it } from 'vitest';
import { buildProgram, runCli, type CliRuntimeOptions } from '../../src/index.js';
import { NON_RESULT_BYPASS_COMMAND_IDS, PUBLIC_RESULT_COMMAND_IDS } from '../../src/output/public-command-ids.js';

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
  it('covers the real public command tree in both directions', () => {
    const leaves = (command: ReturnType<typeof buildProgram>, prefix = ''): string[] =>
      command.commands.flatMap((child) => {
        const id = prefix ? prefix + '.' + child.name() : child.name();
        return child.commands.length ? leaves(child, id) : [id];
      });
    const actual = leaves(buildProgram()).filter((id) => id !== 'internal.cursor-workspace-open');
    expect(actual.sort()).toEqual([...PUBLIC_RESULT_COMMAND_IDS.filter((id) => id !== 'help' && id !== 'version'),
      ...NON_RESULT_BYPASS_COMMAND_IDS].sort());
  });

  it('moves only non-JSON diagnostics into the document before Next', async () => {
    const human = await invoke(['plugin', 'install', '--bogus']);
    expect(human.code).toBe(2);
    expect(human.stdout).toContain('[invalidArguments]');
    expect(human.stderr).not.toContain('invalidArguments:');
    const machine = await invoke(['plugin', 'install', '--bogus', '--json']);
    expect(machine.code).toBe(2);
    const result = JSON.parse(machine.stdout);
    expect(result.schemaVersion).toBe(2);
    expect(result.diagnostics[0].code).toBe('invalidArguments');
    expect(machine.stderr).toContain('invalidArguments:');
    expect(machine.stdout.trim().split('\n')).toHaveLength(1);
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

  it('accepts display options at the bare entry and advertises them only for non-passthrough commands', async () => {
    const bare = await invoke(['--no-color', '--no-progress'], { interactive: false });
    expect(bare.code).toBe(3);
    expect(bare.stdout).toContain('! BLOCKED  tui');
    expect(bare.stdout).toContain('[interactiveTerminalRequired]');
    expect(bare.stderr).toBe('');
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
