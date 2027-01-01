import { useState, type ReactElement, type ReactNode } from 'react';
import type { ApiClient } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { humanizeDiagnostic, humanizeEffect } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type {
  ActiveWorkContextRef, ConfirmationEffect, Diagnostic, LifecycleRequest, PlatformTarget, TargetAvailabilityEntry, UiLocale,
} from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { AiHandoffCard } from './AiHandoffCard.tsx';
import type { Receipt } from './lifecyclePlan.ts';
import {
  buildOperationAttentionModel, uniqueDiagnostics,
  type GroupedConfirmationEffect, type OperationAttentionViewModel, type ResolveIssue,
} from './operationAttentionModel.ts';
import { OperationDetailsDrawer } from './OperationDetailsDrawer.tsx';
import { DisclosureSection, OperationNodeResults, RootCauseBlockerList } from './OperationDisclosure.tsx';
import styles from './OperationProgressModal.module.css';

export { TechnicalDetails } from '../../components/TechnicalDetails.tsx';
export type { ResolveIssue };

export function Diagnostics({ items, locale, collapsed }: {
  items: readonly Diagnostic[];
  locale: UiLocale;
  collapsed?: boolean;
}): ReactElement {
  const diagnostics = uniqueDiagnostics(items);
  const rows = diagnostics.map((item, i) => {
    const text = humanizeDiagnostic(item, locale);
    return <p className={styles.note} key={i}><strong>{text.title}</strong> · {text.description}</p>;
  });
  return collapsed
    ? <DisclosureSection title={getMessages(locale).secondaryDiagnostics} count={rows.length}>{rows}</DisclosureSection>
    : <>{rows}</>;
}

interface ReviewProps {
  locale: UiLocale;
  disclosed?: readonly string[];
  pluginDisplayNames: ReadonlyMap<string, string> | undefined;
}

const visibleRiskLimit = 3;

function formatTrustSummaryLines(
  trustEffects: readonly GroupedConfirmationEffect[],
  locale: UiLocale,
): string[] {
  if (!trustEffects.length) return [];
  const m = getMessages(locale);
  const sep = locale === 'zh-CN' ? '、' : ', ';
  const projectTargets: string[] = [];
  const pluginTargets: string[] = [];
  for (const { effect } of trustEffects) {
    const rawTarget = effect.subject?.target as PlatformTarget | undefined;
    const label = rawTarget && Object.hasOwn(TARGET_DISPLAY_NAMES, rawTarget)
      ? TARGET_DISPLAY_NAMES[rawTarget][locale]
      : undefined;
    if (effect.code === 'trustHostProject') {
      if (label && !projectTargets.includes(label)) projectTargets.push(label);
    } else if (effect.code === 'trustHostPlugin') {
      if (label && !pluginTargets.includes(label)) pluginTargets.push(label);
    }
  }
  const lines: string[] = [];
  if (projectTargets.length > 0) {
    lines.push(m.autoTrustProjectSummary.replace('{targets}', projectTargets.join(sep)));
  }
  if (pluginTargets.length > 0) {
    lines.push(m.autoTrustPluginSummary.replace('{targets}', pluginTargets.join(sep)));
  }
  if (!lines.length) {
    for (const { effect } of trustEffects) {
      lines.push(humanizeEffect(effect, locale).title);
    }
  }
  return lines;
}

