// As in Core's locale reader, compare object member counts after syntax validation.
// JSON.parse collapses duplicate names, including equivalent Unicode escapes.
function jsonMemberCount(text: string): number {
  let count = 0;
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\.)*"|:/gu)) if (token === ':') count++;
  return count;
}

export function parseUniqueJson(text: string): unknown {
  const input: unknown = JSON.parse(text);
  if (jsonMemberCount(text) !== jsonMemberCount(JSON.stringify(input))) throw new Error('Duplicate JSON key.');
  return input;
}
