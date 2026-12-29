#!/usr/bin/env node
import { assertPublicPackageVersions, captureCommand } from './release/common.mjs'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { scanJavaScriptImportSpecifiers } from '../packages/cli/authoring/scripts/lib/javascript-import-scanner.mjs'
import { compareStrictSemVer, parseStrictSemVer } from '../packages/cli/authoring/scripts/lib/semver.mjs'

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
  'config set-judge',
  'config set-default-judge',
  'config unset',
  'run',
  'regrade',
  'compare',
  'report',
]
const EXPECTED_EVAL_SCHEMAS = [
  ['judge-output', 'judge-output.schema.json'],
  ['compare-output', 'compare-output.schema.json'],
  ['simulated-user-output', 'simulated-user-output.schema.json'],
]
const EXPECTED_AW_SKILL_EVAL_CAPABILITIES = [
  'aw.skill-eval.v4',
  'aw.skill-eval.v5',
  'aw.skill-eval.v6',
  'aw.skill-eval.v7',
  'aw.skill-eval.v8',
  'aw.skill-eval.v9',
  'aw.skill-eval.v10',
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
const evalSubcommandPatterns = [
  /^version --json$/u,
  /^--version --json$/u,
  /^cases validate <suite\.json\.\.\.> --json$/u,
  /^config show(?: \[--config <file>\])?(?: \[--no-config\])? --json$/u,
  /^config set-target <name> --platform <platform> --agent <spec>(?: \[--tier <tier>\.\.\.\])?(?: \[--label <text>\])?(?: \[--default\])?(?: \[--no-default\])?(?: \[--config <file>\])?(?: \[--json\]| --json)$/u,
  /^config set-judge <name> --agent <spec>(?: \[--label <text>\])?(?: \[--default\])?(?: \[--config <file>\])?(?: \[--json\]| --json)$/u,
  /^config set-default-judge <preset-or-spec>(?: \[--config <file>\])?(?: \[--json\]| --json)$/u,
  /^config unset target <name>(?: \[--config <file>\])?(?: \[--json\]| --json)$/u,
  /^config unset judge <name>(?: \[--config <file>\])?(?: \[--json\]| --json)$/u,
  /^config unset default-judge(?: \[--config <file>\])?(?: \[--json\]| --json)$/u,
  /^drivers inspect(?: \[driver\[\/preset\](?:\[:model(?:\[@effort\])?\]|:model(?:\[@effort\])?)\])?(?: \[--agent <spec>\])?(?: \[--models\]| --models)?(?: \[--acp-command <arg>\.\.\.\])?(?: \[--config <file>\])?(?: \[--no-config\])? --json$/u,
  /^doctor(?: \[--models\]| --models)?(?: \[--config <file>\])?(?: \[--no-config\])? --json$/u,
  /^doctor --probe <spec-or-preset>(?: \[--config <file>\])?(?: \[--no-config\])? --json$/u,
  /^status <dir> --json$/u,
  /^runs clean(?: \[--older-than <duration>\]| --older-than <duration>)?(?: \[--root <abs-dir>\]| --root <abs-dir>)?(?: \[--dry-run\]| --dry-run)? --json$/u,
  /^pricing sync(?: \[--source <url-or-preset>\])?(?: \[--config <file>\])? --json$/u,
  /^pricing show(?: \[--config <file>\])?(?: \[--no-config\])? --json$/u,
  /^run(?: --plan <plan\.json>)? --resume <run-dir>(?: \[--retry-errors\]| --retry-errors)?(?: \[--no-pricing-fetch\]| --no-pricing-fetch)?(?: --dry-run)? --json$/u,
  /^regrade <run-dir> --resume <grade-id>(?: \[--concurrency <n>\])?(?: \[--retry-errors\]| --retry-errors)?(?: --dry-run)? --json$/u,
  /^compare(?: <run-dir> --resume <(?:cmp-dir-or-id|cmp-dir|id)>|(?: <run-dir-a> <run-dir-b>)? --resume <cmp-dir>)(?: \[--concurrency <n>\])?(?: \[--retry-errors\]| --retry-errors)?(?: \[--no-reveal\]| --no-reveal)?(?: --dry-run)? --json$/u,
  /^report (?:<cmp-dir>|<run-dir>(?: \[--compare <id>\]| --compare <id>)?) --breakdown <dims>(?:\.\.\.)? --json$/u,
  /^run --plan -(?: \[--plan-base-dir <dir>\]| --plan-base-dir <dir>)?(?: \[--suite <file>\.\.\.\])?(?: \[--target <preset>\.\.\.\])?(?: \[--tier <tier>\])?(?: \[--judge <spec-or-preset>\])?(?: \[--user-simulator <spec-or-preset>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--strict-isolation\])?(?: \[--grade-id <id>\])?(?: \[--allow-partial\])?(?: \[--allow-unrestricted-judge\])?(?: \[--no-pricing-fetch\]| --no-pricing-fetch)? --dry-run --json$/u,
  /^run --plan <plan\.json>(?: \[--out <new-(?:run-)?dir>\]| --out <new-(?:run-)?dir>)?(?: \[--suite <file>\.\.\.\])?(?: \[--target <preset>\.\.\.\])?(?: \[--tier <tier>\])?(?: \[--judge <spec-or-preset>\])?(?: \[--user-simulator <spec-or-preset>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--strict-isolation\])?(?: \[--grade-id <id>\])?(?: \[--allow-partial\])?(?: \[--allow-unrestricted-judge\])?(?: \[--no-pricing-fetch\]| --no-pricing-fetch)?(?: \[--dry-run\]| --dry-run)? --json$/u,
  /^regrade <run-dir>(?: \[--suite <updated\.json>\.\.\.\])?(?: \[--grade-id <id>\])?(?: \[--judge <spec-or-preset>\])?(?: \[--concurrency <n>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--strict-isolation\])?(?: \[--allow-partial\])?(?: \[--allow-unrestricted-judge\])?(?: \[--compare-grade <base-id>\])?(?: \[--dry-run\]| --dry-run)? --json$/u,
  /^compare <run-dir>(?: \[--cells <cellA,cellB>\])?(?: \[--compare-id <id>\])?(?: \[--case <key>\.\.\.\])?(?: \[--tag <tag>\.\.\.\])?(?: \[--split <split>\.\.\.\])?(?: \[--judge <spec-or-preset>\])?(?: \[--concurrency <n>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--criteria <text-or-file>\])?(?: \[--include-trajectory\])?(?: \[--allow-partial\])?(?: \[--strict-isolation\])?(?: \[--allow-unrestricted-judge\])?(?: \[--no-reveal\]| --no-reveal)?(?: \[--dry-run\]| --dry-run)? --json$/u,
  /^compare <run-dir-a> <run-dir-b>(?: \[--cell-a <id>\])?(?: \[--cell-b <id>\])?(?: \[--out <new-dir>\]| --out <new-dir>)?(?: \[--case <key>\.\.\.\])?(?: \[--tag <tag>\.\.\.\])?(?: \[--split <split>\.\.\.\])?(?: \[--judge <spec-or-preset>\])?(?: \[--concurrency <n>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--criteria <text-or-file>\])?(?: \[--include-trajectory\])?(?: \[--allow-partial\])?(?: \[--strict-isolation\])?(?: \[--allow-unrestricted-judge\])?(?: \[--no-reveal\]| --no-reveal)?(?: \[--dry-run\]| --dry-run)? --json$/u,
  /^report <cmp-dir>(?: --no-reveal)? --json$/u,
  /^report <run-dir>(?: \[--grade <id>\])?(?: \[--compare-grade <base-id>\])?(?: \[--compare <id>\]| --compare <id>)?(?: \[--no-reveal\]| --no-reveal)? --json$/u,
]
const allowedAwCommands = [
  /^aw dev eval materialize --help$/u,
  ...evalSubcommandPatterns.map((pattern) => new RegExp(`^aw dev eval ${pattern.source.slice(1)}`, 'u')),
]
const allowedEvalCommands = evalSubcommandPatterns.map(
  (pattern) => new RegExp(`^aw-skill-eval ${pattern.source.slice(1)}`, 'u'),
)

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
        if (!allowedAwCommands.some((pattern) => pattern.test(command))) {
          fail(`Runner final ${file} contains an undocumented aw command: ${command}`)
        }
        continue
      }
      if (executable === 'aw-skill-eval') {
        if (!allowedEvalCommands.some((pattern) => pattern.test(command))) {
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
      const required = [...EXPECTED_AW_SKILL_EVAL_CAPABILITIES, 'aw.cli-output.v2']
      const allowedEvalCapabilities = new Set(EXPECTED_AW_SKILL_EVAL_CAPABILITIES)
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

const DISCOVER_CLI_FIXTURE_RELATIVE = path.join(
  'plugins',
  'aw-skill-eval-runner',
  'skills',
  'aw-skill-eval',
  'evals',
  'fixtures',
  'discover-cli-bin',
)

function isolatedEvalProbeEnv() {
  const env = { PATH: '' }
  if (process.platform === 'win32') {
    for (const key of ['SystemRoot', 'WINDIR', 'ComSpec']) {
      if (process.env[key]) env[key] = process.env[key]
    }
  }
  return env
}

function normalizeAwHelpCommands(commands) {
  if (!Array.isArray(commands)) return []
  return commands.map((entry) => ({
    command: entry?.command,
    name: entry?.name,
    passthroughExitCode: entry?.passthroughExitCode === true,
  }))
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
  }))
}

