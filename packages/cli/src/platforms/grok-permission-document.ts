import path from 'node:path';
import { getStaticTOMLValue, type AST } from 'toml-eslint-parser';
import { hostConfigError, parseHostToml } from './host-config-slots.js';
import { identityDigest } from './identity.js';
import type { HostPermissionRule } from './host-permission-policy.js';
import { isGrokPermission } from './grok-permissions.js';
import type { PermissionDocument } from './permission-sidecar.js';

const actions = ['allow', 'ask', 'deny'] as const;
const shellTool = /^(?:bash|shell|run_terminal_command|run_terminal_cmd)$/iu;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Date)
    ? value as Record<string, unknown> : undefined;
}

/** Normalize only the native shape AW itself writes. Foreign fields remain part of ownership evidence. */
function permissionEntry(value: unknown): unknown {
  const entry = object(value);
  if (entry?.tool === 'bash' && Object.keys(entry).length === 3 && typeof entry.pattern === 'string'
    && actions.includes(entry.action as HostPermissionRule['effect'])) {
    return { action: 'shell', effect: entry.action, resource: entry.pattern };
  }
  return value;
}

function invalid(): Error {
  return hostConfigError(new Error('grokPermissionConfigInvalid'), 'hostConfigSchemaInvalid');
}

function compactRules(permission: Record<string, unknown> | undefined): HostPermissionRule[] {
  return actions.flatMap((effect) => {
    const list = permission?.[effect];
    if (list === undefined) return [];
    if (!Array.isArray(list) || list.some((entry) => typeof entry !== 'string')) throw invalid();
    return list.flatMap((entry: string) => {
      const pattern = /^([^()]+)(?:\(([\s\S]*)\))?$/u.exec(entry.trim());
      return pattern && (shellTool.test(pattern[1]!) || pattern[0] === '*')
        ? [{ action: 'shell' as const, effect, resource: pattern[2] ?? '*' }] : [];
    });
  });
}

function keyMatches(node: AST.TOMLKey, expected: string[]): boolean {
  return node.keys.length === expected.length && node.keys.every((part, index) =>
    (part.type === 'TOMLBare' ? part.name : part.value) === expected[index]);
}

function renderRule(rule: HostPermissionRule): string {
  return `{ action = "${rule.effect}", tool = "bash", pattern = ${JSON.stringify(rule.resource)} }`;
}

type Edit = { start: number; end: number; text: string };
const remove = ([start, end]: [number, number]): Edit => ({ start, end, text: '' });
const insert = (offset: number, text: string): Edit => ({ start: offset, end: offset, text });

function applyEdits(source: string, edits: Edit[]): string {
  for (const { start, end, text } of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, start) + text + source.slice(end);
  }
  return source;
}

function parseDocument(source: string) {
  const ast = parseHostToml(source.replace(/^\uFEFF/u, ' '), 'Unable to parse Grok config TOML. Check the file syntax.');
  const config = object(getStaticTOMLValue(ast));
  const permission = object(config?.permission);
  if (config?.permission !== undefined && !permission) throw invalid();
  const rules = permission?.rules ?? [];
  if (!Array.isArray(rules) || rules.some((entry) => !object(entry))) throw invalid();
  return { ast, plugins: config?.plugins, permissions: rules.map(permissionEntry), compactRules: compactRules(permission) };
}

// Delete element tokens and their following comma only. Whitespace and comments belong to the user.
function arrayEdits(ast: AST.TOMLProgram, array: AST.TOMLArray, retain: (index: number) => boolean,
  additions: string[]): Edit[] {
  const edits: Edit[] = [];
  let lastRetained = -1;
  const commaAfter = (index: number) => ast.tokens.find((token) => token.value === ','
    && token.range[0] >= array.elements[index].range[1]
    && token.range[1] <= (array.elements[index + 1]?.range[0] ?? array.range[1]));
  for (const [index, item] of array.elements.entries()) {
    if (retain(index)) {
      lastRetained = index;
      continue;
    }
    edits.push(remove(item.range));
    const comma = commaAfter(index);
    if (comma) edits.push(remove(comma.range));
  }
  if (additions.length) {
    edits.push(insert(array.range[1] - 1, additions.join(', ')));
    if (lastRetained >= 0 && !commaAfter(lastRetained)) edits.push(insert(array.elements[lastRetained].range[1], ', '));
  }
  return edits;
}

