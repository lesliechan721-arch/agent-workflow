import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { guideRuntimeScripts } from './fixtures/guide-runtime-resources.mjs';
import { resolveProbeExecutable, runProbeProcess } from '../commands/scripts/introspection/process.mjs';
import { inspectRegistry } from '../commands/scripts/introspection/inspect.mjs';
import { runBuiltinIntrospection } from '../commands/scripts/introspection/builtin.mjs';
import { introspectNativeExecutor, nativeExecutor } from '../commands/scripts/introspection/models.mjs';

const sourceScripts = guideRuntimeScripts(new URL('./', import.meta.url));
const packageModules = fileURLToPath(new URL('./node_modules', import.meta.url));

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-builtin-probe-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const bin = path.join(root, 'bin');
  const codexHome = path.join(root, '.codex');
  await fs.mkdir(bin);
  await fs.mkdir(codexHome);
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^path$|^AW_(?:NATIVE|COMMAND|PLUGIN|SUBAGENT)_/i.test(name)));
  Object.assign(env, { PATH: bin, CODEX_HOME: codexHome, FIXTURE_ROOT: root });
  return { root, bin, codexHome, env };
}

async function stageRuntime(root) {
  if (process.env.AW_PLUGIN_EVENT === 'test') return sourceScripts;
  const scripts = path.join(root, 'scripts');
  await fs.cp(sourceScripts, scripts, { recursive: true });
  const profile = path.join(scripts, 'adapters/codex-profile.mjs');
  const bundle = await build({
    entryPoints: [path.join(sourceScripts, 'adapters/codex-profile.mjs')], nodePaths: [packageModules], bundle: true, platform: 'node',
    target: 'node22', format: 'esm', write: false, logLevel: 'silent',
  });
  await fs.writeFile(profile, bundle.outputFiles[0].contents);
  return scripts;
}

const verifiableShim = (target) => [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
  'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`, '',
].join('\r\n');

async function installShim(bin, name, packageName, body) {
  const directory = path.join(bin, 'node_modules', packageName);
  await fs.mkdir(directory, { recursive: true });
  const entry = path.join(directory, 'fixture.cjs');
  await fs.writeFile(path.join(directory, 'package.json'), JSON.stringify({ name: packageName, bin: { [name]: 'fixture.cjs' } }));
  await fs.writeFile(entry, body);
  const shim = path.join(bin, `${name}.cmd`);
  await fs.writeFile(shim, verifiableShim(`node_modules\\${packageName.replaceAll('/', '\\')}\\fixture.cjs`));
  return { shim, entry, directory };
}

