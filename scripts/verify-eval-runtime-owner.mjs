#!/usr/bin/env node
import { assertPublicPackageVersions, captureCommand } from './release/common.mjs'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { scanJavaScriptImportSpecifiers } from '../packages/cli/authoring/scripts/lib/javascript-import-scanner.mjs'
import { compareStrictSemVer, parseStrictSemVer } from '../packages/cli/authoring/scripts/lib/semver.mjs'
import { validateDocumentedCommand } from '../packages/agent-skill-eval/dist/index.js'

const scriptPath = fileURLToPath(import.meta.url)
const repositoryRoot = path.resolve(path.dirname(scriptPath), '..')
const EVAL_PACKAGE_NAME = '@lesliechan721/agent-skill-eval'
const ALLOWED_CLI_EVAL_FORWARDER = 'commands/eval-forward.ts'
const ALLOWED_CLI_EVAL_SPECIFIER = `${EVAL_PACKAGE_NAME}/bin`
const CLI_SOURCE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs', '.tsx', '.jsx'])
const EXPECTED_AW_EVAL_PASSTHROUGH_COMMANDS = [
  'dev.eval.cases',
  'dev.eval.config',
  'dev.eval.drivers',
  'dev.eval.doctor',
  'dev.eval.run',
  'dev.eval.runs',
  'dev.eval.regrade',
  'dev.eval.reconcile',
  'dev.eval.compare',
  'dev.eval.status',
  'dev.eval.pricing',
  'dev.eval.report',
  'dev.eval.version',
]
const EXPECTED_EVAL_BIN_COMMANDS = [
  'version',
  'cases validate',
  'drivers inspect',
  'status',
  'runs clean',
  'pricing sync',
  'pricing show',
  'doctor',
  'config show',
  'config set-target',
  'config set-profile',
  'config set-judge',
  'config set-default-judge',
  'config unset',
  'run',
  'regrade',
  'reconcile',
  'compare',
  'report',
]
const EXPECTED_EVAL_SCHEMAS = [
  ['judge-output', 'judge-output.schema.json'],
  ['compare-output', 'compare-output.schema.json'],
  ['simulated-user-output', 'simulated-user-output.schema.json'],
]
const EXPECTED_AW_SKILL_EVAL_RUNNER_CAPABILITIES = [
  'aw.skill-eval.v4',
  'aw.skill-eval.v5',
  'aw.skill-eval.v6',
  'aw.skill-eval.v7',
  'aw.skill-eval.v8',
  'aw.skill-eval.v9',
  'aw.skill-eval.v10',
  'aw.skill-eval.v11',
]
const EXPECTED_AW_SKILL_EVAL_CLI_CAPABILITIES = [
  'aw.skill-eval.v4',
  'aw.skill-eval.v5',
  'aw.skill-eval.v6',
  'aw.skill-eval.v7',
  'aw.skill-eval.v8',
  'aw.skill-eval.v9',
  'aw.skill-eval.v10',
  'aw.skill-eval.v11',
]
const runnerSkillFiles = new Set([
  'README.md',
  'SKILL.md',
  'aw-plugin-requirements.json',
  'agents/openai.yaml',
  'references/triage.md',
  'references/suite-and-plan.md',
  'references/analysis-and-comparison.md',
  'references/execution-and-safety.md',
])
const runnerSkillDirectories = new Set(['agents', 'references'])
// Prose may name a command without providing a runnable example.
const inlineReferences = new Set([
  'aw command run',
  'aw dev eval',
  'aw dev eval materialize',
  'aw-skill-eval',
  ...['aw dev eval', 'aw-skill-eval'].flatMap((prefix) => [
    '...', ...EXPECTED_EVAL_BIN_COMMANDS, 'doctor --probe', 'run --resume',
    'regrade <runDir>', 'regrade --resume', 'compare <runDir>', 'compare --resume',
    'report --compare', 'report --no-reveal', 'report --breakdown',
  ].map((suffix) => prefix + ' ' + suffix)),
])

function isValidDocumentedAwEvalCommand(command) {
  if (command === 'aw dev eval materialize --help') return true
  if (!command.startsWith('aw dev eval ')) return false
  try {
    validateDocumentedCommand(command.slice('aw dev eval '.length))
    return true
  } catch {
    return false
  }
}

function isValidDocumentedStandaloneEvalCommand(command) {
  if (!command.startsWith('aw-skill-eval ')) return false
  try {
    validateDocumentedCommand(command.slice('aw-skill-eval '.length))
    return true
  } catch {
    return false
  }
}

function fail(message) {
  throw new Error(message)
}

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

