import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { createChildBridge, createChildChannel, invokeChildTool } from '../commands/scripts/runtime/adapter-channel.mjs';
import { executeAntigravity } from '../commands/scripts/adapters/antigravity-v8.mjs';
import { deferred } from '../commands/scripts/adapters/common.mjs';
import { antigravityArguments, checkAntigravityArguments } from '../commands/scripts/adapters/antigravity-arguments.mjs';
import { antigravityPermissionRules } from '../commands/scripts/adapters/antigravity-permissions.mjs';
import { communicationEnvironment } from '../commands/scripts/runtime/managed-host.mjs';
import { protectPrivatePath } from '../commands/scripts/runtime/platform.mjs';
import { diagnostic, finalChunks } from '../commands/scripts/runtime/output.mjs';
import { guideRuntimeScripts } from './fixtures/guide-runtime-resources.mjs';

const scripts = guideRuntimeScripts(import.meta.url);
const windows = process.platform === 'win32';
const testOptions = { skip: windows, timeout: 15000 };
const answer = 'Final Antigravity response.\n完整结果。';
const bridgeMessage = "消息 'quoted' \"double\" $HOME $(printf WRONG)\nsecond line";

// Test Value Gate: the production argument helper protects AW session, input,
// output and deadline controls before a task can reach the external backend.
test('Antigravity options preserve ordinary settings and reject control overrides', () => {
  const request = { args: ['--agent', 'reviewer', '--mode=plan', '--sandbox=false', '--add-dir', '/one', '--add-dir=/two'], execution: { model: 'chosen-model', reasoningEffort: 'xhigh' } };
  assert.deepEqual(antigravityArguments(request), [
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--print-timeout', '0', ...request.args,
    '--model', 'chosen-model', '--effort', 'xhigh',
  ]);
  assert.doesNotThrow(() => checkAntigravityArguments({ args: ['--model=raw-model', '--effort', 'max', '--dangerously-skip-permissions=false'], execution: {} }));
  for (const args of [
    ['--input-format=text'], ['--output-format', 'json'], ['--print-timeout=0'], ['--print', 'task'], ['-phello'],
    ['--continue'], ['--conversation=id'], ['--project', 'other'], ['--new-project'], ['--remote-control'],
    ['--settings', '{}'], ['--settings={}'], ['--cwd=/other'], ['--gemini_dir=/other'], ['--help'], ['--version'], ['mcp', 'list'], ['--', 'prompt'],
    ['--sandbox', 'false'], ['--agent'], ['--model', '--continue'], ['--mode=invalid'], ['--effort=ultra'],
    ['--unknown=value'], ['--model=one', '--model=two'],
  ]) assert.throws(() => checkAntigravityArguments({ args, execution: {} }), { code: /^(adapterArgumentConflict|parameterUnavailable)$/ });
  for (const args of [['--model=duplicate'], ['--effort', 'high']]) assert.throws(() => checkAntigravityArguments({ ...request, args }), { code: 'adapterArgumentConflict' });
  assert.throws(() => checkAntigravityArguments({ args: [], execution: { reasoningEffort: 'ultra' } }), { code: 'parameterUnavailable' });
});

