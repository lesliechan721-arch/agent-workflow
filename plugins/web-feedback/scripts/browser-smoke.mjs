#!/usr/bin/env node
/**
 * Manual real headless Chromium end-to-end smoke verification for plugins/web-feedback.
 * Requires agent-browser for the original scenarios and local Chrome/Chromium for cdp-inputs.
 * Run with --list for groups. Not included in plugin.json scripts.tests.node.
 *
 * Includes native top-layer, candidate focus and download isolation checks.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { access, constants, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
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

const closedSessions = new Set();

export function parseActiveSessions(stdout) {
  const clean = String(stdout ?? '').replace(/\u001b\[[0-9;]*m/g, '').trim();
  const active = new Set();
  if (!clean) return active;

  if (clean.startsWith('{') || clean.startsWith('[')) {
    try {
      const parsed = JSON.parse(clean);
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.data?.sessions)
          ? parsed.data.sessions
          : Array.isArray(parsed?.sessions)
            ? parsed.sessions
            : null;
      if (list) {
        for (const entry of list) {
          if (typeof entry === 'string') {
            const name = entry.trim();
            if (name) active.add(name);
          } else if (entry && typeof entry === 'object' && entry.active !== false) {
            const name = typeof entry.session === 'string'
              ? entry.session.trim()
              : typeof entry.name === 'string'
                ? entry.name.trim()
                : '';
            if (name) active.add(name);
          }
        }
        return active;
      }
    } catch {
      // Fall through to plain-text line parsing.
    }
  }

  for (const rawLine of clean.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^(active sessions:?|no active sessions\.?)$/i.test(line)) continue;
    const token = line.replace(/^[-*•>→]+\s*/, '').split(/\s+/)[0];
    if (token) active.add(token);
  }
  return active;
}

export function selectSessionsToClose(sessions, closed, activeSessions) {
  return sessions.filter((name) => !closed.has(name) && (activeSessions === null || activeSessions.has(name)));
}

export function findLeakedSessions(sessions, activeSessions) {
  return sessions.filter((name) => activeSessions.has(name));
}

export function parseViewportArgs(args) {
  if (args[0] !== 'set' || args[1] !== 'viewport') return null;
  const width = Number(args[2]);
  const height = Number(args[3]);
  return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
}

export async function waitForViewport(evaluate, width, height, { timeoutMs = 5000, pollMs = 25 } = {}) {
  const size = '({ width: window.innerWidth, height: window.innerHeight })';
  const matches = (actual) => actual.width === width && actual.height === height;
  const deadline = performance.now() + timeoutMs;
  let actual;
  let timer;
  const timeout = new Promise((resolve) => { timer = setTimeout(resolve, timeoutMs); });
  try {
    do {
      const sample = await Promise.race([evaluate(size), timeout]);
      if (!sample) break;
      actual = sample;
      if (matches(actual)) {
        // Resize handlers can still be queued when the dimensions first match.
        const settled = await Promise.race([
          evaluate(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(${size}))))`),
          timeout,
        ]);
        if (!settled) break;
        if (matches(settled)) return;
        actual = settled;
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await delay(Math.min(pollMs, remaining));
    } while (performance.now() < deadline);
  } finally {
    clearTimeout(timer);
  }
  const measured = actual ? `${actual.width}x${actual.height}` : 'unavailable';
  throw new Error(`Viewport timed out after ${timeoutMs}ms: expected ${width}x${height} and two frames, actual ${measured}`);
}

async function ab(session, args, { stdin, timeout = 30_000 } = {}) {
  const launch = args.includes('open') ? ['--download-path', process.env.AGENT_BROWSER_DOWNLOAD_PATH] : [];
  const fullArgs = ['--session', session, ...launch, ...args];
  if (args[0] !== 'close') closedSessions.delete(session);
  const res = await runProcess('agent-browser', fullArgs, { stdin, timeout });
  if (res.code !== 0) {
    throw new Error(`agent-browser [${fullArgs.join(' ')}] failed (exit ${res.code}):\nSTDOUT: ${res.stdout}\nSTDERR: ${res.stderr}`);
  }
  if (args[0] === 'close') closedSessions.add(session);
  const viewport = parseViewportArgs(args);
  if (viewport) await waitForViewport((js) => abEval(session, js), viewport.width, viewport.height);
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

async function checkTopLayer(session, workDir, compare) {
  const input = join(workDir, 'layers.html');
  const output = join(workDir, compare ? 'layers-compare.html' : 'layers-single.html');
  await writeFile(input, `<!doctype html><meta charset="utf-8"><style>
    body:has(dialog[open]) { --page-modal: yes }
    dialog { border: 12px solid red; padding: 40px; color: green }
    dialog::backdrop { background: rgb(25 50 100 / 30%) }
    button { width: 210px; height: 48px }
    [popover] { position: fixed; inset: 110px auto auto 160px; margin: 0 }
  </style><body><div id="existing-host"></div><button id="opener" popovertarget="menu">Open</button>
  <div id="menu" popover="auto"><button id="item">menu item</button></div>
  <script>
    window.stats = { clicks: 0, cancels: 0, hiddenShows: 0, promotions: [] };
    document.addEventListener('click', e => {
      if (e.target.id !== 'opener' && !e.composedPath().includes(document.querySelector('#wf-overlay-host'))) stats.clicks++;
    });
    const show = HTMLDialogElement.prototype.showModal;
    HTMLDialogElement.prototype.showModal = function() {
      if (this.classList.contains('wf-stage')) {
        const frame = window.frameElement;
        if (frame && (getComputedStyle(frame).visibility === 'hidden' || getComputedStyle(frame).pointerEvents === 'none')) stats.hiddenShows++;
        stats.promotions.push(document.querySelector('#menu').matches(':popover-open'));
      }
      return show.call(this);
    };
    window.addDialog = () => {
      const d = document.body.appendChild(document.createElement('dialog'));
      d.setAttribute('closedby', 'any');
      d.addEventListener('cancel', () => stats.cancels++);
      d.innerHTML = '<button id="target">dialog target</button><button id="other">destination</button><p>Selectable ordinary dialog text</p><input id="page-input">';
      d.showModal();
      return d;
    };
  </script>`);
  const args = compare ? ['--candidate', `A:a=${input}`, '--candidate', `B:b=${input}`] : ['--input', input];
  const packed = await runCliJson(['pack', ...args, '--out', output]);
  assert.equal(packed.code, 0, packed.stdout);
  await ab(session, ['open', pathToFileURL(output).href]);
  await ab(session, ['set', 'viewport', '1280', '800']);
  const page = (body) => abEval(session, `(async () => {
    const host = document.getElementById('wf-overlay-host').shadowRoot;
    const win = ${compare ? 'frames[0]' : 'window'};
    const doc = win.document;
    const root = doc.getElementById('wf-overlay-host').shadowRoot;
    const menu = doc.getElementById('menu');
    const dialog = doc.querySelector('dialog');
    const stage = root.querySelector('.wf-stage');
    const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    ${body}
  })()`);
  const check = async (expr) => {
    const deadline = Date.now() + 2500;
    do {
      if (await page(`return Boolean(${expr});`)) return;
      await delay(30);
    } while (Date.now() < deadline);
    assert.fail(`Expected ${expr}, state ${JSON.stringify(await page('return [__wf.getState(), win.stats]'))}`);
  };
  const move = async (selector, scope = 'root') => {
    const rect = await page(`const r = ${scope}.querySelector(${JSON.stringify(selector)})?.getBoundingClientRect();
      return r && [r.left, r.top, r.width, r.height].map(Math.round);`);
    assert.ok(rect && rect[2] && rect[3], `missing or hidden ${scope} ${selector}`);
    await ab(session, ['mouse', 'move', String(Math.round(rect[0] + rect[2] / 2)), String(Math.round(rect[1] + rect[3] / 2))]);
    return rect;
  };
  const click = async (selector, scope) => {
    if (selector) await move(selector, scope);
    await ab(session, ['mouse', 'down', 'left']);
    await ab(session, ['mouse', 'up', 'left']);
  };
  const tool = (id) => click(`[data-wf-tool="${id}"]`, 'host');
  const escape = () => ab(session, ['press', 'Escape']);
  const editor = '.wf-composer-popover textarea';

  await check("!dialog && !win.getComputedStyle(doc.body).getPropertyValue('--page-modal')");
  if (compare) await check("!host.querySelector('[data-wf-quick-choices]') && !__wf.getState().quickChoicesOpen");
  if (!compare) {
    await page(`
      const component = doc.body.appendChild(doc.createElement('demo-view'));
      window.tree = component.attachShadow({ mode: 'open' });
      window.popup = tree.appendChild(doc.createElement('dialog'));
      popup.innerHTML = '<button>Shadow target</button>';
      popup.showModal();
    `);
    await tool('element');
    await click('button', 'tree');
    await check("popup.open && stage.matches(':modal') && root.querySelector('.wf-composer-popover')?.textContent.includes('Shadow target')");
    await click('[data-wf-summary-btn]');
    await check("popup.open && stage.matches(':modal') && __wf.getState().summaryOpen && win.stats.clicks === 0");
    await escape();
    await page(`
      popup.close();
      popup.textContent = 'Only text';
      popup.setAttribute('closedby', 'any');
      popup.addEventListener('cancel', () => stats.cancels++);
      popup.showModal();
    `);
    await tool('element');
    await click('dialog', 'tree');
    await check("popup.open && root.querySelector('.wf-composer-popover') && stage.matches(':modal')");
    await escape();
    await check("popup.open && !stage.matches(':modal') && !win.stats.cancels && !win.stats.clicks");
    await page(`
      popup.close();
      const list = tree.appendChild(doc.createElement('div'));
      list.popover = 'auto';
      list.innerHTML = '<button>Nested menu</button>';
      list.showPopover();
    `);
    await click('[data-wf-list-toggle]');
    await click('[aria-label="关闭轻清单"]');
    await check("tree.querySelector(':popover-open') && !__wf.getState().listOpen && !win.stats.clicks");
    await page('tree.host.remove()');
    await page(`
      window.lateTree = doc.getElementById('existing-host').attachShadow({ mode: 'open' });
      window.latePop = lateTree.appendChild(doc.createElement('div'));
      latePop.popover = 'auto';
      latePop.style.cssText = 'position:fixed;inset:80px auto auto 80px;margin:0';
      latePop.innerHTML = '<button>Late shadow menu</button>';
      latePop.showPopover();
    `);
    await tool('element');
    await click('button', 'lateTree');
    await check("latePop.matches(':popover-open') && root.querySelector('.wf-composer-popover')?.textContent.includes('Late shadow menu') && win.stats.clicks === 0");
    await escape();
    await page('latePop.hidePopover()');
  }
  await click('#opener', 'doc');
  await click('#item', 'doc');
  await check("win.stats.clicks === 1 && menu.matches(':popover-open')");
  await tool('element');
  await check("__wf.getState().tool === 'element' && menu.matches(':popover-open') && win.stats.clicks === 1");
  await move('#item', 'doc');
  await check("!root.querySelector('.wf-hover-box').hidden && stage.matches(':popover-open') && doc.elementFromPoint(200, 140) === root.host");
  await click();
  await check("root.querySelector('.wf-composer-popover') && menu.matches(':popover-open') && win.stats.clicks === 1");
  if (!compare) {
    await ab(session, ['keyboard', 'type', 'original']);
    const [x, y] = await move(editor);
    await ab(session, ['mouse', 'move', String(x + 6), String(y + 12)]);
    await click();
    await ab(session, ['keyboard', 'type', 'new ']);
    assert.deepEqual(await page(`return [menu.matches(':popover-open'), stage.matches(':modal'),
      root.activeElement === root.querySelector('${editor}'), root.activeElement.value]`),
      [true, false, true, 'new original'], 'editor caret and typing must preserve the page menu');
    await page(`menu.addEventListener('pointerup', e => { win.stats.menuUps = (win.stats.menuUps || 0) + 1; e.stopPropagation(); });
      menu.addEventListener('pointermove', e => e.stopPropagation());`);
    const vw = await page('return win.innerWidth');
    const head = '.wf-composer-popover .wf-comp-head';
    const [left, top, width, height] = await move(head);
    const compDx = left + width + 60 < vw ? 50 : -50;
    const dropX = left + Math.round(width / 2) + compDx;
    const dropY = top + Math.round(height / 2) + 30;
    const beforeCompUps = await page('return win.stats.menuUps || 0');
    await ab(session, ['mouse', 'down', 'left']);
    await ab(session, ['mouse', 'move', String(left + Math.round(width / 2) + Math.round(compDx / 2)), String(top + Math.round(height / 2) + 15)]);
    await page(`win.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9999, bubbles: true }));
      win.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 9999, bubbles: true }));`);
    await ab(session, ['mouse', 'move', String(dropX), String(dropY)]);
    await ab(session, ['mouse', 'up', 'left']);
    const afterCompDrop = await page(`return Math.round(root.querySelector('${head}').getBoundingClientRect().left)`);
    await ab(session, ['mouse', 'move', String(dropX + (compDx > 0 ? 120 : -120)), String(dropY + 40)]);
    await check(`menu.matches(':popover-open') && root.querySelector('.wf-drag-shield').hidden
      && (win.stats.menuUps || 0) === ${beforeCompUps}
      && Math.abs(root.querySelector('${head}').getBoundingClientRect().left - ${afterCompDrop}) <= 1
      && (${afterCompDrop} - ${left}) * Math.sign(${compDx}) > 40`);
    await click('[data-wf-summary-btn]');
    await click('[data-wf-dirty-return]');
    await check("menu.matches(':popover-open') && !__wf.getState().dirtyGuardOpen && __wf.getState().composerOpen");
    await click('[data-wf-tweak-toggle]');
    await check("menu.matches(':popover-open') && root.querySelector('[data-wf-tweak-input=display]')");
    await page("root.querySelector('[data-wf-tweak-input=display]').scrollIntoView({ block: 'nearest' })");
    await click('[data-wf-tweak-input=display]');
    await check("menu.matches(':popover-open') && root.querySelector('[data-wf-tweak-input=display]').checked");
    await escape();
    await click('[data-wf-summary-btn]');
    await click('[data-wf-summary-note]');
    await check("menu.matches(':popover-open') && root.activeElement.matches('[data-wf-summary-note]')");
    await click('[aria-label="关闭汇总卡"]');
    await tool('move');
    await click('#item', 'doc');
    await click('#opener', 'doc');
    await click('[data-wf-move-rel=inside]');
    await check("menu.matches(':popover-open') && root.querySelector('[data-wf-move-rel=inside]').ariaPressed === 'true'");
    const moveHead = '.wf-move-card .wf-comp-head';
    const [mLeft, mTop, mWidth, mHeight] = await move(moveHead);
    const moveDx = mLeft + mWidth + 60 < vw ? 50 : -50;
    const mDropX = mLeft + Math.round(mWidth / 2) + moveDx;
    const mDropY = mTop + Math.round(mHeight / 2) + 30;
    const beforeMoveUps = await page('return win.stats.menuUps || 0');
    await ab(session, ['mouse', 'down', 'left']);
    await ab(session, ['mouse', 'move', String(mLeft + Math.round(mWidth / 2) + Math.round(moveDx / 2)), String(mTop + Math.round(mHeight / 2) + 15)]);
    await page(`win.dispatchEvent(new PointerEvent('pointerup', { pointerId: 9999, bubbles: true }));
      win.dispatchEvent(new PointerEvent('pointercancel', { pointerId: 9999, bubbles: true }));`);
    await ab(session, ['mouse', 'move', String(mDropX), String(mDropY)]);
    await ab(session, ['mouse', 'up', 'left']);
    const afterMoveDrop = await page(`return Math.round(root.querySelector('${moveHead}').getBoundingClientRect().left)`);
    await ab(session, ['mouse', 'move', String(mDropX + (moveDx > 0 ? 120 : -120)), String(mDropY + 40)]);
    await check(`menu.matches(':popover-open') && root.querySelector('.wf-drag-shield').hidden
      && (win.stats.menuUps || 0) === ${beforeMoveUps}
      && Math.abs(root.querySelector('${moveHead}').getBoundingClientRect().left - ${afterMoveDrop}) <= 1
      && (${afterMoveDrop} - ${mLeft}) * Math.sign(${moveDx}) > 40`);
  }
  await escape();
  await page(`menu.hidePopover();
    const portal = doc.documentElement.appendChild(doc.createElement('button'));
    portal.id = 'portal';
    portal.textContent = 'late portal';
    portal.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:2147483647';`);
  await tool('element');
  await click('#portal', 'doc');
  await check("root.querySelector('.wf-composer-popover')?.textContent.includes('late portal') && win.stats.clicks === 1");
  await escape();
  await page("doc.querySelector('#portal').remove(); win.addDialog()");
  await check("dialog.matches(':modal') && stage.matches(':popover-open') && !stage.matches(':modal')");
  await click('#target', 'doc');
  await check("win.stats.clicks === 2 && doc.activeElement.id === 'target'");
  await tool('area');
  await check("__wf.getState().tool === 'area' && !root.querySelector('.wf-mode-banner').hidden && doc.activeElement.id === 'target'");
  // The shell has a second exit button. Move it clear to exercise the child's own bridge.
  if (compare) await page("host.querySelector('.wf-mode-banner').style.left = '24%'");
  await click('.wf-mode-banner button');
  await check("__wf.getState().tool === 'browse' && !root.querySelector('.wf-composer-popover') && dialog.open");
  await tool('area');
  await move('#target', 'doc');
  await ab(session, ['mouse', 'down', 'left']);
  await move('#other', 'doc');
  await move('dialog p', 'doc');
  await ab(session, ['mouse', 'up', 'left']);
  await check("stage.matches(':modal') && root.querySelector('.wf-composer-popover') && dialog.open");
  await escape();
  if (compare) {
    await click('[data-wf-choices-toggle]', 'host');
    await check("host.querySelector('[data-wf-quick-choices]')");
  }
  await tool('move');
  await click('#target', 'doc');
  await check("__wf.getState().tool === 'move-pick-dest' && dialog.open && !stage.matches(':modal')");
  await click('#other', 'doc');
  await check("root.querySelector('.wf-move-card') && stage.matches(':modal')");
  if (compare) await check("!host.querySelector('[data-wf-quick-choices]')");
  await escape();
  await check("dialog.open && !root.querySelector('.wf-move-card') && !stage.matches(':modal')");
  if (compare) await check("host.querySelector('[data-wf-quick-choices]')");
  await page("dialog.append(menu); menu.showPopover()");
  await tool('element');
  await check("menu.matches(':popover-open') && dialog.open && __wf.getState().tool === 'element'");
  const rect = await move('#item', 'doc');
  await check("!root.querySelector('.wf-hover-box').hidden && menu.matches(':popover-open') && !stage.matches(':modal')");
  await click();
  await check(`win.stats.promotions.at(-1) && dialog.open && stage.matches(':modal') && root.activeElement?.matches('${editor}')`);
  await ab(session, ['keyboard', 'type', 'layer note']);
  const focused = await page(`const ta = root.activeElement;
    ta.setSelectionRange(1, 5, 'backward');
    const popup = doc.body.appendChild(doc.createElement('div'));
    popup.popover = 'manual';
    popup.showPopover();
    await tick();
    const intact = () => root.activeElement === ta && ta.value === 'layer note' &&
      ta.selectionStart === 1 && ta.selectionEnd === 5 && ta.selectionDirection === 'backward';
    const first = intact();
    const other = win.addDialog();
    await tick();
    const second = intact();
    other.close();
    popup.remove();
    return [first, second];`);
  assert.deepEqual(focused, [true, true], 're-raising must preserve editor focus and backward selection');
  await click('[data-wf-save-note]');
  await check("__wf.getState().annotationCount === 1 && dialog.open && !stage.matches(':modal')");
  const target = await page('return __wf.exportRaw().annotations[0].target');
  assert.equal(target.selectorHint, '#item');
  assert.deepEqual([target.rect.x, target.rect.y, target.rect.w, target.rect.h], rect);
  await click('.wf-pin');
  await check(`root.querySelector('${editor}')?.value === 'layer note' && stage.matches(':modal')`);
  await escape();
  await check("!stage.matches(':modal') && dialog.open && win.stats.cancels === 0");
  await tool('element');
  await click('#target', 'doc');
  await check("stage.matches(':modal') && root.querySelector('.wf-composer-popover')");
  await page(`root.querySelector('[data-wf-tweak-toggle]').click();
    root.querySelector('[data-wf-tweak-input="display"]').click();
    root.querySelector('[data-wf-save-note]').click();`);
  await check("root.querySelector('.wf-rescue-btn') && !stage.matches(':modal')");
  await click('[data-wf-summary-btn]', 'host');
  await check("host.querySelector('.wf-modal') && dialog.open && (host !== root || stage.matches(':modal'))");
  await click('.wf-modal [data-wf-compare-orig]', 'host');
  await check("host.querySelector('.wf-contrast-bar') && !stage.matches(':modal')");
  await click('.wf-contrast-bar [data-wf-compare-orig]', 'host');
  await check("!__wf.getState().compareOriginalMode && root.querySelector('.wf-rescue-btn')");
  await click('[data-wf-back-to-summary]', 'host');
  await check("host.querySelector('.wf-modal')");
  await click('.wf-modal textarea', 'host');
  if (!compare) {
    await ab(session, ['keyboard', 'type', 'summary note']);
    const summaryFocus = await page(`const ta = host.activeElement;
      ta.setSelectionRange(2, 6);
      const other = win.addDialog();
      await tick();
      const result = [ta === host.activeElement, ta.value, ta.selectionStart, ta.selectionEnd];
      other.close();
      return result;`);
    assert.deepEqual(summaryFocus, [true, 'summary note', 2, 6]);
  }
  await escape();
  await check("!__wf.getState().summaryOpen && dialog.open");
  await click('.wf-rescue-btn');
  await check("!root.querySelector('.wf-rescue-btn') && doc.querySelector('#target').offsetWidth > 0");
  await check("dialog.open && win.stats.clicks === 2 && win.stats.cancels === 0");

  await tool('text');
  await check("dialog.open && !stage.matches(':modal') && __wf.getState().tool === 'text'");
  const [x, y, w, h] = await move('dialog p', 'doc');
  await ab(session, ['mouse', 'move', String(x + 1), String(y + Math.round(h / 2))]);
  await ab(session, ['mouse', 'down', 'left']);
  await ab(session, ['mouse', 'move', String(x + w - 1), String(y + Math.round(h / 2))]);
  await ab(session, ['mouse', 'up', 'left']);
  await check("dialog.open && stage.matches(':modal') && root.querySelector('.wf-quote-box')?.textContent.includes('ordinary dialog')");
  await escape();
  await check("dialog.open && !stage.matches(':modal') && win.stats.cancels === 0");

  if (!compare) {
    await page("dialog.close(); dialog.removeAttribute('closedby'); dialog.showModal()");
    await click('[data-wf-list-toggle]', 'host');
    await check("dialog.open && stage.matches(':modal') && root.querySelector('.wf-list-popover')");
    await escape();
    await check("dialog.open && !stage.matches(':modal') && !__wf.getState().listOpen");
    await page("__wf.hide()");
    await check("dialog.open && !stage.matches(':popover-open, :modal')");
    await page("__wf.show()");
    await check("dialog.open && stage.matches(':popover-open')");
  } else {
    await click('[data-wf-cand-id="B"]', 'host');
    await page("frames[1].addDialog()");
    await tool('element');
    await click('#target', 'frames[1].document');
    await check("frames[1].document.querySelector('#wf-overlay-host').shadowRoot.querySelector('.wf-stage:modal')");
    await ab(session, ['keyboard', 'type', 'dirty B']);
    await check('__wf.getState().hasDirtyDraft');
    await page(`const switchTo = id => host.querySelector('[data-wf-cand-id="' + id + '"]').click();
      const frameB = frames[1];
      const dialogB = frameB.document.querySelector('dialog');
      dialogB.close();
      await tick();
      // MutationObserver runs before the posted deactivation arrives.
      dialogB.showModal();
      switchTo('A');
      doc.querySelector('#page-input').focus();`);
    await check("frames[1].document.querySelector('#wf-overlay-host').shadowRoot.querySelector('.wf-stage:popover-open') && document.activeElement === win.frameElement && doc.activeElement.id === 'page-input'");
    const race = await page(`const b = frames[1];
      const messages = [];
      b.addEventListener('message', e => {
        if (e.data?.type === 'wf:set-frame-active') messages.push(e.data.active);
      });
      host.querySelector('[data-wf-cand-id="B"]').click();
      host.querySelector('[data-wf-cand-id="A"]').click();
      doc.querySelector('#page-input').focus();
      await tick();
      return [messages, b.stats.hiddenShows, document.activeElement === win.frameElement, doc.activeElement.id];`);
    assert.deepEqual(race, [[true, false], 0, true, 'page-input'], 'hidden B must never steal A focus');
    await click('[data-wf-cand-id="B"]', 'host');
    await check("frames[1].document.querySelector('#wf-overlay-host').shadowRoot.querySelector('.wf-stage:modal textarea')?.value === 'dirty B'");
  }
  assert.deepEqual(await abErrors(session), []);
  assert.deepEqual(await abConsoleErrors(session), []);
  await ab(session, ['close']);
  logStep(compare ? 'Candidate top layer' : 'Standalone top layer', 'light dismiss, inert picking, modal focus, controls and late portal'
    + (compare ? '' : ', open shadow dialogs and menus, caret, drag, checkbox and panel clicks'));
}

