import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture, testTimeoutMs, blocks, field, bounded, successful } from './fixtures/subagent-integration.mjs';

// Test Value Gate: the explicit resume must continue the same bound session
// with frozen AW choices and fresh host values, without mixing old output or queues.
test('explicit resume continues the same run in an independent execution with frozen choices', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  Object.assign(f.snapshot.values.subagentCommands[0], { args: ['original-option'], env: { EMPTY: '' }, envFrom: { SERVICE_DATA: 'SOURCE' } });
  await f.save();
  const first = await f.run({ resume: true, readyGate: true, messages: ['Old unread message.'], finalText: 'Old final.' }, {
    // The execution deadline must leave room for native Windows setup and
    // assertions. The test itself still has the normal fixture deadline.
    env: { SOURCE: 'original-host-value' }, extra: ['--model', 'original-model', '--reasoning-effort', 'original-effort', '--deadline-ms', '120000'],
  });
  assert.equal(first.code, 0); assert.equal(field(first.stdout, 'state'), 'starting');
  await f.initialized(first);
  assert.equal((await f.evidence(first.run)).snapshot.initialization.capabilities.resume.status, 'enabled');
  await first.published(); await first.finish();
  const before = await f.stopped(first.run);
  const ended = await f.command(['send', '--run', first.run, '--text', 'Do not submit.', '--json']);
  assert.equal(ended.code, 1);
  assert.deepEqual(JSON.parse(ended.stdout).error.code, 'runEnded');
  assert.ok(JSON.parse(ended.stdout).error.message.includes(`run --resume ${first.run}`));
  const noEnvironment = await f.resume(first, 'Do not submit without the host reference.', { resume: true });
  assert.equal(field(noEnvironment.stderr, 'code'), 'environmentSourceMissing');
  assert.equal((await f.evidence(first.run)).directory, before.directory);
  await fs.writeFile(path.join(before.directory, 'outbox', 'old.json'), JSON.stringify({ id: 'a'.repeat(32), text: 'Old queued input.', phase: 'queued' }));
  await fs.writeFile(path.join(before.directory, 'gaps', 'old.json'), JSON.stringify({ text: 'Old gap.', status: 'unknown', code: 'inputDeliveryUnknown' }));
  f.snapshot.values.subagentCommands = [{ key: 'fixture', adapter: 'plugin', plugin: 'fixture/new-command', subcommand: 'execute' }];
  for (const [key, replacement] of [['pluginVersion', '999.0.0'], ['sourceContentDigest', 'sha256:' + 'c'.repeat(64)]]) {
    const original = f.snapshot.installedIdentity[key];
    f.snapshot.installedIdentity[key] = replacement; await f.save();
    const changed = await f.resume(first, 'Do not submit after a code change.', { resume: true });
    assert.equal(field(changed.stderr, 'code'), 'resumeExecutionChanged');
    assert.equal((await f.evidence(first.run)).directory, before.directory);
    f.snapshot.installedIdentity[key] = original;
  }
  await f.rotate();
  const text = 'Only the new task.\r\n继续检查。\n';
  const resumed = await f.resume(first, text, { resume: true, readyGate: true, finalText: 'New final.' }, { env: { SOURCE: 'current-host-value' } });
  await f.initialized(resumed); assert.equal(field(resumed.stdout, 'run'), first.run);
  assert.equal(resumed.stdout, `run ${first.run} state=starting prev_execution=${before.meta.executionId}\n`);
  const observed = await resumed.observed();
  assert.equal(observed.request.prompt, text); assert.equal(observed.request.sessionId, 'fixture-session');
  assert.deepEqual(observed.request.execution, { executor: 'fixture', model: 'original-model', reasoningEffort: 'original-effort' });
  assert.deepEqual(observed.request.args, ['original-option']); assert.equal(observed.environment.SERVICE_DATA, 'current-host-value');
  const current = await f.evidence(first.run);
  assert.notEqual(current.directory, before.directory); assert.notEqual(current.meta.token, before.meta.token);
  assert.equal(current.meta.terminalAt, null); assert.equal(current.meta.localTreeStopped, false);
  assert.ok(observed.request.run.deadlineAt > current.meta.createdAt);
  const historical = await f.command(['read', '--run', first.run, '--execution', before.meta.executionId]);
  successful(historical, 'read');
  assert.deepEqual(blocks(historical.stdout, 'FINAL'), ['Old final.']);
  assert.deepEqual(blocks(historical.stdout, 'MESSAGE'), ['Old unread message.']);
  assert.deepEqual(blocks(historical.stdout, 'INPUT'), ['Old gap.']);
  assert.equal(await fs.readFile(path.join(before.directory, 'answer.md'), 'utf8'), 'Old final.');
  assert.deepEqual(await fs.readdir(path.join(current.directory, 'outbox')), []);
  assert.deepEqual(await fs.readdir(path.join(current.directory, 'gaps')), []);
  const configuration = JSON.parse(await fs.readFile(path.join(current.directory, 'execution.json'), 'utf8'));
  assert.deepEqual(configuration.selected.executor.envFrom, { SERVICE_DATA: 'SOURCE' });
  assert.equal(Object.hasOwn(configuration, 'environment'), false);
  await resumed.finish(); await f.stopped(first.run);
  const result = await f.command(['read', '--run', first.run]);
  successful(result, 'read'); bounded(result);
  assert.deepEqual(blocks(result.stdout, 'MESSAGE'), []); assert.deepEqual(blocks(result.stdout, 'INPUT'), []);
  assert.deepEqual(blocks(result.stdout, 'FINAL'), ['New final.']);
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\ngeneration\n');
});

