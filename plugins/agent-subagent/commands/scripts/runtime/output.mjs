import { fail } from './contracts.mjs';
import { summarizeDiagnostics } from './diagnostics.mjs';

export const DEFAULT_INLINE_BYTES = 6144;
export const MAX_INLINE_BYTES = 32768;

const routineDiagnostics = new Set(['codexExecutableSelected', 'communicationPermissionExisting',
  'communicationPermissionAdded', 'communicationPermissionSession', 'profileFieldIrrelevant', 'hookTrustBypassed']);

const fields = (record) => Object.entries(record).filter(([, value]) => value !== undefined)
  .map(([key, value]) => ` ${key}=${typeof value === 'string' && (!value || /[\s"\\\p{Cc}]/u.test(value)) ? JSON.stringify(value) : value}`).join('');

export function diagnostic(code, message, run) {
  return `diagnostic${fields({ code, run, message })}\n`;
}

export function runDiagnostics(run, recovery, showDiagnostics) {
  const { snapshot, result } = run;
  const diagnostics = [...(snapshot.diagnostics ?? []), ...(result?.diagnostics ?? []), ...(recovery?.diagnostics ?? [])];
  const environment = snapshot.initialization?.environment;
  if (environment?.status === 'unavailable' && !diagnostics.some(({ code }) => code === environment.code)) {
    diagnostics.push({ code: environment.code, message: 'The executor environment is unavailable. Repair the executor and start a new run.' });
  }
  const seen = new Set();
  const selected = diagnostics.filter(({ code, message, field }) => {
    const key = JSON.stringify([code, message, field]);
    if (seen.has(key) || !showDiagnostics && routineDiagnostics.has(code)) return false;
    seen.add(key);
    return true;
  });
  return showDiagnostics ? selected : summarizeDiagnostics(selected);
}

function runText(receipt) {
  const { run, text, events, gaps, diagnostics, initialization, ...metadata } = receipt;
  let output = `run ${run}${fields(metadata)}\n`;
  if (initialization) output += `initialization ${JSON.stringify(initialization)}\n`;
  for (const entry of diagnostics ?? []) output += `diagnostic${fields(entry)}\n`;
  for (const event of events ?? []) output += `event${fields(event)}\n`;
  for (const gap of gaps ?? []) output += `input${fields(gap)}\n`;
  return text === undefined ? output : `${output}---\n${text}`;
}

export function response(request, data, exitCode = 0) {
  const { operation, json } = request;
  let text;
  if (json) text = `${JSON.stringify({ operation, ...data })}\n`;
  else if (data.runs) {
    const { runs, ...metadata } = data;
    text = `${operation}${fields(metadata)}\n` + runs.map(runText).join('');
  } else if (operation === 'run' || operation === 'read') text = runText(data);
  else {
    const { run, ...metadata } = data;
    text = `${operation} ${run}${fields(metadata)}\n`;
  }
  return { text, exitCode };
}

export function errorResponse(request, error, exitCode) {
  const { code, message, recoveryActions, run } = error;
  if (request.json && request.operation !== 'inspect') {
    return { text: `${JSON.stringify({ operation: request.operation, error: { code, message, run, recoveryActions } })}\n`, exitCode };
  }
  return { text: '', diagnostic: diagnostic(code, message, run), exitCode };
}

export async function writeChunk(stream, text) {
  if (stream.destroyed || stream.writableEnded) fail('outputFailed', 'The output stream is closed.');
  await new Promise((resolve, reject) => {
    const onError = (error) => { stream.off('error', onError); reject(error); };
    stream.once('error', onError);
    stream.write(text, 'utf8', (error) => {
      stream.off('error', onError);
      if (error) reject(error); else resolve();
    });
  });
}
