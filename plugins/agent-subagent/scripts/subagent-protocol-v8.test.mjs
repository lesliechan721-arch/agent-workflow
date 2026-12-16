import test from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { qualificationAdapter, waitForCommunication, checkQualificationResult, checkQualificationExport } from './fixtures/windows-qualification.mjs';
import { createFrameDecoder, createFrameWriter, createProtocolState, validateFrame } from '../commands/scripts/runtime/protocol.mjs';
import { LIMITS, validateRequest } from '../commands/scripts/runtime/contracts.mjs';

const communicationChannel = () => ({
  serverName: 'aw_parent_' + '1'.repeat(11),
  tools: ['send_parent', 'receive_parent'],
  mcpServer: { command: process.execPath, args: [import.meta.filename, '--bridge', import.meta.filename] },
  script: { command: process.execPath, args: [import.meta.filename, '--bridge', import.meta.filename] },
});
const start = () => ({
  protocolVersion: 8, type: 'start', permissionMode: 'default', run: { id: '1'.repeat(11), name: 'agent-test', deadlineAt: null },
  execution: { executor: 'fixture' }, workspace: process.cwd(), prompt: '原始任务\r\n😀', args: [], communication: true, resume: true,
  runtime: { directory: process.cwd(), communication: communicationChannel() },
});
const initialization = (communication, resume = { status: 'enabled' }) => ({ environment: { status: 'available' }, capabilities: { communication, resume, recovery: { status: 'unsupported' } } });
const ready = (enabled = true) => ({ protocolVersion: 8, type: 'ready', initialization: initialization(enabled ? { status: 'enabled', transport: 'mcp', passiveDelivery: 'in-turn' } : { status: 'unsupported' }) });
const input = (id = '2'.repeat(32), text = '父消息😀') => ({ protocolVersion: 8, type: 'message', id, text });
const result = () => ({ protocolVersion: 8, type: 'result', state: 'completed', generationStarted: true, backendExitCode: 0, text: '最终结果。' });

test('v8 start, recover and introspect accept dedicated ACP settings and reject mixed sections', () => {
  const base = { protocolVersion: 8, workspace: process.cwd(), args: [], executor: 'fixture' };
  const acp = { preset: 'custom', command: process.execPath, inspectMode: 'static', acpMode: 'review' };
  for (const frame of [start(), { ...base, type: 'recover', binding: { sessionId: 'session' } }, { ...base, type: 'introspect' }]) {
    assert.deepEqual(validateFrame({ ...frame, acp }, 'worker').acp, acp);
    for (const additional of [{ options: {} }, { codex: { cliSource: 'auto', bypassHookTrust: false } }]) {
      assert.throws(() => validateFrame({ ...frame, acp, ...additional }, 'worker'), { code: 'protocolInvalid' });
    }
    for (const invalid of [{ ...acp, preset: 'unknown' }, { ...acp, command: './relative' }, { ...acp, inspectMode: 'sometimes' }]) {
      assert.throws(() => validateFrame({ ...frame, acp: invalid }, 'worker'), { code: 'protocolInvalid' });
    }
  }
});

test('Windows qualification adapter emits its baseline v8 initialization and stops its backend', { timeout: 10000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-qualification-protocol-'));
  const child = spawn(process.execPath, ['--input-type=module', '-e', qualificationAdapter], {
    env: { ...process.env, FIXTURE_OBSERVED: path.join(directory, 'observed.json'), FIXTURE_FINISH: path.join(directory, 'finish') },
    stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000,
  });
  const closed = once(child, 'close'); closed.catch(() => {});
  t.after(async () => { child.kill(); await closed.catch(() => {}); await fs.rm(directory, { recursive: true, force: true }); });
  child.stdin.on('error', () => {});
  const frames = [];
  child.stdin.write(JSON.stringify(start()) + '\n');
  for await (const line of readline.createInterface({ input: child.stdout })) {
    const frame = JSON.parse(line);
    frames.push(frame);
    if (frame.type === 'ready') child.stdin.write('{"protocolVersion":8,"type":"stop","reason":"requested"}\n');
  }
  assert.deepEqual(await closed, [0, null]);
  assert.deepEqual(frames, [
    { protocolVersion: 8, type: 'ready', initialization: { environment: { status: 'available' }, capabilities: {
      communication: { status: 'enabled', transport: 'mcp', passiveDelivery: 'in-turn' }, resume: { status: 'unsupported' },
      recovery: { status: 'unsupported' },
    } } },
    { protocolVersion: 8, type: 'closing', reason: 'cancelled' },
    { protocolVersion: 8, type: 'result', state: 'cancelled', generationStarted: true, backendExitCode: 0,
      code: 'fixtureStopped', remoteStopConfirmed: true },
  ]);
});

