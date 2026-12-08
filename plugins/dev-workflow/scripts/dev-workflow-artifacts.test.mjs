import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, '.agents-plugin/plugin.json'), 'utf8'));
const testContext = process.env.AW_PLUGIN_CONTEXT
  ? JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, 'utf8'))
  : undefined;
const sourceRoot = testContext?.sourceRoot ?? root;
const sourceManifest = testContext
  ? JSON.parse(await readFile(path.join(sourceRoot, '.agents-plugin/plugin.json'), 'utf8'))
  : manifest;

const platforms = ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic'];
const manualSkills = [
  'dev-workflow', 'dev-research', 'dev-design', 'dev-implement',
  'dev-retro', 'dev-handoff', 'dev-verify-author', 'dev-formal-verify-author',
];
const skillNames = [
  ...manualSkills,
  'dev-investigate', 'dev-debug', 'dev-architect', 'dev-tdd', 'dev-review', 'dev-verify', 'dev-benchmark',
];
const skillLicenses = {
  'dev-workflow': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-research': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-design': ['LICENSE.pstack.txt'],
  'dev-implement': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-retro': ['LICENSE.matt-skills.txt', 'LICENSE.pstack.txt'],
  'dev-handoff': ['LICENSE.matt-skills.txt'],
  'dev-verify-author': ['LICENSE.pstack.txt'],
  'dev-formal-verify-author': ['LICENSE.pstack.txt'],
  'dev-investigate': ['LICENSE.pstack.txt'],
  'dev-debug': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-architect': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-tdd': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-review': ['LICENSE.pstack.txt', 'LICENSE.matt-skills.txt'],
  'dev-verify': ['LICENSE.pstack.txt'],
  'dev-benchmark': ['LICENSE.pstack.txt'],
};

async function collectFiles(directory, relative = '', result = {}) {
  for (const entry of (await readdir(path.join(directory, relative), { withFileTypes: true }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))) {
    const child = relative ? path.posix.join(relative, entry.name) : entry.name;
    if (entry.isDirectory()) {
      await collectFiles(directory, child, result);
    } else if (entry.isFile()) {
      result[child] = await readFile(path.join(directory, child), 'utf8');
    }
  }
  return result;
}

function fieldValue(text, name) {
  const value = text.split('\n').map((line) => line.trim()).find((line) => line.startsWith(`${name}:`))?.slice(name.length + 1).trim();
  if (value?.startsWith('"')) return JSON.parse(value);
  return value?.replace(/^'(.*)'$/u, '$1');
}

function yamlSection(text, name) {
  return text.match(new RegExp(`^${name}:\\s*\\r?\\n((?:[ \\t]+[^\\r\\n]*\\r?\\n?)+)`, 'mu'))?.[1] ?? '';
}

function assertMetadata(skillName, files, isGeneric) {
  const frontmatter = files['SKILL.md']?.match(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/u)?.[1];
  assert.ok(frontmatter, skillName);
  assert.equal(fieldValue(frontmatter, 'name'), skillName);
  assert.ok(fieldValue(frontmatter, 'description'), skillName);
  assert.ok(fieldValue(frontmatter, 'compatibility'), skillName);
  assert.ok(fieldValue(yamlSection(frontmatter, 'metadata'), 'short-description'), skillName);
  const manual = manualSkills.includes(skillName);
  if (manual) {
    assert.equal(fieldValue(frontmatter, 'user-invocable'), 'true', skillName);
    assert.equal(fieldValue(frontmatter, 'disable-model-invocation'), 'true', skillName);
  } else {
    assert.notEqual(fieldValue(frontmatter, 'user-invocable'), 'false', skillName);
    assert.notEqual(fieldValue(frontmatter, 'disable-model-invocation'), 'true', skillName);
  }
  if (isGeneric) {
    assert.ok(!Object.keys(files).some((file) => file.startsWith('agents/')), skillName);
  } else {
    const metadata = files['agents/openai.yaml'];
    assert.ok(metadata, skillName);
    assert.equal(fieldValue(yamlSection(metadata, 'policy'), 'allow_implicit_invocation'), manual ? 'false' : 'true', skillName);
    const ui = yamlSection(metadata, 'interface');
    assert.match(fieldValue(ui, 'default_prompt') ?? '', new RegExp(`\\$${skillName}(?![a-z0-9-])`, 'u'), skillName);
    const description = fieldValue(ui, 'short_description');
    assert.ok(description?.trim() && [...description].length <= 64, skillName);
  }
}

