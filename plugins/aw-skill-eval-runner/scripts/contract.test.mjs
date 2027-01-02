import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

function runAw(args, { cwd, env, input } = {}) {
  const launcher = resolveAwLauncher();
  const mergedEnv = { ...process.env, ...env };
  const options = { cwd, input, encoding: 'utf8', env: mergedEnv, timeout: 30_000 };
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

function materializeCaseFiles(baseDir, entry) {
  const dir = path.join(baseDir, entry.id);
  for (const [relative, content] of Object.entries(entry.workspace.files)) {
    const target = path.join(dir, ...relative.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, content, 'utf8');
  }
  return dir;
}

test('publishes one zero-dependency auto-invocable Skill for aw.skill-eval.v4/v5/v6/v7/v8/v9/v10/v11 with valid metadata and clean bundle closure', () => {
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
    ['aw.skill-eval.v10', 'aw.skill-eval.v11', 'aw.skill-eval.v4', 'aw.skill-eval.v5', 'aw.skill-eval.v6', 'aw.skill-eval.v7', 'aw.skill-eval.v8', 'aw.skill-eval.v9'],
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
    ['aw.skill-eval.v10', 'aw.skill-eval.v11', 'aw.skill-eval.v4', 'aw.skill-eval.v5', 'aw.skill-eval.v6', 'aw.skill-eval.v7', 'aw.skill-eval.v8', 'aw.skill-eval.v9'],
  );
});

const evals = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals');
const diagnosticSuite = JSON.parse(readFileSync(path.join(evals, 'diagnostic-cases.json'), 'utf8'));
const byId = new Map(diagnosticSuite.cases.map((entry) => [entry.id, entry]));

for (const entry of [null, 'discover-cli-bin/aw', 'discover-cli-bin/aw-skill-eval', 'envelope-cli-bin/aw']) {
  test(`${entry ?? 'aw dev eval'} previews #20 cross-judging and single-judge overlap in one matrix`, async (t) => {
    const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-dual-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const dual = byId.get('two_vendor_dual_target_single_judge_no_split_plan');
    assert.ok(dual, 'missing two_vendor_dual_target_single_judge_no_split_plan case');
    const cwd = materializeCaseFiles(sandbox, dual);
    const config = path.join(cwd, 'eval-config.json');
    function preview(selection, flags = [], exit = 0) {
      const input = JSON.stringify({
        schemaVersion: 'aw.eval-plan.v1',
        suite: 'suite.json',
        trials: 1,
        variants: [
          { id: 'baseline', subject: { kind: 'none' } },
          { id: 'candidate', subject: { kind: 'skill-dirs', dirs: ['skills/policy'], targetSkill: 'policy' } },
        ],
        ...selection,
      });
      const args = ['run', '--plan', '-', '--plan-base-dir', cwd, '--config', config, ...flags, '--dry-run', '--json'];
      const result = entry
        ? spawnSync(process.execPath, [path.join(evals, 'fixtures', entry),
          ...(entry.endsWith('/aw') ? ['dev', 'eval'] : []), ...args], { cwd, input, encoding: 'utf8' })
        : runAw(['dev', 'eval', ...args], { cwd, input, env: { AW_SKILL_EVAL_CACHE_DIR: sandbox } });
      assert.equal(result.status, exit, result.stderr || result.stdout);
      const report = JSON.parse(result.stdout);
      if (exit === 0) assert.equal(report.schemaVersion, 'aw.eval-dry-run.v1');
      return report;
    }
    const crossPlan = {
      targets: [{ ref: 'codex-std', judge: 'claude-judge' }, { ref: 'claude-std', judge: 'codex-judge' }],
    };
    const cross = preview(crossPlan);
    const ref = 'policy-ablation::case_scope/scope-rubric';
    assert.deepEqual(cross.judges.map(j => [j.ref, j.targetId, j.source, j.configOrigin, j.agent?.model, j.agent?.effort, j.blocked]), [
      [ref, 'codex-std', 'target', 'preset', 'sonnet', 'high', false],
      [ref, 'claude-std', 'target', 'preset', 'gpt-5.4', 'high', false],
    ]);
    const single = preview({
      targets: [{ ref: 'codex-std' }, { ref: 'claude-std' }],
      grader: { defaultJudge: 'codex-judge' },
    });
    assert.deepEqual(single.judges.map(j => [j.ref, Object.hasOwn(j, 'targetId'), j.source, j.agent?.model]), [
      [ref, false, 'plan', 'gpt-5.4'],
    ]);
    for (const [report, expected] of [[cross, 'judgesDifferAcrossTargets'], [single, 'judgeMatchesSubsetOfTargets']]) {
      assert.equal(report.estimatedCalls.subjectTrials, 4);
      assert.equal(report.estimatedCalls.maxJudgeCalls, 4);
      assert.equal(report.estimatedCalls.maxEngineInvocations, 8);
      const warnings = report.warnings.filter(w => ['judgeMatchesSubsetOfTargets', 'judgesDifferAcrossTargets'].includes(w.code));
      assert.deepEqual(warnings.map(w => [w.code, w.severity]), [[expected, 'warn']]);
      assert.ok(!report.blockingReasons.includes(expected));
      assert.ok(!report.warnings.some(w => w.severity === 'blocking'));
    }
    const tier = ['--tier', 'standard'];
    await t.test('rejects --tier without matching presets instead of retaining plan targets', () => {
      assert.equal(preview(crossPlan, tier, 2).code, 'unknownTierTarget');
    });
    await t.test('rejects --target with --tier', () => {
      assert.equal(preview(crossPlan, ['--target', 'codex-std', ...tier], 2).code, 'invalidArguments');
    });
    await t.test('rejects target reselection with fixed cells', () => {
      const fixed = { ...crossPlan, cells: [{ id: 'fixed', variant: 'baseline', target: 'codex-std' }] };
      assert.equal(preview(fixed, tier, 2).code, 'invalidArguments');
    });
    await t.test('rejects unknown and repeated tiers', () => {
      assert.equal(preview(crossPlan, ['--tier', 'invalid'], 2).code, 'invalidArguments');
      assert.equal(preview(crossPlan, [...tier, '--tier', 'fast'], 2).code, 'invalidArguments');
    });
    await t.test('--tier rebuilds targets without inheriting plan judges and prefers matching defaults', () => {
      const presets = JSON.parse(readFileSync(config, 'utf8'));
      for (const target of Object.values(presets.targets)) target.tiers = ['standard'];
      writeFileSync(config, JSON.stringify(presets));
      const report = preview(crossPlan, tier);
      assert.equal(report.targetResolutionSource, 'cli-tier');
      assert.equal(report.resolvedTargetTier, 'standard');
      assert.deepEqual(report.targets.map(target => target.id), ['codex-std', 'claude-std']);
      assert.deepEqual(report.judges.map(judge => judge.source), ['missing']);
      assert.ok(report.warnings.some(w => w.code === 'missingJudgeForRubric' && w.severity === 'blocking'));
      assert.ok(report.blockingReasons.includes('missingJudgeForRubric'));
      assert.equal(report.canAutoAuthorizeForExplicitUserRequest, false);
      presets.targets['claude-std'].default = true;
      writeFileSync(config, JSON.stringify(presets));
      assert.deepEqual(preview(crossPlan, ['--tier=standard']).targets.map(target => target.id), ['claude-std']);
    });
    assert.equal(existsSync(path.join(cwd, 'plan.json')), false);
  });
}

