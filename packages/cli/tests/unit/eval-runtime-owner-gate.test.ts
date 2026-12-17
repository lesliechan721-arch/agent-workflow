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
    'description: Validate, inspect, dry-run, execute, regrade, report, and triage AW Agent Skill Evals.',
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
    'interface:\n  display_name: AW Skill Eval\npolicy:\n  allow_implicit_invocation: true\n',
  )
  await fs.outputJson(path.join(root, 'aw-plugin-requirements.json'), { schemaVersion: 1, requiredCapabilities: ['aw.skill-eval.v4', 'aw.cli-output.v2'] })
  for (const name of ['triage', 'suite-and-plan', 'execution-and-safety']) {
    await fs.outputFile(path.join(root, 'references', name + '.md'), '# Reference\n')
  }
  return root
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => fs.remove(root)))
})

describe('Eval runtime owner gate', () => {
  it.each([
    'aw dev eval materialize --help',
    'aw-skill-eval cases validate <suite.json...> --json',
    'aw-skill-eval config show --json',
    'aw-skill-eval config show [--config <file>] [--no-config] --json',
    'aw-skill-eval drivers inspect --json',
    'aw-skill-eval drivers inspect --models --json',
    'aw-skill-eval drivers inspect [driver[/preset][:model[@effort]]] [--models] [--acp-command <arg>...] --json',
    'aw-skill-eval doctor --json',
    'aw-skill-eval doctor [--models] [--config <file>] [--no-config] --json',
    'aw-skill-eval run --plan <plan.json> --dry-run --json',
    'aw-skill-eval run --plan <plan.json> [--suite <file>...] [--target <preset>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json',
    'aw-skill-eval run --plan <plan.json> --out <new-run-dir> --json',
    'aw-skill-eval run --plan <plan.json> --out <new-run-dir> [--suite <file>...] [--target <preset>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--grade-id <id>] [--allow-unrestricted-judge] [--html <report.html>] --json',
    'aw-skill-eval regrade <run-dir> --dry-run --json',
    'aw-skill-eval regrade <run-dir> [--suite <updated.json>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--allow-partial] [--allow-unrestricted-judge] --dry-run --json',
    'aw-skill-eval regrade <run-dir> --json',
    'aw-skill-eval regrade <run-dir> [--suite <updated.json>...] [--grade-id <id>] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--allow-partial] [--allow-unrestricted-judge] [--html <report.html>] [--compare-grade <base-id>] --json',
    'aw-skill-eval report <run-dir> --html <report.html> --json',
  ])('accepts a public command %s', async (command) => {
    await expect(assertRunnerSkillBundle(await writeRunnerSkill(command))).resolves.toBeDefined()
  })

  it.each([
    'aw dev eval prepare --help', 'aw dev eval check --json', 'aw skill eval check <plugin>',
    'aw-skill-eval spec validate <spec>', 'aw-skill-eval audit validate <audit> --spec <spec>',
    'aw-skill-eval run <spec>', 'aw-skill-eval run', 'aw-skill-eval run --plan <plan.json> --out <new-run-dir> --unsafe',
    'aw-skill-eval result validate <result> --spec <spec> --audit <audit>',
    'aw-skill-eval config show [--config <file> | --no-config] --json',
  ])('rejects an undocumented invocation %s', async (command) => {
    await expect(assertRunnerSkillBundle(await writeRunnerSkill(command))).rejects.toThrow(/undocumented/u)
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
    ['references/suite-and-plan.md', '```sh\nnode helper.mjs\n```'],
    ['README.md', '```console\n$ node helper.mjs\n```'],
    ['SKILL.md', '```shell-session\n$ node helper.mjs\n```'],
    ['SKILL.md', '```terminal\n$ node helper.mjs\n```'],
    ['SKILL.md', 'Use `env AW_EVAL=1 aw-skill-eval doctor --json`.'],
    ['SKILL.md', 'Use `python helper.py`.'],
    ['SKILL.md', 'Use `python3 helper.py`.'],
    ['SKILL.md', 'Use `/usr/bin/node helper.mjs`.'],
  ])('rejects undocumented commands in %s (%s)', async (file, content) => {
    const root = await writeRunnerSkill('aw-skill-eval cases validate <suite.json...> --json')
    await fs.ensureFile(path.join(root, file))
    await fs.appendFile(path.join(root, file), `\n${content}\n`)

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(
      `Runner final ${file} shell commands must directly execute aw or aw-skill-eval`,
    )
  })

  it.each([
    '```js\nexport function validateSuite(input) { return input.cases.length > 0 }\n```',
    '```json\n{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object"}\n```',
  ])('rejects an embedded implementation in a reference (%s)', async (source) => {
    const root = await writeRunnerSkill('aw-skill-eval doctor --json')
    await fs.appendFile(path.join(root, 'references/suite-and-plan.md'), source)
    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(/embedded/u)
  })

  it('rejects missing references and stale capabilities', async () => {
    const root = await writeRunnerSkill('aw-skill-eval doctor --json')
    await fs.outputJson(path.join(root, 'aw-plugin-requirements.json'), { requiredCapabilities: ['aw.skill-eval.v3'] })
    await expect(assertRunnerSkillBundle(root)).rejects.toThrow('aw.skill-eval.v4')
    await fs.remove(path.join(root, 'references', 'suite-and-plan.md'))
    await expect(assertRunnerSkillBundle(root)).rejects.toThrow('suite-and-plan.md')
  })

  it.each(['scripts/validate-eval-cases.mjs', 'scripts/run-evals'])('rejects any bundled scripts directory entry: %s', async (file) => {
    const root = await writeRunnerSkill('aw-skill-eval doctor --json')
    await fs.outputFile(path.join(root, file), 'export {}\n')

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow('unexpected directory: scripts')
  })

  it.each(['references/aw-eval-profile.md', 'references/audit-and-triage.md', 'references/other.md'])('rejects an unapproved Runner file: %s', async (file) => {
    const root = await writeRunnerSkill('aw-skill-eval doctor --json')
    await fs.outputFile(path.join(root, file), '# unapproved\n')

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(`unexpected file: ${file}`)
  })
})
