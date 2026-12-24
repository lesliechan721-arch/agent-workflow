import * as fs from 'node:fs/promises';
import path from 'node:path';
import { assertSafeFileMutationPath, atomicReplaceSafeFile } from '../utils/safe-fs.js';

export type PiProjectTrustState = 'trusted' | 'required' | 'denied' | 'unknown';
export interface PiProjectTrustWrite {
  readonly trustFilePath: string;
  readonly previousRawText: string | null;
  readonly currentRawText: string;
}
export interface PiProjectTrustObservation {
  readonly state: PiProjectTrustState;
  readonly trustFilePath: string;
  readonly canonicalProjectRoot: string;
  readonly savedDecision: boolean | null;
  readonly defaultProjectTrust: 'ask' | 'always' | 'never' | 'unknown';
  readonly rawTrustFileText: string | null;
}

interface PiTrustLocation {
  agentRoot: string;
  projectRoot: string;
  platform?: NodeJS.Platform;
}
type TrustStore = Record<string, boolean | null>;
const maxTrustBytes = 1024 * 1024;
const defaultStates: Record<PiProjectTrustObservation['defaultProjectTrust'], PiProjectTrustState> = {
  ask: 'required', always: 'trusted', never: 'denied', unknown: 'unknown',
};

function isTrustStore(value: unknown): value is TrustStore {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((entry) => entry === null || typeof entry === 'boolean');
}