async function checkLegacyStage(session) {
  const reset = await abEval(session, `(() => {
    const root = document.querySelector('#wf-overlay-host').shadowRoot;
    const stage = root.querySelector('.wf-stage');
    const s = getComputedStyle(stage);
    return [stage.open, stage.hasAttribute('popover'), s.position, s.display, s.pointerEvents,
      s.overflow, s.margin, s.padding, s.borderWidth, s.maxWidth, s.maxHeight, s.backgroundColor,
      s.color === getComputedStyle(root.host).color, root.querySelector('.wf-dock').offsetWidth > 0];
  })()`);
  assert.deepEqual(reset, [false, false, 'fixed', 'block', 'none', 'visible', '0px', '0px', '0px',
    'none', 'none', 'rgba(0, 0, 0, 0)', true, true]);
}

async function checkQuickChoices(session, workDir) {
  const input = join(workDir, 'quick.html');
  const choices = join(workDir, 'quick.json');
  await writeFile(input, `<!doctype html><meta charset="utf-8"><header id="sticky-nav" style="position:sticky;top:0;width:360px;height:48px;margin:0 auto">Sticky</header>
    <div id="first" style="margin:24px auto;width:240px;height:48px">First</div>
    <button id="page" popovertarget="pop-menu">Page</button>
    <div id="pop-menu" popover="auto" style="position:fixed;inset:80px auto auto 80px;margin:0"><button id="pop-item">Pop</button></div>
    <dialog closedby="any"><button onclick="this.textContent='clicked'">Dialog</button></dialog>
    <dialog id="text-only-dlg" closedby="any">Only text</dialog>
    <style>#late:not(:target){display:none}</style>
    <div style="height:1500px"></div><div id="late">Late</div><div id="end" style="height:48px">End</div>`);
  const pair = ['--candidate', `A:横向=${input}`, '--candidate', `B:纵向=${input}`];
  const load = async (name, args) => {
    const output = join(workDir, name + '.html');
    const pack = await runCliJson(['pack', ...args, '--out', output]);
    assert.equal(pack.code, 0, pack.stdout);
    await ab(session, ['open', pathToFileURL(output).href]);
  };
  const page = (body) => abEval(session, `(async () => {
    const root = document.getElementById('wf-overlay-host').shadowRoot;
    const $ = selector => root.querySelector(selector);
    const click = selector => $(selector).click();
    const pressed = selector => $(selector)?.getAttribute('aria-pressed');
    const state = () => __wf.getState();
    const card = () => $('[data-wf-quick-choices="1"]');
    const progress = () => $('[data-wf-choices-toggle]').textContent.trim();
    const esc = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', cancelable: true }));
    const wait = async predicate => {
      const end = performance.now() + 2500;
      while (!predicate() && performance.now() < end) await new Promise(requestAnimationFrame);
      if (!predicate()) throw Error('quick choices timed out: ' + predicate);
    };
    ${body}
  })()`);
  const dragSelectorBy = async (selector, dx, dy) => {
    const [cx, cy] = await page(`
      const r = $(${JSON.stringify(selector)}).getBoundingClientRect();
      return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
    `);
    await ab(session, ['mouse', 'move', String(cx), String(cy)]);
    await ab(session, ['mouse', 'down', 'left']);
    await ab(session, ['mouse', 'move', String(cx + dx), String(cy + dy)]);
    await ab(session, ['mouse', 'up', 'left']);
    return [cx + dx, cy + dy];
  };
  const dragGripBy = (dx, dy) => dragSelectorBy('[data-wf-quick-grip]', dx, dy);
  const dblclickGrip = async () => {
    const [cx, cy] = await page(`
      const r = $('[data-wf-quick-grip]').getBoundingClientRect();
      return [Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2)];
    `);
    await ab(session, ['batch', '--bail', `mouse move ${cx} ${cy}`, 'mouse down left', 'mouse up left', 'mouse down left', 'mouse up left']);
  };
  await load('quick-plain', ['--input', input]);
  assert.equal(await page("return !!(card() || $('[data-wf-choices-toggle]'))"), false);
  await ab(session, ['set', 'viewport', '1440', '860']);
  const nested = join(workDir, 'nested.html');
  await writeFile(nested, `<!doctype html><meta charset="utf-8"><style>
    body { margin:0; height:3000px }
    aside, section { overflow:auto; width:240px; height:200px }
    aside { position:fixed; top:100px; left:40px }
    section { margin-left:52% }
    header, nav { position:sticky; top:0; height:48px }
    nav { width:180px; margin-left:35% }
  </style>
  <nav id="nav">Navigation</nav>
  <aside><div style="height:730px"></div><div id="deep" style="height:48px">Deep</div><div style="height:420px"></div></aside>
  <div style="height:1300px"></div>
  <section><header id="title">Title</header><div style="height:1100px"></div></section>`);
  await writeFile(choices, JSON.stringify([{
    id: 'nested', label: '定位', options: ['deep', 'title', 'nav'].map(id => ({ id, label: id, anchor: '#' + id })),
  }]));
  for (const compare of [false, true]) {
    const mode = compare ? 'compare' : 'standalone';
    const args = compare ? ['--candidate', `A:甲=${nested}`, '--candidate', `B:乙=${nested}`] : ['--input', nested];
    await load('nested-' + mode, [...args, '--choices', choices]);
    await page(`click('[data-wf-choices-toggle]'); if (${compare}) click('[data-wf-quick-step="nested"]');`);
    for (const id of ['deep', 'title', 'nav']) {
      if (id === 'nav') await dragGripBy(0, -700);
      const result = await page(`
        const win = ${compare ? 'frames[0]' : 'window'};
        const doc = win.document;
        const target = doc.getElementById('${id}');
        const box = doc.getElementById('wf-overlay-host').shadowRoot.querySelector('.wf-hover-box');
        const before = win.scrollY;
        const overlaps = () => {
          const r = target.getBoundingClientRect();
          const c = card().getBoundingClientRect();
          return c.left < r.right && c.right > r.left && c.top < r.bottom && c.bottom > r.top;
        };
        if (target.id === 'nav' && (!before || !overlaps())) throw Error('expected a covered sticky navigation');
        let settled = target.id === 'nav';
        if (!settled) doc.addEventListener('scrollend', () => { settled = true; }, { capture: true, once: true });
        click('[data-wf-quick-view-opt="${id}"]');
        await wait(() => settled && !box.hidden && !overlaps());
        const r = target.getBoundingClientRect();
        const b = box.getBoundingClientRect();
        const ratio = await new Promise(resolve => {
          const observer = new win.IntersectionObserver(([entry]) => {
            observer.disconnect();
            resolve(entry.intersectionRatio);
          });
          observer.observe(target);
        });
        return {
          ratio, aligned: ['top', 'left', 'right', 'bottom'].every(key => Math.abs(b[key] - r[key]) < 2),
          clear: !!card() && !overlaps(), pageY: win.scrollY, sidebarY: doc.querySelector('aside').scrollTop,
          keptPosition: target.id !== 'nav' || win.scrollY === before,
        };
      `);
      assert.equal(result.ratio, 1, mode + ' ' + id + ' must be fully visible');
      assert.ok(result.aligned && result.clear && result.keptPosition, JSON.stringify(result));
      logStep(mode + ' anchor ' + id, JSON.stringify(result));
    }
  }
  await ab(session, ['set', 'viewport', '1440', '900']);
  const options = [{ id: 'end', label: '底栏', anchor: '#end' }, { id: 'missing', label: '缺失', anchor: 'missing' }];
  const late = { id: 'late', label: '延迟显示', anchor: '#late' };
  await writeFile(choices, JSON.stringify([
    { id: 'layout', label: '布局', options: [{ ...options[0], candidateIds: ['A', 'B'] }, options[1], late] },
    { id: 'details', label: '细节', whenCandidate: 'A', mode: 'multi', options },
  ]));
  await load('quick-compare', [...pair, '--choices', choices]);
  assert.deepEqual(await page(`
    const initial = [!!card(), state().quickChoicesOpen, progress(), state().quickChoicesStepKey, state().quickChoicesPos];
    click('[data-wf-choices-toggle]');
    const noAlignButtons = root.querySelectorAll('[data-wf-quick-align]').length === 0;
    click('[data-wf-quick-next]');
    click('[data-wf-quick-prev]');
    click('[data-wf-quick-collapse]');
    if (card()) throw Error('collapse did not hide the quick choices card');
    click('[data-wf-choices-toggle]');
    click('[data-wf-quick-pref="A"]');
    click('[data-wf-quick-next]');
    click('[data-wf-quick-option="end"]');
    click('[data-wf-quick-view="B"]');
    const win = frames[1];
    const target = win.document.getElementById('end');
    const box = win.document.getElementById('wf-overlay-host').shadowRoot.querySelector('.wf-hover-box');
    await wait(() => card() && !box.hidden && target.getBoundingClientRect().bottom < card().getBoundingClientRect().top
      && Math.abs(box.getBoundingClientRect().top - target.getBoundingClientRect().top) < 4 && !$('.wf-toast').hidden);
    const toast = $('.wf-toast');
    const aligned = toast.getBoundingClientRect().bottom < 100 && target.getBoundingClientRect().top > 0;
    click('[data-wf-quick-view=""]');
    await wait(() => toast.textContent.includes('未在当前视图找到锚点'));
    return [...initial, noAlignButtons, progress(), state().activeCandidateId, aligned, !!card(), toast.classList.contains('is-top')];
  `), [false, false, '选择 0/2', '__pref__', null, true, '选择 2/3', 'B', true, true, true]);
  assert.deepEqual(await page(`
    click('[data-wf-quick-step="details"]');
    click('[data-wf-quick-neutral="deferred"]');
    click('[data-wf-quick-overview]');
    const overview = [...root.querySelectorAll('[data-wf-quick-jump]')].map(b => b.textContent);
    click('[data-wf-quick-jump="details"]');
    click('[data-wf-summary-btn]');
    const modal = [!card(), pressed('[data-wf-pref-cand="A"]'), pressed('[data-wf-choice-opt="layout:end"]'),
      pressed('[data-wf-choice-neutral="details:deferred"]'), $('[data-wf-choices-count]').textContent];
    click('[data-wf-pref-cand="B"]');
    click('[data-wf-choice-opt="layout:end"]');
    const reduced = progress();
    esc();
    const fallback = [state().quickChoicesStepKey, !!$('[data-wf-quick-step="details"]'), pressed('[data-wf-quick-pref="B"]')];
    click('[data-wf-quick-pref="A"]');
    click('[data-wf-quick-step="details"]');
    return [overview.map((text,i) => text.includes(['方案 A', '底栏', '暂不选'][i])), modal, reduced, fallback,
      pressed('[data-wf-quick-neutral="deferred"]'), progress()];
  `), [[true, true, true], [true, 'true', 'true', 'true', '已选 2 / 2'], '选择 1/2', ['__pref__', false, 'true'], 'true', '选择 2/3']);
  await ab(session, ['reload']);
  assert.deepEqual(await page(`
    const closedAfterReload = !card() && !state().quickChoicesOpen;
    const restored = progress();
    click('[data-wf-choices-toggle]');
    const r = card().getBoundingClientRect();
    const touchActions = [
      getComputedStyle($('[data-wf-quick-grip]')).touchAction,
      getComputedStyle($('[data-wf-quick-spacer]')).touchAction,
      getComputedStyle($('.wf-qc-tabs')).touchAction,
    ];
    return [closedAfterReload, restored, Math.abs(r.left + r.right - innerWidth) < 2, root.querySelectorAll('[data-wf-quick-align]').length === 0, touchActions];
  `), [true, '选择 2/3', true, true, ['none', 'none', 'pan-x']]);
  // Drag quick-choices freely over candidate iframe to upper-left corner, verify position persistence & top-avoidance locate
  await dragGripBy(-280, -420);
  assert.deepEqual(await page(`
    const afterDrag = card().getBoundingClientRect();
    const pos = state().quickChoicesPos;
    const shieldHidden = $('.wf-drag-shield').hidden;
    click('[data-wf-quick-step="layout"]');
    const afterStep = card().getBoundingClientRect();
    click('[data-wf-quick-view="B"]');
    const win = frames[1];
    const target = win.document.getElementById('end');
    const box = win.document.getElementById('wf-overlay-host').shadowRoot.querySelector('.wf-hover-box');
    await wait(() => card() && !box.hidden && target.getBoundingClientRect().top >= card().getBoundingClientRect().bottom
      && Math.abs(box.getBoundingClientRect().top - target.getBoundingClientRect().top) < 4);
    return [
      shieldHidden,
      afterDrag.left < 250 && afterDrag.top < 260,
      pos !== null && Math.abs(pos.left - afterDrag.left) <= 1 && Math.abs(pos.top - afterDrag.top) <= 1,
      Math.abs(afterStep.left - afterDrag.left) <= 1 && Math.abs(afterStep.top - afterDrag.top) <= 1,
      target.getBoundingClientRect().top >= card().getBoundingClientRect().bottom,
    ];
  `), [true, true, true, true, true]);
  // Drag to far right then shrink viewport: card must stay clamped inside viewport, and dblclick grip resets to center
  await dragGripBy(900, 120);
  await ab(session, ['set', 'viewport', '900', '700']);
  assert.equal(await page(`
    await wait(() => {
      const r = card().getBoundingClientRect();
      return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
    });
    return true;
  `), true, 'dragged quick-choices card must clamp inside viewport on resize');
  await ab(session, ['set', 'viewport', '1440', '900']);
  assert.equal(await page(`
    await wait(() => innerWidth === 1440 && innerHeight === 900);
    $('[data-wf-quick-step]').dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    return state().quickChoicesPos !== null;
  `), true, 'dblclick on a header button must not reset dragged position');
  await dblclickGrip();
  assert.deepEqual(await page(`
    const r = card().getBoundingClientRect();
    const resetCentered = state().quickChoicesPos === null && Math.abs(r.left + r.right - innerWidth) < 2 && r.bottom > innerHeight - 100;
    click('[data-wf-list-toggle]');
    const list = state().listOpen && !card();
    click('[data-wf-choices-toggle]');
    const back = !state().listOpen && !!card();
    const tools = ['element','area','text','move','page'].map(tool => {
      click('[data-wf-tool="' + tool + '"]');
      const hidden = !card();
      esc();
      return hidden && !!card() && state().tool === 'browse';
    });
    click('[data-wf-summary-btn]');
    esc();
    const afterSummary = !!card();
    click('[data-wf-tool="page"]');
    const input = $('.wf-composer-popover textarea');
    input.value = 'unsaved';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    click('[data-wf-summary-btn]');
    const guarded = state().dirtyGuardOpen && !card();
    esc();
    const editor = !state().dirtyGuardOpen && !card() && state().composerOpen;
    esc();
    const restoredAfterEditor = !!card();
    esc();
    const collapsed = !card();
    click('[data-wf-list-toggle]');
    esc();
    return [resetCentered, list, back, tools, afterSummary, guarded && editor && restoredAfterEditor && collapsed && !state().listOpen && !card()];
  `), [true, true, true, [true, true, true, true, true], true, true]);
  await ab(session, ['set', 'viewport', '860', '900']);
  await ab(session, ['reload']);
  assert.equal(await page("return !card() && !!$('[data-wf-choices-toggle]')"), true);
  await ab(session, ['set', 'viewport', '390', '844']);
  await ab(session, ['reload']);
  const fits = { overflow: 0, visible: ['方案 A', '方案 B'] };
  const narrow = await page(`
    const measure = () => {
      const seg = $('.wf-seg');
      const bounds = seg.getBoundingClientRect();
      const visible = [...seg.querySelectorAll('.wf-cand-btn')].filter(button => {
        const r = button.getBoundingClientRect();
        return r.width > 0 && r.left >= bounds.left && r.right <= bounds.right && button.scrollWidth <= button.clientWidth;
      }).map(button => button.textContent);
      return { overflow: seg.scrollWidth - seg.clientWidth, visible };
    };
    const collapsed = !card() && measure();
    click('[data-wf-choices-toggle]');
    click('[data-wf-quick-step="layout"]');
    const expanded = !!card() && measure();
    const clipped = [...root.querySelectorAll('.wf-dock, .wf-quick-choices, .wf-qc-row')]
      .filter(el => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth || el.getBoundingClientRect().left < 0)
      .map(el => el.className);
    return { collapsed, expanded, clipped };
  `);
  assert.deepEqual(narrow, { collapsed: fits, expanded: fits, clipped: [] });
  logStep('390×844 switcher', JSON.stringify(narrow));
  // Let the real :target lookup run past its deferred animation frame after dismissal.
  const checkCancelled = async (win, dismiss) => assert.equal(await page(`
    const win = ${win};
    const doc = win.document;
    win.location.hash = '';
    const height = doc.scrollingElement.scrollHeight;
    $('[data-wf-quick-option="late"]').parentElement.querySelector('[data-wf-quick-view]').click();
    click('${dismiss}');
    await wait(() => win.location.hash === '#late');
    await new Promise(resolve => win.setTimeout(() => win.requestAnimationFrame(resolve), 0));
    return doc.scrollingElement.scrollHeight === height + doc.getElementById('late').offsetHeight
      && doc.getElementById('wf-overlay-host').shadowRoot.querySelector('.wf-hover-box').hidden;
  `), true, win + ' must release pending anchor space on ' + dismiss);
  await checkCancelled('frames[0]', '[data-wf-quick-collapse]');
  await ab(session, ['set', 'viewport', '1440', '900']);
  for (const mode of ['single', 'multi']) {
    await load('quick-' + mode, [...pair, '--selection-mode', mode]);
    assert.deepEqual(await page(`
      const closedByDefault = !card() && !state().quickChoicesOpen;
      click('[data-wf-choices-toggle]');
      const beforeUnloadBlocked = () => {
        const ev = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(ev);
        return ev.defaultPrevented;
      };
      const thin = card().classList.contains('is-thin') && card().offsetHeight < 60 && root.querySelectorAll('[data-wf-quick-align]').length === 0;
      const beforeInitial = beforeUnloadBlocked();
      click('[data-wf-quick-pref="A"]');
      const beforePreferred = beforeUnloadBlocked();
      click('[data-wf-quick-pref="B"]');
      const ids = state().preference.candidateIds;
      click('[data-wf-quick-neutral="none_fit"]');
      const beforeNeutral = beforeUnloadBlocked();
      const neutral = [state().preference.status, progress()];
      click('[data-wf-quick-neutral="none_fit"]');
      const beforeCleared = beforeUnloadBlocked();
      return [closedByDefault, thin, ids, neutral, progress(), [beforeInitial, beforePreferred, beforeNeutral, beforeCleared]];
    `), [true, true, mode === 'multi' ? ['A', 'B'] : ['B'], ['none_fit', '选择 1/1'], '选择 0/1', [false, true, true, false]]);
    if (mode === 'single') {
      const beforeThinRect = await page('const r = card().getBoundingClientRect(); return [Math.round(r.left), Math.round(r.top)];');
      await dragGripBy(-160, -240);
      assert.equal(await page(`
        const r = card().getBoundingClientRect();
        return $('.wf-drag-shield').hidden && r.left < ${beforeThinRect[0] - 120} && r.top < ${beforeThinRect[1] - 200};
      `), true, 'thin preference bar must be freely draggable');
      await dblclickGrip();
      assert.equal(await page('return state().quickChoicesPos === null'), true, 'dblclick grip must reset thin bar');
      const targetPt = await page(`
        click('[data-wf-tool="element"]');
        const r = frames[0].document.getElementById('page').getBoundingClientRect();
        return [r.left + r.width / 2, r.top + r.height / 2].map(Math.round);
      `);
      await ab(session, ['mouse', 'move', ...targetPt.map(String)]);
      await ab(session, ['mouse', 'down', 'left']);
      await ab(session, ['mouse', 'up', 'left']);
      assert.deepEqual(await page(`
        await wait(() => !!frames[0].document.getElementById('wf-overlay-host')?.shadowRoot?.querySelector('.wf-composer-popover textarea'));
        const ta = frames[0].document.getElementById('wf-overlay-host').shadowRoot.querySelector('.wf-composer-popover textarea');
        ta.value = 'unsaved frame draft';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
        await wait(() => state().hasDirtyDraft);
        const oldDoc = frames[0].document;
        const frameEl = document.querySelector('iframe.wf-candidate-frame[data-candidate-id="A"]');
        frameEl.srcdoc = frameEl.srcdoc;
        await wait(() => frames[0].document !== oldDoc && !!frames[0].document.getElementById('wf-overlay-host')?.shadowRoot?.querySelector('.wf-stage'));
        await new Promise(resolve => setTimeout(resolve, 60));
        const dirtyAfterReload = state().hasDirtyDraft;
        click('[data-wf-summary-btn]');
        return { dirtyAfterReload, summaryOpen: state().summaryOpen, dirtyGuardOpen: state().dirtyGuardOpen };
      `), { dirtyAfterReload: false, summaryOpen: true, dirtyGuardOpen: false });
    }
  }
  await writeFile(choices, JSON.stringify([{
    id: 'single', label: '单页',
    options: [
      { id: 'sticky', label: '吸顶', anchor: '#sticky-nav' },
      { id: 'first', label: '页首', anchor: '#first' },
      ...options, late,
    ],
  }]));
  await load('quick-dialog', ['--input', input, '--choices', choices]);
  assert.deepEqual(await page(`
    const closedByDefault = !card() && !state().quickChoicesOpen;
    click('[data-wf-choices-toggle]');
    const views = () => root.querySelectorAll('[data-wf-quick-view]');
    views()[3].focus();
    views()[3].click();
    return [closedByDefault, root.activeElement === views()[3]];
  `), [true, true], 'standalone card must default closed and retain focus on locate click');
  // B2 + B4: dragging over an open [popover="auto"] that calls stopPropagation() on pointerup must end cleanly
  // and real double-click on grip must reset without leaking pointerup/dblclick to the popover.
  const popBefore = await page(`
    const pop = document.getElementById('pop-menu');
    window.__popUp = 0;
    window.__popDbl = 0;
    pop.addEventListener('pointerup', e => { window.__popUp++; e.stopPropagation(); });
    pop.addEventListener('dblclick', () => window.__popDbl++);
    document.getElementById('page').click();
    await new Promise(requestAnimationFrame);
    const r = card().getBoundingClientRect();
    return [pop.matches(':popover-open'), Math.round(r.left), Math.round(r.top)];
  `);
  assert.equal(popBefore[0], true);
  const [dropX, dropY] = await dragGripBy(140, -180);
  await ab(session, ['mouse', 'move', String(dropX + 160), String(dropY + 40)]);
  const afterPopDrag = await page(`
    const r = card().getBoundingClientRect();
    return [
      document.getElementById('pop-menu').matches(':popover-open'),
      $('.wf-drag-shield').hidden,
      Math.round(r.left),
      Math.round(r.top),
      window.__popUp,
    ];
  `);
  assert.equal(afterPopDrag[0], true, 'popover must stay open after drag');
  assert.equal(afterPopDrag[1], true, 'drag shield must hide even if popover stops pointerup propagation');
  assert.equal(afterPopDrag[4], 0, 'quick-choices drag release must not leak pointerup to popover');
  assert.ok(afterPopDrag[2] > popBefore[1] + 100 && afterPopDrag[2] < popBefore[1] + 200, `card must not keep following pointer after release: ${JSON.stringify([popBefore, afterPopDrag])}`);
  await delay(500);
  await dblclickGrip();
  assert.deepEqual(await page(`
    const ok = [
      document.getElementById('pop-menu').matches(':popover-open'),
      state().quickChoicesPos === null,
      window.__popUp === 0,
      window.__popDbl === 0,
    ];
    document.getElementById('pop-menu').hidePopover();
    return ok;
  `), [true, true, true, true], 'real double-click on grip over open popover must reset card without leaking events');
  // B3: top-dragged card covering #first (scrollY=0) or sticky #sticky-nav (when scrolled down) must auto-reposition clear of target.
  await dragGripBy(0, -560);
  assert.equal(await page(`
    click('[data-wf-quick-view-opt="end"]');
    await wait(() => scrollY > 0);
    click('[data-wf-quick-view-opt="sticky"]');
    const sticky = document.getElementById('sticky-nav');
    const box = $('.wf-hover-box');
    const clearOf = (el) => {
      const fr = el.getBoundingClientRect();
      const cr = card().getBoundingClientRect();
      const br = box.getBoundingClientRect();
      const overlap = cr.left < fr.right && cr.right > fr.left && cr.top < fr.bottom && cr.bottom > fr.top;
      return !box.hidden && Math.abs(br.top - fr.top) < 4 && !overlap;
    };
    await wait(() => clearOf(sticky));
    return true;
  `), true, 'locating sticky header under a top-dragged card must move card clear of sticky header');
  await dragGripBy(0, -500);
  assert.equal(await page(`
    click('[data-wf-quick-view-opt="first"]');
    const first = document.getElementById('first');
    const box = $('.wf-hover-box');
    const clear = () => {
      const fr = first.getBoundingClientRect();
      const cr = card().getBoundingClientRect();
      const br = box.getBoundingClientRect();
      const overlap = cr.left < fr.right && cr.right > fr.left && cr.top < fr.bottom && cr.bottom > fr.top;
      return !box.hidden && Math.abs(br.top - fr.top) < 4 && !overlap;
    };
    await wait(clear);
    return true;
  `), true, 'locating top-of-page target under a top-dragged card must move card clear of target');
  await dblclickGrip();
  // B1 (text-only dialog): dragging and double-clicking quick-choices over text-only <dialog closedby="any"> must keep dialog open.
  const textDlgBefore = await page(`
    const dlg = document.getElementById('text-only-dlg');
    window.__textDlgCancels = 0;
    dlg.addEventListener('cancel', () => window.__textDlgCancels++);
    dlg.showModal();
    await new Promise(requestAnimationFrame);
    const r = card().getBoundingClientRect();
    return [Math.round(r.left), Math.round(r.top)];
  `);
  await dragGripBy(-120, -160);
  assert.equal(await page(`
    const r = card().getBoundingClientRect();
    return document.getElementById('text-only-dlg').open
      && window.__textDlgCancels === 0
      && $('.wf-drag-shield').hidden
      && r.left < ${textDlgBefore[0] - 80}
      && r.top < ${textDlgBefore[1] - 120};
  `), true, 'dragging grip over text-only <dialog closedby="any"> must move card without closing dialog');
  await delay(500);
  await dblclickGrip();
  assert.equal(await page(`
    const ok = document.getElementById('text-only-dlg').open && window.__textDlgCancels === 0 && state().quickChoicesPos === null;
    document.getElementById('text-only-dlg').close();
    return ok;
  `), true, 'double-clicking grip over text-only <dialog closedby="any"> must reset card without closing dialog');
  // B1 (dialog with button): dragging and double-clicking quick-choices over <dialog closedby="any"> must move/reset card without closing dialog or leaking pointerup.
  const dialogBefore = await page(`
    const dlg = document.querySelector('dialog');
    window.__dlgCancels = 0;
    window.__dlgBtnUp = 0;
    dlg.addEventListener('cancel', () => window.__dlgCancels++);
    dlg.querySelector('button').addEventListener('pointerup', () => window.__dlgBtnUp++);
    dlg.showModal();
    await new Promise(requestAnimationFrame);
    const r = card().getBoundingClientRect();
    return [Math.round(r.left), Math.round(r.top)];
  `);
  await dragGripBy(-120, -180);
  assert.equal(await page(`
    const r = card().getBoundingClientRect();
    return !!document.querySelector('dialog:modal')
      && window.__dlgCancels === 0
      && window.__dlgBtnUp === 0
      && $('.wf-drag-shield').hidden
      && r.left < ${dialogBefore[0] - 80}
      && r.top < ${dialogBefore[1] - 140};
  `), true, 'dragging quick-choices grip over native <dialog closedby="any"> must move card without closing dialog or leaking pointerup');
  await delay(500);
  await dblclickGrip();
  assert.equal(await page(`
    return !!document.querySelector('dialog:modal') && window.__dlgCancels === 0 && state().quickChoicesPos === null;
  `), true, 'double-clicking grip over native <dialog closedby="any"> must reset card and keep dialog open');
  const point = await page(`
    const rect = $('[data-wf-quick-option="end"]').getBoundingClientRect();
    return [rect.left + rect.width / 2, rect.top + rect.height / 2].map(Math.round);
  `);
  await ab(session, ['mouse', 'move', ...point.map(String)]);
  await ab(session, ['mouse', 'down', 'left']);
  await ab(session, ['mouse', 'up', 'left']);
  assert.deepEqual(await page(`
    const active = !!document.querySelector('dialog:modal') && !$('.wf-stage:modal');
    document.querySelector('dialog').close();
    click('[data-wf-quick-view-opt="end"]');
    await wait(() => document.getElementById('end').getBoundingClientRect().bottom < card().getBoundingClientRect().top);
    return [active, progress(), !!$('[data-wf-quick-pref]'), state().quickChoicesStepKey, $('[data-wf-quick-view-opt="end"]').textContent];
  `), [true, '选择 1/1', false, 'single', '定位查看 ↗']);
  await load('quick-summary', ['--input', input, '--choices', choices]);
  assert.equal(await page(`
    click('[data-wf-summary-btn]');
    root.querySelectorAll('.wf-dim-view-btn')[2].click();
    const target = document.getElementById('end');
    const box = $('.wf-hover-box');
    await wait(() => !card() && !box.hidden && Math.abs(box.getBoundingClientRect().top - target.getBoundingClientRect().top) < 4);
    click('[data-wf-choices-toggle]');
    click('[data-wf-summary-btn]');
    root.querySelectorAll('.wf-dim-view-btn')[2].click();
    await wait(() => card() && !box.hidden && target.getBoundingClientRect().bottom < card().getBoundingClientRect().top
      && Math.abs(box.getBoundingClientRect().top - target.getBoundingClientRect().top) < 4);
    return !state().summaryOpen && target.getBoundingClientRect().top > 0;
  `), true, 'summary locate must respect closed default and locate above restored card when open');
  await load('quick-cancel', ['--input', input, '--choices', choices]);
  await page("click('[data-wf-choices-toggle]')");
  await checkCancelled('window', '[data-wf-quick-collapse]');
  await page("click('[data-wf-choices-toggle]')");
  await checkCancelled('window', '[data-wf-list-toggle]');
  await writeFile(choices, JSON.stringify(Array.from({ length: 8 }, (_, i) => ({
    id: 'step' + i, label: '需要仔细对比的布局维度' + i, options,
  }))));
  await load('quick-overflow', ['--input', input, '--choices', choices]);
  await page("click('[data-wf-choices-toggle]')");
  const collapse = await page(`
    document.querySelector('dialog').showModal();
    await new Promise(requestAnimationFrame);
    const tabs = $('.wf-qc-tabs');
    const r = $('[data-wf-quick-collapse]').getBoundingClientRect();
    const x = Math.round(r.left + r.width / 2);
    const y = Math.round(r.top + r.height / 2);
    const overlaps = [...tabs.children].some(tab => {
      const rect = tab.getBoundingClientRect();
      return rect.left <= x && x < rect.right && rect.top <= y && y < rect.bottom;
    });
    if (tabs.scrollWidth <= tabs.clientWidth || !overlaps) throw Error('expected a clipped tab at the collapse button');
    return [x, y];
  `);
  await ab(session, ['mouse', 'move', ...collapse.map(String)]);
  await ab(session, ['mouse', 'down', 'left']);
  await ab(session, ['mouse', 'up', 'left']);
  assert.equal(await page("return !!document.querySelector('dialog:modal') && !card() && state().quickChoicesStepKey === 'step0'"),
    true, 'a clipped tab must not intercept collapse over a native dialog');
  assert.deepEqual(await abErrors(session), []);
  assert.deepEqual(await abConsoleErrors(session), []);
  await ab(session, ['close']);
  logStep('Quick choices', 'default-closed desktop/narrow, free drag + dblclick reset, top/bottom anchor avoidance, popover drag, conditional drafts, summary sync, overview, tools, Esc, 860/390px, thin bars, native modal');
}

