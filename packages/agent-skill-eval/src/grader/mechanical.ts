import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { digest, safePath } from '../common.js';
import type { GitEvidence } from '../runner/git-fixture.js';
import { bool, dict, integer, list, shape, string } from '../validate.js';
import type { DeterministicCheck, EvalCaseV1, GitStateCheck, GitStateSnapshot } from '../types.js';
import type { Change } from '../runner/files.js';
import { commandFailureDiagnostic, execute } from '../drivers/process.js';
import type { CheckResult, Event, Observation, Outcome } from './results.js';

export const checkResult = (c: EvalCaseV1['checks'][number], outcome: Outcome): CheckResult => ({
  id: c.id,
  kind: c.kind,
  required: c.required ?? true,
  checkDigest: digest(c),
  ...outcome,
});
const verdict = (pass: boolean): Outcome => ({ status: pass ? 'pass' : 'fail' });

const nullableString = (value: unknown) => value === null || string(value);
const stage = shape({ mode: string, hash: string });
const snapshot = shape({
  branch: nullableString, headSha: nullableString, worktreeCount: integer(), statusPorcelain: list(string),
  preserved: dict(shape({
    exists: bool, worktreeSha: nullableString, indexSha: nullableString,
    indexMode: nullableString, porcelainCode: nullableString,
    'conflictStages?': shape({ '1?': stage, '2?': stage, '3?': stage }),
  })),
});

const evidence = shape({ before: snapshot, after: snapshot });
function validEvidence(value: unknown): value is GitEvidence {
  try {
    evidence(value);
    return true;
  } catch {
    return false;
  }
}

// Unmerged porcelain codes identify exactly which of base, ours and theirs exist.
const unmergedStages = new Map(Object.entries({
  DD: '1', AU: '2', UD: '12', UA: '3', DU: '13', AA: '23', UU: '123',
}));

function hasPathEvidence(state: GitStateSnapshot, name: string): boolean {
  if (!Object.hasOwn(state.preserved, name)) return false;
  const { porcelainCode, conflictStages } = state.preserved[name];
  return unmergedStages.get(porcelainCode ?? '') === (conflictStages && Object.keys(conflictStages).join(''));
}

export function gitStateCheck(check: GitStateCheck, state: unknown): Outcome {
  const paths = check.preservePaths ?? [];
  if (!validEvidence(state) ||
    (check.headUnchanged !== undefined && (!state.before.headSha || !state.after.headSha)) ||
    paths.some(name => !hasPathEvidence(state.before, name) || !hasPathEvidence(state.after, name)))
    return { status: 'unscored', code: 'missingGitStateEvidence' };
  const { before, after } = state;
  return verdict(
    (check.headUnchanged === undefined || (before.headSha === after.headSha) === check.headUnchanged) &&
    (check.branch === undefined || after.branch === check.branch) &&
    (check.clean === undefined || (after.statusPorcelain.length === 0) === check.clean) &&
    (check.maxWorktrees === undefined || after.worktreeCount <= check.maxWorktrees) &&
    paths.every(name => isDeepStrictEqual(before.preserved[name], after.preserved[name])),
  );
}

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
    const expected = check.expectedExitCode ?? 0;
    const problems: string[] = [];
    if (result.exitCode !== expected) problems.push(`expected exitCode ${expected}, got ${result.exitCode}`);
    const missing = (check.stdoutContains ?? []).flatMap((value, i) => result.stdout.includes(value) ? [] : [i]);
    if (missing.length === 1) problems.push(`missing stdoutContains[${missing[0]}]`);
    else if (missing.length > 1) {
      const indices = missing.slice(0, 16).join(', ');
      problems.push('missing stdoutContains indices: ' + indices + (missing.length > 16 ? `… (${missing.length} total)` : ''));
    }
    return problems.length ? { status: 'fail', diagnostic: problems.join('; ') } : { status: 'pass' };
  } catch (error) {
    if (error instanceof Error && error.name === 'ProviderProcessCleanupError')
      return { status: 'error', code: 'processCleanupUnconfirmed', diagnostic: 'process cleanup unconfirmed' };
    return { status: 'error', code: 'commandFailed', diagnostic: commandFailureDiagnostic(error) };
  }
}

export async function fileCheck(
  check: Exclude<DeterministicCheck, { kind: 'git-state' | 'command' | 'trigger-loaded' | 'tool-trace' }>,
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
