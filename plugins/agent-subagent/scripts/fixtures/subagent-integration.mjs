import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { fixtureCommandHost, pluginBinding } from './managed-adapter.mjs';
import { parseHandle } from '../../commands/scripts/runtime/store.mjs';
import { guideRuntimeScripts } from './guide-runtime-resources.mjs';

const require = createRequire(import.meta.url);
const registeredEntry = require.resolve('../../commands/scripts/subagent.mjs');
const registeredWorker = require.resolve('../../commands/scripts/worker.mjs');
const registeredClock = require.resolve('./subagent-clock.mjs');
const registeredDiagnostics = require.resolve('./subagent-platform-diagnostics.mjs');
const sourceScripts = guideRuntimeScripts(new URL('../', import.meta.url));
const sourceEntry = path.join(sourceScripts, path.basename(registeredEntry));
const sourceWorker = path.join(sourceScripts, path.basename(registeredWorker));
const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const terminalPattern = /^run \S+ .*\bstate=(?:completed|failed|cancelled|unknown)\b/m;
const displayLimit = 32768;
const windows = process.platform === 'win32';
const batchObservationMs = windows ? 120000 : 5000;
const testTimeoutMs = windows ? 180000 : 35000;
const cleanupTimeoutMs = windows ? 45000 : 10000;

