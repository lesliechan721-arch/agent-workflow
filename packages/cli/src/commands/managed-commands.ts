import { assertCommandPackageMaintenance, assertNoHostOutputs } from '../lifecycle/command-plugins.js';
import { installedPackage } from './lifecycle-command-package.js';
import { describeManagedCommandRouteReview, describeManagedCommandRuntimeConfigChanges, MANAGED_COMMAND_RECOVERY_HINT } from '../output/managed-command-review-text.js';
import { projectManagedCommandRecovery, type CommandResult, type Confirmation, type NextAction } from '../output/public-result.js';
import { reportPackageProgress, reportCliPhase } from '../output/model.js';

import { canonicalizeIdentityValue, getCommandPackageId } from '@lesliechan721/aw-plugin-core/manifest';

import type { PluginMeta } from '../types.js';
import type { CliExecutionContext } from './runtime.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import { withResolvedCatalogPlugin } from '../utils/multi-source-catalog.js';
import { sanitizeCatalogSourceError } from '../utils/catalog-public-error.js';
import { describeNativeToolClosure, type NativeToolChange } from '../utils/native-tool-review.js';
import { managedCommandProducerIdentity, prepareManagedCommandPackage, publishPreparedManagedCommandPackage } from '../utils/managed-command-materialization.js';
import {
  inspectManagedCommandRouteChanges, reviewInstalledInvocationPlatforms, reviewInvocationPlatforms,
  type ManagedCommandRouteReview,
} from '../utils/managed-command-cli-review.js';
import { runManagedCommand } from '../utils/managed-command-runtime.js';
import {
  ManagedCommandError,
  captureManagedCommandPackageEvidence,
  inspectManagedCommand,
  isManagedCommandPackageId,
  listManagedCommandPackages,
  managedCommandDiagnostic,
  parsePluginCommandSelector,
  readManagedCommandPackageView,
  removeManagedCommandPackage,
  resolveManagedCommandPackageId,
  type ManagedCommandDiagnostic,
  type ManagedCommandPackageView,
} from '../utils/managed-command-store.js';

export interface CommandManagementResult {
  schemaVersion: 1;
  command: 'command.list' | 'command.show' | 'command.package.sync' | 'command.package.remove';
  ok: boolean;
  overallState: 'completed' | 'partial' | 'failed';
  commands: ManagedCommandPackageView[];
  packages: ManagedCommandPackageView[];
  orphanedPackages: ManagedCommandPackageView[];
  changes: Array<{ kind: 'package'; id: string; action: 'created' | 'updated' | 'removed' | 'retained' }>;
  errors: ManagedCommandDiagnostic[];
  recoveryActions: string[];
  nextActions?: NextAction[];
  nativeToolChanges?: NativeToolChange[];
  packageReview?: ManagedCommandRouteReview & {
    runtimeConfigChanges?: Awaited<ReturnType<typeof prepareManagedCommandPackage>>['runtimeConfigChanges'];
  };
  dryRun?: boolean;
  confirmation?: Confirmation | null;
}

const HELP = `Usage:
  aw command list [--contract <id>] [--json]
  aw command show <source/plugin> [--json]
  aw command run <source/plugin[/platform]> [--no-fallback] [--contract <id>] [--revision <uuid>] -- [args...]
  aw command package sync <source/plugin> [--dry-run] [--yes] [--progress-jsonl] [--json]
  aw command package remove <source/plugin | pkg-id> [--force] [--yes] [--json]
`;

