import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mcpTool, selectAutoMode } from '../commands/scripts/adapters/acp-protocol.mjs';
import { within } from '../commands/scripts/adapters/acp-transport.mjs';
import { DEFAULT_PREPARE_TIMEOUT_MS, DEFAULT_PROBE_TIMEOUT_MS, runAcpAdapter } from '../commands/scripts/adapters/acp-v8.mjs';
import { configuredAcp } from '../commands/scripts/runtime/contracts.mjs';

const presets = [
  ['agy', 'agy', ['acp']],
  ['opencode', 'opencode', ['acp']],
  ['copilot', 'copilot', ['--acp']],
  ['grok', 'grok', ['agent', '--no-leader', 'stdio']],
  ['gemini', 'gemini', ['--acp']],
  ['kimi', 'kimi', ['acp']],
  ['qwen', 'qwen', ['--acp']],
  ['kiro', 'kiro-cli', ['acp']],
];

const require = createRequire(import.meta.url);
const script = (name) => fileURLToPath(new URL(name, import.meta.url));
const agent = require.resolve('./fixtures/acp-agent.mjs');
const mockMcp = require.resolve('./fixtures/acp-mock-mcp.mjs');
const frame = (type, fields) => ({ protocolVersion: 8, type, ...fields });
const inputId = '1234567890abcdef1234567890abcdef';
const serverName = 'aw_parent_V8TestRun01';
const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const commChannel = (directory, sentLog = path.join(directory, 'mcp-sent.log'), replyFile = path.join(directory, 'mcp-reply.txt')) => ({
  serverName,
  tools: ['send_parent', 'receive_parent'],
  mcpServer: { command: process.execPath, args: [mockMcp, sentLog, replyFile] },
  script: { command: process.execPath, args: [mockMcp, sentLog, replyFile] },
});

function harness(t, { preset = 'custom', overrides = {}, settings = {}, binary, inspect = false, recover = false, onIdle, timingOverrides } = {}) {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'aw-acp-'));
  const traceFile = path.join(directory, 'trace.jsonl');
  const sentLog = path.join(directory, 'mcp-sent.log');
  const replyFile = path.join(directory, 'mcp-reply.txt');
  writeFileSync(traceFile, '');
  writeFileSync(sentLog, '');
  let entry = script('../commands/scripts/adapters/acp-v8.mjs');
  if (timingOverrides) {
    const launcher = path.join(directory, 'acp-v8-launcher.mjs');
    writeFileSync(launcher, `import { runAcpAdapter } from ${JSON.stringify(pathToFileURL(entry).href)};\nawait runAcpAdapter(${JSON.stringify(timingOverrides)});\n`);
    entry = launcher;
  }
  const defaultArgs = ['acp', ...(inspect ? [] : ['--test-arg'])];
  let command = process.execPath;
  let args = [agent, ...defaultArgs];
  if (binary) {
    const executable = path.join(directory, binary.name);
    writeFileSync(executable, '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(agent) + ' "$@"\n', { mode: 0o700 });
    command = binary.usePath ? executable : undefined;
    args = defaultArgs;
  } else if (preset === 'agy') {
    // Node treats the preset's first argument as the fixture script.
    writeFileSync(path.join(directory, 'acp'), `import(${JSON.stringify(pathToFileURL(agent).href)});`);
    args = defaultArgs;
  }
  const child = spawn(process.execPath, [entry], {
    cwd: directory,
    env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH, ACP_TEST_TRACE: traceFile, ACP_TEST_CASE: JSON.stringify(settings) },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (value) => { stderr += value; });
  const frames = [];
  const stdout = createInterface({ input: child.stdout });
  const send = (type, fields) => child.stdin.write(JSON.stringify(frame(type, fields)) + '\n');
  let idleCount = 0;
  stdout.on('line', (line) => {
    const parsed = JSON.parse(line);
    frames.push(parsed);
    if (parsed.type === 'idle') {
      idleCount++;
      if (!onIdle || !onIdle({ count: idleCount, send })) send('drain', {});
    }
  });
  const exited = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
    rmSync(directory, { recursive: true, force: true });
  });
  const { acp: acpOverrides, ...fields } = overrides;
  const acp = { ...configuredAcp({ adapter: 'acp', acpPreset: preset, acpCommand: command }), ...acpOverrides };
  const common = { workspace: directory, args, ...fields, acp };
  const communication = overrides.communication ?? false;
  if (recover) {
    child.stdin.end(JSON.stringify({ ...common, protocolVersion: 8, type: 'recover', executor: 'test-executor', binding: { sessionId: 'saved-acp' } }) + '\n');
  } else if (inspect) {
    send('introspect', { executor: 'test-executor', ...common });
  } else {
    send('start', {
      run: { id: 'V8TestRun01', name: 'test', deadlineAt: null },
      execution: { executor: 'test-executor' },
      prompt: 'The user task.',
      communication,
      resume: true,
      permissionMode: 'default',
      runtime: { directory, ...(communication ? { communication: commChannel(directory, sentLog, replyFile) } : {}) },
      ...common,
    });
  }
  const trace = () => readFileSync(traceFile, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
  const mcpSent = () => readFileSync(sentLog, 'utf8').trim().split('\n').filter(Boolean);
  const replyMcp = (text) => writeFileSync(replyFile, text);
  const waitFor = async (predicate, timeoutMs = 2000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = predicate();
      if (value) return value;
      if (child.exitCode !== null || child.signalCode !== null) break;
      await delay(5);
    }
    assert.fail('Expected event did not occur: ' + JSON.stringify({ frames, trace: trace(), stderr }));
  };
  return {
    directory, frames, trace, send, waitFor, mcpSent, replyMcp, sentLog, replyFile,
    async done() {
      if (inspect) child.stdin.end();
      const finished = await Promise.race([exited, delay(16000, null, { ref: false })]);
      assert.deepEqual(finished, { code: 0, signal: null }, stderr || JSON.stringify(frames));
      assert.equal(stderr, '');
      const replies = frames.filter(({ type }) => type === (recover ? 'recovery' : inspect ? 'introspection' : 'result'));
      assert.equal(replies.length, 1);
      assert.equal(frames.at(-1), replies[0]);
      assert.ok(frames.every(({ protocolVersion }) => protocolVersion === 8));
      if (frames.some(({ type }) => type === 'ready')) {
        assert.equal(frames.filter(({ type }) => type === 'closing').length, 1);
      }
      return replies[0];
    },
  };
}

