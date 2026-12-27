import stringWidth from 'string-width';
import { diagnosticLocation, type CommandResult, type Confirmation, type Diagnostic } from '../public-result.js';
import { HOST_PERMISSION_ADDITIONAL_IMPACT } from '../component-delivery.js';
import { renderShellCommand } from '../equivalent-command.js';
import {
  type RenderOptions, type TableColumn, paint, plainText, renderCell, renderTable,
} from './style.js';

export type SemanticTone = 'default' | 'success' | 'warning' | 'error' | 'muted' | 'accent';
interface CellSpan {
  text: string;
  tone?: SemanticTone;
  bold?: boolean;
}
export type CellValue = string | (CellSpan & { suffix?: CellSpan });
export interface KeyValue {
  label: string;
  value: CellValue;
}
export interface ListItem {
  marker?: CellValue;
  text: CellValue;
  sublines?: CellValue[];
}
export type DocumentBlock =
  | { kind: 'kv'; pairs: KeyValue[] }
  | { kind: 'table'; columns: TableColumn[]; rows: Array<Record<string, CellValue>>; emptyText?: string }
  | { kind: 'list'; items: ListItem[] }
  | { kind: 'note'; tone: SemanticTone; text: string }
  | { kind: 'raw'; lines: string[] };
export interface DocumentSection {
  title?: string;
  blocks: DocumentBlock[];
}
export interface ResultDocument {
  title?: string;
  summary?: KeyValue[];
  sections: DocumentSection[];
  confirmationHeader?: string;
}
export type ViewProjector = (result: CommandResult<object>, options: RenderOptions) => ResultDocument;

function renderKeyValues(pairs: KeyValue[], options: RenderOptions): string[] {
  if (!pairs.length) return [];
  const width = Math.min(Math.max(...pairs.map(({ label }) => stringWidth(label))) + 2, 18);
  return pairs.flatMap(({ label, value }) => {
    const lines = renderCell(value, options.color).split('\n');
    const indent = Math.max(width, stringWidth(label) + 2);
    return [
      paint(label, 'muted', options.color) + ' '.repeat(indent - stringWidth(label)) + lines[0],
      ...lines.slice(1).map((line) => ' '.repeat(indent) + line),
    ];
  });
}

function renderList(items: ListItem[], options: RenderOptions): string[] {
  const { color } = options;
  return items.flatMap(({ marker, text, sublines }) => {
    const lines = renderCell(text, color).split('\n');
    return [
      '  ' + (marker ? renderCell(marker, color) + ' ' : '') + lines[0],
      ...[...lines.slice(1), ...(sublines ?? []).flatMap((value) => renderCell(value, color).split('\n'))]
        .map((line) => '    ' + line),
    ];
  });
}

function renderBlock(block: DocumentBlock, options: RenderOptions): string[] {
  switch (block.kind) {
    case 'kv': return renderKeyValues(block.pairs, options);
    case 'table': return renderTable(block.columns, block.rows, options, block.emptyText);
    case 'list': return renderList(block.items, options);
    case 'raw': return block.lines.flatMap((line) => plainText(line).split('\n'));
    case 'note': return [block.text.startsWith('Tip:') ? paint('Tip:', 'muted', options.color) + plainText(block.text.slice(4))
      : paint(plainText(block.text), block.tone, options.color)];
  }
}

function renderSection(section: DocumentSection, options: RenderOptions): string[] {
  const body = section.blocks.flatMap((block) => renderBlock(block, options));
  if (!body.length) return [];
  return section.title ? [paint(plainText(section.title), 'default', options.color, true), ...body] : body;
}

export function subjectText(subject: Diagnostic['subject']): string {
  if (!subject) return '';
  return [subject.sourceId && subject.pluginId ? subject.sourceId + ' · ' + subject.pluginId : subject.sourceId ?? subject.pluginId,
    [subject.target, subject.scope].filter(Boolean).join('/'), subject.field].filter(Boolean).join(' · ');
}

