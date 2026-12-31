import { spawnSync } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import os from 'node:os'
import path from 'node:path'

import { computeSkillDigest } from '@lesliechan721/aw-plugin-core/skill-digest'
import fs from 'fs-extra'
import { afterEach, expect, it, vi } from 'vitest'

import { runCli } from '../../src/index.js'
const awEntry = fileURLToPath(new URL('../../dist/index.js', import.meta.url))
const evalEntry = fileURLToPath(new URL('../../../agent-skill-eval/dist/bin.js', import.meta.url))
const roots: string[] = []
const platforms = ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic']

function capture() {
  let stdout = ''
  let stderr = ''
  return {
    io: {
      stdout: (text: string) => { stdout += text },
      stderr: (text: string) => { stderr += text },
    },
    stdout: () => stdout,
    stderr: () => stderr,
  }
}

async function createWorkspace(): Promise<{
  root: string
  outputRoot: string
  ownerRoot: string
  env: NodeJS.ProcessEnv
}> {
  const createdRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-skill-eval-command-'))
  const root = await fs.realpath(createdRoot)
  const outputRoot = await fs.mkdtemp(`${root}-outputs-`)
  roots.push(root, outputRoot)
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    AW_HOME: path.join(root, 'aw-home'),
    CODEX_HOME: path.join(root, 'codex-home'),
    CLAUDE_CONFIG_DIR: path.join(root, 'claude-home'),
  }
  await fs.ensureDir(env.HOME)
  expect(await runCli(['dev', 'catalog', 'create', '--workspace-root', root], {
    cwd: root,
    env,
    io: capture().io,
  })).toBe(0)
  expect(await runCli([
    'dev', 'plugin', 'create', 'participant-plugin',
    '--description', 'Participant plugin for Eval materialization tests.',
    '--skill-name', 'participant-skill',
    '--skill-description', 'Use this participant Skill in deterministic Eval materialization tests.',
    '--skill-short-description', 'Materialize participant Skill',
    '--workspace-root', root,
  ], { cwd: root, env, io: capture().io })).toBe(0)
  expect(await runCli([
    'dev', 'plugin', 'create', 'eval-owner',
    '--description', 'Owner plugin for deterministic Eval command tests.',
    '--skill-name', 'owner-skill',
    '--skill-description', 'Use this owner Skill in deterministic Eval command tests.',
    '--skill-short-description', 'Prepare deterministic Eval Skill',
    '--workspace-root', root,
  ], { cwd: root, env, io: capture().io })).toBe(0)

  const ownerRoot = path.join(root, 'plugins', 'eval-owner')
  const manifestPath = path.join(ownerRoot, '.agents-plugin', 'plugin.json')
  const participantManifestPath = path.join(root, 'plugins', 'participant-plugin', '.agents-plugin', 'plugin.json')
  const participantManifest = await fs.readJson(participantManifestPath)
  participantManifest.platforms = platforms
  await fs.writeJson(participantManifestPath, participantManifest, { spaces: 2 })
  const pluginManifest = await fs.readJson(manifestPath)
  pluginManifest.platforms = platforms
  pluginManifest.dependencies = ['participant-plugin']
  pluginManifest.config = {
    fields: {
      mode: { type: 'string', default: 'default-mode' },
      token: { type: 'string', sensitive: true },
    },
  }
  await fs.writeJson(manifestPath, pluginManifest, { spaces: 2 })
  return { root, outputRoot, ownerRoot, env }
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => fs.remove(dir)))
})

async function invoke(fixture: Awaited<ReturnType<typeof createWorkspace>>, args: string[] = [], platform = 'generic', scope = 'project') {
  const output = capture()
  const out = path.join(fixture.outputRoot, 'template')
  const exit = await runCli(['dev', 'eval', 'materialize', '--platform', platform, '--scope', scope,
    '--plugin', 'eval-owner', '--out', out, '--json', ...args],
  { cwd: fixture.root, env: fixture.env, io: output.io })
  return { exit, result: JSON.parse(output.stdout()), out }
}