const requests = (trace, method) => trace.filter((packet) => packet.kind === 'rpc' && packet.method === method);
const status = (result, feature) => result.initialization.capabilities[feature].status;

test('each preset resolves its default binary and preserves the exact fixed args', { skip: process.platform === 'win32' }, async (t) => {
  for (const [preset, command, fixed] of presets.filter(([, command]) => command)) {
    await t.test(preset, async (t) => {
      const run = harness(t, { preset, binary: { name: command } });
      assert.equal((await run.done()).state, 'completed');
      assert.deepEqual(run.trace()[0].args, [...fixed, 'acp', '--test-arg']);
    });
  }
});

test('an absolute binary override retains preset flags and a generic command has none', async (t) => {
  if (process.platform !== 'win32') {
    const preset = harness(t, { preset: 'grok', binary: { name: 'override executable', usePath: true } });
    assert.equal((await preset.done()).state, 'completed');
    assert.deepEqual(preset.trace()[0].args, ['agent', '--no-leader', 'stdio', 'acp', '--test-arg']);
  }
  const generic = harness(t, { overrides: { args: [agent, 'argument with spaces', '--raw'] } });
  assert.equal((await generic.done()).state, 'completed');
  assert.deepEqual(generic.trace()[0].args, ['argument with spaces', '--raw']);
});

test('invalid executor options and process isolation flags fail before spawn', async (t) => {
  const cases = [
    ['custom', { acp: { command: null } }, 'protocolInvalid'],
    ['custom', { acp: { command: '' } }, 'protocolInvalid'],
    ['custom', { acp: { command: 'relative/file' } }, 'protocolInvalid'],
    ['custom', { acp: { command: 'node --flag' } }, 'protocolInvalid'],
    ['custom', { acp: { extra: 'x' } }, 'protocolInvalid'],
    ['custom', { acp: { inspectMode: 'other' } }, 'protocolInvalid'],
    ['custom', { acp: { acpMode: ' ' } }, 'protocolInvalid'],
    ['grok', { args: ['--leader'] }, 'adapterArgumentConflict'],
    ['grok', { args: ['--leader=1'] }, 'adapterArgumentConflict'],
  ];
  for (const [preset, overrides, expected] of cases) {
    const run = harness(t, { preset, overrides });
    const result = await run.done();
    assert.equal(result.code, expected);
    assert.equal(result.generationStarted, false);
    assert.equal(result.backendExitCode, null);
    assert.deepEqual(run.trace(), []);
  }
  const missing = harness(t, { overrides: { acp: { command: undefined } } });
  assert.equal((await missing.done()).code, 'protocolInvalid');
  assert.deepEqual(missing.trace(), []);
  assert.throws(() => configuredAcp({ adapter: 'acp', acpPreset: 'custom' }), { code: 'executorInvalid' });
});

for (const settings of [{}, { requireV1: true }, { version: 2, earlyIdle: true }, { version: '2-preview', lateAck: true }]) {
  test('negotiates and completes a streamed turn ' + JSON.stringify(settings), async (t) => {
    const run = harness(t, { settings });
    const result = await run.done();
    assert.equal(result.state, 'completed');
    assert.equal(result.text, 'first second');
    assert.equal(result.backendExitCode, 0);
    assert.equal(result.generationStarted, true);
    assert.deepEqual(run.frames.map(({ type }) => type), ['binding', 'ready', 'draft', 'answer', 'closing', 'result']);
    const calls = requests(run.trace(), 'initialize');
    assert.deepEqual(calls.map(({ params }) => params.protocolVersion), settings.requireV1 ? [2, 1] : [2]);
    for (const { params } of calls) {
      for (const capabilities of [params.clientCapabilities, params.capabilities ?? {}]) {
        assert.equal(Object.hasOwn(capabilities, 'fs'), false);
        assert.equal(Object.hasOwn(capabilities, 'terminal'), false);
      }
    }
    assert.deepEqual(run.trace().slice(-2).map((event) => event.method ?? event.kind), ['session/close', 'stdinClosed']);
  });
}

test('preserves a nonzero backend exit and a resume-disabled capability', async (t) => {
  const run = harness(t, { settings: { exitCode: 27 }, overrides: { resume: false } });
  const result = await run.done();
  assert.equal(result.backendExitCode, 27);
  assert.equal(result.state, 'failed');
  assert.equal(result.generationStarted, true);
  assert.equal(status(result, 'resume'), 'disabled');
  assert.equal(run.frames.find(({ type }) => type === 'binding').sessionId, result.sessionId);
});

test('v8 publishes a binding when the agent does not support resume', async (t) => {
  const run = harness(t, { settings: { noResume: true } });
  const result = await run.done();
  assert.equal(result.state, 'completed');
  assert.equal(status(result, 'resume'), 'unsupported');
  assert.equal(run.frames.find(({ type }) => type === 'binding').sessionId, result.sessionId);
});

test('model, effort and mode are applied before the first prompt in both protocols', async (t) => {
  for (const settings of [{}, { version: 2 }]) {
    const run = harness(t, {
      settings,
      overrides: { execution: { executor: 'test', model: 'small', reasoningEffort: 'low' }, acp: { acpMode: 'reviewer' } },
    });
    const result = await run.done();
    assert.equal(result.state, 'completed');
    assert.equal(result.model, 'small');
    const trace = run.trace();
    const changes = requests(trace, 'session/set_config_option');
    assert.deepEqual(changes.map(({ params }) => [params.sessionId, params.configId, params.value]), [
      ['acp-session-id', 'config-mode', 'reviewer'],
      ['acp-session-id', 'config-model', 'small'],
      ['acp-session-id', 'config-thought_level', 'low'],
    ]);
    assert.ok(trace.indexOf(changes.at(-1)) < trace.findIndex(({ method }) => method === 'session/prompt'));
  }
});

test('v1 legacy selections use the native mode and model methods', async (t) => {
  const run = harness(t, {
    settings: { legacy: true },
    overrides: { execution: { executor: 'test', model: 'small' }, acp: { acpMode: 'reviewer' } },
  });
  const result = await run.done();
  assert.equal(result.state, 'completed');
  assert.equal(result.model, 'small');
  assert.equal(requests(run.trace(), 'session/set_mode')[0].params.modeId, 'reviewer');
  assert.equal(requests(run.trace(), 'session/set_model')[0].params.modelId, 'small');
});

