import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiClientError, contextRefToQuery } from '../../api/apiClient.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { CliReceipt, Confirmation, OperationProgressFrame, PlatformTarget, UiLocale } from '../../types.ts';
import { recordProgress } from '../lifecycle/OperationProgressView.tsx';
import { Diagnostics, TechnicalDetails } from '../lifecycle/OperationFeedback.tsx';
import { OperationProgressDialog } from '../lifecycle/OperationProgressModal.tsx';
import op from '../lifecycle/OperationProgressModal.module.css';
import { buildStructuredDiffNodes, ConfigDiffView } from './ConfigDiffView.tsx';
import { displayScalar, type ConfigDiffChange } from './structuredDiff.ts';
import { buildReceiptBanner, needsConfirmation } from './configEngine.ts';
import { layerTitle, redactedLayers, type Layer, type LayerId } from './configLayers.ts';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigMutationData, ConfigReceiptBanner } from './configTypes.ts';
import type { ConfigWorkspaceProps } from './ConfigWorkspace.tsx';
import styles from './ConfigWorkspace.module.css';

function reviewLayer(layer: Layer, locale: UiLocale) {
  const m = getConfigMessages(locale);
  const notes: string[] = [];
  const changes = layer.patch.dirtyKeys.flatMap((key): ConfigDiffChange | [] => {
    if (!Object.hasOwn(layer.fields, key)) {
      notes.push(m.staleDiff + ' · ' + key);
      return [];
    }
    const field = layer.fields[key];
    const oldValue = layer.original[key];
    const unset = layer.patch.unset.includes(key);
    const fallback = layer.fallbacks[key];
    const newValue = unset ? fallback?.effectiveValue : layer.patch.set[key];
    const op = unset ? 'unset' : oldValue == null ? 'add' : 'change';
    let fallbackNote: string | undefined;
    if (unset) {
      const source = fallback?.sourceLayer === 'common' ? m.fromShared : m.fromDefault;
      switch (fallback?.state) {
        case 'invalid': fallbackNote = m.fallbackInvalid; break;
        case 'missing': fallbackNote = m.originUnset; break;
        case 'valid':
          fallbackNote = field.sensitive || typeof newValue === 'object' ? source
            : source + ': ' + displayScalar(newValue, field, locale);
          break;
        default: fallbackNote = m.unknownFallback;
      }
    } else if (!layer.stored.has(key) && layer.id !== 'all') fallbackNote = m.added;
    if (fallbackNote && (field.type === 'object' || field.type === 'array' || field.type === 'set')) {
      notes.push((field.title ?? key) + ' · ' + fallbackNote);
    }
    return { key, field, op, oldValue, newValue, fallbackNote };
  });
  return { id: layer.id, nodes: buildStructuredDiffNodes(changes, locale), notes };
}

// Keep only the redacted review after submission, including when CLI requests a fresh confirmation.
export function reviewChanges(changed: Layer[], apply: boolean, locale: UiLocale) {
  return {
    kind: 'save' as const, apply, layers: redactedLayers(changed),
    groups: changed.map(layer => reviewLayer(layer, locale)),
  };
}
export type ConfigAction = ReturnType<typeof reviewChanges>
  | { kind: 'reset'; layer: LayerId }
  | { kind: 'apply'; targets: PlatformTarget[] };

type Phase =
  | { kind: 'preview' }
  | { kind: 'review'; confirmation?: Confirmation | null; retry?: boolean }
  | { kind: 'running'; rows: OperationProgressFrame[] }
  | { kind: 'result'; banner: ConfigReceiptBanner }
  | { kind: 'blocked'; receipt: CliReceipt<ConfigMutationData> }
  | { kind: 'error'; code: string };

