import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, cp, link, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, posix as posixPath, resolve, win32 as win32Path } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { exportExtension } from '../commands/lib/extension-export.mjs';
import { packHtml } from '../commands/lib/pack.mjs';
import { removeFile, writeBatch } from '../commands/lib/store.mjs';
import { bundleOverlay } from '../overlay/build.mjs';
import * as smoke from './browser-smoke.mjs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const pluginRoot = fileURLToPath(new URL('..', import.meta.url));
const sourceRoot = process.env.AW_PLUGIN_SOURCE_ROOT ? resolve(process.env.AW_PLUGIN_SOURCE_ROOT) : pluginRoot;
const cli = join(pluginRoot, 'commands', 'cli.mjs');
const png = Buffer.from('89504e470d0a1a0a', 'hex');

async function temp(t) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'wf-contract-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

function runCli(args, stdin, entry = cli) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [entry, ...args, '--json'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
    child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
    child.on('error', reject);
    child.on('close', (exit) => {
      try {
        assert.ok(stdout, stderr);
        resolve({ exit, receipt: JSON.parse(stdout) });
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.on('error', reject);
    child.stdin.end(stdin);
  });
}

function payload() {
  return {
    schemaVersion: 1,
    idempotencyKey: 'b45553cb-5f28-4d0f-80a9-23d7b1e7af99',
    source: 'agent-browser',
    title: '订单',
    revision: null,
    candidates: null,
    preference: null,
    annotations: [{
      id: 'annotation-1',
      createdAt: '2026-12-09T12:30:00.000Z',
      pagePath: 'https://example.invalid/orders?secret=discard#/orders/123?view=wide',
      candidateId: null,
      viewport: { w: 1000, h: 600 },
      target: { kind: 'page', precision: 'page' },
      comment: '批注 <img src=x> [链接](https://example.invalid)\n下一行',
      attachments: [{
        clientId: 'picture-1',
        filename: '..\\folder/input.png',
        mime: 'image/png',
        dataBase64: png.toString('base64'),
      }],
    }],
    summaryNote: null,
    verdictSemantics: 'feedback-only',
  };
}

test('ingest reads raw stdin, persists scrubbed immutable feedback and deduplicates file retries', async (t) => {
  const directory = await temp(t);
  const out = join(directory, 'out');
  const raw = payload();
  const initial = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(raw));
  assert.equal(initial.exit, 0, JSON.stringify(initial.receipt));
  const { batchId, jsonPath, markdownPath } = initial.receipt;
  assert.deepEqual(initial.receipt, {
    ok: true,
    batchId: 'batch-001',
    deduplicated: false,
    jsonPath: join(out, 'batches', 'batch-001.json'),
    markdownPath: join(out, 'batches', 'batch-001.md'),
    annotationCount: 1,
    attachmentCount: 1,
  });
  const storedText = await readFile(jsonPath, 'utf8');
  const stored = JSON.parse(storedText);
  const [item] = stored.annotations;
  const [picture] = item.attachments;
  assert.equal(stored.verdictSemantics, 'feedback-only');
  assert.equal(item.pagePath, '/orders#/orders/123');
  assert.equal(item.comment, raw.annotations[0].comment);
  assert.equal(picture.filename, 'input.png');
  assert.match(picture.relPath, /^attachments\/[\w-]+\.png$/);
  assert.equal(picture.bytes, png.length);
  assert.deepEqual(await readFile(resolve(out, picture.relPath)), png);
  assert.doesNotMatch(storedText, /dataBase64|discard/);
  const markdown = await readFile(markdownPath, 'utf8');
  assert.ok(markdown.includes(picture.relPath));
  assert.match(markdown, /feedback-only/);
  assert.doesNotMatch(markdown, /<img|data:image\/|iVBORw0KGgo=/);

  const file = join(directory, 'raw.json');
  const reordered = { ...raw, annotations: [{ ...raw.annotations[0], viewport: { h: 600, w: 1000 } }] };
  await writeFile(file, JSON.stringify(reordered));
  const retry = await runCli(['ingest', '--out', out, '--file', file]);
  assert.equal(retry.exit, 0);
  assert.equal(retry.receipt.deduplicated, true);
  assert.equal(retry.receipt.batchId, batchId);

  raw.annotations[0].comment = '另一条意见';
  const conflict = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(raw));
  assert.equal(conflict.exit, 1);
  assert.equal(conflict.receipt.code, 'idempotencyConflict');
  assert.equal(await readFile(jsonPath, 'utf8'), storedText);
});

test('ingest reports a corrupt idempotency index and keeps committed feedback readable', async (t) => {
  const out = await temp(t);
  const raw = payload();
  const ingest = () => runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(raw));
  const saved = await ingest();
  assert.equal(saved.exit, 0, JSON.stringify(saved.receipt));
  const { batchId, jsonPath, markdownPath } = saved.receipt;
  const batch = await readFile(jsonPath, 'utf8');
  const markdown = await readFile(markdownPath, 'utf8');
  const path = join(out, '.wf-batch-keys', raw.idempotencyKey + '.json');
  const index = await readFile(path, 'utf8');

  for (const damaged of ['{"truncated":', 'null', '{"batchId":"unknown"}']) {
    await writeFile(path, damaged);
    const retry = await ingest();
    assert.equal(retry.exit, 1, JSON.stringify(retry.receipt));
    assert.equal(retry.receipt.code, 'storeCorrupted', JSON.stringify(retry.receipt));
    assert.match(retry.receipt.message, /批次索引/);
    assert.equal(await readFile(jsonPath, 'utf8'), batch);
    assert.equal(await readFile(markdownPath, 'utf8'), markdown);
  }

  await writeFile(path, index);
  const restored = await ingest();
  assert.equal(restored.exit, 0, JSON.stringify(restored.receipt));
  assert.equal(restored.receipt.batchId, batchId);
  assert.equal(restored.receipt.deduplicated, true);

  // Tampering an index's batchId to point to another committed batch must fail with storeCorrupted.
  const otherRaw = {
    ...raw,
    idempotencyKey: 'c56664dc-6039-4e10-91b0-34e8c2f8ba00',
    summaryNote: '第二批独立内容',
  };
  const second = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(otherRaw));
  assert.equal(second.exit, 0, JSON.stringify(second.receipt));
  assert.equal(second.receipt.batchId, 'batch-002');
  const secondBatch = await readFile(second.receipt.jsonPath, 'utf8');

  const parsedIndex = JSON.parse(index);
  await writeFile(path, JSON.stringify({ ...parsedIndex, batchId: second.receipt.batchId }));
  const mismatched = await ingest();
  assert.equal(mismatched.exit, 1, JSON.stringify(mismatched.receipt));
  assert.equal(mismatched.receipt.code, 'storeCorrupted', JSON.stringify(mismatched.receipt));
  assert.equal(await readFile(jsonPath, 'utf8'), batch);
  assert.equal(await readFile(second.receipt.jsonPath, 'utf8'), secondBatch);

  await writeFile(path, index);
  const restoredAgain = await ingest();
  assert.equal(restoredAgain.exit, 0, JSON.stringify(restoredAgain.receipt));
  assert.equal(restoredAgain.receipt.batchId, batchId);
  assert.equal(restoredAgain.receipt.deduplicated, true);
});

test('MV3 background fails closed on setAccessLevel rejection and only maps idempotencyConflict to conflict', async () => {
  const backgroundPath = fileURLToPath(new URL('../commands/extension/background.js', import.meta.url));
  const source = await readFile(backgroundPath, 'utf8');

  async function loadBackground({ setAccessLevelImpl, fetchImpl }) {
    const store = new Map();
    const setCalls = [];
    const accessLevelCalls = [];
    let messageListener = null;

    const storageLocal = {
      async get(key) {
        return { [key]: store.get(key) };
      },
      async set(obj) {
        setCalls.push(obj);
        for (const [k, v] of Object.entries(obj)) store.set(k, v);
      },
      async remove(key) {
        store.delete(key);
      },
    };
    if (setAccessLevelImpl !== undefined) {
      storageLocal.setAccessLevel = async (opts) => {
        accessLevelCalls.push(opts);
        return await setAccessLevelImpl(opts);
      };
    }

    const chrome = {
      storage: { local: storageLocal },
      runtime: {
        onMessage: {
          addListener(fn) {
            messageListener = fn;
          },
        },
      },
      tabs: {},
      scripting: {},
      extension: {},
    };

    runInNewContext(source, { chrome, fetch: fetchImpl, URL, Promise, setTimeout, clearTimeout });
    assert.equal(typeof messageListener, 'function');

    function dispatch(msg, sender = {}) {
      return new Promise((resolveResponse) => {
        const keepOpen = messageListener(msg, sender, resolveResponse);
        assert.equal(keepOpen, true);
      });
    }

    return { dispatch, store, setCalls, accessLevelCalls };
  }

  const validPairCode = `http://127.0.0.1:43210#${'a'.repeat(64)}`;
  const healthyFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { ok: true, sessionId: 'wf-test', expiresAt: '2099-01-01T00:00:00.000Z', batchCount: 0, outLabel: 'out' };
    },
  });

  // 1. setAccessLevel rejects -> writePairing must fail closed without persisting token
  const rejectedEnv = await loadBackground({
    setAccessLevelImpl: async () => { throw new Error('access level denied'); },
    fetchImpl: healthyFetch,
  });
  const failSave = await rejectedEnv.dispatch({ type: 'wf:popup-save-pair', pairCode: validPairCode });
  assert.equal(failSave.ok, false, JSON.stringify(failSave));
  assert.equal(rejectedEnv.setCalls.length, 0, 'token must not be persisted when setAccessLevel rejects');
  assert.equal(rejectedEnv.store.has('wf_pairing'), false);

  // 2. setAccessLevel unavailable -> skip compatibly and persist pairing
  const legacyEnv = await loadBackground({
    setAccessLevelImpl: undefined,
    fetchImpl: healthyFetch,
  });
  const legacySave = await legacyEnv.dispatch({ type: 'wf:popup-save-pair', pairCode: validPairCode });
  assert.equal(legacySave.ok, true, JSON.stringify(legacySave));
  assert.equal(legacyEnv.setCalls.length, 1);
  assert.equal(legacyEnv.store.get('wf_pairing')?.token, 'a'.repeat(64));

  // 3. setAccessLevel resolves -> persists pairing; 409 sessionConflict maps to server_error, only idempotencyConflict maps to conflict
  let nextSubmitResponse = { status: 409, body: { ok: false, code: 'sessionConflict', message: 'session.json 冲突' } };
  const okEnv = await loadBackground({
    setAccessLevelImpl: async () => {},
    fetchImpl: async (url) => {
      if (String(url).endsWith('/health')) return healthyFetch();
      return {
        ok: false,
        status: nextSubmitResponse.status,
        async json() { return nextSubmitResponse.body; },
      };
    },
  });
  const okSave = await okEnv.dispatch({ type: 'wf:popup-save-pair', pairCode: validPairCode });
  assert.equal(okSave.ok, true, JSON.stringify(okSave));
  assert.ok(okEnv.accessLevelCalls.some((c) => c && c.accessLevel === 'TRUSTED_CONTEXTS'));

  const sessionConflictRes = await okEnv.dispatch({ type: 'wf:submit', payload: payload() }, { tab: { id: 1 } });
  assert.equal(sessionConflictRes.ok, false);
  assert.equal(sessionConflictRes.code, 'server_error', 'HTTP 409 sessionConflict must NOT map to conflict');

  nextSubmitResponse = { status: 409, body: { ok: false, code: 'idempotencyConflict', message: '幂等冲突' } };
  const idempConflictRes = await okEnv.dispatch({ type: 'wf:submit', payload: payload() }, { tab: { id: 1 } });
  assert.equal(idempConflictRes.ok, false);
  assert.equal(idempConflictRes.code, 'conflict', 'HTTP 409 idempotencyConflict must map to conflict');
});