it.each(platforms)('materializes both plugins with the v2 public envelope on %s', async (platform) => {
  const fixture = await createWorkspace()
  const { exit, result } = await invoke(fixture, ['--plugin', 'participant-plugin'], platform)
  expect(result).toMatchObject({ schemaVersion: 2, command: 'dev.eval.materialize', status: 'success',
    diagnostics: [], nextActions: [], data: { dataSchemaVersion: 'aw.eval-materialize.v1', runtimeMode: 'static',
      platform, scope: 'project', materializationDigest: expect.stringMatching(/^sha256:[a-f0-9]{64}$/u),
      ablatedSkills: [] } })
  expect(exit).toBe(0)
  expect(result.data.materializedSkills.map((item: {skillName: string}) => item.skillName).sort())
    .toEqual(['owner-skill', 'participant-skill'])
  for (const item of result.data.materializedSkills) {
    expect(await computeSkillDigest(path.join(result.data.workspaceTemplateDir, item.relativePath))).toBe(item.digest)
  }
})

it('removes only the requested Skill including its namespaced generic projection', async () => {
  const fixture = await createWorkspace()
  const { exit, result, out } = await invoke(fixture, ['--ablate-skill', 'owner-skill'])
  expect(exit).toBe(0)
  expect(result.data.ablatedSkills).toEqual([{ skillName: 'owner-skill', verifiedAbsentFromAllProjections: true }])
  expect(result.data.resolvedPlugins.map((item: { pluginName: string }) => item.pluginName).sort()).toEqual(['eval-owner', 'participant-plugin'])
  const files = (await fs.readdir(out, { recursive: true })).filter((name) => name.endsWith('SKILL.md'))
  expect(files).toHaveLength(2)
  expect(files.every((file) => file.includes('participant-skill'))).toBe(true)
  expect(result.data.materializedSkills).toMatchObject([{ skillName: 'participant-skill' }])
})

async function commandFixture(scope = 'platform') {
  const fixture = await createWorkspace()
  const file = path.join(fixture.ownerRoot, '.agents-plugin/plugin.json')
  const manifest = await fs.readJson(file)
  manifest.requires = { aw: { capabilities: ['aw.managed-commands.v3', 'aw.managed-commands-generic.v1'] } }
  manifest.command = { sourceDir: './commands', mode: 'static', runtimeConfig: { scope, keys: ['mode'] },
    routes: { subcommands: [{ name: 'check', runner: 'node', entry: 'check.mjs' }] } }
  await fs.writeJson(file, manifest)
  await fs.outputFile(path.join(fixture.ownerRoot, 'commands/check.mjs'), [
    "import { readCommandRuntimeConfig } from './.aw/command-runtime-config.mjs';",
    "const config = await readCommandRuntimeConfig({from:import.meta.url, keys:['mode']});",
    "console.log(config.values.mode);",
  ].join('\n'))
  const config = path.join(fixture.root, 'config.json')
  await fs.writeJson(config, { 'eval-owner': { mode: 'isolated-mode' } })
  return { ...fixture, config }
}

it.each([
  ['platform', 'eval-local/eval-owner/generic'],
  ['common', 'eval-local/eval-owner'],
])('runs the configured %s command from a copy even after removing its Skill', async (scope, selector) => {
  const fixture = await commandFixture(scope)
  const { result, exit } = await invoke(fixture, ['--runtime-mode', 'executable-aw-home',
    '--config', fixture.config, '--ablate-skill', 'owner-skill'])
  expect(result).toMatchObject({ status: 'success', data: { runtimeMode: 'executable-aw-home',
    executableAwHomeTemplate: { sourceId: 'eval-local', commandSelectors: [selector], requiresAwOnPath: true } } })
  expect(exit).toBe(0)
  const trial = path.join(fixture.root, 'trial')
  const { awHomeTemplateDir, commandSelectors } = result.data.executableAwHomeTemplate
  await fs.copy(awHomeTemplateDir, trial)
  const { execFile } = await import('node:child_process')
  const { promisify } = await import('node:util')
  const { stdout } = await promisify(execFile)(process.execPath, [path.resolve(import.meta.dirname, '../../dist/index.js'),
    'command', 'run', commandSelectors[0], '--', 'check'], { env: { ...fixture.env, AW_HOME: trial } })
  expect(stdout.trim()).toBe('isolated-mode')
})

