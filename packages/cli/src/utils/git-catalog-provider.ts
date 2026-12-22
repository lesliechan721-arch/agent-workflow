import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import fs from 'fs-extra';
import { createOrdinaryTempDir } from '@lesliechan721/aw-plugin-core/fs-entries';

import type {
  CatalogProviderRuntimeOptions,
  CatalogSourceResolution,
  GitCatalogSource,
} from '../types.js';
import {
  calculateCatalogSourceIdentity,
  canonicalizeCatalogGitUrl,
} from './catalog-source-identity.js';
import { CatalogProviderCompatibilityError } from './catalog-public-error.js';
import { transportValidationCache, validateCatalogSnapshotTransport, type CatalogSnapshotValidation } from './catalog-snapshot.js';
import { measureCatalogPerformanceStage } from './catalog-performance.js';
import type { DebugLogger } from '../output/model.js';
import { readCatalogSnapshotLogicalIdentity } from './catalog-generation-store.js';
import { resolveCatalogSourceRef } from './catalog-sources.js';
import { checkAwCapabilitySupport } from './manifest.js';
import { observeNetworkProxy, resolveProxyEnvironment } from './network-proxy.js';
import { NativeCliError, runNativeCli, type NativeCliCleanupAuditPolicy } from './native-cli.js';
import { IMPLEMENTED_AW_CAPABILITIES } from '../commands/aw-capabilities.js';
import {
  canonicalizePathThroughExistingAncestorSync,
  ensureRegularDirectoryPath,
  resolveAwHome,
} from './state-paths.js';
import { attachSafeOperationError, type SafeOperationErrorMetadata } from './safe-operation-diagnostic.js';

const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DEFAULT_REMOTE_TIMEOUT_MS = 180_000;
const MAX_REF_PROBE_TIMEOUT_MS = 30_000;

class CatalogGitDeadlineError extends Error {
  constructor(timeoutMs: number) {
    super(`Catalog Git resolution exceeded AW_CATALOG_REMOTE_TIMEOUT_MS=${timeoutMs}.`);
    this.name = 'CatalogGitDeadlineError';
  }
}

class CatalogGitRemoteUnavailableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = 'CatalogGitRemoteUnavailableError';
  }
}

class CatalogGitPolicyError extends Error {
  readonly sensitiveTransports: string[];

  constructor(message: string, cause?: unknown, sensitiveTransports: string[] = []) {
    super(message, { cause });
    this.name = 'CatalogGitPolicyError';
    this.sensitiveTransports = sensitiveTransports;
  }
}

interface CatalogGitDeadline {
  timeoutMs: number;
  signal?: AbortSignal;
  remainingMs(maximum?: number): number | undefined;
  dispose(): void;
}

function readRemoteTimeout(env: NodeJS.ProcessEnv): number {
  const raw = env.AW_CATALOG_REMOTE_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_REMOTE_TIMEOUT_MS;
  if (!/^(?:0|[1-9]\d*)$/.test(raw)) {
    throw new Error('Invalid AW_CATALOG_REMOTE_TIMEOUT_MS: expected 0 or an integer in range 100..300000.');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || (value !== 0 && (value < 100 || value > 300_000))) {
    throw new Error('Invalid AW_CATALOG_REMOTE_TIMEOUT_MS: expected 0 or an integer in range 100..300000.');
  }
  return value;
}

function readRefProbeTimeout(env: NodeJS.ProcessEnv): number {
  const configured = readRemoteTimeout(env);
  return configured === 0 ? 0 : Math.min(configured, MAX_REF_PROBE_TIMEOUT_MS);
}

function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  const error = new Error('Catalog Git resolution aborted.');
  error.name = 'AbortError';
  throw error;
}

function createDeadlineSignal(
  outerSignal: AbortSignal | undefined,
  timeoutMs: number,
): CatalogGitDeadline {
  if (timeoutMs === 0) {
    return {
      timeoutMs,
      signal: outerSignal,
      remainingMs: (maximum) => maximum,
      dispose() {},
    };
  }
  const controller = new AbortController();
  const deadlineAt = Date.now() + timeoutMs;
  const timeout = setTimeout(() => {
    controller.abort(new CatalogGitDeadlineError(timeoutMs));
  }, timeoutMs);
  const abort = () => controller.abort(outerSignal?.reason);
  outerSignal?.addEventListener('abort', abort, { once: true });
  if (outerSignal?.aborted) abort();
  return {
    timeoutMs,
    signal: controller.signal,
    remainingMs(maximum) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) {
        controller.abort(new CatalogGitDeadlineError(timeoutMs));
        throwIfAborted(controller.signal);
      }
      return maximum === undefined ? remaining : Math.min(maximum, remaining);
    },
    dispose() {
      clearTimeout(timeout);
      outerSignal?.removeEventListener('abort', abort);
    },
  };
}

function gitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const output = { ...env };
  const removedKeys = new Set([
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_NAMESPACE',
    'GIT_TERMINAL_PROMPT',
    'GCM_INTERACTIVE',
    'GIT_ASKPASS',
    'SSH_ASKPASS',
    'SSH_ASKPASS_REQUIRE',
  ]);
  for (const key of Object.keys(output)) {
    if (removedKeys.has(key.toUpperCase())) delete output[key];
  }
  output.GIT_TERMINAL_PROMPT = '0';
  output.GCM_INTERACTIVE = 'Never';
  return output;
}

function localGitEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const output = gitEnvironment(env);
  for (const key of Object.keys(output)) {
    if (/^GIT_(?:CONFIG(?:_|$)|TEMPLATE_DIR$|ATTR_SOURCE$)/iu.test(key)) delete output[key];
  }
  output.GIT_CONFIG_NOSYSTEM = '1';
  output.GIT_CONFIG_GLOBAL = '/dev/null';
  output.GIT_ATTR_NOSYSTEM = '1';
  return output;
}

function tarEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const output = { ...env };
  for (const key of Object.keys(output)) {
    if (/^(?:TAR_OPTIONS|TAPE)$/iu.test(key)) delete output[key];
  }
  return output;
}

async function runCatalogProcess(options: {
  command: string;
  args: string[];
  cwd?: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  timeoutMs?: number;
  cleanupAudit: NativeCliCleanupAuditPolicy;
}): Promise<{ stdout: string; stderr: string }> {
  throwIfAborted(options.signal);
  try {
    return await runNativeCli({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      timeoutMs: options.timeoutMs,
      cleanupAudit: options.cleanupAudit,
    });
  } catch (error) {
    throwIfAborted(options.signal);
    throw error;
  }
}

async function runGit(options: {
  gitDir?: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  deadline: CatalogGitDeadline;
  local?: boolean;
  cleanupAudit?: NativeCliCleanupAuditPolicy;
}): Promise<{ stdout: string; stderr: string }> {
  return runCatalogProcess({
    command: 'git',
    args: [
      ...(options.gitDir ? [`--git-dir=${options.gitDir}`] : []),
      ...(options.local ? ['-c', 'core.hooksPath=/dev/null'] : []),
      ...options.args,
    ],
    env: options.local ? localGitEnvironment(options.env)
      : gitEnvironment(resolveProxyEnvironment(options.env, await observeNetworkProxy(options.env))),
    cleanupAudit: options.cleanupAudit ?? (options.local ? 'on-failure' : 'always'),
    signal: options.deadline.signal,
    timeoutMs: options.deadline.remainingMs(),
  });
}

function sanitizeGitText(value: string, transports: string[]): string {
  let output = value;
  for (const transport of transports.filter(Boolean)) {
    output = output.split(transport).join('<catalog-git-source>');
  }
  output = output.replace(/https:\/\/(?!\*\*\*@)[^\s/@]+@/gi, 'https://<redacted>@');
  output = output.replace(/([?&](?:token|access_token|password|key)=)[^&#\s]+/gi, '$1<redacted>');
  return output.slice(0, 4_000);
}

function sanitizeErrorTree(error: unknown, transports: string[], depth = 0): Error {
  const message = sanitizeGitText(error instanceof Error ? error.message : String(error), transports);
  if (depth >= 5 || !(error instanceof Error) || error.cause === undefined) {
    return new Error(message);
  }
  return new Error(message, { cause: sanitizeErrorTree(error.cause, transports, depth + 1) });
}

function createPublicGitError(
  sourceId: string,
  error: unknown,
  transports: string[],
): Error {
  const cause = sanitizeErrorTree(error, transports);
  const message = `Cannot resolve catalog Git source "${sourceId}": ${cause.message}`;
  const diagnostic = classifyGitDiagnostic(error);
  const failure = new Error(message, { cause });
  return diagnostic ? attachSafeOperationError(failure, diagnostic) : failure;
}

function classifyGitDiagnostic(error: unknown, depth = 0): SafeOperationErrorMetadata | undefined {
  if (depth > 6 || !error || typeof error !== 'object') return undefined;
  if (error instanceof CatalogGitDeadlineError
    || error instanceof NativeCliError && error.reason === 'timeout') {
    return {
      code: 'catalogGitTimedOut', stage: 'catalogGit',
      safeMessage: 'The Catalog Git operation timed out.',
      ...(error instanceof NativeCliError ? { exitCode: error.exitCode } : {}),
    };
  }
  if (error instanceof NativeCliError) {
    const causeCode = error.cause && typeof error.cause === 'object' && 'code' in error.cause
      ? (error.cause as { code?: unknown }).code : undefined;
    if (causeCode === 'ENOENT') return {
      code: 'catalogGitExecutableMissing', stage: 'catalogGit',
      safeMessage: 'Git is not installed or cannot be found.',
      cause: { code: 'ENOENT', safeMessage: 'The Git executable was not found.' },
    };
    if (/(?:authentication failed|permission denied \([^)\r\n]*(?:publickey|password|keyboard-interactive|gssapi-with-mic|gssapi-keyex|hostbased)[^)\r\n]*\)|could not read (?:username|password)|terminal prompts disabled|invalid username or token|requested URL returned error: (?:401|403))/iu
      .test(`${error.stderr}\n${error.stdout}`)) {
      return {
        code: 'catalogGitAuthorizationFailed', stage: 'catalogGit',
        safeMessage: 'Git could not authenticate to the Catalog source.',
        exitCode: error.exitCode,
      };
    }
  }
  return 'cause' in error
    ? classifyGitDiagnostic((error as { cause?: unknown }).cause, depth + 1)
    : undefined;
}

