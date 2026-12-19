import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { AdapterError } from './acp-presets.mjs';
import { object } from '../runtime/contracts.mjs';

const run = promisify(execFile);
export const deferred = () => Promise.withResolvers();

const MAX_SET_TIMEOUT_MS = 2_147_483_647;

export async function within(promise, milliseconds, onTimeout) {
  if (!Number.isFinite(milliseconds) || milliseconds > MAX_SET_TIMEOUT_MS) {
    throw new RangeError(`milliseconds must be a finite number <= ${MAX_SET_TIMEOUT_MS}.`);
  }
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => {
          try { resolve(onTimeout()); } catch (error) { reject(error); }
        }, Math.max(0, milliseconds));
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Complete frames are parsed synchronously in arrival order. In particular, a
// setup response is the boundary between history and live session updates.
export function readLines(stream, maxBytes, onFrame, onError, onEnd = () => {}) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let chunks = [];
  let length = 0;
  let failed = false;
  function consume(chunk) {
    if (failed) return;
    try {
      let offset = 0;
      while (offset < chunk.length) {
        const index = chunk.indexOf(10, offset);
        const part = chunk.subarray(offset, index === -1 ? chunk.length : index);
        length += part.length;
        if (length > maxBytes) throw new Error('Frame too large');
        if (part.length) chunks.push(part);
        if (index === -1) break;
        const line = decoder.decode(Buffer.concat(chunks, length));
        chunks = [];
        length = 0;
        onFrame(JSON.parse(line));
        offset = index + 1;
      }
    } catch {
      failed = true;
      onError();
    }
  }
  function end() {
    if (!failed && length) onError();
    onEnd();
  }
  stream.on('data', consume);
  stream.once('end', end);
  stream.once('error', onError);
  return () => {
    stream.off('data', consume);
    stream.off('end', end);
    stream.off('error', onError);
  };
}

export class RpcError extends Error {
  constructor(error) {
    super(typeof error?.message === 'string' ? error.message : '');
    this.rpcCode = error?.code;
    this.data = error?.data;
  }
}

async function posixProcesses() {
  try {
    const { stdout } = await run('/bin/ps', ['-axo', 'pid=,ppid=,lstart='], {
      env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, timeout: 250, maxBuffer: 4194304,
    });
    return stdout.split('\n').flatMap((line) => {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/u);
      return match ? [{ pid: Number(match[1]), parent: Number(match[2]), start: match[3] }] : [];
    });
  } catch { return []; }
}

function descendants(rows, root) {
  const owned = new Set([root]);
  for (;;) {
    const size = owned.size;
    for (const row of rows) if (owned.has(row.parent)) owned.add(row.pid);
    if (owned.size === size) return rows.filter((row) => row.pid !== root && owned.has(row.pid));
  }
}

export function connect({ command, args, cwd }, onNotification, onRequest) {
  const child = spawn(command, args, { cwd, shell: false, detached: false, stdio: ['pipe', 'pipe', 'ignore'] });
  const exited = deferred();
  const closed = deferred();
  const broken = deferred();
  const pending = new Map();
  let nextId = 0;
  let failure;
  let hasExited = false;
  let exitCode = null;
  function breakConnection(error) {
    if (failure) return;
    failure = error;
    broken.resolve(error);
    for (const item of pending.values()) item.reject(error);
    pending.clear();
  }
  child.once('error', (error) => breakConnection(new AdapterError(
    ['ENOENT', 'EACCES', 'EPERM'].includes(error.code) ? 'backendUnavailable' : 'backendStartFailed',
    'The ACP executable could not be started.',
  )));
  child.once('exit', (code) => { hasExited = true; exitCode = code; exited.resolve(true); });
  child.once('close', () => { exited.resolve(true); closed.resolve(true); });
  child.stdin.on('error', () => breakConnection(new AdapterError('backendInputClosed', 'The ACP input closed.')));
  function write(packet) {
    if (failure) throw failure;
    if (child.stdin.destroyed || child.stdin.writableEnded) {
      throw new AdapterError('backendInputClosed', 'The ACP input closed.');
    }
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...packet })}\n`);
  }
  const stopReading = readLines(child.stdout, 16 * 1024 * 1024, (packet) => {
    if (!object(packet) || packet.jsonrpc !== '2.0') throw new Error('Invalid JSON-RPC frame');
    if (typeof packet.method === 'string') {
      if (!Object.hasOwn(packet, 'id')) onNotification(packet.method, packet.params);
      else {
        if (typeof packet.id !== 'string' && !Number.isSafeInteger(packet.id)) throw new Error('Invalid JSON-RPC request ID');
        write({ id: packet.id, ...onRequest(packet.method, packet.params) });
      }
      return;
    }
    const item = pending.get(packet.id);
    if (!item) return;
    if (Object.hasOwn(packet, 'error') === Object.hasOwn(packet, 'result')) throw new Error('Invalid JSON-RPC response');
    if (Object.hasOwn(packet, 'error')) item.reject(new RpcError(packet.error));
    else {
      item.onResponse?.(packet.result);
      item.resolve(packet.result);
    }
    pending.delete(packet.id);
  }, () => breakConnection(new AdapterError('backendOutputInvalid', 'The ACP executable sent an invalid JSON-RPC frame.')),
  () => breakConnection(new AdapterError('backendExited', 'The ACP executable closed its output.')));

  return {
    get failure() { return failure; },
    get broken() { return broken.promise; },
    request(method, params, onResponse) {
      const id = ++nextId;
      const item = deferred();
      pending.set(id, { ...item, onResponse });
      try { write({ id, method, params }); }
      catch (error) { pending.delete(id); item.reject(error); }
      return item.promise;
    },
    notify(method, params) { write({ method, params }); },
    async shutdown(closeSession, { exitGraceMs = 3000 } = {}) {
      const root = child.pid;
      const before = root && !hasExited && process.platform !== 'win32' ? await posixProcesses() : [];
      const known = hasExited ? [] : descendants(before, root);
      await closeSession();
      child.stdin.end();
      if (!hasExited) await within(exited.promise, exitGraceMs, () => false);
      let pipesClosed = await within(closed.promise, 350, () => false);
      if (!pipesClosed && root) {
        if (process.platform === 'win32' && !hasExited) {
          // The root is our live subprocess. Never target its inherited job or an ancestor.
          const systemRoot = process.env.SystemRoot;
          if (systemRoot && path.isAbsolute(systemRoot)) {
            await run(path.join(systemRoot, 'System32', 'taskkill.exe'), ['/PID', String(root), '/T', '/F'], {
              timeout: 450, windowsHide: true,
            }).catch(() => {});
          }
        } else if (process.platform !== 'win32') {
          const rows = await posixProcesses();
          const current = hasExited ? [] : descendants(rows, root);
          for (const row of new Map([...known, ...current].map((entry) => [entry.pid, entry])).values()) {
            if (rows.some((entry) => entry.pid === row.pid && entry.start === row.start)) {
              try { process.kill(row.pid, 'SIGKILL'); } catch { /* Already gone or inaccessible. */ }
            }
          }
        }
        if (!hasExited) child.kill('SIGKILL');
        pipesClosed = await within(closed.promise, 450, () => false);
      }
      stopReading();
      child.stdout.destroy();
      child.stdin.destroy();
      return { exitCode, pipesClosed };
    },
  };
}