// Test Value Gate: a copied installed adapter talks to a real, isolated backend
// process. Only the external agy boundary is replaced; JSONL, input, exit and
// owned-process cleanup use the production implementation.
async function fixture(t, scenario = 'success', error) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-antigravity-'));
  const installed = path.join(root, 'installed');
  await fs.cp(scripts, installed, { recursive: true });
  await fs.cp(path.join(scripts, '../assets'), path.join(root, 'assets'), { recursive: true });
  const workspace = path.join(root, 'workspace');
  const home = path.join(root, 'home');
  const directory = path.join(root, 'runtime');
  const bin = path.join(root, 'bin');
  for (const target of [workspace, home, directory, bin]) await fs.mkdir(target, { mode: 0o700 });
  await protectPrivatePath(directory, 'directory');
  const capture = path.join(root, 'capture.jsonl');
  await fs.writeFile(path.join(bin, 'agy'), `#!${process.execPath}
import fs from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
const scenario = process.env.FIXTURE_SCENARIO;
if(process.argv.length===3 && process.argv[2]==='--version'){
 if(scenario==='version failure')process.exit(2);
 process.stdout.write((scenario.startsWith('version ')?scenario.slice(8):'1.4.12')+'\\n');process.exit(0);
}
const capture = value => fs.appendFile(process.env.FIXTURE_CAPTURE, JSON.stringify(value)+'\\n');
const emit = value => process.stdout.write(JSON.stringify(value)+'\\n');
const args=process.argv.slice(2);
const sessionSettings=args.includes('--settings')?JSON.parse(await fs.readFile(args[args.indexOf('--settings')+1],'utf8')):null;
await capture({pid:process.pid,args,cwd:process.cwd(),home:process.env.HOME,sessionSettings});
setTimeout(()=>process.exit(9),12000).unref();
const init = () => scenario === 'initialization failure'
 ? emit({event:'result',result:{status:'ERROR',response:'',num_turns:0,conversation_id:'',error:${JSON.stringify(error)}}})
 : emit({event:'init',conversation_id:'conversation-fixture',init:{tools:scenario==='missing command tool'?[]:['run_command'],...(scenario==='strict permissions'?{permission_mode:'strict'}:{})}});
if (scenario === 'init early') init(); else setTimeout(init, 25);
const input = createInterface({input:process.stdin});
input.on('line',async line=>{
 const value=JSON.parse(line);
 await capture({input:value});

 if (scenario === 'disconnect') return process.exit(0);
 const step={conversation_id:'conversation-fixture',step_index:0,state:'DONE',step_type:'user_input'};
 if (scenario !== 'missing acceptance') {emit({event:'step_update',step_update:step});emit({event:'step_update',step_update:step});}
 if (scenario === 'auto late') {process.stderr.write('warning: --mode auto is not available ');setImmediate(()=>process.stderr.write('for this account; continuing in the default mode.\\n'));return;}
 if (scenario === 'hold') {
   const child=spawn(process.execPath,['-e','setTimeout(()=>process.exit(9),11000);setInterval(()=>{},1000)'],{stdio:'ignore'});
   await capture({descendant:child.pid});
   emit({event:'step_update',step_update:{...step,step_index:1,state:'ACTIVE',step_type:'agent_response',text_delta:'partial'}});
   return;
 }
 if (scenario === 'communication') {
  const command=value.message.content.split('\\n').find(line=>line.endsWith("'MESSAGE_TEXT'"));
  if (!command) return process.exit(8);
  if (!command.startsWith(process.execPath+' ')) return process.exit(8);
  const invocation=command.replace("'MESSAGE_TEXT'",${JSON.stringify(`'${bridgeMessage.replaceAll("'", "'\\''")}'`)});
  const messenger=spawn('/bin/sh',['-c',invocation],{stdio:['ignore','pipe','pipe']});
  let receipt='',error='';
  messenger.stdout.on('data',chunk=>receipt+=chunk); messenger.stderr.on('data',chunk=>error+=chunk);
  const code=await new Promise(resolve=>messenger.once('close',resolve));
  await capture({messageCommandExit:code,receipt,error});
  if (code!==0) return process.exit(8);
 }
 if(scenario==='streaming'){
  emit({event:'step_update',step_update:{...step,step_index:1,step_type:'thinking',text_delta:'hidden thinking'}});
  emit({event:'step_update',step_update:{...step,step_index:2,step_type:'tool',text_delta:'hidden tool output'}});
  emit({event:'step_update',step_update:{...step,step_index:3,step_type:'agent_response',state:'ACTIVE',text_delta:'partial '}});
  emit({event:'step_update',step_update:{...step,step_index:3,step_type:'agent_response',text_delta:'delta'}});
 }else emit({event:'step_update',step_update:{...step,step_index:1,step_type:'agent_response',text_delta:'partial delta'}});
 if (scenario.startsWith('tool ') || scenario === 'unknown tool state') {
  emit({event:'step_update',step_update:{...step,step_index:2,step_type:'tool',state:'ACTIVE'}});
  emit({event:'step_update',step_update:{...step,step_index:2,step_type:'tool',state:scenario==='unknown tool state'?'FAILED':'ERROR'}});
 }
 if (scenario === 'no terminal') return process.exit(0);
 const result={event:'result',result:{conversation_id:scenario==='session mismatch'?'other-conversation':'conversation-fixture',status:scenario==='failure'||scenario==='tool error failure'?'ERROR':'SUCCESS',response:['tool denied empty','tool denied invalid','tool error empty'].includes(scenario)?'':scenario==='auto discussion'?'Auto is not supported; continuing in the default mode.':${JSON.stringify(answer)},num_turns:scenario==='resumed'?7:scenario==='negative turns'?-1:scenario==='unsafe turns'?Number.MAX_SAFE_INTEGER+1:1}};
 if (scenario==='missing turns') delete result.result.num_turns;
 result.result.error=${JSON.stringify(error)};
 if (scenario==='tool denied empty') result.result.denied_actions=[{action:'command',display_name:'RunCommand'}];
 if (scenario==='tool denied invalid') result.result.denied_actions={action:'command'};
 emit(result);
 if (scenario==='duplicate result') emit(result);
});
input.on('close',()=>setImmediate(()=>process.exit(scenario==='nonzero'?7:0)));
`, { mode: 0o700 });
  const runId = randomBytes(8).toString('base64url');
  const frames = [], waiters = new Set();
  const notifyWaiters = () => { for (const check of waiters) check(); };
  const bridge = await createChildBridge({
    directory: path.join(root, 'bridge'),
    deadlineAt: null,
    executables: {
      command: process.execPath,
      messageScript: path.join(installed, 'message.mjs'),
      mcpScript: path.join(installed, 'message-mcp.mjs'),
    },
    emitParentMessage: async (text) => {
      frames.push({ protocolVersion: 8, type: 'message', text });
      notifyWaiters();
    },
  });
  const communicationDescriptor = {
    serverName: `aw_parent_${runId}`,
    tools: ['send_parent', 'receive_parent'],
    mcpServer: bridge.mcpServer,
    script: bridge.script,
  };
  const request = {
    protocolVersion: 8, type: 'start', permissionMode: 'default', run: { id: runId, name: 'agy-fixture', deadlineAt: null },
    execution: { executor: 'fixture', model: 'chosen-model', reasoningEffort: 'high' }, workspace,
    prompt: ' 原始任务\nKeep "quotes", `$()` and Unicode。\n', args: ['--mode', 'plan', '--sandbox'], communication: false, resume: true,
    runtime: { directory },
  };
  const environment = {
    PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter), HOME: home, TMPDIR: root,
    LANG: 'C.UTF-8', AW_SUBAGENT_PROCESS_TOKEN: randomBytes(24).toString('hex'), FIXTURE_CAPTURE: capture, FIXTURE_SCENARIO: scenario,
    FIXTURE_API_KEY: 'fixture-private-api-key',
  };
  const selector = 'one/agent-subagent/antigravity';
  const cliEntry = path.join(root, 'aw.mjs');
  await fs.writeFile(cliEntry, `import {spawn} from 'node:child_process';
const args=process.argv.slice(2);
if(JSON.stringify(args.slice(0,5))!==JSON.stringify(['command','run',${JSON.stringify(selector)},'--','message']))process.exit(2);
const child=spawn(process.execPath,[${JSON.stringify(path.join(installed,'message.mjs'))},...args.slice(5)],{stdio:'inherit'});
child.on('error',()=>process.exit(1));child.on('exit',code=>process.exit(code??1));`);
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: root };
  Object.assign(environment, communicationEnvironment(host, { selector }));
  const commandBinding = JSON.parse(environment.AW_SUBAGENT_COMMUNICATION_COMMAND);
  const child = spawn(process.execPath, [path.join(installed, 'adapters/antigravity-v8.mjs')], { cwd: workspace, env: environment, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
  let diagnostic = '', closed = false;
  child.stdin.on('error', () => {});
  child.stderr.setEncoding('utf8'); child.stderr.on('data', (chunk) => { diagnostic += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', (line) => {
    const frame = JSON.parse(line);
    frames.push(frame);
    if (frame.type === 'idle') child.stdin.write(`${JSON.stringify({ protocolVersion: 8, type: 'drain' })}\n`);
    if (frame.type === 'closing' || frame.type === 'result') void bridge.close(frame.reason === 'completed' ? 'completed' : 'cancelled').catch(() => {});
    notifyWaiters();
  });
  const exit = new Promise((resolve) => child.once('close', (code) => {
    closed = true;
    void bridge.close('cancelled').catch(() => {});
    notifyWaiters();
    resolve({ code, diagnostic });
  }));
  t.after(async () => {
    if (!closed) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} }
    await exit;
    try { await bridge.close('cancelled'); } catch {}
    await fs.rm(root, { recursive: true, force: true });
  });
  const send = (value) => {
    if (value.type === 'start') {
      const wire = structuredClone(value);
      if (wire.communication) wire.runtime = { ...wire.runtime, communication: communicationDescriptor };
      else if (wire.runtime) delete wire.runtime.communication;
      child.stdin.write(`${JSON.stringify({ protocolVersion: 8, ...wire })}\n`);
      return;
    }
    child.stdin.write(`${JSON.stringify({ protocolVersion: 8, ...value })}\n`);
  };
  const waitFor = (type) => new Promise((resolve, reject) => {
    let timer;
    const finish = (error, frame) => { clearTimeout(timer); waiters.delete(check); if (error) reject(error); else resolve(frame); };
    const check = () => {
      const frame = frames.find((value) => value.type === type);
      if (frame) finish(null, frame);
      else if (closed) finish(new Error(`Missing ${type}: ${JSON.stringify(frames)} ${diagnostic}`));
    };
    waiters.add(check); timer = setTimeout(() => finish(new Error(`Missing ${type}: ${JSON.stringify(frames)} ${diagnostic}`)), 10000); check();
  });
  const captured = async () => {
    try { const contents = await fs.readFile(capture, 'utf8'); return contents.split('\n').slice(0, -1).map(JSON.parse); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  const waitForCaptured = async (predicate) => {
    const deadline = Date.now() + 6000;
    while (Date.now() < deadline) {
      const match = (await captured()).find(predicate);
      if (match) return match;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('The backend did not reach the expected state.');
  };
  return { request, directory, workspace, home, commandBinding, frames, send, waitFor, captured, waitForCaptured, exit, end: () => child.stdin.end() };
}

for (const scenario of ['init early', 'success']) test(`Antigravity: communication=false completes with ${scenario === 'init early' ? 'early' : 'late'} init and preserves the task`, testOptions, async (t) => {
  const f = await fixture(t, scenario); f.send(f.request);
  assert.deepEqual((await f.waitFor('ready')).initialization.capabilities.communication, { status: 'disabled' });
  const result = await f.waitFor('result');
  assert.equal(result.state, 'completed', JSON.stringify(result)); assert.equal(result.text, answer);
  assert.equal(result.backendExitCode, 0); assert.equal(result.generationStarted, true);
  assert.equal((await f.exit).code, 0);
  const values = await f.captured();
  assert.equal(values[0].cwd, f.workspace); assert.equal(values[0].home, f.home);
  assert.deepEqual(values[0].args, antigravityArguments(f.request));
  assert.deepEqual(values.filter((value) => value.input).map((value) => value.input), [{ event: 'user', message: { content: f.request.prompt } }]);
  await assert.rejects(fs.access(path.join(f.directory, 'communication')), { code: 'ENOENT' });
  assert.equal(f.frames.filter((frame) => frame.type === 'result').length, 1);
  assert.ok(f.frames.findIndex((frame) => frame.type === 'closing') < f.frames.findIndex((frame) => frame.type === 'result'));
});

// Test Value Gate: session totals must not discard a valid resumed response.
test('Antigravity resumed session accepts a cumulative turn count and keeps execution options', testOptions, async (t) => {
  const f = await fixture(t, 'resumed');
  f.request.sessionId = 'conversation-fixture';
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, 'completed', JSON.stringify(result));
  assert.equal(result.text, answer);
  assert.equal(result.sessionId, f.request.sessionId);
  assert.equal((await f.exit).code, 0);
  assert.deepEqual((await f.captured())[0].args, antigravityArguments(f.request));
});

// Test Value Gate: the public adapter entry must prepare its installed template,
// allow only the exact communication command, and carry actual command bytes through the bridge.
for (const permissionMode of ['default', 'full-access']) for (const resumed of [false, true]) test('Antigravity: '+permissionMode+(resumed?' resumed':' initial')+' communication publishes enabled ready and sends through the actual command bridge', testOptions, async (t) => {
  const f = await fixture(t, 'communication');
  f.request.communication = true; f.request.permissionMode = permissionMode; f.request.args = [];
  if (resumed) f.request.sessionId = 'conversation-fixture';
  f.send(f.request);
  assert.deepEqual((await f.waitFor('ready')).initialization.capabilities.communication, { status: 'enabled', transport: 'command', passiveDelivery: 'turn-boundary' });
  assert.equal((await f.waitFor('message')).text, bridgeMessage);
  assert.equal((await f.waitFor('result')).state, 'completed');
  assert.equal((await f.exit).code, 0);
  const values = await f.captured();
  assert.equal(values.filter((value) => value.input).length, 1);
  const invocation = values.find((value) => Object.hasOwn(value, 'messageCommandExit'));
  assert.equal(invocation.messageCommandExit, 0, invocation.error);
  assert.equal(invocation.receipt, 'send_parent: submitted\n');
  await assert.rejects(fs.access(path.join(f.home, '.gemini')), { code: 'ENOENT' });
  if (permissionMode === 'full-access') {
    assert.equal(values[0].args.includes('--settings'), false);
    assert.equal(values[0].sessionSettings, null);
  } else {
    assert.deepEqual(values[0].sessionSettings, { permissions: { allow: antigravityPermissionRules(f.commandBinding.command, f.commandBinding.args) } });
    const settingsFile = values[0].args[values[0].args.indexOf('--settings') + 1];
    assert.equal(path.dirname(settingsFile), f.directory);
    assert.equal((await fs.stat(settingsFile)).mode & 0o777, 0o600);
    assert.equal(values[0].args.filter((value) => value === '--settings').length, 1);
    assert.ok(f.frames.find((frame) => frame.type === 'ready').diagnostics.some((item) => item.code === 'communicationPermissionSession'));
  }
});

test('Antigravity: conflicting permission options fail before backend, bridge, or settings creation', testOptions, async (t) => {
  const f = await fixture(t); f.request.communication = true; f.request.permissionMode = 'auto'; f.request.args = ['--dangerously-skip-permissions']; f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, 'failed'); assert.equal(result.code, 'adapterArgumentConflict'); assert.equal(result.generationStarted, false);
  assert.equal(result.backendExitCode, null); assert.equal(f.frames.some((frame) => frame.type === 'ready'), false);
  assert.deepEqual(await f.captured(), []);
  await assert.rejects(fs.access(path.join(f.directory, 'communication')), { code: 'ENOENT' });
  await assert.rejects(fs.access(path.join(f.home, '.gemini')), { code: 'ENOENT' });
  assert.equal((await f.exit).code, 0);
});