async function checkStandaloneAnchors(session, workDir) {
  const input = join(workDir, 'legacy.html');
  const output = join(workDir, 'legacy-packed.html');
  const choices = join(workDir, 'legacy-choices.json');
  await writeFile(input, `<!doctype html><meta charset="utf-8"><script>
    CSSStyleSheet.prototype.replaceSync = () => { throw Error('unsupported'); };
  </script><style>#tab:not(:target){display:none}</style>
  <div style="height:1400px"></div><div id="tab">target</div><div style="height:1200px"></div>`);
  await writeFile(choices, JSON.stringify([{ id: 'd', label: '主题', options: [
    { id: 'tab', label: '定位目标', anchor: '#tab' }, { id: 'missing', label: '不存在', anchor: 'missing' },
  ] }]));
  const pack = await runCliJson(['pack', '--input', input, '--choices', choices, '--out', output]);
  assert.equal(pack.code, 0, pack.stdout);
  await ab(session, ['open', pathToFileURL(output).href]);
  await ab(session, ['set', 'viewport', '390', '844']);
  await ab(session, ['reload']);
  await checkLegacyStage(session);
  assert.deepEqual(await abEval(session, `(async () => {
    const root = document.getElementById('wf-overlay-host').shadowRoot;
    const collapsed = !root.querySelector('[data-wf-quick-choices]');
    const toggle = root.querySelector('[data-wf-choices-toggle]');
    const compact = toggle.innerText.trim() === '0/1' && toggle.getAttribute('aria-label') === '选择 0/1';
    toggle.click();
    const panel = root.querySelector('[data-wf-quick-choices]');
    const rect = panel.getBoundingClientRect();
    const overflow = [...root.querySelectorAll('.wf-quick-choices, .wf-qc-row, .wf-dock')]
      .filter(el => el.scrollWidth > el.clientWidth).map(el => el.className);
    root.querySelectorAll('[data-wf-quick-view]')[1].click();
    await new Promise(requestAnimationFrame);
    const toast = root.querySelector('.wf-toast');
    return [collapsed, compact, rect.left >= 0 && rect.right <= innerWidth && rect.bottom < innerHeight,
      overflow, !toast.hidden && toast.getBoundingClientRect().bottom < 100];
  })()`), [true, true, true, [], true]);
  const result = await abEval(session, `(async () => {
    const root = document.getElementById('wf-overlay-host').shadowRoot;
    const open = () => root.querySelector('[data-wf-summary-btn]').click();
    root.querySelector('[data-wf-quick-collapse]').click();
    open();
    const overflow = [...root.querySelectorAll('.wf-modal, .wf-modal-columns, .wf-modal-foot, .wf-dim-opt-row')]
      .filter(el => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth).map(el => el.className);
    const links = root.querySelectorAll('.wf-dim-view-btn');
    if (!links.length) return { overflow, links: [] };
    const label = links[0].textContent;
    links[0].click();
    const box = root.querySelector('.wf-hover-box');
    const target = document.getElementById('tab');
    const deadline = performance.now() + 2500;
    const aligned = () => scrollY > 0 && !box.hidden && Math.abs(box.getBoundingClientRect().top - target.getBoundingClientRect().top) < 4
      && Math.abs(target.getBoundingClientRect().top + target.offsetHeight / 2 - innerHeight / 2) < 4;
    while (performance.now() < deadline && !aligned()) {
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    const toast = root.querySelector('.wf-toast').textContent;
    if (!aligned()) throw Error('Expected centered #tab: ' + JSON.stringify({
      scrollY, innerHeight, hidden: box.hidden, box: box.getBoundingClientRect(), target: target.getBoundingClientRect(),
    }));
    open();
    root.querySelectorAll('.wf-dim-view-btn')[1].click();
    await new Promise(resolve => setTimeout(resolve, 0));
    return { overflow, label, toast, hash: location.hash, missing: root.querySelector('.wf-toast').textContent };
  })()`);
  assert.deepEqual(result, { overflow: [], label: '定位查看 ↗', toast: '已定位到 #tab', hash: '#tab',
    missing: '未在当前视图找到锚点「missing」，可能位于其他页签或弹窗内' });
  // A short, vertically centered modal can shift when a pairing error makes the footer taller.
  const [x, y] = await abEval(session, `(() => {
    const root = document.getElementById('wf-overlay-host').shadowRoot;
    root.querySelector('[data-wf-summary-btn]').click();
    root.querySelector('[data-wf-pair-toggle]').click();
    const input = root.querySelector('.wf-pair-row input');
    input.value = 'http://127.0.0.1:23456#' + 'a'.repeat(32);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    window.fetch = () => new Promise(resolve => {
      window.rejectPair = () => resolve(Response.json({ ok: false, code: 'unauthorized', message: '配对码无效，请重新配对。' }, { status: 401 }));
    });
    root.querySelector('.wf-pair-row button').click();
    const rect = root.querySelector('[data-wf-choice-opt]').getBoundingClientRect();
    return [rect.left + rect.width / 2, rect.top + rect.height / 2].map(Math.round);
  })()`);
  await ab(session, ['mouse', 'move', String(x), String(y)]);
  await ab(session, ['mouse', 'down', 'left']);
  const failed = await abEval(session, `(async () => {
    const root = document.getElementById('wf-overlay-host').shadowRoot;
    rejectPair();
    const end = performance.now() + 1500;
    while (!root.querySelector('.wf-inline-error') && performance.now() < end) await new Promise(requestAnimationFrame);
    return !!root.querySelector('.wf-inline-error') && !!root.querySelector('[data-wf-download-json-btn]');
  })()`);
  await ab(session, ['mouse', 'up', 'left']);
  assert.equal(failed, true);
  assert.equal(await abEval(session, '__wf.getState().choiceAnswerCount'), 1, 'pair failure must not shift the pressed option away');
  assert.deepEqual(await abErrors(session), []);
  assert.deepEqual(await abConsoleErrors(session), []);
  await ab(session, ['close']);
  logStep('Standalone choice links', '390px fallback, :target centered and highlighted, missing anchor feedback');
}

async function checkChoiceNavigation(session, workDir) {
  const input = join(workDir, 'anchors.html');
  const output = join(workDir, 'anchors-compare.html');
  const choices = join(workDir, 'anchors.json');
  const key = 'a"b\\c';
  await writeFile(input, `<!doctype html><meta charset="utf-8"><style>
    #route:not(:target) { display:none }
    section { height: 60px; margin: 1500px 0 }
  </style><body>
    <div id="normal">lower priority</div>
    <div data-anchor="normal" hidden>hidden</div>
    <section data-anchor="normal" id="detail">details</section>
    <section id="route">route</section>
    <section id="secret" hidden>secret</section>
    <a id="link" name='a"b\\c'>name</a><div style="height:1200px"></div>
  </body>`);
  const options = [
    { id: 'a', label: '甲', candidateId: 'A' },
    { id: 'b', label: '乙', candidateId: 'B' },
    { id: 'shared', label: '共用', candidateIds: ['B', 'A'], anchor: 'normal' },
    { id: 'current', label: '路由', anchor: '#route' },
    { id: 'missing', label: '缺失', candidateId: 'A', anchor: 'missing' },
    { id: 'hidden', label: '隐藏', anchor: '#secret' },
    { id: 'other', label: '其他' },
    ...Array.from({ length: 12 }, (_, i) => ({ id: 'long' + i, label: 'LongLabel'.repeat(7), candidateIds: ['A', 'B'] })),
  ];
  await writeFile(choices, JSON.stringify([
    { id: 'd', label: '布局', options },
    { id: 'conditional', label: '乙详情', whenCandidate: 'B', options: [
      { id: 'link', label: '链接', anchor: key }, { id: 'skip', label: '跳过' },
    ] },
  ]));
  const pack = await runCliJson(['pack', '--candidate', `A:甲=${input}`, '--candidate', `B:乙=${input}`, '--choices', choices, '--out', output]);
  assert.equal(pack.code, 0, pack.stdout);
  await ab(session, ['open', pathToFileURL(output).href]);
  await ab(session, ['set', 'viewport', '1440', '900']);
  const page = (body) => abEval(session, `(async () => {
    const root = document.getElementById('wf-overlay-host').shadowRoot;
    const $ = (selector) => root.querySelector(selector);
    const button = (label) => [...root.querySelectorAll('button')].find(b => b.textContent.trim() === label);
    const state = () => window.__wf.getState();
    const open = () => $('[data-wf-summary-btn]').click();
    const close = () => $('[aria-label="关闭汇总卡"]').click();
    const option = (id) => $('[data-wf-choice-opt="' + id + '"]');
    const links = (id) => [...option(id).parentElement.querySelectorAll('.wf-dim-view-btn')];
    const download = () => !!$('[data-wf-download-json-btn]');
    const tick = () => new Promise(resolve => setTimeout(resolve, 0));
    ${body}
  })()`);

  const checkFooter = async (mode, expectDownload) => {
    const geometry = await page(`
      const modal = $('.wf-modal').getBoundingClientRect();
      const foot = $('.wf-modal-foot').getBoundingClientRect();
      const clipped = [...root.querySelectorAll('.wf-modal-foot button')].filter(b => {
        const r = b.getBoundingClientRect();
        return b.getClientRects().length && (r.top < Math.max(foot.top, modal.top, 0)
          || r.bottom > Math.min(foot.bottom, modal.bottom, innerHeight));
      }).map(b => b.textContent.trim());
      return [clipped, !!$('[data-wf-download-json-btn]')?.checkVisibility()];
    `);
    assert.deepEqual(geometry, [[], expectDownload], '390×844 footer ' + mode);
  };

  // Hold only the response boundary. Use the real transport, modal and mouse event path.
  await page(`
    window.pending = [];
    window.fetch = (url, init) => new Promise(resolve => {
      const respond = (status, data) => new Promise((consumed) => {
        const response = Response.json(data, { status });
        const read = response.json.bind(response);
        response.json = async () => {
          const data = await read();
          setTimeout(consumed, 0);
          return data;
        };
        resolve(response);
      });
      if (!init.headers.Authorization) throw Error('missing authorization');
      const unauthorized = { ok: false, code: 'unauthorized', message: '配对码无效，请重新配对。' };
      if (url.endsWith('/batches') && init.method === 'POST') {
        window.finishSubmit = status => respond(status, status === 201
          ? { ok: true, batchId: 'batch-001', deduplicated: false }
          : status === 401 ? unauthorized : { ok: false, code: 'internalError', message: '提交失败' });
        return;
      }
      if (!url.endsWith('/health') || init.method !== 'GET') throw Error('unexpected request');
      pending.push(ok => respond(ok ? 200 : 401, ok
        ? { ok, sessionId: 'test', batchCount: 0, outLabel: 'feedback', expiresAt: new Date(Date.now()+60000).toISOString() }
        : unauthorized));
    });
    window.pair = port => {
      $('[data-wf-pair-toggle]').click();
      const input = $('.wf-pair-row input');
      input.value = 'http://127.0.0.1:' + port + '#' + 'a'.repeat(32);
      input.dispatchEvent(new Event('input', { bubbles: true }));
      button('连接').click();
    };
    $('[data-wf-quick-collapse]')?.click();
    open();
    pair(23456);
    button('连接').click();
  `);
  const raceClick = async (selector, response, result, during = 'true', cancel = null) => {
    const [x, y] = await page(`
      const el = $(${JSON.stringify(selector)});
      el.scrollIntoView({ block: 'nearest' });
      const rect = el.getBoundingClientRect();
      return [rect.left + rect.width / 2, rect.top + rect.height / 2].map(Math.round);
    `);
    await ab(session, ['mouse', 'move', String(x), String(y)]);
    await ab(session, ['mouse', 'down', 'left']);
    const retained = await page(`
      const el = $(${JSON.stringify(selector)});
      ${response}
      await tick();
      if (!el.isConnected || !(${during})) return false;
      if (${JSON.stringify(cancel)}) {
        window.dispatchEvent(new Event(${JSON.stringify(cancel)}));
        await tick();
        return !el.isConnected && download();
      }
      return true;
    `);
    await ab(session, ['mouse', 'up', 'left']);
    assert.deepEqual([retained, await page('return ' + result)], [true, true], 'health response during real click on ' + selector);
  };
  await raceClick('[data-wf-choice-opt="d:a"]', 'await pending.pop()(true);', 'state().choiceAnswerCount === 1', "!!$('.wf-banner.is-ok') && !download()");
  assert.deepEqual(await page(`
    await pending.shift()(false);
    await tick();
    return [state().receiverConnected, state().transportKind, download(), !!button('离线导出 ▾')];
  `), [true, 'direct-receiver-http', false, true]);
  await page("button('刷新').click(); button('刷新').click();");
  await raceClick('[data-wf-pref-cand="B"]', 'await pending.pop()(true);', 'state().preference.candidateIds[0] === "B"');
  assert.equal(await page('await pending.shift()(false); await tick(); return state().receiverConnected;'), true);
  await page("button('刷新').click();");
  await raceClick('[data-wf-view-cand="A"]', 'await pending.shift()(true);', '!state().summaryOpen');
  assert.equal(await page("return $('.wf-toast').textContent;"), '当前已在 方案 A · 甲');
  assert.deepEqual(await page(`
    open(); close(); await pending.shift()(false); await tick();
    const offline = !state().receiverConnected && !state().summaryOpen;
    open(); const exposed = download(); await pending.shift()(true); await tick();
    return [offline, exposed, state().receiverConnected, download()];
  `), [true, true, true, false]);
  await ab(session, ['set', 'viewport', '390', '844']);
  await checkFooter('online', false);
  await page("button('离线导出 ▾').click()");
  await checkFooter('expanded', true);
  await page("button('离线导出 ▴').click()");
  await ab(session, ['set', 'viewport', '1440', '900']);
  await page("button('刷新').click()");
  await raceClick('.wf-export-toggle', 'await pending.shift()(true);', 'download()');
  await page("button('离线导出 ▴').click()");
  for (const type of ['pointercancel', 'blur']) {
    await page("button('刷新').click()");
    await raceClick('.wf-export-toggle', 'await pending.shift()(false);', 'download()', '!download()', type);
    await page('close(); open(); await pending.shift()(true);');
  }
  assert.deepEqual(await page(`
    button('离线导出 ▾').click();
    const expanded = download();
    button('预览 Markdown').click();
    const reset = !download();
    button('收起预览').click();
    button('离线导出 ▾').click();
    close(); open(); await pending.shift()(true); await tick();
    const closed = !download();
    button('离线导出 ▾').click();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw Error('permission denied'); } } });
    $('[data-wf-copy-md-btn]').click(); await tick();
    const warn = !!$('.wf-banner.is-warn') && !!$('.wf-md-preview') && !download();
    button('收起预览').click();
    button('刷新').click(); button('断开').click(); await pending.shift()(true); await tick();
    return [expanded, reset, closed, warn, state().receiverConnected, download()];
  `), [true, true, true, true, false, true]);
  await page(`
    const note = $('[data-wf-summary-note]');
    note.value = 'review';
    note.dispatchEvent(new Event('input', { bubbles: true }));
    pair(23456); await pending.shift()(true); await tick();
  `);
  assert.deepEqual(await page(`
    const hadConnectedBanner = !!$('.wf-banner.is-ok');
    button('刷新').click(); await pending.shift()(false); await tick();
    const clearedOnDisconnect = !state().receiverConnected && !$('.wf-banner.is-ok');
    close(); open(); await pending.shift()(true); await tick();
    $('[data-wf-copy-md-btn]').click(); await tick();
    button('刷新').click(); await pending.shift()(false); await tick();
    const preservedOtherBanner = !state().receiverConnected && !!$('.wf-banner.is-warn');
    button('收起预览').click();
    close(); open(); await pending.shift()(true); await tick();
    return [hadConnectedBanner, clearedOnDisconnect, preservedOtherBanner, state().receiverConnected];
  `), [true, true, true, true], 'refresh disconnect must clear stale connected banner without clobbering unrelated banners');
  for (const [index, status] of [401, 500, 201].entries()) {
    assert.deepEqual(await page(`
      $('[data-wf-submit-btn]').click();
      button('断开').click();
      pair(${23457 + index}); await pending.shift()(true);
      const ready = () => state().receiverConnected && $('[data-wf-submit-btn]')?.disabled === false;
      const before = ready();
      await finishSubmit(${status}); await tick();
      return [before, ready(), state().summaryOpen, download(), __wf.exportRaw().summaryNote];
    `), [true, true, true, false, 'review'], 'stale submit after reconnect ' + status);
  }
  await page("button('断开').click()");
  logStep('Summary health races', 'manual and refresh ordering, real option/preference/link/footer clicks, cancel/blur, stale POST, disconnect and export reset');

  assert.deepEqual(await page(`
    const labels = ['a','b','shared','current','other'].map(id => links('d:' + id).map(b => b.textContent));
    return [...labels, links('conditional:link')[0].textContent];
  `), [['当前 · 方案 A'], ['方案 B ↗'], ['方案 B ↗', '方案 A · 定位 ↗'], ['定位查看 ↗'], [], '方案 B ↗']);
  assert.deepEqual(await page(`
    const scroll = () => $('.wf-modal-columns').scrollTop;
    $('.wf-modal-columns').scrollTop = 32;
    const before = scroll();
    option('d:shared').click();
    const afterChoice = scroll();
    $('[data-wf-pref-cand="A"]').click();
    const afterPref = scroll();
    $('[data-wf-pref-cand="B"]').click();
    return [before, afterChoice, afterPref];
  `), [32, 32, 32]);
  const payloadOption = await page("return __wf.exportRaw().choices[0].options[2]");
  assert.deepEqual(payloadOption, { ...options[2], candidateId: null });
  for (const [width, height] of [[1440, 900], [860, 900], [390, 844]]) {
    await ab(session, ['set', 'viewport', String(width), String(height)]);
    assert.deepEqual(await page(`
      return [...root.querySelectorAll('.wf-modal, .wf-modal-columns, .wf-modal-col, .wf-dim-opt-row, .wf-dim-opt-actions, .wf-modal-foot')]
        .filter(el => el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > innerWidth)
        .map(el => el.className);
    `), [], 'horizontal overflow at ' + width);
  }
  await checkFooter('offline', true);
  const jump = async (id, index, candidate, toast, target = null) => {
    const result = await page(`
      if (!state().summaryOpen) open();
      links('${id}')[${index}].click();
      const win = frames[${candidate === 'B' ? 1 : 0}];
      const doc = win.document;
      const target = doc.getElementById('${target}');
      const end = performance.now() + 2500;
      let match = false;
      do {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (!target) match = true;
        else {
          const box = doc.getElementById('wf-overlay-host').shadowRoot.querySelector('.wf-hover-box');
          const rect = target.getBoundingClientRect();
          match = !box.hidden && Math.abs(rect.top - box.getBoundingClientRect().top) < 4
            && Math.abs(rect.top + rect.height / 2 - win.innerHeight / 2) < 5 && win.scrollY > 0;
        }
      } while ((!match || $('.wf-toast').hidden) && performance.now() < end);
      return [state().activeCandidateId, state().summaryOpen, $('.wf-toast').textContent, match, win.location.hash];
    `);
    assert.deepEqual(result.slice(0, 4), [candidate, false, toast, true], id + ': ' + JSON.stringify(result));
    return result[4];
  };
  await jump('d:b', 0, 'B', '已切换至 方案 B · 乙');
  await jump('d:shared', 1, 'A', '已切换至 方案 A · 已定位到 normal', 'detail');
  assert.equal(await jump('d:current', 0, 'A', '已在 方案 A · 已定位到 #route', 'route'), '#route');
  await jump('conditional:link', 0, 'B', '已切换至 方案 B · 已定位到 ' + key, 'link');
  await jump('d:missing', 0, 'A', '已切换至 方案 A（未在当前视图找到锚点「missing」，可能位于其他页签或弹窗内）');
  await jump('d:hidden', 0, 'A', '未在当前视图找到锚点「#secret」，可能位于其他页签或弹窗内');
  // Hold the Hash recheck until the superseding action (or timeout) has completed.
  for (const action of ['switch', 'tool', 'timeout']) {
    const result = await page(`
      const win = frames[0];
      const box = win.document.getElementById('wf-overlay-host').shadowRoot.querySelector('.wf-hover-box');
      const scroll = win.Element.prototype.scrollIntoView;
      const calls = [];
      win.Element.prototype.scrollIntoView = function(...args) {
        calls.push(this.id);
        return scroll.apply(this, args);
      };
      win.location.hash = '';
      await tick();
      const raf = win.requestAnimationFrame;
      const held = [];
      win.requestAnimationFrame = fn => held.push(fn);
      const view = (id, index = 0) => { open(); links('d:' + id)[index].click(); };
      const waitFor = async predicate => {
        const end = performance.now() + 3000;
        while (!predicate() && performance.now() < end) await new Promise(requestAnimationFrame);
        if (!predicate()) throw Error('anchor race timed out: ' + predicate);
      };
      view('current');
      await waitFor(() => held.length && win.location.hash === '#route');
      await tick();
      win.requestAnimationFrame = raf;
      if ('${action}' === 'switch') {
        view('shared');
        await waitFor(() => state().activeCandidateId === 'B' && !$('.wf-toast').hidden);
        view('shared', 1);
        await waitFor(() => calls.includes('detail') && !box.hidden);
      } else if ('${action}' === 'tool') {
        $('[data-wf-tool=element]').click();
        await waitFor(() => !box.getRootNode().querySelector('.wf-capture-mask').hidden);
      } else {
        await waitFor(() => !$('.wf-toast').hidden && $('.wf-toast').textContent.includes('未在当前视图找到锚点'));
      }
      for (const resume of held) resume(performance.now());
      await tick();
      win.Element.prototype.scrollIntoView = scroll;
      return [calls, box.hidden];
    `);
    assert.deepEqual(result, action === 'switch' ? [['detail'], false] : [[], true], 'stale Hash recheck after ' + action);
    if (action === 'tool') await page("$('[data-wf-tool=element]').click()");
  }
  assert.deepEqual(await page(`
    if (!state().summaryOpen) open();
    pair(23459); await pending.shift()(true);
    close();
    $('[data-wf-choices-toggle][aria-expanded="false"]')?.click();
    $('[data-wf-quick-step="d"]').click();
    const progress = () => $('[data-wf-choices-toggle]').textContent;
    const before = progress();
    const drafts = () => {
      const { preference, choiceAnswers } = __wf.exportRaw();
      return JSON.stringify([preference, choiceAnswers]);
    };
    const original = drafts();
    open(); await pending.shift()(true);
    $('[data-wf-submit-btn]').click();
    close();
    const controls = [...root.querySelectorAll('[data-wf-quick-option], [data-wf-quick-view], [data-wf-quick-neutral]')];
    const disabled = controls.length > 0 && controls.every(el => el.disabled);
    await finishSubmit(500); await tick();
    const preserved = progress() === before && drafts() === original && state().quickChoicesStepKey === 'd'
      && !$('[data-wf-quick-option]').disabled;
    open(); await pending.shift()(true);
    $('[data-wf-submit-btn]').click();
    await finishSubmit(201); await tick();
    const cleared = [progress(), state().quickChoicesStepKey, state().preference.status, state().choiceAnswerCount];
    await pending.shift()(true);
    return [disabled, preserved, cleared];
  `), [true, true, ['选择 0/2', '__pref__', 'unanswered', 0]]);
  logStep('Quick delivery', 'disabled during POST, drafts kept after HTTP 500, cleared after HTTP 201');
  assert.deepEqual(await abErrors(session), []);
  assert.deepEqual(await abConsoleErrors(session), []);
  await ab(session, ['close']);
  logStep('Choice links', 'shared and conditional candidates, escaped names, :target, hidden/missing/stale anchors, scroll retention, 1440/860/390px and footer bounds');
}

