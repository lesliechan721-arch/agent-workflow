import { resolvePluginKind, type PluginKind } from '@lesliechan721/aw-plugin-core/manifest';
import { NATIVE_PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core/manifest';

import type { NormalizedPluginManifest, PlatformName, PluginMeta, Scope } from '../types.js';
import { observePreferences, type DeploymentPreferences, type PreferencesObservation, type AgentId } from '../intent/deployment-preferences.js';
import { resolvePreferencesPath } from '../intent/deployment-preferences.js';
import { observeIntent, resolveIntentPath, type IntentObservation } from '../intent/intent-store.js';
import { describeStrongStateProblem } from '../intent/diagnostics.js';
import {
  resolvePartialCatalogOperationContext,
  CatalogPreparationReadScope,
  type CatalogOperationContext,
} from '../utils/catalog-operation-context.js';
import { CatalogProviderCompatibilityError } from '../utils/catalog-public-error.js';
import { readCatalogSourcesConfigSnapshot, type CatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { createEmptyNativeDemandView, type NativeDemandView } from '../utils/native-demand.js';
import { supportsPlatform } from '../utils/platform-support.js';
import type { RecoveryDelivery as Delivery, RecoveryDiagnostic as Diagnostic } from './receipt.js';

export type DemandSourceState = 'ready' | 'missing' | 'unavailable' | 'identity-mismatch';
export interface DemandRoot {
  kind?: PluginKind;
  pluginId: string;
  sourceId: string;
  sourceState: DemandSourceState;
  blockers: string[];
  plugin?: PluginMeta;
  unreadableDependency?: string;
}
export interface DemandSnapshot {
  scope: Scope;
  intent: IntentObservation;
  preferences: PreferencesObservation;
  roots: DemandRoot[] | null;
  plugins: PluginMeta[];
  /** Bundle manifests unavailable in the bound Active source. */
  unreadableManifestIds?: ReadonlySet<string>;
  targetRequirements?: Array<{ pluginId: string; target: AgentId; inheritsUserNative?: boolean }>;
  userProviders?: Partial<Record<AgentId, string[]>>;
  errors: Diagnostic[];
  catalogOperationContext?: CatalogOperationContext;
}
export interface ReadDemandOptions {
  scope: Scope;
  cwd: string;
  env?: NodeJS.ProcessEnv;
  intent?: IntentObservation;
  preferences?: PreferencesObservation;
  catalogOperationContext?: CatalogOperationContext;
  /** Default `pinned` honors an explicit historical/candidate context; `current` reuses only when disk Active still matches. */
  catalogContextMode?: 'pinned' | 'current';
  signal?: AbortSignal;
  catalogReadScope?: CatalogPreparationReadScope;
  /** Shared only by reads within one operation, never carried into execution. */
  resolveCatalog?: () => Promise<{ context: CatalogOperationContext | undefined; configured: Set<string> }>;
}

/** Resolve demand against one current Catalog control snapshot. */
export async function ensureDemandCatalogOperationContext(
  options: {
    base?: CatalogOperationContext;
    baseMode?: 'pinned' | 'current';
    sourceIds: readonly string[];
    configSnapshot: CatalogSourcesConfigSnapshot;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
  },
  readScope?: CatalogPreparationReadScope,
): Promise<CatalogOperationContext> {
  options.signal?.throwIfAborted();
  return resolvePartialCatalogOperationContext({ ...options, sourceIds: [...options.sourceIds] }, readScope);
}

/** Manifest delivery choice is independent of tool, trust, and configuration health. */
export function resolveDelivery(
  manifest: NormalizedPluginManifest, agent: AgentId, _scope: Scope,
): Delivery | undefined {
  if (!supportsPlatform(manifest, agent)) return undefined;
  return agent === 'generic'
    ? { kind: 'agent-skills', provider: 'aw', agentId: agent }
    : { kind: 'native', platform: agent };
}

export async function readDemand(options: ReadDemandOptions): Promise<DemandSnapshot> {
  options.signal?.throwIfAborted();
  const [intent, preferences] = await Promise.all([
    options.intent ?? observeIntent(options), options.preferences ?? observePreferences(options),
  ]);
  const errors: Diagnostic[] = [];
  if (intent.state !== 'absent' && intent.state !== 'valid') {
    errors.push({ ...describeStrongStateProblem({ kind: 'intent', scope: options.scope,
      state: intent.state, filePath: await resolveIntentPath(options) }), subject: { scope: options.scope } });
  }
  if (preferences.state === 'invalid' || preferences.state === 'unreadable') {
    errors.push(describeStrongStateProblem({ kind: 'preferences', scope: 'user',
      state: preferences.state, filePath: await resolvePreferencesPath(options) }));
  }
  const roots: DemandRoot[] | null = intent.state === 'absent' ? []
    : intent.state === 'valid'
      ? intent.value.roots.map(({ pluginId }) => ({
          pluginId, sourceId: pluginId.split('/')[0]!, sourceState: 'unavailable', blockers: [],
        })) : null;
  const result: DemandSnapshot = {
    scope: options.scope, intent, preferences, roots, plugins: [], errors,
  };
  if (!roots?.length && !options.resolveCatalog && !options.catalogOperationContext) return result;
  const catalogReadScope = options.catalogReadScope ?? new CatalogPreparationReadScope(options);
  let context: CatalogOperationContext | undefined;
  let configured: Set<string>;
  try {
    if (options.resolveCatalog) {
      const shared = await options.resolveCatalog();
      configured = shared.configured;
      context = shared.context;
    } else {
      const snapshot = await readCatalogSourcesConfigSnapshot(options.env);
      configured = new Set(snapshot.config.sources.map((source) => source.id));
      context = await ensureDemandCatalogOperationContext({
        base: options.catalogOperationContext,
        baseMode: options.catalogContextMode,
        env: options.env, configSnapshot: snapshot, signal: options.signal,
        sourceIds: (roots ?? []).map((root) => root.sourceId).filter((id) => configured.has(id)),
      }, catalogReadScope);
      if (!roots?.length && context !== options.catalogOperationContext) return result;
    }
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    for (const root of roots ?? []) root.blockers.push('sourceUnavailable');
    errors.push({ code: 'catalogReadFailed', message: '无法读取本地 Catalog 配置或状态。' });
    return result;
  }
  result.catalogOperationContext = context;
  if (!roots?.length || !context) return result;
  const pluginCache = new Map<string, PluginMeta>();
  const unreadable = new Map<string, string>();
  for (const root of roots) {
    options.signal?.throwIfAborted();
    if (!configured.has(root.sourceId)) {
      root.sourceState = 'missing';
      root.blockers.push('sourceMissing');
      continue;
    }
    const active = context.catalog.sources.find((entry) => entry.sourceId === root.sourceId);
    const source = active?.resolution;
    if (!source) {
      root.blockers.push(active?.error instanceof CatalogProviderCompatibilityError ? active.error.code : 'sourceActiveUnavailable');
      continue;
    }
    if (intent.state === 'valid'
      && intent.value.sources[root.sourceId]!.logicalIdentity !== source.logicalIdentity) {
      root.sourceState = 'identity-mismatch';
      root.blockers.push('sourceIdentityMismatch');
      continue;
    }
    root.sourceState = 'ready';
    const pluginName = root.pluginId.slice(root.sourceId.length + 1);
    if (!source.manifest.entries.some((entry) => entry.name === pluginName)) {
      root.blockers.push('pluginUnavailable');
      continue;
    }
    for (const entry of source.manifest.entries) {
      const pluginId = `${root.sourceId}/${entry.name}`;
      if (pluginCache.has(pluginId) || unreadable.has(pluginId)) continue;
      try {
        const plugin = await CatalogPreparationReadScope.readManifest(catalogReadScope, source, entry.name);
        Object.assign(plugin, {
          pluginId, sourceId: root.sourceId, sourceIdentity: source.sourceIdentity,
          catalogLogicalIdentity: source.logicalIdentity,
        });
        pluginCache.set(pluginId, plugin);
      } catch {
        unreadable.set(pluginId, pluginId);
      }
    }
    root.plugin = pluginCache.get(root.pluginId);
    if (root.plugin) root.kind = resolvePluginKind(root.plugin.manifest);
    if (root.kind === 'command' && options.scope === 'project') root.blockers.push('commandPluginUserScopeOnly');
  }
  if (unreadable.size) {
    result.unreadableManifestIds = new Set(unreadable.keys());
    // Report the precise failed manifest while retaining independently readable facts.
    const dependents = new Map<string, string[]>();
    for (const [id, plugin] of pluginCache) for (const name of plugin.manifest.dependencies ?? []) {
      const dependency = `${plugin.sourceId}/${name}`;
      const consumers = dependents.get(dependency);
      if (consumers) consumers.push(id);
      else dependents.set(dependency, [id]);
    }
    // Map iteration visits each newly affected consumer, including transitive roots.
    for (const [id, failedManifest] of unreadable) {
      for (const consumer of dependents.get(id) ?? []) {
        if (!unreadable.has(consumer)) unreadable.set(consumer, failedManifest);
      }
    }
    for (const root of roots) {
      const failed = unreadable.get(root.pluginId);
      if (!failed || root.sourceState !== 'ready') continue;
      if (root.plugin) root.unreadableDependency = failed;
      else root.blockers.push('pluginManifestUnavailable');
    }
  }
  result.plugins = [...pluginCache.values()];
  return result;
}

/** Protect the complete current-scope requirement, including unresolvable roots. */
export function demandNativeProjection(demand: DemandSnapshot, proposedPreferences?: DeploymentPreferences): NativeDemandView {
  if (demand.intent.state !== 'absent' && demand.intent.state !== 'valid') {
    throw new Error('pluginIntentStateInvalid: declaration cannot be read.');
  }
  if (demand.preferences.state === 'invalid' || demand.preferences.state === 'unreadable') {
    throw new Error(`${demand.preferences.code}: preferences cannot be read.`);
  }
  const view = createEmptyNativeDemandView();
  const preferences = proposedPreferences ?? (demand.preferences.state === 'valid' ? demand.preferences.value : undefined);
  view.roots = (demand.roots ?? []).flatMap((root) => {
    const platforms: PlatformName[] = root.plugin
      ? NATIVE_PLATFORM_TARGETS.filter((platform) => resolveDelivery(
          root.plugin!.manifest, platform, demand.scope,
        )?.kind === 'native')
      : [...NATIVE_PLATFORM_TARGETS];
    const selected = platforms.filter((platform) => preferences?.targets.includes(platform)
      && !preferences.exclusions.some((entry) => entry.plugin === root.pluginId && entry.target === platform)
      && !(demand.scope === 'project' && demand.userProviders?.[platform]?.includes(root.pluginId))
      && (!demand.targetRequirements || demand.targetRequirements.some((entry) => entry.pluginId === root.pluginId && entry.target === platform)));
    return selected.length ? [{ pluginId: root.pluginId, platforms: selected }] : [];
  });
  return view;
}

/** Source use is independent of selected Agents and local Catalog availability. */
export async function readIntentReferences(options: Pick<ReadDemandOptions, 'scope' | 'cwd' | 'env' | 'intent'>): Promise<string[]> {
  const intent = options.intent ?? await observeIntent(options);
  if (intent.state === 'absent') return [];
  if (intent.state === 'valid') return intent.value.roots.map((root) => root.pluginId);
  throw new Error('pluginIntentStateInvalid: demand cannot be read.');
}