// This external v8 adapter owns a separate, bounded local backend process. Every
// completion uses the observed backend exit code. No model runs in these tests.
const fakeAdapter = String.raw`
import fs from 'node:fs/promises';
import readline from 'node:readline';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { watch } from 'node:fs';
const scenario = JSON.parse(await fs.readFile(process.env.FIXTURE_SCENARIO_FILE, 'utf8'));
const root = process.env.FIXTURE_RUN_DIRECTORY;
const hardStop = setTimeout(() => process.exit(3), scenario.adapterLifetimeMs ?? (process.platform === 'win32' ? 905000 : 95000));
process.stdout.on('error', () => process.exit(0));
let backend, backendExit, ready = false, finishing = false;
const closers = new Set();
const phase = (name) => fs.appendFile(root + '/phases.jsonl', JSON.stringify({ phase: name, time: Date.now() }) + '\n');
const signal = (name) => new Promise((resolve, reject) => {
  let settled = false;
  const watcher = watch(root, () => { void check(); });
  const poll = setInterval(() => { void check(); }, 25);
  poll.unref?.();
  const close = () => {
    clearInterval(poll);
    watcher.close();
    closers.delete(close);
  };
  closers.add(close);
  const settle = (fn, value) => {
    if (settled) return;
    settled = true;
    close();
    fn(value);
  };
  async function check() {
    if (settled) return;
    try { await fs.stat(root + '/' + name); settle(resolve); }
    catch (error) { if (error.code !== 'ENOENT') settle(reject, error); }
  }
  watcher.once('error', (error) => { settle(reject, error); });
  void check();
});
const emit = (event) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ protocolVersion: 8, ...event }) + '\n', (error) => error ? reject(error) : resolve());
});
const deferredDeliveries = [];
const flushDeferredDeliveries = async (defaultStatus = 'submitted', defaultCode = 'fixtureDeliveryUnknown') => {
  for (const id of deferredDeliveries.splice(0)) {
    const status = scenario.delivery ?? defaultStatus;
    await emit({ type: 'delivery', id, status,
      ...(status === 'submitted' ? {} : { code: scenario.deliveryCode ?? defaultCode, message: 'Fixture deferred delivery.' }) });
  }
};
async function finish(stopped = false) {
  if (finishing) return;
  finishing = true;
  for (const close of [...closers]) close();
  await phase('finishing');
  let backendExitCode = null;
  if (backend) {
    if (backend.connected) backend.send(stopped ? 'cancel' : 'finish');
    backendExitCode = await backendExit;
  }
  await phase('backendExited');
  const state = stopped ? 'cancelled' : scenario.state ?? 'completed';
  const finalText = scenario.secretOutput ? JSON.stringify({ serviceData: process.env.SERVICE_DATA }) : scenario.finalText ?? 'Complete final answer.';
  if (scenario.secretOutput) process.stderr.write(finalText);
  if (ready && !stopped && !scenario.skipAnswer) await emit({ type: 'answer', text: finalText });
  if (scenario.stderrAfterAnswer) {
    await new Promise((resolve) => process.stderr.write('x'.repeat(8 * 1024 * 1024 + 1), resolve));
  }
  if (ready && scenario.closingBeforeGate) await emit({ type: 'closing', reason: 'completed' });
  if (scenario.answerGate && !stopped) { await phase('answerGateWaiting'); await signal('answer'); }
  if (ready && !scenario.closingBeforeGate) await emit({ type: 'closing', reason: stopped ? 'cancelled' : 'completed' });
  if (scenario.deferDelivery === 'afterClosing') await flushDeferredDeliveries('notSubmitted', 'runClosed');
  await emit({ type: 'result', state, generationStarted: ready, backendExitCode,
    ...(scenario.resultText !== undefined ? { text: scenario.resultText } : !ready || stopped || scenario.skipAnswer ? {} : { text: finalText }),
    ...(scenario.resultDiagnostics ? { diagnostics: scenario.resultDiagnostics } : {}),
    ...(scenario.finalModel ? { model: scenario.finalModel } : {}),
    ...(state === 'completed' ? {} : { code: stopped ? 'fixtureStopped' : 'fixtureFailed' }),
    ...(stopped ? { remoteStopConfirmed: true } : {}) });
  await fs.writeFile(root + '/finished.json', JSON.stringify({ backendExitCode }));
  await phase('resultSent');
  clearTimeout(hardStop);
  process.exit(scenario.adapterExitCode ?? 0);
}
async function start(frame) {
  await phase('startReceived');
  await fs.appendFile(process.env.FIXTURE_GENERATIONS, 'generation\n');
  const environment = Object.fromEntries(['SOURCE', 'SERVICE_DATA', 'EMPTY', 'EMPTY_REFERENCE', 'ORDINARY_HOST',
    'AW_PLUGIN_CONTEXT', 'AW_SUBAGENT_TEMP_DIR'].map((key) => [key, process.env[key]]));
  const observed = { request: frame, pid: process.pid, argv: process.argv.slice(2), cwd: process.cwd(), environment };
  if ((scenario.resume && frame.resume || frame.sessionId || scenario.recovery) && !scenario.sessionAfterReady) {
    await emit({ type: 'binding', sessionId: scenario.sessionId ?? frame.sessionId ?? 'fixture-session', turnId: scenario.turnId ?? 'fixture-turn' });
    if (scenario.exitAfterSession) {
      await fs.writeFile(root + '/observed.json', JSON.stringify(observed));
      process.exit(2);
    }
  }
  if (scenario.initializationFailure) {
    await fs.writeFile(root + '/observed.json', JSON.stringify(observed));
    if (scenario.readyGate) { await phase('readyGateWaiting'); await signal('ready'); }
    await emit({ type: 'result', state: 'failed', generationStarted: false, backendExitCode: null,
      text: '', code: 'fixtureInitializationFailed', message: 'Fixture initialization failed.', ...(scenario.initialization ? { initialization: scenario.initialization } : {}), ...(scenario.diagnostics ? { diagnostics: scenario.diagnostics } : {}) });
    process.exit(0);
  }
  if (scenario.scratchText) {
    observed.scratchFile = path.join(frame.runtime.directory, 'fixture-scratch', 'raw-input.txt');
    await fs.mkdir(path.dirname(observed.scratchFile), { recursive: true });
    await fs.writeFile(observed.scratchFile, scenario.scratchText, { mode: 0o600 });
  }
  if (finishing) return;
  backend = spawn(process.execPath, ['-e', "setTimeout(()=>process.exit(4),Number(process.argv[1]));process.on('message',()=>process.exit(0));process.on('disconnect',()=>process.exit(0));process.send('ready')", String(scenario.backendLifetimeMs ?? (process.platform === 'win32' ? 900000 : 90000))],
    { env: process.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: false });
  backendExit = new Promise((resolve) => backend.once('close', resolve));
  await new Promise((resolve, reject) => {
    function cleanup() {
      backend.off('message', onReady);
      backend.off('error', onFailure);
      backend.off('exit', onFailure);
      backend.off('close', onFailure);
    }
    function onReady(message) {
      if (message !== 'ready') return;
      cleanup();
      resolve();
    }
    function onFailure(error) {
      cleanup();
      if (finishing) return resolve();
      reject(error instanceof Error ? error : new Error('Backend exited before ready'));
    }
    backend.on('message', onReady);
    backend.once('error', onFailure);
    backend.once('exit', onFailure);
    backend.once('close', onFailure);
  });
  if (finishing) return;
  observed.backendPid = backend.pid;
  await fs.writeFile(root + '/observed.json', JSON.stringify(observed));
  await phase('backendStarted');
  if (scenario.readyGate) { await phase('readyGateWaiting'); await signal('ready'); }
  if (scenario.readyDelay) await new Promise((resolve) => setTimeout(resolve, scenario.readyDelay));
  if (finishing) return;
  await emit({ type: 'ready', initialization: { environment: { status: 'available' }, capabilities: { communication: !frame.communication ? { status: 'disabled' } : scenario.communication === false ? { status: 'unsupported' } : scenario.descriptor ?? { status: 'enabled', transport: 'mcp', passiveDelivery: 'in-turn' }, resume: { status: !frame.resume ? 'disabled' : scenario.resume ? 'enabled' : 'unsupported' }, recovery: { status: scenario.recovery ? 'enabled' : 'unsupported' } } }, ...(scenario.diagnostics ? { diagnostics: scenario.diagnostics } : {}) });
  ready = true;
  await phase('readySent');
  if (scenario.sessionAfterReady && !scenario.repeatSessionOnInput) await emit({ type: 'binding', sessionId: scenario.sessionId ?? frame.sessionId ?? 'fixture-session' });
  for (const frame of scenario.initialTurnFrames ?? []) await emit(frame);
  for (const text of scenario.drafts ?? []) await emit({ type: 'draft', text });
  if (frame.communication) for (const text of scenario.messages ?? []) await emit({ type: 'message', text });
  await fs.writeFile(root + '/published.json', '{}');
  await phase('published');
  if (scenario.finishImmediately) { await finish(); return; }
  void signal('finish').then(() => finish()).catch(() => process.exit(2));
}
const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const input = lines[Symbol.asyncIterator]();
for await (const line of input) {
  const frame = JSON.parse(line);
  if (frame.type === 'recover') {
    const second = await input.next();
    if (!second.done) process.exit(2);
    await fs.appendFile(root + '/recoveries.jsonl', JSON.stringify(frame) + '\n');
    const status = frame.binding.turnId !== (scenario.recoveryTurn ?? scenario.turnId ?? 'fixture-turn') ? 'ambiguous' : scenario.recoveryStatus ?? 'recovered';
    await emit({ type: 'recovery', status, ...(status === 'recovered'
      ? { turnStatus: 'completed', text: scenario.recoveryText ?? 'Recovered exact turn.' } : { code: 'fixtureRecovery' }) });
    clearTimeout(hardStop);
    finishing = true;
    break;
  }
  if (frame.type === 'start') { void start(frame).catch(() => process.exit(2)); continue; }
  if (frame.type === 'stop') {
    void (async () => {
      if (scenario.deferDelivery === 'onStop') await flushDeferredDeliveries();
      await finish(true);
    })().catch(() => process.exit(2));
    continue;
  }
  if (frame.type === 'message') {
    await fs.appendFile(root + '/inputs.jsonl', JSON.stringify(frame) + '\n');
    if (scenario.repeatSessionOnInput) await emit({ type: 'binding', sessionId: scenario.sessionId ?? 'fixture-session' });
    for (const event of scenario.beforeDelivery ?? []) await emit(event);
    if (scenario.deferDelivery) {
      deferredDeliveries.push(frame.id);
      continue;
    }
    const status = scenario.delivery ?? 'submitted';
    await emit({ type: 'delivery', id: frame.id, status,
      ...(status === 'submitted' ? {} : { code: 'fixtureDeliveryUnknown', message: 'Fixture input submission is unknown.' }) });
    for (const event of scenario.afterDelivery ?? []) await emit(event);
    if (scenario.echo) await emit({ type: 'message', text: frame.text });
  }
}
if (!finishing) await finish(true).catch(() => {});
`;

