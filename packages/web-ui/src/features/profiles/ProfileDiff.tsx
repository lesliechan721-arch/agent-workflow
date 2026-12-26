import { useEffect, useMemo, useState } from 'react';
import { contextRefToQuery, type ApiClient } from '../../api/apiClient.ts';
import { TechnicalDetails } from '../../components/TechnicalDetails.tsx';
import type { ActiveWorkContextRef, ConfigProfileFieldDiffDto, UiLocale } from '../../types.ts';
import { buildStructuredDiffNodes, ConfigDiffView } from '../config/ConfigDiffView.tsx';
import type { ConfigSchemaData } from '../config/configTypes.ts';
import type { ConfigDiffChange } from '../config/structuredDiff.ts';
import {
  type DiffGroup, formatLayerLabel, formatUnsetProjection, groupDiffsByPluginLayer, splitPluginId,
} from './profileHelpers.ts';
import { formatProfileCount, formatProfileMessage, getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

interface Props {
  locale: UiLocale;
  activeContext: ActiveWorkContextRef;
  apiClient: ApiClient;
  pluginDisplayNames: ReadonlyMap<string, string>;
  diffs: readonly ConfigProfileFieldDiffDto[];
  showEmpty?: boolean;
}

function LayerChanges({ group, locale, activeContext, apiClient, pluginDisplayNames }: Omit<Props, 'diffs'> & { group: DiffGroup }) {
  const { pluginId, layer, items } = group;
  const pm = getProfileMessages(locale);
  const contextQuery = useMemo(() => contextRefToQuery(activeContext), [activeContext]);
  const requestKey = `${pluginId}\0${layer}\0${locale}\0${contextQuery.context}\0${contextQuery.projectRoot ?? ''}`;
  const [schemaState, setSchemaState] = useState<{ key: string; fields?: ConfigSchemaData['fields'] } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const { sourceId, pluginName } = splitPluginId(pluginId);
    // Missing sources can still have a readable, redacted diff. Keep the field keys in that case.
    function settle(fields?: ConfigSchemaData['fields']) {
      if (!controller.signal.aborted) setSchemaState({ key: requestKey, fields });
    }
    void apiClient.getPluginConfig(sourceId, pluginName, contextQuery, locale,
      layer === 'common' ? undefined : layer, controller.signal).then(({ schema }) => {
      const data: ConfigSchemaData = schema.result.data;
      settle(schema.result.status === 'success' ? data.fields : undefined);
    }, () => settle());
    return () => controller.abort();
  }, [pluginId, layer, locale, apiClient, contextQuery, requestKey]);

  const header = <div className={styles.diffGroupHead}>
    <span className={styles.diffPluginName}>
      {pluginDisplayNames.get(pluginId) ?? pluginId} · {formatLayerLabel(layer, locale)}
    </span>
    <span className={styles.diffLayerMeta}>{formatProfileCount(items.length, pm.diffGroupCountOne, pm.diffGroupCount)}</span>
  </div>;
  if (schemaState?.key !== requestKey) {
    return <div className={styles.diffGroup}>
      {header}
      <p className="modal-copy" role="status">{pm.loadingDetail}</p>
    </div>;
  }

  const { fields } = schemaState;
  const changes: ConfigDiffChange[] = [];
  const notes = [];
  for (const item of items) {
    if (item.kind === 'unchanged') continue;
    const key = item.fieldKey;
    const field = fields && Object.hasOwn(fields, key) ? fields[key] : undefined;
    changes.push({ key, field, op: item.kind, oldValue: item.currentValue, newValue: item.targetValue });
    if (item.kind === 'unset' && !field?.sensitive) {
      const projection = formatUnsetProjection(item.effectiveAfterUnset, locale, { key, field });
      notes.push(<div className={styles.diffIssueNote} key={key} data-invalid={item.effectiveAfterUnset?.validity === 'invalid'}>
        <strong>{field?.title ?? key}</strong> · <span>{projection.text}</span>
        {projection.restored && <ConfigDiffView locale={locale} nodes={[projection.restored]} />}
        {projection.issueMessages.map(message => <div key={message}>{message}</div>)}
        {projection.rawIssueMessages.length > 0 &&
          <TechnicalDetails locale={locale} value={projection.rawIssueMessages.join('\n')} />}
      </div>);
    }
  }
  return <div className={styles.diffGroup}>
    {header}
    <ConfigDiffView locale={locale} nodes={buildStructuredDiffNodes(changes, locale)} patch={changes} />
    {notes}
  </div>;
}

export function ProfileDiff({ diffs, showEmpty = true, ...props }: Props) {
  const pm = getProfileMessages(props.locale);
  const changed = diffs.filter(item => item.kind !== 'unchanged');
  const unchanged = diffs.filter(item => item.kind === 'unchanged');
  return <div className={styles.diffGroups}>
    {showEmpty && !changed.length && <p className="modal-copy">{pm.noChanges}</p>}
    {groupDiffsByPluginLayer(changed).map(group => <LayerChanges key={group.key} group={group} {...props} />)}
    {unchanged.length > 0 && <details className="quiet-disclosure">
      <summary>{formatProfileMessage(pm.unchangedFold, { n: unchanged.length })}</summary>
      {groupDiffsByPluginLayer(unchanged).map(group => <p key={group.key}>
        {props.pluginDisplayNames.get(group.pluginId) ?? group.pluginId} · {formatLayerLabel(group.layer, props.locale)}
        {' · '}{group.items.map(item => item.fieldKey).join(', ')}
      </p>)}
    </details>}
  </div>;
}
