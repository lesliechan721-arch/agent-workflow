import type {
  ResidualConfigEntry, CommandPluginStatusEntry, PluginCatalogItem, PluginListData, PluginShowData, PluginStatusData, StatusInventoryEntry,
} from '../ui/ui-contract.js';
import path from 'node:path';
import { PLATFORM_TARGETS, selectPluginConfigLayer } from '@lesliechan721/aw-plugin-core/manifest';
import { listNamespacedPluginConfigStoreIdentities, readNamespacedPluginConfigStoreIdentity } from '../utils/plugin-config.js';
import type { Scope, CatalogManifestV7Entry } from '../types.js';
import { withCliPhase } from '../output/model.js';
import type { AgentId, PreferencesObservation } from '../intent/deployment-preferences.js';
import type { PublicResultCommandId } from '../output/public-command-ids.js';
import { commandResult, type CommandResult } from '../output/public-result.js';
import { publicDiagnostic, projectDeploymentNotices } from './public-lifecycle-result.js';
import { uniqueLifecycleDiagnostics } from '../output/lifecycle-diagnostics.js';
import { createCommandExecutionContext, type CommandExecutionContextInput } from './runtime.js';
import { observeIntent } from '../intent/intent-store.js';
import { observePreferences, normalizeAgents } from '../intent/deployment-preferences.js';
import { resolveWorkContext } from '../intent/work-context.js';
import { CatalogPreparationReadScope, resolvePartialCatalogOperationContext } from '../utils/catalog-operation-context.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { readPluginLocale } from '../utils/plugin-locale.js';
import { checkAwCapabilitySupport, readPluginManifest } from '../utils/manifest.js';
import { IMPLEMENTED_AW_CAPABILITIES } from './aw-capabilities.js';
import { resolveSupportedPlatforms } from '../utils/platform-support.js';
import { readRecoveryStatus, type RecoveryStatus } from '../lifecycle/world-observer.js';
import { countStatusRoots, countStatusTargets, evaluateObservedStatus, matchesStatusPlugin, projectProviderAssessment } from '../lifecycle/status-evaluator.js';
import { deriveStatusRecoveryFrontier, projectPublicNextAction } from '../lifecycle/recovery-advisor.js';
import { isConfigDiagnostic } from '../utils/plugin-config-diagnostics.js';


export interface PublicPluginQueryOptions {
  cwd: string; env?: NodeJS.ProcessEnv; cliVersion?: string; scope?: string; context?: string;
  locale?: string; requested?: boolean; target?: string[]; targets?: string[];
  observeNative?: boolean;
}
function invalid(command: PublicResultCommandId, field: string, message: string): CommandResult {
  return commandResult(command, {}, { status: 'failed', diagnostics: [{ code: 'invalidOptionValue', severity: 'error', message, subject: { field } }] });
}
function queryFailure(command: PublicResultCommandId, code: string): CommandResult {
  return commandResult(command, {}, { status: 'blocked', diagnostics: [publicDiagnostic(code)] });
}
function failureCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9-]*$/u.test(code)) return code;
  const prefix = error instanceof Error ? error.message.split(':')[0] : '';
  return prefix && /^[A-Za-z][A-Za-z0-9-]*$/u.test(prefix) ? prefix : fallback;
}
function item(sourceId: string, entry: CatalogManifestV7Entry): PluginCatalogItem {
  return { pluginId: `${sourceId}/${entry.name}`, sourceId, name: entry.name, kind: entry.kind, version: entry.version,
    description: entry.description, category: entry.category, ...(entry.interface ? { interface: entry.interface } : {}),
    tags: entry.tags ?? [], dependencies: entry.dependencies.map((name) => `${sourceId}/${name}`), requires: entry.requires };
}

