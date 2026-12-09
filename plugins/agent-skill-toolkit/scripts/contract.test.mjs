import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// The macOS test harness may expose /var, an alias of /private/var. The tool
// deliberately rejects symlink target chains, so validate the real bundle root.
const root = realpathSync(process.env.AW_PLUGIN_ROOT);
const testContext = process.env.AW_PLUGIN_CONTEXT
  ? JSON.parse(readFileSync(process.env.AW_PLUGIN_CONTEXT, 'utf8'))
  : undefined;
const sourceRoot = testContext?.sourceRoot ? realpathSync(testContext.sourceRoot) : undefined;
const windows = process.platform === 'win32';
const modelCallableSkills = [
  'agent-skill',
];
const manualSkills = [
  'reflect-agent-skill',
];
const skills = [
  ...modelCallableSkills,
  ...manualSkills,
];

function runtimeSkillsRoot(platform) {
  const override = path.join(root, platform, 'skills');
  return existsSync(override) ? override : path.join(root, 'skills');
}

function runtimeSkill(platform, name) {
  return path.join(runtimeSkillsRoot(platform), name);
}

test('publishes one model-callable Skill and one manual Skill with valid public metadata', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, '.agents-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.name, 'agent-skill-toolkit');
  assert.deepEqual(manifest.dependencies, ['agent-content-toolkit']);
  assert.ok(!manifest.dependencies.includes('dev-workflow'));
  assert.ok(!(manifest.requires?.aw?.capabilities ?? []).includes('aw.review-publication.v1'));
  for (const platform of ['codex', 'claude']) {
    assert.deepEqual(readdirSync(runtimeSkillsRoot(platform)).sort(), [...skills].sort());
    for (const skill of modelCallableSkills) {
      const frontmatter = readFileSync(path.join(runtimeSkill(platform, skill), 'SKILL.md'), 'utf8')
        .split(/^---\s*$/mu)[1].split(/\r?\n/u).map(line => line.trim());
      assert.equal(frontmatter.includes('disable-model-invocation: true'), false, `${platform}/${skill}`);
      assert.equal(frontmatter.includes('user-invocable: false'), false, `${platform}/${skill}`);
    }
    for (const skill of manualSkills) {
      const frontmatter = readFileSync(path.join(runtimeSkill(platform, skill), 'SKILL.md'), 'utf8')
        .split(/^---\s*$/mu)[1].split(/\r?\n/u).map(line => line.trim());
      assert.equal(frontmatter.includes('user-invocable: true'), true, `${platform}/${skill}`);
      assert.equal(frontmatter.includes('disable-model-invocation: true'), true, `${platform}/${skill}`);
    }
  }

  for (const skill of skills) {
    const skillRoot = runtimeSkill('codex', skill);
    const manual = manualSkills.includes(skill);
    const policyLines = readFileSync(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8')
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('allow_implicit_invocation:'));
    assert.deepEqual(policyLines, [`allow_implicit_invocation: ${manual ? 'false' : 'true'}`], skill);

    const frontmatterProfile = manual ? 'claude-current' : 'portable-agent-skills';
    const args = [
      'dev', 'skill', 'validate', windows ? '"%AW_TEST_SKILL_ROOT%"' : skillRoot,
      '--frontmatter-profile', frontmatterProfile,
      '--codex-metadata', 'required',
      '--json',
    ];
    // Windows npm/CI launchers need cmd; only fixed tokens enter its command text.
    const result = windows
      ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', `aw ${args.join(' ')}`], {
        encoding: 'utf8', windowsVerbatimArguments: true,
        env: { ...process.env, AW_TEST_SKILL_ROOT: skillRoot },
      })
      : spawnSync('aw', args, { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    assert.equal(JSON.parse(result.stdout).status, 'success');
  }
});

test('materializes co-located references and independent tools on both platforms', () => {
  const targets = [
    ['agent-skill', 'references/design-and-validation.md'],
    ['agent-skill', 'references/skill-invocation.md'],
    ['agent-skill', 'references/skill-composition.md'],
    ['agent-skill', 'references/skill-format.md'],
    ['agent-skill', 'references/trigger-development.md'],
    ['agent-skill', 'references/script-authoring.md'],
    ['agent-skill', 'references/eval-design.md'],
    ['agent-skill', 'references/ablation-acceptance.md'],
    ['agent-skill', 'scripts/init-skill.mjs'],
    ['agent-skill', 'scripts/check-skill.mjs'],
    ['agent-skill', 'assets/tooling-NOTICE.txt'],
    ['reflect-agent-skill', 'README.md'],
    ['reflect-agent-skill', 'LICENSE.pstack.txt'],
    ['reflect-agent-skill', 'references/feedback-backlog.md'],
  ];
  const canonicalBacklogSource = sourceRoot
    ? path.resolve(sourceRoot, '../dev-workflow/shared/references/feedback-backlog.md')
    : undefined;
  if (sourceRoot) {
    assert.equal(
      existsSync(path.join(sourceRoot, 'skills/reflect-agent-skill/references/feedback-backlog.md')),
      false,
      'source tree must not retain duplicate reflect-agent-skill/references/feedback-backlog.md',
    );
    assert.equal(existsSync(canonicalBacklogSource), true, 'missing dev-workflow canonical feedback-backlog.md');
  }
  const expectedBacklog = canonicalBacklogSource ? readFileSync(canonicalBacklogSource) : undefined;
  for (const platform of ['codex', 'claude']) {
    for (const [skill, relative] of targets) {
      const file = path.join(runtimeSkill(platform, skill), relative);
      assert.equal(statSync(file).isFile(), true, `${platform}/${skill}/${relative}`);
      if (relative.startsWith('scripts/')) {
        const result = spawnSync(process.execPath, [file, '--help'], { encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr || result.stdout);
      }
    }
    if (expectedBacklog) {
      const builtBacklog = readFileSync(path.join(runtimeSkill(platform, 'reflect-agent-skill'), 'references/feedback-backlog.md'));
      assert.deepEqual(builtBacklog, expectedBacklog, `${platform} reflect-agent-skill backlog protocol diverged from dev-workflow`);
    }
    for (const retired of ['author-agent-skill', 'review-agent-skill', 'simplify-agent-skill']) {
      assert.equal(existsSync(runtimeSkill(platform, retired)), false, `${platform}/${retired}`);
    }
    const checker = path.join(runtimeSkill(platform, 'agent-skill'), 'scripts/check-skill.mjs');
    for (const skill of skills) {
      const result = spawnSync(process.execPath, [checker, runtimeSkill(platform, skill), '--format', 'json'], {
        encoding: 'utf8',
      });
      assert.equal(result.status, 0, result.stderr || result.stdout);
      const receipt = JSON.parse(result.stdout);
      assert.equal(receipt.ok, true, JSON.stringify(receipt));
      assert.equal(receipt.complete, true, JSON.stringify(receipt));
    }
  }
  const genericBacklog = path.join(runtimeSkill('generic', 'reflect-agent-skill'), 'references/feedback-backlog.md');
  assert.equal(statSync(genericBacklog).isFile(), true, 'generic/reflect-agent-skill/references/feedback-backlog.md');
  if (expectedBacklog) {
    assert.deepEqual(readFileSync(genericBacklog), expectedBacklog, 'generic reflect-agent-skill backlog protocol diverged from dev-workflow');
  }
});
