import { createContext, useContext, useEffect, useId, useRef, useState, type ReactElement } from 'react';

import { Icon } from '../../components/Icons.tsx';
import { TARGET_DISPLAY_NAMES } from '../../i18n/messages.ts';
import type { PlatformTarget, UiLocale } from '../../types.ts';
import {
  applyObjectPropertyChange,
  deepEqual,
  extractSuggestionDeps,
  isRecord,
  partitionObjectProperties,
  reorderList,
  resolveObjectProperties,
  resolveValueRefOptions,
} from './configEngine.ts';
import { ConfigIcon } from './ConfigIcons.tsx';
import { getConfigMessages } from './configMessages.ts';
import type {
  ConfigFieldEntry,
  ConfigObject,
  ConfigScalar,
  ConfigSchemaField,
  SensitiveDraftState,
  SuggestionsModalTarget,
} from './configTypes.ts';
import { NestedArrayDialog } from './NestedArrayDialog.tsx';
import { kvProperty, type KvScopePath, type RowIdentityRegistry } from './rowIdentity.ts';
import styles from './ConfigWorkspace.module.css';

/* ============================================================================
   Shared helper: Provenance typography label + restore action
   ============================================================================ */
export function ProvenanceInline({
  entry,
  isDirty,
  isCommonLayer,
  canRestore,
  locale,
  onRestore,
}: {
  entry?: ConfigFieldEntry;
  isDirty: boolean;
  isCommonLayer: boolean;
  canRestore: boolean;
  locale: UiLocale;
  onRestore?: () => void;
}): ReactElement {
  const m = getConfigMessages(locale);

  let label = m.originDefault;
  let emphasized = false;
  if (isDirty) {
    label = m.originUnsaved;
    emphasized = true;
  } else if (entry?.sourceLayer === 'platform') {
    label = m.originOverride;
    emphasized = true;
  } else if (entry?.sourceLayer === 'common') {
    label = isCommonLayer ? m.originStored : m.originInherited;
    emphasized = isCommonLayer;
  } else if (entry?.valueState === 'unset' || entry?.valueState === 'missing') {
    label = m.originUnset;
  }

  return (
    <span className={styles.provenanceWrap}>
      <span className={emphasized ? styles.originOverridden : styles.originMuted}>{label}</span>
      {canRestore && onRestore ? (
        <button type="button" className={styles.textActionMuted} onClick={onRestore}>
          {isCommonLayer ? m.restoreDefault : m.restoreInherited}
        </button>
      ) : null}
    </span>
  );
}

/* ============================================================================
   Top-level Sensitive String Field (Explicit 3-state, zero plaintext storage)
   ============================================================================ */
export function SensitiveFieldRow({
  fieldKey,
  field,
  entry,
  draft,
  isCommonLayer,
  canClear,
  error,
  locale,
  onChange,
}: {
  fieldKey: string;
  field: ConfigSchemaField;
  entry?: ConfigFieldEntry;
  draft: SensitiveDraftState;
  isCommonLayer: boolean;
  canClear: boolean;
  error?: string;
  locale: UiLocale;
  onChange: (next: SensitiveDraftState) => void;
}): ReactElement {
  const m = getConfigMessages(locale);
  const [revealed, setRevealed] = useState(false);
  const inputId = useId();

  const isConfigured = entry?.valueState === 'configured' || entry?.effectiveValue === '[redacted]';
  const sourceText =
    entry?.sourceLayer === 'platform'
      ? m.originOverride
      : entry?.sourceLayer === 'common'
        ? (isCommonLayer ? m.originStored : m.originInherited)
        : null;

  return (
    <div className={styles.settingRowStacked}>
      <div className={styles.settingTopLine}>
        <div className={styles.settingText}>
          <div className={styles.settingTitleLine}>
            <span className={styles.settingTitle}>{field.title ?? fieldKey}</span>
            <span className={styles.sensitiveStateText}>
              <ConfigIcon name="lock" size={13} />
              <span>{isConfigured ? m.sensitiveConfigured : m.sensitiveUnset}</span>
              {sourceText ? <span className={styles.originMuted}>· {sourceText}</span> : null}
              {draft.mode !== 'keep' ? (
                <span className={styles.originOverridden}>· {m.originUnsaved}</span>
              ) : null}
            </span>
          </div>
          {field.description ? <p className={styles.settingDesc}>{field.description}</p> : null}
        </div>

        <div className="segmented" role="group" aria-label={field.title ?? fieldKey}>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={draft.mode === 'keep'}
            onClick={() => {
              setRevealed(false);
              onChange({ mode: 'keep' });
            }}
          >
            {m.sensitiveKeep}
          </button>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={draft.mode === 'set'}
            onClick={() => onChange({ mode: 'set', value: draft.mode === 'set' ? draft.value : '' })}
          >
            {m.sensitiveSetNew}
          </button>
          <button
            type="button"
            className="seg-btn"
            aria-pressed={draft.mode === 'clear'}
            disabled={!canClear}
            onClick={() => {
              setRevealed(false);
              onChange({ mode: 'clear' });
            }}
          >
            {m.sensitiveClear}
          </button>
        </div>
      </div>

      {draft.mode === 'set' ? (
        <div className={styles.sensitiveInputWrap}>
          <label htmlFor={inputId} className="field-label">
            {m.sensitiveInputLabel}
          </label>
          <div className={styles.inputRow}>
            <input
              id={inputId}
              type={revealed ? 'text' : 'password'}
              className={error ? 'input has-error' : 'input'}
              autoComplete="new-password"
              placeholder={m.sensitiveInputPlaceholder}
              value={draft.value}
              onChange={(e) => onChange({ mode: 'set', value: e.target.value })}
            />
            <button
              type="button"
              className="icon-btn"
              aria-label={revealed ? m.sensitiveHideInput : m.sensitiveShowInput}
              onClick={() => setRevealed((r) => !r)}
            >
              <ConfigIcon name={revealed ? 'eyeOff' : 'eye'} size={15} />
            </button>
          </div>
          {error ? <p className={styles.fieldError}>{error}</p> : null}
        </div>
      ) : null}

      {draft.mode === 'clear' ? (
        <p className={styles.fieldNotice}>{m.sensitiveClearPending}</p>
      ) : null}
    </div>
  );
}

