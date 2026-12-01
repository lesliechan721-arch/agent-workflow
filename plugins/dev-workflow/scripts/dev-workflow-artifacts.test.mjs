import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { renderArtifactPlan } from './render-artifacts.mjs';

// plugin:test runs the real bundle, whose Skill roots exclude author-only evals and reports.
const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, '.agents-plugin/plugin.json'), 'utf8'));
const testContext = process.env.AW_PLUGIN_CONTEXT
  ? JSON.parse(await readFile(process.env.AW_PLUGIN_CONTEXT, 'utf8'))
  : undefined;
const sourceManifest = testContext
  ? JSON.parse(await readFile(path.join(testContext.sourceRoot, '.agents-plugin/plugin.json'), 'utf8'))
  : manifest;
const platforms = ['codex', 'claude', 'antigravity', 'cursor', 'opencode', 'pi', 'copilot', 'grok', 'generic'];
const manualSkills = ['dev-workflow', 'dev-design', 'dev-correct', 'dev-verify-author'];
const skillNames = [...manualSkills, 'dev-investigate', 'dev-debug', 'dev-architect', 'dev-arena', 'dev-tdd', 'dev-review', 'dev-verify', 'dev-benchmark'];
const fields = ['arenaPool', 'arenaJudgePool', 'reviewPool'];
const configured = {
  arenaPool: {
    scope: 'prefer',
    candidates: [
      { model: 'fixture-candidate-native' },
      { executor: 'fixture-external', model: 'fixture-candidate-external', reasoningEffort: 'high', useWhen: 'A|B\n<C>' },
    ],
  },
  arenaJudgePool: {
    scope: 'strict',
    candidates: [
      { executor: 'fixture-judge', model: 'fixture-judge-model', reasoningEffort: 'max' },
      { executor: 'fixture-other-judge' },
    ],
  },
  reviewPool: {
    scope: 'strict',
    candidates: [
      { executor: 'native', model: 'fixture-review-native', reasoningEffort: 'medium' },
      { executor: 'fixture-review-external', model: 'other-model', useWhen: 'complex review' },
    ],
  },
};
const kinds = ['skill', 'agent', 'mcp', 'hook', 'instruction'];

// Offline V3 profile fixture, not a claim of native-client execution qualification.
function context(platform, values, allowedOutputKinds = ['skill'], scope = 'user') {
  const generic = platform === 'generic';
  const agentNamingMode = ['opencode', 'generic'].includes(platform) ? 'unsupported' : platform === 'claude' ? 'host-plugin' : 'aw-prefix';
  const filePrefix = agentNamingMode === 'aw-prefix' ? 'aw-fixture-dev-workflow-' : '';
  const supported = { status: 'supported', reasonCodes: [] };
  const unsupported = { status: 'unsupported', reasonCodes: ['interface-unsupported'] };
  const kindFacts = Object.fromEntries(kinds.map((kind) => {
    if ((generic && kind !== 'skill') || (platform === 'opencode' && kind === 'agent')) {
      return [kind, { ...unsupported, delivery: [] }];
    }
    const supplement = (platform === 'codex' && kind === 'agent') || (platform === 'grok' && kind === 'instruction');
    const delivery = generic ? 'generic-files' : supplement ? 'managed-host-resource'
      : ['opencode', 'pi'].includes(platform) ? 'native-extension' : 'native-package';
    return [kind, { ...supported, delivery: [delivery] }];
  }));
  return {
    schemaVersion: 3, surface: 'agent-plugin', platform, scope, allowedOutputKinds,
    plugin: { pluginId: 'fixture/dev-workflow', name: 'dev-workflow', version: manifest.version },
    config: {
      schema: manifest.config, values,
      sources: Object.fromEntries(fields.map((field) => [field, Object.hasOwn(values, field) ? 'platform' : 'missing'])),
      issues: [],
    },
    changedConfigKeys: [], previousComponents: [],
    resources: ['./shared', ...skillNames.map((name) => `./skills/${name}`)].map((name) => ({
      kind: 'bundle', name, root: path.join(root, name), digest: `sha256:${'0'.repeat(64)}`,
    })),
    agentNaming: { mode: agentNamingMode, filePrefix, invocationPrefix: agentNamingMode === 'host-plugin' ? 'dev-workflow:' : filePrefix },
    platformCapabilities: {
      schemaVersion: 3, platform, scope, basis: 'profile', agentNamingMode,
      kinds: kindFacts,
      features: {
        'skill.invocation.manual': generic ? unsupported : { ...supported, values: ['claude', 'copilot', 'grok'].includes(platform) ? ['false', 'true'] : ['true'] },
        'skill.invocation.model': generic ? unsupported : { ...supported, values: ['false', 'true'] },
      },
    },
  };
}