test('Antigravity: a conflicting exact command deny fails before native input', testOptions, async (t) => {
  const f = await fixture(t); f.request.communication = true;
  const settingsFile = path.join(f.home, '.gemini/antigravity-cli/settings.json');
  const contents = JSON.stringify({ permissions: { deny: ['command('+[f.commandBinding.command,...f.commandBinding.args].join(' ')+')'] } })+'\n';
  await fs.mkdir(path.dirname(settingsFile), { recursive: true, mode: 0o700 });
  await fs.writeFile(settingsFile, contents, { mode: 0o600 });
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, 'failed'); assert.equal(result.code, 'communicationPermissionDenied'); assert.equal(result.generationStarted, false);
  assert.equal(f.frames.some((frame) => frame.type === 'ready'), false);
  assert.deepEqual(await f.captured(), []);
  assert.equal(await fs.readFile(settingsFile, 'utf8'), contents);
  assert.equal((await f.exit).code, 0);
});

for (const [scenario, code] of [['missing command tool', 'communicationToolUnavailable'], ['strict permissions', 'communicationPermissionDenied']]) test('Antigravity: '+scenario+' fails before ready or model input', testOptions, async (t) => {
  const f = await fixture(t, scenario); f.request.communication = true; f.request.permissionMode = 'full-access'; f.request.args = []; f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, 'failed'); assert.equal(result.code, code); assert.equal(result.generationStarted, false);
  assert.equal(f.frames.some((frame) => frame.type === 'ready'), false);
  assert.equal((await f.captured()).filter((value) => value.input).length, 0);
  assert.equal((await f.exit).code, 0);
});