export function ConfigReceipt({ banner, locale, onApply, onDismiss }: {
  banner: ConfigReceiptBanner;
  locale: UiLocale;
  onApply: (targets: PlatformTarget[]) => void;
  onDismiss?: () => void;
}) {
  const m = getConfigMessages(locale);
  const titles = { 'saved-applied': m.receiptAppliedAllTitle, 'saved-only': m.receiptSavedOnlyTitle,
    'saved-partial': m.receiptSavedOnlyTitle, 'saved-skipped': m.receiptAppliedSkippedTitle,
    'reset-done': m.resetLayerDone, error: getMessages(locale).outcomeFailed };
  const statuses = { applied: m.agentStateApplied, unconfirmed: m.agentStateUnconfirmed, partial: m.agentStatePartial,
    blocked: m.agentStateBlocked, skipped: m.agentStateSkipped, failed: m.agentStateFailed };
  const retry = banner.kind === 'saved-partial';
  const failed = banner.agents.filter(a => a.status === 'failed' || a.status === 'partial').length;
  const g = getMessages(locale);
  const canApply = retry || banner.kind === 'saved-only';
  return <div role="status">
    <div className={op.impact + (retry ? ' ' + styles.warn : banner.kind === 'error' ? ' ' + op.error : '')}>
      <strong>{banner.message ?? titles[banner.kind]}</strong>
      {banner.kind === 'saved-only' && <p>{m.receiptSavedOnlyDesc}</p>}
      {banner.kind === 'saved-skipped' && <p>{banner.applyReason === 'notRequested' ? m.receiptSkipNotRequested
        : ['noEffectiveConfigChange', 'noConfigChange'].includes(banner.applyReason ?? '') ? m.receiptSkipNoChange
          : m.receiptSkipNoVisibleTarget}</p>}
      {retry && failed > 0 && <strong>{g.progressFailed.replace('{n}', String(failed))}</strong>}
      {retry && <p>{m.receiptSavedRetainedNote}</p>}
      {banner.otherProjectsMayRequireSync && <p>{m.receiptOtherProjectsNote}</p>}
      {(canApply || onDismiss) && <div className={styles.receiptActions}>
        {canApply && <button type="button" className="btn btn-primary"
          onClick={() => onApply(banner.retryableTargets)}>{retry ? failed ? g.outcomeRetryFailed : m.btnRetryApply : m.btnApplyNow}</button>}
        {onDismiss && <button type="button" className={styles.textAction} onClick={onDismiss}>{m.btnDismiss}</button>}
      </div>}
    </div>
    {banner.agents.map(agent => <div key={agent.target} className={op.row}>
      {TARGET_DISPLAY_NAMES[agent.target][locale]} · {statuses[agent.status]}
    </div>)}
    <Diagnostics items={banner.diagnostics} locale={locale} />
    {!!banner.diagnostics.length && <TechnicalDetails value={banner.diagnostics} locale={locale} />}
  </div>;
}

type Props = Pick<ConfigWorkspaceProps, 'apiClient' | 'locale' | 'sourceId' | 'pluginId' | 'pluginName' | 'activeContext' | 'pluginDisplayName' | 'pluginDisplayNames' | 'onRefreshPlugins'> & {
  action: ConfigAction;
  secrets: Map<string, string>;
  onStart: () => void;
  onComplete: (result: ConfigReceiptBanner, kind: ConfigAction['kind']) => void;
  onClose: (banner?: ConfigReceiptBanner) => void;
};

