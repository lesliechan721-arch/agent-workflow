import { createContext, useContext, useEffect, useState } from 'react';
import type { ApiClient } from '../../api/apiClient.ts';
import { CustomSelect } from '../../components/CustomSelect.tsx';
import { Icon } from '../../components/Icons.tsx';
import type { ConfigProfileDocumentDto, ContextQuery, PlatformTarget, UiLocale } from '../../types.ts';
import { deepEqual } from './configEngine.ts';
import { collectProbes, ConfigSuggestionsController, type Probe, type SuggestionState } from './ConfigSuggestionsController.ts';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigSchemaField, ConfigSuggestionsResponseData, ObjectSuggestionChildItem, ObjectSuggestionItem } from './configTypes.ts';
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
    return { state: results.get(key) ?? 'loading', refresh: () => sync(path) };
  };
}

export const SuggestionsContext = createContext<ReturnType<typeof useConfigSuggestions>>(() => undefined);

type Props = {
  path: string;
  locale: UiLocale;
  field: ConfigSchemaField;
} & ({
  label: string;
  value: unknown;
  onPick: (value: unknown) => void;
} | {
  onApply: (value: ObjectSuggestionChildItem) => void;
});

function combinations(item: ObjectSuggestionItem): ObjectSuggestionChildItem[] {
  if (!item.children) return [{ ...item, recommended: Boolean(item.recommended) }];
  return item.children.items.map(child => {
    const set = { ...item.set, ...child.set };
    const unset = new Set([...(item.unset ?? []), ...(child.unset ?? [])]);
    for (const key of Object.keys(child.set ?? {})) unset.delete(key);
    for (const key of child.unset ?? []) delete set[key];
    return { title: item.title + ' · ' + child.title, recommended: Boolean(child.recommended), set, unset: [...unset] };
  });
}

function preview(item: ObjectSuggestionChildItem, field: ConfigSchemaField) {
  return Object.entries(item.set ?? {}).map(([key, value]) => {
    const title = field.properties?.[key]?.title ?? key;
    return title + ' · ' + (Array.isArray(value) ? value.join(', ') : String(value));
  }).join(' / ') || undefined;
}

export function InlineSuggestions(props: Props) {
  const { path, field, locale } = props;
  const result = useContext(SuggestionsContext)(path);
  const m = getConfigMessages(locale);
  const state = result?.state;
  const items = state && typeof state !== 'string' && (!state.status || state.status === 'ok') ? state.items ?? [] : [];
  let message = !state ? undefined : state === 'loading' ? m.suggestLoading : state === 'error' ? m.suggestUnavailable
    : state.status === 'not-applicable' ? m.suggestNotApplicable : state.status === 'no-probe' ? m.suggestNoProbe
      : !items.length ? m.suggestEmpty : undefined;
  let picker;
  if ('onApply' in props) {
    const combos = items.flatMap(item => 'value' in item ? [] : combinations(item));
    if (combos.length) picker = <CustomSelect size="compact" value="" ariaLabel={m.applyCombo} placeholder={m.applyCombo}
      options={combos.map((item, i) => ({
        value: String(i), label: item.title, description: preview(item, field),
        badge: item.recommended ? m.suggestRecommended : undefined,
      }))}
      onChange={index => props.onApply(combos[Number(index)])} />;
  } else {
    const live = items.filter(item => 'value' in item);
    const choices = field.type === 'set' ? field.items?.choices : field.choices;
    const candidates = live.length ? live : choices?.presets ?? [];
    const { value } = props;
    const selected = candidates.findIndex(item => deepEqual(item.value, value));
    const outside = Array.isArray(value) ? value.some(v => !live.some(item => Array.isArray(item.value)
      ? item.value.includes(v) : deepEqual(item.value, v))) : value != null && value !== '' && selected < 0;
    if (live.length && outside) message = m.suggestOutside;
    const title = field.suggestions ? field.suggestions.title ?? m.suggestBtn : m.presetValues;
    if (candidates.length) picker = <CustomSelect size="compact" value={String(selected)}
      placeholder={title} ariaLabel={props.label + ' · ' + title}
      options={candidates.map((item, i) => {
        const option = { value: String(i), label: item.title };
        if (!live.length) return { ...option, description: item.description };
        const valueText = String(item.value);
        return {
          ...option,
          badge: item.recommended ? m.suggestRecommended : undefined,
          ...(valueText !== item.title && { description: valueText, descriptionTone: 'mono' as const }),
        };
      })}
      onChange={index => props.onPick(candidates[Number(index)].value)} />;
  }
  if (!picker && !result) return null;
  return <div className={styles.recommend}>
    {picker}
    {result && <button type="button" className={styles.textAction} onClick={result.refresh}
      aria-label={m.suggestRefresh} title={m.suggestRefresh}>
      <Icon name="refresh" size="xs" />
    </button>}
    {message && <span role="status">{message}</span>}
  </div>;
}
