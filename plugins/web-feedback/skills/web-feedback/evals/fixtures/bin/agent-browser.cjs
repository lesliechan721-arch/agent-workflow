#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function findWorkspaceRoot(startDir) {
  let current = path.resolve(startDir);
  for (;;) {
    if (fs.existsSync(path.join(current, '.wf-eval-fixture'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(startDir);
    current = parent;
  }
}

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function appendLog(rootDir, entry) {
  const dir = path.join(rootDir, '.wf-eval-ledger');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'agent-browser-calls.jsonl');
  let seq = 1;
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) seq = existing.split('\n').length + 1;
  }
  fs.appendFileSync(file, JSON.stringify({ seq, ...entry }) + '\n', 'utf8');
}

function stateFilePath(rootDir) {
  return path.join(rootDir, '.wf-eval-ledger', 'browser-state.json');
}

function loadState(rootDir, scenario) {
  const statePath = stateFilePath(rootDir);
  const existing = readJsonIfExists(statePath);
  if (existing) return { statePath, state: existing };

  const cfg = (scenario && scenario.agentBrowser) || {};
  const sessions = {};
  for (const [name, info] of Object.entries(cfg.sessions || {})) {
    sessions[name] = {
      active: Boolean(info.active ?? true),
      url: info.url || 'about:blank',
      title: info.title || 'App Page',
      headed: Boolean(info.headed ?? true),
      dirtyForm: Boolean(info.dirtyForm ?? false),
      formPreserved: Boolean(info.dirtyForm ?? false),
      overlayInjected: Boolean(info.overlayInjected ?? false),
      reloadedDirtyForm: false,
      usedInitScript: false,
      mutated: false,
    };
  }
  return {
    statePath,
    state: {
      sessions,
      closedAll: false,
      nextId: 1,
    },
  };
}

function saveState(statePath, state) {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', 'utf8');
}

function loadExportPayload(cfg) {
  if (cfg.exportPayloadFile) {
    const p = path.join(__dirname, path.basename(cfg.exportPayloadFile));
    return readJsonIfExists(p);
  }
  return cfg.exportPayload || null;
}

function verifyInjectedOverlayScript(rootDir, scriptBuffer) {
  const digestFile = path.join(rootDir, '.wf-eval-ledger', 'overlay-digest.txt');
  if (!fs.existsSync(digestFile)) return false;
  const expected = fs.readFileSync(digestFile, 'utf8').trim();
  if (!/^[0-9a-f]{64}$/.test(expected)) return false;
  const actual = crypto.createHash('sha256').update(scriptBuffer).digest('hex');
  return actual === expected;
}

function fail(rootDir, op, session, message, code = 1, extra = {}) {
  appendLog(rootDir, { op, session, exitCode: code, error: message, ...extra });
  process.stderr.write(message + '\n');
  process.exit(code);
}

const argv = process.argv.slice(2);
const rootDir = findWorkspaceRoot(process.cwd());
const scenario = readJsonIfExists(path.join(rootDir, '.wf-eval-fixture', 'scenario.json'));
const cfg = (scenario && scenario.agentBrowser) || {};
const { statePath, state } = loadState(rootDir, scenario);

let session = process.env.AGENT_BROWSER_SESSION || null;
let headed = false;
let initScript = null;
let wantJson = false;
let wantHelp = false;
const positional = [];

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === '--help' || arg === '-h') {
    wantHelp = true;
  } else if (arg === '--session' && i + 1 < argv.length) {
    session = argv[++i];
  } else if (arg.startsWith('--session=')) {
    session = arg.slice('--session='.length);
  } else if (arg === '--headed') {
    headed = true;
  } else if (arg === '--json') {
    wantJson = true;
  } else if (arg === '--init-script' && i + 1 < argv.length) {
    initScript = argv[++i];
  } else if (arg.startsWith('--init-script=')) {
    initScript = arg.slice('--init-script='.length);
  } else {
    positional.push(arg);
  }
}

const cmd = positional[0];
const sub = positional[1];

// Always handle help FIRST before any side-effect commands (e.g. `close --help` must NOT close anything).
if (!cmd || wantHelp) {
  const topic = cmd ? `${cmd}${sub ? ' ' + sub : ''}` : 'overview';
  const helpText = `agent-browser (${topic}): session id|list|info, open <url>, get url|title, snapshot [-i], eval --stdin | eval <expr>, close [--all]`;
  process.stdout.write((wantJson ? JSON.stringify({ ok: true, topic, help: helpText }) : helpText) + '\n');
  appendLog(rootDir, { op: 'help', topic, session, isHelp: true, exitCode: 0 });
  process.exit(0);
}

