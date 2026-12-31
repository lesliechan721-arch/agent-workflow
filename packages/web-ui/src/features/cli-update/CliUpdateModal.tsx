import { useState } from 'react';
import { Icon } from '../../components/Icons.js';
import { ModalDialog } from '../../components/ModalDialog.js';
import { cliDiagnostic } from '../../i18n/humanizeEffects.js';
import { getMessages } from '../../i18n/messages.js';
import type { CliInstallMethod, UiLocale } from '../../types.js';
import { OperationProgressView } from '../lifecycle/OperationProgressView.js';
import type { CliUpdate } from './useCliUpdate.js';
import styles from './CliUpdate.module.css';

const installReasons = {
  workspaceCheckout: 'devWorkspaceNotUpgradable',
  npxOrDlxCache: 'cliUpdateEphemeral',
  notWritable: 'cliUpdateNotWritable',
  prefixMismatch: 'cliUpdatePrefixMismatch',
  unknownInstaller: 'cliUpdateUnknownInstaller',
  packageManagerMissing: 'cliUpdatePackageManagerMissing',
} satisfies Record<Extract<CliInstallMethod, { upgradable: false }>['reason'], string>;

function RecoveryCommand({ command, locale }: { command: string; locale: UiLocale }) {
  const m = getMessages(locale);
  const [feedback, setFeedback] = useState<'copied' | 'copyFailed'>();
  async function copy() {
    try {
      await navigator.clipboard.writeText(command);
      setFeedback('copied');
    } catch {
      setFeedback('copyFailed');
    }
  }
  return <div className={styles.command}>
    <code>{command}</code>
    <button className="btn btn-soft" type="button" onClick={() => void copy()}>
      <Icon name="copy" size="sm" />{m.cliCopy}
    </button>
    {feedback && <span role="status">{m[feedback]}</span>}
  </div>;
}

interface Props {
  update: CliUpdate;
  version: string;
  locale: UiLocale;
  onAction: () => void;
}

export function CliUpdateModal({ update, version, locale, onAction }: Props) {
  const m = getMessages(locale);
  const { check, phase, checkError, upgradeState, notice, restart, restartNow, restarting, recovery, available } = update;
  const checking = phase.kind === 'checking';
  const disconnected = phase.kind === 'disconnected';
  const busy = checking || phase.kind === 'saving' || update.running;
  const method = check.installMethod;
  const installation = !method ? m.stateUnconfirmed : method.upgradable
    ? m.cliGlobal.replace('{manager}', method.kind.split('-')[0])
    : { 'dev-workspace': m.cliDev, ephemeral: m.cliEphemeral, unsupported: m.cliUnsupported }[method.kind];
  const reason = method && !method.upgradable ? installReasons[method.reason] : undefined;
  const target = upgradeState.kind === 'uncertain' ? upgradeState.targetVersion
    : upgradeState.kind === 'none' ? check.latestVersion : upgradeState.installedVersion;
  const auto = check.preferences?.autoUpdate ?? false;
  const command = recovery || (!restart && (reason || phase.kind === 'failed' && phase.operation === 'install'))
    ? method?.displayCommand : null;
  const canInstall = !restart && !disconnected && available && method?.upgradable && update.install;

  return <ModalDialog open title={m.cliTitle} closeLabel={m.close} onClose={update.close}
    dismissible={!update.running}
    footer={!update.running && (restart ? <button type="button" className="btn btn-primary"
      disabled={Boolean(restartNow && checking)} onClick={onAction}>
      <Icon name={restartNow ? 'refresh' : 'quit'} size="sm" />{restartNow ? m.cliRestartNow : m.cliStop}
    </button> : <>
      <button type="button" className="btn btn-soft" disabled={busy} onClick={() => void update.refresh()}>
        <Icon name="refresh" size="sm" />{disconnected ? m.refreshCheck : m.outcomeRePreview}
      </button>
      {canInstall && <button type="button" className="btn btn-primary" disabled={busy} onClick={canInstall}>
        <Icon name="upgrade" size="sm" />{m.cliInstall}
      </button>}
    </>)}>
    <dl className={styles.details}>
      <div><dt>{m.cliCurrent}</dt><dd><code>v{version}</code></dd></div>
      <div><dt>{restart ? m.cliTarget : m.cliLatest}</dt>
        <dd className={available ? styles.newVersion : undefined}>
          {checking && !restart ? m.checkingUpdates : target ? <code>v{target}</code> : m.stateUnconfirmed}
        </dd>
      </div>
      <div><dt>{m.cliChannel}</dt><dd>{version.split('+')[0].includes('-') ? m.cliBeta : m.cliStable}</dd></div>
      <div><dt>{m.cliMethod}</dt><dd>{installation}</dd></div>
    </dl>
    <div className={styles.preference}>
      <div>{m.cliAuto}<p className={styles.hint}>{m.cliAutoHint}</p></div>
      <button type="button" role="switch" className="switch-btn" aria-label={m.cliAuto} aria-checked={auto}
        disabled={busy || restart || disconnected || !update.save} onClick={() => void update.save?.(!auto)}>
        <span className="switch-track"><span className="switch-thumb" /></span>
      </button>
    </div>
    {phase.kind === 'running' && <OperationProgressView rows={phase.rows} locale={locale} />}
    {notice ? <div role={recovery ? 'alert' : 'status'} className={recovery ? styles.warning : styles.success}>
      <strong>{notice}</strong>
      {recovery && <p>{m.cliVerifyHint}</p>}
      {restartNow && !restarting && <p>{m.cliRestartHint}</p>}
    </div> : <>
      {!checking && checkError && <p role="alert" className="inline-error">{cliDiagnostic(checkError, locale, m.cliCheckFailed)}</p>}
      {disconnected && <p role="alert" className="inline-error">{m.streamDisconnected}</p>}
      {phase.kind === 'failed' && reason !== phase.code && <p role="alert" className="inline-error">
        {cliDiagnostic(phase.code, locale, phase.operation === 'save' ? m.cliSaveFailed : m.cliUpdateFailed)}
      </p>}
      {reason && <p className={styles.warning}>{cliDiagnostic(reason, locale, m.cliUnsupported)}</p>}
      {!busy && !available && !checkError && check.latestVersion && <p role="status" className={styles.success}>{m.sourceUpToDate}</p>}
    </>}
    {command && <RecoveryCommand key={command} command={command} locale={locale} />}
  </ModalDialog>;
}
