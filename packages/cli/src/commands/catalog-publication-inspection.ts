import { realpath } from 'node:fs/promises';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import fs from 'fs-extra';
import { createOrdinaryTempDir } from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  CATALOG_MANIFEST_FILENAME,
  GENERATED_OUTPUT_MARKER_FILENAME,
  preparePublishedCatalogWorkspace,
  readCatalogWorkspaceMarker,
  readCatalogWorkspace,
  validatePublishedCatalogSnapshot,
  validatePublishedCatalogSnapshotMetadata,
  validatePublishedCatalogSnapshotTransport,
  type CatalogManifestV7Entry,
  type CatalogWorkspace,
  type CatalogWorkspaceBuildAdapter,
} from '@lesliechan721/aw-plugin-core';

import { openGitObjectBatchSession } from '../../authoring/scripts/lib/plugin-version-check.mjs';
import { bundleLocalPlugin, createCatalogRuntimeImportResolver } from '../../scripts/plugin-staging.js';
import { redactString } from '../output/redact.js';
import { sanitizeCatalogSourceErrorMessage } from '../utils/catalog-public-error.js';
import { CLI_RESERVED_IMPORTS } from '../utils/manifest.js';
import { resolveCliPackageRoot } from '../utils/paths.js';
import type { CatalogPublicationDescriptor } from './catalog-publication-journal.js';

export type { CatalogPublicationDescriptor } from './catalog-publication-journal.js';

const execFileAsync = promisify(execFile);
const INHERITED_GIT_AUTH_ENV = new Set([
  'GIT_ASKPASS',
  'GIT_HTTP_USER_AGENT',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_SSH_VARIANT',
  'GIT_SSL_CAINFO',
  'GIT_SSL_NO_VERIFY',
  'GIT_TERMINAL_PROMPT',
]);

export interface CatalogPublicationIssue {
  code: string;
  message: string;
  blocking: boolean;
}

export class CatalogPublicationInspectionError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CatalogPublicationInspectionError';
    this.code = code;
  }
}

export interface CatalogPublicationPreparation {
  temporaryRoot: string;
  repositoryRoot: string;
  archivedCatalogWorkspaceRoot: string;
  catalogWorkspaceRoot: string;
  repoRoot: string;
  sourceHead: string;
  remote: string;
  branch: string;
  branchRef: string;
  tag: string;
  tagRef: string;
  fetchUrl: string;
  pushUrl: string;
  safeFetchUrl: string;
  safePushUrl: string;
  remoteIdentityDigest: string;
  parent: string | null;
  tagAvailable: boolean;
  catalogWorkspace: CatalogWorkspace;
  prepared: {
    outputRoot: string;
    catalogVersion: string;
    channel: 'latest' | 'beta';
    pluginNames: string[];
    snapshotDigest: string;
  };
  descriptor: CatalogPublicationDescriptor;
  env: NodeJS.ProcessEnv;
}

function digest(value: string | Buffer): string {
  return `sha256:${crypto.createHash('sha256').update(value).digest('hex')}`;
}

export function sanitizedGitEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(source).filter(([key]) =>
    !key.startsWith('GIT_') || INHERITED_GIT_AUTH_ENV.has(key)));
}

function directRemoteGitEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return {
    ...sanitizedGitEnvironment(source),
    GIT_CONFIG_NOSYSTEM: '1',
    // Git for Windows maps /dev/null itself; Node's device path is not a Git path.
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

export function safeRemoteIdentity(value: string): string {
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(value)) {
    try {
      const url = new URL(value);
      url.username = '';
      url.password = '';
      url.search = '';
      url.hash = '';
      return url.toString();
    } catch {
      // Fall through to conservative display sanitization for malformed URLs.
    }
  }
  const withoutQuery = value.split(/[?#]/u, 1)[0]!;
  return withoutQuery
    .replace(/^([^/@\s:]+):([^/@\s]+)@/u, '')
    .replace(/^[^@\s]+@(?=[^:/\s]+[/:])/u, '');
}

export interface CatalogPublicationFailure {
  ok: false;
  code: string;
  message: string;
}

function sanitizeCatalogPublicationMessage(
  message: string,
  env?: NodeJS.ProcessEnv,
  sensitiveRoots?: readonly string[],
  sensitiveValues: readonly string[] = [],
): string {
  const normalized = redactString(message.replace(/[\p{Cc}\p{Cf}]+/gu, ' '));
  const withoutSensitiveValues = [...sensitiveValues]
    .filter((value) => value.length >= 4)
    .sort((left, right) => right.length - left.length)
    .reduce((output, value) => output.replaceAll(value, '[remote]'), normalized);
  const withoutRemotes = withoutSensitiveValues
    .replace(/[a-z][a-z\d+.-]*:\/\/[^\s"'<>]+/giu, '[remote]')
    .replace(/[^\s"'<>@]+@[^\s"'<>:/]+[:/][^\s"'<>]+/gu, '[remote]');
  const withoutKnownRoots = sanitizeCatalogSourceErrorMessage(
    withoutRemotes,
    env,
    sensitiveRoots,
  );
  return redactString(withoutKnownRoots).replace(
    /(?<![A-Za-z0-9._-])(?:[A-Za-z]:[\\/]|\/)(?:[^\s"'<>:]+[\\/])*[^\s"'<>:]*/gu,
    '[private-path]',
  );
}

function remoteSensitiveValues(value: string): string[] {
  const values = new Set([value]);
  if (/^[a-z][a-z\d+.-]*:\/\//iu.test(value)) {
    try {
      const url = new URL(value);
      for (const part of [url.username, url.password, url.hostname, url.pathname, url.pathname.slice(1)]) {
        if (part.length >= 4) values.add(part);
      }
    } catch {
      // The remote value is validated separately.
    }
  } else {
    const match = /^(?:([^@:/]+)@)?([^:/]+)[:/](.+)$/u.exec(value);
    for (const part of match?.slice(1) ?? []) {
      if (part && part.length >= 4) values.add(part);
    }
  }
  return [...values];
}

export function catalogPublicationFailure(options: {
  error: unknown;
  env?: NodeJS.ProcessEnv;
  sensitiveRoots?: readonly string[];
}): CatalogPublicationFailure {
  const original = options.error instanceof Error
    ? options.error.message
    : String(options.error);
  const message = sanitizeCatalogPublicationMessage(
    original,
    options.env,
    options.sensitiveRoots,
  );
  return {
    ok: false,
    code: options.error instanceof CatalogPublicationInspectionError
      ? options.error.code
      : 'catalogPublicationFailed',
    message,
  };
}

function assertSafeRemoteUrl(value: string, options: { allowCredentials?: boolean } = {}): string {
  if (value.trim() === '' || value !== value.trim() || /[\s\p{Cc}]/u.test(value) || value.startsWith('-')) {
    throw new CatalogPublicationInspectionError('remoteInvalid', 'Catalog remote URL is unsafe.');
  }
  if (!options.allowCredentials && /^[a-z][a-z\d+.-]*:\/\/[^/\s?#]*@/iu.test(value)) {
    throw new CatalogPublicationInspectionError(
      'remoteInvalid',
      'Catalog remote URL must not contain embedded credentials.',
    );
  }
  return value;
}

function assertSafeRemoteName(value: string): string {
  if (value === '' || value !== value.trim() || value.startsWith('-') || /[\s\p{Cc}]/u.test(value)) {
    throw new CatalogPublicationInspectionError('remoteInvalid', 'Catalog remote name is unsafe.');
  }
  return value;
}

function assertSafeBranchValue(value: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/u.test(value)) {
    throw new CatalogPublicationInspectionError('branchInvalid', 'Invalid Catalog publication branch name.');
  }
  return value;
}

export async function publicationGit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  code: string,
  label: string,
  sensitiveValues: readonly string[] = [],
): Promise<string> {
  try {
    // Keep maintenance in the foreground before callers remove temporary repositories.
    // Pending repositories and verification trees can exceed Windows MAX_PATH.
    const result = await execFileAsync('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.longpaths=true',
      '-c', 'gc.autoDetach=false', '-c', 'maintenance.autoDetach=false', ...args,
    ], {
      cwd,
      env,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    return result.stdout.trim();
  } catch (error) {
    const failure = error as { code?: unknown; message?: unknown; stderr?: unknown };
    const status = typeof failure.code === 'number' && Number.isSafeInteger(failure.code)
      ? `exited with code ${failure.code}`
      : typeof failure.code === 'string' && /^[A-Z0-9_]+$/u.test(failure.code)
        ? `failed with code ${failure.code}`
        : 'failed';
    const rawDetails = typeof failure.stderr === 'string' && failure.stderr.trim() !== ''
      ? failure.stderr
      : typeof failure.message === 'string'
        ? failure.message
        : '';
    const details = sanitizeCatalogPublicationMessage(rawDetails, env, [cwd], sensitiveValues)
      .replace(/\s+/gu, ' ')
      .trim();
    throw new CatalogPublicationInspectionError(
      code,
      `${label} Git ${status}${details ? `: ${details.slice(0, 2_000)}` : '.'}`,
      { cause: error },
    );
  }
}

export async function publicationGitExit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  try {
    await execFileAsync('git', [
      '-c', 'core.hooksPath=/dev/null', '-c', 'core.longpaths=true',
      '-c', 'gc.autoDetach=false', '-c', 'maintenance.autoDetach=false', ...args,
    ], {
      cwd,
      env,
      encoding: 'utf8',
    });
    return true;
  } catch {
    return false;
  }
}

export function parseRemoteRefs(output: string): Map<string, string> {
  return new Map(output.split('\n').filter(Boolean).map((line) => {
    const [objectId, ref] = line.split(/\s+/u);
    return [ref!, objectId!];
  }));
}

export async function materializeSourceHead(options: {
  repoRoot: string;
  sourceHead: string;
  outputRoot: string;
  temporaryRoot: string;
  env: NodeJS.ProcessEnv;
}): Promise<void> {
  const archivePath = path.join(options.temporaryRoot, 'source-head.tar');
  await fs.ensureDir(options.outputRoot);
  await publicationGit(options.repoRoot, [
    '-c', 'core.autocrlf=false', '-c', 'core.eol=lf',
    'archive', '--format=tar', `--output=${archivePath}`, options.sourceHead,
  ], options.env, 'sourceArchiveFailed', 'Could not archive the committed source HEAD.');
  const tarEnv = { ...options.env };
  delete tarEnv.TAR_OPTIONS;
  try {
    await execFileAsync('tar', [
      '-xf', path.relative(options.temporaryRoot, archivePath),
      '-C', path.relative(options.temporaryRoot, options.outputRoot),
    ], {
      cwd: options.temporaryRoot,
      env: tarEnv,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    throw new CatalogPublicationInspectionError(
      'sourceArchiveFailed',
      'Could not materialize the committed source HEAD.',
      { cause: error },
    );
  } finally {
    await fs.remove(archivePath);
  }
}

interface CatalogPublicationPluginValidationTarget {
  plugin: CatalogWorkspace['plugins'][number];
  builtBundle?: string;
}

class CatalogBranchVersionOccupiedError extends Error {
  constructor(readonly catalogVersion: string) {
    super(`Remote Catalog branch already contains version ${catalogVersion} without its journal. Increase the Catalog version.`);
    this.name = 'CatalogBranchVersionOccupiedError';
  }
}

async function runBatchPluginValidator(
  validator: string,
  workspaceRoot: string,
  targets: ReadonlyArray<{ pluginDir: string; builtBundle?: string }>,
  env: NodeJS.ProcessEnv,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      validator,
      '--workspace-root', workspaceRoot,
      '--json',
      '--batch-stdin',
      '--summary',
    ], {
      cwd: workspaceRoot,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const maxBuffer = 16 * 1024 * 1024;
    let settled = false;
    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    child.stdout.on('data', (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        child.kill();
        finishError(new Error('Plugin validator stdout exceeded maxBuffer.'));
        return;
      }
      stdoutChunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > maxBuffer) {
        child.kill();
        finishError(new Error('Plugin validator stderr exceeded maxBuffer.'));
        return;
      }
      stderrChunks.push(chunk);
    });
    child.stdin.on('error', () => {
      // Ignore EPIPE when the validator exits early on an input error; close handler reports exit status.
    });
    child.once('error', (error) => finishError(error));
    child.once('close', (code, signal) => {
      if (settled) return;
      settled = true;
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0 && signal === null) {
        resolve({ stdout, stderr });
        return;
      }
      reject(Object.assign(
        new Error(`Plugin validator exited with ${signal ? `signal ${signal}` : `code ${code}`}.`),
        { code, signal, stdout, stderr },
      ));
    });
    child.stdin.end(JSON.stringify(targets));
  });
}

async function validateCatalogPublicationPlugins(
  targets: readonly CatalogPublicationPluginValidationTarget[],
  workspaceRoot: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  if (targets.length === 0) return;
  const validator = path.join(resolveCliPackageRoot(), 'dist', 'authoring', 'scripts', 'validate-plugin.mjs');
  const payload = targets.map(({ plugin, builtBundle }) => ({
    pluginDir: plugin.rootDir,
    ...(builtBundle ? { builtBundle } : {}),
  }));
  try {
    const { stdout } = await runBatchPluginValidator(validator, workspaceRoot, payload, env);
    const parsed = JSON.parse(stdout) as { ok?: unknown; results?: unknown } | null;
    if (
      parsed?.ok !== true
      || !Array.isArray(parsed.results)
      || parsed.results.length !== targets.length
      || !parsed.results.every((entry) => typeof entry === 'object' && entry !== null && (entry as { ok?: unknown }).ok === true)
    ) {
      throw Object.assign(new Error('Plugin validator returned an incomplete batch result.'), { stdout });
    }
  } catch (error) {
    let details = '';
    let failingTarget: CatalogPublicationPluginValidationTarget | null = targets.length === 1 ? targets[0]! : null;
    const allSanitizeRoots = [
      workspaceRoot,
      ...targets.flatMap((target) => (target.builtBundle ? [target.builtBundle] : [])),
    ];
    if (typeof error === 'object' && error !== null && 'stdout' in error && typeof error.stdout === 'string') {
      try {
        const result = JSON.parse(error.stdout) as {
          failedIndex?: unknown;
          results?: Array<{ index?: unknown; ok?: unknown; errors?: unknown }>;
          errors?: unknown;
        } | null;
        const failedResult = Array.isArray(result?.results)
          ? (
              typeof result.failedIndex === 'number'
                ? result.results.find((entry) => entry.index === result.failedIndex)
                : undefined
            ) ?? result.results.find((entry) => entry.ok === false)
          : undefined;
        const candidateIndex = typeof failedResult?.index === 'number'
          ? failedResult.index
          : typeof result?.failedIndex === 'number'
            ? result.failedIndex
            : -1;
        if (Number.isInteger(candidateIndex) && candidateIndex >= 0 && candidateIndex < targets.length) {
          failingTarget = targets[candidateIndex]!;
        }
        const errorList = Array.isArray(failedResult?.errors)
          ? failedResult.errors
          : Array.isArray(result?.errors)
            ? result.errors
            : null;
        if (errorList) {
          details = sanitizeCatalogPublicationMessage(
            errorList.filter((entry) => typeof entry === 'string' && entry.trim()).join('; '),
            env,
            failingTarget?.builtBundle ? [workspaceRoot, failingTarget.builtBundle] : allSanitizeRoots,
          );
        }
      } catch {
        // Keep the failure bounded without attributing an unparseable batch error to an unrelated plugin.
      }
    }
    if (failingTarget) {
      const phase = failingTarget.builtBundle ? 'built bundle' : 'public source';
      throw new CatalogPublicationInspectionError(
        'pluginValidationFailed',
        `Plugin ${failingTarget.plugin.manifest.name} failed ${phase} validation before Catalog publication${details ? `: ${details}` : '.'}`,
      );
    }
    const phase = targets.some((target) => Boolean(target.builtBundle)) ? 'built bundle' : 'public source';
    throw new CatalogPublicationInspectionError(
      'pluginValidationFailed',
      `Catalog plugins failed ${phase} validation before Catalog publication${details ? `: ${details}` : '.'}`,
    );
  }
}

const publicationBuildAdapter: CatalogWorkspaceBuildAdapter = {
  async build(options) {
    await bundleLocalPlugin(options.plugin, options.outputRoot, {
      buildMode: 'staging',
      runtimeResolver: createCatalogRuntimeImportResolver(options.plugins),
    });
  },
};

function inspectionError(code: string, error: unknown): CatalogPublicationInspectionError {
  if (error instanceof CatalogPublicationInspectionError) return error;
  return new CatalogPublicationInspectionError(code, error instanceof Error ? error.message : String(error), {
    cause: error,
  });
}

async function validatePublishedCatalogSnapshotForWorkspace(
  snapshotRoot: string,
  workspaceIdentity: string,
): Promise<Awaited<ReturnType<typeof validatePublishedCatalogSnapshot>>> {
  try {
    const validation = await validatePublishedCatalogSnapshotTransport(snapshotRoot);
    const markerPath = path.join(snapshotRoot, GENERATED_OUTPUT_MARKER_FILENAME);
    const markerStats = await fs.lstat(markerPath).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!markerStats?.isFile() || markerStats.isSymbolicLink()) {
      throw new Error('Published Catalog snapshot marker must be a regular local file.');
    }
    const marker = await fs.readJson(markerPath) as Record<string, unknown>;
    if (marker.workspaceIdentity !== workspaceIdentity) {
      throw new Error('Published Catalog snapshot belongs to a different Workspace identity.');
    }
    return validation;
  } catch (error) {
    throw inspectionError('remoteSnapshotInvalid', error);
  }
}

const CATALOG_HISTORY_METADATA_FILES = [
  GENERATED_OUTPUT_MARKER_FILENAME,
  CATALOG_MANIFEST_FILENAME,
] as const;
const CATALOG_HISTORY_METADATA_TARGETS = CATALOG_HISTORY_METADATA_FILES.map((name) => ({
  name,
  bytes: Buffer.from(name, 'ascii'),
}));
const CATALOG_HISTORY_GIT_BATCH_ARGS = [
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.longpaths=true',
  '-c', 'gc.autoDetach=false',
  '-c', 'maintenance.autoDetach=false',
] as const;

function parseGitTreeRootEntries(
  treeBuffer: Buffer,
  hashByteLength: number,
): Map<string, { mode: string; objectId: string }> {
  const entries = new Map<string, { mode: string; objectId: string }>();
  let offset = 0;
  while (offset < treeBuffer.length) {
    const spaceIndex = treeBuffer.indexOf(0x20, offset);
    if (spaceIndex <= offset) {
      throw new Error('Git tree entry is missing a mode separator.');
    }
    const mode = treeBuffer.subarray(offset, spaceIndex).toString('ascii');
    if (!/^[0-7]+$/u.test(mode)) {
      throw new Error('Git tree entry has an invalid mode.');
    }
    const nulIndex = treeBuffer.indexOf(0x00, spaceIndex + 1);
    if (nulIndex <= spaceIndex + 1) {
      throw new Error('Git tree entry is missing a file name.');
    }
    const nameBytes = treeBuffer.subarray(spaceIndex + 1, nulIndex);
    const hashStart = nulIndex + 1;
    const hashEnd = hashStart + hashByteLength;
    if (hashEnd > treeBuffer.length) {
      throw new Error('Git tree entry is truncated.');
    }
    const matchedTarget = CATALOG_HISTORY_METADATA_TARGETS.find((target) => nameBytes.equals(target.bytes));
    if (matchedTarget) {
      if (entries.has(matchedTarget.name)) {
        throw new Error(`Git tree contains duplicate entry ${JSON.stringify(matchedTarget.name)}.`);
      }
      entries.set(matchedTarget.name, {
        mode,
        objectId: treeBuffer.subarray(hashStart, hashEnd).toString('hex'),
      });
    }
    offset = hashEnd;
  }
  return entries;
}

function formatCatalogHistoryBatchError(
  error: unknown,
  env: NodeJS.ProcessEnv,
  repositoryRoot: string,
): CatalogPublicationInspectionError {
  const details = sanitizeCatalogPublicationMessage(
    error instanceof Error ? error.message : String(error),
    env,
    [repositoryRoot],
  ).replace(/\s+/gu, ' ').trim();
  return new CatalogPublicationInspectionError(
    'remoteBranchInvalid',
    `Could not read published Catalog history.${details ? ` ${details.slice(0, 2_000)}` : ''}`,
    { cause: error },
  );
}

async function withCatalogHistoryMetadataReader<T>(
  options: {
    repositoryRoot: string;
    outputRoot: string;
    workspaceIdentity: string;
    env: NodeJS.ProcessEnv;
  },
  run: (
    readCommit: (commit: string) => Promise<Awaited<ReturnType<typeof validatePublishedCatalogSnapshotMetadata>>>,
  ) => Promise<T>,
): Promise<T> {
  await fs.ensureDir(options.outputRoot);
  const session = openGitObjectBatchSession(options.repositoryRoot, {
    env: options.env,
    argsPrefix: CATALOG_HISTORY_GIT_BATCH_ARGS,
  });
  let completed = false;
  try {
    const readCommit = async (
      commit: string,
    ): Promise<Awaited<ReturnType<typeof validatePublishedCatalogSnapshotMetadata>>> => {
      const treeSpec = `${commit}^{tree}`;
      let trees: Map<string, { objectId: string; type: 'blob' | 'tree'; content: Buffer }>;
      try {
        trees = await session.readObjects([treeSpec], 'tree');
      } catch (error) {
        throw formatCatalogHistoryBatchError(error, options.env, options.repositoryRoot);
      }
      const tree = trees.get(treeSpec);
      if (!tree) {
        throw formatCatalogHistoryBatchError(
          new Error(`Git tree for commit ${commit} was not returned.`),
          options.env,
          options.repositoryRoot,
        );
      }
      let entries: Map<string, { mode: string; objectId: string }>;
      try {
        entries = parseGitTreeRootEntries(tree.content, tree.objectId.length / 2);
      } catch (error) {
        throw formatCatalogHistoryBatchError(error, options.env, options.repositoryRoot);
      }
      const regularEntries: Array<{ relative: string; objectId: string }> = [];
      for (const relative of CATALOG_HISTORY_METADATA_FILES) {
        const entry = entries.get(relative);
        if (!entry || (entry.mode !== '100644' && entry.mode !== '100755')) {
          throw new CatalogPublicationInspectionError(
            'remoteSnapshotInvalid',
            'Published Catalog history metadata must contain regular files.',
          );
        }
        regularEntries.push({ relative, objectId: entry.objectId });
      }
      let blobs: Map<string, { objectId: string; type: 'blob' | 'tree'; content: Buffer }>;
      try {
        blobs = await session.readObjects(regularEntries.map((entry) => entry.objectId), 'blob');
      } catch (error) {
        throw formatCatalogHistoryBatchError(error, options.env, options.repositoryRoot);
      }
      await Promise.all(regularEntries.map(({ relative, objectId }) => {
        const blob = blobs.get(objectId);
        if (!blob) {
          throw formatCatalogHistoryBatchError(
            new Error(`Git blob ${objectId} was not returned.`),
            options.env,
            options.repositoryRoot,
          );
        }
        return fs.writeFile(path.join(options.outputRoot, relative), blob.content);
      }));
      try {
        const validated = await validatePublishedCatalogSnapshotMetadata(options.outputRoot);
        if (validated.workspaceIdentity !== options.workspaceIdentity) {
          throw new Error('Published Catalog snapshot belongs to a different Workspace identity.');
        }
        return validated;
      } catch (error) {
        throw inspectionError('remoteSnapshotInvalid', error);
      }
    };
    const result = await run(readCommit);
    completed = true;
    return result;
  } finally {
    if (completed) {
      try {
        await session.close();
      } catch (error) {
        throw formatCatalogHistoryBatchError(error, options.env, options.repositoryRoot);
      }
    } else {
      await session.close({ abort: true });
    }
  }
}

async function findPreviousPluginEntriesInFirstParentHistory(options: {
  repositoryRoot: string;
  tipCommit: string;
  pluginNames: readonly string[];
  workspaceIdentity: string;
  temporaryRoot: string;
  env: NodeJS.ProcessEnv;
}): Promise<CatalogManifestV7Entry[]> {
  const missing = new Set(options.pluginNames);
  if (missing.size === 0) return [];
  const commits = (await publicationGit(options.repositoryRoot, [
    'rev-list', '--first-parent', options.tipCommit,
  ], options.env, 'remoteBranchInvalid', 'Could not inspect published Catalog history.'))
    .split('\n')
    .filter(Boolean);
  if (commits[0] !== options.tipCommit) {
    throw new CatalogPublicationInspectionError(
      'remoteBranchInvalid',
      'Could not inspect published Catalog history.',
    );
  }
  const ancestors = commits.slice(1);
  if (ancestors.length === 0) return [];

  const found = new Map<string, CatalogManifestV7Entry>();
  const historyRoot = path.join(options.temporaryRoot, 'history-metadata');
  await withCatalogHistoryMetadataReader({
    repositoryRoot: options.repositoryRoot,
    outputRoot: historyRoot,
    workspaceIdentity: options.workspaceIdentity,
    env: options.env,
  }, async (readCommit) => {
    for (const commit of ancestors) {
      if (missing.size === 0) break;
      const metadata = await readCommit(commit);
      for (const entry of metadata.manifest.entries) {
        if (!missing.delete(entry.name)) continue;
        found.set(entry.name, entry);
      }
    }
  });
  return options.pluginNames.flatMap((name) => {
    const entry = found.get(name);
    return entry ? [entry] : [];
  });
}

export async function prepareCatalogPublicationInspection(options: {
  workspaceRoot: string;
  remote?: string;
  remoteUrl?: string;
  branch?: string;
  officialPluginHistory?: readonly CatalogManifestV7Entry[];
  sourcePluginVersionsAtBaseline?: Readonly<Record<string, string>>;
  liveContext?: CatalogPublicationLiveContext;
  initialRemoteRefs?: ReadonlyMap<string, string>;
  rejectBranchCatalogVersion?: string;
  env: NodeJS.ProcessEnv;
}): Promise<CatalogPublicationPreparation> {
  if (options.remote !== undefined && options.remoteUrl !== undefined) {
    throw new CatalogPublicationInspectionError(
      'remoteInvalid',
      'Catalog publication accepts a configured remote name or a direct remote URL, not both.',
    );
  }
  const live = options.liveContext;
  const remote = live
    ? live.remote
    : options.remoteUrl === undefined
      ? assertSafeRemoteName(options.remote ?? 'origin')
      : 'direct';
  const branch = live ? live.branch : assertSafeBranchValue(options.branch ?? 'catalog');
  const env = live
    ? live.env
    : options.remoteUrl === undefined
      ? sanitizedGitEnvironment(options.env)
      : directRemoteGitEnvironment(options.env);
  let temporaryRoot = '';
  let fetchUrl = live?.fetchUrl ?? '';
  let pushUrl = live?.pushUrl ?? '';
  let safeFetchUrl = live?.safeFetchUrl ?? '';
  let safePushUrl = live?.safePushUrl ?? '';
  try {
    let catalogWorkspaceRoot: string;
    let repoRoot: string;
    let sourceHead: string;
    if (live) {
      catalogWorkspaceRoot = live.catalogWorkspaceRoot;
      repoRoot = live.repoRoot;
      sourceHead = live.sourceHead;
    } else {
      catalogWorkspaceRoot = await realpath(path.resolve(options.workspaceRoot));
      repoRoot = await realpath(await publicationGit(
        catalogWorkspaceRoot,
        ['rev-parse', '--show-toplevel'],
        env,
        'gitWorkspaceInvalid',
        'Catalog Workspace must be inside a real Git worktree.',
      ));
      await publicationGit(
        repoRoot,
        ['check-ref-format', '--branch', branch],
        env,
        'branchInvalid',
        'Invalid Catalog publication branch name.',
      );
      if (options.remoteUrl !== undefined) {
        fetchUrl = assertSafeRemoteUrl(options.remoteUrl);
        pushUrl = fetchUrl;
      } else {
        const configuredRemotes = (await publicationGit(
          repoRoot,
          ['remote'],
          env,
          'remoteMissing',
          'Could not inspect configured Git remotes.',
        )).split('\n').filter(Boolean);
        if (!configuredRemotes.includes(remote)) {
          throw new CatalogPublicationInspectionError(
            'remoteInvalid',
            `Git remote ${JSON.stringify(remote)} is not configured.`,
          );
        }
        fetchUrl = assertSafeRemoteUrl(await publicationGit(
          repoRoot,
          ['remote', 'get-url', remote],
          env,
          'remoteMissing',
          `Git remote ${JSON.stringify(remote)} is not configured.`,
        ), { allowCredentials: true });
        pushUrl = assertSafeRemoteUrl(await publicationGit(
          repoRoot,
          ['remote', 'get-url', '--push', remote],
          env,
          'remoteMissing',
          `Git remote ${JSON.stringify(remote)} has no push URL.`,
        ), { allowCredentials: true });
      }
      safeFetchUrl = safeRemoteIdentity(fetchUrl);
      safePushUrl = safeRemoteIdentity(pushUrl);
      sourceHead = await publicationGit(
        repoRoot,
        ['rev-parse', '--verify', 'HEAD'],
        env,
        'sourceHeadMissing',
        'Catalog Workspace Git HEAD must be committed and not unborn.',
      );
      const status = await publicationGit(repoRoot, [
        '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none',
      ], env, 'sourceStatusFailed', 'Could not inspect the source worktree.');
      if (status !== '') {
        throw new CatalogPublicationInspectionError(
          'sourceDirty',
          'Catalog publish requires the complete source Git worktree to be clean.',
        );
      }
    }
    temporaryRoot = await createOrdinaryTempDir(os.tmpdir(), 'aw-public-catalog-');
    const branchRef = `refs/heads/${branch}`;
    const pushSensitiveValues = remoteSensitiveValues(pushUrl);
    const repositoryRoot = path.join(temporaryRoot, 'repository');
    let repositoryInitialized = false;
    const ensurePublicationRepository = async (): Promise<void> => {
      if (repositoryInitialized) return;
      await fs.ensureDir(repositoryRoot);
      await publicationGit(repositoryRoot, ['init', '--quiet'], env, 'temporaryRepositoryFailed', 'Could not create the isolated publication repository.');
      await publicationGit(repositoryRoot, ['config', 'core.hooksPath', '/dev/null'], env, 'temporaryRepositoryFailed', 'Could not disable publication hooks.');
      await publicationGit(repositoryRoot, ['config', 'core.symlinks', 'true'], env, 'temporaryRepositoryFailed', 'Could not configure the isolated publication repository.');
      repositoryInitialized = true;
    };
    const fetchPreviousBranchSnapshot = async (
      workspaceIdentity: string,
    ): Promise<{ snapshotRoot: string; pluginNames: Set<string>; workspaceIdentity: string }> => {
      await publicationGit(repositoryRoot, [
        'fetch', '--quiet', '--no-tags', pushUrl, `${branchRef}:refs/aw/catalog-parent`,
      ], env, 'remoteBranchInvalid', 'Could not fetch the published Catalog branch.', pushSensitiveValues);
      const snapshotRoot = path.join(temporaryRoot, 'previous');
      await fs.emptyDir(snapshotRoot);
      await publicationGit(repositoryRoot, [
        '-c', 'core.autocrlf=false', '-c', 'core.eol=lf',
        '--work-tree', snapshotRoot, 'checkout', '--quiet', 'refs/aw/catalog-parent', '--', '.',
      ], env, 'remoteBranchInvalid', 'Could not read the published Catalog snapshot.');
      const previous = await validatePublishedCatalogSnapshotForWorkspace(
        snapshotRoot,
        workspaceIdentity,
      );
      if (
        options.rejectBranchCatalogVersion !== undefined
        && previous.manifest.catalogVersion === options.rejectBranchCatalogVersion
      ) {
        throw new CatalogBranchVersionOccupiedError(options.rejectBranchCatalogVersion);
      }
      return {
        snapshotRoot,
        pluginNames: new Set(previous.manifest.entries.map((entry) => entry.name)),
        workspaceIdentity,
      };
    };

    let prefetchedPrevious: {
      parent: string;
      snapshotRoot: string;
      pluginNames: Set<string>;
      workspaceIdentity: string;
    } | null = null;
    if (live && options.initialRemoteRefs && live.branchRef === branchRef) {
      const liveParent = options.initialRemoteRefs.get(branchRef) ?? null;
      if (liveParent) {
        await ensurePublicationRepository();
        const previous = await fetchPreviousBranchSnapshot(live.workspaceIdentity);
        prefetchedPrevious = { parent: liveParent, ...previous };
      }
    }

    const sourceRoot = path.join(temporaryRoot, 'source');
    await materializeSourceHead({ repoRoot, sourceHead, outputRoot: sourceRoot, temporaryRoot, env });
    const catalogWorkspaceRelative = path.relative(repoRoot, catalogWorkspaceRoot);
    if (
      catalogWorkspaceRelative === '..'
      || catalogWorkspaceRelative.startsWith(`..${path.sep}`)
      || path.isAbsolute(catalogWorkspaceRelative)
    ) {
      throw new CatalogPublicationInspectionError(
        'workspaceOutsideRepository',
        'Catalog Workspace must stay inside its Git worktree root.',
      );
    }
    const archivedCatalogWorkspaceRoot = path.join(sourceRoot, catalogWorkspaceRelative);
    let catalogWorkspace: CatalogWorkspace;
    try {
      catalogWorkspace = await readCatalogWorkspace(archivedCatalogWorkspaceRoot, { reservedImports: CLI_RESERVED_IMPORTS });
    } catch (error) {
      throw inspectionError('workspaceInvalid', error);
    }
    const ownerUrl = catalogWorkspace.metadata.owner.url;
    if (URL.canParse(ownerUrl) && new URL(ownerUrl).hostname === 'example.invalid') {
      throw new CatalogPublicationInspectionError(
        'catalogMetadataIncomplete',
        'Catalog owner URL still uses the example.invalid placeholder. Set plugins/marketplace-source.json owner.url before publication.',
      );
    }
    const catalogVersion = catalogWorkspace.metadata.catalog.version;
    const tag = `catalog-v${catalogVersion}`;
    if (live?.tag !== tag) {
      await publicationGit(
        repoRoot,
        ['check-ref-format', `refs/tags/${tag}`],
        env,
        'tagInvalid',
        'Invalid Catalog publication tag.',
      );
    }
    const remoteIdentityDigest = live?.remoteIdentityDigest ?? digest(JSON.stringify({ fetchUrl, pushUrl }));
    const tagRef = `refs/tags/${tag}`;
    await ensurePublicationRepository();
    const initialRefs = (options.initialRemoteRefs && live?.tag === tag && live.branchRef === branchRef)
      ? options.initialRemoteRefs
      : parseRemoteRefs(await publicationGit(repositoryRoot, [
          'ls-remote', pushUrl, branchRef, tagRef, `${tagRef}^{}`,
        ], env, 'remoteReadFailed', 'Could not inspect the Catalog publication remote.', pushSensitiveValues));
    const tagAvailable = !initialRefs.has(tagRef) && !initialRefs.has(`${tagRef}^{}`);
    const parent = initialRefs.get(branchRef) ?? null;
    let previousSnapshotRoot: string | undefined;
    let previousPluginNames: Set<string> | null = null;
    let historicalPluginEntries: CatalogManifestV7Entry[] = [];
    if (parent) {
      if (prefetchedPrevious && prefetchedPrevious.parent === parent) {
        if (prefetchedPrevious.workspaceIdentity !== catalogWorkspace.workspaceIdentity) {
          throw inspectionError(
            'remoteSnapshotInvalid',
            new Error('Published Catalog snapshot belongs to a different Workspace identity.'),
          );
        }
        previousSnapshotRoot = prefetchedPrevious.snapshotRoot;
        previousPluginNames = prefetchedPrevious.pluginNames;
      } else {
        const previous = await fetchPreviousBranchSnapshot(catalogWorkspace.workspaceIdentity);
        previousSnapshotRoot = previous.snapshotRoot;
        previousPluginNames = previous.pluginNames;
      }
    }
    await validateCatalogPublicationPlugins(
      catalogWorkspace.plugins.map((plugin) => ({ plugin })),
      catalogWorkspace.workspaceRoot,
      env,
    );
    if (parent && previousPluginNames) {
      const missingPluginNames = catalogWorkspace.plugins
        .map((plugin) => plugin.manifest.name)
        .filter((name) => !previousPluginNames.has(name));
      if (missingPluginNames.length > 0) {
        historicalPluginEntries = await findPreviousPluginEntriesInFirstParentHistory({
          repositoryRoot,
          tipCommit: parent,
          pluginNames: missingPluginNames,
          workspaceIdentity: catalogWorkspace.workspaceIdentity,
          temporaryRoot,
          env,
        });
      }
    }
    let prepared: CatalogPublicationPreparation['prepared'];
    try {
      prepared = await preparePublishedCatalogWorkspace({
        workspaceRoot: archivedCatalogWorkspaceRoot,
        sourceHead,
        previousSnapshotRoot,
        historicalPluginEntries,
        officialPluginHistory: options.officialPluginHistory,
        sourcePluginVersionsAtBaseline: options.sourcePluginVersionsAtBaseline,
        adapter: publicationBuildAdapter,
        reservedImports: CLI_RESERVED_IMPORTS,
      });
    } catch (error) {
      throw inspectionError('catalogPreparationFailed', error);
    }
    const builtBundleValidationTargets: CatalogPublicationPluginValidationTarget[] = [];
    for (const plugin of catalogWorkspace.plugins) {
      if (plugin.manifest.scripts?.node?.build
        && (plugin.manifest.scripts?.artifacts?.render || plugin.manifest.scripts?.fragments?.render)) {
        builtBundleValidationTargets.push({
          plugin,
          builtBundle: path.join(prepared.outputRoot, 'plugins', plugin.manifest.name),
        });
      }
    }
    await validateCatalogPublicationPlugins(
      builtBundleValidationTargets,
      catalogWorkspace.workspaceRoot,
      env,
    );
    const preparedHead = await publicationGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], env, 'sourceDrift', 'Could not recheck the source Git HEAD.');
    const preparedStatus = await publicationGit(repoRoot, [
      '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none',
    ], env, 'sourceDrift', 'Could not recheck the source worktree.');
    if (preparedHead !== sourceHead || preparedStatus !== '') {
      throw new CatalogPublicationInspectionError(
        'sourceDrift',
        'Source HEAD or worktree changed during Catalog preparation. Commit or clean it before publishing.',
      );
    }
    const finalRefs = parseRemoteRefs(await publicationGit(repositoryRoot, [
      'ls-remote', pushUrl, branchRef, tagRef, `${tagRef}^{}`,
    ], env, 'remoteDrift', 'Could not recheck the Catalog publication remote.', pushSensitiveValues));
    if (
      (finalRefs.get(branchRef) ?? null) !== parent
      || finalRefs.has(tagRef) !== initialRefs.has(tagRef)
      || finalRefs.has(`${tagRef}^{}`) !== initialRefs.has(`${tagRef}^{}`)
    ) {
      throw new CatalogPublicationInspectionError(
        'remoteDrift',
        'Catalog remote changed during preparation. Increase the Catalog version before publishing again.',
      );
    }
    await validatePublishedCatalogSnapshot(prepared.outputRoot);
    const descriptor: CatalogPublicationDescriptor = {
      schemaVersion: 1,
      workspaceIdentity: catalogWorkspace.workspaceIdentity,
      sourceHead,
      remote: {
        name: options.remoteUrl === undefined ? remote : null,
        identityDigest: remoteIdentityDigest,
      },
      branch,
      parent,
      tag,
      snapshotDigest: prepared.snapshotDigest,
    };
    return {
      temporaryRoot,
      repositoryRoot,
      archivedCatalogWorkspaceRoot,
      catalogWorkspaceRoot,
      repoRoot,
      sourceHead,
      remote,
      branch,
      branchRef,
      tag,
      tagRef,
      fetchUrl,
      pushUrl,
      safeFetchUrl,
      safePushUrl,
      remoteIdentityDigest,
      parent,
      tagAvailable,
      catalogWorkspace,
      prepared,
      descriptor,
      env,
    };
  } catch (error) {
    if (temporaryRoot) await fs.remove(temporaryRoot);
    let safeMessage = error instanceof Error ? error.message : String(error);
    if (temporaryRoot) safeMessage = safeMessage.replaceAll(temporaryRoot, '<temporary Catalog state>');
    if (fetchUrl) safeMessage = safeMessage.replaceAll(fetchUrl, safeFetchUrl);
    if (pushUrl) safeMessage = safeMessage.replaceAll(pushUrl, safePushUrl);
    if (error instanceof CatalogBranchVersionOccupiedError) {
      throw new Error(safeMessage);
    }
    if (error instanceof CatalogPublicationInspectionError) {
      throw new CatalogPublicationInspectionError(error.code, safeMessage, { cause: error.cause });
    }
    throw new CatalogPublicationInspectionError('catalogPreflightFailed', safeMessage, { cause: error });
  }
}

