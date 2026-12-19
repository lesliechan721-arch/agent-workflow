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
import { getDriver } from './drivers/index.js';
import { dryRunPlan, dryRunRegrade } from './runner/dry-run.js';
import { runPlan } from './runner/index.js';
import { environmentRedactor, scrub } from './runner/environment.js';
import { regrade, type Grade } from './grader/index.js';
import { buildHtmlReportModel, loadGrade, renderHtmlReport, terminalTable } from './report/html-report.js';
import type { EvalDriverId } from './types.js';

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

async function canonicalizeExistingAncestor(target: string): Promise<string> {
  const resolved = path.resolve(target);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = await fs.realpath(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.push(path.basename(current));
      current = parent;
    }
  }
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
]);

// Loading selects one preset, but HTML must never replace any of them.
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

async function assertSafeHtmlOutput(root: string, html: string, configPaths: ReadonlySet<string>): Promise<void> {
  await noLinks(html);
  const runRoot = await canonicalizeExistingAncestor(root);
  const target = await canonicalizeExistingAncestor(html);
  const fold = process.platform === 'darwin' || process.platform === 'win32';
  const base = fold ? runRoot.toLowerCase() : runRoot;
  const file = fold ? target.toLowerCase() : target;
  for (const configPath of configPaths) {
    let config: string;
    try {
      config = await canonicalizeExistingAncestor(configPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOTDIR' && code !== 'EACCES' && code !== 'ELOOP' && code !== 'EPERM') throw error;
      config = path.resolve(configPath);
    }
    ensure(file !== (fold ? config.toLowerCase() : config), 'HTML output overlaps Eval config');
  }
  if (isPathInside(base, file, { allowEqual: true })) {
    const relative = path.relative(base, file);
    const first = relative.split(path.sep)[0]?.toLowerCase() ?? '';
    ensure(first !== '' && !RESERVED_RUN_ENTRIES.has(first), 'HTML output file');
  }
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
      agent: value,
      models: flag,
      'acp-command': { ...value, multiple: true },
      html: value,
      grade: value,
      'compare-grade': value,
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
        'run --plan FILE [--suite FILE...] [--target NAME... | --tier TIER] [--judge SPEC] [--config FILE | --no-config] [--strict-isolation] [--grade-id ID] [--allow-partial] [--allow-unrestricted-judge] [--out DIR] [--html FILE] [--dry-run] [--json]',
        'regrade DIR [--strict-isolation] [--suite FILE...] [--grade-id ID] [--judge SPEC] [--config FILE | --no-config] [--allow-partial] [--allow-unrestricted-judge] [--html FILE] [--compare-grade ID] [--dry-run] [--json]',
        'report DIR [--html FILE] [--grade ID] [--compare-grade ID] [--json]',
      ],
    };
  ensure(!v['dry-run'] || cmd === 'run' || cmd === 'regrade', '--dry-run command');
  ensure(!v.target || cmd === 'run', '--target command');
  ensure(!v.tier || cmd === 'run' || (cmd === 'config' && sub === 'set-target'), '--tier command');
  ensure(
    !(v.platform !== undefined || v.label !== undefined || v.default || v['no-default']) || cmd === 'config',
    'config flags',
  );
  if (cmd === 'version' || v.version) {
    ensure(v.version ? cmd === undefined : sub === undefined, 'version arguments');
    const { name, version } = JSON.parse(await fs.readFile(new URL('../package.json', import.meta.url), 'utf8'));
    return v.json ? { name, version, capabilities: ['aw.eval-cli.v2'] } : version;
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
        : (['codex', 'pi', 'claude', 'acp'] as EvalDriverId[]).map((driver) =>
            parseAgent(driver + ':default'),
          );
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
  const html = v.html && !v['dry-run'] ? path.resolve(v.html) : undefined;
  // Fail before invoking models or workspace commands, then recheck the
  // filesystem immediately before publishing into the completed run.
  const configPaths = html ? protectedConfigPaths(v.config) : new Set<string>();
  const outputRoot = cmd === 'run' ? v.out : sub;
  if (html && outputRoot && cmd !== 'report') await assertSafeHtmlOutput(outputRoot, html, configPaths);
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
      const config =
        v.config !== undefined || (v.judge !== undefined && !v.judge.includes(':'))
          ? (await loadUserConfig(configOptions)).config
          : undefined;
      const judge = v.judge === undefined ? undefined : resolveJudgeSpecOrPreset(v.judge, config);
      const gradeOptions = { ...opts, judge, suite: v.suite?.concat(args), allowPartial: v['allow-partial'] };
      if (v['dry-run']) {
        const report = await dryRunRegrade(root, gradeOptions);
        return v.json ? report : report.humanSummary;
      }
      grade = await regrade(root, gradeOptions);
    } else grade = v.grade === undefined ? await defaultGrade(root) : await loadGrade(root, v.grade);
  } else throw new EvalError('invalidArguments', 'Use --help to list commands.', 2);
  if (html) {
    await assertSafeHtmlOutput(root, html, configPaths);
    const existing = await fs.lstat(html).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    ensure(!existing || existing.isFile(), 'HTML output file');
    const model = await buildHtmlReportModel(root, {
      grade: grade.gradeId,
      compareGrade: v['compare-grade'],
      html,
    });
    await publishHtml(html, renderHtmlReport(scrub(model, redact)));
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
