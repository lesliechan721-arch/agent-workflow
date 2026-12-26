import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { fixture, eventually, testTimeoutMs, blocks, field, successful } from './fixtures/subagent-integration.mjs';

// Test Value Gate: referenced environment values stay redacted after the
// whole draft or answer is assembled, in both JSON and text output.
test('cumulative drafts and final answers redact a split credential', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  f.snapshot.values.subagentCommands[0].envFrom = { SERVICE_DATA: 'SOURCE' };
  await f.save();
  const secret = 'fixture-secret\n"quoted"\\path';
  const draft = `Draft ${secret}`;
  const started = await f.run({ drafts: [draft.slice(0, 12), draft], secretOutput: true, state: 'failed' }, { env: { SOURCE: secret } });
  await f.initialized(started);
  const evidence = await f.evidence(started.run);
  const draftPath = path.join(evidence.directory, 'draft.md');
  await eventually(async () => (await fs.readFile(draftPath, 'utf8')) === 'Draft [redacted]', 'redacted cumulative draft');
  await started.finish();
  await f.stopped(started.run);
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read');
  assert.deepEqual(blocks(result.stdout, 'FINAL'), ['{"serviceData":"[redacted]"}']);
  const json = JSON.parse((await f.command(['read', '--run', started.run, '--json'])).stdout);
  assert.equal(json.text, '{"serviceData":"[redacted]"}');
  assert.equal(await fs.readFile(json.path, 'utf8'), json.text);
  assert.equal((await started.observed()).environment.SERVICE_DATA, secret);
});

// Test Value Gate: redaction expansion and large known diagnostics cannot
// hide terminal evidence or alter the file-first answer.
test('expanded diagnostics remain readable alongside a saved answer', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const warning = { code: 'profileReadyIgnored', field: `features.base${'f'.repeat(499)}`, message: `base${'m'.repeat(2044)}` };
  const late = { code: 'profileResultIgnored', field: 'features.kept', message: 'Keep this safe diagnostic.' };
  f.snapshot.values.subagentCommands[0].envFrom = { SERVICE_DATA: 'REFERENCED_VALUE' };
  await f.save();
  const run = await f.run({ diagnostics: [warning], resultDiagnostics: [late] }, { env: { REFERENCED_VALUE: 'base' } });
  await f.initialized(run);
  const ready = JSON.parse((await f.command(['read', '--run', run.run, '--meta', '--json'])).stdout);
  assert.ok(ready.diagnostics.some(({ code }) => code === warning.code));
  await run.finish();
  await f.stopped(run.run);
  const exported = await f.exportResult(run.run);
  assert.equal(field(exported.stdout, 'state'), 'completed');
  assert.equal(exported.report, 'Complete final answer.');
  const terminal = JSON.parse((await f.command(['read', '--run', run.run, '--diagnostics', '--json'])).stdout);
  assert.ok(terminal.diagnostics.some(({ message }) => message === late.message));
  assert.ok(terminal.diagnostics.some(({ code }) => code === warning.code));
  assert.equal(JSON.stringify(terminal.diagnostics).includes('base'), false);
});

// Test Value Gate: a long but legal initialization failure remains inspectable
// even though the execution never publishes an answer to export.
test('large initialization diagnostics preserve all actionable failure evidence', { timeout: testTimeoutMs }, async (t) => {
  const diagnostics = Array.from({ length: 64 }, (_, index) => ({ code: 'profileFieldIgnored', field: `features.item_${index}_${'f'.repeat(400)}`, message: 'x'.repeat(1000) }));
  const f = await fixture(t);
  const run = await f.run({ initializationFailure: true, diagnostics });
  await f.stopped(run.run);
  const read = await f.command(['read', '--run', run.run, '--meta', '--diagnostics', '--json']);
  assert.equal(read.code, 0);
  const data = JSON.parse(read.stdout);
  assert.equal(data.state, 'failed');
  assert.equal(data.code, 'fixtureInitializationFailed');
  assert.equal(data.generation_started, false);
  assert.equal(data.answer, 'missing');
  assert.equal(data.text, undefined);
  const detailed = data.diagnostics.filter(({ message }) => message.length === 1000);
  assert.deepEqual(detailed, diagnostics);
  const outputFile = path.join(f.workspace, 'missing.md');
  const failed = await f.command(['read', '--run', run.run, '--output-file', outputFile, '--json']);
  assert.equal(failed.code, 1);
  assert.equal(JSON.parse(failed.stdout).error.code, 'answerMissing');
  await assert.rejects(fs.stat(outputFile), { code: 'ENOENT' });
});

