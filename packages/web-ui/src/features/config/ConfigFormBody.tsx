import type { ReactElement, ReactNode } from 'react';

import { Icon } from '../../components/Icons.tsx';
import type { PlatformTarget, UiLocale } from '../../types.ts';
import {
  createEmptyObjectFromSchema,
  isRecord,
  resolveObjectProperties,
} from './configEngine.ts';
import { getConfigMessages } from './configMessages.ts';
import type {
  ConfigSchemaField,
  SuggestionsModalTarget,
} from './configTypes.ts';
import {
  KvObjectControl,
  ObjectPropertiesEditor,
  ScalarArrayControl,
  ScalarFieldControl,
  SetFieldControl,
} from './FieldRenderers.tsx';
import {
  kvProperty,
  kvRoot,
  kvRow,
  type KvScopePath,
  type RowIdentityRegistry,
} from './rowIdentity.ts';
import styles from './ConfigWorkspace.module.css';

export function clearRecordPrefix<T>(
  prev: Record<string, T>,
  prefix: string,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [path, val] of Object.entries(prev)) {
    if (path === prefix || path.startsWith(`${prefix}.`)) {
      changed = true;
    } else {
      next[path] = val;
    }
  }
  return changed ? next : prev;
}

export function pruneRecordToActivePaths<T>(
  prev: Record<string, T>,
  activePaths: ReadonlyMap<string, string>,
): Record<string, T> {
  let changed = false;
  const next: Record<string, T> = {};
  for (const [path, val] of Object.entries(prev)) {
    if (activePaths.has(path)) {
      next[path] = val;
    } else {
      changed = true;
    }
  }
  return changed ? next : prev;
}

// Project active draft scopes onto the current schema paths for validation.
export function collectActiveKvPaths(
  fields: Record<string, ConfigSchemaField>,
  draftValues: Record<string, unknown>,
  isCommonLayer: boolean,
  rowIdentity: RowIdentityRegistry,
): Map<string, string> {
  const active = new Map<string, string>();

  function visit(
    field: ConfigSchemaField,
    value: unknown,
    objectPath: string,
    kvScopePath: KvScopePath,
    isTopLevel = false,
  ): void {
    if (isCommonLayer && field.platformOnly) return;
    if (field.type === 'object') {
      if (field.properties) {
        if (isTopLevel && !isRecord(value) && !field.required) return;
        const obj = isRecord(value) ? value : {};
        const { properties } = resolveObjectProperties(field, obj);
        for (const [key, prop] of Object.entries(properties)) {
          visit(prop, obj[key], `${objectPath}.${key}`, kvProperty(kvScopePath, key));
        }
      } else if (field.additionalProperties) {
        active.set(kvScopePath, objectPath);
      }
    } else if (field.type === 'array' && field.items?.type === 'object' && Array.isArray(value)) {
      const itemSchema = field.items;
      value.forEach((item, index) => {
        if (!isRecord(item)) return;
        visit(itemSchema, item, `${objectPath}.${index}`, kvRow(kvScopePath, rowIdentity.getRowId(item)));
      });
    }
  }

  for (const [key, field] of Object.entries(fields)) {
    visit(field, draftValues[key], key, kvRoot(key), true);
  }
  return active;
}

export interface ConfigTopLevelFieldControlProps {
  fieldKey: string;
  field: ConfigSchemaField;
  value: unknown;
  isCommonLayer: boolean;
  locale: UiLocale;
  validationErrors: Record<string, string>;
  localValues: Record<string, unknown>;
  externalPluginValues: Record<string, Record<string, unknown>>;
  availablePlatforms: readonly PlatformTarget[];
  titleExtra?: ReactNode;
  topRightControl?: ReactNode;
  hideTitleRow?: boolean;
  onSwitchPlatform: (target: PlatformTarget) => void;
  onChange: (nextValue: unknown) => void;
  onOpenSuggestions: (spec: SuggestionsModalTarget) => void;
}

