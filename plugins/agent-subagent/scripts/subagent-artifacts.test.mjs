import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONFIG_KEYS, renderArtifactPlan } from './render-artifacts.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, '.agents-plugin/plugin.json'), 'utf8'));
const defaults = Object.fromEntries(Object.entries(manifest.config.fields)
  .filter(([, field]) => Object.hasOwn(field, 'default')).map(([key, field]) => [key, field.default]));
const nativePlatforms = ['codex', 'claude', 'antigravity', 'cursor', 'opencode', 'pi', 'copilot', 'grok'];
const cliProbePlatforms = ['codex', 'claude'];
const externalCommands = [
  { key: 'codex-local', adapter: 'codex', description: '复杂重构与排查' },
  { key: 'agy-local', adapter: 'antigravity', routingScope: 'explicit-only', modelsPolicy: 'override', models: [{ id: 'fixture-model' }] },
  { key: 'local-custom', adapter: 'custom', command: '/private/adapter', envFrom: { TOKEN: 'PRIVATE_TOKEN' } },
];
const externalConfig = { subagentCommands: externalCommands };
const customConfig = {
  ...externalConfig,
  defaultCandidates: [{ executor: 'native' }, { executor: 'codex-local' }],
  routingRules: [
    { applicability: '数据库|锁`\n<details>', executor: 'agy-local' },
    { applicability: '第二项', model: 'native-model', reasoningEffort: 'high' },
  ],
};

// Configuration in this test exercises renderer inputs independently of native host qualification.
function context(platform = 'codex', overrides = {}, basis = 'local') {
  const unsupportedAgent = ['opencode', 'generic'].includes(platform);
  const agentNamingMode = unsupportedAgent ? 'unsupported' : platform === 'claude' ? 'host-plugin' : 'aw-prefix';
  const filePrefix = agentNamingMode === 'aw-prefix' ? 'aw-fixture-agent-subagent-' : '';
  const agentDelivery = { codex: 'managed-host-resource', pi: 'native-extension' }[platform] ?? 'native-package';
  return {
    schemaVersion: 3, surface: 'agent-plugin', platform, scope: 'user',
    plugin: { pluginId: 'fixture/agent-subagent' },
    agentNaming: { mode: agentNamingMode, filePrefix, invocationPrefix: agentNamingMode === 'host-plugin' ? 'agent-subagent:' : filePrefix },
    allowedOutputKinds: ['skill', 'agent'],
    changedConfigKeys: [], previousComponents: [],
    resources: ['./shared', './skills/spawn-subagent'].map((name) =>
      ({ kind: 'bundle', name, root: path.join(root, name), digest: 'test-resource' })),
    platformCapabilities: {
      schemaVersion: 3, platform, scope: 'user', basis, agentNamingMode,
      kinds: {
        skill: { status: 'supported', reasonCodes: [], delivery: [platform === 'generic' ? 'generic-files' : 'native-package'] },
        agent: unsupportedAgent
          ? { status: 'unsupported', reasonCodes: ['delivery-unavailable'], delivery: [] }
          : { status: 'supported', reasonCodes: [], delivery: [agentDelivery] },
      },
      features: {},
    },
    config: { values: {
      ...structuredClone(defaults),
      ...overrides,
    } },
  };
}

async function materializedFiles(skill) {
  return Object.fromEntries(await Promise.all(Object.entries(skill.content.files).map(async ([name, value]) => [name,
    'text' in value ? value.text : await readFile(path.join(root, value.source.path), 'utf8')])));
}

