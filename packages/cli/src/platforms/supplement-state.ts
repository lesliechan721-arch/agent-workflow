import { createHash } from 'node:crypto';
import path from 'node:path';
import fs from 'fs-extra';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';

import { artifactValueDigest } from '../utils/artifact-plan.js';
import { inspectOwnedComponents, parseOwnedTextHeader, readSkillOwnerMarker } from '../utils/ownership.js';
import { assertSafeFileMutationPath, atomicReplaceSafeFile } from '../utils/safe-fs.js';
import { resolveAbsoluteAwHome } from '../utils/state-paths.js';
import type { DeploymentBinding, DeploymentObservation, ReadContext } from './contracts.js';
import { getDeploymentLayout, getDeploymentResourceKey } from './layout.js';
import { ownedSupplementFile } from './supplement-layout.js';

interface PlatformSupplementOutput {
  id: string;
  fileName: string;
  contentDigest: string;
}

const SHA256 = /^sha256:[a-f0-9]{64}$/u;

function statePath(binding: DeploymentBinding, env?: NodeJS.ProcessEnv) {
  if (!['codex-marketplace', 'grok-cli', 'grok-directory'].includes(binding.route)
    || !SHA256.test(binding.id)) throw new Error('platformSupplementStateIdentityInvalid');
  const root = resolveAbsoluteAwHome(env);
  return { root, filePath: path.join(root, 'platforms', binding.platform, 'supplements', `${binding.id.slice(7)}.json`) };
}

function readOutputs(value: unknown, prefix: string, extension: string): PlatformSupplementOutput[] | null {
  if (!Array.isArray(value)) return null;
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const output of value) {
    if (!output || typeof output !== 'object' || typeof output.id !== 'string' || !output.id || ids.has(output.id)
      || typeof output.fileName !== 'string' || !output.fileName.startsWith(prefix)
      || !/^[A-Za-z0-9._-]+$/u.test(output.fileName) || !output.fileName.endsWith(extension) || names.has(output.fileName.toLowerCase())
      || typeof output.contentDigest !== 'string' || !SHA256.test(output.contentDigest)) return null;
    ids.add(output.id);
    names.add(output.fileName.toLowerCase());
  }
  return value;
}

/** Expected output evidence is rebuildable and never used to authorize cleanup. */
export async function writePlatformSupplementState(ctx: ReadContext, binding: DeploymentBinding,
  inputDigest: string, outputs: PlatformSupplementOutput[]): Promise<void> {
  const { root, filePath } = statePath(binding, ctx.env);
  const record = { schemaVersion: 2, bindingId: binding.id, inputDigest, outputs };
  const content = `${JSON.stringify({ ...record, outputDigest: artifactValueDigest(record) }, null, 2)}\n`;
  const location = { filePath, allowedRoot: root, label: 'Platform supplement state' };
  await assertSafeFileMutationPath(location);
  const size = await fs.lstat(filePath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
    return undefined;
  });
  if (size?.isFile() && size.size === Buffer.byteLength(content) && await fs.readFile(filePath, 'utf8') === content) return;
  await atomicReplaceSafeFile({ ...location, content });
}

