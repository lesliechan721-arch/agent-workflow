import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fixture as adapterFixture, configureParentCodex } from './fixtures/adapter-v8.mjs';
import { fixture, eventually, testTimeoutMs, blocks, field, successful } from './fixtures/subagent-integration.mjs';

// Test Value Gate: both CLI readers replay the same durable events and expose
// a cursor that skips only the events the caller has already seen.
test('wait and read replay interactive events without deleting them', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const messages = ['First process message.\n', '中文\r\nsecond'];
  const run = await f.run({ messages, finalText: 'Complete.\n' });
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
  const run = await f.run({ scratchText: 'Private adapter data.', messages: ['Kept message.'] });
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
  const run = await f.run({ finishImmediately: true, finalText: answer, messages: ['Only an event.'] });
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
  const run = await f.run({ messages: ['Read after a closed pipe.'], finishImmediately: true });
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

// Test Value Gate: an answer within the backend limit can grow beyond it after
// redaction. Completion and a full export must preserve all sanitized bytes.
for (const source of ['envFrom', 'AUTH']) test(`redaction-expanded answers complete and export in full (${source})`, { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const codex = await adapterFixture(t, 'codex');
  const environment = await configureParentCodex(f, codex, source === 'envFrom' ? { envFrom: { SERVICE_DATA: 'SOURCE' } } : {});
  const secret = 'Q7z';
  const count = 450000;
  const tail = '\nEND OF REPORT.\n';
  const answerFile = path.join(f.directory, 'backend-answer.md');
  await fs.writeFile(answerFile, (secret + ' ').repeat(count) + tail);
  const run = await f.run({}, {
    extra: ['--wait-ms', '600000', '--json'],
    env: { ...environment, FIXTURE_ANSWER_FILE: answerFile, ...(source === 'envFrom' ? { SOURCE: secret } : { FIXTURE_AUTH: secret }) },
  });
  successful(run, 'run');
  const result = JSON.parse(run.stdout);
  assert.equal(result.state, 'completed');
  assert.equal(result.answer, 'complete');
  const expected = Buffer.from('[redacted] '.repeat(count) + tail);
  assert.equal(result.bytes, expected.length);
  const output = path.join(f.workspace, 'expanded.md');
  const exported = await f.command(['read', '--run', run.run, '--output-file', output, '--json']);
  successful(exported, 'read');
  const actual = await fs.readFile(output);
  assert.equal(actual.length, expected.length);
  assert.ok(actual.equals(expected), 'exported bytes must include the redacted answer and its tail');
});

// Test Value Gate: text paging only replays the message history on request,
// while the ordinary read still exposes events and a replay cursor.
test('text slices replay events only with an explicit cursor', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({ messages: ['One queued event.'], finishImmediately: true });
  await f.initialized(run);
  await f.stopped(run.run);
  for (const [flags, expectsEvents] of [[['--offset', '0', '--limit', '16'], false],
    [['--offset', '0', '--limit', '16', '--since', '0'], true], [[], true]]) {
    const read = await f.command(['read', '--run', run.run, '--json', ...flags]);
    successful(read, 'read');
    const data = JSON.parse(read.stdout);
    assert.deepEqual(data.events?.map(({ text }) => text), expectsEvents ? ['One queued event.'] : undefined);
    assert.equal(data.next_since, expectsEvents ? 1 : undefined);
  }
});

// Test Value Gate: a send racing terminal publication must remain visible
// with its actual delivery uncertainty and survive repeated read-only reports.
test('terminal reads report late queued and writing inputs without consuming them', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({ finishImmediately: true });
  await f.initialized(run);
  const { directory } = await f.stopped(run.run);
  const queued = { id: 'a'.repeat(32), text: 'Late queued input.', phase: 'queued' };
  const writing = { id: 'b'.repeat(32), text: 'Late writing input.', phase: 'writing' };
  const gap = { id: 'c'.repeat(32), text: 'Previously finalized input.', status: 'unknown', code: 'inputDeliveryUnknown' };
  const files = [
    ['outbox/01.json', queued],
    ['outbox/02.json', { ...queued, id: gap.id, text: gap.text }],
    ['gaps/02.json', gap],
    ['outbox/03.json', writing],
  ];
  for (const [name, record] of files) await fs.writeFile(path.join(directory, name), JSON.stringify(record));
  const args = ['read', '--run', run.run];
  const read = await f.command([...args, '--json']);
  successful(read, 'read');
  assert.deepEqual(JSON.parse(read.stdout).gaps, [
    { id: queued.id, text: queued.text, status: 'notSubmitted', code: 'runClosed' },
    gap,
    { id: writing.id, text: writing.text, status: 'unknown', code: 'inputDeliveryUnknown' },
  ]);
  const plain = await f.command(args);
  successful(plain, 'read');
  assert.deepEqual(blocks(plain.stdout, 'INPUT'), [queued.text, gap.text, writing.text]);
  for (const [name, record] of files) assert.equal(await fs.readFile(path.join(directory, name), 'utf8'), JSON.stringify(record));
});

