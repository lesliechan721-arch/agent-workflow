import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, safePath } from '../common.js';
import type { DeterministicCheck, EvalCaseV1 } from '../types.js';
import type { Change } from '../runner/files.js';
import { execute } from '../drivers/process.js';
import type { CheckResult, Event, Observation, Outcome } from './results.js';

export const checkResult = (c: EvalCaseV1['checks'][number], outcome: Outcome): CheckResult => ({
  id: c.id,
  kind: c.kind,
  required: c.required ?? true,
  checkDigest: digest(c),
  ...outcome,
});
const verdict = (pass: boolean): Outcome => ({ status: pass ? 'pass' : 'fail' });

export function eventCheck(
  check: Extract<DeterministicCheck, { kind: 'trigger-loaded' | 'tool-trace' }>,
  events: Event[],
  observation: Observation,
): Outcome {
  const { effectiveObservability, streamComplete, truncatedByStopPolicy } = observation;
  const axis =
    check.kind === 'tool-trace' ? effectiveObservability.toolTrace : effectiveObservability.skillLoadObservability;
  const tail = (pass: boolean): Outcome =>
    axis === 'complete' && streamComplete && !truncatedByStopPolicy
      ? verdict(pass)
      : { status: 'unscored', code: truncatedByStopPolicy ? 'truncatedByStopPolicy' : 'observabilityGap' };
  if (check.kind === 'trigger-loaded') {
    const loaded = new Set(events.flatMap((e) => (e.type === 'skill_load' ? [e.skillName] : [])));
    if (check.expectedLoadedSkills) {
      const expected = new Set(check.expectedLoadedSkills);
      if ([...loaded].some((name) => !expected.has(name))) return verdict(false);
      return tail(loaded.size === expected.size);
    }
    return loaded.has(check.skill!)
      ? verdict(check.expectedLoaded !== false)
      : tail(check.expectedLoaded === false);
  }
  const calls = events.flatMap((e) => (e.type === 'tool_call' ? [e.name] : []));
  if (
    calls.some((name) => check.forbidCall?.includes(name)) ||
    (check.maxCalls !== undefined && calls.length > check.maxCalls)
  )
    return verdict(false);
  const matched = (check.mustCall ?? []).every((name) => calls.includes(name));
  return matched && !check.forbidCall?.length && check.maxCalls === undefined ? verdict(true) : tail(matched);
}

export async function commandCheck(
  check: Extract<DeterministicCheck, { kind: 'command' }>,
  context: { cwd: string; env: NodeJS.ProcessEnv; signal?: AbortSignal },
  timeoutMs: number,
): Promise<Outcome> {
  try {
    const result = await execute(check.command, context, timeoutMs);
    return verdict(
      result.exitCode === (check.expectedExitCode ?? 0) &&
        (check.stdoutContains ?? []).every((value) => result.stdout.includes(value)),
    );
  } catch (error) {
    return {
      status: 'error',
      code:
        error instanceof Error && error.name === 'ProviderProcessCleanupError'
          ? 'processCleanupUnconfirmed'
          : 'commandFailed',
    };
  }
}

export async function fileCheck(
  check: Exclude<DeterministicCheck, { kind: 'command' | 'trigger-loaded' | 'tool-trace' }>,
  work: string,
  expected: string,
  changes: Change[],
): Promise<Outcome> {
  if (check.kind === 'file-diff-scope') {
    // Structural parents of changed paths do not require a wider allowlist.
    const parents = new Set(changes.map(c => path.posix.dirname(c.path)));
    return verdict(
      check.unchanged
        ? !changes.length
        : changes.every((c) =>
            (c.entryType === 'dir' && parents.has(c.path)) ||
            check.allowedPaths?.some((name) => c.path === name || c.path.startsWith(name + '/')),
          ),
    );
  }
  const file = await safePath(work, check.path);
  const bytes = await fs.readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT' && error.code !== 'EISDIR') throw error;
  });
  if (!bytes) return verdict(check.kind === 'file-match' && check.exists === false);
  const text = bytes.toString('utf8');
  if (check.kind === 'file-exact')
    return verdict(
      bytes.equals(
        check.expectedFile
          ? await fs.readFile(await safePath(path.resolve(expected), check.expectedFile))
          : Buffer.from(check.expectedContent!),
      ),
    );
  if (check.kind === 'file-match')
    return verdict(
      check.exists !== false &&
        (check.contains ?? []).every((s) => text.includes(s)) &&
        !(check.notContains ?? []).some((s) => text.includes(s)) &&
        (check.regex ?? []).every((pattern) => new RegExp(pattern).test(text)),
    );
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return verdict(false);
  }
  return verdict(
    check.assertions.every((a) => {
      let value = doc;
      for (const part of a.pointer.split('/').slice(1)) {
        const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
        if (
          typeof value !== 'object' ||
          value === null ||
          !Object.hasOwn(value, key) ||
          (Array.isArray(value) && !/^(0|[1-9]\d*)$/.test(key))
        )
          return a.exists === false;
        value = (value as Record<string, unknown>)[key];
      }
      return a.exists !== false && (!('equals' in a) || isDeepStrictEqual(value, a.equals));
    }),
  );
}
