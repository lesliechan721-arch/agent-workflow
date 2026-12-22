import stringWidth from 'string-width';
import type { CellValue } from './document.js';
import { paint, plainText, type RenderOptions } from './terminal.js';

export {
  paint,
  plainText,
  resolveColorEnabled,
  resolveTerminalCapabilities,
  type RenderOptions,
  type TerminalCapabilities,
} from './terminal.js';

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
