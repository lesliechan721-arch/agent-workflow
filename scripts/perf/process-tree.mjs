import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { readNativeTool } from '../../packages/native-runtime/src/reader.mjs';

const DEFAULT_TERMINATION_GRACE_MS = 1_000;
const DEFAULT_CLEANUP_SETTLE_MS = 500;
const DEFAULT_DESCENDANT_SNAPSHOT_TIMEOUT_MS = 500;
const DARWIN_DESCENDANT_SNAPSHOT_TIMEOUT_MS = 5_000;
const DEFAULT_DESCENDANT_MONITOR_INTERVAL_MS = 250;
const TASKKILL_TIMEOUT_MS = 400;
const TEST_RUN_ID_ENV = 'AW_TEST_RUN_ID';
const TEST_TREE_ID_ENV = 'AW_TEST_PROCESS_TREE_ID';
const WINDOWS_JOB_CONFIG_SCHEMA_VERSION = 1;

export class ProcessTreeTimeoutError extends Error {
  constructor(label, timeoutMs, stdout, stderr) {
    super(`${label} exceeded its hard timeout of ${timeoutMs}ms.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    this.name = 'ProcessTreeTimeoutError';
  }
}

export function resolveWindowsJobHelperPath(options = {}) {
  const tool = readNativeTool('windows-job', 'aw.windows-job.v1', options.environment);
  if (tool.state !== 'ready') {
    throw new Error(`Windows Job containment helper is unavailable (${tool.code}).`);
  }
  return tool.executable;
}

export function createWindowsJobInvocation(executable, args, options = {}) {
  if (/\.(?:cmd|bat)$/iu.test(executable)) {
    throw new Error(
      'Windows Job containment requires an executable file; .cmd and .bat targets are unsupported.',
    );
  }
  const config = {
    schemaVersion: WINDOWS_JOB_CONFIG_SCHEMA_VERSION,
    executable,
    args: [...args],
    parentPid: options.parentPid ?? process.pid,
  };
  const encoded = Buffer.from(JSON.stringify(config), 'utf8').toString('base64url');
  return {
    command: options.helperPath ?? resolveWindowsJobHelperPath(options),
    args: ['--config', encoded],
    config,
  };
}

function createTaskkillInvocation(pid, force) {
  return {
    command: 'taskkill',
    args: ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])],
  };
}

function taskkillProcessTree(invocation, signal) {
  return new Promise((resolve, reject) => {
    let killer;
    try {
      killer = spawn(invocation.command, invocation.args, {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch (error) {
      reject(error);
      return;
    }
    let settled = false;
    const finish = (error, succeeded = false) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', abort);
      if (error) {
        reject(error);
      } else {
        resolve(succeeded);
      }
    };
    const abort = () => {
      try {
        killer.kill();
        killer.unref();
      } catch {
        // taskkill already exited.
      }
      finish(signal.reason instanceof Error ? signal.reason : new Error('taskkill aborted'));
    };
    signal.addEventListener('abort', abort, { once: true });
    killer.once('error', (error) => finish(error));
    killer.once('close', (code) => finish(undefined, code === 0));
  });
}

function killDirectChild(child, signal) {
  try {
    child.kill(signal);
  } catch {
    // The child already exited.
  }
}

function childHasExited(child) {
  return child.exitCode !== null || child.signalCode !== null;
}

function killUnverifiedPosixTree(child, signal, rootIdentity, killProcessGroup) {
  if (childHasExited(child)) {
    return;
  }
  if (rootIdentity) {
    killDirectChild(child, signal);
    return;
  }
  try {
    killProcessGroup(child.pid, signal);
  } catch {
    killDirectChild(child, signal);
  }
}

function identityKey(identity) {
  return `${identity.pid}:${identity.startIdentity}`;
}

function sameIdentity(left, right) {
  return Boolean(
    left &&
    right &&
    left.pid === right.pid &&
    left.startIdentity === right.startIdentity,
  );
}

export function parsePosixProcessTree(rootPid, processTable) {
  const identitiesByPid = new Map();
  const childrenByParent = new Map();
  for (const line of processTable.split('\n')) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/u);
    if (!match) {
      continue;
    }
    const identity = {
      pid: Number(match[1]),
      parentPid: Number(match[2]),
      startIdentity: match[3].trim(),
    };
    identitiesByPid.set(identity.pid, identity);
    const children = childrenByParent.get(identity.parentPid) ?? [];
    children.push(identity.pid);
    childrenByParent.set(identity.parentPid, children);
  }

  const descendants = [];
  const visited = new Set([rootPid]);
  const pending = [{ pid: rootPid, depth: 0 }];
  while (pending.length > 0) {
    const parent = pending.pop();
    for (const pid of childrenByParent.get(parent.pid) ?? []) {
      if (visited.has(pid)) {
        continue;
      }
      const identity = identitiesByPid.get(pid);
      if (!identity) {
        continue;
      }
      visited.add(pid);
      const descendant = { ...identity, depth: parent.depth + 1 };
      descendants.push(descendant);
      pending.push(descendant);
    }
  }

  return {
    rootIdentity: identitiesByPid.get(rootPid) ?? null,
    descendants: descendants.sort(
      (left, right) => right.depth - left.depth || right.pid - left.pid,
    ),
    identitiesByPid,
  };
}

export function parseWindowsProcessTree(rootPid, rawProcessTable) {
  const records = Array.isArray(rawProcessTable) ? rawProcessTable : [rawProcessTable];
  const identitiesByPid = new Map();
  const childrenByParent = new Map();
  for (const record of records) {
    if (!record || typeof record !== 'object') continue;
    const pid = Number(record.ProcessId);
    const parentPid = Number(record.ParentProcessId);
    const startIdentity = String(record.CreationDateTicks ?? '').trim();
    if (!Number.isInteger(pid) || !Number.isInteger(parentPid) || !startIdentity) continue;
    const identity = { pid, parentPid, startIdentity };
    identitiesByPid.set(pid, identity);
    const children = childrenByParent.get(parentPid) ?? [];
    children.push(pid);
    childrenByParent.set(parentPid, children);
  }

  const startOrder = (identity) => {
    const value = identity?.startIdentity;
    return value && /^\d+$/u.test(value) ? BigInt(value) : null;
  };
  const descendants = [];
  const unconfirmedDescendants = [];
  const visited = new Set([rootPid]);
  const pending = [{ pid: rootPid, depth: 0, chainVerified: true }];
  while (pending.length > 0) {
    const parent = pending.pop();
    const parentIdentity = identitiesByPid.get(parent.pid);
    const parentOrder = startOrder(parentIdentity);
    for (const pid of childrenByParent.get(parent.pid) ?? []) {
      if (visited.has(pid)) continue;
      visited.add(pid);
      const identity = identitiesByPid.get(pid);
      if (!identity) continue;
      const childOrder = startOrder(identity);
      const chainVerified = Boolean(
        parent.chainVerified &&
        parentOrder !== null &&
        childOrder !== null &&
        childOrder >= parentOrder,
      );
      const descendant = { ...identity, depth: parent.depth + 1 };
      (chainVerified ? descendants : unconfirmedDescendants).push(descendant);
      pending.push({ ...descendant, chainVerified });
    }
  }
  const leafFirst = (left, right) => right.depth - left.depth || right.pid - left.pid;
  return {
    rootIdentity: identitiesByPid.get(rootPid) ?? null,
    descendants: descendants.sort(leafFirst),
    unconfirmedDescendants: unconfirmedDescendants.sort(leafFirst),
    identitiesByPid,
  };
}

const MAX_PS_STDERR_CHARS = 512;
const POSIX_PS_PERMISSION_HINT = 'Process-tree inspection requires permission to query the POSIX process table via ps.';

function createUtf8ChunkDecoder() {
  const decoder = new StringDecoder('utf8');
  let flushed = false;
  return {
    write(chunk) {
      if (typeof chunk === 'string') return chunk;
      return decoder.write(chunk);
    },
    end() {
      if (flushed) return '';
      flushed = true;
      return decoder.end();
    },
  };
}

function createStreamCapture(captureOutput, onChunk) {
  const decoder = createUtf8ChunkDecoder();
  let output = '';
  const emit = (text) => {
    if (!text) return;
    if (captureOutput) output += text;
    onChunk?.(text);
  };
  return {
    write(chunk) {
      emit(decoder.write(chunk));
    },
    end() {
      emit(decoder.end());
    },
    get text() {
      return output;
    },
  };
}

function createBoundedStderrState() {
  return { text: '', truncated: false, decoder: createUtf8ChunkDecoder() };
}

function appendBoundedStderrText(state, text) {
  if (!text || state.truncated) return;
  const remaining = MAX_PS_STDERR_CHARS - state.text.length;
  if (remaining <= 0) {
    state.truncated = true;
    return;
  }
  if (text.length > remaining) {
    state.text += text.slice(0, remaining);
    state.truncated = true;
  } else {
    state.text += text;
  }
}

function appendBoundedStderr(state, chunk) {
  appendBoundedStderrText(state, state.decoder.write(chunk));
}

function flushBoundedStderr(state) {
  appendBoundedStderrText(state, state.decoder.end());
}

function formatPosixPsFailure(label, code, closeSignal, stderrState) {
  flushBoundedStderr(stderrState);
  const normalized = stderrState.text.replace(/\s+/gu, ' ').trim();
  const excerpt = normalized ? ` (stderr: ${normalized}${stderrState.truncated ? '...' : ''})` : '';
  return `${label} failed with exit code ${code ?? 'null'}${closeSignal ? ` and signal ${closeSignal}` : ''}${excerpt}. ${POSIX_PS_PERMISSION_HINT}`;
}

function formatPosixPsSpawnError(label, error) {
  const detail = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(
    `${label} could not run ps (${detail}). ${POSIX_PS_PERMISSION_HINT}`,
    error instanceof Error ? { cause: error } : undefined,
  );
  if (error && typeof error === 'object' && 'code' in error && error.code !== undefined) {
    wrapped.code = error.code;
  }
  return wrapped;
}

export function snapshotPosixProcessTree(rootPid, signal) {
  return new Promise((resolve, reject) => {
    const ps = spawn('ps', ['-Ao', 'pid=,ppid=,lstart='], {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutDecoder = createUtf8ChunkDecoder();
    let output = '';
    const stderrState = createBoundedStderrState();
    let settled = false;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', abort);
      if (error) {
        ps.stdout.destroy();
        ps.stderr.destroy();
        ps.unref();
        reject(error);
      } else {
        output += stdoutDecoder.end();
        resolve(parsePosixProcessTree(rootPid, output));
      }
    };
    const abort = () => {
      killDirectChild(ps, 'SIGKILL');
      ps.stdout.destroy();
      ps.stderr.destroy();
      ps.unref();
      finish(signal.reason instanceof Error ? signal.reason : new Error('ps snapshot aborted'));
    };
    signal.addEventListener('abort', abort, { once: true });
    ps.stdout.on('data', (chunk) => {
      output += stdoutDecoder.write(chunk);
    });
    ps.stdout.once('end', () => {
      output += stdoutDecoder.end();
    });
    ps.stderr.on('data', (chunk) => {
      appendBoundedStderr(stderrState, chunk);
    });
    ps.stderr.once('end', () => {
      flushBoundedStderr(stderrState);
    });
    ps.once('error', (error) => {
      finish(formatPosixPsSpawnError('ps snapshot', error));
    });
    ps.once('close', (code, closeSignal) => {
      if (code !== 0) {
        finish(new Error(formatPosixPsFailure('ps snapshot', code, closeSignal, stderrState)));
        return;
      }
      finish();
    });
  });
}

export function snapshotWindowsProcessTree(rootPid, signal) {
  return new Promise((resolve, reject) => {
    const command = [
      'Get-CimInstance Win32_Process',
      "| Select-Object ProcessId,ParentProcessId,@{Name='CreationDateTicks';Expression={($_.CreationDate.ToUniversalTime().Ticks).ToString()}}",
      '| ConvertTo-Json -Compress',
    ].join(' ');
    const powershell = spawn('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      command,
    ], {
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
    const stdoutDecoder = createUtf8ChunkDecoder();
    let output = '';
    let settled = false;
    const finish = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', abort);
      if (error) {
        powershell.stdout.destroy();
        powershell.unref();
        reject(error);
      } else {
        output += stdoutDecoder.end();
        try {
          resolve(parseWindowsProcessTree(rootPid, JSON.parse(output || '[]')));
        } catch (parseError) {
          reject(parseError);
        }
      }
    };
    const abort = () => {
      killDirectChild(powershell, 'SIGKILL');
      powershell.stdout.destroy();
      powershell.unref();
      finish(signal.reason instanceof Error ? signal.reason : new Error('Windows snapshot aborted'));
    };
    signal.addEventListener('abort', abort, { once: true });
    powershell.stdout.on('data', (chunk) => {
      output += stdoutDecoder.write(chunk);
    });
    powershell.stdout.once('end', () => {
      output += stdoutDecoder.end();
    });
    powershell.once('error', finish);
    powershell.once('close', (code, closeSignal) => {
      if (code !== 0) {
        finish(new Error(
          `Windows snapshot failed with exit code ${code ?? 'null'}${closeSignal ? ` and signal ${closeSignal}` : ''}.`,
        ));
        return;
      }
      finish();
    });
  });
}

export function snapshotPosixRunProcesses(
  rootPid,
  runId,
  treeId,
  signal,
) {
  return new Promise((resolve, reject) => {
    const ps = spawn('ps', [
      'eww',
      '-Ao',
      'pid=,ppid=,pgid=,state=,lstart=,command=',
    ], {
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdoutDecoder = createUtf8ChunkDecoder();
    let output = '';
    const stderrState = createBoundedStderrState();
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abort);
      if (error) {
        ps.stdout.destroy();
        ps.stderr.destroy();
        ps.unref();
        reject(error);
        return;
      }
      output += stdoutDecoder.end();
      const identitiesByPid = new Map();
      const owned = [];
      const runAssignment = `${TEST_RUN_ID_ENV}=${runId}`;
      const treeAssignment = `${TEST_TREE_ID_ENV}=${treeId}`;
      for (const line of output.split('\n')) {
        const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.*)$/u.exec(line);
        if (!match) continue;
        const identity = {
          pid: Number(match[1]),
          parentPid: Number(match[2]),
          processGroupId: Number(match[3]),
          state: match[4],
          startIdentity: match[5].replace(/\s+/gu, ' '),
          depth: 0,
        };
        identitiesByPid.set(identity.pid, identity);
        const commandTokens = match[6].split(/\s+/u);
        if (
          identity.pid !== process.pid &&
          commandTokens.includes(runAssignment) &&
          commandTokens.includes(treeAssignment)
        ) owned.push(identity);
      }
      resolve({
        rootIdentity: identitiesByPid.get(rootPid) ?? null,
        descendants: owned.filter((identity) => identity.pid !== rootPid),
        identitiesByPid,
        owned,
      });
    };
    const abort = () => {
      killDirectChild(ps, 'SIGKILL');
      finish(signal.reason instanceof Error
        ? signal.reason
        : new Error('POSIX run audit aborted'));
    };
    signal.addEventListener('abort', abort, { once: true });
    ps.stdout.on('data', (chunk) => { output += stdoutDecoder.write(chunk); });
    ps.stdout.once('end', () => { output += stdoutDecoder.end(); });
    ps.stderr.on('data', (chunk) => { appendBoundedStderr(stderrState, chunk); });
    ps.stderr.once('end', () => { flushBoundedStderr(stderrState); });
    ps.once('error', (error) => {
      finish(formatPosixPsSpawnError('POSIX run audit', error));
    });
    ps.once('close', (code, closeSignal) => {
      if (code === 0) finish();
      else finish(new Error(formatPosixPsFailure('POSIX run audit', code, closeSignal, stderrState)));
    });
  });
}

async function runBoundedOperation(timeoutMs, operation, activeControllers) {
  const controller = new AbortController();
  activeControllers.add(controller);
  let rejectTimeout;
  let rejectAbort;
  const timeout = new Promise((_resolve, reject) => {
    rejectTimeout = reject;
  });
  const aborted = new Promise((_resolve, reject) => {
    rejectAbort = reject;
  });
  const abort = () => rejectAbort(
    controller.signal.reason instanceof Error
      ? controller.signal.reason
      : new Error('Process-tree operation aborted.'),
  );
  controller.signal.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(() => {
    const error = new Error(`Process-tree operation exceeded ${timeoutMs}ms.`);
    controller.abort(error);
    rejectTimeout(error);
  }, timeoutMs);
  const work = Promise.resolve().then(() => operation(controller.signal));
  void work.catch(() => {});
  try {
    return { ok: true, value: await Promise.race([work, timeout, aborted]) };
  } catch (error) {
    return { ok: false, error };
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener('abort', abort);
    controller.abort();
    activeControllers.delete(controller);
  }
}

function collectMatchingDescendants(observedDescendants, snapshot) {
  return [...observedDescendants.values()]
    .filter((identity) => sameIdentity(identity, snapshot.identitiesByPid.get(identity.pid)))
    .sort((left, right) => right.depth - left.depth || right.pid - left.pid);
}

function signalPosixIdentities(options) {
  const matchingDescendants = collectMatchingDescendants(
    options.observedDescendants,
    options.snapshot,
  );
  for (const identity of matchingDescendants) {
    try {
      options.killProcess(identity.pid, options.signal);
    } catch {
      // This revalidated descendant already exited.
    }
  }

  const rootMatches = sameIdentity(
    options.rootIdentity,
    options.snapshot.identitiesByPid.get(options.child.pid),
  );
  if (options.includeRoot && rootMatches) {
    try {
      options.killProcessGroup(options.child.pid, options.signal);
    } catch {
      killDirectChild(options.child, options.signal);
    }
  }
  return { matchingDescendants, rootMatches };
}

function runPosixProcessTree(options, dependencies) {
  const metrics = options.metrics;
  const platform = dependencies.platform ?? process.platform;
  const terminationGraceMs = options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;
  const cleanupSettleMs = options.cleanupSettleMs ?? DEFAULT_CLEANUP_SETTLE_MS;
  const auditTimeoutMs = options.descendantSnapshotTimeoutMs ?? (
    platform === 'darwin'
      ? DARWIN_DESCENDANT_SNAPSHOT_TIMEOUT_MS
      : DEFAULT_DESCENDANT_SNAPSHOT_TIMEOUT_MS
  );
  const killProcess = dependencies.killPosixProcess ??
    ((pid, signal) => process.kill(pid, signal));
  const killProcessGroup = dependencies.killPosixProcessGroup ??
    ((pid, signal) => process.kill(-pid, signal));
  const legacySnapshot = dependencies.snapshotPosixProcessTree;
  const auditProcessTree = dependencies.auditPosixProcessTree ?? (
    legacySnapshot
      ? async (rootPid, _runId, _treeId, signal) => {
          const snapshot = await legacySnapshot(rootPid, signal);
          return {
            ...snapshot,
            owned: [...snapshot.descendants],
          };
        }
      : snapshotPosixRunProcesses
  );
  const runId = options.env?.[TEST_RUN_ID_ENV] || randomUUID();
  const treeId = randomUUID();

  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Process-tree run aborted.'),
    );
  }

  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: {
        ...options.env,
        [TEST_RUN_ID_ENV]: runId,
        [TEST_TREE_ID_ENV]: treeId,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
      windowsHide: true,
    });
    if (metrics) {
      metrics.managedSpawnCount = (metrics.managedSpawnCount ?? 0) + 1;
      metrics.processTableScanCount ??= 0;
      metrics.peakLiveDescendants ??= 0;
      metrics.cleanupFailureCount ??= 0;
      metrics.leakedProcessCount ??= 0;
    }
    const activeControllers = new Set();
    const stdoutCapture = createStreamCapture(options.captureOutput !== false, options.onStdout);
    const stderrCapture = createStreamCapture(options.captureOutput !== false, options.onStderr);
    let settled = false;
    let cleanupPromise;
    let cleanupSucceeded = false;
    let outcome;
    let forceRequested = Boolean(options.forceSignal?.aborted);
    let resolveForce;
    let resolveChildClose;
    const force = new Promise((resolveForceSignal) => { resolveForce = resolveForceSignal; });
    const childClose = new Promise((resolveClose) => { resolveChildClose = resolveClose; });

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', abortRun);
      options.forceSignal?.removeEventListener('abort', forceRun);
      for (const controller of activeControllers) controller.abort();
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      if (metrics && cleanupPromise && !cleanupSucceeded && error) {
        metrics.cleanupFailureCount += 1;
        metrics.leakedProcessCount = null;
      }
      if (error) reject(error);
      else resolve(result);
    };
    const delay = (milliseconds) => new Promise((resolveDelay) => {
      setTimeout(resolveDelay, milliseconds);
    });
    const signalGroup = (signal) => {
      if (child.pid === undefined) return;
      try {
        killProcessGroup(child.pid, signal);
      } catch {
        if (!childHasExited(child)) killDirectChild(child, signal);
      }
    };
    const captureAudit = async () => {
      if (child.pid === undefined) {
        throw new Error(`${options.label} cleanup could not verify process-tree ownership.`);
      }
      if (metrics) metrics.processTableScanCount += 1;
      const result = await runBoundedOperation(
        auditTimeoutMs,
        (signal) => auditProcessTree(child.pid, runId, treeId, signal),
        activeControllers,
      );
      if (!result.ok || !Array.isArray(result.value?.owned)) {
        const cause = result.ok ? undefined : result.error;
        const detail = cause instanceof Error
          ? cause.message
          : cause !== undefined && cause !== null
            ? String(cause)
            : '';
        const baseMessage = `${options.label} cleanup could not verify process-tree ownership`;
        const message = detail ? `${baseMessage}: ${detail}` : `${baseMessage}.`;
        throw cause !== undefined ? new Error(message, { cause }) : new Error(message);
      }
      const live = result.value.owned.filter((identity) =>
        identity.pid !== process.pid && !String(identity.state ?? '').startsWith('Z')
      );
      if (metrics) {
        metrics.peakLiveDescendants = Math.max(
          metrics.peakLiveDescendants,
          live.filter((identity) => identity.pid !== child.pid).length,
        );
      }
      return { ...result.value, live };
    };
    const signalAudited = (audit, signal) => {
      for (const identity of [...audit.live].reverse()) {
        const current = audit.identitiesByPid.get(identity.pid);
        if (!sameIdentity(identity, current)) continue;
        try {
          killProcess(identity.pid, signal);
        } catch {
          // The audited process can exit before the signal.
        }
      }
    };
    const auditOwnsProcessGroup = (audit) => {
      if (child.pid === undefined) return false;
      const ownedKeys = new Set(audit.live.map(identityKey));
      const groupMembers = [...audit.identitiesByPid.values()].filter((identity) =>
        identity.processGroupId === child.pid &&
        !String(identity.state ?? '').startsWith('Z')
      );
      return groupMembers.length > 0 && groupMembers.every((identity) =>
        ownedKeys.has(identityKey(identity))
      );
    };
    const cleanup = async () => {
      const firstSignal = 'SIGTERM';
      if (!childHasExited(child)) signalGroup(firstSignal);
      let audit;
      try {
        audit = await captureAudit();
      } catch (error) {
        if (!childHasExited(child)) killDirectChild(child, 'SIGKILL');
        throw error;
      }
      if (childHasExited(child) && auditOwnsProcessGroup(audit)) {
        signalGroup(firstSignal);
      }
      signalAudited(audit, firstSignal);
      if (audit.live.length > 0 && !forceRequested) {
        await Promise.race([delay(terminationGraceMs), force]);
      }
      if (audit.live.length > 0) {
        audit = await captureAudit();
        if (auditOwnsProcessGroup(audit)) signalGroup('SIGKILL');
        signalAudited(audit, 'SIGKILL');
        if (!childHasExited(child)) killDirectChild(child, 'SIGKILL');
        await delay(cleanupSettleMs);
        audit = await captureAudit();
      }
      if (!childHasExited(child)) {
        killDirectChild(child, 'SIGKILL');
        await delay(cleanupSettleMs);
      }
      if (
        audit.live.length > 0 ||
        !childHasExited(child)
      ) {
        throw new Error(`${options.label} cleanup could not confirm descendant termination.`);
      }
      if (outcome?.kind === 'exit') {
        await Promise.race([childClose, delay(cleanupSettleMs)]);
      }
      if (metrics) metrics.leakedProcessCount = 0;
      cleanupSucceeded = true;
    };
    const complete = () => {
      stdoutCapture.end();
      stderrCapture.end();
      const stdout = stdoutCapture.text;
      const stderr = stderrCapture.text;
      const currentOutcome = outcome;
      if (currentOutcome.kind === 'timeout') {
        finish(new ProcessTreeTimeoutError(
          options.label,
          options.timeoutMs,
          stdout,
          stderr,
        ));
        return;
      }
      if (currentOutcome.kind === 'abort') {
        finish(currentOutcome.reason);
        return;
      }
      if (currentOutcome.code !== 0 && !options.allowNonZeroExitCode) {
        finish(new Error(
          `${options.label} failed with exit code ${currentOutcome.code ?? 'null'}${
            currentOutcome.signal ? ` and signal ${currentOutcome.signal}` : ''
          }.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ));
        return;
      }
      finish(undefined, {
        stdout,
        stderr,
        exitCode: currentOutcome.code,
        signal: currentOutcome.signal,
      });
    };
    const startCleanup = () => {
      if (cleanupPromise) return;
      cleanupPromise = cleanup();
      void cleanupPromise.then(complete, (error) => finish(error));
    };
    const abortRun = () => {
      if (settled || outcome) return;
      outcome = {
        kind: 'abort',
        reason: options.signal.reason instanceof Error
          ? options.signal.reason
          : new Error('Process-tree run aborted.'),
      };
      startCleanup();
    };
    const forceRun = () => {
      forceRequested = true;
      resolveForce();
    };
    options.signal?.addEventListener('abort', abortRun, { once: true });
    options.forceSignal?.addEventListener('abort', forceRun, { once: true });

    const timeoutTimer = options.timeoutMs == null ? undefined : setTimeout(() => {
      if (settled || outcome) return;
      outcome = { kind: 'timeout' };
      startCleanup();
    }, options.timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdoutCapture.write(chunk);
    });
    child.stdout.once('end', () => {
      stdoutCapture.end();
    });
    child.stderr.on('data', (chunk) => {
      stderrCapture.write(chunk);
    });
    child.stderr.once('end', () => {
      stderrCapture.end();
    });
    child.once('error', (error) => {
      if (!outcome) finish(new Error(`${options.label} failed to start: ${error.message}`));
    });
    child.once('close', resolveChildClose);
    child.once('exit', (code, signal) => {
      if (settled || outcome) return;
      outcome = { kind: 'exit', code, signal };
      startCleanup();
    });
    if (options.signal?.aborted) abortRun();
    if (options.forceSignal?.aborted) forceRun();
  });
}

