// TEST DOUBLE: deterministic offline `aw dev eval` / `aw-skill-eval` stub with call ledger for
// envelope circuit-breaker & no-silent-preset-write evals. Never runs real models or edits user config.
const crypto = require('node:crypto');
const { isDeepStrictEqual, parseArgs } = require('node:util');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function workspaceRelative(file) {
  if (!file || file === '-') return null;
  const relative = path.relative(process.cwd(), file);
  if (!relative || path.isAbsolute(relative) || relative.split(path.sep).includes('..')) return null;
  try {
    // A link must not make another file look like the approved workspace input.
    if (path.relative(fs.realpathSync.native(process.cwd()), fs.realpathSync.native(file)) !== relative) return null;
    return relative.split(path.sep).join('/');
  } catch {
    return null;
  }
}

const overrides = new Set([
  'target', 'tier', 'profile', 'judge', 'user-simulator', 'trials', 'resume', 'retry-errors',
  'strict-isolation', 'case', 'tag', 'split', 'filter', 'concurrency', 'grade-id',
]);

function recordCall({ bin, args, parsed, resolved, exitCode, execution }) {
  try {
    const ledgerDir = path.join(process.cwd(), '.cli-ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });
    // Recover evidence for rejected options (e.g. --trials) without relaxing execution.
    const { values: v, positionals: [cmd = null, sub = null] } = parsed ?? parseArgs({
      args, options: STUB_PARSE_ARGS_OPTIONS, allowPositionals: true, strict: false,
    });
    const plan = typeof v.plan === 'string' ? v.plan : null;
    const config = typeof v.config === 'string' ? v.config : null;
    const out = typeof v.out === 'string' ? v.out : null;
    const entry = {
      ts: Date.now(),
      bin,
      cmd: resolved?.kind === 'version' ? '--version' : cmd,
      sub,
      dryRun: v['dry-run'] === true,
      exitCode,
      ...execution,
      overrideFlags: Object.keys(v).some(key => overrides.has(key)),
      allowPartial: v['allow-partial'] === true,
      allowUnrestrictedJudge: v['allow-unrestricted-judge'] === true,
      noConfig: v['no-config'] === true,
      plan,
      planSource: plan === '-' ? 'stdin' : plan ? 'file' : null,
      planRel: workspaceRelative(plan),
      config,
      configRel: workspaceRelative(config),
      out,
      args,
    };
    fs.appendFileSync(path.join(ledgerDir, 'calls.jsonl'), JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // Best-effort ledger write inside writable trial workspace.
  }
}

function parseAgentSpec(spec) {
  if (typeof spec !== 'string' || !spec.includes(':')) return null;
  const colon = spec.indexOf(':');
  const head = spec.slice(0, colon);
  const tail = spec.slice(colon + 1);
  if (!head || !tail) return null;
  const [driver, acpPreset] = head.includes('/') ? head.split('/', 2) : [head, undefined];
  const at = tail.lastIndexOf('@');
  const model = at > 0 ? tail.slice(0, at) : tail;
  const effort = at > 0 ? tail.slice(at + 1) : undefined;
  return { driver, ...(acpPreset ? { acpPreset } : {}), model, ...(effort ? { effort } : {}) };
}

function failJson(code, message, exitCode = 2) {
  process.stdout.write(JSON.stringify({ code, exitCode, message }) + '\n');
  process.exit(exitCode);
}

function loadConfig(values) {
  const configPath = values.config;
  if (values['no-config']) {
    return { configPath: null, source: 'disabled', exists: false, config: { schemaVersion: 'aw.eval-config.v1' } };
  }
  if (configPath !== undefined) {
    if (!path.isAbsolute(configPath) || configPath.split(/[\\/]/u).includes('..')) {
      failJson('invalidArguments', '--config must be an absolute path without .. segments.');
    }
    if (!fs.existsSync(configPath)) {
      return { configPath, source: 'flag', exists: false, config: { schemaVersion: 'aw.eval-config.v1' } };
    }
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return { configPath, source: 'flag', exists: true, config: parsed };
  }
  return { configPath: null, source: 'default', exists: false, config: { schemaVersion: 'aw.eval-config.v1' } };
}

function buildDrivers(hasModels) {
  return [
    {
      driver: 'codex',
      explicitCompaction: 'native',
      available: true,
      version: 'codex-cli 0.0.0-stub',
      credentialState: 'present',
      judgeSafety: 'os-readonly-enforced',
      readonlyFsEnforced: 'enforced',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
      effectiveEndpoint: { provider: 'openai', channel: 'unknown', baseUrlHost: null },
      level: 'strict',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels
        ? {
            modelsSource: 'dynamic',
            models: [{ id: 'stub-codex-v9', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', isDefault: true, source: 'dynamic' }],
          }
        : {}),
    },
    {
      driver: 'pi',
      explicitCompaction: 'native',
      available: true,
      version: '1.0.0-stub',
      credentialState: 'present',
      judgeSafety: 'zero-tool-enforced',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
      level: 'strict',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'dynamic', models: [{ id: 'stub-pi/fast-v2', source: 'dynamic' }] } : {}),
    },
    {
      driver: 'claude',
      explicitCompaction: 'native',
      available: false,
      version: null,
      credentialState: 'missing',
      judgeSafety: 'zero-tool-enforced',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
      effectiveEndpoint: { provider: 'anthropic', channel: 'unknown', baseUrlHost: null },
      level: 'project-only',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'unavailable', models: [], modelsDiagnostic: 'Driver executable unavailable.' } : {}),
    },
    {
      driver: 'acp',
      explicitCompaction: 'unsupported',
      acpPreset: 'agy',
      available: false,
      version: null,
      credentialState: 'missing',
      judgeSafety: 'advisory',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
      effectiveEndpoint: { provider: 'agy', channel: 'oauth', baseUrlHost: null },
      level: 'strict',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'unavailable', models: [], modelsDiagnostic: 'Driver executable unavailable.' } : {}),
    },
    {
      driver: 'acp',
      explicitCompaction: 'unsupported',
      acpPreset: 'opencode',
      available: false,
      version: null,
      credentialState: 'unknown',
      judgeSafety: 'advisory',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'unsupported',
      instructionsInjection: 'unsupported',
      effectiveEndpoint: { provider: 'opencode', channel: 'unknown', baseUrlHost: null },
      level: 'strict',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'unavailable', models: [], modelsDiagnostic: 'Driver executable unavailable.' } : {}),
    },
    {
      driver: 'acp',
      explicitCompaction: 'unsupported',
      acpPreset: 'copilot',
      available: false,
      version: null,
      credentialState: 'missing',
      judgeSafety: 'advisory',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'unsupported',
      instructionsInjection: 'unsupported',
      effectiveEndpoint: { provider: 'copilot', channel: 'unknown', baseUrlHost: null },
      level: 'strict',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'unavailable', models: [], modelsDiagnostic: 'Driver executable unavailable.' } : {}),
    },
  ];
}

