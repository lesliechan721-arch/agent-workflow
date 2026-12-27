import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import path from 'node:path';

import { deriveConfirmation } from '../lifecycle/confirmation.js';
import { executeRecovery, prepareRecovery } from '../lifecycle/operation.js';
import { intentReceipt } from '../lifecycle/operation-evidence.js';
import { deriveRecoveryFrontier, projectPublicNextAction } from '../lifecycle/recovery-advisor.js';
import type { OperationProgress } from '../output/progress-jsonl.js';
import { commandResult, type CommandResult, type Confirmation, type Diagnostic, type NextAction } from '../output/public-result.js';
import { hasHostConfigAlias, inspectHostConfigSlot, isRecoverableHostConfigSlot, resolveHostConfigSlot, sameHostConfigPath,
  type ResolvedHostConfigSlot } from '../platforms/host-config-slots.js';
import { isPermissionHost } from '../platforms/host-permission-policy.js';
import { readDemand } from '../recovery/demand.js';
import { recoveryInterruptionCode, RecoveryInterruptedError } from '../recovery/interruption.js';
import type { PlatformTarget, Scope } from '../types.js';
import type { TargetRecoverConfigData } from '../ui/ui-contract.js';
import { advanceAwHomeMutationEpoch, withAwHomeMutationLock, type AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import { assertRealFileParentWithinRoot, assertSafeFileMutationPath } from '../utils/safe-fs.js';
import { realpathNativeSync, resolveAbsoluteAwHome,
  resolveRequiredCanonicalRepoRoot } from '../utils/state-paths.js';
import { assertTestWritablePath } from '../utils/test-path-fence.js';
import { createLifecycleData, projectPlanReadiness, publicDiagnostic, receiptResult, type LifecycleData } from './public-lifecycle-result.js';
import type { RebuildCommandRuntime } from './rebuild-command.js';

interface Options {
  target: PlatformTarget;
  scope: Scope;
  context?: Scope;
  expectedPath?: string;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  cliVersion: string;
  scriptTimeoutMs?: number;
  apply?: boolean;
  dryRun?: boolean;
  yes?: boolean;
}

interface Runtime {
  now?: () => Date;
  hooks?: {
    beforeMoveToQuarantine?: () => void | Promise<void>;
    afterMoveBeforeVerify?: (stagingPath: string) => void | Promise<void>;
    forceCrossDevice?: boolean;
  };
  syncRuntime?: RebuildCommandRuntime;
  signal?: AbortSignal;
  progress?: OperationProgress;
  probeGrokScopeAuthorization?: Parameters<typeof inspectHostConfigSlot>[1]['probeGrokScopeAuthorization'];
}

type Slot = ResolvedHostConfigSlot;
type Result = CommandResult<TargetRecoverConfigData>;
const command = 'target.recover-config';

function hasCode(error: unknown, code: string): boolean {
  return !!error && typeof error === 'object' && 'code' in error && error.code === code;
}

function backupDirectory(env: NodeJS.ProcessEnv): string {
  const home = resolveAbsoluteAwHome(env);
  // Only normalize macOS system aliases. Canonicalizing the whole root would hide a substituted directory.
  const root = process.platform === 'darwin'
    ? home.replace(/^\/(var|tmp|etc)(?=\/|$)/u, alias => realpathNativeSync(alias)) : home;
  return path.join(root, 'quarantine', 'host-config');
}

async function checkDestination(directory: string): Promise<void> {
  await assertSafeFileMutationPath({ allowedRoot: path.parse(directory).root,
    filePath: path.join(directory, '.staging'), label: 'Host configuration backup' });
}

type SlotContext = Pick<Options, 'cwd' | 'env'>;

async function checkSource(slot: Slot, ctx: SlotContext): Promise<void> {
  const options = { ...slot, label: 'Host configuration' };
  await assertSafeFileMutationPath(options);
  await assertRealFileParentWithinRoot(options);
  if (!sameHostConfigPath(await fs.realpath(slot.allowedRoot), slot.allowedRoot) || await hasHostConfigAlias(slot, ctx)) {
    throw new Error('unsafePath');
  }
  const stat = await fs.lstat(slot.filePath);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafePath');
}

const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function verifyAndPublish(slot: Slot, staging: string, directory: string, now: Date) {
  const crossDevice = path.dirname(staging) !== directory;
  await assertSafeFileMutationPath({ filePath: staging, allowedRoot: crossDevice ? slot.allowedRoot : path.parse(directory).root,
    label: 'Moved host configuration' });
  const stat = await fs.lstat(staging);
  if (!stat.isFile() || stat.nlink !== 1) throw new Error('unsafePath');
  // Windows FlushFileBuffers requires write access.
  const mode = process.platform === 'win32' && !crossDevice ? constants.O_RDWR : constants.O_RDONLY;
  const file = await fs.open(staging, mode | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = await file.stat();
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) throw new Error('unsafePath');
    await file.chmod(0o600);
    if (!crossDevice) await file.sync();
    const bytes = await file.readFile();
    const actual = digest(bytes);
    const timestamp = now.toISOString().replace(/[-:]/gu, '').replace(/\.\d+Z$/u, 'Z');
    const stem = [slot.target, slot.scope, timestamp, actual.slice(0, 8)].join('-');
    await checkDestination(directory);
    let backupPath = path.join(directory, stem + path.extname(slot.filePath));
    for (;;) {
      try {
        // link publishes the moved inode atomically, without rename's replace-existing behaviour.
        if (!crossDevice) await fs.link(staging, backupPath);
        else {
          const copy = await fs.open(backupPath, 'wx', 0o600);
          try {
            await copy.writeFile(bytes);
            await copy.sync();
          } finally { await copy.close(); }
        }
        break;
      } catch (error) {
        if (!hasCode(error, 'EEXIST')) throw error;
        backupPath = path.join(directory, stem + '-' + randomUUID() + path.extname(slot.filePath));
      }
    }
    if (digest(await fs.readFile(backupPath)) !== actual
      || crossDevice && digest(await fs.readFile(staging)) !== actual) throw new Error('verificationFailed');
    const retained = await fs.lstat(staging);
    if (retained.dev !== opened.dev || retained.ino !== opened.ino) throw new Error('unsafePath');
    await fs.unlink(staging);
    return { backupPath, actual };
  } finally { await file.close().catch(() => undefined); }
}

