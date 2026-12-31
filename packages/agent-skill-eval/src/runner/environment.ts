import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import { createOrdinaryTempDir, effectiveEnvKeys, ensure, isPathInside, noLinks } from '../common.js';
import { redactCredentials, sensitiveField, sensitiveFlag } from '../secrets.js';

export const GIT_NO_AUTO_MAINTENANCE_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['gc.auto', '0'],
  ['gc.autoDetach', 'false'],
  ['maintenance.auto', 'false'],
  ['maintenance.autoDetach', 'false'],
];

const ISOLATED_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ['credential.helper', ''],
  ...GIT_NO_AUTO_MAINTENANCE_CONFIG,
];

export function isolatedEnv(
  host: NodeJS.ProcessEnv,
  home: string,
  aw: string,
  auth: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, key] of effectiveEnvKeys(host)) {
    if (
      /^(PATH|PATHEXT|SYSTEMROOT|COMSPEC|WINDIR|LANG|LC_\w+|TERM|TZ|HTTPS?_PROXY|NO_PROXY|ALL_PROXY|SSL_CERT_FILE|NODE_EXTRA_CA_CERTS)$/i.test(
        key,
      )
    ) {
      const value = host[key];
      if (value !== undefined) env[name] = value;
    }
  }
  const gitConfigEnv: Record<string, string> = {
    GIT_CONFIG_COUNT: String(ISOLATED_GIT_CONFIG.length),
  };
  for (const [index, [key, value]] of ISOLATED_GIT_CONFIG.entries()) {
    gitConfigEnv[`GIT_CONFIG_KEY_${index}`] = key;
    gitConfigEnv[`GIT_CONFIG_VALUE_${index}`] = value;
  }
  return Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    AW_HOME: aw,
    CODEX_HOME: path.join(auth, 'codex'),
    CLAUDE_CONFIG_DIR: path.join(auth, 'claude'),
    PI_CODING_AGENT_DIR: path.join(auth, 'pi'),
    COPILOT_HOME: path.join(home, '.copilot'),
    GROK_HOME: path.join(home, '.grok'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local/share'),
    XDG_STATE_HOME: path.join(home, '.local/state'),
    XDG_RUNTIME_DIR: path.join(home, 'run'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    APPDATA: path.join(home, 'AppData/Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData/Local'),
    TMPDIR: home,
    TMP: home,
    TEMP: home,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    ...gitConfigEnv,
  });
}

export async function sandbox(runDir: string, host = process.env) {
  const tmp = await fs.realpath(os.tmpdir());
  ensure(!isPathInside(runDir, tmp), 'temporary directory inside evidence');
  const root = await createOrdinaryTempDir(tmp, 'aw-trial-');
  const [home, aw, auth, cwd] = ['trialHome', 'trialAwHome', 'trialAuth', 'trialWork'].map((name) =>
    path.join(root, name),
  );
  const dispose = () => fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
  try {
    await noLinks(root);
    for (const dir of [home, aw, auth, cwd]) await fs.mkdir(dir, { mode: 0o700 });
    const env = isolatedEnv(host, home, aw, auth);
    return {
      root,
      home,
      aw,
      auth,
      cwd,
      env,
      dispose,
      isolation: { trialHomeDir: home, trialAwHomeDir: aw, ephemeralAuthDir: auth },
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}
export type Sandbox = Awaited<ReturnType<typeof sandbox>>;

export function environmentRedactor() {
  return redactor(
    Object.entries(process.env).flatMap(([key, value]) =>
      value && value.length >= 8 && /(?:_API_KEY|_TOKEN|_PASSWORD|_SECRET)$/i.test(key) ? [value] : [],
    ),
  );
}

export function redactor(secrets: string[] = []) {
  return (text: string): string => {
    for (const secret of secrets) if (secret) text = text.replaceAll(secret, '[REDACTED]');
    return redactCredentials(text);
  };
}

export function scrub<T>(value: T, redact: (s: string) => string): T {
  // A report may refer to its cells or evidence before the corresponding map is serialized.
  const aliases = new Map<string, string>();
  const json = JSON.stringify(value, function (key, v) {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const next = new Map<string, number>();
      return Object.fromEntries(
        Object.entries(v).map(([name, item]) => {
          const base = redact(name);
          let label = base;
          if (base !== name) {
            let suffix = next.get(base) ?? 1;
            do {
              label = suffix === 1 ? base : base + '#' + suffix;
              suffix++;
            } while (next.has(label) || Object.hasOwn(v, label));
            next.set(base, suffix);
            next.set(label, suffix);
            if (label !== base && (key === 'cells' || key === 'evidence')) aliases.set(name, label);
          }
          return [label, typeof item === 'string' && sensitiveField.test(name) ? '[REDACTED]' : item];
        }),
      );
    }
    if (
      typeof v === 'string' &&
      Array.isArray(this) &&
      sensitiveFlag.test(this[Number(key) - 1])
    )
      return '[REDACTED]';
    return v;
  });
  return JSON.parse(json, (key, item) => {
    if (typeof item !== 'string') return item;
    if (key === 'trialPath' || key === 'cellId' || key === 'id') return aliases.get(item) ?? redact(item);
    return redact(item);
  });
}