for (const scenario of ['missing acceptance', 'disconnect', 'no terminal', 'nonzero', 'session mismatch', 'duplicate result', 'failure', 'negative turns', 'unsafe turns', 'missing turns']) test(`Antigravity: ${scenario} cannot become successful`, testOptions, async (t) => {
  const f = await fixture(t, scenario); f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, scenario === 'failure' ? 'failed' : 'unknown', JSON.stringify(result));
  if (scenario === 'missing acceptance') assert.equal(result.code, 'backendInputAcceptanceInvalid');
  if (scenario === 'nonzero') assert.equal(result.backendExitCode, 7);
  if (scenario === 'disconnect') assert.equal(result.generationStarted, null);
  if (scenario === 'failure') assert.ok(result.message?.trim());
  assert.equal((await f.exit).code, 0);
  assert.equal((await f.captured()).filter((value) => value.input).length, 1);
});

// Test Value Gate: native ERROR details must reach the protocol consumer without
// exposing credentials or exceeding its UTF-8 diagnostic budget. Exit 0 and a
// response must not override the backend's ERROR status.
for (const scenario of ['failure', 'initialization failure']) test(`Antigravity: ${scenario} preserves safe backend error details`, testOptions, async (t) => {
  const f = await fixture(t, scenario, 'context summarization: invalid stream chunk: : keep-alive; key=fixture-private-api-key; authorization: Bearer private-bearer-value');
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'backendFailed');
  assert.match(result.message, /context summarization: invalid stream chunk: : keep-alive/);
  assert.match(result.message, /\[redacted\]/);
  assert.ok(!result.message.includes('fixture-private-api-key'));
  assert.ok(!result.message.includes('private-bearer-value'));
  if (scenario === 'failure') {
    assert.equal(result.text, answer);
    assert.equal(result.backendExitCode, 0);
  } else assert.equal(result.generationStarted, false);
  assert.equal((await f.exit).code, 0);
});