export function parseGrokPermissionDocument(source: string, options?: { validatePlugins: boolean }): PermissionDocument & { compactRules: unknown[] } {
  const { ast, plugins, permissions, compactRules: compact } = parseDocument(source);
  if (options?.validatePlugins) pluginLists(plugins);
  const root = ast.body[0]!.body;
  const rootEntries = root.filter((entry): entry is AST.TOMLKeyValue => entry.type === 'TOMLKeyValue');
  const tables = root.filter((entry): entry is AST.TOMLTable => entry.type === 'TOMLTable');
  const section = tables.find((table) => table.kind === 'standard' && keyMatches(table.key, ['permission']));
  const inline = rootEntries.find((entry) => keyMatches(entry.key, ['permission']))?.value;
  const inlineTable = inline?.type === 'TOMLInlineTable' ? inline : undefined;
  const assignment = rootEntries.find((entry) => keyMatches(entry.key, ['permission', 'rules']))
    ?? (section?.body ?? inlineTable?.body ?? []).find((entry) => keyMatches(entry.key, ['rules']));
  const array = assignment?.value.type === 'TOMLArray' ? assignment.value : undefined;
  const tableArray = tables.filter((table) => table.kind === 'array' && keyMatches(table.key, ['permission', 'rules']));
  const eol = source.includes('\r\n') ? '\r\n' : '\n';

  return { permissions, compactRules: compact, writePermissions(entries) {
    if (identityDigest(entries) === identityDigest(permissions)) return source;
    const retained = new Set(entries);
    const additions = entries.filter((entry): entry is HostPermissionRule => !permissions.includes(entry) && isGrokPermission(entry));
    const edits: Edit[] = [];
    if (array) {
      edits.push(...arrayEdits(ast, array, (index) => retained.has(permissions[index]), additions.map(renderRule)));
    } else if (tableArray.length) {
      for (const [index, table] of tableArray.entries()) {
        if (retained.has(permissions[index])) continue;
        if (ast.comments.some((comment) => comment.range[0] >= table.range[0] && comment.range[0] < table.range[1])) {
          for (const token of ast.tokens) {
            if (token.range[0] >= table.range[0] && token.range[1] <= table.range[1]) edits.push(remove(token.range));
          }
        } else {
          edits.push(remove(table.range));
        }
      }
      if (additions.length) {
        const formatted = additions.map((rule) => ['[[permission.rules]]', `action = "${rule.effect}"`,
          'tool = "bash"', `pattern = ${JSON.stringify(rule.resource)}`, ''].join(eol)).join(eol);
        edits.push(insert(source.length, (source.endsWith('\n') ? '' : eol) + formatted));
      }
    } else if (additions.length) {
      const value = '[' + additions.map(renderRule).join(', ') + ']';
      if (inlineTable) {
        edits.push(insert(inlineTable.range[1] - 1, (inlineTable.body.length ? ', ' : '') + 'rules = ' + value));
      } else if (section) {
        const lineEnd = source.indexOf('\n', section.range[1]);
        edits.push(insert(lineEnd < 0 ? source.length : lineEnd + 1,
          (lineEnd < 0 ? eol : '') + 'rules = ' + value + eol));
      } else if (rootEntries.some((entry) => entry.key.keys.length > 1 && keyMatchesPrefix(entry.key, 'permission'))) {
        edits.push(insert(tables[0]?.range[0] ?? source.length,
          (tables.length || source.endsWith('\n') ? '' : eol) + 'permission.rules = ' + value + eol));
      } else {
        edits.push(insert(source.length, (source && !source.endsWith('\n') ? eol : '') + '[permission]' + eol + 'rules = ' + value + eol));
      }
    }
    const result = applyEdits(source, edits);
    if (identityDigest(parseDocument(result).permissions) !== identityDigest(entries)) throw new Error('grokPermissionConfigInvalid');
    return result;
  } };
}

function keyMatchesPrefix(key: AST.TOMLKey, first: string): boolean {
  const part = key.keys[0]!;
  return (part.type === 'TOMLBare' ? part.name : part.value) === first;
}

function pluginLists(plugins: unknown) {
  const section = object(plugins);
  if (plugins !== undefined && !section) throw invalid();
  function strings(value: unknown): string[] {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) throw invalid();
    return value;
  }
  return { enabled: strings(section?.enabled), disabled: strings(section?.disabled) };
}

interface DocumentEdit {
  readonly content: string;
  readonly changed: boolean;
}

function appendSection(source: string, lines: string[]): Edit {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const prefix = source && !source.endsWith('\n') ? eol : '';
  return insert(source.length, prefix + lines.join(eol) + eol);
}

