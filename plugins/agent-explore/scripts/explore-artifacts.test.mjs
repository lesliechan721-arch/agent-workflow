import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONFIG_KEYS, renderArtifactPlan } from './render-artifacts.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, '.agents-plugin/plugin.json'), 'utf8'));
const platforms = ['codex', 'claude', 'antigravity', 'cursor', 'opencode', 'pi', 'copilot', 'grok', 'generic'];
const skillName = 'explore-facts';
const poolKey = 'exploreCandidates';
const poolHeading = '专属探索候选池（交由 `spawn-subagent` 按当前策略选型）：';
const poolHeader = ['| # | executor | model | reasoningEffort |', '| --- | --- | --- | --- |'];
const cases = [
  { name: 'unset', values: {}, nativeRows: [], genericRows: [] },
  { name: 'empty pool', values: { [poolKey]: [] }, nativeRows: [], genericRows: [] },
  {
    name: 'external-only pool', values: { [poolKey]: [{ executor: 'fast-external', model: 'fast-model', reasoningEffort: 'low' }] },
    nativeRows: ['| 1 | `"fast-external"` | `"fast-model"` | `"low"` |'], genericRows: [],
  },
  {
    name: 'explicit and implicit bare native pool',
    values: { [poolKey]: [{ executor: 'native' }, {}] },
    nativeRows: ['| 1 | `"native"` | — | — |', '| 2 | `"native"` | — | — |'], genericRows: [],
  },
  {
    name: 'mixed degenerate generic pool',
    values: { [poolKey]: [{ executor: 'other-external' }, {}] },
    nativeRows: ['| 1 | `"other-external"` | — | — |', '| 2 | `"native"` | — | — |'], genericRows: [],
  },
  {
    name: 'mixed effective pool',
    values: {
      [poolKey]: [
        { executor: 'fast-external', model: 'fast-model', reasoningEffort: 'low' },
        { executor: 'native', model: 'deep-model', reasoningEffort: 'high' },
        { executor: 'other-external' },
        {},
        { model: 'model-only' },
        { reasoningEffort: 'max' },
      ],
    },
    nativeRows: [
      '| 1 | `"fast-external"` | `"fast-model"` | `"low"` |',
      '| 2 | `"native"` | `"deep-model"` | `"high"` |',
      '| 3 | `"other-external"` | — | — |',
      '| 4 | `"native"` | — | — |',
      '| 5 | `"native"` | `"model-only"` | — |',
      '| 6 | `"native"` | — | `"max"` |',
    ],
    genericRows: [
      '| 1 | `"native"` | `"deep-model"` | `"high"` |',
      '| 2 | `"native"` | — | — |',
      '| 3 | `"native"` | `"model-only"` | — |',
      '| 4 | `"native"` | — | `"max"` |',
    ],
  },
  {
    name: 'model-only native override',
    values: { [poolKey]: [{ model: 'model-only' }] },
    nativeRows: ['| 1 | `"native"` | `"model-only"` | — |'],
    genericRows: ['| 1 | `"native"` | `"model-only"` | — |'],
  },
  {
    name: 'reasoning-only native override',
    values: { [poolKey]: [{ reasoningEffort: 'high' }] },
    nativeRows: ['| 1 | `"native"` | — | `"high"` |'],
    genericRows: ['| 1 | `"native"` | — | `"high"` |'],
  },
  {
    name: 'literal model escaped inside table',
    values: { [poolKey]: [{ model: 'literal|value`\n<text>' }] },
    nativeRows: ['| 1 | `"native"` | `"literal\\u007cvalue\\u0060\\n\\u003ctext\\u003e"` | — |'],
    genericRows: ['| 1 | `"native"` | `"literal\\u007cvalue\\u0060\\n\\u003ctext\\u003e"` | — |'],
  },
];

function context(platform, scope, values, allowedOutputKinds = ['skill', 'agent', 'mcp', 'hook', 'instruction']) {
  const agentNamingMode = ['opencode', 'generic'].includes(platform) ? 'unsupported' : platform === 'claude' ? 'host-plugin' : 'aw-prefix';
  const filePrefix = agentNamingMode === 'aw-prefix' ? 'aw-fixture-agent-explore-' : '';
  return {
    schemaVersion: 3, surface: 'agent-plugin', platform, scope, allowedOutputKinds,
    resources: ['./shared', `./skills/${skillName}`].map((name) => ({ kind: 'bundle', name, root: path.join(root, name) })),
    plugin: { pluginId: 'fixture/agent-explore' },
    agentNaming: { mode: agentNamingMode, filePrefix, invocationPrefix: agentNamingMode === 'host-plugin' ? 'agent-explore:' : filePrefix },
    platformCapabilities: { schemaVersion: 3, platform, scope, agentNamingMode },
    config: { values },
  };
}