test('ingest preserves leading slashes in page paths and redacts query and sensitive hash', async (t) => {
  const out = await temp(t);
  const raw = payload();
  const cases = [
    ['//', '//'],
    ['//orders/123?token=discard#details?view=wide', '//orders/123#details'],
    ['///orders/123#%61ccess_token=discard', '///orders/123'],
  ];
  raw.annotations = cases.map(([pagePath], index) => ({
    ...raw.annotations[0], id: 'path-' + index, pagePath, attachments: [],
  }));
  const result = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(raw));
  assert.equal(result.exit, 0, JSON.stringify(result.receipt));
  const stored = JSON.parse(await readFile(result.receipt.jsonPath, 'utf8'));
  assert.deepEqual(stored.annotations.map(({ pagePath }) => pagePath), cases.map(([, expected]) => expected));
});

function bootstrapFromHtml(html) {
  const script = /<script>(window\.__WF_BOOTSTRAP__ = [^\n]+)\n([\s\S]*?)<\/script>/.exec(html);
  assert.ok(script, 'inline bootstrap and overlay must be present');
  const window = {};
  runInNewContext(script[1] + '\n' + script[2], { window });
  return JSON.parse(JSON.stringify(window));
}

test('pack initializes standalone, host and candidate modes with no script or attribute breakout', async (t) => {
  const directory = await temp(t);
  const overlayPath = join(directory, 'overlay.js');
  const a = join(directory, 'a.html');
  const b = join(directory, 'b=part.html');
  const htmlA = '<!doctype html><html><head><title>A</title></head><body><input value="A &amp; B"></body></html>';
  await writeFile(overlayPath, 'window.probe = "</script><!--";');
  await writeFile(a, htmlA);
  await writeFile(b, '<!doctype html><p>candidate B</p>');
  const title = '测试 </script><!-- <img> & "';
  const out = join(directory, 'packed.html');

  const single = await packHtml({ input: a, out, title, revision: 'r1', overlayPath });
  const standalone = await readFile(out, 'utf8');
  assert.equal(single.mode, 'standalone');
  assert.equal(single.bytes, Buffer.byteLength(standalone));
  assert.match(standalone, /^<!doctype html>/i);
  assert.ok(standalone.includes('<input value="A &amp; B">'));
  assert.equal(standalone.match(/<\/script>/gi).length, 1);
  assert.ok(standalone.includes('<\\/script><\\!--'));
  assert.deepEqual(bootstrapFromHtml(standalone), {
    __WF_BOOTSTRAP__: { mode: 'standalone', source: 'offline-html', title, revision: 'r1' },
    probe: '</script><!--',
  });

  const compare = await packHtml({
    candidates: ['A:' + title + '=' + a, 'B:第二候选=' + b],
    selectionMode: 'multi', out, title, revision: 'r1', overlayPath,
  });
  assert.deepEqual(compare.candidates, ['A', 'B']);
  const hostHtml = await readFile(out, 'utf8');
  assert.match(hostHtml, /<div id="wf-compare-stage">/);
  const host = bootstrapFromHtml(hostHtml).__WF_BOOTSTRAP__;
  assert.deepEqual(host, {
    mode: 'compare-host', source: 'compare-shell', title, revision: 'r1',
    candidates: [{ id: 'A', label: title }, { id: 'B', label: '第二候选' }],
    selectionMode: 'multi', nonce: host.nonce,
  });
  assert.ok(host.nonce.length >= 16);
  const frames = [...hostHtml.matchAll(/<iframe class="wf-candidate-frame" data-candidate-id="([^"]+)" style="([^"]+)" srcdoc="([^"]+)"><\/iframe>/g)];
  assert.equal(frames.length, 2);
  for (const [index, [, id, style, srcdoc]] of frames.entries()) {
    const document = srcdoc.replace(/&quot;/g, '"').replace(/&gt;/g, '>')
      .replace(/&lt;/g, '<').replace(/&amp;/g, '&');
    assert.match(style, /position: fixed; inset: 0; width: 100vw; height: 100vh; border: 0/);
    assert.match(style, index === 0 ? /visibility: visible; pointer-events: auto; z-index: 1/
      : /visibility: hidden; pointer-events: none; z-index: 0/);
    assert.doesNotMatch(style, /display:\s*none/);
    assert.doesNotMatch(document, /https?:\/\/(?!127\.0\.0\.1:)/);
    assert.deepEqual(bootstrapFromHtml(document).__WF_BOOTSTRAP__, {
      mode: 'compare-frame', source: 'compare-shell', candidateId: id,
      candidateLabel: host.candidates[index].label, nonce: host.nonce,
    });
  }
  await assert.rejects(packHtml({ candidates: ['A:Only=' + a], out, overlayPath }), { code: 'invalidArguments' });
  await assert.rejects(packHtml({ input: join(directory, 'missing.html'), out, overlayPath }), { code: 'inputNotFound' });
});

test('pack rejects HTML that would swallow the injected script without replacing the output', async (t) => {
  const work = await temp(t);
  const input = join(work, 'input.html');
  const other = join(work, 'other.html');
  const out = join(work, 'packed.html');
  await writeFile(out, 'existing output');
  for (const tail of [
    '<!-- unfinished',
    '<style>p { color: red }',
    '<textarea>unfinished',
    '<title>unfinished',
    '<script>const html = "<style>";',
    '<script><!--<script></script>',
    '<iframe>unfinished',
    '<plaintext>unfinished',
    '<template><p>unfinished',
    '<p title="unfinished',
  ]) {
    await writeFile(input, '<!doctype html><p>Test</p>' + tail);
    const result = await runCli(['pack', '--input', input, '--out', out]);
    assert.equal(result.exit, 1, tail + ': ' + JSON.stringify(result.receipt));
    assert.equal(result.receipt.code, 'invalidHtmlInput');
    assert.equal(await readFile(out, 'utf8'), 'existing output');
  }
  await writeFile(other, '<p>valid fragment</p>');
  const comparison = await runCli(['pack', '--candidate', 'A:Valid=' + other, '--candidate',
    'B:Broken=' + input, '--out', out]);
  assert.equal(comparison.exit, 1, JSON.stringify(comparison.receipt));
  assert.equal(comparison.receipt.code, 'invalidHtmlInput');
  assert.equal(await readFile(out, 'utf8'), 'existing output');
});

test('extension export refreshes owned files, protects unrelated content and refuses unowned collisions', async (t) => {
  const directory = await temp(t);
  const sourceDir = join(directory, 'source');
  const overlayPath = join(directory, 'overlay.js');
  const out = join(directory, 'exported');
  const meta = '.wf-extension-meta.json';
  await mkdir(sourceDir);
  await writeFile(join(sourceDir, 'manifest.json'), '{"manifest_version":3}');
  await writeFile(join(sourceDir, 'popup.html'), '<button>开始批注</button>');
  await writeFile(overlayPath, '/* overlay A */');

  const first = await exportExtension({ out, sourceDir, overlayPath });
  assert.equal(first.out, out);
  assert.equal(await readFile(join(out, 'overlay.js'), 'utf8'), '/* overlay A */');
  const before = JSON.parse(await readFile(join(out, meta), 'utf8'));
  await writeFile(join(out, meta), JSON.stringify({ ...before, version: '0.0.1' }));
  await mkdir(join(out, 'also-mine'));
  await writeFile(join(out, 'also-mine', 'keep.txt'), '保持');
  await writeFile(join(out, 'notes.txt'), '保留原文');
  await writeFile(overlayPath, '/* overlay B */');
  await exportExtension({ out, sourceDir, overlayPath });
  assert.equal(await readFile(join(out, 'overlay.js'), 'utf8'), '/* overlay B */');
  assert.equal(await readFile(join(out, 'manifest.json'), 'utf8'), '{"manifest_version":3}');
  assert.equal(await readFile(join(out, 'notes.txt'), 'utf8'), '保留原文');
  assert.equal(await readFile(join(out, 'also-mine', 'keep.txt'), 'utf8'), '保持');
  const after = JSON.parse(await readFile(join(out, meta), 'utf8'));
  assert.equal(after.version, first.version);
  assert.ok(after.files.includes('overlay.js'));
  assert.ok(after.files.includes('manifest.json'));

  const mixed = join(directory, 'mixed');
  await mkdir(mixed);
  await writeFile(join(mixed, 'notes.txt'), '保留');
  await exportExtension({ out: mixed, sourceDir, overlayPath });
  assert.equal(await readFile(join(mixed, 'notes.txt'), 'utf8'), '保留');
  assert.equal(await readFile(join(mixed, 'overlay.js'), 'utf8'), '/* overlay B */');

  const foreign = join(directory, 'foreign');
  await mkdir(foreign);
  for (const collision of ['overlay.js', meta]) {
    const path = join(foreign, collision);
    await writeFile(path, 'foreign');
    await assert.rejects(exportExtension({ out: foreign, sourceDir, overlayPath }), { code: 'extensionOutputConflict' });
    assert.equal(await readFile(path, 'utf8'), 'foreign');
    assert.deepEqual(await readdir(foreign), [collision]);
    await rm(path);
  }
  assert.ok(!(await readdir(directory)).some((name) => name.endsWith('.tmp')));
});

test('manifest exposes five static host routes and grants only read-only command prefixes', async () => {
  const metadata = new URL('../.agents-plugin/', import.meta.url);
  const manifest = JSON.parse(await readFile(new URL('plugin.json', metadata), 'utf8'));
  assert.equal(manifest.schemaVersion, 4);
  assert.equal(manifest.name, 'web-feedback');
  assert.equal(manifest.kind ?? 'host', 'host');
  assert.deepEqual(new Set(manifest.platforms), new Set([
    'codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic',
  ]));
  const capabilities = new Set(manifest.requires.aw.capabilities);
  assert.ok(capabilities.has('aw.managed-commands.v3'));
  assert.ok(capabilities.has('aw.managed-commands-generic.v1'));
  assert.equal(manifest.command.sourceDir, './commands');
  assert.equal(manifest.command.mode, 'static');
  assert.equal(manifest.command.runtimeConfig, undefined);
  if (manifest.command.platforms !== undefined) {
    assert.deepEqual(new Set(manifest.command.platforms), new Set([
      'codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic',
    ]));
  }
  assert.equal(manifest.command.routes.fallback, undefined);
  assert.deepEqual(
    manifest.command.routes.subcommands.map(({ name, runner, entry, args }) => ({ name, runner, entry, args })),
    ['pack', 'overlay-path', 'receiver', 'ingest', 'extension'].map((name) =>
      ({ name, runner: 'node', entry: 'cli.mjs', args: [name] })),
  );
  const allowed = manifest.extensions.permissions.flatMap((rule) => rule.allow);
  assert.deepEqual(allowed, [
    { argsPrefix: ['overlay-path'] },
    { argsPrefix: ['receiver', 'status'] },
    { argsPrefix: ['receiver', 'wait'] },
  ]);
  const expectedTests = ['scripts/contract.test.mjs', 'scripts/overlay-core.test.mjs', 'scripts/receiver.test.mjs'];
  const agnosticUrl = new URL('test-platform-agnostic.json', metadata);
  if (manifest.scripts?.tests !== undefined || await pathExists(fileURLToPath(agnosticUrl))) {
    assert.deepEqual(manifest.scripts.tests.node, expectedTests.map((file) => './' + file));
    const platformAgnostic = JSON.parse(await readFile(agnosticUrl, 'utf8'));
    assert.deepEqual(platformAgnostic, expectedTests);
  }
  const sourceManifest = JSON.parse(await readFile(join(sourceRoot, '.agents-plugin', 'plugin.json'), 'utf8'));
  assert.deepEqual(sourceManifest.scripts?.node, {
    packageRoot: './overlay',
    build: { runner: 'node', path: './scripts/build-overlay.mjs' },
  });
});

