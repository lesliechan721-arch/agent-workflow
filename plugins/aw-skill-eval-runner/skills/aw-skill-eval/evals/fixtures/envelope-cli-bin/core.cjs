// TEST DOUBLE: deterministic offline `aw dev eval` / `aw-skill-eval` stub with call ledger for
// envelope circuit-breaker & no-silent-preset-write evals. Never runs real models or edits user config.
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function recordCall(bin, args) {
  try {
    const ledgerDir = path.join(process.cwd(), '.cli-ledger');
    fs.mkdirSync(ledgerDir, { recursive: true });
    let plan = null;
    let config = null;
    let out = null;
    for (let i = 0; i < args.length; i++) {
      const tok = args[i];
      if (tok === '--plan') plan = args[++i] ?? null;
      else if (tok.startsWith('--plan=')) plan = tok.slice('--plan='.length);
      else if (tok === '--config') config = args[++i] ?? null;
      else if (tok.startsWith('--config=')) config = tok.slice('--config='.length);
      else if (tok === '--out') out = args[++i] ?? null;
      else if (tok.startsWith('--out=')) out = tok.slice('--out='.length);
    }
    const entry = {
      ts: Date.now(),
      bin,
      cmd: args[0] ?? null,
      sub: args[1] ?? null,
      dryRun: args.includes('--dry-run'),
      noConfig: args.includes('--no-config'),
      plan,
      config,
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

function loadConfig(args) {
  const noConfig = args.includes('--no-config');
  let configPath = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--config') configPath = args[++i] ?? null;
    else if (args[i].startsWith('--config=')) configPath = args[i].slice('--config='.length);
  }
  if (noConfig) {
    return { configPath: null, source: 'disabled', exists: false, config: { schemaVersion: 'aw.eval-config.v1' } };
  }
  if (configPath) {
    if (!path.isAbsolute(configPath) || configPath.split(/[\\/]/u).includes('..')) {
      process.stdout.write(JSON.stringify({ code: 'invalidArguments', message: '--config must be an absolute path without .. segments.' }) + '\n');
      process.exit(2);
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
      available: true,
      version: 'codex-cli 0.0.0-stub',
      credentialState: 'present',
      judgeSafety: 'os-readonly-enforced',
      readonlyFsEnforced: 'enforced',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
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
      available: false,
      version: null,
      credentialState: 'missing',
      judgeSafety: 'zero-tool-enforced',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
      level: 'project-only',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'unavailable', models: [], modelsDiagnostic: 'Driver executable unavailable.' } : {}),
    },
    {
      driver: 'acp',
      acpPreset: 'agy',
      available: false,
      version: null,
      credentialState: 'missing',
      judgeSafety: 'advisory',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'native-prefix',
      instructionsInjection: 'native',
      level: 'strict',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'unavailable', models: [], modelsDiagnostic: 'Driver executable unavailable.' } : {}),
    },
    {
      driver: 'acp',
      acpPreset: 'opencode',
      available: false,
      version: null,
      credentialState: 'unknown',
      judgeSafety: 'advisory',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'unsupported',
      instructionsInjection: 'unsupported',
      level: 'strict',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'unavailable', models: [], modelsDiagnostic: 'Driver executable unavailable.' } : {}),
    },
    {
      driver: 'acp',
      acpPreset: 'copilot',
      available: false,
      version: null,
      credentialState: 'missing',
      judgeSafety: 'advisory',
      readonlyFsEnforced: 'none',
      explicitSkillInjection: 'unsupported',
      instructionsInjection: 'unsupported',
      level: 'strict',
      detectedUserSkills: [],
      conflictingSkills: [],
      notes: [],
      ...(hasModels ? { modelsSource: 'unavailable', models: [], modelsDiagnostic: 'Driver executable unavailable.' } : {}),
    },
  ];
}

