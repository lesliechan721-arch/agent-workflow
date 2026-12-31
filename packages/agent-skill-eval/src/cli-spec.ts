import { CONFIGURED_ACP_PRESETS, EVAL_TIERS } from './types.js';
import { PLATFORM_TARGETS } from '@lesliechan721/aw-plugin-core';
import { EvalError } from './common.js';

export interface CliOptionDef {
  readonly type: 'boolean' | 'string';
  readonly multiple?: boolean;
  readonly short?: string;
  readonly arg?: string;
  readonly choices?: readonly string[];
  readonly description: string;
}

export const CLI_OPTIONS = {
  json: { type: 'boolean', description: 'Output machine-readable JSON' },
  help: { type: 'boolean', short: 'h', description: 'Show help for this command (combine with --json for structured help)' },
  version: { type: 'boolean', description: 'Show engine version (top-level only)' },
  probe: { type: 'string', arg: '<spec-or-preset>', description: 'Run a live read-only tool round-trip probe against one agent (conflicts with --agent, --models)' },
  resume: { type: 'string', arg: '<dir-or-id>', description: 'Resume an interrupted run, grade, or comparison using frozen settings' },
  source: { type: 'string', arg: '<url-or-preset>', description: 'Pricing source URL or preset name' },
  breakdown: { type: 'string', multiple: true, arg: '<dims>', description: 'Reveal and slice blind comparison by suite, tag, or explicitSkill (conflicts with --no-reveal)' },
  'retry-errors': { type: 'boolean', description: 'With --resume, retry previously errored items only (never retries ordinary failures)' },
  'no-pricing-fetch': { type: 'boolean', description: 'Skip automatic online pricing cache refresh on formal run' },
  'dry-run': { type: 'boolean', description: 'Preview matrix, call budget, warnings, and side effects without executing models or deleting files' },
  config: { type: 'string', arg: '<abs-file>', description: 'User preset config file (strict absolute path, no .. segments, no symlinks)' },
  'no-config': { type: 'boolean', description: 'Ignore user config, pricing cache, and usage history cache' },
  run: { type: 'string', multiple: true, arg: '<run-dir>', description: 'Frozen run directory to reconcile' },
  plan: { type: 'string', arg: '<file|->', description: 'Plan JSON file path, or - to read a draft plan from stdin (requires --dry-run)' },
  'plan-base-dir': { type: 'string', arg: '<dir>', description: 'Base directory for resolving relative paths in stdin --plan - drafts' },
  tier: { type: 'string', multiple: true, arg: '<tier>', choices: EVAL_TIERS, description: 'Target capability tier (single value on run; conflicts with --target)' },
  platform: { type: 'string', arg: '<platform>', choices: PLATFORM_TARGETS, description: 'Materialization platform target' },
  label: { type: 'string', arg: '<text>', description: 'Human-readable display label' },
  default: { type: 'boolean', description: 'Mark preset as default (on set-target: default within its tier; on set-judge: set defaultJudge)' },
  'no-default': { type: 'boolean', description: 'Clear default flag on target preset (conflicts with --default)' },
  out: { type: 'string', arg: '<new-dir>', description: 'Explicit new output directory (omit to use out-of-repo default cache root)' },
  root: { type: 'string', arg: '<abs-dir>', description: 'Explicit cache root directory to clean (strict absolute path)' },
  'older-than': { type: 'string', arg: '<duration>', description: 'Retention threshold such as 14d, 24h, 30m, or 0s (default: 14d)' },
  profile: { type: 'string', arg: '<name>', description: 'Select a named profile from user config (conflicts with --target and --tier)' },
  'default-judge': { type: 'string', arg: '<judgeRef>', description: 'Name of an existing judge preset for this profile' },
  target: { type: 'string', multiple: true, arg: '<preset>', description: 'Override targets using named presets from user config (conflicts with --tier and --profile)' },
  suite: { type: 'string', multiple: true, arg: '<file>', description: 'Suite JSON file path' },
  judge: { type: 'string', arg: '<spec-or-preset>', description: 'Override judge with a named judge preset or driver[/preset]:model[@effort]' },
  'user-simulator': { type: 'string', arg: '<spec-or-preset>', description: 'Override simulated-user agent (must satisfy zero-tool or OS read-only safety)' },
  agent: { type: 'string', arg: '<spec>', description: 'Filter driver inspection by driver[/preset][:model[@effort]] or specify preset agent' },
  models: { type: 'boolean', description: 'Probe live model directories (read-only, zero generation cost)' },
  'acp-command': { type: 'string', multiple: true, arg: '<arg>', description: 'Custom ACP executable and args for acp/custom (use --acp-command=--flag for leading dashes)' },
  grade: { type: 'string', arg: '<id>', description: 'Grade ID to report (defaults to v1 or latest)' },
  'compare-grade': { type: 'string', arg: '<base-id>', description: 'Baseline grade ID for trial-level flip comparison' },
  compare: { type: 'string', arg: '<id>', description: 'Comparison ID inside <run-dir>/comparisons/ to report' },
  concurrency: { type: 'string', arg: '<n>', description: 'Positive integer worker concurrency for grading or blind comparison' },
  'compare-id': { type: 'string', arg: '<id>', description: 'Comparison ID for single-run compare (default: c1)' },
  cells: { type: 'string', arg: '<cellA,cellB>', description: 'Two comma-separated cell IDs for single-run compare' },
  case: { type: 'string', multiple: true, arg: '<caseKey>', description: 'Filter regrade trials or compare pairs by suiteId::caseId (also accepts comma-separated values)' },
  tag: { type: 'string', multiple: true, arg: '<tag>', description: 'Filter compare pairs by case tag (also accepts comma-separated values)' },
  split: { type: 'string', multiple: true, arg: '<split>', description: 'Filter compare pairs by split (also accepts comma-separated values)' },
  'cell-a': { type: 'string', arg: '<id>', description: 'Cell ID from <run-dir-a> for cross-run compare' },
  'cell-b': { type: 'string', arg: '<id>', description: 'Cell ID from <run-dir-b> for cross-run compare' },
  criteria: { type: 'string', arg: '<text-or-file>', description: 'Extra blind comparison criteria text or file path' },
  'include-trajectory': { type: 'boolean', description: 'Include redacted action trajectory in blind comparison (disables auto-authorize)' },
  'no-reveal': { type: 'boolean', description: 'Keep comparison report strictly anonymous without reading reveal-map.json (conflicts with --breakdown)' },
  'grade-id': { type: 'string', arg: '<id>', description: 'Output grade ID (default: v1 on run, next available on regrade)' },
  'allow-partial': { type: 'boolean', description: 'Allow partial grading/comparison by marking missing or modified cases unscored/skipped' },
  'strict-isolation': { type: 'boolean', description: 'Fail closed if any active target, judge, or simulator is host-shared' },
  'allow-unrestricted-judge': { type: 'boolean', description: 'Explicitly allow advisory-safety judges such as acp/* (exposes credential risk; never applies to userSimulator or readonly-agent)' },
} as const satisfies Record<string, CliOptionDef>;

