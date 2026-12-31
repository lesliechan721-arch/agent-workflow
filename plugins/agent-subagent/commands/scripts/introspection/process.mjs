import { spawn } from 'node:child_process';
import path from 'node:path';
import { maskProxyText, proxyCredentials } from '../runtime/adapter-environment.mjs';
import { RuntimeError } from '../runtime/contracts.mjs';
import { INTROSPECTION_MAX_BYTES } from './protocol.mjs';

export { resolveProbeExecutable } from './executable.mjs';

export const INTROSPECTION_TIMEOUT_MS = 15_000;
export const INTROSPECTION_TIMEOUT_HINT = 'This can happen during cold start or slow remote model catalog fetches; retry inspect or omit --model to use backend defaults.';
export const INTROSPECTION_TIMEOUT_MESSAGE = `The read-only backend probe timed out. ${INTROSPECTION_TIMEOUT_HINT}`;
const probeError = (code, message) => new RuntimeError(code, message);
const timeoutError = () => probeError('introspectionTimeout', INTROSPECTION_TIMEOUT_MESSAGE);
const containmentError = () => probeError('introspectionContainmentFailed', 'The probe process tree could not be contained.');

function utf8Tail(text, maxBytes) {
  const bytes = Buffer.from(text);
  let start = bytes.length - maxBytes;
  if (start <= 0) return text;
  // Drop continuation bytes when the budget starts inside a code point.
  while ((bytes[start] & 0xc0) === 0x80) start++;
  return bytes.toString('utf8', start);
}

