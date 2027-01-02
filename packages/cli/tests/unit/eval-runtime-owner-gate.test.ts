import os from 'node:os'
import path from 'node:path'

import fs from 'fs-extra'
import { afterEach, describe, expect, it } from 'vitest'

import {
  assertCliEvalImportBoundary,
  assertEvalCliStubParity,
  assertRunnerSkillBundle,
} from '../../../../scripts/verify-eval-runtime-owner.mjs'
import { scanJavaScriptImportSpecifiers } from '../../authoring/scripts/lib/javascript-import-scanner.mjs'

const tempRoots: string[] = []
const runnerCapabilities = [
  'aw.skill-eval.v4',
  'aw.skill-eval.v5',
  'aw.skill-eval.v6',
  'aw.skill-eval.v7',
  'aw.skill-eval.v8',
  'aw.skill-eval.v9',
  'aw.skill-eval.v10',
  'aw.skill-eval.v11',
  'aw.cli-output.v2',
]

async function writeRunnerSkill(commands: string | string[]): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-eval-runtime-owner-'))
  tempRoots.push(root)
  const commandLines = Array.isArray(commands) ? commands : [commands]
  await fs.outputFile(path.join(root, 'SKILL.md'), [
    '---',
    'name: aw-skill-eval',
    'description: Validate, inspect, dry-run, execute, regrade, blind-compare, report, and triage AW Agent Skill Evals.',
    'compatibility: Requires aw supporting aw.skill-eval.v11 (bundling @lesliechan721/agent-skill-eval >=0.1.0), or standalone aw-skill-eval supporting aw.eval-cli.v8.',
    '---',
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
  await fs.outputJson(path.join(root, 'aw-plugin-requirements.json'), {
    schemaVersion: 1,
    requiredCapabilities: runnerCapabilities,
  })
  for (const name of ['triage', 'suite-and-plan', 'analysis-and-comparison', 'execution-and-safety']) {
    await fs.outputFile(path.join(root, 'references', name + '.md'), '# Reference\n')
  }
  return root
}

async function writeCliSrcFixture(files: Record<string, string>): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-cli-eval-boundary-'))
  tempRoots.push(root)
  for (const [relativePath, content] of Object.entries(files)) {
    await fs.outputFile(path.join(root, relativePath), content)
  }
  return root
}

const sampleExpectedStubSurface = {
  awHelpCommands: [
    { command: 'dev.eval.materialize', name: 'materialize', description: 'Materialize' },
    { command: 'dev.eval.doctor', name: 'doctor', passthroughExitCode: true },
    { command: 'dev.eval.compare', name: 'compare', passthroughExitCode: true },
    { command: 'dev.eval.status', name: 'status', passthroughExitCode: true },
    { command: 'dev.eval.pricing', name: 'pricing', passthroughExitCode: true },
    { command: 'dev.eval.runs', name: 'runs', passthroughExitCode: true },
    { command: 'dev.eval.reconcile', name: 'reconcile', passthroughExitCode: true },
  ],
  evalHelpCommands: [
    'doctor',
    'runs clean',
    'compare',
    'status',
    'pricing sync',
    'pricing show',
    'config set-profile',
    'reconcile',
  ],
  evalCommandHelp: {
    doctor: { command: 'doctor', options: ['--agent', '--json', '--probe'] },
    runs: { command: 'runs', subcommands: ['runs clean'] },
    'runs clean': { command: 'runs clean', options: ['--dry-run', '--json', '--older-than', '--root'] },
    compare: { command: 'compare', options: ['--cells', '--json'] },
    status: { command: 'status', options: ['--json'] },
    pricing: { command: 'pricing', subcommands: ['pricing show', 'pricing sync'] },
    'pricing sync': { command: 'pricing sync', options: ['--json'] },
    'pricing show': { command: 'pricing show', options: ['--json'] },
    'config set-profile': { command: 'config set-profile', options: ['--config', '--default-judge', '--json', '--label', '--target', '--user-simulator'] },
    reconcile: { command: 'reconcile', options: ['--config', '--grade', '--json', '--judge', '--no-config', '--plan', '--plan-base-dir', '--profile', '--run', '--strict-isolation', '--suite', '--target', '--tier', '--user-simulator'] },
  },
  evalCapabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8'],
  drivers: [
    {
      driver: 'codex',
      judgeSafety: 'os-readonly-enforced',
      readonlyFsEnforced: 'enforced',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
      explicitCompaction: 'native',
      effectiveEndpoint: { provider: 'openai', channel: 'unknown', baseUrlHost: null },
    },
    {
      driver: 'pi',
      judgeSafety: 'zero-tool-enforced',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
      explicitCompaction: 'native',
    },
    {
      driver: 'acp',
      acpPreset: 'copilot',
      judgeSafety: 'advisory',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'unsupported',
      instructionsInjection: 'unsupported',
      explicitCompaction: 'unsupported',
      effectiveEndpoint: { provider: 'copilot', channel: 'unknown', baseUrlHost: null },
    },
  ],
}