export async function runPublicPluginList(options: PublicPluginQueryOptions, input: CommandExecutionContextInput = {}): Promise<CommandResult> {
  const command = 'plugin.list';
  const context = createCommandExecutionContext({ ...input, env: options.env ?? input.env, interactive: false });
  const env = context.env;
  if (options.scope !== undefined && !['user', 'project'].includes(options.scope)) return invalid(command, 'scope', 'Expected user or project.');
  if (options.requested && !options.scope) return invalid(command, 'scope', 'Requested plugin listing requires an explicit scope.');
  if (!options.requested && options.scope) return invalid(command, 'scope', 'Scope is only valid with --requested.');
  try {
    if (options.requested) {
      await resolveWorkContext({ cwd: options.cwd, scope: options.scope as Scope });
      const observation = await observeIntent({ cwd: options.cwd, env, scope: options.scope as Scope });
      const roots = observation.state === 'valid' ? observation.value.roots.map((root) => root.pluginId) : observation.state === 'absent' ? [] : null;
      return commandResult(command, { requested: true, scope: options.scope, requirements: { state: observation.state, roots }, items: roots?.map((pluginId) => ({ pluginId, sourceId: parsePluginId(pluginId).sourceId!, direct: true })) ?? null },
        { status: roots === null ? 'blocked' : 'success', diagnostics: roots === null ? [publicDiagnostic('pluginIntentStateInvalid')] : [] });
    }
    const scope = new CatalogPreparationReadScope({ env });
    const catalog = options.locale
      ? await scope.resolveManifestOnly()
      : (await resolvePartialCatalogOperationContext({ env, debugLogger: context.debugLogger })).catalog;
    const sources: string[] = [];
    const diagnostics = [];
    const warnings = [];
    const items: PluginCatalogItem[] = [];
    for (const { sourceId, resolution } of catalog.sources) {
      if (!resolution) {
        diagnostics.push(publicDiagnostic('sourceActiveUnavailable', { sourceId }));
        continue;
      }
      // Manifest-only resolution defers plugin validation. Publish each source as a whole.
      const sourceItems = [];
      const sourceWarnings = [];
      try {
        for (const entry of resolution.manifest.entries) {
          const original = item(sourceId, entry);
          if (!checkAwCapabilitySupport(entry.requires?.aw?.capabilities ?? [], IMPLEMENTED_AW_CAPABILITIES).supported) {
            sourceItems.push(original);
            continue;
          }
          const plugin = await CatalogPreparationReadScope.readConfigPluginManifest(scope, resolution, entry.name);
          const withConfig = { ...original, configurable: Boolean(plugin.manifest.config) };
          if (!options.locale) { sourceItems.push(withConfig); continue; }
          const { display, i18n, warnings: notices } = await readPluginLocale(plugin, options.locale);
          sourceWarnings.push(...notices);
          sourceItems.push({ ...withConfig, ...display, i18n });
        }
      } catch {
        diagnostics.push(publicDiagnostic('sourceActiveUnavailable', { sourceId }));
        continue;
      }
      sources.push(sourceId);
      items.push(...sourceItems);
      warnings.push(...sourceWarnings);
    }
    return commandResult(command, { requested: false, items, coverage: { sources, complete: diagnostics.length === 0 } } satisfies PluginListData,
      { status: diagnostics.length ? sources.length ? 'partial' : 'blocked' : 'success', diagnostics: [...diagnostics, ...warnings] });
  } catch { return queryFailure(command, options.requested ? 'projectRootUnavailable' : 'catalogReadFailed'); }
}

