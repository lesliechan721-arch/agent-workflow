import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { renderCommunicationInstructions, summarizeDiagnostics } from '../commands/scripts/adapters/common.mjs';
import { validateFrame } from '../commands/scripts/runtime/protocol.mjs';
import { createChildBridge } from '../commands/scripts/runtime/adapter-channel.mjs';
import { protectPrivatePath } from '../commands/scripts/runtime/platform.mjs';
import { guideRuntimeScripts } from './fixtures/guide-runtime-resources.mjs';

const scripts = guideRuntimeScripts(import.meta.url);
const require = createRequire(import.meta.url);
const entry = require.resolve('./fixtures/adapter-common.mjs');
const now = Date.UTC(2026, 0, 1);
const month = 30 * 24 * 60 * 60 * 1000;
const testTimeoutMs = process.platform === 'win32' ? 30000 : 10000;

// Test Value Gate: a real adapterMain JSONL connection protects shared stop
// classification and timer boundaries without repeating native backend startup.
async function fixture(t, { deadlineAt = null, communication = true, args = [], codex } = {}) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-adapter-common-'));
  const workspace = path.join(root, 'workspace');
  const directory = path.join(root, 'runtime');
  await fs.mkdir(workspace, { mode: 0o700 });
  await fs.mkdir(directory, { mode: 0o700 });
  const child = spawn(process.execPath, [entry], {
    detached: args.includes('observeBackend'),
    env: {
      ...process.env,
      AW_SUBAGENT_PROCESS_TOKEN: randomBytes(24).toString('hex'),
      FIXTURE_NOW: String(now),
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });
  const frames = [];
  const waiters = new Set();
  const clockWaiters = new Map();
  let diagnostic = '';
  let closed = false;
  let sequence = 0;
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { diagnostic += chunk; });
  child.stdin.on('error', () => {});
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    frames.push(JSON.parse(line));
    for (const check of waiters) check();
  });
  child.on('message', (message) => {
    clockWaiters.get(message.id)?.(message);
    clockWaiters.delete(message.id);
  });
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code) => {
      closed = true;
      for (const check of waiters) check();
      resolve({ code, diagnostic });
    });
  });
  t.after(async () => {
    if (!closed) child.kill('SIGKILL');
    child.stdin.destroy();
    if (child.connected) child.disconnect();
    await exit;
    child.stdout.destroy(); child.stderr.destroy();
    await fs.rm(root, { recursive: true, force: true });
  });
  const send = (frame) => child.stdin.write(`${JSON.stringify({ protocolVersion: 8, ...frame })}\n`);
  const waitFor = (type) => new Promise((resolve, reject) => {
    let timer;
    const finish = (error, frame) => {
      clearTimeout(timer); waiters.delete(check);
      if (error) reject(error); else resolve(frame);
    };
    const check = () => {
      const frame = frames.find((value) => value.type === type);
      if (frame) finish(null, frame);
      else if (closed) finish(new Error(`Missing ${type}: ${diagnostic}`));
    };
    waiters.add(check);
    timer = setTimeout(() => finish(new Error(`Missing ${type}: ${diagnostic}`)), testTimeoutMs);
    check();
  });
  const advance = (milliseconds = 0, failObservation = false) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { clockWaiters.delete(id); reject(new Error(`Clock did not advance: ${diagnostic}`)); }, testTimeoutMs);
    clockWaiters.set(id, (message) => { clearTimeout(timer); resolve(message); });
    child.send({ id, milliseconds, failObservation });
  });
  const finish = async () => {
    const result = await waitFor('result');
    child.stdin.destroy();
    if (child.connected) child.disconnect();
    const closed = await exit;
    assert.equal(closed.code, 0, closed.diagnostic);
    assert.equal(frames.filter((frame) => frame.type === 'result').length, 1);
    assert.equal(frames.at(-1).type, 'result');
    return result;
  };
  const runId = randomBytes(8).toString('base64url');
  send({
    type: 'start', permissionMode: 'default', run: { id: runId, name: 'lifecycle-fixture', deadlineAt },
    execution: { executor: 'fixture' }, workspace,
    prompt: 'Wait for the lifecycle stop.', args, communication, resume: true, ...(codex === undefined ? {} : { codex }),
    runtime: {
      directory,
      ...(communication ? {
        communication: {
          serverName: `aw_parent_${runId}`,
          tools: ['send_parent', 'receive_parent'],
          mcpServer: { command: process.execPath, args: [path.join(scripts, 'message-mcp.mjs'), '--bridge', path.join(directory, 'binding.json')] },
          script: { command: process.execPath, args: [path.join(scripts, 'message.mjs'), '--bridge', path.join(directory, 'binding.json')] },
        },
      } : {}),
    },
  });
  return { child, frames, send, waitFor, advance, finish, directory, diagnostics: () => diagnostic };
}

