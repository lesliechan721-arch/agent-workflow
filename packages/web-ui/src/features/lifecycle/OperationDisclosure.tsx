import { useState, type ReactNode } from 'react';
import type { ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { CopyButton, TechnicalDetails } from '../../components/TechnicalDetails.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef, Diagnostic, HostConfigRevealFolderRequest, TargetAvailabilityEntry, UiLocale } from '../../types.ts';
import { hostConfigFiles, hostConfigLocation } from '../../utils/hostConfig.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { AiHandoffCard } from './AiHandoffCard.tsx';
import { HostConfigRecoveryCard } from './HostConfigRecoveryCard.tsx';
import type { PendingOperationSpec } from './OperationProgressModal.tsx';
import {
  collectGridAttentionBlockers, type OperationAttentionViewModel, type ResolveIssue, type RootCauseBlocker,
} from './operationAttentionModel.ts';
import styles from './OperationDisclosure.module.css';

export function DisclosureSection({ title, count, children, expanded, onExpandedChange, defaultExpanded = false, warning }: {
  title: string;
  count: number;
  children: ReactNode;
  expanded?: boolean;
  onExpandedChange?: (expanded: boolean) => void;
  defaultExpanded?: boolean;
  warning?: boolean;
}) {
  const [local, setLocal] = useState(defaultExpanded);
  const open = expanded ?? local;
  if (!count) return null;
  return <section className={warning ? styles.attention : styles.section}>
    <button type="button" className={styles.toggle} aria-expanded={open} onClick={() => {
      if (expanded === undefined) setLocal(!open);
      onExpandedChange?.(!open);
    }}>
      {warning && <Icon name="warning" size="sm" />}
      {title}<span className={styles.count}>{count}</span>
      <Icon name={open ? 'chevronDown' : 'chevronRight'} size="sm" />
    </button>
    {open && <div className={styles.content}>{children}</div>}
  </section>;
}

type FolderClient = Pick<ApiClient, 'revealHostConfigFolder'>;

function OpenFolderButton({ apiClient, location, locale }: {
  apiClient: FolderClient;
  location: HostConfigRevealFolderRequest;
  locale: UiLocale;
}) {
  const m = getMessages(locale);
  const [state, setState] = useState<'idle' | 'opening' | 'failed'>('idle');
  async function reveal() {
    setState('opening');
    try {
      const { opened } = await apiClient.revealHostConfigFolder(location);
      setState(opened ? 'idle' : 'failed');
    } catch {
      setState('failed');
    }
  }
  return <>
    <button type="button" className="btn btn-quiet" disabled={state === 'opening'} onClick={() => void reveal()}>
      <Icon name="folder" size="sm" />{m.openContainingFolder}
    </button>
    {state === 'failed' && <span role="status">{m.folderFailed}</span>}
  </>;
}

export function RootCauseBlockerList({ blockers, locale, onResolve, apiClient, activeContext }: {
  blockers: readonly RootCauseBlocker[];
  locale: UiLocale;
  onResolve?: (issue: ResolveIssue) => void;
  apiClient?: FolderClient;
  activeContext?: ActiveWorkContextRef;
}) {
  const m = getMessages(locale);
  return <>{blockers.map(({ id, title, description, issue, affectedCount, affectedLabels, hostConfigFile: file }) => {
    const location = file && activeContext && hostConfigLocation(file, activeContext);
    const action = file ? m.recoverSettings : m.resolveIssue;
    return <section className={styles.blocker} key={id}>
      <div className={styles.row}>
        <strong>{title}</strong>
        {affectedCount > 0 && <span title={affectedLabels.join('\n')}>{m.affectedTargets.replace('{n}', String(affectedCount))}</span>}
      </div>
      <div>{description}</div>
      {(file || onResolve) && <div className={styles.actions}>
        {file && <CopyButton text={file.path} locale={locale} label={m.copyPath} />}
        {apiClient && location && <OpenFolderButton apiClient={apiClient} location={location} locale={locale} />}
        {onResolve && (!file || !activeContext || location) &&
          <button type="button" className="btn btn-amber-soft" aria-label={title + ' · ' + action}
            aria-haspopup={file ? 'dialog' : undefined} onClick={() => onResolve(issue)}>{action}</button>}
      </div>}
    </section>;
  })}</>;
}

type NodeSummary = NonNullable<OperationAttentionViewModel['nodeSummary']>;
type NodeRow = NodeSummary['failed'][number];

function executionLabel({ node, root }: NodeRow, locale: UiLocale) {
  const m = getMessages(locale);
  switch (node.execution) {
    case 'failed': return m.outcomeFailed;
    case 'partial': return m.statePartial;
    case 'not-run': return m.progressSkip;
    case 'applied': return root?.summary === 'unconfirmed' ? m.stateUnconfirmed : m.stateReady;
    case 'no-op':
      switch (root?.summary) {
        case 'blocked': return m.stateBlocked;
        case 'damaged': case 'action-required': return m.stateDamaged;
        case 'excluded': return m.stateExcluded;
        case 'unsupported': return m.stateUnsupported;
        case 'unconfirmed': return m.stateUnconfirmed;
        case 'not-installed': return m.stateNotInstalled;
        case 'update-available': return m.pendingUpdate;
        case 'dependency-update-needed': return m.dependencyUpdate;
        default: return m.stateUpToDate;
      }
  }
}

export function OperationNodeResults({ summary, locale, pluginDisplayNames, failuresOnly = false }: {
  summary?: NodeSummary;
  locale: UiLocale;
  pluginDisplayNames?: ReadonlyMap<string, string>;
  failuresOnly?: boolean;
}) {
  const m = getMessages(locale);
  if (!summary?.total) return null;
  function row(item: NodeRow, index: number) {
    const { node } = item;
    const failed = node.execution === 'failed' || node.execution === 'partial';
    const label = [pluginDisplayNames?.get(node.pluginId) ?? node.pluginId, TARGET_DISPLAY_NAMES[node.target][locale],
      node.scope === 'user' ? m.scopeUser : m.scopeProject].join(' · ');
    return <div key={index} className={styles.row}>
      <span>{label}</span>
      <span className={failed ? styles.failed : undefined}>{executionLabel(item, locale)}</span>
    </div>;
  }
  return <>
    {!!summary.failed.length && <div className={styles.failures}>{summary.failed.map(row)}</div>}
    {!failuresOnly && (
      <DisclosureSection title={m.executionDetails} count={summary.total}>
        {[...summary.failed, ...summary.skipped, ...summary.succeeded].map(row)}
      </DisclosureSection>
    )}
  </>;
}

export function GridAttentionBar({
  summaries, locale, statusDiagnostics = [], statusUnreadable, loadError, onRefreshStatus, onEnableAgents, apiClient, activeContext, enabledTargets, onOperation,
}: {
  summaries: readonly PluginSummaryView[];
  locale: UiLocale;
  statusDiagnostics?: readonly Diagnostic[];
  statusUnreadable?: boolean;
  loadError?: string | null;
  onRefreshStatus?: () => void;
  onEnableAgents?: () => void;
  apiClient: ApiClient;
  activeContext: ActiveWorkContextRef;
  enabledTargets?: readonly TargetAvailabilityEntry[];
  onOperation: (operation: PendingOperationSpec) => void;
}) {
  const m = getMessages(locale);
  const files = hostConfigFiles(statusDiagnostics, summaries.flatMap(s => s.targetResults));
  const blockers = collectGridAttentionBlockers(statusDiagnostics, summaries, locale, statusUnreadable);
  const notice = loadError ? loadError === 'writeInProgress' ? m.errWriteInProgress : m.errRequestFailed
    : statusUnreadable ? m.noticeStatusUnknown : undefined;
  const count = files.length + blockers.length + Number(Boolean(onEnableAgents)) + Number(Boolean(notice && !blockers.length));
  const handoffContext: 'user' | 'project' = activeContext !== 'user' ? 'project' : 'user';
  const projectRoot = activeContext !== 'user' ? activeContext.projectRoot : null;

  return <DisclosureSection title={m.gridAttention} count={count} warning>
    {files.map(file => <HostConfigRecoveryCard key={file.key} file={file} locale={locale} activeContext={activeContext}
      apiClient={apiClient} onOperation={onOperation} compact />)}
    {onEnableAgents && <div className={styles.row}>
      <span>{m.noticeNoTargets}</span>
      <button type="button" className="btn btn-soft" onClick={onEnableAgents}>{m.goAgents}</button>
    </div>}
    {(notice || !!blockers.length) && <div className={styles.row}>
      {notice && <span role="alert">{notice}</span>}
      {onRefreshStatus && <button type="button" className="btn btn-soft" onClick={onRefreshStatus}>{m.refresh}</button>}
    </div>}
    {blockers.length > 0 && (
      <AiHandoffCard
        locale={locale}
        mode="unrecoverable"
        context={handoffContext}
        projectRoot={projectRoot}
        enabledTargets={enabledTargets}
        blockers={blockers.map((b) => ({
          code: b.code,
          reasonCode: b.reasonCode,
          target: b.target,
          scope: b.scope,
          pluginIds: b.affectedPluginIds,
          displayNames: b.affectedDisplayNames,
          safePath: b.safePath,
          title: b.title,
        }))}
        compact
      />
    )}
    {!!statusDiagnostics.length && <TechnicalDetails locale={locale} value={statusDiagnostics} />}
  </DisclosureSection>;
}
