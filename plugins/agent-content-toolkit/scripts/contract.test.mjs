import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = realpathSync(process.env.AW_PLUGIN_ROOT);
const sourceRoot = process.env.AW_PLUGIN_SOURCE_ROOT
  ? realpathSync(process.env.AW_PLUGIN_SOURCE_ROOT)
  : undefined;
const windows = process.platform === 'win32';
const modelCallableSkills = ['agent-content'];
const manualSkills = ['audit-agent-content'];
const skills = [...modelCallableSkills, ...manualSkills];

function runtimeSkillsRoot(platform) {
  const override = path.join(root, platform, 'skills');
  return existsSync(override) ? override : path.join(root, 'skills');
}

function runtimeSkill(platform, name) {
  return path.join(runtimeSkillsRoot(platform), name);
}

test('publishes one model-callable Skill and one manual Skill with zero dependencies and valid metadata', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, '.agents-plugin', 'plugin.json'), 'utf8'));
  const sourceManifest = sourceRoot
    ? JSON.parse(readFileSync(path.join(sourceRoot, '.agents-plugin', 'plugin.json'), 'utf8'))
    : manifest;
  assert.equal(manifest.name, 'agent-content-toolkit');
  assert.deepEqual(manifest.dependencies ?? [], []);
  assert.deepEqual(sourceManifest.dependencies ?? [], []);
  assert.deepEqual(sourceManifest.buildConfig.runtimeExports, [
    {
      name: 'ablation-protocol',
      source: './shared/references/ablation-protocol.md',
      requires: { aw: { capabilities: [] } },
    },
  ]);

  for (const platform of ['codex', 'claude', 'generic']) {
    assert.deepEqual(readdirSync(runtimeSkillsRoot(platform)).sort(), [...skills].sort(), platform);
    for (const skill of modelCallableSkills) {
      const frontmatter = readFileSync(path.join(runtimeSkill(platform, skill), 'SKILL.md'), 'utf8')
        .split(/^---\s*$/mu)[1].split(/\r?\n/u).map((line) => line.trim());
      assert.equal(frontmatter.includes('disable-model-invocation: true'), false, `${platform}/${skill}`);
      assert.equal(frontmatter.includes('user-invocable: false'), false, `${platform}/${skill}`);
    }
    for (const skill of manualSkills) {
      const frontmatter = readFileSync(path.join(runtimeSkill(platform, skill), 'SKILL.md'), 'utf8')
        .split(/^---\s*$/mu)[1].split(/\r?\n/u).map((line) => line.trim());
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

    assert.equal(
      existsSync(path.join(runtimeSkill('generic', skill), 'agents')),
      false,
      `generic/${skill} must exclude agents/`,
    );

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

test('materializes single-source ablation-protocol.md across codex, claude and generic without source duplicates', () => {
  const canonicalProtocol = sourceRoot
    ? path.join(sourceRoot, 'shared/references/ablation-protocol.md')
    : undefined;
  if (sourceRoot) {
    assert.equal(
      existsSync(path.join(sourceRoot, 'skills/audit-agent-content/references/ablation-protocol.md')),
      false,
      'source tree must not retain duplicate audit-agent-content/references/ablation-protocol.md',
    );
    assert.equal(statSync(canonicalProtocol).isFile(), true, 'missing canonical shared/references/ablation-protocol.md');
  }
  const expectedProtocol = canonicalProtocol ? readFileSync(canonicalProtocol) : undefined;
  for (const platform of ['codex', 'claude', 'generic']) {
    const builtProtocol = path.join(runtimeSkill(platform, 'audit-agent-content'), 'references/ablation-protocol.md');
    assert.equal(statSync(builtProtocol).isFile(), true, `${platform}/audit-agent-content/references/ablation-protocol.md`);
    if (expectedProtocol) {
      assert.deepEqual(
        readFileSync(builtProtocol),
        expectedProtocol,
        `${platform} audit-agent-content ablation-protocol.md diverged from shared canonical source`,
      );
    }
    // Static contract exception: shipped Skill entrypoints must link their materialized ablation protocol and companion audit Skill; behavior test is not suitable because static cross-reference reachability in model-consumed SKILL.md is not exercised by runtime code.
    const auditSkillBody = readFileSync(path.join(runtimeSkill(platform, 'audit-agent-content'), 'SKILL.md'), 'utf8');
    assert.ok(auditSkillBody.includes('`references/ablation-protocol.md`'), `${platform}/audit-agent-content/SKILL.md`);
    const contentSkillBody = readFileSync(path.join(runtimeSkill(platform, 'agent-content'), 'SKILL.md'), 'utf8');
    assert.ok(contentSkillBody.includes('`audit-agent-content`'), `${platform}/agent-content/SKILL.md`);
  }
});
