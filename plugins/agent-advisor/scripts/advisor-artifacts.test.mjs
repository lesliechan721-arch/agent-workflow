import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CONFIG_KEYS, renderArtifactPlan } from './render-artifacts.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifest = JSON.parse(await readFile(path.join(root, '.agents-plugin/plugin.json'), 'utf8'));
const platforms = ['codex', 'claude', 'antigravity', 'cursor', 'opencode', 'pi', 'copilot', 'grok', 'generic'];
const skillName = 'consult-advisor';
const poolKey = 'advisorPool';
const poolHeader = ['| # | executor | model | reasoningEffort |', '| --- | --- | --- | --- |'];
const conditionedHeader = ['| # | executor | model | reasoningEffort | useWhen |', '| --- | --- | --- | --- | --- |'];
const capabilities = ['deep'];
const pool = (scope, candidates) => ({ [poolKey]: { scope, candidates } });
const cases = [
  { name: 'unset', values: {}, nativeMode: 'none', genericMode: 'none', nativeRows: [], genericRows: [] },
  { name: 'empty pool', values: pool('strict', []), nativeMode: 'none', genericMode: 'none', nativeRows: [], genericRows: [] },
  {
    name: 'external-only pool',
    values: pool('strict', [{ executor: 'fast-external', model: 'fast-model', reasoningEffort: 'low' }]),
    nativeMode: 'strict-direct', genericMode: 'none',
    nativeRows: ['| 1 | `"fast-external"` | `"fast-model"` | `"low"` |'], genericRows: [],
  },
  {
    name: 'explicit and implicit bare native pool',
    values: pool('strict', [{ executor: 'native' }, {}]),
    nativeMode: 'strict-guided', genericMode: 'none', guidanceScope: '池内未锁模型或同级择优',
    nativeRows: ['| 1 | `"native"` | — | — |', '| 2 | `"native"` | — | — |'], genericRows: [],
  },
  {
    name: 'mixed degenerate generic pool',
    values: pool('strict', [{ executor: 'other-external' }, {}]),
    nativeMode: 'strict-guided', genericMode: 'none', guidanceScope: '池内未锁模型或同级择优',
    nativeRows: ['| 1 | `"other-external"` | — | — |', '| 2 | `"native"` | — | — |'], genericRows: [],
  },
  {
    name: 'mixed effective pool',
    values: pool('strict', [
      { executor: 'fast-external', model: 'fast-model', reasoningEffort: 'low' },
      { executor: 'native', model: 'deep-model', reasoningEffort: 'high' },
      { executor: 'other-external' },
      {},
      { model: 'model-only' },
      { reasoningEffort: 'max' },
    ]),
    nativeMode: 'strict-guided', genericMode: 'prefer', guidanceScope: '池内未锁模型或同级择优',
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
    values: pool('strict', [{ model: 'model-only' }]),
    nativeMode: 'strict-direct', genericMode: 'strict-direct',
    nativeRows: ['| 1 | `"native"` | `"model-only"` | — |'],
    genericRows: ['| 1 | `"native"` | `"model-only"` | — |'],
  },
  {
    name: 'reasoning-only native override',
    values: pool('strict', [{ reasoningEffort: 'high' }]),
    nativeMode: 'strict-guided', genericMode: 'strict-guided', guidanceScope: '池内未锁模型条目',
    nativeRows: ['| 1 | `"native"` | — | `"high"` |'],
    genericRows: ['| 1 | `"native"` | — | `"high"` |'],
  },
  {
    name: 'literal model escaped inside table',
    values: pool('prefer', [{ model: 'literal|value`\n<text>' }]),
    nativeMode: 'prefer', genericMode: 'prefer',
    nativeRows: ['| 1 | `"native"` | `"literal\\u007cvalue\\u0060\\n\\u003ctext\\u003e"` | — |'],
    genericRows: ['| 1 | `"native"` | `"literal\\u007cvalue\\u0060\\n\\u003ctext\\u003e"` | — |'],
  },
  {
    name: 'all models locked, two unconditioned choices still require guidance',
    values: pool('strict', [{ model: 'first' }, { model: 'second' }]),
    nativeMode: 'strict-guided', genericMode: 'strict-guided', guidanceScope: '池内同级择优',
    nativeRows: ['| 1 | `"native"` | `"first"` | — |', '| 2 | `"native"` | `"second"` | — |'],
    genericRows: ['| 1 | `"native"` | `"first"` | — |', '| 2 | `"native"` | `"second"` | — |'],
  },
  {
    name: 'strict mixed locked choices with one unconditioned candidate',
    values: pool('strict', [{ executor: 'fast-external', model: 'first', useWhen: 'fast scan' }, { model: 'second' }]),
    nativeMode: 'strict-direct', genericMode: 'prefer',
    nativeConditioned: true,
    nativeRows: ['| 1 | `"fast-external"` | `"first"` | — | fast scan |', '| 2 | `"native"` | `"second"` | — | — |'],
    genericRows: ['| 1 | `"native"` | `"second"` | — |'],
  },
  {
    name: 'strict pure native locked and conditioned entries',
    values: pool('strict', [{ model: 'first', useWhen: 'quick' }, { model: 'second', useWhen: 'detailed' }]),
    nativeMode: 'strict-direct', genericMode: 'strict-direct',
    nativeConditioned: true, genericConditioned: true,
    nativeRows: ['| 1 | `"native"` | `"first"` | — | quick |', '| 2 | `"native"` | `"second"` | — | detailed |'],
    genericRows: ['| 1 | `"native"` | `"first"` | — | quick |', '| 2 | `"native"` | `"second"` | — | detailed |'],
  },
  {
    name: 'useWhen-only survives generic filtering and is escaped as table text',
    values: pool('strict', [{ executor: 'fast-external' }, { useWhen: 'A|B\\C\n<note>&' }]),
    nativeMode: 'strict-guided', genericMode: 'prefer', guidanceScope: '池内未锁模型条目',
    nativeConditioned: true, genericConditioned: true,
    nativeRows: ['| 1 | `"fast-external"` | — | — | — |', '| 2 | `"native"` | — | — | A&#124;B&#92;C &lt;note&gt;&amp; |'],
    genericRows: ['| 1 | `"native"` | — | — | A&#124;B&#92;C &lt;note&gt;&amp; |'],
  },
  {
    name: 'prefer retains its boundary when generic drops an external option',
    values: pool('prefer', [{ executor: 'fast-external', model: 'first' }, { model: 'second', useWhen: 'detailed' }]),
    nativeMode: 'prefer', genericMode: 'prefer', nativeConditioned: true, genericConditioned: true,
    nativeRows: ['| 1 | `"fast-external"` | `"first"` | — | — |', '| 2 | `"native"` | `"second"` | — | detailed |'],
    genericRows: ['| 1 | `"native"` | `"second"` | — | detailed |'],
  },
];