it('fails closed when a renamed Skill survives inside a managed command package', async () => {
  const fixture = await commandFixture()
  await fs.outputFile(path.join(fixture.ownerRoot, 'commands/resources/alias/SKILL.md'),
    '---\nname: owner-skill\ndescription: Residual copy.\n---\nResidual.\n')
  const { exit, result, out } = await invoke(fixture, ['--runtime-mode', 'executable-aw-home', '--ablate-skill', 'owner-skill'])
  expect(result).toMatchObject({ status: 'failed', data: null, diagnostics: [{ code: 'ablationVerificationFailed' }] })
  expect(exit).toBe(1)
  expect(await fs.pathExists(out)).toBe(false)
})

it.each(['eval-owner', 'participant-plugin'])('rejects sensitive overrides for %s before staging', async (name) => {
  const fixture = await createWorkspace()
  const manifestPath = path.join(fixture.root, 'plugins', name, '.agents-plugin/plugin.json')
  const manifest = await fs.readJson(manifestPath)
  const config = path.join(fixture.root, 'input.json')
  for (const nested of [false, true]) {
    const token = { type: 'string', sensitive: true }
    manifest.config = { fields: nested ? { settings: { type: 'object', properties: { token } } } : { token } }
    await fs.writeJson(manifestPath, manifest)
    const value = { token: 'do-not-echo' }
    await fs.writeJson(config, { [name]: nested ? { settings: value } : value })
    const { exit, result } = await invoke(fixture, ['--config', config])
    expect(result).toMatchObject({ status: 'blocked', data: null, diagnostics: [{ code: 'sensitiveConfigRejected' }] })
    expect(JSON.stringify(result)).not.toContain(value.token)
    expect(exit).toBe(3)
    expect(await fs.readdir(fixture.outputRoot)).toEqual([])
  }
})

it('has a stable digest independent of output and native staging paths', async () => {
  const fixture = await createWorkspace()
  const first = await invoke(fixture)
  expect(first.exit).toBe(0)
  const second = await invoke({ ...fixture, outputRoot: path.join(fixture.outputRoot, 'more') })
  expect(second.result.data.materializationDigest).toBe(first.result.data.materializationDigest)
})

it('exports only portable Skills without command bindings or native packages', async () => {
  const fixture = await createWorkspace()
  const { exit, result } = await invoke(fixture, ['--runtime-mode', 'offline-export'], 'generic', 'user')
  expect(exit).toBe(0)
  expect(result.data.runtimeMode).toBe('offline-export')
  expect(result.data.executableAwHomeTemplate).toBeUndefined()
  expect(result.data.materializedSkills).toHaveLength(2)
  expect(await fs.pathExists(path.join(result.data.workspaceTemplateDir, '.aw/native'))).toBe(false)
})

it.each([
  [['--runtime-mode', 'unknown'], 2, 'invalidArguments'],
  [['--config', 'missing.json'], 3, 'invalidConfig'],
  [['--runtime-mode', 'executable-aw-home'], 1, 'executableRuntimeUnavailable'],
  [['--ablate-skill', 'missing'], 3, 'ablationTargetMissing'],
] as const)('reports %s with its public diagnostic and no partial template', async (args, expected, code) => {
  const fixture = await createWorkspace()
  const outputRoot = path.join(fixture.outputRoot, 'missing', 'nested')
  const { exit, result, out } = await invoke({ ...fixture, outputRoot }, [...args])
  expect(exit).toBe(expected)
  expect(result).toMatchObject({ schemaVersion: 2, command: 'dev.eval.materialize',
    status: expected === 3 ? 'blocked' : 'failed', data: null, diagnostics: [{ code, severity: 'error' }], nextActions: [] })
  expect(await fs.pathExists(out)).toBe(false)
  expect(await fs.readdir(fixture.outputRoot)).toEqual([])
})

