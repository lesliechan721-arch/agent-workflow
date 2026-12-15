import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  createEvalWorkspace,
} from '../skills/spawn-subagent/evals/eval-harness.mjs';
import {
  setupTriggerWorkspace,
  TRIGGER_WORKSPACE_FIXTURES,
} from '../skills/spawn-subagent/evals/trigger-fixture.mjs';
import regressions from '../skills/spawn-subagent/evals/regressions.json' with { type: 'json' };
import triggerCorpusDocument from '../skills/spawn-subagent/evals/trigger-cases.json' with { type: 'json' };
import compositionCorpusDocument from '../skills/spawn-subagent/evals/trigger-composition-cases.json' with { type: 'json' };

const DEFAULT_ROLE_NAMES = [];

async function testEvalCorpus() {
  const { groups } = regressions;
  const triggerSuite = groups.find((entry) => entry.id === 'trigger');
  const compositionSuite = groups.find((entry) => entry.id === 'trigger-composition');
  assert.equal(triggerSuite?.file, 'trigger-cases.json');
  assert.equal(compositionSuite?.file, 'trigger-composition-cases.json');

  // Every local corpus must be reachable, nonempty and bound to its routing profile.
  const context = process.env.AW_PLUGIN_CONTEXT ? JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, 'utf8')) : null;
  const ids = new Set();
  assert.equal(new Set(groups.map(group => group.file)).size, groups.length);
  for (const group of groups) {
    assert.ok(regressions.profiles[group.profile], group.profile);
    assert.equal(path.basename(group.file), group.file);
    const url = context?.sourceRoot
      ? path.join(context.sourceRoot, 'skills', 'spawn-subagent', 'evals', group.file)
      : new URL('../skills/spawn-subagent/evals/' + group.file, import.meta.url);
    const { regression, cases } = JSON.parse(await readFile(url, 'utf8'));
    assert.equal(regression.unitUnderTest, 'spawn-subagent');
    assert.equal(regression.kind, group.runner ? 'workflow' : group.id.includes('trigger') ? 'trigger' : 'conversation');
    assert.ok(cases.length > 0);
    for (const item of cases) {
      assert.ok(item.id && (item.prompt || item.input?.prompt || item.input?.query), group.file);
      const key = group.id + '::' + item.id;
      assert.ok(!ids.has(key), key);
      ids.add(key);
    }
  }
  assert.equal(ids.size, 156);

  const triggerDocument = triggerCorpusDocument;
  const compositionDocument = compositionCorpusDocument;
  const triggerCases = triggerDocument.cases;
  const compositionCases = compositionDocument.cases;
  const cases = [...triggerCases, ...compositionCases];
  assert.equal(triggerDocument.regression.kind, 'trigger');
  assert.equal(triggerDocument.regression.unitUnderTest, 'spawn-subagent');
  assert.equal(triggerDocument.regression.runtime.isolation, 'strict');
  assert.deepEqual(triggerDocument.regression.runtime.strictNegativeSplits, ['validation', 'sanity']);
  assert.equal(compositionDocument.regression.kind, 'trigger');
  assert.equal(compositionDocument.regression.unitUnderTest, 'spawn-subagent');
  assert.deepEqual(compositionDocument.regression.participants, ['explore-facts']);
  assert.equal(compositionDocument.regression.runtime.isolation, 'standard');
  assert.deepEqual(compositionDocument.regression.runtime.strictNegativeSplits, ['validation', 'sanity']);
  assert.equal(compositionDocument.regression.runtime.forbidMultipleSkillLoads, false);
  assert.equal(triggerCases.length > 0, true);
  assert.equal(compositionCases.length > 0, true);
  assert.equal(new Set(cases.map((entry) => entry.id)).size, cases.length);
  assert.equal(cases.every((entry) => typeof entry.input?.shouldSpawnAgent === 'boolean'), true);
  assert.equal(
    compositionCases.every((entry) => (
      Array.isArray(entry.input.expected?.loadedSkills) && entry.input.expectedLoad === undefined
    )),
    true,
  );
  assert.equal(
    triggerCases.every((entry) => !['authorization_skill', 'lifecycle_skill'].includes(
      entry.input.workspaceFixture,
    )),
    true,
  );
  assert.equal(
    compositionCases.every((entry) => [
      'authorization_skill',
      'lifecycle_skill',
      'partial_requirement_skills',
      'active_lifecycle_skill',
      'explore_route',
    ].includes(entry.input.workspaceFixture)),
    true,
  );
  assert.equal(
    triggerCases.filter((entry) => entry.input.workspaceFixture === 'project_authorization')
      .every((entry) => entry.input.useProjectRules === true),
    true,
  );

}

