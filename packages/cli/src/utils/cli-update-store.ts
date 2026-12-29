import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import type { CliUpdateChannel, CliUpdateCheckData } from '../ui/ui-contract.js';
import { isActiveAwHomeMutationToken, withAwHomeMutationLock, type AwHomeMutationToken } from './aw-home-mutation-lock.js';
import { parseTags } from './cli-update-registry.js';
import { assertSafeFileMutationPath, atomicReplaceSafeFile } from './safe-fs.js';
import { resolveAwHome } from './state-paths.js';
import { parseUniqueJson } from './strict-json.js';

function location(env: NodeJS.ProcessEnv, kind: 'config' | 'cache') {
  const allowedRoot = resolveAwHome(env);
  return { allowedRoot, filePath: path.join(allowedRoot, 'cli-update-' + kind + '.json'), label: 'CLI update ' + kind };
}

async function read(target: ReturnType<typeof location>): Promise<unknown> {
  await assertSafeFileMutationPath(target);
  try {
    if ((await stat(target.filePath)).size > 65536) throw new Error('Oversized CLI update file.');
    return parseUniqueJson(new TextDecoder('utf8', { fatal: true }).decode(await readFile(target.filePath)));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

type Config = CliUpdateCheckData['preferences'] & { schemaVersion: 1 };

export async function readUpdateConfig(env: NodeJS.ProcessEnv): Promise<Config> {
  const value = await read(location(env, 'config'));
  if (value === undefined) return { schemaVersion: 1, autoUpdate: false };
  if (!value || typeof value !== 'object' || !('schemaVersion' in value) || value.schemaVersion !== 1
    || !('autoUpdate' in value) || typeof value.autoUpdate !== 'boolean' || Object.keys(value).length !== 2) {
    throw new Error('Check cli-update-config.json or use a compatible AW version.');
  }
  return { schemaVersion: 1, autoUpdate: value.autoUpdate };
}

export async function writeUpdateConfig(env: NodeJS.ProcessEnv, token: AwHomeMutationToken, autoUpdate: boolean): Promise<Config> {
  if (!isActiveAwHomeMutationToken(token)) throw new Error('CLI preferences require an active AW_HOME write lock.');
  return withAwHomeMutationLock({ env, token, action: async () => {
    const current = await readUpdateConfig(env);
    const updated = { ...current, autoUpdate };
    await atomicReplaceSafeFile({ ...location(env, 'config'), content: JSON.stringify(updated) + '\n', mode: 0o600 });
    return updated;
  } });
}

const ttlMs = 12 * 60 * 60 * 1000;

export async function readUpdateCache(env: NodeJS.ProcessEnv, currentVersion: string, channel: CliUpdateChannel, now = Date.now) {
  try {
    const value = await read(location(env, 'cache'));
    if (!value || typeof value !== 'object' || !('schemaVersion' in value) || value.schemaVersion !== 1
      || !('currentVersion' in value) || value.currentVersion !== currentVersion
      || !('channel' in value) || value.channel !== channel || !('tags' in value)
      || !('checkedAt' in value) || typeof value.checkedAt !== 'string') return null;
    const timestamp = Date.parse(value.checkedAt);
    const age = now() - timestamp;
    const tags = parseTags(value.tags);
    return tags && age >= 0 && age < ttlMs && new Date(timestamp).toISOString() === value.checkedAt
      ? { tags, checkedAt: value.checkedAt } : null;
  } catch { return null; }
}

export async function writeUpdateCache(env: NodeJS.ProcessEnv, currentVersion: string, channel: CliUpdateChannel,
  available: CliUpdateCheckData['availableTags'], now = Date.now): Promise<string> {
  const checkedAt = new Date(now()).toISOString();
  const tags = parseTags(available);
  if (tags) {
    try {
      const content = JSON.stringify({ schemaVersion: 1, currentVersion, channel, checkedAt, tags }) + '\n';
      await atomicReplaceSafeFile({ ...location(env, 'cache'), content, mode: 0o600 });
    } catch { /* This observation is disposable. */ }
  }
  return checkedAt;
}
