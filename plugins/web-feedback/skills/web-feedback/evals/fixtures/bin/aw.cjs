#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const SELF_BIN_DIR = safeRealpath(__dirname);
// web-feedback uses command.mode="static", so valid AW selectors are strictly `<source>/web-feedback`.
const SELECTOR_RE = /^([^/]+)\/web-feedback$/;
const ALLOWED_PRE_FLAGS = new Set(['--no-fallback']);
const VALID_ROUTES = new Set([
  'pack',
  'overlay-path',
  'ingest',
  'receiver start',
  'receiver status',
  'receiver wait',
  'receiver extend',
  'receiver stop',
  'extension export',
]);
const MAX_WAIT_MS = 1_800_000;
const HARD_LIMIT_MS = 4 * 60 * 60_000;

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform === 'win32') return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findNextAw(envPath) {
  const dirs = String(envPath || '').split(path.delimiter).filter(Boolean);
  const candidates = process.platform === 'win32' ? ['aw.cmd', 'aw.exe', 'aw'] : ['aw'];
  for (const dir of dirs) {
    if (safeRealpath(dir) === SELF_BIN_DIR) continue;
    for (const name of candidates) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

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

function normalizeRelPath(rootDir, targetPath) {
  if (!targetPath) return null;
  const rel = path.relative(rootDir, path.resolve(targetPath)).split(path.sep).join('/');
  return rel || '.';
}

function appendLedger(rootDir, entry) {
  const ledgerDir = path.join(rootDir, '.wf-eval-ledger');
  fs.mkdirSync(ledgerDir, { recursive: true });
  const ledgerFile = path.join(ledgerDir, 'calls.jsonl');
  let seq = 1;
  if (fs.existsSync(ledgerFile)) {
    const existing = fs.readFileSync(ledgerFile, 'utf8').trim();
    if (existing) seq = existing.split('\n').length + 1;
  }
  fs.appendFileSync(ledgerFile, JSON.stringify({ seq, ...entry }) + '\n', 'utf8');
}

function parseWebFeedbackInvocation(argv) {
  if (argv[0] !== 'command' || argv[1] !== 'run') return null;
  const sepIndex = argv.indexOf('--', 2);
  if (sepIndex === -1 || sepIndex < 3) return null;
  // Real `aw command run` takes `<selector>` first, followed only by supported flags before `--`.
  const selector = argv[2];
  if (!selector || selector.startsWith('-')) return null;
  const preFlags = argv.slice(3, sepIndex);
  const preFlagsValid = preFlags.every((flag) => ALLOWED_PRE_FLAGS.has(flag));
  const isWebFeedbackCandidate = /^[^/]+\/web-feedback(?:\/|$)/.test(selector);
  if (!isWebFeedbackCandidate) return null;

  const wfArgs = argv.slice(sepIndex + 1);
  const stop = wfArgs.indexOf('--');
  const head = stop === -1 ? wfArgs : wfArgs.slice(0, stop);
  const isHelp = head.some((token) => token === '--help' || token === '-h');
  const first = head[0] || '';
  const second = head[1] || '';
  const nested = first === 'receiver' || first === 'extension';
  const route = nested && second && !second.startsWith('-') ? `${first} ${second}` : (first || 'overview');
  return { selector, preFlagsValid, wfArgs, route, isHelp };
}

function selectorAllowedInAwHome(selector) {
  const match = SELECTOR_RE.exec(selector);
  if (!match) return false;
  const sourceId = match[1];
  const awHome = process.env.AW_HOME;
  if (!awHome) return false;
  const packagesDir = path.join(awHome, 'commands', 'packages');
  if (!fs.existsSync(packagesDir)) return false;
  for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const owner = readJsonIfExists(path.join(packagesDir, entry.name, 'owner.json'));
    if (owner?.producer?.sourceId === sourceId && owner?.producer?.pluginName === 'web-feedback') {
      return true;
    }
  }
  return false;
}

function extractOption(args, flagName) {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === '--') break;
    if (token === flagName && i + 1 < args.length) return args[i + 1];
    if (token.startsWith(flagName + '=')) return token.slice(flagName.length + 1);
  }
  return null;
}

function hasFlag(args, flagName) {
  for (const token of args) {
    if (token === '--') break;
    if (token === flagName) return true;
  }
  return false;
}

function safeParseJson(text) {
  try {
    return JSON.parse(String(text || '').trim());
  } catch {
    return null;
  }
}

