import { useState, type ReactElement } from 'react';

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
  ScalarFieldControl,
} from './FieldRenderers.tsx';
import { NestedArrayDialog } from './NestedArrayDialog.tsx';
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
  onSwitchPlatform: (target: PlatformTarget) => void;
  onChange: (nextValue: unknown) => void;
  onRestore: () => void;
  onOpenSuggestions: (spec: SuggestionsModalTarget) => void;
}

interface NestedDialogState {
  itemIndex: number;
  propKey: string;
  propSchema: ConfigSchemaField;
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
  onSwitchPlatform,
  onChange,
  onRestore,
  onOpenSuggestions,
}: CollectionSectionProps): ReactElement {
  const m = getConfigMessages(locale);
  // Strict single-item expand discipline: at most 1 expanded item at a time.
  const [expandedIndex, setExpandedIndex] = useState<number | null>(null);
  const [nestedDialog, setNestedDialog] = useState<NestedDialogState | null>(null);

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
      const next = [...items, createEmptyObjectFromSchema(itemSchema)];
      onChange(next);
      setExpandedIndex(next.length - 1);
    };

    const handleMove = (index: number, delta: -1 | 1) => {
      const next = reorderList(items, index, delta);
      onChange(next);
      if (expandedIndex === index) setExpandedIndex(index + delta);
      else if (expandedIndex === index + delta) setExpandedIndex(index);
    };

    const handleDelete = (index: number) => {
      const next = items.filter((_, i) => i !== index);
      onChange(next);
      if (expandedIndex === index) setExpandedIndex(null);
      else if (expandedIndex !== null && expandedIndex > index) setExpandedIndex(expandedIndex - 1);
    };

    const activeNestedItem =
      nestedDialog && items[nestedDialog.itemIndex]
        ? items[nestedDialog.itemIndex]!
        : null;
    const activeNestedArray =
      nestedDialog && activeNestedItem && Array.isArray(activeNestedItem[nestedDialog.propKey])
        ? (activeNestedItem[nestedDialog.propKey] as ConfigObject[])
        : [];

    return (
      <section aria-label={fieldTitle} className={styles.sectionBlock}>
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
          <button type="button" className="btn btn-soft" disabled={!canAdd} onClick={handleAdd}>
            <Icon name="plus" size="xs" />
            <span>{m.addItem}</span>
          </button>
        </div>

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
              const isExpanded = expandedIndex === idx;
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
                  key={idx}
                  className={isExpanded ? `${styles.itemRow} ${styles.itemRowExpanded}` : styles.itemRow}
                >
                  <div className={styles.itemHead}>
                    <button
                      type="button"
                      className={styles.itemSummaryBtn}
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedIndex(isExpanded ? null : idx)}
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
                          onChange(items.map((entryItem, i) => (i === idx ? nextObj : entryItem)));
                        }}
                        onOpenSuggestions={onOpenSuggestions}
                        onOpenNestedArray={(propKey, propSchema) =>
                          setNestedDialog({ itemIndex: idx, propKey, propSchema })
                        }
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
                          onClick={() => setExpandedIndex(null)}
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

        {nestedDialog && activeNestedItem ? (
          <NestedArrayDialog
            open
            title={nestedDialog.propSchema.title ?? nestedDialog.propKey}
            subtitle={
              typeof activeNestedItem.key === 'string' && activeNestedItem.key
                ? activeNestedItem.key
                : undefined
            }
            arrayPath={`${fieldKey}.${nestedDialog.itemIndex}.${nestedDialog.propKey}`}
            arraySchema={nestedDialog.propSchema}
            items={activeNestedArray}
            isCommonLayer={isCommonLayer}
            locale={locale}
            validationErrors={validationErrors}
            localValues={localValues}
            externalPluginValues={externalPluginValues}
            availablePlatforms={availablePlatforms}
            onSwitchPlatform={onSwitchPlatform}
            onChange={(nextNested) => {
              onChange(
                items.map((entryItem, i) =>
                  i === nestedDialog.itemIndex
                    ? { ...entryItem, [nestedDialog.propKey]: nextNested }
                    : entryItem,
                ),
              );
            }}
            onOpenSuggestions={onOpenSuggestions}
            onClose={() => setNestedDialog(null)}
          />
        ) : null}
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
        </div>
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
                    created[primaryArrayProp] = [createEmptyObjectFromSchema(arrSchema.items)];
                    setExpandedIndex(0);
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

  return (
    <section aria-label={fieldTitle} className={styles.sectionBlock}>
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
        {!field.required && isCommonLayer ? (
          <button
            type="button"
            className={styles.textActionMuted}
            onClick={() => {
              setExpandedIndex(null);
              onChange(undefined);
            }}
          >
            {m.clearValue}
          </button>
        ) : null}
      </div>

      {field.description ? <p className={styles.secDesc}>{field.description}</p> : null}

      {nonArrayScalarKeys.length > 0 ? (
        <div className={styles.settingList}>
          {nonArrayScalarKeys.map((propKey) => {
            const propSchema = properties[propKey]!;
            const propPath = `${fieldKey}.${propKey}`;
            return (
              <div key={propKey} className={styles.settingRow}>
                <div className={styles.settingText}>
                  <div className={styles.settingTitleLine}>
                    <span className={styles.settingTitle}>{propSchema.title ?? propKey}</span>
                  </div>
                  {propSchema.description ? (
                    <p className={styles.settingDesc}>{propSchema.description}</p>
                  ) : null}
                </div>
                <div className={styles.settingControl}>
                  <ScalarFieldControl
                    fieldPath={propPath}
                    field={propSchema}
                    label={propSchema.title ?? propKey}
                    value={objValue[propKey]}
                    siblingObj={objValue}
                    localValues={localValues}
                    externalPluginValues={externalPluginValues}
                    error={validationErrors[propPath]}
                    locale={locale}
                    onChange={(nextVal) => {
                      const nextObj = { ...objValue };
                      if (nextVal === undefined) delete nextObj[propKey];
                      else nextObj[propKey] = nextVal;
                      onChange(nextObj);
                    }}
                    onOpenSuggestions={onOpenSuggestions}
                  />
                </div>
              </div>
            );
          })}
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
                const next = [
                  ...primaryItems,
                  createEmptyObjectFromSchema(primaryArraySchema.items!),
                ];
                updatePrimaryItems(next);
                setExpandedIndex(next.length - 1);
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
                const isExpanded = expandedIndex === idx;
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
                    key={idx}
                    className={
                      isExpanded ? `${styles.itemRow} ${styles.itemRowExpanded}` : styles.itemRow
                    }
                  >
                    <div className={styles.itemHead}>
                      <button
                        type="button"
                        className={styles.itemSummaryBtn}
                        aria-expanded={isExpanded}
                        onClick={() => setExpandedIndex(isExpanded ? null : idx)}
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
                          onClick={() => {
                            updatePrimaryItems(reorderList(primaryItems, idx, -1));
                            if (expandedIndex === idx) setExpandedIndex(idx - 1);
                            else if (expandedIndex === idx - 1) setExpandedIndex(idx);
                          }}
                        >
                          <ConfigIcon name="arrowUp" size={14} />
                        </button>
                        <button
                          type="button"
                          className={styles.smallIconBtn}
                          disabled={idx === primaryItems.length - 1}
                          aria-label={`${m.moveDown} ${primary}`}
                          onClick={() => {
                            updatePrimaryItems(reorderList(primaryItems, idx, 1));
                            if (expandedIndex === idx) setExpandedIndex(idx + 1);
                            else if (expandedIndex === idx + 1) setExpandedIndex(idx);
                          }}
                        >
                          <ConfigIcon name="arrowDown" size={14} />
                        </button>
                      </div>
                    </div>

                    {isExpanded ? (
                      <div className={styles.itemEditor}>
                        <ObjectPropertiesEditor
                          objectPath={itemPath}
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
                            updatePrimaryItems(
                              primaryItems.map((entryItem, i) => (i === idx ? nextObj : entryItem)),
                            );
                          }}
                          onOpenSuggestions={onOpenSuggestions}
                        />
                        <div className={styles.editorFoot}>
                          <button
                            type="button"
                            className="btn btn-danger-quiet"
                            onClick={() => {
                              updatePrimaryItems(primaryItems.filter((_, i) => i !== idx));
                              if (expandedIndex === idx) setExpandedIndex(null);
                              else if (expandedIndex !== null && expandedIndex > idx) {
                                setExpandedIndex(expandedIndex - 1);
                              }
                            }}
                          >
                            <Icon name="trash" size="xs" />
                            <span>{m.deleteItem}</span>
                          </button>
                          <button
                            type="button"
                            className="btn btn-quiet"
                            onClick={() => setExpandedIndex(null)}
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
