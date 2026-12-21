import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { nativeTest } from './fixtures/native-test.mjs';
import { runTask, sendInput, waitRuns, stopRun, readRun } from '../commands/scripts/runtime/commands.mjs';
import { storeContext, openRun, readSnapshot, delay } from '../commands/scripts/runtime/store.mjs';
import { selectExecution } from '../commands/scripts/runtime/plan.mjs';
import { prepareRun } from '../commands/scripts/runtime/runner.mjs';
import { createChildBridge } from '../commands/scripts/runtime/adapter-channel.mjs';
import { protectPrivatePath } from '../commands/scripts/runtime/platform.mjs';
import { checkArguments } from '../commands/scripts/adapters/arguments.mjs';
import { PI_THINKING_LEVELS, checkPiArguments, extractPiArgs, analyzePiToolRestrictions, buildPiArgs } from '../commands/scripts/adapters/pi-arguments.mjs';

test('Pi preflight protects RPC controls and separates model, effort and permission errors', () => {
  const conflict = (args, execution) => assert.throws(() => checkPiArguments({ args, execution }), { code: 'adapterArgumentConflict' });
  for (const flag of ['prompt', '@file', '-', '--', 'install', 'remove', 'uninstall', 'update', 'list', 'config', 'auth', 'mcp',
    '--mode=rpc', '--print', '-p', '--continue', '-c', '--resume', '-r', '--session', '--session-id', '--fork',
    '--export', '--list-models', '--tui-mode', '--help', '-h', '--version', '-v']) conflict([flag]);
  for (const args of [['-np', 'prompt'], ['--offline', 'install'], ['--agent-dir'], ['--tools', '--mode', 'text'],
    ['--tools', 'read,+grep'], ['-t', '-foo*'], ['--flag', '@file']]) conflict(args);
  for (const flag of ['--model', '--provider']) conflict([flag, 'other'], { model: 'p/m' });
  const execution = { reasoningEffort: 'medium' };
  conflict(['--thinking=high'], execution);
  assert.deepEqual(PI_THINKING_LEVELS, ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
  for (const level of PI_THINKING_LEVELS) {
    checkPiArguments({ args: [], execution: { reasoningEffort: level } });
    conflict(['--model=p/id:tag:' + level], execution);
  }
  checkPiArguments({ args: ['--model', 'p/id:HIGH', '-nt', '-nbt', '-xt', 'bash', '-ne', '-ns', '-np', '-nc', '-na',
    '-n', 'name', '-e', 'extension', '-a', '--custom', 'value', '--no-session'], permissionMode: 'default', execution });
  assert.throws(() => checkPiArguments({ args: [], permissionMode: 'ask' }), { code: 'permissionModeUnavailable' });
  assert.throws(() => checkPiArguments({ args: [], execution: { reasoningEffort: 'ultra' } }), { code: 'reasoningEffortUnsupported' });
});

test('offline probes and recovery forward only selected directories', () => {
  for (const flag of ['--system-prompt', '--append-system-prompt', '--model', '-e']) {
    assert.deepEqual(extractPiArgs([flag, '--agent-dir', '/fake', '--session-dir=real'], ['--agent-dir', '--session-dir']),
      ['--session-dir', 'real']);
  }
  for (const flag of ['--system-prompt', '--append-system-prompt']) {
    assert.deepEqual(buildPiArgs({ args: [flag + '=- bullet'] }), ['--mode', 'rpc', flag, '- bullet']);
  }
  const args = ['--agent-dir=agent path', '--extension', 'unsafe', '--session-dir', 'sessions', '--api-key', 'private'];
  assert.deepEqual(extractPiArgs(args, ['--agent-dir']), ['--agent-dir', 'agent path']);
  assert.deepEqual(extractPiArgs(args, ['--session-dir', '--agent-dir']), ['--agent-dir', 'agent path', '--session-dir', 'sessions']);
  assert.deepEqual(extractPiArgs(['--agent-dir', 'one', '--agent-dir', 'two', '--', '--agent-dir', 'ignored'], ['--agent-dir']),
    ['--agent-dir', 'one', '--agent-dir', 'two']);
});

const commTools = ['aw__send_parent', 'aw__receive_parent'];

test('last Pi list wins per flag family, with ordered exact modifiers and anchored exclusions', () => {
  const check = (args, denied, allowlistMode = false) =>
    assert.deepEqual(analyzePiToolRestrictions(args, commTools), { denied, allowlistMode });
  for (const flag of ['--no-tools', '-nt']) check([flag], true);
  for (const flag of ['--no-builtin-tools', '-nbt']) check([flag], false);
  check(['--tools', 'read,grep', '-t', '+ls,-aw__send_parent'], true);
  check(['-t=-aw__send_parent', '--tools=read,*'], false, true);
  check(['--tools', '-aw__send_parent,+aw__send_parent'], false);
  check(['--exclude-tools', '*', '-xt=bash'], false);
  check(['-xt', 'bash', '--exclude-tools', 'grep, aw*receive*parent'], true);
  check(['--tools', 'read', '-xt=*__send_parent'], true, true);
  check(['-xt', 'aw.+*,parent,AW*'], false);
});

test('Pi builds separated RPC argv and augments only the effective permitted allowlist', () => {
  const options = { extensionPath: 'bridge.mjs', commTools };
  const args = Object.freeze(['--tools=ls', '-t=read,aw__send_parent', '-xt=bash', '--agent-dir=a=b', '--custom=x']);
  assert.deepEqual(buildPiArgs({ args, sessionId: 'session', execution: { model: 'p/id', reasoningEffort: 'off' } }, options),
    ['--mode', 'rpc', '--extension', 'bridge.mjs', '--tools', 'ls', '-t', 'read,aw__send_parent,aw__receive_parent', '-xt', 'bash',
      '--agent-dir', 'a=b', '--custom=x', '--session', 'session', '--model', 'p/id', '--thinking', 'off']);
  for (const restricted of [['--tools', 'read', '-nt'], ['-xt', '*'], ['-t', '-aw__receive_parent']]) {
    assert.deepEqual(buildPiArgs({ args: restricted }, options), ['--mode', 'rpc', ...restricted]);
  }
  for (const value of ['+grep,-bash', '*']) {
    assert.deepEqual(buildPiArgs({ args: ['-t', value] }, options), ['--mode', 'rpc', '--extension', 'bridge.mjs', '-t', value]);
  }
  assert.deepEqual(buildPiArgs({ args: ['--thinking=high', '--no-session', '--tools=read'] }),
    ['--mode', 'rpc', '--thinking', 'high', '--no-session', '--tools', 'read']);
});

test('Pi cannot consume a prompt through an unknown short flag or expose a directory as another flag', () => {
  for (const args of [['-unknown', 'prompt'], ['-z', 'install'], ['--agent-dir=-nt'], ['--use-theme', '-np']]) {
    assert.throws(() => checkPiArguments({ args }), { code: 'adapterArgumentConflict' });
  }
  assert.deepEqual(buildPiArgs({ args: ['--tools='] }, { commTools }), ['--mode', 'rpc', '--tools', commTools.join(',')]);
});

test('complete single-dash options take precedence over short clusters', () => {
  const seen = [];
  checkArguments(['-np', '-xt=one', '-xt', 'two'], {
    owned: ['-p'], short: { '-n': 'boolean' }, singleDashBooleans: ['-np'], singleDashValues: ['-xt'],
    onOption: (name, value) => seen.push([name, value]),
  });
  assert.deepEqual(seen, [['-np', undefined], ['-xt', 'one'], ['-xt', 'two']]);
});

const scripts = fileURLToPath(new URL('../commands/scripts/', import.meta.url));
const windows = process.platform === 'win32';
const timeout = windows ? 120000 : 20000;
const serverName = 'aw_parent_pi123456789';
const privateTools = [serverName + '__send_parent', serverName + '__receive_parent'];

// Only the external Pi process is replaced. Capture commands independently of
// the real v8 adapter, installed extension and worker-side file bridge.
const fakePi = String.raw`
import { appendFileSync, writeSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
const scenario = process.env.SCENARIO;
const args = process.argv.slice(2);
const capture = value => appendFileSync('trace', JSON.stringify(value) + '\n');
const emit = value => console.log(JSON.stringify(value));
setTimeout(() => process.exit(8), 90000).unref();
capture({ args, privateKeys: Object.keys(process.env).filter(k => k.startsWith('AW_SUBAGENT_PI_')) });
if (scenario === 'notFound' || scenario === 'broken') {
  writeSync(2, scenario === 'notFound' ? 'No session found matching requested id' : 'SYNTHETIC_SECRET');
  process.exit(1);
}
const entries = [];
const boundary = scenario === 'retry' || scenario === 'superseded';
let releaseEntries, queued;
if (scenario === 'repeatResume') entries.push({ id: 'old', type: 'message', parentId: null,
  message: { role: 'user', content: 'Task 任务', timestamp: 0 } });
function persist(message) {
  entries.push({ id: 'e' + (entries.length + 1), type: 'message', parentId: entries.at(-1)?.id ?? null, message });
  emit({ type: 'message_end', message });
}
function finish() {
  const hidden = 'HIDDEN_THINKING';
  const update = event => emit({ type: 'message_update', assistantMessageEvent: event });
  update({ type: 'thinking_delta', contentIndex: 0, delta: hidden });
  update({ type: 'thinking_end', contentIndex: 0, content: hidden });
  update({ type: 'text_delta', contentIndex: 1, delta: 'Draft' });
  update({ type: 'text_end', contentIndex: 1, content: 'Draft complete' });
  const stopReason = scenario === 'late' ? 'error' : ['error', 'length'].includes(scenario) ? scenario : 'stop';
  persist({ role: 'assistant', stopReason, errorMessage: 'SYNTHETIC_SECRET',
    content: [{ type: 'thinking', thinking: hidden, text: hidden },
      ...(scenario === 'empty' ? [] : [{ type: 'text', text: 'Final 结果' }])] });
  if (scenario === 'custom') persist({ role: 'custom', content: 'Extension notice' });
  emit({ type: 'agent_settled', aborted: scenario === 'aborted' });
  if (scenario === 'late') {
    persist({ role: 'user', content: 'late input', timestamp: 42 });
    persist({ role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'late answer' }] });
    emit({ type: 'agent_settled' });
  }
}
if (scenario === 'extensions') {
  for (const [i, arg] of args.entries()) {
    if (arg !== '-e' && arg !== '--extension') continue;
    const extension = await import(pathToFileURL(args[i + 1]));
    extension.default({ registerTool() {}, capture });
  }
}
if (scenario === 'bridge' && args.includes('--extension')) {
  const tools = [];
  const extension = await import(pathToFileURL(args[args.indexOf('--extension') + 1]));
  extension.default({ registerTool: tool => tools.push(tool) });
  capture({ names: tools.map(t => t.name), remaining: Object.keys(process.env).filter(k => k.startsWith('AW_SUBAGENT_PI_')) });
  const send = tools.find(t => t.name.endsWith('__send_parent'));
  const receive = tools.find(t => t.name.endsWith('__receive_parent'));
  if (send && receive) {
    const text = '子'.repeat(8192);
    const run = async (tool, params) => (await tool.execute('c', params, new AbortController().signal)).content[0].text;
    capture({ received: await run(receive, { timeoutMs: 2000 }), sent: await run(send, { text }),
      oversized: await run(send, { text: text + 'x' }), invalid: await run(receive, { timeoutMs: -1 }),
      unknown: await run(send, { text, extra: true }), timeout: await run(receive, { timeoutMs: 0 }) });
  }
}
for await (const line of createInterface({ input: process.stdin })) {
  const req = JSON.parse(line);
  capture(req);
  const reply = (data, success = true) => emit({ type: 'response', command: req.type, id: req.id, success, data,
    ...(!success && { error: 'SYNTHETIC_SECRET' }) });
  if (req.type === 'extension_ui_response') continue;
  if (req.type === 'get_state') reply({
    sessionId: scenario === 'mismatch' ? 'wrong' : 'session',
    isStreaming: scenario === 'busy',
    model: scenario === 'missing' ? undefined : scenario === 'qualified' ? { provider: 'openrouter', id: 'openrouter/free' }
      : { provider: 'p', id: 'm', reasoning: scenario !== 'plain' },
    thinkingLevel: scenario === 'clamp' ? 'low' : 'high',
  });
  else if (req.type === 'get_available_thinking_levels') reply({ levels: scenario === 'limited' ? ['low'] : ['low', 'high'] });
  else if (req.type === 'get_entries') {
    if (boundary && !req.since) {
      releaseEntries = () => reply({ entries, leafId: entries.at(-1).id });
      continue;
    }
    if (process.env.HISTORY) { reply(JSON.parse(process.env.HISTORY)); continue; }
    if (['queued', 'repeatResume'].includes(scenario) && req.since) { reply({}, false); continue; }
    const start = req.since ? entries.findIndex(entry => entry.id === req.since) + 1 : 0;
    reply({ entries: entries.slice(start), leafId: entries.at(-1)?.id ?? null });
  }
  else if (req.type === 'prompt') {
    if (req.streamingBehavior) {
      if (scenario === 'lost') process.exit(1);
      if (scenario === 'refuse' || scenario === 'intercept') { reply({ disposition: 'handled' }, scenario !== 'refuse'); continue; }
      reply({ disposition: ['queued', 'duplicates'].includes(scenario) ? 'queued' : 'started' });
    } else reply({ disposition: scenario === 'handled' ? 'handled' : 'started' }, scenario !== 'reject');
    if (['handled', 'reject'].includes(scenario)) continue;
    emit({ type: 'extension_ui_request', method: 'notify', id: 'notice' });
    const user = { role: 'user', content: req.message, timestamp: scenario === 'repeatResume' ? 0 : entries.length };
    if (boundary) {
      if (!req.streamingBehavior) {
        persist(user);
        persist({ role: 'assistant', stopReason: scenario === 'retry' ? 'error' : 'stop',
          content: [{ type: 'text', text: 'Stale first answer' }] });
        emit({ type: 'agent_settled' });
      } else {
        releaseEntries();
        if (scenario === 'retry') { persist(user); finish(); }
        else emit({ type: 'agent_settled', aborted: true });
      }
      continue;
    }
    if (scenario === 'duplicates') {
      if (!req.streamingBehavior) { persist(user); continue; }
      if (!queued) { queued = user; continue; }
      persist(queued);
    }
    persist(user);
    if (['select', 'confirm', 'input', 'editor', 'stop'].includes(scenario)) {
      if (scenario !== 'stop') emit({ type: 'extension_ui_request', method: scenario, id: 'ask' });
      setTimeout(() => process.exit(7), 2000).unref();
    } else if (scenario !== 'queued' || req.streamingBehavior) finish();
  } else reply({});
}
capture({ eof: true });
`;

async function installPi(root) {
  const body = '#!' + process.execPath + '\n' + fakePi;
  if (!windows) {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin, { recursive: true });
    // Node 22.0.0 keeps --experimental-detect-module off by default.
    await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}\n');
    return fs.writeFile(path.join(bin, 'pi'), body, { mode: 0o700 });
  }
  const dir = path.join(root, 'node_modules/pi');
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ name: 'pi', bin: { pi: 'pi.mjs' } }));
  await fs.writeFile(path.join(dir, 'pi.mjs'), body);
  await fs.writeFile(path.join(root, 'pi.cmd'), [
    '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '',
    'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
    '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\pi\\pi.mjs" %*', '',
  ].join('\r\n'));
}

