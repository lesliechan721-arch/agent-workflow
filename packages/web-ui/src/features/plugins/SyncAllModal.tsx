import { Icon } from '../../components/Icons.tsx';
import { useMemo, useState, type ComponentProps } from 'react';
import { contextRefToQuery } from '../../api/apiClient.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef } from '../../types.ts';
import type { Delivery, PluginSummaryView } from '../../utils/pluginStatus.ts';
import { OperationProgressModal, type PendingOperationSpec } from '../lifecycle/OperationProgressModal.tsx';
import { attentionSummary, updateSummary } from '../lifecycle/attention.ts';
import { DisclosureSection } from '../lifecycle/OperationDisclosure.js';
import { CleanupLinks } from '../lifecycle/OperationFeedback.tsx';
import type { SourceUpdate } from '../lifecycle/useStartupUpdates.ts';
import { deliveryVersion } from './AgentDeliveries.tsx';
import styles from './PluginWorkspacePage.module.css';

type Props = Omit<ComponentProps<typeof OperationProgressModal>, 'operation'> & {
  summaries: readonly PluginSummaryView[];
  activeContext: ActiveWorkContextRef;
  updates: SourceUpdate[];
  onResolve: NonNullable<ComponentProps<typeof OperationProgressModal>['onResolve']>;
  project?: string;
};

function syncReview({ summaries, activeContext, locale, project, updates, onResolve }: Props): PendingOperationSpec {
  const m = getMessages(locale);
  const attention = attentionSummary(summaries, false);
  const installed = summaries.filter(s => s.installedAny && s.cleanup !== 'retired-from-source');
  // A dependency-only delivery has no upgrade checkbox of its own. Still review it
  // here when the startup selection did not already group it with its provider.
  const grouped = new Set([...attention.groups.keys(), ...attention.plugins]);
  const dependencyOnly = installed.filter(s => s.hasDependencyUpdate && !grouped.has(s));
  function deliveryLabel(row: Delivery, version: string) {
    switch (row.summary) {
      case 'update-available': return m.pendingUpdate + ' · ' + deliveryVersion(row, locale, version);
      case 'dependency-update-needed': return m.dependencyUpdate;
      case 'damaged': return m.syncDamaged;
      case 'not-installed': return m.syncMissing;
      case 'blocked': return m.stateBlocked;
      case 'unconfirmed': return m.stateUnconfirmed;
      default: return m.syncConfig;
    }
  }
  let count = 0;
  const groups = (['user', 'project'] as const).map(scope => {
    function delivery(s: PluginSummaryView, dependency = false) {
      const rows = s.targetResults.filter(t => t.requirementScope === scope && t.summary !== 'ready'
        && t.summary !== 'excluded' && t.summary !== 'unsupported');
      const command = scope === 'user' && s.kind === 'command' && s.visualState !== 'healthy';
      const blocked = !s.targetResults.length && s.blockerCodes.length > 0 && (scope === 'user' ? s.installedInUser : s.installedInProject);
      if (!rows.length && !command && !blocked) return null;
      count += rows.length + Number(command || blocked);
      return <div className={styles.reviewItem} key={s.item.pluginId}>
        <span>{s.displayName}{dependency && s.hasOwnUpdate && <small>{m.withMain}</small>}</span>
        <div>{rows.map((row, i) => <div key={i}>
          {row.target && TARGET_DISPLAY_NAMES[row.target][locale]}
          <small>{deliveryLabel(row, s.item.version)}</small>
        </div>)}
        {command && <span>{m.packageLabel}<small>{s.commandEntry?.state === 'configDrifted' ? m.syncConfig
          : s.hasOwnUpdate ? m.pendingUpdate : m.syncDamaged}</small></span>}
        {!!blocked && m.stateBlocked}</div>
      </div>;
    }
    const items = Array.from(attention.groups).flatMap(([main, dependencies]) => {
      const root = delivery(main);
      const children = dependencies.map(p => delivery(p, true)).filter(Boolean);
      if (!root && !children.length) return [];
      return <div key={main.item.pluginId}>
        {root ?? <strong>{main.displayName}</strong>}
        {children}
      </div>;
    });
    for (const plugin of dependencyOnly) {
      const row = delivery(plugin);
      if (row) items.push(row);
    }
    return items.length ? <section key={scope} className={styles.review}>
      <h2><Icon name={scope === 'user' ? 'globe' : 'folder'} size="sm" />
        {scope === 'user' ? m.scopeUser : [m.scopeProject, project].filter(Boolean).join(' · ')}</h2>{items}
    </section> : null;
  });
  const empty = !installed.some(s => s.kind === 'command' || s.targetResults.some(t => t.summary !== 'excluded' && t.summary !== 'unsupported'));
  const healthy = !empty && !count && !attention.cleanup.length;
  return { kind: 'lifecycle', title: m.syncTitle, level: 'L1', disabled: empty,
    summary: empty ? m.syncEmpty : healthy ? m.syncHealthy : m.syncSafety, content: <>
      {updates.length > 0 && <p>{updateSummary(locale, updates.length, attention)} · {updates.map(u => u.source.sourceId).join(', ')}</p>}
      <DisclosureSection title={m.syncScope} count={count}>{groups}</DisclosureSection>
      <CleanupLinks items={attention.cleanup} locale={locale} onResolve={onResolve} />
    </>,
    confirmLabel: healthy ? m.forceSync : m.syncStart, disclosedEffects: ['upgradePlugin', 'refreshTarget'],
    request: { ...contextRefToQuery(activeContext), action: 'sync', ...(healthy ? { rebuild: true } : {}) } };
}

export function SyncAllModal(props: Props) {
  const [operation] = useState(() => syncReview(props));
  const { pluginDisplayNames, summaries } = props;
  const displayNames = useMemo(() => pluginDisplayNames ?? new Map(summaries.map(p => [p.item.pluginId, p.displayName])),
    [pluginDisplayNames, summaries]);
  return <OperationProgressModal {...props} operation={operation} pluginDisplayNames={displayNames} />;
}
