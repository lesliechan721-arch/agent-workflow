#!/usr/bin/env node
import path from 'node:path'
import process from 'node:process'
import { sha256 } from './common.js'
import { readEvalContractFileBytes } from './eval-file.js'
import {
  createEvalResultBinding,
  doctorEvalProviders,
  runEvalSpec,
  validateEvalAuditFile,
  validateEvalResultFile,
  validateEvalSpecFile,
  validateEvalProviderSuiteKind,
  validateSelectedCases,
  validateSelectedCasesFile,
  type CasesValidateOutput,
} from './index.js'

const casesValidateUsage = 'cases validate <cases.json> [--strict]'
const help = `Usage: aw-skill-eval <command>

Commands:
  spec validate <spec.json>
  ${casesValidateUsage}
  audit validate <audit.json> --spec <spec.json>
  run <spec.json> --audit <audit.json> [--allow-unmanaged-processes]
  result validate <result.json> --spec <spec.json> --audit <audit.json>
  inspect-result <result.json> --spec <spec.json> --audit <audit.json>
  doctor --json
`

function requirePath(value: string | undefined, usage: string): string {
  if (!value) throw new Error(usage)
  return path.resolve(value)
}

function optionPath(argv: string[], name: string, usage: string): string {
  const index = argv.indexOf(name)
  if (index < 0 || !argv[index + 1] || argv.indexOf(name, index + 1) >= 0) throw new Error(usage)
  return requirePath(argv[index + 1], usage)
}

