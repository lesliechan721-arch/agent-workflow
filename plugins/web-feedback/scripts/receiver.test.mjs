import assert from 'node:assert/strict';
import { createHook } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { execFile, fork } from 'node:child_process';
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { FORCE_CLOSE_MS, openReceiver, readSession } from '../commands/lib/receiver-core.mjs';
import { acquireOutput, openUrlInBrowser, readOutputOwner, receiverStatus, removeOwnerFile, startReceiver, stopReceiver, waitForBatch } from '../commands/lib/receiver-daemon.mjs';
import { scanBatchFiles, writeAtomic } from '../commands/lib/store.mjs';

const cli = fileURLToPath(new URL('../commands/cli.mjs', import.meta.url));
const exec = promisify(execFile);

async function runReceiver(out, action, ...args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, 'receiver', action, '--out', out, ...args, '--json'], {
      timeout: 8000,
    });
    return { exit: 0, receipt: JSON.parse(stdout) };
  } catch (error) {
    if (!error.stdout) throw error;
    return { exit: error.code, receipt: JSON.parse(error.stdout) };
  }
}

function waitWithTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`timed out waiting for ${label} after ${ms}ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// Expire even if a regression skips the callback that advances the test clock.
// Await the real deadline path so it removes its poller, watchers and signal handlers.
async function waitWithVirtualClock(outDir, options) {
  const { nowEpochMsFn, timeoutMs } = options;
  const pastDeadline = nowEpochMsFn() + timeoutMs + 1;
  let expired = false;
  const watchdog = setTimeout(() => { expired = true; }, 1500);
  try {
    return await waitForBatch(outDir, {
      ...options,
      nowEpochMsFn: () => expired ? pastDeadline : nowEpochMsFn(),
    });
  } finally {
    clearTimeout(watchdog);
    assert.ok(!expired, `virtual clock stalled waiting for ${outDir}`);
  }
}

// cleanup removes the signal handlers before closing fs.watch (which can block
// on macOS). The probe signal alone aborts too early on the deadline path,
// before the final scan and status decision. Expired entry has no watchers.
async function waitWithin(outDir, options, limitMs) {
  const start = performance.now();
  let cleanupAt;
  const onRemove = (name) => {
    if (name === 'SIGTERM') cleanupAt = performance.now();
  };
  process.on('removeListener', onRemove);
  try {
    return await waitForBatch(outDir, options);
  } finally {
    process.off('removeListener', onRemove);
    const elapsed = (cleanupAt ?? performance.now()) - start;
    assert.ok(elapsed < limitMs, `expected ${outDir} to settle before ${limitMs}ms, took ${elapsed.toFixed(1)}ms`);
  }
}

async function waitForExit(pid) {
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error.code === 'ESRCH') return;
      throw error;
    }
    await delay(25);
  }
  assert.fail('detached receiver did not exit');
}

test('detached CLI recovers damaged metadata, rejects double start, extends by default and confirms stop', async () => {
  const out = await mkdtemp(join(await realpath(tmpdir()), 'wf-daemon-'));
  const sessionPath = join(out, 'session.json');
  let pid;
  try {
    await writeFile(sessionPath, '{"damaged"');
    const stale = await runReceiver(out, 'status');
    assert.equal(stale.exit, 0, JSON.stringify(stale.receipt));
    assert.equal(stale.receipt.state, 'stale');
    const unconfirmed = await runReceiver(out, 'stop');
    assert.equal(unconfirmed.exit, 1);
    assert.equal(unconfirmed.receipt.code, 'stopUnconfirmed');

    const starts = await Promise.all([
      runReceiver(out, 'start', '--ttl-minutes', '0.05'),
      runReceiver(out, 'start', '--ttl-minutes', '0.05'),
    ]);
    const session = JSON.parse(await readFile(sessionPath, 'utf8'));
    pid = session.state === 'running' ? session.pid : undefined;
    const [result, duplicate] = starts.sort((left, right) => left.exit - right.exit);
    assert.equal(result.exit, 0, JSON.stringify(result.receipt));
    assert.equal(duplicate.exit, 1);
    assert.equal(duplicate.receipt.code, 'receiverAlreadyRunning');
    assert.equal(duplicate.receipt.endpoint, result.receipt.endpoint);
    assert.match(result.receipt.pairCode, /^http:\/\/127\.0\.0\.1:\d+#[0-9a-f]{64}$/);
    assert.equal(result.receipt.pairCode, session.endpoint + '#' + session.token);
    if (process.platform !== 'win32') assert.equal((await stat(sessionPath)).mode & 0o777, 0o600);

    const status = await runReceiver(out, 'status');
    assert.equal(status.receipt.state, 'running');
    assert.equal(status.receipt.sessionId, result.receipt.sessionId);
    assert.equal(status.receipt.expiresAt, result.receipt.expiresAt);
    assert.ok(!JSON.stringify(status.receipt).includes(session.token));

    const extended = await runReceiver(out, 'extend', '--minutes', '0.01');
    assert.equal(extended.exit, 0);
    assert.ok(Date.parse(extended.receipt.expiresAt) > Date.parse(status.receipt.expiresAt));

    const extendedByDefault = await runReceiver(out, 'extend');
    assert.equal(extendedByDefault.exit, 0, JSON.stringify(extendedByDefault.receipt));
    assert.equal(Date.parse(extendedByDefault.receipt.expiresAt) - Date.parse(extended.receipt.expiresAt), 30 * 60_000);
    for (const minutes of ['0', '-1', 'abc', 'Infinity']) {
      const invalid = await runReceiver(out, 'extend', '--minutes=' + minutes);
      assert.equal(invalid.exit, 2);
      assert.equal(invalid.receipt.code, 'invalidArguments');
    }

    const stopped = await runReceiver(out, 'stop');
    assert.deepEqual(stopped, { exit: 0, receipt: { ok: true, state: 'stopped', reason: 'user-stop', batchCount: 0 } });
    const terminal = JSON.parse(await readFile(sessionPath, 'utf8'));
    assert.equal(terminal.state, 'stopped');
    assert.equal(terminal.reason, 'user-stop');
    assert.ok(!Object.hasOwn(terminal, 'token'));
    await waitForExit(pid);
  } finally {
    if (pid !== undefined) {
      await runReceiver(out, 'stop');
      await waitForExit(pid);
    }
    await rm(out, { recursive: true, force: true });
  }
});

function http(session, path = '/health', { method = 'GET', headers = {}, payload, chunks } = {}) {
  return new Promise((resolve, reject) => {
    let receivedResponse = false;
    const data = payload === undefined ? undefined : JSON.stringify(payload);
    const req = request(session.endpoint + path, {
      method,
      agent: false,
      headers: {
        Authorization: 'Bearer ' + session.token,
        ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...headers,
      },
    }, (response) => {
      receivedResponse = true;
      let text = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { text += chunk; });
      response.on('error', reject);
      response.on('end', () => {
        try {
          resolve({ status: response.statusCode, headers: response.headers, body: text ? JSON.parse(text) : null });
        } catch (error) {
          reject(error);
        }
      });
    });
    req.setTimeout(5000, () => req.destroy(new Error('request timeout')));
    req.on('error', (error) => {
      if (!receivedResponse) reject(error);
    });
    if (chunks) {
      for (const chunk of chunks) req.write(chunk);
    }
    req.end(data);
  });
}

test('detached start and status protect foreign session files and non-regular paths', async (t) => {
  const out = await mkdtemp(join(await realpath(tmpdir()), 'wf-foreign-session-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const sessionPath = join(out, 'session.json');
  const foreign = '{"app":"other-tool","keep":true}\n';

  async function checkConflict() {
    const start = await runReceiver(out, 'start', '--ttl-minutes', '0.05');
    if (start.exit === 0) {
      const session = JSON.parse(await readFile(sessionPath, 'utf8'));
      await runReceiver(out, 'stop');
      await waitForExit(session.pid);
    }
    assert.equal(start.exit, 1, 'start must refuse a session.json ownership conflict');
    assert.equal(start.receipt.code, 'sessionConflict');
    const status = await runReceiver(out, 'status');
    assert.equal(status.exit, 0);
    assert.equal(status.receipt.state, 'stale');
    assert.equal(status.receipt.code, 'sessionConflict');
  }

  for (const contents of [foreign, '{"state":"stopped","reason":"user-stop"}', 'null']) {
    await writeFile(sessionPath, contents);
    await checkConflict();
    assert.equal(await readFile(sessionPath, 'utf8'), contents);
  }
  await rm(sessionPath);
  const target = join(out, 'other-tool.json');
  await writeFile(target, foreign);
  await symlink(target, sessionPath, 'file');
  await checkConflict();
  assert.equal((await lstat(sessionPath)).isSymbolicLink(), true);
  assert.equal(await readFile(target, 'utf8'), foreign);

  await rm(sessionPath);
  await mkdir(sessionPath);
  await writeFile(join(sessionPath, 'keep.json'), foreign);
  await checkConflict();
  assert.equal(await readFile(join(sessionPath, 'keep.json'), 'utf8'), foreign);
});

test('a running receiver preserves foreign metadata placed at its session path', async (t) => {
  const receiver = await listen(t, { expectedStopError: 'sessionConflict' });
  const path = join(receiver.session.outDir, 'session.json');
  const foreign = '{"app":"other-tool","keep":true}\n';
  await writeFile(path, foreign);

  // Submitting a batch after session.json is replaced must still return the committed 201 receipt
  // (never lying that a committed batch failed) while preserving the foreign file and exposing conflict on /health & /extend.
  const batch = rawBatch();
  const submitted = await http(receiver.session, '/batches', { method: 'POST', payload: batch });
  assert.equal(submitted.status, 201, JSON.stringify(submitted.body));
  assert.equal(submitted.body.ok, true);
  assert.equal(submitted.body.batchId, 'batch-001');
  assert.equal(submitted.body.sessionWarning, 'sessionConflict');
  assert.equal(await readFile(path, 'utf8'), foreign);

  const retry = await http(receiver.session, '/batches', { method: 'POST', payload: batch });
  assert.equal(retry.status, 200, JSON.stringify(retry.body));
  assert.equal(retry.body.batchId, 'batch-001');
  assert.equal(retry.body.deduplicated, true);

  const health = await http(receiver.session, '/health');
  assert.equal(health.status, 409, JSON.stringify(health.body));
  assert.equal(health.body.code, 'sessionConflict');

  const extended = await http(receiver.session, '/extend', { method: 'POST', payload: { minutes: 30 } });
  receiver.stop();
  await receiver.closed.catch((error) => {
    assert.equal(error.code, 'sessionConflict');
  });
  assert.equal(await readFile(path, 'utf8'), foreign);
  assert.equal(extended.status, 409);
  assert.equal(extended.body.code, 'sessionConflict');
});

test('copied session.json from another outDir is rejected as sessionConflict across status/start/extend/stop', async (t) => {
  const outA = await mkdtemp(join(await realpath(tmpdir()), 'wf-dir-a-'));
  const outB = await mkdtemp(join(await realpath(tmpdir()), 'wf-dir-b-'));
  let pidA;
  t.after(async () => {
    try {
      if (pidA !== undefined) {
        await runReceiver(outA, 'stop');
        await waitForExit(pidA);
      }
    } finally {
      await rm(outA, { recursive: true, force: true });
      await rm(outB, { recursive: true, force: true });
    }
  });

  const startedA = await runReceiver(outA, 'start', '--ttl-minutes', '0.5');
  assert.equal(startedA.exit, 0, JSON.stringify(startedA.receipt));
  const rawSessionA = await readFile(join(outA, 'session.json'), 'utf8');
  const sessionA = JSON.parse(rawSessionA);
  pidA = sessionA.pid;

  const copiedPath = join(outB, 'session.json');
  await writeFile(copiedPath, rawSessionA);

  const statusB = await runReceiver(outB, 'status');
  assert.equal(statusB.exit, 0, JSON.stringify(statusB.receipt));
  assert.equal(statusB.receipt.state, 'stale');
  assert.equal(statusB.receipt.code, 'sessionConflict');

  const startB = await runReceiver(outB, 'start', '--ttl-minutes', '0.5');
  assert.equal(startB.exit, 1, JSON.stringify(startB.receipt));
  assert.equal(startB.receipt.code, 'sessionConflict');
  assert.equal(await readFile(copiedPath, 'utf8'), rawSessionA);

  const extendB = await runReceiver(outB, 'extend', '--minutes', '5');
  assert.equal(extendB.exit, 1, JSON.stringify(extendB.receipt));
  assert.equal(extendB.receipt.code, 'sessionConflict');

  const stopB = await runReceiver(outB, 'stop');
  assert.equal(stopB.exit, 1, JSON.stringify(stopB.receipt));
  assert.equal(stopB.receipt.code, 'sessionConflict');
  assert.equal(await readFile(copiedPath, 'utf8'), rawSessionA);

  // Receiver A must remain completely unaffected and running with its original expiresAt.
  const statusA = await runReceiver(outA, 'status');
  assert.equal(statusA.exit, 0, JSON.stringify(statusA.receipt));
  assert.equal(statusA.receipt.state, 'running');
  assert.equal(statusA.receipt.expiresAt, startedA.receipt.expiresAt);
});

test('detached status and stop report unconfirmed state when a live owner loses running metadata', async (t) => {
  const out = await mkdtemp(join(await realpath(tmpdir()), 'wf-live-owner-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const started = await runReceiver(out, 'start', '--ttl-minutes', '0.2');
  assert.equal(started.exit, 0, JSON.stringify(started.receipt));
  const sessionPath = join(out, 'session.json');
  const contents = await readFile(sessionPath, 'utf8');
  const session = JSON.parse(contents);
  const { token, ...terminal } = session;
  try {
    await rm(sessionPath);
    for (const state of ['missing', 'stopped']) {
      if (state === 'stopped') {
        await writeFile(sessionPath, JSON.stringify({ ...terminal, state, reason: 'user-stop' }));
      }
      const status = await runReceiver(out, 'status');
      assert.equal(status.exit, 0);
      assert.equal(status.receipt.state, 'stale', JSON.stringify(status.receipt));
      assert.match(status.receipt.detail, /session\.json.*活跃/);
      const stop = await runReceiver(out, 'stop');
      assert.equal(stop.exit, 1);
      assert.equal(stop.receipt.state, 'stop-unconfirmed');
      assert.equal(stop.receipt.code, 'stopUnconfirmed');
      assert.equal((await http(session)).status, 200);
    }
  } finally {
    await writeFile(sessionPath, contents);
    await runReceiver(out, 'stop');
    await waitForExit(session.pid);
  }
});

function rawBatch() {
  return {
    schemaVersion: 1,
    idempotencyKey: randomUUID(),
    source: 'offline-html',
    title: null,
    revision: null,
    candidates: null,
    preference: null,
    annotations: [{
      id: 'a',
      createdAt: '2026-12-09T00:00:00Z',
      pagePath: '/orders?token=redact#%61ccess_token=redact-too',
      candidateId: null,
      viewport: { w: 1440, h: 900 },
      target: { kind: 'page', precision: 'page' },
      comment: '网页意见',
      attachments: [],
    }],
    summaryNote: null,
    verdictSemantics: 'feedback-only',
  };
}

function attachment(bytes, mime = 'image/png') {
  return { clientId: randomUUID(), filename: 'capture', mime, dataBase64: bytes.toString('base64') };
}

async function listen(t, { expectedStopError, ...options } = {}) {
  const outDir = await mkdtemp(join(await realpath(tmpdir()), 'wf-http-'));
  let receiver;
  t.after(async () => {
    try {
      await receiver?.stop().catch((error) => {
        if (error.code !== expectedStopError) throw error;
      });
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });
  receiver = await openReceiver({ outDir, ...options });
  return receiver;
}

test('real HTTP rejects untrusted requests and allows only the approved CORS and PNA clients', async (t) => {
  const { session } = await listen(t, { idleMs: 8000 });
  const options = {
    method: 'OPTIONS',
    headers: {
      Origin: 'null',
      'Access-Control-Request-Method': 'POST',
      'Access-Control-Request-Headers': 'authorization, content-type',
      'Access-Control-Request-Private-Network': 'true',
      Authorization: '',
    },
  };
  const preflight = await http(session, '/batches', options);
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers['access-control-allow-origin'], 'null');
  assert.equal(preflight.headers['access-control-allow-methods'], 'GET, POST, OPTIONS');
  assert.equal(preflight.headers['access-control-allow-headers'], 'Authorization, Content-Type');
  assert.equal(preflight.headers['access-control-allow-private-network'], 'true');
  assert.match(preflight.headers.vary, /Origin/i);

  const extension = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
  const extensionHealth = await http(session, '/health', {
    headers: { Host: 'localhost:' + session.port, Origin: extension },
  });
  assert.equal(extensionHealth.status, 200);
  assert.equal(extensionHealth.headers['access-control-allow-origin'], extension);
  assert.equal(extensionHealth.body.sessionId, session.sessionId);
  assert.equal(extensionHealth.body.outLabel, session.outDir.split(/[\\/]/).at(-1));
  assert.ok(!JSON.stringify(extensionHealth.body).includes(session.outDir));
  assert.ok(!JSON.stringify(extensionHealth.body).includes(session.token));

  for (const headers of [
    { Host: 'evil.invalid:' + session.port },
    { Host: '127.0.0.1:1' },
    { Origin: 'https://evil.invalid' },
    { Origin: session.endpoint },
    { Origin: extension + '/path' },
  ]) {
    const refused = await http(session, '/batches', { method: 'POST', payload: rawBatch(), headers });
    assert.equal(refused.status, 403);
    assert.equal(refused.headers['access-control-allow-origin'], undefined);
  }
  const deniedPreflight = await http(session, '/batches', { ...options, headers: { Origin: 'http://evil.invalid' } });
  assert.equal(deniedPreflight.status, 403);
  assert.equal(deniedPreflight.headers['access-control-allow-private-network'], undefined);
  for (const Authorization of ['', 'Bearer ' + 'f'.repeat(64)]) {
    for (const [method, path] of [['GET', '/health'], ['POST', '/batches'], ['POST', '/extend'], ['POST', '/stop']]) {
      const unauthorized = await http(session, path, { method, headers: { Authorization } });
      assert.equal(unauthorized.status, 401);
    }
  }
  assert.equal((await http(session, '/health')).body.batchCount, 0);
  await assert.rejects(readdir(join(session.outDir, 'batches')), { code: 'ENOENT' });
});

test('HTTP enforces MIME signatures, the image limit, image count and both request-size paths', async (t) => {
  const { session } = await listen(t, { idleMs: 15000 });
  const send = (payload, headers) => http(session, '/batches', { method: 'POST', payload, headers });
  const batch = rawBatch();
  const png = Buffer.from('89504e470d0a1a0a', 'hex');
  const [item] = batch.annotations;
  for (const invalid of [
    attachment(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>')),
    attachment(png, 'image/jpeg'),
    attachment(png.subarray(0, 4)),
    { ...attachment(png), dataBase64: '%%%=' },
  ]) {
    item.attachments = [invalid];
    const rejected = await send(batch);
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'invalid_image');
  }
  item.attachments = Array.from({ length: 21 }, () => attachment(png));
  assert.equal((await send(batch)).status, 413);
  const bigPng = Buffer.alloc(10 * 1024 * 1024 + 1);
  png.copy(bigPng);
  item.attachments = [attachment(bigPng)];
  assert.equal((await send(batch)).status, 413);
  item.attachments = [];
  assert.equal((await send(batch, { 'Content-Type': 'text/plain' })).status, 415);
  const oneMiB = Buffer.alloc(1024 * 1024, 0x20);
  const tooLarge = await http(session, '/batches', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(32 * oneMiB.length + 1) },
  });
  assert.equal(tooLarge.status, 413);
  const streamed = await http(session, '/batches', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    chunks: [...Array(32).fill(oneMiB), Buffer.from(' ')],
  });
  assert.equal(streamed.status, 413);
  assert.equal((await http(session, '/health')).body.batchCount, 0);
  await assert.rejects(readdir(join(session.outDir, 'batches')), { code: 'ENOENT' });

  item.attachments = [
    attachment(bigPng.subarray(0, -1)),
    attachment(Buffer.from('ffd8ff', 'hex'), 'image/jpeg'),
    attachment(Buffer.from('GIF87a'), 'image/gif'),
    attachment(Buffer.from('GIF89a'), 'image/gif'),
    attachment(Buffer.from('RIFF\0\0\0\0WEBP'), 'image/webp'),
    ...Array.from({ length: 15 }, () => attachment(png)),
  ];
  const valid = await send(batch);
  assert.equal(valid.status, 201);
  assert.equal(valid.body.attachmentCount, 20);
  const stored = JSON.parse(await readFile(join(session.outDir, 'batches', 'batch-001.json'), 'utf8'));
  assert.deepEqual(stored.annotations[0].attachments.slice(0, 5).map(({ relPath }) => relPath.split('.').at(-1)),
    ['png', 'jpg', 'gif', 'gif', 'webp']);
  assert.equal(stored.annotations[0].attachments[0].bytes, 10 * 1024 * 1024);
});

test('concurrent HTTP submissions persist distinct batches, reuse the first receipt, and keep files on stop', async (t) => {
  const { session, closed } = await listen(t, { idleMs: 5000 });
  const a = rawBatch();
  const b = rawBatch();
  a.annotations[0].attachments = [attachment(Buffer.from('ffd8ff', 'hex'), 'image/jpeg')];
  b.annotations[0].comment = '第二批';
  const send = (payload) => http(session, '/batches', { method: 'POST', payload, headers: { Origin: 'null' } });
  const [first, second, duplicate] = await Promise.all([send(a), send(b), send(a)]);
  assert.deepEqual([first.status, duplicate.status].sort(), [200, 201]);
  assert.equal(second.status, 201);
  assert.notEqual(first.body.batchId, second.body.batchId);
  assert.equal(first.body.batchId, duplicate.body.batchId);
  assert.notEqual(first.body.deduplicated, duplicate.body.deduplicated);
  assert.equal(first.body.attachmentCount, 1);
  assert.ok(!JSON.stringify(first.body).includes(session.outDir));
  const conflict = await send({ ...a, summaryNote: '不同载荷' });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.body.code, 'idempotencyConflict');

  const files = await readdir(join(session.outDir, 'batches'));
  assert.deepEqual(files.sort(), ['batch-001.json', 'batch-001.md', 'batch-002.json', 'batch-002.md']);
  const aSaved = JSON.parse(await readFile(join(session.outDir, 'batches', first.body.batchId + '.json'), 'utf8'));
  const bSaved = JSON.parse(await readFile(join(session.outDir, 'batches', second.body.batchId + '.json'), 'utf8'));
  assert.equal(aSaved.annotations[0].pagePath, '/orders');
  assert.equal(bSaved.annotations[0].comment, '第二批');
  assert.equal(aSaved.idempotencyKey, a.idempotencyKey);
  assert.equal(bSaved.idempotencyKey, b.idempotencyKey);

  const stopped = await http(session, '/stop', { method: 'POST' });
  assert.equal(stopped.status, 200);
  assert.deepEqual(stopped.body, { ok: true, stopping: true });
  await closed;
  const state = JSON.parse(await readFile(join(session.outDir, 'session.json'), 'utf8'));
  assert.equal(state.reason, 'user-stop');
  assert.ok(!Object.hasOwn(state, 'token'));
  assert.deepEqual((await readdir(join(session.outDir, 'batches'))).sort(), files);
  const attachmentPath = aSaved.annotations[0].attachments[0].relPath;
  assert.deepEqual(await readFile(join(session.outDir, attachmentPath)), Buffer.from('ffd8ff', 'hex'));
  await assert.rejects(http(session), { code: 'ECONNREFUSED' });
});

test('health leaves idle expiry unchanged, writes renew it, and extend cannot pass the hard cap', async (t) => {
  const { session, closed } = await listen(t, { idleMs: 1800, hardLimitMs: 2200 });
  await delay(20);
  assert.equal((await http(session)).body.expiresAt, session.expiresAt);
  const invalid = await http(session, '/extend', { method: 'POST', payload: null });
  assert.equal(invalid.status, 400);
  const submitted = await http(session, '/batches', { method: 'POST', payload: rawBatch() });
  assert.equal(submitted.status, 201);
  assert.ok(Date.parse((await http(session)).body.expiresAt) > Date.parse(session.expiresAt));
  const extended = await http(session, '/extend', { method: 'POST', payload: { minutes: 60 } });
  const hardCap = new Date(Date.parse(session.createdAt) + 2200).toISOString();
  assert.deepEqual(extended.body, { ok: true, expiresAt: hardCap });
  assert.equal((await http(session)).body.expiresAt, hardCap);
  await closed;
  const final = JSON.parse(await readFile(join(session.outDir, 'session.json'), 'utf8'));
  assert.equal(final.state, 'stopped');
  assert.equal(final.reason, 'hard-cap');
  assert.ok(!Object.hasOwn(final, 'token'));
});

test('idle expiry records terminal metadata without requiring any requests', async (t) => {
  const { session, closed } = await listen(t, { idleMs: 80, hardLimitMs: 800 });
  await closed;
  const final = JSON.parse(await readFile(join(session.outDir, 'session.json'), 'utf8'));
  assert.equal(final.state, 'stopped');
  assert.equal(final.reason, 'idle-timeout');
  assert.ok(!Object.hasOwn(final, 'token'));
});

test('stop closes a connection with an unfinished request and still records terminal metadata', { timeout: 10000 }, async (t) => {
  assert.equal(FORCE_CLOSE_MS, 2000);
  const invalidOut = await mkdtemp(join(await realpath(tmpdir()), 'wf-invalid-force-close-'));
  t.after(() => rm(invalidOut, { recursive: true, force: true }));
  for (const invalid of [-1, Number.NaN, Number.POSITIVE_INFINITY, 0x80000000, '200']) {
    let leaked;
    try {
      await assert.rejects(
        async () => {
          leaked = await openReceiver({ outDir: invalidOut, forceCloseMs: invalid });
        },
        (error) => error?.code === 'invalidArguments',
      );
    } finally {
      await leaked?.stop().catch(() => {});
    }
  }

  const forceCloseMs = 200;
  const { session, closed } = await listen(t, { idleMs: 8000, forceCloseMs });
  const stalled = request(session.endpoint + '/batches', {
    method: 'POST',
    agent: false,
    headers: {
      Authorization: 'Bearer ' + session.token,
      'Content-Type': 'application/json',
      'Content-Length': '100',
    },
  });
  let closedAt = null;
  let clientClosedAt = null;
  const clientClosed = new Promise((resolve) => {
    stalled.on('error', () => {});
    stalled.once('close', () => {
      clientClosedAt = performance.now();
      resolve();
    });
  });
  t.after(() => stalled.destroy());
  await new Promise((resolve, reject) => {
    stalled.once('error', reject);
    stalled.write('{', resolve);
  });
  // Confirm the listener is active while the other client has a pending body.
  assert.equal((await http(session)).status, 200);
  const start = performance.now();
  const closedTracked = closed.then(() => {
    closedAt = performance.now();
  });
  assert.equal((await http(session, '/stop', { method: 'POST' })).status, 200);
  const stopResponseMs = performance.now() - start;
  await Promise.all([closedTracked, clientClosed]);
  const elapsed = performance.now() - start;
  const closedMs = (closedAt ?? performance.now()) - start;
  const clientClosedMs = (clientClosedAt ?? performance.now()) - start;
  assert.ok(
    closedMs >= forceCloseMs - 50,
    `expected stop to honor forceCloseMs=${forceCloseMs} grace window, closed in ${closedMs.toFixed(1)}ms `
      + `(stopResponse=${stopResponseMs.toFixed(1)}ms, clientClosed=${clientClosedMs.toFixed(1)}ms)`,
  );
  assert.ok(
    elapsed < 4000,
    `expected stop to force-close within 4000ms (forceCloseMs=${forceCloseMs}), took ${elapsed.toFixed(1)}ms `
      + `(stopResponse=${stopResponseMs.toFixed(1)}ms, closed=${closedMs.toFixed(1)}ms, clientClosed=${clientClosedMs.toFixed(1)}ms)`,
  );
  assert.equal(JSON.parse(await readFile(join(session.outDir, 'session.json'), 'utf8')).reason, 'user-stop');
  await assert.rejects(readdir(join(session.outDir, 'batches')), { code: 'ENOENT' });
});

test('a new detached receiver can recover an output directory after process loss', { timeout: 15000 }, async () => {
  const out = await mkdtemp(join(await realpath(tmpdir()), 'wf-crash-'));
  const sessionPath = join(out, 'session.json');
  const pids = new Set();
  const start = async () => {
    const started = await runReceiver(out, 'start', '--ttl-minutes', '0.05');
    assert.equal(started.exit, 0, JSON.stringify(started.receipt));
    const session = JSON.parse(await readFile(sessionPath, 'utf8'));
    assert.equal(session.sessionId, started.receipt.sessionId);
    pids.add(session.pid);
    return session;
  };
  try {
    const first = await start();
    const { owner, ...legacy } = first;
    await writeFile(sessionPath, JSON.stringify(legacy));
    assert.equal((await runReceiver(out, 'status')).receipt.state, 'running');
    // Simulate abrupt process loss for this test's own receiver only.
    process.kill(first.pid, 'SIGKILL');
    await waitForExit(first.pid);
    pids.delete(first.pid);
    assert.equal((await runReceiver(out, 'status')).receipt.state, 'stale');
    assert.equal((await runReceiver(out, 'stop')).receipt.code, 'stopUnconfirmed');

    const recovered = await start();
    assert.notEqual(recovered.sessionId, first.sessionId);
    assert.equal((await http(recovered)).status, 200);
    assert.equal((await runReceiver(out, 'stop')).receipt.state, 'stopped');
    await waitForExit(recovered.pid);
    pids.delete(recovered.pid);
  } finally {
    try {
      if (pids.size) await runReceiver(out, 'stop');
      for (const pid of pids) await waitForExit(pid);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  }
});

async function runCliJson(args) {
  try {
    const { stdout } = await exec(process.execPath, [cli, ...args, '--json'], { timeout: 10000 });
    return { exit: 0, receipt: JSON.parse(stdout) };
  } catch (error) {
    if (!error.stdout) throw error;
    return { exit: error.code, receipt: JSON.parse(error.stdout) };
  }
}

function httpRaw(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'GET', agent: false, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

test('--serve serves packed HTML in-memory without mutating disk, enforces launchToken & Origin, refreshes live and scrubs stop metadata', async (t) => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-serve-core-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const srcA = join(work, 'a.html');
  const packed = join(work, 'packed.html');
  await writeFile(srcA, '<!doctype html><html><body><h1 id="rev">REV_ONE</h1></body></html>');
  const packRes = await runCliJson(['pack', '--input', srcA, '--out', packed, '--revision', 'r1']);
  assert.equal(packRes.exit, 0, JSON.stringify(packRes));
  const diskBefore = await readFile(packed, 'utf8');

  const outDir = join(work, 'feedback');
  await mkdir(outDir, { recursive: true });
  const { session, previewUrl, closed } = await openReceiver({ outDir, idleMs: 15000, serveFile: packed });
  t.after(async () => {
    await http(session, '/stop', { method: 'POST' }).catch(() => {});
    await closed;
  });

  assert.match(previewUrl, /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}\/$/);
  const okPage = await httpRaw(previewUrl);
  assert.equal(okPage.status, 200);
  assert.equal(okPage.headers['cache-control'], 'no-store');
  assert.equal(okPage.headers['referrer-policy'], 'no-referrer');
  assert.equal(okPage.headers['x-content-type-options'], 'nosniff');
  assert.equal(okPage.headers['content-security-policy'], "frame-ancestors 'none'");
  assert.ok(okPage.body.includes('REV_ONE'));
  const autoPairMatch = /<script data-wf-auto-pair="1">window\.__WF_AUTO_PAIR__ = (\{[^\n]+\});<\/script>/.exec(okPage.body);
  assert.ok(autoPairMatch, 'expected tagged auto-pair script');
  const autoPair = JSON.parse(autoPairMatch[1]);
  assert.equal(autoPair.endpoint, session.endpoint);
  assert.notEqual(autoPair.token, session.token, 'auto-pair token must be scoped separately from admin session token');
  assert.ok(okPage.body.indexOf('window.__WF_AUTO_PAIR__') < okPage.body.lastIndexOf('<script>window.__WF_BOOTSTRAP__ = '));

  // Disk file must remain untouched and token-free
  const diskAfter = await readFile(packed, 'utf8');
  assert.equal(diskAfter, diskBefore);
  assert.ok(!diskAfter.includes(session.token));
  assert.ok(!diskAfter.includes(autoPair.token));
  assert.ok(!diskAfter.includes('<script data-wf-auto-pair="1">window.__WF_AUTO_PAIR__ ='));

  // Submit-only auto-pair token works on /health and /batches, but MUST be rejected on /extend and /stop
  const submitSession = { endpoint: session.endpoint, token: autoPair.token };
  assert.equal((await http(submitSession, '/health')).status, 200);
  assert.equal((await http(submitSession, '/extend', { method: 'POST', payload: { minutes: 10 } })).status, 401);
  assert.equal((await http(submitSession, '/stop', { method: 'POST' })).status, 401);

  // Unauthenticated root path returns 401; wrong launchToken returns 404
  assert.equal((await httpRaw(`${session.endpoint}/`)).status, 401);
  assert.equal((await httpRaw(`${session.endpoint}/s/${'0'.repeat(64)}/`)).status, 404);

  // Cross-site navigation / external origin rejected with 403
  assert.equal((await httpRaw(previewUrl, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await httpRaw(previewUrl, { Origin: 'https://evil.invalid' })).status, 403);

  // Same-origin POST /batches allowed with submit-only auto-pair token when --serve is active; external Origin still 403
  const sameOriginBatch = rawBatch();
  sameOriginBatch.annotations[0].pagePath = `/s/${session.launchToken}/#section-2`;
  const accepted = await http(submitSession, '/batches', {
    method: 'POST',
    payload: sameOriginBatch,
    headers: { Origin: session.endpoint },
  });
  assert.equal(accepted.status, 201);
  const stored = JSON.parse(await readFile(join(outDir, 'batches', 'batch-001.json'), 'utf8'));
  assert.equal(stored.annotations[0].pagePath, '/#section-2');
  assert.ok(!JSON.stringify(stored).includes(session.launchToken));

  const evilOrigin = await http(submitSession, '/batches', {
    method: 'POST',
    payload: rawBatch(),
    headers: { Origin: 'https://evil.invalid' },
  });
  assert.equal(evilOrigin.status, 403);

  // Live refresh: overwriting packed HTML with r2 immediately reflects on next GET
  await writeFile(srcA, '<!doctype html><html><body><h1 id="rev">REV_TWO</h1></body></html>');
  assert.equal((await runCliJson(['pack', '--input', srcA, '--out', packed, '--revision', 'r2'])).exit, 0);
  const refreshed = await httpRaw(previewUrl);
  assert.equal(refreshed.status, 200);
  assert.ok(refreshed.body.includes('REV_TWO'));
  assert.ok(!refreshed.body.includes('REV_ONE'));

  // Stop clears both token and launchToken from session.json
  assert.equal((await http(session, '/stop', { method: 'POST' })).status, 200);
  await closed;
  const terminal = JSON.parse(await readFile(join(outDir, 'session.json'), 'utf8'));
  assert.equal(terminal.state, 'stopped');
  assert.ok(!Object.hasOwn(terminal, 'token'));
  assert.ok(!Object.hasOwn(terminal, 'launchToken'));
});