function invalid(message: string): never { throw new ManagedCommandError('invalidArguments', message, true); }
function parseOptions(args: string[], allowed: string[]): { positionals: string[]; options: Record<string, string | true> } {
  const options: Record<string, string | true> = {};
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!token.startsWith('-')) { positionals.push(token); continue; }
    const equals = token.indexOf('=');
    const name = equals < 0 ? token : token.slice(0, equals);
    if (!allowed.includes(name) || Object.hasOwn(options, name)) invalid(`Unknown or repeated option: ${name}.`);
    if (['--dry-run', '--yes', '--json', '--force', '--no-fallback'].includes(name)) {
      if (equals >= 0) invalid(`${name} does not take a value.`);
      options[name] = true;
    } else {
      const value = equals < 0 ? args[++index] : token.slice(equals + 1);
      if (value === undefined || (equals < 0 && value.startsWith('--'))) invalid(`${name} requires a value.`);
      options[name] = value;
    }
  }
  return { positionals, options };
}
function result(command: CommandManagementResult['command']): CommandManagementResult {
  return { schemaVersion: 1, command, ok: true, overallState: 'completed', commands: [], packages: [], orphanedPackages: [], changes: [], errors: [], recoveryActions: [] };
}
function finish(receipt: CommandManagementResult): CommandManagementResult {
  const views = [...receipt.commands, ...receipt.packages, ...receipt.orphanedPackages];
  receipt.errors.push(...views.flatMap((view) => view.errors));
  receipt.recoveryActions = [...new Set([...receipt.recoveryActions, ...views.flatMap((view) => view.recoveryActions)])];
  if (receipt.errors.length > 0 && receipt.overallState === 'completed') receipt.overallState = views.length || receipt.changes.length ? 'partial' : 'failed';
  receipt.ok = receipt.overallState === 'completed';
  return receipt;
}
function render(receipt: CommandManagementResult): string {
  const lines = [`${receipt.command}: ${receipt.overallState}`];
  for (const command of receipt.commands) {
    lines.push(`${command.selector}\t${command.availability}`);
    if (receipt.command === 'command.show') lines.push(JSON.stringify(command, null, 2));
  }
  for (const change of receipt.nativeToolChanges ?? []) for (const phase of ['before', 'after'] as const) if (change[phase]) lines.push(...describeNativeToolClosure(change[phase]!).map((description) => `原生工具 ${change.producer.sourceId}/${change.producer.pluginName} ${phase}: ${description}`));
  for (const pkg of receipt.packages) lines.push(`${pkg.selector}\t${pkg.packageId}\t${pkg.availability}\t${pkg.subcommands.join(', ')}${pkg.hasFallback ? ' (+ fallback)' : ''}`);
  for (const pkg of receipt.orphanedPackages) lines.push(`Orphaned package\t${pkg.packageId}\t${pkg.selector}`);
  if (receipt.packageReview) lines.push(...describeManagedCommandRouteReview(receipt.packageReview),
    ...describeManagedCommandRuntimeConfigChanges(receipt.packageReview.runtimeConfigChanges ?? []));
  for (const change of receipt.changes) lines.push(`${change.action}\t${change.id}`);
  for (const error of receipt.errors) lines.push(`${error.code}: ${error.message}`);
  for (const action of receipt.recoveryActions) lines.push(`Recovery: ${action}`);
  return `${lines.join('\n')}\n`;
}

async function confirm(context: CliExecutionContext, options: Record<string, string | true>, message: string): Promise<void> {
  if (options['--yes']) return;
  if (!context.interactive || !context.prompt.confirm) throw new ManagedCommandError('confirmationRequired', 'This operation requires --yes.');
  const response = await context.prompt.confirm({ message, defaultValue: false });
  if (response.cancelled || response.value !== true) invalid('The managed command write was not confirmed.');
}

function nativeToolChange(receipt: CommandManagementResult, change: NativeToolChange): string[] {
  if (canonicalizeIdentityValue(change.before) === canonicalizeIdentityValue(change.after)) return [];
  receipt.nativeToolChanges = [change];
  return (['before', 'after'] as const).flatMap((phase) => {
    const closure = change[phase];
    return closure ? describeNativeToolClosure(closure).map((line) => `Native tool ${phase}: ${line}`) : [];
  });
}

function setConfirmation(receipt: CommandManagementResult, options: Record<string, string | true>, selector: string, message: string): void {
  receipt.confirmation = {
    required: true,
    provided: options['--yes'] === true,
    effects: [{
      code: receipt.command.endsWith('.remove') ? 'removeOwnedOutput' : 'replaceSharedOutput',
      message,
      impact: 'shared',
      ...(!isManagedCommandPackageId(selector) ? { subject: { pluginId: selector } } : {}),
    }],
  };
}