// Test Value Gate: a real adapter can bind a session before ready and then fail.
// Repeated failures must retain that session and capability for a later send.
test('session before ready survives repeated failed executions and remains resumable', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const first = await f.run({ resume: true, exitAfterSession: true });
  assert.equal(first.code, 0); assert.equal(field(first.stdout, 'state'), 'starting');
  await f.stopped(first.run);
  const firstResult = await f.command(['read', '--run', first.run]);
  successful(firstResult, 'read'); assert.equal(field(firstResult.stdout, 'resume'), undefined);
  const metadata = await f.command(['read', '--run', first.run, '--meta', '--json']);
  assert.equal(JSON.parse(metadata.stdout).resume, 'pending');
  const failed = await f.resume(first, 'Retry original session.', { initializationFailure: true });
  assert.equal(failed.code, 0); assert.equal(field(failed.stdout, 'state'), 'starting');
  await f.stopped(first.run);
  const secondResult = await f.command(['read', '--run', first.run]);
  assert.equal(field(secondResult.stdout, 'state'), 'failed');
  const resumed = await f.resume(first, 'Continue after failed initialization.', { resume: true });
  await f.initialized(resumed); assert.equal((await resumed.observed()).request.sessionId, 'fixture-session');
  await resumed.finish(); await f.stopped(first.run);
});

// Test Value Gate: all three terminal outcomes can resume, while an explicit
// adapter unsupported conclusion must replace the previous enabled capability.
test('failed and cancelled executions resume and a new unsupported conclusion closes resume', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const first = await f.run({ resume: true, state: 'failed', finishImmediately: true });
  assert.equal((await f.stopped(first.run)).result.state, 'failed');
  const running = await f.resume(first, 'Resume failed execution.', { resume: true });
  await f.initialized(running);
  successful(await f.command(['stop', '--run', first.run]), 'stop');
  const stopped = await f.evidence(first.run);
  assert.equal(stopped.result.state, 'cancelled');
  assert.throws(() => process.kill(stopped.meta.worker.pid, 0), { code: 'ESRCH' });
  const unsupported = await f.resume(first, 'Resume cancelled execution.', { resume: false });
  await f.initialized(unsupported);
  assert.equal((await f.evidence(first.run)).snapshot.initialization.capabilities.resume.status, 'unsupported');
  await unsupported.finish(); await f.stopped(first.run);
  const refused = await f.resume(first, 'Do not restart.', { resume: true });
  assert.equal(field(refused.stderr, 'code'), 'resumeUnsupported');
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\ngeneration\ngeneration\n');
});

// Test Value Gate: waiting for a newly spawned resumed worker must observe its
// own process identity and deliver the new execution's completed answer.
test('resuming with a positive wait observes the new worker on POSIX', { timeout: testTimeoutMs, skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const first = await f.run({ resume: true, finishImmediately: true });
  successful(first, 'run');
  await f.stopped(first.run);
  for (const extra of [['--wait'], ['--wait-ms', '10000']]) {
    const resumed = await f.resume(first, 'Continue the bound session.', {
      resume: true, finishImmediately: true, readyDelay: 250, finalText: 'Resumed answer.',
    }, { extra: [...extra, '--json'] });
    successful(resumed, 'run');
    const data = JSON.parse(resumed.stdout);
    assert.equal(data.state, 'completed');
    assert.equal(data.answer, 'complete');
    assert.equal(data.text, 'Resumed answer.');
    await f.stopped(first.run);
  }
});
