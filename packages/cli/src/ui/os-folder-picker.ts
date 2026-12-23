import { spawn } from 'node:child_process';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { availability, directory } from './fs-browse.js';
import { ApiError } from './request.js';
import type { PickDirectoryResult } from './ui-contract.js';

interface PickerChild {
  readonly pid?: number;
  stdout: Readable;
  once(event: 'close', handler: (code: number | null) => void): void;
  once(event: 'error', handler: (error: Error) => void): void;
  kill(signal: 'SIGKILL'): boolean;
}

export type SpawnPicker = (tool: string, args: string[], options: {
  env: NodeJS.ProcessEnv; windowsHide: true; shell: false; stdio: ['ignore', 'pipe', 'ignore'];
}) => PickerChild;

interface PickerOptions {
  env: NodeJS.ProcessEnv;
  cwd: string;
  initialDirectory?: string;
  prompt?: string;
  signal?: AbortSignal;
  platform?: NodeJS.Platform;
  spawnPicker?: SpawnPicker;
}

const appleScript = `on run argv
  try
    set initialFolder to POSIX file (item 2 of argv) as alias
    return POSIX path of (choose folder with prompt (item 1 of argv) default location initialFolder)
  on error number -128
    return ""
  end try
end run`;

const powerShell = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$dialog = New-Object System.Windows.Forms.FolderBrowserDialog
try {
  $dialog.Description = $env:AW_PICKER_PROMPT
  $dialog.SelectedPath = $env:AW_PICKER_INITIAL
  if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
    [Console]::WriteLine($dialog.SelectedPath)
  }
} finally { $dialog.Dispose() }`;

interface Invocation { tool: string; args: string[]; env: NodeJS.ProcessEnv }

function invocations({ cwd, platform = process.platform, env, prompt = 'Choose a folder', initialDirectory = cwd }: PickerOptions): Invocation[] {
  if (platform === 'darwin') return [{ tool: 'osascript', args: ['-e', appleScript, '--', prompt, initialDirectory], env }];
  if (platform === 'win32') return ['powershell.exe', 'pwsh'].map(tool => ({
    tool, args: ['-NoProfile', '-NonInteractive', '-STA', '-Command', powerShell],
    env: { ...env, AW_PICKER_PROMPT: prompt, AW_PICKER_INITIAL: initialDirectory },
  }));
  if (platform === 'linux' && (env.DISPLAY || env.WAYLAND_DISPLAY)) return [
    { tool: 'zenity', args: ['--file-selection', '--directory', '--title', prompt, '--filename', initialDirectory + '/'], env },
    { tool: 'kdialog', args: ['--getexistingdirectory', initialDirectory, '--title', prompt], env },
  ];
  return [];
}

// null means the user cancelled. Only unavailable tools should trigger another attempt.
function openDialog({ tool, args, env }: Invocation, signal: AbortSignal, spawnPicker: SpawnPicker) {
  return new Promise<string | null | undefined>(resolve => {
    let child: PickerChild;
    try { child = spawnPicker(tool, args, { env, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { resolve(undefined); return; }
    const kill = () => child.kill('SIGKILL');
    signal.addEventListener('abort', kill, { once: true });
    let output = '';
    let failed = false;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', chunk => { output += chunk; });
    child.stdout.on('error', () => { failed = true; });
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', kill);
      if (failed) resolve(undefined);
      else if (code === 0) resolve(output.replace(/\r?\n$/u, '') || null);
      else if (code === 1 && (tool === 'zenity' || tool === 'kdialog')) resolve(null);
      else resolve(undefined);
    };
    child.once('error', () => {
      failed = true;
      if (!child.pid) finish(null);
    });
    child.once('close', finish);
  });
}

let picking = false;

export async function pickDirectory(options: PickerOptions): Promise<PickDirectoryResult> {
  if (picking) throw new ApiError('pickerInProgress', 409);
  picking = true;
  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), 120_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout.signal]) : timeout.signal;
  try {
    for (const invocation of invocations(options)) {
      if (signal.aborted) return { status: 'cancelled' };
      const selected = await openDialog(invocation, signal, options.spawnPicker ?? spawn);
      if (timeout.signal.aborted) return { status: 'unavailable', reason: 'timeout' };
      if (signal.aborted || selected === null) return { status: 'cancelled' };
      if (selected === undefined) continue;
      if (!path.isAbsolute(selected)) throw new ApiError('directoryUnavailable');
      const root = await directory(selected, options.cwd);
      return { status: 'selected', path: root, isRepository: await availability(root) === 'ready' };
    }
    return { status: 'unavailable', reason: 'noDesktopDialogTool' };
  } finally {
    clearTimeout(timer);
    picking = false;
  }
}
