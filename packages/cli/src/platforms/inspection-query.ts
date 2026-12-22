import { createCodexObservationWindow, type CodexNativeObservationSession } from '../utils/codex-native-observation.js';
import { createSafeNeutralCwd, grokUserWorkspace } from '../intent/scope-context.js';
import { bindNativeCliRunnerSignal, getDefaultNativeCliRunner, runNativeCliChecked, type CodexManager, type NativeCliRunner } from '../utils/native-cli.js';
import { installationInvocation, selectNativeProduct } from './discovery.js';
import { canRetryReadOnlyProbeTimeout, resolveReadOnlyProbeBudget } from './read-only-retry-policy.js';
import type { DeploymentBinding, ReadContext } from './contracts.js';
import type { DebugLogger } from '../output/model.js';
import type { AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';

export interface NativeQuerySession {
  userCwd(env: NodeJS.ProcessEnv, forGrok?: boolean): Promise<string>;
  grokUserWorkspace(env: NodeJS.ProcessEnv): Promise<string | undefined>;
  read(key: string, ctx: ReadContext, action: () => Promise<string>): Promise<string>;
  dispose(): Promise<void>;
}

export type NativeObservationPhase = 'unlocked-preview' | 'locked-execution' | 'read-only-status';
export type NativeObservationWindowKind = 'ordinary' | 'baseline' | 'seal' | 'execution';
type Platform = DeploymentBinding['platform'];
interface BatchOptions {
  phase: NativeObservationPhase;
  runner?: NativeCliRunner;
  signal?: AbortSignal;
  debugLogger?: DebugLogger;
  mutationToken?: AwHomeMutationToken;
  onInvalidate?: (impact: 'platform' | 'all') => void;
  /** Canonical project root shared with User observations in a joint command. */
  codexExactCwd?: string;
}

export interface NativeObservationBatch {
  readonly phase: NativeObservationPhase;
  readonly runner: NativeCliRunner;
  readonly signal?: AbortSignal;
  readonly writeEpoch: number;
  readonly allWriteEpoch: number;
  belongsToLease(token: AwHomeMutationToken, exactCwd: string): boolean;
  platformWriteEpoch(platform: Platform): number;
  readContextFor(platform: Platform, kind: NativeObservationWindowKind, base: ReadContext & { codexManager?: CodexManager }): ReadContext;
  /** Same-lock status read: reuses execution inventory only for unchanged platforms; mutated platforms get a fresh inventory session while sharing verified discovery when no global invalidation occurred. */
  readContextForStatus(
    platform: Platform,
    reuseExecutionInventory: boolean,
    base: ReadContext & { codexManager?: CodexManager },
    expectedPlatformWriteEpoch?: number,
  ): ReadContext;
  /** A provider postcheck must always be independent of the write receipt. */
  refreshExecutionInspection(platform: Platform): void;
  refreshExecutionInspectionIfDirty(platform: Platform): void;
  markExecutionInspectionDirty(platform: Platform): void;
  invalidatePlatform(platform: Platform, scope?: 'inspect' | 'all'): void;
  invalidateAll(): void;
  dispose(): Promise<void>;
}

interface ObservationWindow {
  discoveryCache: NonNullable<ReadContext['discoveryCache']>;
  queries: NativeQuerySession;
  codex: Map<string, CodexNativeObservationSession>;
}

export function createNativeObservationBatch(options: BatchOptions): NativeObservationBatch {
  const runner = bindNativeCliRunnerSignal(options.runner ?? getDefaultNativeCliRunner(), options.signal);
  const windows = new Map<Platform, Map<NativeObservationWindowKind, ObservationWindow>>();
  const statusWindows = new Map<Platform, ObservationWindow>();
  const sharedDiscoveryCaches = new Map<Platform, NonNullable<ReadContext['discoveryCache']>>();
  const allDiscoveryCaches = new Set<NonNullable<ReadContext['discoveryCache']>>();
  const owned = new Set<ObservationWindow>();
  const sharesDiscoveryAcrossWindows = options.phase === 'locked-execution';
  let writeEpoch = 0;
  let allWriteEpoch = 0;
  const platformWriteEpochs = new Map<Platform, number>();
  const executionClean = new Map<Platform, boolean>();
  let disposal: Promise<void> | undefined;
  const logDebug = (type: string, data: Record<string, unknown>): void => {
    const logger = options.debugLogger;
    if (!logger) return;
    void Promise.resolve().then(() => logger.log({
      type, level: 'debug', target: 'debugLog', data,
    })).catch(() => undefined);
  };
  const getSharedDiscoveryCache = (platform: Platform): NonNullable<ReadContext['discoveryCache']> => {
    let cache = sharedDiscoveryCaches.get(platform);
    if (!cache) {
      cache = new Map();
      sharedDiscoveryCaches.set(platform, cache);
      allDiscoveryCaches.add(cache);
    }
    return cache;
  };
  const discoveryCacheEventHandler = (windowName: NativeObservationWindowKind | 'status'): ReadContext['onDiscoveryCacheEvent'] =>
    options.debugLogger && sharesDiscoveryAcrossWindows
      ? (event) => {
          if (event.kind === 'reuseShared') {
            logDebug('native.discovery.reuseShared', { platform: event.platform, window: windowName });
          } else {
            logDebug('native.discovery.evictNonAvailable', {
              platform: event.platform,
              availability: event.availability ?? 'error',
            });
          }
        }
      : undefined;
  const buildReadContext = (
    platform: Platform,
    window: ObservationWindow,
    windowName: NativeObservationWindowKind | 'status',
    base: ReadContext & { codexManager?: CodexManager },
  ): ReadContext => {
    let codexObservationSession: CodexNativeObservationSession | undefined;
    if (platform === 'codex') {
      const env = base.env ?? process.env;
      const exactCwd = options.codexExactCwd ?? base.cwd;
      const key = JSON.stringify([exactCwd, base.platform, Object.entries(env).sort(([a], [b]) => a.localeCompare(b))]);
      codexObservationSession = window.codex.get(key);
      if (!codexObservationSession) {
        const queries = window.queries;
        codexObservationSession = createCodexObservationWindow({ exactCwd, env, runner,
          probe: { platform: base.platform, signal: options.signal } }, () => queries.userCwd(env));
        window.codex.set(key, codexObservationSession);
      }
      if (base.codexManager) codexObservationSession.setManager(base.codexManager);
    }
    const onDiscoveryCacheEvent = discoveryCacheEventHandler(windowName);
    return {
      ...base,
      runner,
      signal: options.signal,
      discoveryCache: window.discoveryCache,
      ...(onDiscoveryCacheEvent ? { onDiscoveryCacheEvent } : {}),
      nativeQuerySession: window.queries,
      codexObservationSession,
    };
  };
  const refreshInspection = (byKind: Map<NativeObservationWindowKind, ObservationWindow>, kind: NativeObservationWindowKind) => {
    const window = byKind.get(kind);
    if (!window) return;
    const fresh = { discoveryCache: window.discoveryCache, queries: createNativeQuerySession(), codex: new Map() };
    byKind.set(kind, fresh);
    owned.add(fresh);
  };
  const reset = (platform: Platform, scope: 'inspect' | 'all') => {
    statusWindows.delete(platform);
    if (scope === 'all') sharedDiscoveryCaches.delete(platform);
    const byKind = windows.get(platform);
    if (!byKind) return;
    if (scope === 'all') windows.delete(platform);
    else for (const kind of byKind.keys()) refreshInspection(byKind, kind);
  };
  return {
    phase: options.phase, runner, signal: options.signal,
    belongsToLease: (token, exactCwd) => !disposal && options.phase === 'locked-execution'
      && options.mutationToken === token && options.codexExactCwd === exactCwd,
    get writeEpoch() { return writeEpoch; },
    get allWriteEpoch() { return allWriteEpoch; },
    platformWriteEpoch(platform) { return Math.max(allWriteEpoch, platformWriteEpochs.get(platform) ?? 0); },
    readContextFor(platform, kind, base) {
      if (disposal) throw new Error('nativeObservationBatchDisposed');
      let byKind = windows.get(platform);
      if (!byKind) windows.set(platform, byKind = new Map());
      let window = byKind.get(kind);
      if (!window) {
        const discoveryCache = sharesDiscoveryAcrossWindows ? getSharedDiscoveryCache(platform) : new Map();
        allDiscoveryCaches.add(discoveryCache);
        window = { discoveryCache, queries: createNativeQuerySession(), codex: new Map() };
        byKind.set(kind, window);
        owned.add(window);
      }
      return buildReadContext(platform, window, kind, base);
    },
    readContextForStatus(platform, reuseExecutionInventory, base, expectedPlatformWriteEpoch) {
      if (disposal) throw new Error('nativeObservationBatchDisposed');
      if (options.phase !== 'locked-execution') {
        throw new Error('nativeObservationStatusReuseRequiresLockedExecution');
      }
      if (reuseExecutionInventory) {
        if (expectedPlatformWriteEpoch !== undefined && this.platformWriteEpoch(platform) !== expectedPlatformWriteEpoch) {
          throw new Error('nativeObservationStatusPlatformWriteEpochAdvanced');
        }
        logDebug('native.status.reuseUnchangedPlatform', { platform });
        return this.readContextFor(platform, 'execution', base);
      }
      let statusWindow = statusWindows.get(platform);
      if (!statusWindow) {
        statusWindow = {
          discoveryCache: getSharedDiscoveryCache(platform),
          queries: createNativeQuerySession(),
          codex: new Map(),
        };
        statusWindows.set(platform, statusWindow);
        owned.add(statusWindow);
      }
      return buildReadContext(platform, statusWindow, 'status', base);
    },
    refreshExecutionInspection(platform) {
      const byKind = windows.get(platform);
      if (byKind) refreshInspection(byKind, 'execution');
      executionClean.set(platform, true);
    },
    refreshExecutionInspectionIfDirty(platform) {
      if (!executionClean.get(platform)) return this.refreshExecutionInspection(platform);
      logDebug('native.execution.skipCleanRefresh', { platform, reason: 'cleanInventory' });
    },
    markExecutionInspectionDirty(platform) {
      executionClean.delete(platform);
    },
    invalidatePlatform(platform, scope = 'all') {
      this.markExecutionInspectionDirty(platform);
      reset(platform, scope);
      writeEpoch++;
      platformWriteEpochs.set(platform, writeEpoch);
      options.onInvalidate?.('platform');
    },
    invalidateAll() {
      executionClean.clear();
      statusWindows.clear();
      sharedDiscoveryCaches.clear();
      if (sharedDiscoveryCaches.size !== 0) {
        throw new Error('nativeObservationInvariantViolation: sharedDiscoveryCaches not cleared on invalidateAll');
      }
      for (const platform of [...windows.keys()]) reset(platform, 'all');
      writeEpoch++;
      allWriteEpoch = writeEpoch;
      options.onInvalidate?.('all');
    },
    dispose() {
      disposal ??= (async () => {
        const discoveryPromises = [...allDiscoveryCaches].flatMap((cache) =>
          [...cache.values()].flatMap((entries) => entries.map((entry) => entry.result)));
        await Promise.allSettled(discoveryPromises);
        const releases = await Promise.allSettled([...owned].map(async (window) => {
          const outcomes = await Promise.allSettled([...window.codex.values()].map((session) => session.dispose()));
          await window.queries.dispose();
          const failed = outcomes.find((outcome) => outcome.status === 'rejected');
          if (failed) throw failed.reason;
        }));
        windows.clear(); statusWindows.clear(); sharedDiscoveryCaches.clear(); allDiscoveryCaches.clear();
        owned.clear(); executionClean.clear();
        const failed = releases.find((outcome) => outcome.status === 'rejected');
        if (failed) throw failed.reason;
      })();
      return disposal;
    },
  };
}

export async function withNativeObservationBatch<T>(options: BatchOptions,
  action: (batch: NativeObservationBatch) => Promise<T>): Promise<T> {
  const batch = createNativeObservationBatch(options);
  try { return await action(batch); }
  finally { await batch.dispose(); }
}

/** One read-only snapshot owns its neutral contexts and completed or failed inventories. */
export function createNativeQuerySession(): NativeQuerySession {
  const neutral = new Map<string, Promise<Awaited<ReturnType<typeof createSafeNeutralCwd>>>>();
  const grokWorkspaces = new Map<string, Promise<string | undefined>>();
  const reads = new Map<string, Array<{ runner: ReadContext['runner']; signal: ReadContext['signal']; result: Promise<string> }>>();
  let disposal: Promise<void> | undefined;
  const assertOpen = (): void => { if (disposal) throw new Error('nativeQuerySessionDisposed'); };
  return {
    async userCwd(env, forGrok = false) {
      assertOpen();
      const key = JSON.stringify([forGrok, Object.entries(env).sort(([a], [b]) => a.localeCompare(b))]);
      let cwd = neutral.get(key);
      if (!cwd) { cwd = createSafeNeutralCwd(env, forGrok); neutral.set(key, cwd); }
      return (await cwd).executionCwd;
    },
    async grokUserWorkspace(env) {
      assertOpen();
      const key = JSON.stringify(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)));
      let workspace = grokWorkspaces.get(key);
      if (!workspace) {
        const pending = grokUserWorkspace(env).then((resolved) => {
          // Do not cache an absent workspace: createScopeContext({ readOnly: false })
          // can materialize AW_HOME/runtime/user between read-only planning and
          // rebuild preparation within the same ordinary observation window.
          if (resolved === undefined && grokWorkspaces.get(key) === pending) grokWorkspaces.delete(key);
          return resolved;
        }, (error) => {
          if (grokWorkspaces.get(key) === pending) grokWorkspaces.delete(key);
          throw error;
        });
        workspace = pending;
        grokWorkspaces.set(key, workspace);
      }
      return workspace;
    },
    async read(key, ctx, action) {
      assertOpen();
      ctx.signal?.throwIfAborted();
      let entries = reads.get(key);
      if (!entries) { entries = []; reads.set(key, entries); }
      let entry = entries.find((candidate) => candidate.runner === ctx.runner && candidate.signal === ctx.signal);
      if (!entry) { entry = { runner: ctx.runner, signal: ctx.signal, result: action() }; entries.push(entry); }
      const output = await entry.result;
      ctx.signal?.throwIfAborted();
      return output;
    },
    dispose() {
      disposal ??= (async () => {
        try {
          await Promise.allSettled([
            ...[...reads.values()].flatMap((entries) => entries.map((entry) => entry.result)),
            ...grokWorkspaces.values(),
          ]);
          const contexts = await Promise.allSettled(neutral.values());
          await Promise.all(contexts.map((context) => context.status === 'fulfilled' ? context.value.dispose() : undefined));
        } finally {
          reads.clear(); neutral.clear(); grokWorkspaces.clear();
        }
      })();
      return disposal;
    },
  };
}