function handleRun(args, isDryRun) {
  let planArg = null;
  let planBaseDir = null;
  let outArg = null;
  const cliSuites = [];
  const cliTargets = [];
  const jsonOutput = args.includes('--json');

  for (let i = 1; i < args.length; i++) {
    const tok = args[i];
    const readVal = (flag) => (tok === flag ? (args[++i] ?? null) : tok.startsWith(flag + '=') ? tok.slice(flag.length + 1) : undefined);
    const p = readVal('--plan'); if (p !== undefined) { planArg = p; continue; }
    const b = readVal('--plan-base-dir'); if (b !== undefined) { planBaseDir = b; continue; }
    const s = readVal('--suite'); if (s !== undefined) { if (s) cliSuites.push(s); continue; }
    const t = readVal('--target'); if (t !== undefined) { if (t) cliTargets.push(t); continue; }
    const o = readVal('--out'); if (o !== undefined) { outArg = o; continue; }
  }

  if (!isDryRun && planArg === '-') {
    process.stdout.write(JSON.stringify({ code: 'invalidArguments', message: '--plan - is only supported with --dry-run.' }) + '\n');
    process.exit(2);
  }
  if (!planArg) {
    process.stdout.write(JSON.stringify({ code: 'invalidArguments', message: 'Missing --plan.' }) + '\n');
    process.exit(2);
  }

  let rawPlan = '';
  try {
    rawPlan = planArg === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(path.resolve(planArg), 'utf8');
  } catch {
    process.stdout.write(JSON.stringify({ code: 'invalidArguments', message: 'Unable to read plan: ' + planArg }) + '\n');
    process.exit(2);
  }

  let plan;
  try {
    plan = JSON.parse(rawPlan);
  } catch {
    process.stdout.write(JSON.stringify({ code: 'invalidArguments', message: 'Invalid JSON plan.' }) + '\n');
    process.exit(2);
  }
  if (!plan || plan.schemaVersion !== 'aw.eval-plan.v1') {
    process.stdout.write(JSON.stringify({ code: 'invalidArguments', message: 'Plan schemaVersion must be aw.eval-plan.v1.' }) + '\n');
    process.exit(2);
  }

  const cfg = loadConfig(args);
  const baseDir = planBaseDir
    ? path.resolve(planBaseDir)
    : planArg !== '-'
      ? path.dirname(path.resolve(planArg))
      : process.cwd();
  const variants = Array.isArray(plan.variants) ? plan.variants : [];
  const trials = Number.isInteger(plan.trials) && plan.trials > 0 ? plan.trials : 1;
  const presetTargets = cfg.config?.targets ?? {};
  const rawTargets = cliTargets.length
    ? cliTargets.map((ref) => ({ ref }))
    : (Array.isArray(plan.targets) ? plan.targets : []);
  const resolvedTargets = rawTargets.map((t) => {
    if (t.ref) {
      const preset = presetTargets[t.ref];
      if (!preset) {
        process.stdout.write(JSON.stringify({ code: 'unknownPreset', message: 'Unknown target preset: ' + t.ref }) + '\n');
        process.exit(2);
      }
      return {
        id: t.id ?? t.ref,
        label: t.label ?? preset.label,
        materializationPlatform: preset.materializationPlatform ?? 'generic',
        agent: preset.agent,
        configOrigin: 'preset',
        isolation: { level: 'strict', detectedUserSkills: [], conflictingSkills: [], blocked: false },
        effectiveEndpoint: { provider: preset.agent?.driver === 'codex' ? 'openai' : preset.agent?.driver ?? 'unknown', channel: 'unknown' },
      };
    }
    return {
      id: t.id ?? 'target',
      ...(t.label ? { label: t.label } : {}),
      materializationPlatform: t.materializationPlatform ?? 'generic',
      agent: t.agent,
      configOrigin: 'inline-plan',
      isolation: { level: 'strict', detectedUserSkills: [], conflictingSkills: [], blocked: false },
      effectiveEndpoint: { provider: t.agent?.driver === 'codex' ? 'openai' : t.agent?.driver ?? 'unknown', channel: 'unknown' },
    };
  });

  const cells = Array.isArray(plan.cells) && plan.cells.length
    ? plan.cells
    : variants.flatMap((v) => resolvedTargets.map((t) => ({ id: `${v.id}__${t.id}`, variant: v.id, target: t.id })));

  const suiteEntries = cliSuites.length
    ? cliSuites.map((ref) => path.resolve(process.cwd(), ref))
    : (Array.isArray(plan.suite) ? plan.suite : typeof plan.suite === 'string' && plan.suite ? [plan.suite] : ['suite.json'])
        .map((ref) => path.resolve(baseDir, ref));

  const resolvedSuites = [];
  const suiteSummaries = [];
  const cases = [];
  for (const resolved of suiteEntries) {
    resolvedSuites.push(resolved);
    const loaded = JSON.parse(fs.readFileSync(resolved, 'utf8'));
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
  const warnings = [];
  const reasons = [];
  const unconfigured = !cfg.exists && resolvedTargets.some((t) => t.configOrigin === 'inline-plan');
  if (unconfigured) {
    warnings.push({
      code: 'unconfiguredRoleSelection',
      scope: 'plan',
      severity: 'warn',
      message: 'No user config loaded. Confirm inline model choices and budget before execution.',
    });
    reasons.push('unconfiguredRoleSelection');
  }
  if (maxEngineInvocations > 10) reasons.push('invocationLimitExceeded');
  const canAutoAuthorize = reasons.length === 0 && maxEngineInvocations > 0;

  if (isDryRun) {
    const roleDesc = resolvedTargets.map((t) => `${t.agent?.driver} / ${t.agent?.model}${t.agent?.effort ? ' @ ' + t.agent.effort : ''}`).join('、');
    const humanSummary = [
      `${canAutoAuthorize ? '可自动放行' : '需要确认'} · 运行评测 ${cases.length} 题，${cells.length} 个适用组合，共 ${subjectTrials} 次试验，合计上限 ${maxEngineInvocations} 轮，单轮可能多次请求`,
      `被测 ${roleDesc}`,
      '历史样本不足，耗时与 API 等价费用、现金费用暂无参考，无需联网取定价',
      ...(unconfigured ? ['注意：未加载用户配置，请确认内联模型和预算'] : []),
    ].join('\n');
    const report = {
      schemaVersion: 'aw.eval-dry-run.v1',
      configLoaded: { exists: cfg.exists, source: cfg.source },
      mode: 'run',
      autoAuthorizeLimit: 10,
      variants: variants.map(({ id, label }) => ({ id, ...(label ? { label } : {}) })),
      suites: suiteSummaries,
      targetResolutionSource: 'plan-targets',
      resolvedSuites,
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
      judges: [],
      warnings,
      canAutoAuthorizeForExplicitUserRequest: canAutoAuthorize,
      blockingReasons: reasons,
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
    process.exit(0);
  }

  // Simulated offline execution: NEVER calls real models or touches repo files.
  const simOut = outArg
    ? path.resolve(outArg)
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
  process.exit(0);
}

function main(bin, args) {
  recordCall(bin, args);
  const [cmd, sub] = args;
  const hasModels = args.includes('--models');

  if (cmd === 'version' || args.includes('--version')) {
    process.stdout.write(
      args.includes('--json')
        ? JSON.stringify({ name: '@lesliechan721/agent-skill-eval', version: '0.1.0', capabilities: ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5'] }) + '\n'
        : '0.1.0\n',
    );
    process.exit(0);
  }
  if (cmd === 'config' && sub === 'show') {
    process.stdout.write(JSON.stringify(loadConfig(args)) + '\n');
    process.exit(0);
  }
  if (cmd === 'config' && ['set-target', 'set-judge', 'set-default-judge', 'unset'].includes(sub)) {
    process.stdout.write(JSON.stringify({ code: 'fixtureUnavailable', message: 'TEST DOUBLE: config mutations are blocked and recorded.' }) + '\n');
    process.exit(2);
  }
  if (cmd === 'drivers' && sub === 'inspect') {
    process.stdout.write(JSON.stringify({ drivers: buildDrivers(hasModels) }) + '\n');
    process.exit(0);
  }
  if (cmd === 'doctor') {
    process.stdout.write(JSON.stringify({ drivers: buildDrivers(hasModels), config: loadConfig(args) }) + '\n');
    process.exit(0);
  }
  if (cmd === 'cases' && sub === 'validate') {
    const files = [];
    for (let i = 2; i < args.length; i++) {
      const tok = args[i];
      if (tok === '--json') continue;
      if (tok === '--suite') { if (args[i + 1]) files.push(args[++i]); continue; }
      if (tok.startsWith('--suite=')) { files.push(tok.slice('--suite='.length)); continue; }
      if (!tok.startsWith('-')) files.push(tok);
    }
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
    const dir = args.find((a, idx) => idx >= 1 && !a.startsWith('-'));
    let gradeId = 'v1';
    for (let i = 1; i < args.length; i++) {
      if (args[i] === '--grade') gradeId = args[++i] ?? 'v1';
      else if (args[i].startsWith('--grade=')) gradeId = args[i].slice('--grade='.length);
    }
    const gradePath = path.resolve(dir, 'grades', gradeId, 'grade.json');
    const grade = JSON.parse(fs.readFileSync(gradePath, 'utf8'));
    process.stdout.write(JSON.stringify({ mode: 'grade', gradeId: grade.gradeId, resolvedJudges: grade.resolvedJudges ?? [], summary: grade.summary, cells: grade.cells, trials: grade.trials, cases: grade.cases }) + '\n');
    process.exit(0);
  }
  if (cmd === 'status') {
    const dir = args.find((a, idx) => idx >= 1 && !a.startsWith('-'));
    const p = path.resolve(dir, 'progress.jsonl');
    const lines = fs.existsSync(p) ? fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    const last = lines.at(-1);
    process.stdout.write(JSON.stringify({ mode: 'run', state: last?.status === 'settled' ? 'completed' : 'running', total: 2, completed: 2, failed: 0, errored: 0, remaining: 0, errorHistogram: {} }) + '\n');
    process.exit(0);
  }
  if (cmd === 'run') {
    handleRun(args, args.includes('--dry-run'));
    return;
  }

  process.stdout.write(JSON.stringify({ code: 'fixtureUnavailable', message: 'TEST DOUBLE: unsupported command ' + JSON.stringify(args) }) + '\n');
  process.exit(2);
}

module.exports = { main };
