import { expect, it } from 'vitest';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/manifest';

import { buildProgram, runCli } from '../../src/index.js';
import { EVAL_FORWARD_COMMANDS } from '../../src/output/public-command-ids.js';

function publicTree(command: ReturnType<typeof buildProgram>, argv: string[] = []): Array<{
  argv: string[];
  command: ReturnType<typeof buildProgram>;
}> {
  return [{ argv, command }, ...command.commands
    .filter((child) => child.name() !== 'internal')
    .flatMap((child) => publicTree(child, [...argv, child.name()]))];
}

async function invoke(argv: string[]) {
  let stdout = '';
  let stderr = '';
  const code = await runCli(argv, { io: {
    stdout: (text) => { stdout += text; },
    stderr: (text) => { stderr += text; },
  } });
  expect(code).toBe(0);
  expect(stderr).toBe('');
  return stdout;
}

type HelpOption = {
  flags: string;
  description: string;
  scope: string;
  required: boolean;
  repeatable: boolean;
  choices: string[] | null;
  conflicts: string[];
  defaultValue?: unknown;
};

const evalLeaves = Object.keys(EVAL_FORWARD_COMMANDS);

it('marks only forwarded Eval children in both group help formats', async () => {
  const { data } = JSON.parse(await invoke(['dev', 'eval', '--help', '--json']));
  const text = await invoke(['dev', 'eval', '--help']);
  expect(data.commands.filter((child: { passthroughExitCode?: boolean }) => child.passthroughExitCode === true)
    .map((child: { name: string }) => child.name).sort()).toEqual([...evalLeaves].sort());
  expect(data.commands).toContainEqual(expect.objectContaining({ command: 'dev.eval.materialize' }));
  expect(data.commands).toContainEqual(expect.objectContaining({ command: 'dev.eval.reconcile', passthroughExitCode: true }));
  expect(text.match(/\[passthrough\]/gu)).toHaveLength(evalLeaves.length);
  expect(text).not.toMatch(/materialize.*\[passthrough\]/u);
});

it.each(publicTree(buildProgram()).filter(({ argv }) =>
  !(argv[0] === 'dev' && argv[1] === 'eval' && evalLeaves.includes(argv[2]!))).map(({ argv, command }) => ({
  argv,
  id: argv.join('.') || 'aw',
  arguments: command.registeredArguments.map((argument) => argument.name()),
  children: command.commands.filter((child) => child.name() !== 'internal').map((child) => [...argv, child.name()].join('.')),
})))('publishes complete text and JSON help for $id', async ({ argv, id, arguments: argumentNames, children }) => {
  const text = await invoke([...argv, '-h']);
  const json = await invoke([...argv, '--help', '--json']);
  const receipt = JSON.parse(json);
  const { data } = receipt;
  expect(json.trim().split('\n')).toHaveLength(1);
  expect(receipt).toMatchObject({ schemaVersion: 2, command: 'help', status: 'success' });
  expect.soft(data.command).toBe(id);
  expect.soft(data.description.trim()).not.toBe('');
  expect.soft(text).toContain(data.description);
  expect.soft(data.usage).toMatch(new RegExp('^aw' + argv.map((part) => ' ' + part).join('') + '(?: |$)', 'u'));
  expect.soft(text.split('\n')[0]).toBe('Usage: ' + data.usage);
  expect.soft(text).not.toContain('help [command]');
  expect.soft(text).not.toMatch(/^\s+internal\b/mu);
  expect.soft(text).not.toContain('(default: false)');
  expect.soft(data.commands.map((entry: { command: string }) => entry.command)).toEqual(children);
  for (const child of data.commands) {
    expect.soft(child.description.trim()).not.toBe('');
    expect.soft(child.name).toBeTruthy();
    expect.soft(text).toContain(child.description);
  }
  expect.soft(data.arguments.map((argument: { name: string }) => argument.name)).toEqual(argumentNames);
  for (const argument of data.arguments) {
    expect.soft(argument.description.trim(), argument.name).not.toBe('');
    expect.soft(text).toContain(argument.description);
  }
  const flags = data.options.flatMap((entry: HelpOption) => entry.flags.match(/(?:^|, )(--?[\w-]+)/gu) ?? [])
    .map((flag: string) => flag.replace(/^, /u, ''));
  expect.soft(flags).toHaveLength(new Set(flags).size);
  if (argv.length) expect.soft(flags).not.toContain('-V');
  else expect.soft(flags).toContain('-V');
  for (const option of data.options as HelpOption[]) {
    expect.soft(['global', 'command']).toContain(option.scope);
    expect.soft(typeof option.required).toBe('boolean');
    expect.soft(typeof option.repeatable).toBe('boolean');
    expect.soft(option.choices === null || Array.isArray(option.choices)).toBe(true);
    expect.soft(Array.isArray(option.conflicts)).toBe(true);
    expect.soft(option.defaultValue).not.toBe(false);
  }
  expect.soft(Object.keys(data.resultSchema.exitCodes ?? {})).toEqual(['0', '1', '2', '3', '4']);
  expect.soft(Object.keys(data.resultSchema.signalExitCodes ?? {})).toEqual(['130', '143']);
  expect.soft(data.examples.length).toBeGreaterThan(0);
  for (const example of data.examples) {
    expect.soft(example.slice(0, argv.length + 1)).toEqual(['aw', ...argv]);
    expect.soft(example).not.toContain('--help');
    expect.soft(example).not.toContain('-h');
    expect.soft(text).toContain('  $ aw');
  }
});

