import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import type { ReactElement } from 'react';
import { humanizeDiagnostic, humanizeEffect, isAdditionalRisk } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { ConfirmationEffect, Diagnostic, LifecycleData, UiLocale } from '../../types.ts';
import styles from './OperationProgressModal.module.css';

export { TechnicalDetails } from '../../components/TechnicalDetails.tsx';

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
  pluginDisplayNames: ReadonlyMap<string, string> | undefined;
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

export function BlockedTargets({ data, locale, onResolve, pluginDisplayNames }: {
  data: LifecycleData;
  locale: UiLocale;
  pluginDisplayNames: ReadonlyMap<string, string> | undefined;
  onResolve?: (pluginId: string, code?: string) => void;
}) {
  const m = getMessages(locale);
  return <>{data.skippedBlockedTargets?.map(({ pluginId, target, blockerCode, scope }, index) => {
    const reason = humanizeDiagnostic({ code: blockerCode }, locale);
    return <div key={index} className={styles.risk}>
      <div className={styles.row}>
        <strong>{[pluginDisplayNames?.get(pluginId) ?? pluginId, target && TARGET_DISPLAY_NAMES[target][locale], scope === 'user' ? m.scopeUser : m.scopeProject].filter(Boolean).join(' · ')}</strong>
        {onResolve && <button className="btn btn-soft" type="button" onClick={() => onResolve(pluginId, blockerCode)}>{m.resolveIssue}</button>}
      </div>
      <strong>{reason.title}</strong> · {reason.description}
    </div>;
  })}</>;
}

export function CleanupLinks({ items, locale, onResolve }: {
  items: readonly PluginSummaryView[];
  locale: UiLocale;
  onResolve: (pluginId: string) => void;
}) {
  const m = getMessages(locale);
  return <>{items.map(p => <div key={p.item.pluginId} className={styles.row}>
    <span>{p.displayName} · {p.cleanup === 'retired-from-source' ? m.retired : m.orphaned}</span>
    <button className="btn btn-soft" type="button" onClick={() => onResolve(p.item.pluginId)}>{m.resolveIssue}</button>
  </div>)}</>;
}