async function collectSourceFiles(root, relative = '') {
  const directory = path.join(root, relative)
  const entries = await readdir(directory, { withFileTypes: true })
  const collected = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const entryRelative = relative ? `${relative}/${entry.name}` : entry.name
    const entryPath = path.join(root, entryRelative)
    const info = await lstat(entryPath)
    if (info.isSymbolicLink()) fail(`CLI source tree contains a symlink: ${entryRelative}`)
    if (entry.isDirectory()) {
      collected.push(...await collectSourceFiles(root, entryRelative))
      continue
    }
    if (entry.isFile() && CLI_SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      collected.push(entryRelative)
    }
  }
  return collected
}

export async function assertCliEvalImportBoundary(cliSrcRoot) {
  const canonicalRoot = await realpath(cliSrcRoot).catch((error) => {
    fail(`CLI source root is unavailable: ${error.message}`)
  })
  const files = await collectSourceFiles(canonicalRoot)
  let foundForwarder = false
  const loaders = new Set(['dynamic-import', 'require', 'require-resolve', 'create-require'])
  for (const relative of files) {
    const content = await readFile(path.join(canonicalRoot, relative), 'utf8')
    const imports = scanJavaScriptImportSpecifiers(content, { includeExpressions: true })
    const evalImports = imports.filter(({ specifier }) => specifier.includes('agent-skill-eval'))
    if (relative !== ALLOWED_CLI_EVAL_FORWARDER) {
      if (evalImports.length) {
        fail(
          `CLI source ${relative} must not import or reference ${EVAL_PACKAGE_NAME}; only ${ALLOWED_CLI_EVAL_FORWARDER} may resolve ${ALLOWED_CLI_EVAL_SPECIFIER}.`,
        )
      }
      continue
    }

    foundForwarder = true
    if (imports.some(({ kind }) => loaders.has(kind))) {
      fail(`CLI source ${relative} must not load modules dynamically in-process.`)
    }
    if (!evalImports.length || evalImports.some(({ kind, literal, specifier }) =>
      kind !== 'import-meta-resolve' || !literal || specifier !== ALLOWED_CLI_EVAL_SPECIFIER)) {
      fail(`CLI source ${relative} may only reference ${ALLOWED_CLI_EVAL_SPECIFIER} inside import.meta.resolve.`)
    }
  }

  if (!foundForwarder) {
    fail(`CLI source tree is missing ${ALLOWED_CLI_EVAL_FORWARDER}.`)
  }

  return {
    allowedFile: ALLOWED_CLI_EVAL_FORWARDER,
    allowedSpecifier: ALLOWED_CLI_EVAL_SPECIFIER,
    checkedFiles: files.length,
    verified: true,
  }
}