test('checked-in and staged overlay.js are byte-for-byte identical to deterministic overlay bundle output', async () => {
  const overlayRoot = join(sourceRoot, 'overlay');
  const rebuilt = await bundleOverlay({ overlayRoot });
  const checkedIn = await readFile(join(sourceRoot, 'commands', 'assets', 'overlay.js'), 'utf8');
  assert.equal(checkedIn, rebuilt, 'AW_PLUGIN_SOURCE_ROOT/commands/assets/overlay.js is stale; run node plugins/web-feedback/overlay/build.mjs --write');
  const staged = await readFile(join(pluginRoot, 'commands', 'assets', 'overlay.js'), 'utf8');
  assert.equal(staged, rebuilt, 'staged commands/assets/overlay.js diverged from deterministic bundleOverlay() output');
});

test('overlay/build.mjs supports --help and prints actionable install guidance when esbuild is missing', async (t) => {
  const dir = await temp(t);
  const isolatedBuild = join(dir, 'build.mjs');
  await cp(join(sourceRoot, 'overlay', 'build.mjs'), isolatedBuild);

  const runBuild = (args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [isolatedBuild, ...args], {
      cwd: dir,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 10_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (exit) => resolve({ exit, stdout, stderr }));
  });

  const help = await runBuild(['--help']);
  assert.equal(help.exit, 0, help.stderr);
  assert.match(help.stdout, /--write/);

  const missing = await runBuild(['--out', join(dir, 'overlay.js')]);
  assert.notEqual(missing.exit, 0);
  assert.match(missing.stderr, /pnpm plugins:install -- --offline/);
  assert.match(missing.stderr, /--ignore-workspace --frozen-lockfile/);
});

test('browser-smoke defaults to all groups and selects repeated CSV groups once in registered order', () => {
  assert.deepEqual(smoke.parseSmokeCliArgs([]), { mode: 'run', groups: smoke.SMOKE_GROUPS });
  assert.deepEqual(smoke.parseSmokeCliArgs(['--list']), { mode: 'list', groups: smoke.SMOKE_GROUPS });
  assert.equal(smoke.parseSmokeCliArgs(['--help']).mode, 'help');
  assert.deepEqual(smoke.parseSmokeCliArgs([
    '--only', 'cdp-inputs,quick-choices', '--only=top-layer-single,cdp-inputs',
  ]), { mode: 'run', groups: ['quick-choices', 'top-layer-single', 'cdp-inputs'] });
});

test('browser-smoke rejects missing, empty and unknown groups or arguments before running', () => {
  for (const argv of [
    ['--only'], ['--only='], ['--only', '--list'], ['--only', 'quick-choices,'],
    ['--only=quick-choices,unknown'], ['--list', '--bad'], ['cdp-inputs'],
  ]) {
    assert.throws(() => smoke.parseSmokeCliArgs(argv), { exitCode: 2 }, JSON.stringify(argv));
  }
});

test('browser-smoke only waits for viewport commands and converts CLI dimensions to numbers', () => {
  assert.equal(smoke.parseViewportArgs(['open', 'viewport']), null);
  assert.equal(smoke.parseViewportArgs(['set', 'device', 'iPhone']), null);
  assert.equal(smoke.parseViewportArgs(['set', 'viewport', '390']), null);
  assert.equal(smoke.parseViewportArgs(['set', 'viewport', 'abc', '900']), null);
  assert.equal(smoke.parseViewportArgs(['set', 'viewport', '0', '900']), null);
  assert.deepEqual(smoke.parseViewportArgs(['set', 'viewport', '390', '844']), { width: 390, height: 844 });
});

test('browser-smoke waits for both viewport dimensions and two frames at the target size', async () => {
  const window = { innerWidth: 390, innerHeight: 900 };
  let frames = 0;
  const evaluate = async (js) => {
    const result = await runInNewContext(js, {
      window,
      requestAnimationFrame(callback) {
        if (window.innerHeight === 844) frames++;
        queueMicrotask(callback);
      },
    });
    window.innerHeight = 844;
    return result;
  };
  await smoke.waitForViewport(evaluate, 390, 844, { pollMs: 0 });
  assert.ok(frames >= 2);
});

test('browser-smoke reports target and last measured viewport when resize times out', async () => {
  const window = { innerWidth: 1280, innerHeight: 844 };
  await assert.rejects(smoke.waitForViewport(
    (js) => runInNewContext(js, { window, requestAnimationFrame: queueMicrotask }),
    390, 844, { timeoutMs: 0, pollMs: 0 },
  ), /390x844.*1280x844/);
});

test('browser-smoke session cleanup parses exact session names and avoids double-closing stopped sessions', () => {
  const { findLeakedSessions, parseActiveSessions, selectSessionsToClose } = smoke;
  const sessions = ['wf-smoke-abc-quick', 'wf-smoke-abc-layer', 'wf-smoke-abc-layer-compare'];
  const plainActive = parseActiveSessions('Active sessions:\n  wf-smoke-abc-layer-compare\n');
  assert.deepEqual([...plainActive], ['wf-smoke-abc-layer-compare']);

  const jsonStringActive = parseActiveSessions(JSON.stringify({
    success: true,
    data: { sessions: ['wf-smoke-abc-layer-compare'] },
  }));
  assert.deepEqual([...jsonStringActive], ['wf-smoke-abc-layer-compare']);

  const jsonObjectActive = parseActiveSessions(JSON.stringify({
    success: true,
    data: {
      sessions: [
        { session: 'wf-smoke-abc-layer-compare', active: true },
        { session: 'wf-smoke-abc-layer', active: false },
      ],
    },
  }));
  assert.deepEqual([...jsonObjectActive], ['wf-smoke-abc-layer-compare']);
  assert.equal(parseActiveSessions('No active sessions\n').size, 0);

  // Prefix session name "layer" must NOT match "layer-compare" during cleanup or leak reporting.
  assert.deepEqual(
    selectSessionsToClose(sessions, new Set(), plainActive),
    ['wf-smoke-abc-layer-compare'],
  );
  assert.deepEqual(findLeakedSessions(sessions, plainActive), ['wf-smoke-abc-layer-compare']);

  // Already-closed sessions still tearing down asynchronously must NOT be closed a second time,
  // while remaining visible to the final leak check until their daemon exits.
  const tearingDown = new Set(['wf-smoke-abc-quick', 'wf-smoke-abc-layer-compare']);
  const closed = new Set(['wf-smoke-abc-quick']);
  assert.deepEqual(
    selectSessionsToClose(sessions, closed, tearingDown),
    ['wf-smoke-abc-layer-compare'],
  );
  assert.deepEqual(
    findLeakedSessions(sessions, tearingDown),
    ['wf-smoke-abc-quick', 'wf-smoke-abc-layer-compare'],
  );

  // Fallback when session list fails: close only sessions not already explicitly closed.
  assert.deepEqual(
    selectSessionsToClose(sessions, closed, null),
    ['wf-smoke-abc-layer', 'wf-smoke-abc-layer-compare'],
  );
});

test('independent ingest processes share immutable batch numbers and a persistent key index', async (t) => {
  const out = await temp(t);
  const original = payload();
  const conflict = { ...original, summaryNote: '冲突内容' };
  const input = [original, original, conflict, ...Array.from({ length: 4 }, (_, index) => ({
    ...original,
    idempotencyKey: 'b45553cb-5f28-4d0f-80a9-23d7b1e7af0' + index,
    summaryNote: '第 ' + index + ' 批',
  }))];
  const results = await Promise.all(input.map((raw) =>
    runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(raw))));
  const successful = results.filter(({ exit }) => exit === 0);
  const fresh = successful.filter(({ receipt }) => !receipt.deduplicated);
  assert.equal(fresh.length, 5);
  assert.equal(new Set(fresh.map(({ receipt }) => receipt.batchId)).size, 5);
  for (const { receipt } of fresh) {
    const raw = JSON.parse(await readFile(receipt.jsonPath, 'utf8'));
    assert.equal(raw.batchId, receipt.batchId);
    if (process.platform !== 'win32') {
      for (const path of [receipt.jsonPath, receipt.markdownPath, join(out, raw.annotations[0].attachments[0].relPath)]) {
        assert.equal((await stat(path)).mode & 0o222, 0);
      }
    }
  }
  assert.ok(results.some(({ exit, receipt }) => exit === 1 && receipt.code === 'idempotencyConflict'));
  assert.equal((await readdir(join(out, 'batches'))).length, 10);
  assert.equal((await readdir(join(out, 'attachments'))).length, 5);
  assert.ok((await readdir(join(out, 'batches'))).every((path) => /^batch-\d+\.(json|md)$/.test(path)));
});

test('feedback validation preserves the four target shapes and rejects invalid candidate references', async (t) => {
  const out = await temp(t);
  const raw = payload();
  raw.source = 'compare-shell';
  raw.candidates = [{ id: 'A', label: '初稿' }, { id: 'B', label: '改稿' }];
  raw.preference = { status: 'preferred', mode: 'multi', candidateIds: ['B', 'A'] };
  const bounds = { x: 3, y: 4, w: 120, h: 30 };
  const targets = [
    { kind: 'page', precision: 'page' },
    { kind: 'area', precision: 'area', rect: bounds, scroll: { x: 0, y: 900 } },
    { kind: 'text', precision: 'text', quote: '保留选文', prefix: '上文', suffix: '下文',
      containerLabel: '表格', sourceRef: null, rect: bounds },
    { kind: 'element', precision: 'region-fallback', tag: 'canvas', role: '', text: '',
      containerLabel: null, sourceRef: 'chart', stableId: 'sales', selectorHint: '#sales',
      rect: bounds, point: { x: 10, y: 20 }, depthAdjusted: 0 },
  ];
  const [example] = raw.annotations;
  raw.annotations = targets.map((target, index) => ({
    ...example, id: 'annotation-' + index, candidateId: 'B', target, attachments: [],
  }));
  const send = (value) => runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(value));
  const missing = await send({ ...raw, preference: { ...raw.preference, candidateIds: ['C'] } });
  assert.equal(missing.exit, 2);
  assert.equal(missing.receipt.code, 'invalidPayload');
  await assert.rejects(readdir(join(out, 'batches')), { code: 'ENOENT' });

  const valid = await send(raw);
  assert.equal(valid.exit, 0, JSON.stringify(valid.receipt));
  const stored = JSON.parse(await readFile(valid.receipt.jsonPath, 'utf8'));
  assert.deepEqual(stored.annotations.map(({ target }) => target), targets);
  assert.deepEqual(stored.preference, raw.preference);
  assert.deepEqual(stored.candidates, raw.candidates);
});

test('CLI resolves real pack, overlay and extension assets from its command bundle', async (t) => {
  const directory = await temp(t);
  const commandDir = join(directory, 'command-bundle');
  await cp(new URL('../commands/', import.meta.url), commandDir, { recursive: true });
  const overlay = join(commandDir, 'assets', 'overlay.js');
  const manifest = join(commandDir, 'extension', 'manifest.json');
  const entry = join(commandDir, 'cli.mjs');

  assert.equal((await stat(overlay)).isFile(), true);
  assert.equal((await stat(manifest)).isFile(), true);

  const path = await runCli(['overlay-path'], undefined, entry);
  assert.equal(path.exit, 0, JSON.stringify(path.receipt));
  assert.equal(path.receipt.path, overlay);
  const input = join(directory, 'input.html');
  const packed = join(directory, 'packed.html');
  await writeFile(input, '<!doctype html><title>网页</title><p>页面内容</p>');
  const pack = await runCli(['pack', '--input', input, '--out', packed], undefined, entry);
  assert.equal(pack.exit, 0, JSON.stringify(pack.receipt));
  assert.equal(pack.receipt.mode, 'standalone');
  const packedHtml = await readFile(packed, 'utf8');
  assert.equal(pack.receipt.bytes, Buffer.byteLength(packedHtml));
  assert.ok(packedHtml.includes('<p>页面内容</p>'));

  const exported = join(directory, 'chrome');
  const result = await runCli(['extension', 'export', '--out', exported], undefined, entry);
  assert.equal(result.exit, 0, JSON.stringify(result.receipt));
  assert.deepEqual(await readFile(join(exported, 'overlay.js')), await readFile(overlay));
  assert.deepEqual(await readFile(join(exported, 'manifest.json')), await readFile(manifest));
});