function piEnvironment(root, scenario) {
  const bin = windows ? root : path.join(root, 'bin');
  return { ...(windows ? process.env : {}), PATH: [bin, path.dirname(process.execPath), ...(windows ? [] : ['/usr/bin', '/bin'])].join(path.delimiter),
    HOME: root, USERPROFILE: root, SCENARIO: scenario };
}

async function runPi(t, scenario, { args = [], communication = false, sessionId, binding, history, onFrame } = {}) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-pi-'));
  let bridge;
  t.after(async () => {
    await bridge?.close('completed');
    await fs.rm(root, { recursive: true, force: true });
  });
  await protectPrivatePath(root, 'directory');
  await installPi(root);
  if (scenario === 'extensions') {
    await fs.writeFile(path.join(root, 'observer.mjs'), `
      export default ({ capture }) => capture({ visible: Object.keys(process.env).filter(k => k.startsWith('AW_SUBAGENT_PI_')) });
    `);
  }
  const runtime = { directory: root };
  const messages = [];
  if (communication) {
    bridge = await createChildBridge({
      directory: path.join(root, 'bridge'), deadlineAt: null,
      executables: { command: process.execPath, messageScript: path.join(scripts, 'message.mjs'),
        mcpScript: path.join(scripts, 'message-mcp.mjs') },
      emitParentMessage: async (text) => { messages.push(text); },
    });
    if (scenario === 'bridge') void bridge.acceptInput({ id: 'a'.repeat(32), text: '父'.repeat(8192) });
    runtime.communication = { serverName, tools: ['send_parent', 'receive_parent'], mcpServer: bridge.mcpServer, script: bridge.script };
  }
  const env = { ...piEnvironment(root, scenario), HISTORY: JSON.stringify(history), AW_SUBAGENT_PROCESS_TOKEN: randomBytes(24).toString('hex') };
  const child = spawn(process.execPath, [path.join(scripts, 'adapters/pi-v8.mjs')], {
    env, cwd: root, detached: !windows && !binding, timeout: timeout - 1000, killSignal: 'SIGKILL',
  });
  const frames = [];
  const send = value => child.stdin.write(JSON.stringify({ protocolVersion: 8, ...value }) + '\n');
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic += chunk; });
  createInterface({ input: child.stdout }).on('line', line => {
    const frame = JSON.parse(line);
    frames.push(frame);
    if (!onFrame?.(frame, send) && frame.type === 'idle') send({ type: 'drain' });
  });
  if (binding) {
    send({ type: 'recover', workspace: root, executor: 'pi', args, binding });
    child.stdin.end();
  } else send({ type: 'start', workspace: root, args, communication, resume: true, sessionId, permissionMode: 'default',
    run: { id: 'pi123456789', name: 'pi', deadlineAt: null }, runtime, prompt: 'Task 任务',
    execution: { executor: 'pi', model: scenario === 'qualified' ? 'openrouter/free' : 'p/m', reasoningEffort: 'high' } });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, diagnostic);
  assert.doesNotMatch(JSON.stringify(frames) + diagnostic, /SYNTHETIC_SECRET|HIDDEN_THINKING/);
  const raw = await fs.readFile(path.join(root, 'trace'), 'utf8').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  const trace = raw.trim().split('\n').filter(Boolean).map(JSON.parse);
  return { frames, trace, messages, result: frames.at(-1), commands: trace.filter(x => x.type).map(x => x.type),
    ready: frames.find(x => x.type === 'ready') };
}

