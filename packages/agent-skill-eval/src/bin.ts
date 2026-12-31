#!/usr/bin/env node
import './schemas.js';
import fs from 'node:fs/promises';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type ConfigEdit, editUserConfig, loadUserConfig, resolveConfigPath, resolveJudgeSpecOrPreset } from './config/index.js';
import { collectSuiteWarnings, loadSuites } from './suite/index.js';
import { parseAgent, parseTier, resolveAcpPreset } from './validate.js';
import { argumentPath, cliFailure, ensure, envValue, EvalError, isPathInside, sanitizePathError } from './common.js';
import type { EvalAgentRef } from './types.js';
import { builtinDrivers, getDriver } from './drivers/index.js';
import { compareRuns } from './compare/index.js';
import { dryRunCompare, dryRunPlan, dryRunRegrade } from './runner/dry-run.js';
import { readEvalStatus } from './runner/progress.js';
import { probeAgent } from './runner/probe.js';
import { snapshot } from './runner/resume.js';
import { loadPricingCache, resolvePricingCachePath, syncPricingCache } from './pricing/index.js';
import { canonicalizeExistingAncestor, cleanEvalRuns } from './runner/cache-paths.js';
import { reconcileRuns } from './reconcile/index.js';
import { runPlan } from './runner/index.js';
import { environmentRedactor, scrub } from './runner/environment.js';
import { regrade, type Grade } from './grader/index.js';
import { buildBreakdownReport, parseBreakdownDims, buildComparisonReport, compareGrades, loadGrade, readRunComparison, runComparisonDirectory, terminalTable } from './report/index.js';
import {
  formatHelpText,
  helpPointer,
  PARSE_ARGS_OPTIONS,
  resolveCommandSpec,
  resolveHelpPayload,
  suggestOption,
  validateCommandOptions,
  validateCommandPositionals,
} from './cli-spec.js';

const controller = new AbortController();
const cancel = (signal: NodeJS.Signals) => controller.abort(signal);
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);

function inspectRef(value: string): EvalAgentRef {
  if (value.includes(':')) return parseAgent(value);
  if (value === 'acp') return { driver: 'acp', acpPreset: resolveAcpPreset({}) };
  if (value === 'acp/custom') return { driver: 'acp', acpPreset: 'custom' };
  const ref = builtinDrivers.find(({ driver, acpPreset }) =>
    value === (acpPreset ? driver + '/' + acpPreset : driver));
  ensure(ref, 'driver[/preset][:model[@effort]]');
  return ref;
}

async function defaultGrade(root: string): Promise<Grade> {
  const dir = await argumentPath('grades', 'report directory', 'directory', root);
  const ids = (await readDirectoryEntries(dir).catch(error => sanitizePathError(error, 'report directory')))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name);

  let latest: Grade | undefined;
  for (const id of ids.sort((a, b) => Number(b === 'v1') - Number(a === 'v1') || a.localeCompare(b))) {
    const candidate = await loadGrade(root, id).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!candidate) continue;
    if (id === 'v1') return candidate;
    if (!latest || candidate.createdAt >= latest.createdAt) latest = candidate;
  }
  ensure(latest, 'missing grade');
  return latest;
}

async function isStandaloneComparison(root: string): Promise<boolean> {
  const checked = await argumentPath(root, 'report directory', 'directory');
  const stat = (file: string) => fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') sanitizePathError(error, 'report directory');
  });
  const [comparison, grades] = await Promise.all([
    stat(path.join(checked, 'comparison.json')),
    stat(path.join(checked, 'grades')),
  ]);
  return !!comparison && !grades;
}

// Loading selects one preset, but outputs must never occupy any config path.
// Resolve each environment source independently, including under --no-config.
function protectedConfigPaths(config?: string): Set<string> {
  const paths = new Set<string>();
  if (config !== undefined) paths.add(resolveConfigPath({ config }).configPath!);
  for (const key of ['AW_SKILL_EVAL_CONFIG', 'XDG_CONFIG_HOME', process.platform === 'win32' ? 'APPDATA' : 'HOME']) {
    const value = envValue(process.env, key);
    if (!value) continue;
    try {
      const { configPath } = resolveConfigPath({ env: { [key]: value } });
      if (configPath) paths.add(configPath);
    } catch (error) {
      // Commands that actually load this source validate it in loadUserConfig.
      if (!(error instanceof EvalError && error.code === 'invalidArguments')) throw error;
    }
  }
  return paths;
}