it('publishes an automation summary at the root and folds group globals', async () => {
  const root = await invoke(['--help']);
  for (const term of ['Global Options:', 'Automation & Exit Codes:', '-j, --json', '--help --json', '--yes', '130', '143']) {
    expect.soft(root).toContain(term);
  }
  const source = await invoke(['source', '-h']);
  expect(source).toContain("Run 'aw --help' for global options & exit codes");
  expect(source).not.toContain('Output one JSON result');
});

it('preserves business flags, authoring requirements, and platform choices', async () => {
  const optionsFor = async (...argv: string[]): Promise<HelpOption[]> =>
    JSON.parse(await invoke([...argv, '--help', '--json'])).data.options;
  const create = await optionsFor('dev', 'plugin', 'create');
  expect.soft(create).toContainEqual(expect.objectContaining({ flags: '--version <semver>', scope: 'command', defaultValue: '0.1.0' }));
  expect.soft(create).toContainEqual(expect.objectContaining({ flags: '--description <text>', required: true }));
  expect.soft(create.some(({ flags }) => flags === '--with-pre-apply')).toBe(false);
  expect.soft(create.find(({ flags }) => flags === '--skill-description <text>')).toMatchObject({
    required: false, description: expect.stringContaining('Required'),
  });

  const surface = (await optionsFor('dev', 'plugin', 'capabilities')).find(({ flags }) => flags === '--surface <surface>');
  expect.soft(surface?.choices).toContain('scripts');
  expect.soft(surface?.choices).not.toContain('preApply');
  const capabilities = JSON.parse(await invoke(['dev', 'plugin', 'capabilities', '--surface', 'scripts', '-j']));
  expect.soft(capabilities).toMatchObject({ command: 'dev.plugin.capabilities', status: 'success' });

  for (const action of ['install', 'sync', 'remove']) {
    expect.soft(await optionsFor('plugin', action)).toContainEqual(expect.objectContaining({
      flags: '--target <target>', choices: [...PLATFORM_TARGETS], scope: 'command', repeatable: true,
    }));
  }
  const install = await invoke(['plugin', 'install', '--help']);
  for (const heading of ['Arguments:', 'Options:', 'Rules:', 'Effects:', 'Examples:']) expect.soft(install).toContain(heading);
  expect.soft(install).toContain('[required]');
  expect.soft(install).toContain('(repeatable)');
});

it.each(['inspect', 'prepare'])('describes the plugin-keyed Review config in %s help', async (action) => {
  const argv = ['dev', 'review', action, '--help'];
  const { data } = JSON.parse(await invoke([...argv, '--json']));
  const options = (data.options as HelpOption[]).filter(({ flags }) => flags === '--config <file>');
  expect(options).toHaveLength(1);
  const [{ description }] = options;
  const configShape = '{ "<plugin>": { "<key>": <value> } }';
  expect(description).toContain(configShape);
  expect(description).toContain('keyed by plugin name');

  const text = await invoke(argv);
  expect(text).toContain(description);
  expect(text.split(configShape)).toHaveLength(2);
});

it('distinguishes managed execution flags from help-only flags', async () => {
  const argv = ['command', 'run'];
  const text = await invoke([...argv, '--help']);
  const { data } = JSON.parse(await invoke([...argv, '--help', '--json']));
  const byScope = (scope: string) => (data.options as HelpOption[]).filter((option) => option.scope === scope).map(({ flags }) => flags);
  expect.soft(byScope('command')).toEqual(['--no-fallback', '--contract <id>', '--revision <uuid>']);
  expect.soft(byScope('global')).toEqual(['-h, --help', '-j, --json']);
  expect.soft(data.usage).toContain(' -- [args...]');
  expect.soft(data.resultSchema.passthroughExitCode).toBe(true);
  expect.soft(text).toContain('--help [--json]');
  expect.soft(text).toContain('original exit code');
  expect.soft(text).not.toMatch(/--no-color|--no-progress|--verbose|--debug|--log-file/u);
});

it.each([
  { argv: ['--json'], id: 'aw' },
  { argv: ['--json', '--'], id: 'aw' },
  { argv: ['-jh'], id: 'aw' },
  { argv: ['-vh', '--json'], id: 'aw' },
  { argv: ['command', 'run', '-jh'], id: 'command.run' },
  { argv: ['dev', 'plugin', 'create', '--version', '1.2.3', '--help', '--json'], id: 'dev.plugin.create' },
])('routes valid Help requests $argv', async ({ argv, id }) => {
  expect(JSON.parse(await invoke(argv))).toMatchObject({ command: 'help', status: 'success', data: { command: id } });
});

it.each([
  { argv: ['dev', 'source', 'deactivate'], pairs: [['--workspace-root', '--source-id']] },
  { argv: ['source', 'update'], pairs: [['--auto-check', '--no-auto-check'], ['--subdir', '--no-subdir']] },
])('declares symmetrical option conflicts for $argv', async ({ argv, pairs }) => {
  const options: HelpOption[] = JSON.parse(await invoke([...argv, '--help', '--json'])).data.options;
  for (const [left, right] of pairs) {
    expect.soft(options.find(({ flags }) => flags.split(' ')[0] === left)?.conflicts).toContain(right);
    expect.soft(options.find(({ flags }) => flags.split(' ')[0] === right)?.conflicts).toContain(left);
  }
});