const impacts: Confirmation['effects'][number]['impact'][] = ['shared', 'user-wide', 'unknown', 'selected-scope'];
function confirmationSection(result: CommandResult<object>, options: RenderOptions): string[] {
  const data = result.data as { confirmation?: Confirmation | null; configWrite?: string };
  if (data.confirmation === null && typeof data.configWrite === 'string' && result.diagnostics.some(({ code }) =>
    code === 'operationInterrupted' || code === 'processCleanupUnconfirmed')) {
    return [paint('Confirmation:', 'muted', options.color) + ' not prepared'];
  }
  if (!data.confirmation?.required) return [];
  const { confirmation } = data;
  const items: ListItem[] = [];
  for (const impact of impacts) for (const effect of confirmation.effects) {
    if (effect.impact !== impact || (effect.code === HOST_PERMISSION_ADDITIONAL_IMPACT && confirmation.provided)) continue;
    const position = subjectText(effect.subject);
    const sublines = position ? [effect.message] : [];
    if (effect.actionLevel) sublines.push(`Effect ${effect.actionLevel}`);
    if (effect.versionChange) sublines.push(`Version ${effect.versionChange.from ?? 'unknown'} → ${effect.versionChange.to ?? 'unknown'}`);
    if (effect.affectedLocalConsumers?.length) sublines.push(`Affected local consumers · ${effect.affectedLocalConsumers.join(', ')}`);
    items.push({
      marker: { text: '[' + impact + ']', tone: impact === 'selected-scope' ? 'muted' : 'warning' },
      text: position || effect.message, sublines,
    });
  }
  const lines = [
    paint('Confirmation', 'default', options.color, true),
    ...(confirmation.provided ? ['  Confirmed with --yes.'] : []),
    ...renderList(items, options),
  ];
  return lines;
}

const severityStyles = {
  error: { title: 'Errors', symbol: '×', tone: 'error' },
  warning: { title: 'Warnings', symbol: '!', tone: 'warning' },
  info: { title: 'Notes', symbol: '·', tone: 'muted' },
} as const;

function diagnosticKey(diagnostic: Diagnostic): string {
  const { subject } = diagnostic;
  return JSON.stringify([diagnostic.code, diagnostic.severity, subject?.sourceId, subject?.pluginId,
    subject?.target, subject?.scope, subject?.field, diagnostic.message]);
}

function diagnosticCauseKey(diagnostic: Diagnostic): string {
  return JSON.stringify([diagnostic.code, diagnostic.severity, diagnostic.message]);
}

function diagnosticMetadata(details: readonly NonNullable<Diagnostic['detail']>[]): string[] {
  const metadata = new Set<string>();
  for (const detail of details) {
    if (detail.path) metadata.add('Location: ' + diagnosticLocation(detail));
    if (detail.configKey) metadata.add('Config key: ' + detail.configKey);
    if (detail.fieldKeys?.length) metadata.add('Config fields: ' + [...detail.fieldKeys].sort().join(', '));
    if (detail.reasonCode) metadata.add('Reason: ' + detail.reasonCode);
  }
  return [...metadata];
}

function collapsedSubjectsLabel(subjects: readonly string[]): string {
  if (subjects.length <= 1) return subjects[0] ?? '';
  if (subjects.length <= 3) return `${subjects.length} subjects: ${subjects.join(', ')}`;
  return `${subjects.length} subjects; e.g. ${subjects.slice(0, 3).join(', ')}, +${subjects.length - 3} more`;
}

