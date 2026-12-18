import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { checkRepoSkills } from './check-repo-skills.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scriptPath = path.join(repoRoot, 'scripts', 'check-repo-skills.mjs');

function makeFixture(t, files) {
  const baseTmp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(baseTmp, 'aw-check-repo-skills-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
  return root;
}

function validSkillFiles(name = 'demo-skill', overrides = {}) {
  return {
    [`.agents/skills/${name}/SKILL.md`]: [
      '---',
      `name: ${name}`,
      'description: Run deterministic repository validation for demo tasks.',
      'compatibility: Node.js >=22',
      '---',
      '',
      '# Demo Skill',
      '',
      'Read `references/guide.md` when needed.',
      '',
    ].join('\n'),
    [`.agents/skills/${name}/references/guide.md`]: '# Guide\n\nFollow the steps.\n',
    [`.agents/skills/${name}/agents/openai.yaml`]: [
      'interface:',
      '  display_name: Demo Skill',
      '  short_description: Deterministic validation helper',
      `  default_prompt: Use $${name} to run deterministic checks.`,
      '  brand_color: "#1f6feb"',
      'policy:',
      '  allow_implicit_invocation: true',
      '',
    ].join('\n'),
    ...overrides,
  };
}

test('passes on valid repo skill fixture and ignores hidden entries under .agents/skills', async (t) => {
  const root = makeFixture(t, {
    ...validSkillFiles('demo-skill'),
    '.agents/skills/.DS_Store': 'ignored',
    '.agents/skills/.hidden-dir/SKILL.md': 'invalid content without frontmatter',
  });

  const result = await checkRepoSkills({ root });
  assert.equal(result.skillsChecked, 1);
  assert.deepEqual(result.violations, []);

  const cli = spawnSync(process.execPath, [scriptPath, '--root', root], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^Checked 1 repo skills under \.agents\/skills\.$/m);
});

test('rejects compatibility exceeding 500 Unicode characters via check-skill', async (t) => {
  const overLimit = 'a'.repeat(501);
  const root = makeFixture(t, validSkillFiles('long-compat', {
    '.agents/skills/long-compat/SKILL.md': [
      '---',
      'name: long-compat',
      'description: Valid description.',
      `compatibility: ${overLimit}`,
      '---',
      '',
      '# Long Compat',
      '',
      'Read `references/guide.md`.',
      '',
    ].join('\n'),
  }));

  const result = await checkRepoSkills({ root });
  assert.equal(result.skillsChecked, 1);
  assert.ok(
    result.violations.some((v) =>
      v.file === '.agents/skills/long-compat/SKILL.md'
      && v.rule === 'field-type'
      && v.message.includes('compatibility')
      && v.message.includes('500'),
    ),
    JSON.stringify(result.violations, null, 2),
  );
});

test('rejects broken local Markdown references as missing-reference', async (t) => {
  const root = makeFixture(t, validSkillFiles('broken-ref', {
    '.agents/skills/broken-ref/SKILL.md': [
      '---',
      'name: broken-ref',
      'description: Valid description.',
      '---',
      '',
      '# Broken Ref',
      '',
      'See `references/does-not-exist.md` for details.',
      '',
    ].join('\n'),
  }));

  const cli = spawnSync(process.execPath, [scriptPath, '--root', root], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(
    cli.stderr,
    /\.agents\/skills\/broken-ref\/SKILL\.md:\d+ \[missing-reference\].*references\/does-not-exist\.md/u,
  );
});

test('rejects agents/openai.yaml interface.short_description exceeding 64 characters', async (t) => {
  const over64 = '测'.repeat(65);
  const root = makeFixture(t, validSkillFiles('long-short-desc', {
    '.agents/skills/long-short-desc/agents/openai.yaml': [
      'interface:',
      '  display_name: Long Short Desc',
      `  short_description: ${over64}`,
      '  default_prompt: Use $long-short-desc to verify.',
      '',
    ].join('\n'),
  }));

  const result = await checkRepoSkills({ root });
  assert.ok(
    result.violations.some((v) =>
      v.file === '.agents/skills/long-short-desc/agents/openai.yaml'
      && v.rule === 'openai-yaml-string-too-long'
      && v.message.includes('interface.short_description')
      && v.message.includes('64'),
    ),
    JSON.stringify(result.violations, null, 2),
  );
});

test('rejects invalid brand_color and default_prompt missing $<skill-name> in agents/openai.yaml', async (t) => {
  const root = makeFixture(t, validSkillFiles('bad-openai', {
    '.agents/skills/bad-openai/agents/openai.yaml': [
      'interface:',
      '  display_name: Bad OpenAI',
      '  short_description: Valid short description',
      '  default_prompt: Run verification without naming the skill token.',
      '  brand_color: "#12345"',
      '',
    ].join('\n'),
  }));

  const cli = spawnSync(process.execPath, [scriptPath, '--root', root], {
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.equal(cli.status, 1, cli.stdout + cli.stderr);
  assert.match(
    cli.stderr,
    /\.agents\/skills\/bad-openai\/agents\/openai\.yaml \[openai-yaml-default-prompt-skill-reference\].*\$bad-openai/u,
  );
  assert.match(
    cli.stderr,
    /\.agents\/skills\/bad-openai\/agents\/openai\.yaml \[openai-yaml-invalid-brand-color\].*#RRGGBB/u,
  );
});

test('rejects display_name > 64, empty strings, and default_prompt > 1024 in agents/openai.yaml', async (t) => {
  const over64Name = '名'.repeat(65);
  const over1024Prompt = `Use $bounded-openai ${'文'.repeat(1020)}`;
  const root = makeFixture(t, validSkillFiles('bounded-openai', {
    '.agents/skills/bounded-openai/agents/openai.yaml': [
      'interface:',
      `  display_name: ${over64Name}`,
      '  short_description: "   "',
      `  default_prompt: ${over1024Prompt}`,
      '',
    ].join('\n'),
  }));

  const result = await checkRepoSkills({ root });
  assert.equal(result.skillsChecked, 1);
  assert.ok(
    result.violations.some((v) =>
      v.file === '.agents/skills/bounded-openai/agents/openai.yaml'
      && v.rule === 'openai-yaml-string-too-long'
      && v.message.includes('interface.display_name')
      && v.message.includes('64'),
    ),
    JSON.stringify(result.violations, null, 2),
  );
  assert.ok(
    result.violations.some((v) =>
      v.file === '.agents/skills/bounded-openai/agents/openai.yaml'
      && v.rule === 'openai-yaml-empty-string'
      && v.message.includes('interface.short_description'),
    ),
    JSON.stringify(result.violations, null, 2),
  );
  assert.ok(
    result.violations.some((v) =>
      v.file === '.agents/skills/bounded-openai/agents/openai.yaml'
      && v.rule === 'openai-yaml-string-too-long'
      && v.message.includes('interface.default_prompt')
      && v.message.includes('1024'),
    ),
    JSON.stringify(result.violations, null, 2),
  );
  assert.ok(
    !result.violations.some((v) => v.rule === 'openai-yaml-default-prompt-skill-reference'),
    JSON.stringify(result.violations, null, 2),
  );
});

test('flags top-level symlinks under .agents/skills as symlink-not-allowed', async (t) => {
  const root = makeFixture(t, {
    ...validSkillFiles('real-skill'),
    'outside-skill/SKILL.md': [
      '---',
      'name: linked-skill',
      'description: External target.',
      '---',
      '',
      '# External',
      '',
    ].join('\n'),
  });
  fs.symlinkSync(
    path.join(root, 'outside-skill'),
    path.join(root, '.agents', 'skills', 'linked-skill'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  const result = await checkRepoSkills({ root });
  assert.equal(result.skillsChecked, 1);
  assert.ok(
    result.violations.some((v) =>
      v.file === '.agents/skills/linked-skill'
      && v.rule === 'symlink-not-allowed',
    ),
    JSON.stringify(result.violations, null, 2),
  );
});

test('does not traverse symlinked agents directory to read external openai.yaml', async (t) => {
  const files = validSkillFiles('symlinked-agents');
  delete files['.agents/skills/symlinked-agents/agents/openai.yaml'];
  const root = makeFixture(t, {
    ...files,
    'outside-agents/openai.yaml': [
      'interface:',
      `  display_name: ${'x'.repeat(80)}`,
      '  short_description: "   "',
      '  default_prompt: Missing token prompt',
      '  brand_color: "not-hex"',
      '',
    ].join('\n'),
  });
  fs.symlinkSync(
    path.join(root, 'outside-agents'),
    path.join(root, '.agents', 'skills', 'symlinked-agents', 'agents'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  const result = await checkRepoSkills({ root });
  assert.equal(result.skillsChecked, 1);
  assert.ok(
    result.violations.some((v) => v.rule === 'incomplete-scan' || v.rule === 'unsafe-node'),
    JSON.stringify(result.violations, null, 2),
  );
  assert.ok(
    !result.violations.some((v) => v.rule.startsWith('openai-yaml-')),
    `Unexpected symlink traversal into external openai.yaml: ${JSON.stringify(result.violations, null, 2)}`,
  );
});

test('handles regular file named agents without crashing with ENOTDIR', async (t) => {
  const files = validSkillFiles('agents-is-file');
  delete files['.agents/skills/agents-is-file/agents/openai.yaml'];
  const root = makeFixture(t, {
    ...files,
    '.agents/skills/agents-is-file/agents': 'plain file, not a directory\n',
  });

  const result = await checkRepoSkills({ root });
  assert.equal(result.skillsChecked, 1);
  assert.deepEqual(result.violations, []);
});

test('returns zero checked skills and no violations when .agents/skills directory is missing', async (t) => {
  const root = makeFixture(t, {});
  const result = await checkRepoSkills({ root });
  assert.deepEqual(result, { skillsChecked: 0, violations: [] });
});

test('rejects symlinked .agents/skills container directory', async (t) => {
  const root = makeFixture(t, {
    'outside-skills/external-skill/SKILL.md': [
      '---',
      'name: external-skill',
      'description: External target.',
      '---',
      '',
      '# External',
      '',
    ].join('\n'),
  });
  fs.mkdirSync(path.join(root, '.agents'), { recursive: true });
  fs.symlinkSync(
    path.join(root, 'outside-skills'),
    path.join(root, '.agents', 'skills'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );

  const result = await checkRepoSkills({ root });
  assert.equal(result.skillsChecked, 0);
  assert.ok(
    result.violations.some((v) => v.file === '.agents/skills' && v.rule === 'symlink-not-allowed'),
    JSON.stringify(result.violations, null, 2),
  );
});

test('rejects blank, missing, or non-directory --root with exit 2 and supports --help', async (t) => {
  const root = makeFixture(t, { 'not-a-dir.txt': 'plain file\n' });
  const missingDir = path.join(root, 'missing-dir');
  const regularFile = path.join(root, 'not-a-dir.txt');

  const help = spawnSync(process.execPath, [scriptPath, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node scripts\/check-repo-skills\.mjs/u);

  for (const badRoot of ['', '   ', missingDir, regularFile]) {
    await assert.rejects(() => checkRepoSkills({ root: badRoot }), /Invalid --root/u);
    const cli = spawnSync(process.execPath, [scriptPath, '--root', badRoot], { encoding: 'utf8' });
    assert.equal(cli.status, 2, `root=${JSON.stringify(badRoot)} stdout=${cli.stdout} stderr=${cli.stderr}`);
    assert.match(cli.stderr, /Invalid --root/u);
  }
});

test('passes on the real repository .agents/skills directory', () => {
  const cli = spawnSync(process.execPath, [scriptPath], {
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /^Checked [1-9]\d* repo skills under \.agents\/skills\.$/m);
});