for (const [scenario, expected] of [
  ['missing', 'backendModelUnavailable'], ['mismatch', 'backendSessionMismatch'], ['busy', 'backendInputUnavailable'],
  ['plain', 'reasoningEffortUnsupported'], ['limited', 'reasoningEffortUnsupported'], ['clamp', 'reasoningEffortUnsupported'],
  ['reject', 'backendInputRejected'], ['handled', 'backendInputRejected'],
]) nativeTest('Pi guards submission for ' + scenario, { timeout }, async t => {
  const { result, commands, frames } = await runPi(t, scenario, { sessionId: 'session' });
  assert.equal(result.code, expected);
  assert.equal(result.state, 'failed');
  assert.equal(result.generationStarted, false);
  assert.deepEqual(commands, ['get_state', ...(['missing', 'mismatch', 'busy'].includes(scenario) ? [] : ['get_available_thinking_levels']),
    ...(['reject', 'handled'].includes(scenario) ? ['get_entries', 'prompt'] : [])]);
  if (!commands.includes('prompt')) assert.equal(frames.some(frame => frame.type === 'binding'), false);
});

nativeTest('Pi keeps an already qualified model ID', { timeout }, async t => {
  const { result } = await runPi(t, 'qualified');
  assert.equal(result.state, 'completed');
  assert.equal(result.model, 'openrouter/free');
});