// A streaming consumer may send more requests and return a value to stop.
// One-shot consumers close stdin on launch and receive the bounded stdout.
export async function runProbeProcess(invocation, {
  cwd, env, signal = AbortSignal.timeout(INTROSPECTION_TIMEOUT_MS),
  input, onLine, gracefulStop = false, maxOutputBytes = INTROSPECTION_MAX_BYTES, maxStderrBytes = 0, containment,
  platform = process.platform, killProcess = process.kill,
} = {}) {
  if (signal.aborted) throw timeoutError();
  const childEnv = invocation.env ?? env ?? process.env;
  const credentials = proxyCredentials(childEnv);
  const mask = (value) => {
    if (!credentials.length) return value;
    // JSON escapes disappear before matching. Only values can be rewritten,
    // even if a credential happens to be a protocol key such as "result".
    try {
      return JSON.stringify(JSON.parse(value, (_, entry) =>
        typeof entry === 'string' ? maskProxyText(entry, credentials) : entry));
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      return maskProxyText(value, credentials);
    }
  };
  const windowsJob = Boolean(containment) && process.platform === 'win32';
  const ownedGroup = Boolean(containment) && !windowsJob;
  let { command, args } = invocation;
  if (windowsJob) {
    let helper;
    try { helper = await containment.windowsJobExecutable(); }
    catch { throw containmentError(); }
    if (typeof helper !== 'string' || !path.isAbsolute(helper)) throw containmentError();
    const config = { schemaVersion: 1, executable: command, args, parentPid: process.pid };
    command = helper;
    args = ['--config', Buffer.from(JSON.stringify(config)).toString('base64url')];
  }
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(timeoutError()); return; }
    const launchError = () => probeError('introspectionSpawnFailed', 'The probe executable could not be started.');
    let child;
    try {
      child = spawn(command, args, {
        cwd, env: childEnv, shell: false, windowsHide: true, detached: ownedGroup,
        stdio: [input === undefined && !onLine ? 'ignore' : 'pipe', 'pipe', maxStderrBytes > 0 ? 'pipe' : 'ignore'],
      });
    } catch { reject(launchError()); return; }
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    const stderrDecoder = maxStderrBytes > 0 ? new TextDecoder('utf-8') : null;
    const chunks = [];
    let size = 0, pending = '', stderr = '', failure, result, stopping = false;
    let groupState = ownedGroup ? 'owned' : 'unmanaged';
    const stopGroup = (phase) => {
      if (!child.pid || (groupState !== 'owned' && groupState !== 'unconfirmed')) return;
      // Darwin can deny a signal to a group containing only zombies. After
      // reaping, check for absence without signaling a possibly reused PGID.
      const checking = groupState === 'unconfirmed';
      try {
        killProcess(-child.pid, checking ? 0 : 'SIGKILL');
        groupState = checking ? 'failed' : 'done';
      } catch (error) {
        if (error.code === 'ESRCH') groupState = 'done';
        else if (platform === 'darwin' && error.code === 'EPERM' && phase !== 'close') groupState = 'unconfirmed';
        else groupState = 'failed';
      }
      if (groupState === 'failed') failure = containmentError();
    };
    const stop = (error) => {
      if (stopping) return;
      stopping = true;
      failure ??= error;
      child.stdin?.end();
      stopGroup('stop');
      if (child.pid && groupState !== 'done' &&
          child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      // Descendants can inherit stdio. Release local pipes and let AW's
      // outer process group or Job clean up the rest of the tree.
      child.stdout?.destroy();
      child.stderr?.destroy();
    };
    const abort = () => stop(timeoutError());
    const send = (frame) => child.stdin.write(`${JSON.stringify(frame)}\n`);
    const readLine = (line) => {
      result = onLine(mask(line.replace(/\r$/, '')), send);
      if (result !== undefined) {
        if (gracefulStop) child.stdin.end();
        else stop();
      }
    };
    const outputError = () => probeError('introspectionOutputInvalid', 'The probe did not return valid UTF-8 output in its expected format.');
    child.once('error', () => {
      if (child.pid) { stop(launchError()); return; }
      // A spawn error without a PID can arrive without a close notification.
      stopping = true;
      failure ??= launchError();
      signal.removeEventListener('abort', abort);
      child.stdin?.destroy();
      child.stdout?.destroy();
      child.stderr?.destroy();
      reject(failure);
    });
    if (ownedGroup) child.once('exit', () => stopGroup('exit'));
    child.stdin?.on('error', (error) => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') stop(probeError('introspectionInputFailed', 'The probe input could not be delivered.'));
    });
    child.stderr?.on('error', () => {});
    child.stderr?.on('data', (chunk) => {
      stderr = utf8Tail(stderr + stderrDecoder.decode(chunk, { stream: true }), maxStderrBytes);
    });
    child.stdout?.on('error', () => stop(outputError()));
    child.stdout?.on('data', (chunk) => {
      if (stopping || result !== undefined) return;
      size += chunk.length;
      if (size > maxOutputBytes) {
        stop(probeError('introspectionOutputTooLarge', 'The probe output exceeds its byte limit.'));
        return;
      }
      if (!onLine) { chunks.push(chunk); return; }
      try {
        const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
        pending = lines.pop();
        for (const line of lines) {
          readLine(line);
          if (stopping || result !== undefined) break;
        }
      } catch (error) { stop(error instanceof RuntimeError ? error : outputError()); }
    });
    child.once('close', (code, exitSignal) => {
      signal.removeEventListener('abort', abort);
      if (groupState === 'unconfirmed') stopGroup('close');
      if (failure) { reject(failure); return; }
      // The verified Windows helper reserves exit codes 250 and 251.
      if (windowsJob && (code === 250 || code === 251)) { reject(containmentError()); return; }
      try {
        if (onLine && !stopping && result === undefined) {
          const tail = pending + decoder.decode();
          if (tail) readLine(tail);
        }
        if (stderrDecoder) stderr = utf8Tail(stderr + stderrDecoder.decode(), maxStderrBytes);
        resolve({ stdout: onLine ? '' : mask(decoder.decode(Buffer.concat(chunks, size))), ...(maxStderrBytes > 0 ? { stderr: mask(stderr) } : {}), code, signal: exitSignal, result });
      } catch (error) { reject(error instanceof RuntimeError ? error : outputError()); }
    });
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) { abort(); return; }
    if (onLine && input !== undefined) child.stdin?.write(input);
    else if (!onLine && input !== undefined) child.stdin?.end(input);
  });
}
