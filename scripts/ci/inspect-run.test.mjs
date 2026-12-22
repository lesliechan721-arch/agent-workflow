import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';

import { inspectRun } from './inspect-run.mjs';

const base = 'repos/{owner}/{repo}/actions/';
const run = { id: 42, name: 'CI', run_attempt: 2, head_sha: 'abc123' };
const failedJob = {
  id: 11, name: 'Linux', status: 'completed', conclusion: 'failure',
  created_at: '2026-01-01T00:00:00Z', started_at: '2026-01-01T00:00:06Z', completed_at: '2026-01-01T00:01:08Z',
  steps: [{ name: 'Build', conclusion: 'success' }, { name: 'Unit tests', conclusion: 'failure' }],
};
const queued = { id: 12, name: 'Windows', status: 'queued', conclusion: null };

function inspect(args, responses = {}) {
  const calls = [];
  const files = new Map();
  const dirs = new Map();
  let stdout = '';
  let stderr = '';
  const code = inspectRun(args, {
    invokeGh(argv) {
      calls.push(argv);
      const endpoint = argv.find((arg) => arg.startsWith('repos/'));
      const response = responses[endpoint];
      if (response === undefined) throw new Error('Unexpected request ' + endpoint);
      if (response instanceof Error) throw response;
      return typeof response === 'string' ? response : JSON.stringify(response);
    },
    stdout: (chunk) => { stdout += chunk; },
    stderr: (chunk) => { stderr += chunk; },
    fs: {
      mkdirSync: (dir, options) => dirs.set(dir, options),
      writeFileSync: (file, text) => files.set(file, text),
    },
  });
  return { code, stdout, stderr, calls, files, dirs };
}

test('accepts a single pnpm separator and rejects invalid arguments before invoking gh', () => {
  const help = inspect(['--', '-h']);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage: pnpm ci:inspect/u);
  assert.deepEqual(help.calls, []);
  for (const args of [
    [], ['--'], ['--', '--', '--run', '42'], ['--run'], ['--run', '0'], ['--run', '1e3'],
    ['--job', '-1'], ['--job', '1.5'], ['--job', '9007199254740992'], ['--run', '42', 'extra'],
    ['--run', '42', '--attempt', '0'], ['--job', '11', '--attempt', '1'], ['--failed-logs'],
    ['--job', '11', '--failed-logs'], ['--run', '42', '--tail', '0'], ['--job', '11', '--out-dir', ' '],
    ['--run', '42', '--repo', 'owner/name/extra'], ['--run', '42', '--repo', 'owner/name?x'],
  ]) {
    const result = inspect(args);
    assert.equal(result.code, 2, args.join(' '));
    assert.match(result.stderr, /Usage: pnpm ci:inspect/u);
    assert.equal(result.stdout, '');
    assert.deepEqual(result.calls, []);
  }
});

test('summarizes all pages of the current attempt as text or a single JSON object', () => {
  const responses = {
    [base + 'runs/42']: run,
    [base + 'runs/42/attempts/2/jobs?per_page=100']: [{ jobs: [failedJob] }, { jobs: [queued] }],
  };
  const result = inspect(['--', '--run', '42'], responses);
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Run 42.*attempt 2.*CI/u);
  assert.match(result.stdout, /Linux.*completed\/failure.*queue 6s.*duration 62s.*Unit tests/u);
  assert.match(result.stdout, /Windows.*queued/u);
  const json = inspect(['--run', '42', '--json'], responses);
  assert.equal(json.code, 0);
  assert.equal(json.stderr, '');
  const report = JSON.parse(json.stdout);
  assert.equal(report.run.attempt, 2);
  assert.equal(report.run.headSha, 'abc123');
  assert.deepEqual(report.jobs.map((job) => job.id), [11, 12]);
  assert.equal(report.jobs[0].queueSeconds, 6);
  assert.equal(report.jobs[0].durationSeconds, 62);
  assert.deepEqual(report.jobs[0].failedSteps, ['Unit tests']);
  assert.equal(report.jobs[1].durationSeconds, null);
  assert.ok(json.calls.some((args) => args.includes('--paginate') && args.includes('--slurp')));
});

test('validates job membership in the requested attempt and repository before reading logs', () => {
  const responses = {
    'repos/team/app/actions/runs/42': run,
    'repos/team/app/actions/runs/42/attempts/1/jobs?per_page=100': [{ jobs: [failedJob] }],
    'repos/team/app/actions/jobs/11/logs': 'first\nlast',
  };
  const args = ['--repo', 'team/app', '--run', '42', '--attempt', '1', '--job'];
  const missing = inspect([...args, '99'], responses);
  assert.equal(missing.code, 1);
  assert.match(missing.stderr, /99.*42.*attempt 1/u);
  assert.equal(missing.calls.length, 2);
  const found = inspect([...args, '11', '--tail', '1'], responses);
  assert.equal(found.code, 0, found.stderr);
  assert.match(found.stdout, /first\nlast/u);
});