nativeTest('Pi preserves the final assistant answer across a custom message', { timeout }, async t => {
  const { result, frames } = await runPi(t, 'custom');
  assert.equal(result.state, 'completed');
  assert.deepEqual(frames.filter(f => f.type === 'answer').map(f => f.text), ['Final 结果']);
});

nativeTest('Pi ignores queued messages after a failed settlement', { timeout }, async t => {
  const { result, frames } = await runPi(t, 'late');
  assert.equal(result.code, 'backendFailed');
  assert.deepEqual(frames.slice(frames.findIndex(f => f.type === 'closing')).map(f => f.type), ['closing', 'result']);
  assert.equal(frames.some(f => f.type === 'answer'), false);
});

nativeTest('Pi consumes private settings before either user extension factory runs', { timeout }, async t => {
  const { result, trace } = await runPi(t, 'extensions', {
    communication: true, args: ['-e', 'observer.mjs', '--extension', 'observer.mjs'],
  });
  assert.equal(result.state, 'completed');
  assert.equal(trace[0].privateKeys.length, 3);
  assert.deepEqual(trace.filter(x => x.visible).map(x => x.visible), [[], []]);
});

nativeTest('Pi binds equal same-millisecond queued inputs once each in order', { timeout }, async t => {
  const { result, frames } = await runPi(t, 'duplicates', { communication: true, onFrame(frame, send) {
    if (frame.type === 'binding' && frame.turnId === 'e1') {
      for (const id of ['a', 'b']) send({ type: 'message', id: id.repeat(32), text: 'More' });
    }
  } });
  assert.deepEqual(frames.filter(f => f.type === 'delivery').map(f => f.status), ['submitted', 'submitted']);
  assert.deepEqual(frames.filter(f => f.type === 'binding' && f.turnId).map(f => f.turnId), ['e1', 'e2', 'e3']);
  assert.equal(result.state, 'completed');
  assert.equal(frames.find(f => f.type === 'answer').turnId, 'e3');
});

