const prefix = /\b(?:sk-|gh[pousr]_|github_pat_)/.source;
const userinfo = /[^/\s@]+@/.source;
const bearer = /\bbearer\s+/.source;
const field =
  /(?:password|passwd|authorization|secret|credential|private[_-]?key|api[_-]?key|(?:(?:access|refresh)[_-]?)?token)/.source;
const flag = '--' + field;
const assignment = field + /["']?\s*/.source;

// Config rejects even incomplete credentials and embedded names. Report metadata
// such as credentialState needs exact field matching and IDs may contain "::".
export const sensitiveText = new RegExp(
  String.raw`://${userinfo}|${prefix}|${bearer}|${assignment}[:=]|${flag}\s+\S`,
  'i',
);
const embeddedField = new RegExp(field, 'i');
const suffixField = new RegExp(`${field}$`, 'i');
export function sensitiveConfigKey(key: string): boolean {
  return sensitiveText.test(key) || embeddedField.test(key.replace(/[-_]/g, ''));
}
export function sensitivePlanKey(key: string): boolean {
  return suffixField.test(key.replace(/[-_]/g, ''));
}

export const sensitiveField = new RegExp(`^${field}$`, 'i');
export const sensitiveFlag = new RegExp(`^${flag}$`, 'i');

const token = new RegExp(String.raw`${prefix}[\w-]+`, 'gi');
const head = new RegExp(
  String.raw`${bearer}|(?:(${flag}\s+)|${assignment}(?:=|:(?!:))\s*)(?:${bearer})?`,
  'gi',
);
const quote = /(["'`])/.source;
const quoted = new RegExp(quote + String.raw`(${bearer})?(?:\\.|(?!\1)[^\\\r\n])*`, 'iy');
const bare = /(?:\{[^\s,]*|[^"'`\s,}]+)/y;
const argument = /\S+/y;
// Keep punctuation in shell values, stopping before an adjacent assignment or enclosing quote.
const assigned = /(?:[^\s,;"'`]|[,;](?![\w-]+[ \t]*[:=]))+/y;
const url = new RegExp(String.raw`((?<![\w+.-])[a-z][\w+.-]*://)${userinfo}`, 'gi');

const ident = /[A-Za-z_$][\w$]*/.source;
const identifier = String.raw`${ident}(?:\??\.${ident})*`;
const generic = /<[\w$.,|&<>[\] \t]+>/.source;
const end = /(?=[ \t]*(?:[;,\r\n)}\]]|$))/.source;
const args = /\((?:[^();\r\n]|\([^();\r\n]*\))*\)/.source;
const indexAtom = String.raw`(?:(?:\+\+|--)?${identifier}|${identifier}(?:\+\+|--)|\d+)`;
const subscript = String.raw`(?:\?\.)?\[[ \t]*${indexAtom}(?:[ \t]+[+-][ \t]+${indexAtom})?[ \t]*\]`;
const chainTail = String.raw`(?:${subscript}|\??\.${ident})`;
const exprChain = String.raw`${ident}${chainTail}+`;
const safeFallback = String.raw`(?:[ \t]*(?:\?\?|\|\|)[ \t]*(?:''|""|null|undefined|false|0))?`;
const call = new RegExp(String.raw`^(?:await[ \t]+)?(?:${exprChain}|${identifier})(?:${generic})?${args}${safeFallback}${end}`);
const type = new RegExp(String.raw`^(?:string|number|boolean|bigint|symbol|object|${identifier}${generic})${end}`);
const member = new RegExp(String.raw`^${exprChain}${safeFallback}${end}`);
const literal = new RegExp(String.raw`^(?:true|false|null|undefined)${end}`);
const nestedField = new RegExp(String.raw`^\{[ \t]*["']?${field}["']?[ \t]*:`, 'i');
const container = new RegExp(
  String.raw`^(?:\{[ \t]*(?:[\w$"']+[ \t]*:[^;\r\n]*)?\}|\[[\d., \t]*\]|\([^()\r\n]+[ \t][+*/%&|^<>=!?-]+[ \t][^()\r\n]+\))${end}`,
);

function isSourceValue(input: string, offset: number, label: string): boolean {
  // Only standalone source identifiers qualify. This excludes flags, environment
  // prefixes, quoted keys, Authorization headers and Bearer payloads.
  if (!/^[a-z]\w*[ \t]*[:=][ \t]*$/.test(label)) return false;
  const lineStart = input.lastIndexOf('\n', offset - 1) + 1;
  const atLineStart = offset - lineStart <= 64;
  const rawBefore = input.slice(atLineStart ? lineStart : offset - 64, offset);
  const before = atLineStart && /^[+-]/.test(rawBefore) ? rawBefore.slice(1) : rawBefore;
  const context = /(?:^|[;{}(,=|&\r\n])[ \t]*(?:(?:export[ \t]+)?(const|let|var)[ \t]+)?$/.exec(before);
  if (!context) return false;
  const declaration = !!context[1];
  const property = label.includes(':');
  const inObject = property && /[{,][ \t]*$/.test(before) &&
    (before.match(/[{}]/g) ?? []).reduce((depth, ch) => ch === '{' ? depth + 1 : Math.max(0, depth - 1), 0) > 0;
  const spaced = property ? /:[ \t]+$/.test(label) : /[ \t]=/.test(label);
  if (!declaration && !inObject && !spaced) return false;

  // Bound speculative reads per candidate, even for a single line full of
  // unfinished calls. Never treat a truncated window as the end of a value.
  const start = offset + label.length;
  const limit = start + 512;
  const rhs = input.slice(start, limit) + (limit < input.length ? '\0' : '');
  if (!property && /=$/.test(label) && /^[=>]/.test(rhs)) return true;
  if (/^\([ \t]*\)[ \t]*=>/.test(rhs) || literal.test(rhs)) return true;
  const invocation = (!property || inObject) && call.exec(rhs);
  if (invocation) return !/\[REDACTED\][^\s"'`,;)}\]]/.test(invocation[0]);
  if (property && (type.test(rhs) || nestedField.test(rhs))) return true;
  if ((declaration || (!property && spaced)) && member.test(rhs)) return true;
  return (declaration || inObject) && container.test(rhs);
}

export function redactCredentials(text: string): string {
  const input = text.replace(token, '[REDACTED]');
  let output = '';
  let copied = 0;
  head.lastIndex = 0;
  for (let match; (match = head.exec(input)); ) {
    const start = head.lastIndex;
    // Resume inside source expressions so nested sensitive fields are still checked.
    if (isSourceValue(input, match.index, match[0])) continue;
    const flagValue = match[1] !== undefined;
    const unquoted = flagValue ? argument : match[0].includes('=') ? assigned : bare;
    quoted.lastIndex = unquoted.lastIndex = start;
    const string = quoted.exec(input);
    const value = string ?? unquoted.exec(input);
    if (!value || (string && !flagValue && string[0].length === 1)) continue;

    const keep = string && !flagValue ? string[1] + (string[2] ?? '') : '';
    output += input.slice(copied, start) + keep + '[REDACTED]';
    copied = start + value[0].length;
    if (flagValue && string && input[copied] === string[1]) copied++;
    if (!string && /[ \t]=/.test(match[0]) && value[0].endsWith(';')) copied--;
    head.lastIndex = copied;
  }
  return (output + input.slice(copied)).replace(url, '$1[REDACTED]@');
}