export function applyGrokProjectPluginActivation(source: string, packageId: string, enabled: boolean): DocumentEdit {
  const { ast, plugins } = parseDocument(source);
  const lists = pluginLists(plugins);
  const active = lists.enabled.includes(packageId);
  const disabled = lists.disabled.includes(packageId);
  if (active && disabled) {
    throw Object.assign(new Error('Resolve the conflicting Grok enabled and disabled plugin lists before retrying.'),
      { code: 'configurationActivationConflict', mutation: 'none' });
  }
  if (active === enabled) return { content: source, changed: false };

  const root = ast.body[0].body;
  const entries = root.filter((node): node is AST.TOMLKeyValue => node.type === 'TOMLKeyValue');
  const section = root.find((node): node is AST.TOMLTable => node.type === 'TOMLTable' && keyMatches(node.key, ['plugins']));
  const value = entries.find((node) => keyMatches(node.key, ['plugins']))?.value;
  const inline = value?.type === 'TOMLInlineTable' ? value : undefined;
  const edits: Edit[] = [];
  for (const key of disabled ? ['disabled', 'enabled'] as const : ['enabled'] as const) {
    const assignment = entries.find((entry) => keyMatches(entry.key, ['plugins', key]))
      ?? (section?.body ?? inline?.body)?.find((entry) => keyMatches(entry.key, [key]));
    const id = JSON.stringify(packageId);
    if (assignment?.value.type === 'TOMLArray') {
      edits.push(...arrayEdits(ast, assignment.value, (index) => lists[key][index] !== packageId,
        enabled && key === 'enabled' ? [id] : []));
    } else if (key === 'enabled' && enabled) {
      const field = `enabled = [${id}]`;
      if (inline) {
        edits.push(insert(inline.range[1] - 1, (inline.body.length ? ', ' : '') + field));
      } else if (section) {
        const eol = source.includes('\r\n') ? '\r\n' : '\n';
        const end = source.indexOf('\n', section.range[1]);
        edits.push(end < 0 ? appendSection(source, [field]) : insert(end + 1, field + eol));
      } else if (entries.some((entry) => keyMatchesPrefix(entry.key, 'plugins'))) {
        edits.push(insert(entries[0].range[0], 'plugins.' + field + (source.includes('\r\n') ? '\r\n' : '\n')));
      } else {
        edits.push(appendSection(source, ['[plugins]', field]));
      }
    } else throw invalid();
  }
  const content = applyEdits(source, edits);
  const updated = pluginLists(parseDocument(content).plugins);
  if (updated.enabled.includes(packageId) !== enabled || updated.disabled.includes(packageId)) throw invalid();
  return { content, changed: true };
}

interface FolderDecision {
  trusted: boolean;
  decidedAtSeconds?: number;
}

export function readGrokTrustedFolder(source: string, canonicalProjectRoot: string,
  osPlatform: NodeJS.Platform = process.platform): FolderDecision | undefined {
  const ast = parseHostToml(source.replace(/^\uFEFF/u, ' '), 'Check the Grok trusted folders TOML syntax.');
  let decision: FolderDecision | undefined;
  for (const entry of ast.body[0].body) {
    if (!keyMatchesPrefix(entry.key, 'folders')) continue;
    if (entry.type !== 'TOMLTable' || entry.kind !== 'standard') throw invalid();
    if (entry.key.keys.length === 1 && !entry.body.length) continue;
    if (entry.key.keys.length !== 2) throw invalid();
    const folder = entry.key.keys[1];
    const root = folder.type === 'TOMLBare' ? folder.name : folder.value;
    const trusted = entry.body.find((item) => keyMatches(item.key, ['trusted']))?.value;
    const time = entry.body.find((item) => keyMatches(item.key, ['decided_at']))?.value;
    if (trusted?.type !== 'TOMLValue' || trusted.kind !== 'boolean'
      || time && (time.type !== 'TOMLValue' || time.kind !== 'integer' || !Number.isSafeInteger(time.value))
      || entry.body.some((item) => item.key.keys.length > 1 && keyMatchesPrefix(item.key, 'decided_at'))) throw invalid();
    if (root === canonicalProjectRoot || (osPlatform === 'win32' && path.win32.relative(root, canonicalProjectRoot) === '')) {
      if (decision?.trusted !== false) decision = { trusted: trusted.value, decidedAtSeconds: time?.value };
    }
  }
  return decision;
}