for (const scenario of ['failure', 'initialization failure']) test(`Antigravity: long ${scenario} errors remain visible after redaction`, testOptions, async (t) => {
  const f = await fixture(t, scenario, 'fixture-private-api-key ' + '摘要失败😀'.repeat(1000));
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.code, 'backendFailed');
  assert.match(result.message, /摘要失败/);
  assert.ok(!result.message.includes('fixture-private-api-key'));
  assert.ok(!result.message.includes('\uFFFD'));
  assert.ok(result.message.isWellFormed());
  assert.ok(Buffer.byteLength(result.message) <= 512);
  let report = '';
  for await (const chunk of finalChunks({ handle: 'aw6-fixture', result, meta: {}, snapshot: { ready: true } }, [], false)) report += chunk;
  assert.match(report, /摘要失败/);
  assert.match(report, /\[truncated\]/);
  assert.ok(!report.includes('diagnosticOmitted'));
  assert.ok(!report.includes('fixture-private-api-key'));
  if (scenario === 'initialization failure') {
    const startup = diagnostic(result.code, `${result.message} Continue with this handle through wait, result, or stop.`, 'aw6-fixture');
    assert.match(startup, /摘要失败/);
    assert.match(startup, /\[truncated\]/);
    assert.ok(!startup.includes('diagnosticOmitted'));
  }
  assert.equal((await f.exit).code, 0);
});

test('Antigravity: a non-text backend error keeps the failure diagnostic usable', testOptions, async (t) => {
  const f = await fixture(t, 'failure', { nested: 'not an error description' });
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, 'failed');
  assert.equal(result.code, 'backendFailed');
  assert.ok(result.message?.trim());
  assert.ok(!result.message.includes('[object Object]'));
  assert.equal((await f.exit).code, 0);
});

for (const reason of ['requested', 'deadline']) test(`Antigravity: ${reason} stops only the owned backend tree and preserves unknown remote status`, testOptions, async (t) => {
  const f = await fixture(t, 'hold');
  if (reason === 'deadline') f.request.run.deadlineAt = Date.now() + 1800;
  f.send(f.request); await f.waitFor('ready');
  const descendant = (await f.waitForCaptured((value) => value.descendant)).descendant;
  const root = (await f.captured())[0].pid;
  if (reason === 'requested') f.send({ type: 'stop', reason: 'requested' });
  const result = await f.waitFor('result');
  assert.equal(result.state, 'unknown'); assert.equal(result.remoteStopConfirmed, false);
  assert.equal(result.code, reason === 'deadline' ? 'adapterDeadlineExceeded' : 'remoteStopUnconfirmed');
  assert.equal((await f.exit).code, 0);
  for (const pid of [root, descendant]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  const values = await f.captured();
  assert.equal(values.filter((value) => value.input).length, 1);
  assert.ok(values.filter((value) => value.input).every((value) => value.input.event === 'user'));
});

// Test Value Gate: a late native auto rejection must stop the owned process
// and keep actual submission evidence. It must not resend under default mode.
test('Antigravity: late auto fallback retains generation evidence and sends no replacement input', testOptions, async (t) => {
  const f = await fixture(t, 'auto late');
  f.request.args = [];
  f.request.permissionMode = 'auto';
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.code, 'permissionModeUnavailable');
  assert.equal(result.state, 'unknown');
  assert.equal(result.generationStarted, true);
  assert.equal((await f.captured()).filter((value) => value.input).length, 1);
  assert.equal((await f.exit).code, 0);
});

