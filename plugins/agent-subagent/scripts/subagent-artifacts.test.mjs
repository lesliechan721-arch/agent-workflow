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
const externalCommands = [
  { key: 'codex-local', adapter: 'codex', description: '复杂重构与排查' },
  { key: 'agy-local', adapter: 'antigravity', routingScope: 'explicit-only', modelsPolicy: 'override', models: [{ id: 'fixture-model' }] },
  { key: 'local-custom', adapter: 'custom', command: '/private/adapter', envFrom: { TOKEN: 'PRIVATE_TOKEN' } },
];
const externalConfig = { subagentCommands: externalCommands };
const customConfig = {
  ...externalConfig,
  defaultPool: {
    scope: 'prefer',
    candidates: [
      { executor: 'agy-local', useWhen: '数据库|锁`\n<details>' },
      { model: 'native-model', reasoningEffort: 'high' },
      { executor: 'codex-local', useWhen: '第二项' },
    ],
  },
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
test('declares an optional candidate pool, platform model annotations and one shared command package', async () => {
  assert.deepEqual(manifest.platforms, [...nativePlatforms, 'generic']);
  const { definitions, fields } = manifest.config;
  const routingKeys = ['routingMode', 'budgetProfile', 'defaultPool'];
  assert.deepEqual(CONFIG_KEYS, [...routingKeys, 'nativeModels', 'subagentCommands']);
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
  const poolCandidates = fields.defaultPool.properties.candidates;
  if (definitions) assert.equal(poolCandidates.items.$ref, '#/config/definitions/candidateEntry');
  assert.equal(poolCandidates.required, true);
  assert.equal(poolCandidates.validation.minItems, 1);
  assert.equal(fields.nativeModels.platformOnly, true);
  const candidateEntry = definitions?.candidateEntry ?? poolCandidates.items;
  assert.equal(candidateEntry.variants.discriminator, 'executor');
  assert.equal(candidateEntry.variants.missing, 'native');
  assert.equal(candidateEntry.variants.cases.native.properties.model.platformOnly, true);
  assert.equal(candidateEntry.variants.cases.native.properties.reasoningEffort.platformOnly, true);
  assert.equal(candidateEntry.variants.otherwise.properties.model.platformOnly, undefined);
  assert.equal(candidateEntry.variants.otherwise.properties.reasoningEffort.platformOnly, undefined);
  assert.equal(candidateEntry.additionalProperties, false);
  assert.equal(candidateEntry.properties.useWhen.type, 'string');
  const { provider, hint, dependsOn, targets } = candidateEntry.suggestions;
  assert.deepEqual({ provider, hint, dependsOn, targets }, {
    provider: 'executor-model-profile', hint: 'balanced', dependsOn: ['executor'], targets: ['model', 'reasoningEffort'],
  });
  for (const capability of ['platform-only.v2', 'platform-only.v3', 'summary.v2', 'summary.v3',
    'nested-object-variants.v1', 'nested-object-suggestions.v1']) {
    assert.ok(manifest.requires.aw.capabilities.includes(`aw.plugin-config-${capability}`), capability);
  }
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
  defaultPool: { scope: 'strict', candidates: [{ model: 'fixture-native', reasoningEffort: 'high' }] },
};
const nativeOnly = {
  ...externalConfig,
  routingMode: 'native-only',
  defaultPool: { scope: 'strict', candidates: [{}, { executor: 'agy-local', model: 'filtered-model' }] },
};
const scenarios = [
  ...nativePlatforms.map((platform) => ({ id: platform, platform, config: customConfig, selection: true, external: true, custom: true })),
  ...['codex', 'pi'].map((platform) => ({ id: `${platform}-profile`, platform, basis: 'profile', config: customConfig, selection: true, external: true, custom: true })),
  ...nativePlatforms.map((platform) => ({ id: `${platform}-zero`, platform })),
  ...nativePlatforms.map((platform) => ({ id: `${platform}-native-override`, platform, config: nativeOverrides, selection: true, custom: true })),
  { id: 'native-unavailable', platform: 'codex', config: { defaultPool: { scope: 'prefer', candidates: [{ executor: 'removed-executor' }] } } },
  { id: 'external-defaults', platform: 'claude', config: externalConfig, selection: true, external: true },
  { id: 'external-with-native-only-default-pool', platform: 'codex', config: { ...externalConfig, defaultPool: { scope: 'strict', candidates: [{}] } }, selection: true, external: true, custom: true },
  { id: 'external-native-only-clean', platform: 'codex', config: nativeOnly, selection: true, external: true },
  { id: 'external-native-only-custom', platform: 'codex', config: { ...nativeOnly,
    defaultPool: { scope: 'strict', candidates: [...nativeOnly.defaultPool.candidates, ...nativeOverrides.defaultPool.candidates] },
  }, selection: true, external: true, custom: true },
  { id: 'native-bare-default', platform: 'codex', config: { defaultPool: { scope: 'strict', candidates: [{}] } } },
  { id: 'native-no-probe-effort-only', platform: 'pi', config: { defaultPool: { scope: 'strict', candidates: [{ reasoningEffort: 'low' }] } }, selection: true, custom: true },
  { id: 'generic-zero', platform: 'generic', config: externalConfig },
  { id: 'generic-filtered', platform: 'generic', config: nativeOnly },
  { id: 'generic-mixed-pool', platform: 'generic', config: customConfig, selection: true, custom: true },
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
    assert.ok(skillText.includes('**候选池与优先级速查**'), id);
    assert.ok(skillText.includes('跨桶 ①/② 优先凑齐不同模型家族（同模型多强度只算 1 家族）'), id);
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
      assert.equal(selectionText.includes('**池内两桶与异构补位**'), true);
      if (config?.routingMode === 'native-only') {
        assert.equal((skillText.match(/routingMode=native-only/gu) ?? []).length, 1);
        assert.equal((selectionText.match(/routingMode=native-only/gu) ?? []).length, 1);
        assert.match(skillText, /仅纯原生 `scope: strict` 池止于本池[^\n]*剥离外部条目后不死锁/u);
        assert.match(skillText, /生效的纯原生 `scope: strict` 池/u);
        assert.match(selectionText, /严格按 1 > 2 > 3）/u);
        assert.match(selectionText, /\| key \| adapter \| 说明 \|/u);
        assert.doesNotMatch(selectionText, /inspect --all|routingScope|默认倾向|filtered-model/u);
        assert.match(skillText, /全部所需席位的 `native` \+ `model`，或用户当轮明确点名精确外部/u);
        assert.match(skillText, /用户当轮未点名外部执行器/u);
        assert.equal(selectionText.includes('有效原生默认候选'), custom);
        assert.equal(selectionText.includes('| # | executor | model | reasoningEffort |'), custom);
      } else {
        assert.match(skillText, /routingMode=auto/u);
        assert.match(skillText, /`explicit-only`/u);
        assert.match(selectionText, /严格按 1 > 2 > 3 > 4/u);
        assert.match(selectionText, /inspect --all/u);
        assert.match(selectionText, /inspect --executor "<k1>" --executor "<k2>"/u);
        assert.match(selectionText, /\| key \| adapter \| routingScope \| modelsPolicy \| 说明 \|/u);
        assert.match(selectionText, /"agy-local"[^\n]*"explicit-only"[^\n]*"override"/u);
        assert.ok(selectionText.includes('绝不向池外溢出'));
        assert.match(selectionText, /`scope: strict` 池在探针筛选阶段优先改选池内其余在线适用候选或故障兜底项，全池不可用时停报缺口/u);
        assert.doesNotMatch(selectionText, /无池内兜底项的 `scope: strict` 池直接停报缺口/u);
        assert.equal((selectionText.match(/默认倾向/gu) ?? []).length, 1);
        assert.doesNotMatch(skillText + selectionText, /native-only/u);
      }
      assert.equal(skillText.includes('本会话已核对选型文档'), custom);
      assert.equal(skillText.includes('非默认升降配（`fast`/`strong`/`deep`）需求'), !custom);
      assert.match(selectionText, /主动选型（禁止忽略直接沿用默认）/u);
      assert.match(selectionText, /严禁静默回退当前默认[^\n]*请用户确认[^\n]*非交互或无人值守态直接停报缺口/u);
      assert.doesNotMatch(output[selectionPath], /PRIVATE_TOKEN|\/private\/adapter/u);
      assert.match(selectionText, /\[efforts=low,\.\.\.\][^\n]*可传 `--reasoning-effort`[^\n]*\[efforts=none\][^\n]*勿传/u);
      assert.match(output[executionPath], /\[efforts=none\][^\n]*勿传 `--reasoning-effort`/u);
      assert.match(output[executionPath], /省略[^\n]+自动注入[^\n]+空字符串[^\n]+不注入任何角色指令[^\n]+文件路径[^\n]+读取/u);
    } else {
      assert.equal(Object.values(output).some((body) => body.includes('{{aw.command}}')), false);
      assert.doesNotMatch(skillText + selectionText, /removed-executor|codex-local|agy-local/u);
      assert.doesNotMatch(skillText + selectionText, /自省/u);
      if (selection) {
        assert.match(skillText, /本会话已核对选型文档/u);
        assert.match(skillText, /收到 `fast`\/`strong`\/`deep` 等非默认偏向时禁止跳过选型直接沿用默认/u);
        assert.ok(selectionText.includes('**池内两桶与异构补位**'));
        assert.match(selectionText, /## 2\. 按能力偏向与异构定方案/u);
        assert.match(selectionText, /主动选型（禁止忽略直接沿用默认）/u);
        assert.match(selectionText, /严禁静默回退当前默认[^\n]*请用户确认[^\n]*非交互或无人值守态直接停报缺口/u);
      } else {
        assert.ok(skillText.includes('**按任务偏向主动选型（禁止忽略直接沿用默认）**'));
        assert.ok(skillText.includes('**何时沿用默认与缺口确认**'));
        assert.match(skillText, /严禁静默回退当前默认[^\n]*请用户确认[^\n]*非交互或无人值守态直接停报缺口/u);
        assert.ok(skillText.includes('**直达委派**'));
      }
    }
    assert.doesNotMatch(skillText + selectionText, /inspect --executor native|--include-native/u);
    assert.match(skillText, /部分宿主工具不会在 schema 中完整枚举/u);
    if (platform === 'generic') {
      assert.doesNotMatch(skillText.split('---')[1], /(?:description:).*外部执行器/u);
      assert.doesNotMatch(skillText + selectionText, /nativeModels/u);
      for (const [name, body] of Object.entries(output)) {
        if (name !== 'README.md') assert.doesNotMatch(body, /自省/u, name);
      }
    }

  });
}