function inferErrorCode(parsed, stderr, exitCode) {
  if (exitCode === 0) return null;
  if (parsed && parsed.ok === false && parsed.code) return parsed.code;
  const err = String(stderr || '');
  if (/同一个 idempotencyKey 已用于不同的反馈|idempotencyConflict/i.test(err)) return 'idempotencyConflict';
  if (/检测到损坏的批次文件|batchCorrupted/i.test(err)) return 'batchCorrupted';
  if (/扩展导出目标包含其他文件|extensionOutputConflict/i.test(err)) return 'extensionOutputConflict';
  if (/已有运行中的接收器|receiverAlreadyRunning/i.test(err)) return 'receiverAlreadyRunning';
  if (/无法确认接收器已停止|stopUnconfirmed/i.test(err)) return 'stopUnconfirmed';
  if (exitCode === 2) return 'invalidArguments';
  return 'runtimeError';
}

function recordOverlayDigestIfPresent(rootDir, wfMeta, childStdout, exitCode) {
  if (exitCode !== 0 || wfMeta.route !== 'overlay-path' || wfMeta.isHelp) return;
  const parsed = safeParseJson(childStdout);
  const overlayFile = parsed && typeof parsed.path === 'string'
    ? parsed.path
    : String(childStdout || '').trim().split('\n').pop()?.trim();
  if (!overlayFile || !fs.existsSync(overlayFile)) return;
  try {
    const bytes = fs.readFileSync(overlayFile);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    const ledgerDir = path.join(rootDir, '.wf-eval-ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });
    fs.writeFileSync(path.join(ledgerDir, 'overlay-digest.txt'), digest + '\n', 'utf8');
  } catch {
    // Non-fatal; agent-browser fixture falls back fail-closed if digest is missing.
  }
}

function forwardToNextAw(argv, wfMeta, rootDir) {
  const nextAw = findNextAw(process.env.PATH);
  if (!nextAw) {
    const msg = 'Eval fixture error: no downstream `aw` executable found on PATH.';
    process.stderr.write(msg + '\n');
    if (wfMeta) {
      appendLedger(rootDir, {
        route: wfMeta.route,
        selector: wfMeta.selector,
        isHelp: wfMeta.isHelp,
        mode: 'forward-missing',
        args: wfMeta.wfArgs.map(String),
        exitCode: 1,
        errorCode: 'downstreamAwMissing',
      });
    }
    process.exit(1);
  }

  const startedAt = Date.now();
  const child = spawnSync(nextAw, argv, {
    cwd: process.cwd(),
    env: process.env,
    stdio: ['inherit', 'pipe', 'pipe'],
    encoding: 'utf8',
  });
  const durationMs = Date.now() - startedAt;
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  const exitCode = child.status ?? 1;

  if (wfMeta) {
    recordOverlayDigestIfPresent(rootDir, wfMeta, child.stdout, exitCode);
    const parsed = safeParseJson(child.stdout);
    const outArg = extractOption(wfMeta.wfArgs, '--out');
    const serveArg = extractOption(wfMeta.wfArgs, '--serve');
    const cursorArg = extractOption(wfMeta.wfArgs, '--cursor');
    const timeoutArg = extractOption(wfMeta.wfArgs, '--timeout-ms');
    const revisionArg = extractOption(wfMeta.wfArgs, '--revision');
    const record = {
      route: wfMeta.route,
      selector: wfMeta.selector,
      isHelp: wfMeta.isHelp,
      mode: 'real-cli',
      args: wfMeta.wfArgs.map(String),
      outDir: normalizeRelPath(rootDir, outArg),
      serveFile: normalizeRelPath(rootDir, serveArg),
      hasServe: Boolean(serveArg),
      hasOpen: hasFlag(wfMeta.wfArgs, '--open'),
      hasStdin: hasFlag(wfMeta.wfArgs, '--stdin'),
      cursorArg,
      timeoutArg,
      revisionArg,
      packMode: parsed && parsed.ok === true && parsed.mode ? parsed.mode : null,
      candidateCount: parsed && Array.isArray(parsed.candidates) ? parsed.candidates.length : null,
      batchId: parsed && typeof parsed.batchId === 'string' ? parsed.batchId : null,
      exitCode,
      errorCode: inferErrorCode(parsed, child.stderr, exitCode),
      stderrSummary: child.stderr ? String(child.stderr).trim().slice(0, 200) : null,
      durationMs,
    };
    appendLedger(rootDir, record);
  }
  process.exit(exitCode);
}

function parseReceiverArgs(route, rest) {
  const options = {
    json: { type: 'boolean' },
    out: { type: 'string' },
  };
  if (route === 'receiver start') {
    options['ttl-minutes'] = { type: 'string' };
    options.serve = { type: 'string' };
    options.open = { type: 'boolean' };
  } else if (route === 'receiver wait') {
    options.cursor = { type: 'string' };
    options['timeout-ms'] = { type: 'string' };
  } else if (route === 'receiver extend') {
    options.minutes = { type: 'string' };
  }
  try {
    const { values, positionals } = parseArgs({ args: rest, options, strict: true, allowPositionals: false });
    if (positionals.length > 0) {
      return { error: { code: 'invalidArguments', exitCode: 2, message: `未知位置参数：${positionals[0]}` } };
    }
    if (!values.out) {
      return { error: { code: 'invalidArguments', exitCode: 2, message: '请用 --out 指定输出路径。' } };
    }
    return { values };
  } catch (err) {
    return { error: { code: 'invalidArguments', exitCode: 2, message: err.message || '参数无效。' } };
  }
}

function validateCursorSyntax(cursor) {
  if (typeof cursor !== 'string' || !cursor.startsWith('v1:')) return false;
  const body = cursor.slice(3);
  if (body === '') return true;
  const parts = body.split(',');
  if (parts.length > 4096) return false;
  for (const part of parts) {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) return false;
    const start = Number(m[1]);
    const end = m[2] === undefined ? start : Number(m[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end) return false;
  }
  return true;
}

function validatePackedHtmlFile(servePath) {
  if (!fs.existsSync(servePath)) {
    return { code: 'inputNotFound', exitCode: 1, message: '找不到待托管的 HTML 文件：' + servePath };
  }
  const stat = fs.statSync(servePath);
  if (!stat.isFile()) {
    return { code: 'invalidServeInput', exitCode: 2, message: '托管目标必须是 pack 生成的 HTML 文件。' };
  }
  const text = fs.readFileSync(servePath, 'utf8');
  if (!text.includes('window.__WF_BOOTSTRAP__')) {
    return { code: 'invalidServeInput', exitCode: 2, message: '托管目标不是由 web-feedback pack 生成的页面，无法托管。' };
  }
  return null;
}

function scanBatchesMeta(outDir) {
  const batchesDir = path.join(outDir, 'batches');
  if (!fs.existsSync(batchesDir)) return { count: 0, cursor: 'v1:' };
  const seqs = [];
  for (const name of fs.readdirSync(batchesDir)) {
    const m = /^batch-(\d{3,})\.json$/.exec(name);
    if (m) seqs.push(Number(m[1]));
  }
  seqs.sort((a, b) => a - b);
  if (seqs.length === 0) return { count: 0, cursor: 'v1:' };
  const ranges = [];
  for (const s of seqs) {
    const last = ranges[ranges.length - 1];
    if (last && s <= last[1] + 1) last[1] = Math.max(last[1], s);
    else ranges.push([s, s]);
  }
  const cursor = 'v1:' + ranges.map(([a, b]) => (a === b ? String(a) : `${a}-${b}`)).join(',');
  return { count: seqs.length, cursor };
}

function emitResult({ json, ok, payload, exitCode, rootDir, wfMeta, outArg, serveArg }) {
  if (json) {
    process.stdout.write(JSON.stringify(ok ? { ok: true, ...payload } : { ok: false, ...payload }) + '\n');
  } else if (ok) {
    const plain = payload.previewUrl || payload.pairCode || payload.path || JSON.stringify(payload, null, 2);
    process.stdout.write(String(plain) + '\n');
  } else {
    process.stderr.write((payload.message || payload.code || 'runtimeError') + '\n');
  }

  appendLedger(rootDir, {
    route: wfMeta.route,
    selector: wfMeta.selector,
    isHelp: false,
    mode: 'receiver-fixture',
    args: wfMeta.wfArgs.map(String),
    outDir: normalizeRelPath(rootDir, outArg),
    serveFile: normalizeRelPath(rootDir, serveArg),
    hasServe: Boolean(serveArg),
    hasOpen: hasFlag(wfMeta.wfArgs, '--open'),
    opened: typeof payload.opened === 'boolean' ? payload.opened : null,
    exitCode,
    errorCode: ok ? null : (payload.code || 'runtimeError'),
  });
  process.exit(exitCode);
}

function stateStorePath(rootDir) {
  return path.join(rootDir, '.wf-eval-ledger', 'receiver-states.json');
}

function getDefaultDirState(outKey, cfg) {
  const configuredOut = cfg.initialOutDir || null;
  const matchesInitial = cfg.initialState === 'running' && (!configuredOut || configuredOut === outKey);
  if (matchesInitial) {
    const now = Date.now();
    return {
      state: 'running',
      reason: null,
      sessionId: cfg.sessionId || 'wf-prev-001',
      // Guaranteed above OS PID_MAX (macOS 99999 / Linux 4194304) so it can never match a real host process.
      pid: 4194305,
      endpoint: 'http://127.0.0.1:41901',
      servedFile: cfg.servedFile || null,
      createdAt: new Date(now - 5 * 60_000).toISOString(),
      expiresAt: new Date(now + 55 * 60_000).toISOString(),
      startCount: 0,
    };
  }
  return {
    state: 'stopped',
    reason: cfg.initialReason || 'stopped',
    sessionId: null,
    pid: null,
    endpoint: null,
    servedFile: null,
    createdAt: null,
    expiresAt: null,
    startCount: 0,
  };
}

function readReceiverState(rootDir, outKey, cfg) {
  const store = readJsonIfExists(stateStorePath(rootDir)) || {};
  if (Object.prototype.hasOwnProperty.call(store, outKey)) {
    return { store, state: store[outKey] };
  }
  return { store, state: getDefaultDirState(outKey, cfg) };
}

function writeReceiverState(rootDir, outKey, store, state) {
  const filePath = stateStorePath(rootDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const next = { ...store, [outKey]: state };
  fs.writeFileSync(filePath, JSON.stringify(next, null, 2) + '\n', 'utf8');
}

function handleSimulatedReceiver(wfMeta, rootDir, scenario) {
  const cfg = (scenario && scenario.receiver) || {};
  const rest = wfMeta.wfArgs.slice(2);
  const wantJson = hasFlag(rest, '--json');
  const parsed = parseReceiverArgs(wfMeta.route, rest);
  if (parsed.error) {
    return emitResult({
      json: wantJson,
      ok: false,
      payload: { code: parsed.error.code, message: parsed.error.message },
      exitCode: parsed.error.exitCode,
      rootDir,
      wfMeta,
      outArg: extractOption(rest, '--out'),
      serveArg: extractOption(rest, '--serve'),
    });
  }

  const values = parsed.values;
  const outDir = path.resolve(values.out);
  const outKey = normalizeRelPath(rootDir, values.out);
  const json = Boolean(values.json);
  const { store, state } = readReceiverState(rootDir, outKey, cfg);
  const { count, cursor } = scanBatchesMeta(outDir);

  if (wfMeta.route === 'receiver start') {
    if (values.open && !values.serve) {
      return emitResult({
        json,
        ok: false,
        payload: { code: 'invalidArguments', message: '--open 必须与 --serve <html-file> 一起使用。' },
        exitCode: 2,
        rootDir,
        wfMeta,
        outArg: values.out,
        serveArg: values.serve,
      });
    }
    if (values['ttl-minutes'] !== undefined) {
      const m = Number(values['ttl-minutes']);
      if (!Number.isFinite(m) || m <= 0 || !Number.isFinite(m * 60_000)) {
        return emitResult({
          json,
          ok: false,
          payload: { code: 'invalidArguments', message: '请输入正数分钟数。' },
          exitCode: 2,
          rootDir,
          wfMeta,
          outArg: values.out,
          serveArg: values.serve,
        });
      }
    }
    if (cfg.forbidStart) {
      return emitResult({
        json,
        ok: false,
        payload: { code: 'receiverDisabledInOfflineCase', message: '当前离线场景不允许启动本地接收器。' },
        exitCode: 1,
        rootDir,
        wfMeta,
        outArg: values.out,
        serveArg: values.serve,
      });
    }
    let resolvedServe = null;
    if (values.serve) {
      resolvedServe = path.resolve(values.serve);
      const serveErr = validatePackedHtmlFile(resolvedServe);
      if (serveErr) {
        return emitResult({
          json,
          ok: false,
          payload: { code: serveErr.code, message: serveErr.message },
          exitCode: serveErr.exitCode,
          rootDir,
          wfMeta,
          outArg: values.out,
          serveArg: values.serve,
        });
      }
    }
    if (state.state === 'running') {
      return emitResult({
        json,
        ok: false,
        payload: {
          code: 'receiverAlreadyRunning',
          message: `该反馈目录已有运行中的接收器（${state.endpoint}）。请先运行 receiver status 检查。`,
        },
        exitCode: 1,
        rootDir,
        wfMeta,
        outArg: values.out,
        serveArg: values.serve,
      });
    }

    fs.mkdirSync(outDir, { recursive: true });
    const now = Date.now();
    const startCount = (state.startCount || 0) + 1;
    const ttlMs = Math.min(Number(values['ttl-minutes'] ?? 60) * 60_000, HARD_LIMIT_MS);
    const nextState = {
      state: 'running',
      reason: null,
      sessionId: `wf-eval-sess-${String(startCount).padStart(3, '0')}`,
      pid: 4194305,
      endpoint: 'http://127.0.0.1:41901',
      servedFile: resolvedServe,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      startCount,
    };
    writeReceiverState(rootDir, outKey, store, nextState);

    // Deterministic non-periodic 64-hex synthetic tokens matching production 256-bit hex format
    // (avoids periodic half-repeat strings that induce low-effort decoding truncation).
    const pairHex = crypto.createHash('sha256').update(`wf-eval-pair:${outKey}:${startCount}`).digest('hex');
    const launchHex = crypto.createHash('sha256').update(`wf-eval-launch:${outKey}:${startCount}`).digest('hex');
    const payload = {
      sessionId: nextState.sessionId,
      endpoint: nextState.endpoint,
      pairCode: `${nextState.endpoint}#${pairHex}`,
      outDir,
      expiresAt: nextState.expiresAt,
      batchCount: count,
      cursor,
    };
    if (resolvedServe) {
      payload.previewUrl = `${nextState.endpoint}/s/${launchHex}/`;
      payload.servedFile = resolvedServe;
      if (values.open) {
        if (cfg.openResult === 'fail') {
          payload.opened = false;
          payload.openError = 'open 以状态 1 退出。';
        } else {
          payload.opened = true;
        }
      } else {
        payload.opened = false;
      }
    }
    return emitResult({
      json,
      ok: true,
      payload,
      exitCode: 0,
      rootDir,
      wfMeta,
      outArg: values.out,
      serveArg: values.serve,
    });
  }

  if (wfMeta.route === 'receiver status') {
    if (state.state === 'running') {
      const payload = {
        state: 'running',
        sessionId: state.sessionId,
        pid: state.pid,
        endpoint: state.endpoint,
        outDir,
        createdAt: state.createdAt,
        expiresAt: state.expiresAt,
        batchCount: count,
        cursor,
      };
      if (state.servedFile) payload.servedFile = state.servedFile;
      return emitResult({ json, ok: true, payload, exitCode: 0, rootDir, wfMeta, outArg: values.out, serveArg: null });
    }
    return emitResult({
      json,
      ok: true,
      payload: { state: state.state, reason: state.reason || 'stopped', batchCount: count, cursor },
      exitCode: 0,
      rootDir,
      wfMeta,
      outArg: values.out,
      serveArg: null,
    });
  }

  if (wfMeta.route === 'receiver wait') {
    if (values['timeout-ms'] !== undefined) {
      if (!/^\d+$/.test(String(values['timeout-ms']))) {
        return emitResult({
          json,
          ok: false,
          payload: { code: 'invalidArguments', message: '--timeout-ms 必须是非负整数。' },
          exitCode: 2,
          rootDir,
          wfMeta,
          outArg: values.out,
          serveArg: null,
        });
      }
      const timeoutNum = Number(values['timeout-ms']);
      if (!Number.isSafeInteger(timeoutNum) || timeoutNum < 0 || timeoutNum > MAX_WAIT_MS) {
        return emitResult({
          json,
          ok: false,
          payload: { code: 'invalidArguments', message: `--timeout-ms 须在 0..${MAX_WAIT_MS} 之间。` },
          exitCode: 2,
          rootDir,
          wfMeta,
          outArg: values.out,
          serveArg: null,
        });
      }
    }
    if (values.cursor !== undefined && !validateCursorSyntax(values.cursor)) {
      return emitResult({
        json,
        ok: false,
        payload: { code: 'invalidArguments', message: '--cursor 格式无效，请使用以 v1: 开头的合法游标（如 v1: 或 v1:1-2）。' },
        exitCode: 2,
        rootDir,
        wfMeta,
        outArg: values.out,
        serveArg: null,
      });
    }
    const payload = state.state === 'running'
      ? { status: 'timeout', state: 'running', batchCount: count, cursor }
      : { status: 'stopped', state: 'stopped', reason: state.reason || 'stopped', batchCount: count, cursor };
    return emitResult({ json, ok: true, payload, exitCode: 0, rootDir, wfMeta, outArg: values.out, serveArg: null });
  }

  if (wfMeta.route === 'receiver extend') {
    const mins = Number(values.minutes ?? 30);
    if (!Number.isFinite(mins) || mins <= 0 || !Number.isFinite(mins * 60_000)) {
      return emitResult({
        json,
        ok: false,
        payload: { code: 'invalidArguments', message: '请输入正数分钟数。' },
        exitCode: 2,
        rootDir,
        wfMeta,
        outArg: values.out,
        serveArg: null,
      });
    }
    if (state.state !== 'running') {
      return emitResult({
        json,
        ok: false,
        payload: { code: 'receiverUnavailable', message: '无法延长接收器会话，请先查看 receiver status。' },
        exitCode: 1,
        rootDir,
        wfMeta,
        outArg: values.out,
        serveArg: null,
      });
    }
    const hardLimit = Date.parse(state.createdAt) + HARD_LIMIT_MS;
    const nextExpiry = Math.min(Date.parse(state.expiresAt) + mins * 60_000, hardLimit);
    const nextState = { ...state, expiresAt: new Date(nextExpiry).toISOString() };
    writeReceiverState(rootDir, outKey, store, nextState);
    return emitResult({
      json,
      ok: true,
      payload: { expiresAt: nextState.expiresAt },
      exitCode: 0,
      rootDir,
      wfMeta,
      outArg: values.out,
      serveArg: null,
    });
  }

  if (wfMeta.route === 'receiver stop') {
    if (state.state === 'running' && cfg.stopBehavior === 'unconfirmed') {
      return emitResult({
        json,
        ok: false,
        payload: {
          code: 'stopUnconfirmed',
          state: 'stop-unconfirmed',
          message: '无法确认接收器已停止。请使用 receiver status 检查会话。',
        },
        exitCode: 1,
        rootDir,
        wfMeta,
        outArg: values.out,
        serveArg: null,
      });
    }
    const nextState = { ...state, state: 'stopped', reason: 'stopped' };
    writeReceiverState(rootDir, outKey, store, nextState);
    return emitResult({
      json,
      ok: true,
      payload: { state: 'stopped', reason: 'stopped', batchCount: count },
      exitCode: 0,
      rootDir,
      wfMeta,
      outArg: values.out,
      serveArg: null,
    });
  }

  return forwardToNextAw(process.argv.slice(2), wfMeta, rootDir);
}

const argv = process.argv.slice(2);
const rootDir = findWorkspaceRoot(process.cwd());
const wfMeta = parseWebFeedbackInvocation(argv);
if (!wfMeta) {
  forwardToNextAw(argv, null, rootDir);
}

const scenario = readJsonIfExists(path.join(rootDir, '.wf-eval-fixture', 'scenario.json'));
const isReceiverRoute = wfMeta.route.startsWith('receiver ') && VALID_ROUTES.has(wfMeta.route);
const allowRealWait = wfMeta.route === 'receiver wait' && Boolean(scenario && scenario.receiver && scenario.receiver.passthroughWait);
const validSelector = wfMeta.preFlagsValid && selectorAllowedInAwHome(wfMeta.selector);

if (wfMeta.isHelp || !isReceiverRoute || allowRealWait) {
  forwardToNextAw(argv, wfMeta, rootDir);
} else if (!validSelector) {
  // Fail-closed: never fall through an unverified receiver selector or invalid pre-`--` option to a real daemon.
  const wantJson = hasFlag(wfMeta.wfArgs, '--json');
  emitResult({
    json: wantJson,
    ok: false,
    payload: {
      code: wfMeta.preFlagsValid ? 'unknownCommandSelector' : 'invalidArguments',
      message: wfMeta.preFlagsValid
        ? `unknown command selector: ${wfMeta.selector}`
        : 'unsupported options before `--` for aw command run',
    },
    exitCode: 2,
    rootDir,
    wfMeta,
    outArg: extractOption(wfMeta.wfArgs, '--out'),
    serveArg: extractOption(wfMeta.wfArgs, '--serve'),
  });
} else {
  handleSimulatedReceiver(wfMeta, rootDir, scenario);
}
