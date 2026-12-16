import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

import { createRuntimeSkillSnapshot } from '@lesliechan721/aw-plugin-core/skill-digest';
import fs from 'fs-extra';
import { PLATFORM_TARGETS, resolveBundlePlatformRoot, type PlatformTarget } from '@lesliechan721/aw-plugin-core';
import { copyFilterExcludingOsMetadata, readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';

import {
  createIsolatedSkillEnv,
  prepareSkillPluginBundle,
  materializeProfilePluginComponents,
  type ComponentPreparationBinding,
  type PreparedSkillPluginBundle,
} from '../src/review/skill-materialization.js';
import { resolveArtifactRenderConfig } from '../src/utils/artifact-renderer.js';
import { readManagedCommandSource } from '../src/utils/managed-command-closure.js';
import type { PluginMeta } from '../src/types.js';
import { writePluginConfigStore } from '../src/utils/plugin-config.js';
import { validateSkillDirectoriesRoot, validatePortableSkillDirectoriesRoot } from '../src/utils/dynamic-skill-tree.js';
export interface AwSkillEvalMaterializationProfile {
  id: string;
  platform: PlatformTarget;
  scope: 'project' | 'user';
  plugins: Array<{
    name: string;
    configByScope: Partial<Record<'project' | 'user', Record<string, unknown>>>;
  }>;
}

const execFileAsync = promisify(execFile);

export interface MaterializeAwSkillEvalOptions {
  plugin: PluginMeta;
  plugins: PluginMeta[];
  profile: AwSkillEvalMaterializationProfile;
  requiredSkills: ReadonlySet<string>;
  initializeGitRepository: boolean;
  outputRoot: string;
  workRoot: string;
  sourceIdentity: string;
  workspaceIdentity: string;
  env?: NodeJS.ProcessEnv;
  commandFixture?: { pluginName: string; outputRoot: string };
}

export interface AwSkillEvalMaterializedSubject {
  root: string;
  preparation: ComponentPreparationBinding[];
}

async function snapshotRuntimeSkills(sourceRoot: string, targetRoot: string, platform: PlatformTarget): Promise<void> {
  if (platform === 'codex' || platform === 'claude') {
    await validateSkillDirectoriesRoot(sourceRoot, `${platform}.skill`);
  } else {
    await validatePortableSkillDirectoriesRoot(sourceRoot);
  }
  await fs.ensureDir(targetRoot);
  const entries = await readDirectoryEntries(sourceRoot);
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const source = path.join(sourceRoot, entry.name);
    const destination = path.join(targetRoot, entry.name);
    await createRuntimeSkillSnapshot(source, destination);
  }
}

async function initializeSubjectGitRepository(
  subjectRoot: string,
  baseEnv: NodeJS.ProcessEnv,
  excludedRoots: string[],
): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    GIT_CONFIG_GLOBAL: path.join(subjectRoot, '.gitconfig-disabled'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'AW Eval Fixture',
    GIT_AUTHOR_EMAIL: 'aw-eval@example.invalid',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z',
    GIT_COMMITTER_NAME: 'AW Eval Fixture',
    GIT_COMMITTER_EMAIL: 'aw-eval@example.invalid',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z',
  };
  for (const key of [
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_CONFIG',
    'GIT_CONFIG_COUNT',
    'GIT_CONFIG_PARAMETERS',
    'GIT_DIR',
    'GIT_INDEX_FILE',
    'GIT_NAMESPACE',
    'GIT_OBJECT_DIRECTORY',
    'GIT_WORK_TREE',
  ]) {
    delete env[key];
  }
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_CONFIG_KEY_') || key.startsWith('GIT_CONFIG_VALUE_')) {
      delete env[key];
    }
  }

  await execFileAsync('git', ['init', '-q', '--initial-branch=main', '--template='], {
    cwd: subjectRoot,
    env,
  });
  await fs.ensureDir(path.join(subjectRoot, '.git', 'info'));
  await fs.writeFile(
    path.join(subjectRoot, '.git', 'info', 'exclude'),
    `${excludedRoots
      .sort((left, right) => left.localeCompare(right))
      .map((root) => `/${root.split(path.sep).join('/')}/`)
      .join('\n')}\n`,
    'utf8',
  );
  await execFileAsync('git', ['add', '--all'], { cwd: subjectRoot, env });
  await execFileAsync('git', [
    '-c',
    'user.name=AW Eval Fixture',
    '-c',
    'user.email=aw-eval@example.invalid',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '-q',
    '--no-verify',
    '--allow-empty',
    '-m',
    'Materialize eval subject',
  ], { cwd: subjectRoot, env });
  await fs.remove(path.join(subjectRoot, '.git', 'index'));
  await execFileAsync('git', ['read-tree', '--reset', 'HEAD'], { cwd: subjectRoot, env });
}

