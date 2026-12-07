import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixture, eventually, testTimeoutMs, blocks, field, successful } from './fixtures/subagent-integration.mjs';

// Test Value Gate: both CLI readers replay the same durable events and expose
// a cursor that skips only the events the caller has already seen.
test('wait and read replay interactive events without deleting them', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const messages = ['First process message.\n', '中文\r\nsecond'];
  const run = await f.run({ messages, finalText: 'Complete.\n' }, { extra: ['--interactive'] });
  await f.initialized(run);
  const { directory } = await f.evidence(run.run);
  await eventually(async () => (await fs.readdir(path.join(directory, 'events'))).length === 2, 'saved process events');
  const args = ['wait', '--run', run.run, '--since', '0', '--json'];
  const first = JSON.parse((await f.command(args)).stdout);
  const second = JSON.parse((await f.command(args)).stdout);
  assert.equal(first.status, 'events');
  assert.deepEqual(first.runs[0].events.map(({ text, seq }) => [seq, text]), [[1, messages[0]], [2, messages[1]]]);
  assert.deepEqual(second.runs[0].events, first.runs[0].events);
  assert.equal(first.runs[0].next_since, 2);
  const afterFirst = await f.command(['read', '--run', run.run, '--since', '1']);
  assert.deepEqual(blocks(afterFirst.stdout, 'MESSAGE'), [messages[1]]);
  await run.finish();
  await f.stopped(run.run);
  const fresh = await f.command(['read', '--run', run.run, '--since', '2']);
  assert.deepEqual(blocks(fresh.stdout, 'MESSAGE'), []);
  assert.deepEqual(blocks(fresh.stdout, 'FINAL'), ['Complete.\n']);
  assert.equal((await fs.readdir(path.join(directory, 'events'))).length, 2);
});

// Test Value Gate: scratch removal must preserve independent events and final
// files once the real owned process tree has exited.
test('stopped adapter scratch is deleted while events and final remain readable', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({ scratchText: 'Private adapter data.', messages: ['Kept message.'] }, { extra: ['--interactive'] });
  await f.initialized(run);
  const { scratchFile } = await run.observed();
  assert.equal(await fs.readFile(scratchFile, 'utf8'), 'Private adapter data.');
  await run.finish();
  const evidence = await f.stopped(run.run);
  await assert.rejects(fs.stat(scratchFile), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(evidence.directory, 'bridge')), { code: 'ENOENT' });
  const result = await f.command(['read', '--run', run.run]);
  successful(result, 'read');
  assert.deepEqual(blocks(result.stdout, 'MESSAGE'), ['Kept message.']);
  assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Complete final answer.']);
});

// Test Value Gate: large bodies remain exact and may be read page by page or
// exported exclusively, even when the caller cannot read the private run root.
test('large answers are file-first and export only the exact saved body', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const answer = 'A中😀Z\r\n' + '大'.repeat(15000) + '\n';
  const run = await f.run({ finishImmediately: true, finalText: answer, messages: ['Only an event.'] }, { extra: ['--interactive'] });
  await f.stopped(run.run);
  const ordinary = await f.command(['read', '--run', run.run, '--json']);
  assert.equal(ordinary.code, 0);
  const data = JSON.parse(ordinary.stdout);
  assert.equal(data.bytes, Buffer.byteLength(answer));
  assert.ok(path.isAbsolute(data.path));
  assert.equal(data.text, undefined);
  assert.equal(await fs.readFile(data.path, 'utf8'), answer);
  const page = await f.command(['read', '--run', run.run, '--offset', '0', '--limit', '6', '--json']);
  assert.equal(page.code, 0);
  assert.deepEqual(Object.fromEntries(Object.entries(JSON.parse(page.stdout)).filter(([key]) =>
    ['text', 'slice', 'next_offset', 'eof'].includes(key))), { text: 'A中', slice: '0..4', next_offset: 4, eof: false });
  const next = await f.command(['read', '--run', run.run, '--offset', '4', '--limit', '5']);
  assert.equal(field(next.stdout, 'slice'), '4..9');
  assert.deepEqual(blocks(next.stdout, 'FINAL'), ['😀Z']);
  const invalid = await f.command(['read', '--run', run.run, '--offset', '2', '--limit', '8', '--json']);
  assert.equal(invalid.code, 2);
  assert.equal(JSON.parse(invalid.stdout).error.code, 'offsetInvalid');
  const meta = JSON.parse((await f.command(['read', '--run', run.run, '--meta', '--json'])).stdout);
  assert.equal(meta.path, data.path);
  assert.equal(meta.text, undefined);
  const exported = await f.exportResult(run.run);
  assert.equal(exported.report, answer);
  const repeated = await f.command(['read', '--run', run.run, '--output-file', exported.target, '--json']);
  assert.equal(repeated.code, 1);
  assert.equal(JSON.parse(repeated.stdout).error.code, 'outputFileExists');
  assert.equal(await fs.readFile(exported.target, 'utf8'), answer);
  if (process.platform !== 'win32') assert.equal((await fs.stat(exported.target)).mode & 0o777, 0o600);
});