// Test Value Gate: a terminal initialization failure must surface its status
// immediately instead of being converted into a minute-long command timeout.
test('qualification readiness follows pending runs and reports terminal failure immediately', async () => {
  const pending = { exit: 0, handle: 'fixture', stdout: JSON.stringify({ state: 'starting', communication: 'pending' }) + '\n', stderr: '' };
  let calls = 0;
  await waitForCommunication(pending, async (args) => {
    calls++; assert.equal(args[2], 'fixture');
    return { exit: 0, stdout: JSON.stringify({ runs: [{ state: 'running', communication: true }] }) + '\n' };
  });
  assert.equal(calls, 1);
  for (const state of ['failed', 'cancelled', 'unknown', 'completed']) {
    calls = 0;
    await assert.rejects(waitForCommunication(pending, async () => {
      calls++;
      return { exit: 0, stdout: JSON.stringify({ runs: [{ state, communication: true, code: 'protocolInvalid' }] }) + '\n' };
    }), { code: 'readinessFailed', details: { exitCode: 0, state, runtimeCode: 'protocolInvalid' } });
    assert.equal(calls, 1);
  }
  await assert.rejects(waitForCommunication({ exit: 1, stdout: JSON.stringify({ state: 'failed', code: 'workerLost' }) + '\n' }, () => assert.fail('A failed start must not poll.')), {
    code: 'readinessFailed', details: { exitCode: 1, state: 'failed', runtimeCode: 'workerLost' },
  });
  await assert.rejects(waitForCommunication(pending, () => assert.fail('An expired wait must not poll.'), { timeoutMs: 0 }), { code: 'commandTimeout' });
});

// Test Value Gate: failed qualification must identify the failed result check
// without disclosing task text, paths, or raw command diagnostics.
test('qualification result checks retain safe failure evidence and exact final text', () => {
  const final = '跨卷最终答案。\r\n第二行。\n';
  const response = { exit: 0, stdout: JSON.stringify({ state: 'completed', text: final }) + '\n', stderr: '' };
  assert.deepEqual(checkQualificationResult(response, final), { exitCode: 0, state: 'completed', runtimeCode: 'unavailable', textMatches: true });
  const failed = { exit: 1, stdout: JSON.stringify({ error: { code: 'runStateUnavailable', message: 'private-path-and-message' } }) + '\n', stderr: '' };
  assert.throws(() => checkQualificationResult(failed, final), { code: 'resultReadFailed', details: {
    exitCode: 1, state: 'unavailable', runtimeCode: 'runStateUnavailable', textMatches: false,
  } });
  assert.throws(() => checkQualificationResult({ ...response, stdout: JSON.stringify({ state: 'unknown', code: 'workerLost', text: final }) + '\n' }, final), {
    code: 'resultStateMismatch', details: { exitCode: 0, state: 'unknown', runtimeCode: 'workerLost', textMatches: true },
  });
  assert.throws(() => checkQualificationResult(response, final.replaceAll('\r\n', '\n')), { code: 'resultTextMismatch' });
  const unsafe = { ...failed, stdout: JSON.stringify({ error: { code: 'C:/private/path', message: final } }) + '\n' };
  assert.throws(() => checkQualificationResult(unsafe, final), { code: 'resultReadFailed', details: {
    exitCode: 1, state: 'unavailable', runtimeCode: 'unavailable', textMatches: false,
  } });
});

