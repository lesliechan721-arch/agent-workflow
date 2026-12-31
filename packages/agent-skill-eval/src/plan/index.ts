import path from 'node:path';
import { hasSensitivePluginOverrides } from '@lesliechan721/aw-plugin-core/sensitive-config';
import { PLATFORM_TARGETS, findNearestCatalogWorkspaceRoot } from '@lesliechan721/aw-plugin-core';
import { argumentPath, digest, ensure, EvalError, json, sanitizePathError, segment } from '../common.js';
import { agent, bool, dict, integer, list, one, parseTier, shape, string, timeoutMs, unique } from '../validate.js';
import { loadSuites, type ResolvedCase, type ResolvedSuite } from '../suite/index.js';
import { resolveProfile, resolveTargetPreset, resolveJudgeSpecOrPreset } from '../config/index.js';
import type {
  ConfigRoleOrigin,
  EvalConfigProfileV1,
  EvalRunPlanV1,
  EvalTier,
  TargetResolutionSource,
  SubjectVariantSpec,
  EvalAgentRef,
  EvalTarget,
  EvalUserConfigV1,
  EvalWarning,
} from '../types.js';

export type Plan = Omit<EvalRunPlanV1, 'profile' | 'targetTier' | 'targets' | 'suite' | 'grader' | 'cells' | 'userSimulator'> & {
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
  profile?: string;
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

function readPlan(input: unknown, { suiteOverride, targetOverrides, tier, profile }: PlanOptions): EvalRunPlanV1 {
  const raw = structuredClone(input) as EvalRunPlanV1;
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), 'plan');
  if (profile !== undefined) {
    string(profile);
    ensure(!targetOverrides && tier === undefined, '--profile with --target or --tier');
  }
  ensure(raw.profile === undefined || (raw.targets === undefined && raw.targetTier === undefined), 'profile with targets or targetTier');
  ensure(!(targetOverrides && tier !== undefined), '--target with --tier');
  ensure(raw.targets === undefined || raw.targetTier === undefined, 'targets with targetTier');
  if (raw.cells !== undefined)
    ensure(
      raw.targets !== undefined && profile === undefined && !targetOverrides && tier === undefined,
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
    'profile?': string,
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
    'timeoutMs?': timeoutMs,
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

type TargetEntries = Readonly<NonNullable<EvalRunPlanV1['targets']>>;
type Selection =
  | { source: 'cli-profile' | 'plan-profile'; profile: EvalConfigProfileV1; entries: TargetEntries }
  | { source: 'cli-target' | 'plan-targets'; entries: TargetEntries }
  | { source: 'cli-tier' | 'plan-tier' | 'suite-tier'; tier: EvalTier };

function selectTargets(raw: EvalRunPlanV1, options: PlanOptions, active: ResolvedSuite[]): Selection {
  const named = (source: 'cli-profile' | 'plan-profile', name: string): Selection => {
    const profile = resolveProfile(name, options.userConfig);
    return { source, profile, entries: profile.targets };
  };
  if (options.profile) return named('cli-profile', options.profile);
  if (options.targetOverrides)
    return { source: 'cli-target', entries: options.targetOverrides.map((ref) => ({ ref })) };
  if (options.tier) return { source: 'cli-tier', tier: options.tier };
  if (raw.profile) return named('plan-profile', raw.profile);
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

function expandAgent(spec: string | EvalAgentRef, config?: EvalUserConfigV1): EvalAgentRef {
  return typeof spec === 'string' ? resolveJudgeSpecOrPreset(spec, config) : structuredClone(spec);
}

function expandTarget({ judge, ...target }: TargetEntries[number], config?: EvalUserConfigV1): EvalTarget {
  let resolved: EvalTarget;
  if ('ref' in target) {
    const { ref, ...overrides } = target;
    resolved = { ...resolveTargetPreset(ref, config), ...overrides };
  } else resolved = target;
  if (judge !== undefined) resolved.judge = expandAgent(judge, config);
  return resolved;
}

function expandPlan(raw: EvalRunPlanV1, { userConfig, judgeOverride, userSimulator }: PlanOptions, selection: Selection) {
  const active = 'profile' in selection ? selection.profile : undefined;
  const defaultJudge = raw.grader?.defaultJudge ?? active?.defaultJudge ?? userConfig?.defaultJudge;
  const entries: TargetEntries =
    'tier' in selection ? tierEntries(selection.tier, userConfig) : selection.entries;
  const targets = entries.map(entry => expandTarget(entry, userConfig));
  list(targetShape, 1)(targets);
  const { profile, targetTier, grader, userSimulator: configuredSimulator, ...base } = raw;
  const simulator = userSimulator ?? configuredSimulator ?? active?.userSimulator;
  const p = {
    ...base,
    ...(simulator !== undefined ? { userSimulator: expandAgent(simulator, userConfig) } : {}),
    targets,
    suite: [raw.suite].flat(),
    targetResolutionSource: selection.source,
    ...('tier' in selection ? { resolvedTargetTier: selection.tier } : {}),
    ...(grader || defaultJudge !== undefined || judgeOverride !== undefined
      ? {
          grader: {
            ...grader,
            ...(defaultJudge !== undefined ? { defaultJudge: expandAgent(defaultJudge, userConfig) } : {}),
            ...(judgeOverride !== undefined ? { judgeOverride: expandAgent(judgeOverride, userConfig) } : {}),
          },
        }
      : {}),
  } as Omit<Plan, 'cells'> & Pick<EvalRunPlanV1, 'cells'>;
  if (p.userSimulator) agent(p.userSimulator);
  if (p.grader?.defaultJudge) agent(p.grader.defaultJudge);
  if (p.grader?.judgeOverride) agent(p.grader.judgeOverride);
  if (p.grader && grader?.defaultJudge === undefined && defaultJudge !== undefined)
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

function lostJudgePairs(raw: EvalRunPlanV1, selection: Selection, plan: Plan, config?: EvalUserConfigV1) {
  if (!selection.source.startsWith('cli-')) return false;
  const previous = raw.profile && Object.hasOwn(config?.profiles ?? {}, raw.profile)
    ? config?.profiles?.[raw.profile].targets : raw.targets;
  return previous?.some(entry => {
    if (entry.judge === undefined) return false;
    if (selection.source !== 'cli-profile') return true;
    try {
      const original = expandTarget(entry, config);
      targetShape(original);
      const replacement = plan.targets.find(t => t.id === original.id);
      return !replacement?.judge ||
        (original.isolation ?? 'default') !== (replacement.isolation ?? 'default') ||
        original.materializationPlatform !== replacement.materializationPlatform ||
        digest(original.agent) !== digest(replacement.agent) || digest(original.judge) !== digest(replacement.judge);
    } catch (error) {
      // A stale, overridden preset cannot prove the pairing was preserved.
      if (error instanceof EvalError) return true;
      throw error;
    }
  });
}

export async function preparePlan(file: PlanInput, options: PlanOptions) {
  const input = typeof file === 'string' ? await argumentPath(file, '--plan', 'file') : file;
  const raw = readPlan(typeof input === 'string'
    ? await json(input).catch(error => sanitizePathError(error, '--plan')) : input.draft, options);
  const base = typeof input === 'string' ? path.dirname(input) : await argumentPath(input.baseDir, '--plan-base-dir', 'directory');
  const suiteLabel = options.suiteOverride ? '--suite' : 'suite';
  raw.suite = await Promise.all([raw.suite].flat().map(name =>
    argumentPath(name, suiteLabel, 'file', options.suiteOverride ? undefined : base)));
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
      subject.dirs = await Promise.all(subject.dirs.map(dir => argumentPath(dir, 'variants[].subject.dirs', 'directory', base)));
    }
    if (subject.kind !== 'aw-plugins') continue;
    const workspace = subject.workspaceRoot ??
      (await findNearestCatalogWorkspaceRoot({ from: base })) ?? (typeof file === 'string' ? process.cwd() : base);
    subject.workspaceRoot = await argumentPath(workspace, 'variants[].subject.workspaceRoot', 'directory', base);
    for (const platform of new Set(plan.targets.map((target) => target.materializationPlatform))) {
      if (await hasSensitivePluginOverrides(subject.workspaceRoot, platform, subject.plugins)) {
        throw new EvalError('sensitiveConfigRejected', 'Remove sensitive plugin settings.', 3);
      }
    }
  }
  const resolved = withCells(plan);
  const warnings: EvalWarning[] = [];
  if (lostJudgePairs(raw, selection, resolved, options.userConfig)) warnings.push({
    scope: 'plan', severity: 'warn', code: 'targetJudgeOverridesCleared',
    message: 'Target selection removed or changed a per-target judge. Review judge assignments before running.',
  });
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
  const defaultJudgeOrigin = resolved.grader?.defaultJudgeSource === 'config'
    ? 'preset' : origin(raw.grader?.defaultJudge);
  const simulatorOrigin: ConfigRoleOrigin = options.userSimulator !== undefined ? 'cli-override'
    : origin(raw.userSimulator ?? ('profile' in selection ? selection.profile.userSimulator : undefined));
  return { plan: resolved, suites, cases, warnings, targetOrigins, targetJudgeOrigins, defaultJudgeOrigin, simulatorOrigin };
}