// Test Value Gate: losing the output pipe cannot erase process events.
test('read output pipe failure preserves events for a fresh request', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({ messages: ['Read after a closed pipe.'], finishImmediately: true }, { extra: ['--interactive'] });
  await f.stopped(run.run);
  const args = ['read', '--run', run.run, '--since', '0'];
  const broken = await f.command(args, { breakOutput: true });
  assert.equal(broken.code, 1);
  assert.equal(field(broken.stderr, 'code'), 'outputFailed');
  const retry = await f.command(args);
  successful(retry, 'read');
  assert.deepEqual(blocks(retry.stdout, 'MESSAGE'), ['Read after a closed pipe.']);
  assert.deepEqual(blocks(retry.stdout, 'FINAL'), ['Complete final answer.']);
});

test('list orders owned runs and filters by workspace, state and limit', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const completed = await f.run({ finishImmediately: true }, { extra: ['--name', 'completed-fixture', '--model', 'fixture-model'] });
  await f.stopped(completed.run);
  const running = await f.run();
  await f.initialized(running);
  const otherWorkspace = path.join(f.directory, 'other-workspace');
  await fs.mkdir(otherWorkspace);
  const other = await f.run({ finishImmediately: true }, { runWorkspace: otherWorkspace });
  await f.stopped(other.run);
  const foreign = await f.run({ finishImmediately: true }, { platform: 'pi' });
  await f.stopped(foreign.run);
  const damaged = await f.run({ finishImmediately: true });
  const damagedEvidence = await f.stopped(damaged.run);
  const currentFile = path.join(damagedEvidence.entryDirectory, 'current.json');
  const original = await fs.readFile(currentFile);
  await fs.writeFile(currentFile, '{broken');
  async function list(...flags) {
    const response = await f.command(['list', '--json', ...flags]);
    assert.equal(response.code, 0, response.stderr);
    return JSON.parse(response.stdout).runs;
  }
  try {
    const local = await list();
    assert.deepEqual(local.map(({ run, state }) => [run, state]), [[running.run, 'running'], [completed.run, 'completed']]);
    assert.equal(local[1].executor, 'fixture');
    assert.equal(local[1].model, 'fixture-model');
    assert.equal(local[1].name, 'completed-fixture');
    assert.equal(local[1].bytes, Buffer.byteLength('Complete final answer.'));
    assert.equal(await fs.readFile(local[1].path, 'utf8'), 'Complete final answer.');
    assert.deepEqual((await list('--all-workspaces', '--state', 'completed', '--limit', '1')).map(({ run }) => run), [other.run]);
    const all = await list('--all-workspaces');
    assert.deepEqual(all.map(({ run }) => run), [other.run, running.run, completed.run]);
    assert.ok(all.every(({ updated_at }, index) => index === 0 || updated_at <= all[index - 1].updated_at));
  } finally { await fs.writeFile(currentFile, original); }
});