export async function runPublicPluginShow(pluginId: string, options: PublicPluginQueryOptions, input: CommandExecutionContextInput = {}): Promise<CommandResult> {
  const command = 'plugin.show';
  const context = createCommandExecutionContext({ ...input, env: options.env ?? input.env, interactive: false });
  const env = context.env;
  let parsed: ReturnType<typeof parsePluginId>;
  try { parsed = parsePluginId(pluginId); } catch { return invalid(command, 'plugin', 'Specify a valid source-qualified plugin ID.'); }
  if (!parsed.sourceId) return invalid(command, 'plugin', 'Plugin show requires a source-qualified plugin ID.');
  try {
    const scope = new CatalogPreparationReadScope({ env });
    const catalog = options.locale
      ? await scope.resolveManifestOnly({ sourceIds: [parsed.sourceId] })
      : (await resolvePartialCatalogOperationContext({ env, sourceIds: [parsed.sourceId], debugLogger: context.debugLogger })).catalog;
    const source = catalog.sources[0]?.resolution;
    if (!source) return queryFailure(command, 'sourceActiveUnavailable');
    const entry = source.manifest.entries.find((entry) => entry.name === parsed.pluginName);
    if (!entry) return queryFailure(command, 'pluginUnavailable');
    const plugin = options.locale
      ? await CatalogPreparationReadScope.readConfigPluginManifest(scope, source, parsed.pluginName)
      : await readPluginManifest(path.join(source.rootDir, 'plugins', parsed.pluginName), { mode: 'bundle' });
    const localized = options.locale ? await readPluginLocale(plugin, options.locale) : undefined;
    const manifest = plugin.manifest;
    return commandResult(command, { ...item(parsed.sourceId, entry),
      ...(localized ? { ...localized.display, i18n: localized.i18n } : {}), targets: [...resolveSupportedPlatforms(manifest)],
      components: {
        skill: { staticDeclared: Boolean(manifest.skills) },
        mcp: { staticDeclared: Boolean(manifest.mcpServers) },
        agent: { staticDeclarations: manifest.extensions?.agents?.length ?? 0 },
        hook: { staticDeclarations: manifest.extensions?.hooks?.length ?? 0,
          nativeDeclarations: Object.fromEntries(Object.entries(manifest.extensions?.nativeHooks ?? {}).map(([platform, entries]) => [platform, entries.length])) },
        instruction: { staticDeclarations: manifest.extensions?.instructions?.length ?? 0 },
      },
      dynamicComponents: { declared: Boolean(manifest.artifacts), state: manifest.artifacts ? 'unprepared' : 'not-declared',
        kinds: manifest.artifacts ? null : [], names: manifest.artifacts ? null : [], count: manifest.artifacts ? null : 0,
        configKeys: manifest.artifacts?.configKeys ?? [], scopes: manifest.artifacts ? manifest.artifacts.scopes ?? ['user', 'project'] : [] },
      invocationPolicy: { declarations: manifest.extensions?.permissions?.length ?? 0 },
      ...(manifest.command ? { command: { mode: manifest.command.mode, runtimeConfigScope: manifest.command.runtimeConfig?.scope ?? null,
        ...(manifest.command.mode === 'static' ? { routes: manifest.command.routes } : { refreshKeys: manifest.command.refreshKeys }) } } : {}),
      config: { available: Boolean(manifest.config), schemaCommand: ['aw', 'plugin', 'config', 'schema', pluginId] } } satisfies PluginShowData & Record<string, unknown>,
    { diagnostics: localized?.warnings });
  } catch { return queryFailure(command, 'pluginManifestUnavailable'); }
}

function statusInventory(status: RecoveryStatus, report: ReturnType<typeof evaluateObservedStatus>): StatusInventoryEntry[] {
  const inventory = new Map<string, StatusInventoryEntry>();
  for (const root of report.rootSummaries) {
    const sources = status.inventory?.filter(({ pluginId }) => pluginId === root.pluginId) ?? [];
    const source = sources.find(({ sourceState }) => sourceState !== 'ready') ?? sources[0];
    const previous = inventory.get(root.pluginId);
    const blockerCodes = [...new Set([
      ...previous?.blockerCodes ?? [], ...sources.flatMap((entry) => entry.blockers.map(({ code }) => code)),
      ...root.blockerCodes,
    ])];
    inventory.set(root.pluginId, { pluginId: root.pluginId, sourceId: source?.source ?? parsePluginId(root.pluginId).sourceId!,
      sourceState: source?.sourceState ?? 'ready', blockerCodes, targetResults: [] });
  }
  for (const target of report.selectedTargets) {
    const { pluginId } = target;
    const entry = inventory.get(pluginId);
    if (entry) {
      entry.targetResults.push(target);
      entry.blockerCodes = [...new Set([...entry.blockerCodes, ...target.blockerCodes])];
    } else {
      inventory.set(pluginId, { pluginId, sourceId: parsePluginId(pluginId).sourceId!, sourceState: 'ready',
        blockerCodes: [...target.blockerCodes], targetResults: [target] });
    }
  }
  return [...inventory.values()];
}

function projectStatusPolicy(preferences: PreferencesObservation) {
  return { state: preferences.state, targets: preferences.state === 'valid' ? preferences.value.targets : preferences.state === 'absent' ? [] : null,
    exclusions: preferences.state === 'valid' ? preferences.value.exclusions.map(({ plugin, target }) => ({ pluginId: plugin, target }))
      : preferences.state === 'absent' ? [] : null };
}