/* ============================================================================
   KV Object Control (`additionalProperties`, e.g., env / envFrom / options)
   ============================================================================ */
export type KvFieldErrorKind = 'duplicateKey' | 'blankKey';

export interface KvRowItem {
  id: number;
  k: string;
  v: string | number | boolean;
}

export interface KvDraftStore {
  rowIdentity: RowIdentityRegistry;
  getDraftRows: (kvScopePath: KvScopePath) => KvRowItem[] | undefined;
  setDraftRows: (kvScopePath: KvScopePath, rows: KvRowItem[] | null) => void;
  setFieldError: (kvScopePath: KvScopePath, error: KvFieldErrorKind | null) => void;
  clearPrefix: (prefix: KvScopePath) => void;
}

export const KvDraftContext = createContext<KvDraftStore | null>(null);

export function useKvDraftStore(): KvDraftStore {
  const store = useContext(KvDraftContext);
  if (!store) throw new Error('Missing workspace draft store');
  return store;
}

let nextGlobalKvRowId = 1;

function normalizeKvValue(
  raw: unknown,
  valType: 'string' | 'number' | 'boolean',
): string | number | boolean {
  if (valType === 'boolean') return Boolean(raw);
  if (valType === 'number') {
    if (typeof raw === 'number') return raw;
    if (raw === undefined || raw === null || raw === '') return '';
    const num = Number(raw);
    return Number.isFinite(num) ? num : String(raw);
  }
  return raw === undefined || raw === null ? '' : String(raw);
}

function rowsFromRecord(
  value: Record<string, unknown> | undefined,
  valType: 'string' | 'number' | 'boolean',
): KvRowItem[] {
  return Object.entries(value ?? {}).map(([k, v]) => ({
    id: nextGlobalKvRowId++,
    k,
    v: normalizeKvValue(v, valType),
  }));
}

function analyzeKvRows(rows: readonly KvRowItem[]): {
  duplicateKeys: Set<string>;
  hasDuplicateKeys: boolean;
  hasBlankKey: boolean;
  errorKind: KvFieldErrorKind | null;
} {
  const keyCounts = new Map<string, number>();
  let hasBlankKey = false;
  for (const r of rows) {
    const trimmed = r.k.trim();
    if (!trimmed) {
      hasBlankKey = true;
    } else {
      keyCounts.set(trimmed, (keyCounts.get(trimmed) ?? 0) + 1);
    }
  }
  const duplicateKeys = new Set<string>();
  for (const [k, count] of keyCounts.entries()) {
    if (count > 1) duplicateKeys.add(k);
  }
  const hasDuplicateKeys = duplicateKeys.size > 0;
  const errorKind: KvFieldErrorKind | null = hasDuplicateKeys
    ? 'duplicateKey'
    : hasBlankKey
      ? 'blankKey'
      : null;
  return { duplicateKeys, hasDuplicateKeys, hasBlankKey, errorKind };
}