test('plugin asset closure, Skill contract, default pack and extension export are complete and self-contained', async (t) => {
  const overlayPath = join(pluginRoot, 'commands', 'assets', 'overlay.js');
  const extDir = join(pluginRoot, 'commands', 'extension');
  const skillDir = join(pluginRoot, 'skills', 'web-feedback');

  // Static contract exception: shipped web-feedback SKILL.md must bind all five managed subcommands via {{aw.command}} and link its runtime schema reference; behavior test is not suitable because template binding coverage in model-consumed Skill markdown is not verified by invoking the command CLI alone.
  const skillMd = await readFile(join(skillDir, 'SKILL.md'), 'utf8');
  for (const subcommand of ['pack', 'overlay-path', 'receiver', 'ingest', 'extension']) {
    assert.ok(skillMd.includes(`{{aw.command}} ${subcommand}`), `SKILL.md must invoke {{aw.command}} ${subcommand}`);
  }
  assert.ok(skillMd.includes('references/runtime-and-schema.md'));

  const openaiYaml = await readFile(join(skillDir, 'agents', 'openai.yaml'), 'utf8');
  assert.match(openaiYaml, /display_name:\s*"Web Feedback"/);
  assert.match(openaiYaml, /allow_implicit_invocation:\s*true/);

  assert.equal((await stat(join(skillDir, 'references', 'runtime-and-schema.md'))).isFile(), true);

  // Real default-path packHtml (single + multi-candidate) with script/comment breakout input and zero external URLs.
  const directory = await temp(t);
  const candA = join(directory, 'a.html');
  const candB = join(directory, 'b.html');
  await writeFile(candA, '<!doctype html><html><head><title>A</title></head><body><h1>方案A</h1>'
    + '<p title="<!--">普通内容</p><!-- 正常注释 --!><svg><title/></svg>'
    + '<script>const x="<\\/script><!--";</script><textarea><!--</textarea></body></html>');
  await writeFile(candB, '<!doctype html><html><head><title>B</title></head><body><h1>方案B</h1><p>独立候选</p></body></html>');

  const singleOut = join(directory, 'single.html');
  const singleRes = await packHtml({ input: candA, out: singleOut, title: '单页 </script><!--', revision: 'r1' });
  assert.equal(singleRes.mode, 'standalone');
  const singleHtml = await readFile(singleOut, 'utf8');
  assert.doesNotMatch(singleHtml, /https?:\/\/(?!127\.0\.0\.1(?::|\b)|www\.w3\.org\/2000\/svg\b)/);
  assert.ok(singleHtml.includes('<\\/script><\\!--'));

  const compareOut = join(directory, 'compare.html');
  const compareRes = await packHtml({
    candidates: [`A:方案 A=${candA}`, `B:方案 B=${candB}`],
    selectionMode: 'multi',
    revision: 'r1',
    title: '对比页 </script><!--',
    out: compareOut,
  });
  assert.equal(compareRes.mode, 'compare');
  assert.deepEqual(compareRes.candidates, ['A', 'B']);
  const compareHtml = await readFile(compareOut, 'utf8');
  assert.doesNotMatch(compareHtml, /https?:\/\/(?!127\.0\.0\.1(?::|\b)|www\.w3\.org\/2000\/svg\b)/);
  assert.ok(compareHtml.includes('<div id="wf-compare-stage">'));
  assert.equal((compareHtml.match(/class="wf-candidate-frame"/g) ?? []).length, 2);

  // Real default-path extension export preserves foreign files on refresh.
  const extOut = join(directory, 'exported-ext');
  const firstExport = await exportExtension({ out: extOut });
  assert.deepEqual(firstExport.files, ['background.js', 'manifest.json', 'overlay.js', 'popup.html', 'popup.js']);
  const extManifest = JSON.parse(await readFile(join(extOut, 'manifest.json'), 'utf8'));
  assert.equal(extManifest.manifest_version, 3);
  assert.equal(extManifest.action?.default_popup, 'popup.html');
  assert.equal(extManifest.background?.service_worker, 'background.js');
  assert.deepEqual(new Set(extManifest.permissions), new Set(['activeTab', 'scripting', 'storage']));
  assert.deepEqual(extManifest.host_permissions, ['http://127.0.0.1/*']);
  assert.deepEqual(await readFile(join(extOut, 'overlay.js')), await readFile(overlayPath));
  assert.deepEqual(await readFile(join(extOut, 'background.js')), await readFile(join(extDir, 'background.js')));
  await writeFile(join(extOut, 'user-custom.txt'), 'keep-me');
  await exportExtension({ out: extOut });
  assert.equal(await readFile(join(extOut, 'user-custom.txt'), 'utf8'), 'keep-me');
});

async function pathExists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function resolveBuiltCliArtifacts() {
  const candidates = [
    fileURLToPath(new URL('../../../packages/cli', import.meta.url)),
  ];
  for (const arg of process.execArgv) {
    if (!arg.startsWith('file://')) continue;
    try {
      const filePath = fileURLToPath(arg);
      if (filePath.includes(`${join('packages', 'cli', 'dist', 'scripts')}`)) {
        candidates.push(resolve(dirname(filePath), '..', '..'));
      }
    } catch {
      // Ignore non-file URLs in execArgv.
    }
  }
  for (const cliPkgDir of candidates) {
    const cliEntry = join(cliPkgDir, 'dist', 'index.js');
    if (await pathExists(cliEntry)) return cliEntry;
  }
  return null;
}

async function dirExists(filePath) {
  try {
    return (await stat(filePath)).isDirectory();
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
    throw error;
  }
}

function isAbsoluteStoreDir(value, pathApi = process.platform === 'win32' ? win32Path : posixPath) {
  if (typeof value !== 'string' || !value.trim()) return false;
  if (pathApi === win32Path) {
    return /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/u.test(value);
  }
  return pathApi.isAbsolute(value);
}

function parsePnpmModulesStoreDir(raw, pathApi = process.platform === 'win32' ? win32Path : posixPath) {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.storeDir === 'string') {
      const candidate = parsed.storeDir.trim();
      return isAbsoluteStoreDir(candidate, pathApi) ? candidate : null;
    }
  } catch {
    // Fall through to line-oriented YAML parsing.
  }
  for (const line of raw.split(/\r?\n/u)) {
    const match = /^\s*storeDir:\s*(.+?)\s*$/u.exec(line);
    if (!match) continue;
    let candidate = match[1].trim();
    if (candidate.startsWith('"') && candidate.endsWith('"') && candidate.length >= 2) {
      try {
        candidate = JSON.parse(candidate);
      } catch {
        return null;
      }
    } else if (candidate.startsWith("'") && candidate.endsWith("'") && candidate.length >= 2) {
      candidate = candidate.slice(1, -1).replace(/''/gu, "'");
    }
    candidate = candidate.trim();
    return isAbsoluteStoreDir(candidate, pathApi) ? candidate : null;
  }
  return null;
}

async function readPnpmModulesStoreDir(modulesYamlPath) {
  try {
    const raw = await readFile(modulesYamlPath, 'utf8');
    const storeDir = parsePnpmModulesStoreDir(raw);
    if (storeDir && await dirExists(storeDir)) return storeDir;
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
  }
  return null;
}

