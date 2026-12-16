import type { Scope } from '../types.js';
import { readCatalogSourcesConfigSnapshot } from '../utils/catalog-sources.js';
import { CatalogPreparationReadScope, resolvePartialCatalogOperationContext, type CatalogOperationContext } from '../utils/catalog-operation-context.js';
import { withAwHomeMutationLock, type AwHomeMutationToken } from '../utils/aw-home-mutation-lock.js';
import { parsePluginId } from '../utils/multi-source-catalog.js';
import { addIntentRoot, calculateIntentDigest, createEmptyIntent, removeIntentRoot, type PluginIntent } from '../intent/intent-codec.js';
import { observeIntent, writeIntent, resolveIntentPath } from '../intent/intent-store.js';
import { observePreferences, selectAgents, resolvePreferencesPath } from '../intent/deployment-preferences.js';
import { describeStrongStateProblem } from '../intent/diagnostics.js';
import type { RecoveryDiagnostic, RecoveryReceipt } from '../recovery/receipt.js';

export interface IntentCommandOptions { scope: Scope; cwd: string; env?: NodeJS.ProcessEnv; token?: AwHomeMutationToken; signal?: AbortSignal;
  onContention?: (status: 'start' | 'done' | 'fail') => void; }
export interface IntentAddResult { changed: boolean; roots: string[]; errors: RecoveryDiagnostic[]; state?: PluginIntent; catalogOperationContext?: CatalogOperationContext }

function exactId(selector: string): string {
  const parsed = parsePluginId(selector);
  if (!parsed.sourceId || `${parsed.sourceId}/${parsed.pluginName}` !== selector) throw new Error('invalidArguments');
  return selector;
}

function diagnostic(code: string): RecoveryDiagnostic {
  const messages: Record<string, string> = {
    invalidArguments: '需要精确的 source/plugin ID。', sourceMissing: '插件来源未在本地配置。',
    sourceActiveUnavailable: '本地 Catalog 来源或 Active 不可用。',
    pluginIntentStateInvalid: '插件声明无效或不可读。',
  };
  return { code, message: messages[code] ?? `声明操作失败：${code}。` };
}

function errorCode(error: unknown, fallback: string): string {
  const code = (error as { code?: unknown })?.code;
  if (typeof code === 'string' && /^[A-Za-z][A-Za-z0-9-]*$/u.test(code)) return code;
  const prefix = error instanceof Error ? error.message.split(':')[0] : '';
  return /^[A-Za-z][A-Za-z0-9-]*$/u.test(prefix) ? prefix : fallback;
}

export function selectsCatalogPluginKind(catalog: CatalogOperationContext, selectors: readonly string[], kind: 'host' | 'command'): boolean {
  const named = selectors.map(parsePluginId);
  return catalog.catalog.sources.some(({ sourceId, resolution }) => resolution?.manifest.entries.some((entry) =>
    (entry.kind ?? 'host') === kind && named.some(({ sourceId: selectedSource, pluginName }) =>
      (!selectedSource || selectedSource === sourceId) && pluginName === entry.name)));
}

export async function assertProjectCommandScope(options: { cwd: string; env?: NodeJS.ProcessEnv; selectors?: readonly string[];
  catalogOperationContext?: CatalogOperationContext; catalogContextMode?: 'pinned' | 'current'; catalogReadScope?: CatalogPreparationReadScope; signal?: AbortSignal }): Promise<void> {
  const intent = await observeIntent({ ...options, scope: 'project' });
  const ids = [...options.selectors ?? [], ...(intent.state === 'valid' ? intent.value.roots.map(({ pluginId }) => pluginId) : [])];
  if (!ids.length) return;
  const configSnapshot = await readCatalogSourcesConfigSnapshot(options.env);
  const sourceIds = ids.some((id) => !id.includes('/')) ? undefined : configSnapshot.config.sources
    .map(({ id }) => id).filter((sourceId) => ids.some((id) => id.startsWith(`${sourceId}/`)));
  const catalog = await resolvePartialCatalogOperationContext({
    env: options.env, sourceIds, configSnapshot, signal: options.signal, base: options.catalogOperationContext,
    baseMode: options.catalogContextMode === 'pinned' ? 'pinned' : 'current',
  }, options.catalogReadScope);
  if (selectsCatalogPluginKind(catalog, ids, 'command')) throw new Error('commandPluginUserScopeOnly');
}

