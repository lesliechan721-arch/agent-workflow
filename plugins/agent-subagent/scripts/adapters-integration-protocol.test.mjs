import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { configureParentCodex, fixture, supported, testTimeoutMs, windows } from './fixtures/adapter-v8.mjs';
import { createRequire } from 'node:module';
import { eventually, fixture as parentFixture, successful, testTimeoutMs as parentTimeoutMs } from './fixtures/subagent-integration.mjs';
import { LIMITS } from '../commands/scripts/runtime/contracts.mjs';

for (const backend of ['codex', 'claude']) for (const scenario of ['no terminal', 'nonzero', 'diagnostic overflow']) test(`${backend}: ${scenario} cannot become completed`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, backend, scenario); const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result'); assert.equal(result.state, 'unknown');
  if (scenario === 'nonzero') assert.equal(result.backendExitCode, 7);
  if (scenario === 'diagnostic overflow') assert.equal(result.code, 'adapterDiagnosticTooLarge');
  assert.equal((await run.exit).code, 0);
});

// Capture both app-server requests through the installed run and resume commands.
for (const codexServiceTier of [undefined, 'fast', 'ultrafast', 'flex', 'default', 'Custom-β']) {
  test(`Codex service tier on run and resume: ${codexServiceTier ?? 'omitted'}`, { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
    const parent = await parentFixture(t);
    const backend = await fixture(t, 'codex');
    const env = await configureParentCodex(parent, backend, codexServiceTier === undefined ? {} : { codexServiceTier });
    const first = await parent.run({}, { env });
    successful(first, 'run');
    await parent.stopped(first.run);
    parent.snapshot.values.subagentCommands[0].codexServiceTier = 'changed';
    await parent.save();
    const resumed = await parent.resume(first, 'Continue.', {}, { env });
    successful(resumed, 'run');
    await parent.stopped(resumed.run);
    const calls = (await backend.captured()).map(({ input }) => input)
      .filter((input) => ['thread/start', 'thread/resume'].includes(input?.method));
    assert.deepEqual(calls.map(({ method }) => method), ['thread/start', 'thread/resume']);
    for (const { params } of calls) {
      assert.equal(Object.hasOwn(params, 'serviceTier'), false);
      assert.equal(params.config.service_tier, codexServiceTier);
      assert.equal(params.config.features, undefined);
    }
  });
}