async function writeEvalStubFixture(overrides: {
  awHelpCommands?: unknown
  awPassthrough?: string[]
  awEvalCommandHelp?: Record<string, unknown>
  awCapabilities?: unknown
  awDrivers?: unknown
  awDoctorDrivers?: unknown
  evalHelpCommands?: unknown
  evalCommandHelp?: Record<string, unknown>
  evalCapabilities?: unknown
  evalDrivers?: unknown
  evalDoctorDrivers?: unknown
  writeLedgerInCwd?: boolean
} = {}): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-eval-stub-parity-'))
  tempRoots.push(root)
  const awHelpCommands = overrides.awHelpCommands ?? sampleExpectedStubSurface.awHelpCommands.map(
    ({ command, name, passthroughExitCode }) => ({ command, name, ...(passthroughExitCode ? { passthroughExitCode: true } : {}) }),
  )
  const awPassthrough = overrides.awPassthrough ?? sampleExpectedStubSurface.awHelpCommands
    .filter(entry => entry.passthroughExitCode).map(entry => entry.name)
  const awEvalCommandHelp = overrides.awEvalCommandHelp ?? sampleExpectedStubSurface.evalCommandHelp
  const awCapabilities = overrides.awCapabilities ?? sampleExpectedStubSurface.evalCapabilities
  const awDrivers = overrides.awDrivers ?? sampleExpectedStubSurface.drivers
  const awDoctorDrivers = overrides.awDoctorDrivers ?? awDrivers
  const evalHelpCommands = overrides.evalHelpCommands ?? sampleExpectedStubSurface.evalHelpCommands
  const evalCommandHelp = overrides.evalCommandHelp ?? sampleExpectedStubSurface.evalCommandHelp
  const evalCapabilities = overrides.evalCapabilities ?? sampleExpectedStubSurface.evalCapabilities
  const evalDrivers = overrides.evalDrivers ?? sampleExpectedStubSurface.drivers
  const evalDoctorDrivers = overrides.evalDoctorDrivers ?? evalDrivers
  const recordLedgerSnippet = overrides.writeLedgerInCwd
    ? [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        'fs.mkdirSync(path.join(process.cwd(), ".cli-ledger"), { recursive: true });',
        'fs.appendFileSync(path.join(process.cwd(), ".cli-ledger", "calls.jsonl"), "{}\\n");',
      ]
    : []

  const formatCommandHelp = `function formatCmd(map, pos) {
  const key = pos.length >= 2 && map[pos[0] + " " + pos[1]] ? pos[0] + " " + pos[1] : pos[0];
  const entry = map[key];
  if (!entry) return null;
  return {
    command: entry.command,
    ...(entry.subcommands ? { subcommands: entry.subcommands.map((name) => ({ name })) } : {}),
    ...(entry.options ? { options: entry.options.map((flag) => ({ flag })) } : {}),
  };
}`

  await fs.outputFile(path.join(root, 'aw'), [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(4);',
    `const passthrough = new Set(${JSON.stringify(awPassthrough)});`,
    `const cmdMap = ${JSON.stringify(awEvalCommandHelp)};`,
    formatCommandHelp,
    'if (args.includes("--help")) {',
    '  const pos = args.filter((tok) => !tok.startsWith("-"));',
    '  if (passthrough.has(pos[0])) {',
    '    process.stdout.write(JSON.stringify(formatCmd(cmdMap, pos)) + "\\n");',
    '  } else {',
    `    process.stdout.write(JSON.stringify({ status: "success", data: { commands: ${JSON.stringify(awHelpCommands)} } }) + "\\n");`,
    '  }',
    '  process.exit(0);',
    '}',
    ...recordLedgerSnippet,
    'if (args[0] === "version") {',
    `  process.stdout.write(JSON.stringify({ name: "@lesliechan721/agent-skill-eval", capabilities: ${JSON.stringify(awCapabilities)} }) + "\\n");`,
    '  process.exit(0);',
    '}',
    'if (args[0] === "drivers" && args[1] === "inspect") {',
    `  process.stdout.write(JSON.stringify({ drivers: ${JSON.stringify(awDrivers)} }) + "\\n");`,
    '  process.exit(0);',
    '}',
    'if (args[0] === "doctor") {',
    `  process.stdout.write(JSON.stringify({ drivers: ${JSON.stringify(awDoctorDrivers)} }) + "\\n");`,
    '  process.exit(0);',
    '}',
    'process.exit(2);',
  ].join('\n'))

  await fs.outputFile(path.join(root, 'aw-skill-eval'), [
    '#!/usr/bin/env node',
    'const args = process.argv.slice(2);',
    `const cmdMap = ${JSON.stringify(evalCommandHelp)};`,
    formatCommandHelp,
    'if (args.includes("--help")) {',
    '  const pos = args.filter((tok) => !tok.startsWith("-"));',
    '  if (pos.length === 0) {',
    `    process.stdout.write(JSON.stringify({ command: "aw-skill-eval", commands: ${JSON.stringify(evalHelpCommands)}.map((command) => ({ command })) }) + "\\n");`,
    '  } else {',
    '    process.stdout.write(JSON.stringify(formatCmd(cmdMap, pos)) + "\\n");',
    '  }',
    '  process.exit(0);',
    '}',
    ...recordLedgerSnippet,
    'if (args[0] === "version") {',
    `  process.stdout.write(JSON.stringify({ name: "@lesliechan721/agent-skill-eval", capabilities: ${JSON.stringify(evalCapabilities)} }) + "\\n");`,
    '  process.exit(0);',
    '}',
    'if (args[0] === "drivers" && args[1] === "inspect") {',
    `  process.stdout.write(JSON.stringify({ drivers: ${JSON.stringify(evalDrivers)} }) + "\\n");`,
    '  process.exit(0);',
    '}',
    'if (args[0] === "doctor") {',
    `  process.stdout.write(JSON.stringify({ drivers: ${JSON.stringify(evalDoctorDrivers)} }) + "\\n");`,
    '  process.exit(0);',
    '}',
    'process.exit(2);',
  ].join('\n'))
  return root
}

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => fs.remove(root)))
})

