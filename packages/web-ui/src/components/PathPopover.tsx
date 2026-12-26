import { useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { getMessages } from '../i18n/messages.ts';
import type { UiLocale } from '../types.ts';
import { useAnchoredPopup } from './CustomSelect.tsx';
import { Icon } from './Icons.tsx';
import { CopyButton } from './TechnicalDetails.tsx';
import styles from './PathPopover.module.css';

export function PathPopover({ items, locale, label }: {
  items: readonly { label: string; path: string }[];
  locale: UiLocale;
  label?: string;
}) {
  const m = getMessages(locale);
  const title = label ?? m.viewPaths;
  const { trigger, panel, host, id, open, close } = useAnchoredPopup(412);
  useLayoutEffect(() => {
    if (!items.length) close(false);
    else if (host) panel.current?.focus({ preventScroll: true });
  }, [host, items.length, close, panel]);
  return <>
    <button type="button" className={styles.trigger} ref={trigger} disabled={!items.length}
      aria-expanded={!!host} aria-haspopup="dialog" aria-controls={host ? id : undefined}
      onClick={() => host ? close() : open()}>
      <Icon name="folder" size="xs" />{title}
    </button>
    {host && createPortal(
      <div popover="manual" className={styles.paths} ref={panel} id={id} tabIndex={-1} role="dialog" aria-label={title}>
        <header><strong>{title}</strong>
          <button type="button" className="icon-btn" aria-label={m.close} onClick={() => close()}>
            <Icon name="close" size="sm" />
          </button>
        </header>
        {items.map(({ label, path }, index) => <div className={styles.row} key={index}>
          <span>{label}</span><CopyButton locale={locale} text={path} />
          <code>{path}</code>
        </div>)}
      </div>, host)}
  </>;
}
