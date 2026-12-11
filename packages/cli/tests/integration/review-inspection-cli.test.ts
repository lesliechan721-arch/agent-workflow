import os from 'node:os'
import path from 'node:path'

import fs from 'fs-extra'
import { afterEach, describe, expect, it } from 'vitest'

import { initializeCatalogWorkspace, readCatalogWorkspace } from '@lesliechan721/aw-plugin-core'

import { runCli } from '../../src/index.js'
import {
  resolvePortableProfileBindingInput,
  resolveWorkspaceBindingSource,
  writeAwSourceBinding,
} from '../../src/review/source-binding.js'
import { CLI_RESERVED_IMPORTS } from '../../src/utils/manifest.js'
import { materializePortableSkills } from '../../src/portable/materializer.js'

const roots: string[] = []

async function tempRoot(): Promise<string> {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-review-inspection-cli-')))
  roots.push(root)
  return root
}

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

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.remove(root)))
})

describe('review inspect CLI entry', () => {
  it('emits the default review view and exit 0 for source-only finals', async () => {
    const root = await tempRoot()
    const outside = await tempRoot()
    const pluginRoot = path.join(root, 'plugins', 'fixture')
    const executionMarker = path.join(root, 'build-ran')
    const historicalReport = path.join(root, 'reports', 'reviews', 'historical', 'report.md')
    const historicalBytes = Buffer.from('# Review\r\n原始字节\r\n', 'utf8')
    await initializeCatalogWorkspace({ workspaceRoot: root })
    await fs.outputFile(historicalReport, historicalBytes)
    await fs.outputJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      name: 'fixture',
      version: '0.1.0',
      description: 'Review inspection CLI fixture.',
      platforms: ['generic', 'codex'],
      skills: './skills',
      scripts: { node: { build: { runner: 'node', path: './scripts/build.mjs' } } },
      marketplace: {
        category: 'test',
        strict: true,
        policy: {
          installation: 'AVAILABLE',
          authentication: 'ON_INSTALL',
        },
      },
    })
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'fixture', 'SKILL.md'),
      '---\nname: fixture\ndescription: Review fixture.\n---\n\n# Fixture\n',
    )
    await fs.outputFile(path.join(pluginRoot, 'scripts', 'build.mjs'), [
      "import fs from 'node:fs'",
      `fs.writeFileSync(${JSON.stringify(executionMarker)}, 'executed')`,
      "throw new Error('Inspection must not execute a build.')",
    ].join('\n'))
    const output = capture()

    const code = await runCli(['dev', 'review', 'inspect', pluginRoot, '--json'], {
      cwd: outside,
      io: output.io,
    })

    expect(code).toBe(0)
    expect(JSON.parse(output.stdout())).toMatchObject({
      schemaVersion: 2,
      status: 'success',
      command: 'dev.review.inspect',
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'requiredFinalMissing' }),
      ]),
      data: {
        view: 'review',
        target: { kind: 'plugin', path: pluginRoot },
        skills: expect.arrayContaining([
          expect.objectContaining({
            skill: 'fixture',
            sourcePath: path.join(pluginRoot, 'skills', 'fixture'),
            finalPath: null,
            digest: null,
            state: 'missing',
            evidencePath: null,
          }),
        ])
      }
    })

    const explicitReviewOutput = capture()
    expect(await runCli(['dev', 'review', 'inspect', pluginRoot, '--view', 'review', '--json'], {
      cwd: outside,
      io: explicitReviewOutput.io,
    })).toBe(0)
    expect(JSON.parse(explicitReviewOutput.stdout())).toEqual(JSON.parse(output.stdout()))

    const repeatedSkillOutput = capture()
    expect(await runCli([
      'dev', 'review', 'inspect', pluginRoot,
      '--skill', 'fixture', '--skill', 'fixture', '--json',
    ], {
      cwd: outside,
      io: repeatedSkillOutput.io,
    })).toBe(0)
    const repeatedSkills = JSON.parse(repeatedSkillOutput.stdout()).data.skills as Array<{
      skill: string
      profile: { platform: string; scope: string }
    }>
    expect(repeatedSkills.length).toBeGreaterThan(0)
    expect(new Set(repeatedSkills.map((entry) => entry.skill))).toEqual(new Set(['fixture']))
    expect(new Set(repeatedSkills.map((entry) =>
      `${entry.skill}:${entry.profile.platform}:${entry.profile.scope}`)).size).toBe(repeatedSkills.length)

    const textOutput = capture()
    expect(await runCli(['dev', 'review', 'inspect', pluginRoot], {
      cwd: outside,
      io: textOutput.io,
    })).toBe(0)
    expect(textOutput.stdout()).toContain('requiredFinalMissing')
    expect(textOutput.stderr()).not.toContain('requiredFinalMissing')
    expect(textOutput.stdout()).toContain('SUCCESS')
    expect(textOutput.stdout()).toContain('fixture')
    expect(textOutput.stdout()).toContain('missing')
    expect(await fs.pathExists(executionMarker)).toBe(false)
    expect(await fs.pathExists(path.join(root, '.aw', 'catalog'))).toBe(false)
    expect(await fs.readFile(historicalReport)).toEqual(historicalBytes)
  })

  it('rejects release views and archive commands without changing historical reports', async () => {
    const root = await tempRoot()
    const archiveRoot = path.join(root, 'reports', 'reviews', 'historical')
    const reportPath = path.join(archiveRoot, 'report.md')
    const manifestPath = path.join(archiveRoot, 'manifest.json')
    const report = Buffer.from('# Historical report\r\n原始报告\r\n', 'utf8')
    const record = Buffer.from('{"schemaVersion":1,"opaque":true}\n', 'utf8')
    await fs.outputFile(reportPath, report)
    await fs.outputFile(manifestPath, record)

    for (const viewArgs of [['--view', 'release'], ['--view=release']]) {
      const output = capture()
      expect(await runCli([
        'dev', 'review', 'inspect', root, ...viewArgs, '--json',
      ], { cwd: root, io: output.io })).toBe(2)
      expect(JSON.parse(output.stdout())).toMatchObject({
        schemaVersion: 2,
        status: 'failed',
        command: 'dev.review.inspect',
        diagnostics: [{ code: 'invalidOptionValue', subject: { field: 'view' } }],
        data: {}
      })
    }
    for (const command of ['digest', 'publish', 'verify', 'list', 'show']) {
      const output = capture()
      expect(await runCli(['dev', 'review', command], { cwd: root, io: output.io })).not.toBe(0)
      expect(output.stdout()).toMatch(/unknown command/iu)
      expect(output.stderr()).not.toMatch(/unknown command/iu)
    }

    expect(await fs.readFile(reportPath)).toEqual(report)
    expect(await fs.readFile(manifestPath)).toEqual(record)
    expect(await fs.readdir(archiveRoot)).toEqual(['manifest.json', 'report.md'])
    expect(await fs.readdir(root)).toEqual(['reports'])
  })

  it('keeps argument failures in the stable JSON failure shape', async () => {
    const output = capture()

    const code = await runCli(['dev', 'review', 'inspect', '--json'], { io: output.io })

    expect(code).toBe(2)
    expect(JSON.parse(output.stdout())).toMatchObject({
      schemaVersion: 2,
      status: 'failed',
      command: 'dev.review.inspect',
      diagnostics: [{ code: 'invalidArguments' }],
      data: {}
    })
  })

  it.each([
    ['plugin', false],
    ['skill', true],
  ] as const)('preserves a resolved canonical %s target when a binding is invalid', async (
    expectedKind,
    useSkillTarget,
  ) => {
    const root = await tempRoot()
    const materializedRoot = await tempRoot()
    const pluginRoot = path.join(root, 'plugins', 'invalid-binding')
    const skillRoot = path.join(pluginRoot, 'skills', 'invalid-binding')
    await initializeCatalogWorkspace({ workspaceRoot: root })
    await fs.outputJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      name: 'invalid-binding',
      version: '0.1.0',
      description: 'Invalid binding target fixture.',
      platforms: ['generic', 'codex'],
      skills: './skills',
      marketplace: {
        category: 'test',
        strict: true,
        policy: {
          installation: 'AVAILABLE',
          authentication: 'ON_INSTALL',
        },
      },
    })
    await fs.outputFile(
      path.join(skillRoot, 'SKILL.md'),
      '---\nname: invalid-binding\ndescription: Invalid binding fixture.\n---\n\n# Fixture\n',
    )
    const bindingPath = path.join(materializedRoot, 'aw-source-binding.json')
    await fs.writeJson(bindingPath, useSkillTarget
      ? { schemaVersion: 1, kind: 'aw-source-binding' }
      : { schemaVersion: 2, kind: 'damaged-binding' })
    const output = capture()

    const code = await runCli([
      'dev', 'review', 'inspect', useSkillTarget ? skillRoot : pluginRoot,
      '--platform', 'codex',
      '--scope', 'user',
      '--materialization', bindingPath,
      '--json',
    ], { cwd: root, io: output.io })

    expect(code).toBe(1)
    expect(JSON.parse(output.stdout())).toMatchObject({
      schemaVersion: 2,
      status: 'failed',
      command: 'dev.review.inspect',
      diagnostics: [{ code: 'sourceBindingInvalid' }],
      data: {
        view: 'review',
        target: {
          kind: expectedKind,
          path: useSkillTarget ? skillRoot : pluginRoot,
        },
        sources: [],
        skills: []
      }
    })
  })

  it('does not use a binding custom config as the default request config', async () => {
    const root = await tempRoot()
    const materializedRoot = path.join(await tempRoot(), 'materialized')
    const injectedHome = path.join(await tempRoot(), 'injected-home')
    const pluginRoot = path.join(root, 'plugins', 'portable-env')
    await initializeCatalogWorkspace({ workspaceRoot: root })
    await fs.outputJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      name: 'portable-env',
      version: '0.1.0',
      description: 'Portable environment fixture.',
      platforms: ['generic'],
      skills: './skills',
      scripts: { artifacts: { render: { runner: 'node', path: './scripts/render.mjs' } } },
      artifacts: { configKeys: ['flavor'], scopes: ['user'] },
      config: {
        schemaVersion: 5,
        fields: {
          flavor: { type: 'string', required: true, default: 'ambient' },
        },
      },
      marketplace: {
        category: 'test',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
    })
    const sourceSkill = path.join(pluginRoot, 'skills', 'portable')
    await fs.outputFile(
      path.join(sourceSkill, 'SKILL.md'),
      '---\nname: portable\ndescription: Portable fixture.\n---\n\n# Portable\n',
    )
    await fs.outputFile(path.join(sourceSkill, 'README.md'), '# Portable\n')
    const rendererTrace = path.join(root, 'renderer-trace.jsonl')
    await fs.outputFile(
      path.join(pluginRoot, 'scripts', 'render.mjs'),
      `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(rendererTrace)}, 'prepared\\n');
console.log(JSON.stringify({version:3,components:[],omitted:[],unmet:[]}));\n`,
    )
    const injectedEnv = { ...process.env, AW_HOME: injectedHome }
    await fs.outputJson(path.join(injectedHome, 'plugin-config', 'portable-env', 'config.json'), {
      schemaVersion: 6, common: { flavor: 'injected' }, platforms: {},
    })
    const workspace = await readCatalogWorkspace(root, { reservedImports: CLI_RESERVED_IMPORTS })
    const materialized = await materializePortableSkills({ plugins: workspace.plugins, pluginId: 'portable-env',
      platform: 'generic', scope: 'user', cwd: root, env: injectedEnv, outputRoot: materializedRoot, localCommandRecords: {} })
    const offlineRoot = path.join(await tempRoot(), 'offline')
    const offlineMaterialized = await materializePortableSkills({ plugins: workspace.plugins, pluginId: 'portable-env',
      platform: 'generic', scope: 'user', cwd: root, env: injectedEnv, outputRoot: offlineRoot })
    const rendererTraceBefore = await fs.readFile(rendererTrace, 'utf8')
    await fs.outputJson(path.join(injectedHome, 'plugin-config', 'portable-env', 'config.json'), {
      schemaVersion: 6, common: { flavor: 'ambient-home-value' }, platforms: {},
    })
    const written = await writeAwSourceBinding({
      rootDir: materializedRoot,
      source: await resolveWorkspaceBindingSource(workspace),
      subject: { plugin: 'portable-env' },
      profile: await resolvePortableProfileBindingInput({
        platform: 'generic',
        offlineConfig: { 'portable-env': { flavor: 'injected' } },
        plugins: workspace.plugins,
        pluginName: 'portable-env',
        scope: 'user',
        cwd: root,
        env: injectedEnv,
        managedCommands: true,
      }),
      preparation: materialized.preparation,
      artifacts: [{
        kind: 'portable-skill',
        plugin: 'portable-env',
        skill: 'portable',
        path: 'skills/portable',
      }],
    })
    const offlineWritten = await writeAwSourceBinding({
      rootDir: offlineRoot,
      source: await resolveWorkspaceBindingSource(workspace),
      subject: { plugin: 'portable-env' },
      profile: await resolvePortableProfileBindingInput({
        platform: 'generic',
        offlineConfig: { 'portable-env': { flavor: 'injected' } },
        plugins: workspace.plugins,
        pluginName: 'portable-env',
        scope: 'user',
        cwd: root,
        env: injectedEnv,
      }),
      preparation: offlineMaterialized.preparation,
      artifacts: [{
        kind: 'portable-skill',
        plugin: 'portable-env',
        skill: 'portable',
        path: 'skills/portable',
      }],
    })
    const args = [
      'dev', 'review', 'inspect', pluginRoot,
      '--platform', 'generic', '--scope', 'user',
      '--materialization', written.bindingPath,
      '--json',
    ]

    const ambientOutput = capture()
    expect(await runCli(args, { cwd: root, io: ambientOutput.io })).toBe(0)
    const ambientReceipt = JSON.parse(ambientOutput.stdout())
    expect(ambientReceipt).toMatchObject({
      schemaVersion: 2,
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'materializationNotSelected' }),
      ]),
      data: {
        view: 'review',
        skills: [{ state: 'missing', evidencePath: null }]
      }
    })

    const injectedOutput = capture()
    expect(await runCli(args, { cwd: root, env: injectedEnv, io: injectedOutput.io })).toBe(0)
    expect(JSON.parse(injectedOutput.stdout())).toEqual(ambientReceipt)

    const repeatedMaterializationOutput = capture()
    expect(await runCli([
      ...args.slice(0, -1), '--materialization', written.bindingPath, '--json',
    ], { cwd: root, env: injectedEnv, io: repeatedMaterializationOutput.io })).toBe(0)
    expect(JSON.parse(repeatedMaterializationOutput.stdout()))
      .toEqual(JSON.parse(injectedOutput.stdout()))

    const configFile = path.join(root, 'review-config.json')
    await fs.outputJson(configFile, { 'portable-env': { flavor: 'injected' } })
    const explicitConfigOutput = capture()
    expect(await runCli([
      ...args.slice(0, -1), '--config', configFile, '--json',
    ], { cwd: root, io: explicitConfigOutput.io })).toBe(0)
    expect(JSON.parse(explicitConfigOutput.stdout())).toMatchObject({
      schemaVersion: 2,
      data: {
        view: 'review',
        skills: [{ state: 'ready', evidencePath: written.bindingPath }]
      }
    })
    const offlineConfigOutput = capture()
    expect(await runCli([
      'dev', 'review', 'inspect', pluginRoot,
      '--platform', 'generic', '--scope', 'user',
      '--materialization', offlineWritten.bindingPath,
      '--config', configFile, '--json',
    ], { cwd: root, io: offlineConfigOutput.io })).toBe(0)
    expect(JSON.parse(offlineConfigOutput.stdout())).toMatchObject({
      schemaVersion: 2,
      diagnostics: expect.arrayContaining([
        expect.objectContaining({ code: 'materializationNotSelected' }),
      ]),
      data: {
        view: 'review',
        skills: [{ state: 'missing', evidencePath: null }],
      },
    })
    expect(await fs.readFile(rendererTrace, 'utf8')).toBe(rendererTraceBefore)
    await materialized.cleanup()

  })
})
