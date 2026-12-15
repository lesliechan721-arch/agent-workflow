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
  assert.deepEqual(manifest.dependencies, ['decision-kit', 'web-feedback', 'human-content', 'agent-subagent', 'agent-orchestrate', 'agent-content-toolkit', 'agent-skill-toolkit']);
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
    'aw.plugin-config-platform-only.v3',
    'aw.plugin-config-summary.v3',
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
  for (const [slotName, expectedPoolKey, targetTier] of [
    ['verify-independent', 'verifyPool', 'standard'],
    ['review-independent', 'reviewPool', 'strong'],
    ['review-adversarial', 'reviewPool', 'frontier'],
  ]) {
    assert.equal(manifest.fragments[slotName].plugin, 'agent-subagent');
    assert.equal(manifest.fragments[slotName].provider, 'candidate-pool');
    assert.deepEqual(manifest.fragments[slotName].configKeys, [expectedPoolKey]);
    assert.equal(manifest.fragments[slotName].params.poolKey, expectedPoolKey);
    assert.equal(manifest.fragments[slotName].params.targetTier, targetTier);
  }
  for (const unused of [
    'aw.plugin-config-set.v1',
    'aw.plugin-config-set-suggestions.v1',
    'aw.plugin-config-platform-only.v4',
    'aw.plugin-config-summary.v4',
  ]) {
    assert.ok(!manifest.requires.aw.capabilities.includes(unused), unused);
  }
  if (testContext) {
    for (const field of Object.values(manifest.config.fields)) {
      const candidate = field.properties.candidates.items;
      assert.deepEqual(candidate.suggestions.targets, ['model', 'minEffort', 'maxEffort']);
      for (const bound of ['minEffort', 'maxEffort']) {
        const nativeBound = candidate.variants.cases.native.properties[bound];
        assert.equal(nativeBound.platformOnly, true);
        assert.equal(nativeBound.suggestions.provider, 'executor-effort');
        assert.equal(nativeBound.suggestions.plugin, 'agent-subagent');
        assert.deepEqual(nativeBound.suggestions.dependsOn, ['executor', 'model']);
      }
    }
  }
  assert.match(manifest.fragments['verify-independent'].params.roleSuffix, /前端\/视觉专长/u);
  assert.match(manifest.fragments['verify-independent'].params.roleSuffix, /严禁修改产品源码/u);
  assert.equal(manifest.fragments['verify-independent'].params.noneEnding, '。');
  assert.equal(manifest.fragments['review-independent'].params.noneEnding, '。');

  assert.deepEqual(sourceManifest.buildConfig.runtimeExports, [
    {
      name: 'feedback-backlog-protocol',
      source: './shared/references/feedback-backlog.md',
      requires: { aw: { capabilities: [] } },
    },
  ]);
  assert.deepEqual(Object.keys(sourceManifest.buildConfig.skillIncludes).sort(), [
    'core-rules', 'design-playbook', 'implement-playbook', 'principles-design', 'principles-execution', 'research-playbook', 'retro-playbook',
  ]);
  if (testContext) {
    assert.equal(manifest.buildConfig?.skillIncludes, undefined);
    assert.equal(manifest.buildConfig?.skillRuntimeFiles, undefined);
  }
});

const coreRules = (await readFile(path.join(sourceRoot, 'shared/core-rules.md'), 'utf8')).trimEnd();
const principlesDesign = (await readFile(path.join(sourceRoot, 'shared/principles-design.md'), 'utf8')).trimEnd();
const principlesExecution = (await readFile(path.join(sourceRoot, 'shared/principles-execution.md'), 'utf8')).trimEnd();
const allPrinciplesSection = `## 跨阶段工程判据（0 跳速查 + 按需单文件展开）\n\n${principlesDesign}\n${principlesExecution}`;
const designPrinciplesSection = `## 设计期工程判据（0 跳速查 + 按需单文件展开）\n\n${principlesDesign}`;
const designPrincipleFiles = (await readdir(path.join(sourceRoot, 'shared/principles/design')))
  .map((name) => `principles/${name}`).sort();