// A missing attribute is a separate table cell; user text cannot add rows or columns.
test('preserves candidate order, literal values and empty optional cells', async () => {
  const command = {
    key: 'lab|local', adapter: 'custom', description: 'A\\|B\r<C> & D',
    models: [{ id: 'm`v2|a' }],
  };
  const { components: [skill] } = await renderArtifactPlan(context('codex', {
    subagentCommands: [command],
    defaultPool: { scope: 'strict', candidates: [
      { executor: command.key, model: command.models[0].id, useWhen: 'A|B\n<C>' },
      { reasoningEffort: 'high' },
    ] },
  }));
  const files = skill.content.files;
  assert.ok(files['SKILL.md'].text.includes('`"lab\\u007clocal"`'));
  const selection = files['references/executor-selection.md'].text;
  const lines = selection.split('\n');
  const poolHeader = lines.indexOf('| # | executor | model | reasoningEffort | useWhen |');
  assert.notEqual(poolHeader, -1);
  assert.deepEqual(lines.slice(poolHeader + 2, poolHeader + 4), [
    '| 1 | `"lab\\u007clocal"` | `"m\\u0060v2\\u007ca"` | — | A&#124;B &lt;C&gt; |',
    '| 2 | `"native"` | — | `"high"` | — |',
  ]);
  assert.ok(lines.includes('| `"lab\\u007clocal"` | `"custom"` | `"auto"` | `"merge"` | A&#92;&#124;B &lt;C&gt; &amp; D |'));
});