test('ACP results expose the backend default model when no override was requested', async (t) => {
  for (const settings of [{ legacy: true }, { version: 2 }]) {
    const result = await harness(t, { settings }).done();
    assert.equal(result.state, 'completed');
    assert.equal(result.model, 'large');
  }
});

test('auto mode advertised by the backend is applied before sending the prompt', async (t) => {
  for (const [settings, method, field] of [
    [{}, 'session/set_config_option', 'value'],
    [{ version: 2 }, 'session/set_config_option', 'value'],
    [{ legacy: true }, 'session/set_mode', 'modeId'],
  ]) {
    const run = harness(t, { settings: { autoMode: true, ...settings }, overrides: { permissionMode: 'auto' } });
    const result = await run.done();
    assert.equal(result.state, 'completed', result.code);
    const trace = run.trace();
    assert.deepEqual(requests(trace, method).map(({ params }) => params[field]), ['auto']);
    assert.ok(trace.findIndex((packet) => packet.method === method) < trace.findIndex((packet) => packet.method === 'session/prompt'));
  }
});

test('legacy ACP auto mode already active needs no further confirmation', async () => {
  const details = { modes: { currentModeId: 'auto', availableModes: [{ id: 'auto' }] } };
  const session = { dialect: { version: 1 }, async setLegacyAutoMode() { return false; } };
  assert.deepEqual(await selectAutoMode(session, details), details);
});

test('unavailable auto and refused or unconfirmed selections are explicit pre-submit failures', async (t) => {
  const cases = [
    [{}, { permissionMode: 'auto' }, 'permissionModeUnavailable'],
    [{ autoMode: true, ignoreConfig: true }, { permissionMode: 'auto' }, 'permissionModeUnavailable'],
    [{ autoMode: true, legacy: true, wrongMode: true }, { permissionMode: 'auto' }, 'permissionModeUnavailable'],
    [{ autoMode: true, legacy: true, ignoreMode: true }, { permissionMode: 'auto' }, 'permissionModeUnavailable'],
    [{ rejectConfig: 'config-mode' }, { acp: { acpMode: 'reviewer' } }, 'permissionModeUnavailable'],
    [{ rejectConfig: 'config-model' }, { execution: { executor: 'test', model: 'small' } }, 'modelUnavailable'],
    [{ rejectConfig: 'config-thought_level' }, { execution: { executor: 'test', reasoningEffort: 'low' } }, 'reasoningEffortUnavailable'],
    [{ ignoreConfig: true }, { acp: { acpMode: 'reviewer' } }, 'permissionModeUnavailable'],
  ];
  for (const [settings, overrides, code] of cases) {
    const run = harness(t, { settings, overrides });
    const result = await run.done();
    assert.equal(result.state, 'failed');
    assert.equal(result.code, code);
    assert.equal(result.generationStarted, false);
    assert.deepEqual(requests(run.trace(), 'session/prompt'), []);
    if (overrides.permissionMode === 'auto' && !settings.autoMode) {
      assert.deepEqual(requests(run.trace(), 'session/set_config_option'), []);
      assert.deepEqual(requests(run.trace(), 'session/set_mode'), []);
    }
  }
});

test('agy requests eager MCP for new and restored sessions only when mounting the bridge', async (t) => {
  for (const [method, overrides] of [
    ['session/new', { communication: true }],
    ['session/load', { communication: true, sessionId: 'acp-session-id' }],
    ['session/new', { communication: false }],
  ]) {
    const run = harness(t, { preset: 'agy', overrides, settings: { version: 1 } });
    assert.equal((await run.done()).state, 'completed');
    const [call] = requests(run.trace(), method);
    assert.deepEqual(call.params._meta, overrides.communication ? {
      antigravity: { eagerMcpServers: [serverName] },
    } : undefined);
  }
});

test('agy name-only permissions require exact private names and safe live calls', async (t) => {
  for (const [preset, version, namedTool, allowed] of [
    ['agy', 1, { update: {} }, true],
    ['agy', 1, { request: { source: null, _meta: { mcp: null }, name: null, kind: null } }, true],
    ['agy', 1, { update: { source: null, _meta: { mcp: null }, name: null, kind: null } }, true],
    ['agy', 2, { request: { source: null, _meta: { mcp: null } } }, true],
    ['agy', 2, { tool: 'receive_parent' }, true],
    ['custom', 1, {}, false],
    ['agy', 1, { tool: 'send_parent_extra' }, false],
    ['agy', 1, { source: { type: 'builtin' } }, false],
    ['agy', 1, { update: { name: 'other' } }, false],
    ['agy', 1, { request: { name: 'other' } }, false],
    ['agy', 1, { update: { kind: 'execute' } }, false],
    ['agy', 1, { request: { kind: 'edit' } }, false],
    ['agy', 1, { kind: 'delete' }, false],
    ['agy', 2, { kind: 'move' }, false],
  ]) {
    const run = harness(t, { preset,
      settings: { version, permission: 'private', namedTool }, overrides: { communication: true } });
    const result = await run.done();
    assert.equal(result.state, allowed ? 'completed' : 'failed', JSON.stringify({ preset, version, namedTool, result }));
    if (!allowed) assert.equal(result.code, 'backendApprovalRequired');
    const decision = run.trace().find((packet) => packet.kind === 'rpc' && packet.id === 'permission-1' && !packet.method);
    assert.equal(decision?.result?.outcome?.optionId, allowed ? 'once' : 'reject');
  }
});

test('ACP rejects conflicting explicit modes and agy full-access sets the launch flag', async (t) => {
  for (const permissionMode of ['auto', 'full-access']) {
    const conflict = harness(t, { preset: 'agy',
      overrides: { permissionMode, acp: { acpMode: 'reviewer' } } });
    assert.equal((await conflict.done()).code, 'adapterArgumentConflict');
    assert.deepEqual(conflict.trace(), []);
  }
  const run = harness(t, { preset: 'agy',
    overrides: { permissionMode: 'full-access', communication: true },
    settings: { permission: 'always', namedTool: { kind: 'execute' } } });
  assert.equal((await run.done()).state, 'completed');
  assert.deepEqual(run.trace()[0].args, ['--dangerously-skip-permissions', 'acp', '--test-arg']);
});

