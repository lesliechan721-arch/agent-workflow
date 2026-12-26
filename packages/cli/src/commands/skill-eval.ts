import path from 'node:path';
import fs from 'fs-extra';
import {
  getPluginConfigDependencyKeys, PLATFORM_TARGETS, readCatalogWorkspace, resolveSupportedPlatforms, selectPluginConfigLayer,
  type PlatformTarget, type Scope,
} from '@lesliechan721/aw-plugin-core';
import { hasSensitiveConfigValue, hasSensitivePluginOverrides } from '@lesliechan721/aw-plugin-core/sensitive-config';
import { getManagedCommandInvocationSelectors } from '@lesliechan721/aw-plugin-core/manifest';
import { readCatalogSourcesConfigSnapshot, replaceCatalogSourcesConfig } from '../utils/catalog-sources.js';
import { prepareManagedCommandPackage, publishPreparedManagedCommandPackage } from '../utils/managed-command-materialization.js';
import { resolveManagedCommand } from '../utils/managed-command-store.js';
import { validateExportedSkill } from '../portable/materializer.js';
import { getDeploymentResourceKey } from '../platforms/layout.js';
import { parsePortableSkillFrontmatter } from '../utils/dynamic-skill-tree.js';
import { createOrdinaryTempDir, isPathInside, readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import { computeCanonicalDirectoryDigest, computeSkillDigest } from '@lesliechan721/aw-plugin-core/skill-digest';
import { commandResult, type CommandResult } from '../output/public-result.js';
import { resolvePlatformConfigRoot } from '../platforms/discovery.js';
import { normalizeReviewProfileConfig, resolveReviewPluginProfileConfig } from '../review/review-profile.js';
import {
  createIsolatedSkillEnv, materializeProfilePluginComponents, prepareSkillPluginBundle,
  type PreparedSkillPluginBundle,
} from '../review/skill-materialization.js';
import { artifactValueDigest } from '../utils/artifact-plan.js';
import { calculatePluginBundleFingerprint } from '../utils/bundle-integrity.js';
import { calculateCatalogSourceIdentity } from '../utils/catalog-source-identity.js';
import { CLI_RESERVED_IMPORTS } from '../utils/manifest.js';
import { canonicalizePathThroughExistingAncestor } from '../utils/state-paths.js';
import { resolveAwHome } from '../utils/paths.js';
import { writePluginConfigStore } from '../utils/plugin-config.js';
import { resolvePluginMetaDependencyClosure } from '../utils/plugin-dependencies.js';
import { resolveCatalogWorkspaceRoot } from './catalog-workspace-resolution.js';

const sourceId = 'eval-local';

export type EvalMaterializeRuntimeMode = 'static' | 'offline-export' | 'executable-aw-home';

export interface EvalMaterializeOptions {
  platform: PlatformTarget;
  scope: Scope;
  plugin: string[];
  plugins?: string;
  config?: string;
  workspaceRoot?: string;
  runtimeMode: EvalMaterializeRuntimeMode;
  ablateSkill: string[];
  out: string;
}

interface EvalMaterializeBaseData {
  readonly dataSchemaVersion: 'aw.eval-materialize.v1';
  readonly platform: PlatformTarget;
  readonly scope: Scope;
  readonly materializationDigest: string;
  readonly workspaceTemplateDir: string;
  readonly resolvedPlugins: ReadonlyArray<{ pluginName: string; version: string; sourceDigest: string; configDigest: string }>;
  readonly materializedSkills: ReadonlyArray<{ skillName: string; pluginName: string; relativePath: string; digest: string }>;
  readonly ablatedSkills: ReadonlyArray<{ skillName: string; verifiedAbsentFromAllProjections: true }>;
}

interface ExecutableAwHomeTemplate {
  readonly awHomeTemplateDir: string;
  readonly sourceId: string;
  readonly commandSelectors: readonly string[];
  readonly requiresAwOnPath: boolean;
}

export type EvalMaterializeDataV1 = EvalMaterializeBaseData & (
  | { runtimeMode: 'static' | 'offline-export'; executableAwHomeTemplate?: undefined }
  | { runtimeMode: 'executable-aw-home'; executableAwHomeTemplate: ExecutableAwHomeTemplate }
);

const errors = {
  invalidArguments: 'Select a supported platform, valid plugin and Skill names, and a new --out directory.',
  invalidConfig: 'Check the Workspace and non-sensitive overrides keyed by plugin name.',
  sensitiveConfigRejected: 'Sensitive configuration cannot be used for evaluation.',
  ablationTargetMissing: 'An ablation target was not produced by the selected profile.',
  ablationVerificationFailed: 'An ablated Skill could not be verified absent from all projections.',
  executableRuntimeUnavailable: 'No usable managed command runtime is available for the selected profile.',
  materializationFailed: 'Could not prepare and publish the evaluation template.',
};

type Failure = keyof typeof errors;

class OutputPathError extends Error {}

function failure(code: Failure, message = errors[code]): CommandResult<EvalMaterializeDataV1> {
  const blocked = ['invalidConfig', 'sensitiveConfigRejected', 'ablationTargetMissing'].includes(code);
  return commandResult<EvalMaterializeDataV1>('dev.eval.materialize', {}, {
    status: blocked ? 'blocked' : 'failed', diagnostics: [{ code, severity: 'error', message }],
  });
}

async function assertNewOutput(target: string, cwd: string, workspaceRoot: string, env: NodeJS.ProcessEnv): Promise<void> {
  const root = path.parse(target).root;
  const segments = target.slice(root.length).split(path.sep).filter(Boolean);
  let current = root;
  for (const part of segments) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (!stat) break;
    if (stat.isSymbolicLink() || (!stat.isDirectory() && current !== target))
      throw new OutputPathError('--out crosses a symlink or non-directory. Use a real directory path such as /private/tmp.');
    if (current === target) throw new OutputPathError('--out already exists. Choose a new path that does not exist.');
  }
  const protectedRoots = [workspaceRoot, cwd, resolveAwHome(env),
    ...PLATFORM_TARGETS.map((platform) => resolvePlatformConfigRoot(platform, { cwd, env }))];
  const canonical = await canonicalizePathThroughExistingAncestor(target);
  const roots = await Promise.all(protectedRoots.map(dir => canonicalizePathThroughExistingAncestor(dir)));
  if (segments.length < 2 || roots.some(dir => isPathInside(dir, canonical) || isPathInside(canonical, dir))) {
    throw new OutputPathError('Choose a new --out directory at least two levels deep, outside the plugin workspace, current directory, AW_HOME and platform configuration roots.');
  }
}

