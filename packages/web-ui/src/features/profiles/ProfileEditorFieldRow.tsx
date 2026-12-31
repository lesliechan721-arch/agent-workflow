import { useMemo, type ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import type { ConfigProfileIssueItem, ConfigProfileLayerSnapshotDto, UiLocale } from '../../types.ts';
import { CollectionSection } from '../config/CollectionSection.tsx';
import { ConfigDiffView } from '../config/ConfigDiffView.tsx';
import { ConfigTopLevelFieldControl, type ConfigTopLevelFieldControlProps } from '../config/ConfigFormBody.tsx';
import { countSectionItems, deriveConfigSections } from '../config/configEngine.ts';
import { getConfigMessages } from '../config/configMessages.ts';
import type { ConfigFieldEntry, ConfigSchemaData, ConfigSchemaField } from '../config/configTypes.ts';
import { KvDraftContext, type KvDraftStore } from '../config/FieldRenderers.tsx';
import configStyles from '../config/ConfigWorkspace.module.css';
import { issueReason } from './ProfileIssues.tsx';
import { formatUnsetProjection, getFieldMode, type FieldMode } from './profileHelpers.ts';
import { getProfileMessages } from './profileMessages.ts';
import styles from './ProfilesView.module.css';

interface RowProps {
  issue?: ConfigProfileIssueItem;
  fieldKey: string;
  locale: UiLocale;
  saving: boolean;
  mode: FieldMode;
  isRedacted: boolean;
  onSetMode: (key: string, mode: FieldMode) => void;
}

type FieldControls = Pick<ConfigTopLevelFieldControlProps,
  'isCommonLayer' | 'localValues' | 'validationErrors' | 'externalPluginValues' | 'availablePlatforms' | 'onSwitchPlatform'
> & {
  presentation: ConfigSchemaData['presentation'];
  onChangeField: (key: string, value: unknown) => void;
};

export function ProfileOfflineFieldRow({
  fieldKey: key, field, entry, locale, saving, mode, isRedacted, issue, onSetMode,
  isPrimaryCollection, presentation, onChangeField, ...controls
}: RowProps & FieldControls & {
  field: ConfigSchemaField;
  entry?: ConfigFieldEntry;
  isPrimaryCollection: boolean;
}): ReactElement | null {
  if (!field) return null;
  const pm = getProfileMessages(locale);
  const { localValues, isCommonLayer } = controls;
  const label = field.title ?? key;

  if (field.sensitive || (isCommonLayer && field.platformOnly)) {
    if (mode === 'set' && issue) return <ProfileUnknownFieldRow fieldKey={key} locale={locale}
      saving={saving} mode={mode} isRedacted={isRedacted} issue={issue} onSetMode={onSetMode} />;
    return (
      <div className={styles.offlineFieldRow}>
        <div className={styles.offlineFieldTop}>
          <div className={styles.offlineFieldTitleLine}>
            <span className={styles.offlineFieldTitle}>{label}</span>
          </div>
        </div>
        {field.sensitive ? (
          <div className={`${styles.fieldStateCopy} ${styles.fieldStateCopyLocked}`}>
            <Icon name="lock" size="xs" />
            <span>{pm.editorSensitiveLockedCopy}</span>
          </div>
        ) : (
          <div className={styles.fieldStateCopy}>{pm.editorPlatformOnlyCopy}</div>
        )}
      </div>
    );
  }

  const effectiveControlValue =
    isRedacted && localValues[key] === '[redacted]' ? undefined : localValues[key];
  const isCollectionField =
    (field.type === 'array' && field.items?.type === 'object')
    || (field.type === 'object' && Boolean(field.properties));

  const controlProps = {
    ...controls, fieldKey: key, field, locale, value: effectiveControlValue,
    onChange: (value: unknown) => onChangeField(key, value),
  };
  const modeSelector = (
    <div
      className="segmented"
      role="group"
      aria-label={`${label}${pm.editorModeAriaSuffix}`}
    >
      <button
        type="button"
        className="seg-btn"
        disabled={saving}
        aria-pressed={mode === 'set'}
        onClick={() => onSetMode(key, 'set')}
      >
        {pm.editorModeSet}
      </button>
      <button
        type="button"
        className={`seg-btn ${styles.segAmber}`}
        disabled={saving}
        aria-pressed={mode === 'clear'}
        onClick={() => onSetMode(key, 'clear')}
      >
        {pm.editorModeUnset}
      </button>
    </div>
  );

  let bodyNode: ReactElement;
  if (mode === 'clear') {
    const fallbackProj = entry?.fallback
      ? formatUnsetProjection(
          {
            validity: entry.fallback.state ?? 'missing',
            sourceLayer:
              entry.fallback.sourceLayer === 'common'
                ? 'common'
                : entry.fallback.sourceLayer === 'default'
                  ? 'default'
                  : 'missing',
            value: entry.fallback.effectiveValue,
            issues: (entry.fallback.issues ?? []).map((iss) => ({
              type: 'invalid-config' as const,
              code: iss.code,
              key,
              message: iss.message ?? '',
            })),
          },
          locale, { key, field },
        )
      : null;
    bodyNode = (
      <div className={`${styles.fieldStateCopy} ${styles.fieldStateCopyWarn}`}>
        <div>{pm.editorUnsetCopy}</div>
        {fallbackProj ? <div>{fallbackProj.text}</div> : null}
        {fallbackProj?.restored && <ConfigDiffView locale={locale} nodes={[fallbackProj.restored]} />}
      </div>
    );
  } else if (isCollectionField && isPrimaryCollection) {
    bodyNode = (
      <CollectionSection {...controlProps} entry={entry} isDirty={false} canRestore={false}
        presentation={presentation} hideHeader onRestore={() => onSetMode(key, 'clear')} />
    );
  } else {
    bodyNode = <ConfigTopLevelFieldControl {...controlProps} hideTitleRow />;
  }

  return (
    <div className={styles.offlineFieldRow} tabIndex={-1} data-field={key}>
      <div className={styles.offlineFieldTop}>
        <div className={styles.offlineFieldTitleLine}>
          <span className={styles.offlineFieldTitle}>{label}</span>
        </div>
        {modeSelector}
      </div>
      {field.description ? <p className={styles.offlineFieldDesc}>{field.description}</p> : null}
      {issue || isRedacted ? (
        <div className={`${styles.fieldStateCopy} ${styles.fieldStateCopyWarn}`} role="alert">
          {issue ? issueReason(issue, locale) : pm.editorRedactedFieldNotice}
        </div>
      ) : null}
      {bodyNode}
    </div>
  );
}

export function ProfileUnknownFieldRow({
  fieldKey: key, locale, saving, mode, isRedacted, issue, onSetMode,
}: RowProps): ReactElement {
  const pm = getProfileMessages(locale);
  return (
    <div className={styles.offlineFieldRow} tabIndex={-1} data-field={key}>
      <div className={styles.offlineFieldTop}>
        <div className={styles.offlineFieldTitleLine}>
          <span className={styles.offlineFieldTitle}>{key}</span>
        </div>
        <div className="segmented" role="group" aria-label={`${key}${pm.editorModeAriaSuffix}`}>
          <button
            type="button"
            className={`seg-btn ${styles.segAmber}`}
            disabled={saving}
            aria-pressed={mode === 'clear'}
            onClick={() => onSetMode(key, 'clear')}
          >
            {pm.clearItem}
          </button>
        </div>
      </div>
      <div className={`${styles.fieldStateCopy} ${styles.fieldStateCopyWarn}`} role="alert">
        <code>[redacted]</code> · {issue ? issueReason(issue, locale)
          : isRedacted ? pm.editorRedactedFieldNotice : pm.editorUnknownFieldNotice}
      </div>
    </div>
  );
}

export function ProfileEditorFields({
  locale, saving, fields, entriesByKey, activeSectionId, onSectionChange, activeLayerKey,
  activeSnapshot, isRedacted, onSetMode, kvDraftStore, issues, ...controls
}: FieldControls & Pick<RowProps, 'locale' | 'saving' | 'onSetMode'> & {
  issues: readonly ConfigProfileIssueItem[];
  fields: Record<string, ConfigSchemaField>;
  entriesByKey: Record<string, ConfigFieldEntry>;
  activeSectionId: string;
  onSectionChange: (id: string) => void;
  activeLayerKey: string;
  activeSnapshot: ConfigProfileLayerSnapshotDto | undefined;
  isRedacted: (key: string) => boolean;
  kvDraftStore: KvDraftStore;
}): ReactElement {
  const cm = getConfigMessages(locale);
  const { presentation, localValues, isCommonLayer } = controls;
  const { sections, showTabs } = useMemo(
    () => deriveConfigSections(fields, presentation, cm.sectionGeneral),
    [fields, presentation, cm.sectionGeneral],
  );

  const activeSection = useMemo(
    () => sections.find((s) => s.id === activeSectionId) ?? sections[0] ?? null,
    [sections, activeSectionId],
  );
  const unknownKeys = useMemo(() => {
    if (!activeSnapshot) return [];
    const known = new Set(Object.keys(fields));
    return Object.keys(activeSnapshot.set).filter((key) => !known.has(key));
  }, [activeSnapshot, fields]);

  function rowProps(key: string): RowProps {
    return { fieldKey: key, issue: issues.find(i => i.fieldKey === key), locale, saving, mode: getFieldMode(activeSnapshot, key), isRedacted: isRedacted(key), onSetMode };
  }

  return (
    <>
      {showTabs ? (
        <div
          className={configStyles.sectionTabs}
          role="tablist"
          aria-label={cm.breadcrumbConfigure}
        >
          {sections.map((section) => {
            const selected = section.id === activeSection?.id;
            const count = countSectionItems(section, fields, localValues, isCommonLayer);
            return (
              <button
                key={section.id}
                type="button"
                role="tab"
                aria-selected={selected}
                className={configStyles.secTab}
                onClick={() => onSectionChange(section.id)}
              >
                <span>{section.title}</span>
                {count !== null ? (
                  <span className={configStyles.tabCount}>{count}</span>
                ) : null}
              </button>
            );
          })}
        </div>
      ) : null}

      <KvDraftContext.Provider value={kvDraftStore}>
        <fieldset key={activeLayerKey} disabled={saving} className={configStyles.formFieldset}>
          {activeSection ? (
            <div role={showTabs ? 'tabpanel' : undefined}>
              {activeSection.fieldKeys.map(key => (
                <ProfileOfflineFieldRow key={key} {...rowProps(key)} {...controls}
                  field={fields[key]} entry={entriesByKey[key]}
                  isPrimaryCollection={activeSection.kind === 'collection' && activeSection.primaryFieldKey === key} />
              ))}
            </div>
          ) : null}
          {unknownKeys.length > 0 ? (
            <div>{unknownKeys.map(key => <ProfileUnknownFieldRow key={`unknown:${key}`} {...rowProps(key)} />)}</div>
          ) : null}
        </fieldset>
      </KvDraftContext.Provider>
    </>
  );
}
