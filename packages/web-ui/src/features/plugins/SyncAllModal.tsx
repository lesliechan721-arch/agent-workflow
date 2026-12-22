import { Icon } from '../../components/Icons.tsx';
import { useState, type ComponentProps } from 'react';
import { contextRefToQuery } from '../../api/apiClient.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { ActiveWorkContextRef, UiLocale } from '../../types.ts';
import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import { OperationProgressModal, type PendingOperationSpec } from '../lifecycle/OperationProgressModal.tsx';
import { deliveryVersion } from './AgentDeliveries.tsx';
import styles from './PluginWorkspacePage.module.css';

type Props = Omit<ComponentProps<typeof OperationProgressModal>, 'operation'> & {
  summaries: readonly PluginSummaryView[];
  activeContext: ActiveWorkContextRef;
  project?: string;
};

function syncReview(summaries: Props['summaries'], activeContext: ActiveWorkContextRef, locale: UiLocale, project?: string): PendingOperationSpec {
  const m = getMessages(locale);
  const installed = summaries.filter(s => s.installedAny && s.cleanup !== 'retired-from-source');
  const groups = (['user', 'project'] as const).map(scope => {
    const items = installed.flatMap(s => {
      const rows = s.targetResults.filter(t => t.requirementScope === scope && t.summary !== 'ready'
        && t.summary !== 'excluded' && t.summary !== 'unsupported');
      const command = scope === 'user' && s.kind === 'command' && s.visualState !== 'healthy';
      const blocked = !s.targetResults.length && s.blockerCodes.length && (scope === 'user' ? s.installedInUser : s.installedInProject);
      if (!rows.length && !command && !blocked) return [];
      return <div className={styles.reviewItem} key={s.item.pluginId}>
        <span>{s.displayName}</span>
        <div>{rows.map((row, i) => <div key={i}>
          {row.target && TARGET_DISPLAY_NAMES[row.target][locale]}
          <small>{row.summary === 'damaged' ? m.syncDamaged : row.summary === 'not-installed' ? m.syncMissing
            : row.summary === 'update-available' || row.summary === 'dependency-update-needed'
              ? m.pendingUpdate + ' · ' + deliveryVersion(row, locale, s.item.version)
              : row.summary === 'blocked' ? m.stateBlocked : row.summary === 'unconfirmed' ? m.stateUnconfirmed
                : m.syncConfig}</small>
        </div>)}
        {command && <span>{m.packageLabel}<small>{s.commandEntry?.state === 'configDrifted' ? m.syncConfig
          : s.hasUpdate ? m.pendingUpdate : m.syncDamaged}</small></span>}
        {!!blocked && m.stateBlocked}</div>
      </div>;
    });
    return items.length ? <section key={scope} className={styles.review}>
      <h2><Icon name={scope === 'user' ? 'globe' : 'folder'} size="sm" />
        {scope === 'user' ? m.scopeUser : [m.scopeProject, project].filter(Boolean).join(' · ')}</h2>{items}
    </section> : null;
  });
  const empty = !installed.some(s => s.kind === 'command' || s.targetResults.some(t => t.summary !== 'excluded' && t.summary !== 'unsupported'));
  const healthy = !empty && !groups.some(Boolean);
  return { kind: 'lifecycle', title: m.syncTitle, level: 'L1', disabled: empty,
    summary: empty ? m.syncEmpty : healthy ? m.syncHealthy : m.syncSafety, content: groups,
    confirmLabel: healthy ? m.forceSync : m.syncStart, disclosedEffects: ['upgradePlugin', 'refreshTarget'],
    request: { ...contextRefToQuery(activeContext), action: 'sync', ...(healthy ? { rebuild: true } : {}) } };
}

export function SyncAllModal({ summaries, activeContext, project, ...props }: Props) {
  const [operation] = useState(() => syncReview(summaries, activeContext, props.locale, project));
  return <OperationProgressModal {...props} operation={operation} />;
}