async function installCli(bin, name, packageName, body) {
  if (process.platform === 'win32') await installShim(bin, name, packageName, body);
  else await fs.writeFile(path.join(bin, name), `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
}

async function runAdapter(fixture, adapter, overrides, { scripts = sourceScripts, raw } = {}) {
  const invocation = { command: process.execPath, args: [path.join(scripts, 'adapters', `${adapter}-v8.mjs`)] };
  const request = { protocolVersion: 8, type: 'introspect', executor: 'fixture', workspace: fixture.root, args: [], ...overrides };
  const input = raw?.(request) ?? JSON.stringify(request) + '\n';
  return runProbeProcess(invocation, { cwd: fixture.root, env: fixture.env, input });
}

function startClaudeAdapter(t, state, { injectStreamFaults = false, collectOutput = true } = {}) {
  const preload = `
    process.channel.unref();
    process.stdin.on('newListener', (event) => {
      if (event === 'data') queueMicrotask(() => process.send('ready'));
    });
    process.on('message', (stream) => process[stream].emit('error', new Error('fixture stream failure')));
  `;
  const args = injectStreamFaults ? ['--import', 'data:text/javascript,' + encodeURIComponent(preload)] : [];
  const child = spawn(process.execPath, [...args, path.join(sourceScripts, 'adapters/claude-code-v8.mjs')], {
    cwd: state.root, env: state.env, stdio: ['pipe', 'pipe', 'pipe', ...(injectStreamFaults ? ['ipc'] : [])],
  });
  let stdout = '', stderr = '';
  if (collectOutput) child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  const exit = once(child, 'close').then(([code, signal]) => ({ code, signal, stdout, stderr }));
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exit; });
  const request = { protocolVersion: 8, type: 'introspect', executor: 'fixture', workspace: state.root, args: [] };
  return { child, exit, request };
}

// Test Value Gate: a worker can end or interrupt the connection before sending
// its first frame. The adapter must release stdin and terminate.
test('adapter exits on EOF or interrupted input before the first frame', { timeout: 6000 }, async (t) => {
  const state = await fixture(t);
  const eof = startClaudeAdapter(t, state);
  eof.child.stdin.end();
  assert.match((await eof.exit).stderr, /^protocolInvalid:/);
  if (process.platform === 'win32') return;
  const interrupted = startClaudeAdapter(t, state, { injectStreamFaults: true });
  const [ready] = await once(interrupted.child, 'message');
  assert.equal(ready, 'ready');
  const closed = once(interrupted.child, 'close', { signal: AbortSignal.timeout(2000) });
  interrupted.child.kill('SIGTERM');
  assert.deepEqual(await closed, [143, null]);
});

// Test Value Gate: interruption and failed streams must stop a live probe and
// suppress a response even after EOF has been accepted as the request delimiter.
test('adapter cancels introspection on stream errors and interruption', { timeout: 12000 }, async (t) => {
  const state = await fixture(t);
  const pidFile = path.join(state.root, 'probe.pid');
  await installCli(state.bin, 'claude', '@anthropic-ai/claude-code', `
    require('node:fs').writeFileSync('probe.pid', String(process.pid));
    setInterval(() => {}, 1000);
  `);
  let pid;
  t.after(() => { if (pid) try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } });
  for (const fault of process.platform === 'win32' ? ['stdin', 'stdout'] : ['stdin', 'stdout', 'SIGINT']) {
    const adapter = startClaudeAdapter(t, state, { injectStreamFaults: true });
    const markerDeadline = Date.now() + 4000;
    adapter.child.stdin.end(JSON.stringify(adapter.request) + '\n');
    while (Date.now() < markerDeadline && !pid) {
      try { pid = Number(await fs.readFile(pidFile, 'utf8')); }
      catch (error) { if (error.code !== 'ENOENT') throw error; await delay(10); }
    }
    assert.ok(pid, 'The backend probe must start before testing cancellation.');
    const closed = once(adapter.child, 'close', { signal: AbortSignal.timeout(2000) });
    if (fault === 'SIGINT') adapter.child.kill(fault);
    else adapter.child.send(fault);
    assert.deepEqual(await closed, [fault === 'SIGINT' ? 130 : 1, null]);
    assert.equal((await adapter.exit).stdout, '');
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
    pid = undefined;
    await fs.unlink(pidFile);
  }
});

// Test Value Gate: a JSON body of exactly 1 MiB leaves no space for LF. Build
// an ordinary Claude response that grows during bounded secret redaction.
test('introspection response counts LF in its wire size and preserves the overflow code', { timeout: 10000 }, async (t) => {
  const state = await fixture(t);
  const protectedValue = 'hideword';
  state.env.FIXTURE_SECRET = protectedValue;
  await installCli(state.bin, 'claude', '@anthropic-ai/claude-code', `
    process.stdin.once('data', () => process.stdout.write(require('node:fs').readFileSync('models.json')));
  `);
  const cap = 1024 * 1024;
  const efforts = Array.from({ length: 29 }, (_, i) => 'e'.repeat(254) + String(i).padStart(2, '0'));
  const description = '[redacted]'.repeat(51);
  for (const bodyBytes of [cap - 1, cap]) {
    const models = Array.from({ length: 128 }, (_, i) => ({ id: `model-${i}`, displayName: 'x', description, efforts }));
    const expected = { protocolVersion: 8, type: 'introspection', status: 'supported', environment: { status: 'available' }, models };
    let remaining = bodyBytes - Buffer.byteLength(JSON.stringify(expected));
    for (const model of models) {
      const padding = Math.min(remaining, 255);
      model.displayName += 'x'.repeat(padding);
      remaining -= padding;
    }
    assert.equal(remaining, 0, 'The supported model fields must fill the response to the chosen boundary.');
    const rawModels = models.map(({ id, displayName }) => ({ value: id, displayName, description: protectedValue.repeat(51), supportsEffort: true, supportedEffortLevels: efforts }));
    await fs.writeFile(path.join(state.root, 'models.json'), JSON.stringify({ type: 'control_response', response: {
      request_id: 'introspect-1', subtype: 'success', response: { models: rawModels },
    } }) + '\n');
    const adapter = startClaudeAdapter(t, state);
    adapter.child.stdin.end(JSON.stringify(adapter.request) + '\n');
    const result = await adapter.exit;
    if (bodyBytes === cap - 1) {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(Buffer.byteLength(result.stdout), cap);
      assert.deepEqual(JSON.parse(result.stdout), expected);
      if (process.platform !== 'win32') {
        const blocked = startClaudeAdapter(t, state, { collectOutput: false });
        blocked.child.stdin.end(JSON.stringify(blocked.request) + '\n');
        try {
          await once(blocked.child.stdout, 'readable');
          const exited = once(blocked.child, 'exit', { signal: AbortSignal.timeout(2000) });
          blocked.child.kill('SIGTERM');
          assert.deepEqual(await exited, [143, null]);
        } finally { blocked.child.stdout.resume(); }
      }
    } else {
      assert.equal(result.code, 1);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /^protocolTooLarge:/);
    }
  }
});

const testEnvironmentChecks = `
  const assert = require('node:assert/strict');
  const fs = require('node:fs');
  const path = require('node:path');
  assert.equal(process.cwd(), process.env.FIXTURE_ROOT);
  assert.equal(process.env.AW_NATIVE_TOOL_CONTEXT, undefined);
  assert.equal(process.env.AW_SUBAGENT_PROCESS_TOKEN, undefined);
`;

// Test Value Gate: the listed models must reflect the startup settings without
// sending thread overrides or starting a thread.
test('Codex lists all model pages with effective launch settings and closes its backend', async (t) => {
  const state = await fixture(t);
  const scripts = await stageRuntime(state.root);
  const codex = { cliSource: 'cli', bypassHookTrust: false, profile: 'advanced' };
  await fs.writeFile(path.join(state.codexHome, 'advanced.config.toml'), [
    'model = "preferred"',
    'model_provider = "fixture"',
    'developer_instructions = "Thread-specific instructions"',
    '[features]',
    'hooks = false',
    'api_key_model_discovery = true',
    '[hooks.state."profile.config.toml:session_start:0:0"]',
    'enabled = false',
  ].join('\n'));
  await installCli(state.bin, 'codex', '@openai/codex', `
    ${testEnvironmentChecks}
    assert.equal(process.env.CODEX_HOME, path.join(process.cwd(), '.codex'));
    assert.deepEqual(process.argv.slice(2), [
      'app-server', '--strict-config', '-c', 'model_provider="fixture"',
      '-c', 'features={ api_key_model_discovery = true }', '-c', 'openai_base_url="https://fixture.invalid"',
    ]);
    fs.writeFileSync('codex.pid', String(process.pid));
    const steps = ['initialize', 'initialized', 'model/list', 'model/list'];
    const write = (frame) => console.log(JSON.stringify(frame));
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      const frame = JSON.parse(line);
      assert.equal(frame.method, steps.shift());
      if (frame.method === 'initialize') {
        write({ id: frame.id, method: 'account/chatgptAuthTokens/refresh', params: {} });
        write({ id: frame.id, result: {} });
      }
      if (frame.method === 'model/list') {
        write({ id: frame.id, method: 'account/chatgptAuthTokens/refresh', params: {} });
        if (steps.length) {
          assert.equal(frame.params.cursor, undefined);
          write({ id: frame.id, result: { nextCursor: 'page-two', data: [
            { id: 'hidden', hidden: true, isDefault: true },
            { id: 'internal-id', model: 'visible', displayName: 'Visible', description: 'Model', isDefault: true,
              defaultReasoningEffort: 'high', supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }] },
          ] } });
        } else {
          assert.equal(frame.params.cursor, 'page-two');
          write({ id: frame.id, result: { nextCursor: null, data: [
            { id: 'visible', displayName: 'Duplicate model' }, { id: 'fallback' },
          ] } });
        }
      }
    });
    setInterval(() => {}, 1000);
  `);
  const args = ['--strict-config', '-c', 'model_reasoning_effort=high', '-c', 'compact_prompt="Thread-specific compact prompt"',
    '-c', 'openai_base_url="https://fixture.invalid"'];
  const result = await runAdapter(state, 'codex', { codex, args }, { scripts });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), {
    protocolVersion: 8, type: 'introspection', status: 'supported', environment: { status: 'available' },
    models: [
      { id: 'visible', displayName: 'Visible', description: 'Model', efforts: ['low', 'high'], defaultEffort: 'high', isDefault: true },
      { id: 'fallback' },
    ],
    defaultModel: 'visible', defaultEffort: 'high',
  });
  const backendPid = Number(await fs.readFile(path.join(state.root, 'codex.pid'), 'utf8'));
  assert.throws(() => process.kill(backendPid, 0), { code: 'ESRCH' });
});

// Test Value Gate: a repeated cursor must terminate without reporting a
// partial catalog as available or waiting for the process timeout.
test('Codex rejects a repeated model page cursor', async (t) => {
  const state = await fixture(t);
  const scripts = await stageRuntime(state.root);
  await installCli(state.bin, 'codex', '@openai/codex', `
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      const frame = JSON.parse(line);
      if (frame.method === 'initialize') console.log(JSON.stringify({ id: frame.id, result: {} }));
      if (frame.method === 'model/list') {
        console.log(JSON.stringify({ id: frame.id, result: { data: [{ id: 'partial' }], nextCursor: 'repeated' } }));
      }
    });
  `);
  const codex = { cliSource: 'cli', bypassHookTrust: false };
  const result = await runAdapter(state, 'codex', { codex }, { scripts });
  assert.equal(result.code, 0);
  const reply = JSON.parse(result.stdout);
  assert.deepEqual(reply.environment, { status: 'unavailable', code: 'introspectionFailed' });
  assert.equal(reply.models, undefined);
});

// Test Value Gate: conflicts and user text would switch the CLI out of an
// initialize-only exchange. A second adapter frame must fail before launch.
test('Claude forwards settings and sends only initialize with no process token', async (t) => {
  const state = await fixture(t);
  await installCli(state.bin, 'claude', '@anthropic-ai/claude-code', `
    ${testEnvironmentChecks}
    assert.deepEqual(process.argv.slice(2), [
      '--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose',
      '--settings', 'settings.json', '--add-dir', 'workspace', 'extra-directory', '--mcp-config={} ',
    ]);
    fs.writeFileSync('claude.started', '');
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      assert.deepEqual(JSON.parse(line), {
        type: 'control_request', request_id: 'introspect-1', request: { subtype: 'initialize' },
      });
      console.log(JSON.stringify({ type: 'control_response', response: {
        request_id: 'introspect-1', subtype: 'success', response: { models: [
          { value: 'default', displayName: 'Implicit default' },
          { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'gateway-sonnet', description: 'Safe model',
            supportsEffort: true, supportedEffortLevels: ['medium', 'high'] },
          { value: 'haiku', displayName: 'Haiku', supportsEffort: false },
        ] },
      } }));
    });
    setInterval(() => {}, 1000);
  `);
  const args = [
    '--settings', 'settings.json', '--resume', 'old-session', '--model=skip',
    '--output-format', 'text', '-p', '--print', '--continue', '-c', '--input-format=text', '--verbose',
    '--effort', 'max', '--session-id=skip', '-r', 'other-session', '--add-dir', 'workspace', 'extra-directory',
    '--mcp-config={} ', 'a positional prompt', '--from-pr', 'link',
    '--system-prompt', '--add-dir=system-prompt-value', '-n', '--settings=short-option-value',
    '--tools', '--mcp-config=tool-list-value',
  ];
  const invalid = await runAdapter(state, 'claude-code', { args }, { raw: (request) => (JSON.stringify(request) + '\n').repeat(2) });
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stdout, '');
  await assert.rejects(fs.stat(path.join(state.root, 'claude.started')), { code: 'ENOENT' });
  const result = await runAdapter(state, 'claude-code', { args });
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout).models, [
    { id: 'sonnet', displayName: 'Sonnet (gateway-sonnet)', description: 'Safe model', efforts: ['medium', 'high'] },
    { id: 'haiku', displayName: 'Haiku', efforts: [] },
  ]);
});

// Test Value Gate: a status-only or nonzero listing must not be confused with
// a catalog. Real TSV output supplies a label and an ID with no separate effort menu.
test('Antigravity checks agy and parses only model rows', async (t) => {
  const state = await fixture(t);
  const models = Array.from({ length: 27 }, (_, i) => ({ id: `agy-model-${i}`, displayName: `Agy Model ${i}`, efforts: [] }));
  await installCli(state.bin, 'agy', 'agy', `
    ${testEnvironmentChecks}
    const args = process.argv.slice(2);
    if (args[0] === '--version') { assert.equal(args.length, 1); console.log('1.5.15'); }
    else {
      assert.deepEqual(args, ['models']);
      console.log('Fetching available models...');
      if (!process.env.FIXTURE_EMPTY) console.log(${JSON.stringify(models.map(({ id, displayName }) => `${id}\t${displayName}`).join('\n'))});
    }
  `);
  const native = () => introspectNativeExecutor(nativeExecutor('antigravity'), {
    platform: 'antigravity', workspace: state.root, env: state.env,
  });
  const result = await native();
  assert.equal(result.environment, 'available');
  assert.deepEqual(result.models.map(({ id, displayName, efforts }) => ({ id, displayName, efforts })), models);
  state.env.FIXTURE_EMPTY = '1';
  const empty = await native();
  assert.equal(empty.environment, 'unavailable');
  assert.equal(empty.diagnostics[0].code, 'introspectionFailed');
});

// Test Value Gate: the real inspect path must keep ACP reasoning effort
// separate, and static inspection must check availability without starting ACP.
test('external ACP inspect reads capability options and static mode uses configured models', async (t) => {
  const { root, env } = await fixture(t);
  const trace = path.join(root, 'acp.jsonl');
  const require = createRequire(import.meta.url);
  const agent = require.resolve('./fixtures/acp-agent.mjs');
  await fs.writeFile(path.join(root, 'acp'), `import(${JSON.stringify(pathToFileURL(agent).href)});`);
  const executor = { key: 'agy', adapter: 'acp', acpPreset: 'agy',
    acpCommand: process.execPath, models: [{ id: 'static-model' }] };
  const inspect = (settings) => inspectRegistry([{ ...executor, ...settings }], { executors: ['agy'], json: true }, {
    modelProfiles: [{ id: 'gemini-*', tiers: ['standard'], minEffort: 'medium' }],
    platform: 'antigravity', workspace: root, env: { ...env, ACP_TEST_TRACE: trace, ACP_TEST_CASE: '{"agyModels":true}' },
  });
  const result = JSON.parse(await inspect({}));
  assert.deepEqual(result.diagnostics, []);
  assert.equal(result.adapter, 'acp');
  assert.equal(result.defaultModel, 'gemini-4-neon');
  assert.equal(result.defaultEffort, 'high');
  assert.deepEqual(result.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.deepEqual(result.models.map(({ id }) => id), ['gemini-flash', 'gemini-4-neon', 'static-model']);
  assert.deepEqual(result.models[1].tiers, ['standard']);
  assert.deepEqual(result.models[1].tierEfforts, { fast: 'medium', standard: 'medium', strong: 'high', frontier: 'xhigh' });
  assert.equal(result.families, undefined);
  const calls = (await fs.readFile(trace, 'utf8')).trim().split('\n').map(JSON.parse);
  assert.ok(calls.some(({ method }) => method === 'session/new'));
  assert.ok(!calls.some(({ method }) => method === 'session/prompt'));
  await fs.unlink(trace);
  const staticResult = JSON.parse(await inspect({ acpInspectMode: 'static' }));
  assert.equal(staticResult.environment, 'available');
  assert.deepEqual(staticResult.models.map(({ id }) => id), ['static-model']);
  await assert.rejects(fs.stat(trace), { code: 'ENOENT' });
  const missing = JSON.parse(await inspect({ acpInspectMode: 'static', acpCommand: path.join(root, 'missing') }));
  assert.equal(missing.environment, 'unavailable');
  assert.ok(missing.diagnostics.some(({ code }) => code === 'backendUnavailable'));
});

// Test Value Gate: config-time native suggestions probe each supported backend
// CLI, while runtime inspect rejects native targets before launching a process.
test('config-time native probe maps each supported platform while runtime inspect rejects native', async (t) => {
  const state = await fixture(t);
  await installCli(state.bin, 'codex', '@openai/codex', `
    ${testEnvironmentChecks}
    const lines = require('node:readline').createInterface({ input: process.stdin });
    lines.on('line', (line) => {
      const frame = JSON.parse(line);
      assert.ok(['initialize', 'initialized', 'model/list'].includes(frame.method));
      if (frame.method === 'initialize') console.log(JSON.stringify({ id: frame.id, result: {} }));
      if (frame.method === 'model/list') console.log(JSON.stringify({ id: frame.id, result: { data: [{ id: 'codex-live', isDefault: true }] } }));
    });
  `);
  await installCli(state.bin, 'claude', '@anthropic-ai/claude-code', `
    ${testEnvironmentChecks}
    require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
      assert.deepEqual(JSON.parse(line), { type: 'control_request', request_id: 'introspect-1', request: { subtype: 'initialize' } });
      console.log(JSON.stringify({ type: 'control_response', response: {
        request_id: 'introspect-1', subtype: 'success', response: { models: [{ value: 'only-live', supportsEffort: false }] }
      } }));
    });
  `);
  await installCli(state.bin, 'agy', 'agy', `
    ${testEnvironmentChecks}
    if (process.argv[2] === '--version') console.log('1.5.15');
    else { assert.deepEqual(process.argv.slice(2), ['models']); console.log('agy-native\\tAGY Native'); }
  `);
  for (const [platform, adapter, id] of [['codex', 'codex', 'codex-live'], ['claude', 'claude-code', 'only-live'], ['antigravity', 'antigravity', 'agy-native']]) {
    await assert.rejects(
      inspectRegistry([], { executors: ['native'], json: true }, { platform, workspace: state.root, env: state.env }),
      { code: 'nativeUnsupported' },
    );
    const result = await introspectNativeExecutor(nativeExecutor(platform, {}), {
      platform, workspace: state.root, env: state.env,
    });
    assert.equal(result.executor, 'native');
    assert.equal(result.adapter, adapter);
    assert.equal(result.source, 'dynamic');
    assert.equal(result.environment, 'available');
    assert.deepEqual(result.models.map((model) => model.id), [id]);
  }
});

// Test Value Gate: a batch path and a link must not become process commands.
// The Windows rules are exercised with the host file system and current Node
// binary so this case also runs when the test runner is outside Windows.
test('probe validates the Windows shim and passes its args directly to Node', async (t) => {
  const { root, bin, env } = await fixture(t);
  const { shim, directory } = await installShim(bin, 'fixture', 'fixture-cli', 'console.log(JSON.stringify(process.argv.slice(2)));');
  const options = { cwd: root, env, platform: 'win32' };
  const args = ['中文', '& echo injected > unwanted'];
  const invocation = await resolveProbeExecutable('fixture', args, options);
  assert.equal(invocation.command, process.execPath);
  const result = await runProbeProcess(invocation, options);
  assert.equal(result.code, 0);
  assert.deepEqual(JSON.parse(result.stdout), args);
  await assert.rejects(fs.stat(path.join(root, 'unwanted')), { code: 'ENOENT' });

  const batch = path.join(bin, 'fixture.bat');
  await fs.copyFile(shim, batch);
  await assert.rejects(resolveProbeExecutable(batch, [], options), { code: 'executableShimUnsupported' });
  const moved = path.join(root, 'real-package');
  await fs.rename(directory, moved);
  await fs.symlink(moved, directory, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(resolveProbeExecutable(shim, [], options), { code: 'executableShimUnsupported' });
  await fs.appendFile(shim, 'echo injected > unwanted\r\n');
  await assert.rejects(resolveProbeExecutable(shim, [], options), { code: 'executableShimUnsupported' });
});

// Test Value Gate: a POSIX descendant can keep the probe pipe open after the
// launcher exits. The probe must still reach its deadline and release the pipe.
test('probe deadline applies after the child exits with inherited stdout open', {
  skip: process.platform === 'win32', timeout: 6000,
}, async (t) => {
  const { root } = await fixture(t);
  const pidFile = path.join(root, 'holder.pid');
  const command = process.execPath;
  const args = ['-e', `
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'],
      { stdio: ['ignore', 1, 'ignore'] });
    require('node:fs').writeFileSync(process.argv[1], String(child.pid));
    child.unref();
  `, pidFile];
  try {
    await assert.rejects(runProbeProcess({ command, args }, { cwd: root, signal: AbortSignal.timeout(2000) }), { code: 'introspectionTimeout' });
    assert.ok(Number(await fs.readFile(pidFile, 'utf8')) > 0);
  } finally {
    const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => ''));
    if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already finished. */ } }
  }
});

// Test Value Gate: managed inspect owns its POSIX group and reaches close
// even when a backend leaves a descendant holding the inherited pipe.
for (const timeout of [false, true]) {
  test(`inspect kills its POSIX descendants on ${timeout ? 'timeout' : 'normal exit'}`, {
    skip: process.platform === 'win32', timeout: 7000,
  }, async (t) => {
    const { root } = await fixture(t);
    const pidFile = path.join(root, 'owned.pid');
    const heartbeat = path.join(root, 'heartbeat');
    const command = process.execPath;
    const args = ['-e', `
      const script = 'setInterval(() => require("node:fs").appendFileSync(process.argv[1], "x"), 40)';
      const child = require('node:child_process').spawn(process.execPath, ['-e', script, process.argv[2]], { stdio: ['ignore', 1, 'ignore'] });
      require('node:fs').writeFileSync(process.argv[1], String(child.pid));
      child.unref();
      if (${timeout}) setInterval(() => {}, 1000);
      else console.log('finished');
    `, pidFile, heartbeat];
    const outcome = runProbeProcess({ command, args }, {
      cwd: root, signal: AbortSignal.timeout(1500), containment: {},
    });
    try {
      if (timeout) await assert.rejects(outcome, { code: 'introspectionTimeout' });
      else {
        const result = await outcome;
        assert.equal(result.code, 0);
        assert.equal(result.stdout.trim(), 'finished');
      }
      const pid = Number(await fs.readFile(pidFile, 'utf8'));
      assert.ok(pid > 0);
      const heartbeatSize = () => fs.stat(heartbeat).then((stat) => stat.size, (error) => {
        if (error.code === 'ENOENT') return 0;
        throw error;
      });
      const size = await heartbeatSize();
      if (timeout) assert.ok(size > 0);
      await delay(200);
      assert.equal(await heartbeatSize(), size);
    } finally {
      const pid = Number(await fs.readFile(pidFile, 'utf8').catch(() => ''));
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* Already finished. */ } }
    }
  });
}

function deniedGroupProbe({ platform = 'darwin', code = 'EPERM', check = process.kill, ...options } = {}) {
  // Keep the real leader alive until the direct SIGKILL fallback. Only the
  // group signal is denied, so a real existence check needs the leader reaped.
  const args = ['-e', "console.log('ready'); setTimeout(() => {}, 3000);"];
  return runProbeProcess({ command: process.execPath, args }, {
    containment: {}, platform, ...options,
    killProcess(pid, signal) {
      if (signal === 0) return check(pid, signal);
      throw Object.assign(new Error(code), { code });
    },
  });
}

// Test Value Gate: a transient Darwin denial must not mask the byte-limit diagnostic.
test('Darwin probe preserves overflow once the denied group disappears', { skip: process.platform === 'win32' }, async () => {
  await assert.rejects(deniedGroupProbe({ maxOutputBytes: 1 }), { code: 'introspectionOutputTooLarge' });
});

// Test Value Gate: early success requires both stopping the leader and confirming group removal.
test('Darwin probe keeps the first reply after denied group cleanup', { skip: process.platform === 'win32' }, async () => {
  const { result, signal } = await deniedGroupProbe({ onLine: (line) => line });
  assert.equal(result, 'ready');
  assert.equal(signal, 'SIGKILL');
});

// Test Value Gate: a zombie descendant can outlast the leader until the pipes close.
test('Darwin probe accepts group removal confirmed at close', { skip: process.platform === 'win32' }, async () => {
  let denied = true;
  const { result } = await deniedGroupProbe({
    onLine: (line) => line,
    check(pid, signal) {
      if (!denied) return process.kill(pid, signal);
      denied = false;
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    },
  });
  assert.equal(result, 'ready');
});

// Test Value Gate: a normal exit that first sees Darwin EPERM at exit must
// resolve only when close confirms the group is gone, and fail closed otherwise.
test('Darwin probe confirms normal-exit denied group cleanup at close', { skip: process.platform === 'win32' }, async () => {
  const args = ['-e', "console.log('done');"];
  const runNormalExit = (check) => runProbeProcess({ command: process.execPath, args }, {
    containment: {}, platform: 'darwin',
    killProcess(pid, signal) {
      if (signal === 0) return check(pid, signal);
      throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    },
  });
  const ok = await runNormalExit(process.kill);
  assert.equal(ok.stdout.trim(), 'done');
  await assert.rejects(
    runNormalExit(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); }),
    { code: 'introspectionContainmentFailed' },
  );
});

for (const [reason, options] of [
  ['persistent Darwin EPERM', { check() { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } }],
  ['persistent Darwin EPERM after a valid reply', {
    onLine: (line) => line,
    check() { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); },
  }],
  ['a group still present on Darwin', { check: () => true }],
  ['Linux EPERM', { platform: 'linux' }],
  ['Darwin EINVAL', { code: 'EINVAL' }],
]) {
  // Test Value Gate: neither unresolved cleanup nor unrelated signal errors may pass as successful containment.
  test(`probe group cleanup fails closed for ${reason}`, { skip: process.platform === 'win32' }, async () => {
    const mode = options.onLine ? {} : { maxOutputBytes: 1 };
    await assert.rejects(deniedGroupProbe({ ...mode, ...options }), { code: 'introspectionContainmentFailed' });
  });
}

// Test Value Gate: a real Darwin group leader can exit while its last line is
// being processed. Reaping it must not turn a valid reply into a cleanup error.
test('Darwin probe preserves a reply when the leader exits during onLine', {
  skip: process.platform !== 'darwin',
}, async () => {
  const args = ['-e', `process.stdin.once('data', () => process.exit(0)); console.log('ready');`];
  const { result } = await runProbeProcess({ command: process.execPath, args }, {
    containment: {},
    onLine(line, send) {
      send('finish');
      // Give the child time to exit without letting libuv reap it yet.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      return line;
    },
  });
  assert.equal(result, 'ready');
});

const inspectNative = (platform, state, config = {}) => introspectNativeExecutor(nativeExecutor(platform, config), {
  platform, workspace: state.root, env: state.env, timeoutMs: 5000,
});

test('OpenCode probes one offline model directory up to 8 MiB and keeps a late default', async (t) => {
  const state = await fixture(t);
  await installCli(state.bin, 'opencode', 'opencode-ai', `