function assertSkillClosure(output) {
  for (const [name, body] of Object.entries(output)) {
    assert.doesNotMatch(name, /(?:execution-profiles|external-delegation)\.md$/u);
    if (!name.endsWith('.md')) continue;
    assert.doesNotMatch(body, /execution-profiles\.md|external-delegation\.md|<!--/u, name);
    if (!name.startsWith('docs/')) assert.doesNotMatch(body, /@@[A-Z0-9_]+@@/u, name);
    for (const [, reference] of body.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
      if (/^[a-z][a-z0-9+.-]*:/.test(reference) || reference.startsWith('#')) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(name), reference.split('#', 1)[0]));
      assert.ok(Object.hasOwn(output, target), `${name} -> ${reference}`);
    }
    for (const [, reference] of body.matchAll(/`((?:references|assets)\/[\w.\/-]+\.md)`/g)) {
      assert.ok(Object.hasOwn(output, reference), `${name} -> ${reference}`);
    }
  }
}

// Test Value Gate: the declared platform coverage, routes and exact allow prefixes must agree.
test('declares zero required user input, unified candidates, flat rules and one shared command package', async () => {
  assert.deepEqual(manifest.platforms, [...nativePlatforms, 'generic']);
  const { definitions, fields } = manifest.config;
  const routingKeys = ['routingMode', 'budgetProfile', 'defaultCandidates', 'routingRules'];
  assert.deepEqual(CONFIG_KEYS, [...routingKeys, 'subagentCommands']);
  assert.deepEqual(manifest.artifacts.configKeys, CONFIG_KEYS);
  assert.deepEqual(Object.keys(fields), [...CONFIG_KEYS, 'subagentRetentionHours']);
  assert.deepEqual(manifest.config.presentation.groups[0].fields, routingKeys);
  assert.equal(manifest.config.platforms, undefined);
  assert.equal(fields.routingMode.default, 'auto');
  assert.equal(fields.budgetProfile.default, 'balanced');
  for (const key of routingKeys) {
    assert.equal(fields[key].platformOnly, undefined, key);
    assert.equal(fields[key].required, undefined, key);
  }
  // The production bundle expands config definitions; both published shapes retain the same candidate contract.
  if (definitions) assert.equal(fields.defaultCandidates.items.$ref, '#/config/definitions/candidateEntry');
  const candidateEntry = definitions?.candidateEntry ?? fields.defaultCandidates.items;
  for (const field of [candidateEntry, fields.routingRules.items]) {
    assert.deepEqual(field.variants.discriminator, 'executor');
    assert.equal(field.variants.missing, 'native');
    assert.equal(field.variants.cases.native.properties.model.platformOnly, true);
    assert.equal(field.variants.cases.native.properties.reasoningEffort.platformOnly, true);
    assert.equal(field.variants.otherwise.properties.model.platformOnly, undefined);
    assert.equal(field.variants.otherwise.properties.reasoningEffort.platformOnly, undefined);
    assert.equal(field.additionalProperties, false);
    const { provider, hint, dependsOn, targets } = field.suggestions;
    assert.deepEqual({ provider, hint, dependsOn, targets }, {
      provider: 'executor-model-profile', hint: 'balanced', dependsOn: ['executor'], targets: ['model', 'reasoningEffort'],
    });
  }
  assert.equal(fields.routingRules.items.properties.applicability.required, true);
  assert.ok(manifest.requires.aw.capabilities.includes('aw.plugin-config-platform-only.v2'));
  assert.ok(manifest.requires.aw.capabilities.includes('aw.plugin-config-summary.v2'));
  assert.equal(fields.subagentCommands.platformOnly, undefined);
  assert.deepEqual(fields.subagentCommands.default, []);
  assert.equal(fields.subagentCommands.validation.uniqueBy, 'key');
  const scope = fields.subagentCommands.items.properties.routingScope;
  assert.deepEqual(scope.choices.presets.map(({ value }) => value), ['auto', 'explicit-only']);
  const executorField = definitions?.agentExecutor ?? candidateEntry.properties.executor;
  assert.deepEqual(executorField.valueRef, { field: 'subagentCommands', key: 'key', include: ['native'] });
  assert.deepEqual(executorField.clearsOnChange, ['model', 'reasoningEffort']);
  const modelItem = definitions?.executorModelItem ?? fields.subagentCommands.items.properties.models.items;
  assert.equal(modelItem.properties.defaultEffort.type, 'string');
  assert.equal(fields.subagentRetentionHours.default, 24);
  assert.deepEqual(fields.subagentRetentionHours.validation, { integer: true, minimum: 0, maximum: 2501999792 });
  const { sourceDir, platforms, mode, runtimeConfig, routes } = manifest.command;
  assert.equal(mode, 'static');
  assert.deepEqual(platforms ?? manifest.platforms.filter((platform) => platform !== 'generic'), nativePlatforms);
  assert.deepEqual(runtimeConfig, { keys: ['subagentCommands', 'subagentRetentionHours'] });
  assert.equal(routes.fallback, undefined);
  const publicRoutes = ['start', 'send', 'wait', 'result', 'stop', 'inspect'];
  assert.deepEqual(routes.subcommands.map(({ name }) => name), [...publicRoutes, 'message']);
  assert.deepEqual(manifest.extensions.permissions, [{
    name: 'subagent-commands', allow: publicRoutes.map((route) => ({ argsPrefix: [route] })),
  }]);
  for (const route of routes.subcommands) {
    assert.ok(await readFile(path.join(root, sourceDir, route.entry)));
  }
  assert.deepEqual(manifest.nativeTools.consumers, [
    { kind: 'plugin-command', tools: [{ key: 'windows-job', platforms: ['win32'], policy: 'required' }] },
    { kind: 'plugin-test', key: 'node', tools: [{ key: 'windows-job', platforms: ['win32'], policy: 'required' }] },
  ]);
  const managed = fields.subagentCommands.items.variants.cases['custom-managed'];
  assert.equal(managed.properties.commandId.required, true);
  assert.equal(managed.properties.subcommand.required, undefined);
  const pattern = new RegExp(managed.properties.commandId.validation.pattern);
  for (const selector of ['fixture/adapter', 'fixture/adapter/pi', 'cmdu_4ba70354-0867-4ecb-a927-120c1933f514']) {
    assert.ok(pattern.test(selector), selector);
  }
  for (const selector of ['guide', 'fixture/adapter/generic', 'fixture/adapter/pi/extra']) {
    assert.equal(pattern.test(selector), false, selector);
  }
});

