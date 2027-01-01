import { useId, useRef, useState, type KeyboardEvent, type ReactElement, type ReactNode } from 'react';
import { Icon } from '../../components/Icons.tsx';
import { CopyButton } from '../../components/TechnicalDetails.tsx';
import { humanizeDiagnostic, humanizeEffect } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { Diagnostic, NextAction, UiLocale } from '../../types.ts';
import { sanitizeHandoffText } from './aiHandoffPrompt.ts';
import type {
  GroupedConfirmationEffect,
  NodeRow,
  OperationAttentionViewModel,
  PermissionDetailEntry,
} from './operationAttentionModel.ts';
import styles from './OperationDetailsDrawer.module.css';

type TabId = 'changes' | 'permissions' | 'technical';

export interface OperationDetailsDrawerProps {
  locale: UiLocale;
  trustEffects: readonly GroupedConfirmationEffect[];
  routineEffects: readonly GroupedConfirmationEffect[];
  permissionDetails: readonly PermissionDetailEntry[];
  secondaryDiagnostics: readonly Diagnostic[];
  fallbackActions: readonly NextAction[];
  nodeSummary?: OperationAttentionViewModel['nodeSummary'];
  pluginDisplayNames?: ReadonlyMap<string, string>;
  technicalValue?: unknown;
  extraChanges?: ReactNode;
  extraChangesCount?: number;
}