// Test Value Gate: an export command failure, a receipt mismatch, a missing
// file, and changed text need distinct evidence before the test tree is removed.
test('qualification export checks distinguish command, receipt, file, and text failures', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-qualification-export-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const outputFile = path.join(directory, 'private-report.txt');
  const final = '跨卷最终答案。\r\n第二行。\n';
  const expectedBytes = Buffer.byteLength(final);
  const response = { exit: 0, stdout: JSON.stringify({ state: 'completed', exported: outputFile, bytes: expectedBytes }) + '\n', stderr: '' };
  await assert.rejects(checkQualificationExport({ exit: 1,
    stdout: JSON.stringify({ error: { code: 'outputFileExists', message: outputFile } }) + '\n', stderr: '' }, outputFile, final), {
    code: 'resultExportFailed', details: { exitCode: 1, state: 'unavailable', runtimeCode: 'outputFileExists', exported: false, bytes: undefined },
  });
  await assert.rejects(checkQualificationExport({ exit: 0, stdout: JSON.stringify({ state: 'completed', exported: outputFile, bytes: expectedBytes - 1 }) + '\n', stderr: '' }, outputFile, final), {
    code: 'resultExportReceiptMismatch', details: { exitCode: 0, state: 'completed', runtimeCode: 'unavailable', exported: true, bytes: expectedBytes - 1 },
  });
  await assert.rejects(checkQualificationExport(response, outputFile, final), { code: 'resultExportReadFailed', details: {
    exitCode: 0, state: 'completed', runtimeCode: 'unavailable', exported: true, bytes: expectedBytes, fileCode: 'ENOENT',
  } });
  await fs.writeFile(outputFile, final.replaceAll('\r\n', '\n'));
  await assert.rejects(checkQualificationExport(response, outputFile, final), { code: 'resultExportTextMismatch' });
  await fs.writeFile(outputFile, final);
  assert.deepEqual(await checkQualificationExport(response, outputFile, final), {
    exitCode: 0, state: 'completed', runtimeCode: 'unavailable', exported: true, bytes: expectedBytes, textMatches: true,
  });
});

// Test Value Gate: public wire helpers protect exact Unicode bytes, strict v8
// fields, ordered lifecycle, message identity, and cancellation under backpressure.
test('v8 decoder preserves byte fragments, CRLF, multiple frames, and original text', () => {
  const frames = [start(), input()]; const received = [];
  const decoder = createFrameDecoder({ direction: 'worker', onFrame: (frame) => received.push(frame) });
  const wire = Buffer.from(frames.map((frame) => JSON.stringify(frame)).join('\r\n') + '\r\n');
  for (const byte of wire) decoder.push(Buffer.from([byte]));
  decoder.end();
  assert.deepEqual(received, frames);
  assert.equal(received[0].run.deadlineAt, null);
  assert.equal(Object.hasOwn(LIMITS, 'deadlineMs'), false);
});

test('v8 decoder rejects malformed bytes, records, partial EOF, and encoded frame overflow', () => {
  for (const bytes of [Buffer.from('\ufeff{}\n'), Buffer.from('\n'), Buffer.from('null\n'), Buffer.from('[]\n'), Buffer.from('{}\n'), Buffer.from([0xc0, 0x80, 0x0a])]) {
    const decoder = createFrameDecoder({ direction: 'adapter', onFrame() {} });
    assert.throws(() => decoder.push(bytes));
  }
  const partial = createFrameDecoder({ direction: 'adapter', onFrame() {} });
  partial.push(Buffer.from(JSON.stringify(ready())));
  assert.throws(() => partial.end(), { code: 'protocolInvalid' });
  const oversized = createFrameDecoder({ direction: 'adapter', onFrame() {} });
  assert.throws(() => oversized.push(Buffer.from(`${JSON.stringify(ready())}${' '.repeat(4096)}\n`)), { code: 'protocolTooLarge' });
});