// Test Value Gate: an older submission that completed most recently must rise
// to the top of the list with its actual completion timestamp.
test('list orders completed work by terminal activity', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const earlier = await f.run();
  await f.initialized(earlier);
  const later = await f.run({ finishImmediately: true });
  await f.initialized(later);
  await f.stopped(later.run);
  await earlier.finish();
  const { meta } = await f.stopped(earlier.run);
  const listed = await f.command(['list', '--json']);
  assert.equal(listed.code, 0);
  const { runs } = JSON.parse(listed.stdout);
  assert.deepEqual(runs.map(({ run }) => run), [earlier.run, later.run]);
  assert.ok(runs[0].updated_at >= meta.terminalAt);
});

// Test Value Gate: the backend may select a model even when no override was
// submitted, and that observed model belongs in the public run list.
test('list exposes the backend-reported model without an override', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({ finishImmediately: true, finalModel: 'backend-selected-model' });
  await f.initialized(run);
  await f.stopped(run.run);
  const listed = await f.command(['list', '--json']);
  assert.equal(listed.code, 0);
  assert.equal(JSON.parse(listed.stdout).runs[0].model, 'backend-selected-model');
});

// Test Value Gate: after explicit stop clears a crashed run's remaining tree,
// list must use current ownership evidence instead of the older final record.
test('list reflects tree cleanup after a crashed run is stopped', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.initialized(run);
  const { meta } = await f.evidence(run.run);
  process.kill(meta.worker.pid, 'SIGKILL');
  const reports = await f.waitTerminal(run.run);
  assert.equal(field(reports.at(-1).stdout, 'code'), 'workerLost');
  assert.equal(field(reports.at(-1).stdout, 'local_stopped'), 'false');
  const stopped = await f.command(['stop', '--run', run.run, '--json']);
  successful(stopped, 'stop');
  assert.equal((await f.evidence(run.run)).meta.localTreeStopped, true);
  const listed = await f.command(['list', '--json']);
  assert.equal(listed.code, 0);
  assert.equal(JSON.parse(listed.stdout).runs[0].local_stopped, true);
});

// Test Value Gate: the run and read export entry points accept ordinary parent
// aliases and reject occupied or linked final paths without modifying them.
test('exports resolve linked parents and reject final symbolic links', { timeout: testTimeoutMs, skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const alias = path.join(f.directory, 'workspace-alias');
  await fs.symlink(f.workspace, alias);
  const temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-export-alias-'));
  t.after(() => fs.rm(temporary, { recursive: true, force: true }));
  for (const [index, parent, relative] of [[0, alias, false], [1, temporary, false], [2, alias, true]]) {
    const mirror = `mirror-${index}.md`;
    const saved = `read-${index}.md`;
    const output = (name) => relative ? './' + name : path.join(parent, name);
    const run = await f.run({ finishImmediately: true }, {
      cwd: parent, extra: ['--output-file', output(mirror), '--wait-ms', '600000', '--json'],
    });
    successful(run, 'run');
    const canonical = await fs.realpath(parent);
    assert.equal(field(run.stdout, 'exported'), path.join(canonical, mirror));
    const exported = await f.command(['read', '--run', run.run, '--output-file', output(saved), '--json'], { cwd: parent });
    successful(exported, 'read');
    assert.equal(field(exported.stdout, 'exported'), path.join(canonical, saved));
    for (const name of [mirror, saved]) assert.equal(await fs.readFile(path.join(parent, name), 'utf8'), 'Complete final answer.');
    await f.stopped(run.run);
  }
  const existing = path.join(f.workspace, 'existing.md');
  const missing = path.join(f.workspace, 'missing.md');
  const live = path.join(f.workspace, 'live-link.md');
  const dangling = path.join(f.workspace, 'dangling-link.md');
  await fs.writeFile(existing, 'Keep this.');
  await fs.symlink(existing, live);
  await fs.symlink(missing, dangling);
  const prior = await f.run({ finishImmediately: true });
  await f.initialized(prior);
  await f.stopped(prior.run);
  for (const [output, code] of [[live, 'outputFileInvalid'], [dangling, 'outputFileInvalid'],
    [missing + '/', 'outputFileInvalid'], [existing, 'outputFileExists']]) {
    const run = await f.run({}, { extra: ['--output-file', output, '--json'] });
    const read = await f.command(['read', '--run', prior.run, '--output-file', output, '--json']);
    for (const response of [run, read]) {
      assert.equal(response.code, code === 'outputFileInvalid' ? 2 : 1);
      assert.equal(field(response.stdout, 'code'), code);
    }
  }
  assert.equal(await fs.readFile(existing, 'utf8'), 'Keep this.');
  assert.equal(await fs.readlink(live), existing);
  assert.equal(await fs.readlink(dangling), missing);
  await assert.rejects(fs.lstat(missing), { code: 'ENOENT' });
});