function runAwCli(cliEntry, args, { env, cwd, stdin, timeout = 30_000 } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [cliEntry, ...args], {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', rejectRun);
    child.on('close', (exit, signal) => {
      resolveRun({ exit, signal, timeoutMs: timeout, stdout, stderr });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(stdin);
  });
}

function formatAwCliFailure(label, res) {
  return [
    `${label} failed (exit=${res.exit}, signal=${res.signal ?? 'none'}, timeoutMs=${res.timeoutMs})`,
    res.stdout.trim() ? `stdout:\n${res.stdout.trim()}` : '',
    res.stderr.trim() ? `stderr:\n${res.stderr.trim()}` : '',
  ].filter(Boolean).join('\n');
}

async function waitForProcessExit(pid) {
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
  assert.fail(`receiver pid ${pid} did not exit cleanly`);
}

async function resolvePnpmStoreDir({
  env = process.env,
  pluginRootDir = pluginRoot,
  sourceRootDir = sourceRoot,
  cliEntry = null,
} = {}) {
  const configured = env.npm_config_store_dir?.trim() || env.NPM_CONFIG_STORE_DIR?.trim();
  if (configured && await dirExists(configured)) return configured;

  const manifestCandidates = [];
  if (pluginRootDir) {
    manifestCandidates.push(join(pluginRootDir, 'overlay', 'node_modules', '.modules.yaml'));
  }
  if (sourceRootDir) {
    manifestCandidates.push(
      join(sourceRootDir, 'overlay', 'node_modules', '.modules.yaml'),
      join(resolve(sourceRootDir, '..', '..'), 'node_modules', '.modules.yaml'),
    );
  }
  if (cliEntry) {
    manifestCandidates.push(join(resolve(dirname(cliEntry), '..', '..', '..'), 'node_modules', '.modules.yaml'));
  }
  for (const manifestPath of new Set(manifestCandidates)) {
    const storeDir = await readPnpmModulesStoreDir(manifestPath);
    if (storeDir) return storeDir;
  }

  const inheritedPnpm = env.npm_config_user_agent?.startsWith('pnpm/') && env.npm_execpath?.trim()
    ? resolve(env.npm_execpath.trim())
    : null;
  const result = await new Promise((resolveRun) => {
    const child = inheritedPnpm
      ? spawn(process.execPath, [inheritedPnpm, 'store', 'path'], { env, stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000 })
      : spawn('pnpm', ['store', 'path'], { env, stdio: ['ignore', 'pipe', 'ignore'], shell: process.platform === 'win32', timeout: 10_000 });
    let stdout = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.on('error', () => resolveRun(null));
    child.on('close', (code) => resolveRun(code === 0 ? stdout.trim() : null));
  });
  if (result && await dirExists(result)) return result;
  return null;
}

test('resolvePnpmStoreDir reads .modules.yaml under isolated HOME and runAwCli preserves timeout diagnostics', async (t) => {
  assert.equal(parsePnpmModulesStoreDir('{"storeDir":"/tmp/pnpm/v10"}', posixPath), '/tmp/pnpm/v10');
  assert.equal(parsePnpmModulesStoreDir('layoutVersion: 5\nstoreDir: /var/pnpm/v10\n', posixPath), '/var/pnpm/v10');
  assert.equal(parsePnpmModulesStoreDir("storeDir: '/opt/o''b/store'\n", posixPath), "/opt/o'b/store");
  assert.equal(parsePnpmModulesStoreDir('storeDir: "C:\\\\pnpm\\\\v10"\n', win32Path), 'C:\\pnpm\\v10');
  assert.equal(parsePnpmModulesStoreDir('storeDir: "\\\\server\\share\\store"\n', win32Path), null);
  assert.equal(parsePnpmModulesStoreDir('storeDir: "\\\\\\\\server\\\\share\\\\store"\n', win32Path), '\\\\server\\share\\store');
  assert.equal(parsePnpmModulesStoreDir('storeDir: relative/store\n', posixPath), null);
  assert.equal(parsePnpmModulesStoreDir('storeDir: C:relative\\store\n', win32Path), null);
  assert.equal(parsePnpmModulesStoreDir('storeDir: \\root-relative\\store\n', win32Path), null);

  const root = await temp(t);
  const isolatedHome = join(root, 'empty-home');
  const fakeBundleRoot = join(root, 'staged-bundle');
  const fakeRepo = join(root, 'repo');
  const fakeSourceRoot = join(fakeRepo, 'plugins', 'web-feedback');
  const bundleOverlayStore = join(root, 'bundle-overlay-store');
  const overlayStore = join(root, 'overlay-store');
  const repoStore = join(root, 'repo-store');
  await Promise.all([
    mkdir(isolatedHome, { recursive: true }),
    mkdir(join(fakeBundleRoot, 'overlay', 'node_modules'), { recursive: true }),
    mkdir(join(fakeSourceRoot, 'overlay', 'node_modules'), { recursive: true }),
    mkdir(join(fakeRepo, 'node_modules'), { recursive: true }),
    mkdir(bundleOverlayStore, { recursive: true }),
    mkdir(overlayStore, { recursive: true }),
    mkdir(repoStore, { recursive: true }),
  ]);
  await writeFile(join(fakeRepo, 'node_modules', '.modules.yaml'), JSON.stringify({ storeDir: repoStore }));
  const isolatedEnv = { PATH: process.env.PATH ?? '', HOME: isolatedHome, USERPROFILE: isolatedHome };

  // Without any overlay/.modules.yaml, falls back to repo root .modules.yaml even under isolated HOME.
  assert.equal(
    await resolvePnpmStoreDir({ env: isolatedEnv, pluginRootDir: fakeBundleRoot, sourceRootDir: fakeSourceRoot }),
    repoStore,
  );

  // When source overlay/.modules.yaml exists (and staged bundle does not), prefers it over repo root.
  await writeFile(join(fakeSourceRoot, 'overlay', 'node_modules', '.modules.yaml'), `storeDir: ${JSON.stringify(overlayStore)}\n`);
  assert.equal(
    await resolvePnpmStoreDir({ env: isolatedEnv, pluginRootDir: fakeBundleRoot, sourceRootDir: fakeSourceRoot }),
    overlayStore,
  );

  // When staged bundle overlay/.modules.yaml exists (e.g. Windows CI where staging ran on C: while repo is on D:),
  // prefers the staged bundle's store over both source overlay and repo root.
  await writeFile(join(fakeBundleRoot, 'overlay', 'node_modules', '.modules.yaml'), `storeDir: ${JSON.stringify(bundleOverlayStore)}\n`);
  assert.equal(
    await resolvePnpmStoreDir({ env: isolatedEnv, pluginRootDir: fakeBundleRoot, sourceRootDir: fakeSourceRoot }),
    bundleOverlayStore,
  );

  // Also covers CI layout where sourceRoot/overlay/node_modules/.modules.yaml is absent while repo root has a different store.
  await rm(join(fakeSourceRoot, 'overlay', 'node_modules', '.modules.yaml'));
  assert.equal(
    await resolvePnpmStoreDir({ env: isolatedEnv, pluginRootDir: fakeBundleRoot, sourceRootDir: fakeSourceRoot }),
    bundleOverlayStore,
  );

  // Timeout termination preserves signal and timeoutMs in diagnostics instead of opaque null !== 0.
  const timedOut = await runAwCli('-e', ['setTimeout(() => {}, 10_000)'], { timeout: 100 });
  assert.equal(timedOut.exit, null);
  assert.ok(timedOut.signal, 'expected signal when child exceeds timeout');
  const message = formatAwCliFailure('dev catalog build', timedOut);
  assert.match(message, /dev catalog build failed \(exit=null, signal=(?!none\b)\S+, timeoutMs=100\)/u);
});

test('built aw CLI installs web-feedback on generic + native targets and runs all 5 command groups in isolated AW_HOME', { timeout: 90_000 }, async (t) => {
  const cliEntry = await resolveBuiltCliArtifacts();
  if (!cliEntry) {
    t.skip('built packages/cli/dist/index.js is not available in this standalone environment');
    return;
  }

  const root = await temp(t);
  const awHome = join(root, 'aw-home');
  const home = join(root, 'home');
  const xdgConfig = join(root, 'xdg-config');
  const xdgCache = join(root, 'xdg-cache');
  const xdgState = join(root, 'xdg-state');
  const xdgData = join(root, 'xdg-data');
  const binDir = join(root, 'bin');
  const workDir = join(root, 'work');
  await Promise.all([
    mkdir(awHome, { recursive: true }),
    mkdir(home, { recursive: true }),
    mkdir(xdgConfig, { recursive: true }),
    mkdir(xdgCache, { recursive: true }),
    mkdir(xdgState, { recursive: true }),
    mkdir(xdgData, { recursive: true }),
    mkdir(binDir, { recursive: true }),
    mkdir(workDir, { recursive: true }),
  ]);

  const useNativeOpencode = process.platform !== 'win32';
  if (useNativeOpencode) {
    const opencodeShim = join(binDir, 'opencode');
    await writeFile(opencodeShim, '#!/bin/sh\necho "opencode 2.2.6"\n');
    await chmod(opencodeShim, 0o755);
  }

  const pnpmStoreDir = await resolvePnpmStoreDir({ pluginRootDir: pluginRoot, sourceRootDir: sourceRoot, cliEntry });
  if (process.env.AW_PLUGIN_SOURCE_ROOT) {
    assert.ok(pnpmStoreDir, 'expected offline pnpm store under managed plugin tests');
  }
  const sep = process.platform === 'win32' ? ';' : ':';
  const env = {
    ...process.env,
    AW_HOME: awHome,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    XDG_STATE_HOME: xdgState,
    XDG_DATA_HOME: xdgData,
    CODEX_HOME: join(root, 'codex-home'),
    CLAUDE_CONFIG_DIR: join(root, 'claude-home'),
    PATH: `${binDir}${sep}${process.env.PATH ?? ''}`,
    ...(pnpmStoreDir ? {
      npm_config_store_dir: pnpmStoreDir,
      npm_config_offline: 'true',
      COREPACK_ENABLE_NETWORK: '0',
      HTTP_PROXY: 'http://127.0.0.1:1',
      HTTPS_PROXY: 'http://127.0.0.1:1',
      ALL_PROXY: 'http://127.0.0.1:1',
    } : {}),
  };

  const aw = (args, stdin, options) => runAwCli(cliEntry, args, { env, cwd: workDir, stdin, ...options });

  const workspace = join(root, 'workspace');
  await mkdir(workspace);
  const createRes = await aw(['dev', 'catalog', 'create', '--workspace-root', workspace, '--owner-name', 'Test', '--json']);
  assert.equal(createRes.exit, 0, formatAwCliFailure('dev catalog create', createRes));

  // Copy authoring inputs only. The staged bundle already has a Skill receipt that catalog build regenerates.
  const pluginDir = join(workspace, 'plugins', 'web-feedback');
  for (const input of [
    '.agents-plugin/plugin.json',
    '.agents-plugin/i18n',
    'commands',
    'skills',
    'README.md',
    'overlay',
    'scripts/build-overlay.mjs',
  ]) {
    await cp(join(sourceRoot, input), join(pluginDir, input), {
      recursive: true,
      filter: (source) => {
        const name = basename(source);
        return name !== 'aw-plugin-requirements.json' && name !== 'node_modules';
      },
    });
  }
  const localCatalog = join(workspace, 'local-catalog');
  const buildRes = await aw(['dev', 'catalog', 'build', '--workspace-root', workspace, '--out', localCatalog, '--json'], undefined, { timeout: 60_000 });
  assert.equal(buildRes.exit, 0, formatAwCliFailure('dev catalog build', buildRes));
  const catalog = JSON.parse(await readFile(join(localCatalog, 'catalog-manifest.json'), 'utf8'));
  assert.deepEqual(catalog.entries.map((entry) => entry.name), ['web-feedback']);

  const addRes = await aw(['source', 'add', 'wf-local', '--path', localCatalog, '--no-auto-check', '--json']);
  assert.equal(addRes.exit, 0, formatAwCliFailure('source add', addRes));

  const syncRes = await aw(['source', 'sync', 'wf-local', '--yes', '--json']);
  assert.equal(syncRes.exit, 0, formatAwCliFailure('source sync', syncRes));

  const targets = useNativeOpencode ? ['generic', 'opencode'] : ['generic'];
  const targetSetRes = await aw(['target', 'set', ...targets, '--context', 'user', '--json']);
  assert.equal(targetSetRes.exit, 0, formatAwCliFailure('target set', targetSetRes));

  const targetArgs = targets.flatMap((target) => ['--target', target]);
  const installRes = await aw([
    'plugin', 'install', 'wf-local/web-feedback',
    '--scope', 'user', '--context', 'user', ...targetArgs, '--yes', '--json',
  ]);
  assert.equal(installRes.exit, 0, formatAwCliFailure('plugin install', installRes));
  const installReceipt = JSON.parse(installRes.stdout);
  assert.equal(installReceipt.status, 'success', installRes.stdout);
  assert.ok(installReceipt.data.commandResults.some((item) => item.selector === 'wf-local/web-feedback' && item.state === 'completed'));

  // Verify generic installed SKILL.md expanded {{aw.command}} and skipped managed permissions.
  const genericSkill = await readFile(join(home, '.agents', 'skills', 'web-feedback', 'SKILL.md'), 'utf8');
  assert.ok(genericSkill.includes('aw command run wf-local/web-feedback --'));
  assert.ok(!genericSkill.includes('{{aw.command}}'));
  assert.equal(await pathExists(join(awHome, 'platforms', 'generic', 'permission-ownership')), false);

  // Verify Native (opencode) installed SKILL.md and projected only read-only allow permissions.
  if (useNativeOpencode) {
    const opencodeSkill = await readFile(
      join(xdgConfig, 'opencode', 'plugins', 'aw-wf-local-web-feedback', 'skills', 'web-feedback', 'SKILL.md'),
      'utf8',
    );
    assert.ok(opencodeSkill.includes('aw command run wf-local/web-feedback --'));
    assert.ok(!opencodeSkill.includes('{{aw.command}}'));
    const opencodeConfig = JSON.parse(await readFile(join(xdgConfig, 'opencode', 'opencode.json'), 'utf8'));
    const resources = opencodeConfig.permissions
      .filter((rule) => rule.action === 'shell' && rule.effect === 'allow')
      .map((rule) => rule.resource)
      .sort();
    assert.deepEqual(resources, [
      'aw command run wf-local/web-feedback -- overlay-path *',
      'aw command run wf-local/web-feedback -- receiver status *',
      'aw command run wf-local/web-feedback -- receiver wait *',
    ]);
  }

  // Run all 5 managed subcommand groups via real `aw command run wf-local/web-feedback --`.
  const runCmd = async (subArgs, stdin) => {
    const res = await aw(['command', 'run', 'wf-local/web-feedback', '--', ...subArgs], stdin);
    assert.ok(res.stdout, `missing stdout for ${subArgs.join(' ')}: ${res.stderr}`);
    return { exit: res.exit, receipt: JSON.parse(res.stdout), stderr: res.stderr };
  };

  // 1. overlay-path
  const overlayRes = await runCmd(['overlay-path', '--json']);
  assert.equal(overlayRes.exit, 0, JSON.stringify(overlayRes));
  assert.equal(overlayRes.receipt.ok, true);
  assert.ok(overlayRes.receipt.path.startsWith(join(awHome, 'commands', 'packages')));
  assert.equal((await stat(overlayRes.receipt.path)).isFile(), true);
  const expectedOverlay = await readFile(join(pluginRoot, 'commands', 'assets', 'overlay.js'));
  assert.ok(expectedOverlay.equals(await readFile(overlayRes.receipt.path)), 'installed overlay must match the plugin under test');

  // 2. pack (multi-candidate compare shell)
  const candA = join(workDir, 'a.html');
  const candB = join(workDir, 'b.html');
  const compareOut = join(workDir, 'compare.html');
  await writeFile(candA, '<!doctype html><html><body><h1>方案A</h1></body></html>');
  await writeFile(candB, '<!doctype html><html><body><h1>方案B</h1></body></html>');
  const packRes = await runCmd([
    'pack',
    '--candidate', `A:方案 A=${candA}`,
    '--candidate', `B:方案 B=${candB}`,
    '--selection-mode', 'multi',
    '--revision', 'r1',
    '--title', '安装闭环',
    '--out', compareOut,
    '--json',
  ]);
  assert.equal(packRes.exit, 0, JSON.stringify(packRes));
  assert.equal(packRes.receipt.mode, 'compare');
  assert.deepEqual(packRes.receipt.candidates, ['A', 'B']);
  assert.equal((await stat(compareOut)).isFile(), true);

  // 3. receiver start / status / extend / stop
  const fbOut = join(workDir, 'feedback');
  let receiverPid;
  try {
    const startRes = await runCmd(['receiver', 'start', '--out', fbOut, '--ttl-minutes', '1', '--json']);
    assert.equal(startRes.exit, 0, JSON.stringify(startRes));
    assert.match(startRes.receipt.pairCode, /^http:\/\/127\.0\.0\.1:\d+#[0-9a-f]{64}$/);
    const sessionFile = JSON.parse(await readFile(join(fbOut, 'session.json'), 'utf8'));
    receiverPid = sessionFile.pid;

    const statusRes = await runCmd(['receiver', 'status', '--out', fbOut, '--json']);
    assert.equal(statusRes.exit, 0, JSON.stringify(statusRes));
    assert.equal(statusRes.receipt.state, 'running');

    const extendRes = await runCmd(['receiver', 'extend', '--out', fbOut, '--minutes', '1', '--json']);
    assert.equal(extendRes.exit, 0, JSON.stringify(extendRes));
    assert.ok(Date.parse(extendRes.receipt.expiresAt) > Date.parse(statusRes.receipt.expiresAt));

    const stopRes = await runCmd(['receiver', 'stop', '--out', fbOut, '--json']);
    assert.equal(stopRes.exit, 0, JSON.stringify(stopRes));
    assert.equal(stopRes.receipt.state, 'stopped');
    assert.equal(stopRes.receipt.reason, 'user-stop');
    await waitForProcessExit(receiverPid);
    receiverPid = undefined;
  } finally {
    if (receiverPid !== undefined) {
      await aw(['command', 'run', 'wf-local/web-feedback', '--', 'receiver', 'stop', '--out', fbOut, '--json']);
      await waitForProcessExit(receiverPid);
    }
  }

  // 4. ingest
  const ingestRes = await runCmd(['ingest', '--out', fbOut, '--stdin', '--json'], JSON.stringify(payload()));
  assert.equal(ingestRes.exit, 0, JSON.stringify(ingestRes));
  assert.equal(ingestRes.receipt.batchId, 'batch-001');
  assert.equal(ingestRes.receipt.annotationCount, 1);
  assert.equal(ingestRes.receipt.attachmentCount, 1);
  const mdText = await readFile(ingestRes.receipt.markdownPath, 'utf8');
  assert.doesNotMatch(mdText, /data:image\/|iVBORw0KGgo=/);

  // 5. extension export
  const extDir = join(workDir, 'ext');
  const extRes = await runCmd(['extension', 'export', '--out', extDir, '--json']);
  assert.equal(extRes.exit, 0, JSON.stringify(extRes));
  assert.deepEqual(extRes.receipt.files, ['background.js', 'manifest.json', 'overlay.js', 'popup.html', 'popup.js']);
  assert.equal((await stat(join(extDir, '.wf-extension-meta.json'))).isFile(), true);
});

test('cli --help/-h describes usage, options, examples and exit codes without side effects', async () => {
  function runRaw(args) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf8').on('data', (data) => { stdout += data; });
      child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
      child.on('error', reject);
      child.on('close', (exit) => resolve({ exit, stdout, stderr }));
    });
  }

  const topText = await runRaw(['--help']);
  assert.equal(topText.exit, 0, topText.stderr);
  assert.equal(topText.stderr, '');
  assert.match(topText.stdout, /pack/);
  assert.match(topText.stdout, /overlay-path/);
  assert.match(topText.stdout, /receiver/);
  assert.match(topText.stdout, /ingest/);
  assert.match(topText.stdout, /extension/);
  assert.match(topText.stdout, /退出码|exit/i);

  const topJson = await runRaw(['--json', '-h']);
  assert.equal(topJson.exit, 0, topJson.stderr);
  const topData = JSON.parse(topJson.stdout);
  assert.equal(topData.ok, true);
  assert.equal(topData.topic, 'overview');
  assert.ok(Array.isArray(topData.routes) && topData.routes.length >= 5);

  const receiverJsonHelp = await runRaw(['receiver', '--json', '--help']);
  assert.equal(receiverJsonHelp.exit, 0, receiverJsonHelp.stderr);
  assert.equal(JSON.parse(receiverJsonHelp.stdout).topic, 'receiver');

  const packHelp = await runRaw(['pack', '--help', '--json']);
  assert.equal(packHelp.exit, 0, packHelp.stderr);
  const packData = JSON.parse(packHelp.stdout);
  assert.equal(packData.ok, true);
  assert.equal(packData.topic, 'pack');
  assert.match(packData.usage, /--candidate/);
  assert.match(JSON.stringify(packData), /single/);

  const receiverHelp = await runRaw(['receiver', '--help']);
  assert.equal(receiverHelp.exit, 0, receiverHelp.stderr);
  assert.match(receiverHelp.stdout, /start/);
  assert.match(receiverHelp.stdout, /wait/);
  assert.match(receiverHelp.stdout, /status/);
  assert.match(receiverHelp.stdout, /extend/);
  assert.match(receiverHelp.stdout, /stop/);

  const receiverStartHelp = await runRaw(['receiver', 'start', '--help', '--json']);
  assert.equal(receiverStartHelp.exit, 0, receiverStartHelp.stderr);
  const startData = JSON.parse(receiverStartHelp.stdout);
  assert.equal(startData.ok, true);
  assert.equal(startData.topic, 'receiver start');
  assert.match(startData.usage, /--ttl-minutes/);
  assert.match(startData.usage, /--serve/);
  assert.match(startData.usage, /--open/);

  const receiverWaitHelp = await runRaw(['receiver', 'wait', '--help', '--json']);
  assert.equal(receiverWaitHelp.exit, 0, receiverWaitHelp.stderr);
  const waitData = JSON.parse(receiverWaitHelp.stdout);
  assert.equal(waitData.ok, true);
  assert.equal(waitData.topic, 'receiver wait');
  assert.match(waitData.usage, /--cursor/);
  assert.match(waitData.usage, /--timeout-ms/);

  const extHelp = await runRaw(['extension', '--help']);
  assert.equal(extHelp.exit, 0, extHelp.stderr);
  assert.match(extHelp.stdout, /export/);

  const unknownHelp = await runRaw(['bogus', '--help', '--json']);
  assert.equal(unknownHelp.exit, 2);
  assert.equal(JSON.parse(unknownHelp.stdout).code, 'invalidArguments');
});

