import { Icon } from '../../components/Icons.js';
import { getMessages } from '../../i18n/messages.js';
import type { UiLocale } from '../../types.js';
import type { CliUpdate } from './useCliUpdate.js';
import styles from './CliUpdate.module.css';

export function CliUpdateBanner({ update, locale, onAction }: { update: CliUpdate; locale: UiLocale; onAction: () => void }) {
  const m = getMessages(locale);
  const { recovery, restartNow } = update;
  const message = update.notice ?? m.cliNew.replace('{version}', update.available ?? '');
  return <div className={`notice-line ${styles.banner} ${recovery ? 'notice-line-warn' : ''}`}
    role={recovery ? 'alert' : 'status'}>
    <button type="button" className={styles.view} onClick={update.show} aria-label={m.cliView} title={message}>
      <Icon name={recovery ? 'warning' : update.restart ? 'check' : 'upgrade'} size="sm" />
      <span className={update.restart ? undefined : styles.summary}>{message}</span>
      <strong>{m.cliView}</strong>
      <Icon name="chevronRight" size="xs" />
    </button>
    {update.restart
      ? <button type="button" className="notice-action" onClick={onAction}
        disabled={Boolean(restartNow && update.phase.kind === 'checking')}>
        {restartNow ? m.cliRestartNow : m.cliStop}
      </button>
      : <button type="button" className="icon-btn" onClick={update.dismiss} aria-label={m.cliDismiss} title={m.cliDismiss}>
        <Icon name="close" size="sm" />
      </button>}
  </div>;
}