// Test Value Gate: wait-any with an unavailable handle must return promptly
// with an error status while the other handle is still running.
test('wait any reports a handle error before the timeout', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run();
  await f.initialized(run);
  const missing = 'aw8-' + 'z'.repeat(11) + '-' + 'z'.repeat(22);
  const timeoutMs = 10000;
  const waited = await f.command(['wait', '--run', run.run, '--run', missing, '--mode', 'any', '--timeout-ms', String(timeoutMs), '--json']);
  assert.equal(waited.code, 1);
  assert.ok(waited.elapsedMs < timeoutMs, 'wait should end on the handle error');
  const data = JSON.parse(waited.stdout);
  assert.equal(data.status, 'error');
  assert.equal(data.runs[0].state, 'running');
  assert.equal(data.runs[1].code, 'runUnavailable');

  const singleMissing = await f.command(['wait', '--run', missing, '--timeout-ms', '0', '--json']);
  assert.equal(singleMissing.code, 1);
  assert.equal(JSON.parse(singleMissing.stdout).status, 'error');

  await run.finish();
  await f.stopped(run.run);
  const allMixed = await f.command(['wait', '--run', run.run, '--run', missing, '--mode', 'all', '--timeout-ms', '0', '--json']);
  assert.equal(allMixed.code, 1);
  assert.equal(JSON.parse(allMixed.stdout).status, 'error');
});

test('blocking runs collect expired answers and standalone wait leaves them on disk', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  f.snapshot.values.subagentRetentionHours = 0;
  await f.save();
  const clock = await f.clock(['worker', 'run'], { now: Date.now() - 2 * 60 * 60 * 1000 });
  const expired = await f.run({ finishImmediately: true }, { env: clock.environment, extra: ['--wait-ms', '600000'] });
  successful(expired, 'run');
  const { directory } = await f.stopped(expired.run);
  const answer = path.join(directory, 'answer.md');

  f.snapshot.values.subagentRetentionHours = 1;
  await f.save();
  const waited = await f.command(['wait', '--run', expired.run, '--timeout-ms', '0', '--json']);
  assert.equal(waited.code, 1);
  assert.equal(JSON.parse(waited.stdout).runs[0].code, 'runExpired');
  await fs.access(answer);

  const next = await f.run({ finishImmediately: true }, { extra: ['--wait-ms', '600000'] });
  successful(next, 'run');
  const kept = await f.stopped(next.run);
  await eventually(() => fs.access(answer).then(() => false, (error) => error.code === 'ENOENT'), 'expired answer removed');
  await fs.access(path.join(kept.directory, 'answer.md'));
});

// Test Value Gate: a failed generation with no usable text must remain
// answer=missing, including when an external adapter sends a whitespace frame.
for (const backend of ['codex', 'managed fixture']) test(`blank draft leaves no saved answer (${backend})`, { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const env = backend === 'codex'
    ? await configureParentCodex(f, await adapterFixture(t, 'codex', 'empty failed turn'))
    : {};
  const run = await f.run({ state: 'failed', skipAnswer: true, drafts: [' \r\n\t'], finishImmediately: true }, { env });
  successful(run, 'run');
  const { directory } = await f.stopped(run.run);
  const read = await f.command(['read', '--run', run.run, '--json']);
  successful(read, 'read');
  const data = JSON.parse(read.stdout);
  assert.equal(data.state, 'failed');
  assert.equal(data.answer, 'missing');
  assert.equal(data.bytes, 0);
  await assert.rejects(fs.lstat(path.join(directory, 'draft.md')), { code: 'ENOENT' });
});