async function readStatusDeclarations(location: { cwd: string; env: NodeJS.ProcessEnv }, scopes: readonly Scope[]) {
  return Promise.all(scopes.map(async (scope) => {
    const observation = await observeIntent({ ...location, scope });
    return { scope, state: observation.state,
      roots: observation.state === 'valid' ? observation.value.roots.map((root) => root.pluginId) : observation.state === 'absent' ? [] : null };
  }));
}

async function residualConfigs(location: { cwd: string; env: NodeJS.ProcessEnv }, plugins: string[],
  protectedIds: Set<string>, scope: CatalogPreparationReadScope): Promise<ResidualConfigEntry[]> {
  const options = { ...location, scope: 'user' as const };
  const identities = (await listNamespacedPluginConfigStoreIdentities(options))
    .filter(({ pluginId }) => !protectedIds.has(pluginId) && matchesStatusPlugin(pluginId, plugins));
  if (!identities.length) return [];
  const catalog = await scope.resolveManifestOnly({ sourceIds: [...new Set(identities.map(item => item.sourceId))] })
    .catch(() => undefined);
  const entries: ResidualConfigEntry[] = [];
  for (const identity of identities) {
    const { sourceId, pluginName } = identity;
    try {
      const saved = await readNamespacedPluginConfigStoreIdentity({ ...options, sourceId, pluginName });
      if (!saved) continue;
      const { store, binding } = saved;
      const source = catalog?.sources.find(item => item.sourceId === sourceId)?.resolution;
      const plugin = source?.sourceIdentity === binding.sourceIdentity
        ? await CatalogPreparationReadScope.readConfigPluginManifest(scope, source, pluginName).catch(() => undefined)
        : undefined;
      const config = plugin?.manifest.config;
      const layers: ResidualConfigEntry['layers'] = [];
      let hasSensitive = false;
      for (const layer of ['common', ...PLATFORM_TARGETS] as const) {
        const platform = layer === 'common' ? undefined : layer;
        const keys = Object.keys((platform ? store.platforms?.[platform] : store.common) ?? {});
        if (!keys.length) continue;
        layers.push(layer);
        const fields = config && selectPluginConfigLayer(config, platform).fields;
        // Retired schemas and unknown keys cannot establish that values are safe to display.
        if (keys.some(key => !fields?.[key] || fields[key].sensitive)) hasSensitive = true;
      }
      entries.push({ ...identity, layers, hasSensitive, configState: 'valid' });
    } catch {
      entries.push({ ...identity, layers: [], hasSensitive: true, configState: 'invalid' });
    }
  }
  return entries;
}

