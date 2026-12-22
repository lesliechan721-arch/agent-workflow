import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { atomicJson, atomicJsonFiles, atomicFiles, readJson, safePath } from './files.mjs';
import { fail, RuntimeError, LIMITS, STATES, TURN_STATUSES, runId, validateInitialization, validateDiagnostics, absolutePath, identifier,
  epochMs, label, fields, text, code, validateBinding, validateRecovery, redact } from './contracts.mjs';
import { currentUserIdentity, protectPrivatePath, protectPrivatePaths, verifyPrivatePath, verifyPrivatePaths, assertNoReparseTree } from './platform.mjs';
import { sanitizeDiagnostics } from './diagnostics.mjs';
import { processTable } from './processes.mjs';
import { windowsNativeOperation } from './windows-native.mjs';

export const CACHE_MS = 86400000;
export const terminal = (state) => STATES.includes(state);
export const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const RUN_SCHEMA = 8;
const handlePattern = /^aw8-([A-Za-z0-9_-]{11})-([A-Za-z0-9_-]{22})$/;
const runKeyPattern = /^[A-Za-z0-9_-]{22}$/;
const recordName = /^[a-z0-9-]+\.json$/;
const identityKeys = ['sourceId', 'sourceIdentity', 'pluginId', 'pluginName', 'platform'];

export function sameSourceIdentity(left, right) {
  return identityKeys.every((key) => typeof left?.[key] === 'string' && left[key].length > 0 && left[key] === right?.[key]);
}

function retentionMilliseconds(context, meta) {
  const value = context?.retentionHours;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 ||
    !Number.isSafeInteger(value) || value > Math.floor(Number.MAX_SAFE_INTEGER / 3600000) ||
    !sameSourceIdentity(context?.sourceIdentity, meta === undefined ? context?.sourceIdentity : meta.installedIdentity)) return undefined;
  return value * 3600000;
}

export function parseHandle(handle) {
  const match = typeof handle === 'string' && handle.match(handlePattern);
  if (!match) fail('runUnavailable', 'Use a current aw8 run handle or start a new run. Older run handles need to be cleared separately.');
  return { id: match[1], key: match[2] };
}

export async function storeContext(options = {}) {
  const owner = await currentUserIdentity();
  let root = options.root;
  if (root === undefined) {
    const home = await fs.realpath(options.homeRoot ?? os.homedir());
    await safePath(home, 'directory');
    root = path.join(home, '.aw-subagent');
  } else {
    if (!path.isAbsolute(root) || path.normalize(root) !== root || path.basename(root) !== '.aw-subagent') fail('pathInvalid', 'The runtime root is invalid.');
    await safePath(path.dirname(root), 'directory');
  }
  return { owner, root, retentionHours: options.retentionHours === undefined ? 72 : options.retentionHours,
    sourceIdentity: options.sourceIdentity, table: undefined };
}

async function privateDirectory(directory) {
  await fs.mkdir(directory, { mode: 0o700 });
  await protectPrivatePath(directory, 'directory');
}