export async function addRequirements(options: IntentCommandOptions & {
  selectors: readonly string[]; dryRun?: boolean; installSelectors?: boolean; catalogOperationContext?: CatalogOperationContext;
  catalogContextMode?: 'pinned' | 'current'; catalogReadScope?: CatalogPreparationReadScope;
}): Promise<IntentAddResult> {
  let roots = [...new Set(options.selectors)];
  let selectors: ReturnType<typeof parsePluginId>[];
  try {
    if (!roots.length) throw new Error('invalidArguments');
    selectors = roots.map((selector) => parsePluginId(options.installSelectors ? selector : exactId(selector)));
  } catch {
    return { changed: false, roots, errors: [diagnostic('invalidArguments')] };
  }
  // Only dry-run candidate previews (e.g. before first-source activation) may opt into pinned mode;
  // actual writes and default callers always validate supplied contexts against current disk Active.
  const baseMode = options.dryRun && options.catalogContextMode === 'pinned' ? 'pinned' : 'current';
  try {
    if (options.scope === 'project') await assertProjectCommandScope({ ...options, catalogContextMode: baseMode });
    const action = async (token?: AwHomeMutationToken) => {
      const current = await observeIntent(options);
      if (current.state !== 'valid' && current.state !== 'absent') {
        return { changed: false, roots, errors: [diagnostic('pluginIntentStateInvalid')] };
      }
      const config = await readCatalogSourcesConfigSnapshot(options.env);
      const short = selectors.some((selector) => !selector.sourceId);
      const sourceIds = short ? config.config.sources.map((source) => source.id)
        : [...new Set(selectors.map((selector) => selector.sourceId!))];
      const configured = new Set(config.config.sources.map((source) => source.id));
      if (sourceIds.some((sourceId) => !configured.has(sourceId))) {
        return { changed: false, roots, errors: [diagnostic('sourceMissing')] };
      }
      const context = await resolvePartialCatalogOperationContext({
        env: options.env, configSnapshot: config, sourceIds, signal: options.signal, base: options.catalogOperationContext, baseMode,
      }, options.catalogReadScope);
      if (short && context.catalog.sources.some((source) => source.error)) {
        return { changed: false, roots, errors: [diagnostic('sourceActiveUnavailable')] };
      }
      const resolved: string[] = [];
      for (const selector of selectors) {
        if (selector.sourceId) { resolved.push(`${selector.sourceId}/${selector.pluginName}`); continue; }
        const matches = context.catalog.sources.filter((source) =>
          source.resolution?.manifest.entries.some((entry) => entry.name === selector.pluginName));
        if (matches.length !== 1) {
          return { changed: false, roots, errors: [diagnostic(matches.length ? 'pluginSelectorAmbiguous' : 'pluginUnavailable')] };
        }
        resolved.push(`${matches[0]!.sourceId}/${selector.pluginName}`);
      }
      roots = [...new Set(resolved)];
      for (const sourceId of new Set(roots.map((root) => root.split('/')[0]!))) {
        const source = context.catalog.sources.find((entry) => entry.sourceId === sourceId)?.resolution;
        if (!source) return { changed: false, roots, errors: [diagnostic('sourceActiveUnavailable')] };
        await CatalogPreparationReadScope.validateEntries(options.catalogReadScope, source);
      }
      let next = current.state === 'valid' ? current.value : createEmptyIntent();
      for (const root of roots) {
        const [sourceId, pluginName] = root.split('/');
        const source = context.catalog.sources.find((entry) => entry.sourceId === sourceId)?.resolution;
        if (!source) return { changed: false, roots, errors: [diagnostic('sourceActiveUnavailable')] };
        const entry = source.manifest.entries.find((entry) => entry.name === pluginName);
        if (entry?.kind === 'command' && options.scope === 'project') return { changed: false, roots, errors: [diagnostic('commandPluginUserScopeOnly')] };
        if (!entry) {
          return { changed: false, roots, errors: [diagnostic('pluginUnavailable')] };
        }
        next = addIntentRoot(next, root, source.logicalIdentity);
      }
      const changed = calculateIntentDigest(next) !== calculateIntentDigest(current.state === 'valid'
        ? current.value : createEmptyIntent());
      if (!changed || options.dryRun) return { changed, roots, errors: [], state: next, catalogOperationContext: context };
      options.signal?.throwIfAborted();
      const saved = await writeIntent({ ...options, token }, next);
      return { changed: saved.changed, roots, errors: [], state: saved.value, catalogOperationContext: context };
    };
    return options.dryRun ? await action(options.token) : await withAwHomeMutationLock({ ...options, action });
  } catch (error) {
    options.signal?.throwIfAborted();
    return { changed: false, roots, errors: [diagnostic(errorCode(error, 'sourceUnavailable'))] };
  }
}

