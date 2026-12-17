import path from 'node:path';
import { hasSensitivePluginOverrides } from '@lesliechan721/aw-plugin-core/sensitive-config';
import { PLATFORM_TARGETS, findNearestCatalogWorkspaceRoot } from '@lesliechan721/aw-plugin-core';
import { ensure, EvalError, json, noLinks, segment } from '../common.js';
import { agent, bool, dict, integer, list, one, shape, string, unique } from '../validate.js';
import type { ResolvedSuite } from '../suite/index.js';
import { resolveTargetPreset, resolveJudgeSpecOrPreset } from '../config/index.js';
import type {
  EvalRunPlanV1,
  SubjectVariantSpec,
  EvalAgentRef,
  EvalTarget,
  EvalUserConfigV1,
} from '../types.js';

export type Plan = Omit<EvalRunPlanV1, 'targets' | 'suite' | 'grader' | 'cells'> & {
  cells: NonNullable<EvalRunPlanV1['cells']>;
  suite: string[];
  targets: EvalTarget[];
  grader?: {
    defaultJudge?: EvalAgentRef;
    allowUnrestrictedJudge?: boolean;
    judgeOverride?: EvalAgentRef;
    defaultJudgeSource?: 'config';
  };
};

export interface PlanOptions {
  suiteOverride?: string[];
  targetOverrides?: string[];
  judgeOverride?: string | EvalAgentRef;
  userConfig?: EvalUserConfigV1;
}

export function selectedCases(suites: ResolvedSuite[], filter: Plan['filter']) {
  return suites
    .flatMap((s) => s.cases)
    .filter(
      (c) =>
        (!filter?.caseKeys || filter.caseKeys.includes(c.caseKey)) &&
        (!filter?.splits || filter.splits.includes(c.split ?? '')) &&
        (!filter?.tags || filter.tags.some((t) => c.tags?.includes(t))),
    );
}

export { parseAgent } from '../validate.js';

const identifier = (x: unknown) => {
  string(x);
  segment(x as string);
};
const optionalLabel = { id: identifier, 'label?': string };
const strings = list(string, 1);
function rejectSensitive(value: unknown): void {
  if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      if (
        /(?:secret|password|passwd|token|apikey|privatekey|credential|authorization)$/i.test(
          key.replace(/[-_]/g, ''),
        )
      ) {
        throw new EvalError('sensitiveConfigRejected', 'Remove sensitive plugin settings.', 3);
      }
      rejectSensitive(child);
    }
}

function subject(value: unknown): void {
  const spec = value as SubjectVariantSpec;
  switch (spec?.kind) {
    case 'none':
      return void shape({ kind: string })(value);
    case 'skill-dirs':
      return void shape({ kind: string, dirs: strings, 'targetSkill?': string })(value);
    case 'aw-plugins':
      shape({
        kind: string,
        plugins: dict(dict(() => {})),
        'targetSkill?': string,
        'scope?': one('project', 'user'),
        'ablateSkills?': list(string),
        'runtimeMode?': one('static', 'executable-aw-home', 'offline-export'),
        'workspaceRoot?': string,
      })(value);
      ensure(Object.keys(spec.plugins).length, 'empty plugin set');
      for (const [name, config] of Object.entries(spec.plugins)) {
        ensure(/^[a-z0-9][a-z0-9-]*$/.test(name), 'plugin name');
        rejectSensitive(config);
      }
      unique(spec.ablateSkills ?? []);
      spec.runtimeMode ??= 'static';
      spec.scope ??= 'project';
      break;
    default:
      ensure(false, 'subject kind');
  }
}

