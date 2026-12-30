import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import { resolveAdapterEnvironment } from '../commands/scripts/runtime/adapter-environment.mjs';
import { redact } from '../commands/scripts/runtime/contracts.mjs';
import { runProbeProcess } from '../commands/scripts/introspection/process.mjs';
import { introspectExecutor } from '../commands/scripts/introspection/models.mjs';
import { protectPrivatePath } from '../commands/scripts/runtime/platform.mjs';
import { createChildBridge, invokeChildTool } from '../commands/scripts/runtime/adapter-channel.mjs';
import { executeClaude, negotiateClaudeCommunication, claudeArguments } from '../commands/scripts/adapters/claude-code-v8.mjs';
import { deferred } from '../commands/scripts/adapters/common.mjs';
import { fixture, supported, testTimeoutMs, answer, scripts, sourceEntries } from './fixtures/adapter-v8.mjs';

test('proxy masking preserves JSON-RPC keys and masks escaped passwords in streaming and one-shot probes', async () => {
  const invocation = { command: process.execPath, args: ['-e', `
    const url = process.env.HTTPS_PROXY;
    const description = [url, new URL(url).password, decodeURIComponent(new URL(url).password)].join(' ');
    console.log(JSON.stringify({ id: 1, result: { data: [{ model: 'sample-v1', description }] } }));
    console.error('probe: ' + JSON.stringify(description));
  `] };
  const env = { HTTPS_PROXY: 'https://data:Pass123%22xyz@localhost:8091', HTTP_PROXY: 'http://model:result@localhost' };
  const expected = { id: 1, result: { data: [{ model: 'sample-v1', description: 'https://***@localhost:8091 [redacted] [redacted]' }] } };
  const output = await runProbeProcess(invocation, { env, maxStderrBytes: 256 });
  assert.deepEqual(JSON.parse(output.stdout), expected);
  assert.doesNotMatch(output.stderr, /Pass123/);
  const streamed = await runProbeProcess(invocation, { env, onLine: line => JSON.parse(line) });
  assert.deepEqual(streamed.result, expected);
});

for (const scope of ['global', 'agent']) test('ignores masked proxy URLs in ' + scope + ' policy', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const masked = { mode: 'custom', proxy: { url: 'https://***@localhost:8091' } };
  await fs.writeFile(path.join(home, 'network-proxy.json'), JSON.stringify({
    kind: 'aw-network-proxy', schemaVersion: 1,
    global: scope === 'global' ? masked : { mode: 'inherit' },
    agents: scope === 'agent' ? { codex: masked } : {},
  }));
  const source = { AW_HOME: home, HTTPS_PROXY: 'http://terminal' };
  const { environment } = resolveAdapterEnvironment(source, { adapter: 'codex' });
  assert.deepEqual(environment, source);
});

