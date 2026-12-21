import { renderShellCommand } from '../equivalent-command.js';
import { paint, plainText, type RenderOptions } from './terminal.js';

export interface HelpData {
  command: string;
  usage: string;
  description: string;
  arguments: Array<{
    name: string;
    required: boolean;
    variadic: boolean;
    description: string;
    format?: string;
    choices?: string[] | null;
  }>;
  options: Array<{
    flags: string;
    description: string;
    scope: 'command' | 'global';
    required: boolean;
    repeatable: boolean;
    choices: string[] | null;
    defaultValue?: string | number | boolean;
    conflicts: string[];
  }>;
  commands: Array<{ command: string; name: string; description: string; passthroughExitCode?: boolean }>;
  resultSchema: {
    schemaVersion: 2;
    statuses: ['success', 'partial', 'blocked', 'failed'];
    exitCodes: Record<'0' | '1' | '2' | '3' | '4', string>;
    signalExitCodes?: Record<'130' | '143', string>;
    passthroughExitCode?: boolean;
  };
  rules: string[];
  effects: string[];
  examples: string[][];
}

export function renderHelpText(data: HelpData, options: Pick<RenderOptions, 'color'> = { color: false }): string {
  const lines = ['Usage: ' + plainText(data.usage)];
  if (data.description) lines.push('', plainText(data.description));
  const section = (heading: string, body: string[]): void => {
    if (body.length) lines.push('', paint(heading + ':', 'default', options.color, true), ...body.map((line) => '  ' + plainText(line)));
  };
  const rows = (entries: Array<[string, string]>): string[] => {
    const width = Math.max(0, ...entries.map(([label]) => label.length));
    return entries.map(([label, description]) => label.padEnd(width + 2) + description);
  };
  const argumentRows = data.arguments.map(({ name, required, variadic, description, format, choices }): [string, string] => [
    (required ? '<' : '[') + name + (variadic ? '...' : '') + (required ? '>' : ']'),
    [description, format ? 'Format: ' + format : '', choices?.length ? 'Choices: ' + choices.join(', ') : ''].filter(Boolean).join('  '),
  ]);
  const optionRows = (entries: HelpData['options']): string[] => rows(entries.map((option) => [
    option.flags, [
      option.description,
      option.required ? '[required]' : '',
      option.repeatable ? '(repeatable)' : '',
      option.choices?.length ? '(choices: ' + option.choices.join(', ') + ')' : '',
      option.defaultValue === undefined ? '' : '(default: ' + option.defaultValue + ')',
    ].filter(Boolean).join(' '),
  ]));

  const root = data.command === 'aw';
  const passthrough = data.resultSchema.passthroughExitCode;
  const globals = data.options.filter((option) => option.scope === 'global');
  section('Commands', rows(data.commands.map(({ name, description, passthroughExitCode }) =>
    [name, passthroughExitCode ? description + ' [passthrough]' : description])));
  section('Arguments', rows(argumentRows));
  if (!root) section('Options', optionRows(data.options.filter((option) => option.scope === 'command')));
  if (root) {
    section('Global Options', optionRows(data.options));
    const codes = (entries: Record<string, string>): string => Object.entries(entries).map(([code, label]) => code + ' ' + label).join(' · ');
    section('Automation & Exit Codes', [
      ...data.rules,
      codes(data.resultSchema.exitCodes),
      ...(data.resultSchema.signalExitCodes ? ['Controlled signals: ' + codes(data.resultSchema.signalExitCodes)] : []),
    ]);
  } else if (passthrough) {
    section('Help Query Options', optionRows(globals));
  } else if (data.commands.length) {
    section('Global Options', [
      globals.map(({ flags }) => flags).join(', '),
      "Run 'aw --help' for global options & exit codes, or add '--help --json' for structured help.",
    ]);
  } else {
    section('Global Options', optionRows(globals));
  }
  if (!root) section('Rules', data.rules);
  section('Effects', data.effects);
  section('Examples', data.examples.map((argv) => '$ ' + renderShellCommand(argv, 'posix')));
  return lines.join('\n') + '\n';
}
