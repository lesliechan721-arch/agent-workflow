#!/usr/bin/env node
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { type ConfigEdit, editUserConfig, loadUserConfig, resolveConfigPath, resolveJudgeSpecOrPreset } from './config/index.js';
import { collectSuiteWarnings, loadSuites } from './suite/index.js';
import { parseAgent, parseTier } from './validate.js';
import { ensure, envValue, EvalError, isPathInside, noLinks } from './common.js';
import { builtinDrivers, getDriver } from './drivers/index.js';
import { canonicalizeExistingAncestor, checkedPath, compareRuns } from './compare/index.js';
import { dryRunCompare, dryRunPlan, dryRunRegrade } from './runner/dry-run.js';
import { runPlan } from './runner/index.js';
import { environmentRedactor, scrub } from './runner/environment.js';
import { regrade, type Grade } from './grader/index.js';
import { buildComparisonReport, buildHtmlReportModel, loadGrade, renderHtmlReport, terminalTable } from './report/html-report.js';

const controller = new AbortController();
const cancel = (signal: NodeJS.Signals) => controller.abort(signal);
process.on('SIGINT', cancel);
process.on('SIGTERM', cancel);

async function defaultGrade(root: string): Promise<Grade> {
  const dir = path.resolve(root, 'grades');
  await noLinks(dir);
  const ids = (await readDirectoryEntries(dir))
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .map((entry) => entry.name);
  if (ids.includes('v1')) return loadGrade(root, 'v1');
  let latest: Grade | undefined;
  for (const id of ids.sort()) {
    const candidate = await loadGrade(root, id);
    if (!latest || candidate.createdAt >= latest.createdAt) latest = candidate;
  }
  ensure(latest, 'missing grade');
  return latest;
}

const RESERVED_RUN_ENTRIES = new Set([
  'plan.snapshot.json',
  'suites.snapshot.json',
  'trials.json',
  'trials',
  'grades',
  'subjects',
  'expected-files',
  'case-workspaces',
  'case-path-fixtures',
  'comparisons',
  'comparison.json',
  'reveal-map.json',
  'summary.json',
]);

async function isStandaloneComparison(root: string): Promise<boolean> {
  const checked = await checkedPath(root);
  const stat = (file: string) => fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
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

async function checkedOutput(input: string, label: string, configPaths: ReadonlySet<string>) {
  const resolved = await checkedPath(input).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOTDIR') throw error;
    throw new EvalError('invalidArguments', label + ' has a non-directory parent. Choose another path.', 2);
  });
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
    ensure(!isPathInside(reserved, key) && !isPathInside(key, reserved),
      label + ' overlaps Eval config. Choose another path.');
  }
  return { resolved, key };
}

async function assertSafeHtmlOutput(
  roots: string[], html: string, configPaths: ReadonlySet<string>, comparisonDir?: string,
): Promise<string> {
  const { resolved, key: file } = await checkedOutput(html, 'HTML output', configPaths);
  for (const root of roots) {
    const base = pathKey(await canonicalizeExistingAncestor(root));
    ensure(!isPathInside(file, base), 'HTML output overlaps a run directory. Choose another path.');
    if (!isPathInside(base, file)) continue;
    const first = path.relative(base, file).split(path.sep)[0].toLowerCase();
    ensure(roots.length === 1 && !RESERVED_RUN_ENTRIES.has(first), 'HTML output overlaps frozen run data.');
  }
  if (comparisonDir) {
    const dir = pathKey(await canonicalizeExistingAncestor(comparisonDir));
    const first = path.relative(dir, file).split(path.sep)[0].toLowerCase();
    ensure(!isPathInside(file, dir) && !['comparison.json', 'reveal-map.json', 'summary.json'].includes(first),
      'HTML output overlaps comparison artifacts.');
  }
  const existing = await fs.lstat(resolved).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  ensure(!existing || existing.isFile(), 'HTML output file');
  return resolved;
}

