import { validSuggestions } from '../../../../cli/src/ui/ui-contract.ts';
import type { ConfigProfileDocumentDto, ConfigProfileLayer, PlatformTarget } from '../../types.ts';
import { extractSuggestionDeps, isRecord, resolveObjectProperties } from './configEngine.ts';
import type { ConfigSchemaField, ConfigSuggestionsResponseData } from './configTypes.ts';

export interface RegisteredProbe {
  fieldPath: string;
  kind: NonNullable<ConfigSuggestionsResponseData['kind']>;
  deps: Record<string, unknown>;
  semanticKey: string;
  providerSnapshotKey: string;
}

export type SuggestionState = 'idle' | 'loading' | 'error' | ConfigSuggestionsResponseData;
type Loader = (probe: RegisteredProbe, signal: AbortSignal, refresh: boolean) => Promise<ConfigSuggestionsResponseData>;
type Registration = { key: string; probe: RegisteredProbe };
type Job = Registration & { controller: AbortController; load: Loader; refresh: boolean };
type Slot = { snapshot: string } & (
  | { state: 'loading'; job: Job }
  | { state: 'error' | ConfigSuggestionsResponseData }
);
export interface ProbeContext {
  pluginId: string;
  platform?: PlatformTarget;
  profile?: ConfigProfileDocumentDto;
  isSensitive?: (plugin: string, layer: ConfigProfileLayer, key: string) => boolean;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item) => isRecord(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
}

function providerSnapshot(provider: string, { profile, platform, isSensitive }: ProbeContext): string {
  const plugin = profile?.plugins[provider];
  if (!plugin) return '';
  function slice(layer: ConfigProfileLayer, set: Record<string, unknown> = {}) {
    return Object.fromEntries(Object.entries(set).filter(([key]) => !isSensitive?.(provider, layer, key)));
  }
  return stableJson([slice('common', plugin.common?.set), platform && slice(platform, plugin.platforms?.[platform]?.set)]);
}

function fieldScope(path: string) {
  // Executor presets exclude the edited row. Model catalogs also include wildcard IDs.
  const [root, row, ...rest] = path.split('.');
  const executor = root === 'subagentCommands' && row
    ? [root, row, ...rest.map(segment => /^\d+$/u.test(segment) ? '*' : segment)] : null;
  return [executor, /(?:^|\.)models\.\d+\.id$/u.test(path)];
}

// The CLI filters candidates against the active field and rejects unsetting required targets.
// Localized labels and preset descriptions do not affect that projection.
function constraints({ type, validation, choices, items }: ConfigSchemaField): unknown {
  return {
    type, validation,
    choices: choices && { allowCustom: choices.allowCustom, values: choices.presets.map(preset => preset.value) },
    items: items && constraints(items),
  };
}

export function collectProbes(fields: Record<string, ConfigSchemaField>, values: Record<string, unknown>, context: ProbeContext) {
  const { pluginId, platform } = context;
  const shared = !platform;
  const snapshots = new Map<string, string>();
  const probes: RegisteredProbe[] = [];
  function visit(field: ConfigSchemaField, fieldPath: string, value: unknown, siblings: Record<string, unknown>) {
    if (field.sensitive || (shared && field.platformOnly)) return;
    const object = isRecord(value) ? value : {};
    const declaration = field.suggestions;
    const properties = resolveObjectProperties(field, object).properties;
    if (declaration && !(shared && declaration.targets?.length && declaration.targets.every(k => properties[k]?.platformOnly))) {
      const { plugin = pluginId, provider, targets, hint, dependsOn } = declaration;
      const providerId = plugin.includes('/') ? plugin : pluginId.split('/')[0] + '/' + plugin;
      const kind = field.type === 'object' || field.type === 'set' ? field.type : 'scalar';
      const deps = extractSuggestionDeps(dependsOn, kind === 'object' ? object : siblings);
      if (!snapshots.has(providerId)) snapshots.set(providerId, providerSnapshot(providerId, context));
      const targetFields = targets?.map(key => {
        const target = properties[key];
        return [key, target && !(shared && target.platformOnly) ? [!!target.required, constraints(target)] : null];
      });
      probes.push({ fieldPath, kind, deps, providerSnapshotKey: snapshots.get(providerId)!,
        semanticKey: stableJson([providerId, provider, constraints(field), targetFields, hint, deps, fieldScope(fieldPath)]) });
    }
    if (field.items && Array.isArray(value)) {
      const item = field.items;
      value.forEach((row, i) => visit(item, fieldPath + '.' + i, row, object));
    } else if (field.properties) {
      for (const [k, prop] of Object.entries(properties)) visit(prop, fieldPath + '.' + k, object[k], object);
    }
  }
  for (const [key, field] of Object.entries(fields)) visit(field, key, values[key], values);
  return probes;
}

