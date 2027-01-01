import { useEffect, useId, useRef, useState } from 'react';
import { contextRefToQuery, type ApiClient } from '../../api/apiClient.ts';
import { PathPopover } from '../../components/PathPopover.tsx';
import { Icon } from '../../components/Icons.tsx';
import { humanizeDiagnostic } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import { AiHandoffCard } from '../lifecycle/AiHandoffCard.tsx';
import { HostConfigRecoveryCard } from '../lifecycle/HostConfigRecoveryCard.js';
import { hostConfigFiles } from '../../utils/hostConfig.js';
import type { ActiveWorkContextRef, Diagnostic, PlatformTarget, TargetAvailabilityEntry, UiLocale } from '../../types.ts';
import type { Delivery, PluginSummaryView } from '../../utils/pluginStatus.ts';
import type { PendingOperationSpec } from '../lifecycle/OperationProgressModal.tsx';
import styles from './PluginWorkspacePage.module.css';

interface AgentProps {
  apiClient: ApiClient;
  activeContext: ActiveWorkContextRef;
  enabledTargets?: readonly TargetAvailabilityEntry[];
  locale: UiLocale;
  summary: PluginSummaryView;
  diagnostics: readonly Diagnostic[];
  location: 'user' | 'project';
  onOperation: (op: PendingOperationSpec) => void;
}

export function deliveryVersion(row: Delivery, locale: UiLocale, fallback: string): string {
  const m = getMessages(locale);
  const to = row.expectedVersion || fallback;
  if (!row.installedVersion) return to ? m.targetVersion.replace('{version}', to) : m.unknownVersion;
  return 'v' + row.installedVersion + (row.summary === 'update-available' && to && row.installedVersion !== to ? ' → v' + to : '');
}

