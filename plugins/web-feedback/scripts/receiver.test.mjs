import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request } from 'node:http';
import { execFile } from 'node:child_process';
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { EventEmitter } from 'node:events';
import { openReceiver, readSession } from '../commands/lib/receiver-core.mjs';
import { openUrlInBrowser, receiverStatus, stopReceiver, waitForBatch } from '../commands/lib/receiver-daemon.mjs';
import { writeAtomic } from '../commands/lib/store.mjs';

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

test('stop closes a connection with an unfinished request and still records terminal metadata', { timeout: 5000 }, async (t) => {
  const { session, closed } = await listen(t, { idleMs: 8000 });
  const stalled = request(session.endpoint + '/batches', {
    method: 'POST',
    agent: false,
    headers: {
      Authorization: 'Bearer ' + session.token,
      'Content-Type': 'application/json',
      'Content-Length': '100',
    },
  });
  const clientClosed = new Promise((resolve) => {
    stalled.on('error', () => {});
    stalled.once('close', resolve);
  });
  t.after(() => stalled.destroy());
  await new Promise((resolve, reject) => {
    stalled.once('error', reject);
    stalled.write('{', resolve);
  });
  // Confirm the listener is active while the other client has a pending body.
  assert.equal((await http(session)).status, 200);
  const start = performance.now();
  assert.equal((await http(session, '/stop', { method: 'POST' })).status, 200);
  await Promise.all([closed, clientClosed]);
  assert.ok(performance.now() - start < 3000);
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
  t.after(() => {
    for (const timer of timers) clearTimeout(timer);
    return rm(work, { recursive: true, force: true });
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
    void writeFile(join(outA, 'session.json'), JSON.stringify({ ...terminalA, state: 'stopped', reason: 'user-stop' }) + '\n');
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
    void rm(join(outB, '.wf-receiver-owner'), { recursive: true, force: true });
  }, 80));
  const resB = await waitB;
  assert.equal(resB.status, 'stopped');
  assert.equal(resB.reason, 'user-stop');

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
    receiverStatusFn: async (dir) => {
      phase2Reads += 1;
      const snap = await receiverStatus(dir);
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
    receiverStatusFn: async (dir) => {
      phase1Reads += 1;
      const snap = await receiverStatus(dir);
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
  const t0 = Date.now();
  await assert.rejects(
    () => waitForBatch(outDamaged, { cursor: 'v1:', timeoutMs: 3000, staleGraceMs: 2500 }),
    (error) => error.code === 'receiverStale' && error.exitCode === 1,
  );
  assert.ok(Date.now() - t0 < 1000, 'genuine damaged session.json should not wait for staleGraceMs');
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
