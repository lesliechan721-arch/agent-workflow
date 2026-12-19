import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { executeCommand, parseCommand } from '../commands/scripts/subagent.mjs';
import { fixture as adapterFixture, configureParentCodex } from './fixtures/adapter-v8.mjs';
import { createRun, observeRun, openRun, storeContext, workerAlive } from '../commands/scripts/runtime/store.mjs';
import { protectPrivatePath, verifyPrivatePath } from '../commands/scripts/runtime/platform.mjs';
import { fixture, sleep, eventually, windows, testTimeoutMs, blocks, field, successful } from './fixtures/subagent-integration.mjs';

const testIdentity = { sourceId: 'fixture', sourceIdentity: 'sha256:' + 'a'.repeat(64),
  pluginId: 'fixture/agent-subagent', pluginName: 'agent-subagent', platform: 'codex' };

// Test Value Gate: an unrecoverable worker file error must reach the public
// result with safe operation evidence, retain unsent input, and stop its backend.
test('worker file failure retains safe diagnostics and unsent input in the fixed result', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const preload = path.join(f.directory, 'file-failure.mjs');
  await fs.writeFile(preload, `
import fs from 'node:fs/promises';
import path from 'node:path';
if (path.basename(process.argv[1] ?? '') === 'worker.mjs') {
  const rename = fs.rename;
  fs.rename = async (source, destination) => {
    if (path.basename(path.dirname(destination)) === 'outbox') {
      throw Object.assign(new Error('PRIVATE_FILE_FAILURE'), { code: 'EPERM', syscall: 'rename', path: source, dest: destination });
    }
    return rename(source, destination);
  };
}
`);
  const started = await f.run({ echo: true }, { env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } });
  await f.initialized(started);
  const observed = await started.observed();
  const sent = await f.command(['send', '--run', started.run, '--text', 'Retain unsent input.']);
  successful(sent, 'send');
  await f.waitTerminal(started.run);
  for (let index = 0; index < 2; index++) {
    const result = await f.command(['read', '--run', started.run]);
    successful(result, 'read');
    assert.equal(field(result.stdout, 'state'), 'unknown');
    assert.equal(field(result.stdout, 'code'), 'EPERM');
    assert.equal(field(result.stdout, 'status'), 'notSubmitted');
    assert.deepEqual(blocks(result.stdout, 'INPUT'), ['Retain unsent input.']);
    assert.deepEqual(blocks(result.stdout, 'MESSAGE'), []);
    assert.deepEqual([JSON.parse(field(result.stdout, 'message'))], [{
      operation: 'workerFile', syscall: 'rename', source: 'outbox/record.tmp', destination: 'outbox/record',
    }]);
    assert.equal(result.stdout.includes(f.directory), false);
    assert.equal(result.stdout.includes('PRIVATE_FILE_FAILURE'), false);
  }
  assert.throws(() => process.kill(observed.backendPid, 0), { code: 'ESRCH' });
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
});

// Test Value Gate: atomic Windows root publication must not replace a competing
// private directory, alter an unsafe directory, or delete a foreign file. Run
// the real native move at the collision boundary; POSIX rename differs here.
test('Windows root publication preserves a competing existing directory or file', { skip: !windows, timeout: 120000 }, async (t) => {
  const temporary = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-root-publication-test-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  for (const kind of ['privateDirectory', 'inheritedDirectory', 'file']) {
    const isolated = path.join(temporary, kind);
    await fs.mkdir(isolated);
    const context = await storeContext({ homeRoot: isolated, sourceIdentity: testIdentity });
    const mkdtemp = fs.mkdtemp; const rmdir = fs.rmdir;
    const expectedPrefix = path.toNamespacedPath(`${context.root}-`);
    let staging, inserted, sourceRetained = false;
    fs.mkdtemp = async (prefix, ...options) => {
      const created = await mkdtemp(prefix, ...options);
      if (prefix !== expectedPrefix) return created;
      assert.equal(inserted, undefined);
      staging = path.join(path.dirname(context.root), path.basename(created));
      if (kind === 'file') await fs.writeFile(context.root, 'Foreign fixture content.');
      else {
        await fs.mkdir(context.root);
        if (kind === 'privateDirectory') await protectPrivatePath(context.root, 'directory');
      }
      inserted = await fs.lstat(context.root, { bigint: true });
      return created;
    };
    fs.rmdir = async (directory, ...options) => {
      if (directory === staging) {
        const unpublished = await fs.lstat(directory).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
        sourceRetained = unpublished?.isDirectory() === true;
      }
      return rmdir(directory, ...options);
    };
    try {
      if (kind === 'privateDirectory') {
        const run = await createRun(context, 'competing-root', temporary, testIdentity, { executor: 'fixture' });
        assert.equal(run.meta.name, 'competing-root');
      } else await assert.rejects(createRun(context, 'foreign-root', temporary, testIdentity, { executor: 'fixture' }));
    } finally { fs.mkdtemp = mkdtemp; fs.rmdir = rmdir; }
    assert.ok(inserted, 'The publication collision was not exercised.');
    assert.equal(sourceRetained, true, 'Native publication moved the source over an existing resource.');
    const preserved = await fs.lstat(context.root, { bigint: true });
    assert.equal(preserved.dev, inserted.dev); assert.equal(preserved.ino, inserted.ino);
    if (kind === 'file') assert.equal(await fs.readFile(context.root, 'utf8'), 'Foreign fixture content.');
    if (kind === 'inheritedDirectory') {
      assert.deepEqual(await fs.readdir(context.root), []);
      await assert.rejects(verifyPrivatePath(context.root, 'directory', context.owner), 'An unsafe existing directory was taken over.');
    }
    assert.deepEqual(await fs.readdir(isolated), [path.basename(context.root)], 'An unpublished staging directory was left behind.');
    if (process.env.AW_SUBAGENT_COMMUNICATION_DIAGNOSTICS === '1') {
      t.diagnostic(`AW_SUBAGENT_COMMUNICATION_TEST ${JSON.stringify({ phase: 'rootPublicationCollision', kind, publicationRefused: sourceRetained, preserved: true })}`);
    }
  }
});

