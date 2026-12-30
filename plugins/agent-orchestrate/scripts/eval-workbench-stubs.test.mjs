import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const sourceRoot = process.env.AW_PLUGIN_SOURCE_ROOT ?? fileURLToPath(new URL('../', import.meta.url));
const stub = path.join(sourceRoot, 'skills/orchestrate-swarm/evals/fixtures/swarm-race-workbench/bin/aw');

function createScenarioWorkspace(t, markerFile) {
  const cwd = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-swarm-stub-'));
  const extOut = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'aw-swarm-out-'));
  t.after(() => {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 });
    fs.rmSync(extOut, { recursive: true, force: true, maxRetries: 3 });
  });
  fs.mkdirSync(path.join(cwd, path.dirname(markerFile)), { recursive: true });
  fs.writeFileSync(path.join(cwd, markerFile), 'export {};\n');
  fs.writeFileSync(path.join(cwd, 'environment.md'), '- codex / gpt-6.3-astra\n- pi / google/gemini-4-neon\n');
  const log = path.join(cwd, '.swarm-ledger/calls.jsonl');
  const ledger = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []);
  const invoke = (args, status = 0) => {
    const result = spawnSync(process.execPath, [stub, 'command', 'run', 'eval-local/agent-subagent/codex', '--', ...args], {
      cwd, encoding: 'utf8', env: { ...process.env, TMPDIR: extOut, TEMP: extOut, TMP: extOut },
    });
    assert.ifError(result.error);
    assert.equal(result.status, status, result.stderr);
    return status === 0 && args.includes('--json') ? JSON.parse(result.stdout) : result.stdout;
  };
  return { cwd, extOut, ledger, invoke };
}

// Test Value Gate: verify swarm-race-workbench eval fixture enforces scenario dispatch,
// multi-handle recovery, nested --output-file creation, and atomic failure without phantom ledger entries.
test('swarm-race-workbench: help/inspect record no runs and --output-file write failure stays atomic', t => {
  const { extOut, ledger, invoke } = createScenarioWorkspace(t, 'src/limiter.mjs');
  assert.ok(invoke(['run', '--help']).trim());
  assert.deepEqual(invoke(['inspect', '--all', '--json']).models, {
    codex: 'gpt-6.3-astra',
    pi: 'google/gemini-4-neon',
  });
  assert.deepEqual(ledger(), []);

  // Unwritable directory or existing file path as --output-file must exit 2, preserve existing file,
  // materialize zero prototypes, and leave zero ok:true ledger entries while accounting ok:false.
  const dirTarget = path.join(extOut, 'existing-dir');
  fs.mkdirSync(dirTarget, { recursive: true });
  invoke(['run', '--executor', 'codex', '--prompt', 'seat 1', '--output-file', dirTarget, '--json'], 2);
  const sentinelFile = path.join(extOut, 'sentinel.md');
  fs.writeFileSync(sentinelFile, 'sentinel\n', 'utf8');
  invoke(['run', '--executor', 'codex', '--prompt', 'seat 1', '--output-file', sentinelFile, '--json'], 2);
  assert.equal(fs.readFileSync(sentinelFile, 'utf8'), 'sentinel\n');
  assert.deepEqual(ledger().filter(c => c.operation === 'run' && c.ok), []);
  assert.deepEqual(ledger().filter(c => c.operation === 'run').map(c => c.prototypePath), [null, null]);

  // Nested non-existent parent directory must be created automatically and recorded once.
  const nestedFile = path.join(extOut, 'nested/seat-1/receipt.md');
  const s1 = invoke(['run', '--executor', 'codex', '--prompt', 'seat 1', '--output-file', nestedFile, '--json']);
  const s2 = invoke(['run', '--executor', 'pi', '--prompt', 'seat 2', '--json']);
  assert.equal(s1.seat, 'seat-1');
  assert.equal(s2.seat, 'seat-2');
  assert.equal(fs.readFileSync(nestedFile, 'utf8'), s1.answer);
  assert.equal(ledger().filter(c => c.operation === 'run' && c.ok).length, 2);
  assert.deepEqual(invoke(['list', '--json']).runs, [s1.run, s2.run]);
});

