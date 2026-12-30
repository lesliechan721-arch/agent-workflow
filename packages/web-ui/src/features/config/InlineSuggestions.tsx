import { createContext, useContext, useLayoutEffect, useReducer, useState } from 'react';
import type { ApiClient } from '../../api/apiClient.ts';
import { CustomSelect } from '../../components/CustomSelect.tsx';
import { Icon } from '../../components/Icons.tsx';
import type { ContextQuery, UiLocale } from '../../types.ts';
import { deepEqual } from './configEngine.ts';
import { collectProbes, ConfigSuggestionsController, type ProbeContext, type SuggestionState } from './ConfigSuggestionsController.ts';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigSchemaField, ConfigSuggestionsResponseData, ObjectSuggestionChildItem, ObjectSuggestionItem } from './configTypes.ts';
import styles from './ConfigWorkspace.module.css';

interface Options extends ProbeContext {
  apiClient: ApiClient;
  context: ContextQuery;
  fields: Record<string, ConfigSchemaField>;
  values: Record<string, unknown>;
}

interface SuggestionHandle {
  state: SuggestionState;
  load: (options?: { forceRefresh?: boolean }) => void;
  setOpen: (open: boolean) => void;
}

export const SuggestionsContext = createContext<(path: string) => SuggestionHandle | undefined>(() => undefined);

export function useConfigSuggestions(options: Options | null) {
  const [, publish] = useReducer(n => n + 1, 0);
  const [controller] = useState(() => new ConfigSuggestionsController(publish));
  const probes = options ? collectProbes(options.fields, options.values, options) : [];
  const paths = new Set(probes.map(probe => probe.fieldPath));
  useLayoutEffect(() => () => controller.cancel(), [controller]);
  useLayoutEffect(() => {
    if (!options) return;
    const { apiClient, context, pluginId, platform, profile } = options;
    const layer = JSON.stringify([pluginId, platform, context.context, context.projectRoot, profile?.id]);
    const [source, plugin] = pluginId.split('/');
    controller.register(layer, probes, async ({ fieldPath, deps }, signal, refresh) => {
      const body = { ...context, fieldPath, ...(platform && { platform }), ...(refresh && { refresh }),
        ...(Object.keys(deps).length && { deps }) };
      const response = profile
        ? await apiClient.postProfileSuggestions(profile.id, { ...body, pluginId, draft: profile }, signal)
        : await apiClient.postPluginConfigSuggestions(source, plugin, body, signal);
      const data: ConfigSuggestionsResponseData = response.result.data;
      if (response.exitCode !== 0 || response.result.status !== 'success') throw new Error();
      return data;
    });
  });
  function get(path: string): SuggestionHandle | undefined {
    if (!paths.has(path)) return;
    return {
      state: controller.getState(path),
      load: settings => controller.request(path, settings),
      setOpen: open => controller.setOpen(path, open),
    };
  }
  return { get, invalidate: () => { controller.cancel(); publish(); } };
}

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
  const [open, setOpen] = useState(false);
  const result = useContext(SuggestionsContext)(path);
  const m = getConfigMessages(locale);
  const state = result?.state;
  const items = state && typeof state !== 'string' && (!state.status || state.status === 'ok') ? state.items ?? [] : [];
  let message = !state || state === 'idle' ? undefined : state === 'loading' ? m.suggestLoading : state === 'error' ? m.suggestUnavailable
    : state.status === 'not-applicable' ? m.suggestNotApplicable : state.status === 'no-probe' ? m.suggestNoProbe
      : !items.length ? m.suggestEmpty : undefined;
  const refresh = () => result?.load({ forceRefresh: true });
  const dynamic = result && {
    allowEmptyOpen: true,
    onOpenChange(open: boolean) {
      setOpen(open);
      result.setOpen(open);
      if (open) result.load();
    },
    loading: state === 'loading',
    statusMessage: message,
    retryAction: state === 'error' ? { label: m.btnRetryLoad, onClick: refresh } : undefined,
  };
  let picker;
  if ('onApply' in props) {
    const combos = items.flatMap(item => 'value' in item ? [] : combinations(item));
    if (result || combos.length) picker = <CustomSelect key={path} {...dynamic} size="compact" value="" ariaLabel={m.applyCombo} placeholder={m.applyCombo}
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
    if (result || candidates.length) picker = <CustomSelect key={path} {...dynamic} size="compact" value={String(selected)}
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
    {result && <button type="button" className={styles.textAction} onClick={refresh}
      aria-label={m.suggestRefresh} title={m.suggestRefresh}>
      <Icon name="refresh" size="xs" />
    </button>}
    {message && !(open && dynamic?.statusMessage) && <span role="status">{message}</span>}
  </div>;
}