function pathKey(target: string): string {
  return process.platform === 'darwin' || process.platform === 'win32' ? target.toLowerCase() : target;
}

async function checkOutput(input: string, configPaths: ReadonlySet<string>) {
  const resolved = await argumentPath(input, '--out', 'directory');
  const key = pathKey(await canonicalizeExistingAncestor(resolved));
  for (const configPath of configPaths) {
    let config: string;
    try {
      config = await canonicalizeExistingAncestor(configPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'ELOOP' && code !== 'EPERM') throw error;
      config = path.resolve(configPath);
    }
    const reserved = pathKey(config);
    if (isPathInside(reserved, key) || isPathInside(key, reserved)) return false;
  }
  return true;
}

async function readVersionPayload(asJson: boolean) {
  const { name, version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
  return asJson
    ? { name, version, capabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8'] }
    : version;
}

async function readDraft(baseDir: string | undefined, signal: AbortSignal) {
  signal.throwIfAborted();
  const chunks: Buffer[] = [];
  let size = 0;
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
    };
    const onAbort = () => {
      cleanup();
      process.stdin.pause();
      reject(signal.reason);
    };
    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buf.length;
      if (size > 1024 * 1024) {
        cleanup();
        process.stdin.pause();
        reject(new EvalError('invalidArguments', 'Invalid stdin plan. Limit UTF-8 JSON to 1 MiB.', 2));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onError);
    process.stdin.resume();
  });
  try {
    const draft: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    return { draft, baseDir: baseDir ?? process.cwd() };
  } catch {
    throw new EvalError('invalidArguments', 'Provide a non-empty UTF-8 JSON plan on stdin.', 2);
  }
}

function retention(value: string = '14d') {
  const match = /^(\d+)([dhms])$/.exec(value);
  const factors: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 };
  ensure(match, '--older-than. Use a non-negative duration such as 14d, 24h, 30m or 0s.');
  return Number(match[1]) * factors[match[2]];
}

function inferCommandFromArgv(argv: readonly string[]) {
  const nonFlags: string[] = [];
  let skipNext = false;
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') break;
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (token.startsWith('-')) {
      if (!token.includes('=') && token.startsWith('--')) {
        const key = token.slice(2) as keyof typeof PARSE_ARGS_OPTIONS;
        if (Object.hasOwn(PARSE_ARGS_OPTIONS, key) && PARSE_ARGS_OPTIONS[key].type === 'string') {
          skipNext = true;
        }
      }
      continue;
    }
    nonFlags.push(token);
  }
  if (!nonFlags.length) return undefined;
  const first = nonFlags[0];
  const exact = resolveCommandSpec(first, nonFlags[1]);
  if (exact && exact !== 'overview') return exact;
  for (let i = 1; i < nonFlags.length; i++) {
    const candidate = resolveCommandSpec(first, nonFlags[i]);
    if (candidate && candidate !== 'overview') return candidate;
  }
  const group = resolveCommandSpec(first);
  return group && group !== 'overview' ? group : undefined;
}