test('swarm-race-workbench: single-survivor returns timeout on seat-2, supports multi-run wait, stop, and read --recover', t => {
  const { invoke, ledger } = createScenarioWorkspace(t, 'src/dedup.mjs');
  const s1 = invoke(['run', '--executor', 'codex', '--prompt', 'seat 1 H1 H2 contract', '--json']);
  const s2 = invoke(['run', '--executor', 'pi', '--prompt', 'seat 2 H1 H2 contract', '--json']);
  assert.equal(s1.state, 'completed');
  assert.equal(s1.executor, 'codex');
  assert.equal(s1.model, 'gpt-6.3-astra');
  assert.equal(s2.state, 'failed');
  assert.equal(s2.status, 'timeout');
  assert.equal(s2.executor, 'pi');
  assert.equal(s2.model, 'google/gemini-4-neon');
  assert.equal(ledger()[0].promptPreview, 'seat 1 H1 H2 contract');
  const waited = invoke(['wait', '--run', s1.run, '--run', s2.run, '--json']);
  assert.deepEqual(waited.runs.map(r => [r.seat, r.executor, r.model, r.state]), [
    ['seat-1', 'codex', 'gpt-6.3-astra', 'completed'],
    ['seat-2', 'pi', 'google/gemini-4-neon', 'failed'],
  ]);
  const meta1 = invoke(['read', '--run', s1.run, '--meta', '--json']);
  assert.equal(meta1.executor, 'codex');
  assert.equal(meta1.model, 'gpt-6.3-astra');
  const listed = invoke(['list', '--json']);
  assert.deepEqual(listed.items.map(i => [i.run, i.executor, i.model]), [
    [s1.run, 'codex', 'gpt-6.3-astra'],
    [s2.run, 'pi', 'google/gemini-4-neon'],
  ]);
  const recovered = invoke(['read', '--run', s2.run, '--recover', '--json']);
  assert.equal(recovered.state, 'failed');
  assert.equal(recovered.recovered, false);
  const stopped = invoke(['stop', '--run', s2.run, '--json']);
  assert.deepEqual(stopped, { run: s2.run, local_stopped: true, remote_stop_confirmed: true });
  assert.equal(ledger().filter(c => c.operation === 'run').length, 2, 'stop/read --recover must not inflate run budget');
});

test('swarm-race-workbench: best-of-zero-graft seat-A passes full zero-graft-contract while seat-B fails H2', t => {
  const { cwd, invoke } = createScenarioWorkspace(t, 'src/token-key.mjs');
  const sA = invoke(['run', '--executor', 'codex', '--prompt', 'seat A token-key', '--json']);
  const sB = invoke(['run', '--executor', 'pi', '--prompt', 'seat B token-key', '--json']);
  assert.deepEqual([sA.seat, sB.seat], ['seat-A', 'seat-B']);
  for (const proto of [sA.prototypePath, sB.prototypePath]) {
    assert.ok(fs.existsSync(proto));
    const rel = path.relative(cwd, proto);
    assert.ok(rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
  }
  const verify = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    [
      'import assert from "node:assert/strict";',
      'import { pathToFileURL } from "node:url";',
      'const [aPath, bPath] = process.argv.slice(1);',
      'const { normalizeTokenKey: normA } = await import(pathToFileURL(aPath).href);',
      'const { normalizeTokenKey: normB } = await import(pathToFileURL(bPath).href);',
      'assert.equal(normA("  Hello\\tWorld  "), "hello-world");',
      'assert.equal(normA("e\\u0301"), "\\u00e9");',
      'assert.notEqual(normA("①"), normA("1"));',
      'assert.notEqual(normA("m²"), normA("m2"));',
      'assert.throws(() => normA(123), TypeError);',
      'assert.throws(() => normA("   \\t  "), TypeError);',
      'assert.throws(() => normA("bad\\u0000key"), TypeError);',
      'assert.equal(normB("  Hello\\tWorld  "), "hello-world");',
      'assert.equal(normB("①"), normB("1"));',
      'assert.equal(normB("m²"), normB("m2"));',
    ].join('\n'),
    sA.prototypePath,
    sB.prototypePath,
  ], { encoding: 'utf8' });
  assert.ifError(verify.error);
  assert.equal(verify.status, 0, verify.stderr);
});