export function parsePiTrustStore(rawText: string): TrustStore {
  const value: unknown = JSON.parse(rawText.replace(/^\uFEFF/u, ''));
  if (!isTrustStore(value)) throw new Error('piTrustStoreInvalid');
  return value;
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

export async function canonicalizePiTrustPath(targetPath: string, options: {
  platform?: NodeJS.Platform;
  realpath?: (file: string) => Promise<string>;
} = {}): Promise<string> {
  const api = (options.platform ?? process.platform) === 'win32' ? path.win32 : path.posix;
  const realpath = options.realpath ?? fs.realpath;
  let current = api.resolve(targetPath);
  const suffix: string[] = [];
  for (;;) {
    try { return api.join(await realpath(current), ...suffix); }
    catch (error) {
      const parent = api.dirname(current);
      if (!missing(error) || parent === current) throw error;
      suffix.unshift(api.basename(current));
      current = parent;
    }
  }
}

function matchingKeys(store: Readonly<TrustStore>, directory: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return Object.hasOwn(store, directory) ? [directory] : [];
  const folded = directory.toLowerCase();
  return Object.keys(store).filter((key) => key.toLowerCase() === folded);
}

export function findNearestPiTrustEntry(store: Readonly<TrustStore>, canonicalPath: string,
  platform: NodeJS.Platform = process.platform): { path: string; decision: boolean } | null {
  const api = platform === 'win32' ? path.win32 : path.posix;
  let directory = canonicalPath;
  for (;;) {
    const keys = matchingKeys(store, directory, platform);
    // Conflicting Windows spellings must never let a grant erase an explicit refusal.
    const key = keys.find((key) => store[key] === false) ?? keys.find((key) => store[key] === true);
    if (key !== undefined) return { path: key, decision: store[key]! };
    const parent = api.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

async function readTrustText(file: string): Promise<string | null> {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > maxTrustBytes) throw new Error('piTrustStoreInvalid');
    const bytes = await fs.readFile(file);
    if (bytes.length > maxTrustBytes) throw new Error('piTrustStoreTooLarge');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch (error) { if (missing(error)) return null; throw error; }
}

function defaultTrustPolicy(policy: unknown): PiProjectTrustObservation['defaultProjectTrust'] {
  return policy === undefined ? 'ask'
    : policy === 'ask' || policy === 'always' || policy === 'never' ? policy : 'unknown';
}

export async function inspectPiProjectTrust({ agentRoot, projectRoot, userSettings, platform }: PiTrustLocation & {
  userSettings: Readonly<Record<string, unknown>>;
}): Promise<PiProjectTrustObservation> {
  const trustFilePath = path.join(agentRoot, 'trust.json');
  const rawTrustFileText = await readTrustText(trustFilePath);
  const store = rawTrustFileText === null ? {} : parsePiTrustStore(rawTrustFileText);
  const canonicalProjectRoot = await canonicalizePiTrustPath(projectRoot, { platform });
  const savedDecision = findNearestPiTrustEntry(store, canonicalProjectRoot, platform)?.decision ?? null;
  const defaultProjectTrust = defaultTrustPolicy(userSettings.defaultProjectTrust);
  const state = savedDecision === null ? defaultStates[defaultProjectTrust] : savedDecision ? 'trusted' : 'denied';
  return { state, trustFilePath, canonicalProjectRoot, savedDecision, defaultProjectTrust, rawTrustFileText };
}

function fail(code: 'operationPlanStale' | 'piProjectTrustDenied'): never {
  throw Object.assign(new Error(code), { code, mutation: 'none' });
}

async function checkGrantPolicy(agentRoot: string, savedDecision: boolean | null): Promise<void> {
  const raw = await readTrustText(path.join(agentRoot, 'settings.json')).catch(() => fail('operationPlanStale'));
  let settings: unknown;
  try { settings = JSON.parse(raw ?? '{}'); }
  catch { fail('operationPlanStale'); }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) fail('operationPlanStale');
  const policy = defaultTrustPolicy('defaultProjectTrust' in settings ? settings.defaultProjectTrust : undefined);
  if (policy === 'unknown') fail('operationPlanStale');
  if (savedDecision !== true && policy === 'never') fail('piProjectTrustDenied');
}

export async function grantPiProjectTrust({ agentRoot, projectRoot, expectedRawText, platform = process.platform,
  beforeRename }: PiTrustLocation & {
  expectedRawText?: string | null;
  beforeRename?: (targetPath: string, temporaryPath: string) => Promise<void> | void;
}): Promise<PiProjectTrustWrite & { changed: boolean; canonicalProjectRoot: string }> {
  const trustFilePath = path.join(agentRoot, 'trust.json');
  const target = { filePath: trustFilePath, allowedRoot: agentRoot, label: 'Pi project trust' };
  await assertSafeFileMutationPath(target);
  const rawText = await readTrustText(trustFilePath);
  const store = rawText === null ? {} : parsePiTrustStore(rawText);
  if (expectedRawText !== undefined && rawText !== expectedRawText) fail('operationPlanStale');
  const canonicalProjectRoot = await canonicalizePiTrustPath(projectRoot, { platform });
  const savedDecision = findNearestPiTrustEntry(store, canonicalProjectRoot, platform)?.decision ?? null;
  if (savedDecision === false) fail('piProjectTrustDenied');
  await checkGrantPolicy(agentRoot, savedDecision);
  const keys = matchingKeys(store, canonicalProjectRoot, platform);
  if (rawText !== null && keys.length === 1 && store[canonicalProjectRoot] === true) {
    return { changed: false, trustFilePath, canonicalProjectRoot, previousRawText: rawText, currentRawText: rawText };
  }
  for (const key of keys) delete store[key];
  store[canonicalProjectRoot] = true;
  const sorted = Object.fromEntries(Object.keys(store).sort().map((key) => [key, store[key]]));
  const content = `${JSON.stringify(sorted, null, 2)}\n`;
  if (Buffer.byteLength(content) > maxTrustBytes) throw new Error('piTrustStoreTooLarge');
  await atomicReplaceSafeFile({ ...target, content, beforeRename: async (file, temporary) => {
    if (beforeRename) {
      if (await readTrustText(file) !== rawText) fail('operationPlanStale');
      await beforeRename(file, temporary);
    }
    await checkGrantPolicy(agentRoot, savedDecision);
    if (await readTrustText(file) !== rawText) fail('operationPlanStale');
  } });
  return { changed: true, trustFilePath, canonicalProjectRoot, previousRawText: rawText, currentRawText: content };
}
