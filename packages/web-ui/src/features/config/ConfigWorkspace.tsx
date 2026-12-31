import { TechnicalDetails } from '../../components/TechnicalDetails.tsx';
import { useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { ApiClient } from '../../api/apiClient.ts';
import { formatOriginalLanguageNote, shouldShowOriginalLanguageNote, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef, TargetAvailabilityEntry, UiLocale } from '../../types.ts';
import { Diagnostics } from '../lifecycle/OperationFeedback.tsx';
import { CollectionSection } from './CollectionSection.tsx';
import { countSectionItems, deriveConfigSections } from './configEngine.ts';
import { ConfigTopLevelFieldControl } from './ConfigFormBody.tsx';
import { ConfigJsonEditor, type JsonChange } from './ConfigJsonEditor.tsx';
import { clearRows, editField, emptyDraft, layerTitle, projectLayer, type Drafts, type Layer, type LayerDraft, type LayerId } from './configLayers.ts';
import { getConfigMessages } from './configMessages.ts';
import { ConfigReceipt, ConfigSaveDiffModal, reviewChanges, type ConfigAction } from './ConfigSaveDiffModal.tsx';
import type { ConfigReceiptBanner } from './configTypes.ts';
import { KvDraftContext, ProvenanceInline, SensitiveFieldRow, type KvDraftStore } from './FieldRenderers.tsx';
import { SuggestionsContext, useConfigSuggestions } from './InlineSuggestions.tsx';
import { createRowIdentityRegistry } from './rowIdentity.ts';
import { MASK } from './structuredDiff.ts';
import { useConfigLayers } from './useConfigLayers.ts';
import styles from './ConfigWorkspace.module.css';

export interface ConfigWorkspaceProps {
  pluginId: string;
  sourceId: string;
  pluginName: string;
  pluginDisplayName: string;
  pluginDisplayNames?: ReadonlyMap<string, string>;
  pluginKind: 'host' | 'command';
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  targets: readonly TargetAvailabilityEntry[];
  onBack: () => void;
  activeProfileName?: string;
  onSaved: () => void;
  onRefreshPlugins: () => Promise<void>;
  onChangeCount?: (count: number) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
  resetSignal?: number;
}

// Locale changes refresh the schemas while the plugin/project session keeps sparse edits.
export function ConfigWorkspace(props: ConfigWorkspaceProps): ReactElement {
  const project = props.activeContext === 'user' ? null : props.activeContext.projectRoot;
  return <ConfigSession key={JSON.stringify([props.pluginId, project, props.resetSignal])} {...props} />;
}

function ConfigSession(props: ConfigWorkspaceProps) {
  const { locale, pluginDisplayName, onChangeCount, onDirtyChange, onBusyChange } = props;
  const m = getConfigMessages(locale);
  const [selected, select] = useState<LayerId>('all');
  const [sectionId, setSection] = useState('');
  const [drafts, setDrafts] = useState<Drafts>({});
  const [rowIdentity] = useState(createRowIdentityRegistry);
  const [revision, resetEditor] = useState(0);
  const [invalid, setInvalid] = useState(false);
  const [validating, validate] = useState(false);
  const [action, setAction] = useState<ConfigAction>();
  const [receipt, setReceipt] = useState<ConfigReceiptBanner>();
  const secrets = useRef(new Map<string, string>());
  const { active, context, result, reload, external } = useConfigLayers(props, selected);
  const agents = active?.agents ?? [];
  const ids: LayerId[] = ['all', ...agents];
  const layers = new Map<LayerId, Layer>();
  for (const id of ids) {
    const read = active?.layers[id];
    if (read && 'data' in read) layers.set(id, projectLayer(read.data, drafts[id] ?? emptyDraft(),
      locale, rowIdentity, layers.get('all')?.patch));
  }
  const current = layers.get(selected);
  const failed = result && 'error' in result ? result.error : undefined;
  const unavailable = active && selected !== 'all' && !agents.includes(selected) && !failed;
  const changed = [...layers.values()].filter(l => l.dirty.size);
  const unread = Object.keys(drafts).filter(id => ![...layers.keys()].some(key => key === id));
  const count = changed.length + unread.length;
  const dirty = count > 0 || invalid;
  const locked = !!action;
  const suggestions = useConfigSuggestions(current ? {
    apiClient: props.apiClient, pluginId: props.pluginId, context, platform: selected === 'all' ? undefined : selected,
    fields: current.fields, values: current.values,
  } : null);

  useEffect(() => {
    onChangeCount?.(Math.max(count, Number(invalid)));
    onDirtyChange?.(dirty);
    if (!dirty) return;
    const guard = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = true; };
    window.addEventListener('beforeunload', guard);
    return () => window.removeEventListener('beforeunload', guard);
  }, [dirty, count, invalid, onChangeCount, onDirtyChange]);
  const busy = locked && !receipt;
  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);
  useEffect(() => () => {
    onDirtyChange?.(false);
    onBusyChange?.(false);
  }, [onDirtyChange, onBusyChange]);

  function update(fn: (draft: LayerDraft) => LayerDraft) {
    if (locked) return;
    setDrafts(prev => {
      const before = prev[selected] ?? emptyDraft();
      const next = fn(before);
      return next === before ? prev : { ...prev, [selected]: next };
    });
  }

  // Once a row or variant disappears, retire its incomplete KV edits as well.
  useEffect(() => {
    const previous = drafts[selected];
    const next = current?.draft;
    if (!next || !previous || (next.rows === previous.rows && next.errors === previous.errors)) return;
    setDrafts(prev => prev[selected] === previous ? { ...prev, [selected]: next } : prev);
  }, [current, drafts, selected]);

  const kv = useMemo<KvDraftStore>(() => ({
    rowIdentity,
    getDraftRows: path => drafts[selected]?.rows[path],
    setDraftRows: (path, rows) => update(draft => {
      if (draft.rows[path] === (rows ?? undefined)) return draft;
      const next = { ...draft.rows };
      if (rows) next[path] = rows;
      else delete next[path];
      return { ...draft, rows: next };
    }),
    setFieldError: (path, error) => update(draft => {
      if (draft.errors[path] === (error ?? undefined)) return draft;
      const errors = { ...draft.errors };
      if (error) errors[path] = error;
      else delete errors[path];
      return { ...draft, errors };
    }),
    clearPrefix: prefix => update(draft => clearRows(draft, prefix)),
  }), [drafts, selected, rowIdentity, locked]);

  function editJson(changes: JsonChange[]) {
    if (locked) return;
    setDrafts(prev => {
      const next = { ...prev };
      for (const { layer, field, value } of changes) {
        const data = layers.get(layer)!;
        const draft = clearRows(next[layer] ?? emptyDraft(), field);
        if (Object.hasOwn(data.fields, field) && data.fields[field]?.sensitive) {
          next[layer] = { ...draft, secrets: { ...draft.secrets, [field]: value === MASK ? { mode: 'keep' } : typeof value === 'string'
            ? { mode: 'set', value } : { mode: data.stored.has(field) ? 'clear' : 'keep' } } };
        } else next[layer] = editField(data, draft, field, value, 'json');
      }
      return next;
    });
  }

  function discard() {
    setDrafts({});
    setReceipt(undefined);
    validate(false);
    setInvalid(false);
    resetEditor(n => n + 1);
  }

  function wipeSecrets() {
    setDrafts(prev => {
      const next = { ...prev };
      for (const id of ids) {
        const draft = prev[id];
        if (draft) next[id] = { ...draft, secrets: Object.fromEntries(
          Object.entries(draft.secrets).filter(([, value]) => value.mode !== 'set')) };
      }
      return next;
    });
  }

  const erroneous = changed.find(layer => Object.keys(layer.validation).length);
  function save(apply: boolean) {
    if (locked || invalid || unread.length || !count) return;
    validate(true);
    if (erroneous) {
      select(erroneous.id);
      const first = Object.keys(erroneous.validation)[0].split('.')[0];
      const { sections } = deriveConfigSections(erroneous.fields, erroneous.schema.presentation, m.sectionGeneral);
      setSection(sections.find(s => s.fieldKeys.includes(first))?.id ?? '');
      return;
    }
    for (const layer of changed) {
      for (const [key, draft] of Object.entries(layer.draft.secrets)) {
        if (draft.mode === 'set') secrets.current.set(layer.id + '.' + key, draft.value);
      }
    }
    setReceipt(undefined);
    setAction(reviewChanges(changed, apply, locale));
  }

  function complete(banner: ConfigReceiptBanner, kind: ConfigAction['kind']) {
    if (banner.savedOk) suggestions.invalidate();
    if (banner.savedOk && kind !== 'apply') {
      discard();
      reload();
      if (kind === 'save') props.onSaved();
    }
    setReceipt(banner);
    if (banner.savedOk) void props.onRefreshPlugins();
  }

  function form(layer: Layer) {
    const { schema, fields, values, entries, draft } = layer;
    const { sections, showTabs } = deriveConfigSections(fields, schema.presentation, m.sectionGeneral);
    const section = sections.find(s => s.id === sectionId) ?? sections[0];
    const validationErrors = validating ? layer.validation : {};
    const isCommonLayer = layer.id === 'all';
    function renderField(key: string) {
      const field = fields[key];
      if (!field) return null;
      const entry = entries[key];
      const isDirty = layer.dirty.has(key);
      const canRestore = layer.stored.has(key) || isDirty;
      const onRestore = () => update(d => editField(layer, clearRows(d, key), key, undefined));
      const control = { fieldKey: key, field, value: values[key], locale, isCommonLayer, validationErrors, localValues: values,
        externalPluginValues: external, availablePlatforms: agents, onSwitchPlatform: select,
        onChange: (v: unknown) => update(d => editField(layer, d, key, v)) };
      if (section.kind === 'collection' && key === section.primaryFieldKey) {
        return <CollectionSection key={key} {...control} entry={entry} isDirty={isDirty}
          canRestore={canRestore} onRestore={onRestore} presentation={schema.presentation} />;
      }
      if (isCommonLayer && field.platformOnly) {
        return <div key={key} className={styles.settingRowStacked}>
          <strong>{field.title ?? key}</strong>
          <div className={styles.platformGate}>
            <p className={styles.platformGateText}>{m.platformOnlyTitle}</p>
            <div className={styles.platformSwitchBtns}>
              {agents.map(id => <button type="button" key={id} className={styles.textAction}
                onClick={() => select(id)}>{m.platformOnlySwitchTo} {TARGET_DISPLAY_NAMES[id][locale]}</button>)}
            </div>
          </div>
        </div>;
      }
      if (field.sensitive) return <SensitiveFieldRow key={key} fieldKey={key} field={field} entry={entry}
        draft={draft.secrets[key] ?? { mode: 'keep' }} isCommonLayer={isCommonLayer} canClear={layer.stored.has(key)}
        error={validationErrors[key]} locale={locale}
        onChange={value => update(d => ({ ...d, secrets: { ...d.secrets, [key]: value } }))} />;
      return <ConfigTopLevelFieldControl key={key} {...control}
        titleExtra={<ProvenanceInline entry={entry} isDirty={isDirty} isCommonLayer={isCommonLayer}
          canRestore={canRestore} locale={locale} onRestore={onRestore} />} />;
    }
    const json = (item: Layer) => ({ id: item.id, title: item.title, fields: item.fields, values: item.jsonValues, removableKeys: item.staleKeys });
    return <ConfigJsonEditor key={selected + revision} current={json(layer)} onEdit={editJson} onInvalid={setInvalid}
      layers={[...layers.values()].map(json)} complete={layers.size === ids.length}
      disabled={locked} locale={locale} actions={layer.stored.size > 0 && resetButton}>
      {shouldShowOriginalLanguageNote(locale, schema.i18n) &&
        <p className="field-hint">{formatOriginalLanguageNote(locale, schema.i18n?.defaultLocale)}</p>}
      {showTabs && <div className={styles.sectionTabs} role="tablist" aria-label={m.breadcrumbConfigure}>
        {sections.map(s => {
          const total = countSectionItems(s, fields, values, isCommonLayer);
          const error = s.fieldKeys.some(k => Object.keys(validationErrors).some(p => p === k || p.startsWith(k + '.')));
          return <button key={s.id} type="button" role="tab" aria-selected={section?.id === s.id}
            className={styles.secTab} onClick={() => setSection(s.id)}>
            {s.title}{total !== null && <span className={styles.tabCount}>{total}</span>}
            {error && <span className="status-dot status-dot-danger" aria-hidden="true" />}
          </button>;
        })}
      </div>}
      <SuggestionsContext.Provider value={suggestions.get}>
        <KvDraftContext.Provider value={kv}>
          <fieldset disabled={locked} className={styles.formFieldset}>
            <div role={showTabs ? 'tabpanel' : undefined} className={styles.settingList}>
              {!Object.keys(fields).length && <p className="field-hint">{isCommonLayer && agents.length ? m.noShared : m.noFields}</p>}
              {section?.fieldKeys.map(renderField)}
              {layer.staleKeys.length > 0 && <section className={styles.stale}>
                <strong>{m.staleTitle}</strong>
                <p className="field-hint">{m.staleHint}</p>
                {layer.staleKeys.map(key => {
                  const clearing = draft.unset.has(key);
                  return <div key={key}>
                    <span><code>{key}</code> · <code>{m.staleMask}</code> · {m.staleReason}</span>
                    <button type="button" className={clearing ? 'btn btn-soft' : 'btn btn-danger-quiet'}
                      onClick={() => update(d => editField(layer, d, key, clearing ? MASK : null))}>
                      {clearing ? m.staleUndo : m.staleClear}
                    </button>
                  </div>;
                })}
              </section>}
            </div>
          </fieldset>
        </KvDraftContext.Provider>
      </SuggestionsContext.Provider>
    </ConfigJsonEditor>;
  }

  const resetButton = <button className="btn btn-quiet" type="button" disabled={dirty || locked}
    onClick={() => { setReceipt(undefined); setAction({ kind: 'reset', layer: selected }); }}>{m.resetLayerBtn}</button>;
  function railButton(id: LayerId) {
    const layer = layers.get(id);
    const status = layer?.dirty.size ? m.pending : id === 'all' ? m.allAgentsOption
      : !layer ? active?.layers[id] ? m.errorSchemaTitle : m.loadingConfig : layer.stored.size ? m.overridden : m.inherited;
    return <button key={id} type="button" className={styles.layer} disabled={locked} aria-pressed={selected === id}
      onClick={() => select(id)}>
      {layerTitle(id, locale)}{!!layer?.dirty.size && <span className="status-dot status-dot-warn" />}
      <small>{status}</small>
    </button>;
  }

  return <section className={styles.wrap} aria-label={pluginDisplayName}>
    {receipt && !action && <div className={styles.receipt}>
      <ConfigReceipt banner={receipt} locale={locale} onDismiss={() => setReceipt(undefined)} onApply={targets => {
        setReceipt(undefined);
        setAction({ kind: 'apply', targets });
      }} />
    </div>}
    <div className={styles.workspace}>
      <nav className={styles.rail} aria-label={m.layers}>
        {railButton('all')}
        {agents.length > 0 && <p>{m.agentLayers}</p>}
        {agents.map(railButton)}
        {props.pluginKind === 'command' && <small>{m.commandPluginLayerNote}</small>}
      </nav>
      <div className={styles.editor}>
        {validating && erroneous && <p role="alert" className={styles.fieldError}>{m.errFixBeforeSave}</p>}
        {unavailable ? <p className="field-hint">{m.noFields}</p>
          : !active || !result ? <p className={styles.loadingCopy}>{m.loadingConfig}</p>
          : failed ? <div className={styles.recoveryBox} role="alert">
            <h2 className={styles.recoveryTitle}>{failed.corrupted ? m.errorCorruptTitle : m.errorSchemaTitle}</h2>
            <p className={styles.recoveryDesc}>{failed.corrupted ? m.errorCorruptDesc : m.errorSchemaDesc}</p>
            <Diagnostics locale={locale} items={failed.diagnostics} />
            <TechnicalDetails locale={locale} value={failed.code} />
            <div className={styles.emptyActions}>
              {failed.corrupted && active.layers[selected] === result && resetButton}
              <button type="button" className="btn btn-soft" onClick={reload}>{m.btnRetryLoad}</button>
              <button type="button" className="btn btn-quiet" onClick={props.onBack}>{m.btnReturn}</button>
            </div>
          </div> : current && form(current)}
      </div>
    </div>
    <footer className={styles.save} role={dirty ? 'region' : undefined} aria-label={dirty ? m.dirtyRegionAria : undefined}>
      <span className={styles.saveSummary}>
        {count ? count === 1 ? m.changedOne : m.changed.replace('{n}', String(count)) : !props.activeProfileName && m.unchanged}
        {props.activeProfileName && <span>{m.activeProfileHint.replace('{name}', () => props.activeProfileName ?? '')}</span>}
      </span>
      <div className={styles.toolbar}>
        {dirty && <button type="button" className="btn btn-quiet" disabled={locked} onClick={discard}>{m.btnDiscard}</button>}
        <button type="button" className="btn btn-soft" disabled={locked || !count || invalid || !!unread.length}
          onClick={() => save(false)}>{m.btnSaveOnly}</button>
        <button type="button" className="btn btn-primary" disabled={locked || !count || invalid || !!unread.length}
          onClick={() => save(true)}>{m.btnSaveAndApply}</button>
      </div>
    </footer>
    {action && <ConfigSaveDiffModal {...props} action={action} secrets={secrets.current}
      onStart={() => { if (action.kind === 'save') wipeSecrets(); setReceipt(undefined); }}
      onComplete={complete} onClose={banner => {
        if (action.kind === 'save') wipeSecrets();
        setAction(undefined);
        setReceipt(banner);
      }} />}
  </section>;
}