// Test Value Gate: configuration consumers depend on the public manifest profile contract.
test('declares the 12-Skill dynamic plugin and three optional common candidate pools', () => {
  assert.deepEqual(manifest.platforms, platforms);
  assert.deepEqual(manifest.dependencies, ['decision-kit', 'human-content', 'agent-subagent']);
  assert.deepEqual(manifest.interface.capabilities, ['Skills']);
  assert.equal(manifest.skills, undefined);
  assert.equal(manifest.schemaVersion, 4);
  assert.equal(manifest.config.schemaVersion, 5);
  assert.deepEqual(manifest.artifacts.configKeys, fields);
  assert.deepEqual(Object.keys(manifest.config.fields), fields);
  const { definitions } = sourceManifest.config;
  const { fields: declared } = manifest.config;
  for (const field of Object.values(declared)) {
    assert.equal(field.type, 'object');
    assert.notEqual(field.platformOnly, true);
    assert.notEqual(field.required, true);
    assert.equal(field.default, undefined);
  }
  assert.deepEqual(Object.keys(sourceManifest.config.platforms ?? {}), []);
  for (const capability of [
    'aw.plugin-config-platform-only.v2', 'aw.plugin-config-platform-only.v3',
    'aw.plugin-config-summary.v2', 'aw.plugin-config-summary.v3',
    'aw.plugin-config-nested-object-variants.v1', 'aw.plugin-config-nested-object-suggestions.v1',
  ]) {
    assert.ok(manifest.requires.aw.capabilities.includes(capability), capability);
  }
  assert.equal(manifest.config.presentation.summaries.candidateSummary.omitMissing, true);
  assert.deepEqual(definitions.agentExecutor.valueRef, {
    plugin: 'agent-subagent', field: 'subagentCommands', key: 'key', include: ['native'],
  });
  assert.deepEqual(definitions.agentExecutor.clearsOnChange, ['model', 'reasoningEffort']);
  const candidate = definitions.candidateEntry;
  for (const [key, hint, limit, recommendation] of [['arenaPool', 'strong', 16, 'prefer'], ['arenaJudgePool', 'deep', 8, 'strict'], ['reviewPool', 'strong', 16, 'prefer']]) {
    const { candidates: field, scope } = declared[key].properties;
    const scopeField = testContext ? scope : definitions[scope.$ref.split('/').at(-1)];
    assert.equal(scopeField.required, true);
    assert.deepEqual(scopeField.choices.presets.filter((choice) => choice.recommended).map((choice) => choice.value), [recommendation]);
    assert.deepEqual(field.validation, { minItems: 1, maxItems: limit });
    assert.equal(field.required, true);
    const sourceItem = sourceManifest.config.fields[key].properties.candidates.items;
    assert.equal(sourceItem.$ref, '#/config/definitions/candidateEntry');
    const item = testContext ? field.items : candidate;
    const { plugin, provider, hint: actualHint, dependsOn, targets } = (field.items.suggestions ?? item.suggestions);
    assert.deepEqual({ plugin, provider, hint: actualHint, dependsOn, targets }, {
      plugin: 'agent-subagent', provider: 'executor-model-profile', hint, dependsOn: ['executor'], targets: ['model', 'reasoningEffort'],
    });
    assert.equal(item.variants.discriminator, 'executor');
    assert.equal(item.variants.missing, 'native');
    for (const property of ['model', 'reasoningEffort']) {
      assert.equal(item.variants.cases.native.properties[property].platformOnly, true);
      assert.notEqual(item.variants.otherwise.properties[property].platformOnly, true);
    }
    // The installed bundle has expanded the author's local $refs.
    if (testContext) {
      assert.deepEqual(item.properties.executor.valueRef, definitions.agentExecutor.valueRef);
      assert.deepEqual(item.properties.executor.clearsOnChange, definitions.agentExecutor.clearsOnChange);
      for (const properties of [item.variants.cases.native.properties, item.variants.otherwise.properties]) {
        assert.deepEqual(properties.model.suggestions, definitions.agentModel.suggestions);
        assert.deepEqual(properties.reasoningEffort.suggestions, definitions.agentReasoningEffort.suggestions);
      }
    }
    assert.equal(item.properties.useWhen.type, 'string');
    assert.deepEqual(manifest.config.presentation.fieldViews[key], {
      summary: 'poolSummary', propertyViews: { candidates: { itemSummary: 'candidateSummary' } },
    });
  }
});