async function prepareRoot(context) {
  if (process.platform === 'win32') {
    const existing = await fs.lstat(context.root).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!existing) {
      const created = await fs.mkdtemp(path.win32.toNamespacedPath(`${context.root}-`));
      const staging = path.join(path.dirname(context.root), path.basename(created));
      try {
        await protectPrivatePath(staging, 'directory');
        // MoveFile publishes without replacing an existing resource.
        // Publish the protected root only if no file or directory occupies it.
        try {
          await windowsNativeOperation('rootPublish', { source: staging, destination: context.root });
        } catch (error) {
          const published = await fs.lstat(context.root).catch((probe) => { if (probe.code === 'ENOENT') return null; throw probe; });
          if (!published) throw error;
        }
      } finally {
        // Only this invocation's empty staging directory may be removed.
        await fs.rmdir(staging).catch((error) => { if (error.code !== 'ENOENT') throw error; });
      }
    }
  } else {
    try { await privateDirectory(context.root); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  await verifyPrivatePath(context.root, 'directory', context.owner);
}

export function generateOpaqueId(byteLength, nextBytes = randomBytes) {
  let id;
  do {
    id = nextBytes(byteLength).toString('base64url');
  } while (id.startsWith('-'));
  return id;
}

export async function createRun(context, name, workspace, installedIdentity = context.sourceIdentity, { executor, model, communication = false } = {}) {
  if (!absolutePath(workspace) || !identifier(executor) || model !== undefined && !identifier(model)
      || name != null && !label(name) || typeof communication !== 'boolean' || !sameSourceIdentity(installedIdentity, installedIdentity)) {
    fail('runUnavailable', 'The supplied execution selection or installed identity is invalid.');
  }
  await prepareRoot(context);
  const id = generateOpaqueId(8);
  const key = randomBytes(16).toString('base64url');
  const handle = `aw8-${id}-${key}`;
  const entryDirectory = path.join(context.root, id);
  const containerDirectory = path.join(entryDirectory, 'executions');
  await privateDirectory(entryDirectory);
  await privateDirectory(containerDirectory);
  return prepareExecution(context, { id, key, owner: context.owner, name: name ?? `agent-${id.slice(-8)}`, workspace, installedIdentity, executor, ...(model === undefined ? {} : { model }), createdAt: Date.now() }, { entryDirectory, containerDirectory, handle }, communication);
}

async function prepareExecution(context, stable, paths, communication) {
  const executionId = generateOpaqueId(16);
  const directory = path.join(paths.containerDirectory, executionId);
  await privateDirectory(directory);
  const children = [...(communication ? ['events', 'outbox', 'gaps'] : []), 'adapter'].map((part) => path.join(directory, part));
  for (const target of children) await fs.mkdir(target, { mode: 0o700 });
  await protectPrivatePaths(children.map((target) => ({ target, kind: 'directory' })));
  const meta = { schema: RUN_SCHEMA, ...stable, executionId, communication,
    token: randomBytes(24).toString('hex'), worker: null, processes: [],
    terminalAt: null, localTreeStopped: false };
  const snapshot = { state: 'starting', sequence: 1, ready: false, initialization: null, initializationSequence: 0,
    answerKind: 'missing', answerBytes: 0, awaitingParent: false, lastDeliveredSeq: 0 };
  await atomicJsonFiles([
    { target: path.join(directory, 'owner.json'), value: meta },
    { target: path.join(directory, 'snapshot.json'), value: snapshot },
  ]);
  return { ...paths, directory, meta, snapshot };
}

export async function createExecution(context, previous, { communication = false } = {}) {
  const entry = await readEntry(context, previous.meta.id);
  if (entry.key !== previous.meta.key || entry.executionId !== previous.meta.executionId) fail('runUnavailable', 'The current execution changed.');
  if (typeof communication !== 'boolean') fail('runUnavailable', 'The communication setting is invalid.');
  const paths = executionPaths(context, previous.directory);
  await verifyPrivatePath(paths.containerDirectory, 'directory', context.owner);
  // Never recreate the container: a successful empty-container cleanup wins.
  const { id, key, owner, name, workspace, installedIdentity, executor, model, createdAt } = entry;
  return prepareExecution(context, { id, key, owner, name, workspace, installedIdentity, executor, ...(model === undefined ? {} : { model }), createdAt }, {
    entryDirectory: paths.entryDirectory, containerDirectory: paths.containerDirectory, handle: previous.handle,
  }, communication);
}

export async function publishRun(context, run) {
  const verified = await readExecution(context, run.directory, { entry: false });
  if (verified.meta.token !== run.meta.token) fail('runUnavailable', 'The run ownership changed.');
  const { id, key, owner, name, workspace, executor, model, installedIdentity, executionId, createdAt } = verified.meta;
  await atomicJson(path.join(verified.entryDirectory, 'current.json'), { schema: RUN_SCHEMA, id, key, owner, name,
    workspace, executor, ...(model === undefined ? {} : { model }), installedIdentity, executionId, createdAt, updatedAt: Math.max(Date.now(), createdAt) });
}

export async function touchEntry(context, run) {
  try {
    const entry = await readEntry(context, run.meta.id);
    if (entry.key !== run.meta.key) return;
    const now = new Date();
    await fs.utimes(path.join(context.root, entry.id, 'current.json'), now, now);
  } catch { /* Entry freshness is only a best-effort cleanup hint. */ }
}

async function readEntry(context, id) {
  if (!runId(id)) fail('runUnavailable', 'The run is unavailable.');
  const entryDirectory = path.join(context.root, id);
  try {
    await verifyPrivatePaths([
      { target: context.root, kind: 'directory' },
      { target: entryDirectory, kind: 'directory' },
      { target: path.join(entryDirectory, 'current.json'), kind: 'file' },
    ], context.owner);
    return await readVerifiedEntry(context, id);
  } catch { fail('runUnavailable', 'The run ownership cannot be verified.'); }
}

async function readVerifiedEntry(context, id) {
  const entry = await readJson(path.join(context.root, id, 'current.json'), 16384);
  if (entry.schema !== RUN_SCHEMA || entry.id !== id || !runKeyPattern.test(entry.key ?? '') ||
    !runKeyPattern.test(entry.executionId ?? '') || !label(entry.name) || !identifier(entry.executor) ||
    Object.hasOwn(entry, 'model') && !identifier(entry.model) || !absolutePath(entry.workspace) ||
    !epochMs(entry.createdAt) || !epochMs(entry.updatedAt) || entry.updatedAt < entry.createdAt ||
    !sameSourceIdentity(entry.installedIdentity, entry.installedIdentity) ||
    JSON.stringify(entry.owner) !== JSON.stringify(context.owner)) fail('runUnavailable', 'The run entry is invalid.');
  return entry;
}

function executionPaths(context, directory) {
  const containerDirectory = path.dirname(directory);
  const entryDirectory = path.dirname(containerDirectory);
  const id = path.basename(entryDirectory);
  if (!path.isAbsolute(directory) || path.normalize(directory) !== directory || !runKeyPattern.test(path.basename(directory)) ||
    path.basename(containerDirectory) !== 'executions' || !runId(id) || path.dirname(entryDirectory) !== context.root) fail('runUnavailable', 'The execution path is invalid.');
  return { id, directory, entryDirectory, containerDirectory };
}

function executionResources(context, paths) {
  return [{ target: context.root, kind: 'directory' }, { target: paths.entryDirectory, kind: 'directory' },
    { target: paths.containerDirectory, kind: 'directory' }, { target: paths.directory, kind: 'directory' },
    { target: path.join(paths.directory, 'owner.json'), kind: 'file' }];
}

async function readVerifiedExecution(context, paths, entry) {
  const { directory, id } = paths;
  try {
    const meta = await readJson(path.join(directory, 'owner.json'), 1024 * 1024);
    if (meta.schema !== RUN_SCHEMA || meta.id !== id || meta.executionId !== path.basename(directory) || !runKeyPattern.test(meta.key ?? '') ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(meta.name ?? '') ||
      !/^[a-f0-9]{48}$/.test(meta.token ?? '') || JSON.stringify(meta.owner) !== JSON.stringify(context.owner) ||
      !absolutePath(meta.workspace) || !identifier(meta.executor) || !epochMs(meta.createdAt) || typeof meta.communication !== 'boolean' ||
      !Array.isArray(meta.processes) || !(meta.terminalAt === null || Number.isSafeInteger(meta.terminalAt) && meta.terminalAt >= 0) ||
      !(meta.processLaunchStarted === undefined || typeof meta.processLaunchStarted === 'boolean')) {
      fail('runUnavailable', 'The run ownership information is invalid.');
    }
    if (entry && (entry.key !== meta.key || entry.name !== meta.name || entry.workspace !== meta.workspace || entry.executor !== meta.executor ||
      entry.model !== meta.model || entry.createdAt !== meta.createdAt || !isDeepStrictEqual(entry.installedIdentity, meta.installedIdentity))) fail('runUnavailable', 'The run ownership changed.');
    return { ...paths, meta, ...(entry ? { entry } : {}), handle: `aw8-${id}-${meta.key}` };
  } catch { fail('runUnavailable', 'The run ownership cannot be verified.'); }
}

export async function readExecution(context, directory, { entry = true } = {}) {
  try {
    const paths = executionPaths(context, directory);
    const current = entry ? await readEntry(context, paths.id) : undefined;
    await verifyPrivatePaths(executionResources(context, paths), context.owner);
    return await readVerifiedExecution(context, paths, current);
  } catch { fail('runUnavailable', 'The execution ownership cannot be verified.'); }
}

export async function readOwner(context, id) {
  try {
    const entry = await readEntry(context, id);
    const directory = path.join(context.root, id, 'executions', entry.executionId);
    const paths = executionPaths(context, directory);
    await verifyPrivatePaths(executionResources(context, paths), context.owner);
    return await readVerifiedExecution(context, paths, entry);
  } catch { fail('runUnavailable', 'The run ownership cannot be verified.'); }
}

async function verifiedBatch(context, items, resourcesFor) {
  if (items.length === 0) return [];
  const resources = new Map();
  for (const item of items) for (const resource of resourcesFor(item)) resources.set(resource.target, resource);
  try {
    await verifyPrivatePaths([...resources.values()], context.owner);
    return items;
  } catch {
    if (items.length === 1) return [];
    const mid = Math.floor(items.length / 2);
    const first = await verifiedBatch(context, items.slice(0, mid), resourcesFor);
    const second = await verifiedBatch(context, items.slice(mid), resourcesFor);
    return [...first, ...second];
  }
}

async function readOwners(context, ids) {
  const unique = [...new Set(ids)];
  const missing = () => ({ error: new RuntimeError('runUnavailable', 'The run ownership cannot be verified.') });
  if (unique.length <= 1) {
    const results = new Map();
    for (const id of unique) {
      try { results.set(id, { run: await readOwner(context, id) }); }
      catch (error) { results.set(id, { error }); }
    }
    return results;
  }
  const results = new Map(unique.map((id) => [id, missing()]));
  const verifiedIds = await verifiedBatch(context, unique, (id) => [
    { target: context.root, kind: 'directory' },
    { target: path.join(context.root, id), kind: 'directory' },
    { target: path.join(context.root, id, 'current.json'), kind: 'file' },
  ]);
  const prepared = [];
  for (const id of verifiedIds) {
    try {
      const entry = await readVerifiedEntry(context, id);
      const paths = executionPaths(context, path.join(context.root, id, 'executions', entry.executionId));
      prepared.push({ entry, paths });
    } catch { /* Keep the unavailable result for an unreadable entry. */ }
  }
  const verifiedExecutions = await verifiedBatch(context, prepared, ({ paths }) => executionResources(context, paths));
  for (const { entry, paths } of verifiedExecutions) {
    try { results.set(paths.id, { run: await readVerifiedExecution(context, paths, entry) }); }
    catch (error) { results.set(paths.id, { error }); }
  }
  return results;
}

// Evidence belongs only to this read batch. A later poll calls this again;
// scans never pass their evidence into a command or a destructive operation.
export async function openRuns(context, handles) {
  const parsed = new Map();
  const results = new Map();
  for (const handle of handles) {
    try { parsed.set(handle, parseHandle(handle)); }
    catch (error) { results.set(handle, { error }); }
  }
  const owners = await readOwners(context, [...parsed.values()].map(({ id }) => id));
  for (const [handle, { id, key }] of parsed) {
    try {
      const { run, error } = owners.get(id);
      if (error) throw error;
      if (run.meta.key !== key) fail('runUnavailable', 'The run handle is unavailable.');
      results.set(handle, { run });
    } catch (error) { results.set(handle, { error }); }
  }
  return results;
}

export async function openRun(context, handle, { executionId } = {}) {
  const parsed = parseHandle(handle);
  if (executionId === undefined) {
    const run = await readOwner(context, parsed.id);
    if (run.meta.key !== parsed.key) fail('runUnavailable', 'The run handle is unavailable.');
    return run;
  }
  if (!runKeyPattern.test(executionId)) fail('runUnavailable', 'The execution identity is invalid.');
  const entry = await readEntry(context, parsed.id);
  if (entry.key !== parsed.key) fail('runUnavailable', 'The run handle is unavailable.');
  const run = await readExecution(context, path.join(context.root, parsed.id, 'executions', executionId), { entry: true });
  if (run.meta.key !== parsed.key) fail('runUnavailable', 'The run handle is unavailable.');
  return run;
}

export const expired = (meta, now = Date.now(), context) => {
  const ttl = retentionMilliseconds(context, meta);
  return ttl !== undefined && Number.isSafeInteger(meta.terminalAt) && meta.terminalAt >= 0 && now - meta.terminalAt >= ttl;
};
export function checkExpiry(meta, context) {
  if (expired(meta, Date.now(), context)) fail('runExpired', 'The run result has expired.');
}

const safeDiagnosticToken = (value) => typeof value === 'string' && /^[a-z][A-Za-z0-9]{1,31}$/u.test(value);

function observationFailureDetail(error) {
  const nativeFailure = error?.nativeFailure;
  if (!nativeFailure || typeof nativeFailure !== 'object') return null;
  const diagnostic = {
    ...(safeDiagnosticToken(nativeFailure.operation) ? { operation: nativeFailure.operation } : {}),
    ...(safeDiagnosticToken(nativeFailure.reason) ? { reason: nativeFailure.reason } : {}),
    ...(Number.isSafeInteger(nativeFailure.exitCode) ? { exitCode: nativeFailure.exitCode } : {}),
    ...(safeDiagnosticToken(nativeFailure.detail) ? { detail: nativeFailure.detail } : {}),
  };
  return Object.keys(diagnostic).length ? JSON.stringify(diagnostic) : null;
}

async function getTable(context, identities) {
  const requiredPids = [...new Set([process.pid, ...identities.map((identity) => identity?.pid).filter((pid) => Number.isSafeInteger(pid) && pid > 0)])];
  const previous = context.tableEvidence && context.tableEvidence.table === context.table ? context.tableEvidence.requiredPids : [];
  const checked = new Set([...previous, ...(context.table?.map((row) => row.pid) ?? [])]);
  if (!context.table || process.platform === 'win32' && requiredPids.some((pid) => !checked.has(pid))) {
    try {
      const requested = [...new Set([...previous, ...requiredPids])];
      context.table = await processTable(requested);
      context.tableEvidence = { table: context.table, requiredPids: requested };
    }
    catch (error) {
      const detail = observationFailureDetail(error);
      fail('runObservationFailed', detail
        ? `The original worker identity could not be checked. ${detail}`
        : 'The original worker identity could not be checked.');
    }
  }
  return context.table;
}

export async function workerAlive(context, meta) {
  if (!Number.isSafeInteger(meta.worker?.pid) || !meta.worker?.started) fail('runObservationFailed', 'The worker startup identity is unavailable.');
  return (await getTable(context, [meta.worker])).some((row) => row.pid === meta.worker.pid && row.started === meta.worker.started);
}

export async function confirmedTreeStopped(context, meta) {
  // The worker must have confirmed the tree stopped, and all recorded
  // process identities must still be absent from the current process table.
  if (!meta.localTreeStopped) return false;
  const identities = [meta.worker, ...meta.processes];
  const table = await getTable(context, identities);
  return identities.every((identity) => Number.isSafeInteger(identity?.pid) && identity.pid > 0 &&
    typeof identity.started === 'string' && identity.started.length > 0 &&
    !table.some((row) => row.pid === identity.pid && row.started === identity.started));
}

async function refreshOwner(context, run) {
  const latest = await readExecution(context, run.directory);
  if (latest.meta.key !== run.meta.key || latest.meta.token !== run.meta.token) fail('runUnavailable', 'The run ownership changed.');
  return latest.meta;
}

function needsOwnerRefresh(meta, result) {
  return meta.terminalAt === null || Boolean(result?.localTreeStopped && !meta.localTreeStopped);
}

async function fixLostTime(context, run, readOnly) {
  if (run.meta.terminalAt !== null) return run.meta;
  // The worker can commit its clock while the parent observes its exit. Its
  // last owner record is authoritative once that worker is no longer alive.
  const meta = await refreshOwner(context, run);
  if (meta.terminalAt !== null || readOnly) return meta;
  const stamped = { ...meta, terminalAt: Date.now() };
  try { await atomicJson(path.join(run.directory, 'owner.json'), stamped); }
  catch { fail('runStateUnavailable', 'The fixed terminal time could not be saved.'); }
  return stamped;
}

export async function recordFiles(run, part) {
  const directory = path.join(run.directory, part);
  await safePath(directory, 'directory');
  const entries = await fs.readdir(directory, { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile() || !recordName.test(entry.name) && !entry.name.endsWith('.tmp'))) {
    fail('runStateUnavailable', 'A run queue contains an invalid resource.');
  }
  return entries.filter((entry) => recordName.test(entry.name)).map((entry) => entry.name).sort();
}

export async function readRecord(run, part, name) {
  if (!recordName.test(name)) fail('runStateUnavailable', 'A run record name is invalid.');
  return readJson(path.join(run.directory, part, name), 262144);
}

export async function saveGap(run, name, input, status, code, message) {
  const gap = { id: input.id, text: input.text, status, code, ...(message ? { message } : {}) };
  await atomicJson(path.join(run.directory, 'gaps', name), gap);
  await fs.unlink(path.join(run.directory, 'outbox', name)).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  return gap;
}

export async function classifyVanishedFileError(target, error, owner, { nativeOperation } = {}) {
  const isLeafPathMissing = error?.code === 'pathMissing' && error.missingLeaf === true;
  const isRawEnoent = error?.code === 'ENOENT';
  const isNativeLeafExit = error?.code === 'platformOperationFailed'
    && owner?.kind === 'windows'
    && nativeOperation !== undefined
    && error.nativeFailure?.operation === nativeOperation
    && error.nativeFailure?.reason === 'processExit'
    && error.nativeFailure?.exitCode === 250;
  if (!isLeafPathMissing && !isRawEnoent && !isNativeLeafExit) return 'rethrow';
  // A live worker unlinks superseded answer.md/draft.md across turns. Confirm
  // the leaf is ENOENT first, then verify the execution directory still exists
  // so removing the run directory cannot be mistaken for turn rotation.
  const probe = await fs.lstat(target).then(() => 'present', (failure) => (failure.code === 'ENOENT' ? 'missing' : 'error'));
  if (probe === 'missing') {
    const parentOk = await fs.lstat(path.dirname(target))
      .then((stat) => stat.isDirectory() && !stat.isSymbolicLink(), () => false);
    return parentOk ? 'missing' : 'rethrow';
  }
  if (probe === 'present' && !isNativeLeafExit) return 'recreated';
  return 'rethrow';
}

async function privateFile(run, name, { allowVanished = false } = {}) {
  const target = path.join(run.directory, name);
  for (let attempt = 0; attempt < 3; attempt++) {
    const stat = await fs.lstat(target).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!stat) return null;
    try {
      await verifyPrivatePath(target, 'file', run.meta.owner);
      return { path: target, bytes: stat.size };
    } catch (error) {
      if (!allowVanished) throw error;
      const outcome = await classifyVanishedFileError(target, error, run.meta.owner, { nativeOperation: 'aclVerify' });
      if (outcome === 'missing') return null;
      if (outcome === 'recreated' && attempt < 2) continue;
      throw error;
    }
  }
  return null;
}

