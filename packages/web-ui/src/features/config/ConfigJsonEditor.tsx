import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useAnchoredPopup } from '../../components/CustomSelect.tsx';
import { getMessages } from '../../i18n/messages.ts';
import { Icon } from '../../components/Icons.tsx';
import type { UiLocale } from '../../types.ts';
import { deepEqual, isRecord, resolveObjectProperties, validateSchemaValue } from './configEngine.ts';
import { getConfigMessages } from './configMessages.ts';
import type { ConfigLayerSelection, ConfigObject, ConfigSchemaField } from './configTypes.ts';
import { MASK, redact } from './structuredDiff.ts';
import styles from './ConfigWorkspace.module.css';

export interface JsonLayer {
  id: ConfigLayerSelection;
  title: string;
  fields: Record<string, ConfigSchemaField>;
  values: ConfigObject;
  removableKeys?: readonly string[];
}
export interface JsonChange {
  layer: ConfigLayerSelection;
  field: string;
  value: unknown;
}

interface Props {
  locale: UiLocale;
  current: JsonLayer;
  layers: JsonLayer[];
  complete: boolean;
  onOpenJson?: () => void;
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
    [key, Object.hasOwn(layer.fields, key) ? redact(value, layer.fields[key]) : MASK]));
}

function displayAll(layers: JsonLayer[]) {
  return Object.fromEntries(layers.map(layer => [layer.title, display(layer)]));
}

function JsonCopyActions({ locale, current, layers, complete, disabled }: Pick<Props,
  'locale' | 'current' | 'layers' | 'complete' | 'disabled'>) {
  const m = getConfigMessages(locale);
  const { trigger, panel, host, id, open, close } = useAnchoredPopup(220);
  const [feedback, setFeedback] = useState('');
  const attempt = useRef(0);
  const timer = useRef<number>(undefined);
  const last = useRef(false);

  useEffect(() => () => {
    attempt.current++;
    window.clearTimeout(timer.current);
  }, []);
  useLayoutEffect(() => {
    const items = panel.current?.querySelectorAll<HTMLButtonElement>('button:enabled');
    if (host && items) items[last.current ? items.length - 1 : 0]?.focus();
  }, [host, panel]);

  async function copy(value: ConfigObject) {
    const request = ++attempt.current;
    window.clearTimeout(timer.current);
    let message: string;
    try {
      await navigator.clipboard.writeText(JSON.stringify(value, null, 2));
      message = getMessages(locale).copied;
    } catch {
      message = m.copyError;
    }
    if (request !== attempt.current) return;
    setFeedback(message);
    timer.current = window.setTimeout(() => setFeedback(''), 2000);
  }

  return <>
    <button type="button" className="btn btn-quiet" disabled={disabled} onClick={() => void copy(display(current))}>
      <Icon name="copy" size="xs" />{m.copyCurrent}
    </button>
    <button type="button" className="btn btn-quiet" ref={trigger} disabled={disabled}
      aria-haspopup="menu" aria-expanded={!!host} aria-controls={host ? id : undefined}
      onClick={() => { last.current = false; if (host) close(); else open(); }}
      onKeyDown={event => {
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
        event.preventDefault();
        last.current = event.key === 'ArrowUp';
        open();
      }}>
      {m.copyByLayer}<Icon name="chevronDown" size="xs" />
    </button>
    {feedback && <span role="status" className="field-hint">{feedback}</span>}
    {host && createPortal(
      <div className={styles.copyMenu} popover="manual" ref={panel} id={id} role="menu" aria-label={m.copyByLayer}
        onKeyDown={event => {
          if (event.key === 'Tab') return close(false);
          if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled'));
          const index = items.findIndex(item => item === event.target);
          const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
            : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
          items[next]?.focus();
        }}>
        {layers.map(layer => <button role="menuitem" type="button" key={layer.id} tabIndex={-1}
          onClick={() => { close(); void copy(display(layer)); }}>{layer.title}</button>)}
        <button role="menuitem" type="button" tabIndex={-1} disabled={!complete}
          onClick={() => { close(); void copy(displayAll(layers)); }}>{m.allLayers}</button>
        {!complete && <small>{m.copyIncomplete}</small>}
      </div>, host)}
  </>;
}

export function ConfigJsonEditor({ locale, current, layers, complete, profile, onOpenJson, disabled, onEdit, onInvalid, children, actions }: Props) {
  const m = getConfigMessages(locale);
  const [mode, setMode] = useState<'form' | 'current' | 'all'>('form');
  const [buffer, setBuffer] = useState<{ text: string; valid: ConfigObject; error?: string }>();
  const all = mode === 'all' && complete;
  const visible = all ? layers : [current];
  const document = mode === 'form' ? {} : all ? displayAll(layers) : display(current);
  useEffect(() => () => onInvalid(false), [onInvalid]);

  function select(next: typeof mode) {
    setBuffer(undefined);
    onInvalid(false);
    if (next === 'current') onOpenJson?.();
    setMode(next);
  }

  function edit(text: string) {
    if (disabled) return;
    const valid = buffer?.valid ?? document;
    function reject(error: string) {
      onInvalid(true);
      // Malformed pastes have no parsed record. Hide even an unterminated secret string.
      const safe = text.replace(/("(?:[^"\\]|\\.)*")(\s*:\s*)"(?:[^"\\]|\\.)*"?/g, (pair, name, separator) => {
        let key: string;
        try { key = JSON.parse(name); } catch { return pair; }
        return visible.some(layer => Object.hasOwn(layer.fields, key) && layer.fields[key]?.sensitive)
          ? name + separator + JSON.stringify(MASK) : pair;
      });
      setBuffer({ text: safe, valid, error });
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
          const removable = layer.removableKeys?.includes(key) ?? false;
          if ((removable || (profile && Object.hasOwn(before, key))) && value == null) {
            changes.push({ layer: layer.id, field: key, value: null });
            continue;
          }
          if (removable && !profile && value === MASK) {
            changes.push({ layer: layer.id, field: key, value: MASK });
            continue;
          }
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
        {mode !== 'form' && <JsonCopyActions locale={locale} current={current} layers={layers}
          complete={complete} disabled={!!buffer?.error} />}
        {actions}
      </div>
    </div>
    {mode === 'form' ? children : <div className={styles.json}>
      {!profile && <div className="segmented">
        <button type="button" className="seg-btn" aria-pressed={!all} disabled={disabled}
          onClick={() => select('current')}>{m.currentLayer}</button>
        <button type="button" className="seg-btn" aria-pressed={all} disabled={disabled || !complete}
          onClick={() => select('all')}>{m.allLayers}</button>
      </div>}
      <textarea aria-label={m.editJson} autoComplete="off" spellCheck={false} disabled={disabled}
        aria-invalid={!!buffer?.error} value={buffer?.text ?? JSON.stringify(document, null, 2)} onChange={e => edit(e.target.value)} />
      <small className="field-hint">{profile ? m.profileHint : m.jsonHint}</small>
      {buffer?.error && <div role="alert" className={styles.fieldError}>{buffer.error}
        <button type="button" className={styles.textAction} onClick={() => select(mode)}>{m.jsonRecover}</button>
      </div>}
    </div>}
  </>;
}