// Scan the physical template, including managed command resources and native
// supplements. A copy under an unrelated directory can still declare this name.
async function verifyAblation(root: string, names: ReadonlySet<string>): Promise<void> {
  if (names.has(path.basename(root).toLowerCase())) throw new Error('Ablation target still present.');
  for (const entry of await readDirectoryEntries(root, { osMetadata: 'include' })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) await verifyAblation(file, names);
    else if (!entry.isFile()) throw new Error('Unexpected node in template.');
    else if (entry.name.toLowerCase() === 'skill.md') {
      const text = await fs.readFile(file, 'utf8');
      let name: unknown;
      try {
        name = parsePortableSkillFrontmatter(text).name;
      } catch {
        // Reference documents may be named SKILL.md without being loadable skills.
        continue;
      }
      if (typeof name === 'string' && names.has(name.toLowerCase())) {
        throw new Error('Ablation target still present.');
      }
    }
  }
}

class SensitiveConfigError extends Error {}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function resolveInputs(options: EvalMaterializeOptions, cwd: string, host: NodeJS.ProcessEnv, names: string[]) {
  const { workspaceRoot } = await resolveCatalogWorkspaceRoot({
    cwd, explicitRoot: options.workspaceRoot, env: host, mode: 'existing',
  });
  const file = options.config === undefined ? undefined : path.resolve(cwd, options.config);
  if (file) {
    for (let current = file; current !== path.dirname(current); current = path.dirname(current)) {
      const stat = await fs.lstat(current);
      if (current === file ? !stat.isFile() : !stat.isDirectory()) throw new Error('Invalid config path.');
    }
  }
  const raw: unknown = file ? await fs.readJson(file) : {};
  if (await hasSensitivePluginOverrides(await fs.realpath(workspaceRoot), options.platform, raw)) {
    throw new SensitiveConfigError();
  }
  const workspace = await readCatalogWorkspace(workspaceRoot, { reservedImports: CLI_RESERVED_IMPORTS });
  const source = { id: sourceId, type: 'path' as const, path: workspace.workspaceRoot, primary: true };
  const sourceIdentity = await calculateCatalogSourceIdentity(source);
  const plugins = resolvePluginMetaDependencyClosure(workspace.plugins, names).map((plugin) => ({
    ...plugin, sourceId, sourceIdentity, catalogLogicalIdentity: workspace.workspaceIdentity,
    pluginId: `${sourceId}/${plugin.manifest.name}`,
  }));
  for (const { manifest } of plugins) {
    if (!manifest.config) continue;
    const { fields } = selectPluginConfigLayer(manifest.config, options.platform);
    if (hasSensitiveConfigValue({ properties: fields }, record(raw)[manifest.name])) throw new SensitiveConfigError();
  }
  const config = normalizeReviewProfileConfig(raw);
  if (Object.keys(config).some((key) => !plugins.some(({ manifest }) => manifest.name === key))) throw new Error('Unknown plugin.');
  const profiles = plugins.map((plugin) => {
    const { manifest } = plugin;
    const platform = manifest.kind === 'command' ? undefined : options.platform;
    const profile = resolveReviewPluginProfileConfig({ plugin, plugins, platform, scope: options.scope, config });
    // Route renderers and common runtime snapshots read the common layer.
    // Keep platform-only values out of that layer even for a mixed profile.
    const command = manifest.command;
    const commonKeys = [
      ...(command?.mode === 'dynamic' ? command.refreshKeys : []),
      ...(command?.runtimeConfig?.scope === 'common' ? command.runtimeConfig.keys : []),
    ];
    const common = platform && commonKeys.length && manifest.config
      ? resolveReviewPluginProfileConfig({ plugin, plugins, scope: 'user', keys: commonKeys,
        config: { ...config, [manifest.name]: Object.fromEntries(getPluginConfigDependencyKeys(manifest.config, commonKeys)
          .filter((key) => Object.hasOwn(config[manifest.name] ?? {}, key))
          .map((key) => [key, config[manifest.name]![key]!])) } })
      : undefined;
    return { ...profile, platform, common };
  });
  return { workspace, plugins, profiles, source };
}

