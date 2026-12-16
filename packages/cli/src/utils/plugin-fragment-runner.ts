import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { createOrdinaryTempDir } from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  ARTIFACT_FRAGMENTS_TIMEOUT_DEFAULT_MS,
  ARTIFACT_FRAGMENTS_TIMEOUT_MAX_MS,
  ARTIFACT_FRAGMENTS_TIMEOUT_MIN_MS,
  type ArtifactFragmentRenderRequestV1,
  type ArtifactFragmentRenderResponseV1,
  type FragmentScriptEntry,
} from '@lesliechan721/aw-plugin-core/manifest';
import type { PluginMeta } from '../types.js';
import { artifactValueDigest } from './artifact-plan.js';
import type {
  ArtifactRenderEvent,
  PreparedArtifactRenderEntry,
  PreparedArtifactRenderResults,
} from './artifact-renderer.js';
import {
  assertNoSensitiveConfigValues,
  buildNodeScriptInvocation,
  buildPluginScriptSpawnEnv,
  calculateFileDigest,
  checkReviewedAuthorScript,
  defaultPluginProcessRunner,
  preparePluginScriptDirectories,
  redactPluginScriptOutput,
  resolveBundledPluginFilePath,
  summarizePluginScriptOutput,
  type PluginProcessResult,
  type PluginProcessRunner,
} from './plugin-scripts.js';
import { prepareWindowsJobHelper } from './process-tree.js';
import { attachSafeOperationError, readSafeOperationError } from './safe-operation-diagnostic.js';

export const ARTIFACT_FRAGMENT_MAX_STDOUT_BYTES = 4 * 1024 * 1024;
export const ARTIFACT_FRAGMENT_MAX_TEXT_BYTES = 256 * 1024;

export interface FragmentRendererTarget {
  noOp: boolean;
  entry?: FragmentScriptEntry;
  entryPath?: string;
  bundleRoot?: string;
  manifestPath?: string;
  manifestDigest?: string;
  rendererDigest?: string;
}

export interface PreparedFragmentProviderResult {
  response: ArtifactFragmentRenderResponseV1;
  target: FragmentRendererTarget;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function resolveFragmentRendererTarget(
  plugin: PluginMeta,
): Promise<FragmentRendererTarget> {
  const entry = plugin.manifest.scripts?.fragments?.render;
  const bundleRoot = await fs.realpath(plugin.rootDir);
  const manifestPath = await fs.realpath(plugin.manifestPath);
  const manifestDigest = await calculateFileDigest(manifestPath);

  if (!entry) {
    return {
      noOp: true,
      bundleRoot,
      manifestPath,
      manifestDigest,
    };
  }

  const entryPath = await resolveBundledPluginFilePath({
    bundleRoot,
    pluginRelativePath: entry.path,
    fieldName: 'Fragment renderer',
  });

  return {
    noOp: false,
    entry,
    entryPath,
    bundleRoot,
    manifestPath,
    manifestDigest,
    rendererDigest: await calculateFileDigest(entryPath),
  };
}

export function resolveFragmentScriptTimeoutMs(options: {
  cliTimeoutMs?: number;
  manifestTimeoutMs?: number;
}): number {
  const manifestTimeout = options.manifestTimeoutMs ?? ARTIFACT_FRAGMENTS_TIMEOUT_DEFAULT_MS;
  if (
    !Number.isInteger(manifestTimeout)
    || manifestTimeout < ARTIFACT_FRAGMENTS_TIMEOUT_MIN_MS
    || manifestTimeout > ARTIFACT_FRAGMENTS_TIMEOUT_MAX_MS
  ) {
    throw new Error(
      `artifactFragmentTimeoutInvalid: Fragment renderer timeout must be an integer between ${ARTIFACT_FRAGMENTS_TIMEOUT_MIN_MS} and ${ARTIFACT_FRAGMENTS_TIMEOUT_MAX_MS} ms.`,
    );
  }
  if (options.cliTimeoutMs === undefined) return manifestTimeout;
  if (!Number.isInteger(options.cliTimeoutMs) || options.cliTimeoutMs < ARTIFACT_FRAGMENTS_TIMEOUT_MIN_MS) {
    throw new Error(
      `artifactFragmentTimeoutInvalid: Fragment renderer timeout must be at least ${ARTIFACT_FRAGMENTS_TIMEOUT_MIN_MS} ms.`,
    );
  }
  return Math.min(options.cliTimeoutMs, ARTIFACT_FRAGMENTS_TIMEOUT_MAX_MS);
}

export function validateArtifactFragmentRenderResponse(
  raw: unknown,
  requestIds: readonly string[],
): ArtifactFragmentRenderResponseV1 {
  if (!isRecord(raw) || raw.schemaVersion !== 1 || !isRecord(raw.fragments)) {
    throw new Error('artifactFragmentResponseInvalid: Fragment renderer response must be a schemaVersion 1 object with a fragments map.');
  }
  const expectedKeys = new Set(requestIds);
  const actualKeys = Object.keys(raw.fragments);
  const missing = requestIds.filter((id) => !Object.hasOwn(raw.fragments as Record<string, unknown>, id));
  const extra = actualKeys.filter((id) => !expectedKeys.has(id));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `artifactFragmentResponseKeysMismatch: Fragment renderer response keys must match requested ids exactly`
      + `${missing.length ? ` (missing: ${missing.join(', ')})` : ''}`
      + `${extra.length ? ` (extra: ${extra.join(', ')})` : ''}.`,
    );
  }
  const fragments: Record<string, { text: string }> = {};
  for (const id of requestIds) {
    const entry = raw.fragments[id];
    if (!isRecord(entry) || typeof entry.text !== 'string' || Object.keys(entry).some((key) => key !== 'text')) {
      throw new Error(`artifactFragmentResponseInvalid: Fragment "${id}" must be an object with a string "text" field.`);
    }
    if (Buffer.byteLength(entry.text, 'utf8') > ARTIFACT_FRAGMENT_MAX_TEXT_BYTES) {
      throw new Error(`artifactFragmentTooLarge: Fragment "${id}" exceeds the 256 KiB UTF-8 byte limit.`);
    }
    if (entry.text.includes('{{aw.fragment')) {
      throw new Error(`artifactFragmentNestedPlaceholder: Fragment "${id}" output must not contain nested {{aw.fragment... placeholders.`);
    }
    fragments[id] = { text: entry.text };
  }
  return {
    schemaVersion: 1,
    fragments,
  };
}