it('refuses existing, source and symlink output paths and preserves foreign files', async () => {
  const fixture = await createWorkspace()
  const existing = path.join(fixture.outputRoot, 'template')
  await fs.outputFile(path.join(existing, 'foreign'), 'retain')
  const alias = path.join(fixture.outputRoot, 'alias')
  await fs.symlink(existing, alias, 'junction')
  for (const [outputRoot, hint] of [
    [fixture.outputRoot, /already exists.*new/i], [fixture.ownerRoot, /outside.*workspace/i],
    [alias, /symlink.*private\/tmp/i], [path.join(existing, 'foreign'), /non-directory/i],
  ] as const) {
    const { exit, result } = await invoke({ ...fixture, outputRoot })
    expect(exit).toBe(2)
    expect(result.diagnostics[0]).toMatchObject({ code: 'invalidArguments', message: expect.stringMatching(hint) })
    expect(result.diagnostics[0].message).not.toContain(outputRoot)
  }
  expect(await fs.readdir(existing)).toEqual(['foreign'])
})

it('ignores host OpenCode permission overrides when projecting a workspace', async () => {
  const fixture = await createWorkspace()
  const first = await invoke(fixture, [], 'opencode')
  expect(first.exit).toBe(0)
  const env = { ...fixture.env, OPENCODE_CONFIG_CONTENT: '{"permission":{"skill":"deny"}}',
    OPENCODE_CONFIG_DIR: path.join(fixture.root, 'host'), OPENCODE_CONFIG_PROJECT_DISABLE: '1' }
  const second = await invoke({ ...fixture, env, outputRoot: path.join(fixture.outputRoot, 'second') }, [], 'opencode')
  expect(second.exit).toBe(0)
  const files = async (dir: string) => {
    const names = await fs.readdir(dir, { recursive: true })
    const values: Record<string,string> = {}
    for (const name of names) {
      const file = path.join(dir, name)
      if ((await fs.stat(file)).isFile()) values[name] = await fs.readFile(file, 'utf8')
    }
    return values
  }
  expect(await files(second.out)).toEqual(await files(first.out))
  expect(second.result.data.materializationDigest).toBe(first.result.data.materializationDigest)
})

it('rejects ordinary workspace children and canonical protected roots', async () => {
  const fixture = await createWorkspace()
  const alias = path.join(fixture.root, 'alias')
  await fs.symlink(fixture.outputRoot, alias, 'junction')
  for (const outputRoot of [path.join(fixture.root, 'ordinary'), fixture.outputRoot]) {
    const result = await invoke({ ...fixture, outputRoot, env: { ...fixture.env, AW_HOME: alias } })
    expect.soft(result.exit).toBe(2)
    expect.soft(await fs.pathExists(result.out)).toBe(false)
  }
})

it('rejects a config below a symlink before reading its contents', async () => {
  const fixture = await createWorkspace()
  const alias = path.join(fixture.root, 'alias')
  await fs.symlink(fixture.outputRoot, alias, 'junction')
  await fs.writeJson(path.join(fixture.outputRoot, 'input.json'), {})
  const { exit, result } = await invoke(fixture, ['--config', path.join(alias, 'input.json')])
  expect(exit).toBe(3)
  expect(result.diagnostics[0].code).toBe('invalidConfig')
})

it('allows a plain SKILL.md sample except inside an ablated directory', async () => {
  const fixture = await createWorkspace()
  const refs = path.join(fixture.root, 'plugins/participant-plugin/skills/participant-skill/references')
  await fs.outputFile(path.join(refs, 'sample/SKILL.md'), '# Example')
  const args = ['--ablate-skill', 'owner-skill']
  expect.soft((await invoke(fixture, args)).exit).toBe(0)
  await fs.move(path.join(refs, 'sample'), path.join(refs, 'owner-skill'))
  const { result } = await invoke({ ...fixture, outputRoot: path.join(fixture.outputRoot, 'next') }, args)
  expect(result.diagnostics[0].code).toBe('ablationVerificationFailed')
})

