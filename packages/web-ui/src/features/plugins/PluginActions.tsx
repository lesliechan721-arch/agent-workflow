import { useEffect, useRef, useState } from 'react';
import { contextRefToQuery, type ApiClient, type ProgressListener } from '../../api/apiClient.ts';
import { PathPopover } from '../../components/PathPopover.tsx';
import { Icon } from '../../components/Icons.tsx';
import { ModalDialog } from '../../components/ModalDialog.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef, CliReceipt, LifecycleData, LifecycleRequest, UiLocale } from '../../types.ts';
import { runWithConcurrencyLimit } from '../../utils/concurrency.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { DisclosureSection } from '../lifecycle/OperationDisclosure.js';
import type { PendingOperationSpec } from '../lifecycle/OperationProgressModal.tsx';
import { pluginLabel } from './PluginsGridView.tsx';
import styles from './PluginWorkspacePage.module.css';

type Location = 'user' | 'project';
interface Props {
  summary: PluginSummaryView;
  summaries: readonly PluginSummaryView[];
  apiClient: ApiClient;
  activeContext: ActiveWorkContextRef;
  project?: string;
  locale: UiLocale;
  location: Location;
  onLocation: (scope: Location) => void;
  onOperation: (op: PendingOperationSpec) => void;
  installNow: boolean;
  busy: boolean;
}

type InspectionProps = Pick<Props, 'summary' | 'apiClient' | 'activeContext' | 'locale'>;

function InspectConfig(props: InspectionProps) {
  const [inspect, setInspect] = useState(false);
  return <>
    <button type="button" className={styles.link} onClick={() => setInspect(true)}>{getMessages(props.locale).inspectConfig}</button>
    {inspect && <ResidualJson {...props} onClose={() => setInspect(false)} />}
  </>;
}

function ResidualJson({ summary, apiClient, activeContext, locale, onClose }: InspectionProps & { onClose: () => void }) {
  const m = getMessages(locale);
  const { residual, item } = summary;
  const [result, setResult] = useState<{ values: object; incomplete: boolean }>();
  useEffect(() => {
    if (!residual) return;
    const controller = new AbortController();
    void runWithConcurrencyLimit(residual.layers, 2, async (layer, signal) => {
      const platform = layer === 'common' ? undefined : layer;
      const { get, schema } = await apiClient.getPluginConfig(item.sourceId, item.name, contextRefToQuery(activeContext), locale, platform, signal);
      const definitions = schema.result.data.fields;
      const entries = get.result.data.fields;
      if (!Array.isArray(entries) || !definitions || typeof definitions !== 'object') return;
      const values = new Map<string, unknown>();
      const fields = new Map(Object.entries(definitions));
      for (const field of entries) {
        const origin = field.storedSourceLayer ?? field.sourceLayer;
        if (origin !== (platform ? 'platform' : 'common') || typeof field.key !== 'string') continue;
        const definition = fields.get(field.key);
        values.set(field.key, !definition || definition.sensitive ? '[redacted]' : field.storedValue ?? field.effectiveValue);
      }
      return Object.fromEntries(values);
    }, controller.signal).then(rows => {
      if (!controller.signal.aborted) setResult({
        incomplete: residual.configState === 'invalid' || rows.some(row => !row.value),
        values: Object.fromEntries(rows.map(row => [row.item, row.value ?? null])),
      });
    });
    return () => controller.abort();
  }, [apiClient, residual, item, activeContext, locale]);
  return <ModalDialog open title={m.configJson} closeLabel={m.close} onClose={onClose}>
    <strong>{summary.displayName}</strong>
    {!result ? <p role="status">{m.loadingPlugins}</p> : <>
      {result.incomplete && <p role="alert">{m.configUnavailable}</p>}
      <pre className={styles.json}>{JSON.stringify(result.values, null, 2)}</pre>
    </>}
  </ModalDialog>;
}

