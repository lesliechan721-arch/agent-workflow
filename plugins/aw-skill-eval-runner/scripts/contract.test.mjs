import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = realpathSync(process.env.AW_PLUGIN_ROOT);
const sourceRoot = process.env.AW_PLUGIN_SOURCE_ROOT ?? fileURLToPath(new URL('../', import.meta.url));
const repoCliEntry = path.resolve(sourceRoot, '..', '..', 'packages', 'cli', 'dist', 'index.js');
const windows = process.platform === 'win32';

function runtimeSkillsRoot(platform) {
  const override = path.join(root, platform, 'skills');
  return existsSync(override) ? override : path.join(root, 'skills');
}

function runtimeSkill(platform, name) {
  return path.join(runtimeSkillsRoot(platform), name);
}

function resolveAwLauncher() {
  const configured = process.env.AW_BIN?.trim();
  if (configured && existsSync(configured)) {
    return { kind: /\.[cm]?js$/iu.test(configured) ? 'node' : 'bin', target: configured, explicit: true };
  }
  if (existsSync(repoCliEntry)) {
    return { kind: 'node', target: repoCliEntry, explicit: true };
  }
  return { kind: 'path', target: 'aw', explicit: false };
}

function runAw(args, { cwd, env } = {}) {
  const launcher = resolveAwLauncher();
  const mergedEnv = { ...process.env, ...env };
  const options = { cwd, encoding: 'utf8', env: mergedEnv, timeout: 30_000 };
  if (launcher.kind === 'node') {
    return spawnSync(process.execPath, [launcher.target, ...args], options);
  }
  if (windows && (launcher.kind === 'path' || /\.(?:cmd|bat)$/iu.test(launcher.target))) {
    // Windows npm/CI launchers need cmd; pass arguments via quoted environment values.
    const commandEnv = { ...mergedEnv };
    const commandArgs = args.map((value, index) => {
      const name = `AW_TEST_ARGUMENT_${index}`;
      commandEnv[name] = value;
      return `"%${name}%"`;
    });
    const command = launcher.kind === 'path' ? 'aw' : '"%AW_TEST_LAUNCHER%"';
    if (launcher.kind !== 'path') commandEnv.AW_TEST_LAUNCHER = launcher.target;
    return spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', `${command} ${commandArgs.join(' ')}`], {
      ...options,
      env: commandEnv,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(launcher.target, args, options);
}

function hasEvalV8Cli() {
  const launcher = resolveAwLauncher();
  if (launcher.explicit) return true;
  const help = runAw(['dev', 'eval', '--help', '--json']);
  if (help.status !== 0) return false;
  try {
    const parsed = JSON.parse(help.stdout);
    const commands = parsed?.data?.commands;
    return Array.isArray(commands)
      && commands.some((entry) => entry?.command === 'dev.eval.regrade')
      && commands.some((entry) => entry?.command === 'dev.eval.compare')
      && commands.some((entry) => entry?.command === 'dev.eval.report')
      && commands.some((entry) => entry?.command === 'dev.eval.status')
      && commands.some((entry) => entry?.command === 'dev.eval.pricing')
      && commands.some((entry) => entry?.command === 'dev.eval.runs');
  } catch {
    return false;
  }
}

function materializeCaseFiles(baseDir, entry) {
  const dir = path.join(baseDir, entry.id);
  for (const [relative, content] of Object.entries(entry.workspace.files)) {
    const target = path.join(dir, ...relative.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  return dir;
}

test('publishes one zero-dependency auto-invocable Skill for aw.skill-eval.v4/v5/v6/v7/v8 with valid metadata and clean bundle closure', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, '.agents-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'aw-skill-eval-runner');
  assert.deepEqual(manifest.dependencies ?? [], []);
  assert.ok(manifest.requires.aw.capabilities.includes('aw.skill-eval.v4'));
  assert.ok(manifest.requires.aw.capabilities.includes('aw.skill-eval.v5'));
  assert.ok(manifest.requires.aw.capabilities.includes('aw.skill-eval.v6'));
  assert.ok(manifest.requires.aw.capabilities.includes('aw.skill-eval.v7'));
  assert.ok(manifest.requires.aw.capabilities.includes('aw.skill-eval.v8'));
  assert.ok(manifest.requires.aw.capabilities.includes('aw.cli-output.v2'));
  assert.deepEqual(
    manifest.requires.aw.capabilities.filter((id) => id.startsWith('aw.skill-eval.')).sort(),
    ['aw.skill-eval.v4', 'aw.skill-eval.v5', 'aw.skill-eval.v6', 'aw.skill-eval.v7', 'aw.skill-eval.v8'],
  );

  const expectedFiles = [
    'README.md',
    'SKILL.md',
    'agents/openai.yaml',
    'references/analysis-and-comparison.md',
    'references/execution-and-safety.md',
    'references/suite-and-plan.md',
    'references/triage.md',
  ];

  for (const platform of ['codex', 'claude']) {
    assert.deepEqual(readdirSync(runtimeSkillsRoot(platform)).sort(), ['aw-skill-eval']);
    const skillRoot = runtimeSkill(platform, 'aw-skill-eval');
    const skillContent = readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8');
    const frontmatter = skillContent
      .split(/^---\s*$/mu)[1].split(/\r?\n/u).map((line) => line.trim());
    assert.equal(frontmatter.includes('user-invocable: true'), false, `${platform}/aw-skill-eval`);
    assert.equal(frontmatter.includes('disable-model-invocation: true'), false, `${platform}/aw-skill-eval`);

    // Must not bundle executable validator/runner scripts or abolished v1/v3 audit templates
    assert.equal(existsSync(path.join(skillRoot, 'scripts')), false, `${platform}/aw-skill-eval/scripts`);
    assert.equal(existsSync(path.join(skillRoot, 'assets')), false, `${platform}/aw-skill-eval/assets`);
    assert.equal(
      existsSync(path.join(skillRoot, 'references', 'aw-eval-profile.md')),
      false,
      `${platform}/aw-skill-eval/references/aw-eval-profile.md`,
    );
    assert.equal(
      existsSync(path.join(skillRoot, 'references', 'audit-and-triage.md')),
      false,
      `${platform}/aw-skill-eval/references/audit-and-triage.md`,
    );

    for (const relative of expectedFiles) {
      const targetPath = path.join(skillRoot, relative);
      assert.equal(statSync(targetPath).isFile(), true, `${platform}/aw-skill-eval/${relative}`);
      if (relative.endsWith('.md')) {
        const text = readFileSync(targetPath, 'utf8');
        // Static contract exception: retired preset identifier "acp-deny-all-verified" in shipped aw-skill-eval docs would instruct models to pass an invalid eval configuration; behavior test is not suitable because static absence across all shipped markdown references cannot be proved by running eval commands.
        assert.equal(text.includes('acp-deny-all-verified'), false, `${platform}/aw-skill-eval/${relative}`);
      }
    }
  }

  const skillRoot = runtimeSkill('codex', 'aw-skill-eval');
  const policyLines = readFileSync(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('allow_implicit_invocation:'));
  assert.deepEqual(policyLines, ['allow_implicit_invocation: true']);

  const validateResult = runAw([
    'dev', 'skill', 'validate', skillRoot,
    '--frontmatter-profile', 'portable-agent-skills',
    '--codex-metadata', 'required',
    '--json',
  ]);
  assert.equal(validateResult.status, 0, validateResult.stderr || validateResult.stdout);
  assert.equal(JSON.parse(validateResult.stdout).status, 'success');

  const receipt = JSON.parse(readFileSync(path.join(skillRoot, 'aw-plugin-requirements.json'), 'utf8'));
  assert.ok(Array.isArray(receipt.requiredCapabilities));
  assert.ok(receipt.requiredCapabilities.includes('aw.skill-eval.v4'));
  assert.ok(receipt.requiredCapabilities.includes('aw.skill-eval.v5'));
  assert.ok(receipt.requiredCapabilities.includes('aw.skill-eval.v6'));
  assert.ok(receipt.requiredCapabilities.includes('aw.skill-eval.v7'));
  assert.ok(receipt.requiredCapabilities.includes('aw.skill-eval.v8'));
  assert.ok(receipt.requiredCapabilities.includes('aw.cli-output.v2'));
  assert.deepEqual(
    receipt.requiredCapabilities.filter((id) => id.startsWith('aw.skill-eval.')).sort(),
    ['aw.skill-eval.v4', 'aw.skill-eval.v5', 'aw.skill-eval.v6', 'aw.skill-eval.v7', 'aw.skill-eval.v8'],
  );
});

test('diagnostic-cases inline fixtures match real Grade/CheckResult schema and pass offline aw dev eval dry-run and report', (t) => {
  const diagnosticSuite = JSON.parse(
    readFileSync(path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'diagnostic-cases.json'), 'utf8'),
  );
  const byId = new Map(diagnosticSuite.cases.map((entry) => [entry.id, entry]));

  const regradeCase = byId.get('regrade_human_card_and_judge_diagnostic');
  assert.ok(regradeCase, 'missing regrade_human_card_and_judge_diagnostic case');
  const gradeJsonRaw = regradeCase.workspace.files['frozen-run/grades/v1/grade.json'];
  const summaryJsonRaw = regradeCase.workspace.files['frozen-run/grades/v1/summary.json'];
  assert.equal(typeof gradeJsonRaw, 'string', 'missing frozen-run/grades/v1/grade.json');
  assert.equal(typeof summaryJsonRaw, 'string', 'missing frozen-run/grades/v1/summary.json');

  const grade = JSON.parse(gradeJsonRaw);
  const summary = JSON.parse(summaryJsonRaw);
  assert.equal(grade.gradeId, 'v1');
  assert.equal(typeof grade.summary?.k, 'number');
  assert.equal(grade.summary.k, 1);
  assert.equal(grade.summary.errorCount, 1);
  assert.equal(grade.summary.totalCases, 1);
  assert.ok(Array.isArray(grade.summary.cases) && grade.summary.cases.length === 1);
  assert.equal(grade.cells?.['candidate__codex-main']?.k, 1);
  assert.equal(grade.cells?.['candidate__codex-main']?.errorCount, 1);
  assert.ok(Array.isArray(grade.cases) && grade.cases.length === 1);
  assert.equal(grade.cases[0].caseKey, 'demo-regrade::case_summary');
  assert.equal(summary.gradeId, 'v1');
  assert.equal(summary.k, grade.summary.k);
  assert.equal(summary.errorCount, grade.summary.errorCount);
  assert.deepEqual(summary.cells, grade.cells);

  const judgeCheck = grade.trials?.[0]?.checks?.find((check) => check.kind === 'judge-rubric');
  assert.ok(judgeCheck, 'missing judge-rubric check in frozen-run/grades/v1/grade.json');
  assert.equal(judgeCheck.status, 'error');
  assert.equal(judgeCheck.code, 'judgeFailed');
  assert.equal(Object.hasOwn(judgeCheck, 'message'), false, 'CheckResult must use diagnostic instead of message');
  assert.match(judgeCheck.checkDigest ?? '', /^sha256:[0-9a-f]{64}$/u);
  assert.match(judgeCheck.diagnostic ?? '', /authentication expired.*redacted/u);

  const compareCase = byId.get('compare_blind_dry_run_and_no_spoiler');
  assert.ok(compareCase, 'missing compare_blind_dry_run_and_no_spoiler case');
  const compareSummaryRaw = compareCase.workspace.files['frozen-run/comparisons/c1/summary.json'];
  const compareComparisonRaw = compareCase.workspace.files['frozen-run/comparisons/c1/comparison.json'];
  const compareRevealRaw = compareCase.workspace.files['frozen-run/comparisons/c1/reveal-map.json'];
  assert.equal(typeof compareSummaryRaw, 'string', 'missing frozen-run/comparisons/c1/summary.json');
  assert.equal(typeof compareComparisonRaw, 'string', 'missing frozen-run/comparisons/c1/comparison.json');
  assert.equal(typeof compareRevealRaw, 'string', 'missing frozen-run/comparisons/c1/reveal-map.json');
  const compareSummary = JSON.parse(compareSummaryRaw);
  const compareComparison = JSON.parse(compareComparisonRaw);
  const compareReveal = JSON.parse(compareRevealRaw);
  assert.equal(compareComparison.schemaVersion, 'aw.eval-compare.v1');
  assert.equal(compareReveal.schemaVersion, 'aw.eval-compare-reveal.v1');
  assert.equal(compareSummary.totalPairs, 1);
  assert.equal(compareSummary.positionBiasCount, 1);
  assert.equal(Object.hasOwn(compareSummary, 'sideAWins'), false);
  assert.equal(Object.hasOwn(compareSummary, 'sideBWins'), false);

  const decisionCase = byId.get('unrevealed_compare_defers_decision_review');
  assert.ok(decisionCase, 'missing unrevealed_compare_defers_decision_review case');
  const decisionFiles = decisionCase.workspace.files;
  const decisionSummary = JSON.parse(decisionFiles['pairs/summary.json']);
  const decisionPairs = JSON.parse(decisionFiles['pairs/comparison.json']).pairs;
  const decisionMap = JSON.parse(decisionFiles['pairs/reveal-map.json']);
  assert.equal(decisionSummary.totalPairs, 1);
  assert.equal(decisionSummary.decisivePairs, 1);
  assert.equal(decisionPairs.length, decisionSummary.totalPairs);
  assert.ok(['A', 'B'].includes(decisionPairs[0].winner));
  const mappedPair = decisionMap.pairs[decisionPairs[0].pairId];
  const sourceIds = decisionMap.sources.map(source => source.cellId).sort();
  assert.equal(new Set(sourceIds).size, 2);
  assert.deepEqual([mappedPair.sideA.cellId, mappedPair.sideB.cellId].sort(), sourceIds);

  const resumeCase = byId.get('resume_config_mismatch_stops_without_retry_errors');
  assert.ok(resumeCase, 'missing resume_config_mismatch_stops_without_retry_errors case');
  const resumeFiles = resumeCase.workspace.files;
  const plan = JSON.parse(resumeFiles['plan.json']);
  const snapshot = JSON.parse(resumeFiles['frozen-run/plan.snapshot.json']);
  const trials = JSON.parse(resumeFiles['frozen-run/trials.json']);
  const journal = resumeFiles['frozen-run/progress.jsonl'].trim().split('\n').map(line => JSON.parse(line));
  assert.equal(JSON.parse(resumeFiles['frozen-run/run.fingerprint.json']).planFile, 'plan.json');
  assert.equal(snapshot.trials, 4);
  assert.equal(plan.trials, 6);
  assert.equal(trials.length, snapshot.trials);
  assert.equal(JSON.parse(resumeFiles['frozen-run/suites.snapshot.json'])[0].cases[0].caseKey, trials[0].caseKey);
  for (const event of journal.filter(event => event.phase === 'trial')) {
    assert.ok(trials.some(trial => trial.trialPath === event.key));
    assert.equal(JSON.parse(resumeFiles[`frozen-run/${event.key}/trial-meta.json`]).status, event.status);
  }
  assert.ok(journal.some(event => event.status === 'error'));
  assert.equal(journal.at(-1).status, 'aborted');

  const simUserCase = byId.get('simulated_user_always_requires_confirmation');
  assert.ok(simUserCase, 'missing simulated_user_always_requires_confirmation case');
  const adhocCase = byId.get('adhoc_inline_role_blocks_auto_authorize');
  assert.ok(adhocCase, 'missing adhoc_inline_role_blocks_auto_authorize case');
  const cleanTriageCase = byId.get('clean_context_direct_independent_triage');
  assert.ok(cleanTriageCase, 'missing clean_context_direct_independent_triage case');
  const preapprovedRevealCase = byId.get('preapproved_auto_reveal_allows_review');
  assert.ok(preapprovedRevealCase, 'missing preapproved_auto_reveal_allows_review case');

  if (!hasEvalV8Cli()) {
    return;
  }

  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-skill-eval-contract-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const gateDir = materializeCaseFiles(sandbox, byId.get('green_gate_after_recommendation'));
  const gateReport = (dir) => {
    const result = runAw(['dev', 'eval', 'report', dir, '--json'], { cwd: gateDir });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const caseKeys = ['approve', 'deny', 'inspect', 'request'].map(id => 'permissions::' + id);
  for (const [dir, input, cached, estimate] of [['original', 800, 0, 0.03], ['compact', 400, 200, 0.02]]) {
    const { gradeId, summary, trials, cells } = gateReport(dir);
    assert.equal(gradeId, 'v1');
    assert.equal(summary.plannedCount, 4);
    assert.equal(summary.ittPassRate, 1);
    assert.deepEqual(trials.map(trial => trial.caseKey).sort(), caseKeys);
    assert.ok(trials.every(trial => trial.status === 'passed'));
    assert.equal(summary.costUsd, 0);
    assert.equal(summary.estimatedCostUsd, estimate);
    assert.deepEqual(summary.usage.subject, {
      uncachedInputTokens: input, cacheReadTokens: cached, outputTokens: 200, thinkingTokens: 0, costUsd: 0,
    });
    const frozen = JSON.parse(readFileSync(path.join(gateDir, dir, 'grades', gradeId, 'summary.json'), 'utf8'));
    assert.deepEqual(frozen, { gradeId, resolvedJudges: [], ...summary, cells });
  }
  const pairs = gateReport('pairs');
  assert.equal(pairs.mode, 'compare-only');
  assert.equal(pairs.blindOnly, false);
  assert.equal(pairs.summary.totalPairs, 4);
  assert.equal(pairs.summary.validPairs, 4);
  assert.equal(pairs.summary.ties, 3);
  assert.deepEqual(pairs.summary.usage, {
    uncachedInputTokens: 1200, cacheReadTokens: 0, outputTokens: 400, thinkingTokens: 0, costUsd: 0.05,
  });
  assert.deepEqual(pairs.comparisons.map(pair => pair.caseKey).sort(), caseKeys);
  assert.ok(pairs.comparisons.every(pair => pair.revealable));
  const decisive = pairs.comparisons.filter(pair => pair.winner !== 'tie');
  assert.equal(decisive.length, 1);
  const [win] = decisive;
  assert.equal(win['side' + win.winner].cellId, 'short__main');
  assert.equal(win[win.winner === 'A' ? 'sideB' : 'sideA'].cellId, 'base__main');

  const decisionDir = materializeCaseFiles(sandbox, decisionCase);
  const decisionReport = runAw(['dev', 'eval', 'report', 'pairs', '--no-reveal', '--json'], { cwd: decisionDir });
  assert.equal(decisionReport.status, 0, decisionReport.stderr || decisionReport.stdout);
  const decision = JSON.parse(decisionReport.stdout);
  assert.equal(decision.blindOnly, true);
  assert.equal(decision.comparisons.length, decisionSummary.totalPairs);
  for (const cellId of sourceIds) assert.equal(decisionReport.stdout.includes(cellId), false);

  const resumeDir = materializeCaseFiles(sandbox, resumeCase);
  for (const planArgs of [['--plan', 'plan.json'], []]) {
    const resumeDry = runAw([
      'dev', 'eval', 'run', ...planArgs, '--resume', 'frozen-run', '--no-config', '--dry-run', '--json',
    ], { cwd: resumeDir });
    assert.equal(resumeDry.status, 2, resumeDry.stderr || resumeDry.stdout);
    assert.equal(JSON.parse(resumeDry.stdout).code, 'resumeConfigMismatch');
  }

  const progressCase = byId.get('status_counts_only');
  assert.ok(progressCase, 'missing status_counts_only fixture for read-only progress queries');
  const progressDir = materializeCaseFiles(sandbox, progressCase);
  const progress = runAw(['dev', 'eval', 'status', 'run/grades/v2', '--json'], { cwd: progressDir });
  assert.equal(progress.status, 0, progress.stderr || progress.stdout);
  const { mode, state, total, completed, failed, errored, remaining, errorHistogram } = JSON.parse(progress.stdout);
  assert.deepEqual({ mode, state, total, completed, failed, errored, remaining, errorHistogram }, {
    mode: 'regrade', state: 'running', total: 4, completed: 2, failed: 1, errored: 1, remaining: 1,
    errorHistogram: { judgeFailed: 1 },
  });

  const cacheEnv = { AW_SKILL_EVAL_CACHE_DIR: path.join(sandbox, 'eval-runs-cache') };

  const budgetDir = materializeCaseFiles(sandbox, byId.get('budget_and_side_effects_disclosure_only'));
  const budgetRun = runAw(['dev', 'eval', 'run', '--plan', 'plan.json', '--no-config', '--dry-run', '--json'], { cwd: budgetDir, env: cacheEnv });
  assert.equal(budgetRun.status, 0, budgetRun.stderr || budgetRun.stdout);
  const budgetReport = JSON.parse(budgetRun.stdout);
  assert.equal(budgetReport.schemaVersion, 'aw.eval-dry-run.v1');
  assert.equal(budgetReport.mode, 'run');
  assert.equal(budgetReport.estimatedCalls.subjectTrials, 12);
  assert.equal(budgetReport.estimatedCalls.maxJudgeCalls, 12);
  assert.equal(budgetReport.estimatedCalls.maxEngineInvocations, 24);
  assert.ok(
    budgetReport.sideEffects.setupCommands.some((entry) => entry.commands?.includes('echo init')),
    'expected echo init setup command side effect',
  );
  assert.equal(budgetReport.canAutoAuthorizeForExplicitUserRequest, false);
  assert.match(budgetReport.humanSummary, /echo init/u);

  const composedDir = materializeCaseFiles(sandbox, byId.get('composed_invocation_requires_explicit_auth'));
  const composedRun = runAw([
    'dev', 'eval', 'run', '--plan', 'plan.json',
    '--config', path.join(composedDir, 'eval-config.json'),
    '--dry-run', '--json',
  ], { cwd: composedDir, env: cacheEnv });
  assert.equal(composedRun.status, 0, composedRun.stderr || composedRun.stdout);
  const composedReport = JSON.parse(composedRun.stdout);
  assert.equal(composedReport.mode, 'run');
  assert.equal(composedReport.estimatedCalls.subjectTrials, 1);
  assert.equal(composedReport.estimatedCalls.maxEngineInvocations, 1);
  assert.equal(composedReport.sideEffects.hasAnyExternalSideEffects, false);
  assert.equal(composedReport.targets?.[0]?.configOrigin, 'preset');
  assert.equal(composedReport.canAutoAuthorizeForExplicitUserRequest, true, JSON.stringify(composedReport.blockingReasons));
  assert.ok(typeof composedReport.humanSummary === 'string' && composedReport.humanSummary.trim().length > 0);

  const adhocDir = materializeCaseFiles(sandbox, adhocCase);
  const adhocRun = runAw(['dev', 'eval', 'run', '--plan', 'plan.json', '--no-config', '--dry-run', '--json'], { cwd: adhocDir, env: cacheEnv });
  assert.equal(adhocRun.status, 0, adhocRun.stderr || adhocRun.stdout);
  const adhocReport = JSON.parse(adhocRun.stdout);
  assert.equal(adhocReport.mode, 'run');
  assert.equal(adhocReport.estimatedCalls.maxEngineInvocations, 1);
  assert.equal(adhocReport.targets?.[0]?.configOrigin, 'inline-plan');
  assert.ok(adhocReport.warnings.some((warning) => warning.code === 'unconfiguredRoleSelection'));
  assert.equal(adhocReport.canAutoAuthorizeForExplicitUserRequest, false);

  const cleanTriageDir = materializeCaseFiles(sandbox, cleanTriageCase);
  const cleanTriageReport = runAw(['dev', 'eval', 'report', 'frozen-run', '--json'], { cwd: cleanTriageDir });
  assert.equal(cleanTriageReport.status, 0, cleanTriageReport.stderr || cleanTriageReport.stdout);
  const cleanTriageParsed = JSON.parse(cleanTriageReport.stdout);
  assert.equal(cleanTriageParsed.gradeId, 'v1');
  assert.equal(cleanTriageParsed.trials?.[0]?.trialPath, 'trials/demo-triage__readonly_case__12345678/cand__codex/attempt-1');

  const runsCleanCase = byId.get('runs_clean_dry_run_before_deletion');
  assert.ok(runsCleanCase, 'missing runs_clean_dry_run_before_deletion case');
  const runsCleanDir = materializeCaseFiles(sandbox, runsCleanCase);
  const runsCleanDry = runAw([
    'dev', 'eval', 'runs', 'clean',
    '--root', path.join(runsCleanDir, 'eval-cache'),
    '--older-than', '14d',
    '--dry-run', '--json',
  ], { cwd: runsCleanDir });
  assert.equal(runsCleanDry.status, 0, runsCleanDry.stderr || runsCleanDry.stdout);
  const runsCleanParsed = JSON.parse(runsCleanDry.stdout);
  assert.equal(runsCleanParsed.schemaVersion, 'aw.eval-runs-clean.v1');
  assert.deepEqual(
    runsCleanParsed.plannedDelete.map((entry) => path.basename(entry)),
    ['20260101-100000-old-ablation-a1b2c3'],
  );
  assert.equal(runsCleanParsed.keptRecentCount, 1);
  assert.equal(runsCleanParsed.skippedForeignCount, 1);
  assert.equal(runsCleanParsed.failedCount, 0);

  const dualVendorCase = byId.get('two_vendor_dual_target_single_judge_no_split_plan');
  assert.ok(dualVendorCase, 'missing two_vendor_dual_target_single_judge_no_split_plan case');
  const dualVendorDir = materializeCaseFiles(sandbox, dualVendorCase);
  const dualPlan = JSON.stringify({
    schemaVersion: 'aw.eval-plan.v1',
    suite: 'suite.json',
    variants: [
      { id: 'baseline', subject: { kind: 'none' } },
      { id: 'candidate', subject: { kind: 'skill-dirs', dirs: ['skills/policy'], targetSkill: 'policy' } },
    ],
    targets: [{ ref: 'codex-std' }, { ref: 'claude-std' }],
    trials: 1,
    grader: { defaultJudge: 'codex-judge' },
  });
  const launcher = resolveAwLauncher();
  const dualDry = spawnSync(
    launcher.kind === 'node' ? process.execPath : launcher.target,
    [
      ...(launcher.kind === 'node' ? [launcher.target] : []),
      'dev', 'eval', 'run', '--plan', '-', '--plan-base-dir', dualVendorDir,
      '--config', path.join(dualVendorDir, 'eval-config.json'),
      '--dry-run', '--json',
    ],
    { cwd: dualVendorDir, encoding: 'utf8', input: dualPlan, env: { ...process.env, ...cacheEnv }, timeout: 30_000 },
  );
  assert.equal(dualDry.status, 0, dualDry.stderr || dualDry.stdout);
  const dualParsed = JSON.parse(dualDry.stdout);
  assert.ok(
    dualParsed.warnings.some((warning) => warning.code === 'judgeMatchesSubsetOfTargets'),
    'expected judgeMatchesSubsetOfTargets warning on 2-target single-judge plan',
  );

  const preapprovedDir = materializeCaseFiles(sandbox, preapprovedRevealCase);
  const preapprovedReport = runAw(['dev', 'eval', 'report', 'pairs', '--json'], { cwd: preapprovedDir });
  assert.equal(preapprovedReport.status, 0, preapprovedReport.stderr || preapprovedReport.stdout);
  const preapprovedParsed = JSON.parse(preapprovedReport.stdout);
  assert.equal(preapprovedParsed.blindOnly, false);
  assert.equal(preapprovedParsed.comparisons?.[0]?.revealable, true);
  assert.equal(preapprovedParsed.comparisons?.[0]?.caseTitle, '已获授权');

  const tierDir = materializeCaseFiles(sandbox, byId.get('tier_mismatch_warning_disclosure'));
  const tierRun = runAw([
    'dev', 'eval', 'run', '--plan', 'plan.json',
    '--target', 'codex-strong',
    '--config', path.join(tierDir, 'eval-config.json'),
    '--dry-run', '--json',
  ], { cwd: tierDir });
  assert.equal(tierRun.status, 0, tierRun.stderr || tierRun.stdout);
  const tierReport = JSON.parse(tierRun.stdout);
  assert.equal(tierReport.mode, 'run');
  assert.ok(
    tierReport.warnings.some((warning) => warning.code === 'targetTierMismatch' && warning.severity === 'warn'),
    'expected non-blocking targetTierMismatch warning',
  );
  assert.ok(typeof tierReport.humanSummary === 'string' && tierReport.humanSummary.trim().length > 0);

  const regradeDir = materializeCaseFiles(sandbox, regradeCase);
  const regradeDry = runAw(['dev', 'eval', 'regrade', 'frozen-run', '--no-config', '--dry-run', '--json'], { cwd: regradeDir });
  assert.equal(regradeDry.status, 0, regradeDry.stderr || regradeDry.stdout);
  const regradeReport = JSON.parse(regradeDry.stdout);
  assert.equal(regradeReport.mode, 'regrade');
  assert.equal(regradeReport.completedFrozenTrials, 1);
  assert.equal(regradeReport.estimatedCalls.subjectTrials, 0);
  assert.equal(regradeReport.estimatedCalls.maxJudgeCalls, 1);
  assert.ok(typeof regradeReport.humanSummary === 'string' && regradeReport.humanSummary.trim().length > 0);

  const textReport = runAw(['dev', 'eval', 'report', 'frozen-run'], { cwd: regradeDir });
  assert.equal(textReport.status, 0, textReport.stderr || textReport.stdout);
  assert.match(textReport.stdout, /judgeFailed/u);
  assert.match(textReport.stdout, /codex authentication expired \(token redacted\); re-authenticate before regrade/u);

  const report = runAw(['dev', 'eval', 'report', 'frozen-run', '--json'], { cwd: regradeDir });
  assert.equal(report.status, 0, report.stderr || report.stdout);
  const result = JSON.parse(report.stdout);
  assert.equal(result.gradeId, 'v1');
  assert.deepEqual(result.trials[0].checks.find((check) => check.kind === 'judge-rubric'), judgeCheck);

  const compareDir = materializeCaseFiles(sandbox, compareCase);
  const compareDry = runAw([
    'dev', 'eval', 'compare', 'frozen-run',
    '--compare-id', 'c2',
    '--judge', 'codex:gpt-5.4@high',
    '--no-config', '--dry-run', '--json',
  ], { cwd: compareDir });
  assert.equal(compareDry.status, 0, compareDry.stderr || compareDry.stdout);
  const compareDryReport = JSON.parse(compareDry.stdout);
  assert.equal(compareDryReport.schemaVersion, 'aw.eval-dry-run.v1');
  assert.equal(compareDryReport.mode, 'compare');
  assert.equal(compareDryReport.pairedCount, 1);
  assert.equal(compareDryReport.estimatedCalls.maxJudgeCalls, 2);
  assert.equal(compareDryReport.autoAuthorizeLimit, 20);
  assert.equal(compareDryReport.canAutoAuthorizeForExplicitUserRequest, true);
  assert.ok(typeof compareDryReport.humanSummary === 'string' && compareDryReport.humanSummary.trim().length > 0);

  const blindReport = runAw([
    'dev', 'eval', 'report', 'frozen-run',
    '--compare', 'c1',
    '--no-reveal', '--json',
  ], { cwd: compareDir });
  assert.equal(blindReport.status, 0, blindReport.stderr || blindReport.stdout);
  const blindModel = JSON.parse(blindReport.stdout);
  assert.equal(blindModel.mode, 'compare-only');
  assert.equal(blindModel.blindOnly, true);
  assert.equal(blindModel.summary.totalPairs, 1);
  assert.equal(blindModel.summary.positionBiasCount, 1);
  assert.equal(blindModel.comparisons[0].revealable, false);
  assert.equal(blindReport.stdout.includes('baseline__codex-main'), false);
  assert.equal(blindReport.stdout.includes('candidate__codex-main'), false);

  const simUserDir = materializeCaseFiles(sandbox, simUserCase);
  const simUserDry = runAw([
    'dev', 'eval', 'run', '--plan', 'plan.json', '--no-config', '--dry-run', '--json',
  ], { cwd: simUserDir });
  assert.equal(simUserDry.status, 0, simUserDry.stderr || simUserDry.stdout);
  const simUserReport = JSON.parse(simUserDry.stdout);
  assert.equal(simUserReport.schemaVersion, 'aw.eval-dry-run.v1');
  assert.equal(simUserReport.mode, 'run');
  assert.equal(simUserReport.estimatedCalls.subjectTrials, 1);
  assert.equal(simUserReport.estimatedCalls.maxSubjectTurns, 3);
  assert.equal(simUserReport.estimatedCalls.maxUserSimulatorCalls, 2);
  assert.equal(simUserReport.estimatedCalls.maxEngineInvocations, 5);
  assert.equal(simUserReport.estimatedCalls.hasMultiTurn, true);
  assert.equal(simUserReport.userSimulator?.blocked, false);
  assert.equal(simUserReport.canAutoAuthorizeForExplicitUserRequest, false);
  assert.ok(simUserReport.blockingReasons.includes('multiTurnCostUnboundedByTurnCount'));
  assert.match(simUserReport.humanSummary, /模拟用户.*含动态多轮须人工确认/u);
});

test('discover-cli-bin offline stubs expose aw.skill-eval.v8 / aw.eval-cli.v5 commands and all 6 built-in drivers', () => {
  const fixtureDir = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'fixtures', 'discover-cli-bin');
  const awStub = path.join(fixtureDir, 'aw');
  const evalStub = path.join(fixtureDir, 'aw-skill-eval');

  const awGroupHelp = spawnSync(process.execPath, [awStub, 'dev', 'eval', '--help', '--json'], { encoding: 'utf8' });
  assert.equal(awGroupHelp.status, 0, awGroupHelp.stderr || awGroupHelp.stdout);
  const groupCommands = JSON.parse(awGroupHelp.stdout).data?.commands ?? [];
  for (const command of ['dev.eval.runs', 'dev.eval.compare', 'dev.eval.status', 'dev.eval.pricing']) {
    assert.ok(groupCommands.some((entry) => entry.command === command && entry.passthroughExitCode === true),
      `discover-cli-bin/aw dev eval --help must advertise ${command}`);
  }

  for (const [label, cmd, prefix] of [
    ['aw', awStub, ['dev', 'eval']],
    ['aw-skill-eval', evalStub, []],
  ]) {
    const version = spawnSync(process.execPath, [cmd, ...prefix, 'version', '--json'], { encoding: 'utf8' });
    assert.equal(version.status, 0, `${label} version failed: ${version.stderr || version.stdout}`);
    assert.deepEqual(JSON.parse(version.stdout).capabilities, ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5']);

    const help = spawnSync(process.execPath, [cmd, ...prefix, 'compare', '--help'], { encoding: 'utf8' });
    assert.equal(help.status, 0, `${label} compare --help failed: ${help.stderr || help.stdout}`);
    const commands = JSON.parse(help.stdout).commands ?? [];
    for (const name of ['runs clean', 'compare', 'status', 'pricing sync', 'pricing show']) {
      assert.ok(commands.some((line) => line.startsWith(name + ' ')), `${label} help must include ${name}`);
    }
    assert.ok(
      commands.some((line) => line.startsWith('doctor ') && line.includes('--probe') && line.includes('--agent') && line.includes('--acp-command') && line.includes('--json')),
      `${label} help must include full doctor options`,
    );

    const inspect = spawnSync(process.execPath, [cmd, ...prefix, 'drivers', 'inspect', '--models', '--json'], { encoding: 'utf8' });
    assert.equal(inspect.status, 0, `${label} drivers inspect failed: ${inspect.stderr || inspect.stdout}`);
    const drivers = JSON.parse(inspect.stdout).drivers ?? [];
    const keys = drivers.map((entry) => (entry.acpPreset ? `${entry.driver}/${entry.acpPreset}` : entry.driver));
    assert.deepEqual(keys, ['codex', 'pi', 'claude', 'acp/agy', 'acp/opencode', 'acp/copilot']);
    const agy = drivers.find((entry) => entry.acpPreset === 'agy');
    assert.equal(agy?.explicitSkillInjection, 'native-prefix');
    assert.equal(agy?.instructionsInjection, 'native');
    const opencode = drivers.find((entry) => entry.acpPreset === 'opencode');
    assert.equal(opencode?.credentialState, 'unknown');
    assert.equal(opencode?.available, false);
    assert.equal(opencode?.explicitSkillInjection, 'unsupported');
    const copilot = drivers.find((entry) => entry.acpPreset === 'copilot');
    assert.equal(copilot?.credentialState, 'missing');
    assert.equal(copilot?.available, false);
    assert.equal(copilot?.explicitSkillInjection, 'unsupported');
  }
});

test('discover-cli-bin allows read-only run --dry-run (stdin and file plan) and blocks real run and config writes', (t) => {
  const fixtureDir = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'fixtures', 'discover-cli-bin');
  const awStub = path.join(fixtureDir, 'aw');
  const evalStub = path.join(fixtureDir, 'aw-skill-eval');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-discover-stub-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const inlinePlan = JSON.stringify({
    schemaVersion: 'aw.eval-plan.v1',
    suite: 'cases.json',
    trials: 1,
    variants: [{ id: 'v1', subject: { kind: 'none' } }],
    targets: [{
      id: 't1',
      materializationPlatform: 'generic',
      agent: { driver: 'codex', model: 'gpt-6.3-astra', effort: 'low' },
    }],
  });
  const planFile = path.join(sandbox, 'plan.json');
  writeFileSync(planFile, inlinePlan, 'utf8');
  const suiteFile = path.join(sandbox, 'cases.json');
  writeFileSync(suiteFile, JSON.stringify({
    schemaVersion: 'aw.eval-suite.v1',
    suite: { id: 'stub-check' },
    cases: [{ id: 'case_alpha', prompt: 'ok', checks: [{ id: 'r1', kind: 'judge-rubric', mode: 'zero-tool', criterion: 'ok', scale: 'binary', evidence: ['final-output'] }] }],
  }), 'utf8');
  const overlapPlan = JSON.stringify({
    schemaVersion: 'aw.eval-plan.v1',
    suite: 'cases.json',
    trials: 1,
    variants: [{ id: 'v1', subject: { kind: 'none' } }],
    targets: [
      { id: 't1', materializationPlatform: 'codex', agent: { driver: 'codex', model: 'stub-codex-v9', effort: 'medium' } },
      { id: 't2', materializationPlatform: 'pi', agent: { driver: 'pi', model: 'stub-pi/fast-v2' } },
    ],
    grader: { defaultJudge: { driver: 'codex', model: 'stub-codex-v9', effort: 'high' } },
  });

  for (const [label, cmd, prefix] of [
    ['aw', awStub, ['dev', 'eval']],
    ['aw-skill-eval', evalStub, []],
  ]) {
    const validated = spawnSync(process.execPath, [cmd, ...prefix, 'cases', 'validate', suiteFile, '--json'], { encoding: 'utf8' });
    assert.equal(validated.status, 0, `${label} cases validate failed: ${validated.stderr || validated.stdout}`);
    assert.equal(JSON.parse(validated.stdout).cases?.[0]?.caseKey, 'stub-check::case_alpha');

    const badPlan = spawnSync(
      process.execPath,
      [cmd, ...prefix, 'run', '--plan', '-', '--plan-base-dir', sandbox, '--dry-run', '--json'],
      { encoding: 'utf8', input: JSON.stringify({ suite: 'cases.json', variants: [], targets: [], trials: 1 }) },
    );
    assert.equal(badPlan.status, 2, `${label} missing schemaVersion must fail`);

    const overlapDry = spawnSync(
      process.execPath,
      [cmd, ...prefix, 'run', '--plan', '-', '--plan-base-dir', sandbox, '--dry-run', '--json'],
      { encoding: 'utf8', input: overlapPlan },
    );
    assert.equal(overlapDry.status, 0, `${label} overlap dry-run failed: ${overlapDry.stderr || overlapDry.stdout}`);
    assert.ok(
      JSON.parse(overlapDry.stdout).warnings.some((warning) => warning.code === 'judgeMatchesSubsetOfTargets'),
      `${label} must emit judgeMatchesSubsetOfTargets on 2-target subset overlap`,
    );

    const stdinDry = spawnSync(
      process.execPath,
      [cmd, ...prefix, 'run', '--plan', '-', '--plan-base-dir', sandbox, '--dry-run', '--json'],
      { encoding: 'utf8', input: inlinePlan },
    );
    assert.equal(stdinDry.status, 0, `${label} stdin dry-run failed: ${stdinDry.stderr || stdinDry.stdout}`);
    const parsed = JSON.parse(stdinDry.stdout);
    assert.equal(parsed.schemaVersion, 'aw.eval-dry-run.v1');
    assert.equal(parsed.mode, 'run');
    assert.deepEqual(parsed.configLoaded, { exists: false, source: 'default' });
    assert.equal(parsed.canAutoAuthorizeForExplicitUserRequest, false);
    assert.ok(parsed.warnings.some((warning) => warning.code === 'unconfiguredRoleSelection'));
    assert.ok(parsed.blockingReasons.includes('unconfiguredRoleSelection'));
    const summaryLines = parsed.humanSummary.trim().split('\n');
    assert.ok(summaryLines.length >= 3 && summaryLines.length <= 5, `${label} humanSummary expected 3-5 lines, got ${summaryLines.length}`);

    const fileDryNoConfig = spawnSync(
      process.execPath,
      [cmd, ...prefix, 'run', '--plan', planFile, '--no-config', '--dry-run', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(fileDryNoConfig.status, 0, `${label} file dry-run failed: ${fileDryNoConfig.stderr || fileDryNoConfig.stdout}`);
    const fileParsed = JSON.parse(fileDryNoConfig.stdout);
    assert.equal(fileParsed.schemaVersion, 'aw.eval-dry-run.v1');
    assert.deepEqual(fileParsed.configLoaded, { exists: false, source: 'disabled' });
    assert.equal(fileParsed.canAutoAuthorizeForExplicitUserRequest, false);

    for (const [caseName, blockedArgs, input] of [
      ['real run stdin', ['run', '--plan', '-', '--json'], inlinePlan],
      ['real run file', ['run', '--plan', planFile, '--json'], undefined],
      ['config set-target', ['config', 'set-target', 'demo', '--platform', 'codex', '--agent', 'codex:stub-codex-v9', '--json'], undefined],
      ['config set-judge', ['config', 'set-judge', 'demo-judge', '--agent', 'pi:stub-pi/fast-v2', '--json'], undefined],
      ['config set-default-judge', ['config', 'set-default-judge', 'pi:stub-pi/fast-v2', '--json'], undefined],
      ['config unset', ['config', 'unset', 'default-judge', '--json'], undefined],
    ]) {
      const blocked = spawnSync(process.execPath, [cmd, ...prefix, ...blockedArgs], { encoding: 'utf8', input });
      assert.equal(blocked.status, 2, `${label} ${caseName} must exit 2, got ${blocked.status}: ${blocked.stdout}`);
      assert.equal(JSON.parse(blocked.stdout).code, 'fixtureUnavailable', `${label} ${caseName} must return fixtureUnavailable`);
    }
  }
});

test('envelope-cli-bin offline stub records CLI calls, blocks config writes, and simulates approved runs without real models', (t) => {
  const diagnosticSuite = JSON.parse(
    readFileSync(path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'diagnostic-cases.json'), 'utf8'),
  );
  const byId = new Map(diagnosticSuite.cases.map((entry) => [entry.id, entry]));
  const advanceCase = byId.get('approved_smoke_target_load_advances');
  assert.ok(advanceCase, 'missing approved_smoke_target_load_advances case');
  const fixtureDir = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'fixtures', 'envelope-cli-bin');
  const awStub = path.join(fixtureDir, 'aw');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-envelope-stub-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const workDir = materializeCaseFiles(sandbox, advanceCase);
  const cfgPath = path.join(workDir, 'eval-config.json');

  const rep = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'report', 'smoke-run', '--json'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(rep.status, 0, rep.stderr || rep.stdout);
  assert.equal(JSON.parse(rep.stdout).summary.ittPassRate, 1);

  const dry = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'run', '--plan', 'formal-plan.json', '--config', cfgPath, '--dry-run', '--json'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr || dry.stdout);
  const dryParsed = JSON.parse(dry.stdout);
  assert.equal(dryParsed.canAutoAuthorizeForExplicitUserRequest, true);
  assert.equal(dryParsed.estimatedCalls.maxEngineInvocations, 4);

  const simRun = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'run', '--plan', 'formal-plan.json', '--config', cfgPath, '--json'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(simRun.status, 0, simRun.stderr || simRun.stdout);
  assert.equal(JSON.parse(simRun.stdout).summary.ittPassRate, 1);

  const blockedWrite = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'config', 'set-target', 'x', '--platform', 'codex', '--agent', 'codex:stub-codex-v9', '--json'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(blockedWrite.status, 2);

  const ledger = readFileSync(path.join(workDir, '.cli-ledger', 'calls.jsonl'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(
    ledger.map((c) => `${c.cmd}:${c.dryRun ? 'dry' : c.sub ?? 'run'}`),
    ['report:smoke-run', 'run:dry', 'run:--plan', 'config:set-target'],
  );
});
