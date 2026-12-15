#!/usr/bin/env node
import fs from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { readDirectoryEntries } from '@lesliechan721/aw-plugin-core/fs-entries';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { loadSuites } from './suite/index.js';
import { parseAgent } from './plan/index.js';
import { ensure, EvalError, noLinks } from './common.js';
import { getDriver } from './drivers/index.js';
import { runPlan } from './runner/index.js';
import { redactor, sandbox } from './runner/environment.js';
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
    .filter(entry => entry.isDirectory() && !entry.name.startsWith('.'))
    .map(entry => entry.name);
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

async function assertSafeHtmlOutput(root: string, html: string): Promise<void> {
  const runRoot = await canonicalizeExistingAncestor(root);
  const target = await canonicalizeExistingAncestor(html);
  const relative =
    process.platform === 'darwin' || process.platform === 'win32'
      ? path.relative(runRoot.toLowerCase(), target.toLowerCase())
      : path.relative(runRoot, target);
  if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) {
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
      plan: value,
      out: value,
      suite: { ...value, multiple: true },
      judge: value,
      agent: value,
      html: value,
      grade: value,
      'compare-grade': value,
      'grade-id': value,
      'allow-partial': flag,
      'strict-isolation': flag,
      'allow-unrestricted-judge': flag,
      help: flag,
    },
  });
  if (v.help)
    return {
      commands: [
        'cases validate <suite...>',
        'drivers inspect [driver[/preset]:model]',
        'doctor',
        'run --plan FILE --out DIR [--strict-isolation]',
        'regrade DIR [--suite FILE...] [--grade-id ID] [--judge driver[/preset]:model]',
        'report DIR [--html FILE] [--grade ID] [--compare-grade ID]',
      ],
    };
  if (cmd === 'cases' && sub === 'validate') {
    return { cases: (await loadSuites([...(v.suite ?? []), ...args])).flatMap((s) => s.cases) };
  }
  if (cmd === 'doctor' || (cmd === 'drivers' && sub === 'inspect')) {
    const arg = v.agent ?? args[0];
    const list = arg
      ? [parseAgent(arg.includes(':') ? arg : arg + ':default')]
      : (['codex', 'pi', 'claude', 'acp'] as EvalDriverId[]).map((driver) => parseAgent(driver + ':default'));
    const temp = await sandbox(path.resolve('.aw-eval-doctor'));
    try {
      const drivers = [];
      for (const ref of list) {
        const driver = getDriver(ref.driver);
        const result = await driver.inspect({ cwd: temp.cwd, env: temp.env, acpPreset: ref.acpPreset });
        const isolation = await driver.inspectHostIsolation({
          env: process.env,
          targetSkills: [],
          acpPreset: ref.acpPreset,
        });
        drivers.push({ ...result, ...isolation });
      }
      return { drivers };
    } finally {
      await temp.dispose();
    }
  }
  const opts = {
    signal: controller.signal,
    gradeId: v['grade-id'],
    judge: v.judge ? parseAgent(v.judge) : undefined,
    allowUnrestrictedJudge: v['allow-unrestricted-judge'],
  };
  let grade: Grade;
  let root: string;
  if (cmd === 'run') {
    ensure(v.plan && v.out && !sub, '--plan and --out');
    root = v.out;
    grade = await runPlan(v.plan, root, { ...opts, strictIsolation: v['strict-isolation'] });
  } else if (cmd === 'regrade' || cmd === 'report') {
    ensure(sub, 'run directory');
    root = sub;
    if (cmd === 'regrade') {
      ensure(!args.length || v.suite, '--suite');
      grade = await regrade(root, { ...opts, suite: v.suite?.concat(args), allowPartial: v['allow-partial'] });
    } else grade = v.grade === undefined ? await defaultGrade(root) : await loadGrade(root, v.grade);
  } else throw new EvalError('invalidArguments', 'Use --help to list commands.', 2);
  if (v.html) {
    const html = path.resolve(v.html);
    await noLinks(html);
    await assertSafeHtmlOutput(root, html);
    const existing = await fs.lstat(html).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    ensure(!existing || existing.isFile(), 'HTML output file');
    const model = await buildHtmlReportModel(root, {
      grade: grade.gradeId,
      compareGrade: v['compare-grade'],
      html,
    });
    await publishHtml(html, renderHtmlReport(model));
  }
  return v.json ? grade : terminalTable(grade);
}
try {
  const output = await main();
  console.log(
    typeof output === 'string' ? output : JSON.stringify(output, null, process.argv.includes('--json') ? 0 : 2),
  );
} catch (error) {
  const e =
    error instanceof EvalError
      ? error
      : new EvalError(
          'evaluationFailed',
          String(error),
          error instanceof SyntaxError || error instanceof TypeError ? 2 : 1,
        );
  process.exitCode = e.exit;
  console.log(JSON.stringify({ code: e.code, message: redactor()(e.message) }));
} finally {
  if (controller.signal.aborted) process.exitCode = controller.signal.reason === 'SIGINT' ? 130 : 143;
  process.off('SIGINT', cancel);
  process.off('SIGTERM', cancel);
}