/** User queries exclude caller project configuration; project queries use the exact binding. */
export async function queryNativeDeployment(ctx: ReadContext, binding: DeploymentBinding,
  args: string[] | ((cwd: string) => string[]), validatedUserCwd?: string): Promise<string> {
  const product = selectNativeProduct(binding.consumers);
  if (!product) throw new Error('nativeEntryUnavailable');
  ctx.signal?.throwIfAborted();
  const session = ctx.nativeQuerySession;
  const env = ctx.env ?? process.env;
  const host = ctx.platform ?? process.platform;
  const arch = ctx.arch ?? process.arch;
  const forGrok = binding.route === 'grok-cli';
  const neutral = binding.scope.kind === 'user' && !validatedUserCwd && !session ? await createSafeNeutralCwd(env, forGrok) : undefined;
  try {
    const cwd = binding.scope.kind === 'project' ? binding.scope.projectRoot
      : validatedUserCwd ?? (session ? await session.userCwd(env, forGrok) : neutral!.executionCwd);
    const queryArgs = typeof args === 'function' ? args(cwd) : args;
    const invocation = await installationInvocation(product, { ...ctx, cwd }, queryArgs);
    const budget = resolveReadOnlyProbeBudget({ kind: 'json-inventory', route: binding.route, args: queryArgs }, host, arch, env);
    const read = async (timeoutMs: number): Promise<string> => {
      const output = await runNativeCliChecked({ ...invocation, signal: ctx.signal, timeoutMs }, ctx.runner);
      if (Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr) > 1024 * 1024) throw new Error('nativeObservationOutputLimit');
      return output.stdout;
    };
    const readInventory = async (): Promise<string> => {
      try { return await read(budget.initialTimeoutMs); }
      catch (error) {
        ctx.signal?.throwIfAborted();
        if (!canRetryReadOnlyProbeTimeout(error, budget, ctx.signal)) throw error;
        return read(budget.retryTimeoutMs!);
      }
    };
    if (!session) return await readInventory();
    const key = JSON.stringify({ platform: binding.platform, route: binding.route, product: product.product,
      version: product.version, entry: product.entry, scope: binding.scope, cwd,
      command: invocation.command, args: invocation.args,
      env: Object.entries(invocation.env ?? process.env).sort(([a], [b]) => a.localeCompare(b)),
      host, arch, observeNative: ctx.observeNative === true });
    return await session.read(key, ctx, readInventory);
  } finally {
    await neutral?.dispose();
  }
}
