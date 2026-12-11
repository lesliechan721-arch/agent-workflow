#!/usr/bin/env node
/**
 * Manual real headless Chromium end-to-end smoke verification for plugins/web-feedback.
 * Requires `agent-browser` installed locally. Not included in `plugin.json` scripts.tests.node.
 *
 * Covers spec.md §4 #5, #6, #8-#10, #12-#14, #17-#19 & §6.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CLI_PATH = fileURLToPath(new URL('../commands/cli.mjs', import.meta.url));
const OVERLAY_PATH = fileURLToPath(new URL('../commands/assets/overlay.js', import.meta.url));

// Minimal valid 1x1 PNG (67 bytes) for real attachment upload verification.
const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function runProcess(command, args, { stdin, timeout = 30_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    child.stdin.on('error', () => {});
    if (stdin !== undefined) child.stdin.end(stdin);
    else child.stdin.end();
  });
}

async function runCliJson(args, stdin) {
  const res = await runProcess(process.execPath, [CLI_PATH, ...args, '--json'], { stdin });
  assert.ok(res.stdout.trim(), `CLI produced no stdout for [${args.join(' ')}]: ${res.stderr}`);
  return { code: res.code, receipt: JSON.parse(res.stdout), stdout: res.stdout, stderr: res.stderr };
}

async function ab(session, args, { stdin, timeout = 30_000 } = {}) {
  const fullArgs = session ? ['--session', session, ...args] : args;
  const res = await runProcess('agent-browser', fullArgs, { stdin, timeout });
  if (res.code !== 0) {
    throw new Error(`agent-browser [${fullArgs.join(' ')}] failed (exit ${res.code}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  }
  return res.stdout;
}

async function abEval(session, js) {
  const raw = await ab(session, ['eval', '--stdin'], { stdin: js });
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return JSON.parse(trimmed);
}

async function abErrors(session) {
  const raw = await ab(session, ['errors', '--json']);
  const parsed = JSON.parse(raw);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.data?.errors)
      ? parsed.data.errors
      : Array.isArray(parsed?.errors)
        ? parsed.errors
        : [];
  return list;
}

async function abConsoleErrors(session) {
  const raw = await ab(session, ['console', '--json']);
  const parsed = JSON.parse(raw);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.data?.messages)
      ? parsed.data.messages
      : Array.isArray(parsed?.messages)
        ? parsed.messages
        : [];
  return list.filter((entry) => {
    const level = String(entry?.type ?? entry?.level ?? '').toLowerCase();
    return level === 'error';
  });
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
    await delay(30);
  }
  throw new Error(`receiver pid ${pid} did not exit`);
}

function listenServer(handler) {
  return new Promise((resolve, reject) => {
    const server = createServer(handler);
    server.once('error', reject);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        origin: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

function logStep(name, detail = '') {
  console.log(`PASS: ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const runId = randomUUID().slice(0, 8);
  const workDir = await mkdtemp(join(await realpath(tmpdir()), `wf-browser-smoke-${runId}-`));
  const sessions = [];
  const receivers = [];
  const servers = [];

  const newSession = (label) => {
    const name = `wf-smoke-${runId}-${label}`;
    sessions.push(name);
    return name;
  };

  try {
    // -------------------------------------------------------------------------
    // Setup local HTTP fixture servers (primary origin + cross-origin iframe)
    // -------------------------------------------------------------------------
    const crossOriginServer = await listenServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        html,body{margin:0;height:100%;background:#eef2ff;display:flex;align-items:center;justify-content:center;font-family:sans-serif}
        button{padding:12px 20px;font-size:14px}
      </style></head><body>
        <button id="xframe-btn" onclick="window.parent.postMessage({type:'xframe-clicked'}, '*')">跨源按钮</button>
      </body></html>`);
    });
    servers.push(crossOriginServer);

    const primaryServer = await listenServer((req, res) => {
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (pathname === '/strict-csp') {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Content-Security-Policy': "default-src 'none'; script-src 'none'; style-src 'none'; connect-src 'none'; require-trusted-types-for 'script'",
        });
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>Strict CSP + Trusted Types</title></head>
          <body><main><h1>严格安全策略页面</h1><p id="strict-text">零内联脚本、零外部连接、强制 Trusted Types。</p><button id="strict-btn">操作按钮</button></main></body></html>`);
        return;
      }
      if (pathname === '/dirty-form') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>脏表单页</title></head>
          <body style="font-family:sans-serif;padding:24px">
            <h1>脏表单单标签免刷新注入</h1>
            <form>
              <input id="dirty-name" type="text" placeholder="姓名">
              <textarea id="dirty-note" placeholder="草稿"></textarea>
            </form>
          </body></html>`);
        return;
      }
      if (pathname === '/plain-subframe') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>普通子帧</title></head><body><p>Plain iframe content</p></body></html>');
        return;
      }
      // Default: interactive page covering element pick, cross-origin iframe, password, prose, SPA pushState, refresh
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>交互联调页</title>
        <style>
          body{margin:0;padding:24px;font-family:system-ui,sans-serif;max-width:960px}
          .card{border:1px solid #d4d4d8;border-radius:10px;padding:16px;margin:12px 0}
          #xorigin-frame,#sameorigin-frame{width:320px;height:90px;border:2px solid #6366f1;display:block}
          #biz-btn{padding:10px 18px;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
        </style>
        <script>
          window.__bizClicks = 0;
          window.__bizPointerEvents = [];
          window.__iframeClicks = 0;
          window.addEventListener('message', (e) => {
            if (e.data && e.data.type === 'xframe-clicked') window.__iframeClicks += 1;
          });
        </script>
      </head><body>
        <main>
          <section class="card" id="order-section" data-source-ref="app/orders.tsx:10">
            <h2>采购审批</h2>
            <button id="biz-btn" data-source-ref="app/orders.tsx:42" onclick="window.__bizClicks += 1">
              <svg width="14" height="14" viewBox="0 0 14 14"><path d="M2 7h10"/></svg>
              <span id="btn-inner">提交订单</span>
            </button>
            <p id="prose-p" data-source-ref="doc/copy.md:10">这是用于划词批注测试的一段完整正文内容，包含前后文信息。</p>
            <input id="host-input" type="text" placeholder="搜索订单" aria-label="搜索订单">
            <input id="pwd-input" type="password" value="super-secret-pwd" aria-label="登录密码">
          </section>
          <section class="card">
            <h2>跨源内嵌框</h2>
            <iframe id="xorigin-frame" src="${crossOriginServer.origin}/frame"></iframe>
            <iframe id="sameorigin-frame" src="/plain-subframe"></iframe>
          </section>
        </main>
        <script>
          const bizBtn = document.getElementById('biz-btn');
          for (const evType of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
            bizBtn.addEventListener(evType, () => window.__bizPointerEvents.push(evType));
          }
        </script>
      </body></html>`);
    });
    servers.push(primaryServer);

    // -------------------------------------------------------------------------
    // Scenario 1: Strict CSP + Trusted Types (0 console/page errors, single-page hides compare UI)
    // -------------------------------------------------------------------------
    const sCsp = newSession('csp');
    await ab(sCsp, ['--init-script', OVERLAY_PATH, 'open', `${primaryServer.origin}/strict-csp`]);
    await ab(sCsp, ['set', 'viewport', '1440', '900']);
    const cspCheck = await abEval(sCsp, `(() => {
      const host = document.getElementById('wf-overlay-host');
      const shadow = host && host.shadowRoot;
      const dock = shadow && shadow.querySelector('[data-wf-dock="1"]');
      const candSwitch = shadow ? shadow.querySelectorAll('[data-wf-cand-switch]').length : -1;
      const summaryBtn = shadow && shadow.querySelector('[data-wf-summary-btn="1"]');
      if (summaryBtn) summaryBtn.click();
      const prefSection = shadow ? shadow.querySelectorAll('[data-wf-pref-section]').length : -1;
      const modalText = shadow && shadow.querySelector('.wf-modal') ? shadow.querySelector('.wf-modal').textContent : '';
      return {
        mounted: Boolean(window.__wf && window.__wf.version === '0.1.0'),
        hasDock: Boolean(dock),
        candSwitch,
        prefSection,
        hasApprovalWord: /批准|已通过/.test(modalText),
        adoptedCount: shadow && shadow.adoptedStyleSheets ? shadow.adoptedStyleSheets.length : 0,
      };
    })()`);
    const cspPageErrors = await abErrors(sCsp);
    const cspConsoleErrors = await abConsoleErrors(sCsp);
    assert.equal(cspPageErrors.length, 0, `Strict CSP page errors: ${JSON.stringify(cspPageErrors)}`);
    assert.equal(cspConsoleErrors.length, 0, `Strict CSP console errors: ${JSON.stringify(cspConsoleErrors)}`);
    assert.equal(cspCheck.mounted, true);
    assert.equal(cspCheck.hasDock, true);
    assert.equal(cspCheck.candSwitch, 0, 'single-page mode must hide candidate switcher');
    assert.equal(cspCheck.prefSection, 0, 'single-page mode must hide preference chips');
    assert.equal(cspCheck.hasApprovalWord, false, 'copy must never use approval wording');
    assert.equal(cspCheck.adoptedCount, 1, 'adoptedStyleSheets should load under strict CSP');
    logStep('Scenario 1: Strict CSP + Trusted Types', '0 page/console errors, adoptedStyleSheets=1, single-page hides compare UI');

    // -------------------------------------------------------------------------
    // Scenario 2: Element pick mask interception (business button + cross-origin iframe),
    //   parent promotion & ↑ 选父级, Enter newline / Ctrl+Enter save / IME & host-input guard,
    //   pins hover/edit, quick list, URL redaction, password privacy,
    //   and `eval "window.__wf.exportRaw()"` piped to `ingest --stdin --json` (zero base64)
    // -------------------------------------------------------------------------
    const sInter = newSession('interactive');
    await ab(sInter, ['--init-script', OVERLAY_PATH, 'open', `${primaryServer.origin}/orders`]);
    await ab(sInter, ['set', 'viewport', '1440', '900']);

    // 2A: Browse mode allows normal business button clicks + ordinary <iframe> has zero overlay mount
    await ab(sInter, ['click', '#biz-btn']);
    const browseCheck = await abEval(sInter, `(() => {
      const sf = document.getElementById('sameorigin-frame');
      const sfDoc = sf && sf.contentDocument;
      const sfWin = sf && sf.contentWindow;
      window.__bizPointerEvents = [];
      return {
        bizClicks: window.__bizClicks,
        subframeHasHost: Boolean(sfDoc && sfDoc.getElementById('wf-overlay-host')),
        subframeHasWf: Boolean(sfWin && sfWin.__wf),
      };
    })()`);
    assert.equal(browseCheck.bizClicks, 1, 'browse mode must allow normal page clicks');
    assert.equal(browseCheck.subframeHasHost, false, 'ordinary <iframe> must not mount duplicate overlay host');
    assert.equal(browseCheck.subframeHasWf, false, 'ordinary <iframe> must not expose standalone window.__wf');

    // 2B: Element pick mask intercepts full pointerdown/pointerup/click sequence on inner decorative <span>, promotes to <button>, ↑ 选父级 works
    const btnCenter = await abEval(sInter, `(() => {
      const host = document.getElementById('wf-overlay-host');
      host.shadowRoot.querySelector('[data-wf-tool="element"]').click();
      const r = document.getElementById('btn-inner').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await ab(sInter, ['mouse', 'move', String(btnCenter.x), String(btnCenter.y)]);
    await ab(sInter, ['mouse', 'down', 'left']);
    await delay(60);
    await ab(sInter, ['mouse', 'up', 'left']);
    await delay(40);

    const pickRes = await abEval(sInter, `(() => {
      const host = document.getElementById('wf-overlay-host');
      const shadow = host.shadowRoot;
      const composer = shadow.querySelector('.wf-composer-popover');
      const maskHidden = Boolean(shadow.querySelector('.wf-capture-mask')?.hidden);
      const parentBarBefore = shadow.querySelector('.wf-parent-bar')?.textContent || '';
      const upBtn = Array.from(shadow.querySelectorAll('.wf-parent-bar button')).find((b) => b.textContent.includes('选父级'));
      const downBtn = Array.from(shadow.querySelectorAll('.wf-parent-bar button')).find((b) => b.textContent.includes('回子级'));
      upBtn.click();
      const parentBarUp = shadow.querySelector('.wf-parent-bar')?.textContent || '';
      const downBtnAfter = Array.from(shadow.querySelectorAll('.wf-parent-bar button')).find((b) => b.textContent.includes('回子级'));
      downBtnAfter.click();
      const parentBarBack = shadow.querySelector('.wf-parent-bar')?.textContent || '';
      return {
        bizClicks: window.__bizClicks,
        bizPointerEvents: window.__bizPointerEvents.slice(),
        maskHidden,
        composerOpen: Boolean(composer),
        parentBarBefore,
        parentBarUp,
        parentBarBack,
      };
    })()`);
    assert.equal(pickRes.bizClicks, 1, 'element pick mask must intercept business button click');
    assert.deepEqual(pickRes.bizPointerEvents, [], `element pick mask leaked pointer events to page: ${JSON.stringify(pickRes.bizPointerEvents)}`);
    assert.equal(pickRes.maskHidden, true, `capture mask must hide after pointerup completes: ${JSON.stringify(pickRes)}`);
    assert.equal(pickRes.composerOpen, true);
    assert.match(pickRes.parentBarBefore, /<button>/, 'decorative <span> inside <button> should promote to <button>');
    assert.match(pickRes.parentBarUp, /<section>.*上移 1 层/, '↑ 选父级 should move to parent <section>');
    assert.match(pickRes.parentBarBack, /<button>/, '回子级 should return to <button>');

    // 2C: Keyboard shortcuts (Enter newline, IME isComposing/keyCode 229 guards, Ctrl+Enter saves) + real PNG attachment
    const kbRes = await abEval(sInter, `(async () => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      const ta = shadow.querySelector('.wf-composer-popover textarea');
      ta.focus();
      // Attach a real 1x1 PNG via DataTransfer into file input
      const bin = atob(${JSON.stringify(TINY_PNG_BASE64)});
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const file = new File([bytes], 'screenshot.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const fileInput = shadow.querySelector('.wf-composer-popover input[type="file"]');
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 120));

      const ta2 = shadow.querySelector('.wf-composer-popover textarea');
      ta2.focus();
      ta2.value = '第一行';
      ta2.dispatchEvent(new Event('input', { bubbles: true }));
      // Plain Enter must NOT save (only newline)
      ta2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, composed: true, cancelable: true }));
      const openAfterPlainEnter = Boolean(shadow.querySelector('.wf-composer-popover'));

      // IME isComposing=true Escape and Ctrl+Enter must NOT close or save
      const imeEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true, cancelable: true, isComposing: true });
      ta2.dispatchEvent(imeEsc);
      const openAfterImeEsc = Boolean(shadow.querySelector('.wf-composer-popover'));

      const ime229Esc = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true, composed: true, cancelable: true });
      Object.defineProperty(ime229Esc, 'keyCode', { value: 229 });
      ta2.dispatchEvent(ime229Esc);
      const openAfter229Esc = Boolean(shadow.querySelector('.wf-composer-popover'));

      const imeSave = new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, composed: true, cancelable: true, isComposing: true });
      ta2.dispatchEvent(imeSave);
      const openAfterImeSave = Boolean(shadow.querySelector('.wf-composer-popover'));

      // Insert second line and save via Ctrl+Enter
      ta2.value = '第一行\\n第二行';
      ta2.dispatchEvent(new Event('input', { bubbles: true }));
      ta2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, composed: true, cancelable: true }));

      return {
        openAfterPlainEnter,
        openAfterImeEsc,
        openAfter229Esc,
        openAfterImeSave,
        openAfterCtrlEnter: Boolean(shadow.querySelector('.wf-composer-popover')),
        state: window.__wf.getState(),
      };
    })()`);
    assert.equal(kbRes.openAfterPlainEnter, true, 'Enter must not save composer');
    assert.equal(kbRes.openAfterImeEsc, true, 'IME isComposing Esc must not close composer');
    assert.equal(kbRes.openAfter229Esc, true, 'IME keyCode 229 Esc must not close composer');
    assert.equal(kbRes.openAfterImeSave, true, 'IME isComposing Ctrl+Enter must not save composer');
    assert.equal(kbRes.openAfterCtrlEnter, false, 'Ctrl+Enter must save and close composer');
    assert.equal(kbRes.state.annotationCount, 1);
    assert.equal(kbRes.state.attachmentCount, 1);

    // 2D: Cross-origin <iframe> click interception + region-fallback
    const frameCenter = await abEval(sInter, `(() => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      shadow.querySelector('[data-wf-tool="element"]').click();
      const r = document.getElementById('xorigin-frame').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await ab(sInter, ['mouse', 'move', String(frameCenter.x), String(frameCenter.y)]);
    await ab(sInter, ['mouse', 'down', 'left']);
    await ab(sInter, ['mouse', 'up', 'left']);
    await delay(100);

    const xoriginRes = await abEval(sInter, `(() => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      const fallbackBadge = shadow.querySelector('.wf-composer-popover .wf-fallback-pill')?.textContent || '';
      const ta = shadow.querySelector('.wf-composer-popover textarea');
      ta.value = '跨源 iframe 降级验证';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      shadow.querySelector('[data-wf-save-note="1"]').click();
      const raw = window.__wf.exportRaw();
      const item = raw.annotations[1];
      return {
        iframeClicks: window.__iframeClicks,
        fallbackBadge,
        tag: item.target.tag,
        precision: item.target.precision,
      };
    })()`);
    assert.equal(xoriginRes.iframeClicks, 0, 'capture mask must block click from reaching cross-origin iframe');
    assert.equal(xoriginRes.fallbackBadge, '区域降级');
    assert.equal(xoriginRes.tag, 'iframe');
    assert.equal(xoriginRes.precision, 'region-fallback');

    // 2D-drag: Dragging .wf-grip across a cross-origin <iframe> tracks smoothly and cleans up on pointerup/blur
    const xDock0 = await abEval(sInter, `(() => {
      const sh = document.getElementById('wf-overlay-host').shadowRoot;
      const g = sh.querySelector('.wf-grip').getBoundingClientRect();
      const d = sh.querySelector('[data-wf-dock="1"]').getBoundingClientRect();
      return { gx: Math.round(g.left + g.width / 2), gy: Math.round(g.top + g.height / 2), top: Math.round(d.top), left: Math.round(d.left) };
    })()`);
    await ab(sInter, ['mouse', 'move', String(xDock0.gx), String(xDock0.gy)]);
    await ab(sInter, ['mouse', 'down', 'left']);
    await ab(sInter, ['mouse', 'move', String(frameCenter.x), String(frameCenter.y)]);
    await ab(sInter, ['mouse', 'up', 'left']);
    await delay(60);
    const xDockAfter = await abEval(sInter, `(() => {
      const sh = document.getElementById('wf-overlay-host').shadowRoot;
      const d = sh.querySelector('[data-wf-dock="1"]').getBoundingClientRect();
      const shield = sh.querySelector('.wf-drag-shield');
      // Verify blur also cleans up drag shield if a drag is interrupted
      const g = sh.querySelector('.wf-grip');
      const gr = g.getBoundingClientRect();
      g.dispatchEvent(new PointerEvent('pointerdown', { button: 0, clientX: gr.left + 4, clientY: gr.top + 4, bubbles: true, composed: true }));
      const shieldVisibleDuringDrag = Boolean(shield && !shield.hidden);
      window.dispatchEvent(new Event('blur'));
      const shieldHiddenAfterBlur = Boolean(!shield || shield.hidden);
      g.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return {
        top: Math.round(d.top),
        shieldHidden: Boolean(!shield || shield.hidden),
        shieldVisibleDuringDrag,
        shieldHiddenAfterBlur,
        iframeClicks: window.__iframeClicks,
      };
    })()`);
    assert.ok(xDock0.top - xDockAfter.top >= 150, `cross-origin iframe dock drag failed: before=${xDock0.top}, after=${xDockAfter.top}`);
    assert.equal(xDockAfter.shieldHidden, true);
    assert.equal(xDockAfter.shieldVisibleDuringDrag, true);
    assert.equal(xDockAfter.shieldHiddenAfterBlur, true);
    assert.equal(xDockAfter.iframeClicks, 0, 'dock drag over cross-origin iframe must not leak clicks into iframe');

    // 2E: Pin hover preview, pin click to edit, capsule quick list, and host-input Esc protection
    const pinAndListRes = await abEval(sInter, `(() => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      const pins = shadow.querySelectorAll('.wf-pin');
      const tip1 = shadow.querySelector('.wf-pin-tooltip')?.textContent || '';
      // Click pin #1 to edit
      pins[0].click();
      const editTa = shadow.querySelector('.wf-composer-popover textarea');
      const editInitial = editTa.value;
      editTa.value = '第一行\\n第二行（已编辑）';
      editTa.dispatchEvent(new Event('input', { bubbles: true }));
      shadow.querySelector('[data-wf-save-note="1"]').click();

      // Open capsule quick list
      shadow.querySelector('[data-wf-list-toggle="1"]').click();
      const listOpenBefore = Boolean(shadow.querySelector('.wf-list-popover'));
      const listItems = shadow.querySelectorAll('.wf-list-popover .wf-note-item').length;

      // Focus host input and press Escape -> quick list MUST stay open!
      const hostInput = document.getElementById('host-input');
      hostInput.focus();
      hostInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, composed: true, cancelable: true }));
      const listOpenAfterHostInputEsc = Boolean(shadow.querySelector('.wf-list-popover'));

      // Blur host input and press Escape -> quick list closes!
      hostInput.blur();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      const listOpenAfterGlobalEsc = Boolean(shadow.querySelector('.wf-list-popover'));

      return {
        pinCount: pins.length,
        tip1,
        editInitial,
        updatedComment: window.__wf.exportRaw().annotations[0].comment,
        listOpenBefore,
        listItems,
        listOpenAfterHostInputEsc,
        listOpenAfterGlobalEsc,
      };
    })()`);
    assert.equal(pinAndListRes.pinCount, 2);
    assert.ok(pinAndListRes.tip1.includes('#1') && pinAndListRes.tip1.includes('第一行'));
    assert.equal(pinAndListRes.editInitial, '第一行\n第二行');
    assert.equal(pinAndListRes.updatedComment, '第一行\n第二行（已编辑）');
    assert.equal(pinAndListRes.listOpenBefore, true);
    assert.equal(pinAndListRes.listItems, 2);
    assert.equal(pinAndListRes.listOpenAfterHostInputEsc, true, 'Esc while host input focused must not close overlay list');
    assert.equal(pinAndListRes.listOpenAfterGlobalEsc, false, 'Esc outside input must close overlay list');

    // 2F: URL redaction across SPA pushState (keep non-sensitive hash, strip query & sensitive hash) + password privacy
    const privacyRes = await abEval(sInter, `(() => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      history.pushState({}, '', '/orders?token=leak123#/orders/456?view=wide');
      shadow.querySelector('[data-wf-tool="page"]').click();
      let ta = shadow.querySelector('.wf-composer-popover textarea');
      ta.value = '非敏感 hash 路由批注';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      shadow.querySelector('[data-wf-save-note="1"]').click();

      history.pushState({}, '', '/callback?code=abc#access_token=secret999');
      shadow.querySelector('[data-wf-tool="page"]').click();
      ta = shadow.querySelector('.wf-composer-popover textarea');
      ta.value = '敏感 hash 剥离批注';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      shadow.querySelector('[data-wf-save-note="1"]').click();

      // Pick password input: must NOT capture its value
      shadow.querySelector('[data-wf-tool="element"]').click();
      const pwdRect = document.getElementById('pwd-input').getBoundingClientRect();
      return { pwdX: Math.round(pwdRect.left + pwdRect.width / 2), pwdY: Math.round(pwdRect.top + pwdRect.height / 2) };
    })()`);
    await ab(sInter, ['mouse', 'move', String(privacyRes.pwdX), String(privacyRes.pwdY)]);
    await ab(sInter, ['mouse', 'down', 'left']);
    await ab(sInter, ['mouse', 'up', 'left']);
    const privacyAfter = await abEval(sInter, `(() => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      const ta = shadow.querySelector('.wf-composer-popover textarea');
      ta.value = '密码框标签间距';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      shadow.querySelector('[data-wf-save-note="1"]').click();
      // Open summary & check offline markdown preview has zero base64
      shadow.querySelector('[data-wf-summary-btn="1"]').click();
      const previewBtn = Array.from(shadow.querySelectorAll('.wf-modal button')).find((b) => b.textContent.includes('预览 Markdown'));
      previewBtn.click();
      const mdPreview = shadow.querySelector('.wf-md-preview').textContent;
      shadow.querySelector('[data-wf-lock-pull-btn="1"]').click();
      const raw = window.__wf.exportRaw();
      return {
        nonSensitivePath: raw.annotations[2].pagePath,
        sensitivePath: raw.annotations[3].pagePath,
        pwdTargetText: raw.annotations[4].target.text,
        mdPreview,
        locked: window.__wf.getState().lockedForPull,
      };
    })()`);
    assert.equal(privacyAfter.nonSensitivePath, '/orders#/orders/456');
    assert.equal(privacyAfter.sensitivePath, '/callback');
    assert.ok(!privacyAfter.pwdTargetText.includes('super-secret-pwd'), 'must never capture password input value');
    assert.ok(privacyAfter.mdPreview.includes('[image: screenshot.png (未随纯文本复制，请通过导出 JSON 或本地接收器提交)]'));
    assert.ok(!/data:image\/|iVBORw0KGgo/.test(privacyAfter.mdPreview), 'offline markdown must contain zero base64');
    assert.equal(privacyAfter.locked, true);

    // 2G: Pipe `agent-browser --session $S eval "window.__wf.exportRaw()"` directly into `ingest --stdin --json`
    const rawEvalOutput = await ab(sInter, ['eval', 'window.__wf.exportRaw()']);
    const ingestOut = join(workDir, 'ingest-out');
    const ingestRes = await runCliJson(['ingest', '--out', ingestOut, '--stdin'], rawEvalOutput);
    assert.equal(ingestRes.code, 0, ingestRes.stdout + ingestRes.stderr);
    assert.equal(ingestRes.receipt.ok, true);
    assert.equal(ingestRes.receipt.batchId, 'batch-001');
    assert.equal(ingestRes.receipt.annotationCount, 5);
    assert.equal(ingestRes.receipt.attachmentCount, 1);
    assert.ok(!/data:image\/|iVBORw0KGgo/.test(ingestRes.stdout), 'ingest CLI stdout must contain zero base64');
    const ingestedMd = await readFile(ingestRes.receipt.markdownPath, 'utf8');
    const ingestedJson = JSON.parse(await readFile(ingestRes.receipt.jsonPath, 'utf8'));
    assert.ok(!/data:image\/|iVBORw0KGgo/.test(ingestedMd), 'persisted .md must contain zero base64');
    assert.match(ingestedMd, /\.\.\/attachments\/[\w-]+\.png/);
    assert.equal(ingestedJson.verdictSemantics, 'feedback-only');
    assert.equal(ingestedJson.annotations[2].pagePath, '/orders#/orders/456');
    assert.equal(ingestedJson.annotations[3].pagePath, '/callback');

    // 2H: Same-origin hard reload restores text draft and marks missing image cleanly (blocking lockForPull & exportRaw)
    await ab(sInter, ['reload']);
    await delay(200);
    const reloadRes = await abEval(sInter, `(() => {
      const state = window.__wf.getState();
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      shadow.querySelector('[data-wf-summary-btn="1"]').click();
      const banner = shadow.querySelector('.wf-modal .wf-banner.is-warn')?.textContent || '';
      const lockDisabled = Boolean(shadow.querySelector('[data-wf-lock-pull-btn="1"]')?.disabled);
      const lockResult = window.__wf.lockForPull();
      let exportError = null;
      try { window.__wf.exportRaw(); } catch (err) { exportError = err && err.message ? err.message : String(err); }
      return {
        annotationCount: state.annotationCount,
        hasMissingAttachments: state.hasMissingAttachments,
        banner,
        lockDisabled,
        lockResult,
        lockedAfter: window.__wf.getState().lockedForPull,
        exportError,
      };
    })()`);
    assert.equal(reloadRes.annotationCount, 5, 'same-origin reload should restore text drafts from sessionStorage');
    assert.equal(reloadRes.hasMissingAttachments, true, 'reload should flag missing image attachments');
    assert.equal(reloadRes.lockDisabled, true, 'missing image attachments must block delivery');
    assert.equal(reloadRes.lockResult.ok, false);
    assert.equal(reloadRes.lockResult.locked, false);
    assert.equal(reloadRes.lockResult.code, 'missingAttachments');
    assert.equal(reloadRes.lockedAfter, false);
    assert.ok(reloadRes.exportError && reloadRes.exportError.includes('missingAttachments'), 'exportRaw must throw on missing attachments');

    assert.equal((await abErrors(sInter)).length, 0, 'interactive scenario had page errors');
    assert.equal((await abConsoleErrors(sInter)).length, 0, 'interactive scenario had console errors');
    logStep('Scenario 2: Interactive mask, shortcuts/IME, pins, privacy, exportRaw->ingest & reload', '5 annotations + 1 PNG persisted with zero base64');

    // -------------------------------------------------------------------------
    // Scenario 3: file:// compare.html (1440x900) full-viewport, independent srcdoc A<->B
    //   state preservation, ←/→ editable+IME guard, and real OPTIONS CORS+PNA direct receiver submit
    // -------------------------------------------------------------------------
    const candAFile = join(workDir, 'cand-a.html');
    const candBFile = join(workDir, 'cand-b.html');
    const compareFile = join(workDir, 'compare.html');
    await writeFile(candAFile, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      body{margin:0;padding:24px;min-height:2200px;background:#ffffff;color:#111;font-family:sans-serif}
      .spacer{height:360px}
      #cand-a-btn{padding:10px 18px;background:#2563eb;color:#fff;border:0;border-radius:6px}
    </style></head><body>
      <h1>候选方案 A：工作台布局</h1>
      <div class="spacer"></div>
      <input id="cand-a-input" type="text" placeholder="方案 A 筛选输入">
      <button id="cand-a-btn">方案 A 主按钮</button>
    </body></html>`);
    await writeFile(candBFile, `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      body{margin:0;padding:24px;min-height:2200px;background:#f8fafc;color:#0f172a;font-family:sans-serif}
      .spacer{height:520px}
      #cand-b-btn{padding:10px 18px;background:#0f766e;color:#fff;border:0;border-radius:6px}
    </style></head><body>
      <h1>候选方案 B：时间轴布局</h1>
      <div class="spacer"></div>
      <input id="cand-b-input" type="text" placeholder="方案 B 筛选输入">
      <button id="cand-b-btn">方案 B 主按钮</button>
    </body></html>`);

    const packRes = await runCliJson([
      'pack',
      '--candidate', `A:方案 A 工作台=${candAFile}`,
      '--candidate', `B:方案 B 时间轴=${candBFile}`,
      '--selection-mode', 'multi',
      '--revision', 'r1',
      '--title', '多候选对比实测',
      '--out', compareFile,
    ]);
    assert.equal(packRes.code, 0, packRes.stdout + packRes.stderr);

    const receiverOut = join(workDir, 'receiver-out');
    const rxStart = await runCliJson(['receiver', 'start', '--out', receiverOut, '--ttl-minutes', '5']);
    assert.equal(rxStart.code, 0, rxStart.stdout + rxStart.stderr);
    const rxSessionFile = JSON.parse(await readFile(join(receiverOut, 'session.json'), 'utf8'));
    receivers.push({ outDir: receiverOut, pid: rxSessionFile.pid });

    const sCompare = newSession('compare');
    await ab(sCompare, ['open', pathToFileURL(compareFile).href]);
    await ab(sCompare, ['set', 'viewport', '1440', '900']);
    await delay(300);

    const layoutCheck = await abEval(sCompare, `(() => {
      const frames = Array.from(document.querySelectorAll('iframe.wf-candidate-frame'));
      return frames.map((f) => {
        const r = f.getBoundingClientRect();
        const cs = getComputedStyle(f);
        return {
          id: f.getAttribute('data-candidate-id'),
          w: Math.round(r.width),
          h: Math.round(r.height),
          visibility: cs.visibility,
          display: cs.display,
        };
      });
    })()`);
    assert.equal(layoutCheck.length, 2);
    assert.deepEqual(layoutCheck[0], { id: 'A', w: 1440, h: 900, visibility: 'visible', display: 'block' });
    assert.deepEqual(layoutCheck[1], { id: 'B', w: 1440, h: 900, visibility: 'hidden', display: 'block' });

    // Regression: dragging .wf-grip across full-screen srcdoc <iframe> must track smoothly (>=150px),
    // release listeners cleanly on pointerup, and reset to bottom-center on dblclick
    const cmpDock0 = await abEval(sCompare, `(() => {
      const sh = document.getElementById('wf-overlay-host').shadowRoot;
      const g = sh.querySelector('.wf-grip').getBoundingClientRect();
      const d = sh.querySelector('[data-wf-dock="1"]').getBoundingClientRect();
      return {
        gx: Math.round(g.left + g.width / 2),
        gy: Math.round(g.top + g.height / 2),
        top: Math.round(d.top),
        left: Math.round(d.left),
      };
    })()`);
    await ab(sCompare, ['mouse', 'move', String(cmpDock0.gx), String(cmpDock0.gy)]);
    await ab(sCompare, ['mouse', 'down', 'left']);
    await ab(sCompare, ['mouse', 'move', String(cmpDock0.gx), String(cmpDock0.gy - 6)]);
    await ab(sCompare, ['mouse', 'move', String(cmpDock0.gx + 90), String(cmpDock0.gy - 160)]);
    await ab(sCompare, ['mouse', 'up', 'left']);
    await delay(80);
    const cmpDockDragged = await abEval(sCompare, `(() => {
      const sh = document.getElementById('wf-overlay-host').shadowRoot;
      const d = sh.querySelector('[data-wf-dock="1"]').getBoundingClientRect();
      const shield = sh.querySelector('.wf-drag-shield');
      return {
        top: Math.round(d.top),
        left: Math.round(d.left),
        shieldHidden: shield ? shield.hidden : true,
      };
    })()`);
    assert.ok(
      cmpDock0.top - cmpDockDragged.top >= 120,
      `compare.html dock drag stalled over iframe: beforeTop=${cmpDock0.top}, afterTop=${cmpDockDragged.top}`,
    );
    assert.ok(
      cmpDockDragged.left - cmpDock0.left >= 50,
      `compare.html dock horizontal drag stalled over iframe: beforeLeft=${cmpDock0.left}, afterLeft=${cmpDockDragged.left}`,
    );
    assert.equal(cmpDockDragged.shieldHidden, true, 'drag shield must hide after pointerup');

    // Verify no leaked pointermove listener keeps dragging dock after mouse up
    await ab(sCompare, ['mouse', 'move', String(cmpDock0.gx - 120), String(cmpDock0.gy - 280)]);
    await delay(60);
    const cmpDockAfterIdleMove = await abEval(sCompare, `(() => {
      const d = document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-dock="1"]').getBoundingClientRect();
      return { top: Math.round(d.top), left: Math.round(d.left) };
    })()`);
    assert.deepEqual(cmpDockAfterIdleMove, { top: cmpDockDragged.top, left: cmpDockDragged.left }, 'dock must not move after pointerup');

    // Double-click .wf-grip to reset dock back to bottom-center
    await abEval(sCompare, `(() => {
      document.getElementById('wf-overlay-host').shadowRoot.querySelector('.wf-grip').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      return true;
    })()`);
    await delay(80);
    const cmpDockReset = await abEval(sCompare, `(() => {
      const d = document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-dock="1"]').getBoundingClientRect();
      return { top: Math.round(d.top), left: Math.round(d.left) };
    })()`);
    assert.ok(
      Math.abs(cmpDockReset.top - cmpDock0.top) <= 4 && Math.abs(cmpDockReset.left - cmpDock0.left) <= 4,
      `dblclick reset failed: before=${JSON.stringify(cmpDock0)}, reset=${JSON.stringify(cmpDockReset)}`,
    );

    // Scroll & fill input inside Frame A, test ArrowRight blocked when input focused or IME composing
    const frameARes = await abEval(sCompare, `(() => {
      const frameA = document.querySelector('iframe[data-candidate-id="A"]');
      const winA = frameA.contentWindow;
      const docA = frameA.contentDocument;
      winA.scrollTo(0, 320);
      const inpA = docA.getElementById('cand-a-input');
      inpA.focus();
      inpA.value = '草稿A未提交';
      inpA.dispatchEvent(new Event('input', { bubbles: true }));
      // ArrowRight while input focused in frame A must NOT switch candidate
      inpA.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      const afterInputArrow = window.__wf.getState().activeCandidateId;
      // IME composing ArrowRight on host must NOT switch candidate
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true, isComposing: true }));
      const afterImeArrow = window.__wf.getState().activeCandidateId;
      // Blur and switch to B via ArrowRight
      inpA.blur();
      winA.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      return {
        scrollA: Math.round(winA.scrollY),
        afterInputArrow,
        afterImeArrow,
      };
    })()`);
    await delay(150);
    const activeAfterSwitchB = await abEval(sCompare, 'window.__wf.getState().activeCandidateId');
    assert.ok(frameARes.scrollA >= 300, `expected Frame A scrollY >= 300, got ${frameARes.scrollA}`);
    assert.equal(frameARes.afterInputArrow, 'A', 'ArrowRight while candidate input focused must not switch');
    assert.equal(frameARes.afterImeArrow, 'A', 'IME ArrowRight must not switch candidate');
    assert.equal(activeAfterSwitchB, 'B', 'ArrowRight outside input should switch A -> B');

    // Scroll, fill input, and create an element annotation inside Frame B
    const btnBCenter = await abEval(sCompare, `(() => {
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const winB = frameB.contentWindow;
      const docB = frameB.contentDocument;
      winB.scrollTo(0, 480);
      const inpB = docB.getElementById('cand-b-input');
      inpB.value = '草稿B未提交';
      document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-tool="element"]').click();
      const r = docB.getElementById('cand-b-btn').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await delay(100);
    await ab(sCompare, ['mouse', 'move', String(btnBCenter.x), String(btnBCenter.y)]);
    await ab(sCompare, ['mouse', 'down', 'left']);
    await ab(sCompare, ['mouse', 'up', 'left']);
    await delay(120);
    await abEval(sCompare, `(() => {
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const shadowB = frameB.contentDocument.getElementById('wf-overlay-host').shadowRoot;
      const ta = shadowB.querySelector('.wf-composer-popover textarea');
      ta.value = '候选B按钮反馈';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      shadowB.querySelector('[data-wf-save-note="1"]').click();
      return true;
    })()`);
    await delay(150);

    // Switch back to A via ArrowLeft and verify Frame A preserved scrollY and input value, then annotate A
    const backARes = await abEval(sCompare, `(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      const frameA = document.querySelector('iframe[data-candidate-id="A"]');
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      return {
        active: window.__wf.getState().activeCandidateId,
        scrollA: Math.round(frameA.contentWindow.scrollY),
        valA: frameA.contentDocument.getElementById('cand-a-input').value,
        scrollB: Math.round(frameB.contentWindow.scrollY),
        valB: frameB.contentDocument.getElementById('cand-b-input').value,
      };
    })()`);
    assert.equal(backARes.active, 'A');
    assert.ok(backARes.scrollA >= 300, `Frame A lost scroll state: ${backARes.scrollA}`);
    assert.equal(backARes.valA, '草稿A未提交', 'Frame A lost form input state');
    assert.ok(backARes.scrollB >= 450, `Frame B lost scroll state: ${backARes.scrollB}`);
    assert.equal(backARes.valB, '草稿B未提交', 'Frame B lost form input state');

    const btnACenter = await abEval(sCompare, `(() => {
      document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-tool="element"]').click();
      const docA = document.querySelector('iframe[data-candidate-id="A"]').contentDocument;
      const r = docA.getElementById('cand-a-btn').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await delay(100);
    await ab(sCompare, ['mouse', 'move', String(btnACenter.x), String(btnACenter.y)]);
    await ab(sCompare, ['mouse', 'down', 'left']);
    await ab(sCompare, ['mouse', 'up', 'left']);
    await delay(120);
    await abEval(sCompare, `(() => {
      const docA = document.querySelector('iframe[data-candidate-id="A"]').contentDocument;
      const shadowA = docA.getElementById('wf-overlay-host').shadowRoot;
      const ta = shadowA.querySelector('.wf-composer-popover textarea');
      ta.value = '候选A按钮反馈';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      shadowA.querySelector('[data-wf-save-note="1"]').click();
      return true;
    })()`);
    await delay(150);

    // Open summary modal, select multi preference A+B, paste pairCode, connect, and submit via real OPTIONS CORS+PNA!
    const pairAndSubmit = await abEval(sCompare, `(async () => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      shadow.querySelector('[data-wf-summary-btn="1"]').click();
      const toastEl = shadow.querySelector('.wf-toast');
      const toastHiddenOnSummaryOpen = Boolean(!toastEl || toastEl.hidden);
      const modalText = shadow.querySelector('.wf-modal').textContent;
      const prefChips = Array.from(shadow.querySelectorAll('.wf-pref-chip'));
      prefChips[0].click();
      prefChips[1].click();
      shadow.querySelector('[data-wf-pair-toggle="1"]').click();
      const pairInput = shadow.querySelector('.wf-pair-row input');
      pairInput.value = ${JSON.stringify(rxStart.receipt.pairCode)};
      pairInput.dispatchEvent(new Event('input', { bubbles: true }));
      const connectBtn = shadow.querySelector('.wf-pair-row button');
      connectBtn.click();
      for (let i = 0; i < 40; i++) {
        if (window.__wf.getState().receiverConnected) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const connected = window.__wf.getState().receiverConnected;
      const submitBtn = shadow.querySelector('[data-wf-submit-btn="1"]');
      submitBtn.click();
      let banner = '';
      for (let i = 0; i < 40; i++) {
        banner = shadow.querySelector('.wf-modal .wf-banner.is-ok')?.textContent || '';
        if (banner.includes('batch-001')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        hasApprovalWord: /批准|已通过/.test(modalText),
        toastHiddenOnSummaryOpen,
        connected,
        banner,
        remainingCount: window.__wf.getState().annotationCount,
      };
    })()`);
    assert.equal(pairAndSubmit.hasApprovalWord, false);
    assert.equal(pairAndSubmit.toastHiddenOnSummaryOpen, true, 'stale toast must clear when opening summary modal');
    assert.equal(pairAndSubmit.connected, true, 'file:// compare.html failed to pair with receiver over CORS+PNA');
    assert.ok(pairAndSubmit.banner.includes('batch-001'), `unexpected submit banner: ${pairAndSubmit.banner}`);
    assert.equal(pairAndSubmit.remainingCount, 0, 'submitted annotations should clear after delivery');

    const persistedCompare = JSON.parse(await readFile(join(receiverOut, 'batches', 'batch-001.json'), 'utf8'));
    assert.equal(persistedCompare.source, 'compare-shell');
    assert.equal(persistedCompare.verdictSemantics, 'feedback-only');
    assert.deepEqual(persistedCompare.preference, { status: 'preferred', mode: 'multi', candidateIds: ['A', 'B'] });
    assert.deepEqual(persistedCompare.annotations.map((a) => ({ c: a.candidateId, text: a.comment })), [
      { c: 'B', text: '候选B按钮反馈' },
      { c: 'A', text: '候选A按钮反馈' },
    ]);
    assert.equal((await abErrors(sCompare)).length, 0, 'compare.html scenario had page errors');
    assert.equal((await abConsoleErrors(sCompare)).length, 0, 'compare.html scenario had console errors');
    logStep('Scenario 3: file:// compare.html (1440x900) + CORS/PNA receiver', 'A<->B preserved scroll+input, batch-001 persisted with candidateIds B & A');

    // -------------------------------------------------------------------------
    // Scenario 4: 390x844 narrow viewport zero horizontal overflow
    // -------------------------------------------------------------------------
    await ab(sCompare, ['set', 'viewport', '390', '844']);
    await delay(150);
    const narrowCompare = await abEval(sCompare, `(() => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      const dock = shadow.querySelector('[data-wf-dock="1"]');
      const dockRect = dock.getBoundingClientRect();
      const modal = shadow.querySelector('.wf-modal');
      const modalRect = modal ? modal.getBoundingClientRect() : null;
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        dockLeft: Math.round(dockRect.left),
        dockRight: Math.round(dockRect.right),
        modalLeft: modalRect ? Math.round(modalRect.left) : 0,
        modalRight: modalRect ? Math.round(modalRect.right) : 0,
      };
    })()`);
    assert.ok(narrowCompare.scrollW <= narrowCompare.innerW, `compare.html horizontal overflow: ${JSON.stringify(narrowCompare)}`);
    assert.ok(narrowCompare.dockLeft >= 0 && narrowCompare.dockRight <= narrowCompare.innerW, `dock overflow: ${JSON.stringify(narrowCompare)}`);
    assert.ok(narrowCompare.modalLeft >= 0 && narrowCompare.modalRight <= narrowCompare.innerW, `modal overflow: ${JSON.stringify(narrowCompare)}`);

    await ab(sCsp, ['set', 'viewport', '390', '844']);
    await delay(100);
    const narrowSingle = await abEval(sCsp, `(() => {
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      const dockRect = shadow.querySelector('[data-wf-dock="1"]').getBoundingClientRect();
      return {
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        dockLeft: Math.round(dockRect.left),
        dockRight: Math.round(dockRect.right),
      };
    })()`);
    assert.ok(narrowSingle.scrollW <= narrowSingle.innerW, `single-page overflow: ${JSON.stringify(narrowSingle)}`);
    assert.ok(narrowSingle.dockLeft >= 0 && narrowSingle.dockRight <= narrowSingle.innerW, `single dock overflow: ${JSON.stringify(narrowSingle)}`);
    logStep('Scenario 4: 390x844 narrow viewport', '0 horizontal overflow on both compare.html and single-page');

    // -------------------------------------------------------------------------
    // Scenario 5: Dirty-form page eval --stdin no-reload injection + idempotent repeat injection
    // -------------------------------------------------------------------------
    const sDirty = newSession('dirty');
    await ab(sDirty, ['open', `${primaryServer.origin}/dirty-form`]);
    await ab(sDirty, ['set', 'viewport', '1280', '800']);
    await abEval(sDirty, `(() => {
      window.__pageNonce = 'alive-123';
      document.getElementById('dirty-name').value = '未提交用户名';
      document.getElementById('dirty-note').value = '重要草稿内容';
      return true;
    })()`);

    const overlaySource = await readFile(OVERLAY_PATH, 'utf8');
    // First single-tab injection via eval --stdin
    await ab(sDirty, ['eval', '--stdin'], { stdin: overlaySource });
    const afterFirst = await abEval(sDirty, `(() => ({
      nonce: window.__pageNonce,
      nameVal: document.getElementById('dirty-name').value,
      noteVal: document.getElementById('dirty-note').value,
      hostCount: document.querySelectorAll('#wf-overlay-host').length,
      dockCount: document.getElementById('wf-overlay-host')?.shadowRoot?.querySelectorAll('[data-wf-dock="1"]').length || 0,
    }))()`);
    assert.equal(afterFirst.nonce, 'alive-123');
    assert.equal(afterFirst.nameVal, '未提交用户名');
    assert.equal(afterFirst.noteVal, '重要草稿内容');
    assert.equal(afterFirst.hostCount, 1);
    assert.equal(afterFirst.dockCount, 1);

    // Second repeat injection: must be idempotent, no duplicate hosts or capsules
    await ab(sDirty, ['eval', '--stdin'], { stdin: overlaySource });
    const afterSecond = await abEval(sDirty, `(() => ({
      nonce: window.__pageNonce,
      nameVal: document.getElementById('dirty-name').value,
      noteVal: document.getElementById('dirty-note').value,
      hostCount: document.querySelectorAll('#wf-overlay-host').length,
      dockCount: document.getElementById('wf-overlay-host')?.shadowRoot?.querySelectorAll('[data-wf-dock="1"]').length || 0,
    }))()`);
    assert.deepEqual(afterSecond, afterFirst);
    assert.equal((await abErrors(sDirty)).length, 0);
    assert.equal((await abConsoleErrors(sDirty)).length, 0);
    logStep('Scenario 5: Dirty-form eval --stdin & idempotent repeat injection', 'form values & nonce preserved, hostCount=1, dockCount=1');

    // -------------------------------------------------------------------------
    // Scenario 6A: Pre-DOMContentLoaded double --init-script mount guard
    // -------------------------------------------------------------------------
    const doubleInitFile = join(workDir, 'double-init.js');
    await writeFile(doubleInitFile, `window.__docElAtInit = Boolean(document.documentElement);\n${overlaySource}\n;\n${overlaySource}\n`);
    const sEarly = newSession('early-double');
    await ab(sEarly, ['--init-script', doubleInitFile, 'open', `${primaryServer.origin}/dirty-form`]);
    const earlyCheck = await abEval(sEarly, `({
      docElAtInit: window.__docElAtInit,
      hostCount: document.querySelectorAll('#wf-overlay-host').length,
      dockCount: Array.from(document.querySelectorAll('#wf-overlay-host')).reduce((n, h) => n + (h.shadowRoot ? h.shadowRoot.querySelectorAll('[data-wf-dock="1"]').length : 0), 0),
    })`);
    assert.equal(earlyCheck.docElAtInit, false, 'init-script should execute before documentElement exists');
    assert.equal(earlyCheck.hostCount, 1, 'pre-DOMContentLoaded repeat injection must mount exactly 1 host');
    assert.equal(earlyCheck.dockCount, 1, 'pre-DOMContentLoaded repeat injection must mount exactly 1 dock');
    logStep('Scenario 6A: Pre-DOMContentLoaded double --init-script guard', 'docElAtInit=false, hostCount=1, dockCount=1');

    // -------------------------------------------------------------------------
    // Scenario 6B: Exact 10 MiB (10,485,760 B) accepted vs 10,485,761 B rejected,
    //   plus strict img-src 'none' thumbnail fallback badge (zero broken <img>)
    // -------------------------------------------------------------------------
    const sImgEdge = newSession('img-edge');
    await ab(sImgEdge, ['open', `${primaryServer.origin}/dirty-form`]);
    await ab(sImgEdge, ['eval', '--stdin'], { stdin: overlaySource });
    const exact10Check = await abEval(sImgEdge, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-tool="page"]').click();
      const ta = root.querySelector('textarea');
      ta.value = 'Exact 10 MiB boundary test';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      const pngSig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

      // 10,485,761 bytes must be rejected
      const overBuf = new Uint8Array(10 * 1024 * 1024 + 1);
      overBuf.set(pngSig, 0);
      const dtOver = new DataTransfer();
      dtOver.items.add(new File([overBuf], 'over-10mib.png', { type: 'image/png' }));
      const inp = root.querySelector('input[type="file"]');
      inp.files = dtOver.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 150));
      const overErr = root.querySelector('.wf-inline-error')?.textContent || null;
      const thumbsAfterOver = root.querySelectorAll('.wf-thumb-item').length;

      // Exact 10,485,760 bytes must be accepted through composer, lock & download
      const exactBuf = new Uint8Array(10 * 1024 * 1024);
      exactBuf.set(pngSig, 0);
      const dtExact = new DataTransfer();
      dtExact.items.add(new File([exactBuf], 'exact-10mib.png', { type: 'image/png' }));
      inp.files = dtExact.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 1200));
      const exactErr = root.querySelector('.wf-inline-error')?.textContent || null;
      const thumbsAfterExact = root.querySelectorAll('.wf-thumb-item').length;
      root.querySelector('[data-wf-save-note="1"]').click();
      root.querySelector('[data-wf-summary-btn="1"]').click();
      root.querySelector('[data-wf-lock-pull-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 120));
      const lockBanner = root.querySelector('.wf-banner')?.textContent || '';
      root.querySelector('[data-wf-download-json-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const dlBanner = root.querySelector('.wf-banner')?.textContent || '';
      return { overErr, thumbsAfterOver, exactErr, thumbsAfterExact, lockBanner, dlBanner };
    })()`);
    assert.ok(exact10Check.overErr && exact10Check.overErr.includes('10 MiB'), `10,485,761 B must be rejected: ${JSON.stringify(exact10Check)}`);
    assert.equal(exact10Check.thumbsAfterOver, 0);
    assert.equal(exact10Check.exactErr, null);
    assert.equal(exact10Check.thumbsAfterExact, 1);
    assert.ok(exact10Check.lockBanner.includes('已锁定'), `exact 10 MiB lock failed: ${exact10Check.lockBanner}`);
    assert.ok(exact10Check.dlBanner.includes('已下载'), `exact 10 MiB download failed: ${exact10Check.dlBanner}`);
    const exact10Raw = await ab(sImgEdge, ['eval', 'window.__wf.exportRaw()']);
    const exact10Ingest = await runCliJson(['ingest', '--out', join(workDir, 'fb-10mib'), '--stdin'], exact10Raw);
    assert.equal(exact10Ingest.code, 0, exact10Ingest.stdout + exact10Ingest.stderr);
    assert.equal(exact10Ingest.receipt.attachmentCount, 1);

    // Strict img-src 'none' thumbnail fallback badge in sCsp (after Scenario 1/4 already passed)
    const cspThumb = await abEval(sCsp, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const closeModal = root.querySelector('button[aria-label="关闭汇总卡"]');
      if (closeModal) closeModal.click();
      root.querySelector('[data-wf-tool="page"]').click();
      const bin = Uint8Array.from(atob(${JSON.stringify(TINY_PNG_BASE64)}), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([bin], 'csp-shot.png', { type: 'image/png' }));
      const inp = root.querySelector('input[type="file"]');
      inp.files = dt.files;
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 250));
      const imgCount = root.querySelectorAll('.wf-thumb-img').length;
      const fallbackText = root.querySelector('.wf-thumb-fallback')?.textContent || '';
      const ta = root.querySelector('textarea');
      ta.value = 'Strict CSP image fallback';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      const raw = window.__wf.exportRaw();
      return { imgCount, fallbackText, keptB64: raw.annotations[0]?.attachments[0]?.dataBase64 === ${JSON.stringify(TINY_PNG_BASE64)} };
    })()`);
    assert.equal(cspThumb.imgCount, 0, 'broken <img> must degrade to DOM badge under img-src none');
    assert.match(cspThumb.fallbackText, /\d+\s*B/);
    assert.equal(cspThumb.keptB64, true, 'original image dataBase64 must stay intact for submission');
    logStep('Scenario 6B: Exact 10 MiB boundary + img-src none thumbnail badge', '10485760 B passed ingest, 10485761 B rejected, CSP badge preserved image');

    // -------------------------------------------------------------------------
    // Scenario 6C: Multi-round idempotencyKey reuse (unchanged) & rotation (clear/edit)
    // -------------------------------------------------------------------------
    const sRounds = newSession('rounds');
    await ab(sRounds, ['open', `${primaryServer.origin}/dirty-form`]);
    await ab(sRounds, ['eval', '--stdin'], { stdin: overlaySource });
    const round1Info = await abEval(sRounds, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-tool="page"]').click();
      const ta = root.querySelector('textarea');
      ta.value = 'Round 1 note';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      root.querySelector('[data-wf-summary-btn="1"]').click();
      root.querySelector('[data-wf-lock-pull-btn="1"]').click();
      const k1 = window.__wf.exportRaw().idempotencyKey;
      // Unlock and immediately re-lock without editing -> must keep same key for dedup
      root.querySelector('[data-wf-lock-pull-btn="1"]').click();
      root.querySelector('[data-wf-lock-pull-btn="1"]').click();
      const k1Same = window.__wf.exportRaw().idempotencyKey;
      return { k1, k1Same };
    })()`);
    assert.equal(round1Info.k1, round1Info.k1Same, 'unchanged re-lock must reuse idempotencyKey');
    const roundsOut = join(workDir, 'fb-rounds');
    const r1Raw = await ab(sRounds, ['eval', 'window.__wf.exportRaw()']);
    const r1Ing1 = await runCliJson(['ingest', '--out', roundsOut, '--stdin'], r1Raw);
    const r1Ing2 = await runCliJson(['ingest', '--out', roundsOut, '--stdin'], r1Raw);
    assert.equal(r1Ing1.code, 0);
    assert.equal(r1Ing1.receipt.batchId, 'batch-001');
    assert.equal(r1Ing2.receipt.deduplicated, true);

    const round2Info = await abEval(sRounds, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      // Editing summaryNote after lock must unlock and rotate idempotencyKey
      const sumTa = root.querySelector('[data-wf-summary-note="1"]');
      sumTa.value = 'edited after lock';
      sumTa.dispatchEvent(new Event('input', { bubbles: true }));
      const keyAfterEdit = window.__wf.getState().idempotencyKey;
      const lockedAfterEdit = window.__wf.getState().lockedForPull;

      // Clear all must also rotate key for Round 2
      Array.from(root.querySelectorAll('button')).find((b) => b.textContent.includes('清空全部')).click();
      root.querySelector('[data-wf-tool="page"]').click();
      const ta = root.querySelector('textarea');
      ta.value = 'Round 2 fresh note';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      root.querySelector('[data-wf-summary-btn="1"]').click();
      root.querySelector('[data-wf-lock-pull-btn="1"]').click();
      const k2 = window.__wf.exportRaw().idempotencyKey;
      return { keyAfterEdit, lockedAfterEdit, k2 };
    })()`);
    assert.equal(round2Info.lockedAfterEdit, false);
    assert.notEqual(round2Info.keyAfterEdit, round1Info.k1, 'editing after lock must rotate idempotencyKey');
    assert.notEqual(round2Info.k2, round1Info.k1, 'clearAll must rotate idempotencyKey');
    assert.notEqual(round2Info.k2, round2Info.keyAfterEdit);
    const r2Raw = await ab(sRounds, ['eval', 'window.__wf.exportRaw()']);
    const r2Ing = await runCliJson(['ingest', '--out', roundsOut, '--stdin'], r2Raw);
    assert.equal(r2Ing.code, 0, r2Ing.stdout + r2Ing.stderr);
    assert.equal(r2Ing.receipt.batchId, 'batch-002');
    logStep('Scenario 6C: Multi-round idempotencyKey reuse & rotation', 'unchanged dedup + post-edit/clearAll rotation -> batch-002');

    // -------------------------------------------------------------------------
    // Scenario 6D: Slow in-flight submit protects edits (disables controls + frozen snapshot diff)
    // -------------------------------------------------------------------------
    const slowToken = 'a'.repeat(64);
    const slowServer = await listenServer((req, res) => {
      const corsHeaders = {
        'Access-Control-Allow-Origin': req.headers.origin || '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Private-Network': 'true',
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }
      if (req.url === '/health') {
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionId: 'slow-1', expiresAt: '2099-01-01T00:00:00.000Z', batchCount: 0, outLabel: 'slow' }));
        return;
      }
      if (req.url === '/batches' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          setTimeout(() => {
            res.writeHead(201, { ...corsHeaders, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, batchId: 'batch-001', deduplicated: false }));
          }, 380);
        });
        return;
      }
      res.writeHead(404, corsHeaders);
      res.end();
    });
    servers.push(slowServer);
    const slowIn = join(workDir, 'slow-in.html');
    const slowPacked = join(workDir, 'slow-packed.html');
    await writeFile(slowIn, '<!doctype html><html><body><h1>Slow Receiver Test</h1></body></html>');
    await runCliJson(['pack', '--input', slowIn, '--out', slowPacked, '--title', '慢回执保护']);
    const sSlow = newSession('slow-submit');
    await ab(sSlow, ['open', pathToFileURL(slowPacked).href]);
    const slowRes = await abEval(sSlow, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-tool="page"]').click();
      let ta = root.querySelector('textarea');
      ta.value = 'Submitted note #1';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();

      root.querySelector('[data-wf-summary-btn="1"]').click();
      root.querySelector('[data-wf-pair-toggle="1"]').click();
      const pairInput = root.querySelector('.wf-pair-row input');
      pairInput.value = ${JSON.stringify(`http://127.0.0.1:${slowServer.port}#${slowToken}`)};
      pairInput.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('.wf-pair-row button').click();
      for (let i = 0; i < 40; i++) {
        if (window.__wf.getState().receiverConnected) break;
        await new Promise((r) => setTimeout(r, 30));
      }
      const keyBefore = window.__wf.getState().idempotencyKey;

      // Start slow submit
      root.querySelector('[data-wf-submit-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 40));

      // Verify summary card mutation controls are disabled during flight
      const sumTa = root.querySelector('[data-wf-summary-note="1"]');
      const editDisabled = Boolean(root.querySelector('button[aria-label="编辑批注"]')?.disabled);
      const delDisabled = Boolean(root.querySelector('button[aria-label="删除批注"]')?.disabled);
      const clearDisabled = Boolean(Array.from(root.querySelectorAll('button')).find((b) => b.textContent.includes('清空全部'))?.disabled);
      const addPageDisabled = Boolean(Array.from(root.querySelectorAll('button')).find((b) => b.textContent.includes('补充整页意见'))?.disabled);
      const sumTaDisabled = Boolean(sumTa?.disabled);

      // Simulate concurrent in-flight edits: modify summaryNote + close modal and add a brand-new annotation #2
      sumTa.value = '在途新增总备注';
      sumTa.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('button[aria-label="关闭汇总卡"]').click();
      root.querySelector('[data-wf-tool="page"]').click();
      ta = root.querySelector('textarea');
      ta.value = 'In-flight new note #2';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();

      // Wait for slow response to land
      await new Promise((r) => setTimeout(r, 500));
      const rawAfter = window.__wf.exportRaw();
      return {
        editDisabled, delDisabled, clearDisabled, addPageDisabled, sumTaDisabled,
        keyBefore,
        keyAfter: rawAfter.idempotencyKey,
        remainingComments: rawAfter.annotations.map((a) => a.comment),
        remainingSummaryNote: rawAfter.summaryNote,
      };
    })()`);
    assert.equal(slowRes.editDisabled, true, 'edit button must be disabled during submit');
    assert.equal(slowRes.delDisabled, true, 'delete button must be disabled during submit');
    assert.equal(slowRes.clearDisabled, true, 'clear-all button must be disabled during submit');
    assert.equal(slowRes.addPageDisabled, true, '+page button must be disabled during submit');
    assert.equal(slowRes.sumTaDisabled, true, 'summary note textarea must be disabled during submit');
    assert.deepEqual(slowRes.remainingComments, ['In-flight new note #2'], 'submitted #1 must clear while in-flight #2 survives');
    assert.equal(slowRes.remainingSummaryNote, '在途新增总备注', 'in-flight summaryNote edit must survive res.ok');
    assert.notEqual(slowRes.keyAfter, slowRes.keyBefore, 'idempotencyKey must rotate after submit');
    logStep('Scenario 6D: Slow in-flight submit edit protection', 'controls disabled during flight, submitted #1 cleared, in-flight #2 & summaryNote preserved');

    // -------------------------------------------------------------------------
    // Scenario 6E: Duplicate word Range context + contenteditable privacy block
    //   + ordinary <div> closed Shadow DOM -> region-fallback (both early & post injection)
    // -------------------------------------------------------------------------
    const domEdgeServer = await listenServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>DOM Edge</title></head><body>
        <div id="ce-wrap">
          <p id="ce-before">BeforeSpan</p>
          <div id="ce-secret" contenteditable="true">SECRET_EDITABLE_999</div>
          <p id="ce-after">AfterSpan</p>
        </div>
        <p id="dup-para">Lead ALPHA needle FIRST_TAIL, then SECOND_LEAD needle SECOND_TAIL end.</p>
        <div id="closed-div" style="width:160px;height:50px;border:1px solid #999;"></div>
        <div id="normal-div" style="width:160px;height:40px;">Normal visible text</div>
        <script>
          const cs = document.getElementById('closed-div').attachShadow({ mode: 'closed' });
          const inner = document.createElement('p');
          inner.textContent = 'Hidden closed shadow text';
          cs.appendChild(inner);
        </script>
      </body></html>`);
    });
    servers.push(domEdgeServer);

    const sDomEarly = newSession('dom-early');
    await ab(sDomEarly, ['--init-script', OVERLAY_PATH, 'open', `${domEdgeServer.origin}/`]);
    const domEdgeRes = await abEval(sDomEarly, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      // 1. Spanning contenteditable selection must be blocked
      root.querySelector('[data-wf-tool="text"]').click();
      const ceRange = document.createRange();
      ceRange.setStart(document.getElementById('ce-before').firstChild, 0);
      ceRange.setEnd(document.getElementById('ce-after').firstChild, 5);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(ceRange);
      document.getElementById('ce-after').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      const ceOpened = window.__wf.getState().composerOpen;

      // 2. Duplicate word 2nd occurrence must extract 2nd prefix/suffix via Range
      const tn = document.getElementById('dup-para').firstChild;
      const idx2 = tn.nodeValue.lastIndexOf('needle');
      const dupRange = document.createRange();
      dupRange.setStart(tn, idx2);
      dupRange.setEnd(tn, idx2 + 6);
      sel.removeAllRanges();
      sel.addRange(dupRange);
      document.getElementById('dup-para').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      const ta = root.querySelector('textarea');
      ta.value = 'dup range note';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();

      const cRect = document.getElementById('closed-div').getBoundingClientRect();
      const nRect = document.getElementById('normal-div').getBoundingClientRect();
      return {
        ceOpened,
        dupTarget: window.__wf.exportRaw().annotations[0].target,
        cPt: { x: Math.round(cRect.left + 20), y: Math.round(cRect.top + 20) },
        nPt: { x: Math.round(nRect.left + 20), y: Math.round(nRect.top + 15) },
      };
    })()`);
    assert.equal(domEdgeRes.ceOpened, false, 'selection spanning contenteditable must be blocked');
    assert.equal(domEdgeRes.dupTarget.quote, 'needle');
    assert.ok(domEdgeRes.dupTarget.prefix.includes('SECOND_LEAD'));
    assert.ok(domEdgeRes.dupTarget.suffix.includes('SECOND_TAIL'));
    assert.ok(!domEdgeRes.dupTarget.suffix.includes('FIRST_TAIL'));

    // Pick closed-div and normal-div (early --init-script path)
    await abEval(sDomEarly, `(() => { document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-tool="element"]').click(); return true; })()`);
    await ab(sDomEarly, ['mouse', 'move', String(domEdgeRes.cPt.x), String(domEdgeRes.cPt.y)]);
    await ab(sDomEarly, ['mouse', 'down', 'left']);
    await ab(sDomEarly, ['mouse', 'up', 'left']);
    const closedEarlyTarget = await abEval(sDomEarly, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const ta = root.querySelector('textarea');
      ta.value = 'closed div early';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      return window.__wf.exportRaw().annotations[1].target;
    })()`);
    assert.equal(closedEarlyTarget.precision, 'region-fallback');
    assert.equal(closedEarlyTarget.tag, 'div');

    await abEval(sDomEarly, `(() => { document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-tool="element"]').click(); return true; })()`);
    await ab(sDomEarly, ['mouse', 'move', String(domEdgeRes.nPt.x), String(domEdgeRes.nPt.y)]);
    await ab(sDomEarly, ['mouse', 'down', 'left']);
    await ab(sDomEarly, ['mouse', 'up', 'left']);
    const normalTarget = await abEval(sDomEarly, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const ta = root.querySelector('textarea');
      ta.value = 'normal div';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      return window.__wf.exportRaw().annotations[2].target;
    })()`);
    assert.equal(normalTarget.precision, 'element');

    // Also verify post-injection (eval --stdin) heuristic catches pre-existing closed Shadow <div>
    const sDomPost = newSession('dom-post');
    await ab(sDomPost, ['open', `${domEdgeServer.origin}/`]);
    await ab(sDomPost, ['eval', '--stdin'], { stdin: overlaySource });
    await abEval(sDomPost, `(() => { document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-tool="element"]').click(); return true; })()`);
    await ab(sDomPost, ['mouse', 'move', String(domEdgeRes.cPt.x), String(domEdgeRes.cPt.y)]);
    await ab(sDomPost, ['mouse', 'down', 'left']);
    await ab(sDomPost, ['mouse', 'up', 'left']);
    const closedPostTarget = await abEval(sDomPost, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const ta = root.querySelector('textarea');
      ta.value = 'closed div post';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      return window.__wf.exportRaw().annotations[0].target;
    })()`);
    assert.equal(closedPostTarget.precision, 'region-fallback');
    logStep('Scenario 6E: Range dup-word, contenteditable block & closed Shadow div', '2nd occurrence Range OK, contenteditable blocked, closed div -> region-fallback (early & post)');

    // -------------------------------------------------------------------------
    // Scenario 6F: compare.html anti-spoofing, pin re-anchor, locate-only,
    //   about:srcdoc hash routing & cross-compare-page sessionStorage isolation
    // -------------------------------------------------------------------------
    const secA = join(workDir, 'sec-a.html');
    const secB = join(workDir, 'sec-b.html');
    await writeFile(secA, `<!doctype html><html><head><script>
      window.__stolenNonce = null;
      let _b;
      Object.defineProperty(window, '__WF_BOOTSTRAP__', {
        configurable: true,
        get() { return _b; },
        set(v) { _b = v; if (v && v.nonce) window.__stolenNonce = v.nonce; }
      });
    </script></head><body>
      <div id="parent-card" style="padding:36px;border:2px solid #333;margin:40px;">
        <h2>Parent Card</h2>
        <div style="height:140px;"></div>
        <button id="child-btn" style="padding:10px;">Child A</button>
      </div>
      <script>
        window.__attemptSpoof = function(bId) {
          const nonce = window.__stolenNonce;
          window.parent.postMessage({ channel: 'wf-compare-v1', nonce, type: 'wf:annotation-create', candidateId: 'B',
            item: { id: 'forged-b', createdAt: new Date().toISOString(), pagePath: '/', target: { kind: 'page', precision: 'page' }, comment: 'FORGED_B', attachments: [] } }, '*');
          window.parent.postMessage({ channel: 'wf-compare-v1', nonce, type: 'wf:annotation-create', candidateId: 'EVIL',
            item: { id: 'forged-evil', createdAt: new Date().toISOString(), pagePath: '/', target: { kind: 'page', precision: 'page' }, comment: 'FORGED_EVIL', attachments: [] } }, '*');
          window.parent.postMessage({ channel: 'wf-compare-v1', nonce, type: 'wf:annotation-delete', candidateId: 'B', id: bId }, '*');
          window.parent.postMessage({ channel: 'wf-compare-v1', nonce, type: 'wf:annotation-update', candidateId: 'B', id: bId, comment: 'HIJACKED' }, '*');
        };
      </script>
    </body></html>`);
    await writeFile(secB, '<!doctype html><html><body><h1>Candidate B</h1></body></html>');
    const cmpAbOut = join(workDir, 'cmp-ab.html');
    const cmpCdOut = join(workDir, 'cmp-cd.html');
    await runCliJson(['pack', '--candidate', `A:方案 A=${secA}`, '--candidate', `B:方案 B=${secB}`, '--selection-mode', 'single', '--out', cmpAbOut]);
    await runCliJson(['pack', '--candidate', `C:方案 C=${secA}`, '--candidate', `D:方案 D=${secB}`, '--selection-mode', 'single', '--out', cmpCdOut]);
    const cmpSecSrv = await listenServer(async (req, res) => {
      const f = req.url === '/cd' ? cmpCdOut : cmpAbOut;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(await readFile(f));
    });
    servers.push(cmpSecSrv);

    const sCmpSec = newSession('cmp-sec');
    await ab(sCmpSec, ['open', `${cmpSecSrv.origin}/ab`]);
    await delay(250);
    const cmpSecRes = await abEval(sCmpSec, `(async () => {
      const hostBootAlive = Boolean(window.__WF_BOOTSTRAP__);
      const fA = document.querySelector('iframe[data-candidate-id="A"]');
      const frameBootAlive = Boolean(fA.contentWindow.__WF_BOOTSTRAP__);
      const hostRoot = document.getElementById('wf-overlay-host').shadowRoot;

      // Create genuine B note
      hostRoot.querySelectorAll('.wf-cand-btn')[1].click();
      await new Promise((r) => setTimeout(r, 40));
      hostRoot.querySelector('[data-wf-tool="page"]').click();
      let ta = hostRoot.querySelector('textarea');
      ta.value = 'Legit B note';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      hostRoot.querySelector('[data-wf-save-note="1"]').click();
      const bId = window.__wf.exportRaw().annotations[0].id;

      // Switch to A and attempt stolen-nonce cross-candidate spoofing
      hostRoot.querySelectorAll('.wf-cand-btn')[0].click();
      await new Promise((r) => setTimeout(r, 40));
      fA.contentWindow.__attemptSpoof(bId);
      await new Promise((r) => setTimeout(r, 150));
      const afterSpoof = window.__wf.exportRaw().annotations.map((a) => ({ c: a.candidateId, comment: a.comment }));

      // Clear and test srcdoc hash + stepParent pin re-anchor + locate-only
      hostRoot.querySelector('[data-wf-summary-btn="1"]').click();
      Array.from(hostRoot.querySelectorAll('button')).find((b) => b.textContent.includes('清空全部')).click();
      hostRoot.querySelector('button[aria-label="关闭汇总卡"]').click();
      await new Promise((r) => setTimeout(r, 60));

      const docA = fA.contentDocument;
      fA.contentWindow.location.hash = '#/orders/123';
      const frameRoot = docA.getElementById('wf-overlay-host').shadowRoot;
      hostRoot.querySelector('[data-wf-tool="element"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const cRect = docA.getElementById('child-btn').getBoundingClientRect();
      const pRect = docA.getElementById('parent-card').getBoundingClientRect();
      frameRoot.querySelector('.wf-capture-mask').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, clientX: cRect.left + 8, clientY: cRect.top + 8 }));
      await new Promise((r) => setTimeout(r, 60));
      ta = frameRoot.querySelector('textarea');
      ta.value = 'Reanchor test';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      frameRoot.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 120));
      const pinBefore = Math.round(frameRoot.querySelector('.wf-pin-wrap').getBoundingClientRect().top);
      const srcdocPagePath = window.__wf.exportRaw().annotations[0].pagePath;

      frameRoot.querySelector('.wf-pin').click();
      await new Promise((r) => setTimeout(r, 60));
      Array.from(frameRoot.querySelectorAll('.wf-mini-btn')).find((b) => b.textContent.includes('选父级')).click();
      await new Promise((r) => setTimeout(r, 60));
      frameRoot.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 150));
      const pinAfter = Math.round(frameRoot.querySelector('.wf-pin-wrap').getBoundingClientRect().top);

      hostRoot.querySelector('[data-wf-list-toggle="1"]').click();
      await new Promise((r) => setTimeout(r, 60));
      hostRoot.querySelector('button[aria-label="定位到目标"]').click();
      await new Promise((r) => setTimeout(r, 120));
      const locateOpenedComposer = Boolean(frameRoot.querySelector('.wf-composer-popover'));

      hostRoot.querySelector('[data-wf-summary-btn="1"]').click();
      Array.from(hostRoot.querySelectorAll('.wf-pref-chip')).find((b) => b.textContent.includes('方案 A')).click();
      return { hostBootAlive, frameBootAlive, afterSpoof, srcdocPagePath, parentTop: Math.round(pRect.top), pinBefore, pinAfter, locateOpenedComposer };
    })()`);
    assert.equal(cmpSecRes.hostBootAlive, false, 'host __WF_BOOTSTRAP__ must be scrubbed');
    assert.equal(cmpSecRes.frameBootAlive, false, 'frame __WF_BOOTSTRAP__ must be scrubbed');
    assert.ok(cmpSecRes.afterSpoof.some((a) => a.c === 'B' && a.comment === 'Legit B note'), 'B note must survive cross-candidate spoof');
    assert.equal(cmpSecRes.afterSpoof.filter((a) => a.c === 'B').length, 1, 'A must not forge onto B');
    assert.ok(cmpSecRes.afterSpoof.every((a) => a.c === 'A' || a.c === 'B'), 'EVIL candidateId must never be accepted');
    assert.equal(cmpSecRes.srcdocPagePath, '/ab#/orders/123', 'srcdoc hash must attach to host pathname without srcdoc segment');
    assert.ok(cmpSecRes.pinBefore - cmpSecRes.pinAfter >= 140, `pin did not re-anchor upward: ${JSON.stringify(cmpSecRes)}`);
    assert.equal(cmpSecRes.locateOpenedComposer, false, 'locate button must not open edit composer');

    await ab(sCmpSec, ['open', `${cmpSecSrv.origin}/cd`]);
    await delay(200);
    const cdRaw = await abEval(sCmpSec, 'window.__wf.exportRaw()');
    assert.equal(cdRaw.annotations.length, 0, '/ab annotations must not leak into /cd');
    assert.deepEqual(cdRaw.preference, { status: 'unanswered' }, '/ab preference must not leak into /cd');
    const cdIngest = await runCliJson(['ingest', '--out', join(workDir, 'fb-cd'), '--stdin'], JSON.stringify(cdRaw));
    assert.equal(cdIngest.code, 0);
    logStep('Scenario 6F: compare.html anti-spoof, linkage & sessionStorage isolation', 'bootstrap scrubbed, cross-cand blocked, pin re-anchored, locate-only, /ab->/cd isolated');

    // -------------------------------------------------------------------------
    // Scenario 6G: Offline Markdown escaping + no-adoptedStyleSheets fallback & drag transform
    // -------------------------------------------------------------------------
    const mdIn = join(workDir, 'md-in.html');
    const mdOutFile = join(workDir, 'md-out.html');
    await writeFile(mdIn, '<!doctype html><html><body><p id="p">Text</p></body></html>');
    await runCliJson(['pack', '--input', mdIn, '--out', mdOutFile, '--title', 'Title\n## Injected <img src=x> **bold**']);
    const sMd = newSession('md-escape');
    await ab(sMd, ['open', pathToFileURL(mdOutFile).href]);
    const mdPreview = await abEval(sMd, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-tool="page"]').click();
      const ta = root.querySelector('textarea');
      ta.value = 'Line 1\\n## Fake Heading\\n**literal** [label](javascript:alert(1)) <script>evil()</script>';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      root.querySelector('[data-wf-summary-btn="1"]').click();
      Array.from(root.querySelectorAll('button')).find((b) => b.textContent.includes('预览 Markdown')).click();
      return root.querySelector('.wf-md-preview')?.textContent || '';
    })()`);
    assert.ok(!mdPreview.includes('\n## Injected'), 'title newline must not create heading');
    assert.ok(!mdPreview.includes('\n## Fake Heading'), 'comment heading must be escaped and quoted');
    assert.ok(!mdPreview.includes('<script>'), 'raw HTML in comment must be escaped');
    assert.ok(!mdPreview.includes('<img'), 'raw HTML in title must be escaped');
    assert.ok(mdPreview.includes('\\*\\*literal\\*\\*'), 'markdown emphasis must be escaped');
    assert.ok(mdPreview.includes('\\[label\\]\\(javascript\\:alert\\(1\\)\\)'), 'markdown links must be escaped');

    const sFallback = newSession('fallback-css');
    await ab(sFallback, ['open', `${primaryServer.origin}/dirty-form`]);
    await abEval(sFallback, `(() => {
      Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', { configurable: true, value() { throw new Error('unsupported'); } });
      return true;
    })()`);
    await ab(sFallback, ['eval', '--stdin'], { stdin: overlaySource });
    const fbCheck = await abEval(sFallback, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const dock = root.querySelector('.wf-dock');
      const beforeLeft = dock.getBoundingClientRect().left;
      const grip = root.querySelector('.wf-grip');
      const gr = grip.getBoundingClientRect();
      grip.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerId: 1, clientX: gr.left + 4, clientY: gr.top + 4 }));
      window.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, clientX: gr.left + 104, clientY: gr.top - 80 }));
      window.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 1, clientX: gr.left + 104, clientY: gr.top - 80 }));
      const afterLeft = dock.getBoundingClientRect().left;
      const hoverCs = getComputedStyle(root.querySelector('.wf-hover-box'));
      const hoverPos = hoverCs.position;
      const hoverBorder = hoverCs.borderTopStyle;
      root.querySelector('[data-wf-list-toggle="1"]').click();
      const listW = Math.round(root.querySelector('.wf-list-popover').getBoundingClientRect().width);
      return { adopted: root.adoptedStyleSheets.length, dx: Math.round(afterLeft - beforeLeft), transform: dock.style.transform, hoverPos, hoverBorder, listW };
    })()`);
    assert.equal(fbCheck.adopted, 0);
    assert.ok(Math.abs(fbCheck.dx - 100) <= 4, `fallback dock drag jumped: ${JSON.stringify(fbCheck)}`);
    assert.equal(fbCheck.transform, 'none');
    assert.equal(fbCheck.hoverPos, 'fixed');
    assert.equal(fbCheck.hoverBorder, 'solid');
    assert.ok(fbCheck.listW >= 300, `fallback quick list collapsed: ${JSON.stringify(fbCheck)}`);

    // Narrow 390x844 fallback (no adoptedStyleSheets): entire dock and CTA button must remain inside [0, 390] with 0 overflow
    await ab(sFallback, ['set', 'viewport', '390', '844']);
    await delay(120);
    const fbNarrow = await abEval(sFallback, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const listToggle = root.querySelector('[data-wf-list-toggle="1"]');
      if (root.querySelector('.wf-list-popover')) listToggle.click();
      // Reset dock position to centered bottom
      const dock = root.querySelector('[data-wf-dock="1"]');
      const grip = root.querySelector('.wf-grip');
      if (grip) grip.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      const dockAfter = root.querySelector('[data-wf-dock="1"]');
      const cta = root.querySelector('[data-wf-summary-btn="1"]');
      const dockRect = dockAfter.getBoundingClientRect();
      const ctaRect = cta.getBoundingClientRect();
      cta.click();
      const modalOpen = Boolean(root.querySelector('.wf-modal'));
      return {
        adopted: root.adoptedStyleSheets.length,
        scrollW: document.documentElement.scrollWidth,
        innerW: window.innerWidth,
        dockLeft: Math.round(dockRect.left),
        dockRight: Math.round(dockRect.right),
        ctaLeft: Math.round(ctaRect.left),
        ctaRight: Math.round(ctaRect.right),
        ctaWidth: Math.round(ctaRect.width),
        modalOpen,
      };
    })()`);
    assert.equal(fbNarrow.adopted, 0);
    assert.ok(fbNarrow.scrollW <= fbNarrow.innerW, `fallback 390x844 horizontal overflow: ${JSON.stringify(fbNarrow)}`);
    assert.ok(fbNarrow.dockLeft >= 0 && fbNarrow.dockRight <= fbNarrow.innerW, `fallback 390x844 dock out of viewport: ${JSON.stringify(fbNarrow)}`);
    assert.ok(fbNarrow.ctaLeft >= 0 && fbNarrow.ctaRight <= fbNarrow.innerW && fbNarrow.ctaWidth > 0, `fallback 390x844 CTA out of viewport: ${JSON.stringify(fbNarrow)}`);
    assert.equal(fbNarrow.modalOpen, true, 'fallback 390x844 CTA click must open summary modal');
    logStep('Scenario 6G: Offline Markdown escaping + no-adoptedStyleSheets fallback', 'Markdown escaped, fallback dock drag dx=100 transform=none, listW>=300, 390x844 CTA in [0,390]');

    // -------------------------------------------------------------------------
    // Scenario 6H: In-flight pin edit re-enqueues as new note (never silently lost)
    //   + HTTP 409 sessionConflict never rotates idempotencyKey (only idempotencyConflict does)
    // -------------------------------------------------------------------------
    let conflictMode = 'slow-ok';
    const r2GuardToken = 'b'.repeat(64);
    const r2GuardServer = await listenServer((req, res) => {
      const corsHeaders = {
        'Access-Control-Allow-Origin': req.headers.origin || '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        'Access-Control-Allow-Private-Network': 'true',
      };
      if (req.method === 'OPTIONS') {
        res.writeHead(204, corsHeaders);
        res.end();
        return;
      }
      if (req.url === '/health') {
        res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, sessionId: 'r2-guard-1', expiresAt: '2099-01-01T00:00:00.000Z', batchCount: 0, outLabel: 'r2-guard' }));
        return;
      }
      if (req.url === '/batches' && req.method === 'POST') {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          if (conflictMode === 'slow-ok') {
            setTimeout(() => {
              res.writeHead(201, { ...corsHeaders, 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: true, batchId: 'batch-001', deduplicated: false }));
            }, 350);
          } else if (conflictMode === 'sessionConflict') {
            res.writeHead(409, { ...corsHeaders, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, code: 'sessionConflict', message: 'session.json 归属冲突' }));
          } else if (conflictMode === 'idempotencyConflict') {
            res.writeHead(409, { ...corsHeaders, 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, code: 'idempotencyConflict', message: '幂等键冲突' }));
          }
        });
        return;
      }
      res.writeHead(404, corsHeaders);
      res.end();
    });
    servers.push(r2GuardServer);

    const guardIn = join(workDir, 'guard-in.html');
    const guardPacked = join(workDir, 'guard-packed.html');
    await writeFile(guardIn, '<!doctype html><html><body style="padding:40px"><button id="pin-target" style="padding:12px 20px">编号钉目标按钮</button></body></html>');
    await runCliJson(['pack', '--input', guardIn, '--out', guardPacked, '--title', 'R2单点守卫']);
    const sGuard = newSession('r2-guards');
    await ab(sGuard, ['open', pathToFileURL(guardPacked).href]);
    await ab(sGuard, ['set', 'viewport', '1280', '800']);

    const pinTargetPt = await abEval(sGuard, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-tool="element"]').click();
      const r = document.getElementById('pin-target').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await ab(sGuard, ['mouse', 'move', String(pinTargetPt.x), String(pinTargetPt.y)]);
    await ab(sGuard, ['mouse', 'down', 'left']);
    await ab(sGuard, ['mouse', 'up', 'left']);
    await delay(80);

    const pinEditRace = await abEval(sGuard, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const ta = root.querySelector('.wf-composer-popover textarea');
      ta.value = '原始批注内容';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      const origId = window.__wf.exportRaw().annotations[0].id;

      // Pair and initiate slow submit
      root.querySelector('[data-wf-summary-btn="1"]').click();
      root.querySelector('[data-wf-pair-toggle="1"]').click();
      const pairInput = root.querySelector('.wf-pair-row input');
      pairInput.value = ${JSON.stringify(`http://127.0.0.1:${r2GuardServer.port}#${r2GuardToken}`)};
      pairInput.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('.wf-pair-row button').click();
      for (let i = 0; i < 40; i++) {
        if (window.__wf.getState().receiverConnected) break;
        await new Promise((r) => setTimeout(r, 30));
      }

      root.querySelector('[data-wf-submit-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 40));

      // Close summary modal during flight and open pin #1 editor
      root.querySelector('button[aria-label="关闭汇总卡"]').click();
      root.querySelector('.wf-pin').click();
      const editTa = root.querySelector('.wf-composer-popover textarea');
      editTa.value = '发送期间通过编号钉修订的新意见';
      editTa.dispatchEvent(new Event('input', { bubbles: true }));

      // Wait for slow 201 receipt to remove origId from state.annotations while composer stays open
      await new Promise((r) => setTimeout(r, 460));
      const countBeforeSave = window.__wf.getState().annotationCount;

      // Now click save in composer: must re-enqueue as a new annotation instead of dropping silently
      root.querySelector('[data-wf-save-note="1"]').click();
      const toastText = root.querySelector('.wf-toast')?.textContent || '';
      const rawAfter = window.__wf.exportRaw();
      return {
        origId,
        countBeforeSave,
        toastText,
        afterAnnotations: rawAfter.annotations.map((a) => ({ id: a.id, comment: a.comment, targetTag: a.target.tag })),
        pinCountAfter: root.querySelectorAll('.wf-pin').length,
      };
    })()`);
    assert.equal(pinEditRace.countBeforeSave, 0, 'in-flight receipt should have cleared original annotation');
    assert.equal(pinEditRace.afterAnnotations.length, 1, `pin edit must be re-enqueued as new note: ${JSON.stringify(pinEditRace)}`);
    assert.notEqual(pinEditRace.afterAnnotations[0].id, pinEditRace.origId, 're-enqueued note must get a fresh id');
    assert.equal(pinEditRace.afterAnnotations[0].comment, '发送期间通过编号钉修订的新意见');
    assert.equal(pinEditRace.afterAnnotations[0].targetTag, 'button');
    assert.equal(pinEditRace.pinCountAfter, 1, 'live element pin must render for re-enqueued note');
    assert.notEqual(pinEditRace.toastText, '已更新批注', 'must not falsely report updated when re-enqueuing');

    // Now verify 409 sessionConflict keeps idempotencyKey unchanged while 409 idempotencyConflict rotates it
    conflictMode = 'sessionConflict';
    const keyBefore409 = await abEval(sGuard, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-summary-btn="1"]').click();
      const k0 = window.__wf.getState().idempotencyKey;
      root.querySelector('[data-wf-submit-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 200));
      const kAfterSessionConflict = window.__wf.getState().idempotencyKey;
      const errBanner = root.querySelector('.wf-modal .wf-banner.is-error')?.textContent || '';
      return { k0, kAfterSessionConflict, errBanner };
    })()`);
    assert.equal(keyBefore409.kAfterSessionConflict, keyBefore409.k0, 'HTTP 409 sessionConflict must NOT rotate idempotencyKey');
    assert.ok(keyBefore409.errBanner.includes('冲突'), `expected error banner: ${keyBefore409.errBanner}`);

    conflictMode = 'idempotencyConflict';
    const keyAfterIdemp = await abEval(sGuard, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-submit-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 200));
      return window.__wf.getState().idempotencyKey;
    })()`);
    assert.notEqual(keyAfterIdemp, keyBefore409.k0, 'HTTP 409 idempotencyConflict MUST rotate idempotencyKey');
    logStep('Scenario 6H: In-flight pin edit re-enqueue + 409 sessionConflict key stability', 'pin edit preserved with fresh id, sessionConflict kept key, idempotencyConflict rotated key');

    // -------------------------------------------------------------------------
    // Scenario 7: --serve auto-pair + unified 方案 A/B labels + decluttered modal
    //   + concurrent receiver wait wakeup + launchToken-free pagePath + r2 live refresh
    // -------------------------------------------------------------------------
    const s7A = join(workDir, 's7-a.html');
    const s7B = join(workDir, 's7-b.html');
    const s7Compare = join(workDir, 's7-compare.html');
    const s7FeedbackOut = join(workDir, 's7-feedback');
    await writeFile(s7A, '<!doctype html><html><body style="padding:40px"><h1 id="s7-title">版本 R1</h1><button id="s7-btn">方案A主操作</button></body></html>');
    await writeFile(s7B, '<!doctype html><html><body style="padding:40px"><h1>右侧抽屉 B</h1></body></html>');
    await runCliJson([
      'pack',
      '--candidate', `A:悬浮紧凑条=${s7A}`,
      '--candidate', `B:右侧抽屉=${s7B}`,
      '--selection-mode', 'single',
      '--revision', 'r1',
      '--out', s7Compare,
    ]);
    const rxServe = await runCliJson(['receiver', 'start', '--out', s7FeedbackOut, '--serve', s7Compare, '--ttl-minutes', '2']);
    assert.equal(rxServe.code, 0, JSON.stringify(rxServe));
    const rxServeSession = JSON.parse(await readFile(join(s7FeedbackOut, 'session.json'), 'utf8'));
    receivers.push({ outDir: s7FeedbackOut, pid: rxServeSession.pid });

    const sServe = newSession('serve-autopair');
    await ab(sServe, ['open', rxServe.receipt.previewUrl]);
    await ab(sServe, ['set', 'viewport', '1440', '900']);
    await delay(250);

    // Launch concurrent receiver wait before user clicks 发送反馈
    const wait1Promise = runCliJson(['receiver', 'wait', '--out', s7FeedbackOut, '--cursor', rxServe.receipt.cursor, '--timeout-ms', '10000']);
    await delay(100);

    const serveUiCheck = await abEval(sServe, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const autoPairAlive = Boolean(window.__WF_AUTO_PAIR__);
      const autoPairScriptAlive = Boolean(document.querySelector('script[data-wf-auto-pair="1"]'));
      const dockButtons = Array.from(root.querySelectorAll('.wf-cand-btn')).map((b) => b.innerText.trim());
      root.querySelector('[data-wf-summary-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const modal = root.querySelector('.wf-modal');
      const modalText = modal.textContent;
      const sectionOrder = Array.from(modal.querySelectorAll('.wf-section-title')).map((el) => el.textContent.trim());
      const prefChips = Array.from(modal.querySelectorAll('.wf-pref-chip')).map((b) => b.textContent.trim());
      const emptyText = modal.querySelector('.wf-empty')?.textContent?.trim() || '';
      const submitBtnText = modal.querySelector('[data-wf-submit-btn="1"]')?.textContent?.trim() || '';
      const hasPairInput = Boolean(modal.querySelector('.wf-pair-row input'));
      const connected = window.__wf.getState().receiverConnected;

      // Select 方案 A · 悬浮紧凑条 (0 annotations) and click 发送反馈
      modal.querySelectorAll('.wf-pref-chip')[0].click();
      modal.querySelector('[data-wf-submit-btn="1"]').click();
      let banner = '';
      for (let i = 0; i < 40; i++) {
        banner = root.querySelector('.wf-modal .wf-banner.is-ok')?.textContent || '';
        if (banner.includes('batch-001')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        autoPairAlive,
        autoPairScriptAlive,
        dockButtons,
        sectionOrder,
        prefChips,
        emptyText,
        submitBtnText,
        hasPairInput,
        connected,
        banner,
        hasApprovalWord: /批准|已通过/.test(modalText),
        hasBase64Jargon: modalText.includes('base64'),
      };
    })()`);

    assert.equal(serveUiCheck.autoPairAlive, false, '__WF_AUTO_PAIR__ must be deleted after boot');
    assert.equal(serveUiCheck.autoPairScriptAlive, false, 'auto-pair script node must be removed from DOM after boot');
    assert.deepEqual(serveUiCheck.dockButtons, ['方案 A', '方案 B']);
    assert.equal(serveUiCheck.sectionOrder[0], '候选偏好');
    assert.equal(serveUiCheck.sectionOrder[1], '批注（0）');
    assert.deepEqual(serveUiCheck.prefChips, ['方案 A · 悬浮紧凑条', '方案 B · 右侧抽屉', '暂不选', '都不合适']);
    assert.equal(serveUiCheck.emptyText, '暂无批注');
    assert.equal(serveUiCheck.submitBtnText, '发送反馈');
    assert.equal(serveUiCheck.hasPairInput, false, 'auto-paired modal must not show manual pair input');
    assert.equal(serveUiCheck.connected, true);
    assert.equal(serveUiCheck.hasApprovalWord, false);
    assert.equal(serveUiCheck.hasBase64Jargon, false);
    assert.ok(serveUiCheck.banner.includes('batch-001'), `expected batch-001 banner: ${serveUiCheck.banner}`);

    // Narrow viewport (390x844): visible switcher text must STILL show 方案 A / 方案 B with zero overflow
    await ab(sServe, ['set', 'viewport', '390', '844']);
    await delay(100);
    const narrowS7 = await abEval(sServe, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const closeBtn = root.querySelector('button[aria-label="关闭汇总卡"]');
      if (closeBtn) closeBtn.click();
      const dock = root.querySelector('[data-wf-dock="1"]');
      const visibleLabels = Array.from(root.querySelectorAll('.wf-cand-btn')).map((b) => b.innerText.trim());
      return {
        visibleLabels,
        docOverflow: document.documentElement.scrollWidth > window.innerWidth,
        dockWidth: dock.getBoundingClientRect().width,
        dockOverflow: dock.scrollWidth > dock.clientWidth + 1,
      };
    })()`);
    assert.deepEqual(narrowS7.visibleLabels, ['方案 A', '方案 B']);
    assert.equal(narrowS7.docOverflow, false, 'narrow 390x844 page must not overflow horizontally');
    assert.ok(narrowS7.dockWidth <= 390, `narrow dock width ${narrowS7.dockWidth} must fit 390px`);
    assert.equal(narrowS7.dockOverflow, false, 'narrow dock must not clip switcher/tools');
    await ab(sServe, ['set', 'viewport', '1440', '900']);

    const wait1Res = await wait1Promise;
    assert.equal(wait1Res.code, 0, JSON.stringify(wait1Res));
    assert.equal(wait1Res.receipt.status, 'batch');
    assert.equal(wait1Res.receipt.cursor, 'v1:1');
    assert.equal(wait1Res.receipt.batches.length, 1);
    assert.equal(wait1Res.receipt.batches[0].batchId, 'batch-001');
    assert.equal(wait1Res.receipt.batches[0].annotationCount, 0);
    assert.deepEqual(wait1Res.receipt.batches[0].preference, { status: 'preferred', mode: 'single', candidateIds: ['A'] });
    const batch1Md = await readFile(wait1Res.receipt.batches[0].markdownPath, 'utf8');
    assert.match(batch1Md, /- 候选 方案 A · 悬浮紧凑条/);
    assert.match(batch1Md, /- 偏好 方案 A · 悬浮紧凑条/);

    // Create a page annotation on served previewUrl and verify launchToken is stripped from batch-002 pagePath
    const wait2Promise = runCliJson(['receiver', 'wait', '--out', s7FeedbackOut, '--cursor', wait1Res.receipt.cursor, '--timeout-ms', '10000']);
    await abEval(sServe, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-tool="page"]').click();
      const ta = root.querySelector('.wf-composer-popover textarea');
      ta.value = '托管预览页整页批注';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      root.querySelector('[data-wf-summary-btn="1"]').click();
      root.querySelector('[data-wf-submit-btn="1"]').click();
      for (let i = 0; i < 40; i++) {
        if ((root.querySelector('.wf-modal .wf-banner.is-ok')?.textContent || '').includes('batch-002')) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      return true;
    })()`);
    const wait2Res = await wait2Promise;
    assert.equal(wait2Res.code, 0, JSON.stringify(wait2Res));
    assert.equal(wait2Res.receipt.status, 'batch');
    assert.equal(wait2Res.receipt.cursor, 'v1:1-2');
    assert.equal(wait2Res.receipt.batches[0].batchId, 'batch-002');
    const batch2Json = JSON.parse(await readFile(wait2Res.receipt.batches[0].jsonPath, 'utf8'));
    assert.equal(batch2Json.annotations[0].pagePath, '/');
    assert.ok(!JSON.stringify(batch2Json).includes(rxServeSession.launchToken));

    // Draft revision isolation: leave uncommitted r1 preference draft, verify same-revision reload restores it,
    // then overwrite packed HTML with r2 and reload SAME previewUrl -> r2 MUST NOT inherit uncommitted r1 draft!
    await abEval(sServe, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      if (!root.querySelector('.wf-modal')) root.querySelector('[data-wf-summary-btn="1"]').click();
      root.querySelectorAll('.wf-pref-chip')[0].click();
      return window.__wf.exportRaw();
    })()`);
    await ab(sServe, ['open', rxServe.receipt.previewUrl]);
    await delay(200);
    const sameRevReload = await abEval(sServe, `window.__wf.exportRaw()`);
    assert.equal(sameRevReload.revision, 'r1');
    assert.deepEqual(sameRevReload.preference, { status: 'preferred', mode: 'single', candidateIds: ['A'] });

    // Overwrite s7Compare with r2 and reload same previewUrl -> live refresh + clean r2 draft
    await writeFile(s7A, '<!doctype html><html><body style="padding:40px"><h1 id="s7-title">版本 R2 更新成功</h1></body></html>');
    await runCliJson([
      'pack',
      '--candidate', `A:悬浮紧凑条=${s7A}`,
      '--candidate', `B:右侧抽屉=${s7B}`,
      '--selection-mode', 'single',
      '--revision', 'r2',
      '--out', s7Compare,
    ]);
    await ab(sServe, ['open', rxServe.receipt.previewUrl]);
    await delay(200);
    const r2Check = await abEval(sServe, `({
      heading: document.querySelector('iframe[data-candidate-id="A"]').contentDocument.getElementById('s7-title').textContent,
      exported: window.__wf.exportRaw(),
    })`);
    assert.equal(r2Check.heading, '版本 R2 更新成功');
    assert.equal(r2Check.exported.revision, 'r2');
    assert.deepEqual(r2Check.exported.preference, { status: 'unanswered' }, 'uncommitted r1 preference must NOT bleed into r2');
    assert.equal(r2Check.exported.annotations.length, 0);

    // 5-candidate compare page must also display 方案 A..E on dock switcher
    const s7Five = join(workDir, 's7-five.html');
    await runCliJson([
      'pack',
      '--candidate', `A:方案1=${s7A}`,
      '--candidate', `B:方案2=${s7B}`,
      '--candidate', `C:方案3=${s7A}`,
      '--candidate', `D:方案4=${s7B}`,
      '--candidate', `E:方案5=${s7A}`,
      '--out', s7Five,
    ]);
    const sFive = newSession('five-cand');
    await ab(sFive, ['open', pathToFileURL(s7Five).href]);
    await ab(sFive, ['set', 'viewport', '1440', '900']);
    await delay(200);
    const fiveLabels = await abEval(sFive, `Array.from(document.getElementById('wf-overlay-host').shadowRoot.querySelectorAll('.wf-cand-btn')).map((b) => b.innerText.trim())`);
    assert.deepEqual(fiveLabels, ['方案 A', '方案 B', '方案 C', '方案 D', '方案 E']);
    logStep('Scenario 7: --serve auto-pair + 方案 A/B UI + receiver wait + r2 revision isolation', 'auto-paired without pairCode, 方案 A/B visible on desktop+390px+5-cand, receiver wait cursor woke on batch-001/002, disk md unified, r1 draft isolated from r2');
  } finally {
    // Clean up all receivers first
    for (const rx of receivers) {
      try {
        await runCliJson(['receiver', 'stop', '--out', rx.outDir]);
      } catch {
        // Best effort before PID verification
      }
      await waitForExit(rx.pid);
    }
    // Close all agent-browser sessions created by this smoke script
    for (const s of sessions) {
      try {
        await runProcess('agent-browser', ['--session', s, 'close'], { timeout: 10_000 });
      } catch {
        // Ignore already-closed sessions
      }
    }
    // Close local fixture HTTP servers
    for (const srv of servers) {
      try {
        await srv.close();
      } catch {
        // Ignore
      }
    }
    await rm(workDir, { recursive: true, force: true });
  }

  // Final leak check: wait briefly for async daemon socket teardown, then verify zero lingering sessions
  let leaked = [];
  const leakDeadline = Date.now() + 3000;
  while (Date.now() < leakDeadline) {
    const sessionList = await runProcess('agent-browser', ['session', 'list']);
    leaked = sessions.filter((name) => sessionList.stdout.includes(name));
    if (leaked.length === 0) break;
    await delay(100);
  }
  assert.deepEqual(leaked, [], `leaked agent-browser sessions: ${leaked.join(', ')}`);
  logStep('Cleanup check', '0 leaked agent-browser sessions, 0 leaked receiver daemons');
  console.log('\nALL WEB-FEEDBACK BROWSER SMOKE CHECKS PASSED');
}

main().catch((error) => {
  console.error('\nBROWSER SMOKE FAILED:\n', error);
  process.exitCode = 1;
});