export async function materializeEval(options: EvalMaterializeOptions, cwd: string, host: NodeJS.ProcessEnv): Promise<CommandResult<EvalMaterializeDataV1>> {
  const { platform, scope, runtimeMode } = options;
  const names = [...new Set([...options.plugin, ...(options.plugins?.split(',').map((name) => name.trim()) ?? [])])];
  if (!names.length || !options.out.trim() || [...names, ...options.ablateSkill].some((name) => !/^[a-z0-9][a-z0-9-]*$/u.test(name))) {
    return failure('invalidArguments');
  }
  const excluded = new Set(options.ablateSkill);
  const out = path.resolve(cwd, options.out);
  let errorCode: Failure = 'invalidConfig';
  let stage: string | undefined;
  const prepared: PreparedSkillPluginBundle[] = [];
  const created: string[] = [];
  try {
    const { workspace, plugins, profiles, source } = await resolveInputs(options, cwd, host, names);
    errorCode = 'invalidArguments';
    if (!plugins.length || plugins.some(({ manifest }) => manifest.kind !== 'command' && !resolveSupportedPlatforms(manifest).has(platform))) return failure(errorCode);
    await assertNewOutput(out, cwd, workspace.workspaceRoot, host);
    const missing: string[] = [];
    for (let dir = path.dirname(out); !(await fs.pathExists(dir)); dir = path.dirname(dir)) {
      if (dir === path.dirname(dir)) throw new Error('Invalid output root.');
      missing.push(dir);
    }
    for (const dir of missing.reverse()) {
      await fs.mkdir(dir);
      created.push(dir);
    }
    await assertNewOutput(out, cwd, workspace.workspaceRoot, host);
    errorCode = 'materializationFailed';
    stage = await createOrdinaryTempDir(path.dirname(out), '.aw-eval-');
    const workRoot = path.join(stage, 'work');
    const template = path.join(stage, 'template');
    const workspaceDir = path.join(template, 'workspace');
    const env = await createIsolatedSkillEnv(host, workRoot);
    const portable = runtimeMode === 'offline-export';
    const executable = runtimeMode === 'executable-aw-home';
    const commandSelectors: string[] = [];
    const commands = [];
    if (executable) {
      env.AW_HOME = path.join(template, 'aw-home');
      await fs.ensureDir(env.AW_HOME);
      await replaceCatalogSourcesConfig({ env, config: { schemaVersion: 2, sources: [source] },
        expectedDigest: (await readCatalogSourcesConfigSnapshot(env)).digest });
    }
    const project = path.join(workRoot, 'project');
    await fs.ensureDir(path.join(project, '.git'));
    await fs.ensureDir(path.join(workspaceDir, '.agents', 'skills'));
    for (const profile of profiles) {
      const { plugin, pluginName, overrides } = profile;
      const store = { sourceId, sourceIdentity: plugin.sourceIdentity, logicalIdentity: plugin.catalogLogicalIdentity,
        pluginName, scope: 'user' as const, cwd: project, env };
      if (profile.common && Object.keys(profile.common.overrides).length) {
        await writePluginConfigStore({ ...store, values: profile.common.overrides });
      }
      if (Object.keys(overrides).length) {
        await writePluginConfigStore({ ...store, platform: profile.platform, values: overrides });
      }
      prepared.push(await prepareSkillPluginBundle({ plugin, plugins: workspace.plugins, workRoot, env }));
    }
    const bundles = prepared.map(({ bundlePlugin }) => bundlePlugin);
    const resolvedPlugins = [];
    const materializedSkills = [];
    const instructions: string[] = [];
    const codexRules = path.join(template, '.aw-codex-rules');
    const resolvedSkills = new Set<string>();
    for (const [index, plugin] of bundles.entries()) {
      const { name: pluginName, version } = plugin.manifest;
      resolvedPlugins.push({ pluginName, version, sourceDigest: await calculatePluginBundleFingerprint(plugin.rootDir),
        configDigest: profiles[index]!.common
          ? artifactValueDigest([profiles[index]!.digest, profiles[index]!.common!.digest]) : profiles[index]!.digest });
      const outputRoot = path.join(workRoot, 'rendered', pluginName);
      let commandRecord;
      if (executable && (plugin.manifest.kind === 'command' || plugin.manifest.command?.platforms.includes(platform))) {
        errorCode = 'executableRuntimeUnavailable';
        const inputs = { plugin, referencePlugins: bundles, cwd: project, env };
        const candidate = await prepareManagedCommandPackage({ ...inputs, operation: { kind: 'platform-sync', platforms: [platform] } });
        try {
          const { record } = candidate;
          const route = record.routes.subcommands[0];
          if (!route && !record.routes.fallback) return failure(errorCode);
          await publishPreparedManagedCommandPackage({ ...inputs, candidate });
          const selectors = getManagedCommandInvocationSelectors(plugin.pluginId!, record.runtimeConfigScope === 'platform',
            record.runtimeConfigPlatforms);
          if (!selectors.length) return failure(errorCode);
          for (const selector of selectors) {
            await resolveManagedCommand(selector, env, { args: route ? [route.name] : [] });
            commandSelectors.push(selector);
          }
          commandRecord = record;
          commands.push({ record, resourceDigest: candidate.resourceDigest });
        } finally {
          await candidate.cleanup();
        }
        errorCode = 'materializationFailed';
      }
      if (plugin.manifest.kind === 'command') continue;
      const rendered = await materializeProfilePluginComponents({
        ...(portable ? { portable, kinds: ['skill'] } : {}),
        plugin, plugins: bundles, platform, scope, env, cwd: project, outputRoot, excludeSkills: excluded, relocatableProject: true, commandRecord,
      });
      for (const component of rendered.preparation.flatMap((unit) => unit.components)) {
        if (component.kind === 'skill') resolvedSkills.add(component.name);
      }
      for (const skill of rendered.skills) {
        if (portable) await validateExportedSkill(skill.path);
        const relativePath = `.agents/skills/${skill.name}`;
        const destination = path.join(workspaceDir, relativePath);
        await fs.move(skill.path, destination, { overwrite: false });
        materializedSkills.push({ pluginName, skillName: skill.name, relativePath, digest: await computeSkillDigest(destination) });
      }
      if (portable) continue;
      instructions.push(...rendered.instructions);
      // Move host policy out before publishing the rest of the native projection into workspace.
      for (const file of rendered.codexRuleFiles) {
        await fs.move(file, path.join(codexRules, path.basename(file)), { overwrite: false });
      }
      for (const file of rendered.codexRoleFiles) {
        await fs.copy(file, path.join(workspaceDir, '.codex', 'agents', path.basename(file)), { overwrite: false, errorOnExist: true });
      }
      for (const [unit, output] of rendered.preparation.flatMap((item) => item.outputs).entries()) {
        // Projection staging owns a fresh mkdtemp child. Keep its output and
        // host contributions, excluding the per-run random staging name.
        const parent = path.join(outputRoot, output.path);
        const entries = await readDirectoryEntries(parent);
        if (entries.length !== 1 || !entries[0]!.isDirectory()) throw new Error('Invalid projection directory.');
        await fs.move(path.join(parent, entries[0]!.name), path.join(workspaceDir, '.aw', 'native', pluginName, String(unit)));
      }
    }
    if ([...excluded].some((name) => !resolvedSkills.has(name))) return failure('ablationTargetMissing');
    if (executable && !commandSelectors.length) return failure('executableRuntimeUnavailable');
    const instructionText = instructions.join('\n\n');
    if (instructionText) await fs.writeFile(path.join(template, '.aw-instructions.md'), instructionText);
    if (excluded.size) {
      errorCode = 'ablationVerificationFailed';
      const aliases = new Set(excluded);
      for (const plugin of plugins) {
        const resource = getDeploymentResourceKey({ sourceId, sourceIdentity: plugin.sourceIdentity,
          pluginId: plugin.pluginId, version: plugin.manifest.version });
        for (const name of excluded) aliases.add(`${resource}-${name}`);
      }
      await verifyAblation(template, aliases);
      errorCode = 'materializationFailed';
    }
    const data: EvalMaterializeDataV1 = {
      dataSchemaVersion: 'aw.eval-materialize.v1', platform, scope, resolvedPlugins, materializedSkills,
      ...(runtimeMode === 'executable-aw-home' ? { runtimeMode, executableAwHomeTemplate: {
        sourceId, commandSelectors, requiresAwOnPath: true, awHomeTemplateDir: path.join(out, 'aw-home'),
      } } : { runtimeMode }),
      workspaceTemplateDir: path.join(out, 'workspace'), ablatedSkills: [...excluded].map((skillName) => ({
        skillName, verifiedAbsentFromAllProjections: true as const,
      })),
      materializationDigest: artifactValueDigest({ platform, scope, runtimeMode, resolvedPlugins, commands,
        ...(instructionText ? { instructions: artifactValueDigest(instructionText) } : {}),
        ...(await fs.pathExists(codexRules) ? { codexRules: await computeCanonicalDirectoryDigest(codexRules) } : {}),
        workspace: await computeCanonicalDirectoryDigest(workspaceDir) }),
    };
    errorCode = 'invalidArguments';
    await assertNewOutput(out, cwd, workspace.workspaceRoot, host);
    errorCode = 'materializationFailed';
    await fs.rename(template, out);
    created.length = 0;
    return commandResult('dev.eval.materialize', data);
  } catch (error) {
    if (error instanceof OutputPathError) return failure('invalidArguments', error.message);
    return failure(error instanceof SensitiveConfigError ? 'sensitiveConfigRejected' : errorCode);
  } finally {
    await Promise.all(prepared.map((bundle) => bundle.cleanup()));
    if (stage) await fs.remove(stage);
    for (const dir of created.reverse()) {
      // Never remove content placed in these directories by another writer.
      await fs.rmdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code ?? '')) throw error;
      });
    }
  }
}
