import type { ReactElement, ReactNode } from 'react';

import { Icon } from '../../components/Icons.tsx';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { Diagnostic } from '../../types.ts';
import { DisclosureSection, OperationNodeResults } from '../lifecycle/OperationDisclosure.js';
import { groupOperationNodes } from '../lifecycle/operationAttentionModel.js';
import { EffectReview } from '../lifecycle/OperationFeedback.tsx';
import { ProfileDiff } from './ProfileDiff.tsx';
import { ProfileIssues } from './ProfileIssues.tsx';
import { formatLayerLabel, formatProfileDiagnosticMessage } from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import type { ProfileMutationData, ProfileSwitchModalProps } from './ProfileSwitchModal.tsx';
import {
  formatReadySummaryText,
  joinCommandPackageRows,
  type AgentLiveState,
  type ProfileApplyMode,
  type SwitchModalPhase,
} from './profileSwitchModel.ts';
import { ProfileStatusBadge } from './ProfileSwitchUpgradePanel.tsx';
import styles from './ProfilesView.module.css';

function ReceiptBanner({ tone, title, description, children }: {
  tone: 'ok' | 'warn' | 'danger';
  title: string;
  description?: string | null;
  children?: ReactNode;
}): ReactElement {
  const color = tone === 'ok' ? styles.receiptOk : tone === 'warn' ? styles.receiptWarn : styles.receiptDanger;
  return (
    <div className={`${styles.receiptBar} ${color}`} role={tone === 'danger' ? 'alert' : 'status'}>
      <div className={styles.receiptBody}>
        <div className={styles.receiptTitle}>
          {tone === 'warn' ? <span className="status-dot status-dot-warn" aria-hidden="true" />
            : <Icon name={tone === 'ok' ? 'check' : 'warning'} size="xs" />}
          <span>{title}</span>
        </div>
        {description ? <p className={styles.receiptCopy}>{description}</p> : null}
        {children}
      </div>
    </div>
  );
}

interface ResultPanelProps extends Pick<ProfileSwitchModalProps,
  'locale' | 'apiClient' | 'activeContext' | 'pluginDisplayNames' | 'operation'> {
  phase: SwitchModalPhase;
  lastApplyMode: ProfileApplyMode;
  upgradedNote: boolean;
  fileOnly: boolean;
  skipObsolete: boolean;
  previewData: ProfileMutationData | null;
  finalData: ProfileMutationData | null;
  agentRows: readonly AgentLiveState[];
  diagnostics: readonly Diagnostic[];
  errorMsg: string | null;
  retryCount: number;
}