// Output-only removal and config purge are distinct CLI operations. Preview every step
// before authorizing any write, and never purge after an unsuccessful removal.
async function cleanResidue(api: ApiClient, summary: PluginSummaryView, activeContext: ActiveWorkContextRef,
  erase: boolean, signal: AbortSignal, progress?: ProgressListener): Promise<CliReceipt<LifecycleData>> {
  const ctx = contextRefToQuery(activeContext);
  const { item, extra, kind } = summary;
  const steps: LifecycleRequest[] = [];
  for (const scope of ['user', 'project'] as const) {
    const targets = [...new Set(extra.flatMap(r => r.target && r.scope === scope ? [r.target] : []))];
    const direct = scope === 'user' ? summary.installedInUser : summary.installedInProject;
    const retired = summary.cleanup === 'retired-from-source' && direct;
    const shared = scope === 'user' && kind === 'command';
    if (!retired && !targets.length && !shared) continue;
    steps.push({ ...ctx, action: 'remove', scope, plugins: [item.pluginId],
      ...(!retired ? { only: 'outputs', ...(!shared ? { targets } : {}) } : {}),
      ...(retired && erase && !summary.residual ? { deleteConfig: true } : {}) });
  }
  const receipts: CliReceipt<LifecycleData>[] = [];
  for (const request of steps) {
    signal.throwIfAborted();
    const receipt = progress ? await api.executeLifecycle({ ...request, yes: true }, signal, progress)
      : await api.previewLifecycle(request, signal);
    receipts.push(receipt);
    if (receipt.result.status !== 'success') break;
  }
  if (erase && summary.residual && receipts.every(r => r.result.status === 'success')) {
    signal.throwIfAborted();
    receipts.push(progress ? await api.purgePluginConfig(item.sourceId, item.name, { ...ctx, yes: true }, signal, progress)
      : await api.previewPluginConfigPurge(item.sourceId, item.name, ctx, signal));
  }
  const last = receipts.at(-1);
  if (!last) throw new Error('No managed output');
  if (receipts.length === 1) return last;
  const results = receipts.map(r => r.result);
  return { ...last, result: { ...last.result,
    status: progress && last.result.status !== 'success' ? 'partial' : last.result.status,
    diagnostics: results.flatMap(r => r.diagnostics), nextActions: results.flatMap(r => r.nextActions),
    data: { ...last.result.data,
      rootResults: results.flatMap(r => r.data.rootResults ?? []),
      skippedBlockedTargets: results.flatMap(r => r.data.skippedBlockedTargets ?? []),
      nodeResults: results.flatMap(r => r.data.nodeResults ?? []),
      confirmation: { required: true, provided: !!progress, effects: results.flatMap(r => r.data.confirmation?.effects ?? []) } },
  } };
}