function AttentionLeadBlocks({
  model,
  locale,
  disclosed,
  pluginDisplayNames,
}: ReviewProps & { model: OperationAttentionViewModel }) {
  const m = getMessages(locale);
  const { dangerEffects, noticeEffects, trustEffects } = model;
  const [dangerExpanded, setDangerExpanded] = useState(false);
  const [noticeExpanded, setNoticeExpanded] = useState(false);
  const remainingDanger = dangerEffects.length - visibleRiskLimit;
  const remainingNotices = noticeEffects.length - visibleRiskLimit;
  const trustLines = formatTrustSummaryLines(trustEffects, locale);

  function renderEffectCard({ effect, count, tier }: GroupedConfirmationEffect, i: number) {
    const { title, description, context } = humanizeEffect(effect, locale, pluginDisplayNames);
    const cls = tier === 'danger' ? styles.riskDanger : styles.riskNotice;
    return (
      <div className={cls} key={i}>
        <div className={styles.effectHead}>
          <span><strong>{title}</strong>{context && ` · ${context}`}</span>
          {count > 1 && <span className={styles.effectCount}>{m.effectCount.replace('{n}', String(count))}</span>}
        </div>
        <div>{description}</div>
      </div>
    );
  }

  return (
    <>
      {dangerEffects.length > 0 && (
        <section className={styles.riskList} role="alert">
          {disclosed && dangerEffects.some(e => e.additionalRisk) && <strong>{m.extraImpact}</strong>}
          {dangerEffects.slice(0, visibleRiskLimit).map(renderEffectCard)}
          {remainingDanger > 0 && (
            <>
              <button
                type="button"
                className={styles.moreRisks}
                aria-expanded={dangerExpanded}
                onClick={() => setDangerExpanded(!dangerExpanded)}
              >
                <Icon name={dangerExpanded ? 'chevronDown' : 'chevronRight'} size="sm" />
                {dangerExpanded ? m.collapseHighRisk : m.moreHighRisk.replace('{n}', String(remainingDanger))}
              </button>
              {dangerExpanded && dangerEffects.slice(visibleRiskLimit).map(renderEffectCard)}
            </>
          )}
        </section>
      )}

      {noticeEffects.length > 0 && (
        <section className={styles.noticeList} aria-label={m.noticesHeading}>
          {disclosed && noticeEffects.some(e => e.additionalRisk) && <strong>{m.extraImpact}</strong>}
          {noticeEffects.slice(0, visibleRiskLimit).map(renderEffectCard)}
          {remainingNotices > 0 && (
            <>
              <button
                type="button"
                className={styles.moreRisks}
                aria-expanded={noticeExpanded}
                onClick={() => setNoticeExpanded(!noticeExpanded)}
              >
                <Icon name={noticeExpanded ? 'chevronDown' : 'chevronRight'} size="sm" />
                {noticeExpanded ? m.collapseNotices : m.moreNotices.replace('{n}', String(remainingNotices))}
              </button>
              {noticeExpanded && noticeEffects.slice(visibleRiskLimit).map(renderEffectCard)}
            </>
          )}
        </section>
      )}

      {trustLines.length > 0 && (
        <section className={styles.autoCard} aria-label={m.willRunAutomatically}>
          <div className={styles.autoHead}>
            <Icon name="shield" size="sm" />
            <span>{m.willRunAutomatically}</span>
          </div>
          {trustLines.map((line, i) => (
            <p className={styles.autoLine} key={i}>{line}</p>
          ))}
        </section>
      )}
    </>
  );
}

export function EffectReview({ effects, children, ...props }: ReviewProps & {
  effects: readonly ConfirmationEffect[];
  children?: ReactNode;
}) {
  const m = getMessages(props.locale);
  const model = buildOperationAttentionModel({
    effects,
    locale: props.locale,
    disclosedEffects: props.disclosed,
    pluginDisplayNames: props.pluginDisplayNames,
    hasResolveHandler: false,
  });
  const routineCount = model.routineEffects.reduce((sum, item) => sum + item.count, 0);
  const permCount = model.permissionDetails.reduce((sum, item) => sum + item.count, 0);

  return (
    <>
      <AttentionLeadBlocks model={model} {...props} />
      {children}
      <DisclosureSection title={m.routineEffects} count={routineCount}>
        {model.routineEffects.map(({ effect, count }, i) => {
          const { title, description, context } = humanizeEffect(effect, props.locale, props.pluginDisplayNames);
          return (
            <div className={styles.effectItem} key={i}>
              <div className={styles.effectHead}>
                <span><strong>{title}</strong>{context && ` · ${context}`}</span>
                {count > 1 && <span className={styles.effectCount}>{m.effectCount.replace('{n}', String(count))}</span>}
              </div>
              <div>{description}</div>
            </div>
          );
        })}
      </DisclosureSection>
      <DisclosureSection title={m.tabPermissions} count={permCount}>
        {model.permissionDetails.map((entry) => (
          <div className={styles.effectItem} key={entry.id}>
            <div className={styles.effectHead}>
              <span><strong>{entry.title}</strong>{entry.context && ` · ${entry.context}`}</span>
              {entry.count > 1 && <span className={styles.effectCount}>{m.effectCount.replace('{n}', String(entry.count))}</span>}
            </div>
            <div>{entry.description}</div>
            {entry.rawLines.map((line, idx) => <p className={styles.note} key={idx}>{line}</p>)}
          </div>
        ))}
      </DisclosureSection>
    </>
  );
}