async function materializedFiles(component) {
  return Object.fromEntries(await Promise.all(Object.entries(component.content.files).map(async ([name, resource]) => {
    assert.ok(!path.posix.isAbsolute(name) && !name.includes('\\') && !name.split('/').some((segment) => segment === '..' || segment === ''), name);
    assert.ok(!/^(?:evals|reports)\//u.test(name), `${component.name} -> author-only ${name}`);
    if ('text' in resource) {
      assert.equal(typeof resource.text, 'string');
      return [name, resource.text];
    }
    assert.equal(resource.source.kind, 'bundle');
    const source = resource.source.path;
    assert.ok(manifest.artifacts.sourceDirs.some((directory) => source.startsWith(`${directory.replace(/^\.\//u, '')}/`)), source);
    assert.ok(!path.posix.isAbsolute(source) && !source.includes('\\') && !source.split('/').includes('..'), source);
    return [name, await readFile(path.join(root, source), 'utf8')];
  })));
}

function assertSkillClosure(skillName, files, platform) {
  assert.ok(Object.hasOwn(files, 'README.md'), skillName);
  for (const [name, body] of Object.entries(files)) {
    if (!name.endsWith('.md')) continue;
    if (!name.includes('/')) assert.ok(['SKILL.md', 'README.md'].includes(name), `${skillName}/${name}`);
    // Static contract exception: unresolved placeholders or internal routing details in a published Skill can break its instructions; behavior test is not suitable because consumers read the rendered Markdown itself.
    assert.doesNotMatch(body, /<!--|@@[A-Z0-9_]+@@|\{\{aw\.agent:|--instructions-file|worker-instructions|workerProfile|arenaRunners|arenaCrossJudge|reviewAdversaries|diversityPolicy|(?:arena(?:Judge)?|review)Candidates/u, `${skillName}/${name}`);
    // Static contract exception: host-specific instructions or copied base routing policies would misdirect the published Skill; behavior test is not suitable because platform neutrality and routing ownership are visible restrictions on the rendered text.
    assert.doesNotMatch(body, /\b(?:Antigravity|swarm|Codex|Claude)\b|inspect --executor native/u, `${skillName}/${name}`);
    if (name !== 'README.md') {
      if (platform === 'generic') assert.doesNotMatch(body, /自省|inspect --/u, `${skillName}/${name}`);
      assert.doesNotMatch(body, /routing(?:Mode|Rules|Scope)|default(?:Pool|Candidates)|(?:arena(?:Judge)?|review)Pool|explicit-only|基座仅宿主原生护栏|仅显式执行器|未配置专属|遵守其统一裁决优先级|任务明确禁止外发材料时|由模型 ID 编码|宿主默认|后端默认|按基座策略自省择优|经自省|无固定(?:多候选|独立裁判|对抗)座次|`(?:simple|general|complex|advanced)`/u, `${skillName}/${name}`);
    }
    assert.doesNotMatch(body, /\n{3,}/u, `${skillName}/${name}`);
    // Static contract exception: a published instruction must not direct an Agent to retired capabilities; behavior test is not suitable because absence of stale references is a contract of the delivered text.
    assert.doesNotMatch(body, /\b(?:verify-project|measure-performance|author-project-verification|dev-worker|dev-build|dev-implement|dev-breakdown|dev-spec|dev-review-code|dev-review-spec|dev-review-loop|dev-simplify-code|decision-shape|project-context|source-fidelity|decisions-template|shape-template)\b/u, `${skillName}/${name}`);
    for (const [, reference] of body.matchAll(/\[[^\]]*\]\(([^)]+)\)/gu)) {
      if (/^[a-z][a-z0-9+.-]*:/iu.test(reference) || reference.startsWith('#')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), reference.split('#', 1)[0]));
      assert.ok(Object.hasOwn(files, target), `${skillName}/${name} -> ${reference}`);
    }
    // Prompt reading pointers are relative to the Skill root, including inside a playbook.
    for (const [, reference] of body.matchAll(/`((?:references|assets|principles|playbooks|scripts)\/[\w./-]+\.(?:md|mjs))`/gu)) {
      assert.ok(Object.hasOwn(files, reference), `${skillName}/${name} -> ${reference}`);
    }
  }
}