test('keeps bare native rows beside specific rows and opens a strict pool only after native filtering', async () => {
  const native = [{}, { model: 'fixed-model' }];
  const mixed = [...native, { executor: 'agy-local', model: 'external-model' }];
  for (const [platform, config, candidates, scope, includeExternal = false] of [
    ['codex', {}, native, 'strict'],
    ['codex', externalConfig, mixed, 'strict', true],
    ['codex', { ...externalConfig, routingMode: 'native-only' }, mixed, 'prefer'],
    ['generic', externalConfig, mixed, 'prefer'],
    ['generic', externalConfig, native, 'strict'],
    ['cursor', { ...externalConfig, routingMode: 'native-only' }, native, 'strict'],
  ]) {
    const { components: [skill] } = await renderArtifactPlan(context(platform, {
      ...config, defaultPool: { scope: 'strict', candidates },
    }));
    const selection = skill.content.files['references/executor-selection.md'].text;
    const lines = selection.split('\n');
    const header = lines.indexOf('| # | executor | model | reasoningEffort |');
    assert.notEqual(header, -1, platform);
    assert.ok(lines.some((line) => line.startsWith('`scope: ' + scope + '`（')), platform);
    assert.deepEqual(lines.slice(header + 2, header + 4), [
      '| 1 | `"native"` | — | — |', '| 2 | `"native"` | `"fixed-model"` | — |',
    ]);
    assert.equal(lines.includes('| 3 | `"agy-local"` | `"external-model"` | — |'), includeExternal);
  }
});

