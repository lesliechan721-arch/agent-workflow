import { Icon } from '../../components/Icons.js';
import { getMessages } from '../../i18n/messages.js';
import type { UiLocale } from '../../types.js';
import type { CliUpdate } from './useCliUpdate.js';
import styles from './CliUpdate.module.css';

export function CliUpdateBanner({ update, locale, onStop }: { update: CliUpdate; locale: UiLocale; onStop: () => void }) {
  const m = getMessages(locale);
  const uncertain = update.upgradeState.kind === 'uncertain';
  const message = update.notice ?? m.cliNew.replace('{version}', update.available ?? '');
  return <div className={`notice-line ${styles.banner} ${uncertain ? 'notice-line-warn' : ''}`}
    role={uncertain ? 'alert' : 'status'}>
    <button type="button" className={styles.view} onClick={update.show} aria-label={m.cliView} title={message}>
      <Icon name={uncertain ? 'warning' : update.restart ? 'check' : 'upgrade'} size="sm" />
      <span className={update.restart ? undefined : styles.summary}>{message}</span>
      <strong>{m.cliView}</strong>
      <Icon name="chevronRight" size="xs" />
    </button>
    {update.restart
      ? <button type="button" className="notice-action" onClick={onStop}>{m.cliStop}</button>
      : <button type="button" className="icon-btn" onClick={update.dismiss} aria-label={m.cliDismiss} title={m.cliDismiss}>
        <Icon name="close" size="sm" />
      </button>}
  </div>;
}
