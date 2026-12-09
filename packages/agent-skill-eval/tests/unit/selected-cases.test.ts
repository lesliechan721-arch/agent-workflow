import { describe, expect, it } from 'vitest'
import { parseSelectedCases, validateSelectedCases } from '../../src/index.js'

function conversation(overrides: Record<string, unknown> = {}) {
  return {
    version: 1,
    suite: { kind: 'conversation', unitUnderTest: 'fixture-skill' },
    cases: [{
      id: 'conversation',
      split: 'validation',
      tags: [],
      prompt: 'Prepare the requested files.',
      assertions: ['The conversation finishes.'],
      ...overrides,
    }],
  }
}

describe('Selected Cases conversation write boundaries', () => {
  it.each([undefined, null, 'out/**'])('requires an explicit write allowlist (%s)', (allowedWorkspaceChanges) => {
    expect(() => parseSelectedCases(conversation({
      expected: { workspaceUnchanged: false, allowedWorkspaceChanges },
    }))).toThrow(/expected\.allowedWorkspaceChanges/u)
  })

  it.each([{ artifacts: undefined }, { artifacts: [] }])(
    'requires artifact assertions for a non-empty write allowlist ($artifacts)',
    ({ artifacts }) => {
      expect(() => parseSelectedCases(conversation({
        expected: { allowedWorkspaceChanges: ['out/**'], artifacts },
      }))).toThrow(/expected\.artifacts/u)
    },
  )

  it.each(['output/nested/report.txt', 'summary.txt.bak'])('rejects an artifact outside the write allowlist (%s)', (path) => {
    expect(() => parseSelectedCases(conversation({
      expected: {
        workspaceUnchanged: false,
        allowedWorkspaceChanges: ['out/**', 'summary.txt'],
        artifacts: [{ path: 'summary.txt', exists: true }, { path, exists: true }],
      },
    }))).toThrow(/expected\.artifacts\[1\]\.path/u)
  })

  it('accepts exact paths and nested paths under the allowed directory', () => {
    const expected = {
      workspaceUnchanged: false,
      allowedWorkspaceChanges: ['out/**', 'summary.txt'],
      artifacts: [
        { path: 'out/nested/report.txt', exists: true, contains: ['done'], notContains: ['error'] },
        { path: 'summary.txt', json: { status: 'ok' } },
      ],
    }
    expect(parseSelectedCases(conversation({ expected })).cases[0]?.expected).toEqual(expected)
  })

  it('accepts an explicit empty allowlist without artifacts', () => {
    const expected = { workspaceUnchanged: false, allowedWorkspaceChanges: [] }
    expect(parseSelectedCases(conversation({ expected })).cases[0]?.expected).toEqual(expected)
  })

  it.each(['.git/config', '.agents/x', '.codex/x', '.GIT/config', '.AGENTS/x', '.CODEX/x'])(
    'rejects control paths in every conversation workspace boundary (%s)',
    (controlPath) => {
      expect(() => parseSelectedCases(conversation({
        input: { workspaceFiles: { [controlPath]: 'fixture' } },
      }))).toThrow(/input\.workspaceFiles/u)
      expect(() => parseSelectedCases(conversation({
        expected: { artifacts: [{ path: controlPath }] },
      }))).toThrow(/artifacts\[0\]\.path.*control directory/u)
      expect(() => parseSelectedCases(conversation({
        expected: {
          allowedWorkspaceChanges: [`${controlPath.split('/')[0]}/**`],
          artifacts: [{ path: 'report.txt' }],
        },
      }))).toThrow(/allowedWorkspaceChanges.*control directory/u)
    },
  )

  it.each([
    ['exists', 'false'], ['contains', []], ['contains', [' ']], ['contains', 'text'],
    ['notContains', []], ['notContains', [1]], ['json', []], ['json', null],
  ])('rejects an invalid artifact %s value (%j)', (field, value) => {
    expect(() => parseSelectedCases(conversation({
      expected: { artifacts: [{ path: 'report.txt', [field]: value }] },
    }))).toThrow(`artifacts[0].${field}`)
  })

  it('rejects repeated artifact paths', () => {
    expect(() => parseSelectedCases(conversation({
      expected: { artifacts: [{ path: 'report.txt', exists: true }, { path: 'report.txt', contains: ['done'] }] },
    }))).toThrow(/artifacts\[1\]\.path.*duplicate/u)
  })

  it('accepts the same directory names below an ordinary workspace directory', () => {
    const input = {
      workspaceFiles: {
        'examples/.git/config': 'example',
        'examples/.agents/instructions.md': 'example',
        'examples/.codex/config.toml': 'example',
      },
    }
    expect(parseSelectedCases(conversation({ input })).cases[0]?.input).toEqual(input)
  })

  it.each(['', ' \t\n'])('rejects a blank scripted fallback answer (%j)', (unexpectedQuestionAnswer) => {
    expect(() => parseSelectedCases(conversation({
      input: { scriptedReplies: [{ answersByIndex: ['yes'], unexpectedQuestionAnswer }] },
    }))).toThrow(/unexpectedQuestionAnswer/u)
  })
})

describe('Selected Cases policy', () => {
  const policy = {
    optimization: 'Prioritize recall.',
    falseNegativeCost: 'Missed requests stay manual.',
    falsePositiveCost: 'Unneeded work costs time.',
    rationale: 'Common requests should be handled consistently.',
  }
  const document = conversation()

  it('accepts a missing policy by default and rejects it in strict mode', async () => {
    expect(parseSelectedCases(document).suite.policy).toBeUndefined()
    await expect(validateSelectedCases(document, { strict: true })).resolves.toMatchObject({
      valid: false,
      calculated: null,
      errors: [expect.stringContaining('suite.policy')],
    })
  })

  it.each(Object.keys(policy))('requires policy.%s only in strict mode', (key) => {
    const partialPolicy = Object.fromEntries(Object.entries(policy).filter(([name]) => name !== key))
    const partial = { ...document, suite: { ...document.suite, policy: partialPolicy } }
    expect(parseSelectedCases(partial).suite.policy).toEqual(partialPolicy)
    expect(() => parseSelectedCases(partial, { strict: true })).toThrow(`suite.policy.${key}`)
  })

  it('accepts all four policy fields in strict mode', async () => {
    const complete = { ...document, suite: { ...document.suite, policy } }
    await expect(validateSelectedCases(complete, { strict: true })).resolves.toMatchObject({
      valid: true,
      errors: [],
      calculated: { suite: { policy } },
    })
  })

  it.each([' \t', 0])('rejects a policy value that is not a non-empty string (%j)', (rationale) => {
    const invalid = { ...document, suite: { ...document.suite, policy: { ...policy, rationale } } }
    expect(() => parseSelectedCases(invalid, { strict: true })).toThrow('suite.policy.rationale')
  })
})