export async function readExecutionBinding(run) {
  const file = await privateFile(run, 'binding.json');
  if (!file) return null;
  const { recoverable, ...binding } = await readJson(file.path, 4096);
  if (typeof recoverable !== 'boolean') fail('runStateUnavailable', 'The run binding is invalid.');
  if (Object.keys(binding).length) validateBinding(binding);
  return { ...binding, recoverable };
}

export async function readExecutionRecovery(run) {
  const file = await privateFile(run, 'recovery.json');
  if (!file) return null;
  const value = await readJson(file.path, 262144);
  if (!fields(value, ['schema', 'status', 'turnStatus', 'turnId', 'bytes', 'recoveredAt', 'diagnostics'])
      || value.schema !== RUN_SCHEMA || !['recovered', 'incomplete'].includes(value.status) || !TURN_STATUSES.includes(value.turnStatus)
      || Object.hasOwn(value, 'turnId') && !identifier(value.turnId) || !epochMs(value.bytes)
      || !epochMs(value.recoveredAt)) fail('runStateUnavailable', 'The recovery metadata is invalid.');
  if (value.diagnostics !== undefined) validateDiagnostics(value.diagnostics);
  return value;
}

export async function readExecutionAnswer(run, { allowVanished = false } = {}) {
  const final = await privateFile(run, 'answer.md', { allowVanished });
  if (final) return { ...final, kind: 'complete', source: 'live' };
  const recovered = await privateFile(run, 'recovered.md');
  if (recovered) {
    const metadata = await readExecutionRecovery(run).catch(() => null);
    if (metadata) {
      const kind = metadata.status === 'recovered' ? 'complete' : 'draft';
      return { ...recovered, kind, source: 'recovered' };
    }
  }
  const draft = await privateFile(run, 'draft.md', { allowVanished });
  return draft ? { ...draft, kind: 'draft', source: 'live' } : { kind: 'missing', bytes: 0 };
}

