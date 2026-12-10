import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { exportExtension } from '../commands/lib/extension-export.mjs';
import { packHtml } from '../commands/lib/pack.mjs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../commands/cli.mjs', import.meta.url));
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
  assert.deepEqual(manifest.requires.aw.capabilities, ['aw.managed-commands.v3', 'aw.managed-commands-generic.v1']);
  assert.deepEqual(manifest.command, {
    sourceDir: './commands',
    mode: 'static',
    routes: {
      subcommands: ['pack', 'overlay-path', 'receiver', 'ingest', 'extension'].map((name) =>
        ({ name, runner: 'node', entry: 'cli.mjs', args: [name] })),
    },
  });
  const allowed = manifest.extensions.permissions.flatMap((rule) => rule.allow);
  assert.deepEqual(allowed, [{ argsPrefix: ['overlay-path'] }, { argsPrefix: ['receiver', 'status'] }]);
  const platformAgnostic = JSON.parse(await readFile(new URL('test-platform-agnostic.json', metadata), 'utf8'));
  assert.deepEqual(platformAgnostic, ['scripts/contract.test.mjs', 'scripts/receiver.test.mjs']);
  assert.deepEqual(manifest.scripts.tests.node, platformAgnostic.map((file) => './' + file));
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

test('CLI resolves pack, overlay and extension assets from its command bundle', async (t) => {
  const directory = await temp(t);
  const commandDir = join(directory, 'command-bundle');
  await cp(new URL('../commands/', import.meta.url), commandDir, { recursive: true });
  const assets = join(commandDir, 'assets');
  const extension = join(commandDir, 'extension');
  await mkdir(assets, { recursive: true });
  await mkdir(extension, { recursive: true });
  const overlay = join(assets, 'overlay.js');
  const hasProductionAsset = async (path) => {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  };
  const fixture = !(await hasProductionAsset(overlay));
  if (fixture) await writeFile(overlay, 'window.mountedByPack = true;');
  const manifest = join(extension, 'manifest.json');
  if (!(await hasProductionAsset(manifest))) await writeFile(manifest, '{"manifest_version":3}');
  const entry = join(commandDir, 'cli.mjs');

  const path = await runCli(['overlay-path'], undefined, entry);
  assert.equal(path.exit, 0, JSON.stringify(path.receipt));
  assert.equal(path.receipt.path, overlay);
  const input = join(directory, 'input.html');
  const packed = join(directory, 'packed.html');
  await writeFile(input, '<!doctype html><title>网页</title><p>页面内容</p>');
  const pack = await runCli(['pack', '--input', input, '--out', packed], undefined, entry);
  assert.equal(pack.exit, 0, JSON.stringify(pack.receipt));
  assert.equal(pack.receipt.mode, 'standalone');
  if (fixture) assert.equal(bootstrapFromHtml(await readFile(packed, 'utf8')).mountedByPack, true);
  const exported = join(directory, 'chrome');
  const result = await runCli(['extension', 'export', '--out', exported], undefined, entry);
  assert.equal(result.exit, 0, JSON.stringify(result.receipt));
  assert.deepEqual(await readFile(join(exported, 'overlay.js')), await readFile(overlay));
  assert.deepEqual(await readFile(join(exported, 'manifest.json')), await readFile(manifest));
});