export async function intentReceipt(command: string, options: IntentCommandOptions, result: IntentAddResult,
  preferencesChanged = false): Promise<RecoveryReceipt> {
  const [intent, preferences] = await Promise.all([observeIntent(options), observePreferences(options)]);
  let selection: RecoveryReceipt['selection'];
  try { selection = selectAgents({ preferences }); }
  catch { selection = { agents: [], origin: 'none', preferences: preferences.state }; }
  const roots = intent.state === 'valid' ? intent.value.roots.map((root) => root.pluginId)
    : intent.state === 'absent' ? [] : null;
  const errors = await Promise.all(result.errors.map(async (entry) => {
    if (entry.code === 'pluginIntentStateInvalid'
      && intent.state !== 'absent' && intent.state !== 'valid') {
      return describeStrongStateProblem({ kind: 'intent', scope: options.scope, state: intent.state,
        filePath: await resolveIntentPath(options) });
    }
    if (entry.code === 'deploymentPreferencesInvalid'
      && preferences.state !== 'absent' && preferences.state !== 'valid') {
      return describeStrongStateProblem({ kind: 'preferences', scope: options.scope, state: preferences.state,
        filePath: await resolvePreferencesPath(options) });
    }
    return entry;
  }));
  return {
    schemaVersion: 1, kind: 'aw-recovery', scope: options.scope, command,
    ok: errors.length === 0, intent: { state: intent.state,
      ...('digest' in intent ? { digest: intent.digest } : {}), roots },
    requestedRoots: result.roots, requestedTargets: [], selection, blockers: errors, errors,
    targetResults: [], remainingTargets: [], recoveryActions: errors.length ? ['检查声明和本地 Catalog 状态后重试。'] : [],
    declarationChanged: result.changed, preferencesChanged, configChanged: false, outputsMayHaveChanged: false,
  };
}

export async function intentAdd(options: IntentCommandOptions & { selectors: readonly string[] }): Promise<RecoveryReceipt> {
  return intentReceipt('intent:add', options, await addRequirements(options));
}

export async function intentRemove(options: IntentCommandOptions & {
  selector?: string; selectors?: readonly string[];
}): Promise<RecoveryReceipt> {
  const requested = options.selectors ?? (options.selector ? [options.selector] : []);
  let roots: string[];
  try {
    if (!requested.length) throw new Error('invalidArguments');
    roots = [...new Set(requested.map(exactId))];
  } catch { return intentReceipt('intent:remove', options, { changed: false, roots: [...requested], errors: [diagnostic('invalidArguments')] }); }
  try {
    const saved = await withAwHomeMutationLock({ env: options.env, token: options.token, signal: options.signal, onContention: options.onContention, action: async (token) => {
      const current = await observeIntent(options);
      if (current.state !== 'valid' && current.state !== 'absent') throw new Error('pluginIntentStateInvalid');
      let next = current.state === 'valid' ? current.value : createEmptyIntent();
      for (const root of roots) next = removeIntentRoot(next, root);
      options.signal?.throwIfAborted();
      return writeIntent({ ...options, token }, next);
    } });
    return intentReceipt('intent:remove', options, { changed: saved.changed, roots, errors: [] });
  } catch (error) {
    options.signal?.throwIfAborted();
    return intentReceipt('intent:remove', options, { changed: false, roots, errors: [diagnostic(errorCode(error, 'pluginIntentStateInvalid'))] });
  }
}

export async function intentList(options: IntentCommandOptions): Promise<RecoveryReceipt> {
  const intent = await observeIntent(options);
  return intentReceipt('intent:list', options, { changed: false, roots: intent.state === 'valid'
    ? intent.value.roots.map((root) => root.pluginId) : [], errors: intent.state === 'valid' || intent.state === 'absent'
      ? [] : [diagnostic('pluginIntentStateInvalid')] });
}