test('openUrlInBrowser handles exit 0, sync throw, spawn error, non-zero exit, and unconfirmed timeout reliably', async () => {
  const okRes = await openUrlInBrowser('http://127.0.0.1:1234/s/abc/', {
    platform: 'darwin',
    spawner: (cmd, args) => {
      assert.equal(cmd, 'open');
      assert.deepEqual(args, ['http://127.0.0.1:1234/s/abc/']);
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => child.emit('exit', 0, null));
      return child;
    },
  });
  assert.deepEqual(okRes, { opened: true });

  // Synchronous spawner throw must NOT crash with ReferenceError on grace timer
  const syncThrowRes = await openUrlInBrowser('http://127.0.0.1:1234/s/abc/', {
    platform: 'linux',
    spawner: () => {
      throw new Error('sync spawn failure');
    },
  });
  assert.equal(syncThrowRes.opened, false);
  assert.match(syncThrowRes.openError, /sync spawn failure/);

  const failRes = await openUrlInBrowser('http://127.0.0.1:1234/s/abc/', {
    platform: 'linux',
    spawner: () => {
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => child.emit('error', Object.assign(new Error('spawn xdg-open ENOENT'), { code: 'ENOENT' })));
      return child;
    },
  });
  assert.equal(failRes.opened, false);
  assert.match(failRes.openError, /ENOENT/);

  const nonZeroRes = await openUrlInBrowser('http://127.0.0.1:1234/s/abc/', {
    platform: 'linux',
    spawner: () => {
      const child = new EventEmitter();
      child.unref = () => {};
      setImmediate(() => child.emit('exit', 1, null));
      return child;
    },
  });
  assert.equal(nonZeroRes.opened, false);
  assert.match(nonZeroRes.openError, /1/);

  // A launcher that hangs past grace window (or exits 1 later) must NOT be misreported as opened: true
  const slowRes = await openUrlInBrowser('http://127.0.0.1:1234/s/abc/', {
    platform: 'linux',
    graceMs: 80,
    spawner: () => {
      const child = new EventEmitter();
      child.unref = () => {};
      setTimeout(() => child.emit('exit', 1, null), 160);
      return child;
    },
  });
  assert.equal(slowRes.opened, false);
  assert.match(slowRes.openError, /previewUrl/);
});

test('receiver wait handles out-of-order concurrent batch publication without duplicates or drops, and reports corrupted batches honestly', async (t) => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-wait-order-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const out = join(work, 'fb');
  await mkdir(join(out, 'batches'), { recursive: true });

  // Simulate concurrent writers: 001 reserved first, 002 committed first
  const mkStored = (batchId, comment) => ({
    schemaVersion: 1,
    batchId,
    idempotencyKey: randomUUID(),
    submittedAt: new Date().toISOString(),
    source: 'offline-html',
    title: '并发测试',
    revision: 'r1',
    candidates: null,
    preference: null,
    annotations: [{
      id: 'ann-1',
      createdAt: new Date().toISOString(),
      pagePath: '/',
      candidateId: null,
      viewport: { w: 1200, h: 800 },
      target: { kind: 'page', precision: 'page' },
      comment,
      attachments: [],
    }],
    summaryNote: null,
    verdictSemantics: 'feedback-only',
  });
  await writeFile(join(out, 'batches', 'batch-002.md'), '# batch-002\n');
  await writeFile(join(out, 'batches', 'batch-002.json'), JSON.stringify(mkStored('batch-002', '先发布的002')) + '\n');

  const first = await waitForBatch(out, { cursor: 'v1:', timeoutMs: 0 });
  assert.equal(first.status, 'batch');
  assert.equal(first.cursor, 'v1:2');
  assert.deepEqual(first.batches.map((b) => b.batchId), ['batch-002']);

  // Now delayed 001 commits -> must deliver 001 (NOT re-deliver 002!)
  await writeFile(join(out, 'batches', 'batch-001.md'), '# batch-001\n');
  await writeFile(join(out, 'batches', 'batch-001.json'), JSON.stringify(mkStored('batch-001', '后发布的001')) + '\n');

  const second = await waitForBatch(out, { cursor: first.cursor, timeoutMs: 0 });
  assert.equal(second.status, 'batch');
  assert.equal(second.cursor, 'v1:1-2');
  assert.deepEqual(second.batches.map((b) => b.batchId), ['batch-001']);

  // Corrupted batch-003 alone -> throws batchCorrupted (never fakes annotationCount: 0)
  await writeFile(join(out, 'batches', 'batch-003.json'), '{not-valid-json');
  await assert.rejects(
    () => waitForBatch(out, { cursor: second.cursor, timeoutMs: 0 }),
    (error) => {
      assert.equal(error.code, 'batchCorrupted');
      assert.equal(error.exitCode, 1);
      assert.doesNotMatch(error.message, /details\.batches|其余批次/);
      assert.equal(error.details.status, 'corrupted');
      assert.equal(error.details.cursor, 'v1:1-3');
      assert.deepEqual(error.details.batches, []);
      assert.equal(error.details.corruptedBatches.length, 1);
      assert.equal(error.details.corruptedBatches[0].batchId, 'batch-003');
      return true;
    },
  );

  // Valid batch-004 (without .md) alongside corrupted batch-005 -> preserves batch-004 with markdownPath: null AND reports batch-005
  await writeFile(join(out, 'batches', 'batch-004.json'), JSON.stringify(mkStored('batch-004', '有效批次')) + '\n');
  await writeFile(join(out, 'batches', 'batch-005.json'), JSON.stringify({ batchId: 'wrong-id' }) + '\n');
  await assert.rejects(
    () => waitForBatch(out, { cursor: 'v1:1-3', timeoutMs: 0 }),
    (error) => {
      assert.equal(error.code, 'batchCorrupted');
      assert.doesNotMatch(error.message, /details\.batches/);
      assert.match(error.message, /保留在 batches 中/);
      assert.equal(error.details.status, 'partial');
      assert.equal(error.details.cursor, 'v1:1-5');
      assert.deepEqual(error.details.batches.map((b) => b.batchId), ['batch-004']);
      assert.equal(error.details.batches[0].markdownPath, null);
      assert.deepEqual(error.details.corruptedBatches.map((b) => b.batchId), ['batch-005']);
      return true;
    },
  );
});