export async function inspectPlatformSupplementState(ctx: ReadContext, binding: DeploymentBinding,
  inputDigest?: string, verifiedOutputIds?: readonly string[]): Promise<{
    inputMatches: boolean; inputDigest: string; outputDigest: string; components: DeploymentObservation['components']; fileNames: string[];
  } | null> {
  try {
    const { root, filePath } = statePath(binding, ctx.env);
    await assertSafeFileMutationPath({ filePath, allowedRoot: root, label: 'Platform supplement state' });
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || stat.size > 1024 * 1024) return null;
    const { outputDigest, ...record } = await fs.readJson(filePath);
    if (record.bindingId !== binding.id || typeof record.inputDigest !== 'string' || !SHA256.test(record.inputDigest)) return null;
    const computedDigest = artifactValueDigest(record);
    if (record.schemaVersion === 2) {
      if (outputDigest !== computedDigest) return null;
    } else if (record.schemaVersion !== 1 || outputDigest !== undefined) return null;
    const outputs = readOutputs(record.outputs, `${getDeploymentResourceKey(binding.plugin)}-`, binding.platform === 'grok' ? '.md' : '.toml');
    if (!outputs) return null;
    // A legacy record needs the independently verified IDs from the same binding's complete empty-package receipt.
    if (record.schemaVersion === 1 && (!verifiedOutputIds || outputs.length !== verifiedOutputIds.length
      || outputs.some(({ id }) => !verifiedOutputIds.includes(id)))) return null;
    const { renderUnits, supplementRoot } = await getDeploymentLayout(ctx, binding);
    const unit = renderUnits.find((candidate) => candidate.output === 'supplement');
    if (!unit || !supplementRoot) return null;
    const components = outputs.map(({ fileName }) => ownedSupplementFile(binding, unit.physicalKey, path.join(supplementRoot, fileName)));
    const live = await inspectOwnedComponents({ components });
    const observed = await Promise.all(live.components.map(async ({ component, state }, index): Promise<DeploymentObservation['components'][number]> => {
      ctx.signal?.throwIfAborted();
      const output = outputs[index]!;
      const { id } = output;
      if (state === 'absent') return { id, presence: 'absent', reasonCodes: ['componentOutputMissing'] };
      if (state === 'foreign') return { id, presence: 'unknown', reasonCodes: ['supplementOwnershipConflict'],
        conflictPath: components[index]!.path };
      if (state !== 'present' || component.kind !== 'owned-text-file') return { id, presence: 'unknown', reasonCodes: ['componentOutputUnconfirmed'] };
      const parsed = parseOwnedTextHeader(await fs.readFile(component.path, 'utf8'), component.identity);
      if (!parsed) return { id, presence: 'unknown', reasonCodes: ['componentOutputUnconfirmed'] };
      const digest = `sha256:${createHash('sha256').update(parsed.content).digest('hex')}`;
      return { id, presence: 'present', reasonCodes: digest === output.contentDigest ? [] : ['componentContentDrift'] };
    }));
    return {
      inputMatches: record.inputDigest === inputDigest,
      inputDigest: record.inputDigest,
      outputDigest: computedDigest,
      components: observed,
      fileNames: outputs.map(({ fileName }) => fileName),
    };
  } catch {
    ctx.signal?.throwIfAborted();
    return null;
  }
}

/** Fail-closed scan ensuring no stale AW-owned supplement files remain outside expectedFileNames. */
export async function verifySupplementDirectoryClean(
  binding: DeploymentBinding,
  supplementRoot: string,
  physicalKey: string,
  expectedFileNames: readonly string[],
): Promise<boolean> {
  try {
    const allowed = new Set(expectedFileNames);
    let entries;
    try {
      entries = await readDirectoryEntries(supplementRoot);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' && allowed.size === 0) return true;
      return false;
    }
    for (const entry of entries) {
      if (allowed.has(entry.name)) continue;
      if (entry.isSymbolicLink()) continue;
      const location = path.join(supplementRoot, entry.name);
      let identity;
      if (entry.isDirectory()) {
        identity = (await readSkillOwnerMarker({ skillRoot: location, allowedRoot: supplementRoot })) ?? undefined;
      } else if (entry.isFile()) {
        identity = parseOwnedTextHeader(await fs.readFile(location, 'utf8'))?.identity;
      }
      if (identity
        && identity.sourceId === binding.plugin.sourceId
        && identity.pluginId === binding.plugin.pluginId
        && identity.sourceIdentity === binding.plugin.sourceIdentity
        && identity.physicalKey === physicalKey
        && identity.platform === binding.platform
        && identity.scope === binding.scope.kind) {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}