type MoveOutcome =
  | { action: 'none'; diagnostic: Diagnostic; status: 'blocked' | 'failed' }
  | { action: 'moved-unverified'; retainedStagingPath: string }
  | { action: 'quarantined'; backupPath: string; stale: boolean };

async function quarantine(slot: Slot, directory: string, beforeDigest: string, runtime: Runtime, ctx: SlotContext): Promise<MoveOutcome> {
  let staging: string | undefined;
  const temporary = '.aw-host-config-' + randomUUID();
  const move = async (parent: string) => {
    const destination = path.join(parent, temporary);
    await checkDestination(directory);
    await checkSource(slot, ctx);
    runtime.signal?.throwIfAborted();
    // Reserve our random name exclusively. A failed rename may remove only this empty reservation.
    const reservation = await fs.open(destination, 'wx', 0o600);
    const identity = await reservation.stat().finally(() => reservation.close());
    try {
      if (runtime.hooks?.forceCrossDevice && parent === directory) throw Object.assign(new Error(), { code: 'EXDEV' });
      runtime.signal?.throwIfAborted();
      await fs.rename(slot.filePath, destination);
    } catch (error) {
      const current = await fs.lstat(destination).catch(() => undefined);
      if (current?.dev === identity.dev && current.ino === identity.ino && current.size === 0) {
        await fs.unlink(destination);
      }
      throw error;
    }
    staging = destination;
    return destination;
  };
  try {
    assertTestWritablePath(slot.filePath, 'Host configuration recovery');
    assertTestWritablePath(directory, 'Host configuration backup');
    await checkDestination(directory);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await checkDestination(directory);
    await fs.chmod(directory, 0o700);
    await runtime.hooks?.beforeMoveToQuarantine?.();
    let moved: string;
    try {
      moved = await move(directory);
    } catch (error) {
      if (!hasCode(error, 'EXDEV')) throw error;
      moved = await move(path.dirname(slot.filePath));
    }
    // From here through verification, cancellation must never discard or obscure the moved version.
    await runtime.hooks?.afterMoveBeforeVerify?.(moved);
    const { actual, backupPath } = await verifyAndPublish(slot, moved, directory, runtime.now?.() ?? new Date());
    return { action: 'quarantined', backupPath, stale: beforeDigest !== 'sha256:' + actual };
  } catch (error) {
    if (staging) return { action: 'moved-unverified', retainedStagingPath: staging };
    const interruption = recoveryInterruptionCode(error, runtime.signal);
    const failed = hasCode(error, 'EIO') || hasCode(error, 'ENOSPC');
    return { action: 'none', status: failed || interruption ? 'failed' : 'blocked',
      diagnostic: interruption ? publicDiagnostic(interruption) : { code: 'hostConfigQuarantineFailed', severity: 'error',
        message: 'The file was not moved. Check the file, backup directory, permissions and free space before retrying.' } };
  }
}