test('adapter exit and stderr overflow preserve a separately published answer', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const text = 'Keep this complete body.\n';
  for (const [scenario, code] of [
    [{ adapterExitCode: 4 }, 'adapterExitNonzero'],
    [{ stderrAfterAnswer: true }, 'diagnosticLimitExceeded'],
  ]) {
    const run = await f.run({ ...scenario, finalText: text, finishImmediately: true }, { extra: ['--wait-ms', '600000', '--json'] });
    assert.equal(run.code, 1, run.stdout + run.stderr);
    const data = JSON.parse(run.stdout);
    assert.equal(data.state, 'unknown');
    assert.equal(data.code, code);
    assert.equal(data.answer, 'complete');
    assert.equal(data.text, text);
    assert.equal(await fs.readFile(data.path, 'utf8'), text);
  }
});

test('run mirrors stdin-based output and retains answer on a late output collision', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const answer = '镜像 output.\r\n';
  const prompt = '  从 stdin 读取\r\n原文 🧪\n';
  const run = await f.run({ finishImmediately: true, finalText: answer }, {
    prompt: '-', stdin: prompt, extra: ['--wait-ms', '600000', '--output-file', 'answer.md', '--json'],
  });
  assert.equal(run.code, 0, run.stdout + run.stderr);
  assert.equal((await run.observed()).request.prompt.split('\n\nTask:\n').at(-1), prompt);
  const data = JSON.parse(run.stdout);
  assert.equal(data.exported, path.join(f.workspace, 'answer.md'));
  assert.equal(await fs.readFile(data.exported, 'utf8'), answer);
  assert.equal(await fs.readFile(data.path, 'utf8'), answer);
  const exists = await f.run({}, { extra: ['--output-file', 'answer.md', '--json'] });
  assert.equal(exists.code, 1);
  assert.equal(JSON.parse(exists.stdout).error.code, 'outputFileExists');
  const late = path.join(f.workspace, 'late.md');
  const second = await f.run({ finalText: answer }, { extra: ['--output-file', late] });
  await f.initialized(second);
  await fs.writeFile(late, 'Owned by the caller.');
  await second.finish();
  await f.stopped(second.run);
  const read = JSON.parse((await f.command(['read', '--run', second.run, '--json'])).stdout);
  assert.equal(read.answer, 'complete');
  assert.ok(read.diagnostics.some(({ code }) => code === 'mirrorOutputFailed'));
  assert.equal(await fs.readFile(late, 'utf8'), 'Owned by the caller.');
  assert.equal(await fs.readFile(read.path, 'utf8'), answer);
  const collision = await f.command(['wait', '--run', second.run]);
  successful(collision, 'wait');
  assert.equal(field(collision.stdout, 'path'), read.path);
  assert.equal(field(collision.stdout, 'exported'), undefined);
  assert.match(collision.stdout, /^diagnostic code=mirrorOutputFailed\b/m);
  assert.deepEqual(blocks(collision.stdout, 'FINAL'), [answer]);
  const readHint = `read --run ${second.run} --execution ${read.execution} --offset 0 --limit 6144`;
  const diag = await f.command(['read', '--run', second.run, '--diagnostics', '--inline-bytes', '0']);
  successful(diag, 'read');
  assert.equal(field(diag.stdout, 'read'), readHint);
  const diagJson = await f.command(['read', '--run', second.run, '--diagnostics', '--inline-bytes', '0', '--json']);
  assert.equal(JSON.parse(diagJson.stdout).read, readHint);
  const meta = await f.command(['read', '--run', second.run, '--meta']);
  successful(meta, 'read');
  assert.equal(field(meta.stdout, 'execution'), read.execution);
  assert.equal(field(meta.stdout, 'path'), read.path);
  assert.equal(field(meta.stdout, 'read'), undefined);
  const metaJson = await f.command(['read', '--run', second.run, '--meta', '--json']);
  assert.equal(JSON.parse(metaJson.stdout).read, undefined);
});