// Test Value Gate: the real adapter and channel protect turn acceptance,
// shared receive allocation and terminal failures with a controlled agy stream.
// One separate file-bridge case covers the native transport and scanner wiring.
async function communicationFixture(t, { secondFails = false, staleSecondStep = false, fileBridge = false } = {}) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-agy-turns-'));
  const controller = new AbortController(), stopped = deferred(), done = deferred(), initial = deferred(), second = deferred();
  const stdout = new PassThrough(), inputs = [], messages = [];
  let exited = false, exitCode = null, step = -1, running, adapterIdle = false, pendingInputs = 0;
  const emit = (value) => stdout.write(`${JSON.stringify(value)}\n`);
  const backend = {
    child: { stdout }, done: done.promise,
    get exited() { return exited; }, get exitCode() { return exitCode; },
    async write(input) {
      inputs.push(input);
      const index = inputs.length;
      emit({ event: 'step_update', step_update: { conversation_id: 'same-conversation', step_index: staleSecondStep && index === 2 ? 0 : ++step, step_type: 'user_input', state: 'DONE' } });
      (index === 1 ? initial : second).resolve();
    },
    async end() { exited = true; exitCode = 0; done.resolve(); },
    async cleanup() { exited = true; exitCode = 0; done.resolve(); return true; },
  };
  const context = {
    request: { args: [], execution: {}, permissionMode: 'full-access', run: { deadlineAt: null }, runtime: { directory: root } },
    executable: { command: '/qualified/fake-agy', args: [] }, environment: { HOME: root }, runtime: { directory: root },
    signal: controller.signal, generationStarted: false, stopped, prompt: 'Initial task', diagnostics: [],
    hasPendingInput: () => pendingInputs > 0,
    abort(code) { this.errorCode = code; controller.abort(); void this.onStop?.(); },
    async prepareCommunication({ submitInput }) {
      const options = {
        emitParentMessage: async (text) => { messages.push(text); },
        canSubmitInput: () => adapterIdle,
        submitInput: async (message, opts) => {
          adapterIdle = false;
          pendingInputs++;
          try { return await submitInput(message, opts); }
          finally { pendingInputs--; this.onInputSettled?.(); }
        },
      };
      if (fileBridge) {
        await protectPrivatePath(root, 'directory');
        this.bridge = await createChildBridge({
          directory: path.join(root, 'communication'), deadlineAt: null,
          executables: { command: process.execPath, messageScript: path.join(scripts, 'message.mjs'), mcpScript: path.join(scripts, 'message-mcp.mjs') },
          ...options,
        });
      } else {
        this.bridge = createChildChannel(options);
      }
      return this.bridge;
    },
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
    async spawn() {
      setImmediate(() => emit({ event: 'init', conversation_id: 'same-conversation', init: { tools: ['run_command'], permission_mode: 'always-proceed' } }));
      return backend;
    },
  };
  t.after(async () => {
    controller.abort();
    try {
      await backend.cleanup();
      await running;
    } finally {
      try { await context.bridge?.close('cancelled'); }
      finally { stdout.destroy(); await fs.rm(root, { recursive: true, force: true }); }
    }
  });
  running = executeAntigravity(context);
  await Promise.race([initial.promise, running.then(() => { throw new Error('The adapter ended before the initial input.'); })]);
  const tool = (operation, options = {}) => fileBridge
    ? invokeChildTool({ bindingFile: context.bridge.script.args[2], operation, signal: controller.signal, ...options })
    : context.bridge.handleRequest({ operation, ...options });
  return {
    context, running, inputs, messages, second, tool, root, backendExited: () => exited,
    finish(number, overrides = {}) {
      emit({ event: 'step_update', step_update: { conversation_id: 'same-conversation', step_index: ++step, step_type: 'agent_response', state: 'DONE' } });
      emit({ event: 'result', result: { conversation_id: 'same-conversation', status: number === 2 && secondFails ? 'ERROR' : 'SUCCESS', response: number === 1 ? 'First turn answer' : secondFails ? 'Second turn failed' : 'Last confirmed answer\n完整结果', num_turns: number, ...overrides } });
    },
  };
}

// Test Value Gate: actual file scans must retain input while the adapter is
// active, then submit it when the confirmed native turn makes the backend ready.
test('Antigravity file bridge schedules queued input only at a confirmed turn boundary', { timeout: windows ? 90000 : 10000 }, async (t) => {
  const f = await communicationFixture(t, { fileBridge: true });
  const delivery = f.context.bridge.acceptInput({ id: 'a'.repeat(32), text: 'Automatic follow-up' });
  assert.equal((await f.tool('send', { text: 'Child question during the first turn' })).outcome, 'submitted');
  assert.equal(f.inputs.length, 1);
  assert.equal(f.context.bridge.hasPendingInput(), true);
  f.finish(1);
  await f.second.promise;
  assert.deepEqual(await delivery, { status: 'submitted' });
  assert.equal(f.inputs.length, 2);
  assert.match(f.inputs[1].message.content, /Automatic follow-up/);
  f.finish(2);
  assert.equal((await f.running).state, 'completed');
  assert.deepEqual(f.messages, ['Child question during the first turn']);
  assert.equal(f.backendExited(), true);
  await assert.rejects(fs.access(path.join(f.root, 'communication')), { code: 'ENOENT' });
});

