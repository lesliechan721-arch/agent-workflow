import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const cli = path.resolve('dist', 'bin.js')
const document = {
  version: 1,
  suite: { kind: 'conversation', unitUnderTest: 'fixture-skill' },
  cases: ['second', 'first'].map((id) => ({
    id,
    split: 'validation',
    tags: [],
    prompt: 'Describe the outcome.',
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

  it('reports the ordered case IDs and digest of the original file bytes', () => {
    const result = validate(file)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stderr).toBe('')
    expect(JSON.parse(result.stdout)).toEqual({
      valid: true,
      errors: [],
      strict: false,
      calculated: {
        version: 1,
        suite: { ...document.suite, hasPolicy: false },
        caseCount: 2,
        caseIds: ['second', 'first'],
        casesDigest: `sha256:${createHash('sha256').update(contents).digest('hex')}`,
      },
    })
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
    { name: 'malformed JSON', source: '{', strict: false, error: expect.any(String) },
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