test('v8 shape validation rejects unknown fields, old requests, unsafe IDs, names, and result evidence', () => {
  assert.throws(() => validateRequest({ ...start(), protocolVersion: 7 }), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ ...result(), protocolVersion: 7 }, 'adapter'), { code: 'protocolInvalid' });
  for (const mutate of [
    (value) => { value.preview = true; },
    (value) => { value.run.id = 'A'.repeat(32); },
    (value) => { value.run.name = ' space'; },
    (value) => { value.run.name = '中文'; },
    (value) => { delete value.run.deadlineAt; },
    (value) => { value.run.deadlineAt = -1; },
    (value) => { value.execution.model = 'bad\nmodel'; },
    (value) => { value.execution.extra = true; },
    (value) => { value.execution.profile = 'generalTaskProfile'; },
    (value) => { delete value.execution.executor; },
    (value) => { value.runtime.toolkit = { module: import.meta.filename, command: process.execPath, messageScript: import.meta.filename, mcpScript: import.meta.filename }; },
    (value) => { delete value.runtime.communication; },
    (value) => { value.communication = false; },
    (value) => { value.runtime.communication.extra = '/tmp/example'; },
    (value) => { value.runtime.communication.serverName = 'invalid server'; },
    (value) => { value.runtime.communication.tools = ['send_parent']; },
    (value) => { value.runtime.communication.mcpServer.command = 'relative'; },
    (value) => { value.runtime.communication.script.args = []; },
    (value) => { value.mode = 'workspace'; },
    (value) => { value.fileSelectors = []; },
    (value) => { value.fileResolver = { command: process.execPath, args: [import.meta.filename] }; },
    (value) => { value.workspace = 'relative'; },
    (value) => { value.prompt = '\ud800'; },
    (value) => { delete value.communication; },
    (value) => { value.communication = 'true'; },
    (value) => { delete value.resume; },
    (value) => { value.resume = 'true'; },
    (value) => { value.sessionId = 'bad\nidentifier'; },
    (value) => { value.resume = false; value.sessionId = 'session'; },
    (value) => { value.permissionMode = 'skip'; },
  ]) {
    const frame = start(); mutate(frame); assert.throws(() => validateRequest(frame), { code: 'protocolInvalid' });
  }
  for (const mutate of [
    (value) => { value.backendExitCode = null; },
    (value) => { value.backendExitCode = 1; },
    (value) => { value.generationStarted = false; },
    (value) => { value.state = 'failed'; },
    (value) => { value.code = 'unsafe-code'; },
    (value) => { value.message = 'x'.repeat(4097); },
  ]) {
    const frame = result(); mutate(frame); assert.throws(() => validateFrame(frame, 'adapter'));
  }
  assert.throws(() => validateFrame({ ...ready(), unexpected: true }, 'adapter'));
  assert.throws(() => validateFrame({ protocolVersion: 8, type: 'poll' }, 'worker'));
});

// Test Value Gate: initialization is a strict public contract. Partial failures
// must preserve unknown capabilities and cannot rewrite an earlier ready frame.
test('initialization validates environment, named capabilities, and immutable ready evidence', () => {
  for (const invalid of [
    { environment: { status: 'pending' }, capabilities: {} },
    { environment: { status: 'available', code: 'unexpected' }, capabilities: {} },
    { environment: { status: 'unavailable' }, capabilities: {} },
    { environment: { status: 'available' }, capabilities: { extra: {} } },
    { environment: { status: 'available' }, capabilities: {} },
    { environment: { status: 'unavailable', code: 'executableNotFound' }, capabilities: { communication: { status: 'unsupported' } } },
  ]) assert.throws(() => validateFrame({ protocolVersion: 8, type: 'ready', initialization: invalid }, 'adapter'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ protocolVersion: 8, type: 'ready', communication: { status: 'unsupported' } }, 'adapter'));
  for (const environment of [{ status: 'available' }, { status: 'unavailable', code: 'executableNotFound' }]) {
    const failed = { ...result(), state: 'failed', generationStarted: false, backendExitCode: null, text: '', code: 'initializationFailed', initialization: { environment, capabilities: {} } };
    const state = createProtocolState(); state.acceptWorker(start()); state.acceptAdapter(failed);
    assert.deepEqual(state.initialization, failed.initialization);
    assert.equal(state.communication, null);
  }
  assert.throws(() => validateFrame({ ...result(), initialization: { environment: { status: 'unavailable', code: 'executableNotFound' }, capabilities: {} } }, 'adapter'));
  assert.throws(() => validateFrame({ ...result(), state: 'failed', generationStarted: false, text: '', code: 'initializationFailed',
    initialization: { environment: { status: 'unavailable', code: 'executableNotFound' }, capabilities: ready().initialization.capabilities } }, 'adapter'), { code: 'protocolInvalid' });
  const state = createProtocolState(); state.acceptWorker(start()); state.acceptAdapter(ready());
  state.acceptAdapter({ protocolVersion: 8, type: 'closing', reason: 'completed' });
  assert.throws(() => state.acceptAdapter({ ...result(), initialization: initialization({ status: 'unsupported' }) }), { code: 'protocolInvalid' });
  assert.throws(() => state.acceptAdapter({ ...result(), initialization: { environment: { status: 'available' }, capabilities: {} } }), { code: 'protocolInvalid' });
  state.acceptAdapter({ ...result(), initialization: ready().initialization });
});