export async function runPreparedFragmentProvider(options: {
  providerPlugin: PluginMeta;
  request: ArtifactFragmentRenderRequestV1;
  sensitiveValues: readonly string[];
  cwd: string;
  event?: ArtifactRenderEvent;
  commandEnv?: NodeJS.ProcessEnv;
  scriptTimeoutMs?: number;
  signal?: AbortSignal;
  runner?: PluginProcessRunner;
  preparedResults?: PreparedArtifactRenderResults;
  onScriptExecuted?: () => void;
}): Promise<PreparedFragmentProviderResult> {
  options.signal?.throwIfAborted();
  const target = await resolveFragmentRendererTarget(options.providerPlugin);
  if (target.noOp) {
    throw new Error(`artifactFragmentRendererMissing: Plugin "${options.providerPlugin.manifest.name}" does not declare scripts.fragments.render.`);
  }
  assertNoSensitiveConfigValues(
    options.request,
    options.sensitiveValues,
    'artifactFragmentSensitiveConfigExposed: Fragment request contains sensitive config.',
  );
  const commandEnv = { ...(options.commandEnv ?? process.env) };
  const timeoutMs = resolveFragmentScriptTimeoutMs({
    cliTimeoutMs: options.scriptTimeoutMs,
    manifestTimeoutMs: target.entry!.timeoutMs,
  });
  const requestJson = JSON.stringify(options.request);
  const invocationFor = (tempDir: string) => {
    const isolatedHomes = {
      awHome: path.join(tempDir, 'aw-home'),
      codexHome: path.join(tempDir, 'codex-home'),
      claudeHome: path.join(tempDir, 'claude-home'),
    };
    const env = buildPluginScriptSpawnEnv({
      commandEnv,
      contextPath: path.join(tempDir, 'request.json'),
      tempDir,
      isolatedHomes,
      plugin: options.providerPlugin.manifest,
      event: options.event ?? 'materialize',
      platform: options.request.platform,
      scope: options.request.scope,
      bundleRoot: target.bundleRoot!,
    });
    env.AW_PLUGIN_SURFACE = 'artifact-fragments';
    return {
      isolatedHomes,
      invocation: buildNodeScriptInvocation({
        entryPath: target.entryPath!,
        cwd: options.cwd,
        env,
        args: target.entry!.args,
        stdin: requestJson,
      }),
    };
  };
  const preparationKey = options.preparedResults ? artifactValueDigest({
    kind: 'artifact-fragments',
    request: options.request,
    manifestDigest: target.manifestDigest,
    rendererDigest: target.rendererDigest,
    sourceIdentity: options.providerPlugin.sourceIdentity,
    logicalIdentity: options.providerPlugin.catalogLogicalIdentity,
    invocation: invocationFor(path.join(os.tmpdir(), 'aw-plugin-fragment-render-request')).invocation,
    timeoutMs,
    sensitiveValues: options.sensitiveValues,
  }) : undefined;
  const run = async (): Promise<PluginProcessResult> => {
    checkReviewedAuthorScript(
      options.preparedResults,
      options.providerPlugin,
      options.request.platform,
      options.request.scope,
    );
    const tempDir = await createOrdinaryTempDir(os.tmpdir(), 'aw-plugin-fragment-render-');
    try {
      const { isolatedHomes, invocation } = invocationFor(tempDir);
      await preparePluginScriptDirectories(tempDir);
      if (process.platform === 'win32') await prepareWindowsJobHelper();
      for (const location of Object.values(isolatedHomes)) await fs.ensureDir(location);
      options.signal?.throwIfAborted();
      const runOptions = {
        timeoutMs,
        maxStdoutBytes: ARTIFACT_FRAGMENT_MAX_STDOUT_BYTES,
        ...(options.signal ? { signal: options.signal } : {}),
      };
      try {
        return await (options.runner
          ? options.runner.run(invocation, runOptions)
          : defaultPluginProcessRunner.run(invocation, { ...runOptions, sensitiveValues: options.sensitiveValues }));
      } finally {
        options.onScriptExecuted?.();
      }
    } finally {
      await fs.remove(tempDir);
    }
  };
  let entries = preparationKey ? options.preparedResults!.get(preparationKey) : undefined;
  const existing = entries?.find((entry) => entry.signal === options.signal && entry.runner === options.runner);
  const pending: PreparedArtifactRenderEntry = existing ?? { signal: options.signal, runner: options.runner, promise: run() };
  if (preparationKey && !existing) {
    if (!entries) {
      entries = [];
      options.preparedResults!.set(preparationKey, entries);
    }
    entries.push(pending);
  }
  try {
    const result = await pending.promise;
    options.signal?.throwIfAborted();
    const summary = (text: string): string => summarizePluginScriptOutput(text, options.sensitiveValues) || '<empty>';
    const stdout = summary(result.stdout);
    const stderr = summary(result.stderr);
    if (result.stdoutTruncated || Buffer.byteLength(result.stdout, 'utf8') > ARTIFACT_FRAGMENT_MAX_STDOUT_BYTES) {
      throw new Error('artifactFragmentOutputTooLarge: Fragment renderer JSON exceeds the 4 MiB limit.');
    }
    if (result.timedOut) {
      throw new Error(`artifactFragmentTimedOut: Fragment renderer timed out after ${timeoutMs} ms. stderr: ${stderr}`);
    }
    if (result.exitCode !== 0 || result.signal !== null) {
      throw new Error(`artifactFragmentFailed: Fragment renderer failed with exit code ${result.exitCode}. stderr: ${stderr}`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout.trim());
    } catch {
      throw new Error(`artifactFragmentResponseInvalid: Fragment renderer must write JSON to stdout. stdout: ${stdout}. stderr: ${stderr}`);
    }
    const response = validateArtifactFragmentRenderResponse(
      parsed,
      options.request.requests.map((entry) => entry.id),
    );
    assertNoSensitiveConfigValues(
      response,
      options.sensitiveValues,
      'artifactFragmentSensitiveConfigExposed: Fragment renderer output contains sensitive config.',
    );
    pending.validated = true;
    return {
      response,
      target,
      exitCode: result.exitCode,
      signal: result.signal,
      stdout,
      stderr,
      timedOut: result.timedOut,
    };
  } catch (error) {
    if (preparationKey) {
      const current = options.preparedResults!.get(preparationKey);
      if (current) {
        const idx = current.indexOf(pending);
        if (idx >= 0) current.splice(idx, 1);
        if (current.length === 0) options.preparedResults!.delete(preparationKey);
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    const redacted = redactPluginScriptOutput(message, options.sensitiveValues);
    if (redacted === message) throw error;
    const failure = new Error(redacted);
    if (error instanceof Error) failure.name = error.name;
    const diagnostic = readSafeOperationError(error);
    throw diagnostic ? attachSafeOperationError(failure, diagnostic) : failure;
  }
}
