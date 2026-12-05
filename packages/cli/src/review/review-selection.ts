import path from 'node:path'

import {
  calculateCatalogWorkspaceSourceIdentity,
  expandSkillRuntimeSourceDirSync,
  isSkillIncludeMarkdown,
  scanSkillIncludeReferences,
  selectPluginConfigProfile,
  PLATFORM_TARGETS,
  getPluginConfigDependencyFields,
  readCatalogWorkspace,
  isAuthorOnlySkillDirectory,
  isSkillAuthorOnlyPath,
  resolveSupportedPlatforms,
  type CatalogWorkspace,
  type PluginMeta,
  type Scope,
} from '@lesliechan721/aw-plugin-core'
import { readDirectoryEntries, readDirectoryEntriesSync } from '@lesliechan721/aw-plugin-core/fs-entries'
import fs from 'fs-extra'

import {
  CatalogWorkspaceMissingError,
  resolveCatalogWorkspaceRoot,
  type CatalogWorkspaceResolution,
} from '../commands/catalog-workspace-resolution.js'
import { getProfileRenderScopes } from '../platforms/layout.js'
import { CLI_RESERVED_IMPORTS } from '../utils/manifest.js'
import { resolvePluginMetaDependencyClosure } from '../utils/plugin-dependencies.js'
import {
  createReviewProfile,
  normalizeReviewProfileConfig,
  resolveReviewPluginProfileConfig,
} from './review-profile.js'
import {
  ReviewSelectionError,
  type ReviewPlatform,
  type ReviewPluginProfileConfig,
  type ReviewProfile,
  type ReviewProfileConfig,
  type ReviewResolvedProfile,
  type ReviewSelectedSkill,
  type ReviewSelection,
  type ReviewSelectionTarget,
} from './review-types.js'