export function permitsHostConfigSync(target: Slot['target'], scope: Scope, confirmation: Confirmation): boolean {
  return !confirmation.required || isPermissionHost(target) && confirmation.effects.length > 0
    && confirmation.effects.every(effect => effect.subject?.target === target && effect.subject.scope === scope
      && effect.impact === 'selected-scope'
      && ['changeHostPermissions', 'retainInactiveCommandRestriction', 'invocationPolicyNotApplied'].includes(effect.code));
}

function nextStep(slot: Slot, plugins?: string[]): NextAction {
  const { target, scope } = slot;
  if (scope === 'project' && !plugins?.length) return { kind: 'command', argv: ['aw', 'plugin', 'status', '--context', scope],
    reason: 'Inspect this project and sync its declared plugins.', requiresConfirmation: false };
  return { kind: 'command', argv: ['aw', 'plugin', 'sync', ...plugins ?? [], '--context', scope, '--target', target],
    reason: 'Review the sync effects and rebuild the AW entries for this target.', requiresConfirmation: true };
}

async function safeAbsence(slot: Slot, ctx: SlotContext): Promise<boolean> {
  try {
    await fs.lstat(slot.filePath);
    return false;
  } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTDIR')) return false;
  }
  // lstat of a missing leaf alone cannot distinguish a redirected (even dangling) parent.
  let parent = path.dirname(slot.filePath);
  while (parent !== path.dirname(parent)) {
    try {
      const stat = await fs.lstat(parent);
      if (stat.isSymbolicLink()) return false;
      return sameHostConfigPath(parent, await fs.realpath(parent)) && !await hasHostConfigAlias(slot, ctx);
    } catch (error) {
      if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTDIR')) return false;
    }
    parent = path.dirname(parent);
  }
  return false;
}