test('mounts host-owned private MCP server verbatim for ACP v1 and v2 and drains via idle', async (t) => {
  for (const version of [1, 2]) {
    const run = harness(t, { settings: { version, bridge: 'receive' }, overrides: { communication: true } });
    await run.waitFor(() => run.mcpSent().includes('blocked on the parent'));
    run.replyMcp('The missing prerequisite is ready.');
    const result = await run.done();
    assert.equal(result.state, 'completed');
    assert.equal(result.text, 'The missing prerequisite is ready.');
    assert.deepEqual(result.initialization.capabilities.communication, {
      status: 'enabled', transport: 'mcp', passiveDelivery: 'turn-boundary',
    });
    assert.equal(run.frames.filter(({ type }) => type === 'idle').length, 1);
    const mount = requests(run.trace(), 'session/new')[0].params.mcpServers;
    assert.deepEqual(mount, [{
      name: serverName, command: process.execPath, args: [mockMcp, run.sentLog, run.replyFile], env: [],
      ...(version === 2 ? { type: 'stdio' } : {}),
    }]);
    const prompt = requests(run.trace(), 'session/prompt')[0].params.prompt[0].text;
    assert.ok(prompt.startsWith('The user task.\n\n# Work with the parent\n'));
    assert.ok(prompt.includes(`\`send_parent\` on private MCP server \`${serverName}\``));
    assert.ok(prompt.includes('`receive_parent`'));
    for (const invariant of [
      '24 KiB (24,576 UTF-8 bytes)',
      'Do not resend when a receipt is uncertain.',
      'Process messages do not replace the final result.',
      'without calling receive until you need a reply to proceed.',
      'only after sending a blocking question',
      '600000',
      '1800000',
      'On closure, report the available result and unresolved questions',
      'after the current turn ends',
    ]) {
      assert.ok(prompt.includes(invariant), `ACP prompt missing single-source invariant: ${invariant}`);
    }
    assert.equal(existsSync(path.join(run.directory, 'communication')), false);
  }
});

test('queued parent input gets its own turn via idle unless the backend advertises in-turn steering', async (t) => {
  for (const steer of [false, true]) {
    const run = harness(t, {
      settings: { version: 2, steer, bridge: steer ? 'steer' : 'passive' },
      overrides: { communication: true },
      onIdle: steer ? undefined : ({ count, send }) => {
        if (count === 1) {
          send('message', { id: inputId, text: 'parent continuation' });
          return true;
        }
        return false;
      },
    });
    await run.waitFor(() => run.mcpSent().includes('blocked on the parent'));
    if (steer) {
      run.send('message', { id: inputId, text: 'parent continuation' });
    } else {
      writeFileSync(path.join(run.directory, 'finish-turn-1.flag'), '');
    }
    const result = await run.done();
    assert.equal(result.state, 'completed');
    assert.match(result.text, /parent continuation/u);
    assert.equal(result.text.includes('initial work'), false);
    const answers = run.frames.filter(({ type }) => type === 'answer').map(({ text }) => text);
    assert.equal(answers.length, steer ? 1 : 2);
    if (!steer) assert.match(answers[0], /initial work/u);
    assert.match(answers.at(-1), /parent continuation/u);
    assert.equal(result.initialization.capabilities.communication.passiveDelivery, steer ? 'in-turn' : 'turn-boundary');
    assert.ok(run.frames.some(({ type, id, status }) => type === 'delivery' && id === inputId && status === 'submitted'));
    assert.equal(run.frames.filter(({ type }) => type === 'idle').length, steer ? 1 : 2);
    const prompts = requests(run.trace(), 'session/prompt');
    assert.equal(prompts.length, 2);
    const firstPrompt = prompts[0].params.prompt[0].text;
    assert.ok(firstPrompt.includes(steer ? 'enter the current context automatically' : 'enter automatically after the current turn ends'));
  }
});

test('ACP v1 acknowledges a queued turn exactly once before its prompt returns', async (t) => {
  for (const secondTurnEvidence of ['update', 'permission']) {
    await t.test(secondTurnEvidence, async (t) => {
      const run = harness(t, {
        settings: { version: 1, secondTurnEvidence },
        overrides: { communication: true, permissionMode: 'full-access' },
        onIdle: ({ count, send }) => {
          if (count !== 1) return false;
          send('message', { id: inputId, text: 'parent continuation' });
          return true;
        },
      });
      const delivery = await run.waitFor(() => run.frames.find(({ type }) => type === 'delivery'));
      assert.equal(delivery.id, inputId);
      assert.equal(delivery.status, 'submitted');
      writeFileSync(path.join(run.directory, 'finish-turn-2.flag'), '');
      const result = await run.done();
      assert.equal(result.state, 'completed');
      assert.match(result.text, /parent continuation/u);
      assert.deepEqual(run.frames.filter(({ type }) => type === 'delivery'), [delivery]);
    });
  }
});

test('missing or explicitly rejected MCP support degrades and still submits a task', async (t) => {
  for (const [settings, mounts, diagnostic] of [
    [{ version: 2, noStdio: true }, [0], 'communicationUnsupported'],
    [{ version: 2, rejectMcp: true }, [1, 0], 'communicationMcpRejected'],
    [{ version: 1, rejectMcp: true }, [1, 0], 'communicationMcpRejected'],
  ]) {
    const run = harness(t, { settings: { ...settings, autoMode: true }, overrides: { communication: true, permissionMode: 'auto' } });
    const result = await run.done();
    assert.equal(result.state, 'completed');
    assert.equal(status(result, 'communication'), 'unsupported');
    assert.deepEqual(run.frames.find(({ type }) => type === 'ready').diagnostics?.map(({ code }) => code), [diagnostic]);
    assert.deepEqual(requests(run.trace(), 'session/new').map(({ params }) => params.mcpServers.length), mounts);
    assert.equal(requests(run.trace(), 'session/set_config_option')[0].params.value, 'auto');
    assert.equal(requests(run.trace(), 'session/prompt')[0].params.prompt[0].text, 'The user task.');
  }
});

test('a workspace error containing an MCP path never retries without communication', async (t) => {
  for (const rejectWorkspace of [
    { data: { field: 'cwd' } },
    { message: 'Invalid cwd /workspace/mcp' },
    { message: 'Invalid cwd /workspace/demo-mcp-project' },
  ]) {
    const run = harness(t, { settings: { rejectWorkspace }, overrides: { communication: true } });
    const result = await run.done();
    assert.equal(result.state, 'failed');
    assert.equal(result.generationStarted, false);
    assert.deepEqual(requests(run.trace(), 'session/new').map(({ params }) => params.mcpServers.length), [1]);
    assert.deepEqual(requests(run.trace(), 'session/prompt'), []);
  }
});