// Test Value Gate: a final published between the first missing-file read and its
// process check must leave the separately published answer readable even with a cached worker identity.
test('worker final published between missing-file probes remains readable', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const finalText = 'Committed between final-file probes.\r\n保留原文。\n';
  const started = await f.run({ finalText });
  await f.initialized(started);
  const context = await storeContext({ homeRoot: f.homeRoot });
  const run = await openRun(context, started.run);
  assert.equal(await workerAlive(context, run.meta), true);
  const finalFile = path.join(run.directory, 'final.json');
  const ownerFile = path.join(run.directory, 'owner.json');
  const originalLstat = fs.lstat;
  let missingChecks = 0, committed, observed;
  fs.lstat = async (target, ...options) => {
    try {
      return await originalLstat.call(fs, target, ...options);
    } catch (error) {
      if (target === finalFile && error.code === 'ENOENT' && ++missingChecks === 1) {
        // Preserve this real ENOENT, then let the real worker finish before the
        // parent's existence check. Its process-table observation stays cached.
        await started.finish();
        committed = await eventually(async () => {
          const owner = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
          if (owner.terminalAt === null) return false;
          return { owner, result: JSON.parse(await fs.readFile(finalFile, 'utf8')) };
        }, 'worker final publication between file probes');
        assert.equal(await workerAlive(context, run.meta), true);
      }
      throw error;
    }
  };
  try { observed = await observeRun(context, run); }
  finally { fs.lstat = originalLstat; }
  assert.equal(missingChecks, 1);
  assert.equal(committed.result.state, 'completed');
  assert.equal(await fs.readFile(path.join(run.directory, 'answer.md'), 'utf8'), finalText);
  assert.equal(observed.answer.kind, 'complete');
  assert.deepEqual(JSON.parse(await fs.readFile(finalFile, 'utf8')), committed.result);
  assert.equal(JSON.parse(await fs.readFile(ownerFile, 'utf8')).terminalAt, committed.owner.terminalAt);
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read'); assert.deepEqual(blocks(result.stdout, 'FINAL'), [finalText]);
});

// Test Value Gate: a worker may commit and exit after the parent first sees a
// missing final. Lost-worker detection must preserve the real final and its TTL.
test('late worker final publication survives a parent lost-worker observation', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const finalText = 'Saved successful answer.\r\n保留最终正文。\n';
  const started = await f.run({ finalText });
  await f.initialized(started);
  const context = await storeContext({ homeRoot: f.homeRoot });
  const run = await openRun(context, started.run);
  const finalFile = path.join(run.directory, 'final.json');
  const ownerFile = path.join(run.directory, 'owner.json');
  const originalLstat = fs.lstat;
  let missingChecks = 0, committed, observed;
  fs.lstat = async (target, ...options) => {
    try { return await originalLstat.call(fs, target, ...options); }
    catch (error) {
      if (target === finalFile && error.code === 'ENOENT' && ++missingChecks === 1) {
        // Keep the already observed ENOENT while the real worker publishes its
        // final and owner metadata, then exits. The parent next observes its exit.
        await started.finish();
        committed = await eventually(async () => {
          try { process.kill(run.meta.worker.pid, 0); return false; }
          catch (exitError) { if (exitError.code !== 'ESRCH') throw exitError; }
          const owner = JSON.parse(await fs.readFile(ownerFile, 'utf8'));
          if (owner.terminalAt === null) return false;
          return { owner, result: JSON.parse(await fs.readFile(finalFile, 'utf8')) };
        }, 'normal worker final publication and exit');
      }
      throw error;
    }
  };
  try { observed = await observeRun(context, run); }
  finally { fs.lstat = originalLstat; }
  assert.ok(committed, 'The missing-file observation must overlap normal worker publication.');
  assert.equal(committed.result.state, 'completed');
  assert.equal(await fs.readFile(path.join(run.directory, 'answer.md'), 'utf8'), finalText);
  assert.deepEqual(observed.result, committed.result);
  assert.equal(observed.meta.terminalAt, committed.owner.terminalAt);
  assert.deepEqual(JSON.parse(await fs.readFile(finalFile, 'utf8')), committed.result);
  assert.equal(JSON.parse(await fs.readFile(ownerFile, 'utf8')).terminalAt, committed.owner.terminalAt);
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read'); assert.equal(field(result.stdout, 'state'), 'completed');
  assert.deepEqual(blocks(result.stdout, 'FINAL'), [finalText]);
});