async function systemExports() {
  try {
    return (await readdir(join(homedir(), 'Downloads'))).filter((name) => /^web-feedback-.*\.json$/.test(name));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readDownload(dir) {
  const deadline = Date.now() + 10_000;
  do {
    const names = await readdir(dir);
    const file = names.find((name) => /^web-feedback-.*\.json$/.test(name));
    if (file && !names.some((name) => name.endsWith('.crdownload'))) {
      return JSON.parse(await readFile(join(dir, file), 'utf8'));
    }
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('10 MiB export did not finish in the isolated download directory');
}

async function findChrome() {
  const windowsRoots = [process.env.PROGRAMFILES, process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA];
  const names = ['google-chrome', 'chromium', 'chromium-browser'];
  if (process.platform === 'win32') names.push('chrome.exe', 'chromium.exe');
  const paths = [
    process.env.WEB_FEEDBACK_CHROME_PATH, process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser',
    '/snap/bin/chromium',
    ...windowsRoots.filter(Boolean).flatMap((root) => [
      join(root, 'Google/Chrome/Application/chrome.exe'), join(root, 'Chromium/Application/chrome.exe'),
    ]),
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap((dir) => names.map((name) => join(dir, name))),
  ];
  for (const path of paths.filter(Boolean)) {
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return resolve(path);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
  }
  throw new Error('Chrome/Chromium not found. Set WEB_FEEDBACK_CHROME_PATH or CHROME_PATH to its executable.');
}

async function chromePageSocket(chrome, profile, url) {
  const deadline = Date.now() + 15_000;
  let lastError;
  while (Date.now() < deadline) {
    if (chrome.exitCode !== null || chrome.signalCode) {
      throw new Error(`Chrome exited before opening the fixture (${chrome.signalCode ?? chrome.exitCode})`);
    }
    const portFile = await readFile(join(profile, 'DevToolsActivePort'), 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return '';
    });
    const port = Number(portFile.split('\n')[0]);
    if (Number.isInteger(port) && port > 0) {
      try {
        const response = await fetch(`http://127.0.0.1:${port}/json/list`, {
          signal: AbortSignal.timeout(Math.max(100, Math.min(3000, deadline - Date.now()))),
        });
        if (response.ok) {
          const targets = await response.json();
          const page = Array.isArray(targets) && targets.find((target) => target.type === 'page' && target.url === url);
          if (page?.webSocketDebuggerUrl) return new WebSocket(page.webSocketDebuggerUrl);
        }
      } catch (error) {
        lastError = error;
      }
    }
    await delay(50);
  }
  throw new Error(`Timed out waiting for Chrome to open ${url}${lastError ? ` (last error: ${lastError.message})` : ''}`);
}

// Only one CDP command is in flight. Ignore unsolicited events and bound every response.
function cdpClient(socket) {
  let id = 0;
  return async (method, params = {}) => {
    const requestId = ++id;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      return await new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error(`CDP timeout: ${method}`)));
        socket.addEventListener('close', () => reject(new Error(`Chrome disconnected: ${method}`)), { signal });
        socket.addEventListener('message', ({ data }) => {
          const reply = JSON.parse(data);
          if (reply.id !== requestId) return;
          if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
          else resolve(reply.result);
        }, { signal });
        socket.send(JSON.stringify({ id: requestId, method, params }));
      });
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  };
}

async function checkCdpInputs(workDir) {
  const input = join(workDir, 'inputs.html');
  const choices = join(workDir, 'inputs.json');
  const output = join(workDir, 'inputs-packed.html');
  await writeFile(input, `<!doctype html><meta charset="utf-8"><body style="height:300vh">
    <div id="menu" popover="auto">menu</div>
    <dialog id="text" closedby="any">example</dialog>
    <dialog id="button" closedby="any"><button>example</button></dialog>
    <dialog id="modal"><button>example</button></dialog>
    <script>
      window.eventsSeen = { nativeDoubles: 0, pointerCancels: 0, cancels: 0, layerUp: 0, layerDbl: 0, buttonUp: 0, buttonDbl: 0 };
      window.addEventListener('dblclick', e => { if (e.isTrusted) eventsSeen.nativeDoubles++; }, true);
      window.addEventListener('pointercancel', () => eventsSeen.pointerCancels++, true);
      for (const layer of document.querySelectorAll('dialog, [popover]')) {
        layer.addEventListener('cancel', () => eventsSeen.cancels++);
        layer.addEventListener('pointerup', () => eventsSeen.layerUp++);
        layer.addEventListener('dblclick', () => eventsSeen.layerDbl++);
        layer.querySelector('button')?.addEventListener('pointerup', () => eventsSeen.buttonUp++);
        layer.querySelector('button')?.addEventListener('dblclick', () => eventsSeen.buttonDbl++);
      }
    </script>`);
  await writeFile(choices, JSON.stringify([{
    id: 'layout', label: '布局', options: [{ id: 'rows', label: '行' }, { id: 'cols', label: '列' }],
  }]));
  const pack = await runCliJson(['pack', '--input', input, '--choices', choices, '--out', output]);
  assert.equal(pack.code, 0, pack.stdout);
  const profile = join(workDir, 'chrome-profile');
  const url = pathToFileURL(output).href;
  const chrome = spawn(await findChrome(), [
    '--headless=new', '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--window-size=1440,900', url,
  ], { stdio: 'ignore' });
  const closed = new Promise((resolve) => chrome.once('close', resolve));
  let socket;
  try {
    await once(chrome, 'spawn');
    socket = await chromePageSocket(chrome, profile, url);
    await once(socket, 'open', { signal: AbortSignal.timeout(5000) });
    const send = cdpClient(socket);
    await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: join(workDir, 'downloads') });
    await exerciseNativeInputs(send);
  } finally {
    try {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ id: 0, method: 'Browser.close' }));
      socket?.close();
    } catch {
      // Even a broken CDP connection must not skip process termination.
    }
    // Chrome may still be writing its profile after the WebSocket disconnects.
    const terminate = setTimeout(() => chrome.kill(), 3000);
    const kill = setTimeout(() => chrome.kill('SIGKILL'), 6000);
    await closed;
    clearTimeout(terminate);
    clearTimeout(kill);
    await rm(profile, { recursive: true, force: true, maxRetries: 3 });
  }
}

