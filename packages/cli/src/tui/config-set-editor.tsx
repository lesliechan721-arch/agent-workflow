import { Box, Text, useInput } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import {
  canonicalizePluginConfigValueForSchema,
  getEffectivePluginConfigSetItems,
  stablePluginConfigStringify,
  validatePluginConfigValue,
  type PluginConfigScalar,
  type PluginConfigScalarArray,
  type PluginConfigScalarField,
  type PluginConfigSetField,
  type PluginConfigSetPropertyField,
  type PluginConfigValidationIssue,
} from '@lesliechan721/aw-plugin-core';

import type { ConfigSuggestionsResponseV2, ScalarSuggestionItemV2 } from '../utils/plugin-config-suggestions.js';
import { ActionRow, InputCard } from './components.js';
import {
  configReferenceMessage,
  configReferenceSelection,
  type ConfigReferenceContext,
} from './config-references.js';
import { presentConfigValue, safeConfigText } from './config-value-presentation.js';
import { InputDisplay, removeLastGrapheme } from './input-display.js';
import { tuiTheme } from './theme.js';

interface SetOptionItem {
  key: string;
  value: PluginConfigScalar;
  title: string;
  description?: string;
  recommended?: boolean;
  source?: ScalarSuggestionItemV2['source'];
}

export interface ConfigSetSuggestionsState {
  items: ScalarSuggestionItemV2[];
  status?: ConfigSuggestionsResponseV2['status'];
  notice?: string;
  refresh: () => void;
}

const sourceLabels: Record<NonNullable<ScalarSuggestionItemV2['source']>, string> = {
  dynamic: '动态',
  configured: '已配置',
  merged: '合并',
  builtin: '内置',
};

function initialSetValues(
  definition: PluginConfigSetField | PluginConfigSetPropertyField,
  value: unknown,
): PluginConfigScalarArray {
  if (!Array.isArray(value)) return [];
  const itemSchema = getEffectivePluginConfigSetItems(definition);
  const seen = new Set<string>();
  const valid: PluginConfigScalar[] = [];
  for (const entry of value) {
    if (validatePluginConfigValue(itemSchema, entry).length > 0) continue;
    const key = stablePluginConfigStringify(entry as PluginConfigScalar);
    if (seen.has(key)) continue;
    seen.add(key);
    valid.push(entry as PluginConfigScalar);
  }
  return canonicalizePluginConfigValueForSchema(definition, valid as PluginConfigScalarArray) as PluginConfigScalarArray;
}

function parseCustomScalar(
  itemSchema: PluginConfigScalarField,
  raw: string,
): { ok: true; value: PluginConfigScalar } | { ok: false; error: string } {
  if (itemSchema.type === 'number') {
    const parsed = raw.trim() === '' ? NaN : Number(raw);
    if (!Number.isFinite(parsed)) {
      return { ok: false, error: '请输入数字；空输入不会保存为 0。' };
    }
    return { ok: true, value: parsed };
  }
  if (itemSchema.type === 'boolean') {
    const normalized = raw.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1' || normalized === 'yes') return { ok: true, value: true };
    if (normalized === 'false' || normalized === '0' || normalized === 'no') return { ok: true, value: false };
    return { ok: false, error: '请输入 true 或 false。' };
  }
  return { ok: true, value: raw };
}

