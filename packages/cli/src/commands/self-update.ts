import { spawn } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { OperationProgress } from '../output/progress-jsonl.js';
import { commandResult, type CommandResult, type NextAction } from '../output/public-result.js';
import { buildConfirmationRetryAction } from '../output/confirmation-retry.js';
import type { CliInstallMethod, CliUpdateApplyData, CliUpdateChannel, CliUpdateCheckData } from '../ui/ui-contract.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import { detectCliInstall, installVersion, isCliWorkspace, readInstalledVersion, type runPackageManager } from '../utils/cli-update-install.js';
import { queryRegistry, selectTarget } from '../utils/cli-update-registry.js';
import { readUpdateCache, readUpdateConfig, writeUpdateCache, writeUpdateConfig } from '../utils/cli-update-store.js';
import type { CliExecutionContextInput } from './runtime.js';

export type { CliInstallMethod, CliUpdateApplyData, CliUpdateChannel, CliUpdateCheckData, UiCliUpgradeState } from '../ui/ui-contract.js';

interface Runtime extends CliExecutionContextInput {
  env: NodeJS.ProcessEnv;
  packageRoot: string;
  currentVersion: string;
  progress?: OperationProgress;
  explicitJson?: boolean;
  installDetector?: typeof detectCliInstall;
  runPackageManager?: typeof runPackageManager;
  now?: () => number;
  fetchDistTags?: NonNullable<Parameters<typeof queryRegistry>[1]>['fetchDistTags'];
}

const messages = {
  cliUpdateConfigInvalid: 'Check cli-update-config.json and its permissions or use a compatible AW version.',
  cliUpdateRegistryInvalid: 'Check your registry and proxy settings and the published version tags.',
  cliUpdateRegistryUnavailable: 'Unable to check for updates. Check your connection and registry settings, then retry.',
  cliUpdateRegistryTimeout: 'Update check timed out. Check your connection and retry.',
  devWorkspaceNotUpgradable: 'Pull the latest source and run pnpm build in the workspace.',
  cliUpdateEphemeral: 'This temporary installation cannot be replaced. Install AW globally to keep it.',
  cliUpdateUnknownInstaller: 'Verify how AW was installed before updating it manually.',
  cliUpdatePackageManagerMissing: 'Restore the original package manager on PATH and retry.',
  cliUpdateNotWritable: 'Check write access to the global installation and retry.',
  cliUpdatePrefixMismatch: 'The active global directory does not match this installation. Check the package manager prefix.',
  cliUpdateTargetChanged: 'The update target changed. Review the new version and retry.',
  cliUpdateInstallFailed: 'The package manager could not start. Check its permissions and retry.',
  cliUpdateUnverified: 'The installation could not be verified. Check aw --version and reinstall manually if needed.',
  autoUpdateDisabled: 'Automatic updates are disabled. Run a manual update or enable them in preferences.',
  confirmationRequired: 'Review the update and repeat with --yes to confirm.',
};
type Failure = keyof typeof messages;

function failure(command: 'self.update.check' | 'self.update.apply' | 'self.update.config', data: object,
  code: Failure, status: 'failed' | 'blocked' | 'partial' = 'failed', nextActions: NextAction[] = []) {
  return commandResult(command, data, { status, diagnostics: [{ severity: 'error', code, message: messages[code] }], nextActions });
}

export async function updatePreferences(env: NodeJS.ProcessEnv, setting?: 'on' | 'off') {
  try {
    const config = setting === undefined
      ? await readUpdateConfig(env)
      : await withAwHomeMutationLock({ env, action: token => writeUpdateConfig(env, token, setting === 'on') });
    return commandResult('self.update.config', { ...config, confirmation: { required: false, provided: false, effects: [] } });
  } catch { return failure('self.update.config', { confirmation: null }, 'cliUpdateConfigInvalid'); }
}

function retry(channel: CliUpdateChannel): NextAction[] {
  return [{ kind: 'command', argv: ['aw', 'self', 'update', 'check', '--channel', channel],
    reason: 'Check the registry again.', requiresConfirmation: false }];
}