describe('Eval runtime owner gate', () => {
  it.each([
    'aw dev eval materialize --help',
    'aw dev eval version --json',
    'aw dev eval --version --json',
    'aw dev eval cases validate <suite.json...> --json',
    'aw dev eval config show --json',
    'aw dev eval config show [--config <file>] [--no-config] --json',
    'aw dev eval config set-target <name> --platform <platform> --agent <spec> [--tier <tier>...] [--label <text>] [--default] [--no-default] [--config <file>] [--json]',
    'aw dev eval config set-judge <name> --agent <spec> [--label <text>] [--default] [--config <file>] [--json]',
    'aw dev eval config set-default-judge <preset-or-spec> [--config <file>] [--json]',
    'aw dev eval config set-profile cross --target a:judge-b --target b:judge-a',
    'aw dev eval config unset profile <name>',
    'aw dev eval run --plan - --profile <name> --dry-run --json',
    'aw dev eval reconcile --plan <plan.json> --run <run-dir> --run <other-dir> --json',
    'aw dev eval config unset target <name> [--config <file>] [--json]',
    'aw dev eval config unset judge <name> [--config <file>] [--json]',
    'aw dev eval config unset default-judge [--config <file>] [--json]',
    'aw dev eval drivers inspect --json',
    'aw dev eval drivers inspect --models --json',
    'aw dev eval drivers inspect [driver[/preset][:model[@effort]]] [--models] [--acp-command <arg>...] --json',
    'aw dev eval doctor --json',
    'aw dev eval status <dir> --json',
    'aw dev eval status <dir> --json || aw-skill-eval version --json',
    'aw dev eval runs clean --json',
    'aw dev eval runs clean [--older-than <duration>] [--root <abs-dir>] [--dry-run] --json',
    'aw-skill-eval runs clean --older-than <duration> --dry-run --json',
    'aw dev eval pricing sync [--source <url-or-preset>] [--config <file>] --json',
    'aw-skill-eval pricing show [--config <file>] [--no-config] --json',
    'aw dev eval doctor --probe <spec-or-preset> [--config <file>] [--no-config] --json',
    'aw dev eval run --plan - --dry-run --json',
    'aw dev eval run --plan - [--plan-base-dir <dir>] [--config <file>] [--no-config] --dry-run --json',
    'aw dev eval run --plan - --plan-base-dir <dir> --dry-run --json',
    'aw-skill-eval run --plan - [--plan-base-dir <dir>] --dry-run --json',
    'aw dev eval run --plan <plan.json> [--out <new-run-dir>] [--dry-run] --json',
    'aw dev eval run --plan <plan.json> [--out <new-dir>] [--dry-run] --json',
    'aw dev eval run --plan <plan.json> [--dry-run] --json',
    'aw dev eval run --plan <plan.json> --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> [--out <new-dir>] [--dry-run] --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> [--dry-run] --json',
    'aw dev eval run --plan <plan.json> [--no-pricing-fetch] --dry-run --json',
    'aw dev eval run --resume <run-dir> [--retry-errors] [--no-pricing-fetch] --dry-run --json',
    'aw-skill-eval run --resume <run-dir> --retry-errors --json',
    'aw dev eval regrade <run-dir> --resume <grade-id> [--retry-errors] --dry-run --json',
    'aw dev eval regrade <run-dir> --resume <grade-id> [--concurrency <n>] [--retry-errors] --dry-run --json',
    'aw dev eval compare --resume <cmp-dir> [--concurrency <n>] [--retry-errors] --json',
    'aw dev eval compare <run-dir> --resume <cmp-dir-or-id> --json',
    'aw dev eval compare <run-dir> --resume <cmp-dir> --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> --resume <cmp-dir> --json',
    'aw dev eval compare <run-dir> --resume <id> [--concurrency <n>] --dry-run --json',
    'aw dev eval run --plan <plan.json> --out <new-run-dir> [--allow-partial] [--dry-run] --json',
    'aw dev eval regrade <run-dir> [--concurrency <n>] [--dry-run] --json',
    'aw dev eval compare <run-dir> [--concurrency <n>] [--dry-run] --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> --out <new-dir> [--concurrency <n>] [--dry-run] --json',
    'aw dev eval report <run-dir> --compare <id> --breakdown <dims> --json',
    'aw-skill-eval report <cmp-dir> --breakdown <dims> --json',
    'aw dev eval doctor [--models] [--config <file>] [--no-config] --json',
    'aw dev eval run --plan <plan.json> --dry-run --json',
    'aw dev eval run --plan <plan.json> [--suite <file>...] [--target <preset>...] [--tier <tier>] [--judge <spec-or-preset>] [--user-simulator <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json',
    'aw dev eval run --plan <plan.json> --out <new-run-dir> --json',
    'aw dev eval run --plan <plan.json> --out <new-run-dir> [--suite <file>...] [--target <preset>...] [--tier <tier>] [--judge <spec-or-preset>] [--user-simulator <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--grade-id <id>] [--allow-unrestricted-judge] --json',
    'aw dev eval regrade <run-dir> --dry-run --json',
    'aw dev eval regrade <run-dir> [--suite <updated.json>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-partial] [--allow-unrestricted-judge] --dry-run --json',
    'aw dev eval regrade <run-dir> --json',
    'aw dev eval regrade <run-dir> [--suite <updated.json>...] [--grade-id <id>] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-partial] [--allow-unrestricted-judge] [--compare-grade <base-id>] --json',
    'aw dev eval compare <run-dir> --dry-run --json',
    'aw dev eval compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json',
    'aw dev eval compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--no-reveal] --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] --out <new-dir> [--judge <spec-or-preset>] [--config <file>] [--no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--no-reveal] --json',
    'aw dev eval report <run-dir> --json',
    'aw dev eval report <cmp-dir> --no-reveal --json',
    'aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] [--compare <id>] [--no-reveal] --json',
    'aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --json',
    'aw dev eval report <run-dir> [--compare <id>] --no-reveal --json',
    'aw-skill-eval version --json',
    'aw-skill-eval cases validate <suite.json...> --json',
    'aw-skill-eval config show [--config <file>] [--no-config] --json',
    'aw-skill-eval drivers inspect --models --json',
    'aw-skill-eval doctor [--models] [--config <file>] [--no-config] --json',
    'aw-skill-eval run --plan <plan.json> [--suite <file>...] [--target <preset>...] [--tier <tier>] [--judge <spec-or-preset>] [--user-simulator <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json',
    'aw-skill-eval regrade <run-dir> [--strict-isolation] --dry-run --json',
    'aw-skill-eval compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] --dry-run --json',
    'aw-skill-eval compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] --out <new-dir> [--no-reveal] --json',
    'aw-skill-eval report <run-dir> [--compare <id>] --no-reveal --json',
    'aw dev eval regrade <run-dir> --judge <spec-or-preset> --compare-grade <base-id> --dry-run --json',
    'aw dev eval compare <run-dir> --cells <cellA,cellB> --compare-id <id> --judge <spec-or-preset> --dry-run --json',
    'aw dev eval run --help',
    'aw-skill-eval runs clean --help',
  ])('accepts a public command %s', async (command) => {
    await expect(assertRunnerSkillBundle(await writeRunnerSkill(command))).resolves.toBeDefined()
  })

  it.each([
    'aw dev eval prepare --help',
    'aw dev eval check --json',
    'aw skill eval check <plugin>',
    'aw dev eval config show [--config <file> | --no-config] --json',
    'aw dev eval config unset profile',
    'aw dev eval config unset (target <name> | judge <name>) --json',
    'aw-skill-eval spec validate <spec>',
    'aw-skill-eval audit validate <audit> --spec <spec>',
    'aw-skill-eval run <spec>',
    'aw-skill-eval run',
    'aw-skill-eval run --plan <plan.json> --out <new-run-dir> --unsafe',
    'aw-skill-eval result validate <result> --spec <spec> --audit <audit>',
    'aw-skill-eval config show [--config <file> | --no-config] --json',
    'aw dev eval compare <run-dir> [--cells <cellA,cellB> | --cell-a <id>] --json',
    'aw dev eval compare --resume <id> --json',
    'aw dev eval compare --resume <cmp-dir-or-id> --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> --resume <id> --json',
    'aw dev eval compare <run-dir-a> <run-dir-b> --resume <cmp-dir-or-id> --json',
    'aw dev eval run --plan - --json',
    'aw dev eval run --plan - --out <new-run-dir> --json',
    'aw dev eval run --plan <plan.json> --plan-base-dir <dir> --dry-run --json',
    'aw dev eval runs clean --force --json',
    'aw dev eval regrade <run-dir> [--concurrency <n>] [--concurrency <n>] --dry-run --json',
    'aw dev eval status <dir> --json | aw-skill-eval version --json',
    'aw dev eval run --plan <plan.json> --out <new-run-dir> [--allow-partial] [--dry-run] --json |',
    'aw dev eval compare <run-dir> --unsafe --json',
    'aw dev eval pricing clear --json',
    'aw dev eval status <dir> --retry-errors --json',
    'aw dev eval run --plan <plan.json> --retry-errors --json',
    'aw dev eval doctor --probe --json',
    'aw dev eval report <cmp-dir> --no-reveal --breakdown <dims> --json',
    'aw dev eval regrade <run-dir> --cells <cellA,cellB> --json',
    'aw dev eval run --plan <plan.json> --grade <id> --json',
    'aw dev eval version --judge <spec> --help',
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
    ['SKILL.md', 'Use `env AW_EVAL=1 aw dev eval doctor --json`.'],
    ['SKILL.md', 'Use `python helper.py`.'],
    ['SKILL.md', 'Use `python3 helper.py`.'],
    ['SKILL.md', 'Use `/usr/bin/node helper.mjs`.'],
  ])('rejects undocumented commands in %s (%s)', async (file, content) => {
    const root = await writeRunnerSkill('aw dev eval cases validate <suite.json...> --json')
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
    const root = await writeRunnerSkill('aw dev eval doctor --json')
    await fs.appendFile(path.join(root, 'references/suite-and-plan.md'), source)
    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(/embedded/u)
  })

  it('rejects missing references and stale capabilities', async () => {
    const root = await writeRunnerSkill('aw dev eval doctor --json')
    for (const missing of runnerCapabilities) {
      await fs.outputJson(path.join(root, 'aw-plugin-requirements.json'), {
        requiredCapabilities: runnerCapabilities.filter(id => id !== missing),
      })
      await expect(assertRunnerSkillBundle(root)).rejects.toThrow(missing)
    }

    for (const extra of ['aw.skill-eval.v3', 'aw.skill-eval.v12']) {
      await fs.outputJson(path.join(root, 'aw-plugin-requirements.json'), {
        requiredCapabilities: [extra, ...runnerCapabilities],
      })
      await expect(assertRunnerSkillBundle(root)).rejects.toThrow('aw.skill-eval.v11')
    }

    await fs.outputJson(path.join(root, 'aw-plugin-requirements.json'), {
      requiredCapabilities: runnerCapabilities,
    })
    await fs.remove(path.join(root, 'references', 'analysis-and-comparison.md'))
    await expect(assertRunnerSkillBundle(root)).rejects.toThrow('analysis-and-comparison.md')
  })

  it.each(['scripts/validate-eval-cases.mjs', 'scripts/run-evals'])('rejects any bundled scripts directory entry: %s', async (file) => {
    const root = await writeRunnerSkill('aw dev eval doctor --json')
    await fs.outputFile(path.join(root, file), 'export {}\n')

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow('unexpected directory: scripts')
  })

  it.each(['references/aw-eval-profile.md', 'references/audit-and-triage.md', 'references/other.md'])('rejects an unapproved Runner file: %s', async (file) => {
    const root = await writeRunnerSkill('aw dev eval doctor --json')
    await fs.outputFile(path.join(root, file), '# unapproved\n')

    await expect(assertRunnerSkillBundle(root)).rejects.toThrow(`unexpected file: ${file}`)
  })

  it('allows commands/eval-forward.ts to resolve only @lesliechan721/agent-skill-eval/bin', async () => {
    const cliSrc = await writeCliSrcFixture({
      'index.ts': 'export { forwardEval } from "./commands/eval-forward.js"\n',
      'commands/eval-forward.ts': [
        'import { fileURLToPath } from "node:url"',
        'export function resolveBin() {',
        '  return fileURLToPath(import.meta.resolve("@lesliechan721/agent-skill-eval/bin"))',
        '}',
      ].join('\n'),
    })

    await expect(assertCliEvalImportBoundary(cliSrc)).resolves.toMatchObject({
      allowedFile: 'commands/eval-forward.ts',
      allowedSpecifier: '@lesliechan721/agent-skill-eval/bin',
    })
  })

  it.each([
    [
      'static import from another CLI module',
      {
        'commands/eval-forward.ts': 'export const bin = import.meta.resolve("@lesliechan721/agent-skill-eval/bin")\n',
        'commands/skill-eval.ts': 'import { runPlan } from "@lesliechan721/agent-skill-eval"\nexport const run = runPlan\n',
      },
      /commands\/skill-eval\.ts/u,
    ],
    [
      'bin resolution from another CLI module',
      {
        'commands/eval-forward.ts': 'export const bin = import.meta.resolve("@lesliechan721/agent-skill-eval/bin")\n',
        'index.ts': 'export const bin = import.meta.resolve("@lesliechan721/agent-skill-eval/bin")\n',
      },
      /index\.ts/u,
    ],
    [
      'relative path import into agent-skill-eval',
      {
        'commands/eval-forward.ts': 'export const bin = import.meta.resolve("@lesliechan721/agent-skill-eval/bin")\n',
        'commands/other.ts': 'import { loadSuites } from "../../../agent-skill-eval/src/index.js"\nexport { loadSuites }\n',
      },
      /commands\/other\.ts/u,
    ],
    [
      'library API import inside commands/eval-forward.ts',
      {
        'commands/eval-forward.ts': [
          'import { runPlan } from "@lesliechan721/agent-skill-eval"',
          'export const bin = import.meta.resolve("@lesliechan721/agent-skill-eval/bin")',
          'export { runPlan }',
        ].join('\n'),
      },
      /commands\/eval-forward\.ts/u,
    ],
    [
      'dynamic import inside commands/eval-forward.ts',
      {
        'commands/eval-forward.ts': [
          'export const bin = import.meta.resolve("@lesliechan721/agent-skill-eval/bin")',
          'export async function load() { return import("@lesliechan721/agent-skill-eval/bin") }',
        ].join('\n'),
      },
      /commands\/eval-forward\.ts/u,
    ],
    [
      'non-bin subpath resolve inside commands/eval-forward.ts',
      {
        'commands/eval-forward.ts': 'export const api = import.meta.resolve("@lesliechan721/agent-skill-eval")\n',
      },
      /commands\/eval-forward\.ts/u,
    ],
    [
      'missing commands/eval-forward.ts',
      {
        'index.ts': 'export const ok = true\n',
      },
      /eval-forward\.ts/u,
    ],
  ])('rejects CLI-to-Eval import boundary violation: %s', async (_label, files, pattern) => {
    const cliSrc = await writeCliSrcFixture(files)
    await expect(assertCliEvalImportBoundary(cliSrc)).rejects.toThrow(pattern)
  })

  it('accepts discover-cli-bin and envelope-cli-bin stubs matching the built surface, isolates ledger writes, and allows extra optional host fields', async () => {
    const discoverDir = await writeEvalStubFixture({
      evalDrivers: sampleExpectedStubSurface.drivers.map((entry) => ({
        ...entry,
        optionalHostDiagnostic: 'allowed-extra-field',
      })),
    })
    await expect(assertEvalCliStubParity({
      fixtureName: 'discover-cli-bin',
      fixtureDir: discoverDir,
      expected: sampleExpectedStubSurface,
    })).resolves.toMatchObject({
      stubs: ['aw', 'aw-skill-eval'],
      capabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8'],
      driverKeys: ['codex', 'pi', 'acp/copilot'],
      verified: true,
    })

    const envelopeDir = await writeEvalStubFixture({ writeLedgerInCwd: true })
    await expect(assertEvalCliStubParity({
      fixtureName: 'envelope-cli-bin',
      fixtureDir: envelopeDir,
      expected: sampleExpectedStubSurface,
    })).resolves.toMatchObject({
      stubs: ['aw', 'aw-skill-eval'],
      driverKeys: ['codex', 'pi', 'acp/copilot'],
      verified: true,
    })
    expect(await fs.pathExists(path.join(envelopeDir, '.cli-ledger'))).toBe(false)
  })

  it.each([
    [
      'discover-cli-bin',
      'stale aw dev eval --help --json missing status and pricing',
      {
        awHelpCommands: [
          { command: 'dev.eval.materialize', name: 'materialize' },
          { command: 'dev.eval.doctor', name: 'doctor', passthroughExitCode: true },
          { command: 'dev.eval.compare', name: 'compare', passthroughExitCode: true },
        ],
      },
      /discover-cli-bin\/aw .* dev eval --help --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'aw stub missing forwarded subcommand from passthroughCommands',
      { awPassthrough: ['doctor'] },
      /discover-cli-bin\/aw .* dev eval compare --help --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'aw stub missing forwarded pricing',
      { awPassthrough: ['doctor', 'compare', 'status'] },
      /discover-cli-bin\/aw .* dev eval pricing --help --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'stale aw-skill-eval --help doctor flags',
      {
        evalCommandHelp: {
          ...sampleExpectedStubSurface.evalCommandHelp,
          doctor: { command: 'doctor', options: ['--agent', '--json'] },
        },
      },
      /discover-cli-bin\/aw-skill-eval .* doctor --help --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'stale version --json capabilities in aw stub',
      { awCapabilities: sampleExpectedStubSurface.evalCapabilities.slice(0, -1) },
      /discover-cli-bin\/aw .* version --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'stale driver roster in aw-skill-eval drivers inspect',
      {
        evalDrivers: [
          { driver: 'codex', judgeSafety: 'os-readonly-enforced', readonlyFsEnforced: 'enforced' },
        ],
      },
      /discover-cli-bin\/aw-skill-eval .* drivers inspect --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'stale aw stub missing forwarded runs',
      { awPassthrough: ['doctor', 'compare', 'status', 'pricing', 'reconcile'] },
      /discover-cli-bin\/aw .* dev eval runs --help --json drifted/u,
    ],
    [
      'envelope-cli-bin',
      'stale aw stub missing forwarded reconcile',
      { awPassthrough: ['doctor', 'compare', 'status', 'pricing', 'runs'] },
      /envelope-cli-bin\/aw .* dev eval reconcile --help --json drifted/u,
    ],
    [
      'envelope-cli-bin',
      'missing explicitCompaction in envelope-cli-bin drivers inspect',
      {
        evalDrivers: sampleExpectedStubSurface.drivers.map(({ explicitCompaction: _dropped, ...rest }) => rest),
      },
      /envelope-cli-bin\/aw-skill-eval .* drivers inspect --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'stale explicitCompaction metadata in aw doctor output',
      { awDoctorDrivers: sampleExpectedStubSurface.drivers.map(d => ({ ...d, explicitCompaction: 'native' })) },
      /discover-cli-bin\/aw .* doctor --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'stale judgeSafety metadata in aw doctor output',
      {
        awDoctorDrivers: sampleExpectedStubSurface.drivers.map(d =>
          d.driver === 'codex' ? { ...d, judgeSafety: 'advisory' } : d),
      },
      /discover-cli-bin\/aw .* doctor --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'stale explicitSkillInjection capability in aw-skill-eval drivers inspect',
      {
        evalDrivers: sampleExpectedStubSurface.drivers.map(d =>
          d.driver === 'codex' ? { ...d, explicitSkillInjection: 'unsupported' } : d),
      },
      /discover-cli-bin\/aw-skill-eval .* drivers inspect --json drifted/u,
    ],
    [
      'envelope-cli-bin',
      'missing effectiveEndpoint on non-pi driver',
      {
        evalDrivers: sampleExpectedStubSurface.drivers.map(({ effectiveEndpoint: _dropped, ...rest }) => rest),
      },
      /envelope-cli-bin\/aw-skill-eval .* drivers inspect --json drifted/u,
    ],
    [
      'envelope-cli-bin',
      'malformed effectiveEndpoint missing baseUrlHost',
      {
        evalDrivers: sampleExpectedStubSurface.drivers.map(d =>
          d.driver === 'codex'
            ? { ...d, effectiveEndpoint: { provider: 'openai', channel: 'unknown' } }
            : d),
      },
      /envelope-cli-bin\/aw-skill-eval .* drivers inspect --json drifted/u,
    ],
    [
      'discover-cli-bin',
      'spurious effectiveEndpoint on pi driver',
      {
        evalDrivers: sampleExpectedStubSurface.drivers.map(d =>
          d.driver === 'pi'
            ? { ...d, effectiveEndpoint: { provider: 'pi', channel: 'unknown', baseUrlHost: null } }
            : d),
      },
      /discover-cli-bin\/aw-skill-eval .* drivers inspect --json drifted/u,
    ],
  ])('rejects %s drift: %s', async (fixtureName, _label, overrides, pattern) => {
    const fixtureDir = await writeEvalStubFixture(overrides)
    await expect(assertEvalCliStubParity({
      fixtureName,
      fixtureDir,
      expected: sampleExpectedStubSurface,
    })).rejects.toThrow(pattern)
  })

  it.skipIf(process.platform === 'win32')('rejects symlinked stub files', async () => {
    const fixtureDir = await writeEvalStubFixture()
    const target = path.join(fixtureDir, 'real-aw')
    await fs.move(path.join(fixtureDir, 'aw'), target)
    await fs.symlink(target, path.join(fixtureDir, 'aw'))
    await expect(assertEvalCliStubParity({
      fixtureName: 'envelope-cli-bin',
      fixtureDir,
      expected: sampleExpectedStubSurface,
    })).rejects.toThrow(/envelope-cli-bin\/aw must be a regular non-symlink file/u)
  })
})

