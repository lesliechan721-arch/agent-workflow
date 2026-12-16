import { fail } from '../runtime/contracts.mjs';
import { checkArguments, rejectOption } from './arguments.mjs';

export const PI_THINKING_LEVELS = Object.freeze(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

const owned = ['--mode', '--print', '-p', '--continue', '-c', '--resume', '-r', '--session', '--session-id',
  '--fork', '--export', '--list-models', '--tui-mode', '--help', '-h', '--version', '-v'];
const booleans = ['--no-session', '--no-tools', '--no-builtin-tools', '--no-extensions', '--no-mcp', '--no-skills',
  '--no-prompt-templates', '--no-themes', '--no-context-files', '--verbose', '--approve', '--no-approve', '--offline'];
const values = ['--agent-dir', '--session-dir', '--provider', '--model', '--api-key', '--system-prompt',
  '--append-system-prompt', '--name', '--models', '--tools', '--exclude-tools', '--thinking', '--extension',
  '--skill', '--prompt-template', '--theme', '--use-theme'];
const singleDashBooleans = ['-nt', '-nbt', '-ne', '-ns', '-np', '-nc', '-na', '-a'];
const singleDashValues = ['-xt', '-t', '-e', '-n'];
const list = (value) => value.split(',').map((item) => item.trim()).filter(Boolean);
const modifier = (item) => /^[+-]/u.test(item);

function piOptions(args) {
  const options = [];
  checkArguments(args, {
    owned, booleans, values, singleDashBooleans, singleDashValues, exactSingleDash: true,
    onOption(name, value, index) {
      const takesValue = values.includes(name) || singleDashValues.includes(name);
      const flag = booleans.includes(name) || singleDashBooleans.includes(name);
      const toolList = name === '--tools' || name === '-t';
      const emptyList = toolList || name === '--exclude-tools' || name === '-xt';
      const promptLiteral = args[index] !== name && (name === '--system-prompt' || name === '--append-system-prompt');
      if (takesValue && (value === undefined || (!value && !emptyList) || value.startsWith('--') ||
          owned.includes(value) || value === '-' || (!toolList && !promptLiteral && value.startsWith('-')))) {
        fail('adapterArgumentConflict', `Provide a value for ${name}.`);
      }
      if (flag && args[index] !== name) rejectOption(name);
      if (!takesValue && !flag && args[index] === name && value?.startsWith('@')) rejectOption(name);
      if (toolList) {
        const entries = list(value);
        if (entries.some(modifier) && entries.some((item) => !modifier(item) || item.includes('*'))) {
          fail('adapterArgumentConflict', 'Use plain Pi tool patterns or only exact +name and -name entries.');
        }
      }
      options.push({ name, value: takesValue ? value : undefined, index });
    },
  });
  return options;
}

export function checkPiArguments({ args, permissionMode = 'default', execution = {} }) {
  if (permissionMode !== 'default') fail('permissionModeUnavailable', 'Pi supports only the default permission mode.');
  const { model, reasoningEffort } = execution;
  if (reasoningEffort !== undefined && !PI_THINKING_LEVELS.includes(reasoningEffort)) {
    fail('reasoningEffortUnsupported', 'Choose a supported Pi thinking level.');
  }
  for (const { name, value } of piOptions(args)) {
    if (model !== undefined && (name === '--model' || name === '--provider')) rejectOption(name);
    if (reasoningEffort === undefined) continue;
    if (name === '--thinking') rejectOption(name);
    if (name === '--model' && value.includes(':') && PI_THINKING_LEVELS.includes(value.slice(value.lastIndexOf(':') + 1))) {
      rejectOption(name);
    }
  }
}

export function extractPiArgs(args, allowFlags) {
  const result = [];
  for (let index = 0; index < args.length && args[index] !== '--'; index++) {
    const arg = args[index];
    const [name] = arg.split('=', 1);
    if (!allowFlags.includes(name)) {
      if (arg === name && (values.includes(name) || singleDashValues.includes(name))) index++;
      continue;
    }
    const value = arg === name ? args[++index] : arg.slice(name.length + 1);
    if (!value || value.startsWith('-')) fail('adapterArgumentConflict', `Provide a directory for ${name}.`);
    result.push(name, value);
  }
  return result;
}

function matchesTool(pattern, name) {
  const parts = pattern.split('*');
  if (parts.length === 1) return pattern === name;
  const prefix = parts.shift();
  const suffix = parts.pop();
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
  let offset = prefix.length;
  for (const part of parts) {
    const start = name.indexOf(part, offset);
    if (start < 0) return false;
    offset = start + part.length;
  }
  return offset <= name.length - suffix.length;
}

function toolPolicy(options, toolNames) {
  const selection = options.findLast(({ name }) => name === '--tools' || name === '-t');
  const exclusion = options.findLast(({ name }) => name === '--exclude-tools' || name === '-xt');
  const tools = list(selection?.value ?? '');
  const excluded = list(exclusion?.value ?? '');
  const allowlistMode = Boolean(selection) && !tools.some(modifier);
  const denied = options.some(({ name }) => name === '--no-tools' || name === '-nt') ||
    toolNames.some((tool) => excluded.some((pattern) => matchesTool(pattern, tool)) ||
      (!allowlistMode && tools.findLast((entry) => entry.slice(1) === tool)?.startsWith('-')));
  return { selection, tools, denied, allowlistMode };
}

export function analyzePiToolRestrictions(args, toolNames) {
  const { denied, allowlistMode } = toolPolicy(piOptions(args), toolNames);
  return { denied, allowlistMode };
}

export function buildPiArgs({ args, execution = {}, sessionId }, { extensionPath, commTools = [] } = {}) {
  const options = piOptions(args);
  const { selection, tools, denied, allowlistMode } = toolPolicy(options, commTools);
  const result = ['--mode', 'rpc'];
  // Consume the private bridge environment before user extension factories run.
  if (extensionPath && !denied) result.push('--extension', extensionPath);
  let cursor = 0;
  for (const option of options) {
    const { index, name, value } = option;
    if (value === undefined) continue;
    result.push(...args.slice(cursor, index), name);
    if (option === selection && allowlistMode && !denied && commTools.length) {
      const missing = commTools.filter((tool) => !tools.some((pattern) => matchesTool(pattern, tool)));
      result.push([...tools, ...missing].join(','));
    } else result.push(value);
    cursor = index + (args[index] === name ? 2 : 1);
  }
  result.push(...args.slice(cursor));
  if (sessionId) result.push('--session', sessionId);
  if (execution.model) result.push('--model', execution.model);
  if (execution.reasoningEffort) result.push('--thinking', execution.reasoningEffort);
  return result;
}
