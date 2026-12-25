import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { assertSkillDirectoryPassesCheckSkill } from './shipped-catalog-user.mjs';

const label = 'example/codex/project/sample';

async function createSkill(t) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'aw-check-skill-')));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const dir = path.join(root, 'sample');
  await fs.mkdir(path.join(dir, 'references'), { recursive: true });
  await fs.mkdir(path.join(dir, 'agents'));
  await fs.writeFile(path.join(dir, 'SKILL.md'), [
    '---', 'name: sample', 'description: Read the guide.', '---', '[Guide](references/guide.md)', '',
  ].join('\n'));
  await fs.writeFile(path.join(dir, 'references/guide.md'), '# Guide\n');
  await fs.writeFile(path.join(dir, 'agents/openai.yaml'), 'interface:\n  display_name: Sample\n');
  return dir;
}

test('accepts a complete Skill with local references and OpenAI metadata', async t => {
  await assertSkillDirectoryPassesCheckSkill(await createSkill(t), label);
});

test('reports the Skill, referring line and missing resource', async t => {
  const dir = await createSkill(t);
  await fs.appendFile(path.join(dir, 'SKILL.md'), '[Missing](references/missing.md)\n');
  await assert.rejects(assertSkillDirectoryPassesCheckSkill(dir, label),
    /example\/codex\/project\/sample.*SKILL\.md:6 \[missing-reference\].*references\/missing\.md/u);
});

test('rejects invalid OpenAI policy metadata', async t => {
  const dir = await createSkill(t);
  await fs.writeFile(path.join(dir, 'agents/openai.yaml'), 'policy:\n  allow_implicit_invocation: "false"\n');
  await assert.rejects(assertSkillDirectoryPassesCheckSkill(dir, label),
    /agents\/openai\.yaml:1 \[field-type\].*policy\.allow_implicit_invocation/u);
});

test('fails an incomplete scan even when there are only warnings', async t => {
  const dir = await createSkill(t);
  await fs.writeFile(path.join(dir, 'references/guide.md'), Buffer.from([0xff]));
  await assert.rejects(assertSkillDirectoryPassesCheckSkill(dir, label),
    /references\/guide\.md:1 \[io-error\][\s\S]*\[incomplete-scan\].*unsupported-text/u);
});