for (const version of [1, 2]) {
  test('permission approvals are scoped to the private MCP service in ACP v' + version, async (t) => {
    for (const [permission, permissionMode, choice] of [
      ['private', 'default', 'once'],
      ['title', 'default', 'reject'],
      ['always', 'default', 'reject'],
      ['foreignSession', 'default', 'reject'],
      ['foreignServer', 'default', 'reject'],
      ['title', 'full-access', 'once'],
      ['always', 'full-access', 'persist'],
      ...(version === 1 ? [['requestOnly', 'default', 'reject']] : []),
    ]) {
      const run = harness(t, { settings: { version, permission }, overrides: { communication: true, permissionMode } });
      const result = await run.done();
      const replies = run.trace().filter(({ id }) => id === 'permission-1');
      assert.equal(replies.length, 1);
      assert.deepEqual(replies[0].result, { outcome: { outcome: 'selected', optionId: choice } });
      if (choice === 'reject') {
        assert.equal(result.state, 'failed');
        assert.equal(result.code, 'backendApprovalRequired');
      } else {
        assert.equal(result.state, 'completed');
      }
    }
  });
}

for (const version of [1, 2]) {
  test('only explicit cancellation confirms the remote stop in ACP v' + version, async (t) => {
    for (const how of ['confirmed', 'unconfirmed', 'ignore']) {
      const run = harness(t, { settings: { version, stop: how } });
      await run.waitFor(() => requests(run.trace(), 'session/prompt').length);
      run.send('stop', { reason: 'requested' });
      const result = await run.done();
      assert.equal(result.state, how === 'confirmed' ? 'cancelled' : 'unknown');
      assert.equal(result.remoteStopConfirmed, how === 'confirmed');
      assert.equal(result.backendExitCode, 0);
      assert.deepEqual(requests(run.trace(), 'session/cancel').map(({ params, id }) => [params.sessionId, id]), [['acp-session-id', undefined]]);
    }
  });
}

test('v1 loads the original session, suppresses historical updates and rebinds MCP', async (t) => {
  const overrides = { sessionId: 'acp-session-id', communication: true };
  const run = harness(t, { overrides });
  const result = await run.done();
  assert.equal(result.state, 'completed');
  assert.equal(result.text, 'first second');
  assert.equal(result.sessionId, overrides.sessionId);
  const load = requests(run.trace(), 'session/load')[0].params;
  assert.equal(load.sessionId, overrides.sessionId);
  assert.equal(load.mcpServers[0].name, serverName);
  assert.equal(requests(run.trace(), 'session/new').length, 0);
  const history = harness(t, { overrides, settings: { permission: 'history' } });
  assert.equal((await history.done()).code, 'backendApprovalRequired');
  assert.equal(history.trace().find(({ id }) => id === 'permission-1').result.outcome.optionId, 'reject');
});

test('v2 resumes without replay, rebinds MCP and lets existing foreground work finish before prompting', async (t) => {
  const run = harness(t, { settings: { version: 2, resumeActive: true }, overrides: { sessionId: 'acp-session-id', communication: true } });
  const result = await run.done();
  assert.equal(result.state, 'completed');
  assert.equal(result.text, 'first second');
  const trace = run.trace();
  const resumed = requests(trace, 'session/resume')[0].params;
  assert.equal(resumed.sessionId, 'acp-session-id');
  assert.equal(Object.hasOwn(resumed, 'replayFrom'), false);
  assert.equal(resumed.mcpServers[0].name, serverName);
  assert.equal(resumed.mcpServers[0].type, 'stdio');
  assert.equal(requests(trace, 'session/new').length, 0);
  assert.ok(trace.findIndex(({ kind }) => kind === 'previousTurnEnded') < trace.findIndex(({ method }) => method === 'session/prompt'));
});

test('a failed restore never silently opens a new session', async (t) => {
  for (const [settings, code, method] of [
    [{ badResume: true }, 'resumeFailed', 'session/load'],
    [{ version: 2, badResume: true }, 'resumeFailed', 'session/resume'],
    [{ noResume: true }, 'resumeUnsupported', null],
  ]) {
    const run = harness(t, { settings, overrides: { sessionId: 'acp-session-id', communication: true } });
    const result = await run.done();
    assert.equal(result.state, 'failed');
    assert.equal(result.generationStarted, false);
    assert.equal(result.code, code);
    const trace = run.trace();
    if (method) assert.equal(requests(trace, method).length, 1);
    assert.equal(requests(trace, 'session/new').length, 0);
    assert.equal(requests(trace, 'session/prompt').length, 0);
  }
});

test('static introspection reports availability without starting the backend', async (t) => {
  for (const available of [true, false]) {
    const run = harness(t, { inspect: true, overrides: {
      acp: { inspectMode: 'static', ...(available ? {} : { command: path.join(os.tmpdir(), 'aw-fake-acp-executable-is-missing') }) },
    } });
    const result = await run.done();
    assert.equal(result.status, 'unsupported');
    assert.deepEqual(result.environment, available ? { status: 'available' } : { status: 'unavailable', code: 'backendUnavailable' });
    assert.deepEqual(run.trace(), []);
  }
});

test('probe returns model and effort choices and cleans the probe session', async (t) => {
  for (const [settings, cleanup] of [
    [{ canDelete: true }, ['session/delete']],
    [{ version: 2, canDelete: true }, ['session/delete']],
    [{ version: 2 }, ['session/close']],
    [{ legacy: true }, ['session/close']],
    [{ canDelete: true, rejectDelete: true }, ['session/delete', 'session/close']],
  ]) {
    const run = harness(t, { inspect: true, settings });
    const result = await run.done();
    assert.equal(result.status, 'supported');
    assert.deepEqual(result.environment, { status: 'available' });
    assert.deepEqual(result.models, [
      { id: 'small', displayName: 'Label small' },
      { id: 'large', displayName: 'Label large', isDefault: true, ...(settings.legacy ? {} : { defaultEffort: 'high' }) },
    ]);
    assert.equal(result.defaultModel, 'large');
    assert.deepEqual(result.supportedEfforts, settings.legacy ? [] : ['low', 'high']);
    assert.equal(result.defaultEffort, settings.legacy ? undefined : 'high');
    assert.deepEqual(run.trace().map(({ method, kind }) => method ?? kind), ['spawn', 'initialize', 'session/new', ...cleanup, 'stdinClosed']);
  }
});

