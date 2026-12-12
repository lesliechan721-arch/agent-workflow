import path from 'node:path';
import fs from 'fs-extra';
import {
  COMMAND_RUNTIME_CONFIG_READER,
  canonicalizeIdentityValue,
  type InstalledCommandProducer,
  type PlatformTarget,
  type PluginConfigValue,
  type ProducerIdentity,
} from '@lesliechan721/aw-plugin-core/manifest';

import { commandInputDigest } from './managed-command-closure.js';
import { ManagedCommandError } from './managed-command-errors.js';
import { resolveCliPackageRoot } from './paths.js';

export { COMMAND_RUNTIME_CONFIG_READER } from '@lesliechan721/aw-plugin-core/manifest';
export const COMMAND_RUNTIME_CONFIG_DIRECTORY = '.aw/runtime-config';
const SNAPSHOT_KIND = 'aw-command-runtime-config';

type RuntimeConfigTarget =
  | { scope: 'platform'; platform: PlatformTarget }
  | { scope: 'common'; platform: null };

export type CommandRuntimeConfigContext = RuntimeConfigTarget & {
  schemaVersion: 1;
  packageId: string;
  revision: string;
};

export type CommandRuntimeConfigSnapshot = RuntimeConfigTarget & {
  schemaVersion: 1;
  kind: typeof SNAPSHOT_KIND;
  producer: ProducerIdentity;
  pluginVersion: string;
  sourceContentDigest: string;
  allowedKeys: string[];
  effectiveValues: Record<string, PluginConfigValue>;
};

export function commandRuntimeConfigSnapshotPath(platform: PlatformTarget | null): string {
  return `${COMMAND_RUNTIME_CONFIG_DIRECTORY}/${platform ?? 'common'}.json`;
}

export async function readCommandRuntimeConfigReaderSource(): Promise<Buffer> {
  const asset = path.join('authoring', 'assets', 'command-runtime-config.mjs');
  const root = resolveCliPackageRoot();
  const source = path.join(root, asset);
  return fs.readFile(await fs.pathExists(source) ? source : path.join(root, 'dist', asset));
}

function snapshotInvalid(): never {
  throw new ManagedCommandError('commandRuntimeConfigInvalid', 'The installed command runtime config is invalid. Run aw command package sync or aw plugin sync.');
}

function snapshotMissing(): never {
  throw new ManagedCommandError('commandRuntimeConfigMissing', 'The installed command runtime config is missing. Run aw command package sync or aw plugin sync.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isConfigValue(value: unknown): boolean {
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' && Number.isFinite(value)) return true;
  if (Array.isArray(value)) return value.every(isConfigValue);
  return isRecord(value) && Object.entries(value).every(([key, entry]) =>
    !['__proto__', 'constructor', 'prototype'].includes(key) && isConfigValue(entry));
}

async function readRegularConfigFile(root: string, relative: string): Promise<Buffer> {
  let current = root;
  const segments = relative.split('/');
  try {
    for (const [index, segment] of segments.entries()) {
      current = path.join(current, segment);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || !(index === segments.length - 1 ? stat.isFile() : stat.isDirectory())) snapshotInvalid();
    }
    return await fs.readFile(current);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') snapshotMissing();
    snapshotInvalid();
  }
}

export async function readManagedCommandRuntimeConfigSnapshot(
  resourceRoot: string, record: InstalledCommandProducer, platform: PlatformTarget | null,
): Promise<CommandRuntimeConfigSnapshot> {
  const keys = record.runtimeConfigKeys;
  const scope = platform === null ? 'common' : 'platform';
  if (!keys || record.runtimeConfigScope !== scope || (platform !== null && !record.runtimeConfigPlatforms.includes(platform))) snapshotMissing();
  const bytes = await readRegularConfigFile(resourceRoot, commandRuntimeConfigSnapshotPath(platform));
  let value: unknown;
  try { value = JSON.parse(bytes.toString('utf8')); }
  catch { snapshotInvalid(); }
  if (!isRecord(value)
    || Object.keys(value).length !== 9
    || value.schemaVersion !== 1
    || value.kind !== SNAPSHOT_KIND
    || value.pluginVersion !== record.pluginVersion
    || value.sourceContentDigest !== record.sourceContentDigest
    || value.scope !== scope
    || value.platform !== platform
    || canonicalizeIdentityValue(value.producer) !== canonicalizeIdentityValue(record.producer)
    || !Array.isArray(value.allowedKeys)
    || canonicalizeIdentityValue(value.allowedKeys) !== canonicalizeIdentityValue(keys)
    || !isRecord(value.effectiveValues)
    || Object.entries(value.effectiveValues).some(([key, entry]) => !keys.includes(key) || !isConfigValue(entry))
    || (scope === 'common' && commandInputDigest(value.effectiveValues) !== record.runtimeConfigCommonDigest)) {
    snapshotInvalid();
  }
  return value as unknown as CommandRuntimeConfigSnapshot;
}

export async function validateManagedCommandRuntimeConfigFiles(
  resourceRoot: string, record: InstalledCommandProducer, platform?: PlatformTarget | null,
): Promise<void> {
  if (!record.runtimeConfigKeys) return;
  const platforms = platform === undefined
    ? record.runtimeConfigScope === 'common' ? [null] : record.runtimeConfigPlatforms
    : [platform];
  for (const platform of platforms) {
    await readManagedCommandRuntimeConfigSnapshot(resourceRoot, record, platform);
  }
  await readRegularConfigFile(resourceRoot, COMMAND_RUNTIME_CONFIG_READER);
}