const githubToken = 'ghp_' + 'a'.repeat(36);
const bearerValue = 'example-' + 'b'.repeat(32);
const rawLog = `\x1b[31mstart\x1b[0m ${githubToken}\r\n^[[1;33mBearer^[[0m ${bearerValue}\r\nend\r\n`;
const safeLog = 'start <redacted>\r\nBearer <redacted>\r\nend\r\n';

test('requests raw job logs and cleans ANSI, caret escapes and credentials before stdout or file output', () => {
  const responses = { [base + 'jobs/11/logs']: rawLog };
  const single = inspect(['--job', '11'], responses);
  assert.equal(single.code, 0, single.stderr);
  assert.equal(single.calls.length, 1);
  assert.ok(single.calls[0].includes('--allow-escape-sequences'));
  assert.equal(single.stdout, safeLog);
  assert.equal(single.files.size, 0);

  const dir = path.join('target dir', 'logs');
  const file = path.join(dir, 'job-11.log');
  const saved = inspect(['--job', '11', '--out-dir', dir], responses);
  assert.equal(saved.code, 0, saved.stderr);
  assert.equal(saved.dirs.get(dir).recursive, true);
  assert.equal(saved.files.get(file), safeLog);
  assert.ok(saved.stdout.includes(file));
  assert.match(saved.stdout, /3 lines/u);
  assert.doesNotMatch(saved.stdout, /start|Bearer/u);
});

test('reports pending jobs and HTTP 404, then continues with the remaining failed jobs and tails', () => {
  const jobs = [
    failedJob, queued, { ...queued, id: 13, status: 'in_progress' },
    ...['success', 'skipped', 'cancelled', 'neutral', 'timed_out', 'startup_failure'].map((conclusion, index) =>
      ({ id: index + 14, name: 'Task ' + index, status: 'completed', conclusion })),
  ];
  const result = inspect(['--run', '42', '--failed-logs', '--tail', '2'], {
    [base + 'runs/42']: run,
    [base + 'runs/42/attempts/2/jobs?per_page=100']: [{ jobs }],
    [base + 'jobs/11/logs']: Object.assign(new Error('gh failed'), { stderr: 'gh: Not Found (HTTP 404)' }),
    [base + 'jobs/18/logs']: 'omitted\r\nsecond\r\nthird\r\n',
    [base + 'jobs/19/logs']: 'also omitted\npenultimate\nlast',
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /11.*HTTP 404.*unavailable/u);
  assert.match(result.stderr, /12.*queued.*until the job completes/u);
  assert.match(result.stderr, /13.*in_progress.*until the job completes/u);
  assert.match(result.stdout, /--- Job 18 .*\nsecond\nthird/u);
  assert.match(result.stdout, /--- Job 19 .*\npenultimate\nlast/u);
  assert.doesNotMatch(result.stdout, /omitted/u);
  assert.equal(result.calls.length, 5);
});

test('defaults to 80 lines in JSON and saves the full failed log when an output directory is given', () => {
  const log = Array.from({ length: 81 }, (_, index) => String(index)).join('\n');
  const responses = {
    [base + 'runs/42']: run,
    [base + 'runs/42/attempts/2/jobs?per_page=100']: [{ jobs: [failedJob] }],
    [base + 'jobs/11/logs']: log,
  };
  const args = ['--run', '42', '--failed-logs', '--json'];
  const result = inspect(args, responses);
  assert.equal(result.code, 0, result.stderr);
  const tail = JSON.parse(result.stdout).jobs[0].log;
  assert.equal(tail.lines, 81);
  assert.equal(tail.text, log.slice(2));
  const saved = inspect([...args, '--out-dir', 'logs'], responses);
  assert.equal(saved.code, 0, saved.stderr);
  const file = path.join('logs', 'job-11.log');
  assert.deepEqual(JSON.parse(saved.stdout).jobs[0].log, { path: file, lines: 81 });
  assert.equal(saved.files.get(file), log);
});

test('preserves gh stderr diagnostics without leaking credentials into stderr or JSON', () => {
  const error = Object.assign(new Error('command failed'), {
    status: 1, stderr: `gh: permission denied (HTTP 403) ${githubToken}\nAuthorization: Bearer ${bearerValue}\n`,
  });
  const result = inspect(['--run', '42', '--json'], { [base + 'runs/42']: error });
  assert.equal(result.code, 1);
  assert.equal(result.stderr, 'gh: permission denied (HTTP 403) <redacted>\nAuthorization: Bearer <redacted>\n');
  assert.deepEqual(JSON.parse(result.stdout), { error: result.stderr.trim() });
});