for (const secondFails of [false, true]) test(`Antigravity communication preserves active receive and automatic second turn${secondFails ? ' failure' : ''}`, { timeout: 10000 }, async (t) => {
  const f = await communicationFixture(t, { secondFails });
  assert.equal((await f.tool('send', { text: 'Child question' })).outcome, 'submitted');
  const received = f.tool('receive', { timeoutMs: 1000 });
  const deliveryA = f.context.bridge.acceptInput({ id: 'a'.repeat(32), text: 'Reply A' });
  assert.deepEqual(await received, { outcome: 'received', text: 'Reply A' });
  assert.deepEqual(await deliveryA, { status: 'submitted' });
  assert.equal(f.inputs.length, 1);
  const deliveryB = f.context.bridge.acceptInput({ id: 'b'.repeat(32), text: 'Automatic B' });
  f.finish(1);
  await f.second.promise;
  assert.deepEqual(await deliveryB, { status: 'submitted' });
  assert.equal(f.inputs.length, 2);
  assert.match(f.inputs[1].message.content, /Automatic B/);
  assert.deepEqual(await f.tool('receive', { timeoutMs: 0 }), { outcome: 'timeout' });
  f.finish(2);
  const result = await f.running;
  assert.equal(result.state, secondFails ? 'failed' : 'completed');
  assert.equal(result.text, secondFails ? 'Second turn failed' : 'Last confirmed answer\n完整结果');
  assert.equal(result.sessionId, 'same-conversation');
  assert.deepEqual(f.messages, ['Child question']);
  assert.deepEqual(await f.context.bridge.acceptInput({ id: 'c'.repeat(32), text: 'Late' }), { status: 'notSubmitted', code: 'runClosed', message: 'The run is closed.' });
});

test('Antigravity does not accept an old user step as confirmation of a second input', { timeout: 10000 }, async (t) => {
  const f = await communicationFixture(t, { staleSecondStep: true });
  const delivery = f.context.bridge.acceptInput({ id: 'd'.repeat(32), text: 'Follow-up' });
  f.finish(1);
  await f.second.promise;
  assert.equal((await delivery).status, 'unknown');
  assert.equal((await f.running).state, 'unknown');
  assert.equal(f.context.errorCode, 'backendOutputInvalid');
  assert.equal(f.inputs.length, 2);
});

test('Antigravity auto preserves model prose about auto fallback', testOptions, async (t) => {
  const f = await fixture(t, 'auto discussion'); f.request.args = []; f.request.permissionMode = 'auto'; f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, 'completed');
  assert.equal(result.text, 'Auto is not supported; continuing in the default mode.');
  assert.equal((await f.exit).code, 0);
});

// Test Value Gate: foreign wire controls fail before either agy or its user
// permission preparation can run.
test('Antigravity: rejects misplaced Codex configuration before negotiation', testOptions, async (t) => {
  const f = await fixture(t);
  f.request.communication = true;
  f.request.codex = { cliSource: 'app', bypassHookTrust: true };
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.code, 'protocolInvalid');
  assert.equal(result.state, 'failed');
  assert.equal(result.generationStarted, false);
  assert.equal(result.initialization, undefined);
  assert.deepEqual(await f.captured(), []);
  assert.deepEqual(await fs.readdir(f.home), []);
  assert.equal((await f.exit).code, 0);
});

// Test Value Gate: the native tool ERROR event is distinct from malformed wire
// output. Service status, response and explicit denial evidence decide the run.
for (const [scenario, state, code] of [
  ['tool error recovered', 'completed', undefined],
  ['tool error failure', 'failed', 'backendFailed'],
  ['tool denied empty', 'failed', 'backendActionDenied'],
  ['tool error empty', 'unknown', 'serviceTerminalConflict'],
  ['tool denied invalid', 'unknown', 'backendOutputInvalid'],
  ['unknown tool state', 'unknown', 'backendOutputInvalid'],
]) test(`Antigravity native ${scenario} preserves the actual terminal outcome`, testOptions, async (t) => {
  const f = await fixture(t, scenario); f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, state, JSON.stringify(result));
  assert.equal(result.code, code);
  assert.equal(result.generationStarted, true);
  const denied = result.diagnostics?.filter((value) => value.code === 'backendActionDenied') ?? [];
  if (scenario === 'tool denied empty') {
    assert.deepEqual(denied, [{ code: 'backendActionDenied', message: 'Antigravity reported 1 denied tool action.' }]);
    assert.equal(f.frames.find((frame) => frame.type === 'closing').reason, 'failed');
  } else assert.deepEqual(denied, []);
  if (state === 'completed') assert.equal(result.text, answer);
  assert.equal((await f.captured()).filter((value) => value.input).length, 1);
  assert.equal((await f.exit).code, 0);
});


// Test Value Gate: an already queued parent message must not turn a denied,
// empty native result into another turn or prevent the bridge from closing.
test('Antigravity closes queued input after an empty denied terminal without submitting another turn', { timeout: 10000 }, async (t) => {
  const f = await communicationFixture(t);
  const queued = f.context.bridge.acceptInput({ id: 'e'.repeat(32), text: 'Queued follow-up must remain unsubmitted' });
  // If a faulty continuation starts, give it a successful result. The test
  // must still preserve the first terminal denial instead of hiding it.
  void f.second.promise.then(() => f.finish(2));
  f.finish(1, { response: '', denied_actions: [{ action: 'command', display_name: 'RunCommand' }] });
  const result = await f.running;
  assert.equal(result.state, 'failed', JSON.stringify(result));
  assert.equal(result.code, 'backendActionDenied');
  assert.equal(result.text, '');
  assert.equal(f.context.generationStarted, true);
  assert.equal(f.inputs.length, 1);
  assert.deepEqual(await queued, { status: 'notSubmitted', code: 'runClosed', message: 'The run is closed.' });
  assert.equal(f.context.bridge.hasPendingInput(), false);
  assert.equal(f.backendExited(), true);
  assert.deepEqual(await f.context.bridge.acceptInput({ id: 'f'.repeat(32), text: 'Queued follow-up must remain unsubmitted' }), { status: 'notSubmitted', code: 'runClosed', message: 'The run is closed.' });
  assert.equal(f.inputs.length, 1);
});

