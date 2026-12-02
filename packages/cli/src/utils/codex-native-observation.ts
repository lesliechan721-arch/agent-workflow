import os from 'node:os';

import { createSafeNeutralCwd } from '../intent/scope-context.js';
import {
  buildCodexPluginListJsonInvocation,
  bindNativeCliRunnerSignal,
  getDefaultNativeCliRunner,
  NativeCliError,
  parseCodexPluginListJson,
  runNativeCli,
  SYSTEM_CODEX_MANAGER,
  type CodexManager,
  type CodexPluginListEntry,
  type NativeCliInvocation,
  type NativeCliResult,
  type NativeCliRunner,
} from './native-cli.js';
import { canRetryReadOnlyProbeTimeout, resolveReadOnlyProbeBudget } from '../platforms/read-only-retry-policy.js';

export type CodexNativePluginObservation =
  | { state: 'observed'; value: 'installed'; entry: CodexPluginListEntry }
  | { state: 'observed'; value: 'absent' }
  | { state: 'unobserved' }
  | { state: 'failed'; reason: 'unavailable' | 'duplicate' };

export function observeCodexNativePlugin(
  pluginId: string,
  entries: readonly CodexPluginListEntry[],
): CodexNativePluginObservation {
  const matches = entries.filter((entry) => entry.pluginId === pluginId);
  if (matches.length > 1) return { state: 'failed', reason: 'duplicate' };
  const entry = matches[0];
  return entry
    ? { state: 'observed', value: 'installed', entry }
    : { state: 'observed', value: 'absent' };
}

export function combineCodexNativePluginObservations(
  observations: readonly CodexNativePluginObservation[],
): CodexNativePluginObservation {
  const failed = observations.find((observation) => observation.state === 'failed');
  if (failed?.state === 'failed') return failed;
  const installed = observations.find((observation) =>
    observation.state === 'observed' && observation.value === 'installed');
  if (installed?.state === 'observed' && installed.value === 'installed') return installed;
  if (observations.length > 0 && observations.every((observation) =>
    observation.state === 'observed' && observation.value === 'absent')) {
    return { state: 'observed', value: 'absent' };
  }
  return { state: 'unobserved' };
}

type CodexObservationScope = 'exact' | 'neutral';

interface CodexObservationEntries {
  entries?: ReadonlyMap<string, CodexPluginListEntry>;
  failure?: 'unavailable' | 'duplicate';
  unobserved?: true;
}

export interface CodexNativeObservationSnapshot {
  marketplace: string;
  generation: number;
  capturedAt: number;
  exact?: ReadonlyMap<string, CodexPluginListEntry>;
  neutral?: ReadonlyMap<string, CodexPluginListEntry>;
}

export interface CodexNativeObservationSession {
  inspectPlugin(options: {
    pluginId: string;
    scope?: 'user' | 'project' | 'both';
  }): Promise<{
    observation: CodexNativePluginObservation;
    observations: { user: boolean; project: boolean };
    activations: { user?: boolean; project?: boolean };
  }>;
  snapshot(marketplace: string, scope?: 'user' | 'project' | 'both'):
    Promise<CodexNativeObservationSnapshot>;
  setManager(manager: CodexManager | undefined): void;
  invalidate(marketplace?: string): void;
  dispose(): Promise<void>;
}

function parseNamespacedPluginId(pluginId: string): { marketplace: string } {
  const separator = pluginId.lastIndexOf('@');
  if (separator <= 0 || separator === pluginId.length - 1) {
    throw new Error('codexPluginIdInvalid: expected an exact namespaced plugin ID.');
  }
  return { marketplace: pluginId.slice(separator + 1) };
}

function indexCodexEntries(entries: readonly CodexPluginListEntry[]): CodexObservationEntries {
  const indexed = new Map<string, CodexPluginListEntry>();
  for (const entry of entries) {
    if (indexed.has(entry.pluginId)) return { failure: 'duplicate' };
    indexed.set(entry.pluginId, entry);
  }
  return { entries: indexed };
}

interface CodexObservationProbe {
  platform?: NodeJS.Platform;
  signal?: AbortSignal;
}

async function runCodexPluginListProbe(invocation: NativeCliInvocation, runner: NativeCliRunner,
  probe: CodexObservationProbe): Promise<NativeCliResult> {
  const host = probe.platform ?? os.platform();
  const budget = resolveReadOnlyProbeBudget(
    { kind: 'json-inventory', route: 'codex-marketplace', args: ['plugin', 'list'] },
    host,
    os.arch(),
    invocation.env ?? process.env,
  );
  const read = (timeoutMs: number) => runNativeCli({ ...invocation, timeoutMs }, runner);
  let result: NativeCliResult;
  try {
    result = await read(budget.initialTimeoutMs);
  } catch (error) {
    if (!canRetryReadOnlyProbeTimeout(error, budget, probe.signal)) throw error;
    result = await read(budget.retryTimeoutMs!);
  }
  if (Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) > 1024 * 1024) {
    throw new Error('nativeObservationOutputLimit');
  }
  return result;
}

interface SessionOptions {
  exactCwd: string;
  env: NodeJS.ProcessEnv;
  runner?: NativeCliRunner;
  manager?: CodexManager;
  probe?: CodexObservationProbe;
}

export async function createCodexNativeObservationSession(options: SessionOptions): Promise<CodexNativeObservationSession> {
  const neutral = await createSafeNeutralCwd(options.env);
  return createCodexObservationWindow(options, () => Promise.resolve(neutral.executionCwd), () => neutral.dispose());
}