test('ready describes exact capabilities and rejects disabled mismatches and invalid diagnostics', () => {
  for (const transport of ['mcp', 'tool', 'command']) for (const passiveDelivery of ['in-turn', 'turn-boundary', 'none']) {
    const communication = { status: 'enabled', transport, passiveDelivery };
    assert.deepEqual(validateFrame({ ...ready(), initialization: initialization(communication) }, 'adapter').initialization.capabilities.communication, communication);
  }
  for (const communication of [
    { status: 'disabled', activeReceive: false }, { status: 'unsupported', transport: 'mcp' },
    { status: 'enabled', transport: 'mcp', passiveDelivery: 'none', activeReceive: false },
    { status: 'enabled', transport: 'stdio', passiveDelivery: 'in-turn', activeReceive: true },
    { status: 'enabled', transport: 'mcp', passiveDelivery: 'in-turn', activeReceive: true },
    { status: 'enabled', transport: 'command' },
  ]) assert.throws(() => validateFrame({ ...ready(), initialization: initialization(communication) }, 'adapter'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ protocolVersion: 8, type: 'ready', communicationSupported: true }, 'adapter'));
  for (const diagnostics of [[{ code: 'warning', message: 'Safe reason.', value: 'private' }], [{ code: 'unsafe-code', message: 'Reason.' }], [{ code: 'warning', field: 'bad\nfield', message: 'Reason.' }]]) {
    assert.throws(() => validateFrame({ ...ready(), diagnostics }, 'adapter'));
  }
  const diagnostics = [{ code: 'profileFieldIgnored', field: 'features.unknown', message: 'This field is not supported.' }];
  assert.deepEqual(validateFrame({ ...ready(), diagnostics }, 'adapter').diagnostics, diagnostics);
  const disabledStart = start(); disabledStart.communication = false; delete disabledStart.runtime.communication;
  const disabled = createProtocolState(); disabled.acceptWorker(disabledStart);
  assert.throws(() => disabled.acceptAdapter(ready()));
  assert.throws(() => disabled.acceptAdapter(ready(false)));
  disabled.acceptAdapter({ ...ready(), initialization: initialization({ status: 'disabled' }) });
  assert.throws(() => disabled.acceptWorker(input()));
});

test('both message directions enforce 24576 UTF-8 bytes without truncating or normalizing', () => {
  const text = '😀'.repeat(6144);
  assert.equal(validateFrame(input(undefined, text), 'worker').text, text);
  assert.equal(validateFrame({ protocolVersion: 8, type: 'message', text }, 'adapter').text, text);
  for (const invalid of [`${text}x`, ' \r\n', 'contains\0nul', '\ud800']) {
    assert.throws(() => validateFrame(input(undefined, invalid), 'worker'));
    assert.throws(() => validateFrame({ protocolVersion: 8, type: 'message', text: invalid }, 'adapter'));
  }
});

test('connection state enforces ready, delivery association, closing, and unique final result', () => {
  const state = createProtocolState();
  assert.throws(() => state.acceptWorker(input()));
  state.acceptWorker(start());
  assert.throws(() => state.acceptAdapter({ protocolVersion: 8, type: 'message', text: 'early' }));
  state.acceptAdapter(ready());
  assert.throws(() => state.acceptAdapter(ready()));
  for (let index = 0; index < 100; index++) {
    const id = index.toString(16).padStart(32, '0'); state.acceptWorker(input(id, 'same text'));
    state.acceptAdapter({ protocolVersion: 8, type: 'delivery', id, status: 'submitted' });
  }
  assert.throws(() => state.acceptWorker(input('0'.repeat(32))));
  assert.throws(() => state.acceptAdapter({ protocolVersion: 8, type: 'delivery', id: '0'.repeat(32), status: 'submitted' }));
  assert.throws(() => state.acceptAdapter({ protocolVersion: 8, type: 'delivery', id: 'f'.repeat(32), status: 'submitted' }));
  assert.throws(() => state.acceptAdapter(result()));
  state.acceptAdapter({ protocolVersion: 8, type: 'closing', reason: 'completed' });
  assert.throws(() => state.acceptAdapter({ protocolVersion: 8, type: 'message', text: 'late' }));
  state.acceptWorker(input('e'.repeat(32)));
  state.acceptAdapter({ protocolVersion: 8, type: 'delivery', id: 'e'.repeat(32), status: 'notSubmitted', code: 'runClosed' });
  state.acceptAdapter(result());
  assert.throws(() => state.acceptAdapter(result()));
  assert.throws(() => state.acceptWorker({ protocolVersion: 8, type: 'stop', reason: 'requested' }));
});

