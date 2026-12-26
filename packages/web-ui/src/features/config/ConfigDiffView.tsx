import { TechnicalDetails } from '../../components/TechnicalDetails.tsx';
import type { UiLocale } from '../../types.ts';
import { getConfigMessages } from './configMessages.ts';
import { redactedPatch, type ConfigDiffChange, type StructuredDiffNode } from './structuredDiff.ts';
import styles from './ConfigDiffView.module.css';

export { buildStructuredDiffNodes, type StructuredDiffNode } from './structuredDiff.ts';

export function ConfigDiffView({ nodes, locale, patch }: {
  nodes: readonly StructuredDiffNode[];
  locale: UiLocale;
  patch?: readonly ConfigDiffChange[];
}) {
  const m = getConfigMessages(locale);
  const labels = { add: m.diffAdd, change: m.diffChange, remove: m.diffRemove, unset: m.diffUnset };
  function rows(entries: readonly StructuredDiffNode[]) {
    return entries.map(node => <div className={styles.row} key={node.key}>
      <div className={styles.heading}>
        <strong>{node.title}</strong>
        {node.kind !== 'array' && <span data-op={node.op}>{labels[node.op]}</span>}
      </div>
      {node.kind === 'scalar' ? <>
        <div className={styles.values}>
          <del>{node.oldDisplay}</del><span aria-hidden="true">→</span>
          <strong className={node.sensitive ? styles.warning : undefined}>{node.newDisplay}</strong>
        </div>
        {node.sensitive === 'clear' && <div role="alert" className={styles.warning}>{m.clearRisk}</div>}
        {node.fallbackNote && <div className={styles.note}>{node.fallbackNote}</div>}
      </> : <>
        <div className={styles.children}>
          {node.kind === 'object' ? rows(node.children) : node.items.map((item, index) =>
            <div className={styles.item} key={index}>
              <div className={styles.heading}><span data-op={item.op}>{labels[item.op]}</span>
                <strong>{item.label}</strong>{item.summary}</div>
              {item.children && rows(item.children)}
            </div>)}
        </div>
        {node.unchangedCount > 0 &&
          <div className={styles.note}>{m.diffUnchanged.replace('{n}', String(node.unchangedCount))}</div>}
      </>}
    </div>);
  }
  return <div className={styles.diff}>
    {rows(nodes)}
    {patch && <TechnicalDetails locale={locale} summary={m.technicalPatch} value={redactedPatch(patch)} />}
  </div>;
}
