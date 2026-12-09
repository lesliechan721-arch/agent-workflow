import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';

const PRESETS = {
  opencode: { defaultCommand: 'opencode', launchArgs: ['acp'] },
  copilot: { defaultCommand: 'copilot', launchArgs: ['--acp'] },
  grok: { defaultCommand: 'grok', launchArgs: ['agent', '--no-leader', 'stdio'], forbiddenArgs: ['--leader'] },
  agy: { defaultCommand: 'agy', launchArgs: ['acp'] },
  gemini: { defaultCommand: 'gemini', launchArgs: ['--acp'] },
  kimi: { defaultCommand: 'kimi', launchArgs: ['acp'] },
  qwen: { defaultCommand: 'qwen', launchArgs: ['--acp'] },
  kiro: { defaultCommand: 'kiro-cli', launchArgs: ['acp'] },
  custom: { launchArgs: [] },
};

export class AdapterError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const isAcpPreset = (value) => typeof value === 'string' && Object.hasOwn(PRESETS, value);
export const isAcpCommand = (value) => typeof value === 'string' && value.isWellFormed()
  && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value)
  && (path.isAbsolute(value) || /^[^\s/\\:<>|?*"']+$/u.test(value) && !['.', '..'].includes(value));
export const isAcpInspectMode = (value) => ['probe', 'static'].includes(value);
export const defaultAcpCommand = (preset) => PRESETS[preset].defaultCommand;

export function resolveLaunch({ acp, args, permissionMode, workspace }) {
  const { preset, command } = acp;
  const { launchArgs, forbiddenArgs = [] } = PRESETS[preset];
  const fullAccessFlag = '--dangerously-skip-permissions';
  const managedFlags = preset === 'agy' ? [fullAccessFlag] : forbiddenArgs;
  if (managedFlags.some((flag) => args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)))) {
    throw new AdapterError('adapterArgumentConflict', 'The ACP preset controls its process isolation and permission flags.');
  }
  const managedArgs = preset === 'agy' && permissionMode === 'full-access' ? [fullAccessFlag] : [];
  return { preset, command, args: [...launchArgs, ...managedArgs, ...args], cwd: workspace };
}

export async function executableAvailable({ command, cwd }) {
  const directories = path.isAbsolute(command)
    ? ['']
    : (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  const extension = path.extname(command).toLowerCase();
  if (process.platform === 'win32' && extension && !['.exe', '.com'].includes(extension)) return false;
  const suffixes = process.platform === 'win32' && !extension ? ['.exe', '.com'] : [''];
  for (const directory of directories) {
    for (const suffix of suffixes) {
      const candidate = path.isAbsolute(command)
        ? command + suffix
        : path.resolve(cwd, directory, command + suffix);
      try {
        if (!(await stat(candidate)).isFile()) continue;
        await access(candidate, constants.X_OK);
        return true;
      } catch { /* Continue the PATH search. */ }
    }
  }
  return false;
}