test('detached CLI validates --serve/--open, hides launchToken in status, and receiver wait handles batch/immediate/timeout/stop/stale', { timeout: 20000 }, async () => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-wait-cli-'));
  const out = join(work, 'fb');
  const rawHtml = join(work, 'plain.html');
  const packedHtml = join(work, 'packed.html');
  await writeFile(rawHtml, '<!doctype html><html><body>plain</body></html>');
  assert.equal((await runCliJson(['pack', '--input', rawHtml, '--out', packedHtml])).exit, 0);

  let pid;
  try {
    // Validation errors
    const openOnly = await runReceiver(out, 'start', '--open');
    assert.equal(openOnly.exit, 2);
    assert.equal(openOnly.receipt.code, 'invalidArguments');

    const missingServe = await runReceiver(out, 'start', '--serve', join(work, 'missing.html'));
    assert.equal(missingServe.exit, 1);
    assert.equal(missingServe.receipt.code, 'inputNotFound');

    const nonPacked = await runReceiver(out, 'start', '--serve', rawHtml);
    assert.equal(nonPacked.exit, 2);
    assert.equal(nonPacked.receipt.code, 'invalidServeInput');

    // Start detached receiver with --serve
    const started = await runReceiver(out, 'start', '--serve', packedHtml, '--ttl-minutes', '1');
    assert.equal(started.exit, 0, JSON.stringify(started.receipt));
    assert.equal(started.receipt.batchCount, 0);
    assert.equal(started.receipt.cursor, 'v1:');
    assert.equal(started.receipt.opened, false);
    assert.match(started.receipt.previewUrl, /^http:\/\/127\.0\.0\.1:\d+\/s\/[0-9a-f]{64}\/$/);
    const session = JSON.parse(await readFile(join(out, 'session.json'), 'utf8'));
    pid = session.pid;

    // Argument validation on wait
    const badCursor = await runReceiver(out, 'wait', '--cursor', 'not-a-cursor');
    assert.equal(badCursor.exit, 2);
    assert.equal(badCursor.receipt.code, 'invalidArguments');
    const overTimeout = await runReceiver(out, 'wait', '--cursor', 'v1:', '--timeout-ms', '1800001');
    assert.equal(overTimeout.exit, 2);
    assert.equal(overTimeout.receipt.code, 'invalidArguments');

    // Status exposes servedFile and cursor, but NEVER leaks token, launchToken or previewUrl
    const st = await runReceiver(out, 'status');
    assert.equal(st.exit, 0);
    assert.equal(st.receipt.state, 'running');
    assert.equal(st.receipt.cursor, 'v1:');
    assert.equal(st.receipt.servedFile, await realpath(packedHtml));
    const stText = JSON.stringify(st.receipt);
    assert.ok(!stText.includes(session.token));
    assert.ok(!stText.includes(session.launchToken));
    assert.ok(!stText.includes('/s/'));

    // Concurrent wait wakes up when POST /batches arrives
    const waitPromise = runReceiver(out, 'wait', '--cursor', started.receipt.cursor, '--timeout-ms', '6000');
    await delay(120);
    const b1 = rawBatch();
    b1.annotations[0].comment = '等待唤醒测试';
    const postRes = await http(session, '/batches', { method: 'POST', payload: b1, headers: { Origin: session.endpoint } });
    assert.equal(postRes.status, 201);

    const woken = await waitPromise;
    assert.equal(woken.exit, 0, JSON.stringify(woken.receipt));
    assert.equal(woken.receipt.status, 'batch');
    assert.equal(woken.receipt.batchCount, 1);
    assert.equal(woken.receipt.cursor, 'v1:1');
    assert.equal(woken.receipt.batches.length, 1);
    assert.equal(woken.receipt.batches[0].batchId, 'batch-001');
    assert.equal(woken.receipt.batches[0].annotationCount, 1);
    assert.ok(!JSON.stringify(woken.receipt).includes('dataBase64'));

    // Immediate return when unseen batch already exists
    const immediate = await runReceiver(out, 'wait', '--cursor', 'v1:', '--timeout-ms', '5000');
    assert.equal(immediate.exit, 0);
    assert.equal(immediate.receipt.status, 'batch');
    assert.equal(immediate.receipt.cursor, 'v1:1');
    assert.equal(immediate.receipt.batches[0].batchId, 'batch-001');

    // Timeout returns exit 0 status=timeout without stopping receiver
    const timedOut = await runReceiver(out, 'wait', '--cursor', woken.receipt.cursor, '--timeout-ms', '250');
    assert.equal(timedOut.exit, 0, JSON.stringify(timedOut.receipt));
    assert.equal(timedOut.receipt.status, 'timeout');
    assert.equal(timedOut.receipt.batchCount, 1);
    assert.equal(timedOut.receipt.cursor, 'v1:1');
    assert.equal((await runReceiver(out, 'status')).receipt.state, 'running');

    // Concurrent wait wakes cleanly when receiver stops
    const stopWait = runReceiver(out, 'wait', '--cursor', woken.receipt.cursor, '--timeout-ms', '6000');
    await delay(120);
    const stopped = await runReceiver(out, 'stop');
    assert.equal(stopped.exit, 0);
    await waitForExit(pid);
    pid = undefined;
    const stopRes = await stopWait;
    assert.equal(stopRes.exit, 0, JSON.stringify(stopRes.receipt));
    assert.equal(stopRes.receipt.status, 'stopped');

    // Stale session returns exit 1 receiverStale
    await writeFile(join(out, 'session.json'), '{"damaged"');
    const staleWait = await runReceiver(out, 'wait', '--cursor', woken.receipt.cursor, '--timeout-ms', '1000');
    assert.equal(staleWait.exit, 1);
    assert.equal(staleWait.receipt.code, 'receiverStale');
  } finally {
    try {
      if (pid) {
        await runReceiver(out, 'stop').catch(() => {});
        await waitForExit(pid);
      }
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
});

test('waitForBatch tolerates live graceful shutdown transitions while still rejecting genuine stale sessions', async (t) => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-wait-shutdown-'));
  const timers = [];
  const pendingOps = [];
  const pendingErrors = [];
  const trackOp = (promise) => {
    pendingOps.push(promise.catch((error) => {
      pendingErrors.push(error);
    }));
  };
  t.after(async () => {
    for (const timer of timers) clearTimeout(timer);
    await Promise.all(pendingOps);
    await rm(work, { recursive: true, force: true });
  });
  const now = new Date();
  const baseSession = (outDir) => ({
    owner: 'web-feedback',
    sessionId: 'wf-' + randomUUID(),
    pid: process.pid,
    port: 1,
    endpoint: 'http://127.0.0.1:1',
    outDir,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  });

  // Phase 1 race: /health fails while live daemon has not yet renamed terminal session.json
  const outA = join(work, 'phase1');
  await mkdir(outA, { recursive: true });
  const runningA = { ...baseSession(outA), state: 'running', token: 'a'.repeat(64) };
  await writeFile(join(outA, 'session.json'), JSON.stringify(runningA) + '\n');
  const waitA = waitForBatch(outA, { cursor: 'v1:', timeoutMs: 3000 });
  timers.push(setTimeout(() => {
    const { token: _t, ...terminalA } = runningA;
    trackOp(writeAtomic(join(outA, 'session.json'), JSON.stringify({ ...terminalA, state: 'stopped', reason: 'user-stop' }) + '\n'));
  }, 80));
  const resA = await waitA;
  assert.equal(resA.status, 'stopped');
  assert.equal(resA.reason, 'user-stop');

  // Phase 2 race: terminal session.json already written while .wf-receiver-owner is still releasing
  const outB = join(work, 'phase2');
  await mkdir(join(outB, '.wf-receiver-owner'), { recursive: true });
  const ownerFile = join(outB, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`);
  await writeFile(ownerFile, '');
  const terminalB = { ...baseSession(outB), state: 'stopped', reason: 'user-stop' };
  await writeFile(join(outB, 'session.json'), JSON.stringify(terminalB) + '\n');
  const waitB = waitForBatch(outB, { cursor: 'v1:', timeoutMs: 3000 });
  timers.push(setTimeout(() => {
    trackOp(rm(join(outB, '.wf-receiver-owner'), { recursive: true, force: true }));
  }, 80));
  const resB = await waitB;
  assert.equal(resB.status, 'stopped');
  assert.equal(resB.reason, 'user-stop');
  await Promise.all(pendingOps);
  assert.deepEqual(pendingErrors, []);

  // Negative control: persistent stale live-owner (never releases) must still reject with receiverStale
  const outC = join(work, 'stuck');
  await mkdir(join(outC, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outC, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  await writeFile(join(outC, 'session.json'), JSON.stringify({ ...baseSession(outC), state: 'stopped', reason: 'user-stop' }) + '\n');
  await assert.rejects(
    () => waitForBatch(outC, { cursor: 'v1:', timeoutMs: 3000, staleGraceMs: 120 }),
    (error) => error.code === 'receiverStale' && error.exitCode === 1,
  );
});

test('waitForBatch re-reads receiver status when graceful shutdown completes between receiverStatus and isTransientShutdown', async (t) => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-wait-toctou-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const now = new Date();
  const baseSession = (outDir) => ({
    owner: 'web-feedback',
    sessionId: 'wf-' + randomUUID(),
    pid: process.pid,
    port: 1,
    endpoint: 'http://127.0.0.1:1',
    outDir,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  });

  // Phase 2 TOCTOU: receiverStatus sees stopped + live owner, then daemon releases .wf-receiver-owner
  // before isTransientShutdown runs.
  const outPhase2 = join(work, 'phase2-toctou');
  await mkdir(join(outPhase2, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outPhase2, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  await writeFile(
    join(outPhase2, 'session.json'),
    JSON.stringify({ ...baseSession(outPhase2), state: 'stopped', reason: 'user-stop' }) + '\n',
  );
  let phase2Reads = 0;
  let phase2InitialState;
  const resPhase2 = await waitForBatch(outPhase2, {
    cursor: 'v1:',
    timeoutMs: 3000,
    receiverStatusFn: async (dir, opts) => {
      phase2Reads += 1;
      const snap = await receiverStatus(dir, opts);
      if (phase2Reads === 1) {
        phase2InitialState = snap.state;
        await rm(join(dir, '.wf-receiver-owner'), { recursive: true, force: true });
      }
      return snap;
    },
  });
  assert.equal(phase2InitialState, 'stale');
  assert.equal(resPhase2.status, 'stopped');
  assert.equal(resPhase2.reason, 'user-stop');

  // Phase 1 TOCTOU: receiverStatus sees running + unreachable /health, then daemon writes terminal
  // session.json (with no owner lock left) before isTransientShutdown runs.
  const outPhase1 = join(work, 'phase1-toctou');
  await mkdir(outPhase1, { recursive: true });
  const running1 = { ...baseSession(outPhase1), state: 'running', token: 'c'.repeat(64) };
  await writeFile(join(outPhase1, 'session.json'), JSON.stringify(running1) + '\n');
  let phase1Reads = 0;
  let phase1InitialState;
  const resPhase1 = await waitForBatch(outPhase1, {
    cursor: 'v1:',
    timeoutMs: 3000,
    receiverStatusFn: async (dir, opts) => {
      phase1Reads += 1;
      const snap = await receiverStatus(dir, opts);
      if (phase1Reads === 1) {
        phase1InitialState = snap.state;
        const { token: _t, ...terminal } = running1;
        await writeFile(join(dir, 'session.json'), JSON.stringify({ ...terminal, state: 'stopped', reason: 'user-stop' }) + '\n');
      }
      return snap;
    },
  });
  assert.equal(phase1InitialState, 'stale');
  assert.equal(resPhase1.status, 'stopped');
  assert.equal(resPhase1.reason, 'user-stop');

  // Negative control: genuinely damaged session.json must still fail fast without waiting for staleGraceMs.
  const outDamaged = join(work, 'damaged');
  await mkdir(outDamaged, { recursive: true });
  await writeFile(join(outDamaged, 'session.json'), '{"damaged"');
  let damagedStatusCalls = 0;
  await assert.rejects(
    () => waitWithin(outDamaged, {
      cursor: 'v1:',
      timeoutMs: 3000,
      staleGraceMs: 2500,
      receiverStatusFn: (dir, opts) => {
        damagedStatusCalls += 1;
        return receiverStatus(dir, opts);
      },
    }, 1000),
    (error) => error.code === 'receiverStale' && error.exitCode === 1,
  );
  assert.ok(damagedStatusCalls <= 2, `genuine damaged session.json should not poll grace loop (got ${damagedStatusCalls} status calls)`);
});

test('stopReceiver re-reads terminal session.json when daemon exits right after readSession and still rejects unconfirmed deaths', async (t) => {
  const out = await mkdtemp(join(await realpath(tmpdir()), 'wf-stop-toctou-'));
  t.after(() => rm(out, { recursive: true, force: true }));
  const now = new Date();
  const running = {
    owner: 'web-feedback',
    state: 'running',
    sessionId: 'wf-' + randomUUID(),
    pid: 999_999,
    port: 1,
    endpoint: 'http://127.0.0.1:1',
    outDir: out,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    token: 'b'.repeat(64),
  };
  await writeFile(join(out, 'session.json'), JSON.stringify(running) + '\n');
  let reads = 0;
  const confirmed = await stopReceiver(out, {
    callReceiverFn: async () => ({ status: 200, data: { ok: true, stopping: true } }),
    processExistsFn: () => false,
    readSessionFn: async (dir) => {
      reads += 1;
      const snap = await readSession(dir);
      if (reads === 2) {
        const { token: _t, ...terminal } = running;
        await writeFile(join(out, 'session.json'), JSON.stringify({ ...terminal, state: 'stopped', reason: 'user-stop' }) + '\n');
      }
      return snap;
    },
  });
  assert.deepEqual(confirmed, { state: 'stopped', reason: 'user-stop', batchCount: 0 });

  // Negative control: daemon exits while session.json remains running -> still stopUnconfirmed
  await writeFile(join(out, 'session.json'), JSON.stringify(running) + '\n');
  await assert.rejects(
    () => stopReceiver(out, {
      callReceiverFn: async () => ({ status: 200, data: { ok: true, stopping: true } }),
      processExistsFn: () => false,
    }),
    (error) => error.code === 'stopUnconfirmed' && error.exitCode === 1,
  );
});

test('writeAtomic retries transient Windows rename locks and fails fast on non-Windows EPERM', async (t) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'wf-atomic-win-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'session.json');

  let attempts = 0;
  await writeAtomic(target, '{"ok":true}\n', 0o600, {
    platform: 'win32',
    retryDelayMs: 5,
    renamer: async (src, dst) => {
      attempts += 1;
      if (attempts <= 2) throw Object.assign(new Error('busy'), { code: attempts === 1 ? 'EBUSY' : 'EPERM' });
      return rename(src, dst);
    },
  });
  assert.equal(attempts, 3);
  assert.equal(await readFile(target, 'utf8'), '{"ok":true}\n');
  assert.deepEqual(await readdir(dir), ['session.json']);

  let posixAttempts = 0;
  await assert.rejects(
    () => writeAtomic(target, '{"nope":true}\n', 0o600, {
      platform: 'linux',
      retryDelayMs: 5,
      renamer: async () => {
        posixAttempts += 1;
        throw Object.assign(new Error('denied'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(posixAttempts, 1);
  assert.equal(await readFile(target, 'utf8'), '{"ok":true}\n');
});

test('readOutputOwner retries transient Windows scandir/lstat errors, fails closed on persistent EPERM, and fails fast on POSIX', async (t) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'wf-owner-win-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lock = join(dir, '.wf-receiver-owner');
  await mkdir(lock);

  // Simulated Windows DELETE_PENDING during concurrent rmdir/rm: lstat passes, scandir hits EPERM,
  // then subsequent retry observes ENOENT and cleanly resolves null.
  let winAttempts = 0;
  const releasedOwner = await readOutputOwner(lock, {
    platform: 'win32',
    retryDelayMs: 5,
    lstatFn: async (target) => {
      winAttempts += 1;
      if (winAttempts >= 3) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return lstat(target);
    },
    readdirFn: async () => {
      throw Object.assign(new Error('operation not permitted, scandir'), {
        code: 'EPERM',
        errno: -4048,
        syscall: 'scandir',
      });
    },
  });
  assert.equal(releasedOwner, null);
  assert.equal(winAttempts, 3);

  // Genuine persistent Windows ACL EPERM must fail closed after bounded retries (never swallowed as null).
  let persistentAttempts = 0;
  await assert.rejects(
    () => readOutputOwner(lock, {
      platform: 'win32',
      retryDelayMs: 1,
      lstatFn: (target) => lstat(target),
      readdirFn: async () => {
        persistentAttempts += 1;
        throw Object.assign(new Error('persistent acl denied'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(persistentAttempts, 6);

  // Non-Windows EPERM must fail fast without retries.
  let posixAttempts = 0;
  await assert.rejects(
    () => readOutputOwner(lock, {
      platform: 'linux',
      retryDelayMs: 1,
      lstatFn: (target) => lstat(target),
      readdirFn: async () => {
        posixAttempts += 1;
        throw Object.assign(new Error('denied'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(posixAttempts, 1);

  // Non-directory lock path fails immediately without retrying even on win32.
  const fileLock = join(dir, 'not-a-dir');
  await writeFile(fileLock, 'foreign');
  let nonDirAttempts = 0;
  await assert.rejects(
    () => readOutputOwner(fileLock, {
      platform: 'win32',
      retryDelayMs: 1,
      lstatFn: async (target) => {
        nonDirAttempts += 1;
        return lstat(target);
      },
    }),
    /接收器所有权路径已被占用/,
  );
  assert.equal(nonDirAttempts, 1);

  // Transient Windows lstat EBUSY recovers to read a valid live owner.
  const liveOwnerName = `${process.pid}-${randomUUID()}`;
  await writeFile(join(lock, liveOwnerName), '');
  let lstatTransient = 0;
  const recoveredLive = await readOutputOwner(lock, {
    platform: 'win32',
    retryDelayMs: 1,
    lstatFn: async (target) => {
      lstatTransient += 1;
      if (lstatTransient === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      return lstat(target);
    },
  });
  assert.deepEqual(recoveredLive, { name: liveOwnerName, pid: process.pid });
  assert.ok(lstatTransient >= 2);

  // TOCTOU between lstat and readdir: broken symlink or symlink-to-external-dir must be rejected,
  // never returning null or following into an external directory.
  const brokenLinkLock = join(dir, 'broken-link-lock');
  await mkdir(brokenLinkLock);
  await assert.rejects(
    () => readOutputOwner(brokenLinkLock, {
      lstatFn: (target) => lstat(target),
      readdirFn: async (target) => {
        await rm(target, { recursive: true, force: true });
        await symlink(join(dir, 'does-not-exist'), target);
        return readdir(target);
      },
    }),
    /接收器所有权路径已被占用/,
  );

  const extVictim = join(dir, 'external-victim');
  await mkdir(extVictim);
  await writeFile(join(extVictim, `999999-${randomUUID()}`), 'keep');
  const dirLinkLock = join(dir, 'dir-link-lock');
  await mkdir(dirLinkLock);
  await assert.rejects(
    () => readOutputOwner(dirLinkLock, {
      lstatFn: (target) => lstat(target),
      readdirFn: async (target) => {
        await rm(target, { recursive: true, force: true });
        await symlink(extVictim, target);
        return readdir(target);
      },
    }),
    /接收器所有权路径已被占用/,
  );

  // TOCTOU swap to a symlink pointing to an EMPTY external directory must also be rejected (T5).
  const emptyVictim = join(dir, 'empty-external-victim');
  await mkdir(emptyVictim);
  const emptyDirLinkLock = join(dir, 'empty-dir-link-lock');
  await mkdir(emptyDirLinkLock);
  await assert.rejects(
    () => readOutputOwner(emptyDirLinkLock, {
      lstatFn: (target) => lstat(target),
      readdirFn: async (target) => {
        await rm(target, { recursive: true, force: true });
        await symlink(emptyVictim, target);
        return readdir(target);
      },
    }),
    /接收器所有权路径已被占用/,
  );
  assert.equal((await lstat(emptyDirLinkLock)).isSymbolicLink(), true);
});

test('removeOwnerFile retries transient Windows unlink errors and fails fast on POSIX or persistent EPERM', async (t) => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), 'wf-unlink-win-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, 'owner-file');
  await writeFile(target, '');

  // Concurrent Windows DELETE_PENDING / EBUSY during stale lock cleanup settles to ENOENT cleanly.
  let winAttempts = 0;
  await removeOwnerFile(target, {
    platform: 'win32',
    retryDelayMs: 5,
    unlinker: async (path) => {
      winAttempts += 1;
      if (winAttempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      if (winAttempts === 2) throw Object.assign(new Error('delete pending'), { code: 'EPERM' });
      await rm(path, { force: true });
      throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    },
  });
  assert.equal(winAttempts, 3);
  await assert.rejects(() => lstat(target), { code: 'ENOENT' });

  // Persistent Windows EPERM still fails closed after bounded retries.
  let persistentAttempts = 0;
  await assert.rejects(
    () => removeOwnerFile(target, {
      platform: 'win32',
      retryDelayMs: 1,
      unlinker: async () => {
        persistentAttempts += 1;
        throw Object.assign(new Error('acl denied'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(persistentAttempts, 6);

  // Non-Windows EPERM fails fast without retries.
  let posixAttempts = 0;
  await assert.rejects(
    () => removeOwnerFile(target, {
      platform: 'linux',
      retryDelayMs: 1,
      unlinker: async () => {
        posixAttempts += 1;
        throw Object.assign(new Error('denied'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(posixAttempts, 1);
});

test('acquireOutput retries transient Windows rename/cleanup contention, bounds persistent missing-lock EPERM, and refuses non-directory targets before rename', async (t) => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-acquire-win-'));
  t.after(() => rm(work, { recursive: true, force: true }));

  // 1. Transient Windows EBUSY / EACCES during rename contention settles and acquires cleanly.
  const outTransient = join(work, 'transient');
  await mkdir(outTransient);
  let transientAttempts = 0;
  const release = await acquireOutput(outTransient, {
    platform: 'win32',
    retryDelayMs: 5,
    renameFn: async (src, dst) => {
      transientAttempts += 1;
      if (transientAttempts === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
      if (transientAttempts === 2) throw Object.assign(new Error('access'), { code: 'EACCES' });
      return rename(src, dst);
    },
  });
  assert.equal(transientAttempts, 3);
  assert.ok(await readOutputOwner(join(outTransient, '.wf-receiver-owner')));
  await release();
  assert.equal(await readOutputOwner(join(outTransient, '.wf-receiver-owner')), null);

  // 2. Persistent Windows EPERM on rename while lock is missing must fail closed within bounded retries
  //    (never spinning indefinitely) and retry transient stage cleanup in finally.
  const outPersistent = join(work, 'persistent-win');
  await mkdir(outPersistent);
  let persistentRenames = 0;
  let stageCleanups = 0;
  await assert.rejects(
    () => acquireOutput(outPersistent, {
      platform: 'win32',
      retryDelayMs: 1,
      timeoutMs: 1000,
      renameFn: async () => {
        persistentRenames += 1;
        throw Object.assign(new Error('persistent win eperm'), { code: 'EPERM' });
      },
      rmFn: async (target, opts) => {
        stageCleanups += 1;
        if (stageCleanups === 1) throw Object.assign(new Error('stage busy'), { code: 'EBUSY' });
        return rm(target, opts);
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(persistentRenames, 6);
  assert.equal(stageCleanups, 2);
  assert.deepEqual(await readdir(outPersistent), []);

  // 3. Non-Windows EPERM on rename fails fast on attempt 1 without spinning.
  const outPosix = join(work, 'posix-eperm');
  await mkdir(outPosix);
  let posixRenames = 0;
  await assert.rejects(
    () => acquireOutput(outPosix, {
      platform: 'linux',
      retryDelayMs: 1,
      timeoutMs: 500,
      renameFn: async () => {
        posixRenames += 1;
        throw Object.assign(new Error('posix eperm'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(posixRenames, 1);
  assert.deepEqual(await readdir(outPosix), []);

  // 4. Existing foreign non-directory at .wf-receiver-owner must be rejected before calling rename
  //    (preventing Windows MoveFileExW from overwriting a regular file), and persistent finally cleanup
  //    errors must never mask the primary error.
  const outForeign = join(work, 'foreign-file');
  await mkdir(outForeign);
  const foreignLock = join(outForeign, '.wf-receiver-owner');
  await writeFile(foreignLock, 'keep-me');
  let foreignRenames = 0;
  let failedStageCleanups = 0;
  await assert.rejects(
    () => acquireOutput(outForeign, {
      platform: 'win32',
      retryDelayMs: 1,
      renameFn: async (src, dst) => {
        foreignRenames += 1;
        return rename(src, dst);
      },
      rmFn: async () => {
        failedStageCleanups += 1;
        throw Object.assign(new Error('stage locked'), { code: 'EBUSY' });
      },
    }),
    /接收器所有权路径已被占用/,
  );
  assert.equal(foreignRenames, 0);
  assert.equal(failedStageCleanups, 6);
  assert.equal(await readFile(foreignLock, 'utf8'), 'keep-me');

  // 5. Invalid timeoutMs / retryDelayMs are rejected before mkdtemp (zero leaked stage directories).
  const outInvalid = join(work, 'invalid-opts');
  await mkdir(outInvalid);
  for (const badTimeout of [Number.NaN, '10', 10n, -1, Infinity]) {
    await assert.rejects(
      () => acquireOutput(outInvalid, { timeoutMs: badTimeout }),
      (error) => error.code === 'invalidArguments',
    );
  }
  assert.deepEqual(await readdir(outInvalid), []);

  // 6. Stale dead-PID lock cleaned at deadline=0 still gets its post-cleanup rename attempt and succeeds.
  const outStale = join(work, 'stale-deadline');
  await mkdir(join(outStale, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outStale, '.wf-receiver-owner', `99999999-${randomUUID()}`), '');
  const releaseStale = await acquireOutput(outStale, { timeoutMs: 0, retryDelayMs: 1 });
  assert.ok(await readOutputOwner(join(outStale, '.wf-receiver-owner')));
  await releaseStale();
  assert.equal(await readOutputOwner(join(outStale, '.wf-receiver-owner')), null);

  // 6b. Empty stale lock directory cleaned on win32 at timeoutMs=0 also gets one post-cleanup rename retry (T8),
  //     while a genuinely missing lock hitting EPERM at timeoutMs=0 still fails fast without retrying.
  const outEmptyWin = join(work, 'empty-stale-win-zero');
  await mkdir(join(outEmptyWin, '.wf-receiver-owner'), { recursive: true });
  let emptyWinRenames = 0;
  const releaseEmptyWin = await acquireOutput(outEmptyWin, {
    platform: 'win32',
    timeoutMs: 0,
    retryDelayMs: 1,
    renameFn: async (src, dst) => {
      emptyWinRenames += 1;
      try {
        const entries = await readdir(dst);
        if (entries.length === 0) throw Object.assign(new Error('operation not permitted, rename'), { code: 'EPERM' });
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return rename(src, dst);
    },
  });
  assert.equal(emptyWinRenames, 2);
  assert.ok(await readOutputOwner(join(outEmptyWin, '.wf-receiver-owner')));
  await releaseEmptyWin();
  assert.equal(await readOutputOwner(join(outEmptyWin, '.wf-receiver-owner')), null);

  const outMissingWinZero = join(work, 'missing-win-zero');
  await mkdir(outMissingWinZero);
  let missingWinZeroRenames = 0;
  await assert.rejects(
    () => acquireOutput(outMissingWinZero, {
      platform: 'win32',
      timeoutMs: 0,
      retryDelayMs: 1,
      renameFn: async () => {
        missingWinZeroRenames += 1;
        throw Object.assign(new Error('missing lock eperm'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(missingWinZeroRenames, 1);

  // 6c. acquireOutput rejects TOCTOU swap to symlink-to-empty-dir instead of rmdir-ing the symlink (T5).
  const emptyExternal = join(work, 'acquire-empty-external');
  await mkdir(emptyExternal);
  const outAcqSymlink = join(work, 'acquire-empty-symlink');
  await mkdir(join(outAcqSymlink, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outAcqSymlink, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  let swappedToEmptySymlink = false;
  await assert.rejects(
    () => acquireOutput(outAcqSymlink, {
      timeoutMs: 200,
      readdirFn: async (target) => {
        if (!swappedToEmptySymlink) {
          swappedToEmptySymlink = true;
          await rm(target, { recursive: true, force: true });
          await symlink(emptyExternal, target);
        }
        return readdir(target);
      },
    }),
    /接收器所有权路径已被占用/,
  );
  assert.equal((await lstat(join(outAcqSymlink, '.wf-receiver-owner'))).isSymbolicLink(), true);

  // 7. Live-owner contention never starts a fresh rename after deadline expires.
  const outDeadline = join(work, 'live-deadline');
  await mkdir(outDeadline);
  const holderRelease = await acquireOutput(outDeadline);
  let timedRenames = 0;
  const startedAt = performance.now();
  try {
    await assert.rejects(
      () => acquireOutput(outDeadline, {
        timeoutMs: 15,
        retryDelayMs: 1,
        renameFn: async (src, dst) => {
          timedRenames += 1;
          return rename(src, dst);
        },
        sleepFn: async (ms) => {
          assert.ok(ms <= 15, 'contention sleep must fit the acquisition budget');
          // Wake late with the lock already available, without racing the initial rename.
          await delay(25);
          await holderRelease();
        },
      }),
      (error) => error.code === 'receiverAlreadyRunning',
    );
    assert.equal(timedRenames, 1);
    assert.ok(performance.now() - startedAt < 500, 'contention must settle promptly');
  } finally {
    await holderRelease();
  }

  // 7b. Deterministic early timer wakeup regression (simulating libuv integer-ms truncation returning
  //     < requestedMs): final clamped waits never wrap around into a spurious extra rename, still
  //     honor AbortSignal during the final wait, and normal >25ms retries still acquire within budget.
  const outEarlyWake = join(work, 'live-early-wake');
  await mkdir(outEarlyWake);
  const earlyHolderRelease = await acquireOutput(outEarlyWake);
  try {
    let fakeNow = 100;
    let earlyRenames = 0;
    await assert.rejects(
      () => acquireOutput(outEarlyWake, {
        timeoutMs: 15,
        retryDelayMs: 1,
        nowMsFn: () => fakeNow,
        sleepFn: async (ms) => {
          // Simulate libuv waking 0.5ms early on the clamped 15ms wait, then crossing deadline on follow-up sleep.
          fakeNow += ms > 1 ? ms - 0.5 : ms;
        },
        renameFn: async (src, dst) => {
          earlyRenames += 1;
          return rename(src, dst);
        },
      }),
      (error) => error.code === 'receiverAlreadyRunning',
    );
    assert.equal(earlyRenames, 1);
    assert.ok(fakeNow >= 115 && fakeNow <= 116, `expected final clamped wait to settle near deadline 115 without sleeping full 25ms poll, got ${fakeNow}`);

    // AbortSignal during final clamped wait must still preempt receiverAlreadyRunning and clean stage.
    const abortAc = new AbortController();
    const abortReason = Object.assign(new Error('aborted during final wait'), { code: 'interrupted', exitCode: 143 });
    let abortNow = 200;
    let abortRenames = 0;
    await assert.rejects(
      () => acquireOutput(outEarlyWake, {
        timeoutMs: 15,
        signal: abortAc.signal,
        nowMsFn: () => abortNow,
        sleepFn: async (ms, signal) => {
          abortNow += ms - 1;
          abortAc.abort(abortReason);
          if (signal?.aborted) throw signal.reason;
        },
        renameFn: async (src, dst) => {
          abortRenames += 1;
          return rename(src, dst);
        },
      }),
      (error) => error === abortReason,
    );
    assert.equal(abortRenames, 1);
    assert.equal((await readdir(outEarlyWake)).some((name) => name.startsWith('.wf-receiver-start-')), false);

    // AbortSignal racing with final clamped wait completion (signal aborted right as deadline is reached)
    // must still reject with the abort reason rather than receiverAlreadyRunning.
    const raceAc = new AbortController();
    const raceReason = Object.assign(new Error('aborted at deadline'), { code: 'interrupted', exitCode: 143 });
    let raceNow = 250;
    await assert.rejects(
      () => acquireOutput(outEarlyWake, {
        timeoutMs: 15,
        signal: raceAc.signal,
        nowMsFn: () => raceNow,
        sleepFn: async (ms) => {
          raceNow += ms;
          raceAc.abort(raceReason);
        },
      }),
      (error) => error === raceReason,
    );
    assert.equal((await readdir(outEarlyWake)).some((name) => name.startsWith('.wf-receiver-start-')), false);

    // Budget larger than one 25ms poll interval still retries and acquires when holder releases in time.
    let retryNow = 300;
    let retryRenames = 0;
    const retryRelease = await acquireOutput(outEarlyWake, {
      timeoutMs: 60,
      nowMsFn: () => retryNow,
      sleepFn: async (ms) => {
        retryNow += ms;
        await earlyHolderRelease();
      },
      renameFn: async (src, dst) => {
        retryRenames += 1;
        return rename(src, dst);
      },
    });
    assert.equal(retryRenames, 2);
    await retryRelease();
  } finally {
    await earlyHolderRelease().catch(() => {});
  }

  // 7c. Missing-lock transient retry also enforces deadline when backoff >= remaining or sleep wakes early.
  const outMissingDeadline = join(work, 'missing-early-wake');
  await mkdir(outMissingDeadline);
  let missingNow = 400;
  let missingRenames = 0;
  await assert.rejects(
    () => acquireOutput(outMissingDeadline, {
      platform: 'win32',
      timeoutMs: 10,
      retryDelayMs: 15,
      nowMsFn: () => missingNow,
      sleepFn: async (ms) => {
        missingNow += ms > 1 ? ms - 0.5 : ms;
      },
      renameFn: async () => {
        missingRenames += 1;
        throw Object.assign(new Error('missing lock eperm'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(missingRenames, 1);
  assert.ok(missingNow >= 410 && missingNow <= 411, `expected missing-lock clamped wait to settle near deadline 410 without sleeping full backoff, got ${missingNow}`);

  // Missing-lock retry where backoff < remaining but sleep overshoots deadline must also stop without a 2nd rename.
  let overshootNow = 500;
  let overshootRenames = 0;
  await assert.rejects(
    () => acquireOutput(outMissingDeadline, {
      platform: 'win32',
      timeoutMs: 10,
      retryDelayMs: 5,
      nowMsFn: () => overshootNow,
      sleepFn: async () => {
        overshootNow += 12;
      },
      renameFn: async () => {
        overshootRenames += 1;
        throw Object.assign(new Error('missing lock overshoot eperm'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(overshootRenames, 1);

  // 7d. Guard seams: huge finite timeout/backoff clamps single sleep to signed 32-bit timer max,
  //     clock failure still cleans stage, and custom sleepFn rejection unwraps signal.reason.
  let hugeNow = 0;
  const hugeSleeps = [];
  await assert.rejects(
    () => acquireOutput(outMissingDeadline, {
      platform: 'win32',
      timeoutMs: 3_000_000_000,
      retryDelayMs: 3_000_000_000,
      nowMsFn: () => hugeNow,
      sleepFn: async (ms) => {
        hugeSleeps.push(ms);
        hugeNow += ms;
      },
      renameFn: async () => {
        throw Object.assign(new Error('huge backoff eperm'), { code: 'EPERM' });
      },
    }),
    { code: 'EPERM' },
  );
  assert.ok(hugeSleeps.length >= 2 && hugeSleeps.every((ms) => ms > 0 && ms <= 2_147_483_647), `unexpected huge sleeps: ${hugeSleeps}`);

  await assert.rejects(
    () => acquireOutput(outMissingDeadline, {
      nowMsFn: () => { throw new Error('clock exploded'); },
    }),
    /clock exploded/,
  );
  assert.deepEqual(await readdir(outMissingDeadline), []);

  const wrapAc = new AbortController();
  const wrapReason = Object.assign(new Error('wrapped abort reason'), { code: 'interrupted', exitCode: 143 });
  await assert.rejects(
    () => acquireOutput(outMissingDeadline, {
      platform: 'win32',
      timeoutMs: 10,
      retryDelayMs: 15,
      signal: wrapAc.signal,
      sleepFn: async (ms, signal) => {
        setTimeout(() => wrapAc.abort(wrapReason), 5);
        await delay(ms, undefined, { signal });
      },
      renameFn: async () => {
        throw Object.assign(new Error('missing lock eperm'), { code: 'EPERM' });
      },
    }),
    (error) => error === wrapReason,
  );
  assert.deepEqual(await readdir(outMissingDeadline), []);

  // 7e. AbortSignal arriving during stale or missing-lock cleanup must take priority over renameError (B-20261218-10).
  const outAbortStale = join(work, 'abort-stale-missing');
  await mkdir(outAbortStale);
  const abortMissingAc = new AbortController();
  const abortMissingReason = Object.assign(new Error('abort during missing rmdir'), { code: 'interrupted', exitCode: 143 });
  await assert.rejects(
    () => acquireOutput(outAbortStale, {
      platform: 'win32',
      timeoutMs: 0,
      retryDelayMs: 1,
      signal: abortMissingAc.signal,
      renameFn: async () => { throw Object.assign(new Error('missing lock eperm'), { code: 'EPERM' }); },
      rmdirFn: async (target) => {
        abortMissingAc.abort(abortMissingReason);
        return rmdir(target);
      },
    }),
    (error) => error === abortMissingReason,
  );
  assert.deepEqual(await readdir(outAbortStale), []);

  const abortDeadAc = new AbortController();
  const abortDeadReason = Object.assign(new Error('abort during 2nd dead-PID cleanup'), { code: 'interrupted', exitCode: 143 });
  await mkdir(join(outAbortStale, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outAbortStale, '.wf-receiver-owner', `99999999-${randomUUID()}`), '');
  let deadUnlinks = 0;
  await assert.rejects(
    () => acquireOutput(outAbortStale, {
      timeoutMs: 0,
      retryDelayMs: 1,
      signal: abortDeadAc.signal,
      renameFn: async () => { throw Object.assign(new Error('lock exists'), { code: 'EEXIST' }); },
      unlinker: async (target) => {
        deadUnlinks += 1;
        if (deadUnlinks === 2) abortDeadAc.abort(abortDeadReason);
        // Keep a stale owner marker after 1st cleanup so 2nd attempt hits dead-PID recovery at deadline.
        if (deadUnlinks === 1) {
          await rm(target, { force: true });
          await writeFile(join(outAbortStale, '.wf-receiver-owner', `99999998-${randomUUID()}`), '');
          return;
        }
        return rm(target, { force: true });
      },
    }),
    (error) => error === abortDeadReason,
  );
  await rm(join(outAbortStale, '.wf-receiver-owner'), { recursive: true, force: true });
  assert.deepEqual(await readdir(outAbortStale), []);

  // 7f. Non-clamped retries must re-check deadline after next-iteration lstat before calling renameFn (B-20261218-11),
  //     while still preserving first post-stale-cleanup rename at timeoutMs=0.
  const outLstatCutoff = join(work, 'lstat-cutoff');
  await mkdir(outLstatCutoff);
  const cutoffHolderRelease = await acquireOutput(outLstatCutoff);
  try {
    let liveCutoffNow = 0;
    let liveCutoffRenames = 0;
    let liveCutoffAfterSleep = false;
    await assert.rejects(
      () => acquireOutput(outLstatCutoff, {
        timeoutMs: 26,
        nowMsFn: () => liveCutoffNow,
        sleepFn: async (ms) => {
          liveCutoffNow += ms;
          liveCutoffAfterSleep = true;
          await cutoffHolderRelease();
        },
        lstatFn: async (target) => {
          if (liveCutoffAfterSleep) {
            liveCutoffAfterSleep = false;
            liveCutoffNow += 2; // pushes 25 -> 27 >= 26 before 2nd rename
          }
          return lstat(target);
        },
        renameFn: async (src, dst) => {
          liveCutoffRenames += 1;
          return rename(src, dst);
        },
      }),
      (error) => error.code === 'receiverAlreadyRunning',
    );
    assert.equal(liveCutoffRenames, 1);
    assert.equal(await readOutputOwner(join(outLstatCutoff, '.wf-receiver-owner')), null);
  } finally {
    await cutoffHolderRelease().catch(() => {});
  }

  let missingCutoffNow = 0;
  let missingCutoffRenames = 0;
  let missingCutoffAfterSleep = false;
  await assert.rejects(
    () => acquireOutput(outLstatCutoff, {
      platform: 'win32',
      timeoutMs: 16,
      retryDelayMs: 15,
      nowMsFn: () => missingCutoffNow,
      sleepFn: async (ms) => {
        missingCutoffNow += ms;
        missingCutoffAfterSleep = true;
      },
      lstatFn: async (target) => {
        if (missingCutoffAfterSleep) {
          missingCutoffAfterSleep = false;
          missingCutoffNow += 2; // pushes 15 -> 17 >= 16 before 2nd rename
        }
        return lstat(target);
      },
      renameFn: async (src, dst) => {
        missingCutoffRenames += 1;
        if (missingCutoffRenames === 1) throw Object.assign(new Error('missing lock eperm'), { code: 'EPERM' });
        return rename(src, dst);
      },
    }),
    { code: 'EPERM' },
  );
  assert.equal(missingCutoffRenames, 1);
  assert.deepEqual(await readdir(outLstatCutoff), []);

  // 8. Retrying unlink during release preserves a newer generation lock published in the meantime.
  const outGen = join(work, 'gen-preserve');
  await mkdir(outGen);
  let releaseUnlinkCalls = 0;
  let newGenRelease = null;
  const oldRelease = await acquireOutput(outGen, {
    platform: 'win32',
    retryDelayMs: 5,
    unlinker: async (path) => {
      releaseUnlinkCalls += 1;
      if (releaseUnlinkCalls === 1) {
        await rm(join(outGen, '.wf-receiver-owner'), { recursive: true, force: true });
        newGenRelease = await acquireOutput(outGen);
        throw Object.assign(new Error('transient busy'), { code: 'EBUSY' });
      }
      return rm(path);
    },
  });
  await oldRelease();
  assert.equal(releaseUnlinkCalls, 2);
  const surviving = await readOutputOwner(join(outGen, '.wf-receiver-owner'));
  assert.ok(surviving && surviving.pid === process.pid);
  await newGenRelease();
  assert.equal(await readOutputOwner(join(outGen, '.wf-receiver-owner')), null);
});

test('lock protocol rejects malformed/out-of-range owner filenames, cleans contender stage on abort/disconnect/SIGTERM, and confirms concurrent stop with conflict checks', async (t) => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-lock-hardening-'));
  t.after(() => rm(work, { recursive: true, force: true }));

  // 1. Malformed non-UUID marker (36 hyphens) and out-of-range 32-bit PIDs (T6) must be rejected as unknown files and preserved.
  const outMalformed = join(work, 'malformed');
  const malformedLock = join(outMalformed, '.wf-receiver-owner');
  await mkdir(malformedLock, { recursive: true });
  const bogusMarker = join(malformedLock, `99999999-${'-'.repeat(36)}`);
  await writeFile(bogusMarker, 'keep this file');
  await assert.rejects(() => readOutputOwner(malformedLock), /接收器所有权目录包含未知文件/);
  await assert.rejects(() => acquireOutput(outMalformed, { timeoutMs: 200 }), /接收器所有权目录包含未知文件/);
  assert.equal(await readFile(bogusMarker, 'utf8'), 'keep this file');

  for (const badPid of ['2147483648', '9999999999', '9007199254740993']) {
    const outHugePid = join(work, `huge-pid-${badPid}`);
    const hugeLock = join(outHugePid, '.wf-receiver-owner');
    await mkdir(hugeLock, { recursive: true });
    const badFile = join(hugeLock, `${badPid}-${randomUUID()}`);
    await writeFile(badFile, 'keep-huge-pid');
    await assert.rejects(() => readOutputOwner(hugeLock), /接收器所有权目录包含未知文件/);
    await assert.rejects(() => receiverStatus(outHugePid), /接收器所有权目录包含未知文件/);
    await assert.rejects(() => acquireOutput(outHugePid, { timeoutMs: 100 }), /接收器所有权目录包含未知文件/);
    await assert.rejects(() => stopReceiver(outHugePid, { stopGraceMs: 100 }), /接收器所有权目录包含未知文件/);
    assert.equal(await readFile(badFile, 'utf8'), 'keep-huge-pid');
  }
  await assert.rejects(
    () => readOutputOwner(malformedLock, {
      readdirFn: async () => [`${'9'.repeat(310)}-${randomUUID()}`],
    }),
    /接收器所有权目录包含未知文件/,
  );

  // 2. Contender cleanup across platforms (T2):
  //    (a) AbortSignal directly on acquireOutput (all platforms),
  //    (b) real forked daemon IPC disconnect() (all platforms),
  //    (c) real forked daemon SIGTERM with exit code 143 (POSIX only).
  const outContend = join(work, 'contend-cleanup');
  await mkdir(outContend, { recursive: true });
  const holderRelease = await acquireOutput(outContend);
  try {
    // (a) AbortSignal directly on acquireOutput
    const ac = new AbortController();
    const abortErr = Object.assign(new Error('aborted by signal'), { code: 'interrupted', exitCode: 143 });
    setTimeout(() => ac.abort(abortErr), 40);
    await assert.rejects(
      () => acquireOutput(outContend, { timeoutMs: 3000, signal: ac.signal }),
      (error) => error === abortErr,
    );
    const afterAbort = await readdir(outContend);
    assert.equal(afterAbort.some((name) => name.startsWith('.wf-receiver-start-')), false, `leaked stage after abort: ${afterAbort}`);
    assert.ok(await readOutputOwner(join(outContend, '.wf-receiver-owner')));

    // (b) Real forked daemon contender receiving IPC disconnect() (cross-platform including Windows)
    const daemonScript = fileURLToPath(new URL('../commands/lib/receiver-daemon.mjs', import.meta.url));
    const waitForStage = async () => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const names = await readdir(outContend);
        if (names.some((name) => name.startsWith('.wf-receiver-start-'))) return true;
        await delay(15);
      }
      return false;
    };

    const disconnectChild = fork(daemonScript, [outContend, '60000'], {
      detached: false,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
    });
    assert.equal(await waitForStage(), true, 'expected contender daemon to create a stage directory before disconnect');
    const disconnectExited = new Promise((resolve) => disconnectChild.once('exit', (code, signal) => resolve({ code, signal })));
    disconnectChild.disconnect();
    await disconnectExited;
    const afterDisconnect = await readdir(outContend);
    assert.equal(afterDisconnect.some((name) => name.startsWith('.wf-receiver-start-')), false, `leaked stage after disconnect: ${afterDisconnect}`);
    assert.ok(await readOutputOwner(join(outContend, '.wf-receiver-owner')));

    // (c) Real forked daemon contender receiving SIGTERM (POSIX only; Windows TerminateProcess is uncatchable)
    if (process.platform !== 'win32') {
      const sigtermChild = fork(daemonScript, [outContend, '60000'], {
        detached: false,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: [],
      });
      assert.equal(await waitForStage(), true, 'expected contender daemon to create a stage directory before SIGTERM');
      const sigtermExited = new Promise((resolve) => sigtermChild.once('exit', (code, signal) => resolve({ code, signal })));
      sigtermChild.kill('SIGTERM');
      const result = await sigtermExited;
      assert.equal(result.code, 143);
      assert.equal(result.signal, null);
      const afterSignal = await readdir(outContend);
      assert.equal(afterSignal.some((name) => name.startsWith('.wf-receiver-start-')), false, `leaked stage after SIGTERM: ${afterSignal}`);
      assert.ok(await readOutputOwner(join(outContend, '.wf-receiver-owner')));
    }
  } finally {
    await holderRelease();
  }

  // 3. Concurrent stopReceiver tolerates terminal session.json while matching owner is releasing,
  //    but rejects persistent live owner and fails fast when live owner PID differs from session.pid.
  const now = new Date();
  const makeTerminal = (outDir, pid = process.pid) => ({
    owner: 'web-feedback',
    state: 'stopped',
    reason: 'user-stop',
    sessionId: 'wf-' + randomUUID(),
    pid,
    port: 1,
    endpoint: 'http://127.0.0.1:1',
    outDir,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  });

  const outReleasing = join(work, 'stop-releasing');
  await mkdir(join(outReleasing, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outReleasing, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  await writeFile(join(outReleasing, 'session.json'), JSON.stringify(makeTerminal(outReleasing)) + '\n');
  let releaseOp = Promise.resolve();
  const releaseErrors = [];
  const releaseTimer = setTimeout(() => {
    releaseOp = rm(join(outReleasing, '.wf-receiver-owner'), { recursive: true, force: true }).catch((error) => {
      releaseErrors.push(error);
    });
  }, 60);
  t.after(async () => {
    clearTimeout(releaseTimer);
    await releaseOp;
  });
  const confirmed = await stopReceiver(outReleasing, { stopGraceMs: 1000 });
  await releaseOp;
  assert.deepEqual(releaseErrors, []);
  assert.deepEqual(confirmed, { state: 'stopped', reason: 'user-stop', batchCount: 0 });

  const outStuck = join(work, 'stop-stuck');
  await mkdir(join(outStuck, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outStuck, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  await writeFile(join(outStuck, 'session.json'), JSON.stringify(makeTerminal(outStuck)) + '\n');
  await assert.rejects(
    () => stopReceiver(outStuck, { stopGraceMs: 100 }),
    (error) => error.code === 'stopUnconfirmed' && error.exitCode === 1,
  );

  const outForeignPid = join(work, 'stop-foreign-pid');
  await mkdir(join(outForeignPid, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outForeignPid, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  await writeFile(join(outForeignPid, 'session.json'), JSON.stringify(makeTerminal(outForeignPid, process.pid + 1)) + '\n');
  const t0 = Date.now();
  await assert.rejects(
    () => stopReceiver(outForeignPid, { stopGraceMs: 2500 }),
    (error) => error.code === 'stopUnconfirmed' && error.exitCode === 1,
  );
  assert.ok(Date.now() - t0 < 500, 'mismatched live owner PID must fail fast without waiting for stopGraceMs');

  // 4. stopReceiver propagates 409 sessionConflict when session.json becomes foreign during stopped or running polling (T7).
  const outStoppedConflict = join(work, 'stop-stopped-conflict');
  await mkdir(join(outStoppedConflict, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outStoppedConflict, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  await writeFile(join(outStoppedConflict, 'session.json'), JSON.stringify(makeTerminal(outStoppedConflict)) + '\n');
  let stoppedConflictReads = 0;
  await assert.rejects(
    () => stopReceiver(outStoppedConflict, {
      stopGraceMs: 500,
      readSessionFn: async (dir) => {
        stoppedConflictReads += 1;
        if (stoppedConflictReads === 2) {
          await writeFile(join(dir, 'session.json'), JSON.stringify({ foreign: true }) + '\n');
        }
        return readSession(dir);
      },
    }),
    (error) => error.code === 'sessionConflict' && error.status === 409 && error.exitCode === 1,
  );

  const outRunningConflict = join(work, 'stop-running-conflict');
  await mkdir(outRunningConflict, { recursive: true });
  const runningSession = { ...makeTerminal(outRunningConflict), state: 'running', token: 'd'.repeat(64) };
  delete runningSession.reason;
  await writeFile(join(outRunningConflict, 'session.json'), JSON.stringify(runningSession) + '\n');
  let runningConflictReads = 0;
  await assert.rejects(
    () => stopReceiver(outRunningConflict, {
      callReceiverFn: async () => ({ status: 200, data: { ok: true, stopping: true } }),
      processExistsFn: () => true,
      readSessionFn: async (dir) => {
        runningConflictReads += 1;
        if (runningConflictReads === 2) {
          await writeFile(join(dir, 'session.json'), JSON.stringify({ foreign: true }) + '\n');
        }
        return readSession(dir);
      },
    }),
    (error) => error.code === 'sessionConflict' && error.status === 409 && error.exitCode === 1,
  );
});

test('waitForBatch delivers late final batches before stopped and clamps staleGraceMs to timeoutMs budget', async (t) => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-wait-final-budget-'));
  t.after(() => rm(work, { recursive: true, force: true }));

  // 1. Final batch committed right before shutdown must be delivered instead of returning stopped with old cursor.
  const outLate = join(work, 'late-final-batch');
  await mkdir(outLate, { recursive: true });
  const receiver = await openReceiver({ outDir: outLate, idleMs: 60_000 });
  let injected = false;
  const firstWait = await waitForBatch(outLate, {
    cursor: 'v1:',
    timeoutMs: 3000,
    receiverStatusFn: async (dir, opts) => {
      if (!injected) {
        injected = true;
        const post = await http(receiver.session, '/batches', { method: 'POST', payload: rawBatch() });
        assert.equal(post.status, 201);
        receiver.stop('user-stop');
        await receiver.closed;
      }
      return receiverStatus(dir, opts);
    },
  });
  assert.equal(firstWait.status, 'batch');
  assert.equal(firstWait.batchCount, 1);
  assert.equal(firstWait.cursor, 'v1:1');
  assert.equal(firstWait.batches.length, 1);
  assert.equal(firstWait.batches[0].batchId, 'batch-001');

  const secondWait = await waitForBatch(outLate, { cursor: firstWait.cursor, timeoutMs: 3000 });
  assert.equal(secondWait.status, 'stopped');
  assert.equal(secondWait.reason, 'user-stop');
  assert.equal(secondWait.batchCount, 1);
  assert.equal(secondWait.cursor, 'v1:1');

  // 2. timeoutMs=0 performs an immediate check without waiting staleGraceMs or picking up future batches;
  //    when grace is truncated by timeoutMs during a matching transient shutdown, returns timeout (T4).
  const outZero = join(work, 'zero-timeout');
  await mkdir(join(outZero, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outZero, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  const now = new Date();
  await writeFile(join(outZero, 'session.json'), JSON.stringify({
    owner: 'web-feedback',
    state: 'stopped',
    reason: 'user-stop',
    sessionId: 'wf-' + randomUUID(),
    pid: process.pid,
    port: 1,
    endpoint: 'http://127.0.0.1:1',
    outDir: outZero,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  }) + '\n');
  // Publish immediately after the synchronous entry snapshot, even on a stalled worker.
  await mkdir(join(outZero, 'batches'));
  const futurePath = join(outZero, 'batches', 'batch-001.json');
  let zeroReads = 0;
  const zeroWait = waitWithin(outZero, {
    cursor: 'v1:',
    timeoutMs: 0,
    receiverStatusFn: (dir, opts) => {
      zeroReads += 1;
      return receiverStatus(dir, opts);
    },
  }, 500);
  writeFileSync(futurePath, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
  const zeroRes = await zeroWait;
  assert.deepEqual(zeroRes, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
  assert.equal(zeroReads, 1, 'zero budget must not poll during stale grace');
  await rm(futurePath);

  // 3. Short timeoutMs clamps default staleGraceMs (2500ms) and returns timeout when transient shutdown is truncated by budget (T4).
  const shortDeadlines = [];
  const shortPromise = waitWithin(outZero, {
    cursor: 'v1:',
    timeoutMs: 120,
    receiverStatusFn: (dir, opts) => {
      shortDeadlines.push(opts.probeDeadlineMs);
      return receiverStatus(dir, opts);
    },
  }, 500);
  const shortEntryEnd = performance.timeOrigin + performance.now();
  const shortRes = await shortPromise;
  assert.deepEqual(shortRes, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
  assert.ok(shortDeadlines.length >= 1);
  assert.ok(
    Math.max(...shortDeadlines) <= Math.ceil(shortEntryEnd + 120),
    `default staleGraceMs must be clamped to remaining timeoutMs budget (got ${shortDeadlines.join(',')})`,
  );

  // 4. Mismatched live owner PID is NOT a transient shutdown -> fails fast with receiverStale even with short timeoutMs (T4).
  const outMismatch = join(work, 'mismatch-owner-pid');
  await mkdir(join(outMismatch, '.wf-receiver-owner'), { recursive: true });
  await writeFile(join(outMismatch, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
  await writeFile(join(outMismatch, 'session.json'), JSON.stringify({
    owner: 'web-feedback',
    state: 'stopped',
    reason: 'user-stop',
    sessionId: 'wf-' + randomUUID(),
    pid: process.pid + 1,
    port: 1,
    endpoint: 'http://127.0.0.1:1',
    outDir: outMismatch,
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 60_000).toISOString(),
  }) + '\n');
  let mismatchCalls = 0;
  await assert.rejects(
    () => waitWithin(outMismatch, {
      cursor: 'v1:',
      timeoutMs: 500,
      receiverStatusFn: (dir, opts) => {
        mismatchCalls += 1;
        assert.ok(opts.probeTimeoutMs <= 500, 'even non-transient re-reads must clamp to the remaining grace budget');
        return receiverStatus(dir, opts);
      },
    }, 300),
    (error) => error.code === 'receiverStale' && error.exitCode === 1,
  );
  assert.ok(mismatchCalls <= 2, `mismatched live owner PID must reject immediately without grace polling (got ${mismatchCalls} calls)`);
});

test('runDaemon stops receiver, scrubs session.json token, and releases owner lock when post-open startup fails (T1)', async (t) => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-daemon-startup-fail-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const out = join(work, 'batches-is-file');
  await mkdir(out, { recursive: true });
  // Regular file at <out>/batches triggers ENOTDIR in scanBatchFiles right after openReceiver succeeds.
  await writeFile(join(out, 'batches'), 'not-a-directory');

  const firstFail = await runReceiver(out, 'start', '--ttl-minutes', '0.05');
  assert.equal(firstFail.exit, 1, JSON.stringify(firstFail));
  assert.equal(firstFail.receipt.code, 'receiverStartFailed');

  // Owner lock must be released and session.json must be terminal stopped without token/launchToken.
  assert.equal(await readOutputOwner(join(out, '.wf-receiver-owner')), null);
  const rawSession = JSON.parse(await readFile(join(out, 'session.json'), 'utf8'));
  assert.equal(rawSession.state, 'stopped');
  assert.equal(Object.hasOwn(rawSession, 'token'), false);
  assert.equal(Object.hasOwn(rawSession, 'launchToken'), false);
  await waitForExit(rawSession.pid);

  // Removing the conflict file proves no orphan receiver is running and a fresh start succeeds cleanly.
  await rm(join(out, 'batches'), { force: true });
  const afterStatus = await receiverStatus(out);
  assert.equal(afterStatus.state, 'stopped');
  const started = await startReceiver(out, { idleMs: 60_000 });
  try {
    assert.ok(started.sessionId);
  } finally {
    await stopReceiver(out);
  }
});

test('acquireOutput and runDaemon abort in-flight health probes immediately and prioritize abort over receiverAlreadyRunning (T3)', async () => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-probe-abort-'));
  const out = join(work, 'stalled-owner');
  await mkdir(out, { recursive: true });
  const release = await acquireOutput(out);
  const sockets = new Set();
  let onBlackholeReq = null;
  const blackhole = createServer(() => {
    const notify = onBlackholeReq;
    onBlackholeReq = null;
    notify?.();
  });
  blackhole.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve) => blackhole.listen(0, '127.0.0.1', resolve));
  const slowSockets = new Set();
  const slowSid = 'wf-' + randomUUID();
  let onSlowReq = null;
  const slowHealthy = createServer((req, res) => {
    const notify = onSlowReq;
    onSlowReq = null;
    notify?.();
    const timer = setTimeout(() => {
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionId: slowSid }));
    }, 300);
    res.on('close', () => clearTimeout(timer));
  });
  slowHealthy.on('connection', (socket) => {
    slowSockets.add(socket);
    socket.once('close', () => slowSockets.delete(socket));
  });
  await new Promise((resolve) => slowHealthy.listen(0, '127.0.0.1', resolve));
  try {
    const now = new Date();
    const writeSessionFor = async (port, sessionId) => {
      await writeFile(join(out, 'session.json'), JSON.stringify({
        owner: 'web-feedback',
        state: 'running',
        sessionId,
        pid: process.pid,
        port,
        endpoint: `http://127.0.0.1:${port}`,
        outDir: out,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60_000).toISOString(),
        token: 'a'.repeat(64),
      }) + '\n');
    };

    // 1. acquireOutput aborts immediately during stalled 600ms probe (all platforms).
    await writeSessionFor(blackhole.address().port, 'wf-' + randomUUID());
    const ac1 = new AbortController();
    const abortErr1 = Object.assign(new Error('interrupted during stalled probe'), { code: 'interrupted', exitCode: 143 });
    const req1Arrived = waitWithTimeout(new Promise((resolve) => { onBlackholeReq = resolve; }), 3000, 'blackhole req 1');
    const acq1P = acquireOutput(out, { timeoutMs: 1000, signal: ac1.signal });
    await req1Arrived;
    const t1 = Date.now();
    ac1.abort(abortErr1);
    await assert.rejects(() => acq1P, (error) => error === abortErr1);
    assert.ok(Date.now() - t1 < 250, 'abort during stalled probe must not wait for 600ms HTTP timeout');
    assert.equal((await readdir(out)).some((n) => n.startsWith('.wf-receiver-start-')), false);

    // 2. acquireOutput aborts during slow-200 /health probe and prioritizes abort over receiverAlreadyRunning (all platforms).
    await writeSessionFor(slowHealthy.address().port, slowSid);
    const ac2 = new AbortController();
    const abortErr2 = Object.assign(new Error('interrupted during slow healthy probe'), { code: 'interrupted', exitCode: 143 });
    const req2Arrived = waitWithTimeout(new Promise((resolve) => { onSlowReq = resolve; }), 3000, 'slowHealthy req 2');
    const acq2P = acquireOutput(out, { timeoutMs: 1000, signal: ac2.signal });
    await req2Arrived;
    const t2 = Date.now();
    ac2.abort(abortErr2);
    await assert.rejects(() => acq2P, (error) => error === abortErr2);
    assert.ok(Date.now() - t2 < 200, 'abort during slow 200 probe must destroy request immediately');
    assert.equal((await readdir(out)).some((n) => n.startsWith('.wf-receiver-start-')), false);

    // 3. Forked runDaemon contender receiving IPC disconnect() during stalled probe exits promptly and cleans stage (all platforms).
    const daemonScript = fileURLToPath(new URL('../commands/lib/receiver-daemon.mjs', import.meta.url));
    await writeSessionFor(blackhole.address().port, 'wf-' + randomUUID());
    const req3Arrived = waitWithTimeout(new Promise((resolve) => { onBlackholeReq = resolve; }), 3000, 'blackhole req 3');
    const discChild = fork(daemonScript, [out, '60000'], {
      detached: false,
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      execArgv: [],
    });
    const discExitP = new Promise((resolve) => discChild.once('exit', (code, signal) => resolve({ code, signal })));
    await req3Arrived;
    const discAt = Date.now();
    discChild.disconnect();
    await discExitP;
    assert.ok(Date.now() - discAt < 250, 'daemon disconnect during stalled probe must not block for 600ms');
    assert.equal((await readdir(out)).some((n) => n.startsWith('.wf-receiver-start-')), false);

    // 4. Forked runDaemon contender receiving SIGTERM during slow 200 /health exits 143 with interrupted (POSIX).
    if (process.platform !== 'win32') {
      await writeSessionFor(slowHealthy.address().port, slowSid);
      const req4Arrived = waitWithTimeout(new Promise((resolve) => { onSlowReq = resolve; }), 3000, 'slowHealthy req 4');
      const sigChild = fork(daemonScript, [out, '60000'], {
        detached: false,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        execArgv: [],
      });
      const msgs = [];
      sigChild.on('message', (m) => msgs.push(m));
      const sigExitP = new Promise((resolve) => sigChild.once('exit', (code, signal) => resolve({ code, signal })));
      await req4Arrived;
      const sigAt = Date.now();
      sigChild.kill('SIGTERM');
      const sigExit = await sigExitP;
      assert.ok(Date.now() - sigAt < 200, 'SIGTERM during slow 200 probe must abort immediately');
      assert.equal(sigExit.code, 143);
      assert.equal(sigExit.signal, null);
      assert.equal(msgs[0]?.code, 'interrupted');
      assert.equal((await readdir(out)).some((n) => n.startsWith('.wf-receiver-start-')), false);
    }
  } finally {
    for (const s of sockets) s.destroy();
    for (const s of slowSockets) s.destroy();
    blackhole.close();
    slowHealthy.close();
    await release();
    await rm(work, { recursive: true, force: true });
  }
});