export async function runPublicPluginStatus(plugins: string[], options: PublicPluginQueryOptions, input: CommandExecutionContextInput = {}): Promise<CommandResult> {
  const command = 'plugin.status';
  if (options.context !== undefined && !['user', 'project'].includes(options.context)) return invalid(command, 'context', 'Expected user or project.');
  let filters: AgentId[] | undefined;
  try {
    if (options.targets ?? options.target) filters = normalizeAgents((options.targets ?? options.target)!);
    for (const plugin of plugins) parsePluginId(plugin);
  } catch { return invalid(command, 'target', 'Invalid plugin selector or target.'); }

  const context = createCommandExecutionContext({ ...input, env: options.env ?? input.env, interactive: false });
  try {
    const work = await resolveWorkContext({ cwd: options.cwd, context: options.context as Scope | undefined });
    const location = { cwd: work.projectRoot ?? options.cwd, env: context.env };
    const readPreferences = () => observePreferences({ ...location, scope: 'user' });
    const phaseTargets = options.observeNative ? filters ?? projectStatusPolicy(await readPreferences()).targets ?? [] : [];
    const scopeCoverage = { scopes: work.scopes, currentProject: work.context === 'project', otherProjects: 'unobserved' as const };
    const selectionFor = (targets: readonly AgentId[]) => ({ plugins, targets: filters ?? targets,
      targetOrigin: filters ? 'argument' : targets.length ? 'preference' : 'none' });
    const catalogReadScope = new CatalogPreparationReadScope({ env: context.env, signal: context.signal });
    let status: RecoveryStatus;
    try {
      status = await withCliPhase(context.reporter, phaseTargets.includes('opencode')
        ? 'observe-opencode' : 'inspect-plugins', () => readRecoveryStatus({
        ...location, context: work.context, cliVersion: options.cliVersion, nativeCliRunner: context.nativeCliRunner,
        observeNative: options.observeNative, plugins, targets: filters, debugLogger: context.debugLogger, signal: context.signal,
        catalogReadScope,
      }), { failed: (result) => !result.ok });
    } catch (error) {
      const [preferences, declarations] = await Promise.all([readPreferences(), readStatusDeclarations(location, work.scopes)]);
      const targetPolicy = projectStatusPolicy(preferences);
      const selection = selectionFor(targetPolicy.targets ?? []);
      const state = declarations.find(({ roots }) => roots === null)?.state ?? (declarations.some((item) => item.state === 'valid') ? 'valid' : 'absent');
      const diagnostics = [publicDiagnostic(failureCode(error, 'statusUnavailable'))];
      return commandResult(command, { schemaVersion: 3, context: work.context, requirements: { state, declarations }, targetPolicy, selection,
        inventory: null, extraObserved: [], residualConfigs: [], dependencyInstallations: [], coverage: { ...scopeCoverage, native: false, portable: false, requestComplete: false },
        targetCounts: countStatusTargets([]), rootCounts: countStatusRoots([]), allSatisfied: null, inSync: null } satisfies PluginStatusData & Record<string, unknown>,
      { status: 'blocked', diagnostics, nextActions: projectPublicNextAction(deriveStatusRecoveryFrontier({ rootResults: [], diagnostics })) });
    }

    const declarations = status.requirementDeclarations ?? await readStatusDeclarations(location, work.scopes);
    const targetPolicy = projectStatusPolicy(status.preferences ?? await readPreferences());
    const selection = selectionFor(status.selection.agents);
    const report = evaluateObservedStatus(status, { plugins, targets: filters });
    const { dependencyInstallations } = report;
    const protectedIds = new Set([...declarations.flatMap(item => item.roots ?? []),
      ...dependencyInstallations.map(item => item.pluginId)]);
    const residual = declarations.some(item => item.roots === null) ? []
      : await residualConfigs(location, plugins, protectedIds, catalogReadScope).catch(() => null);
    const inventory = declarations.some(({ roots }) => roots === null) || status.inventory === null || !status.boundGraph
      ? null : statusInventory(status, report);
    const commandPlugins: CommandPluginStatusEntry[] = (status.commandPlugins ?? []).filter(({ pluginId }) => matchesStatusPlugin(pluginId, plugins))
      .map(({ pluginId, state, required, package: view, expectedVersion }) => ({
        pluginId, kind: 'command' as const, state, scope: 'user' as const, required, expectedVersion,
        ...(view ? { packageId: view.packageId, revision: view.revision, installedVersion: view.pluginVersion,
          subcommands: view.subcommands, hasFallback: view.hasFallback, contracts: view.contracts,
          runtimeConfigScope: view.runtimeConfigScope, availability: view.availability } : {}),
        retained: Boolean(view && !required),
      }));
    const selectedExtra = status.extraObserved.filter(({ pluginId, agent }) =>
      matchesStatusPlugin(pluginId, plugins) && (!filters || agent !== null && filters.includes(agent)));
    const extraObserved = selectedExtra.map(({ pluginId, agent, scope, delivery, observation, content, blockers, ...evidence }) => ({
      pluginId, target: agent, scope, delivery, observation, content: content ?? 'unknown',
      ...(agent ? { assessment: projectProviderAssessment({ ...evidence, pluginId, agent, scope, delivery, observation, content,
        blockers: blockers ?? [], execution: 'not-run', requiredBy: [] }) } : {}),
    }));
    const selectedObservations = new Set(report.selectedTargets.flatMap(({ pluginId, target, requirementScope, own, dependencies, surplusCopies }) => [
      JSON.stringify([target, requirementScope, pluginId]), ...(own ? [JSON.stringify([target, own.physicalScope, pluginId])] : []),
      ...dependencies.flatMap((entry) => entry.kind === 'bound' ? [
        JSON.stringify([target, entry.providerScope, entry.pluginId]), JSON.stringify([target, requirementScope, entry.pluginId]),
      ] : []),
      ...(surplusCopies ?? []).map((copy) => JSON.stringify([target, copy.physicalScope, copy.pluginId])),
    ]));
    const diagnostics = uniqueLifecycleDiagnostics([
      ...residual === null ? [publicDiagnostic('configInventoryUnavailable', undefined, 'warning')] : [],
      ...status.errors.map((error) => publicDiagnostic(error)),
      ...report.diagnostics.map((issue) => publicDiagnostic(issue, issue.subject, issue.severity)),
      ...projectDeploymentNotices((status.scopedObservations ?? []).filter(({ agent, scope, pluginId }) =>
        selectedObservations.has(JSON.stringify([agent, scope, pluginId])))),
      ...selectedExtra.flatMap(({ blockers, pluginId, agent, scope, deploymentObservations }) => [
        ...(blockers ?? []).filter(isConfigDiagnostic).map((entry) => publicDiagnostic(entry,
          entry.subject ?? { pluginId, target: agent ?? undefined, scope })),
        ...(agent === 'opencode' ? (deploymentObservations ?? []).flatMap(({ after }) => after.diagnostics.filter(({ code }) =>
          code.startsWith('opencode') || code === 'nativeObservationSideEffects'
        ).map((entry) => publicDiagnostic(entry, entry.subject, entry.severity))) : []),
      ]),
    ]);
    const configurationBlocked = status.errors.some(({ code }) =>
      ['targetsNotConfigured', 'deploymentPreferencesInvalid', 'deploymentPreferencesUnavailable'].includes(code));
    const requestComplete = inventory !== null && report.requestComplete;
    const incomplete = !requestComplete || inventory.some(({ sourceState }) => sourceState !== 'ready');
    const blocked = report.rootSummaries.some(({ summary }) => summary === 'blocked')
      || report.selectedTargets.some(({ summary }) => summary === 'blocked') || diagnostics.some(({ severity }) => severity === 'error');
    // An excluded or unsupported target still has a conclusive answer when another target is blocked.
    const usable = inventory !== null && report.selectedTargets.some(({ summary }) => summary !== 'blocked' && summary !== 'unconfirmed')
      || extraObserved.some(({ observation, content }) => observation !== 'unknown' && content !== 'conflict');
    return commandResult(command, { schemaVersion: 3, context: work.context, requirements: { state: status.intent.state, declarations },
      targetPolicy, selection, inventory, extraObserved, dependencyInstallations, residualConfigs: residual ?? [], ...(commandPlugins.length ? { commandPlugins } : {}),
      coverage: { ...scopeCoverage, native: status.coverage.native, portable: status.coverage.portable, requestComplete },
      targetCounts: inventory === null ? countStatusTargets([]) : report.targetCounts,
      rootCounts: inventory === null ? countStatusRoots([]) : report.rootCounts,
      allSatisfied: inventory === null ? null : report.allSatisfied, inSync: inventory === null ? null : report.inSync } satisfies PluginStatusData & Record<string, unknown>, {
      status: configurationBlocked ? 'blocked' : incomplete || blocked ? usable ? 'partial' : 'blocked' : 'success',
      diagnostics,
      nextActions: projectPublicNextAction(deriveStatusRecoveryFrontier({ rootResults: report.rootResults, selectedTargets: report.selectedTargets, graph: status.boundGraph,
        diagnostics: [...diagnostics, ...status.errors.filter(issue => issue.code === 'hostConfigInvalid')],
        declaredUserRoots: declarations.find(({ scope }) => scope === 'user')?.roots,
        ...(inventory !== null ? { exclusionRecovery: { complete: !plugins.length && requestComplete,
          declaredProjectRoots: declarations.find(({ scope }) => scope === 'project')?.roots, enabledTargets: targetPolicy.targets ?? [] } } : {}),
      })).concat(
        commandPlugins.flatMap((item) => item.retained && 'packageId' in item && item.packageId ? [{
          kind: 'command' as const,
          argv: ['aw', 'command', 'package', 'remove', item.packageId, ...(item.availability === 'unavailable' ? ['--force'] : [])],
          requiresConfirmation: true, reason: 'Remove the retained command package.',
        }] : [])),
    });
  } catch (error) {
    return queryFailure(command, failureCode(error, 'statusUnavailable'));
  }
}