test('renders only enabled, described model rows with their published efforts and defaults', async () => {
  const commands = [{ key: 'external', adapter: 'codex', models: [
    { id: 'fixed', description: 'no|effort', efforts: [] },
    { id: 'silent' },
    { id: 'default-only', defaultEffort: 'medium', description: 'default reference' },
  ] }];
  const nativeModels = [{ id: 'host', efforts: ['low', 'high'], defaultEffort: 'high', description: 'host row' }];
  for (const [platform, routingMode, externalEnabled] of [
    ['cursor', 'auto', true], ['codex', 'native-only', false], ['generic', 'auto', false],
  ]) {
    const { components: [skill] } = await renderArtifactPlan(context(platform, {
      routingMode, nativeModels, subagentCommands: commands,
    }));
    const selection = skill.content.files['references/executor-selection.md'].text;
    const rows = selection.trimEnd().split('| executor | model | 强度 | 说明 |\n| --- | --- | --- | --- |\n')[1].split('\n');
    assert.deepEqual(rows, [
      '| `"native"` | `"host"` | `"low"`、`"high"`（默认 `"high"`） | host row |',
      ...(externalEnabled ? [
        '| `"external"` | `"fixed"` | `none` | no&#124;effort |',
        '| `"external"` | `"default-only"` | 默认 `"medium"` | default reference |',
      ] : []),
    ]);
  }
});

test('links the selection step to the active pool and annotations', async () => {
  const annotated = { id: 'marked', description: 'model specialty' };
  const commands = [{ key: 'external', adapter: 'codex', models: [annotated] }];
  for (const [config, poolMention, modelsMention, checkBeforeDefault] of [
    [{ subagentCommands: commands }, false, true, false],
    [{ subagentCommands: commands, routingMode: 'native-only' }, false, false, false],
    [{ subagentCommands: commands, defaultPool: { scope: 'prefer', candidates: [{}] } }, true, true, true],
    [{ ...externalConfig, defaultPool: { scope: 'strict', candidates: [{}] } }, true, false, true],
    [{ ...externalConfig, nativeModels: [annotated] }, false, true, true],
  ]) {
    const { components: [skill] } = await renderArtifactPlan(context('cursor', config));
    const lines = skill.content.files['SKILL.md'].text.split('\n');
    const step = lines.find((line) => line.startsWith('- **需要选型或自省**'));
    assert.ok(step.includes('references/executor-selection.md'));
    assert.equal(step.includes('默认候选池'), poolMention);
    assert.equal(step.includes('已配置模型清单与说明'), modelsMention);
    const defaultPath = lines.find((line) => line.startsWith('  - ② '));
    assert.equal(defaultPath.includes('本会话已核对选型文档'), checkBeforeDefault);
  }
});

test('adds a selection resource for any configured nativeModels entry, even without description', async () => {
  for (const [entry, expectedRow] of [
    [{ id: 'extra-mini', efforts: ['low', 'medium'] }, '| `"native"` | `"extra-mini"` | `"low"`、`"medium"` | — |'],
    [{ id: 'default-only', description: '   ', default: true }, '| `"native"` | `"default-only"` | — | 默认 |'],
    [{ id: 'annotated-model', description: 'native specialty', default: true }, '| `"native"` | `"annotated-model"` | — | native specialty · 默认 |'],
  ]) {
    const { components: [skill] } = await renderArtifactPlan(context('cursor', {
      nativeModels: [entry],
    }));
    const selection = skill.content.files['references/executor-selection.md']?.text;
    assert.ok(selection);
    assert.ok(selection.includes(expectedRow), expectedRow);
  }
  const { components: [emptySkill] } = await renderArtifactPlan(context('cursor', { nativeModels: [] }));
  assert.equal(emptySkill.content.files['references/executor-selection.md'], undefined);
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