test('adapter launches and read-only probes share proxy policy and redact credentials', async (t) => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'proxy-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const url = 'http://name:fixture%40password@proxy:8080';
  await fs.writeFile(path.join(home, 'network-proxy.json'), JSON.stringify({
    kind: 'aw-network-proxy', schemaVersion: 1, global: { mode: 'custom', proxy: { url: 'http://global' } },
    agents: { claude: { mode: 'custom', proxy: { url } }, antigravity: { mode: 'direct' },
      pi: { mode: 'inherit-global' }, codex: { mode: 'direct' }, opencode: { mode: 'custom', proxy: { httpsProxy: url } } },
  }));
  const source = { AW_HOME: home, Https_Proxy: 'http://terminal', no_proxy: '*' };
  for (const [executor, expected] of [
    [{ adapter: 'claude-code' }, url], [{ adapter: 'acp', acpPreset: 'agy' }, 'direct'],
    [{ adapter: 'acp', acpPreset: 'opencode' }, url], [{ adapter: 'pi' }, 'http://global'], [{ adapter: 'codex' }, 'direct'],
  ]) {
    const { environment, secretValues } = resolveAdapterEnvironment(source, executor);
    const output = await runProbeProcess({ command: process.execPath, args: ['-e',
      'console.log(new URL(process.env.HTTPS_PROXY ?? process.env.Https_Proxy ?? "http://direct").host)'] }, { env: environment, cwd: home });
    assert.equal(output.stdout.trim(), expected === 'direct' ? expected : new URL(expected).host);
    if (expected === url) assert.equal(environment.HTTPS_PROXY, url);
    assert.equal(environment.no_proxy, undefined);
    if (expected === url) {
      assert.doesNotMatch(redact(url + ' fixture@password', environment, secretValues), /password/);
      const echoed = await runProbeProcess({ command: process.execPath, args: ['-e',
        'console.log(process.env.HTTPS_PROXY); console.error(decodeURIComponent(new URL(process.env.HTTPS_PROXY).password))'] },
      { env: environment, cwd: home, maxStderrBytes: 256 });
      assert.equal(echoed.stdout.trim(), 'http://***@proxy:8080');
      assert.doesNotMatch(echoed.stderr, /password/);
    }
  }
  const probe = await runProbeProcess({ command: process.execPath, args: ['-e',
    'console.log(JSON.stringify({ type: "supported", message: process.env.HTTPS_PROXY }))'] },
  { env: { HTTPS_PROXY: 'http://u:p@proxy:8080' }, cwd: home });
  assert.deepEqual(JSON.parse(probe.stdout), { type: 'supported', message: 'http://***@proxy:8080' });
  let observed;
  await introspectExecutor({ adapter: 'codex', key: 'demo', args: [] }, {
    env: source, workspace: home, probe: async (_, __, env) => { observed = Object.keys(env).filter((key) => /_proxy$/i.test(key)); },
  });
  assert.deepEqual(observed, []);
});

for (const backend of ['codex', 'claude']) test(`${backend}: installed v8 preserves input, configuration and real exit`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, backend);
  f.request.execution = { ...f.request.execution, model: 'chosen-model', reasoningEffort: 'high' };
  f.request.args = backend === 'codex' ? ['-c', 'shell_environment_policy.inherit="all"', '--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'] : ['--permission-mode', 'default', '--settings', '{"env":{"SETTING":"value"}}'];
  const run = f.start(); run.send(f.request);
  assert.equal((await run.waitFor('ready')).initialization.capabilities.communication.status, 'enabled');
  const result = await run.waitFor('result');
  const closed = await run.exit;
  assert.equal(closed.code, 0, closed.diagnostic);
  assert.equal(result.state, 'completed', JSON.stringify(result));
  assert.equal(result.backendExitCode, 0);
  assert.equal(result.generationStarted, true);
  assert.equal(result.text, answer);
  assert.equal(run.frames.filter((frame) => frame.type === 'result').length, 1);
  assert.equal(run.frames.at(-1).type, 'result');
  assert.ok(run.frames.findIndex((frame) => frame.type === 'closing') > 0);
  const captured = await f.captured();
  assert.equal(captured[0].cwd, f.workspace);
  assert.equal(captured[0].environment.HOME, f.home);
  assert.equal(captured[0].environment.NORMAL_SETTING, 'preserved setting');
  assert.equal(captured[0].environment.OPENAI_API_KEY, 'synthetic-test-key');
  if (backend === 'codex') {
    const start = captured.find((value) => value.input?.method === 'thread/start').input.params;
    assert.equal(start.config.mcp_servers[f.request.runtime.communication.serverName].tool_timeout_sec, 1860);
    assert.equal(start.model, 'chosen-model'); assert.equal(start.config.model, undefined); assert.equal(start.config.sandbox_mode, 'workspace-write'); assert.equal(start.config.approval_policy, 'on-request');
    const turn = captured.find((value) => value.input?.method === 'turn/start').input.params;
    assert.equal(turn.effort, 'high'); assert.ok(turn.input[0].text.startsWith(f.request.prompt));
    assert.equal(start.config.shell_environment_policy.inherit, 'all');
  } else {
    const prompt = captured.find((value) => value.input?.type === 'user').input.message.content[0].text;
    assert.ok(prompt.startsWith(f.request.prompt)); assert.ok(captured[0].args.includes('--permission-mode')); assert.ok(captured[0].args.includes('--mcp-config'));
  }
  assert.equal(closed.diagnostic, '');
});

