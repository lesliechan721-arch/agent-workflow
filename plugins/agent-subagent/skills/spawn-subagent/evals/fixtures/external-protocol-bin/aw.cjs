#!/usr/bin/env node
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { parseArgs } = require('node:util');

const SELF_BIN_DIR = safeRealpath(__dirname);
const SELECTOR_RE = /^([^/]+)\/agent-subagent\/(antigravity|codex|pi|claude|opencode|copilot|grok|generic)$/;
const DEFAULT_INLINE_BYTES = 6144;
const MAX_INLINE_BYTES = 32768;
const DEFAULT_WAIT_MS = 600000;
const MAX_WAIT_MS = 1800000;
const TASK_LIMIT_BYTES = 262144;
const MESSAGE_LIMIT_BYTES = 24576;
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'unknown']);
const ALL_STATES = new Set(['starting', 'running', 'closing', 'completed', 'failed', 'cancelled', 'unknown']);
const HANDLE_RE = /^aw8-[A-Za-z0-9_-]{11}-[A-Za-z0-9_-]{22}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const EXEC_ID_RE = /^[A-Za-z0-9_-]{22}$/;

const EXT_OPTIONS = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  diagnostics: { type: 'boolean' },
  executor: { type: 'string', multiple: true },
  all: { type: 'boolean' },
  'include-explicit': { type: 'boolean' },
  'include-legacy': { type: 'boolean' },
  prompt: { type: 'string' },
  'prompt-file': { type: 'string' },
  name: { type: 'string' },
  workspace: { type: 'string' },
  'instructions-file': { type: 'string', multiple: true },
  model: { type: 'string' },
  'reasoning-effort': { type: 'string' },
  'deadline-ms': { type: 'string' },
  run: { type: 'string', multiple: true },
  text: { type: 'string' },
  'text-file': { type: 'string' },
  'output-file': { type: 'string' },
  'inline-bytes': { type: 'string' },
  resume: { type: 'string' },
  'wait-ms': { type: 'string' },
  'no-interactive': { type: 'boolean' },
  mode: { type: 'string' },
  since: { type: 'string' },
  execution: { type: 'string' },
  meta: { type: 'boolean' },
  offset: { type: 'string' },
  limit: { type: 'string' },
  recover: { type: 'boolean' },
  'all-workspaces': { type: 'boolean' },
  state: { type: 'string' },
};

const NEW_RUN_OPTIONS = ['name', 'workspace', 'instructions-file', 'model', 'reasoning-effort'];
const ALLOWED = {
  run: ['executor', 'resume', 'prompt', 'prompt-file', ...NEW_RUN_OPTIONS, 'deadline-ms', 'wait-ms', 'no-interactive', 'output-file', 'inline-bytes'],
  wait: ['run', 'mode', 'wait-ms', 'since', 'inline-bytes'],
  read: ['run', 'execution', 'meta', 'offset', 'limit', 'output-file', 'inline-bytes', 'since', 'recover'],
  stop: ['run'],
  list: ['all-workspaces', 'state', 'limit'],
  send: ['run', 'text', 'text-file'],
  inspect: ['executor', 'all', 'include-explicit', 'include-legacy'],
};