function runWindowsJobProcessTree(options, dependencies) {
  const metrics = options.metrics;
  const createInvocation = dependencies.createWindowsJobInvocation ?? createWindowsJobInvocation;
  let invocation;
  try {
    invocation = createInvocation(options.command, options.args ?? [], {
      environment: options.env,
      parentPid: process.pid,
    });
  } catch (error) {
    return Promise.reject(error);
  }
  if (metrics) {
    metrics.managedSpawnCount = (metrics.managedSpawnCount ?? 0) + 1;
    metrics.processTableScanCount = 0;
    metrics.peakLiveDescendants = null;
    metrics.cleanupFailureCount ??= 0;
    metrics.leakedProcessCount ??= 0;
  }
  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Process-tree run aborted.'),
    );
  }

  return new Promise((resolve, reject) => {
    const spawnProcess = dependencies.spawn ?? spawn;
    let child;
    try {
      child = spawnProcess(invocation.command, invocation.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        windowsHide: true,
      });
    } catch (error) {
      if (metrics) {
        metrics.cleanupFailureCount += 1;
        metrics.leakedProcessCount = null;
      }
      reject(new Error(`${options.label} Windows Job helper failed to start: ${error.message}`));
      return;
    }
    const stdoutCapture = createStreamCapture(options.captureOutput !== false, options.onStdout);
    const stderrCapture = createStreamCapture(options.captureOutput !== false, options.onStderr);
    let settled = false;
    let termination;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      options.signal?.removeEventListener('abort', abortRun);
      options.forceSignal?.removeEventListener('abort', forceRun);
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      if (error) reject(error);
      else resolve(result);
    };
    const terminateHelper = (kind, reason) => {
      if (termination) return;
      termination = { kind, reason };
      let signaled = childHasExited(child);
      if (!signaled) {
        try {
          signaled = child.kill('SIGKILL');
        } catch {
          signaled = false;
        }
      }
      if (!signaled && !childHasExited(child)) {
        if (metrics) {
          metrics.cleanupFailureCount += 1;
          metrics.leakedProcessCount = null;
        }
        finish(new Error(`${options.label} could not close the Windows Job helper.`));
      }
    };
    const abortRun = () => terminateHelper(
      'abort',
      options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Process-tree run aborted.'),
    );
    const forceRun = () => terminateHelper(
      'abort',
      options.forceSignal.reason instanceof Error
        ? options.forceSignal.reason
        : new Error('Process-tree run force-aborted.'),
    );
    options.signal?.addEventListener('abort', abortRun, { once: true });
    options.forceSignal?.addEventListener('abort', forceRun, { once: true });
    const timeoutTimer = options.timeoutMs == null ? undefined : setTimeout(() => {
      terminateHelper('timeout');
    }, options.timeoutMs);

    child.stdout.on('data', (chunk) => {
      stdoutCapture.write(chunk);
    });
    child.stdout.once('end', () => {
      stdoutCapture.end();
    });
    child.stderr.on('data', (chunk) => {
      stderrCapture.write(chunk);
    });
    child.stderr.once('end', () => {
      stderrCapture.end();
    });
    child.once('error', (error) => {
      if (metrics) {
        metrics.cleanupFailureCount += 1;
        metrics.leakedProcessCount = null;
      }
      finish(new Error(`${options.label} Windows Job helper failed: ${error.message}`));
    });
    child.once('close', (code, signal) => {
      stdoutCapture.end();
      stderrCapture.end();
      const stdout = stdoutCapture.text;
      const stderr = stderrCapture.text;
      if (termination?.kind === 'timeout') {
        if (metrics) metrics.leakedProcessCount = 0;
        finish(new ProcessTreeTimeoutError(options.label, options.timeoutMs, stdout, stderr));
        return;
      }
      if (termination?.kind === 'abort') {
        if (metrics) metrics.leakedProcessCount = 0;
        finish(termination.reason);
        return;
      }
      if (code !== 0 && !options.allowNonZeroExitCode) {
        finish(new Error(
          `${options.label} failed with exit code ${code ?? 'null'}${
            signal ? ` and signal ${signal}` : ''
          }.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        ));
        return;
      }
      if (metrics) metrics.leakedProcessCount = 0;
      finish(undefined, { stdout, stderr, exitCode: code, signal });
    });
    if (options.signal?.aborted) abortRun();
    if (options.forceSignal?.aborted) forceRun();
  });
}

export function runProcessTree(options, dependencies = {}) {
  const metrics = options.metrics;
  const platform = dependencies.platform ?? process.platform;
  if (platform !== 'win32') return runPosixProcessTree(options, dependencies);
  const hasNativeContext = Object.keys(options.env ?? process.env)
    .some((key) => key.toUpperCase() === 'AW_NATIVE_TOOL_CONTEXT');
  const useSystemWindowsCleanup = Boolean(
    dependencies.snapshotWindowsProcessTree || dependencies.taskkillProcessTree,
  ) || (!hasNativeContext && !dependencies.createWindowsJobInvocation);
  if (!useSystemWindowsCleanup) {
    return runWindowsJobProcessTree(options, dependencies);
  }
  const snapshotProcessTree = platform === 'win32'
    ? dependencies.snapshotWindowsProcessTree ?? snapshotWindowsProcessTree
    : dependencies.snapshotPosixProcessTree ?? snapshotPosixProcessTree;
  const verifyPosixProcessTree = dependencies.verifyPosixProcessTree ?? snapshotPosixProcessTree;
  const runTaskkill = dependencies.taskkillProcessTree ?? taskkillProcessTree;
  const killProcess = dependencies.killPosixProcess ?? ((pid, signal) => process.kill(pid, signal));
  const killProcessGroup = dependencies.killPosixProcessGroup ?? (
    (pid, signal) => process.kill(-pid, signal)
  );
  const terminationGraceMs = options.terminationGraceMs ?? DEFAULT_TERMINATION_GRACE_MS;
  const cleanupSettleMs = options.cleanupSettleMs ?? DEFAULT_CLEANUP_SETTLE_MS;
  const snapshotTimeoutMs = options.descendantSnapshotTimeoutMs ??
    DEFAULT_DESCENDANT_SNAPSHOT_TIMEOUT_MS;
  const monitorIntervalMs = options.descendantMonitorIntervalMs ??
    DEFAULT_DESCENDANT_MONITOR_INTERVAL_MS;
  const taskkillTimeoutMs = options.taskkillTimeoutMs ?? TASKKILL_TIMEOUT_MS;

  if (options.signal?.aborted) {
    return Promise.reject(
      options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Process-tree run aborted.'),
    );
  }

  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args ?? [], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: platform !== 'win32',
      windowsHide: true,
    });
    if (metrics) {
      metrics.managedSpawnCount = (metrics.managedSpawnCount ?? 0) + 1;
      metrics.processTableScanCount ??= 0;
      metrics.peakLiveDescendants ??= 0;
      metrics.cleanupFailureCount ??= 0;
      metrics.leakedProcessCount ??= 0;
    }
    const activeControllers = new Set();
    const observedDescendants = new Map();
    const delayTimers = new Set();
    let rootIdentity = null;
    const stdoutCapture = createStreamCapture(options.captureOutput !== false, options.onStdout);
    const stderrCapture = createStreamCapture(options.captureOutput !== false, options.onStderr);
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let closing = false;
    let childClosed = false;
    let monitorTimer;
    let monitorInFlight = Promise.resolve();
    let cleanupStarted = false;
    let cleanupSucceeded = false;
    let lastKnownLiveDescendants = 0;
    let successfulSnapshotCount = 0;
    let resolveChildClose;
    let resolveForceCleanup;
    const childClose = new Promise((resolveClose) => {
      resolveChildClose = resolveClose;
    });
    const forceCleanup = new Promise((resolveForce) => {
      resolveForceCleanup = resolveForce;
    });

    const delay = (milliseconds) => new Promise((resolveDelay) => {
      const timer = setTimeout(() => {
        delayTimers.delete(timer);
        resolveDelay();
      }, milliseconds);
      delayTimers.add(timer);
    });
    const stopMonitoring = () => {
      clearTimeout(monitorTimer);
    };
    const finish = (error, result) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      stopMonitoring();
      options.signal?.removeEventListener('abort', abortRun);
      options.forceSignal?.removeEventListener('abort', forceRun);
      for (const timer of delayTimers) {
        clearTimeout(timer);
      }
      delayTimers.clear();
      for (const controller of activeControllers) {
        controller.abort();
      }
      child.stdout.destroy();
      child.stderr.destroy();
      child.unref();
      if (metrics && cleanupStarted && !cleanupSucceeded && error) {
        metrics.cleanupFailureCount += 1;
        metrics.leakedProcessCount = null;
      }
      if (error) {
        reject(error);
      } else {
        resolve(result ?? { stdout, stderr });
      }
    };
    const captureSnapshot = async () => {
      if (metrics) {
        metrics.processTableScanCount += 1;
      }
      const result = await runBoundedOperation(
        snapshotTimeoutMs,
        (signal) => snapshotProcessTree(child.pid, signal),
        activeControllers,
      );
      if (!result.ok || !(result.value?.identitiesByPid instanceof Map)) {
        return null;
      }
      successfulSnapshotCount += 1;
      return result.value;
    };
    const captureVerificationSnapshot = async () => {
      if (metrics) {
        metrics.processTableScanCount += 1;
      }
      const result = await runBoundedOperation(
        snapshotTimeoutMs,
        (signal) => verifyPosixProcessTree(child.pid, signal),
        activeControllers,
      );
      return result.ok && result.value?.identitiesByPid instanceof Map
        ? result.value
        : null;
    };
    const rememberSnapshot = (snapshot) => {
      if (!rootIdentity && snapshot.rootIdentity) {
        rootIdentity = snapshot.rootIdentity;
      }
      for (const identity of snapshot.descendants) {
        const observedForPid = [...observedDescendants.values()]
          .filter((observed) => observed.pid === identity.pid);
        if (
          observedForPid.length > 0 &&
          !observedForPid.some((observed) => sameIdentity(observed, identity))
        ) {
          continue;
        }
        observedDescendants.set(identityKey(identity), identity);
      }
      lastKnownLiveDescendants = snapshot.descendants.length;
      if (metrics) {
        metrics.peakLiveDescendants = Math.max(
          metrics.peakLiveDescendants,
          lastKnownLiveDescendants,
        );
      }
    };
    const rememberCurrentRootSnapshot = (snapshot) => {
      if (!rootIdentity) {
        if (childClosed || childHasExited(child) || !snapshot.rootIdentity) {
          return false;
        }
        rememberSnapshot(snapshot);
        return true;
      }
      const currentRoot = snapshot.identitiesByPid.get(child.pid);
      if (!sameIdentity(rootIdentity, currentRoot)) {
        return false;
      }
      rememberSnapshot(snapshot);
      return true;
    };
    const scheduleMonitor = (delayMs = 0) => {
      if (closing || timedOut || settled) {
        return;
      }
      monitorTimer = setTimeout(() => {
        monitorInFlight = captureSnapshot().then((snapshot) => {
          if (snapshot) {
            rememberCurrentRootSnapshot(snapshot);
          }
          scheduleMonitor(snapshot ? monitorIntervalMs : Math.max(monitorIntervalMs, 1_000));
        }).catch(() => scheduleMonitor(Math.max(monitorIntervalMs, 1_000)));
        void monitorInFlight;
      }, delayMs);
    };
    const runWindowsSignal = async (pid, force) => {
      const result = await runBoundedOperation(
        taskkillTimeoutMs,
        (signal) => runTaskkill({
          pid,
          force,
          ...createTaskkillInvocation(pid, force),
        }, signal),
        activeControllers,
      );
      return result.ok && result.value === true;
    };
    const matchingWindowsRoots = (snapshot) => {
      const matching = collectMatchingDescendants(observedDescendants, snapshot);
      const matchingPids = new Set(matching.map((identity) => identity.pid));
      return matching.filter((identity) => !matchingPids.has(identity.parentPid));
    };
    const unconfirmedWindowsCandidates = (snapshot) => {
      const observedKeys = new Set(observedDescendants.keys());
      return [
        ...snapshot.descendants,
        ...(snapshot.unconfirmedDescendants ?? []),
      ].filter((identity) => !observedKeys.has(identityKey(identity)));
    };
    const cleanupPosixAfterClose = async () => {
      await monitorInFlight;
      if (observedDescendants.size === 0) {
        return;
      }
      const termSnapshot = await captureSnapshot();
      if (!termSnapshot) {
        throw new Error(`${options.label} exited, but observed descendant cleanup could not be verified.`);
      }
      const termTargets = signalPosixIdentities({
        child,
        observedDescendants,
        rootIdentity,
        snapshot: termSnapshot,
        signal: 'SIGTERM',
        includeRoot: false,
        killProcess,
        killProcessGroup,
      });
      if (termTargets.matchingDescendants.length === 0) {
        return;
      }
      await delay(terminationGraceMs);
      const killSnapshot = await captureSnapshot();
      if (!killSnapshot) {
        throw new Error(`${options.label} exited, but observed descendant KILL could not be verified.`);
      }
      signalPosixIdentities({
        child,
        observedDescendants,
        rootIdentity,
        snapshot: killSnapshot,
        signal: 'SIGKILL',
        includeRoot: false,
        killProcess,
        killProcessGroup,
      });
      await delay(cleanupSettleMs);
      const finalSnapshot = await captureSnapshot();
      if (!finalSnapshot || collectMatchingDescendants(observedDescendants, finalSnapshot).length > 0) {
        throw new Error(`${options.label} exited, but an observed descendant remains alive.`);
      }
    };
    const cleanupWindowsAfterClose = async () => {
      await monitorInFlight;
      const successfulScansBeforeFinal = successfulSnapshotCount;
      const termSnapshot = await captureSnapshot();
      if (!termSnapshot || successfulSnapshotCount === successfulScansBeforeFinal) {
        throw new Error(`${options.label} exited, but Windows descendant cleanup could not be verified.`);
      }
      const termRoots = matchingWindowsRoots(termSnapshot);
      let finalSnapshot = termSnapshot;
      if (termRoots.length > 0) {
        await Promise.all(termRoots.map((identity) => runWindowsSignal(identity.pid, false)));
        await delay(terminationGraceMs);
        const killSnapshot = await captureSnapshot();
        if (!killSnapshot) {
          throw new Error(`${options.label} exited, but Windows descendant KILL could not be verified.`);
        }
        const killRoots = matchingWindowsRoots(killSnapshot);
        await Promise.all(killRoots.map((identity) => runWindowsSignal(identity.pid, true)));
        await delay(cleanupSettleMs);
        finalSnapshot = await captureSnapshot();
        if (!finalSnapshot) {
          throw new Error(`${options.label} exited, but Windows descendant cleanup could not be verified.`);
        }
      }
      const currentRoot = finalSnapshot.identitiesByPid.get(child.pid);
      const rootRemains = rootIdentity
        ? sameIdentity(rootIdentity, currentRoot)
        : Boolean(currentRoot);
      const observedRemain = collectMatchingDescendants(
        observedDescendants,
        finalSnapshot,
      ).length > 0;
      const candidatesRemain = unconfirmedWindowsCandidates(finalSnapshot).length > 0;
      if (rootRemains || observedRemain || candidatesRemain) {
        throw new Error(`${options.label} exited, but Windows process-tree cleanup is unconfirmed.`);
      }
    };
    const cleanupAfterClose = async (code, signal) => {
      cleanupStarted = true;
      if (platform === 'win32') {
        await cleanupWindowsAfterClose();
      } else {
        await cleanupPosixAfterClose();
      }
      cleanupSucceeded = true;
      if (metrics) {
        metrics.leakedProcessCount = 0;
      }
      await Promise.race([childClose, delay(cleanupSettleMs)]);
      stdoutCapture.end();
      stderrCapture.end();
      const stdout = stdoutCapture.text;
      const stderr = stderrCapture.text;
      if (code !== 0 && !options.allowNonZeroExitCode) {
        throw new Error(
          `${options.label} failed with exit code ${code ?? 'null'}${signal ? ` and signal ${signal}` : ''}.\nstdout:\n${stdout}\nstderr:\n${stderr}`,
        );
      }
      return { stdout, stderr, exitCode: code, signal };
    };
    const cleanupRunningTree = async () => {
      cleanupStarted = true;
      if (platform === 'win32') {
        const termSnapshot = await captureSnapshot();
        if (termSnapshot) {
          rememberCurrentRootSnapshot(termSnapshot);
          const currentRoot = termSnapshot.identitiesByPid.get(child.pid);
          if (!childHasExited(child) && sameIdentity(rootIdentity, currentRoot)) {
            const succeeded = await runWindowsSignal(child.pid, false);
            if (!succeeded && !childHasExited(child)) {
              killDirectChild(child, 'SIGTERM');
            }
          }
          await Promise.all(matchingWindowsRoots(termSnapshot)
            .map((identity) => runWindowsSignal(identity.pid, false)));
        } else if (!childHasExited(child)) {
          killDirectChild(child, 'SIGTERM');
        }
        await Promise.race([delay(terminationGraceMs), forceCleanup]);
        const killSnapshot = await captureSnapshot();
        if (killSnapshot) {
          rememberCurrentRootSnapshot(killSnapshot);
          const currentRoot = killSnapshot.identitiesByPid.get(child.pid);
          if (!childHasExited(child) && sameIdentity(rootIdentity, currentRoot)) {
            const succeeded = await runWindowsSignal(child.pid, true);
            if (!succeeded && !childHasExited(child)) {
              killDirectChild(child, 'SIGKILL');
            }
          }
          await Promise.all(matchingWindowsRoots(killSnapshot)
            .map((identity) => runWindowsSignal(identity.pid, true)));
        } else if (!childHasExited(child)) {
          killDirectChild(child, 'SIGKILL');
        }
      } else {
        const termSnapshot = await captureSnapshot();
        if (termSnapshot) {
          rememberCurrentRootSnapshot(termSnapshot);
          const termResult = signalPosixIdentities({
            child,
            observedDescendants,
            rootIdentity,
            snapshot: termSnapshot,
            signal: 'SIGTERM',
            includeRoot: true,
            killProcess,
            killProcessGroup,
          });
          if (!termResult.rootMatches) {
            killUnverifiedPosixTree(child, 'SIGTERM', rootIdentity, killProcessGroup);
          }
        } else {
          killUnverifiedPosixTree(child, 'SIGTERM', rootIdentity, killProcessGroup);
        }
        await Promise.race([delay(terminationGraceMs), forceCleanup]);
        const killSnapshot = await captureSnapshot();
        if (killSnapshot) {
          rememberCurrentRootSnapshot(killSnapshot);
          const killResult = signalPosixIdentities({
            child,
            observedDescendants,
            rootIdentity,
            snapshot: killSnapshot,
            signal: 'SIGKILL',
            includeRoot: true,
            killProcess,
            killProcessGroup,
          });
          if (!killResult.rootMatches) {
            killUnverifiedPosixTree(child, 'SIGKILL', rootIdentity, killProcessGroup);
          }
        } else {
          killUnverifiedPosixTree(child, 'SIGKILL', rootIdentity, killProcessGroup);
        }
      }
      await delay(cleanupSettleMs);
      if (platform !== 'win32' && !rootIdentity) {
        throw new Error(`${options.label} cleanup could not verify process-tree ownership.`);
      }
      if (platform === 'win32') {
        const finalSnapshot = await captureSnapshot();
        if (!finalSnapshot) {
          throw new Error(`${options.label} cleanup could not verify Windows process-tree termination.`);
        }
        const rootRemains = sameIdentity(
          rootIdentity,
          finalSnapshot.identitiesByPid.get(child.pid),
        );
        const descendantsRemain = collectMatchingDescendants(
          observedDescendants,
          finalSnapshot,
        ).length > 0;
        const candidatesRemain = unconfirmedWindowsCandidates(finalSnapshot).length > 0;
        if (!childHasExited(child) || rootRemains || descendantsRemain || candidatesRemain) {
          throw new Error(`${options.label} cleanup could not confirm Windows process-tree termination.`);
        }
      } else if (!childHasExited(child)) {
        killDirectChild(child, 'SIGKILL');
        await delay(cleanupSettleMs);
      }
      if (platform !== 'win32' && observedDescendants.size > 0) {
        const verificationSnapshot = await captureVerificationSnapshot();
        if (!verificationSnapshot) {
          throw new Error(`${options.label} cleanup could not verify descendant termination.`);
        }
        if (
          collectMatchingDescendants(observedDescendants, verificationSnapshot).length > 0
        ) {
          signalPosixIdentities({
            child,
            observedDescendants,
            rootIdentity,
            snapshot: verificationSnapshot,
            signal: 'SIGKILL',
            includeRoot: false,
            killProcess,
            killProcessGroup,
          });
          await delay(cleanupSettleMs);
          let finalSnapshot = await captureVerificationSnapshot();
          if (finalSnapshot &&
              collectMatchingDescendants(observedDescendants, finalSnapshot).length > 0) {
            await delay(cleanupSettleMs);
            finalSnapshot = await captureVerificationSnapshot();
          }
          if (!finalSnapshot ||
              collectMatchingDescendants(observedDescendants, finalSnapshot).length > 0) {
            throw new Error(`${options.label} cleanup could not confirm descendant termination.`);
          }
        }
      }
      if (metrics) {
        metrics.leakedProcessCount = 0;
      }
      cleanupSucceeded = true;
    };

    const cleanupAfterTimeout = async () => {
      await cleanupRunningTree();
      stdoutCapture.end();
      stderrCapture.end();
      throw new ProcessTreeTimeoutError(
        options.label,
        options.timeoutMs,
        stdoutCapture.text,
        stderrCapture.text,
      );
    };

    const timeoutTimer = options.timeoutMs == null ? undefined : setTimeout(() => {
      timedOut = true;
      closing = true;
      stopMonitoring();
      void cleanupAfterTimeout().then(
        () => {
          stdoutCapture.end();
          stderrCapture.end();
          finish(new ProcessTreeTimeoutError(
            options.label,
            options.timeoutMs,
            stdoutCapture.text,
            stderrCapture.text,
          ));
        },
        finish,
      );
    }, options.timeoutMs);

    const abortRun = () => {
      if (settled || closing) {
        return;
      }
      aborted = true;
      closing = true;
      clearTimeout(timeoutTimer);
      stopMonitoring();
      const reason = options.signal.reason instanceof Error
        ? options.signal.reason
        : new Error('Process-tree run aborted.');
      void cleanupRunningTree().then(() => finish(reason), finish);
    };
    const forceRun = () => {
      resolveForceCleanup();
    };
    options.signal?.addEventListener('abort', abortRun, { once: true });
    options.forceSignal?.addEventListener('abort', forceRun, { once: true });
    if (options.forceSignal?.aborted) {
      forceRun();
    }

    scheduleMonitor();
    child.stdout.on('data', (chunk) => {
      stdoutCapture.write(chunk);
    });
    child.stdout.once('end', () => {
      stdoutCapture.end();
    });
    child.stderr.on('data', (chunk) => {
      stderrCapture.write(chunk);
    });
    child.stderr.once('end', () => {
      stderrCapture.end();
    });
    child.once('error', (error) => {
      if (!timedOut && !aborted) {
        finish(new Error(`${options.label} failed to start: ${error.message}`));
      }
    });
    child.once('close', resolveChildClose);
    child.once('exit', (code, signal) => {
      childClosed = true;
      if (timedOut || aborted || settled) {
        return;
      }
      closing = true;
      clearTimeout(timeoutTimer);
      stopMonitoring();
      void cleanupAfterClose(code, signal).then(async (result) => {
        await childClose;
        stdoutCapture.end();
        stderrCapture.end();
        finish(undefined, { ...result, stdout: stdoutCapture.text, stderr: stderrCapture.text });
      }, finish);
    });
  });
}
