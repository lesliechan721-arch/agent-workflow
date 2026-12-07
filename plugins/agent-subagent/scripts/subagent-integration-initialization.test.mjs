import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { adapterDescriptor, fixtureCommandHost } from './fixtures/managed-adapter.mjs';
import { fixture, testTimeoutMs, field } from './fixtures/subagent-integration.mjs';

// Test Value Gate: a caller can distinguish accepted startup, a bounded wait
// and confirmed completion without submitting any of the tasks twice.
test('async run and run wait windows preserve the same execution and ready evidence', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const first = await f.run({ readyGate: true, finishImmediately: true }, { extra: ['--interactive', '--json'] });
  assert.equal(first.code, 0);
  assert.equal(JSON.parse(first.stdout).state, 'starting');
  assert.equal(JSON.parse(first.stdout).communication, 'pending');
  const worker = (await f.evidence(first.run)).meta.worker;
  assert.ok(worker.pid > 0 && worker.started);
  await first.releaseReady();
  await f.stopped(first.run);
  const confirmed = JSON.parse((await f.command(['read', '--run', first.run, '--diagnostics', '--json'])).stdout);
  assert.equal(confirmed.state, 'completed');
  assert.equal(confirmed.initialization.capabilities.communication.transport, 'mcp');
  const timed = await f.run({ readyGate: true }, { extra: ['--wait-ms', '1', '--json'] });
  assert.equal(timed.code, 0);
  assert.equal(JSON.parse(timed.stdout).state, 'running');
  await f.initialized(timed);
  await timed.finish();
  await f.stopped(timed.run);
  const complete = await f.run({ finishImmediately: true, finalText: 'Waited report.\n' }, { extra: ['--wait', '--json'] });
  assert.equal(complete.code, 0);
  assert.equal(JSON.parse(complete.stdout).state, 'completed');
  assert.equal(JSON.parse(complete.stdout).text, 'Waited report.\n');
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\ngeneration\ngeneration\n');
});

// Test Value Gate: the actual worker preserves ready warnings and late warnings.
// Routine diagnostics require an explicit request.
test('ready and terminal warnings survive repeat reads while routine diagnostics are opt-in', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const routine = { code: 'codexExecutableSelected', message: 'Selected fixture Codex.' };
  const warning = { code: 'profileFieldIgnored', field: 'features.fixture', message: 'Unsupported fixture override.' };
  const late = { code: 'backendActionDenied', message: 'A fixture action was denied.' };
  const run = await f.run({ diagnostics: [routine, warning], resultDiagnostics: [late] });
  await f.initialized(run);
  const args = ['read', '--run', run.run, '--meta', '--json'];
  const ready = JSON.parse((await f.command(args)).stdout);
  assert.deepEqual(ready.diagnostics, [warning]);
  await run.finish();
  await f.stopped(run.run);
  const terminal = JSON.parse((await f.command(args)).stdout);
  assert.deepEqual(terminal.diagnostics, [warning, late]);
  assert.deepEqual(JSON.parse((await f.command([...args, '--diagnostics'])).stdout).diagnostics, [routine, warning, late]);
});

// Test Value Gate: initialization failure keeps backend submission evidence
// and the original environment failure for diagnosis.
for (const environment of [{ status: 'available' }, { status: 'unavailable', code: 'executableNotFound' }]) {
  test(`initialization failure preserves ${environment.status} evidence`, { timeout: testTimeoutMs }, async (t) => {
    const f = await fixture(t);
    const run = await f.run({ initializationFailure: true, initialization: { environment, capabilities: {} } },
      { extra: ['--wait', '--interactive', '--json'] });
    assert.equal(run.code, 1);
    const data = JSON.parse(run.stdout);
    assert.equal(data.state, 'failed');
    assert.equal(data.answer, 'missing');
    assert.equal(data.code, 'fixtureInitializationFailed');
    assert.equal(data.generation_started, false);
    assert.equal(data.communication, 'pending');
    if (environment.code) assert.ok(data.diagnostics.some(({ code }) => code === environment.code));
    assert.deepEqual((await f.evidence(run.run)).result.initialization, { environment, capabilities: {} });
    const reread = await f.command(['read', '--run', run.run, '--diagnostics', '--json']);
    assert.equal(reread.code, 0);
    assert.deepEqual(JSON.parse(reread.stdout).initialization, { environment, capabilities: {} });
  });
}

// Test Value Gate: a removed adapter or stale contract creates neither a run
// nor a generation.
for (const target of ['unavailable', 'noContract']) {
  test(`plugin ${target} fails before run publication`, { timeout: testTimeoutMs }, async (t) => {
    const f = await fixture(t);
    const descriptor = adapterDescriptor(f.directory);
    if (target === 'unavailable') descriptor.availability = 'unavailable';
    else descriptor.routes.subcommands[0].contracts = [];
    const { env } = await fixtureCommandHost(f.directory, { descriptor });
    const run = await f.run({}, { env });
    assert.equal(run.code, 1);
    assert.equal(field(run.stderr, 'code'), 'managedCommandUnavailable');
    assert.equal(run.run, undefined);
    await assert.rejects(fs.stat(f.generations), { code: 'ENOENT' });
    assert.deepEqual(await fs.readdir(f.temporaryRoot), []);
  });
}

test('plugin options containing a resolved credential cannot enter run storage', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const credential = 'fixture-secret-value';
  Object.assign(f.snapshot.values.subagentCommands[0], {
    envFrom: { SERVICE_DATA: 'SOURCE' }, options: { settings: credential },
  });
  await f.save();
  const rejected = await f.run({}, { env: { SOURCE: credential } });
  assert.equal(field(rejected.stderr, 'code'), 'executorInvalid');
  assert.equal(rejected.run, undefined);
  assert.doesNotMatch(rejected.stderr + rejected.stdout, /fixture-secret-value/);
  assert.deepEqual(await fs.readdir(f.temporaryRoot), []);
});
