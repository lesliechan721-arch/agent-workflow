import fs from 'node:fs/promises';

export function receipt(response) {
  try { return JSON.parse(response.stdout); }
  catch { return {}; }
}

function resultDetails(response, data) {
  const state = data.state;
  const code = data.error?.code ?? data.code;
  return {
    exitCode: Number.isSafeInteger(response.exit) ? response.exit : null,
    state: ['starting', 'running', 'closing', 'completed', 'failed', 'cancelled', 'unknown'].includes(state) ? state : 'unavailable',
    runtimeCode: /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(code ?? '') ? code : 'unavailable',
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
      fileCode: ['ENOENT', 'EPERM', 'EACCES', 'EBUSY', 'EISDIR'].includes(error.code) ? error.code : 'unavailable' });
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
    value = await command(['wait', '--run', response.handle, '--timeout-ms', String(Math.min(1000, remaining))]);
  }
}