export type OptionName = keyof typeof CLI_OPTIONS;

type ParseArgsOptionMap = {
  [K in OptionName]: {
    type: (typeof CLI_OPTIONS)[K]['type'];
  } & ((typeof CLI_OPTIONS)[K] extends { multiple: true } ? { multiple: true } : object)
    & ((typeof CLI_OPTIONS)[K] extends { short: infer S extends string } ? { short: S } : object);
};

export const PARSE_ARGS_OPTIONS = Object.fromEntries(
  Object.entries(CLI_OPTIONS).map(([name, def]) => [
    name,
    {
      type: def.type,
      ...('multiple' in def && def.multiple ? { multiple: true } : {}),
      ...('short' in def && def.short ? { short: def.short } : {}),
    },
  ]),
) as unknown as ParseArgsOptionMap;

export interface CommandOptionSpec {
  readonly name: OptionName;
  readonly arg?: string;
  readonly required?: boolean;
  readonly repeatable?: boolean;
  readonly description?: string;
}

export interface CommandSpec {
  readonly id: string;
  readonly summary: string;
  readonly usage: readonly string[];
  readonly options: readonly (OptionName | CommandOptionSpec)[];
  readonly acceptsPositionals?: boolean;
  readonly subcommands?: readonly string[];
  readonly notes?: readonly string[];
  readonly inputShape?: Record<string, unknown>;
  readonly examples: readonly string[];
}

export const EXIT_CODES: Readonly<Record<string, string>> = Object.freeze({
  '0': 'success',
  '1': 'runtime, evaluation, or safety/policy failure',
  '2': 'invalid arguments, unsupported option, invalid plan/suite, resume mismatch, unknown preset, or empty matrix',
  '3': 'invalid or sensitive user config',
  '130/143': 'interrupted by SIGINT / SIGTERM',
});

export const RUNS_CLEAN_CAUTION =
  'runs clean defaults to 14d. Do not run it while a cross-run compare uses an explicit --out outside the cache root.';

const PLAN_SUBJECT_BRANCHES =
  'variants[].subject: { kind: "none" } | { kind: "skill-dirs", dirs, targetSkill? } | { kind: "aw-plugins", plugins, scope?, targetSkill?, ablateSkills?, runtimeMode?, workspaceRoot? }';

const PLAN_INPUT_SHAPE = {
  schemaVersion: 'aw.eval-plan.v1',
  required: ['schemaVersion', 'suite', 'trials', 'variants'],
  skeleton: {
    schemaVersion: 'aw.eval-plan.v1',
    suite: 'suite.json',
    trials: 1,
    variants: [
      { id: 'baseline', subject: { kind: 'none' } },
      { id: 'candidate', subject: { kind: 'skill-dirs', dirs: ['skills/my-skill'], targetSkill: 'my-skill' } },
    ],
    targets: [
      { ref: 'target-a', judge: 'judge-b' },
      { id: 'inline-target', materializationPlatform: 'codex', agent: { driver: 'codex', model: 'MODEL_ID', effort: 'low' } },
    ],
    grader: { defaultJudge: 'judge-preset-or-agent-object' },
  },
  notes: [
    `${PLAN_SUBJECT_BRANCHES}.`,
    'targets[] supports preset refs ({ ref, judge? }) or inline objects ({ id, materializationPlatform, agent, isolation?, judge? }); use targets[].judge for per-target cross-judging; agent must be an object, not a CLI string.',
    'Choose one of profile, targets[] or targetTier. Explicit cells[] require fixed targets[] without --profile/--target/--tier.',
    'Optional top-level keys: profile, targetTier, cells, filter ({ caseKeys?, splits?, tags? }), metrics ({ primary?: "itt"|"valid", baselineVariant? }), concurrency, timeoutMs, failFastConsecutiveErrors, userSimulator.',
  ],
};

const SUITE_INPUT_SHAPE = {
  schemaVersion: 'aw.eval-suite.v1',
  required: ['schemaVersion', 'suite', 'cases'],
  skeleton: {
    schemaVersion: 'aw.eval-suite.v1',
    suite: { id: 'my-suite', title: 'Suite title', targetSkill: 'my-skill', targetTier: 'standard' },
    cases: [
      {
        id: 'case_1',
        prompt: 'User task prompt',
        explicitSkill: 'my-skill',
        checks: [
          { id: 'unchanged', kind: 'file-diff-scope', unchanged: true },
          { id: 'rubric', kind: 'judge-rubric', mode: 'zero-tool', criterion: 'Check requirement', scale: 'binary', evidence: ['final-output'] },
        ],
      },
    ],
  },
  checkKinds: ['git-state', 'file-exact', 'file-diff-scope', 'file-match', 'json-assert', 'command', 'trigger-loaded', 'tool-trace', 'judge-rubric'],
  interactionModes: ['single-turn', 'scripted', 'simulated-user'],
};

const CONFIG_INPUT_SHAPE = {
  schemaVersion: 'aw.eval-config.v1',
  skeleton: {
    schemaVersion: 'aw.eval-config.v1',
    defaultJudge: 'judge-name',
    judges: { 'judge-name': { driver: 'codex', model: 'MODEL_ID', effort: 'high' } },
    targets: { 'target-name': { materializationPlatform: 'codex', agent: { driver: 'codex', model: 'MODEL_ID', effort: 'medium' }, tiers: ['standard'], default: true } },
    profiles: { review: { targets: [{ ref: 'target-name', judge: 'judge-name' }] } },
    pricingOverrides: { 'MODEL_ID': { inputPerMillionUsd: 0, outputPerMillionUsd: 0 } },
  },
  platforms: [...PLATFORM_TARGETS],
  tiers: [...EVAL_TIERS],
  configuredAcpPresets: [...CONFIGURED_ACP_PRESETS],
};

const profileUsage = 'config set-profile <name> --target <targetRef[:judgeRef]>... [--default-judge <judgeRef>] [--user-simulator <judgeRef>] [--label <text>] [--config FILE] [--json]';