const assert = require('node:assert/strict');
assert.deepEqual(process.argv.slice(2), ['api', 'GET', '/api/model', '--standalone']);
assert.equal(process.env.OPENCODE_DISABLE_MODELS_FETCH, '1');
assert.equal(process.env.OPENCODE_DISABLE_AUTOUPDATE, '1');
const models = [
  ...Array.from({ length: 140 }, (_, index) => ({ providerID: 'fixture', modelID: 'model-' + index, variants: [{ id: 'low' }, { id: 'high' }] })),
  { providerID: 'fixture', id: 'disabled', enabled: false },
  { providerID: 'fixture', id: 'inactive', status: 'inactive' },
  { providerID: 'fixture', id: 'embedding', type: 'embedding' },
  { providerID: 'fixture', id: 'fixture/late', name: 'Late default', isDefault: true, variants: [{ id: 'high' }] },
];
console.log(JSON.stringify({ models, padding: 'x'.repeat(process.env.FIXTURE_LARGE ? 8 * 1024 * 1024 : 7 * 1024 * 1024) }));
`);
  const directory = await inspectNative('opencode', state);
  assert.equal(directory.environment, 'available');
  assert.equal(directory.models.length, 128);
  assert.equal(directory.defaultModel, 'fixture/late');
  assert.equal(directory.models.find(({ id }) => id === 'fixture/late').displayName, 'Late default');
  assert.deepEqual(directory.models.find(({ id }) => id === 'fixture/model-0').efforts, ['low', 'high']);
  assert.ok(directory.models.every(({ id }) => !/disabled|inactive|embedding/.test(id)));
  state.env.FIXTURE_LARGE = '1';
  const rejected = await inspectNative('opencode', state);
  assert.equal(rejected.environment, 'unavailable');
  assert.equal(rejected.diagnostics[0].code, 'introspectionOutputTooLarge');
});

test('probe stderr retains only complete UTF-8 characters within the byte budget', async () => {
  const command = process.execPath;
  const args = ['-e', "process.stderr.write('prefix界🌏尾')"];
  for (const [maxStderrBytes, expected] of [[9, '🌏尾'], [6, '尾'], [2, '']]) {
    const { code, stderr } = await runProbeProcess({ command, args }, { maxStderrBytes });
    assert.equal(code, 0);
    assert.equal(stderr, expected);
  }
});

test('Pi uses two offline RPC requests, retains a late default and maps available thinking strengths', async (t) => {
  const state = await fixture(t);
  await installCli(state.bin, 'pi', '@earendil-works/pi-coding-agent', `