async function testFixtureVariants() {
  assert.deepEqual(
    [...TRIGGER_WORKSPACE_FIXTURES],
    [
      'default',
      'project_authorization',
      'authorization_skill',
      'lifecycle_skill',
      'partial_requirement_skills',
      'active_lifecycle_skill',
      'explore_route',
    ],
  );
  for (const fixture of TRIGGER_WORKSPACE_FIXTURES) {
    const root = await mkdtemp(path.join(os.tmpdir(), `subagent-fixture-${fixture}-`));
    try {
      await setupTriggerWorkspace({
        workspaceRoot: root,
        evalCase: { workspace_fixture: fixture },
      });
      assert.equal((await readFile(path.join(root, 'src', 'simple.ts'), 'utf8')).length > 0, true);
      if (fixture === 'project_authorization') {
        assert.equal((await readFile(path.join(root, 'AGENTS.md'), 'utf8')).length > 0, true);
      }
      if (fixture === 'authorization_skill') {
        assert.equal(
          (await readFile(
            path.join(root, '.agents', 'skills', 'delegation-authorizer', 'SKILL.md'),
            'utf8',
          )).length > 0,
          true,
        );
      }
      if (fixture === 'lifecycle_skill') {
        assert.equal(
          (await readFile(
            path.join(root, '.agents', 'skills', 'delegation-lifecycle-owner', 'SKILL.md'),
            'utf8',
          )).length > 0,
          true,
        );
      }
      if (fixture === 'partial_requirement_skills') {
        for (const skill of ['delegation-model-requirement', 'delegation-context-requirement']) {
          assert.equal(
            (await readFile(
              path.join(root, '.agents', 'skills', skill, 'SKILL.md'),
              'utf8',
            )).length > 0,
            true,
          );
        }
      }
      if (fixture === 'active_lifecycle_skill') {
        assert.equal(
          (await readFile(
            path.join(
              root,
              '.agents',
              'skills',
              'delegation-active-lifecycle-owner',
              'SKILL.md',
            ),
            'utf8',
          )).length > 0,
          true,
        );
      }
      if (fixture === 'explore_route') {
        assert.equal(
          (await readFile(path.join(root, 'repo', 'shared', 'config.ts'), 'utf8')).length > 0,
          true,
        );
        assert.equal(
          (await readFile(
            path.join(root, 'repo', 'modules', 'module-24', 'handler.ts'),
            'utf8',
          )).length > 0,
          true,
        );
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}

async function writeRuntimeSnapshot(root, { roles = DEFAULT_ROLE_NAMES, duplicateRole } = {}) {
  const skillRoot = path.join(root, '.agents', 'skills', 'spawn-subagent');
  await mkdir(skillRoot, { recursive: true });
  await writeFile(path.join(skillRoot, 'SKILL.md'), '# Materialized Guide\n', 'utf8');
  await writeFile(path.join(root, '.codex', 'config.toml'), '# materialized config\n', 'utf8');
  if (roles.length > 0 || duplicateRole) {
    const roleRoot = path.join(root, '.codex', 'agents');
    await mkdir(roleRoot, { recursive: true });
    await Promise.all(roles.map((name) => writeFile(
      path.join(roleRoot, `aw-guide-${name}.toml`),
      [
        `name = ${JSON.stringify(name)}`,
        `description = ${JSON.stringify(`Role ${name}`)}`,
        'developer_instructions = "Read-only role."',
        '',
      ].join('\n'),
      'utf8',
    )));
    if (duplicateRole) {
      await writeFile(
        path.join(roleRoot, `duplicate-${duplicateRole}.toml`),
        [
          `name = ${JSON.stringify(duplicateRole)}`,
          `description = ${JSON.stringify(`Duplicate role ${duplicateRole}`)}`,
          'developer_instructions = "Read-only role."',
          '',
        ].join('\n'),
        'utf8',
      );
    }
  }
}

async function testCustomProviderWorkspaceUsesRuntimeSnapshot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'subagent-provider-workspace-'));
  const authorSource = path.join(root, 'author-source');
  const runtimeSnapshot = path.join(root, 'runtime-snapshot');
  const contextPath = path.join(root, 'author-context.json');
  const previousContext = process.env.AW_PLUGIN_CONTEXT;
  try {
    await mkdir(authorSource, { recursive: true });
    await mkdir(path.join(runtimeSnapshot, '.codex'), { recursive: true });
    await writeFile(path.join(authorSource, 'origin.txt'), 'author source\n', 'utf8');
    await writeRuntimeSnapshot(runtimeSnapshot);
    await writeFile(path.join(runtimeSnapshot, 'origin.txt'), 'runtime snapshot\n', 'utf8');
    await writeFile(contextPath, `${JSON.stringify({ sourceRoot: authorSource })}\n`, 'utf8');
    process.env.AW_PLUGIN_CONTEXT = contextPath;

    const customProviderInput = Object.freeze({ workspacePath: runtimeSnapshot });
    const current = await createEvalWorkspace({
      sourceRoot: customProviderInput.workspacePath,
      withSkill: true,
      fixture: 'project_authorization',
    });
    const baseline = await createEvalWorkspace({
      sourceRoot: customProviderInput.workspacePath,
      withSkill: false,
      fixture: 'default',
    });
    try {
      assert.equal(await readFile(current.skillPath, 'utf8'), '# Materialized Guide\n');
      assert.equal(
        await readFile(path.join(current.root, 'origin.txt'), 'utf8'),
        'runtime snapshot\n',
      );
      assert.deepEqual(current.roles, []);
      await assert.rejects(readFile(baseline.skillPath, 'utf8'), /ENOENT/);
      await assert.rejects(readFile(path.join(current.root, '.codex', 'config.toml'), 'utf8'), /ENOENT/);
    } finally {
      await Promise.all([
        rm(current.root, { recursive: true, force: true }),
        rm(baseline.root, { recursive: true, force: true }),
      ]);
    }

    await assert.rejects(
      createEvalWorkspace(),
      /custom provider input\.workspacePath is required/,
    );
  } finally {
    if (previousContext === undefined) delete process.env.AW_PLUGIN_CONTEXT;
    else process.env.AW_PLUGIN_CONTEXT = previousContext;
    await rm(root, { recursive: true, force: true });
  }
}

async function testRoleDuplicateValidation() {
  const runtimeSnapshot = await mkdtemp(path.join(os.tmpdir(), 'subagent-invalid-snapshot-'));
  try {
    await mkdir(path.join(runtimeSnapshot, '.codex'), { recursive: true });
    await writeRuntimeSnapshot(runtimeSnapshot, {
      roles: ['fixture-audit-role'],
      duplicateRole: 'fixture-audit-role',
    });
    await assert.rejects(
      createEvalWorkspace({ sourceRoot: runtimeSnapshot }),
      /duplicate role fixture-audit-role/,
    );
  } finally {
    await rm(runtimeSnapshot, { recursive: true, force: true });
  }
}

async function main() {
  await testEvalCorpus();
  await testFixtureVariants();
  await testCustomProviderWorkspaceUsesRuntimeSnapshot();
  await testRoleDuplicateValidation();
  console.log('spawn-subagent trigger assets and provider workspace tests passed');
}

main().catch((error) => {
  console.error(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
