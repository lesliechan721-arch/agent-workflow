import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { fail } from '../../commands/scripts/runtime/contracts.mjs';
import { windowsPowerShellEnvironment } from '../../commands/scripts/introspection/executable.mjs';

const execFileAsync = promisify(execFile);
const DEFAULT_TIMEOUT_MS = 30000;

function windowsPowerShell() {
  const root = Object.entries(process.env).find(([name]) => name.toLowerCase() === 'systemroot')?.[1];
  if (!root || !path.isAbsolute(root)) fail('platformUnavailable', 'The Windows system directory is unavailable.');
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function classifyFailure(error, started, timeoutMs, phase = 'execute') {
  const systemCode = ['ENOENT', 'EACCES', 'EPERM', 'ENOMEM', 'EAGAIN', 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'].includes(error.code) ? error.code : null;
  const reason = phase === 'parse' ? 'invalidJson'
    : systemCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'outputLimit'
      : error.killed === true ? 'timeout'
        : systemCode !== null ? 'launchFailed'
          : Number.isSafeInteger(error.code) ? 'processExit' : 'executionFailed';
  // Native errors can contain commands, inputs and raw output. Expose only
  // fixed categories and scalar process evidence.
  return {
    operation: 'windowsOperation', phase, reason, elapsedMs: Math.round(performance.now() - started), timeoutMs,
    exitCode: Number.isSafeInteger(error.code) ? error.code : null, systemCode,
    signal: ['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGABRT', 'SIGBREAK'].includes(error.signal) ? error.signal : null,
    killed: error.killed === true,
  };
}

function hasPayload(input) {
  if (input === undefined) return false;
  if (input !== null && typeof input === 'object' && !Array.isArray(input)) return Object.keys(input).length > 0;
  return true;
}

// Test/qualification-only Windows PowerShell 5.1 oracle. Only fixed program
// text reaches PowerShell; JSON data is passed via base64 environment value.
export function createWindowsOperation({ execute = execFileAsync } = {}) {
  let warmed = false;
  return async function windowsOperation(source, input = {}, operation = 'other', {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    retryOnColdStartTimeout = true,
  } = {}) {
    const executable = windowsPowerShell();
    const withInput = hasPayload(input);
    const script = [
      "$ErrorActionPreference = 'Stop'",
      '[Environment]::SetEnvironmentVariable("PSModulePath", [IO.Path]::Combine($PSHOME, "Modules"), "Process")',
      '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
      ...(withInput ? ['$data = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:AW_SUBAGENT_PLATFORM_INPUT)) | ConvertFrom-Json'] : []),
      source,
    ].join('\n');
    const args = ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
    const baseEnv = Object.fromEntries(
      Object.entries(windowsPowerShellEnvironment(process.env)).filter(([name]) => name.toLowerCase() !== 'aw_subagent_platform_input'),
    );
    const env = {
      ...baseEnv,
      ...(withInput ? { AW_SUBAGENT_PLATFORM_INPUT: Buffer.from(JSON.stringify(input)).toString('base64') } : {}),
      AW_SUBAGENT_NATIVE_OPERATION: operation,
    };
    const maxAttempts = !warmed && retryOnColdStartTimeout ? 2 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const started = performance.now();
      let phase = 'execute';
      try {
        const pending = execute(executable, args, {
          shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, env,
        });
        pending?.child?.stdin?.on?.('error', () => {});
        pending?.child?.stdin?.end();
        const { stdout } = await pending;
        phase = 'parse';
        const parsed = stdout.trim() ? JSON.parse(stdout) : null;
        warmed = true;
        return parsed;
      } catch (error) {
        const diagnostic = classifyFailure(error, started, timeoutMs, phase);
        if (!warmed && attempt < maxAttempts && diagnostic.reason === 'timeout') continue;
        fail('platformOperationFailed', `A native Windows identity, access-control, or process operation failed. ${JSON.stringify(diagnostic)}`);
      }
    }
  };
}

export const windowsOperation = createWindowsOperation();