nativeTest('Pi never rebinds an identical historical user message on resume', { timeout }, async t => {
  const { result, frames } = await runPi(t, 'repeatResume', { sessionId: 'session' });
  assert.equal(result.state, 'completed');
  assert.deepEqual(frames.filter(f => f.type === 'binding' && f.turnId).map(f => f.turnId), ['e2']);
});

// Exercise the worker's publication of binding.json, answer.md and the output mirror.
for (const scenario of ['clamp', 'retry', 'superseded']) nativeTest('Pi worker handles ' + scenario, { timeout }, async t => {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-pi-worker-'));
  const installedIdentity = { sourceId: 'fixture', sourceIdentity: 'fixture-source', pluginId: 'fixture/agent-subagent',
    pluginName: 'agent-subagent', platform: 'generic' };
  const context = await storeContext({ homeRoot: root, sourceIdentity: installedIdentity });
  const runtimeSnapshot = { installedIdentity, resourceRoot: path.dirname(scripts),
    values: { subagentCommands: [{ key: 'pi', adapter: 'pi' }] } };
  const options = { environment: piEnvironment(root, scenario), callerCwd: root, runtimeSnapshot };
  const outputFile = path.join(root, 'mirror.md');
  const request = { operation: 'run', json: true, executor: 'pi', model: 'p/m', reasoningEffort: 'high',
    name: 'pi-test', prompt: 'First turn', outputFile, waitMs: 0, deadlineMs: timeout - 3000 };
  let handle;
  t.after(async () => {
    if (handle) await stopRun(context, { operation: 'stop', runs: [handle] });
    await fs.rm(root, { recursive: true, force: true });
  });
  await protectPrivatePath(root, 'directory');
  await installPi(root);
  const prepared = await prepareRun(selectExecution(runtimeSnapshot, request), request, options);
  const started = await runTask(context, request, prepared, options);
  assert.equal(started.exitCode, 0, started.text);
  handle = JSON.parse(started.text).run;
  const run = await openRun(context, handle);
  const runs = [handle];
  if (scenario !== 'clamp') {
    // The backend holds the first get_entries response until the second prompt starts.
    const until = Date.now() + timeout / 2;
    while (true) {
      const trace = await fs.readFile(path.join(root, 'trace'), 'utf8').catch(error => {
        if (error.code !== 'ENOENT') throw error;
        return '';
      });
      if (trace.includes('"get_entries"') && (await readSnapshot(run)).ready) break;
      assert.ok(Date.now() < until, 'Pi did not reach the first binding');
      await delay(20);
    }
    await sendInput(context, { operation: 'send', runs, text: 'Second turn' });
  }
  const waited = await waitRuns(context, { operation: 'wait', json: true, runs, timeoutMs: timeout / 2 });
  const { status, runs: [result] } = JSON.parse(waited.text);
  assert.equal(status, 'settled', waited.text);
  assert.equal(result.local_stopped, true, waited.text);
  const binding = path.join(run.directory, 'binding.json');
  const answer = path.join(run.directory, 'answer.md');
  if (scenario === 'clamp') {
    assert.equal(result.code, 'reasoningEffortUnsupported');
    assert.equal(result.generation_started, false);
    await assert.rejects(fs.stat(binding), { code: 'ENOENT' });
    assert.equal((await stopRun(context, { operation: 'stop', runs })).exitCode, 0);
    handle = undefined;
    await assert.rejects(readRun(context, { runs, recover: true }, options), { code: 'recoveryNotFound' });
    await assert.rejects(runTask(context, { resume: run.handle, prompt: 'Retry' }, undefined, options), { code: 'resumeSessionUnavailable' });
  } else if (scenario === 'retry') {
    assert.equal(result.state, 'completed', waited.text);
    assert.equal(JSON.parse(await fs.readFile(binding, 'utf8')).turnId, 'e3');
    for (const file of [answer, outputFile]) assert.equal(await fs.readFile(file, 'utf8'), 'Final 结果');
  } else {
    assert.equal(result.state, 'failed', waited.text);
    assert.equal(result.code, 'backendFailed');
    assert.notEqual(result.answer, 'complete');
    for (const file of [answer, outputFile]) await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  }
});