async function copyUserMaterializedArtifacts(options: {
  scopeRoot: string;
  env: NodeJS.ProcessEnv;
  pluginNames: string[];
  platform: PlatformTarget;
}): Promise<string> {
  const materializedRoot = path.join(options.scopeRoot, 'materialized');
  const skillsRoot = path.join(materializedRoot, '.agents', 'skills');
  for (const pluginName of options.pluginNames) {
    const runtimeSkillsRoot = path.join(
      options.env.AW_HOME!,
      'plugins',
      pluginName,
      options.platform,
      'skills',
    );
    if (await fs.pathExists(runtimeSkillsRoot)) {
      await snapshotRuntimeSkills(runtimeSkillsRoot, skillsRoot, options.platform);
    }
  }

  const codexHome = options.platform === 'claude' ? options.env.CLAUDE_CONFIG_DIR! : options.env.CODEX_HOME!;
  if (await fs.pathExists(codexHome)) {
    const codexSkillsRoot = path.join(codexHome, 'skills');
    if (await fs.pathExists(codexSkillsRoot)) {
      await snapshotRuntimeSkills(codexSkillsRoot, skillsRoot, options.platform);
    }
    await fs.copy(codexHome, path.join(materializedRoot, options.platform === 'claude' ? '.claude' : '.codex'), {
      overwrite: true,
      dereference: false,
      filter: async (source) => {
        const relative = path.relative(codexHome, source);
        if (relative === 'skills' || relative.startsWith(`skills${path.sep}`)
          || path.basename(source) === 'auth.json'
          || path.basename(source) === '.credentials.json') {
          return false;
        }
        return copyFilterExcludingOsMetadata(source);
      },
    });
  }
  return materializedRoot;
}

async function materializeProfileArtifacts(options: {
  prepared: PreparedSkillPluginBundle;
  plugins: readonly PluginMeta[];
  profile: AwSkillEvalMaterializationProfile;
  projectRoot: string;
  env: NodeJS.ProcessEnv;
}): Promise<ComponentPreparationBinding[]> {
  const plugin = options.prepared.bundlePlugin;
  const outputRoot = path.join(options.env.TMPDIR!, `materialized-${plugin.manifest.name}`);
  const materialized = await materializeProfilePluginComponents({
    plugin, plugins: options.plugins, platform: options.profile.platform, scope: options.profile.scope,
    cwd: options.projectRoot, env: options.env, outputRoot,
  });
  try {
    const targetRoot = options.profile.scope === 'project'
      ? path.join(options.projectRoot, '.agents', 'skills')
      : path.join(options.env.AW_HOME!, 'plugins', plugin.manifest.name, options.profile.platform, 'skills');
    await snapshotRuntimeSkills(path.join(outputRoot, 'skills'), targetRoot, options.profile.platform);
    if (materialized.codexRoleFiles.length) {
      const codexRoot = options.profile.scope === 'project'
        ? path.join(options.projectRoot, '.codex')
        : options.env.CODEX_HOME!;
      for (const file of materialized.codexRoleFiles) {
        await fs.copy(file, path.join(codexRoot, 'agents', path.basename(file)), { overwrite: false, errorOnExist: true });
      }
    }
    return materialized.preparation.map((unit) => ({ ...unit, outputs: [] }));
  } finally {
    await fs.remove(outputRoot);
  }
}