it.each(['cases', 'otherwise'])('classifies sensitive dependency overrides behind refs and %s after an unknown plugin', async branch => {
  const fixture = await createWorkspace()
  const file = path.join(fixture.root, 'plugins/participant-plugin/.agents-plugin/plugin.json')
  const manifest = await fs.readJson(file)
  const properties = { hidden: { $ref: '#/config/definitions/privateValue' } }
  manifest.config = { schemaVersion: 5, definitions: {
    privateValue: { type: 'string', sensitive: true },
    row: { type: 'object', properties: { mode: { type: 'string' } }, variants: {
      discriminator: 'mode', cases: { special: { properties: branch === 'cases' ? properties : {} } },
      otherwise: { properties: branch === 'otherwise' ? properties : {} },
    } },
  }, fields: { rows: { type: 'array', items: { $ref: '#/definitions/row' } } } }
  await fs.writeJson(file, manifest)
  const config = path.join(fixture.root, 'values.json')
  await fs.writeJson(config, { unknown: {}, 'participant-plugin': {
    rows: [{ mode: branch === 'cases' ? 'special' : 'other', hidden: 'no-echo' }],
  } })
  const { exit, result } = await invoke(fixture, ['--config', config])
  expect(exit).toBe(3)
  expect(result.diagnostics[0].code).toBe('sensitiveConfigRejected')
  expect(await fs.readdir(fixture.outputRoot)).toEqual([])
})

it('materializes executable-aw-home templates under deep output paths without leaking namespaced paths', async () => {
  const fixture = await commandFixture('platform')
  const deepOutputRoot = path.join(fixture.outputRoot, 'a'.repeat(60), 'b'.repeat(60), 'c'.repeat(60))
  expect(deepOutputRoot.length).toBeGreaterThan(220)
  const namespaced = vi.spyOn(path, 'toNamespacedPath')
  try {
    const { exit, result } = await invoke(
      { ...fixture, outputRoot: deepOutputRoot },
      ['--runtime-mode', 'executable-aw-home', '--config', fixture.config],
    )
    expect(result).toMatchObject({
      status: 'success',
      data: {
        runtimeMode: 'executable-aw-home',
        executableAwHomeTemplate: {
          sourceId: 'eval-local',
          commandSelectors: ['eval-local/eval-owner/generic'],
          requiresAwOnPath: true,
        },
      },
    })
    expect(exit).toBe(0)
    expect(result.data.workspaceTemplateDir.startsWith('\\\\?\\')).toBe(false)
    expect(result.data.executableAwHomeTemplate.awHomeTemplateDir.startsWith('\\\\?\\')).toBe(false)
    const calls = namespaced.mock.calls.map(([value]) => String(value))
    expect(calls.some((value) => value.endsWith(`${path.sep}.aw-eval-`))).toBe(true)
    expect(calls.some((value) => value.endsWith(`${path.sep}bundle-`))).toBe(true)
    expect(calls.some((value) => value.includes(`${path.sep}.pkg_`))).toBe(true)
  } finally {
    namespaced.mockRestore()
  }
})

// Observe the real child before its argument parser, including bytes that the Eval CLI would reject.
function forwardProbe(args: string[], probe: string) {
  const preload = `
    import fs from 'node:fs';
    if (fs.realpathSync(process.argv[1]) === fs.realpathSync(process.env.PROBE_BIN)) {
      ${probe}
    }
  `
  return spawnSync(process.execPath, [awEntry, 'dev', 'eval', ...args], {
    env: {
      ...process.env, AW_BIN: 'stale', PROBE_BIN: evalEntry,
      NODE_OPTIONS: '--import=data:text/javascript,' + encodeURIComponent(preload),
    },
    input: Buffer.from([0, 255, 10]), timeout: 8000,
  })
}

