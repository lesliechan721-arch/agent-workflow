import crypto from 'node:crypto';
import {
  getPluginConfigDependencyKeys,
  isSkillFragmentMarkdown,
  parseFragmentPlaceholders,
  replaceFragmentPlaceholders,
  scanSkillFragmentReferences,
  selectPluginConfigProfile,
  type ArtifactFragmentRenderRequestV1,
  type ExpectedComponentSet,
  type FragmentBindingDeclaration,
  type PlatformCapabilitiesV3,
  type PlatformTarget,
  type PluginConfigValue,
} from '@lesliechan721/aw-plugin-core/manifest';
import type { PluginMeta, Scope } from '../types.js';
import { artifactValueDigest } from './artifact-plan.js';
import {
  resolveArtifactRenderConfig,
  type ArtifactRenderEvent,
  type PreparedArtifactRenderResults,
  type ResolvedArtifactRenderConfig,
} from './artifact-renderer.js';
import type { CatalogPreparationReadScope } from './catalog-operation-context.js';
import type { VerifiedResourceClosure } from './component-resources.js';
import { runPreparedFragmentProvider } from './plugin-fragment-runner.js';
import {
  collectSensitivePluginConfigValues,
  type PluginProcessRunner,
} from './plugin-scripts.js';

export interface BoundFragmentEvidence {
  id: string;
  providerPluginId: string;
  providerVersion: string;
  providerManifestDigest: string;
  providerRendererDigest: string;
  providerConfigValues: Record<string, PluginConfigValue>;
  consumerConfigValues: Record<string, PluginConfigValue>;
  params?: Record<string, PluginConfigValue>;
}

export interface BoundPlatformFragments {
  declared: ExpectedComponentSet;
  closure: VerifiedResourceClosure;
  providerSensitiveValues: string[];
  fragmentEvidence: BoundFragmentEvidence[];
}

function manifestHasSensitiveFields(plugin: PluginMeta, platform: PlatformTarget): boolean {
  if (!plugin.manifest.config) return false;
  const fields = selectPluginConfigProfile(plugin.manifest.config, platform).fields;
  return Object.values(fields).some((field) => {
    if (field.sensitive) return true;
    if (field.type !== 'object') return false;
    const properties = Object.values(field.properties ?? {});
    if (properties.some((child) => Boolean(child && typeof child === 'object' && 'sensitive' in child && child.sensitive))) return true;
    return typeof field.additionalProperties === 'object' && field.additionalProperties !== null
      && 'sensitive' in field.additionalProperties && field.additionalProperties.sensitive === true;
  });
}

function samePluginSource(consumer: PluginMeta, provider: PluginMeta): boolean {
  if (consumer.sourceId !== undefined && provider.sourceId !== undefined && consumer.sourceId !== provider.sourceId) {
    return false;
  }
  if (consumer.sourceIdentity !== undefined && provider.sourceIdentity !== undefined
    && consumer.sourceIdentity !== provider.sourceIdentity) {
    return false;
  }
  return true;
}

function recomputeClosureDigest(closure: VerifiedResourceClosure): string {
  return artifactValueDigest({
    resources: closure.resources,
    commandResources: closure.commandResources,
    files: [
      ...closure.files.map((file) => ({
        componentId: file.componentId,
        path: file.path,
        digest: `sha256:${crypto.createHash('sha256').update(file.bytes).digest('hex')}`,
        mode: file.mode ?? 0o644,
      })),
      ...closure.bundleFiles.map((file) => ({
        path: file.path,
        digest: `sha256:${crypto.createHash('sha256').update(file.bytes).digest('hex')}`,
        mode: file.mode ?? 0o644,
      })),
    ],
  });
}

function selectConfigValues(
  values: Readonly<Record<string, PluginConfigValue>>,
  keys: readonly string[],
): Record<string, PluginConfigValue> {
  const output: Record<string, PluginConfigValue> = {};
  for (const key of keys) {
    if (Object.hasOwn(values, key)) {
      output[key] = values[key]!;
    }
  }
  return output;
}

function assertNoConfigIssuesForKeys(
  plugin: PluginMeta,
  platform: PlatformTarget,
  config: ResolvedArtifactRenderConfig,
  keys: readonly string[],
): void {
  if (keys.length === 0 || config.issues.length === 0) return;
  const relevant = plugin.manifest.config
    ? new Set(getPluginConfigDependencyKeys(selectPluginConfigProfile(plugin.manifest.config, platform), keys))
    : new Set(keys);
  const blocking = config.issues.filter((issue) => relevant.has(issue.key));
  if (blocking.length > 0) {
    throw new Error(`Invalid AW config for ${plugin.manifest.name}: ${blocking.map((issue) => issue.key).join(', ')}.`);
  }
}

