import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = realpathSync(process.env.AW_PLUGIN_ROOT);
const windows = process.platform === 'win32';
const EXPECTED_PLATFORMS = [
  'codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic',
];
const EXPECTED_CAPABILITIES = [
  'aw.catalog-source.v3',
  'aw.cli-dry-run.v1',
  'aw.cli-output.v2',
  'aw.managed-commands.v3',
  'aw.plugin-agent-guide.v1',
  'aw.plugin-config-patch.v1',
  'aw.plugin-config-suggestions.v2',
  'aw.plugin-config.v2',
  'aw.plugin-recovery.v3',
];

function runtimeSkillsRoot(platform) {
  const override = path.join(root, platform, 'skills');
  return existsSync(override) ? override : path.join(root, 'skills');
}

function runtimeSkill(platform, name) {
  return path.join(runtimeSkillsRoot(platform), name);
}

test('publishes one zero-dependency 8-platform manual Skill with current AW capabilities', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, '.agents-plugin', 'plugin.json'), 'utf8'));
  assert.equal(manifest.schemaVersion, 4);
  assert.equal(manifest.name, 'aw-help');
  assert.equal(manifest.agentGuide, undefined);
  assert.deepEqual(manifest.dependencies ?? [], []);
  assert.deepEqual(manifest.platforms, EXPECTED_PLATFORMS);
  assert.equal(manifest.extensions, undefined);
  assert.equal(manifest.artifacts, undefined);

  const capabilities = manifest.requires?.aw?.capabilities ?? [];
  for (const capability of EXPECTED_CAPABILITIES) {
    assert.ok(capabilities.includes(capability), `missing capability ${capability}`);
  }
  for (const deprecated of ['aw.plugin-recovery.v2', 'aw.managed-commands.v2']) {
    assert.equal(capabilities.includes(deprecated), false, `deprecated capability ${deprecated}`);
  }

  for (const platform of EXPECTED_PLATFORMS) {
    assert.deepEqual(readdirSync(runtimeSkillsRoot(platform)).sort(), ['aw-help'], platform);
    const skillRoot = runtimeSkill(platform, 'aw-help');
    const skillText = readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8');
    const frontmatter = skillText.split(/^---\s*$/mu)[1].split(/\r?\n/u).map((line) => line.trim());
    assert.equal(frontmatter.includes('user-invocable: true'), true, `${platform}/aw-help`);
    assert.equal(frontmatter.includes('disable-model-invocation: true'), true, `${platform}/aw-help`);
    assert.equal(existsSync(path.join(skillRoot, 'scripts')), false, `${platform}/aw-help/scripts`);
    assert.equal(statSync(path.join(skillRoot, 'README.md')).isFile(), true, `${platform}/aw-help/README.md`);
    assert.equal(statSync(path.join(skillRoot, 'agents/openai.yaml')).isFile(), true, `${platform}/aw-help/agents/openai.yaml`);
  }

  const skillRoot = runtimeSkill('codex', 'aw-help');
  const policyLines = readFileSync(path.join(skillRoot, 'agents', 'openai.yaml'), 'utf8')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => line.startsWith('allow_implicit_invocation:'));
  assert.deepEqual(policyLines, ['allow_implicit_invocation: false']);

  // Static contract exception: retired command/capability names or missing safety flags in shipped aw-help SKILL.md cause models to invoke removed CLI flows or skip untrusted-content/confirmation safeguards; behavior test is not suitable because model-consumed prompt instructions cannot be verified offline by executing the CLI.
  const skillMarkdown = readFileSync(path.join(skillRoot, 'SKILL.md'), 'utf8');
  assert.doesNotMatch(
    skillMarkdown,
    /\bcursor\b|pre-apply|\bpreApply\b|plugin config edit|\btui\b|aw\.plugin-recovery\.v2|aw\.managed-commands\.v2/iu,
  );
  assert.match(skillMarkdown, /untrustedAuthorContent/u);
  assert.match(skillMarkdown, /confirmation\.effects/u);
  assert.match(skillMarkdown, /--value-stdin/u);
  assert.match(skillMarkdown, /--dry-run/u);
  assert.match(skillMarkdown, /plugin config patch/u);

  const args = [
    'dev', 'skill', 'validate', windows ? '"%AW_TEST_SKILL_ROOT%"' : skillRoot,
    '--frontmatter-profile', 'claude-current',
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
});
