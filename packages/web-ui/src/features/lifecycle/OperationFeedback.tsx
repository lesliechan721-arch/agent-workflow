import type { PluginSummaryView } from '../../utils/pluginStatus.ts';
import type { ReactElement } from 'react';
import { humanizeDiagnostic, humanizeEffect, isAdditionalRisk } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { ConfirmationEffect, Diagnostic, LifecycleRequest, PlatformTarget, UiLocale } from '../../types.ts';
import { hostConfigFile, hostConfigFiles, type HostConfigFile } from '../../utils/hostConfig.js';
import type { Receipt } from './lifecyclePlan.js';
import styles from './OperationProgressModal.module.css';

export { TechnicalDetails } from '../../components/TechnicalDetails.tsx';

export function Diagnostics({ items, locale }: { items: readonly Diagnostic[]; locale: UiLocale }): ReactElement {
  const unique = new Map<string, Diagnostic>();
  for (const item of items) {
    const { code, subject, detail } = item;
    const key = JSON.stringify([code, subject?.target, subject?.scope, detail?.path, detail?.reasonCode]);
    if (!unique.has(key)) unique.set(key, item);
  }
  return <>
    {[...unique].map(([key, item]) => {
      const text = humanizeDiagnostic(item, locale);
      return <p className={styles.note} key={key}><strong>{text.title}</strong> · {text.description}</p>;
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
      const globalReset = item.code === 'recoverHostConfig' && item.impact === 'user-wide';
      return <div className={globalReset ? styles.risk + ' ' + styles.error : styles.row} key={i}
        role={globalReset ? 'alert' : undefined}>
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

export type ResolveIssue =
  | (HostConfigFile & { pluginId?: string })
  | { pluginId: string; target?: PlatformTarget | null; scope?: 'user' | 'project'; code?: string };

export function BlockedTargets({ result, locale, onResolve, pluginDisplayNames, continuation }: {
  result: Receipt['result'];
  continuation?: LifecycleRequest;
  locale: UiLocale;
  pluginDisplayNames: ReadonlyMap<string, string> | undefined;
  onResolve?: (issue: ResolveIssue) => void;
}) {
  const m = getMessages(locale);
  const { data, diagnostics } = result;
  const skipped = data.skippedBlockedTargets ?? [];
  const files = hostConfigFiles(diagnostics, data.rootResults);
  const actions = result.status === 'blocked' || result.status === 'partial'
    ? result.nextActions.filter(action => {
      if (action.kind !== 'command') return true;
      const [aw, command, verb, target, flag, scope] = action.argv;
      if (aw !== 'aw') return true;
      if (continuation && command === 'plugin' && verb === 'sync') {
        const args = [...continuation.plugins ?? [], '--context', continuation.context, '--target', continuation.targets?.[0]];
        return action.argv.length !== args.length + 3 || args.some((arg, i) => arg !== action.argv[i + 3]);
      }
      return !(onResolve && command === 'target' && verb === 'recover-config' && flag === '--scope'
        && files.some(file => file.target === target && file.scope === scope));
    }) : [];
  function row(key: string, issue: ResolveIssue, diagnostic: Pick<Diagnostic, 'code' | 'detail'>) {
    const { pluginId, target, scope } = issue;
    const reason = humanizeDiagnostic(diagnostic, locale);
    const name = pluginId && (pluginDisplayNames?.get(pluginId) ?? pluginId);
    const label = [name, target && TARGET_DISPLAY_NAMES[target][locale], scope === 'user' ? m.scopeUser : m.scopeProject].filter(Boolean).join(' · ');
    return <div key={key} className={styles.risk}>
      <div className={styles.row}>
        <strong>{label}</strong>
        {onResolve && <button className="btn btn-soft" type="button" onClick={() => onResolve(issue)}
          aria-label={'path' in issue ? label + ' · ' + m.recoverSettings : undefined}>
          {'path' in issue ? m.recoverSettings : m.resolveIssue}
        </button>}
      </div>
      <strong>{reason.title}</strong> · {reason.description}
    </div>;
  }
  return <>
    {files.map(({ key, diagnostic, code, target, scope, path }) => {
      const pluginId = diagnostic.subject?.pluginId
        ?? skipped.find(item => item.target === target && item.blockerCode === code)?.pluginId
        ?? data.rootResults?.find(item => item.target === target && item.blockerCodes.includes(code))?.pluginId
        ?? data.nodeResults?.find(item => item.target === target && item.blockerCodes?.includes(code))?.pluginId;
      return row(key, { pluginId, target, scope, path, code }, diagnostic);
    })}
    {skipped.map(({ pluginId, target, blockerCode: code, scope }, index) =>
      files.some(file => file.target === target && file.code === code) ? null
        : row(String(index), { pluginId, target, scope, code }, { code }))}
    <Diagnostics items={diagnostics.filter(d => !hostConfigFile(d))} locale={locale} />
    {!!actions.length && <section className={styles.note}>
      <strong>{m.nextSteps}</strong>
      {actions.map((action, index) => action.kind === 'manual' ? <p key={index}>{action.message}</p>
        : <div key={index}><code>{action.argv.join(' ')}</code></div>)}
    </section>}
  </>;
}

export function CleanupLinks({ items, locale, onResolve }: {
  items: readonly PluginSummaryView[];
  locale: UiLocale;
  onResolve: (issue: ResolveIssue) => void;
}) {
  const m = getMessages(locale);
  return <>{items.map(p => <div key={p.item.pluginId} className={styles.row}>
    <span>{p.displayName} · {p.cleanup === 'retired-from-source' ? m.retired : m.orphaned}</span>
    <button className="btn btn-soft" type="button" onClick={() => onResolve({ pluginId: p.item.pluginId })}>{m.resolveIssue}</button>
  </div>)}</>;
}
