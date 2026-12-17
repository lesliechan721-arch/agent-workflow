#!/usr/bin/env node
import { assertPublicPackageVersions, captureCommand } from './release/common.mjs'
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { compareStrictSemVer, parseStrictSemVer } from '../packages/cli/authoring/scripts/lib/semver.mjs'

const scriptPath = fileURLToPath(import.meta.url)
const repositoryRoot = path.resolve(path.dirname(scriptPath), '..')
const runnerSkillFiles = new Set([
  'README.md',
  'SKILL.md',
  'aw-plugin-requirements.json',
  'agents/openai.yaml',
  'references/triage.md',
  'references/suite-and-plan.md',
  'references/execution-and-safety.md',
])
const runnerSkillDirectories = new Set(['agents', 'references'])
// Prose may name a command without providing a runnable example.
const inlineReferences = new Set([
  'aw command run',
  'aw dev eval materialize',
  'aw-skill-eval cases validate',
  'aw-skill-eval config show',
  'aw-skill-eval drivers inspect',
  'aw-skill-eval doctor',
  'aw-skill-eval run',
  'aw-skill-eval regrade',
  'aw-skill-eval regrade <runDir>',
  'aw-skill-eval report --html',
])
const allowedAwCommands = [/^aw dev eval materialize --help$/u]
const allowedEvalCommands = [
  /^aw-skill-eval cases validate <suite\.json\.\.\.> --json$/u,
  /^aw-skill-eval config show(?: \[--config <file>\])?(?: \[--no-config\])? --json$/u,
  /^aw-skill-eval drivers inspect(?: \[driver\[\/preset\](?:\[:model(?:\[@effort\])?\]|:model(?:\[@effort\])?)\])?(?: \[--agent <spec>\])?(?: \[--models\]| --models)?(?: \[--acp-command <arg>\.\.\.\])?(?: \[--config <file>\])?(?: \[--no-config\])? --json$/u,
  /^aw-skill-eval doctor(?: \[--models\]| --models)?(?: \[--config <file>\])?(?: \[--no-config\])? --json$/u,
  /^aw-skill-eval run --plan <plan\.json>(?: \[--suite <file>\.\.\.\])?(?: \[--target <preset>\.\.\.\])?(?: \[--judge <spec-or-preset>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--strict-isolation\])?(?: \[--allow-unrestricted-judge\])? --dry-run --json$/u,
  /^aw-skill-eval run --plan <plan\.json> --out <new-run-dir>(?: \[--suite <file>\.\.\.\])?(?: \[--target <preset>\.\.\.\])?(?: \[--judge <spec-or-preset>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--strict-isolation\])?(?: \[--grade-id <id>\])?(?: \[--allow-unrestricted-judge\])?(?: \[--html <report\.html>\])? --json$/u,
  /^aw-skill-eval regrade <run-dir>(?: \[--suite <updated\.json>\.\.\.\])?(?: \[--judge <spec-or-preset>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--allow-partial\])?(?: \[--allow-unrestricted-judge\])? --dry-run --json$/u,
  /^aw-skill-eval regrade <run-dir>(?: \[--suite <updated\.json>\.\.\.\])?(?: \[--grade-id <id>\])?(?: \[--judge <spec-or-preset>\])?(?: \[--config <file>\])?(?: \[--no-config\])?(?: \[--allow-partial\])?(?: \[--allow-unrestricted-judge\])?(?: \[--html <report\.html>\])?(?: \[--compare-grade <base-id>\])? --json$/u,
  /^aw-skill-eval report <run-dir>(?: \[--grade <id>\])?(?: \[--compare-grade <base-id>\])? --html <report\.html> --json$/u,
]

function fail(message) {
  throw new Error(message)
}

function sha256(value) {
  return `sha256:${createHash('sha256').update(value).digest('hex')}`
}

function parseMinimumPackageVersion(skill) {
  const matches = [...skill.matchAll(
    /@lesliechan721\/agent-skill-eval\s+>=\s*((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)/gu,
  )]
  const versions = [...new Set(matches.map((match) => match[1]))]
  if (versions.length !== 1) {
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
    .split(/\s*(?:&&|\|\||[;|])\s*/u)
    .map((segment) => segment.trim())
    .filter(Boolean)
}

export function assertRunnerCommands(markdown, file = 'SKILL.md') {
  if (/["']\$schema["']\s*:/u.test(markdown)) fail(`Runner final ${file} contains an embedded schema.`)
  for (const candidate of markdownCommandCandidates(markdown)) {
    for (const command of shellCommandSegments(candidate)) {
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
      if (!Array.isArray(capabilities) || !capabilities.includes('aw.skill-eval.v4')
        || !capabilities.includes('aw.cli-output.v2')
        || capabilities.some((id) => id.startsWith('aw.skill-eval.') && id !== 'aw.skill-eval.v4')) {
        fail('Runner requires aw.skill-eval.v4 and aw.cli-output.v2.')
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
  if (packageJson.name !== '@lesliechan721/agent-skill-eval') {
    fail('Built Eval runtime package identity must be @lesliechan721/agent-skill-eval.')
  }
  const evalApi = await import(pathToFileURL(evalApiPath).href)

  await assertPublicPackageVersions(repositoryRoot)
  const cliRoot = path.join(repositoryRoot, 'packages/cli')
  const cli = JSON.parse(await readFile(path.join(cliRoot, 'package.json'), 'utf8'))
  if (cli.devDependencies?.[packageJson.name]) fail('AW must be independent of Eval.')
  const { IMPLEMENTED_AW_CAPABILITIES } = await import('../packages/cli/dist/src/commands/aw-capabilities.js')
  const { stdout } = await captureCommand(process.execPath, [path.join(cliRoot, 'dist/index.js'), 'dev', 'eval', '--help', '--json'])
  const help = JSON.parse(stdout)
  if (!IMPLEMENTED_AW_CAPABILITIES.includes('aw.skill-eval.v4') || help.status !== 'success'
    || help.data.commands.length !== 1 || help.data.commands[0].command !== 'dev.eval.materialize') {
    fail('AW must expose aw.skill-eval.v4 through aw dev eval materialize.')
  }
  const evalHelp = await captureCommand(process.execPath, [path.join(evalRoot, 'dist/bin.js'), '--help'])
  const commands = JSON.parse(evalHelp.stdout).commands
  const expected = ['cases validate', 'drivers inspect', 'doctor', 'config show', 'run', 'regrade', 'report']
  if (commands.length !== expected.length || expected.some((name) =>
    !commands.some((entry) => entry === name || entry.startsWith(name + ' ')))) fail('Unexpected Eval command surface.')
  for (const name of ['loadSuites', 'runPlan', 'regrade', 'renderHtmlReport']) {
    if (typeof evalApi[name] !== 'function') fail('Missing Eval owner export ' + name)
  }

  const schema = 'judge-output.schema.json'
  const digest = sha256(await readFile(path.join(evalRoot, 'schemas', schema)))
  const schemaRoot = path.join(evalRoot, 'dist/schemas')
  const digests = JSON.parse(await readFile(path.join(schemaRoot, 'digests.json'), 'utf8'))
  if (digests['judge-output'] !== digest || sha256(await readFile(path.join(schemaRoot, schema))) !== digest) {
    fail('Bundled judge output schema digest does not match its source.')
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
    schemas: [{ name: 'judge-output', digest }],
    capability: 'aw.skill-eval.v4',
    commands,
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