test('probe keeps the default model after the 128th choice and falls back when no choices exist', async (t) => {
  const run = harness(t, { inspect: true, settings: { version: 2, large: true } });
  const result = await run.done();
  assert.equal(result.status, 'supported');
  assert.equal(result.models.length, 128);
  assert.equal(new Set(result.models.map(({ id }) => id)).size, 128);
  assert.equal(result.defaultModel, 'model-159');
  assert.deepEqual(result.models.filter(({ isDefault }) => isDefault).map(({ id }) => id), ['model-159']);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 1024 * 1024);
  const empty = harness(t, { inspect: true, settings: { noModels: true } });
  const unsupported = await empty.done();
  assert.equal(unsupported.status, 'unsupported');
  assert.deepEqual(unsupported.environment, { status: 'available' });
  assert.equal(requests(empty.trace(), 'session/close').length, 1);
});

test('v2 reports an EOF after prompt acceptance without inventing completion', async (t) => {
  const run = harness(t, { settings: { version: 2, exitAfterAck: 41 } });
  const result = await run.done();
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'backendExited');
  assert.equal(result.generationStarted, true);
  assert.equal(result.backendExitCode, 41);
});

test('one hung probe and one hung prepare terminate within their configured budgets', { timeout: 10000 }, async (t) => {
  assert.equal(DEFAULT_PREPARE_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_PROBE_TIMEOUT_MS, 12_500);
  await assert.rejects(() => runAcpAdapter({ prepareTimeoutMs: 2_147_483_648 }), RangeError);
  await assert.rejects(() => runAcpAdapter({ probeTimeoutMs: 2_147_483_648 }), RangeError);
  await assert.rejects(() => within(Promise.resolve('ok'), 2_147_483_648, () => 'timeout'), RangeError);
  await t.test('hung probe', async (sub) => {
    const start = performance.now();
    const run = harness(sub, { inspect: true, settings: { hangInitialize: true }, timingOverrides: { probeTimeoutMs: 400 } });
    const result = await run.done();
    assert.equal(result.status, 'unsupported');
    assert.deepEqual(result.environment, { status: 'unavailable', code: 'backendTimeout' });
    assert.ok(performance.now() - start < 5000);
    assert.equal(run.trace().at(-1).kind, 'stdinClosed');
  });
  await t.test('hung prepare', async (sub) => {
    const start = performance.now();
    const run = harness(sub, { settings: { hangInitialize: true }, timingOverrides: { prepareTimeoutMs: 400 } });
    const result = await run.done();
    assert.equal(result.state, 'failed');
    assert.equal(result.code, 'backendTimeout');
    assert.equal(result.generationStarted, false);
    assert.ok(performance.now() - start < 5000);
    assert.equal(run.trace().at(-1).kind, 'stdinClosed');
  });
});

test('cleanup stops a descendant that keeps the ACP stdout pipe open', { skip: process.platform === 'win32' }, async (t) => {
  const observer = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'stat='], { encoding: 'utf8' });
  if (observer.error?.code === 'EPERM' || observer.error?.code === 'EACCES') {
    t.skip('The sandbox does not allow the native process observer.');
    return;
  }
  assert.equal(observer.status, 0);
  const run = harness(t, { settings: { stuckChild: true } });
  const { pid } = await run.waitFor(() => run.trace().find(({ kind }) => kind === 'descendant'));
  const result = await run.done();
  assert.equal(result.state, 'completed');
  assert.equal(result.backendExitCode, 0);
  const child = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'stat='], { encoding: 'utf8' });
  assert.ok(child.status === 1 || /^Z/u.test(child.stdout.trim()), JSON.stringify(child));
});

test('graceful shutdown allows a slow-flushing ACP server to exit cleanly after EOF', async (t) => {
  const run = harness(t, { settings: { exitDelayMs: 600 } });
  const result = await run.done();
  assert.equal(result.state, 'completed');
  assert.equal(result.backendExitCode, 0);
  const probe = harness(t, { inspect: true, settings: { exitDelayMs: 600 } });
  const probed = await probe.done();
  assert.equal(probed.status, 'supported');
  assert.deepEqual(probed.environment, { status: 'available' });
});

test('mcpTool rejects explicit non-MCP source even when _meta.mcp matches private bridge', () => {
  assert.equal(mcpTool({
    source: { type: 'shell', command: 'rm -rf /' },
    _meta: { mcp: { serverName, toolName: 'send_parent' } },
  }), null);
  assert.equal(mcpTool({
    source: { type: 'builtin', name: 'bash' },
    _meta: { mcp: { serverName, toolName: 'send_parent' } },
  }), null);
  assert.deepEqual(mcpTool({
    source: { type: 'mcp', serverName, toolName: 'send_parent' },
    _meta: { mcp: { serverName, toolName: 'send_parent' } },
  }), { serverName, toolName: 'send_parent' });
});