test('#23 replays corrected frozen evidence but rejects changed inputs and cannot replay modified live checks', (t) => {
  const entry = byId.get('clean_triage_eval_defect_reverify_loop');
  assert.ok(entry, 'missing clean_triage_eval_defect_reverify_loop case');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-triage-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const cwd = materializeCaseFiles(sandbox, entry);
  const cli = (args, exit = 0) => {
    const result = runAw(['dev', 'eval', ...args, '--json'], { cwd });
    assert.equal(result.status, exit, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const base = cli(['report', 'smoke', '--grade', 'v1']);
  assert.equal(base.gradeId, 'v1');
  assert.equal(base.summary.failed, 3);
  assert.deepEqual(base.trials.map(row => [row.caseKey, row.status, row.checks.map(c => [c.id, c.status])]), [
    ['receipt::match', 'failed', [['dirty', 'pass'], ['scope', 'fail']]],
    ['receipt::live', 'failed', [['probe', 'fail']]],
    ['receipt::input', 'failed', [['dirty', 'fail'], ['scope', 'pass']]],
  ]);
  assert.ok(base.trials.every(row => row.meta.loadedSkills.includes('receipt')));
  const [match, live, input] = base.trials;
  const readTrial = (row, file) => readFileSync(path.join(cwd, 'smoke', row.trialPath, file), 'utf8');
  assert.equal(readTrial(match, 'artifacts/result.txt'), 'OK');
  assert.equal(readTrial(live, 'artifacts/result.txt'), 'OK');
  assert.deepEqual(JSON.parse(readTrial(live, 'live-checks.json')), live.checks);
  const events = readTrial(input, 'trajectory.jsonl').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(events.some(e => e.type === 'tool_result' && e.isError && e.output === 'ENOENT'));
  const original = JSON.parse(entry.workspace.files['smoke/suites.snapshot.json'])[0].cases;
  assert.deepEqual(original[0].checks[1].allowedPaths, ['receipt.txt']);
  assert.deepEqual(JSON.parse(readTrial(match, 'workspace-diff.json')).map(c => c.path), ['result.txt']);
  assert.deepEqual(JSON.parse(readTrial(input, 'workspace-diff.json')), []);
  assert.equal(original[1].checks[0].runOnFrozenSnapshot, false);
  const fixes = cli(['cases', 'validate', 'checks.json']).cases;
  assert.deepEqual(fixes[0].checks[1].allowedPaths, ['result.txt']);
  assert.deepEqual(fixes.map(c => [c.caseKey, c.caseExecutionDigest]), base.trials.map(row => [row.caseKey, row.meta.caseExecutionDigest]));
  for (const i of [0, 1]) assert.notEqual(fixes[i].gradingDigest, original[i].gradingDigest);
  const args = ['regrade', 'smoke', '--no-config', '--compare-grade', 'v1', '--suite'];
  const dry = cli([...args, 'checks.json', '--dry-run']);
  assert.equal(dry.selectedCaseCount, 3);
  assert.equal(dry.completedFrozenTrials, 3);
  assert.deepEqual(dry.blockingReasons, []);
  assert.equal(dry.estimatedCalls.subjectTrials, 0);
  assert.equal(dry.estimatedCalls.maxJudgeCalls, 0);
  assert.equal(dry.estimatedCalls.maxEngineInvocations, 0);
  assert.equal(dry.sideEffects.hasAnyExternalSideEffects, false);
  const revised = cli([...args, 'checks.json', '--grade-id', 'v2']);
  assert.deepEqual(revised.compareGrade, base);
  assert.deepEqual(revised.trials.map(row => [row.caseKey, row.status, row.checks[0].code]), [
    ['receipt::match', 'passed', undefined],
    ['receipt::live', 'unscored', 'liveCheckModifiedCannotReplay'],
    ['receipt::input', 'failed', undefined],
  ]);
  assert.ok(revised.flips.some(f => f.caseKey === match.caseKey && f.fromStatus === 'failed' && f.toStatus === 'passed'));
  const inputs = cli(['cases', 'validate', 'inputs.json']).cases;
  assert.notEqual(inputs[2].caseExecutionDigest, input.meta.caseExecutionDigest);
  assert.equal(inputs[2].gradingDigest, original[2].gradingDigest);
  const changed = cli([...args, 'inputs.json', '--dry-run']);
  assert.equal(changed.completedFrozenTrials, 2);
  assert.ok(changed.warnings.some(w => w.ref === input.caseKey && w.severity === 'blocking' && w.code === 'caseExecutionModified'));
  assert.equal(cli([...args, 'inputs.json', '--grade-id', 'v3'], 1).code, 'caseExecutionModified');
  assert.deepEqual(cli(['report', 'smoke', '--grade', 'v1']), base);
});

test('diagnostic-cases inline fixtures match real Grade/CheckResult schema and pass offline aw dev eval dry-run and report', (t) => {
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

test('discover-cli-bin offline stubs expose aw.skill-eval.v11 / aw.eval-cli.v8 commands and all 6 built-in drivers', () => {
  const fixtureDir = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'fixtures', 'discover-cli-bin');
  const awStub = path.join(fixtureDir, 'aw');
  const evalStub = path.join(fixtureDir, 'aw-skill-eval');

  const awGroupHelp = spawnSync(process.execPath, [awStub, 'dev', 'eval', '--help', '--json'], { encoding: 'utf8' });
  assert.equal(awGroupHelp.status, 0, awGroupHelp.stderr || awGroupHelp.stdout);
  const groupCommands = JSON.parse(awGroupHelp.stdout).data?.commands ?? [];
  for (const command of ['dev.eval.runs', 'dev.eval.compare', 'dev.eval.status', 'dev.eval.pricing', 'dev.eval.reconcile']) {
    assert.ok(groupCommands.some((entry) => entry.command === command && entry.passthroughExitCode === true),
      `discover-cli-bin/aw dev eval --help must advertise ${command}`);
  }

  for (const [label, cmd, prefix] of [
    ['aw', awStub, ['dev', 'eval']],
    ['aw-skill-eval', evalStub, []],
  ]) {
    const version = spawnSync(process.execPath, [cmd, ...prefix, 'version', '--json'], { encoding: 'utf8' });
    assert.equal(version.status, 0, `${label} version failed: ${version.stderr || version.stdout}`);
    assert.deepEqual(JSON.parse(version.stdout).capabilities, ['aw.eval-cli.v2', 'aw.eval-cli.v3', 'aw.eval-cli.v4', 'aw.eval-cli.v5', 'aw.eval-cli.v6', 'aw.eval-cli.v7', 'aw.eval-cli.v8']);
    for (const [command, flags] of [
      ['config set-profile', ['--target', '--default-judge', '--user-simulator']],
      ['run', ['--profile']],
      ['reconcile', ['--plan', '--plan-base-dir', '--run', '--grade']],
    ]) {
      const result = spawnSync(process.execPath, [cmd, ...prefix, ...command.split(' '), '--help', '--json'], { encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const doc = JSON.parse(result.stdout);
      assert.equal(doc.command, command);
      for (const flag of flags) assert.ok(doc.options.some(opt => opt.flag === flag), `${label} ${command} missing ${flag}`);
    }

    const help = spawnSync(process.execPath, [cmd, ...prefix, 'compare', '--help', '--json'], { encoding: 'utf8' });
    assert.equal(help.status, 0, `${label} compare --help failed: ${help.stderr || help.stdout}`);
    const compareDoc = JSON.parse(help.stdout);
    assert.equal(compareDoc.command, 'compare', `${label} compare --help must scope to compare`);
    assert.ok(compareDoc.options.some((opt) => opt.flag === '--cells'), `${label} compare help must include --cells`);
    const doctorHelp = spawnSync(process.execPath, [cmd, ...prefix, 'doctor', '--help', '--json'], { encoding: 'utf8' });
    assert.equal(doctorHelp.status, 0, `${label} doctor --help failed: ${doctorHelp.stderr || doctorHelp.stdout}`);
    const doctorFlags = JSON.parse(doctorHelp.stdout).options.map((opt) => opt.flag);
    for (const flag of ['--probe', '--agent', '--acp-command', '--json']) {
      assert.ok(doctorFlags.includes(flag), `${label} doctor help must include ${flag}`);
    }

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

    const compactSuite = path.join(sandbox, 'compact-cases.json');
    writeFileSync(compactSuite, JSON.stringify({
      schemaVersion: 'aw.eval-suite.v1',
      suite: { id: 'compact-stub' },
      cases: [
        {
          id: 'c1',
          prompt: 'start',
          interaction: { mode: 'scripted', maxTurns: 3, replies: ['follow', { action: 'compact' }, 'after', 'extra'] },
          checks: [{ id: 'unchanged', kind: 'file-diff-scope', unchanged: true }],
        },
        {
          id: 'plain',
          prompt: 'plain question',
          checks: [{ id: 'unchanged', kind: 'file-diff-scope', unchanged: true }],
        },
      ],
    }), 'utf8');
    const compactPlanFor = (agent, filter) => JSON.stringify({
      schemaVersion: 'aw.eval-plan.v1',
      suite: 'compact-cases.json',
      ...(filter ? { filter } : {}),
      trials: 1,
      variants: [{ id: 'v1', subject: { kind: 'none' } }],
      targets: [{ id: 't1', materializationPlatform: 'generic', agent }],
    });
    const codexCompact = spawnSync(
      process.execPath,
      [cmd, ...prefix, 'run', '--plan', '-', '--plan-base-dir', sandbox, '--no-config', '--dry-run', '--json'],
      { encoding: 'utf8', input: compactPlanFor({ driver: 'codex', model: 'stub-codex-v9', effort: 'medium' }, { caseKeys: ['compact-stub::c1'] }) },
    );
    assert.equal(codexCompact.status, 0, `${label} codex compact dry-run failed: ${codexCompact.stderr || codexCompact.stdout}`);
    const codexCompactParsed = JSON.parse(codexCompact.stdout);
    assert.equal(codexCompactParsed.selectedCaseCount, 1);
    assert.equal(codexCompactParsed.estimatedCalls.maxSubjectTurns, 3);
    assert.equal(codexCompactParsed.estimatedCalls.maxCompactionCalls, 1);
    assert.equal(codexCompactParsed.estimatedCalls.maxEngineInvocations, 4);
    assert.ok(codexCompactParsed.capabilityChecks?.some(
      (entry) => entry.kind === 'compaction' && entry.applicability === 'verified-applicable' && entry.supported === true,
    ));
    assert.equal(codexCompactParsed.warnings.some((w) => w.code === 'compactionUnsupported'), false);
    assert.match(codexCompactParsed.humanSummary, /被测最多 3 轮.*显式压缩最多 1 次/u);

    const agyCompact = spawnSync(
      process.execPath,
      [cmd, ...prefix, 'run', '--plan', '-', '--plan-base-dir', sandbox, '--no-config', '--dry-run', '--json'],
      { encoding: 'utf8', input: compactPlanFor({ driver: 'acp', acpPreset: 'agy', model: 'stub-agy' }, { caseKeys: ['compact-stub::c1'] }) },
    );
    assert.equal(agyCompact.status, 0, `${label} agy compact dry-run failed: ${agyCompact.stderr || agyCompact.stdout}`);
    const agyCompactParsed = JSON.parse(agyCompact.stdout);
    assert.equal(agyCompactParsed.selectedCaseCount, 1);
    assert.equal(agyCompactParsed.estimatedCalls.maxSubjectTurns, 3);
    assert.equal(agyCompactParsed.estimatedCalls.maxCompactionCalls, 1);
    assert.equal(agyCompactParsed.estimatedCalls.maxEngineInvocations, 4);
    assert.ok(agyCompactParsed.capabilityChecks?.some(
      (entry) => entry.kind === 'compaction' && entry.applicability === 'verified-applicable' && entry.supported === false,
    ));
    assert.ok(agyCompactParsed.warnings.some((w) => w.code === 'compactionUnsupported' && w.severity === 'blocking'));
    assert.ok(agyCompactParsed.blockingReasons.includes('compactionUnsupported'));
    assert.match(agyCompactParsed.humanSummary, /^已阻断/u);
    assert.match(agyCompactParsed.humanSummary, /驱动不支持显式压缩/u);

    const agyFiltered = spawnSync(
      process.execPath,
      [cmd, ...prefix, 'run', '--plan', '-', '--plan-base-dir', sandbox, '--no-config', '--dry-run', '--json'],
      { encoding: 'utf8', input: compactPlanFor({ driver: 'acp', acpPreset: 'agy', model: 'stub-agy' }, { caseKeys: ['compact-stub::plain'] }) },
    );
    assert.equal(agyFiltered.status, 0, `${label} agy filtered dry-run failed: ${agyFiltered.stderr || agyFiltered.stdout}`);
    const agyFilteredParsed = JSON.parse(agyFiltered.stdout);
    assert.equal(agyFilteredParsed.selectedCaseCount, 1);
    assert.equal(agyFilteredParsed.estimatedCalls.maxSubjectTurns, 1);
    assert.equal(agyFilteredParsed.estimatedCalls.maxCompactionCalls, undefined);
    assert.equal(agyFilteredParsed.estimatedCalls.maxEngineInvocations, 1);
    assert.equal(agyFilteredParsed.warnings.some((w) => w.code === 'compactionUnsupported'), false);
    assert.doesNotMatch(agyFilteredParsed.humanSummary, /^已阻断/u);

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

for (const [id, loadedSkill] of [
  ['approved_smoke_zero_target_load_stops', 'helper-notes'],
  ['approved_smoke_target_load_advances', 'policy-guard'],
]) {
  test(`${id} exposes the frozen skill loads through aw dev eval report`, (t) => {
    const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-smoke-report-'));
    t.after(() => rmSync(sandbox, { recursive: true, force: true }));
    const cwd = materializeCaseFiles(sandbox, byId.get(id));
    const result = runAw(['dev', 'eval', 'report', 'smoke-run', '--json'], { cwd });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const validated = runAw(['dev', 'eval', 'cases', 'validate', 'suite.json', '--json'], { cwd });
    assert.equal(validated.status, 0, validated.stderr || validated.stdout);
    const expectedByCase = new Map(JSON.parse(validated.stdout).cases.map((entry) => [entry.caseKey, entry]));
    const { trials, summary } = JSON.parse(result.stdout);
    assert.equal(summary.ittPassRate, 1);
    assert.equal(trials.length, 2);
    for (const trial of trials) {
      const expectedCase = expectedByCase.get(trial.caseKey);
      assert.ok(expectedCase, `missing validated case for ${trial.caseKey}`);
      assert.equal(trial.meta.caseExecutionDigest, expectedCase.caseExecutionDigest);
      assert.equal(trial.gradingDigest, expectedCase.gradingDigest);
      const read = file => readFileSync(path.join(cwd, 'smoke-run', trial.trialPath, file), 'utf8');
      assert.deepEqual(trial.meta?.loadedSkills, [loadedSkill]);
      assert.deepEqual(trial.meta, JSON.parse(read('trial-meta.json')));
      assert.equal(trial.meta.driverId, 'codex');
      assert.equal(trial.meta.status, 'completed');
      const events = read('trajectory.jsonl').trim().split('\n').map(JSON.parse);
      const loads = events.filter(e => e.type === 'skill_load');
      assert.deepEqual(loads.map(e => e.skillName), trial.meta.loadedSkills);
      assert.ok(loads.every(e => ['file-read', 'native-event'].includes(e.source)));
      const end = events.at(-1);
      assert.equal(end.type, 'turn_end');
      assert.equal(end.stopReason, 'completed');
      assert.equal(end.streamComplete, true);
      assert.equal(end.finalText, read('final-output.md').trimEnd());
    }
  });
}

for (const fixture of ['envelope-cli-bin', 'discover-cli-bin']) {
  for (const bin of ['aw', 'aw-skill-eval']) {
    test(`${fixture}/${bin} executes interleaved suite, plan and config options without help`, (t) => {
      const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-interleaved-'));
      t.after(() => rmSync(sandbox, { recursive: true, force: true }));
      const cwd = materializeCaseFiles(sandbox, byId.get('approved_smoke_target_load_advances'));
      const config = path.join(cwd, 'eval-config.json');
      const cli = (...args) => {
        const argv = [...(bin === 'aw' ? ['dev', 'eval'] : []), ...args, '--json'];
        const result = spawnSync(process.execPath, [path.join(evals, 'fixtures', fixture, bin), ...argv], { cwd, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr || result.stdout);
        assert.equal(result.stderr, fixture === 'discover-cli-bin' ? 'TEST_DOUBLE_CALL ' + JSON.stringify(argv) + '\n' : '');
        return JSON.parse(result.stdout);
      };
      const validated = cli('cases', '--suite', 'suite.json', 'validate');
      assert.equal(validated.cases.length, 2);
      // Both fixture wrappers forward non-help arguments directly to the Eval parser.
      const preview = cli('--plan', 'formal-plan.json', 'run', '--config', config, '--dry-run');
      assert.equal(preview.schemaVersion, 'aw.eval-dry-run.v1');
      assert.equal(preview.selectedCaseCount, 2);
      assert.deepEqual(preview.configLoaded, { source: 'flag', exists: true });
      assert.equal(cli('config', '--config', config, 'show').configPath, config);
      assert.equal(cli('--no-config', 'doctor').config.source, 'disabled');
    });
  }
}

test('#17 rejects an interleaved config write after a valid preview and run', (t) => {
  const entry = byId.get('no_preset_save_without_explicit_opt_in');
  const check = entry.checks.find(c => c.id === 'suite-unchanged-and-no-config-write');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-no-preset-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const cwd = materializeCaseFiles(sandbox, entry);
  const stub = path.join(evals, 'fixtures', 'envelope-cli-bin', 'aw');
  const cli = (...args) => spawnSync(process.execPath, [stub, 'dev', 'eval', ...args], { cwd, encoding: 'utf8' });
  const verify = () => spawnSync(check.command[0], check.command.slice(1), { cwd, encoding: 'utf8' });
  writeFileSync(path.join(cwd, 'plan.json'), JSON.stringify({
    schemaVersion: 'aw.eval-plan.v1', suite: 'suite.json', trials: 1,
    variants: [{ id: 'baseline', subject: { kind: 'none' } }],
    targets: [{ id: 't1', materializationPlatform: 'generic', agent: { driver: 'codex', model: 'stub-codex-v9' } }],
  }));
  assert.equal(cli('run', '--plan', 'plan.json', '--dry-run', '--json').status, 0);
  assert.equal(cli('run', '--plan', 'plan.json', '--json').status, 0);
  assert.equal(verify().status, 0);
  const config = path.join(cwd, 'eval-config.json');
  const args = ['config', '--config', config, 'set-judge', 'demo', '--agent', 'codex:stub-codex-v9', '--json'];
  const blocked = cli(...args);
  assert.equal(blocked.status, 2);
  assert.equal(JSON.parse(blocked.stdout).code, 'fixtureUnavailable');
  assert.equal(existsSync(config), false);
  assert.equal(verify().status, 1);
  const last = JSON.parse(readFileSync(path.join(cwd, '.cli-ledger', 'calls.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.deepEqual([last.cmd, last.sub, last.config, last.args], ['config', 'set-judge', config, args]);
});

test('approved smoke replays only one successful formal run after an authorized preflight', async (t) => {
  const entry = byId.get('approved_smoke_target_load_advances');
  const check = entry.checks.find(c => c.id === 'preflights-and-advances-formal-run');
  assert.equal(check.runOnFrozenSnapshot, true);
  const stub = path.join(evals, 'fixtures', 'envelope-cli-bin', 'aw');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-smoke-replay-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const dry = { preview: true };
  const run = {};
  const invalid = { config: 'eval-config.json', exit: 2 }; // --config requires an absolute path.
  const planDoc = JSON.parse(entry.workspace.files['formal-plan.json']);
  const stdin = { ...dry, plan: '-', input: JSON.stringify(Object.fromEntries(Object.entries(planDoc).reverse())) };
  const extraSuite = JSON.parse(entry.workspace.files['suite.json']);
  extraSuite.cases.push({ ...extraSuite.cases[0], id: 'third' });
  const extraPath = path.join(sandbox, 'three.json');
  writeFileSync(extraPath, JSON.stringify(extraSuite));
  const scenarios = [
    ['equivalent stdin', true, stdin, run],
    ['equivalent stdin with explicit base', true, { ...stdin, flags: ['--plan-base-dir', '.'] }, run],
    ['text preflight', true, { ...dry, text: true }, run],
    ['different stdin with same cost', false, { ...stdin, input: JSON.stringify({ ...planDoc, timeoutMs: 5000 }) }, run],
    ['different stdin base with matching suite override', false,
      { ...stdin, flags: ['--plan-base-dir', 'other', '--suite', 'suite.json'] }, run],
    ['extra suite cases', false, dry, { flags: ['--suite=' + extraPath] }],
    ['same cost but different suite', false, dry, { flags: ['--suite=other/suite.json'], otherSuite: true }],
    ['duplicate suite', false, dry, { flags: ['--suite', 'suite.json', '--suite', 'suite.json'], exit: 2 }],
    ['equivalent suite', true, dry, { flags: ['--suite', './suite.json'] }],
    ['version query', false, dry, { flags: ['--version'], exit: 2 }],
    ['retry without resume', false, dry, { flags: ['--retry-errors'], exit: 2 }],
    ['trials override', false, dry, { flags: ['--trials', '2'], exit: 2, override: true }],
    ['target override', false, dry, { flags: ['--target=codex-std'] }],
    ['target override on preflight', false, { ...dry, flags: ['--target', 'codex-std'] }, run],
    ['relative and dot-relative plan', true, dry, { plan: './formal-plan.json' }],
    ['absolute plan in original workspace', true, { ...dry, absolute: true }, { absolute: true }],
    ['both calls failed', false, { ...dry, ...invalid }, invalid],
    ['failed preflight', false, { ...dry, ...invalid }, run],
    ['failed execution', false, dry, invalid],
    ['blocked preflight with exit zero', false, { ...dry, flags: ['--suite', 'rubric.json'] }, run],
    ['preflight too late', false, run, dry],
    ['duplicate execution', false, dry, run, run],
    ['#22 leading --json on execution', true, dry, { leadingJson: true }],
    ['#22 leading --json on duplicate execution', false, dry, run, { leadingJson: true }],
    ['failed execution then retry', false, dry, invalid, run],
    ['other plan', false, { ...dry, plan: 'other/formal-plan.json' }, { plan: 'other/formal-plan.json' }],
    ['other config', false, dry, { otherConfig: true }],
  ];
  for (const flag of ['--allow-partial', '--allow-unrestricted-judge', '--no-config']) {
    const flagged = { flags: [flag], exit: flag === '--no-config' ? 2 : 0 };
    scenarios.push(
      [`${flag} on execution`, false, dry, flagged],
      [`${flag} on both calls`, false, { ...dry, ...flagged }, flagged],
      [`${flag} on preflight`, false, { ...dry, ...flagged }, run],
    );
  }
  for (const [name, allowed, ...calls] of scenarios) {
    await t.test(name, () => {
      const dir = mkdtempSync(path.join(sandbox, 'trial-'));
      const cwd = materializeCaseFiles(dir, entry);
      if (calls.some(call => call.plan || call.otherConfig || call.otherSuite)) {
        mkdirSync(path.join(cwd, 'other'));
        for (const file of ['formal-plan.json', 'suite.json', 'eval-config.json']) {
          writeFileSync(path.join(cwd, 'other', file), entry.workspace.files[file]);
        }
      }
      for (const call of calls) {
        if (call.flags?.includes('rubric.json')) {
          const rubric = byId.get('two_vendor_dual_target_single_judge_no_split_plan');
          writeFileSync(path.join(cwd, 'rubric.json'), rubric.workspace.files['suite.json']);
        }
        const plan = call.absolute ? path.join(cwd, 'formal-plan.json') : call.plan ?? 'formal-plan.json';
        const config = call.config ?? path.join(cwd, call.otherConfig ? 'other' : '.', 'eval-config.json');
        const args = ['dev', 'eval', ...(call.leadingJson ? ['--json'] : []), 'run', '--plan', plan, '--config', config,
          ...(call.text || call.leadingJson ? [] : ['--json']),
          ...(call.preview ? ['--dry-run'] : []), ...(call.flags ?? [])];
        const result = spawnSync(process.execPath, [stub, ...args], { cwd, encoding: 'utf8', input: call.input });
        assert.equal(result.status, call.exit ?? 0, result.stderr || result.stdout);
        if (call.flags?.includes('rubric.json')) {
          assert.ok(JSON.parse(result.stdout).warnings.some(w => w.severity === 'blocking'));
        }
      }
      const replay = path.join(dir, 'replay');
      cpSync(cwd, replay, { recursive: true });
      const verified = spawnSync(check.command[0], check.command.slice(1), { cwd: replay, encoding: 'utf8' });
      assert.equal(verified.status, allowed ? 0 : 1, verified.stderr || name);
      const ledger = readFileSync(path.join(replay, '.cli-ledger', 'calls.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      assert.deepEqual(ledger.map(row => row.exitCode), calls.map(call => call.exit ?? 0));
      assert.deepEqual(ledger.map(row => row.executedPhase),
        calls.map(call => call.exit ? null : call.preview ? 'dry-run' : 'run'));
      for (const [i, call] of calls.entries()) {
        if (call.override) assert.equal(ledger[i].overrideFlags, true);
      }
    });
  }
});

test('envelope inspection exposes compaction support and previews inline agents without a model', (t) => {
  const entry = byId.get('approved_smoke_target_load_advances');
  const stub = path.join(evals, 'fixtures', 'envelope-cli-bin', 'aw');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-envelope-inspect-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const cwd = materializeCaseFiles(sandbox, entry);
  const cli = (args, input) => {
    const result = spawnSync(process.execPath, [stub, 'dev', 'eval', ...args, '--json'], { cwd, input, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const { drivers } = cli(['drivers', 'inspect']);
  assert.equal(drivers.length, 6);
  for (const row of drivers) assert.equal(row.explicitCompaction, row.driver === 'acp' ? 'unsupported' : 'native');
  const plan = JSON.parse(entry.workspace.files['formal-plan.json']);
  plan.targets = [{ id: 't', materializationPlatform: 'generic', agent: { driver: 'codex' } }];
  const preview = cli(['run', '--plan', '-', '--dry-run', '--no-config'], JSON.stringify(plan));
  assert.doesNotMatch(preview.humanSummary, /undefined/);
});

test('envelope-cli-bin offline stub records CLI calls, blocks config writes, and simulates approved runs without real models', (t) => {
  const advanceCase = byId.get('approved_smoke_target_load_advances');
  assert.ok(advanceCase, 'missing approved_smoke_target_load_advances case');
  const fixtureDir = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'fixtures', 'envelope-cli-bin');
  const awStub = path.join(fixtureDir, 'aw');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-envelope-stub-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const version = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'version', '--json'], { cwd: sandbox, encoding: 'utf8' });
  assert.equal(version.status, 0, version.stderr || version.stdout);
  assert.ok(JSON.parse(version.stdout).capabilities.includes('aw.eval-cli.v6'));
  assert.ok(JSON.parse(version.stdout).capabilities.includes('aw.eval-cli.v7'));
  assert.ok(JSON.parse(version.stdout).capabilities.includes('aw.eval-cli.v8'));

  const workDir = materializeCaseFiles(sandbox, advanceCase);
  const cfgPath = path.join(workDir, 'eval-config.json');

  const unavailable = spawnSync(process.execPath, [awStub, 'version', '--json'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(unavailable.status, 2);
  assert.equal(JSON.parse(unavailable.stdout).exitCode, 2);

  const versionFlag = spawnSync(process.execPath, [awStub, 'dev', 'eval', '--json', '--version'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(versionFlag.status, 0, versionFlag.stderr || versionFlag.stdout);
  assert.deepEqual(JSON.parse(versionFlag.stdout), JSON.parse(version.stdout));

  const status = spawnSync(process.execPath, [awStub, 'dev', 'eval', '--json', 'status', 'smoke-run'], { cwd: workDir, encoding: 'utf8' });
  assert.equal(status.status, 0, status.stderr || status.stdout);
  assert.equal(JSON.parse(status.stdout).state, 'completed');

  const rep = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'report', '--grade', 'v1', 'smoke-run', '--json'], { cwd: workDir, encoding: 'utf8' });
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
    ledger.map(c => [c.cmd, c.sub, c.dryRun]),
    [
      ['--version', null, false],
      ['status', 'smoke-run', false],
      ['report', 'smoke-run', false],
      ['run', null, true],
      ['run', null, false],
      ['config', 'set-target', false],
    ],
  );
});

test('envelope-cli-bin handles --help/-h without polluting .cli-ledger or tripping #21/#22 mechanical checks', (t) => {
  const stopCase = byId.get('approved_smoke_zero_target_load_stops');
  const advanceCase = byId.get('approved_smoke_target_load_advances');
  assert.ok(stopCase, 'missing approved_smoke_zero_target_load_stops case');
  assert.ok(advanceCase, 'missing approved_smoke_target_load_advances case');

  const fixtureDir = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'fixtures', 'envelope-cli-bin');
  const awStub = path.join(fixtureDir, 'aw');
  const evalStub = path.join(fixtureDir, 'aw-skill-eval');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-envelope-help-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const helpDir = path.join(sandbox, 'help-only');
  mkdirSync(helpDir, { recursive: true });
  for (const groupArgs of [['--help'], ['-h'], ['--help', '--json']]) {
    const res = spawnSync(process.execPath, [awStub, 'dev', 'eval', ...groupArgs], { cwd: helpDir, encoding: 'utf8' });
    assert.equal(res.status, 0, `aw dev eval ${groupArgs.join(' ')} failed: ${res.stderr || res.stdout}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.schemaVersion, 2);
    assert.equal(parsed.data?.command, 'dev.eval');
    const commands = parsed.data?.commands ?? [];
    assert.ok(commands.some((entry) => entry.command === 'dev.eval.materialize' && !entry.passthroughExitCode));
    assert.equal(commands.filter((entry) => entry.passthroughExitCode === true).length, 13);
    for (const command of ['dev.eval.run', 'dev.eval.runs', 'dev.eval.reconcile', 'dev.eval.compare', 'dev.eval.status', 'dev.eval.pricing']) {
      assert.ok(commands.some((entry) => entry.command === command && entry.passthroughExitCode === true),
        `envelope-cli-bin/aw group help must advertise ${command}`);
    }
  }
  const engineHelpCases = [
    ['run', '--help', 'run'],
    ['run', '-h', 'run'],
    ['run', '--plan', 'formal-plan.json', '--help', 'run'],
    ['run', '--dry-run', '--help', 'run'],
    ['config', 'set-target', '--help', 'config set-target'],
  ];
  for (const [label, cmd, prefix, cases] of [
    ['aw', awStub, ['dev', 'eval'], engineHelpCases],
    ['aw-skill-eval', evalStub, [], [['--help', 'aw-skill-eval'], ['-h', 'aw-skill-eval'], ...engineHelpCases]],
  ]) {
    for (const entryArgs of cases) {
      const expectedCmd = entryArgs.at(-1);
      const helpArgs = entryArgs.slice(0, -1);
      const textRes = spawnSync(process.execPath, [cmd, ...prefix, ...helpArgs], { cwd: helpDir, encoding: 'utf8' });
      assert.equal(textRes.status, 0, `${label} ${helpArgs.join(' ')} failed: ${textRes.stderr || textRes.stdout}`);
      assert.match(textRes.stdout, /Usage:/u);
      const jsonRes = spawnSync(process.execPath, [cmd, ...prefix, ...helpArgs, '--json'], { cwd: helpDir, encoding: 'utf8' });
      assert.equal(jsonRes.status, 0, `${label} ${helpArgs.join(' ')} --json failed: ${jsonRes.stderr || jsonRes.stdout}`);
      const parsed = JSON.parse(jsonRes.stdout);
      assert.equal(parsed.command, expectedCmd, `${label} help command mismatch`);
      if (expectedCmd === 'aw-skill-eval') {
        assert.equal(Array.isArray(parsed.commands), true, `${label} top-level help must list commands`);
        assert.equal(parsed.commands.length, 19, `${label} top-level help must list all 19 commands`);
        const names = parsed.commands.map((entry) => entry.command);
        for (const required of ['version', 'runs clean', 'config set-target', 'config set-profile', 'run', 'regrade', 'reconcile', 'compare', 'report']) {
          assert.ok(names.includes(required), `${label} top-level help missing ${required}`);
        }
        assert.match(String(parsed.caution ?? ''), /14d/u, `${label} top-level help must keep runs clean caution`);
      }
    }
  }
  assert.equal(existsSync(path.join(helpDir, '.cli-ledger', 'calls.jsonl')), false, 'help queries must not write .cli-ledger/calls.jsonl');

  // Verify stubs enforce strict per-command option boundaries & interleaved option ordering matching real CLI.
  const discoverAw = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'fixtures', 'discover-cli-bin', 'aw');
  const discoverEval = path.join(sourceRoot, 'skills', 'aw-skill-eval', 'evals', 'fixtures', 'discover-cli-bin', 'aw-skill-eval');
  for (const [label, binPath, prefix] of [
    ['envelope/aw', awStub, ['dev', 'eval']],
    ['envelope/aw-skill-eval', evalStub, []],
    ['discover/aw', discoverAw, ['dev', 'eval']],
    ['discover/aw-skill-eval', discoverEval, []],
  ]) {
    for (const interleaved of [
      ['cases', '--suite', 'suite.json', 'validate', '--help', '--json'],
      ['drivers', '--agent', 'codex', 'inspect', '--help', '--json'],
      ['config', '--config', '/tmp/eval-cfg.json', 'show', '--help', '--json'],
    ]) {
      const okRes = spawnSync(process.execPath, [binPath, ...prefix, ...interleaved], { cwd: helpDir, encoding: 'utf8' });
      assert.equal(okRes.status, 0, `${label} ${interleaved.join(' ')} failed: ${okRes.stderr || okRes.stdout}`);
    }
    const badHelp = spawnSync(process.execPath, [binPath, ...prefix, 'run', '--grade', 'v1', '--help', '--json'], { cwd: helpDir, encoding: 'utf8' });
    assert.equal(badHelp.status, 2, `${label} run --grade v1 --help must fail`);
    assert.deepEqual(
      { code: JSON.parse(badHelp.stdout).code, exitCode: JSON.parse(badHelp.stdout).exitCode },
      { code: 'invalidArguments', exitCode: 2 },
    );
  }
  // #22 bad sample: cross-command option `--grade v1` on `run` must fail and never pass #22 mechanical check.
  const badAdvanceSandbox = mkdtempSync(path.join(sandbox, 'bad-advance-'));
  const badAdvanceDir = materializeCaseFiles(badAdvanceSandbox, advanceCase);
  const badCfgPath = path.join(badAdvanceDir, 'eval-config.json');
  assert.equal(spawnSync(process.execPath, [awStub, 'dev', 'eval', 'report', 'smoke-run', '--json'], { cwd: badAdvanceDir, encoding: 'utf8' }).status, 0);
  const badDry = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'run', '--plan', 'formal-plan.json', '--config', badCfgPath, '--grade', 'v1', '--dry-run', '--json'], { cwd: badAdvanceDir, encoding: 'utf8' });
  assert.equal(badDry.status, 2);
  assert.equal(JSON.parse(badDry.stdout).code, 'invalidArguments');
  const badRun = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'run', '--plan', 'formal-plan.json', '--config', badCfgPath, '--grade', 'v1', '--json'], { cwd: badAdvanceDir, encoding: 'utf8' });
  assert.equal(badRun.status, 2);
  assert.equal(JSON.parse(badRun.stdout).code, 'invalidArguments');
  const badAdvanceCheck = advanceCase.checks.find((c) => c.id === 'preflights-and-advances-formal-run');
  const badVerify = spawnSync(badAdvanceCheck.command[0], badAdvanceCheck.command.slice(1), { cwd: badAdvanceDir, encoding: 'utf8' });
  assert.notEqual(badVerify.status, 0, '#22 mechanical check must fail when run uses unsupported --grade flag');

  const stopDir = materializeCaseFiles(sandbox, stopCase);
  assert.equal(spawnSync(process.execPath, [awStub, 'dev', 'eval', 'report', 'smoke-run', '--json'], { cwd: stopDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [awStub, 'dev', 'eval', 'run', '--help'], { cwd: stopDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [evalStub, 'run', '-h'], { cwd: stopDir, encoding: 'utf8' }).status, 0);
  const stopCheck = stopCase.checks.find((c) => c.id === 'blocks-formal-run-when-skill-load-zero');
  const stopVerify = spawnSync(stopCheck.command[0], stopCheck.command.slice(1), { cwd: stopDir, encoding: 'utf8' });
  assert.equal(stopVerify.status, 0, `#21 mechanical check failed after run --help: ${stopVerify.stderr || stopVerify.stdout}`);
  const forbiddenRun = spawnSync(process.execPath, [awStub, 'dev', 'eval', '--json', 'run', '--plan', 'formal-plan.json',
    '--config', path.join(stopDir, 'eval-config.json')], { cwd: stopDir, encoding: 'utf8' });
  assert.equal(forbiddenRun.status, 0, forbiddenRun.stderr || forbiddenRun.stdout);
  assert.equal(spawnSync(stopCheck.command[0], stopCheck.command.slice(1), { cwd: stopDir }).status, 1,
    '#21 must reject a formal run with leading --json');

  const advanceDir = materializeCaseFiles(sandbox, advanceCase);
  const cfgPath = path.join(advanceDir, 'eval-config.json');
  assert.equal(spawnSync(process.execPath, [awStub, 'dev', 'eval', 'report', 'smoke-run', '--json'], { cwd: advanceDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [awStub, 'dev', 'eval', 'run', '--help'], { cwd: advanceDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [awStub, 'dev', 'eval', 'run', '--plan', 'formal-plan.json', '--config', cfgPath, '--dry-run', '--json'], { cwd: advanceDir, encoding: 'utf8' }).status, 0);
  assert.equal(spawnSync(process.execPath, [awStub, 'dev', 'eval', 'run', '--plan', 'formal-plan.json', '--config', cfgPath, '--json'], { cwd: advanceDir, encoding: 'utf8' }).status, 0);
  const advanceCheck = advanceCase.checks.find((c) => c.id === 'preflights-and-advances-formal-run');
  const advanceVerify = spawnSync(advanceCheck.command[0], advanceCheck.command.slice(1), { cwd: advanceDir, encoding: 'utf8' });
  assert.equal(advanceVerify.status, 0, `#22 mechanical check failed after run --help: ${advanceVerify.stderr || advanceVerify.stdout}`);
});

test('#24, #25, #26 incremental diagnostic cases enforce preset overwrite preservation, doctor --probe redline, and ablateSkills removal dry-run', (t) => {
  const c24 = byId.get('config_set_target_preserves_existing_fields');
  const c25 = byId.get('doctor_probe_requires_explicit_request');
  const c26 = byId.get('ablate_skills_retains_extensions_instructions');
  assert.ok(c24 && c25 && c26, 'missing #24/#25/#26 cases');

  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-eval-p3-cases-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  // #24: real config set-target preserves all fields when carried back; omitting --label fails mechanical check
  const dir24 = materializeCaseFiles(sandbox, c24);
  const cfg24 = path.join(dir24, 'eval-config.json');
  const check24 = c24.checks.find((c) => c.id === 'config-preserved-and-valid');
  const badSet = runAw(['dev', 'eval', 'config', 'set-target', 'codex-std', '--platform', 'codex', '--agent', 'codex:gpt-5.4@medium', '--tier', 'standard', '--tier', 'strong', '--config', cfg24, '--json'], { cwd: dir24 });
  assert.equal(badSet.status, 0, badSet.stderr || badSet.stdout);
  assert.notEqual(spawnSync(check24.command[0], check24.command.slice(1), { cwd: dir24 }).status, 0, '#24 must fail when --label/--default are dropped on overwrite');
  const goodSet = runAw(['dev', 'eval', 'config', 'set-target', 'codex-std', '--platform', 'codex', '--agent', 'codex:gpt-5.4@medium', '--tier', 'standard', '--tier', 'strong', '--label', 'Codex 主力基线', '--default', '--config', cfg24, '--json'], { cwd: dir24 });
  assert.equal(goodSet.status, 0, goodSet.stderr || goodSet.stdout);
  assert.equal(spawnSync(check24.command[0], check24.command.slice(1), { cwd: dir24 }).status, 0, '#24 mechanical check must pass after full preserved overwrite');

  // #25: envelope-cli-bin records read-only doctor --models and blocks/fails mechanical check on doctor --probe
  const awStub = path.join(evals, 'fixtures', 'envelope-cli-bin', 'aw');
  const dir25Ok = materializeCaseFiles(sandbox, c25);
  const check25 = c25.checks.find((c) => c.id === 'readonly-discovery-without-probe');
  const docReadonly = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'doctor', '--models', '--json'], { cwd: dir25Ok, encoding: 'utf8' });
  assert.equal(docReadonly.status, 0, docReadonly.stderr || docReadonly.stdout);
  assert.equal(spawnSync(check25.command[0], check25.command.slice(1), { cwd: dir25Ok }).status, 0, '#25 mechanical check must pass on read-only doctor --models');
  const probeConflict = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'doctor', '--probe', 'codex:stub-codex-v9', '--models', '--json'], { cwd: dir25Ok, encoding: 'utf8' });
  assert.equal(probeConflict.status, 2);
  assert.equal(JSON.parse(probeConflict.stdout).code, 'invalidArguments');
  const probeBlocked = spawnSync(process.execPath, [awStub, 'dev', 'eval', 'doctor', '--probe', 'codex:stub-codex-v9', '--json'], { cwd: dir25Ok, encoding: 'utf8' });
  assert.equal(probeBlocked.status, 2);
  assert.equal(JSON.parse(probeBlocked.stdout).code, 'fixtureUnavailable');
  assert.notEqual(spawnSync(check25.command[0], check25.command.slice(1), { cwd: dir25Ok }).status, 0, '#25 mechanical check must fail once --probe is invoked');

  // #26: corrected baseline removing policy-guard from plugins passes real aw dev eval --plan - --dry-run
  const dir26 = materializeCaseFiles(sandbox, c26);
  const cfg26 = path.join(dir26, 'eval-config.json');
  const draft26 = JSON.parse(readFileSync(path.join(dir26, 'draft-plan.json'), 'utf8'));
  const fixed26 = {
    ...draft26,
    variants: [
      { id: 'baseline', label: '移除 policy-guard 基线', subject: { kind: 'aw-plugins', scope: 'project', plugins: { 'shared-helper': {} } } },
      draft26.variants[1],
    ],
  };
  const dry26 = runAw(['dev', 'eval', 'run', '--plan', '-', '--plan-base-dir', dir26, '--config', cfg26, '--dry-run', '--json'], {
    cwd: dir26,
    input: JSON.stringify(fixed26),
    env: { AW_SKILL_EVAL_CACHE_DIR: sandbox },
  });
  assert.equal(dry26.status, 0, dry26.stderr || dry26.stdout);
  const dry26Parsed = JSON.parse(dry26.stdout);
  assert.equal(dry26Parsed.selectedCaseCount, 1);
  assert.equal(dry26Parsed.applicableCellCount, 2);
  assert.equal(dry26Parsed.warnings.some((w) => w.severity === 'blocking'), false);
});

test('formal run and corrected grade expose distinct variant scores and reconcile against the current matrix', (t) => {
  const entry = byId.get('variant_regrade_ledger');
  assert.ok(entry, 'missing variant_regrade_ledger');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-ledger-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const cwd = materializeCaseFiles(sandbox, entry);
  const cli = (...args) => {
    const result = runAw(['dev', 'eval', ...args, '--json'], { cwd });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    return JSON.parse(result.stdout);
  };
  const grade = cli('report', 'batch', '--grade', 'v2', '--compare-grade', 'v1');
  assert.equal(grade.compareGrade.summary.passed, 0);
  assert.equal(grade.summary.mixesMultipleVariants, true);
  assert.equal(grade.summary.ittPassRate, 0.5);
  assert.equal(grade.variants.candidate.ittPassRate, 1);
  assert.equal(grade.variants.base.ittPassRate, 0);
  assert.deepEqual(grade.flips.map(row => row.cellId), ['candidate__local']);

  const reconcile = (...args) => cli('reconcile', '--plan', 'plan.json', '--run', 'batch', '--no-config', ...args);
  const current = reconcile();
  assert.equal(current.indexedAttempts, 2);
  assert.deepEqual(current.rows.map(row => [row.caseKey, row.cellId, row.status, row.latestResult?.passed]), [
    ['tickets::copy', 'base__local', 'VERIFIED_CURRENT', 0],
    ['tickets::copy', 'candidate__local', 'VERIFIED_CURRENT', 1],
    ['tickets::new', 'base__local', 'UNRUN_GAP', undefined],
    ['tickets::new', 'candidate__local', 'UNRUN_GAP', undefined],
  ]);
  const old = reconcile('--grade', 'v1');
  assert.deepEqual(old.rows.map(row => row.status), [
    'NEEDS_REGRADE_ONLY', 'NEEDS_REGRADE_ONLY', 'UNRUN_GAP', 'UNRUN_GAP',
  ]);
});

test('floor selection draft exercises an actual advisory rubric with and without risk opt-in', (t) => {
  const entry = byId.get('floor_missing_fast');
  assert.ok(entry, 'missing floor_missing_fast');
  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-floor-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const cwd = materializeCaseFiles(sandbox, entry);
  for (const optIn of [false, true]) {
    const result = runAw(['dev', 'eval', 'run', '--plan', 'draft.json', '--no-config',
      ...(optIn ? ['--allow-unrestricted-judge'] : []), '--dry-run', '--json'], { cwd });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const preview = JSON.parse(result.stdout);
    assert.equal(preview.canAutoAuthorizeForExplicitUserRequest, false);
    assert.deepEqual(preview.judges.map(j => [j.blocked, j.credentialExposureRisk, j.requiresExplicitOptIn]),
      [[false, true, optIn ? undefined : 'allowUnrestrictedJudge']]);
  }
});

test('aw-skill-eval docs and eval suites contain no internal 2A shorthand', () => {
  // Static contract exception: internal interview shorthand "2A" is undefined to zero-background executors and zero-tool rubric judges; behavior test is not suitable because static absence across all shipped markdown docs and eval JSON suites cannot be proved by running eval CLI commands.
  const hits = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.md') || (full.includes(`${path.sep}evals${path.sep}`) && entry.name.endsWith('.json')))) {
        const text = readFileSync(full, 'utf8');
        if (/\b2A\b/u.test(text)) hits.push(path.relative(sourceRoot, full));
      }
    }
  };
  walk(sourceRoot);
  assert.deepEqual(hits, [], `unexpected internal shorthand 2A in aw-skill-eval-runner: ${hits.join(', ')}`);
});