async function applySync(slot: Slot, options: Options, runtime: Runtime, token: AwHomeMutationToken,
  review: Confirmation | null): Promise<CommandResult<LifecycleData>> {
  const { target, scope } = slot;
  const { signal } = runtime;
  // Pi re-resolves relative overrides at each native invocation. Pin the inspected User root across neutral workspaces.
  const env = target === 'pi' && scope === 'user' ? { ...options.env, PI_CODING_AGENT_DIR: slot.allowedRoot } : options.env;
  const location = { env, cwd: options.cwd, scope, context: scope, signal };
  const data = createLifecycleData({ plugins: [], scope: null, context: scope, targets: [target], targetOrigin: 'argument', mode: 'apply' },
    { state: 'unreadable', roots: null }, { scopes: scope === 'project' ? ['user', 'project'] : ['user'],
      currentProject: scope === 'project', otherProjects: 'unobserved' });
  let executing = false;
  try {
    signal?.throwIfAborted();
    const demand = await readDemand(location);
    data.requirements = intentReceipt(demand.intent);
    if (!demand.roots || demand.preferences.state === 'invalid' || demand.preferences.state === 'unreadable') {
      return commandResult('plugin.sync', data, { status: 'blocked', diagnostics: demand.errors.map(issue => publicDiagnostic(issue)) });
    }
    // Empty selectors mean all scopes to prepareRecovery. Never pass an empty project selection.
    const plugins = demand.roots.filter(root => root.kind !== 'command').map(root => root.pluginId);
    data.request.plugins = plugins;
    if (!plugins.length) return commandResult('plugin.sync', data);
    const { preferences } = demand;
    if (preferences.state === 'absent' || !preferences.value.targets.length) {
      const diagnostics: Diagnostic[] = [{ code: preferences.state === 'absent' ? 'targetsNotConfigured' : 'noTargetsEnabled',
        severity: 'error', message: 'No local targets are enabled. Use aw target set to choose targets before syncing.' }];
      return commandResult('plugin.sync', data, { status: 'blocked', diagnostics,
        nextActions: projectPublicNextAction(deriveRecoveryFrontier({ diagnostics })) });
    }
    if (!preferences.value.targets.includes(target)) return commandResult('plugin.sync', data);
    const plan = await prepareRecovery('sync', plugins, { ...location, targets: [target],
      cliVersion: options.cliVersion, scriptTimeoutMs: options.scriptTimeoutMs,
      exactTargets: plugins.map(pluginId => ({ pluginId, agent: target, scope })),
    }, { ...runtime.syncRuntime, ...location, awHomeMutationToken: token, prepareLockedExecution: true });
    try {
      const confirmation = deriveConfirmation({ kind: 'lifecycle', plans: [plan] });
      const approved = permitsHostConfigSync(target, scope, confirmation) && (!confirmation.required || review?.provided === true);
      data.confirmation = { ...confirmation, provided: approved && confirmation.required };
      signal?.throwIfAborted();
      const stale = !await safeAbsence(slot, location);
      if (!approved || stale || plan.blockExecution) {
        Object.assign(data, projectPlanReadiness(plan), { dryRun: true });
        const preview = receiptResult('plugin.sync', data, plan.receipt);
        preview.status = 'blocked';
        if (stale) preview.diagnostics.push(publicDiagnostic('operationReviewStale'));
        if (!approved) preview.diagnostics.push({ code: 'confirmationRequired', severity: 'error',
          message: 'Review and confirm the additional effects separately with aw plugin sync.' });
        preview.nextActions = [nextStep(slot, plugins)];
        return preview;
      }
      executing = true;
      return receiptResult('plugin.sync', data, await executeRecovery(plan, { yes: true }));
    } finally { await plan.context.dispose(); }
  } catch (error) {
    const code = recoveryInterruptionCode(error, signal);
    if (error instanceof RecoveryInterruptedError) {
      const interrupted = receiptResult('plugin.sync', data, error.receipt);
      if (!interrupted.diagnostics.some(entry => entry.code === error.code)) interrupted.diagnostics.push(publicDiagnostic(error.code));
      return interrupted;
    }
    if (executing) data.changes.outputs = 'unknown';
    return commandResult('plugin.sync', data, { status: executing ? 'partial' : 'failed',
      diagnostics: [code ? publicDiagnostic(code) : { code: 'hostConfigSyncFailed', severity: 'error',
        message: 'Sync could not finish. Check the current plugin status before retrying.' }] });
  }
}