function formatDriverKey(entry) {
  return entry?.acpPreset ? `${entry.driver}/${entry.acpPreset}` : String(entry?.driver)
}

async function runJsonProbe(entryPath, args, label) {
  const { stdout } = await captureCommand(process.execPath, [entryPath, ...args], {
    cwd: path.dirname(entryPath),
    env: isolatedEvalProbeEnv(),
    replaceEnv: true,
  }).catch((error) => {
    fail(`${label} failed (${args.join(' ')}): ${error.message}`)
  })
  try {
    return JSON.parse(stdout)
  } catch (error) {
    fail(`${label} returned invalid JSON (${args.join(' ')}): ${error.message}`)
  }
}

export async function assertDiscoverCliStubParity({ fixtureDir, expected }) {
  const rootInfo = await lstat(fixtureDir).catch((error) => {
    fail(`discover-cli-bin fixture directory is unavailable (${fixtureDir}): ${error.message}`)
  })
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink()) {
    fail(`discover-cli-bin fixture directory must be a regular non-symlink directory: ${fixtureDir}`)
  }

  const awStub = path.join(fixtureDir, 'aw')
  const evalStub = path.join(fixtureDir, 'aw-skill-eval')
  for (const [name, stubPath] of [['aw', awStub], ['aw-skill-eval', evalStub]]) {
    const info = await lstat(stubPath).catch((error) => {
      fail(`discover-cli-bin/${name} is missing (${stubPath}): ${error.message}`)
    })
    if (!info.isFile() || info.isSymbolicLink()) {
      fail(`discover-cli-bin/${name} must be a regular non-symlink file: ${stubPath}`)
    }
  }

  const expectedAwCommands = normalizeAwHelpCommands(expected.awHelpCommands)
  const expectedForwardedNames = expectedAwCommands
    .filter((entry) => entry.passthroughExitCode)
    .map((entry) => entry.name)
  const expectedCapabilities = expected.evalCapabilities
  const expectedEvalHelp = expected.evalHelpCommands
  const expectedDrivers = normalizeDriverDescriptors(expected.drivers)

  const awGroupHelp = await runJsonProbe(awStub, ['dev', 'eval', '--help', '--json'], `discover-cli-bin/aw (${awStub})`)
  const actualAwCommands = normalizeAwHelpCommands(awGroupHelp?.data?.commands)
  if (
    awGroupHelp?.status !== 'success'
    || JSON.stringify(actualAwCommands) !== JSON.stringify(expectedAwCommands)
  ) {
    fail(
      `discover-cli-bin/aw (${awStub}) dev eval --help --json drifted from built aw CLI. `
      + `Expected ${JSON.stringify(expectedAwCommands)}, received ${JSON.stringify(actualAwCommands)}. `
      + 'Update discover-cli-bin/aw to mirror packages/cli/dist/index.js dev eval --help --json.',
    )
  }

  for (const forwardedName of expectedForwardedNames) {
    const subHelp = await runJsonProbe(
      awStub,
      ['dev', 'eval', forwardedName, '--help'],
      `discover-cli-bin/aw (${awStub})`,
    )
    if (!Array.isArray(subHelp?.commands) || JSON.stringify(subHelp.commands) !== JSON.stringify(expectedEvalHelp)) {
      fail(
        `discover-cli-bin/aw (${awStub}) dev eval ${forwardedName} --help drifted from built aw-skill-eval --help. `
        + `Expected ${expectedEvalHelp.length} commands matching packages/agent-skill-eval/dist/bin.js --help, `
        + `received ${JSON.stringify(subHelp?.commands ?? subHelp)}. `
        + 'Update passthroughCommands and help commands in discover-cli-bin/aw.',
      )
    }
  }

  for (const [name, stubPath, prefix] of [
    ['aw', awStub, ['dev', 'eval']],
    ['aw-skill-eval', evalStub, []],
  ]) {
    const label = `discover-cli-bin/${name} (${stubPath})`

    if (name === 'aw-skill-eval') {
      const help = await runJsonProbe(stubPath, ['--help'], label)
      if (!Array.isArray(help?.commands) || JSON.stringify(help.commands) !== JSON.stringify(expectedEvalHelp)) {
        fail(
          `${label} --help drifted from built aw-skill-eval --help. `
          + `Expected ${JSON.stringify(expectedEvalHelp)}, received ${JSON.stringify(help?.commands ?? help)}. `
          + `Update help commands in discover-cli-bin/${name}.`,
        )
      }
    }

    const version = await runJsonProbe(stubPath, [...prefix, 'version', '--json'], label)
    if (
      version?.name !== EVAL_PACKAGE_NAME
      || !Array.isArray(version?.capabilities)
      || JSON.stringify(version.capabilities) !== JSON.stringify(expectedCapabilities)
    ) {
      fail(
        `${label} version --json drifted from built aw-skill-eval version --json. `
        + `Expected name=${EVAL_PACKAGE_NAME} capabilities=${JSON.stringify(expectedCapabilities)}, `
        + `received name=${JSON.stringify(version?.name)} capabilities=${JSON.stringify(version?.capabilities)}. `
        + `Update version --json output in discover-cli-bin/${name}.`,
      )
    }

    for (const [probeName, probeArgs] of [
      ['drivers inspect --json', [...prefix, 'drivers', 'inspect', '--json']],
      ['doctor --json', [...prefix, 'doctor', '--json']],
    ]) {
      const probed = await runJsonProbe(stubPath, probeArgs, label)
      const actualDrivers = normalizeDriverDescriptors(probed?.drivers)
      if (JSON.stringify(actualDrivers) !== JSON.stringify(expectedDrivers)) {
        fail(
          `${label} ${probeName} drifted from built aw-skill-eval drivers inspect --no-config --json. `
          + `Expected drivers=${JSON.stringify(expectedDrivers.map(formatDriverKey))} (${JSON.stringify(expectedDrivers)}), `
          + `received drivers=${JSON.stringify(actualDrivers.map(formatDriverKey))} (${JSON.stringify(actualDrivers)}). `
          + `Update built-in drivers and safety metadata in discover-cli-bin/${name}.`,
        )
      }
    }
  }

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
    EXPECTED_AW_SKILL_EVAL_CAPABILITIES.some((id) => !IMPLEMENTED_AW_CAPABILITIES.includes(id))
    || help.status !== 'success'
    || helpCommands.length !== EXPECTED_AW_EVAL_PASSTHROUGH_COMMANDS.length + 1
    || !hasMaterialize
    || !hasAllForwarded
  ) {
    fail(
      `AW must expose ${EXPECTED_AW_SKILL_EVAL_CAPABILITIES.join(', ')} through aw dev eval materialize and the ${EXPECTED_AW_EVAL_PASSTHROUGH_COMMANDS.length} forwarded Eval subcommands.`,
    )
  }

  const evalBinPath = path.join(evalRoot, 'dist', 'bin.js')
  const evalHelp = await captureCommand(process.execPath, [evalBinPath, '--help'])
  const commands = JSON.parse(evalHelp.stdout).commands
  if (
    !Array.isArray(commands)
    || commands.length !== EXPECTED_EVAL_BIN_COMMANDS.length
    || EXPECTED_EVAL_BIN_COMMANDS.some((name) =>
      !commands.some((entry) => entry === name || entry.startsWith(name + ' ')))
  ) {
    fail('Unexpected Eval command surface.')
  }
  const builtVersion = await runJsonProbe(evalBinPath, ['version', '--json'], 'built aw-skill-eval')
  if (
    builtVersion?.name !== EVAL_PACKAGE_NAME
    || JSON.stringify(builtVersion.capabilities) !== JSON.stringify(['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7'])
  ) {
    fail(`Unexpected built aw-skill-eval version output: ${JSON.stringify(builtVersion)}`)
  }
  const builtDrivers = await runJsonProbe(
    evalBinPath,
    ['drivers', 'inspect', '--no-config', '--json'],
    'built aw-skill-eval',
  )
  if (!Array.isArray(builtDrivers?.drivers) || builtDrivers.drivers.length === 0) {
    fail(`Unexpected built aw-skill-eval drivers inspect output: ${JSON.stringify(builtDrivers)}`)
  }
  for (const name of [
    'loadSuites', 'runPlan', 'regrade', 'compareRuns', 'buildComparisonReport', 'loadGrade', 'terminalTable',
    'readEvalStatus', 'probeAgent', 'loadPricingCache', 'syncPricingCache', 'buildComparisonBreakdown',
    'cleanEvalRuns', 'getDriverCapabilities',
  ]) {
    if (typeof evalApi[name] !== 'function') fail('Missing Eval owner export ' + name)
  }

  const discoverCliStubs = await assertDiscoverCliStubParity({
    fixtureDir: path.join(repositoryRoot, DISCOVER_CLI_FIXTURE_RELATIVE),
    expected: {
      awHelpCommands: helpCommands,
      evalHelpCommands: commands,
      evalCapabilities: builtVersion.capabilities,
      drivers: builtDrivers.drivers,
    },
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
    capabilities: [...EXPECTED_AW_SKILL_EVAL_CAPABILITIES],
    commands,
    discoverCliStubs: {
      ...discoverCliStubs,
      fixtureDir: DISCOVER_CLI_FIXTURE_RELATIVE.split(path.sep).join('/'),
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