// Test Value Gate: worker loss must become one fixed unknown without generating
// new work, and repeat observations must preserve the first expiry origin.
test('lost worker result is fixed once and expires without regenerating work', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  f.snapshot.values.subagentRetentionHours = 24; await f.save();
  const started = await f.run({ messages: ['Saved process message.'], drafts: ['Retained draft.'] });
  await f.initialized(started); await started.published();
  const before = await f.evidence(started.run);
  // The adapter marker proves stdout was emitted, not that the worker has
  // committed the message. Kill only after the saved-message premise holds.
  await eventually(async () => {
    const directory = path.join(before.directory, 'events');
    for (const filename of await fs.readdir(directory)) {
      if (!filename.endsWith('.json')) continue;
      const event = JSON.parse(await fs.readFile(path.join(directory, filename), 'utf8'));
      if (event.type === 'message' && event.text === 'Saved process message.') return true;
    }
    return false;
  }, 'persisted process message before worker loss');
  assert.equal(await fs.readFile(path.join(before.directory, 'draft.md'), 'utf8'), 'Retained draft.');
  process.kill(before.meta.worker.pid, 'SIGKILL');
  await eventually(() => {
    try { process.kill(before.meta.worker.pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  }, 'worker exit');
  const lost = await f.command(['wait', '--run', started.run, '--since', '0']);
  successful(lost, 'wait');
  assert.equal(field(lost.stdout, 'status'), 'settled');
  assert.equal(field(lost.stdout, 'code'), 'workerLost');
  assert.deepEqual(blocks(lost.stdout, 'MESSAGE'), ['Saved process message.']);
  assert.equal((await f.evidence(started.run)).meta.terminalAt, null);
  await assert.rejects(fs.access(path.join(before.directory, 'final.json')), { code: 'ENOENT' });
  const result = await eventually(async () => {
    const response = await f.command(['read', '--run', started.run]); return response.code === 0 && response;
  }, 'lost-worker result');
  assert.equal(field(result.stdout, 'state'), 'unknown'); assert.equal(field(result.stdout, 'code'), 'workerLost');
  assert.equal(field(result.stdout, 'generation_started'), 'null');
  assert.deepEqual(blocks(result.stdout, 'MESSAGE'), ['Saved process message.']); assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Retained draft.']);
  assert.equal(field(result.stdout, 'answer'), 'draft');
  const first = await f.evidence(started.run);
  assert.ok(Number.isSafeInteger(first.meta.terminalAt));
  const reread = await f.command(['read', '--run', started.run]);
  successful(reread, 'read'); assert.equal(field(reread.stdout, 'code'), 'workerLost');
  assert.deepEqual(blocks(reread.stdout, 'MESSAGE'), ['Saved process message.']);
  assert.equal((await f.evidence(started.run)).meta.terminalAt, first.meta.terminalAt);
  assert.equal(field((await f.command(['wait', '--run', started.run])).stdout, 'status'), 'settled');
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
  const clock = await f.clock(['read'], { now: first.meta.terminalAt });
  await clock.advance(86399999);
  successful(await f.command(['read', '--run', started.run], { env: clock.environment }), 'read');
  assert.equal((await f.evidence(started.run)).meta.terminalAt, first.meta.terminalAt);
  await clock.advance(1);
  const expired = await f.command(['read', '--run', started.run, '--output-file', path.join(f.directory, 'expired-result.txt')], { env: clock.environment });
  assert.equal(expired.code, 1); assert.ok(['runExpired', 'runUnavailable'].includes(field(expired.stderr, 'code')));
  assert.deepEqual(blocks(expired.stdout, 'FINAL'), []);
});

// Test Value Gate: platform-scoped launch looks up the current applied
// registry. A key unique to each registry detects reuse of another platform.
test('installed run selects the applied registry for all supported platforms including generic', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const platforms = ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic'];
  for (const platform of platforms) f.snapshots[platform].values.subagentCommands[0].key = `${platform}-fixture`;
  await f.save();
  const missingWorkspace = path.join(f.directory, 'missing-workspace');
  for (const platform of platforms) {
    const response = await f.command(['run', '--executor', `${platform}-fixture`, '--prompt', 'Task.', '--workspace', missingWorkspace], { platform });
    assert.equal(field(response.stderr, 'code'), 'workspaceMissing', platform);
  }
  assert.equal(await fs.stat(f.generations).catch(() => null), null);
});

