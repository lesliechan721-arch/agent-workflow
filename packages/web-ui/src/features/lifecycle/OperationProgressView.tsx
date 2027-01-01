import { useState } from 'react';
import { humanizeDiagnostic } from '../../i18n/humanizeEffects.ts';
import { getMessages, TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { OperationProgressFrame as Frame, UiLocale } from '../../types.ts';
import styles from './OperationProgressModal.module.css';

export function CheckingBar({ locale }: { locale: UiLocale }) {
  return <progress className={styles.checking} aria-label={getMessages(locale).previewLoading} />;
}

// Keep one row per planned step, in the order of the most recent updates.
export function recordProgress(rows: Frame[], next: Frame): Frame[] {
  const rest = rows.filter(r => r.operationId === next.operationId &&
    (r.stage !== next.stage || r.pluginId !== next.pluginId || r.target !== next.target));
  return [...rest, next];
}

function activity(row: Frame | undefined, locale: UiLocale, pluginDisplayNames?: ReadonlyMap<string, string>) {
  const m = getMessages(locale);
  if (!row) return m.confirmRunning;
  const agent = row.target && TARGET_DISPLAY_NAMES[row.target][locale];
  const pluginLabel = row.pluginId ? (pluginDisplayNames?.get(row.pluginId) ?? row.pluginId) : undefined;
  const name = [pluginLabel, agent].filter(Boolean).join(' · ');
  if (row.status === 'verifying' || row.stage === 'verify')
    return name ? m.progressVerify.replace('{name}', name) : m.progressFinish;
  switch (row.stage) {
    case 'source-sync': return m.progressSource;
    case 'config-write': return row.detailKey === 'host-config-quarantine' ? m.progressQuarantine : m.progressWrite;
    case 'install': return m.stageInstall;
    case 'preflight': return m.stagePreflight;
    case 'cleanup': return m.progressCleanup.replace('{name}', name);
    case 'deliver': return agent && pluginLabel
      ? m.progressUpdate.replace('{plugin}', pluginLabel).replace('{agent}', agent)
      : m.progressUpdating.replace('{name}', name || m.packageLabel);
  }
}

function ProgressGroup({ name, items, locale }: { name: string; items: Frame[]; locale: UiLocale }) {
  const m = getMessages(locale);
  const done = items.filter(row => row.status === 'done').length;
  const active = items.some(row => row.status !== 'done' && row.status !== 'pending');
  const [override, setOverride] = useState<{ active: boolean; open: boolean }>();
  const open = override?.active === active ? override.open : active;
  const status = { pending: m.pending, running: m.running, verifying: m.stageVerify, skipped: m.progressSkip,
    done: m.outcomeSuccess, blocked: m.outcomeBlocked, failed: m.outcomeFailed };
  const stages = { preflight: m.stagePreflight, 'source-sync': m.stageSource, 'config-write': m.stageWrite,
    install: m.stageInstall, deliver: m.packageLabel, cleanup: m.stageCleanup, verify: m.stageVerify };
  return <section className={styles.group}>
    <button type="button" className={styles.toggle} aria-expanded={open} onClick={() => setOverride({ active, open: !open })}>
      <span>{name}</span><span>{done} / {items.length} <span aria-hidden>{open ? '▴' : '▾'}</span></span>
    </button>
    {open && items.map(row => {
      const label = row.target ? TARGET_DISPLAY_NAMES[row.target][locale] : stages[row.stage];
      const value = row.status === 'pending' ? 0 : row.status === 'running' || row.status === 'verifying' ? undefined : 1;
      const reason = row.reasonCode && humanizeDiagnostic({ code: row.reasonCode }, locale);
      return <div className={styles.target} key={row.stage + row.target}>
        <div className={styles.row}><span>{label}</span><small>{status[row.status]}</small></div>
        <progress className={styles.track} aria-label={name + ' · ' + label} value={value} max={1} />
        {reason && <small>{reason.title} · {reason.description}</small>}
      </div>;
    })}
  </section>;
}

export function OperationProgressView({
  rows,
  locale,
  pluginDisplayNames,
}: {
  rows: Frame[];
  locale: UiLocale;
  pluginDisplayNames?: ReadonlyMap<string, string>;
}) {
  const m = getMessages(locale);
  const [expanded, setExpanded] = useState(false);
  const items = rows.filter(row => row.pluginId || row.target);
  const latest = items.at(-1) ?? rows.at(-1);
  const total = latest?.total ?? items.length;
  const current = latest?.current ?? items.filter(r => ['done', 'failed', 'skipped', 'blocked'].includes(r.status)).length;
  const failed = items.filter(r => r.status === 'failed').length;
  const skipped = items.filter(r => r.status === 'skipped' || r.status === 'blocked').length;
  const groups = new Map<string, { label: string; entries: Frame[] }>();
  for (const row of items) {
    const key = row.pluginId ?? '__default__';
    const label = row.pluginId ? (pluginDisplayNames?.get(row.pluginId) ?? row.pluginId) : m.navPlugins;
    if (!groups.has(key)) groups.set(key, { label, entries: [] });
    groups.get(key)!.entries.push(row);
  }
  const active = latest?.operationKind === 'cli-update' ? latest
    : rows.filter(r => r.status === 'running' || r.status === 'verifying').at(-1);
  return <div className={styles.progress}>
    <div role="status">
      {total > 0 && <strong>{Math.round(current * 100 / total)}% · {m.progressCount.replace('{current}', String(current)).replace('{total}', String(total))}</strong>}
      <progress className={styles.track} aria-label={m.progressTotal} max={total || 1} value={total ? current : undefined} />
      <div className={styles.activity}>{activity(active, locale, pluginDisplayNames)}</div>
    </div>
    {(failed > 0 || skipped > 0) && <div className={styles.risk}>
      {[failed && m.progressFailed.replace('{n}', String(failed)), skipped && m.progressSkipped.replace('{n}', String(skipped))].filter(Boolean).join(' · ')}
      <button type="button" className="notice-action" onClick={() => setExpanded(true)}>{m.progressViewIssues}</button>
    </div>}
    {items.length > 0 && <button className={styles.toggle} type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {m.progressDetails.replace('{n}', String(total))}<span aria-hidden>{expanded ? '▴' : '▾'}</span>
    </button>}
    {expanded && <div className={styles.groups} tabIndex={0}>
      {Array.from(groups.values()).sort((a, b) => a.label.localeCompare(b.label)).map(({ label, entries }) =>
        <ProgressGroup key={label} name={label} items={entries} locale={locale} />)}
    </div>}
  </div>;
}