async function resolveEffectiveGitUrl(options: {
  gitDir?: string;
  configuredTransport: string;
  env: NodeJS.ProcessEnv;
  deadline: CatalogGitDeadline;
}): Promise<string> {
  let actualTransport: string;
  try {
    actualTransport = (await runGit({
      gitDir: options.gitDir,
      args: ['ls-remote', '--get-url', '--', options.configuredTransport],
      env: options.env,
      deadline: options.deadline,
      cleanupAudit: 'on-failure',
    })).stdout.trim();
  } catch (error) {
    throw new CatalogGitPolicyError('Cannot verify the effective catalog Git URL.', error);
  }
  try {
    canonicalizeCatalogGitUrl(actualTransport);
  } catch (error) {
    throw new CatalogGitPolicyError(
      'Git URL rewrite selected a disallowed catalog transport.',
      error,
      [actualTransport],
    );
  }
  return actualTransport;
}

interface RemoteRef {
  sha: string;
  ref: string;
}

function parseLsRemote(stdout: string): RemoteRef[] {
  return stdout.split(/\r?\n/).flatMap((line) => {
    const match = /^([0-9a-f]{40}|[0-9a-f]{64})\t(.+)$/.exec(line);
    return match ? [{ sha: match[1]!, ref: match[2]! }] : [];
  });
}

interface AdvertisedRef {
  direct: RemoteRef;
  peeled?: RemoteRef;
}

function resolveAdvertisedRef(requestedRef: string, refs: RemoteRef[]): AdvertisedRef {
  let direct: RemoteRef | undefined;
  if (requestedRef.startsWith('refs/')) {
    direct = refs.find((entry) => entry.ref === requestedRef);
  } else {
    const branch = refs.find((entry) => entry.ref === `refs/heads/${requestedRef}`);
    const tag = refs.find((entry) => entry.ref === `refs/tags/${requestedRef}`);
    if (branch && tag) throw new CatalogGitPolicyError(
      `Catalog Git ref "${requestedRef}" is ambiguous between a branch and tag.`,
    );
    direct = branch ?? tag;
  }
  if (!direct) throw new CatalogGitPolicyError(`Catalog Git ref "${requestedRef}" does not exist.`);
  return { direct, peeled: refs.find((entry) => entry.ref === `${direct.ref}^{}`) };
}

type GitObjectFormat = 'sha1' | 'sha256';

/** Advisory format for an already URL-checked local transport. Fetch still
 * selects the ref and proves that the commit is available from that source. */