test('run mirrors keep short answers inline, including after a separate wait', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const answer = 'Short UTF-8 answer. 汉字\n';
  const sync = await f.run({ finishImmediately: true, finalText: answer }, { extra: ['--wait-ms', '600000', '--output-file', 'sync.md'] });
  const async = await f.run({ finishImmediately: true, finalText: answer }, { extra: ['--output-file', 'async.md'] });
  assert.equal(async.stdout, `run ${async.run} state=starting\n`);
  const wait = await f.command(['wait', '--run', async.run, '--mode', 'all']);
  assert.equal(wait.stdout.split('\n')[0], 'wait status=settled');
  for (const [reply, file, operation] of [[sync, 'sync.md', 'run'], [wait, 'async.md', 'wait']]) {
    successful(reply, operation);
    const destination = path.join(f.workspace, file);
    assert.equal(field(reply.stdout, 'exported'), destination);
    assert.equal(field(reply.stdout, 'path'), undefined);
    assert.equal(field(reply.stdout, 'read'), undefined);
    assert.deepEqual(blocks(reply.stdout, 'FINAL'), [answer]);
    assert.equal(await fs.readFile(destination, 'utf8'), answer);
  }
  const fileOnly = await f.command(['wait', '--run', async.run, '--inline-bytes', '0']);
  successful(fileOnly, 'wait');
  assert.equal(field(fileOnly.stdout, 'exported'), path.join(f.workspace, 'async.md'));
  assert.equal(field(fileOnly.stdout, 'path'), undefined);
  assert.equal(field(fileOnly.stdout, 'read'), undefined);
  assert.deepEqual(blocks(fileOnly.stdout, 'FINAL'), []);
  const explicit = await f.exportResult(async.run);
  assert.deepEqual(blocks(explicit.stdout, 'FINAL'), []);
  assert.equal(field(explicit.stdout, 'path'), undefined);
  assert.equal(explicit.report, answer);
});

// Start real descendants between open and the first byte of each clock update.
// Only the CLI should use the clock, even when a backend has the same argument.
test('clock advances expose complete snapshots only to participating descendants', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const clock = await f.clock(['read'], { now: 1000 });
  const env = { ...f.environment, ...clock.environment };
  const probe = (entry, extraEnv = {}) => promisify(execFile)(
    process.execPath,
    ['-e', 'console.log(Date.now())', entry, 'read'],
    { env: { ...env, ...extraEnv }, signal: t.signal },
  );
  const missingClockBackend = await probe('backend.mjs', { FIXTURE_CLOCK_FILE: path.join(f.directory, 'missing-clock.json') });
  assert.ok(Number(missingClockBackend.stdout) > 2000);
  const writeFile = fs.writeFile;
  const readings = [];
  t.mock.method(fs, 'writeFile', (file, data, options) => writeFile(file, (async function* () {
    const backend = await probe('backend.mjs');
    const caller = await probe('subagent.mjs');
    readings.push(Number(caller.stdout));
    assert.ok(Number(backend.stdout) > 2000);
    yield data;
  })(), options), { times: 2 });
  await clock.advance(100);
  await clock.advance(100);
  assert.deepEqual(readings, [1000, 1100]);
  assert.deepEqual((await clock.acknowledgements()).map(({ now }) => now).sort((a, b) => a - b), readings);
});

// A live adapter must survive isolated observer failures, but three in a row
// must preserve the worker fault and still confirm the real tree's shutdown.
test('worker tolerates two failed observations and resets on success', { skip: process.platform === 'win32', timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const clock = await f.clock(['worker']);
  const run = await f.run({}, { env: clock.environment });
  await f.initialized(run);
  const { backendPid } = await run.observed();
  await clock.advance(1000, { failObservation: false });
  const backend = await eventually(async () => (await f.evidence(run.run)).meta.processes.find(({ pid }) => pid === backendPid),
    'worker recording the live backend');
  for (const failObservation of [true, true, false, true, true]) {
    await clock.advance(1000, { failObservation });
    const current = await f.evidence(run.run);
    assert.equal(current.snapshot.state, 'running');
    assert.deepEqual(current.meta.processes.find(({ pid }) => pid === backendPid), backend);
  }
  await clock.advance(1000, { failObservation: true });
  const { result } = await f.stopped(run.run);
  assert.equal(result.state, 'unknown');
  assert.equal(result.code, 'processObservationFailed');
  assert.equal(result.localTreeStopped, true);
});

test('closing timeout preserves the answer when the owned adapter fails to exit', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const clock = await f.clock(['worker']);
  const answer = 'Complete before closing timeout.';
  const run = await f.run({ answerGate: true, closingBeforeGate: true, finishImmediately: true, finalText: answer }, { env: clock.environment });
  await f.initialized(run);
  await eventually(async () => (await f.evidence(run.run)).snapshot.state === 'closing', 'adapter closing with saved answer');
  await clock.advance(30001);
  const result = (await f.waitTerminal(run.run)).at(-1);
  assert.equal(field(result.stdout, 'code'), 'localStopTimeout');
  assert.equal(field(result.stdout, 'state'), 'unknown');
  assert.equal(field(result.stdout, 'answer'), 'complete');
  assert.deepEqual(blocks(result.stdout, 'FINAL'), [answer]);
  assert.equal(field(result.stdout, 'path'), undefined);
  assert.equal(await fs.readFile(path.join((await f.evidence(run.run)).directory, 'answer.md'), 'utf8'), answer);
});