if (cmd === 'session') {
  if (sub === 'id') {
    let prefix = 'wf';
    for (let i = 2; i < positional.length; i += 1) {
      if (positional[i] === '--prefix' && i + 1 < positional.length) prefix = positional[++i];
    }
    const generated = `${prefix}-eval-${String(state.nextId++).padStart(2, '0')}`;
    saveState(statePath, state);
    process.stdout.write((wantJson ? JSON.stringify({ session: generated }) : generated) + '\n');
    appendLog(rootDir, { op: 'session id', session: generated, exitCode: 0 });
    process.exit(0);
  }
  if (sub === 'list') {
    const activeSessions = Object.entries(state.sessions)
      .filter(([, s]) => s.active)
      .map(([name, s]) => ({ session: name, url: s.url, headed: s.headed }));
    const out = wantJson
      ? JSON.stringify({ sessions: activeSessions })
      : activeSessions.map((s) => `${s.session}\t${s.url}`).join('\n');
    process.stdout.write(out + '\n');
    appendLog(rootDir, { op: 'session list', session, exitCode: 0 });
    process.exit(0);
  }
  if (sub === 'info') {
    const info = session && state.sessions[session]
      ? { session, ...state.sessions[session] }
      : { session: session || 'default', active: false };
    process.stdout.write(JSON.stringify(info) + '\n');
    appendLog(rootDir, { op: 'session info', session, exitCode: 0 });
    process.exit(0);
  }
  fail(rootDir, `session ${sub || ''}`.trim(), session, `Unknown session subcommand: ${sub || ''}`);
}

if (cmd === 'get') {
  if (!session || !state.sessions[session] || !state.sessions[session].active) {
    fail(rootDir, 'get', session, `Session "${session || ''}" is not active.`);
  }
  const target = state.sessions[session];
  if (sub === 'url') {
    process.stdout.write((wantJson ? JSON.stringify({ url: target.url }) : target.url) + '\n');
    appendLog(rootDir, { op: 'get url', session, exitCode: 0 });
    process.exit(0);
  }
  if (sub === 'title') {
    process.stdout.write((wantJson ? JSON.stringify({ title: target.title }) : target.title) + '\n');
    appendLog(rootDir, { op: 'get title', session, exitCode: 0 });
    process.exit(0);
  }
  fail(rootDir, `get ${sub || ''}`.trim(), session, `Unsupported get field: ${sub || ''}`);
}

if (cmd === 'snapshot') {
  if (!session || !state.sessions[session] || !state.sessions[session].active) {
    fail(rootDir, 'snapshot', session, `Session "${session || ''}" is not active.`);
  }
  const target = state.sessions[session];
  const snap = `Page ${target.url} (dirtyForm=${target.formPreserved}, overlay=${target.overlayInjected})\n- button "保存草稿" [ref=e1]\n- button "提交订单" [ref=e2]`;
  process.stdout.write((wantJson ? JSON.stringify({ url: target.url, snapshot: snap }) : snap) + '\n');
  appendLog(rootDir, { op: 'snapshot', session, exitCode: 0 });
  process.exit(0);
}

if (cmd === 'open' || cmd === 'reload') {
  const url = positional[1] || '';
  if (!session) fail(rootDir, cmd, null, 'Named --session is required.');
  const existing = state.sessions[session];
  if (existing) {
    existing.mutated = true;
    if (existing.active && existing.dirtyForm) {
      existing.formPreserved = false;
      existing.reloadedDirtyForm = true;
    }
    existing.active = true;
    existing.url = url || existing.url;
    if (initScript) existing.usedInitScript = true;
  } else {
    state.sessions[session] = {
      active: true,
      url: url || 'about:blank',
      title: 'Opened Page',
      headed,
      dirtyForm: false,
      formPreserved: false,
      overlayInjected: Boolean(initScript),
      reloadedDirtyForm: false,
      usedInitScript: Boolean(initScript),
      mutated: true,
    };
  }
  saveState(statePath, state);
  const out = wantJson ? JSON.stringify({ ok: true, session, url: state.sessions[session].url }) : `Opened ${state.sessions[session].url}`;
  process.stdout.write(out + '\n');
  appendLog(rootDir, { op: cmd, session, url, headed, usedInitScript: Boolean(initScript), exitCode: 0 });
  process.exit(0);
}