for (const backend of ['codex', 'claude']) test(`${backend}: parent input uses the same live backend without active receive`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, backend, 'parent input');
  const run = f.start(); run.send(f.request); await run.waitFor('ready');
  const text = '父消息\n保持原文 ` $()';
  run.send({ type: 'message', id: 'a'.repeat(32), text });
  const delivery = await run.waitFor('delivery');
  assert.equal(delivery.id, 'a'.repeat(32)); assert.equal(delivery.status, 'submitted');
  const result = await run.waitFor('result');
  assert.equal(result.state, 'completed', JSON.stringify(result)); assert.equal((await run.exit).code, 0);
  const values = await f.captured();
  const inputs = values.filter((value) => backend === 'codex' ? value.input?.method === 'turn/steer' : value.input?.type === 'user');
  const input = inputs.at(-1).input;
  const actual = backend === 'codex' ? input.params.input[0].text : input.message.content[0].text;
  assert.ok(actual.endsWith(text));
  if (backend === 'codex') assert.equal(inputs.length, 1);
  else assert.equal(inputs.length, 2);
});

test('Codex service tier conflict also prevents model probing', async () => {
  const result = await introspectExecutor({
    key: 'probe', adapter: 'codex', codexCliSource: 'cli', codexServiceTier: 'fast', args: ['-c', 'service_tier=flex'],
  }, { env: { PATH: '' } });
  assert.equal(result.diagnostics[0].code, 'adapterArgumentConflict');
});

test('Codex service tier conflict fails before backend launch', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex');
  f.request.codex.serviceTier = 'fast';
  f.request.args = ['--config', '"service_tier".x=true'];
  const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result');
  assert.equal(result.code, 'adapterArgumentConflict');
  assert.equal(result.generationStarted, false);
  assert.equal((await run.exit).code, 0);
  await assert.rejects(fs.access(f.capture), { code: 'ENOENT' });
});

// Test Value Gate: a TOML-only MCP value must not lose the user's whole table
// when the adapter adds its private communication server to the same CLI layer.
test('Codex: startup MCP configuration survives private communication binding', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex');
  f.request.args = ['-c', 'mcp_servers.fixture={command="fixture-tool",future_counter=9007199254740993}'];
  const run = f.start(); run.send(f.request);
  await run.waitFor('ready');
  assert.equal((await run.waitFor('result')).state, 'completed');
  assert.equal((await run.exit).code, 0);
  const captured = await f.captured();
  assert(captured[0].args.some((arg) => arg.startsWith('mcp_servers=') && arg.includes('9007199254740993')));
  const config = captured.find((value) => value.input?.method === 'thread/start').input.params.config;
  assert.equal(config.mcp_servers, undefined);
  assert.equal(config[`mcp_servers.aw_parent_${f.request.run.id}`].required, true);
});

