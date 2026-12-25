import { providerEnv } from './provider-env.js';
import { parseToml, type Table } from './toml.js';

const strings = [
  'name', 'base_url', 'model_catalog_url', 'wire_api', 'env_key', 'env_key_instructions',
  'bearer_token_env_var', 'experimental_bearer_token',
];
const booleans = ['requires_openai_auth', 'supports_websockets'];
const counts = ['request_max_retries', 'stream_max_retries', 'stream_idle_timeout_ms'];

function invalid(): never {
  throw new Error('Invalid Codex config.toml.');
}

function quote(value: string) {
  return JSON.stringify(value).replaceAll('\x7f', '\\u007f');
}

function stringField(table: Table, key: string): string | undefined {
  const value = table.get(key);
  if (value === undefined || typeof value === 'string') return value;
  return invalid();
}

// Rebuild from typed leaves only. In particular, no nested host table can be
// smuggled through a connection field or an inline header value.
export function codexProvider(data: Uint8Array, host: NodeJS.ProcessEnv) {
  const lines: string[] = [];
  const secrets: string[] = [];
  const env = new Map<string, string>();
  let credential = false;
  let id: string | undefined;
  let baseUrl: string | undefined;
  function forward(key: string) {
    const value = providerEnv(host, key);
    if (value) {
      env.set(key, value);
      credential = true;
    }
  }
  try {
    const root = parseToml(new TextDecoder('utf-8', { fatal: true }).decode(data));
    id = stringField(root, 'model_provider');
    baseUrl = stringField(root, 'openai_base_url');
    if (id !== undefined && !id.trim()) invalid();
    for (const key of ['model_provider', 'forced_login_method', 'openai_base_url']) {
      const value = stringField(root, key);
      if (value !== undefined) lines.push(key + ' = ' + quote(value));
    }
    const providers = root.get('model_providers');
    if (id && providers !== undefined && !(providers instanceof Map)) invalid();
    const provider: unknown = id && providers instanceof Map ? providers.get(id) : undefined;
    if (id && provider !== undefined) {
      if (!(provider instanceof Map)) invalid();
      lines.push('', '[model_providers.' + quote(id) + ']');
      for (const key of strings) {
        const value = stringField(provider, key);
        if (value === undefined) continue;
        lines.push(key + ' = ' + quote(value));
        if (key === 'base_url') baseUrl = value;
        if (key === 'env_key' || key === 'bearer_token_env_var') forward(value);
        if (key === 'experimental_bearer_token' && value) {
          secrets.push(value);
          credential ||= !!value.trim();
        }
      }
      for (const key of [...booleans, ...counts]) {
        const value: unknown = provider.get(key);
        if (value === undefined) continue;
        if (booleans.includes(key) ? typeof value !== 'boolean' : typeof value !== 'bigint' || value < 0n) invalid();
        lines.push(key + ' = ' + String(value));
      }
      for (const key of ['http_headers', 'env_http_headers', 'query_params']) {
        const table: unknown = provider.get(key);
        if (table === undefined) continue;
        if (!(table instanceof Map)) invalid();
        const entries: string[] = [];
        for (const [name, value] of table) {
          if (typeof value !== 'string') invalid();
          entries.push(quote(name) + ' = ' + quote(value));
          if (key === 'env_http_headers') forward(value);
          else if (value) {
            secrets.push(value);
            if (key === 'http_headers' && value.trim()) credential = true;
          }
        }
        lines.push(key + ' = { ' + entries.join(', ') + ' }');
      }
    }
  } catch {
    // Parsing and decoding errors must never expose input, keys or credentials.
    invalid();
  }
  // Diagnostics can echo either the decoded value or the TOML string body.
  const literals = new Set(secrets);
  for (const value of secrets) literals.add(quote(value).slice(1, -1));
  return { id, baseUrl, config: lines.length ? lines.join('\n') + '\n' : '', env, secrets: [...literals, ...env.values()], credential };
}