function executionLabel({ node, root }: NodeRow, locale: UiLocale): string {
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

export function OperationDetailsDrawer({
  locale,
  trustEffects,
  routineEffects,
  permissionDetails,
  secondaryDiagnostics,
  fallbackActions,
  nodeSummary,
  pluginDisplayNames,
  technicalValue,
  extraChanges,
  extraChangesCount = 0,
}: OperationDetailsDrawerProps): ReactElement | null {
  const m = getMessages(locale);
  const baseId = useId();
  const tabListRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [manualTab, setManualTab] = useState<TabId | null>(null);

  const trustCount = trustEffects.reduce((sum, item) => sum + item.count, 0);
  const routineCount = routineEffects.reduce((sum, item) => sum + item.count, 0);
  const nodeCount = nodeSummary?.total ?? 0;
  const changesCount = trustCount + routineCount + nodeCount + secondaryDiagnostics.length + fallbackActions.length + extraChangesCount;
  const permissionCount = permissionDetails.reduce((sum, item) => sum + item.count, 0);
  const totalCount = changesCount + permissionCount;
  const hasTechnical = technicalValue !== undefined;

  if (totalCount === 0 && !hasTechnical) return null;

  const defaultTab: TabId = changesCount === 0 && permissionCount > 0
    ? 'permissions'
    : changesCount === 0 && hasTechnical
      ? 'technical'
      : 'changes';
  const activeTab = manualTab ?? defaultTab;

  const tabs: readonly { id: TabId; label: string; count?: number }[] = [
    { id: 'changes', label: m.tabChanges, count: changesCount > 0 ? changesCount : undefined },
    { id: 'permissions', label: m.tabPermissions, count: permissionCount > 0 ? permissionCount : undefined },
    { id: 'technical', label: m.tabTechnical },
  ];

  function handleTabKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const nextIdx = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? tabs.length - 1
        : (index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length;
    setManualTab(tabs[nextIdx]!.id);
    tabListRef.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[nextIdx]?.focus();
  }

  const toggleLabel = totalCount > 0
    ? m.viewDetailsCount.replace('{n}', String(totalCount))
    : m.viewDetails;

  const technicalText = hasTechnical
    ? (typeof technicalValue === 'string' ? technicalValue : JSON.stringify(technicalValue, null, 2) ?? '')
    : '';

  function renderEffectRow({ effect, count }: GroupedConfirmationEffect, key: string, showDetails = false) {
    const { title, description, context } = humanizeEffect(effect, locale, pluginDisplayNames);
    const detailLines = showDetails && effect.message
      ? effect.message
        .split(/\r?\n/)
        .map((line) => sanitizeHandoffText(line))
        .filter(Boolean)
      : [];
    return (
      <div className={styles.item} key={key}>
        <div className={styles.itemHead}>
          <span><strong>{title}</strong>{context && ` · ${context}`}</span>
          {count > 1 && <span className={styles.count}>{m.effectCount.replace('{n}', String(count))}</span>}
        </div>
        <div>{description}</div>
        {detailLines.length > 0 && (
          <ul className={styles.rawList}>
            {detailLines.map((line, idx) => <li key={idx}>{line}</li>)}
          </ul>
        )}
      </div>
    );
  }

  const allNodes = nodeSummary ? [...nodeSummary.failed, ...nodeSummary.skipped, ...nodeSummary.succeeded] : [];

  return (
    <section className={styles.drawer}>
      <button
        type="button"
        className={styles.toggle}
        aria-expanded={open}
        aria-controls={`${baseId}-body`}
        onClick={() => setOpen((prev) => !prev)}
      >
        <span>{toggleLabel}</span>
        <Icon name={open ? 'chevronDown' : 'chevronRight'} size="sm" />
      </button>

      {open && (
        <div className={styles.body} id={`${baseId}-body`}>
          <div
            ref={tabListRef}
            className={styles.tabs}
            role="tablist"
            aria-label={m.detailsDrawerLabel}
          >
            {tabs.map((tab, index) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                id={`${baseId}-tab-${tab.id}`}
                aria-selected={activeTab === tab.id}
                aria-controls={`${baseId}-panel`}
                tabIndex={activeTab === tab.id ? 0 : -1}
                className={styles.tab}
                onClick={() => setManualTab(tab.id)}
                onKeyDown={(e) => handleTabKeyDown(e, index)}
              >
                <span>{tab.label}</span>
                {tab.count !== undefined && <span className={styles.badge}>{tab.count}</span>}
              </button>
            ))}
          </div>

          <div
            role="tabpanel"
            id={`${baseId}-panel`}
            aria-labelledby={`${baseId}-tab-${activeTab}`}
            className={styles.panel}
            tabIndex={0}
          >
            {activeTab === 'changes' && (
              changesCount === 0 ? (
                <p className={styles.empty}>{m.noChangesDetail}</p>
              ) : (
                <>
                  {trustEffects.map((item, i) => renderEffectRow(item, `trust:${i}`, true))}
                  {routineEffects.map((item, i) => renderEffectRow(item, `routine:${i}`))}
                  {extraChanges}
                  {allNodes.length > 0 && (
                    <div>
                      <div className={styles.subHeading}>{m.executionDetails}</div>
                      {allNodes.map((row, index) => {
                        const { node } = row;
                        const failed = node.execution === 'failed' || node.execution === 'partial';
                        const label = [
                          pluginDisplayNames?.get(node.pluginId) ?? node.pluginId,
                          TARGET_DISPLAY_NAMES[node.target][locale],
                          node.scope === 'user' ? m.scopeUser : m.scopeProject,
                        ].join(' · ');
                        return (
                          <div key={index} className={styles.row}>
                            <span>{label}</span>
                            <span className={failed ? styles.failed : undefined}>
                              {executionLabel(row, locale)}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {secondaryDiagnostics.length > 0 && (
                    <div>
                      <div className={styles.subHeading}>{m.secondaryDiagnostics}</div>
                      {secondaryDiagnostics.map((diag, i) => {
                        const text = humanizeDiagnostic(diag, locale);
                        return (
                          <div key={i} className={styles.item}>
                            <div className={styles.itemHead}><strong>{text.title}</strong></div>
                            <div>{text.description}</div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                  {fallbackActions.length > 0 && (
                    <div>
                      <div className={styles.subHeading}>{m.nextSteps}</div>
                      {fallbackActions.map((action, i) => {
                        if (action.kind === 'manual') {
                          return <p key={i} className={styles.item}>{action.message}</p>;
                        }
                        const command = action.argv.join(' ');
                        return (
                          <div key={i} className={styles.row}>
                            <code>{command}</code>
                            <CopyButton text={command} locale={locale} />
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )
            )}

            {activeTab === 'permissions' && (
              permissionDetails.length === 0 ? (
                <p className={styles.empty}>{m.noPermissionChanges}</p>
              ) : (
                permissionDetails.map((entry) => (
                  <div className={styles.item} key={entry.id}>
                    <div className={styles.itemHead}>
                      <span><strong>{entry.title}</strong>{entry.context && ` · ${entry.context}`}</span>
                      {entry.count > 1 && <span className={styles.count}>{m.effectCount.replace('{n}', String(entry.count))}</span>}
                    </div>
                    <div>{entry.description}</div>
                    {entry.rawLines.length > 0 && (
                      <ul className={styles.rawList}>
                        {entry.rawLines.map((line, idx) => <li key={idx}>{line}</li>)}
                      </ul>
                    )}
                  </div>
                ))
              )
            )}

            {activeTab === 'technical' && (
              hasTechnical ? (
                <div>
                  <div className={styles.techHeader}>
                    <span>JSON</span>
                    <CopyButton text={technicalText} locale={locale} />
                  </div>
                  <pre className={styles.pre}>{technicalText}</pre>
                </div>
              ) : (
                <p className={styles.empty}>{m.noChangesDetail}</p>
              )
            )}
          </div>
        </div>
      )}
    </section>
  );
}
