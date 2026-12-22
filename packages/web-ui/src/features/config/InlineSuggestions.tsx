import { createContext, useContext, useEffect, useState } from 'react';
import type { ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import type { ConfigProfileDocumentDto, ContextQuery, PlatformTarget, UiLocale } from '../../types.ts';
import { ConfigIcon } from './ConfigIcons.tsx';
import { collectProbes, ConfigSuggestionsController, type Probe, type SuggestionState } from './ConfigSuggestionsController.ts';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigSchemaField, ConfigSuggestionsResponseData, ObjectSuggestionChildItem, ScalarSuggestionItem } from './configTypes.ts';
import styles from './ConfigWorkspace.module.css';

interface Options {
  apiClient: ApiClient;
  context: ContextQuery;
  pluginId: string;
  platform?: PlatformTarget;
  profile?: ConfigProfileDocumentDto;
  fields: Record<string, ConfigSchemaField>;
  values: Record<string, unknown>;
}

export function useConfigSuggestions(options: Options | null) {
  const [results, setResults] = useState(new Map<string, SuggestionState>());
  const [controller] = useState(() => new ConfigSuggestionsController((key, state) =>
    setResults(prev => new Map(prev).set(key, state))));
  // The editor replaces the immutable document on every edit. Keep a revision
  // across loading gaps without copying the whole draft into every cache key.
  const [draft, setDraft] = useState({ document: options?.profile, revision: 0 });
  if (options && options.profile !== draft.document) {
    setDraft({ document: options.profile, revision: draft.revision + 1 });
  }
  const layer = options && JSON.stringify([options.pluginId, options.platform, options.context, options.profile?.id]);
  const probes = options && collectProbes(options.fields, options.values, !options.platform, draft.revision);

  function sync(refresh?: string) {
    if (!options || !layer || !probes) return;
    const { apiClient, context, pluginId, platform, profile } = options;
    const [source, plugin] = pluginId.split('/');
    controller.sync(layer, probes, async ({ fieldPath, deps }: Probe, signal) => {
      const body = { ...context, fieldPath, ...(platform && { platform }), ...(Object.keys(deps).length && { deps }) };
      const response = profile
        ? await apiClient.postProfileSuggestions(profile.id, { ...body, pluginId, draft: profile }, signal)
        : await apiClient.postPluginConfigSuggestions(source, plugin, body, signal);
      const data: ConfigSuggestionsResponseData = response.result.data;
      if (response.result.status !== 'success' || data.status === 'unavailable') throw new Error();
      return data;
    }, refresh);
  }
  useEffect(() => () => controller.cancel(), [controller]);
  useEffect(() => { sync(); });
  return (path: string) => {
    const probe = probes?.find(p => p.fieldPath === path);
    if (!probe || !layer) return;
    const key = controller.key(layer, probe);
    return { key, state: results.get(key) ?? 'loading', refresh: () => sync(path) };
  };
}

export const SuggestionsContext = createContext<ReturnType<typeof useConfigSuggestions>>(() => undefined);

interface Props {
  path: string;
  locale: UiLocale;
  field: ConfigSchemaField;
  onPick?: (value: ScalarSuggestionItem['value']) => void;
  onApply?: (value: ObjectSuggestionChildItem) => void;
}

export function InlineSuggestions({ path, field, locale, onPick, onApply }: Props) {
  const result = useContext(SuggestionsContext)(path);
  const m = getConfigMessages(locale);
  if (!result || !field.suggestions) return null;
  const { state } = result;
  const items = typeof state === 'string' ? [] : state.items ?? [];
  const message = state === 'loading' ? m.suggestLoading : state === 'error' ? m.suggestUnavailable
    : state.status === 'not-applicable' ? m.suggestNotApplicable : state.status === 'no-probe' ? m.suggestNoProbe
      : !items.length ? m.suggestEmpty : undefined;
  const combos = items.flatMap((item): ObjectSuggestionChildItem[] => {
    if ('value' in item) return [];
    if (!item.children?.items.length) return [item];
    return item.children.items.map(child => {
      const set = { ...item.set, ...child.set };
      const unset = new Set([...(item.unset ?? []), ...(child.unset ?? [])]);
      for (const key of Object.keys(child.set ?? {})) unset.delete(key);
      for (const key of child.unset ?? []) delete set[key];
      return { title: item.title + ' · ' + child.title, description: child.description ?? item.description, set, unset: [...unset] };
    });
  });
  return <div className={styles.recommend}>
    <div className={styles.between}>
      <span><ConfigIcon name="sparkles" size={14} /> {field.suggestions.title ?? m.suggestBtn}</span>
      <button type="button" className={styles.textAction} onClick={result.refresh}>
        <Icon name="refresh" size="xs" />{m.suggestRefresh}
      </button>
    </div>
    {message && <p role="status">{message}</p>}
    {onPick && !!items.length && <div className={styles.choices}>
      {items.map((item, i) => 'value' in item && <button key={i} type="button" className={styles.textAction}
        title={item.description ?? String(item.value)} onClick={() => onPick(item.value)}>{item.title}</button>)}
    </div>}
    {onApply && combos.length > 0 && <Combination key={result.key} items={combos} onApply={onApply} field={field} locale={locale} />}
  </div>;
}

function Combination({ items, onApply, field, locale }: Pick<Props, 'field' | 'locale'> & {
  items: ObjectSuggestionChildItem[];
  onApply: NonNullable<Props['onApply']>;
}) {
  const [index, select] = useState(0);
  const item = items[index] ?? items[0];
  const m = getConfigMessages(locale);
  return <div className={styles.preview}>
    <div className={styles.between}>
      <strong>{m.combo}</strong>
      <div className="segmented">
        {items.map((entry, i) => <button key={i} type="button" className="seg-btn"
          aria-pressed={entry === item} onClick={() => select(i)}>{entry.title}</button>)}
      </div>
    </div>
    {item.description && <p>{item.description}</p>}
    <div className={styles.between}>
      <div>
        {Object.entries(item.set ?? {}).map(([key, value]) =>
          <p key={key}>{field.properties?.[key]?.title ?? key} · {typeof value === 'string' ? value : JSON.stringify(value)}</p>)}
        {item.unset?.map(key => <p key={key}>{m.clearValue} · {field.properties?.[key]?.title ?? key}</p>)}
      </div>
      <button type="button" className="btn btn-primary" onClick={() => onApply(item)}>{m.applyCombo}</button>
    </div>
  </div>;
}
