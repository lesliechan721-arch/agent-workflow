import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';
import { createChildBridge } from '../../commands/scripts/runtime/adapter-channel.mjs';
import { protectPrivatePaths } from '../../commands/scripts/runtime/platform.mjs';
import { guideRuntimeScripts } from './guide-runtime-resources.mjs';

const require = createRequire(import.meta.url);
const registeredEntries = {
  codex: require.resolve('../../commands/scripts/adapters/codex-v8.mjs'),
  claude: require.resolve('../../commands/scripts/adapters/claude-code-v8.mjs'),
  message: require.resolve('../../commands/scripts/message.mjs'),
  mcp: require.resolve('../../commands/scripts/message-mcp.mjs'),
};
const scripts = guideRuntimeScripts(new URL('../', import.meta.url));
const registeredScripts = path.dirname(registeredEntries.message);
const sourceEntries = Object.fromEntries(Object.entries(registeredEntries)
  .map(([key, entry]) => [key, path.join(scripts, path.relative(registeredScripts, entry))]));
const packageRoot = fileURLToPath(new URL('../', import.meta.url));
const windows = process.platform === 'win32';
const supported = ['darwin', 'linux', 'win32'].includes(process.platform);
const testTimeoutMs = windows ? 120000 : 15000;
const answer = 'Complete **answer**.\n第二行。';