// Test Value Gate: an actual backend rejection must stop before model input,
// without leaking configuration values or retrying a reduced configuration.
for (const scenario of ['initialize rejection', 'initialization failure']) test(`Codex: ${scenario} has no model input or retry`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex', scenario); const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result'); assert.equal(result.state, 'failed'); assert.equal(result.generationStarted, false);
  assert.equal(result.code, 'backendRequestRejected');
  assert.match(result.message, /-32602/);
  if (scenario === 'initialization failure') assert.match(result.message, /invalid explicit configuration/);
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
  const { access, readFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { setTimeout: delay } = await import('node:timers/promises');
  const release = join(process.env.FIXTURE_RUN_DIRECTORY, 'finish');
  const failed = process.env.FIXTURE_PROTOCOL_CASE === 'partial failure';
  const { turnError, startError, firstTurnError } = JSON.parse(await readFile(process.env.FIXTURE_SCENARIO_FILE, 'utf8'));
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
        if (firstTurnError) codex('turn/completed', { turn: { id: 'turn-1', status: 'failed', error: firstTurnError, items: [] } });
        else complete(first);
        emit({ id: value.id, error: { code: -32602, message: 'no active turn to steer' } });
      } else if (value.id !== undefined) respond({});
      continue;
    }
    if (backend === 'claude-code' && value.type !== 'user') continue;

    const turnId = `turn-${++turns}`;
    if (backend === 'codex') {
      if (startError) { emit({ id: value.id, error: startError }); continue; }
      respond({ turn: { id: turnId, status: 'inProgress' } });
      codex('turn/started', { turn: { id: turnId } });
      if (turnError && (!firstTurnError || turns === 2)) {
        process.stderr.write('Private stderr details\n');
        codex('turn/completed', { turn: { id: turnId, status: 'failed', error: turnError, items: [] } });
        continue;
      }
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

// Test Value Gate: only safe, structured failure details should reach both
// persisted metadata and the public receipts, even when the backend exits 0.
test('Codex: failed turn reports its redacted reason across reads and wait', { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
  const { f, env } = await protocolFixture(t, 'codex', 'codex');
  f.snapshot.values.subagentCommands[0].envFrom = { SERVICE_DATA: 'SOURCE' };
  await f.save();
  const secret = 'private-service\nvalue';
  const run = await f.run({ turnError: {
    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 503, private: 'ignored payload' } },
    message: `Service\r\n\t unavailable\0 ${env.OPENAI_API_KEY}`,
    additionalDetails: `Retry later ${secret} CI=true TZ=UTC`,
  } }, { env: { ...env, SOURCE: secret, CI: 'true', TZ: 'UTC' } });
  successful(run, 'run');
  const { result } = await f.stopped(run.run);
  assert.equal(result.generationStarted, true);
  assert.equal(result.backendExitCode, 0);
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'backendFailed');
  assert.match(result.message, /httpConnectionFailed.*Service unavailable \[redacted\].*Retry later \[redacted\] CI=true TZ=UTC/);
  assert.doesNotMatch(result.message, /[\p{Cc}\p{Zl}\p{Zp}]/u);
  assert.ok(Buffer.byteLength(result.message) <= LIMITS.messageBytes);
  for (const [operation, ...options] of [['read', '--json'], ['read', '--meta'], ['wait'], ['read', '--diagnostics']]) {
    const receipt = await f.command([operation, '--run', run.run, ...options]);
    successful(receipt, operation);
    if (options.includes('--json')) {
      const read = JSON.parse(receipt.stdout);
      assert.equal(read.state, result.state);
      assert.equal(read.code, result.code);
      assert.equal(read.message, result.message);
    } else {
      assert.match(receipt.stdout, /state=failed/);
      assert.match(receipt.stdout, /code=backendFailed/);
      assert.ok(receipt.stdout.includes(result.message));
    }
    for (const value of ['private-service', env.OPENAI_API_KEY, 'Private stderr details', 'ignored payload']) {
      assert.ok(!JSON.stringify([result, receipt]).includes(value));
    }
  }
});

// Test Value Gate: once clipped, a partial envFrom value cannot be matched by
// the worker. Exercise both persisted metadata and the public read receipt.
for (const { scenario, before, secret, escaped, envOverride } of [
  // 255 bytes expand to 390 when the authorization values are masked.
  { scenario: 'authorization expansion', before: 'authorization: a '.repeat(15), secret: 'super-secret-envfrom-credential-9999' },
  // The first pass yields 187 bytes before the secret. Matching "red" inside
  // each marker on the wire forces another attempt with a 204-byte budget.
  { scenario: 'wire budget retry', before: 'red '.repeat(17), secret: 'tok_99887766554433221100', envOverride: { OPENAI_API_KEY: 'red' } },
  { scenario: 'JSON escaping', before: 'x'.repeat(390), secret: 'private-service\n"test"\\value', escaped: true },
]) {
  test(`Codex: clipping after ${scenario} protects envFrom`, { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
    const { f, env } = await protocolFixture(t, 'codex', 'codex');
    f.snapshot.values.subagentCommands[0].envFrom = { SERVICE_DATA: 'SOURCE' };
    await f.save();
    const message = before + (escaped ? JSON.stringify(secret).slice(1, -1) : secret) + '!'.repeat(100);
    const run = await f.run({ turnError: { message } }, { env: { ...env, ...envOverride, SOURCE: secret } });
    successful(run, 'run');
    const { result } = await f.stopped(run.run);
    const read = await f.command(['read', '--run', run.run, '--json']);
    successful(read, 'read');
    const receipt = JSON.parse(read.stdout);
    assert.equal(receipt.message, result.message);
    for (const output of [result, receipt]) {
      assert.equal(output.state, 'failed');
      assert.equal(output.code, 'backendFailed');
      assert.match(output.message, /\[redacted\].*…$/);
      assert.ok(Buffer.byteLength(output.message) <= LIMITS.messageBytes);
      assert.ok(!JSON.stringify(output).includes(secret.slice(0, 8)));
    }
  });
}

