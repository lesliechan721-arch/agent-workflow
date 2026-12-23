// Codex config subset. Parse the whole document so table boundaries cannot be
// forged by comments, quoted keys, multiline values or ignored sections.
export type Table = Map<string, unknown>;

function invalid(): never {
  throw new Error('Invalid TOML');
}

export function parseToml(input: string): Table {
  const text = input.replaceAll('\r\n', '\n');
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(text)) invalid();
  let pos = 0;
  const root: Table = new Map();
  const defined = new Set<Table>();
  const dotted = new Set<Table>();
  const sealed = new Set<Table>();
  const lists = new Set<Table[]>();

  function take(token: string) {
    if (!text.startsWith(token, pos)) return false;
    pos += token.length;
    return true;
  }
  function match(pattern: RegExp) {
    pattern.lastIndex = pos;
    const found = pattern.exec(text);
    if (!found) return '';
    pos = pattern.lastIndex;
    return found[0];
  }
  function space() {
    match(/[ \t]+/y);
  }
  function newline() {
    space();
    match(/#[^\n]*/y);
    return take('\n');
  }
  function skipLines() {
    while (newline()) { /* comments and array whitespace */ }
  }
  function quoted(key = false): string {
    const quote = text[pos++];
    const multi = !key && take(quote.repeat(2));
    if (multi) take('\n');
    let result = '';
    while (pos < text.length) {
      if (take(multi ? quote.repeat(3) : quote)) {
        if (multi && take(quote)) result += quote;
        if (multi && take(quote)) result += quote;
        return result;
      }
      const ch = text[pos++];
      if (!multi && ch === '\n') invalid();
      if (ch !== '\\' || quote === "'") {
        result += ch;
        continue;
      }
      if (multi && match(/[ \t]*\n[ \t\n]*/y)) continue;
      const escape = text[pos++];
      if (escape === 'u' || escape === 'U') {
        const hex = match(escape === 'u' ? /[\da-fA-F]{4}/y : /[\da-fA-F]{8}/y);
        if (!hex) invalid();
        const code = parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) invalid();
        result += String.fromCodePoint(code);
      } else {
        const escapes: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
        result += escapes[escape] ?? invalid();
      }
    }
    return invalid();
  }
  function keyPath() {
    const keys: string[] = [];
    do {
      space();
      keys.push(text[pos] === '"' || text[pos] === "'" ? quoted(true) : match(/[\w-]+/y) || invalid());
      space();
    } while (take('.'));
    return keys;
  }

  // Headers resolve from the root (through the latest array element).
  // Dotted assignments are local and cannot reopen an existing table.
  function parent(table: Table, keys: string[], header: boolean) {
    for (const key of keys) {
      let value = table.get(key);
      if (value === undefined) table.set(key, value = new Map());
      if (header && Array.isArray(value) && lists.has(value)) value = value.at(-1);
      if (!(value instanceof Map) || sealed.has(value) || (!header && defined.has(value))) invalid();
      table = value;
      if (!header) dotted.add(table);
    }
    return table;
  }
  function header(): Table {
    const array = take('[');
    const keys = keyPath();
    if (!take(array ? ']]' : ']')) invalid();
    const key = keys.pop()!;
    const table = parent(root, keys, true);
    const existing = table.get(key);
    if (array) {
      const list = existing ?? [];
      if (!Array.isArray(list)) invalid();
      if (existing === undefined) lists.add(list);
      else if (!lists.has(list)) invalid();
      const item: Table = new Map();
      list.push(item);
      table.set(key, list);
      return item;
    }
    const item = existing ?? new Map();
    if (!(item instanceof Map) || sealed.has(item) || defined.has(item) || dotted.has(item)) invalid();
    defined.add(item);
    table.set(key, item);
    return item;
  }
  function assign(current: Table) {
    const keys = keyPath();
    const key = keys.pop()!;
    const table = parent(current, keys, false);
    if (table.has(key) || !take('=')) invalid();
    space();
    table.set(key, value());
  }
  function value(): unknown {
    if (text[pos] === '"' || text[pos] === "'") return quoted();
    if (take('[')) {
      // Array elements cannot be projected into any provider field.
      skipLines();
      while (!take(']')) {
        value();
        skipLines();
        if (take(']')) break;
        if (!take(',')) invalid();
        skipLines();
      }
      return [];
    }
    if (take('{')) {
      const table: Table = new Map();
      space();
      if (!take('}')) {
        do {
          assign(table);
          space();
        } while (take(','));
        if (!take('}')) invalid();
      }
      sealed.add(table);
      return table;
    }
    if (take('true')) return true;
    if (take('false')) return false;
    const special = match(/[+-]?(?:inf|nan)/y);
    if (special) return special.endsWith('nan') ? NaN : special.startsWith('-') ? -Infinity : Infinity;
    const token = match(/0x[\da-fA-F](?:_?[\da-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*|[+-]?(?:0|[1-9](?:_?\d)*)(?:\.\d(?:_?\d)*)?(?:[eE][+-]?\d(?:_?\d)*)?/y);
    if (!token) invalid();
    const number = token.replaceAll('_', '');
    if (!number.startsWith('0x') && /[.eE]/.test(number)) return Number(number);
    const integer = BigInt(number);
    if (BigInt.asIntN(64, integer) !== integer) invalid();
    return integer;
  }

  let current = root;
  skipLines();
  while (pos < text.length) {
    if (take('[')) current = header();
    else assign(current);
    if (!newline() && pos !== text.length) invalid();
    skipLines();
  }
  return root;
}