export async function checkUpdate(runtime: Runtime, { channel = 'auto', cached = false }: { channel?: CliUpdateChannel; cached?: boolean }) {
  const { env, currentVersion, packageRoot, now, installDetector = detectCliInstall } = runtime;
  const config = await readUpdateConfig(env).catch(() => null);
  const cache = config && cached ? await readUpdateCache(env, currentVersion, channel, now) : null;
  const remote = config && !cached ? await queryRegistry(env, runtime) : null;
  const availableTags = cache?.tags ?? (remote && 'tags' in remote ? remote.tags : {});
  const selection = selectTarget(currentVersion, channel, availableTags);
  const checkedAt = cache?.checkedAt ?? (remote && 'tags' in remote
    ? await writeUpdateCache(env, currentVersion, channel, remote.tags, now) : null);
  const facts = {
    schemaVersion: 1, currentVersion, requestedChannel: channel, availableTags, ...selection,
    installMethod: await installDetector(packageRoot, selection.latestVersion ?? selection.effectiveChannel, env),
    checkedAt, fromCache: Boolean(cache),
    ...(config && cached && !cache ? { cacheMiss: true } : {}),
  } satisfies Omit<CliUpdateCheckData, 'preferences'>;
  if (!config) return failure('self.update.check', facts, 'cliUpdateConfigInvalid');
  const data: CliUpdateCheckData = { ...facts, preferences: { autoUpdate: config.autoUpdate } };
  return remote && 'error' in remote
    ? failure('self.update.check', data, remote.error, 'failed', retry(channel))
    : commandResult('self.update.check', data);
}

function unavailable(method: Extract<CliInstallMethod, { upgradable: false }>, data: CliUpdateApplyData) {
  const reasons = {
    workspaceCheckout: 'devWorkspaceNotUpgradable', npxOrDlxCache: 'cliUpdateEphemeral',
    unknownInstaller: 'cliUpdateUnknownInstaller', packageManagerMissing: 'cliUpdatePackageManagerMissing',
    notWritable: 'cliUpdateNotWritable', prefixMismatch: 'cliUpdatePrefixMismatch',
  } as const;
  return failure('self.update.apply', { ...data, confirmation: null }, reasons[method.reason], 'blocked',
    method.displayCommand ? [{ kind: 'manual', message: method.displayCommand }] : []);
}

async function confirm(runtime: Runtime, message: string): Promise<boolean> {
  if (runtime.explicitJson || !runtime.interactive) return false;
  if (runtime.prompt?.confirm) {
    const answer = await runtime.prompt.confirm({ message, defaultValue: false });
    return !answer.cancelled && answer.value === true;
  }
  const input = createInterface({ input: runtime.stdin ?? process.stdin, terminal: false });
  try {
    (runtime.promptOutputSink ?? process.stderr).write(message + ' [y/N] ');
    const answer = await input[Symbol.asyncIterator]().next();
    return !answer.done && /^y(?:es)?$/iu.test(answer.value.trim());
  } finally { input.close(); }
}

interface ApplyOptions { channel?: CliUpdateChannel; dryRun?: boolean; yes?: boolean; auto?: boolean }