it.each(['cases', 'config', 'drivers', 'doctor', 'run', 'runs', 'regrade', 'reconcile', 'compare', 'status', 'pricing', 'report', 'version', '--version'])(
  'forwards Eval %s argv and streams verbatim with the physical AW entry', (command) => {
    const args = [command, '--help', '--version', '--json', '--', 'a b', '', '$(echo ignored)']
    const result = forwardProbe(args, `
      fs.writeSync(1, fs.readFileSync(0));
      fs.writeSync(2, JSON.stringify([process.env.AW_BIN, ...process.argv.slice(2)]));
      process.exit(42);
    `)
    expect(result.status, result.stderr.toString()).toBe(42)
    expect(result.stdout).toEqual(Buffer.from([0, 255, 10]))
    expect(JSON.parse(result.stderr.toString())).toEqual([fs.realpathSync(awEntry), ...args])
  },
)

it.skipIf(process.platform === 'win32')('forwards Eval interruption and re-raises the child signal', () => {
  const result = forwardProbe(['run'], `
    process.on('SIGTERM', () => process.kill(process.pid, 'SIGHUP'));
    process.kill(process.ppid, 'SIGTERM');
    await new Promise(() => setTimeout(() => process.exit(55), 4000));
  `)
  expect(result.signal, result.stderr.toString()).toBe('SIGHUP')
})

it('forwards Eval help and argument errors with the standalone wire format', () => {
  for (const args of [['cases', 'validate', '--help', '--json'], ['reconcile', '--help', '--json'],
    ['reconcile', '--unknown', '--json'], ['run', '--unknown', '--json'], ['--version', '--json']]) {
    const direct = spawnSync(process.execPath, [evalEntry, ...args], { encoding: 'utf8', timeout: 8000 })
    const forwarded = spawnSync(process.execPath, [awEntry, 'dev', 'eval', ...args], { encoding: 'utf8', timeout: 8000 })
    expect(direct.status).toBe(args.includes('--unknown') ? 2 : 0)
    expect(forwarded).toMatchObject({ status: direct.status, stdout: direct.stdout, stderr: direct.stderr })
  }
})

it.each([
  '--json dev eval version', '-j dev eval run --help', 'dev --json eval doctor',
  '--no-color dev eval --version', 'dev eval --json run', 'dev eval -- version',
])('rejects ambiguous Eval forwarding before AW help or version can intercept %s', async (line) => {
  const output = capture()
  expect(await runCli(line.split(' '), { io: output.io })).toBe(2)
  expect(output.stdout() + output.stderr()).toContain('invalidArguments')
})

it('forwards runs clean JSON and duration errors without an AW envelope', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-eval-clean-')))
  roots.push(root)
  const clean = (age: string) => spawnSync(process.execPath,
    [awEntry, 'dev', 'eval', 'runs', 'clean', '--dry-run', '--json', '--root', root, '--older-than', age],
    { encoding: 'utf8', timeout: 8000 })
  const result = clean('30m')
  expect(result.status, result.stdout).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({
    schemaVersion: 'aw.eval-runs-clean.v1', root, olderThanMs: 1800000, dryRun: true, plannedDelete: [],
  })
  expect(clean('14').status).toBe(2)
})

it.each(['status', 'pricing show'])('forwards Eval %s JSON without an AW envelope', async (command) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-eval-forward-'))
  roots.push(dir)
  await fs.writeJson(path.join(dir, 'grade.snapshot.json'), { total: 2 })
  const args = command === 'status' ? ['status', dir, '--json'] : ['pricing', 'show', '--no-config', '--json']
  const result = spawnSync(process.execPath, [awEntry, 'dev', 'eval', ...args], { encoding: 'utf8', timeout: 8000 })
  expect(result.status, result.stderr || result.stdout).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject(command === 'status'
    ? { mode: 'regrade', total: 2, remaining: 2 }
    : { cachePath: null, exists: false, modelCount: 0 })
})

it.each(['--json --version', '-V --json', '--json -V'])('returns Eval metadata for %s', (line) => {
  const result = spawnSync(process.execPath, [awEntry, 'dev', 'eval', ...line.split(' ')], { encoding: 'utf8' })
  expect(result.status, result.stderr).toBe(0)
  expect(JSON.parse(result.stdout)).toMatchObject({
    name: '@lesliechan721/agent-skill-eval',
    capabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8'],
  })
})