export async function saveRecovery(context, run, frame, { environment, secretValues, turnId } = {}) {
  validateRecovery(frame);
  if (!['recovered', 'incomplete'].includes(frame.status) || !frame.text?.trim()) {
    fail('recoveryFailed', 'There is no recovery text to save.');
  }
  const latest = await readExecution(context, run.directory);
  if (latest.meta.token !== run.meta.token || latest.meta.key !== run.meta.key) fail('runUnavailable', 'The execution ownership changed.');
  const previous = await readExecutionAnswer(latest);
  if (previous.kind === 'complete' || previous.source === 'recovered' && frame.status === 'incomplete') return previous;
  if (await workerAlive({ ...context, table: undefined }, latest.meta)) fail('recoveryWorkerAlive', 'Recovery requires the worker to have exited.');
  const binding = await readExecutionBinding(latest);
  const recoveredTurnId = turnId ?? binding?.turnId;
  if (recoveredTurnId !== undefined && !identifier(recoveredTurnId)) fail('recoveryFailed', 'The recovery turn identity is invalid.');
  // The adapter only supplies evidence about the exact requested binding.
  if (turnId !== undefined && binding?.turnId !== undefined && turnId !== binding.turnId) fail('recoveryAmbiguous', 'The recovery turn does not match the execution binding.');
  const content = redact(frame.text, environment, secretValues);
  const diagnostics = frame.diagnostics && sanitizeDiagnostics(frame.diagnostics, environment, secretValues);
  const metadata = { schema: RUN_SCHEMA, status: frame.status, turnStatus: frame.turnStatus ?? 'unknown',
    ...(recoveredTurnId ? { turnId: recoveredTurnId } : {}), bytes: Buffer.byteLength(content), recoveredAt: Date.now(),
    ...(diagnostics?.length ? { diagnostics } : {}) };
  // Recovery has its own files. Publish the metadata last so interrupted
  // first writes have no effect on the answer selection.
  await atomicFiles([
    { target: path.join(latest.directory, 'recovered.md'), content },
    { target: path.join(latest.directory, 'recovery.json'), content: `${JSON.stringify(metadata)}\n` },
  ]);
  return readExecutionAnswer(latest);
}

