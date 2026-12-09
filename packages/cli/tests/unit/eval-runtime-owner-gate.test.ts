import os from 'node:os'
import path from 'node:path'

import fs from 'fs-extra'
import { afterEach, describe, expect, it } from 'vitest'

import {
  assertRunnerSkillBundle,
} from '../../../../scripts/verify-eval-runtime-owner.mjs'

const tempRoots: string[] = []

async function writeRunnerSkill(commands: string | string[]): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-eval-runtime-owner-'))
  tempRoots.push(root)
  const commandLines = Array.isArray(commands) ? commands : [commands]
  await fs.outputFile(path.join(root, 'SKILL.md'), [
    '---',
    'name: aw-skill-eval',
    'description: Validate, audit, prepare, run, and triage AW Agent Skill Evals.',
    'user-invocable: true',
    'disable-model-invocation: true',
    '---',
    '',
    'Requires @lesliechan721/agent-skill-eval >=0.1.0.',
    '',
    '```sh',
    ...commandLines,
    '```',
    '',
  ].join('\n'))
  await fs.outputFile(path.join(root, 'README.md'), '# AW Skill Eval\n')
  await fs.outputFile(
    path.join(root, 'agents', 'openai.yaml'),
    'interface:\n  display_name: AW Skill Eval\npolicy:\n  allow_implicit_invocation: false\n',
  )
  await fs.outputJson(path.join(root, 'aw-plugin-requirements.json'), { schemaVersion: 1 })
  return root
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => fs.remove(root)))
})

describe('Eval runtime owner gate', () => {
  it.each([
    ['prepare help', 'aw dev eval prepare --help'],
    [
      'complete prepare selection',
      'aw dev eval prepare <plugin> <skill> --suite <suite> --profile <profile> --output <new-spec-directory> --json',
    ],
  ])('accepts the documented AW %s command', async (_label, command) => {
    const root = await writeRunnerSkill(command)

    await expect(assertRunnerSkillBundle(root)).resolves.toBeDefined()
  })

  it('rejects any other AW command', async () => {
    const root = await writeRunnerSkill('aw skill eval check <plugin> --skill <skill> --json')

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(
      'undocumented aw command: aw skill eval check <plugin> --skill <skill> --json',
    )
  })

  it('rejects a Runner model command without its required Audit', async () => {
    const root = await writeRunnerSkill('aw-skill-eval run <spec.json>')

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(
      'undocumented aw-skill-eval command: aw-skill-eval run <spec.json>',
    )
  })

  it.each([
    'aw-skill-eval cases validate <cases.json>',
    'aw-skill-eval cases validate <cases.json> --strict',
    'aw-skill-eval cases validate <cases.json> [--strict]',
    'aw-skill-eval cases validate <cases>',
    'aw-skill-eval spec validate <spec>',
    'aw-skill-eval audit validate <audit> --spec <spec>',
    'aw-skill-eval run <spec> --audit <audit>',
    'aw-skill-eval result validate <result> --spec <spec> --audit <audit>',
    'aw-skill-eval inspect-result <result> --spec <spec> --audit <audit>',
  ])('accepts the documented Runner validation command: %s', async (command) => {
    const root = await writeRunnerSkill(command)

    await expect(assertRunnerSkillBundle(root)).resolves.toBeDefined()
  })

  it.each([
    ['npm wrapper', 'npx aw-skill-eval capabilities --json'],
    ['Node wrapper', 'node scripts/run-evals.mjs'],
    ['bundled script', './scripts/run-evals'],
    ['legacy case validator script reference', 'scripts/validate-eval-cases.mjs'],
  ])('rejects a %s command', async (_label, command) => {
    const root = await writeRunnerSkill(command)

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(
      'must directly execute aw or aw-skill-eval',
    )
  })

  it.each([
    ['references/aw-eval-profile.md', '```sh\nnode helper.mjs\n```'],
    ['README.md', '```console\n$ node helper.mjs\n```'],
    ['SKILL.md', '```shell-session\n$ node helper.mjs\n```'],
    ['SKILL.md', '```terminal\n$ node helper.mjs\n```'],
    ['SKILL.md', 'Use `env AW_EVAL=1 aw-skill-eval doctor --json`.'],
    ['SKILL.md', 'Use `python helper.py`.'],
    ['SKILL.md', 'Use `python3 helper.py`.'],
    ['SKILL.md', 'Use `/usr/bin/node helper.mjs`.'],
  ])('rejects undocumented commands in %s (%s)', async (file, content) => {
    const root = await writeRunnerSkill('aw-skill-eval cases validate <cases.json>')
    await fs.ensureFile(path.join(root, file))
    await fs.appendFile(path.join(root, file), `\n${content}\n`)

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(
      `Runner final ${file} shell commands must directly execute aw or aw-skill-eval`,
    )
  })

  it('allows the documented aw-skill-eval references and audit template without any scripts directory', async () => {
    const root = await writeRunnerSkill([
      'aw-skill-eval cases validate <cases.json> [--strict]',
      'aw-skill-eval run <spec.json> --audit <audit.json>',
    ])
    await fs.outputJson(path.join(root, 'assets', 'eval-audit-template.json'), { version: 1 })
    await fs.outputFile(path.join(root, 'references', 'audit-and-triage.md'), '# Audit and Triage\n')
    await fs.outputFile(path.join(root, 'references', 'aw-eval-profile.md'), '# Profile\n')
    await fs.outputFile(path.join(root, 'references', 'execution-and-safety.md'), '# Safety\n')
    await fs.appendFile(
      path.join(root, 'SKILL.md'),
      '\nUse `assets/eval-audit-template.json` as the shape sample.\n',
    )

    await expect(assertRunnerSkillBundle(root)).resolves.toBeDefined()
  })

  it.each(['scripts/validate-eval-cases.mjs', 'scripts/run-evals'])('rejects any bundled scripts directory entry: %s', async (file) => {
    const root = await writeRunnerSkill('aw-skill-eval run <spec.json> --audit <audit.json>')
    await fs.outputFile(path.join(root, file), 'export {}\n')

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow('unexpected directory: scripts')
  })

  it.each(['assets/other.json', 'references/other.md'])('rejects an unapproved Runner file: %s', async (file) => {
    const root = await writeRunnerSkill('aw-skill-eval run <spec.json> --audit <audit.json>')
    await fs.outputFile(path.join(root, file), '# unapproved\n')

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(`unexpected file: ${file}`)
  })
})