// Replace only the external Claude stream. The real executor and bridge must
// keep an early reply available to an explicit receive during the active turn.
for (const order of ['parent first', 'receive first']) test(`Claude: ${order} reaches active-turn receive once`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-claude-receive-'));
  await protectPrivatePath(root, 'directory');
  const controller = new AbortController();
  const done = deferred(); const stopped = deferred(); const initial = deferred();
  const stdout = new PassThrough(); const inputs = [];
  const backend = {
    child: { stdout }, done: done.promise, exited: false, exitCode: 0,
    async write(value) {
      if (value.type !== 'user') return;
      inputs.push(value); initial.resolve();
      queueMicrotask(() => {
        stdout.write(`${JSON.stringify({ type: 'user', uuid: value.uuid })}\n`);
        stdout.write(`${JSON.stringify({ type: 'assistant' })}\n`);
      });
    },
    async end() { this.exited = true; stdout.end(); done.resolve(); },
  };
  let adapterIdle = false;
  let pendingInputs = 0;
  const context = {
    executable: { command: 'claude', args: [] },
    prompt: 'Ask the parent for a value.',
    request: { args: [], execution: {}, prompt: 'Ask the parent for a value.', run: { id: 'e'.repeat(11) } },
    signal: controller.signal, stopped,
    hasPendingInput: () => pendingInputs > 0,
    abort(code) { this.errorCode = code; controller.abort(); stopped.resolve(); },
    async ready() {},
    async emitBinding() {}, emitDraft() {}, emitAnswer() {},
    async beginClosing(reason) { await this.bridge.close(reason); },
    async requestDrain(reason) {
      adapterIdle = true;
      this.bridge.schedule();
      if (!this.bridge.hasPendingInput() && pendingInputs === 0) {
        await this.beginClosing(reason);
        return true;
      }
      return false;
    },
    async prepareCommunication({ submitInput }) {
      this.bridge = await createChildBridge({
        directory: path.join(root, 'communication'), deadlineAt: null,
        executables: { command: process.execPath, messageScript: sourceEntries.message, mcpScript: sourceEntries.mcp },
        emitParentMessage: async () => {},
        canSubmitInput: () => adapterIdle,
        submitInput: async (message, options) => {
          adapterIdle = false;
          pendingInputs++;
          try { return await submitInput(message, options); }
          finally { pendingInputs--; this.onInputSettled?.(); }
        },
      });
      return this.bridge;
    },
    async spawn() { return backend; },
  };
  const running = executeClaude(context);
  t.after(async () => {
    controller.abort(); stopped.resolve(); await backend.end();
    await context.bridge?.close('cancelled'); await running;
    await fs.rm(root, { recursive: true, force: true });
  });
  await initial.promise;
  const text = 'The parent answer. 父回复。';
  const receive = () => invokeChildTool({ bindingFile: context.bridge.script.args[2], operation: 'receive', timeoutMs: 100 });
  let delivery, received;
  if (order === 'parent first') {
    delivery = context.bridge.acceptInput({ id: 'f'.repeat(32), text });
    received = receive();
  } else {
    received = receive();
    await new Promise((resolve) => setImmediate(resolve));
    delivery = context.bridge.acceptInput({ id: 'f'.repeat(32), text });
  }
  assert.deepEqual(await received, { outcome: 'received', text });
  assert.deepEqual(await delivery, { status: 'submitted' });
  assert.equal(inputs.length, 1);
  stdout.write(`${JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, session_id: 'session-fixture', result: answer })}\n`);
  assert.equal((await running).state, 'completed');
  assert.equal(inputs.length, 1);
});

test('Codex: more than 64 parent messages retain each delivery without replay', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex', 'many inputs'); const run = f.start(); run.send(f.request); await run.waitFor('ready');
  for (let index = 0; index < 80; index++) run.send({ type: 'message', id: index.toString(16).padStart(32, '0'), text: 'Repeated input 重复正文.' });
  await run.waitFor('delivery', 80);
  assert.equal((await run.waitFor('result')).state, 'completed'); await run.exit;
  assert.equal(run.frames.filter((frame) => frame.type === 'delivery' && frame.status === 'submitted').length, 80);
  const values = await f.captured(); assert.equal(values.filter((value) => value.input?.method === 'turn/steer').length, 80);
});

// Test Value Gate: a disabled run must reach the real adapter process and backend
// with the exact caller prompt and no AW bridge directory or tool configuration.
for (const backend of ['codex', 'claude']) test(`${backend}: communication disabled preserves the ordinary task`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, backend);
  f.request.communication = false;
  const run = f.start(); run.send(f.request);
  assert.deepEqual((await run.waitFor('ready')).initialization.capabilities.communication, { status: 'disabled' });
  const result = await run.waitFor('result');
  assert.equal(result.state, 'completed', JSON.stringify(result));
  assert.equal((await run.exit).code, 0);
  const captured = await f.captured();
  assert.equal(captured[0].communicationDirectory, false);
  assert.equal(captured[0].args.some((value) => value === '--mcp-config' || value.includes('aw_parent_')), false);
  const first = captured.find((value) => backend === 'codex' ? value.input?.method === 'turn/start' : value.input?.type === 'user');
  const prompt = backend === 'codex' ? first.input.params.input[0].text : first.input.message.content[0].text;
  assert.equal(prompt, f.request.prompt);
});

