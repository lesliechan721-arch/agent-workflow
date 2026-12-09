import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { configureParentCodex, fixture, supported, testTimeoutMs, windows } from './fixtures/adapter-v8.mjs';
import { fileURLToPath } from 'node:url';
import { eventually, fixture as parentFixture, successful, testTimeoutMs as parentTimeoutMs } from './fixtures/subagent-integration.mjs';

for (const backend of ['codex', 'claude']) for (const scenario of ['no terminal', 'nonzero', 'diagnostic overflow']) test(`${backend}: ${scenario} cannot become completed`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, backend, scenario); const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result'); assert.equal(result.state, 'unknown');
  if (scenario === 'nonzero') assert.equal(result.backendExitCode, 7);
  if (scenario === 'diagnostic overflow') assert.equal(result.code, 'adapterDiagnosticTooLarge');
  assert.equal((await run.exit).code, 0);
});

// Test Value Gate: an actual backend rejection must stop before model input,
// without leaking its message or retrying a reduced configuration.
for (const scenario of ['initialize rejection', 'initialization failure']) test(`Codex: ${scenario} has no model input or retry`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex', scenario); const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result'); assert.equal(result.state, 'failed'); assert.equal(result.generationStarted, false);
  assert.equal(run.frames.some((frame) => frame.type === 'ready'), false); assert.equal((await run.exit).code, 0);
  const captured = await f.captured();
  assert.equal(captured.filter((value) => value.input?.method === 'turn/start').length, 0);
  assert.equal(captured.filter((value) => value.input?.method === 'initialize').length, 1);
  assert.equal(captured.filter((value) => value.input?.method === 'thread/start').length, scenario === 'initialize rejection' ? 0 : 1);
  assert.equal(JSON.stringify(run.frames).includes('SYNTHETIC_CONFIG_SECRET'), false);
});

test('Codex: native configuration warning is safe and does not enable strict validation', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex', 'configuration warning');
  f.request.args = ['-c', 'future_native_setting={nested="retained"}'];
  const run = f.start(); run.send(f.request);
  const ready = await run.waitFor('ready');
  assert(ready.diagnostics.some((entry) => entry.code === 'backendConfigWarning'));
  const result = await run.waitFor('result');
  assert.equal(result.state, 'completed');
  assert(result.diagnostics.some((entry) => entry.code === 'backendConfigWarning'));
  assert.equal((await run.exit).code, 0);
  const captured = await f.captured();
  assert.equal(captured[0].args.includes('--strict-config'), false);
  assert(captured[0].args.some((arg) => arg.startsWith('future_native_setting=')));
  assert.equal(JSON.stringify(run.frames).includes('SYNTHETIC_CONFIG_SECRET'), false);
});

test('Codex: configuration identity override fails before starting the backend', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex');
  f.request.args = ['-c', 'allow_symlinked_codex_home=true'];
  const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result');
  assert.equal(result.state, 'failed'); assert.equal(result.generationStarted, false);
  assert(result.diagnostics.some((entry) => entry.field === 'allow_symlinked_codex_home'));
  assert.equal(run.frames.some((frame) => frame.type === 'ready'), false);
  assert.equal((await run.exit).code, 0);
  await assert.rejects(fs.access(f.capture), { code: 'ENOENT' });
});

// The installed profile bundle has its own RuntimeError class. Diagnostics must
// carry controlled conversion reasons across that module boundary.
for (const [value, reason] of [['1979-05-27', /date and time precision/], ['-0.0', /negative floating-point zero/]]) test(`Codex: raw ${value} reports its safe conversion reason`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex');
  f.request.args = ['-c', `future={secret="SYNTHETIC_CONFIG_SECRET",value=${value}}`];
  const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result');
  assert.equal(result.state, 'failed'); assert.equal(result.generationStarted, false);
  const diagnostic = result.diagnostics.find((entry) => entry.code === 'profileConversionUnsupported');
  assert.equal(diagnostic?.field, 'args.config'); assert.match(diagnostic.message, reason);
  assert.equal(JSON.stringify(run.frames).includes('SYNTHETIC_CONFIG_SECRET'), false);
  assert.equal(JSON.stringify(run.frames).includes(value), false);
  assert.equal((await run.exit).code, 0);
  await assert.rejects(fs.access(f.capture), { code: 'ENOENT' });
});

test('Codex: approval requests cannot be silently granted', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex', 'approval'); const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result'); assert.equal(result.state, 'unknown'); assert.equal(result.code, 'backendApprovalRequired'); await run.exit;
  const values = await f.captured(); const response = values.find((value) => value.input?.id === 'approval-request')?.input;
  assert.ok(response?.error); assert.equal(Object.hasOwn(response, 'result'), false);
});