interface ReviewSkillDeclaration extends ReviewSelectedSkill {
  platform: ReviewPlatform
  scope: Scope
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function stripDotSlash(value: string): string {
  return value.replace(/^\.\//u, '')
}

function declarationKey(value: ReviewSkillDeclaration): string {
  return [value.pluginName, value.name, value.platform, value.scope, value.targetId ?? 'static'].join('\0')
}

async function directSkillDirectories(
  plugin: PluginMeta,
  collection: string,
): Promise<Array<{ name: string; path: string }>> {
  const root = path.join(plugin.rootDir, stripDotSlash(collection))
  const entries = await readDirectoryEntries(root)
  const skills: Array<{ name: string; path: string }> = []
  for (const entry of entries.sort((left, right) => compareText(left.name, right.name))) {
    const candidate = path.join(root, entry.name)
    const info = await fs.lstat(candidate)
    if (!entry.isDirectory() || !info.isDirectory() || info.isSymbolicLink()) {
      throw new ReviewSelectionError(
        'targetNotFound',
        `Skill collection contains an unsafe direct child: ${candidate}`,
      )
    }
    if (await isAuthorOnlySkillDirectory(candidate)) continue
    skills.push({ name: entry.name, path: await fs.realpath(candidate) })
  }
  return skills
}

async function inventoryPluginSkills(plugin: PluginMeta): Promise<ReviewSkillDeclaration[]> {
  const skills = plugin.manifest.skills ? await directSkillDirectories(plugin, plugin.manifest.skills) : []
  const declarations: ReviewSkillDeclaration[] = []
  for (const platform of [...resolveSupportedPlatforms(plugin.manifest)].sort(compareText)) {
    const shared = getProfileRenderScopes(platform, 'project')[0] === 'user'
    for (const skill of skills) {
      for (const scope of ['project', 'user'] as const) {
        declarations.push({
          plugin, pluginName: plugin.manifest.name, name: skill.name,
          sourcePath: skill.path, sourcePaths: [skill.path], sourceKind: 'source-skill',
          targetId: null, dynamic: false, delivery: 'static',
          configScope: shared ? 'user' : scope, configScopes: {}, refreshKeys: [], platform, scope,
        })
      }
    }
  }
  return declarations.sort((left, right) => compareText(declarationKey(left), declarationKey(right)))
}

async function inventorySkills(plugins: readonly PluginMeta[]): Promise<ReviewSkillDeclaration[]> {
  return (await Promise.all(plugins.map(inventoryPluginSkills))).flat()
    .sort((left, right) => compareText(declarationKey(left), declarationKey(right)))
}

async function canonicalTargetCandidate(cwd: string, target: string): Promise<string | null> {
  if (target === 'catalog') return null
  const candidate = path.resolve(cwd, target)
  const info = await fs.lstat(candidate).catch(() => null)
  if (!info) return null
  if (info.isSymbolicLink() || (!info.isDirectory() && !info.isFile())) {
    throw new ReviewSelectionError('targetNotFound', `Review target is unsafe: ${candidate}`)
  }
  return fs.realpath(candidate)
}

async function resolveWorkspace(options: {
  cwd: string
  target: string
  workspaceRoot?: string
}): Promise<{ resolution: CatalogWorkspaceResolution; workspace: CatalogWorkspace; candidate: string | null }> {
  const candidate = await canonicalTargetCandidate(options.cwd, options.target)
  let resolution: CatalogWorkspaceResolution
  try {
    resolution = await resolveCatalogWorkspaceRoot({
      cwd: options.workspaceRoot === undefined && candidate !== null
        ? (await fs.lstat(candidate)).isDirectory() ? candidate : path.dirname(candidate)
        : options.cwd,
      ...(options.workspaceRoot === undefined ? {} : { explicitRoot: options.workspaceRoot }),
      mode: 'existing',
    })
  } catch (error) {
    if (error instanceof CatalogWorkspaceMissingError) {
      throw new ReviewSelectionError(error.code, error.message, 3)
    }
    throw new ReviewSelectionError(
      'targetNotFound',
      error instanceof Error ? error.message : 'Catalog Workspace cannot be resolved.',
    )
  }
  try {
    return {
      resolution,
      workspace: await readCatalogWorkspace(resolution.workspaceRoot, {
        reservedImports: CLI_RESERVED_IMPORTS,
      }),
      candidate,
    }
  } catch (error) {
    throw new ReviewSelectionError(
      'targetNotFound',
      error instanceof Error ? error.message : 'Catalog Workspace is invalid.',
    )
  }
}

function uniqueSkillNames(skills: readonly string[] | undefined): string[] {
  const result: string[] = []
  for (const skill of skills ?? []) {
    if (skill.trim() === '') {
      throw new ReviewSelectionError('invalidArguments', 'Skill names must be non-empty.')
    }
    if (!result.includes(skill)) result.push(skill)
  }
  return result.sort(compareText)
}

function collectPluginSkillIncludeConsumers(plugin: PluginMeta): Map<string, Map<string, Set<ReviewPlatform>>> {
  // includeId -> Map<skillName, Set<platform>>
  const consumers = new Map<string, Map<string, Set<ReviewPlatform>>>()
  const declaredIncludes = plugin.manifest.buildConfig?.skillIncludes
  if (!declaredIncludes || Object.keys(declaredIncludes).length === 0 || !plugin.manifest.skills) {
    return consumers
  }
  const supportedPlatforms = [...resolveSupportedPlatforms(plugin.manifest)]
  const addConsumer = (includeId: string, skillName: string, platforms: readonly ReviewPlatform[]): void => {
    let bySkill = consumers.get(includeId)
    if (!bySkill) {
      bySkill = new Map()
      consumers.set(includeId, bySkill)
    }
    let platformSet = bySkill.get(skillName)
    if (!platformSet) {
      platformSet = new Set()
      bySkill.set(skillName, platformSet)
    }
    for (const platform of platforms) platformSet.add(platform)
  }

  const skillsRoot = path.join(plugin.rootDir, stripDotSlash(plugin.manifest.skills))
  if (fs.existsSync(skillsRoot)) {
    const visit = (skillName: string, skillRoot: string, relative = ''): void => {
      for (const entry of readDirectoryEntriesSync(path.join(skillRoot, relative))) {
        const file = relative ? path.posix.join(relative, entry.name) : entry.name
        if (isSkillAuthorOnlyPath(file)) continue
        if (entry.isDirectory()) {
          visit(skillName, skillRoot, file)
        } else if (entry.isFile() && isSkillIncludeMarkdown(file)) {
          const text = fs.readFileSync(path.join(skillRoot, file), 'utf8')
          for (const ref of scanSkillIncludeReferences(file, text)) {
            addConsumer(ref.id, skillName, supportedPlatforms)
          }
        }
      }
    }
    for (const entry of readDirectoryEntriesSync(skillsRoot)) {
      if (!entry.isDirectory()) continue
      const skillRoot = path.join(skillsRoot, entry.name)
      if (!fs.existsSync(path.join(skillRoot, 'SKILL.md'))) continue
      visit(entry.name, skillRoot)
    }
  }

  for (const entry of plugin.manifest.buildConfig?.skillRuntimeFiles ?? []) {
    const entryPlatforms = (entry.platforms?.length ? entry.platforms : supportedPlatforms) as ReviewPlatform[]
    if (entry.source && isSkillIncludeMarkdown(entry.target)) {
      const sourcePath = path.join(plugin.rootDir, stripDotSlash(entry.source))
      if (fs.existsSync(sourcePath) && fs.lstatSync(sourcePath).isFile()) {
        const text = fs.readFileSync(sourcePath, 'utf8')
        for (const ref of scanSkillIncludeReferences(entry.target, text)) {
          addConsumer(ref.id, entry.skill, entryPlatforms)
        }
      }
    } else if (entry.sourceDir) {
      for (const expanded of expandSkillRuntimeSourceDirSync(
        plugin.rootDir,
        entry.sourceDir,
        'buildConfig.skillRuntimeFiles.sourceDir',
      )) {
        const target = `${entry.target}/${expanded.relativePath}`
        if (!isSkillIncludeMarkdown(target)) continue
        const text = fs.readFileSync(expanded.canonicalSource.sourceRealPath, 'utf8')
        for (const ref of scanSkillIncludeReferences(target, text)) {
          addConsumer(ref.id, entry.skill, entryPlatforms)
        }
      }
    }
  }

  return consumers
}

function resolveStaticAssemblySourceConsumers(
  plugin: PluginMeta,
  candidatePath: string,
  platform?: ReviewPlatform,
): { matched: boolean; skills: Set<string> } {
  const supportedPlatforms = [...resolveSupportedPlatforms(plugin.manifest)]
  const matchingSkills = new Set<string>()
  let matched = false

  const matchesPlatform = (platforms: readonly ReviewPlatform[]): boolean =>
    platform === undefined || platforms.includes(platform)

  for (const entry of plugin.manifest.buildConfig?.skillRuntimeFiles ?? []) {
    const entryPlatforms = (entry.platforms?.length ? entry.platforms : supportedPlatforms) as ReviewPlatform[]
    if (entry.source) {
      if (path.resolve(plugin.rootDir, stripDotSlash(entry.source)) === candidatePath) {
        matched = true
        if (matchesPlatform(entryPlatforms)) matchingSkills.add(entry.skill)
      }
    } else if (entry.sourceDir) {
      const sourceDirRoot = path.resolve(plugin.rootDir, stripDotSlash(entry.sourceDir))
      if (sourceDirRoot === candidatePath) {
        matched = true
        if (matchesPlatform(entryPlatforms)) matchingSkills.add(entry.skill)
      } else {
        for (const expanded of expandSkillRuntimeSourceDirSync(
          plugin.rootDir,
          entry.sourceDir,
          'buildConfig.skillRuntimeFiles.sourceDir',
        )) {
          if (path.resolve(plugin.rootDir, stripDotSlash(expanded.source)) === candidatePath) {
            matched = true
            if (matchesPlatform(entryPlatforms)) matchingSkills.add(entry.skill)
            break
          }
        }
      }
    }
  }

  const declaredIncludes = plugin.manifest.buildConfig?.skillIncludes
  if (declaredIncludes) {
    const matchingIncludeIds = Object.entries(declaredIncludes)
      .filter(([, entry]) => path.resolve(plugin.rootDir, stripDotSlash(entry.source)) === candidatePath)
      .map(([id]) => id)
    if (matchingIncludeIds.length > 0) {
      matched = true
      const includeConsumers = collectPluginSkillIncludeConsumers(plugin)
      for (const includeId of matchingIncludeIds) {
        const bySkill = includeConsumers.get(includeId)
        if (!bySkill) continue
        for (const [skillName, platforms] of bySkill.entries()) {
          if (platform === undefined || platforms.has(platform)) {
            matchingSkills.add(skillName)
          }
        }
      }
    }
  }

  return { matched, skills: matchingSkills }
}

async function resolveTarget(options: {
  workspace: CatalogWorkspace
  target: string
  candidate: string | null
  skills: readonly string[]
  platform?: ReviewPlatform
  declarations: readonly ReviewSkillDeclaration[]
}): Promise<ReviewSelectionTarget> {
  if (options.target === 'catalog' || options.candidate === options.workspace.workspaceRoot) {
    return {
      kind: 'catalog',
      path: options.workspace.workspaceRoot,
      plugins: options.workspace.plugins,
    }
  }
  const named = options.workspace.plugins.find((plugin) => plugin.manifest.name === options.target)
  const plugin = named ?? options.workspace.plugins.find((entry) => entry.rootDir === options.candidate)
  if (plugin) return { kind: 'plugin', path: plugin.rootDir, plugins: [plugin] }
  if (options.candidate === null) {
    throw new ReviewSelectionError('targetNotFound', `Review target was not found: ${options.target}`)
  }

  const candidateInfo = await fs.lstat(options.candidate)
  const candidateRoot = candidateInfo.isFile() && path.basename(options.candidate) === 'SKILL.md'
    ? path.dirname(options.candidate)
    : options.candidate
  const matching = options.declarations.filter((entry) => entry.sourcePaths.includes(candidateRoot)
    || entry.sourcePaths.includes(options.candidate!))
  if (matching.length === 0) {
    const dynamicOwners = options.workspace.plugins.filter((plugin) => [
      ...(plugin.manifest.artifacts?.sourceDirs ?? []),
      ...(plugin.manifest.scripts?.artifacts?.render ? [plugin.manifest.scripts.artifacts.render.path] : []),
      ...(plugin.manifest.scripts?.fragments?.render ? [plugin.manifest.scripts.fragments.render.path] : []),
    ].some((entry) => path.resolve(plugin.rootDir, stripDotSlash(entry)) === options.candidate))
    if (dynamicOwners.length === 1) {
      if (options.skills.length > 1) throw new ReviewSelectionError('sourceSkillAmbiguous', 'Select one dynamic Skill for this source path.')
      return options.skills.length === 1
        ? { kind: 'skill', path: candidateRoot, plugins: dynamicOwners, skill: options.skills[0]! }
        : { kind: 'plugin', path: dynamicOwners[0]!.rootDir, plugins: dynamicOwners }
    }

    const staticMatches = options.workspace.plugins
      .map((entry) => ({ plugin: entry, ...resolveStaticAssemblySourceConsumers(entry, options.candidate!, options.platform) }))
      .filter((entry) => entry.matched)
    if (staticMatches.length === 1) {
      const [ownerMatch] = staticMatches
      if (options.skills.length > 1) {
        throw new ReviewSelectionError('sourceSkillAmbiguous', 'Select one Skill for this shared source path.')
      }
      if (options.skills.length === 1) {
        const requestedSkill = options.skills[0]!
        if (!ownerMatch!.skills.has(requestedSkill)) {
          throw new ReviewSelectionError(
            'invalidArguments',
            `Source path "${options.target}" is not consumed by Skill "${requestedSkill}"${options.platform ? ` on platform "${options.platform}"` : ''}.`,
          )
        }
        return { kind: 'skill', path: candidateRoot, plugins: [ownerMatch!.plugin], skill: requestedSkill }
      }
      return { kind: 'plugin', path: ownerMatch!.plugin.rootDir, plugins: [ownerMatch!.plugin] }
    }
  }
  if (matching.length === 0) {
    throw new ReviewSelectionError(
      'targetNotFound',
      'Review target is not a canonical Plugin, Catalog, source Skill, or declared artifact source.',
    )
  }
  const names = [...new Set(matching.map((entry) => entry.name))].sort(compareText)
  let skill: string
  if (names.length === 1) {
    skill = names[0]!
  } else {
    const requested = options.skills.filter((entry) => names.includes(entry))
    if (requested.length !== 1) {
      throw new ReviewSelectionError(
        'sourceSkillAmbiguous',
        `Source path maps to multiple Skills (${names.join(', ')}); select one with --skill.`,
      )
    }
    skill = requested[0]!
  }
  if (options.skills.some((entry) => entry !== skill)) {
    throw new ReviewSelectionError(
      'invalidArguments',
      `Source Skill target maps to "${skill}"; a different --skill cannot widen its scope.`,
    )
  }
  const owners = [...new Map(matching.filter((entry) => entry.name === skill)
    .map((entry) => [entry.pluginName, entry.plugin])).values()]
  if (owners.length !== 1) {
    throw new ReviewSelectionError('sourceSkillAmbiguous', 'Source Skill ownership is ambiguous.')
  }
  return {
    kind: 'skill',
    path: candidateRoot,
    plugins: owners,
    skill,
  }
}

async function readReviewConfig(options: {
  cwd: string
  configFile?: string
  config?: ReviewProfileConfig
}): Promise<ReviewProfileConfig> {
  if (options.configFile !== undefined && options.config !== undefined) {
    throw new ReviewSelectionError('invalidArguments', 'configFile and config cannot be used together.')
  }
  if (options.config !== undefined) {
    try {
      return normalizeReviewProfileConfig(options.config)
    } catch (error) {
      throw new ReviewSelectionError(
        'invalidConfig',
        error instanceof Error ? error.message : 'Review config is invalid.',
      )
    }
  }
  if (options.configFile === undefined) return {}
  const configPath = path.resolve(options.cwd, options.configFile)
  try {
    const info = await fs.lstat(configPath)
    if (!info.isFile() || info.isSymbolicLink()) throw new Error('Config path must be a regular file.')
    return normalizeReviewProfileConfig(await fs.readJson(configPath) as unknown)
  } catch (error) {
    throw new ReviewSelectionError(
      'invalidConfig',
      `Cannot read Review config "${configPath}": ${error instanceof Error ? error.message : 'invalid file'}`,
    )
  }
}

function validateConfigPlugins(
  workspace: CatalogWorkspace,
  config: ReviewProfileConfig,
  platform?: ReviewPlatform,
): void {
  for (const pluginName of Object.keys(config)) {
    const plugin = workspace.plugins.find((entry) => entry.manifest.name === pluginName)
    if (!plugin) {
      throw new ReviewSelectionError('invalidConfig', `Review config names unknown plugin "${pluginName}".`)
    }
    for (const selectedPlatform of platform ? [platform] : resolveSupportedPlatforms(plugin.manifest)) {
      resolveReviewPluginProfileConfig({ plugin, plugins: workspace.plugins, platform: selectedPlatform, scope: 'user', config, keys: [] })
    }
  }
}

function filterRequestedSkills(options: {
  target: ReviewSelectionTarget
  declarations: readonly ReviewSkillDeclaration[]
  skills: readonly string[]
}): ReviewSkillDeclaration[] {
  const pluginNames = new Set(options.target.plugins.map((plugin) => plugin.manifest.name))
  let candidates = options.declarations.filter((entry) => pluginNames.has(entry.pluginName))
  const requested = options.target.kind === 'skill' ? [options.target.skill!] : options.skills
  for (const skill of requested) {
    const owners = [...new Set(candidates.filter((entry) => entry.name === skill)
      .map((entry) => entry.pluginName))]
    if (owners.length === 0 && !options.target.plugins.some((plugin) => plugin.manifest.artifacts)) {
      throw new ReviewSelectionError('invalidArguments', `Selected Skill is not declared by the target: ${skill}`)
    }
    if (owners.length > 1) {
      throw new ReviewSelectionError(
        'invalidArguments',
        `Selected Skill name "${skill}" is owned by multiple target plugins: ${owners.sort(compareText).join(', ')}.`,
      )
    }
  }
  if (requested.length > 0) {
    const selected = new Set(requested)
    candidates = candidates.filter((entry) => selected.has(entry.name))
  }
  return candidates
}

function runtimeExportSource(workspace: CatalogWorkspace, pluginName: string, exportName: string): string | null {
  const provider = workspace.plugins.find((plugin) => plugin.manifest.name === pluginName)
  const entry = provider?.manifest.buildConfig?.runtimeExports?.find((item) => item.name === exportName)
  return provider && entry ? path.join(provider.rootDir, stripDotSlash(entry.source)) : null
}

function profileSources(options: {
  workspace: CatalogWorkspace
  skills: readonly ReviewSkillDeclaration[]
  plugins?: readonly PluginMeta[]
}): string[] {
  const sources = new Set<string>()
  const closure = resolvePluginMetaDependencyClosure(
    options.workspace.plugins,
    [...new Set((options.plugins ?? options.skills.map((skill) => skill.plugin)).map((plugin) => plugin.manifest.name))],
  )
  for (const plugin of closure) {
    sources.add(plugin.manifestPath)
    const build = plugin.manifest.scripts?.node?.build?.path
    if (build) sources.add(path.join(plugin.rootDir, stripDotSlash(build)))
    const fragmentsRender = plugin.manifest.scripts?.fragments?.render?.path
    if (fragmentsRender) sources.add(path.join(plugin.rootDir, stripDotSlash(fragmentsRender)))
    for (const entry of plugin.manifest.buildConfig?.buildImports ?? []) {
      const source = runtimeExportSource(options.workspace, entry.plugin, entry.export)
      if (source) sources.add(source)
    }
    for (const include of Object.values(plugin.manifest.buildConfig?.skillIncludes ?? {})) {
      sources.add(path.join(plugin.rootDir, stripDotSlash(include.source)))
    }
  }
  for (const skill of options.skills) {
    skill.sourcePaths.forEach((entry) => sources.add(entry))
    if (!skill.dynamic) {
      for (const entry of skill.plugin.manifest.buildConfig?.skillRuntimeFiles ?? []) {
        if (entry.skill !== skill.name || (entry.platforms?.length && !entry.platforms.includes(skill.platform))) continue
        if (entry.source) sources.add(path.join(skill.plugin.rootDir, stripDotSlash(entry.source)))
        if (entry.sourceDir) {
          for (const expanded of expandSkillRuntimeSourceDirSync(
            skill.plugin.rootDir,
            entry.sourceDir,
            'buildConfig.skillRuntimeFiles.sourceDir',
          )) {
            sources.add(path.join(skill.plugin.rootDir, stripDotSlash(expanded.source)))
          }
        }
        if (entry.import) {
          const source = runtimeExportSource(options.workspace, entry.import.plugin, entry.import.export)
          if (source) sources.add(source)
        }
      }
    }

  }
  for (const plugin of options.workspace.plugins) {
    if (!plugin.manifest.artifacts) continue
    sources.add(plugin.manifestPath)
    if (plugin.manifest.scripts?.artifacts?.render) sources.add(path.join(plugin.rootDir, stripDotSlash(plugin.manifest.scripts.artifacts.render.path)))
    for (const directory of plugin.manifest.artifacts.sourceDirs ?? []) sources.add(path.join(plugin.rootDir, stripDotSlash(directory)))
    for (const entry of plugin.manifest.artifacts.runtimeImports ?? []) {
      const source = runtimeExportSource(options.workspace, entry.plugin, entry.export)
      if (source) sources.add(source)
    }
  }
  return [...sources].sort(compareText)
}

function buildProfile(options: {
  workspace: CatalogWorkspace
  platform: ReviewPlatform
  scope: Scope
  skills: readonly ReviewSkillDeclaration[]
  config: ReviewProfileConfig
  plugins?: readonly PluginMeta[]
  requestedSkills?: readonly string[]
}): ReviewResolvedProfile {
  const selectedSkills = options.skills.map(({ platform: _platform, scope: _scope, ...skill }) => skill)
  const dynamicPlugins = (options.plugins ?? [...new Set(options.skills.map((skill) => skill.plugin))])
    .filter((plugin) => plugin.manifest.artifacts !== undefined)
  const configKeys = new Map<string, Set<string>>()
  for (const plugin of options.plugins ?? [...new Set(options.skills.map((skill) => skill.plugin))]) {
    const keys = new Set(plugin.manifest.artifacts?.configKeys ?? [])
    for (const binding of Object.values(plugin.manifest.fragments ?? {})) {
      for (const key of binding.configKeys ?? []) keys.add(key)
      const provider = options.workspace.plugins.find((entry) => entry.manifest.name === binding.plugin)
      const providerKeys = provider?.manifest.fragmentProviders?.[binding.provider]?.providerConfigKeys ?? []
      if (provider && providerKeys.length > 0) {
        for (const scope of getProfileRenderScopes(options.platform, options.scope)) {
          const providerScopeKey = `${provider.manifest.name}\0${scope}`
          configKeys.set(providerScopeKey, new Set([...configKeys.get(providerScopeKey) ?? [], ...providerKeys]))
        }
      }
    }
    const command = plugin.manifest.command
    if (command && command.platforms.some((platform) => platform === options.platform)) {
      const sharedKeys = new Set(configKeys.get(`${plugin.manifest.name}\0user`))
      if (command.mode === 'dynamic') for (const key of command.refreshKeys) sharedKeys.add(key)
      for (const key of command.runtimeConfig?.keys ?? []) sharedKeys.add(key)
      if (sharedKeys.size) configKeys.set(`${plugin.manifest.name}\0user`, sharedKeys)
    }
    if (keys.size || Object.keys(options.config[plugin.manifest.name] ?? {}).length) {
      for (const key of Object.keys(options.config[plugin.manifest.name] ?? {})) keys.add(key)
      for (const scope of getProfileRenderScopes(options.platform, options.scope)) {
        const scopeKey = `${plugin.manifest.name}\0${scope}`
        configKeys.set(scopeKey, new Set([...configKeys.get(scopeKey) ?? [], ...keys]))
      }
    }
  }
  for (const skill of selectedSkills.filter((entry) => entry.dynamic)) {
    for (const refreshKey of skill.refreshKeys) {
      const scope = skill.configScopes[refreshKey] ?? skill.configScope
      const dependencies = getPluginConfigDependencyFields(selectPluginConfigProfile(skill.plugin.manifest.config ?? { schemaVersion: 5, fields: {} }, options.platform), [refreshKey], {
        platform: options.platform,
        plugin: skill.pluginName,
        dependencies: skill.plugin.manifest.dependencies ?? [],
        plugins: Object.fromEntries(options.workspace.plugins.map((plugin) => [plugin.manifest.name, {
          definition: selectPluginConfigProfile(plugin.manifest.config ?? { schemaVersion: 5, fields: {} }, options.platform),
          dependencies: plugin.manifest.dependencies ?? [],
        }])),
      })
      for (const dependency of dependencies) {
        const dependencyScope = scope
        const key = `${dependency.plugin}\0${dependencyScope}`
        const keys = configKeys.get(key) ?? new Set<string>()
        keys.add(dependency.field)
        configKeys.set(key, keys)
      }
    }
  }
  for (const [key, keys] of [...configKeys]) {
    const [pluginName, scope] = key.split('\0') as [string, Scope]
    const plugin = options.workspace.plugins.find((entry) => entry.manifest.name === pluginName)!
    const definition = selectPluginConfigProfile(plugin.manifest.config ?? { schemaVersion: 5, fields: {} }, options.platform)
    const dependencies = getPluginConfigDependencyFields(definition, [...keys], {
      platform: options.platform, plugin: pluginName, dependencies: plugin.manifest.dependencies ?? [],
      plugins: Object.fromEntries(options.workspace.plugins.map((entry) => [entry.manifest.name, {
        definition: selectPluginConfigProfile(entry.manifest.config ?? { schemaVersion: 5, fields: {} }, options.platform),
        dependencies: entry.manifest.dependencies ?? [],
      }])),
    })
    for (const dependency of dependencies) {
      const dependencyKey = `${dependency.plugin}\0${scope}`
      const selected = configKeys.get(dependencyKey) ?? new Set<string>()
      selected.add(dependency.field)
      configKeys.set(dependencyKey, selected)
    }
  }
  const pluginConfigs: ReviewPluginProfileConfig[] = []
  for (const [key, keys] of [...configKeys].sort(([left], [right]) => compareText(left, right))) {
    const [pluginName, configScope] = key.split('\0') as [string, Scope]
    const plugin = options.workspace.plugins.find((entry) => entry.manifest.name === pluginName)!
    pluginConfigs.push(resolveReviewPluginProfileConfig({
      plugin,
      plugins: options.workspace.plugins,
      scope: configScope,
      platform: options.platform,
      config: options.config,
      keys: [...keys].sort(compareText),
    }))
  }
  const effectiveConfig: ReviewProfileConfig = {}
  for (const entry of pluginConfigs) {
    if (Object.keys(entry.overrides).length === 0) continue
    effectiveConfig[entry.pluginName] = {
      ...effectiveConfig[entry.pluginName],
      ...entry.overrides,
    }
  }
  const sources = profileSources({ workspace: options.workspace, skills: options.skills, plugins: options.plugins })
  return {
    profile: createReviewProfile({
      platform: options.platform,
      scope: options.scope,
      config: effectiveConfig,
      skills: selectedSkills,
      pluginConfigs,
      requestedSkills: options.requestedSkills ?? [],
    }),
    platform: options.platform,
    scope: options.scope,
    skills: selectedSkills,
    dynamicPlugins,
    requestedSkills: [...(options.requestedSkills ?? [])],
    pluginConfigs,
    sources,
  }
}

function groupProfiles(options: {
  workspace: CatalogWorkspace
  declarations: readonly ReviewSkillDeclaration[]
  platform?: ReviewPlatform
  scope?: Scope
  config: ReviewProfileConfig
  plugins: readonly PluginMeta[]
  requestedSkills: readonly string[]
}): ReviewResolvedProfile[] {
  const filtered = options.declarations.filter((entry) =>
    (options.platform === undefined || entry.platform === options.platform)
    && (options.scope === undefined || entry.scope === options.scope))
  const groups = new Map<string, ReviewSkillDeclaration[]>()
  for (const entry of filtered) {
    const key = `${entry.platform}\0${entry.scope}`
    const group = groups.get(key) ?? []
    if (!group.some((existing) => declarationKey(existing) === declarationKey(entry))) group.push(entry)
    groups.set(key, group)
  }
  for (const plugin of options.plugins) {
    for (const platform of resolveSupportedPlatforms(plugin.manifest)) {
      if (options.platform && options.platform !== platform) continue
      for (const scope of ['user', 'project'] as const) {
        if (options.scope && options.scope !== scope) continue
        if (!groups.has(`${platform}\0${scope}`)) groups.set(`${platform}\0${scope}`, [])
      }
    }
  }
  if (groups.size === 0 && (options.platform !== undefined || options.scope !== undefined)) {
    const requested = [options.platform, options.scope].filter(Boolean).join('/')
    throw new ReviewSelectionError('unsupportedProfile', `The selected target does not support profile ${requested}.`)
  }
  return [...groups.entries()].sort(([left], [right]) => compareText(left, right)).map(([key, skills]) => {
    const [platform, scope] = key.split('\0') as [ReviewPlatform, Scope]
    return buildProfile({ workspace: options.workspace, platform, scope, skills, config: options.config, plugins: options.plugins, requestedSkills: options.requestedSkills })
  })
}

export async function resolveReviewSelection(options: {
  cwd: string
  target: string
  workspaceRoot?: string
  skills?: readonly string[]
  platform?: ReviewPlatform
  scope?: Scope
  configFile?: string
  config?: ReviewProfileConfig
  env?: NodeJS.ProcessEnv
}): Promise<ReviewSelection> {
  void options.env
  if (options.platform !== undefined && !PLATFORM_TARGETS.includes(options.platform)) {
    throw new ReviewSelectionError('invalidArguments', `Unsupported Review platform: ${options.platform}`)
  }
  if (options.scope !== undefined && options.scope !== 'project' && options.scope !== 'user') {
    throw new ReviewSelectionError('invalidArguments', `Unsupported Review scope: ${options.scope}`)
  }
  const skills = uniqueSkillNames(options.skills)
  const { resolution, workspace, candidate } = await resolveWorkspace(options)
  const declarations = await inventorySkills(workspace.plugins)
  const target = await resolveTarget({
    workspace,
    target: options.target,
    candidate,
    skills,
    platform: options.platform,
    declarations,
  })
  try {
    const config = await readReviewConfig(options)
    validateConfigPlugins(workspace, config, options.platform)
    const selected = filterRequestedSkills({ target, declarations, skills })
    const profiles = groupProfiles({
      workspace,
      declarations: selected,
      plugins: target.plugins,
      requestedSkills: target.kind === 'skill' ? [target.skill!] : skills,
      platform: options.platform,
      scope: options.scope,
      config,
    })
    const sources = [...new Set(profiles.flatMap((profile) => profile.sources))].sort(compareText)
    return {
      workspace,
      workspaceResolvedFrom: resolution.workspaceRootResolvedFrom,
      sourceIdentity: await calculateCatalogWorkspaceSourceIdentity(workspace),
      target,
      profiles,
      sources,
    }
  } catch (error) {
    if (error instanceof ReviewSelectionError) throw error.withTarget(target)
    throw new ReviewSelectionError(
      'invalidArguments',
      error instanceof Error ? error.message : String(error),
    ).withTarget(target)
  }
}

export async function reviewBindingMatchesSelection(options: {
  workspace: CatalogWorkspace
  bindingProfile: ReviewProfile
  requestedProfile: ReviewResolvedProfile
  pluginName: string
  skill: string
}): Promise<boolean> {
  if (
    options.bindingProfile.platform !== options.requestedProfile.platform
    || options.bindingProfile.scope !== options.requestedProfile.scope
  ) return false
  const resolveLeaf = (
    config: ReviewProfileConfig,
  ): ReviewResolvedProfile | null => {
    const declarations = options.requestedProfile.skills.filter((entry) =>
      entry.pluginName === options.pluginName && entry.name === options.skill)
    if (declarations.length === 0 && !options.requestedProfile.dynamicPlugins.some((plugin) => plugin.manifest.name === options.pluginName)) return null
    const withProfile = declarations.map((entry) => ({
      ...entry,
      platform: options.requestedProfile.platform,
      scope: options.requestedProfile.scope,
    }))
    return buildProfile({
      workspace: options.workspace,
      platform: options.requestedProfile.platform,
      scope: options.requestedProfile.scope,
      skills: withProfile,
      config,
      plugins: [options.workspace.plugins.find((plugin) => plugin.manifest.name === options.pluginName)!],
      requestedSkills: options.bindingProfile.requestedSkills,
    })
  }
  try {
    const bound = resolveLeaf(options.bindingProfile.config)
    const requested = resolveLeaf(options.requestedProfile.profile.config)
    return bound !== null
      && requested !== null
      && bound.profile.inputDigest === requested.profile.inputDigest
  } catch {
    return false
  }
}