export function ConfigTopLevelFieldControl({
  fieldKey,
  field,
  value,
  isCommonLayer,
  locale,
  validationErrors,
  localValues,
  externalPluginValues,
  availablePlatforms,
  titleExtra,
  topRightControl,
  hideTitleRow = false,
  onSwitchPlatform,
  onChange,
  onOpenSuggestions,
}: ConfigTopLevelFieldControlProps): ReactElement {
  const cm = getConfigMessages(locale);
  const label = field.title ?? fieldKey;

  const titleHeader = hideTitleRow ? null : (
    <div className={styles.settingTitleLine}>
      <span className={styles.settingTitle}>{label}</span>
      {titleExtra}
      {topRightControl}
    </div>
  );

  if (field.type === 'set') {
    return (
      <div className={hideTitleRow ? undefined : styles.settingRowStacked}>
        {titleHeader}
        <SetFieldControl
          fieldPath={fieldKey}
          field={field}
          label={label}
          value={value}
          error={validationErrors[fieldKey]}
          locale={locale}
          onChange={onChange}
          onOpenSuggestions={onOpenSuggestions}
        />
      </div>
    );
  }

  if (field.type === 'object' && field.properties) {
    const objVal = isRecord(value) ? value : null;
    return (
      <div className={hideTitleRow ? undefined : styles.settingRowStacked}>
        {titleHeader}
        {!hideTitleRow && field.description ? <p className={styles.settingDesc}>{field.description}</p> : null}
        {objVal || field.required ? (
          <ObjectPropertiesEditor
            objectPath={fieldKey}
            kvScopePath={kvRoot(fieldKey)}
            objectSchema={field}
            value={objVal ?? {}}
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
        ) : (
          <div>
            <button
              type="button"
              className="btn btn-soft"
              onClick={() => onChange(createEmptyObjectFromSchema(field))}
            >
              <Icon name="plus" size="xs" />
              <span>{cm.configureObjectBtn}</span>
            </button>
          </div>
        )}
      </div>
    );
  }

  if (field.type === 'object' && field.additionalProperties) {
    return (
      <div className={hideTitleRow ? undefined : styles.settingRowStacked}>
        {titleHeader}
        <KvObjectControl
          key={fieldKey}
          kvScopePath={kvRoot(fieldKey)}
          fieldPath={fieldKey}
          label={label}
          description={hideTitleRow ? undefined : field.description}
          valueSchema={typeof field.additionalProperties === 'object' ? field.additionalProperties : undefined}
          value={isRecord(value) ? (value as Record<string, unknown>) : undefined}
          error={validationErrors[fieldKey]}
          validationErrors={validationErrors}
          locale={locale}
          onChange={(next) => onChange(Object.keys(next).length > 0 ? next : undefined)}
        />
      </div>
    );
  }

  if (field.type === 'array' && field.items && field.items.type !== 'object') {
    const itemType =
      field.items.type === 'number' || field.items.type === 'boolean'
        ? field.items.type
        : 'string';
    return (
      <div className={hideTitleRow ? undefined : styles.settingRowStacked}>
        {titleHeader}
        <ScalarArrayControl
          label={label}
          description={hideTitleRow ? undefined : field.description}
          itemType={itemType}
          value={value}
          error={validationErrors[fieldKey]}
          locale={locale}
          onChange={onChange}
        />
      </div>
    );
  }

  if (hideTitleRow) {
    return (
      <div className={styles.settingControl}>
        <ScalarFieldControl
          fieldPath={fieldKey}
          field={field}
          label={label}
          value={value}
          localValues={localValues}
          externalPluginValues={externalPluginValues}
          error={validationErrors[fieldKey]}
          locale={locale}
          onChange={onChange}
          onOpenSuggestions={onOpenSuggestions}
        />
      </div>
    );
  }

  return (
    <div className={styles.settingRow}>
      <div className={styles.settingText}>
        {titleHeader}
        {field.description ? <p className={styles.settingDesc}>{field.description}</p> : null}
      </div>
      <div className={styles.settingControl}>
        <ScalarFieldControl
          fieldPath={fieldKey}
          field={field}
          label={label}
          value={value}
          localValues={localValues}
          externalPluginValues={externalPluginValues}
          error={validationErrors[fieldKey]}
          locale={locale}
          onChange={onChange}
          onOpenSuggestions={onOpenSuggestions}
        />
      </div>
    </div>
  );
}
