import { fail } from './contracts.mjs';
import { summarizeDiagnostics } from './diagnostics.mjs';
import { terminal } from './store.mjs';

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
  if (showDiagnostics) return selected;
  const summary = summarizeDiagnostics(selected);
  const mirror = selected.find(({ code }) => code === 'mirrorOutputFailed');
  if (!mirror || !summary.some(({ code }) => code === 'diagnosticsSummarized')) return summary;
  return [mirror, ...summary.filter(({ code }) => code !== 'mirrorOutputFailed')];
}

function compactFields(data, { multiRun, requestedModel, communicationUnsupported, mirrorOutputFailed, recover, includeCursor }) {
  const ended = terminal(data.state);
  const failed = ended && data.state !== 'completed';
  const mirrorFailed = mirrorOutputFailed || data.diagnostics?.some(({ code }) => code === 'mirrorOutputFailed');
  return {
    name: multiRun ? data.name : undefined,
    state: data.state,
    answer: ended || data.answer !== 'missing' ? data.answer : undefined,
    bytes: data.bytes > 0 ? data.bytes : undefined,
    path: mirrorFailed || (data.text === undefined && data.slice === undefined && !data.exported) ? data.path : undefined,
    exported: data.exported,
    slice: data.slice, next_offset: data.next_offset, eof: data.eof,
    local_stopped: ended && data.local_stopped !== true ? false : undefined,
    source: data.source === 'recovered' ? data.source : undefined,
    recovery_status: recover ? data.recovery_status : undefined,
    model: data.model !== requestedModel ? data.model : undefined,
    communication: communicationUnsupported ? 'unsupported' : undefined,
    resume: data.resume === false ? false : undefined,
    generation_started: failed || data.generation_started === false ? data.generation_started : undefined,
    backend_exit_code: failed || Number.isInteger(data.backend_exit_code) && data.backend_exit_code !== 0
      ? data.backend_exit_code : undefined,
    remote_stop_confirmed: failed || data.remote_stop_confirmed === false ? data.remote_stop_confirmed : undefined,
    code: data.code, message: data.message,
    awaiting_parent: data.awaiting_parent,
    next_since: data.awaiting_parent || data.events?.length || includeCursor ? data.next_since : undefined,
  };
}

function listFields(data, allWorkspaces) {
  return {
    name: data.name, state: data.state, answer: data.answer,
    bytes: data.bytes > 0 ? data.bytes : undefined, path: data.path,
    executor: data.executor, model: data.model,
    source: data.source === 'recovered' ? data.source : undefined,
    local_stopped: terminal(data.state) && data.local_stopped !== true ? false : undefined,
    workspace: allWorkspaces ? data.workspace : undefined,
  };
}

function formatRunText(receipt, options) {
  const { run, text, events, gaps, diagnostics, initialization, ...metadata } = receipt;
  if (options.starting) return `run ${run}${fields({ state: metadata.state, prev_execution: options.prevExecution })}\n`;
  const projected = options.mode === 'meta' ? metadata
    : options.mode === 'list' ? listFields(metadata, options.allWorkspaces) : compactFields(receipt, options);
  let output = `run ${run}${fields(projected)}\n`;
  if (initialization) output += `initialization ${JSON.stringify(initialization)}\n`;
  for (const entry of diagnostics ?? []) output += `diagnostic${fields(entry)}\n`;
  for (const event of events ?? []) output += `event${fields(event)}\n`;
  for (const gap of gaps ?? []) output += `input${fields(gap)}\n`;
  return text === undefined ? output : `${output}---\n${text}`;
}

export function response(request, data, exitCode = 0, presentation = {}) {
  const { operation, json } = request;
  const options = {
    mode: request.showDiagnostics || request.meta ? 'meta' : operation === 'list' ? 'list' : 'compact',
    recover: request.recover, includeCursor: request.since !== undefined, allWorkspaces: request.allWorkspaces,
  };
  let text;
  if (json) text = `${JSON.stringify({ operation, ...data })}\n`;
  else if (data.runs) {
    const { runs, ...metadata } = data;
    const multiRun = runs.length > 1;
    if (operation === 'wait' && !multiRun && options.mode === 'compact') delete metadata.mode;
    text = `${operation}${fields(metadata)}\n` + runs.map((run) => formatRunText(run, {
      ...options, ...presentation.runs?.get(run.run), multiRun,
    })).join('');
  } else if (operation === 'run' || operation === 'read') {
    text = formatRunText(data, {
      ...options, ...presentation, starting: operation === 'run' && request.waitMs === 0 && exitCode === 0 && options.mode === 'compact',
    });
  }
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