async function syncPackage(options: {
  selector: string;
  cliVersion: string;
  context: CliExecutionContext;
  flags: Record<string, string | true>;
  receipt: CommandManagementResult;
}): Promise<void> {
  const { selector, cliVersion, context, flags, receipt } = options;
  const command = { cwd: context.cwd, env: context.env, cliVersion, signal: context.signal };
  const guard = async (plugin: PluginMeta) => {
    if (plugin.manifest.kind !== 'command') return;
    await assertNoHostOutputs([selector], command);
    const view = await installedPackage(getCommandPackageId(managedCommandProducerIdentity({ plugin })), context.env);
    await assertCommandPackageMaintenance({ action: 'sync', plugin, package: view, command });
  };
  const lookup = { selector, cliVersion, env: context.env, signal: context.signal };
  await withResolvedCatalogPlugin({ ...lookup, consume: async ({ plugin }) => {
    if (!plugin.manifest.command) {
      const actions = [
        { kind: 'command', argv: ['aw', 'command', 'package', 'remove', selector], requiresConfirmation: true,
          reason: 'Review removal of the retained package. Removal affects all projects using it.' },
        { kind: 'command', argv: ['aw', 'plugin', 'sync', selector], requiresConfirmation: true,
          reason: 'If this plugin is declared, synchronize its outputs with the current Active Catalog.' },
      ] satisfies NextAction[];
      receipt.nextActions = actions;
      receipt.recoveryActions.push(...actions.map((action) => action.argv.join(' ')));
      throw new ManagedCommandError('commandPackageDeclarationMissing', 'The Active Catalog plugin has no command declaration. Remove its package explicitly or synchronize the plugin.');
    }
    await guard(plugin);
    const prepare = { cwd: context.cwd, env: context.env, signal: context.signal };
    const candidate = await prepareManagedCommandPackage({ ...prepare, plugin, operation: { kind: 'explicit-sync' } });
    try {
      const reviewInput = { ...prepare, selector, inspectInactiveRestrictions: true, before: candidate.previous?.record.routes, beforePlatforms: reviewInvocationPlatforms(candidate.previous?.record), after: candidate.record.routes, afterPlatforms: reviewInvocationPlatforms(candidate.record) };
      const routeReview = await inspectManagedCommandRouteChanges(reviewInput);
      const packageReview = { ...routeReview, runtimeConfigChanges: candidate.runtimeConfigChanges };
      receipt.packageReview = packageReview;
      const native = nativeToolChange(receipt, {
        producer: candidate.record.producer,
        before: candidate.previous?.record.nativeTools ?? null,
        after: candidate.record.nativeTools ?? null,
      });
      const message = `Synchronize the shared command package for ${selector}?`;
      setConfirmation(receipt, flags, selector, message);
      if (flags['--dry-run']) {
        receipt.dryRun = true;
        return;
      }
      await confirm(context, flags, [message, ...describeManagedCommandRouteReview(packageReview),
        ...describeManagedCommandRuntimeConfigChanges(packageReview.runtimeConfigChanges), ...native].join('\n'));

      await withAwHomeMutationLock({ env: context.env, signal: context.signal,
        onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status), action: async () => {
        let found = false;
        try {
          await withResolvedCatalogPlugin({ ...lookup, consume: async ({ plugin: currentPlugin }) => {
            found = true;
            await guard(currentPlugin);
            if (!currentPlugin.manifest.command) {
              throw new ManagedCommandError('operationReviewStale', 'The Active Catalog plugin changed. Review the package again.');
            }
            if (canonicalizeIdentityValue(await inspectManagedCommandRouteChanges(reviewInput)) !== canonicalizeIdentityValue(routeReview)) {
              throw new ManagedCommandError('operationReviewStale', 'The visible permission impact changed. Review the package again.');
            }
            reportPackageProgress(context.reporter, selector, 'pending');
            reportPackageProgress(context.reporter, selector, 'start');
            try {
              const synced = await publishPreparedManagedCommandPackage({ ...prepare, plugin: currentPlugin, candidate });
              const { id } = synced;
              receipt.errors.push(...synced.errors);
              receipt.recoveryActions.push(...synced.recoveryActions);
              receipt.changes.push({ kind: 'package', id, action: candidate.expectedPackage ? 'updated' : 'created' });
              const view = await readManagedCommandPackageView(id, context.env);
              receipt.packages.push(view);
              const problem = synced.errors[0] ?? view.errors[0];
              reportPackageProgress(context.reporter, selector, problem ? 'failure' : 'success', problem?.code);
            } catch (error) {
              reportPackageProgress(context.reporter, selector, 'failure', 'commandPackageApplyFailed');
              throw error;
            }
          } });
        } catch (error) {
          if (found || context.signal?.aborted) throw error;
          throw new ManagedCommandError('operationReviewStale', 'The Active Catalog plugin changed. Review the package again.');
        }
      } });
    } finally {
      await candidate.cleanup();
    }
  } });
}