async function validateCasesCommand(
  action: string | undefined,
  value: string | undefined,
  extra: string[],
): Promise<void> {
  const strict = extra[0] === '--strict'
  let bytes: Buffer
  try {
    if (action !== 'validate' || !value || value.startsWith('-') || extra.length !== Number(strict)) {
      throw new Error(`Usage: aw-skill-eval ${casesValidateUsage}`)
    }
    bytes = await readEvalContractFileBytes(path.resolve(value), 'selected cases')
  } catch (error) {
    process.exitCode = 2
    throw error
  }

  let output: CasesValidateOutput
  try {
    const { valid, errors, calculated } = await validateSelectedCases(
      JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)),
      { strict },
    )
    output = {
      valid,
      errors,
      strict,
      calculated: calculated && {
        version: calculated.version,
        suite: {
          kind: calculated.suite.kind,
          unitUnderTest: calculated.suite.unitUnderTest,
          hasPolicy: Object.keys(calculated.suite.policy ?? {}).length > 0,
        },
        caseCount: calculated.cases.length,
        caseIds: calculated.cases.map((entry) => entry.id),
        casesDigest: sha256(bytes),
      },
    }
  } catch (error) {
    if (!(error instanceof TypeError || error instanceof SyntaxError)) throw error
    const format = error instanceof TypeError ? 'UTF-8' : 'JSON'
    output = { valid: false, errors: [`Invalid ${format}: ${error.message}`], strict, calculated: null }
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`)
  if (!output.valid) process.exitCode = 1
}

async function boundSpec(specPath: string): Promise<{
  spec: NonNullable<Awaited<ReturnType<typeof validateEvalSpecFile>>['calculated']>
  cases: NonNullable<Awaited<ReturnType<typeof validateSelectedCasesFile>>['calculated']>
}> {
  const validation = await validateEvalSpecFile(specPath)
  if (!validation.valid || !validation.calculated) {
    throw new Error(`EvalSpec is invalid: ${validation.errors.join('; ')}`)
  }
  const cases = await validateSelectedCasesFile(validation.calculated.paths.cases)
  if (!cases.valid || !cases.calculated) {
    throw new Error(`Selected cases are invalid: ${cases.errors.join('; ')}`)
  }
  if (cases.calculated.suite.unitUnderTest !== validation.calculated.spec.source.skill) {
    throw new Error('Selected cases unitUnderTest does not match EvalSpec source.skill.')
  }
  const providerErrors = validateEvalProviderSuiteKind(
    validation.calculated.spec.provider,
    cases.calculated.suite.kind,
  )
  if (providerErrors.length > 0) throw new Error(providerErrors.join('; '))
  return { spec: validation.calculated, cases: cases.calculated }
}

async function boundResult(specPath: string, auditPath: string) {
  const binding = await boundSpec(specPath)
  const audit = await validateEvalAuditFile(auditPath, {
    spec: binding.spec.spec,
    selectedCaseIds: binding.cases.cases.map((entry) => entry.id),
  })
  if (!audit.valid || !audit.calculated) {
    throw new Error(`EvalAudit is invalid: ${audit.errors.join('; ')}`)
  }
  return createEvalResultBinding(
    binding.spec,
    audit.calculated.auditDigest,
    binding.cases,
  )
}

async function main(argv: string[]): Promise<void> {
  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(help)
    return
  }
  const [command, action, value, ...extra] = argv
  if (command === 'cases') {
    await validateCasesCommand(action, value, extra)
    return
  }
  if (command === 'doctor') {
    if (action !== '--json' || value !== undefined || extra.length !== 0) {
      throw new Error('Usage: aw-skill-eval doctor --json')
    }
    process.stdout.write(`${JSON.stringify(await doctorEvalProviders(), null, 2)}\n`)
    return
  }
  if (command === 'spec') {
    if (action !== 'validate' || !value || extra.length > 0) {
      throw new Error('Usage: aw-skill-eval spec validate <spec.json>')
    }
    const specPath = requirePath(value, 'Usage: aw-skill-eval spec validate <spec.json>')
    const validation = await validateEvalSpecFile(specPath)
    const cases = validation.valid && validation.calculated
      ? await validateSelectedCasesFile(validation.calculated.paths.cases)
      : null
    const errors = [...validation.errors, ...(cases?.errors ?? [])]
    const unitMatches = !validation.calculated || !cases?.calculated ||
      cases.calculated.suite.unitUnderTest === validation.calculated.spec.source.skill
    if (!unitMatches) errors.push('Selected cases unitUnderTest does not match EvalSpec source.skill.')
    if (validation.calculated && cases?.calculated) {
      errors.push(...validateEvalProviderSuiteKind(
        validation.calculated.spec.provider,
        cases.calculated.suite.kind,
      ))
    }
    const result = {
      valid: errors.length === 0,
      errors,
      calculated: errors.length === 0 ? validation.calculated : null,
    }
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.valid) process.exitCode = 1
    return
  }
  if (command === 'run') {
    const usage = 'Usage: aw-skill-eval run <spec.json> --audit <audit.json> [--allow-unmanaged-processes]'
    const runPath = requirePath(action, usage)
    const runOptions = value === undefined ? [...extra] : [value, ...extra]
    const allowUnmanagedCount = runOptions.filter((entry) =>
      entry === '--allow-unmanaged-processes').length
    const allowUnmanagedProcesses = allowUnmanagedCount === 1
    const auditPath = optionPath(runOptions, '--audit', usage)
    const expectedLength = 2 + (allowUnmanagedProcesses ? 1 : 0)
    if (
      allowUnmanagedCount > 1
      || runOptions.length !== expectedLength
      || runOptions.some((entry, index) =>
        entry !== '--audit'
        && entry !== '--allow-unmanaged-processes'
        && index !== runOptions.indexOf('--audit') + 1)
    ) throw new Error(usage)
    const controller = new AbortController()
    let receivedSignal: NodeJS.Signals | null = null
    const handleSignal = (signal: NodeJS.Signals): void => {
      if (receivedSignal) return
      receivedSignal = signal
      controller.abort()
    }
    const handleSigint = (): void => handleSignal('SIGINT')
    const handleSigterm = (): void => handleSignal('SIGTERM')
    process.on('SIGINT', handleSigint)
    process.on('SIGTERM', handleSigterm)
    try {
      const result = await runEvalSpec(runPath, {
        auditPath,
        allowUnmanagedProcesses,
        signal: controller.signal,
        onProcessManagementResolved: (evidence) => {
          if (evidence.mode !== 'unmanaged-confirmed') return
          process.stderr.write(
            '[WARNING] Unmanaged process execution was explicitly authorized. ' +
            'Only the direct provider child is targeted; descendant discovery and cleanup ' +
            'are not available, so descendants can remain running. macOS keychain and cmux ' +
            'checks still apply.\n',
          )
        },
      })
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    } finally {
      process.off('SIGINT', handleSigint)
      process.off('SIGTERM', handleSigterm)
      if (receivedSignal) process.exitCode = receivedSignal === 'SIGINT' ? 130 : 143
    }
    return
  }
  if (command === 'result') {
    if (action !== 'validate' || !value || extra.length !== 4) {
      throw new Error('Usage: aw-skill-eval result validate <result.json> --spec <spec.json> --audit <audit.json>')
    }
    const specPath = optionPath(extra, '--spec', 'result validate requires one --spec path')
    const auditPath = optionPath(extra, '--audit', 'result validate requires one --audit path')
    const binding = await boundResult(specPath, auditPath)
    const result = await validateEvalResultFile(
      requirePath(value, 'result validate requires a result path'),
      binding,
    )
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.valid) process.exitCode = 1
    return
  }
  if (command === 'inspect-result') {
    const options = value === undefined ? [] : [value, ...extra]
    if (!action || options.length !== 4) {
      throw new Error('Usage: aw-skill-eval inspect-result <result.json> --spec <spec.json> --audit <audit.json>')
    }
    const binding = await boundResult(
      optionPath(options, '--spec', 'inspect-result requires one --spec path'),
      optionPath(options, '--audit', 'inspect-result requires one --audit path'),
    )
    const validation = await validateEvalResultFile(
      requirePath(action, 'inspect-result requires a result path'),
      binding,
    )
    if (!validation.valid || !validation.calculated) {
      process.stdout.write(`${JSON.stringify(validation, null, 2)}\n`)
      process.exitCode = 1
      return
    }
    const groups = new Map<string, {
      caseId: string
      attempt: number
      variants: Record<string, unknown>
    }>()
    for (const run of validation.calculated.result.runs) {
      const key = `${run.caseId}\0${run.attempt}`
      const group = groups.get(key) ?? { caseId: run.caseId, attempt: run.attempt, variants: {} }
      group.variants[run.variant] = {
        status: run.status,
        durationMs: run.durationMs,
        outputDir: run.outputDir,
        usage: run.usage,
        grade: run.grade,
        error: run.error,
      }
      groups.set(key, group)
    }
    process.stdout.write(`${JSON.stringify({
      version: 1,
      summary: validation.calculated.result.summary,
      groups: [...groups.values()],
    }, null, 2)}\n`)
    return
  }
  if (command === 'audit' && action === 'validate' && value && extra.length === 2 && extra[0] === '--spec') {
    const binding = await boundSpec(requirePath(extra[1], 'audit validate requires a --spec path'))
    const result = await validateEvalAuditFile(requirePath(value, 'audit validate requires an audit path'), {
      spec: binding.spec.spec,
      selectedCaseIds: binding.cases.cases.map((entry) => entry.id),
    })
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.valid) process.exitCode = 1
    return
  }
  throw new Error(`Unknown command: ${command}. Use --help for usage.`)
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`[ERROR] ${(error as Error).message}\n`)
  if (!process.exitCode) process.exitCode = 1
})