export function applyGrokTrustedFolder(raw: string | null, canonicalProjectRoot: string, decidedAtSeconds: number): DocumentEdit {
  const source = raw ?? '';
  const decision = readGrokTrustedFolder(source, canonicalProjectRoot);
  if (decision?.trusted === false) {
    throw Object.assign(new Error('Review the denied folder in Grok before retrying.'),
      { code: 'grokProjectAuthorizationDenied', mutation: 'none' });
  }
  if (decision) return { content: source, changed: false };
  if (!Number.isSafeInteger(decidedAtSeconds)) throw invalid();
  const content = applyEdits(source, [appendSection(source, [
    `[folders.${JSON.stringify(canonicalProjectRoot)}]`, 'trusted = true', `decided_at = ${decidedAtSeconds}`,
  ])]);
  if (readGrokTrustedFolder(content, canonicalProjectRoot)?.decidedAtSeconds !== decidedAtSeconds) throw invalid();
  return { content, changed: true };
}

function parseGrokPluginTransition(beforeText: string | null, afterText: string | null): {
  beforeEnabled: string[];
  beforeDisabled: string[];
  afterEnabled: string[];
  afterDisabled: string[];
} | null {
  if (afterText === null || beforeText === afterText) return null;
  try {
    const parse = (text: string | null) => text === null ? {}
      : getStaticTOMLValue(parseHostToml(text.replace(/^\uFEFF/u, ''), 'Unable to parse Grok config TOML.'));
    const beforeDoc = object(parse(beforeText));
    const afterDoc = object(parse(afterText));
    if (!beforeDoc || !afterDoc) return null;
    const { plugins: beforePluginsRaw, ...beforeRest } = beforeDoc;
    const { plugins: afterPluginsRaw, ...afterRest } = afterDoc;
    if (identityDigest(beforeRest) !== identityDigest(afterRest)) return null;
    const beforePlugins = beforePluginsRaw === undefined ? {} : object(beforePluginsRaw);
    const afterPlugins = afterPluginsRaw === undefined ? {} : object(afterPluginsRaw);
    if (!beforePlugins || !afterPlugins) return null;
    const { enabled: beforeEnabledRaw, disabled: beforeDisabledRaw, ...beforePluginRest } = beforePlugins;
    const { enabled: afterEnabledRaw, disabled: afterDisabledRaw, ...afterPluginRest } = afterPlugins;
    if (identityDigest(beforePluginRest) !== identityDigest(afterPluginRest)) return null;
    const beforeEnabled = beforeEnabledRaw === undefined ? [] : beforeEnabledRaw;
    const beforeDisabled = beforeDisabledRaw === undefined ? [] : beforeDisabledRaw;
    const afterEnabled = afterEnabledRaw === undefined ? [] : afterEnabledRaw;
    const afterDisabled = afterDisabledRaw === undefined ? [] : afterDisabledRaw;
    if (![beforeEnabled, beforeDisabled, afterEnabled, afterDisabled].every(
      (list) => Array.isArray(list) && list.every((entry) => typeof entry === 'string'),
    )) return null;
    return {
      beforeEnabled: beforeEnabled as string[],
      beforeDisabled: beforeDisabled as string[],
      afterEnabled: afterEnabled as string[],
      afterDisabled: afterDisabled as string[],
    };
  } catch {
    return null;
  }
}

/** Verify a Grok config.toml write only enabled (or kept enabled) this package via native install/enable. */
export function isGrokEnableConfigTransition(beforeText: string | null, afterText: string | null, packageName: string): boolean {
  const transition = parseGrokPluginTransition(beforeText, afterText);
  if (!transition) return false;
  const expectedEnabled = transition.beforeEnabled.includes(packageName)
    ? transition.beforeEnabled : [...transition.beforeEnabled, packageName];
  const expectedDisabledWithout = transition.beforeDisabled.filter((name) => name !== packageName);
  return identityDigest(transition.afterEnabled) === identityDigest(expectedEnabled)
    && (identityDigest(transition.afterDisabled) === identityDigest(transition.beforeDisabled)
      || identityDigest(transition.afterDisabled) === identityDigest(expectedDisabledWithout));
}

/** Verify a Grok config.toml write only disabled this package via native disable. */
export function isGrokDisableConfigTransition(beforeText: string | null, afterText: string | null, packageName: string): boolean {
  const transition = parseGrokPluginTransition(beforeText, afterText);
  if (!transition) return false;
  const expectedEnabled = transition.beforeEnabled.filter((name) => name !== packageName);
  const expectedDisabled = transition.beforeDisabled.includes(packageName)
    ? transition.beforeDisabled : [...transition.beforeDisabled, packageName];
  return identityDigest(transition.afterEnabled) === identityDigest(expectedEnabled)
    && identityDigest(transition.afterDisabled) === identityDigest(expectedDisabled);
}