export function ConfigSaveDiffModal({ action, secrets, apiClient, sourceId, pluginId, pluginName, activeContext, pluginDisplayName,
  pluginDisplayNames: allPluginDisplayNames, locale, onStart, onComplete, onClose, onRefreshPlugins }: Props) {
  const m = getConfigMessages(locale);
  const g = getMessages(locale);
  const pluginDisplayNames = useMemo(() => {
    const names = new Map(allPluginDisplayNames);
    names.set(pluginId, pluginDisplayName);
    return names;
  }, [allPluginDisplayNames, pluginId, pluginDisplayName]);
  const [operation, setOperation] = useState(action);
  const [phase, setPhase] = useState<Phase>(action.kind === 'save' && action.apply ? { kind: 'preview' } : { kind: 'review' });
  const [reentered, setReentered] = useState(new Map<string, string>());
  const controller = useRef<AbortController | null>(null);
  const context = contextRefToQuery(activeContext);
  const save = operation.kind === 'save' ? operation : null;
  const credentials = save?.groups.flatMap(group => group.nodes.filter(row =>
    row.kind === 'scalar' && (row.sensitive === 'replace' || row.sensitive === 'add'))
    .map(row => ({ ...row, layer: group.id, id: group.id + '.' + row.key }))) ?? [];
  const retry = phase.kind === 'review' && phase.retry;
  const payload = (inputs: Map<string, string>) => {
    if (!save) throw new Error();
    const layers = structuredClone(save.layers);
    for (const { id, layer, key } of credentials) {
      const target = layer === 'all' ? layers.common : layers.platforms?.[layer];
      if (!target?.set || !inputs.get(id)) throw new Error();
      target.set[key] = inputs.get(id);
    }
    return { ...context, layers, apply: save.apply };
  };

  function fail(err: unknown) {
    setPhase({ kind: 'error', code: err instanceof ApiClientError ? err.code : 'requestFailed' });
  }

  useEffect(() => {
    const request = new AbortController();
    controller.current = request;
    const { signal } = request;
    // The first StrictMode effect may be retired before the request begins.
    void Promise.resolve().then(async () => {
      if (signal.aborted) return;
      if (action.kind === 'apply') return execute(action);
      if (action.kind !== 'save' || !action.apply) return;
      try {
        const receipt = await apiClient.previewPluginConfigPatch(sourceId, pluginName, payload(secrets), signal);
        if (signal.aborted) return;
        if (receipt.result.status !== 'success') {
          setPhase({ kind: 'blocked', receipt });
          secrets.clear();
          onStart();
          return;
        }
        setPhase({ kind: 'review', confirmation: receipt.result.data.confirmation });
      } catch (err) {
        if (!signal.aborted) {
          secrets.clear();
          onStart();
          fail(err);
        }
      }
    });
    return () => request.abort();
  }, [action]);

  async function execute(task: ConfigAction) {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted || phase.kind === 'running') return;
    const yes = phase.kind === 'review' && phase.confirmation?.required ? { yes: true } : {};
    setOperation(task);
    setPhase({ kind: 'running', rows: [] });
    const progress = (frame: OperationProgressFrame) => {
      if (!signal.aborted) setPhase(prev => prev.kind === 'running' ? { ...prev, rows: recordProgress(prev.rows, frame) } : prev);
    };
    try {
      const request = task.kind === 'save'
        ? apiClient.patchPluginConfig(sourceId, pluginName, { ...payload(retry ? reentered : secrets), ...yes }, signal, progress)
        : task.kind === 'reset'
          ? apiClient.resetPluginConfig(sourceId, pluginName, { ...context, yes: true,
            ...(task.layer !== 'all' && { platform: task.layer }) }, signal, progress)
          : apiClient.applyPluginConfig(sourceId, pluginName, { ...context, ...yes,
            ...(task.targets.length && { targets: task.targets }) }, signal, progress);
      secrets.clear();
      setReentered(new Map());
      onStart();
      const receipt = await request;
      if (signal.aborted) return;
      if (receipt.result.status === 'blocked' && needsConfirmation(receipt)) {
        const data: ConfigMutationData = receipt.result.data;
        setPhase({ kind: 'review', confirmation: data.confirmation ?? { required: true, provided: false, effects: [] }, retry: true });
        return;
      }
      const banner = buildReceiptBanner(receipt, task.kind === 'reset' ? 'reset' : task.kind === 'apply' ? 'apply-only'
        : task.apply ? 'save-and-apply' : 'save-only');
      setPhase({ kind: 'result', banner });
      onComplete(banner, task.kind);
    } catch (err) {
      if (!signal.aborted) {
        secrets.clear();
        setReentered(new Map());
        onStart();
        fail(err);
      }
    }
  }

  const title = operation.kind === 'reset' ? m.resetLayerConfirmTitle : save ? m.saveTitle : m.confirmApplyTitle;
  const confirm = operation.kind === 'reset' ? m.resetLayerConfirmAction : save ? save.apply ? m.saveApplyConfirm : m.saveOnlyConfirm : m.confirmApplyAction;
  const result = phase.kind === 'result' ? phase.banner : undefined;
  const close = () => { secrets.clear(); onClose(result); };
  const reviewing = phase.kind === 'review' || phase.kind === 'preview';
  return <OperationProgressDialog locale={locale} title={title} onClose={close}
    pluginDisplayNames={pluginDisplayNames}
    effects={phase.kind === 'review' ? phase.confirmation?.effects : undefined} disclosed={[]}
    details={<>
      {reviewing && save && <TechnicalDetails locale={locale} summary={m.technicalPatch}
        value={{ ...context, layers: save.layers, apply: save.apply }} />}
      {phase.kind === 'review' && phase.confirmation?.effects.length
        ? <TechnicalDetails locale={locale} value={phase.confirmation} /> : null}
    </>}
    checking={phase.kind === 'preview'}
    progress={phase.kind === 'running' ? phase.rows : undefined} progressTitle={pluginDisplayName}
    footer={<>
      <button type="button" className="btn btn-quiet" onClick={close}>{result ? g.outcomeClose : g.cancel}</button>
      {phase.kind === 'error' && phase.code === 'streamDisconnected' &&
        <button type="button" className="btn btn-primary" onClick={() => void onRefreshPlugins().then(close)}>{g.refreshCheck}</button>}
      {phase.kind === 'review' && (operation.kind !== 'apply' || retry) &&
        <button type="button" className={operation.kind === 'reset' ? 'btn btn-danger' : 'btn btn-primary'}
          disabled={!!retry && credentials.some(c => !reentered.get(c.id))}
          onClick={() => void execute(operation)}>{confirm}</button>}
    </>}>
    {reviewing && save && <>
      <div className={op.impact}><strong>{save.apply ? m.btnSaveAndApply : m.btnSaveOnly}</strong><p>{pluginDisplayName}</p></div>
      {save.groups.map(group => <section className={styles.reviewGroup} key={group.id}>
        <h2>{layerTitle(group.id, locale)}</h2>
        {group.nodes.length > 0 && <ConfigDiffView nodes={group.nodes} locale={locale} />}
        {group.notes.map((note, index) => <p className="field-hint" key={index}>{note}</p>)}
      </section>)}
      {retry && credentials.length > 0 && <>
        <p className={op.note}>{m.confirmSensitiveReenterNotice}</p>
        {credentials.map(c => <label className="field" key={c.id}>{layerTitle(c.layer, locale)} · {c.title}
          <input className="input" type="password" autoComplete="new-password" value={reentered.get(c.id) ?? ''}
            onChange={event => setReentered(new Map(reentered).set(c.id, event.target.value))} />
        </label>)}
      </>}
    </>}
    {reviewing && operation.kind === 'reset' && <p>{m.resetLayerConfirmDesc}</p>}
    {phase.kind === 'blocked' && <>
      <p role="alert">{g.confirmBlockedTitle}</p>
      <Diagnostics items={phase.receipt.result.diagnostics} locale={locale} />
      <TechnicalDetails value={phase.receipt} locale={locale} />
    </>}
    {phase.kind === 'error' && <p role="alert" className="inline-error">{phase.code === 'streamDisconnected'
      ? g.streamDisconnected : phase.code === 'writeInProgress' ? g.errWriteInProgress : g.errRequestFailed}</p>}
    {result && <ConfigReceipt locale={locale} banner={result} onApply={targets => void execute({ kind: 'apply', targets })} />}
  </OperationProgressDialog>;
}