test('A connection without start cannot succeed or launch a backend', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t); const run = f.start(); run.child.stdin.end();
  const result = await run.exit; assert.equal(result.code, 1); assert.deepEqual(result.frames, []); assert.match(result.diagnostic, /protocolInvalid/);
  await assert.rejects(fs.access(f.capture), { code: 'ENOENT' });
});

// Test Value Gate: an older client must get a protocol failure from the actual
// adapter entry without starting a backend or inventing execution evidence.
test('installed adapter rejects the previous protocol version before negotiation', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const run = f.start();
  run.send({ ...f.request, protocolVersion: 7 });
  const response = await run.exit;
  assert.equal(response.code, 1);
  assert.match(response.diagnostic, /^protocolInvalid:/);
  assert.deepEqual(response.frames, []);
  await assert.rejects(fs.access(f.capture), { code: 'ENOENT' });
});

test('Claude rejects ACP configuration on both start and recovery', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'claude', 'success');
  const acp = { preset: 'custom', command: process.execPath, inspectMode: 'static' };
  const start = f.start();
  start.send({ ...f.request, acp });
  const result = await start.waitFor('result');
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'protocolInvalid');
  assert.equal(result.generationStarted, false);
  await start.exit;

  const recover = f.start({ detached: false });
  recover.child.stdin.end(JSON.stringify({
    protocolVersion: 8, type: 'recover', executor: 'fixture', workspace: f.workspace,
    args: [], binding: { sessionId: 'saved-session' }, acp,
  }) + '\n');
  const response = await recover.exit;
  assert.deepEqual(response.frames, [{ protocolVersion: 8, type: 'recovery', status: 'failed', code: 'recoveryFailed' }]);
  await assert.rejects(fs.access(f.capture), { code: 'ENOENT' });
});

// Test Value Gate: an empty backend delta must not publish a draft frame to
// any adapter protocol consumer, even when closing flushes pending output.
test('Codex does not emit a draft for an empty failed turn', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex', 'empty failed turn');
  const run = f.start();
  run.send(f.request);
  assert.equal((await run.waitFor('result')).state, 'failed');
  assert.equal((await run.exit).code, 0);
  assert.ok(!run.frames.some(({ type }) => type === 'draft'));
});