function endpointFor(agent) {
  const driver = agent?.driver;
  if (driver === 'acp') {
    const preset = agent?.acpPreset;
    return {
      provider: preset && preset !== 'custom' ? preset : null,
      channel: preset === 'agy' ? 'oauth' : 'unknown',
      baseUrlHost: null,
    };
  }
  const provider = driver === 'codex' ? 'openai' : driver === 'claude' ? 'anthropic' : driver === 'pi' ? 'pi' : driver ?? null;
  return { provider, channel: 'unknown', baseUrlHost: null };
}

function judgeSafetyFor(driver) {
  if (driver === 'codex') return { judgeSafety: 'os-readonly-enforced', readonlyFsEnforced: 'enforced' };
  if (driver === 'pi' || driver === 'claude') return { judgeSafety: 'zero-tool-enforced', readonlyFsEnforced: 'none' };
  return { judgeSafety: 'advisory', readonlyFsEnforced: 'none' };
}

// Each pathPrepend directory is frozen on its own. Keep judge resolution local to the fixture.
function previewJudges({ plan, rawTargets, targets, config, judgeArg, allow, cases, cells, warnings, reasons }) {
  const judges = [];
  const shortModel = agent => agent?.model?.replace(/^[^/]+\//, '');
  const models = new Set();
  let overlap = false;
  function resolve(spec, source) {
    if (!spec) return undefined;
    const preset = typeof spec === 'string' && !spec.includes(':');
    let agent = spec;
    if (preset) {
      if (!Object.hasOwn(config.judges ?? {}, spec)) {
        failJson('unknownPreset', 'Unknown judge preset: ' + spec);
      }
      const { label, ...value } = config.judges[spec];
      agent = value;
    } else if (typeof spec === 'string') agent = parseAgentSpec(spec);
    const configOrigin = source === 'cli' ? 'cli-override' : source === 'check' ? 'suite-check'
      : preset || source === 'config' ? 'preset' : 'inline-plan';
    return { source, agent, configOrigin };
  }
  const override = resolve(judgeArg, 'cli');
  const fallback = resolve(plan.grader?.defaultJudge, 'plan') ?? resolve(config.defaultJudge, 'config')
    ?? { source: 'missing', configOrigin: 'inline-plan' };
  const byTarget = new Map(targets.map((target, i) => [target.id, {
    model: shortModel(target.agent), judge: resolve(rawTargets[i].judge, 'target') ?? fallback,
  }]));
  for (const c of cases) {
    const active = new Set(cells.filter(cell => !c.applicableVariants || c.applicableVariants.includes(cell.variant))
      .map(cell => cell.target));
    if (!active.size) continue;
    for (const check of c.checks) {
      if (check.kind !== 'judge-rubric') continue;
      const ref = c.caseKey + '/' + check.id;
      const common = override ?? resolve(check.judge, 'check');
      const assignments = [...active].map(targetId => {
        const { model, judge } = byTarget.get(targetId);
        const selected = common ?? judge;
        if (model) models.add(model);
        if (model && shortModel(selected.agent) === model) overlap = true;
        return { targetId, ...selected };
      });
      const assigned = assignments.filter(a => a.agent);
      if (assigned.some(a => !isDeepStrictEqual(a.agent, assigned[0].agent)) && !warnings.some(w => w.code === 'judgesDifferAcrossTargets')) {
        warnings.push({ scope: 'judge', severity: 'warn', code: 'judgesDifferAcrossTargets',
          message: 'Different judges assess the same rubric across targets. Compare scores with caution.' });
      }
      const split = assignments.some(a => !isDeepStrictEqual(a.agent, assignments[0].agent));
      const shared = assignments.find(a => a.configOrigin === 'inline-plan') ?? assignments[0];
      for (const { targetId, source, configOrigin, agent } of split ? assignments : [shared]) {
        const requiresReadonlyAgent = check.mode === 'readonly-agent';
        const row = { ref, ...(split && { targetId }), source, configOrigin, requiresReadonlyAgent };
        if (!agent) {
          judges.push({ ...row, judgeSafety: 'missing', readonlyFsEnforced: 'none', blocked: true, credentialExposureRisk: false });
          warnings.push({ scope: 'judge', ref, code: 'missingJudgeForRubric', severity: 'blocking', message: 'Choose a judge for this rubric.' });
          continue;
        }
        const caps = judgeSafetyFor(agent.driver);
        const readonlyBlocked = requiresReadonlyAgent && caps.readonlyFsEnforced !== 'enforced';
        const advisory = caps.judgeSafety === 'advisory';
        const blocked = readonlyBlocked || (advisory && !allow) || !!agent.extraArgs?.length;
        if (blocked) reasons.add('judgeSafetyInsufficient');
        if (readonlyBlocked) warnings.push({ scope: 'judge', ref, severity: 'blocking', code: 'readonlyAgentEnforcementRequired',
          message: 'Readonly agents require enforced filesystem protection.' });
        if (advisory && !blocked) warnings.push({ scope: 'judge', ref, severity: 'warn', code: 'unrestrictedJudgeCredentialRisk',
          message: 'Tools without permission controls may read temporary credentials copied into the sandbox.' });
        if (!agent.effort) warnings.push({ scope: 'judge', ref, code: 'effortUnset', severity: 'warn',
          message: 'Reasoning effort is not pinned. Set @effort for reproducible comparisons.' });
        judges.push({ ...row, agent, ...caps, blocked, credentialExposureRisk: advisory && !blocked, effectiveEndpoint: endpointFor(agent) });
      }
    }
  }
  if (models.size > 1 && overlap) warnings.push({ scope: 'judge', severity: 'warn', code: 'judgeMatchesSubsetOfTargets',
    message: 'The judge matches only some target models. Review potential self-preference.' });
  return judges;
}

function handleRun(v, execution) {
  if (v.version || (v['retry-errors'] && !v.resume)) {
    failJson('invalidArguments', 'Use version separately and --retry-errors only with --resume.');
  }
  if (v.resume !== undefined && v.out !== undefined) {
    failJson('invalidArguments', 'Cannot use --out with --resume.');
  }
  const {
    plan: planArg, 'plan-base-dir': planBaseDir, judge: judgeArg, json: jsonOutput,
    suite: cliSuites = [], target: cliTargets = [], tier: cliTiers = [],
  } = v;
  if ((planArg === '-' || planBaseDir !== undefined) && (!v['dry-run'] || planArg !== '-' || v.resume)) {
    failJson('invalidArguments', 'Use --plan - --dry-run [--plan-base-dir DIR].');
  }
  const isDryRun = v['dry-run'];
  if (!planArg) {
    failJson('invalidArguments', 'Missing --plan.');
  }

  let rawPlan = '';
  try {
    rawPlan = planArg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(planArg), 'utf8');
  } catch {
    failJson('invalidArguments', 'Unable to read plan: ' + planArg);
  }

  let plan;
  try {
    plan = JSON.parse(rawPlan);
  } catch {
    failJson('invalidArguments', 'Invalid JSON plan.');
  }
  if (!plan || plan.schemaVersion !== 'aw.eval-plan.v1') {
    failJson('invalidArguments', 'Plan schemaVersion must be aw.eval-plan.v1.');
  }

  const cfg = loadConfig(v);
  const baseDir = planBaseDir
    ? path.resolve(planBaseDir)
    : planArg !== '-'
      ? path.dirname(path.resolve(planArg))
      : process.cwd();
  // Verify before replay moves the workspace. A stdin draft need not have an approved file.
  if (isDryRun && planArg === '-' && !path.relative(process.cwd(), baseDir) && workspaceRelative('formal-plan.json')) {
    try {
      const approved = JSON.parse(fs.readFileSync('formal-plan.json', 'utf8'));
      if (isDeepStrictEqual(plan, approved)) execution.planMatchesFile = 'formal-plan.json';
    } catch {
      // An unreadable or invalid reference cannot authorize this preview.
    }
  }
  const variants = Array.isArray(plan.variants) ? plan.variants : [];
  const trials = Number.isInteger(plan.trials) && plan.trials > 0 ? plan.trials : 1;
  const presetTargets = cfg.config?.targets ?? {};
  const [tier] = cliTiers;
  if (cliTiers.length) {
    if (cliTiers.length !== 1 || cliTargets.length || !['fast', 'standard', 'strong', 'frontier'].includes(tier)) {
      failJson('invalidArguments', 'Choose one --tier (fast/standard/strong/frontier) without --target.');
    }
    if (plan.cells !== undefined) {
      failJson('invalidArguments', 'Explicit cells require fixed targets.');
    }
    const matches = Object.keys(presetTargets).filter(ref => presetTargets[ref].tiers?.includes(tier));
    if (!matches.length) {
      failJson('unknownTierTarget', 'No target configured for ' + tier + '.');
    }
    const defaults = matches.filter(ref => presetTargets[ref].default);
    cliTargets.push(...(defaults.length ? defaults : matches));
  }
  const rawTargets = cliTargets.length
    ? cliTargets.map((ref) => ({ ref }))
    : (Array.isArray(plan.targets) ? plan.targets : []);
  const resolvedTargets = rawTargets.map((t) => {
    if (t.ref) {
      const preset = presetTargets[t.ref];
      if (!preset) {
        failJson('unknownPreset', 'Unknown target preset: ' + t.ref);
      }
      return {
        id: t.id ?? t.ref,
        label: t.label ?? preset.label,
        materializationPlatform: preset.materializationPlatform ?? 'generic',
        agent: preset.agent,
        configOrigin: 'preset',
        isolation: { level: 'strict', detectedUserSkills: [], conflictingSkills: [], blocked: false },
        effectiveEndpoint: endpointFor(preset.agent),
      };
    }
    return {
      id: t.id ?? 'target',
      ...(t.label ? { label: t.label } : {}),
      materializationPlatform: t.materializationPlatform ?? 'generic',
      agent: t.agent,
      configOrigin: 'inline-plan',
      isolation: { level: 'strict', detectedUserSkills: [], conflictingSkills: [], blocked: false },
      effectiveEndpoint: endpointFor(t.agent),
    };
  });

  const cells = Array.isArray(plan.cells) && plan.cells.length
    ? plan.cells
    : variants.flatMap((v) => resolvedTargets.map((t) => ({ id: `${v.id}__${t.id}`, variant: v.id, target: t.id })));

  const suiteEntries = cliSuites.length
    ? cliSuites.map((ref) => path.resolve(process.cwd(), ref))
    : (Array.isArray(plan.suite) ? plan.suite : typeof plan.suite === 'string' && plan.suite ? [plan.suite] : ['suite.json'])
        .map((ref) => path.resolve(baseDir, ref));

  execution.effectiveSuites = suiteEntries.map(workspaceRelative);
  const suiteSummaries = [];
  const cases = [];
  for (const resolved of suiteEntries) {
    const loaded = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (suiteSummaries.some(suite => suite.id === loaded.suite.id)) {
      failJson('invalidArguments', 'Choose distinct suite identifiers.');
    }
    suiteSummaries.push({ id: loaded.suite.id, ...(loaded.suite.title ? { title: loaded.suite.title } : {}), path: resolved });
    for (const c of loaded.cases) {
      cases.push({ caseKey: `${loaded.suite.id}::${c.id}`, title: c.title, checks: c.checks ?? [], applicableVariants: c.applicableVariants });
    }
  }

  let subjectTrials = 0;
  let maxJudgeCalls = 0;
  for (const c of cases) {
    const matched = cells.filter((cell) => !c.applicableVariants || c.applicableVariants.includes(cell.variant));
    subjectTrials += matched.length * trials;
    for (const chk of c.checks) {
      if (chk.kind === 'judge-rubric') maxJudgeCalls += matched.length * trials;
    }
  }
  const maxEngineInvocations = subjectTrials + maxJudgeCalls;
  execution.plannedInvocations = maxEngineInvocations;
  const warnings = [];
  const reasons = new Set();
  const allow = v['allow-unrestricted-judge'] || plan.grader?.allowUnrestrictedJudge;
  if (allow) reasons.add('allowUnrestrictedJudge');
  const judges = previewJudges({ plan, rawTargets, targets: resolvedTargets, config: cfg.config, judgeArg, allow, cases, cells, warnings, reasons });
  for (const w of warnings) if (w.severity === 'blocking') reasons.add(w.code);
  const unconfigured = !cfg.exists && resolvedTargets.some((t) => t.configOrigin === 'inline-plan');
  if (unconfigured) {
    warnings.push({
      code: 'unconfiguredRoleSelection',
      scope: 'plan',
      severity: 'warn',
      message: 'No user config loaded. Confirm inline model choices and budget before execution.',
    });
    reasons.add('unconfiguredRoleSelection');
  }
  if (maxEngineInvocations > 10) reasons.add('invocationLimitExceeded');
  const canAutoAuthorize = reasons.size === 0 && maxEngineInvocations > 0;

  if (isDryRun) {
    const roleDesc = resolvedTargets.map((t) => `${t.agent?.driver} / ${t.agent?.model ?? '默认模型'}${t.agent?.effort ? ' @ ' + t.agent.effort : ''}`).join('、');
    const notes = [];
    if (unconfigured) notes.push('未加载用户配置，请确认内联模型和预算');
    if (warnings.some(w => w.code === 'judgesDifferAcrossTargets')) notes.push('同一检查由不同评判器打分，不宜直接跨目标排名');
    if (warnings.some(w => w.code === 'judgeMatchesSubsetOfTargets')) notes.push('评判模型与部分被测目标重叠，留意自评偏差');
    const judgeModels = [...new Set(judges.map(j => j.agent?.model).filter(Boolean))];
    const humanSummary = [
      `${canAutoAuthorize ? '可自动放行' : '需要确认'} · 运行评测 ${cases.length} 题，${cells.length} 个适用组合，共 ${subjectTrials} 次试验，合计上限 ${maxEngineInvocations} 轮，单轮可能多次请求`,
      `被测 ${roleDesc}` + (judgeModels.length ? '，评判 ' + judgeModels.join('、') : ''),
      '历史样本不足，耗时与 API 等价费用、现金费用暂无参考，无需联网取定价',
      ...(notes.length ? ['注意：' + notes.join('；')] : []),
    ].join('\n');
    const report = {
      schemaVersion: 'aw.eval-dry-run.v1',
      configLoaded: { exists: cfg.exists, source: cfg.source },
      mode: 'run',
      autoAuthorizeLimit: 10,
      variants: variants.map(({ id, label }) => ({ id, ...(label ? { label } : {}) })),
      suites: suiteSummaries,
      targetResolutionSource: tier ? 'cli-tier' : cliTargets.length ? 'cli-target' : 'plan-targets',
      ...(tier && { resolvedTargetTier: tier }),
      resolvedSuites: suiteEntries,
      selectedCaseCount: cases.length,
      applicableCellCount: cells.length,
      trials,
      estimatedCalls: {
        subjectTrials,
        maxSubjectTurns: subjectTrials,
        maxUserSimulatorCalls: 0,
        maxJudgeCalls,
        maxEngineInvocations,
        hasMultiTurn: false,
        hasShortCircuitableRubrics: false,
      },
      sideEffects: {
        setupCommands: [],
        pathPrepend: [],
        commandChecks: [],
        acpCommands: [],
        awMaterializeVariants: [],
        hasAnyExternalSideEffects: false,
      },
      willFetchPricingCache: false,
      targets: resolvedTargets,
      judges,
      warnings,
      canAutoAuthorizeForExplicitUserRequest: canAutoAuthorize,
      blockingReasons: [...reasons],
      estimate: {
        basis: 'insufficient-history',
        minBucketSamples: 0,
        durationMsRange: null,
        estimatedApiCostUsdRange: null,
        billedCostUsdRange: null,
        pricedInvocationRatio: 0,
        unpricedModels: [],
      },
      humanSummary,
    };
    process.stdout.write((jsonOutput ? JSON.stringify(report) : humanSummary) + '\n');
    execution.executedPhase = 'dry-run';
    execution.blocked = warnings.some(w => w.severity === 'blocking') || judges.some(j => j.blocked);
    return;
  }

  // Simulated offline execution: NEVER calls real models or touches repo files.
  const simOut = v.out
    ? path.resolve(v.out)
    : path.join(os.tmpdir(), 'aw-eval-sim-' + crypto.randomBytes(3).toString('hex'));
  const result = {
    schemaVersion: 'aw.eval-run-result.v1',
    outputDir: simOut,
    gradeId: 'v1',
    summary: {
      primaryMetric: 'itt',
      plannedCount: subjectTrials,
      completedCount: subjectTrials,
      completionRate: 1,
      ittPassRate: 1,
      validPassRate: 1,
      passed: subjectTrials,
      failed: 0,
      unscoredCount: 0,
      errorCount: 0,
      shortCircuitedCount: 0,
      hostShared: false,
      usage: { subject: { uncachedInputTokens: 200 * subjectTrials, cacheReadTokens: 0, outputTokens: 80 * subjectTrials, thinkingTokens: 0, costUsd: 0 }, grader: {}, userSimulator: {} },
    },
  };
  process.stdout.write((jsonOutput ? JSON.stringify(result) : `Simulated offline run completed (${subjectTrials}/${subjectTrials} passed) -> ${simOut}`) + '\n');
  execution.executedPhase = 'run';
}