for (const stop of ['requested', 'eof', 'deadline']) test(`adapterMain: ${stop} stops an active run without communication`, { timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { deadlineAt: stop === 'deadline' ? now + 1000 : null });
  assert.deepEqual((await run.waitFor('ready')).initialization.capabilities.communication, { status: 'unsupported' });
  if (stop === 'requested') run.send({ type: 'stop', reason: 'requested' });
  else if (stop === 'eof') run.child.stdin.end();
  else {
    assert.equal((await run.advance(999)).aborted, false);
    await run.advance(1);
  }
  const closing = await run.waitFor('closing');
  assert.equal(closing.reason, stop === 'eof' ? 'error' : 'cancelled');
  assert.equal((await run.advance()).stopCalls, 1);
  const result = await run.finish();
  assert.equal(result.state, 'unknown');
  assert.equal(result.generationStarted, true);
  assert.equal(result.remoteStopConfirmed, false);
  assert.equal(result.code, stop === 'deadline' ? 'adapterDeadlineExceeded' : stop === 'eof' ? 'channelClosed' : 'remoteStopUnconfirmed');
  assert.equal(run.frames.filter((frame) => frame.type === 'closing').length, 1);
});

// Keep a real backend alive across two failed samples, recovery, and a new
// streak. The virtual clock also checks the full sampling interval.
test('adapterMain aborts only after three consecutive failed observations', { skip: process.platform === 'win32', timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { args: ['observeBackend'] });
  await run.waitFor('ready');
  for (const fail of [true, true, false, true, true]) {
    assert.equal((await run.advance(500, fail)).aborted, false);
  }
  assert.equal((await run.advance(499, true)).aborted, false);
  assert.equal((await run.advance(1, true)).aborted, true);
  assert.equal((await run.finish()).code, 'processObservationFailed');
});

test('adapterMain: a 30-day deadline stays open across the timer limit and expires at its fixed time', { timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { deadlineAt: now + month });
  await run.waitFor('ready');
  assert.equal((await run.advance(2147483647)).aborted, false);
  assert.equal((await run.advance(month - 2147483647 - 1)).aborted, false);
  assert.deepEqual(run.frames.map((frame) => frame.type), ['ready']);
  await run.advance(1);
  assert.equal((await run.finish()).code, 'adapterDeadlineExceeded');
  assert.doesNotMatch(run.diagnostics(), /TimeoutOverflowWarning/);
});

// Test Value Gate: disabling communication must retain environment checks
// while skipping communication queries and retain the exact initial prompt without bridge side effects.
test('adapterMain: disabled communication checks the executable and skips communication queries and bridge allocation', { timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { communication: false, args: ['negotiationMustFail'] });
  assert.deepEqual((await run.waitFor('ready')).initialization.capabilities.communication, { status: 'disabled' });
  const observed = JSON.parse(await fs.readFile(path.join(run.directory, 'initialization.json'), 'utf8'));
  assert.equal(observed.prompt, 'Wait for the lifecycle stop.');
  assert.equal(observed.channelPrepared, false);
  await fs.access(path.join(run.directory, 'environment-checked.json'));
  assert.equal(await fs.stat(path.join(run.directory, 'queried.json')).catch(() => null), null);
  assert.equal(await fs.stat(path.join(run.directory, 'communication')).catch(() => null), null);
  run.send({ type: 'stop', reason: 'requested' }); await run.finish();
});

test('adapterMain: capability errors fail before ready or model submission', { timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { args: ['negotiationMustFail'] });
  const result = await run.finish();
  assert.equal(result.state, 'failed'); assert.equal(result.generationStarted, false);
  assert.equal(result.code, 'communicationQueryFailed');
  assert.deepEqual(result.initialization, { environment: { status: 'available' }, capabilities: {} });
  assert.equal(run.frames.some((frame) => frame.type === 'ready'), false);
  assert.equal(await fs.stat(path.join(run.directory, 'communication')).catch(() => null), null);
});