export function BlockedTargets({
  result,
  locale,
  onResolve,
  pluginDisplayNames,
  continuation,
  apiClient,
  activeContext,
  enabledTargets,
  disclosed,
  executed,
  technicalValue,
  children,
}: ReviewProps & {
  result?: Receipt['result'];
  continuation?: LifecycleRequest;
  onResolve?: (issue: ResolveIssue) => void;
  apiClient?: ApiClient;
  activeContext?: ActiveWorkContextRef;
  enabledTargets?: readonly TargetAvailabilityEntry[];
  executed?: boolean;
  technicalValue?: unknown;
  children?: ReactNode;
}) {
  const model = buildOperationAttentionModel({
    result,
    locale,
    continuation,
    hasResolveHandler: !!onResolve,
    pluginDisplayNames,
    disclosedEffects: disclosed,
    effects: executed ? [] : undefined,
  });
  const {
    hostConfigBlockers,
    unrecoverableBlockers,
    nodeSummary,
    secondaryDiagnostics,
    fallbackActions,
    trustEffects,
    routineEffects,
    permissionDetails,
  } = model;

  const scope: 'user' | 'project' = activeContext && activeContext !== 'user' ? 'project' : 'user';
  const projectRoot = activeContext && activeContext !== 'user' ? activeContext.projectRoot : null;

  return (
    <>
      <AttentionLeadBlocks model={model} locale={locale} disclosed={disclosed} pluginDisplayNames={pluginDisplayNames} />
      <RootCauseBlockerList
        blockers={hostConfigBlockers}
        locale={locale}
        onResolve={onResolve}
        apiClient={apiClient}
        activeContext={activeContext}
      />
      {executed && nodeSummary && nodeSummary.failed.length > 0 && (
        <OperationNodeResults
          summary={nodeSummary}
          locale={locale}
          pluginDisplayNames={pluginDisplayNames}
          failuresOnly
        />
      )}
      {children}
      {unrecoverableBlockers.length > 0 && (
        <AiHandoffCard
          locale={locale}
          mode="unrecoverable"
          scope={scope}
          projectRoot={projectRoot}
          enabledTargets={enabledTargets}
          blockers={unrecoverableBlockers.map((b) => ({
            code: b.code,
            reasonCode: b.reasonCode,
            target: b.target,
            scope: b.scope,
            pluginIds: b.affectedPluginIds,
            displayNames: b.affectedDisplayNames,
            safePath: b.safePath,
            title: b.title,
          }))}
        />
      )}
      <OperationDetailsDrawer
        locale={locale}
        trustEffects={trustEffects}
        routineEffects={routineEffects}
        permissionDetails={permissionDetails}
        secondaryDiagnostics={secondaryDiagnostics}
        fallbackActions={fallbackActions}
        nodeSummary={executed ? nodeSummary : undefined}
        pluginDisplayNames={pluginDisplayNames}
        technicalValue={technicalValue}
      />
    </>
  );
}

export function CleanupLinks({ items, locale, onResolve }: {
  items: readonly PluginSummaryView[];
  locale: UiLocale;
  onResolve: (issue: ResolveIssue) => void;
}) {
  const m = getMessages(locale);
  return <DisclosureSection title={m.cleanupPending} count={items.length} defaultExpanded={items.length <= 2}>
    {items.map(p => <div key={p.item.pluginId} className={styles.row}>
      <span>{p.displayName} · {p.cleanup === 'retired-from-source' ? m.retired : m.orphaned}</span>
      <button className="btn btn-soft" type="button" onClick={() => onResolve({ pluginId: p.item.pluginId })}>{m.resolveIssue}</button>
    </div>)}
  </DisclosureSection>;
}