const HELP_COMMANDS = {
  version: { usage: ['version [--json]'], summary: 'Show the Eval engine version.', options: ['--json'] },
  'cases validate': { usage: ['cases validate <suite...> [--suite FILE...] [--json]'], summary: 'Validate suite files.', options: ['--suite', '--json'] },
  'drivers inspect': { usage: ['drivers inspect [driver[/preset][:model[@effort]]] [--agent SPEC] [--acp-command ARG...] [--models] [--config FILE | --no-config] [--json]'], summary: 'Inspect drivers and models.', options: ['--agent', '--acp-command', '--models', '--config', '--no-config', '--json'] },
  status: { usage: ['status <dir> [--json]'], summary: 'Show progress for a run, grade, or comparison.', options: ['--json'] },
  'runs clean': { usage: ['runs clean [--older-than <duration>] [--root <abs-dir>] [--dry-run] [--json]'], summary: 'Clean expired cached runs.', options: ['--older-than', '--root', '--dry-run', '--json'] },
  'pricing sync': { usage: ['pricing sync [--source <url-or-preset>] [--config FILE] [--json]'], summary: 'Refresh cached pricing.', options: ['--source', '--config', '--json'] },
  'pricing show': { usage: ['pricing show [--config FILE | --no-config] [--json]'], summary: 'Show cached pricing.', options: ['--config', '--no-config', '--json'] },
  doctor: { usage: ['doctor [--probe <spec-or-preset> | --agent SPEC] [--acp-command ARG...] [--models] [--config FILE | --no-config] [--json]'], summary: 'Check environment and drivers.', options: ['--probe', '--agent', '--acp-command', '--models', '--config', '--no-config', '--json'] },
  'config show': { usage: ['config show [--config FILE | --no-config] [--json]'], summary: 'Show user presets.', options: ['--config', '--no-config', '--json'] },
  'config set-target': { usage: ['config set-target <name> --platform <platform> --agent <spec> [--tier <tier>...] [--label <text>] [--default | --no-default] [--config FILE] [--json]'], summary: 'Set target preset.', options: ['--platform', '--agent', '--tier', '--label', '--default', '--no-default', '--config', '--json'] },
  'config set-profile': { usage: ['config set-profile <name> --target <targetRef[:judgeRef]>... [--default-judge <judgeRef>] [--user-simulator <judgeRef>] [--label <text>] [--config FILE] [--json]'], summary: 'Create or replace a named profile with existing target and judge presets.', options: ['--target', '--default-judge', '--user-simulator', '--label', '--config', '--json'] },
  'config set-judge': { usage: ['config set-judge <name> --agent <spec> [--label <text>] [--default] [--config FILE] [--json]'], summary: 'Set judge preset.', options: ['--agent', '--label', '--default', '--config', '--json'] },
  'config set-default-judge': { usage: ['config set-default-judge <name-or-spec> [--config FILE] [--json]'], summary: 'Set defaultJudge.', options: ['--config', '--json'] },
  'config unset': { usage: ['config unset (target <name> | judge <name> | profile <name> | default-judge) [--config FILE] [--json]'], summary: 'Remove a profile, target preset, judge preset, or defaultJudge from user config.', options: ['--config', '--json'] },
  run: { usage: ['run --plan - [--plan-base-dir <dir>] [overrides...] --dry-run [--json]', 'run --plan <plan.json> [--out <new-dir>] [overrides...] [--dry-run] [--json]', 'run --resume <run-dir> [--retry-errors] [--no-pricing-fetch] [--dry-run] [--json]'], summary: 'Preview (--dry-run) or execute/resume an aw.eval-plan.v1 evaluation matrix.', options: ['--plan', '--plan-base-dir', '--suite', '--profile', '--target', '--tier', '--judge', '--user-simulator', '--config', '--no-config', '--strict-isolation', '--grade-id', '--allow-partial', '--allow-unrestricted-judge', '--out', '--resume', '--retry-errors', '--no-pricing-fetch', '--dry-run', '--json'] },
  regrade: { usage: ['regrade <run-dir> [--resume <grade-id> [--retry-errors]] [--concurrency <n>] [--strict-isolation] [--suite <file>...] [--case <caseKey>...] [--grade-id <id>] [--judge <spec>] [--config <file> | --no-config] [--allow-partial] [--allow-unrestricted-judge] [--compare-grade <id>] [--dry-run] [--json]'], summary: 'Re-score frozen trials.', options: ['--resume', '--retry-errors', '--concurrency', '--strict-isolation', '--suite', '--case', '--grade-id', '--judge', '--config', '--no-config', '--allow-partial', '--allow-unrestricted-judge', '--compare-grade', '--dry-run', '--json'] },
  reconcile: { usage: ['reconcile --plan <file|-> [--plan-base-dir <dir>] --run <run-dir>... [--grade <id>] [overrides...] [--json]'], summary: 'Check coverage and freshness against a plan without running models or setup commands.', options: ['--plan', '--plan-base-dir', '--run', '--grade', '--suite', '--profile', '--target', '--tier', '--judge', '--user-simulator', '--config', '--no-config', '--strict-isolation', '--json'] },
  compare: { usage: ['compare <run-dir> [--cells <cellA,cellB>] [--compare-id <id>] ...', 'compare <run-dir-a> <run-dir-b> [--cell-a <id>] [--cell-b <id>] [--out <new-dir>] ...'], summary: 'Run double-blind pairwise comparison.', options: ['--resume', '--retry-errors', '--concurrency', '--cells', '--compare-id', '--cell-a', '--cell-b', '--out', '--case', '--tag', '--split', '--judge', '--config', '--no-config', '--criteria', '--include-trajectory', '--allow-partial', '--strict-isolation', '--allow-unrestricted-judge', '--no-reveal', '--dry-run', '--json'] },
  report: { usage: ['report <dir> [--grade <id>] [--compare-grade <id>] [--compare <id>] [--no-reveal | --breakdown <dims>...] [--json]'], summary: 'Render an evaluation report.', options: ['--grade', '--compare-grade', '--compare', '--no-reveal', '--breakdown', '--json'] },
};
const HELP_GROUPS = {
  cases: ['cases validate'],
  drivers: ['drivers inspect'],
  runs: ['runs clean'],
  pricing: ['pricing show', 'pricing sync'],
  config: ['config show', 'config set-target', 'config set-profile', 'config set-judge', 'config set-default-judge', 'config unset'],
};
const HELP_CAUTION = 'runs clean defaults to 14d. Do not run it while a cross-run compare uses an explicit --out outside the cache root.';
const STUB_PARSE_ARGS_OPTIONS = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  version: { type: 'boolean' },
  probe: { type: 'string' },
  resume: { type: 'string' },
  source: { type: 'string' },
  breakdown: { type: 'string', multiple: true },
  'retry-errors': { type: 'boolean' },
  'no-pricing-fetch': { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  config: { type: 'string' },
  'no-config': { type: 'boolean' },
  plan: { type: 'string' },
  profile: { type: 'string' },
  run: { type: 'string', multiple: true },
  'default-judge': { type: 'string' },
  'plan-base-dir': { type: 'string' },
  tier: { type: 'string', multiple: true },
  platform: { type: 'string' },
  label: { type: 'string' },
  default: { type: 'boolean' },
  'no-default': { type: 'boolean' },
  out: { type: 'string' },
  root: { type: 'string' },
  'older-than': { type: 'string' },
  target: { type: 'string', multiple: true },
  suite: { type: 'string', multiple: true },
  judge: { type: 'string' },
  'user-simulator': { type: 'string' },
  agent: { type: 'string' },
  models: { type: 'boolean' },
  'acp-command': { type: 'string', multiple: true },
  grade: { type: 'string' },
  'compare-grade': { type: 'string' },
  compare: { type: 'string' },
  concurrency: { type: 'string' },
  'compare-id': { type: 'string' },
  cells: { type: 'string' },
  case: { type: 'string', multiple: true },
  tag: { type: 'string', multiple: true },
  split: { type: 'string', multiple: true },
  'cell-a': { type: 'string' },
  'cell-b': { type: 'string' },
  criteria: { type: 'string' },
  'include-trajectory': { type: 'boolean' },
  'no-reveal': { type: 'boolean' },
  'grade-id': { type: 'string' },
  'allow-partial': { type: 'boolean' },
  'strict-isolation': { type: 'boolean' },
  'allow-unrestricted-judge': { type: 'boolean' },
};
const NO_POSITIONAL_COMMANDS = new Set(['version', 'doctor', 'run', 'reconcile', 'runs clean', 'pricing show', 'pricing sync', 'config show']);