export async function bindPlatformFragments(options: {
  plugin: PluginMeta;
  platform: PlatformTarget;
  renderScope: Scope;
  capabilities: PlatformCapabilitiesV3;
  config: ResolvedArtifactRenderConfig;
  declared: ExpectedComponentSet;
  closure: VerifiedResourceClosure;
  consumerSensitiveValues: readonly string[];
  referencePlugins?: readonly PluginMeta[];
  catalogReadScope?: CatalogPreparationReadScope;
  cwd: string;
  event?: ArtifactRenderEvent;
  commandEnv?: NodeJS.ProcessEnv;
  scriptTimeoutMs?: number;
  signal?: AbortSignal;
  runner?: PluginProcessRunner;
  preparedResults?: PreparedArtifactRenderResults;
  onScriptExecuted?: () => void;
}): Promise<BoundPlatformFragments> {
  options.signal?.throwIfAborted();
  const skillFileMatches: Array<{
    file: VerifiedResourceClosure['files'][number];
    text: string;
    ids: string[];
  }> = [];
  for (const file of options.closure.files) {
    if (!isSkillFragmentMarkdown(file.path)) continue;
    const text = file.bytes.toString('utf8');
    const refs = scanSkillFragmentReferences(file.path, text);
    if (refs.length > 0) {
      skillFileMatches.push({ file, text, ids: refs.map(({ id }) => id) });
    }
  }

  const instructionMatches: Array<{
    componentId: string;
    text: string;
    ids: string[];
  }> = [];
  for (const component of options.declared.components) {
    if (component.kind !== 'instruction') continue;
    const refs = parseFragmentPlaceholders(component.content.content);
    if (refs.length > 0) {
      instructionMatches.push({
        componentId: component.id,
        text: component.content.content,
        ids: refs.map(({ id }) => id),
      });
    }
  }

  const referencedIds = new Map<string, string>();
  for (const match of skillFileMatches) {
    for (const id of match.ids) {
      if (!referencedIds.has(id)) referencedIds.set(id, `${match.file.componentId}/${match.file.path}`);
    }
  }
  for (const match of instructionMatches) {
    for (const id of match.ids) {
      if (!referencedIds.has(id)) referencedIds.set(id, match.componentId);
    }
  }

  if (referencedIds.size === 0) {
    return {
      declared: options.declared,
      closure: options.closure,
      providerSensitiveValues: [],
      fragmentEvidence: [],
    };
  }

  const declaredFragments = options.plugin.manifest.fragments;
  const consumerDependencies = new Set(options.plugin.manifest.dependencies ?? []);
  const bindingsByProvider = new Map<string, {
    providerPlugin: PluginMeta;
    bindings: Array<{ id: string; binding: FragmentBindingDeclaration; providerConfigKeys: string[] }>;
    neededProviderKeys: Set<string>;
  }>();
  const referencedConsumerConfigKeys = new Set<string>();

  for (const [id, location] of [...referencedIds.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const binding = declaredFragments && Object.hasOwn(declaredFragments, id) ? declaredFragments[id] : undefined;
    if (!binding) {
      throw new Error(
        `artifactFragmentUndeclared: Fragment "${id}" is referenced in ${location} but not declared in plugin "${options.plugin.manifest.name}" manifest.fragments.`,
      );
    }
    if (binding.plugin === options.plugin.manifest.name || !consumerDependencies.has(binding.plugin)) {
      throw new Error(
        `artifactFragmentProviderInvalid: Fragment "${id}" must reference a direct dependency plugin in "${options.plugin.manifest.name}".`,
      );
    }
    const nameMatches = options.referencePlugins?.filter((entry) => entry.manifest.name === binding.plugin) ?? [];
    const providerPlugin = nameMatches.find((entry) => samePluginSource(options.plugin, entry)) ?? nameMatches[0];
    if (!providerPlugin) {
      throw new Error(
        `artifactFragmentProviderMissing: Fragment "${id}" requires direct dependency plugin "${binding.plugin}", which is unavailable in the active source.`,
      );
    }
    if (!samePluginSource(options.plugin, providerPlugin)) {
      throw new Error(
        `artifactFragmentProviderSourceMismatch: Fragment "${id}" provider "${binding.plugin}" must come from the same Catalog source as "${options.plugin.manifest.name}".`,
      );
    }
    const providerDeclaration = providerPlugin.manifest.fragmentProviders
      && Object.hasOwn(providerPlugin.manifest.fragmentProviders, binding.provider)
      ? providerPlugin.manifest.fragmentProviders[binding.provider]
      : undefined;
    if (!providerDeclaration) {
      throw new Error(
        `artifactFragmentProviderUndeclared: Plugin "${binding.plugin}" does not declare fragment provider "${binding.provider}" required by fragment "${id}".`,
      );
    }
    if (!providerPlugin.manifest.scripts?.fragments?.render) {
      throw new Error(
        `artifactFragmentRendererMissing: Plugin "${binding.plugin}" must declare scripts.fragments.render for fragment provider "${binding.provider}".`,
      );
    }
    for (const key of binding.configKeys ?? []) referencedConsumerConfigKeys.add(key);
    let group = bindingsByProvider.get(binding.plugin);
    if (!group) {
      group = { providerPlugin, bindings: [], neededProviderKeys: new Set() };
      bindingsByProvider.set(binding.plugin, group);
    }
    const providerConfigKeys = [...(providerDeclaration.providerConfigKeys ?? [])];
    for (const key of providerConfigKeys) group.neededProviderKeys.add(key);
    group.bindings.push({ id, binding, providerConfigKeys });
  }

  assertNoConfigIssuesForKeys(
    options.plugin,
    options.platform,
    options.config,
    [...referencedConsumerConfigKeys],
  );

  const consumerPluginInfo = {
    pluginId: options.plugin.pluginId ?? `${options.plugin.sourceId ?? 'authoring'}/${options.plugin.manifest.name}`,
    name: options.plugin.manifest.name,
    version: options.plugin.manifest.version,
  };

  const providerSensitiveSet = new Set<string>();
  const resolvedProviderConfigs = new Map<string, ResolvedArtifactRenderConfig | null>();

  for (const [providerName, group] of bindingsByProvider) {
    const providerPlugin = group.providerPlugin;
    const needsConfig = group.neededProviderKeys.size > 0;
    const hasSensitive = manifestHasSensitiveFields(providerPlugin, options.platform);
    let providerConfig: ResolvedArtifactRenderConfig | null = null;
    try {
      providerConfig = await resolveArtifactRenderConfig({
        catalogReadScope: options.catalogReadScope,
        referencePlugins: options.referencePlugins,
        sourceId: providerPlugin.sourceId ?? options.plugin.sourceId,
        sourceIdentity: providerPlugin.sourceIdentity ?? options.plugin.sourceIdentity,
        logicalIdentity: providerPlugin.catalogLogicalIdentity ?? options.plugin.catalogLogicalIdentity,
        pluginName: providerPlugin.manifest.name,
        manifest: providerPlugin.manifest,
        platform: options.platform,
        scope: options.renderScope,
        cwd: options.cwd,
        env: options.commandEnv,
      });
    } catch (error) {
      if (needsConfig || hasSensitive) throw error;
    }
    if (providerConfig) {
      for (const secret of collectSensitivePluginConfigValues(providerPlugin.manifest, providerConfig.values, options.platform)) {
        providerSensitiveSet.add(secret);
      }
      if (needsConfig) {
        assertNoConfigIssuesForKeys(providerPlugin, options.platform, providerConfig, [...group.neededProviderKeys]);
      }
    }
    resolvedProviderConfigs.set(providerName, providerConfig);
  }

  const providerSensitiveValues = [...providerSensitiveSet];
  const allSensitiveValues = [...new Set([...options.consumerSensitiveValues, ...providerSensitiveValues])];
  const renderedTexts = new Map<string, string>();
  const fragmentEvidence: BoundFragmentEvidence[] = [];

  for (const [providerName, group] of [...bindingsByProvider.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    const providerPlugin = group.providerPlugin;
    const providerConfig = resolvedProviderConfigs.get(providerName);
    const providerPluginInfo = {
      pluginId: providerPlugin.pluginId ?? `${providerPlugin.sourceId ?? 'authoring'}/${providerPlugin.manifest.name}`,
      name: providerPlugin.manifest.name,
      version: providerPlugin.manifest.version,
    };
    const sortedBindings = [...group.bindings].sort((left, right) => left.id.localeCompare(right.id));
    const sortedProviderKeys = [...group.neededProviderKeys].sort((left, right) => left.localeCompare(right));
    const providerConfigValues = providerConfig
      ? selectConfigValues(providerConfig.values, sortedProviderKeys)
      : {};
    const request: ArtifactFragmentRenderRequestV1 = {
      schemaVersion: 1,
      platform: options.platform,
      scope: options.renderScope,
      platformCapabilities: options.capabilities,
      consumer: consumerPluginInfo,
      providerPlugin: providerPluginInfo,
      providerConfig: { values: providerConfigValues },
      requests: sortedBindings.map(({ id, binding }) => ({
        id,
        provider: binding.provider,
        configValues: selectConfigValues(options.config.values, binding.configKeys ?? []),
        ...(binding.params !== undefined ? { params: binding.params } : {}),
      })),
    };
    const rendered = await runPreparedFragmentProvider({
      providerPlugin,
      request,
      sensitiveValues: allSensitiveValues,
      cwd: options.cwd,
      event: options.event,
      commandEnv: options.commandEnv,
      scriptTimeoutMs: options.scriptTimeoutMs,
      signal: options.signal,
      runner: options.runner,
      preparedResults: options.preparedResults,
      onScriptExecuted: options.onScriptExecuted,
    });
    for (const { id, binding, providerConfigKeys } of sortedBindings) {
      const entry = rendered.response.fragments[id]!;
      renderedTexts.set(id, entry.text);
      fragmentEvidence.push({
        id,
        providerPluginId: providerPluginInfo.pluginId,
        providerVersion: providerPluginInfo.version,
        providerManifestDigest: rendered.target.manifestDigest!,
        providerRendererDigest: rendered.target.rendererDigest!,
        providerConfigValues: providerConfig ? selectConfigValues(providerConfig.values, providerConfigKeys) : {},
        consumerConfigValues: selectConfigValues(options.config.values, binding.configKeys ?? []),
        ...(binding.params !== undefined ? { params: binding.params } : {}),
      });
    }
  }

  const fileReplacements = new Map<VerifiedResourceClosure['files'][number], string>();
  for (const match of skillFileMatches) {
    const replaced = replaceFragmentPlaceholders(match.text, (id) => {
      const text = renderedTexts.get(id);
      if (text === undefined) {
        throw new Error(`artifactFragmentUnresolved: Fragment "${id}" was not rendered for ${match.file.componentId}/${match.file.path}.`);
      }
      return text;
    });
    if (replaced.includes('{{aw.fragment')) {
      throw new Error(`artifactFragmentUnresolved: Unresolved {{aw.fragment... placeholder remains in ${match.file.componentId}/${match.file.path}.`);
    }
    fileReplacements.set(match.file, replaced);
  }

  const instructionReplacements = new Map<string, string>();
  for (const match of instructionMatches) {
    const replaced = replaceFragmentPlaceholders(match.text, (id) => {
      const text = renderedTexts.get(id);
      if (text === undefined) {
        throw new Error(`artifactFragmentUnresolved: Fragment "${id}" was not rendered for ${match.componentId}.`);
      }
      return text;
    });
    if (replaced.includes('{{aw.fragment')) {
      throw new Error(`artifactFragmentUnresolved: Unresolved {{aw.fragment... placeholder remains in ${match.componentId}.`);
    }
    instructionReplacements.set(match.componentId, replaced);
  }

  const nextFiles = options.closure.files.map((file) => {
    const replaced = fileReplacements.get(file);
    if (replaced === undefined) return file;
    const { source: _, ...rest } = file;
    return { ...rest, bytes: Buffer.from(replaced, 'utf8') };
  });
  const nextClosure: VerifiedResourceClosure = {
    ...options.closure,
    files: nextFiles,
    digest: '',
  };
  nextClosure.digest = recomputeClosureDigest(nextClosure);

  const nextDeclared: ExpectedComponentSet = {
    ...options.declared,
    components: options.declared.components.map((component) => {
      if (component.kind === 'skill') {
        let changed = false;
        const files = { ...component.content.files };
        for (const [file, text] of fileReplacements) {
          if (file.componentId === component.id) {
            files[file.path] = { text };
            changed = true;
          }
        }
        return changed ? { ...component, content: { files } } : component;
      }
      if (component.kind === 'instruction') {
        const replaced = instructionReplacements.get(component.id);
        if (replaced !== undefined) {
          return { ...component, content: { ...component.content, content: replaced } };
        }
      }
      return component;
    }),
  };

  fragmentEvidence.sort((left, right) => left.id.localeCompare(right.id));
  return {
    declared: nextDeclared,
    closure: nextClosure,
    providerSensitiveValues,
    fragmentEvidence,
  };
}
