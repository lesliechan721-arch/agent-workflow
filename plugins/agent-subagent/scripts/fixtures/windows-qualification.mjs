import fs from 'node:fs/promises';

export async function confirmOwnedTreesStopped(records, observeTable) {
  if (!Array.isArray(records)) return false;
  const identities = [];
  for (const meta of records) {
    if (meta?.localTreeStopped !== true || !Array.isArray(meta.processes)) return false;
    for (const identity of [meta.worker, ...meta.processes]) {
      if (!Number.isSafeInteger(identity?.pid) || identity.pid <= 0 || identity.pid > 0xffffffff ||
          typeof identity.started !== 'string' || !/^\d{1,20}$/.test(identity.started)) return false;
      identities.push(identity);
    }
  }
  if (identities.length === 0) return true;
  const requiredPids = [...new Set(identities.map(({ pid }) => pid))];
  const table = await observeTable(requiredPids);
  return identities.every(({ pid, started }) => !table.some((row) => row.pid === pid && row.started === started));
}

const resultStates = new Set(['starting', 'running', 'closing', 'completed', 'failed', 'cancelled', 'unknown', 'unavailable']);
const fileCodes = new Set(['ENOENT', 'EPERM', 'EACCES', 'EBUSY', 'EISDIR', 'unavailable']);
const validRuntimeCode = (code) => typeof code === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/u.test(code);

export function qualificationFailureDetails(error) {
  const result = {};
  const details = error?.details;
  if (details && typeof details === 'object' && !Array.isArray(details)) {
    if (Number.isSafeInteger(details.exitCode) || details.exitCode === null) result.exitCode = details.exitCode;
    if (resultStates.has(details.state)) result.state = details.state;
    if (validRuntimeCode(details.runtimeCode)) result.runtimeCode = details.runtimeCode;
    if (typeof details.textMatches === 'boolean') result.textMatches = details.textMatches;
    if (typeof details.exported === 'boolean') result.exported = details.exported;
    if (Number.isSafeInteger(details.bytes)) result.bytes = details.bytes;
    if (fileCodes.has(details.fileCode)) result.fileCode = details.fileCode;
  }
  const failure = error?.nativeFailure;
  if (failure && typeof failure === 'object' && !Array.isArray(failure)) {
    const nativeFailure = {};
    for (const key of ['operation', 'reason', 'detail']) {
      const value = failure[key];
      if (typeof value === 'string' && /^[a-z][A-Za-z0-9]{1,31}$/u.test(value)) nativeFailure[key] = value;
    }
    if (Number.isSafeInteger(failure.exitCode)) nativeFailure.exitCode = failure.exitCode;
    if (Object.keys(nativeFailure).length) result.nativeFailure = nativeFailure;
  }
  return result;
}

export function receipt(response) {
  try { return JSON.parse(response.stdout); }
  catch { return {}; }
}

function resultDetails(response, data) {
  const state = data.state;
  const code = data.error?.code ?? data.code;
  return {
    exitCode: Number.isSafeInteger(response.exit) ? response.exit : null,
    state: resultStates.has(state) ? state : 'unavailable',
    runtimeCode: validRuntimeCode(code) ? code : 'unavailable',
  };
}

function resultFailure(code, details) {
  throw Object.assign(new Error(code), { code, details });
}

export function checkQualificationResult(response, expectedText) {
  const data = receipt(response);
  const details = { ...resultDetails(response, data), textMatches: data.text === expectedText };
  if (response.exit !== 0) resultFailure('resultReadFailed', details);
  if (details.state !== 'completed') resultFailure('resultStateMismatch', details);
  if (!details.textMatches) resultFailure('resultTextMismatch', details);
  return details;
}

export async function checkQualificationExport(response, outputFile, expectedText) {
  const data = receipt(response);
  const details = { ...resultDetails(response, data), exported: data.exported === outputFile, bytes: data.bytes };
  if (response.exit !== 0) resultFailure('resultExportFailed', details);
  if (!details.exported || details.bytes !== Buffer.byteLength(expectedText)) resultFailure('resultExportReceiptMismatch', details);
  let text;
  try { text = await fs.readFile(outputFile, 'utf8'); }
  catch (error) {
    resultFailure('resultExportReadFailed', { ...details,
      fileCode: fileCodes.has(error.code) ? error.code : 'unavailable' });
  }
  if (text !== expectedText) resultFailure('resultExportTextMismatch', details);
  return { ...details, textMatches: true };
}

export const qualificationAdapter = String.raw`
import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
let backend, closed, finishing = false;
const emit = (value) => process.stdout.write(JSON.stringify({ protocolVersion: 8, ...value }) + '\n');
const hardStop = setTimeout(() => process.exit(4), 305000);
let timer;
async function finish(cancelled) {
  if (finishing) return;
  finishing = true; clearInterval(timer); clearTimeout(hardStop);
  if (backend?.connected) backend.send('finish');
  const backendExitCode = backend ? await closed : null;
  if (!cancelled) emit({ type: 'answer', text: '跨卷最终答案。\r\n第二行。\n' });
  emit({ type: 'closing', reason: cancelled ? 'cancelled' : 'completed' });
  emit({ type: 'result', state: cancelled ? 'cancelled' : 'completed', generationStarted: !!backend, backendExitCode,
    ...(cancelled ? { code: 'fixtureStopped', remoteStopConfirmed: true } : {}) });
  process.exit(0);
}
for await (const line of readline.createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    await fs.writeFile(process.env.FIXTURE_OBSERVED, JSON.stringify({ prompt: frame.prompt, workspace: frame.workspace, cwd: process.cwd() }));
    backend = spawn(process.execPath, ['-e', "setTimeout(()=>process.exit(4),300000);process.on('message',()=>process.exit(0));process.on('disconnect',()=>process.exit(0))"],
      { env: process.env, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], detached: false });
    closed = new Promise((resolve) => backend.once('close', resolve));
    emit({ type: 'ready', initialization: { environment: { status: 'available' }, capabilities: { communication: { status: 'enabled', transport: 'mcp', passiveDelivery: 'in-turn' }, resume: { status: frame.resume ? 'unsupported' : 'disabled' }, recovery: { status: 'unsupported' } } } });
    timer = setInterval(async () => { if (await fs.stat(process.env.FIXTURE_FINISH).catch(() => null)) await finish(false); }, 30);
  } else if (frame.type === 'message') {
    await fs.writeFile(process.env.FIXTURE_INPUT, JSON.stringify({ text: frame.text }));
    emit({ type: 'delivery', id: frame.id, status: 'submitted' });
    emit({ type: 'message', text: frame.text });
  } else if (frame.type === 'stop') await finish(true);
}
if (!finishing) await finish(true);
`;

export async function waitForCommunication(response, command, { timeoutMs = 60000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let value = response;
  for (;;) {
    const data = receipt(value);
    const run = data.runs?.[0] ?? data;
    if (['completed', 'failed', 'cancelled', 'unknown'].includes(run.state) || value.exit !== 0) {
      resultFailure('readinessFailed', resultDetails(value, run));
    }
    if (run.state === 'running' && run.communication === true) return;
    const remaining = deadline - Date.now();
    if (remaining <= 0) resultFailure('commandTimeout', resultDetails(value, run));
    value = await command(['wait', '--run', response.handle, '--wait-ms', String(Math.min(1000, remaining))]);
  }
}