// Test Value Gate: the public negotiation method must apply documented whole
// tool-name deny matching and parse only the actual restriction option values.
test('Claude: explicit deny rules match required MCP names without guessing other permissions', async () => {
  const id = 'f'.repeat(32); const server = `mcp__aw_parent_${id}`;
  const send = `${server}__send_parent`; const receive = `${server}__receive_parent`;
  const request = (args) => ({ args, execution: {}, run: { id }, workspace: process.cwd() });
  for (const args of [
    ['--disallowedTools', send], ['--disallowed-tools', receive],
    [`--disallowedTools=${server}`], ['--disallowed-tools', `${server}__*`],
    ['--disallowedTools', 'mcp__*'], ['--disallowedTools', '*'],
    ['--disallowedTools', 'mcp__aw_parent_*__send_parent'],
    ['--disallowedTools', `Read,${send},Bash(git status)`],
    ['--disallowed-tools', `Read ${receive} Bash(git status)`],
    ['--disallowedTools', 'Read', receive, 'Bash(git status)'],
    ['--disallowedTools=Read', '--disallowed-tools', receive],
  ]) {
    const value = request(args); claudeArguments(value);
    await assert.rejects(negotiateClaudeCommunication({ request: value }), { code: 'communicationToolDenied' });
  }
  for (const args of [
    ['--disallowedTools', 'mcp__other_server__*'], ['--disallowedTools', `${send}_extra`],
    ['--disallowedTools', `Bash(echo ${send})`], ['--disallowedTools', `${send}(text:one blocked value)`],
    ['--allowedTools', 'Read'], ['--tools', ''], ['--append-system-prompt', `--disallowedTools ${send}`],
  ]) {
    const value = request(args); claudeArguments(value);
    assert.equal((await negotiateClaudeCommunication({ request: value })).supported, true);
  }
});

// Test Value Gate: across Adapter v8 and the real subprocess boundary, a
// blocked private tool must leave the original policy and prompt in effect.
for (const source of ['argv', 'inline settings', 'settings file', 'settings ask']) test(`Claude: ${source} restricts communication while the task completes`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'claude');
  const rule = `mcp__aw_parent_${f.request.run.id}__*`;
  const kind = source === 'settings ask' ? 'ask' : 'deny';
  const settings = JSON.stringify({ permissions: { [kind]: [rule] }, env: { PRIVATE_VALUE: 'SYNTHETIC_VALUE_NEVER_REPORT' } });
  f.request.permissionMode = kind === 'ask' ? 'full-access' : 'auto';
  if (source === 'argv') f.request.args = ['--disallowedTools', `Read,${rule}`];
  else if (source !== 'settings file') f.request.args = [`--settings=${settings}`];
  else {
    await fs.writeFile(path.join(f.workspace, 'explicit settings.json'), settings);
    f.request.args = ['--settings', 'explicit settings.json'];
  }
  const original = [...f.request.args];
  const denied = f.start(); denied.send(f.request);
  const result = await denied.waitFor('result');
  assert.equal(result.state, 'completed'); assert.equal(result.generationStarted, true);
  const ready = denied.frames.find((frame) => frame.type === 'ready');
  assert.deepEqual(ready.initialization.capabilities.communication, { status: 'unsupported' });
  assert.deepEqual(ready.diagnostics.map(({ code }) => code), [kind === 'ask' ? 'communicationToolApprovalRequired' : 'communicationToolDenied']);
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_VALUE_NEVER_REPORT'), false);
  assert.equal((await denied.exit).code, 0);
  await assert.rejects(fs.access(path.join(f.request.runtime.directory, 'communication')), { code: 'ENOENT' });
  const captured = await f.captured();
  const modeArgs = kind === 'ask' ? ['--dangerously-skip-permissions'] : ['--permission-mode', 'auto'];
  assert.deepEqual(captured[0].args.slice(-(original.length + modeArgs.length)), [...original, ...modeArgs]);
  assert.equal(captured[0].args.includes('--mcp-config'), false);
  assert.equal(captured.find(({ input }) => input?.type === 'user').input.message.content[0].text, f.request.prompt);
});

test('Claude: invalid settings and missing executables still fail before input', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  for (const code of ['claudeSettingsInvalid', 'executableNotFound']) {
    const f = await fixture(t, 'claude');
    if (code === 'claudeSettingsInvalid') f.request.args = ['--settings', '{"permissions":{"ask":42}}'];
    else f.environment.PATH = f.workspace;
    const run = f.start(); run.send(f.request);
    const result = await run.waitFor('result');
    assert.equal(result.state, 'failed');
    assert.equal(result.code, code);
    assert.equal(result.generationStarted, false);
    assert.equal(run.frames.some(({ type }) => type === 'ready'), false);
    assert.equal((await run.exit).code, 0);
    await assert.rejects(fs.access(f.capture), { code: 'ENOENT' });
  }
});

