import { useEffect, useRef, useState, type ReactNode } from 'react';
import { getMessages } from '../i18n/messages.ts';
import type { UiLocale } from '../types.ts';
import { Icon } from './Icons.tsx';
import styles from './TechnicalDetails.module.css';

export function CopyButton({ text, locale, label }: { text: string; locale: UiLocale; label?: string }) {
  const m = getMessages(locale);
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const attempt = useRef(0);
  const timer = useRef<number>(undefined);

  useEffect(() => {
    setStatus('idle');
    return () => {
      attempt.current++;
      window.clearTimeout(timer.current);
    };
  }, [text]);

  async function copy() {
    const current = ++attempt.current;
    window.clearTimeout(timer.current);
    try {
      await navigator.clipboard.writeText(text);
      if (current === attempt.current) setStatus('copied');
    } catch {
      if (current === attempt.current) setStatus('failed');
    }
    if (current === attempt.current) timer.current = window.setTimeout(() => setStatus('idle'), 2000);
  }

  return <button type="button" className={styles.copy} aria-live="polite"
    onClick={event => { event.stopPropagation(); void copy(); }}>
    <Icon name={status === 'copied' ? 'check' : 'copy'} size="xs" />
    {status === 'copied' ? m.copied : status === 'failed' ? m.copyManually : label ?? m.copyCommand}
  </button>;
}

export function TechnicalDetails({ value, locale, summary, children }: {
  value: unknown;
  locale: UiLocale;
  summary?: string;
  children?: ReactNode;
}) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? '';
  return <details className={styles.details}>
    <summary>{summary ?? getMessages(locale).confirmTechDetails}</summary>
    {children}
    <div className={styles.block}>
      <CopyButton locale={locale} text={text} />
      <pre>{text}</pre>
    </div>
  </details>;
}