const FINAL_FIELDS = ['schema', 'state', 'answerKind', 'answerBytes', 'generationStarted', 'backendExitCode', 'localTreeStopped',
  'mirrorOutputPath', 'mirrorOutputWritten', 'code', 'message', 'model', 'remoteStopConfirmed', 'initialization', 'diagnostics'];

export function validateExecutionFinal(value) {
  if (!fields(value, FINAL_FIELDS) || value.schema !== RUN_SCHEMA || !terminal(value.state)
      || !['complete', 'draft', 'missing'].includes(value.answerKind) || !epochMs(value.answerBytes)
      || value.answerKind === 'missing' && value.answerBytes !== 0 || ![true, false, null].includes(value.generationStarted)
      || !(value.backendExitCode === null || Number.isSafeInteger(value.backendExitCode)) || typeof value.localTreeStopped !== 'boolean'
      || Object.hasOwn(value, 'code') && !code(value.code) || value.state !== 'completed' && !code(value.code)
      || value.state === 'completed' && (value.answerKind !== 'complete' || value.generationStarted !== true || value.backendExitCode !== 0)
      || Object.hasOwn(value, 'message') && (!text(value.message) || Buffer.byteLength(value.message) > LIMITS.messageBytes)
      || Object.hasOwn(value, 'model') && !identifier(value.model)
      || Object.hasOwn(value, 'remoteStopConfirmed') && typeof value.remoteStopConfirmed !== 'boolean'
      || Object.hasOwn(value, 'mirrorOutputPath') && !absolutePath(value.mirrorOutputPath)
      || Object.hasOwn(value, 'mirrorOutputWritten') && typeof value.mirrorOutputWritten !== 'boolean') {
    fail('runStateUnavailable', 'The execution final metadata is invalid.');
  }
  if (Object.hasOwn(value, 'initialization')) validateInitialization(value.initialization);
  if (Object.hasOwn(value, 'diagnostics')) validateDiagnostics(value.diagnostics);
  return value;
}