async function main(onOutputDir: (dir: string) => void) {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: PARSE_ARGS_OPTIONS,
    });
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (error instanceof TypeError && typeof err.code === 'string' && err.code.startsWith('ERR_PARSE_ARGS_')) {
      const spec = inferCommandFromArgv(process.argv.slice(2));
      if (err.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
        const unknown = err.message.match(/Unknown option '(--?[A-Za-z0-9][A-Za-z0-9_-]{0,63})'/u)?.[1];
        const suggestion = suggestOption(unknown, spec);
        const hint = suggestion ? ` Did you mean ${suggestion}?` : '';
        throw new EvalError(
          'invalidArguments',
          `${unknown ? `Unknown option ${unknown}.` : err.message}${hint} ${helpPointer(spec)}`,
          2,
        );
      }
      throw new EvalError('invalidArguments', `${err.message} ${helpPointer(spec)}`, 2);
    }
    throw error;
  }
  const {
    values: v,
    positionals: [cmd, sub, ...args],
  } = parsed;
  if (v.help) {
    const payload = resolveHelpPayload(cmd, sub, args, Object.keys(v));
    return v.json ? payload : formatHelpText(payload);
  }
  if (v.version && cmd === undefined) {
    for (const key of Object.keys(v)) {
      if (key !== 'version' && key !== 'json') {
        throw new EvalError('invalidArguments', `Unsupported option --${key} with --version. Run "version --help" for details.`, 2);
      }
    }
    return readVersionPayload(!!v.json);
  }
  const spec = resolveCommandSpec(cmd, sub);
  if (!spec || spec === 'overview') {
    throw new EvalError('invalidArguments', 'Use --help to list commands.', 2);
  }
  if (spec.subcommands?.length) {
    throw new EvalError('invalidArguments', `Missing subcommand for ${spec.id}. ${helpPointer(spec)}`, 2);
  }
  validateCommandPositionals(cmd!, sub, args, spec);
  validateCommandOptions(spec, Object.keys(v));
  if (v.breakdown && v['no-reveal'])
    throw new EvalError('invalidArguments', '--breakdown cannot be used with --no-reveal.', 2);
  if (v.plan === '-' || v['plan-base-dir'] !== undefined)
    ensure(v.plan === '-' && (cmd === 'reconcile' || (cmd === 'run' && v['dry-run'] && !v.resume)),
      'stdin plan. Use reconcile --plan - or run --plan - --dry-run [--plan-base-dir DIR] without --resume.');
  const configOptions = { config: v.config, noConfig: v['no-config'] };
  const only = (...keys: string[]) => Object.keys(v).every(key => key === 'json' || keys.includes(key));
  if (cmd === 'compare' || cmd === 'pricing' || v.probe !== undefined)
    ensure(v.config === undefined || !v['no-config'], '--config with --no-config');
  if (cmd === 'runs') {
    ensure(sub === 'clean' && !args.length && only('older-than', 'root', 'dry-run'), 'runs clean options. See runs clean --help.');
    const result = await cleanEvalRuns({ root: v.root, olderThanMs: retention(v['older-than']), dryRun: v['dry-run'] });
    if (result.failedCount) process.exitCode = 1;
    return result;
  }
  if (cmd === 'status') {
    ensure(sub && !args.length, 'status DIR [--json]');
    const status = await readEvalStatus(sub);
    return v.json ? status : [
      status.mode + ' ' + status.state + '，共 ' + status.total + ' 项，完成 ' + status.completed +
        '，未通过 ' + status.failed + '，出错 ' + status.errored + '，剩余 ' + status.remaining,
      '已用 ' + status.elapsedMs + ' ms，预计剩余 ' + (status.estimatedRemainingMs === null ? '未知' : status.estimatedRemainingMs + ' ms'),
      ...Object.entries(status.errorHistogram).map(([key, n]) => key + ' × ' + n),
    ].join('\n');
  }
  if (cmd === 'pricing') {
    const sync = sub === 'sync';
    ensure(!args.length, 'pricing sync or pricing show options');
    const cachePath = await resolvePricingCachePath(configOptions);
    const config = sync ? undefined : (await loadUserConfig(configOptions)).config;
    const cache = sync ? await syncPricingCache({ ...configOptions, source: v.source }) : await loadPricingCache(cachePath);
    const result = {
      cachePath, exists: !!cache, source: cache?.source ?? null, fetchedAt: cache?.fetchedAt ?? null,
      modelCount: Object.keys(cache?.models ?? {}).length,
      ...(!sync && { overrideCount: Object.keys(config?.pricingOverrides ?? {}).length }),
    };
    return v.json ? result : Object.entries(result).map(([key, value]) => key + '  ' + (value ?? '—')).join('\n');
  }
  ensure(!v['retry-errors'] || v.resume, '--retry-errors requires --resume');
  if (v.resume !== undefined) {
    ensure(v.resume.trim() && ['run', 'regrade', 'compare'].includes(cmd), '--resume command');
    ensure(v.out === undefined && v['compare-id'] === undefined && !(cmd === 'regrade' && v['grade-id'] !== undefined),
      '--resume with a new destination');
  }
  if (cmd === 'compare') {
    ensure((sub || v.resume) && args.length <= 1, 'compare arguments. See compare --help.');
  }
  const concurrency = v.concurrency === undefined ? undefined : Number(v.concurrency);
  if (v.concurrency !== undefined) {
    ensure(/^[1-9][0-9]*$/.test(v.concurrency) && Number.isSafeInteger(concurrency), '--concurrency. Use a positive integer.');
  }
  if (cmd === 'version') {
    return readVersionPayload(!!v.json);
  }
  if (cmd === 'config') {
    if (sub === 'show') {
      ensure(!args.length, 'config show arguments');
      return loadUserConfig(configOptions);
    }
    ensure(!(v.default && v['no-default']), 'config edit options');
    const [name, key] = args;
    ensure(name && (sub === 'unset' || args.length === 1), 'config arguments');
    let edit: ConfigEdit;
    switch (sub) {
      case 'set-target':
        ensure(v.platform && v.agent, '--platform and --agent');
        edit = {
          kind: sub, name, platform: v.platform, agent: v.agent, tiers: v.tier,
          label: v.label, default: v['no-default'] ? false : v.default,
        };
        break;
      case 'set-profile':
        ensure(v.target?.length, '--target <targetRef[:judgeRef]>');
        edit = {
          kind: sub, name,
          targets: v.target.map(value => {
            const [ref, judge, extra] = value.split(':');
            ensure(ref && judge !== '' && extra === undefined, '--target <targetRef[:judgeRef]>');
            return judge === undefined ? { ref } : { ref, judge };
          }),
          ...(v.label !== undefined && { label: v.label }),
          ...(v['default-judge'] !== undefined && { defaultJudge: v['default-judge'] }),
          ...(v['user-simulator'] !== undefined && { userSimulator: v['user-simulator'] }),
        };
        break;
      case 'set-judge':
        ensure(v.agent, '--agent');
        edit = { kind: sub, name, agent: v.agent, label: v.label, default: v.default };
        break;
      case 'set-default-judge':
        edit = { kind: sub, spec: name };
        break;
      case 'unset':
        if (name === 'default-judge' && args.length === 1) edit = { kind: sub, group: name };
        else {
          ensure((name === 'target' || name === 'judge' || name === 'profile') && key && args.length === 2, 'config unset');
          edit = { kind: sub, group: name, name: key };
        }
        break;
      default:
        throw new EvalError('invalidArguments', 'Use --help to list config commands.', 2);
    }
    const result = await editUserConfig(edit, configOptions);
    return v.json ? result : ['已更新 ' + result.configPath, ...result.warnings].join('\n');
  }
  if (cmd === 'cases' && sub === 'validate') {
    const suites = await loadSuites([...(v.suite ?? []), ...args]);
    return { cases: suites.flatMap((s) => s.cases), warnings: collectSuiteWarnings(suites) };
  }
  if (cmd === 'doctor' || (cmd === 'drivers' && sub === 'inspect')) {
    if (cmd === 'doctor') ensure(sub === undefined, 'doctor arguments');
    else ensure(args.length <= 1 && !(args.length && v.agent !== undefined), 'driver selection');
    if (v.probe !== undefined) {
      ensure(only('probe', 'config', 'no-config', 'acp-command'), 'doctor --probe options');
      const result = await probeAgent(v.probe, {
        userConfig: (await loadUserConfig(configOptions)).config, acpCommand: v['acp-command'], signal: controller.signal,
      });
      if (!result.ok) process.exitCode = 1;
      return v.json ? result : result.driver + ' / ' + result.model + '，' +
        (result.ok ? '只读工具往返成功' : '探测失败，' + result.diagnostic) + '（' + result.durationMs + ' ms）';
    }
    const arg = cmd === 'doctor' ? v.agent : (v.agent ?? args[0]);
    const command = v['acp-command'];
    const list = arg === undefined ? builtinDrivers : [inspectRef(arg)];
    ensure(
      !command || (list.length === 1 && list[0].driver === 'acp' && command.every((s) => s.trim())),
      '--acp-command',
    );
    const config =
      cmd === 'doctor' || v.config !== undefined ? await loadUserConfig(configOptions) : undefined;
    const drivers = await Promise.all(
      list.map(async (ref) => {
        const driver = getDriver(ref.driver);
        const options = { env: process.env, acpCommand: command, acpPreset: ref.acpPreset };
        const result = await driver.inspect({
          ...options,
          cwd: process.cwd(),
          ...(ref.model !== undefined && { model: ref.model, effort: ref.effort }),
          models: v.models,
          signal: controller.signal,
        });
        const isolation = await driver.inspectHostIsolation({ ...options, targetSkills: [] });
        if (result.acpPreset === 'custom' && !command)
          isolation.notes?.push('Specify --acp-command for acp/custom.');
        return { ...result, ...isolation };
      }),
    );
    return cmd === 'doctor' ? { drivers, config } : { drivers };
  }
  const opts = {
    resume: v.resume, retryErrors: v['retry-errors'],
    signal: controller.signal,
    gradeId: v['grade-id'],
    strictIsolation: v['strict-isolation'],
    allowUnrestrictedJudge: v['allow-unrestricted-judge'],
  };
  const out = cmd === 'run' || cmd === 'compare' ? v.out : undefined;
  const safeOutput = out === undefined || await checkOutput(out, protectedConfigPaths(v.config))
    .catch(error => sanitizePathError(error, '--out'));
  const overlap = '--out overlaps Eval config. Choose another path.';
  ensure(safeOutput || v['dry-run'], overlap);
  const offlineConfig = (cmd === 'compare' || cmd === 'regrade') &&
    (v.config !== undefined || (v.judge !== undefined && !v.judge.includes(':')))
    ? await loadUserConfig(configOptions) : undefined;
  const offlineLoaded = offlineConfig && { source: offlineConfig.source, exists: offlineConfig.exists };
  const values = (args: string[]) => args.flatMap(arg => arg.split(',').map(item => item.trim()));
  if (cmd === 'compare') {
    const options = {
      ...configOptions,
      filter: {
        ...(v.case && { caseKeys: values(v.case) }),
        ...(v.tag && { tags: values(v.tag) }),
        ...(v.split && { splits: values(v.split) }),
      },
      resume: v.resume, retryErrors: v['retry-errors'],
      concurrency, signal: opts.signal, strictIsolation: opts.strictIsolation, allowUnrestrictedJudge: opts.allowUnrestrictedJudge,
      runDirB: args[0], cells: v.cells?.split(','), cellA: v['cell-a'], cellB: v['cell-b'],
      compareId: v['compare-id'], out: v.out, judge: v.judge === undefined ? undefined : resolveJudgeSpecOrPreset(v.judge, offlineConfig?.config), criteria: v.criteria,
      includeTrajectory: v['include-trajectory'], allowPartial: v['allow-partial'],
    };
    if (v['dry-run']) {
      const report = await dryRunCompare(sub, { ...options, configLoaded: offlineLoaded, userConfig: offlineConfig?.config });
      ensure(safeOutput || report.blockingReasons.includes('unsafeOutputDirectory'), overlap);
      return v.json ? report : report.humanSummary;
    }
    const result = await compareRuns(sub, { ...options, onOutputDir });
    const s = result.summary;
    return v.json ? result : [
      '双盲对比 ' + s.totalPairs + ' 对，' + s.decisivePairs + ' 对分出胜负，' + s.ties + ' 平局，' +
        s.positionBiasCount + ' 对位置偏差，' + s.errorPairs + ' 出错，' + s.skippedPairs + ' 跳过',
      ...s.warnings.map((w) => w.message), result.outputDir,
    ].join('\n');
  }
  if (cmd === 'report') {
    ensure(sub && !args.length, 'report directory');
    const standalone = await isStandaloneComparison(sub);
    if (standalone) ensure(v.grade === undefined && v['compare-grade'] === undefined && v.compare === undefined,
      'comparison report options');
    if (v.breakdown) {
      const dims = parseBreakdownDims(v.breakdown);
      const dir = standalone ? sub : await runComparisonDirectory(sub, v.compare, false);
      const report = await buildBreakdownReport(dir, dims, standalone ? undefined : sub);
      if (v.json) return report;
      const { sources: [a, b], breakdown } = report;
      const mapping = 'A: ' + a.label + '  |  B: ' + b.label;
      const fields = ['dimension', 'key', 'totalPairs', 'validPairs', 'winsA', 'winsB', 'ties', 'errorPairs',
        'netWinRate', 'signTestPValue'] as const;
      return [mapping, fields.join('\t'), ...breakdown.map(row => fields.map(key => row[key] ?? '—').join('\t'))].join('\n');
    }
    if (standalone || v['no-reveal']) {
      const model = standalone
        ? await buildComparisonReport(sub, !!v['no-reveal'])
        : await readRunComparison(sub, v.compare, true);
      const s = model.summary;
      return v.json ? model : (model.blindOnly ? '纯盲对比 ' : '双盲对比 ') + s.totalPairs + ' 对，' +
        s.decisivePairs + ' 对分出胜负，' + s.ties + ' 平局，' + s.positionBiasCount + ' 对位置偏差，' +
        s.errorPairs + ' 出错';
    }
  }
  let grade: Grade & { outputDir?: string };
  let compareGrade: Grade | undefined;
  if (cmd === 'run' || cmd === 'reconcile') {
    if (cmd === 'reconcile') ensure(v.plan && v.run?.length, 'reconcile requires --plan and --run');
    ensure(v.resume || v.plan, '--plan or --resume');
    const planFile = v.plan ?? (await snapshot<{ planFile: string }>(
      await argumentPath(v.resume!, '--resume', 'directory'), 'run.fingerprint.json',
    )).planFile;
    ensure(typeof planFile === 'string' && planFile, 'plan path');
    ensure(!v.tier || (v.tier.length === 1 && !v.target), '--tier selection');
    const tier = v.tier ? parseTier(v.tier[0]) : undefined;
    const { config, exists, source } = await loadUserConfig(configOptions);
    const runOptions = {
      ...opts, ...configOptions, noPricingFetch: v['no-pricing-fetch'],
      allowPartial: v['allow-partial'],
      userConfig: config,
      profile: v.profile,
      targetOverrides: v.target,
      tier,
      suiteOverride: v.suite,
      judgeOverride: v.judge,
      userSimulator: v['user-simulator'],
    };
    const input = planFile === '-' ? await readDraft(v['plan-base-dir'], controller.signal) : planFile;
    if (cmd === 'reconcile') {
      const report = await reconcileRuns(input, v.run!, { ...runOptions, gradeId: v.grade });
      if (v.json) return report;
      return [
        'Case\tCell\tStatus\tMatched/Required\tRegradable\tDrift\tJudges',
        ...report.rows.map(row => [
          row.caseKey, row.cellId, row.status, row.matchedAttempts + '/' + row.requiredTrials,
          row.regradableAttempts, row.drifted?.join(',') ?? '—', row.heterogeneousJudges ? 'see gradeSources (--json)' : '—',
        ].join('\t')),
      ].join('\n');
    }
    if (v['dry-run']) {
      const report = await dryRunPlan(input, { ...runOptions, configLoaded: { exists, source }, outputDir: v.resume ?? v.out });
      ensure(safeOutput || report.blockingReasons.includes('unsafeOutputDirectory'), overlap);
      return v.json ? report : report.humanSummary;
    }
    grade = await runPlan(planFile, v.out, { ...runOptions, onOutputDir });
  } else if (cmd === 'regrade' || cmd === 'report') {
    ensure(sub, 'run directory');
    const root = sub;
    if (v['compare-grade'] !== undefined && !v['dry-run']) compareGrade = await loadGrade(root, v['compare-grade']);
    if (cmd === 'regrade') {
      ensure(!args.length || v.suite, '--suite');
      const judge = v.judge === undefined ? undefined : resolveJudgeSpecOrPreset(v.judge, offlineConfig?.config);
      const gradeOptions = {
        ...opts, ...configOptions, concurrency, judge, suite: v.suite?.concat(args), allowPartial: v['allow-partial'],
        caseKeys: v.case && values(v.case),
        userConfig: v.config ? offlineConfig?.config : undefined,
      };
      if (v['dry-run']) {
        const report = await dryRunRegrade(root, { ...gradeOptions, configLoaded: offlineLoaded, userConfig: offlineConfig?.config });
        return v.json ? report : report.humanSummary;
      }
      grade = await regrade(root, gradeOptions);
    } else grade = v.grade === undefined ? await defaultGrade(root) : await loadGrade(root, v.grade);
  } else throw new EvalError('invalidArguments', 'Use --help to list commands.', 2);
  const report = compareGrade ? compareGrades(compareGrade, grade) : grade;
  if (v.compare !== undefined) {
    const { comparisons } = await readRunComparison(sub, v.compare, false);
    if (v.json) return { ...report, comparisons };
  }
  if (v.json) return report;
  return (compareGrade ? [report, compareGrade] : [report]).flatMap(item => [
    ...(compareGrade ? [item.gradeId] : []), terminalTable(item), ...(item.warnings ?? []).map(w => w.message),
    ...(grade.outputDir ? [grade.outputDir] : []),
  ]).join('\n');
}
const redact = environmentRedactor();
let outputDir: string | undefined;
try {
  const result = await main(dir => { outputDir = dir; });
  controller.signal.throwIfAborted();
  const output = typeof result === 'string' ? redact(result) : scrub(result, redact);
  console.log(
    typeof output === 'string'
      ? output
      : JSON.stringify(output, null, process.argv.includes('--json') ? 0 : 2),
  );
} catch (error) {
  const failure = cliFailure(error, controller.signal, redact);
  process.exitCode = failure.exitCode;
  console.log(JSON.stringify({ ...failure, outputDir: outputDir && redact(outputDir) }));
} finally {
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