export const COMMANDS: Readonly<Record<string, CommandSpec>> = Object.freeze({
  version: {
    id: 'version',
    summary: 'Show the Eval engine version and advertised capabilities.',
    usage: ['version [--json]'],
    options: ['json'],
    examples: ['version --json'],
  },
  cases: {
    id: 'cases',
    summary: 'Validate aw.eval-suite.v1 evaluation suite files.',
    usage: ['cases validate <suite...> [--suite FILE...] [--json]'],
    subcommands: ['cases validate'],
    options: [],
    inputShape: SUITE_INPUT_SHAPE,
    examples: ['cases validate evals/diagnostic-cases.json --json'],
  },
  'cases validate': {
    id: 'cases validate',
    summary: 'Validate one or more aw.eval-suite.v1 suite files and compute execution/grading digests.',
    usage: ['cases validate <suite...> [--suite FILE...] [--json]'],
    acceptsPositionals: true,
    options: [{ name: 'suite', repeatable: true }, 'json'],
    inputShape: SUITE_INPUT_SHAPE,
    examples: ['cases validate evals/diagnostic-cases.json --json'],
  },
  drivers: {
    id: 'drivers',
    summary: 'Inspect evaluation drivers, isolation levels, and available models.',
    usage: ['drivers inspect [driver[/preset][:model[@effort]]] [--agent SPEC] [--acp-command ARG...] [--models] [--config FILE | --no-config] [--json]'],
    subcommands: ['drivers inspect'],
    options: [],
    examples: ['drivers inspect --models --json'],
  },
  'drivers inspect': {
    id: 'drivers inspect',
    summary: 'Inspect built-in or specified drivers (availability, isolation, judgeSafety, capabilities, and optional --models discovery).',
    usage: ['drivers inspect [driver[/preset][:model[@effort]]] [--agent SPEC] [--acp-command ARG...] [--models] [--config FILE | --no-config] [--json]'],
    acceptsPositionals: true,
    options: [
      { name: 'agent', description: 'Inspect one driver spec (mutually exclusive with positional selector)' },
      { name: 'acp-command', repeatable: true },
      'models',
      'config',
      'no-config',
      'json',
    ],
    notes: [
      'Omitting a driver selector inspects all 6 built-in channels: codex, pi, claude, acp/agy, acp/opencode, acp/copilot.',
      'Add --models only when model IDs are needed (read-only discovery, 15s timeout, zero generation cost).',
    ],
    examples: ['drivers inspect --json', 'drivers inspect codex --models --json'],
  },
  doctor: {
    id: 'doctor',
    summary: 'Check evaluation drivers + user config, or run an explicit live tool round-trip probe.',
    usage: [
      'doctor [--agent SPEC] [--acp-command ARG...] [--models] [--config FILE | --no-config] [--json]',
      'doctor --probe <spec-or-preset> [--acp-command ARG...] [--config FILE | --no-config] [--json]',
    ],
    options: [
      'probe',
      { name: 'agent', description: 'Inspect one driver spec (conflicts with --probe)' },
      { name: 'acp-command', repeatable: true },
      { name: 'models', description: 'Probe live model directories (conflicts with --probe)' },
      'config',
      'no-config',
      'json',
    ],
    notes: [
      '--probe starts one real isolated session and may incur model usage/cost; use only when explicitly requested.',
      '--probe cannot be combined with --agent, --models, or simultaneous --config + --no-config.',
    ],
    examples: ['doctor --json', 'doctor --probe codex:gpt-6.3-astra@low --json'],
  },
  status: {
    id: 'status',
    summary: 'Show read-only progress counts, error histogram, and active elapsed time for a published run, grade, or comparison directory.',
    usage: ['status <dir> [--json]'],
    acceptsPositionals: true,
    options: ['json'],
    notes: ['Pass a published run dir, <run-dir>/grades/<gradeId>, or comparison dir. Never pass a .stage-* staging directory.'],
    examples: ['status /path/to/run-dir --json'],
  },
  runs: {
    id: 'runs',
    summary: 'Manage cached out-of-repo evaluation runs.',
    usage: ['runs clean [--older-than <duration>] [--root <abs-dir>] [--dry-run] [--json]'],
    subcommands: ['runs clean'],
    options: [],
    notes: [RUNS_CLEAN_CAUTION],
    examples: ['runs clean --older-than 14d --dry-run --json'],
  },
  'runs clean': {
    id: 'runs clean',
    summary: 'Safely clean expired out-of-repo evaluation run directories owned by aw-skill-eval.',
    usage: ['runs clean [--older-than <duration>] [--root <abs-dir>] [--dry-run] [--json]'],
    options: ['older-than', 'root', 'dry-run', 'json'],
    notes: [
      RUNS_CLEAN_CAUTION,
      'Always preview with --dry-run --json first. Only owned, terminal, unreferenced directories older than --older-than are eligible.',
    ],
    examples: ['runs clean --older-than 14d --dry-run --json', 'runs clean --root /abs/cache-dir --dry-run --json'],
  },
  pricing: {
    id: 'pricing',
    summary: 'Inspect or refresh cached model pricing rates.',
    usage: [
      'pricing show [--config FILE | --no-config] [--json]',
      'pricing sync [--source <url-or-preset>] [--config FILE] [--json]',
    ],
    subcommands: ['pricing show', 'pricing sync'],
    options: [],
    examples: ['pricing show --json'],
  },
  'pricing show': {
    id: 'pricing show',
    summary: 'Inspect the local pricing cache status and configured pricing overrides.',
    usage: ['pricing show [--config FILE | --no-config] [--json]'],
    options: ['config', 'no-config', 'json'],
    examples: ['pricing show --json'],
  },
  'pricing sync': {
    id: 'pricing sync',
    summary: 'Fetch and refresh the local model pricing cache from network.',
    usage: ['pricing sync [--source <url-or-preset>] [--config FILE] [--json]'],
    options: ['source', 'config', 'json'],
    examples: ['pricing sync --json'],
  },
  config: {
    id: 'config',
    summary: 'Inspect or atomically edit aw.eval-config.v1 user presets.',
    usage: [
      'config show [--config FILE | --no-config] [--json]',
      'config set-target <name> --platform <platform> --agent <spec> [--tier <tier>...] [--label <text>] [--default | --no-default] [--config FILE] [--json]',
      profileUsage,
      'config set-judge <name> --agent <spec> [--label <text>] [--default] [--config FILE] [--json]',
      'config set-default-judge <name-or-spec> [--config FILE] [--json]',
      'config unset (target <name> | judge <name> | profile <name> | default-judge) [--config FILE] [--json]',
    ],
    subcommands: ['config show', 'config set-target', 'config set-profile', 'config set-judge', 'config set-default-judge', 'config unset'],
    options: [],
    inputShape: CONFIG_INPUT_SHAPE,
    notes: ['--config must be an absolute path without .. segments or symlinks. set-target/set-profile/set-judge overwrite the whole entry.'],
    examples: ['config show --json'],
  },
  'config show': {
    id: 'config show',
    summary: 'Read and display the active aw.eval-config.v1 user configuration (read-only).',
    usage: ['config show [--config FILE | --no-config] [--json]'],
    options: ['config', 'no-config', 'json'],
    inputShape: CONFIG_INPUT_SHAPE,
    examples: ['config show --json'],
  },
  'config set-target': {
    id: 'config set-target',
    summary: 'Create or overwrite a named target preset in user config.',
    usage: ['config set-target <name> --platform <platform> --agent <spec> [--tier <tier>...] [--label <text>] [--default | --no-default] [--config FILE] [--json]'],
    acceptsPositionals: true,
    options: [
      { name: 'platform', required: true },
      { name: 'agent', required: true, description: 'Agent spec driver[/preset]:model[@effort]' },
      { name: 'tier', repeatable: true },
      'label',
      'default',
      'no-default',
      'config',
      'json',
    ],
    notes: ['Overwrites the entire target entry; repeat --tier for multiple tiers. --default and --no-default conflict.'],
    examples: ['config set-target codex-std --platform codex --agent codex:gpt-6.3-astra@medium --tier standard --default --json'],
  },
  'config set-profile': {
    id: 'config set-profile',
    summary: 'Create or replace a named profile with existing target and judge presets.',
    usage: [profileUsage],
    acceptsPositionals: true,
    options: [
      { name: 'target', arg: '<targetRef[:judgeRef]>', required: true, repeatable: true, description: 'Target preset with an optional paired judge preset' },
      'default-judge',
      { name: 'user-simulator', arg: '<judgeRef>', description: 'Existing judge preset for simulated users' },
      'label', 'config', 'json',
    ],
    examples: ['config set-profile cross --target a:judge-b --target b:judge-a --json'],
  },
  'config set-judge': {
    id: 'config set-judge',
    summary: 'Create or overwrite a named judge preset in user config.',
    usage: ['config set-judge <name> --agent <spec> [--label <text>] [--default] [--config FILE] [--json]'],
    acceptsPositionals: true,
    options: [
      { name: 'agent', required: true, description: 'Judge spec driver[/preset]:model[@effort]' },
      'label',
      'default',
      'config',
      'json',
    ],
    examples: ['config set-judge codex-high --agent codex:gpt-6.3-astra@high --default --json'],
  },
  'config set-default-judge': {
    id: 'config set-default-judge',
    summary: 'Set top-level defaultJudge to a named judge preset or agent spec.',
    usage: ['config set-default-judge <name-or-spec> [--config FILE] [--json]'],
    acceptsPositionals: true,
    options: ['config', 'json'],
    examples: ['config set-default-judge codex-high --json'],
  },
  'config unset': {
    id: 'config unset',
    summary: 'Remove a profile, target preset, judge preset, or defaultJudge from user config.',
    usage: ['config unset (target <name> | judge <name> | profile <name> | default-judge) [--config FILE] [--json]'],
    acceptsPositionals: true,
    options: ['config', 'json'],
    examples: ['config unset target codex-std --json', 'config unset default-judge --json'],
  },
  run: {
    id: 'run',
    summary: 'Preview (--dry-run) or execute/resume an aw.eval-plan.v1 evaluation matrix.',
    usage: [
      'run --plan - [--plan-base-dir <dir>] [overrides...] --dry-run [--json]',
      'run --plan <plan.json> [--out <new-dir>] [overrides...] [--dry-run] [--json]',
      'run --resume <run-dir> [--retry-errors] [--no-pricing-fetch] [--dry-run] [--json]',
    ],
    options: [
      'plan',
      'plan-base-dir',
      { name: 'suite', repeatable: true },
      'profile',
      { name: 'target', repeatable: true },
      { name: 'tier', repeatable: false, description: 'Select targets matching one tier from user config (conflicts with --target and --profile)' },
      'judge',
      'user-simulator',
      'config',
      'no-config',
      'strict-isolation',
      'grade-id',
      'allow-partial',
      'allow-unrestricted-judge',
      'out',
      'resume',
      'retry-errors',
      'no-pricing-fetch',
      'dry-run',
      'json',
    ],
    inputShape: PLAN_INPUT_SHAPE,
    notes: [
      'Use --plan - with --dry-run for stdin draft previews (max 1 MiB UTF-8; forbidden on formal run or --resume).',
      'Omit --out on formal run for default out-of-repo cache; --retry-errors requires --resume and --out conflicts with --resume.',
    ],
    examples: [
      'run --plan - --plan-base-dir . --profile cross --dry-run --json < plan.json',
      'run --resume /path/to/run-dir --dry-run --json',
    ],
  },
  reconcile: {
    id: 'reconcile',
    summary: 'Check coverage and freshness against a plan without running models or setup commands.',
    usage: ['reconcile --plan <file|-> [--plan-base-dir <dir>] --run <run-dir>... [--grade <id>] [overrides...] [--json]'],
    options: [
      { name: 'plan', required: true, description: 'Current plan JSON file or - for stdin' },
      'plan-base-dir',
      { name: 'run', required: true },
      { name: 'grade', description: 'Use only this grade ID and skip runs without it (default: merge all grades per attempt)' },
      'suite', 'profile', 'target',
      { name: 'tier', repeatable: false, description: 'Select one target tier (conflicts with --target and --profile)' },
      'judge', 'user-simulator', 'config', 'no-config',
      { name: 'strict-isolation', description: 'Require strict target isolation in the current plan' },
      'json',
    ],
    notes: ['Matching attempts include failed grades. Check gradeSources for results and judge bindings.'],
    examples: ['reconcile --plan plan.json --run batch-a --run batch-b --json'],
  },
  regrade: {
    id: 'regrade',
    summary: 'Re-score frozen trials in <run-dir> without re-running subject models.',
    usage: ['regrade <run-dir> [--suite <updated.json>...] [--case <caseKey>...] [--grade-id <id>] [--compare-grade <base-id>] [--judge <spec-or-preset>] [--resume <grade-id> [--retry-errors]] [--concurrency <n>] [--config FILE | --no-config] [--strict-isolation] [--allow-partial] [--allow-unrestricted-judge] [--dry-run] [--json]'],
    acceptsPositionals: true,
    options: [
      'resume',
      'retry-errors',
      'concurrency',
      'strict-isolation',
      { name: 'suite', repeatable: true },
      { name: 'case', repeatable: true },
      'grade-id',
      'judge',
      'config',
      'no-config',
      'allow-partial',
      'allow-unrestricted-judge',
      'compare-grade',
      'dry-run',
      'json',
    ],
    notes: [
      'Outputs a new grade under <run-dir>/grades/<gradeId>/. Use --compare-grade for trial-level flips[] and comparisonScope.',
      'Every --case key must match after the frozen plan filter. Repeat the same selection on --resume. Subset metrics cover selected trials only.',
      'Never reads host defaultJudge implicitly; uses --judge > check.judge > frozen targets[].judge > frozen grader.defaultJudge.',
    ],
    examples: [
      'regrade /path/to/run-dir --case demo::one --case demo::two --dry-run --json',
      'regrade /path/to/run-dir --judge codex:gpt-6.3-astra@high --compare-grade v1 --dry-run --json',
      'regrade /path/to/run-dir --suite updated-suite.json --grade-id v2 --compare-grade v1 --dry-run --json',
    ],
  },
  compare: {
    id: 'compare',
    summary: 'Run double-blind pairwise comparison on frozen outputs without re-running subject models.',
    usage: [
      'compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] [filters/judge...] [--dry-run] [--json]',
      'compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] [--out <new-dir>] [filters/judge...] [--dry-run] [--json]',
      'compare [<run-dir>] --resume <dir-or-id> [--retry-errors] [--concurrency <n>] [--dry-run] [--json]',
    ],
    acceptsPositionals: true,
    options: [
      'resume',
      'retry-errors',
      'concurrency',
      'cells',
      'compare-id',
      'cell-a',
      'cell-b',
      'out',
      { name: 'case', repeatable: true },
      { name: 'tag', repeatable: true },
      { name: 'split', repeatable: true },
      'judge',
      'config',
      'no-config',
      'criteria',
      'include-trajectory',
      'allow-partial',
      'strict-isolation',
      'allow-unrestricted-judge',
      { name: 'no-reveal', description: 'Accepted for explicitness; compare output is already strictly anonymous (use report --no-reveal when reading later)' },
      'dry-run',
      'json',
    ],
    notes: [
      'Single-run mode uses --cells / --compare-id (writes <run-dir>/comparisons/<id>); cross-run mode uses --cell-a / --cell-b / --out.',
      'Does not inherit frozen allowUnrestrictedJudge or host defaultJudge.',
    ],
    examples: [
      'compare /path/to/run-dir --compare-id c1 --judge codex:gpt-6.3-astra@high --dry-run --json',
      'compare /path/to/run-a /path/to/run-b --tag compare-eligible --judge codex:gpt-6.3-astra@high --dry-run --json',
    ],
  },
  report: {
    id: 'report',
    summary: 'Render a frozen run grade report, grade flip comparison, or blind/revealed comparison report.',
    usage: [
      'report <run-dir> [--grade <id>] [--compare-grade <base-id>] [--json]',
      'report <run-dir> --compare <id> [--no-reveal | --breakdown <dims>...] [--json]',
      'report <cmp-dir> [--no-reveal | --breakdown <dims>...] [--json]',
    ],
    acceptsPositionals: true,
    options: [
      'grade',
      'compare-grade',
      'compare',
      'no-reveal',
      { name: 'breakdown', repeatable: true },
      'json',
    ],
    notes: [
      'Always pass --no-reveal when reading a blind comparison before reveal authorization (never read reveal-map.json).',
      '--breakdown (suite, tag, explicitSkill) reveals sources and conflicts with --no-reveal.',
    ],
    examples: [
      'report /path/to/run-dir --json',
      'report /path/to/run-dir --compare c1 --no-reveal --json',
      'report /path/to/cmp-dir --breakdown suite,tag --json',
    ],
  },
});

