import type { Command } from 'commander';
import type { CliExecutionContext } from './runtime.js';

export function registerManagedCommandCli(
  program: Command,
  context: (options?: { verbose?: boolean; debug?: boolean; logFile?: string }, commandName?: string) => CliExecutionContext | Promise<CliExecutionContext>,
  host: {
    cliEntry: string;
    cliVersion: string;
    runAction?: <T>(context: CliExecutionContext, action: () => Promise<T>) => Promise<T>;
  },
  setExitCode: (code: number) => void,
): void {
  const group = program.command('command');
  const packages = group.command('package');
  const entries: Array<{ parent: Command; name: string; args: string; options: Array<[string, string]> }> = [
    { parent: group, name: 'list', args: '', options: [['--contract <id>', 'List ready packages with routes declaring this contract']] },
    { parent: group, name: 'show', args: '<selector>', options: [] },
    { parent: packages, name: 'sync', args: '<source/plugin>', options: [
      ['--progress-jsonl', 'Stream JSON progress on stderr and return a single JSON result'],
      ['--dry-run', 'Preview the listed package changes without publishing'],
      ['--yes', 'Confirm the listed package changes'],
    ] },
    { parent: packages, name: 'remove', args: '<selector>', options: [
      ['--force', 'Recover a damaged package with verified ownership'],
      ['--yes', 'Confirm package removal'],
    ] },
  ];
  for (const entry of entries) {
    const cmd = entry.parent.command(entry.name);
    if (entry.args) cmd.arguments(entry.args);
    for (const [flags, description] of entry.options) cmd.option(flags, description);
    cmd.action(async (...args: unknown[]) => {
      const current = args.at(-1) as Command;
      const tokens = [...(entry.parent === packages ? ['package'] : []), entry.name, ...current.args];
      for (const option of current.options) {
        if (['verbose', 'debug', 'logFile', 'color', 'progress', 'progressJsonl'].includes(option.attributeName())) continue;
        const value = current.getOptionValue(option.attributeName());
        if (value === undefined || value === false) continue;
        tokens.push(option.long!);
        if (value !== true) tokens.push(String(value));
      }
      const commandName = entry.parent === packages ? `command.package.${entry.name}` : `command.${entry.name}`;
      const execution = await context(current.opts(), commandName);
      const { runManagedCommandCli } = await import('./managed-commands.js');
      const run = () => runManagedCommandCli(tokens, execution, { ...host, onResult: execution.io.result });
      setExitCode(await (host.runAction ? host.runAction(execution, run) : run()));
    });
  }
  group.command('run')
    .argument('<selector>')
    .option('--no-fallback', 'Require a named plugin subcommand')
    .option('--contract <id>', 'Require the selected route to declare this contract')
    .option('--revision <uuid>', 'Require this active package revision')
    .argument('[args...]').allowUnknownOption(true)
    .action(async (_id: string, _args: string[], _options: Record<string, unknown>, cmd: Command) => {
      const { runManagedCommandCli } = await import('./managed-commands.js');
      // The parent retains the original tokens, including the literal -- separator.
      setExitCode(await runManagedCommandCli(cmd.parent!.args, await context(), host));
    });
}
