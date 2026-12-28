import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { PLUGIN_AUTHORING_CAPABILITY_SURFACES, type PluginAuthoringCapabilitySurfaceName } from '@lesliechan721/aw-plugin-core/manifest'
import { describe, expect, it } from 'vitest'

import { IMPLEMENTED_AW_CAPABILITIES } from '../../src/commands/aw-capabilities.js'
import type { PluginCapabilitiesResult } from '../../src/commands/plugin-capabilities.js'
import { buildProgram } from '../../src/index.js'
import { runCliEntry } from '../helpers/cli-entry.js'

interface Topic {
  id: string
  title: string
  summary: string
  surfaces: PluginAuthoringCapabilitySurfaceName[]
}

const expected = {
  'plugin-basics': ['manifest', 'scripts'],
  components: ['extensions', 'mcp', 'hook-handlers'],
  config: ['config', 'scripts'],
  projection: ['artifacts', 'platform-components', 'platform-capabilities'],
  'managed-commands': ['managed-commands', 'extensions'],
  'native-tools': ['native-tools'],
  'build-sharing': ['build-config'],
  'catalog-release': ['manifest'],
}

async function guide(args: string[], exitCode = 0) {
  const result = await runCliEntry(['dev', 'guide', ...args, '--json'])
  expect(result.exitCode, result.stdout || result.stderr).toBe(exitCode)
  return result.parseJsonStdout<{ command: string; status: string; data: {
    mode: string; schemaVersion: number; awVersion: string; coreVersion: string
    items: Topic[]; topic: Topic & { content: string }; capabilities?: PluginCapabilitiesResult['capabilities']
  }; diagnostics: Array<{ code: string; message: string }> }>()
}

async function installedTopics(): Promise<Topic[]> {
  const result = await guide(['--list'])
  expect(result).toMatchObject({ command: 'dev.guide', status: 'success', data: {
    mode: 'list', schemaVersion: 1, awVersion: expect.any(String), coreVersion: expect.any(String),
  } })
  return result.data.items
}

const execFileAsync = promisify(execFile)
const awEntry = fileURLToPath(new URL('../../dist/index.js', import.meta.url))

function sourceGuide(id: string): Promise<string> {
  return readFile(new URL(`../../guides/dev/${id}.md`, import.meta.url), 'utf8')
}

async function implementedEvalCliCapabilities(): Promise<string[]> {
  const { stdout } = await execFileAsync(process.execPath, [awEntry, 'dev', 'eval', 'version', '--json'], {
    encoding: 'utf8',
    timeout: 12_000,
  })
  const parsed = JSON.parse(stdout) as { name?: unknown; capabilities?: unknown }
  expect(parsed.name).toBe('@lesliechan721/agent-skill-eval')
  expect(Array.isArray(parsed.capabilities)).toBe(true)
  const capabilities = parsed.capabilities as unknown[]
  expect(capabilities.length).toBeGreaterThan(0)
  for (const capability of capabilities) {
    expect(capability).toEqual(expect.stringMatching(/^aw\.eval-cli\.v[1-9][0-9]*$/u))
  }
  return capabilities as string[]
}