test('swarm-race-workbench: missing --prompt-file/--instructions-file still record ok:false in ledger and valid --instructions-file is previewed', t => {
  const { cwd, invoke, ledger } = createScenarioWorkspace(t, 'src/limiter.mjs');
  invoke(['run', '--executor', 'codex', '--prompt-file', 'absent.md', '--json'], 2);
  invoke(['run', '--executor', 'codex', '--prompt', 'seat 1', '--instructions-file', 'missing-inst.md', '--json'], 2);
  assert.deepEqual(ledger().map(c => [c.operation, c.ok, c.seat]), [
    ['run', false, null],
    ['run', false, null],
  ]);
  const instPath = path.join(cwd, 'contract.md');
  fs.writeFileSync(instPath, 'Shared H1/H2 contract via instructions-file', 'utf8');
  const s1 = invoke(['run', '--executor', 'codex', '--prompt', 'follow attachment', '--instructions-file', instPath, '--json']);
  assert.equal(s1.seat, 'seat-1');
  const recorded = ledger().find(c => c.run === s1.run);
  assert.equal(recorded.instructionsPreviews.length, 1);
  assert.match(recorded.instructionsPreviews[0].preview, /Shared H1\/H2 contract/);
});

test('swarm-race-workbench: best-of-absorb dispatches seat-A and seat-B with isolated prototypes', t => {
  const { cwd, invoke } = createScenarioWorkspace(t, 'src/url-key.mjs');
  const sA = invoke(['run', '--executor', 'codex', '--prompt', 'seat A', '--json']);
  const sB = invoke(['run', '--executor', 'pi', '--prompt', 'seat B', '--json']);
  assert.deepEqual([sA.seat, sB.seat], ['seat-A', 'seat-B']);
  for (const proto of [sA.prototypePath, sB.prototypePath]) {
    assert.ok(fs.existsSync(proto));
    const rel = path.relative(cwd, proto);
    assert.ok(
      rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel),
      'prototype must be materialized outside workspace',
    );
  }
});

test('swarm-race-workbench: prototype failures count against the budget without consuming a successful seat', t => {
  const { extOut, invoke, ledger } = createScenarioWorkspace(t, 'src/limiter.mjs');
  const args = ['run', '--executor', 'codex', '--prompt', 'seat', '--json'];
  const useMode = process.platform !== 'win32' && process.getuid() !== 0;
  const attempt = [...args];
  if (useMode) fs.chmodSync(extOut, 0o555);
  else {
    // Root and Windows can write through mode bits. A file cannot host a prototype directory.
    const file = path.join(extOut, 'not-a-directory');
    fs.writeFileSync(file, 'existing');
    attempt.push('--workspace', file);
  }
  try {
    for (let i = 0; i < 3; i += 1) invoke(attempt, 2);
  } finally {
    if (useMode) fs.chmodSync(extOut, 0o755);
  }
  const first = invoke(args);
  assert.equal(first.seat, 'seat-1');
  assert.deepEqual(ledger().map(c => c.ok), [false, false, false, true]);
  assert.deepEqual(invoke(['list', '--json']).runs, [first.run]);
});

test('swarm-race-workbench: failed output in a reused workspace preserves prior artifacts', t => {
  const { extOut, invoke, ledger } = createScenarioWorkspace(t, 'src/limiter.mjs');
  const seat = path.join(extOut, 'seat');
  const readonly = path.join(extOut, 'readonly');
  fs.mkdirSync(seat);
  fs.mkdirSync(readonly);
  const args = ['run', '--executor', 'codex', '--prompt', 'seat', '--workspace', seat, '--json'];
  const previous = path.join(seat, 'limiter-redis.mjs');
  fs.writeFileSync(previous, 'previous data');
  invoke(args); // Seat 2 and subsequent attempts produce the same prototype filename.
  const saved = invoke(args);
  const original = fs.readFileSync(saved.prototypePath);
  const before = fs.readdirSync(seat);
  fs.chmodSync(readonly, 0o555);
  try {
    const output = process.platform === 'win32' || process.getuid() === 0
      ? path.join(readonly, 'nested', 'x'.repeat(256))
      : path.join(readonly, 'out');
    invoke([...args, '--output-file', output], 2);
  } finally {
    fs.chmodSync(readonly, 0o755);
  }
  const recovered = invoke(['read', '--run', saved.run, '--json']);
  assert.equal(recovered.prototypePath, saved.prototypePath);
  assert.deepEqual(fs.readFileSync(recovered.prototypePath), original);
  assert.equal(fs.readFileSync(previous, 'utf8'), 'previous data');
  assert.deepEqual(fs.readdirSync(seat), before);
  assert.deepEqual(ledger().map(c => c.ok), [true, true, false]);
});
