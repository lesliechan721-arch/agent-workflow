import path from 'node:path';
import { hasSensitivePluginOverrides } from '@lesliechan721/aw-plugin-core/sensitive-config';
import { PLATFORM_TARGETS, findNearestCatalogWorkspaceRoot } from '@lesliechan721/aw-plugin-core';
import { ensure, EvalError, json, noLinks, sanitizePathError, segment } from '../common.js';
import { agent, bool, dict, integer, list, one, parseTier, shape, string, unique } from '../validate.js';
import { loadSuites, type ResolvedCase, type ResolvedSuite } from '../suite/index.js';
import { resolveTargetPreset, resolveJudgeSpecOrPreset } from '../config/index.js';
import type {
  ConfigRoleOrigin,
  EvalRunPlanV1,
  EvalTier,
  TargetResolutionSource,
  SubjectVariantSpec,
  EvalAgentRef,
  EvalTarget,
  EvalUserConfigV1,
  EvalWarning,
} from '../types.js';

export type Plan = Omit<EvalRunPlanV1, 'targetTier' | 'targets' | 'suite' | 'grader' | 'cells' | 'userSimulator'> & {
  userSimulator?: EvalAgentRef;
  cells: NonNullable<EvalRunPlanV1['cells']>;
  suite: string[];
  targets: EvalTarget[];
  targetResolutionSource: TargetResolutionSource;
  resolvedTargetTier?: EvalTier;
  grader?: {
    defaultJudge?: EvalAgentRef;
    allowUnrestrictedJudge?: boolean;
    judgeOverride?: EvalAgentRef;
    defaultJudgeSource?: 'config';
  };
};

export interface PlanOptions {
  suiteOverride?: string[];
  targetOverrides?: readonly string[];
  tier?: EvalTier;
  judgeOverride?: string | EvalAgentRef;
  userSimulator?: string | EvalAgentRef;
  userConfig?: EvalUserConfigV1;
}

export function matchesCase(c: ResolvedCase, filter: Plan['filter']): boolean {
  return (!filter?.caseKeys || filter.caseKeys.includes(c.caseKey)) &&
    (!filter?.splits || filter.splits.includes(c.split ?? '')) &&
    (!filter?.tags || filter.tags.some((t) => c.tags?.includes(t)));
}

export function selectedCases(suites: ResolvedSuite[], filter: Plan['filter']) {
  return suites.flatMap((s) => s.cases).filter(c => matchesCase(c, filter));
}

import { sensitivePlanKey } from '../secrets.js';
export { parseAgent } from '../validate.js';