export function parsePlan(input: unknown, options: PlanOptions = {}): Plan {
  const raw = structuredClone(input) as EvalRunPlanV1;
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), 'plan');
  const { suiteOverride, targetOverrides, userConfig, judgeOverride } = options;
  if (targetOverrides) {
    ensure(raw.cells === undefined, '--target with explicit cells');
    unique(targetOverrides);
    raw.targets = targetOverrides.map((ref) => ({ ref }));
  }
  ensure(Array.isArray(raw.targets), 'targets');
  const targets = raw.targets.map((t) => {
    if (!t || typeof t !== 'object' || !('ref' in t)) return t;
    shape({ ref: string, 'id?': identifier, 'label?': string, 'isolation?': one('default', 'strict') })(t);
    const { ref, ...overrides } = t;
    return { ...resolveTargetPreset(ref, userConfig), ...overrides };
  });
  if (raw.grader !== undefined)
    shape({
      'defaultJudge?': (v) => (typeof v === 'string' ? string(v) : agent(v)),
      'allowUnrestrictedJudge?': bool,
    })(raw.grader);
  const defaultJudge = raw.grader?.defaultJudge ?? userConfig?.defaultJudge;
  const expand = (spec: string | EvalAgentRef) =>
    typeof spec === 'string' ? resolveJudgeSpecOrPreset(spec, userConfig) : structuredClone(spec);
  const p = {
    ...raw,
    targets,
    suite: suiteOverride ?? raw.suite,
    ...(raw.grader || defaultJudge !== undefined || judgeOverride !== undefined
      ? {
          grader: {
            ...raw.grader,
            ...(defaultJudge !== undefined ? { defaultJudge: expand(defaultJudge) } : {}),
            ...(judgeOverride !== undefined ? { judgeOverride: expand(judgeOverride) } : {}),
          },
        }
      : {}),
  } as Omit<Plan, 'suite' | 'cells'> & Pick<EvalRunPlanV1, 'suite' | 'cells'>;
  shape({
    schemaVersion: one('aw.eval-plan.v1'),
    suite: (x) => (typeof x === 'string' ? string(x) : strings(x)),
    'filter?': shape({ 'caseKeys?': strings, 'tags?': strings, 'splits?': strings }),
    variants: list(shape({ ...optionalLabel, subject }), 1),
    targets: list(
      shape({
        ...optionalLabel,
        agent,
        materializationPlatform: one(...PLATFORM_TARGETS),
        'isolation?': one('default', 'strict'),
      }),
      1,
    ),
    'cells?': list(shape({ ...optionalLabel, variant: identifier, target: identifier }), 1),
    trials: integer(),
    'concurrency?': integer(),
    'timeoutMs?': integer(),
    'grader?': shape({ 'defaultJudge?': agent, 'judgeOverride?': agent, 'allowUnrestrictedJudge?': bool }),
  })(p);
  if (p.grader && raw.grader?.defaultJudge === undefined && userConfig?.defaultJudge !== undefined)
    p.grader.defaultJudgeSource = 'config';
  const cells =
    p.cells ??
    p.variants.flatMap((v) =>
      p.targets.map((t) => ({ id: segment(v.id + '__' + t.id), variant: v.id, target: t.id })),
    );
  for (const rows of [p.variants, p.targets, cells]) unique(rows.map((row) => row.id.toLowerCase()));
  for (const c of cells)
    ensure(
      p.variants.some((v) => v.id === c.variant) && p.targets.some((t) => t.id === c.target),
      'cell references',
    );
  return { concurrency: 1, timeoutMs: 300000, ...p, cells, suite: [p.suite].flat() };
}

export async function loadPlan(file: string, options: PlanOptions = {}): Promise<Plan> {
  await noLinks(file);
  const plan = parsePlan(await json(file), options);
  const resolve = (name: string) => path.resolve(path.dirname(file), name);
  plan.suite = plan.suite.map((s) => (options.suiteOverride ? path.resolve(s) : resolve(s)));
  for (const { subject } of plan.variants) {
    if (subject.kind === 'skill-dirs') subject.dirs = subject.dirs.map(resolve);
    if (subject.kind !== 'aw-plugins') continue;
    subject.workspaceRoot = subject.workspaceRoot
      ? resolve(subject.workspaceRoot)
      : ((await findNearestCatalogWorkspaceRoot({ from: file })) ?? process.cwd());
    await noLinks(subject.workspaceRoot);
    for (const platform of new Set(plan.targets.map((target) => target.materializationPlatform))) {
      if (await hasSensitivePluginOverrides(subject.workspaceRoot, platform, subject.plugins)) {
        throw new EvalError('sensitiveConfigRejected', 'Remove sensitive plugin settings.', 3);
      }
    }
  }
  return plan;
}