function diagnosticSections(diagnostics: Diagnostic[], options: RenderOptions): string[][] {
  // Deduplicate repeated emissions for the same subject first so duplicate notices
  // retain every safe metadata line without inflating distinct-subject counts.
  const perSubject = new Map<string, { diagnostic: Diagnostic; details: NonNullable<Diagnostic['detail']>[] }>();
  for (const diagnostic of diagnostics) {
    const key = diagnosticKey(diagnostic);
    const entry = perSubject.get(key) ?? { diagnostic, details: [] };
    if (diagnostic.detail) entry.details.push(diagnostic.detail);
    perSubject.set(key, entry);
  }
  const renderedGroups: Array<{ diagnostic: Diagnostic; subjects: string[]; details: NonNullable<Diagnostic['detail']>[] }> = [];
  if (options.verbose) {
    for (const { diagnostic, details } of perSubject.values()) {
      const position = subjectText(diagnostic.subject);
      renderedGroups.push({ diagnostic, subjects: position ? [position] : [], details });
    }
  } else {
    const byCause = new Map<string, { diagnostic: Diagnostic; subjects: Array<NonNullable<Diagnostic['subject']>>; details: NonNullable<Diagnostic['detail']>[] }>();
    for (const { diagnostic, details } of perSubject.values()) {
      const key = diagnosticCauseKey(diagnostic);
      const entry = byCause.get(key) ?? { diagnostic, subjects: [], details: [] };
      if (diagnostic.subject && subjectText(diagnostic.subject)) entry.subjects.push(diagnostic.subject);
      entry.details.push(...details);
      byCause.set(key, entry);
    }
    for (const { diagnostic, subjects, details } of byCause.values()) {
      const labels = subjects.map(subjectText);
      const seen = new Set<string>();
      const repeated = new Set<string>();
      for (const label of labels) {
        if (seen.has(label)) repeated.add(label);
        seen.add(label);
      }
      renderedGroups.push({ diagnostic, details, subjects: subjects.map(({ pluginId, sourceId, target, scope, field }, index) =>
        repeated.has(labels[index]!) ? [
          pluginId && 'plugin ' + pluginId, sourceId && 'source ' + sourceId, target && 'target ' + target,
          scope && 'scope ' + scope, field && 'field ' + field,
        ].filter(Boolean).join(' · ') : labels[index]!,
      ) });
    }
  }
  return (['error', 'warning', 'info'] as const).flatMap((severity) => {
    const style = severityStyles[severity];
    const items: ListItem[] = [];
    for (const { diagnostic, subjects, details } of renderedGroups) {
      if (diagnostic.severity !== severity) continue;
      const position = collapsedSubjectsLabel(subjects);
      const metadata = diagnosticMetadata(details);
      items.push({
        marker: { text: style.symbol + ' [' + diagnostic.code + ']', tone: style.tone },
        text: position || diagnostic.message,
        sublines: [...(position ? [diagnostic.message] : []), ...metadata],
      });
    }
    return items.length ? [renderSection({ title: style.title, blocks: [{ kind: 'list', items }] }, options)] : [];
  });
}

function nextSection(result: CommandResult<object>, options: RenderOptions): string[] {
  return renderSection({ title: 'Next', blocks: [{
    kind: 'list', items: result.nextActions.map((action): ListItem => action.kind === 'manual'
      ? { marker: '•', text: action.message }
      : {
        marker: { text: '$', tone: 'muted' },
        text: {
          text: renderShellCommand(action.argv, 'posix'), tone: 'accent',
          ...(action.requiresConfirmation ? { suffix: { text: '  (requires --yes)', tone: 'muted' } } : {}),
        },
        ...(action.reason.trim() ? { sublines: [{ text: action.reason.trim(), tone: 'muted' }] } : {}),
      }),
  }] }, options);
}

const badges = {
  success: { text: '✓ SUCCESS', tone: 'success' },
  partial: { text: '! PARTIAL', tone: 'warning' },
  blocked: { text: '! BLOCKED', tone: 'warning' },
  failed: { text: '× FAILED', tone: 'error' },
} as const;

export function renderResultDocument(result: CommandResult<object>, document: ResultDocument, options: RenderOptions): string {
  const badge = badges[result.status];
  const title = document.title ?? (result.command ?? 'Command').replaceAll('.', ' ');
  const header = paint(badge.text, badge.tone, options.color, true) + '  ' + paint(plainText(title), 'default', options.color, true);
  const sections = [
    [header],
    renderKeyValues(document.summary ?? [], options),
    ...document.sections.map((section) => renderSection(section, options)),
    confirmationSection(result, options),
    ...diagnosticSections(result.diagnostics, options),
    nextSection(result, options),
  ];
  return sections.filter((section) => section.length)
    .map((section) => section.map((line) => line.trimEnd()).filter(Boolean).join('\n'))
    .filter(Boolean).join('\n\n') + '\n';
}

// A fallback is only used for an unresolved command or before request
// normalization. It must not reflect arbitrary nested business objects.
export function scalarSummary(data: object): KeyValue[] {
  return Object.entries(data).flatMap(([key, value]) =>
    typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
      ? [{ label: key.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/\b\w/gu, (character) => character.toUpperCase()), value: String(value) }]
      : []);
}

export function displayValue(value: unknown): string {
  if (value === undefined || value === null) return '<unset>';
  if (typeof value !== 'string') return JSON.stringify(value);
  // Represent significant whitespace visibly; a blank string must not look
  // like an unset field or lose its leading/trailing spaces in a table.
  return !value || value !== value.trim() || /[\x00-\x1f\x7f-\x9f]/u.test(value) || value === '<unset>'
    ? JSON.stringify(value) : value;
}