test('false capability and initialization exceptions preserve actual evidence', () => {
  const state = createProtocolState(); state.acceptWorker(start()); state.acceptAdapter(ready(false));
  assert.throws(() => state.acceptWorker(input()));
  assert.throws(() => state.acceptAdapter({ protocolVersion: 8, type: 'message', text: 'unexpected' }));
  for (const frame of [
    { ...result(), state: 'failed', generationStarted: false, backendExitCode: null, text: '', code: 'initializationFailed' },
    { ...result(), state: 'unknown', generationStarted: null, backendExitCode: null, text: '', code: 'protocolInvalid' },
  ]) {
    const connection = createProtocolState(); connection.acceptWorker(start()); connection.acceptAdapter(frame);
    assert.equal(connection.communication, null);
  }
});

test('independent read loop accepts stop while serial output is blocked', async () => {
  let release; const output = [];
  const destination = new Writable({ highWaterMark: 1, write(bytes, encoding, callback) { output.push(bytes); release = callback; } });
  const writer = createFrameWriter(destination, { direction: 'adapter' });
  const sending = writer.write(ready());
  await Promise.resolve();
  let stop;
  const decoder = createFrameDecoder({ direction: 'worker', onFrame: (frame) => { stop = frame; } });
  decoder.push(Buffer.from('{"protocolVersion":8,"type":"stop","reason":"requested"}\n'));
  assert.equal(stop.reason, 'requested');
  release(); await sending;
  assert.deepEqual(JSON.parse(Buffer.concat(output).toString()), ready());
  destination.destroy();
});

test('serial writer preserves line order and rejects all pending writes on close', async () => {
  let blocked;
  const destination = new Writable({ write(bytes, encoding, callback) { blocked = callback; } });
  const writer = createFrameWriter(destination, { direction: 'adapter' });
  const writes = [writer.write(ready()), writer.write({ protocolVersion: 8, type: 'closing', reason: 'completed' })];
  await Promise.resolve();
  const settled = Promise.allSettled(writes); writer.close();
  assert.deepEqual((await settled).map((value) => value.status), ['rejected', 'rejected']);
  blocked(); destination.destroy();
});

test('asynchronous frame handlers report failure without blocking later control frames', async () => {
  let rejectHandler; const observed = []; const failures = [];
  const decoder = createFrameDecoder({ direction: 'worker', onError: (error) => failures.push(error), onFrame(frame) {
    observed.push(frame.type);
    if (frame.type === 'start') return new Promise((_resolve, reject) => { rejectHandler = reject; });
  } });
  decoder.push(Buffer.from(`${JSON.stringify(start())}\n{"protocolVersion":8,"type":"stop","reason":"requested"}\n`));
  assert.deepEqual(observed, ['start', 'stop']);
  const failure = new Error('The fake task failed.'); rejectHandler(failure);
  await Promise.resolve(); assert.deepEqual(failures, [failure]);
});

