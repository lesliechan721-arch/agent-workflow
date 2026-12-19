import { useEffect, useId, useRef, useState, type ReactElement } from 'react';

import { ApiClientError, contextRefToQuery, type ApiClient } from '../../api/apiClient.ts';
import { Icon, iconForPlugin } from '../../components/Icons.tsx';
import {
  formatOriginalLanguageNote,
  getMessages,
  shouldShowOriginalLanguageNote,
  TARGET_DISPLAY_NAMES,
} from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef,
  PlatformTarget,
  PluginDetailResponse,
  RootSummaryState,
  UiLocale,
} from '../../types.ts';
import type { PluginStatusMeta, PluginSummaryView } from '../../utils/pluginStatus.ts';
import styles from './PluginDetailDrawer.module.css';

interface PluginDetailDrawerProps {
  summary: PluginSummaryView | null;
  activeContext: ActiveWorkContextRef;
  locale: UiLocale;
  apiClient: ApiClient;
  onClose: () => void;
  onOpenConfig: (summary: PluginSummaryView) => void;
  onInstallScope: (summary: PluginSummaryView, scope: 'user' | 'project') => void;
  onRemoveScope: (summary: PluginSummaryView, scope: 'user' | 'project') => void;
  onUpdate: (summary: PluginSummaryView) => void;
  onRetryTargets: (summary: PluginSummaryView, targets: PlatformTarget[]) => void;
  onCopyText: (text: string) => void;
}

function formatDetailShowDiagnostic(
  meta: PluginStatusMeta | undefined,
  m: ReturnType<typeof getMessages>,
): string | null {
  if (!meta || (meta.status !== 'blocked' && meta.status !== 'failed')) {
    return null;
  }
  const statusText = meta.status === 'blocked' ? m.outcomeBlocked : m.outcomeFailed;
  const diagnostics = meta.diagnostics ?? [];
  const errors = diagnostics.filter((d) => d.severity === 'error');
  const picked = errors.length > 0 ? errors : diagnostics;
  const details = picked
    .map((diag) => {
      const msg = diag.message?.trim();
      const code = diag.code?.trim();
      if (msg && code && !msg.includes(code)) return `${msg} (${code})`;
      return msg || code || '';
    })
    .filter(Boolean)
    .join('; ');
  return details ? `${m.actionDetails} · ${statusText}: ${details}` : `${m.actionDetails} · ${statusText}`;
}

function targetSummaryLabel(summary: RootSummaryState, locale: UiLocale): string {
  const m = getMessages(locale);
  switch (summary) {
    case 'ready':
      return m.stateReady;
    case 'update-available':
    case 'dependency-update-needed':
      return m.stateUpdateAvailable;
    case 'unconfirmed':
      return m.stateUnconfirmed;
    case 'blocked':
      return m.stateBlocked;
    case 'damaged':
    case 'action-required':
      return m.stateDamaged;
    case 'excluded':
      return m.stateExcluded;
    case 'unsupported':
      return m.stateUnsupported;
    case 'not-installed':
    default:
      return m.stateNotInstalled;
  }
}