// Test Value Gate: generic runs record platform=generic, support all verbs,
// enforce cross-platform send (platformMismatch) and resume (resumeExecutionChanged)
// isolation, and apply generic's independent retention TTL.
test('generic platform runs support full lifecycle with cross-platform send, resume, and TTL isolation', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  f.snapshots.generic.values.subagentCommands[0].args = ['from-generic'];
  await f.save();

  const inspected = await f.command(['inspect'], { platform: 'generic' });
  assert.equal(inspected.code, 0, inspected.stderr);
  assert.match(inspected.stdout, /fixture\tplugin\tauto/u);

  const genericRun = await f.run({ resume: true, echo: true, finalText: 'Generic initial.' }, { platform: 'generic' });
  await f.initialized(genericRun);
  assert.deepEqual((await genericRun.observed()).request.args, ['from-generic']);
  assert.equal((await f.evidence(genericRun.run)).meta.installedIdentity.platform, 'generic');

  const crossSend = await f.command(['send', '--run', genericRun.run, '--text', 'Wrong platform.'], { platform: 'codex' });
  assert.equal(crossSend.code, 1);
  assert.equal(field(crossSend.stderr, 'code'), 'platformMismatch');

  const ownSend = await f.command(['send', '--run', genericRun.run, '--text', 'Generic follow-up.'], { platform: 'generic' });
  successful(ownSend, 'send');
  await genericRun.inputs(1);

  const listed = await f.command(['list', '--json'], { platform: 'generic' });
  assert.equal(listed.code, 0, listed.stderr);
  assert.deepEqual(JSON.parse(listed.stdout).runs.map(({ run }) => run), [genericRun.run]);

  await genericRun.finish();
  await f.stopped(genericRun.run);

  const crossResume = await f.resume(genericRun, 'Wrong platform resume.', { resume: true }, { platform: 'codex' });
  assert.equal(crossResume.code, 1);
  assert.equal(field(crossResume.stderr, 'code'), 'resumeExecutionChanged');

  const ownResume = await f.resume(genericRun, 'Resume on generic.', { resume: true, finishImmediately: true, finalText: 'Generic resumed.' }, { platform: 'generic' });
  await f.initialized(ownResume);
  const stoppedGeneric = await f.stopped(genericRun.run);
  assert.equal(stoppedGeneric.meta.installedIdentity.platform, 'generic');

  const codexRun = await f.run({ finishImmediately: true, finalText: 'Codex report.' }, { platform: 'codex' });
  const stoppedCodex = await f.stopped(codexRun.run);

  f.snapshots.generic.values.subagentRetentionHours = 1;
  await f.save();
  const future = await f.clock(['read'], { now: Math.max(stoppedGeneric.meta.terminalAt, stoppedCodex.meta.terminalAt) + 3600001 });
  const expiredGeneric = await f.command(['read', '--run', genericRun.run], { platform: 'generic', env: future.environment });
  assert.equal(expiredGeneric.code, 1);
  assert.equal(field(expiredGeneric.stderr, 'code'), 'runExpired');

  const codexReadsGeneric = await f.command(['read', '--run', genericRun.run], { platform: 'codex', env: future.environment });
  successful(codexReadsGeneric, 'read');
  assert.deepEqual(blocks(codexReadsGeneric.stdout, 'FINAL'), ['Generic resumed.']);

  const genericReadsCodex = await f.command(['read', '--run', codexRun.run], { platform: 'generic', env: future.environment });
  successful(genericReadsCodex, 'read');
  assert.deepEqual(blocks(genericReadsCodex.stdout, 'FINAL'), ['Codex report.']);
});

// Test Value Gate: read a foreign result and mix handles in one wait. Only the
// caller's own platform applies its current retention setting to a run.
test('cross-platform wait and read preserve runs outside the current retention scope', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  f.snapshots.pi.values.subagentCommands[0].args = ['from-pi'];
  await f.save();
  const codex = await f.run({ finishImmediately: true, finalText: 'Codex report.' });
  const pi = await f.run({ finishImmediately: true, finalText: 'Pi report.' }, { platform: 'pi' });
  const [codexRun, piRun] = await Promise.all([f.stopped(codex.run), f.stopped(pi.run)]);
  assert.deepEqual((await codex.observed()).request.args, []);
  assert.deepEqual((await pi.observed()).request.args, ['from-pi']);
  assert.equal(piRun.meta.installedIdentity.platform, 'pi');
  f.snapshots.pi.values.subagentRetentionHours = 1;
  await f.save();
  const future = await f.clock(['wait', 'send', 'read', 'stop'], { now: Math.max(codexRun.meta.terminalAt, piRun.meta.terminalAt) + 3600001 });
  const crossPlatform = await f.command(['read', '--run', pi.run], { env: future.environment });
  successful(crossPlatform, 'read');
  assert.deepEqual(blocks(crossPlatform.stdout, 'FINAL'), ['Pi report.']);
  const options = { platform: 'pi', env: future.environment };
  const mixed = await f.command(['wait', '--run', pi.run, '--run', codex.run, '--timeout-ms', '0'], options);
  assert.equal(mixed.code, 1);
  assert.match(mixed.stdout, /runExpired/);
  assert.deepEqual(blocks(mixed.stdout, 'FINAL'), []);
  assert.equal(await fs.readFile(field(mixed.stdout, 'path'), 'utf8'), 'Codex report.');
  const expired = await f.command(['send', '--run', pi.run, '--text', 'Expired input.'], options);
  assert.equal(field(expired.stderr, 'code'), 'runExpired');
  assert.equal(field((await f.command(['read', '--run', pi.run], options)).stderr, 'code'), 'runExpired');
  successful(await f.command(['stop', '--run', pi.run], options), 'stop');
  assert.deepEqual(blocks((await f.command(['read', '--run', codex.run], options)).stdout, 'FINAL'), ['Codex report.']);
});