// Session identity is independent of both resume and recovery capabilities.
test('binding merges independent evidence and keeps the session immutable', () => {
  const binding = (fields) => ({ protocolVersion: 8, type: 'binding', ...fields });
  const session = binding({ sessionId: 'original-session' });
  const state = createProtocolState();
  assert.throws(() => state.acceptAdapter(session), { code: 'protocolInvalid' });
  state.acceptWorker({ ...start(), sessionId: 'original-session' });
  assert.throws(() => state.acceptAdapter(binding({ sessionId: 'other-session' })), { code: 'protocolInvalid' });
  state.acceptAdapter(session);
  state.acceptAdapter(binding({ turnBaseline: 0 }));
  assert.equal(state.sessionId, 'original-session');
  assert.equal(state.resume, null);
  assert.equal(state.initialization, null);
  assert.throws(() => state.acceptAdapter(binding({ sessionId: 'other-session' })), { code: 'protocolInvalid' });
  assert.throws(() => state.acceptAdapter({ ...result(), state: 'unknown', code: 'backendLost', generationStarted: null, sessionId: 'other-session' }), { code: 'protocolInvalid' });
  state.acceptAdapter({ ...result(), state: 'unknown', code: 'backendLost', generationStarted: null, sessionId: 'original-session' });
  assert.equal(state.resume, null);
  assert.throws(() => state.acceptAdapter(session), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame(binding({}), 'adapter'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame(binding({ turnBaseline: -1 }), 'adapter'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ ...session, type: 'session' }, 'adapter'), { code: 'protocolInvalid' });
});

test('binding remains available when resume is disabled or unsupported', () => {
  const binding = { protocolVersion: 8, type: 'binding', sessionId: 'session' };
  for (const resume of ['disabled', 'unsupported', 'enabled']) {
    const state = createProtocolState();
    state.acceptWorker({ ...start(), resume: resume !== 'disabled' });
    state.acceptAdapter({ ...ready(), initialization: initialization({ status: 'unsupported' }, { status: resume }) });
    state.acceptAdapter(binding);
    assert.equal(state.sessionId, 'session');
    assert.deepEqual(state.resume, { status: resume });
    state.acceptAdapter({ protocolVersion: 8, type: 'closing', reason: 'completed' });
    assert.throws(() => state.acceptAdapter(binding), { code: 'protocolInvalid' });
    state.acceptAdapter({ ...result(), sessionId: 'session' });
  }
  for (const capability of ['resume', 'recovery']) {
    for (const value of [undefined, { status: 'pending' }, { status: 'enabled', sessionId: 'session' }]) {
      const frame = ready(); frame.initialization.capabilities[capability] = value;
      assert.throws(() => validateFrame(frame, 'adapter'), { code: 'protocolInvalid' });
    }
  }
});

test('draft and answer fit 4 MiB and only durable answer evidence permits an omitted completed body', () => {
  const draft = { protocolVersion: 8, type: 'draft', text: '😀'.repeat(1024 * 1024) };
  assert.equal(validateFrame(draft, 'adapter'), draft);
  assert.throws(() => validateFrame({ ...draft, text: draft.text + 'x' }, 'adapter'), { code: 'protocolInvalid' });
  const answer = { ...draft, type: 'answer', turnId: 'turn-1' };
  assert.equal(validateFrame(answer, 'adapter'), answer);
  assert.throws(() => validateFrame({ ...answer, text: '' }, 'adapter'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ ...answer, text: answer.text + 'x' }, 'adapter'), { code: 'protocolInvalid' });
  const closing = { protocolVersion: 8, type: 'closing', reason: 'completed' };
  const { text, ...noText } = result();
  const noAnswer = createProtocolState();
  noAnswer.acceptWorker(start()); noAnswer.acceptAdapter(ready());
  noAnswer.acceptAdapter(draft); noAnswer.acceptAdapter(closing);
  assert.throws(() => noAnswer.acceptAdapter(noText), { code: 'adapterResultInvalid' });
  assert.throws(() => noAnswer.acceptAdapter({ ...noText, text: ' ' }), { code: 'adapterResultInvalid' });
  noAnswer.acceptAdapter(result());
  const hasAnswer = createProtocolState();
  hasAnswer.acceptWorker(start()); hasAnswer.acceptAdapter(ready());
  hasAnswer.acceptAdapter(draft); hasAnswer.acceptAdapter(answer);
  hasAnswer.acceptAdapter({ ...draft, text: 'next turn' });
  hasAnswer.acceptAdapter({ ...answer, text: 'second answer', turnId: 'turn-2' });
  hasAnswer.acceptAdapter(closing); hasAnswer.acceptAdapter(noText);
});

test('message frame budget carries the full body even with JSON control-character escaping', () => {
  const text = '\x01'.repeat(LIMITS.messageBodyBytes);
  const frame = input(undefined, text);
  assert.equal(validateFrame(frame, 'worker').text, text);
  const frames = [];
  const decoder = createFrameDecoder({ direction: 'worker', onFrame: (value) => frames.push(value) });
  decoder.push(Buffer.from(JSON.stringify(frame) + '\n')); decoder.end();
  assert.deepEqual(frames, [frame]);
});

