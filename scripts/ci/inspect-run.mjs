import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, stripVTControlCharacters } from 'node:util';

import { redactReleaseDiagnostic, repoRoot } from '../release/common.mjs';

const usage = `Usage: pnpm ci:inspect --run <id> [--attempt <n>] [--failed-logs] [--job <id>]
       pnpm ci:inspect --job <id>
  --repo <owner/name>  Override the current repository
  --out-dir <dir>      Save full redacted logs as job-<id>.log
  --tail <n>           Lines per failed job on stdout (default 80, explicit --job always full)
  --json               Emit one JSON object
  --help, -h           Show this help`;

function positiveInteger(value, label) {
  if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${label} requires a positive integer.`);
  }
  return Number(value);
}

export function parseInspectArgs(argv) {
  const { values } = parseArgs({
    args: argv[0] === '--' ? argv.slice(1) : argv,
    options: {
      run: { type: 'string' },
      attempt: { type: 'string' },
      job: { type: 'string' },
      'failed-logs': { type: 'boolean' },
      'out-dir': { type: 'string' },
      tail: { type: 'string', default: '80' },
      repo: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) return values;
  for (const key of ['run', 'attempt', 'job', 'tail']) {
    if (values[key] !== undefined) values[key] = positiveInteger(values[key], '--' + key);
  }
  if (!values.run && (values.attempt || values['failed-logs'])) {
    throw new Error('--attempt and --failed-logs require --run.');
  }
  if (!values.run && !values.job) throw new Error('Specify --run or --job.');
  if (values.repo !== undefined && (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(values.repo)
    || values.repo.split('/').some((part) => part === '.' || part === '..'))) {
    throw new Error('--repo requires owner/name.');
  }
  if (values['out-dir']?.trim() === '') throw new Error('--out-dir requires a directory.');
  return values;
}

function gh(args) {
  return execFileSync('gh', args, {
    cwd: repoRoot, encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function clean(raw) {
  return redactReleaseDiagnostic(stripVTControlCharacters(raw).replace(/\^\[\[[\d;]*m/gu, ''));
}

function diagnostic(error) {
  return clean(String(error.stderr ?? '').trim() || error.message || String(error));
}

function seconds(start, end) {
  const elapsed = Date.parse(end) - Date.parse(start);
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed / 1000 : null;
}

function failed(conclusion) {
  return Boolean(conclusion) && !['success', 'neutral', 'skipped', 'cancelled'].includes(conclusion);
}

function summarizeJob(job) {
  return {
    id: positiveInteger(job.id, 'Job ID'),
    name: clean(job.name),
    status: job.status,
    conclusion: job.conclusion,
    queueSeconds: seconds(job.created_at, job.started_at),
    durationSeconds: seconds(job.started_at, job.completed_at),
    failedSteps: (job.steps ?? []).filter((step) => failed(step.conclusion)).map((step) => clean(step.name)),
  };
}

function readRun(options, api) {
  const endpoint = 'runs/' + options.run;
  const run = JSON.parse(api(endpoint));
  const attempt = options.attempt ?? positiveInteger(run.run_attempt, 'run_attempt');
  const pages = JSON.parse(api(`${endpoint}/attempts/${attempt}/jobs?per_page=100`, '--paginate', '--slurp'));
  const jobs = pages.flatMap((page) => page.jobs.map(summarizeJob));
  if (options.job && !jobs.some((job) => job.id === options.job)) {
    throw new Error(`Job ${options.job} is not in run ${options.run} attempt ${attempt}.`);
  }
  return {
    run: { id: options.run, attempt, name: clean(run.name ?? ''), headSha: run.head_sha, url: run.html_url },
    jobs,
  };
}

function formatSummary({ run, jobs }) {
  const lines = [`Run ${run.id} · attempt ${run.attempt} · ${run.name} ${run.headSha ?? ''}`];
  for (const job of jobs) {
    const steps = job.failedSteps.length ? ' · failed steps: ' + job.failedSteps.join(', ') : '';
    lines.push(`Job ${job.id} ${job.name} · ${job.status}/${job.conclusion ?? '-'}`
      + ` · queue ${job.queueSeconds ?? '-'}s · duration ${job.durationSeconds ?? '-'}s${steps}`);
  }
  return lines.join('\n') + '\n';
}

function readLog(job, options, api, files) {
  const raw = api(`jobs/${job.id}/logs`, '--allow-escape-sequences');
  const text = clean(raw);
  const lines = text ? text.replace(/\r?\n$/u, '').split(/\r?\n/u) : [];
  if (options['out-dir']) {
    const file = path.join(options['out-dir'], `job-${job.id}.log`);
    files.mkdirSync(options['out-dir'], { recursive: true });
    files.writeFileSync(file, text, 'utf8');
    return { path: file, lines: lines.length };
  }
  if (job.id === options.job) return { text, lines: lines.length };
  return { text: lines.slice(-options.tail).join('\n'), lines: lines.length };
}

export function inspectRun(args, {
  invokeGh = gh, stdout = (text) => process.stdout.write(text), stderr = (text) => process.stderr.write(text), fs: files = fs,
} = {}) {
  let options;
  try {
    options = parseInspectArgs(args);
  } catch (error) {
    stderr(diagnostic(error) + '\n' + usage + '\n');
    return 2;
  }
  if (options.help) {
    stdout(usage + '\n');
    return 0;
  }
  const base = `repos/${options.repo ?? '{owner}/{repo}'}/actions/`;
  const api = (endpoint, ...flags) => invokeGh(['api', '--method', 'GET', base + endpoint, ...flags]);
  let report;
  try {
    report = options.run ? readRun(options, api) : { jobs: [{ id: options.job }] };
  } catch (error) {
    const message = diagnostic(error);
    stderr(message + '\n');
    if (options.json) stdout(JSON.stringify({ error: message }) + '\n');
    return 1;
  }

  let exitCode = 0;
  if (report.run && !options.json) stdout(formatSummary(report));
  for (const job of report.jobs) {
    const selected = job.id === options.job;
    if (!selected && !options['failed-logs']) continue;
    if (report.run && job.status !== 'completed') {
      job.warning = `Job ${job.id} (${job.status}): logs are unavailable until the job completes.`;
      stderr(job.warning + '\n');
      continue;
    }
    if (!selected && !failed(job.conclusion)) continue;
    try {
      job.log = readLog(job, options, api, files);
    } catch (error) {
      const detail = diagnostic(error);
      const hint = /\bHTTP 404\b/iu.test(detail) ? ' Logs may be unavailable until the job completes.' : '';
      job.error = `Job ${job.id}: ${detail}${hint}`;
      stderr(job.error + '\n');
      exitCode = 1;
      continue;
    }
    if (options.json) continue;
    if (job.log.path) {
      stdout(`Job ${job.id}: ${job.log.path} (${job.log.lines} lines)\n`);
    } else if (report.run) {
      stdout(`\n--- Job ${job.id} ${job.name} ---\n${job.log.text}\n`);
    } else {
      stdout(job.log.text);
    }
  }
  if (options.json) stdout(JSON.stringify(report) + '\n');
  return exitCode;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = inspectRun(process.argv.slice(2));
}