describe('offline development guides', () => {
  it('lists every fixed topic and serves its non-empty source Markdown byte for byte', async () => {
    const items = await installedTopics()
    expect(items.map(({ id }) => id)).toEqual(Object.keys(expected))
    expect((await guide([])).data.items).toEqual(items)
    for (const item of items) {
      expect(item.title.trim()).not.toBe('')
      expect(item.summary.trim()).not.toBe('')
      const content = await sourceGuide(item.id)
      expect(content.trim(), item.id).not.toBe('')
      const shown = await guide([item.id])
      expect(shown.data).toMatchObject({ mode: 'show', topic: { ...item, content } })
      expect(shown.data.capabilities).toBeUndefined()
    }
  })

  it('covers exactly the authoring registry and returns actual data for every requested surface', async () => {
    const items = await installedTopics()
    expect(Object.fromEntries(items.map(({ id, surfaces }) => [id, surfaces]))).toEqual(expected)
    expect(new Set(items.flatMap(({ surfaces }) => surfaces))).toEqual(new Set(PLUGIN_AUTHORING_CAPABILITY_SURFACES))
    for (const { id, surfaces } of items) {
      const { data } = await guide([id, '--with-capabilities'])
      expect(Object.keys(data.capabilities ?? {})).toEqual(surfaces)
      for (const surface of surfaces) {
        expect(data.capabilities?.[surface]).toEqual(expect.arrayContaining([
          expect.objectContaining({ field: expect.any(String), type: expect.any(String) }),
        ]))
        const reference = await runCliEntry(['dev', 'plugin', 'capabilities', '--surface', surface, '--json'])
        expect(reference.exitCode, reference.stderr).toBe(0)
        const { data: referenceData } = reference.parseJsonStdout<{ data: PluginCapabilitiesResult }>()
        const entries = referenceData.capabilities[surface]
        expect(entries?.length).toBeGreaterThan(0)
        expect(data.capabilities?.[surface]).toEqual(entries)
      }
    }
  })

  it('references only implemented capability IDs and registered surface names', async () => {
    // Static contract exception: Markdown in the shipped CLI is a runnable author reference; behavior test is not suitable because prose does not execute references.
    const evalCapabilities = await implementedEvalCliCapabilities()
    for (const id of Object.keys(expected)) {
      const markdown = await sourceGuide(id)
      for (const [, capability] of markdown.matchAll(/`(aw\.[a-z0-9.-]+\.v[0-9]+)`/gu)) {
        const registry = capability.startsWith('aw.eval-cli.')
          ? evalCapabilities
          : IMPLEMENTED_AW_CAPABILITIES
        expect(registry, id).toContain(capability)
      }
      for (const [, surface] of markdown.matchAll(/--surface(?:\s+|=)([a-z0-9-]+)/gu)) {
        expect(PLUGIN_AUTHORING_CAPABILITY_SURFACES, id).toContain(surface)
      }
    }
  })

  it('references only actual Commander command paths, including nested publication and runtime commands', async () => {
    // Static contract exception: Markdown in the shipped CLI tells authors which commands exist; behavior test is not suitable because prose does not invoke the command parser.
    const program = buildProgram()
    for (const id of Object.keys(expected)) {
      const markdown = await sourceGuide(id)
      for (const match of markdown.matchAll(/\baw (?:dev|plugin|command|source|target|self|cache)(?:[ \t]+[a-z][a-z0-9-]*)*/gu)) {
        const invocation = match[0]
        const after = markdown.slice((match.index ?? 0) + invocation.length)
        let command = program
        const segments = invocation.split(/\s+/u).slice(1)
        const allowGroupFlag = /^[ \t]+--help\b/u.test(after)
          || (invocation === 'aw dev eval' && /^[ \t]+--version\b/u.test(after))
        const requireLeaf = segments[0] === 'dev' && !allowGroupFlag
        while (command.commands.length && (requireLeaf || segments.length > 0)) {
          const segment = segments.shift()
          const child = command.commands.find((candidate) => candidate.name() === segment)
          expect(child, `${id}: ${invocation} does not match a registered command`).toBeDefined()
          command = child!
        }
      }
    }
  })

  it.each([
    { args: ['--list', 'projection'], code: 'invalidArguments' },
    { args: ['--with-capabilities'], code: 'invalidArguments' },
    { args: ['--list', '--with-capabilities'], code: 'invalidArguments' },
    { args: ['unknown-topic'], code: 'unknownGuideTopic' },
  ])('returns exit 2 for $args', async ({ args, code }) => {
    const result = await guide(args, 2)
    expect(result).toMatchObject({ command: 'dev.guide', status: 'failed', diagnostics: [{ code }] })
    if (code === 'unknownGuideTopic') {
      for (const id of Object.keys(expected)) expect(result.diagnostics[0]!.message).toContain(id)
    }
  })
})
