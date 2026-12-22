import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiClientError, contextRefToQuery } from '../../api/apiClient.ts';
import type { Diagnostic, PlatformTarget } from '../../types.ts';
import { entityKey } from '../../utils/latestAsyncTask.ts';
import { collectExternalValueRefPlugins } from './configEngine.ts';
import type { LayerData, LayerId } from './configLayers.ts';
import type { ConfigGetData, ConfigObject, ConfigSchemaData } from './configTypes.ts';
import type { ConfigWorkspaceProps } from './ConfigWorkspace.tsx';

type ReadResult = { data: LayerData } | { error: { corrupted: boolean; diagnostics: Diagnostic[]; code: string } };
interface Snapshot {
  key: string;
  agents: PlatformTarget[];
  layers: Partial<Record<LayerId, ReadResult>>;
}
const corrupt = new Set(['configStoreInvalid', 'configStoreCorrupted', 'configInvalid', 'invalidConfig', 'configUnavailable']);

export function useConfigLayers(props: ConfigWorkspaceProps, selected: LayerId) {
  const { pluginId, pluginName, sourceId, apiClient, activeContext, locale, pluginKind, targets } = props;
  const project = activeContext === 'user' ? null : activeContext.projectRoot;
  const context = useMemo(() => contextRefToQuery(activeContext), [project]);
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [external, setExternal] = useState<{ key: string; values: Record<string, ConfigObject> }>();
  const sequence = useRef(0);
  const key = entityKey(pluginId, project, locale, String(revision));
  const active = snapshot?.key === key ? snapshot : undefined;
  const targetIds = targets.filter(t => t.selected).map(t => t.id);
  const targetKey = targetIds.join(',');
  // A failed shared read prevents Agent discovery. Keep the selection for retry.
  const shared = active?.layers.all;
  const result = shared && 'error' in shared ? shared : active?.layers[selected];
  const data = result && 'data' in result ? result.data : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    const seq = ++sequence.current;
    const valid = () => !signal.aborted && seq === sequence.current;
    async function read(id: LayerId): Promise<ReadResult> {
      try {
        const response = await apiClient.getPluginConfig(sourceId, pluginName, context, locale, id === 'all' ? undefined : id, signal);
        const schemaResult = response.schema.result;
        const get = response.get.result;
        const schema: ConfigSchemaData = schemaResult.data;
        const values: ConfigGetData = get.data;
        const fields = schema.fields;
        const entries = values.fields ?? [];
        const damaged = get.diagnostics.some(d => corrupt.has(d.code));
        if (!fields || schemaResult.status !== 'success' || (get.status !== 'success' && (!entries.length || damaged))
          || (damaged && entries.some(e => e.valueState === 'invalid' && e.valid === false))) {
          const diagnostics = [...schemaResult.diagnostics, ...get.diagnostics];
          return { error: { corrupted: damaged, diagnostics, code: diagnostics[0]?.code ?? 'configSchemaUnavailable' } };
        }
        return { data: { id, schema: { ...schema, configurableLayers: values.configurableLayers ?? schema.configurableLayers },
          fields, entries: Object.fromEntries(entries.map(e => [e.key, e])) } };
      } catch (err) {
        const code = err instanceof ApiClientError ? err.code : 'configSchemaUnavailable';
        return { error: { corrupted: corrupt.has(code), code, diagnostics: [] } };
      }
    }
    void (async () => {
      const shared = await read('all');
      if (!valid()) return;
      const agents = pluginKind === 'command' || !('data' in shared) ? [] :
        shared.data.schema.configurableLayers?.filter(id => id !== 'common') ?? targetIds;
      setSnapshot({ key, agents, layers: { all: shared } });
      // Read all configurable layers for the rail and JSON without delaying the shared form.
      const pending = [...agents];
      async function worker() {
        while (valid() && pending.length) {
          const id = pending.shift()!;
          const layer = await read(id);
          if (valid()) setSnapshot(prev => prev?.key === key ? { ...prev, layers: { ...prev.layers, [id]: layer } } : prev);
        }
      }
      await Promise.all([worker(), worker()]);
    })();
    return () => controller.abort();
  }, [key, apiClient, pluginKind, context, sourceId, pluginName, locale, targetKey]);

  const fieldKey = entityKey(pluginId, project, locale, selected) + revision;
  useEffect(() => {
    if (!data) return;
    const controller = new AbortController();
    const { signal } = controller;
    for (const plugin of collectExternalValueRefPlugins(data.fields, pluginName)) {
      void apiClient.getPluginConfig(sourceId, plugin, context, locale, selected === 'all' ? undefined : selected, signal)
        .then(res => {
          if (signal.aborted) return;
          const get: ConfigGetData = res.get.result.data;
          const values = Object.fromEntries((get.fields ?? []).filter(f => f.effectiveValue != null).map(f => [f.key, f.effectiveValue]));
          setExternal(prev => ({ key: fieldKey, values: { ...(prev?.key === fieldKey && prev.values), [plugin]: values } }));
        }).catch(() => { /* Static options remain available. */ });
    }
    return () => controller.abort();
  }, [data, fieldKey, pluginName, apiClient, context, locale, selected, sourceId]);

  return { active, context, result, external: external?.key === fieldKey ? external.values : {},
    reload: () => setRevision(n => n + 1) };
}