export function KvObjectControl({
  fieldPath,
  kvScopePath,
  label,
  description,
  valueSchema,
  value,
  error,
  validationErrors,
  locale,
  onChange,
}: {
  fieldPath?: string;
  kvScopePath?: KvScopePath;
  label: string;
  description?: string;
  valueSchema?: ConfigSchemaField;
  value: Record<string, unknown> | undefined;
  error?: string;
  validationErrors?: Record<string, string>;
  locale: UiLocale;
  onChange: (next: Record<string, unknown>) => void;
}): ReactElement {
  const m = getConfigMessages(locale);
  const kvDraftStore = useContext(KvDraftContext);
  const valType: 'string' | 'number' | 'boolean' =
    valueSchema?.type === 'boolean'
      ? 'boolean'
      : valueSchema?.type === 'number'
        ? 'number'
        : 'string';

  const identity = kvScopePath ?? fieldPath;
  const storedDraftRows = kvScopePath && kvDraftStore ? kvDraftStore.getDraftRows(kvScopePath) : undefined;
  const [prevIdentity, setPrevIdentity] = useState(identity);
  const [prevStoredDraft, setPrevStoredDraft] = useState<KvRowItem[] | undefined>(storedDraftRows);
  const lastEmittedRef = useRef<Record<string, unknown> | undefined>(value);
  const clearedDraftRef = useRef<KvRowItem[] | null>(null);
  const [localRows, setLocalRows] = useState<KvRowItem[]>(() =>
    storedDraftRows ?? rowsFromRecord(value, valType),
  );

  if (prevIdentity !== identity) {
    setPrevIdentity(identity);
    setPrevStoredDraft(storedDraftRows);
    lastEmittedRef.current = value;
    setLocalRows(storedDraftRows ?? rowsFromRecord(value, valType));
  } else if (prevStoredDraft !== storedDraftRows) {
    setPrevStoredDraft(storedDraftRows);
    // Restore/discard can clear an incomplete draft without changing its canonical value.
    if (
      prevStoredDraft !== undefined
      && storedDraftRows === undefined
      && clearedDraftRef.current !== prevStoredDraft
    ) {
      lastEmittedRef.current = value;
      setLocalRows(rowsFromRecord(value, valType));
    }
  }

  const rows = storedDraftRows ?? localRows;
  const { duplicateKeys, hasDuplicateKeys, hasBlankKey, errorKind } = analyzeKvRows(rows);

  // Sync external reset/discard when canonical value changes from outside (never clobbering active incomplete/duplicate edits)
  if (
    !storedDraftRows
    && !errorKind
    && value !== lastEmittedRef.current
    && !deepEqual(value ?? {}, lastEmittedRef.current ?? {})
  ) {
    lastEmittedRef.current = value;
    setLocalRows(rowsFromRecord(value, valType));
  }

  // Keep parent error state synchronized while mounted; intentionally NEVER clear on unmount
  // so switching config sections preserves incomplete/duplicate rows and blocks saving.
  useEffect(() => {
    if (!kvScopePath || !kvDraftStore) return;
    kvDraftStore.setFieldError(kvScopePath, errorKind);
  }, [kvScopePath, errorKind, kvDraftStore]);

  function emit(nextRows: KvRowItem[]): void {
    const analysis = analyzeKvRows(nextRows);
    setLocalRows(nextRows);

    if (analysis.errorKind) {
      // Preserve incomplete/conflicting rows in workspace draft store; NEVER emit a truncated object to onChange.
      if (kvScopePath && kvDraftStore) {
        kvDraftStore.setDraftRows(kvScopePath, nextRows);
        kvDraftStore.setFieldError(kvScopePath, analysis.errorKind);
      }
      return;
    }

    if (kvScopePath && kvDraftStore) {
      clearedDraftRef.current = storedDraftRows ?? null;
      kvDraftStore.setDraftRows(kvScopePath, null);
      kvDraftStore.setFieldError(kvScopePath, null);
    }

    const out: Record<string, unknown> = {};
    for (const r of nextRows) {
      out[r.k] = r.v;
    }
    lastEmittedRef.current = out;
    onChange(out);
  }

  const defaultNewValue: string | number | boolean =
    valType === 'boolean' ? false : valType === 'number' ? 0 : '';

  return (
    <div className={styles.kvBlock}>
      <div className={styles.kvHead}>
        <span className="field-label">{label}</span>
        <button
          type="button"
          className={styles.textAction}
          onClick={() => emit([...rows, { id: nextGlobalKvRowId++, k: '', v: defaultNewValue }])}
        >
          <Icon name="plus" size="xs" />
          <span>{m.addPair}</span>
        </button>
      </div>
      {description ? <p className="field-hint">{description}</p> : null}
      {rows.length > 0 ? (
        <div className={styles.kvRows}>
          {rows.map((row) => {
            const trimmedKey = row.k.trim();
            const isBlankKey = trimmedKey.length === 0;
            const isDupKey = Boolean(trimmedKey && duplicateKeys.has(trimmedKey));
            const rowPathError =
              fieldPath && trimmedKey ? validationErrors?.[`${fieldPath}.${trimmedKey}`] : undefined;
            const isEmptyNumber = valType === 'number' && row.v === '';
            const rowError = isBlankKey
              ? m.errBlankKvKey
              : isDupKey
                ? m.errDuplicateKvKey
                : (rowPathError ?? (isEmptyNumber ? m.errInvalidNumber : undefined));

            return (
              <div key={row.id} className={styles.kvRowGroup}>
                <div className={styles.kvRow}>
                  <input
                    type="text"
                    className={isBlankKey || isDupKey ? 'input mono has-error' : 'input mono'}
                    aria-label={`${label} ${m.kvKeyPlaceholder}`}
                    placeholder={m.kvKeyPlaceholder}
                    value={row.k}
                    onChange={(e) =>
                      emit(rows.map((r) => (r.id === row.id ? { ...r, k: e.target.value } : r)))
                    }
                  />
                  {valType === 'boolean' ? (
                    <div className={styles.boolArrayCell}>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={Boolean(row.v)}
                        aria-label={`${label} ${row.k || m.kvValuePlaceholder}`}
                        className="switch-btn"
                        onClick={() =>
                          emit(rows.map((r) => (r.id === row.id ? { ...r, v: !Boolean(r.v) } : r)))
                        }
                      >
                        <span className="switch-track">
                          <span className="switch-thumb" />
                        </span>
                      </button>
                      <span className={styles.originMuted}>
                        {Boolean(row.v) ? m.boolTrue : m.boolFalse}
                      </span>
                    </div>
                  ) : valType === 'number' ? (
                    <input
                      type="number"
                      className={
                        isEmptyNumber || Boolean(rowPathError)
                          ? 'input mono tabular has-error'
                          : 'input mono tabular'
                      }
                      step={valueSchema?.validation?.integer ? 1 : 'any'}
                      min={valueSchema?.validation?.minimum}
                      max={valueSchema?.validation?.maximum}
                      aria-label={`${label} ${row.k || m.kvValuePlaceholder}`}
                      placeholder={m.kvValuePlaceholder}
                      value={row.v === '' ? '' : String(row.v)}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const parsed = raw === '' ? '' : Number.isFinite(Number(raw)) ? Number(raw) : raw;
                        emit(rows.map((r) => (r.id === row.id ? { ...r, v: parsed } : r)));
                      }}
                    />
                  ) : (
                    <input
                      type="text"
                      className={rowPathError ? 'input mono has-error' : 'input mono'}
                      aria-label={`${label} ${row.k || m.kvValuePlaceholder}`}
                      placeholder={m.kvValuePlaceholder}
                      value={String(row.v)}
                      onChange={(e) =>
                        emit(rows.map((r) => (r.id === row.id ? { ...r, v: e.target.value } : r)))
                      }
                    />
                  )}
                  <button
                    type="button"
                    className={styles.smallIconBtn}
                    aria-label={`${m.deleteItem} ${row.k || label}`}
                    onClick={() => emit(rows.filter((r) => r.id !== row.id))}
                  >
                    <Icon name="trash" size="xs" />
                  </button>
                </div>
                {rowError ? <p className={styles.fieldError}>{rowError}</p> : null}
              </div>
            );
          })}
        </div>
      ) : null}
      {error && !hasDuplicateKeys && !hasBlankKey ? <p className={styles.fieldError}>{error}</p> : null}
    </div>
  );
}

/* ============================================================================
   Scalar Array Control (e.g., `args`, boolean flags, numeric lists)
   ============================================================================ */