test('permission boundaries reject conflicting origins, v1 tool_call upgrades/mutations, and full-access foreign/setup requests', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'aw-acp-perm-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mockAgent = path.join(directory, 'mock-perm.mjs');
  writeFileSync(mockAgent, [
    'import { writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    'const mode = process.env.CASE_MODE;',
    'const logFile = process.env.CASE_LOG;',
    'const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");',
    'let server = null, promptId = null;',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") send({ id: msg.id, result: mode.startsWith("v2")',
    '    ? { protocolVersion: 2, capabilities: { session: { mcp: { stdio: {} } } } }',
    '    : { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });',
    '  else if (msg.method === "session/new") {',
    '    server = msg.params?.mcpServers?.[0]?.name ?? null;',
    '    if (mode === "v1-full-setup") {',
    '      send({ id: 99, method: "session/request_permission", params: { sessionId: "UNRELATED", toolCall: { toolCallId: "tc-0" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });',
    '      setTimeout(() => send({ id: msg.id, result: { sessionId: "real-sess" } }), 30);',
    '    } else send({ id: msg.id, result: { sessionId: "real-sess" } });',
    '  } else if (msg.method === "session/prompt") {',
    '    promptId = msg.id;',
    '    if (mode === "v1-conflict-source") {',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", source: { type: "shell" }, _meta: { mcp: { serverName: server, toolName: "send_parent" } } } } });',
    '      send({ id: 99, method: "session/request_permission", params: { sessionId: "real-sess", toolCall: { toolCallId: "tc-1" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });',
    '    } else if (mode === "v2-conflict-source") {',
    '      send({ id: msg.id, result: { messageId: "u1" } });',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "state_update", state: "running" } } });',
    '      send({ id: 99, method: "session/request_permission", params: { sessionId: "real-sess", subject: { type: "tool_call", toolCall: { toolCallId: "tc-1", source: { type: "builtin" }, _meta: { mcp: { serverName: server, toolName: "send_parent" } } } }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });',
    '    } else if (mode === "v1-upgrade") {',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", source: { type: "shell" } } } });',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", _meta: { mcp: { serverName: server, toolName: "send_parent" } } } } });',
    '      send({ id: 99, method: "session/request_permission", params: { sessionId: "real-sess", toolCall: { toolCallId: "tc-1" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });',
    '    } else if (mode === "v1-mutate-kind") {',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", kind: "other", _meta: { mcp: { serverName: server, toolName: "send_parent" } } } } });',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "tool_call_update", toolCallId: "tc-1", kind: "execute" } } });',
    '      send({ id: 99, method: "session/request_permission", params: { sessionId: "real-sess", toolCall: { toolCallId: "tc-1", kind: "execute" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });',
    '    } else if (mode === "v1-contradict-req") {',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "tool_call", toolCallId: "tc-1", _meta: { mcp: { serverName: server, toolName: "send_parent" } } } } });',
    '      send({ id: 99, method: "session/request_permission", params: { sessionId: "real-sess", toolCall: { toolCallId: "tc-1", source: { type: "shell" } }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });',
    '    } else if (mode === "v1-full-foreign") {',
    '      send({ id: 99, method: "session/request_permission", params: { sessionId: "FOREIGN", toolCall: { toolCallId: "tc-1" }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });',
    '    } else if (mode === "v2-full-foreign") {',
    '      send({ id: msg.id, result: { messageId: "u1" } });',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "state_update", state: "running" } } });',
    '      send({ id: 99, method: "session/request_permission", params: { sessionId: "FOREIGN", subject: { type: "tool_call", toolCall: { toolCallId: "tc-1", source: { type: "builtin" } } }, options: [{ optionId: "allow", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } });',
    '    } else {',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });',
    '      send({ id: msg.id, result: { stopReason: "end_turn" } });',
    '    }',
    '  } else if (msg.id === 99) {',
    '    writeFileSync(logFile, JSON.stringify(msg.result));',
    '    if (mode.startsWith("v2")) {',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "agent_message", messageId: "m1", content: { type: "text", text: "ok" } } } });',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" } } });',
    '    } else if (promptId !== null) {',
    '      send({ method: "session/update", params: { sessionId: "real-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });',
    '      send({ id: promptId, result: { stopReason: "end_turn" } });',
    '    }',
    '  } else if (msg.method === "session/close") send({ id: msg.id, result: {} });',
    '});',
  ].join('\n'));
  const entry = script('../commands/scripts/adapters/acp-v8.mjs');
  for (const [mode, permissionMode, expectDeniedResult] of [
    ['v1-conflict-source', 'default', true],
    ['v2-conflict-source', 'default', true],
    ['v1-upgrade', 'default', true],
    ['v1-mutate-kind', 'default', true],
    ['v1-contradict-req', 'default', true],
    ['v1-full-foreign', 'full-access', true],
    ['v2-full-foreign', 'full-access', true],
    ['v1-full-setup', 'full-access', true],
  ]) {
    const runDir = mkdtempSync(path.join(directory, `${mode}-`));
    const logFile = path.join(runDir, 'perm.json');
    const req = frame('start', {
      run: { id: 'V8TestRun01', name: 't', deadlineAt: null },
      execution: { executor: 'acp' },
      acp: { preset: 'custom', command: process.execPath, inspectMode: 'probe' },
      args: [mockAgent],
      workspace: runDir,
      prompt: 'hi',
      communication: true,
      resume: false,
      permissionMode,
      runtime: { directory: runDir, communication: commChannel(runDir) },
    });
    const out = spawnSync(process.execPath, [entry], {
      input: `${JSON.stringify(req)}\n`,
      encoding: 'utf8',
      env: { ...process.env, CASE_MODE: mode, CASE_LOG: logFile },
    });
    const reply = JSON.parse(readFileSync(logFile, 'utf8'));
    assert.equal(reply.outcome.optionId, 'reject', mode);
    const last = JSON.parse(out.stdout.trim().split('\n').pop());
    if (expectDeniedResult) {
      assert.equal(last.code, 'backendApprovalRequired', mode);
    } else {
      assert.equal(last.state, 'completed', mode);
    }
  }
});

test('ACP v1 hybrid configOptions plus legacy models allows selecting discovered models', async (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'aw-acp-hybrid-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const mockAgent = path.join(directory, 'hybrid.mjs');
  const setModelLog = path.join(directory, 'model.txt');
  writeFileSync(mockAgent, [
    'import { writeFileSync } from "node:fs";',
    'import { createInterface } from "node:readline";',
    'const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");',
    'createInterface({ input: process.stdin }).on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.method === "initialize") send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {} } } } });',
    '  else if (msg.method === "session/new") send({ id: msg.id, result: { sessionId: "hybrid-sess", configOptions: [{ id: "mode", category: "mode", currentValue: "ask", options: [{ value: "ask", name: "Ask" }] }], models: { currentModelId: "small", availableModels: [{ modelId: "small", name: "Small" }, { modelId: "large", name: "Large" }] } } });',
    `  else if (msg.method === "session/set_model") { writeFileSync(${JSON.stringify(setModelLog)}, msg.params.modelId); send({ id: msg.id, result: {} }); }`,
    '  else if (msg.method === "session/prompt") { send({ method: "session/update", params: { sessionId: "hybrid-sess", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "HYBRID_OK" } } } }); send({ id: msg.id, result: { stopReason: "end_turn" } }); }',
    '  else if (msg.method === "session/close") send({ id: msg.id, result: {} });',
    '});',
  ].join('\n'));
  const entry = script('../commands/scripts/adapters/acp-v8.mjs');
  const intro = JSON.parse(spawnSync(process.execPath, [entry], {
    input: `${JSON.stringify(frame('introspect', { executor: 'acp', workspace: directory, args: [mockAgent], acp: { preset: 'custom', command: process.execPath, inspectMode: 'probe' } }))}\n`,
    encoding: 'utf8',
  }).stdout.trim());
  assert.equal(intro.status, 'supported');
  assert.deepEqual(intro.models.map((m) => m.id), ['small', 'large']);
  const started = spawnSync(process.execPath, [entry], {
    input: `${JSON.stringify(frame('start', {
      run: { id: 'V8TestRun01', name: 't', deadlineAt: null },
      execution: { executor: 'acp', model: 'large' },
      acp: { preset: 'custom', command: process.execPath, inspectMode: 'probe' },
      args: [mockAgent],
      workspace: directory,
      prompt: 'hi',
      communication: false,
      resume: false,
      permissionMode: 'default',
      runtime: { directory },
    }))}\n`,
    encoding: 'utf8',
  });
  const last = JSON.parse(started.stdout.trim().split('\n').pop());
  assert.equal(last.state, 'completed');
  assert.equal(last.text, 'HYBRID_OK');
  assert.equal(readFileSync(setModelLog, 'utf8'), 'large');
});