async function eventually(read, description, milliseconds = windows ? 30000 : 5000) {
  const end = Date.now() + milliseconds;
  let latest;
  do {
    try { const value = await read(); if (value) return value; }
    catch (error) { latest = error; }
    await sleep(25);
  } while (Date.now() < end);
  throw new Error(`Timed out waiting for ${description}.`, { cause: latest });
}
const inlineBody = (output) => {
  const start = output.indexOf('\n---\n');
  return start < 0 ? undefined : output.slice(start + 5);
};
const controlLines = (output) => output.split('\n---\n', 1)[0].split('\n');
function attributes(line) {
  return Object.fromEntries([...line.matchAll(/(?:^| )([a-z_]+)=("(?:[^"\\]|\\.)*"|[^\s"]+)/g)].map(([, key, value]) =>
    [key, value.startsWith('"') ? JSON.parse(value) : value]));
}
function records(output) {
  return controlLines(output).flatMap((line) => {
    const values = attributes(line);
    if (line.startsWith('diagnostic ')) return [{ kind: 'diagnostic', text: values.message, attributes: values }];
    if (line.startsWith('event ') && values.type === 'message') return [{ kind: 'message', text: values.text, attributes: values }];
    if (line.startsWith('input ') || line.startsWith('event ') && values.type === 'delivery') {
      return [{ kind: 'input', text: values.text, attributes: values }];
    }
    return [];
  });
}
function blocks(output, kind) {
  if (kind === 'FINAL') {
    const body = inlineBody(output);
    return body === undefined ? [] : [body];
  }
  return records(output).filter((record) => record.kind === kind.toLowerCase()).map(({ text }) => text);
}
function field(output, key) {
  if (output.startsWith('{')) {
    const data = JSON.parse(output);
    return data[key] ?? data.error?.[key];
  }
  for (const line of controlLines(output)) {
    if (key === 'run') {
      const handle = /^(?:run|send|stop) (aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22})(?=\s|$)/.exec(line)?.[1];
      if (handle) return handle;
    }
    const value = attributes(line)[key];
    if (value !== undefined) return value;
  }
}
function bounded(result) {
  assert.ok(Buffer.byteLength(result.stdout) + Buffer.byteLength(result.stderr) <= displayLimit, 'Response exceeds 32768 bytes.');
}
function successful(result, command) {
  assert.equal(result.code, 0, `${command}: ${result.stdout}\n${result.stderr}`);
  const expected = { run: /^run /m, send: /^send /, wait: /^wait /m, read: /^run /, stop: /^stop / };
  if (result.stdout.startsWith('{')) assert.equal(JSON.parse(result.stdout).operation, command);
  else assert.match(result.stdout, expected[command]);
}

