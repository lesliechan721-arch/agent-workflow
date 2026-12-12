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
const nativePlatforms = ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok'];
const externalCommands = [
  { key: 'codex-local', adapter: 'codex', description: '复杂重构与排查' },
  { key: 'agy-local', adapter: 'acp', acpPreset: 'agy', routingScope: 'explicit-only', modelsPolicy: 'override', models: [{ id: 'fixture-model' }] },
  { key: 'local-custom', adapter: 'plugin', plugin: 'fixture/adapter', subcommand: 'execute', options: { command: '/private/adapter' }, envFrom: { TOKEN: 'PRIVATE_TOKEN' } },
];
const externalConfig = { subagentCommands: externalCommands };
const customConfig = {
  ...externalConfig,
  defaultPool: {
    scope: 'prefer',
    candidates: [
      { executor: 'agy-local', tiers: ['strong'], useWhen: '数据库|锁`\n<details>' },
      { model: 'native-model', efforts: ['high'] },
      { executor: 'codex-local', useWhen: '第二项' },
    ],
  },
};

// Configuration in this test exercises renderer inputs independently of native host qualification.
function context(platform = 'codex', overrides = {}, basis = 'local', { managedCommands = true } = {}) {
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
      features: {
        'skill.managed-commands': managedCommands
          ? { status: 'supported', reasonCodes: [], values: ['aw.managed-commands.v3'] }
          : { status: 'unsupported', reasonCodes: ['interface-unsupported'], values: [] },
      },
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
    assert.doesNotMatch(body, /@@[A-Z0-9_]+@@/u, name);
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

// Test Value Gate: the declared platform coverage, routes, native config object,
// fragment provider and derived capabilities must agree.
test('declares v5.2 candidate pool, native rules, fragment provider and shared command package', async () => {
  assert.deepEqual(manifest.platforms, [...nativePlatforms, 'generic']);
  const { definitions, fields } = manifest.config;
  const routingKeys = ['routingMode', 'budgetProfile', 'defaultPool'];
  assert.deepEqual(CONFIG_KEYS, [...routingKeys, 'native', 'subagentCommands']);
  assert.deepEqual(manifest.artifacts.configKeys, CONFIG_KEYS);
  assert.deepEqual(Object.keys(fields), [...CONFIG_KEYS, 'subagentRetentionHours']);
  assert.deepEqual(manifest.config.presentation.groups[0].fields, routingKeys);
  assert.equal(fields.routingMode.default, 'auto');
  assert.equal(fields.budgetProfile.default, 'balanced');
  assert.doesNotMatch(fields.routingMode.choices.presets[0].description, /长上下文/u);
  for (const key of routingKeys) {
    assert.equal(fields[key].platformOnly, undefined, key);
    assert.equal(fields[key].required, undefined, key);
  }
  const poolCandidates = fields.defaultPool.properties.candidates;
  if (definitions) assert.equal(poolCandidates.items.$ref, '#/config/definitions/candidateEntry');
  assert.equal(poolCandidates.required, true);
  assert.equal(poolCandidates.validation.minItems, 1);
  assert.equal(fields.native.platformOnly, true);
  assert.equal(fields.native.type, 'object');
  assert.ok(manifest.config.platforms?.antigravity?.fields?.native?.default);
  const agyNativeDefaults = manifest.config.platforms.antigravity.fields.native.default.models;
  assert.deepEqual(
    agyNativeDefaults.map(({ id, routingScope }) => [id, routingScope]),
    [['claude-*', 'explicit-only'], ['gemini-pro-orchestrator*', 'disabled']],
  );
  const candidateEntry = definitions?.candidateEntry ?? poolCandidates.items;
  const resolveRef = (node) => (node?.$ref?.startsWith('#/config/definitions/')
    ? { ...definitions[node.$ref.slice('#/config/definitions/'.length)], ...node }
    : node);
  assert.equal(candidateEntry.variants.discriminator, 'executor');
  assert.equal(candidateEntry.variants.missing, 'native');
  assert.equal(candidateEntry.variants.cases.native.properties.model.platformOnly, true);
  assert.equal(candidateEntry.variants.cases.native.properties.efforts.platformOnly, true);
  assert.equal(resolveRef(candidateEntry.variants.cases.native.properties.efforts).type, 'set');
  assert.equal(candidateEntry.variants.otherwise.properties.model.platformOnly, undefined);
  assert.equal(candidateEntry.variants.otherwise.properties.efforts.platformOnly, undefined);
  assert.equal(resolveRef(candidateEntry.variants.otherwise.properties.efforts).type, 'set');
  assert.equal(resolveRef(candidateEntry.properties.tiers).type, 'set');
  assert.equal(candidateEntry.additionalProperties, false);
  assert.equal(candidateEntry.properties.useWhen.type, 'string');
  const { provider, hint, dependsOn, targets } = candidateEntry.suggestions;
  assert.deepEqual({ provider, hint, dependsOn, targets }, {
    provider: 'executor-model-profile', hint: 'standard', dependsOn: ['executor'], targets: ['model', 'efforts'],
  });
  for (const capability of [
    'aw.plugin-config-set.v1',
    'aw.plugin-config-platform-only.v2',
    'aw.plugin-config-platform-only.v3',
    'aw.plugin-config-platform-only.v4',
    'aw.plugin-config-summary.v2',
    'aw.plugin-config-summary.v3',
    'aw.plugin-config-summary.v4',
    'aw.plugin-config-nested-object-variants.v1',
    'aw.plugin-config-nested-object-suggestions.v1',
    'aw.plugin-config-set-suggestions.v1',
    'aw.artifact-fragments.v1',
    'aw.managed-commands.v3',
    'aw.managed-commands-generic.v1',
  ]) {
    assert.ok(manifest.requires.aw.capabilities.includes(capability), capability);
  }
  assert.deepEqual(manifest.fragmentProviders, {
    'candidate-pool': { providerConfigKeys: [] },
  });
  assert.deepEqual(manifest.scripts.fragments.render, { runner: 'node', path: './scripts/render-fragments.mjs' });
  assert.equal(fields.subagentCommands.platformOnly, undefined);
  assert.deepEqual(fields.subagentCommands.default, []);
  assert.equal(fields.subagentCommands.validation.uniqueBy, 'key');
  const scope = fields.subagentCommands.items.properties.routingScope;
  assert.deepEqual(scope.choices.presets.map(({ value }) => value), ['auto', 'explicit-only']);
  assert.match(fields.subagentCommands.items.properties.communication.description, /--no-interactive/u);
  assert.doesNotMatch(fields.subagentCommands.items.properties.communication.description, /--interactive\b/u);
  const executorField = definitions?.agentExecutor ?? candidateEntry.properties.executor;
  assert.deepEqual(executorField.valueRef, { field: 'subagentCommands', key: 'key', include: ['native'] });
  assert.deepEqual(executorField.clearsOnChange, ['model', 'efforts']);
  const modelItem = definitions?.modelCatalogRule ?? fields.subagentCommands.items.properties.models.items;
  assert.equal(modelItem.properties.defaultEffort.type, 'string');
  assert.deepEqual(modelItem.properties.routingScope.choices.presets.map(({ value }) => value), ['auto', 'explicit-only', 'disabled']);
  assert.equal(fields.subagentRetentionHours.default, 72);
  assert.deepEqual(fields.subagentRetentionHours.validation, { integer: true, minimum: 0, maximum: 2501999792 });
  const { sourceDir, platforms, mode, runtimeConfig, routes } = manifest.command;
  assert.equal(mode, 'static');
  assert.deepEqual(platforms ?? manifest.platforms, [...nativePlatforms, 'generic']);
  assert.deepEqual(
    { scope: runtimeConfig.scope ?? 'platform', keys: runtimeConfig.keys },
    { scope: 'platform', keys: ['subagentCommands', 'subagentRetentionHours', 'budgetProfile'] },
  );
  assert.equal(routes.fallback, undefined);
  const publicRoutes = ['run', 'wait', 'read', 'stop', 'list', 'send', 'inspect'];
  assert.deepEqual(routes.subcommands.map(({ name }) => name), publicRoutes);
  assert.deepEqual(manifest.extensions.permissions, [
    { name: 'subagent-read', allow: ['inspect', 'list', 'wait', 'read'].map((route) => ({ argsPrefix: [route] })) },
    { name: 'subagent-control', allow: ['run', 'send', 'stop'].map((route) => ({ argsPrefix: [route] })) },
  ]);
  for (const route of routes.subcommands) {
    assert.ok(await readFile(path.join(root, sourceDir, route.entry)));
  }
  assert.deepEqual(manifest.nativeTools.consumers, [
    { kind: 'plugin-command', tools: [{ key: 'windows-job', platforms: ['win32'], policy: 'required' }] },
    { kind: 'plugin-test', key: 'node', tools: [{ key: 'windows-job', platforms: ['win32'], policy: 'required' }] },
  ]);
});

// Test Value Gate: every delivered Skill must link to the available commands and files for its host and config.
const nativeOverrides = {
  defaultPool: { scope: 'strict', candidates: [{ model: 'fixture-native', efforts: ['high'] }] },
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
  { id: 'native-no-probe-effort-only', platform: 'pi', config: { defaultPool: { scope: 'strict', candidates: [{ efforts: ['low'] }] } }, selection: true, custom: true },
  { id: 'generic-zero', platform: 'generic' },
  { id: 'generic-external-defaults', platform: 'generic', config: externalConfig, selection: true, external: true },
  { id: 'generic-external-custom', platform: 'generic', config: customConfig, selection: true, external: true, custom: true },
  { id: 'generic-external-native-only', platform: 'generic', config: nativeOnly, selection: true, external: true },
  { id: 'generic-native-override', platform: 'generic', config: nativeOverrides, selection: true, custom: true },
  { id: 'generic-offline-external', platform: 'generic', managedCommands: false, config: externalConfig },
  { id: 'generic-offline-filtered', platform: 'generic', managedCommands: false, config: nativeOnly },
  { id: 'generic-offline-mixed-pool', platform: 'generic', managedCommands: false, config: customConfig, selection: true, custom: true },
  { id: 'codex-offline-external', platform: 'codex', managedCommands: false, config: externalConfig },
  { id: 'codex-offline-mixed-pool', platform: 'codex', managedCommands: false, config: customConfig, selection: true, custom: true },
  { id: 'antigravity-offline-external', platform: 'antigravity', managedCommands: false, config: externalConfig },
];

for (const { id, platform, basis, managedCommands = true, config, selection = false, external = false, custom = false } of scenarios) {
  test(`renders a closed Skill with zero agent components for ${id}`, async () => {
    const { components, omitted, unmet } = await renderArtifactPlan(context(platform, config, basis, { managedCommands }));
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
    assert.equal(Object.keys(output).some((name) => name.startsWith('docs/')), false);
    assert.equal(Object.hasOwn(output, 'agents/openai.yaml'), platform !== 'generic');
    assert.equal(Object.keys(output).some((name) => name.startsWith('scripts/')), false);
    // Zero-config and configured Skills expose the 4-tier quick table without legacy config keys or `deep`
    assert.ok(skillText.includes('| 档位 | 一句话硬判据 |'), id);
    assert.ok(skillText.includes('`fast`') && skillText.includes('`standard`') && skillText.includes('`strong`') && skillText.includes('`frontier`'), id);
    assert.doesNotMatch(skillText, /\bdeep\b|subagentCommands|nativeModels|routingMode=|budgetProfile=|长上下文/u, id);
    // Native zero-hop inline boundary rule must not bait reading assets/task-instructions.md
    assert.doesNotMatch(skillText, /assets\/task-instructions\.md/u, id);
    assert.match(output['assets/task-instructions.md'], /权限取本次授权与实际工具权限的交集/u);
    const selectionText = output[selectionPath] ?? '';
    assert.doesNotMatch(selectionText, /\bdeep\b|subagentCommands|nativeModels|routingMode=|budgetProfile=/u, id);
    const readme = output['README.md'];
    for (const section of ['适合使用', '不适合使用', '工作方式与结果', '边界', '参考资料（按需读取）']) {
      assert.ok(readme.includes('## ' + section), section);
    }
    assert.match(readme, /\[任务指令\]\(assets\/task-instructions.md\)/u);
    assert.equal(readme.includes('references/executor-selection.md'), selection);
    assert.equal(readme.includes('references/external-execution.md'), external);

    if (platform === 'antigravity') {
      assert.match(skillText.split('---')[1], /description:[^\n]*Antigravity[^\n]*swarm[^\n]*invoke_subagent/u);
      assert.match(skillText, /显式授权[^\n]*优先通过 `swarm`/u);
      for (const fragment of ['`brief`', '`kill`', 'no swarm yet; only the coordinator can start one', 'TypeName', 'invoke_subagent', 'Model: "inherit"']) {
        assert.ok(skillText.includes(fragment), fragment);
      }
      assert.doesNotMatch(skillText, /\bswarm_wait\b|\bread_board\b|workspace: "inherit"/u);
      if (selection) {
        assert.match(selectionText, /Antigravity 原生家族通配解析\*\*（仅适用 `native`）/u);
        if (external) assert.match(selectionText, /外部执行器（含 `acp` 的 `agy` 预设）均通过 `inspect` 返回独立模型 ID 与 `--reasoning-effort`/u);
      }
    } else {
      assert.doesNotMatch(skillText.split('---')[1], /\bswarm\b|\binvoke_subagent\b/u);
      assert.doesNotMatch(skillText + selectionText, /家族通配|变体家族|\*-high/u, id);
      for (const [name, body] of Object.entries(output)) {
        if (!(external && (name === selectionPath || name === executionPath))) {
          assert.doesNotMatch(body, /\bswarm(?:_wait)?\b|\binvoke_subagent\b|@coordinator/u, name);
        }
      }
    }

    const invocations = Object.values(output).flatMap((body) =>
      [...body.matchAll(/^\{\{aw\.command\}\} ([a-z]+)([^\n]*)/gm)].map(([, action, args]) => [action, args]));
    if (external) {
      assert.deepEqual(new Set(invocations.map(([action]) => action)), new Set(['inspect', 'run', 'wait', 'read', 'stop', 'list', 'send']));
      assert.ok(invocations.every(([, args]) => !args.includes('--platform')));
      assert.match(skillText, /`native`/u);
      if (config?.routingMode === 'native-only') {
        assert.match(skillText, /全局仅原生/u);
        assert.match(selectionText, /\| key \| adapter \| 说明 \|/u);
        assert.doesNotMatch(selectionText, /\| key \| adapter \| routingScope \| 说明 \|/u);
        assert.doesNotMatch(selectionText, /inspect --all|filtered-model/u);
        assert.equal(selectionText.includes('有效原生默认候选池'), custom);
      } else {
        assert.match(skillText, /省略 `efforts` 不走快路径/u);
        assert.match(skillText, /允许自动选用已启用外部执行器/u);
        assert.match(selectionText, /\| key \| adapter \| routingScope \| 说明 \|/u);
        assert.match(selectionText, /\| `agy-local` \| `acp` \| `explicit-only` \| 仅限静态白名单 \|/u);
        assert.match(selectionText, /inspect --all/u);
        assert.match(selectionText, /inspect --executor "<k1>" --executor "<k2>"/u);
      }
      assert.doesNotMatch(selectionText, /PRIVATE_TOKEN|\/private\/adapter|需要解析含 `\*` 的家族通配|解析家族通配/u);
      assert.match(selectionText, /tier_efforts`（执行器头部共用值或模型行/u);
      assert.match(output[executionPath], /\[efforts=none\][^\n]*省略 `--reasoning-effort`/u);
      assert.equal(Object.hasOwn(output, 'docs/acp.md'), false);
      assert.equal(Object.hasOwn(output, 'docs/antigravity.md'), false);
      const commText = output['references/communication.md'];
      assert.match(output[executionPath], /--no-interactive/u);
      assert.match(output[executionPath], /awaiting_parent=true/u);
      assert.match(output[executionPath], /严禁对未回复的 `awaiting_parent=true` 句柄直接重跑 `wait`/u);
      assert.match(output[executionPath], /\{\{aw\.command\}\} run --executor "<key>" --prompt-file "<path>"/u);
      assert.match(output[executionPath], /\{\{aw\.command\}\} send --run "<run>" --text-file "<path>"/u);
      assert.match(output[executionPath], /\{\{aw\.command\}\} send --run "<run>" --text "<msg>"/u);
      assert.match(output[executionPath], /先用文件写工具写仓外临时 UTF-8 文件再传 `--prompt-file`/u);
      assert.match(output[executionPath], /协作不扩权/u);
      assert.match(output[executionPath], /异步 `run --resume` 回执的 `prev_execution`/u);
      assert.match(output[executionPath], /不要传 `--inline-bytes 0`/u);
      assert.match(output[executionPath], /不要再二次读盘读取导出文件/u);
      assert.doesNotMatch(output[executionPath], /read_file|\*-high/u);
      assert.match(commText, /--no-interactive/u);
      assert.match(commText, /awaiting_parent=true/u);
      assert.doesNotMatch(skillText + output[executionPath] + commText, /(?<!no)-interactive\b|read="/u);
    } else {
      assert.equal(Object.values(output).some((body) => body.includes('{{aw.command}}')), false);
      assert.doesNotMatch(skillText + selectionText, /removed-executor|codex-local|agy-local/u);
      assert.doesNotMatch(skillText + selectionText, /自省/u);
    }

    assert.doesNotMatch(skillText + selectionText, /inspect --executor native|--include-native/u);
    if (!managedCommands) {
      assert.doesNotMatch(skillText.split('---')[1], /(?:description:).*外部执行器/u);
      for (const [name, body] of Object.entries(output)) {
        if (name !== 'README.md') assert.doesNotMatch(body, /自省/u, name);
      }
    } else if (platform === 'generic' && external) {
      assert.match(skillText.split('---')[1], /(?:description:).*外部执行器/u);
      assert.doesNotMatch(skillText, /不含 AW 托管外部执行器/u);
      assert.doesNotMatch(skillText, /明确要求 AW 托管外部执行器[^\n]*停止并报告缺口/u);
    } else if (platform === 'generic') {
      assert.doesNotMatch(skillText, /不含 AW 托管外部执行器/u);
    }
  });
}

// Safe tokens render as bare backticks; special characters fall back to JSON-quoted backticks.
test('preserves candidate order, safe vs escaped code formatting, and dynamic column pruning', async () => {
  const command = {
    key: 'lab|local', adapter: 'plugin', description: 'A\\|B\r<C> & D',
    models: [{ id: 'm`v2|a', routingScope: 'auto' }],
  };
  const { components: [skill] } = await renderArtifactPlan(context('codex', {
    subagentCommands: [command],
    defaultPool: { scope: 'strict', candidates: [
      { executor: command.key, model: command.models[0].id, tiers: ['strong', 'frontier'], useWhen: 'A|B\n<C>' },
      { efforts: ['high'] },
    ] },
  }));
  const files = skill.content.files;
  assert.ok(files['SKILL.md'].text.includes('`"lab\\u007clocal"`'));
  const selection = files['references/executor-selection.md'].text;
  const lines = selection.split('\n');
  const poolHeader = lines.indexOf('| # | executor | model | tiers | efforts | useWhen |');
  assert.notEqual(poolHeader, -1);
  assert.deepEqual(lines.slice(poolHeader + 2, poolHeader + 4), [
    '| 1 | `"lab\\u007clocal"` | `"m\\u0060v2\\u007ca"` | `strong`, `frontier` | — | A&#124;B &lt;C&gt; |',
    '| 2 | `native` | — | — | `high` | — |',
  ]);
  assert.ok(lines.includes('| `"lab\\u007clocal"` | `plugin` | `auto` | A&#92;&#124;B &lt;C&gt; &amp; D |'));
});

test('keeps bare native rows beside specific rows and downgrades strict pool to prefer when external entries are stripped', async () => {
  const nativeRows = [{}, { model: 'fixed-model' }];
  const mixed = [...nativeRows, { executor: 'agy-local', model: 'external-model' }];
  for (const [platform, config, candidates, scope, includeExternal = false, managedCommands = true] of [
    ['codex', {}, nativeRows, 'strict'],
    ['codex', externalConfig, mixed, 'strict', true],
    ['codex', { ...externalConfig, routingMode: 'native-only' }, mixed, 'prefer'],
    ['codex', externalConfig, mixed, 'prefer', false, false],
    ['generic', externalConfig, mixed, 'strict', true, true],
    ['generic', { ...externalConfig, routingMode: 'native-only' }, mixed, 'prefer', false, true],
    ['generic', externalConfig, mixed, 'prefer', false, false],
    ['generic', externalConfig, nativeRows, 'strict', false, false],
    ['grok', { ...externalConfig, routingMode: 'native-only' }, nativeRows, 'strict'],
  ]) {
    const { components: [skill] } = await renderArtifactPlan(context(platform, {
      ...config, defaultPool: { scope: 'strict', candidates },
    }, 'local', { managedCommands }));
    const selection = skill.content.files['references/executor-selection.md'].text;
    const lines = selection.split('\n');
    const header = lines.indexOf('| # | executor | model |');
    assert.notEqual(header, -1, `${platform}:${managedCommands}`);
    assert.ok(lines.some((line) => line.startsWith('`scope: ' + scope + '`（')), `${platform}:${managedCommands}`);
    assert.deepEqual(lines.slice(header + 2, header + 4), [
      '| 1 | `native` | — |', '| 2 | `native` | `fixed-model` |',
    ]);
    assert.equal(lines.includes('| 3 | `agy-local` | `external-model` |'), includeExternal);
  }
});

test('renders native redlines, counter-override exceptions, and override whitelist without leaking executor column when native-only', async () => {
  // Pure redline-only (explicit-only / disabled) native rules keep SKILL.md inline with no selection file
  const pureRedline = {
    native: {
      models: [
        { id: 'claude-*', routingScope: 'explicit-only', description: '消耗单独配额' },
        { id: 'gemini-pro-orchestrator*', routingScope: 'disabled' },
      ],
    },
  };
  const { components: [inlineSkill] } = await renderArtifactPlan(context('antigravity', pureRedline));
  assert.equal(inlineSkill.content.files['references/executor-selection.md'], undefined);
  assert.match(inlineSkill.content.files['SKILL.md'].text, /\*\*原生模型红线\*\*/u);
  assert.match(inlineSkill.content.files['SKILL.md'].text, /`claude-\*`（`explicit-only` — 消耗单独配额，仅当轮点名或池内显式锁具体 ID 时放行）/u);
  assert.match(inlineSkill.content.files['SKILL.md'].text, /`gemini-pro-orchestrator\*`（`disabled`，禁止调用）/u);

  // Adding a more-specific auto counter-override projects both the redline exception in SKILL.md and rules table in executor-selection.md
  const withException = {
    native: {
      models: [
        ...pureRedline.native.models,
        { id: 'claude-sonnet-4-6', routingScope: 'auto' },
      ],
    },
  };
  const { components: [exceptionSkill] } = await renderArtifactPlan(context('antigravity', withException));
  assert.match(exceptionSkill.content.files['SKILL.md'].text, /`claude-\*`.*例外：`claude-sonnet-4-6`（`auto`） 按具体度覆写/u);
  assert.ok(exceptionSkill.content.files['references/executor-selection.md']?.text.includes('| `claude-sonnet-4-6` | `auto` | — |'));

  // Native override triggers selection file and renders static whitelist + model rules table without executor col
  const nativeOverride = {
    native: {
      modelsPolicy: 'override',
      models: [
        { id: 'gpt-5.4', tiers: ['standard', 'strong'], efforts: ['medium', 'high'], defaultEffort: 'medium', default: true, description: 'main' },
        { id: 'legacy-*', routingScope: 'disabled' },
      ],
    },
  };
  const { components: [overrideSkill] } = await renderArtifactPlan(context('codex', nativeOverride));
  assert.match(overrideSkill.content.files['SKILL.md'].text, /原生仅限精确白名单自动选型（`gpt-5\.4`）/u);
  const selection = overrideSkill.content.files['references/executor-selection.md'].text;
  assert.ok(selection.includes('| id / pattern | routingScope | tiers | efforts | 说明 |'));
  assert.ok(selection.includes('| `gpt-5.4` | `auto` | `standard`, `strong` | `medium`, `high` | main · 默认强度: `medium` · 默认 |'));
  assert.ok(selection.includes('| `legacy-*` | `disabled` | — | — | — |'));
  assert.ok(!selection.includes('| executor |'));

  // With external commands present, executor column is included in model rules table
  const { components: [mixedSkill] } = await renderArtifactPlan(context('codex', {
    ...nativeOverride,
    subagentCommands: [{ key: 'ext', adapter: 'codex', models: [{ id: 'ext-fast', tiers: ['fast'] }] }],
  }));
  const mixedSelection = mixedSkill.content.files['references/executor-selection.md'].text;
  assert.ok(mixedSelection.includes('| executor | id / pattern | routingScope | tiers | efforts | 说明 |'));
  assert.ok(mixedSelection.includes('| `ext` | `ext-fast` | `auto` | `fast` | — | — |'));

  // Generic renders native redlines, override whitelist, and rules table across both local and offline modes
  const { components: [genericRedlineSkill] } = await renderArtifactPlan(context('generic', pureRedline));
  assert.equal(genericRedlineSkill.content.files['references/executor-selection.md'], undefined);
  assert.match(genericRedlineSkill.content.files['SKILL.md'].text, /\*\*原生模型红线\*\*/u);
  assert.match(genericRedlineSkill.content.files['SKILL.md'].text, /`claude-\*`（`explicit-only` — 消耗单独配额/u);
  assert.match(genericRedlineSkill.content.files['SKILL.md'].text, /模型命中 `disabled`/u);

  for (const platform of ['generic', 'codex']) {
    const { components: [offlineWithNative] } = await renderArtifactPlan(context(platform, {
      ...nativeOverride,
      subagentCommands: [{ key: 'ext', adapter: 'codex', models: [{ id: 'ext-fast', tiers: ['fast'] }] }],
    }, 'local', { managedCommands: false }));
    const offlineFiles = await materializedFiles(offlineWithNative);
    assert.equal(Object.values(offlineFiles).some((body) => body.includes('{{aw.command}}')), false, platform);
    assert.equal(Object.hasOwn(offlineFiles, 'references/external-execution.md'), false, platform);
    assert.match(offlineFiles['SKILL.md'], /原生仅限精确白名单自动选型（`gpt-5\.4`）/u, platform);
    assert.ok(offlineFiles['references/executor-selection.md'].includes('| `gpt-5.4` | `auto` | `standard`, `strong` | `medium`, `high` | main · 默认强度: `medium` · 默认 |'), platform);
    assert.ok(!offlineFiles['references/executor-selection.md'].includes('`ext-fast`'), platform);
    assert.ok(!offlineFiles['references/executor-selection.md'].includes('| executor |'), platform);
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

test('override native redline filters wildcard-disabled entries, escapes backticks, and omits phantom rule pointer when native.models is empty', async () => {
  // B4 & B6: disabled wildcard wins over exact entry with omitted scope, and unclosed backticks in description are escaped.
  const { components: [overrideSkill] } = await renderArtifactPlan(context('codex', {
    native: {
      modelsPolicy: 'override',
      models: [
        { id: 'gemini-pro-orchestrator*', routingScope: 'disabled', description: 'avoid `unclosed' },
        { id: 'gemini-pro-orchestrator-v1' },
      ],
    },
  }));
  const overrideSkillMd = overrideSkill.content.files['SKILL.md'].text;
  assert.ok(overrideSkillMd.includes('有效精确白名单为空'));
  assert.ok(!overrideSkillMd.includes('自动选型（`gemini-pro-orchestrator-v1`）'));
  assert.ok(overrideSkillMd.includes('avoid &#96;unclosed'));

  // B5: defaultPool without native.models must not reference a non-existent native rules table.
  const { components: [noRulesSkill] } = await renderArtifactPlan(context('codex', {
    defaultPool: { scope: 'prefer', candidates: [{ executor: 'native', tiers: ['fast'], model: 'gpt-5-mini' }] },
  }));
  const noRulesSelection = noRulesSkill.content.files['references/executor-selection.md'].text;
  assert.ok(!noRulesSelection.includes('叠加下方原生模型规则'));
  assert.ok(noRulesSelection.includes('直接从宿主原生工具暴露的模型与推理强度枚举筛选可用原生模型。'));

  // Offline inline and selection outputs prune the external-stripping clause, and disabled-only guard omits explicit-only phrase
  const { components: [offlineInline] } = await renderArtifactPlan(context('generic', {}, 'local', { managedCommands: false }));
  assert.ok(!offlineInline.content.files['SKILL.md'].text.includes('未因禁外发剥离外部项'));
  const { components: [offlineSelection] } = await renderArtifactPlan(context('generic', {
    defaultPool: { scope: 'strict', candidates: [{ executor: 'native', model: 'm1' }] },
  }, 'local', { managedCommands: false }));
  assert.ok(!offlineSelection.content.files['references/executor-selection.md'].text.includes('未因禁外发剥离外部项'));
  const { components: [disabledOnlySkill] } = await renderArtifactPlan(context('antigravity', {
    native: {
      modelsPolicy: 'override',
      models: [
        { id: 'gemini-4-carbon-high', routingScope: 'auto' },
        { id: 'gemini-pro-orchestrator*', routingScope: 'disabled' },
      ],
    },
  }));
  assert.ok(!disabledOnlySkill.content.files['references/executor-selection.md'].text.includes('命中 `explicit-only` 放行'));
});
