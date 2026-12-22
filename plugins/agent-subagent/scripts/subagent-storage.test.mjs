import test from 'node:test';
import { nativeTest } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { store, files, processes, setNativeStorageHost } from './fixtures/storage-runtime.mjs';

import { safeSpawn } from '../commands/scripts/runtime/platform.mjs';
import { waitRuns, readRun, stopRun } from '../commands/scripts/runtime/commands.mjs';
import { selectExecution } from '../commands/scripts/runtime/plan.mjs';
import { executionConfiguration, prepareRun, prepareResume, prepareRecover } from '../commands/scripts/runtime/runner.mjs';
import { DEFAULT_LOCAL_STOP_TIMEOUT_MS, runWorker } from '../commands/scripts/worker.mjs';

const require = createRequire(import.meta.url);
const scanEntrypoint = require.resolve('../commands/scripts/scan-expired.mjs');
const { atomicJson, readJson } = files;
const hour = 3600000;
const identity = { sourceId: 'fixture', sourceIdentity: 'sha256:' + 'a'.repeat(64), pluginId: 'fixture/agent-subagent', pluginName: 'agent-subagent',
  pluginVersion: '1.0.0', platform: 'codex', sourceContentDigest: 'sha256:' + 'b'.repeat(64) };
const absent = (target) => fs.lstat(target).then(() => false, (error) => { if (error.code === 'ENOENT') return true; throw error; });

async function temporaryHome(t) {
  const homeRoot = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-storage-'));
  t.after(() => fs.rm(homeRoot, { recursive: true, force: true }));
  return homeRoot;
}

async function contextFixture(t, retentionHours, nativeHost = false) {
  setNativeStorageHost(nativeHost);
  t.after(() => setNativeStorageHost(true));
  const homeRoot = await temporaryHome(t);
  const context = await store.storeContext({ homeRoot, retentionHours, sourceIdentity: identity });
  if (!nativeHost) context.table = [];
  return { homeRoot, context };
}

async function fixture(t, retentionHours = 24, nativeHost = false) {
  const { homeRoot, context } = await contextFixture(t, retentionHours, nativeHost);
  const run = await store.createRun(context, 'fixture', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run);
  return { homeRoot, context, run };
}

async function emptyEntry(t, retentionHours = 24) {
  const { homeRoot, context } = await contextFixture(t, retentionHours);
  const id = 'a'.repeat(11), key = 'b'.repeat(22), executionId = 'c'.repeat(22);
  const entryDirectory = path.join(context.root, id);
  const containerDirectory = path.join(entryDirectory, 'executions');
  for (const directory of [context.root, entryDirectory, containerDirectory]) await fs.mkdir(directory, { mode: 0o700 });
  await atomicJson(path.join(entryDirectory, 'current.json'), { schema: 8, id, key, name: 'fixture', owner: context.owner, installedIdentity: identity, executionId, workspace: homeRoot, executor: 'fake', createdAt: 1, updatedAt: 1 });
  return { homeRoot, context, run: { entryDirectory, containerDirectory } };
}

async function ended(run, terminalAt, worker = { pid: 2147483647, started: 'stopped-fixture' }) {
  Object.assign(run.meta, { terminalAt, worker, localTreeStopped: true });
  await atomicJson(path.join(run.directory, 'owner.json'), run.meta);
}

async function ageEntry(run, hours) {
  const time = new Date(Date.now() - hours * hour);
  await fs.utimes(path.join(run.entryDirectory, 'current.json'), time, time);
}

// Test Value Gate: a published handle must select only its current independent
// execution; real owner/ACL and process observations must protect deletion, and
// missing current content must not fall back to a prior result.
nativeTest('native fixed entry publishes executions and protects owned active processes', async (t) => {
  const f = await fixture(t, 1, true);
  assert.equal(f.context.root, path.join(f.homeRoot, '.aw-subagent'));
  const second = await store.createExecution(f.context, f.run);
  assert.notEqual(second.directory, f.run.directory);
  assert.notEqual(second.meta.token, f.run.meta.token);
  assert.equal(second.meta.terminalAt, null);
  assert.equal((await store.openRun(f.context, f.run.handle)).directory, f.run.directory);
  await atomicJson(path.join(second.directory, 'resume.json'), { sessionId: 'preserved' });
  await store.publishRun(f.context, second);
  assert.equal((await store.openRun(f.context, f.run.handle)).directory, second.directory);
  assert.equal((await store.readExecution(f.context, f.run.directory)).directory, f.run.directory);
  const owner = second.meta.owner;
  await atomicJson(path.join(second.directory, 'owner.json'), { ...second.meta, owner: { ...owner, foreign: true } });
  await assert.rejects(store.openRun(f.context, second.handle), { code: 'runUnavailable' });
  await atomicJson(path.join(second.directory, 'owner.json'), second.meta);
  await ended(f.run, Date.now() - 2 * hour, await processes.processIdentity(process.pid));
  assert.equal(await store.removeExpired(f.context, f.run), false, 'A real live process prevents expired execution deletion.');
  await ended(second, Date.now() - 2 * hour);
  assert.equal(await store.removeExpired(f.context, second), true);
  await assert.rejects(store.openRun(f.context, f.run.handle));
  assert.ok(await fs.stat(f.run.directory));
});

// Test Value Gate: current configuration, exact TTL boundaries and disabled or
// invalid settings determine logical expiry without modifying saved state.
test('expiry follows a safe current configuration snapshot and source identity', async (t) => {
  const context = { retentionHours: 24, sourceIdentity: identity };
  const at = Date.now() - 30 * hour;
  const meta = { terminalAt: at, installedIdentity: identity };
  const root = await temporaryHome(t);
  await fs.writeFile(path.join(root, 'saved-state'), JSON.stringify(meta));
  const before = await fs.readFile(path.join(root, 'saved-state'), 'utf8');
  assert.equal(store.expired(meta, at + 24 * hour - 1, context), false);
  assert.equal(store.expired(meta, at + 24 * hour, context), true);
  assert.equal(store.expired(meta, at + 30 * hour, { ...context, retentionHours: 48 }), false);
  for (const value of [0, -1, NaN, Infinity, '24', null, 0.5, Number.MAX_SAFE_INTEGER]) {
    assert.equal(store.expired(meta, Date.now(), { ...context, retentionHours: value }), false, String(value));
    await store.scanExpired({ ...context, root, retentionHours: value });
    assert.deepEqual(await fs.readdir(root), ['saved-state']);
  }
  assert.equal(store.expired(meta, Date.now(), { ...context, sourceIdentity: undefined }), false);
  assert.equal(store.expired(meta, Date.now(), { ...context, sourceIdentity: { ...identity, platform: 'claude' } }), false);
  assert.equal(store.expired(meta, Date.now(), { ...context, sourceIdentity: { ...identity, sourceIdentity: 'foreign' } }), false);
  assert.equal(store.expired(meta, Date.now(), { ...context, sourceIdentity: { ...identity, pluginVersion: '2.0.0' } }), true);
  assert.equal(await fs.readFile(path.join(root, 'saved-state'), 'utf8'), before);
});

// Test Value Gate: clearing expired execution data and clearing entry metadata
// in separate rounds protects recovery preparation and preserves unknown nodes.
test('scans separate execution deletion from strictly older empty metadata', async (t) => {
  const f = await fixture(t, 1);
  await ended(f.run, Date.now() - 2 * hour);
  await store.scanExpired({ ...f.context, sourceIdentity: { ...identity, sourceIdentity: 'foreign' } });
  assert.ok(await fs.stat(f.run.directory), 'A different source cannot delete expired content.');
  const changed = { ...f.run.meta, token: 'a'.repeat(48) };
  await atomicJson(path.join(f.run.directory, 'owner.json'), changed);
  assert.equal(await store.removeExpired(f.context, f.run), false);
  assert.ok(await fs.stat(f.run.directory), 'Changed execution evidence is retained.');
  await atomicJson(path.join(f.run.directory, 'owner.json'), f.run.meta);
  await ageEntry(f.run, 49);
  await store.scanExpired(f.context);
  assert.equal(await absent(f.run.directory), true);
  assert.ok(await fs.stat(f.run.containerDirectory));
  assert.ok(await fs.stat(path.join(f.run.entryDirectory, 'current.json')));
  await store.scanExpired(f.context);
  assert.equal(await absent(f.run.entryDirectory), true);

  for (const [ttl, interval] of [[1, 24], [12, 24], [24, 48], [48, 96]]) {
    const g = await emptyEntry(t, ttl);
    const current = path.join(g.run.entryDirectory, 'current.json');
    await fs.utimes(current, new Date(1000), new Date(1000));
    const boundary = (await fs.stat(current)).mtimeMs + interval * hour;
    const now = t.mock.method(Date, 'now', () => boundary);
    await store.scanExpired(g.context);
    assert.ok(await fs.stat(g.run.entryDirectory), `TTL ${ttl}: exact metadata boundary is retained.`);
    now.mock.restore();
    const after = t.mock.method(Date, 'now', () => boundary + 1);
    await store.scanExpired(g.context);
    assert.equal(await absent(g.run.entryDirectory), true, `TTL ${ttl}: one millisecond beyond is eligible.`);
    after.mock.restore();
  }
  const maximum = await emptyEntry(t, Math.floor(Number.MAX_SAFE_INTEGER / hour));
  await fs.utimes(path.join(maximum.run.entryDirectory, 'current.json'), new Date(0), new Date(0));
  const largestClock = t.mock.method(Date, 'now', () => Number.MAX_SAFE_INTEGER);
  await store.scanExpired(maximum.context);
  assert.ok(await fs.stat(maximum.run.entryDirectory), 'The maximum legal TTL does not overflow its doubled metadata interval.');
  largestClock.mock.restore();
  const g = await emptyEntry(t);
  await ageEntry(g.run, 49);
  await fs.writeFile(path.join(g.run.containerDirectory, 'unknown'), 'preserve');
  await store.scanExpired(g.context);
  assert.equal(await fs.readFile(path.join(g.run.containerDirectory, 'unknown'), 'utf8'), 'preserve');
});

// Test Value Gate: cleanup must not repair lost workers, delete live process
// evidence, or allow an old scanner to remove the newly published execution.
test('scans retain incomplete and active executions and bind deletion to the old directory', async (t) => {
  const f = await fixture(t, 1);
  await store.scanExpired(f.context);
  assert.equal((await readJson(path.join(f.run.directory, 'owner.json'))).terminalAt, null);
  const worker = { pid: process.pid, started: 'fixture-live-process' };
  f.context.table = [worker];
  await ended(f.run, Date.now() - 2 * hour, worker);
  await store.scanExpired(f.context);
  assert.ok(await fs.stat(f.run.directory));
  await ended(f.run, Date.now() - 2 * hour);
  const second = await store.createExecution(f.context, f.run);
  await store.publishRun(f.context, second);
  await store.scanExpired(f.context);
  assert.equal(await absent(f.run.directory), true);
  assert.equal((await store.openRun(f.context, second.handle)).directory, second.directory);
  assert.equal((await readJson(path.join(second.directory, 'owner.json'))).terminalAt, null);
});

// Test Value Gate: recovery creation and empty-container removal arbitrate
// through the real filesystem; recovery cannot recreate a removed container.
test('entry refresh and non-recursive container removal protect recovery preparation', async (t) => {
  const f = await fixture(t, 1);
  await fs.rm(f.run.directory, { recursive: true });
  await ageEntry(f.run, 49);
  const readdir = fs.readdir;
  const refreshed = t.mock.method(fs, 'readdir', async (target, ...args) => {
    const result = await readdir.call(fs, target, ...args);
    if (target === f.run.containerDirectory) await store.touchEntry(f.context, f.run);
    return result;
  });
  await store.scanExpired(f.context);
  refreshed.mock.restore();
  assert.ok(await fs.stat(f.run.containerDirectory));
  await ageEntry(f.run, 49);
  const rmdir = fs.rmdir;
  let prepared;
  const interleaved = t.mock.method(fs, 'rmdir', async (target, ...args) => {
    if (target === f.run.containerDirectory && !prepared) prepared = await store.createExecution(f.context, f.run);
    return rmdir.call(fs, target, ...args);
  });
  await store.scanExpired(f.context);
  interleaved.mock.restore();
  assert.ok(await fs.stat(prepared.directory));
  assert.ok(await fs.stat(path.join(f.run.entryDirectory, 'current.json')));
  await fs.rm(prepared.directory, { recursive: true });
  await fs.rmdir(f.run.containerDirectory);
  assert.ok(await fs.stat(path.join(f.run.entryDirectory, 'current.json')));
  assert.equal(await absent(f.run.containerDirectory), true);
  await assert.rejects(store.createExecution(f.context, f.run));
  assert.equal(await absent(f.run.containerDirectory), true);
  await store.scanExpired(f.context);
  assert.equal(await absent(f.run.entryDirectory), true, 'A later scan finishes metadata cleanup after the container is already gone.');
});