export interface CatalogPublicationLiveContext {
  catalogWorkspaceRoot: string;
  repoRoot: string;
  workspaceIdentity: string;
  catalogVersion: string;
  sourceHead: string;
  remote: string;
  remoteName: string | null;
  branch: string;
  branchRef: string;
  tag: string;
  tagRef: string;
  fetchUrl: string;
  pushUrl: string;
  safeFetchUrl: string;
  safePushUrl: string;
  remoteIdentityDigest: string;
  env: NodeJS.ProcessEnv;
}

export interface CatalogPublicationApplyContext {
  catalogWorkspaceRoot: string;
  repoRoot: string;
  workspaceIdentity: string;
  remote: string;
  branch: string;
  branchRef: string;
  fetchUrl: string;
  pushUrl: string;
  safeFetchUrl: string;
  safePushUrl: string;
  remoteIdentityDigest: string;
  env: NodeJS.ProcessEnv;
}

export async function inspectCatalogPublicationLiveContext(options: {
  workspaceRoot: string;
  remote?: string;
  remoteUrl?: string;
  branch?: string;
  verifiedRefs?: { branch?: string; tag?: string };
  env: NodeJS.ProcessEnv;
}): Promise<CatalogPublicationLiveContext> {
  if (options.remote !== undefined && options.remoteUrl !== undefined) {
    throw new CatalogPublicationInspectionError(
      'remoteInvalid',
      'Catalog publication accepts a configured remote name or a direct remote URL, not both.',
    );
  }
  const remote = options.remoteUrl === undefined
    ? assertSafeRemoteName(options.remote ?? 'origin')
    : 'direct';
  const remoteName = options.remoteUrl === undefined ? remote : null;
  const branch = assertSafeBranchValue(options.branch ?? 'catalog');
  const env = options.remoteUrl === undefined
    ? sanitizedGitEnvironment(options.env)
    : directRemoteGitEnvironment(options.env);
  let fetchUrl = '';
  let pushUrl = '';
  let safeFetchUrl = '';
  let safePushUrl = '';
  try {
    const catalogWorkspaceRoot = await realpath(path.resolve(options.workspaceRoot));
    let repoRoot: string | undefined;
    let sourceHead: string | undefined;
    try {
      const combined = await publicationGit(
        catalogWorkspaceRoot,
        ['rev-parse', '--show-toplevel', '--verify', 'HEAD'],
        env,
        'gitWorkspaceInvalid',
        'Catalog Workspace must be inside a real Git worktree.',
      );
      const lines = combined.split('\n');
      if (
        lines.length === 2
        && lines[0]!.trim() !== ''
        && /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(lines[1]!)
      ) {
        repoRoot = await realpath(lines[0]!);
        sourceHead = lines[1]!;
      }
    } catch {
      // Fall back to separate commands to preserve exact gitWorkspaceInvalid / branchInvalid / sourceHeadMissing ordering.
    }
    if (repoRoot === undefined) {
      repoRoot = await realpath(await publicationGit(
        catalogWorkspaceRoot,
        ['rev-parse', '--show-toplevel'],
        env,
        'gitWorkspaceInvalid',
        'Catalog Workspace must be inside a real Git worktree.',
      ));
    }
    if (options.verifiedRefs?.branch !== branch) {
      await publicationGit(
        repoRoot,
        ['check-ref-format', '--branch', branch],
        env,
        'branchInvalid',
        'Invalid Catalog publication branch name.',
      );
    }
    if (sourceHead === undefined) {
      sourceHead = await publicationGit(
        repoRoot,
        ['rev-parse', '--verify', 'HEAD'],
        env,
        'sourceHeadMissing',
        'Catalog Workspace Git HEAD must be committed and not unborn.',
      );
    }
    const status = await publicationGit(repoRoot, [
      '--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none',
    ], env, 'sourceStatusFailed', 'Could not inspect the source worktree.');
    if (status !== '') {
      throw new CatalogPublicationInspectionError(
        'sourceDirty',
        'Catalog publish requires the complete source Git worktree to be clean.',
      );
    }
    const catalogWorkspaceRelative = path.relative(repoRoot, catalogWorkspaceRoot);
    if (
      catalogWorkspaceRelative === '..'
      || catalogWorkspaceRelative.startsWith(`..${path.sep}`)
      || path.isAbsolute(catalogWorkspaceRelative)
    ) {
      throw new CatalogPublicationInspectionError(
        'workspaceOutsideRepository',
        'Catalog Workspace must stay inside its Git worktree root.',
      );
    }
    const catalogWorkspace = await readCatalogWorkspace(catalogWorkspaceRoot, {
      reservedImports: CLI_RESERVED_IMPORTS,
    });
    const ownerUrl = catalogWorkspace.metadata.owner.url;
    if (URL.canParse(ownerUrl) && new URL(ownerUrl).hostname === 'example.invalid') {
      throw new CatalogPublicationInspectionError(
        'catalogMetadataIncomplete',
        'Catalog owner URL still uses the example.invalid placeholder. Set plugins/marketplace-source.json owner.url before publication.',
      );
    }
    if (options.remoteUrl !== undefined) {
      fetchUrl = assertSafeRemoteUrl(options.remoteUrl);
      pushUrl = fetchUrl;
    } else {
      const configuredRemotes = (await publicationGit(
        repoRoot,
        ['remote'],
        env,
        'remoteMissing',
        'Could not inspect configured Git remotes.',
      )).split('\n').filter(Boolean);
      if (!configuredRemotes.includes(remote)) {
        throw new CatalogPublicationInspectionError(
          'remoteInvalid',
          `Git remote ${JSON.stringify(remote)} is not configured.`,
        );
      }
      fetchUrl = assertSafeRemoteUrl(await publicationGit(
        repoRoot,
        ['remote', 'get-url', remote],
        env,
        'remoteMissing',
        `Git remote ${JSON.stringify(remote)} is not configured.`,
      ), { allowCredentials: true });
      pushUrl = assertSafeRemoteUrl(await publicationGit(
        repoRoot,
        ['remote', 'get-url', '--push', remote],
        env,
        'remoteMissing',
        `Git remote ${JSON.stringify(remote)} has no push URL.`,
      ), { allowCredentials: true });
    }
    safeFetchUrl = safeRemoteIdentity(fetchUrl);
    safePushUrl = safeRemoteIdentity(pushUrl);
    const catalogVersion = catalogWorkspace.metadata.catalog.version;
    const tag = `catalog-v${catalogVersion}`;
    if (options.verifiedRefs?.tag !== tag) {
      await publicationGit(
        repoRoot,
        ['check-ref-format', `refs/tags/${tag}`],
        env,
        'tagInvalid',
        'Invalid Catalog publication tag.',
      );
    }
    return {
      catalogWorkspaceRoot,
      repoRoot,
      workspaceIdentity: catalogWorkspace.workspaceIdentity,
      catalogVersion,
      sourceHead,
      remote,
      remoteName,
      branch,
      branchRef: `refs/heads/${branch}`,
      tag,
      tagRef: `refs/tags/${tag}`,
      fetchUrl,
      pushUrl,
      safeFetchUrl,
      safePushUrl,
      remoteIdentityDigest: digest(JSON.stringify({ fetchUrl, pushUrl })),
      env,
    };
  } catch (error) {
    let safeMessage = error instanceof Error ? error.message : String(error);
    if (fetchUrl) safeMessage = safeMessage.replaceAll(fetchUrl, safeFetchUrl);
    if (pushUrl) safeMessage = safeMessage.replaceAll(pushUrl, safePushUrl);
    if (error instanceof CatalogPublicationInspectionError) {
      throw new CatalogPublicationInspectionError(error.code, safeMessage, { cause: error.cause });
    }
    throw new CatalogPublicationInspectionError('catalogInspectionFailed', safeMessage, { cause: error });
  }
}

