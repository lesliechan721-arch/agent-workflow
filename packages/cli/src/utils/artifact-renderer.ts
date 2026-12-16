import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { createOrdinaryTempDir } from '@lesliechan721/aw-plugin-core/fs-entries';
import {
  normalizeStaticPluginComponents,
  hasDeliverableInstructionAgent,
  partitionPluginComponents,
  assertPlatformRenderContext,
  resolvePlatformAgentNaming,
  selectPluginConfigProfile,
  type ComponentKind,
  type ExpectedComponentSet,
  type PlatformCapabilitiesV3,
  type PlatformRenderContextV3,
  assertNoDuplicateHookHandlers,
  type PlatformTarget,
  type PluginConfigCompiledDefinition,
  type PluginConfigReferenceContext,
  type RuntimeConfigSnapshot,
} from '@lesliechan721/aw-plugin-core/manifest';
import type { NormalizedPluginManifest, PluginArtifactRenderScriptEntry, PluginConfigSchema, PluginMeta, Scope } from '../types.js';
import type { CatalogPreparationReadScope } from './catalog-operation-context.js';
import { toPlatformCapabilitiesView } from '../platforms/capabilities.js';
import type { PluginConfigIssue, PluginConfigSource, PluginConfigStore, PluginConfigValue } from './plugin-config.js';
import { assertReadyPluginConfigStore, readPluginConfigStore, resolveEffectivePluginConfig } from './plugin-config.js';
import { realpathNative } from './state-paths.js';
import {
  checkReviewedAuthorScript, assertNoSensitiveConfigValues, buildNodeScriptInvocation, buildPluginScriptSpawnEnv,
  calculateFileDigest, collectSensitivePluginConfigValues, defaultPluginProcessRunner,
  preparePluginScriptDirectories, redactPluginScriptOutput, resolveBundledPluginFilePath,
  resolvePluginScriptTimeoutMs, summarizePluginScriptOutput,
  type PluginProcessRunner, type PluginProcessResult,
} from './plugin-scripts.js';
import { resolvePlatformComponentBatches, selectPlatformRenderConfigKeys } from './artifact-request.js';
import { artifactValueDigest, mergeExpectedComponentSets, validatePlatformComponentPlan } from './artifact-plan.js';
import { resolvePlatformComponentResources, retainComponentResources, verifyPlatformComponentResources, type VerifiedResourceClosure } from './component-resources.js';
import { createArtifactRuntimeConfigSnapshots } from './runtime-config.js';
import { bindPlatformFragments } from './component-fragment-binding.js';
import { prepareWindowsJobHelper } from './process-tree.js';
import { attachSafeOperationError, readSafeOperationError } from './safe-operation-diagnostic.js';