// Test Value Gate: expired ownership and stopped-process evidence must permit
// cleanup even when cached content is damaged; read-only help must not scan.
test('ordinary calls clean expired damaged content while help and invalid flags stay read-only', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const started = await f.run({ finishImmediately: true });
  await f.initialized(started); await f.waitTerminal(started.run);
  const run = await f.evidence(started.run);
  await eventually(() => {
    try { process.kill(run.meta.worker.pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  }, 'worker exit');
  run.meta.terminalAt = Date.now() - 86400001;
  await fs.writeFile(path.join(run.directory, 'owner.json'), JSON.stringify(run.meta), { mode: 0o600 });
  await fs.writeFile(path.join(run.directory, 'final.json'), '{damaged cached content');
  // run and wait can launch a detached scan. Enable expiry after setup so
  // only the three commands below can remove the deliberately expired run.
  f.snapshot.values.subagentRetentionHours = 24; await f.save();
  assert.equal((await f.command(['--help'])).code, 0); await fs.stat(run.directory);
  assert.equal((await f.command(['read', '--run', started.run, '--export', '--output-file', 'unused'])).code, 2); await fs.stat(run.directory);
  const expired = await f.command(['read', '--run', started.run]);
  assert.equal(expired.code, 1); assert.deepEqual(blocks(expired.stdout, 'FINAL'), []);
  await eventually(async () => await fs.stat(run.directory).catch(() => null) === null, 'asynchronous expired execution cleanup');
});

// Test Value Gate: caller wait time must not impose a task deadline. Advance
// separate caller/worker clocks, while keeping real messages and process exits.
test('default run survives simulated time and a caller wait timeout', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const workerClock = await f.clock(['worker']);
  const started = await f.run({ echo: true }, { env: workerClock.environment });
  await f.initialized(started);
  assert.equal((await started.observed()).request.run.deadlineAt, null);
  successful(await f.command(['wait', '--run', started.run, '--timeout-ms', '0']), 'wait');
  const callerClock = await f.clock(['wait'], { stepMs: 100000 });
  const timeout = await f.command(['wait', '--run', started.run], { env: callerClock.environment });
  assert.equal(timeout.code, 0); assert.equal(field(timeout.stdout, 'status'), 'timeout');
  const [acknowledged] = await callerClock.acknowledgements();
  assert.equal(acknowledged.now - callerClock.origin, 600000);
  await workerClock.advance(1800001);
  const input = 'Input after a simulated former default deadline.';
  successful(await f.command(['send', '--run', started.run, '--text', input]), 'send');
  const changed = await f.command(['wait', '--run', started.run, '--since', '0']);
  successful(changed, 'wait'); assert.equal((await f.evidence(started.run)).snapshot.state, 'running');
  assert.deepEqual(blocks(changed.stdout, 'MESSAGE'), [input]);
  assert.deepEqual((await started.inputs(1)).map((message) => message.text), [input]);
  const pending = await f.command(['read', '--run', started.run]);
  assert.equal(pending.code, 0); assert.equal(field(pending.stdout, 'state'), 'running');
  assert.equal((await started.observed()).request.run.deadlineAt, null);
  await started.finish(); await f.waitTerminal(started.run);
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read'); assert.equal(field(result.stdout, 'state'), 'completed');
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
  t.diagnostic('Simulated caller_wait_ms=600000 worker_elapsed_ms=1800001; native elapsed qualification is separate.');
});

const longRunSetting = process.env.AW_SUBAGENT_LONG_RUN_MS;
const longRunMilliseconds = longRunSetting === undefined ? null : Number(longRunSetting);
const validLongRun = Number.isSafeInteger(longRunMilliseconds) && longRunMilliseconds > 1800000 && longRunMilliseconds <= 86400000;

// Test Value Gate: the removed 30-minute default deadline requires native elapsed
// time evidence. This opt-in qualification leaves the real worker idle beyond that
// boundary, then verifies the same run can receive input and return its result.
test('long-running default run stays open beyond 30 minutes', {
  skip: longRunSetting === undefined ? 'Set AW_SUBAGENT_LONG_RUN_MS above 1800000 to run native long-duration qualification.' : false,
  timeout: (validLongRun ? longRunMilliseconds : 0) + (windows ? 360000 : 90000),
}, async (t) => {
  assert.ok(validLongRun && /^\d+$/.test(longRunSetting), 'AW_SUBAGENT_LONG_RUN_MS must be an integer from 1800001 through 86400000.');
  const f = await fixture(t);
  const started = await f.run({ echo: true,
    backendLifetimeMs: longRunMilliseconds + (windows ? 300000 : 60000),
    adapterLifetimeMs: longRunMilliseconds + (windows ? 305000 : 65000) });
  await f.initialized(started);
  assert.equal((await started.observed()).request.communication, true);
  assert.equal((await started.observed()).request.run.deadlineAt, null);
  const began = performance.now();
  while (performance.now() - began < longRunMilliseconds) {
    await sleep(Math.min(60000, longRunMilliseconds - (performance.now() - began)));
    t.diagnostic(`Long-run qualification elapsed_ms=${Math.floor(performance.now() - began)}.`);
  }
  const elapsedMilliseconds = performance.now() - began;
  assert.ok(elapsedMilliseconds >= longRunMilliseconds);
  const input = 'Input after the former default deadline.\r\n保留同一次任务。\n';
  const sent = await f.command(['send', '--run', started.run, '--text', input]);
  successful(sent, 'send'); assert.equal(field(sent.stdout, 'delivery'), 'queued');
  const changed = await f.command(['wait', '--run', started.run, '--since', '0']);
  successful(changed, 'wait');
  assert.equal(field(changed.stdout, 'state'), 'running'); assert.deepEqual(blocks(changed.stdout, 'MESSAGE'), [input]);
  const stillRunning = await f.command(['read', '--run', started.run]);
  assert.equal(stillRunning.code, 0); assert.equal(field(stillRunning.stdout, 'state'), 'running');
  assert.deepEqual((await started.inputs(1)).map((message) => message.text), [input]);
  await started.finish(); await f.waitTerminal(started.run);
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read'); assert.equal(field(result.stdout, 'state'), 'completed');
  assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Complete final answer.']);
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
  t.diagnostic(`AW_SUBAGENT_LONG_RUN ${JSON.stringify({ requestedMs: longRunMilliseconds, elapsedMs: Math.floor(elapsedMilliseconds), state: 'completed', generations: 1 })}`);
});