const OVERVIEW_ORDER = [
  'version',
  'cases validate',
  'drivers inspect',
  'status',
  'runs clean',
  'pricing sync',
  'pricing show',
  'doctor',
  'config show',
  'config set-target',
  'config set-profile',
  'config set-judge',
  'config set-default-judge',
  'config unset',
  'run',
  'regrade',
  'reconcile',
  'compare',
  'report',
] as const;

const GROUP_COMMANDS = new Set(['cases', 'drivers', 'runs', 'pricing', 'config']);

function lookupCommand(key: string): CommandSpec | null {
  return Object.hasOwn(COMMANDS, key) ? COMMANDS[key] : null;
}

export function resolveCommandSpec(cmd?: string, sub?: string): CommandSpec | 'overview' | null {
  if (cmd === undefined) return 'overview';
  if (cmd.includes(' ')) return null;
  if (GROUP_COMMANDS.has(cmd)) {
    if (sub === undefined) return lookupCommand(cmd);
    if (sub.includes(' ')) return null;
    return lookupCommand(`${cmd} ${sub}`);
  }
  return lookupCommand(cmd);
}

export function validateCommandPositionals(
  cmd: string,
  sub: string | undefined,
  args: readonly string[],
  spec: CommandSpec,
): void {
  if (GROUP_COMMANDS.has(cmd)) {
    if (sub !== undefined && !spec.acceptsPositionals && args.length > 0) {
      throw new EvalError('invalidArguments', `Unexpected argument "${args[0]}" for ${spec.id}. ${helpPointer(spec)}`, 2);
    }
  } else if (!spec.acceptsPositionals && sub !== undefined) {
    throw new EvalError('invalidArguments', `Unexpected argument "${sub}" for ${spec.id}. ${helpPointer(spec)}`, 2);
  }
}