async function readCapturedSoFar(capture) {
  let contents;
  try { contents = await fs.readFile(capture, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  // appendFile can be observed before its last JSONL record is complete.
  // Only newline-terminated records are ready for parsing.
  const lines = contents.split('\n');
  lines.pop();
  return lines.map((line) => JSON.parse(line));
}

async function waitForCaptured(capture, predicate) {
  const deadline = Date.now() + (windows ? 90000 : 6000);
  while (Date.now() < deadline) {
    const values = await readCapturedSoFar(capture);
    if (values.some(predicate)) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('The backend did not receive its initial input.');
}

// Test Value Gate: real adapter and backend processes protect actual JSONL,
// input acceptance, configuration, exit evidence, cancellation and install closure.
async function fixture(t, backend = 'codex', scenario = 'success') {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-adapter-v8-'));
  const bridges = [];
  t.after(async () => {
    try { for (const bridge of bridges) await bridge.close('cancelled').catch(() => {}); }
    finally { await fs.rm(directory, { recursive: true, force: true }); }
  });
  const installed = path.join(directory, 'installed', 'scripts');
  await fs.cp(scripts, installed, { recursive: true });
  await fs.cp(path.join(scripts, '../assets'), path.join(installed, '../assets'), { recursive: true });
  const installedEntry = (source) => path.join(installed, path.relative(scripts, source));
  if (process.env.AW_PLUGIN_EVENT !== 'test') {
    const profile = path.join(installed, 'adapters/codex-profile.mjs');
    const bundled = await build({ entryPoints: [path.join(scripts, 'adapters/codex-profile.mjs')], nodePaths: [path.join(packageRoot, 'node_modules')], bundle: true, platform: 'node', format: 'esm', target: 'node22', write: false, legalComments: 'inline', logLevel: 'silent', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
    await fs.writeFile(profile, bundled.outputFiles[0].contents);
  }
  const workspace = path.join(directory, 'workspace');
  const home = path.join(directory, 'home');
  const runtime = path.join(directory, 'adapter');
  const bin = path.join(directory, 'bin');
  for (const target of [workspace, home, runtime, bin]) await fs.mkdir(target, { mode: 0o700 });
  await protectPrivatePaths([{ target: directory, kind: 'directory' }, { target: runtime, kind: 'directory' }]);
  const capture = path.join(directory, 'capture.jsonl');
  const packageName = backend === 'codex' ? '@openai/codex' : '@anthropic-ai/claude-code';
  const fakePackage = path.join(bin, 'node_modules', packageName);
  if (windows) {
    await fs.mkdir(fakePackage, { recursive: true });
    await fs.writeFile(path.join(fakePackage, 'package.json'), JSON.stringify({
      name: packageName, private: true, type: 'module', bin: { [backend]: 'backend.mjs' },
    }));
    // A standard npm shim is data for resolveSafeCommand. It is never run by
    // cmd.exe; the verified package bin is passed directly to Node.
    const target = path.win32.join('node_modules', packageName, 'backend.mjs');
    const shim = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', '', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"', '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '', `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\${target}" %*`, ''].join('\r\n');
    await fs.writeFile(path.join(bin, `${backend}.cmd`), shim);
  } else {
    // Node 22.0.0 keeps --experimental-detect-module off by default, so
    // extensionless ESM shims require an explicit package type scope.
    await fs.writeFile(path.join(bin, 'package.json'), '{"type":"module"}\n');
  }
  const executable = windows ? path.join(fakePackage, 'backend.mjs') : path.join(bin, backend);
  await fs.writeFile(executable, `#!${process.execPath}
import fs from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import path from 'node:path';
const args = process.argv.slice(2), scenario = process.env.FIXTURE_CASE, backend = process.env.FIXTURE_BACKEND;
let captureTail = Promise.resolve();
const capture = (value) => captureTail = captureTail.then(() => fs.appendFile(process.env.FIXTURE_CAPTURE, JSON.stringify(value)+'\\n'));
if(backend==='codex' && args.length===1 && args[0]==='--version'){
 if(scenario==='hold version'){
  await capture({versionProbe:process.pid});
  setInterval(()=>{},1000);
  await new Promise(()=>{});
 }
 process.stdout.write('codex-cli 0.153.0\\n');process.exit(0);
}
const answer = process.env.FIXTURE_ANSWER_FILE ? await fs.readFile(process.env.FIXTURE_ANSWER_FILE, 'utf8') : ${JSON.stringify(answer)};
await capture({args,cwd:process.cwd(),communicationDirectory:await fs.stat(path.join(process.env.FIXTURE_RUNTIME,'communication')).then(()=>true,()=>false),environment:{HOME:process.env.HOME,NORMAL_SETTING:process.env.NORMAL_SETTING,OPENAI_API_KEY:process.env.OPENAI_API_KEY,marker:process.env.AW_SUBAGENT_PROCESS_TOKEN}});
setTimeout(()=>process.exit(9),${windows ? 90000 : 12000}).unref();
const emit = value => process.stdout.write(JSON.stringify(value)+'\\n');
let count=0, timer, active, steeringCount=0, releaseTool, communicationServer;
const toolCompleted=new Promise(resolve=>{releaseTool=resolve;});
const finish=async()=> {
 if(scenario==='no terminal'){process.exit(0);return;}
 // Complete the overflow write before publishing success. process.exit on EOF
 // can otherwise truncate this pipe and leave the test below its threshold.
 if(scenario==='diagnostic overflow')await new Promise(resolve=>process.stderr.write(Buffer.alloc(8388609,120),resolve));
 if(backend==='codex') {
  const turn={id:active,status:scenario==='failure'?'failed':'completed',items:[{id:'answer-'+active,type:'agentMessage',phase:'final_answer',text:answer}]};
  emit({method:'item/completed',params:{threadId:'thread-fixture',turnId:active,item:turn.items[0]}});
  emit({method:'turn/completed',params:{threadId:'thread-fixture',turn}});
  active=undefined;
 } else emit({type:'result',subtype:scenario==='failure'?'error_during_execution':'success',is_error:scenario==='failure',num_turns:1,session_id:'session-fixture',result:answer});
};
const input=createInterface({input:process.stdin});
input.on('line',async line=>{
 const value=JSON.parse(line);await capture({input:value});
 if(backend==='codex'){
  const respond=result=>emit({id:value.id,result});
  if(value.method==='initialize') {
   if(scenario==='initialize rejection')emit({id:value.id,error:{code:-32602,message:'SYNTHETIC_CONFIG_SECRET'}});
   else {
    if(scenario==='configuration warning')emit({method:'configWarning',params:{summary:'SYNTHETIC_CONFIG_SECRET',details:'Authorization: Bearer SYNTHETIC_CONFIG_SECRET',path:'SYNTHETIC_CONFIG_SECRET'}});
    respond({});
   }
  }
  else if(value.method==='thread/read'){
   if(scenario==='recovery stalls'){
    const child=spawn(process.execPath,['-e','setTimeout(() => process.exit(9), 12000)'],{stdio:'ignore'});
    await capture({ recoveryPids: [process.ppid, process.pid, child.pid] });
    return;
   }
   const original={id:'turn-original',status:'completed',items:[
    {type:'agentMessage',phase:'commentary',text:'Progress report'},
    {type:'agentMessage',phase:'final_answer',text:'Original answer'},
    {type:'commandExecution',phase:'final_answer',text:'hidden tool output'},
    {type:'agentMessage',text:'An unclassified trailing message'},
   ]};
   const latest={id:'turn-latest',status:'completed',items:[{type:'agentMessage',phase:'final_answer',text:'Latest answer'}]};
   if(scenario==='recovery missing thread')emit({id:value.id,error:{code:-32600,message:'thread not loaded: thread-fixture'}});
   else if(scenario==='recovery unsupported includeTurns')emit({id:value.id,error:{code:-32602,message:'Unknown field includeTurns'}});
   else if(scenario==='recovery paginated')respond({thread:{id:'thread-fixture',historyMode:'paginated',turns:[latest]}});
   else if(scenario==='recovery empty history')respond({thread:{id:'thread-fixture',turns:[]}});
   else respond({thread:{id:'thread-fixture',turns:[
    original, latest,
    {id:'turn-running',status:'inProgress',items:latest.items},
    {id:'turn-no-answer',status:'completed',items:[{type:'agentMessage',phase:'commentary',text:'Progress only'}]},
    ...scenario==='recovery duplicate' ? [{...latest,id:original.id}] : [],
   ]}});
  }
  else if(value.method==='thread/turns/list'){
   respond(value.params.cursor==='turn-page-2'
    ? {data:[{id:'turn-original',status:'completed',items:[],itemsView:'summary'}]}
    : {data:[{id:'turn-latest',status:'completed'}],nextCursor:'turn-page-2'});
  }
  else if(value.method==='thread/items/list'){
   respond(value.params.cursor==='item-page-2'
    ? {data:[{turnId:value.params.turnId,item:{type:'agentMessage',phase:'final_answer',text:'Original answer'}}]}
    : {data:[{turnId:value.params.turnId,item:{type:'agentMessage',phase:'commentary',text:'Progress only'}}],nextCursor:'item-page-2'});
  }
  else if(value.method==='config/read')respond({config:{}});
  else if(value.method==='thread/start'||value.method==='thread/resume') {
   communicationServer = Object.entries(value.params.config?.mcp_servers ?? {}).find(([key]) => key.startsWith('aw_parent_'))?.[1]
    ?? Object.entries(value.params.config ?? {}).find(([key]) => key.startsWith('mcp_servers.aw_parent_'))?.[1];
   if(value.method==='thread/resume'&&scenario==='resume rejection')emit({id:value.id,error:{code:-32602,message:'session unavailable'}});
   else if(value.method==='thread/resume'&&scenario==='resume mismatch')respond({thread:{id:'other-thread'},model:'model-fixture'});
   else if(value.method==='thread/resume'&&scenario==='resume active')respond({thread:{id:'thread-fixture',status:{type:'active'}},model:'model-fixture'});
   else if(scenario==='initialization failure')emit({id:value.id,error:{code:-32602,message:'invalid explicit configuration'}});
   else respond({thread:{id:'thread-fixture'},model:'model-fixture'});
  } else if(value.method==='turn/start') {
   count++;active='turn-'+count;respond({turn:{id:active,status:'inProgress',items:[]}});
   emit({method:'turn/started',params:{threadId:'thread-fixture',turn:{id:active}}});
   if(scenario==='empty failed turn'){
    emit({method:'item/agentMessage/delta',params:{threadId:'thread-fixture',turnId:active,itemId:'answer-'+active,delta:''}});
    emit({method:'turn/completed',params:{threadId:'thread-fixture',turn:{id:active,status:'failed',items:[]}}});
    active=undefined;
    return;
   }
   if(scenario==='streaming'){
    const params={threadId:'thread-fixture',turnId:active,itemId:'answer-'+active};
    const waitFlag=async suffix=>{
     while(!await fs.stat(process.env.FIXTURE_CAPTURE+suffix).then(()=>true,()=>false)) {
      await new Promise(resolve=>setTimeout(resolve,10));
     }
    };
    await waitFlag('.deltas');
    emit({method:'item/reasoning/textDelta',params:{...params,delta:'hidden reasoning'}});
    emit({method:'item/commandExecution/outputDelta',params:{...params,delta:'hidden tool output'}});
    emit({method:'item/agentMessage/delta',params:{...params,delta:'Draft ' }});
    emit({method:'item/agentMessage/delta',params:{...params,delta:'text'}});
    await waitFlag('.release');
    finish();
    return;
   }
   if(scenario==='child tool'){
    const mcp=communicationServer.args;
    const child=spawn(process.execPath,[path.join(path.dirname(mcp[0]),'message.mjs'),...mcp.slice(1),'send','--text','Child question 父消息?'],{stdio:['ignore','pipe','pipe']});
    let output='';child.stdout.on('data',chunk=>output+=chunk);
    const toolExitCode=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
    await capture({toolOutput:output,toolExitCode});releaseTool();return;
   }
   if(scenario==='approval'){emit({id:'approval-request',method:'item/commandExecution/requestApproval',params:{}});return;}
   if(scenario==='second turn drops before terminal'&&count===1)return;
   if(scenario==='second turn drops before terminal'&&count===2){
    setTimeout(()=>process.exit(0),40);
    return;
   }
   if(scenario==='hold'||scenario==='many inputs'&&count===1||scenario==='parent input'&&count===1||scenario==='turn race'&&count===1||scenario==='lost response'&&count===1)return;
   queueMicrotask(finish);
  } else if(value.method==='turn/steer') {
   steeringCount++;
   if(scenario==='second turn drops before terminal'){finish();emit({id:value.id,error:{code:-32602,message:'no active turn to steer'}});return;}
   if(scenario==='hold'){respond({turnId:active});return;}
   if(scenario==='many inputs'&&steeringCount<80){respond({turnId:active});return;}
   if(scenario==='lost response'){process.exit(0);return;}
   if(scenario==='child tool'){
    respond({turnId:active});
    // A steer can be accepted while a tool is running. The turn cannot
    // complete until that tool has returned its actual result.
    await toolCompleted;finish();
   }else if(scenario==='turn race'){
    finish();emit({id:value.id,error:{code:-32602,message:'no active turn to steer'}});
   }else {respond({turnId:active});queueMicrotask(finish);}
  } else if(value.method==='turn/interrupt'){clearTimeout(timer);respond({});}
  else if(value.method==='thread/unsubscribe')respond({status:'unsubscribed'});
 }else{
  if(value.type==='user') {
   count++;
   emit({type:'system',subtype:'init',session_id:'session-fixture',model:'model-fixture'});
   emit({type:'user',uuid:value.uuid,message:value.message,session_id:'session-fixture'});
   emit({type:'assistant',message:{role:'assistant',content:scenario==='streaming' ? [
    {type:'text',text:'First '},{type:'thinking',text:'hidden reasoning'},
    {type:'tool_use',text:'hidden tool input'},{type:'tool_result',text:'hidden tool result'},
   ] : []}});
   if(scenario==='streaming')emit({type:'assistant',message:{role:'assistant',content:[{type:'text',text:'second'}]}});
   if(scenario!=='hold'){
    if(scenario==='parent input'&&count===1)timer=setTimeout(finish,160);
    else queueMicrotask(finish);
   }
  }else if(value.type==='control_request'){clearTimeout(timer);emit({type:'control_response',request_id:value.request_id,response:{subtype:'success'}});}
 }
});
input.on('close',()=>{clearTimeout(timer);setImmediate(()=>process.exit(scenario==='nonzero'?7:0));});
`, { mode: 0o700 });
  const nativeEnvironment = windows ? process.env : {};
  const systemRoot = Object.entries(nativeEnvironment).find(([key]) => key.toLowerCase() === 'systemroot')?.[1];
  const nativePath = windows ? [systemRoot && path.join(systemRoot, 'System32'), systemRoot].filter(Boolean) : ['/usr/bin', '/bin'];
  const environment = {
    ...nativeEnvironment,
    PATH: [bin, path.dirname(process.execPath), ...nativePath].join(path.delimiter), HOME: home, LANG: 'C.UTF-8',
    ...(windows ? { USERPROFILE: home, TEMP: directory, TMP: directory } : {}),
    OPENAI_API_KEY: 'synthetic-test-key', NORMAL_SETTING: 'preserved setting', AW_SUBAGENT_PROCESS_TOKEN: randomBytes(24).toString('hex'),
    FIXTURE_CASE: scenario, FIXTURE_BACKEND: backend, FIXTURE_CAPTURE: capture, FIXTURE_RUNTIME: runtime,
  };
  const runId = randomBytes(8).toString('base64url');
  let activeRun = null;
  const bridgesByBinding = new Map();
  const createCommunication = async (bridgeDirectory, id = runId) => {
    const bridge = await createChildBridge({
      directory: bridgeDirectory,
      deadlineAt: null,
      executables: {
        command: process.execPath,
        messageScript: installedEntry(sourceEntries.message),
        mcpScript: installedEntry(sourceEntries.mcp),
      },
      emitParentMessage: async (text) => { activeRun?.onChildMessage(text); },
      canSubmitInput: () => activeRun ? activeRun.canSubmitInput() : false,
      submitInput: (message, { signal }) => activeRun
        ? activeRun.dispatchInput(message, signal)
        : Promise.resolve({ status: 'notSubmitted', code: 'runClosed' }),
    });
    bridges.push(bridge);
    bridgesByBinding.set(bridge.mcpServer.args[2], bridge);
    return {
      serverName: `aw_parent_${id}`,
      tools: ['send_parent', 'receive_parent'],
      mcpServer: bridge.mcpServer,
      script: bridge.script,
    };
  };
  const initialCommunication = await createCommunication(path.join(directory, 'bridge'), runId);
  const request = {
    protocolVersion: 8, type: 'start', communication: true, resume: true, permissionMode: 'default', ...(backend === 'codex' ? { codex: { cliSource: 'auto', bypassHookTrust: false } } : {}), run: { id: runId, name: 'agent-fixture', deadlineAt: null },
    execution: { executor: 'fixture' },
    workspace, prompt: ' 原始任务\nQuotes: " ` $() \\n\n', args: [],
    runtime: { directory: runtime, communication: initialCommunication },
  };
  const entry = installedEntry(sourceEntries[backend]);
  const start = ({ detached = !windows } = {}) => {
    const child = spawn(process.execPath, [entry], { cwd: workspace, env: environment, stdio: ['pipe', 'pipe', 'pipe'], detached });
    t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
    const frames = [];
    const frameWaiters = new Set();
    let closed = false;
    let diagnostic = '';
    let bridge = null;
    let communicationCap = null;
    let adapterIdle = false;
    let drained = false;
    const pendingDeliveries = new Map();
    const notifyWaiters = () => { for (const notify of frameWaiters) notify(); };
    const writeRaw = (value) => child.stdin.write(`${JSON.stringify({ protocolVersion: 8, ...value })}\n`);
    const maybeDrain = () => {
      if (closed || !adapterIdle || drained || !bridge || bridge.hasPendingInput() || pendingDeliveries.size > 0) return;
      drained = true;
      writeRaw({ type: 'drain' });
      void bridge.close('completed').catch(() => {});
    };
    const runController = {
      onChildMessage(text) {
        frames.push({ protocolVersion: 8, type: 'message', text });
        notifyWaiters();
      },
      canSubmitInput() {
        if (communicationCap?.status !== 'enabled') return false;
        if (communicationCap.passiveDelivery === 'in-turn') return true;
        if (communicationCap.passiveDelivery === 'turn-boundary') return adapterIdle;
        return false;
      },
      dispatchInput(message, signal) {
        return new Promise((resolve) => {
          if (signal.aborted || closed) { resolve({ status: 'notSubmitted', code: 'runClosed' }); return; }
          adapterIdle = false;
          pendingDeliveries.set(message.id, resolve);
          signal.addEventListener('abort', () => {
            if (pendingDeliveries.delete(message.id)) resolve({ status: 'unknown', code: 'runClosed' });
          }, { once: true });
          writeRaw({ type: 'message', id: message.id, text: message.text });
        });
      },
    };
    activeRun = runController;
    child.stderr.setEncoding('utf8'); child.stderr.on('data', (chunk) => { diagnostic += chunk; });
    const lines = createInterface({ input: child.stdout });
    lines.on('line', (line) => {
      const frame = JSON.parse(line);
      frames.push(frame);
      if (frame.type === 'ready') {
        communicationCap = frame.initialization?.capabilities?.communication ?? null;
        if (communicationCap?.status !== 'enabled') void bridge?.close('completed').catch(() => {});
        else bridge?.schedule();
      } else if (frame.type === 'delivery') {
        const resolve = pendingDeliveries.get(frame.id);
        if (resolve) {
          pendingDeliveries.delete(frame.id);
          resolve({ status: frame.status, ...(frame.code ? { code: frame.code } : {}) });
        }
        bridge?.schedule();
        setImmediate(maybeDrain);
      } else if (frame.type === 'idle') {
        adapterIdle = true;
        bridge?.schedule();
        setImmediate(maybeDrain);
      } else if (frame.type === 'closing' || frame.type === 'result') {
        void bridge?.close(frame.reason === 'completed' ? 'completed' : 'cancelled').catch(() => {});
      }
      notifyWaiters();
    });
    const exit = new Promise((resolve) => child.once('close', (code) => {
      closed = true;
      for (const [id, resolveDelivery] of pendingDeliveries) {
        pendingDeliveries.delete(id);
        resolveDelivery({ status: 'unknown', code: 'channelClosed' });
      }
      void bridge?.close('cancelled').catch(() => {});
      notifyWaiters();
      resolve({ code, frames, diagnostic });
    }));
    const send = (value) => {
      if (value.type === 'start' && (value.protocolVersion ?? 8) === 8) {
        const wire = structuredClone(value);
        if (wire.communication === false) {
          if (wire.runtime) delete wire.runtime.communication;
          bridge = null;
        } else {
          const bindingPath = wire.runtime?.communication?.mcpServer?.args?.[2];
          bridge = bindingPath ? bridgesByBinding.get(bindingPath) ?? null : null;
        }
        writeRaw(wire);
        return;
      }
      if (value.type === 'message' && bridge) {
        void bridge.acceptInput({ id: value.id, text: value.text });
        return;
      }
      writeRaw(value);
    };
    const waitFor = (type, count = 1) => new Promise((resolve, reject) => {
      let timer;
      const finish = (error, frame) => {
        clearTimeout(timer); frameWaiters.delete(check);
        if (error) reject(error); else resolve(frame);
      };
      const missing = () => new Error(`Missing ${type}; frames=${JSON.stringify(frames)}; diagnostic=${diagnostic}`);
      const check = () => {
        const matching = frames.filter((frame) => frame.type === type);
        if (matching.length >= count) finish(null, matching.at(-1));
        else if (closed) finish(missing());
      };
      frameWaiters.add(check);
      timer = setTimeout(() => finish(missing()), windows ? 90000 : 6000);
      check();
    });
    return { child, send, waitFor, frames, exit };
  };
  const captured = async () => (await fs.readFile(capture, 'utf8')).trim().split('\n').map(JSON.parse);
  return { request, createCommunication, start, captured, environment, entry, waitForCaptured: (predicate) => waitForCaptured(capture, predicate), capture, workspace, home };
}


export { fixture, windows, supported, testTimeoutMs, answer, scripts, sourceEntries, readCapturedSoFar, waitForCaptured };

export async function configureParentCodex(parent, adapter, executor = {}) {
  const profile = 'codex-profile.mjs';
  await fs.copyFile(path.join(path.dirname(adapter.entry), profile), path.join(parent.installed, 'scripts/adapters', profile));
  parent.snapshot.values.subagentCommands = [{ key: 'fixture', adapter: 'codex', ...executor }];
  await parent.save();
  return { ...adapter.environment, HOME: parent.homeRoot, USERPROFILE: parent.homeRoot };
}