function context(platform, scope, values, allowedOutputKinds = ['skill', 'agent', 'mcp', 'hook', 'instruction']) {
  const agentNamingMode = ['opencode', 'generic'].includes(platform) ? 'unsupported' : platform === 'claude' ? 'host-plugin' : 'aw-prefix';
  const filePrefix = agentNamingMode === 'aw-prefix' ? 'aw-fixture-agent-advisor-' : '';
  return {
    schemaVersion: 3, surface: 'agent-plugin', platform, scope, allowedOutputKinds,
    resources: ['./shared', `./skills/${skillName}`].map((name) => ({ kind: 'bundle', name, root: path.join(root, name) })),
    plugin: { pluginId: 'fixture/agent-advisor' },
    agentNaming: { mode: agentNamingMode, filePrefix, invocationPrefix: agentNamingMode === 'host-plugin' ? 'agent-advisor:' : filePrefix },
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
  const declaredPool = declared[poolKey];
  assert.equal(declaredPool.type, 'object');
  assert.ok(!declaredPool.platformOnly && !declaredPool.required && !Object.hasOwn(declaredPool, 'default'));
  assert.equal(declaredPool.additionalProperties, false);
  assert.deepEqual(Object.keys(declaredPool.properties), ['scope', 'candidates']);
  // Source uses local refs; the actual bundle expands them before consumption.
  if (definitions) assert.deepEqual(declaredPool.properties.scope, { $ref: '#/config/definitions/poolScope' });
  const scope = definitions?.poolScope ?? declaredPool.properties.scope;
  assert.equal(scope.required, true);
  assert.equal(scope.choices.allowCustom, false);
  assert.deepEqual(scope.choices.presets.map(({ value }) => value).sort(), ['prefer', 'strict']);
  assert.equal(scope.choices.presets.find(({ recommended }) => recommended).value, 'prefer');
  const candidates = declaredPool.properties.candidates;
  assert.equal(candidates.type, 'array');
  assert.equal(candidates.required, true);
  if (definitions) assert.deepEqual(candidates.items, { $ref: '#/config/definitions/candidateEntry' });
  assert.deepEqual(candidates.validation, { minItems: 1, maxItems: 16 });
  const candidate = definitions?.candidateEntry ?? candidates.items;
  const executor = definitions?.agentExecutor ?? candidate.properties.executor;
  assert.deepEqual(executor.valueRef, {
    plugin: 'agent-subagent', field: 'subagentCommands', key: 'key', include: ['native'],
  });
  assert.deepEqual(executor.clearsOnChange, ['model', 'reasoningEffort']);
  assert.deepEqual(Object.keys(candidate.properties), ['executor', 'useWhen']);
  assert.equal(candidate.properties.useWhen.type, 'string');
  assert.equal(candidate.properties.useWhen.title, '适用条件');
  assert.ok(!candidate.properties.useWhen.required && !candidate.properties.useWhen.platformOnly);
  assert.deepEqual(candidate.properties.useWhen.validation, { minLength: 1, maxLength: 256 });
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
    plugin: 'agent-subagent', provider: 'executor-model-profile', hint: 'strong',
    dependsOn: ['executor'], targets: ['model', 'reasoningEffort'],
  });
  assert.deepEqual(presentation.summaries.poolSummary, {
    kind: 'join', parts: [{ path: '/scope', format: 'choiceTitle' }, { path: '/candidates', format: 'count' }],
    separator: ' · ', omitMissing: true, missing: '未配置',
  });
  assert.deepEqual(presentation.summaries.candidateSummary, {
    kind: 'join', parts: [{ path: '/executor' }, { path: '/model' }, { path: '/reasoningEffort' }, { path: '/useWhen' }],
    separator: ' / ', omitMissing: true, missing: 'native(自动自省)',
  });
  assert.deepEqual(presentation.fieldViews[poolKey], {
    summary: 'poolSummary', propertyViews: { candidates: { itemSummary: 'candidateSummary' } },
  });
  for (const capability of [
    'aw.plugin-config-platform-only.v2', 'aw.plugin-config-summary.v2', 'aw.plugin-config-suggestions.v2',
    'aw.plugin-config-platform-only.v3', 'aw.plugin-config-summary.v3', 'aw.plugin-config-nested-object-variants.v1',
    'aw.plugin-config-nested-object-suggestions.v1', 'aw.plugin-config-ref-override.v1',
  ]) {
    assert.ok(manifest.requires.aw.capabilities.includes(capability), capability);
  }
});