test('waitForBatch enforces waitDeadline across probe and deadlineTimer, prevents future batch leaks, and handles graceful stop at timeout (T4)', async () => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-wait-budget-t4-'));
  try {
    // 1. deadlineTimer deducts first inspect(true) duration so total wait never doubles timeoutMs or consumes future batches.
    const outDrift = join(work, 'drift');
    await mkdir(outDrift, { recursive: true });
    const driftReceiver = await openReceiver({ outDir: outDrift, idleMs: 60_000 });
    let driftLateWrite = Promise.resolve();
    const driftLateTimer = setTimeout(() => {
      driftLateWrite = mkdir(join(outDrift, 'batches'), { recursive: true }).then(() =>
        writeFile(join(outDrift, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] })));
    }, 460);
    try {
      // Spend part of the budget before arming the timer. If initialization
      // already exhausted it, the final (unsignalled) probe must run immediately.
      const driftStart = performance.now();
      const driftRes = await waitWithin(outDrift, {
        cursor: 'v1:',
        timeoutMs: 360,
        scanBatchFilesFn: async (dir) => {
          const files = await scanBatchFiles(dir);
          const remaining = 150 - (performance.now() - driftStart);
          if (remaining > 0) await delay(remaining);
          return files;
        },
        receiverStatusFn: async (dir, opts) => {
          if (opts.signal) await delay(160, undefined, { signal: opts.signal });
          return receiverStatus(dir, opts);
        },
      }, 450);
      assert.deepEqual(driftRes, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
    } finally {
      clearTimeout(driftLateTimer);
      await driftLateWrite;
      driftReceiver.stop();
      await driftReceiver.closed;
    }

    // 2. timeoutMs > 0 clamps probe timeout to remaining budget and never rescans future batches on stale timeout.
    const outClamp = join(work, 'probe-clamp');
    await mkdir(outClamp, { recursive: true });
    const clampSockets = new Set();
    const stalledServer = createServer(() => {});
    stalledServer.on('connection', (s) => { clampSockets.add(s); s.once('close', () => clampSockets.delete(s)); });
    await new Promise((resolve) => stalledServer.listen(0, '127.0.0.1', resolve));
    let clampLateWrite = Promise.resolve();
    let clampLateTimer;
    let zeroLateWrite = Promise.resolve();
    let zeroLateTimer;
    try {
      const now = new Date();
      await writeFile(join(outClamp, 'session.json'), JSON.stringify({
        owner: 'web-feedback',
        state: 'running',
        sessionId: 'wf-' + randomUUID(),
        pid: process.pid,
        port: stalledServer.address().port,
        endpoint: `http://127.0.0.1:${stalledServer.address().port}`,
        outDir: outClamp,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60_000).toISOString(),
        token: 'e'.repeat(64),
      }) + '\n');
      clampLateTimer = setTimeout(() => {
        clampLateWrite = mkdir(join(outClamp, 'batches'), { recursive: true }).then(() =>
          writeFile(join(outClamp, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] })));
      }, 220);
      const clampProbeTimeouts = [];
      const clampRes = await waitWithin(outClamp, {
        cursor: 'v1:',
        timeoutMs: 120,
        receiverStatusFn: (dir, opts) => {
          clampProbeTimeouts.push(opts.probeTimeoutMs);
          return receiverStatus(dir, opts);
        },
      }, 450);
      assert.deepEqual(clampRes, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
      assert.ok(clampProbeTimeouts.length >= 1);
      assert.ok(Math.max(...clampProbeTimeouts) <= 120, `expected probeTimeoutMs <= 120, got ${clampProbeTimeouts.join(',')}`);
      clearTimeout(clampLateTimer);

      // 3. timeoutMs=0 does not consume a future batch written while /health probe times out on a live receiver.
      const outZeroFuture = join(work, 'zero-future-batch');
      await mkdir(outZeroFuture, { recursive: true });
      await writeFile(join(outZeroFuture, 'session.json'), JSON.stringify({
        owner: 'web-feedback',
        state: 'running',
        sessionId: 'wf-' + randomUUID(),
        pid: process.pid,
        port: stalledServer.address().port,
        endpoint: `http://127.0.0.1:${stalledServer.address().port}`,
        outDir: outZeroFuture,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60_000).toISOString(),
        token: 'f'.repeat(64),
      }) + '\n');
      zeroLateTimer = setTimeout(() => {
        zeroLateWrite = mkdir(join(outZeroFuture, 'batches'), { recursive: true }).then(() =>
          writeFile(join(outZeroFuture, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] })));
      }, 150);
      const zeroFutureRes = await waitForBatch(outZeroFuture, { cursor: 'v1:', timeoutMs: 0 });
      assert.deepEqual(zeroFutureRes, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
    } finally {
      clearTimeout(clampLateTimer);
      clearTimeout(zeroLateTimer);
      await clampLateWrite;
      await zeroLateWrite;
      for (const s of clampSockets) s.destroy();
      stalledServer.close();
    }

    // 4. End-to-end: normal graceful stop overlapping waitForBatch timeoutMs returns timeout (not receiverStale),
    //    in-flight POST /batches still commits 201, and follow-up waitForBatch delivers batch-001 then stopped.
    const outE2e = join(work, 'graceful-stop-overlap');
    await mkdir(outE2e, { recursive: true });
    const started = await startReceiver(outE2e, { idleMs: 60_000 });
    const token = started.pairCode.split('#')[1];
    const bodyStr = JSON.stringify(rawBatch());
    const half = Math.floor(bodyStr.length / 2);
    const req = request(started.endpoint + '/batches', {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + token,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(bodyStr),
      },
      agent: false,
    });
    const postPromise = new Promise((resolve, reject) => {
      req.on('response', (res) => {
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, data: JSON.parse(text) }));
      });
      req.on('error', reject);
    });
    req.write(bodyStr.slice(0, half));

    const waitP = waitForBatch(outE2e, { cursor: 'v1:', timeoutMs: 120 });
    let stopP;
    const stopTimer = setTimeout(() => { stopP = stopReceiver(outE2e); }, 70);
    const endReqTimer = setTimeout(() => { req.end(bodyStr.slice(half)); }, 170);
    try {
      const firstOutcome = await waitP;
      assert.deepEqual(firstOutcome, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
      const postRes = await postPromise;
      assert.equal(postRes.status, 201);
      assert.equal(postRes.data.batchId, 'batch-001');
      const stopRes = await stopP;
      assert.deepEqual(stopRes, { state: 'stopped', reason: 'user-stop', batchCount: 1 });

      const delivered = await waitForBatch(outE2e, { cursor: 'v1:', timeoutMs: 2000 });
      assert.equal(delivered.status, 'batch');
      assert.equal(delivered.batches[0].batchId, 'batch-001');
      const finalStop = await waitForBatch(outE2e, { cursor: delivered.cursor, timeoutMs: 2000 });
      assert.equal(finalStop.status, 'stopped');
      assert.equal(finalStop.reason, 'user-stop');
    } finally {
      clearTimeout(stopTimer);
      clearTimeout(endReqTimer);
      req.destroy();
      await postPromise.catch(() => {});
      await stopP?.catch(() => {});
      await stopReceiver(outE2e).catch(() => {});
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('readSession rejects out-of-range PID (B1), identity mismatch fails fast as receiverStale (A3), and waitForBatch observes in-budget batches during stalled probe without leaking post-deadline batches (A1/A2)', async () => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-r2-t4-fixes-'));
  try {
    // B1: session.json with PID > 0x7fffffff must be treated as damaged/stale (never throwing ERR_INVALID_ARG_TYPE).
    const outB1 = join(work, 'b1-pid-range');
    await mkdir(outB1, { recursive: true });
    const relB1 = await acquireOutput(outB1);
    const recB1 = await openReceiver({ outDir: outB1, idleMs: 60_000 });
    try {
      const s1 = JSON.parse(await readFile(join(outB1, 'session.json'), 'utf8'));
      s1.pid = 2147483648;
      await writeFile(join(outB1, 'session.json'), JSON.stringify(s1) + '\n');
      const parsed = await readSession(outB1);
      assert.equal(parsed.state, 'stale');
      await assert.rejects(
        () => waitForBatch(outB1, { cursor: 'v1:', timeoutMs: 1000 }),
        (error) => error.code === 'receiverStale' && error.exitCode === 1,
      );
    } finally {
      recB1.stop();
      await recB1.closed;
      await relB1();
    }

    // A3: live receiver returning a different sessionId (or 401 unauthorized) on /health must fail immediately as receiverStale (not timeout),
    // and receiverStatus must keep its exact public JSON contract shape.
    const outA3 = join(work, 'a3-session-mismatch');
    await mkdir(outA3, { recursive: true });
    const relA3 = await acquireOutput(outA3);
    const recA3 = await openReceiver({ outDir: outA3, idleMs: 60_000 });
    try {
      const origA3 = JSON.parse(await readFile(join(outA3, 'session.json'), 'utf8'));
      const s3 = { ...origA3, sessionId: 'wf-' + randomUUID() };
      await writeFile(join(outA3, 'session.json'), JSON.stringify(s3) + '\n');
      const stA3 = await receiverStatus(outA3);
      assert.deepEqual(Object.keys(stA3).sort(), ['batchCount', 'cursor', 'detail', 'state']);
      assert.equal(stA3.state, 'stale');
      await assert.rejects(
        () => waitForBatch(outA3, { cursor: 'v1:', timeoutMs: 0 }),
        (error) => error.code === 'receiverStale' && error.exitCode === 1,
      );
      await assert.rejects(
        () => waitForBatch(outA3, { cursor: 'v1:', timeoutMs: 1000 }),
        (error) => error.code === 'receiverStale' && error.exitCode === 1,
      );
      // Also verify live 401 unauthorized (wrong token on live receiver) fails fast as receiverStale.
      const s3WrongToken = { ...origA3, token: (origA3.token[0] === '0' ? '1' : '0') + origA3.token.slice(1) };
      await writeFile(join(outA3, 'session.json'), JSON.stringify(s3WrongToken) + '\n');
      await assert.rejects(
        () => waitForBatch(outA3, { cursor: 'v1:', timeoutMs: 1000 }),
        (error) => error.code === 'receiverStale' && error.exitCode === 1,
      );
    } finally {
      recA3.stop();
      await recA3.closed;
      await relA3();
    }

    // A1: batch committed inside waitDeadline while first /health probe is stalled must still wake waitForBatch.
    const outA1 = join(work, 'a1-stalled-probe-batch');
    await mkdir(outA1, { recursive: true });
    const stalledSockets = new Set();
    let onProbeArrived = null;
    const stalledServer = createServer(() => { onProbeArrived?.(); });
    stalledServer.on('connection', (s) => { stalledSockets.add(s); s.once('close', () => stalledSockets.delete(s)); });
    await new Promise((resolve) => stalledServer.listen(0, '127.0.0.1', resolve));
    try {
      const now = new Date();
      await writeFile(join(outA1, 'session.json'), JSON.stringify({
        owner: 'web-feedback',
        state: 'running',
        sessionId: 'wf-' + randomUUID(),
        pid: process.pid,
        port: stalledServer.address().port,
        endpoint: `http://127.0.0.1:${stalledServer.address().port}`,
        outDir: outA1,
        createdAt: now.toISOString(),
        expiresAt: new Date(now.getTime() + 60_000).toISOString(),
        token: 'd'.repeat(64),
      }) + '\n');
      const probeArrived = waitWithTimeout(new Promise((resolve) => { onProbeArrived = resolve; }), 3000, 'A1 stalled probe');
      const waitA1 = waitWithin(outA1, { cursor: 'v1:', timeoutMs: 1000 }, 450);
      await probeArrived;
      const committed = await mkdir(join(outA1, 'batches'), { recursive: true }).then(() =>
        writeFile(join(outA1, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] })));
      void committed;
      const resA1 = await waitA1;
      assert.equal(resA1.status, 'batch');
      assert.equal(resA1.cursor, 'v1:1');
      assert.equal(resA1.batches[0].batchId, 'batch-001');
    } finally {
      for (const s of stalledSockets) s.destroy();
      stalledServer.close();
    }

    // A2: delayed grace-loop wakeup past waitDeadline must NOT consume a post-deadline batch.
    const outA2 = join(work, 'a2-post-deadline-grace');
    await mkdir(join(outA2, '.wf-receiver-owner'), { recursive: true });
    await writeFile(join(outA2, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
    const now2 = new Date();
    await writeFile(join(outA2, 'session.json'), JSON.stringify({
      owner: 'web-feedback',
      state: 'stopped',
      reason: 'user-stop',
      sessionId: 'wf-' + randomUUID(),
      pid: process.pid,
      port: 1,
      endpoint: 'http://127.0.0.1:1',
      outDir: outA2,
      createdAt: now2.toISOString(),
      expiresAt: new Date(now2.getTime() + 60_000).toISOString(),
    }) + '\n');
    let a2Calls = 0;
    let a2SpinTimer;
    try {
      const resA2 = await waitForBatch(outA2, {
        cursor: 'v1:',
        timeoutMs: 80,
        receiverStatusFn: async (dir, opts) => {
          a2Calls += 1;
          if (a2Calls === 1) {
            // Simulate scheduler pause pushing past the 80ms budget, then commit a strictly post-deadline batch
            // right before delay(25) wakes up inside the stale grace loop.
            a2SpinTimer = setTimeout(() => {
              const deadlineEnd = Date.now() + 120;
              while (Date.now() < deadlineEnd) { /* busy spin past waitDeadline */ }
              mkdirSync(join(outA2, 'batches'), { recursive: true });
              writeFileSync(join(outA2, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
            }, 10);
          }
          return receiverStatus(dir, opts);
        },
      });
      assert.deepEqual(resA2, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
    } finally {
      clearTimeout(a2SpinTimer);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('waitForBatch closes T4 deadline edges (last-window commit, init pause, oversized/header-only 401, HTTP 409 conflict, full grace exhaustion)', async () => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-r2-t4-edges-'));
  const makeSession = (outDir, port) => {
    const now = new Date();
    return JSON.stringify({
      owner: 'web-feedback',
      state: 'running',
      sessionId: 'wf-' + randomUUID(),
      pid: process.pid,
      port,
      endpoint: `http://127.0.0.1:${port}`,
      outDir,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      token: 'd'.repeat(64),
    }) + '\n';
  };
  try {
    // 1 (A1 last-window / deadlineTimer catch-up): batch committed strictly inside waitDeadline after checkBatches's scan
    // returns empty must still be delivered by deadlineTimer's cutoff catch-up scan (zero flake, kills remove-catchup mutant).
    const outWin = join(work, 'a1-last-window');
    await mkdir(join(outWin, 'batches'), { recursive: true });
    const relWin = await acquireOutput(outWin);
    const recWin = await openReceiver({ outDir: outWin, idleMs: 60_000 });
    const winTmp = join(outWin, 'batches', '.prestage-win.tmp');
    await writeFile(winTmp, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
    try {
      const baseWin = Date.now();
      let epochWin = baseWin;
      let winScansSeen = 0;
      let winPublished = false;
      let winFinalLstat = false;
      const resWin = await waitWithVirtualClock(outWin, {
        cursor: 'v1:',
        timeoutMs: 60,
        nowEpochMsFn: () => epochWin,
        scanBatchFilesFn: async (dir) => {
          winScansSeen += 1;
          const entries = await scanBatchFiles(dir);
          // Scan #1 is initial readUnseenBatches; Scan #2 is checkBatches() inside the wait Promise.
          // Return both empty, publish strictly inside budget, and advance virtual clock past waitDeadline so only deadlineTimer catch-up can deliver it.
          if (winScansSeen === 2 && !winPublished) {
            winPublished = true;
            renameSync(winTmp, join(outWin, 'batches', 'batch-001.json'));
            epochWin = baseWin + 100;
          }
          return entries;
        },
        lstatFn: async (targetPath) => {
          winFinalLstat = true;
          await lstat(targetPath);
          return { mtimeMs: baseWin - 10, ctimeMs: baseWin + 20 };
        },
      });
      assert.equal(winPublished, true, 'expected scanBatchFilesFn to intercept checkBatches scan');
      assert.equal(winFinalLstat, true, 'expected deadlineTimer forceCutoff scan to verify batch timestamp');
      assert.equal(resWin.status, 'batch');
      assert.equal(resWin.cursor, 'v1:1');
      assert.equal(resWin.batches[0].batchId, 'batch-001');
    } finally {
      recWin.stop();
      await recWin.closed;
      await relWin();
    }

    // 1b (A1 large in-flight read): large valid batch (~12 MiB) discovered before waitDeadline must not be discarded
    // when readBatchEntries finishes strictly after deadlineTimer fires.
    const outLarge = join(work, 'a1-large-inflight');
    await mkdir(join(outLarge, 'batches'), { recursive: true });
    const relLarge = await acquireOutput(outLarge);
    const recLarge = await openReceiver({ outDir: outLarge, idleMs: 60_000 });
    const largePayload = JSON.stringify({
      batchId: 'batch-001',
      summaryNote: 'x'.repeat(12 * 1024 * 1024),
      annotations: [],
    });
    const largeTmp = join(outLarge, 'batches', '.prestage-large.tmp');
    await writeFile(largeTmp, largePayload);
    const largeReadIds = new Set();
    let largeReadOpens = 0;
    let largeCrossedDeadline = false;
    let largeScans = 0;
    const baseLarge = Date.now();
    let epochLarge = baseLarge;
    const largeHook = createHook({
      init(asyncId, type) {
        if (type !== 'FSREQPROMISE') return;
        const stack = new Error().stack ?? '';
        if (!stack.includes('readBatchEntries')) return;
        if (stack.includes('at open (')) largeReadOpens += 1;
        if (!largeCrossedDeadline) largeReadIds.add(asyncId);
      },
      before(asyncId) {
        if (!largeReadIds.has(asyncId) || largeCrossedDeadline) return;
        largeCrossedDeadline = true;
        // Advance virtual clock strictly past waitDeadline (60ms) and let deadlineTimer become due while activeBatchPromise is in flight.
        epochLarge = baseLarge + 100;
        const target = Date.now() + 80;
        while (Date.now() < target) { /* ensure deadlineTimer fires during activeBatchPromise */ }
      },
      destroy(asyncId) {
        largeReadIds.delete(asyncId);
      },
    });
    try {
      largeHook.enable();
      const resLarge = await waitWithVirtualClock(outLarge, {
        cursor: 'v1:',
        timeoutMs: 60,
        nowEpochMsFn: () => epochLarge,
        scanBatchFilesFn: async (dir) => {
          largeScans += 1;
          // Scan #1 is initial readUnseenBatches (empty); Scan #2 is checkBatches() inside the wait Promise,
          // which publishes the 12 MiB file synchronously so readBatchEntries starts deterministically under activeBatchPromise.
          if (largeScans === 2) {
            renameSync(largeTmp, join(outLarge, 'batches', 'batch-001.json'));
          }
          return scanBatchFiles(dir);
        },
      });
      largeHook.disable();
      assert.equal(largeCrossedDeadline, true, 'expected readBatchEntries to cross waitDeadline while in flight');
      assert.equal(largeReadOpens, 1, 'in-flight 12 MiB read must settle via activeBatchPromise without redundant re-read');
      assert.equal(resLarge.status, 'batch');
      assert.equal(resLarge.cursor, 'v1:1');
      assert.equal(resLarge.batches[0].batchId, 'batch-001');
    } finally {
      largeHook.disable();
      recLarge.stop();
      await recLarge.closed;
      await relLarge();
    }

    // 2 (A2 init-pause): scheduler pause exhausting waitDeadline during initial read must NOT consume a post-deadline batch.
    const outInit = join(work, 'a2-init-pause');
    await mkdir(outInit, { recursive: true });
    const relInit = await acquireOutput(outInit);
    const recInit = await openReceiver({ outDir: outInit, idleMs: 60_000 });
    let initSpinTimer;
    try {
      initSpinTimer = setImmediate(() => {
        const end = Date.now() + 100;
        while (Date.now() < end) { /* simulate scheduler pause during initial readSession/scanBatchFiles */ }
        mkdirSync(join(outInit, 'batches'), { recursive: true });
        writeFileSync(join(outInit, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      });
      const resInit = await waitForBatch(outInit, { cursor: 'v1:', timeoutMs: 55 });
      assert.deepEqual(resInit, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
      const followUp = await waitForBatch(outInit, { cursor: 'v1:', timeoutMs: 0 });
      assert.equal(followUp.status, 'batch');
      assert.equal(followUp.cursor, 'v1:1');
    } finally {
      clearImmediate(initSpinTimer);
      recInit.stop();
      await recInit.closed;
      await relInit();
    }

    // 3 (A3 oversized & header-only 401): oversized 401/200/404 and header-only hanging 401 must fail fast as receiverStale.
    const outA3 = join(work, 'a3-http-edges');
    await mkdir(outA3, { recursive: true });
    let mode = 'oversized-401';
    const a3Sockets = new Set();
    const a3Server = createServer((req, res) => {
      if (mode === 'oversized-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.write('{"ok":false,"code":"unauthorized","pad":"' + 'x'.repeat(6000));
        res.end('y'.repeat(6000) + '"}');
      } else if (mode === 'oversized-200-html') {
        res.writeHead(200, { 'Content-Type': 'text/html' });
        res.end('<html>' + 'a'.repeat(30_000) + '</html>');
      } else if (mode === 'oversized-404-html') {
        res.writeHead(404, { 'Content-Type': 'text/html' });
        res.end('<html>' + 'b'.repeat(30_000) + '</html>');
      } else if (mode === 'header-only-401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.flushHeaders();
        // Intentionally hang body to verify header-only 401 fails fast before deadlineTimer.
      }
    });
    a3Server.on('connection', (s) => { a3Sockets.add(s); s.once('close', () => a3Sockets.delete(s)); });
    await new Promise((resolve) => a3Server.listen(0, '127.0.0.1', resolve));
    const relA3 = await acquireOutput(outA3);
    try {
      await writeFile(join(outA3, 'session.json'), makeSession(outA3, a3Server.address().port));
      for (const nextMode of ['oversized-401', 'oversized-200-html', 'oversized-404-html']) {
        mode = nextMode;
        await assert.rejects(
          () => waitForBatch(outA3, { cursor: 'v1:', timeoutMs: 0 }),
          (error) => error.code === 'receiverStale' && error.exitCode === 1,
          `${nextMode} timeoutMs=0 must fail as receiverStale`,
        );
        await assert.rejects(
          () => waitForBatch(outA3, { cursor: 'v1:', timeoutMs: 1000 }),
          (error) => error.code === 'receiverStale' && error.exitCode === 1,
          `${nextMode} positive timeout must fail as receiverStale`,
        );
      }
      mode = 'header-only-401';
      await assert.rejects(
        () => waitWithin(outA3, { cursor: 'v1:', timeoutMs: 1000 }, 450),
        (error) => error.code === 'receiverStale' && error.exitCode === 1,
        'header-only 401 must fail before the 600ms probe timeout',
      );
    } finally {
      for (const s of a3Sockets) s.destroy();
      a3Server.close();
      await relA3();
    }

    // 4 (A4 HTTP 409 sessionConflict): /health returning 409 sessionConflict preserves conflict code in receiverStatus & waitForBatch.
    const outA4 = join(work, 'a4-http-409');
    await mkdir(outA4, { recursive: true });
    let a4Mode = 'always-409';
    let a4Seq = 0;
    const a4Sockets = new Set();
    const a4Server = createServer((req, res) => {
      a4Seq += 1;
      if (a4Mode === '410-then-409' && a4Seq === 1) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'expired', message: 'stopping' }));
        return;
      }
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, code: 'sessionConflict', message: 'session.json 归属冲突（来自 /health）。' }));
    });
    a4Server.on('connection', (s) => { a4Sockets.add(s); s.once('close', () => a4Sockets.delete(s)); });
    await new Promise((resolve) => a4Server.listen(0, '127.0.0.1', resolve));
    const relA4 = await acquireOutput(outA4);
    try {
      await writeFile(join(outA4, 'session.json'), makeSession(outA4, a4Server.address().port));
      const st409 = await receiverStatus(outA4);
      assert.equal(st409.state, 'stale');
      assert.equal(st409.code, 'sessionConflict');
      await assert.rejects(
        () => waitForBatch(outA4, { cursor: 'v1:', timeoutMs: 0 }),
        (error) => error.code === 'sessionConflict' && error.status === 409 && error.exitCode === 1,
      );
      await assert.rejects(
        () => waitForBatch(outA4, { cursor: 'v1:', timeoutMs: 1000 }),
        (error) => error.code === 'sessionConflict' && error.status === 409 && error.exitCode === 1,
      );
      // Also verify 409 encountered on a follow-up probe inside the grace loop breaks out immediately as 409.
      a4Mode = '410-then-409';
      a4Seq = 0;
      await assert.rejects(
        () => waitForBatch(outA4, { cursor: 'v1:', timeoutMs: 1200, staleGraceMs: 500 }),
        (error) => error.code === 'sessionConflict' && error.status === 409 && error.exitCode === 1,
      );
    } finally {
      for (const s of a4Sockets) s.destroy();
      a4Server.close();
      await relA4();
    }

    // 5 (B2 full staleGraceMs exhaustion): full stale grace must reject as receiverStale (never downgrade to timeout).
    const outB2a = join(work, 'b2-grace-probe-hang');
    await mkdir(outB2a, { recursive: true });
    let b2Reqs = 0;
    const b2Sockets = new Set();
    const b2Server = createServer((req, res) => {
      b2Reqs += 1;
      if (b2Reqs === 1) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'expired' }));
      } else if (b2Reqs === 2) {
        const t = setTimeout(() => {
          if (res.destroyed) return;
          res.writeHead(410, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'expired' }));
        }, 80);
        res.on('close', () => clearTimeout(t));
      }
      // Subsequent probes hang so probe timeout must be clamped to graceDeadline (< waitDeadline).
    });
    b2Server.on('connection', (s) => { b2Sockets.add(s); s.once('close', () => b2Sockets.delete(s)); });
    await new Promise((resolve) => b2Server.listen(0, '127.0.0.1', resolve));
    const relB2a = await acquireOutput(outB2a);
    try {
      await writeFile(join(outB2a, 'session.json'), makeSession(outB2a, b2Server.address().port));
      // A scheduler pause can consume the entire grace window. Check the
      // budget of every actual retry in both rounds, including the hanging one.
      for (const timeoutMs of [700, 1200]) {
        b2Reqs = 0;
        let firstProbe = true;
        let graceDeadline;
        const graceMs = 180;
        await assert.rejects(
          () => waitWithin(outB2a, {
            cursor: 'v1:',
            timeoutMs,
            staleGraceMs: graceMs,
            receiverStatusFn: (dir, opts) => {
              if (!firstProbe && opts.signal) {
                graceDeadline ??= opts.probeDeadlineMs;
                assert.ok(opts.probeTimeoutMs <= graceMs, `grace probe received ${opts.probeTimeoutMs}ms`);
                assert.ok(opts.probeDeadlineMs <= Date.now() + graceMs, 'retry must honor staleGraceMs');
                assert.equal(opts.probeDeadlineMs, graceDeadline, 'retry must not restart the grace window');
              }
              firstProbe = false;
              return receiverStatus(dir, opts);
            },
          }, 550),
          (error) => error.code === 'receiverStale' && error.exitCode === 1,
          'full stale grace must reject without waiting for a 600ms probe',
        );
      }
    } finally {
      for (const s of b2Sockets) s.destroy();
      b2Server.close();
      await relB2a();
    }

    // 5b (B2 scheduler pause): pause pushing past both graceDeadline and waitDeadline still rejects receiverStale.
    const outB2b = join(work, 'b2-grace-pause');
    await mkdir(join(outB2b, '.wf-receiver-owner'), { recursive: true });
    await writeFile(join(outB2b, '.wf-receiver-owner', `${process.pid}-${randomUUID()}`), '');
    const nowB2 = new Date();
    await writeFile(join(outB2b, 'session.json'), JSON.stringify({
      owner: 'web-feedback',
      state: 'stopped',
      reason: 'user-stop',
      sessionId: 'wf-' + randomUUID(),
      pid: process.pid,
      port: 1,
      endpoint: 'http://127.0.0.1:1',
      outDir: outB2b,
      createdAt: nowB2.toISOString(),
      expiresAt: new Date(nowB2.getTime() + 60_000).toISOString(),
    }) + '\n');
    let b2SpinTimer;
    try {
      await assert.rejects(
        () => waitForBatch(outB2b, {
          cursor: 'v1:',
          timeoutMs: 550,
          staleGraceMs: 100,
          receiverStatusFn: async (dir, opts) => {
            const status = await receiverStatus(dir, opts);
            if (!b2SpinTimer) {
              b2SpinTimer = setTimeout(() => {
                while (Date.now() < opts.probeDeadlineMs + 30) { /* cross both deadlines */ }
              }, 15);
            }
            return status;
          },
        }),
        (error) => error.code === 'receiverStale' && error.exitCode === 1,
        'full staleGraceMs (< timeoutMs) exhausted during scheduler pause must reject as receiverStale',
      );
    } finally {
      clearTimeout(b2SpinTimer);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('r3 closing edges: frozen abort reason after headers (B3), init-to-expired catch-up (A1), omitted-cursor baseline & zero-budget cutoff (A2), and post-fs-read grace deadline clamping (B2)', async () => {
  const work = await mkdtemp(join(await realpath(tmpdir()), 'wf-r3-edges-'));
  const makeSession = (outDir, port, sessionId = 'wf-' + randomUUID()) => {
    const now = new Date();
    return JSON.stringify({
      owner: 'web-feedback',
      state: 'running',
      sessionId,
      pid: process.pid,
      port,
      endpoint: `http://127.0.0.1:${port}`,
      outDir,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
      token: 'd'.repeat(64),
    }) + '\n';
  };
  try {
    // 1 (B3): frozen/writable AbortSignal.reason after HTTP 200 headers arrive must never throw TypeError, mutate reason, or leak stage dirs.
    const outB3 = join(work, 'b3-frozen-abort');
    await mkdir(outB3, { recursive: true });
    const relB3 = await acquireOutput(outB3);
    const b3Sockets = new Set();
    let onPartialSent = null;
    const b3Server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"ok":true', () => {
        const notify = onPartialSent;
        onPartialSent = null;
        notify?.();
      });
    });
    b3Server.on('connection', (s) => { b3Sockets.add(s); s.once('close', () => b3Sockets.delete(s)); });
    await new Promise((resolve) => b3Server.listen(0, '127.0.0.1', resolve));
    try {
      await writeFile(join(outB3, 'session.json'), makeSession(outB3, b3Server.address().port));
      // 1a: acquireOutput with frozen abort error
      const ac1 = new AbortController();
      const frozenErr1 = Object.freeze(new Error('frozen acquireOutput abort'));
      const sent1 = waitWithTimeout(new Promise((resolve) => { onPartialSent = resolve; }), 3000, 'B3 partial 1');
      const acqP = acquireOutput(outB3, { timeoutMs: 1000, signal: ac1.signal });
      await sent1;
      await delay(15);
      ac1.abort(frozenErr1);
      await assert.rejects(() => acqP, (error) => error === frozenErr1);
      assert.equal(Object.hasOwn(frozenErr1, 'httpStatus'), false);
      assert.equal((await readdir(outB3)).some((n) => n.startsWith('.wf-receiver-start-')), false);

      // 1b: receiverStatus with frozen abort error
      const ac2 = new AbortController();
      const frozenErr2 = Object.freeze(new Error('frozen receiverStatus abort'));
      const sent2 = waitWithTimeout(new Promise((resolve) => { onPartialSent = resolve; }), 3000, 'B3 partial 2');
      const statusP = receiverStatus(outB3, { probeTimeoutMs: 1000, signal: ac2.signal });
      await sent2;
      await delay(15);
      ac2.abort(frozenErr2);
      await assert.rejects(() => statusP, (error) => error === frozenErr2);
      assert.equal(Object.hasOwn(frozenErr2, 'httpStatus'), false);

      // 1c: writable abort error must not be mutated with httpStatus
      const ac3 = new AbortController();
      const writableErr = new Error('writable abort');
      const sent3 = waitWithTimeout(new Promise((resolve) => { onPartialSent = resolve; }), 3000, 'B3 partial 3');
      const statusP3 = receiverStatus(outB3, { probeTimeoutMs: 1000, signal: ac3.signal });
      await sent3;
      await delay(15);
      ac3.abort(writableErr);
      await assert.rejects(() => statusP3, (error) => error === writableErr);
      assert.equal(Object.hasOwn(writableErr, 'httpStatus'), false);
    } finally {
      for (const s of b3Sockets) s.destroy();
      b3Server.close();
      await relB3();
    }

    // 2 (A1 init-to-expired): empty initial scan followed by pause past waitDeadline must still deliver a batch committed <= waitDeadline.
    const outA1Init = join(work, 'a1-init-expired-catchup');
    await mkdir(join(outA1Init, 'batches'), { recursive: true });
    const relA1Init = await acquireOutput(outA1Init);
    const recA1Init = await openReceiver({ outDir: outA1Init, idleMs: 60_000 });
    try {
      const baseA1Init = Date.now();
      let epochA1Init = baseA1Init;
      let a1InitScans = 0;
      let a1InitPublished = false;
      let a1InitLstatCalled = false;
      const resA1Init = await waitWithVirtualClock(outA1Init, {
        cursor: 'v1:',
        timeoutMs: 140,
        nowEpochMsFn: () => epochA1Init,
        scanBatchFilesFn: async (dir) => {
          a1InitScans += 1;
          const entries = await scanBatchFiles(dir);
          // Initial scan already returned empty; commit batch strictly inside timeoutMs=140,
          // then advance virtual clock past waitDeadline before waitForBatch enters nowEpochMs() >= waitDeadlineEpochMs.
          if (a1InitScans === 1 && !a1InitPublished) {
            a1InitPublished = true;
            writeFileSync(join(outA1Init, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
            epochA1Init = baseA1Init + 180;
          }
          return entries;
        },
        lstatFn: async (targetPath) => {
          a1InitLstatCalled = true;
          await lstat(targetPath);
          return { mtimeMs: baseA1Init + 50, ctimeMs: baseA1Init + 50 };
        },
      });
      assert.equal(a1InitPublished, true, 'expected scanBatchFilesFn to intercept initial empty scan');
      assert.equal(a1InitLstatCalled, true, 'expected init-to-expired catch-up scan to check batch timestamp');
      assert.equal(resA1Init.status, 'batch');
      assert.equal(resA1Init.cursor, 'v1:1');
      assert.equal(resA1Init.batches[0].batchId, 'batch-001');
    } finally {
      recA1Init.stop();
      await recA1Init.closed;
      await relA1Init();
    }

    // 3 (A2 omitted cursor & zero-budget init pause): implicit baseline must not absorb post-waitStart batches.
    const outA2Omit = join(work, 'a2-omitted-cursor-late');
    await mkdir(outA2Omit, { recursive: true });
    const relA2Omit = await acquireOutput(outA2Omit);
    const recA2Omit = await openReceiver({ outDir: outA2Omit, idleMs: 60_000 });
    let omitSpin1;
    try {
      omitSpin1 = setImmediate(() => {
        const end = Date.now() + 100;
        while (Date.now() < end) { /* pause past 55ms deadline during readSession */ }
        mkdirSync(join(outA2Omit, 'batches'), { recursive: true });
        writeFileSync(join(outA2Omit, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      });
      const resLateOmit = await waitForBatch(outA2Omit, { timeoutMs: 55 });
      assert.deepEqual(resLateOmit, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
      const followOmit = await waitForBatch(outA2Omit, { cursor: resLateOmit.cursor, timeoutMs: 0 });
      assert.equal(followOmit.status, 'batch');
      assert.equal(followOmit.cursor, 'v1:1');
    } finally {
      clearImmediate(omitSpin1);
      recA2Omit.stop();
      await recA2Omit.closed;
      await relA2Omit();
    }

    // 3b (A2 omitted cursor in-budget arrival during init pause): batch committed in (waitStart, waitDeadline] must be delivered, not absorbed.
    const outA2In = join(work, 'a2-omitted-cursor-inbudget');
    await mkdir(outA2In, { recursive: true });
    const relA2In = await acquireOutput(outA2In);
    const recA2In = await openReceiver({ outDir: outA2In, idleMs: 60_000 });
    try {
      const base3b = Date.now();
      let epoch3b = base3b;
      const waitInOmit = waitWithVirtualClock(outA2In, {
        timeoutMs: 250,
        nowEpochMsFn: () => epoch3b,
        lstatFn: async (targetPath) => {
          await lstat(targetPath);
          return { mtimeMs: base3b + 25, ctimeMs: base3b + 25 };
        },
      });
      // Publish before the first async continuation can take a late baseline.
      epoch3b = base3b + 25;
      mkdirSync(join(outA2In, 'batches'), { recursive: true });
      writeFileSync(join(outA2In, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      const resInOmit = await waitInOmit;
      assert.equal(resInOmit.status, 'batch');
      assert.equal(resInOmit.cursor, 'v1:1');
      assert.equal(resInOmit.batches[0].batchId, 'batch-001');
    } finally {
      recA2In.stop();
      await recA2In.closed;
      await relA2In();
    }

    // 3c (A2 zero-budget init pause): timeoutMs=0 with explicit cursor must not consume batch committed after waitStart.
    const outA2Zero = join(work, 'a2-zero-init-pause');
    await mkdir(outA2Zero, { recursive: true });
    const relA2Zero = await acquireOutput(outA2Zero);
    const recA2Zero = await openReceiver({ outDir: outA2Zero, idleMs: 60_000 });
    let zeroSpin;
    try {
      zeroSpin = setImmediate(() => {
        const end = Date.now() + 40;
        while (Date.now() < end) { /* commit strictly after waitStart for timeoutMs=0 */ }
        mkdirSync(join(outA2Zero, 'batches'), { recursive: true });
        writeFileSync(join(outA2Zero, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      });
      const resZeroInit = await waitForBatch(outA2Zero, { cursor: 'v1:', timeoutMs: 0 });
      assert.deepEqual(resZeroInit, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
      const resZeroFollow = await waitForBatch(outA2Zero, { cursor: 'v1:', timeoutMs: 0 });
      assert.equal(resZeroFollow.status, 'batch');
      assert.equal(resZeroFollow.cursor, 'v1:1');
    } finally {
      clearImmediate(zeroSpin);
      recA2Zero.stop();
      await recA2Zero.closed;
      await relA2Zero();
    }

    // 3d (A2 same-millisecond publish): batch published right after waitForBatch returns its Promise (same integer ms)
    // must NOT be absorbed by omitted cursor and must NOT be consumed by timeoutMs=0.
    const outSameOmit = join(work, 'a2-same-ms-omit');
    await mkdir(join(outSameOmit, 'batches'), { recursive: true });
    const relSameOmit = await acquireOutput(outSameOmit);
    const recSameOmit = await openReceiver({ outDir: outSameOmit, idleMs: 60_000 });
    const sameOmitTmp = join(outSameOmit, 'batches', '.prestage-same-omit.tmp');
    await writeFile(sameOmitTmp, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
    try {
      const prevMs = Date.now();
      while (Date.now() === prevMs) { /* align to start of a fresh integer millisecond */ }
      const waitSameOmit = waitForBatch(outSameOmit, { timeoutMs: 2000 });
      renameSync(sameOmitTmp, join(outSameOmit, 'batches', 'batch-001.json'));
      const resSameOmit = await waitSameOmit;
      assert.equal(resSameOmit.status, 'batch', 'same-ms post-call publish must be delivered, not absorbed by omitted cursor');
      assert.equal(resSameOmit.cursor, 'v1:1');
    } finally {
      recSameOmit.stop();
      await recSameOmit.closed;
      await relSameOmit();
    }

    const outSameZero = join(work, 'a2-same-ms-zero');
    await mkdir(join(outSameZero, 'batches'), { recursive: true });
    const relSameZero = await acquireOutput(outSameZero);
    const recSameZero = await openReceiver({ outDir: outSameZero, idleMs: 60_000 });
    const sameZeroTmp = join(outSameZero, 'batches', '.prestage-same-zero.tmp');
    await writeFile(sameZeroTmp, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
    try {
      const prevMs2 = Date.now();
      while (Date.now() === prevMs2) { /* align to start of a fresh integer millisecond */ }
      const waitSameZero = waitForBatch(outSameZero, { cursor: 'v1:', timeoutMs: 0 });
      renameSync(sameZeroTmp, join(outSameZero, 'batches', 'batch-001.json'));
      const resSameZero = await waitSameZero;
      assert.deepEqual(resSameZero, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
      const resSameZeroFollow = await waitForBatch(outSameZero, { cursor: 'v1:', timeoutMs: 0 });
      assert.equal(resSameZeroFollow.status, 'batch');
      assert.equal(resSameZeroFollow.cursor, 'v1:1');
    } finally {
      recSameZero.stop();
      await recSameZero.closed;
      await relSameZero();
    }

    // 4 (B2 post-fs-read & post-request-created grace deadline): absolute deadline must hold across local fs reads AND HTTP request creation.
    const outB2 = join(work, 'b2-post-fs-grace');
    await mkdir(outB2, { recursive: true });
    const graceMs = 400;
    const b2Sid = 'wf-' + randomUUID();
    let b2HttpReqs = 0;
    let b2Healthy = false;
    const b2Sockets = new Set();
    const b2Server = createServer((req, res) => {
      b2HttpReqs += 1;
      if (!b2Healthy) {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false, code: 'expired' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, sessionId: b2Sid, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
    });
    b2Server.on('connection', (s) => { b2Sockets.add(s); s.once('close', () => b2Sockets.delete(s)); });
    await new Promise((resolve) => b2Server.listen(0, '127.0.0.1', resolve));
    const relB2 = await acquireOutput(outB2);
    try {
      await writeFile(join(outB2, 'session.json'), makeSession(outB2, b2Server.address().port, b2Sid));
      // 4a: direct receiverStatus with already-expired probeDeadlineMs must NOT send HTTP request even when server is healthy.
      b2Healthy = true;
      const stExpired = await receiverStatus(outB2, { probeTimeoutMs: 600, probeDeadlineMs: Date.now() - 1 });
      assert.equal(stExpired.state, 'stale');
      assert.equal(b2HttpReqs, 0);

      // 4b: pause INSIDE receiverStatus right after its internal scanBatchFiles completes (before probeHealth) must NOT send post-grace HTTP probe.
      b2Healthy = false;
      b2HttpReqs = 0;
      const b2FsIds = new Set();
      let b2StatusScans = 0;
      let b2FsPaused = false;
      const b2FsHook = createHook({
        init(asyncId, type) {
          const stack = type === 'FSREQPROMISE' && !b2FsPaused ? (new Error().stack ?? '') : '';
          if (stack.includes('scanBatchFiles') && stack.includes('receiverStatus')) {
            b2FsIds.add(asyncId);
          }
        },
        before(asyncId) {
          if (!b2FsIds.has(asyncId) || b2FsPaused) return;
          b2StatusScans += 1;
          if (b2StatusScans === 2) {
            b2FsPaused = true;
            const end = Date.now() + graceMs + 30;
            while (Date.now() < end) { /* pause inside receiverStatus after scanBatchFiles across graceDeadline */ }
            b2Healthy = true;
          }
        },
        destroy(asyncId) {
          b2FsIds.delete(asyncId);
        },
      });
      try {
        b2FsHook.enable();
        await assert.rejects(
          () => waitForBatch(outB2, { cursor: 'v1:', timeoutMs: 2000, staleGraceMs: graceMs }),
          (error) => error.code === 'receiverStale' && error.exitCode === 1,
          'pause inside receiverStatus after scanBatchFiles crossing graceDeadline must reject as receiverStale',
        );
      } finally {
        b2FsHook.disable();
      }
      assert.equal(b2FsPaused, true, 'expected hook to intercept receiverStatus scanBatchFiles');
      assert.equal(b2HttpReqs, 1, 'no post-grace HTTP probe should be issued once probeDeadlineMs elapses during receiverStatus fs reads');

      // 4c: pause during HTTP ClientRequest construction (portable TCPWRAP inside callReceiver, works on Node >=22.0 incl. 22.11)
      // crossing graceDeadline must NOT send bytes or accept post-grace 200.
      b2Healthy = false;
      b2HttpReqs = 0;
      let b2CreatedCount = 0;
      let b2ReqPaused = false;
      const b2TcpHook = createHook({
        init(asyncId, type) {
          if (type !== 'TCPWRAP') return;
          const stack = new Error().stack ?? '';
          if (!stack.includes('ClientRequest') || !stack.includes('receiver-daemon.mjs')) return;
          b2CreatedCount += 1;
          if (b2CreatedCount === 2 && !b2ReqPaused) {
            b2ReqPaused = true;
            const end = Date.now() + graceMs + 30;
            while (Date.now() < end) { /* pause during http.request() construction across graceDeadline */ }
            b2Healthy = true;
          }
        },
      });
      b2TcpHook.enable();
      try {
        await assert.rejects(
          () => waitForBatch(outB2, { cursor: 'v1:', timeoutMs: 2000, staleGraceMs: graceMs }),
          (error) => error.code === 'receiverStale' && error.exitCode === 1,
          'pause during http.request() construction crossing graceDeadline must reject as receiverStale',
        );
      } finally {
        b2TcpHook.disable();
      }
      assert.equal(b2ReqPaused, true, 'expected TCPWRAP hook to intercept 2nd HTTP request creation inside callReceiver');
      assert.equal(b2HttpReqs, 1, 'request aborted before req.end() after graceDeadline must not reach server');

      // 4d: healthy 200 response sent & received inside grace, with JS receipt processing delayed past graceDeadline, must NOT be adopted.
      b2Healthy = false;
      b2HttpReqs = 0;
      let b2LatePaused = false;
      const b2LateSockets = new Set();
      const b2LateServer = createServer((req, res) => {
        b2HttpReqs += 1;
        if (b2HttpReqs === 1) {
          res.writeHead(410, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, code: 'expired' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionId: b2Sid, expiresAt: new Date(Date.now() + 60_000).toISOString() }));
      });
      b2LateServer.on('connection', (s) => { b2LateSockets.add(s); s.once('close', () => b2LateSockets.delete(s)); });
      await new Promise((resolve) => b2LateServer.listen(0, '127.0.0.1', resolve));
      let b2LateClientCount = 0;
      let secondClientTcpId = null;
      const b2LateHook = createHook({
        init(asyncId, type) {
          if (type !== 'TCPWRAP') return;
          const stack = new Error().stack ?? '';
          if (!stack.includes('ClientRequest') || !stack.includes('receiver-daemon.mjs')) return;
          b2LateClientCount += 1;
          if (b2LateClientCount === 2) secondClientTcpId = asyncId;
        },
        before(asyncId) {
          if (asyncId === secondClientTcpId && b2HttpReqs === 2 && !b2LatePaused) {
            b2LatePaused = true;
            // Pause inside the IO callback that delivers the 200 ok bytes so callReceiver resolves receipt
            // during this IO tick (clearing timeout) and probeHealth/evaluateStatus process it strictly past graceDeadline.
            const end = Date.now() + graceMs + 30;
            while (Date.now() < end) { /* delay receipt adoption past graceDeadline */ }
          }
        },
      });
      try {
        await writeFile(join(outB2, 'session.json'), makeSession(outB2, b2LateServer.address().port, b2Sid));
        b2LateHook.enable();
        await assert.rejects(
          () => waitForBatch(outB2, { cursor: 'v1:', timeoutMs: 2000, staleGraceMs: graceMs }),
          (error) => error.code === 'receiverStale' && error.exitCode === 1,
          'healthy 200 response processed after graceDeadline must reject as receiverStale',
        );
        b2LateHook.disable();
        assert.equal(b2LatePaused, true);
        assert.equal(b2HttpReqs, 2);
      } finally {
        b2LateHook.disable();
        for (const s of b2LateSockets) s.destroy();
        b2LateServer.close();
      }
    } finally {
      for (const s of b2Sockets) s.destroy();
      b2Server.close();
      await relB2();
    }

    // 5 (A2.1 same-integer-ms deadline cutoff): positive timeout must NOT consume a batch published strictly after
    // waitDeadlineEpochMs even when scanBatchFiles completes inside the exact same integer millisecond as waitDeadline,
    // and must deliver a batch committed on the exact sub-ms deadline boundary.
    const outA21 = join(work, 'a21-same-ms-deadline');
    await mkdir(join(outA21, 'batches'), { recursive: true });
    const relA21 = await acquireOutput(outA21);
    const recA21 = await openReceiver({ outDir: outA21, idleMs: 60_000 });
    try {
      const targetJson = join(outA21, 'batches', 'batch-001.json');
      const budgetMs = 15;

      // 5a-1: deterministic same-integer-ms post-deadline cutoff (kills >= waitDeadline, <= waitDeadline, and mtimeMs-only mutants
      // without depending on OS coarse fs timestamps or sub-ms real disk I/O jitter).
      await rm(targetJson, { force: true });
      const tmpPost = join(outA21, 'batches', '.prestage-a21-post.tmp');
      await writeFile(tmpPost, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      const basePost = Date.now();
      let postEpoch = basePost + 0.05; // waitDeadlineEpochMs = basePost + 15.05, waitDeadline = basePost + 16
      let postPublished = false;
      const resA21Post = await waitWithVirtualClock(outA21, {
        cursor: 'v1:',
        timeoutMs: budgetMs,
        nowEpochMsFn: () => postEpoch,
        scanBatchFilesFn: async (dir) => {
          if (!postPublished) {
            postPublished = true;
            renameSync(tmpPost, targetJson);
            // Inside same integer ms (basePost + 15 < waitDeadline), strictly past waitDeadlineEpochMs (15.05).
            postEpoch = basePost + budgetMs + 0.35;
          }
          return scanBatchFiles(dir);
        },
        lstatFn: async (targetPath) => {
          await lstat(targetPath);
          // Pre-staged file keeps old mtimeMs, while rename updates ctimeMs strictly past waitDeadlineEpochMs inside same integer ms.
          return { mtimeMs: basePost - 10, ctimeMs: basePost + budgetMs + 0.20 };
        },
      });
      assert.equal(postPublished, true);
      assert.deepEqual(resA21Post, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
      const resA21PostFollow = await waitForBatch(outA21, { cursor: 'v1:', timeoutMs: 0 });
      assert.equal(resA21PostFollow.status, 'batch');
      assert.equal(resA21PostFollow.cursor, 'v1:1');

      // 5a-2: exact sub-ms deadline boundary (ctimeMs === waitDeadlineEpochMs) inside same integer ms must be delivered.
      await rm(targetJson, { force: true });
      const tmpExact = join(outA21, 'batches', '.prestage-a21-exact.tmp');
      await writeFile(tmpExact, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      const baseExact = Date.now();
      let exactEpoch = baseExact + 0.05;
      let exactPublished = false;
      const resA21Exact = await waitWithVirtualClock(outA21, {
        cursor: 'v1:',
        timeoutMs: budgetMs,
        nowEpochMsFn: () => exactEpoch,
        scanBatchFilesFn: async (dir) => {
          if (!exactPublished) {
            exactPublished = true;
            renameSync(tmpExact, targetJson);
            exactEpoch = baseExact + budgetMs + 0.35;
          }
          return scanBatchFiles(dir);
        },
        lstatFn: async (targetPath) => {
          await lstat(targetPath);
          return { mtimeMs: baseExact - 10, ctimeMs: baseExact + budgetMs + 0.05 };
        },
      });
      assert.equal(exactPublished, true);
      assert.equal(resA21Exact.status, 'batch');
      assert.equal(resA21Exact.cursor, 'v1:1');
      assert.equal(resA21Exact.batches[0].batchId, 'batch-001');

      // 5b: real OS disk renameSync post-deadline cutoff with margin past Linux/Windows coarse fs timestamp ticks (no seams).
      await rm(targetJson, { force: true });
      const tmpReal = join(outA21, 'batches', '.prestage-a21-real.tmp');
      await writeFile(tmpReal, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      let realPublished = false;
      let realSpin;
      try {
        realSpin = setImmediate(() => {
          const end = Date.now() + 60;
          while (Date.now() < end) { /* cross 15ms budget + coarse OS fs timestamp granularity */ }
          renameSync(tmpReal, targetJson);
          realPublished = true;
        });
        const resA21Real = await waitForBatch(outA21, { cursor: 'v1:', timeoutMs: budgetMs });
        assert.equal(realPublished, true);
        assert.deepEqual(resA21Real, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
      } finally {
        clearImmediate(realSpin);
      }
      const resA21RealFollow = await waitForBatch(outA21, { cursor: 'v1:', timeoutMs: 0 });
      assert.equal(resA21RealFollow.status, 'batch');
      assert.equal(resA21RealFollow.cursor, 'v1:1');
    } finally {
      recA21.stop();
      await recA21.closed;
      await relA21();
    }

    // 6 (A2.2 transient entry-snapshot failure): transient ENOTDIR on batches/ at entry must propagate after session validation
    // rather than reconstructing an implicit baseline from a later scan that absorbs new feedback; sessionConflict still wins first.
    const outA22 = join(work, 'a22-transient-entry-err');
    await mkdir(outA22, { recursive: true });
    const relA22 = await acquireOutput(outA22);
    const recA22 = await openReceiver({ outDir: outA22, idleMs: 60_000 });
    try {
      await writeFile(join(outA22, 'batches'), 'transient-not-a-dir');
      let restored = false;
      const restoreHook = createHook({
        init(asyncId, type) {
          if (type === 'FSREQPROMISE' && !restored && (new Error().stack ?? '').includes('readSession')) {
            restored = true;
            unlinkSync(join(outA22, 'batches'));
            mkdirSync(join(outA22, 'batches'), { recursive: true });
            writeFileSync(join(outA22, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
          }
        },
      });
      restoreHook.enable();
      try {
        await assert.rejects(
          () => waitForBatch(outA22, { timeoutMs: 60 }),
          (error) => error.code === 'ENOTDIR',
          'transient ENOTDIR during entry snapshot must propagate rather than silently absorbing post-call batches',
        );
      } finally {
        restoreHook.disable();
      }
      assert.equal(restored, true);

      // Verify sessionConflict still takes priority over entry-snapshot ENOTDIR.
      const outA22Conflict = join(work, 'a22-conflict-priority');
      await mkdir(outA22Conflict, { recursive: true });
      await writeFile(join(outA22Conflict, 'session.json'), JSON.stringify({ foreign: true }));
      await writeFile(join(outA22Conflict, 'batches'), 'not-a-dir');
      await assert.rejects(
        () => waitForBatch(outA22Conflict, { timeoutMs: 60 }),
        (error) => error.code === 'sessionConflict' && error.status === 409,
      );
    } finally {
      recA22.stop();
      await recA22.closed;
      await relA22();
    }

    // 7 (A2.3 zero-budget terminal rescan isolation): timeoutMs=0 on never-started or already-stopped dir must not consume post-call batches.
    const outA23Never = join(work, 'a23-never-started');
    await mkdir(outA23Never, { recursive: true });
    let spinNever;
    try {
      spinNever = setImmediate(() => {
        const end = Date.now() + 25;
        while (Date.now() < end) { /* publish after waitForBatch(timeoutMs=0) entered */ }
        mkdirSync(join(outA23Never, 'batches'), { recursive: true });
        writeFileSync(join(outA23Never, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      });
      const resNever = await waitForBatch(outA23Never, { cursor: 'v1:', timeoutMs: 0 });
      assert.deepEqual(resNever, { status: 'stopped', reason: 'not-running', batchCount: 0, cursor: 'v1:' });
      const resNeverFollow = await waitForBatch(outA23Never, { cursor: 'v1:', timeoutMs: 0 });
      assert.equal(resNeverFollow.status, 'batch');
      assert.equal(resNeverFollow.cursor, 'v1:1');
    } finally {
      clearImmediate(spinNever);
    }

    const outA23Stopped = join(work, 'a23-already-stopped');
    await mkdir(outA23Stopped, { recursive: true });
    const nowA23 = new Date();
    await writeFile(join(outA23Stopped, 'session.json'), JSON.stringify({
      owner: 'web-feedback',
      state: 'stopped',
      reason: 'user-stop',
      sessionId: 'wf-' + randomUUID(),
      pid: process.pid,
      port: 1,
      endpoint: 'http://127.0.0.1:1',
      outDir: outA23Stopped,
      createdAt: nowA23.toISOString(),
      expiresAt: new Date(nowA23.getTime() + 60_000).toISOString(),
    }) + '\n');
    let spinStopped;
    try {
      spinStopped = setImmediate(() => {
        const end = Date.now() + 25;
        while (Date.now() < end) { /* publish after waitForBatch(timeoutMs=0) entered */ }
        mkdirSync(join(outA23Stopped, 'batches'), { recursive: true });
        writeFileSync(join(outA23Stopped, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      });
      const resStopped = await waitForBatch(outA23Stopped, { cursor: 'v1:', timeoutMs: 0 });
      assert.deepEqual(resStopped, { status: 'stopped', reason: 'user-stop', batchCount: 0, cursor: 'v1:' });
      const resStoppedFollow = await waitForBatch(outA23Stopped, { cursor: 'v1:', timeoutMs: 0 });
      assert.equal(resStoppedFollow.status, 'batch');
      assert.equal(resStoppedFollow.cursor, 'v1:1');
    } finally {
      clearImmediate(spinStopped);
    }

    // 8 (A2.1 positive-budget terminal rescans): already-stopped or never-started dirs with timeoutMs > 0 must NOT
    // re-admit post-deadline publications during terminal rescan (both explicit and omitted cursor).
    for (const variant of [
      { name: 'never-explicit', writeSession: false, cursor: 'v1:', expectedReason: 'not-running' },
      { name: 'never-omitted', writeSession: false, cursor: undefined, expectedReason: 'not-running' },
      { name: 'stopped-explicit', writeSession: true, cursor: 'v1:', expectedReason: 'user-stop' },
      { name: 'stopped-omitted', writeSession: true, cursor: undefined, expectedReason: 'user-stop' },
    ]) {
      const outTerm = join(work, `a21-pos-terminal-${variant.name}`);
      await mkdir(outTerm, { recursive: true });
      if (variant.writeSession) {
        const nowT = new Date();
        await writeFile(join(outTerm, 'session.json'), JSON.stringify({
          owner: 'web-feedback',
          state: 'stopped',
          reason: 'user-stop',
          sessionId: 'wf-' + randomUUID(),
          pid: process.pid,
          port: 1,
          endpoint: 'http://127.0.0.1:1',
          outDir: outTerm,
          createdAt: nowT.toISOString(),
          expiresAt: new Date(nowT.getTime() + 60_000).toISOString(),
        }) + '\n');
      }
      const resTerm = await waitForBatch(outTerm, {
        ...(variant.cursor === undefined ? {} : { cursor: variant.cursor }),
        timeoutMs: 12,
        receiverStatusFn: async (dir, opts) => {
          const st = await receiverStatus(dir, opts);
          const end = Date.now() + 45;
          while (Date.now() < end) { /* push past 12ms budget before terminal rescan */ }
          mkdirSync(join(outTerm, 'batches'), { recursive: true });
          writeFileSync(join(outTerm, 'batches', 'batch-001.json'), JSON.stringify({ batchId: 'batch-001', annotations: [] }));
          return st;
        },
      });
      assert.deepEqual(resTerm, { status: 'stopped', reason: variant.expectedReason, batchCount: 0, cursor: 'v1:' }, variant.name);
      const followTerm = await waitForBatch(outTerm, { cursor: resTerm.cursor, timeoutMs: 0 });
      assert.equal(followTerm.status, 'batch', variant.name);
      assert.equal(followTerm.cursor, 'v1:1', variant.name);
    }

    // 9 (A1 sub-ms final scan timing): final scan must never fire before the precise sub-millisecond deadline.
    const outA1Sub = join(work, 'a1-subms-deadline');
    await mkdir(join(outA1Sub, 'batches'), { recursive: true });
    const relA1Sub = await acquireOutput(outA1Sub);
    const recA1Sub = await openReceiver({ outDir: outA1Sub, idleMs: 60_000 });
    try {
      // 9a: final readUnseenBatches scan on timeout must never start before precise startEpoch + timeoutMs
      // even when invoked near the end of an integer millisecond (>=0.75ms fraction).
      for (let i = 0; i < 8; i += 1) {
        let lastFinalScanEpoch = 0;
        const scanTimeHook = createHook({
          init(asyncId, type) {
            if (type !== 'FSREQPROMISE') return;
            const stack = new Error().stack ?? '';
            if (stack.includes('readUnseenBatches')) {
              lastFinalScanEpoch = performance.timeOrigin + performance.now();
            }
          },
        });
        while ((performance.timeOrigin + performance.now()) % 1 < 0.75) { /* align near end of integer ms */ }
        const startEpoch = performance.timeOrigin + performance.now();
        scanTimeHook.enable();
        let res;
        try {
          res = await waitForBatch(outA1Sub, { cursor: 'v1:', timeoutMs: 20 });
        } finally {
          scanTimeHook.disable();
        }
        assert.deepEqual(res, { status: 'timeout', state: 'running', batchCount: 0, cursor: 'v1:' });
        assert.ok(
          lastFinalScanEpoch >= startEpoch + 20,
          `final scan started early by ${(startEpoch + 20 - lastFinalScanEpoch).toFixed(3)}ms before precise deadline`,
        );
      }

      // 9b: batch committed strictly after integer deadline floor(startEpoch)+20 but before exact startEpoch+20 must be delivered
      // via armDeadline()'s final forceCutoff scan (not truncated to integer ms).
      const target9b = join(outA1Sub, 'batches', 'batch-001.json');
      await rm(target9b, { force: true });
      const tmp9b = join(outA1Sub, 'batches', '.prestage-a1sub.tmp');
      await writeFile(tmp9b, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      const base9b = Date.now();
      let epoch9b = base9b + 0.80; // intDeadline = base9b + 20, exact waitDeadlineEpochMs = base9b + 20.80
      let scans9b = 0;
      let published9b = false;
      let finalScanLstat9b = false;
      const res9b = await waitWithVirtualClock(outA1Sub, {
        cursor: 'v1:',
        timeoutMs: 20,
        nowEpochMsFn: () => epoch9b,
        scanBatchFilesFn: async (dir) => {
          scans9b += 1;
          const entries = await scanBatchFiles(dir);
          // Scan #1 is initial readUnseenBatches; Scan #2 is checkBatches() inside the wait Promise.
          // Return both empty, then publish and cross exact deadline so only armDeadline()'s forceCutoff scan can deliver it.
          if (scans9b === 2 && !published9b) {
            published9b = true;
            renameSync(tmp9b, target9b);
            epoch9b = base9b + 20.90;
          }
          return entries;
        },
        lstatFn: async (targetPath) => {
          finalScanLstat9b = true;
          await lstat(targetPath);
          return { mtimeMs: base9b - 10, ctimeMs: base9b + 20.30 };
        },
      });
      assert.equal(published9b, true);
      assert.equal(finalScanLstat9b, true);
      assert.equal(res9b.status, 'batch', 'in-budget sub-ms publication before exact deadline must be delivered');
      assert.equal(res9b.cursor, 'v1:1');

      // 9c: stalled/transient-stale status check finishing right at deadline must NOT independently resolve timeout
      // and cancel armDeadline()'s mandatory final batch scan.
      await rm(join(outA1Sub, 'batches', 'batch-001.json'), { force: true });
      const tmp9c = join(outA1Sub, 'batches', '.prestage-9c.tmp');
      await writeFile(tmp9c, JSON.stringify({ batchId: 'batch-001', annotations: [] }));
      const base9c = Date.now();
      const budget9c = 200;
      let epoch9c = base9c;
      let scans9c = 0;
      let status9cCalls = 0;
      let published9c = false;
      let finalScanLstat9c = false;
      const res9c = await waitWithVirtualClock(outA1Sub, {
        cursor: 'v1:',
        timeoutMs: budget9c,
        nowEpochMsFn: () => epoch9c,
        scanBatchFilesFn: async (dir) => {
          scans9c += 1;
          // Scan #1 is initial readUnseenBatches; Scan #2 is checkBatches() inside the wait Promise.
          // Keep both empty so only armDeadline()'s mandatory forceCutoff scan can deliver batch-001.
          if (scans9c <= 2) return [];
          return scanBatchFiles(dir);
        },
        lstatFn: async (targetPath) => {
          finalScanLstat9c = true;
          await lstat(targetPath);
          return { mtimeMs: base9c - 10, ctimeMs: base9c + 50 };
        },
        receiverStatusFn: async (dir, opts) => {
          status9cCalls += 1;
          if (status9cCalls === 1) {
            // Publish strictly inside budget9c and advance virtual clock past waitDeadline while the real 200ms
            // deadlineTimer has not fired yet, so checkStatus() reaches truncated-grace return first.
            published9c = true;
            renameSync(tmp9c, join(outA1Sub, 'batches', 'batch-001.json'));
            epoch9c = base9c + budget9c + 5;
            return { state: 'stale', detail: '无法确认本地接收器仍在运行。', batchCount: 0, cursor: 'v1:' };
          }
          return receiverStatus(dir, opts);
        },
      });
      assert.equal(published9c, true);
      assert.equal(finalScanLstat9c, true);
      assert.equal(res9c.status, 'batch', 'checkStatus must not bypass armDeadline final batch scan on truncated transient grace');
      assert.equal(res9c.cursor, 'v1:1');
      assert.equal(res9c.batches[0].batchId, 'batch-001');
    } finally {
      recA1Sub.stop();
      await recA1Sub.closed;
      await relA1Sub();
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test('receiver preserves v1 idempotency dedup, persists v2 choices with wait choiceAnswerCount, rejects input v3, and isolates disk v3 as batchCorrupted', async (t) => {
  const { session } = await listen(t, { idleMs: 15000 });
  const send = (payload) => http(session, '/batches', { method: 'POST', payload, headers: { Origin: 'null' } });

  // 1. Historical v1 submission + retry deduplication + cross-version conflict on same key
  const v1 = rawBatch();
  const v1First = await send(v1);
  assert.equal(v1First.status, 201);
  const v1Retry = await send(v1);
  assert.equal(v1Retry.status, 200);
  assert.equal(v1Retry.body.deduplicated, true);
  assert.equal(v1Retry.body.batchId, v1First.body.batchId);

  const v2SameKey = { ...v1, schemaVersion: 2, choices: null, choiceAnswers: null };
  const v2Conflict = await send(v2SameKey);
  assert.equal(v2Conflict.status, 409);
  assert.equal(v2Conflict.body.code, 'idempotencyConflict');

  // 2. Input schemaVersion 3 rejected with 400 unsupportedSchemaVersion
  const v3Res = await send({ ...rawBatch(), schemaVersion: 3 });
  assert.equal(v3Res.status, 400);
  assert.equal(v3Res.body.code, 'unsupportedSchemaVersion');

  // 3. Valid v2 batch with choices + wait summary exposes choiceAnswerCount
  const v2 = {
    schemaVersion: 2,
    idempotencyKey: randomUUID(),
    source: 'offline-html',
    title: '单页细项',
    revision: 'r1',
    candidates: null,
    preference: null,
    choices: [
      { id: 'c1', label: '风格', mode: 'single', whenCandidate: null, options: [{ id: 'a', label: '简洁', candidateId: null }, { id: 'b', label: '紧凑', candidateId: null }] },
      { id: 'c2', label: '配色', mode: 'single', whenCandidate: null, options: [{ id: 'x', label: '浅色', candidateId: null }, { id: 'y', label: '深色', candidateId: null }] },
    ],
    choiceAnswers: [
      { dimensionId: 'c1', status: 'preferred', mode: 'single', optionIds: ['a'] },
      { dimensionId: 'c2', status: 'unanswered' },
    ],
    annotations: [],
    summaryNote: null,
    verdictSemantics: 'feedback-only',
  };
  const v2Saved = await send(v2);
  assert.equal(v2Saved.status, 201, JSON.stringify(v2Saved.body));
  const waited = await waitForBatch(session.outDir, { cursor: 'v1:1', timeoutMs: 2000 });
  assert.equal(waited.status, 'batch');
  assert.equal(waited.batches.length, 1);
  assert.equal(waited.batches[0].batchId, 'batch-002');
  assert.equal(waited.batches[0].choiceAnswerCount, 1);

  // 4. Unknown higher schemaVersion on disk -> batchCorrupted isolation & cursor advancement
  await writeFile(
    join(session.outDir, 'batches', 'batch-003.json'),
    JSON.stringify({ schemaVersion: 3, batchId: 'batch-003', annotations: [] }),
  );
  await assert.rejects(
    () => waitForBatch(session.outDir, { cursor: waited.cursor, timeoutMs: 2000 }),
    (err) => err.code === 'batchCorrupted' && err.details?.cursor === 'v1:1-3' && err.details?.corruptedBatches?.[0]?.batchId === 'batch-003',
  );
});

test('HTTP receiver rejects invalid v2 bindings, deduplicates singleton IDs and persists shared anchors', async (t) => {
  const { session } = await listen(t);
  const batch = {
    schemaVersion: 2, idempotencyKey: 'b45553cb-5f28-4d0f-80a9-23d7b1e7af99', source: 'compare-shell',
    title: '比较', revision: null, candidates: [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }],
    preference: null, annotations: [], summaryNote: null, verdictSemantics: 'feedback-only',
    choices: [{ id: 'd', label: '布局', options: [{ id: 'x', label: '双栏', candidateId: 'A' }, { id: 'y', label: '其他' }] }],
    choiceAnswers: [{ dimensionId: 'd', status: 'preferred', mode: 'single', optionIds: ['x'] }],
  };
  const send = () => http(session, '/batches', { method: 'POST', payload: batch, headers: { Origin: 'null' } });
  const options = batch.choices[0].options;
  for (const fields of [{ candidateIds: [] }, { candidateIds: ['Z'] }, { candidateIds: ['A', 'A'] },
    { candidateId: 'A', candidateIds: ['B'] }, { anchor: '#' }, { anchor: 2 }, { anchor: 'x\u0000y' }, { anchor: 'x'.repeat(121) }]) {
    options[0] = { id: 'x', label: '双栏', ...fields };
    const res = await send();
    assert.equal(res.status, 400, JSON.stringify(fields));
    assert.equal(res.body.code, 'invalidPayload');
  }
  options[0] = { id: 'x', label: '双栏', candidateId: 'A' };
  options[1] = { id: 'y', label: '其他', candidateId: null, candidateIds: ['A', 'B'], anchor: '#section' };
  assert.equal((await send()).status, 201);
  options[0] = { id: 'x', label: '双栏', candidateIds: ['A'], anchor: null };
  assert.equal((await send()).body.deduplicated, true);
  const saved = JSON.parse(await readFile(join(session.outDir, 'batches', 'batch-001.json'), 'utf8'));
  assert.deepEqual(saved.choices[0].options[1], options[1]);
});