function AgentRow({ row, target, diagnostics, apiClient, activeContext, enabledTargets, locale, summary, onOperation }: AgentProps & {
  row: Delivery; target: PlatformTarget;
}) {
  const [menu, setMenu] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const m = getMessages(locale);
  const agent = TARGET_DISPLAY_NAMES[target][locale];
  const ctx = contextRefToQuery(activeContext);
  const { pluginId } = summary.item;
  const place = row.physicalScope === 'user' ? m.scopeUser : m.scopeProject;
  const text = [summary.displayName, agent, place].join(' · ');
  const ready = row.summary === 'ready';
  const excluded = row.summary === 'excluded';
  const repair = { action: m.recover, tone: 'danger', button: 'amber-soft', needsRepair: true };
  const display = {
    ready: { state: m.deliveryReady, action: m.resync, tone: 'ready', button: 'quiet' },
    excluded: { state: m.stateExcluded, action: m.include, tone: 'muted', button: 'accent-soft' },
    'update-available': { state: m.pendingUpdate, action: m.actionUpdate, tone: 'update', button: 'accent-soft' },
    'dependency-update-needed': { state: m.dependencyUpdate, action: m.actionSync, tone: 'muted', button: 'quiet' },
    'not-installed': { state: m.notDelivered, ...repair },
    damaged: { state: m.deliveryDamaged, ...repair },
    'action-required': { state: m.stateNeedsAttention, ...repair },
    blocked: { state: m.stateBlocked, ...repair },
    unconfirmed: { state: m.stateUnconfirmed, ...repair },
    unsupported: { state: m.stateUnsupported, ...repair },
  }[row.summary];
  const { state, action, tone, button } = display;
  const needsRepair = 'needsRepair' in display;
  const files = needsRepair
    ? hostConfigFiles(row.blockerCodes.includes('hostConfigInvalid') ? diagnostics : [], [row])
      .filter(file => file.target === target && (row.requirementScope === 'project' || file.scope === 'user'))
    : [];
  const reason = excluded ? m.excludedReason : row.summary === 'damaged' ? m.damagedReason
    : row.summary === 'not-installed' ? m.missingReason : row.blockerCodes.length
      ? humanizeDiagnostic({ code: row.blockerCodes[0] }, locale).description
      : needsRepair ? m.targetStatusBlockedGeneric : undefined;
  const nonHostConfigCodes = row.blockerCodes.filter(c => c !== 'hostConfigInvalid');
  const canAskAgent = needsRepair && !files.length
    && (nonHostConfigCodes.length > 0 || row.summary === 'blocked' || row.summary === 'action-required' || row.summary === 'unconfirmed');
  const handoffBlockers = canAskAgent
    ? (nonHostConfigCodes.length > 0 ? nonHostConfigCodes : [row.summary === 'unconfirmed' ? 'deliveryStateUnconfirmed' : 'targetFailed'])
      .map((code) => {
        const matched = diagnostics.find((d) =>
          d.code === code
          && (!d.subject?.target || d.subject.target === target)
          && (!d.subject?.pluginId || d.subject.pluginId === pluginId),
        );
        const humanized = humanizeDiagnostic(matched ?? { code }, locale);
        return {
          code,
          reasonCode: matched?.detail?.reasonCode,
          target,
          scope: row.physicalScope,
          pluginIds: [pluginId],
          displayNames: [summary.displayName],
          safePath: matched?.detail?.path ?? row.deliveryPath ?? undefined,
          title: humanized.title,
        };
      })
    : [];

  useEffect(() => {
    if (!menu) return;
    const buttons = Array.from(anchor.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:enabled') ?? []);
    buttons[0]?.focus();
    function outside(event: Event) {
      if (event.target instanceof Node && !anchor.current?.contains(event.target)) setMenu(false);
    }
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setMenu(false);
        trigger.current?.focus();
      } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const index = buttons.findIndex(b => b === document.activeElement);
        const next = index + (event.key === 'ArrowDown' ? 1 : -1);
        buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (next + buttons.length) % buttons.length]?.focus();
      }
    }
    document.addEventListener('keydown', key);
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('keydown', key);
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, [menu]);

  function run(op: PendingOperationSpec) {
    if (menu) trigger.current?.focus();
    setMenu(false);
    onOperation(op);
  }
  function sync(rebuild: boolean) {
    run({ kind: 'lifecycle', title: rebuild ? m.resync : action, summary: text,
      request: { action: 'sync', ...ctx, plugins: [pluginId], targets: [target], ...(rebuild ? { rebuild } : {}) } });
  }
  function setExcluded(action: 'include' | 'exclude') {
    const request = { ...ctx, action, pluginId, target };
    run({ kind: 'custom', title: m[action], level: action === 'include' ? 'L0' : 'L2', summary: text,
      content: action === 'exclude' && <p>{m.excludeNote}</p>,
      confirmLabel: action === 'exclude' ? m.confirmExclude : m.include,
      preview: signal => apiClient.previewTargetExclusion(request, signal),
      execute: (confirmed, signal, progress) => apiClient.executeTargetExclusion(
        { ...request, yes: confirmed || undefined }, signal, progress),
    });
  }

  return <div className={styles.delivery}>
    <div className={styles.info}>
      <span>{agent}</span>
      <span className={styles.flag} data-tone={tone}>{state}</span>
      <span className={styles.version}>{deliveryVersion(row, locale, summary.item.version)}</span>
    </div>
    <div className={styles.deliveryActions}>
      {row.deliveryPath && <PathPopover locale={locale} items={[{ label: agent + ' · ' + place, path: row.deliveryPath }]} />}
      {canAskAgent && (
        <button
          type="button"
          className="btn btn-accent-soft"
          aria-expanded={handoffOpen}
          aria-label={agent + ' · ' + m.handoffAskAgent}
          onClick={() => setHandoffOpen((prev) => !prev)}
        >
          {handoffOpen ? m.handoffHideAgent : m.handoffAskAgent}
        </button>
      )}
      {!files.length && <button type="button" aria-label={agent + ' · ' + action}
        className={'btn btn-' + button}
        onClick={() => excluded ? setExcluded('include') : sync(ready)}>{action}</button>}
      <div className={styles.menuAnchor} ref={anchor}>
        <button type="button" className="icon-btn" aria-label={agent + ' · ' + m.moreActions}
          ref={trigger} aria-haspopup="menu" aria-controls={menu ? menuId : undefined} aria-expanded={menu}
          onClick={() => setMenu(!menu)}><Icon name="more" /></button>
        {menu && <div className={styles.menu} role="menu" id={menuId} aria-label={agent}>
          <button type="button" role="menuitem" disabled={excluded || files.length > 0} onClick={() => sync(true)}>{m.resync}</button>
          <button type="button" role="menuitem" disabled={excluded || row.summary === 'not-installed'} className={styles.danger}
            onClick={() => run({ kind: 'lifecycle', title: m.clearAgent, summary: text, content: <p>{m.keepIntent}</p>,
              confirmLabel: m.confirmClean, request: { action: 'remove', ...ctx, scope: row.physicalScope,
                plugins: [pluginId], only: 'outputs', targets: [target] } })}>{m.clearAgent}</button>
          <button type="button" role="menuitem" onClick={() => setExcluded(excluded ? 'include' : 'exclude')}>
            {excluded ? m.include : m.exclude}
          </button>
        </div>}
      </div>
    </div>
    <div className={styles.deliveryNote}><span>{place}</span>
      {!files.length && (reason || !row.deliveryPath) && <span>{reason || m.deliveryUnknown}</span>}
    </div>
    {files.map(file => <HostConfigRecoveryCard compact key={file.key} file={file} locale={locale}
      activeContext={activeContext} apiClient={apiClient} onOperation={onOperation} />)}
    {canAskAgent && handoffOpen && (
      <AiHandoffCard
        locale={locale}
        mode="unrecoverable"
        context={activeContext !== 'user' ? 'project' : 'user'}
        projectRoot={activeContext !== 'user' ? activeContext.projectRoot : null}
        enabledTargets={enabledTargets}
        blockers={handoffBlockers}
        showBlockerSummary={false}
        compact
      />
    )}
  </div>;
}

export function AgentDeliveries(props: AgentProps) {
  const { summary, locale, location } = props;
  const m = getMessages(locale);
  const rows = summary.targetResults.filter(t => t.target && t.requirementScope === location && t.summary !== 'unsupported');
  const noTargets = summary.blockerCodes.some(code => ['targetsNotConfigured', 'localTargetsRequired', 'noTargetsEnabled'].includes(code));
  if (summary.kind === 'command') return <p className={styles.note}>{m.commandPluginNote}</p>;
  return <section className={styles.section}>
    <h2>{m.deliveryTitle}</h2>
    {rows.length ? rows.map(row => row.target && <AgentRow key={row.target} row={row} target={row.target} {...props} />)
      : <span className={styles.meta}>{!summary.installedAny ? m.deliveryHint : noTargets ? m.targetStatusBlockedNoTargets
        : summary.blockerCodes.length ? m.targetStatusBlockedGeneric : m.targetStatusPendingDetails}</span>}
  </section>;
}
