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
      // Default: interactive page covering element pick, cross-origin iframe, password, prose, SPA pushState, refresh
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>交互联调页</title>
        <style>
          body{margin:0;padding:24px;font-family:system-ui,sans-serif;max-width:960px}
          .card{border:1px solid #d4d4d8;border-radius:10px;padding:16px;margin:12px 0}
          #xorigin-frame{width:320px;height:90px;border:2px solid #6366f1;display:block}
          #biz-btn{padding:10px 18px;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;gap:6px}
        </style>
        <script>
          window.__bizClicks = 0;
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
          </section>
        </main>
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

    // 2A: Browse mode allows normal business button clicks
    await ab(sInter, ['click', '#biz-btn']);
    const clicksBrowse = await abEval(sInter, 'window.__bizClicks');
    assert.equal(clicksBrowse, 1, 'browse mode must allow normal page clicks');

    // 2B: Element pick mask intercepts business click on inner decorative <span>, promotes to <button>, ↑ 选父级 works
    const btnCenter = await abEval(sInter, `(() => {
      const host = document.getElementById('wf-overlay-host');
      host.shadowRoot.querySelector('[data-wf-tool="element"]').click();
      const r = document.getElementById('btn-inner').getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    await ab(sInter, ['mouse', 'move', String(btnCenter.x), String(btnCenter.y)]);
    await ab(sInter, ['mouse', 'down', 'left']);
    await ab(sInter, ['mouse', 'up', 'left']);

    const pickRes = await abEval(sInter, `(() => {
      const host = document.getElementById('wf-overlay-host');
      const shadow = host.shadowRoot;
      const composer = shadow.querySelector('.wf-composer-popover');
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
        composerOpen: Boolean(composer),
        parentBarBefore,
        parentBarUp,
        parentBarBack,
      };
    })()`);
    assert.equal(pickRes.bizClicks, 1, 'element pick mask must intercept business button click');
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

    // 2H: Same-origin hard reload restores text draft and marks missing image cleanly (blocking bad ref)
    await ab(sInter, ['reload']);
    await delay(200);
    const reloadRes = await abEval(sInter, `(() => {
      const state = window.__wf.getState();
      const shadow = document.getElementById('wf-overlay-host').shadowRoot;
      shadow.querySelector('[data-wf-summary-btn="1"]').click();
      const banner = shadow.querySelector('.wf-modal .wf-banner.is-warn')?.textContent || '';
      const lockDisabled = Boolean(shadow.querySelector('[data-wf-lock-pull-btn="1"]')?.disabled);
      return { annotationCount: state.annotationCount, hasMissingAttachments: state.hasMissingAttachments, banner, lockDisabled };
    })()`);
    assert.equal(reloadRes.annotationCount, 5, 'same-origin reload should restore text drafts from sessionStorage');
    assert.equal(reloadRes.hasMissingAttachments, true, 'reload should flag missing image attachments');
    assert.equal(reloadRes.lockDisabled, true, 'missing image attachments must block delivery');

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
