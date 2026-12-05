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
  acp: { defaultCommand: null, launchArgs: [] },
};

export class AdapterError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const text = (value) => typeof value === 'string' && value.isWellFormed() && !value.includes('\0');
export const identifier = (value) => text(value) && value.trim() && [...value].length <= 256 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);

export function resolveLaunch(argv, request) {
  if (argv.length !== 2 || argv[0] !== '--preset' || !Object.hasOwn(PRESETS, argv[1])) {
    throw new AdapterError('executorInvalid', 'Select a declared ACP preset.');
  }
  const preset = PRESETS[argv[1]];
  const options = Object.hasOwn(request, 'options') ? request.options : {};
  if (!object(options) || Object.keys(options).some((key) => !['command', 'inspectMode', 'acpMode'].includes(key))) {
    throw new AdapterError('adapterArgumentConflict', 'ACP options are command, inspectMode and acpMode.');
  }
  const { command = preset.defaultCommand, inspectMode = 'probe', acpMode } = options;
  if (!text(command) || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(command) ||
      !(path.isAbsolute(command) || /^[^\s/\\:<>|?*"']+$/u.test(command) && !['.', '..'].includes(command))) {
    throw new AdapterError('executorInvalid', 'Set options.command to an executable name or absolute path.');
  }
  if (!['probe', 'static'].includes(inspectMode) || acpMode !== undefined && !identifier(acpMode)) {
    throw new AdapterError('adapterArgumentConflict', 'Set inspectMode to probe or static and use a valid ACP mode ID.');
  }
  if (!Array.isArray(request.args) || !request.args.every(text) || !text(request.workspace) || !path.isAbsolute(request.workspace)) {
    throw new AdapterError('protocolInvalid', 'The Adapter workspace or arguments are invalid.');
  }
  if (preset.forbiddenArgs?.some((flag) => request.args.some((arg) => arg === flag || arg.startsWith(`${flag}=`)))) {
    throw new AdapterError('adapterArgumentConflict', 'The preset forbids overriding its process isolation arguments.');
  }
  return { command, args: [...preset.launchArgs, ...request.args], cwd: request.workspace, inspectMode, acpMode };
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
