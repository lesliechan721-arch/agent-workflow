import path from 'node:path';

import type { PublicResultCommandId } from './public-command-ids.js';
import type { NextAction } from './public-result.js';

export interface VerifiedConfirmationRetrySpec {
  readonly commandId: PublicResultCommandId;
  readonly argv: readonly string[];
  readonly requiresSameCwd?: boolean;
  readonly usesStdinValue?: boolean;
  readonly preserveExplicitJson?: boolean;
}

export interface ConfirmationRetryInvocation {
  readonly positionals: readonly string[];
  readonly options: Readonly<Record<string, unknown>>;
  readonly explicitJson: boolean;
}

export function buildConfirmationRetryAction(spec: VerifiedConfirmationRetrySpec): NextAction {
  const argv = spec.argv.filter((arg) => !['--yes', '-y', '--json', '-j'].includes(arg));
  if (spec.preserveExplicitJson) argv.push('--json');
  const location = spec.requiresSameCwd ? ' from the same directory' : '';
  const input = spec.usesStdinValue ? ' Provide the value again through stdin.' : '';
  return {
    kind: 'command', argv, requiresConfirmation: true,
    reason: `Review the listed effects, then repeat this command${location} with --yes to confirm.${input}`,
  };
}

// Git accepts opaque transports (including remote helpers) as well as URLs.
// Only disclose an unambiguous local path or a URL with a public authority
// and ordinary repository path. Query strings, fragments and userinfo are private.
function isPublicGitLocation(value: string): boolean {
  if (path.isAbsolute(value)) return !/[\p{Cc}]/u.test(value);
  if (!/^(?:(?:https|ssh):\/\/[a-z\d.[\]:-]+|file:\/\/)\/[a-z\d._~/%-]+$/iu.test(value)) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'file:' || Boolean(url.hostname)) && !url.username && !url.password;
  } catch {
    return false;
  }
}

type RetryOption = readonly [flag: string, value: unknown];

function appendOptions(argv: string[], options: readonly RetryOption[]): boolean {
  for (const [flag, value] of options) {
    if (value === true) argv.push(flag);
    for (const item of Array.isArray(value) ? value : [value]) {
      if (typeof item !== 'string') continue;
      if (/\p{Cc}/u.test(item)) return false;
      if (item.startsWith('-')) argv.push(`${flag}=${item}`);
      else argv.push(flag, item);
    }
  }
  return true;
}