async function materializeProfile(options: {
  preparedByName: ReadonlyMap<string, PreparedSkillPluginBundle>;
  requiredSkills: ReadonlySet<string>;
  profile: AwSkillEvalMaterializationProfile;
  outputRoot: string;
  baseEnv: NodeJS.ProcessEnv;
  initializeGitRepository: boolean;
  commandFixture?: MaterializeAwSkillEvalOptions['commandFixture'];
}): Promise<AwSkillEvalMaterializedSubject> {
  const scopeRoot = path.join(options.outputRoot, 'subjects', options.profile.id);
  await fs.remove(scopeRoot);
  await fs.ensureDir(scopeRoot);
  const env = await createIsolatedSkillEnv(options.baseEnv, scopeRoot);
  const projectRoot = path.join(scopeRoot, 'project');
  await fs.ensureDir(path.join(projectRoot, '.git'));

  const installations = options.profile.plugins.map((installation) => {
    const prepared = options.preparedByName.get(installation.name);
    if (!prepared) {
      throw new Error(`Eval profile "${options.profile.id}" references unresolved plugin "${installation.name}".`);
    }
    return { installation, prepared };
  });
  for (const { installation, prepared } of installations) {
    for (const scope of ['project', 'user'] as const) {
      const config = installation.configByScope[scope];
      if (config === undefined) continue;
      await writePluginConfigStore({
        sourceId: prepared.bundlePlugin.sourceId,
        sourceIdentity: prepared.bundlePlugin.sourceIdentity,
        logicalIdentity: prepared.bundlePlugin.catalogLogicalIdentity,
        pluginName: installation.name,
        scope,
        platform: options.profile.platform,
        cwd: projectRoot,
        values: config,
        env,
      });
    }
  }

  const preparation: ComponentPreparationBinding[] = [];
  for (const { prepared } of installations) {
    preparation.push(...await materializeProfileArtifacts({
      prepared,
      plugins: installations.map(({ prepared }) => prepared.bundlePlugin),
      profile: options.profile,
      projectRoot,
      env,
    }));
  }

  if (options.commandFixture) {
    const plugin = options.preparedByName.get(options.commandFixture.pluginName)?.bundlePlugin;
    const command = plugin?.manifest.command;
    const { platform, scope } = options.profile;
    if (plugin && command?.mode === 'static' && command.runtimeConfig && command.platforms.some((target) => target === platform)) {
      const config = await resolveArtifactRenderConfig({
        pluginName: plugin.manifest.name, manifest: plugin.manifest, sourceId: plugin.sourceId,
        sourceIdentity: plugin.sourceIdentity, logicalIdentity: plugin.catalogLogicalIdentity,
        referencePlugins: installations.map(({ prepared }) => prepared.bundlePlugin),
        platform, scope, cwd: projectRoot, env,
      });
      const effectiveValues = Object.fromEntries(command.runtimeConfig.keys.filter((key) => Object.hasOwn(config.values, key))
        .map((key) => [key, config.values[key]]));
      const fields = Object.fromEntries(command.runtimeConfig.keys.map((key) => [key, config.schema?.[key]]));
      const { sourceRoot } = await readManagedCommandSource(plugin);
      const { outputRoot } = options.commandFixture;
      const nativeTools = plugin.manifest.nativeTools;
      await fs.copy(sourceRoot, path.join(outputRoot, 'command'), {
        dereference: false,
        overwrite: false,
        errorOnExist: true,
        filter: copyFilterExcludingOsMetadata,
      });
      await fs.writeJson(path.join(outputRoot, 'command.json'), {
        schemaVersion: 1, platform, command, effectiveValues, fields,
        ...(nativeTools && { nativeTools: { ...nativeTools, consumers: nativeTools.consumers.filter(({ kind }) => kind === 'plugin-command') } }),
      });
    }
  }

  const subjectRoot = options.profile.scope === 'project'
    ? projectRoot
    : await copyUserMaterializedArtifacts({
        scopeRoot,
        env,
        platform: options.profile.platform,
        pluginNames: installations.map(({ installation }) => installation.name),
      });
  const skillsRoot = path.join(subjectRoot, '.agents', 'skills');
  const materializedSkills = new Set(
    (await readDirectoryEntries(skillsRoot).catch(() => []))
      .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
      .map((entry) => entry.name),
  );
  for (const skill of options.requiredSkills) {
    if (!materializedSkills.has(skill)) {
      throw new Error(
        `Profile "${options.profile.id}" did not materialize required Skill "${skill}": ${preparation.flatMap((unit) => unit.unmet).filter((entry) => entry.kind === 'skill').map((entry) => `${entry.name ?? entry.id} (${entry.reasonCode})`).join(', ')}.`,
      );
    }
  }
  if (options.initializeGitRepository) {
    await initializeSubjectGitRepository(subjectRoot, env, [
      '.codex',
      ...[...materializedSkills].map((skill) => path.join('.agents', 'skills', skill)),
    ]);
  }

  const subject: AwSkillEvalMaterializedSubject = {
    root: path.relative(options.outputRoot, subjectRoot).split(path.sep).join('/'),
    preparation,
  };
  return subject;
}

