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
const value = new RegExp(
  String.raw`(${bearer}|${assignment}(?:=|:(?!:))\s*(?:${bearer})?)(?:(")(${bearer})?(?:\\.|[^"\\\r\n])+|(')(${bearer})?(?:\\.|[^'\\\r\n])+|[^"'\s,}]+)`,
  'gi',
);
const argument = new RegExp(
  String.raw`(${flag}\s+)(?:"(?:\\.|[^"\\\r\n])*"?|'(?:\\.|[^'\\\r\n])*'?|\S+)`,
  'gi',
);
const url = new RegExp(String.raw`((?<![\w+.-])[a-z][\w+.-]*://)${userinfo}`, 'gi');

export function redactCredentials(text: string): string {
  return text
    .replace(token, '[REDACTED]')
    .replace(
      value,
      (_match, head: string, dq = '', dBearer = '', sq = '', sBearer = '') =>
        `${head}${dq}${dBearer}${sq}${sBearer}[REDACTED]`,
    )
    .replace(argument, '$1[REDACTED]')
    .replace(url, '$1[REDACTED]@');
}