function parseMinimumPackageVersion(skill) {
  const matches = [...skill.matchAll(
    /@lesliechan721\/agent-skill-eval\s+>=\s*((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/gu,
  )]
  const versions = [...new Set(matches.map((match) => match[1]))]
  if (matches.length !== 1 || versions.length !== 1) {
    fail('Runner final SKILL.md must declare exactly one agent-skill-eval minimum version.')
  }
  parseStrictSemVer(versions[0], 'Runner agent-skill-eval minimum version')
  return versions[0]
}

async function assertRegularFile(filePath, label) {
  const info = await lstat(filePath).catch((error) => {
    fail(`${label} is missing: ${error.message}`)
  })
  if (info.isSymbolicLink() || !info.isFile()) fail(`${label} must be a regular non-symlink file.`)
  const contents = await readFile(filePath, 'utf8')
  if (!contents.trim()) fail(`${label} must not be empty.`)
  return contents
}

async function collectBundleFiles(root, relative = '') {
  const directory = path.join(root, relative)
  const entries = await readdir(directory, { withFileTypes: true })
  const collected = []
  for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
    const entryRelative = relative ? `${relative}/${entry.name}` : entry.name
    const entryPath = path.join(root, entryRelative)
    const info = await lstat(entryPath)
    if (info.isSymbolicLink()) fail(`Runner final Skill contains a symlink: ${entryRelative}`)
    if (entry.isDirectory()) {
      if (!runnerSkillDirectories.has(entryRelative)) {
        fail(`Runner final Skill contains an unexpected directory: ${entryRelative}`)
      }
      collected.push(...await collectBundleFiles(root, entryRelative))
      continue
    }
    if (!entry.isFile()) fail(`Runner final Skill contains a non-regular entry: ${entryRelative}`)
    if (!runnerSkillFiles.has(entryRelative)) {
      fail(`Runner final Skill contains an unexpected file: ${entryRelative}`)
    }
    collected.push(entryRelative)
  }
  return collected
}

const shellFenceLanguages = new Set([
  '',
  'bash',
  'bat',
  'cmd',
  'console',
  'powershell',
  'ps1',
  'pwsh',
  'sh',
  'shell',
  'shell-session',
  'terminal',
  'zsh',
])

function looksLikeInlineShellCommand(candidate) {
  const normalized = candidate.trim()
  if (normalized === '' || /^[{[]/u.test(normalized)) return false
  if (/^(?:aw|aw-skill-eval)\s/u.test(normalized)) return true
  if (/^(?:bash|bun|deno|env|node|npm|npx|pnpm|pwsh|python3?|sh|zsh)\s/u.test(normalized)) return true
  if (/^\/(?:bin|sbin|usr\/(?:local\/)?bin|opt\/homebrew\/bin)\/[A-Za-z0-9._-]+(?:\s|$)/u.test(normalized)) return true
  if (/^(?:\.\/)?(?:assets|providers|schemas|scripts)\/[A-Za-z0-9._/-]+$/u.test(normalized)) {
    return true
  }
  if (/^(?:\.\/)?(?:assets|providers|schemas|scripts)\/[A-Za-z0-9._/-]+\s/u.test(normalized)) {
    return true
  }
  return false
}

function markdownCommandCandidates(markdown) {
  const candidates = []
  let fence = null
  for (const sourceLine of markdown.split(/\r?\n/u)) {
    let line = sourceLine
    while (/^ {0,3}>[ \t]?/u.test(line)) line = line.replace(/^ {0,3}>[ \t]?/u, '')
    if (fence) {
      const closing = line.match(/^ {0,3}(`+|~+)[ \t]*$/u)
      if (closing && closing[1][0] === fence.marker && closing[1].length >= fence.length) {
        fence = null
      } else if (fence.capturesCommands) {
        candidates.push(line)
      }
      continue
    }

    const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/u)
    if (opening && (opening[1][0] === '~' || !opening[2].includes('`'))) {
      const language = opening[2].trim().split(/\s+/u, 1)[0]?.toLowerCase() ?? ''
      if (/^(?:[cm]?js|javascript|typescript|ts|python|py|node|deno|ruby|go)$/u.test(language)) {
        fail('Runner references must not contain embedded executable code.')
      }
      fence = {
        marker: opening[1][0],
        length: opening[1].length,
        capturesCommands: shellFenceLanguages.has(language),
      }
      continue
    }

    const indented = line.match(/^(?: {4}|\t)(.*)$/u)
    if (indented) {
      candidates.push(indented[1])
      continue
    }

    for (const match of line.matchAll(/(`+)([^`\n]*?)\1/gu)) {
      if (!inlineReferences.has(match[2]) && looksLikeInlineShellCommand(match[2])) candidates.push(match[2])
    }
  }
  return candidates.map((candidate) => candidate
    .trim()
    .replace(/^(?:[-*+]\s+|\$\s+|>\s+)/u, ''))
    .filter(Boolean)
}

function shellCommandSegments(candidate) {
  return candidate
    .split(/&&|\|\||;/u)
    .map((segment) => segment.trim())
    .filter(Boolean)
}

export function assertRunnerCommands(markdown, file = 'SKILL.md') {
  if (/["']\$schema["']\s*:/u.test(markdown)) fail(`Runner final ${file} contains an embedded schema.`)
  for (const candidate of markdownCommandCandidates(markdown)) {
    for (const command of shellCommandSegments(candidate)) {
      if (command.includes('|')) fail(`Runner final ${file} contains an undocumented pipe: ${candidate}`)
      const executable = command.split(/\s+/u, 1)[0]
      if (executable === 'aw') {
        if (!isValidDocumentedAwEvalCommand(command)) {
          fail(`Runner final ${file} contains an undocumented aw command: ${command}`)
        }
        continue
      }
      if (executable === 'aw-skill-eval') {
        if (!isValidDocumentedStandaloneEvalCommand(command)) {
          fail(`Runner final ${file} contains an undocumented aw-skill-eval command: ${command}`)
        }
        continue
      }
      fail(`Runner final ${file} shell commands must directly execute aw or aw-skill-eval: ${candidate}`)
    }
  }
}

function containsSchemaMarker(value) {
  if (!value || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(containsSchemaMarker)
  if (Object.hasOwn(value, '$schema')) return true
  return Object.values(value).some(containsSchemaMarker)
}

export async function assertRunnerSkillBundle(skillRoot) {
  const canonicalRoot = await realpath(skillRoot).catch((error) => {
    fail(`Runner final Skill root is unavailable: ${error.message}`)
  })
  const rootInfo = await lstat(skillRoot)
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    fail('Runner final Skill root must be a regular directory.')
  }

  const skill = await assertRegularFile(path.join(canonicalRoot, 'SKILL.md'), 'Runner final SKILL.md')
  const readme = await assertRegularFile(path.join(canonicalRoot, 'README.md'), 'Runner final README.md')
  await assertRegularFile(
    path.join(canonicalRoot, 'agents', 'openai.yaml'),
    'Runner final agents/openai.yaml',
  )
  const entries = await collectBundleFiles(canonicalRoot)

  for (const file of runnerSkillFiles) {
    if (!entries.includes(file)) fail('Runner final Skill is missing ' + file)
  }
  for (const entry of entries) {
    const extension = path.extname(entry).toLowerCase()
    if (extension === '.md') {
      const markdown = entry === 'SKILL.md' ? skill
        : entry === 'README.md' ? readme
        : await readFile(path.join(canonicalRoot, entry), 'utf8')
      assertRunnerCommands(markdown, entry)
    } else if (extension === '.json') {
      const value = JSON.parse(await readFile(path.join(canonicalRoot, entry), 'utf8'))
      const capabilities = value.requiredCapabilities
      const required = [...EXPECTED_AW_SKILL_EVAL_RUNNER_CAPABILITIES, 'aw.cli-output.v2']
      const allowedEvalCapabilities = new Set(EXPECTED_AW_SKILL_EVAL_RUNNER_CAPABILITIES)
      if (!Array.isArray(capabilities)
        || required.some((id) => !capabilities.includes(id))
        || capabilities.some((id) => id.startsWith('aw.skill-eval.') && !allowedEvalCapabilities.has(id))) {
        fail(`Runner requires ${required.join(', ')}.`)
      }
      if (containsSchemaMarker(value)) {
        fail(`Runner final Skill contains a machine schema marker: ${entry}`)
      }
    }
  }

  return {
    minimumPackageVersion: parseMinimumPackageVersion(skill),
    files: entries,
  }
}

export function assertCompatibleRuntimeVersion({
  packageVersion,
  minimumPackageVersion,
}) {
  parseStrictSemVer(packageVersion, 'agent-skill-eval package version')
  parseStrictSemVer(minimumPackageVersion, 'Runner agent-skill-eval minimum version')
  if (compareStrictSemVer(packageVersion, minimumPackageVersion) < 0) {
    fail(`agent-skill-eval ${packageVersion} does not satisfy Runner >= ${minimumPackageVersion}.`)
  }
}

const EVAL_CLI_FIXTURES_ROOT = path.join(
  'plugins',
  'aw-skill-eval-runner',
  'skills',
  'aw-skill-eval',
  'evals',
  'fixtures',
)
const DISCOVER_CLI_FIXTURE_RELATIVE = path.join(EVAL_CLI_FIXTURES_ROOT, 'discover-cli-bin')
const ENVELOPE_CLI_FIXTURE_RELATIVE = path.join(EVAL_CLI_FIXTURES_ROOT, 'envelope-cli-bin')
const EVAL_PROBE_TIMEOUT_MS = 15_000
const EFFECTIVE_ENDPOINT_CHANNELS = new Set(['api-key', 'oauth', 'local-proxy', 'unknown'])

function isolatedEvalProbeEnv(tempHome) {
  const env = {
    PATH: '',
    HOME: tempHome,
    XDG_CONFIG_HOME: path.join(tempHome, '.config'),
  }
  if (process.platform === 'win32') {
    env.USERPROFILE = tempHome
    env.APPDATA = path.join(tempHome, 'AppData', 'Roaming')
    for (const key of ['SystemRoot', 'WINDIR', 'ComSpec']) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  return env
}

async function withIsolatedProbeContext(run) {
  const tempBase = await realpath(os.tmpdir())
  const root = await mkdtemp(path.join(tempBase, 'aw-eval-owner-probe-'))
  try {
    return await run({
      cwd: root,
      env: isolatedEvalProbeEnv(root),
    })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

function normalizeAwHelpCommands(commands) {
  if (!Array.isArray(commands)) return []
  return commands.map((entry) => ({
    command: entry?.command,
    name: entry?.name,
    passthroughExitCode: entry?.passthroughExitCode === true,
  }))
}

function normalizeEvalHelpOverview(commands) {
  if (!Array.isArray(commands)) return []
  return commands.map((entry) => (typeof entry === 'string' ? entry : entry?.command)).filter(Boolean)
}

function normalizeEvalCommandHelp(payload) {
  if (!payload || typeof payload !== 'object') return null
  return {
    command: payload.command,
    ...(Array.isArray(payload.subcommands)
      ? { subcommands: payload.subcommands.map((entry) => (typeof entry === 'string' ? entry : entry?.name)).filter(Boolean) }
      : {}),
    ...(Array.isArray(payload.options)
      ? { options: payload.options.map((entry) => (typeof entry === 'string' ? entry : entry?.flag)).filter(Boolean).sort() }
      : {}),
  }
}

function hasValidEffectiveEndpointShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const validProvider = value.provider === null
    || (typeof value.provider === 'string' && value.provider.trim().length > 0)
  const validChannel = typeof value.channel === 'string' && EFFECTIVE_ENDPOINT_CHANNELS.has(value.channel)
  const validBaseUrlHost = value.baseUrlHost === null
    || (typeof value.baseUrlHost === 'string' && value.baseUrlHost.trim().length > 0)
  return validProvider && validChannel && validBaseUrlHost
}

function summarizeEffectiveEndpointPresence(entry) {
  if (!Object.hasOwn(entry ?? {}, 'effectiveEndpoint') || entry.effectiveEndpoint === undefined) {
    return 'omitted'
  }
  return hasValidEffectiveEndpointShape(entry.effectiveEndpoint) ? 'present' : 'invalid'
}

function normalizeDriverDescriptors(drivers) {
  if (!Array.isArray(drivers)) return []
  return drivers.map((entry) => ({
    driver: entry?.driver,
    ...(entry?.acpPreset ? { acpPreset: entry.acpPreset } : {}),
    judgeSafety: entry?.judgeSafety,
    readonlyFsEnforced: entry?.readonlyFsEnforced,
    explicitSkillInjection: entry?.explicitSkillInjection,
    instructionsInjection: entry?.instructionsInjection,
    explicitCompaction: entry?.explicitCompaction,
    effectiveEndpoint: summarizeEffectiveEndpointPresence(entry),
  }))
}

function formatDriverKey(entry) {
  return entry?.acpPreset ? `${entry.driver}/${entry.acpPreset}` : String(entry?.driver)
}

async function runJsonProbe(entryPath, args, label, probe) {
  const { stdout } = await captureCommand(process.execPath, [entryPath, ...args], {
    cwd: probe.cwd,
    env: probe.env,
    replaceEnv: true,
    timeoutMs: EVAL_PROBE_TIMEOUT_MS,
  }).catch((error) => {
    fail(`${label} failed (${args.join(' ')}): ${error.message}`)
  })
  try {
    return JSON.parse(stdout)
  } catch (error) {
    fail(`${label} returned invalid JSON (${args.join(' ')}): ${error.message}`)
  }
}

export async function assertEvalCliStubParity({ fixtureName = 'discover-cli-bin', fixtureDir, expected }) {
  const rootInfo = await lstat(fixtureDir).catch((error) => {
    fail(`${fixtureName} fixture directory is unavailable (${fixtureDir}): ${error.message}`)
  })
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    fail(`${fixtureName} fixture directory must be a regular non-symlink directory: ${fixtureDir}`)
  }

  const awStub = path.join(fixtureDir, 'aw')
  const evalStub = path.join(fixtureDir, 'aw-skill-eval')
  for (const [name, stubPath] of [['aw', awStub], ['aw-skill-eval', evalStub]]) {
    const info = await lstat(stubPath).catch((error) => {
      fail(`${fixtureName}/${name} is missing (${stubPath}): ${error.message}`)
    })
    if (!info.isFile() || info.isSymbolicLink()) {
      fail(`${fixtureName}/${name} must be a regular non-symlink file: ${stubPath}`)
    }
  }

  const expectedAwCommands = normalizeAwHelpCommands(expected.awHelpCommands)
  const expectedForwardedNames = expectedAwCommands
    .filter((entry) => entry.passthroughExitCode)
    .map((entry) => entry.name)
  const expectedCapabilities = expected.evalCapabilities
  const expectedEvalHelp = normalizeEvalHelpOverview(expected.evalHelpCommands)
  const expectedEvalCommandHelp = Object.fromEntries(
    Object.entries(expected.evalCommandHelp ?? {}).map(([key, value]) => [key, normalizeEvalCommandHelp(value)]),
  )
  const expectedDrivers = normalizeDriverDescriptors(expected.drivers)
  if (expectedDrivers.some((entry) => entry.effectiveEndpoint === 'invalid')) {
    fail('Built aw-skill-eval drivers inspect returned an invalid effectiveEndpoint shape.')
  }

  await withIsolatedProbeContext(async (probe) => {
    const awGroupHelp = await runJsonProbe(
      awStub,
      ['dev', 'eval', '--help', '--json'],
      `${fixtureName}/aw (${awStub})`,
      probe,
    )
    const actualAwCommands = normalizeAwHelpCommands(awGroupHelp?.data?.commands)
    if (
      awGroupHelp?.status !== 'success'
      || JSON.stringify(actualAwCommands) !== JSON.stringify(expectedAwCommands)
    ) {
      fail(
        `${fixtureName}/aw (${awStub}) dev eval --help --json drifted from built aw CLI. `
        + `Expected ${JSON.stringify(expectedAwCommands)}, received ${JSON.stringify(actualAwCommands)}. `
        + `Update ${fixtureName}/aw to mirror packages/cli/dist/index.js dev eval --help --json.`,
      )
    }

    for (const forwardedName of expectedForwardedNames) {
      const subHelp = await runJsonProbe(
        awStub,
        ['dev', 'eval', forwardedName, '--help', '--json'],
        `${fixtureName}/aw (${awStub})`,
        probe,
      )
      const actualSubHelp = normalizeEvalCommandHelp(subHelp)
      const expectedSubHelp = expectedEvalCommandHelp[forwardedName]
      if (!expectedSubHelp || JSON.stringify(actualSubHelp) !== JSON.stringify(expectedSubHelp)) {
        fail(
          `${fixtureName}/aw (${awStub}) dev eval ${forwardedName} --help --json drifted from built aw-skill-eval ${forwardedName} --help --json. `
          + `Expected ${JSON.stringify(expectedSubHelp)}, `
          + `received ${JSON.stringify(actualSubHelp ?? subHelp)}. `
          + `Update passthroughCommands and help metadata in ${fixtureName}/aw and ${fixtureName}/aw-skill-eval.`,
        )
      }
    }

    for (const [name, stubPath, prefix] of [
      ['aw', awStub, ['dev', 'eval']],
      ['aw-skill-eval', evalStub, []],
    ]) {
      const label = `${fixtureName}/${name} (${stubPath})`

      if (name === 'aw-skill-eval') {
        const help = await runJsonProbe(stubPath, ['--help', '--json'], label, probe)
        const actualOverview = normalizeEvalHelpOverview(help?.commands)
        if (JSON.stringify(actualOverview) !== JSON.stringify(expectedEvalHelp)) {
          fail(
            `${label} --help --json drifted from built aw-skill-eval --help --json. `
            + `Expected ${JSON.stringify(expectedEvalHelp)}, received ${JSON.stringify(actualOverview)}. `
            + `Update help commands in ${fixtureName}/${name}.`,
          )
        }
        for (const [cmdKey, expectedCmd] of Object.entries(expectedEvalCommandHelp)) {
          const actualCmd = normalizeEvalCommandHelp(
            await runJsonProbe(stubPath, [...cmdKey.split(' '), '--help', '--json'], label, probe),
          )
          if (JSON.stringify(actualCmd) !== JSON.stringify(expectedCmd)) {
            fail(
              `${label} ${cmdKey} --help --json drifted from built aw-skill-eval ${cmdKey} --help --json. `
              + `Expected ${JSON.stringify(expectedCmd)}, received ${JSON.stringify(actualCmd)}. `
              + `Update help metadata in ${fixtureName}/${name}.`,
            )
          }
        }
      }

      const version = await runJsonProbe(stubPath, [...prefix, 'version', '--json'], label, probe)
      if (
        version?.name !== EVAL_PACKAGE_NAME
        || !Array.isArray(version?.capabilities)
        || JSON.stringify(version.capabilities) !== JSON.stringify(expectedCapabilities)
      ) {
        fail(
          `${label} version --json drifted from built aw-skill-eval version --json. `
          + `Expected name=${EVAL_PACKAGE_NAME} capabilities=${JSON.stringify(expectedCapabilities)}, `
          + `received name=${JSON.stringify(version?.name)} capabilities=${JSON.stringify(version?.capabilities)}. `
          + `Update version --json output in ${fixtureName}/${name}.`,
        )
      }

      for (const [probeName, probeArgs] of [
        ['drivers inspect --json', [...prefix, 'drivers', 'inspect', '--json']],
        ['doctor --json', [...prefix, 'doctor', '--json']],
      ]) {
        const probed = await runJsonProbe(stubPath, probeArgs, label, probe)
        const actualDrivers = normalizeDriverDescriptors(probed?.drivers)
        if (JSON.stringify(actualDrivers) !== JSON.stringify(expectedDrivers)) {
          fail(
            `${label} ${probeName} drifted from built aw-skill-eval drivers inspect --no-config --json. `
            + `Expected drivers=${JSON.stringify(expectedDrivers.map(formatDriverKey))} (${JSON.stringify(expectedDrivers)}), `
            + `received drivers=${JSON.stringify(actualDrivers.map(formatDriverKey))} (${JSON.stringify(actualDrivers)}). `
            + `Update built-in drivers, safety capabilities, and effectiveEndpoint summary in ${fixtureName}/${name}.`,
          )
        }
      }
    }
  })

  return {
    fixtureDir,
    stubs: ['aw', 'aw-skill-eval'],
    capabilities: [...expectedCapabilities],
    driverKeys: expectedDrivers.map(formatDriverKey),
    verified: true,
  }
}

export async function verifyEvalRuntimeOwner() {
  const evalRoot = path.join(repositoryRoot, 'packages', 'agent-skill-eval')
  const evalApiPath = path.join(evalRoot, 'dist', 'index.js')
  const closureValidatorPath = path.join(
    repositoryRoot,
    'packages',
    'cli',
    'dist',
    'src',
    'utils',
    'runtime-skill-closure.js',
  )
  const runnerRoot = path.join(
    repositoryRoot,
    'packages',
    'cli',
    'plugins-dist',
    'plugins',
    'aw-skill-eval-runner',
  )
  const packageJson = JSON.parse(await readFile(path.join(evalRoot, 'package.json'), 'utf8'))
  if (packageJson.name !== EVAL_PACKAGE_NAME) {
    fail(`Built Eval runtime package identity must be ${EVAL_PACKAGE_NAME}.`)
  }
  const evalApi = await import(pathToFileURL(evalApiPath).href)

  await assertPublicPackageVersions(repositoryRoot)
  const cliRoot = path.join(repositoryRoot, 'packages', 'cli')
  const cli = JSON.parse(await readFile(path.join(cliRoot, 'package.json'), 'utf8'))
  if (!cli.dependencies?.[packageJson.name] || cli.devDependencies?.[packageJson.name]) {
    fail('AW CLI must forward to the locked Eval package via dependencies only.')
  }
  const cliImportBoundary = await assertCliEvalImportBoundary(path.join(cliRoot, 'src'))

  const { IMPLEMENTED_AW_CAPABILITIES } = await import('../packages/cli/dist/src/commands/aw-capabilities.js')
  const { stdout } = await captureCommand(process.execPath, [path.join(cliRoot, 'dist/index.js'), 'dev', 'eval', '--help', '--json'])
  const help = JSON.parse(stdout)
  const helpCommands = Array.isArray(help?.data?.commands) ? help.data.commands : []
  const hasMaterialize = helpCommands.some(
    (entry) => entry.command === 'dev.eval.materialize' && !entry.passthroughExitCode,
  )
  const hasAllForwarded = EXPECTED_AW_EVAL_PASSTHROUGH_COMMANDS.every((command) =>
    helpCommands.some((entry) => entry.command === command && entry.passthroughExitCode === true),
  )
  if (
    EXPECTED_AW_SKILL_EVAL_CLI_CAPABILITIES.some((id) => !IMPLEMENTED_AW_CAPABILITIES.includes(id))
    || help.status !== 'success'
    || helpCommands.length !== EXPECTED_AW_EVAL_PASSTHROUGH_COMMANDS.length + 1
    || !hasMaterialize
    || !hasAllForwarded
  ) {
    fail(
      `AW must expose ${EXPECTED_AW_SKILL_EVAL_CLI_CAPABILITIES.join(', ')} through aw dev eval materialize and the ${EXPECTED_AW_EVAL_PASSTHROUGH_COMMANDS.length} forwarded Eval subcommands.`,
    )
  }

  const evalBinPath = path.join(evalRoot, 'dist', 'bin.js')
  const evalHelpText = await captureCommand(process.execPath, [evalBinPath, '--help'])
  if (!evalHelpText.stdout.includes('Usage: aw-skill-eval <command>')) {
    fail('Unexpected built aw-skill-eval --help text output.')
  }
  const { commands, evalCommandHelp, builtVersion, builtDrivers } = await withIsolatedProbeContext(async (probe) => {
    const evalHelp = await runJsonProbe(evalBinPath, ['--help', '--json'], 'built aw-skill-eval', probe)
    const overviewCommands = normalizeEvalHelpOverview(evalHelp?.commands)
    if (
      overviewCommands.length !== EXPECTED_EVAL_BIN_COMMANDS.length
      || EXPECTED_EVAL_BIN_COMMANDS.some((name) => !overviewCommands.includes(name))
    ) {
      fail('Unexpected Eval command surface.')
    }
    const helpTargets = new Set([
      ...helpCommands.filter((entry) => entry.passthroughExitCode).map((entry) => entry.name),
      ...EXPECTED_EVAL_BIN_COMMANDS,
    ])
    const commandHelp = {}
    for (const target of helpTargets) {
      commandHelp[target] = normalizeEvalCommandHelp(
        await runJsonProbe(evalBinPath, [...target.split(' '), '--help', '--json'], 'built aw-skill-eval', probe),
      )
    }
    const version = await runJsonProbe(evalBinPath, ['version', '--json'], 'built aw-skill-eval', probe)
    if (
      version?.name !== EVAL_PACKAGE_NAME
      || JSON.stringify(version.capabilities) !== JSON.stringify(['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8'])
    ) {
      fail(`Unexpected built aw-skill-eval version output: ${JSON.stringify(version)}`)
    }
    const drivers = await runJsonProbe(
      evalBinPath,
      ['drivers', 'inspect', '--no-config', '--json'],
      'built aw-skill-eval',
      probe,
    )
    if (!Array.isArray(drivers?.drivers) || drivers.drivers.length === 0) {
      fail(`Unexpected built aw-skill-eval drivers inspect output: ${JSON.stringify(drivers)}`)
    }
    return {
      commands: overviewCommands,
      evalCommandHelp: commandHelp,
      builtVersion: version,
      builtDrivers: drivers,
    }
  })
  for (const name of [
    'loadSuites', 'runPlan', 'regrade', 'reconcileRuns', 'compareRuns', 'buildComparisonReport', 'loadGrade', 'terminalTable',
    'readEvalStatus', 'probeAgent', 'loadPricingCache', 'syncPricingCache', 'buildComparisonBreakdown',
    'cleanEvalRuns', 'getDriverCapabilities',
  ]) {
    if (typeof evalApi[name] !== 'function') fail('Missing Eval owner export ' + name)
  }

  const expectedCliStubSurface = {
    awHelpCommands: helpCommands,
    evalHelpCommands: commands,
    evalCommandHelp,
    evalCapabilities: builtVersion.capabilities,
    drivers: builtDrivers.drivers,
  }
  const discoverCliStubs = await assertEvalCliStubParity({
    fixtureName: 'discover-cli-bin',
    fixtureDir: path.join(repositoryRoot, DISCOVER_CLI_FIXTURE_RELATIVE),
    expected: expectedCliStubSurface,
  })
  const envelopeCliStubs = await assertEvalCliStubParity({
    fixtureName: 'envelope-cli-bin',
    fixtureDir: path.join(repositoryRoot, ENVELOPE_CLI_FIXTURE_RELATIVE),
    expected: expectedCliStubSurface,
  })

  const schemaRoot = path.join(evalRoot, 'dist/schemas')
  const digests = JSON.parse(await readFile(path.join(schemaRoot, 'digests.json'), 'utf8'))
  const expectedDigestKeys = EXPECTED_EVAL_SCHEMAS.map(([name]) => name).sort()
  if (JSON.stringify(Object.keys(digests).sort()) !== JSON.stringify(expectedDigestKeys)) {
    fail(`Bundled schema digest keys mismatch: expected ${expectedDigestKeys.join(', ')}.`)
  }
  const schemas = []
  for (const [name, schemaFile] of EXPECTED_EVAL_SCHEMAS) {
    const digest = sha256(await readFile(path.join(evalRoot, 'schemas', schemaFile)))
    if (digests[name] !== digest || sha256(await readFile(path.join(schemaRoot, schemaFile))) !== digest) {
      fail(`Bundled ${name} schema digest does not match its source.`)
    }
    schemas.push({ name, digest })
  }

  const closureValidator = await import(pathToFileURL(closureValidatorPath).href)
  const layoutHelper = await import(pathToFileURL(path.join(repositoryRoot, 'packages', 'plugin-core', 'dist', 'bundle-platform-layout.js')).href)
  const runnerBundles = []
  for (const platform of ['claude', 'codex']) {
    const resolved = await layoutHelper.resolveBundlePlatformRoot(runnerRoot, platform, { skills: './skills' })
    const skillRoot = path.join(resolved.skillsRoot, 'aw-skill-eval')
    await closureValidator.validateRuntimeSkillClosure(skillRoot)
    const result = await assertRunnerSkillBundle(skillRoot)
    runnerBundles.push({
      platform,
      skillRoot: path.relative(repositoryRoot, skillRoot),
      localClosureValidated: true,
      ...result,
    })
  }
  if (runnerBundles[0].minimumPackageVersion !== runnerBundles[1].minimumPackageVersion) {
    fail('Claude and Codex Runner bundles declare different agent-skill-eval dependency ranges.')
  }

  assertCompatibleRuntimeVersion({
    packageVersion: packageJson.version,
    minimumPackageVersion: runnerBundles[0].minimumPackageVersion,
  })

  return {
    schemaVersion: 1,
    invariant: 'awSkillEvalExecutionOwner',
    awSkillEvalExecutionOwner: {
      package: packageJson.name,
      version: packageJson.version,
    },
    cliImportBoundary,
    schemas,
    capabilities: [...EXPECTED_AW_SKILL_EVAL_CLI_CAPABILITIES],
    commands,
    discoverCliStubs: {
      ...discoverCliStubs,
      fixtureDir: DISCOVER_CLI_FIXTURE_RELATIVE.split(path.sep).join('/'),
    },
    envelopeCliStubs: {
      ...envelopeCliStubs,
      fixtureDir: ENVELOPE_CLI_FIXTURE_RELATIVE.split(path.sep).join('/'),
    },
    runnerBundles,
    cleanTarballBins: {
      coveredBy: 'packages/cli/tests/smoke/pack-smoke.test.ts',
      bins: ['aw', 'aw-skill-eval'],
    },
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
  verifyEvalRuntimeOwner()
    .then((result) => process.stdout.write(`${JSON.stringify(result, null, 2)}\n`))
    .catch((error) => {
      process.stderr.write(`[ERROR] ${error instanceof Error ? error.message : String(error)}\n`)
      process.exitCode = 1
    })
}