// Test Value Gate: runtime component partition, generic omission, callable Skill metadata and inline prompt closure.
for (const platform of platforms) {
  for (const scope of ['user', 'project']) {
    test(`${platform}/${scope}: delivers the intended components and independent routing branches`, async () => {
      for (const scenario of cases) {
        const { name, values, nativeRows, genericRows } = scenario;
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
          // A delegated execution must not recursively start another consultation.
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
        assert.match(body, /^name: consult-advisor$/mu);
        assert.match(body, /^description: .+通过 spawn-subagent 委派[^\n]+$/mu);
        assert.match(body, /^> 你已经是本次只读咨询的执行者/mu);
        assert.match(body, /## Verdict/u);
        assert.match(body, /## Key Premises & Counterexamples/u);
        // Static contract exception: routing policy and host-specific implementation must not leak into upper-level prompts; behavior test is not suitable because compliance depends on the delivered text.
        assert.doesNotMatch(body, /routingMode|routingScope|native-only|explicit-only|禁止外发|禁外发|默认倾向|基座仅宿主原生护栏|仅显式执行器|由模型 ID 编码|inspect --|\b(?:Antigravity|Codex|Claude|Cursor|OpenCode|Pi|Copilot|Grok|swarm|invoke_subagent)\b/iu);
        if (generic) assert.doesNotMatch(body, /自省/u);
        assert.doesNotMatch(body, /\n{3,}/u);
        const rows = generic ? genericRows : nativeRows;
        const mode = generic ? scenario.genericMode : scenario.nativeMode;
        const conditioned = generic ? scenario.genericConditioned : scenario.nativeConditioned;
        const table = [...(conditioned ? conditionedHeader : poolHeader), ...rows].join('\n');
        assert.deepEqual(body.split('\n').filter((line) => line.startsWith('|')),
          rows.length ? table.split('\n') : [], name);
        // The routing paragraph and table must be part of the same Skill section.
        const routing = body.split('\n').filter((line) => line.startsWith('通过 `spawn-subagent`'));
        assert.equal(routing.length, 1, name);
        for (const capability of capabilities) {
          assert.equal(routing[0].includes('`' + capability + '`'), mode !== 'strict-direct', name);
        }
        assert.equal(routing[0].includes('`scope: strict`'), mode.startsWith('strict-'), name);
        assert.equal(routing[0].includes('`scope: prefer`'), mode === 'prefer', name);
        assert.equal(routing[0].includes('`useWhen`'), !!conditioned, name);
        if (mode === 'strict-guided') assert.ok(routing[0].includes(scenario.guidanceScope), name);
        if (rows.length) assert.ok(body.includes(`${routing[0]}\n\n${table}\n\n`), name);
        else assert.ok(!routing[0].includes('候选池'), name);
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