const resolveBin = 'import.meta.resolve("@lesliechan721/agent-skill-eval/bin")'

it.each([
  ['require', 'require'],
  ['import', 'dynamic-import'],
  ['require.resolve', 'require-resolve'],
])('scans %s after a dot inside template text', (callee, kind) => {
  const source = 'const x = `${prefix}.${' + callee + '("./ext.js")}`;'
  expect(scanJavaScriptImportSpecifiers(source)).toEqual([{ kind, specifier: './ext.js' }])
})

it('ignores parentheses in tagged template text', () => {
  expect(scanJavaScriptImportSpecifiers('const x = require`(${"./not-a-call.js"})`;')).toEqual([])
})

it.each([
  `import(${resolveBin})`,
  'const a = 1; export const x = `${a}.${import(' + resolveBin + ')}`;',
  `const bin = ${resolveBin}; require(bin)`,
  `import { createRequire as load } from "node:module"; load(import.meta.url)(${resolveBin})`,
])('rejects in-process loading in the Eval forwarder: %s', async (source) => {
  const root = await writeCliSrcFixture({ 'commands/eval-forward.ts': source })
  await expect(assertCliEvalImportBoundary(root)).rejects.toThrow(/eval-forward/)
})

it.each([
  'const a = 1; export const y = `${a}.${import("@lesliechan721/agent-skill-eval")}`;',
  'const x = `.${' + resolveBin + '}`;',
  "import('@lesliechan721/' + 'agent-skill-eval')",
  "const pkg = '@lesliechan721/agent-skill-eval'; import(pkg)",
  "const pkg: string = '@lesliechan721/agent-skill-eval'; import(pkg)",
  "let pkg = '@lesliechan721/agent-skill-eval'; import(pkg)",
  "var pkg: Extract<string | number, string> = '@lesliechan721/agent-skill-eval'; import(pkg)",
  "const pkg = '@lesliechan721/' + 'agent-skill-eval'; import(pkg)",
  'const pkg = `@lesliechan721/agent-skill-eval`; import(pkg)',
  'const base = "agent-"; const pkg = `@lesliechan721/${base}` + "skill-eval"; import(pkg)',
  "const pkg = 'agent-skill-eval'; import(`@lesliechan721/${pkg}`)",
  "require.resolve('../agent-' + 'skill-eval/dist/bin.js')",
  'import(`@${owner}/agent-skill-eval/${file}`)',
  'import.meta.resolve(`@lesliechan721/${"agent-skill-eval"}`)',
  'export { foo } from "@lesliechan721/agent-skill-\\x65val"',
])('checks Eval imports in expressions: %s', async (source) => {
  const root = await writeCliSrcFixture({ 'commands/eval-forward.ts': resolveBin, 'other.ts': source })
  await expect(assertCliEvalImportBoundary(root)).rejects.toThrow(/other.ts/)
})

it('ignores notes, comments and literal examples outside import expressions', async () => {
  const root = await writeCliSrcFixture({
    'commands/eval-forward.ts': resolveBin + '; // import(bin)',
    'other.ts': [
      "export const docs = './agent-skill-eval-notes.md'; /* require('@lesliechan721/agent-skill-eval') */",
      "const pkg: string = './safe.js'",
      "const note = 'agent-skill-eval'",
      "import(pkg)",
      'const other = `./other.js`',
      "consoleLog('agent-skill-eval')",
      "import(other)",
    ].join('\n'),
  })
  await expect(assertCliEvalImportBoundary(root)).resolves.toMatchObject({ verified: true })
})