const identifier = (x: unknown) => {
  string(x);
  segment(x as string);
};
const optionalLabel = { id: identifier, 'label?': string };
const strings = list(string, 1);
export const caseFilter = shape({ 'caseKeys?': strings, 'tags?': strings, 'splits?': strings });
const agentOrPreset = (value: unknown) => typeof value === 'string' ? string(value) : agent(value);
function rejectSensitive(value: unknown): void {
  if (value && typeof value === 'object')
    for (const [key, child] of Object.entries(value)) {
      if (sensitivePlanKey(key)) {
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

const targetShape = shape({
  ...optionalLabel,
  'judge?': agentOrPreset,
  agent,
  materializationPlatform: one(...PLATFORM_TARGETS),
  'isolation?': one('default', 'strict'),
});

function readPlan(input: unknown, { suiteOverride, targetOverrides, tier }: PlanOptions): EvalRunPlanV1 {
  const raw = structuredClone(input) as EvalRunPlanV1;
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), 'plan');
  ensure(!(targetOverrides && tier !== undefined), '--target with --tier');
  ensure(raw.targets === undefined || raw.targetTier === undefined, 'targets with targetTier');
  if (raw.cells !== undefined)
    ensure(
      raw.targets !== undefined && !targetOverrides && tier === undefined,
      'explicit cells require fixed targets',
    );
  if (targetOverrides) {
    list(string, 1)(targetOverrides);
    unique([...targetOverrides]);
  }
  if (tier !== undefined) parseTier(tier);
  if (suiteOverride) raw.suite = suiteOverride;
  shape({
    schemaVersion: one('aw.eval-plan.v1'),
    suite: (x) => (typeof x === 'string' ? string(x) : strings(x)),
    'filter?': caseFilter,
    'metrics?': shape({ 'primary?': one('itt', 'valid'), 'baselineVariant?': identifier }),
    'failFastConsecutiveErrors?': integer(0),
    variants: list(shape({ ...optionalLabel, subject }), 1),
    'targets?': list((t) => {
      if (t && typeof t === 'object' && 'ref' in t)
        shape({ ref: string, 'judge?': agentOrPreset, 'id?': identifier, 'label?': string, 'isolation?': one('default', 'strict') })(
          t,
        );
      else targetShape(t);
    }, 1),
    'targetTier?': parseTier,
    'cells?': list(shape({ ...optionalLabel, variant: identifier, target: identifier }), 1),
    trials: integer(),
    'concurrency?': integer(),
    'timeoutMs?': integer(),
    'userSimulator?': agentOrPreset,
    'grader?': shape({
      'defaultJudge?': agentOrPreset,
      'allowUnrestrictedJudge?': bool,
    }),
  })(raw);
  const baseline = raw.metrics?.baselineVariant;
  ensure(baseline === undefined || raw.variants.some(v => v.id === baseline), 'metrics.baselineVariant. Choose a variant ID.');
  raw.metrics = { primary: 'itt', ...raw.metrics };
  raw.failFastConsecutiveErrors ??= 5;
  return raw;
}

type Selection =
  | { source: 'cli-target' | 'plan-targets'; entries: NonNullable<EvalRunPlanV1['targets']> }
  | { source: 'cli-tier' | 'plan-tier' | 'suite-tier'; tier: EvalTier };

function selectTargets(raw: EvalRunPlanV1, options: PlanOptions, active: ResolvedSuite[]): Selection {
  if (options.targetOverrides)
    return { source: 'cli-target', entries: options.targetOverrides.map((ref) => ({ ref })) };
  if (options.tier) return { source: 'cli-tier', tier: options.tier };
  if (raw.targets) return { source: 'plan-targets', entries: raw.targets };
  if (raw.targetTier) return { source: 'plan-tier', tier: raw.targetTier };
  const tiers = new Set(active.flatMap(({ suite }) => suite.targetTier ?? []));
  if (!tiers.size) throw new EvalError('missingTargets', 'Specify targets or a target tier.', 2);
  if (tiers.size > 1) throw new EvalError('tierConflict', 'Choose one tier for these suites.', 2);
  return { source: 'suite-tier', tier: [...tiers][0] };
}

function tierEntries(tier: EvalTier, config?: EvalUserConfigV1) {
  const matches = Object.entries(config?.targets ?? {}).filter(([, t]) => t.tiers?.includes(tier));
  if (!matches.length) throw new EvalError('unknownTierTarget', 'No target configured for ' + tier + '.', 2);
  const defaults = matches.filter(([, t]) => t.default);
  return (defaults.length ? defaults : matches).map(([ref]) => ({ ref }));
}

function expandPlan(raw: EvalRunPlanV1, { userConfig, judgeOverride, userSimulator }: PlanOptions, selection: Selection) {
  const defaultJudge = raw.grader?.defaultJudge ?? userConfig?.defaultJudge;
  const expand = (spec: string | EvalAgentRef) =>
    typeof spec === 'string' ? resolveJudgeSpecOrPreset(spec, userConfig) : structuredClone(spec);
  const entries: NonNullable<EvalRunPlanV1['targets']> =
    'tier' in selection ? tierEntries(selection.tier, userConfig) : selection.entries;
  const targets = entries.map(({ judge, ...target }): EvalTarget => {
    let resolved: EvalTarget;
    if ('ref' in target) {
      const { ref, ...overrides } = target;
      resolved = { ...resolveTargetPreset(ref, userConfig), ...overrides };
    } else resolved = target;
    if (judge !== undefined) resolved.judge = expand(judge);
    return resolved;
  });
  list(targetShape, 1)(targets);
  const { targetTier, grader, userSimulator: configuredSimulator, ...base } = raw;
  const simulator = userSimulator ?? configuredSimulator;
  const p = {
    ...base,
    ...(simulator !== undefined ? { userSimulator: expand(simulator) } : {}),
    targets,
    suite: [raw.suite].flat(),
    targetResolutionSource: selection.source,
    ...('tier' in selection ? { resolvedTargetTier: selection.tier } : {}),
    ...(grader || defaultJudge !== undefined || judgeOverride !== undefined
      ? {
          grader: {
            ...grader,
            ...(defaultJudge !== undefined ? { defaultJudge: expand(defaultJudge) } : {}),
            ...(judgeOverride !== undefined ? { judgeOverride: expand(judgeOverride) } : {}),
          },
        }
      : {}),
  } as Omit<Plan, 'cells'> & Pick<EvalRunPlanV1, 'cells'>;
  if (p.userSimulator) agent(p.userSimulator);
  if (p.grader?.defaultJudge) agent(p.grader.defaultJudge);
  if (p.grader?.judgeOverride) agent(p.grader.judgeOverride);
  if (p.grader && grader?.defaultJudge === undefined && userConfig?.defaultJudge !== undefined)
    p.grader.defaultJudgeSource = 'config';
  return p;
}

function withCells(p: ReturnType<typeof expandPlan>): Plan {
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
  return { concurrency: 1, timeoutMs: 300000, ...p, cells };
}

export function parsePlan(input: unknown, options: PlanOptions = {}): Plan {
  const raw = readPlan(input, options);
  return withCells(expandPlan(raw, options, selectTargets(raw, options, [])));
}

export async function loadPlan(file: string, options: PlanOptions = {}): Promise<Plan> {
  return (await preparePlan(file, options)).plan;
}

export type PlanInput = string | { draft: unknown; baseDir: string };

export async function preparePlan(file: PlanInput, options: PlanOptions) {
  if (typeof file === 'string') await noLinks(file, '--plan');
  const raw = readPlan(typeof file === 'string' ? await json(file) : file.draft, options);
  const base = typeof file === 'string' ? path.dirname(file) : file.baseDir;
  const resolve = (name: string) => path.resolve(base, name);
  raw.suite = [raw.suite].flat().map((s) => (options.suiteOverride ? path.resolve(s) : resolve(s)));
  const suiteLabel = options.suiteOverride ? '--suite' : 'suite';
  for (const s of raw.suite) await noLinks(s, suiteLabel);
  const suites = await loadSuites(raw.suite, raw.timeoutMs ?? 300000);
  const cases = selectedCases(suites, raw.filter);
  const selected = new Set(cases);
  const variants = new Set(raw.variants.map((v) => v.id));
  const active = suites.filter((s) =>
    s.cases.some((c) => selected.has(c) && (!c.applicableVariants || c.applicableVariants.some((v) => variants.has(v)))),
  );
  const selection = selectTargets(raw, options, active);
  const plan = expandPlan(raw, options, selection);
  for (const { subject } of plan.variants) {
    if (subject.kind === 'skill-dirs') {
      subject.dirs = subject.dirs.map(resolve);
      for (const dir of subject.dirs) {
        await noLinks(dir, 'variants[].subject.dirs').catch((error) =>
          sanitizePathError(error, 'variants[].subject.dirs'),
        );
      }
    }
    if (subject.kind !== 'aw-plugins') continue;
    subject.workspaceRoot = subject.workspaceRoot
      ? resolve(subject.workspaceRoot)
      : ((await findNearestCatalogWorkspaceRoot({ from: base })) ?? (typeof file === 'string' ? process.cwd() : base));
    await noLinks(subject.workspaceRoot, 'variants[].subject.workspaceRoot');
    for (const platform of new Set(plan.targets.map((target) => target.materializationPlatform))) {
      if (await hasSensitivePluginOverrides(subject.workspaceRoot, platform, subject.plugins)) {
        throw new EvalError('sensitiveConfigRejected', 'Remove sensitive plugin settings.', 3);
      }
    }
  }
  const resolved = withCells(plan);
  const warnings: EvalWarning[] = [];
  for (const {
    suite: { id, targetTier },
    cases: suiteCases,
  } of active) {
    if (!targetTier) continue;
    const used = new Set(
      resolved.cells
        .filter((cell) =>
          suiteCases.some(
            (c) => selected.has(c) && (!c.applicableVariants || c.applicableVariants.includes(cell.variant)),
          ),
        )
        .map((cell) => cell.target),
    );
    if (!used.size) continue;
    const mismatch =
      'tier' in selection
        ? selection.tier !== targetTier
        : selection.entries.some((entry) => {
            if (!('ref' in entry) || !used.has(entry.id ?? entry.ref)) return false;
            const tiers = options.userConfig?.targets?.[entry.ref].tiers;
            return tiers && !tiers.includes(targetTier);
          });
    if (mismatch)
      warnings.push({
        code: 'targetTierMismatch',
        severity: 'warn',
        scope: 'suite',
        ref: id,
        message: 'Selected targets differ from the recommended tier ' + targetTier + '.',
      });
  }
  // Resolution provenance is preview metadata, outside the frozen plan digest.
  const origin = (value: unknown): ConfigRoleOrigin =>
    typeof value === 'string' && !value.includes(':') ? 'preset' : 'inline-plan';
  const targetOrigins = new Map<string, ConfigRoleOrigin>();
  const targetJudgeOrigins = new Map<string, ConfigRoleOrigin>();
  resolved.targets.forEach(({ id }, i) => {
    const entry = 'entries' in selection ? selection.entries[i] : undefined;
    targetOrigins.set(id, selection.source.startsWith('cli-') ? 'cli-override'
      : entry && !('ref' in entry) ? 'inline-plan' : 'preset');
    if (entry?.judge !== undefined) targetJudgeOrigins.set(id, origin(entry.judge));
  });
  const defaultJudgeOrigin = raw.grader?.defaultJudge === undefined && options.userConfig?.defaultJudge !== undefined
    ? 'preset' : origin(raw.grader?.defaultJudge);
  const simulatorOrigin: ConfigRoleOrigin = options.userSimulator !== undefined ? 'cli-override' : origin(raw.userSimulator);
  return { plan: resolved, suites, cases, warnings, targetOrigins, targetJudgeOrigins, defaultJudgeOrigin, simulatorOrigin };
}