// Test Value Gate: short unclipped failure messages must not let built-in
// patterns, secret-named env substrings, control-char folding, or overlapping
// host env values partially rewrite an ordinary-named envFrom secret before
// worker redaction runs.
for (const { scenario, message, secret, leaks, envOverride } of [
  {
    scenario: 'embedded AWS key ID in DSN',
    secret: 'https://AKIAIOSFODNN7EXAMPLE:wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY@s3.internal',
    message: 'Failed to fetch https://AKIAIOSFODNN7EXAMPLE:wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY@s3.internal',
    leaks: ['wJalrXUtnFEMI', 'EXAMPLEKEY', 'AKIAIOSFODNN7EXAMPLE'],
  },
  {
    scenario: 'secret-named env substring',
    secret: 'prod-my-real-db-credential-9999',
    message: 'Upstream rejected prod-my-real-db-credential-9999',
    leaks: ['my-real-db-credential', '9999'],
    envOverride: { TOKEN_ENV: 'prod' },
  },
  {
    scenario: 'authorization header pattern after control-char folding',
    secret: 'user"pass-secret-999',
    message: 'authorization\u0000: user"pass-secret-999',
    leaks: ['pass-secret-999', 'user"pass'],
  },
  {
    scenario: 'overlapping spaced host env value',
    secret: 'mysecret-bar',
    message: 'Failed: mysecret-bar baz',
    leaks: ['mysecret'],
    envOverride: { DISPLAY_LABEL: 'bar baz' },
  },
]) {
  test(`Codex: unclipped short error protects envFrom from ${scenario}`, { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
    const { f, env } = await protocolFixture(t, 'codex', 'codex');
    f.snapshot.values.subagentCommands[0].envFrom = { SERVICE_DATA: 'SOURCE' };
    await f.save();
    const run = await f.run({ turnError: { message } }, { env: { ...env, ...envOverride, SOURCE: secret } });
    successful(run, 'run');
    const { result } = await f.stopped(run.run);
    const read = await f.command(['read', '--run', run.run, '--json']);
    successful(read, 'read');
    const receipt = JSON.parse(read.stdout);
    assert.equal(receipt.message, result.message);
    for (const output of [result, receipt]) {
      assert.equal(output.state, 'failed');
      assert.equal(output.code, 'backendFailed');
      assert.match(output.message, /\[redacted\]/);
      assert.ok(Buffer.byteLength(output.message) <= LIMITS.messageBytes);
      for (const fragment of leaks) assert.ok(!JSON.stringify(output).includes(fragment), `${scenario}: leaked ${fragment}`);
    }
  });
}

// A failed turn can settle while steer is pending. A new turn without
// error details must not report the previous failure as its own.
test('Codex: a second failed turn does not inherit the first failure reason', { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
  const { f, env } = await protocolFixture(t, 'codex', 'codex');
  const run = await f.run({ firstTurnError: { message: 'First turn failed.' }, turnError: {} }, { env });
  successful(run, 'run');
  const { directory } = await f.evidence(run.run);
  await eventually(async () => await fs.readFile(path.join(directory, 'draft.md'), 'utf8') === 'First turn text.', 'first turn draft');
  successful(await f.command(['send', '--run', run.run, '--text', 'Begin a second turn.']), 'send');
  const { result } = await f.stopped(run.run);
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'binding.json'), 'utf8')).turnId, 'turn-2');
  const read = await f.command(['read', '--run', run.run, '--json']);
  successful(read, 'read');
  for (const output of [result, JSON.parse(read.stdout)]) {
    assert.equal(output.state, 'failed');
    assert.equal(output.code, 'backendFailed');
    assert.equal(Object.hasOwn(output, 'message'), false);
  }
});