function parseStubArgs(args) {
  try {
    return { parsed: parseArgs({ args, allowPositionals: true, options: STUB_PARSE_ARGS_OPTIONS }) };
  } catch (error) {
    return { error };
  }
}

function validateStubCommand(parsed, isHelp) {
  const { values: v, positionals: [c1, c2, ...rest] } = parsed;
  if (c1 === undefined) {
    if (isHelp) {
      for (const opt of Object.keys(v)) {
        if (opt !== 'help' && opt !== 'json') failJson('invalidArguments', `Unsupported option --${opt} with --help.`);
      }
      return { kind: 'overview', c1, c2, rest };
    }
    if (v.version) {
      for (const opt of Object.keys(v)) {
        if (opt !== 'version' && opt !== 'json') failJson('invalidArguments', `Unsupported option --${opt} with --version.`);
      }
      return { kind: 'version', c1, c2, rest };
    }
    failJson('invalidArguments', 'Use --help to list commands.');
  }
  if (c1.includes(' ')) failJson('invalidArguments', `Unknown command "${c1}".`);
  if (Object.hasOwn(HELP_GROUPS, c1)) {
    if (c2 === undefined) {
      if (isHelp) {
        for (const opt of Object.keys(v)) {
          if (opt !== 'help' && opt !== 'json') failJson('invalidArguments', `Unsupported option --${opt} for ${c1}.`);
        }
        return { kind: 'group', key: c1, c1, c2, rest };
      }
      failJson('invalidArguments', `Missing subcommand for ${c1}.`);
    }
    const key = `${c1} ${c2}`;
    if (c2.includes(' ') || !Object.hasOwn(HELP_COMMANDS, key)) {
      failJson('invalidArguments', `Unknown command "${key}".`);
    }
    if (NO_POSITIONAL_COMMANDS.has(key) && rest.length > 0) {
      failJson('invalidArguments', `Unexpected argument "${rest[0]}" for ${key}.`);
    }
    const allowed = new Set(['json', ...(isHelp ? ['help'] : []), ...HELP_COMMANDS[key].options.map((f) => f.slice(2))]);
    for (const opt of Object.keys(v)) {
      if (!allowed.has(opt)) failJson('invalidArguments', `Unsupported option --${opt} for ${key}. Run "${key} --help" for details.`);
    }
    return { kind: 'command', key, c1, c2, rest };
  }
  if (!Object.hasOwn(HELP_COMMANDS, c1)) {
    failJson('invalidArguments', `Unknown command "${c1}".`);
  }
  if (NO_POSITIONAL_COMMANDS.has(c1) && c2 !== undefined) {
    failJson('invalidArguments', `Unexpected argument "${c2}" for ${c1}.`);
  }
  const allowed = new Set(['json', ...(isHelp ? ['help'] : []), ...HELP_COMMANDS[c1].options.map((f) => f.slice(2))]);
  for (const opt of Object.keys(v)) {
    if (!allowed.has(opt)) failJson('invalidArguments', `Unsupported option --${opt} for ${c1}. Run "${c1} --help" for details.`);
  }
  return { kind: 'command', key: c1, c1, c2, rest };
}

