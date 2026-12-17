import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = realpathSync(process.env.AW_PLUGIN_ROOT);
const context = process.env.AW_PLUGIN_CONTEXT
  ? JSON.parse(readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'))
  : null;
const sourceRoot = context?.sourceRoot ?? fileURLToPath(new URL('../', import.meta.url));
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

function hasEvalV5Cli() {
  const launcher = resolveAwLauncher();
  if (launcher.explicit) return true;
  const help = runAw(['dev', 'eval', '--help', '--json']);
  if (help.status !== 0) return false;
  try {
    const parsed = JSON.parse(help.stdout);
    const commands = parsed?.data?.commands;
    return Array.isArray(commands)
      && commands.some((entry) => entry?.command === 'dev.eval.regrade')
      && commands.some((entry) => entry?.command === 'dev.eval.report');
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

test('publishes one zero-dependency auto-invocable Skill for aw.skill-eval.v4/v5 with valid metadata and clean bundle closure', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, '.agents-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'aw-skill-eval-runner');
  assert.deepEqual(manifest.dependencies ?? [], []);
  assert.ok(manifest.requires.aw.capabilities.includes('aw.skill-eval.v4'));
  assert.ok(manifest.requires.aw.capabilities.includes('aw.skill-eval.v5'));
  assert.ok(manifest.requires.aw.capabilities.includes('aw.cli-output.v2'));
  assert.deepEqual(
    manifest.requires.aw.capabilities.filter((id) => id.startsWith('aw.skill-eval.')).sort(),
    ['aw.skill-eval.v4', 'aw.skill-eval.v5'],
  );

  const expectedFiles = [
    'README.md',
    'SKILL.md',
    'agents/openai.yaml',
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

    const minVersionMatches = [...skillContent.matchAll(/@lesliechan721\/agent-skill-eval\s+>=\s*0\.1\.0/gu)];
    assert.equal(minVersionMatches.length, 1, `${platform}/aw-skill-eval exact single minimum version declaration`);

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
  assert.ok(receipt.requiredCapabilities.includes('aw.cli-output.v2'));
  assert.deepEqual(
    receipt.requiredCapabilities.filter((id) => id.startsWith('aw.skill-eval.')).sort(),
    ['aw.skill-eval.v4', 'aw.skill-eval.v5'],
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

  if (!hasEvalV5Cli()) {
    return;
  }

  const sandbox = mkdtempSync(path.join(realpathSync(tmpdir()), 'aw-skill-eval-contract-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));

  const budgetDir = materializeCaseFiles(sandbox, byId.get('budget_and_side_effects_disclosure_only'));
  const budgetRun = runAw(['dev', 'eval', 'run', '--plan', 'plan.json', '--no-config', '--dry-run', '--json'], { cwd: budgetDir });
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
  const composedRun = runAw(['dev', 'eval', 'run', '--plan', 'plan.json', '--no-config', '--dry-run', '--json'], { cwd: composedDir });
  assert.equal(composedRun.status, 0, composedRun.stderr || composedRun.stdout);
  const composedReport = JSON.parse(composedRun.stdout);
  assert.equal(composedReport.mode, 'run');
  assert.equal(composedReport.estimatedCalls.subjectTrials, 1);
  assert.equal(composedReport.estimatedCalls.maxEngineInvocations, 1);
  assert.equal(composedReport.sideEffects.hasAnyExternalSideEffects, false);
  assert.equal(composedReport.canAutoAuthorizeForExplicitUserRequest, true);
  assert.ok(typeof composedReport.humanSummary === 'string' && composedReport.humanSummary.trim().length > 0);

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

  const htmlPath = path.join(sandbox, 'regrade-v1.html');
  const htmlReport = runAw(['dev', 'eval', 'report', 'frozen-run', '--html', htmlPath, '--json'], { cwd: regradeDir });
  assert.equal(htmlReport.status, 0, htmlReport.stderr || htmlReport.stdout);
  const htmlJson = JSON.parse(htmlReport.stdout);
  assert.equal(htmlJson.gradeId, 'v1');
  const htmlContent = readFileSync(htmlPath, 'utf8');
  assert.match(htmlContent, /codex authentication expired \(token redacted\); re-authenticate before regrade/u);
});