// Staged tests already have the materialized reader. A source-tree fixture
// copies the canonical reader into its isolated installation instead.
export async function copyRuntimeScripts(destination) {
  await fs.cp(sourceScripts, destination, { recursive: true });
  const reader = path.join(destination, 'runtime', 'native-tool-reader.mjs');
  try { await fs.access(reader); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.copyFile(new URL('../../../../packages/native-runtime/src/reader-runtime.mjs', import.meta.url), reader);
  }
}

async function fixture(t, { diagnostics = false } = {}) {
  const began = performance.now();
  const envDiagnostics = process.env.AW_SUBAGENT_COMMUNICATION_DIAGNOSTICS === '1';
  const emitDiagnostics = diagnostics || envDiagnostics;
  const phases = []; const scenarios = [];
  function phase(name, values = {}) {
    const value = { phase: name, elapsedMs: Math.round(performance.now() - began), ...values };
    phases.push(value);
    if (emitDiagnostics) t.diagnostic(`AW_SUBAGENT_PARENT_PHASE ${JSON.stringify(value)}`);
  }
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-parent-runtime-test-'));
  const temporaryRoot = path.join(directory, 'temporary');
  const workspace = path.join(directory, 'workspace 中文');
  let installed = path.join(directory, 'installed guide 中文');
  const generations = path.join(directory, 'generations.log');
  await Promise.all([fs.mkdir(temporaryRoot), fs.mkdir(workspace), fs.mkdir(installed)]);
  await copyRuntimeScripts(path.join(installed, 'scripts'));
  const assets = path.join(installed, 'assets');
  await fs.cp(path.join(sourceScripts, '../assets'), assets, { recursive: true });
  // Source runs use the same shared task instructions the build materializes.
  const taskInstructions = path.join(assets, 'task-instructions.md');
  try { await fs.access(taskInstructions); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await fs.copyFile(new URL('../../shared/task-instructions.md', import.meta.url), taskInstructions);
  }
  await fs.access(path.join(installed, 'scripts', path.relative(sourceScripts, sourceWorker)));
  const adapter = path.join(directory, 'fake-adapter.mjs');
  await fs.writeFile(adapter, fakeAdapter);
  const { env: commandHost } = await fixtureCommandHost(directory, { entrypoint: adapter });
  const clockPreload = path.join(directory, 'fixture-clock.mjs');
  await fs.copyFile(registeredClock, clockPreload);
  const diagnosticsPreload = path.join(directory, 'fixture-platform-diagnostics.mjs');
  await fs.copyFile(registeredDiagnostics, diagnosticsPreload);
  const diagnosticsArgs = process.env.AW_SUBAGENT_COMMUNICATION_DIAGNOSTICS === '1'
    ? ['--import', pathToFileURL(diagnosticsPreload).href] : [];
  const installedIdentity = { sourceId: 'fixture', sourceIdentity: 'sha256:' + 'a'.repeat(64), pluginId: 'fixture/agent-subagent',
    pluginName: 'agent-subagent', pluginVersion: '0.0.0', sourceContentDigest: 'sha256:' + 'b'.repeat(64), platform: 'codex' };
  const snapshot = { installedIdentity, resourceRoot: installed, platform: 'codex', values: {
    subagentRetentionHours: 0,
    subagentCommands: [{ key: 'fixture', ...pluginBinding }] } };
  const snapshots = { codex: snapshot };
  for (const platform of ['claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic']) {
    const value = structuredClone(snapshot);
    value.platform = value.installedIdentity.platform = platform;
    snapshots[platform] = value;
  }
  const save = () => Promise.all(Object.values(snapshots).map((value) =>
    fs.writeFile(path.join(installed, value.platform + '.json'), JSON.stringify(value))));
  await save();
  await fs.mkdir(path.join(installed, '.aw'));
  await fs.writeFile(path.join(installed, '.aw', 'command-runtime-config.mjs'), `import fs from 'node:fs/promises';
let reads = 0;
export async function readCommandRuntimeConfig({from, keys, ...extra}) {
  if (++reads !== 1 || from !== new URL('../scripts/subagent.mjs', import.meta.url).href || Object.keys(extra).length) throw new Error('Unexpected reader call');
  const expected = process.argv[2] === 'run' && !process.argv.includes('--resume') ? ['subagentCommands', 'subagentRetentionHours']
    : process.argv[2] === 'inspect' ? ['subagentCommands', 'budgetProfile', 'modelProfiles'] : ['subagentRetentionHours'];
  if (JSON.stringify(keys) !== JSON.stringify(expected)) throw new Error('Unexpected keys');
  const platform = process.env.FIXTURE_AW_PLATFORM;
  const snapshot = JSON.parse(await fs.readFile(new URL('../' + platform + '.json', import.meta.url), 'utf8'));
  snapshot.values = Object.fromEntries(keys.map((key) => [key, snapshot.values[key]]));
  return snapshot;
}
`);
  async function rotate() {
    const next = installed + '-next';
    await fs.rename(installed, next);
    installed = next;
    for (const value of Object.values(snapshots)) value.resourceRoot = installed;
    await save();
  }
  // Windows native tools need their normal host environment. Normalize names so
  // the isolated paths below replace host values without mixed-case duplicates.
  const nativeEnvironment = process.platform === 'win32'
    ? Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value])) : {};
  const environment = { ...nativeEnvironment, PATH: process.env.PATH, HOME: directory, USERPROFILE: directory, CODEX_HOME: directory,
    ...commandHost, AW_CODEX_HOME: directory, AW_CLAUDE_HOME: directory,
    TMPDIR: temporaryRoot, TMP: temporaryRoot, TEMP: temporaryRoot };
  const handles = new Set();
  let nextScenario = 0, nextClock = 0, nextExport = 0;
  function command(args, { stdin, env = {}, cwd = workspace, platform = 'codex', breakOutput = false, keepStdinOpen = false, timeout = windows ? 120000 : 35000, signal = t.signal } = {}) {
    return new Promise((resolve, reject) => {
      signal.throwIfAborted();
      const began = performance.now();
      phase('commandBegin', { operation: args[0] });
      const child = spawn(process.execPath, [...diagnosticsArgs, path.join(installed, 'scripts', path.basename(sourceEntry)), ...args], { cwd, env: { ...environment, ...env, FIXTURE_AW_PLATFORM: platform }, stdio: ['pipe', 'pipe', 'pipe'] });
      const output = [], diagnostics = [];
      const abort = () => child.kill('SIGKILL');
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeout);
      child.once('error', (error) => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(error); });
      child.stdout.on('data', (chunk) => { output.push(chunk); });
      if (breakOutput) child.stdout.destroy();
      child.stderr.on('data', (chunk) => diagnostics.push(chunk));
      child.once('close', (code) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        const stdout = Buffer.concat(output).toString('utf8');
        const handle = field(stdout, 'run');
        if (/^aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22}$/.test(handle ?? '')) handles.add(handle);
        let nativeTiming;
        const stderr = Buffer.concat(diagnostics).toString('utf8').split('\n').filter((line) => {
          if (!line.startsWith('AW_SUBAGENT_NATIVE_TIMING ')) return true;
          nativeTiming = JSON.parse(line.slice('AW_SUBAGENT_NATIVE_TIMING '.length));
          return false;
        }).join('\n');
        const response = { code, stdout, stderr, elapsedMs: Math.round(performance.now() - began) };
        phase('commandEnd', { operation: args[0], code, commandElapsedMs: response.elapsedMs, nativeTiming, state: field(stdout, 'state'), communication: field(stdout, 'communication'), errorCode: field(stderr, 'code') ?? field(stdout, 'code'), failureDiagnostics: blocks(stderr + stdout, 'DIAGNOSTIC'), timedOut });
        if (signal.aborted) { reject(signal.reason); return; }
        if (timedOut) { reject(new Error(`Fixture command timed out: ${args[0]}\n${JSON.stringify(phases)}`)); return; }
        resolve(response);
      });
      child.stdin.on('error', () => {}); if (!keepStdinOpen) child.stdin.end(stdin);
    });
  }
  async function run(scenario = {}, { platform = 'codex', runWorkspace = workspace, prompt = 'Assigned fixture task.', promptFile, extra = [], env = {}, stdin, cwd } = {}) {
    const runDirectory = path.join(directory, `scenario-${++nextScenario}`);
    const index = nextScenario;
    scenarios.push({ index, directory: runDirectory });
    await fs.mkdir(runDirectory);
    const scenarioFile = path.join(runDirectory, 'scenario.json');
    await fs.writeFile(scenarioFile, JSON.stringify(scenario));
    const input = promptFile === undefined ? ['--prompt', prompt] : ['--prompt-file', promptFile];
    const response = await command(['run', '--executor', 'fixture', '--workspace', runWorkspace, ...input, ...extra],
      { env: { ...env, FIXTURE_SCENARIO_FILE: scenarioFile, FIXTURE_RUN_DIRECTORY: runDirectory, FIXTURE_GENERATIONS: generations }, stdin, cwd, platform });
    const run = field(response.stdout, 'run');
    phase('startReturned', { scenario: index, code: response.code, state: field(response.stdout, 'state'), communication: field(response.stdout, 'communication') });
    return { ...response, run, runDirectory, scenario, showDiagnostics: extra.includes('--diagnostics'),
      env: { FIXTURE_SCENARIO_FILE: scenarioFile, FIXTURE_RUN_DIRECTORY: runDirectory, FIXTURE_GENERATIONS: generations },
      observed: () => eventually(async () => JSON.parse(await fs.readFile(path.join(runDirectory, 'observed.json'), 'utf8')), 'adapter start'),
      published: () => eventually(() => fs.stat(path.join(runDirectory, 'published.json')), 'adapter ready and messages', windows ? 120000 : 15000),
      releaseReady: async () => { phase('releaseReady', { scenario: index }); await fs.writeFile(path.join(runDirectory, 'ready'), ''); },
      finish: async () => { phase('finishRequested', { scenario: index }); await fs.writeFile(path.join(runDirectory, 'finish'), ''); },
      finished: () => eventually(() => fs.stat(path.join(runDirectory, 'finished.json')), 'adapter final and backend exit', windows ? 120000 : 15000),
      inputs: (count) => eventually(async () => {
        const entries = (await fs.readFile(path.join(runDirectory, 'inputs.jsonl'), 'utf8')).trimEnd().split('\n').map((line) => JSON.parse(line));
        return entries.length >= count && entries;
      }, 'parent input submission', batchObservationMs),
    };
  }
  async function initialized(started) {
    assert.match(started.run ?? '', /^aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22}$/, started.stdout + started.stderr);
    successful(started, 'run');
    if (started.scenario.readyGate) await started.releaseReady();
    await started.published();
    // Check the saved ready state without consuming public messages or ready.
    // Fast terminal cases retain their first original wait/result read.
    if (!started.scenario.finishImmediately) await eventually(async () => {
      return (await evidence(started.run)).snapshot.ready;
    }, 'same run reaching running state', windows ? 120000 : 15000);
    phase('pendingRunInitialized');
  }
  async function resume(previous, text, scenario = {}, { env = {}, extra = [], platform = 'codex' } = {}) {
    const runDirectory = path.join(directory, `scenario-${++nextScenario}`);
    scenarios.push({ index: nextScenario, directory: runDirectory });
    await fs.mkdir(runDirectory);
    const scenarioFile = path.join(runDirectory, 'scenario.json');
    await fs.writeFile(scenarioFile, JSON.stringify(scenario));
    const response = await command(['run', '--resume', previous.run, '--prompt', text, ...extra], {
      platform,
      env: { ...env, FIXTURE_SCENARIO_FILE: scenarioFile, FIXTURE_RUN_DIRECTORY: runDirectory, FIXTURE_GENERATIONS: generations },
    });
    return { ...response, run: previous.run, runDirectory, scenario,
      env: { FIXTURE_SCENARIO_FILE: scenarioFile, FIXTURE_RUN_DIRECTORY: runDirectory, FIXTURE_GENERATIONS: generations },
      observed: () => eventually(async () => JSON.parse(await fs.readFile(path.join(runDirectory, 'observed.json'), 'utf8')), 'resumed adapter start'),
      published: () => eventually(() => fs.stat(path.join(runDirectory, 'published.json')), 'resumed adapter ready', windows ? 120000 : 15000),
      finish: () => fs.writeFile(path.join(runDirectory, 'finish'), ''),
      releaseReady: () => fs.writeFile(path.join(runDirectory, 'ready'), ''),
    };
  }
  async function clock(roles, { stepMs, now = Date.now() } = {}) {
    const file = path.join(directory, `clock-${++nextClock}.json`);
    const origin = now; const settings = { roles, now: origin, ...(stepMs ? { stepMs } : {}) };
    async function publish(failObservation) {
      const temporary = `${file}.${randomUUID()}.tmp`;
      try {
        await fs.writeFile(temporary, JSON.stringify({ ...settings, failObservation }));
        for (let attempt = 0; ; attempt++) {
          try { await fs.rename(temporary, file); return; }
          catch (error) {
            if (!windows || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
            await sleep(20 * 2 ** attempt);
          }
        }
      } catch (error) {
        await fs.rm(temporary, { force: true }).catch(() => {});
        throw error;
      }
    }
    await publish();
    const acknowledgements = async () => Promise.all((await fs.readdir(directory)).filter((name) => name.startsWith(path.basename(file) + '.') && name.endsWith('.ack'))
      .map(async (name) => JSON.parse(await fs.readFile(path.join(directory, name), 'utf8'))));
    return { origin, environment: { NODE_OPTIONS: `--no-warnings --import=${pathToFileURL(clockPreload).href}`, FIXTURE_CLOCK_FILE: file }, acknowledgements,
      async advance(milliseconds, { failObservation } = {}) {
        settings.now += milliseconds;
        await publish(failObservation);
        if (roles.includes('worker')) await eventually(async () => (await acknowledgements()).some((value) => value.role === 'worker' && value.now === settings.now), 'worker clock acknowledgement');
        phase('simulatedClockAdvance', { simulatedElapsedMs: settings.now - origin });
      } };
  }
  async function waitTerminal(run) {
    const results = [];
    for (let index = 0; index < 20; index++) {
      const result = await command(['wait', '--run', run, '--wait-ms', '1000']);
      successful(result, 'wait'); bounded(result); results.push(result);
      if (terminalPattern.test(result.stdout)) return results;
    }
    throw new Error('Fixture run did not reach a terminal state.');
  }
  // These are this fixture's known files, not an ownership test. Read them
  // directly so readiness polling does not run native ACL checks every time.
  // Public commands still exercise the complete ownership and process boundary.
  async function evidence(run) {
    assert.ok(handles.has(run), 'Evidence must belong to a run created by this fixture.');
    const { id, key } = parseHandle(run);
    const entryDirectory = path.join(directory, '.aw-subagent', id);
    const entry = JSON.parse(await fs.readFile(path.join(entryDirectory, 'current.json'), 'utf8'));
    assert.equal(entry.key, key);
    assert.match(entry.executionId, /^[A-Za-z0-9_-]{22}$/);
    const containerDirectory = path.join(entryDirectory, 'executions');
    const executionDirectory = path.join(containerDirectory, entry.executionId);
    const read = async (name) => {
      try { return JSON.parse(await fs.readFile(path.join(executionDirectory, name), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return undefined; throw error; }
    };
    return { directory: executionDirectory, entryDirectory, containerDirectory, entry, handle: run,
      meta: await read('owner.json'), snapshot: await read('snapshot.json'), result: await read('final.json') };
  }
  async function stopped(run) {
    return eventually(async () => {
      const value = await evidence(run);
      if (!value.result || !value.meta.localTreeStopped || !value.meta.worker) return false;
      try { process.kill(value.meta.worker.pid, 0); return false; }
      catch (error) { if (error.code !== 'ESRCH') throw error; }
      return value;
    }, 'fixed terminal evidence and worker exit', windows ? 120000 : 10000);
  }
  async function exportResult(run, { target = path.join(directory, `report-${++nextExport}.txt`), showDiagnostics = false, ...options } = {}) {
    const response = await command(['read', '--run', run, '--output-file', target, ...(showDiagnostics ? ['--diagnostics'] : [])], options);
    successful(response, 'read');
    const destination = path.resolve(options.cwd ?? workspace, target);
    const bytes = await fs.readFile(destination);
    assert.equal(field(response.stdout, 'exported'), destination);
    assert.equal(Number(field(response.stdout, 'bytes')), bytes.length);
    return { ...response, report: bytes.toString('utf8'), target: destination };
  }
  t.after(async (afterContext) => {
    const cleanupSignal = AbortSignal.timeout(cleanupTimeoutMs);
    const failed = afterContext?.passed === false;
    phase('cleanupBegin', { timeoutMs: cleanupTimeoutMs });
    try {
      if (failed && !emitDiagnostics) {
        for (const value of phases) t.diagnostic(`AW_SUBAGENT_PARENT_PHASE ${JSON.stringify(value)}`);
      }
      if (failed) {
        const readPart = async (executionDirectory, name) => {
          try { return { value: JSON.parse(await fs.readFile(path.join(executionDirectory, name), 'utf8')), error: null }; }
          catch (error) { return { value: undefined, error: error?.code ?? (error instanceof SyntaxError ? 'SyntaxError' : 'readFailed') }; }
        };
        const parseFileDiagnostic = (message) => {
          if (typeof message !== 'string') return null;
          try {
            const parsed = JSON.parse(message);
            if (parsed?.operation === 'workerFile' && typeof parsed.syscall === 'string'
              && typeof parsed.source === 'string' && typeof parsed.destination === 'string') {
              return { operation: parsed.operation, syscall: parsed.syscall, source: parsed.source, destination: parsed.destination };
            }
          } catch {}
          return null;
        };
        for (const run of handles) {
          let runId;
          try { ({ id: runId } = parseHandle(run)); } catch { continue; }
          const entryDirectory = path.join(directory, '.aw-subagent', runId);
          const entry = await fs.readFile(path.join(entryDirectory, 'current.json'), 'utf8')
            .then((raw) => JSON.parse(raw)).catch(() => null);
          if (!entry?.executionId || !/^[A-Za-z0-9_-]{22}$/.test(entry.executionId)) continue;
          const executionDirectory = path.join(entryDirectory, 'executions', entry.executionId);
          const [metaPart, snapshotPart, resultPart] = await Promise.all([
            readPart(executionDirectory, 'owner.json'),
            readPart(executionDirectory, 'snapshot.json'),
            readPart(executionDirectory, 'final.json'),
          ]);
          t.diagnostic(`AW_SUBAGENT_RUN_STATE ${JSON.stringify({
            runId,
            snapshotState: snapshotPart.value?.state ?? null,
            snapshotSequence: snapshotPart.value?.sequence ?? null,
            awaitingParent: snapshotPart.value?.awaitingParent ?? null,
            lastDeliveredSeq: snapshotPart.value?.lastDeliveredSeq ?? null,
            stopRequested: metaPart.value?.stopRequested ?? null,
            localTreeStopped: metaPart.value?.localTreeStopped ?? null,
            finalState: resultPart.value?.state ?? null,
            finalCode: resultPart.value?.code ?? null,
            fileDiagnostic: parseFileDiagnostic(resultPart.value?.message),
            backendExitCode: resultPart.value?.backendExitCode ?? null,
            readErrors: {
              ...(metaPart.error && metaPart.error !== 'ENOENT' ? { owner: metaPart.error } : {}),
              ...(snapshotPart.error && snapshotPart.error !== 'ENOENT' ? { snapshot: snapshotPart.error } : {}),
              ...(resultPart.error && resultPart.error !== 'ENOENT' ? { final: resultPart.error } : {}),
            },
          })}`);
        }
      }
      if (emitDiagnostics || failed) for (const scenario of scenarios) {
        const records = await fs.readFile(path.join(scenario.directory, 'phases.jsonl'), 'utf8').catch(() => '');
        for (const line of records.trim().split('\n').filter(Boolean)) {
          let record;
          try { record = JSON.parse(line); }
          catch { record = { raw: line }; }
          t.diagnostic(`AW_SUBAGENT_ADAPTER_PHASE ${JSON.stringify({ scenario: scenario.index, ...record })}`);
        }
      }
    }
    finally {
      try {
        for (const run of handles) {
          if (cleanupSignal.aborted) throw new Error('Fixture cleanup deadline exceeded.');
          // Crash/expiry tests can already have removed the handle. A returned
          // failure is allowed; a command that cannot finish is a cleanup error.
          await command(['stop', '--run', run], { signal: cleanupSignal, timeout: cleanupTimeoutMs });
        }
      }
      finally { await fs.rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); phase('cleanupEnd'); }
    }
  }, { timeout: cleanupTimeoutMs + 5000 });
  return { directory, homeRoot: directory, temporaryRoot, workspace, environment, get installed() { return installed; }, generations, snapshot, snapshots, get config() { return path.join(installed, 'codex.json'); }, save, rotate, command, run, resume, initialized, clock, waitTerminal, evidence, stopped, exportResult, phase };
}


export { fixture, sleep, eventually, terminalPattern, windows, testTimeoutMs, blocks, field, records, bounded, successful };
