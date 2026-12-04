import os from 'node:os'
import path from 'node:path'

import {
  assertEvalProviderSuiteKind,
  computeCanonicalDirectoryDigest,
  computeEvalFileDigest,
  computeEvalProviderDigest,
  createRuntimeSkillSnapshot,
  validateEvalSpecFile,
  validateSelectedCasesFile,
  type EvalSpec,
  type SelectedCasesDocument,
} from '@lesliechan721/agent-skill-eval'
import { readCatalogWorkspace, type PlatformTarget } from '@lesliechan721/aw-plugin-core'
import { copyFilterExcludingOsMetadata } from '@lesliechan721/aw-plugin-core/fs-entries'
import fs from 'fs-extra'

import {
  materializeAwSkillEvalSubject,
  resolveMaterializedSubjectRoot,
} from '../../scripts/aw-skill-eval-materializer.js'
import type { CatalogWorkspaceResolvedFrom } from './catalog-workspace-resolution.js'
import {
  assertNoSensitiveProfileConfig,
  readAwSkillEvalManifest,
  type AwSkillEvalManifestV1Profile,
  type AwSkillEvalManifestV1Suite,
} from '../eval/manifest-v1.js'
import type { PluginMeta } from '../types.js'
import { validatePortableSkillDirectory, validateSkillDirectory } from '../utils/dynamic-skill-tree.js'
import { CLI_RESERVED_IMPORTS } from '../utils/manifest.js'
import { normalizeReviewProfileConfig } from '../review/review-profile.js'
import { EVAL_COMMAND_FIXTURE } from '../review/eval-source-input.js'
import type { ReviewProfileConfig } from '../review/review-types.js'
import {
  resolveAwSourceBindingEvalProvider,
  resolveEvalProfileBindingInput,
  resolveEvalSourceBindingInput,
  resolveWorkspaceBindingSource,
  selectAwSourceBindingEvalCases,
  writeAwSourceBinding,
} from '../review/source-binding.js'

export interface SkillEvalSelection {
  workspaceRoot: string
  workspaceRootResolvedFrom: CatalogWorkspaceResolvedFrom
  pluginName: string
  skillName: string
  suiteId?: string
  profileId?: string
  configFile?: string
}

export interface PrepareSkillEvalOptions extends SkillEvalSelection {
  output: string
  cwd: string
  env?: NodeJS.ProcessEnv
  split?: string
  caseId?: string
  runs?: number
  baseline?: 'without-skill'
  previousVersion?: string
  timeoutMs?: number
  keepWorkspace?: boolean
}

export interface PrepareSkillEvalReceipt {
  schemaVersion: 1
  command: 'skill:eval:prepare'
  ok: true
  suite: string
  profile: string
  platform: PlatformTarget
  specPath: string
  targetDigest: string
  corpusDigest: string
  sourceBindingPath: string
  workspacePath?: string
}

export interface SkillEvalCommandTestHooks {
  beforePrepareCommit?: () => Promise<void>
}

let skillEvalCommandTestHooks: SkillEvalCommandTestHooks | undefined

export function setSkillEvalCommandTestHooksForTests(
  hooks: SkillEvalCommandTestHooks | undefined,
): void {
  skillEvalCommandTestHooks = hooks
}

interface ResolvedSelection {
  workspaceRoot: string
  workspaceIdentity: string
  metadataPath: string
  plugin: PluginMeta
  plugins: PluginMeta[]
  evalRoot: string
  manifestPath: string
  suite: AwSkillEvalManifestV1Suite
  profile: AwSkillEvalManifestV1Profile
  profileConfig: ReviewProfileConfig
  cases: SelectedCasesDocument
  defaults: { runs?: number; timeoutMs?: number }
  corpusPaths: string[]
}

async function validateEvalRuntimeSkill(root: string, platform: PlatformTarget): Promise<void> {
  if (platform === 'codex' || platform === 'claude') {
    await validateSkillDirectory(root, `${platform}.skill`, { ownerMarkerPolicy: 'ignore', requirementsReceiptPolicy: 'allow' })
  } else {
    await validatePortableSkillDirectory(root)
  }
}

function prettyJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`
}

function isPathInsideOrEqual(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (
    relative !== '..'
    && !relative.startsWith(`..${path.sep}`)
    && !path.isAbsolute(relative)
  )
}

function isStrictPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== '' && relative !== '..' &&
    !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function pathsOverlap(left: string, right: string): boolean {
  return isPathInsideOrEqual(left, right) || isPathInsideOrEqual(right, left)
}

async function assertNoSymlinkOutputPath(target: string): Promise<string> {
  const resolved = path.resolve(target)
  const parsed = path.parse(resolved)
  let current = parsed.root
  const segments = resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment)
    const info = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (!info) break
    if (info.isSymbolicLink()) throw new Error('Output path must not contain symbolic links.')
    if (index < segments.length - 1 && !info.isDirectory()) {
      throw new Error('Output parent must be a regular directory.')
    }
  }
  return resolved
}

async function resolvePhysicalPath(target: string): Promise<string> {
  let current = path.resolve(target)
  const suffix: string[] = []
  while (true) {
    const info = await fs.lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (info) {
      if (!info.isDirectory()) throw new Error('Output parent must be a regular directory.')
      return path.join(await fs.realpath(current), ...suffix)
    }
    const parent = path.dirname(current)
    if (parent === current) throw new Error('Output path has no existing directory ancestor.')
    suffix.unshift(path.basename(current))
    current = parent
  }
}

async function resolvePhysicalOutputPath(target: string): Promise<string> {
  await assertNoSymlinkOutputPath(target)
  return resolvePhysicalPath(target)
}

async function assertAbsentSafeOutputDirectory(options: {
  target: string
  cwd: string
  workspaceRoot: string
  pluginRoots: string[]
}): Promise<string> {
  const target = await resolvePhysicalOutputPath(options.target)
  const existing = await fs.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (existing) throw new Error('EvalSpec output already exists; refusing to replace foreign or existing content.')
  const [workspaceRoot, cwd, home, ...pluginRoots] = await Promise.all([
    fs.realpath(options.workspaceRoot),
    fs.realpath(options.cwd),
    resolvePhysicalPath(os.homedir()),
    ...options.pluginRoots.map((root) => fs.realpath(root)),
  ])
  const workspaceEvalRoot = path.join(workspaceRoot, '.aw', 'evals')
  const allowedWorkspaceOutput = isStrictPathInside(workspaceEvalRoot, target)
  const blocked = [
    path.parse(target).root,
    cwd,
    workspaceRoot,
    ...pluginRoots,
    home,
  ]
  if (
    blocked.some((entry) => isPathInsideOrEqual(target, entry))
    || (!allowedWorkspaceOutput && isPathInsideOrEqual(workspaceRoot, target))
    || pluginRoots.some((root) => isPathInsideOrEqual(root, target))
  ) {
    throw new Error('EvalSpec output target is too broad or overlaps source content.')
  }
  await fs.ensureDir(path.dirname(target))
  const rechecked = await resolvePhysicalOutputPath(target)
  if (rechecked !== target) throw new Error('EvalSpec output path changed while it was being prepared.')
  return rechecked
}

async function resolveSelection(options: PrepareSkillEvalOptions): Promise<ResolvedSelection> {
  const workspace = await readCatalogWorkspace(options.workspaceRoot, { reservedImports: CLI_RESERVED_IMPORTS })
  const plugin = workspace.plugins.find((entry) => entry.manifest.name === options.pluginName)
  if (!plugin) throw new Error(`Plugin "${options.pluginName}" is not a canonical plugin in this Catalog Workspace.`)
  const loaded = await readAwSkillEvalManifest({ plugin, skill: options.skillName })
  const suite = options.suiteId
    ? loaded.manifest.suites.find((entry) => entry.id === options.suiteId)
    : loaded.manifest.suites.length === 1
      ? loaded.manifest.suites[0]
      : undefined
  if (!suite) {
    throw new Error(options.suiteId
      ? `Eval suite "${options.suiteId}" does not exist.`
      : 'Eval manifest has multiple suites; --suite is required.')
  }
  const profileId = options.profileId ?? loaded.manifest.defaults.profile ?? (
    loaded.manifest.profiles.length === 1 ? loaded.manifest.profiles[0]!.id : undefined
  )
  if (!profileId) throw new Error('Eval profile is ambiguous; use --profile or defaults.profile.')
  const profile = loaded.manifest.profiles.find((entry) => entry.id === profileId)
  if (!profile) throw new Error(`Eval profile "${profileId}" does not exist.`)
  if (suite.profiles && !suite.profiles.includes(profile.id)) {
    throw new Error(`Eval suite "${suite.id}" does not support profile "${profile.id}".`)
  }
  if (profile.platform !== 'codex' && suite.kind !== 'custom-process') {
    throw new Error(`Eval suite "${suite.id}" has no supported backend for platform "${profile.platform}". Use an explicit custom-process provider for that platform.`)
  }
  assertNoSensitiveProfileConfig(profile, workspace.plugins)
  let profileConfig: ReviewProfileConfig = {}
  if (options.configFile !== undefined) {
    const configPath = path.resolve(options.cwd, options.configFile)
    const info = await fs.lstat(configPath)
    if (!info.isFile() || info.isSymbolicLink()) {
      throw new Error('Eval config file must be a regular non-symbolic-link file.')
    }
    profileConfig = normalizeReviewProfileConfig(await fs.readJson(configPath) as unknown)
    resolveEvalProfileBindingInput(profile, workspace.plugins, profileConfig)
  }
  return {
    workspaceRoot: workspace.workspaceRoot,
    workspaceIdentity: workspace.workspaceIdentity,
    metadataPath: workspace.metadataPath,
    plugin,
    plugins: workspace.plugins,
    evalRoot: loaded.evalRoot,
    manifestPath: loaded.manifestPath,
    suite,
    profile,
    profileConfig,
    cases: loaded.casesBySuite.get(suite.id)!,
    defaults: loaded.manifest.defaults,
    corpusPaths: loaded.manifest.suites.map((entry) => entry.cases),
  }
}

async function copyEvalWorkspace(
  selection: ResolvedSelection,
  destination: string,
): Promise<void> {
  const excluded = new Set([
    'manifest.json',
    ...selection.corpusPaths,
  ])
  await fs.copy(selection.evalRoot, destination, {
    dereference: false,
    overwrite: false,
    errorOnExist: true,
    filter: async (source) => {
      const relative = path.relative(selection.evalRoot, source).split(path.sep).join('/')
      if (relative === '') return true
      if (excluded.has(relative)) return false
      return copyFilterExcludingOsMetadata(source)
    },
  })
  await fs.ensureDir(destination)
  await computeCanonicalDirectoryDigest(destination)
}

export async function prepareSkillEval(options: PrepareSkillEvalOptions): Promise<PrepareSkillEvalReceipt> {
  if (options.runs !== undefined && (!Number.isSafeInteger(options.runs) || options.runs < 1)) {
    throw new Error('--runs must be a positive safe integer.')
  }
  if (options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)) {
    throw new Error('--timeout-ms must be a positive safe integer.')
  }
  if (options.baseline !== undefined && options.baseline !== 'without-skill') {
    throw new Error('--baseline only accepts without-skill.')
  }
  if (options.baseline && options.previousVersion) {
    throw new Error('--baseline and --previous-version are mutually exclusive.')
  }
  const selection = await resolveSelection(options)
  const source = await resolveWorkspaceBindingSource({
    workspaceRoot: selection.workspaceRoot,
    workspaceIdentity: selection.workspaceIdentity,
    metadataPath: selection.metadataPath,
    plugins: selection.plugins,
  })
  const profileBinding = resolveEvalProfileBindingInput(
    selection.profile, selection.plugins, selection.profileConfig,
  )
  const outputBoundary = {
    target: path.resolve(options.cwd, options.output),
    cwd: options.cwd,
    workspaceRoot: selection.workspaceRoot,
    pluginRoots: selection.plugins.map((plugin) => plugin.rootDir),
  }
  const finalOutput = await assertAbsentSafeOutputDirectory(outputBoundary)
  const operationRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-skill-eval-prepare-v1-'))
  const staging = await fs.mkdtemp(path.join(path.dirname(finalOutput), `.${path.basename(finalOutput)}.aw-eval-stage-`))
  let committed = false
  let keepOperationRoot = false
  try {
    const caseSelection = {
      split: options.split ?? null,
      caseId: options.caseId ?? null,
    }
    const selected = selectAwSourceBindingEvalCases(selection.cases, caseSelection)
    const selectedCasesPath = path.join(staging, 'cases.json')
    await fs.writeFile(selectedCasesPath, prettyJson(selected), { flag: 'wx' })
    const targetSourceRoot = path.join(operationRoot, 'materialized')
    const workRoot = path.join(operationRoot, 'work')
    const commandFixtureRoot = path.join(operationRoot, 'command-fixture')
    await Promise.all([fs.ensureDir(targetSourceRoot), fs.ensureDir(workRoot)])
    const requiredSkills = new Set([
      selection.cases.suite.unitUnderTest,
      ...(selection.cases.suite.participants ?? []),
    ])
    const materialized = await materializeAwSkillEvalSubject({
      plugin: selection.plugin,
      plugins: selection.plugins,
      profile: profileBinding.materializationProfile,
      requiredSkills,
      initializeGitRepository: selection.suite.kind === 'conversation',
      outputRoot: targetSourceRoot,
      workRoot,
      sourceIdentity: source.sourceIdentity,
      workspaceIdentity: source.workspaceIdentity,
      env: options.env,
      ...(selection.suite.kind === 'codex-workflow' && {
        commandFixture: { pluginName: selection.plugin.manifest.name, outputRoot: commandFixtureRoot },
      }),
    })
    const subjectSource = resolveMaterializedSubjectRoot(targetSourceRoot, materialized)
    const runtimeTarget = path.join(subjectSource, '.agents', 'skills', options.skillName)
    await validateEvalRuntimeSkill(runtimeTarget, selection.profile.platform)
    const targetRoot = path.join(staging, 'targets', 'current')
    const target = await createRuntimeSkillSnapshot(runtimeTarget, targetRoot)
    const subjectRoot = path.join(staging, 'workspace', 'subject')
    await fs.copy(subjectSource, subjectRoot, { dereference: false, errorOnExist: true, filter: copyFilterExcludingOsMetadata })
    await fs.remove(path.join(subjectRoot, '.agents', 'skills', options.skillName))
    await computeCanonicalDirectoryDigest(subjectRoot)
    const evalWorkspace = path.join(staging, 'workspace', 'eval')
    await copyEvalWorkspace(selection, evalWorkspace)
    if (await fs.pathExists(commandFixtureRoot)) {
      await fs.copy(commandFixtureRoot, path.join(evalWorkspace, EVAL_COMMAND_FIXTURE), { dereference: false, overwrite: false, errorOnExist: true, filter: copyFilterExcludingOsMetadata })
    }
    const workspaceDigest = await computeCanonicalDirectoryDigest(path.join(staging, 'workspace'))
    let baseline: EvalSpec['baseline'] = options.baseline
      ? { type: 'without-skill' }
      : { type: 'none' }
    if (options.previousVersion) {
      const source = path.resolve(options.cwd, options.previousVersion)
      const info = await fs.lstat(source).catch(() => null)
      if (!info?.isDirectory() || info.isSymbolicLink()) {
        throw new Error('Previous version must be a regular non-symbolic-link runtime Skill directory.')
      }
      const actualSource = await fs.realpath(source)
      if (pathsOverlap(actualSource, finalOutput)) throw new Error('Previous version must not overlap prepared output.')
      await validateEvalRuntimeSkill(actualSource, selection.profile.platform)
      const previous = await createRuntimeSkillSnapshot(actualSource, path.join(staging, 'targets', 'previous'))
      baseline = {
        type: 'previous-version',
        target: { path: 'targets/previous', digest: previous.digest },
      }
    }
    const runs = options.runs ?? selection.suite.runs ?? selection.defaults.runs ?? 1
    const timeoutMs = options.timeoutMs ?? selection.suite.timeoutMs ?? selection.defaults.timeoutMs ?? 120_000
    const provider = await resolveAwSourceBindingEvalProvider({
      evalRoot: selection.evalRoot,
      preparedEvalRoot: path.join(staging, 'workspace', 'eval'),
      suite: selection.suite,
    })
    const evalSourceInput = await resolveEvalSourceBindingInput({
      workspaceRoot: selection.workspaceRoot,
      evalRoot: selection.evalRoot,
      manifestPath: selection.manifestPath,
      suite: selection.suite,
      defaults: selection.defaults,
      cases: selection.cases,
      corpusPaths: selection.corpusPaths,
      selection: caseSelection,
      providerDigest: computeEvalProviderDigest(provider),
      preparedEvalRoot: path.join(staging, 'workspace', 'eval'),
    })
    assertEvalProviderSuiteKind(provider, selected.suite.kind)
    const spec: EvalSpec = {
      version: 1,
      source: {
        plugin: selection.plugin.manifest.name,
        skill: options.skillName,
        suite: selection.suite.id,
        profile: selection.profile.id,
      },
      workspace: { path: 'workspace', digest: workspaceDigest },
      target: { path: 'targets/current', digest: target.digest },
      cases: { path: 'cases.json', digest: await computeEvalFileDigest(selectedCasesPath) },
      provider,
      runs,
      timeoutMs,
      baseline,
      outputDir: 'output',
    }
    const specPath = path.join(staging, 'spec.json')
    await fs.writeFile(specPath, prettyJson(spec), { flag: 'wx' })
    const [specValidation, caseValidation] = await Promise.all([
      validateEvalSpecFile(specPath),
      validateSelectedCasesFile(selectedCasesPath),
    ])
    if (!specValidation.valid || !specValidation.calculated) {
      throw new Error(`Prepared EvalSpec is invalid: ${specValidation.errors.join('; ')}`)
    }
    if (!caseValidation.valid) {
      throw new Error(`Prepared selected cases are invalid: ${caseValidation.errors.join('; ')}`)
    }
    const sourceBinding = await writeAwSourceBinding({
      rootDir: staging,
      source,
      subject: {
        plugin: selection.plugin.manifest.name,
        skill: options.skillName,
        suite: selection.suite.id,
      },
      profile: profileBinding.profile,
      preparation: materialized.preparation,
      evalInput: evalSourceInput.input,
      artifacts: [
        { kind: 'eval-target', skill: options.skillName, path: 'targets/current' },
        { kind: 'eval-workspace', path: 'workspace' },
        { kind: 'eval-cases', path: 'cases.json' },
      ],
    })
    await skillEvalCommandTestHooks?.beforePrepareCommit?.()
    const currentSelection = await resolveSelection(options)
    const currentWorkspace = await readCatalogWorkspace(currentSelection.workspaceRoot, {
      reservedImports: CLI_RESERVED_IMPORTS,
    })
    const currentSource = await resolveWorkspaceBindingSource(currentWorkspace)
    const currentProfile = resolveEvalProfileBindingInput(
      currentSelection.profile,
      currentSelection.plugins,
      currentSelection.profileConfig,
    ).profile
    const currentProvider = await resolveAwSourceBindingEvalProvider({
      evalRoot: currentSelection.evalRoot,
      preparedEvalRoot: path.join(staging, 'workspace', 'eval'),
      suite: currentSelection.suite,
    })
    const currentEvalInput = await resolveEvalSourceBindingInput({
      workspaceRoot: currentSelection.workspaceRoot,
      evalRoot: currentSelection.evalRoot,
      manifestPath: currentSelection.manifestPath,
      suite: currentSelection.suite,
      defaults: currentSelection.defaults,
      cases: currentSelection.cases,
      corpusPaths: currentSelection.corpusPaths,
      selection: caseSelection,
      providerDigest: computeEvalProviderDigest(currentProvider),
      preparedEvalRoot: path.join(staging, 'workspace', 'eval'),
    })
    if (
      JSON.stringify(currentSource) !== JSON.stringify(source)
      || JSON.stringify(currentProfile) !== JSON.stringify(profileBinding.profile)
      || JSON.stringify(currentEvalInput.input) !== JSON.stringify(evalSourceInput.input)
    ) {
      throw new Error('Eval source or profile changed while the prepared output was staged.')
    }
    const recheckedOutput = await assertAbsentSafeOutputDirectory(outputBoundary)
    if (recheckedOutput !== finalOutput) {
      throw new Error('EvalSpec output path changed before commit.')
    }
    await fs.rename(staging, finalOutput)
    committed = true
    keepOperationRoot = options.keepWorkspace === true
    if (!keepOperationRoot) await fs.remove(operationRoot)
    return {
      schemaVersion: 1,
      command: 'skill:eval:prepare',
      ok: true,
      suite: selection.suite.id,
      profile: selection.profile.id,
      platform: selection.profile.platform,
      specPath: path.join(finalOutput, 'spec.json'),
      targetDigest: target.digest,
      corpusDigest: spec.cases.digest,
      sourceBindingPath: path.join(finalOutput, path.basename(sourceBinding.bindingPath)),
      ...(keepOperationRoot ? { workspacePath: operationRoot } : {}),
    }
  } finally {
    if (!committed) await Promise.allSettled([fs.remove(operationRoot), fs.remove(staging)])
  }
}
