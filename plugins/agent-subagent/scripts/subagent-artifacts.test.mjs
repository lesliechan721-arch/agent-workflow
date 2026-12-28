import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import * as modelPolicy from '../commands/scripts/introspection/model-policy.mjs';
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
      { executor: 'agy-local', minEffort: 'high', maxEffort: 'max', useWhen: '数据库|锁`\n<details>' },
      { model: 'native-model', minEffort: 'high', maxEffort: 'high' },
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
// modelProfiles, fragment provider and derived capabilities must agree.
test('declares modelProfiles, candidate pool bounds, channel rules, fragment provider and shared command package', async () => {
  assert.deepEqual(manifest.platforms, [...nativePlatforms, 'generic']);
  assert.equal('resolveModelPolicy' in modelPolicy, false);
  const { definitions, fields } = manifest.config;
  const routingKeys = ['routingMode', 'budgetProfile', 'modelProfiles', 'defaultPool'];
  assert.deepEqual(CONFIG_KEYS, [...routingKeys, 'native', 'subagentCommands']);
  assert.deepEqual(manifest.artifacts.configKeys, CONFIG_KEYS);
  assert.deepEqual(Object.keys(fields), [...CONFIG_KEYS, 'subagentRetentionHours']);
  assert.deepEqual(manifest.config.presentation.groups[0].fields, routingKeys);
  assert.equal(fields.routingMode.default, 'auto');
  assert.equal(fields.budgetProfile.default, 'balanced');
  assert.deepEqual(fields.modelProfiles.default, []);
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
  assert.ok(agyNativeDefaults.every((rule) => typeof rule.reason === 'string' && !Object.hasOwn(rule, 'description')));
  const candidateEntry = definitions?.candidateEntry ?? poolCandidates.items;
  const resolveRef = (node) => (node?.$ref?.startsWith('#/config/definitions/')
    ? { ...definitions[node.$ref.slice('#/config/definitions/'.length)], ...node }
    : node);
  assert.equal(candidateEntry.variants.discriminator, 'executor');
  assert.equal(candidateEntry.variants.missing, 'native');
  assert.equal(candidateEntry.variants.cases.native.properties.model.platformOnly, true);
  assert.equal(candidateEntry.variants.cases.native.properties.minEffort.platformOnly, true);
  assert.equal(candidateEntry.variants.cases.native.properties.maxEffort.platformOnly, true);
  assert.equal(resolveRef(candidateEntry.variants.cases.native.properties.minEffort).type, 'string');
  assert.equal(candidateEntry.variants.otherwise.properties.model.platformOnly, undefined);
  assert.equal(candidateEntry.variants.otherwise.properties.minEffort.platformOnly, undefined);
  assert.equal(candidateEntry.variants.otherwise.properties.maxEffort.platformOnly, undefined);
  assert.equal(resolveRef(candidateEntry.variants.otherwise.properties.maxEffort).type, 'string');
  assert.equal(candidateEntry.properties.tiers, undefined);
  assert.equal(candidateEntry.variants.cases.native.properties.efforts, undefined);
  assert.equal(candidateEntry.variants.otherwise.properties.efforts, undefined);
  assert.equal(candidateEntry.additionalProperties, false);
  assert.equal(candidateEntry.properties.useWhen.type, 'string');
  const { provider, hint, dependsOn, targets } = candidateEntry.suggestions;
  assert.deepEqual({ provider, hint, dependsOn, targets }, {
    provider: 'executor-model-profile', hint: 'standard', dependsOn: ['executor'], targets: ['model', 'minEffort', 'maxEffort'],
  });
  for (const capability of [
    'aw.plugin-config-set.v1',
    'aw.plugin-config-platform-only.v2',
    'aw.plugin-config-platform-only.v3',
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
  assert.equal(manifest.requires.aw.capabilities.includes('aw.plugin-config-platform-only.v4'), false);
  assert.deepEqual(manifest.fragmentProviders, {
    'candidate-pool': { providerConfigKeys: [] },
  });
  assert.deepEqual(manifest.scripts.fragments.render, { runner: 'node', path: './scripts/render-fragments.mjs' });
  assert.equal(fields.subagentCommands.platformOnly, undefined);
  assert.deepEqual(fields.subagentCommands.default, []);
  assert.equal(fields.subagentCommands.validation.uniqueBy, 'key');
  const scope = fields.subagentCommands.items.properties.routingScope;
  assert.deepEqual(scope.choices.presets.map(({ value }) => value), ['auto', 'explicit-only']);
  // Static contract exception: public config field descriptions are read directly by users and web-ui and must reference --no-interactive rather than the retired --interactive flag; behavior test is not suitable because config metadata text is not executed by the CLI parser.
  assert.match(fields.subagentCommands.items.properties.communication.description, /--no-interactive/u);
  assert.doesNotMatch(fields.subagentCommands.items.properties.communication.description, /--interactive\b/u);
  const executorField = definitions?.agentExecutor ?? candidateEntry.properties.executor;
  assert.deepEqual(executorField.valueRef, { field: 'subagentCommands', key: 'key', include: ['native'] });
  assert.deepEqual(executorField.clearsOnChange, ['model', 'minEffort', 'maxEffort']);
  const modelItem = definitions?.modelChannelRule ?? fields.subagentCommands.items.properties.models.items;
  assert.equal(modelItem.properties.defaultEffort.type, 'string');
  assert.equal(modelItem.properties.reason.type, 'string');
  assert.equal(modelItem.properties.tiers, undefined);
  assert.equal(modelItem.properties.description, undefined);
  assert.deepEqual(modelItem.properties.routingScope.choices.presets.map(({ value }) => value), ['auto', 'explicit-only', 'disabled']);
  assert.equal(fields.subagentRetentionHours.default, 72);
  assert.deepEqual(fields.subagentRetentionHours.validation, { integer: true, minimum: 0, maximum: 2501999792 });
  const { sourceDir, platforms, mode, runtimeConfig, routes } = manifest.command;
  assert.equal(mode, 'static');
  assert.deepEqual(platforms ?? manifest.platforms, [...nativePlatforms, 'generic']);
  assert.deepEqual(
    { scope: runtimeConfig.scope ?? 'platform', keys: runtimeConfig.keys },
    { scope: 'platform', keys: ['subagentCommands', 'subagentRetentionHours', 'budgetProfile', 'modelProfiles'] },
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
  defaultPool: { scope: 'strict', candidates: [{ model: 'fixture-native', minEffort: 'high', maxEffort: 'high' }] },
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
  { id: 'native-no-probe-effort-only', platform: 'pi', config: { defaultPool: { scope: 'strict', candidates: [{ minEffort: 'low', maxEffort: 'low' }] } }, selection: true, custom: true },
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
    assert.equal(Object.hasOwn(output, 'agents/openai.yaml'), platform === 'codex');
    assert.equal(Object.keys(output).some((name) => name.startsWith('scripts/')), false);
    // Static contract exception: rendered Skills must expose the 4 public tier identifiers and never leak retired config keys, internal JSON field names, or a native bait path to assets/task-instructions.md; behavior test is not suitable because all 8 platforms and offline/native-only variants must be verified deterministically without live host sessions.
    assert.ok(skillText.includes('`fast`') && skillText.includes('`standard`') && skillText.includes('`strong`') && skillText.includes('`frontier`'), id);
    assert.doesNotMatch(skillText, /\bdeep\b|subagentCommands|nativeModels|routingMode=|budgetProfile=/u, id);
    const selectionText = output[selectionPath] ?? '';
    // Empty modelProfiles must not emit a redundant table header
    assert.equal(skillText.includes('### 全局模型画像'), false, id);
    assert.equal(skillText.includes('**全局模型画像**'), false, id);
    assert.equal(selectionText.includes('### 全局模型画像'), false, id);
    assert.doesNotMatch(skillText + selectionText, /\b(?:minEffort|maxEffort|explorePool|advisorPool|swarmPool|arenaPool|arenaJudgePool|verifyPool|reviewPool|adversarialReviewPool)\b/u, id);
    assert.doesNotMatch(skillText + selectionText, /clamp\(baseline/u, id);
    assert.doesNotMatch(skillText, /assets\/task-instructions\.md/u, id);
    // Static contract exception: external CLI flag --instructions-file must not leak into native delegation sections across rendered platform/offline variants; behavior test is not suitable because all 8 platforms and offline/native-only variants must be verified deterministically without live host sessions.
    assert.doesNotMatch(skillText, /--instructions-file/u, id);
    // Static contract exception: assets/task-instructions.md is forwarded verbatim to subagent models and must preserve the permission-intersection safety invariant; behavior test is not suitable because model-consumed safety policy text is not executable code.
    assert.match(output['assets/task-instructions.md'], /权限取本次授权与实际工具权限的交集/u);
    assert.doesNotMatch(selectionText, /\bdeep\b|subagentCommands|nativeModels|routingMode=|budgetProfile=/u, id);
    const readme = output['README.md'];
    for (const section of ['适合使用', '不适合使用', '工作方式与结果', '边界', '参考资料（按需读取）']) {
      assert.ok(readme.includes('## ' + section), section);
    }
    assert.match(readme, /\[任务指令\]\(assets\/task-instructions.md\)/u);
    assert.equal(readme.includes('references/executor-selection.md'), selection);
    assert.equal(readme.includes('references/external-execution.md'), external);

    // Static contract exception: frontmatter metadata and Antigravity-only host tool bindings (swarm/invoke_subagent) must stay isolated to Antigravity renders and never leak into other hosts; behavior test is not suitable because cross-host Skill prompt isolation must be verified deterministically across all 8 targets without live host sessions.
    if (platform === 'antigravity') {
      assert.match(skillText.split('---')[1], /description:[^\n]*Antigravity[^\n]*swarm[^\n]*invoke_subagent/u);
      assert.match(skillText, /显式授权[^\n]*优先通过 `swarm`/u);
      for (const fragment of ['`brief`', '`kill`', 'no swarm yet; only the coordinator can start one', 'TypeName', 'invoke_subagent', 'Model: "inherit"', '`waiting`', '`working`', '`share`/`branch`']) {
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

    // Static contract exception: rendered Markdown templates expose the 7-verb {{aw.command}} public CLI surface and must never instruct models to pass retired --platform flags; behavior test is not suitable because Markdown command templates are consumed by models rather than executed directly.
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
        assert.match(skillText, /未锁定单一强度不走快路径/u);
        assert.match(skillText, /允许自动选用已启用外部执行器/u);
        assert.match(selectionText, /\| key \| adapter \| routingScope \| 说明 \|/u);
        assert.match(selectionText, /\| `agy-local` \| `acp` \| `explicit-only` \| 仅限静态白名单 \|/u);
        assert.match(selectionText, /inspect --all/u);
        assert.match(selectionText, /inspect --executor "<k1>" --executor "<k2>"/u);
        assert.match(selectionText, /inspect --executor "<k1>" --include-legacy/u);
      }
      assert.doesNotMatch(selectionText, /PRIVATE_TOKEN|\/private\/adapter|需要解析含 `\*` 的家族通配|解析家族通配/u);
      assert.equal(Object.hasOwn(output, 'docs/acp.md'), false);
      assert.equal(Object.hasOwn(output, 'docs/antigravity.md'), false);
      // Static contract exception: references/external-execution.md and references/communication.md define model-consumed CLI flags (--no-interactive, --prompt-file, --text-file), the awaiting_parent=true wait-deadlock prohibition, and absence of retired flags; behavior test is not suitable because these reference documents are read directly by models.
      const commText = output['references/communication.md'];
      assert.match(output[executionPath], /--no-interactive/u);
      assert.match(output[executionPath], /awaiting_parent=true/u);
      assert.match(output[executionPath], /严禁对未回复的 `awaiting_parent=true` 句柄直接重跑 `wait`/u);
      assert.match(output[executionPath], /\{\{aw\.command\}\} run --executor "<key>" --prompt-file "<path>"/u);
      assert.match(output[executionPath], /\{\{aw\.command\}\} send --run "<run>" --text-file "<path>"/u);
      assert.match(output[executionPath], /\{\{aw\.command\}\} send --run "<run>" --text "<msg>"/u);
      assert.doesNotMatch(output[executionPath], /read_file|\*-high/u);
      assert.match(commText, /--no-interactive/u);
      assert.match(commText, /awaiting_parent=true/u);
      assert.doesNotMatch(skillText + output[executionPath] + commText, /(?<!no)-interactive\b|read="/u);
    } else {
      // Static contract exception: native-only and offline renders must omit external command placeholders, --instructions-file, and configured external executor keys; behavior test is not suitable because absence across all platform/offline variants must be verified directly on the rendered Markdown artifacts.
      assert.equal(Object.values(output).some((body) => body.includes('{{aw.command}}')), false);
      assert.equal(Object.values(output).some((body) => body.includes('--instructions-file')), false, id);
      assert.doesNotMatch(skillText.split('---')[1], /(?:description:).*外部执行器/u, id);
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
      { executor: command.key, model: command.models[0].id, minEffort: 'high', maxEffort: 'max', useWhen: 'A|B\n<C>' },
      { minEffort: 'high', maxEffort: 'high' },
    ] },
  }));
  const files = skill.content.files;
  assert.ok(files['SKILL.md'].text.includes('`"lab\\u007clocal"`'));
  const selection = files['references/executor-selection.md'].text;
  const lines = selection.split('\n');
  const poolHeader = lines.indexOf('| # | executor | model | effort | useWhen |');
  assert.notEqual(poolHeader, -1);
  assert.deepEqual(lines.slice(poolHeader + 2, poolHeader + 4), [
    '| 1 | `"lab\\u007clocal"` | `"m\\u0060v2\\u007ca"` | `high..max` | A&#124;B &lt;C&gt; |',
    '| 2 | `native` | — | `high` | — |',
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

test('renders native redlines, counter-override exceptions, and channel rules table without tiers or description', async () => {
  // Pure redline-only (explicit-only / disabled) native rules keep SKILL.md inline with no selection file
  const pureRedline = {
    native: {
      models: [
        { id: 'claude-*', routingScope: 'explicit-only', reason: '消耗单独配额' },
        { id: 'gemini-pro-orchestrator*', routingScope: 'disabled' },
      ],
    },
  };
  const { components: [inlineSkill] } = await renderArtifactPlan(context('antigravity', pureRedline));
  assert.equal(inlineSkill.content.files['references/executor-selection.md'], undefined);
  assert.match(inlineSkill.content.files['SKILL.md'].text, /\*\*原生模型红线\*\*/u);
  assert.match(inlineSkill.content.files['SKILL.md'].text, /`claude-\*`（`explicit-only` — 消耗单独配额，仅当轮点名或池内显式指定时放行）/u);
  assert.match(inlineSkill.content.files['SKILL.md'].text, /`gemini-pro-orchestrator\*`（`disabled`，禁止调用）/u);

  // Adding a more-specific auto counter-override projects both the redline exception in SKILL.md and channel rules table in executor-selection.md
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
  const exceptionSelection = exceptionSkill.content.files['references/executor-selection.md'].text;
  assert.ok(exceptionSelection.includes('| `claude-sonnet-4-6` | `auto` | — |'));
  assert.ok(exceptionSelection.includes('命中 `explicit-only` 放行'));

  // Native override triggers selection file and renders static whitelist + channel rules table without executor/tiers cols
  const nativeOverride = {
    native: {
      modelsPolicy: 'override',
      models: [
        { id: 'gpt-5.4', efforts: ['medium', 'high'], defaultEffort: 'medium', default: true, reason: 'main' },
        { id: 'legacy-*', routingScope: 'disabled' },
      ],
    },
  };
  const { components: [overrideSkill] } = await renderArtifactPlan(context('codex', nativeOverride));
  assert.match(overrideSkill.content.files['SKILL.md'].text, /原生仅限精确白名单自动选型（`gpt-5\.4`）/u);
  const selection = overrideSkill.content.files['references/executor-selection.md'].text;
  assert.ok(selection.includes('### 渠道模型规则'));
  assert.ok(selection.includes('| id / pattern | routingScope | efforts | defaultEffort | reason |'));
  assert.ok(selection.includes('| `gpt-5.4` | `auto` | `medium`, `high` | `medium` | main · 默认 |'));
  assert.ok(selection.includes('| `legacy-*` | `disabled` | — | — | — |'));
  assert.ok(!selection.includes('| executor |'));
  assert.ok(!selection.includes('| tiers |'));

  // With external commands present, executor column is included in channel rules table
  const { components: [mixedSkill] } = await renderArtifactPlan(context('codex', {
    ...nativeOverride,
    subagentCommands: [{ key: 'ext', adapter: 'codex', models: [{ id: 'ext-fast', efforts: ['low', 'medium'], reason: '快速渠道' }] }],
  }));
  const mixedSelection = mixedSkill.content.files['references/executor-selection.md'].text;
  assert.ok(mixedSelection.includes('| executor | id / pattern | routingScope | efforts | defaultEffort | reason |'));
  assert.ok(mixedSelection.includes('| `ext` | `ext-fast` | `auto` | `low`, `medium` | — | 快速渠道 |'));

  // Generic renders native redlines, override whitelist, and channel rules table across both local and offline modes
  const { components: [genericRedlineSkill] } = await renderArtifactPlan(context('generic', pureRedline));
  assert.equal(genericRedlineSkill.content.files['references/executor-selection.md'], undefined);
  assert.match(genericRedlineSkill.content.files['SKILL.md'].text, /\*\*原生模型红线\*\*/u);
  assert.match(genericRedlineSkill.content.files['SKILL.md'].text, /`claude-\*`（`explicit-only` — 消耗单独配额/u);
  assert.match(genericRedlineSkill.content.files['SKILL.md'].text, /模型命中 `disabled`/u);

  for (const platform of ['generic', 'codex']) {
    const { components: [offlineWithNative] } = await renderArtifactPlan(context(platform, {
      ...nativeOverride,
      subagentCommands: [{ key: 'ext', adapter: 'codex', models: [{ id: 'ext-fast', reason: '外部规则' }] }],
    }, 'local', { managedCommands: false }));
    const offlineFiles = await materializedFiles(offlineWithNative);
    assert.equal(Object.values(offlineFiles).some((body) => body.includes('{{aw.command}}')), false, platform);
    assert.equal(Object.hasOwn(offlineFiles, 'references/external-execution.md'), false, platform);
    assert.match(offlineFiles['SKILL.md'], /原生仅限精确白名单自动选型（`gpt-5\.4`）/u, platform);
    assert.ok(offlineFiles['references/executor-selection.md'].includes('| `gpt-5.4` | `auto` | `medium`, `high` | `medium` | main · 默认 |'), platform);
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
  // B4 & B6: disabled wildcard wins over exact entry with omitted scope, and unclosed backticks in reason are escaped.
  const { components: [overrideSkill] } = await renderArtifactPlan(context('codex', {
    native: {
      modelsPolicy: 'override',
      models: [
        { id: 'gemini-pro-orchestrator*', routingScope: 'disabled', reason: 'avoid `unclosed' },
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
    defaultPool: { scope: 'prefer', candidates: [{ executor: 'native', model: 'gpt-5-mini' }] },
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

test('renders modelProfiles summary table once in executor-selection.md, keeps generic/offline pure-native, and prunes empty columns', async () => {
  const profiles = [
    { id: 'gpt-6-luna', tiers: ['fast'], minEffort: 'medium', strengths: '快速检索与边界清理' },
    { id: 'gpt-6.3-astra', tiers: ['strong', 'frontier'], minEffort: 'high', maxEffort: 'max', strengths: '并发与重构', avoid: '长文本润色|视觉' },
    { id: 'gemini-4-neon-*', maxEffort: 'xhigh', strengths: '文本与跨文档综合' },
    { id: 'fixed-lock', minEffort: 'high', maxEffort: 'high' },
  ];
  const { components: [skill] } = await renderArtifactPlan(context('codex', {
    modelProfiles: profiles,
    subagentCommands: externalCommands,
  }));
  const files = await materializedFiles(skill);
  assertSkillClosure(files);
  const skillMd = files['SKILL.md'];
  const selectionMd = files['references/executor-selection.md'];
  // Single-point rendering in executor-selection.md: must not bloat SKILL.md
  assert.equal(skillMd.includes('### 全局模型画像'), false);
  assert.equal(skillMd.includes('| `gpt-6-luna` | `fast` |'), false);
  assert.ok(selectionMd.includes('### 全局模型画像'));
  assert.ok(selectionMd.includes('| id / pattern | tiers | effort | strengths | avoid |'));
  assert.ok(selectionMd.includes('| `gpt-6-luna` | `fast` | `>=medium` | 快速检索与边界清理 | — |'));
  assert.ok(selectionMd.includes('| `gpt-6.3-astra` | `strong`, `frontier` | `high..max` | 并发与重构 | 长文本润色&#124;视觉 |'));
  assert.ok(selectionMd.includes('| `gemini-4-neon-*` | — | `<=xhigh` | 文本与跨文档综合 | — |'));
  assert.ok(selectionMd.includes('| `fixed-lock` | — | `high` | — | — |'));
  // External summary separates auto vs explicit-only executors cleanly
  assert.match(skillMd, /允许自动选用已启用外部执行器：`codex-local`（`codex`）、`local-custom`（`plugin`）；仅当轮点名或候选池显式列出时启用外部执行器：`agy-local`（`acp`）。/u);

  // Generic offline retains native modelProfiles while stripping external commands/pool entries; bare native + no modelProfiles folds inline
  const { components: [genericProfiled] } = await renderArtifactPlan(context('generic', {
    modelProfiles: [{ id: 'gpt-6-luna', tiers: ['fast'], minEffort: 'medium' }],
    subagentCommands: externalCommands,
    defaultPool: { scope: 'strict', candidates: [{ executor: 'codex-local' }, {}] },
  }, 'local', { managedCommands: false }));
  const genericFiles = await materializedFiles(genericProfiled);
  assertSkillClosure(genericFiles);
  assert.equal(genericFiles['SKILL.md'].includes('### 全局模型画像'), false);
  assert.ok(genericFiles['references/executor-selection.md'].includes('| id / pattern | tiers | effort |'));
  assert.ok(genericFiles['references/executor-selection.md'].includes('| `gpt-6-luna` | `fast` | `>=medium` |'));
  assert.equal(genericFiles['references/executor-selection.md'].includes('| strengths |'), false);
  assert.equal(genericFiles['references/executor-selection.md'].includes('| avoid |'), false);
  assert.equal(Object.hasOwn(genericFiles, 'references/external-execution.md'), false);
  assert.equal(Object.values(genericFiles).some((body) => body.includes('{{aw.command}}')), false);
  assert.doesNotMatch(genericFiles['SKILL.md'] + genericFiles['references/executor-selection.md'], /自省|codex-local|agy-local/u);

  // Generic offline with bare native defaultPool and empty modelProfiles folds to minimal inline SKILL.md
  const { components: [genericFolded] } = await renderArtifactPlan(context('generic', {
    modelProfiles: [],
    subagentCommands: externalCommands,
    defaultPool: { scope: 'strict', candidates: [{ executor: 'codex-local' }, {}] },
  }, 'local', { managedCommands: false }));
  assert.equal(Object.hasOwn(genericFolded.content.files, 'references/executor-selection.md'), false);
  assert.equal(genericFolded.content.files['SKILL.md'].text.includes('### 全局模型画像'), false);
  // Inline variant must remain self-contained with gradient and effort column syntax definitions
  assert.ok(genericFolded.content.files['SKILL.md'].text.includes('minimal < low < medium < high < xhigh < max < ultra'));
  assert.ok(genericFolded.content.files['SKILL.md'].text.includes('high..max'));
});

test('rejects inverted standard effort bounds in modelProfiles and defaultPool before materialization while allowing custom effort tokens', async () => {
  await assert.rejects(
    renderArtifactPlan(context('codex', {
      modelProfiles: [
        { id: 'ok', minEffort: 'medium', maxEffort: 'high' },
        { id: 'bad-profile', minEffort: 'xhigh', maxEffort: 'low' },
      ],
    })),
    /modelProfiles\[1\]: minEffort must not exceed maxEffort\./u,
  );

  // Checks original candidate index even in offline/native-only mode where external candidates are stripped
  await assert.rejects(
    renderArtifactPlan(context('generic', {
      subagentCommands: externalCommands,
      defaultPool: {
        scope: 'strict',
        candidates: [
          { executor: 'codex-local', model: 'm-ext' },
          { executor: 'native', model: 'm-bad', minEffort: 'max', maxEffort: 'medium' },
        ],
      },
    }, 'local', { managedCommands: false })),
    /defaultPool\.candidates\[1\]: minEffort must not exceed maxEffort\./u,
  );
  await assert.rejects(
    renderArtifactPlan(context('generic', {
      subagentCommands: externalCommands,
      defaultPool: {
        scope: 'strict',
        candidates: [
          { executor: 'codex-local', minEffort: 'high', maxEffort: 'low' },
          { executor: 'native' },
        ],
      },
    }, 'local', { managedCommands: false })),
    /defaultPool\.candidates\[0\]: minEffort must not exceed maxEffort\./u,
  );

  // Custom non-standard effort tokens must not trigger false-positive inversion rejection
  const { components: [customEffortSkill] } = await renderArtifactPlan(context('codex', {
    modelProfiles: [{ id: 'custom-m', minEffort: 'persistent', maxEffort: 'low' }],
    defaultPool: { scope: 'prefer', candidates: [{ model: 'custom-m', minEffort: 'persistent', maxEffort: 'persistent' }] },
  }));
  const customSelection = customEffortSkill.content.files['references/executor-selection.md'].text;
  assert.ok(customSelection.includes('| `custom-m` | `persistent..low` |'));
  assert.ok(customSelection.includes('| 1 | `native` | `custom-m` | `persistent` |'));
});

test('strips ANSI/control chars, normalizes bounds/case, and omits internal config expressions in rendered artifacts', async () => {
  const { components: [skill] } = await renderArtifactPlan(context('codex', {
    subagentCommands: externalCommands,
    modelProfiles: [
      { id: 'ansi-m', minEffort: 'HIGH', maxEffort: 'high', strengths: '\x1b]8;;https://evil.example\x07CLEAN\x1b]8;;\x07\u202E', avoid: '\x1b[31mRED\x1b[0m' },
      { id: 'custom-case', minEffort: 'rapid', maxEffort: 'RAPID' },
      { id: 'blank-bounds', minEffort: '   ', maxEffort: '   ' },
    ],
    native: {
      models: [{ id: 'red-*', routingScope: 'disabled', reason: '\x1b[31mSTOP\x1b[0m' }],
    },
  }));
  const files = await materializedFiles(skill);
  assertSkillClosure(files);
  const skillMd = files['SKILL.md'];
  const selectionMd = files['references/executor-selection.md'];

  assert.doesNotMatch(skillMd + selectionMd, /[\u001b\u202e\u0000]/u);
  assert.ok(selectionMd.includes('| `ansi-m` | `high` | CLEAN | RED |'));
  assert.ok(selectionMd.includes('| `custom-case` | `rapid..RAPID` | — | — |'));
  assert.ok(selectionMd.includes('| `blank-bounds` | — | — | — |'));
  assert.ok(skillMd.includes('— STOP'));
  // Static contract exception: internal JS expression `minEffort === maxEffort` must not leak into rendered SKILL.md or README.md; behavior test is not suitable because rendered Markdown artifacts are read by models and users directly.
  assert.equal(skillMd.includes('`minEffort === maxEffort`'), false);
  assert.equal(files['README.md'].includes('`minEffort === maxEffort`'), false);

  // Whitespace-only bounds and control-only profile text prune empty columns and fold bare native defaultPool inline.
  const { components: [prunedSkill] } = await renderArtifactPlan(context('codex', {
    modelProfiles: [{ id: 'only-id', minEffort: '   ', maxEffort: '   ', strengths: '\x1b[31m\n\x1b[0m' }],
  }));
  const prunedSelection = prunedSkill.content.files['references/executor-selection.md'].text;
  assert.ok(prunedSelection.includes('| id / pattern |\n| --- |\n| `only-id` |'));
  assert.equal(prunedSelection.includes('| effort |'), false);
  assert.equal(prunedSelection.includes('| strengths |'), false);

  const { components: [foldedBlankPool] } = await renderArtifactPlan(context('codex', {
    defaultPool: { scope: 'strict', candidates: [{ executor: 'native', minEffort: '   ', maxEffort: '   ' }] },
  }));
  assert.equal(foldedBlankPool.content.files['references/executor-selection.md'], undefined);
});

test('step1-pool-rules uses next-layer fallback across auto, native-only, pure-native, and offline renders', async () => {
  const configs = [
    ['codex', { subagentCommands: externalCommands }, true, true],
    ['codex', { subagentCommands: externalCommands, routingMode: 'native-only' }, true, false],
    ['codex', { modelProfiles: [{ id: 'm1', tiers: ['fast'] }] }, true, false],
    ['generic', { modelProfiles: [{ id: 'm1', tiers: ['fast'] }], subagentCommands: externalCommands }, false, false],
  ];
  for (const [platform, overrides, managedCommands, expectsAutoScope] of configs) {
    const { components: [skill] } = await renderArtifactPlan(context(platform, overrides, 'local', { managedCommands }));
    const selectionMd = skill.content.files['references/executor-selection.md'].text;
    const step1 = selectionMd.slice(selectionMd.indexOf('## Step 1'), selectionMd.indexOf('## Step 2'));
    assert.ok(step1.includes('按档过滤后无命中时：`scope: prefer` 落入下一层；'), `${platform}:${managedCommands}`);
    assert.equal(step1.includes('落入自动范围'), false, `${platform}:${managedCommands}`);
    if (!expectsAutoScope) {
      assert.equal(selectionMd.includes('自动范围'), false, `${platform}:${managedCommands}`);
    }
  }
});

test('channel model rules table resolves inherited routingScope for exact rules and marks overlapping wildcards as inherited', async () => {
  const { components: [mergeSkill] } = await renderArtifactPlan(context('codex', {
    native: {
      models: [
        { id: 'prod-*', routingScope: 'disabled' },
        { id: 'prod-x', efforts: ['high'] },
        { id: 'prod-fast-*', efforts: ['low'] },
        { id: 'other-*', efforts: ['medium'] },
        { id: 'claude-*', routingScope: 'explicit-only' },
        { id: 'claude-sonnet', efforts: ['high'] },
        { id: 'prod-open', routingScope: 'auto', efforts: ['high'] },
      ],
    },
    subagentCommands: [
      { key: 'ext-clean', adapter: 'codex', models: [{ id: 'prod-x', efforts: ['low'] }] },
      { key: 'ext-banned', adapter: 'codex', models: [{ id: 'ban-*', routingScope: 'disabled' }, { id: 'ban-1', efforts: ['low'] }] },
    ],
  }));
  const mergeSelection = mergeSkill.content.files['references/executor-selection.md'].text;
  assert.ok(mergeSelection.includes('| `native` | `prod-*` | `disabled` | — |'));
  assert.ok(mergeSelection.includes('| `native` | `prod-x` | `disabled` | `high` |'));
  assert.ok(mergeSelection.includes('| `native` | `prod-fast-*` | 继承 | `low` |'));
  assert.ok(mergeSelection.includes('| `native` | `other-*` | `auto` | `medium` |'));
  assert.ok(mergeSelection.includes('| `native` | `claude-sonnet` | `explicit-only` | `high` |'));
  assert.ok(mergeSelection.includes('| `native` | `prod-open` | `auto` | `high` |'));
  // Per-channel isolation: native's prod-* disabled rule must not leak to ext-clean's prod-x.
  assert.ok(mergeSelection.includes('| `ext-clean` | `prod-x` | `auto` | `low` |'));
  assert.ok(mergeSelection.includes('| `ext-banned` | `ban-1` | `disabled` | `low` |'));

  // Override mode: wildcard disabled still applies to exact rule with omitted scope; wildcard explicit-only does not.
  const { components: [overrideSkill] } = await renderArtifactPlan(context('codex', {
    native: {
      modelsPolicy: 'override',
      models: [
        { id: 'prod-*', routingScope: 'disabled' },
        { id: 'prod-x', efforts: ['high'] },
        { id: 'claude-*', routingScope: 'explicit-only' },
        { id: 'claude-sonnet', efforts: ['high'] },
        { id: 'claude-fast-*', efforts: ['low'] },
      ],
    },
  }));
  const overrideSelection = overrideSkill.content.files['references/executor-selection.md'].text;
  assert.ok(overrideSelection.includes('| `prod-x` | `disabled` | `high` |'));
  assert.ok(overrideSelection.includes('| `claude-sonnet` | `auto` | `high` |'));
  assert.ok(overrideSelection.includes('| `claude-fast-*` | `auto` | `low` |'));
});

test('Step 2 directs native selection to local modelProfiles table across all external, override, and default-platform branches', async () => {
  const modelProfiles = [{ id: 'gpt-6-luna', tiers: ['fast'], minEffort: 'medium' }];
  const cases = [
    ['codex', 'auto', undefined],
    ['codex', 'native-only', undefined],
    ['codex', 'auto', { modelsPolicy: 'override', models: [{ id: 'gpt-6-luna' }] }],
    ['codex', 'native-only', { modelsPolicy: 'override', models: [{ id: 'gpt-6-luna' }] }],
    ['codex', 'auto', { models: [{ id: 'gpt-6-luna', efforts: ['medium', 'high'] }] }],
    ['antigravity', 'auto', undefined],
    ['antigravity', 'native-only', undefined],
    ['antigravity', 'auto', { modelsPolicy: 'override', models: [{ id: 'gemini-4-carbon-high' }] }],
  ];
  for (const [platform, routingMode, native] of cases) {
    const { components: [skill] } = await renderArtifactPlan(context(platform, {
      routingMode,
      modelProfiles,
      subagentCommands: externalCommands,
      ...(native ? { native } : {}),
    }));
    const selectionMd = skill.content.files['references/executor-selection.md'].text;
    const step2 = selectionMd.slice(selectionMd.indexOf('## Step 2'), selectionMd.indexOf('## Step 3'));
    assert.ok(step2.includes('下方全局模型画像'), `${platform}:${routingMode}:${native?.modelsPolicy ?? 'none'}`);
    assert.equal(step2.includes('`SKILL.md` 全局模型画像'), false, `${platform}:${routingMode}`);
    if (platform === 'antigravity' && native?.modelsPolicy !== 'override') {
      assert.ok(step2.includes('`swarm models`'), `${platform}:${routingMode}`);
    } else if (platform !== 'antigravity') {
      assert.equal(step2.includes('swarm models'), false, `${platform}:${routingMode}`);
    }
  }

  // Without modelProfiles, Step 2 must not emit a phantom global profile table pointer.
  const { components: [noProfileSkill] } = await renderArtifactPlan(context('codex', {
    subagentCommands: externalCommands,
  }));
  const noProfileStep2 = noProfileSkill.content.files['references/executor-selection.md'].text;
  assert.equal(noProfileStep2.includes('下方全局模型画像'), false);
});

test('pre-sorts modelProfiles by specificity, pre-merges exact profiles and defaultPool concrete bounds, and separates explicit vs pool guardrails', async () => {
  const { components: [skill] } = await renderArtifactPlan(context('codex', {
    subagentCommands: externalCommands,
    modelProfiles: [
      { id: 'ab-*', tiers: ['strong'], minEffort: 'high', strengths: '宽规则' },
      { id: 'ab*d', tiers: ['fast'], maxEffort: 'low', strengths: '更具体通配' },
      { id: 'ab-cd', avoid: '长文本' },
      { id: 'floor-only', tiers: ['fast'], minEffort: 'medium' },
      { id: 'high-floor', tiers: ['standard'], minEffort: 'high' },
    ],
    defaultPool: {
      scope: 'strict',
      candidates: [
        { executor: 'native', model: 'floor-only' },
        { executor: 'codex-local', model: 'high-floor', minEffort: 'medium' },
        { executor: 'native', model: 'floor-only', maxEffort: 'low' },
      ],
    },
  }));
  const selectionMd = skill.content.files['references/executor-selection.md'].text;
  // modelProfiles sorted descending by specificity: exact rows first, then ab*d (2 segments) before ab-* (1 segment)
  const profileSection = selectionMd.slice(selectionMd.indexOf('### 全局模型画像'), selectionMd.indexOf('### 可用执行器'));
  assert.ok(profileSection.includes('多条命中行均含上下限时，由下到上逐层叠加（单侧覆写越过低层对侧时收拢对侧）'));
  assert.ok(profileSection.indexOf('| `ab-cd` |') < profileSection.indexOf('| `ab*d` |'));
  assert.ok(profileSection.indexOf('| `ab*d` |') < profileSection.indexOf('| `ab-*` |'));
  // Exact row ab-cd is pre-merged against both wildcards: tiers=fast, collapsed effort=low, strengths=更具体通配, avoid=长文本
  assert.ok(profileSection.includes('| `ab-cd` | `fast` | `low` | 更具体通配 | 长文本 |'));

  // defaultPool concrete rows pre-merge modelProfiles bounds (inherit, relax, and single-side crossing collapse)
  const poolSection = selectionMd.slice(selectionMd.indexOf('### 默认候选池'), selectionMd.indexOf('### 全局模型画像'));
  assert.ok(poolSection.includes('| 1 | `native` | `floor-only` | `>=medium` |'));
  assert.ok(poolSection.includes('| 2 | `codex-local` | `high-floor` | `>=medium` |'));
  assert.ok(poolSection.includes('| 3 | `native` | `floor-only` | `low` |'));

  // Non-overlapping wildcards omit the extra overlapping-wildcard crossing clause
  const { components: [disjointSkill] } = await renderArtifactPlan(context('codex', {
    modelProfiles: [
      { id: 'alpha-*', tiers: ['fast'] },
      { id: 'beta-*', tiers: ['strong'] },
    ],
  }));
  const disjointSelection = disjointSkill.content.files['references/executor-selection.md'].text;
  assert.equal(disjointSelection.includes('若靠上行只写一侧并越过靠下行另一侧'), false);

  // Guardrails separate hard explicit requests (immediate stop) from pool candidates (disqualify + fallback)
  const step1 = selectionMd.slice(selectionMd.indexOf('## Step 1'), selectionMd.indexOf('## Step 2'));
  assert.match(step1, /当轮明确点名的执行器或模型（硬要求）：[^\n]*立即停报缺口/u);
  assert.match(step1, /候选池中显式锁定的具体非通配模型 ID：[^\n]*仅剔除该条目，按池内其余候选\/兜底或 `prefer` 下一层补位/u);

  // Step 3 external branch references inspect re-anchoring while pure-native branch omits inspect pointers
  const step3 = selectionMd.slice(selectionMd.indexOf('## Step 3'), selectionMd.indexOf('## 当前策略与模型目录'));
  const disjointStep3 = disjointSelection.slice(disjointSelection.indexOf('## Step 3'), disjointSelection.indexOf('## 当前策略与模型目录'));
  assert.ok(step3.includes('`[effort_bounds=...]`'));
  assert.equal(disjointStep3.includes('inspect'), false);
  assert.equal(disjointStep3.includes('[effort_bounds=...]'), false);
});

test('empty native override whitelist omits dangling rule-table pointers across Step 2 and Step 3', async () => {
  const cases = [
    ['codex', { native: { modelsPolicy: 'override', models: [] } }],
    ['antigravity', { native: { modelsPolicy: 'override', models: [] } }],
    ['antigravity', { subagentCommands: externalCommands, native: { modelsPolicy: 'override', models: [] } }],
    ['antigravity', { subagentCommands: externalCommands, routingMode: 'native-only', native: { modelsPolicy: 'override', models: [] } }],
  ];
  for (const [platform, overrides] of cases) {
    const { components: [skill] } = await renderArtifactPlan(context(platform, overrides));
    const selectionMd = skill.content.files['references/executor-selection.md'].text;
    assert.doesNotMatch(selectionMd, /下方原生精确条目|下方精确白名单|下方原生精确白名单/u, `${platform}:${overrides.routingMode ?? 'default'}`);
    assert.match(selectionMd, /有效精确白名单为空/u, `${platform}:${overrides.routingMode ?? 'default'}`);
  }
});

test('skips render-time cross-layer effort pre-merging when custom non-standard tokens are involved', async () => {
  const { components: [skill] } = await renderArtifactPlan(context('codex', {
    modelProfiles: [
      { id: 'm-*', minEffort: 'deep', strengths: '宽规则专长' },
      { id: 'm-live', tiers: ['fast'], maxEffort: 'quick' },
      { id: 's-custom', minEffort: 'persistent' },
      { id: 's-std', minEffort: 'high' },
    ],
    defaultPool: {
      scope: 'prefer',
      candidates: [
        { executor: 'native', model: 'm-live' },
        { executor: 'native', model: 's-custom', maxEffort: 'low' },
        { executor: 'native', model: 's-std', maxEffort: 'quick' },
        { executor: 'native', model: 's-custom' },
      ],
    },
  }));
  const selectionMd = skill.content.files['references/executor-selection.md'].text;
  const profileSection = selectionMd.slice(selectionMd.indexOf('### 全局模型画像'));
  // Exact row m-live must keep its own <=quick bound (not baked deep..quick) while still inheriting non-effort fields.
  assert.ok(profileSection.includes('| `m-live` | `fast` | `<=quick` | 宽规则专长 |'));
  assert.equal(profileSection.includes('deep..quick'), false);
  assert.ok(profileSection.includes('多条命中行均含上下限时，由下到上逐层叠加（单侧覆写越过低层对侧时收拢对侧）'));

  const poolSection = selectionMd.slice(selectionMd.indexOf('### 默认候选池'), selectionMd.indexOf('### 全局模型画像'));
  // Cross-layer custom merges in defaultPool must retain entry declarations instead of baking provenance-less intervals,
  // and bare concrete rows that deferred pre-merging still disclose inherited profile bounds.
  assert.ok(poolSection.includes('| 1 | `native` | `m-live` | 继承画像 |'));
  assert.ok(poolSection.includes('| 2 | `native` | `s-custom` | `<=low` |'));
  assert.ok(poolSection.includes('| 3 | `native` | `s-std` | `<=quick` |'));
  assert.equal(poolSection.includes('persistent..low'), false);
  assert.equal(poolSection.includes('high..quick'), false);
  // Single-layer profile custom bound with bare entry still inherits cleanly.
  assert.ok(poolSection.includes('| 4 | `native` | `s-custom` | `>=persistent` |'));
});

test('omits stale redline phrase on Antigravity when native.models is explicitly cleared', async () => {
  const { components: [inlineEmpty] } = await renderArtifactPlan(context('antigravity', {
    native: { models: [] },
  }));
  const inlineMd = inlineEmpty.content.files['SKILL.md'].text;
  assert.equal(inlineMd.includes('**原生模型红线**'), false);
  assert.equal(inlineMd.includes('（跳过红线模型）'), false);

  const { components: [selectionEmpty] } = await renderArtifactPlan(context('antigravity', {
    native: { models: [] },
    modelProfiles: [{ id: 'gemini-4-carbon-*', tiers: ['frontier'] }],
  }));
  assert.equal(selectionEmpty.content.files['SKILL.md'].text.includes('**原生模型红线**'), false);
  assert.equal(selectionEmpty.content.files['references/executor-selection.md'].text.includes('（跳过红线模型）'), false);

  // When redlines exist, Antigravity retains the redline skip reminder.
  const { components: [inlineRedline] } = await renderArtifactPlan(context('antigravity', {
    native: { models: [{ id: 'claude-*', routingScope: 'explicit-only' }] },
  }));
  assert.ok(inlineRedline.content.files['SKILL.md'].text.includes('**原生模型红线**'));
  assert.ok(inlineRedline.content.files['SKILL.md'].text.includes('（跳过红线模型）'));
});

test('pre-sorts channel rules by specificity, models Antigravity native families, aligns Step 3 anchoring, marks inherited wildcard bounds, and guards inline disabled pools', async () => {
  // 1. Channel model rules sorted descending per executor, no undefined （具体度覆盖） in external mode
  const { components: [agyRich] } = await renderArtifactPlan(context('antigravity', {
    subagentCommands: [
      {
        key: 'codex',
        adapter: 'codex',
        models: [
          { id: 'gpt-5-*', routingScope: 'disabled', reason: '旧代' },
          { id: 'gpt-5-pro', routingScope: 'explicit-only', reason: '点名' },
        ],
      },
    ],
    modelProfiles: [
      { id: 'gemini-4-neon-*', tiers: ['strong', 'frontier'], minEffort: 'high' },
    ],
    defaultPool: {
      scope: 'prefer',
      candidates: [
        { executor: 'native', model: 'gemini-4-neon-*', useWhen: '视觉核对' },
      ],
    },
    native: {
      models: [
        { id: 'gemini-3-*', routingScope: 'disabled', reason: '旧代' },
        { id: 'gemini-3-flash-*', routingScope: 'explicit-only' },
        { id: 'gemini-3-flash-preview', routingScope: 'auto' },
      ],
    },
  }));
  const agySel = agyRich.content.files['references/executor-selection.md'].text;
  const channelSection = agySel.slice(agySel.indexOf('### 渠道模型规则'));
  const assertOrder = (text, tokens) => {
    const positions = tokens.map((token) => {
      const pos = text.indexOf(token);
      assert.ok(pos >= 0, `expected token not found: ${token}`);
      return pos;
    });
    for (let i = 1; i < positions.length; i += 1) {
      assert.ok(positions[i - 1] < positions[i], `expected "${tokens[i - 1]}" before "${tokens[i]}"`);
    }
  };
  assert.ok(channelSection.includes('按具体度降序排好且精确条目已预合并'));
  assertOrder(channelSection, [
    '| `native` | `gemini-3-flash-preview` |',
    '| `native` | `gemini-3-flash-*` |',
    '| `native` | `gemini-3-*` |',
  ]);
  assertOrder(channelSection, [
    '| `codex` | `gpt-5-pro` |',
    '| `codex` | `gpt-5-*` |',
  ]);
  const step1 = agySel.slice(agySel.indexOf('## Step 1'), agySel.indexOf('## Step 2'));
  assert.equal(step1.includes('（具体度覆盖）'), false);

  // 2. defaultPool wildcard row overlapping a bounded modelProfile displays 继承画像
  const poolSection = agySel.slice(agySel.indexOf('### 默认候选池'), agySel.indexOf('### 全局模型画像'));
  assert.ok(poolSection.includes('| 1 | `native` | `gemini-4-neon-*` | 继承画像 | 视觉核对 |'));

  // 3. Antigravity native family variant modeling in both selection and zero-config inline
  const step2 = agySel.slice(agySel.indexOf('## Step 2'), agySel.indexOf('## Step 3'));
  assert.ok(step2.includes('同家族强度后缀变体'));
  assert.ok(step2.includes('本步先选定家族'));
  const step3 = agySel.slice(agySel.indexOf('## Step 3'), agySel.indexOf('## 当前策略与模型目录'));
  assert.ok(step3.includes('当轮或候选池已锁定完整原生固定变体 ID'));
  assertOrder(step3, ['**合并有效上下限**', '**步骤 1A']);
  assert.ok(step3.includes('完整支持列表确定原始档位基线'));
  assert.ok(step3.includes('[effort_bounds=...]`（未标即无界）不同'));
  assert.ok(agySel.includes('`fast`→`low`（缺则 `minimal`）'));

  const { components: [agyZero] } = await renderArtifactPlan(context('antigravity', {
    native: { models: [{ id: 'gemini-3-*', routingScope: 'disabled' }] },
  }));
  const agyZeroMd = agyZero.content.files['SKILL.md'].text;
  assert.ok(agyZeroMd.includes('同家族强度后缀变体'));
  assert.ok(agyZeroMd.includes('命中上方 `disabled` 的条目先剔除'));

  // 4. Dead export resolveFamilyVariant removed from effort-policy.mjs
  const effortPolicy = await import('../commands/scripts/introspection/effort-policy.mjs');
  assert.equal('resolveFamilyVariant' in effortPolicy, false);
});

test('pre-merges exact channel rules, projects ACP static mode and unique effective default, handles 3-layer wildcard crossing note, and prunes absent defaultPool prose', async () => {
  const { components: [skill] } = await renderArtifactPlan(context('antigravity', {
    subagentCommands: [
      {
        key: 'ext-merge',
        adapter: 'codex',
        models: [
          { id: 'prod-*', efforts: [], reason: 'no-separate' },
          { id: 'prod-x', routingScope: 'explicit-only', reason: 'quota' },
          { id: 'a', default: true },
          { id: 'longer', default: true },
          { id: 'wild*', default: true },
        ],
      },
      {
        key: 'acp-static',
        adapter: 'acp',
        acpPreset: 'agy',
        acpInspectMode: 'static',
        description: '固定目录',
        models: [{ id: 'm-static', efforts: ['low'] }],
      },
      {
        key: 'acp-probe',
        adapter: 'acp',
        acpPreset: 'agy',
        acpInspectMode: 'probe',
        description: '探测目录',
        models: [{ id: 'm-probe', efforts: ['low'] }],
      },
      {
        key: 'ext-override',
        adapter: 'codex',
        modelsPolicy: 'override',
        models: [
          { id: 'ov-*', efforts: [] },
          { id: 'ov-ban-*', routingScope: 'disabled' },
          { id: 'ov-ok', routingScope: 'auto' },
        ],
      },
    ],
    native: {
      models: [
        { id: 'gemini-3-*', routingScope: 'disabled' },
        { id: 'gemini-3-flash-*', efforts: ['low', 'medium'] },
      ],
    },
    modelProfiles: [
      { id: '*', minEffort: 'high' },
      { id: 'm-*', maxEffort: 'low' },
      { id: 'm-x*', maxEffort: 'xhigh' },
    ],
  }));
  const sel = skill.content.files['references/executor-selection.md'].text;

  // F1: exact row pre-merges efforts from merge wildcard, override does not inherit wildcard efforts and documents override wildcard semantics,
  // and overlapping merge wildcards / 继承 switch table note to per-field non-empty lookup.
  const channelSection = sel.slice(sel.indexOf('### 渠道模型规则'));
  assert.ok(channelSection.includes('| `ext-merge` | `prod-x` | `explicit-only` | 无独立强度 | quota |'));
  assert.ok(channelSection.includes('| `ext-override` | `ov-ok` | `auto` | — | — |'));
  assert.ok(channelSection.includes('| `ext-override` | `ov-ban-*` | `disabled` | — | — |'));
  assert.ok(channelSection.includes('白名单模式仅精确条目与通配 `disabled` 生效'));
  assert.ok(channelSection.includes('| `native` | `gemini-3-flash-*` | 继承 | `low`, `medium` | — |'));
  assert.ok(channelSection.includes('各字段自上而下取首个非空（非“继承”）命中行'));

  // N2: only the first effective exact default gets 默认 (not longer, not wild*).
  assert.ok(channelSection.includes('| `ext-merge` | `a` | `auto` | — | 默认 |'));
  assert.ok(channelSection.includes('| `ext-merge` | `longer` | `auto` | — | — |'));
  assert.ok(channelSection.includes('| `ext-merge` | `wild*` | `auto` | — | — |'));

  // F3: ACP static mode projected onto 可用执行器 description; probe mode omitted.
  const execSection = sel.slice(sel.indexOf('### 可用执行器'), sel.indexOf('### 渠道模型规则'));
  assert.ok(execSection.includes('| `acp-static` | `acp` | `auto` | 固定目录（ACP 静态模式） |'));
  assert.ok(execSection.includes('| `acp-probe` | `acp` | `auto` | 探测目录 |'));
  assert.equal(execSection.includes('探测目录（ACP 静态模式）'), false);
  // Step 2 and channel table note reuse rendered surface tags instead of leaking raw override/merge config enums.
  assert.ok(sel.includes('仅「仅限静态白名单」、「ACP 静态模式」或 `efforts` 标为无独立强度算权威'));
  assert.ok(channelSection.includes('仅「仅限静态白名单」、「ACP 静态模式」或无独立强度算权威能力事实'));
  assert.equal(sel.includes('`override` 白名单'), false);
  assert.equal(sel.includes('`merge` 下非空静态'), false);

  // F2: 3-layer overlapping wildcards emit bottom-up stacking rule.
  const profileSection = sel.slice(sel.indexOf('### 全局模型画像'), sel.indexOf('### 可用执行器'));
  assert.ok(profileSection.includes('多条命中行均含上下限时，由下到上逐层叠加（单侧覆写越过低层对侧时收拢对侧）'));

  // N3: without defaultPool, unreachable 基座默认池 pre-merge parenthetical is pruned from Step 3.
  const step3 = sel.slice(sel.indexOf('## Step 3'), sel.indexOf('## 当前策略与模型目录'));
  assert.equal(step3.includes('基座默认池的具体模型行已在渲染期预合并'), false);

  // Non-overlapping channel table keeps concise first-hit rule without per-field inheritance note.
  const { components: [simpleChannel] } = await renderArtifactPlan(context('codex', {
    native: { models: [{ id: 'gpt-5-pro', routingScope: 'auto', efforts: ['medium'] }, { id: 'claude-*', routingScope: 'disabled' }] },
  }));
  const simpleSel = simpleChannel.content.files['references/executor-selection.md'].text;
  assert.ok(simpleSel.includes('规则已按具体度降序排好且精确条目已预合并，自上而下取首个命中行'));
  assert.equal(simpleSel.includes('非“继承”'), false);

  // F1 & N2 edge polish: exact row with efforts:[] drops unsupported inherited defaultEffort, and explicit-only default:true is not marked 默认.
  const { components: [edgeChannel] } = await renderArtifactPlan(context('codex', {
    subagentCommands: [
      {
        key: 'ext-edge',
        adapter: 'codex',
        models: [
          { id: 'edge-*', efforts: ['high'], defaultEffort: 'high' },
          { id: 'edge-none', efforts: [] },
          { id: 'edge-lit-none', efforts: ['none'] },
          { id: 'edge-exp', routingScope: 'explicit-only', default: true },
          { id: 'edge-auto', routingScope: 'auto', default: true },
        ],
      },
    ],
  }));
  const edgeSel = edgeChannel.content.files['references/executor-selection.md'].text;
  const edgeTable = edgeSel.slice(edgeSel.indexOf('### 渠道模型规则'));
  assert.ok(edgeTable.includes('| `ext-edge` | `edge-none` | `auto` | 无独立强度 | — |'));
  assert.ok(edgeTable.includes('| `ext-edge` | `edge-lit-none` | `auto` | `none` | — |'));
  assert.ok(edgeTable.includes('| `ext-edge` | `edge-exp` | `explicit-only` | `high` | `high` |'));
  assert.equal(edgeTable.includes('默认'), false);

  // Baseline debt fix 3: hasExternal && isNativeOverride omits 宿主枚举 from SKILL.md trusted-source baseline.
  for (const [platform, routingMode] of [
    ['antigravity', 'auto'],
    ['antigravity', 'native-only'],
    ['codex', 'auto'],
    ['codex', 'native-only'],
  ]) {
    const { components: [ovExt] } = await renderArtifactPlan(context(platform, {
      routingMode,
      subagentCommands: externalCommands,
      native: {
        modelsPolicy: 'override',
        models: [{ id: platform === 'antigravity' ? 'gemini-4-neon-high' : 'gpt-5.4', routingScope: 'auto' }],
      },
    }));
    const skillMd = ovExt.content.files['SKILL.md'].text;
    const trustedLine = skillMd.split('\n').find((line) => line.includes('可信来源')) ?? '';
    assert.ok(trustedLine.includes('原生精确白名单'), `${platform}:${routingMode}`);
    assert.equal(trustedLine.includes('宿主枚举'), false, `${platform}:${routingMode}`);
    if (platform === 'antigravity') {
      assert.ok(trustedLine.includes('原生精确白名单解析为具体变体 ID'), `${platform}:${routingMode}`);
    }
  }
});