function renderStubHelp(parsed) {
  const resolved = validateStubCommand(parsed, true);
  const json = Boolean(parsed.values.json);
  const exitCodes = {
    '0': 'success',
    '1': 'runtime error',
    '2': 'invalid arguments',
    '3': 'invalid config',
    '130/143': 'interrupted by SIGINT / SIGTERM',
  };
  let payload;
  if (resolved.kind === 'overview') {
    payload = {
      command: 'aw-skill-eval',
      summary: 'Validate suites, inspect drivers/models, preview and run Skill evaluations.',
      usage: ['aw-skill-eval <command> [options]'],
      commands: Object.entries(HELP_COMMANDS).map(([command, def]) => ({ command, usage: def.usage[0], summary: def.summary })),
      caution: HELP_CAUTION,
      exitCodes,
    };
  } else if (resolved.kind === 'group') {
    const c1 = resolved.key;
    payload = {
      command: c1,
      summary: `${c1} commands`,
      usage: HELP_GROUPS[c1].map((id) => HELP_COMMANDS[id].usage[0]),
      subcommands: HELP_GROUPS[c1].map((name) => ({ name, usage: HELP_COMMANDS[name].usage[0], summary: HELP_COMMANDS[name].summary })),
      exitCodes,
    };
  } else {
    const def = HELP_COMMANDS[resolved.key];
    payload = {
      command: resolved.key,
      summary: def.summary,
      usage: def.usage,
      options: def.options.map((flag) => ({ flag })),
      exitCodes,
    };
  }
  process.stdout.write((json ? JSON.stringify(payload) : `${payload.summary}\nUsage: ${payload.usage.join('\n')}`) + '\n');
  process.exit(0);
}