/** One-screen multi-select checkbox editor for Config v5 type: "set" fields and properties. */
export function ConfigSetEditor(props: {
  definition: PluginConfigSetField | PluginConfigSetPropertyField;
  value: unknown;
  columns: number;
  rowBudget: number;
  active: boolean;
  error?: string;
  suggestions?: ConfigSetSuggestionsState;
  referenceContext?: ConfigReferenceContext;
  onOpenReferenceSource?: (scalar: PluginConfigScalarField) => void;
  referenceNotice?: (scalar: PluginConfigScalarField, value: unknown) => string | undefined;
  onConfirm: (value: PluginConfigScalarArray) => boolean;
  onCancel: () => void;
  onDraftChange?: (revision: string | undefined) => void;
  formatIssue?: (issue: PluginConfigValidationIssue, item?: string | number) => string;
}): React.JSX.Element {
  const itemSchema = useMemo(
    () => getEffectivePluginConfigSetItems(props.definition),
    [props.definition],
  );
  const initialCanonical = useMemo(
    () => initialSetValues(props.definition, props.value),
    [props.definition, props.value],
  );
  const [selected, setSelected] = useState<PluginConfigScalar[]>(() => [...initialCanonical]);
  const [customInput, setCustomInput] = useState('');
  const [focus, setFocus] = useState(0);
  const [error, setError] = useState<string>();

  const allowCustom = !itemSchema.valueRef
    && itemSchema.choices?.allowCustom !== false
    && itemSchema.const === undefined;
  const reference = itemSchema.valueRef
    ? configReferenceSelection(props.referenceContext, itemSchema)
    : undefined;
  const canOpenSource = Boolean(itemSchema.valueRef?.plugin && props.onOpenReferenceSource);

  const selectedKeys = useMemo(
    () => new Set(selected.map((entry) => stablePluginConfigStringify(entry))),
    [selected],
  );

  const options = useMemo<SetOptionItem[]>(() => {
    const result: SetOptionItem[] = [];
    const seen = new Set<string>();
    const pushOption = (entry: Omit<SetOptionItem, 'key'>): void => {
      const key = stablePluginConfigStringify(entry.value);
      if (seen.has(key)) return;
      seen.add(key);
      result.push({ ...entry, key });
    };

    if (reference) {
      for (const choice of reference.choices) {
        pushOption({ value: choice.value, title: safeConfigText(choice.title) });
      }
    } else {
      if (props.definition.suggestions && props.suggestions?.items.length) {
        for (const item of props.suggestions.items) {
          pushOption({
            value: item.value,
            title: safeConfigText(item.title),
            description: item.description ? safeConfigText(item.description) : undefined,
            recommended: item.recommended,
            source: item.source,
          });
        }
      }
      if (itemSchema.const !== undefined) {
        pushOption({
          value: itemSchema.const,
          title: `固定值 · ${presentConfigValue({ definition: itemSchema, value: itemSchema.const }).text}`,
        });
      } else {
        for (const preset of itemSchema.choices?.presets ?? []) {
          pushOption({
            value: preset.value,
            title: safeConfigText(preset.title),
            description: preset.description ? safeConfigText(preset.description) : undefined,
            recommended: preset.recommended,
          });
        }
        if (itemSchema.type === 'boolean' && (!itemSchema.choices || itemSchema.choices.allowCustom)) {
          for (const bool of [true, false]) {
            pushOption({ value: bool, title: bool ? '开启' : '关闭' });
          }
        }
      }
    }

    // Keep any already-selected custom or stale values visible so they can be unchecked.
    for (const value of selected) {
      pushOption({
        value,
        title: presentConfigValue({ definition: itemSchema, value }).text,
      });
    }
    return result;
  }, [reference, props.definition.suggestions, props.suggestions?.items, itemSchema, selected]);

  const customRowIndex = allowCustom ? options.length : -1;
  const sourceRowIndex = canOpenSource ? options.length + (allowCustom ? 1 : 0) : -1;
  const totalRows = options.length + (allowCustom ? 1 : 0) + (canOpenSource ? 1 : 0);
  const clampedFocus = totalRows > 0 ? Math.min(focus, totalRows - 1) : 0;
  const onCustomRow = allowCustom && clampedFocus === customRowIndex;

  const canonicalSelected = useMemo(
    () => canonicalizePluginConfigValueForSchema(props.definition, selected as PluginConfigScalarArray) as PluginConfigScalarArray,
    [props.definition, selected],
  );

  const issues = useMemo(
    () => validatePluginConfigValue(props.definition, canonicalSelected),
    [props.definition, canonicalSelected],
  );

  const issueText = (entries: PluginConfigValidationIssue[], item?: string | number): string =>
    entries.slice(0, 2).map((issue) => props.formatIssue?.(issue, item) ?? issue.message).join('；');

  const revision = stablePluginConfigStringify(canonicalSelected) !== stablePluginConfigStringify(initialCanonical)
    || customInput.length > 0
    ? JSON.stringify([canonicalSelected, customInput])
    : undefined;
  const onDraftChange = props.onDraftChange;
  useEffect(() => { onDraftChange?.(revision); }, [revision, onDraftChange]);
  useEffect(() => () => onDraftChange?.(undefined), [onDraftChange]);

  const toggleValue = (candidate: PluginConfigScalar): void => {
    const key = stablePluginConfigStringify(candidate);
    if (selectedKeys.has(key)) {
      setSelected((current) => current.filter((entry) => stablePluginConfigStringify(entry) !== key));
      setError(undefined);
      return;
    }
    if (itemSchema.valueRef) {
      const selection = configReferenceSelection(props.referenceContext, itemSchema);
      if (selection.issues.length || !selection.choices.some((choice) => choice.value === candidate)) {
        setError(configReferenceMessage(itemSchema, selection, candidate) ?? '引用选项已变化，请重新选择。');
        return;
      }
    }
    const next = canonicalizePluginConfigValueForSchema(
      props.definition,
      [...selected, candidate] as PluginConfigScalarArray,
    ) as PluginConfigScalarArray;
    const maxItems = props.definition.validation?.maxItems;
    if (maxItems !== undefined && next.length > maxItems) {
      setError(`最多只能选择 ${maxItems} 项。`);
      return;
    }
    setSelected(next);
    setError(undefined);
  };

  const confirm = (): void => {
    if (itemSchema.valueRef) {
      const selection = configReferenceSelection(props.referenceContext, itemSchema);
      const invalid = canonicalSelected.find((entry) =>
        selection.issues.length || !selection.choices.some((choice) => choice.value === entry));
      if (invalid !== undefined) {
        setError(configReferenceMessage(itemSchema, selection, invalid) ?? '引用选项已变化，请重新选择。');
        return;
      }
    }
    if (issues.length > 0) {
      setError(issueText(issues));
      return;
    }
    props.onConfirm(canonicalSelected);
  };

  const addCustomValue = (): void => {
    const parsed = parseCustomScalar(itemSchema, customInput);
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const itemIssues = validatePluginConfigValue(itemSchema, parsed.value);
    if (itemIssues.length > 0) {
      setError(issueText(itemIssues, selected.length));
      return;
    }
    const key = stablePluginConfigStringify(parsed.value);
    if (!selectedKeys.has(key)) {
      const maxItems = props.definition.validation?.maxItems;
      if (maxItems !== undefined && selected.length + 1 > maxItems) {
        setError(`最多只能选择 ${maxItems} 项。`);
        return;
      }
      setSelected((current) => [...(canonicalizePluginConfigValueForSchema(
        props.definition,
        [...current, parsed.value] as PluginConfigScalarArray,
      ) as PluginConfigScalarArray)]);
    }
    setCustomInput('');
    setError(undefined);
  };

  useInput((input, key) => {
    if (key.escape) {
      if (onCustomRow && customInput.length > 0) {
        setCustomInput('');
        setError(undefined);
      } else {
        props.onCancel();
      }
      return;
    }
    if (key.upArrow || key.downArrow) {
      if (totalRows > 0) {
        setFocus((current) => {
          const base = Math.min(current, totalRows - 1);
          return (base + (key.upArrow ? -1 : 1) + totalRows) % totalRows;
        });
      }
      return;
    }
    if (onCustomRow) {
      if (key.return) {
        if (customInput.length > 0) addCustomValue();
        else confirm();
        return;
      }
      if (input === '\u0015' || (key.ctrl && input.toLowerCase() === 'u')) {
        setCustomInput('');
        setError(undefined);
        return;
      }
      if (key.backspace || key.delete) {
        setCustomInput(removeLastGrapheme);
        setError(undefined);
        return;
      }
      if (input && !key.ctrl && !key.meta && input >= ' ') {
        setCustomInput((current) => current + input);
        setError(undefined);
      }
      return;
    }
    if (canOpenSource && clampedFocus === sourceRowIndex) {
      if (key.return) props.onOpenReferenceSource!(itemSchema);
      return;
    }
    if (props.definition.suggestions && props.suggestions && input.toLowerCase() === 'r' && !key.ctrl && !key.meta) {
      setError(undefined);
      props.suggestions.refresh();
      return;
    }
    if (input === ' ' && clampedFocus < options.length) {
      toggleValue(options[clampedFocus]!.value);
      return;
    }
    if (key.return) {
      confirm();
    }
  }, { isActive: props.active });

  const referenceError = itemSchema.valueRef
    ? props.referenceNotice?.(itemSchema, canonicalSelected[0])
      ?? configReferenceMessage(itemSchema, reference, undefined)
    : undefined;
  const notice = error ?? props.error ?? referenceError ?? props.suggestions?.notice;
  const reservedRows = 2 + (notice ? 1 : 0) + (allowCustom ? 4 : 0) + (canOpenSource ? 1 : 0);
  const optionLimit = Math.max(1, props.rowBudget - reservedRows);
  const optionFocus = Math.min(clampedFocus, Math.max(0, options.length - 1));
  const offset = Math.max(0, Math.min(optionFocus, Math.max(0, options.length - optionLimit)));
  const visibleOptions = options.slice(offset, offset + optionLimit);

  return (
    <Box flexDirection="column">
      <Text color={tuiTheme.colors.muted} wrap="truncate-end">
        已选 {canonicalSelected.length} 项{canonicalSelected.length > 0
          ? ` · ${presentConfigValue({ definition: props.definition, value: canonicalSelected }).text}`
          : '（空）'}
      </Text>
      {notice
        ? <Text color={error || props.error ? tuiTheme.colors.warning : tuiTheme.colors.muted} wrap="truncate-end">{notice}</Text>
        : null}
      {options.length === 0 && !props.suggestions?.notice
        ? <Text color={tuiTheme.colors.muted}>{allowCustom ? '暂无预设项，可在下方输入自定义值。' : '没有可选项。'}</Text>
        : null}
      {visibleOptions.map((option, index) => {
        const absoluteIndex = offset + index;
        const checked = selectedKeys.has(option.key);
        const focused = clampedFocus === absoluteIndex;
        const badge = option.recommended ? '（推荐）' : '';
        const meta = option.source ? sourceLabels[option.source] : undefined;
        return (
          <ActionRow
            key={option.key}
            title={`${checked ? '[x]' : '[ ]'} ${option.title}${badge}`}
            description={option.description}
            meta={meta}
            focused={focused}
            compact
          />
        );
      })}
      {options.length > optionLimit
        ? <Text color={tuiTheme.colors.muted}>{offset + 1}–{Math.min(options.length, offset + optionLimit)} / {options.length} 项</Text>
        : null}
      {allowCustom ? (
        <InputCard
          focused={onCustomRow}
          title={
            <InputDisplay
              value={customInput}
              placeholder="添加自定义项（输入后按 Enter 加入；留空按 Enter 确认集合）"
              columns={Math.max(8, props.columns - 8)}
            />
          }
          description={onCustomRow
            ? '输入新值按 Enter 加入勾选 · 留空按 Enter 确认集合 · ↑↓ 回到列表'
            : '按 ↓ 移至此处输入自定义项'}
          status={error ? 'error' : undefined}
        />
      ) : null}
      {canOpenSource ? (
        <ActionRow
          title={`编辑来源 ${itemSchema.valueRef!.plugin}.${itemSchema.valueRef!.field}`}
          focused={clampedFocus === sourceRowIndex}
          compact
        />
      ) : null}
    </Box>
  );
}
