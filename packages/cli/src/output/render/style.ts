import stringWidth from 'string-width';
import type { CliExecutionContextInput } from '../../commands/runtime.js';
import type { CellValue, SemanticTone } from './document.js';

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

export function normalizeRenderOptions(options: boolean | Partial<RenderOptions>): RenderOptions {
  const resolved = typeof options === 'boolean' ? { verbose: options } : options;
  const tty = resolved.tty ?? false;
  const width = resolved.width ?? 100;
  return {
    verbose: resolved.verbose ?? false,
    color: resolved.color ?? false,
    tty,
    width: tty ? Math.min(120, Math.max(60, Number.isFinite(width) ? Math.floor(width) : 100)) : 100,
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

export function cellText(cell: CellValue): string {
  if (typeof cell === 'string') return plainText(cell);
  return plainText(cell.text + (cell.suffix?.text ?? ''));
}

export function renderCell(cell: CellValue, color: boolean): string {
  if (typeof cell === 'string') return plainText(cell);
  return paint(plainText(cell.text), cell.tone ?? 'default', color, cell.bold)
    + (cell.suffix ? paint(plainText(cell.suffix.text), cell.suffix.tone ?? 'default', color, cell.suffix.bold) : '');
}

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export function truncateWidth(value: string, width: number): string {
  if (width <= 0) return '';
  if (stringWidth(value) <= width) return value;
  let result = '';
  let used = 0;
  for (const { segment } of segmenter.segment(value)) {
    const length = stringWidth(segment);
    if (used + length > width - 1) break;
    result += segment;
    used += length;
  }
  return result.trimEnd() + '…';
}

function wrapLine(value: string, width: number): string[] {
  const lines: string[] = [];
  let rest = value.trim();
  while (stringWidth(rest) > width) {
    let used = 0;
    let end = 0;
    let wordEnd = 0;
    for (const { segment, index } of segmenter.segment(rest)) {
      if (/^\s+$/u.test(segment)) wordEnd = index;
      const length = stringWidth(segment);
      if (used + length > width) break;
      used += length;
      end = index + segment.length;
    }
    // Prefer a word boundary, but let wide, unspaced descriptions (e.g. CJK)
    // wrap at grapheme boundaries instead of producing almost-empty lines.
    if (wordEnd > 0 && stringWidth(rest.slice(0, wordEnd)) >= width / 2) end = wordEnd;
    if (!end) end = [...segmenter.segment(rest)][0]!.segment.length;
    lines.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).trimStart();
  }
  lines.push(rest);
  return lines;
}

export function wrapText(value: string, width: number, verbose: boolean, truncate = false): string[] {
  const lines = value.split('\n').flatMap((line) => wrapLine(line, Math.max(1, width)));
  if (verbose || !truncate || lines.length <= 2) return lines;
  return [lines[0]!, truncateWidth(lines[1]! + '…', width)];
}

export interface TableColumn {
  key: string;
  label?: string;
  align?: 'left' | 'right';
  flexWrap?: boolean;
  truncate?: boolean;
}

function renderLine(cell: CellValue, line: string, color: boolean): string {
  return line === cellText(cell) ? renderCell(cell, color)
    : typeof cell === 'string' ? line : paint(line, cell.tone ?? 'default', color, cell.bold);
}

export function renderTable(
  columns: TableColumn[],
  rows: Array<Record<string, CellValue>>,
  options: RenderOptions,
  emptyText?: string,
): string[] {
  if (!rows.length) return emptyText ? [plainText(emptyText)] : [];
  const header = (col: TableColumn): string => (col.label ?? col.key).toUpperCase();
  const flex = options.tty ? columns.find((col) => col.flexWrap) : undefined;
  const widths = columns.map((col) => Math.max(stringWidth(header(col)), ...rows.flatMap((row) =>
    cellText(row[col.key] ?? '').split('\n').map((line) => stringWidth(line)))));
  const flexIndex = flex ? columns.indexOf(flex) : -1;
  const remaining = options.width - columns.reduce((sum, _, index) =>
    sum + (index === flexIndex ? 0 : widths[index]!), 0) - 2 * (columns.length - 1);
  const stacked = flexIndex !== -1 && remaining < 24;
  if (flexIndex !== -1 && !stacked) widths[flexIndex] = Math.min(widths[flexIndex]!, remaining);
  const shown = columns.flatMap((col, index) => stacked && index === flexIndex ? [] : [{ col, width: widths[index]! }]);
  function padded(text: string, length: number, rendered: string, right: boolean): string {
    const pad = ' '.repeat(Math.max(0, length - stringWidth(text)));
    return right ? pad + rendered : rendered + pad;
  }
  const headerLine = shown.map(({ col, width }) => padded(header(col), width,
    paint(header(col), 'muted', options.color), col.align === 'right')).join('  ').trimEnd();
  const body = rows.flatMap((row) => {
    const cells = shown.map(({ col, width }) => ({
      cell: row[col.key] ?? '', col, width,
      lines: options.tty && col.flexWrap
        ? wrapText(cellText(row[col.key] ?? ''), width, options.verbose, Boolean(col.truncate))
        : cellText(row[col.key] ?? '').split('\n'),
    }));
    const result = Array.from({ length: Math.max(1, ...cells.map(({ lines }) => lines.length)) }, (_, index) =>
      cells.map(({ cell, col, width, lines }) => {
        const line = lines[index] ?? '';
        return padded(line, width, renderLine(cell, line, options.color), col.align === 'right');
      }).join('  ').trimEnd());
    if (stacked && flex) {
      const cell = row[flex.key] ?? '';
      if (cellText(cell)) result.push(...wrapText(cellText(cell), options.width - 2, options.verbose, Boolean(flex.truncate))
        .map((line) => '  ' + renderLine(cell, line, options.color)));
    }
    return result;
  });
  return [headerLine, ...body];
}
