import fs from 'node:fs/promises';
import path from 'node:path';
import { argumentPath, ensure, EvalError, json, noLinks, processCleanupError, safePath, sanitizePathError, segment } from '../common.js';
import type { Grade } from '../grader/index.js';
import type { Comparison } from '../compare/index.js';
import { isRecord } from '../validate.js';

type Item = {
  phase: 'trial' | 'grade' | 'compare'; key: string; status: 'completed' | 'error' | 'skipped';
  outcome?: 'passed' | 'failed' | 'unscored'; durationMs: number;
};
type Lifecycle = { phase: 'run' | 'regrade' | 'compare' } & (
  | { status: 'started'; pendingKeys?: string[] }
  | { status: 'aborted' | 'settled' }
);
type Entry = (Item | Lifecycle) & { code?: string };
export type ProgressEvent = Entry & { seq: number; t: number };
export interface EvalStatus {
  mode: Lifecycle['phase'];
  state: 'running' | 'completed' | 'aborted' | 'incomplete';
  total: number; completed: number; failed: number; errored: number; remaining: number;
  errorHistogram: Record<string, number>;
  elapsedMs: number; medianItemMs: number | null; estimatedRemainingMs: number | null;
}

export async function optionalJson<T>(dir: string, file: string): Promise<T | undefined> {
  try {
    return await json<T>(await safePath(dir, file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') sanitizePathError(error, 'evaluation file');
  }
}

async function readJournal(file: string) {
  await noLinks(file);
  const data = await fs.readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
  const events: ProgressEvent[] = [];
  for (const line of (data ?? '').split('\n')) {
    if (!line.trim()) continue;
    // A crash may leave a partial line. A later writer starts on a fresh line.
    try {
      const event = JSON.parse(line);
      if (Number.isSafeInteger(event?.seq) && Number.isFinite(event.t)) events.push(event);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return { events, exists: data !== undefined, separator: data && !data.endsWith('\n') ? '\n' : '' };
}

export class ProgressWriter {
  private readonly file: string;
  private queue = Promise.resolve();
  private seq = 0;
  constructor(dir: string) {
    this.file = path.join(dir, 'progress.jsonl');
  }

  append(entry: Entry): Promise<void> {
    this.queue = this.queue.then(async () => {
      let prefix = '';
      if (!this.seq) {
        const { events, separator } = await readJournal(this.file);
        this.seq = events.reduce((n, e) => Math.max(n, e.seq), 0);
        prefix = separator;
      }
      const line: ProgressEvent = { seq: ++this.seq, ...entry, t: Date.now() };
      await fs.appendFile(this.file, prefix + JSON.stringify(line) + '\n', { mode: 0o600 });
    });
    return this.queue;
  }
}

export async function trackProgress<T>(
  dir: string, phase: Lifecycle['phase'], signal: AbortSignal | undefined,
  run: (writer: ProgressWriter, noteCleanupFailure: () => void) => Promise<T>,
  pendingKeys?: string[],
): Promise<T> {
  const writer = new ProgressWriter(dir);
  await writer.append({ phase, status: 'started', pendingKeys });
  // A reported item error is nonfatal unless cancellation prevents finishing the batch.
  let cleanupUnconfirmed = false;
  try {
    const value = await run(writer, () => { cleanupUnconfirmed = true; });
    await writer.append({ phase, status: 'settled' });
    return value;
  } catch (error) {
    const cleanup = processCleanupError(error) ?? (cleanupUnconfirmed && signal?.aborted
      ? new EvalError('processCleanupUnconfirmed', 'Check for running processes before resuming the evaluation.')
      : undefined);
    const code = cleanup ? 'processCleanupUnconfirmed'
      : signal?.aborted ? 'interrupted' : error instanceof EvalError ? error.code : 'evaluationFailed';
    await writer.append({ phase, status: 'aborted', code }).catch(writeError => {
      if (!cleanup) throw writeError;
    });
    throw cleanup ?? error;
  }
}

export function errorCategory(diagnostics: string[]): string {
  const first = diagnostics[0] ?? '';
  const token = /^[\w.-]{1,80}$/.test(first);
  const network = /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|provider unreachable|fetch failed/i;
  const signature = /thought_signature/i;
  if (token && !/^\d+$/.test(first) && !network.test(first) && !signature.test(first)) return first;
  const detail = diagnostics.join(' ');
  const http = detail.match(/\b(4\d\d|5\d\d)\b/)?.[1];
  if (http) return 'http' + http;
  if (network.test(detail)) return 'providerUnreachable';
  if (signature.test(detail)) return 'thoughtSignature';
  return token ? first : 'executionFailed';
}

const compareErrorPriority = [
  'processCleanupUnconfirmed', 'compareSafetyInsufficient', 'compareTimedOut',
  'compareInvalidStructuredOutput', 'compareSessionFailed',
];

export function comparePairErrorCode(diagnostics?: readonly string[]): string {
  const codes: string[] = [];
  for (const entry of diagnostics ?? []) {
    const code = /^(?:AB|BA):\s*(\S+)$/.exec(entry)?.[1];
    if (code && /^[\w.-]{1,80}$/.test(code)) codes.push(code);
  }
  return compareErrorPriority.find(code => codes.includes(code)) ?? codes[0] ?? 'compareFailed';
}

export async function readEvalStatus(directory: string): Promise<EvalStatus> {
  const dir = await argumentPath(directory, 'status directory', 'directory');
  const plan = await optionalJson(dir, 'plan.snapshot.json');
  const snapshot = await optionalJson<{ total: number }>(dir, 'grade.snapshot.json');
  const comparison = await optionalJson<{ total: number }>(dir, 'compare.snapshot.json');
  const grade = await optionalJson<Grade>(dir, 'grade.json');
  const pairs = await optionalJson<Comparison>(dir, 'comparison.json');
  const summary = await optionalJson<{ totalPairs?: number; plannedCount?: number }>(dir, 'summary.json');
  ensure(plan || snapshot || comparison || grade || pairs, 'evaluation directory. Select a run, grade or comparison.');
  const mode = plan ? 'run' : snapshot || grade ? 'regrade' : 'compare';
  const refs = plan ? await optionalJson<unknown[]>(dir, 'trials.json') : undefined;
  const total = refs?.length ?? snapshot?.total ?? comparison?.total ?? grade?.trials.length ??
    pairs?.pairs.length ?? summary?.totalPairs ?? summary?.plannedCount ?? 0;
  ensure(Number.isSafeInteger(total) && total >= 0, 'job count');
  const file = path.join(dir, 'progress.jsonl');
  const { events, exists } = await readJournal(file);
  const latest = new Map<string, Item & { code?: string }>();
  // Only the current attempt masks previous results. An interrupted retry can be skipped next time.
  let activeSince: number | undefined;
  let elapsed = 0;
  let previous = 0;
  let scheduled: string[] | undefined;
  let pending = new Set<string>();
  for (const event of events) {
    // Legacy journals start at their first item. A new start after a crash closes the prior
    // segment at its last known activity, excluding any downtime before the retry.
    if (event.status === 'started' && activeSince !== undefined) {
      elapsed += Math.max(0, previous - activeSince);
      activeSince = undefined;
    }
    activeSince ??= event.t;
    previous = event.t;
    if (event.status === 'settled' || event.status === 'aborted') {
      elapsed += Math.max(0, event.t - activeSince);
      activeSince = undefined;
    }
    if (event.status === 'started') {
      scheduled = Array.isArray(event.pendingKeys) ? event.pendingKeys : undefined;
      pending = new Set(scheduled);
    } else if ('key' in event) {
      pending.delete(event.key);
      latest.set(event.key, event);
    }
  }
  for (const key of pending) latest.delete(key);
  const last = events.at(-1);
  const fingerprint = plan && await optionalJson(dir, 'run.fingerprint.json');
  const id = isRecord(fingerprint) && typeof fingerprint.gradeId === 'string' ? segment(fingerprint.gradeId) : 'v1';
  const runGrade = plan ? await optionalJson<Grade>(dir, 'grades/' + id + '/grade.json') : undefined;
  const state = last?.status === 'aborted' ? 'aborted'
    : last?.status === 'settled' || (!last && (runGrade || ((grade || pairs) && summary))) ? 'completed'
    : exists ? 'running' : 'incomplete';
  let completed = 0, failed = 0, errored = 0;
  const errors = new Map<string, number>();
  function count(status: string, code?: string) {
    if (status === 'error') {
      errored++;
      const key = code || 'unknown';
      errors.set(key, (errors.get(key) ?? 0) + 1);
    } else {
      if (status === 'failed') failed++;
      if (status !== 'skipped' && status !== 'unscored') completed++;
    }
  }
  // Settlement uses published results. During resume, fill journal gaps only for retained keys.
  const settled = state === 'completed' && !!(runGrade || grade || pairs);
  const rerun = scheduled && new Set(scheduled);
  let done = 0;
  function usePublished(key: string) {
    return settled || (rerun && !rerun.has(key) && !latest.has(key));
  }
  if (!settled) {
    for (const item of latest.values()) count(item.outcome ?? item.status, item.code);
    done = latest.size;
  }
  if (runGrade) {
    for (const row of runGrade.trials) {
      if (!row.trialPath) continue;
      if (usePublished(row.trialPath)) {
        const meta = row.meta;
        if (meta) count(meta.status, meta.status === 'error' ? errorCategory(meta.diagnostics) : undefined);
        done++;
      }
      // A retained trial's pass/fail outcome lives in the grade, not the execution journal.
      if (row.status === 'failed' && (settled || (rerun && !rerun.has(row.trialPath)))) failed++;
    }
  } else if (grade) {
    for (const [index, row] of grade.trials.entries()) {
      if (!usePublished(String(index))) continue;
      const code = row.code ?? row.checks.find(x => x.status === 'error')?.code;
      count(row.status, errorCategory([code ?? 'gradeFailed']));
      done++;
    }
  } else if (pairs) {
    for (const pair of pairs.pairs) {
      if (!usePublished(pair.pairId)) continue;
      count(pair.status, pair.status === 'error' ? comparePairErrorCode(pair.diagnostics) : undefined);
      done++;
    }
  }
  const durations = [...latest.values()].map(e => e.durationMs).filter(Number.isFinite).sort((a, b) => a - b);
  const n = durations.length;
  const medianItemMs = n ? (durations[Math.floor((n - 1) / 2)] + durations[Math.floor(n / 2)]) / 2 : null;
  const remaining = Math.max(0, total - done);
  const elapsedMs = Math.round(elapsed + (activeSince === undefined ? 0 : Math.max(0, Date.now() - activeSince)));
  return { mode, state, total, completed, failed, errored, remaining, errorHistogram: Object.fromEntries(errors),
    elapsedMs, medianItemMs, estimatedRemainingMs: !remaining ? 0 : medianItemMs === null ? null : medianItemMs * remaining };
}