export function PluginDetailDrawer({
  summary,
  activeContext,
  locale,
  apiClient,
  onClose,
  onOpenConfig,
  onInstallScope,
  onRemoveScope,
  onUpdate,
  onRetryTargets,
  onCopyText,
}: PluginDetailDrawerProps): ReactElement | null {
  const m = getMessages(locale);
  const titleId = useId();
  const panelRef = useRef<HTMLElement | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [detail, setDetail] = useState<PluginDetailResponse | null>(null);
  const [detailShowMeta, setDetailShowMeta] = useState<PluginStatusMeta | undefined>(undefined);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!summary) return;
    openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panelRef.current?.focus();

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      openerRef.current?.focus();
    };
  }, [summary, onClose]);

  useEffect(() => {
    if (!summary) {
      setDetail(null);
      setDetailShowMeta(undefined);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setDetail(null);
    setDetailShowMeta(undefined);
    void apiClient
      .getPluginDetail(
        summary.item.sourceId,
        summary.item.name,
        contextRefToQuery(activeContext),
        locale,
        controller.signal,
      )
      .then((res) => {
        if (controller.signal.aborted) return;
        setDetail(res);
        setDetailShowMeta({
          status: res.show.result.status,
          diagnostics: res.show.result.diagnostics ?? [],
        });
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setDetail(null);
        const code = err instanceof ApiClientError ? err.code : 'requestFailed';
        const msg = code === 'writeInProgress'
          ? getMessages(locale).errWriteInProgress
          : getMessages(locale).errRequestFailed;
        setDetailShowMeta({
          status: 'failed',
          diagnostics: [{ code, severity: 'error', message: msg }],
        });
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [summary, activeContext, locale, apiClient]);

  if (!summary) return null;

  const showData = detail?.show.result.data;
  const showDiagnosticNotice = formatDetailShowDiagnostic(detailShowMeta, m);
  const isCommand = summary.kind === 'command';
  const hasConfig = Boolean(showData?.config?.available);
  const isProjectContext = activeContext !== 'user';
  const fallbackMeta = showData?.i18n ?? summary.item.i18n;
  const description = showData?.description || summary.shortDescription;

  const isStatusUnknown = summary.visualState === 'unknown';
  const scopeText = isStatusUnknown
    ? m.stateStatusUnknown
    : isCommand
      ? m.scopeCommandFixed
      : summary.installedInUser && summary.installedInProject
        ? m.scopeBoth
        : summary.installedInProject
          ? m.scopeProject
          : summary.installedInUser
            ? m.scopeUser
            : m.stateNotInstalled;

  const detailInventoryEntry = detail?.status.result.data.inventory
    ?.find((entry) => entry.pluginId === summary.item.pluginId);
  const targetRows = detailInventoryEntry?.targetResults ?? summary.targetResults;
  const blockerCodes = detailInventoryEntry?.blockerCodes?.length
    ? detailInventoryEntry.blockerCodes
    : summary.blockerCodes;
  const hasRootBlocker =
    !isCommand
    && summary.installedAny
    && (blockerCodes.length > 0 || summary.worstSummary === 'blocked');
  const blockedByNoTargets = blockerCodes.some(
    (code) => code === 'localTargetsRequired' || code === 'targetsNotConfigured' || code === 'noTargetsEnabled',
  );

  return (
    <>
      <div className={styles.backdrop} onClick={onClose} aria-hidden="true" />
      <aside
        ref={panelRef}
        className={styles.panel}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className={styles.top}>
          <button
            type="button"
            className="icon-btn"
            onClick={onClose}
            aria-label={m.closeDrawer}
          >
            <Icon name="close" size="sm" />
          </button>
        </div>

        <div className={styles.scroll}>
          <div className={styles.head}>
            <span className={styles.icon}>
              <Icon name={iconForPlugin(summary.item.name, summary.kind)} size="plugin" />
            </span>
            <div className={styles.titleWrap}>
              <h2 id={titleId} className={styles.title}>
                {summary.displayName}
              </h2>
              <p className={styles.meta}>
                {summary.item.sourceId} · v{summary.item.version}
                {shouldShowOriginalLanguageNote(locale, fallbackMeta)
                  ? ` ${formatOriginalLanguageNote(locale, fallbackMeta?.defaultLocale)}`
                  : ''}
              </p>
            </div>
          </div>

          <p className={styles.copy}>{description}</p>

          {isCommand ? (
            <div className="notice-line">
              <span className="notice-line-text">{m.commandPluginNote}</span>
            </div>
          ) : null}

          {isStatusUnknown ? (
            <div className="notice-line notice-line-warn" role="alert">
              <span className="notice-line-text">{m.noticeStatusUnknown}</span>
            </div>
          ) : null}

          {showDiagnosticNotice ? (
            <div
              className={`notice-line ${detailShowMeta?.status === 'failed' ? 'notice-line-danger' : 'notice-line-warn'}`}
              role="alert"
            >
              <span className="notice-line-main">
                <span className="status-dot status-dot-warn" aria-hidden="true" />
                <span className="notice-line-text">{showDiagnosticNotice}</span>
              </span>
            </div>
          ) : null}

          <div className={styles.actionRow}>
            {!isStatusUnknown && isCommand ? (
              !summary.installedInUser || summary.visualState === 'not-installed' ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => onInstallScope(summary, 'user')}
                >
                  {m.installToUser}
                </button>
              ) : null
            ) : !isStatusUnknown ? (
              <>
                {isProjectContext && !summary.installedInProject ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => onInstallScope(summary, 'project')}
                  >
                    {m.installToProject}
                  </button>
                ) : null}
                {!summary.installedInUser ? (
                  <button
                    type="button"
                    className={isProjectContext ? 'btn btn-soft' : 'btn btn-primary'}
                    onClick={() => onInstallScope(summary, 'user')}
                  >
                    {m.installToUser}
                  </button>
                ) : null}
              </>
            ) : null}

            {summary.visualState === 'update-available' ? (
              <button
                type="button"
                className="btn btn-accent-soft"
                onClick={() => onUpdate(summary)}
              >
                {m.actionUpdate}
              </button>
            ) : null}

            {hasConfig ? (
              <button
                type="button"
                className="btn btn-soft"
                onClick={() => onOpenConfig(summary)}
              >
                <Icon name="settings" size="xs" />
                <span>{m.actionConfigure}</span>
              </button>
            ) : null}
          </div>

          <div className={styles.rows}>
            <div className={styles.row}>
              <span className={styles.rowLabel}>{m.scopeLabel}</span>
              <span className={styles.rowVal}>{scopeText}</span>
            </div>
            <div className={styles.row}>
              <span className={styles.rowLabel}>{m.sourceLabel}</span>
              <span className={styles.rowVal}>{summary.item.sourceId}</span>
            </div>
            <div className={styles.row}>
              <span className={styles.rowLabel}>{m.versionLabel}</span>
              <span className={`${styles.rowVal} tabular`}>v{summary.item.version}</span>
            </div>
            {summary.item.dependencies && summary.item.dependencies.length > 0 ? (
              <div className={styles.row}>
                <span className={styles.rowLabel}>{m.dependenciesLabel}</span>
                <span className={styles.rowVal}>{summary.item.dependencies.join(', ')}</span>
              </div>
            ) : null}
          </div>

          {!isCommand ? (
            <>
              <h3 className={styles.sectionTitle}>{m.targetStatusLabel}</h3>
              {loading && targetRows.length === 0 && !hasRootBlocker ? (
                <p className="field-hint">{m.loadingConsole}</p>
              ) : targetRows.length === 0 ? (
                hasRootBlocker ? (
                  <div className="notice-line notice-line-warn" role="status">
                    <span className="notice-line-text">
                      {blockedByNoTargets ? m.targetStatusBlockedNoTargets : m.targetStatusBlockedGeneric}
                    </span>
                  </div>
                ) : summary.installedAny ? (
                  <p className="field-hint">{m.targetStatusPendingDetails}</p>
                ) : (
                  <p className="field-hint">{m.noTargetStatus}</p>
                )
              ) : (
                <div className={styles.rows}>
                  {targetRows.map((row) => {
                    const targetKey = `${row.requirementScope}:${row.target ?? 'none'}`;
                    const targetName = row.target
                      ? (TARGET_DISPLAY_NAMES[row.target]?.[locale] ?? row.target)
                      : m.allProjects;
                    const stateClass = row.summary === 'blocked' || row.summary === 'damaged'
                      ? styles.stateDanger
                      : row.summary === 'unconfirmed' || row.summary === 'action-required'
                        ? styles.stateWarn
                        : styles.stateMuted;
                    const canRetry = Boolean(
                      row.target
                        && (row.summary === 'damaged'
                          || row.summary === 'not-installed'
                          || row.summary === 'action-required'),
                    );
                    return (
                      <div key={targetKey} className={styles.targetRow}>
                        <span className={styles.targetName}>
                          {targetName}
                          {' · '}
                          <span className={styles.stateMuted}>
                            {row.requirementScope === 'project' ? m.scopeProject : m.scopeUser}
                          </span>
                        </span>
                        <span className={styles.targetRight}>
                          <span className={stateClass}>
                            {targetSummaryLabel(row.summary, locale)}
                          </span>
                          {canRetry && row.target ? (
                            <button
                              type="button"
                              className="btn btn-amber-soft"
                              onClick={() => onRetryTargets(summary, [row.target!])}
                            >
                              {m.actionRetry}
                            </button>
                          ) : null}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          ) : null}

          {summary.installedInProject || summary.installedInUser ? (
            <div className={styles.dangerFooter}>
              {summary.installedInProject && !isCommand ? (
                <>
                  <button
                    type="button"
                    className="btn btn-danger-quiet"
                    onClick={() => onRemoveScope(summary, 'project')}
                  >
                    {m.removeFromProject}
                  </button>
                  <span className="field-hint">{m.removeProjectNote}</span>
                </>
              ) : null}
              {summary.installedInUser ? (
                <button
                  type="button"
                  className="btn btn-danger-quiet"
                  onClick={() => onRemoveScope(summary, 'user')}
                >
                  {m.removeFromUser}
                </button>
              ) : null}
            </div>
          ) : null}

          <details className="quiet-disclosure">
            <summary>
              <Icon name="chevronRight" size="xs" className="chev" />
              <span>{m.techDetails}</span>
            </summary>
            <div className="disclosure-body">
              <dl className={styles.kvList}>
                <dt>ID</dt>
                <dd>{summary.item.pluginId}</dd>
                <dt>{m.versionLabel}</dt>
                <dd>{summary.item.version}</dd>
                <dt>{m.sourceLabel}</dt>
                <dd>{summary.item.sourceId}</dd>
              </dl>
            </div>
          </details>

          {detail?.commands && detail.commands.length > 0 ? (
            <details className="quiet-disclosure">
              <summary>
                <Icon name="chevronRight" size="xs" className="chev" />
                <span>{m.cliCommandsTitle}</span>
              </summary>
              <div className="disclosure-body">
                {detail.commands.map((cmd) => (
                  <div key={cmd} className="cmd-box">
                    <code>{cmd}</code>
                    <button
                      type="button"
                      className="btn btn-soft"
                      onClick={() => onCopyText(cmd)}
                    >
                      <Icon name="copy" size="xs" />
                      <span>{m.copyCommand}</span>
                    </button>
                  </div>
                ))}
              </div>
            </details>
          ) : null}
        </div>
      </aside>
    </>
  );
}