// Test Value Gate: recovery asks the installed adapter for the bound turn once,
// preserves the draft and stop gate, and does not generate again.
test('read recover binds one exact turn and preserves independent local stop evidence', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({ recovery: true, resume: true, turnId: 'turn-B', drafts: ['Saved draft B.'], recoveryText: 'Exact answer B.\n' });
  await f.initialized(run);
  const { directory, meta } = await f.evidence(run.run);
  await eventually(async () => await fs.readFile(path.join(directory, 'draft.md'), 'utf8') === 'Saved draft B.', 'durable draft');
  const args = ['read', '--run', run.run, '--recover', '--json'];
  const live = await f.command(args, { env: run.env });
  assert.equal(live.code, 1);
  assert.equal(JSON.parse(live.stdout).error.code, 'recoveryWorkerAlive');
  process.kill(meta.worker.pid, 'SIGKILL');
  await eventually(() => {
    try { process.kill(meta.worker.pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  }, 'worker exit before recovery');
  const recovered = await f.command(args, { env: run.env });
  assert.equal(recovered.code, 0, recovered.stdout + recovered.stderr);
  const data = JSON.parse(recovered.stdout);
  assert.equal(data.state, 'unknown');
  assert.equal(data.answer, 'complete');
  assert.equal(data.source, 'recovered');
  assert.equal(data.recovery_status, 'recovered');
  assert.equal(data.local_stopped, false);
  assert.equal(data.text, 'Exact answer B.\n');
  assert.equal(await fs.readFile(path.join(directory, 'draft.md'), 'utf8'), 'Saved draft B.');
  await assert.rejects(fs.stat(path.join(directory, 'answer.md')), { code: 'ENOENT' });
  const repeat = JSON.parse((await f.command(args, { env: run.env })).stdout);
  assert.deepEqual(repeat, data);
  const requests = (await fs.readFile(path.join(run.runDirectory, 'recoveries.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].type, 'recover');
  assert.deepEqual(requests[0].binding, { sessionId: 'fixture-session', turnId: 'turn-B' });
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
  const resume = await f.resume(run, 'Do not continue without stop proof.');
  assert.equal(field(resume.stderr, 'code'), 'localStopUnconfirmed');
});

test('recover refuses an ambiguous or unsupported turn and preserves its draft', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  for (const [scenario, expected] of [
    [{ recovery: true, turnId: 'turn-B', recoveryTurn: 'turn-A' }, 'recoveryAmbiguous'],
    [{ recovery: true, recoveryStatus: 'not_found' }, 'recoveryNotFound'],
    [{ recovery: true, recoveryStatus: 'incomplete' }, 'recoveryFailed'],
    [{ recovery: false }, 'recoveryUnsupported'],
  ]) {
    const run = await f.run({ ...scenario, drafts: ['Keep this draft.'], skipAnswer: true, state: 'failed', finishImmediately: true });
    const finished = await f.stopped(run.run);
    const rejected = await f.command(['read', '--run', run.run, '--recover', '--json'], { env: run.env });
    assert.equal(rejected.code, 1, rejected.stdout + rejected.stderr);
    assert.equal(JSON.parse(rejected.stdout).error.code, expected);
    assert.equal(await fs.readFile(path.join(finished.directory, 'draft.md'), 'utf8'), 'Keep this draft.');
    await assert.rejects(fs.stat(path.join(finished.directory, 'recovered.md')), { code: 'ENOENT' });
    assert.equal((await f.evidence(run.run)).meta.localTreeStopped, true);
  }
});

test('an answer survives worker loss and recover bypasses the backend with a complete file', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const answer = 'Durable before worker exit.\n';
  const run = await f.run({ answerGate: true, finalText: answer, finishImmediately: true });
  await f.initialized(run);
  const { directory, meta } = await f.evidence(run.run);
  await eventually(async () => await fs.readFile(path.join(directory, 'answer.md'), 'utf8') === answer, 'durable answer');
  const read = () => f.command(['read', '--run', run.run, '--recover', '--json'], { env: run.env });
  assert.equal(JSON.parse((await read()).stdout).recovery_status, 'already_complete');
  process.kill(meta.worker.pid, 'SIGKILL');
  await eventually(() => {
    try { process.kill(meta.worker.pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  }, 'worker exit after answer');
  const result = await read();
  assert.equal(result.code, 0);
  const data = JSON.parse(result.stdout);
  assert.equal(data.state, 'unknown');
  assert.equal(data.code, 'workerLost');
  assert.equal(data.answer, 'complete');
  assert.equal(data.source, 'live');
  assert.equal(data.recovery_status, 'already_complete');
  assert.equal(data.text, answer);
  await assert.rejects(fs.stat(path.join(run.runDirectory, 'recoveries.jsonl')), { code: 'ENOENT' });
});

// Test Value Gate: terminal partial text must stay a draft and leave the
// exact-turn recovery path open, even when a run requested a mirror.
test('non-completed result text remains a draft and permits recovery', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  for (const state of ['failed', 'cancelled', 'unknown']) {
    const output = path.join(f.workspace, state + '.md');
    const run = await f.run({
      state, skipAnswer: true, resultText: 'Partial backend text.', recovery: true, finishImmediately: state !== 'cancelled',
    }, { extra: ['--output-file', output] });
    await f.initialized(run);
    if (state === 'cancelled') successful(await f.command(['stop', '--run', run.run]), 'stop');
    const { directory } = await f.stopped(run.run);
    const read = await f.command(['read', '--run', run.run, '--json']);
    successful(read, 'read');
    assert.equal(field(read.stdout, 'state'), state);
    assert.equal(field(read.stdout, 'answer'), 'draft');
    assert.equal(await fs.readFile(path.join(directory, 'draft.md'), 'utf8'), 'Partial backend text.');
    await assert.rejects(fs.lstat(path.join(directory, 'answer.md')), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(output), { code: 'ENOENT' });
    const recovered = await f.command(['read', '--run', run.run, '--recover', '--json'], { env: run.env });
    successful(recovered, 'read');
    assert.equal(field(recovered.stdout, 'recovery_status'), 'recovered');
    assert.equal(field(recovered.stdout, 'source'), 'recovered');
  }
});

// Test Value Gate: a crash during a new turn must expose that turn's draft and
// recover its exact backend answer. Unbound submitted input must also clear stale text.
for (const bound of [true, false]) test(`a new interactive turn supersedes stale answer evidence (bound=${bound})`, { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({
    recovery: true, turnId: 'turn-1', recoveryTurn: 'turn-2',
    initialTurnFrames: [{ type: 'answer', text: 'First turn.', turnId: 'turn-1' }],
    beforeDelivery: bound ? [{ type: 'binding', turnId: 'turn-2' }] : [],
    afterDelivery: [{ type: 'draft', text: 'Second turn draft.' }],
  });
  await f.initialized(run);
  const { directory, meta } = await f.evidence(run.run);
  await eventually(async () => await fs.readFile(path.join(directory, 'answer.md'), 'utf8') === 'First turn.', 'first answer');
  successful(await f.command(['send', '--run', run.run, '--text', 'Continue.']), 'send');
  await eventually(async () => await fs.readFile(path.join(directory, 'draft.md'), 'utf8') === 'Second turn draft.', 'second turn draft');
  process.kill(meta.worker.pid, 'SIGKILL');
  const read = await f.command(['read', '--run', run.run, '--json']);
  successful(read, 'read');
  assert.equal(field(read.stdout, 'answer'), 'draft');
  assert.equal(field(read.stdout, 'text'), 'Second turn draft.');
  if (bound) {
    const recovered = await f.command(['read', '--run', run.run, '--recover', '--json'], { env: run.env });
    successful(recovered, 'read');
    assert.equal(field(recovered.stdout, 'source'), 'recovered');
    assert.equal(field(recovered.stdout, 'recovery_status'), 'recovered');
    const frame = JSON.parse((await fs.readFile(path.join(run.runDirectory, 'recoveries.jsonl'), 'utf8')).trim());
    assert.equal(frame.binding.turnId, 'turn-2');
  } else {
    const binding = JSON.parse(await fs.readFile(path.join(directory, 'binding.json'), 'utf8'));
    assert.equal(binding.turnId, undefined);
    const recovered = await f.command(['read', '--run', run.run, '--recover', '--json'], { env: run.env });
    assert.equal(recovered.code, 1);
    assert.equal(JSON.parse(recovered.stdout).error.code, 'recoveryAmbiguous');
  }
});

// Test Value Gate: if Codex accepts turn-2 and exits cleanly without turn/completed,
// neither the adapter nor worker may republish turn-1 as a completed turn-2 answer.
test('Codex second turn exit without turn/completed never republishes turn-1 answer', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const codex = await adapterFixture(t, 'codex', 'second turn drops before terminal');
  const environment = await configureParentCodex(f, codex);
  const run = await f.run({}, { env: environment });
  successful(run, 'run');
  const { directory } = await f.evidence(run.run);
  await eventually(async () => JSON.parse(await fs.readFile(path.join(directory, 'binding.json'), 'utf8')).turnId === 'turn-1', 'turn-1 binding');
  successful(await f.command(['send', '--run', run.run, '--text', 'Start second turn.']), 'send');
  await f.stopped(run.run);
  const read = await f.command(['read', '--run', run.run, '--json']);
  successful(read, 'read');
  const data = JSON.parse(read.stdout);
  assert.equal(data.state, 'unknown');
  assert.equal(data.answer, 'missing');
  assert.equal(data.text, undefined);
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'binding.json'), 'utf8')).turnId, 'turn-2');
  await assert.rejects(fs.lstat(path.join(directory, 'answer.md')), { code: 'ENOENT' });
});