test('redactPagePath strips served launchToken prefix and renderMarkdown unifies 方案 labels', async () => {
  const { redactPagePath, renderMarkdown } = await import('../commands/lib/schema.mjs');
  const launchToken = 'a'.repeat(64);
  assert.equal(redactPagePath(`/s/${launchToken}/`), '/');
  assert.equal(redactPagePath(`/s/${launchToken}`), '/');
  assert.equal(redactPagePath(`/s/${launchToken}/#tab-2?page=1`), '/#tab-2');
  assert.equal(redactPagePath(`/s/${launchToken}/#tab-2?secret=1`), '/');
  assert.equal(redactPagePath(`/s/${launchToken}/#token=abc`), '/');
  assert.equal(redactPagePath(`/s/${launchToken}/sub/page?q=1#sec`), '/sub/page#sec');

  const md = renderMarkdown({
    batchId: 'batch-001',
    submittedAt: '2026-12-10T00:00:00.000Z',
    source: 'compare-shell',
    title: '方案对照',
    revision: 'r1',
    candidates: [
      { id: 'A', label: '悬浮条' },
      { id: 'B', label: '方案 B · 侧边栏' },
    ],
    preference: { status: 'preferred', mode: 'single', candidateIds: ['A'] },
    summaryNote: null,
    annotations: [
      {
        id: 'ann-1',
        createdAt: '2026-12-10T00:00:00.000Z',
        pagePath: '/',
        candidateId: 'A',
        viewport: { w: 1280, h: 720 },
        target: { kind: 'page', precision: 'page' },
        comment: '整体不错',
        attachments: [],
      },
    ],
  });
  assert.match(md, /- 候选 方案 A · 悬浮条/);
  assert.match(md, /- 候选 方案 B · 侧边栏/);
  assert.match(md, /- 偏好 方案 A · 悬浮条/);
  assert.doesNotMatch(md, /方案 B · 方案 B/);
});

test('writeBatch preserves committed batch receipt when post-commit temp cleanup fails and sweeps orphaned index temps on retry', async (t) => {
  const out = await temp(t);
  const raw = payload();
  const indexesDir = join(out, '.wf-batch-keys');
  const foreignTemp = join(indexesDir, 'foreign-keep.tmp');

  // First commit: fail only the post-commit unlink of indexTemporary (.wf-batch-keys/<key>.json.<uuid>.tmp)
  // and .reserve; the already-committed receipt must still be returned.
  let blockedTempUnlinks = 0;
  const first = await writeBatch(out, raw, {
    removeFn: async (target) => {
      if (target.endsWith('.tmp') || target.endsWith('.reserve')) {
        blockedTempUnlinks += 1;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES', syscall: 'unlink' });
      }
      return removeFile(target);
    },
  });
  assert.equal(first.batchId, 'batch-001');
  assert.equal(first.deduplicated, false);
  assert.ok(blockedTempUnlinks >= 1);
  assert.ok((await readdir(indexesDir)).some((name) => name.endsWith('.tmp')));

  // Place a foreign .tmp file inside .wf-batch-keys to ensure retry sweep only removes this key's strict UUID temps.
  await writeFile(foreignTemp, 'keep-foreign');

  // Idempotent retry after permissions recover: deduplicates to batch-001 and sweeps orphaned temp + reserve files
  // while preserving unrelated foreign files.
  const retry = await writeBatch(out, raw);
  assert.equal(retry.batchId, 'batch-001');
  assert.equal(retry.deduplicated, true);
  const remainingIndexes = await readdir(indexesDir);
  assert.equal(remainingIndexes.some((name) => name.startsWith(raw.idempotencyKey + '.json.') && name.endsWith('.tmp')), false);
  assert.equal(await readFile(foreignTemp, 'utf8'), 'keep-foreign');
  assert.equal((await readdir(join(out, 'batches'))).some((name) => name.endsWith('.reserve')), false);
});

