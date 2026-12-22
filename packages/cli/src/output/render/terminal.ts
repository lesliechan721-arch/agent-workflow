import type { CliExecutionContextInput } from '../../commands/runtime.js';
import type { SemanticTone } from './document.js';

export interface RenderOptions {
  verbose: boolean;
  color: boolean;
  tty: boolean;
  width: number;
}

export interface TerminalCapabilities {
  stdoutIsTty: boolean;
  stderrIsTty: boolean;
  stdoutColumns: number;
  stderrColumns: number;
  colorStdout: boolean;
  colorStderr: boolean;
  isCi: boolean;
  isDumbTerm: boolean;
}

export function resolveColorEnabled(input: {
  isTty: boolean;
  env: NodeJS.ProcessEnv;
  noColor?: boolean;
  json?: boolean;
  isolated?: boolean;
}): boolean {
  if (input.isolated || input.noColor || input.json || input.env.FORCE_COLOR === '0') return false;
  if (input.env.FORCE_COLOR) return true;
  if (input.env.NO_COLOR) return false;
  return input.isTty && input.env.TERM !== 'dumb';
}

export function resolveTerminalCapabilities(input: {
  options: CliExecutionContextInput;
  env: NodeJS.ProcessEnv;
  noColor?: boolean;
  json?: boolean;
}): TerminalCapabilities {
  const { options, env, noColor, json } = input;
  const stdoutIsolated = Boolean(options.io?.stdout && !options.stdout);
  const stderrIsolated = Boolean(options.io?.stderr && !options.promptOutputSink);
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.promptOutputSink ?? process.stderr;
  const stdoutIsTty = !stdoutIsolated && Boolean(stdout.isTTY);
  const stderrIsTty = !stderrIsolated && Boolean(stderr.isTTY);
  const columns = (stream: { columns?: number }): number =>
    Number.isSafeInteger(stream.columns) && stream.columns! > 0 ? stream.columns! : 100;
  return {
    stdoutIsTty, stderrIsTty,
    get stdoutColumns() { return stdoutIsolated ? 100 : columns(stdout); },
    get stderrColumns() { return stderrIsolated ? 100 : columns(stderr); },
    colorStdout: resolveColorEnabled({ isTty: stdoutIsTty, env, noColor, json, isolated: stdoutIsolated }),
    colorStderr: resolveColorEnabled({ isTty: stderrIsTty, env, noColor, json, isolated: stderrIsolated }),
    isCi: env.CI === '1' || env.CI === 'true' || env.CI === 'yes',
    isDumbTerm: env.TERM === 'dumb',
  };
}

const tones: Record<SemanticTone, string> = {
  default: '', success: '32', warning: '33', error: '31', muted: '2', accent: '36',
};

// Product strings may contain escape/control characters. Keep them visible as
// text instead of letting them act as terminal instructions.
export function plainText(value: string): string {
  return value.replace(/\r\n/gu, '\n').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/gu, (character) =>
    '\\x' + character.charCodeAt(0).toString(16).padStart(2, '0'));
}

export function paint(text: string, tone: SemanticTone, color: boolean, bold = false): string {
  const code = [bold ? '1' : '', tones[tone]].filter(Boolean).join(';');
  return color && code && text ? `\x1b[${code}m${text}\x1b[0m` : text;
}