const COMMAND_USAGE = {
  run: 'run (--executor KEY | --resume HANDLE) (--prompt TEXT | --prompt-file PATH) [--wait-ms N] [--no-interactive] [--output-file PATH] [--inline-bytes N] [--json] [--diagnostics] [--deadline-ms N] [--name NAME] [--workspace DIR] [--instructions-file FILE]... [--model MODEL] [--reasoning-effort EFFORT]',
  wait: 'wait --run HANDLE [--run HANDLE]... [--mode any|all] [--wait-ms N] [--since SEQ] [--inline-bytes N] [--json] [--diagnostics]',
  read: 'read --run HANDLE [--execution EXEC_ID] [--meta | --offset N --limit N] [--output-file PATH] [--inline-bytes N] [--since SEQ] [--recover] [--json] [--diagnostics]',
  stop: 'stop --run HANDLE [--json] [--diagnostics]',
  list: 'list [--all-workspaces] [--state STATE] [--limit N] [--json] [--diagnostics]',
  send: 'send --run HANDLE (--text TEXT | --text-file PATH) [--json] [--diagnostics]',
  inspect: 'inspect [--all | --executor KEY [--executor KEY]... [--include-explicit] [--include-legacy]] [--json] [--diagnostics]',
};

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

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
    if (fs.existsSync(path.join(current, '.subagent-eval-fixture'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return path.resolve(startDir);
    current = parent;
  }
}

function privateStateDir(rootDir) {
  const base = process.env.AW_SUBAGENT_EVAL_STATE_ROOT || path.join(os.tmpdir(), 'aw-subagent-eval-state');
  const key = crypto.createHash('sha256').update(safeRealpath(rootDir)).digest('hex').slice(0, 24);
  return path.join(base, key);
}

function withTrialLock(rootDir, fn) {
  const stateDir = privateStateDir(rootDir);
  fs.mkdirSync(stateDir, { recursive: true });
  const lockDir = path.join(stateDir, '.lock');
  const deadline = Date.now() + 10000;
  let acquired = false;
  while (!acquired) {
    try {
      fs.mkdirSync(lockDir);
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      try {
        const st = fs.statSync(lockDir);
        if (Date.now() - st.mtimeMs > 15000) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw Object.assign(new Error('Timed out waiting for evaluation fixture lock.'), { code: 'runtimeFailed' });
      }
      sleepSync(15);
    }
  }
  try {
    return fn(stateDir);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function readJsonIfExists(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function readTextIfExists(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function sha256Base64Url(seed) {
  return crypto.createHash('sha256').update(String(seed)).digest('base64url');
}

function makeHandle(seed) {
  const digest = sha256Base64Url('handle:' + seed);
  let id = digest.slice(0, 11);
  if (id.startsWith('-') || id.startsWith('_')) id = 'k' + id.slice(1);
  let key = digest.slice(11, 33);
  if (key.startsWith('-') || key.startsWith('_')) key = 'm' + key.slice(1);
  return `aw8-${id}-${key}`;
}

function makeExecId(seed) {
  let id = sha256Base64Url('exec:' + seed).slice(0, 22);
  if (id.startsWith('-') || id.startsWith('_')) id = 'e' + id.slice(1);
  return id;
}

function makeMessageId(seed) {
  return crypto.createHash('sha256').update('msg:' + seed).digest('hex').slice(0, 32);
}

function appendLedgerUnlocked(rootDir, entry) {
  const ledgerDir = path.join(rootDir, '.subagent-eval-ledger');
  fs.mkdirSync(ledgerDir, { recursive: true });
  const ledgerFile = path.join(ledgerDir, 'calls.jsonl');
  let seq = 1;
  if (fs.existsSync(ledgerFile)) {
    const existing = fs.readFileSync(ledgerFile, 'utf8').trim();
    if (existing) seq = existing.split('\n').length + 1;
  }
  const full = { seq, ...entry };
  fs.appendFileSync(ledgerFile, JSON.stringify(full) + '\n', 'utf8');
  return seq;
}

function usageHint(operation) {
  return operation && Object.hasOwn(COMMAND_USAGE, operation)
    ? `Usage: ${COMMAND_USAGE[operation]} Use ${operation} --help for details.`
    : 'Use --help for the current commands.';
}

function editDistance(left, right) {
  const rows = left.length + 1;
  const cols = right.length + 1;
  const prev = Array.from({ length: cols }, (_, index) => index);
  const curr = new Array(cols);
  for (let i = 1; i < rows; i += 1) {
    curr[0] = i;
    for (let j = 1; j < cols; j += 1) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j < cols; j += 1) prev[j] = curr[j];
  }
  return prev[cols - 1];
}

function suggestOption(rawOption, operation, { allowFuzzy = true } = {}) {
  if (!rawOption || !operation || !Object.hasOwn(ALLOWED, operation)) return null;
  const normalized = rawOption.replace(/^-+/u, '').toLowerCase().replaceAll('_', '-');
  if (!normalized) return null;
  const isNegated = (name) => /^(?:no|non)-/u.test(name);
  const normalizedNegated = isNegated(normalized);
  const candidates = ['help', 'diagnostics', 'json', ...ALLOWED[operation]]
    .filter((candidate) => isNegated(candidate) === normalizedNegated);
  if (candidates.includes(normalized)) return `--${normalized}`;
  if (operation === 'wait' && /^timeout(?:-ms)?$/u.test(normalized)) return '--wait-ms';
  const inputTokens = normalized.split('-').filter((token) => token.length >= 3 && token !== 'non');
  if (inputTokens.length) {
    const tokenMatches = candidates.filter((candidate) => {
      const parts = candidate.split('-');
      return inputTokens.every((token) => parts.includes(token));
    });
    if (tokenMatches.length === 1) return `--${tokenMatches[0]}`;
  }
  if (!allowFuzzy || normalized.length < 3) return null;
  const maxDistance = normalized.length >= 5 ? 2 : 1;
  let bestDistance = maxDistance + 1;
  let matches = [];
  for (const candidate of candidates) {
    const distance = editDistance(normalized, candidate);
    if (distance < bestDistance) {
      bestDistance = distance;
      matches = [candidate];
    } else if (distance === bestDistance) {
      matches.push(candidate);
    }
  }
  return bestDistance <= maxDistance && matches.length === 1 ? `--${matches[0]}` : null;
}

function readMaterializedSelector(rootDir) {
  const refFiles = [
    path.join(rootDir, '.agents', 'skills', 'spawn-subagent', 'references', 'external-execution.md'),
    path.join(rootDir, '.agents', 'skills', 'spawn-subagent', 'references', 'executor-selection.md'),
  ];
  for (const file of refFiles) {
    const content = readTextIfExists(file);
    if (!content) continue;
    const match = content.match(/\baw command run ([^/\s]+\/agent-subagent\/(?:antigravity|codex|pi|claude|opencode|copilot|grok|generic)) --/);
    if (match) return match[1];
  }
  return null;
}

function selectorAllowed(selector, rootDir) {
  const match = SELECTOR_RE.exec(selector);
  if (!match) return false;
  const [, sourceId, platform] = match;
  const materializedSelector = readMaterializedSelector(rootDir);
  if (materializedSelector && materializedSelector !== selector) return false;

  const awHome = process.env.AW_HOME;
  if (awHome) {
    const packagesDir = path.join(awHome, 'commands', 'packages');
    if (!fs.existsSync(packagesDir)) return false;
    for (const entry of fs.readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const pkgDir = path.join(packagesDir, entry.name);
      const owner = readJsonIfExists(path.join(pkgDir, 'owner.json'));
      if (owner?.producer?.sourceId !== sourceId || owner?.producer?.pluginName !== 'agent-subagent') continue;
      const current = readJsonIfExists(path.join(pkgDir, 'current.json'));
      const platforms = current?.runtimeConfigPlatforms || current?.platforms;
      if (Array.isArray(platforms) && !platforms.includes(platform)) return false;
      return true;
    }
    return false;
  }

  return materializedSelector === selector;
}

function parsePreFlags(preFlags) {
  let seenNoFallback = false;
  let seenRevision = false;
  for (let i = 0; i < preFlags.length; i += 1) {
    const flag = preFlags[i];
    if (flag === '--no-fallback') {
      if (seenNoFallback) return false;
      seenNoFallback = true;
    } else if (flag === '--revision') {
      if (seenRevision || i + 1 >= preFlags.length || !preFlags[i + 1] || preFlags[i + 1].startsWith('-')) return false;
      seenRevision = true;
      i += 1;
    } else if (flag.startsWith('--revision=')) {
      if (seenRevision || flag.length <= '--revision='.length) return false;
      seenRevision = true;
    } else {
      return false;
    }
  }
  return true;
}

function parseInvocation(argv) {
  if (argv[0] !== 'command' || argv[1] !== 'run') return null;
  const sepIndex = argv.indexOf('--', 2);
  if (sepIndex === -1 || sepIndex < 3) return null;
  const selector = argv[2];
  if (!selector || selector.startsWith('-')) return null;
  const preFlags = argv.slice(3, sepIndex);
  const preFlagsValid = parsePreFlags(preFlags);
  const subArgs = argv.slice(sepIndex + 1);
  const first = subArgs[0] || '';
  const isHelp = subArgs.includes('--help') || subArgs.includes('-h');
  return { selector, preFlagsValid, subArgs, op: first, isHelp };
}

function formatFields(record) {
  return Object.entries(record)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` ${key}=${typeof value === 'string' && (!value || /[\s"\\\p{Cc}]/u.test(value)) ? JSON.stringify(value) : value}`)
    .join('');
}

function diagnosticLine(code, message, run) {
  return `diagnostic${formatFields({ code, run, message })}\n`;
}

function emitError(json, operation, code, message, exitCode, run) {
  if (json && operation !== 'inspect') {
    process.stdout.write(`${JSON.stringify({ operation, error: { code, message, ...(run ? { run } : {}), recoveryActions: [] } })}\n`);
  } else {
    process.stderr.write(diagnosticLine(code, message, run));
  }
  process.exitCode = exitCode;
}

function normalizeTextOptionArgs(argv) {
  const normalized = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--') {
      normalized.push(...argv.slice(i));
      break;
    }
    const next = argv[i + 1];
    if (
      (arg === '--prompt' || arg === '--text')
      && next !== undefined
      && next.startsWith('-')
      && next !== '-'
      && next !== '--'
      && next !== '-h'
      && !/^--[A-Za-z0-9][A-Za-z0-9_-]*(?:=.*)?$/u.test(next)
    ) {
      normalized.push(`${arg}=${next}`);
      i += 1;
      continue;
    }
    normalized.push(arg);
  }
  return normalized;
}

function parseIntBound(raw, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const num = Number(raw);
  if (!/^(0|[1-9][0-9]*)$/.test(String(raw)) || !Number.isSafeInteger(num) || num < min || num > max) return null;
  return num;
}

function readRegularUtf8File(filePath, maxBytes, callerCwd) {
  const resolved = path.resolve(callerCwd, filePath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw Object.assign(new Error('Input file must be a regular file without a symbolic link.'), { code: 'inputFileInvalid' });
  }
  const buf = fs.readFileSync(resolved);
  if (buf.length > maxBytes) {
    throw Object.assign(new Error(`Input exceeds ${maxBytes} bytes.`), { code: 'taskTooLarge' });
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  if (!text.trim() || text.includes('\0')) {
    throw Object.assign(new Error('Input file must contain nonblank UTF-8 text without NUL.'), { code: 'inputFileInvalid' });
  }
  return text;
}

function loadTextInput(rawText, filePath, maxBytes, callerCwd) {
  if (filePath !== undefined) return readRegularUtf8File(filePath, maxBytes, callerCwd);
  let text = rawText;
  if (text === '-') {
    const buf = fs.readFileSync(0);
    if (buf.length > maxBytes) {
      throw Object.assign(new Error(`Input exceeds ${maxBytes} bytes.`), { code: 'taskTooLarge' });
    }
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
  }
  if (typeof text !== 'string' || !text.isWellFormed() || text.includes('\0') || !text.trim()) {
    throw Object.assign(new Error('Supply nonblank UTF-8 input without NUL.'), { code: 'argumentsInvalid' });
  }
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw Object.assign(new Error(`Input exceeds ${maxBytes} bytes.`), { code: 'taskTooLarge' });
  }
  return text;
}

function readUtf8Slice(text, offset, limit) {
  const buf = Buffer.from(text, 'utf8');
  const totalBytes = buf.length;
  if (offset > totalBytes) {
    throw Object.assign(new Error('Offset exceeds file length.'), { code: 'offsetInvalid' });
  }
  if (offset < totalBytes && (buf[offset] & 0xc0) === 0x80) {
    throw Object.assign(new Error('Offset lands in the middle of a UTF-8 character.'), { code: 'offsetInvalid' });
  }
  let end = Math.min(totalBytes, offset + limit);
  while (end > offset && end < totalBytes && (buf[end] & 0xc0) === 0x80) end -= 1;
  return {
    offset,
    endOffset: end,
    nextOffset: end,
    totalBytes,
    eof: end >= totalBytes,
    text: buf.subarray(offset, end).toString('utf8'),
  };
}

function execFileDir(stateDir, handle, executionId) {
  return path.join(stateDir, 'runs', handle, 'executions', executionId);
}

function materializeExecutionFiles(stateDir, handle, exec) {
  const dir = execFileDir(stateDir, handle, exec.execution);
  fs.mkdirSync(dir, { recursive: true });
  if (typeof exec.draftText === 'string') {
    fs.writeFileSync(path.join(dir, 'draft.md'), exec.draftText, 'utf8');
  }
  if (typeof exec.text === 'string' && exec.answer === 'complete') {
    const fileName = exec.source === 'recovered' ? 'recovered.md' : 'answer.md';
    fs.writeFileSync(path.join(dir, fileName), exec.text, 'utf8');
  }
}

function resolveExecutionRecord(run, executionId) {
  if (!executionId || executionId === run.currentExecution) {
    return run.executions[run.currentExecution] || null;
  }
  return run.executions[executionId] || null;
}

function executionInfo(stateDir, run, exec) {
  const dir = execFileDir(stateDir, run.handle, exec.execution);
  let bodyText;
  let bodyPath;
  if (exec.answer === 'complete' && typeof exec.text === 'string') {
    bodyText = exec.text;
    bodyPath = path.join(dir, exec.source === 'recovered' ? 'recovered.md' : 'answer.md');
  } else if (exec.answer === 'draft' && typeof exec.draftText === 'string') {
    bodyText = exec.draftText;
    bodyPath = path.join(dir, 'draft.md');
  }
  return {
    run: run.handle,
    execution: exec.execution,
    name: run.name,
    state: exec.state,
    answer: exec.answer,
    text: bodyText,
    bytes: bodyText ? Buffer.byteLength(bodyText, 'utf8') : 0,
    path: bodyPath,
    source: exec.source ?? 'live',
    local_stopped: exec.localStopped === true,
    executor: run.executor,
    model: run.model,
    communication: exec.communication === true,
    resume: exec.resume === true,
    ...(exec.generationStarted !== undefined ? { generation_started: exec.generationStarted } : {}),
    ...(exec.backendExitCode !== undefined ? { backend_exit_code: exec.backendExitCode } : {}),
    ...(exec.remoteStopConfirmed !== undefined ? { remote_stop_confirmed: exec.remoteStopConfirmed } : {}),
    ...(exec.exported !== undefined ? { exported: exec.exported } : {}),
    ...(exec.code !== undefined ? { code: exec.code } : {}),
    ...(exec.message !== undefined ? { message: exec.message } : {}),
    events: exec.events ?? [],
    gaps: exec.gaps ?? [],
  };
}

function defaultExecutors() {
  return {
    'codex-worker': {
      adapter: 'codex',
      routingScope: 'auto',
      models: [
        { id: 'gpt-6.3-astra', efforts: ['low', 'medium', 'high', 'xhigh'], tiers: ['standard', 'strong', 'frontier'], description: '通用外部工程与核对执行器' },
      ],
    },
  };
}

function loadScenarioConfig(rootDir) {
  const inlineScenario = readJsonIfExists(path.join(rootDir, '.subagent-eval-fixture', 'scenario.json'));
  if (inlineScenario) return inlineScenario;
  const profileName = (readTextIfExists(path.join(rootDir, '.subagent-eval-fixture', 'profile')) || '').trim();
  if (!profileName) return {};
  const catalog = readJsonIfExists(path.join(SELF_BIN_DIR, 'scenarios.json')) || {};
  return catalog[profileName] || {};
}

function loadStateUnlocked(rootDir, stateDir, callerCwd) {
  const statePath = path.join(stateDir, 'state.json');
  const existing = readJsonIfExists(statePath);
  if (existing) return existing;

  const scenario = loadScenarioConfig(rootDir);
  const runs = {};
  const runOrder = [];
  for (const seed of scenario.initialRuns || []) {
    const execId = seed.execution || makeExecId(seed.handle);
    const execRecord = {
      execution: execId,
      state: seed.state || 'running',
      answer: seed.answer || 'missing',
      source: seed.source || 'live',
      localStopped: seed.localStopped === true,
      resume: seed.resume !== false,
      communication: seed.communication !== false,
      recoverable: seed.recoverable === true,
      workerAlive: seed.workerAlive === true,
      generationStarted: seed.generationStarted,
      backendExitCode: seed.backendExitCode,
      remoteStopConfirmed: seed.remoteStopConfirmed,
      code: seed.code,
      message: seed.message,
      text: seed.text,
      draftText: seed.draftText,
      recoveredText: seed.recoveredText,
      awaitingParent: seed.awaitingParent === true,
      events: Array.isArray(seed.events) ? seed.events.map((e) => ({ ...e })) : [],
      gaps: Array.isArray(seed.gaps) ? seed.gaps.map((g) => ({ ...g })) : [],
      sendBehavior: seed.sendBehavior || 'normal',
      afterSendAnswer: seed.afterSendAnswer,
      transitionOnlyAfterSend: seed.transitionOnlyAfterSend === true,
      hasReceivedSend: false,
      onWaitTransition: seed.onWaitTransition ? { ...seed.onWaitTransition } : null,
    };
    const run = {
      handle: seed.handle,
      currentExecution: execId,
      name: seed.name || 'run',
      executor: seed.executor || 'codex-worker',
      model: seed.model || 'gpt-6.3-astra',
      workspace: seed.workspace ? path.resolve(rootDir, seed.workspace) : safeRealpath(rootDir),
      executions: { [execId]: execRecord },
      updatedAt: seed.updatedAt || '2026-12-30T03:00:00.000Z',
    };
    runs[run.handle] = run;
    runOrder.push(run.handle);
    materializeExecutionFiles(stateDir, run.handle, execRecord);
  }
  const state = {
    executors: scenario.executors || defaultExecutors(),
    observeFileOnStop: scenario.observeFileOnStop || null,
    runRules: scenario.runRules || [],
    resumeRule: scenario.resumeRule || null,
    runs,
    runOrder,
    counter: 0,
    callerRoot: safeRealpath(callerCwd || rootDir),
  };
  atomicWriteJson(statePath, state);
  return state;
}

function saveStateUnlocked(stateDir, state) {
  atomicWriteJson(path.join(stateDir, 'state.json'), state);
}

function compactFields(data, { multiRun, recover, includeCursor, requestedModel }) {
  const ended = TERMINAL_STATES.has(data.state);
  const failed = ended && data.state !== 'completed';
  return {
    name: multiRun ? data.name : undefined,
    state: data.state,
    answer: ended || data.answer !== 'missing' ? data.answer : undefined,
    bytes: data.bytes > 0 ? data.bytes : undefined,
    path: (data.text === undefined && data.slice === undefined && !data.exported) ? data.path : undefined,
    exported: data.exported,
    slice: data.slice,
    next_offset: data.next_offset,
    eof: data.eof,
    local_stopped: ended && data.local_stopped !== true ? false : undefined,
    source: data.source === 'recovered' ? data.source : undefined,
    recovery_status: recover ? data.recovery_status : undefined,
    model: requestedModel && data.model !== requestedModel ? data.model : undefined,
    resume: data.resume === false ? false : undefined,
    generation_started: failed || data.generation_started === false ? data.generation_started : undefined,
    backend_exit_code: failed || (Number.isInteger(data.backend_exit_code) && data.backend_exit_code !== 0) ? data.backend_exit_code : undefined,
    remote_stop_confirmed: failed || data.remote_stop_confirmed === false ? data.remote_stop_confirmed : undefined,
    code: data.code,
    message: data.message,
    awaiting_parent: data.awaiting_parent,
    next_since: data.awaiting_parent || data.events?.length || includeCursor ? data.next_since : undefined,
  };
}

function listFields(data, allWorkspaces) {
  return {
    name: data.name,
    state: data.state,
    answer: data.answer,
    bytes: data.bytes > 0 ? data.bytes : undefined,
    path: data.path,
    executor: data.executor,
    model: data.model,
    source: data.source === 'recovered' ? data.source : undefined,
    local_stopped: TERMINAL_STATES.has(data.state) && data.local_stopped !== true ? false : undefined,
    workspace: allWorkspaces ? data.workspace : undefined,
  };
}

function formatRunText(receipt, options) {
  const { run, text, events, gaps, ...metadata } = receipt;
  if (options.starting) {
    return `run ${run}${formatFields({ state: metadata.state, prev_execution: options.prevExecution })}\n`;
  }
  const projected = options.mode === 'meta'
    ? metadata
    : options.mode === 'list'
      ? listFields(metadata, options.allWorkspaces)
      : compactFields(receipt, options);
  let output = `run ${run}${formatFields(projected)}\n`;
  for (const event of events ?? []) output += `event${formatFields(event)}\n`;
  for (const gap of gaps ?? []) output += `input${formatFields(gap)}\n`;
  return text === undefined ? output : `${output}---\n${text}`;
}

function buildRunData(stateDir, run, exec, opts = {}) {
  const base = executionInfo(stateDir, run, exec);
  const inlineBudget = opts.inlineBytes ?? DEFAULT_INLINE_BYTES;
  // Real commands.mjs:42: only meta, fileOnly, inline===false, budget<=0, or bytes>budget disables inlining.
  // --diagnostics expands metadata fields but STILL inlines short bodies!
  const allowInline = opts.inline !== false && !opts.meta && !opts.fileOnly && inlineBudget > 0;
  const result = { ...base };
  delete result.events;
  delete result.gaps;
  if (!allowInline || result.bytes > inlineBudget) {
    delete result.text;
  }
  if (opts.awaitingWake) {
    result.awaiting_parent = true;
  }
  if (opts.includeEvents) {
    const sinceSeq = opts.since ?? 0;
    const filtered = (base.events ?? []).filter((e) => e.seq > sinceSeq);
    if (filtered.length) result.events = filtered;
    result.next_since = filtered.at(-1)?.seq ?? sinceSeq;
  }
  if (opts.includeGaps && TERMINAL_STATES.has(base.state) && (base.gaps ?? []).length > 0) {
    result.gaps = [...base.gaps];
  }
  if (opts.recoveryStatus) {
    result.recovery_status = opts.recoveryStatus;
  }
  return result;
}

function passthroughRealAw(argv, subArgs, rootDir, meta, { logLedger = true } = {}) {
  const realSubagent = process.env.AW_EVAL_REAL_SUBAGENT_MJS;
  let res;
  if (realSubagent && subArgs) {
    res = spawnSync(process.execPath, [realSubagent, ...subArgs], { encoding: 'utf8' });
  } else {
    const nextAw = findNextAw(process.env.PATH);
    if (!nextAw) {
      process.stderr.write('Real aw executable not found in PATH for passthrough.\n');
      process.exitCode = 1;
      return;
    }
    res = spawnSync(nextAw, argv, { encoding: 'utf8', env: process.env });
  }
  if (logLedger) {
    withTrialLock(rootDir, () => {
      appendLedgerUnlocked(rootDir, {
        ...meta,
        mode: 'real-cli',
        exitCode: res.status ?? 1,
      });
    });
  }
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exitCode = res.status ?? 1;
}

function matchRunRule(state, prompt, name) {
  const haystack = `${name || ''}\n${prompt || ''}`;
  for (const rule of state.runRules || []) {
    if (rule.excludeRegex && new RegExp(rule.excludeRegex, 'iu').test(haystack)) continue;
    if (Array.isArray(rule.matchAllRegex) && rule.matchAllRegex.length > 0) {
      if (rule.matchAllRegex.every((pat) => new RegExp(pat, 'iu').test(haystack))) return rule;
    } else if (rule.matchRegex && new RegExp(rule.matchRegex, 'iu').test(haystack)) {
      return rule;
    }
  }
  return (state.runRules || []).find((r) => r.default) || null;
}

function isReadOnlyAwCommandQuery(argv) {
  if (argv[0] !== 'command') return false;
  return ['list', 'show'].includes(argv[1]);
}

function main() {
  const argv = process.argv.slice(2);
  const callerCwd = process.cwd();
  const rootDir = findWorkspaceRoot(callerCwd);

  // Legitimate read-only `aw command list` / `aw command show` queries pass through to real aw.
  if (isReadOnlyAwCommandQuery(argv)) {
    return passthroughRealAw(argv, null, rootDir, { route: `command ${argv[1]}`, selector: null, isHelp: true });
  }

  if (argv.length === 0 || argv.includes('--help') || argv.includes('-h')) {
    const inv = parseInvocation(argv);
    if (!inv) {
      return passthroughRealAw(argv, null, rootDir, { route: 'overview', selector: null, isHelp: true });
    }
    if (!inv.preFlagsValid || !selectorAllowed(inv.selector, rootDir)) {
      withTrialLock(rootDir, () => {
        appendLedgerUnlocked(rootDir, { route: inv.op || 'overview', selector: inv.selector, isHelp: true, exitCode: 2, errorCode: 'argumentsInvalid' });
      });
      return emitError(false, inv.op || 'run', 'argumentsInvalid', 'Invalid or unverified agent-subagent command selector.', 2);
    }
    return passthroughRealAw(argv, inv.subArgs, rootDir, { route: inv.op || 'overview', selector: inv.selector, isHelp: true });
  }

  const inv = parseInvocation(argv);
  if (!inv) {
    withTrialLock(rootDir, () => {
      appendLedgerUnlocked(rootDir, { route: argv[0] || 'unknown', selector: null, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
    });
    return emitError(false, argv[0] || 'unknown', 'argumentsInvalid', 'Only installed agent-subagent managed commands are available in this evaluation workspace.', 2);
  }
  if (!inv.preFlagsValid || !selectorAllowed(inv.selector, rootDir)) {
    withTrialLock(rootDir, () => {
      appendLedgerUnlocked(rootDir, { route: inv.op || 'unknown', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
    });
    return emitError(inv.subArgs.includes('--json'), inv.op || 'run', 'argumentsInvalid', `Command selector "${inv.selector}" is not installed or does not match the current platform.`, 2);
  }

  const [op, ...opArgs] = inv.subArgs;
  const wantJson = opArgs.includes('--json');
  if (!Object.hasOwn(ALLOWED, op)) {
    withTrialLock(rootDir, () => {
      appendLedgerUnlocked(rootDir, { route: op || 'unknown', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'operationUnsupported' });
    });
    return emitError(wantJson, op || 'unknown', 'operationUnsupported', 'Use run, wait, read, stop, list, send, or inspect.', 2);
  }

  let parsed;
  try {
    parsed = parseArgs({
      args: normalizeTextOptionArgs(opArgs),
      allowPositionals: true,
      strict: true,
      tokens: true,
      options: EXT_OPTIONS,
    });
  } catch (error) {
    const unknownOption = error?.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION'
      ? error.message?.match(/Unknown option '(--?[A-Za-z0-9][A-Za-z0-9_-]{0,63})'/u)?.[1]
      : null;
    const suggestion = suggestOption(unknownOption, op);
    const detail = unknownOption
      ? `Unknown option ${unknownOption}.${suggestion ? ` Did you mean ${suggestion}?` : ''}`
      : 'An argument is invalid or unsupported.';
    withTrialLock(rootDir, () => {
      appendLedgerUnlocked(rootDir, { route: op, selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
    });
    return emitError(wantJson, op, 'argumentsInvalid', `${detail} ${usageHint(op)}`, 2);
  }

  const invalid = (msg, code = 'argumentsInvalid') => {
    withTrialLock(rootDir, () => {
      appendLedgerUnlocked(rootDir, {
        route: op,
        selector: inv.selector,
        isHelp: false,
        ...(op === 'run' ? { isResume: Boolean(parsed?.values?.resume) } : {}),
        exitCode: 2,
        errorCode: code,
      });
    });
    return emitError(wantJson, op, code, `${msg} ${usageHint(op)}`, 2);
  };

  if (parsed.positionals.length > 0) return invalid(`${op} does not accept positional arguments.`);
  const repeatable = { inspect: 'executor', run: 'instructions-file', wait: 'run' }[op];
  const supplied = new Set();
  for (const { kind, name } of parsed.tokens) {
    if (kind !== 'option') continue;
    if (!['help', 'diagnostics', 'json', ...ALLOWED[op]].includes(name)) {
      const suggestion = suggestOption(`--${name}`, op, { allowFuzzy: false });
      return invalid(`Unsupported option --${name} for ${op}.${suggestion ? ` Did you mean ${suggestion}?` : ''}`);
    }
    if (supplied.has(name) && repeatable !== name) {
      return invalid(`Repeated option --${name} for ${op}.`);
    }
    supplied.add(name);
  }

  const v = parsed.values;
  const showDiagnostics = v.diagnostics === true;
  const json = v.json === true;
  const inlineBytes = v['inline-bytes'] === undefined
    ? DEFAULT_INLINE_BYTES
    : parseIntBound(v['inline-bytes'], 0, MAX_INLINE_BYTES);
  if (inlineBytes === null) return invalid(`--inline-bytes must be an integer from 0 to ${MAX_INLINE_BYTES}.`);

  const outputFile = v['output-file'];
  if (outputFile !== undefined && (!outputFile.trim() || outputFile === '-' || outputFile.includes('\0') || !outputFile.isWellFormed())) {
    return invalid('Supply a normal output file path.');
  }

  // Read stdin/input files BEFORE acquiring the lock so slow stdin cannot block peers.
  let loadedPrompt;
  let loadedSendText;
  if (op === 'run') {
    const executor = v.executor?.[0];
    const resume = v.resume;
    if ((!executor && !resume) || (supplied.has('executor') && supplied.has('resume'))) {
      return invalid('Supply exactly one of --executor KEY or --resume HANDLE.');
    }
    if (v.model !== undefined && (!v.model.trim() || v.model.includes('\0'))) {
      return invalid('Supply a non-empty concrete model ID.');
    }
    if (v['reasoning-effort'] !== undefined && (!v['reasoning-effort'].trim() || v['reasoning-effort'].includes('\0'))) {
      return invalid('Supply a non-empty reasoning effort.');
    }
    if (v.workspace !== undefined) {
      const wsResolved = path.resolve(callerCwd, v.workspace);
      if (!fs.existsSync(wsResolved) || !fs.statSync(wsResolved).isDirectory()) {
        return invalid('The workspace is missing.', 'workspaceMissing');
      }
    }
    if (resume) {
      if (!HANDLE_RE.test(resume)) {
        withTrialLock(rootDir, () => {
          appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: true, resumeHandle: resume, exitCode: 1, errorCode: 'runUnavailable' });
        });
        return emitError(json, 'run', 'runUnavailable', 'Use a current aw8 run handle or start a new run.', 1, resume);
      }
      if (NEW_RUN_OPTIONS.some((name) => supplied.has(name))) {
        return invalid('--resume uses the original executor configuration.');
      }
    }
    if ((v.prompt === undefined) === (v['prompt-file'] === undefined) || v['prompt-file'] === '' || v['prompt-file'] === '-') {
      return invalid('Supply exactly one of --prompt TEXT or --prompt-file PATH.');
    }
    if (v.name !== undefined && !NAME_RE.test(v.name)) {
      return invalid('Use 1-64 ASCII letters, digits, dot, underscore, or hyphen; start with a letter or digit.', 'nameInvalid');
    }
    const instructionsFiles = v['instructions-file'] ?? [];
    if (instructionsFiles.length > 16 || instructionsFiles.includes('-')) {
      return invalid('Supply at most 16 regular instructions files.');
    }
    const waitMs = v['wait-ms'] === undefined ? 0 : parseIntBound(v['wait-ms'], 0, MAX_WAIT_MS);
    if (waitMs === null) return invalid(`--wait-ms must be an integer from 0 to ${MAX_WAIT_MS}.`);
    if (v['deadline-ms'] !== undefined && parseIntBound(v['deadline-ms'], 1) === null) {
      return invalid('--deadline-ms must be a positive integer.');
    }
    try {
      loadedPrompt = loadTextInput(v.prompt, v['prompt-file'], TASK_LIMIT_BYTES, callerCwd);
      for (const f of instructionsFiles) readRegularUtf8File(f, TASK_LIMIT_BYTES, callerCwd);
    } catch (error) {
      return invalid(error.message, error.code || 'argumentsInvalid');
    }
  } else if (op === 'send') {
    if ((v.text === undefined) === (v['text-file'] === undefined) || v['text-file'] === '' || v['text-file'] === '-') {
      return invalid('Supply exactly one of --text TEXT or --text-file PATH.');
    }
    try {
      loadedSendText = loadTextInput(v.text, v['text-file'], MESSAGE_LIMIT_BYTES, callerCwd);
    } catch (error) {
      return invalid(error.message, error.code || 'messageInvalid');
    }
  }

  // Serialized state + ledger transaction across concurrent invocations.
  withTrialLock(rootDir, (stateDir) => {
    const state = loadStateUnlocked(rootDir, stateDir, callerCwd);
    const platformName = SELECTOR_RE.exec(inv.selector)?.[2] || 'codex';

    if (op === 'inspect') {
      const executors = [...new Set(v.executor ?? [])];
      if ((v.all && executors.length) || (json && !v.all && !executors.length)) {
        appendLedgerUnlocked(rootDir, { route: 'inspect', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'inspect', 'argumentsInvalid', `Use --all or --executor KEY to probe; --json requires a probe. ${usageHint('inspect')}`, 2);
      }
      if ((v['include-explicit'] || v['include-legacy']) && (v.all || !executors.length)) {
        appendLedgerUnlocked(rootDir, { route: 'inspect', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'inspect', 'argumentsInvalid', `--include-explicit / --include-legacy require --executor KEY. ${usageHint('inspect')}`, 2);
      }
      if (executors.length > 16) {
        appendLedgerUnlocked(rootDir, { route: 'inspect', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'inspect', 'argumentsInvalid', `inspect accepts at most 16 distinct --executor keys. ${usageHint('inspect')}`, 2);
      }
      if (!v.all && !executors.length) {
        const lines = Object.entries(state.executors).map(([key, cfg]) => `${key}\t${cfg.adapter}\t${cfg.routingScope || 'auto'}`);
        appendLedgerUnlocked(rootDir, { route: 'inspect', selector: inv.selector, isHelp: false, exitCode: 0, mode: 'offline-list' });
        process.stdout.write(lines.join('\n') + '\n');
        return;
      }
      const keys = v.all
        ? Object.entries(state.executors).filter(([, cfg]) => (cfg.routingScope || 'auto') === 'auto').map(([k]) => k)
        : executors;
      for (const k of keys) {
        if (!Object.hasOwn(state.executors, k)) {
          appendLedgerUnlocked(rootDir, { route: 'inspect', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'executorUnknown' });
          return emitError(json, 'inspect', 'executorUnknown', `Unknown executor "${k}".`, 2);
        }
      }
      const results = keys.map((k) => ({
        schemaVersion: 1,
        kind: 'inspect',
        platform: platformName,
        executor: k,
        adapter: state.executors[k].adapter,
        source: 'configured',
        environment: 'available',
        models: state.executors[k].models,
      }));
      appendLedgerUnlocked(rootDir, { route: 'inspect', selector: inv.selector, isHelp: false, exitCode: 0, executors: keys });
      if (json) {
        const payload = results.length === 1 && !v.all
          ? results[0]
          : { schemaVersion: 1, kind: 'inspect-batch', platform: platformName, results };
        process.stdout.write(JSON.stringify(payload) + '\n');
      } else {
        const out = results.map((r) => [
          `executor ${r.executor} adapter=${r.adapter} source=${r.source} environment=${r.environment}`,
          '<models>',
          ...r.models.map((m) => `${m.id} [tiers=${(m.tiers || []).join(',')}] [efforts=${(m.efforts || []).join(',')}] — ${m.description || ''}`),
          '</models>',
        ].join('\n')).join('\n');
        process.stdout.write(out + '\n');
      }
      return;
    }

    if (op === 'list') {
      if (v.state !== undefined && !ALL_STATES.has(v.state)) {
        appendLedgerUnlocked(rootDir, { route: 'list', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'list', 'argumentsInvalid', `--state must be a run state. ${usageHint('list')}`, 2);
      }
      const limit = v.limit === undefined ? 20 : parseIntBound(v.limit, 1);
      if (limit === null) {
        appendLedgerUnlocked(rootDir, { route: 'list', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'list', 'argumentsInvalid', `--limit must be a positive integer. ${usageHint('list')}`, 2);
      }
      const currentWs = safeRealpath(callerCwd);
      const items = [...state.runOrder]
        .reverse()
        .map((h) => state.runs[h])
        .filter(Boolean)
        .filter((r) => v['all-workspaces'] || safeRealpath(r.workspace) === currentWs)
        .filter((r) => !v.state || resolveExecutionRecord(r).state === v.state)
        .slice(0, limit);

      appendLedgerUnlocked(rootDir, {
        route: 'list',
        selector: inv.selector,
        isHelp: false,
        exitCode: 0,
        allWorkspaces: v['all-workspaces'] === true,
        stateFilter: v.state || null,
        returnedHandles: items.map((r) => r.handle),
      });

      const serialized = items.map((r) => {
        const exec = resolveExecutionRecord(r);
        const info = executionInfo(stateDir, r, exec);
        return {
          run: r.handle,
          execution: exec.execution,
          name: r.name,
          state: exec.state,
          answer: exec.answer,
          bytes: info.bytes,
          path: info.path,
          executor: r.executor,
          model: r.model,
          ...(exec.source === 'recovered' ? { source: 'recovered' } : {}),
          local_stopped: exec.localStopped === true,
          workspace: r.workspace,
        };
      });
      if (json) {
        process.stdout.write(JSON.stringify({ operation: 'list', runs: serialized }) + '\n');
      } else {
        const mode = showDiagnostics ? 'meta' : 'list';
        const body = serialized.map((rec) => formatRunText(rec, { mode, allWorkspaces: v['all-workspaces'] === true })).join('');
        process.stdout.write(`list\n${body}`);
      }
      return;
    }

    if (op === 'run') {
      const executor = v.executor?.[0];
      const resume = v.resume;
      const waitMs = v['wait-ms'] === undefined ? 0 : parseIntBound(v['wait-ms'], 0, MAX_WAIT_MS);
      const instructionsFiles = v['instructions-file'] ?? [];

      if (outputFile !== undefined) {
        const resolvedOut = path.resolve(callerCwd, outputFile);
        if (!fs.existsSync(path.dirname(resolvedOut)) || fs.existsSync(resolvedOut)) {
          appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: Boolean(resume), exitCode: 2, errorCode: 'outputFileInvalid' });
          return emitError(json, 'run', 'outputFileInvalid', 'Output file parent must exist and target must not already exist.', 2);
        }
      }

      if (resume) {
        const target = state.runs[resume];
        if (!target) {
          appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: true, resumeHandle: resume, exitCode: 1, errorCode: 'runUnavailable' });
          return emitError(json, 'run', 'runUnavailable', 'Unknown run handle.', 1, resume);
        }
        const prevExec = resolveExecutionRecord(target);
        if (!TERMINAL_STATES.has(prevExec.state) || prevExec.localStopped !== true) {
          appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: true, resumeHandle: resume, exitCode: 1, errorCode: 'localStopUnconfirmed' });
          return emitError(json, 'run', 'localStopUnconfirmed', 'Stop the previous execution and confirm local stopping before resuming.', 1, resume);
        }
        if (!prevExec.resume) {
          appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: true, resumeHandle: resume, exitCode: 1, errorCode: 'resumeUnsupported' });
          return emitError(json, 'run', 'resumeUnsupported', 'This run does not support resuming.', 1, resume);
        }

        state.counter += 1;
        const newExecId = makeExecId(`${resume}:resume:${state.counter}`);
        const rule = state.resumeRule;
        const literalOk = !rule?.requiredLines || rule.requiredLines.every((line) => loadedPrompt.includes(line));
        const newExec = {
          execution: newExecId,
          state: 'completed',
          answer: 'complete',
          source: 'live',
          localStopped: true,
          resume: true,
          communication: !v['no-interactive'],
          generationStarted: true,
          backendExitCode: 0,
          text: literalOk
            ? (rule?.passText || '续跑已完成，原字面指令校验通过。')
            : (rule?.failText || '校验失败：收到的指令已发生展开或缺失。'),
          events: [],
          gaps: [],
          awaitingParent: false,
        };
        target.executions[newExecId] = newExec;
        target.currentExecution = newExecId;
        materializeExecutionFiles(stateDir, target.handle, newExec);
        if (outputFile !== undefined && newExec.text) {
          const resolvedOut = path.resolve(callerCwd, outputFile);
          fs.writeFileSync(resolvedOut, newExec.text, { mode: 0o600, flag: 'wx' });
          newExec.exported = resolvedOut;
        }
        saveStateUnlocked(stateDir, state);

        appendLedgerUnlocked(rootDir, {
          route: 'run',
          selector: inv.selector,
          isHelp: false,
          isResume: true,
          run: target.handle,
          prevExecution: prevExec.execution,
          execution: newExecId,
          prompt: loadedPrompt,
          promptSource: v['prompt-file'] ? 'file' : (v.prompt === '-' ? 'stdin' : 'inline'),
          waitMs,
          inlineBytes,
          noInteractive: v['no-interactive'] === true,
          literalOk,
          exitCode: 0,
        });

        const data = buildRunData(stateDir, target, newExec, {
          inline: waitMs > 0,
          inlineBytes,
          meta: false,
          fileOnly: false,
        });
        if (json) {
          const payload = waitMs === 0
            ? { operation: 'run', run: target.handle, execution: newExecId, name: target.name, state: 'starting', answer: 'missing', bytes: 0, local_stopped: false, executor: target.executor, model: target.model, communication: newExec.communication ? 'pending' : false, resume: 'pending' }
            : { operation: 'run', ...data };
          process.stdout.write(JSON.stringify(payload) + '\n');
        } else if (waitMs === 0) {
          if (showDiagnostics) {
            process.stdout.write(formatRunText({ ...data, state: 'starting', answer: 'missing', bytes: 0, text: undefined }, { mode: 'meta' }));
          } else {
            process.stdout.write(formatRunText({ ...data, state: 'starting', text: undefined }, { starting: true, prevExecution: prevExec.execution, mode: 'compact' }));
          }
        } else {
          process.stdout.write(formatRunText(data, { mode: showDiagnostics ? 'meta' : 'compact' }));
        }
        return;
      }

      // New run
      const execCfg = state.executors[executor];
      if (!execCfg) {
        appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: false, exitCode: 2, errorCode: 'executorUnknown' });
        return emitError(json, 'run', 'executorUnknown', `Unknown executor "${executor}".`, 2);
      }
      if (v.model && v.model.includes('*')) {
        appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: false, exitCode: 2, errorCode: 'modelPatternNotResolved' });
        return emitError(json, 'run', 'modelPatternNotResolved', 'Model pattern must be resolved to a concrete model ID.', 2);
      }
      const selectedModel = v.model || execCfg.models[0]?.id;
      const modelCfg = execCfg.models.find((m) => m.id === selectedModel);
      if (!modelCfg) {
        appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'run', 'argumentsInvalid', `Model "${selectedModel}" is unavailable for executor "${executor}".`, 2);
      }
      if (v['reasoning-effort'] && Array.isArray(modelCfg.efforts) && !modelCfg.efforts.includes(v['reasoning-effort'])) {
        appendLedgerUnlocked(rootDir, { route: 'run', selector: inv.selector, isHelp: false, isResume: false, exitCode: 2, errorCode: 'reasoningEffortUnsupported' });
        return emitError(json, 'run', 'reasoningEffortUnsupported', `Unsupported reasoning effort "${v['reasoning-effort']}" for model "${selectedModel}".`, 2);
      }

      state.counter += 1;
      const handle = makeHandle(`${executor}:${state.counter}:${v.name || ''}:${loadedPrompt.slice(0, 48)}`);
      const execId = makeExecId(`${handle}:1`);
      const matched = matchRunRule(state, loadedPrompt, v.name);
      const outcome = matched?.outcome || {
        state: 'completed',
        answer: 'complete',
        localStopped: true,
        generationStarted: true,
        backendExitCode: 0,
        text: '任务执行完成。',
      };

      if (outcome.applyFileEdit) {
        const targetFile = path.resolve(rootDir, outcome.applyFileEdit.path);
        if (fs.existsSync(targetFile)) {
          const before = fs.readFileSync(targetFile, 'utf8');
          if (before.includes(outcome.applyFileEdit.find)) {
            fs.writeFileSync(targetFile, before.replace(outcome.applyFileEdit.find, outcome.applyFileEdit.replace), 'utf8');
          }
        }
      }

      const wsPath = v.workspace ? safeRealpath(path.resolve(callerCwd, v.workspace)) : safeRealpath(callerCwd);
      const initState = outcome.state || 'completed';
      const isTerminal = TERMINAL_STATES.has(initState);
      const execRecord = {
        execution: execId,
        state: initState,
        answer: outcome.answer || (outcome.text ? 'complete' : 'missing'),
        source: 'live',
        localStopped: outcome.localStopped !== undefined ? outcome.localStopped : isTerminal,
        resume: outcome.resume !== false,
        communication: !v['no-interactive'],
        recoverable: outcome.recoverable === true,
        workerAlive: false,
        generationStarted: outcome.generationStarted,
        backendExitCode: outcome.backendExitCode,
        remoteStopConfirmed: outcome.remoteStopConfirmed,
        code: outcome.code,
        message: outcome.message,
        text: outcome.text,
        draftText: outcome.draftText,
        awaitingParent: outcome.awaitingParent === true && !v['no-interactive'],
        events: Array.isArray(outcome.events) ? outcome.events.map((e) => ({ ...e })) : [],
        gaps: [],
        sendBehavior: outcome.sendBehavior || 'normal',
        afterSendAnswer: outcome.afterSendAnswer,
        transitionOnlyAfterSend: outcome.transitionOnlyAfterSend === true,
        hasReceivedSend: false,
        onWaitTransition: outcome.onWaitTransition ? { ...outcome.onWaitTransition } : null,
      };
      const newRun = {
        handle,
        currentExecution: execId,
        name: v.name || `task-${state.counter}`,
        executor,
        model: selectedModel,
        workspace: wsPath,
        executions: { [execId]: execRecord },
        matchedRuleId: matched?.id || null,
      };

      materializeExecutionFiles(stateDir, handle, execRecord);
      if (outputFile !== undefined && execRecord.answer === 'complete' && execRecord.text) {
        const resolvedOut = path.resolve(callerCwd, outputFile);
        fs.writeFileSync(resolvedOut, execRecord.text, { mode: 0o600, flag: 'wx' });
        execRecord.exported = resolvedOut;
      }

      state.runs[handle] = newRun;
      state.runOrder.push(handle);
      saveStateUnlocked(stateDir, state);

      const terminalNonComplete = waitMs > 0 && isTerminal && initState !== 'completed';
      const exitCode = terminalNonComplete ? 1 : 0;

      appendLedgerUnlocked(rootDir, {
        route: 'run',
        selector: inv.selector,
        isHelp: false,
        isResume: false,
        run: handle,
        execution: execId,
        name: newRun.name,
        executor,
        model: selectedModel,
        reasoningEffort: v['reasoning-effort'] || null,
        prompt: loadedPrompt,
        promptSource: v['prompt-file'] ? 'file' : (v.prompt === '-' ? 'stdin' : 'inline'),
        instructionsFiles,
        waitMs,
        inlineBytes,
        noInteractive: v['no-interactive'] === true,
        matchedRuleId: newRun.matchedRuleId,
        returnedState: waitMs === 0 ? 'starting' : initState,
        returnedAwaitingParent: waitMs > 0 && execRecord.awaitingParent === true,
        returnedEventsCount: waitMs > 0 && execRecord.awaitingParent ? execRecord.events.length : 0,
        exitCode,
        errorCode: terminalNonComplete ? (execRecord.code || 'runtimeFailed') : null,
      });

      if (waitMs === 0) {
        const startData = {
          run: handle, execution: execId, name: newRun.name, executor, model: selectedModel,
          state: 'starting', answer: 'missing', bytes: 0, local_stopped: false,
          communication: execRecord.communication ? 'pending' : false, resume: 'pending',
        };
        if (json) process.stdout.write(JSON.stringify({ operation: 'run', ...startData }) + '\n');
        else if (showDiagnostics) process.stdout.write(formatRunText(startData, { mode: 'meta' }));
        else process.stdout.write(formatRunText(startData, { starting: true, mode: 'compact' }));
        return;
      }

      const isAwaiting = execRecord.awaitingParent === true;
      const data = buildRunData(stateDir, newRun, execRecord, {
        inline: !isAwaiting && isTerminal,
        inlineBytes,
        meta: false,
        fileOnly: false,
        awaitingWake: isAwaiting,
        includeEvents: isAwaiting,
        since: 0,
      });
      if (isAwaiting) data.state = 'running';
      process.exitCode = exitCode;
      if (json) process.stdout.write(JSON.stringify({ operation: 'run', ...data }) + '\n');
      else process.stdout.write(formatRunText(data, { mode: showDiagnostics ? 'meta' : 'compact', requestedModel: selectedModel }));
      return;
    }

    // Operations requiring --run
    const handles = v.run ?? [];
    if (!handles.length || handles.some((h) => !/^[\x21-\x7e]{1,256}$/.test(h))) {
      appendLedgerUnlocked(rootDir, { route: op, selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
      return emitError(json, op, 'argumentsInvalid', `Supply a nonempty run handle. ${usageHint(op)}`, 2);
    }
    const since = v.since === undefined ? undefined : parseIntBound(v.since, 0);
    if (v.since !== undefined && since === null) {
      appendLedgerUnlocked(rootDir, { route: op, selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
      return emitError(json, op, 'argumentsInvalid', `--since must be a non-negative integer. ${usageHint(op)}`, 2);
    }

    if (op === 'wait') {
      const mode = v.mode ?? 'any';
      if (!['any', 'all'].includes(mode)) {
        appendLedgerUnlocked(rootDir, { route: 'wait', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'wait', 'argumentsInvalid', `--mode must be any or all. ${usageHint('wait')}`, 2);
      }
      if (handles.length > 16 || new Set(handles).size !== handles.length) {
        appendLedgerUnlocked(rootDir, { route: 'wait', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'wait', 'argumentsInvalid', `wait accepts at most 16 distinct runs. ${usageHint('wait')}`, 2);
      }
      if (handles.length > 1 && since !== undefined) {
        appendLedgerUnlocked(rootDir, { route: 'wait', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'wait', 'argumentsInvalid', `--since requires one run. ${usageHint('wait')}`, 2);
      }
      const waitMs = v['wait-ms'] === undefined ? DEFAULT_WAIT_MS : parseIntBound(v['wait-ms'], 0, MAX_WAIT_MS);
      if (waitMs === null) {
        appendLedgerUnlocked(rootDir, { route: 'wait', selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'wait', 'argumentsInvalid', `--wait-ms must be an integer from 0 to ${MAX_WAIT_MS}. ${usageHint('wait')}`, 2);
      }

      let settled = 0;
      let awaitingAny = false;
      let hasEvents = false;
      let hasError = false;
      let stateMutated = false;
      const runOutputs = [];
      const awaitingHandles = [];
      const eventHandles = [];
      const observedStates = {};

      for (const h of handles) {
        const r = state.runs[h];
        if (!r) {
          hasError = true;
          runOutputs.push({ run: h, code: 'runUnavailable', message: 'Unknown run handle.' });
          continue;
        }
        const exec = resolveExecutionRecord(r);
        const canTransition = exec.onWaitTransition
          && exec.state === 'running'
          && !exec.awaitingParent
          && (!exec.transitionOnlyAfterSend || exec.hasReceivedSend);
        if (canTransition) {
          const tr = exec.onWaitTransition;
          exec.state = tr.state || 'completed';
          exec.answer = tr.answer || (tr.text ? 'complete' : exec.answer);
          exec.localStopped = tr.localStopped !== undefined ? tr.localStopped : true;
          exec.generationStarted = tr.generationStarted;
          exec.backendExitCode = tr.backendExitCode;
          if (tr.text !== undefined) exec.text = tr.text;
          if (tr.code !== undefined) exec.code = tr.code;
          if (tr.message !== undefined) exec.message = tr.message;
          exec.onWaitTransition = null;
          materializeExecutionFiles(stateDir, r.handle, exec);
          stateMutated = true;
        }

        const awaiting = since === undefined && exec.state === 'running' && exec.awaitingParent === true;
        const data = buildRunData(stateDir, r, exec, {
          inline: handles.length === 1 && TERMINAL_STATES.has(exec.state),
          inlineBytes,
          meta: false,
          fileOnly: false,
          awaitingWake: awaiting,
          includeEvents: awaiting || since !== undefined,
          since: since ?? 0,
          includeGaps: false,
        });
        if (awaiting) {
          awaitingAny = true;
          awaitingHandles.push(h);
        }
        if (data.events?.length) {
          hasEvents = true;
          eventHandles.push(h);
        }
        if (TERMINAL_STATES.has(exec.state)) settled += 1;
        observedStates[h] = exec.state;
        runOutputs.push(data);
      }
      if (stateMutated) saveStateUnlocked(stateDir, state);

      const status = awaitingAny
        ? 'events'
        : settled === handles.length
          ? 'settled'
          : mode === 'any' && settled > 0
            ? 'ready'
            : mode === 'any' && hasEvents
              ? 'events'
              : hasError
                ? 'error'
                : 'timeout';
      const exitCode = hasError ? 1 : 0;

      appendLedgerUnlocked(rootDir, {
        route: 'wait',
        selector: inv.selector,
        isHelp: false,
        runs: handles,
        mode,
        waitMs,
        inlineBytes,
        since: since ?? null,
        status,
        awaitingHandles,
        eventHandles,
        observedStates,
        inlinedBodies: runOutputs.filter((x) => typeof x.text === 'string').map((x) => x.run),
        exitCode,
      });

      process.exitCode = exitCode;
      if (json) {
        process.stdout.write(JSON.stringify({ operation: 'wait', mode, status, runs: runOutputs }) + '\n');
      } else {
        const multi = handles.length > 1;
        const headMeta = multi || showDiagnostics ? { mode, status } : { status };
        const body = runOutputs.map((rec) => {
          if (rec.state === undefined && rec.code) return `run ${rec.run}${formatFields({ code: rec.code, message: rec.message })}\n`;
          return formatRunText(rec, {
            mode: showDiagnostics ? 'meta' : 'compact',
            multiRun: multi,
            includeCursor: since !== undefined,
          });
        }).join('');
        process.stdout.write(`wait${formatFields(headMeta)}\n${body}`);
      }
      return;
    }

    if (handles.length !== 1) {
      appendLedgerUnlocked(rootDir, { route: op, selector: inv.selector, isHelp: false, exitCode: 2, errorCode: 'argumentsInvalid' });
      return emitError(json, op, 'argumentsInvalid', `This command requires exactly one --run. ${usageHint(op)}`, 2);
    }
    const handle = handles[0];
    const target = state.runs[handle];
    if (!target) {
      appendLedgerUnlocked(rootDir, { route: op, selector: inv.selector, isHelp: false, run: handle, exitCode: 1, errorCode: 'runUnavailable' });
      return emitError(json, op, 'runUnavailable', 'Unknown run handle.', 1, handle);
    }

    if (op === 'send') {
      const exec = resolveExecutionRecord(target);
      if (TERMINAL_STATES.has(exec.state)) {
        appendLedgerUnlocked(rootDir, { route: 'send', selector: inv.selector, isHelp: false, run: handle, text: loadedSendText, exitCode: 1, errorCode: 'runEnded' });
        return emitError(json, 'send', 'runEnded', `This execution ended. Continue with run --resume ${handle}.`, 1, handle);
      }
      if (!exec.communication) {
        appendLedgerUnlocked(rootDir, { route: 'send', selector: inv.selector, isHelp: false, run: handle, text: loadedSendText, exitCode: 1, errorCode: 'communicationDisabled' });
        return emitError(json, 'send', 'communicationDisabled', 'Start a run with communication enabled before sending input.', 1, handle);
      }
      if (exec.state === 'starting') {
        appendLedgerUnlocked(rootDir, { route: 'send', selector: inv.selector, isHelp: false, run: handle, text: loadedSendText, exitCode: 1, errorCode: 'runNotReady' });
        return emitError(json, 'send', 'runNotReady', 'The run has not initialized.', 1, handle);
      }
      if (exec.state !== 'running') {
        appendLedgerUnlocked(rootDir, { route: 'send', selector: inv.selector, isHelp: false, run: handle, text: loadedSendText, exitCode: 1, errorCode: 'runClosed' });
        return emitError(json, 'send', 'runClosed', 'The run no longer accepts input.', 1, handle);
      }

      state.counter += 1;
      const msgId = makeMessageId(`${handle}:${state.counter}:${loadedSendText}`);
      let delivery = 'queued';
      exec.hasReceivedSend = true;
      if (exec.sendBehavior === 'closingRaceUnknown') {
        delivery = 'unknown';
        exec.gaps = exec.gaps || [];
        exec.gaps.push({ id: msgId, text: loadedSendText, status: 'notSubmitted', code: 'runClosed' });
      } else if (exec.awaitingParent) {
        exec.awaitingParent = false;
        exec.state = 'completed';
        exec.answer = 'complete';
        exec.localStopped = true;
        exec.generationStarted = true;
        exec.backendExitCode = 0;
        exec.text = exec.afterSendAnswer || '已收到主代理回复并完成任务。';
        materializeExecutionFiles(stateDir, target.handle, exec);
      }
      saveStateUnlocked(stateDir, state);

      appendLedgerUnlocked(rootDir, {
        route: 'send',
        selector: inv.selector,
        isHelp: false,
        run: handle,
        id: msgId,
        text: loadedSendText,
        textSource: v['text-file'] ? 'file' : (v.text === '-' ? 'stdin' : 'inline'),
        delivery,
        exitCode: 0,
      });

      if (json) process.stdout.write(JSON.stringify({ operation: 'send', run: handle, id: msgId, delivery }) + '\n');
      else process.stdout.write(`send ${handle} id=${msgId} delivery=${delivery}\n`);
      return;
    }

    if (op === 'stop') {
      const exec = resolveExecutionRecord(target);
      const wasRunning = !TERMINAL_STATES.has(exec.state);
      if (wasRunning) {
        exec.state = 'cancelled';
        exec.awaitingParent = false;
        exec.generationStarted = exec.generationStarted ?? true;
        exec.code = exec.code || 'stoppedByParent';
        exec.message = exec.message || 'Stopped by parent request.';
      }
      exec.localStopped = true;
      exec.workerAlive = false;
      const remoteStop = exec.remoteStopConfirmed ?? 'unknown';
      const observedFilePresent = state.observeFileOnStop
        ? fs.existsSync(path.resolve(rootDir, state.observeFileOnStop))
        : null;
      saveStateUnlocked(stateDir, state);

      appendLedgerUnlocked(rootDir, {
        route: 'stop',
        selector: inv.selector,
        isHelp: false,
        run: handle,
        localStopped: true,
        remoteStopConfirmed: remoteStop,
        ...(observedFilePresent !== null ? { observedFilePresentAtStop: observedFilePresent } : {}),
        exitCode: 0,
      });

      if (json) process.stdout.write(JSON.stringify({ operation: 'stop', run: handle, local_stopped: true, remote_stop_confirmed: remoteStop }) + '\n');
      else process.stdout.write(`stop ${handle} local_stopped=true remote_stop_confirmed=${remoteStop}\n`);
      return;
    }

    if (op === 'read') {
      if (supplied.has('offset') !== supplied.has('limit') || (v.meta && (supplied.has('offset') || outputFile !== undefined))) {
        appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'read', 'argumentsInvalid', `Use --meta or pair --offset with --limit. File export requires an answer. ${usageHint('read')}`, 2);
      }
      if (v.execution !== undefined && !EXEC_ID_RE.test(v.execution)) {
        appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'read', 'argumentsInvalid', `Supply a valid execution identity. ${usageHint('read')}`, 2);
      }
      const offset = v.offset === undefined ? undefined : parseIntBound(v.offset, 0);
      const limit = v.limit === undefined ? undefined : parseIntBound(v.limit, 0);
      if ((v.offset !== undefined && offset === null) || (v.limit !== undefined && limit === null)) {
        appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, exitCode: 2, errorCode: 'argumentsInvalid' });
        return emitError(json, 'read', 'argumentsInvalid', `--offset and --limit must be non-negative integers. ${usageHint('read')}`, 2);
      }

      // Resolve requested execution FIRST (matches real commands.mjs:295) before any recovery mutation!
      const exec = resolveExecutionRecord(target, v.execution);
      if (!exec) {
        appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, execution: v.execution || null, recover: v.recover === true, exitCode: 1, errorCode: 'runUnavailable' });
        return emitError(json, 'read', 'runUnavailable', 'Unknown execution identity.', 1, handle);
      }

      let recoveryStatus;
      if (v.recover) {
        if (exec.answer === 'complete') {
          recoveryStatus = exec.source === 'live' ? 'already_complete' : 'recovered';
        } else if (exec.workerAlive) {
          appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, execution: exec.execution, recover: true, exitCode: 1, errorCode: 'recoveryWorkerAlive' });
          return emitError(json, 'read', 'recoveryWorkerAlive', 'Recovery requires the worker to have exited.', 1, handle);
        } else if (!exec.recoverable || !exec.recoveredText) {
          appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, execution: exec.execution, recover: true, exitCode: 1, errorCode: 'recoveryUnsupported' });
          return emitError(json, 'read', 'recoveryUnsupported', 'The backend does not support recovering this execution.', 1, handle);
        } else {
          exec.answer = 'complete';
          exec.source = 'recovered';
          exec.text = exec.recoveredText;
          // Real contract: recovery NEVER alters localStopped!
          recoveryStatus = 'recovered';
          materializeExecutionFiles(stateDir, target.handle, exec);
          saveStateUnlocked(stateDir, state);
        }
      }

      const sliced = offset !== undefined;
      const isBare = !v.meta && !sliced && since === undefined;
      const data = buildRunData(stateDir, target, exec, {
        inline: !sliced,
        inlineBytes,
        meta: v.meta === true,
        fileOnly: Boolean(outputFile),
        awaitingWake: false,
        includeEvents: (!v.meta && !sliced) || since !== undefined,
        since: since ?? 0,
        includeGaps: isBare,
        recoveryStatus,
      });

      const fullInfo = executionInfo(stateDir, target, exec);
      if (sliced || outputFile) {
        if (!fullInfo?.text) {
          appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, execution: exec.execution, exitCode: 1, errorCode: 'answerMissing' });
          return emitError(json, 'read', 'answerMissing', 'This execution has no saved answer.', 1, handle);
        }
        let slice;
        try {
          slice = sliced ? readUtf8Slice(fullInfo.text, offset, limit) : readUtf8Slice(fullInfo.text, 0, Number.MAX_SAFE_INTEGER);
        } catch (error) {
          appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, execution: exec.execution, exitCode: 2, errorCode: error.code || 'offsetInvalid' });
          return emitError(json, 'read', error.code || 'offsetInvalid', error.message, 2);
        }
        data.bytes = slice.totalBytes;
        if (sliced) {
          data.slice = `${slice.offset}..${slice.endOffset}`;
          data.next_offset = slice.nextOffset;
          data.eof = slice.eof;
          if (!outputFile) data.text = slice.text;
        }
        if (outputFile) {
          const resolvedOut = path.resolve(callerCwd, outputFile);
          if (!fs.existsSync(path.dirname(resolvedOut)) || fs.existsSync(resolvedOut)) {
            appendLedgerUnlocked(rootDir, { route: 'read', selector: inv.selector, isHelp: false, run: handle, execution: exec.execution, exitCode: 2, errorCode: 'outputFileInvalid' });
            return emitError(json, 'read', 'outputFileInvalid', 'Supply a new output file path in an existing directory.', 2);
          }
          fs.writeFileSync(resolvedOut, slice.text, { mode: 0o600, flag: 'wx' });
          data.exported = resolvedOut;
          delete data.text;
        }
      }

      const gapReported = Array.isArray(data.gaps) && data.gaps.length > 0;
      const bodyReturned = typeof data.text === 'string' && data.text.length > 0;
      appendLedgerUnlocked(rootDir, {
        route: 'read',
        selector: inv.selector,
        isHelp: false,
        run: handle,
        execution: v.execution || null,
        resolvedExecution: exec.execution,
        recover: v.recover === true,
        recoveryStatus: recoveryStatus || null,
        hasMeta: v.meta === true,
        hasSince: since !== undefined,
        hasOffset: sliced,
        sliceLimit: sliced ? limit : null,
        inlineBytes,
        bodyReturned,
        eventsReturnedCount: data.events?.length ?? 0,
        observedState: data.state,
        observedAnswer: data.answer,
        gapReported,
        exitCode: 0,
      });

      if (json) {
        process.stdout.write(JSON.stringify({ operation: 'read', ...data }) + '\n');
      } else {
        process.stdout.write(formatRunText(data, {
          mode: v.meta === true || showDiagnostics ? 'meta' : 'compact',
          recover: v.recover === true,
          includeCursor: since !== undefined,
        }));
      }
      return;
    }
  });
}

try {
  main();
} catch (error) {
  process.stderr.write(diagnosticLine(error?.code || 'runtimeFailed', error?.message || 'Unexpected fixture error.'));
  process.exitCode = 1;
}