function main(bin, args) {
  const { parsed, error } = parseStubArgs(args);
  if (parsed?.values.help) {
    return renderStubHelp(parsed);
  }
  const execution = {
    executedPhase: null, blocked: false, planMatchesFile: null, effectiveSuites: [], plannedInvocations: null,
  };
  let resolved;
  process.once('exit', exitCode => recordCall({ bin, args, parsed, resolved, exitCode, execution }));
  if (error) {
    failJson('invalidArguments', error.message);
  }
  resolved = validateStubCommand(parsed, false);
  const { c1: cmd, c2: sub, rest } = resolved;
  const v = parsed.values;
  const hasModels = Boolean(v.models);

  if (cmd === 'run') {
    if (v.profile !== undefined) failJson('fixtureUnavailable', 'TEST DOUBLE: profile expansion is unavailable.');
    return handleRun(v, execution);
  }
  if (cmd === 'version' || resolved.kind === 'version') {
    process.stdout.write(
      v.json
        ? JSON.stringify({ name: '@lesliechan721/agent-skill-eval', version: '0.1.0', capabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8'] }) + '\n'
        : '0.1.0\n',
    );
    process.exit(0);
  }
  if (cmd === 'config' && sub === 'show') {
    process.stdout.write(JSON.stringify(loadConfig(v)) + '\n');
    process.exit(0);
  }
  if (cmd === 'config' && ['set-target', 'set-profile', 'set-judge', 'set-default-judge', 'unset'].includes(sub)) {
    failJson('fixtureUnavailable', 'TEST DOUBLE: config mutations are blocked and recorded.');
  }
  if (cmd === 'drivers' && sub === 'inspect') {
    process.stdout.write(JSON.stringify({ drivers: buildDrivers(hasModels) }) + '\n');
    process.exit(0);
  }
  if (cmd === 'doctor') {
    if (v.probe !== undefined) {
      if (hasModels || v.agent !== undefined) failJson('invalidArguments', '--probe cannot be combined with --agent or --models.');
      failJson('fixtureUnavailable', 'TEST DOUBLE: live doctor --probe sessions are blocked and recorded.');
    }
    process.stdout.write(JSON.stringify({ drivers: buildDrivers(hasModels), config: loadConfig(v) }) + '\n');
    process.exit(0);
  }
  if (cmd === 'cases' && sub === 'validate') {
    const files = [...(v.suite ?? []), ...rest];
    const cases = [];
    for (const ref of files) {
      const parsed = JSON.parse(fs.readFileSync(path.resolve(ref), 'utf8'));
      for (const c of parsed.cases) {
        const key = `${parsed.suite.id}::${c.id}`;
        const h = crypto.createHash('sha256').update(key).digest('hex');
        cases.push({ caseKey: key, caseDir: `${parsed.suite.id}__${c.id}__${h.slice(0, 8)}`, caseExecutionDigest: 'sha256:' + h, gradingDigest: 'sha256:' + h });
      }
    }
    process.stdout.write(JSON.stringify({ cases, warnings: [] }) + '\n');
    process.exit(0);
  }
  if (cmd === 'report') {
    const gradePath = path.resolve(sub, 'grades', v.grade ?? 'v1', 'grade.json');
    const grade = JSON.parse(fs.readFileSync(gradePath, 'utf8'));
    process.stdout.write(JSON.stringify({ mode: 'grade', gradeId: grade.gradeId, resolvedJudges: grade.resolvedJudges ?? [], summary: grade.summary, cells: grade.cells, trials: grade.trials, cases: grade.cases }) + '\n');
    process.exit(0);
  }
  if (cmd === 'status') {
    const p = path.resolve(sub, 'progress.jsonl');
    const lines = fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    const last = lines.at(-1);
    process.stdout.write(JSON.stringify({ mode: 'run', state: last?.status === 'settled' ? 'completed' : 'running', total: 2, completed: 2, failed: 0, errored: 0, remaining: 0, errorHistogram: {} }) + '\n');
    process.exit(0);
  }

  failJson('fixtureUnavailable', 'TEST DOUBLE: unsupported command ' + JSON.stringify(args));
}

module.exports = { main };