export function ProfileSwitchResultPanel({
  locale, apiClient, activeContext, pluginDisplayNames, operation, phase, lastApplyMode,
  upgradedNote, fileOnly, skipObsolete, previewData, finalData, agentRows, diagnostics, errorMsg, retryCount,
}: ResultPanelProps): ReactElement {
  const pm = getProfileMessages(locale);
  const gm = getMessages(locale);
  const prune = operation?.kind === 'prune';
  const previewError = phase === 'preview-error' || phase === 'preview-blocked';
  const diagnosticMessages = new Set(diagnostics.map(d => formatProfileDiagnosticMessage(d, locale, pluginDisplayNames)));
  if (errorMsg) diagnosticMessages.delete(errorMsg);
  const diagnosticList = (
    <DisclosureSection title={gm.secondaryDiagnostics} count={diagnosticMessages.size}>
      <ul className={styles.diagList}>
        {Array.from(diagnosticMessages, message => <li key={message} className={styles.diagItem}>{message}</li>)}
      </ul>
    </DisclosureSection>
  );

  const remaining = (phase === 'ready' || previewError ? previewData : finalData)?.remainingBlockingIssues ?? [];
  const issueProps = { locale, pluginDisplayNames };
  if (previewError) {
    if (prune && phase === 'preview-blocked' && remaining.length) return <>
      <ReceiptBanner tone="danger" title={pm.actionErrorTitle} description={remaining.some(i =>
        i.kind === 'invalidReference' || i.kind === 'invalidValue') ? pm.pruneBlocked : undefined} />
      <ProfileIssues {...issueProps} issues={remaining} />
    </>;
    const title = phase === 'preview-blocked'
      ? operation ? pm.actionErrorTitle : pm.switchBlockedGenericTitle
      : pm.switchPreviewError;
    return <>
      <ReceiptBanner tone="danger" title={title} description={errorMsg} />
      {diagnosticList}
    </>;
  }

  const nodeSummary = finalData?.apply && groupOperationNodes(finalData.apply);
  const writeDetails = finalData?.configWriteDetails;
  const joinedCommandRows = joinCommandPackageRows(previewData?.previewCommandPackages ?? [], finalData, phase);
  const pendingConfigPlugins = previewData?.configWriteDetails
    ? (previewData.configWriteDetails.unattemptedPlugins ?? [])
    : Array.from(new Set((previewData?.previewTargets ?? []).map(t => t.pluginId)));
  const pendingConfigCount = pendingConfigPlugins.length;
  const hasRows = agentRows.length > 0 || joinedCommandRows.length > 0;
  const readySummaryText = formatReadySummaryText(locale, previewData, pendingConfigCount, hasRows);

  return (
    <>
      {upgradedNote && phase === 'ready' && <ReceiptBanner tone="ok" title={pm.switchUpgradeDoneBanner} />}

      {phase === 'done-success' && (prune
        ? <ReceiptBanner tone="ok" title={lastApplyMode === 'apply-only' ? gm.outcomeSuccess
          : finalData?.removedIssues?.length === 0 ? pm.nothingToPrune : pm.pruned} />
        : <ReceiptBanner tone="ok" title={operation ? pm.updated : pm.switchSuccessTitle}
          description={pm.switchSuccessDesc} />)}
      {prune && phase !== 'ready' && remaining.length > 0 && <ProfileIssues {...issueProps} issues={remaining} />}

      {phase === 'done-saved-only' && (
        <ReceiptBanner tone="warn" title={pm.switchSavedOnlyTitle} description={pm.switchSavedOnlyDesc} />
      )}

      {phase === 'done-partial-apply' && (
        <ReceiptBanner tone="warn" title={pm.switchPartialTitle}
          description={retryCount ? gm.progressFailed.replace('{n}', String(retryCount)) : pm.switchPartialDesc}>
          {errorMsg && <p role="alert">{errorMsg}</p>}
        </ReceiptBanner>
      )}

      {phase === 'done-write-failed' && (
        <ReceiptBanner tone="danger" title={pm.switchWriteFailedTitle} description={pm.switchWriteFailedDesc}>
          {writeDetails?.failedPlugins?.length ? (
            <ul className={styles.breakdownList}>
              {writeDetails.failedPlugins.map((fp) => (
                <li key={fp.pluginId}>
                  {pm.switchHalfWriteFailed}:{' '}
                  {pluginDisplayNames.get(fp.pluginId) ?? fp.pluginId}
                </li>
              ))}
            </ul>
          ) : null}
        </ReceiptBanner>
      )}

      {phase === 'done-half-write' && (
        <ReceiptBanner tone="danger" title={pm.switchHalfWriteTitle} description={pm.switchHalfWriteDesc}>
          {writeDetails ? (
            <ul className={styles.breakdownList}>
              {writeDetails.writtenPlugins.length > 0 ? (
                <li>
                  {pm.switchHalfWriteWritten}: {writeDetails.writtenPlugins.join(', ')}
                </li>
              ) : null}
              {writeDetails.unattemptedPlugins.length > 0 ? (
                <li>
                  {pm.switchHalfWriteUnattempted}: {writeDetails.unattemptedPlugins.join(', ')}
                </li>
              ) : null}
              {writeDetails.failedPlugins.map((fp) => (
                <li key={fp.pluginId}>
                  {pm.switchHalfWriteFailed}: {fp.pluginId}
                </li>
              ))}
            </ul>
          ) : null}
        </ReceiptBanner>
      )}

      {(phase === 'done-disconnected' || phase === 'refreshing') && (
        <ReceiptBanner tone="danger" title={pm.switchDisconnectedTitle}
          description={lastApplyMode === 'save-only' ? pm.switchDisconnectedSaveOnlyDesc : pm.switchDisconnectedDesc} />
      )}

      {phase === 'done-error' && (
        <ReceiptBanner tone="danger" title={operation ? pm.actionErrorTitle : pm.switchErrorTitle}
          description={errorMsg} />
      )}

      <OperationNodeResults summary={nodeSummary} locale={locale} pluginDisplayNames={pluginDisplayNames} />

      <EffectReview locale={locale} effects={phase === 'ready' ? previewData?.confirmation?.effects ?? [] : []}
        pluginDisplayNames={pluginDisplayNames} disclosed={['writeConfig', 'writePluginConfig', 'refreshTarget']}>
        {phase === 'ready' && prune && previewData && <>
          {previewData.removedIssues?.length ? <>
            <strong>{pm.pruneItems}</strong>
            <ProfileIssues {...issueProps} issues={previewData.removedIssues} />
            <p className="modal-copy">{pm.pruneKeep}</p>
            {!!previewData.configWriteDetails?.unattemptedPlugins.length && <p className="modal-copy">{pm.pruneActive}</p>}
            {!!previewData.preservedInactiveLayers?.length && <>
              <p className="modal-copy">{pm.inactiveKeep}</p>
              {previewData.preservedInactiveLayers.map(({ pluginId, layer }) =>
                <p className="field-hint" key={pluginId + layer}>
                  {pluginDisplayNames.get(pluginId) ?? pluginId} · {formatLayerLabel(layer, locale)}
                </p>)}
            </>}
          </> : <p className="modal-copy">{pm.nothingToPrune}</p>}
          {remaining.length > 0 && <ReceiptBanner tone="warn" title={pm.stillBlocked}>
            <ProfileIssues {...issueProps} issues={remaining} />
          </ReceiptBanner>}
        </>}
        {phase === 'ready' && !prune ? (
          <>
            {operation?.kind === 'rebuild' && <p className="inline-error" role="alert">{pm.backup}</p>}
            {skipObsolete && <p className="modal-copy">{pm.switchSkip}</p>}
            <p className="modal-copy">{fileOnly ? pm.fileOnly : pm.fullSwitch} {gm.profileKeys}</p>
            {!fileOnly && <p className="modal-copy tabular">{readySummaryText}</p>}
            {previewData?.diffs && <ProfileDiff locale={locale} diffs={previewData.diffs}
              apiClient={apiClient} activeContext={activeContext} pluginDisplayNames={pluginDisplayNames} />}
          </>
        ) : null}

        {phase === 'ready' && pendingConfigCount > 0 && !hasRows ? (
          <>
            <div className={styles.modalSectionHead}>
              <span className={styles.modalSectionTitle}>{pm.switchPendingConfigTitle}</span>
              <span className={`${styles.modalSectionMeta} tabular`}>{pendingConfigCount}</span>
            </div>
            <div className={styles.modalStatusList}>
              {pendingConfigPlugins.map((pid) => (
                <div key={pid} className={styles.modalStatusRow}>
                  <div className={styles.modalStatusLeft}>
                    <span className={styles.modalStatusName}>
                      {pluginDisplayNames.get(pid) ?? pid}
                    </span>
                  </div>
                  <div className={styles.modalStatusRight}><ProfileStatusBadge state="pending" locale={locale} /></div>
                </div>
              ))}
            </div>
          </>
        ) : null}

        {!nodeSummary && agentRows.length > 0 ? (
          <>
            <div className={styles.modalSectionHead}>
              <span className={styles.modalSectionTitle}>
                {phase === 'ready' ? pm.switchAffectedAgentsTitle : pm.switchLiveStatusTitle}
              </span>
              <span className={`${styles.modalSectionMeta} tabular`}>{agentRows.length}</span>
            </div>
            <div className={styles.modalStatusList} aria-live="polite">
              {agentRows.map((row) => (
                <div key={row.target} className={styles.modalStatusRow}>
                  <div className={styles.modalStatusLeft}>
                    <span className={styles.modalStatusName}>
                      {TARGET_DISPLAY_NAMES[row.target]?.[locale] ?? row.target}
                    </span>
                    {row.plugins.length > 0 ? (
                      <span className={styles.modalStatusNote}>
                        {row.plugins.map((pid) => pluginDisplayNames.get(pid) ?? pid).join(' · ')}
                      </span>
                    ) : null}
                  </div>
                  <div className={styles.modalStatusRight}><ProfileStatusBadge state={row.state} locale={locale} /></div>
                </div>
              ))}
            </div>
          </>
        ) : null}

        {joinedCommandRows.length > 0 ? (
          <>
            <div className={styles.modalSectionHead}>
              <span className={styles.modalSectionTitle}>{pm.switchCommandPackagesTitle}</span>
              <span className={`${styles.modalSectionMeta} tabular`}>
                {joinedCommandRows.length}
              </span>
            </div>
            <div className={styles.modalStatusList}>
              {joinedCommandRows.map((pkg) => (
                <div key={pkg.packageId} className={styles.modalStatusRow}>
                  <div className={styles.modalStatusLeft}>
                    <span className={styles.modalStatusName}>{pkg.selector}</span>
                    {pkg.hasPluginIntent !== undefined ? (
                      <span className={styles.modalStatusNote}>
                        {pkg.hasPluginIntent
                          ? pm.switchCommandPackageManaged
                          : pm.switchCommandPackageStandalone}
                      </span>
                    ) : null}
                  </div>
                  <div className={styles.modalStatusRight}>
                    <ProfileStatusBadge state={pkg.displayState} locale={locale} />
                  </div>
                </div>
              ))}
            </div>
          </>
        ) : null}
      </EffectReview>

      {diagnosticList}
    </>
  );
}
