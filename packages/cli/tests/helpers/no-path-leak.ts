import { expect } from 'vitest';

export interface NoPathLeakOptions {
  platform?: NodeJS.Platform;
}

interface PathNeedle {
  original: string;
  label: string;
  text: string;
}

const WINDOWS_DRIVE_PATH_RE = /^[A-Za-z]:[\\/]/u;
const WINDOWS_UNC_PATH_RE = /^\\\\[^\\]/u;
const MAX_NESTED_JSON_DEPTH = 2;

function addVariants(target: Map<string, PathNeedle>, original: string, rawVariant: string, baseLabel: string): void {
  if (!target.has(rawVariant)) {
    target.set(rawVariant, { original, label: baseLabel, text: rawVariant });
  }
  const escaped = JSON.stringify(rawVariant).slice(1, -1);
  if (escaped !== rawVariant && !target.has(escaped)) {
    target.set(escaped, { original, label: `${baseLabel}+json-escaped`, text: escaped });
  }
}

function buildNeedles(forbiddenPaths: readonly string[], platform: NodeJS.Platform): PathNeedle[] {
  if (forbiddenPaths.length === 0) {
    throw new Error('expectNoPathLeak requires at least one non-empty forbidden path.');
  }
  const needles = new Map<string, PathNeedle>();
  for (const rawPath of forbiddenPaths) {
    if (typeof rawPath !== 'string' || rawPath.trim() === '') {
      throw new Error('expectNoPathLeak requires non-empty forbidden paths.');
    }
    addVariants(needles, rawPath, rawPath, 'raw');

    const isWinDrive = WINDOWS_DRIVE_PATH_RE.test(rawPath);
    const isWinUnc = WINDOWS_UNC_PATH_RE.test(rawPath);
    const treatAsWindows = platform === 'win32' && (isWinDrive || isWinUnc || rawPath.includes('\\'));
    if (!treatAsWindows && !isWinDrive && !isWinUnc) continue;

    const candidates: Array<{ form: string; label: string }> = [];
    if (rawPath.includes('\\')) {
      candidates.push({ form: rawPath.replace(/\\/gu, '/'), label: 'win-posix-slash' });
    }
    if (isWinDrive) {
      const drive = rawPath[0]!;
      const flippedDrive = drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase();
      const flipped = `${flippedDrive}${rawPath.slice(1)}`;
      candidates.push({ form: flipped, label: 'win-drive-case' });
      if (flipped.includes('\\')) {
        candidates.push({ form: flipped.replace(/\\/gu, '/'), label: 'win-drive-case-posix-slash' });
      }
    }
    for (const candidate of candidates) {
      addVariants(needles, rawPath, candidate.form, candidate.label);
    }
  }
  return [...needles.values()];
}

function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[') && !trimmed.startsWith('"')) {
    return { ok: false };
  }
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function inspectString(
  text: string,
  location: string,
  needles: readonly PathNeedle[],
  seen: WeakSet<object>,
  jsonDepth: number,
): void {
  for (const needle of needles) {
    if (text.includes(needle.text)) {
      expect.fail(
        `Value at ${location} leaked forbidden path (${needle.label}): ${JSON.stringify(needle.original)}`,
      );
    }
  }
  if (jsonDepth >= MAX_NESTED_JSON_DEPTH) return;
  const parsed = tryParseJson(text);
  if (parsed.ok) {
    walkValue(parsed.value, `${location}<json>`, needles, seen, jsonDepth + 1);
  }
}

function walkValue(
  value: unknown,
  location: string,
  needles: readonly PathNeedle[],
  seen: WeakSet<object>,
  jsonDepth: number,
): void {
  if (typeof value === 'string') {
    inspectString(value, location, needles, seen, jsonDepth);
    return;
  }
  if (value === null || typeof value !== 'object') return;
  if (seen.has(value)) return;
  seen.add(value);

  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      walkValue(value[index], `${location}[${index}]`, needles, seen, jsonDepth);
    }
    return;
  }
  if (value instanceof Set) {
    let index = 0;
    for (const entry of value) {
      walkValue(entry, `${location}[set:${index}]`, needles, seen, jsonDepth);
      index += 1;
    }
    return;
  }
  if (value instanceof Map) {
    for (const [key, entry] of value.entries()) {
      walkValue(key, `${location} (map-key)`, needles, seen, jsonDepth);
      walkValue(entry, `${location} (map-value)`, needles, seen, jsonDepth);
    }
    return;
  }
  if (value instanceof Error) {
    if (typeof value.message === 'string') {
      inspectString(value.message, `${location}.message`, needles, seen, jsonDepth);
    }
    if (typeof value.stack === 'string') {
      inspectString(value.stack, `${location}.stack`, needles, seen, jsonDepth);
    }
    if ('cause' in value && value.cause !== undefined) {
      walkValue(value.cause, `${location}.cause`, needles, seen, jsonDepth);
    }
  }
  for (const [key, entry] of Object.entries(value)) {
    inspectString(key, `${location} (key)`, needles, seen, jsonDepth);
    walkValue(entry, `${location}.${key}`, needles, seen, jsonDepth);
  }
}

export function expectNoPathLeak(
  value: unknown,
  forbiddenPaths: string | readonly string[],
  options: NoPathLeakOptions = {},
): void {
  const paths = typeof forbiddenPaths === 'string' ? [forbiddenPaths] : forbiddenPaths;
  const needles = buildNeedles(paths, options.platform ?? process.platform);
  walkValue(value, '$', needles, new WeakSet<object>(), 0);
}