export function ScalarArrayControl({
  label,
  description,
  itemType,
  value,
  error,
  locale,
  onChange,
}: {
  label: string;
  description?: string;
  itemType: 'string' | 'number' | 'boolean';
  value: unknown;
  error?: string;
  locale: UiLocale;
  onChange: (next: Array<string | number | boolean>) => void;
}): ReactElement {
  const m = getConfigMessages(locale);
  const list: Array<string | number | boolean> = Array.isArray(value)
    ? (value as Array<string | number | boolean>)
    : [];

  const defaultNewEntry: string | number | boolean =
    itemType === 'boolean' ? false : itemType === 'number' ? 0 : '';

  return (
    <div className={styles.kvBlock}>
      <div className={styles.kvHead}>
        <span className="field-label">{label}</span>
        <button
          type="button"
          className={styles.textAction}
          onClick={() => onChange([...list, defaultNewEntry])}
        >
          <Icon name="plus" size="xs" />
          <span>{m.addEntry}</span>
        </button>
      </div>
      {description ? <p className="field-hint">{description}</p> : null}
      {list.length > 0 ? (
        <div className={styles.kvRows}>
          {list.map((entry, idx) => (
            <div key={idx} className={styles.argRow}>
              {itemType === 'boolean' ? (
                <div className={styles.boolArrayCell}>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={Boolean(entry)}
                    aria-label={`${label} #${idx + 1}`}
                    className="switch-btn"
                    onClick={() =>
                      onChange(list.map((v, i) => (i === idx ? !Boolean(v) : v)))
                    }
                  >
                    <span className="switch-track">
                      <span className="switch-thumb" />
                    </span>
                  </button>
                  <span className={styles.originMuted}>
                    {Boolean(entry) ? m.boolTrue : m.boolFalse}
                  </span>
                </div>
              ) : itemType === 'number' ? (
                <input
                  type="number"
                  className="input mono tabular"
                  aria-label={`${label} #${idx + 1}`}
                  value={entry === '' ? '' : String(entry)}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const nextVal = raw === '' ? '' : Number.isFinite(Number(raw)) ? Number(raw) : raw;
                    onChange(list.map((v, i) => (i === idx ? nextVal : v)));
                  }}
                />
              ) : (
                <input
                  type="text"
                  className="input mono"
                  aria-label={`${label} #${idx + 1}`}
                  value={typeof entry === 'string' ? entry : String(entry ?? '')}
                  onChange={(e) => {
                    onChange(list.map((v, i) => (i === idx ? e.target.value : v)));
                  }}
                />
              )}
              <div className={styles.itemControls}>
                <button
                  type="button"
                  className={styles.smallIconBtn}
                  disabled={idx === 0}
                  aria-label={`${m.moveUp} ${label} #${idx + 1}`}
                  onClick={() => onChange(reorderList(list, idx, -1))}
                >
                  <ConfigIcon name="arrowUp" size={13} />
                </button>
                <button
                  type="button"
                  className={styles.smallIconBtn}
                  disabled={idx === list.length - 1}
                  aria-label={`${m.moveDown} ${label} #${idx + 1}`}
                  onClick={() => onChange(reorderList(list, idx, 1))}
                >
                  <ConfigIcon name="arrowDown" size={13} />
                </button>
                <button
                  type="button"
                  className={styles.smallIconBtn}
                  aria-label={`${m.deleteItem} ${label} #${idx + 1}`}
                  onClick={() => onChange(list.filter((_, i) => i !== idx))}
                >
                  <Icon name="trash" size="xs" />
                </button>
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {error ? <p className={styles.fieldError}>{error}</p> : null}
    </div>
  );
}

/* ============================================================================
   Set Field Control (Multi-select + static presets + allowCustom + suggestions)
   ============================================================================ */
export function SetFieldControl({
  fieldPath,
  field,
  label,
  value,
  siblingObj,
  error,
  locale,
  onChange,
  onOpenSuggestions,
}: {
  fieldPath: string;
  field: ConfigSchemaField;
  label: string;
  value: unknown;
  siblingObj?: Record<string, unknown>;
  error?: string;
  locale: UiLocale;
  onChange: (next: ConfigScalar[]) => void;
  onOpenSuggestions?: (spec: SuggestionsModalTarget) => void;
}): ReactElement {
  const m = getConfigMessages(locale);
  const [customDraft, setCustomDraft] = useState('');
  const selected: ConfigScalar[] = Array.isArray(value) ? (value as ConfigScalar[]) : [];
  const presets = field.items?.choices?.presets ?? [];
  const allowCustom = field.items?.choices ? field.items.choices.allowCustom : true;
  const presetValues = new Set(presets.map((p) => String(p.value)));
  const customSelected = selected.filter((v) => !presetValues.has(String(v)));

  function toggleValue(val: ConfigScalar): void {
    const exists = selected.some((item) => deepEqual(item, val));
    if (exists) {
      onChange(selected.filter((item) => !deepEqual(item, val)));
    } else {
      onChange([...selected, val]);
    }
  }

  function addCustom(): void {
    const trimmed = customDraft.trim();
    if (!trimmed) return;
    const parsed: ConfigScalar =
      field.items?.type === 'number' && Number.isFinite(Number(trimmed))
        ? Number(trimmed)
        : trimmed;
    if (!selected.some((item) => deepEqual(item, parsed))) {
      onChange([...selected, parsed]);
    }
    setCustomDraft('');
  }

  return (
    <div className="field">
      <div className={styles.fieldHead}>
        <span className="field-label">
          {label}
          {field.required ? <span className={styles.reqMark} aria-hidden="true">*</span> : null}
        </span>
        {field.suggestions && onOpenSuggestions ? (
          <button
            type="button"
            className={styles.textAction}
            onClick={() =>
              onOpenSuggestions({
                fieldPath,
                title: field.suggestions?.title ?? label,
                description: field.suggestions?.description,
                kind: 'set',
                hint: field.suggestions?.hint,
                deps: extractSuggestionDeps(field.suggestions?.dependsOn, siblingObj),
                onApplyScalar: (suggested) => {
                  if (Array.isArray(suggested)) {
                    onChange(suggested as ConfigScalar[]);
                  } else if (!selected.some((item) => deepEqual(item, suggested))) {
                    onChange([...selected, suggested]);
                  }
                },
              })
            }
          >
            <ConfigIcon name="sparkles" size={13} />
            <span>{field.suggestions.title ?? m.suggestBtn}</span>
          </button>
        ) : null}
      </div>

      {presets.length > 0 ? (
        <div className={styles.toggleSet} role="group" aria-label={label}>
          {presets.map((preset) => {
            const pVal = preset.value as ConfigScalar;
            const active = selected.some((item) => deepEqual(item, pVal));
            return (
              <button
                key={preset.id}
                type="button"
                className={styles.toggleOpt}
                aria-pressed={active}
                onClick={() => toggleValue(pVal)}
              >
                {preset.title}
              </button>
            );
          })}
        </div>
      ) : null}

      {customSelected.length > 0 ? (
        <div className={styles.toggleSet}>
          {customSelected.map((val) => (
            <button
              key={String(val)}
              type="button"
              className={styles.toggleOpt}
              aria-pressed="true"
              onClick={() => toggleValue(val)}
            >
              <span>{String(val)}</span>
              <Icon name="close" size="xs" />
            </button>
          ))}
        </div>
      ) : null}

      {allowCustom ? (
        <div className={styles.inputRow}>
          <input
            type="text"
            className="input"
            aria-label={`${label} (${m.addEntry})`}
            placeholder={m.customValuePlaceholder}
            value={customDraft}
            onChange={(e) => setCustomDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addCustom();
              }
            }}
          />
          <button type="button" className="btn btn-soft" onClick={addCustom}>
            {m.addEntry}
          </button>
        </div>
      ) : null}

      {field.description ? <p className="field-hint">{field.description}</p> : null}
      {error ? <p className={styles.fieldError}>{error}</p> : null}
    </div>
  );
}

/* ============================================================================
   Single Scalar Field / Property Control (String / Number / Boolean)
   ============================================================================ */
export function ScalarFieldControl({
  fieldPath,
  field,
  label,
  value,
  siblingObj,
  localValues,
  externalPluginValues,
  error,
  locale,
  compact = false,
  onChange,
  onOpenSuggestions,
}: {
  fieldPath: string;
  field: ConfigSchemaField;
  label: string;
  value: unknown;
  siblingObj?: Record<string, unknown>;
  localValues: Record<string, unknown>;
  externalPluginValues: Record<string, Record<string, unknown>>;
  error?: string;
  locale: UiLocale;
  compact?: boolean;
  onChange: (next: unknown) => void;
  onOpenSuggestions?: (spec: SuggestionsModalTarget) => void;
}): ReactElement {
  const m = getConfigMessages(locale);
  const inputId = useId();

  // Boolean control
  if (field.type === 'boolean') {
    const checked = Boolean(value);
    if (compact) {
      return (
        <div className="field">
          <label className="check-row" htmlFor={inputId}>
            <input
              id={inputId}
              type="checkbox"
              checked={checked}
              onChange={(e) => onChange(e.target.checked)}
            />
            <span>{label}</span>
          </label>
          {field.description ? <p className="field-hint">{field.description}</p> : null}
          {error ? <p className={styles.fieldError}>{error}</p> : null}
        </div>
      );
    }
    return (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        className="switch-btn"
        onClick={() => onChange(!checked)}
      >
        <span className="switch-track">
          <span className="switch-thumb" />
        </span>
      </button>
    );
  }

  // Number control
  if (field.type === 'number') {
    const strVal = value === undefined || value === null ? '' : String(value);
    return (
      <div className="field">
        {compact ? (
          <label htmlFor={inputId} className="field-label">
            {label}
            {field.required ? <span className={styles.reqMark} aria-hidden="true">*</span> : null}
          </label>
        ) : null}
        <input
          id={inputId}
          type="number"
          className={error ? 'input tabular has-error' : 'input tabular'}
          aria-label={compact ? undefined : label}
          step={field.validation?.integer ? 1 : 'any'}
          min={field.validation?.minimum}
          max={field.validation?.maximum}
          value={strVal}
          onChange={(e) => {
            const raw = e.target.value;
            if (raw === '') {
              onChange(undefined);
            } else {
              const num = Number(raw);
              onChange(Number.isFinite(num) ? num : raw);
            }
          }}
        />
        {compact && field.description ? <p className="field-hint">{field.description}</p> : null}
        {error ? <p className={styles.fieldError}>{error}</p> : null}
      </div>
    );
  }

  // String control: const
  if (field.const !== undefined) {
    return (
      <div className="field">
        {compact ? <span className="field-label">{label}</span> : null}
        <input
          type="text"
          className="input mono"
          aria-label={label}
          value={String(field.const)}
          disabled
          readOnly
        />
      </div>
    );
  }

  // String control: valueRef (dropdown from local/external plugin array keys + include)
  if (field.valueRef) {
    const options = resolveValueRefOptions(field, localValues, externalPluginValues);
    const currentStr = value === undefined || value === null ? '' : String(value);
    const hasCurrent = currentStr !== '' && options.some((o) => o.value === currentStr);

    return (
      <div className="field">
        {compact ? (
          <label htmlFor={inputId} className="field-label">
            {label}
            {field.required ? <span className={styles.reqMark} aria-hidden="true">*</span> : null}
          </label>
        ) : null}
        <div className="select-wrap">
          <select
            id={inputId}
            className={error ? 'select has-error' : 'select'}
            aria-label={compact ? undefined : label}
            value={currentStr}
            onChange={(e) => onChange(e.target.value === '' ? undefined : e.target.value)}
          >
            {!field.required ? <option value="">{m.unsetOption}</option> : null}
            {field.required && currentStr === '' ? (
              <option value="">{m.selectPlaceholder}</option>
            ) : null}
            {currentStr !== '' && !hasCurrent ? (
              <option value={currentStr}>{currentStr}</option>
            ) : null}
            {options.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
          <Icon name="chevronDown" size="xs" className="select-chevron" />
        </div>
        {compact && field.description ? <p className="field-hint">{field.description}</p> : null}
        {error ? <p className={styles.fieldError}>{error}</p> : null}
      </div>
    );
  }

  // String control: closed choices (allowCustom: false)
  if (field.choices && !field.choices.allowCustom) {
    const presets = field.choices.presets;
    const currentStr = value === undefined || value === null ? '' : String(value);
    const useSegmented =
      !compact
      && presets.length >= 2
      && presets.length <= 3
      && (field.required || field.default !== undefined);

    if (useSegmented) {
      return (
        <div className={styles.controlStack}>
          <div className="segmented" role="group" aria-label={label}>
            {presets.map((preset) => {
              const pVal = String(preset.value);
              return (
                <button
                  key={preset.id}
                  type="button"
                  className="seg-btn"
                  aria-pressed={currentStr === pVal}
                  onClick={() => onChange(preset.value)}
                >
                  {preset.title}
                </button>
              );
            })}
          </div>
          {error ? <p className={styles.fieldError}>{error}</p> : null}
        </div>
      );
    }

    return (
      <div className="field">
        {compact ? (
          <label htmlFor={inputId} className="field-label">
            {label}
            {field.required ? <span className={styles.reqMark} aria-hidden="true">*</span> : null}
          </label>
        ) : null}
        <div className="select-wrap">
          <select
            id={inputId}
            className={error ? 'select has-error' : 'select'}
            aria-label={compact ? undefined : label}
            value={currentStr}
            onChange={(e) => {
              const raw = e.target.value;
              if (raw === '') {
                onChange(undefined);
              } else {
                const matched = presets.find((p) => String(p.value) === raw);
                onChange(matched ? matched.value : raw);
              }
            }}
          >
            {!field.required && field.default === undefined ? (
              <option value="">{m.unsetOption}</option>
            ) : null}
            {field.required && currentStr === '' ? (
              <option value="">{m.selectPlaceholder}</option>
            ) : null}
            {presets.map((preset) => (
              <option key={preset.id} value={String(preset.value)}>
                {preset.title}
              </option>
            ))}
          </select>
          <Icon name="chevronDown" size="xs" className="select-chevron" />
        </div>
        {compact && field.description ? <p className="field-hint">{field.description}</p> : null}
        {error ? <p className={styles.fieldError}>{error}</p> : null}
      </div>
    );
  }

  // String control: free text + optional allowCustom presets + optional async suggestions
  const currentStr = value === undefined || value === null ? '' : String(value);
  const customPresets = field.choices?.allowCustom ? field.choices.presets : [];

  return (
    <div className="field">
      {compact ? (
        <div className={styles.fieldHead}>
          <label htmlFor={inputId} className="field-label">
            {label}
            {field.required ? <span className={styles.reqMark} aria-hidden="true">*</span> : null}
          </label>
          {field.suggestions && onOpenSuggestions ? (
            <button
              type="button"
              className={styles.textAction}
              onClick={() =>
                onOpenSuggestions({
                  fieldPath,
                  title: field.suggestions?.title ?? label,
                  description: field.suggestions?.description,
                  kind: 'scalar',
                  hint: field.suggestions?.hint,
                  deps: extractSuggestionDeps(field.suggestions?.dependsOn, siblingObj),
                  onApplyScalar: (suggested) => onChange(String(suggested)),
                })
              }
            >
              <ConfigIcon name="sparkles" size={13} />
              <span>{field.suggestions.title ?? m.suggestBtn}</span>
            </button>
          ) : null}
        </div>
      ) : null}

      <div className={styles.inputRow}>
        <input
          id={inputId}
          type="text"
          className={error ? 'input has-error' : 'input'}
          aria-label={compact ? undefined : label}
          value={currentStr}
          onChange={(e) => onChange(e.target.value)}
        />
        {!compact && field.suggestions && onOpenSuggestions ? (
          <button
            type="button"
            className="btn btn-soft"
            onClick={() =>
              onOpenSuggestions({
                fieldPath,
                title: field.suggestions?.title ?? label,
                description: field.suggestions?.description,
                kind: 'scalar',
                hint: field.suggestions?.hint,
                deps: extractSuggestionDeps(field.suggestions?.dependsOn, siblingObj),
                onApplyScalar: (suggested) => onChange(String(suggested)),
              })
            }
          >
            <ConfigIcon name="sparkles" size={13} />
            <span>{field.suggestions.title ?? m.suggestBtn}</span>
          </button>
        ) : null}
      </div>

      {customPresets.length > 0 ? (
        <div className={styles.presetQuickRow}>
          {customPresets.map((preset) => {
            const pVal = String(preset.value);
            return (
              <button
                key={preset.id}
                type="button"
                className={styles.toggleOpt}
                aria-pressed={currentStr === pVal}
                onClick={() => onChange(currentStr === pVal && !field.required ? undefined : preset.value)}
              >
                {preset.title}
              </button>
            );
          })}
        </div>
      ) : null}

      {compact && field.description ? <p className="field-hint">{field.description}</p> : null}
      {error ? <p className={styles.fieldError}>{error}</p> : null}
    </div>
  );
}

/* ============================================================================
   Object Properties Editor (Generic for Fixed Objects, Array Items, & Variants)
   ============================================================================ */
export function ObjectPropertiesEditor({
  objectPath,
  kvScopePath,
  objectSchema,
  value,
  isCommonLayer,
  locale,
  validationErrors,
  localValues,
  externalPluginValues,
  availablePlatforms,
  skipPropertyKeys,
  onSwitchPlatform,
  onChange,
  onOpenSuggestions,
}: {
  objectPath: string;
  kvScopePath: KvScopePath;
  objectSchema: ConfigSchemaField;
  value: ConfigObject;
  isCommonLayer: boolean;
  locale: UiLocale;
  validationErrors: Record<string, string>;
  localValues: Record<string, unknown>;
  externalPluginValues: Record<string, Record<string, unknown>>;
  availablePlatforms: readonly PlatformTarget[];
  skipPropertyKeys?: ReadonlySet<string>;
  onSwitchPlatform: (target: PlatformTarget) => void;
  onChange: (nextObj: ConfigObject) => void;
  onOpenSuggestions: (spec: SuggestionsModalTarget) => void;
}): ReactElement {
  const m = getConfigMessages(locale);
  const kvDraftStore = useKvDraftStore();
  const [nestedKey, setNestedKey] = useState<string | null>(null);
  const [clearedNotice, setClearedNotice] = useState<string[] | null>(null);

  const { properties } = resolveObjectProperties(objectSchema, value);
  const { primaryKeys, nestedObjectArrayKeys, disclosureKeys, platformOnlyKeys } =
    partitionObjectProperties(objectSchema, value);

  const visiblePrimary = primaryKeys.filter((k) => !skipPropertyKeys?.has(k));
  const visibleNestedArrays = nestedObjectArrayKeys.filter((k) => !skipPropertyKeys?.has(k));
  const visibleDisclosure = disclosureKeys.filter((k) => !skipPropertyKeys?.has(k));
  const visiblePlatformOnly = platformOnlyKeys.filter((k) => !skipPropertyKeys?.has(k));

  function handlePropChange(propKey: string, nextPropVal: unknown): void {
    const { nextObject, clearedKeys } = applyObjectPropertyChange(
      objectSchema,
      value,
      propKey,
      nextPropVal,
    );
    const clears = properties[propKey]?.clearsOnChange;
    if (clears && !deepEqual(value[propKey], nextPropVal)) {
      for (const targetKey of clears) {
        kvDraftStore.clearPrefix(kvProperty(kvScopePath, targetKey));
      }
    }
    if (clearedKeys.length > 0) {
      const titles = clearedKeys.map((k) => properties[k]?.title ?? k);
      setClearedNotice(titles);
    } else {
      setClearedNotice(null);
    }
    onChange(nextObject);
  }

  function handleObjectSuggestionPatch(patch: {
    set?: Record<string, unknown>;
    unset?: string[];
  }): void {
    const next: ConfigObject = { ...value };
    if (patch.unset) {
      for (const k of patch.unset) {
        delete next[k];
        kvDraftStore.clearPrefix(kvProperty(kvScopePath, k));
      }
    }
    if (patch.set) {
      for (const [k, v] of Object.entries(patch.set)) {
        next[k] = v;
        const propSchema = properties[k];
        if (propSchema?.type === 'object' && propSchema.additionalProperties && !propSchema.properties) {
          kvDraftStore.clearPrefix(kvProperty(kvScopePath, k));
        }
      }
    }
    setClearedNotice(null);
    onChange(next);
  }

  function renderProperty(propKey: string): ReactElement | null {
    const propSchema = properties[propKey];
    if (!propSchema) return null;
    const propPath = `${objectPath}.${propKey}`;
    const propError = validationErrors[propPath];
    const propLabel = propSchema.title ?? propKey;
    const propValue = value[propKey];

    if (propSchema.type === 'set') {
      return (
        <div key={propKey} className={styles.gridFull}>
          <SetFieldControl
            fieldPath={propPath}
            field={propSchema}
            label={propLabel}
            value={propValue}
            siblingObj={value}
            error={propError}
            locale={locale}
            onChange={(next) => handlePropChange(propKey, next)}
            onOpenSuggestions={onOpenSuggestions}
          />
        </div>
      );
    }

    if (propSchema.type === 'object' && propSchema.properties) {
      return (
        <div key={propKey} className={styles.gridFull}>
          <div className="field">
            <span className="field-label">{propLabel}</span>
            {propSchema.description ? <p className="field-hint">{propSchema.description}</p> : null}
            <ObjectPropertiesEditor
              objectPath={propPath}
              kvScopePath={kvProperty(kvScopePath, propKey)}
              objectSchema={propSchema}
              value={isRecord(propValue) ? propValue : {}}
              isCommonLayer={isCommonLayer}
              locale={locale}
              validationErrors={validationErrors}
              localValues={localValues}
              externalPluginValues={externalPluginValues}
              availablePlatforms={availablePlatforms}
              onSwitchPlatform={onSwitchPlatform}
              onChange={(nextObj) => handlePropChange(propKey, nextObj)}
              onOpenSuggestions={onOpenSuggestions}
            />
          </div>
        </div>
      );
    }

    if (propSchema.type === 'object' && propSchema.additionalProperties) {
      return (
        <div key={propKey} className={styles.gridFull}>
          <KvObjectControl
            kvScopePath={kvProperty(kvScopePath, propKey)}
            fieldPath={propPath}
            label={propLabel}
            description={propSchema.description}
            valueSchema={typeof propSchema.additionalProperties === 'object' ? propSchema.additionalProperties : undefined}
            value={isRecord(propValue) ? propValue : undefined}
            error={propError}
            validationErrors={validationErrors}
            locale={locale}
            onChange={(next) => handlePropChange(propKey, Object.keys(next).length > 0 ? next : undefined)}
          />
        </div>
      );
    }

    if (propSchema.type === 'array' && propSchema.items && propSchema.items.type !== 'object') {
      const itemType =
        propSchema.items.type === 'number' || propSchema.items.type === 'boolean'
          ? propSchema.items.type
          : 'string';
      return (
        <div key={propKey} className={styles.gridFull}>
          <ScalarArrayControl
            label={propLabel}
            description={propSchema.description}
            itemType={itemType}
            value={propValue}
            error={propError}
            locale={locale}
            onChange={(next) => handlePropChange(propKey, next.length > 0 ? next : undefined)}
          />
        </div>
      );
    }

    const isWideText =
      propSchema.type === 'string'
      && !propSchema.choices
      && !propSchema.valueRef
      && (propSchema.validation?.maxLength ?? 0) >= 200;

    return (
      <div key={propKey} className={isWideText ? styles.gridFull : undefined}>
        <ScalarFieldControl
          fieldPath={propPath}
          field={propSchema}
          label={propLabel}
          value={propValue}
          siblingObj={value}
          localValues={localValues}
          externalPluginValues={externalPluginValues}
          error={propError}
          locale={locale}
          compact
          onChange={(next) => handlePropChange(propKey, next)}
          onOpenSuggestions={onOpenSuggestions}
        />
      </div>
    );
  }

  // Check if object-level suggestions are applicable (e.g. skip if all targets are platformOnly on common layer)
  const objSuggestions = objectSchema.suggestions;
  const objSuggestionTargetsAllPlatformOnly = Boolean(
    isCommonLayer
      && objSuggestions?.targets?.length
      && objSuggestions.targets.every((t) => Boolean(properties[t]?.platformOnly)),
  );

  return (
    <div className={styles.objectEditorStack}>
      {objSuggestions && !objSuggestionTargetsAllPlatformOnly ? (
        <div className={styles.objectSuggestRow}>
          <button
            type="button"
            className="btn btn-accent-soft"
            onClick={() =>
              onOpenSuggestions({
                fieldPath: objectPath,
                title: objSuggestions.title ?? m.suggestBtn,
                description: objSuggestions.description,
                kind: 'object',
                hint: objSuggestions.hint,
                deps: extractSuggestionDeps(objSuggestions.dependsOn, value),
                onApplyObjectPatch: handleObjectSuggestionPatch,
              })
            }
          >
            <ConfigIcon name="sparkles" size={14} />
            <span>{objSuggestions.title ?? m.suggestBtn}</span>
          </button>
        </div>
      ) : null}

      {clearedNotice && clearedNotice.length > 0 ? (
        <p className={styles.fieldNotice} role="status">
          {m.clearedFieldsPrefix}
          {clearedNotice.join('、')}
        </p>
      ) : null}

      <div className={styles.fieldGrid}>
        {visiblePrimary.map((key) => renderProperty(key))}
        {!isCommonLayer ? visiblePlatformOnly.map((key) => renderProperty(key)) : null}
      </div>

      {isCommonLayer && visiblePlatformOnly.length > 0 ? (
        <div className={styles.platformGate}>
          <p className={styles.platformGateText}>
            {m.platformOnlyTitle} ({visiblePlatformOnly.map((k) => properties[k]?.title ?? k).join(' / ')})
          </p>
          <div className={styles.platformSwitchBtns}>
            {availablePlatforms.slice(0, 3).map((target) => (
              <button
                key={target}
                type="button"
                className={styles.textAction}
                onClick={() => onSwitchPlatform(target)}
              >
                {m.platformOnlySwitchTo} {TARGET_DISPLAY_NAMES[target][locale]}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {visibleNestedArrays.map((propKey) => {
        const propSchema = properties[propKey]!;
        const list = Array.isArray(value[propKey]) ? value[propKey] : [];
        const nestedTitle = propSchema.title ?? propKey;
        const arrayPath = `${objectPath}.${propKey}`;
        const hasNestedError = Object.keys(validationErrors).some((p) =>
          p === arrayPath || p.startsWith(`${arrayPath}.`),
        );
        return (
          <div key={propKey} className={styles.editorActionRow}>
            <div className={styles.editorActionInfo}>
              <div className={styles.editorActionTitle}>{nestedTitle}</div>
              <p className={hasNestedError ? styles.fieldError : styles.editorActionSummary}>
                {list.length === 0
                  ? m.nestedEmptySummary
                  : `${list.length} ${m.nestedCountSuffix}`}
              </p>
            </div>
            <button
              type="button"
              className="btn btn-soft"
              onClick={() => setNestedKey(propKey)}
            >
              {m.manageNestedBtn}
            </button>
            {nestedKey === propKey ? (
              <NestedArrayDialog
                open
                title={nestedTitle}
                subtitle={typeof value.key === 'string' && value.key ? value.key : undefined}
                arrayPath={arrayPath}
                kvScopePath={kvProperty(kvScopePath, propKey)}
                rowIdentity={kvDraftStore.rowIdentity}
                arraySchema={propSchema}
                arrayError={validationErrors[arrayPath]}
                items={list}
                locale={locale}
                onChange={(next) => onChange({ ...value, [propKey]: next })}
                onClose={() => setNestedKey(null)}
                renderItem={(itemProps) => (
                  <ObjectPropertiesEditor
                    {...itemProps}
                    objectSchema={propSchema.items!}
                    isCommonLayer={isCommonLayer}
                    locale={locale}
                    validationErrors={validationErrors}
                    localValues={localValues}
                    externalPluginValues={externalPluginValues}
                    availablePlatforms={availablePlatforms}
                    onSwitchPlatform={onSwitchPlatform}
                    onOpenSuggestions={onOpenSuggestions}
                  />
                )}
              />
            ) : null}
          </div>
        );
      })}

      {visibleDisclosure.length > 0 ? (
        <details className="quiet-disclosure">
          <summary>
            <Icon name="chevronRight" size="xs" className="chev" />
            <span>
              {m.advancedFieldsSummary} ({visibleDisclosure.map((k) => properties[k]?.title ?? k).join(' · ')})
            </span>
          </summary>
          <div className={styles.disclosureStack}>
            {visibleDisclosure.map((key) => renderProperty(key))}
          </div>
        </details>
      ) : null}
    </div>
  );
}