test('start requires an explicit permission mode and validates non-sensitive adapter options', () => {
  const missingMode = start();
  delete missingMode.permissionMode;
  assert.throws(() => validateRequest(missingMode), { code: 'protocolInvalid' });
  const frame = { ...start(), permissionMode: 'default', options: { inspectMode: 'static' } };
  assert.deepEqual(validateRequest(frame).options, { inspectMode: 'static' });
  for (const options of [[], { 'bad key': 'x' }, { mode: 'a\0b' }, { mode: '\ud800' },
    { mode: '😀'.repeat(4097) }, Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['k' + i, 'v']))]) {
    assert.throws(() => validateRequest({ ...frame, options }), { code: 'protocolInvalid' });
  }
});

test('idle and drain frames validate direction, passive capability, single drain, and post-drain message ban', () => {
  const idle = { protocolVersion: 8, type: 'idle' };
  const drain = { protocolVersion: 8, type: 'drain' };
  assert.deepEqual(validateFrame(idle, 'adapter'), idle);
  assert.deepEqual(validateFrame(drain, 'worker'), drain);
  assert.throws(() => validateFrame(idle, 'worker'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame(drain, 'adapter'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ ...idle, extra: true }, 'adapter'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ ...drain, extra: true }, 'worker'), { code: 'protocolInvalid' });

  const state = createProtocolState();
  state.acceptWorker(start());
  assert.throws(() => state.acceptAdapter(idle), { code: 'protocolInvalid' });
  assert.throws(() => state.acceptWorker(drain), { code: 'protocolInvalid' });
  state.acceptAdapter({ ...ready(), initialization: initialization({ status: 'enabled', transport: 'mcp', passiveDelivery: 'turn-boundary' }) });
  state.acceptAdapter(idle);
  state.acceptWorker(input('a'.repeat(32), 'turn 2'));
  state.acceptAdapter({ protocolVersion: 8, type: 'delivery', id: 'a'.repeat(32), status: 'submitted' });
  state.acceptAdapter(idle);
  state.acceptWorker(drain);
  assert.throws(() => state.acceptWorker(drain), { code: 'protocolInvalid' });
  assert.throws(() => state.acceptWorker(input('b'.repeat(32), 'after drain')), { code: 'protocolInvalid' });
  state.acceptAdapter({ protocolVersion: 8, type: 'closing', reason: 'completed' });
  assert.throws(() => state.acceptAdapter(idle), { code: 'protocolInvalid' });
  state.acceptAdapter(result());

  for (const capability of [
    { status: 'unsupported' },
    { status: 'enabled', transport: 'mcp', passiveDelivery: 'none' },
  ]) {
    const noPassive = createProtocolState();
    noPassive.acceptWorker(start());
    noPassive.acceptAdapter({ ...ready(), initialization: initialization(capability) });
    assert.throws(() => noPassive.acceptAdapter(idle), { code: 'protocolInvalid' });
    assert.throws(() => noPassive.acceptWorker(drain), { code: 'protocolInvalid' });
  }
});

test('v8 accepts a recover handshake with precise turn evidence', () => {
  const frame = { protocolVersion: 8, type: 'recover', executor: 'fixture', workspace: process.cwd(), args: [],
    binding: { sessionId: 'session', turnId: 'turn', turnBaseline: 0 } };
  assert.equal(validateFrame(frame, 'worker'), frame);
  const state = createProtocolState();
  state.acceptWorker(frame);
  assert.throws(() => state.acceptAdapter({ ...ready(), protocolVersion: 8 }), { code: 'protocolInvalid' });
  const recovered = { protocolVersion: 8, type: 'recovery', status: 'recovered', turnStatus: 'completed', text: '复原。' };
  assert.equal(state.acceptAdapter(recovered), recovered);
  assert.throws(() => state.acceptAdapter(recovered), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ ...frame, binding: { turnId: 'turn' } }, 'worker'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ ...recovered, text: '' }, 'adapter'), { code: 'protocolInvalid' });
  assert.throws(() => validateFrame({ ...recovered, status: 'ambiguous', text: undefined }, 'adapter'), { code: 'protocolInvalid' });
});