export async function materializeAwSkillEvalSubject(
  options: MaterializeAwSkillEvalOptions,
): Promise<AwSkillEvalMaterializedSubject> {
  if (!PLATFORM_TARGETS.includes(options.profile.platform)) {
    throw new Error('Eval materialization requires an explicit canonical platform.');
  }
  const sourcePlugins = new Map<string, PluginMeta>();
  for (const plugin of options.plugins) {
    const name = plugin.manifest.name;
    if (sourcePlugins.has(name)) {
      throw new Error(`Duplicate plugin source for eval materialization: ${name}`);
    }
    sourcePlugins.set(name, plugin);
  }
  if (!sourcePlugins.has(options.plugin.manifest.name)) {
    throw new Error(`Owner plugin source is missing: ${options.plugin.manifest.name}`);
  }

  const requiredPluginNames = [...new Set(options.profile.plugins.map((plugin) => plugin.name))];
  const preparedByName = new Map<string, PreparedSkillPluginBundle>();
  try {
    const bundleEnv = await createIsolatedSkillEnv(
      options.env ?? process.env,
      path.join(options.workRoot, 'environment'),
    );
    for (const pluginName of requiredPluginNames) {
      const plugin = sourcePlugins.get(pluginName);
      if (!plugin) {
        throw new Error(
          `Eval manifest references repo-local plugin "${pluginName}" but no source was resolved.`,
        );
      }
      const prepared = await prepareSkillPluginBundle({
        plugin,
        plugins: options.plugins,
        workRoot: path.join(options.workRoot, pluginName),
        env: bundleEnv,
      });
      const sourceId = prepared.bundlePlugin.sourceId ?? 'eval-source';
      prepared.bundlePlugin = {
        ...prepared.bundlePlugin,
        sourceId,
        sourceIdentity: prepared.bundlePlugin.sourceIdentity ?? options.sourceIdentity,
        catalogLogicalIdentity: prepared.bundlePlugin.catalogLogicalIdentity ?? options.workspaceIdentity,
        pluginId: prepared.bundlePlugin.pluginId ?? `${sourceId}/${pluginName}`,
      };
      preparedByName.set(pluginName, prepared);
    }

    const owners = new Map<string, string>();
    for (const installation of options.profile.plugins) {
      const prepared = preparedByName.get(installation.name)!;
      const resolvedPlatform = await resolveBundlePlatformRoot(
        prepared.bundleRoot,
        options.profile.platform,
        { skills: './skills' },
      );
      const staticSkillsRoot = resolvedPlatform.skillsRoot!;
      const staticSkills = await fs.pathExists(staticSkillsRoot)
        ? await readDirectoryEntries(staticSkillsRoot)
        : [];
      const declaredSkills = [
        ...staticSkills.filter((entry) => entry.isDirectory()).map((entry) => entry.name),

      ];
      for (const skill of new Set(declaredSkills)) {
        const existing = owners.get(skill);
        if (existing && existing !== installation.name) {
          throw new Error(
            `Eval profile "${options.profile.id}" installs duplicate Skill key "${skill}" ` +
            `from plugins "${existing}" and "${installation.name}".`,
          );
        }
        owners.set(skill, installation.name);
      }
    }
    return await materializeProfile({
      preparedByName,
      requiredSkills: options.requiredSkills,
      profile: options.profile,
      outputRoot: options.outputRoot,
      baseEnv: options.env ?? process.env,
      initializeGitRepository: options.initializeGitRepository,
      commandFixture: options.commandFixture,
    });
  } finally {
    await Promise.all([...preparedByName.values()].map((prepared) => prepared.cleanup()));
  }
}

export function resolveMaterializedSubjectRoot(
  outputRoot: string,
  subject: AwSkillEvalMaterializedSubject,
): string {
  return path.resolve(outputRoot, subject.root);
}