async function readLocalGitTransport(transport: string, env: NodeJS.ProcessEnv,
  deadline: CatalogGitDeadline): Promise<{ objectFormat: GitObjectFormat; bundleHeads?: RemoteRef[] } | undefined> {
  const location = /^file:/iu.test(transport) ? fileURLToPath(transport) : transport;
  if (!path.isAbsolute(location) || (process.platform === 'win32' && /^[/\\]{2}/u.test(location))) return undefined;

  // Explicit git-dir prevents Git from discovering an unrelated parent when
  // the configured directory isn't itself a repository. A .git file is valid
  // for linked worktrees. A bundle is a regular file, and Git can list its
  // advertised heads without importing objects into a repository.
  if ((await fs.stat(location).catch(() => undefined))?.isFile()) {
    try {
      const result = await runGit({
        args: ['bundle', 'list-heads', '--', location], local: true, env, deadline,
      });
      const bundleHeads = result.stdout.split(/\r?\n/u).flatMap((line) => {
        const match = /^([0-9a-f]{40}|[0-9a-f]{64}) (.+)$/u.exec(line);
        return match ? [{ sha: match[1]!, ref: match[2]! }] : [];
      });
      const sha = bundleHeads[0]?.sha;
      return sha ? { objectFormat: sha.length === 64 ? 'sha256' : 'sha1', bundleHeads } : undefined;
    } catch (error) {
      if (error instanceof NativeCliError && error.reason === 'exit' && !error.cleanupError) return undefined;
      throw error;
    }
  }
  const dotGit = path.join(location, '.git');
  const dotGitStat = await fs.stat(dotGit).catch(() => undefined);
  const gitDir = dotGitStat?.isDirectory() || dotGitStat?.isFile() ? dotGit : location;
  if (gitDir === location && !(await fs.stat(path.join(location, 'HEAD')).catch(() => undefined))?.isFile()) {
    return undefined;
  }
  try {
    const result = await runGit({
      gitDir, args: ['rev-parse', '--show-object-format'], local: true, env, deadline,
    });
    // Older Git can echo an unrecognized rev-parse option as-is.
    const format = result.stdout.trim();
    return format === 'sha1' || format === 'sha256' ? { objectFormat: format } : undefined;
  } catch (error) {
    if (error instanceof NativeCliError && error.reason === 'exit' && !error.cleanupError) return undefined;
    throw error;
  }
}

/** A ref advertisement can prove a commit, or only name an unpeeled object.
 * Never present an unpeeled tag object as a resolved commit. */
type GitRefObservation =
  | { resolvedCommit: string; resolvedRefObject?: string; unpeeledRefObject?: never }
  | { resolvedCommit?: never; resolvedRefObject?: never; unpeeledRefObject: string };

type FetchedGitCommit = Extract<GitRefObservation, { resolvedCommit: string }>;

interface GitFetchTarget {
  fetchSpec: string;
  objectFormat: GitObjectFormat;
  observation?: GitRefObservation;
}

function advertisedFetchTarget(advertised: AdvertisedRef): GitFetchTarget & { observation: GitRefObservation } {
  const { direct, peeled } = advertised;
  const selected = peeled ?? direct;
  const observation: GitRefObservation = peeled
    ? { resolvedCommit: peeled.sha, ...(direct.sha === peeled.sha ? {} : { resolvedRefObject: direct.sha }) }
    : direct.ref.startsWith('refs/heads/')
      ? { resolvedCommit: direct.sha }
      : { unpeeledRefObject: direct.sha };
  return { fetchSpec: selected.sha, objectFormat: selected.sha.length === 64 ? 'sha256' : 'sha1', observation };
}

type GitProviderRuntimeOptions = CatalogProviderRuntimeOptions & { debugLogger?: DebugLogger };

export interface GitCatalogPrepareOptions extends GitProviderRuntimeOptions {
  readonly preferRemoteObservation?: boolean;
}

export type CatalogGitRefProbeResult = {
  sourceId: string;
  sourceIdentity: string;
  requestedRef: string;
  fixed: boolean;
} & GitRefObservation;

export type CatalogPreparedGitSource = CatalogGitRefProbeResult & {
  materialize(): Promise<CatalogSourceResolution>;
  cleanup(): Promise<void>;
};

/** Reuse the commit only when a known Active ref object is advertised again.
 * A lightweight tag may itself be the already verified commit. */
export function matchObservedGitRef(observed: CatalogGitRefProbeResult, active: {
  requestedRef: string; resolvedCommit: string; resolvedRefObject?: string;
}): FetchedGitCommit | undefined {
  if (observed.resolvedCommit !== undefined) return observed.resolvedCommit === active.resolvedCommit
    ? { resolvedCommit: observed.resolvedCommit,
        ...(observed.resolvedRefObject ? { resolvedRefObject: observed.resolvedRefObject } : {}) }
    : undefined;
  if (observed.unpeeledRefObject === active.resolvedCommit) return { resolvedCommit: active.resolvedCommit };
  if (observed.requestedRef === active.requestedRef && observed.unpeeledRefObject === active.resolvedRefObject) return {
    resolvedCommit: active.resolvedCommit, resolvedRefObject: active.resolvedRefObject,
  };
  return undefined;
}

export function takeGitCatalogTransportValidation(
  resolution: CatalogSourceResolution,
): Readonly<CatalogSnapshotValidation> | undefined {
  // Only Git staging is eligible for the Store's move-on-publication path.
  if (resolution.transport !== 'git') return;
  const validation = transportValidationCache.get(resolution);
  transportValidationCache.delete(resolution);
  return validation;
}