/** A batch can lend the neutral cwd of this exact observation window. */
export function createCodexObservationWindow(options: SessionOptions,
  neutralCwd: () => Promise<string>, disposeNeutral?: () => Promise<void>): CodexNativeObservationSession {
  const runner = options.probe
    ? bindNativeCliRunnerSignal(options.runner ?? getDefaultNativeCliRunner(), options.probe.signal)
    : options.runner;
  let manager: CodexManager | undefined = options.manager ?? SYSTEM_CODEX_MANAGER;
  const snapshots = new Map<string, Promise<CodexObservationEntries>>();
  const pendingReads = new Set<Promise<unknown>>();
  let cleanupFailure: NativeCliError | undefined;
  let generation = 0;
  let disposal: Promise<void> | undefined;

  const read = (marketplace: string, scope: CodexObservationScope): Promise<CodexObservationEntries> => {
    const key = `${marketplace}\0${scope}`;
    let result = snapshots.get(key);
    if (!result) {
      result = (async () => {
        if (!runner || !manager) return { unobserved: true };
        try {
          const invocation = buildCodexPluginListJsonInvocation(
            manager,
            marketplace,
            scope === 'exact' ? options.exactCwd : await neutralCwd(),
            options.env,
          );
          const nativeResult = options.probe
            ? await runCodexPluginListProbe(invocation, runner, options.probe)
            : await runNativeCli(invocation, runner);
          if (nativeResult.exitCode !== 0) return { failure: 'unavailable' };
          return indexCodexEntries(parseCodexPluginListJson(nativeResult.stdout));
        } catch (error) {
          if (error instanceof NativeCliError && error.cleanupError) {
            cleanupFailure ??= error;
            throw error;
          }
          if (error instanceof Error && error.name === 'AbortError') throw error;
          return (error as NodeJS.ErrnoException).code === 'ENOENT'
            ? { unobserved: true }
            : { failure: 'unavailable' };
        }
      })();
      snapshots.set(key, result);
      pendingReads.add(result);
      void result.then(() => pendingReads.delete(result!), () => pendingReads.delete(result!));
    }
    return result;
  };

  const requestedScopes = (scope: 'user' | 'project' | 'both'):
    CodexObservationScope[] => scope === 'user' ? ['neutral'] : ['exact', 'neutral'];

  return {
    async snapshot(marketplace, scope = 'both') {
      if (disposal) throw new Error('codexObservationSessionDisposed');
      const capturedGeneration = generation;
      const scopes = requestedScopes(scope);
      const values = await Promise.all(scopes.map((entry) => read(marketplace, entry)));
      const byScope = new Map(scopes.map((entry, index) => [entry, values[index]!]));
      return {
        marketplace,
        generation: capturedGeneration,
        capturedAt: Date.now(),
        ...(byScope.get('exact')?.entries ? { exact: byScope.get('exact')!.entries } : {}),
        ...(byScope.get('neutral')?.entries ? { neutral: byScope.get('neutral')!.entries } : {}),
      };
    },
    async inspectPlugin({ pluginId, scope = 'both' }) {
      if (disposal) throw new Error('codexObservationSessionDisposed');
      const { marketplace } = parseNamespacedPluginId(pluginId);
      const scopes = requestedScopes(scope);
      const values = await Promise.all(scopes.map((entry) => read(marketplace, entry)));
      const byScope = new Map(scopes.map((entry, index) => [entry, values[index]!]));
      const observations = values.map((value): CodexNativePluginObservation => {
        if (value.failure) return { state: 'failed', reason: value.failure };
        if (value.unobserved || !value.entries) return { state: 'unobserved' };
        const entry = value.entries.get(pluginId);
        return entry
          ? { state: 'observed', value: 'installed', entry }
          : { state: 'observed', value: 'absent' };
      });
      return {
        observation: combineCodexNativePluginObservations(observations),
        observations: {
          user: byScope.get('neutral')?.entries !== undefined,
          project: byScope.get('exact')?.entries !== undefined,
        },
        activations: {
          ...(byScope.get('neutral')?.entries?.get(pluginId)
            ? { user: byScope.get('neutral')!.entries!.get(pluginId)!.enabled }
            : {}),
          ...(byScope.get('exact')?.entries?.get(pluginId)
            ? { project: byScope.get('exact')!.entries!.get(pluginId)!.enabled }
            : {}),
        },
      };
    },
    setManager(nextManager) {
      if ((manager?.version === nextManager?.version || manager?.version === 'unknown')
        && manager?.kind === nextManager?.kind
        && manager?.command === nextManager?.command
        && manager?.argsPrefix.length === nextManager?.argsPrefix.length
        && manager?.argsPrefix.every((value, index) => value === nextManager?.argsPrefix[index])) {
        manager = nextManager;
        return;
      }
      manager = nextManager;
      generation += 1;
      snapshots.clear();
    },
    invalidate(marketplace) {
      generation += 1;
      if (!marketplace) {
        snapshots.clear();
        return;
      }
      for (const key of snapshots.keys()) {
        if (key.startsWith(`${marketplace}\0`)) snapshots.delete(key);
      }
    },
    dispose() {
      disposal ??= (async () => {
        await Promise.allSettled([...pendingReads]);
        try {
          await disposeNeutral?.();
        } finally {
          if (cleanupFailure) throw cleanupFailure;
        }
      })();
      return disposal;
    },
  };
}