// Test Value Gate: real scanner processes must exit silently when another scan
// holds the atomic marker, then perform cleanup using the supplied snapshot.
test('independent scans use one non-blocking exclusive marker and stay silent', { timeout: 90000 }, async (t) => {
  const f = await fixture(t, 1);
  await ended(f.run, Date.now() - 2 * hour);
  const marker = path.join(f.context.root, '.scan-lock');
  await fs.mkdir(marker, { mode: 0o700 });
  const hostUrl = new URL('./fixtures/storage-runtime.mjs', import.meta.url).href;
  const launcher = path.join(f.homeRoot, 'scan-entrypoint.mjs');
  await fs.writeFile(launcher, `import { setNativeStorageHost } from ${JSON.stringify(hostUrl)};
setNativeStorageHost(false);
await import(${JSON.stringify(pathToFileURL(scanEntrypoint).href)});
`);
  const snapshot = JSON.stringify({ root: f.context.root, retentionHours: 1, sourceIdentity: identity });
  async function scan() {
    const child = spawn(process.execPath, [launcher, snapshot], { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = [];
    child.stdout.on('data', (chunk) => chunks.push(chunk));
    child.stderr.on('data', (chunk) => chunks.push(chunk));
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.equal(Buffer.concat(chunks).length, 0);
  }
  await Promise.all([scan(), scan()]);
  assert.ok(await fs.stat(f.run.directory));
  await fs.rmdir(marker);
  await scan();
  assert.equal(await absent(f.run.directory), true);
  assert.equal(await absent(marker), true);

  const gate = path.join(f.homeRoot, 'release');
  const traversalGate = path.join(f.homeRoot, 'start-traversal');
  const wrapper = path.join(f.homeRoot, 'scanner.mjs');
  await fs.writeFile(wrapper, `import fs from 'node:fs/promises';
import { store, setNativeStorageHost } from ${JSON.stringify(hostUrl)};
setNativeStorageHost(false);
const { scanExpired, storeContext } = store;
const options = JSON.parse(process.argv[2]);
async function waitFor(target) {
  const deadline = Date.now() + 60000;
  while (Date.now() < deadline && !await fs.stat(target).catch(() => null)) await new Promise((resolve) => setTimeout(resolve, 20));
}
const mkdir = fs.mkdir;
fs.mkdir = async (target, ...args) => {
  const result = await mkdir.call(fs, target, ...args);
  // Hold the winner before traversal until the other scanner has exited.
  if (target === ${JSON.stringify(marker)}) await waitFor(${JSON.stringify(traversalGate)});
  return result;
};
const readdir = fs.readdir;
fs.readdir = async (target, ...args) => {
  const result = await readdir.call(fs, target, ...args);
  if (target === options.root) {
    await fs.writeFile(${JSON.stringify(path.join(f.homeRoot, 'entered-'))} + process.pid, '');
    process.send({ type: 'entered' });
    await waitFor(${JSON.stringify(gate)});
  }
  return result;
};
await scanExpired({ ...await storeContext(options), table: [] });
process.disconnect();
`);
  const children = Array.from({ length: 2 }, () => spawn(process.execPath, [wrapper, snapshot], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }));
  let entered;
  const ready = new Promise((resolve) => { entered = resolve; });
  for (const child of children) child.once('message', entered);
  const finished = children.map(async (child) => {
    const output = [];
    child.stdout.on('data', (chunk) => output.push(chunk));
    child.stderr.on('data', (chunk) => output.push(chunk));
    const [code] = await once(child, 'close');
    assert.equal(code, 0);
    assert.equal(Buffer.concat(output).length, 0);
  });
  const release = () => Promise.all([gate, traversalGate].map((target) => fs.writeFile(target, '')));
  t.after(async () => {
    await release().catch(() => {});
    for (const child of children) child.kill();
    await Promise.allSettled(finished);
  });
  try {
    await Promise.race(finished);
    assert.equal((await fs.readdir(f.homeRoot)).filter((name) => name.startsWith('entered-')).length, 0, 'The losing scanner can exit before the winner is ready.');
    await fs.writeFile(traversalGate, '');
    assert.deepEqual(await Promise.race([ready, Promise.all(finished).then(() => { throw new Error('No scanner entered traversal.'); })]), { type: 'entered' });
    assert.equal((await fs.readdir(f.homeRoot)).filter((name) => name.startsWith('entered-')).length, 1, 'Only one simultaneous scanner enters traversal.');
    assert.ok(await fs.stat(marker), 'The scanner that entered is still running.');
  } finally {
    await release();
    await Promise.allSettled(finished);
  }
  await Promise.all(finished);
  assert.equal(await absent(marker), true);
});

// Test Value Gate: legal high-escape message bodies must survive real queue
// reads even when their encoded JSON exceeds the former 64 KiB container.
test('queue reads accept 256 KiB containers and reject one byte beyond', async (t) => {
  const run = { directory: await temporaryHome(t) };
  await fs.mkdir(path.join(run.directory, 'events'));
  const record = { text: '\u0001'.repeat(24576) };
  await fs.writeFile(path.join(run.directory, 'events', 'message.json'), JSON.stringify(record));
  assert.deepEqual(await store.readRecord(run, 'events', 'message.json'), record);
  await fs.writeFile(path.join(run.directory, 'events', 'large.json'), ' '.repeat(262145));
  await assert.rejects(store.readRecord(run, 'events', 'large.json'), { code: 'inputTooLarge' });
});

test('publishes v8 run metadata and defaults to 72-hour retention', async (t) => {
  const { homeRoot, context } = await contextFixture(t);
  assert.equal(context.retentionHours, 72);
  const run = await store.createRun(context, 'fixture', homeRoot, identity, { executor: 'fake', model: 'fixture-model' });
  await store.publishRun(context, run);
  assert.match(run.handle, /^aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22}$/);
  assert.throws(() => store.parseHandle(run.handle.replace('aw8-', 'aw6-')), { code: 'runUnavailable' });
  const current = await readJson(path.join(run.entryDirectory, 'current.json'));
  assert.deepEqual({ schema: current.schema, workspace: current.workspace, executor: current.executor, model: current.model },
    { schema: 8, workspace: homeRoot, executor: 'fake', model: 'fixture-model' });
  assert.ok(current.createdAt <= current.updatedAt);
  assert.equal(await absent(path.join(run.directory, 'observed.json')), true);
});

const adapterSource = String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
const version = 8;
const send = (type, fields = {}) => new Promise((resolve, reject) => process.stdout.write(
  JSON.stringify({ protocolVersion: version, type, ...fields }) + '\n', (error) => error ? reject(error) : resolve()));
for await (const line of readline.createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === 'recover') {
    if (frame.binding.sessionId !== 'fixture-session' || frame.binding.turnId !== 'fixture-turn') process.exit(3);
    await send('recovery', { status: 'recovered', turnStatus: 'completed', text: '回拉完成' });
    break;
  }
  if (frame.type !== 'start' || frame.communication || frame.runtime.communication) process.exit(4);
  const mode = process.env.FIXTURE_MODE;
  const prefix = 'credential-fixture';
  const suffix = '-across-boundary';
  await send('binding', { sessionId: 'fixture-session' });
  await send('ready', { initialization: { environment: { status: 'available' }, capabilities: {
    communication: { status: 'disabled' }, resume: { status: frame.resume ? 'enabled' : 'disabled' },
    recovery: { status: 'enabled' },
  } } });
  await send('binding', { turnId: 'fixture-turn', turnBaseline: 0 });
  await send('draft', { text: '进行中 ' + prefix });
  await send('draft', { text: '草稿 ' + prefix + suffix });
  if (mode !== 'lost' && mode !== 'fallback') await send('answer', { text: '答案 ' + prefix + suffix, turnId: 'fixture-turn' });
  const release = path.join(frame.workspace, 'release');
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !await fs.stat(release).catch(() => null)) await new Promise((resolve) => setTimeout(resolve, 15));
  if (mode === 'lost' || mode === 'lost-after-answer') process.exit(0);
  if (mode === 'stderr') await new Promise((resolve) => process.stderr.write(Buffer.alloc(8 * 1024 * 1024 + 1, 46), resolve));
  if (mode === 'scratch') await fs.writeFile(path.join(path.dirname(frame.runtime.directory), 'bridge'), 'invalid scratch node');
  await send('closing', { reason: 'completed' });
  await send('result', { state: 'completed', generationStarted: true, backendExitCode: 0,
    ...(mode === 'fallback' ? { text: '答案 ' + prefix + suffix } : {}),
    ...(mode === 'invalid-final' ? { message: 'x'.repeat(4096) } : {}) });
  if (mode === 'timeout') await new Promise((resolve) => setTimeout(resolve, 60000));
  process.exit(mode === 'nonzero' ? 12 : 0);
}
`;

async function installWorkerFixture(t, { localStopTimeoutMs } = {}) {
  const homeRoot = await temporaryHome(t);
  const runtime = path.join(homeRoot, 'runtime');
  const workspace = path.join(homeRoot, 'work');
  const adapter = path.join(runtime, 'scripts', 'adapters', 'codex-v8.mjs');
  await Promise.all([path.dirname(adapter), path.join(runtime, 'assets'), workspace].map((dir) => fs.mkdir(dir, { recursive: true })));
  await fs.writeFile(adapter, adapterSource);
  const worker = path.join(runtime, 'scripts', 'worker.mjs');
  const workerModule = new URL('../commands/scripts/worker.mjs', import.meta.url).href;
  const workerOptions = localStopTimeoutMs === undefined ? '' : `, { localStopTimeoutMs: ${JSON.stringify(localStopTimeoutMs)} }`;
  await fs.writeFile(worker, `import { runWorker } from ${JSON.stringify(workerModule)};