// Test Value Gate: legacy negotiation fields must fail before bridge allocation
// or model input, rather than silently changing a custom adapter's capability.
test('adapterMain: negotiation rejects the removed active receive capability', { timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { args: ['legacyNegotiation'] });
  const result = await run.finish();
  assert.equal(result.code, 'protocolInvalid');
  assert.equal(result.generationStarted, false);
  assert.deepEqual(result.initialization, { environment: { status: 'available' }, capabilities: {} });
  assert.equal(run.frames.some((frame) => frame.type === 'ready'), false);
  assert.equal(await fs.stat(path.join(run.directory, 'communication')).catch(() => null), null);
  assert.equal(await fs.stat(path.join(run.directory, 'initialization.json')).catch(() => null), null);
});

for (const communication of [true, false]) test(`adapterMain: unavailable environment fails before model input with communication ${communication}`, { timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { communication, args: ['environmentMissing'] });
  const result = await run.finish();
  assert.equal(result.state, 'failed'); assert.equal(result.generationStarted, false);
  assert.equal(result.code, 'executableNotFound');
  assert.deepEqual(result.initialization, { environment: { status: 'unavailable', code: 'executableNotFound' }, capabilities: {} });
  assert.equal(run.frames.some((frame) => frame.type === 'ready'), false);
  assert.equal(await fs.stat(path.join(run.directory, 'initialization.json')).catch(() => null), null);
});

test('adapterMain: failed communication preparation preserves the environment without enabling communication', { timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { args: ['preparationMustFail'] });
  const result = await run.finish();
  assert.equal(result.state, 'failed'); assert.equal(result.generationStarted, false);
  assert.equal(result.code, 'bridgeInvalid');
  assert.deepEqual(result.initialization, { environment: { status: 'available' }, capabilities: { resume: { status: 'unsupported' } } });
  assert.equal(run.frames.some((frame) => frame.type === 'ready'), false);
});

// Test Value Gate: rendered prompts must contain the actual registered entry
// names and always include active receive without leaking across transports.
test('installed communication template selects actual tools across capability combinations', async () => {
  const template = pathToFileURL(path.join(scripts, '../assets/communication-instructions.md'));
  for (const passiveDelivery of ['in-turn', 'turn-boundary', 'none']) {
    const communication = { status: 'enabled', transport: 'mcp', passiveDelivery };
    const prompt = await renderCommunicationInstructions(communication, undefined, { sendTool: 'mcp__private__send_parent', receiveTool: 'mcp__private__receive_parent' }, template);
    // Static contract exception: a missing prohibition would permit intermediate parent messages; behavior test is not suitable because only the model can classify the purpose of a message.
    assert.match(prompt, /only if you are blocked.*a failed premise/);
    assert.match(prompt, /Put progress, partial findings, intermediate results, and any previews that can wait in your final result/);
    assert.match(prompt, /only after sending a blocking question/);
    if (passiveDelivery !== 'none') assert.match(prompt, /without calling receive until you need a reply to proceed/);
    assert.ok(prompt.includes('`mcp__private__send_parent`'));
    assert.ok(prompt.includes('`mcp__private__receive_parent`'));
    assert.equal(prompt.includes('private MCP server'), false);
    assert.equal(prompt.includes('@@'), false);
    assert.equal(prompt.includes('<!-- aw:'), false);
    assert.doesNotMatch(prompt, /--file|MESSAGE_TEXT|MESSAGE_FILE|node\s+/u);
  }
  const acpPrompt = await renderCommunicationInstructions(
    { status: 'enabled', transport: 'mcp', passiveDelivery: 'turn-boundary' },
    undefined,
    { sendTool: 'send_parent', receiveTool: 'receive_parent', serverName: 'aw_parent_acp' },
    template,
  );
  assert.ok(acpPrompt.includes('`send_parent` on private MCP server `aw_parent_acp`'));
  assert.ok(acpPrompt.includes('`receive_parent`'));
  const bridge = { script: { command: process.execPath, args: ['private-script'] } };
  for (const passiveDelivery of ['in-turn', 'turn-boundary', 'none']) {
    const prompt = await renderCommunicationInstructions({ status: 'enabled', transport: 'command', passiveDelivery }, bridge, { shell: 'posix' }, template);
    assert.ok(prompt.includes('receive'));
    assert.match(prompt, /only after sending a blocking question/);
    if (passiveDelivery !== 'none') assert.match(prompt, /without calling receive until you need a reply to proceed/);
    assert.equal(prompt.includes('@@'), false);
    assert.equal(prompt.includes('<!-- aw:'), false);
    assert.doesNotMatch(prompt, /MCP|mcp__|send_parent` 工具|receive_parent` 工具/u);
  }
  await assert.rejects(renderCommunicationInstructions({ status: 'enabled', transport: 'command', passiveDelivery: 'turn-boundary' }, bridge, {}, template), { code: 'communicationShellUnsupported' });
  await assert.rejects(renderCommunicationInstructions({ status: 'enabled', transport: 'mcp', passiveDelivery: 'none' }, undefined, {}, new URL('file:///missing-aw-resource/communication-instructions.md')), { code: 'runtimeResourceMissing' });
});