function review(slot: Slot, options: Options): Confirmation {
  const { target, scope } = slot;
  const impact = scope === 'user' ? 'user-wide' : 'selected-scope';
  const subject = { target, scope };
  const message = [
    scope === 'user' ? 'Reset settings for this user across all projects on this machine.' : 'Reset settings in the current project.',
    'Move the entire file to $AW_HOME/quarantine/host-config. Only AW entries can be rebuilt automatically.',
    'Custom settings, manual permission rules and Pi defaultProjectTrust remain in the backup for manual restoration.',
  ].join(' ');
  const effects: Confirmation['effects'] = [{ code: 'recoverHostConfig', subject, impact, message }];
  if (options.apply && isPermissionHost(target)) effects.push({ code: 'changeHostPermissions', subject, impact,
    message: 'Sync may reapply declared AW command permissions for this target and scope.' });
  return { required: true, provided: options.yes === true, effects };
}

export async function recoverHostConfig(options: Options, runtime: Runtime = {}): Promise<Result> {
  const { target, scope, context = scope, expectedPath, env = process.env } = options;
  const { signal, progress } = runtime;
  if (!isRecoverableHostConfigSlot(target, scope) || scope === 'project' && context === 'user'
    || options.dryRun && options.yes) {
    return commandResult<TargetRecoverConfigData>(command, {}, { status: 'failed', diagnostics: [{
      code: 'invalidArguments', severity: 'error',
      message: 'Choose a supported native target and scope. Project scope requires project context. Use --dry-run or --yes.',
    }] });
  }
  let completed: Result | undefined;
  const attempt = async (token?: AwHomeMutationToken): Promise<Result> => {
    const cwd = context === 'project' ? await resolveRequiredCanonicalRepoRoot(options.cwd)
      : path.join(resolveAbsoluteAwHome(env), 'runtime', 'user');
    const ctx = { cwd, env };
    const slot = await resolveHostConfigSlot({ target, scope, ...ctx });
    const data: TargetRecoverConfigData = {
      schemaVersion: 1, operationId: progress?.operationId ?? randomUUID(), target: slot.target, scope,
      slotPath: slot.filePath, format: slot.format, slotStatus: 'unreadable', parseError: null,
      quarantineStatus: 'notStarted', action: 'none', backupPath: null, retainedStagingPath: null,
      dryRun: options.dryRun === true, applyRequested: options.apply === true, apply: null, confirmation: null,
    };
    const blocked = (code: string, message: string, reasonCode = code): Result => commandResult(command, data, {
      status: 'blocked', diagnostics: [{ code, severity: 'error', message, subject: { target, scope },
        detail: { path: slot.filePath, reasonCode, format: slot.format } }],
    });
    if (expectedPath !== undefined && !sameHostConfigPath(expectedPath, slot.filePath)) {
      return blocked('hostConfigPathMismatch', 'The resolved path differs from the reviewed file. Check the project and settings location.');
    }
    // Reject mismatches without even creating the lock directory. Resolve and assert again under the lease.
    if (options.yes && !token) return locked();
    const directory = backupDirectory(env);
    const { status, digest: before } = await inspectHostConfigSlot(slot, { cwd, env, signal,
      runner: runtime.syncRuntime?.nativeCliRunner, probeGrokScopeAuthorization: runtime.probeGrokScopeAuthorization });
    if (status.state === 'absent' && !await safeAbsence(slot, ctx)) {
      return blocked('nativeConfigurationUnreadable', 'Check for redirected folders, aliased settings or a newly created file.', 'unsafePath');
    }
    data.slotStatus = status.state;
    if (status.state === 'valid') return blocked('hostConfigNotCorrupted', 'The file is valid. Check plugin status before syncing.');
    if (status.state === 'unreadable') {
      const reason = status.reasonCode;
      if (reason === 'grokProjectAuthorizationDenied' || reason === 'grokProjectAuthorizationUnconfirmed') {
        return blocked(reason, 'Confirm project trust in Grok before retrying. The project settings were not read.');
      }
      return blocked('nativeConfigurationUnreadable', 'Check the file type, path, permissions and size limits. Repair it manually before retrying.', reason);
    }
    if (status.state === 'absent') {
      data.quarantineStatus = 'absent';
      data.action = 'absent';
      if (options.dryRun) return commandResult(command, data);
    } else {
      const { state: _state, recoveryContext: _context, ...parseError } = status;
      data.parseError = parseError;
      try { await checkDestination(directory); await checkSource(slot, ctx); }
      catch {
        return blocked('nativeConfigurationUnreadable', 'Use regular files and directories for the settings and backup paths.', 'unsafePath');
      }
      data.confirmation = review(slot, options);
      if (options.dryRun) return commandResult(command, data);
      if (!options.yes) return blocked('confirmationRequired', 'Review the backup and reset effects, then repeat with --yes.');
      if (!token || !before) throw new Error('Missing locked evidence');
      const write = { stage: 'config-write' as const, detailKey: 'host-config-quarantine', target };
      progress?.emit({ ...write, status: 'running' });
      const outcome = await quarantine(slot, directory, before, runtime, ctx);
      data.action = outcome.action;
      if (outcome.action !== 'quarantined') {
        data.quarantineStatus = 'failed';
        progress?.emit({ ...write, status: 'failed' });
        if (outcome.action === 'none') return commandResult(command, data, { status: outcome.status, diagnostics: [outcome.diagnostic] });
        data.retainedStagingPath = outcome.retainedStagingPath;
        return commandResult(command, data, { status: 'partial', diagnostics: [{
          code: 'hostConfigQuarantineFailed', severity: 'error', subject: { target, scope },
          detail: { reasonCode: 'backupUnverified', path: outcome.retainedStagingPath },
          message: 'The file was moved but backup verification failed. Secure the retained copy before continuing.',
        }] });
      }
      data.quarantineStatus = 'succeeded';
      data.backupPath = outcome.backupPath;
      advanceAwHomeMutationEpoch(token);
      progress?.emit({ ...write, status: 'done' });
      if (outcome.stale || !await safeAbsence(slot, ctx)) {
        return commandResult(command, data, { status: 'partial', diagnostics: [{ code: 'operationReviewStale', severity: 'error',
          message: 'The settings changed during recovery. Compare the backup with the current file before syncing.' }],
          nextActions: [{ kind: 'manual', message: 'Review the moved version at ' + outcome.backupPath }] });
      }
    }
    if (!options.apply) return commandResult(command, data, { nextActions: [nextStep(slot)] });
    if (!token) return locked();
    progress?.emit({ stage: 'deliver', target, status: 'running' });
    const apply = await applySync(slot, { ...options, cwd, env }, runtime, token, data.confirmation);
    data.apply = apply;
    progress?.emit({ stage: 'deliver', target, status: apply.status === 'success' ? 'done' : apply.status === 'blocked' ? 'blocked' : 'failed' });
    return commandResult(command, data, {
      status: data.backupPath && apply.status !== 'success' ? 'partial' : apply.status,
      diagnostics: [...apply.diagnostics],
      nextActions: apply.status === 'success' || apply.nextActions.length ? apply.nextActions : [nextStep(slot)],
    });
  };
  const locked = () => withAwHomeMutationLock({ env, signal, action: async token => {
    completed = await attempt(token);
    return completed;
  } });
  try {
    return await (options.yes && expectedPath === undefined ? locked() : attempt());
  } catch (error) {
    const interruption = recoveryInterruptionCode(error, signal);
    const projectMissing = hasCode(error, 'projectRootUnavailable')
      || error instanceof Error && error.message.startsWith('projectRootUnavailable:');
    const diagnostic: Diagnostic = interruption ? publicDiagnostic(interruption)
      : projectMissing ? publicDiagnostic('projectRootUnavailable') : { code: 'hostConfigRecoveryFailed', severity: 'error',
        message: 'Check the settings root and AW_HOME, then review the file before retrying.' };
    if (completed) return { ...completed, status: completed.data.backupPath ? 'partial' : 'failed',
      diagnostics: [...completed.diagnostics, diagnostic] };
    return commandResult<TargetRecoverConfigData>(command, {}, { status: interruption ? 'failed' : 'blocked', diagnostics: [diagnostic] });
  }
}