async function exerciseNativeInputs(send) {
  async function page(body) {
    const { result, exceptionDetails } = await send('Runtime.evaluate', {
      expression: `(async () => {
        const tick = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const $ = selector => document.getElementById('wf-overlay-host').shadowRoot.querySelector(selector);
        ${body}
      })()`,
      awaitPromise: true, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    return result.value;
  }

  await page(`
    while (!window.__wf || !$('[data-wf-choices-toggle]')) await tick();
    $('[data-wf-choices-toggle]').click();
    await tick();
  `);
  const open = (id) => page(`
    window.layer = document.getElementById('${id}');
    if (layer.popover) layer.showPopover();
    else layer.showModal();
    await tick();
  `);
  const close = () => page('if (layer.popover) layer.hidePopover(); else layer.close(); await tick();');
  const center = (handle) => page(`
    const r = $('[data-wf-quick-${handle}]').getBoundingClientRect();
    if (!r.width || !r.height) throw Error('No hit area for ${handle}');
    return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
  `);
  async function snapshot(label) {
    const { open, events: { nativeDoubles, ...events }, ...card } = await page(`
      await tick();
      const r = $('[data-wf-quick-choices]').getBoundingClientRect();
      return {
        open: layer.popover ? layer.matches(':popover-open') : layer.open && layer.matches(':modal'),
        events: eventsSeen, pos: __wf.getState().quickChoicesPos, left: r.left, top: r.top,
      };
    `);
    assert.equal(open, true, `${label}: prototype layer closed`);
    assert.deepEqual(events, {
      pointerCancels: 0, cancels: 0, layerUp: 0, layerDbl: 0, buttonUp: 0, buttonDbl: 0,
    }, label);
    return { ...card, nativeDoubles };
  }
  function assertMoved(before, after, dx, dy, label) {
    assert.ok(after.pos, `${label}: missing drag position`);
    assert.deepEqual([Math.round(after.left - before.left), Math.round(after.top - before.top)], [dx, dy], label);
  }

  const mouse = (type, point, clickCount = 1) => send('Input.dispatchMouseEvent', {
    type, ...point, button: 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount,
  });
  for (const id of ['menu', 'text', 'button']) {
    await open(id);
    const before = await snapshot(id);
    const start = await center('grip');
    const end = { x: start.x + 112, y: start.y - 140 };
    await mouse('mousePressed', start);
    await mouse('mouseMoved', end, 0);
    await mouse('mouseReleased', end);
    assertMoved(before, await snapshot(id), 112, -140, id);

    const doubleClickGrip = async () => {
      const grip = await center('grip');
      for (const count of [1, 2]) {
        await mouse('mousePressed', grip, count);
        await mouse('mouseReleased', grip, count);
      }
      return snapshot(id);
    };
    await delay(550);
    const reset = await doubleClickGrip();
    assert.equal(reset.pos, null, `${id}: native double-click failed to reset the grip`);
    // The reset can replace the grip on pointerup, before Chrome emits dblclick.
    // Repeat on the stationary grip to exercise trusted dblclick isolation too.
    await delay(550);
    const stationary = await doubleClickGrip();
    assert.equal(stationary.nativeDoubles, reset.nativeDoubles + 1, `${id}: no trusted dblclick`);
    assert.equal(stationary.pos, null);
    await close();
    logStep(`CDP mouse #${id}`, 'drag + double-click reset, trusted dblclick isolated, layer open, 0 cancels or leaked events');
  }

  await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  const touch = (type, ...touchPoints) => send('Input.dispatchTouchEvent', { type, touchPoints });
  for (const id of ['modal', 'button']) {
    await open(id);
    for (const handle of ['grip', 'spacer']) {
      const label = `CDP touch #${id} ${handle}`;
      const before = await snapshot(label);
      const start = await center(handle);
      // Return along the same path with the spacer so neither drag hits a viewport clamp.
      const direction = handle === 'grip' ? 1 : -1;
      await touch('touchStart', start);
      for (let step = 1; step <= 7; step++) {
        await touch('touchMove', { x: start.x + direction * step * 16, y: start.y - direction * step * 20 });
      }
      await touch('touchEnd');
      assertMoved(before, await snapshot(label), direction * 112, direction * -140, label);
      logStep(label, '7 moves, full displacement, dialog open, 0 cancels');
    }
    await close();
  }
}

// Keep interleaved checks in their original order. Scenarios 1, 3, 4 and 6B
// share live CSP/compare pages and must always be selected together.
const smokeSteps = [
  ['quick-choices', ({ sessionFor, workDir }) => checkQuickChoices(sessionFor('quick'), workDir)],
  ['standalone-anchors', ({ sessionFor, workDir }) => checkStandaloneAnchors(sessionFor('anchor-single'), workDir)],
  ['choice-navigation', ({ sessionFor, workDir }) => checkChoiceNavigation(sessionFor('anchors'), workDir)],
  ['top-layer-single', ({ sessionFor, workDir }) => checkTopLayer(sessionFor('layer'), workDir, false)],
  ['top-layer-compare', ({ sessionFor, workDir }) => checkTopLayer(sessionFor('layer-compare'), workDir, true)],
  ['csp-compare', async ({ sessionFor, getPrimaryServer }) => {
    const primaryServer = await getPrimaryServer();
    // -------------------------------------------------------------------------
    // Scenario 1: Strict CSP + Trusted Types (0 console/page errors, single-page hides compare UI)
    // -------------------------------------------------------------------------
    const sCsp = sessionFor('csp');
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
    assert.equal(await abEval(sCsp, "!!document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-choices-toggle], [data-wf-quick-choices]')"), false);
    assert.equal(cspCheck.hasDock, true);
    assert.equal(cspCheck.candSwitch, 0, 'single-page mode must hide candidate switcher');
    assert.equal(cspCheck.prefSection, 0, 'single-page mode must hide preference chips');
    assert.equal(cspCheck.hasApprovalWord, false, 'copy must never use approval wording');
    assert.equal(cspCheck.adoptedCount, 1, 'adoptedStyleSheets should load under strict CSP');
    logStep('Scenario 1: Strict CSP + Trusted Types', '0 page/console errors, adoptedStyleSheets=1, single-page hides compare UI');
  }],
  ['interactive', async ({ sessionFor, workDir, getPrimaryServer }) => {
    const primaryServer = await getPrimaryServer();
    // -------------------------------------------------------------------------
    // Scenario 2: Element pick mask interception (business button + cross-origin iframe),
    //   parent promotion & ↑ 选父级, Enter newline / Ctrl+Enter save / IME & host-input guard,
    //   pins hover/edit, quick list, URL redaction, password privacy,
    //   and `eval "window.__wf.exportRaw()"` piped to `ingest --stdin --json` (zero base64)
    // -------------------------------------------------------------------------
    const sInter = sessionFor('interactive');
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
  }],
  ['csp-compare', async ({ sessionFor, workDir, receivers }) => {
    const sCsp = sessionFor('csp');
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

    const sCompare = sessionFor('compare');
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

    // Scroll & fill input inside Frame A, test bare ArrowRight ignored on page content & only active when switcher focused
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
      // Bare ArrowRight on blurred body/frame MUST NOT switch candidate (only active inside switcher)
      inpA.blur();
      winA.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      const afterBodyArrow = window.__wf.getState().activeCandidateId;
      // Focus dock switcher button and press ArrowRight -> switches to B and keeps focus on active switcher button
      const hostShadow = document.getElementById('wf-overlay-host').shadowRoot;
      const activeCandBtn = hostShadow.querySelector('[data-wf-cand-switch="1"] .wf-cand-btn[aria-pressed="true"]');
      activeCandBtn.focus();
      activeCandBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, composed: true, cancelable: true }));
      const focusedAfter = hostShadow.activeElement?.getAttribute('data-wf-cand-id') || null;
      return {
        scrollA: Math.round(winA.scrollY),
        afterInputArrow,
        afterImeArrow,
        afterBodyArrow,
        focusedAfter,
      };
    })()`);
    await delay(150);
    const activeAfterSwitchB = await abEval(sCompare, 'window.__wf.getState().activeCandidateId');
    assert.ok(frameARes.scrollA >= 300, `expected Frame A scrollY >= 300, got ${frameARes.scrollA}`);
    assert.equal(frameARes.afterInputArrow, 'A', 'ArrowRight while candidate input focused must not switch');
    assert.equal(frameARes.afterImeArrow, 'A', 'IME ArrowRight must not switch candidate');
    assert.equal(frameARes.afterBodyArrow, 'A', 'bare ArrowRight on page content must NOT switch candidate');
    assert.equal(activeAfterSwitchB, 'B', 'ArrowRight inside focused candidate switcher should switch A -> B');
    assert.equal(frameARes.focusedAfter, 'B', 'focus must stay on newly active candidate switcher button');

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

    // Switch back to A via switcher-focused ArrowLeft and verify Frame A preserved scrollY and input value, then annotate A
    const backARes = await abEval(sCompare, `(() => {
      const hostShadow = document.getElementById('wf-overlay-host').shadowRoot;
      const activeCandBtn = hostShadow.querySelector('[data-wf-cand-switch="1"] .wf-cand-btn[aria-pressed="true"]');
      activeCandBtn.focus();
      activeCandBtn.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, composed: true, cancelable: true }));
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
      let toast = '';
      for (let i = 0; i < 40; i++) {
        const toastNode = shadow.querySelector('.wf-toast');
        if (!window.__wf.getState().summaryOpen && toastNode && !toastNode.hidden && toastNode.textContent.includes('batch-001')) {
          toast = toastNode.textContent;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        hasApprovalWord: /批准|已通过/.test(modalText),
        toastHiddenOnSummaryOpen,
        connected,
        toast,
        summaryOpenAfter: window.__wf.getState().summaryOpen,
        remainingCount: window.__wf.getState().annotationCount,
      };
    })()`);
    assert.equal(pairAndSubmit.hasApprovalWord, false);
    assert.equal(pairAndSubmit.toastHiddenOnSummaryOpen, true, 'stale toast must clear when opening summary modal');
    assert.equal(pairAndSubmit.connected, true, 'file:// compare.html failed to pair with receiver over CORS+PNA');
    assert.equal(pairAndSubmit.summaryOpenAfter, false, 'summary modal must auto-close on send success');
    assert.ok(pairAndSubmit.toast.includes('batch-001'), `unexpected submit toast: ${pairAndSubmit.toast}`);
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
      if (!shadow.querySelector('.wf-modal')) shadow.querySelector('[data-wf-summary-btn="1"]').click();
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
  }],
  ['dirty-form', async ({ sessionFor, getPrimaryServer }) => {
    const primaryServer = await getPrimaryServer();
    const overlaySource = await readFile(OVERLAY_PATH, 'utf8');
    // -------------------------------------------------------------------------
    // Scenario 5: Dirty-form page eval --stdin no-reload injection + idempotent repeat injection
    // -------------------------------------------------------------------------
    const sDirty = sessionFor('dirty');
    await ab(sDirty, ['open', `${primaryServer.origin}/dirty-form`]);
    await ab(sDirty, ['set', 'viewport', '1280', '800']);
    await abEval(sDirty, `(() => {
      window.__pageNonce = 'alive-123';
      document.getElementById('dirty-name').value = '未提交用户名';
      document.getElementById('dirty-note').value = '重要草稿内容';
      return true;
    })()`);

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
  }],
  ['early-init', async ({ sessionFor, workDir, getPrimaryServer }) => {
    const primaryServer = await getPrimaryServer();
    const overlaySource = await readFile(OVERLAY_PATH, 'utf8');
    // -------------------------------------------------------------------------
    // Scenario 6A: Pre-DOMContentLoaded double --init-script mount guard
    // -------------------------------------------------------------------------
    const doubleInitFile = join(workDir, 'double-init.js');
    await writeFile(doubleInitFile, `window.__docElAtInit = Boolean(document.documentElement);\n${overlaySource}\n;\n${overlaySource}\n`);
    const sEarly = sessionFor('early-double');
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
  }],
  ['csp-compare', async ({ sessionFor, workDir, downloads, getPrimaryServer }) => {
    const primaryServer = await getPrimaryServer();
    const overlaySource = await readFile(OVERLAY_PATH, 'utf8');
    const sCsp = sessionFor('csp');
    // -------------------------------------------------------------------------
    // Scenario 6B: Exact 10 MiB (10,485,760 B) accepted vs 10,485,761 B rejected,
    //   plus strict img-src 'none' thumbnail fallback badge (zero broken <img>)
    // -------------------------------------------------------------------------
    const sImgEdge = sessionFor('img-edge');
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
      const lockClosed = !window.__wf.getState().summaryOpen;
      const lockToast = root.querySelector('.wf-toast')?.textContent || '';
      // Reopen summary modal -> locked state preserved & download JSON still works
      root.querySelector('[data-wf-summary-btn="1"]').click();
      if (root.querySelector('[data-wf-download-json-btn="1"]')) throw Error('pull mode exposed download before disclosure');
      [...root.querySelectorAll('button')].find(b => b.textContent === '离线导出 ▾').click();
      root.querySelector('[data-wf-download-json-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const dlBanner = root.querySelector('.wf-banner')?.textContent || '';
      const dlModalStayedOpen = window.__wf.getState().summaryOpen;
      return { overErr, thumbsAfterOver, exactErr, thumbsAfterExact, lockClosed, lockToast, dlBanner, dlModalStayedOpen };
    })()`);
    assert.ok(exact10Check.overErr && exact10Check.overErr.includes('10 MiB'), `10,485,761 B must be rejected: ${JSON.stringify(exact10Check)}`);
    assert.equal(exact10Check.thumbsAfterOver, 0);
    assert.equal(exact10Check.exactErr, null);
    assert.equal(exact10Check.thumbsAfterExact, 1);
    assert.equal(exact10Check.lockClosed, true, 'lockForPull must auto-close summary modal');
    assert.ok(exact10Check.lockToast.includes('已锁定'), `exact 10 MiB lock toast failed: ${exact10Check.lockToast}`);
    assert.ok(exact10Check.dlBanner.includes('已下载'), `exact 10 MiB download failed: ${exact10Check.dlBanner}`);
    assert.equal(exact10Check.dlModalStayedOpen, true, 'offline download JSON must keep summary modal open');
    const exact10Raw = await ab(sImgEdge, ['eval', 'window.__wf.exportRaw()']);
    const downloaded = await readDownload(downloads);
    assert.equal(Buffer.from(downloaded.annotations[0].attachments[0].dataBase64, 'base64').length, 10 * 1024 * 1024);
    assert.deepEqual(downloaded, JSON.parse(exact10Raw));
    logStep('Scenario 6B download', 'isolated JSON matches locked payload, 10485760 attachment bytes');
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
  }],
  ['rounds', async ({ sessionFor, workDir, getPrimaryServer }) => {
    const primaryServer = await getPrimaryServer();
    const overlaySource = await readFile(OVERLAY_PATH, 'utf8');
    // -------------------------------------------------------------------------
    // Scenario 6C: Multi-round idempotencyKey reuse (unchanged) & rotation (clear/edit)
    // -------------------------------------------------------------------------
    const sRounds = sessionFor('rounds');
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
      const closedAfterLock = !window.__wf.getState().summaryOpen;
      const k1 = window.__wf.exportRaw().idempotencyKey;
      // Reopen summary modal -> sees locked state + unlock button; unlock and immediately re-lock without editing -> same key
      root.querySelector('[data-wf-summary-btn="1"]').click();
      const unlockLabel = root.querySelector('[data-wf-lock-pull-btn="1"]')?.textContent || '';
      root.querySelector('[data-wf-lock-pull-btn="1"]').click();
      root.querySelector('[data-wf-lock-pull-btn="1"]').click();
      const k1Same = window.__wf.exportRaw().idempotencyKey;
      // Reopen summary modal for Round 2 edit check
      root.querySelector('[data-wf-summary-btn="1"]').click();
      return { closedAfterLock, unlockLabel, k1, k1Same };
    })()`);
    assert.equal(round1Info.closedAfterLock, true, 'lock must auto-close summary modal');
    assert.ok(round1Info.unlockLabel.includes('解锁编辑'), `reopened locked modal must show 解锁编辑: ${round1Info.unlockLabel}`);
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
  }],
  ['slow-submit', async ({ sessionFor, workDir, servers }) => {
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
    const sSlow = sessionFor('slow-submit');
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
  }],
  ['dom-edges', async ({ sessionFor, servers }) => {
    const overlaySource = await readFile(OVERLAY_PATH, 'utf8');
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

    const sDomEarly = sessionFor('dom-early');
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
    const sDomPost = sessionFor('dom-post');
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
  }],
  ['compare-isolation', async ({ sessionFor, workDir, servers }) => {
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

    const sCmpSec = sessionFor('cmp-sec');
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
  }],
  ['offline-fallback', async ({ sessionFor, workDir, getPrimaryServer }) => {
    const primaryServer = await getPrimaryServer();
    const overlaySource = await readFile(OVERLAY_PATH, 'utf8');
    // -------------------------------------------------------------------------
    // Scenario 6G: Offline Markdown escaping + no-adoptedStyleSheets fallback & drag transform
    // -------------------------------------------------------------------------
    const mdIn = join(workDir, 'md-in.html');
    const mdOutFile = join(workDir, 'md-out.html');
    await writeFile(mdIn, '<!doctype html><html><body><p id="p">Text</p></body></html>');
    await runCliJson(['pack', '--input', mdIn, '--out', mdOutFile, '--title', 'Title\n## Injected <img src=x> **bold**']);
    const sMd = sessionFor('md-escape');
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

    // The background message boundary mirrors extension/background.js. A late health
    // result may not re-enable submission after the newer submit was rejected.
    const extension = sessionFor('extension-health');
    await ab(extension, ['open', `${primaryServer.origin}/dirty-form`]);
    await abEval(extension, `(() => {
      window.__WF_BOOTSTRAP__ = { mode: 'standalone', source: 'chrome-extension' };
      window.healthReplies = [];
      chrome.runtime = { sendMessage(msg, reply) {
        if (msg.type === 'wf:health') {
          healthReplies.push(() => reply({ ok: true, paired: true, connected: true, batchCount: 0,
            expiresAt: '2099-01-01T00:00:00.000Z', outLabel: 'feedback' }));
        } else if (msg.type === 'wf:submit') {
          reply({ ok: false, code: 'unauthorized', message: '配对令牌无效或已过期，请在扩展弹窗重新配对' });
        }
      } };
    })()`);
    await ab(extension, ['eval', '--stdin'], { stdin: overlaySource });
    assert.equal(await abEval(extension, "!!document.getElementById('wf-overlay-host').shadowRoot.querySelector('[data-wf-choices-toggle], [data-wf-quick-choices]')"), false);
    assert.deepEqual(await abEval(extension, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const tick = () => new Promise(resolve => setTimeout(resolve, 0));
      root.querySelector('[data-wf-summary-btn]').click();
      root.querySelector('[aria-label="关闭汇总卡"]').click();
      healthReplies.shift()();
      await tick();
      root.querySelector('[data-wf-summary-btn]').click();
      const connected = __wf.getState().receiverConnected && !root.querySelector('[data-wf-download-json-btn]');
      const note = root.querySelector('[data-wf-summary-note]');
      note.value = 'retry';
      note.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-submit-btn]').click();
      await tick();
      healthReplies.shift()();
      await tick();
      return [connected, __wf.getState().receiverConnected, !!root.querySelector('.wf-banner.is-error'),
        !!root.querySelector('[data-wf-download-json-btn]'), __wf.exportRaw().summaryNote];
    })()`), [true, false, true, true, 'retry']);
    assert.deepEqual(await abErrors(extension), []);
    assert.deepEqual(await abConsoleErrors(extension), []);
    await ab(extension, ['close']);
    logStep('Extension health', 'connected export collapsed, unauthorized submit preserved draft and invalidated pending health');

    const sFallback = sessionFor('fallback-css');
    await ab(sFallback, ['open', `${primaryServer.origin}/dirty-form`]);
    await abEval(sFallback, `(() => {
      Object.defineProperty(CSSStyleSheet.prototype, 'replaceSync', { configurable: true, value() { throw new Error('unsupported'); } });
      return true;
    })()`);
    await ab(sFallback, ['eval', '--stdin'], { stdin: overlaySource });
    await checkLegacyStage(sFallback);
    const noPopover = sessionFor('no-popover');
    await ab(noPopover, ['open', `${primaryServer.origin}/dirty-form`]);
    await abEval(noPopover, 'delete HTMLElement.prototype.showPopover');
    await ab(noPopover, ['eval', '--stdin'], { stdin: overlaySource });
    await checkLegacyStage(noPopover);
    await ab(noPopover, ['close']);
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
  }],
  ['submit-guards', async ({ sessionFor, workDir, servers }) => {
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
    const sGuard = sessionFor('r2-guards');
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
      return { k0, kAfterSessionConflict, errBanner, download: !!root.querySelector('[data-wf-download-json-btn]') };
    })()`);
    assert.equal(keyBefore409.download, true, 'delivery errors must expose offline export while connected');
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
  }],
  ['serve', async ({ sessionFor, workDir, receivers }) => {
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

    const sServe = sessionFor('serve-autopair');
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
      if (!modalText.includes('离线导出 ▾') || modal.querySelector('[data-wf-download-json-btn]')) throw Error('served preview must collapse export');
      const sectionOrder = Array.from(modal.querySelectorAll('.wf-section-title')).map((el) => el.textContent.trim());
      const prefChips = Array.from(modal.querySelectorAll('.wf-pref-chip')).map((b) => b.textContent.trim());
      const emptyText = modal.querySelector('.wf-empty')?.textContent?.trim() || '';
      const submitBtnText = modal.querySelector('[data-wf-submit-btn="1"]')?.textContent?.trim() || '';
      const hasPairInput = Boolean(modal.querySelector('.wf-pair-row input'));
      const connected = window.__wf.getState().receiverConnected;

      // Select 方案 A · 悬浮紧凑条 (0 annotations) and click 发送反馈
      modal.querySelectorAll('.wf-pref-chip')[0].click();
      modal.querySelector('[data-wf-submit-btn="1"]').click();
      let toast = '';
      for (let i = 0; i < 40; i++) {
        const t = root.querySelector('.wf-toast');
        if (!window.__wf.getState().summaryOpen && t && !t.hidden && t.textContent.includes('batch-001')) {
          toast = t.textContent;
          break;
        }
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
        toast,
        summaryOpenAfter: window.__wf.getState().summaryOpen,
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
    assert.equal(serveUiCheck.summaryOpenAfter, false, 'auto-paired submit must auto-close summary modal');
    assert.ok(serveUiCheck.toast.includes('batch-001'), `expected batch-001 toast: ${serveUiCheck.toast}`);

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
        const t = root.querySelector('.wf-toast');
        if (!window.__wf.getState().summaryOpen && t && !t.hidden && t.textContent.includes('batch-002')) break;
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
    const sFive = sessionFor('five-cand');
    await ab(sFive, ['open', pathToFileURL(s7Five).href]);
    await ab(sFive, ['set', 'viewport', '1440', '900']);
    await delay(200);
    const fiveLabels = await abEval(sFive, `Array.from(document.getElementById('wf-overlay-host').shadowRoot.querySelectorAll('.wf-cand-btn')).map((b) => b.innerText.trim())`);
    assert.deepEqual(fiveLabels, ['方案 A', '方案 B', '方案 C', '方案 D', '方案 E']);
    logStep('Scenario 7: --serve auto-pair + 方案 A/B UI + receiver wait + r2 revision isolation', 'auto-paired without pairCode, 方案 A/B visible on desktop+390px+5-cand, receiver wait cursor woke on batch-001/002, disk md unified, r1 draft isolated from r2');
  }],
  ['navigation', async ({ sessionFor, workDir, receivers }) => {
    // -------------------------------------------------------------------------
    // Scenario 8 (Wave 2): In-page anchor nav-guard, tab arrow isolation,
    //   cross-candidate unsaved draft preservation + dirty guard,
    //   real blur + document pointerdown + native popover="auto" Alt+X / Alt+Click / dock pick / Esc,
    //   and draggable composer
    // -------------------------------------------------------------------------
    const s8A = join(workDir, 's8-a.html');
    const s8B = join(workDir, 's8-b.html');
    const s8Compare = join(workDir, 's8-compare.html');
    const s8Out = join(workDir, 's8-fb');
    const s8BodyHtml = (label) => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      body{margin:0;padding:24px;min-height:2400px;font-family:sans-serif}
      nav{display:flex;gap:12px;margin-bottom:24px}
      .spacer{height:900px}
      #click-pop{position:fixed;top:120px;left:120px;width:220px;padding:12px;background:#fff;border:1px solid #aaa;z-index:20}
      #native-pop{padding:12px;border:1px solid #333;background:#fff}
    </style></head><body>
      <h1>${label}</h1>
      <nav>
        <a id="anchor-bottom" href="#sec-bottom">跳到底部章节</a>
        <a id="empty-link" href="">空链接</a>
        <a id="query-link" href="?tab=2">查询链接</a>
        <a id="parent-escape" href="https://example.invalid" target="_parent">外逃链接</a>
        <a id="custom-prevent" href="#custom">自定义阻止</a>
      </nav>
      <div role="tablist">
        <button id="proto-tab-1" role="tab" aria-selected="true">标签 1</button>
        <button id="proto-tab-2" role="tab" aria-selected="false">标签 2</button>
      </div>
      <button id="open-click-pop" type="button">打开点击外部关闭弹层</button>
      <div id="click-pop" role="dialog" hidden>
        <button id="pop-inner-item" type="button">弹层内筛选项</button>
      </div>
      <button id="open-native-pop" popovertarget="native-pop" type="button">打开原生 Popover</button>
      <div id="native-pop" popover="auto">
        <button id="native-pop-item" type="button">原生 Popover 菜单项</button>
      </div>
      <button id="alt-biz-btn" type="button" onclick="window.__altBizClicks++">Alt+点击业务按钮</button>
      <input id="alt-input" type="text" placeholder="输入框防误触">
      <div class="spacer"></div>
      <section id="sec-bottom"><h2>底部目标章节 (${label})</h2></section>
      <script>
        window.__blurCount = 0;
        window.__docPointerDowns = 0;
        window.__popClosedCount = 0;
        window.__nativePopToggles = [];
        window.__altBizClicks = 0;
        window.__customPrevented = 0;
        window.addEventListener('blur', () => { window.__blurCount += 1; });
        document.getElementById('custom-prevent').addEventListener('click', (e) => {
          e.preventDefault();
          window.__customPrevented += 1;
        });
        const clickPop = document.getElementById('click-pop');
        document.getElementById('open-click-pop').addEventListener('click', (e) => {
          e.stopPropagation();
          clickPop.hidden = false;
        });
        document.addEventListener('pointerdown', (e) => {
          window.__docPointerDowns += 1;
          if (!clickPop.hidden && !clickPop.contains(e.target) && e.target.id !== 'open-click-pop') {
            clickPop.hidden = true;
            window.__popClosedCount += 1;
          }
        });
        document.addEventListener('keydown', (e) => {
          if (e.key === 'Escape' && !clickPop.hidden) {
            clickPop.hidden = true;
            window.__popClosedCount += 1;
          }
        });
        const nativePop = document.getElementById('native-pop');
        nativePop.addEventListener('toggle', (e) => {
          window.__nativePopToggles.push(e.newState);
        });
      </script>
    </body></html>`;
    await writeFile(s8A, s8BodyHtml('方案 A'));
    await writeFile(s8B, s8BodyHtml('方案 B'));
    await runCliJson([
      'pack',
      '--candidate', `A:方案 A=${s8A}`,
      '--candidate', `B:方案 B=${s8B}`,
      '--out', s8Compare,
    ]);
    const rxS8 = await runCliJson(['receiver', 'start', '--out', s8Out, '--serve', s8Compare, '--ttl-minutes', '2']);
    assert.equal(rxS8.code, 0, JSON.stringify(rxS8));
    const rxS8Session = JSON.parse(await readFile(join(s8Out, 'session.json'), 'utf8'));
    receivers.push({ outDir: s8Out, pid: rxS8Session.pid });

    const sWave2 = sessionFor('wave2-ux');
    await ab(sWave2, ['open', rxS8.receipt.previewUrl]);
    await ab(sWave2, ['set', 'viewport', '1440', '900']);
    await delay(250);

    // 8A: Switch to Plan B, click #sec-bottom (twice!), click empty/query/escape/custom-prevent links, press ←/→ on role="tab"
    const navCheck = await abEval(sWave2, `(async () => {
      const hostRoot = document.getElementById('wf-overlay-host').shadowRoot;
      hostRoot.querySelectorAll('.wf-cand-btn')[1].click();
      await new Promise((r) => setTimeout(r, 80));

      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const winB = frameB.contentWindow;
      const docB = frameB.contentDocument;

      docB.getElementById('anchor-bottom').click();
      await new Promise((r) => setTimeout(r, 250));
      const scrollAfterFirst = Math.round(winB.scrollY);
      const nestedFramesAfterFirst = docB.querySelectorAll('iframe.wf-candidate-frame').length;

      // Scroll back to top and click same #sec-bottom again
      winB.scrollTo(0, 0);
      await new Promise((r) => setTimeout(r, 60));
      docB.getElementById('anchor-bottom').click();
      await new Promise((r) => setTimeout(r, 250));
      const scrollAfterRepeat = Math.round(winB.scrollY);

      // Click empty href, query href, target="_parent", and custom preventDefault link
      docB.getElementById('empty-link').click();
      docB.getElementById('query-link').click();
      docB.getElementById('parent-escape').click();
      docB.getElementById('custom-prevent').click();
      await new Promise((r) => setTimeout(r, 120));

      // Focus role="tab" inside Frame B and press ArrowLeft -> must NOT switch to A
      const tab1 = docB.getElementById('proto-tab-1');
      tab1.focus();
      tab1.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
      const activeAfterTabArrow = window.__wf.getState().activeCandidateId;

      return {
        activeAfterNav: window.__wf.getState().activeCandidateId,
        scrollAfterFirst,
        scrollAfterRepeat,
        nestedFramesAfterFirst,
        stillSameDoc: Boolean(frameB.contentDocument.getElementById('sec-bottom')),
        customPrevented: winB.__customPrevented,
        activeAfterTabArrow,
      };
    })()`);
    assert.equal(navCheck.activeAfterNav, 'B', 'clicking #anchor in Plan B must stay in Plan B');
    assert.ok(navCheck.scrollAfterFirst >= 300, `expected smooth scroll to #sec-bottom, got ${navCheck.scrollAfterFirst}`);
    assert.ok(navCheck.scrollAfterRepeat >= 300, `repeated #sec-bottom click must scroll again, got ${navCheck.scrollAfterRepeat}`);
    assert.equal(navCheck.nestedFramesAfterFirst, 0, 'must never load nested compare.html inside srcdoc');
    assert.equal(navCheck.stillSameDoc, true, 'empty/query/escape links must not navigate away from candidate doc');
    assert.equal(navCheck.customPrevented, 1, 'prototype preventDefault link handler must run untouched');
    assert.equal(navCheck.activeAfterTabArrow, 'B', 'ArrowLeft on prototype role="tab" must NOT switch candidate');

    // 8B: Popup compatibility (click-outside dialog + native popover="auto" + real blur/pointerdown)
    //   Test dock pick button (real mouse click!), Escape exit (capture phase), Alt+X zero-click, Alt+Click gesture block, and composer drag!
    const popPts = await abEval(sWave2, `(async () => {
      const hostRoot = document.getElementById('wf-overlay-host').shadowRoot;
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const winB = frameB.contentWindow;
      const docB = frameB.contentDocument;
      winB.scrollTo(0, 0);
      await new Promise((r) => setTimeout(r, 60));

      // Open click-outside dialog & focus button inside it
      docB.getElementById('open-click-pop').click();
      docB.getElementById('pop-inner-item').focus();
      winB.__blurCount = 0;
      winB.__docPointerDowns = 0;
      winB.__popClosedCount = 0;

      const dockPickRect = hostRoot.querySelector('[data-wf-tool="element"]').getBoundingClientRect();
      const popItemRect = docB.getElementById('pop-inner-item').getBoundingClientRect();
      const altBtnRect = docB.getElementById('alt-biz-btn').getBoundingClientRect();
      return {
        dockPick: { x: Math.round(dockPickRect.left + dockPickRect.width / 2), y: Math.round(dockPickRect.top + dockPickRect.height / 2) },
        popItem: { x: Math.round(popItemRect.left + popItemRect.width / 2), y: Math.round(popItemRect.top + popItemRect.height / 2) },
        altBtn: { x: Math.round(altBtnRect.left + altBtnRect.width / 2), y: Math.round(altBtnRect.top + altBtnRect.height / 2) },
      };
    })()`);

    // Real mouse click on parent dock "点选" button -> MUST NOT blur child iframe or close click-outside popup!
    await ab(sWave2, ['mouse', 'move', String(popPts.dockPick.x), String(popPts.dockPick.y)]);
    await ab(sWave2, ['mouse', 'down', 'left']);
    await ab(sWave2, ['mouse', 'up', 'left']);
    await delay(100);

    const afterDockPick = await abEval(sWave2, `(async () => {
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const winB = frameB.contentWindow;
      const docB = frameB.contentDocument;
      const toolAfterPick = window.__wf.getState().tool;
      const popStillOpen = !docB.getElementById('click-pop').hidden;
      const blursAfterDockPick = winB.__blurCount;
      const pointerDownsAfterDockPick = winB.__docPointerDowns;

      // Press Escape inside frame B to exit pick tool -> capture phase must NOT close click-pop!
      winB.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 60));
      const toolAfterEsc = window.__wf.getState().tool;
      const popStillOpenAfterEsc = !docB.getElementById('click-pop').hidden;
      return { toolAfterPick, popStillOpen, blursAfterDockPick, pointerDownsAfterDockPick, toolAfterEsc, popStillOpenAfterEsc };
    })()`);
    assert.equal(afterDockPick.toolAfterPick, 'element');
    assert.equal(afterDockPick.popStillOpen, true, 'clicking dock pick button must NOT close iframe click-outside popup');
    assert.equal(afterDockPick.blursAfterDockPick, 0, 'clicking dock pick button must NOT trigger iframe window.blur');
    assert.equal(afterDockPick.pointerDownsAfterDockPick, 0, 'clicking dock pick button must NOT leak pointerdown');
    assert.equal(afterDockPick.toolAfterEsc, 'browse');
    assert.equal(afterDockPick.popStillOpenAfterEsc, true, 'Escape exiting pick tool must NOT close page popup');

    // F2: Focus parent dock button (NOT iframe B), hover inside native popover in iframe B, press real Alt+KeyX -> must forward to active frame without stealing focus!
    const nativeItemPt = await abEval(sWave2, `(() => {
      const hostRoot = document.getElementById('wf-overlay-host').shadowRoot;
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const winB = frameB.contentWindow;
      const docB = frameB.contentDocument;
      docB.getElementById('click-pop').hidden = true;
      docB.getElementById('native-pop').showPopover();
      hostRoot.querySelector('[data-wf-cand-id="B"]').focus();
      winB.__blurCount = 0;
      winB.__docPointerDowns = 0;
      const fr = frameB.getBoundingClientRect();
      const r = docB.getElementById('native-pop-item').getBoundingClientRect();
      return { x: Math.round(fr.left + r.left + r.width / 2), y: Math.round(fr.top + r.top + r.height / 2) };
    })()`);
    await ab(sWave2, ['mouse', 'move', String(nativeItemPt.x), String(nativeItemPt.y)]);
    await delay(80);
    await ab(sWave2, ['press', 'Alt+KeyX']);
    await delay(100);

    const parentAltXRes = await abEval(sWave2, `(() => {
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const winB = frameB.contentWindow;
      const docB = frameB.contentDocument;
      const shadowB = docB.getElementById('wf-overlay-host').shadowRoot;
      const opened = Boolean(shadowB.querySelector('.wf-composer-popover'));
      const nativePopStillOpen = docB.getElementById('native-pop').matches(':popover-open');
      const blurs = winB.__blurCount;
      const pointerDowns = winB.__docPointerDowns;
      if (opened) shadowB.querySelector('button[aria-label="关闭批注编辑器"]').click();
      return { opened, nativePopStillOpen, blurs, pointerDowns };
    })()`);
    assert.equal(parentAltXRes.opened, true, 'F2: parent-focused Alt+X in compare mode must forward to active candidate frame');
    assert.equal(parentAltXRes.nativePopStillOpen, true, 'F2: forwarded Alt+X must NOT close native popover="auto"');
    assert.equal(parentAltXRes.blurs, 0, 'F2: forwarded Alt+X must NOT trigger blur');
    assert.equal(parentAltXRes.pointerDowns, 0, 'F2: forwarded Alt+X must trigger zero pointerdown');

    // Now test iframe-focused native popover="auto" + Alt+X (zero click!) -> must NOT close native popover or steal focus!
    await abEval(sWave2, `(() => {
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const winB = frameB.contentWindow;
      const docB = frameB.contentDocument;
      docB.getElementById('native-pop-item').focus();
      winB.__blurCount = 0;
      winB.__docPointerDowns = 0;
      return true;
    })()`);
    await ab(sWave2, ['mouse', 'move', String(nativeItemPt.x), String(nativeItemPt.y)]);
    await delay(60);

    const altXAndClickRes = await abEval(sWave2, `(async () => {
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const winB = frameB.contentWindow;
      const docB = frameB.contentDocument;
      const shadowB = docB.getElementById('wf-overlay-host').shadowRoot;

      // Press Alt+X while hovering native-pop-item (zero mouse click!)
      winB.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', altKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 80));
      const composerOpenedByAltX = Boolean(shadowB.querySelector('.wf-composer-popover'));
      const nativePopStillOpen = docB.getElementById('native-pop').matches(':popover-open');
      const blursAfterAltX = winB.__blurCount;
      const pointerDownsAfterAltX = winB.__docPointerDowns;
      const focusedStillInPopover = docB.activeElement === docB.getElementById('native-pop-item');

      // Drag composer header and verify position moves
      const compEl = shadowB.querySelector('.wf-composer-popover');
      const headEl = shadowB.querySelector('[data-wf-composer-drag="1"]');
      const compBefore = compEl.getBoundingClientRect();
      const hr = headEl.getBoundingClientRect();
      headEl.dispatchEvent(new PointerEvent('pointerdown', { button: 0, pointerId: 7, clientX: hr.left + 10, clientY: hr.top + 8, bubbles: true, composed: true }));
      winB.dispatchEvent(new PointerEvent('pointermove', { pointerId: 7, clientX: hr.left + 90, clientY: hr.top + 68, bubbles: true }));
      winB.dispatchEvent(new PointerEvent('pointerup', { pointerId: 7, clientX: hr.left + 90, clientY: hr.top + 68, bubbles: true }));
      const compAfter = compEl.getBoundingClientRect();
      const draggedDelta = { dx: Math.round(compAfter.left - compBefore.left), dy: Math.round(compAfter.top - compBefore.top) };

      // Close composer, test Alt+X blocked when input focused
      shadowB.querySelector('button[aria-label="关闭批注编辑器"]').click();
      const altInp = docB.getElementById('alt-input');
      altInp.focus();
      altInp.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', altKey: true, bubbles: true, cancelable: true }));
      const openedInInput = Boolean(shadowB.querySelector('.wf-composer-popover'));
      altInp.blur();

      // Test Alt+Click on alt-biz-btn -> intercepts pointerdown+click without running onclick or stealing focus
      const btn = docB.getElementById('alt-biz-btn');
      const br = btn.getBoundingClientRect();
      const bx = Math.round(br.left + br.width / 2);
      const by = Math.round(br.top + br.height / 2);
      btn.dispatchEvent(new PointerEvent('pointerdown', { button: 0, altKey: true, pointerId: 9, clientX: bx, clientY: by, bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent('mousedown', { button: 0, altKey: true, clientX: bx, clientY: by, bubbles: true, cancelable: true }));
      btn.dispatchEvent(new PointerEvent('pointerup', { button: 0, altKey: true, pointerId: 9, clientX: bx, clientY: by, bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent('mouseup', { button: 0, altKey: true, clientX: bx, clientY: by, bubbles: true, cancelable: true }));
      btn.dispatchEvent(new MouseEvent('click', { button: 0, altKey: true, clientX: bx, clientY: by, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 80));
      const composerOpenedByAltClick = Boolean(shadowB.querySelector('.wf-composer-popover'));
      const altBizClicks = winB.__altBizClicks;
      const activeIsOverlayAfterAltClick = docB.activeElement === docB.getElementById('wf-overlay-host');

      return {
        composerOpenedByAltX,
        nativePopStillOpen,
        blursAfterAltX,
        pointerDownsAfterAltX,
        focusedStillInPopover,
        draggedDelta,
        openedInInput,
        composerOpenedByAltClick,
        altBizClicks,
        activeIsOverlayAfterAltClick,
      };
    })()`);
    assert.equal(altXAndClickRes.composerOpenedByAltX, true, 'Alt+X must open composer');
    assert.equal(altXAndClickRes.nativePopStillOpen, true, 'Alt+X must NOT close native popover="auto"');
    assert.equal(altXAndClickRes.blursAfterAltX, 0, 'Alt+X must NOT trigger blur');
    assert.equal(altXAndClickRes.pointerDownsAfterAltX, 0, 'Alt+X must trigger zero pointerdown');
    assert.equal(altXAndClickRes.focusedStillInPopover, true, 'Alt+X must NOT steal focus from popover');
    assert.ok(altXAndClickRes.draggedDelta.dx >= 60 && altXAndClickRes.draggedDelta.dy >= 40, `composer drag failed: ${JSON.stringify(altXAndClickRes.draggedDelta)}`);
    assert.equal(altXAndClickRes.openedInInput, false, 'Alt+X must be disabled when input is focused');
    assert.equal(altXAndClickRes.composerOpenedByAltClick, true, 'Alt+Click must open composer');
    assert.equal(altXAndClickRes.altBizClicks, 0, 'Alt+Click must block business button click');
    assert.equal(altXAndClickRes.activeIsOverlayAfterAltClick, false, 'Alt+Click must NOT steal focus on initial open');

    // 8C: Cross-candidate unsaved draft preservation + aggregate dirty check on opening summary modal
    const draftGuardRes = await abEval(sWave2, `(async () => {
      const hostRoot = document.getElementById('wf-overlay-host').shadowRoot;
      const frameB = document.querySelector('iframe[data-candidate-id="B"]');
      const shadowB = frameB.contentDocument.getElementById('wf-overlay-host').shadowRoot;

      // Type unsaved draft text into Frame B's open composer
      const taB = shadowB.querySelector('.wf-composer-popover textarea');
      taB.value = '方案 B 未保存草稿文本';
      taB.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 60));

      // Switch to Plan A -> Plan B's composer must stay alive, and Plan A has no open composer
      hostRoot.querySelectorAll('.wf-cand-btn')[0].click();
      await new Promise((r) => setTimeout(r, 80));
      const bTextStillAliveWhileOnA = shadowB.querySelector('.wf-composer-popover textarea')?.value || null;

      // While on Plan A, click 完成/发送 -> dirty guard dialog must appear (blocking summary modal)
      hostRoot.querySelector('[data-wf-summary-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const dirtyGuardShown = Boolean(hostRoot.querySelector('[data-wf-dirty-guard="1"]'));
      const summaryBlocked = !window.__wf.getState().summaryOpen;

      // Click 返回保存 -> must jump back to Plan B with draft text intact
      hostRoot.querySelector('[data-wf-dirty-return="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const activeAfterReturn = window.__wf.getState().activeCandidateId;
      const bTextAfterReturn = shadowB.querySelector('.wf-composer-popover textarea')?.value || null;

      // Click 完成/发送 again and choose 放弃全部未保存编辑并打开汇总
      hostRoot.querySelector('[data-wf-summary-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 60));
      hostRoot.querySelector('[data-wf-dirty-discard="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const summaryOpenAfterDiscard = window.__wf.getState().summaryOpen;
      const bComposerClosedAfterDiscard = !shadowB.querySelector('.wf-composer-popover');

      return {
        bTextStillAliveWhileOnA,
        dirtyGuardShown,
        summaryBlocked,
        activeAfterReturn,
        bTextAfterReturn,
        summaryOpenAfterDiscard,
        bComposerClosedAfterDiscard,
      };
    })()`);
    assert.equal(draftGuardRes.bTextStillAliveWhileOnA, '方案 B 未保存草稿文本', 'switching B -> A must preserve unsaved composer in B');
    assert.equal(draftGuardRes.dirtyGuardShown, true, 'opening summary with dirty frame draft must show dirty guard');
    assert.equal(draftGuardRes.summaryBlocked, true, 'dirty guard must pause before opening summary');
    assert.equal(draftGuardRes.activeAfterReturn, 'B', '返回保存 must switch to dirty candidate B');
    assert.equal(draftGuardRes.bTextAfterReturn, '方案 B 未保存草稿文本', 'unsaved draft text must remain intact after returning');
    assert.equal(draftGuardRes.summaryOpenAfterDiscard, true, 'discarding dirty drafts must open summary modal');
    assert.equal(draftGuardRes.bComposerClosedAfterDiscard, true, 'discarding dirty drafts must close frame composer');

    assert.equal((await abErrors(sWave2)).length, 0, 'Wave 2 scenario had page errors');
    assert.equal((await abConsoleErrors(sWave2)).length, 0, 'Wave 2 scenario had console errors');
    logStep('Scenario 8: Wave 2 nav-guard, tab arrow isolation, popup Alt+X/Alt+Click/dock pick, composer drag & draft guard', 'all checks green with 0 blurs/reloads/errors');
  }],
  ['choices', async ({ sessionFor, workDir, receivers }) => {
    // -------------------------------------------------------------------------
    // Scenario 9 (Wave 3): pack --choices (compare + standalone), dual-column desktop modal,
    //   whenCandidate hide/exclude/restore, 查看方案 jump, <=860px single-column collapse, schemaVersion 2 submit
    // -------------------------------------------------------------------------
    const s9A = join(workDir, 's9-a.html');
    const s9B = join(workDir, 's9-b.html');
    const s9ChoicesFile = join(workDir, 's9-choices.json');
    const s9Compare = join(workDir, 's9-compare.html');
    const s9Out = join(workDir, 's9-fb');
    await writeFile(s9A, '<!doctype html><html lang="zh-CN"><body><h1>方案 A 布局</h1></body></html>');
    await writeFile(s9B, '<!doctype html><html lang="zh-CN"><body><h1>方案 B 布局</h1></body></html>');
    await writeFile(s9ChoicesFile, JSON.stringify([
      {
        id: 'filter',
        label: '筛选区交互',
        mode: 'single',
        options: [
          { id: 'pop', label: '方案 A · 弹窗筛选', candidateId: 'A' },
          { id: 'drawer', label: '方案 B · 抽屉筛选', candidateId: 'B' },
        ],
      },
      {
        id: 'a-density',
        label: '方案 A 密度',
        mode: 'single',
        whenCandidate: 'A',
        options: [
          { id: 'compact', label: '紧凑三行' },
          { id: 'standard', label: '标准四行' },
        ],
      },
      {
        id: 'extras',
        label: '保留特性',
        mode: 'multi',
        options: [
          { id: 'tags', label: '状态徽章' },
          { id: 'shortcuts', label: '快捷键提示' },
        ],
      },
    ]));
    const s9Pack = await runCliJson([
      'pack',
      '--candidate', `A:宽幅双列=${s9A}`,
      '--candidate', `B:窄幅抽屉=${s9B}`,
      '--choices', s9ChoicesFile,
      '--revision', 'r1',
      '--out', s9Compare,
    ]);
    assert.equal(s9Pack.code, 0, JSON.stringify(s9Pack));
    assert.equal(s9Pack.receipt.choiceCount, 3);

    const rxS9 = await runCliJson(['receiver', 'start', '--out', s9Out, '--serve', s9Compare, '--ttl-minutes', '2']);
    assert.equal(rxS9.code, 0, JSON.stringify(rxS9));
    const rxS9Session = JSON.parse(await readFile(join(s9Out, 'session.json'), 'utf8'));
    receivers.push({ outDir: s9Out, pid: rxS9Session.pid });

    const sWave3 = sessionFor('wave3-choices');
    await ab(sWave3, ['open', rxS9.receipt.previewUrl]);
    await ab(sWave3, ['set', 'viewport', '1440', '900']);
    await delay(250);

    const choicesDesktop = await abEval(sWave3, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-summary-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 60));

      const modal = root.querySelector('.wf-modal');
      const isDualCol = modal.classList.contains('is-dual-col');
      const cols = Array.from(root.querySelectorAll('.wf-modal-col'));
      const leftRect = cols[0].getBoundingClientRect();
      const rightRect = cols[1].getBoundingClientRect();
      const sideBySideDesktop = rightRect.left >= leftRect.right - 2;
      const countInitial = root.querySelector('[data-wf-choices-count="1"]').textContent.trim();
      const hasCondInitially = Boolean(root.querySelector('[data-wf-choice-dim="a-density"]'));

      // Select Plan A -> conditional dimension appears
      root.querySelector('[data-wf-pref-cand="A"]').click();
      const hasCondOnA = Boolean(root.querySelector('[data-wf-choice-dim="a-density"]'));
      root.querySelector('[data-wf-choice-opt="filter:pop"]').click();
      root.querySelector('[data-wf-choice-opt="a-density:compact"]').click();
      root.querySelector('[data-wf-choice-opt="extras:tags"]').click();
      root.querySelector('[data-wf-choice-opt="extras:shortcuts"]').click();
      const countAfterPickA = root.querySelector('[data-wf-choices-count="1"]').textContent.trim();

      // Switch preference to Plan B -> a-density hides & MUST be absent from exportRaw + offline Markdown!
      root.querySelector('[data-wf-pref-cand="B"]').click();
      const hasCondOnB = Boolean(root.querySelector('[data-wf-choice-dim="a-density"]'));
      const countOnB = root.querySelector('[data-wf-choices-count="1"]').textContent.trim();
      const rawOnB = window.__wf.exportRaw();
      Array.from(root.querySelectorAll('button')).find((b) => b.textContent.includes('预览 Markdown')).click();
      const mdOnB = root.querySelector('.wf-md-preview').textContent;

      // Switch preference back to Plan A -> hidden draft MUST restore automatically!
      root.querySelector('[data-wf-pref-cand="A"]').click();
      const condRestoredPressed = root.querySelector('[data-wf-choice-opt="a-density:compact"]')?.getAttribute('aria-pressed');

      // F3: Click 查看方案 ↗ for ALREADY ACTIVE candidate A -> must close AND remove summary modal DOM!
      root.querySelector('[data-wf-view-cand="A"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const afterViewSameCand = {
        active: window.__wf.getState().activeCandidateId,
        summaryOpen: window.__wf.getState().summaryOpen,
        modalDomPresent: Boolean(root.querySelector('.wf-modal')),
      };

      // Reopen summary and click 查看方案 ↗ for B -> closes modal and switches candidate to B
      root.querySelector('[data-wf-summary-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 60));
      root.querySelector('[data-wf-view-cand="B"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const afterViewCand = {
        active: window.__wf.getState().activeCandidateId,
        summaryOpen: window.__wf.getState().summaryOpen,
        modalDomPresent: Boolean(root.querySelector('.wf-modal')),
      };

      // Reopen summary modal & submit v2 payload to receiver
      root.querySelector('[data-wf-summary-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 60));
      root.querySelector('[data-wf-submit-btn="1"]').click();
      let toast = '';
      for (let i = 0; i < 40; i++) {
        const t = root.querySelector('.wf-toast');
        if (!window.__wf.getState().summaryOpen && t && !t.hidden && t.textContent.includes('batch-001')) {
          toast = t.textContent;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      return {
        isDualCol,
        sideBySideDesktop,
        countInitial,
        hasCondInitially,
        hasCondOnA,
        countAfterPickA,
        hasCondOnB,
        countOnB,
        rawOnBAnswerDims: rawOnB.choiceAnswers.map((a) => a.dimensionId),
        mdOnBHasHiddenDim: mdOnB.includes('方案 A 密度'),
        condRestoredPressed,
        afterViewSameCand,
        afterViewCand,
        toast,
      };
    })()`);
    assert.equal(choicesDesktop.isDualCol, true);
    assert.equal(choicesDesktop.sideBySideDesktop, true, 'desktop dual-column modal must place columns side by side');
    assert.equal(choicesDesktop.countInitial, '已选 0 / 2');
    assert.equal(choicesDesktop.hasCondInitially, false);
    assert.equal(choicesDesktop.hasCondOnA, true);
    assert.equal(choicesDesktop.countAfterPickA, '已选 3 / 3');
    assert.equal(choicesDesktop.hasCondOnB, false);
    assert.equal(choicesDesktop.countOnB, '已选 2 / 2');
    assert.deepEqual(choicesDesktop.rawOnBAnswerDims, ['filter', 'extras'], 'hidden whenCandidate dim must be excluded from payload');
    assert.equal(choicesDesktop.mdOnBHasHiddenDim, false, 'hidden whenCandidate dim must be excluded from offline Markdown');
    assert.equal(choicesDesktop.condRestoredPressed, 'true', 'switching back to Plan A must restore hidden draft');
    assert.deepEqual(choicesDesktop.afterViewSameCand, { active: 'A', summaryOpen: false, modalDomPresent: false }, 'F3: 查看方案 ↗ for active candidate must remove summary modal DOM');
    assert.deepEqual(choicesDesktop.afterViewCand, { active: 'B', summaryOpen: false, modalDomPresent: false });
    assert.ok(choicesDesktop.toast.includes('batch-001'));

    const persistedS9 = JSON.parse(await readFile(join(s9Out, 'batches', 'batch-001.json'), 'utf8'));
    assert.equal(persistedS9.schemaVersion, 2);
    assert.equal(persistedS9.choiceAnswers.length, 3);
    assert.deepEqual(persistedS9.choiceAnswers[1], { dimensionId: 'a-density', status: 'preferred', mode: 'single', optionIds: ['compact'] });
    assert.deepEqual(persistedS9.choiceAnswers[2], { dimensionId: 'extras', status: 'preferred', mode: 'multi', optionIds: ['tags', 'shortcuts'] });

    // Responsive check at 768x900 (<=860px): dual-column folds into single column with 0 overflow
    await ab(sWave3, ['set', 'viewport', '768', '900']);
    await delay(100);
    const narrowChoices = await abEval(sWave3, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-summary-btn="1"]').click();
      const cols = Array.from(root.querySelectorAll('.wf-modal-col'));
      const r0 = cols[0].getBoundingClientRect();
      const r1 = cols[1].getBoundingClientRect();
      return {
        stackedSingleCol: r1.top >= r0.bottom - 2,
        overflow: document.documentElement.scrollWidth > window.innerWidth,
      };
    })()`);
    assert.equal(narrowChoices.stackedSingleCol, true, '<=860px dual-column modal must fold into single column');
    assert.equal(narrowChoices.overflow, false);

    // Standalone single-page + --choices
    const s9SingleChoices = join(workDir, 's9-single-choices.json');
    const s9SingleHtml = join(workDir, 's9-single.html');
    await writeFile(s9SingleChoices, JSON.stringify([
      { id: 'theme', label: '主题风格', options: [{ id: 'light', label: '浅色' }, { id: 'dark', label: '深色' }] },
    ]));
    assert.equal((await runCliJson(['pack', '--input', s9A, '--choices', s9SingleChoices, '--out', s9SingleHtml])).code, 0);
    const sWave3Single = sessionFor('wave3-single');
    await ab(sWave3Single, ['open', pathToFileURL(s9SingleHtml).href]);
    await ab(sWave3Single, ['set', 'viewport', '1280', '800']);
    const singleChoicesRes = await abEval(sWave3Single, `(() => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      root.querySelector('[data-wf-summary-btn="1"]').click();
      const hasPrefSection = Boolean(root.querySelector('[data-wf-pref-section="1"]'));
      root.querySelector('[data-wf-choice-opt="theme:dark"]').click();
      const raw = window.__wf.exportRaw();
      return { hasPrefSection, schemaVersion: raw.schemaVersion, choiceAnswers: raw.choiceAnswers };
    })()`);
    assert.equal(singleChoicesRes.hasPrefSection, false, 'standalone mode with --choices must hide candidate preference');
    assert.equal(singleChoicesRes.schemaVersion, 2);
    assert.deepEqual(singleChoicesRes.choiceAnswers, [{ dimensionId: 'theme', status: 'preferred', mode: 'single', optionIds: ['dark'] }]);

    assert.equal((await abErrors(sWave3)).length, 0);
    assert.equal((await abConsoleErrors(sWave3)).length, 0);
    logStep('Scenario 9: Wave 3 --choices, dual-column summary, whenCandidate hide/restore & schemaVersion 2', 'desktop 2-col + 768px 1-col + standalone + compare v2 persisted');
  }],
  ['style-move', async ({ sessionFor, workDir, receivers, servers }) => {
    // -------------------------------------------------------------------------
    // Scenario 10: Wave 4 style/text tweaks (strict CSP + open Shadow DOM + single Text node safe restore
    //   + hidden rescue placeholder + unified compareOriginal + draft replay pagePath guard)
    //   AND zero-DOM-mutation move intent (dual entry + mutual exclusion + cycle guard + candidate switch cancel)
    // -------------------------------------------------------------------------
    let r2DupVariant = false;
    const s10StrictSrv = await listenServer((req, res) => {
      res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'unsafe-inline'; style-src 'none'; require-trusted-types-for 'script'");
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      if (req.url === '/other-page') {
        res.end(`<!doctype html><html><body>
          <button id="tweak-btn" data-testid="tweak-btn">另一页同名按钮</button>
          <div id="other-hide" style="width:120px;height:40px">他页可隐藏元素</div>
        </body></html>`);
        return;
      }
      if (req.url === '/r2-repro') {
        res.end(`<!doctype html><html><body>
          <main>
            ${r2DupVariant ? '<button data-testid="action">Delete Account</button>' : ''}
            <button data-testid="action">Save Draft</button>
            <button id="r2-hide" data-testid="r2-hide">Hide Other</button>
            <p id="r2-lbl">${r2DupVariant ? '<span>Before</span>' : 'Before'}</p>
          </main>
        </body></html>`);
        return;
      }
      res.end(`<!doctype html><html><body>
        <main>
          <button id="tweak-btn" data-testid="tweak-btn">提交订单</button>
          <div id="multi-child"><span>子元素</span>附文</div>
          <div id="shadow-host"></div>
          <canvas id="s10-canvas" width="120" height="40"></canvas>
          <button id="hide-me" data-testid="hide-me">临时隐藏目标</button>
          <div id="pricing-card"><div class="badge">限时优惠</div></div>
          <div id="flex-box"><span>甲</span><span>乙</span></div>
          <h2 id="host-mutated" data-testid="host-mutated">旧标题</h2>
        </main>
        <script>
          const flexSheet = new CSSStyleSheet();
          flexSheet.replaceSync('#flex-box { display: flex; gap: 12px; width: 200px; height: 40px; }');
          document.adoptedStyleSheets = [...document.adoptedStyleSheets, flexSheet];
          const sh = document.getElementById('shadow-host').attachShadow({ mode: 'open' });
          const sb = document.createElement('button');
          sb.id = 'shadow-btn';
          sb.textContent = 'Shadow 按钮';
          sh.appendChild(sb);
          window.__wfOriginalTextNode = document.getElementById('tweak-btn').firstChild;
          window.__wfMutateHostHeading = () => {
            document.getElementById('host-mutated').firstChild.nodeValue = '宿主框架更新后的标题';
          };
        </script>
      </body></html>`);
    });
    servers.push(s10StrictSrv);

    const sWave4A = sessionFor('wave4-style-csp');
    await ab(sWave4A, ['--init-script', OVERLAY_PATH, 'open', `${s10StrictSrv.origin}/orders`]);
    await ab(sWave4A, ['set', 'viewport', '1280', '860']);
    await delay(150);

    const s10StyleRes = await abEval(sWave4A, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const pickAt = (el) => {
        const r = el.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        root.querySelector('[data-wf-tool="element"]').click();
        const mask = root.querySelector('.wf-capture-mask');
        mask.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }));
        mask.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 1 }));
      };

      // 1. Canvas region-fallback disables style/text tweaks with short hint
      pickAt(document.getElementById('s10-canvas'));
      const canvasToggleDisabled = root.querySelector('[data-wf-tweak-toggle="1"]').disabled;
      const canvasHint = root.querySelector('[data-wf-tweak-disabled-hint="1"]')?.textContent || '';
      root.querySelector('button[aria-label="关闭批注编辑器"]').click();

      // 2. Multi-child disables text override while allowing style tweaks
      pickAt(document.getElementById('multi-child'));
      const toggleBtn0 = root.querySelector('[data-wf-tweak-toggle="1"]');
      const defaultCollapsed = toggleBtn0.getAttribute('aria-expanded');
      toggleBtn0.click();
      const multiChildTextDisabled = root.querySelector('[data-wf-tweak-input="text"]').disabled;
      root.querySelector('button[aria-label="关闭批注编辑器"]').click();

      // 3. Normal button under strict style-src 'none' + Trusted Types: live preview, cancel revert, then zero-comment save
      const btn = document.getElementById('tweak-btn');
      const origFontSize = getComputedStyle(btn).fontSize;
      pickAt(btn);
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const fsInp = root.querySelector('[data-wf-tweak-input="fontSize"]');
      fsInp.value = '24px';
      fsInp.dispatchEvent(new Event('input', { bubbles: true }));
      const txtInp = root.querySelector('[data-wf-tweak-input="text"]');
      txtInp.value = '立即下单';
      txtInp.dispatchEvent(new Event('input', { bubbles: true }));
      const previewFontSize = getComputedStyle(btn).fontSize;
      const previewText = btn.textContent;
      const preservedTextNodeIdentity = btn.firstChild === window.__wfOriginalTextNode;
      // Cancel MUST revert BOTH style & text preview
      root.querySelector('button[aria-label="关闭批注编辑器"]').click();
      const revertedFontSize = getComputedStyle(btn).fontSize;
      const revertedText = btn.textContent;

      // Re-open, apply tweaks, save with ZERO comment
      pickAt(btn);
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const fsInp2 = root.querySelector('[data-wf-tweak-input="fontSize"]');
      fsInp2.value = '26px';
      fsInp2.dispatchEvent(new Event('input', { bubbles: true }));
      const txtInp2 = root.querySelector('[data-wf-tweak-input="text"]');
      txtInp2.value = '马上提交';
      txtInp2.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      const afterZeroCommentCount = window.__wf.getState().annotationCount;
      const savedFontSize = getComputedStyle(btn).fontSize;
      const savedText = btn.textContent;

      // 4. Open Shadow DOM button style preview via ShadowRoot adoptedStyleSheets
      const shadowHost = document.getElementById('shadow-host');
      const shadowBtn = shadowHost.shadowRoot.getElementById('shadow-btn');
      pickAt(shadowBtn);
      // F9-2: opening composer immediately after saving clears transient toast
      const toastHiddenOnReopen = root.querySelector('.wf-toast')?.hidden === true;
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const radInp = root.querySelector('[data-wf-tweak-input="borderRadius"]');
      radInp.value = '16px';
      radInp.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      const shadowRadius = getComputedStyle(shadowBtn).borderRadius;
      const shadowAdoptedCount = shadowHost.shadowRoot.adoptedStyleSheets.length;

      // F2-2: re-picking an element with existing tweaks via Alt+X must NOT steal focus
      btn.focus();
      const btnR = btn.getBoundingClientRect();
      window.dispatchEvent(new PointerEvent('pointermove', { clientX: Math.round(btnR.left + btnR.width / 2), clientY: Math.round(btnR.top + btnR.height / 2), bubbles: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'x', code: 'KeyX', altKey: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 60));
      const reeditAltXNoFocusSteal = document.activeElement === btn;
      // F5-2: dirty composer must not be overwritten by clicking 整页
      const reeditTa = root.querySelector('.wf-composer-popover textarea');
      reeditTa.value = '未保存草稿保护测试';
      reeditTa.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-tool="page"]').click();
      const dirtyPreservedAfterPageClick = root.querySelector('.wf-composer-popover textarea')?.value === '未保存草稿保护测试';
      root.querySelector('button[aria-label="关闭批注编辑器"]').click();

      // 5. Hidden element (display: none) + in-place rescue placeholder + F9-1 pin anchored to top-right + unified compareOriginal from summary modal
      const hideBtn = document.getElementById('hide-me');
      pickAt(hideBtn);
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const dispSw = root.querySelector('[data-wf-tweak-input="display"]');
      dispSw.checked = true;
      dispSw.dispatchEvent(new Event('change', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 40));
      const hiddenDisplay = getComputedStyle(hideBtn).display;
      const rescueCountPreview = root.querySelectorAll('[data-wf-restore-hidden]').length;
      const rescueBoxRect = root.querySelector('.wf-rescue-box')?.getBoundingClientRect();
      const hidePinWraps = Array.from(root.querySelectorAll('.wf-pin-wrap'));
      const hidePinRect = hidePinWraps[hidePinWraps.length - 1]?.getBoundingClientRect();
      const hiddenPinNearTopRight = Boolean(
        rescueBoxRect && hidePinRect
        && Math.abs(hidePinRect.left - rescueBoxRect.right) <= 20
        && Math.abs(hidePinRect.top - rescueBoxRect.top) <= 20,
      );

      // Open summary modal -> click 对比原貌 -> collapses to bottom contrast bar & toggles ALL 3 (style, text, hidden rescue)
      root.querySelector('[data-wf-summary-btn="1"]').click();
      root.querySelector('[data-wf-compare-orig="1"]').click();
      await new Promise((r) => setTimeout(r, 40));
      const hasContrastBar = Boolean(root.querySelector('[data-wf-contrast-bar="1"]'));
      const origCompareFs = getComputedStyle(btn).fontSize;
      const origCompareText = btn.textContent;
      const origCompareShadowRadius = getComputedStyle(shadowBtn).borderRadius;
      const origCompareHideDisp = getComputedStyle(hideBtn).display;
      const rescueCountOriginal = root.querySelectorAll('[data-wf-restore-hidden]').length;

      // F9-3: Return to summary while in original mode -> clicking 恢复预览 toggles compareOriginalMode back to false without re-collapsing!
      root.querySelector('[data-wf-back-to-summary="1"]').click();
      await new Promise((r) => setTimeout(r, 40));
      root.querySelector('.wf-modal [data-wf-compare-orig="1"]').click();
      await new Promise((r) => setTimeout(r, 40));
      const summaryRestorePreviewWorked = Boolean(
        !window.__wf.getState().compareOriginalMode
        && window.__wf.getState().summaryOpen
        && Boolean(root.querySelector('.wf-modal')),
      );
      const backToPreviewFs = getComputedStyle(btn).fontSize;
      const backToPreviewHideDisp = getComputedStyle(hideBtn).display;
      const modalRestored = Boolean(root.querySelector('.wf-modal'));
      root.querySelector('button[aria-label="关闭汇总卡"]').click();

      // Click in-place rescue button to restore #hide-me display
      root.querySelector('[data-wf-restore-hidden]').click();
      await new Promise((r) => setTimeout(r, 40));
      const restoredHideDisp = getComputedStyle(hideBtn).display;

      // F5-5: Hide flex container, re-edit from quick-list -> gap input must remain enabled (recomputed from restored baseline display:flex)
      const flexBox = document.getElementById('flex-box');
      pickAt(flexBox);
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const flexDisp = root.querySelector('[data-wf-tweak-input="display"]');
      flexDisp.checked = true;
      flexDisp.dispatchEvent(new Event('change', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 40));
      root.querySelector('[data-wf-list-toggle="1"]').click();
      const editBtns = Array.from(root.querySelectorAll('.wf-list-popover button[aria-label="编辑批注"]'));
      editBtns[editBtns.length - 1].click();
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const hiddenFlexGapDisabled = root.querySelector('[data-wf-tweak-input="gap"]').disabled;
      root.querySelector('button[aria-label="关闭批注编辑器"]').click();
      // Restore flexBox so annotation count stays clean
      root.querySelector('[data-wf-restore-hidden]').click();
      await new Promise((r) => setTimeout(r, 40));

      // F1 (ancestor child): Hide #pricing-card .badge -> reload must hide ONLY .badge, NOT #pricing-card!
      const badgeEl = document.querySelector('#pricing-card .badge');
      pickAt(badgeEl);
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const badgeDisp = root.querySelector('[data-wf-tweak-input="display"]');
      badgeDisp.checked = true;
      badgeDisp.dispatchEvent(new Event('change', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 40));

      // 6. Host-mutated Text node protection: edit #host-mutated, host mutates text, delete annotation -> host update preserved!
      const h2 = document.getElementById('host-mutated');
      pickAt(h2);
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const h2Txt = root.querySelector('[data-wf-tweak-input="text"]');
      h2Txt.value = '草稿标题';
      h2Txt.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      const rawBeforeDelete = window.__wf.exportRaw();
      const h2AnnId = rawBeforeDelete.annotations.find((a) => a.target.stableId === 'host-mutated').id;
      window.__wfMutateHostHeading();
      root.querySelector('[data-wf-list-toggle="1"]').click();
      const delBtns = Array.from(root.querySelectorAll('.wf-list-popover button[aria-label="删除批注"]'));
      delBtns[delBtns.length - 1].click();
      const h2AfterDelete = h2.textContent;
      root.querySelector('button[aria-label="关闭轻清单"]').click();

      return {
        canvasToggleDisabled,
        canvasHint,
        defaultCollapsed,
        multiChildTextDisabled,
        origFontSize,
        previewFontSize,
        previewText,
        preservedTextNodeIdentity,
        revertedFontSize,
        revertedText,
        afterZeroCommentCount,
        savedFontSize,
        savedText,
        toastHiddenOnReopen,
        reeditAltXNoFocusSteal,
        dirtyPreservedAfterPageClick,
        shadowRadius,
        shadowAdoptedCount,
        hiddenDisplay,
        rescueCountPreview,
        hiddenPinNearTopRight,
        hasContrastBar,
        origCompareFs,
        origCompareText,
        origCompareShadowRadius,
        origCompareHideDisp,
        rescueCountOriginal,
        summaryRestorePreviewWorked,
        backToPreviewFs,
        backToPreviewHideDisp,
        modalRestored,
        restoredHideDisp,
        hiddenFlexGapDisabled,
        h2AnnId,
        h2AfterDelete,
      };
    })()`);

    assert.equal(s10StyleRes.canvasToggleDisabled, true);
    assert.ok(s10StyleRes.canvasHint.length > 0);
    assert.equal(s10StyleRes.defaultCollapsed, 'false');
    assert.equal(s10StyleRes.multiChildTextDisabled, true);
    assert.equal(s10StyleRes.previewFontSize, '24px');
    assert.equal(s10StyleRes.previewText, '立即下单');
    assert.equal(s10StyleRes.preservedTextNodeIdentity, true);
    assert.equal(s10StyleRes.revertedFontSize, s10StyleRes.origFontSize);
    assert.equal(s10StyleRes.revertedText, '提交订单');
    assert.equal(s10StyleRes.afterZeroCommentCount, 1);
    assert.equal(s10StyleRes.savedFontSize, '26px');
    assert.equal(s10StyleRes.savedText, '马上提交');
    assert.equal(s10StyleRes.toastHiddenOnReopen, true, 'F9-2: opening composer must clear transient toast');
    assert.equal(s10StyleRes.reeditAltXNoFocusSteal, true, 'F2-2: re-opening tweaked element via Alt+X must not steal focus');
    assert.equal(s10StyleRes.dirtyPreservedAfterPageClick, true, 'F5-2: clicking 整页 must not overwrite dirty composer');
    assert.equal(s10StyleRes.shadowRadius, '16px');
    assert.ok(s10StyleRes.shadowAdoptedCount >= 1);
    assert.equal(s10StyleRes.hiddenDisplay, 'none');
    assert.equal(s10StyleRes.rescueCountPreview, 1);
    assert.equal(s10StyleRes.hiddenPinNearTopRight, true, 'F9-1: hidden element pin must anchor to rescue box top-right');
    assert.equal(s10StyleRes.hasContrastBar, true);
    assert.equal(s10StyleRes.origCompareFs, s10StyleRes.origFontSize);
    assert.equal(s10StyleRes.origCompareText, '提交订单');
    assert.notEqual(s10StyleRes.origCompareShadowRadius, '16px');
    assert.notEqual(s10StyleRes.origCompareHideDisp, 'none');
    assert.equal(s10StyleRes.rescueCountOriginal, 0);
    assert.equal(s10StyleRes.summaryRestorePreviewWorked, true, 'F9-3: summary 恢复预览 button must toggle compareOriginalMode back to false');
    assert.equal(s10StyleRes.backToPreviewFs, '26px');
    assert.equal(s10StyleRes.backToPreviewHideDisp, 'none');
    assert.equal(s10StyleRes.modalRestored, true);
    assert.notEqual(s10StyleRes.restoredHideDisp, 'none');
    assert.equal(s10StyleRes.hiddenFlexGapDisabled, false, 'F5-5: re-editing hidden flex element must keep gap enabled');
    assert.equal(s10StyleRes.h2AfterDelete, '宿主框架更新后的标题');

    // Draft replay guard + F1 cross-page syncSavedAnnotations guard + F5-4 off-page comment edit preserves styleTweaks
    await ab(sWave4A, ['open', `${s10StrictSrv.origin}/other-page`]);
    await delay(150);
    const otherPageReplay = await abEval(sWave4A, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const btn = document.getElementById('tweak-btn');
      const initial = {
        annCount: window.__wf.getState().annotationCount,
        fontSize: getComputedStyle(btn).fontSize,
        text: btn.textContent,
      };
      // Trigger restoreHiddenAnnotation on /other-page -> MUST NOT leak /orders styleTweaks onto /other-page #tweak-btn!
      const otherEl = document.getElementById('other-hide');
      const r = otherEl.getBoundingClientRect();
      root.querySelector('[data-wf-tool="element"]').click();
      const mask = root.querySelector('.wf-capture-mask');
      mask.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: Math.round(r.left + 8), clientY: Math.round(r.top + 8), button: 0, pointerId: 2 }));
      mask.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: Math.round(r.left + 8), clientY: Math.round(r.top + 8), button: 0, pointerId: 2 }));
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const cb = root.querySelector('[data-wf-tweak-input="display"]');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((res) => setTimeout(res, 40));
      root.querySelector('[data-wf-restore-hidden]').click();
      await new Promise((res) => setTimeout(res, 40));
      const afterRestoreOther = {
        fontSize: getComputedStyle(btn).fontSize,
        hasTweakAttr: btn.hasAttribute('data-wf-tweak-id'),
        text: btn.textContent,
      };
      // F5-4: Edit the off-page /orders #tweak-btn annotation comment from quick-list -> must preserve its styleTweaks & textOverride!
      root.querySelector('[data-wf-list-toggle="1"]').click();
      root.querySelector('.wf-list-popover button[aria-label="编辑批注"]').click();
      const ta = root.querySelector('.wf-composer-popover textarea');
      ta.value = '他页补充备注';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      const updatedFirst = window.__wf.exportRaw().annotations[0];
      return {
        ...initial,
        afterRestoreOther,
        preservedTweaksAfterOffPageEdit: Boolean(updatedFirst.styleTweaks?.length && updatedFirst.textOverride?.value === '马上提交'),
      };
    })()`);
    assert.equal(otherPageReplay.annCount, 3, 'restored draft annotations should stay in list');
    assert.notEqual(otherPageReplay.fontSize, '26px', 'different pagePath must NOT replay style preview');
    assert.equal(otherPageReplay.text, '另一页同名按钮', 'different pagePath must NOT replay text override');
    assert.notEqual(otherPageReplay.afterRestoreOther.fontSize, '26px', 'F1: restoreHiddenAnnotation on /other-page must NOT leak /orders styleTweaks');
    assert.equal(otherPageReplay.afterRestoreOther.hasTweakAttr, false, 'F1: /other-page element must not get data-wf-tweak-id from /orders');
    assert.equal(otherPageReplay.preservedTweaksAfterOffPageEdit, true, 'F5-4: editing off-page annotation comment must preserve existing styleTweaks & textOverride');
    // Same-page reload MUST replay verified unique stableId preview AND hide ONLY .badge (NOT parent #pricing-card)!
    await ab(sWave4A, ['open', `${s10StrictSrv.origin}/orders`]);
    await delay(150);
    const samePageReplay = await abEval(sWave4A, `(() => {
      const btn = document.getElementById('tweak-btn');
      const card = document.getElementById('pricing-card');
      const badge = card.querySelector('.badge');
      return {
        fontSize: getComputedStyle(btn).fontSize,
        text: btn.textContent,
        cardDisplay: getComputedStyle(card).display,
        badgeDisplay: getComputedStyle(badge).display,
      };
    })()`);
    assert.equal(samePageReplay.fontSize, '26px', 'matching pagePath + unique stableId must replay style preview');
    assert.equal(samePageReplay.text, '马上提交', 'matching pagePath + unique stableId must replay text preview');
    assert.notEqual(samePageReplay.cardDisplay, 'none', 'F1: reloading hidden child .badge must NOT hide parent #pricing-card');
    assert.equal(samePageReplay.badgeDisplay, 'none', 'F1: reloading hidden child .badge must replay display:none on .badge');

    // R2-A1 + R2-B1 (standalone) + R2-B2 real Chromium regressions on /r2-repro
    r2DupVariant = false;
    await ab(sWave4A, ['open', `${s10StrictSrv.origin}/r2-repro`]);
    await delay(150);
    const r2Setup = await abEval(sWave4A, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const pickAt = (el) => {
        const r = el.getBoundingClientRect();
        const x = Math.round(r.left + r.width / 2);
        const y = Math.round(r.top + r.height / 2);
        root.querySelector('[data-wf-tool="element"]').click();
        const mask = root.querySelector('.wf-capture-mask');
        mask.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 11 }));
        mask.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: x, clientY: y, button: 0, pointerId: 11 }));
      };
      // Clear previous /orders annotations first
      root.querySelector('[data-wf-list-toggle="1"]').click();
      Array.from(root.querySelectorAll('.wf-list-popover button')).find((b) => b.textContent.includes('清空')).click();

      // 1. Save 28px fontSize on unique [data-testid="action"] Save Draft (for R2-A1)
      pickAt(document.querySelector('[data-testid="action"]'));
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const fs = root.querySelector('[data-wf-tweak-input="fontSize"]');
      fs.value = '28px';
      fs.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();

      // 2. Save textOverride Before -> After on #r2-lbl (for R2-B2)
      pickAt(document.getElementById('r2-lbl'));
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const tx = root.querySelector('[data-wf-tweak-input="text"]');
      tx.value = 'After';
      tx.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();

      // 3. Save hidden-only annotation on #r2-hide (for R2-A1 restore trigger + R2-B1 dirty guard)
      pickAt(document.getElementById('r2-hide'));
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const cb = root.querySelector('[data-wf-tweak-input="display"]');
      cb.checked = true;
      cb.dispatchEvent(new Event('change', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 40));

      // R2-B1 (standalone): re-edit hidden-only #r2-hide, type unsaved comment, click in-place restore -> MUST preserve dirty composer!
      root.querySelector('[data-wf-list-toggle="1"]').click();
      const edits = Array.from(root.querySelectorAll('.wf-list-popover button[aria-label="编辑批注"]'));
      edits[edits.length - 1].click();
      const ta = root.querySelector('.wf-composer-popover textarea');
      ta.value = '单页未保存隐藏备注';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-restore-hidden]').click();
      await new Promise((r) => setTimeout(r, 40));
      const standaloneDirtyStillOpen = Boolean(root.querySelector('.wf-composer-popover'));
      const standaloneDirtyComment = root.querySelector('.wf-composer-popover textarea')?.value || '';
      const standaloneDirtyState = window.__wf.getState().hasDirtyDraft;
      const standaloneHideDisp = getComputedStyle(document.getElementById('r2-hide')).display;
      // Clicking 整页 must preserve the detached dirty draft
      root.querySelector('[data-wf-tool="page"]').click();
      const standalonePreservedAfterPage = root.querySelector('.wf-composer-popover textarea')?.value === '单页未保存隐藏备注';
      // Saving detached dirty draft creates a new annotation without display:none
      root.querySelector('[data-wf-save-note="1"]').click();
      const detachedSavedList = window.__wf.exportRaw().annotations;
      const detachedSavedAnn = detachedSavedList[detachedSavedList.length - 1];
      const standaloneDetachedSavedOk = Boolean(
        detachedSavedAnn
        && detachedSavedAnn.comment === '单页未保存隐藏备注'
        && (!detachedSavedAnn.styleTweaks || detachedSavedAnn.styleTweaks.length === 0),
      );
      // Delete detached saved note and re-hide #r2-hide cleanly so reload tests R2-A1
      root.querySelector('[data-wf-list-toggle="1"]').click();
      const delBtns = Array.from(root.querySelectorAll('.wf-list-popover button[aria-label="删除批注"]'));
      delBtns[delBtns.length - 1].click();
      root.querySelector('button[aria-label="关闭轻清单"]').click();
      pickAt(document.getElementById('r2-hide'));
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const cb2 = root.querySelector('[data-wf-tweak-input="display"]');
      cb2.checked = true;
      cb2.dispatchEvent(new Event('change', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 40));

      return {
        standaloneDirtyStillOpen,
        standaloneDirtyComment,
        standaloneDirtyState,
        standaloneHideDisp,
        standalonePreservedAfterPage,
        standaloneDetachedSavedOk,
      };
    })()`);
    assert.equal(r2Setup.standaloneDirtyStillOpen, true, 'R2-B1 (standalone): dirty composer must stay open when restoring empty hidden record');
    assert.equal(r2Setup.standaloneDirtyComment, '单页未保存隐藏备注', 'R2-B1 (standalone): unsaved comment must be preserved');
    assert.equal(r2Setup.standaloneDirtyState, true, 'R2-B1 (standalone): detached dirty composer must keep reporting hasDirtyDraft=true');
    assert.notEqual(r2Setup.standaloneHideDisp, 'none', 'R2-B1 (standalone): element display must restore visible');
    assert.equal(r2Setup.standalonePreservedAfterPage, true, 'R2-B1 (standalone): clicking 整页 must not overwrite detached dirty composer');
    assert.equal(r2Setup.standaloneDetachedSavedOk, true, 'R2-B1 (standalone): saving detached dirty draft must create new note without display:none');

    // Flip /r2-repro to variant 2 (prepends duplicate [data-testid="action"] Delete Account, wraps #r2-lbl in <span>) and reload same path
    r2DupVariant = true;
    await ab(sWave4A, ['open', `${s10StrictSrv.origin}/r2-repro`]);
    await delay(150);
    const r2ReloadRes = await abEval(sWave4A, `(async () => {
      const root = document.getElementById('wf-overlay-host').shadowRoot;
      const btns = Array.from(document.querySelectorAll('[data-testid="action"]'));
      const deleteBtn = btns[0];
      const saveBtn = btns[1];
      const fsInitialDelete = getComputedStyle(deleteBtn).fontSize;
      const fsInitialSave = getComputedStyle(saveBtn).fontSize;

      // Trigger restoreHiddenAnnotation on #r2-hide -> R2-A1 MUST NOT leak 28px onto Delete Account!
      root.querySelector('[data-wf-restore-hidden]').click();
      await new Promise((r) => setTimeout(r, 40));
      const fsAfterRestoreDelete = getComputedStyle(deleteBtn).fontSize;
      const deleteHasTweakAttr = deleteBtn.hasAttribute('data-wf-tweak-id');

      // R2-B2: Re-edit #r2-lbl (now <p id="r2-lbl"><span>Before</span></p>) -> text disabled, NOT dirty on open, comment edit preserves textOverride!
      root.querySelector('[data-wf-list-toggle="1"]').click();
      const editBtns = Array.from(root.querySelectorAll('.wf-list-popover button[aria-label="编辑批注"]'));
      editBtns[1].click();
      const dirtyOnOpen = window.__wf.getState().hasDirtyDraft;
      root.querySelector('[data-wf-tweak-toggle="1"]').click();
      const textInputDisabled = root.querySelector('[data-wf-tweak-input="text"]').disabled;
      const ta = root.querySelector('.wf-composer-popover textarea');
      ta.value = '仅改备注保留改字';
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      root.querySelector('[data-wf-save-note="1"]').click();
      const lblAnn = window.__wf.exportRaw().annotations[1];

      return {
        fsInitialDelete,
        fsInitialSave,
        fsAfterRestoreDelete,
        deleteHasTweakAttr,
        dirtyOnOpen,
        textInputDisabled,
        lblComment: lblAnn.comment,
        lblTextOverride: lblAnn.textOverride || null,
      };
    })()`);
    assert.notEqual(r2ReloadRes.fsInitialDelete, '28px', 'R2-A1: initial reload must pause replay on duplicate data-testid');
    assert.notEqual(r2ReloadRes.fsAfterRestoreDelete, '28px', 'R2-A1: restoring another hidden annotation must NOT apply 28px to wrong Delete Account button');
    assert.equal(r2ReloadRes.deleteHasTweakAttr, false, 'R2-A1: wrong button must not receive data-wf-tweak-id');
    assert.equal(r2ReloadRes.dirtyOnOpen, false, 'R2-B2: opening non-text-editable annotation with existing textOverride must not falsely report dirty');
    assert.equal(r2ReloadRes.textInputDisabled, true, 'R2-B2: non-single-text-node input must be disabled');
    assert.equal(r2ReloadRes.lblComment, '仅改备注保留改字');
    assert.deepEqual(r2ReloadRes.lblTextOverride, { original: 'Before', value: 'After' }, 'R2-B2: editing comment only must preserve existing textOverride');
    assert.equal((await abErrors(sWave4A)).length, 0);
    assert.equal((await abConsoleErrors(sWave4A)).length, 0);

    // 10B: Zero-DOM-mutation move intent (dual entry + mutual exclusion + cycle guard + candidate switch reset + v2 persistence)
    const s10A = join(workDir, 's10-a.html');
    const s10B = join(workDir, 's10-b.html');
    const s10Compare = join(workDir, 's10-compare.html');
    const s10FeedbackOut = join(workDir, 's10-feedback');
    await writeFile(s10A, `<!doctype html><html><body style="margin:0;padding:24px;min-height:900px">
      <div id="toolbar" style="display:flex;gap:24px;padding:12px">
        <button id="btn-filter" style="padding:8px 16px">筛选</button>
        <button id="btn-export" style="padding:8px 16px">导出</button>
      </div>
      <div id="outer-box" style="margin-top:40px;padding:24px;border:1px solid #ccc;width:240px">
        <button id="inner-child">内部子按钮</button>
      </div>
      <div id="empty-drop" style="margin-top:160px;height:200px"></div>
      <div id="cmp-hide-box" style="margin-top:20px;width:140px;height:40px">对比隐藏测试</div>
    </body></html>`);
    await writeFile(s10B, '<!doctype html><html><body style="padding:24px"><h1>方案 B</h1></body></html>');
    assert.equal((await runCliJson([
      'pack',
      '--candidate', `A:方案甲=${s10A}`,
      '--candidate', `B:方案乙=${s10B}`,
      '--out', s10Compare,
      '--revision', 'r1',
    ])).code, 0);

    const rxS10 = await runCliJson(['receiver', 'start', '--out', s10FeedbackOut, '--serve', s10Compare, '--ttl-minutes', '2']);
    assert.equal(rxS10.code, 0, JSON.stringify(rxS10));
    const rxS10Sess = JSON.parse(await readFile(join(s10FeedbackOut, 'session.json'), 'utf8'));
    receivers.push({ outDir: s10FeedbackOut, pid: rxS10Sess.pid });

    const sWave4B = sessionFor('wave4-move');
    await ab(sWave4B, ['open', rxS10.receipt.previewUrl]);
    await ab(sWave4B, ['set', 'viewport', '1440', '900']);
    await delay(250);

    const moveRes = await abEval(sWave4B, `(async () => {
      const hostRoot = document.getElementById('wf-overlay-host').shadowRoot;
      const frameA = document.querySelector('iframe.wf-candidate-frame[data-candidate-id="A"]');
      const docA = frameA.contentDocument;
      const rootA = docA.getElementById('wf-overlay-host').shadowRoot;
      const btnExport = docA.getElementById('btn-export');
      const btnFilter = docA.getElementById('btn-filter');
      const outerBox = docA.getElementById('outer-box');
      const innerChild = docA.getElementById('inner-child');
      const toolbar = docA.getElementById('toolbar');

      const snapshotDomOrder = () => ({
        toolbarIds: Array.from(toolbar.children).map((el) => el.id),
        outerIds: Array.from(outerBox.children).map((el) => el.id),
      });
      const beforeOrder = snapshotDomOrder();
      const origExportFs = frameA.contentWindow.getComputedStyle(btnExport).fontSize;

      const center = (el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
      };

      // Entry 1: Composer "移到别处" with unsaved style tweak -> reverts unsaved style preview & enters move-pick-dest
      hostRoot.querySelector('[data-wf-tool="element"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const maskA = rootA.querySelector('.wf-capture-mask');
      const pExp = center(btnExport);
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: pExp.x, clientY: pExp.y, button: 0, pointerId: 1 }));
      maskA.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: pExp.x, clientY: pExp.y, button: 0, pointerId: 1 }));
      await new Promise((r) => setTimeout(r, 60));

      rootA.querySelector('[data-wf-tweak-toggle="1"]').click();
      const fsInp = rootA.querySelector('[data-wf-tweak-input="fontSize"]');
      fsInp.value = '22px';
      fsInp.dispatchEvent(new Event('input', { bubbles: true }));
      const fsDuringDraft = frameA.contentWindow.getComputedStyle(btnExport).fontSize;
      rootA.querySelector('[data-wf-start-move="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const fsAfterStartMove = frameA.contentWindow.getComputedStyle(btnExport).fontSize;
      const toolAfterStartMove = window.__wf.getState().tool;

      // Switch to candidate B while in move-pick-dest -> MUST cancel to browse!
      hostRoot.querySelector('[data-wf-cand-id="B"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const toolAfterSwitchB = window.__wf.getState().tool;
      hostRoot.querySelector('[data-wf-cand-id="A"]').click();
      await new Promise((r) => setTimeout(r, 80));

      // Cycle guard: dock Move -> two-click outerBox -> self rejected -> innerChild rejected!
      hostRoot.querySelector('[data-wf-tool="move"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const pOuter = { x: Math.round(outerBox.getBoundingClientRect().left + 10), y: Math.round(outerBox.getBoundingClientRect().top + 10) };
      const pInner = center(innerChild);
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: pOuter.x, clientY: pOuter.y, button: 0, pointerId: 2 }));
      maskA.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: pOuter.x, clientY: pOuter.y, button: 0, pointerId: 2 }));
      await new Promise((r) => setTimeout(r, 60));
      const toolAfterSourceClick = window.__wf.getState().tool;

      // Self click -> rejected
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: pOuter.x, clientY: pOuter.y, button: 0, pointerId: 3 }));
      await new Promise((r) => setTimeout(r, 50));
      const selfRejectedToast = rootA.querySelector('.wf-toast')?.textContent || '';
      const selfCardOpened = Boolean(rootA.querySelector('[data-wf-move-card="1"]'));

      // Descendant click -> rejected
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: pInner.x, clientY: pInner.y, button: 0, pointerId: 4 }));
      await new Promise((r) => setTimeout(r, 50));
      const childRejectedToast = rootA.querySelector('.wf-toast')?.textContent || '';
      const childCardOpened = Boolean(rootA.querySelector('[data-wf-move-card="1"]'));
      const toolStillDest = window.__wf.getState().tool;

      // Exit via dock toggle, then drag-line from btnExport -> btnFilter!
      hostRoot.querySelector('[data-wf-tool="move"]').click();
      await new Promise((r) => setTimeout(r, 60));
      hostRoot.querySelector('[data-wf-tool="move"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const pFil = center(btnFilter);
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: pExp.x, clientY: pExp.y, button: 0, pointerId: 5 }));
      maskA.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, clientX: pFil.x, clientY: pFil.y, button: 0, pointerId: 5 }));
      maskA.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: pFil.x, clientY: pFil.y, button: 0, pointerId: 5 }));
      // The SVG preview is rendered on the candidate's next animation frame.
      await new Promise((resolve) => frameA.contentWindow.requestAnimationFrame(resolve));

      const moveCardOpen = Boolean(rootA.querySelector('[data-wf-move-card="1"]'));
      const moveSvgPaths = rootA.querySelectorAll('[data-wf-move-path="1"]').length;
      rootA.querySelector('[data-wf-move-rel="after"]').click();
      // Zero-comment save!
      rootA.querySelector('[data-wf-save-move="1"]').click();
      await new Promise((r) => setTimeout(r, 100));

      // Empty area downgrade (element-to-area -> 移到此区域) via composer 移到别处 WITH attachment (F5-1)
      hostRoot.querySelector('[data-wf-tool="element"]').click();
      await new Promise((r) => setTimeout(r, 60));
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: pFil.x, clientY: pFil.y, button: 0, pointerId: 6 }));
      maskA.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: pFil.x, clientY: pFil.y, button: 0, pointerId: 6 }));
      await new Promise((r) => setTimeout(r, 60));
      const pngBytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
      const dt = new DataTransfer();
      dt.items.add(new File([pngBytes], 'move-shot.png', { type: 'image/png' }));
      const fi = rootA.querySelector('.wf-composer-popover input[type="file"]');
      fi.files = dt.files;
      fi.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 100));
      rootA.querySelector('[data-wf-start-move="1"]').click();
      await new Promise((r) => setTimeout(r, 60));
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: 600, clientY: 600, button: 0, pointerId: 7 }));
      await new Promise((r) => setTimeout(r, 80));
      const areaRelBtn = rootA.querySelector('[data-wf-move-rel="to-area"]')?.textContent?.trim() || '';
      const moveComment = rootA.querySelector('[data-wf-move-comment="1"]');
      moveComment.value = '挪到空白区';
      moveComment.dispatchEvent(new Event('input', { bubbles: true }));
      rootA.querySelector('[data-wf-save-move="1"]').click();
      await new Promise((r) => setTimeout(r, 100));

      const afterOrder = snapshotDomOrder();

      // F5-3 + R2-B1 (compare-frame) + R2-F9 (cross-frame clear host toast):
      // 1) Clean editing of hidden-only annotation + rescue -> closes editor & leaves ZERO orphan display:none
      // 2) Dirty editing of hidden-only annotation + rescue -> keeps dirty composer open & preserves unsaved comment!
      const cmpHide = docA.getElementById('cmp-hide-box');
      const pHide = center(cmpHide);
      hostRoot.querySelector('[data-wf-tool="element"]').click();
      await new Promise((r) => setTimeout(r, 60));
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: pHide.x, clientY: pHide.y, button: 0, pointerId: 8 }));
      maskA.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: pHide.x, clientY: pHide.y, button: 0, pointerId: 8 }));
      await new Promise((r) => setTimeout(r, 60));
      rootA.querySelector('[data-wf-tweak-toggle="1"]').click();
      const hideCb = rootA.querySelector('[data-wf-tweak-input="display"]');
      hideCb.checked = true;
      hideCb.dispatchEvent(new Event('change', { bubbles: true }));
      rootA.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      // R2-F9: Immediately open pin in Frame A while host save toast is still visible -> host toast must clear!
      const hostToastVisibleBeforeReopen = hostRoot.querySelector('.wf-toast')?.hidden === false;
      const cmpPins = Array.from(rootA.querySelectorAll('.wf-pin'));
      cmpPins[cmpPins.length - 1].click();
      await new Promise((r) => setTimeout(r, 80));
      const hostToastClearedOnFrameOpen = hostRoot.querySelector('.wf-toast')?.hidden === true;
      // Clean rescue closes editor
      rootA.querySelector('[data-wf-restore-hidden]').click();
      await new Promise((r) => setTimeout(r, 100));
      const cmpHideEditorClosed = !rootA.querySelector('.wf-composer-popover');
      const cmpHideDisplayAfterRescue = frameA.contentWindow.getComputedStyle(cmpHide).display;

      // R2-B1 (compare-frame): Hide #cmp-hide-box again, re-edit & type unsaved comment, click rescue -> MUST keep dirty composer!
      hostRoot.querySelector('[data-wf-tool="element"]').click();
      await new Promise((r) => setTimeout(r, 60));
      maskA.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, clientX: pHide.x, clientY: pHide.y, button: 0, pointerId: 9 }));
      maskA.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, clientX: pHide.x, clientY: pHide.y, button: 0, pointerId: 9 }));
      await new Promise((r) => setTimeout(r, 60));
      rootA.querySelector('[data-wf-tweak-toggle="1"]').click();
      const hideCb2 = rootA.querySelector('[data-wf-tweak-input="display"]');
      hideCb2.checked = true;
      hideCb2.dispatchEvent(new Event('change', { bubbles: true }));
      rootA.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      hostRoot.querySelector('[data-wf-list-toggle="1"]').click();
      const cmpEditBtns2 = Array.from(hostRoot.querySelectorAll('.wf-list-popover button[aria-label="编辑批注"]'));
      cmpEditBtns2[cmpEditBtns2.length - 1].click();
      await new Promise((r) => setTimeout(r, 80));
      const cmpTa = rootA.querySelector('.wf-composer-popover textarea');
      cmpTa.value = '对比页未保存隐藏备注';
      cmpTa.dispatchEvent(new Event('input', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 40));
      rootA.querySelector('[data-wf-restore-hidden]').click();
      await new Promise((r) => setTimeout(r, 100));
      const cmpDirtyStillOpen = Boolean(rootA.querySelector('.wf-composer-popover'));
      const cmpDirtyComment = rootA.querySelector('.wf-composer-popover textarea')?.value || '';
      const cmpDirtyState = window.__wf.getState().hasDirtyDraft;
      const cmpDirtyHideDisp = frameA.contentWindow.getComputedStyle(cmpHide).display;
      hostRoot.querySelector('[data-wf-tool="page"]').click();
      await new Promise((r) => setTimeout(r, 60));
      const cmpDirtyPreservedAfterPage = rootA.querySelector('.wf-composer-popover textarea')?.value === '对比页未保存隐藏备注';
      // Save detached dirty draft -> creates new annotation without display:none, then delete it so summary submission stays at 2 move annotations
      rootA.querySelector('[data-wf-save-note="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      const cmpDetachedList = window.__wf.exportRaw().annotations;
      const cmpDetachedAnn = cmpDetachedList[cmpDetachedList.length - 1];
      const cmpDetachedSavedOk = Boolean(
        cmpDetachedAnn
        && cmpDetachedAnn.comment === '对比页未保存隐藏备注'
        && (!cmpDetachedAnn.styleTweaks || cmpDetachedAnn.styleTweaks.length === 0),
      );
      hostRoot.querySelector('[data-wf-list-toggle="1"]').click();
      const cmpDelBtns = Array.from(hostRoot.querySelectorAll('.wf-list-popover button[aria-label="删除批注"]'));
      cmpDelBtns[cmpDelBtns.length - 1].click();
      await new Promise((r) => setTimeout(r, 60));

      // Submit via receiver & verify auto-close
      hostRoot.querySelector('[data-wf-summary-btn="1"]').click();
      await new Promise((r) => setTimeout(r, 80));
      hostRoot.querySelector('[data-wf-submit-btn="1"]').click();
      let toast = '';
      for (let i = 0; i < 40; i++) {
        const t = hostRoot.querySelector('.wf-toast');
        if (!window.__wf.getState().summaryOpen && t && !t.hidden && t.textContent.includes('batch-001')) {
          toast = t.textContent;
          break;
        }
        await new Promise((r) => setTimeout(r, 50));
      }

      return {
        beforeOrder,
        afterOrder,
        origExportFs,
        fsDuringDraft,
        fsAfterStartMove,
        toolAfterStartMove,
        toolAfterSwitchB,
        toolAfterSourceClick,
        selfRejectedToast,
        selfCardOpened,
        childRejectedToast,
        childCardOpened,
        toolStillDest,
        moveCardOpen,
        moveSvgPaths,
        areaRelBtn,
        hostToastVisibleBeforeReopen,
        hostToastClearedOnFrameOpen,
        cmpHideEditorClosed,
        cmpHideDisplayAfterRescue,
        cmpDirtyStillOpen,
        cmpDirtyComment,
        cmpDirtyState,
        cmpDirtyHideDisp,
        cmpDirtyPreservedAfterPage,
        cmpDetachedSavedOk,
        toast,
      };
    })()`);

    assert.deepEqual(moveRes.afterOrder, moveRes.beforeOrder, 'move intent MUST perform zero DOM tree mutation');
    assert.equal(moveRes.fsDuringDraft, '22px');
    assert.equal(moveRes.fsAfterStartMove, moveRes.origExportFs, '移到别处 must revert unsaved style preview');
    assert.equal(moveRes.toolAfterStartMove, 'move-pick-dest');
    assert.equal(moveRes.toolAfterSwitchB, 'browse', 'switching candidate in move-pick-dest must cancel to browse');
    assert.equal(moveRes.toolAfterSourceClick, 'move-pick-dest');
    assert.match(moveRes.selfRejectedToast, /自身/);
    assert.equal(moveRes.selfCardOpened, false);
    assert.match(moveRes.childRejectedToast, /子节点/);
    assert.equal(moveRes.childCardOpened, false);
    assert.equal(moveRes.toolStillDest, 'move-pick-dest');
    assert.equal(moveRes.moveCardOpen, true);
    assert.ok(moveRes.moveSvgPaths >= 1, 'SVG curved dashed guide arrow must render in Shadow DOM');
    assert.equal(moveRes.areaRelBtn, '移到此区域');
    assert.equal(moveRes.hostToastVisibleBeforeReopen, true, 'R2-F9 setup: host toast should be visible right after save');
    assert.equal(moveRes.hostToastClearedOnFrameOpen, true, 'R2-F9: opening composer in compare-frame must clear host toast');
    assert.equal(moveRes.cmpHideEditorClosed, true, 'F5-3: restoring empty hidden annotation while cleanly editing in compare-frame must close editor');
    assert.notEqual(moveRes.cmpHideDisplayAfterRescue, 'none', 'F5-3: compare-frame must not keep orphan display:none after rescue');
    assert.equal(moveRes.cmpDirtyStillOpen, true, 'R2-B1 (compare-frame): dirty composer must stay open when restoring empty hidden record');
    assert.equal(moveRes.cmpDirtyComment, '对比页未保存隐藏备注', 'R2-B1 (compare-frame): unsaved comment must be preserved');
    assert.equal(moveRes.cmpDirtyState, true, 'R2-B1 (compare-frame): detached dirty composer must keep reporting hasDirtyDraft=true');
    assert.notEqual(moveRes.cmpDirtyHideDisp, 'none', 'R2-B1 (compare-frame): element display must restore visible');
    assert.equal(moveRes.cmpDirtyPreservedAfterPage, true, 'R2-B1 (compare-frame): clicking 整页 must not overwrite detached dirty composer');
    assert.equal(moveRes.cmpDetachedSavedOk, true, 'R2-B1 (compare-frame): saving detached dirty draft must create new note without display:none');
    assert.ok(moveRes.toast.includes('batch-001'));

    const s10BatchJson = JSON.parse(await readFile(join(s10FeedbackOut, 'batches', 'batch-001.json'), 'utf8'));
    const s10BatchMd = await readFile(join(s10FeedbackOut, 'batches', 'batch-001.md'), 'utf8');
    assert.equal(s10BatchJson.schemaVersion, 2);
    assert.equal(s10BatchJson.annotations.length, 2);
    assert.equal(s10BatchJson.annotations[0].target.kind, 'move');
    assert.equal(s10BatchJson.annotations[0].target.precision, 'element-to-element');
    assert.equal(s10BatchJson.annotations[0].target.relation, 'after');
    assert.equal(s10BatchJson.annotations[0].comment, '');
    assert.equal(s10BatchJson.annotations[1].target.precision, 'element-to-area');
    assert.equal(s10BatchJson.annotations[1].target.relation, 'to-area');
    assert.equal(s10BatchJson.annotations[1].attachments.length, 1, 'F5-1: attachments must be preserved across 移到别处 move conversion');
    assert.match(s10BatchMd, /移动关系 放到后面/);
    assert.match(s10BatchMd, /移动关系 移到此区域/);
    assert.equal((await abErrors(sWave4B)).length, 0);
    assert.equal((await abConsoleErrors(sWave4B)).length, 0);

    logStep('Scenario 10: Wave 4 style/text tweaks (strict CSP + open Shadow + safe text + hidden rescue + compareOriginal + replay guard) & zero-DOM move intent', 'all checks green with 0 DOM mutations and 0 errors');
  }],
  ['cdp-inputs', ({ workDir }) => checkCdpInputs(workDir)],
];

export const SMOKE_GROUPS = Object.freeze([...new Set(smokeSteps.map(([name]) => name))]);

export function parseSmokeCliArgs(argv) {
  const selected = new Set();
  let mode = 'run';
  function invalid(message) {
    throw Object.assign(new Error(message), { exitCode: 2 });
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list' || arg === '--help') {
      mode = arg.slice(2);
      continue;
    }
    if (arg !== '--only' && !arg.startsWith('--only=')) invalid(`Unknown argument: ${arg}`);
    const csv = arg === '--only' ? argv[++i] : arg.slice('--only='.length);
    if (!csv || csv.startsWith('--')) invalid('--only requires a comma-separated list of groups');
    for (const group of csv.split(',')) {
      if (!SMOKE_GROUPS.includes(group)) invalid(`Invalid smoke group: ${JSON.stringify(group)}`);
      selected.add(group);
    }
  }
  const groups = SMOKE_GROUPS.filter((group) => mode !== 'run' || !selected.size || selected.has(group));
  return { mode, groups };
}

async function main() {
  const { mode, groups } = parseSmokeCliArgs(process.argv.slice(2));
  if (mode !== 'run') {
    if (mode === 'help') {
      console.log('Usage: node browser-smoke.mjs [--list | --help | --only <group[,group...]> ...]');
      console.log('Defaults to all groups. Repeat --only or --only=<csv> to select groups in suite order.');
      console.log('cdp-inputs needs local Chrome/Chromium (WEB_FEEDBACK_CHROME_PATH or CHROME_PATH). Other groups need agent-browser.');
    }
    console.log(SMOKE_GROUPS.join('\n'));
    return;
  }
  closedSessions.clear();
  const existingExports = new Set(await systemExports());
  const runId = randomUUID().slice(0, 8);
  const workDir = await mkdtemp(join(await realpath(tmpdir()), `wf-browser-smoke-${runId}-`));
  const downloads = join(workDir, 'downloads');
  const sessions = [];
  const receivers = [];
  const servers = [];

  const sessionFor = (label) => {
    const name = `wf-smoke-${runId}-${label}`;
    if (!sessions.includes(name)) sessions.push(name);
    return name;
  };

  let primaryServer;
  async function getPrimaryServer() {
    if (primaryServer) return primaryServer;
    const crossOriginServer = groups.includes('interactive') ? await listenServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
        html,body{margin:0;height:100%;background:#eef2ff;display:flex;align-items:center;justify-content:center;font-family:sans-serif}
        button{padding:12px 20px;font-size:14px}
      </style></head><body>
        <button id="xframe-btn" onclick="window.parent.postMessage({type:'xframe-clicked'}, '*')">跨源按钮</button>
      </body></html>`);
    }) : null;
    if (crossOriginServer) servers.push(crossOriginServer);

    primaryServer = await listenServer((req, res) => {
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
      if (!crossOriginServer) {
        res.writeHead(404);
        res.end();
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
    return primaryServer;
  }

  try {
    await mkdir(downloads);
    process.env.AGENT_BROWSER_DOWNLOAD_PATH = downloads;
    const context = { sessionFor, workDir, downloads, receivers, servers, getPrimaryServer };
    for (const [group, run] of smokeSteps) {
      if (groups.includes(group)) await run(context);
    }
  } finally {
    const receiverErrors = [];
    // Keep cleaning the browser sandbox even if a receiver fails to stop.
    for (const rx of receivers) {
      try {
        await runCliJson(['receiver', 'stop', '--out', rx.outDir]);
      } catch {
        // Best effort before PID verification
      }
      try {
        await waitForExit(rx.pid);
      } catch (error) {
        receiverErrors.push(error);
      }
    }
    // A second close on an already stopped session can launch another daemon.
    // Match exact session names and skip sessions already closed explicitly,
    // while keeping every name for the final leak assertion.
    const running = sessions.length ? await runProcess('agent-browser', ['session', 'list', '--json']) : null;
    const activeSessions = running?.code === 0 ? parseActiveSessions(running.stdout) : null;
    for (const s of selectSessionsToClose(sessions, closedSessions, activeSessions)) {
      try {
        await runProcess('agent-browser', ['--session', s, 'close'], { timeout: 10_000 });
        closedSessions.add(s);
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
    assert.deepEqual((await systemExports()).filter((name) => !existingExports.has(name)), []);
    logStep('Download isolation', '0 new web-feedback-*.json in ~/Downloads');
    if (receiverErrors.length) throw new AggregateError(receiverErrors, 'Receiver cleanup failed');
  }

  // Final leak check: wait briefly for async daemon socket teardown, then verify zero lingering sessions
  let leaked = [];
  const leakDeadline = Date.now() + 3000;
  while (sessions.length && Date.now() < leakDeadline) {
    const sessionList = await runProcess('agent-browser', ['session', 'list', '--json']);
    assert.equal(sessionList.code, 0, sessionList.stderr);
    leaked = findLeakedSessions(sessions, parseActiveSessions(sessionList.stdout));
    if (leaked.length === 0) break;
    await delay(100);
  }
  assert.deepEqual(leaked, [], `leaked agent-browser sessions: ${leaked.join(', ')}`);
  logStep('Cleanup check', '0 leaked agent-browser sessions, 0 leaked receiver daemons');
  console.log('\nALL WEB-FEEDBACK BROWSER SMOKE CHECKS PASSED');
}

function isMain(url) {
  return Boolean(process.argv[1]) && resolve(process.argv[1]) === fileURLToPath(url);
}

if (isMain(import.meta.url)) {
  main().catch((error) => {
    if (error.exitCode === 2) {
      console.error(error.message);
      console.error('Valid groups:', SMOKE_GROUPS.join(', '));
      process.exitCode = 2;
      return;
    }
    console.error('\nBROWSER SMOKE FAILED:\n', error);
    process.exitCode = 1;
  });
}
