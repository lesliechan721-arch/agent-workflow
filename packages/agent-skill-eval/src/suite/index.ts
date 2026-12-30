import path from 'node:path';
import fs from 'node:fs/promises';
import { computeCanonicalDirectoryDigest } from '@lesliechan721/aw-plugin-core/skill-digest';
import { argumentPath, digest, ensure, json, relative, safePath, sanitizePathError, sha, walk } from '../common.js';
import { agent, bool, content, dict, integer, isRecord, list, one, parseTier, shape, string, timeoutMs, unique } from '../validate.js';
import type { EvalCaseV1, EvalSuiteV1, EvalWarning, ScriptedReplyStep } from '../types.js';

export type ResolvedCase = EvalCaseV1 & {
  caseKey: string;
  caseDir: string;
  timeoutMs: number;
  maxTurns: number;
  caseExecutionDigest: string;
  gradingDigest: string;
  fixtureHash?: string;
  pathHashes: string[];
  expectedHashes: Record<string, string>;
};
export interface ResolvedSuite extends EvalSuiteV1 {
  cases: ResolvedCase[];
}

export function caseDirectory(suite: string, id: string): string {
  const clean = (s: string) => s.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return [clean(suite), clean(id), sha(suite + '\0' + id).slice(0, 8)].join('__');
}
export function checkIdentities(cases: Pick<ResolvedCase, 'caseKey' | 'caseDir'>[]): void {
  unique(cases.map((c) => c.caseKey));
  unique(cases.map((c) => c.caseDir.toLowerCase()));
}
const id = (x: unknown) => {
  string(x);
  ensure(!(x as string).includes('::'), 'id');
};
const caseKeyPart = (x: unknown) => {
  string(x);
  ensure(!(x as string).includes(':'), 'id');
};
const file = (x: unknown) => {
  string(x);
  relative(x as string);
};
const workspaceFiles = (value: unknown) => {
  dict(content)(value);
  Object.keys(value as object).forEach(file);
};
function branch(value: unknown): void {
  ensure(
    typeof value === 'string' && value !== 'HEAD' && value !== '@' &&
      !/^-|\.\.|@\{|[\s\p{Cc}~^\[]/u.test(value) &&
      value.split('/').every(part => !part.startsWith('.') && !part.endsWith('.lock')),
    'Git branch name',
  );
  relative(value, false);
}
const pattern = (x: unknown) => {
  string(x);
  try {
    new RegExp(x as string);
  } catch {
    ensure(false, 'regular expression');
  }
};
const strings = list(string);
const split = one('train', 'validation', 'regression', 'capability', 'sanity');

function check(value: unknown): void {
  const c = value as EvalCaseV1['checks'][number];
  const base = { id, kind: string, 'required?': bool };
  switch (c?.kind) {
    case 'git-state':
      shape({
        ...base, 'headUnchanged?': bool, 'branch?': branch, 'clean?': bool,
        'preservePaths?': list(file, 1), 'maxWorktrees?': integer(),
      })(c);
      ensure(c.headUnchanged !== undefined || c.branch || c.clean !== undefined || c.preservePaths || c.maxWorktrees,
        'git-state constraint');
      break;
    case 'file-exact':
      shape({ ...base, path: file, 'expectedContent?': content, 'expectedFile?': file })(c);
      ensure((c.expectedContent === undefined) !== (c.expectedFile === undefined), 'exact expectation');
      break;
    case 'file-diff-scope':
      shape({ ...base, 'unchanged?': bool, 'allowedPaths?': list(file) })(c);
      ensure(!!c.unchanged !== !!c.allowedPaths, 'diff scope');
      break;
    case 'file-match':
      shape({
        ...base,
        path: file,
        'exists?': bool,
        'contains?': strings,
        'notContains?': strings,
        'regex?': list(pattern),
      })(c);
      ensure(c.exists !== false || !(c.contains || c.notContains || c.regex), 'absent file constraints');
      break;
    case 'json-assert':
      shape({
        ...base,
        path: file,
        assertions: list(shape({ pointer: content, 'exists?': bool, 'equals?': () => {} }), 1),
      })(c);
      for (const a of c.assertions)
        ensure(
          /^(?:\/(?:[^~]|~[01])*)?$/.test(a.pointer) &&
            (a.exists !== undefined || 'equals' in a) &&
            !(a.exists === false && 'equals' in a),
          'JSON pointer assertion',
        );
      break;
    case 'command':
      shape({
        ...base,
        command: list(string, 1),
        'expectedExitCode?': integer(0),
        'stdoutContains?': strings,
        'runOnFrozenSnapshot?': bool,
      })(c);
      c.expectedExitCode ??= 0;
      c.runOnFrozenSnapshot ??= false;
      break;
    case 'trigger-loaded':
      shape({ ...base, 'skill?': string, 'expectedLoaded?': bool, 'expectedLoadedSkills?': strings })(c);
      if (c.expectedLoadedSkills) {
        ensure(!c.skill && c.expectedLoaded === undefined, 'skill set');
        unique(c.expectedLoadedSkills);
      } else c.expectedLoaded ??= true;
      break;
    case 'tool-trace':
      shape({ ...base, 'mustCall?': strings, 'forbidCall?': strings, 'maxCalls?': integer(0) })(c);
      ensure(c.mustCall?.length || c.forbidCall?.length || c.maxCalls !== undefined, 'trace constraint');
      break;
    case 'judge-rubric':
      shape({
        ...base,
        'mode?': one('zero-tool', 'readonly-agent'),
        criterion: string,
        'allowedVariance?': string,
        'scale?': one('binary', 'score-5'),
        'passThreshold?': integer(0),
        'judge?': agent,
        evidence: list(
          (x) =>
            typeof x === 'string'
              ? one('final-output', 'workspace-diff', 'trajectory-summary', 'mechanical-results')(x)
              : shape({ artifact: file })(x),
          1,
        ),
      })(c);
      const evidenceKeys = c.evidence.map(item => typeof item === 'string' ? item : 'artifact:' + item.artifact);
      ensure(new Set(evidenceKeys).size === evidenceKeys.length, 'duplicate rubric evidence');
      c.mode ??= 'zero-tool';
      c.scale ??= 'binary';
      c.passThreshold ??= c.scale === 'binary' ? 1 : 4;
      ensure(c.passThreshold <= (c.scale === 'binary' ? 1 : 5), 'threshold');
      break;
    default:
      ensure(false, 'check kind');
  }
  if (c.required === undefined) Object.assign(c, { required: true });
}

export function isCompact(step: ScriptedReplyStep): step is Extract<ScriptedReplyStep, { action: 'compact' }> {
  return typeof step !== 'string' && 'action' in step;
}

function scriptedStep(step: unknown) {
  if (typeof step === 'string') return string(step);
  if (isRecord(step) && 'action' in step) return shape({ action: one('compact') })(step);
  if (step && typeof step === 'object' && 'branches' in step)
    return shape({
      branches: list(shape({ matchPattern: pattern, reply: string }), 1),
      'defaultReply?': string,
    })(step);
  return shape({ 'matchPattern?': pattern, reply: string })(step);
}

function interactionSpec(value: unknown) {
  ensure(isRecord(value), 'object');
  one('single-turn', 'scripted', 'simulated-user')(value.mode);
  switch (value.mode) {
    case 'scripted':
      return shape({ mode: string, replies: list(scriptedStep, 1), 'maxTurns?': integer() })(value);
    case 'simulated-user':
      return shape({
        mode: string, persona: string, goal: string, stopCondition: string, 'maxTurns?': integer(),
      })(value);
    default:
      return shape({ mode: one('single-turn') })(value);
  }
}

function stopPolicySpec(value: unknown) {
  ensure(isRecord(value), 'object');
  one('turn-complete', 'after-first-skill-load')(value.kind);
  return value.kind === 'turn-complete'
    ? shape({ kind: one('turn-complete') })(value)
    : shape({ kind: one('after-first-skill-load'), 'maxSeconds?': integer() })(value);
}

export function parseSuite(input: unknown): EvalSuiteV1 {
  const suite = structuredClone(input) as EvalSuiteV1;
  shape({
    schemaVersion: one('aw.eval-suite.v1'),
    suite: shape({
      id: caseKeyPart,
      'title?': string,
      'targetSkill?': string,
      'targetTier?': parseTier,
      'defaults?': shape({
        'timeoutMs?': timeoutMs,
        'maxTurns?': integer(),
        'shortCircuitOnRequiredMechanicalFailure?': bool,
      }),
    }),
    cases: list(
      shape({
        id: caseKeyPart,
        prompt: string,
        'timeoutMs?': timeoutMs,
        'explicitSkill?': x => ensure(typeof x === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(x), 'explicitSkill'),
        checks: list(check, 1),
        'title?': string,
        'split?': split,
        'tags?': strings,
        'applicableVariants?': list(string, 1),
        'workspace?': shape({
          'files?': workspaceFiles,
          'git?': shape({
            'defaultBranch?': branch,
            commits: list(shape({ message: string, 'files?': workspaceFiles, 'delete?': list(file) }), 1),
            'staged?': workspaceFiles,
            'unstaged?': workspaceFiles,
            'setupCommands?': strings,
          }),
          'fixtureDir?': file,
          'setupCommands?': strings,
          'pathPrepend?': list(file),
        }),
        'interaction?': interactionSpec,
        'stopPolicy?': stopPolicySpec,
        'gradingPolicy?': shape({ 'shortCircuitOnRequiredMechanicalFailure?': bool }),
        'auditNotes?': shape({
          'rationale?': string,
          'minimalCounterexample?': string,
          'errorCost?': one('high', 'medium', 'low'),
        }),
      }),
      1,
    ),
  })(suite);
  unique(suite.cases.map((c) => c.id));
  for (const c of suite.cases) {
    const interaction = c.interaction;
    if (interaction && interaction.mode !== 'single-turn') {
      const maxTurns = interaction.maxTurns ?? suite.suite.defaults?.maxTurns ?? 6;
      if (interaction.mode === 'simulated-user')
        ensure(maxTurns >= 2 && maxTurns <= 20, 'simulated-user maxTurns (expected 2..20)');
      else {
        let turns = 1;
        for (const [index, step] of interaction.replies.entries()) {
          if (!isCompact(step)) {
            turns++;
            continue;
          }
          const next = interaction.replies[index + 1];
          ensure(next !== undefined && !isCompact(next) && (typeof next === 'string' ||
            ('branches' in next ? next.defaultReply !== undefined : next.matchPattern === undefined)),
            'compact must be followed by an unconditional reply');
          ensure(turns < maxTurns, 'increase maxTurns to allow a reply after compact');
          ensure(c.stopPolicy?.kind !== 'after-first-skill-load', 'compact requires turn-complete');
        }
      }
      c.interaction = { ...interaction, maxTurns };
    }
    ensure(
      c.checks.some((check) => check.required),
      'required check',
    );
    unique(c.checks.map((x) => x.id));
    ensure(c.workspace?.git || !c.checks.some(x => x.kind === 'git-state'), 'git-state without workspace.git');
    for (const x of c.checks)
      if (x.kind === 'trigger-loaded' && !x.expectedLoadedSkills) {
        x.skill ??= suite.suite.targetSkill;
        ensure(x.skill, 'trigger skill');
      }
  }
  return suite;
}

export async function loadSuites(files: string[], timeout = 300000): Promise<ResolvedSuite[]> {
  ensure(files.length, 'suite list');
  const suites: ResolvedSuite[] = [];
  for (const file of files) {
    const source = await argumentPath(file, '--suite', 'file');
    const { suite, cases, schemaVersion } = parseSuite(await json(source).catch(error => sanitizePathError(error, '--suite')));
    const root = path.dirname(source);
    const hashTree = async (name: string) => {
      const dir = await safePath(root, name);
      await walk(dir, async (entry) => {
        relative(entry);
      });
      return computeCanonicalDirectoryDigest(dir).catch(error => sanitizePathError(error, 'suite directory'));
    };
    const resolved: ResolvedCase[] = [];
    for (const c of cases) {
      const { prompt, checks } = c;
      const workspace = { files: {}, setupCommands: [], pathPrepend: [], ...c.workspace };
      const fixtureHash = workspace.fixtureDir ? await hashTree(workspace.fixtureDir) : undefined;
      const pathHashes = await Promise.all(workspace.pathPrepend.map(hashTree));
      const expectedHashes: Record<string, string> = Object.create(null);
      for (const x of checks)
        if (x.kind === 'file-exact' && x.expectedFile) {
          const expected = await safePath(root, x.expectedFile);
          expectedHashes[x.expectedFile] = sha(await fs.readFile(expected).catch(error => sanitizePathError(error, 'expected file')));
        }
      const interaction = c.interaction ?? { mode: 'single-turn' };
      const maxTurns = interaction.mode === 'single-turn' ? (suite.defaults?.maxTurns ?? 6) : interaction.maxTurns!;
      const timeoutMs = c.timeoutMs ?? suite.defaults?.timeoutMs ?? timeout;
      const stopPolicy = c.stopPolicy ?? { kind: 'turn-complete' };
      const gradingPolicy = {
        shortCircuitOnRequiredMechanicalFailure:
          c.gradingPolicy?.shortCircuitOnRequiredMechanicalFailure ??
          suite.defaults?.shortCircuitOnRequiredMechanicalFailure ??
          true,
      };
      const execution = {
        prompt,
        ...(c.explicitSkill && { explicitSkill: c.explicitSkill }),
        workspace,
        interaction,
        stopPolicy,
        timeoutMs,
        maxTurns,
        fixtureHash,
        pathHashes,
      };
      resolved.push({
        ...c,
        ...execution,
        gradingPolicy,
        expectedHashes,
        caseKey: suite.id + '::' + c.id,
        caseDir: caseDirectory(suite.id, c.id),
        caseExecutionDigest: digest(execution),
        gradingDigest: digest({ checks, gradingPolicy, expectedHashes }),
      });
    }
    suites.push({ suite, schemaVersion, cases: resolved });
  }
  unique(suites.map((s) => s.suite.id));
  checkIdentities(suites.flatMap((s) => s.cases));
  return suites;
}

const broadChineseBan = /(?:不要|不得|禁止|请勿|别)\s*(?:运行|执行)\s*(?:任何|任何形式的|所有)?\s*(?:shell\s*)?命令(?!\s*(?:来|去|以|用于)?(?:写入|修改|构建|发布|测试|执行测试|运行业务))/i;
const broadEnglishBan = /\b(?:do not|don't|never)\s+(?:run|execute)\s+(?:any\s+)?(?:shell\s+)?commands?\b(?!\s+(?:that|which|to|for)\s+(?:write|modify|build|publish|test|run tests|business))/i;

export function collectSuiteWarnings(suites: readonly EvalSuiteV1[]): EvalWarning[] {
  const warnings: EvalWarning[] = [];
  for (const { suite, cases } of suites) {
    for (const c of cases) {
      if (broadChineseBan.test(c.prompt) || broadEnglishBan.test(c.prompt))
        warnings.push({
          code: 'broadCommandBanMayBlockReadOnlyShell', severity: 'warn', scope: 'suite',
          ref: suite.id + '::' + c.id,
          message: 'A broad command ban may prevent read-only shell access. Specify which commands are prohibited.',
        });
      if (c.stopPolicy?.kind !== 'after-first-skill-load') continue;
      if (
        c.checks.some(
          (x) =>
            (x.kind === 'trigger-loaded' &&
              (x.expectedLoaded === false || x.expectedLoadedSkills !== undefined)) ||
            (x.kind === 'tool-trace' && (x.forbidCall?.length || x.maxCalls !== undefined)),
        )
      )
        warnings.push({
          code: 'stopPolicyMayCauseUnscored',
          severity: 'warn',
          scope: 'suite',
          ref: suite.id + '::' + c.id,
          message: 'Stopping at the first skill load can leave absence or whole-stream checks unscored.',
        });
    }
  }
  return warnings;
}
