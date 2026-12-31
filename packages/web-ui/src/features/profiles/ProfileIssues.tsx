import type { ConfigProfileIssueItem, UiLocale } from '../../types.ts';
import { formatLayerLabel, splitPluginId } from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

export function issueReason(issue: ConfigProfileIssueItem, locale: UiLocale): string {
  const m = getProfileMessages(locale);
  switch (issue.kind) {
    case 'unknownField': return m.removedField;
    case 'unknownLayer': return m.removedLayer;
    case 'pluginNotConfigurable': return m.noConfig;
    case 'platformOnlyInCommon': return m.agentOnly;
    case 'sensitiveField': return m.nowSecret;
    case 'pluginUnavailable': return m.removedPlugin;
    case 'layerDisabled': return m.disabledNote;
    case 'sourceMissing': return m.diagProfileSourceMissing;
    case 'sourceIdentityMismatch': return m.diagProfileSourceIdentityMismatch;
    case 'invalidReference': return m.issueValueRef;
    case 'invalidValue':
      switch (issue.reasonCode) {
        case 'choice': return m.badChoice;
        case 'type': return m.badType;
        case 'const': return m.badConst;
        case 'range': return m.badRange;
        case 'format': return m.badFormat;
        case 'required': return m.issueRequired;
        case 'valueRef': return m.issueValueRef;
        case 'platformOnlyProperty': return m.badProperty;
        default: return m.badConstraint;
      }
  }
}

export function ProfileIssues({ issues, locale, pluginDisplayNames, onLocate, saving }: {
  issues: readonly ConfigProfileIssueItem[];
  locale: UiLocale;
  pluginDisplayNames: ReadonlyMap<string, string>;
  onLocate?: (issue: ConfigProfileIssueItem) => void;
  saving?: boolean;
}) {
  if (!issues.length) return null;
  return <ul className={styles.issues}>
    {issues.map((issue, index) => {
      const { pluginId, layer, fieldKey, kind, severity } = issue;
      const source = kind === 'sourceMissing' || kind === 'sourceIdentityMismatch'
        ? issue.sourceId ?? splitPluginId(pluginId).sourceId : undefined;
      const label = [pluginDisplayNames.get(pluginId) ?? pluginId, source, layer && formatLayerLabel(layer, locale), fieldKey]
        .filter(Boolean).join(' · ');
      return <li key={index} data-severity={severity}>
        <span><strong>{label}</strong> · {issueReason(issue, locale)}</span>
        {onLocate && <button className="btn btn-quiet" type="button" disabled={saving}
          onClick={() => onLocate(issue)}>{getProfileMessages(locale).editorValidateJump}</button>}
      </li>;
    })}
  </ul>;
}