test('writeBatch recovers when concurrent cleanupIndexTemps deletes active writer temp before link (dedup + conflict) (T9)', async (t) => {
  const out = await temp(t);
  const indexesDir = join(out, '.wf-batch-keys');
  await mkdir(indexesDir, { recursive: true });

  // 1. Same-payload active writer whose index temp is unlinked by a competing process's retry sweep
  //    recovers via link -> ENOENT -> readIndex and deduplicates to the committed batch.
  const rawSame = { ...payload(), idempotencyKey: randomUUID() };
  const nonUuidSameKey = join(indexesDir, `${rawSame.idempotencyKey}.json.not-a-uuid.tmp`);
  const otherKeyUuid = join(indexesDir, `${randomUUID()}.json.${randomUUID()}.tmp`);
  await writeFile(nonUuidSameKey, 'keep-non-uuid');
  await writeFile(otherKeyUuid, 'keep-other-key');

  let sameLinkIntercepted = false;
  let sameSawEnoent = false;
  const deduped = await writeBatch(out, rawSame, {
    linkFn: async (src, dst) => {
      sameLinkIntercepted = true;
      await stat(src);
      // Competing OS process commits the same key (gets batch-002 because outer writer reserved batch-001),
      // then a retry runs cleanupIndexTemps and deletes src.
      const commit = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(rawSame));
      assert.equal(commit.exit, 0, JSON.stringify(commit));
      assert.equal(commit.receipt.batchId, 'batch-002');
      assert.equal(commit.receipt.deduplicated, false);
      const sweep = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(rawSame));
      assert.equal(sweep.exit, 0, JSON.stringify(sweep));
      assert.equal(sweep.receipt.deduplicated, true);
      await assert.rejects(() => stat(src), { code: 'ENOENT' });
      try {
        return await link(src, dst);
      } catch (error) {
        if (error.code === 'ENOENT') sameSawEnoent = true;
        throw error;
      }
    },
  });
  assert.equal(sameLinkIntercepted, true);
  assert.equal(sameSawEnoent, true);
  assert.equal(deduped.batchId, 'batch-002');
  assert.equal(deduped.deduplicated, true);
  assert.deepEqual((await readdir(join(out, 'batches'))).sort(), ['batch-002.json', 'batch-002.md']);
  const indexesAfterSame = await readdir(indexesDir);
  assert.equal(indexesAfterSame.some((n) => n.startsWith(rawSame.idempotencyKey + '.json.') && n !== `${rawSame.idempotencyKey}.json.not-a-uuid.tmp`), false);
  assert.equal(await readFile(nonUuidSameKey, 'utf8'), 'keep-non-uuid');
  assert.equal(await readFile(otherKeyUuid, 'utf8'), 'keep-other-key');

  // 2. Conflicting-payload active writer whose index temp is unlinked before link
  //    recovers via link -> ENOENT -> readIndex and rejects with 409 idempotencyConflict while cleaning its pending files.
  const sharedConflictKey = randomUUID();
  const rawWinner = { ...payload(), idempotencyKey: sharedConflictKey, title: 'winner-payload' };
  const rawConflict = { ...payload(), idempotencyKey: sharedConflictKey, title: 'conflicting-payload' };
  let conflictLinkIntercepted = false;
  let conflictSawEnoent = false;
  await assert.rejects(
    () => writeBatch(out, rawConflict, {
      linkFn: async (src, dst) => {
        conflictLinkIntercepted = true;
        await stat(src);
        const commit = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(rawWinner));
        assert.equal(commit.exit, 0, JSON.stringify(commit));
        assert.equal(commit.receipt.batchId, 'batch-004');
        const sweep = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(rawWinner));
        assert.equal(sweep.exit, 0, JSON.stringify(sweep));
        assert.equal(sweep.receipt.deduplicated, true);
        await assert.rejects(() => stat(src), { code: 'ENOENT' });
        try {
          return await link(src, dst);
        } catch (error) {
          if (error.code === 'ENOENT') conflictSawEnoent = true;
          throw error;
        }
      },
    }),
    (error) => error.code === 'idempotencyConflict' && error.status === 409 && error.exitCode === 1,
  );
  assert.equal(conflictLinkIntercepted, true);
  assert.equal(conflictSawEnoent, true);
  assert.deepEqual((await readdir(join(out, 'batches'))).sort(), ['batch-002.json', 'batch-002.md', 'batch-004.json', 'batch-004.md']);
  const indexesAfterConflict = await readdir(indexesDir);
  assert.equal(indexesAfterConflict.some((n) => n.startsWith(sharedConflictKey + '.json.') && n.endsWith('.tmp')), false);
  assert.equal(await readFile(nonUuidSameKey, 'utf8'), 'keep-non-uuid');
  assert.equal(await readFile(otherKeyUuid, 'utf8'), 'keep-other-key');
});

test('pack --choices validates standalone and compare declarations fail-closed and injects bootstrap cleanly', async (t) => {
  const work = await temp(t);
  const a = join(work, 'a.html');
  const b = join(work, 'b.html');
  const out = join(work, 'packed.html');
  const choicesFile = join(work, 'choices.json');
  await writeFile(a, '<!doctype html><html><body><h1>A</h1></body></html>');
  await writeFile(b, '<!doctype html><html><body><h1>B</h1></body></html>');

  // 1. Standalone with valid flat choices
  const standaloneChoices = [
    { id: 'tone', label: '视觉基调', options: [{ id: 'light', label: '浅色', anchor: '#' + 'x'.repeat(120) }, { id: 'dark', label: '深色', anchor: null }] },
    { id: 'density', label: '信息密度', mode: 'multi', options: [{ id: 'tags', label: '标签' }, { id: 'meta', label: '元数据' }] },
  ];
  await writeFile(choicesFile, JSON.stringify(standaloneChoices));
  const singleRes = await runCli(['pack', '--input', a, '--choices', choicesFile, '--out', out]);
  assert.equal(singleRes.exit, 0, JSON.stringify(singleRes.receipt));
  assert.equal(singleRes.receipt.choiceCount, 2);
  const singleHtml = await readFile(out, 'utf8');
  const singleBoot = JSON.parse(/window\.__WF_BOOTSTRAP__ = ([^\n]+);/.exec(singleHtml)[1]);
  assert.equal(singleBoot.choices.length, 2);
  assert.equal(singleBoot.choices[0].mode, 'single');

  assert.equal(singleBoot.choices[0].options[0].anchor, '#' + 'x'.repeat(120));
  assert.ok(!Object.hasOwn(singleBoot.choices[0].options[1], 'anchor'));

  // 2. Compare with whenCandidate + candidateId
  const compareChoices = [
    {
      id: 'filter',
      label: '筛选区',
      options: [
        { id: 'a-pop', label: '方案 A 弹窗', candidateId: 'A' },
        { id: 'b-drawer', label: '方案 B 抽屉', candidateIds: ['B'] },
        { id: 'shared', label: '共用', candidateIds: ['B', 'A'], anchor: ' #details ' },
      ],
    },
    {
      id: 'a-density',
      label: '方案 A 密度',
      whenCandidate: 'A',
      options: [{ id: 'c3', label: '三行' }, { id: 'c4', label: '四行' }],
    },
  ];
  await writeFile(choicesFile, JSON.stringify(compareChoices));
  const compareRes = await runCli([
    'pack',
    '--candidate', `A:方案 A=${a}`,
    '--candidate', `B:方案 B=${b}`,
    '--choices', choicesFile,
    '--out', out,
  ]);
  assert.equal(compareRes.exit, 0, JSON.stringify(compareRes.receipt));
  assert.equal(compareRes.receipt.choiceCount, 2);
  const sentinel = await readFile(out, 'utf8');

  const packed = JSON.parse(/<script>window\.__WF_BOOTSTRAP__ = ([^\n]+);/.exec(sentinel)[1]);
  assert.deepEqual(packed.choices[0].options.slice(1), [
    { id: 'b-drawer', label: '方案 B 抽屉', candidateId: 'B' },
    { id: 'shared', label: '共用', candidateId: null, candidateIds: ['B', 'A'], anchor: '#details' },
  ]);

  // 3. Missing choices file -> exit 1 inputNotFound; empty --choices "" -> fail-closed exit 2 without overwriting output
  const missing = await runCli(['pack', '--input', a, '--choices', join(work, 'missing.json'), '--out', out]);
  assert.equal(missing.exit, 1);
  assert.equal(missing.receipt.code, 'inputNotFound');
  assert.equal(await readFile(out, 'utf8'), sentinel);

  const emptyChoices = await runCli(['pack', '--input', a, '--choices', '', '--out', out]);
  assert.notEqual(emptyChoices.exit, 0, 'pack --choices "" must fail-closed');
  assert.equal(emptyChoices.receipt.ok, false);
  assert.equal(await readFile(out, 'utf8'), sentinel);

  // 4. Invalid choices cases -> exit 2 invalidChoices with actionable diagnostics without overwriting output
  const invalidCases = [
    { mode: 'standalone', content: '{not json' },
    { mode: 'standalone', content: JSON.stringify([]), expectMsg: /1\.\.20/ },
    { mode: 'standalone', content: JSON.stringify({ dims: [] }), expectMsg: /非空数组/ },
    { mode: 'standalone', content: JSON.stringify([{ id: 'd1', label: '非法模式', mode: 'checkbox', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }]), expectMsg: /single.*multi/ },
    { mode: 'standalone', content: JSON.stringify([{ id: 'd1', label: '仅一项', options: [{ id: 'o1', label: '1' }] }]), expectMsg: /2\.\.20/ },
    { mode: 'standalone', content: JSON.stringify([{ id: 'd1', label: '重复项', options: [{ id: 'o1', label: '1' }, { id: 'o1', label: '2' }] }]), expectMsg: /重复/ },
    { mode: 'standalone', content: JSON.stringify([
      { id: 'dup', label: '一', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
      { id: 'dup', label: '二', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] },
    ]), expectMsg: /重复/ },
    { mode: 'standalone', content: JSON.stringify(Array.from({ length: 21 }, (_, i) => ({
      id: `d${i}`, label: `维度${i}`, options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }],
    }))), expectMsg: /1\.\.20/ },
    { mode: 'standalone', content: JSON.stringify([{
      id: 'too-many-opts', label: '过多选项', options: Array.from({ length: 21 }, (_, i) => ({ id: `o${i}`, label: `项${i}` })),
    }]), expectMsg: /2\.\.20/ },
    { mode: 'standalone', content: JSON.stringify([{ id: 'd1', label: '单页误用条件', whenCandidate: 'A', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }]), expectMsg: /单页模式不支持 whenCandidate/ },
    { mode: 'standalone', content: JSON.stringify([{ id: 'd1', label: '单页误用候选', options: [{ id: 'a', label: 'A', candidateId: 'A' }, { id: 'b', label: 'B' }] }]), expectMsg: /单页模式不支持 candidateId/ },
    { mode: 'compare', content: JSON.stringify([{ id: 'd1', label: '不存在候选条件', whenCandidate: 'Z', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }]), expectMsg: /未声明的候选 ID.*A, B/ },
    { mode: 'compare', content: JSON.stringify([{ id: 'd1', label: '不存在候选引用', options: [{ id: 'a', label: 'A', candidateId: 'Z' }, { id: 'b', label: 'B' }] }]), expectMsg: /未声明的候选 ID.*A, B/ },
  ];
  for (const { mode = 'compare', ...fields } of [{ candidateIds: [] }, { candidateIds: ['A', ' A '] }, { candidateIds: ['Z'] },
    { candidateIds: 'A' }, { candidateId: 'A', candidateIds: ['A'] }, { anchor: '#' }, { anchor: 42 },
    { anchor: '' }, { anchor: 'a\nb' }, { anchor: '#' + 'x'.repeat(121) }, { mode: 'standalone', candidateIds: ['A'] }]) {
    invalidCases.push({
      mode,
      content: JSON.stringify([{ id: 'd', label: '布局', options: [{ id: 'x', label: '甲', ...fields }, { id: 'y', label: '乙' }] }]),
    });
  }
  for (const tc of invalidCases) {
    await writeFile(choicesFile, tc.content);
    const args = tc.mode === 'standalone'
      ? ['pack', '--input', a, '--choices', choicesFile, '--out', out]
      : ['pack', '--candidate', `A:方案 A=${a}`, '--candidate', `B:方案 B=${b}`, '--choices', choicesFile, '--out', out];
    const res = await runCli(args);
    assert.equal(res.exit, 2, `${tc.mode} ${tc.content}: ${JSON.stringify(res.receipt)}`);
    assert.equal(res.receipt.code, 'invalidChoices', `${tc.mode} ${tc.content}: ${JSON.stringify(res.receipt)}`);
    if (tc.expectMsg) {
      assert.match(res.receipt.message, tc.expectMsg, `${tc.mode} ${tc.content}: ${res.receipt.message}`);
    }
    assert.equal(await readFile(out, 'utf8'), sentinel);
  }
});