async function removePackage(options: {
  selector: string;
  cliVersion: string;
  context: CliExecutionContext;
  flags: Record<string, string | true>;
  receipt: CommandManagementResult;
}): Promise<void> {
  const { selector, context, flags, receipt } = options;
  const exact = isManagedCommandPackageId(selector);
  const id = exact ? selector : await resolveManagedCommandPackageId(selector, context.env);
  const view = await readManagedCommandPackageView(id, context.env);
  const force = flags['--force'] === true;
  const guard = () => assertCommandPackageMaintenance({ action: 'remove', package: view, force,
    command: { cwd: context.cwd, env: context.env, cliVersion: options.cliVersion, signal: context.signal } });
  await guard();
  const expectedPackage = await captureManagedCommandPackageEvidence(view, context.env, { force });
  const currentNamedId = () => resolveManagedCommandPackageId(view.selector, context.env).catch(() => undefined);
  const readRouteImpact = async (namedId: string | undefined) => inspectManagedCommandRouteChanges({
    selector: view.selector,
    before: namedId === id ? view.routes ?? undefined : undefined,
    beforePlatforms: await reviewInstalledInvocationPlatforms(view),
    cwd: context.cwd,
    env: context.env,
  });
  const packageReview = await readRouteImpact(exact ? await currentNamedId() : id);
  receipt.packageReview = packageReview;
  const native = nativeToolChange(receipt, { producer: view.owner.producer, before: view.nativeTools ?? null, after: null });
  const message = `Remove shared command package ${id} for ${view.selector}? Calls to this package will become unavailable.`;
  setConfirmation(receipt, flags, selector, message);
  await confirm(context, flags, [message, ...describeManagedCommandRouteReview(packageReview), ...native].join('\n'));

  await withAwHomeMutationLock({ env: context.env, signal: context.signal,
        onContention: (status) => reportCliPhase(context.reporter, 'wait-lock', status), action: async () => {
    await guard();
    const namedId = await currentNamedId();
    if (!exact && namedId !== id) {
      throw new ManagedCommandError('operationReviewStale', 'The Catalog source binding changed. Review the package again.');
    }
    if (canonicalizeIdentityValue(await readRouteImpact(namedId)) !== canonicalizeIdentityValue(packageReview)) {
      throw new ManagedCommandError('operationReviewStale', 'The visible permission impact changed. Review the package again.');
    }
    await removeManagedCommandPackage(id, context.env, { force, expectedPackage });
    receipt.changes.push({ kind: 'package', id, action: 'removed' });
  } });
}

function parseRunArguments(args: string[]): Pick<Parameters<typeof runManagedCommand>[0], 'id' | 'args' | 'noFallback' | 'contract' | 'revision'> {
  const [selector] = args;
  const delimiter = args.indexOf('--');
  if (!selector || selector.startsWith('-') || delimiter < 1) {
    invalid('Usage: aw command run <source/plugin[/platform]> [--no-fallback] [--contract <id>] [--revision <uuid>] -- [args...]');
  }
  const { options, positionals } = parseOptions(args.slice(1, delimiter), ['--no-fallback', '--contract', '--revision']);
  if (positionals.length) invalid('Target arguments must follow the -- separator.');
  return {
    id: selector, args: args.slice(delimiter + 1), noFallback: options['--no-fallback'] === true,
    contract: typeof options['--contract'] === 'string' ? options['--contract'] : undefined,
    revision: typeof options['--revision'] === 'string' ? options['--revision'] : undefined,
  };
}