// Test Value Gate: every delivered Skill must link to the available commands and files for its host and config.
const nativeOverrides = {
  defaultCandidates: [{ model: 'fixture-native', reasoningEffort: 'high' }],
  routingRules: [{ applicability: '轻量批量扫描', note: '选轻量快模型' }],
};
const nativeOnly = {
  ...externalConfig,
  routingMode: 'native-only',
  defaultCandidates: [{}, { executor: 'agy-local', model: 'filtered-model' }],
  routingRules: [{ applicability: '被过滤的规则', executor: 'agy-local' }],
};
const scenarios = [
  ...nativePlatforms.map((platform) => ({ id: platform, platform, config: customConfig, selection: true, external: true, custom: true })),
  ...['codex', 'pi'].map((platform) => ({ id: `${platform}-profile`, platform, basis: 'profile', config: customConfig, selection: true, external: true, custom: true })),
  ...nativePlatforms.map((platform) => ({ id: `${platform}-zero`, platform })),
  ...nativePlatforms.map((platform) => ({ id: `${platform}-native-override`, platform, config: nativeOverrides, selection: true, custom: true })),
  { id: 'native-unavailable', platform: 'codex', config: { routingRules: [{ executor: 'removed-executor', applicability: '已移除' }] } },
  { id: 'external-defaults', platform: 'claude', config: externalConfig, selection: true, external: true },
  { id: 'external-with-native-only-default-pool', platform: 'codex', config: { ...externalConfig, defaultCandidates: [{}] }, selection: true, external: true, custom: true },
  { id: 'external-native-only-clean', platform: 'codex', config: nativeOnly, selection: true, external: true },
  { id: 'external-native-only-custom', platform: 'codex', config: { ...nativeOnly,
    defaultCandidates: [...nativeOnly.defaultCandidates, ...nativeOverrides.defaultCandidates],
    routingRules: [...nativeOnly.routingRules, ...nativeOverrides.routingRules],
  }, selection: true, external: true, custom: true },
  { id: 'native-bare-default', platform: 'codex', config: { defaultCandidates: [{}] } },
  { id: 'native-no-probe-effort-only', platform: 'pi', config: { defaultCandidates: [{ reasoningEffort: 'low' }] }, selection: true, custom: true },
  { id: 'generic-zero', platform: 'generic', config: externalConfig },
  { id: 'generic-filtered', platform: 'generic', config: nativeOnly },
  { id: 'generic-rules', platform: 'generic', config: customConfig, selection: true, custom: true },
  { id: 'generic-native-override', platform: 'generic', config: nativeOverrides, selection: true, custom: true },
];
for (const { id, platform, basis, config, selection = false, external = false, custom = false } of scenarios) {
  test(`renders a closed Skill with zero agent components for ${id}`, async () => {
    const { components, omitted, unmet } = await renderArtifactPlan(context(platform, config, basis));
    assert.equal(components.length, 1);
    const [skill] = components;
    assert.deepEqual(omitted, []);
    assert.deepEqual(unmet, []);
    assert.equal(skill.id, 'spawn-subagent-skill');
    assert.equal(skill.requires, undefined);
    assert.equal(skill.runtimeConfig, undefined);
    const output = await materializedFiles(skill);
    assertSkillClosure(output);
    const skillText = output['SKILL.md'];
    const selectionPath = 'references/executor-selection.md';
    const executionPath = 'references/external-execution.md';
    assert.equal(Object.hasOwn(output, selectionPath), selection);
    assert.equal(Object.hasOwn(output, executionPath), external);
    assert.equal(Object.hasOwn(output, 'references/communication.md'), external);
    assert.equal(Object.keys(output).some((name) => name.startsWith('docs/')), external);
    assert.equal(Object.hasOwn(output, 'agents/openai.yaml'), platform !== 'generic');
    assert.equal(Object.keys(output).some((name) => name.startsWith('scripts/')), false);
    assert.doesNotMatch(skillText, /省略 `executor` 时按 `native` 解释/u);
    assert.match(skillText, /调用方指定的角色不可用[^\n]*停止并报告缺口/u);
    assert.match(output['assets/task-instructions.md'], /权限取本次授权与实际工具权限的交集/u);
    assert.doesNotMatch(skillText, /subagentCommands|`apply`|aw-fixture-agent-subagent-subagent|默认 `subagent`|Pi 需已启用兼容 subagent 扩展/u);
    const selectionText = output[selectionPath] ?? '';
    assert.doesNotMatch(selectionText, /subagentCommands|`apply`/u);
    const readme = output['README.md'];
    for (const section of ['适合使用', '不适合使用', '工作方式与结果', '边界', '参考资料（按需读取）']) {
      assert.ok(readme.includes('## ' + section), section);
    }
    assert.match(readme, /\[任务指令\]\(assets\/task-instructions.md\)/u);
    assert.equal(readme.includes('references/executor-selection.md'), selection);
    assert.equal(readme.includes('references/external-execution.md'), external);
    assert.doesNotMatch(skillText + selectionText, /generalTaskProfile|simpleTaskProfile|complexTaskProfile|advancedTaskProfile|taskCustomProfiles/u);
    if (platform === 'antigravity') {
      assert.match(skillText, /显式授权[^\n]*优先通过 `swarm`/u);
      assert.match(skillText, /完整模型 ID 或展示名[^\n]*不传裸基名或独立 `reasoningEffort`/u);
      for (const fragment of ['`brief`', '`kill`', 'no swarm yet; only the coordinator can start one', 'TypeName', 'invoke_subagent', '调用方指定 `TypeName` 或宿主默认角色', 'Model: "inherit"']) {
        assert.ok(skillText.includes(fragment), fragment);
      }
      assert.doesNotMatch(skillText, /\bswarm_wait\b|\bread_board\b|workspace: "inherit"/u);
    } else {
      if (platform !== 'generic') {
        assert.match(skillText, /使用宿主默认角色[^\n]*assets\/task-instructions\.md/u);
      }
      // The adapter-author docs describe their own backend; runtime routes and
      // user-facing Skill README must not expose another host's native tools.
      for (const [name, body] of Object.entries(output)) {
        if (!name.startsWith('docs/')) assert.doesNotMatch(body, /\bAntigravity\b|\bswarm(?:_wait)?\b|\binvoke_subagent\b|@coordinator/u, name);
      }
    }
    const invocations = Object.values(output).flatMap((body) =>
      [...body.matchAll(/^\{\{aw\.command\}\} ([a-z]+)([^\n]*)/gm)].map(([, action, args]) => [action, args]));
    if (external) {
      assert.match(skillText, /不私自切换执行器或材料目的地/u);
      assert.deepEqual(new Set(invocations.map(([action]) => action)), new Set(['inspect', 'start', 'send', 'wait', 'result', 'stop']));
      assert.ok(invocations.every(([, args]) => !args.includes('--platform')));
      assert.match(skillText, /`native`/u);
      if (config?.routingMode === 'native-only') {
        assert.equal((skillText.match(/routingMode=native-only/gu) ?? []).length, 1);
        assert.equal((selectionText.match(/routingMode=native-only/gu) ?? []).length, 1);
        assert.match(selectionText, /严格按 1 > 2 > 3）/u);
        assert.match(selectionText, /\| key \| adapter \| 说明 \|/u);
        assert.doesNotMatch(selectionText, /inspect --all|routingScope|默认倾向|filtered-model|被过滤的规则/u);
        assert.match(skillText, /已定精确 `native` \+ `model`，或用户当轮明确点名精确外部/u);
        assert.match(skillText, /用户当轮未点名外部执行器/u);
        assert.equal(selectionText.includes('有效原生默认候选'), custom);
        assert.equal(selectionText.includes('### 场景路由规则'), custom);
      } else {
        assert.match(skillText, /routingMode=auto/u);
        assert.match(skillText, /`explicit-only`/u);
        assert.match(selectionText, /严格按 1 > 2 > 3 > 4/u);
        assert.match(selectionText, /inspect --all/u);
        assert.match(selectionText, /inspect --executor "<k1>" --executor "<k2>"/u);
        assert.match(selectionText, /\| key \| adapter \| routingScope \| modelsPolicy \| 说明 \|/u);
        assert.match(selectionText, /"agy-local"[^\n]*"explicit-only"[^\n]*"override"/u);
        assert.match(selectionText, /不向池外外部执行器溢出[^\n]*复用跑满并披露[^\n]*回退 `native` 并披露/u);
        assert.equal((selectionText.match(/默认倾向/gu) ?? []).length, 1);
        assert.doesNotMatch(skillText + selectionText, /native-only/u);
      }
      assert.equal(skillText.includes('本会话已核对选型文档'), custom);
      assert.equal(skillText.includes('常规单席任务'), !custom);
      assert.doesNotMatch(output[selectionPath], /PRIVATE_TOKEN|\/private\/adapter/u);
      assert.match(selectionText, /\[efforts=low,\.\.\.\][^\n]*可传 `--reasoning-effort`[^\n]*\[efforts=none\][^\n]*勿传/u);
      assert.match(output[executionPath], /\[efforts=none\][^\n]*勿传 `--reasoning-effort`/u);
      assert.match(output[executionPath], /省略[^\n]+自动注入[^\n]+空字符串[^\n]+不注入任何角色指令[^\n]+文件路径[^\n]+读取/u);
    } else {
      const cliProbe = cliProbePlatforms.includes(platform);
      assert.equal((skillText + selectionText).includes('inspect --executor native'), cliProbe);
      assert.equal(Object.values(output).some((body) => body.includes('{{aw.command}}')), cliProbe);
      assert.doesNotMatch(skillText + selectionText, /removed-executor|codex-local|agy-local/u);
      if (selection) {
        assert.match(skillText, /本会话已核对选型文档/u);
        assert.match(selectionText, /## 1\. 划定允许范围/u);
        if (cliProbe) assert.match(selectionText, /## 2\. 按需原生自省[\s\S]+## 3\. 按能力与异构定方案/u);
        else assert.match(selectionText, /## 2\. 按能力与异构定方案/u);
      } else if (platform !== 'generic') {
        assert.match(skillText, /直达委派[^\n]*上层候选池中的外部条目在无当轮硬要求时回退 `native` 并说明/u);
      }
      if (!cliProbe && platform !== 'antigravity') {
        assert.doesNotMatch(skillText + selectionText, /自省/u);
      }
    }
    assert.equal((skillText + selectionText).includes('inspect --executor native'), cliProbePlatforms.includes(platform));
    if (platform === 'generic') {
      assert.doesNotMatch(skillText.split('---')[1], /(?:description:).*外部执行器/u);
      for (const [name, body] of Object.entries(output)) {
        if (name !== 'README.md') assert.doesNotMatch(body, /自省/u, name);
      }
    }

  });
}

// Test Value Gate: ordered flat rules preserve literal data, missing fields and host/backend defaults.
test('renders ordered flat rules without splitting the table and materializes an omitted native executor', async () => {
  const plan = await renderArtifactPlan(context('codex', customConfig));
  const selection = plan.components[0].content.files['references/executor-selection.md'].text;
  assert.match(selection, /\| 适用场景 \| 执行器 \| 模型与强度 \| 补充说明 \|/u);
  const first = selection.split('\n').find((line) => line.includes('数据库'));
  const second = selection.split('\n').find((line) => line.includes('第二项'));
  assert.deepEqual(first.split('|').map((s) => s.trim()), [
    '', '数据库&#124;锁` &lt;details&gt;', '`"agy-local"`', '自省/后端默认', '—', '',
  ]);
  assert.equal(second, '| 第二项 | `"native"` | `"native-model"` / `"high"` | — |');
  assert.ok(selection.indexOf(first) < selection.indexOf(second));
});

test('preserves literal executor, candidate and rule data without splitting Markdown tables', async () => {
  const command = {
    key: 'lab|local', adapter: 'custom', description: 'A\\|B\r<C> & D',
    models: [{ id: 'm`v2|a' }],
  };
  const { components: [skill] } = await renderArtifactPlan(context('codex', {
    subagentCommands: [command], routingRules: [
      { applicability: 'A|B', executor: command.key, model: command.models[0].id, note: 'C|D' },
    ],
  }));
  const files = skill.content.files;
  assert.ok(files['SKILL.md'].text.includes('`"lab\\u007clocal"`'));
  const selection = files['references/executor-selection.md'].text;
  const row = selection.split('\n').find((line) => line.includes(' | `"custom"` | '));
  const [, key, , scope, policy, description, end] = row.split('|');
  assert.equal(end, '');
  assert.equal(JSON.parse(key.trim().slice(1, -1)), command.key);
  assert.equal(scope.trim(), '`"auto"`');
  assert.equal(policy.trim(), '`"merge"`');
  assert.match(description, /A&#92;&#124;B &lt;C&gt; &amp; D/u);
  const rule = selection.split('\n').find((line) => line.includes('A&#124;B'));
  const [, applicability, executor, model, note, last] = rule.split('|');
  assert.equal(applicability.trim(), 'A&#124;B');
  assert.equal(JSON.parse(executor.trim().slice(1, -1)), command.key);
  assert.equal(JSON.parse(model.match(/`([^`]+)`/u)[1]), command.models[0].id);
  assert.equal(note.trim(), 'C&#124;D');
  assert.equal(last, '');
});

// A single explicit field must remain distinguishable from the other optional field.
test('renders default candidate inline data without ambiguity between model-only and effort-only entries', async () => {
  const plan = await renderArtifactPlan(context('codex', {
    ...externalConfig,
    defaultCandidates: [
      { executor: 'native' },
      { executor: 'codex-local', model: 'model-only' },
      { executor: 'agy-local', reasoningEffort: 'high' },
      { model: 'locked', reasoningEffort: 'low' },
    ],
  }));
  const selection = plan.components[0].content.files['references/executor-selection.md'].text;
  const pool = selection.split('\n').find((line) => line.startsWith('- **默认候选池'));
  assert.equal(pool, '- **默认候选池（`defaultCandidates`）**：限定第 4 级默认范围：'
    + '`"native"`（自省/默认），`"codex-local"`/model=`"model-only"`，`"agy-local"`/reasoningEffort=`"high"`，`"native"`/`"locked"`/`"low"`');
});

// Test Value Gate: mixed native pools must retain bare native entries alongside locked models,
// and no-probe hosts in native-only mode must not claim introspection for native rules.
test('retains bare native entries in mixed default pools and omits introspection prose for no-probe native-only rules', async () => {
  const mixed = [{ executor: 'native' }, { executor: 'native', model: 'fixed-model' }];
  for (const [platform, cfg] of [
    ['codex', { defaultCandidates: mixed }],
    ['codex', { ...externalConfig, routingMode: 'native-only', defaultCandidates: mixed }],
    ['generic', { defaultCandidates: mixed }],
  ]) {
    const plan = await renderArtifactPlan(context(platform, cfg));
    const selection = plan.components[0].content.files['references/executor-selection.md'].text;
    const line = selection.split('\n').find((entry) => entry.includes('**默认候选池') || entry.includes('**有效原生默认候选'));
    assert.equal((line.match(/"native"/gu) ?? []).length, 2, `${platform}/${cfg.routingMode ?? 'auto'}: ${line}`);
    assert.match(line, /model=`"fixed-model"`/u);
  }
  for (const platform of ['cursor', 'opencode', 'pi', 'copilot', 'grok']) {
    const plan = await renderArtifactPlan(context(platform, {
      ...externalConfig,
      routingMode: 'native-only',
      routingRules: [{ applicability: '快速检索', executor: 'native', note: '轻量优先' }],
    }));
    const selection = plan.components[0].content.files['references/executor-selection.md'].text;
    const rulesSection = selection.slice(selection.indexOf('### 场景路由规则'), selection.indexOf('### 可用执行器'));
    assert.match(rulesSection, /省略模型\/强度时沿用宿主默认：/u, platform);
    assert.doesNotMatch(rulesSection, /自省/u, platform);
  }
});

// Test Value Gate: non-skill output batches must return empty plans without reading Skill configuration.
test('returns an empty plan for non-skill output kinds across all platforms without reading config', async () => {
  for (const platform of [...nativePlatforms, 'generic']) {
    const input = context(platform);
    input.allowedOutputKinds = ['agent'];
    Object.defineProperty(input, 'config', { get() { throw new Error('non-skill read config'); } });
    assert.deepEqual(await renderArtifactPlan(input), { version: 3, components: [], omitted: [], unmet: [] }, platform);
  }
  const incomplete = context();
  delete incomplete.config.values.subagentCommands;
  await assert.rejects(renderArtifactPlan(incomplete), /Missing resolved config value: subagentCommands/u);
  await assert.rejects(renderArtifactPlan({ ...context(), surface: 'agent-commands' }), /surface=agent-plugin/u);
});