// Test Value Gate: a single-handle wait before terminal completion must not
// inline partial draft.md text, while explicit read and terminal wait keep their
// documented inline behavior.
test('wait does not inline draft text before a run reaches a terminal state', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = await f.run({ drafts: ['Partial draft only.'], finalText: 'Final answer.' });
  await f.initialized(run);
  const { directory } = await f.evidence(run.run);
  await eventually(() => fs.stat(path.join(directory, 'draft.md')), 'saved draft.md');
  const waited = await f.command(['wait', '--run', run.run, '--timeout-ms', '0', '--json']);
  successful(waited, 'wait');
  const running = JSON.parse(waited.stdout);
  assert.equal(running.status, 'timeout');
  assert.equal(running.runs[0].state, 'running');
  assert.equal(running.runs[0].answer, 'draft');
  assert.equal(running.runs[0].text, undefined);
  assert.equal(running.runs[0].path, path.join(directory, 'draft.md'));
  assert.match(running.runs[0].read, /^read --run aw8-/);

  const drafted = await f.command(['read', '--run', run.run, '--json']);
  successful(drafted, 'read');
  assert.equal(JSON.parse(drafted.stdout).text, 'Partial draft only.');

  await run.finish();
  await f.stopped(run.run);
  const settled = await f.command(['wait', '--run', run.run, '--timeout-ms', '0', '--json']);
  successful(settled, 'wait');
  const final = JSON.parse(settled.stdout);
  assert.equal(final.status, 'settled');
  assert.equal(final.runs[0].answer, 'complete');
  assert.equal(final.runs[0].text, 'Final answer.');
});

// Test Value Gate: interrupting run --wait-ms 60000 with SIGTERM after worker launch
// must print the launched handle receipt before exiting 143 and keep the
// detached worker running for follow-up wait/read/stop.
test('run --wait-ms 60000 interrupted by SIGTERM prints the handle and leaves worker running', { timeout: testTimeoutMs, skip: process.platform === 'win32' }, async (t) => {
  const f = await fixture(t);
  const runDirectory = path.join(f.directory, 'sigterm-wait');
  await fs.mkdir(runDirectory);
  const scenarioFile = path.join(runDirectory, 'scenario.json');
  await fs.writeFile(scenarioFile, JSON.stringify({ finalText: 'Finished after signal.' }));
  const child = spawn(process.execPath, [
    path.join(f.installed, 'scripts', 'subagent.mjs'),
    'run', '--executor', 'fixture', '--workspace', f.workspace,
    '--prompt', 'Long running task.', '--wait-ms', '60000', '--json',
  ], {
    cwd: f.workspace,
    env: {
      ...f.environment, FIXTURE_AW_PLATFORM: 'codex',
      FIXTURE_SCENARIO_FILE: scenarioFile, FIXTURE_RUN_DIRECTORY: runDirectory, FIXTURE_GENERATIONS: f.generations,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const out = [];
  const err = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  let handle;
  try {
    await eventually(() => fs.stat(path.join(runDirectory, 'published.json')), 'detached worker running');
    child.kill('SIGTERM');
    const result = await exited;
    assert.equal(result.code, 143, Buffer.concat(err).toString('utf8'));
    const data = JSON.parse(Buffer.concat(out).toString('utf8'));
    handle = data.run;
    assert.match(handle ?? '', /^aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22}$/);
    assert.ok(['starting', 'running'].includes(data.state));

    const live = await f.command(['read', '--run', handle, '--json']);
    successful(live, 'read');
    assert.equal(JSON.parse(live.stdout).state, 'running');

    await fs.writeFile(path.join(runDirectory, 'finish'), '');
    const done = await f.command(['wait', '--run', handle, '--timeout-ms', '10000', '--json']);
    successful(done, 'wait');
    const settled = JSON.parse(done.stdout);
    assert.equal(settled.status, 'settled');
    assert.equal(settled.runs[0].text, 'Finished after signal.');
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    if (handle) await f.command(['stop', '--run', handle]).catch(() => {});
  }
});