// Test Value Gate: switching to turn-2 when turn-1 only wrote a draft must clear
// turn-1 draft before binding turn-2 so readers never mix turn-1 draft with turn-2.
test('new turn binding clears prior draft before publishing the new turn identity', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({
    recovery: true, turnId: 'turn-1',
    initialTurnFrames: [{ type: 'draft', text: 'First turn draft.' }],
    beforeDelivery: [{ type: 'binding', turnId: 'turn-2' }],
  });
  await f.initialized(run);
  const { directory, meta } = await f.evidence(run.run);
  await eventually(async () => await fs.readFile(path.join(directory, 'draft.md'), 'utf8') === 'First turn draft.', 'turn-1 draft');
  successful(await f.command(['send', '--run', run.run, '--text', 'Move to turn 2.']), 'send');
  await eventually(async () => JSON.parse(await fs.readFile(path.join(directory, 'binding.json'), 'utf8')).turnId === 'turn-2', 'turn-2 binding');
  process.kill(meta.worker.pid, 'SIGKILL');
  const read = await f.command(['read', '--run', run.run, '--json']);
  successful(read, 'read');
  const data = JSON.parse(read.stdout);
  assert.equal(data.answer, 'missing');
  assert.equal(data.text, undefined);
});

// Test Value Gate: abort the public recovery operation while its real POSIX
// adapter, app-server and grandchild are live, then prove each PID is gone.
test('aborting Codex recovery reaps the adapter and backend tree on POSIX', { timeout: testTimeoutMs, skip: windows }, async (t) => {
  const f = await fixture(t);
  const codex = await adapterFixture(t, 'codex', 'no terminal');
  const environment = await configureParentCodex(f, codex);
  const run = await f.run({}, { env: environment });
  successful(run, 'run');
  await f.stopped(run.run);
  const controller = new AbortController();
  let pids = [];
  const alive = (pid) => {
    try { process.kill(pid, 0); return true; }
    catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  };
  const recovery = executeCommand(parseCommand(['read', '--run', run.run, '--recover']), {
    homeRoot: f.homeRoot, callerCwd: f.workspace, signal: controller.signal,
    readCommandRuntimeConfig: async () => f.snapshot,
    environment: { ...environment, FIXTURE_CASE: 'recovery stalls' },
  });
  void recovery.catch(() => {});
  try {
    pids = await eventually(async () => (await codex.captured()).find(({ recoveryPids }) => recoveryPids)?.recoveryPids, 'stalled recovery tree');
    assert.equal(pids.length, 3);
    assert.ok(pids.every(alive));
    controller.abort();
    await assert.rejects(recovery, { code: 'recoveryFailed' });
    await eventually(() => pids.every((pid) => !alive(pid)), 'all three recovery processes to exit', 2000);
  } finally {
    controller.abort();
    await recovery.catch(() => {});
    for (const pid of pids.toReversed()) {
      try { process.kill(pid, 'SIGKILL'); }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
  }
});

// Test Value Gate: crashing worker.mjs immediately after unlinking answer.md during
// Turn 1 -> Turn 2 superseding (both bound binding(turnId=turn-2) and unbound delivery)
// must never leave stale binding.json.turnId="turn-1" for read --recover to resurrect.
for (const bound of [true, false]) test(`worker crash right after unlinking superseded answer never recovers stale turn-1 (bound=${bound})`, { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const preload = path.join(f.directory, `crash-after-unlink-${bound}.mjs`);
  await fs.writeFile(preload, `
import fs from 'node:fs/promises';
import path from 'node:path';
if (path.basename(process.argv[1] ?? '') === 'worker.mjs') {
  const unlink = fs.unlink;
  fs.unlink = async (target, ...args) => {
    const result = await unlink(target, ...args);
    if (path.basename(String(target)) === 'answer.md') process.exit(137);
    return result;
  };
}
`);
  const run = await f.run({
    recovery: true, turnId: 'turn-1', recoveryTurn: 'turn-1',
    recoveryText: 'Superseded turn-1 answer.',
    initialTurnFrames: [{ type: 'answer', text: 'First turn.', turnId: 'turn-1' }],
    beforeDelivery: bound ? [{ type: 'binding', turnId: 'turn-2' }] : [],
  }, { env: { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } });
  await f.initialized(run);
  const { directory, meta } = await f.evidence(run.run);
  await eventually(async () => await fs.readFile(path.join(directory, 'answer.md'), 'utf8') === 'First turn.', 'first answer');
  successful(await f.command(['send', '--run', run.run, '--text', 'Supersede turn 1.']), 'send');
  await eventually(() => {
    try { process.kill(meta.worker.pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
  }, 'worker crash right after unlinking answer.md');

  try {
    await assert.rejects(fs.lstat(path.join(directory, 'answer.md')), { code: 'ENOENT' });
    const binding = JSON.parse(await fs.readFile(path.join(directory, 'binding.json'), 'utf8'));
    assert.equal(binding.turnId, undefined, 'Superseded turn-1 binding must be cleared before answer.md is unlinked.');
    const recovered = await f.command(['read', '--run', run.run, '--recover', '--json'], { env: run.env });
    assert.equal(recovered.code, 1, recovered.stdout + recovered.stderr);
    assert.equal(JSON.parse(recovered.stdout).error.code, 'recoveryAmbiguous');
    await assert.rejects(fs.lstat(path.join(directory, 'recovered.md')), { code: 'ENOENT' });
  } finally {
    await f.command(['stop', '--run', run.run]);
  }
});