export async function inspectCatalogPublicationApplyContext(options: {
  workspaceRoot: string;
  remote?: string;
  remoteUrl?: string;
  branch?: string;
  env: NodeJS.ProcessEnv;
}): Promise<CatalogPublicationApplyContext> {
  if (options.remote !== undefined && options.remoteUrl !== undefined) {
    throw new CatalogPublicationInspectionError(
      'remoteInvalid',
      'Catalog publication accepts a configured remote name or a direct remote URL, not both.',
    );
  }
  const remote = options.remoteUrl === undefined
    ? assertSafeRemoteName(options.remote ?? 'origin')
    : 'direct';
  const branch = assertSafeBranchValue(options.branch ?? 'catalog');
  const env = options.remoteUrl === undefined
    ? sanitizedGitEnvironment(options.env)
    : directRemoteGitEnvironment(options.env);
  let fetchUrl = '';
  let pushUrl = '';
  let safeFetchUrl = '';
  let safePushUrl = '';
  try {
    const catalogWorkspaceRoot = await realpath(path.resolve(options.workspaceRoot));
    const marker = await readCatalogWorkspaceMarker(catalogWorkspaceRoot);
    const repoRoot = await realpath(await publicationGit(
      catalogWorkspaceRoot,
      ['rev-parse', '--show-toplevel'],
      env,
      'gitWorkspaceInvalid',
      'Catalog Workspace must be inside a real Git worktree.',
    ));
    const catalogWorkspaceRelative = path.relative(repoRoot, catalogWorkspaceRoot);
    if (
      catalogWorkspaceRelative === '..'
      || catalogWorkspaceRelative.startsWith(`..${path.sep}`)
      || path.isAbsolute(catalogWorkspaceRelative)
    ) {
      throw new CatalogPublicationInspectionError(
        'workspaceOutsideRepository',
        'Catalog Workspace must stay inside its Git worktree root.',
      );
    }
    await publicationGit(
      repoRoot,
      ['check-ref-format', '--branch', branch],
      env,
      'branchInvalid',
      'Invalid Catalog publication branch name.',
    );
    if (options.remoteUrl !== undefined) {
      fetchUrl = assertSafeRemoteUrl(options.remoteUrl);
      pushUrl = fetchUrl;
    } else {
      const configuredRemotes = (await publicationGit(
        repoRoot,
        ['remote'],
        env,
        'remoteMissing',
        'Could not inspect configured Git remotes.',
      )).split('\n').filter(Boolean);
      if (!configuredRemotes.includes(remote)) {
        throw new CatalogPublicationInspectionError(
          'remoteInvalid',
          `Git remote ${JSON.stringify(remote)} is not configured.`,
        );
      }
      fetchUrl = assertSafeRemoteUrl(await publicationGit(
        repoRoot,
        ['remote', 'get-url', remote],
        env,
        'remoteMissing',
        `Git remote ${JSON.stringify(remote)} is not configured.`,
      ), { allowCredentials: true });
      pushUrl = assertSafeRemoteUrl(await publicationGit(
        repoRoot,
        ['remote', 'get-url', '--push', remote],
        env,
        'remoteMissing',
        `Git remote ${JSON.stringify(remote)} has no push URL.`,
      ), { allowCredentials: true });
    }
    safeFetchUrl = safeRemoteIdentity(fetchUrl);
    safePushUrl = safeRemoteIdentity(pushUrl);
    return {
      catalogWorkspaceRoot,
      repoRoot,
      workspaceIdentity: marker.workspaceIdentity,
      remote,
      branch,
      branchRef: `refs/heads/${branch}`,
      fetchUrl,
      pushUrl,
      safeFetchUrl,
      safePushUrl,
      remoteIdentityDigest: digest(JSON.stringify({ fetchUrl, pushUrl })),
      env,
    };
  } catch (error) {
    let safeMessage = error instanceof Error ? error.message : String(error);
    if (fetchUrl) safeMessage = safeMessage.replaceAll(fetchUrl, safeFetchUrl);
    if (pushUrl) safeMessage = safeMessage.replaceAll(pushUrl, safePushUrl);
    if (error instanceof CatalogPublicationInspectionError) {
      throw new CatalogPublicationInspectionError(error.code, safeMessage, { cause: error.cause });
    }
    throw new CatalogPublicationInspectionError('catalogInspectionFailed', safeMessage, { cause: error });
  }
}

