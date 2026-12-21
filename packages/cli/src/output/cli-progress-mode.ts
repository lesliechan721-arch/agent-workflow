import type { TerminalCapabilities } from './render/terminal.js';

export type CliProgressMode =
  | { kind: 'silent' }
  | { kind: 'tty'; width: number; color: boolean; delayMs: number; throttleMs: number }
  | { kind: 'lines'; readStartDelayMs: number };

export function resolveCliProgressMode(input: {
  json: boolean; verbose: boolean; noProgress: boolean; bypass: boolean; capabilities: TerminalCapabilities;
}): CliProgressMode {
  const { json, verbose, noProgress, bypass, capabilities } = input;
  const nonInteractive = !capabilities.stderrIsTty || capabilities.isCi || capabilities.isDumbTerm;
  if (noProgress || bypass || (!verbose && (json || nonInteractive))) return { kind: 'silent' };
  if (json || nonInteractive) {
    return { kind: 'lines', readStartDelayMs: 200 };
  }
  return { kind: 'tty', get width() { return capabilities.stderrColumns; }, color: capabilities.colorStderr, delayMs: 200, throttleMs: 100 };
}