/** Use after the domain reports a confirmation boundary, or after authoring preAction validation. */
export function verifiedConfirmationRetrySpec(
  commandId: PublicResultCommandId,
  { positionals, options: raw, explicitJson: preserveExplicitJson }: ConfirmationRetryInvocation,
): VerifiedConfirmationRetrySpec | undefined {
  if (positionals.some((arg) => !arg || arg.startsWith('-') || /\p{Cc}/u.test(arg))) return undefined;
  const argv = ['aw', ...commandId.split('.'), ...positionals];
  const withOptions = (
    options: readonly RetryOption[],
    modifiers: Pick<VerifiedConfirmationRetrySpec, 'requiresSameCwd' | 'usesStdinValue'> = {},
  ): VerifiedConfirmationRetrySpec | undefined =>
    appendOptions(argv, options) ? { commandId, argv, preserveExplicitJson, ...modifiers } : undefined;
  const context: RetryOption = ['--context', raw.context];
  const workspace: RetryOption = ['--workspace-root', raw.workspaceRoot];
  const output: RetryOption = ['--out', raw.out];
  const sameWorkspace = typeof raw.workspaceRoot !== 'string' || !path.isAbsolute(raw.workspaceRoot);
  const sameContext = raw.context !== 'user';
  switch (commandId) {
    case 'source.add':
    case 'source.update':
      if (typeof raw.git === 'string' && !isPublicGitLocation(raw.git)) return undefined;
      // Source review observes the references of the current project as well as User references.
      return withOptions([
        ['--git', raw.git], ['--path', raw.path], ['--ref', raw.ref], ['--default-ref', raw.defaultRef],
        ['--subdir', raw.subdir], ['--no-subdir', raw.subdir === false],
        ['--auto-check', commandId === 'source.update' && raw.autoCheck === true],
        ['--no-auto-check', raw.autoCheck === false],
        ['--primary', raw.primary],
      ], { requiresSameCwd: true });
    case 'source.remove':
      return withOptions([], { requiresSameCwd: true });
    case 'source.sync':
      return withOptions([['--replace-damaged', raw.replaceDamaged]], { requiresSameCwd: true });
    case 'cache.prune':
      return withOptions([]);
    case 'target.recover-config':
      return withOptions([['--scope', raw.scope], context, ['--expected-path', raw.expectedPath], ['--apply', raw.apply],
        ['--script-timeout', raw.scriptTimeout], ['--progress-jsonl', raw.progressJsonl]],
      { requiresSameCwd: raw.scope === 'project' || raw.context === 'project' });
    case 'target.set':
    case 'target.exclude':
    case 'target.include':
      return withOptions([['--none', raw.none], ['--force', raw.force], context, ['--target', raw.target], ['--apply', raw.apply]],
        { requiresSameCwd: sameContext });
    case 'config.profile.edit':
      return withOptions([context, ['--value-stdin', true], ['--no-apply', raw.apply === false], ['--progress-jsonl', raw.progressJsonl]],
        { requiresSameCwd: sameContext, usesStdinValue: true });
    case 'config.profile.update':
    case 'config.profile.prune':
    case 'config.profile.apply':
      return withOptions([context, ['--from', raw.from], ['--no-apply', raw.apply === false], ['--apply-only', raw.applyOnly], ['--sync', raw.sync], ['--progress-jsonl', raw.progressJsonl]],
        { requiresSameCwd: sameContext });
    case 'plugin.config.purge':
    case 'config.profile.delete':
      return withOptions([]);
    case 'command.package.sync':
    case 'command.package.remove':
      return withOptions([['--force', raw.force]], { requiresSameCwd: true });
    case 'plugin.config.set':
    case 'plugin.config.patch':
    case 'plugin.config.unset':
    case 'plugin.config.reset':
    case 'plugin.config.apply': {
      const options: RetryOption[] = [context, ['--platform', raw.platform], ['--target', raw.target], ['--apply', raw.apply],
        ['--script-timeout', raw.scriptTimeout]];
      if (commandId === 'plugin.config.patch') options.push(['--value-stdin', true]);
      if (commandId === 'plugin.config.set') {
        // The config handler admits value-json/preset only for nonsensitive fields.
        options.push(['--value-stdin', raw.valueStdin], ['--value-json', raw.valueJson], ['--preset', raw.preset]);
      }
      return withOptions(options, { requiresSameCwd: sameContext, usesStdinValue: commandId === 'plugin.config.patch' || raw.valueStdin === true });
    }
    case 'dev.source.sync':
      return withOptions([workspace, ['--force-build', raw.forceBuild]], { requiresSameCwd: true });
    case 'dev.catalog.init-ci':
      if (raw.force !== true) return undefined;
      return withOptions([workspace, ['--provider', raw.provider], ['--branch', raw.branch],
        ['--tag-pattern', raw.tagPattern], ['--force', raw.force]], { requiresSameCwd: sameWorkspace });
    case 'dev.source.activate':
    case 'dev.source.deactivate':
      return withOptions([workspace, ['--source-id', raw.sourceId], ['--primary', raw.primary],
        ['--force-build', raw.forceBuild], ['--replacement-primary', raw.replacementPrimary]], { requiresSameCwd: sameWorkspace });
    case 'dev.plugin.remove':
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(positionals[0] ?? '')) return undefined;
      return withOptions([workspace], { requiresSameCwd: sameWorkspace });
    case 'dev.plugin.build':
    case 'dev.catalog.build':
      return withOptions([workspace, output, ['--force', raw.force]], { requiresSameCwd: sameWorkspace
        || positionals.some((arg) => !path.isAbsolute(arg))
        || typeof raw.out === 'string' && !path.isAbsolute(raw.out) });
    case 'dev.catalog.publish.ci':
    case 'dev.catalog.publish.apply':
      if (raw.dryRun === true) return undefined;
      if (typeof raw.remote === 'string' && !/^[a-z\d][a-z\d._/-]*$/iu.test(raw.remote)) return undefined;
      if (typeof raw.branch === 'string' && !/^[a-z\d][a-z\d._/-]*$/iu.test(raw.branch)) return undefined;
      return withOptions([workspace, ['--remote', raw.remote], ['--branch', raw.branch],
        ['--expected-plan-digest', raw.expectedPlanDigest], ['--expected-tag', raw.expectedTag]], { requiresSameCwd: sameWorkspace });
    default:
      return undefined;
  }
}