export async function applyUpdate(runtime: Runtime, { channel = 'auto', dryRun = false, yes = false, auto = false }: ApplyOptions):
Promise<CommandResult<object>> {
  const { packageRoot, currentVersion, env, signal, progress, installDetector = detectCliInstall } = runtime;
  const command = 'self.update.apply';
  const remote = await isCliWorkspace(packageRoot) ? null : await queryRegistry(env, runtime);
  const selection = selectTarget(currentVersion, channel, remote && 'tags' in remote ? remote.tags : {});
  const method = await installDetector(packageRoot, selection.latestVersion ?? selection.effectiveChannel, env);
  const data: CliUpdateApplyData = {
    schemaVersion: 1, previousVersion: currentVersion, installedVersion: currentVersion,
    targetVersion: selection.latestVersion, effectiveChannel: selection.effectiveChannel,
    upgraded: false, dryRun, installMethod: method, restartRequired: false, confirmation: null,
  };
  if (!method.upgradable) return unavailable(method, data);
  if (!remote || 'error' in remote) return failure(command, data, remote?.error ?? 'cliUpdateRegistryInvalid', 'failed', retry(channel));
  const message = 'Update the global AW CLI from ' + currentVersion + ' to ' + selection.latestVersion + '?';
  data.confirmation = { required: selection.updateAvailable, provided: yes, effects: selection.updateAvailable ? [{
    code: 'updateCli', impact: 'user-wide', message, versionChange: { from: currentVersion, to: selection.latestVersion! },
  }] : [] };
  if (dryRun) return commandResult(command, data);
  if (!yes && selection.updateAvailable && !await confirm(runtime, message)) {
    return failure(command, data, 'confirmationRequired', 'blocked', [buildConfirmationRetryAction({
      commandId: command, argv: ['aw', 'self', 'update', 'apply', '--channel', channel, ...(auto ? ['--auto'] : [])],
      preserveExplicitJson: runtime.explicitJson,
    })]);
  }

  return withAwHomeMutationLock({ env, signal, action: async () => {
    if (auto) {
      const config = await readUpdateConfig(env).catch(() => null);
      if (!config) return failure(command, data, 'cliUpdateConfigInvalid');
      if (!config.autoUpdate) return failure(command, data, 'autoUpdateDisabled', 'blocked');
    }
    const entry = path.join(method.globalRoot, '@lesliechan721', 'aw');
    const current = await readInstalledVersion(entry);
    data.installedVersion = current;
    if (!current) return failure(command, { ...data, confirmation: null }, 'cliUpdatePrefixMismatch', 'blocked');
    const locked = await queryRegistry(env, runtime);
    if ('error' in locked) return failure(command, data, locked.error, 'failed', retry(channel));
    const target = selectTarget(current, channel, locked.tags);
    data.targetVersion = target.latestVersion;
    data.effectiveChannel = target.effectiveChannel;
    if (!target.updateAvailable || !target.latestVersion) {
      await writeUpdateCache(env, current, channel, locked.tags, runtime.now);
      return commandResult(command, data);
    }
    if (!selection.updateAvailable || target.latestVersion !== selection.latestVersion || locked.registryUrl !== remote.registryUrl) {
      return failure(command, { ...data, confirmation: null }, 'cliUpdateTargetChanged', 'blocked', retry(channel));
    }
    const active = await installDetector(packageRoot, target.latestVersion, env);
    data.installMethod = active;
    if (!active.upgradable) return unavailable(active, data);
    if (active.kind !== method.kind || active.packageRoot !== method.packageRoot || active.globalRoot !== method.globalRoot) {
      return failure(command, { ...data, confirmation: null }, 'cliUpdatePrefixMismatch', 'blocked');
    }
    progress?.emit({ stage: 'preflight', status: 'done' });
    progress?.emit({ stage: 'install', status: 'running' });
    const result = await installVersion(active, target.latestVersion, locked, runtime.runPackageManager, signal)
      .catch(() => ({ ok: false, started: true }));
    progress?.emit({ stage: 'install', status: result.ok ? 'done' : 'failed' });
    data.installedVersion = await readInstalledVersion(entry);
    if (!result.ok && !result.started && data.installedVersion === current) return failure(command, data, 'cliUpdateInstallFailed');
    if (!result.ok || data.installedVersion !== target.latestVersion) {
      return failure(command, data, 'cliUpdateUnverified', 'partial', [{ kind: 'manual', message: active.displayCommand }]);
    }
    data.upgraded = true;
    data.restartRequired = true;
    await writeUpdateCache(env, data.installedVersion, channel, locked.tags, runtime.now);
    return commandResult(command, data);
  } });
}

export async function remindUpdate(env: NodeJS.ProcessEnv, packageRoot: string, current: string, stderr: (text: string) => void) {
  if (await isCliWorkspace(packageRoot)) return;
  const cache = await readUpdateCache(env, current, 'auto');
  if (cache) {
    const target = selectTarget(current, 'auto', cache.tags);
    if (target.updateAvailable) stderr('AW ' + target.latestVersion + ' is available. Run aw self update apply or open aw ui.\n');
    return;
  }
  // The parent exits immediately, so the detached process owns its deadline.
  const watchdog = 'data:text/javascript,' + encodeURIComponent('setTimeout(() => process.exit(1), 8000).unref()');
  const child = spawn(process.execPath, ['--import', watchdog, path.join(packageRoot, 'dist', 'index.js'),
    'self', 'update', 'check', '--json'], { env, detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => undefined);
  child.unref();
}