async function protocolBackend(backend) {
  if (process.argv.at(-1) === '--version') {
    console.log(backend === 'codex' ? 'codex-cli 0.153.0' : '1.4.12');
    return;
  }
  const { createInterface } = await import('node:readline');
  const { access } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { setTimeout: delay } = await import('node:timers/promises');
  const release = join(process.env.FIXTURE_RUN_DIRECTORY, 'finish');
  const failed = process.env.FIXTURE_PROTOCOL_CASE === 'partial failure';
  const first = 'First turn text.';
  const partial = 'Partial failure text.';
  const emit = (value) => process.stdout.write(JSON.stringify(value) + '\n');
  const codex = (method, params) => emit({ method, params: { threadId: 'fixture-session', ...params } });
  let turns = 0;
  const complete = (text) => {
    if (backend === 'codex') codex('turn/completed', { turn: { id: 'turn-1', status: failed ? 'failed' : 'completed', items: [
      { id: 'message', type: 'agentMessage', phase: 'final_answer', text },
    ] } });
    else if (backend === 'claude-code') emit({ type: 'result', subtype: failed ? 'error_during_execution' : 'success', is_error: failed, num_turns: 1, session_id: 'fixture-session', result: text });
  };
  setTimeout(() => process.exit(9), process.platform === 'win32' ? 90000 : 25000).unref();
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    const value = JSON.parse(line);
    const respond = (result) => emit({ id: value.id, result });
    if (backend === 'codex' && value.method !== 'turn/start') {
      if (value.method === 'thread/start') respond({ thread: { id: 'fixture-session' } });
      else if (value.method === 'turn/steer') {
        complete(first);
        emit({ id: value.id, error: { code: -32602, message: 'no active turn to steer' } });
      } else if (value.id !== undefined) respond({});
      continue;
    }
    if (backend === 'claude-code' && value.type !== 'user') continue;

    const turnId = `turn-${++turns}`;
    if (backend === 'codex') {
      respond({ turn: { id: turnId, status: 'inProgress' } });
      codex('turn/started', { turn: { id: turnId } });
    } else if (backend === 'claude-code') {
      if (turns === 1) emit({ type: 'system', subtype: 'init', session_id: 'fixture-session' });
      emit({ ...value, session_id: 'fixture-session' });
    }

    if (failed) { complete(partial); continue; }
    const delta = (text) => {
      if (backend === 'codex') codex('item/agentMessage/delta', { turnId, itemId: 'message', delta: text });
      else if (backend === 'claude-code') emit({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
    };
    if (turns === 2) {
      delta('');
      delta(' \r\n\t');
      // Let stdout flush, then end the backend without confirming this turn.
      await new Promise((resolve) => process.stdout.write('', resolve));
      process.exit(0);
    }
    delta(first);
    if (backend !== 'codex') {
      while (!await access(release).then(() => true, () => false)) await delay(10);
      complete(first);
    }
  }
}

async function protocolFixture(t, backend, command) {
  const f = await parentFixture(t);
  const builtIn = await fixture(t, backend === 'codex' ? 'codex' : 'claude');
  const env = backend === 'codex'
    ? await configureParentCodex(f, builtIn)
    : { PATH: builtIn.environment.PATH };
  if (backend !== 'codex') {
    f.snapshot.values.subagentCommands = [{
      key: 'fixture', adapter: backend,
    }];
    await f.save();
  }
  const [bin] = env.PATH.split(path.delimiter);
  let executable = path.join(bin, command);
  if (windows) {
    const pkg = backend === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code';
    const packageRoot = path.join(bin, 'node_modules', pkg);
    executable = path.join(packageRoot, 'backend.mjs');
  }
  await fs.writeFile(executable, `#!${process.execPath}\n(${protocolBackend.toString()})(${JSON.stringify(backend)}).catch((error) => { console.error(error); process.exitCode = 2; });\n`, { mode: 0o700 });
  return { f, env };
}

for (const [backend, command] of [['codex', 'codex'], ['claude-code', 'claude']]) {
  // Test Value Gate: each native failure carrying text must reach the worker
  // as a draft without creating an answer or touching the requested mirror.
  test(`${backend}: failed result text stays a draft`, { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
    const { f, env } = await protocolFixture(t, backend, command);
    const mirror = path.join(f.workspace, 'mirror.md');
    const run = await f.run({}, { env: { ...env, FIXTURE_PROTOCOL_CASE: 'partial failure' }, extra: ['--output-file', mirror] });
    successful(run, 'run');
    const { directory } = await f.stopped(run.run);
    const read = await f.command(['read', '--run', run.run, '--json']);
    successful(read, 'read');
    const result = JSON.parse(read.stdout);
    assert.equal(result.state, 'failed', read.stdout);
    assert.equal(result.code, 'backendFailed', read.stdout);
    assert.equal(result.answer, 'draft');
    assert.equal(await fs.readFile(path.join(directory, 'draft.md'), 'utf8'), 'Partial failure text.');
    await assert.rejects(fs.lstat(path.join(directory, 'answer.md')), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(mirror), { code: 'ENOENT' });
  });

  // Test Value Gate: once an accepted second turn produces only whitespace
  // and loses its backend, neither the old terminal nor its text may survive.
  test(`${backend}: blank second turn does not inherit the first turn`, { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
    const { f, env } = await protocolFixture(t, backend, command);
    const mirror = path.join(f.workspace, 'first-turn.md');
    const run = await f.run({}, { env, extra: ['--output-file', mirror] });
    successful(run, 'run');
    const { directory } = await f.evidence(run.run);
    const draft = path.join(directory, 'draft.md');
    await eventually(async () => await fs.readFile(draft, 'utf8') === 'First turn text.', 'first turn draft');
    successful(await f.command(['send', '--run', run.run, '--text', 'Begin a second turn.']), 'send');
    if (backend !== 'codex') await run.finish();
    await f.stopped(run.run);
    const read = await f.command(['read', '--run', run.run, '--json']);
    successful(read, 'read');
    const result = JSON.parse(read.stdout);
    assert.equal(result.state, 'unknown');
    assert.equal(result.code, 'serviceTerminalUnconfirmed');
    assert.equal(result.answer, 'missing');
    assert.equal(result.bytes, 0);
    assert.equal(result.text, undefined);
    assert.equal(await fs.readFile(mirror, 'utf8'), 'First turn text.');
    await assert.rejects(fs.lstat(draft), { code: 'ENOENT' });
    await assert.rejects(fs.lstat(path.join(directory, 'answer.md')), { code: 'ENOENT' });
  });
}


// Test Value Gate: the installed worker opens the built-in v8 ACP adapter
// directly and publishes the backend response without a managed command host.
test('installed ACP runs without a managed command host', { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
  const f = await parentFixture(t);
  f.snapshot.values.subagentCommands = [{
    key: 'fixture', adapter: 'acp', acpPreset: 'custom', acpCommand: process.execPath,
    args: [fileURLToPath(new URL('./fixtures/acp-agent.mjs', import.meta.url))], permissionMode: 'auto',
  }];
  await f.save();
  const trace = path.join(f.directory, 'acp.jsonl');
  const run = await f.run({}, { env: { AW_COMMAND_HOST: '', ACP_TEST_TRACE: trace, ACP_TEST_CASE: '{"autoMode":true}' } });
  successful(run, 'run');
  await f.stopped(run.run);
  const read = await f.command(['read', '--run', run.run, '--json']);
  successful(read, 'read');
  const { state, answer, text } = JSON.parse(read.stdout);
  assert.deepEqual({ state, answer, text }, { state: 'completed', answer: 'complete', text: 'first second' });
});