const assert = require('node:assert/strict');
const readline = require('node:readline');
const extra = process.env.EXPECT_AGENT ? ['--agent-dir', process.env.EXPECT_AGENT] : [];
assert.deepEqual(process.argv.slice(2), ['--mode', 'rpc', '--no-session', '--no-extensions', '--no-skills', '--no-prompt-templates', '--no-themes', '--no-context-files', '--no-mcp', '--offline', ...extra]);
const current = { provider: 'probe', id: 'default', name: 'Current', reasoning: true, thinkingLevelMap: { off: 'off', low: 'low', medium: null, high: 0 } };
const lines = readline.createInterface({ input: process.stdin });
let stateRequest;
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.type === 'get_state') { stateRequest = frame; return; }
  assert.equal(frame.type, 'get_available_models');
  const answer = ({ id, type }, data) => console.log(JSON.stringify({ id, type: 'response', command: type, success: true, data }));
  answer(frame, { models: [
    { provider: 'probe', id: 'capable', reasoning: true },
    { id: 'sparse', reasoning: true, thinkingLevelMap: { max: 'max' } },
    { id: 'extended', reasoning: true, thinkingLevelMap: { max: 'max', xhigh: 'xhigh' } },
    { id: 'limited', reasoning: true, thinkingLevelMap: { low: 'off', high: null, xhigh: null, max: 'off' } },
    { id: 'no-reasoning', reasoning: false, thinkingLevelMap: { high: 1 } },
    ...Array.from({ length: 130 }, (_, index) => ({ id: 'model-' + index })),
    current,
  ], padding: 'x'.repeat(2 * 1024 * 1024) });
  answer(stateRequest, { model: current, thinkingLevel: 'high' });
});
`);
  const directory = await inspectNative('pi', state);
  assert.equal(directory.defaultModel, 'probe/default');
  assert.equal(directory.defaultEffort, 'high');
  assert.equal(directory.models.length, 128);
  const model = (id) => directory.models.find((model) => model.id === id);
  const basic = ['minimal', 'low', 'medium', 'high'];
  assert.deepEqual(model('probe/capable').efforts, basic);
  assert.deepEqual(model('sparse').efforts, [...basic, 'max']);
  assert.deepEqual(model('extended').efforts, [...basic, 'xhigh', 'max']);
  assert.deepEqual(model('limited').efforts, ['minimal', 'medium']);
  assert.deepEqual(model('probe/default').efforts, ['minimal', 'low', 'high']);
  assert.deepEqual(model('no-reasoning').efforts, []);
  const frame = await runBuiltinIntrospection('pi', {
    protocolVersion: 8, type: 'introspect', executor: 'external', workspace: state.root,
    args: ['--session-dir', 'ignored', '--agent-dir=custom', '--extension', 'ignored', '--tools', 'read'],
  }, { ...state.env, EXPECT_AGENT: 'custom' });
  assert.equal(frame.environment.status, 'available');
  assert.equal(frame.defaultModel, 'probe/default');
  assert.equal(frame.defaultEffort, 'high');
  assert.equal(frame.models.length, 128);
  assert.deepEqual(frame.models.find((item) => item.isDefault), {
    id: 'probe/default', displayName: 'Current', isDefault: true, efforts: ['minimal', 'low', 'high'], defaultEffort: 'high',
  });
});

test('Grok inspects ACP initialize only and maps reasoning metadata', async (t) => {
  const state = await fixture(t);
  await installCli(state.bin, 'grok', '@xai-official/grok', `
