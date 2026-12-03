import type { Command } from 'commander';
import type { CliExecutionContext } from './runtime.js';

export function registerManagedCommandCli(
  program: Command,
  context: (options?: { verbose?: boolean; debug?: boolean; logFile?: string }, commandName?: string) => CliExecutionContext,
  host: {
    cliEntry: string;
    cliVersion: string;
    runAction?: <T>(context: CliExecutionContext, action: () => Promise<T>) => Promise<T>;
  },
  setExitCode: (code: number) => void,
): void {
  const group = program.command('command').description('Install, inspect, and run managed commands');
  const packages = group.command('package').description('Manage plugin command packages');
  const launch = ['--runner <runner>', '--entry <file>', '--args-json <json>', '--env-json <json>', '--env-from-json <json>', '--cwd <mode>'];
  const entries: Array<{ parent: Command; name: string; args: string; flags: string[] }> = [
    { parent: group, name: 'install', args: '<directory>', flags: ['--name <name>', ...launch, '--yes'] },
    { parent: group, name: 'update', args: '<id>', flags: ['--from <directory>', '--name <name>', ...launch, '--yes'] },
    { parent: group, name: 'remove', args: '<id>', flags: ['--force', '--yes'] },
    { parent: group, name: 'list', args: '', flags: [] },
    { parent: group, name: 'show', args: '<selector>', flags: [] },
    { parent: packages, name: 'sync', args: '<source/plugin>', flags: ['--yes'] },
    { parent: packages, name: 'remove', args: '<selector>', flags: ['--force', '--yes'] },
  ];
  for (const entry of entries) {
    const cmd = entry.parent.command(entry.name);
    if (entry.args) cmd.arguments(entry.args);
    for (const flag of entry.flags) cmd.option(flag, `Set ${flag.split(' ')[0]!.slice(2)}`);
    cmd.option('-j, --json', 'Output JSON').action(async (...args: unknown[]) => {
      const current = args.at(-1) as Command;
      const tokens = [...(entry.parent === packages ? ['package'] : []), entry.name, ...current.args];
      for (const option of current.options) {
        if (['verbose', 'debug', 'logFile', 'color', 'progress'].includes(option.attributeName())) continue;
        const value = current.getOptionValue(option.attributeName());
        if (value === undefined || value === false) continue;
        tokens.push(option.long!);
        if (value !== true) tokens.push(String(value));
      }
      const commandName = entry.parent === packages ? `command.package.${entry.name}` : `command.${entry.name}`;
      const execution = context(current.opts(), commandName);
      const { runManagedCommandCli } = await import('./managed-commands.js');
      const run = () => runManagedCommandCli(tokens, execution, { ...host, onResult: execution.io.result });
      setExitCode(await (host.runAction ? host.runAction(execution, run) : run()));
    });
  }
  group.command('run').description('Run a managed command with byte and exit-code passthrough')
    .argument('<selector>', 'source/plugin, source/plugin/platform when runtime config is required, or a user command ID')
    .option('--no-fallback', 'Require a named plugin subcommand')
    .argument('[args...]', 'Target arguments after the required -- separator').allowUnknownOption(true)
    .action(async (_id: string, _args: string[], cmd: Command) => {
      const { runManagedCommandCli } = await import('./managed-commands.js');
      setExitCode(await runManagedCommandCli(['run', ...cmd.args], context(), host));
    });
}
