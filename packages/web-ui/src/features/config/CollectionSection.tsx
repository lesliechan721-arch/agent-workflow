import { useState, type ReactElement, type ReactNode } from 'react';

import { Icon } from '../../components/Icons.tsx';
import { TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { PlatformTarget, UiLocale } from '../../types.ts';
import {
  createEmptyObjectFromSchema,
  findPrimaryObjectArrayProperty,
  formatObjectSummary,
  isRecord,
  reorderList,
  resolveObjectProperties,
  resolveSummaryForField,
} from './configEngine.ts';
import { ConfigIcon } from './ConfigIcons.tsx';
import { getConfigMessages } from './configMessages.ts';
import type {
  ConfigFieldEntry,
  ConfigObject,
  ConfigPresentation,
  ConfigSchemaField,
  SuggestionsModalTarget,
} from './configTypes.ts';
import {
  ObjectPropertiesEditor,
  ProvenanceInline,
  useKvDraftStore,
} from './FieldRenderers.tsx';
import { kvRoot, kvRow } from './rowIdentity.ts';
import styles from './ConfigWorkspace.module.css';

interface CollectionSectionProps {
  fieldKey: string;
  field: ConfigSchemaField;
  entry?: ConfigFieldEntry;
  value: unknown;
  isDirty: boolean;
  canRestore: boolean;
  isCommonLayer: boolean;
  presentation?: ConfigPresentation;
  locale: UiLocale;
  validationErrors: Record<string, string>;
  localValues: Record<string, unknown>;
  externalPluginValues: Record<string, Record<string, unknown>>;
  availablePlatforms: readonly PlatformTarget[];
  hideHeader?: boolean;
  headerExtra?: ReactNode;
  onSwitchPlatform: (target: PlatformTarget) => void;
  onChange: (nextValue: unknown) => void;
  onRestore: () => void;
  onOpenSuggestions: (spec: SuggestionsModalTarget) => void;
}

export function CollectionSection({
  fieldKey,
  field,
  entry,
  value,
  isDirty,
  canRestore,
  isCommonLayer,
  presentation,
  locale,
  validationErrors,
  localValues,
  externalPluginValues,
  availablePlatforms,
  hideHeader = false,
  headerExtra,
  onSwitchPlatform,
  onChange,
  onRestore,
  onOpenSuggestions,
}: CollectionSectionProps): ReactElement {
  const m = getConfigMessages(locale);
  const kvDraftStore = useKvDraftStore();
  // Strict single-item expand discipline: at most 1 expanded item at a time.
  const [expandedRowId, setExpandedRowId] = useState<string | null>(null);
  const { getRowId, preserveRowId } = kvDraftStore.rowIdentity;

  const fieldTitle = field.title ?? fieldKey;

  // Platform-only gate when viewing All Agents layer
  if (isCommonLayer && field.platformOnly) {
    return (
      <section aria-label={fieldTitle} className={styles.sectionBlock}>
        <div className={styles.emptyState}>
          <h2 className={styles.emptyTitle}>{m.platformOnlyTitle}</h2>
          <p className={styles.emptyDesc}>
            {field.description ?? m.platformOnlyDesc}
          </p>
          {availablePlatforms.length > 0 ? (
            <div className={styles.emptyActions}>
              {availablePlatforms.map((target) => (
                <button
                  key={target}
                  type="button"
                  className="btn btn-soft"
                  onClick={() => onSwitchPlatform(target)}
                >
                  {m.platformOnlySwitchTo} {TARGET_DISPLAY_NAMES[target][locale]}
                </button>
              ))}
            </div>
          ) : (
            <p className={styles.emptyDesc}>{m.platformOnlyNoTargets}</p>
          )}
        </div>
      </section>
    );
  }

  // Case 1: Top-level array of objects (e.g., modelProfiles, subagentCommands)
  if (field.type === 'array' && field.items?.type === 'object') {
    const items: ConfigObject[] = Array.isArray(value)
      ? (value as ConfigObject[]).map((it) => (isRecord(it) ? it : {}))
      : [];
    const itemSchema = field.items;
    const summaryDef = resolveSummaryForField(presentation, fieldKey);
    const maxItems = field.validation?.maxItems;
    const canAdd = maxItems === undefined || items.length < maxItems;
    const fieldErr = validationErrors[fieldKey];

    const handleAdd = () => {
      const item = createEmptyObjectFromSchema(itemSchema);
      onChange([...items, item]);
      setExpandedRowId(getRowId(item));
    };

    const handleMove = (index: number, delta: -1 | 1) => {
      onChange(reorderList(items, index, delta));
    };

    const handleDelete = (index: number) => {
      onChange(items.filter((_, i) => i !== index));
      setExpandedRowId(null);
    };

    return (
      <section aria-label={fieldTitle} className={styles.sectionBlock}>
        {!hideHeader ? (
          <div className={styles.secBar}>
            <div className={styles.secBarLeft}>
              <h2 className={styles.secSubtitle}>{fieldTitle}</h2>
              <ProvenanceInline
                entry={entry}
                isDirty={isDirty}
                isCommonLayer={isCommonLayer}
                canRestore={canRestore}
                locale={locale}
                onRestore={onRestore}
              />
            </div>
            {headerExtra}
            <button type="button" className="btn btn-soft" disabled={!canAdd} onClick={handleAdd}>
              <Icon name="plus" size="xs" />
              <span>{m.addItem}</span>
            </button>
          </div>
        ) : (
          <div className={styles.secBar}>
            <div className={styles.secBarLeft}>
              <span className={styles.originMuted}>{items.length} {m.nestedCountSuffix}</span>
            </div>
            <button type="button" className="btn btn-soft" disabled={!canAdd} onClick={handleAdd}>
              <Icon name="plus" size="xs" />
              <span>{m.addItem}</span>
            </button>
          </div>
        )}

        {field.description ? <p className={styles.secDesc}>{field.description}</p> : null}
        {fieldErr ? <p className={styles.fieldError}>{fieldErr}</p> : null}

        {items.length === 0 ? (
          <div className={styles.emptyState}>
            <p className={styles.emptyTitle}>{m.emptyListTitle}</p>
            <p className={styles.emptyDesc}>{m.emptyListDesc}</p>
          </div>
        ) : (
          <div className={styles.itemList}>
            {items.map((item, idx) => {
              const rowId = getRowId(item);
              const isExpanded = expandedRowId === rowId;
              const itemPath = `${fieldKey}.${idx}`;
              const { primary, secondary } = formatObjectSummary(
                item,
                itemSchema,
                summaryDef,
                `#${idx + 1}`,
                m.nestedCountSuffix,
              );
              const hasItemError = Object.keys(validationErrors).some(
                (p) => p === itemPath || p.startsWith(`${itemPath}.`),
              );

              return (
                <div
                  key={rowId}
                  className={isExpanded ? `${styles.itemRow} ${styles.itemRowExpanded}` : styles.itemRow}
                >
                  <div className={styles.itemHead}>
                    <button
                      type="button"
                      className={styles.itemSummaryBtn}
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedRowId(isExpanded ? null : rowId)}
                    >
                      <span className={styles.itemSummaryMain}>
                        <span className={styles.itemPrimary}>{primary}</span>
                        {secondary ? (
                          <span
                            className={
                              hasItemError
                                ? `${styles.itemSecondary} ${styles.itemSecondaryDanger}`
                                : styles.itemSecondary
                            }
                          >
                            {secondary}
                          </span>
                        ) : null}
                      </span>
                      <Icon
                        name="chevronDown"
                        size="sm"
                        className={isExpanded ? `${styles.chev} ${styles.chevOpen}` : styles.chev}
                      />
                    </button>

                    <div className={styles.itemControls}>
                      <button
                        type="button"
                        className={styles.smallIconBtn}
                        disabled={idx === 0}
                        aria-label={`${m.moveUp} ${primary}`}
                        onClick={() => handleMove(idx, -1)}
                      >
                        <ConfigIcon name="arrowUp" size={14} />
                      </button>
                      <button
                        type="button"
                        className={styles.smallIconBtn}
                        disabled={idx === items.length - 1}
                        aria-label={`${m.moveDown} ${primary}`}
                        onClick={() => handleMove(idx, 1)}
                      >
                        <ConfigIcon name="arrowDown" size={14} />
                      </button>
                    </div>
                  </div>

                  {isExpanded ? (
                    <div className={styles.itemEditor}>
                      <ObjectPropertiesEditor
                        objectPath={itemPath}
                        kvScopePath={kvRow(kvRoot(fieldKey), rowId)}
                        objectSchema={itemSchema}
                        value={item}
                        isCommonLayer={isCommonLayer}
                        locale={locale}
                        validationErrors={validationErrors}
                        localValues={localValues}
                        externalPluginValues={externalPluginValues}
                        availablePlatforms={availablePlatforms}
                        onSwitchPlatform={onSwitchPlatform}
                        onChange={(nextObj) => {
                          const next = preserveRowId(item, nextObj);
                          onChange(items.map((entryItem, i) => (i === idx ? next : entryItem)));
                        }}
                        onOpenSuggestions={onOpenSuggestions}
                      />
                      <div className={styles.editorFoot}>
                        <button
                          type="button"
                          className="btn btn-danger-quiet"
                          onClick={() => handleDelete(idx)}
                        >
                          <Icon name="trash" size="xs" />
                          <span>{m.deleteItem}</span>
                        </button>
                        <button
                          type="button"
                          className="btn btn-quiet"
                          onClick={() => setExpandedRowId(null)}
                        >
                          {m.collapseItem}
                        </button>
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </section>
    );
  }

  // Case 2: Top-level fixed object (e.g., defaultPool, native, advisorPool, verifyPool)
  const objValue = isRecord(value) ? value : null;
  const primaryArrayProp = findPrimaryObjectArrayProperty(field);

  // Optional unconfigured fixed object -> clean calm configure prompt
  if (!objValue) {
    return (
      <section aria-label={fieldTitle} className={styles.sectionBlock}>
        {!hideHeader ? (
          <div className={styles.secBar}>
            <div className={styles.secBarLeft}>
              <h2 className={styles.secSubtitle}>{fieldTitle}</h2>
              <ProvenanceInline
                entry={entry}
                isDirty={isDirty}
                isCommonLayer={isCommonLayer}
                canRestore={canRestore}
                locale={locale}
                onRestore={onRestore}
              />
            </div>
            {headerExtra}
          </div>
        ) : null}
        <div className={styles.emptyState}>
          <p className={styles.emptyTitle}>{m.emptyObjectTitle}</p>
          {field.description ? <p className={styles.emptyDesc}>{field.description}</p> : null}
          <div className={styles.emptyActions}>
            <button
              type="button"
              className="btn btn-soft"
              onClick={() => {
                const created = createEmptyObjectFromSchema(field);
                if (primaryArrayProp) {
                  const arrSchema = field.properties?.[primaryArrayProp];
                  if (arrSchema?.items?.type === 'object' && (arrSchema.validation?.minItems ?? 0) >= 1) {
                    const item = createEmptyObjectFromSchema(arrSchema.items);
                    created[primaryArrayProp] = [item];
                    setExpandedRowId(getRowId(item));
                  } else if (!Array.isArray(created[primaryArrayProp])) {
                    created[primaryArrayProp] = [];
                  }
                }
                onChange(created);
              }}
            >
              <Icon name="plus" size="xs" />
              <span>{m.configureObjectBtn}</span>
            </button>
          </div>
        </div>
      </section>
    );
  }

  const { properties } = resolveObjectProperties(field, objValue);
  const nonArrayScalarKeys = Object.keys(properties).filter((k) => k !== primaryArrayProp);
  const primaryArraySchema = primaryArrayProp ? properties[primaryArrayProp] : undefined;
  const primaryItems: ConfigObject[] =
    primaryArrayProp && Array.isArray(objValue[primaryArrayProp])
      ? (objValue[primaryArrayProp] as ConfigObject[]).map((it) => (isRecord(it) ? it : {}))
      : [];
  const itemSummaryDef = primaryArrayProp
    ? resolveSummaryForField(presentation, fieldKey, primaryArrayProp)
    : undefined;
  const maxItems = primaryArraySchema?.validation?.maxItems;
  const canAddChild = maxItems === undefined || primaryItems.length < maxItems;
  const primaryArrayPath = primaryArrayProp ? `${fieldKey}.${primaryArrayProp}` : '';
  const primaryArrayErr = primaryArrayPath ? validationErrors[primaryArrayPath] : undefined;

  const updatePrimaryItems = (nextItems: ConfigObject[]) => {
    if (!primaryArrayProp) return;
    onChange({ ...objValue, [primaryArrayProp]: nextItems });
  };

  const handleMovePrimary = (index: number, delta: -1 | 1) => {
    updatePrimaryItems(reorderList(primaryItems, index, delta));
  };

  const handleDeletePrimary = (index: number) => {
    updatePrimaryItems(primaryItems.filter((_, i) => i !== index));
    setExpandedRowId(null);
  };

  return (
    <section aria-label={fieldTitle} className={styles.sectionBlock}>
      {!hideHeader ? (
        <div className={styles.secBar}>
          <div className={styles.secBarLeft}>
            <h2 className={styles.secSubtitle}>{fieldTitle}</h2>
            <ProvenanceInline
              entry={entry}
              isDirty={isDirty}
              isCommonLayer={isCommonLayer}
              canRestore={canRestore}
              locale={locale}
              onRestore={onRestore}
            />
          </div>
          {headerExtra}
          {!field.required && isCommonLayer ? (
            <button
              type="button"
              className={styles.textActionMuted}
              onClick={() => {
                kvDraftStore.clearPrefix(kvRoot(fieldKey));
                setExpandedRowId(null);
                onChange(undefined);
              }}
            >
              {m.clearValue}
            </button>
          ) : null}
        </div>
      ) : null}

      {field.description ? <p className={styles.secDesc}>{field.description}</p> : null}

      {primaryArrayProp && nonArrayScalarKeys.length > 0 ? (
        <div className={styles.itemEditor}>
          <ObjectPropertiesEditor
            objectPath={fieldKey}
            kvScopePath={kvRoot(fieldKey)}
            objectSchema={field}
            value={objValue}
            isCommonLayer={isCommonLayer}
            locale={locale}
            validationErrors={validationErrors}
            localValues={localValues}
            externalPluginValues={externalPluginValues}
            availablePlatforms={availablePlatforms}
            skipPropertyKeys={new Set([primaryArrayProp])}
            onSwitchPlatform={onSwitchPlatform}
            onChange={onChange}
            onOpenSuggestions={onOpenSuggestions}
          />
        </div>
      ) : null}

      {primaryArrayProp && primaryArraySchema?.items?.type === 'object' ? (
        <div className={styles.nestedCollectionWrap}>
          <div className={styles.secBar}>
            <div className={styles.secBarLeft}>
              <h3 className={styles.secSubtitle}>
                {primaryArraySchema.title ?? primaryArrayProp}
              </h3>
              <span className={styles.originMuted}>
                {primaryItems.length} {m.nestedCountSuffix}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-soft"
              disabled={!canAddChild}
              onClick={() => {
                const item = createEmptyObjectFromSchema(primaryArraySchema.items!);
                updatePrimaryItems([...primaryItems, item]);
                setExpandedRowId(getRowId(item));
              }}
            >
              <Icon name="plus" size="xs" />
              <span>{m.addItem}</span>
            </button>
          </div>

          {primaryArrayErr ? <p className={styles.fieldError}>{primaryArrayErr}</p> : null}

          {primaryItems.length === 0 ? (
            <div className={styles.emptyState}>
              <p className={styles.emptyTitle}>{m.emptyListTitle}</p>
              <p className={styles.emptyDesc}>{primaryArraySchema.description ?? m.emptyListDesc}</p>
            </div>
          ) : (
            <div className={styles.itemList}>
              {primaryItems.map((item, idx) => {
                const rowId = getRowId(item);
                const isExpanded = expandedRowId === rowId;
                const itemPath = `${primaryArrayPath}.${idx}`;
                const { primary, secondary } = formatObjectSummary(
                  item,
                  primaryArraySchema.items!,
                  itemSummaryDef,
                  `#${idx + 1}`,
                  m.nestedCountSuffix,
                );
                const hasItemError = Object.keys(validationErrors).some(
                  (p) => p === itemPath || p.startsWith(`${itemPath}.`),
                );

                return (
                  <div
                    key={rowId}
                    className={
                      isExpanded ? `${styles.itemRow} ${styles.itemRowExpanded}` : styles.itemRow
                    }
                  >
                    <div className={styles.itemHead}>
                      <button
                        type="button"
                        className={styles.itemSummaryBtn}
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedRowId(isExpanded ? null : rowId)}
                      >
                        <span className={styles.itemSummaryMain}>
                          <span className={styles.itemPrimary}>{primary}</span>
                          {secondary ? (
                            <span
                              className={
                                hasItemError
                                  ? `${styles.itemSecondary} ${styles.itemSecondaryDanger}`
                                  : styles.itemSecondary
                              }
                            >
                              {secondary}
                            </span>
                          ) : null}
                        </span>
                        <Icon
                          name="chevronDown"
                          size="sm"
                          className={isExpanded ? `${styles.chev} ${styles.chevOpen}` : styles.chev}
                        />
                      </button>

                      <div className={styles.itemControls}>
                        <button
                          type="button"
                          className={styles.smallIconBtn}
                          disabled={idx === 0}
                          aria-label={`${m.moveUp} ${primary}`}
                          onClick={() => handleMovePrimary(idx, -1)}
                        >
                          <ConfigIcon name="arrowUp" size={14} />
                        </button>
                        <button
                          type="button"
                          className={styles.smallIconBtn}
                          disabled={idx === primaryItems.length - 1}
                          aria-label={`${m.moveDown} ${primary}`}
                          onClick={() => handleMovePrimary(idx, 1)}
                        >
                          <ConfigIcon name="arrowDown" size={14} />
                        </button>
                      </div>
                    </div>

                    {isExpanded ? (
                      <div className={styles.itemEditor}>
                        <ObjectPropertiesEditor
                          objectPath={itemPath}
                          kvScopePath={kvRow(kvRoot(primaryArrayPath), rowId)}
                          objectSchema={primaryArraySchema.items!}
                          value={item}
                          isCommonLayer={isCommonLayer}
                          locale={locale}
                          validationErrors={validationErrors}
                          localValues={localValues}
                          externalPluginValues={externalPluginValues}
                          availablePlatforms={availablePlatforms}
                          onSwitchPlatform={onSwitchPlatform}
                          onChange={(nextObj) => {
                            const next = preserveRowId(item, nextObj);
                            updatePrimaryItems(primaryItems.map((entryItem, i) => (i === idx ? next : entryItem)));
                          }}
                          onOpenSuggestions={onOpenSuggestions}
                        />
                        <div className={styles.editorFoot}>
                          <button
                            type="button"
                            className="btn btn-danger-quiet"
                            onClick={() => handleDeletePrimary(idx)}
                          >
                            <Icon name="trash" size="xs" />
                            <span>{m.deleteItem}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-quiet"
                            onClick={() => setExpandedRowId(null)}
                          >
                            {m.collapseItem}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : !primaryArrayProp ? (
        <div className={styles.itemEditor}>
          <ObjectPropertiesEditor
            objectPath={fieldKey}
            kvScopePath={kvRoot(fieldKey)}
            objectSchema={field}
            value={objValue}
            isCommonLayer={isCommonLayer}
            locale={locale}
            validationErrors={validationErrors}
            localValues={localValues}
            externalPluginValues={externalPluginValues}
            availablePlatforms={availablePlatforms}
            onSwitchPlatform={onSwitchPlatform}
            onChange={onChange}
            onOpenSuggestions={onOpenSuggestions}
          />
        </div>
      ) : null}
    </section>
  );
}
