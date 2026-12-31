import { useState, type ReactElement, type ReactNode } from 'react';
import type { ApiClient } from '../../api/apiClient.js';
import { Icon } from '../../components/Icons.js';
import { CopyButton } from '../../components/TechnicalDetails.js';
import { humanizeDiagnostic, humanizeEffect } from '../../i18n/humanizeEffects.js';
import { getMessages } from '../../i18n/messages.js';
import type { ActiveWorkContextRef, ConfirmationEffect, Diagnostic, LifecycleRequest, PlatformTarget, UiLocale } from '../../types.js';
import type { HostConfigFile } from '../../utils/hostConfig.js';
import type { PluginSummaryView } from '../../utils/pluginStatus.js';
import type { Receipt } from './lifecyclePlan.js';
import {
  buildOperationAttentionModel, uniqueDiagnostics,
  type GroupedConfirmationEffect, type OperationAttentionViewModel,
} from './operationAttentionModel.js';
import { DisclosureSection, OperationNodeResults, RootCauseBlockerList } from './OperationDisclosure.js';
import styles from './OperationProgressModal.module.css';

export { TechnicalDetails } from '../../components/TechnicalDetails.js';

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

function EffectSections({ model, locale, disclosed, pluginDisplayNames, children }: ReviewProps & {
  model: OperationAttentionViewModel;
  children?: ReactNode;
}) {
  const m = getMessages(locale);
  const { highRiskEffects, routineEffects } = model;
  const [expanded, setExpanded] = useState(false);
  const remaining = highRiskEffects.length - visibleRiskLimit;
  const routineCount = routineEffects.reduce((sum, item) => sum + item.count, 0);
  function row({ effect, count, tier }: GroupedConfirmationEffect, i: number) {
    const { title, description, context } = humanizeEffect(effect, locale, pluginDisplayNames);
    const style = tier === 'routine' ? styles.effectItem : tier === 'danger' ? styles.riskDanger : styles.riskCaution;
    return <div className={style} key={i}>
      <div className={styles.effectHead}>
        <span><strong>{title}</strong>{context && ` · ${context}`}</span>
        {count > 1 && <span className={styles.effectCount}>{m.effectCount.replace('{n}', String(count))}</span>}
      </div>
      <div>{description}</div>
    </div>;
  }
  return <>
    {!!highRiskEffects.length && <section className={styles.riskList} role="alert">
      {disclosed && highRiskEffects.some(e => e.additionalRisk) && <strong>{m.extraImpact}</strong>}
      {highRiskEffects.slice(0, visibleRiskLimit).map(row)}
      {remaining > 0 && <>
        <button type="button" className={styles.moreRisks} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          <Icon name={expanded ? 'chevronDown' : 'chevronRight'} size="sm" />
          {expanded ? m.collapseHighRisk : m.moreHighRisk.replace('{n}', String(remaining))}
        </button>
        {expanded && highRiskEffects.slice(visibleRiskLimit).map(row)}
      </>}
    </section>}
    {children}
    <DisclosureSection title={m.routineEffects} count={routineCount}>{routineEffects.map(row)}</DisclosureSection>
  </>;
}

export function EffectReview({ effects, ...props }: ReviewProps & { effects: readonly ConfirmationEffect[]; children?: ReactNode }) {
  const model = buildOperationAttentionModel({
    effects, locale: props.locale, disclosedEffects: props.disclosed,
    pluginDisplayNames: props.pluginDisplayNames, hasResolveHandler: false,
  });
  return <EffectSections {...props} model={model} />;
}

export type ResolveIssue =
  | (HostConfigFile & { pluginId?: string })
  | { pluginId: string; target?: PlatformTarget | null; scope?: 'user' | 'project'; code?: string };

export function BlockedTargets({ result, locale, onResolve, pluginDisplayNames, continuation, apiClient, activeContext,
  disclosed, executed, children }: ReviewProps & {
  result?: Receipt['result'];
  continuation?: LifecycleRequest;
  onResolve?: (issue: ResolveIssue) => void;
  apiClient?: ApiClient;
  activeContext?: ActiveWorkContextRef;
  executed?: boolean;
  children?: ReactNode;
}) {
  const m = getMessages(locale);
  const model = buildOperationAttentionModel({ result, locale, continuation, hasResolveHandler: !!onResolve,
    pluginDisplayNames, disclosedEffects: disclosed, effects: executed ? [] : undefined });
  const { rootCauseBlockers, nodeSummary, secondaryDiagnostics, fallbackActions } = model;
  return <>
    <EffectSections model={model} locale={locale} disclosed={disclosed} pluginDisplayNames={pluginDisplayNames}>
      <RootCauseBlockerList blockers={rootCauseBlockers} locale={locale} onResolve={onResolve}
        apiClient={apiClient} activeContext={activeContext} />
      {executed && <OperationNodeResults summary={nodeSummary} locale={locale} pluginDisplayNames={pluginDisplayNames} />}
      {children}
    </EffectSections>
    <Diagnostics collapsed items={secondaryDiagnostics} locale={locale} />
    <DisclosureSection title={m.nextSteps} count={fallbackActions.length}>
      {fallbackActions.map((action, i) => {
        if (action.kind === 'manual') return <p key={i}>{action.message}</p>;
        const command = action.argv.join(' ');
        return <div key={i} className={styles.row}><code>{command}</code><CopyButton text={command} locale={locale} /></div>;
      })}
    </DisclosureSection>
  </>;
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