export async function readFinal(run) {
  const file = await privateFile(run, 'final.json');
  return file && validateExecutionFinal(await readJson(file.path, 262144));
}

export async function readSnapshot(run) {
  const file = await privateFile(run, 'snapshot.json');
  const snapshot = file && await readJson(file.path, 16384);
  if (!snapshot || !['starting', 'running', 'closing', ...STATES].includes(snapshot.state)
      || !epochMs(snapshot.sequence) || typeof snapshot.ready !== 'boolean'
      || !(snapshot.initialization === null || validateInitialization(snapshot.initialization))
      || !epochMs(snapshot.initializationSequence)
      || Object.hasOwn(snapshot, 'awaitingParent') && typeof snapshot.awaitingParent !== 'boolean'
      || Object.hasOwn(snapshot, 'lastDeliveredSeq') && !epochMs(snapshot.lastDeliveredSeq)) fail('runStateUnavailable', 'The execution snapshot is invalid.');
  if (snapshot.diagnostics !== undefined) validateDiagnostics(snapshot.diagnostics);
  return snapshot;
}

export async function observeRun(context, run, { allowExpired = false, workerChild, readOnly = false } = {}) {
  if (!allowExpired) checkExpiry(run.meta, context);
  let current = run;
  const isWorkerAlive = () => workerChild?.processIdentity && workerChild.processIdentity === current.meta.worker
    ? workerChild.exitCode === null && workerChild.signalCode === null
    : workerAlive(context, current.meta);
  let snapshot = await readSnapshot(current);
  let result = await readFinal(current).catch(() => null);
  if (result && needsOwnerRefresh(current.meta, result)) {
    // The worker commits owner.json before final.json. Refresh stale owner metadata
    // observed before final.json appeared so localTreeStopped, terminalAt, and
    // tracked processes reflect the committed terminal state.
    current = { ...current, meta: await refreshOwner(context, current) };
    if (!allowExpired) checkExpiry(current.meta, context);
  }
  if (!result && !expired(current.meta, Date.now(), context) && !await isWorkerAlive()) {
    current = { ...current, meta: await fixLostTime(context, current, readOnly) };
    if (!allowExpired) checkExpiry(current.meta, context);
    // After exit, the worker can no longer race this final metadata read.
    result = await readFinal(current).catch(() => null);
    if (result && needsOwnerRefresh(current.meta, result)) {
      current = { ...current, meta: await refreshOwner(context, current) };
      if (!allowExpired) checkExpiry(current.meta, context);
    }
    if (!result && !expired(current.meta, Date.now(), context)) {
      const complete = await privateFile(current, 'answer.md');
      const draft = complete ? null : await privateFile(current, 'draft.md');
      result = { schema: RUN_SCHEMA, state: 'unknown', generationStarted: null, backendExitCode: null,
        localTreeStopped: current.meta.localTreeStopped, answerKind: complete ? 'complete' : draft ? 'draft' : 'missing',
        answerBytes: complete?.bytes ?? draft?.bytes ?? 0,
        code: 'workerLost', message: 'The worker exited before publishing final metadata.' };
      if (!readOnly) {
        // Publish final.json before draining outbox/ so awaitingParentSnapshot
        // cannot observe an emptied outbox without seeing the terminal final record.
        await atomicJson(path.join(current.directory, 'final.json'), validateExecutionFinal(result));
        const touched = new Date();
        await fs.utimes(current.entryDirectory, touched, touched).catch(() => {});
        if (current.meta.communication) {
          for (const name of await recordFiles(current, 'outbox')) {
            const input = await readRecord(current, 'outbox', name).catch((error) => (error.code === 'ENOENT' ? null : Promise.reject(error)));
            if (!input) continue;
            const status = input.phase === 'queued' ? 'notSubmitted' : 'unknown';
            await saveGap(current, name, input, status, status === 'unknown' ? 'inputDeliveryUnknown' : 'workerLost');
          }
        }
      }
    }
  }
  if (!result && terminal(snapshot.state)) fail('runStateUnavailable', 'The terminal result is unreadable.');
  if (result) snapshot = { ...snapshot, state: result.state,
    ...(result.initialization ? { initialization: result.initialization,
      initializationSequence: snapshot.initialization === null ? snapshot.sequence + 1 : snapshot.initializationSequence } : {}) };
  return { ...current, snapshot, result, answer: await readExecutionAnswer(current, { allowVanished: !result }) };
}