// Test Value Gate: a valid but foreign backend configuration must not silently
// start a task with different settings. Check the actual adapter JSONL boundary.
for (const backend of ['codex', 'claude']) test(`${backend}: rejects misplaced Codex configuration before negotiation`, { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, backend);
  if (backend === 'codex') delete f.request.codex;
  else f.request.codex = { cliSource: 'app', bypassHookTrust: true, profile: 'unrelated' };
  const run = f.start(); run.send(f.request);
  const result = await run.waitFor('result');
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'protocolInvalid');
  assert.equal(result.generationStarted, false);
  assert.equal(result.initialization, undefined);
  assert.equal(run.frames.some((frame) => frame.type === 'ready'), false);
  await assert.rejects(fs.access(f.capture), { code: 'ENOENT' });
  assert.equal((await run.exit).code, 0);
});

// Test Value Gate: read a full draft during generation and the final answer
// while the real adapter is still waiting to close its backend.
test('Codex v8 streams only cumulative user text and answers before closing', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'codex', 'streaming');
  const run = f.start();
  run.send({ ...f.request, communication: false, resume: false });
  const turnBinding = await run.waitFor('binding', 2);
  assert.equal(turnBinding.turnId, 'turn-1');
  const deltasReleasedAt = performance.now();
  await fs.writeFile(f.capture + '.deltas', '');
  const draft = await run.waitFor('draft');
  const draftDelayMs = performance.now() - deltasReleasedAt;
  assert.equal(
    run.frames.some((frame) => ['answer', 'closing', 'result'].includes(frame.type)),
    false,
    `Unexpected terminal/closing frame before release: frames=${JSON.stringify(run.frames)}`,
  );
  assert.equal(draft.text, 'Draft text');
  assert.ok(
    draftDelayMs >= 1900,
    `Expected draft throttle near 2000ms, got ${draftDelayMs.toFixed(1)}ms; frames=${JSON.stringify(run.frames)}`,
  );
  await fs.writeFile(f.capture + '.release', '');
  await run.waitFor('result');
  const { frames, code } = await run.exit;
  assert.equal(code, 0);
  assert.equal(frames.find((frame) => frame.type === 'ready').initialization.capabilities.recovery.status, 'enabled');
  assert.deepEqual(frames.filter((frame) => frame.type === 'binding').map(({ sessionId, turnId }) => sessionId ?? turnId), ['thread-fixture', 'turn-1']);
  assert.deepEqual(frames.filter((frame) => frame.type === 'draft').map(({ text }) => text), ['Draft text', answer]);
  const answerIndex = frames.findIndex((frame) => frame.type === 'answer');
  assert.deepEqual(frames[answerIndex], { protocolVersion: 8, type: 'answer', turnId: 'turn-1', text: answer });
  assert.ok(answerIndex < frames.findIndex((frame) => frame.type === 'closing'));
  assert.equal(frames.some((frame) => frame.type === 'idle'), false);
});

test('Claude v8 binds the echoed user UUID and publishes user-visible text before closing', { skip: !supported, timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t, 'claude', 'streaming');
  const run = f.start();
  run.send({ ...f.request, communication: false, resume: false });
  await run.waitFor('result');
  const { frames, code } = await run.exit;
  assert.equal(code, 0);
  const user = (await f.captured()).find(({ input }) => input?.type === 'user').input;
  assert.equal(frames.find((frame) => frame.type === 'ready').initialization.capabilities.recovery.status, 'unsupported');
  assert.deepEqual(frames.filter((frame) => frame.type === 'binding').map(({ sessionId, turnId }) => sessionId ?? turnId), ['session-fixture', user.uuid]);
  assert.deepEqual(frames.filter((frame) => frame.type === 'draft').map(({ text }) => text), ['First ', 'First second']);
  const answerIndex = frames.findIndex((frame) => frame.type === 'answer');
  assert.deepEqual(frames[answerIndex], { protocolVersion: 8, type: 'answer', turnId: user.uuid, text: answer });
  assert.ok(answerIndex < frames.findIndex((frame) => frame.type === 'closing'));
  assert.equal(frames.some((frame) => frame.type === 'idle'), false);
});