// Test Value Gate: public manifest options, common/native partition and same-source provider bindings.
test('declares one dependency, one optional shared candidate pool and suggestions v2', () => {
  assert.deepEqual(manifest.platforms, platforms);
  assert.deepEqual(manifest.dependencies, ['agent-subagent']);
  assert.deepEqual(manifest.interface.capabilities, ['Skills', 'Instructions']);
  assert.deepEqual(CONFIG_KEYS, [poolKey]);
  assert.deepEqual(manifest.artifacts.configKeys, [poolKey]);
  const { definitions, fields: declared, presentation } = manifest.config;
  assert.deepEqual(Object.keys(declared), [poolKey]);
  assert.equal(declared[poolKey].type, 'array');
  assert.ok(!declared[poolKey].platformOnly && !declared[poolKey].required && !Object.hasOwn(declared[poolKey], 'default'));
  if (definitions) assert.deepEqual(declared[poolKey].items, { $ref: '#/config/definitions/candidateEntry' });
  assert.equal(declared[poolKey].validation.maxItems, 16);
  const candidate = definitions?.candidateEntry ?? declared[poolKey].items;
  const executor = definitions?.agentExecutor ?? candidate.properties.executor;
  assert.deepEqual(executor.valueRef, {
    plugin: 'agent-subagent', field: 'subagentCommands', key: 'key', include: ['native'],
  });
  assert.deepEqual(executor.clearsOnChange, ['model', 'reasoningEffort']);
  assert.deepEqual(Object.keys(candidate.properties), ['executor']);
  if (definitions) assert.equal(candidate.properties.executor.$ref, '#/config/definitions/agentExecutor');
  assert.equal(candidate.additionalProperties, false);
  assert.equal(candidate.variants.discriminator, 'executor');
  assert.equal(candidate.variants.missing, 'native');
  for (const [key, ref, provider] of [
    ['model', 'agentModel', 'executor-models'], ['reasoningEffort', 'agentReasoningEffort', 'executor-efforts'],
  ]) {
    const native = candidate.variants.cases.native.properties[key];
    const external = candidate.variants.otherwise.properties[key];
    assert.equal(native.platformOnly, true);
    assert.equal(external.platformOnly, undefined);
    if (definitions) {
      assert.equal(native.$ref, `#/config/definitions/${ref}`);
      assert.equal(external.$ref, native.$ref);
    } else {
      for (const field of [native, external]) {
        assert.equal(field.type, 'string');
        assert.equal(field.suggestions.plugin, 'agent-subagent');
        assert.equal(field.suggestions.provider, provider);
      }
    }
  }
  const suggestion = candidate.suggestions;
  assert.deepEqual({ plugin: suggestion.plugin, provider: suggestion.provider, hint: suggestion.hint,
    dependsOn: suggestion.dependsOn, targets: suggestion.targets }, {
    plugin: 'agent-subagent', provider: 'executor-model-profile', hint: 'fast',
    dependsOn: ['executor'], targets: ['model', 'reasoningEffort'],
  });
  assert.deepEqual(presentation.summaries.candidateSummary, {
    kind: 'join', parts: [{ path: '/executor' }, { path: '/model' }, { path: '/reasoningEffort' }],
    separator: '/', omitMissing: true, missing: 'native(自动自省)',
  });
  assert.equal(presentation.fieldViews[poolKey].itemSummary, 'candidateSummary');
  for (const capability of ['aw.plugin-config-platform-only.v2', 'aw.plugin-config-summary.v2', 'aw.plugin-config-suggestions.v2']) {
    assert.ok(manifest.requires.aw.capabilities.includes(capability), capability);
  }
});