// Test Value Gate: the native conversation target is owned by AW, and a
// mismatched backend init must stop before any resumed input can be submitted.
for (const match of [true, false]) test(`Antigravity resume ${match ? 'targets the original conversation' : 'rejects a different conversation before input'}`, testOptions, async (t) => {
  const f = await fixture(t);
  const sessionId = match ? 'conversation-fixture' : 'other-conversation';
  f.send({ ...f.request, sessionId, prompt: 'Only this follow-up.' });
  const result = await f.waitFor('result');
  assert.equal((await f.exit).code, 0);
  const captured = await f.captured();
  assert.equal(captured[0].args[captured[0].args.indexOf('--conversation') + 1], sessionId);
  if (match) {
    assert.equal(result.state, 'completed');
    assert.equal((await f.waitFor('binding')).sessionId, sessionId);
    assert.equal(captured.filter((value) => value.input).length, 1);
    assert.equal(captured.find((value) => value.input).input.message.content, 'Only this follow-up.');
  } else {
    assert.equal(result.code, 'backendSessionMismatch');
    assert.equal(result.generationStarted, false);
    assert.equal(captured.some((value) => value.input), false);
    assert.equal(f.frames.some((frame) => frame.type === 'ready'), false);
  }
});

// Test Value Gate: unsupported or unreadable backend versions must fail before
// bridge/permission IO and input, even on otherwise skipped authorization paths.
for (const [version, code] of [
  ['1.4.9', 'antigravityVersionUnsupported'], ['garbled', 'antigravityVersionUnsupported'],
  ['1.4.10-beta.1', 'antigravityVersionUnsupported'], ['failure', 'antigravityVersionCheckFailed'],
]) test(`Antigravity rejects version ${version} as unavailable before preparation`, testOptions, async (t) => {
  const f = await fixture(t, `version ${version}`);
  f.request.communication = true;
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.state, 'failed');
  assert.equal(result.code, code);
  assert.deepEqual(result.initialization.environment, { status: 'unavailable', code });
  assert.equal(result.generationStarted, false);
  assert.equal(f.frames.some((frame) => frame.type === 'ready'), false);
  assert.deepEqual(await f.captured(), []);
  assert.deepEqual(await fs.readdir(f.directory), []);
  assert.deepEqual(await fs.readdir(f.home), []);
  assert.equal((await f.exit).code, 0);
});

for (const [version, overrides] of [
  ['1.4.10', {}], ['1.5.0', { sessionId: 'conversation-fixture' }], ['2.0.0', { permissionMode: 'full-access' }],
]) test(`Antigravity version ${version} continues through the selected executable`, testOptions, async (t) => {
  const f = await fixture(t, `version ${version}`);
  Object.assign(f.request, overrides, { args: [] });
  f.send(f.request);
  assert.equal((await f.waitFor('result')).state, 'completed');
  assert.equal((await f.exit).code, 0);
});

for (const overrides of [{ communication: false }, { permissionMode: 'full-access' }, { sessionId: 'conversation-fixture' }]) test('Antigravity version gate also covers disabled communication, full access and resume', testOptions, async (t) => {
  const f = await fixture(t, 'version 1.4.9');
  Object.assign(f.request, overrides, { args: [] });
  f.send(f.request);
  const result = await f.waitFor('result');
  assert.equal(result.code, 'antigravityVersionUnsupported');
  assert.equal(result.initialization.environment.status, 'unavailable');
  assert.deepEqual(await f.captured(), []);
  assert.equal((await f.exit).code, 0);
});

test('Antigravity v8 binds the user step and publishes only response text before closing', testOptions, async (t) => {
  const f = await fixture(t, 'streaming');
  f.send({ ...f.request, resume: false });
  const result = await f.waitFor('result');
  assert.equal(result.state, 'completed', JSON.stringify(result));
  assert.equal((await f.exit).code, 0);
  assert.deepEqual(f.frames.filter((frame) => frame.type === 'binding'), [
    { protocolVersion: 8, type: 'binding', sessionId: 'conversation-fixture' },
    { protocolVersion: 8, type: 'binding', turnBaseline: 0 },
  ]);
  assert.deepEqual(f.frames.filter((frame) => frame.type === 'draft').map(({ text }) => text), ['partial delta']);
  const answerIndex = f.frames.findIndex((frame) => frame.type === 'answer');
  assert.deepEqual(f.frames[answerIndex], { protocolVersion: 8, type: 'answer', text: answer });
  assert.ok(answerIndex < f.frames.findIndex((frame) => frame.type === 'closing'));
  assert.equal(f.frames.some((frame) => frame.type === 'idle'), false);
});

test('Antigravity v8 explicitly rejects read-only recovery without launching agy', testOptions, async (t) => {
  const f = await fixture(t);
  f.send({ type: 'recover', executor: 'fixture', workspace: f.workspace, args: [], binding: { sessionId: 'conversation-fixture', turnBaseline: 0 } });
  f.end();
  assert.equal((await f.exit).code, 0);
  assert.deepEqual(f.frames, [{ protocolVersion: 8, type: 'recovery', status: 'unsupported', code: 'recoveryUnsupported' }]);
  assert.deepEqual(await f.captured(), []);
});