// turn/start reclassifies an RPC rejection as unsubmitted input. It must
// preserve the safe reason without exposing the RPC data object.
test('Codex: rejected first input keeps the bounded RPC reason', { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
  const { f, env } = await protocolFixture(t, 'codex', 'codex');
  const run = await f.run({ startError: {
    code: -32602, message: `Unsupported model\n${env.OPENAI_API_KEY} ${'🚧'.repeat(LIMITS.messageBytes)}`, data: 'private data',
  } }, { env });
  successful(run, 'run');
  const { result } = await f.stopped(run.run);
  assert.equal(result.state, 'failed');
  assert.equal(result.generationStarted, false);
  assert.equal(result.code, 'backendInputRejected');
  assert.match(result.message, /-32602.*Unsupported model \[redacted\]/);
  assert.ok(Buffer.byteLength(result.message) <= LIMITS.messageBytes);
  assert.ok(!JSON.stringify(result).includes(env.OPENAI_API_KEY));
  assert.ok(!JSON.stringify(result).includes('private data'));
});

// A one-byte envFrom value can expand tenfold only in the worker. Truncation
// must also preserve whole UTF-8 characters at the end of the summary.
test('Codex: oversized failure survives UTF-8 truncation and worker redaction', { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
  const { f, env } = await protocolFixture(t, 'codex', 'codex');
  f.snapshot.values.subagentCommands[0].envFrom = { SERVICE_DATA: 'SOURCE' };
  await f.save();
  const message = `Overloaded ${'~'.repeat(360)} ${'故障🚧'.repeat(LIMITS.messageBytes)}`;
  const run = await f.run({ turnError: { message } }, { env: { ...env, SOURCE: '~' } });
  successful(run, 'run');
  const { result } = await f.stopped(run.run);
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'backendFailed');
  assert.match(result.message, /^Overloaded (?:\[redacted\])+ 故障🚧/);
  assert.doesNotMatch(result.message, /~|\uFFFD/);
  assert.ok(result.message.isWellFormed());
  assert.ok(Buffer.byteLength(result.message) <= LIMITS.messageBytes);
});

for (const [backend, command] of [['codex', 'codex'], ['claude-code', 'claude']]) {
  // Test Value Gate: each native failure carrying text must reach the worker
  // as a draft without creating an answer or touching the requested mirror.
  test(`${backend}: failed result text stays a draft`, { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
    const { f, env } = await protocolFixture(t, backend, command);
    const mirror = path.join(f.workspace, 'mirror.md');
    const run = await f.run({}, { env: { ...env, FIXTURE_PROTOCOL_CASE: 'partial failure' }, extra: ['--output-file', mirror] });
    successful(run, 'run');
    const { directory, result: final } = await f.stopped(run.run);
    const read = await f.command(['read', '--run', run.run, '--json']);
    successful(read, 'read');
    const result = JSON.parse(read.stdout);
    assert.equal(result.state, 'failed', read.stdout);
    assert.equal(result.code, 'backendFailed', read.stdout);
    if (backend === 'codex') {
      assert.equal(Object.hasOwn(final, 'message'), false);
      assert.equal(Object.hasOwn(result, 'message'), false);
    }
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


const require = createRequire(import.meta.url);
const acpAgentFixture = require.resolve('./fixtures/acp-agent.mjs');

// Test Value Gate: the installed worker opens the built-in v8 ACP adapter
// directly and publishes the backend response without a managed command host.
test('installed ACP runs without a managed command host', { skip: !supported, timeout: parentTimeoutMs }, async (t) => {
  const f = await parentFixture(t);
  f.snapshot.values.subagentCommands = [{
    key: 'fixture', adapter: 'acp', acpPreset: 'custom', acpCommand: process.execPath,
    args: [acpAgentFixture], permissionMode: 'auto',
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
