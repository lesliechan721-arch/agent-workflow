import type { ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import { getMessages } from '../../i18n/messages.ts';
import { getProfileMessages } from './profileMessages.ts';
import type { ProfileSwitchModalProps } from './ProfileSwitchModal.tsx';
import { isSwitchPhaseBusy, type ProfileApplyMode, type SwitchModalPhase } from './profileSwitchModel.ts';
import styles from './ProfilesView.module.css';

interface FooterProps extends Pick<ProfileSwitchModalProps, 'locale' | 'operation' | 'onClose'> {
  phase: SwitchModalPhase;
  lastApplyMode: ProfileApplyMode;
  sourceInvalid: boolean;
  emptyPrune?: boolean;
  onPreview: () => void;
  onApply: (mode: ProfileApplyMode) => void;
  onPreviewUpgrade: () => void;
  onConfirmUpgrade: () => void;
  onBack: () => void;
  onRetryDeliveries?: () => void;
  onRefreshCheck: () => void;
}

export function ProfileSwitchFooter({
  locale, operation, phase, lastApplyMode, sourceInvalid, emptyPrune, onClose, onPreview, onApply,
  onPreviewUpgrade, onConfirmUpgrade, onBack, onRetryDeliveries, onRefreshCheck,
}: FooterProps): ReactElement {
  const pm = getProfileMessages(locale);
  const gm = getMessages(locale);
  const isBusy = isSwitchPhaseBusy(phase);
  const saveOnly = lastApplyMode === 'save-only';
  const close = <button type="button" className="btn btn-quiet" onClick={onClose}>{pm.close}</button>;
  const cancel = <button type="button" className="btn btn-quiet" onClick={onClose}>{pm.cancel}</button>;
  const spinner = <Icon name="spinner" size="xs" className={styles.spin} />;

  switch (phase) {
    case 'previewing':
      return <>
        {cancel}
        <button type="button" className="btn btn-primary" disabled>{gm.previewLoading}</button>
      </>;
    case 'preview-error':
    case 'preview-blocked':
    case 'done-error':
      if (operation?.kind === 'prune' && phase === 'preview-blocked') return <>
        {close}
        <button type="button" className="btn btn-primary" onClick={operation.onEdit}>{pm.actionEdit}</button>
      </>;
      return <>
        {close}
        <button type="button" className="btn btn-primary" onClick={onPreview}>{pm.retryLoad}</button>
      </>;
    case 'blocked':
    case 'upgrade-previewing':
      return <>
        <button type="button" className="btn btn-quiet" disabled={isBusy} onClick={onClose}>{pm.cancel}</button>
        <button type="button" className="btn btn-primary" disabled={isBusy} onClick={onPreviewUpgrade}>
          {isBusy ? <>{spinner}<span>{gm.previewLoading}</span></> : pm.switchBtnUpgradeAndSync}
        </button>
      </>;
    case 'upgrade-confirm':
    case 'upgrading':
      return <>
        <button type="button" className="btn btn-quiet" disabled={isBusy} onClick={onBack}>
          {pm.switchBtnBackToBlocked}
        </button>
        <button type="button" className="btn btn-primary" disabled={isBusy} onClick={onConfirmUpgrade}>
          {isBusy ? <>{spinner}<span>{pm.switchUpgradingTitle}</span></> : pm.switchBtnConfirmUpgrade}
        </button>
      </>;
    case 'ready':
      if (emptyPrune) return close;
      return <>
        {cancel}
        {(!operation || operation.kind === 'edit') && (
          <button type="button" className="btn btn-soft" onClick={() => onApply('save-only')}>
            {pm.btnSaveOnly}
          </button>
        )}
        <button type="button" className="btn btn-primary" disabled={sourceInvalid} onClick={() => onApply('apply')}>
          {operation?.kind === 'prune' ? pm.confirmPrune : operation?.kind === 'rebuild' ? pm.confirmRebuild
            : operation?.kind === 'update' ? pm.updateConfirmBtn
            : operation?.kind === 'edit' ? pm.confirmEdit : pm.btnConfirmSwitch}
        </button>
      </>;
    case 'applying':
    case 'retrying':
      return <button type="button" className="btn btn-primary" disabled>
        {spinner}<span>{phase === 'retrying' ? pm.btnRetrying : pm.btnApplying}</span>
      </button>;
    case 'done-saved-only':
      return <>
        <button type="button" className="btn btn-quiet" onClick={onClose}>{pm.btnApplyLater}</button>
        <button type="button" className="btn btn-primary" onClick={() => onApply('apply-only')}>
          {pm.btnApplyNow}
        </button>
      </>;
    case 'done-partial-apply':
      return <>
        {close}
        <button type="button" className="btn btn-amber-soft" onClick={onRetryDeliveries ?? (() => onApply('apply-only'))}>
          {onRetryDeliveries ? gm.outcomeRetryFailed : pm.btnRetryApply}
        </button>
      </>;
    case 'done-write-failed':
    case 'done-half-write':
      if (operation?.kind === 'prune' || operation?.kind === 'rebuild') return <>
        {close}
        <button type="button" className="btn btn-primary" onClick={onPreview}>{gm.refreshCheck}</button>
      </>;
      return <>
        {close}
        <button type="button" className="btn btn-primary" onClick={() => onApply(saveOnly ? 'save-only' : 'apply')}>
          {saveOnly ? pm.btnRetrySaveOnly : pm.btnReapply}
        </button>
      </>;
    case 'done-disconnected':
    case 'refreshing':
      return <>
        <button type="button" className="btn btn-quiet" disabled={isBusy} onClick={onClose}>{pm.close}</button>
        {operation?.kind !== 'prune' && <button type="button" className="btn btn-amber-soft" disabled={isBusy}
          onClick={() => onApply(saveOnly ? 'save-only' : 'apply-only')}>
          {saveOnly ? pm.btnRetrySaveOnly : pm.btnRetryApply}
        </button>}
        <button type="button" className="btn btn-primary" disabled={isBusy} onClick={onRefreshCheck}>
          {isBusy ? <>{spinner}<span>{pm.btnRefreshingCheck}</span></> : gm.refreshCheck}
        </button>
      </>;
    case 'done-success':
      return <button type="button" className="btn btn-primary" onClick={onClose}>{pm.btnDone}</button>;
  }
}
