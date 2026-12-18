import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./check-plugin-skill-deps.mjs', import.meta.url));

function runCheck(t, files, ...args) {
  const root = mkdtempSync(path.join(tmpdir(), 'aw-plugin-skill-deps-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return spawnSync(process.execPath, [script, '--root', root, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
  });
}

test('allows sibling skills, declared dependencies, and command-only plugins without substring false positives', (t) => {
  const result = runCheck(t, {
    'plugins/cmd-only/.agents-plugin/plugin.json': JSON.stringify({ name: 'cmd-only', kind: 'command' }),
    'plugins/core/.agents-plugin/plugin.json': JSON.stringify({ name: 'core' }),
    'plugins/core/skills/plan/SKILL.md': '---\nname: plan\ndescription: 制定实施计划；同插件可配合 review。\n---\nBody\n',
    'plugins/core/skills/review/SKILL.md': '---\nname: review\ndescription: 只读评审。\n---\nBody\n',
    'plugins/consumer/.agents-plugin/plugin.json': JSON.stringify({ name: 'consumer', dependencies: ['core'] }),
    'plugins/consumer/skills/deliver/SKILL.md': '---\nname: deliver\ndescription: >-\n  先调用 plan，再执行交付。\n---\nBody\n',
    'plugins/standalone/.agents-plugin/plugin.json': JSON.stringify({ name: 'standalone' }),
    'plugins/standalone/skills/notes/SKILL.md': '---\nname: notes\ndescription: 支持 planner 与 code-review-helper，不引用独立技能。\n---\nBody\n',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Checked 4 plugin skill descriptions across 4 plugins\./);
});

test('rejects undeclared cross-plugin skill references in frontmatter description with actionable guidance', (t) => {
  const result = runCheck(t, {
    'plugins/browser-use/.agents-plugin/plugin.json': JSON.stringify({ name: 'browser-use' }),
    'plugins/browser-use/skills/browser-use/SKILL.md': '---\nname: browser-use\ndescription: 操作浏览器预览页面。\n---\nBody\n',
    'plugins/web-feedback/.agents-plugin/plugin.json': JSON.stringify({ name: 'web-feedback' }),
    'plugins/web-feedback/skills/web-feedback/SKILL.md': '\uFEFF---\nname: web-feedback\ndescription: 收集网页批注；无需批注的预览改用 browser-use。\n---\nBody\n',
  });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(
    result.stderr,
    /plugins\/web-feedback\/skills\/web-feedback\/SKILL\.md:3:.*browser-use.*plugin "browser-use".*plugins\/web-feedback\/\.agents-plugin\/plugin\.json "dependencies"/,
  );
});

test('checks explicit plugin:skill qualifier even when a declared dependency exposes the same skill name and reports quoted key line numbers', (t) => {
  const base = {
    'plugins/local-tools/.agents-plugin/plugin.json': JSON.stringify({ name: 'local-tools' }),
    'plugins/local-tools/skills/review/SKILL.md': '---\nname: review\ndescription: Local review.\n---\nBody\n',
    'plugins/other-tools/.agents-plugin/plugin.json': JSON.stringify({ name: 'other-tools' }),
    'plugins/other-tools/skills/review/SKILL.md': '---\nname: review\ndescription: Other review.\n---\nBody\n',
    'plugins/consumer/.agents-plugin/plugin.json': JSON.stringify({ name: 'consumer', dependencies: ['local-tools'] }),
  };

  const forbidden = runCheck(t, {
    ...base,
    'plugins/consumer/skills/deliver/SKILL.md': '---\nname: deliver\n"description": Use other-tools:review.\n---\nBody\n',
  });
  assert.equal(forbidden.status, 1, forbidden.stdout + forbidden.stderr);
  assert.match(
    forbidden.stderr,
    /plugins\/consumer\/skills\/deliver\/SKILL\.md:3:.*other-tools:review.*plugin "other-tools".*declare "other-tools"/,
  );

  const allowed = runCheck(t, {
    ...base,
    'plugins/consumer/skills/deliver/SKILL.md': '---\nname: deliver\n"description": Use local-tools:review or review.\n---\nBody\n',
  });
  assert.equal(allowed.status, 0, allowed.stderr);

  const singleLineUndeclared = runCheck(t, {
    ...base,
    'plugins/consumer/.agents-plugin/plugin.json': JSON.stringify({ name: 'consumer' }),
    'plugins/consumer/skills/deliver/SKILL.md': '---\nname: deliver\ndescription: Use /other-tools:review.\n---\nBody\n',
  });
  assert.equal(singleLineUndeclared.status, 1);
  assert.equal(singleLineUndeclared.stderr.trim().split('\n').length, 1, singleLineUndeclared.stderr);
});

test('fails loudly on malformed frontmatter or missing description instead of silently skipping', (t) => {
  const missingFrontmatter = runCheck(t, {
    'plugins/demo/.agents-plugin/plugin.json': JSON.stringify({ name: 'demo' }),
    'plugins/demo/skills/demo/SKILL.md': '# No frontmatter\n',
  });
  assert.equal(missingFrontmatter.status, 1);
  assert.match(missingFrontmatter.stderr, /Missing YAML frontmatter/);

  const missingDescription = runCheck(t, {
    'plugins/demo/.agents-plugin/plugin.json': JSON.stringify({ name: 'demo' }),
    'plugins/demo/skills/demo/SKILL.md': '---\nname: demo\n---\nBody\n',
  });
  assert.equal(missingDescription.status, 1);
  assert.match(missingDescription.stderr, /"description" must be a non-empty string/);
});

test('passes on the real repository catalog', () => {
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(result.status, 0, result.stderr);
});

test('rejects blank, missing, or non-directory --root and --plugins-dir with exit 2 and supports --help', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'aw-plugin-skill-deps-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const regularFile = path.join(root, 'file.txt');
  writeFileSync(regularFile, 'not a dir\n');

  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage: node scripts\/check-plugin-skill-deps\.mjs/u);

  for (const args of [
    ['--root', ''],
    ['--root', '   '],
    ['--root', path.join(root, 'missing-dir')],
    ['--root', regularFile],
    ['--root', root, '--plugins-dir', ''],
    ['--root', root, '--plugins-dir', '   '],
    ['--root', root, '--plugins-dir', 'missing-plugins'],
    ['--root', root, '--plugins-dir', 'file.txt'],
  ]) {
    const result = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 10_000 });
    assert.equal(result.status, 2, `args=${JSON.stringify(args)} stdout=${result.stdout} stderr=${result.stderr}`);
    assert.match(result.stderr, /Invalid --(?:root|plugins-dir)/u);
  }
});