export function allowedOptionSet(spec: CommandSpec): Set<OptionName> {
  const set = new Set<OptionName>(['json', 'help']);
  for (const item of spec.options) {
    set.add(typeof item === 'string' ? item : item.name);
  }
  return set;
}

function editDistance(a: string, b: string): number {
  const cols = b.length + 1;
  let prev = Array.from({ length: cols }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    for (let j = 1; j <= b.length; j++) {
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = curr;
  }
  return prev[b.length];
}

export function suggestOption(rawFlag: string | null | undefined, spec?: CommandSpec | null): string | null {
  if (!rawFlag) return null;
  const normalized = rawFlag.replace(/^-+/u, '').toLowerCase().replaceAll('_', '-');
  if (!normalized || normalized.length < 3) return null;
  const pool: string[] = spec ? [...allowedOptionSet(spec)] : Object.keys(CLI_OPTIONS);
  if (pool.includes(normalized)) return `--${normalized}`;
  const maxDist = normalized.length >= 5 ? 2 : 1;
  let best = maxDist + 1;
  let matches: string[] = [];
  for (const candidate of pool) {
    const d = editDistance(normalized, candidate);
    if (d < best) {
      best = d;
      matches = [candidate];
    } else if (d === best) {
      matches.push(candidate);
    }
  }
  return best <= maxDist && matches.length === 1 ? `--${matches[0]}` : null;
}

export function helpPointer(spec?: CommandSpec | null): string {
  return spec ? `Run "${spec.id} --help" for details.` : 'Run "--help" to list commands.';
}

export function validateCommandOptions(spec: CommandSpec, suppliedKeys: Iterable<string>): void {
  const allowed = allowedOptionSet(spec);
  for (const key of suppliedKeys) {
    if (!allowed.has(key as OptionName)) {
      const suggestion = suggestOption(`--${key}`, spec);
      const hint = suggestion ? ` Did you mean ${suggestion}?` : '';
      throw new EvalError(
        'invalidArguments',
        `Unsupported option --${key} for ${spec.id}.${hint} ${helpPointer(spec)}`,
        2,
      );
    }
  }
}

export interface HelpOptionView {
  flag: string;
  arg?: string;
  type: 'boolean' | 'string';
  required: boolean;
  repeatable: boolean;
  choices?: readonly string[];
  description: string;
}

export interface HelpPayload {
  command: string;
  summary: string;
  usage: readonly string[];
  commands?: readonly { command: string; usage: string; summary: string }[];
  subcommands?: readonly { name: string; usage: string; summary: string }[];
  options?: readonly HelpOptionView[];
  notes?: readonly string[];
  caution?: string;
  inputShape?: Record<string, unknown>;
  examples?: readonly string[];
  exitCodes: Readonly<Record<string, string>>;
}

function renderOptionView(entry: OptionName | CommandOptionSpec): HelpOptionView {
  const name = typeof entry === 'string' ? entry : entry.name;
  const base: CliOptionDef = CLI_OPTIONS[name];
  const override = typeof entry === 'string' ? undefined : entry;
  return {
    flag: `--${name}`,
    ...(base.arg ? { arg: override?.arg ?? base.arg } : {}),
    type: base.type,
    required: override?.required ?? false,
    repeatable: override?.repeatable ?? Boolean(base.multiple),
    ...(base.choices ? { choices: base.choices } : {}),
    description: override?.description ?? base.description,
  };
}

export function buildHelpPayload(cmd?: string, sub?: string): HelpPayload {
  const resolved = resolveCommandSpec(cmd, sub);
  if (!resolved) {
    const unknown = sub ? `${cmd} ${sub}` : String(cmd);
    throw new EvalError('invalidArguments', `Unknown command "${unknown}". Run "--help" to list commands.`, 2);
  }
  if (resolved === 'overview') {
    return {
      command: 'aw-skill-eval',
      summary: 'Validate suites, inspect drivers/models, preview (--dry-run) and run cross-host Skill evaluations, regrade, blind-compare, and report.',
      usage: ['aw-skill-eval <command> [options]'],
      commands: OVERVIEW_ORDER.map((id) => ({
        command: id,
        usage: COMMANDS[id].usage[0],
        summary: COMMANDS[id].summary,
      })),
      caution: RUNS_CLEAN_CAUTION,
      exitCodes: EXIT_CODES,
    };
  }
  return {
    command: resolved.id,
    summary: resolved.summary,
    usage: resolved.usage,
    ...(resolved.subcommands
      ? {
          subcommands: resolved.subcommands.map((id) => ({
            name: id,
            usage: COMMANDS[id].usage[0],
            summary: COMMANDS[id].summary,
          })),
        }
      : { options: resolved.options.map(renderOptionView) }),
    ...(resolved.notes ? { notes: resolved.notes } : {}),
    ...(resolved.inputShape ? { inputShape: resolved.inputShape } : {}),
    examples: resolved.examples,
    exitCodes: EXIT_CODES,
  };
}

export function resolveHelpPayload(
  cmd: string | undefined,
  sub: string | undefined,
  args: readonly string[],
  suppliedKeys: Iterable<string>,
): HelpPayload {
  if (cmd === undefined) {
    for (const key of suppliedKeys) {
      if (key !== 'help' && key !== 'json') {
        throw new EvalError('invalidArguments', `Unsupported option --${key} with --help. Run "--help" to list commands.`, 2);
      }
    }
    return buildHelpPayload();
  }
  const resolved = resolveCommandSpec(cmd, sub);
  if (!resolved || resolved === 'overview') {
    const unknown = sub ? `${cmd} ${sub}` : cmd;
    throw new EvalError('invalidArguments', `Unknown command "${unknown}". Run "--help" to list commands.`, 2);
  }
  validateCommandPositionals(cmd, sub, args, resolved);
  validateCommandOptions(resolved, suppliedKeys);
  return buildHelpPayload(cmd, sub);
}

function formatInputShapeSummary(command: string, shape: Record<string, unknown>): string[] {
  const schema = String(shape.schemaVersion ?? 'schema');
  const required = Array.isArray(shape.required) ? shape.required.map(String) : [];
  const skeletonKeys =
    shape.skeleton && typeof shape.skeleton === 'object' && !Array.isArray(shape.skeleton)
      ? Object.keys(shape.skeleton as Record<string, unknown>)
      : [];
  const detailParts: string[] = [];
  if (required.length) detailParts.push(`required: ${required.join(', ')}`);
  const extraKeys = skeletonKeys.filter((k) => !required.includes(k));
  if (extraKeys.length) detailParts.push(`${required.length ? 'optional' : 'keys'}: ${extraKeys.join(', ')}`);
  if (schema === 'aw.eval-plan.v1') detailParts.push('use targets[].judge for per-target cross-judging');
  const summaryLine = `Input JSON (${schema}): ${detailParts.join('; ')}.`;
  if (schema === 'aw.eval-plan.v1') {
    return [
      summaryLine,
      `  ${PLAN_SUBJECT_BRANCHES} (full skeleton: "${command} --help --json").`,
    ];
  }
  return [summaryLine, `  Full JSON skeleton: run "${command} --help --json".`];
}

export function formatHelpText(payload: HelpPayload): string {
  const lines: string[] = [payload.summary, '', ...payload.usage.map((u, i) => (i === 0 ? `Usage: ${u}` : `       ${u}`))];
  if (payload.commands?.length) {
    lines.push('', 'Commands:');
    const width = Math.max(...payload.commands.map((c) => c.command.length)) + 2;
    for (const c of payload.commands) lines.push(`  ${c.command.padEnd(width)}${c.summary}`);
    lines.push('', 'Run "<command> --help" (or "--help --json") for full options, examples, and input shapes.');
  }
  if (payload.subcommands?.length) {
    lines.push('', 'Subcommands:');
    const width = Math.max(...payload.subcommands.map((s) => s.name.length)) + 2;
    for (const s of payload.subcommands) lines.push(`  ${s.name.padEnd(width)}${s.summary}`);
    lines.push('', 'Run "<subcommand> --help" for exact options and examples.');
  }
  if (payload.options?.length) {
    lines.push('', 'Options:');
    const rendered = payload.options.map((o) => {
      const head = `${o.flag}${o.arg ? ' ' + o.arg : ''}`;
      const tags: string[] = [];
      if (o.required) tags.push('required');
      if (o.repeatable) tags.push('repeatable');
      if (o.choices) tags.push(`choices: ${o.choices.join('|')}`);
      const suffix = tags.length ? ` (${tags.join('; ')})` : '';
      return [head, `${o.description}${suffix}`] as const;
    });
    const width = Math.max(...rendered.map(([h]) => h.length)) + 2;
    for (const [h, d] of rendered) lines.push(`  ${h.padEnd(width)}${d}`);
  }
  if (payload.inputShape) {
    lines.push('', ...formatInputShapeSummary(payload.command, payload.inputShape));
  }
  if (payload.notes?.length) {
    lines.push('', 'Notes:');
    for (const n of payload.notes) lines.push(`  - ${n}`);
  }
  if (payload.caution) {
    lines.push('', `Caution: ${payload.caution}`);
  }
  if (payload.examples?.length) {
    lines.push('', 'Examples:');
    for (const ex of payload.examples) lines.push(`  ${ex}`);
  }
  lines.push('', 'Exit codes:');
  for (const [code, meaning] of Object.entries(payload.exitCodes)) lines.push(`  ${code}  ${meaning}`);
  return lines.join('\n');
}

interface TemplateToken {
  readonly text: string;
  readonly optional: boolean;
}

function tokenizeCommandTemplate(template: string): TemplateToken[] {
  const trimmed = template.trim();
  if (!trimmed) throw new EvalError('invalidArguments', 'Empty command template.', 2);
  if (/[|()]/u.test(trimmed)) {
    throw new EvalError('invalidArguments', `Disallowed shell/BNF meta-character in command template: ${trimmed}`, 2);
  }
  const tokens: TemplateToken[] = [];
  let depth = 0;
  let i = 0;
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/u.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;
    while (i < trimmed.length && trimmed[i] === '[') {
      depth++;
      i++;
      while (i < trimmed.length && /\s/u.test(trimmed[i])) i++;
    }
    if (i >= trimmed.length) break;
    const tokenOptional = depth > 0;
    let buf = '';
    let quote: '"' | "'" | null = null;
    let innerBrackets = 0;
    while (i < trimmed.length) {
      const ch = trimmed[i];
      if (quote) {
        if (ch === quote) quote = null;
        else buf += ch;
        i++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        i++;
        continue;
      }
      if (/\s/u.test(ch)) break;
      if (ch === '[') {
        innerBrackets++;
        buf += ch;
        i++;
        continue;
      }
      if (ch === ']') {
        if (innerBrackets > 0) {
          innerBrackets--;
          buf += ch;
          i++;
          continue;
        }
        if (depth <= 0) throw new EvalError('invalidArguments', `Unbalanced "]" in command template: ${trimmed}`, 2);
        depth--;
        i++;
        continue;
      }
      buf += ch;
      i++;
    }
    if (quote) throw new EvalError('invalidArguments', `Unclosed quote in command template: ${trimmed}`, 2);
    if (innerBrackets !== 0) {
      throw new EvalError('invalidArguments', `Unbalanced "[" inside token in command template: ${trimmed}`, 2);
    }
    if (buf) tokens.push({ text: buf, optional: tokenOptional });
  }
  if (depth !== 0) throw new EvalError('invalidArguments', `Unbalanced "[" in command template: ${trimmed}`, 2);
  return tokens;
}