test('schemaVersion 1 preserves exact v1 payloadHash, schemaVersion 2 validates choices/tweaks/move, and unknown versions return unsupportedSchemaVersion', async (t) => {
  const { normalizeBatch, sha256 } = await import('../commands/lib/schema.mjs');
  const out = await temp(t);

  // 1. Pre-v2 canonical hash projection stability for schemaVersion: 1
  const v1 = payload();
  const normalizedV1 = normalizeBatch(v1);
  assert.equal('choices' in normalizedV1.batch, false, 'v1 projection must not gain choices key');
  assert.equal('choiceAnswers' in normalizedV1.batch, false, 'v1 projection must not gain choiceAnswers key');
  const expectedV1Hash = sha256(JSON.stringify({
    schemaVersion: 1,
    idempotencyKey: v1.idempotencyKey.toLowerCase(),
    source: v1.source,
    title: v1.title,
    revision: v1.revision,
    candidates: null,
    preference: null,
    annotations: normalizedV1.batch.annotations.map((item) => ({
      id: item.id,
      createdAt: item.createdAt,
      pagePath: item.pagePath,
      candidateId: item.candidateId,
      viewport: item.viewport,
      target: item.target,
      comment: item.comment,
      attachments: item.attachments.map(({ data, ...meta }) => meta),
    })),
    summaryNote: null,
    verdictSemantics: 'feedback-only',
  }));
  assert.equal(normalizedV1.payloadHash, expectedV1Hash, 'v1 payloadHash must stay byte-identical for historical idempotency indexes');

  // 1b. F11: fixed baseline golden v1 payloadHash computed from pre-v2 HEAD schema.mjs (element + area + PNG attachment + compare-shell)
  const goldenV1 = {
    schemaVersion: 1,
    idempotencyKey: '11111111-2222-4333-8444-555555555555',
    source: 'compare-shell',
    title: 'Golden V1',
    revision: 'r1',
    candidates: [{ id: 'A', label: 'Plan A' }, { id: 'B', label: 'Plan B' }],
    preference: { status: 'preferred', mode: 'single', candidateIds: ['A'] },
    annotations: [
      {
        id: 'ann-el',
        createdAt: '2026-01-01T00:00:00.000Z',
        pagePath: '/orders',
        candidateId: 'A',
        viewport: { w: 1440, h: 900 },
        target: {
          kind: 'element', precision: 'element', tag: 'button', role: 'button', text: 'Submit',
          containerLabel: 'Toolbar', sourceRef: 'App.tsx:12', stableId: 'btn-submit', selectorHint: '#btn-submit',
          rect: { x: 10, y: 20, w: 80, h: 32 }, point: { x: 50, y: 36 }, depthAdjusted: 0,
        },
        comment: 'Element note',
        attachments: [{ clientId: 'att-1', filename: 'shot.png', mime: 'image/png', dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==' }],
      },
      {
        id: 'ann-area',
        createdAt: '2026-01-01T00:01:00.000Z',
        pagePath: '/orders',
        candidateId: 'B',
        viewport: { w: 1440, h: 900 },
        target: {
          kind: 'area', precision: 'area',
          rect: { x: 100, y: 200, w: 300, h: 150 },
          scroll: { x: 0, y: 50 },
        },
        comment: 'Area note',
        attachments: [],
      },
    ],
    summaryNote: 'Golden summary',
    verdictSemantics: 'feedback-only',
  };
  assert.equal(
    normalizeBatch(goldenV1).payloadHash,
    '51cefce66dea9dd4f730de17e2ba77e893ee6756615da05284c0613a3bf68549',
    'fixed baseline v1 golden payloadHash must stay byte-identical',
  );

  // 2. Unknown schemaVersion 3 rejected with unsupportedSchemaVersion
  const v3Res = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify({ ...v1, schemaVersion: 3 }));
  assert.equal(v3Res.exit, 2);
  assert.equal(v3Res.receipt.code, 'unsupportedSchemaVersion');

  // 3. Valid schemaVersion 2 with choices, choiceAnswers, styleTweaks, textOverride & move
  const elTarget = {
    kind: 'element', precision: 'element', tag: 'button', role: 'button', text: '保存',
    containerLabel: '工具栏', sourceRef: null, stableId: 'save-btn', selectorHint: '#save-btn',
    rect: { x: 10, y: 20, w: 80, h: 32 }, point: { x: 50, y: 36 }, depthAdjusted: 0,
  };
  const destTarget = {
    kind: 'element', precision: 'element', tag: 'button', role: 'button', text: '筛选',
    containerLabel: '工具栏', sourceRef: null, stableId: 'filter-btn', selectorHint: '#filter-btn',
    rect: { x: 120, y: 20, w: 80, h: 32 }, point: { x: 160, y: 36 }, depthAdjusted: 0,
  };
  const v2 = {
    schemaVersion: 2,
    idempotencyKey: randomUUID(),
    source: 'compare-shell',
    title: 'V2 完整契约',
    revision: 'r2',
    candidates: [{ id: 'A', label: '方案 A' }, { id: 'B', label: '方案 B' }],
    preference: { status: 'preferred', mode: 'single', candidateIds: ['A'] },
    choices: [
      { id: 'dim1', label: '筛选方式', mode: 'single', whenCandidate: null, options: [{ id: 'o1', label: '弹窗', candidateId: 'A' }, { id: 'o2', label: '抽屉', candidateId: 'B' }] },
      { id: 'dim2', label: '方案 A 密度', mode: 'single', whenCandidate: 'A', options: [{ id: 'd1', label: '紧凑', candidateId: null }, { id: 'd2', label: '宽松', candidateId: null }] },
    ],
    choiceAnswers: [
      { dimensionId: 'dim1', status: 'preferred', mode: 'single', optionIds: ['o1'] },
      { dimensionId: 'dim2', status: 'preferred', mode: 'single', optionIds: ['d1'] },
    ],
    annotations: [
      {
        id: 'ann-style',
        createdAt: '2026-12-21T00:00:00.000Z',
        pagePath: '/',
        candidateId: 'A',
        viewport: { w: 1440, h: 900 },
        target: elTarget,
        comment: '',
        attachments: [],
        styleTweaks: [{ property: 'padding', original: '8px 12px', value: '12px 16px' }],
        textOverride: { original: '保存', value: '确认保存' },
      },
      {
        id: 'ann-move',
        createdAt: '2026-12-21T00:00:01.000Z',
        pagePath: '/',
        candidateId: 'A',
        viewport: { w: 1440, h: 900 },
        target: {
          kind: 'move',
          precision: 'element-to-element',
          source: elTarget,
          destination: destTarget,
          relation: 'before',
          delta: { dx: 110, dy: 0 },
        },
        comment: '',
        attachments: [],
      },
    ],
    summaryNote: '整体可行',
    verdictSemantics: 'feedback-only',
  };
  const v2Res = await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(v2));
  assert.equal(v2Res.exit, 0, JSON.stringify(v2Res.receipt));
  const storedV2 = JSON.parse(await readFile(v2Res.receipt.jsonPath, 'utf8'));
  assert.equal(storedV2.schemaVersion, 2);
  assert.equal(storedV2.choiceAnswers.length, 2);
  const mdV2 = await readFile(v2Res.receipt.markdownPath, 'utf8');
  assert.match(mdV2, /## 细项偏好/);
  assert.match(mdV2, /筛选方式：弹窗/);
  assert.match(mdV2, /方案 A 密度：紧凑/);
  assert.match(mdV2, /样式微调/);
  assert.match(mdV2, /文案改字/);
  assert.match(mdV2, /移动关系 放到前面/);

  // 4. Reject hidden whenCandidate answer, non-null choiceAnswers with choices=null, styleTweaks+move mutual exclusion, invalid CSS & no-op tweak
  const badHidden = { ...v2, idempotencyKey: randomUUID(), preference: { status: 'preferred', mode: 'single', candidateIds: ['B'] } };
  assert.equal((await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(badHidden))).exit, 2);

  const badNoChoices = { ...v2, idempotencyKey: randomUUID(), choices: null };
  assert.equal((await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(badNoChoices))).exit, 2);

  const badMutex = {
    ...v2,
    idempotencyKey: randomUUID(),
    annotations: [{ ...v2.annotations[1], styleTweaks: [{ property: 'fontSize', original: '14px', value: '16px' }] }],
  };
  assert.equal((await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(badMutex))).exit, 2);

  const badCss = {
    ...v2,
    idempotencyKey: randomUUID(),
    annotations: [{ ...v2.annotations[0], styleTweaks: [{ property: 'color', original: '#000', value: 'url(javascript:alert(1))' }] }],
  };
  assert.equal((await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(badCss))).exit, 2);

  // F6: invalid CSS syntax/bounds rejected on ingest
  for (const [prop, val] of [
    ['fontSize', '24.px'],
    ['padding', '12.rem 0'],
    ['color', 'rgb(999, 0, 0)'],
    ['color', 'rgba(0, 0, 0, 5)'],
    ['color', 'rgb(255, 0 0 / 0.5)'],
    ['backgroundColor', 'hsl(120, 50% 50% / 0.5)'],
  ]) {
    const bad = {
      ...v2,
      idempotencyKey: randomUUID(),
      annotations: [{ ...v2.annotations[0], styleTweaks: [{ property: prop, original: '14px', value: val }] }],
    };
    assert.equal((await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(bad))).exit, 2, `ingest must reject ${prop}: ${val}`);
  }

  const badNoop = {
    ...v2,
    idempotencyKey: randomUUID(),
    annotations: [{ ...v2.annotations[0], styleTweaks: [{ property: 'padding', original: '12px 12px', value: '12px' }] }],
  };
  assert.equal((await runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(badNoop))).exit, 2);
});

test('historical v2 hash survives singleton candidateIds and null anchor, while new bindings persist through ingest', async (t) => {
  const { normalizeBatch } = await import('../commands/lib/schema.mjs');
  const batch = {
    schemaVersion: 2, idempotencyKey: 'b45553cb-5f28-4d0f-80a9-23d7b1e7af99', source: 'compare-shell',
    title: '比较', revision: null, candidates: [{ id: 'A', label: '甲' }, { id: 'B', label: '乙' }],
    preference: null, annotations: [], summaryNote: null, verdictSemantics: 'feedback-only',
    choices: [{ id: 'd', label: '布局', options: [{ id: 'x', label: '双栏', candidateId: 'A' }, { id: 'y', label: '其他' }] }],
    choiceAnswers: [{ dimensionId: 'd', status: 'preferred', mode: 'single', optionIds: ['x'] }],
  };
  const golden = 'fd432afb5a3172df0a1352c9dd8952021c6053d50bcdc8e441aea51a41e00fb7';
  assert.equal(normalizeBatch(batch).payloadHash, golden);
  const option = batch.choices[0].options[0];
  delete option.candidateId;
  Object.assign(option, { candidateIds: ['A'], anchor: null });
  assert.equal(normalizeBatch(batch).payloadHash, golden);
  const out = await temp(t);
  const ingest = () => runCli(['ingest', '--out', out, '--stdin'], JSON.stringify(batch));
  for (const fields of [{ candidateIds: [] }, { candidateIds: ['A', 'A'] }, { candidateIds: ['Z'] },
    { candidateId: 'A', candidateIds: ['B'] }, { anchor: '#' }, { anchor: 'x\ny' }, { anchor: 'x'.repeat(121) }]) {
    batch.choices[0].options[0] = { id: 'x', label: '双栏', ...fields };
    const invalid = await ingest();
    assert.equal(invalid.exit, 2, JSON.stringify(fields));
    assert.equal(invalid.receipt.code, 'invalidPayload');
  }
  const anchor = '#' + 'x'.repeat(120);
  batch.choices[0].options[0] = { id: 'x', label: '双栏', candidateIds: ['B', 'A'], anchor };
  assert.equal((await ingest()).exit, 0);
  const persisted = JSON.parse(await readFile(join(out, 'batches', 'batch-001.json'), 'utf8'));
  assert.deepEqual(persisted.choices[0].options[0], { id: 'x', label: '双栏', candidateId: null, candidateIds: ['B', 'A'], anchor });
  assert.ok((await readFile(join(out, 'batches', 'batch-001.md'), 'utf8')).includes('双栏（方案 B / 方案 A）'));
});
