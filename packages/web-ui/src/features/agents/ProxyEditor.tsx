import { useState, type FormEvent } from 'react';
import { ApiClientError } from '../../api/apiClient.ts';
import { Icon } from '../../components/Icons.tsx';
import { getMessages } from '../../i18n/messages.ts';
import type { NetworkProxyRequest, NetworkProxyView, RedactedProxyEndpointView, UiLocale } from '../../types.ts';
import styles from './AgentsView.module.css';

type Agent = NonNullable<NetworkProxyRequest['agent']>;
type Endpoint = Extract<NetworkProxyRequest, { mode: 'custom' }>['proxy'];
const advanced = {
  httpProxy: 'HTTP_PROXY', httpsProxy: 'HTTPS_PROXY', allProxy: 'ALL_PROXY', noProxy: 'NO_PROXY',
} as const;
const fields = ['url', 'httpProxy', 'httpsProxy', 'allProxy', 'noProxy'] as const;
const masked = (value?: string) => value?.includes('://***@');

function validUrl(value: string): boolean {
  if (!/^(?:https?|socks4a?|socks5h?):\/\/[^\s/?#\\]+\/?$/iu.test(value)
    || /%(?:0[0-9a-f]|1[0-9a-f]|7f)|%(?![a-f\d]{2})|:\/?$/iu.test(value)) return false;
  try {
    const url = new URL(value);
    return Boolean(url.hostname) && url.port !== '0';
  } catch {
    return false;
  }
}

// PUT replaces a whole policy. A masked address is display-only, never a draft value.
function readEndpoint(form: HTMLFormElement, saved?: RedactedProxyEndpointView) {
  const values = new FormData(form);
  const proxy: Endpoint = {};
  let unchanged = true;
  let needsCredentials = false;
  for (const field of fields) {
    const value = String(values.get(field) ?? '');
    const previous = saved?.[field];
    if (masked(previous) && !value) {
      needsCredentials = true;
      continue;
    }
    if (masked(value)) return 'proxyReenter';
    if (value !== (previous ?? '')) unchanged = false;
    if (!value) continue;
    const invalid = /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);
    if (field === 'noProxy') {
      if (invalid || !value.trim() || /@|:\/\//u.test(value)) return 'proxyInvalidBypass';
    } else if (invalid || !validUrl(value)) return 'proxyInvalid';
    proxy[field] = value;
  }
  if (saved && unchanged) return 'unchanged';
  if (needsCredentials) return 'proxyReenter';
  if (!proxy.url && !proxy.httpProxy && !proxy.httpsProxy && !proxy.allProxy) return 'proxyInvalid';
  return proxy;
}

function inheritedSummary(global: NetworkProxyView['global'], locale: UiLocale) {
  const m = getMessages(locale);
  if (global.mode === 'inherit') return m.proxyInheritedTerminal;
  const { proxy } = global;
  const endpoints = fields.flatMap(field => {
    const value = proxy[field];
    return value ? [field === 'url' ? value : advanced[field] + '=' + value] : [];
  });
  return m.proxyInherit + ' · ' + endpoints.join(' · ');
}

export function ProxyEditor({ agent, view, locale, busy, onSave }: {
  agent?: Agent;
  view: NetworkProxyView;
  locale: UiLocale;
  busy: boolean;
  onSave: (body: NetworkProxyRequest) => Promise<void>;
}) {
  const m = getMessages(locale);
  const policy = agent ? view.agents[agent] ?? { mode: 'inherit-global' as const } : view.global;
  const saved = policy.mode === 'custom' ? policy.proxy : undefined;
  const [expanded, setExpanded] = useState(false);
  const [choice, setChoice] = useState<typeof policy.mode>();
  const mode = choice ?? policy.mode;
  const [message, setMessage] = useState<string>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);
  const modes = agent
    ? [['inherit-global', m.proxyInherit], ['direct', m.proxyDirect], ['custom', m.proxyCustom]] as const
    : [['inherit', m.proxyTerminal], ['custom', m.proxyGlobalCustom]] as const;

  function field(key: keyof Endpoint) {
    const previous = saved?.[key];
    const placeholder = key === 'url' ? (agent ? 'socks5://127.0.0.1:10808' : 'http://127.0.0.1:7890')
      : key === 'noProxy' ? 'localhost,127.0.0.1' : m.proxyDefault;
    return <label className="field" key={key}>
      <span className="field-label">{key === 'url' ? m.proxyAddress : advanced[key]}</span>
      <input className="input" name={key} disabled={busy} autoComplete="off" spellCheck={false}
        defaultValue={masked(previous) ? '' : previous}
        placeholder={masked(previous) ? previous : placeholder}
        onChange={event => {
          const input = event.currentTarget;
          input.type = input.value.includes('@') ? 'password' : 'text';
          setError(undefined);
          setMessage(undefined);
        }} />
    </label>;
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setMessage(undefined);
    setError(undefined);
    let request: NetworkProxyRequest;
    if (mode === 'custom') {
      const proxy = readEndpoint(event.currentTarget, saved);
      if (proxy === 'unchanged') {
        setMessage(m.proxySaved);
        return;
      }
      if (typeof proxy === 'string') {
        const details = event.currentTarget.querySelector('details');
        if (details) details.open = true;
        setError(m[proxy]);
        return;
      }
      request = { mode, ...(agent && { agent }), proxy };
    } else if (agent && (mode === 'direct' || mode === 'inherit-global')) {
      request = { mode, agent };
    } else {
      request = { mode: 'inherit' };
    }
    try {
      await onSave(request);
      setChoice(undefined);
      setRevision(n => n + 1);
      setMessage(m.proxySaved);
    } catch (err) {
      setError(err instanceof ApiClientError && err.code === 'writeInProgress' ? m.errWriteInProgress : m.proxyFailed);
    }
  }

  const label = agent ? m.proxyAgent : m.proxyGlobal;
  const savedMode = modes.find(([value]) => value === policy.mode)?.[1];
  return <section aria-label={label} className={agent ? styles.override : styles.proxy}>
    {agent && <div className={styles.between}>
      <small>{m.proxySummary.replace('{mode}', savedMode ?? m.proxyInherit)}</small>
      <button type="button" className={styles.adjust} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {expanded ? m.proxyCollapse : m.proxyAdjust}<Icon name="chevronDown" size="xs" />
      </button>
    </div>}
    <form hidden={!!agent && !expanded} onSubmit={submit} autoComplete="off">
      <div className={styles.between}>
        {!agent && <h2 className={styles.row}><Icon name="globe" />{label}</h2>}
        <div className="segmented" role="group" aria-label={label}>
          {modes.map(([value, title]) => <button key={value} type="button" className="seg-btn"
            disabled={busy} aria-pressed={mode === value} onClick={() => {
              setChoice(value);
              setError(undefined);
              setMessage(undefined);
            }}>{title}</button>)}
        </div>
      </div>
      <div key={revision}>
        <div className={styles.fieldsProxy}>
          {mode === 'custom' ? field('url') : <small>
            {mode === 'direct' ? m.proxyDirectHint : agent ? inheritedSummary(view.global, locale) : m.proxyTerminalHint}
          </small>}
          {(!agent || mode === 'custom' || mode !== policy.mode) && (
            <button type="submit" className={agent ? 'btn btn-soft' : 'btn btn-primary'}
              disabled={busy || (mode !== 'custom' && mode === policy.mode)}>
              {agent ? m.proxyAgentSave : m.proxySave}
            </button>
          )}
        </div>
        {mode === 'custom' && <details className={styles.advanced}>
          <summary>{m.proxyAdvanced}<Icon name="chevronDown" size="xs" /></summary>
          <div className={styles.advancedFields}>{fields.map(key => key !== 'url' && field(key))}</div>
        </details>}
      </div>
      {saved?.hasCredentials && <p className={styles.hint}>
        {mode === 'custom' ? m.proxyCredentials : m.proxyReplace}
      </p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
      {message && <p className={styles.success} role="status">{message}</p>}
    </form>
  </section>;
}