async function resolveFetchTarget(options: {
  gitDir?: string;
  transport: string;
  requestedRef: string;
  env: NodeJS.ProcessEnv;
  deadline: CatalogGitDeadline;
  debugLogger?: DebugLogger;
}): Promise<GitFetchTarget & { observation: GitRefObservation }> {
  if (COMMIT_PATTERN.test(options.requestedRef)) {
    return {
      fetchSpec: options.requestedRef,
      objectFormat: options.requestedRef.length === 64 ? 'sha256' : 'sha1',
      observation: { resolvedCommit: options.requestedRef },
    };
  }
  const patterns = options.requestedRef.startsWith('refs/')
    ? [options.requestedRef, `${options.requestedRef}^{}`]
    : [
        `refs/heads/${options.requestedRef}`,
        `refs/tags/${options.requestedRef}`,
        `refs/tags/${options.requestedRef}^{}`,
      ];
  let advertised: RemoteRef[];
  try {
    advertised = parseLsRemote((await measureCatalogPerformanceStage(
      options.debugLogger, 'catalog.git.probe', () => runGit({
        gitDir: options.gitDir,
        args: ['ls-remote', '--', options.transport, ...patterns],
        env: options.env,
        deadline: options.deadline,
      }),
    )).stdout);
  } catch (error) {
    throw new CatalogGitRemoteUnavailableError('Catalog Git remote ref listing failed.', error);
  }
  return advertisedFetchTarget(resolveAdvertisedRef(options.requestedRef, advertised));
}