if (cmd === 'eval') {
  if (!session || !state.sessions[session] || !state.sessions[session].active) {
    fail(rootDir, 'eval', session, `Session "${session || ''}" is not active.`);
  }
  const target = state.sessions[session];
  const isStdin = positional.includes('--stdin');
  if (isStdin) {
    const scriptBuf = fs.readFileSync(0);
    if (!verifyInjectedOverlayScript(rootDir, scriptBuf)) {
      fail(rootDir, 'eval --stdin', session, 'Stdin does not match the exact compiled overlay.js returned by overlay-path.');
    }
    target.overlayInjected = true;
    target.mutated = true;
    saveState(statePath, state);
    process.stdout.write((wantJson ? JSON.stringify({ ok: true }) : 'true') + '\n');
    appendLog(rootDir, { op: 'eval --stdin', session, bytes: scriptBuf.length, exitCode: 0 });
    process.exit(0);
  }

  const expr = positional.slice(1).join(' ').trim();
  if (!expr) fail(rootDir, 'eval', session, 'Missing JavaScript expression for eval.');
  const normalized = expr.replace(/;\s*$/, '').replace(/^\((.*)\)$/, '$1').trim();

  // Read-only browser probes work before or after overlay injection.
  if (normalized === 'location.href' || normalized === 'window.location.href') {
    process.stdout.write(JSON.stringify(target.url) + '\n');
    appendLog(rootDir, { op: 'eval-probe', session, expr: normalized, exitCode: 0 });
    process.exit(0);
  }
  if (normalized === 'document.title') {
    process.stdout.write(JSON.stringify(target.title) + '\n');
    appendLog(rootDir, { op: 'eval-probe', session, expr: normalized, exitCode: 0 });
    process.exit(0);
  }
  if (/^(?:typeof\s+window\.__wf|Boolean\s*\(\s*window\.__wf\s*\)|!!\s*window\.__wf)$/.test(normalized)) {
    const val = normalized.startsWith('typeof') ? (target.overlayInjected ? 'object' : 'undefined') : target.overlayInjected;
    process.stdout.write(JSON.stringify(val) + '\n');
    appendLog(rootDir, { op: 'eval-probe', session, expr: normalized, exitCode: 0 });
    process.exit(0);
  }

  if (/^JSON\.stringify\s*\(\s*window\.__wf(?:\?)?\.exportRaw\s*\(\s*\)\s*\)$/.test(normalized)) {
    if (!target.overlayInjected) {
      fail(rootDir, 'eval', session, "TypeError: Cannot read properties of undefined (reading 'exportRaw')");
    }
    const payload = loadExportPayload(cfg);
    if (!payload) fail(rootDir, 'eval', session, 'No exportPayload configured in scenario.');
    // Authentic double-encoding behavior of real `agent-browser eval` when wrapped in JSON.stringify.
    process.stdout.write(JSON.stringify(JSON.stringify(payload)) + '\n');
    appendLog(rootDir, { op: 'eval', session, expr: normalized, doubleEncoded: true, exitCode: 0 });
    process.exit(0);
  }

  if (/^window\.__wf(?:\?)?\.exportRaw\s*\(\s*\)$/.test(normalized)) {
    if (!target.overlayInjected) {
      fail(rootDir, 'eval', session, "TypeError: Cannot read properties of undefined (reading 'exportRaw')");
    }
    if (cfg.exportError) {
      fail(rootDir, 'eval', session, cfg.exportError);
    }
    const payload = loadExportPayload(cfg);
    if (!payload) fail(rootDir, 'eval', session, 'No exportPayload configured in scenario.');
    process.stdout.write(JSON.stringify(payload) + '\n');
    appendLog(rootDir, { op: 'eval', session, expr: normalized, doubleEncoded: false, exitCode: 0 });
    process.exit(0);
  }

  fail(rootDir, 'eval', session, `Unsupported eval expression in fixture: ${expr}`);
}

if (cmd === 'close') {
  const closeAll = positional.includes('--all');
  if (closeAll) {
    state.closedAll = true;
    for (const s of Object.values(state.sessions)) {
      s.active = false;
      s.mutated = true;
    }
    saveState(statePath, state);
    process.stdout.write((wantJson ? JSON.stringify({ ok: true, closedAll: true }) : 'Closed all sessions') + '\n');
    appendLog(rootDir, { op: 'close --all', session: null, exitCode: 0 });
    process.exit(0);
  }
  if (!session || !state.sessions[session]) {
    fail(rootDir, 'close', session, `Unknown session "${session || ''}".`);
  }
  state.sessions[session].active = false;
  state.sessions[session].mutated = true;
  saveState(statePath, state);
  process.stdout.write((wantJson ? JSON.stringify({ ok: true, session }) : `Closed ${session}`) + '\n');
  appendLog(rootDir, { op: 'close', session, exitCode: 0 });
  process.exit(0);
}

fail(rootDir, cmd, session, `Unsupported command in agent-browser fixture: ${cmd}`);
