import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = realpathSync(process.env.AW_PLUGIN_ROOT);
const windows = process.platform === 'win32';

function runtimeSkillsRoot(platform) {
  const override = path.join(root, platform, 'skills');
  return existsSync(override) ? override : path.join(root, 'skills');
}

function runtimeSkill(platform, name) {
  return path.join(runtimeSkillsRoot(platform), name);
}

function runAw(args, env) {
  // Windows npm/CI launchers need cmd; only fixed tokens enter its command text.
  return windows
    ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', `aw ${args.join(' ')}`], {
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      env: { ...process.env, ...env },
    })
    : spawnSync('aw', args, { encoding: 'utf8', env: { ...process.env, ...env } });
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
    assert.match(skillContent, /aw dev eval cases validate/u, `${platform}/aw-skill-eval uses aw dev eval`);
    assert.match(skillContent, /humanSummary/u, `${platform}/aw-skill-eval consumes humanSummary`);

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

  const validateResult = runAw(
    [
      'dev', 'skill', 'validate', windows ? '"%AW_TEST_SKILL_ROOT%"' : skillRoot,
      '--frontmatter-profile', 'portable-agent-skills',
      '--codex-metadata', 'required',
      '--json',
    ],
    { AW_TEST_SKILL_ROOT: skillRoot },
  );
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