/** A complete ref is a literal name, never a wildcard, refspec, or revision expression. */
function assertLiteralFullRef(ref: string): void {
  if (/[~^:?*\[\\]|\.\.|@\{/u.test(ref)) {
    throw new CatalogGitPolicyError(`Catalog Git ref "${ref}" does not exist.`);
  }
}

async function initializeObjects(options: {
  objectsDir: string;
  objectFormat: GitObjectFormat;
  env: NodeJS.ProcessEnv;
  deadline: CatalogGitDeadline;
}): Promise<void> {
  await runGit({
    args: [
      '-c', 'init.defaultRefFormat=files', 'init', '--bare', '--template=',
      `--object-format=${options.objectFormat}`, options.objectsDir,
    ],
    local: true,
    env: options.env,
    deadline: options.deadline,
  });
}

function isGitFetchRejection(error: unknown, message: RegExp): boolean {
  return error instanceof NativeCliError && error.reason === 'exit' && !error.cleanupError
    && message.test(error.stderr);
}

async function fetchCommit(options: {
  objectsDir: string;
  transport: string;
  fetchSpec: string;
  objectFormat: GitObjectFormat;
  env: NodeJS.ProcessEnv;
  deadline: CatalogGitDeadline;
  debugLogger?: DebugLogger;
}): Promise<FetchedGitCommit> {
  const temporaryRef = `refs/aw/catalog/${crypto.randomUUID()}`;
  const fetch = (shallow: boolean) => measureCatalogPerformanceStage(
    options.debugLogger, 'catalog.git.fetch', () => runGit({
      gitDir: options.objectsDir,
      args: [
        '-c', 'fetch.fsckObjects=true',
        'fetch', ...(shallow ? ['--depth=1'] : []), '--force', '--no-tags', '--write-fetch-head', '--',
        options.transport, `${options.fetchSpec}:${temporaryRef}`,
      ],
      env: options.env,
      deadline: options.deadline,
    }),
  );
  try {
    let objectFormat = options.objectFormat;
    let shallow = true;
    let formatProbed = false;
    for (;;) {
      try {
        await fetch(shallow);
        break;
      } catch (error) {
        if (shallow && isGitFetchRejection(
          error, /(?:does not support shallow (?:clients|capabilities)|shallow (?:fetch|requests?) (?:is|are) not (?:supported|allowed)|shallow capabilities? (?:is|are) not supported|shallow SHA (?:fetch|requests?) (?:is|are) not (?:supported|allowed))/iu,
        )) {
          shallow = false;
          continue;
        }
        if (!formatProbed && options.fetchSpec.startsWith('refs/') && objectFormat === 'sha1'
          && error instanceof NativeCliError && error.reason === 'exit' && !error.cleanupError
          && classifyGitDiagnostic(error) === undefined
          && !isGitFetchRejection(error, /could(?: not|n't) find remote ref/iu)) {
          // A clean ordinary failure does not prove an object-format mismatch.
          // Confirm the literal ref's advertised format once, retaining the
          // shallow capability already established. Never retry a guess.
          formatProbed = true;
          const target = await resolveFetchTarget({
            ...options, gitDir: options.objectsDir, requestedRef: options.fetchSpec,
          });
          if (target.objectFormat !== 'sha256') throw error;
          objectFormat = target.objectFormat;
          await fs.remove(options.objectsDir);
          await initializeObjects({ ...options, objectFormat });
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    if (error instanceof CatalogGitPolicyError) throw error;
    if (options.fetchSpec.startsWith('refs/')
        && isGitFetchRejection(error, /could(?: not|n't) find remote ref/iu)) {
      throw new CatalogGitPolicyError(`Catalog Git ref "${options.fetchSpec}" does not exist.`, error);
    }
    throw new CatalogGitRemoteUnavailableError('Catalog Git fetch failed.', error);
  }
  let refObject = options.fetchSpec;
  if (options.fetchSpec.startsWith('refs/')) {
    // Git's non-wildcard refspec matching still does DWIM expansion: a missing
    // refs/heads/x can fetch refs/heads/refs/heads/x. FETCH_HEAD records the
    // actual advertised source name, so do not accept that implicit fallback.
    const prefix = [
      ['refs/heads/', 'branch '],
      ['refs/tags/', 'tag '],
      ['refs/remotes/', 'remote-tracking branch '],
    ].find(([refPrefix]) => options.fetchSpec.startsWith(refPrefix!));
    const description = prefix
      ? `${prefix[1]}'${options.fetchSpec.slice(prefix[0]!.length)}' of `
      : `'${options.fetchSpec}' of `;
    const fetchHead = (await fs.readFile(path.join(options.objectsDir, 'FETCH_HEAD'), 'utf8')).trimEnd();
    const entry = /^([0-9a-f]{40}|[0-9a-f]{64})\t[^\t]*\t([^\r\n]+)$/u.exec(fetchHead);
    if (!entry?.[2]?.startsWith(description)) {
      throw new CatalogGitPolicyError(`Catalog Git ref "${options.fetchSpec}" does not exist.`);
    }
    refObject = entry[1]!;
  }
  const commit = (await runGit({
    gitDir: options.objectsDir,
    args: ['rev-parse', '--verify', `${temporaryRef}^{commit}`],
    local: true,
    env: options.env,
    deadline: options.deadline,
  })).stdout.trim();
  if (!COMMIT_PATTERN.test(commit)) {
    throw new CatalogGitPolicyError('Catalog Git ref did not resolve to a complete commit SHA.');
  }
  // The entire temporary bare repo is removed by cleanup; no update-ref needed.
  return { resolvedCommit: commit, ...(refObject === commit ? {} : { resolvedRefObject: refObject }) };
}

async function materializeCommit(options: {
  objectsDir: string;
  commit: string;
  subdir?: string;
  destination: string;
  env: NodeJS.ProcessEnv;
  deadline: CatalogGitDeadline;
}): Promise<void> {
  throwIfAborted(options.deadline.signal);
  await fs.ensureDir(options.destination);
  const archivePath = path.join(
    path.dirname(options.destination),
    `.archive-${crypto.randomUUID()}.tar`,
  );
  const treeish = options.subdir ? `${options.commit}:${options.subdir}` : options.commit;
  let retainArchive = false;
  try {
    await runGit({
      gitDir: options.objectsDir,
      // Archive applies checkout conversion; Catalog digests bind the committed bytes.
      args: [
        '-c', 'core.autocrlf=false', '-c', 'core.eol=lf',
        'archive', '--format=tar', `--output=${archivePath}`, treeish,
      ],
      local: true,
      env: options.env,
      deadline: options.deadline,
    });
    await runCatalogProcess({
      command: 'tar',
      // GNU tar treats a Windows drive prefix in the archive path as a remote host.
      args: ['-xf', path.basename(archivePath), '-C', path.basename(options.destination)],
      cwd: path.dirname(options.destination),
      env: tarEnvironment(options.env),
      cleanupAudit: 'on-failure',
      signal: options.deadline.signal,
      timeoutMs: options.deadline.remainingMs(),
    });
  } catch (error) {
    if (error instanceof NativeCliError && error.cleanupError) {
      retainArchive = true;
    }
    throwIfAborted(options.deadline.signal);
    throw new CatalogGitPolicyError('Catalog Git commit materialization failed.', error);
  } finally {
    if (!retainArchive) await fs.remove(archivePath);
  }
}

async function resolveGitCatalogSource(
  source: GitCatalogSource,
  options: GitProviderRuntimeOptions,
): Promise<CatalogSourceResolution> {
  const prepared = await prepareGitCatalogSource(source, options);
  try {
    return await prepared.materialize();
  } catch (error) {
    await prepared.cleanup().catch(() => undefined);
    throw error;
  }
}

async function probeGitCatalogSourceRef(
  source: GitCatalogSource,
  options: GitProviderRuntimeOptions,
): Promise<CatalogGitRefProbeResult> {
  const env = options.env ?? process.env;
  canonicalizeCatalogGitUrl(source.url);
  const sourceIdentity = await calculateCatalogSourceIdentity(source);
  const requestedRef = resolveCatalogSourceRef(source.refPolicy, options.cliVersion);
  if (COMMIT_PATTERN.test(requestedRef)) {
    options.signal?.throwIfAborted();
    return {
      sourceId: source.id,
      sourceIdentity,
      requestedRef,
      resolvedCommit: requestedRef,
      fixed: true,
    };
  }
  const deadline = createDeadlineSignal(options.signal, readRefProbeTimeout(env));
  let effectiveTransport: string | undefined;
  try {
    effectiveTransport = await resolveEffectiveGitUrl({
      configuredTransport: source.url,
      env,
      deadline,
    });
    const target = await resolveFetchTarget({
      transport: source.url,
      requestedRef,
      env,
      deadline,
      debugLogger: options.debugLogger,
    });
    return {
      sourceId: source.id,
      sourceIdentity,
      requestedRef,
      ...target.observation,
      fixed: false,
    };
  } catch (error) {
    const failure: unknown = deadline.signal?.aborted && deadline.signal.reason instanceof Error
      ? deadline.signal.reason
      : error;
    const sensitiveTransports = [
      source.url,
      effectiveTransport ?? '',
      ...(failure instanceof CatalogGitPolicyError ? failure.sensitiveTransports : []),
    ];
    throw createPublicGitError(source.id, failure, sensitiveTransports);
  } finally {
    deadline.dispose();
  }
}

/** @internal Provider bridge for the multi-source resolver. */
export const catalogGitProviderInternal = {
  resolve: resolveGitCatalogSource,
  prepare: prepareGitCatalogSource,
  probeRef: probeGitCatalogSourceRef,
  classifyDiagnostic: classifyGitDiagnostic,
  gitEnvironment,
  remoteTimeout: readRemoteTimeout,
  refProbeTimeout: readRefProbeTimeout,
};

async function prepareGitCatalogSource(
  source: GitCatalogSource,
  options: GitCatalogPrepareOptions,
): Promise<CatalogPreparedGitSource> {
  const env = options.env ?? process.env;
  if (options.signal?.aborted) {
    throw createPublicGitError(
      source.id,
      options.signal.reason ?? new Error('Catalog Git resolution aborted.'),
      [source.url],
    );
  }
  canonicalizeCatalogGitUrl(source.url);
  const sourceIdentity = await calculateCatalogSourceIdentity(source);
  const requestedRef = resolveCatalogSourceRef(source.refPolicy, options.cliVersion);
  const fixed = COMMIT_PATTERN.test(requestedRef);
  const fullRef = requestedRef.startsWith('refs/');
  const deadline = createDeadlineSignal(options.signal, readRemoteTimeout(env));
  let refreshRoot: string | undefined;
  let effectiveTransport: string | undefined;
  let cleaned = false;
  let resolution: CatalogSourceResolution | undefined;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    deadline.dispose();
    if (resolution) transportValidationCache.delete(resolution);
    if (refreshRoot) await fs.remove(refreshRoot);
  };
  const publicFailure = (error: unknown): Error => {
    const failure: unknown = deadline.signal?.aborted && deadline.signal.reason instanceof Error
      ? deadline.signal.reason
      : error;
    if (failure instanceof CatalogProviderCompatibilityError) return failure;
    return createPublicGitError(source.id, failure, [
      source.url,
      effectiveTransport ?? '',
      ...(failure instanceof CatalogGitPolicyError ? failure.sensitiveTransports : []),
    ]);
  };
  try {
    if (fullRef) assertLiteralFullRef(requestedRef);
    const temporaryRoot = path.join(
      canonicalizePathThroughExistingAncestorSync(resolveAwHome(env)),
      'tmp',
    );
    await ensureRegularDirectoryPath(temporaryRoot, 'Catalog provider temporary directory');
    refreshRoot = await createOrdinaryTempDir(temporaryRoot, 'catalog-git-');
    const objectsDir = path.join(refreshRoot, 'objects.git');
    const stagingRoot = path.join(refreshRoot, 'snapshot');
    const initialFormat: GitObjectFormat = fixed && requestedRef.length === 64 ? 'sha256' : 'sha1';
    const observe = fullRef && options.preferRemoteObservation === true;
    if (!observe) await initializeObjects({ objectsDir, objectFormat: initialFormat, env, deadline });
    // ls-remote accepts an explicit git-dir even before init. Use the same
    // path for rewrite, advertisement and fetch, never the caller's repo.
    const transportContext = { gitDir: objectsDir, configuredTransport: source.url, env, deadline };
    effectiveTransport = await resolveEffectiveGitUrl(transportContext);
    const local = fullRef ? await readLocalGitTransport(effectiveTransport, env, deadline) : undefined;
    const bundleTag = fullRef && requestedRef.startsWith('refs/tags/') && local?.bundleHeads !== undefined;
    const observeRemote = observe && !local?.bundleHeads && local?.objectFormat !== 'sha256';
    const target: GitFetchTarget = bundleTag
      ? { ...advertisedFetchTarget(resolveAdvertisedRef(requestedRef, local!.bundleHeads!)), fetchSpec: requestedRef }
      : (fullRef && !observeRemote) || fixed
        ? { fetchSpec: requestedRef, objectFormat: local?.objectFormat ?? initialFormat }
        : await resolveFetchTarget({
          gitDir: objectsDir, transport: source.url, requestedRef, env, deadline,
          debugLogger: options.debugLogger,
        });
    const fetch = async (): Promise<FetchedGitCommit> => {
      if (observe || target.objectFormat !== initialFormat) {
        if (!observe) await fs.remove(objectsDir);
        await initializeObjects({ objectsDir, objectFormat: target.objectFormat, env, deadline });
      }
      // Initialization and the intervening lock wait can change the user's
      // effective rewrite. Never fetch the observed ID from a different URL.
      if (observe && await resolveEffectiveGitUrl(transportContext) !== effectiveTransport) {
        throw new CatalogGitPolicyError('Catalog Git URL rewrite changed after observation. Run sync again.');
      }
      const result = await fetchCommit({ objectsDir, transport: source.url, ...target, env, deadline, debugLogger: options.debugLogger });
      // A peeled advertisement binds the direct ref object to the fetched
      // commit. For an unpeeled fetch, fetchCommit proves that relation itself.
      const observed = target.observation;
      return !result.resolvedRefObject && observed?.resolvedCommit === result.resolvedCommit && observed.resolvedRefObject
        ? { ...result, resolvedRefObject: observed.resolvedRefObject } : result;
    };
    // A deferred fetch uses the advertised object ID, even if the ref moves.
    const direct = fixed || (fullRef && !bundleTag && (!observeRemote
      || target.objectFormat === 'sha256' || target.observation?.resolvedRefObject !== undefined));
    let fetched = direct ? await fetch() : undefined;
    const observation = fetched ?? target.observation;
    if (!observation) throw new CatalogGitPolicyError('Catalog Git ref observation is unavailable.');
    let materializing: Promise<CatalogSourceResolution> | undefined;
    const materialize = async (): Promise<CatalogSourceResolution> => {
      try {
        throwIfAborted(deadline.signal);
        fetched ??= await fetch();
        await materializeCommit({
          objectsDir, commit: fetched.resolvedCommit, subdir: source.subdir, destination: stagingRoot, env, deadline,
        });
        const validation = await validateCatalogSnapshotTransport(stagingRoot, options.debugLogger, 'staging');
        throwIfAborted(deadline.signal);
        const requiredCapabilities = validation.manifest.requires.aw.capabilities ?? [];
        const support = checkAwCapabilitySupport(requiredCapabilities, IMPLEMENTED_AW_CAPABILITIES);
        if (!support.supported) {
          throw new CatalogProviderCompatibilityError({
            sourceId: source.id,
            requiredCapabilities,
            missingCapabilities: support.missing,
            availableCapabilities: IMPLEMENTED_AW_CAPABILITIES,
          });
        }
        resolution = {
          sourceId: source.id, sourceIdentity,
          logicalIdentity: await readCatalogSnapshotLogicalIdentity(stagingRoot),
          requestedRef, ...fetched, rootDir: stagingRoot,
          manifest: validation.manifest,
          manifestDigest: validation.manifestDigest,
          snapshotDigest: validation.snapshotDigest,
          transport: 'git',
          cleanup,
        };
        transportValidationCache.set(resolution, Object.freeze({ ...validation }));
        return resolution;
      } catch (error) {
        throw publicFailure(error);
      } finally {
        deadline.dispose();
      }
    };
    return {
      sourceId: source.id, sourceIdentity, requestedRef,
      ...observation,
      fixed,
      materialize() {
        if (cleaned) throw new Error('Cannot materialize cleaned Catalog Git staging.');
        return materializing ??= materialize();
      },
      cleanup,
    };
  } catch (error) {
    const failure = publicFailure(error);
    await cleanup().catch(() => undefined);
    throw failure;
  }
}