process.umask(0o077);
await runWorker(process.argv[3]${workerOptions});
`);
  await fs.writeFile(path.join(runtime, 'assets', 'task-instructions.md'), 'Fixture instructions.');
  const runtimeSnapshot = { resourceRoot: runtime, installedIdentity: identity, values: { subagentCommands: [
    { key: 'fixture', adapter: 'codex', resume: false }, { key: 'blocked', adapter: 'codex', communication: false },
    { key: 'resumable', adapter: 'codex', args: ['preserved'] },
  ] } };
  const context = await store.storeContext({ homeRoot, sourceIdentity: identity });
  return { context, workspace, runtimeSnapshot, worker, adapter };
}

async function waitForText(target, expected) {
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    const current = await fs.readFile(target, 'utf8').catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (current === expected) return current;
    await store.delay(25);
  }
  assert.equal(await fs.readFile(target, 'utf8').catch(() => null), expected, path.basename(target));
}

const adapterSecret = 'credential-fixture-across-boundary';

async function launchFixture(t, setup, mode) {
  const { context, workspace, runtimeSnapshot, worker } = setup;
  const selected = selectExecution(runtimeSnapshot, { executor: 'fixture' });
  const outputFile = path.join(workspace, 'mirror.md');
  const prepared = await prepareRun(selected, { prompt: 'task', workspace, outputFile, noInteractive: true }, {
    environment: { ...process.env, FIXTURE_MODE: mode, FIXTURE_SECRET: adapterSecret,
      ...(mode === 'invalid-final' ? { FIXTURE_SECRET_SHORT: 'x' } : {}) },
  });
  const run = await store.createRun(context, 'fixture', workspace, identity,
    { ...selected.execution, communication: prepared.request.communication });
  await atomicJson(path.join(run.directory, 'execution.json'), executionConfiguration(prepared));
  await atomicJson(path.join(run.directory, 'launch.json'), {
    request: prepared.request, executable: prepared.executable, environment: prepared.environment, secretValues: prepared.secretValues,
    resourceRoot: selected.resourceRoot, adapter: selected.executor.adapter, outputFile: prepared.outputFile,
  });
  await store.publishRun(context, run);
  if (mode === 'mirror') await fs.writeFile(outputFile, 'separately created');
  const child = await safeSpawn(process.execPath, [worker, '--directory', run.directory], {
    cwd: workspace, detached: true, stdio: 'ignore', env: { ...prepared.environment, AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
  });
  const exited = once(child, 'exit');
  exited.catch(() => {});
  const release = () => fs.writeFile(path.join(workspace, 'release'), '');
  t.after(async () => {
    await release().catch(() => {});
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited.catch(() => {});
  });
  run.meta.worker = await child.identityReady;
  assert.ok(run.meta.worker);
  await atomicJson(path.join(run.directory, 'owner.json'), run.meta);
  return { run, child, exited, outputFile, release };
}

// The real worker must publish full redacted files while the adapter is still
// blocked at its pre-closing barrier.
nativeTest('worker publishes redacted draft and answer before adapter closing', { timeout: 15000 }, async (t) => {
  const setup = await installWorkerFixture(t);
  const { run, exited, outputFile, release } = await launchFixture(t, setup, 'normal');
  await waitForText(path.join(run.directory, 'draft.md'), '草稿 [redacted]');
  await waitForText(path.join(run.directory, 'answer.md'), '答案 [redacted]');
  await waitForText(outputFile, '答案 [redacted]');
  assert.equal(await absent(path.join(run.directory, 'final.json')), true);
  assert.deepEqual(await store.readExecutionBinding(run), { sessionId: 'fixture-session', turnId: 'fixture-turn', turnBaseline: 0, recoverable: true });
  assert.equal(await absent(path.join(run.directory, 'bridge')), true);
  assert.equal(await absent(path.join(run.directory, 'events')), true);
  await release();
  assert.deepEqual(await exited, [0, null]);
  const observed = await store.observeRun(setup.context, await store.openRun(setup.context, run.handle));
  assert.equal(observed.result.state, 'completed');
  assert.equal(observed.result.answerKind, 'complete');
  assert.equal(observed.result.localTreeStopped, true);
  assert.equal(observed.result.mirrorOutputWritten, true);
  assert.equal(Object.hasOwn(observed.result, 'text'), false);
});

nativeTest('runner applies communication defaults independently to run and resume and prepares read-only recovery', async (t) => {
  const { workspace, runtimeSnapshot, adapter } = await installWorkerFixture(t);
  const selected = selectExecution(runtimeSnapshot, { executor: 'resumable', model: 'fixture-model' });
  assert.equal(selected.entrypoint, adapter);
  const request = { prompt: 'first task', workspace, outputFile: './mirror.md' };
  const options = { callerCwd: workspace, runtimeSnapshot };
  const prepared = await prepareRun(selected, request, options);
  assert.equal(prepared.request.communication, true);
  assert.equal(prepared.outputFile, path.join(workspace, 'mirror.md'));
  assert.equal(Object.hasOwn(prepared.request, 'outputFile'), false);
  const optedOut = await prepareRun(selected, { ...request, noInteractive: true }, options);
  assert.equal(optedOut.request.communication, false);
  const disabled = selectExecution(runtimeSnapshot, { executor: 'blocked' });
  assert.equal((await prepareRun(disabled, request, options)).request.communication, false);
  await fs.writeFile(prepared.outputFile, 'untouched');
  await assert.rejects(prepareRun(selected, request, options), { code: 'outputFileExists' });
  assert.equal(await fs.readFile(prepared.outputFile, 'utf8'), 'untouched');

  const frozen = executionConfiguration(optedOut);
  const resumed = await prepareResume(frozen, 'second task', 'fixture-session', options);
  assert.equal(resumed.request.prompt, 'second task');
  assert.equal(resumed.request.sessionId, 'fixture-session');
  assert.equal(resumed.request.communication, true);
  assert.equal((await prepareResume(frozen, 'second task', 'fixture-session', { ...options, noInteractive: true })).request.communication, false);
  assert.deepEqual(resumed.request.args, ['preserved']);
  assert.equal(Object.hasOwn(resumed, 'outputFile'), false);
  const binding = { sessionId: 'fixture-session', turnId: 'fixture-turn', recoverable: true };
  const recovered = await prepareRecover(frozen, binding, options);
  assert.equal(recovered.timeoutMs, 15000);
  assert.deepEqual(recovered.request, { protocolVersion: 8, type: 'recover', executor: 'resumable', workspace, args: ['preserved'],
    codex: { cliSource: 'auto', bypassHookTrust: false }, binding: { sessionId: 'fixture-session', turnId: 'fixture-turn' } });
  assert.deepEqual((await prepareRecover(selected, binding, { ...options, workspace })).request, recovered.request);
  await assert.rejects(prepareRecover(frozen, { ...binding, recoverable: false }, options), { code: 'recoveryUnsupported' });
  await assert.rejects(prepareRecover(frozen, { recoverable: true }, options), { code: 'recoveryNotFound' });
  const child = spawn(recovered.executable.command, [recovered.executable.entrypoint], {
    cwd: workspace, env: recovered.environment, stdio: ['pipe', 'pipe', 'ignore'], timeout: recovered.timeoutMs,
  });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk));
  child.stdin.end(JSON.stringify(recovered.request) + '\n');
  assert.deepEqual(await once(child, 'close'), [0, null]);
  assert.deepEqual(JSON.parse(Buffer.concat(output)), { protocolVersion: 8, type: 'recovery',
    status: 'recovered', turnStatus: 'completed', text: '回拉完成' });
});

nativeTest('worker keeps the complete answer through independent close failures', { timeout: 35000 }, async (t) => {
  assert.equal(DEFAULT_LOCAL_STOP_TIMEOUT_MS, 30_000);
  await assert.rejects(() => runWorker('/nonexistent', { localStopTimeoutMs: 2_147_483_648 }), RangeError);
  const cases = [
    ['stderr', 'diagnosticLimitExceeded'], ['nonzero', 'adapterExitNonzero'], ['timeout', 'localStopTimeout'],
    ['scratch', 'scratchCleanupFailed'], ['invalid-final', 'adapterResultInvalid'], ['mirror', 'mirrorOutputFailed'],
    ['fallback', undefined],
  ];
  await Promise.all(cases.map(([mode, code]) => t.test(mode, mode === 'timeout' ? { timeout: 15000 } : {}, async (sub) => {
    const setup = await installWorkerFixture(sub, mode === 'timeout' ? { localStopTimeoutMs: 500 } : undefined);
    const { run, exited, outputFile, release } = await launchFixture(sub, setup, mode);
    await waitForText(path.join(run.directory, 'draft.md'), '草稿 [redacted]');
    const answerPath = path.join(run.directory, 'answer.md');
    if (mode !== 'fallback') await waitForText(answerPath, '答案 [redacted]');
    else assert.equal(await absent(answerPath), true);
    const releasedAt = performance.now();
    await release();
    assert.deepEqual(await exited, [0, null]);
    if (mode === 'timeout') assert.ok(performance.now() - releasedAt < 15000);
    assert.equal(await fs.readFile(answerPath, 'utf8'), '答案 [redacted]');
    const observed = await store.observeRun(setup.context, await store.openRun(setup.context, run.handle));
    const { result, answer } = observed;
    assert.equal(result.state, ['fallback', 'mirror'].includes(mode) ? 'completed' : 'unknown');
    assert.equal(result.answerKind, 'complete');
    assert.equal(result.answerBytes, Buffer.byteLength('答案 [redacted]'));
    assert.equal(result.localTreeStopped, true);
    assert.equal(result.code, mode === 'mirror' ? undefined : code);
    assert.equal(Object.hasOwn(result, 'text'), false);
    assert.deepEqual(answer, { path: answerPath, kind: 'complete', source: 'live', bytes: result.answerBytes });
    if (mode === 'mirror') {
      assert.equal(result.mirrorOutputWritten, false);
      assert.ok(result.diagnostics.some((entry) => entry.code === code));
      assert.equal(await fs.readFile(outputFile, 'utf8'), 'separately created');
    }
  })));
});

nativeTest('lost worker keeps the draft and offline recovery cannot replace a live answer', { timeout: 15000 }, async (t) => {
  const setup = await installWorkerFixture(t);
  const { run, child, exited, release } = await launchFixture(t, setup, 'lost');
  await waitForText(path.join(run.directory, 'draft.md'), '草稿 [redacted]');
  const recover = { protocolVersion: 8, type: 'recovery', status: 'recovered', turnStatus: 'completed',
    text: '回拉 ' + adapterSecret };
  await assert.rejects(store.saveRecovery(setup.context, run, recover), { code: 'recoveryWorkerAlive' });
  assert.equal(await absent(path.join(run.directory, 'recovery.json')), true);
  child.kill('SIGKILL');
  await exited;
  await release();
  const opened = await store.openRun(setup.context, run.handle);
  const observed = await store.observeRun(setup.context, opened);
  assert.equal(observed.result.state, 'unknown');
  assert.equal(observed.result.code, 'workerLost');
  assert.equal(observed.result.answerKind, 'draft');
  assert.equal(observed.result.answerBytes, Buffer.byteLength('草稿 [redacted]'));
  assert.equal(observed.result.localTreeStopped, false);
  assert.equal(await fs.readFile(observed.answer.path, 'utf8'), '草稿 [redacted]');

  const recovery = await store.saveRecovery(setup.context, opened, recover, { secretValues: [adapterSecret] });
  assert.deepEqual(recovery, { kind: 'complete', source: 'recovered', bytes: Buffer.byteLength('回拉 [redacted]'),
    path: path.join(run.directory, 'recovered.md') });
  assert.equal(await fs.readFile(recovery.path, 'utf8'), '回拉 [redacted]');
  const receipt = await store.readExecutionRecovery(opened);
  assert.equal(receipt.turnId, 'fixture-turn');
  assert.equal(receipt.turnStatus, 'completed');
  assert.equal(receipt.bytes, recovery.bytes);
  assert.deepEqual(await store.saveRecovery(setup.context, opened, { ...recover, text: 'different' }), recovery);
  assert.equal(await fs.readFile(recovery.path, 'utf8'), '回拉 [redacted]');
  await files.atomicText(path.join(run.directory, 'answer.md'), '本地已完成');
  const liveAnswer = await store.saveRecovery(setup.context, opened, recover);
  assert.equal(liveAnswer.source, 'live');
  assert.equal(await fs.readFile(liveAnswer.path, 'utf8'), '本地已完成');
  assert.equal((await readJson(path.join(run.directory, 'owner.json'))).localTreeStopped, false);
});

test('lists owned workspace runs and rereads append-only events using a cursor', async (t) => {
  const { homeRoot, context } = await contextFixture(t);
  const otherWorkspace = path.join(homeRoot, 'other');
  await fs.mkdir(otherWorkspace);
  const create = async (name, workspace, installedIdentity = identity) => {
    const run = await store.createRun(context, name, workspace, installedIdentity, { executor: 'fake', communication: true });
    await store.publishRun(context, run);
    return run;
  };
  const first = await create('first', homeRoot);
  const second = await create('second', homeRoot);
  const other = await create('other', otherWorkspace);
  const foreign = await create('foreign', homeRoot, { ...identity, sourceIdentity: 'foreign' });
  const alternatePlatform = await create('platform', homeRoot, { ...identity, platform: 'claude' });
  const corrupt = await create('corrupt', homeRoot);
  await atomicJson(path.join(corrupt.entryDirectory, 'current.json'), { schema: 8 });
  const base = Math.max(first.meta.createdAt, second.meta.createdAt, other.meta.createdAt);
  for (const [run, offset] of [[first, 100], [second, 200], [other, 300]]) {
    const target = path.join(run.entryDirectory, 'current.json');
    const entry = await readJson(target);
    await atomicJson(target, { ...entry, updatedAt: base + offset });
  }
  await files.atomicText(path.join(second.directory, 'draft.md'), '草稿');
  assert.deepEqual((await store.listRuns(context, { workspace: homeRoot })).map(({ handle }) => handle), [second.handle, first.handle]);
  const resumed = await store.createExecution(context, second, { communication: false });
  await store.publishRun(context, resumed);
  const historical = await store.openRun(context, second.handle, { executionId: second.meta.executionId });
  assert.equal(historical.directory, second.directory);
  assert.equal((await store.readExecutionAnswer(historical)).bytes, 6);
  const current = await store.openRun(context, second.handle);
  assert.equal(current.directory, resumed.directory);
  await atomicJson(path.join(second.entryDirectory, 'current.json'), {
    ...(await readJson(path.join(second.entryDirectory, 'current.json'))),
    executionId: second.meta.executionId,
    updatedAt: base + 200,
  });
  const runs = await store.listRuns(context, { allWorkspaces: true, state: 'starting', limit: 2 });
  assert.deepEqual(runs.map(({ handle }) => handle), [other.handle, second.handle]);
  assert.deepEqual(runs[1], { ...runs[1], answerKind: 'draft', answerBytes: 6, source: 'live', answerPath: path.join(second.directory, 'draft.md') });
  assert.ok(await fs.stat(foreign.directory));
  assert.ok(await fs.stat(alternatePlatform.directory));

  const events = path.join(second.directory, 'events');
  for (const seq of [1, 2]) await atomicJson(path.join(events, String(seq).padStart(16, '0') + '-' + '1'.repeat(16) + '.json'),
    { type: 'message', text: String(seq) });
  const expected = [{ seq: 2, type: 'message', text: '2' }];
  assert.deepEqual(await store.readEvents(second, { sinceSeq: 1 }), expected);
  assert.deepEqual(await store.readEvents(second, { sinceSeq: 1 }), expected);
  assert.equal((await fs.readdir(events)).length, 2);
});

test('UTF-8 byte slices back up to character boundaries and exclusive exports preserve existing files', async (t) => {
  const { homeRoot } = await contextFixture(t);
  const target = path.join(homeRoot, 'result.md');
  await files.writeExclusiveText(target, 'A中😀收');
  if (process.platform !== 'win32') assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
  await assert.rejects(files.writeExclusiveText(target, 'replacement'), { code: 'outputFileExists' });
  assert.deepEqual(await files.readUtf8Slice(target, 0, 3),
    { text: 'A', offset: 0, endOffset: 1, nextOffset: 1, totalBytes: 11, eof: false });
  assert.deepEqual(await files.readUtf8Slice(target, 1, 6),
    { text: '中', offset: 1, endOffset: 4, nextOffset: 4, totalBytes: 11, eof: false });
  assert.deepEqual(await files.readUtf8Slice(target, 4, 7),
    { text: '😀收', offset: 4, endOffset: 11, nextOffset: 11, totalBytes: 11, eof: true });
  for (const offset of [2, 3, 5, 6, 7, 12]) await assert.rejects(files.readUtf8Slice(target, offset, 5), { code: 'offsetInvalid' });
  await assert.rejects(files.readUtf8Slice(target, 1, 2), { code: 'limitInvalid' });
  assert.equal(await fs.readFile(target, 'utf8'), 'A中😀收');
});

nativeTest('an abrupt worker exit keeps an answer already published before closing', { timeout: 15000 }, async (t) => {
  const setup = await installWorkerFixture(t);
  const { run, child, exited, release } = await launchFixture(t, setup, 'lost-after-answer');
  await waitForText(path.join(run.directory, 'answer.md'), '答案 [redacted]');
  assert.equal(await absent(path.join(run.directory, 'final.json')), true);
  child.kill('SIGKILL');
  await exited;
  await release();
  const observed = await store.observeRun(setup.context, await store.openRun(setup.context, run.handle));
  assert.deepEqual({ state: observed.result.state, code: observed.result.code, answerKind: observed.result.answerKind,
    localTreeStopped: observed.result.localTreeStopped }, { state: 'unknown', code: 'workerLost', answerKind: 'complete', localTreeStopped: false });
  assert.equal(await fs.readFile(observed.answer.path, 'utf8'), '答案 [redacted]');
});

// Test Value Gate: old entries from other workspaces must not crowd a newly
// published local run out of the bounded ownership verification.
test('list chooses recently published entries before the 256-candidate cap', async (t) => {
  const { homeRoot, context } = await contextFixture(t, 0);
  const runs = new Map();
  for (let offset = 0; offset < 260; offset += 10) {
    await Promise.all(Array.from({ length: 10 }, async (_, index) => {
      const workspace = path.join(homeRoot, `workspace-${offset + index}`);
      await fs.mkdir(workspace);
      const run = await store.createRun(context, 'fixture', workspace, identity, { executor: 'fake' });
      await store.publishRun(context, run);
      await ageEntry(run, 24);
      runs.set(path.basename(run.entryDirectory), run);
    }));
  }
  // Pick a run past the cap in the filesystem order, then make its current
  // pointer newer than every other entry.
  const ids = await fs.readdir(context.root);
  const recent = runs.get(ids.at(-1));
  const now = new Date();
  await fs.utimes(path.join(recent.entryDirectory, 'current.json'), now, now);
  const listed = await store.listRuns(context, { workspace: recent.meta.workspace });
  assert.deepEqual(listed.map(({ handle }) => handle), [recent.handle]);

  // A long-running entry started earliest but finished last updates its entry
  // directory activity time and survives the 256-candidate cap.
  const sameWorkspace = path.join(homeRoot, 'shared-workspace');
  await fs.mkdir(sameWorkspace);
  const earliest = await store.createRun(context, 'earliest-completed', sameWorkspace, identity, { executor: 'fake' });
  await store.publishRun(context, earliest);
  await ageEntry(earliest, 48);
  earliest.meta.terminalAt = Date.now();
  earliest.meta.localTreeStopped = true;
  await files.atomicJson(path.join(earliest.directory, 'owner.json'), earliest.meta);
  await files.atomicJson(path.join(earliest.directory, 'final.json'), {
    schema: store.RUN_SCHEMA, state: 'completed', answerKind: 'complete', answerBytes: 2,
    generationStarted: true, backendExitCode: 0, localTreeStopped: true,
  });
  await files.atomicText(path.join(earliest.directory, 'answer.md'), 'ok');
  const finishedAt = new Date(Date.now() + 5000);
  await fs.utimes(earliest.entryDirectory, finishedAt, finishedAt);
  const completedOnly = await store.listRuns(context, { workspace: sameWorkspace, state: 'completed', limit: 1 });
  assert.deepEqual(completedOnly.map(({ handle }) => handle), [earliest.handle]);
});

// Test Value Gate: updateOwnedText writes through a verified open file descriptor
// so a foreign file atomically replaced onto owner.path is never overwritten.
test('updateOwnedText preserves a foreign file replaced at the same path', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-owned-mirror-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const target = path.join(directory, 'mirror.md');
  const owner = await files.writeExclusiveText(target, 'Turn 1');
  await files.updateOwnedText(owner, 'Turn 2');
  assert.equal(await fs.readFile(target, 'utf8'), 'Turn 2');
  const replacement = path.join(directory, 'foreign.tmp');
  await fs.writeFile(replacement, 'User edited atomically', { mode: 0o600 });
  await fs.rename(replacement, target);
  await assert.rejects(files.updateOwnedText(owner, 'Turn 3'), { code: 'outputFileChanged' });
  assert.equal(await fs.readFile(target, 'utf8'), 'User edited atomically');
});

// Test Value Gate: recovery cannot safely redact text from an old credential
// environment after rotation. Resume may submit a new turn with fresh values.
test('saved execution rejects credential rotation only for recovery', async (t) => {
  const { workspace, runtimeSnapshot } = await installWorkerFixture(t);
  const original = 'synthetic-original-credential';
  const rotated = 'synthetic-rotated-credential';
  const executor = runtimeSnapshot.values.subagentCommands.find(({ key }) => key === 'resumable');
  executor.envFrom = { SERVICE_DATA: 'SOURCE' };
  const selected = selectExecution(runtimeSnapshot, { executor: 'resumable' });
  const options = { runtimeSnapshot, environment: { SOURCE: original } };
  const prepared = await prepareRun(selected, { prompt: 'Original task.', workspace }, options);
  const file = path.join(workspace, 'execution.json');
  await fs.writeFile(file, JSON.stringify(executionConfiguration(prepared)));
  const savedText = await fs.readFile(file, 'utf8');
  const configuration = JSON.parse(savedText);
  assert.ok(!savedText.includes(original));
  assert.ok(!Object.hasOwn(configuration, 'environment'));

  const binding = { sessionId: 'session-fixture', turnId: 'turn-fixture', recoverable: true };
  assert.deepEqual((await prepareRecover(configuration, binding, options)).secretValues, [original]);
  const changed = { ...options, environment: { SOURCE: rotated } };
  await assert.rejects(prepareRecover(configuration, binding, changed), { code: 'recoveryFailed' });
  assert.equal((await prepareResume(configuration, 'Next turn.', binding.sessionId, changed)).environment.SERVICE_DATA, rotated);
  await assert.rejects(prepareRecover({ ...configuration, redactionDigest: null }, binding, options), { code: 'recoveryFailed' });
  delete configuration.redactionDigest;
  await assert.rejects(prepareRecover(configuration, binding, options), { code: 'recoveryFailed' });

  // Inherited credential-named environment variables (e.g. SERVICE_AUTH) share
  // the exact redaction needle set and also fail closed on rotation.
  delete executor.envFrom;
  const inheritedSelected = selectExecution(runtimeSnapshot, { executor: 'resumable' });
  const inheritedOptions = { runtimeSnapshot, environment: { SERVICE_AUTH: original } };
  const inheritedPrepared = await prepareRun(inheritedSelected, { prompt: 'Inherited task.', workspace }, inheritedOptions);
  const inheritedConfig = executionConfiguration(inheritedPrepared);
  assert.ok(inheritedConfig.redactionDigest);
  assert.ok(!JSON.stringify(inheritedConfig).includes(original));
  await prepareRecover(inheritedConfig, binding, inheritedOptions);
  await assert.rejects(
    prepareRecover(inheritedConfig, binding, { runtimeSnapshot, environment: { SERVICE_AUTH: rotated } }),
    { code: 'recoveryFailed' },
  );
  await assert.rejects(
    prepareRecover(inheritedConfig, binding, { runtimeSnapshot, environment: {} }),
    { code: 'recoveryFailed' },
  );
});

// Test Value Gate: exercise bytes that would create a CLI flag and confirm
// the generator accepts the first usable ID for both supported lengths.
test('opaque IDs skip every leading dash and accept the first usable ID', () => {
  for (const [byteLength, expected] of [[8, 'AAAAAAAAAAA'], [16, 'AAAAAAAAAAAAAAAAAAAAAA']]) {
    const firstBytes = [0xf8, 0xfb, 0x00];
    const id = store.generateOpaqueId(byteLength, (length) => {
      assert.equal(length, byteLength);
      assert.ok(firstBytes.length > 0, 'The first usable candidate should be accepted.');
      const bytes = Buffer.alloc(length);
      bytes[0] = firstBytes.shift();
      return bytes;
    });
    assert.equal(id, expected);
  }
});

// Test Value Gate: real store IDs retain their format and can be passed as
// separate CLI argument values without being mistaken for flags.
test('stored run and execution IDs can be passed to --execution', async (t) => {
  const { context, run } = await fixture(t);
  const resumed = await store.createExecution(context, run);
  assert.equal(resumed.meta.id, run.meta.id);
  for (const [id, length] of [[run.meta.id, 11], [run.meta.executionId, 22], [resumed.meta.executionId, 22]]) {
    assert.match(id[0], /^[A-Za-z0-9_]$/);
    assert.match(id, /^[A-Za-z0-9_-]+$/);
    assert.equal(id.length, length);
    assert.equal(parseArgs({ args: ['--execution', id], options: { execution: { type: 'string' } } }).values.execution, id);
  }
});

// Test Value Gate: a running worker unlinks answer.md/draft.md when a new turn
// supersedes a previous one; concurrent wait/observe reads must treat a vanished
// or recreated private file safely without weakening symlink, mode, or EACCES checks.
test('concurrent turn invalidation during privateFile verification does not fail waitRuns or weaken security checks', async (t) => {
  const { context, run } = await fixture(t);
  run.meta.worker = { pid: process.pid, started: process.platform === 'win32' ? '1' : 'fixture-worker' };
  context.table = undefined;
  await atomicJson(path.join(run.directory, 'owner.json'), run.meta);
  await atomicJson(path.join(run.directory, 'snapshot.json'), { ...run.snapshot, state: 'running', ready: true, sequence: 2 });
  const answerPath = path.join(run.directory, 'answer.md');
  const draftPath = path.join(run.directory, 'draft.md');
  const origLstat = fs.lstat.bind(fs);

  // 1. answer.md unlinked right between privateFile's lstat and verifyPrivatePath's checkedPathChain -> waitRuns times out cleanly (not pathMissing).
  await files.atomicText(answerPath, 'turn one answer');
  let answerHits = 0;
  let mock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    const stat = await origLstat(target, ...args);
    if (target === answerPath && ++answerHits === 1) await fs.unlink(answerPath);
    return stat;
  });
  try {
    const waited = await waitRuns(context, { operation: 'wait', runs: [run.handle], timeoutMs: 0, mode: 'any', json: true });
    assert.equal(waited.exitCode, 0, waited.text);
    const body = JSON.parse(waited.text);
    assert.equal(body.status, 'timeout');
    assert.equal(body.runs[0].state, 'running');
    assert.equal(body.runs[0].answer, 'missing');
    assert.equal(answerHits, 1);
  } finally { mock.mock.restore(); }

  // 2. draft.md unlinked right after checkedPathChain (before POSIX uid/mode lstat), then absent -> missing.
  if (process.platform !== 'win32') {
    await files.atomicText(draftPath, 'turn one draft');
    let draftHits = 0;
    mock = t.mock.method(fs, 'lstat', async (target, ...args) => {
      const stat = await origLstat(target, ...args);
      if (target === draftPath && ++draftHits === 2) await fs.unlink(draftPath);
      return stat;
    });
    try {
      assert.deepEqual(await store.readExecutionAnswer(run, { allowVanished: true }), { kind: 'missing', bytes: 0 });
      assert.equal(draftHits, 2);
    } finally { mock.mock.restore(); }
  }

  // 3. draft.md unlinked during checkedPathChain then recreated with valid Turn 2 content -> verified fresh draft.
  await files.atomicText(draftPath, 'old');
  let recreateHits = 0;
  mock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    if (target === draftPath) {
      recreateHits++;
      if (recreateHits === 2) {
        await fs.unlink(draftPath);
        try { return await origLstat(target, ...args); }
        finally { await files.atomicText(draftPath, 'new turn two draft'); }
      }
    }
    return origLstat(target, ...args);
  });
  try {
    const observed = await store.readExecutionAnswer(run, { allowVanished: true });
    assert.equal(observed.kind, 'draft');
    assert.equal(observed.bytes, Buffer.byteLength('new turn two draft'));
    assert.ok(recreateHits >= 3);
  } finally {
    mock.mock.restore();
    await fs.unlink(draftPath).catch(() => {});
  }

  // 4. Fail-closed negative checks: symlink, non-private mode, EACCES, transient EIO, vanished run directory, and terminal waitRuns.
  const outside = path.join(run.directory, 'outside-dir');
  await fs.mkdir(outside, { mode: 0o700 });
  await fs.symlink(outside, answerPath, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(store.readExecutionAnswer(run, { allowVanished: true }), { code: 'pathSymlink' });
  await fs.unlink(answerPath);
  await fs.rmdir(outside);

  if (process.platform !== 'win32') {
    await files.atomicText(answerPath, 'leaked');
    await fs.chmod(answerPath, 0o644);
    await assert.rejects(store.readExecutionAnswer(run, { allowVanished: true }), { code: 'resourceNotPrivate' });
    await fs.unlink(answerPath);
  }

  await files.atomicText(answerPath, 'blocked');
  let eaccesHits = 0;
  mock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    if (target === answerPath && ++eaccesHits >= 2) {
      throw Object.assign(new Error('Permission denied'), { code: 'EACCES' });
    }
    return origLstat(target, ...args);
  });
  try {
    await assert.rejects(store.readExecutionAnswer(run, { allowVanished: true }), { code: 'pathMissing' });
  } finally {
    mock.mock.restore();
    await fs.unlink(answerPath).catch(() => {});
  }

  // Single transient EIO during checkedPathChain while answer.md remains in place must NOT be retried as recreated.
  await files.atomicText(answerPath, 'eio target');
  let eioHits = 0;
  mock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    if (target === answerPath && ++eioHits === 2) {
      throw Object.assign(new Error('Input/output error'), { code: 'EIO' });
    }
    return origLstat(target, ...args);
  });
  try {
    await assert.rejects(store.readExecutionAnswer(run, { allowVanished: true }), { code: 'pathMissing' });
    assert.equal(eioHits, 2);
  } finally {
    mock.mock.restore();
    await fs.unlink(answerPath).catch(() => {});
  }

  // Terminal run (final.json present) losing answer.md during metadata verification must fail waitRuns with pathMissing.
  await files.atomicText(answerPath, 'completed final answer');
  await atomicJson(path.join(run.directory, 'final.json'), {
    schema: store.RUN_SCHEMA, state: 'completed', answerKind: 'complete',
    answerBytes: Buffer.byteLength('completed final answer'), generationStarted: true,
    backendExitCode: 0, localTreeStopped: true,
  });
  let termVerifyHits = 0;
  mock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    const stat = await origLstat(target, ...args);
    if (target === answerPath && ++termVerifyHits === 1) await fs.unlink(answerPath);
    return stat;
  });
  try {
    const waited = await waitRuns(context, { operation: 'wait', runs: [run.handle], timeoutMs: 0, mode: 'any', json: true });
    assert.equal(waited.exitCode, 1, waited.text);
    const body = JSON.parse(waited.text);
    assert.equal(body.status, 'error');
    assert.equal(body.runs[0].code, 'pathMissing');
  } finally {
    mock.mock.restore();
    await fs.unlink(path.join(run.directory, 'final.json')).catch(() => {});
    await fs.unlink(answerPath).catch(() => {});
  }

  // Removing the entire execution directory during answer verification must fail waitRuns with pathMissing (not timeout/running).
  const dirFixture = await fixture(t);
  dirFixture.run.meta.worker = { pid: process.pid, started: process.platform === 'win32' ? '1' : 'fixture-worker' };
  dirFixture.context.table = undefined;
  await atomicJson(path.join(dirFixture.run.directory, 'owner.json'), dirFixture.run.meta);
  await atomicJson(path.join(dirFixture.run.directory, 'snapshot.json'), { ...dirFixture.run.snapshot, state: 'running', ready: true, sequence: 2 });
  const dirAnswerPath = path.join(dirFixture.run.directory, 'answer.md');
  await files.atomicText(dirAnswerPath, 'running answer');
  let dirHits = 0;
  mock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    const stat = await origLstat(target, ...args);
    if (target === dirAnswerPath && ++dirHits === 1) {
      await fs.rm(dirFixture.run.directory, { recursive: true, force: true });
    }
    return stat;
  });
  try {
    const waited = await waitRuns(dirFixture.context, { operation: 'wait', runs: [dirFixture.run.handle], timeoutMs: 0, mode: 'any', json: true });
    assert.equal(waited.exitCode, 1, waited.text);
    const body = JSON.parse(waited.text);
    assert.equal(body.status, 'error');
    assert.equal(body.runs[0].code, 'pathMissing');
  } finally {
    mock.mock.restore();
  }
});

// Test Value Gate: readRun inline body reads on a live running worker must
// tolerate turn invalidation unlinking answer.md/draft.md between observeRun
// and readUtf8Slice, while keeping terminal runs and permission/symlink checks fail-closed.
test('live readRun refreshes inline answer when turn invalidation unlinks files before body read', async (t) => {
  const { context, run } = await fixture(t);
  run.meta.worker = { pid: process.pid, started: process.platform === 'win32' ? '1' : 'fixture-worker' };
  context.table = undefined;
  await atomicJson(path.join(run.directory, 'owner.json'), run.meta);
  await atomicJson(path.join(run.directory, 'snapshot.json'), { ...run.snapshot, state: 'running', ready: true, sequence: 2 });
  const answerPath = path.join(run.directory, 'answer.md');
  const draftPath = path.join(run.directory, 'draft.md');
  const origOpen = fs.open.bind(fs);
  const readReq = { operation: 'read', runs: [run.handle], json: true };

  // 1. Live two-step unlink (answer.md then draft.md) between observeRun and readUtf8Slice -> answer: missing.
  await files.atomicText(answerPath, 'turn one final');
  await files.atomicText(draftPath, 'turn one draft');
  let openedAnswer = 0, openedDraft = 0;
  let mock = t.mock.method(fs, 'open', async (target, ...args) => {
    if (target === answerPath && ++openedAnswer === 1) await fs.unlink(answerPath);
    else if (target === draftPath && ++openedDraft === 1) await fs.unlink(draftPath);
    return origOpen(target, ...args);
  });
  try {
    const res = await readRun(context, readReq, { callerCwd: run.meta.workspace });
    assert.equal(res.exitCode, 0, res.text);
    const data = JSON.parse(res.text);
    assert.equal(data.state, 'running');
    assert.equal(data.answer, 'missing');
    assert.equal(data.bytes, 0);
    assert.equal(data.text, undefined);
    assert.equal(data.path, undefined);
    assert.equal(openedAnswer, 1);
    assert.equal(openedDraft, 1);
  } finally { mock.mock.restore(); }

  // 2. Live unlink of answer.md while fresh Turn 2 draft.md remains -> returns Turn 2 draft inline.
  await files.atomicText(answerPath, 'turn one final');
  await files.atomicText(draftPath, 'turn two fresh draft');
  let answerOpened = 0;
  mock = t.mock.method(fs, 'open', async (target, ...args) => {
    if (target === answerPath && ++answerOpened === 1) await fs.unlink(answerPath);
    return origOpen(target, ...args);
  });
  try {
    const res = await readRun(context, readReq, { callerCwd: run.meta.workspace });
    assert.equal(res.exitCode, 0, res.text);
    const data = JSON.parse(res.text);
    assert.equal(data.state, 'running');
    assert.equal(data.answer, 'draft');
    assert.equal(data.text, 'turn two fresh draft');
    assert.equal(data.path, draftPath);
    assert.equal(answerOpened, 1);
  } finally {
    mock.mock.restore();
    await fs.unlink(draftPath).catch(() => {});
  }

  // 3. Live unlink + recreate with insecure mode (POSIX) must still fail closed via re-verification.
  if (process.platform !== 'win32') {
    await files.atomicText(answerPath, 'turn one final');
    let hits = 0;
    mock = t.mock.method(fs, 'open', async (target, ...args) => {
      if (target === answerPath && ++hits === 1) {
        await fs.unlink(answerPath);
        try { return await origOpen(target, ...args); }
        finally {
          await fs.writeFile(answerPath, 'insecure replacement', { mode: 0o644 });
          await fs.chmod(answerPath, 0o644);
        }
      }
      return origOpen(target, ...args);
    });
    try {
      await assert.rejects(readRun(context, readReq, { callerCwd: run.meta.workspace }), { code: 'resourceNotPrivate' });
    } finally {
      mock.mock.restore();
      await fs.unlink(answerPath).catch(() => {});
    }
  }

  // 4. Live unlink + replacement by symlink/junction must fail closed with pathSymlink.
  await files.atomicText(answerPath, 'turn one final');
  const outside = path.join(run.directory, 'outside-live-dir');
  await fs.mkdir(outside, { mode: 0o700 });
  let linkHits = 0;
  mock = t.mock.method(fs, 'open', async (target, ...args) => {
    if (target === answerPath && ++linkHits === 1) {
      await fs.unlink(answerPath);
      try { return await origOpen(target, ...args); }
      finally { await fs.symlink(outside, answerPath, process.platform === 'win32' ? 'junction' : 'dir'); }
    }
    return origOpen(target, ...args);
  });
  try {
    await assert.rejects(readRun(context, readReq, { callerCwd: run.meta.workspace }), { code: 'pathSymlink' });
  } finally {
    mock.mock.restore();
    await fs.unlink(answerPath).catch(() => {});
    await fs.rmdir(outside).catch(() => {});
  }

  // 5. Non-terminal recovered.md must NOT be swallowed if it vanishes before inline read.
  const recoveredPath = path.join(run.directory, 'recovered.md');
  const recoveryMetaPath = path.join(run.directory, 'recovery.json');
  await files.atomicText(recoveredPath, 'recovered answer');
  await atomicJson(recoveryMetaPath, {
    schema: store.RUN_SCHEMA, status: 'recovered', turnStatus: 'completed',
    bytes: Buffer.byteLength('recovered answer'), recoveredAt: Date.now(),
  });
  let recoveredHits = 0;
  mock = t.mock.method(fs, 'open', async (target, ...args) => {
    if (target === recoveredPath && ++recoveredHits === 1) await fs.unlink(recoveredPath);
    return origOpen(target, ...args);
  });
  try {
    await assert.rejects(readRun(context, readReq, { callerCwd: run.meta.workspace }), { code: 'ENOENT' });
    assert.equal(recoveredHits, 1);
  } finally {
    mock.mock.restore();
    await fs.unlink(recoveredPath).catch(() => {});
    await fs.unlink(recoveryMetaPath).catch(() => {});
  }

  // 6. Terminal run (final.json present) must NOT swallow a missing answer.md.
  await files.atomicText(answerPath, 'final answer');
  await atomicJson(path.join(run.directory, 'final.json'), {
    schema: store.RUN_SCHEMA, state: 'completed', answerKind: 'complete',
    answerBytes: Buffer.byteLength('final answer'), generationStarted: true,
    backendExitCode: 0, localTreeStopped: true,
  });
  let termHits = 0;
  mock = t.mock.method(fs, 'open', async (target, ...args) => {
    if (target === answerPath && ++termHits === 1) await fs.unlink(answerPath);
    return origOpen(target, ...args);
  });
  try {
    await assert.rejects(readRun(context, readReq, { callerCwd: run.meta.workspace }), { code: 'ENOENT' });
  } finally {
    mock.mock.restore();
    await fs.unlink(answerPath).catch(() => {});
  }
});

// Test Value Gate: a concurrent workerLost observation finalizing a crashed worker
// (with or without pending outbox entries) must publish final.json before draining
// outbox/ and must prevent awaitingParentSnapshot from waking waitRuns as running.
test('concurrent workerLost finalization never wakes waitRuns as awaiting_parent running', async (t) => {
  const { homeRoot, context } = await contextFixture(t, 24, false);
  const workerIdentity = { pid: process.pid, started: process.platform === 'win32' ? '1' : 'fixture-worker' };

  // 1. Outbox entry drained by concurrent workerLost between observeRun(readOnly=true) and awaitingParentSnapshot.
  const run = await store.createRun(context, 'worker-lost-outbox', homeRoot, identity, { executor: 'fake', communication: true });
  await store.publishRun(context, run);
  run.meta.worker = workerIdentity;
  await atomicJson(path.join(run.directory, 'owner.json'), run.meta);
  await atomicJson(path.join(run.directory, 'snapshot.json'), {
    ...run.snapshot, state: 'running', ready: true, sequence: 2, awaitingParent: true, lastDeliveredSeq: 0,
  });
  await atomicJson(path.join(run.directory, 'events', '0000000000000001-aaaaaaaaaaaaaaaa.json'), {
    type: 'message', text: 'Need input?',
  });
  const outboxDir = path.join(run.directory, 'outbox');
  const outboxName = '0000000000000001-1-' + 'b'.repeat(32) + '.json';
  const outboxFile = path.join(outboxDir, outboxName);
  const finalFile = path.join(run.directory, 'final.json');
  await atomicJson(outboxFile, { id: 'b'.repeat(32), text: 'Approved', phase: 'writing', ackSeq: 1 });

  let finalPresentBeforeOutboxUnlink = null;
  const origUnlink = fs.unlink.bind(fs);
  const unlinkMock = t.mock.method(fs, 'unlink', async (target, ...args) => {
    if (target === outboxFile) {
      finalPresentBeforeOutboxUnlink = await fs.lstat(finalFile).then(() => true, () => false);
    }
    return origUnlink(target, ...args);
  });

  const origReaddir = fs.readdir.bind(fs);
  let injected = false;
  const readdirMock = t.mock.method(fs, 'readdir', async (target, ...args) => {
    if (target === outboxDir && !injected) {
      injected = true;
      const peerContext = { ...context, table: undefined };
      const peerRun = await store.openRun(peerContext, run.handle);
      await store.observeRun(peerContext, peerRun, {
        workerChild: { processIdentity: peerRun.meta.worker, exitCode: null, signalCode: 'SIGKILL' },
      });
    }
    return origReaddir(target, ...args);
  });

  try {
    const waited = await waitRuns(context, { operation: 'wait', runs: [run.handle], timeoutMs: 0, mode: 'any', json: true });
    assert.equal(waited.exitCode, 0, waited.text);
    const body = JSON.parse(waited.text);
    assert.notEqual(body.status, 'events', 'Must not wake with status=events after final.json (workerLost) exists.');
    assert.equal(body.runs[0].awaiting_parent, undefined, 'Must not report awaiting_parent=true after workerLost.');
    assert.equal(finalPresentBeforeOutboxUnlink, true, 'observeRun must publish final.json before unlinking outbox records.');
  } finally {
    readdirMock.mock.restore();
    unlinkMock.mock.restore();
  }

  // 2. Empty outbox + workerLost published before awaitingParentSnapshot re-reads snapshot.json.
  const run2 = await store.createRun(context, 'worker-lost-empty', homeRoot, identity, { executor: 'fake', communication: true });
  await store.publishRun(context, run2);
  run2.meta.worker = workerIdentity;
  await atomicJson(path.join(run2.directory, 'owner.json'), run2.meta);
  await atomicJson(path.join(run2.directory, 'snapshot.json'), {
    ...run2.snapshot, state: 'running', ready: true, sequence: 2, awaitingParent: true, lastDeliveredSeq: 0,
  });
  const outboxDir2 = path.join(run2.directory, 'outbox');
  let injected2 = false;
  const readdirMock2 = t.mock.method(fs, 'readdir', async (target, ...args) => {
    const result = await origReaddir(target, ...args);
    if (target === outboxDir2 && !injected2) {
      injected2 = true;
      const peerContext = { ...context, table: undefined };
      const peerRun = await store.openRun(peerContext, run2.handle);
      await store.observeRun(peerContext, peerRun, {
        workerChild: { processIdentity: peerRun.meta.worker, exitCode: null, signalCode: 'SIGKILL' },
      });
    }
    return result;
  });

  try {
    const waited = await waitRuns(context, { operation: 'wait', runs: [run2.handle], timeoutMs: 0, mode: 'any', json: true });
    assert.equal(waited.exitCode, 0, waited.text);
    const body = JSON.parse(waited.text);
    assert.notEqual(body.status, 'events', 'Must not wake with status=events when final.json was published.');
    assert.equal(body.runs[0].awaiting_parent, undefined, 'Must not report awaiting_parent=true when final.json was published.');
  } finally {
    readdirMock2.mock.restore();
  }
});

// Test Value Gate: the worker commits owner.json before final.json. When a reader
// opens owner.json before finalization and observes final.json afterward, observeRun
// must refresh stale owner metadata instead of reporting local_stopped=false.
test('observeRun and waitRuns refresh stale owner metadata when final.json appears after openRun', async (t) => {
  const { homeRoot, context } = await contextFixture(t, 24, false);
  const workerIdentity = { pid: process.pid, started: process.platform === 'win32' ? '1' : 'fixture-worker' };
  const trackedProcess = { pid: process.pid + 1, started: process.platform === 'win32' ? '2' : 'fixture-child' };

  // 1. Real waitRuns interleaving: worker writes owner.json then final.json between openRuns and readFinal.
  const run = await store.createRun(context, 'stale-owner-wait', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run);
  run.meta.worker = workerIdentity;
  await atomicJson(path.join(run.directory, 'owner.json'), run.meta);

  const snapshotPath = path.join(run.directory, 'snapshot.json');
  const ownerPath = path.join(run.directory, 'owner.json');
  const finalPath = path.join(run.directory, 'final.json');
  const terminalAt = Date.now();
  const committedMeta = { ...run.meta, terminalAt, localTreeStopped: true, processes: [trackedProcess] };
  const finalRecord = {
    schema: store.RUN_SCHEMA, state: 'failed', code: 'reasoningEffortUnsupported',
    answerKind: 'missing', answerBytes: 0, generationStarted: false, backendExitCode: 0, localTreeStopped: true,
  };

  const origLstat = fs.lstat.bind(fs);
  let injected = false;
  const lstatMock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    if (target === snapshotPath && !injected) {
      injected = true;
      await atomicJson(ownerPath, committedMeta);
      await atomicJson(finalPath, finalRecord);
    }
    return origLstat(target, ...args);
  });

  try {
    const waited = await waitRuns(context, { operation: 'wait', runs: [run.handle], timeoutMs: 0, mode: 'any', json: true });
    assert.equal(waited.exitCode, 0, waited.text);
    const body = JSON.parse(waited.text);
    assert.equal(body.status, 'settled', waited.text);
    assert.equal(body.runs[0].code, 'reasoningEffortUnsupported', waited.text);
    assert.equal(body.runs[0].local_stopped, true, waited.text);
  } finally {
    lstatMock.mock.restore();
  }

  // 2. Direct observeRun refreshes terminalAt, localTreeStopped, and processes without mutating caller's stale run.
  const run2 = await store.createRun(context, 'stale-owner-direct', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run2);
  run2.meta.worker = workerIdentity;
  await atomicJson(path.join(run2.directory, 'owner.json'), run2.meta);
  const stale = await store.openRun(context, run2.handle);
  const expiredAt = Date.now() - 48 * hour;
  await atomicJson(path.join(run2.directory, 'owner.json'), {
    ...stale.meta, terminalAt: expiredAt, localTreeStopped: true, processes: [trackedProcess],
  });
  await atomicJson(path.join(run2.directory, 'final.json'), finalRecord);

  await assert.rejects(store.observeRun(context, stale, { readOnly: true }), { code: 'runExpired' });
  const allowed = await store.observeRun(context, stale, { allowExpired: true, readOnly: true });
  assert.equal(allowed.meta.localTreeStopped, true);
  assert.equal(allowed.meta.terminalAt, expiredAt);
  assert.deepEqual(allowed.meta.processes, [trackedProcess]);
  assert.equal(stale.meta.localTreeStopped, false);

  // 3. Stale meta that already has terminalAt set (e.g. stamped before stop/final) still refreshes when final reports localTreeStopped=true.
  const run2b = await store.createRun(context, 'stale-owner-terminal-at', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run2b);
  run2b.meta.worker = workerIdentity;
  run2b.meta.terminalAt = terminalAt;
  run2b.meta.localTreeStopped = false;
  await atomicJson(path.join(run2b.directory, 'owner.json'), run2b.meta);
  const staleTerminal = await store.openRun(context, run2b.handle);
  await atomicJson(path.join(run2b.directory, 'owner.json'), { ...staleTerminal.meta, localTreeStopped: true });
  await atomicJson(path.join(run2b.directory, 'final.json'), finalRecord);
  const refreshedTerminal = await store.observeRun(context, staleTerminal, { readOnly: true });
  assert.equal(refreshedTerminal.meta.localTreeStopped, true);

  // 4. Unstopped finalization (both owner.json and final.json report localTreeStopped=false)
  // still refreshes terminalAt and tracked processes via the null terminalAt branch.
  const run2c = await store.createRun(context, 'stale-owner-unstopped', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run2c);
  run2c.meta.worker = workerIdentity;
  await atomicJson(path.join(run2c.directory, 'owner.json'), run2c.meta);
  const staleUnstopped = await store.openRun(context, run2c.handle);
  await atomicJson(path.join(run2c.directory, 'owner.json'), {
    ...staleUnstopped.meta, terminalAt, localTreeStopped: false, processes: [trackedProcess],
  });
  await atomicJson(path.join(run2c.directory, 'final.json'), {
    ...finalRecord, state: 'unknown', code: 'localTreeStopUnconfirmed', localTreeStopped: false,
  });
  const refreshedUnstopped = await store.observeRun(context, staleUnstopped, { readOnly: true });
  assert.equal(refreshedUnstopped.meta.localTreeStopped, false);
  assert.equal(refreshedUnstopped.meta.terminalAt, terminalAt);
  assert.deepEqual(refreshedUnstopped.meta.processes, [trackedProcess]);

  // 5. Honesty boundary: when owner.json on disk legitimately reports localTreeStopped=false,
  // observeRun must not fabricate true from final.json.
  const run3 = await store.createRun(context, 'stale-owner-honest-false', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run3);
  run3.meta.worker = workerIdentity;
  run3.meta.terminalAt = terminalAt;
  run3.meta.localTreeStopped = false;
  await atomicJson(path.join(run3.directory, 'owner.json'), run3.meta);
  await atomicJson(path.join(run3.directory, 'final.json'), finalRecord);
  const honest = await store.observeRun(context, await store.openRun(context, run3.handle), { readOnly: true });
  assert.equal(honest.meta.localTreeStopped, false);

  // 6. allowExpired=true must still read final.json published after the first readFinal
  // even when fixLostTime refreshes an already-expired terminalAt.
  const run4 = await store.createRun(context, 'allow-expired-post-exit', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run4);
  run4.meta.worker = { pid: 999999, started: process.platform === 'win32' ? '9' : 'dead-worker' };
  await atomicJson(path.join(run4.directory, 'owner.json'), run4.meta);
  const staleAllowExpired = await store.openRun(context, run4.handle);
  const final4Path = path.join(run4.directory, 'final.json');
  let hit4 = false;
  const allowExpiredMock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    try { return await origLstat(target, ...args); }
    catch (error) {
      if (target === final4Path && !hit4 && error.code === 'ENOENT') {
        hit4 = true;
        await files.atomicText(path.join(run4.directory, 'answer.md'), 'done');
        await atomicJson(path.join(run4.directory, 'owner.json'), {
          ...staleAllowExpired.meta, terminalAt: expiredAt, localTreeStopped: true,
        });
        await atomicJson(final4Path, {
          schema: store.RUN_SCHEMA, state: 'completed', answerKind: 'complete', answerBytes: 4,
          generationStarted: true, backendExitCode: 0, localTreeStopped: true, remoteStopConfirmed: true,
        });
      }
      throw error;
    }
  });
  try {
    const observedExpired = await store.observeRun(context, staleAllowExpired, { allowExpired: true, readOnly: true });
    assert.equal(observedExpired.snapshot.state, 'completed');
    assert.equal(observedExpired.result?.state, 'completed');
    assert.equal(observedExpired.result?.remoteStopConfirmed, true);
    assert.equal(observedExpired.meta.localTreeStopped, true);
    assert.equal(observedExpired.meta.terminalAt, expiredAt);
  } finally {
    allowExpiredMock.mock.restore();
  }
});

// Test Value Gate: stopRun must still clean up a live process tree even if an expired
// owner.json + final.json pair appears concurrently during stopRun's observeRun call.
nativeTest('stopRun stops a live worker tree when concurrent finalization refreshes an expired terminalAt', { timeout: 15000 }, async (t) => {
  const { homeRoot, context } = await contextFixture(t, 24, true);
  const run = await store.createRun(context, 'stop-concurrent-expired', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run);
  const workerProc = await safeSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    cwd: homeRoot, detached: true, windowsHide: true, stdio: 'ignore',
    env: { ...process.env, AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
  });
  t.after(() => { try { workerProc.kill('SIGKILL'); } catch {} });
  run.meta.worker = await workerProc.identityReady;
  await atomicJson(path.join(run.directory, 'owner.json'), run.meta);

  const origLstat = fs.lstat.bind(fs);
  let injected = false;
  const lstatMock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    if (target === path.join(run.directory, 'snapshot.json') && !injected) {
      injected = true;
      await atomicJson(path.join(run.directory, 'owner.json'), {
        ...run.meta, terminalAt: Date.now() - 48 * hour, localTreeStopped: false,
      });
      await atomicJson(path.join(run.directory, 'final.json'), {
        schema: store.RUN_SCHEMA, state: 'unknown', code: 'localTreeStopUnconfirmed',
        answerKind: 'missing', answerBytes: 0, generationStarted: true, backendExitCode: 0,
        localTreeStopped: false, remoteStopConfirmed: false,
      });
    }
    return origLstat(target, ...args);
  });

  try {
    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 0, stopped.text);
    const body = JSON.parse(stopped.text);
    assert.equal(body.local_stopped, true, stopped.text);
    assert.equal(body.remote_stop_confirmed, false, stopped.text);
    assert.equal(await store.workerAlive({ ...context, table: undefined }, run.meta), false);
  } finally {
    lstatMock.mock.restore();
  }
});

// Test Value Gate: on POSIX, expired stopRun must not overwrite owner.json while a
// worker stays alive, and must fall back to processes[0]'s posix-group scope instead
// of overwriting it with a scopeless worker record once the worker is dead.
nativeTest('POSIX expired stopRun preserves owner.json for live workers and retains processes[0] scope when worker lacks scope', { skip: process.platform === 'win32', timeout: 15000 }, async (t) => {
  const { homeRoot, context } = await contextFixture(t, 24, true);

  // 1. Live unowned scopeless worker: stopRun must fail closed and leave owner.json untouched.
  {
    const run = await store.createRun(context, 'posix-expired-live-unowned', homeRoot, identity, { executor: 'fake' });
    await store.publishRun(context, run);
    const liveProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { detached: true, stdio: 'ignore' });
    t.after(() => { try { process.kill(liveProc.pid, 'SIGKILL'); } catch {} });
    const liveId = await processes.processIdentity(liveProc.pid);
    const adapterScope = { kind: 'posix-group', pgid: 999991, leader: { pid: 999991, started: 'Mon Jan  1 00:00:00 2026' }, excluded: [] };
    const adapterRecord = { pid: 999991, ppid: liveId.pid, pgid: 999991, started: 'Mon Jan  1 00:00:00 2026', ownership: run.meta.token, owner: context.owner, scope: adapterScope };
    run.meta.worker = { ...liveId, ownership: run.meta.token, owner: context.owner };
    run.meta.processes = [adapterRecord];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 1, stopped.text);
    assert.equal(JSON.parse(stopped.text).code, 'localStopUnconfirmed', stopped.text);
    assert.equal(await store.workerAlive({ ...context, table: undefined }, run.meta), true);
    const saved = await readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(saved.localTreeStopped, false);
    assert.deepEqual(saved.processes, [adapterRecord]);
    liveProc.kill('SIGKILL');
  }

  // 2. Dead scopeless worker with a valid posix-group processes[0]: must stop/confirm via processes[0] and retain its scope.
  {
    const run = await store.createRun(context, 'posix-expired-dead-scopeless', homeRoot, identity, { executor: 'fake' });
    await store.publishRun(context, run);
    const childProc = await safeSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      cwd: homeRoot, detached: true, stdio: 'ignore',
      env: { ...process.env, AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
    });
    t.after(() => { try { process.kill(childProc.pid, 'SIGKILL'); } catch {} });
    const childIdentity = await childProc.identityReady;
    assert.equal(childIdentity?.scope?.kind, 'posix-group');
    run.meta.worker = { pid: 999981, ppid: process.pid, pgid: 999981, started: 'Mon Jan  1 00:00:00 2026', ownership: run.meta.token, owner: context.owner };
    run.meta.processes = [childIdentity];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 0, stopped.text);
    assert.equal(JSON.parse(stopped.text).local_stopped, true, stopped.text);
    const saved = await readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(saved.localTreeStopped, true);
    assert.deepEqual(saved.processes.map((row) => ({ pid: row.pid, kind: row.scope?.kind })), [{ pid: childIdentity.pid, kind: 'posix-group' }]);
    assert.equal(await processes.processIdentity(childProc.pid), null);
  }

  // 3. Live owned scopeless worker with a valid posix-group processes[0]: must stop worker, refresh owner, then confirm via processes[0].
  {
    const run = await store.createRun(context, 'posix-expired-live-scopeless-owned', homeRoot, identity, { executor: 'fake' });
    await store.publishRun(context, run);
    const workerProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      cwd: homeRoot, detached: true, stdio: 'ignore',
      env: { ...process.env, AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
    });
    t.after(() => { try { process.kill(workerProc.pid, 'SIGKILL'); } catch {} });
    const childProc = await safeSpawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
      cwd: homeRoot, detached: true, stdio: 'ignore',
      env: { ...process.env, AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
    });
    t.after(() => { try { process.kill(childProc.pid, 'SIGKILL'); } catch {} });
    const workerId = await processes.processIdentity(workerProc.pid);
    const childIdentity = await childProc.identityReady;
    assert.equal(childIdentity?.scope?.kind, 'posix-group');
    // Deliberately omit worker.scope to exercise scopeless worker + scoped processes[0] handoff.
    run.meta.worker = { ...workerId, ownership: run.meta.token, owner: context.owner };
    run.meta.processes = [childIdentity];
    run.meta.terminalAt = Date.now() - 48 * hour;
    run.meta.localTreeStopped = false;
    await atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 0, stopped.text);
    assert.equal(JSON.parse(stopped.text).local_stopped, true, stopped.text);
    assert.equal(await store.workerAlive({ ...context, table: undefined }, run.meta), false);
    assert.equal(await processes.processIdentity(childProc.pid), null);
    const saved = await readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(saved.localTreeStopped, true);
    assert.deepEqual(saved.processes.map((row) => ({ pid: row.pid, kind: row.scope?.kind })), [{ pid: childIdentity.pid, kind: 'posix-group' }]);
  }
});

// Test Value Gate: non-expired stopRun on POSIX must use worker.scope when
// processes is still empty (e.g. worker crashed between safeSpawn and owner.json
// write) and must stay fail-closed when a scopeless worker had already started
// launching a child (processLaunchStarted=true).
nativeTest('POSIX non-expired stopRun stops unrecorded child via worker.scope and fails closed on scopeless processLaunchStarted', { skip: process.platform === 'win32', timeout: 15000 }, async (t) => {
  const { homeRoot, context } = await contextFixture(t, 24, true);

  // 1. Dead worker with valid posix-group scope and processes=[] while child is still alive in worker pgid.
  {
    const run = await store.createRun(context, 'posix-nonexpired-unrecorded-child', homeRoot, identity, { executor: 'fake' });
    await store.publishRun(context, run);
    const pidFile = path.join(homeRoot, 'unrecorded-child.pid');
    const workerScript = [
      'const fs = require("node:fs");',
      'const { spawn } = require("node:child_process");',
      'const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: false, stdio: "ignore", env: process.env });',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
      'setTimeout(() => {}, 60000);',
    ].join('\n');
    const workerProc = await safeSpawn(process.execPath, ['-e', workerScript], {
      cwd: homeRoot, detached: true, stdio: 'ignore',
      env: { ...process.env, AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
    });
    let childPid = null;
    t.after(() => {
      try { process.kill(workerProc.pid, 'SIGKILL'); } catch {}
      if (childPid) try { process.kill(childPid, 'SIGKILL'); } catch {}
    });
    const workerIdentity = await workerProc.identityReady;
    assert.equal(workerIdentity?.scope?.kind, 'posix-group');
    run.meta.worker = workerIdentity;
    run.meta.processLaunchStarted = true;
    await atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    for (let i = 0; i < 50; i++) {
      try { childPid = Number(await fs.readFile(pidFile, 'utf8')); break; } catch { await new Promise((r) => setTimeout(r, 20)); }
    }
    assert.ok(Number.isSafeInteger(childPid) && childPid > 0, 'expected child pid');
    assert.ok(await processes.processIdentity(childPid), 'expected child alive before worker crash');

    process.kill(workerProc.pid, 'SIGKILL');
    for (let i = 0; i < 50; i++) {
      if (!(await processes.processIdentity(workerProc.pid))) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(await processes.processIdentity(workerProc.pid), null);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(await processes.processIdentity(childPid), null, 'stopRun must kill unrecorded child in worker posix-group before confirming');
    assert.equal(stopped.exitCode, 0, stopped.text);
    assert.equal(JSON.parse(stopped.text).local_stopped, true, stopped.text);
    const saved = await readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(saved.localTreeStopped, true);
  }

  // 2. Dead scopeless worker with processes=[] and processLaunchStarted=true: must stay fail-closed.
  {
    const run = await store.createRun(context, 'posix-scopeless-launch-started', homeRoot, identity, { executor: 'fake' });
    await store.publishRun(context, run);
    run.meta.worker = { pid: 999971, ppid: process.pid, pgid: 999971, started: 'Mon Jan  1 00:00:00 2026', ownership: run.meta.token, owner: context.owner };
    run.meta.processes = [];
    run.meta.processLaunchStarted = true;
    run.meta.localTreeStopped = false;
    await atomicJson(path.join(run.directory, 'owner.json'), run.meta);

    const stopped = await stopRun(context, { operation: 'stop', runs: [run.handle], json: true });
    assert.equal(stopped.exitCode, 1, stopped.text);
    const body = JSON.parse(stopped.text);
    assert.equal(body.local_stopped, false, stopped.text);
    assert.equal(body.code, 'localStopUnconfirmed', stopped.text);
    assert.equal(await absent(path.join(run.directory, 'adapter')), false, 'scratch must stay intact when stop is unconfirmed');
    const saved = await readJson(path.join(run.directory, 'owner.json'), 1024 * 1024);
    assert.equal(saved.localTreeStopped, false);
  }

  // 3. Invalid non-boolean processLaunchStarted in owner.json is rejected fail-closed.
  {
    const run = await store.createRun(context, 'invalid-launch-started-field', homeRoot, identity, { executor: 'fake' });
    await store.publishRun(context, run);
    await atomicJson(path.join(run.directory, 'owner.json'), { ...run.meta, processLaunchStarted: 'yes' });
    await assert.rejects(store.openRun(context, run.handle), { code: 'runUnavailable' });
  }

  // 4. Real runWorker persists processLaunchStarted=true into owner.json BEFORE spawning the adapter.
  {
    const setup = await installWorkerFixture(t);
    const probePath = path.join(setup.workspace, 'pre-spawn-owner.json');
    await fs.writeFile(setup.adapter, [
      'import fs from "node:fs";',
      'import path from "node:path";',
      // Read owner.json immediately upon adapter boot, before any ready frame or identityReady.
      'const execDir = path.dirname(path.dirname(process.env.AW_SUBAGENT_PROBE_OWNER));',
      'const owner = JSON.parse(fs.readFileSync(process.env.AW_SUBAGENT_PROBE_OWNER, "utf8"));',
      `fs.writeFileSync(${JSON.stringify(probePath)}, JSON.stringify({ processLaunchStarted: owner.processLaunchStarted, execDir: Boolean(execDir) }));`,
      'process.exit(0);',
    ].join('\n'));
    const selected = selectExecution(setup.runtimeSnapshot, { executor: 'fixture' });
    const prepared = await prepareRun(selected, { prompt: 'probe', workspace: setup.workspace, noInteractive: true }, {
      environment: { ...process.env },
    });
    const run = await store.createRun(setup.context, 'worker-pre-spawn-marker', setup.workspace, identity,
      { ...selected.execution, communication: prepared.request.communication });
    prepared.environment = { ...prepared.environment, AW_SUBAGENT_PROBE_OWNER: path.join(run.directory, 'owner.json') };
    await atomicJson(path.join(run.directory, 'execution.json'), executionConfiguration(prepared));
    await atomicJson(path.join(run.directory, 'launch.json'), {
      request: prepared.request, executable: prepared.executable, environment: prepared.environment, secretValues: prepared.secretValues,
      resourceRoot: selected.resourceRoot, adapter: selected.executor.adapter, outputFile: prepared.outputFile,
    });
    await store.publishRun(setup.context, run);
    const child = await safeSpawn(process.execPath, [setup.worker, '--directory', run.directory], {
      cwd: setup.workspace, detached: true, stdio: 'ignore', env: { ...prepared.environment, AW_SUBAGENT_PROCESS_TOKEN: run.meta.token },
    });
    const exited = once(child, 'exit');
    exited.catch(() => {});
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await exited.catch(() => {});
    });
    run.meta.worker = await child.identityReady;
    await atomicJson(path.join(run.directory, 'owner.json'), run.meta);
    await exited;
    const observed = JSON.parse(await fs.readFile(probePath, 'utf8'));
    assert.equal(observed.processLaunchStarted, true, 'worker.mjs must commit processLaunchStarted=true before safeSpawn executes adapter');
  }
});

// Test Value Gate: already-expired stopRun must read existing final.json read-only
// so remote_stop_confirmed is surfaced accurately without synthesizing workerLost.
test('already-expired stopRun surfaces existing final.json remote_stop_confirmed without synthesizing workerLost', async (t) => {
  const { homeRoot, context } = await contextFixture(t, 24, false);
  const deadWorker = { pid: 999999, started: process.platform === 'win32' ? '9' : 'dead-worker' };

  // 1. Existing final.json with remoteStopConfirmed=true is surfaced.
  const withFinal = await store.createRun(context, 'expired-stop-with-final', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, withFinal);
  await ended(withFinal, Date.now() - 48 * hour, deadWorker);
  await atomicJson(path.join(withFinal.directory, 'final.json'), {
    schema: store.RUN_SCHEMA, state: 'cancelled', code: 'fixtureStopped',
    answerKind: 'missing', answerBytes: 0, generationStarted: true, backendExitCode: 0,
    localTreeStopped: true, remoteStopConfirmed: true,
  });
  const resWithFinal = await stopRun(context, { operation: 'stop', runs: [withFinal.handle], json: true });
  assert.equal(resWithFinal.exitCode, 0, resWithFinal.text);
  assert.deepEqual(JSON.parse(resWithFinal.text), {
    operation: 'stop', run: withFinal.handle, local_stopped: true, remote_stop_confirmed: true,
  });

  // 2. Missing final.json stays unknown and is NOT synthesized as workerLost.
  const withoutFinal = await store.createRun(context, 'expired-stop-without-final', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, withoutFinal);
  await ended(withoutFinal, Date.now() - 48 * hour, deadWorker);
  const resWithoutFinal = await stopRun(context, { operation: 'stop', runs: [withoutFinal.handle], json: true });
  assert.equal(resWithoutFinal.exitCode, 0, resWithoutFinal.text);
  assert.deepEqual(JSON.parse(resWithoutFinal.text), {
    operation: 'stop', run: withoutFinal.handle, local_stopped: true, remote_stop_confirmed: 'unknown',
  });
  assert.equal(await absent(path.join(withoutFinal.directory, 'final.json')), true);
});

// Test Value Gate: listRuns reads owner.json upfront for candidate runs before checking
// each run's final.json. Concurrent finalization between readOwners and readFinal (or
// between readFinal and readSnapshot) must refresh owner metadata instead of reporting
// localTreeStopped=false, returning expired runs, or dropping finalized runs.
test('listRuns refreshes stale owner metadata when a run finalizes after readOwners', async (t) => {
  const { homeRoot, context } = await contextFixture(t, 24, false);
  const workerIdentity = { pid: process.pid, started: process.platform === 'win32' ? '1' : 'fixture-worker' };

  // 1. Concurrent owner.json + final.json publication between readOwners and readFinal.
  const run1 = await store.createRun(context, 'list-stale-final', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run1);
  run1.meta.worker = workerIdentity;
  await atomicJson(path.join(run1.directory, 'owner.json'), run1.meta);
  const final1Path = path.join(run1.directory, 'final.json');
  const terminalAt1 = Date.now() + 5000;
  const final1Record = {
    schema: store.RUN_SCHEMA, state: 'completed', answerKind: 'complete', answerBytes: 2,
    generationStarted: true, backendExitCode: 0, localTreeStopped: true,
  };

  // 2. Concurrent finalization with already-expired terminalAt must be omitted after refresh.
  const run2 = await store.createRun(context, 'list-stale-expired', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run2);
  run2.meta.worker = workerIdentity;
  await atomicJson(path.join(run2.directory, 'owner.json'), run2.meta);
  const final2Path = path.join(run2.directory, 'final.json');
  const expiredAt = Date.now() - 48 * hour;

  // 3. Concurrent finalization (owner + final + terminal snapshot) between readFinal(null) and readSnapshot.
  const run3 = await store.createRun(context, 'list-stale-snapshot', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run3);
  run3.meta.worker = workerIdentity;
  await atomicJson(path.join(run3.directory, 'owner.json'), run3.meta);
  const snap3Path = path.join(run3.directory, 'snapshot.json');
  const terminalAt3 = Date.now() + 6000;

  // 4. Worker finishes and exits after readSnapshot while workerAlive reports exited:
  // listRuns must re-read final.json and owner.json instead of reporting unknown / localTreeStopped=false.
  const run4 = await store.createRun(context, 'list-stale-after-exit', homeRoot, identity, { executor: 'fake' });
  await store.publishRun(context, run4);
  run4.meta.worker = { pid: 999999, started: process.platform === 'win32' ? '9' : 'dead-worker' };
  await atomicJson(path.join(run4.directory, 'owner.json'), run4.meta);
  const snap4Path = path.join(run4.directory, 'snapshot.json');
  const terminalAt4 = Date.now() + 7000;

  const origLstat = fs.lstat.bind(fs);
  let hit1 = false, hit2 = false, hit3 = false, hit4 = false;
  const lstatMock = t.mock.method(fs, 'lstat', async (target, ...args) => {
    if (target === final1Path && !hit1) {
      hit1 = true;
      await files.atomicText(path.join(run1.directory, 'answer.md'), 'ok');
      await atomicJson(path.join(run1.directory, 'owner.json'), { ...run1.meta, terminalAt: terminalAt1, localTreeStopped: true });
      await atomicJson(final1Path, final1Record);
    } else if (target === final2Path && !hit2) {
      hit2 = true;
      await files.atomicText(path.join(run2.directory, 'answer.md'), 'ok');
      await atomicJson(path.join(run2.directory, 'owner.json'), { ...run2.meta, terminalAt: expiredAt, localTreeStopped: true });
      await atomicJson(final2Path, final1Record);
    } else if (target === snap3Path && !hit3) {
      hit3 = true;
      await files.atomicText(path.join(run3.directory, 'answer.md'), 'ok');
      await atomicJson(path.join(run3.directory, 'owner.json'), { ...run3.meta, terminalAt: terminalAt3, localTreeStopped: true });
      await atomicJson(path.join(run3.directory, 'final.json'), final1Record);
      await atomicJson(snap3Path, { ...run3.snapshot, state: 'completed', sequence: 2, answerKind: 'complete', answerBytes: 2 });
    } else if (target === snap4Path && !hit4) {
      // Let readSnapshot see non-terminal starting state, then publish owner+final before workerAlive/retry readFinal.
      hit4 = true;
      const stat = await origLstat(target, ...args);
      await files.atomicText(path.join(run4.directory, 'answer.md'), 'ok');
      await atomicJson(path.join(run4.directory, 'owner.json'), { ...run4.meta, terminalAt: terminalAt4, localTreeStopped: true });
      await atomicJson(path.join(run4.directory, 'final.json'), final1Record);
      return stat;
    }
    return origLstat(target, ...args);
  });

  try {
    const listed = await store.listRuns(context, { workspace: homeRoot });
    const byHandle = new Map(listed.map((item) => [item.handle, item]));
    assert.equal(byHandle.has(run2.handle), false, 'Expired run discovered after owner refresh must be omitted.');
    assert.equal(byHandle.get(run1.handle)?.state, 'completed');
    assert.equal(byHandle.get(run1.handle)?.localTreeStopped, true);
    assert.equal(byHandle.get(run1.handle)?.updatedAt, terminalAt1);
    assert.equal(byHandle.get(run3.handle)?.state, 'completed');
    assert.equal(byHandle.get(run3.handle)?.localTreeStopped, true);
    assert.equal(byHandle.get(run3.handle)?.updatedAt, terminalAt3);
    assert.equal(byHandle.get(run4.handle)?.state, 'completed');
    assert.equal(byHandle.get(run4.handle)?.localTreeStopped, true);
    assert.equal(byHandle.get(run4.handle)?.updatedAt, terminalAt4);
    // Refreshed terminalAt values must remain sorted descending by updatedAt.
    assert.deepEqual(listed.map((item) => item.handle), [run4.handle, run3.handle, run1.handle]);
  } finally {
    lstatMock.mock.restore();
  }

  // 5. Descending order & limit truncation when an older-started active run finishes after a newer terminal run.
  const ws2 = path.join(homeRoot, 'sort-limit');
  await fs.mkdir(ws2);
  const now = Date.now();
  const olderActive = await store.createRun(context, 'older-active', ws2, identity, { executor: 'fake' });
  await store.publishRun(context, olderActive);
  olderActive.meta.createdAt = now - 60000;
  olderActive.meta.worker = workerIdentity;
  await atomicJson(path.join(olderActive.directory, 'owner.json'), olderActive.meta);
  await atomicJson(path.join(olderActive.entryDirectory, 'current.json'), {
    ...(await readJson(path.join(olderActive.entryDirectory, 'current.json'))),
    createdAt: now - 60000, updatedAt: now - 60000,
  });
  const newerTerminal = await store.createRun(context, 'newer-terminal', ws2, identity, { executor: 'fake' });
  await store.publishRun(context, newerTerminal);
  newerTerminal.meta.createdAt = now - 10000;
  newerTerminal.meta.worker = { pid: 999999, started: process.platform === 'win32' ? '9' : 'dead-worker' };
  newerTerminal.meta.terminalAt = now - 10000;
  newerTerminal.meta.localTreeStopped = true;
  await atomicJson(path.join(newerTerminal.directory, 'owner.json'), newerTerminal.meta);
  await files.atomicText(path.join(newerTerminal.directory, 'answer.md'), 'ok');
  await atomicJson(path.join(newerTerminal.directory, 'final.json'), final1Record);
  await atomicJson(path.join(newerTerminal.entryDirectory, 'current.json'), {
    ...(await readJson(path.join(newerTerminal.entryDirectory, 'current.json'))),
    createdAt: now - 10000, updatedAt: now - 10000,
  });

  const runSortLimit = async (limit) => {
    await fs.unlink(path.join(olderActive.directory, 'final.json')).catch(() => {});
    await atomicJson(path.join(olderActive.directory, 'owner.json'), olderActive.meta);
    let injected = false;
    const mock = t.mock.method(fs, 'lstat', async (target, ...args) => {
      if (target === path.join(newerTerminal.directory, 'final.json') && !injected) {
        injected = true;
        await files.atomicText(path.join(olderActive.directory, 'answer.md'), 'ok');
        await atomicJson(path.join(olderActive.directory, 'owner.json'), {
          ...olderActive.meta, terminalAt: now, localTreeStopped: true,
        });
        await atomicJson(path.join(olderActive.directory, 'final.json'), final1Record);
      }
      return origLstat(target, ...args);
    });
    try { return await store.listRuns(context, { workspace: ws2, limit }); }
    finally { mock.mock.restore(); }
  };

  const both = await runSortLimit(20);
  assert.deepEqual(both.map((item) => [item.handle, item.updatedAt]), [
    [olderActive.handle, now],
    [newerTerminal.handle, now - 10000],
  ]);
  const topOne = await runSortLimit(1);
  assert.deepEqual(topOne.map((item) => [item.handle, item.updatedAt]), [
    [olderActive.handle, now],
  ]);
});