function eventSequence(name) {
  const seq = Number(name.match(/^([0-9]{16})-[a-f0-9]{16}\.json$/)?.[1]);
  if (!epochMs(seq) || seq === 0) fail('runStateUnavailable', 'The event sequence is invalid.');
  return seq;
}

export async function latestEventSequence(run) {
  const last = (await recordFiles(run, 'events')).at(-1);
  return last === undefined ? 0 : eventSequence(last);
}

export async function readEvents(run, { sinceSeq = 0 } = {}) {
  if (!epochMs(sinceSeq)) fail('sequenceInvalid', 'The event cursor must be a nonnegative integer.');
  if (!run.meta.communication) return [];
  const pending = (await recordFiles(run, 'events')).map((name) => ({ name, seq: eventSequence(name) }))
    .filter(({ seq }) => seq > sinceSeq);
  const directory = path.join(run.directory, 'events');
  await verifyPrivatePaths([{ target: directory, kind: 'directory' }, ...pending.map(({ name }) => ({
    target: path.join(directory, name), kind: 'file',
  }))], run.meta.owner);
  const events = [];
  for (const { name, seq } of pending) events.push({ ...await readRecord(run, 'events', name), seq });
  return events;
}

export async function listRuns(context, { workspace = process.cwd(), allWorkspaces = false, state, limit = 20 } = {}) {
  if (!Number.isSafeInteger(limit) || limit <= 0) fail('limitInvalid', 'The run limit must be a positive integer.');
  if (!allWorkspaces) workspace = await fs.realpath(workspace);
  let ids;
  try {
    await verifyPrivatePath(context.root, 'directory', context.owner);
    const entries = (await fs.readdir(context.root, { withFileTypes: true }))
      .filter((item) => item.isDirectory() && runId(item.name));
    const candidates = await Promise.all(entries.map(async ({ name: id }) => {
      const [dirStat, currentStat] = await Promise.all([
        fs.lstat(path.join(context.root, id), { bigint: true }).catch(() => null),
        fs.lstat(path.join(context.root, id, 'current.json'), { bigint: true }).catch(() => null),
      ]);
      const dirMtime = dirStat?.mtimeNs ?? 0n;
      const currentMtime = currentStat?.mtimeNs ?? 0n;
      return { id, mtime: dirMtime > currentMtime ? dirMtime : currentMtime };
    }));
    candidates.sort((left, right) => left.mtime === right.mtime ? left.id.localeCompare(right.id) : left.mtime > right.mtime ? -1 : 1);
    ids = candidates.slice(0, 256).map(({ id }) => id);
  } catch { return []; }
  const owners = await readOwners(context, ids);
  const effectiveUpdatedAt = (run) => Math.max(run.entry.updatedAt, run.meta.terminalAt ?? 0);
  const ordered = [...owners.values()].map(({ run }) => run).filter((run) => run
    && sameSourceIdentity(run.entry.installedIdentity, context.sourceIdentity)
    && (allWorkspaces || run.entry.workspace === workspace) && !expired(run.meta, Date.now(), context))
    .sort((left, right) => effectiveUpdatedAt(right) - effectiveUpdatedAt(left) || left.handle.localeCompare(right.handle));
  const result = [];
  let remainingActive = ordered.reduce((count, run) => count + (run.meta.terminalAt === null ? 1 : 0), 0);
  for (const run of ordered) {
    const active = run.meta.terminalAt === null;
    if (active) remainingActive--;
    // Already-terminal runs cannot gain a newer terminalAt; once limit entries
    // are collected, only initially-active runs can still outrank them.
    if (result.length >= limit && !active) {
      if (remainingActive === 0) break;
      continue;
    }
    try {
      let current = run;
      let final = await readFinal(current);
      let snapshot = null;
      let workerDead = false;
      if (!final) {
        snapshot = await readSnapshot(current);
        if (terminal(snapshot.state)) {
          final = await readFinal(current);
          if (!final) continue;
        } else if (current.meta.worker && !await workerAlive(context, current.meta)) {
          workerDead = true;
          final = await readFinal(current);
        }
      }
      if ((final && needsOwnerRefresh(current.meta, final)) || (workerDead && current.meta.terminalAt === null)) {
        current = { ...current, meta: await refreshOwner(context, current) };
        if (expired(current.meta, Date.now(), context)) continue;
      }
      const currentState = final?.state ?? (workerDead ? 'unknown' : snapshot.state);
      if (state !== undefined && state !== currentState) continue;
      const answer = await readExecutionAnswer(current, { allowVanished: !final && !terminal(currentState) });
      const { name, executor, executionId, workspace: runWorkspace } = current.entry;
      const model = final?.model ?? current.entry.model;
      result.push({ handle: current.handle, name, executor, ...(model === undefined ? {} : { model }), updatedAt: effectiveUpdatedAt(current), executionId,
        workspace: runWorkspace, state: currentState, answerKind: answer.kind, answerBytes: answer.bytes,
        ...(answer.path ? { answerPath: answer.path, source: answer.source } : {}), localTreeStopped: current.meta.localTreeStopped === true });
      if (result.length >= limit && remainingActive === 0) break;
    } catch { /* Invalid or unavailable entries are omitted. */ }
  }
  result.sort((left, right) => right.updatedAt - left.updatedAt || left.handle.localeCompare(right.handle));
  return result.slice(0, limit);
}

