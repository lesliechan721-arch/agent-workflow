import * as fs from 'node:fs/promises';
import path from 'node:path';
import { isPathInside } from '@lesliechan721/aw-plugin-core/fs-entries';
import { applyEdits, modify, parseTree, type ParseError } from 'jsonc-parser';
import { applyCodexConfigTransactionFile, readCodexProjectTrust } from '../utils/codex-config.js';
import { rethrowFatalError } from '../utils/codex-executable-discovery.js';
import { assertHostConfigSize, atomicReplaceConfigFile, readHostConfigText,
  type AtomicReplaceConfigFileOptions } from '../utils/plugin-config.js';
import { assertSafeFileMutationPath } from '../utils/safe-fs.js';
import { applyGrokTrustedFolder, readGrokTrustedFolder } from './grok-permission-document.js';
import { checkUniqueHostFields } from './host-config-slots.js';
import type { DeploymentObservation } from './contracts.js';

const trustFiles = { pi: 'trust.json', codex: 'config.toml', copilot: 'config.json', grok: 'trusted_folders.toml' };
export type HostProjectTrustPlatform = keyof typeof trustFiles;
export type HostProjectTrustState = 'trusted' | 'required' | 'denied' | 'unknown';
type PiPolicy = 'ask' | 'always' | 'never' | 'unknown';

export interface HostProjectTrustWrite {
  readonly platform: HostProjectTrustPlatform;
  readonly trustFilePath: string;
  readonly canonicalProjectRoot: string;
  readonly previousRawText: string | null;
  readonly currentRawText: string;
  readonly decidedAtSeconds?: number;
}

export interface HostProjectTrustObservation {
  readonly platform: HostProjectTrustPlatform;
  readonly state: HostProjectTrustState;
  readonly trustFilePath: string;
  readonly canonicalProjectRoot: string;
  readonly rawTrustFileText: string | null;
  readonly detail?: {
    readonly savedDecision?: boolean | null;
    readonly defaultProjectTrust?: PiPolicy;
    readonly decidedAtSeconds?: number;
  };
}

interface PathOptions {
  readonly osPlatform?: NodeJS.Platform;
  readonly realpath?: (file: string) => Promise<string>;
}

interface TrustLocation extends PathOptions {
  readonly platform: HostProjectTrustPlatform;
  readonly hostConfigRoot: string;
  readonly projectRoot: string;
}

export interface GrantHostProjectTrustInput extends TrustLocation {
  readonly expectedRawText?: string | null;
  readonly nowSeconds?: () => number;
  readonly beforeRename?: AtomicReplaceConfigFileOptions['beforeRename'];
}

interface InspectInput extends TrustLocation {
  readonly piUserSettings?: Readonly<Record<string, unknown>>;
  readonly grokInspectProjectTrusted?: unknown;
  readonly grokInspectProjectRoot?: unknown;
  /** Optional raw text already read from ~/.codex/config.toml in the same inspection pass; path safety is still re-checked. */
  readonly codexRawTrustText?: string | null;
}

type TrustStore = Record<string, boolean | null>;
const defaultStates: Record<PiPolicy, HostProjectTrustState> = {
  ask: 'required', always: 'trusted', never: 'denied', unknown: 'unknown',
};

function isTrustStore(value: unknown): value is TrustStore {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.values(value).every((entry) => entry === null || typeof entry === 'boolean');
}

export function parsePiTrustStore(rawText: string): TrustStore {
  const text = rawText.replace(/^\uFEFF/u, '');
  const value: unknown = JSON.parse(text);
  const node = parseTree(text);
  if (node) checkUniqueHostFields(node, text, () => new Error('Duplicate Pi trust decision.'));
  if (!isTrustStore(value)) throw new Error('piTrustStoreInvalid');
  return value;
}

