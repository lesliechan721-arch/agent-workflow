import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

// The macOS test harness may expose /var, an alias of /private/var. The tool
// deliberately rejects symlink target chains, so validate the real bundle root.
const root = realpathSync(process.env.AW_PLUGIN_ROOT);
const windows = process.platform === 'win32';
const EXPECTED_PLATFORMS = [
  'codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic',
];
const EXPECTED_CAPABILITIES = [
  'aw.self-check.v2',
  'aw.dev-guide.v1',
  'aw.plugin-authoring.v2',
  'aw.catalog-authoring.v2',
  'aw.catalog-dev-source.v3',
  'aw.catalog-publication.v3',
  'aw.review-preparation.v2',
  'aw.review-inspection.v3',
  'aw.skill-validation.v2',
  'aw.cli-output.v2',
];
const modelCallableSkills = ['aw-materialize'];
const manualSkills = ['develop-aw'];
const expectedSkills = [...modelCallableSkills, ...manualSkills].sort();

function runtimeSkillsRoot(platform) {
  const override = path.join(root, platform, 'skills');
  return existsSync(override) ? override : path.join(root, 'skills');
}

function runtimeSkill(platform, name) {
  return path.join(runtimeSkillsRoot(platform), name);
}

function runSkillValidate(skillRoot, frontmatterProfile) {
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

test('publishes pure-static 8-platform aw-materialize (model) and develop-aw (manual) with zero instructions or artifacts', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, '.agents-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 4);
  assert.equal(manifest.name, 'aw-development-toolkit');
  assert.equal(manifest.skills, './skills');
  assert.deepEqual(manifest.platforms, EXPECTED_PLATFORMS);
  assert.deepEqual(manifest.dependencies, ['agent-content-toolkit', 'agent-skill-toolkit']);
  assert.equal(manifest.extensions, undefined);
  assert.equal(manifest.artifacts, undefined);
  assert.equal(manifest.scripts?.artifacts, undefined);
  assert.equal(manifest.buildConfig?.runtimeExports?.some((entry) => entry.name === 'review-publication-reference') ?? false, false);

  const capabilities = manifest.requires?.aw?.capabilities ?? [];
  for (const capability of EXPECTED_CAPABILITIES) {
    assert.ok(capabilities.includes(capability), `missing capability ${capability}`);
  }
  for (const unexpected of [
    'aw.review-inspection.v1',
    'aw.review-publication.v1',
    'aw.catalog-dev-source.v2',
    'aw.catalog-publication.v2',
    'aw.command-plugin.v1',
    'aw.managed-commands.v3',
    'aw.native-tools.v3',
    'aw.claude.sandbox-exclusions.v1',
  ]) {
    assert.equal(capabilities.includes(unexpected), false, `unexpected capability ${unexpected}`);
  }

  for (const platform of EXPECTED_PLATFORMS) {
    assert.deepEqual(readdirSync(runtimeSkillsRoot(platform)).sort(), expectedSkills, platform);
    assert.equal(existsSync(runtimeSkill(platform, 'publish-aw-catalog')), false, `${platform}/publish-aw-catalog`);
    assert.equal(existsSync(path.join(runtimeSkill(platform, 'develop-aw'), 'references')), false, `${platform}/develop-aw/references`);
    assert.equal(existsSync(path.join(runtimeSkill(platform, 'aw-materialize'), 'references')), false, `${platform}/aw-materialize/references`);

    for (const skill of modelCallableSkills) {
      const skillRoot = runtimeSkill(platform, skill);
      const frontmatter = readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8')
        .split(/^---\s*$/mu)[1].split(/\r?\n/u).map((line) => line.trim());
      assert.equal(frontmatter.includes('disable-model-invocation: true'), false, `${platform}/${skill}`);
      assert.equal(frontmatter.includes('user-invocable: false'), false, `${platform}/${skill}`);
      assert.equal(statSync(path.join(skillRoot, 'README.md')).isFile(), true, `${platform}/${skill}/README.md`);
      assert.equal(statSync(path.join(skillRoot, 'agents/openai.yaml')).isFile(), true, `${platform}/${skill}/agents/openai.yaml`);
    }

    for (const skill of manualSkills) {
      const skillRoot = runtimeSkill(platform, skill);
      const frontmatter = readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8')
        .split(/^---\s*$/mu)[1].split(/\r?\n/u).map((line) => line.trim());
      assert.equal(frontmatter.includes('user-invocable: true'), true, `${platform}/${skill}`);
      assert.equal(frontmatter.includes('disable-model-invocation: true'), true, `${platform}/${skill}`);
      assert.equal(statSync(path.join(skillRoot, 'README.md')).isFile(), true, `${platform}/${skill}/README.md`);
      assert.equal(statSync(path.join(skillRoot, 'agents/openai.yaml')).isFile(), true, `${platform}/${skill}/agents/openai.yaml`);
    }
  }

  for (const skill of expectedSkills) {
    const skillRoot = runtimeSkill('codex', skill);
    const manual = manualSkills.includes(skill);
    const policyLines = readFileSync(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8')
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter((line) => line.startsWith('allow_implicit_invocation:'));
    assert.deepEqual(policyLines, [`allow_implicit_invocation: ${manual ? 'false' : 'true'}`], skill);
    runSkillValidate(skillRoot, manual ? 'claude-current' : 'portable-agent-skills');
  }

  // Static contract exception: retired entry names or missing release redline anchors in shipped SKILL.md direct models to removed Skills or unsafe publication flows; behavior test is not suitable because model-consumed prompt text cannot be deterministically verified offline without static inspection.
  const developSkill = readFileSync(path.join(runtimeSkill('codex', 'develop-aw'), 'SKILL.md'), 'utf8');
  const materializeSkill = readFileSync(path.join(runtimeSkill('codex', 'aw-materialize'), 'SKILL.md'), 'utf8');
  assert.doesNotMatch(developSkill, /publish-aw-catalog|\bcursor\b/iu);
  assert.doesNotMatch(materializeSkill, /publish-aw-catalog|\bcursor\b/iu);
  assert.match(developSkill, /aw dev guide --list --json/u);
  assert.match(developSkill, /aw dev guide catalog-release --json/u);
  assert.match(developSkill, /planDigest/u);
});

test('compatible aw CLI exposes required dev guide topics for plugin authoring', () => {
  const args = ['dev', 'guide', '--list', '--json'];
  const result = windows
    ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/v:off', '/s', '/c', `aw ${args.join(' ')}`], {
      encoding: 'utf8', windowsVerbatimArguments: true,
    })
    : spawnSync('aw', args, { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.status, 'success');
  const ids = (parsed.data?.items ?? []).map((item) => item.id);
  for (const topic of ['plugin-basics', 'config', 'catalog-release']) {
    assert.ok(ids.includes(topic), `missing aw dev guide topic ${topic}`);
  }
});