function assertSkillClosure(skillName, files) {
  assert.ok(Object.hasOwn(files, 'README.md'), skillName);
  const expectedLicenses = skillLicenses[skillName];
  assert.ok(expectedLicenses?.length, `missing license expectation for ${skillName}`);
  for (const licenseFile of expectedLicenses) {
    assert.ok(Object.hasOwn(files, licenseFile), `${skillName} missing ${licenseFile}`);
  }
  const actualLicenses = Object.keys(files).filter((file) => /^LICENSE\.[^/]+\.txt$/u.test(file)).sort();
  assert.deepEqual(actualLicenses, [...expectedLicenses].sort(), `${skillName} unexpected license set`);
  assert.ok(!Object.keys(files).some((file) => /^(?:evals|reports)\//u.test(file)), `${skillName} leaked author-only files`);
  for (const [name, body] of Object.entries(files)) {
    if (!name.endsWith('.md')) continue;
    if (!name.includes('/')) assert.ok(['SKILL.md', 'README.md'].includes(name), `${skillName}/${name}`);
    assert.doesNotMatch(
      body,
      /<!--|@@[A-Z0-9_]+@@|\{\{aw\.include|\{\{aw\.agent:|--instructions-file|worker-instructions|workerProfile|arenaRunners|arenaCrossJudge|reviewAdversaries|diversityPolicy|(?:arena(?:Judge)?|review)Candidates/u,
      `${skillName}/${name}`,
    );
    assert.doesNotMatch(body, /\b(?:Antigravity|Codex|Claude)\b|inspect --executor native/u, `${skillName}/${name}`);
    if (name !== 'README.md') {
      assert.doesNotMatch(
        body,
        /routing(?:Mode|Rules|Scope)|default(?:Pool|Candidates)|(?:arena(?:Judge)?|review|verify)Pool|explicit-only|基座仅宿主原生护栏|仅显式执行器|未配置专属|遵守其统一裁决优先级|任务明确禁止外发材料时|由模型 ID 编码|宿主默认|后端默认|按基座策略自省择优|经自省|无固定(?:多候选|独立裁判|对抗)座次|`(?:simple|general|complex|advanced|deep)`|长上下文/u,
        `${skillName}/${name}`,
      );
    }
    assert.doesNotMatch(body, /\n{3,}/u, `${skillName}/${name}`);
    assert.doesNotMatch(
      body,
      /\b(?:verify-project|measure-performance|author-project-verification|dev-correct|dev-worker|dev-build|dev-arena|dev-breakdown|dev-spec|dev-review-code|dev-review-spec|dev-review-loop|dev-simplify-code|decision-shape|project-context|source-fidelity|decisions-template|shape-template)\b|playbooks\/feature\.md|builds\/<round>\/work\.md/u,
      `${skillName}/${name}`,
    );
    for (const [, reference] of body.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
      if (/^[a-z][a-z0-9+.-]*:/iu.test(reference) || reference.startsWith('#')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), reference.split('#', 1)[0]));
      assert.ok(Object.hasOwn(files, target), `${skillName}/${name} -> ${reference}`);
    }
    for (const [, reference] of body.matchAll(/`((?:references|assets|principles|playbooks|scripts)\/[\w./-]+\.(?:md|mjs))`/gu)) {
      assert.ok(Object.hasOwn(files, reference), `${skillName}/${name} -> ${reference}`);
    }
  }
}

// Test Value Gate: public manifest profile, static assembly capabilities, and fragment bindings are consumed by AW and downstream plugins.
test('declares the pure-static 15-Skill dev-workflow manifest with verifyPool, reviewPool and static assembly', () => {
  assert.deepEqual(manifest.platforms, platforms);
  assert.deepEqual(manifest.dependencies, ['decision-kit', 'human-content', 'agent-subagent', 'agent-orchestrate', 'agent-content-toolkit']);
  assert.deepEqual(manifest.interface.capabilities, ['Skills']);
  assert.equal(manifest.skills, './skills');
  assert.equal(manifest.artifacts, undefined);
  assert.equal(manifest.scripts?.artifacts, undefined);
  assert.equal(manifest.schemaVersion, 4);
  assert.equal(manifest.config.schemaVersion, 5);
  assert.deepEqual(Object.keys(manifest.config.fields).sort(), ['reviewPool', 'verifyPool']);
  assert.equal(sourceManifest.config.definitions, undefined);
  assert.deepEqual(Object.keys(sourceManifest.config.platforms ?? {}), []);

  for (const capability of [
    'aw.plugin-config-set.v1',
    'aw.plugin-config-set-suggestions.v1',
    'aw.plugin-config-platform-only.v3',
    'aw.plugin-config-platform-only.v4',
    'aw.plugin-config-summary.v3',
    'aw.plugin-config-summary.v4',
    'aw.plugin-config-nested-object-variants.v1',
    'aw.plugin-config-nested-object-suggestions.v1',
    'aw.plugin-config-cross-plugin-ref.v1',
    'aw.artifact-fragments.v1',
    'aw.plugin-build-config.v1',
    'aw.skill-static-assembly.v1',
  ]) {
    assert.ok(manifest.requires.aw.capabilities.includes(capability), capability);
  }

  assert.deepEqual(sourceManifest.config.presentation.summaries, {
    poolSummary: { $ref: 'agent-subagent#/config/presentation/summaries/poolSummary' },
    candidateSummary: { $ref: 'agent-subagent#/config/presentation/summaries/candidateSummary' },
  });
  for (const [fieldName, expectedHint] of [['verifyPool', 'standard'], ['reviewPool', 'strong']]) {
    const field = sourceManifest.config.fields[fieldName];
    assert.equal(field.properties.scope.$ref, 'agent-subagent#/config/definitions/poolScope');
    assert.equal(field.properties.candidates.items.$ref, 'agent-subagent#/config/definitions/candidateEntry');
    assert.equal(field.properties.candidates.items.suggestions.hint, expectedHint);
    assert.deepEqual(field.properties.candidates.validation, { minItems: 1, maxItems: 16 });
    assert.equal(field.properties.candidates.required, true);
  }

  assert.deepEqual(Object.keys(manifest.fragments).sort(), ['review-adversarial', 'review-independent', 'verify-independent']);
  for (const [slotName, expectedPoolKey] of [
    ['verify-independent', 'verifyPool'],
    ['review-independent', 'reviewPool'],
    ['review-adversarial', 'reviewPool'],
  ]) {
    assert.equal(manifest.fragments[slotName].plugin, 'agent-subagent');
    assert.equal(manifest.fragments[slotName].provider, 'candidate-pool');
    assert.deepEqual(manifest.fragments[slotName].configKeys, [expectedPoolKey]);
    assert.equal(manifest.fragments[slotName].params.poolKey, expectedPoolKey);
  }
  assert.match(manifest.fragments['verify-independent'].params.roleSuffix, /前端\/视觉专长/u);
  assert.match(manifest.fragments['verify-independent'].params.roleSuffix, /严禁修改产品源码/u);
  assert.equal(manifest.fragments['verify-independent'].params.noneEnding, '。');
  assert.equal(manifest.fragments['review-independent'].params.noneEnding, '。');

  assert.deepEqual(Object.keys(sourceManifest.buildConfig.skillIncludes).sort(), [
    'core-rules', 'design-playbook', 'implement-playbook', 'principles-design', 'principles-execution', 'research-playbook',
  ]);
  if (testContext) {
    assert.equal(manifest.buildConfig?.skillIncludes, undefined);
    assert.equal(manifest.buildConfig?.skillRuntimeFiles, undefined);
  }
});

const coreRules = (await readFile(path.join(sourceRoot, 'shared/core-rules.md'), 'utf8')).trimEnd();
const principlesDesign = (await readFile(path.join(sourceRoot, 'shared/principles-design.md'), 'utf8')).trimEnd();
const principlesExecution = (await readFile(path.join(sourceRoot, 'shared/principles-execution.md'), 'utf8')).trimEnd();
const coreDiscipline = `${coreRules}\n\n## 跨阶段工程判据（0 跳速查 + 按需单文件展开）\n\n${principlesDesign}\n${principlesExecution}`;
const designPrinciplesSection = `## 设计期工程判据（0 跳速查 + 按需单文件展开）\n\n${principlesDesign}`;
const designPrincipleFiles = (await readdir(path.join(sourceRoot, 'shared/principles/design')))
  .map((name) => `principles/${name}`).sort();
const executionPrincipleFiles = (await readdir(path.join(sourceRoot, 'shared/principles/execution')))
  .map((name) => `principles/${name}`).sort();
const allPrincipleFiles = [...designPrincipleFiles, ...executionPrincipleFiles].sort();
const sharedResearch = await readFile(path.join(sourceRoot, 'shared/research/playbooks/research.md'), 'utf8');
const sharedDesign = await readFile(path.join(sourceRoot, 'shared/design/playbooks/design.md'), 'utf8');
const sharedImplement = await readFile(path.join(sourceRoot, 'shared/implement/playbooks/implement.md'), 'utf8');

if (testContext) {
  for (const [label, skillsRoot, isGeneric] of [
    ['canonical', path.join(root, 'skills'), false],
    ['generic', path.join(root, 'generic/skills'), true],
  ]) {
    test(`${label}: built static bundle assembles all fifteen closed Skills with exact includes and projections`, async () => {
      const entries = (await readdir(skillsRoot, { withFileTypes: true }))
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort();
      assert.deepEqual(entries, [...skillNames].sort());

      const outputs = {};
      for (const skillName of entries) {
        const files = await collectFiles(path.join(skillsRoot, skillName));
        outputs[skillName] = files;
        assertMetadata(skillName, files, isGeneric);
        assertSkillClosure(skillName, files);
      }

      const workflow = outputs['dev-workflow'];
      const research = outputs['dev-research'];
      const design = outputs['dev-design'];
      const implement = outputs['dev-implement'];

      assert.equal(designPrincipleFiles.length, 11);
      assert.equal(executionPrincipleFiles.length, 5);
      assert.equal(allPrincipleFiles.length, 16);
      assert.ok(!Object.hasOwn(workflow, 'principles/subtract-before-adding.md'));

      const researchBody = sharedResearch.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      assert.ok(research['SKILL.md'].includes(researchBody), 'dev-research must inline shared research playbook');
      assert.ok(!Object.hasOwn(research, 'playbooks/research.md'), 'dev-research must not ship duplicate playbooks/research.md');
      assert.deepEqual(Object.keys(research).filter((name) => name.startsWith('principles/')), [], 'dev-research must not ship principles/');
      assert.deepEqual(Object.keys(research).filter((name) => name.startsWith('references/')), [], 'dev-research must not ship references/');
      assert.equal(workflow['playbooks/research.md'], sharedResearch);

      assert.ok(workflow['SKILL.md'].includes(coreDiscipline), 'dev-workflow must inline shared core-rules and 16 principles');
      assert.ok(implement['SKILL.md'].includes(coreDiscipline), 'dev-implement must inline shared core-rules and 16 principles');

      const implementBody = sharedImplement.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const implementCorePos = implement['SKILL.md'].indexOf(coreDiscipline);
      const implementBodyPos = implement['SKILL.md'].indexOf(implementBody);
      assert.ok(implementBodyPos > implementCorePos, 'dev-implement must inline implement playbook after core discipline');
      assert.ok(!Object.hasOwn(implement, 'playbooks/implement.md'));
      assert.equal(workflow['playbooks/implement.md'], sharedImplement);

      const designBody = sharedDesign.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const designPos = design['SKILL.md'].indexOf(designBody);
      const principlesPos = design['SKILL.md'].indexOf(designPrinciplesSection);
      assert.ok(principlesPos >= 0, 'dev-design must inline design-phase principles table');
      assert.ok(designPos > principlesPos, 'dev-design must place design-phase principles table before design stages');
      assert.ok(!Object.hasOwn(design, 'playbooks/design.md'));
      assert.equal(workflow['playbooks/design.md'], sharedDesign);

      assert.deepEqual(Object.keys(workflow).filter((name) => name.startsWith('principles/')).sort(), allPrincipleFiles);
      assert.deepEqual(Object.keys(implement).filter((name) => name.startsWith('principles/')).sort(), allPrincipleFiles);
      assert.deepEqual(Object.keys(design).filter((name) => name.startsWith('principles/')).sort(), designPrincipleFiles);
      for (const file of executionPrincipleFiles) {
        assert.ok(!Object.hasOwn(design, file), `dev-design must exclude execution-only ${file}`);
      }

      assert.deepEqual(
        Object.keys(workflow).filter((name) => name.startsWith('playbooks/')).sort(),
        [
          'playbooks/bug-fix.md',
          'playbooks/compose.md',
          'playbooks/design.md',
          'playbooks/hillclimb.md',
          'playbooks/implement.md',
          'playbooks/perf.md',
          'playbooks/refactor.md',
          'playbooks/research.md',
        ],
      );

      for (const file of [
        'references/workspace.md',
        'references/recovery.md',
        'references/parallel-worktree.md',
        'scripts/decision-log.mjs',
        'assets/plan-template.md',
        'assets/task-template.md',
        'assets/resume-template.md',
        'assets/implementation-task-template.md',
      ]) {
        assert.ok(Object.hasOwn(workflow, file), `dev-workflow missing ${file}`);
        assert.ok(Object.hasOwn(implement, file), `dev-implement missing ${file}`);
        assert.equal(workflow[file], implement[file], `dev-workflow and dev-implement diverged on ${file}`);
      }

      assert.ok(!Object.hasOwn(outputs['dev-formal-verify-author'], 'references/formal-check.md'));
      assert.ok(!Object.hasOwn(outputs['dev-verify'], 'references/formal-check.md'));
      assert.ok(!Object.hasOwn(outputs['dev-verify'], 'references/design-fidelity.md'));
      assert.ok(!Object.hasOwn(outputs['dev-verify'], 'references/ad-hoc-verification.md'));
      assert.ok(!Object.hasOwn(outputs['dev-verify-author'], 'references/formal-check.md'));

      assert.ok(outputs['dev-verify']['SKILL.md'].includes('{{aw.fragment:verify-independent}}'));
      assert.ok(outputs['dev-review']['SKILL.md'].includes('{{aw.fragment:review-independent}}'));
      assert.ok(outputs['dev-review']['references/adversarial-interrogate.md'].includes('{{aw.fragment:review-adversarial}}'));
      assert.ok(Object.hasOwn(outputs['dev-review'], 'references/code-smells.md'));
      assert.ok(!Object.hasOwn(outputs['dev-retro'], 'references/systemic-hardening.md'));

      assert.deepEqual(
        entries.filter((name) => Object.hasOwn(outputs[name], 'references/feedback-backlog.md')),
        [
          'dev-formal-verify-author',
          'dev-implement',
          'dev-retro',
          'dev-review',
          'dev-verify',
          'dev-verify-author',
          'dev-workflow',
        ],
      );
    });
  }
}

// Test Value Gate: execute the shipped append-only decision ledger, checking its file and exit status.
test('shipped decision ledger accepts implement phase, escapes literal flags, preserves history, and rejects invalid logs', async (t) => {
  const scriptSource = testContext
    ? path.join(root, 'skills/dev-implement/scripts/decision-log.mjs')
    : path.join(sourceRoot, 'shared/scripts/decision-log.mjs');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aw-dev-workflow-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, 'decision-log.mjs');
  const log = path.join(directory, 'decisions.tsv');
  await writeFile(script, await readFile(scriptSource, 'utf8'));

  const invoke = (command, ...args) => spawnSync(process.execPath, [script, command, log, ...args, '--json'], { encoding: 'utf8' });
  const success = (command, ...args) => {
    const result = invoke(command, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  assert.equal(success('init').created, true);
  const ts = '--ts=2026-01-01T00:00:00Z';
  const first = success('append', '--phase=implement', '--decision=--help', '--why', '--literal-argument', '--evidence=observed', '--result=-10%', ts);
  assert.equal(first.row.phase, 'implement');
  assert.equal(first.row.decision, "'--help");
  assert.equal(first.row.why, "'--literal-argument");
  assert.equal(first.row.result, '-10%');

  const literalHelp = success('append', '--phase=compose', '--decision', '--help', '--why', '-h', '--evidence=observed', '--result=ok', ts);
  assert.equal(literalHelp.row.decision, "'--help");
  assert.equal(literalHelp.row.why, "'-h");

  for (const args of [['--help'], ['append', '--help']]) {
    const help = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8' });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /^Usage:/u);
    assert.match(help.stdout, /\bimplement\b/u);
  }

  const previous = await readFile(log, 'utf8');
  assert.equal(success('init').created, false);
  const second = success('append', '--phase=compose', '--decision=metric', '--why=measured', '--evidence=observed', '--result=+15ms', ts);
  assert.equal(second.row.result, '+15ms');
  const third = success('append', '--phase=compose', '--decision=literal', '--why=recorded', '--evidence=observed', '--result==1+1', ts);
  assert.equal(third.row.result, "'=1+1");
  assert.ok((await readFile(log, 'utf8')).startsWith(previous));
  assert.equal(success('check').rowCount, 4);
  assert.deepEqual(success('tail', '--n=2').rows, [second.row, third.row]);

  const beforeFailure = await readFile(log, 'utf8');
  assert.equal(invoke('append', '--phase=missing-required').status, 2);
  assert.equal(await readFile(log, 'utf8'), beforeFailure);
  await writeFile(log, `${beforeFailure}invalid\n`);
  assert.equal(invoke('check').status, 1);

  const headerWithoutNewline = beforeFailure.split('\n', 1)[0];
  await writeFile(log, headerWithoutNewline);
  assert.equal(success('check').rowCount, 0);
  success('append', '--phase=compose', '--decision=first', '--why=recorded', '--evidence=observed', '--result=ok', ts);
  assert.equal(success('check').rowCount, 1);
  const rowWithoutNewline = (await readFile(log, 'utf8')).slice(0, -1);
  await writeFile(log, rowWithoutNewline);
  assert.equal(success('check').rowCount, 1);
  success('append', '--phase=compose', '--decision=second', '--why=recorded', '--evidence=observed', '--result=ok', ts);
  assert.equal(success('check').rowCount, 2);
  assert.ok((await readFile(log, 'utf8')).startsWith(`${rowWithoutNewline}\n`));

  for (const command of ['tail', 'check']) {
    const ioError = spawnSync(process.execPath, [script, command, directory, '--json'], { encoding: 'utf8' });
    assert.equal(ioError.status, 1);
    const payload = JSON.parse(ioError.stderr);
    assert.equal(payload.ok, false);
    assert.equal(typeof payload.error, 'string');
  }
});