nativeTest('Pi resumes, binds a persisted user entry, streams public text and waits for a clean exit', { timeout }, async t => {
  const { result, trace, frames, ready } = await runPi(t, 'success', { sessionId: 'session' });
  assert.equal(result.state, 'completed');
  assert.equal(result.backendExitCode, 0);
  assert.equal(result.model, 'p/m');
  assert.equal(result.generationStarted, true);
  assert.deepEqual(trace[0], { args: ['--mode', 'rpc', '--session', 'session', '--model', 'p/m', '--thinking', 'high'], privateKeys: [] });
  assert.equal(trace.find(x => x.type === 'prompt').message, 'Task 任务');
  assert.equal(trace.some(x => x.type === 'extension_ui_response'), false);
  assert.equal(trace.at(-1).eof, true);
  assert.deepEqual(ready.initialization.capabilities, { communication: { status: 'disabled' },
    resume: { status: 'enabled' }, recovery: { status: 'enabled' } });
  assert.deepEqual(frames.filter(x => x.type === 'binding').map(x => x.sessionId ?? x.turnId), ['session', 'e1']);
  assert.ok(frames.some(x => x.type === 'draft' && x.text === 'Draft complete'));
  assert.deepEqual(frames.filter(x => x.type === 'answer').map(x => [x.turnId, x.text]), [['e1', 'Final 结果']]);
  assert.equal(frames.at(-2).reason, 'completed');
});

for (const scenario of ['error', 'length', 'aborted', 'empty']) nativeTest('Pi rejects invalid settlement ' + scenario, { timeout }, async t => {
  const { result, frames, ready, commands } = await runPi(t, scenario, { args: ['--no-session'] });
  assert.equal(result.state, 'failed');
  assert.equal(result.generationStarted, true);
  assert.equal(ready.initialization.capabilities.resume.status, 'unsupported');
  assert.equal(ready.initialization.capabilities.recovery.status, 'unsupported');
  assert.equal(commands.includes('get_entries'), false);
  assert.equal(frames.some(x => x.type === 'binding' || x.type === 'answer'), false);
});

