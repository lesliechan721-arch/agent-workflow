import { extractSuggestionDeps, isRecord, resolveObjectProperties } from './configEngine.ts';
import type { ConfigSchemaField, ConfigSuggestionsResponseData } from './configTypes.ts';

export interface Probe {
  fieldPath: string;
  deps: Record<string, unknown>;
  draftRevision: number;
}
export type SuggestionState = ConfigSuggestionsResponseData | 'loading' | 'error';
type Loader = (probe: Probe, signal: AbortSignal) => Promise<ConfigSuggestionsResponseData>;
type Job = { key: string; probe: Probe; controller: AbortController; load: Loader };
type Schedule = (run: () => void, delay: number) => () => void;

export function collectProbes(fields: Record<string, ConfigSchemaField>, values: Record<string, unknown>, shared: boolean, draftRevision: number) {
  const probes: Probe[] = [];
  function visit(field: ConfigSchemaField, fieldPath: string, value: unknown, siblings: Record<string, unknown>) {
    if (field.sensitive || (shared && field.platformOnly)) return;
    const object = isRecord(value) ? value : {};
    const declaration = field.suggestions;
    const properties = resolveObjectProperties(field, object).properties;
    if (declaration && !(shared && declaration.targets?.length && declaration.targets.every(k => properties[k]?.platformOnly))) {
      probes.push({ fieldPath, draftRevision, deps: extractSuggestionDeps(declaration.dependsOn, field.type === 'object' ? object : siblings) });
    }
    if (field.items && Array.isArray(value)) {
      const item = field.items;
      value.forEach((row, i) => visit(item, fieldPath + '.' + i, row, object));
    } else if (field.properties && (isRecord(value) || field.required)) {
      for (const [k, prop] of Object.entries(properties)) visit(prop, fieldPath + '.' + k, object[k], object);
    }
  }
  for (const [key, field] of Object.entries(fields)) visit(field, key, values[key], values);
  return probes;
}

const schedule: Schedule = (run, delay) => {
  const timer = window.setTimeout(run, delay);
  return () => window.clearTimeout(timer);
};

export class ConfigSuggestionsController {
  private readonly cache = new Map<string, ConfigSuggestionsResponseData>();
  private readonly current = new Map<string, Job>();
  private queue: Job[] = [];
  private running = 0;
  private layer = '';

  constructor(
    private readonly publish: (key: string, state: SuggestionState) => void,
    private readonly timer: Schedule = schedule,
  ) {}

  key(layer: string, probe: Probe) {
    return JSON.stringify([layer, probe.fieldPath, probe.deps, probe.draftRevision]);
  }

  sync(layer: string, probes: Probe[], load: Loader, refresh?: string) {
    const paths = new Set(probes.map(p => p.fieldPath));
    for (const [path, job] of this.current) {
      if (!paths.has(path) || layer !== this.layer) {
        job.controller.abort();
        this.current.delete(path);
      }
    }
    this.layer = layer;
    for (const probe of probes) {
      const path = probe.fieldPath;
      const key = this.key(layer, probe);
      const previous = this.current.get(path);
      if (previous?.key === key && refresh !== path) continue;
      previous?.controller.abort();
      const controller = new AbortController();
      const job = { probe, key, controller, load };
      this.current.set(path, job);
      const cached = this.cache.get(key);
      if (cached && path !== refresh) {
        this.publish(key, cached);
        continue;
      }
      this.cache.delete(key);
      this.publish(key, 'loading');
      const enqueue = () => {
        this.queue.push(job);
        this.pump();
      };
      if (previous && path !== refresh) {
        controller.signal.addEventListener('abort', this.timer(enqueue, 350), { once: true });
      } else enqueue();
    }
  }

  private pump() {
    while (this.running < 2 && this.queue.length) {
      const job = this.queue.shift()!;
      const { signal } = job.controller;
      if (signal.aborted) continue;
      this.running++;
      void job.load(job.probe, signal).then(data => {
        if (signal.aborted) return;
        this.cache.set(job.key, data);
        this.publish(job.key, data);
      }, () => {
        if (!signal.aborted) this.publish(job.key, 'error');
      }).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  cancel() {
    for (const job of this.current.values()) job.controller.abort();
    this.current.clear();
    this.queue = [];
  }
}
