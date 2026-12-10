import os from 'node:os'
import path from 'node:path'

import fs from 'fs-extra'
import { afterEach, describe, expect, it } from 'vitest'

import { initializeCatalogWorkspace } from '@lesliechan721/aw-plugin-core'

import { runCli } from '../../src/index.js'

const roots: string[] = []

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.remove(root)))
})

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

describe('review command options', () => {
  it.each([
    ['unknown option', ['dev', 'review', 'inspect', 'target', '--unknown', '--json']],
    ['repeated single-value option', [
      'dev', 'review', 'inspect', 'target', '--scope', 'user', '--scope', 'project', '--json',
    ]],
    ['missing option value', ['dev', 'review', 'inspect', 'target', '--json', '--scope']],
    ['extra positional argument', ['dev', 'review', 'inspect', 'target', 'extra', '--json']],
    ...['both', 'agent-skills', 'claude-code', 'unknown-platform'].map((platform) => [
      `invalid platform ${platform}`, ['dev', 'review', 'inspect', 'target', '--platform', platform, '--json'],
    ] as [string, string[]]),
  ])('returns one inspect JSON argument failure for %s', async (_label, argv) => {
    const output = capture()

    const exitCode = await runCli(argv, { io: output.io })

    expect(exitCode).toBe(2)
    expect(JSON.parse(output.stdout())).toEqual(expect.objectContaining({
      schemaVersion: 2,
      status: 'failed',
      command: 'dev.review.inspect',
      diagnostics: [expect.objectContaining({ code: _label.startsWith('invalid platform') || _label === 'repeated single-value option' ? 'invalidOptionValue' : 'invalidArguments' })],
      data: {}
    }))
  })

  it.each([
    ['unknown option', [
      'dev', 'review', 'prepare', 'target', '--platform', 'codex', '--scope', 'user',
      '--out', 'prepared', '--unknown', '--json',
    ]],
    ['repeated single-value option', [
      'dev', 'review', 'prepare', 'target', '--platform', 'codex', '--platform', 'claude',
      '--scope', 'user', '--out', 'prepared', '--json',
    ]],
    ['missing required option', [
      'dev', 'review', 'prepare', 'target', '--platform', 'codex', '--out', 'prepared', '--json',
    ]],
    ['extra positional argument', [
      'dev', 'review', 'prepare', 'target', 'extra', '--platform', 'codex', '--scope', 'user',
      '--out', 'prepared', '--json',
    ]],
    ...['both', 'agent-skills', 'claude-code', 'unknown-platform'].map((platform) => [
      `invalid platform ${platform}`, ['dev', 'review', 'prepare', 'target', '--platform', platform, '--scope', 'user', '--out', 'prepared', '--json'],
    ] as [string, string[]]),
    ['missing platform', ['dev', 'review', 'prepare', 'target', '--scope', 'user', '--out', 'prepared', '--json']],
  ])('returns one prepare JSON argument failure for %s', async (_label, argv) => {
    const output = capture()

    const exitCode = await runCli(argv, { io: output.io })

    expect(exitCode).toBe(2)
    expect(JSON.parse(output.stdout())).toEqual(expect.objectContaining({
      schemaVersion: 2,
      status: 'failed',
      command: 'dev.review.prepare',
      diagnostics: [expect.objectContaining({ code: _label.startsWith('invalid platform') || _label === 'repeated single-value option' ? 'invalidOptionValue' : 'invalidArguments' })],
      data: {}
    }))
  })

  it('renders a plain-text preparation failure without JSON framing', async () => {
    const output = capture()

    const exitCode = await runCli([
      'dev', 'review', 'prepare', 'missing-target',
      '--platform', 'codex', '--scope', 'user', '--out', 'prepared',
    ], { io: output.io })

    expect(exitCode).toBe(3)
    expect(output.stdout()).toContain('BLOCKED')
    expect(output.stdout()).toContain('[catalogWorkspaceMissing]')
    expect(output.stderr()).not.toContain('catalogWorkspaceMissing')
    expect(() => JSON.parse(output.stdout())).toThrow()
  })

  it('exits 2 for unsafeOutput and unsupportedProfile while preserving recovery issue details', async () => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-review-prepare-cli-')))
    roots.push(root)
    const pluginRoot = path.join(root, 'plugins', 'demo')
    await initializeCatalogWorkspace({ workspaceRoot: root })
    await fs.outputJson(path.join(pluginRoot, '.agents-plugin', 'plugin.json'), {
      schemaVersion: 4,
      name: 'demo',
      version: '0.1.0',
      description: 'Review prepare exit code fixture.',
      platforms: ['codex'],
      skills: './skills',
      marketplace: {
        category: 'test',
        strict: true,
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
      },
    })
    await fs.outputFile(
      path.join(pluginRoot, 'skills', 'demo', 'SKILL.md'),
      '---\nname: demo\ndescription: Fixture skill.\n---\n\n# Demo\n',
    )

    const existingOut = path.join(root, 'existing-out')
    await fs.ensureDir(existingOut)

    const jsonOutput = capture()
    const unsafeJsonExit = await runCli([
      'dev', 'review', 'prepare', pluginRoot,
      '--platform', 'codex', '--scope', 'user', '--out', existingOut, '--json',
    ], { cwd: root, io: jsonOutput.io })
    expect(unsafeJsonExit).toBe(2)
    expect(JSON.parse(jsonOutput.stdout())).toMatchObject({
      schemaVersion: 2,
      command: 'dev.review.prepare',
      status: 'failed',
      diagnostics: [{ code: 'unsafeOutput' }],
      data: {
        target: { kind: 'plugin', path: pluginRoot },
        issues: [{ code: 'unsafeOutput', path: existingOut }],
      },
    })

    const textOutput = capture()
    const unsafeTextExit = await runCli([
      'dev', 'review', 'prepare', pluginRoot,
      '--platform', 'codex', '--scope', 'user', '--out', existingOut,
    ], { cwd: root, io: textOutput.io })
    expect(unsafeTextExit).toBe(2)
    expect(textOutput.stdout()).toContain(`[unsafeOutput] ${existingOut}`)

    const unsupportedOutput = capture()
    const unsupportedExit = await runCli([
      'dev', 'review', 'prepare', pluginRoot,
      '--platform', 'claude', '--scope', 'user', '--out', path.join(root, 'fresh-out'), '--json',
    ], { cwd: root, io: unsupportedOutput.io })
    expect(unsupportedExit).toBe(2)
    expect(JSON.parse(unsupportedOutput.stdout())).toMatchObject({
      schemaVersion: 2,
      command: 'dev.review.prepare',
      status: 'failed',
      diagnostics: [{ code: 'unsupportedProfile' }],
    })
  })
})