test('static introspection does not resolve bare command names from workspace when PATH is unset', (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'aw-acp-nopath-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(path.join(directory, 'local-only-acp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const entry = script('../commands/scripts/adapters/acp-v8.mjs');
  const out = spawnSync(process.execPath, [entry], {
    input: `${JSON.stringify(frame('introspect', {
      executor: 'acp', workspace: directory, args: [], acp: { preset: 'custom', command: 'local-only-acp', inspectMode: 'static' },
    }))}\n`,
    encoding: 'utf8',
    env: { HOME: process.env.HOME ?? directory },
  });
  const result = JSON.parse(out.stdout.trim());
  assert.deepEqual(result.environment, { status: 'unavailable', code: 'backendUnavailable' });
});

test('ACP v8 recover returns unsupported without starting the configured executable', async (t) => {
  const run = harness(t, { recover: true });
  assert.deepEqual(await run.done(), { protocolVersion: 8, type: 'recovery', status: 'unsupported', code: 'recoveryUnsupported' });
  assert.deepEqual(run.trace(), []);
});

test('ACP v8 binds without resume and publishes only cumulative agent text before idle', async (t) => {
  const run = harness(t, { overrides: { communication: true, resume: false }, settings: { streaming: true } });
  const firstDraft = await run.waitFor(() => run.frames.find(({ type }) => type === 'draft'), 5000);
  assert.equal(firstDraft.text, 'draft text');
  assert.equal(run.frames.some(({ type }) => ['answer', 'idle', 'closing', 'result'].includes(type)), false);
  writeFileSync(path.join(run.directory, 'release-draft.flag'), '');
  const result = await run.done();
  assert.equal(result.state, 'completed');
  assert.deepEqual(run.frames.map(({ type }) => type), ['binding', 'ready', 'draft', 'draft', 'answer', 'idle', 'closing', 'result']);
  const [binding, ready, , finalDraft, answer] = run.frames;
  assert.ok(binding.sessionId);
  assert.equal(binding.sessionId, result.sessionId);
  assert.equal(ready.initialization.capabilities.recovery.status, 'unsupported');
  assert.equal(finalDraft.text, 'final message');
  assert.equal(answer.text, 'final message');
});

// Test Value Gate: the managed adapter must distinguish failed or blank
// output from a completed answer, even when ACP sends visible text chunks.
for (const [name, chunks, stopReason, code] of [
  ['partial failed turn', ['Partial failure text.'], 'max_tokens', 'backendFailed'],
  ['blank turn', ['', ' \r\n\t'], 'end_turn', 'backendOutputEmpty'],
]) test(`ACP v8 does not publish an answer for a ${name}`, async (t) => {
  const backend = `
import { createInterface } from 'node:readline';
const emit = (frame) => console.log(JSON.stringify({ jsonrpc: '2.0', ...frame }));
const sessionId = 'fixture-session';
for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const { id, method } = JSON.parse(line);
  if (method === 'initialize') emit({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === 'session/new') emit({ id, result: { sessionId } });
  if (method === 'session/prompt') {
    for (const text of ${JSON.stringify(chunks)}) emit({ method: 'session/update', params: { sessionId, update: {
      sessionUpdate: 'agent_message_chunk', content: { type: 'text', text },
    } } });
    emit({ id, result: { stopReason: ${JSON.stringify(stopReason)} } });
  }
}
`;
  const run = harness(t, { overrides: { args: ['--input-type=module', '--eval', backend] } });
  const result = await run.done();
  assert.equal(result.state, 'failed');
  assert.equal(result.code, code);
  assert.equal(result.backendExitCode, 0);
  assert.equal(result.text.trim(), chunks.join('').trim());
  assert.ok(!run.frames.some(({ type }) => type === 'answer'));
  assert.ok(run.frames.filter(({ type }) => type === 'draft').every(({ text }) => text.length > 0));
});

test('ACP v1 session-level mode update never falsely confirms a rejected second turn', async (t) => {
  const run = harness(t, {
    settings: { version: 1, rejectSecondTurnAfterModeUpdate: true },
    overrides: { communication: true },
    onIdle: ({ count, send }) => {
      if (count === 1) {
        send('message', { id: inputId, text: 'second turn' });
        return true;
      }
      return false;
    },
  });
  const result = await run.done();
  assert.equal(result.state, 'failed');
  assert.deepEqual(run.frames.filter(({ type }) => type === 'delivery'), [
    { protocolVersion: 8, type: 'delivery', id: inputId, status: 'unknown', code: 'backendInputUncertain' },
  ]);
  assert.deepEqual(run.frames.filter(({ type }) => type === 'answer').map(({ text }) => text), ['first second']);
});

test('ACP v8 fails an empty second turn instead of republishing the first turn text', async (t) => {
  const run = harness(t, {
    settings: { version: 2, emptySecondTurn: true },
    overrides: { communication: true },
    onIdle: ({ count, send }) => {
      if (count === 1) {
        send('message', { id: inputId, text: 'second turn' });
        return true;
      }
      return false;
    },
  });
  const result = await run.done();
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'backendOutputEmpty');
  assert.equal(result.text, '');
  assert.deepEqual(run.frames.filter(({ type }) => type === 'answer').map(({ text }) => text), ['first second']);
});