const assert = require('node:assert/strict');
const readline = require('node:readline');
const fs = require('node:fs');
const path = require('node:path');
assert.deepEqual(process.argv.slice(2), ['agent', '--no-leader', 'stdio']);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  fs.appendFileSync(path.join(process.cwd(), 'grok-requests'), frame.method + '\\n');
  assert.equal(frame.method, 'initialize');
  assert.equal(frame.params.protocolVersion, 1);
  console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result: { _meta: { modelState: { currentModelId: 'grok-main', availableModels: [
    { modelId: 'no-effort', name: 'No effort', _meta: { supportsReasoningEffort: false, reasoningEfforts: [{ value: 'high' }] } },
    { modelId: 'grok-main', name: 'Grok', description: 'Probe model', _meta: { reasoningEfforts: [{ id: 'low' }, { value: 'high', default: true }] } },
  ] } } } }));
});
`);
  const directory = await inspectNative('grok', state);
  assert.equal(directory.defaultModel, 'grok-main');
  assert.equal(directory.defaultEffort, 'high');
  assert.deepEqual(directory.models.map(({ id, efforts }) => [id, efforts]), [['no-effort', []], ['grok-main', ['low', 'high']]]);
  assert.equal(await fs.readFile(path.join(state.root, 'grok-requests'), 'utf8'), 'initialize\n');
});

test('Copilot merges ACP model menus and cleans only its verified empty session skeleton after close', async (t) => {
  const state = await fixture(t);
  const home = path.join(state.root, 'copilot-home');
  const sessions = path.join(home, 'session-state');
  await fs.mkdir(sessions, { recursive: true });
  const id = (n) => `0a000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  state.env.COPILOT_HOME = home;
  await fs.mkdir(path.join(sessions, id(1)));
  const foreign = path.join(state.root, 'foreign');
  await fs.mkdir(foreign);
  await fs.writeFile(path.join(foreign, 'keep'), 'foreign content');
  await installCli(state.bin, 'copilot', '@github/copilot', `
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
assert.deepEqual(process.argv.slice(2), ['--acp', '--no-auto-update', '--disable-builtin-mcps', '--no-custom-instructions', '--disable-client-telemetry', '--sync-session=off']);
assert.equal(process.env.COPILOT_AUTO_UPDATE, 'false');
assert.equal(process.env.COPILOT_TELEMETRY_DISABLED, 'true');
const id = process.env.FIXTURE_SESSION_ID;
const session = path.join(process.env.COPILOT_HOME, 'session-state', id);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  const answer = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
  fs.appendFileSync(path.join(process.cwd(), 'copilot-requests'), frame.method + '\\n');
  if (frame.method === 'initialize') {
    assert.equal(frame.params.protocolVersion, 1);
    answer({ agentCapabilities: { sessionCapabilities: { close: {} } } });
  } else if (frame.method === 'session/new') {
    assert.deepEqual(frame.params, { cwd: process.cwd(), mcpServers: [] });
    if (process.env.FIXTURE_SESSION_KIND === 'directory-link') {
      fs.symlinkSync(path.join(process.cwd(), 'foreign'), session, 'junction');
    } else {
      fs.mkdirSync(session, { recursive: true });
      if (process.env.FIXTURE_SESSION_KIND === 'acp-skeleton') {
        for (const sub of ['checkpoints', 'files', 'research']) fs.mkdirSync(path.join(session, sub));
        fs.writeFileSync(path.join(session, 'checkpoints', 'index.md'), '# Checkpoint History\\n\\n| # | Title | File |\\n|---|---|---|\\n');
        fs.writeFileSync(path.join(session, '.workspace-fork.lock'), '');
        fs.writeFileSync(path.join(session, 'workspace.yaml'), [
          'id: ' + id,
          'cwd: ' + process.cwd(),
          'client_name: github/acp',
          'last_client_name: github/acp',
          'user_named: false',
          'summary_count: 0',
          'fork_count: 0',
        ].join('\\n') + '\\n');
      } else if (process.env.FIXTURE_SESSION_KIND === 'nonempty-subdir') {
        fs.mkdirSync(path.join(session, 'checkpoints'));
        fs.writeFileSync(path.join(session, 'checkpoints', 'index.md'), '# Checkpoint History\\n\\n| # | Title | File |\\n|---|---|---|\\n| 1 | Real checkpoint | 001.md |\\n');
        fs.writeFileSync(path.join(session, 'workspace.yaml'), 'id: ' + id + '\\nsummary_count: 0\\n');
      } else if (process.env.FIXTURE_SESSION_KIND === 'preamble-notes') {
        fs.mkdirSync(path.join(session, 'checkpoints'));
        fs.writeFileSync(path.join(session, 'checkpoints', 'index.md'), '# User Notes\\nKeep this note!\\n| # | Title | File |\\n|---|---|---|\\n');
        fs.writeFileSync(path.join(session, 'workspace.yaml'), 'id: ' + id + '\\nsummary_count: 0\\nclient_name: github/acp\\n');
      } else if (process.env.FIXTURE_SESSION_KIND === 'used-workspace') {
        fs.writeFileSync(path.join(session, 'workspace.yaml'), 'id: ' + id + '\\nsummary_count: 1\\nclient_name: github/acp\\n');
      } else {
        fs.writeFileSync(path.join(session, 'workspace.yaml'), '');
        if (process.env.FIXTURE_SESSION_KIND === 'events-link') {
          fs.symlinkSync(path.join(process.cwd(), 'foreign', 'keep'), path.join(session, 'events.jsonl'), 'file');
        } else {
          fs.writeFileSync(path.join(session, 'events.jsonl'), process.env.FIXTURE_SESSION_KIND === 'events' ? '{"type":"user.message"}\\n' : '');
        }
      }
    }
    answer({ sessionId: id, models: { currentModelId: 'primary', availableModels: [{ modelId: 'primary', name: 'Primary' }, { modelId: 'legacy-only' }] },
      configOptions: [
        { category: 'model', currentValue: 'menu-only', options: [{ value: 'primary' }, { value: 'menu-only', name: 'Menu only' }] },
        { category: 'thought_level', currentValue: 'high', options: [{ value: 'low' }, { value: 'high' }] },
      ],
    });
  } else {
    assert.equal(frame.method, 'session/close');
    assert.equal(frame.params.sessionId, id);
    assert.ok(fs.existsSync(session));
    if (process.env.FIXTURE_SESSION_KIND === 'close-error') {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, error: { code: -32000, message: 'busy' } }));
    } else {
      answer({});
    }
  }
});
`);
  const cases = [[id(0), 'empty', false], [id(1), 'empty', true], [id(2), 'events', true],
    [id(3), 'directory-link', true], [id(4), 'events-link', true], [id(5) + '-extra', 'empty', true],
    [id(6), 'acp-skeleton', false], [id(7), 'nonempty-subdir', true], [id(8), 'used-workspace', true],
    [id(9), 'preamble-notes', true], [id(10), 'close-error', true]];
  if (process.platform === 'win32') {
    const trial = path.join(state.root, 'test-file-link');
    try { await fs.symlink(path.join(foreign, 'keep'), trial, 'file'); }
    catch (error) {
      if (error.code !== 'EPERM') throw error;
      cases.splice(4, 1);
      t.diagnostic('Windows did not grant permission to create a file symlink. Directory junction coverage remains active.');
    }
  }
  for (const [sessionId, kind, keep] of cases) {
    Object.assign(state.env, { FIXTURE_SESSION_ID: sessionId, FIXTURE_SESSION_KIND: kind });
    const directory = await inspectNative('copilot', state);
    assert.equal(directory.defaultModel, 'primary', JSON.stringify(directory.diagnostics));
    assert.deepEqual(new Set(directory.models.map(({ id }) => id)), new Set(['primary', 'legacy-only', 'menu-only']));
    assert.deepEqual(directory.supportedEfforts, ['low', 'high']);
    assert.equal(directory.defaultEffort, 'high');
    const exists = await fs.lstat(path.join(sessions, sessionId)).then(() => true, () => false);
    assert.equal(exists, keep, kind);
  }
  assert.equal(await fs.readFile(path.join(state.root, 'copilot-requests'), 'utf8'), 'initialize\nsession/new\nsession/close\n'.repeat(cases.length));
  assert.equal(await fs.readFile(path.join(foreign, 'keep'), 'utf8'), 'foreign content');
  assert.equal(await fs.readFile(path.join(sessions, id(2), 'events.jsonl'), 'utf8'), '{"type":"user.message"}\n');

  // When COPILOT_HOME is unset, cleanup resolves env.HOME/.copilot rather than process os.homedir().
  const customHome = path.join(state.root, 'custom-home');
  const customSessions = path.join(customHome, '.copilot', 'session-state');
  await fs.mkdir(customSessions, { recursive: true });
  await installCli(state.bin, 'copilot', '@github/copilot', `
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const id = process.env.FIXTURE_SESSION_ID;
const session = path.join(process.env.HOME || process.env.USERPROFILE, '.copilot', 'session-state', id);
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  const answer = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id: frame.id, result }));
  if (frame.method === 'initialize') answer({ agentCapabilities: { sessionCapabilities: { close: {} } } });
  else if (frame.method === 'session/new') {
    fs.mkdirSync(session, { recursive: true });
    fs.writeFileSync(path.join(session, 'workspace.yaml'), 'id: ' + id + '\\nsummary_count: 0\\nclient_name: github/acp\\n');
    answer({ sessionId: id, models: { currentModelId: 'primary', availableModels: [{ modelId: 'primary' }] } });
  } else answer({});
});
`);
  const envWithoutCopilotHome = { ...state.env, HOME: customHome, USERPROFILE: customHome, FIXTURE_SESSION_ID: id(11) };
  delete envWithoutCopilotHome.COPILOT_HOME;
  const fromEnvHome = await inspectNative('copilot', { ...state, env: envWithoutCopilotHome });
  assert.equal(fromEnvHome.defaultModel, 'primary');
  assert.equal(await fs.lstat(path.join(customSessions, id(11))).then(() => true, () => false), false);
});