export function PluginActions(props: Props) {
  const { summary, summaries, apiClient, activeContext, project, locale, location, onLocation, onOperation, installNow, busy } = props;
  const { item, displayName, kind, requiredBy, installedAny, installedInUser, installedInProject, cleanup, residual } = summary;
  const opened = useRef(false);
  const m = getMessages(locale);
  const ctx = contextRefToQuery(activeContext);
  const owners = requiredBy.map(id => summaries.find(s => s.item.pluginId === id)?.displayName ?? id).join(locale === 'en' ? ', ' : '、');
  const dependents = summaries.filter(s => s.installedAny && (s.item.dependencies?.includes(item.pluginId)
    || s.targetResults.some(row => row.dependencies?.some(d => d.pluginId === item.pluginId)))).map(s => s.displayName);
  const hasProject = activeContext !== 'user' && kind !== 'command';
  const title = displayName + (item.version ? ' · v' + item.version : '');
  const cleanTitle = cleanup === 'retired-from-source' ? m.cleanRetired : m.cleanOutputs;
  function install(scope: Location) {
    function choice(value: Location, label: string, note: string, disabled: boolean) {
      return <label className={styles.choice}>
        <input type="radio" name="location" value={value} checked={scope === value} disabled={disabled} onChange={() => install(value)} />
        <Icon name={value === 'user' ? 'globe' : 'folder'} />
        <span>{label}<small>{note}</small></span>
      </label>;
    }
    onOperation({ kind: 'lifecycle', level: 'L1', title: owners ? m.singleInstall : m.installTitle, summary: title,
      confirmLabel: m.confirmInstallTitle, request: { ...ctx, action: 'install', scope, plugins: [item.pluginId] },
      content: <>
        {owners && <p className={styles.note}>{m.independentNote.replaceAll('{owners}', owners)}</p>}
        <fieldset className={styles.locations}><legend>{m.selectLocation}</legend>
          {choice('user', m.globalInstall, installedInUser ? m.stateInstalled : m.globalAvailable, installedInUser)}
          {choice('project', m.projectInstall, kind === 'command' ? m.commandPluginNote : !hasProject ? m.selectProject
            : installedInProject ? m.stateInstalled : [project, m.sharedList].filter(Boolean).join(' · '), !hasProject || installedInProject)}
        </fieldset>
        {residual && <p className={styles.note}>{m.reuseConfig}</p>}
      </>,
    });
  }
  useEffect(() => {
    if (installNow && !opened.current && !installedAny && !cleanup && summary.visualState !== 'unknown') {
      opened.current = true;
      install('user');
    }
  }, [installNow]);

  function remove(scope: Location, erase = false) {
    const projectOnly = scope === 'project';
    onOperation({ kind: 'lifecycle', level: 'L1', title: projectOnly ? m.removeFromProject : m.removeFromUser,
      summary: [title, projectOnly ? project || m.scopeProject : m.scopeUser].join(' · '),
      confirmLabel: projectOnly ? m.confirmRemove : m.confirmUninstall, disclosedEffects: ['removeOwnedOutput'],
      request: { ...ctx, action: 'remove', plugins: [item.pluginId], scope, ...(erase ? { deleteConfig: true } : {}) },
      content: <>
        <p>{projectOnly ? m.removeProjectNote : m.uninstallNotice}</p>
        {!!dependents.length && <p className={styles.warning}>{m.upstreamNote} {dependents.join(', ')}</p>}
        <label className="check-row"><input type="checkbox" checked={erase} onChange={e => remove(scope, e.target.checked)} />{m.eraseConfig}</label>
        {erase && <p className={styles.warning}>{m.permanent}</p>}
      </>,
    });
  }
  function clean(erase = false) {
    onOperation({ kind: 'custom', level: 'L1', title: cleanTitle, summary: title, confirmLabel: m.confirmClean,
      disclosedEffects: ['removeOwnedOutput'],
      content: <>
        <p>{m.cleanSafety}</p>
        {residual && <InspectConfig {...props} />}
        {(residual || (cleanup === 'retired-from-source' && installedAny)) &&
          <label className="check-row"><input type="checkbox" checked={erase} onChange={e => clean(e.target.checked)} />{m.eraseResidue}</label>}
        {erase && <p role="alert" className={styles.warning}>{m.permanent}</p>}
        {outputList}
      </>,
      preview: signal => cleanResidue(apiClient, summary, activeContext, erase, signal),
      execute: (_, signal, progress) => cleanResidue(apiClient, summary, activeContext, erase, signal, progress),
    });
  }
  function purge() {
    onOperation({ kind: 'custom', level: 'L2', title: m.purge, summary: title, confirmLabel: m.confirmClean,
      content: <p className={styles.warning}>{m.permanent}</p>,
      preview: signal => apiClient.previewPluginConfigPurge(item.sourceId, item.name, ctx, signal),
      execute: (_, signal, progress) => apiClient.purgePluginConfig(item.sourceId, item.name, { ...ctx, yes: true }, signal, progress),
    });
  }

  function locationButton(value: Location, direct: boolean) {
    const local = value === 'project';
    const disabled = local && !hasProject;
    const automatic = !!owners && summary.targetResults.some(row => row.physicalScope === value);
    const present = direct || automatic;
    return <button type="button" key={value} className={styles.target} aria-pressed={location === value}
      disabled={disabled || (!present && busy)} onClick={() => present ? onLocation(value) : install(value)}>
      <Icon name={local ? 'folder' : 'globe'} size="sm" />{local ? m.scopeProject : m.scopeUser}
      <small>{disabled ? m.selectProject : direct ? m.stateInstalled : automatic ? m.viaDependency : m.stateNotInstalled}</small>
    </button>;
  }
  const outputs = kind === 'command' ? [{ label: summary.commandEntry?.packageId ?? m.packageLabel, path: undefined }] : [
    ...summary.extra.map(r => ({
      label: [r.scope === 'user' ? m.scopeUser : m.scopeProject, r.target && TARGET_DISPLAY_NAMES[r.target][locale]].filter(Boolean).join(' · '),
      path: r.assessment?.deployments?.[0]?.platformObservation?.after.nativeIdentity?.sourceLocation,
    })),
    ...(cleanup === 'retired-from-source' ? summary.targetResults.flatMap(t => t.target ? [{
      label: [t.physicalScope === 'user' ? m.scopeUser : m.scopeProject, TARGET_DISPLAY_NAMES[t.target][locale]].join(' · '),
      path: t.deliveryPath,
    }] : []) : []),
  ];
  const paths = outputs.flatMap(({ label, path }) => path ? [{ label, path }] : []);
  const outputList = <DisclosureSection title={m.residualLocations} count={outputs.length}>
    <ul className={styles.outputs}>{outputs.map(({ label }, i) => <li key={i}>{label}</li>)}</ul>
    {!!paths.length && <PathPopover locale={locale} items={paths} />}
  </DisclosureSection>;
  if (summary.visualState === 'unknown') return <p className={styles.warning} role="alert">{m.noticeStatusUnknown}</p>;
  return <>
    {cleanup ? <div className={styles.installBar}>
      <span className={styles.flag}>{pluginLabel(summary, locale)}</span>
      <button type="button" className="btn btn-primary" disabled={busy} onClick={() => clean()}>{cleanTitle}</button>
    </div> : installedAny ? <div className={styles.installBar}>
      <span className={styles.meta}>{m.installLocations}</span>
      <div role="group" aria-label={m.installLocations} className={styles.targets}>
        {locationButton('user', installedInUser)}
        {kind !== 'command' && locationButton('project', installedInProject)}
      </div>
      <div className={styles.actions}>
        {installedInProject && <button type="button" className="btn btn-danger-quiet" disabled={busy} onClick={() => remove('project')}>{m.removeFromProject}</button>}
        {installedInUser && <button type="button" className="btn btn-danger-quiet" disabled={busy} onClick={() => remove('user')}>{m.removeFromUser}</button>}
        {owners && <button type="button" className="btn btn-soft" disabled={busy} onClick={() => install(location)}>{m.singleInstall}</button>}
        {summary.hasDependencyUpdate && <span className={styles.meta}>{m.dependencyUpdate}</span>}
        {(summary.hasOwnUpdate || summary.hasDependencyUpdate || (kind === 'command' && summary.visualState === 'attention')) &&
          <button type="button" className="btn btn-soft" disabled={busy} onClick={() => onOperation({
            kind: 'lifecycle', title: m.confirmSyncTitle, summary: title, request: { ...ctx, action: 'sync', plugins: [item.pluginId] },
          })}>{summary.hasOwnUpdate ? m.actionUpdate : m.actionSync}</button>}
      </div>
    </div> : <div className={styles.uninstalled}>
      {summary.inCatalog && <button type="button" className="btn btn-primary" disabled={busy} onClick={() => install('user')}>{m.actionInstall}</button>}
      <span className={styles.meta}>{summary.inCatalog ? m.stateNotInstalled : m.unlisted}</span>
    </div>}
    {owners && <p className={styles.note}>{m.dependencyLabel.replace('{owners}', owners)}</p>}
    {residual && <div className={styles.residue}>
      <span>{summary.inCatalog ? m.reuseConfig : m.retainedConfig}</span>
      <InspectConfig {...props} />
      <button type="button" className="btn btn-danger-quiet" disabled={busy} onClick={purge}>{m.purge}</button>
    </div>}
    {cleanup && <section className={styles.section}><h2>{m.residueTitle}</h2>
      <p className={styles.note}>{m.cleanSafety}</p>
      {outputList}
    </section>}
  </>;
}
