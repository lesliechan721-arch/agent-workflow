import type { ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import type { ConfigProfileUpgradeBlockerDto, UiLocale } from '../../types.ts';
import { EffectReview } from '../lifecycle/OperationFeedback.tsx';
import { getProfileMessages } from './profileMessages.ts';
import type { JoinedCommandPackageRow, SwitchModalPhase, UpgradePreviewPlan } from './profileSwitchModel.ts';
import styles from './ProfilesView.module.css';

export function ProfileStatusBadge({ state, locale }: {
  state: JoinedCommandPackageRow['displayState'];
  locale: UiLocale;
}): ReactElement {
  const pm = getProfileMessages(locale);
  switch (state) {
    case 'running':
      return (
        <span className={`${styles.agentState} ${styles.agentStateRunning}`}>
          <Icon name="spinner" size="xs" className={styles.spin} />
          <span>{pm.agentStatusRunning}</span>
        </span>
      );
    case 'completed':
      return (
        <span className={`${styles.agentState} ${styles.agentStateOk}`}>
          <Icon name="check" size="xs" />
          <span>{pm.agentStatusCompleted}</span>
        </span>
      );
    case 'partial':
    case 'saved-only':
      return (
        <span className={`${styles.agentState} ${styles.agentStateSaved}`}>
          <span className="status-dot status-dot-warn" aria-hidden="true" />
          <span>{state === 'partial' ? pm.agentStatusPartial : pm.agentStatusSavedOnly}</span>
        </span>
      );
    case 'failed':
    case 'blocked':
      return (
        <span className={`${styles.agentState} ${styles.agentStateFail}`}>
          <Icon name="warning" size="xs" />
          <span>{state === 'failed' ? pm.agentStatusFailed : pm.agentStatusBlocked}</span>
        </span>
      );
    case 'no-op':
      return (
        <span className={`${styles.agentState} ${styles.agentStateIdle}`}>
          <span>{pm.agentStatusNoop}</span>
        </span>
      );
    case 'pending':
    default:
      return (
        <span className={`${styles.agentState} ${styles.agentStateIdle}`}>
          <span className="status-dot" aria-hidden="true" />
          <span>{pm.agentStatusPending}</span>
        </span>
      );
  }
}

interface UpgradePanelProps {
  phase: Extract<SwitchModalPhase, 'blocked' | 'upgrade-previewing' | 'upgrade-confirm'>;
  locale: UiLocale;
  blockers: readonly ConfigProfileUpgradeBlockerDto[];
  upgradePlan: UpgradePreviewPlan | null;
  pluginDisplayNames: ReadonlyMap<string, string>;
  errorMsg: string | null;
}

export function ProfileSwitchUpgradePanel({
  phase, locale, blockers, upgradePlan, pluginDisplayNames, errorMsg,
}: UpgradePanelProps): ReactElement {
  const pm = getProfileMessages(locale);
  const hasNativeBlocker = blockers.some((b) => b.code === 'nativeToolSyncRequired');

  function renderBlockerCodeLabel(code: ConfigProfileUpgradeBlockerDto['code']): string {
    switch (code) {
      case 'nativeToolSyncRequired':
        return pm.switchBlockerNativeCode;
      case 'configApplyVersionMismatch':
        return pm.switchBlockerVersionCode;
      case 'sourceContentMismatch':
      default:
        return pm.switchBlockerDigestCode;
    }
  }

  if (phase !== 'upgrade-confirm') {
    return (
      <>
        <div
          className={`${styles.receiptBar} ${phase === 'upgrade-previewing' ? '' : styles.receiptDanger}`}
          role="status"
        >
          <div className={styles.receiptBody}>
            <div className={styles.receiptTitle}>
              {phase === 'upgrade-previewing' ? (
                <Icon name="spinner" size="xs" className={styles.spin} />
              ) : (
                <Icon name="warning" size="xs" />
              )}
              <span>
                {phase === 'upgrade-previewing'
                  ? pm.switchUpgradePreviewLoading
                  : hasNativeBlocker
                    ? pm.switchBlockedNativeTitle
                    : pm.switchBlockedVersionTitle}
              </span>
            </div>
            <p className={styles.receiptCopy}>{pm.switchBlockedDesc}</p>
            {errorMsg ? <p className="inline-error">{errorMsg}</p> : null}
          </div>
        </div>

        <div className={styles.modalSectionHead}>
          <span className={styles.modalSectionTitle}>{pm.switchBlockedSectionTitle}</span>
          <span className={styles.modalSectionMeta}>{pm.switchBlockedSectionMeta}</span>
        </div>
        <div className={styles.modalStatusList}>
          {blockers.map((blocker) => (
            <div key={`${blocker.kind}:${blocker.id}`} className={styles.modalStatusRow}>
              <div className={styles.modalStatusLeft}>
                <span className={styles.modalStatusName}>
                  {pluginDisplayNames.get(blocker.id) ?? blocker.id}
                </span>
                <span className={styles.modalStatusNote}>
                  {blocker.kind === 'commandPackage'
                    ? pm.switchBlockerCommandTag
                    : pm.switchBlockerPluginTag}
                </span>
              </div>
              <div className={styles.modalStatusRight}>
                <span className={`${styles.agentState} ${styles.agentStateFail} tabular`}>
                  {blocker.installedVersion && blocker.activeVersion && blocker.installedVersion !== blocker.activeVersion
                    ? `${blocker.installedVersion} → ${blocker.activeVersion}`
                    : renderBlockerCodeLabel(blocker.code)}
                </span>
              </div>
            </div>
          ))}
        </div>
      </>
    );
  }

  return (
    <>
      <div className={styles.receiptBar} role="status">
        <div className={styles.receiptBody}>
          <div className={styles.receiptTitle}>
            <Icon name="warning" size="xs" />
            <span>{pm.switchUpgradeConfirmTitle}</span>
          </div>
          <p className={styles.receiptCopy}>{pm.switchUpgradeConfirmDesc}</p>
        </div>
      </div>

      <EffectReview locale={locale} effects={upgradePlan?.effects ?? []} pluginDisplayNames={pluginDisplayNames}
        disclosed={['upgradePlugin', 'upgradeCommandPackage']}>
        {upgradePlan && upgradePlan.pluginIds.length > 0 ? (
          <>
            <div className={styles.modalSectionHead}>
              <span className={styles.modalSectionTitle}>{pm.switchUpgradeConfirmPluginsTitle}</span>
              <span className={`${styles.modalSectionMeta} tabular`}>
                {upgradePlan.pluginIds.length}
              </span>
            </div>
            <div className={styles.modalStatusList}>
              {upgradePlan.pluginIds.map((pid) => (
                <div key={pid} className={styles.modalStatusRow}>
                  <div className={styles.modalStatusLeft}>
                    <span className={styles.modalStatusName}>
                      {pluginDisplayNames.get(pid) ?? pid}
                    </span>
                  </div>
                  <div className={styles.modalStatusRight}>
                    <ProfileStatusBadge state="pending" locale={locale} />
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : null}

        {upgradePlan && upgradePlan.standaloneCommands.length > 0 ? (
          <>
            <div className={styles.modalSectionHead}>
              <span className={styles.modalSectionTitle}>{pm.switchUpgradeConfirmCommandsTitle}</span>
              <span className={`${styles.modalSectionMeta} tabular`}>
                {upgradePlan.standaloneCommands.length}
              </span>
            </div>
            <div className={styles.modalStatusList}>
              {upgradePlan.standaloneCommands.map((cmd) => (
                <div key={cmd.selector} className={styles.modalStatusRow}>
                  <div className={styles.modalStatusLeft}>
                    <span className={styles.modalStatusName}>{cmd.selector}</span>
                  </div>
                  <div className={styles.modalStatusRight}>
                    <ProfileStatusBadge state="pending" locale={locale} />
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : null}
      </EffectReview>
    </>
  );
}
