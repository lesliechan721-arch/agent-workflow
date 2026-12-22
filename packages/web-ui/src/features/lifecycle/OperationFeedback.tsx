import type { ReactElement } from 'react';
import { humanizeDiagnostic, humanizeEffect, isAdditionalRisk } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { ConfirmationEffect, Diagnostic, OperationProgressFrame, UiLocale } from '../../types.ts';
import styles from './OperationProgressModal.module.css';

export function TechnicalDetails({ value, locale }: { value: unknown; locale: UiLocale }): ReactElement {
  return (
    <details className={styles.details}>
      <summary>{getMessages(locale).confirmTechDetails}</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}

export function Diagnostics({ items, locale }: { items: readonly Diagnostic[]; locale: UiLocale }): ReactElement {
  return <>
    {items.map((item, index) => {
      const text = humanizeDiagnostic(item, locale);
      return <p className={styles.note} key={index}><strong>{text.title}</strong> · {text.description}</p>;
    })}
  </>;
}

export function EffectReview({ effects, locale, disclosed, pluginDisplayNames }: {
  effects: readonly ConfirmationEffect[];
  locale: UiLocale;
  disclosed?: readonly string[];
  pluginDisplayNames?: ReadonlyMap<string, string>;
}): ReactElement | null {
  const m = getMessages(locale);
  const extra = disclosed && effects.filter(e => isAdditionalRisk(e, disclosed));
  const expected = effects.filter(e => !extra?.includes(e));
  function rows(items: readonly ConfirmationEffect[]) {
    return items.map((item, i) => {
      const { title, description, context } = humanizeEffect(item, locale, pluginDisplayNames);
      return <div className={styles.row} key={i}>
        <div><strong>{title}</strong>{context && ` · ${context}`}<div>{description}</div></div>
      </div>;
    });
  }
  return <>
    {!!extra?.length && <section className={styles.risk} role="alert">
      <strong>{m.extraImpact}</strong>{rows(extra)}
    </section>}
    {!!expected.length && <section className={styles.note}>
      <strong>{m.confirmEffectsHeading}</strong>{rows(expected)}
    </section>}
  </>;
}

export function recordProgress(rows: OperationProgressFrame[], next: OperationProgressFrame): OperationProgressFrame[] {
  const index = rows.findIndex(r => r.operationId === next.operationId && r.stage === next.stage
    && r.pluginId === next.pluginId && r.target === next.target);
  if (index < 0) return [...rows, next];
  return rows.map((r, i) => i === index ? next : r);
}

export function LiveProgress({ rows, locale }: { rows: OperationProgressFrame[]; locale: UiLocale }): ReactElement {
  const m = getMessages(locale);
  const stages = {
    preflight: m.stagePreflight, 'source-sync': m.stageSource, 'config-write': m.stageWrite,
    deliver: m.stageDeliver, cleanup: m.stageCleanup, verify: m.stageVerify,
  };
  const status = { pending: m.pending, running: m.running, done: m.outcomeSuccess, blocked: m.outcomeBlocked, failed: m.outcomeFailed };
  return (
    <div role="status">
      <p className={styles.note}>{m.confirmRunning}</p>
      {!rows.length && <progress className={styles.track} aria-label={m.confirmRunning} />}
      {rows.map((row, i) => {
        const label = [row.pluginId, row.target && TARGET_DISPLAY_NAMES[row.target]?.[locale], stages[row.stage]].filter(Boolean).join(' · ');
        const value = row.status === 'done' ? 1 : row.status === 'pending' ? 0
          : row.total && row.current !== undefined ? row.current / row.total : undefined;
        return <div key={i} className={styles.job}>
          <span>{label}</span>
          <progress aria-label={label} className={styles.track} value={value} max={1} />
          <small>{status[row.status]}{row.total && row.current !== undefined ? ` ${row.current}/${row.total}` : ''}</small>
        </div>;
      })}
    </div>
  );
}