// Test Value Gate: invalid instruction bindings must fail before a prompt can
// direct a child to a wrong tool, server, or unsupported channel option.
test('communication instruction bindings reject unknown keys and invalid MCP server names', async () => {
  const commandComm = { status: 'enabled', transport: 'command', passiveDelivery: 'turn-boundary' };
  const mcpComm = { status: 'enabled', transport: 'mcp', passiveDelivery: 'turn-boundary' };
  const bridge = { script: { command: process.execPath, args: ['private-script'] } };
  const template = pathToFileURL(path.join(scripts, '../assets/communication-instructions.md'));
  await assert.rejects(renderCommunicationInstructions(commandComm, bridge, { shell: 'posix', sendTextMode: 'argument' }, template), { code: 'runtimeResourceInvalid' });
  await assert.rejects(renderCommunicationInstructions(commandComm, bridge, { shell: 'posix', serverName: 'aw_parent_test' }, template), { code: 'runtimeResourceInvalid' });
  await assert.rejects(renderCommunicationInstructions(commandComm, bridge, { shell: 'posix', extra: true }, template), { code: 'runtimeResourceInvalid' });
  for (const serverName of [undefined, null, '', 'bad server', 'a/b']) {
    await assert.rejects(renderCommunicationInstructions(mcpComm, undefined, { serverName }, template), { code: 'runtimeResourceInvalid' });
  }
});

// Test Value Gate: execute generated shell commands against the real message
// script and bridge. Quoted paths and message bytes must remain literal, and
// both text and file commands must preserve shell literals and the file form
// must retain the single-hyphen message use case.
for (const input of ['text', 'file']) test('generated communication command preserves literal bytes with quoted '+input+' input', { skip: process.platform === 'win32', timeout: 10000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-command-binding-'));
  let bridge;
  t.after(async () => {
    try { await bridge?.close('completed'); }
    finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  await protectPrivatePath(root, 'directory');
  const installed = path.join(root, "scripts 'quotes' $literal $(not-run)");
  await fs.cp(scripts, installed, { recursive: true });
  const messages = [];
  bridge = await createChildBridge({
    directory: path.join(root, "channel 'quotes' $literal $(not-run)"), deadlineAt: null,
    executables: { command: process.execPath, messageScript: path.join(installed, 'message.mjs'), mcpScript: path.join(installed, 'message-mcp.mjs') },
    emitParentMessage: async (text) => { messages.push(text); },
  });
  const prompt = await renderCommunicationInstructions({ status: 'enabled', transport: 'command', passiveDelivery: 'none' }, bridge, { shell: 'posix' }, pathToFileURL(path.join(scripts, '../assets/communication-instructions.md')));
  const placeholder = input === 'text' ? 'MESSAGE_TEXT' : 'MESSAGE_FILE';
  let command = [...prompt.matchAll(/\x60\x60\x60text\n([\s\S]*?)\n\x60\x60\x60/g)].flatMap((match) => match[1].split('\n')).find((line) => line.includes(placeholder));
  assert.ok(command);
  const message = input === 'file' ? '-' : "消息 'quotes' $HOME $(touch expanded-command) `touch expanded-backtick`\n第二行";
  const argument = input === 'file' ? "message 'quotes' $literal $(not-run).txt" : message;
  if (input === 'file') await fs.writeFile(path.join(root, argument), message);
  command = command.replace("'"+placeholder+"'", "'"+argument.replaceAll("'", "'\\''")+"'");
  const child = spawn('/bin/sh', ['-c', command], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.stdin.end();
  const exit = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); });
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  assert.equal(await exit, 0, stderr);
  assert.equal(stdout, 'send_parent: submitted\n');
  assert.deepEqual(messages, [message]);
  for (const artifact of ['expanded-command', 'expanded-backtick']) await assert.rejects(fs.access(path.join(root, artifact)), { code: 'ENOENT' });
});