export class ConfigSuggestionsController {
  private readonly slots = new Map<string, Slot>();
  private readonly open = new Set<string>();
  private readonly timers = new Map<string, number>();
  private registered = new Map<string, Registration>();
  private queue: Job[] = [];
  private running = 0;
  private layer = '';
  private load?: Loader;

  constructor(private readonly publish: () => void) {}

  register(layer: string, probes: readonly RegisteredProbe[], load: Loader) {
    // Store one shared snapshot string per provider, never serialize a whole provider for each row.
    const next = new Map<string, Registration>();
    const keys = new Set<string>();
    for (const probe of probes) {
      const key = JSON.stringify([layer, probe.semanticKey]);
      const slot = this.slots.get(key);
      if (slot && slot.snapshot !== probe.providerSnapshotKey) this.drop(key);
      next.set(probe.fieldPath, { probe, key });
      keys.add(key);
    }
    const changedLayer = layer !== this.layer;
    let changed = this.registered.size !== next.size;
    for (const [path, entry] of this.registered) {
      const replacement = next.get(path);
      if (entry.key === replacement?.key && entry.probe.providerSnapshotKey === replacement.probe.providerSnapshotKey) continue;
      changed = true;
      this.clearTimer(path);
      // Navigation preserves work for other layers. Another row may still need the original dependency.
      if (!keys.has(entry.key) && (!changedLayer || this.slots.get(entry.key)?.state === 'error')) this.drop(entry.key);
      if (!replacement || changedLayer) this.open.delete(path);
      else if (this.open.has(path)) this.timers.set(path, window.setTimeout(() => this.request(path), 350));
    }
    this.layer = layer;
    this.registered = next;
    this.load = load;
    if (changed) this.publish();
  }

  getState(path: string): SuggestionState {
    const entry = this.registered.get(path);
    if (!entry) return 'idle';
    return this.slots.get(entry.key)?.state ?? 'idle';
  }

  private drop(key: string) {
    const slot = this.slots.get(key);
    if (slot?.state === 'loading') slot.job.controller.abort();
    this.slots.delete(key);
  }

  private clearTimer(path: string) {
    window.clearTimeout(this.timers.get(path));
    this.timers.delete(path);
  }

  setOpen(path: string, open: boolean) {
    if (open) this.open.add(path);
    else {
      this.open.delete(path);
      this.clearTimer(path);
    }
  }

  request(path: string, { forceRefresh = false } = {}) {
    const entry = this.registered.get(path);
    if (!entry || !this.load) return;
    this.clearTimer(path);
    const { key, probe } = entry;
    const previous = this.slots.get(key);
    if (previous?.state === 'loading' && previous.job.refresh) return;
    if (!forceRefresh && previous && previous.state !== 'error') return;
    this.drop(key);
    const job = { key, probe, controller: new AbortController(), load: this.load, refresh: forceRefresh };
    this.slots.set(key, { snapshot: probe.providerSnapshotKey, state: 'loading', job });
    this.queue.push(job);
    this.publish();
    this.pump();
  }

  private pump() {
    while (this.running < 2 && this.queue.length) {
      const job = this.queue.shift()!;
      if (!job.controller.signal.aborted) void this.execute(job);
    }
  }

  private async execute({ key, probe, controller: { signal }, load, refresh }: Job) {
    this.running++;
    let state: 'error' | ConfigSuggestionsResponseData = 'error';
    try {
      const data = await load(probe, signal, refresh);
      if (data.kind === probe.kind && validSuggestions(data)) state = data;
    } catch {
      // Transport and CLI errors share the same retryable presentation.
    } finally {
      if (!signal.aborted) {
        this.slots.set(key, { snapshot: probe.providerSnapshotKey, state });
        this.publish();
      }
      this.running--;
      this.pump();
    }
  }

  cancel() {
    for (const key of this.slots.keys()) this.drop(key);
    for (const path of this.timers.keys()) this.clearTimer(path);
    this.open.clear();
    this.queue = [];
  }
}