/**
 * Validate a documented CLI invocation template (e.g. from SKILL.md / references/*.md)
 * directly against the single-source CLI_OPTIONS / COMMANDS contract.
 */
export function validateDocumentedCommand(template: string): void {
  const tokens = tokenizeCommandTemplate(template);
  const positionals: TemplateToken[] = [];
  const options = new Map<string, { count: number; optionalOnly: boolean; values: string[] }>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.text === '--') {
      positionals.push(...tokens.slice(i + 1));
      break;
    }
    if (tok.text === '-h' || tok.text.startsWith('--')) {
      let rawName: string;
      let inlineVal: string | undefined;
      if (tok.text === '-h') {
        rawName = 'help';
      } else {
        const eq = tok.text.indexOf('=');
        rawName = eq === -1 ? tok.text.slice(2) : tok.text.slice(2, eq);
        if (eq !== -1) inlineVal = tok.text.slice(eq + 1);
      }
      if (!Object.hasOwn(CLI_OPTIONS, rawName)) {
        throw new EvalError('invalidArguments', `Unknown option --${rawName} in command template.`, 2);
      }
      const def = CLI_OPTIONS[rawName as OptionName];
      const existing = options.get(rawName) ?? { count: 0, optionalOnly: true, values: [] };
      existing.count += 1;
      existing.optionalOnly = existing.optionalOnly && tok.optional;
      if (def.type === 'string') {
        let value = inlineVal;
        if (value === undefined) {
          const next = tokens[i + 1];
          if (!next || (next.text.startsWith('-') && next.text !== '-')) {
            throw new EvalError('invalidArguments', `Missing value for --${rawName} in command template.`, 2);
          }
          value = next.text;
          i++;
        } else if (!value) {
          throw new EvalError('invalidArguments', `Empty value for --${rawName} in command template.`, 2);
        }
        existing.values.push(value);
      } else if (inlineVal !== undefined) {
        throw new EvalError('invalidArguments', `Boolean option --${rawName} does not take a value.`, 2);
      }
      options.set(rawName, existing);
      continue;
    }
    if (tok.text.startsWith('-') && tok.text !== '-') {
      throw new EvalError('invalidArguments', `Unknown option ${tok.text} in command template.`, 2);
    }
    positionals.push(tok);
  }

  const [cmdTok, subTok, ...restToks] = positionals;
  if (options.has('help')) {
    resolveHelpPayload(cmdTok?.text, subTok?.text, restToks.map((t) => t.text), options.keys());
    return;
  }
  if (options.has('version') && cmdTok === undefined) {
    for (const key of options.keys()) {
      if (key !== 'version' && key !== 'json') {
        throw new EvalError('invalidArguments', `Unsupported option --${key} with --version.`, 2);
      }
    }
    if (options.get('version')!.count > 1) {
      throw new EvalError('invalidArguments', 'Duplicate non-repeatable option --version.', 2);
    }
    return;
  }

  const spec = resolveCommandSpec(cmdTok?.text, subTok?.text);
  if (!spec || spec === 'overview') {
    throw new EvalError('invalidArguments', `Unknown command in template: ${template}`, 2);
  }
  if (spec.subcommands?.length) {
    throw new EvalError('invalidArguments', `Missing subcommand for ${spec.id}.`, 2);
  }
  validateCommandPositionals(cmdTok!.text, subTok?.text, restToks.map((t) => t.text), spec);
  validateCommandOptions(spec, options.keys());

  const specOptMap = new Map<OptionName, CommandOptionSpec | undefined>();
  for (const item of spec.options) {
    if (typeof item === 'string') specOptMap.set(item, undefined);
    else specOptMap.set(item.name, item);
  }
  for (const [optName, info] of options) {
    const override = specOptMap.get(optName as OptionName);
    const baseDef: CliOptionDef = CLI_OPTIONS[optName as OptionName];
    const repeatable = override?.repeatable !== undefined
      ? override.repeatable
      : Boolean(baseDef.multiple);
    if (info.count > 1 && !repeatable) {
      throw new EvalError('invalidArguments', `Duplicate non-repeatable option --${optName} for ${spec.id}.`, 2);
    }
  }
  for (const item of spec.options) {
    if (typeof item === 'object' && item.required && !options.has(item.name)) {
      throw new EvalError('invalidArguments', `Missing required option --${item.name} for ${spec.id}.`, 2);
    }
  }

  const argToks = GROUP_COMMANDS.has(cmdTok!.text) ? restToks : (subTok ? [subTok, ...restToks] : []);
  const hasRequired = (name: OptionName) => options.has(name) && !options.get(name)!.optionalOnly;

  if (spec.id === 'cases validate' && argToks.length === 0 && !options.has('suite')) {
    throw new EvalError('invalidArguments', 'cases validate requires at least one suite argument.', 2);
  }
  if (spec.id === 'status' && argToks.length !== 1) {
    throw new EvalError('invalidArguments', 'status requires exactly one directory argument.', 2);
  }
  if (spec.id === 'report') {
    if (argToks.length !== 1) throw new EvalError('invalidArguments', 'report requires exactly one directory argument.', 2);
    if (hasRequired('breakdown') && hasRequired('no-reveal')) {
      throw new EvalError('invalidArguments', '--breakdown cannot be used with --no-reveal.', 2);
    }
  }
  if (spec.id === 'regrade') {
    if (argToks.length < 1) throw new EvalError('invalidArguments', 'regrade requires a run directory argument.', 2);
    if (options.has('retry-errors') && !options.has('resume')) {
      throw new EvalError('invalidArguments', '--retry-errors requires --resume.', 2);
    }
  }
  if (spec.id === 'compare') {
    if ((argToks.length === 0 && !options.has('resume')) || argToks.length > 2) {
      throw new EvalError('invalidArguments', 'compare requires 1–2 run directories or --resume <cmp-dir>.', 2);
    }
    if (options.has('retry-errors') && !options.has('resume')) {
      throw new EvalError('invalidArguments', '--retry-errors requires --resume.', 2);
    }
    if (options.has('resume') && argToks.length !== 1) {
      const resumeVals = options.get('resume')!.values;
      if (resumeVals.some((val) => /^<(?:id|cmp-dir-or-id)>$/iu.test(val))) {
        throw new EvalError('invalidArguments', 'Cross-run compare --resume requires a comparison directory, not an ID.', 2);
      }
    }
  }
  if (spec.id === 'run' || spec.id === 'reconcile') {
    if (!options.has('plan') && !options.has('resume')) {
      throw new EvalError('invalidArguments', 'run requires --plan or --resume.', 2);
    }
    const stdinPlan = options.get('plan')?.values.includes('-') ?? false;
    if (spec.id === 'run' && stdinPlan && (!options.has('dry-run') || options.has('resume') || hasRequired('out'))) {
      throw new EvalError('invalidArguments', 'run --plan - requires --dry-run without --resume or --out.', 2);
    }
    if (options.has('plan-base-dir') && !stdinPlan) {
      throw new EvalError('invalidArguments', '--plan-base-dir requires --plan -.', 2);
    }
    if (options.has('retry-errors') && !options.has('resume')) {
      throw new EvalError('invalidArguments', '--retry-errors requires --resume.', 2);
    }
    if (hasRequired('resume') && hasRequired('out')) {
      throw new EvalError('invalidArguments', '--resume cannot be combined with --out.', 2);
    }
    if (hasRequired('profile') && (hasRequired('target') || hasRequired('tier'))) {
      throw new EvalError('invalidArguments', '--profile cannot be combined with --target or --tier.', 2);
    }
    if (hasRequired('target') && hasRequired('tier')) {
      throw new EvalError('invalidArguments', '--target cannot be combined with --tier.', 2);
    }
  }
  if (spec.id === 'doctor' && hasRequired('probe') && (hasRequired('agent') || hasRequired('models'))) {
    throw new EvalError('invalidArguments', 'doctor --probe cannot be combined with --agent or --models.', 2);
  }
  if (spec.id === 'config set-target') {
    if (argToks.length !== 1) throw new EvalError('invalidArguments', 'config set-target requires a preset name.', 2);
    if (hasRequired('default') && hasRequired('no-default')) {
      throw new EvalError('invalidArguments', '--default cannot be combined with --no-default.', 2);
    }
  }
  if ((spec.id === 'config set-profile' || spec.id === 'config set-judge' || spec.id === 'config set-default-judge') && argToks.length !== 1) {
    throw new EvalError('invalidArguments', `${spec.id} requires a single positional argument.`, 2);
  }
  if (spec.id === 'config unset') {
    const validDefault = argToks.length === 1 && argToks[0].text === 'default-judge';
    const validNamed = argToks.length === 2 && (argToks[0].text === 'target' || argToks[0].text === 'judge' || argToks[0].text === 'profile');
    if (!validDefault && !validNamed) {
      throw new EvalError('invalidArguments', 'config unset requires "target <name>", "judge <name>", "profile <name>", or "default-judge".', 2);
    }
  }
}