test('initialization diagnostics summarize field groups within the ready frame budget', () => {
  const diagnostics = Array.from({ length: 100 }, (_, index) => ({ code: 'profileFieldIgnored', field: `features.unknown_${index}`, message: 'Unsupported field; SYNTHETIC_SECRET is omitted.' }));
  const summary = summarizeDiagnostics(diagnostics, { API_TOKEN: 'SYNTHETIC_SECRET' });
  const frame = { protocolVersion: 8, type: 'ready', initialization: { environment: { status: 'available' }, capabilities: { communication: { status: 'unsupported' }, resume: { status: 'unsupported' }, recovery: { status: 'unsupported' } } }, diagnostics: summary };
  validateFrame(frame, 'adapter');
  assert.equal(JSON.stringify(frame).includes('SYNTHETIC_SECRET'), false);
  assert.equal(summary[0].code, 'diagnosticsSummarized');
  assert.match(summary[0].message, /^100 /);
  assert.equal(summary.find((entry) => entry.field === 'features')?.code, 'profileFieldIgnored');
});

// Test Value Gate: redaction may expand a valid diagnostic past either byte
// limit. Keep its code with an omission notice, but reject invalid raw input.
test('initialization diagnostics handle redaction expansion without accepting invalid input', () => {
  const diagnostic = { code: 'profileFieldIgnored', field: `features.base${'f'.repeat(499)}`, message: `base${'m'.repeat(2044)}` };
  const summary = summarizeDiagnostics([diagnostic], { API_TOKEN: 'base' });
  validateFrame({ protocolVersion: 8, type: 'ready', initialization: { environment: { status: 'available' }, capabilities: { communication: { status: 'unsupported' }, resume: { status: 'unsupported' }, recovery: { status: 'unsupported' } } }, diagnostics: summary }, 'adapter');
  assert.equal(summary[0].code, diagnostic.code);
  assert.equal(summary[0].field, undefined);
  assert.match(summary[0].message, /message omitted/);
  assert.match(summary[0].message, /field path omitted/);
  assert.equal(JSON.stringify(summary).includes('base'), false);
  assert.equal(Buffer.byteLength(diagnostic.message), 2048);
  assert.equal(Buffer.byteLength(diagnostic.field), 512);
  const fieldOnly = summarizeDiagnostics([{ ...diagnostic, message: 'Keep this safe diagnostic.' }], { API_TOKEN: 'base' });
  assert.ok(fieldOnly[0].message.includes('Keep this safe diagnostic.'));
  assert.equal(fieldOnly[0].field, undefined);
  const expanded = summarizeDiagnostics(Array.from({ length: 8 }, () => ({ code: diagnostic.code, message: 'base'.repeat(50) })), { API_TOKEN: 'base' });
  assert.equal(expanded[0].code, 'diagnosticsSummarized');
  assert.match(expanded[0].message, /^8\b/);
  validateFrame({ protocolVersion: 8, type: 'ready', initialization: { environment: { status: 'available' }, capabilities: { communication: { status: 'unsupported' }, resume: { status: 'unsupported' }, recovery: { status: 'unsupported' } } }, diagnostics: expanded }, 'adapter');
  const reducible = 'long-protected-value'.repeat(110);
  for (const invalid of [{ ...diagnostic, code: 'invalid-code' }, { ...diagnostic, message: reducible }, { ...diagnostic, field: 'f'.repeat(513) }, { ...diagnostic, field: 'features.\ninvalid' }]) {
    assert.throws(() => summarizeDiagnostics([invalid], { API_TOKEN: reducible }), { code: 'protocolInvalid' });
  }
});