function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && (error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

export async function canonicalizeHostTrustPath(targetPath: string, options: PathOptions = {}): Promise<string> {
  const api = (options.osPlatform ?? process.platform) === 'win32' ? path.win32 : path.posix;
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

export async function grokProjectRootMatches(
  reportedProjectRoot: unknown,
  canonicalProjectRoot: string,
  options: PathOptions = {},
): Promise<boolean> {
  const os = options.osPlatform ?? process.platform;
  const api = os === 'win32' ? path.win32 : path.posix;
  if (typeof reportedProjectRoot !== 'string' || !api.isAbsolute(reportedProjectRoot)) return false;
  const reportedCanonicalRoot = await canonicalizeHostTrustPath(reportedProjectRoot, options).catch(() => undefined);
  if (reportedCanonicalRoot === undefined) return false;
  return os === 'win32'
    ? path.win32.relative(reportedCanonicalRoot, canonicalProjectRoot) === ''
    : reportedCanonicalRoot === canonicalProjectRoot;
}

function matchingKeys(store: Readonly<TrustStore>, directory: string, platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return Object.hasOwn(store, directory) ? [directory] : [];
  const folded = directory.toLowerCase();
  return Object.keys(store).filter((key) => path.win32.normalize(key).toLowerCase() === folded);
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

async function piPolicy(input: InspectInput): Promise<PiPolicy> {
  let settings: unknown = input.piUserSettings;
  if (settings === undefined) {
    const text = await readHostConfigText(path.join(input.hostConfigRoot, 'settings.json'));
    settings = JSON.parse(text?.replace(/^\uFEFF/u, '') ?? '{}');
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error('Invalid Pi settings.');
  const policy = 'defaultProjectTrust' in settings ? settings.defaultProjectTrust : undefined;
  return policy === undefined ? 'ask'
    : policy === 'ask' || policy === 'always' || policy === 'never' ? policy : 'unknown';
}

function copilotFolders(source: string): string[] | undefined {
  const errors: ParseError[] = [];
  const root = parseTree(source, errors, { allowTrailingComma: true });
  if (errors.length || root?.type !== 'object') throw new Error('Check the Copilot configuration syntax.');
  const fields = root.children?.filter((field) => field.children?.[0].value === 'trusted_folders') ?? [];
  if (!fields.length) return undefined;
  const value = fields[0].children?.[1];
  if (fields.length > 1 || value?.type !== 'array' || value.children?.some((item) => item.type !== 'string')) {
    throw new Error('Check the Copilot trusted_folders list.');
  }
  return (value.children ?? []).map((item) => item.value);
}

function appendCopilotFolder(raw: string | null, project: string): string {
  const source = raw?.replace(/^\uFEFF/u, '') ?? '{}';
  const folders = copilotFolders(source);
  const edits = folders ? modify(source, ['trusted_folders', -1], project, {})
    : modify(source, ['trusted_folders'], [project], {});
  const updated = applyEdits(source, edits);
  if (copilotFolders(updated)?.at(-1) !== project) throw new Error('Unable to update Copilot trusted_folders.');
  return (raw?.startsWith('\uFEFF') ? '\uFEFF' : '') + updated;
}

async function decide(input: InspectInput, canonical: string, raw: string | null):
Promise<Pick<HostProjectTrustObservation, 'state' | 'detail'>> {
  const os = input.osPlatform ?? process.platform;
  switch (input.platform) {
    case 'pi': {
      const store = raw === null ? {} : parsePiTrustStore(raw);
      const savedDecision = findNearestPiTrustEntry(store, canonical, os)?.decision ?? null;
      const defaultProjectTrust = await piPolicy(input);
      const state = savedDecision === null ? defaultStates[defaultProjectTrust] : savedDecision ? 'trusted' : 'denied';
      return { state, detail: { savedDecision, defaultProjectTrust } };
    }
    case 'codex': {
      const trust = readCodexProjectTrust(raw ?? '', canonical, os);
      return { state: trust === 'untrusted' ? 'denied' : trust ?? 'required' };
    }
    case 'copilot': {
      const api = os === 'win32' ? path.win32 : path.posix;
      const folders = copilotFolders(raw?.replace(/^\uFEFF/u, '') ?? '{}');
      const trusted = folders?.some((folder) => api.isAbsolute(folder)
        && (os !== 'win32' || api.parse(folder).root.length > 1)
        && isPathInside(folder, canonical, { pathApi: api }));
      return { state: trusted ? 'trusted' : 'required' };
    }
    case 'grok': {
      const folder = readGrokTrustedFolder(raw ?? '', canonical, os);
      const detail = folder?.decidedAtSeconds === undefined ? undefined : { decidedAtSeconds: folder.decidedAtSeconds };
      if (folder?.trusted === false) return { state: 'denied', detail };
      // A grant reads the persisted file alone. A live inspection must also confirm an existing grant
      // against the same canonical project root.
      if ('grokInspectProjectTrusted' in input) {
        if (typeof input.grokInspectProjectTrusted !== 'boolean') return { state: 'unknown', detail };
        if (folder) {
          if (!input.grokInspectProjectTrusted) return { state: 'unknown', detail };
          if ('grokInspectProjectRoot' in input
            && !await grokProjectRootMatches(input.grokInspectProjectRoot, canonical, input)) {
            return { state: 'unknown', detail };
          }
        }
      }
      return { state: folder ? 'trusted' : 'required', detail };
    }
  }
}

export async function inspectHostProjectTrust(input: InspectInput): Promise<HostProjectTrustObservation> {
  const { platform } = input;
  const trustFilePath = path.join(input.hostConfigRoot, trustFiles[platform]);
  let canonicalProjectRoot = input.projectRoot;
  let rawTrustFileText: string | null = null;
  try {
    canonicalProjectRoot = await canonicalizeHostTrustPath(input.projectRoot, input);
    if (platform === 'codex' && input.codexRawTrustText !== undefined) {
      await assertSafeFileMutationPath({ filePath: trustFilePath, allowedRoot: input.hostConfigRoot, label: 'Host config file' });
      rawTrustFileText = input.codexRawTrustText;
    } else {
      rawTrustFileText = await readHostConfigText(trustFilePath);
    }
    const decision = await decide(input, canonicalProjectRoot, rawTrustFileText);
    return { platform, trustFilePath, canonicalProjectRoot, rawTrustFileText, ...decision };
  } catch (error) {
    rethrowFatalError(error);
    return { platform, trustFilePath, canonicalProjectRoot, rawTrustFileText, state: 'unknown' };
  }
}

function stale(): never {
  throw Object.assign(new Error('Project trust could not be confirmed. Review the host configuration and retry.'),
    { code: 'operationPlanStale', mutation: 'none' });
}

async function checkGrant(location: TrustLocation, expected: string | null | undefined) {
  const observation = await inspectHostProjectTrust(location);
  if (observation.state === 'denied') {
    const code = observation.platform === 'grok' ? 'grokProjectAuthorizationDenied' : `${observation.platform}ProjectTrustDenied`;
    throw Object.assign(new Error('Project trust was denied. Review the decision in the host before retrying.'),
      { code, mutation: 'none' });
  }
  if (observation.state === 'unknown' || expected !== undefined && expected !== observation.rawTrustFileText) stale();
  return observation;
}

export async function grantHostProjectTrust(input: GrantHostProjectTrustInput):
Promise<HostProjectTrustWrite & { readonly changed: boolean }> {
  const { platform, hostConfigRoot, projectRoot, osPlatform, realpath } = input;
  // Never grant from caller-supplied observations. Re-read the Pi policy and persisted decisions on each check.
  const location = { platform, hostConfigRoot, projectRoot, osPlatform, realpath };
  const observation = await checkGrant(location, input.expectedRawText);
  const { trustFilePath, canonicalProjectRoot, rawTrustFileText: previousRawText } = observation;
  const base = { platform, trustFilePath, canonicalProjectRoot, previousRawText };
  if (observation.state === 'trusted') return { ...base, changed: false, currentRawText: previousRawText ?? '' };
  if (platform === 'codex') {
    const transaction = await applyCodexConfigTransactionFile(trustFilePath, {
      upsertProjectTrust: { [canonicalProjectRoot]: 'trusted' },
    }, { expectedRawText: previousRawText, guardProjectRoot: canonicalProjectRoot, osPlatform, beforeRename: input.beforeRename });
    return { ...base, currentRawText: transaction.content, changed: transaction.wrote };
  }

  let currentRawText: string;
  let decidedAtSeconds: number | undefined;
  switch (platform) {
    case 'pi': {
      const store = previousRawText === null ? {} : parsePiTrustStore(previousRawText);
      for (const key of matchingKeys(store, canonicalProjectRoot, osPlatform ?? process.platform)) delete store[key];
      store[canonicalProjectRoot] = true;
      const sorted = Object.fromEntries(Object.keys(store).sort().map((key) => [key, store[key]]));
      currentRawText = `${JSON.stringify(sorted, null, 2)}\n`;
      break;
    }
    case 'copilot':
      currentRawText = appendCopilotFolder(previousRawText, canonicalProjectRoot);
      break;
    case 'grok':
      decidedAtSeconds = input.nowSeconds?.() ?? Math.floor(Date.now() / 1000);
      currentRawText = applyGrokTrustedFolder(previousRawText, canonicalProjectRoot, decidedAtSeconds).content;
      break;
  }
  assertHostConfigSize(Buffer.byteLength(currentRawText));
  await atomicReplaceConfigFile({
    filePath: trustFilePath, allowedRoot: hostConfigRoot, content: currentRawText,
    beforeRename: async (file, temporary) => {
      await input.beforeRename?.(file, temporary);
      const latest = await checkGrant(location, previousRawText);
      if (latest.state !== 'required' || latest.canonicalProjectRoot !== canonicalProjectRoot) stale();
    },
  });
  return { ...base, currentRawText, changed: true, ...(decidedAtSeconds === undefined ? {} : { decidedAtSeconds }) };
}

const hostTrustEvidence = new WeakMap<DeploymentObservation, HostProjectTrustObservation>();

export function recordHostProjectTrustEvidence(observation: DeploymentObservation, trust: HostProjectTrustObservation): void {
  hostTrustEvidence.set(observation, trust);
}

export function readHostProjectTrustEvidence(observation: DeploymentObservation): HostProjectTrustObservation | undefined {
  return hostTrustEvidence.get(observation);
}

export function copyHostProjectTrustEvidence(source: DeploymentObservation, target: DeploymentObservation): void {
  const trust = hostTrustEvidence.get(source);
  if (trust) hostTrustEvidence.set(target, trust);
}

export function hostProjectTrustTransitionMatches(
  before: DeploymentObservation,
  after: DeploymentObservation,
  expectedTrust: HostProjectTrustWrite,
): boolean {
  const previous = hostTrustEvidence.get(before);
  const current = hostTrustEvidence.get(after);
  return before.hostProjectTrust === 'required'
    && after.hostProjectTrust === 'trusted'
    && previous !== undefined && current !== undefined
    && previous.platform === expectedTrust.platform
    && current.platform === expectedTrust.platform
    && previous.trustFilePath === expectedTrust.trustFilePath
    && current.trustFilePath === expectedTrust.trustFilePath
    && previous.canonicalProjectRoot === expectedTrust.canonicalProjectRoot
    && current.canonicalProjectRoot === expectedTrust.canonicalProjectRoot
    && previous.rawTrustFileText === expectedTrust.previousRawText
    && current.rawTrustFileText === expectedTrust.currentRawText;
}