nativeTest('Pi extension uses the private bridge in both directions without truncating 24 KiB', { timeout }, async t => {
  const { result, ready, trace, messages, frames } = await runPi(t, 'bridge', {
    communication: true, args: ['--no-extensions', '--no-mcp', '--tools', 'read'],
  });
  assert.equal(result.state, 'completed');
  assert.deepEqual(ready.initialization.capabilities.communication, { status: 'enabled', transport: 'tool', passiveDelivery: 'in-turn' });
  assert.ok(frames.some(x => x.type === 'idle'));
  const { args, privateKeys } = trace[0];
  assert.deepEqual(privateKeys.sort(), ['AW_SUBAGENT_PI_BRIDGE', 'AW_SUBAGENT_PI_RECEIVE_TOOL', 'AW_SUBAGENT_PI_SEND_TOOL']);
  assert.equal(args[args.indexOf('--tools') + 1], ['read', ...privateTools].join(','));
  assert.deepEqual(trace[1].remaining, []);
  assert.deepEqual(trace[1].names.sort(), [...privateTools].sort());
  for (const tool of privateTools) assert.ok(trace.find(x => x.type === 'prompt').message.includes(tool));
  assert.deepEqual(messages, ['子'.repeat(8192)]);
  assert.ok(trace[2].received.includes('父'.repeat(8192)));
  assert.match(trace[2].sent, /send_parent: submitted/);
  assert.match(trace[2].oversized, /messageTooLarge/);
  assert.match(trace[2].invalid, /invalidArguments/);
  assert.match(trace[2].unknown, /invalidArguments/);
  assert.match(trace[2].timeout, /receive_parent: timeout/);
});

for (const args of [['--no-tools'], ['--exclude-tools', '*__receive_parent']]) {
  nativeTest('Pi preserves ' + args[0] + ' and keeps running without communication', { timeout }, async t => {
    const { result, trace, ready } = await runPi(t, 'restricted', { communication: true, args });
    assert.equal(result.state, 'completed');
    assert.equal(ready.initialization.capabilities.communication.status, 'unsupported');
    assert.equal(ready.diagnostics[0].code, 'communicationToolDenied');
    assert.deepEqual(trace[0], { args: ['--mode', 'rpc', ...args, '--model', 'p/m', '--thinking', 'high'], privateKeys: [] });
    assert.equal(trace.find(x => x.type === 'prompt').message, 'Task 任务');
  });
}

for (const [scenario, status, code] of [
  ['queued', 'submitted'], ['started', 'submitted'], ['refuse', 'notSubmitted', 'backendInputRejected'],
  ['intercept', 'notSubmitted', 'backendInputRejected'], ['lost', 'unknown', 'backendResponseUnknown'],
]) nativeTest('Pi atomic steering at ' + scenario, { timeout }, async t => {
  let sent = false;
  const { result, frames, trace } = await runPi(t, scenario, { communication: true, onFrame(frame, send) {
    if (!sent && (scenario === 'queued' ? frame.turnId === 'e1' : frame.type === 'idle')) {
      sent = true;
      send({ type: 'message', id: 'b'.repeat(32), text: 'More' });
      return true;
    }
  } });
  assert.deepEqual(frames.filter(x => x.type === 'delivery').map(x => [x.status, x.code]), [[status, code]]);
  assert.equal(result.state, scenario === 'lost' ? 'unknown' : 'completed');
  const prompts = trace.filter(x => ['prompt', 'steer'].includes(x.type));
  assert.equal(prompts.length, 2);
  assert.equal(prompts[1].type, 'prompt');
  assert.equal(prompts[1].streamingBehavior, 'steer');
  assert.match(prompts[1].message, /collaboration input.*\nMore$/);
  if (status === 'submitted') {
    const next = scenario === 'queued' ? 'e2' : 'e3';
    assert.deepEqual(frames.filter(x => x.type === 'binding' && x.turnId).map(x => x.turnId), ['e1', next]);
    assert.equal(frames.filter(x => x.type === 'answer').at(-1).turnId, next);
    assert.deepEqual(trace.filter(x => x.type === 'get_entries').map(x => x.since),
      scenario === 'queued' ? [undefined, 'e1', undefined] : [undefined, 'e1']);
  }
});