// Test Value Gate: custom adapters using the common helper retain the same
// prohibition on Codex-only controls as other non-Codex adapters.
test('adapter without Codex rejects misplaced Codex configuration before negotiation', async (t) => {
  const f = await fixture(t, { codex: { cliSource: 'app', bypassHookTrust: true } });
  const result = await f.finish();
  assert.equal(result.code, 'protocolInvalid');
  assert.equal(result.state, 'failed');
  assert.equal(result.generationStarted, false);
  assert.equal(result.initialization, undefined);
  assert.equal(f.frames.some((frame) => frame.type === 'ready'), false);
});

// Test Value Gate: if backend cleanup hangs past the 25s closing watchdog,
// adapterMain must still emit the terminal result frame preserving generated text
// before the worker's 30s localStopTimeout discards it.
test('adapterMain preserves generated text when hung backend cleanup hits the closing timer', { timeout: testTimeoutMs }, async (t) => {
  const run = await fixture(t, { args: ['hungCleanupCompleted'] });
  await run.waitFor('closing');
  await run.advance(25000);
  const result = await run.finish();
  assert.equal(result.state, 'unknown');
  assert.equal(result.code, 'backendShutdownUnconfirmed');
  assert.equal(result.generationStarted, true);
  assert.equal(result.backendExitCode, 0);
  assert.equal(result.text, 'Completed report that must not be lost.');
});

test('codex-v8 preserves completed text and sessionId when thread/unsubscribe errors or exits early', { skip: process.platform === 'win32', timeout: 20000 }, async (t) => {
  const base = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-codex-unsub-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  for (const mode of ['rpc-error', 'exit-early']) {
    const dir = path.join(base, mode), bin = path.join(dir, 'bin'), runDir = path.join(dir, 'run');
    await fs.mkdir(bin, { recursive: true });
    await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}\n');
    await fs.writeFile(path.join(bin, 'codex'), `#!${process.execPath}
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("codex 0.1.0"); process.exit(0); }
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
createInterface({ input: process.stdin }).on("line", (l) => {
  const m = JSON.parse(l);
  if (m.method === "initialize") send({ id: m.id, result: { userAgent: "fake" } });
  else if (m.method === "thread/start") send({ id: m.id, result: { thread: { id: "thr-keep-1" }, model: "gpt-5" } });
  else if (m.method === "turn/start") {
    send({ id: m.id, result: { turn: { id: "turn-1" } } });
    setTimeout(() => {
      send({ method: "item/completed", params: { threadId: "thr-keep-1", turnId: "turn-1", item: { type: "agentMessage", phase: "final_answer", text: "PRESERVED_REPORT_BODY" } } });
      send({ method: "turn/completed", params: { threadId: "thr-keep-1", turnId: "turn-1", turn: { id: "turn-1", status: "completed" } } });
    }, 20);
  } else if (m.method === "thread/unsubscribe") {
    if (${JSON.stringify(mode)} === "rpc-error") { send({ id: m.id, error: { code: -32000, message: "err" } }); setTimeout(() => process.exit(0), 20); }
    else process.exit(0);
  }
});
`, { mode: 0o755 });
    const startFrame = {
      protocolVersion: 8, type: 'start',
      run: { id: 'TestRun0001', name: 't', deadlineAt: null },
      execution: { executor: 'codex' },
      codex: { cliSource: 'cli', bypassHookTrust: false },
      args: [], workspace: dir, prompt: 'hi', communication: false, resume: false, permissionMode: 'default',
      runtime: { directory: runDir },
    };
    const frames = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(scripts, 'adapters/codex-v8.mjs')], {
        cwd: dir, detached: true,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, AW_SUBAGENT_PROCESS_TOKEN: randomBytes(24).toString('hex') },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const frames = [];
      let buf = '';
      child.stdout.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (line) frames.push(JSON.parse(line));
        }
      });
      child.once('error', reject);
      child.once('close', () => resolve(frames));
      child.stdin.write(`${JSON.stringify(startFrame)}\n`);
    });
    const result = frames.at(-1);
    const answerIndex = frames.findIndex(({ type }) => type === 'answer');
    assert.deepEqual(frames[answerIndex], { protocolVersion: 8, type: 'answer', turnId: 'turn-1', text: 'PRESERVED_REPORT_BODY' });
    assert.ok(answerIndex < frames.findIndex(({ type }) => type === 'closing'));
    assert.equal(result.state, 'completed', mode);
    assert.equal(result.text, 'PRESERVED_REPORT_BODY', mode);
    assert.equal(result.sessionId, 'thr-keep-1', mode);
  }
});