export async function runManagedCommandCli(args: string[], context: CliExecutionContext, host: { cliEntry: string; cliVersion: string; onResult?: (receipt: CommandManagementResult | CommandResult) => void }): Promise<number> {
  if (args[0] === 'run') {
    try {
      return await runManagedCommand({ ...parseRunArguments(args.slice(1)), cwd: context.cwd, env: context.env, cliEntry: host.cliEntry });
    } catch (error) {
      const diagnostic = managedCommandDiagnostic(error);
      context.io.stderr(`aw: ${diagnostic.code}: ${diagnostic.message}\n`);
      return error instanceof ManagedCommandError && error.argumentError ? 2 : 1;
    }
  }
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    context.io.stdout(HELP);
    return 0;
  }
  const action = args[0] === 'package' ? `package.${args[1] ?? ''}` : args[0] ?? '';
  const known = ['list', 'show', 'package.sync', 'package.remove'];
  const command = (known.includes(action) ? `command.${action}` : 'command.list') as CommandManagementResult['command'];
  const receipt = result(command);
  let exitCode = 0;
  try {
    if (!known.includes(action)) invalid('A list, show, run, or package command is required.');
    const allowed = action === 'package.remove' ? ['--force', '--yes', '--json']
      : action === 'package.sync' ? ['--dry-run', '--yes', '--json']
        : action === 'list' ? ['--contract', '--json'] : ['--json'];
    const { positionals, options } = parseOptions(args.slice(action.startsWith('package.') ? 2 : 1), allowed);
    if (options['--dry-run'] && options['--yes']) invalid('Use either --dry-run or --yes.');
    const [selector] = positionals;
    if (action === 'list') {
      if (positionals.length) invalid('list does not accept positional arguments.');
      Object.assign(receipt, await listManagedCommandPackages(context.env, { contract: typeof options['--contract'] === 'string' ? options['--contract'] : undefined }));
    } else {
      if (!selector || positionals.length !== 1) invalid(`${action} requires exactly one positional argument.`);
      if (action === 'show') {
        receipt.commands = [await inspectManagedCommand(selector, context.env)];
      } else if (action === 'package.sync') {
        parsePluginCommandSelector(selector);
        await syncPackage({ selector, cliVersion: host.cliVersion, context, flags: options, receipt });
      } else if (action === 'package.remove') {
        if (!isManagedCommandPackageId(selector)) parsePluginCommandSelector(selector);
        await removePackage({ cliVersion: host.cliVersion, selector, context, flags: options, receipt });
      }
    }
  } catch (error) {
    const safeError = error instanceof ManagedCommandError ? error : sanitizeCatalogSourceError(error, context.env, [context.cwd]);
    receipt.errors.push(error instanceof ManagedCommandError ? managedCommandDiagnostic(error) : { code: safeError.code, message: safeError.message });
    if (!(error instanceof ManagedCommandError && error.argumentError) && receipt.recoveryActions.length === 0) {
      receipt.recoveryActions.push(MANAGED_COMMAND_RECOVERY_HINT);
    }
    receipt.overallState = receipt.changes.length ? 'partial' : 'failed';
    exitCode = error instanceof ManagedCommandError && error.argumentError ? 2 : 1;
  }
  finish(receipt);
  if (host.onResult) host.onResult(receipt.nextActions ? await projectManagedCommandRecovery(receipt, receipt.nextActions, exitCode) : receipt);
  else context.io.stdout(args.includes('--json') ? `${JSON.stringify(receipt)}\n` : render(receipt));
  return exitCode || (receipt.ok ? 0 : 1);
}