it('binds AW_BIN to the CLI when runCli is called without an executable argv', () => {
  const entry = new URL('../../dist/src/index.js', import.meta.url).href
  const preload = 'console.log(process.env.AW_BIN); process.exit(0)'
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { runCli } from ${JSON.stringify(entry)}
    process.exitCode = await runCli(['dev', 'eval', 'version'], {
      env: { ...process.env, NODE_OPTIONS: '--import=data:text/javascript,${encodeURIComponent(preload)}' },
    })
  `], { encoding: 'utf8', timeout: 8000 })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout.trim()).toBe(fs.realpathSync(awEntry))
})

it('exports effective Codex permission rules only at template root with stable names and digest', async () => {
  const fixture = await commandFixture()
  const file = path.join(fixture.ownerRoot, '.agents-plugin/plugin.json')
  const manifest = await fs.readJson(file)
  async function project(mode = 'executable-aw-home') {
    const { result, exit, out } = await invoke(fixture, ['--runtime-mode', mode], 'codex')
    expect(exit, JSON.stringify(result)).toBe(0)
    const rules = path.join(out, '.aw-codex-rules')
    const files = await fs.pathExists(rules) ? await fs.readdir(rules) : null
    const contents = files && await Promise.all(files.map(name => fs.readFile(path.join(rules, name), 'utf8')))
    const workspace = await readdir(path.join(out, 'workspace'), { recursive: true })
    expect(workspace.filter(name => name.endsWith('.rules') || name.includes('.aw-codex-rules'))).toEqual([])
    await fs.remove(out)
    return { files, contents, digest: result.data.materializationDigest }
  }
  expect((await project()).files).toBeNull()
  manifest.extensions ??= {}
  manifest.extensions.permissions = [{ name: 'check', allow: [{ argsPrefix: ['check'] }] }]
  await fs.writeJson(file, manifest)
  const first = await project()
  expect(first.files).toEqual([expect.stringMatching(/\.rules$/)])
  expect(first.contents?.join('')).toContain('eval-local/eval-owner/codex')
  expect(first.contents?.join('')).toContain('prefix_rule')
  expect(await project()).toEqual(first)
  expect((await project('offline-export')).files).toBeNull()
})

it.each(['codex', 'pi'])('projects only effective %s instructions outside the ablated workspace', async (platform) => {
  const fixture = await createWorkspace()
  const file = path.join(fixture.ownerRoot, '.agents-plugin/plugin.json')
  const manifest = await fs.readJson(file)
  const args = ['--ablate-skill', 'owner-skill']
  const materialize = async (extra: string[] = []) => {
    const { exit, result, out } = await invoke(fixture, [...args, ...extra], platform)
    expect(exit, JSON.stringify(result)).toBe(0)
    expect(await fs.pathExists(path.join(out, 'workspace/.aw-instructions.md'))).toBe(false)
    const instructions = path.join(out, '.aw-instructions.md')
    const text = await fs.pathExists(instructions) ? await fs.readFile(instructions, 'utf8') : null
    await fs.remove(out)
    return { text, digest: result.data.materializationDigest }
  }
  expect((await materialize()).text).toBeNull()
  const setInstructions = async (content: string) => {
    manifest.extensions ??= {}
    manifest.extensions.instructions = [
      { name: 'first', title: 'First', content, coverage: ['main'] },
      { name: 'second', title: 'Second', content: 'second rule', coverage: ['main'] },
    ]
    await fs.writeJson(file, manifest)
  }
  await setInstructions('first rule')
  const first = await materialize()
  expect(first.text?.trim()).toBe('first rule\n\nsecond rule')
  expect(await materialize()).toEqual(first)
  await setInstructions('changed rule')
  expect((await materialize()).digest).not.toBe(first.digest)
  expect((await materialize(['--runtime-mode', 'offline-export'])).text).toBeNull()
})