function fieldValue(text, name) {
  const value = text.split('\n').map((line) => line.trim()).find((line) => line.startsWith(`${name}:`))?.slice(name.length + 1).trim();
  if (value?.startsWith('"')) return JSON.parse(value);
  return value?.replace(/^'(.*)'$/u, '$1');
}

function yamlSection(text, name) {
  return text.match(new RegExp(`^${name}:\\s*\\r?\\n((?:[ \\t]+[^\\r\\n]*\\r?\\n?)+)`, 'mu'))?.[1] ?? '';
}

function assertMetadata(skillName, files, platform) {
  const frontmatter = files['SKILL.md']?.match(/^---\r?\n([^]*?)\r?\n---(?:\r?\n|$)/u)?.[1];
  assert.ok(frontmatter, skillName);
  assert.equal(fieldValue(frontmatter, 'name'), skillName);
  assert.ok(fieldValue(frontmatter, 'description'));
  assert.ok(fieldValue(frontmatter, 'compatibility'));
  assert.ok(fieldValue(yamlSection(frontmatter, 'metadata'), 'short-description'));
  const manual = manualSkills.includes(skillName);
  if (manual) {
    assert.equal(fieldValue(frontmatter, 'user-invocable'), 'true', skillName);
    assert.equal(fieldValue(frontmatter, 'disable-model-invocation'), 'true', skillName);
  } else {
    assert.notEqual(fieldValue(frontmatter, 'user-invocable'), 'false', skillName);
    assert.notEqual(fieldValue(frontmatter, 'disable-model-invocation'), 'true', skillName);
  }
  if (platform === 'generic') {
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
  if (['dev-arena', 'dev-review'].includes(skillName)) {
    assert.match(fieldValue(frontmatter, 'compatibility'), platform === 'generic' ? /通用 Agent Skills/u : /AW 支持的宿主/u);
  }
}

const coreRules = (await readFile(path.join(root, 'shared/core-rules.md'), 'utf8')).trimEnd();
const principlesDesign = (await readFile(path.join(root, 'shared/principles-design.md'), 'utf8')).trimEnd();
const principlesExecution = (await readFile(path.join(root, 'shared/principles-execution.md'), 'utf8')).trimEnd();
const coreDiscipline = `${coreRules}\n\n## 跨阶段工程判据（0 跳速查 + 按需单文件展开）\n\n${principlesDesign}\n${principlesExecution}`;
const designPrinciplesSection = `## 设计期工程判据（0 跳速查 + 按需单文件展开）\n\n${principlesDesign}`;
const principleFiles = (await readdir(path.join(root, 'shared/principles'))).map((name) => `principles/${name}`).sort();
const designPrincipleFiles = [...principlesDesign.matchAll(/`(principles\/[\w-]+\.md)`/gu)].map((match) => match[1]).sort();
const executionPrincipleFiles = [...principlesExecution.matchAll(/`(principles\/[\w-]+\.md)`/gu)].map((match) => match[1]).sort();
const designSupport = [
  'references/workspace.md', 'references/recovery.md', 'assets/spec-template.md',
];
const sharedFiles = Object.fromEntries(await Promise.all([...principleFiles, ...designSupport].map(async (name) => [name,
  await readFile(path.join(root, name.startsWith('principles/') ? 'shared' : 'shared/design', name), 'utf8')])));
const sharedDesign = await readFile(path.join(root, 'shared/design/playbooks/design.md'), 'utf8');
const formalCheck = await readFile(path.join(root, 'shared/formal-check.md'), 'utf8');

function assertSharedProjection(outputs) {
  const workflow = outputs['dev-workflow'];
  const design = outputs['dev-design'];
  assert.ok(workflow['SKILL.md'].includes(coreDiscipline), 'dev-workflow must inject shared core verbatim');
  const designSkill = design['SKILL.md'];
  const designBody = sharedDesign.slice(sharedDesign.indexOf('\n') + 1).trim();
  const designPos = designSkill.indexOf(designBody);
  const principlesPos = designSkill.indexOf(designPrinciplesSection);
  assert.ok(designPos >= 0, 'dev-design must inject shared design playbook body verbatim');
  assert.ok(principlesPos > designPos, 'dev-design must place design-phase principles table after design stages');
  assert.equal(principleFiles.length, 14);
  assert.equal(designPrincipleFiles.length, 11);
  assert.equal(executionPrincipleFiles.length, 3);
  assert.deepEqual([...designPrincipleFiles, ...executionPrincipleFiles].sort(), principleFiles);
  assert.deepEqual(Object.keys(workflow).filter((name) => name.startsWith('principles/')).sort(), principleFiles);
  const workflowPointers = [...workflow['SKILL.md'].matchAll(/`(principles\/[\w-]+\.md)`/gu)].map((match) => match[1]);
  assert.deepEqual(workflowPointers.sort(), principleFiles, 'one distinct one-hop pointer per principle in dev-workflow');
  assert.deepEqual(Object.keys(design).filter((name) => name.startsWith('principles/')).sort(), designPrincipleFiles);
  const designPointers = [...designSkill.matchAll(/`(principles\/[\w-]+\.md)`/gu)].map((match) => match[1]);
  assert.deepEqual(designPointers.sort(), designPrincipleFiles, 'one distinct one-hop pointer per design principle in dev-design');
  for (const file of executionPrincipleFiles) {
    assert.ok(!Object.hasOwn(design, file), `dev-design must exclude execution-only ${file}`);
  }
  for (const file of principleFiles) {
    assert.equal(workflow[file], sharedFiles[file], file);
  }
  for (const file of designPrincipleFiles) {
    assert.equal(design[file], sharedFiles[file], file);
  }
  for (const file of designSupport) {
    assert.equal(workflow[file], sharedFiles[file], file);
    assert.equal(design[file], sharedFiles[file], file);
  }
  assert.ok(!Object.hasOwn(workflow, 'references/spec.md'));
  assert.ok(!Object.hasOwn(design, 'references/spec.md'));
  assert.equal(Object.keys(workflow).filter((name) => name.startsWith('playbooks/')).length, 7);
  assert.ok(!Object.hasOwn(design, 'playbooks/design.md'));
  assert.equal(workflow['playbooks/design.md'], sharedDesign);
  assert.ok(outputs['dev-verify-author']['SKILL.md'].includes('`references/formal-check.md`'));
  assert.equal(outputs['dev-verify']['references/formal-check.md'], formalCheck);
  assert.equal(outputs['dev-verify-author']['references/formal-check.md'], formalCheck);
}

function poolTables(body) {
  return [...body.matchAll(/^ *\| # \| executor \| model \| reasoningEffort \|(?: useWhen \|)?\n *\|(?: --- \|)+\n((?: *\| .* \|\n?)+)/gmu)]
    .map(([, rows]) => rows.trimEnd().split('\n').map((line) => line.split('|').slice(1, -1).map((cell) => cell.trim())));
}

function assertRouting(outputs, platform, values) {
  const generic = platform === 'generic';
  const arena = outputs['dev-arena']['SKILL.md'];
  const independent = outputs['dev-review']['SKILL.md'];
  const adversarial = outputs['dev-review']['references/adversarial-interrogate.md'];
  if (Object.keys(values).length === 0) {
    for (const body of [arena, independent, adversarial]) {
      assert.deepEqual(poolTables(body), []);
      // Static contract exception: dangling pool instructions imply a configured pool; behavior test is not suitable because this check concerns the rendered prompt body.
      assert.doesNotMatch(body.replace(/^---\n[\s\S]*?\n---\n/u, ''), /候选池|显式裁判池|useWhen|scope: (?:strict|prefer)/u);
      assert.doesNotMatch(body, /^ *\| .*executor.*\|$/mu);
    }
    return;
  }
  const candidateRows = [
    ['1', '`"native"`', '`"fixture-candidate-native"`', '—', '—'],
    ['2', '`"fixture-external"`', '`"fixture-candidate-external"`', '`"high"`', 'A&#124;B &lt;C&gt;'],
  ];
  const judgeRows = [
    ['1', '`"fixture-judge"`', '`"fixture-judge-model"`', '`"max"`'],
    ['2', '`"fixture-other-judge"`', '—', '—'],
  ];
  const reviewRows = [
    ['1', '`"native"`', '`"fixture-review-native"`', '`"medium"`', '—'],
    ['2', '`"fixture-review-external"`', '`"other-model"`', '—', 'complex review'],
  ];
  assert.deepEqual(poolTables(arena), generic ? [[candidateRows[0].slice(0, 4)]] : [candidateRows, judgeRows]);
  for (const body of [independent, adversarial]) {
    assert.deepEqual(poolTables(body), generic ? [[reviewRows[0].slice(0, 4)]] : [reviewRows]);
    assert.match(body, generic ? /`scope: prefer`/u : /`scope: strict`/u);
  }
  assert.match(adversarial, /^ {3}\| # \|/mu);
  assert.match(arena, /`scope: prefer`/u);
  if (!generic) assert.match(arena, /`scope: strict`/u);
  if (generic) {
    for (const body of [arena, independent, adversarial]) {
      assert.doesNotMatch(body, /fixture-(?:external|candidate-external|judge|other-judge|review-external)|自省/u);
    }
    assert.doesNotMatch(arena, /`scope: strict`/u);
  }
}

test('source renderer excludes top-level author-only files but keeps runtime resources', async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aw-dev-workflow-source-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const skillRoot = path.join(directory, 'dev-debug');
  await cp(path.join(root, 'skills/dev-debug'), skillRoot, { recursive: true });
  for (const file of ['evals/manifest.json', 'reports/result.json', 'references/reports/runtime.md']) {
    await mkdir(path.dirname(path.join(skillRoot, file)), { recursive: true });
    await writeFile(path.join(skillRoot, file), 'fixture\n');
  }
  const input = context('codex', {});
  input.resources.find(({ name }) => name === './skills/dev-debug').root = skillRoot;
  const plan = await renderArtifactPlan(input);
  const files = plan.components.find(({ name }) => name === 'dev-debug').content.files;
  assert.ok(!Object.keys(files).some((file) => /^(?:evals|reports)\//u.test(file)));
  assert.ok(Object.hasOwn(files, 'references/reports/runtime.md'));
});

test('rejects malformed pool objects, invalid scopes, empty lists and malformed entries', async () => {
  for (const value of [[], { scope: 'other', candidates: [{}] }, { scope: 'strict' },
    { scope: 'strict', candidates: [] }, { scope: 'prefer', candidates: ['invalid'] }]) {
    await assert.rejects(renderArtifactPlan(context('codex', { arenaJudgePool: value })), /arenaJudgePool/u);
  }
});

// Test Value Gate: actual renderer results are the public components read by AW and installed Skills.
for (const platform of platforms) {
  for (const [profile, values] of [['default', {}], ['configured', configured]]) {
    test(`${platform}/${profile}: produces twelve closed Skills with the expected invocation metadata and candidate pool routing`, async () => {
      const plan = await renderArtifactPlan(context(platform, values));
      assert.equal(plan.version, 3);
      assert.deepEqual(plan.omitted, []);
      assert.deepEqual(plan.unmet, []);
      assert.deepEqual(plan.components.map(({ name }) => name).sort(), [...skillNames].sort());
      assert.equal(new Set(plan.components.map(({ id }) => id)).size, skillNames.length);
      const outputs = {};
      for (const component of plan.components) {
        assert.equal(component.kind, 'skill');
        const files = await materializedFiles(component);
        outputs[component.name] = files;
        assertMetadata(component.name, files, platform);
        assertSkillClosure(component.name, files, platform);
      }
      assertSharedProjection(outputs);
      assertRouting(outputs, platform, values);
    });
  }
  test(`${platform}: non-Skill batch produces no components`, async () => {
    assert.deepEqual(await renderArtifactPlan(context(platform, configured, kinds.filter((kind) => kind !== 'skill'), 'project')),
      { version: 3, components: [], omitted: [], unmet: [] });
  });
}

// Test Value Gate: a generic profile must not expose unusable external candidates or a pool that does not override its defaults.
test('ignores values marked missing without leaving holes', async () => {
  for (const platform of ['codex', 'generic']) {
    const empty = await renderArtifactPlan(context(platform, {}));
    const missing = context(platform, configured);
    missing.config.sources = Object.fromEntries(fields.map((field) => [field, 'missing']));
    assert.deepEqual(await renderArtifactPlan(missing), empty);
  }
});

test('generic drops external-only and bare native pools without leaving holes', async () => {
  const empty = await renderArtifactPlan(context('generic', {}));
  assert.deepEqual(await renderArtifactPlan(context('generic', {
    arenaPool: { scope: 'strict', candidates: [{ executor: 'native' }, { executor: 'fixture-external' }] },
    arenaJudgePool: { scope: 'strict', candidates: [{ executor: 'fixture-judge' }] },
    reviewPool: { scope: 'prefer', candidates: [{}, { executor: 'fixture-review-external' }] },
  })), empty);
});

test('generic keeps a meaningful native judge pool, retaining bare native siblings and reindexing filtered rows', async () => {
  const plan = await renderArtifactPlan(context('generic', {
    arenaJudgePool: {
      scope: 'strict',
      candidates: [{ executor: 'fixture-judge' }, { reasoningEffort: 'medium' }, { executor: 'native' }],
    },
  }));
  const arena = plan.components.find(({ name }) => name === 'dev-arena').content.files['SKILL.md'].text;
  assert.deepEqual(poolTables(arena), [[
    ['1', '`"native"`', '—', '`"medium"`'],
    ['2', '`"native"`', '—', '—'],
  ]]);
  assert.match(arena, /`scope: prefer`/u);
  assert.doesNotMatch(arena, /fixture-judge|`scope: strict`/u);
});

// Test Value Gate: strict selection must keep capability guidance only where the delivered instructions still need a choice.
test('strict native pools distinguish one general entry, two general entries and an unlocked conditional entry', async () => {
  const cases = [
    { candidates: [{ model: 'first', useWhen: 'specific' }, { model: 'second' }], guided: false },
    { candidates: [{ model: 'first' }, { model: 'second' }], guided: true },
    { candidates: [{ useWhen: 'specific' }], guided: true },
  ];
  for (const { candidates, guided } of cases) {
    const pool = { scope: 'strict', candidates };
    const plan = await renderArtifactPlan(context('generic', { arenaPool: pool, arenaJudgePool: pool, reviewPool: pool }));
    const byName = Object.fromEntries(plan.components.map(({ name, content }) => [name, content.files]));
    const arena = byName['dev-arena']['SKILL.md'].text;
    const phaseB = arena.slice(arena.indexOf('## Phase B'), arena.indexOf('## Phase C'));
    const phaseC = arena.slice(arena.indexOf('## Phase C'), arena.indexOf('## Phase D'));
    for (const body of [phaseB, phaseC, byName['dev-review']['SKILL.md'].text, byName['dev-review']['references/adversarial-interrogate.md'].text]) {
      assert.match(body, /`scope: strict`/u);
      // Static contract exception: locked direct routing must omit capability hints; behavior test is not suitable because the forbidden hint is part of the delivered instruction.
      assert.equal(body.includes('`deep`'), guided);
      assert.equal(poolTables(body)[0]?.length, candidates.length);
    }
    assert.equal(phaseC.includes('可用模型信息'), guided);
  }
});

// Test Value Gate: execute the shipped append-only decision ledger, checking its file and exit status.
test('rendered decision ledger accepts literal flag values, preserves history and rejects an invalid log', async (t) => {
  const plan = await renderArtifactPlan(context('generic', {}));
  const output = await materializedFiles(plan.components.find((component) => component.name === 'dev-workflow'));
  const directory = await mkdtemp(path.join(os.tmpdir(), 'aw-dev-workflow-ledger-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, 'decision-log.mjs');
  const log = path.join(directory, 'decisions.tsv');
  await writeFile(script, output['scripts/decision-log.mjs']);
  const invoke = (command, ...args) => spawnSync(process.execPath, [script, command, log, ...args, '--json'], { encoding: 'utf8' });
  const success = (command, ...args) => {
    const result = invoke(command, ...args);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  assert.equal(success('init').created, true);
  const ts = '--ts=2026-01-01T00:00:00Z';
  const first = success('append', '--phase=hillclimb', '--decision=--help', '--why', '--literal-argument', '--evidence=observed', '--result=-10%', ts);
  // These non-numeric '-' prefixes must be escaped as literal spreadsheet cells, not parsed as flags.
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