async function publishHtml(html: string, text: string) {
  const parent = path.dirname(html);
  await fs.mkdir(parent, { recursive: true });
  const temp = path.join(parent, '.report-' + randomUUID());
  const file = await fs.open(temp, 'wx');
  try {
    try {
      await file.writeFile(text);
    } finally {
      await file.close();
    }
    await fs.rename(temp, html);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function main() {
  const flag = { type: 'boolean' } as const;
  const value = { type: 'string' } as const;
  const {
    values: v,
    positionals: [cmd, sub, ...args],
  } = parseArgs({
    allowPositionals: true,
    options: {
      json: flag,
      'dry-run': flag,
      config: value,
      'no-config': flag,
      plan: value,
      tier: { ...value, multiple: true },
      platform: value,
      label: value,
      default: flag,
      'no-default': flag,
      out: value,
      target: { ...value, multiple: true },
      suite: { ...value, multiple: true },
      judge: value,
      'user-simulator': value,
      agent: value,
      models: flag,
      'acp-command': { ...value, multiple: true },
      html: value,
      grade: value,
      'compare-grade': value,
      compare: value,
      'compare-id': value,
      cells: value,
      'cell-a': value,
      'cell-b': value,
      criteria: value,
      'include-trajectory': flag,
      'no-reveal': flag,
      'grade-id': value,
      'allow-partial': flag,
      'strict-isolation': flag,
      'allow-unrestricted-judge': flag,
      help: { ...flag, short: 'h' },
      version: flag,
    },
  });
  if (v.help)
    return {
      commands: [
        'version [--json]',
        'cases validate <suite...> [--suite FILE...] [--json]',
        'drivers inspect [driver[/preset][:model[@effort]]] [--agent SPEC] [--acp-command ARG...] [--models] [--config FILE | --no-config] [--json]',
        'doctor [--agent SPEC] [--acp-command ARG...] [--models] [--config FILE | --no-config] [--json]',
        'config show [--config FILE | --no-config] [--json]',
        'config set-target NAME --platform PLATFORM --agent SPEC [--tier TIER...] [--label TEXT] [--default | --no-default] [--config FILE] [--json]',
        'config set-judge NAME --agent SPEC [--label TEXT] [--default] [--config FILE] [--json]',
        'config set-default-judge NAME-OR-SPEC [--config FILE] [--json]',
        'config unset (target NAME | judge NAME | default-judge) [--config FILE] [--json]',
        'run --plan FILE [--suite FILE...] [--target NAME... | --tier TIER] [--judge SPEC] [--user-simulator <spec-or-preset>] [--config FILE | --no-config] [--strict-isolation] [--grade-id ID] [--allow-partial] [--allow-unrestricted-judge] [--out DIR] [--html FILE] [--dry-run] [--json]',
        'regrade DIR [--strict-isolation] [--suite FILE...] [--grade-id ID] [--judge SPEC] [--config FILE | --no-config] [--allow-partial] [--allow-unrestricted-judge] [--html FILE] [--compare-grade ID] [--dry-run] [--json]',
        'compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] | compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] (--out <new-dir> | --dry-run) [--judge <spec-or-preset>] [--config FILE | --no-config] [--criteria <text-or-file>] [--include-trajectory] [--allow-partial] [--strict-isolation] [--allow-unrestricted-judge] [--html FILE] [--no-reveal] [--dry-run] [--json]',
        'report DIR [--html FILE] [--grade ID] [--compare-grade ID] [--compare ID] [--no-reveal] [--json]',
      ],
    };
  const compareFlags = ['cells', 'cell-a', 'cell-b', 'compare-id', 'criteria', 'include-trajectory'];
  if (cmd === 'compare') {
    const allowed = new Set([...compareFlags, 'out', 'judge', 'allow-partial', 'strict-isolation',
      'allow-unrestricted-judge', 'config', 'no-config', 'dry-run', 'json', 'html', 'no-reveal']);
    ensure(sub && args.length <= 1 && Object.keys(v).every((key) => allowed.has(key)), 'compare arguments. See compare --help.');
    ensure(v.config === undefined || !v['no-config'], '--config with --no-config');
  } else ensure(!Object.keys(v).some((key) => compareFlags.includes(key)), 'compare-only options');
  ensure(v.compare === undefined || cmd === 'report', '--compare command');
  ensure(!v['no-reveal'] || cmd === 'report' || cmd === 'compare', '--no-reveal command');
  ensure(!v['dry-run'] || cmd === 'run' || cmd === 'regrade' || cmd === 'compare', '--dry-run command');
  ensure(!v.target || cmd === 'run', '--target command');
  ensure(v['user-simulator'] === undefined || cmd === 'run', '--user-simulator command');
  ensure(!v.tier || cmd === 'run' || (cmd === 'config' && sub === 'set-target'), '--tier command');
  ensure(
    !(v.platform !== undefined || v.label !== undefined || v.default || v['no-default']) || cmd === 'config',
    'config flags',
  );
  if (cmd === 'version' || v.version) {
    ensure(v.version ? cmd === undefined : sub === undefined, 'version arguments');
    const { name, version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    return v.json ? { name, version, capabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3'] } : version;
  }
  const configOptions = { config: v.config, noConfig: v['no-config'] };
  if (cmd === 'config') {
    const allowed = ['config', 'no-config', 'json'];
    if (sub === 'set-judge' || sub === 'set-target') allowed.push('agent', 'label', 'default');
    if (sub === 'set-target') allowed.push('platform', 'tier', 'no-default');
    ensure(Object.keys(v).every((key) => allowed.includes(key)), 'config options');
    if (sub === 'show') {
      ensure(!args.length, 'config show arguments');
      return loadUserConfig(configOptions);
    }
    ensure(!v['no-config'] && !(v.default && v['no-default']), 'config edit options');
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
          ensure((name === 'target' || name === 'judge') && key && args.length === 2, 'config unset');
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
    const arg = cmd === 'doctor' ? v.agent : (v.agent ?? args[0]);
    const command = v['acp-command'];
    const list =
      arg !== undefined
        ? [parseAgent(arg.includes(':') ? arg : arg + ':default')]
        : builtinDrivers;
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
    signal: controller.signal,
    gradeId: v['grade-id'],
    strictIsolation: v['strict-isolation'],
    allowUnrestrictedJudge: v['allow-unrestricted-judge'],
  };
  const out = cmd === 'run' || cmd === 'compare' ? v.out : undefined;
  const configPaths = v.html !== undefined || out !== undefined ? protectedConfigPaths(v.config) : new Set<string>();
  if (out !== undefined) await checkedOutput(out, '--out', configPaths);
  const roots = cmd === 'compare' ? [sub, ...args] : [cmd === 'run' ? v.out : sub];
  const sources = roots.filter((root): root is string => !!root);
  const comparisonDir = cmd === 'compare' && args.length ? v.out : undefined;
  const html = v.html === undefined ? undefined : await assertSafeHtmlOutput(sources, v.html, configPaths, comparisonDir);
  async function writeHtml(model: Parameters<typeof renderHtmlReport>[0]) {
    if (!html) return;
    const text = renderHtmlReport(scrub(model, redact));
    await assertSafeHtmlOutput(sources, html, configPaths, comparisonDir);
    await publishHtml(html, text);
  }
  async function offlineJudge() {
    const config = v.config !== undefined || (v.judge !== undefined && !v.judge.includes(':'))
      ? (await loadUserConfig(configOptions)).config : undefined;
    return v.judge === undefined ? undefined : resolveJudgeSpecOrPreset(v.judge, config);
  }
  if (cmd === 'compare') {
    const options = {
      signal: opts.signal, strictIsolation: opts.strictIsolation, allowUnrestrictedJudge: opts.allowUnrestrictedJudge,
      runDirB: args[0], cells: v.cells?.split(','), cellA: v['cell-a'], cellB: v['cell-b'],
      compareId: v['compare-id'], out: v.out, judge: await offlineJudge(), criteria: v.criteria,
      includeTrajectory: v['include-trajectory'], allowPartial: v['allow-partial'],
    };
    if (v['dry-run']) {
      const report = await dryRunCompare(sub, options);
      return v.json ? report : report.humanSummary;
    }
    const result = await compareRuns(sub, options);
    if (html) {
      const model = args.length || v['no-reveal']
        ? await buildComparisonReport(result.outputDir, v['no-reveal'])
        : await buildHtmlReportModel(sub, {
          compare: v['compare-id'] ?? 'c1', grade: (await defaultGrade(sub)).gradeId, html,
        });
      await writeHtml(model);
    }
    const s = result.summary;
    return v.json ? result : [
      '双盲对比 ' + s.totalPairs + ' 对，' + s.decisivePairs + ' 对分出胜负，' + s.ties + ' 平局，' +
        s.positionBiasCount + ' 对位置偏差，' + s.errorPairs + ' 出错，' + s.skippedPairs + ' 跳过',
      ...s.warnings.map((w) => w.message), result.outputDir,
    ].join('\n');
  }
  if (cmd === 'report' && sub && !args.length && await isStandaloneComparison(sub)) {
    ensure(v.grade === undefined && v['compare-grade'] === undefined && v.compare === undefined,
      'comparison report options');
    const model = await buildComparisonReport(sub, !!v['no-reveal']);
    await writeHtml(model);
    const s = model.summary;
    return v.json ? model : (v['no-reveal'] ? '纯盲对比 ' : '双盲对比 ') + s.totalPairs + ' 对，' +
      s.decisivePairs + ' 对分出胜负，' + s.ties + ' 平局，' + s.positionBiasCount + ' 对位置偏差，' +
      s.errorPairs + ' 出错' + (html ? '，报告已写入 ' + html : '');
  }
  if (cmd === 'report' && v['no-reveal']) {
    ensure(sub && !args.length, 'report directory');
    const model = await buildHtmlReportModel(sub, { compare: v.compare, noReveal: true });
    await writeHtml(model);
    const s = model.summary;
    return v.json ? model : '纯盲对比 ' + s.totalPairs + ' 对，' + s.decisivePairs + ' 对分出胜负，' + s.ties +
      ' 平局，' + s.positionBiasCount + ' 对位置偏差，' + s.errorPairs + ' 出错' + (html ? '，报告已写入 ' + html : '');
  }
  let grade: Grade;
  let root: string;
  if (cmd === 'run') {
    ensure(v.plan && !sub && (v.out || v['dry-run']), '--plan and --out');
    ensure(!v.tier || (v.tier.length === 1 && !v.target), '--tier selection');
    const tier = v.tier ? parseTier(v.tier[0]) : undefined;
    const { config } = await loadUserConfig(configOptions);
    const runOptions = {
      ...opts,
      allowPartial: v['allow-partial'],
      userConfig: config,
      targetOverrides: v.target,
      tier,
      suiteOverride: v.suite,
      judgeOverride: v.judge,
      userSimulator: v['user-simulator'],
    };
    if (v['dry-run']) {
      const report = await dryRunPlan(v.plan, { ...runOptions, outputDir: v.out });
      return v.json ? report : report.humanSummary;
    }
    root = v.out!;
    grade = await runPlan(v.plan, root, runOptions);
  } else if (cmd === 'regrade' || cmd === 'report') {
    ensure(sub, 'run directory');
    root = sub;
    if (cmd === 'regrade') {
      ensure(!args.length || v.suite, '--suite');
      const judge = await offlineJudge();
      const gradeOptions = { ...opts, judge, suite: v.suite?.concat(args), allowPartial: v['allow-partial'] };
      if (v['dry-run']) {
        const report = await dryRunRegrade(root, gradeOptions);
        return v.json ? report : report.humanSummary;
      }
      grade = await regrade(root, gradeOptions);
    } else grade = v.grade === undefined ? await defaultGrade(root) : await loadGrade(root, v.grade);
  } else throw new EvalError('invalidArguments', 'Use --help to list commands.', 2);
  if (html || v.compare !== undefined) {
    const model = await buildHtmlReportModel(root, {
      grade: grade.gradeId, compareGrade: v['compare-grade'], compare: v.compare, html,
    });
    await writeHtml(model);
    if (v.compare !== undefined && v.json) return { ...grade, comparisons: model.comparisons };
  }
  return v.json ? grade : terminalTable(grade);
}
const redact = environmentRedactor();
try {
  const result = await main();
  const output = typeof result === 'string' ? redact(result) : scrub(result, redact);
  console.log(
    typeof output === 'string'
      ? output
      : JSON.stringify(output, null, process.argv.includes('--json') ? 0 : 2),
  );
} catch (error) {
  const parseArgError =
    error instanceof TypeError &&
    typeof (error as NodeJS.ErrnoException).code === 'string' &&
    (error as NodeJS.ErrnoException).code!.startsWith('ERR_PARSE_ARGS_');
  const e =
    error instanceof EvalError
      ? error
      : parseArgError
        ? new EvalError('invalidArguments', error.message, 2)
        : new EvalError(
            'evaluationFailed',
            String(error),
            error instanceof SyntaxError || error instanceof TypeError ? 2 : 1,
          );
  process.exitCode = e.exit;
  console.log(JSON.stringify({ code: e.code, message: redact(e.message) }));
} finally {
  if (controller.signal.aborted) process.exitCode = controller.signal.reason === 'SIGINT' ? 130 : 143;
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
