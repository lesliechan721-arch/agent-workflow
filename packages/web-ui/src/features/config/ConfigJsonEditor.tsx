import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from '../../components/Icons.tsx';
import type { UiLocale } from '../../types.ts';
import { deepEqual, isRecord, resolveObjectProperties, validateSchemaValue } from './configEngine.ts';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigLayerSelection, ConfigObject, ConfigSchemaField } from './configTypes.ts';
import styles from './ConfigWorkspace.module.css';

export const MASK = '[redacted]';

export interface JsonLayer {
  id: ConfigLayerSelection;
  title: string;
  fields: Record<string, ConfigSchemaField>;
  values: ConfigObject;
}
export interface JsonChange {
  layer: ConfigLayerSelection;
  field: string;
  value: unknown;
}

interface Props {
  locale: UiLocale;
  current: JsonLayer;
  layers?: JsonLayer[];
  profile?: boolean;
  disabled: boolean;
  onEdit: (changes: JsonChange[]) => void;
  onInvalid: (invalid: boolean) => void;
  children: ReactNode;
  actions?: ReactNode;
}

// JSON never coerces types or silently drops keys that the form cannot render.
function matchesShape(field: ConfigSchemaField, value: unknown, shared: boolean): boolean {
  if (shared && field.platformOnly) return false;
  if (field.const !== undefined && value !== field.const) return false;
  if (field.choices && !field.choices.allowCustom && !field.choices.presets.some(p => deepEqual(p.value, value))) return false;
  if (field.type === 'array' || field.type === 'set') {
    const items = field.items;
    return Array.isArray(value) && (field.type !== 'set' || new Set(value).size === value.length)
      && (!items || value.every(v => matchesShape(items, v, shared)));
  }
  if (field.type === 'object') {
    if (!isRecord(value)) return false;
    const { properties } = resolveObjectProperties(field, value);
    return Object.entries(value).every(([key, v]) => {
      const child = Object.hasOwn(properties, key) ? properties[key] : field.additionalProperties;
      return !!child && !child.sensitive && matchesShape(child, v, shared);
    });
  }
  if (field.type === 'number' && typeof value === 'number' && field.validation?.multipleOf) {
    const ratio = value / field.validation.multipleOf;
    if (Math.abs(ratio - Math.round(ratio)) > 1e-9) return false;
  }
  return typeof value === field.type && (value !== '' || (!field.sensitive && !field.validation?.minLength));
}

function display(layer: JsonLayer): ConfigObject {
  return Object.fromEntries(Object.entries(layer.values).map(([key, value]) =>
    [key, layer.fields[key]?.sensitive && value != null ? MASK : value]));
}

export function ConfigJsonEditor({ locale, current, layers, profile, disabled, onEdit, onInvalid, children, actions }: Props) {
  const m = getConfigMessages(locale);
  const [mode, setMode] = useState<'form' | 'current' | 'all'>('form');
  const [feedback, setFeedback] = useState('');
  const [buffer, setBuffer] = useState<{ text: string; valid: ConfigObject; error?: string }>();
  const all = mode === 'all' && !!layers;
  const visible = all ? layers : [current];
  const document = all ? Object.fromEntries(visible.map(l => [l.title, display(l)])) : display(current);
  const formatted = JSON.stringify(document, null, 2);
  useEffect(() => () => onInvalid(false), [onInvalid]);

  function select(next: typeof mode) {
    setBuffer(undefined);
    onInvalid(false);
    setMode(next);
    setFeedback('');
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(formatted);
      setFeedback(m.copiedJson);
    } catch {
      setFeedback(m.copyError);
    }
  }

  function edit(text: string) {
    if (disabled) return;
    setFeedback('');
    const valid = buffer?.valid ?? document;
    function reject(error: string) {
      onInvalid(true);
      setBuffer({ text, valid, error });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return reject(m.jsonSyntax);
    }
    if (!isRecord(parsed)) return reject(m.jsonShape);
    const changes: JsonChange[] = [];
    let error = all && Object.keys(parsed).length !== visible.length ? m.jsonShape : '';
    let masked = false;
    for (const layer of visible) {
      const record = all ? parsed[layer.title] : parsed;
      const before = all ? valid[layer.title] : valid;
      if (!isRecord(record) || !isRecord(before)) {
        error = m.jsonShape;
        continue;
      }
      for (const key of new Set([...Object.keys(record), ...Object.keys(before)])) {
        const field = Object.hasOwn(layer.fields, key) && layer.fields[key];
        const value = record[key];
        if (field && field.sensitive && value != null && value !== MASK) {
          record[key] = MASK;
          masked = true;
        }
        if (deepEqual(before[key], value)) continue;
        const shared = layer.id === 'all';
        if (!field || (shared && field.platformOnly) || (profile && field.sensitive)) {
          error = m.jsonUnknown;
          continue;
        }
        if (field.sensitive && value === MASK) {
          changes.push({ layer: layer.id, field: key, value: MASK });
          continue;
        }
        if (value != null) {
          const errors: Record<string, string> = {};
          validateSchemaValue(field, value, key, shared, m, errors);
          const reason = Object.values(errors)[0];
          if (reason || !matchesShape(field, value, shared) || (profile && value === MASK)) {
            error = [layer.title, field.title ?? key, reason ?? m.errFormat].join(' · ');
            continue;
          }
        }
        changes.push({ layer: layer.id, field: key, value });
      }
    }
    if (masked) text = JSON.stringify(parsed, null, 2);
    if (error) return reject(error);
    onInvalid(false);
    if (changes.length) onEdit(changes);
    setBuffer({ text, valid: parsed });
  }

  return <>
    <div className={styles.editorNav}>
      {!profile && <h2>{all ? m.allLayers : current.title}</h2>}
      <div className={styles.toolbar}>
        <div className="segmented">
          <button type="button" className="seg-btn" aria-pressed={mode === 'form'} disabled={disabled}
            onClick={() => select('form')}>{m.form}</button>
          <button type="button" className="seg-btn" aria-pressed={mode !== 'form'} disabled={disabled}
            onClick={() => select('current')}>JSON</button>
        </div>
        <button type="button" className="btn btn-quiet" disabled={!!buffer?.error} onClick={() => void copy()}>
          <Icon name="copy" size="xs" />{m.copyJson}
        </button>
        {actions}
      </div>
    </div>
    {feedback && <p role="status" className="field-hint">{feedback}</p>}
    {mode === 'form' ? children : <div className={styles.json}>
      {!profile && <div className="segmented">
        <button type="button" className="seg-btn" aria-pressed={!all} disabled={disabled}
          onClick={() => select('current')}>{m.currentLayer}</button>
        <button type="button" className="seg-btn" aria-pressed={all} disabled={disabled || !layers}
          onClick={() => select('all')}>{m.allLayers}</button>
      </div>}
      <textarea aria-label={m.editJson} autoComplete="off" spellCheck={false} disabled={disabled}
        aria-invalid={!!buffer?.error} value={buffer?.text ?? formatted} onChange={e => edit(e.target.value)} />
      <small className="field-hint">{profile ? m.profileHint : m.jsonHint}</small>
      {buffer?.error && <div role="alert" className={styles.fieldError}>{buffer.error}
        <button type="button" className={styles.textAction} onClick={() => select(mode)}>{m.jsonRecover}</button>
      </div>}
    </div>}
  </>;
}