test('adapterMain keeps localTreeStopUnconfirmed when beforeSubmission stop leaves a live tagged orphan', { skip: process.platform === 'win32', timeout: 20000 }, async (t) => {
  const dir = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-common-orphan-'));
  const bin = path.join(dir, 'bin'), runDir = path.join(dir, 'run'), orphanFile = path.join(dir, 'orphan.pid');
  await fs.mkdir(bin, { recursive: true });
  await fs.mkdir(runDir, { recursive: true, mode: 0o700 });
  let orphanPid;
  t.after(async () => {
    if (orphanPid) { try { process.kill(orphanPid, 'SIGKILL'); } catch {} }
    await fs.rm(dir, { recursive: true, force: true });
  });
  await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}\n');
  await fs.writeFile(path.join(bin, 'codex'), `#!${process.execPath}
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("codex 0.1.0"); process.exit(0); }
const rl = createInterface({ input: process.stdin });
rl.on("line", (l) => {
  if (JSON.parse(l).method === "initialize") {
    // Double-fork so the tagged daemon is already reparented outside codex's
    // ppid tree and POSIX process group before the test sends stop.
    spawnSync(process.execPath, ["-e", \`
      const { spawn } = require("node:child_process");
      const o = spawn(process.execPath, ["-e", "require('node:fs').writeFileSync(" + JSON.stringify(${JSON.stringify(orphanFile)}) + ", String(process.pid)); setInterval(()=>{},10000)"], { detached: true, stdio: "ignore", env: process.env });
      o.unref();
    \`], { stdio: "ignore", env: process.env });
  }
});
rl.on("close", () => process.exit(0));
`, { mode: 0o755 });
  const startFrame = {
    protocolVersion: 8, type: 'start',
    run: { id: 'TestRun0003', name: 't', deadlineAt: null },
    execution: { executor: 'codex' },
    codex: { cliSource: 'cli', bypassHookTrust: false },
    args: [], workspace: dir, prompt: 'hi', communication: false, resume: false, permissionMode: 'default',
    runtime: { directory: runDir },
  };
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scripts, 'adapters/codex-v8.mjs')], {
      cwd: dir, detached: true,
      env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, AW_SUBAGENT_PROCESS_TOKEN: randomBytes(24).toString('hex') },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const frames = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) frames.push(JSON.parse(line));
      }
    });
    const poll = setInterval(() => {
      fs.readFile(orphanFile, 'utf8').then((raw) => {
        orphanPid = Number(raw.trim());
        clearInterval(poll);
        setTimeout(() => child.stdin.write(`${JSON.stringify({ protocolVersion: 8, type: 'stop', reason: 'requested' })}\n`), 50);
      }).catch(() => {});
    }, 20);
    child.once('error', (error) => { clearInterval(poll); reject(error); });
    child.once('close', () => { clearInterval(poll); resolve(frames.find((frame) => frame.type === 'result')); });
    child.stdin.write(`${JSON.stringify(startFrame)}\n`);
  });
  assert.equal(result.state, 'failed');
  assert.equal(result.generationStarted, false);
  assert.equal(result.code, 'localTreeStopUnconfirmed');
});

test('private tools require explicit names and render both bindings without MCP', async () => {
  const communication = { status: 'enabled', transport: 'tool', passiveDelivery: 'in-turn' };
  const template = pathToFileURL(path.join(scripts, '../assets/communication-instructions.md'));
  const names = { sendTool: 'private__send_parent', receiveTool: 'private__receive_parent' };
  const prompt = await renderCommunicationInstructions(communication, undefined, names, template);
  assert.match(prompt, /private__send_parent/u);
  assert.match(prompt, /private__receive_parent/u);
  assert.doesNotMatch(prompt, /MCP|@@|MESSAGE_FILE/iu);
  for (const bindings of [{}, { ...names, serverName: 'private' }, { ...names, sendTool: 'a b' }, { ...names, receiveTool: '' }]) {
    await assert.rejects(renderCommunicationInstructions(communication, undefined, bindings, template), { code: 'runtimeResourceInvalid' });
  }
});
