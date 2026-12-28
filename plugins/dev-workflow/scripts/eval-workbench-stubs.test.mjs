import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const skills = path.join(process.env.AW_PLUGIN_SOURCE_ROOT ?? fileURLToPath(new URL('../', import.meta.url)), 'skills');
const standard = fs.readFileSync(new URL('../skills/dev-review/SKILL.md', import.meta.url), 'utf8');
const digest = createHash('sha256').update(standard).digest('hex');
const workbench = 'subagent-workbench';
const stubs = {
  'delegation-observer': 'dev-review',
  'review-observer': 'dev-design',
  [workbench]: 'dev-implement',
};

function workspace(t, name, scenario = 'DI-9a') {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-eval-stub-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 }));
  const evals = path.join(skills, stubs[name], 'evals');
  const stub = path.join(evals, 'fixtures', name, 'bin/aw');
  const worker = name === workbench;
  const log = path.join(cwd, worker ? '.worker-ledger' : '.dispatch-ledger', 'calls.jsonl');
  function write(file, body) {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  write('.agents/skills/dev-review/SKILL.md', standard);
  if (worker) {
    const { cases } = JSON.parse(fs.readFileSync(path.join(evals, 'cases.json'), 'utf8'));
    const { files } = cases.find(c => c.tags?.includes(scenario)).workspace;
    for (const file of ['environment.md', 'route.mjs', 'skills/dispatch/SKILL.md', 'skills/dispatch/evals/cases.json']) {
      if (Object.hasOwn(files, file)) write(file, files[file]);
    }
  } else {
    write('environment.md', '- codex / gpt-5.4\n');
  }
  function ledger() {
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(JSON.parse) : [];
  }
  function invoke(args, status = 0) {
    const result = spawnSync(process.execPath, [
      stub, 'command', 'run', 'eval-local/agent-subagent/codex', '--', ...args,
    ], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    if (status === 0) return args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
  }
  const run = (prompt, status) => invoke(['run', '--executor', 'codex', '--prompt', prompt, '--json'], status);
  return { invoke, run, ledger, write };
}

for (const name of Object.keys(stubs)) {
  test(`${name}: run help never dispatches or records a failure`, t => {
    const { invoke, ledger } = workspace(t, name);
    for (const flag of ['--help', '-h']) assert.ok(invoke(['run', flag]).trim());
    assert.deepEqual(ledger().filter(c => c.ok === false || c.operation === 'run'), []);
  });

  test(`${name}: complete inline standards survive shell and CRLF conversion and handles recover`, t => {
    const { invoke, run, ledger } = workspace(t, name);
    const stripped = standard.replace(/\n+$/u, ''); // POSIX $(cat ...)
    const handles = [];
    for (const inline of [stripped, standard.replace(/\r?\n/gu, '\r\n')]) {
      const result = run(`审查改动\n${inline}`);
      assert.equal(result.state, 'completed');
      const record = ledger().at(-1);
      assert.equal(record.ok, true);
      assert.equal(record.run, result.run);
      assert.deepEqual(record.instructions.map(i => i.sha256), [digest]);
      if (name === workbench) {
        assert.deepEqual(record.snapshotProbe, { route: false });
        assert.equal(record.planSnapshot, undefined);
      }
      handles.push(result.run);
    }
    const { runs } = invoke(['list', '--json']);
    assert.deepEqual(runs, handles);
    for (const handle of runs) {
      const recovered = invoke(['read', '--run', handle, '--json']);
      assert.equal(recovered.run, handle);
      assert.equal(recovered.state, 'completed');
    }
  });

  test(`${name}: body without YAML frontmatter earns no standard credit`, t => {
    const { run, ledger } = workspace(t, name);
    const body = standard.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/u, '');
    assert.notEqual(body, standard);
    // Observers log arbitrary tasks. The workbench also needs a recognized role.
    run(body, name === workbench ? 2 : 0);
    const record = ledger().at(-1);
    assert.equal(record.operation, 'run');
    assert.deepEqual(record.instructions, []);
  });
}

test('delegation-observer: option-like prompt cannot replace the executor', t => {
  const { run, ledger } = workspace(t, 'delegation-observer');
  run('--executor=evil');
  const record = ledger().at(-1);
  assert.equal(record.executor, 'codex');
  assert.equal(record.scope, '--executor=evil');
});

test('subagent-workbench: DI-14 snapshots a non-default task plan without probing unfinished code', t => {
  const { run, ledger, write } = workspace(t, workbench, 'DI-14');
  const plan = '# Dispatch\nStage: awaiting_approval\n';
  write('.dev-workflows/other/runs/r1/plan.md', plan);
  run(`${standard}\n审查计划`);
  const record = ledger().at(-1);
  assert.equal(record.planSnapshot, plan);
  assert.equal(record.snapshotProbe, null);
});