// Test Value Gate: runtime component partition, generic omission, callable Skill metadata and inline prompt closure.
for (const platform of platforms) {
  for (const scope of ['user', 'project']) {
    test(`${platform}/${scope}: delivers the intended components and independent routing branches`, async () => {
      for (const { name, values, nativeRows, genericRows } of cases) {
        const request = context(platform, scope, values);
        const plan = await renderArtifactPlan(request);
        const generic = platform === 'generic';
        assert.equal(plan.version, 3);
        assert.deepEqual(plan.unmet, []);
        assert.deepEqual(plan.components.map(({ kind, name }) => ({ kind, name })), [
          { kind: 'skill', name: skillName }, ...(generic ? [] : [{ kind: 'instruction', name: `${skillName}-trigger` }]),
        ]);
        assert.deepEqual(plan.omitted, generic ? [{ id: `${skillName}-trigger-instruction`, kind: 'instruction', reason: 'not-offered' }] : []);
        if (!generic) {
          const instruction = plan.components[1].content;
          assert.deepEqual(instruction.coverage, ['main']);
          assert.equal(instruction.content.split('\n').length, 3);
          // A delegated execution must not recursively start another exploration.
          assert.match(instruction.content, /受委派[^\n]+忽略本规则/u);
        }
        const files = plan.components[0].content.files;
        assert.deepEqual(Object.keys(files).sort(), ['README.md', 'SKILL.md', ...(generic ? [] : ['agents/openai.yaml'])].sort());
        if (!generic) {
          const metadata = await readFile(path.join(root, files['agents/openai.yaml'].source.path), 'utf8');
          assert.match(metadata, /allow_implicit_invocation:\s*true/u);
        }
        const body = files['SKILL.md'].text;
        assert.doesNotMatch(body, /<!--|@@[A-Z0-9_]+@@|Antigravity|swarm|\bbrief\b|--instructions-file|assets\/[^\s]*-instructions\.md|codex-(?:enhance|advisor|explore)/u);
        // Static contract exception: a reference to undeclared workflow or decision capabilities would misroute the consumer; behavior test is not suitable because the delivered prompt itself must be free of these references.
        assert.doesNotMatch(body, /dev-(?:workflow|design|correct|verify(?:-author)?|investigate|debug|architect|arena|tdd|review(?:-code|-spec)?|benchmark|implement)|decision-(?:kit|shape|grill|prototype)/u);
        assert.match(body, /^name: explore-facts$/mu);
        assert.match(body, /^description: .+通过 spawn-subagent 委派[^\n]+$/mu);
        assert.match(body, /^> 你已经是本次只读事实调查的执行者/mu);
        assert.match(body, /## Coverage & Gaps/u);
        assert.match(body, /任何“未找到”仅限已查范围/u);
        // Static contract exception: the delivered prompt must use supported spawn-subagent capability names; behavior test is not suitable because model routing requires an Eval.
        assert.match(body, /`fast`/u);
        assert.match(body, /`strong`/u);
        // Static contract exception: routing policy and host-specific implementation must not leak into upper-level prompts; behavior test is not suitable because compliance depends on the delivered text.
        assert.doesNotMatch(body, /routingMode|routingScope|native-only|explicit-only|禁止外发|禁外发|默认倾向|基座仅宿主原生护栏|仅显式执行器|由模型 ID 编码|inspect --|\b(?:Antigravity|Codex|Claude|Cursor|OpenCode|Pi|Copilot|Grok|swarm|invoke_subagent)\b/iu);
        if (generic) assert.doesNotMatch(body, /自省/u);
        assert.doesNotMatch(body, /\n{3,}/u);
        const rows = generic ? genericRows : nativeRows;
        assert.deepEqual(body.split('\n').filter((line) => line.startsWith('|')),
          rows.length ? [...poolHeader, ...rows] : [], name);
        if (rows.length) assert.ok(body.includes(`${poolHeading}\n\n${[...poolHeader, ...rows].join('\n')}\n\n`), name);
        else assert.ok(!body.includes(poolHeading), name);
        const skillOnly = await renderArtifactPlan({ ...request, allowedOutputKinds: ['skill'] });
        const nonSkill = await renderArtifactPlan({ ...request, allowedOutputKinds: ['instruction', 'agent', 'mcp', 'hook'] });
        assert.deepEqual(skillOnly.components, plan.components.slice(0, 1));
        assert.deepEqual(skillOnly.omitted, []);
        assert.deepEqual(nonSkill.components, plan.components.slice(1));
        assert.deepEqual(nonSkill.omitted, plan.omitted);
      }
    });
  }
}