const executionPrincipleFiles = (await readdir(path.join(sourceRoot, 'shared/principles/execution')))
  .map((name) => `principles/${name}`).sort();
const allPrincipleFiles = [...designPrincipleFiles, ...executionPrincipleFiles].sort();
const sharedResearch = await readFile(path.join(sourceRoot, 'shared/research/playbooks/research.md'), 'utf8');
const sharedDesign = await readFile(path.join(sourceRoot, 'shared/design/playbooks/design.md'), 'utf8');
const sharedImplement = await readFile(path.join(sourceRoot, 'shared/implement/playbooks/implement.md'), 'utf8');
const sharedRetro = await readFile(path.join(sourceRoot, 'shared/retro/playbooks/retro.md'), 'utf8');
const sharedBacklog = await readFile(path.join(sourceRoot, 'shared/references/feedback-backlog.md'), 'utf8');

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
      const retro = outputs['dev-retro'];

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

      const workflowCorePos = workflow['SKILL.md'].indexOf(coreRules);
      const workflowPrinciplesPos = workflow['SKILL.md'].indexOf(allPrinciplesSection);
      assert.ok(workflowCorePos >= 0 && workflowPrinciplesPos > workflowCorePos, 'dev-workflow must inline shared core-rules before 16 principles');
      assert.match(workflow['SKILL.md'], /不在开发内越权扩围/u, 'dev-workflow must carry dev-task hardening scope fence in entry rule');
      assert.doesNotMatch(workflow['SKILL.md'], /当前入口(?:自带|无)复盘路线|否则提示用户显式启动 `dev-retro`/u);

      const implementBody = sharedImplement.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const implementCorePos = implement['SKILL.md'].indexOf(coreRules);
      const implementPrinciplesPos = implement['SKILL.md'].indexOf(allPrinciplesSection);
      const implementBodyPos = implement['SKILL.md'].indexOf(implementBody);
      assert.ok(implementCorePos >= 0 && implementPrinciplesPos > implementCorePos, 'dev-implement must inline shared core-rules before 16 principles');
      assert.ok(implementBodyPos > implementPrinciplesPos, 'dev-implement must inline implement playbook after 16 principles');
      assert.match(implement['SKILL.md'], /不在实现任务内越权扩围/u, 'dev-implement must carry implementation hardening scope fence in entry rule');
      assert.match(implement['SKILL.md'], /点名特定卡片 `ID`[\s\S]*删卡回显/u, 'dev-implement must retain named-card deletion closeout');
      assert.doesNotMatch(implement['SKILL.md'], /当前入口(?:自带|无)复盘路线/u);
      assert.ok(!Object.hasOwn(implement, 'playbooks/implement.md'));
      assert.equal(workflow['playbooks/implement.md'], sharedImplement);

      const retroBody = sharedRetro.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const retroDisciplinePos = retro['SKILL.md'].indexOf('## 核心纪律');
      const retroPrinciplesPos = retro['SKILL.md'].indexOf(allPrinciplesSection);
      const retroBodyPos = retro['SKILL.md'].indexOf(retroBody);
      assert.ok(retroDisciplinePos >= 0 && retroPrinciplesPos > retroDisciplinePos, 'dev-retro must place tailored core discipline before 16 principles');
      assert.ok(retroBodyPos > retroPrinciplesPos, 'dev-retro must inline retro playbook after 16 principles');
      assert.doesNotMatch(
        retro['SKILL.md'],
        /授权内可逆工程实施直接推进|高于任何默认自主推进条款|不在(?:本|实现)任务内(?:越权)?扩围|提示用户(?:经 `dev-workflow` 复盘或|否则)?显式启动 `dev-retro`|由积压分诊路线进入|且与本轮相关|全量 5 类整理提示使用/u,
        'dev-retro must not inline conflicting autonomous-dev, dangling override, unreachable route, or self-referential rules',
      );
      assert.match(retro['SKILL.md'], /按确认更新既有卡片状态/u, 'retro stage 2 must cover existing-card state transitions');
      assert.match(
        workflow['playbooks/backlog.md'],
        /刷新条件中的 `<base-sha>` 为当前 `HEAD`/u,
        'backlog triage must refresh base-sha for undelivered spec-anchored deferred cards',
      );
      assert.doesNotMatch(
        retro['principles/encode-lessons-in-structure.md'],
        /dev-retro|dev-workflow|不在(?:本|实现)任务内(?:越权)?扩围/u,
        'encode-lessons-in-structure principle must remain entry-agnostic without workflow routing',
      );
      assert.match(
        retro['principles/encode-lessons-in-structure.md'],
        /克制线与写范围边界/u,
        'encode-lessons-in-structure must co-locate entry-agnostic write-scope restraint',
      );
      assert.ok(!Object.hasOwn(retro, 'playbooks/retro.md'), 'dev-retro must not ship duplicate playbooks/retro.md');
      assert.equal(workflow['playbooks/retro.md'], sharedRetro);

      const designBody = sharedDesign.replace(/^#[^\r\n]*\r?\n+/u, '').trimEnd();
      const designPos = design['SKILL.md'].indexOf(designBody);
      const principlesPos = design['SKILL.md'].indexOf(designPrinciplesSection);
      assert.ok(principlesPos >= 0, 'dev-design must inline design-phase principles table');
      assert.ok(designPos > principlesPos, 'dev-design must place design-phase principles table before design stages');
      assert.ok(!Object.hasOwn(design, 'playbooks/design.md'));
      assert.equal(workflow['playbooks/design.md'], sharedDesign);

      assert.deepEqual(Object.keys(workflow).filter((name) => name.startsWith('principles/')).sort(), allPrincipleFiles);
      assert.deepEqual(Object.keys(implement).filter((name) => name.startsWith('principles/')).sort(), allPrincipleFiles);
      assert.deepEqual(Object.keys(retro).filter((name) => name.startsWith('principles/')).sort(), allPrincipleFiles);
      assert.deepEqual(Object.keys(design).filter((name) => name.startsWith('principles/')).sort(), designPrincipleFiles);
      for (const file of executionPrincipleFiles) {
        assert.ok(!Object.hasOwn(design, file), `dev-design must exclude execution-only ${file}`);
      }

      assert.deepEqual(
        Object.keys(workflow).filter((name) => name.startsWith('playbooks/')).sort(),
        [
          'playbooks/backlog.md',
          'playbooks/bug-fix.md',
          'playbooks/compose.md',
          'playbooks/design.md',
          'playbooks/hillclimb.md',
          'playbooks/implement.md',
          'playbooks/perf.md',
          'playbooks/refactor.md',
          'playbooks/research.md',
          'playbooks/retro.md',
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
      assert.doesNotMatch(sharedBacklog, /\|\s*ID\s*\|\s*日期\s*\|\s*来源\s*\|/u);
      assert.match(sharedBacklog, /<open \| deferred>/u);
      assert.match(sharedBacklog, /重看条件/u);
      assert.match(sharedBacklog, /复核谓词/u);
      assert.match(sharedBacklog, /中性语义：`retro`[\s\S]*`skill`[\s\S]*`verify`[\s\S]*`formal`[\s\S]*`debt`/u);
      assert.match(sharedBacklog, /不静默改写卡头/u);
      assert.match(sharedBacklog, /后续可通过工程工作流（如 dev-workflow 整理 backlog）/u);
      for (const consumer of [
        'dev-formal-verify-author',
        'dev-implement',
        'dev-retro',
        'dev-review',
        'dev-verify',
        'dev-verify-author',
        'dev-workflow',
      ]) {
        assert.equal(outputs[consumer]['references/feedback-backlog.md'], sharedBacklog, `${consumer} backlog protocol mismatch`);
      }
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

  for (const args of [['--help'], ['append', '--help'], ['list', '--help']]) {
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

  const badCommand = spawnSync(process.execPath, [script, 'list', '--log', log], { encoding: 'utf8' });
  assert.equal(badCommand.status, 2);
  assert.match(badCommand.stderr, /Unknown command "list"\. Valid commands: init, append, tail, check\./u);
  assert.match(badCommand.stderr, /Usage:/u);
  assert.match(badCommand.stderr, /decision-log\.mjs tail <file> \[--n <count>\]/u);

  const missingPositional = spawnSync(process.execPath, [script, 'append', '--log', log, '--stage', 'review'], { encoding: 'utf8' });
  assert.equal(missingPositional.status, 2);
  assert.match(missingPositional.stderr, /Command "append" requires exactly one <file> argument\./u);
  assert.match(missingPositional.stderr, /Usage: node scripts\/decision-log\.mjs append <file> --phase <text> --decision <text> --why <text> --evidence <text> --result <text>/u);

  const badTailFlag = spawnSync(process.execPath, [script, 'tail', log, '--limit', '5'], { encoding: 'utf8' });
  assert.equal(badTailFlag.status, 2);
  assert.match(badTailFlag.stderr, /Unknown flag --limit for tail\./u);
  assert.match(badTailFlag.stderr, /Usage: node scripts\/decision-log\.mjs tail <file> \[--n <count>\] \[--json\]/u);

  const badTailFlagJson = spawnSync(process.execPath, [script, 'tail', log, '--limit', '5', '--json'], { encoding: 'utf8' });
  assert.equal(badTailFlagJson.status, 2);
  const badPayload = JSON.parse(badTailFlagJson.stderr);
  assert.equal(badPayload.ok, false);
  assert.match(badPayload.error, /Unknown flag --limit for tail\./u);
  assert.match(badPayload.usage, /decision-log\.mjs tail <file> \[--n <count>\]/u);

  const badCheckBoolFlag = spawnSync(process.execPath, [script, 'check', log, '--verbose'], { encoding: 'utf8' });
  assert.equal(badCheckBoolFlag.status, 2);
  assert.match(badCheckBoolFlag.stderr, /Unknown flag --verbose for check\./u);
  assert.match(badCheckBoolFlag.stderr, /Usage: node scripts\/decision-log\.mjs check <file> \[--json\]/u);

  const badInitBoolFlagJson = spawnSync(process.execPath, [script, 'init', log, '--force', '--json'], { encoding: 'utf8' });
  assert.equal(badInitBoolFlagJson.status, 2);
  const badInitPayload = JSON.parse(badInitBoolFlagJson.stderr);
  assert.equal(badInitPayload.ok, false);
  assert.match(badInitPayload.error, /Unknown flag --force for init\./u);
  assert.match(badInitPayload.usage, /decision-log\.mjs init <file> \[--json\]/u);

  const badUnknownEquals = spawnSync(process.execPath, [script, 'append', log, '--unknown='], { encoding: 'utf8' });
  assert.equal(badUnknownEquals.status, 2);
  assert.match(badUnknownEquals.stderr, /Unknown flag --unknown for append\./u);

  const missingPhaseValue = spawnSync(process.execPath, [script, 'append', log, '--phase', '--json'], { encoding: 'utf8' });
  assert.equal(missingPhaseValue.status, 2);
  const missingPhasePayload = JSON.parse(missingPhaseValue.stderr);
  assert.equal(missingPhasePayload.ok, false);
  assert.match(missingPhasePayload.error, /Flag --phase requires a value\./u);
  assert.match(missingPhasePayload.usage, /decision-log\.mjs append <file>/u);

  const badCommandJson = spawnSync(process.execPath, [script, 'list', '--json'], { encoding: 'utf8' });
  assert.equal(badCommandJson.status, 2);
  const badCommandPayload = JSON.parse(badCommandJson.stderr);
  assert.equal(badCommandPayload.ok, false);
  assert.match(badCommandPayload.error, /Unknown command "list"\./u);
  assert.match(badCommandPayload.usage, /^node scripts\/decision-log\.mjs init <file>/u);

  const helpAfterUnknownFlag = spawnSync(process.execPath, [script, 'append', '--unknown', '--help'], { encoding: 'utf8' });
  assert.equal(helpAfterUnknownFlag.status, 0, helpAfterUnknownFlag.stderr);
  assert.match(helpAfterUnknownFlag.stdout, /^Usage:/u);
});

test('decision-log supports --file <path> and --file=<path> aliases and rejects invalid --file combinations', async (t) => {
  const scriptSource = testContext
    ? path.join(root, 'skills/dev-implement/scripts/decision-log.mjs')
    : path.join(sourceRoot, 'shared/scripts/decision-log.mjs');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aw-dev-workflow-ledger-file-flag-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, 'decision-log.mjs');
  const logSpace = path.join(directory, 'space-decisions.tsv');
  const logEquals = path.join(directory, 'equals-decisions.tsv');
  await writeFile(script, await readFile(scriptSource, 'utf8'));

  const runJson = (args) => {
    const result = spawnSync(process.execPath, [script, ...args, '--json'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };

  assert.equal(runJson(['init', '--file', logSpace]).created, true);
  const appendedSpace = runJson([
    'append',
    '--file',
    logSpace,
    '--phase=implement',
    '--decision=use-flag',
    '--why=alias-test',
    '--evidence=observed',
    '--result=ok',
    '--ts=2026-01-01T00:00:00Z',
  ]);
  assert.equal(appendedSpace.file, logSpace);
  assert.equal(appendedSpace.row.decision, 'use-flag');
  assert.equal(runJson(['check', '--file', logSpace]).rowCount, 1);
  assert.deepEqual(runJson(['tail', '--file', logSpace, '--n=1']).rows, [appendedSpace.row]);

  assert.equal(runJson(['init', `--file=${logEquals}`]).created, true);
  const appendedEquals = runJson([
    'append',
    `--file=${logEquals}`,
    '--phase=compose',
    '--decision=use-equals',
    '--why=alias-test',
    '--evidence=observed',
    '--result=ok',
    '--ts=2026-01-01T00:00:01Z',
  ]);
  assert.equal(appendedEquals.file, logEquals);
  assert.equal(appendedEquals.row.decision, 'use-equals');
  assert.equal(runJson(['check', `--file=${logEquals}`]).rowCount, 1);
  assert.deepEqual(runJson(['tail', `--file=${logEquals}`, '--n', '1']).rows, [appendedEquals.row]);

  const emptyEqualsText = spawnSync(process.execPath, [script, 'init', '--file='], { encoding: 'utf8' });
  assert.equal(emptyEqualsText.status, 2);
  assert.match(emptyEqualsText.stderr, /Flag --file requires a non-empty value\./u);
  assert.match(emptyEqualsText.stderr, /Usage: node scripts\/decision-log\.mjs init <file> \[--json\]/u);

  const emptyEqualsJson = spawnSync(process.execPath, [script, 'init', '--file=', '--json'], { encoding: 'utf8' });
  assert.equal(emptyEqualsJson.status, 2);
  const emptyEqualsPayload = JSON.parse(emptyEqualsJson.stderr);
  assert.equal(emptyEqualsPayload.ok, false);
  assert.match(emptyEqualsPayload.error, /Flag --file requires a non-empty value\./u);
  assert.match(emptyEqualsPayload.usage, /decision-log\.mjs init <file> \[--json\]/u);

  const missingFileValText = spawnSync(process.execPath, [script, 'check', '--file'], { encoding: 'utf8' });
  assert.equal(missingFileValText.status, 2);
  assert.match(missingFileValText.stderr, /Flag --file requires a value\./u);
  assert.match(missingFileValText.stderr, /Usage: node scripts\/decision-log\.mjs check <file> \[--json\]/u);

  const missingFileValJson = spawnSync(process.execPath, [script, 'check', '--file', '--json'], { encoding: 'utf8' });
  assert.equal(missingFileValJson.status, 2);
  const missingFileValPayload = JSON.parse(missingFileValJson.stderr);
  assert.equal(missingFileValPayload.ok, false);
  assert.match(missingFileValPayload.error, /Flag --file requires a value\./u);
  assert.match(missingFileValPayload.usage, /decision-log\.mjs check <file> \[--json\]/u);

  const bothText = spawnSync(process.execPath, [script, 'tail', logSpace, '--file', logSpace], { encoding: 'utf8' });
  assert.equal(bothText.status, 2);
  assert.match(bothText.stderr, /cannot accept both a positional <file> argument and --file\./u);
  assert.match(bothText.stderr, /Usage: node scripts\/decision-log\.mjs tail <file> \[--n <count>\] \[--json\]/u);

  const bothJson = spawnSync(process.execPath, [script, 'append', logSpace, `--file=${logEquals}`, '--json'], { encoding: 'utf8' });
  assert.equal(bothJson.status, 2);
  const bothPayload = JSON.parse(bothJson.stderr);
  assert.equal(bothPayload.ok, false);
  assert.match(bothPayload.error, /cannot accept both a positional <file> argument and --file\./u);
  assert.match(bothPayload.usage, /decision-log\.mjs append <file>/u);

  // P3 · A3: space-separated --file must reject -h, --help, or any --* token without creating files
  const workDir = await mkdtemp(path.join(directory, 'isolated-'));
  for (const badNext of ['--help', '-h', '--phase=impl', '--file=c']) {
    const res = spawnSync(process.execPath, [script, 'init', '--file', badNext, '--json'], {
      cwd: workDir,
      encoding: 'utf8',
    });
    assert.equal(res.status, 2, `expected exit 2 for --file ${badNext}, got ${res.status}: ${res.stderr}`);
    const payload = JSON.parse(res.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Flag --file requires a value\./u);
    assert.match(payload.usage, /decision-log\.mjs init <file> \[--json\]/u);
    assert.deepEqual(await readdir(workDir), [], `unexpected file created for --file ${badNext}`);
  }

  // P3 · duplicate --file: multiple --file flags must be rejected with exit 2 + usage and create no files
  for (const dupArgs of [
    ['init', '--file', 'a', '--file=b', '--json'],
    ['init', '--file', '  ', '--file', 'd', '--json'],
    ['init', '--file=a', '--file', 'b', '--json'],
    ['init', '--file=a', '--file=b', '--json'],
  ]) {
    const res = spawnSync(process.execPath, [script, ...dupArgs], {
      cwd: workDir,
      encoding: 'utf8',
    });
    assert.equal(res.status, 2, `expected exit 2 for ${dupArgs.join(' ')}, got ${res.status}: ${res.stderr}`);
    const payload = JSON.parse(res.stderr);
    assert.equal(payload.ok, false);
    assert.match(payload.error, /Flag --file cannot be specified more than once\./u);
    assert.match(payload.usage, /decision-log\.mjs init <file> \[--json\]/u);
    assert.deepEqual(await readdir(workDir), [], `unexpected file created for ${dupArgs.join(' ')}`);
  }

  // Literal leading-dash filename via --file=<path> works as intended
  const literalDashRes = spawnSync(process.execPath, [script, 'init', '--file=--literal.tsv', '--json'], {
    cwd: workDir,
    encoding: 'utf8',
  });
  assert.equal(literalDashRes.status, 0, literalDashRes.stderr);
  assert.equal(JSON.parse(literalDashRes.stdout).created, true);
  assert.deepEqual(await readdir(workDir), ['--literal.tsv']);

  // P3 · B2: ordinary text flags preserve literal "--file" as a value (backward compatibility)
  const compatLog = path.join(directory, 'compat-literal-file.tsv');
  const compatAppend = runJson([
    'append',
    compatLog,
    '--phase=p',
    '--decision',
    '--file',
    '--why=w',
    '--evidence=e',
    '--result=r',
    '--ts=2026-01-01T00:00:02Z',
  ]);
  assert.equal(compatAppend.row.decision, "'--file");
  assert.equal(runJson(['check', compatLog]).rowCount, 1);
});