for (const scenario of ['select', 'confirm', 'input', 'editor', 'stop']) {
  nativeTest('Pi cancels and shuts down on ' + scenario, { timeout }, async t => {
    const { result, trace, frames } = await runPi(t, scenario, { onFrame(frame, send) {
      if (scenario === 'stop' && frame.turnId === 'e1') send({ type: 'stop', reason: 'requested' });
    } });
    const responses = trace.filter(x => x.type === 'extension_ui_response');
    assert.deepEqual(responses, scenario === 'stop' ? [] : [{ type: 'extension_ui_response', id: 'ask', cancelled: true }]);
    assert.deepEqual(trace.slice(-3).map(x => x.type ?? x.eof), ['clear_queue', 'abort', true]);
    assert.equal(result.code, scenario === 'stop' ? 'remoteStopUnconfirmed' : 'backendInteractionRequired');
    assert.equal(result.state, 'unknown');
    assert.equal(result.remoteStopConfirmed, false);
    assert.equal(frames.some(x => x.type === 'answer'), false);
  });
}

const user = { id: 'u', parentId: null, type: 'message', message: { role: 'user', content: 'task' } };
const final = { id: 'a', parentId: 'u', type: 'message', message: { role: 'assistant', stopReason: 'stop',
  content: [{ type: 'thinking', text: 'HIDDEN_THINKING' }, { type: 'text', text: 'Right answer' }] } };
const other = { ...user, id: 'other' };
const saved = { sessionId: 'session', turnId: 'u' };
const ambiguous = { status: 'ambiguous', code: 'recoveryAmbiguous' };
const missing = { status: 'not_found', code: 'recoveryNotFound' };
const incomplete = turnStatus => ({ status: 'incomplete', code: 'recoveryIncomplete', turnStatus });

for (const [scenario, expected, entries = [user, final], binding = saved, leafId = entries.at(-1)?.id ?? null] of [
  ['exact', { status: 'recovered', turnStatus: 'completed', text: 'Right answer' },
    [user, final, other, { ...final, id: 'b', parentId: 'other', message: { ...final.message, content: [{ type: 'text', text: 'Wrong branch' }] } }], saved, 'a'],
  ['trailingMetadata', { status: 'recovered', turnStatus: 'completed', text: 'Right answer' },
    [user, final, { id: 'c', parentId: 'a', type: 'custom_message' },
      { id: 's', parentId: 'c', type: 'message', message: { role: 'system' } },
      { id: 'b', parentId: 's', type: 'message', message: { role: 'bashExecution' } }]],
  ['trailingTool', incomplete('in_progress'), [user, final,
    { id: 't', parentId: 'a', type: 'message', message: { role: 'toolResult' } }]],
  ['disabled', { status: 'unsupported', code: 'recoveryUnsupported' }],
  ['noTurn', ambiguous, [], { sessionId: 'session' }],
  ['notFound', missing], ['broken', { status: 'failed', code: 'recoveryFailed' }],
  ['mismatch', ambiguous], ['absent', missing, [other]],
  ['duplicate', ambiguous, [user, user, final]], ['branch', ambiguous, [user, final, other]],
  ['later', ambiguous, [user, final, { ...other, parentId: 'a' }]],
  ['wrongRole', ambiguous, [user, final], { ...saved, turnId: 'a' }],
  ['cycle', ambiguous, [{ ...user, parentId: 'a' }, final]],
  ['gap', ambiguous, [user, { ...final, parentId: 'missing' }]],
  ['unfinished', incomplete('in_progress'), [user]],
  ['noText', missing, [user, { ...final, message: { ...final.message, content: [] } }]],
  ...[['error', 'failed'], ['length', 'failed'], ['aborted', 'interrupted'], ['pending', 'in_progress'], ['other', 'unknown']]
    .map(([stopReason, status]) => [stopReason, incomplete(status), [user, { ...final, message: { ...final.message, stopReason } }]]),
]) nativeTest('Pi offline recovery classifies ' + scenario, { timeout }, async t => {
  const args = scenario === 'disabled' ? ['--no-session'] : ['--agent-dir=agent', '--extension', 'unsafe', '--session-dir', 'history', '--api-key', 'ignored'];
  const { result, frames, commands, trace } = await runPi(t, scenario, { binding, args, history: { entries, leafId } });
  assert.deepEqual(frames, [{ type: 'recovery', protocolVersion: 8, ...expected }]);
  if (['disabled', 'noTurn'].includes(scenario)) return assert.deepEqual(trace, []);
  assert.deepEqual(trace[0], { args: ['--mode', 'rpc', '--offline', '--no-extensions', '--no-skills', '--no-prompt-templates',
    '--no-themes', '--no-context-files', '--no-mcp', '--agent-dir', 'agent', '--session-dir', 'history', '--session', 'session'], privateKeys: [] });
  if (scenario === 'notFound' || scenario === 'broken') return;
  assert.deepEqual(commands, scenario === 'mismatch' ? ['get_state'] : ['get_state', 'get_entries']);
  assert.equal(result.status === 'recovered', ['exact', 'trailingMetadata'].includes(scenario));
});