async function resolveRemoteUrlForInspection(options: {
  workspaceRoot: string;
  remote?: string;
  remoteUrl?: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ remoteUrl: string; env: NodeJS.ProcessEnv }> {
  if (options.remote !== undefined && options.remoteUrl !== undefined) {
    throw new CatalogPublicationInspectionError(
      'remoteInvalid',
      'Catalog publication accepts a configured remote name or a direct remote URL, not both.',
    );
  }
  const env = options.remoteUrl === undefined
    ? sanitizedGitEnvironment(options.env)
    : directRemoteGitEnvironment(options.env);
  if (options.remoteUrl !== undefined) {
    return { remoteUrl: assertSafeRemoteUrl(options.remoteUrl), env };
  }
  const remote = assertSafeRemoteName(options.remote ?? 'origin');
  return {
    remoteUrl: assertSafeRemoteUrl(await publicationGit(
      options.workspaceRoot,
      ['remote', 'get-url', '--push', remote],
      env,
      'remoteMissing',
      `Git remote ${JSON.stringify(remote)} has no push URL.`,
    ), { allowCredentials: true }),
    env,
  };
}

export async function listCatalogPublicationVersions(options: {
  workspaceRoot: string;
  remote?: string;
  remoteUrl?: string;
  env: NodeJS.ProcessEnv;
}): Promise<string[]> {
  const resolved = await resolveRemoteUrlForInspection(options);
  const sensitiveValues = remoteSensitiveValues(resolved.remoteUrl);
  const temporaryRoot = await createOrdinaryTempDir(os.tmpdir(), 'aw-catalog-remote-read-');
  try {
    await publicationGit(temporaryRoot, ['init', '--quiet'], resolved.env, 'temporaryRepositoryFailed', 'Could not create the Catalog inspection repository.');
    const refs = parseRemoteRefs(await publicationGit(temporaryRoot, [
      'ls-remote', '--refs', resolved.remoteUrl, 'refs/tags/catalog-v*',
    ], resolved.env, 'remoteReadFailed', 'Could not inspect Catalog publication versions.', sensitiveValues));
    return [...refs.keys()]
      .filter((ref) => ref.startsWith('refs/tags/catalog-v'))
      .map((ref) => ref.slice('refs/tags/catalog-v'.length));
  } finally {
    await fs.remove(temporaryRoot);
  }
}

export async function readCatalogPublicationPluginHistory(options: {
  workspaceRoot: string;
  remote?: string;
  remoteUrl?: string;
  branches: readonly string[];
  env: NodeJS.ProcessEnv;
}): Promise<CatalogManifestV7Entry[]> {
  const marker = await readCatalogWorkspaceMarker(options.workspaceRoot);
  const resolved = await resolveRemoteUrlForInspection(options);
  const branchRefs = [...new Set(options.branches.map((branch) =>
    `refs/heads/${assertSafeBranchValue(branch)}`))];
  if (branchRefs.length === 0) throw new Error('Catalog Plugin history requires at least one branch.');
  const sensitiveValues = remoteSensitiveValues(resolved.remoteUrl);
  const temporaryRoot = await createOrdinaryTempDir(os.tmpdir(), 'aw-catalog-plugin-history-');
  try {
    await publicationGit(temporaryRoot, ['init', '--quiet'], resolved.env, 'temporaryRepositoryFailed', 'Could not create the Catalog history repository.');
    const refs = parseRemoteRefs(await publicationGit(temporaryRoot, [
      'ls-remote', resolved.remoteUrl, ...branchRefs,
    ], resolved.env, 'remoteReadFailed', 'Could not inspect published Catalog history.', sensitiveValues));
    const entries: CatalogManifestV7Entry[] = [];
    const presentBranches = branchRefs.flatMap((branchRef, index) => {
      const tip = refs.get(branchRef);
      return tip ? [{ branchRef, tip, localRef: `refs/aw/catalog-history-${index}` }] : [];
    });
    if (presentBranches.length > 0) {
      await publicationGit(temporaryRoot, [
        'fetch', '--quiet', '--no-tags', resolved.remoteUrl,
        ...presentBranches.map(({ branchRef, localRef }) => `${branchRef}:${localRef}`),
      ], resolved.env, 'remoteBranchInvalid', 'Could not fetch published Catalog history.', sensitiveValues);
      const fetchedTips = (await publicationGit(
        temporaryRoot,
        ['rev-parse', ...presentBranches.map(({ localRef }) => localRef)],
        resolved.env,
        'remoteBranchInvalid',
        'Could not inspect published Catalog history.',
      )).split('\n').filter(Boolean);
      if (
        fetchedTips.length !== presentBranches.length
        || presentBranches.some((entry, index) => fetchedTips[index] !== entry.tip)
      ) {
        throw new CatalogPublicationInspectionError('remoteDrift', 'Catalog history changed during inspection. Retry preparation.');
      }
      const visited = new Set<string>();
      const orderedCommits: string[] = [];
      for (const { tip } of presentBranches) {
        if (visited.has(tip)) continue;
        const commits = (await publicationGit(temporaryRoot, [
          'rev-list', '--first-parent', tip,
        ], resolved.env, 'remoteBranchInvalid', 'Could not inspect published Catalog history.')).split('\n').filter(Boolean);
        for (const commit of commits) {
          if (visited.has(commit)) continue;
          visited.add(commit);
          orderedCommits.push(commit);
        }
      }
      if (orderedCommits.length > 0) {
        const metadataRoot = path.join(temporaryRoot, 'history-metadata');
        await withCatalogHistoryMetadataReader({
          repositoryRoot: temporaryRoot,
          outputRoot: metadataRoot,
          workspaceIdentity: marker.workspaceIdentity,
          env: resolved.env,
        }, async (readCommit) => {
          for (const commit of orderedCommits) {
            const metadata = await readCommit(commit);
            entries.push(...metadata.manifest.entries);
          }
        });
      }
    }
    const finalRefs = parseRemoteRefs(await publicationGit(temporaryRoot, [
      'ls-remote', resolved.remoteUrl, ...branchRefs,
    ], resolved.env, 'remoteReadFailed', 'Could not recheck published Catalog history.', sensitiveValues));
    if (branchRefs.some((ref) => refs.get(ref) !== finalRefs.get(ref))) {
      throw new CatalogPublicationInspectionError('remoteDrift', 'Catalog history changed during inspection. Retry preparation.');
    }
    return entries;
  } finally {
    await fs.remove(temporaryRoot);
  }
}

export async function readCatalogPublicationBranchState(options: {
  workspaceRoot: string;
  remote?: string;
  remoteUrl?: string;
  branch: string;
  env: NodeJS.ProcessEnv;
}): Promise<{
  commit: string;
  version: string;
  manifest: Awaited<ReturnType<typeof validatePublishedCatalogSnapshot>>['manifest'];
  snapshotDigest: string;
} | null> {
  assertSafeBranchValue(options.branch);
  const marker = await readCatalogWorkspaceMarker(options.workspaceRoot);
  const resolved = await resolveRemoteUrlForInspection(options);
  const sensitiveValues = remoteSensitiveValues(resolved.remoteUrl);
  const temporaryRoot = await createOrdinaryTempDir(os.tmpdir(), 'aw-catalog-remote-read-');
  try {
    await publicationGit(options.workspaceRoot, [
      'check-ref-format', '--branch', options.branch,
    ], resolved.env, 'branchInvalid', 'Invalid Catalog publication branch name.');
    await publicationGit(temporaryRoot, ['init', '--quiet'], resolved.env, 'temporaryRepositoryFailed', 'Could not create the Catalog inspection repository.');
    const branchRef = `refs/heads/${options.branch}`;
    const refs = parseRemoteRefs(await publicationGit(temporaryRoot, [
      'ls-remote', resolved.remoteUrl, branchRef,
    ], resolved.env, 'remoteReadFailed', 'Could not inspect the Catalog publication branch.', sensitiveValues));
    const commit = refs.get(branchRef);
    if (!commit) return null;
    await publicationGit(temporaryRoot, ['config', 'core.symlinks', 'true'], resolved.env, 'temporaryRepositoryFailed', 'Could not configure the Catalog inspection repository.');
    await publicationGit(temporaryRoot, [
      'fetch', '--quiet', '--no-tags', resolved.remoteUrl, `${branchRef}:refs/aw/catalog-parent`,
    ], resolved.env, 'remoteBranchInvalid', 'Could not fetch the published Catalog branch.', sensitiveValues);
    const snapshotRoot = path.join(temporaryRoot, 'snapshot');
    await fs.ensureDir(snapshotRoot);
    await publicationGit(temporaryRoot, [
      '-c', 'core.autocrlf=false', '-c', 'core.eol=lf',
      '--work-tree', snapshotRoot, 'checkout', '--quiet', 'refs/aw/catalog-parent', '--', '.',
    ], resolved.env, 'remoteBranchInvalid', 'Could not read the published Catalog snapshot.');
    const validation = await validatePublishedCatalogSnapshotForWorkspace(
      snapshotRoot,
      marker.workspaceIdentity,
    );
    return {
      commit,
      version: validation.manifest.catalogVersion,
      manifest: validation.manifest,
      snapshotDigest: validation.snapshotDigest,
    };
  } finally {
    await fs.remove(temporaryRoot);
  }
}

export async function disposeCatalogPublicationInspection(
  preparation: Pick<CatalogPublicationPreparation, 'temporaryRoot'>,
): Promise<void> {
  await fs.remove(preparation.temporaryRoot);
}