export type ArtifactRenderEvent = 'install' | 'refresh' | 'materialize';
export interface ResolvedArtifactRenderConfig {
  mode: 'artifact-render'; targetScope: Scope; schema?: PluginConfigSchema['fields'];
  values: Record<string, PluginConfigValue>; sources: Record<string, PluginConfigSource>;
  issues: PluginConfigIssue[]; stores: Partial<Record<Scope, PluginConfigStore>>;
  definition?: PluginConfigCompiledDefinition; referenceContext?: PluginConfigReferenceContext;
}
export interface ArtifactRendererTarget {
  noOp: boolean; entry?: PluginArtifactRenderScriptEntry; entryPath?: string; bundleRoot?: string;
  sourceManifest?: NormalizedPluginManifest; manifestPath?: string; manifestDigest?: string; rendererDigest?: string;
}
export const ARTIFACT_RENDERER_MAX_STDOUT_BYTES = 16 * 1024 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function resolveArtifactRenderConfig(options: {
  catalogReadScope?: CatalogPreparationReadScope;
  referencePlugins?: readonly PluginMeta[];
  sourceId?: string;
  sourceIdentity?: string;
  logicalIdentity?: string;
  pluginName?: string;
  manifest: NormalizedPluginManifest;
  platform?: PlatformTarget;
  scope: Scope;
  cwd: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ResolvedArtifactRenderConfig> {
  const pluginName = options.pluginName ?? options.manifest.name;
  const schema = options.manifest.config ? selectPluginConfigProfile(options.manifest.config, options.platform).fields : undefined;
  if (!schema) {
    const userStore = await readPluginConfigStore({
      sourceId: options.sourceId,
      sourceIdentity: options.sourceIdentity,
      logicalIdentity: options.logicalIdentity,
      pluginName,
      scope: 'user',
      cwd: options.cwd,
      env: options.env,
    });
    assertReadyPluginConfigStore(userStore);
    return {
      mode: 'artifact-render',
      targetScope: options.scope,
      schema: undefined,
      values: {},
      sources: {},
      issues: [],
      stores: {
        user: userStore,
      },
    };
  }

  const effective = await resolveEffectivePluginConfig({
    sourceId: options.sourceId,
    sourceIdentity: options.sourceIdentity,
    logicalIdentity: options.logicalIdentity,
    pluginName,
    manifest: options.manifest,
    platform: options.platform,
    referencePlugins: options.referencePlugins,
    catalogReadScope: options.catalogReadScope,
    targetScope: options.scope,
    cwd: options.cwd,
    env: options.env,
  });

  return {
    mode: 'artifact-render',
    targetScope: options.scope,
    schema: effective.schema,
    definition: effective.definition,
    values: effective.values,
    sources: effective.sources,
    issues: effective.issues,
    stores: effective.stores,
    referenceContext: effective.referenceContext,
  };
}

export async function resolveArtifactRendererTarget(
  plugin: PluginMeta,
): Promise<ArtifactRendererTarget> {
  const entry = plugin.manifest.scripts?.artifacts?.render;
  const bundleRoot = await realpathNative(plugin.rootDir);
  const manifestPath = await realpathNative(plugin.manifestPath);
  const manifestDigest = await calculateFileDigest(manifestPath);

  if (!entry) {
    return {
      noOp: true,
      bundleRoot,
      sourceManifest: plugin.manifest,
      manifestPath,
      manifestDigest,
    };
  }

  const entryPath = await resolveBundledPluginFilePath({
    bundleRoot,
    pluginRelativePath: entry.path,
    fieldName: 'Artifact renderer',
  });

  return {
    noOp: false,
    entry,
    entryPath,
    bundleRoot,
    sourceManifest: plugin.manifest,
    manifestPath,
    manifestDigest,
    rendererDigest: await calculateFileDigest(entryPath),
  };
}

export interface PreparedArtifactRendererResult {
  value: unknown;
  target: ArtifactRendererTarget;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/** One preparation window. Share a child only among callers with the same cancellation and runner. */
export interface PreparedArtifactRenderEntry {
  signal?: AbortSignal;
  runner?: PluginProcessRunner;
  promise: Promise<PluginProcessResult>;
  validated?: true;
}
export type PreparedArtifactRenderResults = Map<string, PreparedArtifactRenderEntry[]>;

/** A confirmed Review may hand off only settled, validated results to locked
 * preparation. The request key and runner still have to match, and the new
 * caller revalidates the surface and resources. Never join a preview child to
 * a different cancellation lifetime or share mutable entry arrays. */
export function handoffReviewedArtifactRenderResults(
  reviewed: PreparedArtifactRenderResults | undefined, signal?: AbortSignal,
): PreparedArtifactRenderResults {
  const results: PreparedArtifactRenderResults = new Map();
  for (const [key, entries] of reviewed ?? []) {
    const validated = entries.filter((entry) => entry.validated);
    // If different lifetimes produced distinct candidates for the same
    // runner/request, do not guess which one was reviewed.
    const selected = validated.filter((entry) => entry.signal === signal
      || validated.every((other) => other === entry || other.runner !== entry.runner));
    if (selected.length) results.set(key, selected.map((entry) => ({ ...entry, signal })));
  }
  return results;
}

/** One process boundary for all surfaces. Surface owners validate their response schema. */
export async function runPreparedArtifactRenderer(options: {
  plugin: PluginMeta; context: unknown; sensitiveValues: readonly string[]; cwd: string;
  event?: ArtifactRenderEvent; commandEnv?: NodeJS.ProcessEnv; scriptTimeoutMs?: number;
  signal?: AbortSignal; runner?: PluginProcessRunner; preparedResults?: PreparedArtifactRenderResults; onScriptExecuted?: () => void;
}): Promise<PreparedArtifactRendererResult> {
  options.signal?.throwIfAborted();
  if (!isRecord(options.context) || (options.context.scope !== 'user' && options.context.scope !== 'project')) {
    throw new Error('artifactRendererContextInvalid: A prepared context must contain its render scope.');
  }
  const target = await resolveArtifactRendererTarget(options.plugin);
  if (target.noOp) throw new Error(`Plugin "${options.plugin.manifest.name}" does not declare scripts.artifacts.render.`);
  const context = options.context;
  const scope = options.context.scope;
  const commandEnv = { ...(options.commandEnv ?? process.env) };
  const timeoutMs = resolvePluginScriptTimeoutMs({ cliTimeoutMs: options.scriptTimeoutMs });
  const invocationFor = (tempDir: string) => {
    const isolatedHomes = { awHome: path.join(tempDir, 'aw-home'), codexHome: path.join(tempDir, 'codex-home'),
      claudeHome: path.join(tempDir, 'claude-home') };
    const platform = typeof context.platform === 'string' ? context.platform as PlatformTarget : undefined;
    const env = buildPluginScriptSpawnEnv({ commandEnv, contextPath: path.join(tempDir, 'context.json'),
      tempDir, isolatedHomes, plugin: options.plugin.manifest, event: options.event ?? 'materialize',
      platform, scope, bundleRoot: target.bundleRoot! });
    env.AW_PLUGIN_SURFACE = typeof context.surface === 'string' ? context.surface : 'managed-commands';
    return { isolatedHomes, invocation: buildNodeScriptInvocation({ entryPath: target.entryPath!, cwd: options.cwd,
      env, args: target.entry!.args }) };
  };
  // Bind the actual child environment, not the caller's unused HOME/AW_HOME/etc.
  // Private paths are per invocation and never eligible output resources.
  const preparationKey = options.preparedResults ? artifactValueDigest({
    context, manifestDigest: target.manifestDigest, rendererDigest: target.rendererDigest,
    sourceIdentity: options.plugin.sourceIdentity, logicalIdentity: options.plugin.catalogLogicalIdentity,
    invocation: invocationFor(path.join(os.tmpdir(), 'aw-plugin-artifact-render-request')).invocation,
    timeoutMs, sensitiveValues: options.sensitiveValues,
  }) : undefined;
  const run = async (): Promise<PluginProcessResult> => {
    checkReviewedAuthorScript(options.preparedResults, options.plugin, String(context.platform), scope);
    const tempDir = await createOrdinaryTempDir(os.tmpdir(), 'aw-plugin-artifact-render-');
    try {
      const { isolatedHomes, invocation } = invocationFor(tempDir);
      const contextPath = invocation.env.AW_PLUGIN_CONTEXT!;
      await fs.writeJson(contextPath, context, { spaces: 2 });
      await fs.chmod(contextPath, 0o600).catch(() => undefined);
      await preparePluginScriptDirectories(tempDir);
      if (process.platform === 'win32') await prepareWindowsJobHelper();
      for (const location of Object.values(isolatedHomes)) await fs.ensureDir(location);
      options.signal?.throwIfAborted();
      const runOptions = { timeoutMs, maxStdoutBytes: ARTIFACT_RENDERER_MAX_STDOUT_BYTES,
        ...(options.signal ? { signal: options.signal } : {}) };
      try {
        return await (options.runner ? options.runner.run(invocation, runOptions)
          : defaultPluginProcessRunner.run(invocation, { ...runOptions, sensitiveValues: options.sensitiveValues }));
      } finally { options.onScriptExecuted?.(); }
    } finally { await fs.remove(tempDir); }
  };
  let entries = preparationKey ? options.preparedResults!.get(preparationKey) : undefined;
  const existing = entries?.find((entry) => entry.signal === options.signal && entry.runner === options.runner);
  const pending: PreparedArtifactRenderEntry = existing ?? { signal: options.signal, runner: options.runner, promise: run() };
  if (preparationKey && !existing) {
    if (!entries) { entries = []; options.preparedResults!.set(preparationKey, entries); }
    entries.push(pending);
  }
  try {
    const result = await pending.promise;
    options.signal?.throwIfAborted();
    const summary = (text: string): string => summarizePluginScriptOutput(text, options.sensitiveValues) || '<empty>';
    const stdout = summary(result.stdout);
    const stderr = summary(result.stderr);
    if (result.stdoutTruncated || Buffer.byteLength(result.stdout, 'utf8') > ARTIFACT_RENDERER_MAX_STDOUT_BYTES) throw new Error('artifactRendererOutputTooLarge: Artifact renderer JSON exceeds the 16 MiB limit.');
    if (result.timedOut) throw new Error(`Artifact renderer timed out after ${timeoutMs} ms. stderr: ${stderr}`);
    if (result.exitCode !== 0 || result.signal !== null) throw new Error(`Artifact renderer failed with exit code ${result.exitCode}. stderr: ${stderr}`);
    let value: unknown;
    try { value = JSON.parse(result.stdout.trim()); }
    catch { throw new Error(`Artifact renderer must write JSON to stdout. stdout: ${stdout}. stderr: ${stderr}`); }
    assertNoSensitiveConfigValues(value, options.sensitiveValues,
      'artifactRendererSensitiveConfigExposed: Artifact renderer output contains sensitive config.');
    // Only a settled, validated child result can be handed to locked Review
    // preparation; ordinary sharing still requires equal runner and signal.
    pending.validated = true;
    // This cache is scoped to one operation. Every consumer still validates its surface and resources.
    return { value, target, exitCode: result.exitCode, signal: result.signal, stdout, stderr, timedOut: result.timedOut };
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
    const failure = new Error(redacted, { cause: error });
    if (error instanceof Error) failure.name = error.name;
    const diagnostic = readSafeOperationError(error);
    throw diagnostic ? attachSafeOperationError(failure, diagnostic) : failure;
  }
}

export interface PlatformComponentPreparationEvidence {
  manifestDigest: string;
  rendererDigest?: string;
  configDigest: string;
  capabilitiesDigest: string;
  resourceDigest: string;
  renderInputDigest: string;
}
export interface PreparedPlatformComponents {
  expected: ExpectedComponentSet;
  resources: VerifiedResourceClosure;
  evidence: PlatformComponentPreparationEvidence;
  runtimeConfigSnapshots: Record<string, RuntimeConfigSnapshot>;
  empty: 'intentional' | 'unmet' | null;
}

export async function preparePlatformComponents(options: {
  plugin: PluginMeta; platform: PlatformTarget; renderScope: Scope; kinds: readonly ComponentKind[];
  capabilities: PlatformCapabilitiesV3; config: ResolvedArtifactRenderConfig; cwd: string;
  staticResourceRoot?: string; previousComponents?: PlatformRenderContextV3['previousComponents'];
  hasInstructionAgentRecipients?: boolean;
  referencePlugins?: readonly PluginMeta[]; catalogReadScope?: CatalogPreparationReadScope;
  changedConfigKeys?: string[]; commandEnv?: NodeJS.ProcessEnv; scriptTimeoutMs?: number;
  signal?: AbortSignal; runner?: PluginProcessRunner; preparedResults?: PreparedArtifactRenderResults; onScriptExecuted?: () => void;
}): Promise<PreparedPlatformComponents> {
  options.signal?.throwIfAborted();
  if (options.capabilities.platform !== options.platform || options.capabilities.scope !== options.renderScope
    || options.config.targetScope !== options.renderScope) throw new Error('componentRenderUnitMismatch: Config and capability scope must match the render unit.');
  const target = await resolveArtifactRendererTarget(options.plugin);
  const sensitiveValues = collectSensitivePluginConfigValues(options.plugin.manifest, options.config.values, options.platform);
  let allSensitiveValues = sensitiveValues;
  try {
    const capabilities = toPlatformCapabilitiesView(options.capabilities);
    const resources = await resolvePlatformComponentResources(options.plugin);
    const staticSet = await normalizeStaticPluginComponents({
      pluginRoot: options.plugin.rootDir, staticResourceRoot: options.staticResourceRoot, manifest: options.plugin.manifest, platform: options.platform,
      capabilities, allowedOutputKinds: options.kinds, deferPartition: true,
    });
    const sets: ExpectedComponentSet[] = [staticSet];
    // Dynamic and static roles share a render scope. Grok supplements can also target a prepared role package.
    const hasStaticRecipients = hasDeliverableInstructionAgent(staticSet.components, capabilities);
    const contexts: PlatformRenderContextV3[] = [];
    for (const { allowedOutputKinds, config } of resolvePlatformComponentBatches({ ...options, manifest: options.plugin.manifest })) {
      const keys = options.plugin.manifest.artifacts!.configKeys;
      if (config.issues.length) throw new Error(`Invalid AW config for ${options.plugin.manifest.name}: ${config.issues.map((issue) => issue.path.field).join(', ')}.`);
      const plugin = { pluginId: options.plugin.pluginId ?? `${options.plugin.sourceId ?? 'authoring'}/${options.plugin.manifest.name}`,
        name: options.plugin.manifest.name, version: options.plugin.manifest.version };
      const context: PlatformRenderContextV3 = {
        schemaVersion: 3, surface: 'agent-plugin', platform: options.platform, scope: options.renderScope,
        plugin, agentNaming: resolvePlatformAgentNaming(options.platform, plugin),
        config, changedConfigKeys: (options.changedConfigKeys ?? []).filter((key) => Object.hasOwn(config.sources, key)),
        allowedOutputKinds, platformCapabilities: capabilities, resources,
        previousComponents: (options.previousComponents ?? []).filter((entry) => allowedOutputKinds.includes(entry.kind))
          .map(({ id, kind, name }) => ({ id, kind, name })),
      };
      assertPlatformRenderContext(context);
      contexts.push(context);
      const rendered = await runPreparedArtifactRenderer({ ...options, context, sensitiveValues });
      const plan = validatePlatformComponentPlan({ plan: rendered.value, platform: options.platform, scope: options.renderScope,
        allowedOutputKinds, platformCapabilities: capabilities, configKeys: keys,
        hasInstructionAgentRecipients: options.hasInstructionAgentRecipients ?? (hasStaticRecipients || undefined),
        nonSensitiveConfigKeys: selectPlatformRenderConfigKeys({ resolved: options.config, keys, nonSensitive: true }),
        resources, sourceDirs: options.plugin.manifest.artifacts?.sourceDirs,
        requiredAwCapabilities: options.plugin.manifest.requires?.aw.capabilities });
      sets.push({ components: plan.components, omitted: plan.omitted, unmet: plan.unmet,
        sources: Object.fromEntries([...plan.components, ...plan.omitted, ...plan.unmet].map((entry) => [entry.id, 'dynamic' as const])) });
    }
    const declared = mergeExpectedComponentSets(sets);
    assertNoDuplicateHookHandlers(declared.components, options.platform);
    const rawClosure = await verifyPlatformComponentResources({ plugin: options.plugin, expected: declared, resources,
      capabilities, sensitiveValues, staticResourceRoot: options.staticResourceRoot });
    const boundFragments = await bindPlatformFragments({
      plugin: options.plugin,
      platform: options.platform,
      renderScope: options.renderScope,
      capabilities,
      config: options.config,
      declared,
      closure: rawClosure,
      consumerSensitiveValues: sensitiveValues,
      referencePlugins: options.referencePlugins,
      catalogReadScope: options.catalogReadScope,
      cwd: options.cwd,
      commandEnv: options.commandEnv,
      scriptTimeoutMs: options.scriptTimeoutMs,
      signal: options.signal,
      runner: options.runner,
      preparedResults: options.preparedResults,
      onScriptExecuted: options.onScriptExecuted,
    });
    const boundDeclared = boundFragments.declared;
    const closure = boundFragments.closure;
    allSensitiveValues = boundFragments.providerSensitiveValues.length
      ? [...new Set([...sensitiveValues, ...boundFragments.providerSensitiveValues])]
      : sensitiveValues;
    // Only the exact static receipt, already matched to the verified manifest above, is metadata rather than plugin text.
    const scannedComponents = boundDeclared.components.map((component) => component.kind === 'skill' && boundDeclared.sources[component.id] === 'static'
      ? { ...component, content: { files: Object.fromEntries(Object.entries(component.content.files).filter(([file]) => file !== 'aw-plugin-requirements.json')) } }
      : component);
    assertNoSensitiveConfigValues({ ...boundDeclared, components: scannedComponents }, allSensitiveValues,
      'componentSensitiveConfigExposed: Components contain sensitive config.');
    if (boundFragments.providerSensitiveValues.length > 0) {
      for (const file of closure.files) {
        if (boundDeclared.sources[file.componentId] === 'static' && file.path === 'aw-plugin-requirements.json') continue;
        assertNoSensitiveConfigValues(
          file.bytes.toString('utf8'),
          allSensitiveValues,
          'componentSensitiveConfigExposed: Component resources contain sensitive config.',
        );
      }
      for (const bundleFile of closure.bundleFiles) {
        assertNoSensitiveConfigValues(
          bundleFile.bytes.toString('utf8'),
          allSensitiveValues,
          'componentSensitiveConfigExposed: Command resources contain sensitive config.',
        );
      }
    }
    const skillTexts = new Map(closure.files.filter(({ path }) => path === 'SKILL.md')
      .map(({ componentId, bytes }) => [componentId, bytes.toString('utf8')]));
    const partition = partitionPluginComponents(boundDeclared.components, capabilities, boundDeclared.sources, skillTexts, options.hasInstructionAgentRecipients);
    const delivered = new Set(partition.components.map(({ id }) => id));
    const rendererGaps = boundDeclared.unmet.map((gap) => {
      if (!gap.componentId || delivered.has(gap.componentId)) return gap;
      // A renderer can split Instruction audiences before AW finds that its remaining body also cannot be delivered.
      const { componentId: _, ...unlinked } = gap;
      return unlinked;
    });
    const expected = mergeExpectedComponentSets([{ ...boundDeclared, components: [], unmet: rendererGaps }, partition]);
    // Verify every declared file first. Publish command resources only for their remaining owners.
    const retained = retainComponentResources(closure, delivered);
    const runtimeConfigSnapshots = createArtifactRuntimeConfigSnapshots({
      sourceId: options.plugin.sourceId, sourceIdentity: options.plugin.sourceIdentity,
      logicalIdentity: options.plugin.catalogLogicalIdentity, manifest: options.plugin.manifest,
      platform: options.platform, scope: options.renderScope, config: options.config, components: expected.components,
    });
    const contextConfigs = contexts.map(({ allowedOutputKinds, config }) => ({ allowedOutputKinds, config }));
    const evidence: PlatformComponentPreparationEvidence = {
      manifestDigest: target.manifestDigest!, ...(target.rendererDigest ? { rendererDigest: target.rendererDigest } : {}),
      configDigest: boundFragments.fragmentEvidence.length
        ? artifactValueDigest({ contexts: contextConfigs, fragments: boundFragments.fragmentEvidence })
        : artifactValueDigest(contextConfigs),
      capabilitiesDigest: artifactValueDigest(capabilities), resourceDigest: closure.digest,
      renderInputDigest: artifactValueDigest({
        contexts, static: sets[0], manifestDigest: target.manifestDigest,
        rendererDigest: target.rendererDigest, resources: closure.digest,
        ...(boundFragments.fragmentEvidence.length ? { fragments: boundFragments.fragmentEvidence } : {}),
      }),
    };
    return { expected, resources: retained, evidence, runtimeConfigSnapshots,
      empty: expected.components.length ? null : expected.unmet.length ? 'unmet' : 'intentional' };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const redacted = redactPluginScriptOutput(message, allSensitiveValues);
    if (message === redacted) throw error;
    const failure = new Error(redacted);
    const diagnostic = readSafeOperationError(error);
    throw diagnostic ? attachSafeOperationError(failure, diagnostic) : failure;
  }
}