export async function removeScratch(run) {
  if (!run.meta.localTreeStopped) return false;
  for (const part of ['adapter', 'bridge']) {
    const directory = path.join(run.directory, part);
    const entry = await fs.lstat(directory).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });
    if (!entry) continue;
    await verifyPrivatePath(directory, 'directory', run.meta.owner);
    await assertNoReparseTree(directory);
    await fs.rm(directory, { recursive: true });
  }
  return true;
}

export async function removeExecution(context, run) {
  const latest = await readExecution(context, run.directory, { entry: false });
  if (latest.meta.key !== run.meta.key || latest.meta.token !== run.meta.token) fail('runUnavailable', 'The execution ownership changed.');
  await assertNoReparseTree(run.directory);
  await fs.rm(run.directory, { recursive: true });
}

export async function removeExpired(context, run) {
  if (!expired(run.meta, Date.now(), context)) return false;
  const latest = await readExecution(context, run.directory);
  if (latest.meta.key !== run.meta.key || latest.meta.token !== run.meta.token ||
    latest.meta.terminalAt !== run.meta.terminalAt || latest.meta.localTreeStopped !== run.meta.localTreeStopped ||
    JSON.stringify(latest.meta.worker) !== JSON.stringify(run.meta.worker) ||
    JSON.stringify(latest.meta.processes) !== JSON.stringify(run.meta.processes) || !expired(latest.meta, Date.now(), context)) return false;
  if (!await confirmedTreeStopped(context, latest.meta)) return false;
  await removeExecution(context, latest);
  return true;
}

function metadataExpired(stat, context, now = Date.now()) {
  const ttl = retentionMilliseconds(context);
  const age = now - stat.mtimeMs;
  return ttl !== undefined && Number.isFinite(stat.mtimeMs) && age > CACHE_MS && age / 2 > ttl;
}

async function removeEntry(context, id, entry, initialStat) {
  const entryDirectory = path.join(context.root, id);
  const current = path.join(entryDirectory, 'current.json');
  const latest = await readEntry(context, id);
  const stat = await fs.lstat(current);
  if (JSON.stringify(latest) !== JSON.stringify(entry) || stat.mtimeMs !== initialStat.mtimeMs || !metadataExpired(stat, context)) return;
  const container = path.join(entryDirectory, 'executions');
  try {
    await verifyPrivatePath(container, 'directory', context.owner);
    // This non-recursive removal arbitrates with creation of the next execution.
    await fs.rmdir(container);
  } catch (error) {
    if (await fs.lstat(container).then(() => true, (probe) => probe.code !== 'ENOENT')) return;
  }
  await fs.unlink(current);
  await fs.rmdir(entryDirectory);
}

async function scanRun(context, id, prepared) {
  const entry = prepared?.entry ?? await readEntry(context, id);
  if (!sameSourceIdentity(entry.installedIdentity, context.sourceIdentity)) return;
  const entryDirectory = path.join(context.root, id);
  const initialStat = await fs.lstat(path.join(entryDirectory, 'current.json'));
  const container = path.join(entryDirectory, 'executions');
  let executions;
  try {
    if (!prepared) await verifyPrivatePath(container, 'directory', context.owner);
    executions = await fs.readdir(container, { withFileTypes: true });
  } catch (error) {
    if (await fs.lstat(container).then(() => true, (probe) => probe.code !== 'ENOENT')) return;
    executions = [];
  }
  if (executions.length) {
    // A run with any initial content stays in the execution branch this round.
    for (const item of executions) {
      if (!item.isDirectory() || !runKeyPattern.test(item.name)) continue;
      try {
        const directory = path.join(container, item.name);
        await removeExpired(context, prepared?.directory === directory ? prepared : await readExecution(context, directory));
      }
      catch { /* Incomplete, changed, unsafe or active executions are retained. */ }
    }
    return;
  }
  if (metadataExpired(initialStat, context)) await removeEntry(context, id, entry, initialStat);
}

export async function scanExpired(context) {
  if (retentionMilliseconds(context) === undefined) return;
  const lock = path.join(context.root, '.scan-lock');
  let acquired = false;
  try {
    await verifyPrivatePath(context.root, 'directory', context.owner);
    await fs.mkdir(lock, { mode: 0o700 });
    acquired = true;
    await protectPrivatePath(lock, 'directory');
    const entries = await fs.readdir(context.root, { withFileTypes: true });
    const ids = entries.filter((item) => item.isDirectory() && runId(item.name)).slice(0, 128).map((item) => item.name);
    const owners = await readOwners(context, ids);
    for (const id of ids) {
      try { await scanRun(context, id, owners.get(id)?.run); } catch { /* Cleanup cannot affect scheduling. */ }
    }
  } catch { /* An existing scanner, unsafe root or any failure is silent. */ }
  finally { if (acquired) await fs.rmdir(lock).catch(() => {}); }
}

export function launchExpiryScan(context) {
  if (retentionMilliseconds(context) === undefined) return;
  try {
    const entrypoint = fileURLToPath(new URL('../scan-expired.mjs', import.meta.url));
    const snapshot = JSON.stringify({ root: context.root, retentionHours: context.retentionHours, sourceIdentity: context.sourceIdentity });
    const env = { ...process.env };
    delete env.AW_SUBAGENT_PROCESS_TOKEN;
    const child = spawn(process.execPath, [entrypoint, snapshot], { detached: true, stdio: 'ignore', shell: false, windowsHide: true, env });
    child.once('error', () => {});
    child.unref();
  } catch { /* The foreground does not wait for or diagnose cleanup. */ }
}
