import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { computeCanonicalDirectoryDigest, computeEvalFileDigest, computeSkillDigest } from '@lesliechan721/agent-skill-eval'

const cli = path.resolve('dist', 'bin.js')
const document = {
  version: 1,
  suite: { kind: 'conversation', unitUnderTest: 'fixture-skill' },
  cases: ['second', 'first'].map((id) => ({
    id,
    split: 'validation',
    tags: [],
    prompt: '请描述结果 💡',
    assertions: ['The requested outcome is described.'],
  })),
}
const policy = {
  optimization: 'Prioritize recall.',
  falseNegativeCost: 'High.',
  falsePositiveCost: 'Low.',
  rationale: 'Recovering a missed request takes longer.',
}

describe('aw-skill-eval cases validate', () => {
  let root: string
  const file = 'cases.json'
  const contents = `${JSON.stringify(document, null, 2)}\n`
  const emojiOffset = contents.indexOf('💡')

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'eval-dist-cases-'))
    await writeFile(path.join(root, file), contents)
  })

  afterEach(async () => {
    await rm(root, { recursive: true, force: true })
  })

  function validate(...args: string[]) {
    const child = spawnSync(process.execPath, [cli, 'cases', 'validate', ...args], {
      cwd: root,
      encoding: 'utf8',
      timeout: 5000,
    })
    expect(child.error).toBeUndefined()
    expect(child.signal).toBeNull()
    return child
  }

  it('reports ordered IDs and the same multi-byte digest as the public helper and spec validate', async () => {
    const result = validate(file)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    const casesDigest = `sha256:${createHash('sha256').update(contents).digest('hex')}`
    expect(JSON.parse(result.stdout)).toEqual({
      valid: true,
      errors: [],
      strict: false,
      calculated: {
        version: 1,
        suite: { ...document.suite, hasPolicy: false },
        caseCount: 2,
        caseIds: ['second', 'first'],
        casesDigest,
      },
    })
    expect(await computeEvalFileDigest(path.join(root, file))).toBe(casesDigest)
    const workspace = path.join(root, 'workspace')
    const skill = path.join(root, 'target', 'SKILL.md')
    await mkdir(workspace)
    await mkdir(path.dirname(skill))
    await writeFile(skill, '# Test\n')
    await writeFile(path.join(root, 'spec.json'), JSON.stringify({
      version: 1,
      source: { plugin: 'fixture', skill: document.suite.unitUnderTest, suite: 'fixture', profile: 'validation' },
      workspace: { path: 'workspace', digest: await computeCanonicalDirectoryDigest(workspace) },
      target: { path: 'target', digest: await computeSkillDigest(path.dirname(skill)) },
      cases: { path: file, digest: casesDigest },
      provider: 'codex-conversation',
      runs: 1, timeoutMs: 1000, baseline: { type: 'without-skill' }, outputDir: 'output',
    }))
    const spec = spawnSync(process.execPath, [cli, 'spec', 'validate', 'spec.json'], {
      cwd: root, encoding: 'utf8', timeout: 5000,
    })
    expect(spec.status, spec.stderr || spec.stdout).toBe(0)
    expect(JSON.parse(spec.stdout)).toMatchObject({ valid: true, calculated: { caseDigest: casesDigest } })
  })

  it.each([
    { supplied: {}, strict: false, hasPolicy: false },
    { supplied: { rationale: policy.rationale }, strict: false, hasPolicy: true },
    { supplied: policy, strict: true, hasPolicy: true },
  ])('reports hasPolicy=$hasPolicy with strict=$strict', async ({ supplied, strict, hasPolicy }) => {
    await writeFile(path.join(root, file), JSON.stringify({
      ...document,
      suite: { ...document.suite, policy: supplied },
    }))
    const result = validate(file, ...(strict ? ['--strict'] : []))
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toMatchObject({
      valid: true,
      strict,
      calculated: { suite: { hasPolicy } },
    })
  })

  it.each([
    { name: 'malformed JSON', source: '{', strict: false, error: expect.stringContaining('Invalid JSON:') },
    {
      name: 'invalid UTF-8 inside otherwise valid JSON',
      source: Buffer.concat([
        Buffer.from(contents.slice(0, emojiOffset)),
        Buffer.from([0xff]),
        Buffer.from(contents.slice(emojiOffset + '💡'.length)),
      ]),
      strict: false,
      error: expect.stringContaining('Invalid UTF-8:'),
    },
    {
      name: 'a conversation with an invalid write boundary',
      source: JSON.stringify({
        ...document,
        cases: [{ ...document.cases[0], expected: { workspaceUnchanged: false } }],
      }),
      strict: false,
      error: expect.stringContaining('allowedWorkspaceChanges'),
    },
    {
      name: 'a strict suite without a policy',
      source: JSON.stringify(document),
      strict: true,
      error: expect.stringContaining('suite.policy'),
    },
  ])('prints a validation result and exits 1 for $name', async ({ source, strict, error }) => {
    await writeFile(path.join(root, file), source)
    const result = validate(file, ...(strict ? ['--strict'] : []))
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual({ valid: false, errors: [error], strict, calculated: null })
  })

  it.each([
    ['exists', { artifacts: [{ path: 'report.txt', exists: 'false' }] }],
    ['contains', { artifacts: [{ path: 'report.txt', contains: [] }] }],
    ['notContains', { artifacts: [{ path: 'report.txt', notContains: [' '] }] }],
    ['json', { artifacts: [{ path: 'report.txt', json: [] }] }],
    ['duplicate', { artifacts: [{ path: 'report.txt' }, { path: 'report.txt' }] }],
    ['allowedWorkspaceChanges', { allowedWorkspaceChanges: ['.GIT/**'], artifacts: [{ path: 'report.txt' }] }],
    ['control directory', { artifacts: [{ path: '.AGENTS/x' }] }],
    ['control directory', { artifacts: [{ path: '.CODEX/x' }] }],
  ])('reports %s validation errors from the dist command', async (error, expected) => {
    await writeFile(path.join(root, file), JSON.stringify({
      ...document, cases: [{ ...document.cases[0], expected }],
    }))
    const result = validate(file)
    expect(result.status, result.stderr).toBe(1)
    expect(JSON.parse(result.stdout)).toMatchObject({
      valid: false, calculated: null, errors: [expect.stringContaining(error)],
    })
  })

  it.each([
    { name: 'a missing argument', args: [] },
    { name: 'an extra path', args: [file, 'another.json'] },
    { name: 'an unknown option', args: [file, '--unknown'] },
    { name: 'a repeated option', args: [file, '--strict', '--strict'] },
    { name: 'a missing file', args: ['missing.json'] },
    { name: 'a directory', args: ['.'] },
    { name: 'a symlink to a valid file', args: ['linked.json'], link: true },
  ])('uses stderr and exits 2 for $name', async ({ args, link }) => {
    if (link) await symlink(path.join(root, file), path.join(root, 'linked.json'), 'file')
    const result = validate(...args)
    expect(result.status, result.stderr).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toMatch(/\[ERROR\]/u)
  })
})
