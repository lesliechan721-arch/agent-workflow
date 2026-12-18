import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import test from 'node:test';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectRegistry } from '../commands/scripts/introspection/inspect.mjs';
import { parseCommand, executeCommand } from '../commands/scripts/subagent.mjs';
import { introspectExecutor, introspectNativeExecutor, nativeExecutor } from '../commands/scripts/introspection/models.mjs';
import { DEFAULT_COMMAND_METADATA_TIMEOUT_MS, managedLaunch } from '../commands/scripts/runtime/managed-host.mjs';
import { fixtureCommandHost, pluginBinding, adapterDescriptor } from './fixtures/managed-adapter.mjs';
import { eventually, sleep } from './fixtures/subagent-integration.mjs';

const configured = { key: 'offline', ...pluginBinding, modelsPolicy: 'override', models: [{ id: 'first', default: true }] };
const dynamic = { protocolVersion: 8, type: 'introspection', status: 'supported', environment: { status: 'available' },
  models: [{ id: 'first', isDefault: true, efforts: ['low'], description: 'from probe' }, { id: 'second' }] };
const env = { API_KEY: 'private-api-key' };

test('model and effort schemas accept backend tokens but reject padded or control-bearing identifiers', async () => {
  // The isolated bundle has no Core dependencies. Resolve the runner's own
  // RE2 through its CLI preload, or use the workspace CLI for a source run.
  const runner = process.execArgv.find((arg) => arg.startsWith('file:') && arg.includes('/plugin-test-context-guard.mjs'));
  const cli = createRequire(runner ?? new URL('../../../packages/cli/package.json', import.meta.url));
  const core = createRequire(cli.resolve('@lesliechan721/aw-plugin-core/schemas/plugin-manifest-v4.json'));
  const { RE2 } = core('re2-wasm');
  const { config: { definitions, fields } } = JSON.parse(await readFile(new URL('../.agents-plugin/plugin.json', import.meta.url), 'utf8'));
  const resolve = (field) => field.$ref ? definitions[field.$ref.split('/').at(-1)] : field;
  const profile = resolve(fields.modelProfiles.items).properties;
  const candidate = resolve(fields.defaultPool.properties.candidates.items).variants.otherwise.properties;
  const rule = resolve(fields.native.properties.models.items).properties;
  for (const [field, limit, { allowInternalSpace, rejectUnicodeControls }] of [
    [resolve(candidate.model), 256, { allowInternalSpace: true, rejectUnicodeControls: false }],
    [profile.id, 256, { allowInternalSpace: true, rejectUnicodeControls: true }],
    [rule.id, 256, { allowInternalSpace: true, rejectUnicodeControls: false }],
    [resolve(candidate.minEffort), 64, { allowInternalSpace: false, rejectUnicodeControls: false }],
    [resolve(profile.minEffort), 64, { allowInternalSpace: false, rejectUnicodeControls: true }],
    [rule.efforts.items, 64, { allowInternalSpace: false, rejectUnicodeControls: false }],
    [rule.defaultEffort, 64, { allowInternalSpace: false, rejectUnicodeControls: false }],
  ]) {
    assert.equal(field.validation.maxLength, limit);
    const pattern = new RegExp(field.validation.pattern, 'u');
    const re2 = new RE2(field.validation.pattern, 'u');
    const validSamples = ['m', '*', 'gemini-a-*', 'RAPID', 'a'.repeat(limit),
      ...(allowInternalSpace ? ['Provider/Model 2', '供应商/模型 二'] : [])];
    for (const value of validSamples) {
      assert.match(value, pattern);
      assert.equal(re2.test(value), true, JSON.stringify(value));
    }
    const invalidSamples = ['', ' ', ' high', 'high ', 'a\nb', 'm\t', 'a\0b', 'a\u007fb',
      ...(allowInternalSpace ? [] : ['high effort']),
      ...(rejectUnicodeControls ? ['a\u0085b', 'a\u009fb', 'a\u2028b', 'a\u2029b'] : [])];
    for (const value of invalidSamples) {
      assert.equal(re2.test(value), false, JSON.stringify(value));
      assert.doesNotMatch(value, pattern);
    }
  }
});

test('external Pi preserves configured models when its CLI is unavailable', async () => {
  const directory = await introspectExecutor({ key: 'local-pi', adapter: 'pi', models: [{ id: 'p/manual' }] },
    { workspace: process.cwd(), env: { PATH: '' } });
  assert.equal(directory.environment, 'unavailable');
  assert.deepEqual(directory.models.map(({ id }) => id), ['p/manual']);
});

test('a hidden exact effort menu still supersedes a wildcard opt-out online and offline', async () => {
  const executor = { key: 'x', adapter: 'codex', models: [
    { id: '*', efforts: [] }, { id: 'm', efforts: ['[redacted]'] },
  ] };
  const probe = () => ({ ...dynamic, models: [{ id: 'm', efforts: ['high'] }, { id: 'other', efforts: ['low'] }] });
  const live = await introspectExecutor(executor, { env, probe });
  assert.equal(live.models[0].effortSupport, 'separate');
  assert.deepEqual(live.models[0].efforts, ['high']);
  assert.equal(live.models[1].effortSupport, 'none');
  const offline = await introspectExecutor(executor, { env, probe: () => ({ ...dynamic, status: 'unsupported', models: [] }) });
  assert.equal(offline.models[0].effortSupport, 'unknown');
  assert.equal(offline.models[0].efforts, undefined);
  assert.doesNotMatch(JSON.stringify([live, offline]), /\[redacted\]/u);
});

test('filtered menus inherit live facts and sanitized empty notes inherit wildcard policy', async () => {
  const executor = { key: 'x', adapter: 'codex', models: [
    { id: '*', reason: 'quota' }, { id: 'first', efforts: [' medium '], reason: '\u200b' },
    { id: 'second', efforts: [env.API_KEY] },
  ] };
  const probe = () => ({ ...dynamic, supportedEfforts: ['medium'], models: [
    { id: 'first', efforts: ['low'] }, { id: 'second', efforts: ['high'] }, { id: 'third', efforts: [env.API_KEY] },
  ] });
  const modelProfiles = [{ id: '*', strengths: 'coding', avoid: 'visual' }, { id: 'first', strengths: ' ', avoid: '\u001b[0m' }];
  const { models } = await introspectExecutor(executor, { env, modelProfiles, probe });
  assert.deepEqual(models.map((model) => model.tierEfforts.fast), ['low', 'high', 'medium']);
  assert.deepEqual([models[0].reason, models[0].strengths, models[0].avoid], ['quota', 'coding', 'visual']);
  for (const draft of [[null], {}, 'bad']) {
    const directory = await introspectExecutor(executor, { env, modelProfiles: draft, probe });
    assert.equal(directory.models.length, 3);
  }
});

test('inspect protects bracketed labels and only folds case-equivalent standard bounds', async () => {
  const spoof = 'a] [avoid=b';
  const commands = [{ key: 'x', adapter: 'codex', models: [{ id: 'm', reason: spoof }] }];
  const options = { env, probe: () => ({ ...dynamic, models: [
    { id: 'm', efforts: [spoof], defaultEffort: spoof }, { id: 's', efforts: ['high'] }, { id: 'c', efforts: ['rapid', 'RAPID'] },
  ] }), modelProfiles: [
    { id: 'm', strengths: spoof, avoid: spoof, minEffort: spoof },
    { id: 's', minEffort: 'HIGH', maxEffort: 'high' }, { id: 'c', minEffort: 'rapid', maxEffort: 'RAPID' },
  ] };
  for (const request of [{ executors: ['x'] }, { all: true }]) {
    const text = await inspectRegistry(commands, request, options);
    assert.doesNotMatch(text, /\[avoid=b/u);
    assert.match(text, /\[strengths=a&#93; &#91;avoid=b\]/u);
    assert.match(text, /^s \[effort_bounds=HIGH\]/mu);
    assert.match(text, /^c \[effort_bounds=rapid\.\.RAPID\]/mu);
  }
});

// Test Value Gate: callers must see the same single-directory contract for
// repeated equal keys, a batch for --all, and only the eligible auto targets.
test('inspect chooses offline, single and batch output from distinct target keys', async () => {
  const commands = [
    { ...configured, key: 'explicit', routingScope: 'explicit-only' },
    { ...configured, key: 'default-auto' },
    { ...configured, key: 'auto', routingScope: 'auto' },
  ];
  const options = { env: {}, platform: 'opencode', probe: assert.fail };
  const run = (args) => inspectRegistry(commands, parseCommand(['inspect', ...args]), options);
  const summary = await run([]);
  assert.equal(summary.split('\n')[0], 'key\tadapter\trouting_scope\tmodels_policy\tstatic_models\tcommunication\tresume\tdescription');
  assert.match(summary, /explicit\tplugin\texplicit-only\toverride\t1/u);
  assert.match(summary, /default-auto\tplugin\tauto\toverride\t1/u);
  const single = JSON.parse(await run(['--executor', 'explicit', '--executor', 'explicit', '--json']));
  assert.deepEqual(single, await introspectExecutor(commands[0], options));
  assert.deepEqual(JSON.parse(await run([...Array.from({ length: 17 }, () => ['--executor', 'explicit']).flat(), '--json'])), single);
  const all = JSON.parse(await run(['--all', '--json']));
  assert.equal(all.schemaVersion, 1);
  assert.equal(all.kind, 'subagent-inspect-batch');
  assert.equal(all.platform, 'opencode');
  assert.deepEqual(all.results.map(({ executor, routingScope }) => [executor, routingScope]),
    [['default-auto', 'auto'], ['auto', 'auto']]);
  const many = JSON.parse(await run(['--executor', 'auto', '--executor', 'explicit', '--executor', 'auto', '--json']));
  assert.deepEqual(many.results.map(({ executor }) => executor), ['auto', 'explicit']);
  await assert.rejects(run(['--executor', 'explicit', '--executor', 'native', '--json']), { code: 'nativeUnsupported' });
  const text = await run(['--all']);
  assert.match(text, /<executor_directory key="default-auto" adapter="plugin" scope="auto" source="configured" environment="skipped" default_model="first">/u);
  assert.match(text, /\nfirst \[default\]\n/u);
  assert.equal(text.match(/<\/executor_directory>/gu)?.length, 2);
  assert.doesNotMatch(text, /key="explicit"/u);
  const empty = JSON.parse(await inspectRegistry([commands[0]], parseCommand(['inspect', '--all', '--json']), options));
  assert.deepEqual(empty, { schemaVersion: 1, kind: 'subagent-inspect-batch', platform: 'opencode', results: [] });
  assert.match(await inspectRegistry([commands[0]], parseCommand(['inspect', '--all']), options), /No .*executors/u);
  const one = JSON.parse(await inspectRegistry([commands[1]], parseCommand(['inspect', '--all', '--json']), options));
  assert.equal(one.kind, 'subagent-inspect-batch');
  assert.equal(one.results.length, 1);
});

// Test Value Gate: an unknown target must not even start a known probe; a
// failed probe in a batch must not hide its successful siblings.
test('inspect prevalidates requested keys and runs distinct probes concurrently', async () => {
  const commands = ['slow', 'fast', 'broken'].map((key) => ({ key, ...pluginBinding }));
  const observed = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const options = { env: {}, platform: 'opencode', probe: async ({ key }) => {
    observed.push(key);
    await gate;
    if (key === 'broken') throw new Error('private-api-key');
    return dynamic;
  } };
  await assert.rejects(inspectRegistry(commands, parseCommand(['inspect', '--executor', 'slow', '--executor', 'missing']), options),
    { code: 'executorUnknown' });
  assert.deepEqual(observed, []);
  await inspectRegistry(commands, parseCommand(['inspect']), options);
  assert.deepEqual(observed, [], 'offline listing does not launch a probe');
  const pending = inspectRegistry(commands, parseCommand(['inspect', '--executor', 'broken', '--executor', 'fast', '--executor', 'slow', '--json']), options);
  try {
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(observed, ['broken', 'fast', 'slow']);
  } finally { release(); }
  const payload = JSON.parse(await pending);
  assert.deepEqual(payload.results.map(({ executor, environment }) => [executor, environment]),
    [['broken', 'unavailable'], ['fast', 'available'], ['slow', 'available']]);
  assert.doesNotMatch(JSON.stringify(payload), /private-api-key/u);
});

test('runtime inspect rejects native probing and applies only the requested channel, budget and model profiles', async () => {
  for (const platform of ['codex', 'claude', 'antigravity', 'opencode', 'pi', 'copilot', 'grok', 'generic']) {
    const calls = [];
    const snapshot = { platform, installedIdentity: { platform }, values: {
      subagentCommands: [{ ...configured, models: [{ id: 'first', efforts: ['low', 'medium', 'high', 'xhigh'] }] }],
      budgetProfile: 'balanced',
      modelProfiles: [{ id: 'fir*', strengths: 'code', avoid: 'prose' }, { id: 'first', tiers: ['fast'], minEffort: 'medium' }],
    } };
    const run = (args) => executeCommand(parseCommand(['inspect', ...args]), {
      readCommandRuntimeConfig: ({ keys }) => {
        calls.push(keys);
        return snapshot;
      },
      environment: {},
    });
    await assert.rejects(run(['--executor', 'native', '--json']), { code: 'nativeUnsupported' });
    await assert.rejects(run(['--executor', 'offline', '--executor', 'native']), { code: 'nativeUnsupported' });
    assert.throws(() => parseCommand(['inspect', '--all', '--include-native']), { code: 'argumentsInvalid' });
    const listed = await run([]);
    assert.equal(listed.exitCode, 0);
    assert.match(listed.text, /offline\tplugin\tauto\toverride\t1/u);
    const directory = JSON.parse((await run(['--executor', 'offline', '--json'])).text);
    assert.deepEqual(directory.models, [{
      id: 'first', origin: 'configured', tiers: ['fast'], strengths: 'code', avoid: 'prose',
      effortBounds: { minEffort: 'medium' }, efforts: ['low', 'medium', 'high', 'xhigh'], effortSupport: 'separate',
      tierEfforts: { fast: 'medium', standard: 'medium', strong: 'high', frontier: 'xhigh' },
    }]);
    assert.deepEqual(calls, Array(4).fill(['subagentCommands', 'budgetProfile', 'modelProfiles']));
  }
});

// Config-time suggestions still reuse introspectNativeExecutor locally in the
// user's terminal; runtime inspect does not invoke it.
test('config-time native helper handles unsupported probes, static overrides and merged directories', async () => {
  const platform = 'opencode';
  const empty = await introspectNativeExecutor(nativeExecutor(platform, {}), {
    env: {}, platform, probe: () => ({ ...dynamic, status: 'unsupported', models: [] }),
  });
  assert.deepEqual({ ...empty, diagnostics: empty.diagnostics.map(({ code }) => code) }, {
    executor: 'native', adapter: platform, source: 'unavailable', environment: 'skipped',
    models: [], legacyModels: [], diagnostics: ['introspectionUnsupported', 'introspectionNoModels'],
  });
  const nativeModels = [{ id: 'native-local', reason: 'local notes', efforts: ['high'], defaultEffort: 'high', default: true },
    { id: 'no-effort', efforts: [] }, { id: 'unknown' }];
  const staticOnly = await introspectNativeExecutor(nativeExecutor(platform, { modelsPolicy: 'override', models: nativeModels }),
    { env: {}, platform, probe: assert.fail });
  assert.deepEqual([staticOnly.source, staticOnly.environment, staticOnly.defaultModel, staticOnly.defaultEffort],
    ['configured', 'skipped', 'native-local', 'high']);
  assert.deepEqual(staticOnly.models.map(({ id, effortSupport }) => [id, effortSupport]),
    [['native-local', 'separate'], ['no-effort', 'none'], ['unknown', 'unknown']]);
  for (const platform of ['codex', 'claude', 'antigravity']) {
    const unchanged = await introspectNativeExecutor(
      nativeExecutor(platform, { models: [{ id: 'first', efforts: ['low'], default: true }] }),
      { env: {}, platform, probe: () => dynamic },
    );
    assert.equal(unchanged.source, 'dynamic');
    const nativeModels = [{ id: 'first', reason: 'local quota' }, { id: 'manual', efforts: ['high'], defaultEffort: 'high', default: true }];
    const merged = await introspectNativeExecutor(nativeExecutor(platform, { models: nativeModels }), { env: {}, platform, probe: () => dynamic });
    assert.deepEqual([merged.source, merged.environment, merged.defaultModel, merged.defaultEffort],
      ['merged', 'available', 'manual', 'high']);
    const offline = await introspectNativeExecutor(nativeExecutor(platform, { models: nativeModels }),
      { env: {}, platform, probe: () => { throw new Error('probe failed'); } });
    assert.deepEqual([offline.source, offline.environment, offline.defaultModel, offline.defaultEffort],
      ['configured', 'unavailable', 'manual', 'high']);
    assert.equal(offline.diagnostics[0].code, 'introspectionFailed');
  }
  for (const malformed of [
    [], null, { unexpected: true }, { modelsPolicy: 'invalid' }, { models: {} },
    { models: [{}] }, { models: [{ id: ' ' }] }, { models: [{ id: 'm', unexpected: true }] }, { models: [{ id: 'm' }, { id: 'm' }] },
    { models: [{ id: 'm', default: 'true' }] }, { models: [{ id: 'm', efforts: ['high', 'high'] }] },
    { models: [{ id: 'm', defaultEffort: '' }] }, { models: [{ id: 'm', defaultEffort: 'x'.repeat(65) }] },
    { models: [{ id: 'm', reason: 'x'.repeat(257) }] }, { models: Array.from({ length: 65 }, (_, i) => ({ id: `model-${i}` })) },
  ]) {
    await assert.rejects(introspectNativeExecutor(nativeExecutor('opencode', malformed), { env: {}, platform: 'opencode', probe: assert.fail }),
      { code: 'executorInvalid' });
  }
});

test('inspect rejects malformed profiles before any probe and separates channel rules from profiles', async () => {
  const commands = [{ key: 'live', ...pluginBinding }];
  let probes = 0;
  const options = { env, probe: () => { probes++; return dynamic; } };
  for (const modelProfiles of [null, {}, [null], [{ id: 'm' }, { id: 'm' }], [{ id: 'm', tiers: ['strong', 'strong'] }],
    [{ id: 'm', minEffort: ' ' }], [{ id: 'm', maxEffort: 'x'.repeat(65) }], [{ id: 'm', strengths: 1 }],
    [{ id: 'm', avoid: 'a'.repeat(257) }], [{ id: 'm', efforts: [] }], [{ id: 'm', routingScope: 'disabled' }],
    Array.from({ length: 65 }, (_, i) => ({ id: String(i) }))]) {
    await assert.rejects(inspectRegistry(commands, { all: true }, { ...options, modelProfiles }), { code: 'commandRuntimeConfigInvalid' });
  }
  for (const rule of [{ tiers: ['fast'] }, { description: 'old' }, { reason: '' }, { reason: 'a'.repeat(257) },
    { efforts: ['a'.repeat(65)] }, { efforts: Array.from({ length: 17 }, (_, i) => String(i)) }]) {
    await assert.rejects(introspectExecutor({ ...commands[0], models: [{ id: 'm', ...rule }] }, options), { code: 'executorInvalid' });
  }
  assert.equal(probes, 0);
});

test('target-scoped validation isolates malformed external executors and warns on saveable model conflicts', async () => {
  const validExternal = { key: 'stable', ...pluginBinding, modelsPolicy: 'override', models: [{ id: 'stable-model' }] };
  const brokenExternal = { key: 'broken', ...pluginBinding, models: [{}] };
  const noisyExternal = {
    key: 'noisy', ...pluginBinding, modelsPolicy: 'override',
    models: [
      { id: 'alpha', default: true, efforts: ['low'], defaultEffort: 'high' },
      { id: 'beta', default: true, efforts: [], defaultEffort: 'medium' },
      { id: 'gamma', default: true },
    ],
  };
  const commands = [validExternal, brokenExternal, noisyExternal];
  const options = { env: {}, platform: 'codex', probe: assert.fail };
  // Offline listing and unrelated targets remain isolated from broken external entries.
  const listed = await inspectRegistry(commands, parseCommand(['inspect']), options);
  assert.match(listed, /stable\tplugin\tauto\toverride\t1/u);
  const stable = JSON.parse(await inspectRegistry(commands, parseCommand(['inspect', '--executor', 'stable', '--json']), options));
  assert.equal(stable.models[0].id, 'stable-model');
  assert.deepEqual(stable.diagnostics, []);
  await assert.rejects(inspectRegistry(commands, parseCommand(['inspect', '--executor', 'broken']), options), { code: 'executorInvalid' });
  const noisy = JSON.parse(await inspectRegistry(commands, parseCommand(['inspect', '--executor', 'noisy', '--json']), options));
  assert.equal(noisy.defaultModel, 'alpha');
  assert.equal(noisy.defaultEffort, undefined);
  assert.equal(noisy.models.filter((m) => m.isDefault).length, 1);
  assert.equal(noisy.models.find((m) => m.id === 'alpha').defaultEffort, undefined);
  assert.equal(noisy.models.find((m) => m.id === 'beta').defaultEffort, undefined);
  assert.deepEqual(noisy.diagnostics.filter((d) => d.severity === 'warning').map((d) => d.code), [
    'introspectionDefaultEffortUnsupported',
    'introspectionDefaultEffortUnsupported',
    'introspectionMultipleDefaultModels',
  ]);
});

test('run reads only the external registry and retention, not native model annotations', async () => {
  const calls = [];
  await assert.rejects(executeCommand(parseCommand(['run', '--executor', 'missing', '--prompt', 'sample task']), {
    readCommandRuntimeConfig: ({ keys }) => {
      calls.push(keys);
      return { platform: 'codex', installedIdentity: { platform: 'codex' }, resourceRoot: process.cwd(),
        values: { subagentCommands: [], subagentRetentionHours: 24 } };
    },
  }), { code: 'executorUnknown' });
  assert.deepEqual(calls, [['subagentCommands', 'subagentRetentionHours']]);
});

test('inspect validates routingScope before probing', async () => {
  for (const routingScope of [null, '', 'automatic', true]) {
    const executor = { ...configured, routingScope };
    const options = { env: {}, platform: 'codex', probe: assert.fail };
    await assert.rejects(introspectExecutor(executor, options), { code: 'executorInvalid' });
    await assert.rejects(inspectRegistry([executor], parseCommand(['inspect', '--all']), options), { code: 'executorInvalid' });
  }
});

test('inspect reports invalid ACP targets alongside a healthy executor in batch output', async () => {
  const commands = [
    { ...configured, key: 'healthy' },
    { key: 'missing-command', adapter: 'acp', acpPreset: 'custom' },
    { key: 'mode-conflict', adapter: 'acp', acpPreset: 'agy', permissionMode: 'auto', acpMode: 'review' },
  ];
  const options = { platform: 'codex', env: { API_KEY: 'custom preset' }, probe: assert.fail };
  const inspect = (...args) => inspectRegistry(commands, parseCommand(['inspect', ...args]), options);
  const { results: [healthy, missing, conflict] } = JSON.parse(await inspect('--all', '--json'));
  assert.deepEqual(healthy.models.map(({ id }) => id), ['first']);
  for (const [target, code] of [[missing, 'executorInvalid'], [conflict, 'adapterArgumentConflict']]) {
    assert.equal(target.source, 'unavailable');
    assert.equal(target.environment, 'unavailable');
    assert.deepEqual(target.models, []);
    assert.equal(target.diagnostics[0].code, code);
    await assert.rejects(inspect('--executor', target.executor), { code });
  }
  assert.doesNotMatch(missing.diagnostics[0].message, /custom preset/);
  const display = await inspect('--all');
  assert.match(display, /key="healthy"[^\n]*default_model="first"/);
  assert.match(display, /key="missing-command"[^\n]*source="unavailable" environment="unavailable">\n<diagnostic code="executorInvalid">/);
});

test('static overrides and an offline registry listing never start a probe', async () => {
  const options = { env, probe: assert.fail };
  const result = await introspectExecutor(configured, options);
  assert.equal(result.environment, 'skipped');
  assert.equal(result.source, 'configured');
  assert.equal(result.defaultModel, 'first');
  assert.match(await inspectRegistry([configured], {}, options), /offline\tplugin\tauto\toverride\t1/);
  const overridden = { ...configured, env: { API_KEY: 'replacement-key' },
    description: 'private-api-key and replacement-key' };
  for (const request of [{}, { executors: [overridden.key], json: true }]) {
    const output = await inspectRegistry([overridden], request, options);
    assert.doesNotMatch(output, /private-api-key|replacement-key/u);
  }
  await assert.rejects(inspectRegistry([], { executors: ['absent'] }, options), { code: 'executorUnknown' });
  const multiDefault = await introspectExecutor({ ...configured, models: [{ id: 'a', default: true }, { id: 'b', default: true }] }, options);
  assert.equal(multiDefault.defaultModel, 'a');
  assert.deepEqual(multiDefault.diagnostics.map((d) => [d.code, d.severity]), [['introspectionMultipleDefaultModels', 'warning']]);
});

test('a plugin adapter receives one v8 no-task frame and the merged directory preserves order and masks credentials', async (t) => {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-introspect-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const entrypoint = path.join(workspace, 'adapter.mjs');
  await writeFile(entrypoint, `import assert from 'node:assert/strict';
    const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), ${JSON.stringify({ protocolVersion: 8, type: 'introspect', executor: 'local', workspace, args: ['fixture'], options: { inspectMode: 'probe' } })});
    assert.equal(process.env.EXTRA, 'private-api-key');
    assert.equal(process.env.AW_COMMAND_RUNTIME_CONFIG, undefined);
    console.log(JSON.stringify(${JSON.stringify(dynamic)}));`);
  const { host } = await fixtureCommandHost(workspace, { entrypoint });
  const result = await introspectExecutor({ key: 'local', ...pluginBinding, args: ['fixture'], options: { inspectMode: 'probe' },
    envFrom: { EXTRA: 'API_KEY' }, models: [{ id: 'first', efforts: [], default: false, reason: env.API_KEY }, { id: 'added', default: true }] },
    { workspace, commandHost: host, env: { ...env, AW_COMMAND_RUNTIME_CONFIG: 'internal' } });
  assert.equal(result.source, 'merged');
  assert.equal(result.environment, 'available');
  assert.equal(result.defaultModel, 'added');
  assert.deepEqual(result.models.map((m) => m.id), ['first', 'second', 'added']);
  assert.deepEqual(result.models[0].efforts, []);
  assert.equal(result.models[0].effortSupport, 'none');
  assert.equal(result.models[1].effortSupport, 'unknown');
  assert.equal(result.models[0].isDefault, undefined);
  assert.equal(result.models[2].origin, 'configured');
  assert.ok(!JSON.stringify(result).includes(env.API_KEY));
  const retained = await introspectExecutor({ key: 'local', ...pluginBinding, models: [{ id: 'first', default: false }] }, { probe: () => dynamic });
  assert.equal(retained.defaultModel, 'first');
});

test('an empty, unavailable, or unsupported directory keeps its observed environment and static fallback', async () => {
  const opts = { key: 'local', ...pluginBinding };
  for (const [frame, source, environment] of [
    [dynamic, 'dynamic', 'available'],
    [{ ...dynamic, models: [] }, 'unavailable', 'available'],
    [undefined, 'unavailable', 'skipped'],
    [{ ...dynamic, status: 'unsupported' }, 'unavailable', 'skipped'],
    [{ ...dynamic, environment: { status: 'unavailable', code: 'notInstalled' } }, 'unavailable', 'unavailable'],
  ]) {
    const result = await introspectExecutor(opts, { probe: () => frame });
    assert.deepEqual([result.source, result.environment], [source, environment]);
    if (source === 'unavailable' && environment !== 'unavailable') {
      assert.ok(result.diagnostics.some(({ code }) => code === 'introspectionNoModels'));
    }
  }
  const fallback = await introspectExecutor({ ...opts, models: [{ id: 'manual' }] }, { probe: () => undefined });
  assert.equal(fallback.source, 'configured');
  const timeout = await introspectExecutor(opts, { probe: () => { throw Object.assign(new Error(), { code: 'introspectionTimeout' }); } });
  assert.ok(timeout.diagnostics.some((d) => d.code === 'introspectionTimeout'));
});

// Test Value Gate: an environment failure must not tell the caller to start
// with backend defaults, and a reported cause should appear only once.
test('inspect reports an unavailable environment without the model fallback', async () => {
  const executor = { key: 'local', ...pluginBinding };
  const cause = { code: 'notInstalled', message: 'The configured executable is missing.' };
  for (const diagnostics of [[], [cause]]) {
    const frame = { ...dynamic, environment: { status: 'unavailable', code: cause.code }, diagnostics };
    const output = await inspectRegistry([executor], { executors: ['local'], json: true }, { env, probe: () => frame });
    const result = JSON.parse(output);
    assert.equal(result.source, 'unavailable');
    assert.equal(result.environment, 'unavailable');
    assert.deepEqual(result.models, []);
    assert.deepEqual(result.diagnostics.map(({ code }) => code), [cause.code]);
    if (diagnostics.length) assert.deepEqual(result.diagnostics, [cause]);
  }
});

// Test Value Gate: a missing executable or managed command host must give
// the caller actionable failure evidence while retaining configured models.
test('plugin inspection preserves safe host or unavailable binding diagnostics', async (t) => {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-inspect-failure-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const descriptor = adapterDescriptor(workspace);
  descriptor.routes.subcommands[0].contracts = [];
  const { host } = await fixtureCommandHost(workspace, { descriptor });
  const link = path.join(workspace, 'linked.mjs');
  await symlink(host.cliEntry, link, 'file').catch((error) => { if (process.platform !== 'win32' || error.code !== 'EPERM') throw error; });
  const cases = [
    [{}, 'managedCommandHostMissing'],
    [{ commandHost: { ...host, cliEntry: link } }, 'managedCommandHostInvalid'],
    [{ commandHost: host }, 'managedCommandUnavailable'],
  ];
  for (const [options, code] of cases) {
    const executor = { key: 'local', ...pluginBinding, models: [{ id: 'manual' }] };
    const result = await introspectExecutor(executor, { workspace, env: {}, ...options });
    assert.equal(result.environment, 'unavailable');
    assert.equal(result.source, 'configured');
    assert.deepEqual(result.models.map(({ id }) => id), ['manual']);
    assert.deepEqual(result.diagnostics.map((entry) => entry.code), [code]);
    assert.ok(!JSON.stringify(result).includes(workspace));
  }
});

test('short environment switches preserve real model identifiers and registry fields', async () => {
  const executor = { key: 'local', ...pluginBinding, communication: false, resume: false,
    env: { USE_AUTH: '1' }, envFrom: { GATEWAY_SWITCH: 'HOST_SWITCH' } };
  const host = { MAX_THINKING_TOKENS: '0', npm_config_always_auth: 'false', HOST_SWITCH: 'sonnet' };
  const models = [{ id: 'claude-sonnet-4-0' }, { id: 'gpt-5.1' }];
  const credentials = ['sk-proj-' + 'abcde0123456789abcdef', 'AKIA' + '0123456789ABCDEF', 'test-bearer-credential', 'test-json-credential'];
  const message = `${credentials[0]} ${credentials[1]} Authorization: Bearer ${credentials[2]}; {"api_key":"${credentials[3]}"}`;
  const options = { env: host, probe: () => ({ ...dynamic, models, diagnostics: [{ code: 'backendDiagnostic', message }] }) };
  const summary = await inspectRegistry([executor], {}, options);
  assert.match(summary, /local\tplugin\tauto\tmerge\t0\tfalse\tfalse/u);
  const output = await inspectRegistry([executor], { executors: ['local'], json: true }, options);
  assert.deepEqual(JSON.parse(output).models, models.map((model) => ({ ...model, effortSupport: 'unknown' })));
  for (const credential of credentials) assert.ok(!output.includes(credential));
});

// Test Value Gate: corrupted registry entries must return safe input errors,
// and a static override must still belong to a supported adapter.
test('inspect rejects invalid registry entries and unsupported configured adapters', async () => {
  const options = { env, probe: assert.fail };
  await assert.rejects(inspectRegistry([null, configured], {}, options), { code: 'registryInvalid' });
  await assert.rejects(inspectRegistry([null, configured], { executors: [configured.key] }, options), { code: 'registryInvalid' });
  await assert.rejects(inspectRegistry([{ ...configured, adapter: 'unknown' }], { executors: [configured.key] }, options),
    { code: 'executorInvalid' });
});

// Test Value Gate: exercise actual subprocess argv and exit statuses with a
// frozen platform snapshot; stdout must be a single machine-readable object.
test('inspect CLI accepts batches and maps argument, key and output-budget failures to exit codes', async (t) => {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-inspect-cli-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  await cp(new URL('../commands/scripts', import.meta.url), path.join(workspace, 'scripts'), { recursive: true });
  await mkdir(path.join(workspace, '.aw'));
  const save = (subagentCommands) => writeFile(path.join(workspace, '.aw', 'command-runtime-config.mjs'),
    `export const readCommandRuntimeConfig = () => (${JSON.stringify({ platform: 'opencode', resourceRoot: workspace,
      installedIdentity: { platform: 'opencode' }, values: { subagentCommands } })});`);
  await save([{ ...configured, key: 'open' }, { ...configured, key: 'private', routingScope: 'explicit-only' }]);
  const cli = async (...args) => {
    const child = spawn(process.execPath, [path.join(workspace, 'scripts', 'subagent.mjs'), ...args],
      { cwd: workspace, env: { ...process.env, HOME: workspace }, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const [code] = await once(child, 'close');
    return { stdout, stderr, code };
  };
  const run = (...args) => cli('inspect', ...args);
  const batch = await run('--all', '--json');
  assert.equal(batch.code, 0);
  assert.equal(batch.stderr, '');
  assert.deepEqual(JSON.parse(batch.stdout).results.map(({ executor }) => executor), ['open']);
  for (const [args, code] of [
    [['--all', '--executor', 'open'], 'argumentsInvalid'],
    [['--executor', 'open', '--executor', 'missing'], 'executorUnknown'],
    [['--executor', 'native'], 'nativeUnsupported'],
    [['--all', '--include-native'], 'argumentsInvalid'],
    [['--all', '--include-legacy'], 'argumentsInvalid'],
    [['--include-legacy'], 'argumentsInvalid'],
    [['--executor', 'open', '--include-native'], 'argumentsInvalid'],
    [['--json'], 'argumentsInvalid'],
  ]) {
    const rejected = await run(...args);
    assert.equal(rejected.code, 2);
    assert.equal(rejected.stdout, '');
    assert.ok(rejected.stderr.includes(`code=${code}`));
  }
  await save([{ ...configured, models: [{ id: 'fixed', efforts: ['low', 'medium'] }] }]);
  const rejectedRun = await cli('run', '--executor', 'offline', '--model', 'fixed', '--reasoning-effort', 'high', '--prompt', 'hi', '--json');
  assert.equal(JSON.parse(rejectedRun.stdout).error.code, 'reasoningEffortUnsupported');
  assert.equal(rejectedRun.code, 2);
  await save([{ key: 'offline', ...pluginBinding, models: [{ id: '*', efforts: [] }] }]);
  const implicit = await cli('run', '--executor', 'offline', '--reasoning-effort', 'high', '--prompt', 'hi', '--json');
  assert.equal(JSON.parse(implicit.stdout).error.code, 'reasoningEffortUnsupported');
  assert.equal(implicit.code, 2);
  await save([{ key: 'offline', ...pluginBinding, models: [{ id: '**', efforts: [] }, { id: 'm', default: true }] }]);
  const inherited = await cli('run', '--executor', 'offline', '--reasoning-effort', 'high', '--prompt', 'hi', '--json');
  assert.equal(inherited.code, 2);
  assert.equal(inherited.stderr, '');
  assert.equal(JSON.parse(inherited.stdout).error.code, 'reasoningEffortUnsupported');
  await save([{ ...configured, key: 'x'.repeat(32 * 1024) }]);
  const oversized = await run('--all', '--json');
  assert.equal(oversized.code, 1);
  assert.equal(oversized.stdout, '');
  assert.match(oversized.stderr, /code=introspectionOutputTooLarge/u);
});

// Test Value Gate: the CLI must wait for probe cleanup and leave no regular
// receipt on interruption. A descendant with inherited stdout needs tree stop.
for (const [signal, exitCode, batch] of [['SIGINT', 130], ['SIGTERM', 143], ['SIGHUP', null], ['SIGTERM', 143, true]]) {
  test(`${batch ? 'batch inspect' : 'inspect'} stops its probe tree and preserves the exit status for ${signal}`, {
    skip: process.platform === 'win32', timeout: 15_000,
  }, async (t) => {
    const workspace = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-inspect-signal-'));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    await cp(new URL('../commands/scripts', import.meta.url), path.join(workspace, 'scripts'), { recursive: true });
    await mkdir(path.join(workspace, '.aw'));
    const entrypoint = path.join(workspace, 'adapter.mjs');
    const targets = batch ? ['left', 'right'] : ['local'];
    const subagentCommands = targets.map((key) => ({ key, ...pluginBinding }));
    const snapshot = { platform: 'codex', installedIdentity: { platform: 'codex' }, values: { subagentCommands } };
    await writeFile(path.join(workspace, '.aw', 'command-runtime-config.mjs'),
      `export const readCommandRuntimeConfig = () => (${JSON.stringify(snapshot)});`);
    const heartbeatCode = `const { appendFileSync } = require('node:fs');
      setInterval(() => appendFileSync(process.argv[1] + '.heartbeat', 'x'), 25);
      setTimeout(() => process.exit(1), 12_000);`;
    await writeFile(entrypoint, `import { spawn } from 'node:child_process';
      import { writeFileSync } from 'node:fs';
      const chunks = [];
      for await (const chunk of process.stdin) chunks.push(chunk);
      const { executor } = JSON.parse(Buffer.concat(chunks));
      spawn(process.execPath, ['-e', ${JSON.stringify(heartbeatCode)}, executor], { stdio: ['ignore', 1, 'ignore'] });
      writeFileSync(executor + '.pid', String(process.pid));
      setTimeout(() => process.exit(1), 12_000);`);
    const { env: commandHost } = await fixtureCommandHost(workspace, { entrypoint });
    const child = spawn(process.execPath, [path.join(workspace, 'scripts', 'subagent.mjs'), 'inspect', ...(batch ? ['--all'] : ['--executor', 'local']), '--json'], {
      cwd: workspace, env: { HOME: workspace, PATH: process.env.PATH, ...commandHost }, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const probePidFiles = targets.map((key) => path.join(workspace, key + '.pid'));
    const heartbeats = targets.map((key) => path.join(workspace, key + '.heartbeat'));
    try {
      const probePids = await eventually(async () => {
        if ((await Promise.all(heartbeats.map((file) => stat(file)))).every(({ size }) => size)) {
          return Promise.all(probePidFiles.map(async (file) => Number(await readFile(file, 'utf8'))));
        }
      }, 'all running introspection probes and their descendants').catch((error) => {
        throw new Error(`Probe did not start. stdout=${stdout} stderr=${stderr}`, { cause: error });
      });
      const closed = once(child, 'close', { signal: AbortSignal.timeout(4_000) });
      assert.ok(child.kill(signal));
      assert.deepEqual(await closed, [exitCode, signal === 'SIGHUP' ? signal : null], stdout + stderr);
      assert.equal(stdout, '');
      for (const probePid of probePids) assert.throws(() => process.kill(probePid, 0), { code: 'ESRCH' });
      const sizes = await Promise.all(heartbeats.map(async (file) => (await stat(file)).size));
      await sleep(150);
      assert.deepEqual(await Promise.all(heartbeats.map(async (file) => (await stat(file)).size)), sizes);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      for (const file of probePidFiles) {
        const probePid = Number(await readFile(file, 'utf8').catch(() => ''));
        if (probePid) {
          try { process.kill(-probePid, 'SIGKILL'); }
          catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
      }
    }
  });
}

// Test Value Gate: sanitizing text may reveal a split credential. Edited
// identifiers must never be returned as executor choices.
test('inspect strips controls before redaction and omits changed IDs and efforts', async () => {
  const secret = 'PrivateCredential';
  const split = 'Private\u200bCredential';
  const frame = { ...dynamic, defaultModel: split, defaultEffort: secret, supportedEfforts: ['high', split], models: [
    { id: split, isDefault: true },
    { id: 'safe-model', displayName: 'Before Private\u001b[32mCredential\u001b[0m after',
      description: 'Private\u009d0;hidden\u0007Credential', efforts: ['high', secret], defaultEffort: secret },
    { id: 'changes\u200bwhenSanitized' },
  ], diagnostics: [{ code: secret, message: split, field: 'Private\u200bCredential' }] };
  const config = { key: 'local', ...pluginBinding, envFrom: { SOURCE: 'HOST_VALUE' },
    models: [{ id: secret }, { id: 'safe-model', reason: split }] };
  const modelProfiles = [{ id: 'safe-model', strengths: secret, avoid: split, minEffort: secret }];
  for (const json of [true, false]) {
    const output = await inspectRegistry([config], { executors: ['local'], json }, { modelProfiles, env: { HOST_VALUE: secret }, probe: () => frame });
    assert.ok(!output.includes(secret));
    assert.ok(!output.includes('changeswhenSanitized'));
    assert.ok(!/\u001b|\u009d|\u200b/u.test(output));
    if (json) {
      const result = JSON.parse(output);
      assert.equal(result.defaultModel, undefined);
      assert.equal(result.defaultEffort, undefined);
      assert.deepEqual(result.supportedEfforts, ['high']);
      assert.deepEqual(result.models, [{
        id: 'safe-model',
        displayName: 'Before [redacted] after',
        description: '[redacted]',
        reason: '[redacted]', strengths: '[redacted]', avoid: '[redacted]',
        efforts: ['high'],
        effortSupport: 'separate',
        tierEfforts: { fast: 'high', standard: 'high', strong: 'high', frontier: 'high' },
      }]);
      assert.deepEqual(result.diagnostics, [{ code: 'introspectionDiagnostic', message: '[redacted]', field: '[redacted]' }]);
    }
  }
  const unavailable = await introspectExecutor(config, {
    env: { HOST_VALUE: secret }, probe: () => ({ ...frame, environment: { status: 'unavailable', code: `${secret}Failure` } }),
  });
  assert.equal(unavailable.environment, 'unavailable');
  assert.deepEqual(unavailable.diagnostics.map(({ code }) => code), ['introspectionDiagnostic']);
});

// Test Value Gate: an unchanged overlay preserves dynamic provenance, and
// replacing a model or its effort list must invalidate a stale recommendation.
test('inspect only marks effective overlays as merged and keeps defaults tied to the selected model', async () => {
  const frame = { ...dynamic, defaultModel: 'first', defaultEffort: 'low',
    models: [dynamic.models[0], { id: 'second', efforts: ['high'], defaultEffort: 'high' }] };
  const inspect = (models) => introspectExecutor({ key: 'local', ...pluginBinding, models }, { probe: () => frame, env: {} });
  const unchanged = await inspect([{ id: 'first', efforts: ['low'], default: false }]);
  assert.equal(unchanged.source, 'dynamic');
  assert.equal(unchanged.defaultEffort, 'low');
  assert.equal(unchanged.models[0].defaultEffort, 'low');
  const selected = await inspect([{ id: 'second', default: true }]);
  assert.deepEqual([selected.source, selected.defaultModel, selected.defaultEffort], ['merged', 'second', 'high']);
  assert.equal(selected.models[0].isDefault, undefined);
  assert.equal(selected.models[1].isDefault, true);
  const stale = await inspect([{ id: 'first', efforts: ['max'] }]);
  assert.deepEqual(stale, unchanged);
  const changedEfforts = await inspect([{ id: 'first', efforts: [] }]);
  assert.deepEqual([changedEfforts.source, changedEfforts.defaultModel, changedEfforts.defaultEffort], ['merged', 'first', undefined]);
  assert.equal(changedEfforts.models[0].defaultEffort, undefined);
  const appended = await inspect([{ id: 'manual', default: true }]);
  assert.equal(appended.defaultModel, 'manual');
  assert.equal(appended.defaultEffort, undefined);
});

// Explicitly unsupported models must not inherit the executor-level menu;
// default effort choices must match the actual merged directory.
test('inspect distinguishes effort support, validates configured defaults, and does not add Claude presets', async () => {
  const executor = { key: 'local', adapter: 'claude-code' };
  const frame = { ...dynamic, defaultModel: 'first', defaultEffort: 'high', supportedEfforts: ['high'], models: [
    { id: 'first', efforts: [], defaultEffort: 'high' },
    { id: 'second' },
    { id: 'third', efforts: ['high'], defaultEffort: 'high' },
  ] };
  const config = { ...executor, models: [
    { id: 'first', defaultEffort: 'high' },
    { id: 'second', defaultEffort: 'high', default: true },
    { id: 'third', defaultEffort: 'low' },
    { id: 'fourth', efforts: ['low'], defaultEffort: 'low' },
  ] };
  const options = { env: {}, probe: () => frame };
  const output = JSON.parse(await inspectRegistry([config], { executors: ['local'], json: true }, options));
  assert.deepEqual(output.models.map((model) => [model.id, model.effortSupport, model.defaultEffort]), [
    ['first', 'none', undefined], ['second', 'separate', 'high'], ['third', 'separate', 'high'], ['fourth', 'separate', 'low'],
  ]);
  assert.deepEqual(output.diagnostics.map((item) => [item.code, item.severity]), [
    ['introspectionDefaultEffortUnsupported', 'warning'], ['introspectionDefaultEffortUnsupported', 'warning'],
  ]);
  assert.equal(output.defaultEffort, 'high');
  const text = await inspectRegistry([config], { executors: ['local'] }, options);
  assert.match(text, /first \[efforts=none\]/);
  assert.match(text, /\nefforts: high\ntier_efforts: fast:high,standard:high,strong:high,frontier:high\n/);
  assert.match(text, /^second \[default\](?: \[origin=\w+\])?$/m);
  assert.match(text, /^fourth .*\[efforts=low\] \[tier_efforts=fast:low,standard:low,strong:low,frontier:low\] \[default_effort=low\]/m);
  assert.match(text, /severity="warning"/);
  for (const model of [
    { id: 'manual', efforts: ['high'], defaultEffort: 'low' },
    { id: 'manual', efforts: [], defaultEffort: 'high' },
  ]) {
    const warned = await introspectExecutor({ ...executor, modelsPolicy: 'override', models: [model] }, { env: {}, probe: assert.fail });
    assert.equal(warned.models[0].defaultEffort, undefined);
    assert.deepEqual(warned.diagnostics.map((d) => [d.code, d.severity]), [['introspectionDefaultEffortUnsupported', 'warning']]);
  }
  for (const model of [
    { id: 'manual', defaultEffort: '' },
    { id: 'manual', defaultEffort: 'x'.repeat(65) },
  ]) {
    await assert.rejects(introspectExecutor({ ...executor, models: [model] }, { probe: assert.fail }), { code: 'executorInvalid' });
  }
  const offline = JSON.parse(await inspectRegistry([executor], { executors: ['local'], json: true }, { env: {}, probe: () => undefined }));
  assert.deepEqual(offline.models, []);
});

test('inspect keeps a legacy-only probe available and expands rows only for targeted text requests', async () => {
  const commands = ['archive', 'live'].map((key) => ({ key, ...pluginBinding }));
  const options = { env, platform: 'codex', modelProfiles: [
    { id: 'old-*', tiers: ['fast'], minEffort: 'medium', strengths: 'code', avoid: 'prose' },
  ], probe: ({ key }) => key === 'live' ? dynamic : { ...dynamic, models: [
    { id: 'old-a', description: 'Legacy model', efforts: ['low', 'medium'] },
    { id: 'old-b', description: 'Previous generation' },
  ] } };
  const inspect = (...args) => inspectRegistry(commands, parseCommand(['inspect', '--executor', 'archive', ...args]), options);
  const directory = JSON.parse(await inspect('--json'));
  assert.equal(directory.environment, 'available');
  assert.equal(directory.source, 'merged');
  assert.deepEqual(directory.models, []);
  assert.deepEqual(directory.diagnostics, []);
  assert.deepEqual(directory.legacyModels.map(({ id }) => id), ['old-a', 'old-b']);
  assert.deepEqual(directory.legacyModels[0], {
    id: 'old-a', description: 'Legacy model', efforts: ['low', 'medium'], effortSupport: 'separate',
    tiers: ['fast'], effortBounds: { minEffort: 'medium' }, strengths: 'code', avoid: 'prose',
    tierEfforts: { fast: 'medium', standard: 'medium', strong: 'medium', frontier: 'medium' },
  });
  assert.match(await inspect(), /<models>\n<\/models>\nlegacy_models: old-a, old-b\n$/u);
  assert.match(await inspectRegistry(commands, { all: true }, options), /^legacy_models: old-a, old-b$/mu);
  const expanded = await inspect('--include-legacy');
  assert.match(expanded, /<models>\nold-a \[legacy\].*\[tiers=fast\].*\nold-b \[legacy\].*\n<\/models>/u);
  assert.doesNotMatch(expanded, /legacy_models:/u);
  assert.deepEqual(JSON.parse(await inspect('--include-legacy', '--json')), directory);
  assert.match(await inspect('--executor', 'live', '--include-legacy', '--include-explicit'), /^old-a \[legacy\]/mu);
  for (const request of [{ includeLegacy: true }, { all: true, includeLegacy: true }]) {
    await assert.rejects(inspectRegistry(commands, request, options), { code: 'argumentsInvalid' });
  }
});

test('only an explicit two-sided replacement clears an inverted profile warning', async () => {
  const commands = [{ key: 'x', adapter: 'codex' }];
  const probe = () => ({ ...dynamic, models: [{ id: 'm-live', efforts: ['low', 'high'] }] });
  const inspect = async (overrides) => JSON.parse(await inspectRegistry(commands, { executors: ['x'], json: true },
    { env, probe, modelProfiles: [{ id: 'm-*', minEffort: 'high', maxEffort: 'low' }, { id: 'm-live', ...overrides }] }));
  for (const side of [{ maxEffort: 'low' }, { minEffort: 'low' }, { maxEffort: 'high' }]) {
    const { models, diagnostics } = await inspect(side);
    assert.deepEqual(diagnostics.map(({ code }) => code), ['introspectionEffortRangeInvalid']);
    assert.equal(models[0].effortBounds, undefined);
    assert.equal(models[0].tierEfforts.fast, 'low');
    assert.equal(models[0].tierEfforts.frontier, 'high');
  }
  const replacement = { minEffort: 'high', maxEffort: 'high' };
  const valid = await inspect(replacement);
  assert.deepEqual(valid.diagnostics, []);
  assert.deepEqual(valid.models[0].effortBounds, replacement);
});

test('inspect renders effective bounds, notes and warnings alongside a shared tier menu', async () => {
  const commands = [{ key: 'live', ...pluginBinding, models: [{ id: 'floor', reason: 'limited <quota>', efforts: ['low'] }] }];
  const efforts = ['low', 'medium', 'high', 'xhigh'];
  const models = ['floor', 'floor2', 'lock', 'range', 'ceil', 'invalid', 'disjoint'].map((id) => ({ id, efforts }));
  const options = { env, probe: () => ({ ...dynamic, models }), modelProfiles: [
    { id: 'floor*', minEffort: 'medium', strengths: 'A & B', avoid: 'C' },
    { id: 'lock', minEffort: 'high', maxEffort: 'high' },
    { id: 'range', minEffort: 'high', maxEffort: 'max' },
    { id: 'ceil', maxEffort: 'xhigh' },
    { id: 'invalid', minEffort: 'high', maxEffort: 'low' },
    { id: 'disjoint', minEffort: 'max' },
  ] };
  for (const request of [{ executors: ['live'] }, { all: true }]) {
    const text = await inspectRegistry(commands, request, options);
    assert.match(text, /^tier_efforts: fast:medium,standard:medium,strong:high,frontier:xhigh$/mu);
    assert.match(text, /^floor .*\[effort_bounds=>=medium\].*\[strengths=A &amp; B\].*\[avoid=C\].*\[reason=limited &lt;quota&gt;\]/mu);
    assert.doesNotMatch(text, /^floor.*\[tier_efforts=/mu);
    assert.match(text, /^lock .*\[effort_bounds=high\].*\[tier_efforts=fast:high,standard:high,strong:high,frontier:high\]/mu);
    assert.match(text, /^range .*\[effort_bounds=high\.\.max\]/mu);
    assert.match(text, /^ceil .*\[effort_bounds=<=xhigh\]/mu);
    assert.doesNotMatch(text, /^invalid .*\[effort_bounds=/mu);
    assert.match(text, /^invalid .*\[tier_efforts=fast:low,standard:medium,strong:high,frontier:xhigh\]/mu);
    assert.match(text, /^disjoint .*\[tier_efforts=fast:xhigh,standard:xhigh,strong:xhigh,frontier:xhigh\]/mu);
    assert.match(text, /introspectionEffortRangeInvalid/u);
    assert.match(text, /introspectionEffortBoundsClamped/u);
  }
});

test('inspect clamps bounds that only match budget-excluded ultra instead of emitting tier_efforts=none', async () => {
  const commands = [{ key: 'live', adapter: 'codex' }];
  const probe = () => ({
    ...dynamic,
    models: [
      { id: 'base-1', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'base-2', efforts: ['low', 'medium', 'high', 'xhigh'] },
      { id: 'gpt-6-x', efforts: ['low', 'medium', 'high', 'xhigh', 'ultra'] },
    ],
  });
  const modelProfiles = [{ id: 'gpt-6-x', tiers: ['frontier'], minEffort: 'max' }];
  for (const budgetProfile of ['balanced', 'economy']) {
    const options = { env, probe, budgetProfile, modelProfiles };
    const text = await inspectRegistry(commands, { executors: ['live'] }, options);
    assert.doesNotMatch(text, /\[tier_efforts=none\]/u);
    assert.match(
      text,
      /^gpt-6-x \[tiers=frontier\] \[effort_bounds=>=max\] \[efforts=low,medium,high,xhigh,ultra\] \[tier_efforts=fast:xhigh,standard:xhigh,strong:xhigh,frontier:xhigh\]$/mu,
    );
    assert.match(text, /introspectionEffortBoundsClamped/u);

    const payload = JSON.parse(await inspectRegistry(commands, { executors: ['live'], json: true }, options));
    const target = payload.models.find(({ id }) => id === 'gpt-6-x');
    assert.deepEqual(target.tierEfforts, { fast: 'xhigh', standard: 'xhigh', strong: 'xhigh', frontier: 'xhigh' });
    assert.deepEqual(payload.diagnostics.map(({ code, severity }) => [code, severity]), [
      ['introspectionEffortBoundsClamped', 'warning'],
    ]);
  }
});

test('inspect chooses the first equally common effort menu in single and batch output', async () => {
  const configs = ['local', 'other'].map((key) => ({ key, adapter: 'claude-code' }));
  const models = [
    { id: 'low-first', efforts: ['low'], isDefault: true, defaultEffort: 'low' },
    { id: 'high-first', efforts: ['high'], defaultEffort: 'high' },
    { id: 'high-second', efforts: ['high'] },
    { id: 'low-second', efforts: ['low'] },
    { id: 'none', efforts: [] },
  ];
  const options = { env: {}, probe: () => ({ ...dynamic, models, defaultModel: 'low-first', defaultEffort: 'low' }) };
  for (const executors of [['local'], ['local', 'other']]) {
    const text = await inspectRegistry(configs, { executors }, options);
    assert.equal(text.match(/^efforts: low$/gm)?.length, executors.length);
    assert.equal(text.match(/^tier_efforts: fast:low,standard:low,strong:low,frontier:low$/gm)?.length, executors.length);
    assert.doesNotMatch(text, /^low-(first|second).*\[(?:tier_efforts|efforts|default_effort)=/m);
    assert.match(text, /^high-first .*\[efforts=high\].*\[default_effort=high\]/m);
    assert.match(text, /^none \[efforts=none\]/m);
  }
  const unshared = await inspectRegistry(configs, { executors: ['local'] }, {
    ...options, probe: () => ({ ...dynamic, models: models.slice(0, 2) }),
  });
  assert.doesNotMatch(unshared, /^tier_efforts:/m);
  assert.match(unshared, /^low-first .*\[efforts=low\] \[tier_efforts=/m);
  const json = JSON.parse(await inspectRegistry(configs, { executors: ['local'], json: true }, options));
  assert.deepEqual(json.models.map(({ efforts }) => efforts), [['low'], ['high'], ['high'], ['low'], []]);
  assert.deepEqual(json.models[0].tierEfforts, { fast: 'low', standard: 'low', strong: 'low', frontier: 'low' });
});

test('inspect keeps a full directory when a shared effort menu would add more labels', async () => {
  const description = 'This model reviews database migrations, tests rollback behavior, and checks the storage contract. ';
  const models = Array.from({ length: 64 }, (_, i) => ({
    id: `engine-${String(i + 1).padStart(2, '0')}`, description: description.repeat(6).slice(0, 470),
    ...(i < 2 && { efforts: ['low', 'high'] }),
  }));
  const catalog = { key: 'catalog', adapter: 'claude-code' };
  const text = await inspectRegistry([catalog], { executors: ['catalog'] }, { env, probe: () => ({ ...dynamic, models }) });
  assert.equal(text.match(/^engine-/gm)?.length, 64);
  assert.match(text, /^engine-01 .*\[efforts=low,high\]/m);
  assert.doesNotMatch(text, /\[efforts=unknown\]|introspectionTruncated/);
});

test('inspect drops legacy rows before explicit-only rows across the entire 32 KiB receipt', async () => {
  const first = { key: 'main', adapter: 'codex', models: [{ id: 'manual*', routingScope: 'explicit-only' }] };
  const second = { key: 'archive', adapter: 'codex' };
  const longIds = (prefix) => Array.from({ length: 56 }, (_, i) => ({ id: prefix + i + '猫'.repeat(220) }));
  const archive = longIds('old').map((model) => ({ ...model, description: 'legacy' }));
  const primary = [{ id: 'current' }, { id: 'preferred', isDefault: true }];
  for (const batch of [false, true]) {
    const commands = batch ? [first, second] : [first];
    const executors = commands.map(({ key }) => key);
    for (const includeLegacy of [false, true]) {
      for (const json of [false, true]) {
        const probe = ({ key }) => ({ ...dynamic, diagnostics: [{ code: 'probeNotice', message: 'Notice' }],
          models: key === 'archive' ? archive : [...primary, { id: 'manual' }, ...(batch ? [] : archive)] });
        const output = await inspectRegistry(commands, { executors, includeLegacy, json }, { env, probe });
        assert.ok(Buffer.byteLength(output) <= 32 * 1024);
        assert.match(output, /introspectionTruncated/u);
        assert.match(output, /manual/u);
        assert.match(output, /preferred/u);
        assert.match(output, /probeNotice/u);
        if (json) {
          const result = JSON.parse(output);
          const directories = batch ? result.results : [result];
          assert.equal(directories[0].explicitOnlyModels[0].id, 'manual');
          assert.ok(directories.at(-1).legacyModels.length < archive.length);
        }
      }
    }
    const probe = ({ key }) => ({ ...dynamic, models: key === 'archive' ? archive : [...primary, ...longIds('manual'), ...(batch ? [] : archive)] });
    const data = JSON.parse(await inspectRegistry(commands, { executors, json: true }, { env, probe }));
    const directories = batch ? data.results : [data];
    assert.deepEqual(directories.at(-1).legacyModels, []);
    assert.deepEqual(directories[0].models.map(({ id }) => id), ['current', 'preferred']);
    assert.equal(directories[0].defaultModel, 'preferred');
  }
});

test('inspect keeps text and parseable JSON under the receipt budget and preserves the default model', async () => {
  const models = Array.from({ length: 64 }, (_, i) => ({ id: String(i), reason: '猫'.repeat(256), ...(i === 63 && { default: true }) }));
  for (const json of [false, true]) {
    const result = await inspectRegistry([{ ...configured, models }], { executors: [configured.key], json }, { env });
    assert.ok(Buffer.byteLength(result) <= 32768);
    assert.match(result, /introspectionTruncated/);
    if (json) {
      const payload = JSON.parse(result);
      assert.ok(payload.models.length < models.length);
      assert.equal(payload.defaultModel, '63');
      assert.ok(payload.models.some((model) => model.id === '63' && model.isDefault));
    } else {
      assert.ok(result.includes('default_model=63'));
      assert.match(result, /\n63 \[default\]/u);
    }
  }
});

test('single inspect trims secondary and then primary diagnostic text before sacrificing the default', async () => {
  const diagnostics = ['primary', 'secondary'].map((code) => ({ code, field: 'model', message: '中'.repeat(2048) }));
  for (const [count, shorten] of [[100, false], [128, true]]) {
    const efforts = Array.from({ length: count }, (_, i) => 'a'.repeat(210) + i);
    const probe = () => ({ ...dynamic, models: [{ id: 'm', isDefault: true, efforts }], diagnostics });
    for (const json of [true, false]) {
      const text = await inspectRegistry([{ key: 'x', adapter: 'codex' }], { executors: ['x'], json }, { env, probe });
      assert.ok(Buffer.byteLength(text) <= 32768);
      assert.doesNotMatch(text, /secondary/u);
      assert.match(text, /introspectionTruncated/u);
      const message = shorten ? '中'.repeat(96) + '…' : diagnostics[0].message;
      if (json) {
        const result = JSON.parse(text);
        assert.equal(result.defaultModel, 'm');
        assert.deepEqual(result.diagnostics[0], shorten ? { code: 'primary', message } : diagnostics[0]);
      } else {
        assert.match(text, /^m \[default\]/mu);
        assert.ok(text.includes('<diagnostic code="primary">' + message + '</diagnostic>'));
      }
    }
  }
});

test('a backend diagnostic named introspectionTruncated cannot displace the default or suppress the local notice', async () => {
  const efforts = Array.from({ length: 128 }, (_, i) => 'a'.repeat(210) + i);
  const diagnostics = ['primary', 'introspectionTruncated'].map((code) => ({ code, message: '中'.repeat(2048) }));
  const probe = () => ({ ...dynamic, models: [{ id: 'm', isDefault: true, efforts }, { id: 'extra' }], diagnostics });
  for (const request of [{ executors: ['x'] }, { all: true }]) {
    for (const json of [true, false]) {
      const text = await inspectRegistry([{ key: 'x', adapter: 'codex' }], { ...request, json }, { env, probe });
      assert.ok(Buffer.byteLength(text) <= 32768);
      assert.equal(text.match(/introspectionTruncated/gu)?.length, 1);
      assert.match(text, /primary/u);
      if (json) {
        const data = JSON.parse(text);
        const directory = request.all ? data.results[0] : data;
        assert.equal(directory.defaultModel, 'm');
        assert.equal(directory.models[0].isDefault, true);
      } else {
        assert.match(text, /^m \[default\]/mu);
      }
    }
  }
  // A primary diagnostic with the same code must survive alongside our notice.
  const batch = JSON.parse(await inspectRegistry([{ key: 'x', adapter: 'codex' }], { all: true, json: true },
    { env, probe: () => ({ ...probe(), diagnostics: [diagnostics[1]] }) }));
  const notices = batch.results[0].diagnostics;
  assert.deepEqual(notices.map(({ code }) => code), ['introspectionTruncated', 'introspectionTruncated']);
  assert.ok(notices[0].message.startsWith('中'));
  assert.ok(!notices[1].message.startsWith('中'));
});

test('inspect retains the backend failure diagnostic when the directory exceeds its output limit', async () => {
  const executor = { key: 'local', ...pluginBinding, models: [{ id: 'manual' }] };
  const cause = { code: 'notAuthenticated', message: 'Sign in before starting this executor.' };
  const diagnostics = Array.from({ length: 12 }, (_, i) => ({ code: `notice${i}`, message: '&猫'.repeat(1024) }));
  const frame = { ...dynamic, environment: { status: 'unavailable', code: cause.code }, diagnostics: [...diagnostics, cause] };
  for (const json of [false, true]) {
    const result = await inspectRegistry([executor], { executors: ['local'], json }, { env, probe: () => frame });
    assert.ok(Buffer.byteLength(result) <= 32768);
    assert.match(result, /introspectionTruncated/u);
    if (json) {
      const payload = JSON.parse(result);
      assert.deepEqual(payload.diagnostics.filter(({ code }) => code === cause.code), [cause]);
      assert.equal(payload.models[0].id, 'manual');
    } else {
      assert.ok(result.includes(`<diagnostic code="${cause.code}">${cause.message}</diagnostic>`));
      assert.match(result, /\nmanual \[origin=configured\]\n/u);
    }
  }
});

// Test Value Gate: a crowded directory must not starve other targets or erase
// their default models/leading causes while keeping both formats under budget.
test('batch output trims largest directories fairly and preserves defaults and primary diagnostics', async () => {
  const commands = Array.from({ length: 6 }, (_, i) => ({ key: `target-${i}`, ...pluginBinding,
    models: Array.from({ length: 64 }, (_, j) => ({ id: `model-${j}`, reason: '猫'.repeat(256),
      ...(j === 63 && { default: true }) })) }));
  const options = { env: {}, platform: 'codex', probe: () => ({
    ...dynamic, environment: { status: 'unavailable', code: 'notAuthenticated' },
    diagnostics: [{ code: 'notAuthenticated', message: 'Sign in first.' },
      ...Array.from({ length: 5 }, (_, i) => ({ code: `notice${i}`, message: '猫'.repeat(2048) }))],
  }) };
  for (const json of [true, false]) {
    const args = parseCommand(['inspect', '--all', ...(json ? ['--json'] : [])]);
    const output = await inspectRegistry(commands, args, options);
    assert.ok(Buffer.byteLength(output) <= 32768);
    assert.equal(output, await inspectRegistry(commands, args, options), 'trimming is deterministic');
    if (json) {
      const { results } = JSON.parse(output);
      assert.deepEqual(results.map(({ executor }) => executor), commands.map(({ key }) => key));
      for (const result of results) {
        assert.equal(result.defaultModel, 'model-63');
        assert.ok(result.models.some((model) => model.id === 'model-63' && model.isDefault));
        assert.equal(result.diagnostics[0].code, 'notAuthenticated');
        assert.ok(result.diagnostics.some(({ code }) => code === 'introspectionTruncated'));
      }
      const counts = results.map(({ models }) => models.length);
      assert.ok(Math.max(...counts) - Math.min(...counts) <= 1);
    } else {
      const blocks = output.match(/<executor_directory [^\n]+>[\s\S]*?<\/executor_directory>/gu);
      assert.equal(blocks.length, commands.length);
      for (const [i, block] of blocks.entries()) {
        assert.ok(block.startsWith(`<executor_directory key="target-${i}"`));
        assert.ok(block.includes('default_model="model-63"'));
        assert.match(block, /\nmodel-63 \[default\]/u);
        assert.match(block, /<diagnostic code="notAuthenticated">Sign in first\.<\/diagnostic>/u);
        assert.match(block, /introspectionTruncated/u);
      }
    }
  }
});

test('batch output trims oversized profile notes before sacrificing default identities or primary warnings', async () => {
  const note = '猫'.repeat(256);
  const commands = Array.from({ length: 16 }, (_, i) => ({ ...configured, key: 'channel-' + i,
    models: [{ id: 'first', default: true, reason: note, efforts: ['high'], defaultEffort: 'low' }] }));
  const options = { env, modelProfiles: [{ id: 'first', strengths: note, avoid: note }] };
  for (const json of [true, false]) {
    const output = await inspectRegistry(commands, { all: true, json }, options);
    assert.ok(Buffer.byteLength(output) <= 32768);
    assert.match(output, /introspectionTruncated/u);
    assert.equal(output.match(/introspectionDefaultEffortUnsupported/gu)?.length, 16);
    if (json) {
      assert.ok(JSON.parse(output).results.every(({ models }) => models[0].id === 'first' && models[0].isDefault));
    } else {
      assert.equal(output.match(/^first \[default\]/gmu)?.length, 16);
    }
  }
});

// Test Value Gate: when even the required executor identities cannot fit,
// report a machine-readable failure rather than emit invalid or lossy JSON.
test('batch output returns a safe error when the minimum directory exceeds its budget', async () => {
  const commands = [{ ...configured, key: 'x'.repeat(32 * 1024) }];
  for (const json of [true, false]) {
    const request = parseCommand(['inspect', '--all', ...(json ? ['--json'] : [])]);
    await assert.rejects(inspectRegistry(commands, request, { env: {}, platform: 'codex' }),
      { code: 'introspectionOutputTooLarge' });
  }
});

// Test Value Gate: optional top-level supportedEfforts must be dropped under
// batch budget pressure before failing with introspectionOutputTooLarge.
test('batch output trims optional supportedEfforts to stay within budget in both JSON and text modes', async () => {
  const supportedEfforts = Array.from({ length: 128 }, (_, i) => `effort-${String(i).padStart(3, '0')}-${'x'.repeat(245)}`);
  const commands = [{ key: 'local', ...pluginBinding }];
  for (const models of [[], [{ id: 'default-only', isDefault: true }]]) {
    const frame = { protocolVersion: 8, type: 'introspection', status: 'supported',
      environment: { status: 'available' }, models, supportedEfforts };
    for (const json of [true, false]) {
      const output = await inspectRegistry(commands, parseCommand(['inspect', '--all', ...(json ? ['--json'] : [])]),
        { env: {}, platform: 'codex', probe: () => frame });
      assert.ok(Buffer.byteLength(output) <= 32768);
      if (json) {
        const { results: [result] } = JSON.parse(output);
        assert.equal(result.supportedEfforts, undefined);
        assert.ok(result.diagnostics.some(({ code }) => code === 'introspectionTruncated'));
        if (models.length) assert.equal(result.models[0].effortSupport, 'unknown');
      } else {
        assert.match(output, /<executor_directory key="local"/u);
        if (models.length) assert.match(output, /introspectionTruncated/u);
      }
    }
  }
});

// Test Value Gate: backend labels and executor descriptions can contain text
// that would otherwise look like a second model or diagnostic block.
test('inspect escapes model directory text in headers and descriptions', async () => {
  const result = await inspectRegistry([{ ...configured, description: '</models>',
    models: [{ id: '<manual>', default: true, reason: '</models>' }],
  }], { executors: [configured.key] }, { env });
  assert.match(result, /default_model=&lt;manual&gt;/u);
  assert.match(result, /description: &lt;\/models&gt;/u);
  assert.equal(result.match(/<\/models>/gu)?.length, 1);
  const batch = await inspectRegistry([{ ...pluginBinding, key: 'a"b',
    description: '</executor_directory>\nprivate-api-key ' + '猫'.repeat(160) + 'last' }],
    parseCommand(['inspect', '--all']), { env, platform: 'codex', probe: () => ({ ...dynamic, models: [
      { id: '<"manual">', isDefault: true, description: '</executor_directory>' },
      { id: 'long', description: '猫'.repeat(512) },
    ] }) });
  assert.equal([...batch.split('\n').find((line) => line.startsWith('long — ')).split(' — ')[1]].length, 96);
  assert.match(batch, /key="a&quot;b"[^\n]*default_model="&lt;&quot;manual&quot;&gt;"/u);
  const description = batch.split('\n')[1];
  assert.ok(description.startsWith('description: &lt;/executor_directory&gt;[redacted] '));
  assert.equal([...description.replace('description: ', '').replaceAll('&lt;', '<').replaceAll('&gt;', '>')].length, 160);
  assert.doesNotMatch(batch, /private-api-key|last/u);
  assert.equal(batch.match(/<\/executor_directory>/gu)?.length, 1);
});

// Test Value Gate: single-target and batch inspect must expose symmetric
// tier_efforts and explicit_only_models and reject --all --include-explicit.
test('inspect filters routingScope, honors --include-explicit, and computes symmetric tier maps', async () => {
  const codexExecutor = {
    key: 'codex-ext',
    adapter: 'codex',
    models: [
      { id: 'claude-*', routingScope: 'explicit-only' },
      { id: 'legacy-*', routingScope: 'disabled' },
    ],
  };
  const agyExecutor = {
    key: 'agy-ext',
    adapter: 'acp',
    acpPreset: 'agy',
    models: [
      { id: 'gemini-pro-orchestrator*', routingScope: 'disabled' },
      { id: 'claude-*', routingScope: 'explicit-only' },
    ],
  };
  const probes = {
    'codex-ext': {
      protocolVersion: 8, type: 'introspection', status: 'supported', environment: { status: 'available' },
      models: [
        { id: 'gpt-5-mini', efforts: ['low', 'medium'], description: 'fast helper' },
        { id: 'gpt-5.4', efforts: ['low', 'medium', 'high', 'xhigh'], isDefault: true },
        { id: 'claude-sonnet', efforts: ['medium', 'high'] },
        { id: 'legacy-1', efforts: ['low'] },
      ],
    },
    'agy-ext': {
      protocolVersion: 8, type: 'introspection', status: 'supported', environment: { status: 'available' },
      models: [
        { id: 'gemini-pro-orchestrator', displayName: 'Gemini Pro Orchestrator', efforts: [] },
        { id: 'gemini-4-carbon', displayName: 'Gemini 4 Carbon', efforts: ['low', 'medium', 'high'] },
        { id: 'claude-opus-thinking', displayName: 'Claude Opus', efforts: [] },
      ],
    },
  };
  const options = { env: {}, platform: 'codex', budgetProfile: 'balanced', probe: (target) => probes[target.key],
    modelProfiles: [{ id: 'gpt-5-mini', tiers: ['fast'] }] };

  assert.throws(() => parseCommand(['inspect', '--all', '--include-explicit']), { code: 'argumentsInvalid' });
  assert.throws(() => parseCommand(['inspect', '--include-explicit']), { code: 'argumentsInvalid' });

  const codexSingle = await inspectRegistry([codexExecutor, agyExecutor], parseCommand(['inspect', '--executor', 'codex-ext']), options);
  assert.match(codexSingle, /gpt-5-mini \[tiers=fast\] \[efforts=low,medium\] \[tier_efforts=fast:low,standard:medium,strong:medium,frontier:medium\]/u);
  assert.match(codexSingle, /gpt-5\.4 \[default\] \[efforts=low,medium,high,xhigh\] \[tier_efforts=fast:low,standard:medium,strong:high,frontier:xhigh\]/u);
  assert.doesNotMatch(codexSingle, /legacy-1/u);
  assert.match(codexSingle, /\nexplicit_only_models: claude-sonnet\n?$/u);

  const codexWithExplicit = await inspectRegistry([codexExecutor, agyExecutor], parseCommand(['inspect', '--executor', 'codex-ext', '--include-explicit']), options);
  assert.match(codexWithExplicit, /claude-sonnet \[scope=explicit-only\] \[efforts=medium,high\]/u);
  assert.doesNotMatch(codexWithExplicit, /explicit_only_models:/u);

  const agySingle = await inspectRegistry([codexExecutor, agyExecutor], parseCommand(['inspect', '--executor', 'agy-ext']), options);
  assert.doesNotMatch(agySingle, /gemini-pro-orchestrator/u);
  assert.match(agySingle, /gemini-4-carbon \[efforts=low,medium,high\] \[tier_efforts=fast:low,standard:medium,strong:high,frontier:high\]/u);
  assert.match(agySingle, /\nexplicit_only_models: claude-opus-thinking\n?$/u);

  const batch = await inspectRegistry([codexExecutor, agyExecutor], parseCommand(['inspect', '--all']), options);
  assert.match(batch, /gpt-5\.4 \[default\] \[efforts=low,medium,high,xhigh\] \[tier_efforts=fast:low,standard:medium,strong:high,frontier:xhigh\]/u);
  assert.match(batch, /gemini-4-carbon \[efforts=low,medium,high\] \[tier_efforts=fast:low,standard:medium,strong:high,frontier:high\]/u);
  assert.match(batch, /explicit_only_models: claude-sonnet/u);
  assert.match(batch, /explicit_only_models: claude-opus-thinking/u);

  const economySingle = await inspectRegistry([codexExecutor], parseCommand(['inspect', '--executor', 'codex-ext']), { ...options, budgetProfile: 'economy' });
  assert.match(economySingle, /gpt-5\.4 \[default\] \[efforts=low,medium,high,xhigh\] \[tier_efforts=fast:low,standard:low,strong:medium,frontier:high\]/u);

  const emptyOverride = await introspectExecutor({ key: 'empty-ov', adapter: 'codex', modelsPolicy: 'override', models: [] }, { env: {}, probe: assert.fail });
  assert.equal(emptyOverride.source, 'unavailable');
  assert.ok(emptyOverride.diagnostics.some((d) => d.code === 'introspectionOverrideWhitelistEmpty' && d.severity === 'warning'));

  const wildcardDefault = await introspectExecutor({
    key: 'wild-def', adapter: 'codex', models: [{ id: 'gpt-*', default: true }],
  }, { env: {}, probe: () => probes['codex-ext'] });
  assert.ok(wildcardDefault.diagnostics.some((d) => d.code === 'introspectionWildcardDefaultUnsupported' && d.severity === 'warning'));

  const manyModels = Array.from({ length: 120 }, (_, index) => ({
    id: `gemini-model-${index}`, description: 'x'.repeat(300), efforts: ['low', 'high'], isDefault: index === 0,
  }));
  const directory = await inspectRegistry([agyExecutor], parseCommand(['inspect', '--executor', 'agy-ext', '--json']), {
    ...options, probe: () => ({ ...probes['agy-ext'], models: manyModels }),
  });
  assert.ok(Buffer.byteLength(directory) <= 32 * 1024);
  const parsed = JSON.parse(directory);
  assert.ok(parsed.models.length > 5 && parsed.models.length < 120);
  assert.equal(parsed.defaultModel, 'gemini-model-0');
  assert.ok(parsed.models.every(({ efforts }) => efforts.join(',') === 'low,high'));
});

// Test Value Gate: transient cold-start or remote catalog timeouts during
// read-only inspect must automatically retry once instead of immediately
// marking the executor unavailable.
test('inspect retries once after a probe timeout and recovers when the retry succeeds', async () => {
  const executor = { key: 'local', ...pluginBinding };
  const timeoutOutcomes = [
    () => { throw Object.assign(new Error('deadline'), { code: 'introspectionTimeout' }); },
    () => ({ ...dynamic, environment: { status: 'unavailable', code: 'introspectionTimeout' }, diagnostics: [{ code: 'introspectionTimeout', message: 'timed out' }] }),
    () => ({ ...dynamic, status: 'unsupported', environment: { status: 'unavailable', code: 'backendTimeout' } }),
  ];
  for (const failFirst of timeoutOutcomes) {
    let attempts = 0;
    const probe = () => (++attempts === 1 ? failFirst() : dynamic);
    const result = JSON.parse(await inspectRegistry([executor], parseCommand(['inspect', '--executor', 'local', '--json']), {
      env: {}, platform: 'codex', probe,
    }));
    assert.equal(attempts, 2);
    assert.equal(result.environment, 'available');
    assert.equal(result.source, 'dynamic');
    assert.deepEqual(result.models.map(({ id }) => id), ['first', 'second']);
    assert.deepEqual(result.diagnostics, []);
  }
});

// Test Value Gate: persistent probe timeouts must stop after a single retry
// and surface actionable recovery guidance rather than a generic error.
test('inspect caps timeout retries at one and reports actionable recovery advice', async () => {
  const executor = { key: 'local', ...pluginBinding };
  const cases = [
    ['introspectionTimeout', () => { throw Object.assign(new Error('deadline'), { code: 'introspectionTimeout' }); }, null],
    ['backendTimeout', () => ({ ...dynamic, status: 'unsupported', environment: { status: 'unavailable', code: 'backendTimeout' } }), null],
    ['backendTimeout', () => ({
      ...dynamic, status: 'unsupported', environment: { status: 'unavailable', code: 'backendTimeout' },
      diagnostics: [{ code: 'backendTimeout', message: 'Timed out.' }],
    }), /Timed out\./u],
  ];
  for (const [expectedCode, failTimeout, expectedAdapterReason] of cases) {
    let attempts = 0;
    const result = JSON.parse(await inspectRegistry([executor], parseCommand(['inspect', '--executor', 'local', '--json']), {
      env: {}, platform: 'codex', probe: () => { attempts++; return failTimeout(); },
    }));
    assert.equal(attempts, 2);
    assert.equal(result.environment, 'unavailable');
    assert.equal(result.source, 'unavailable');
    assert.equal(result.diagnostics[0].code, expectedCode);
    if (expectedAdapterReason) assert.match(result.diagnostics[0].message, expectedAdapterReason);
    assert.match(result.diagnostics[0].message, /retry inspect/iu);
    assert.match(result.diagnostics[0].message, /omit --model/iu);
  }
});

// Test Value Gate: only timeout failures with remaining budget and an active
// caller signal may retry; deterministic errors and cancellations must not.
test('inspect does not retry non-timeout failures, aborted signals, or exhausted budgets', async () => {
  const executor = { key: 'local', ...pluginBinding };
  const nonTimeouts = [
    () => { throw new Error('auth failed'); },
    () => ({ ...dynamic, environment: { status: 'unavailable', code: 'notInstalled' } }),
    () => ({ ...dynamic, status: 'unsupported' }),
    () => undefined,
  ];
  for (const failOnce of nonTimeouts) {
    let attempts = 0;
    await introspectExecutor(executor, { env: {}, probe: () => { attempts++; return failOnce(); } });
    assert.equal(attempts, 1);
  }

  const controller = new AbortController();
  let abortedAttempts = 0;
  const aborted = await introspectExecutor(executor, {
    env: {}, signal: controller.signal,
    probe: () => {
      abortedAttempts++;
      controller.abort();
      throw Object.assign(new Error('aborted'), { code: 'introspectionTimeout' });
    },
  });
  assert.equal(abortedAttempts, 1);
  assert.equal(aborted.environment, 'unavailable');
  assert.equal(aborted.diagnostics[0].code, 'introspectionTimeout');

  let tightBudgetAttempts = 0;
  const tight = await introspectExecutor(executor, {
    env: {}, timeoutMs: 80, attemptTimeoutMs: 80,
    probe: (_executor, _workspace, _childEnv, _hostEnv, { signal }) => new Promise((_resolve, reject) => {
      tightBudgetAttempts++;
      // Model an active probe handle: AbortSignal.timeout() is unref'd and does
      // not keep Node 22's test event loop alive on its own.
      const pendingWork = setTimeout(() => {}, 60_000);
      const onAbort = () => {
        clearTimeout(pendingWork);
        reject(Object.assign(new Error('deadline'), { code: 'introspectionTimeout' }));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }),
  });
  assert.equal(tightBudgetAttempts, 1);
  assert.equal(tight.environment, 'unavailable');
  assert.equal(tight.diagnostics[0].code, 'introspectionTimeout');
});

// Test Value Gate: a real adapter subprocess that hangs past the per-attempt
// probe deadline is terminated and recovered by the automatic second attempt.
test('a real plugin adapter that times out on attempt 1 recovers on automatic retry', { timeout: 10_000 }, async (t) => {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-introspect-retry-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const counterFile = path.join(workspace, 'attempts.txt');
  const entrypoint = path.join(workspace, 'adapter.mjs');
  await writeFile(entrypoint, `import { readFileSync, writeFileSync } from 'node:fs';
    const counterFile = ${JSON.stringify(counterFile)};
    let count = 0;
    try { count = Number(readFileSync(counterFile, 'utf8')); } catch {}
    count++;
    writeFileSync(counterFile, String(count));
    const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
    if (count === 1) {
      setInterval(() => {}, 1000);
    } else {
      console.log(JSON.stringify(${JSON.stringify(dynamic)}));
    }`);
  const { host } = await fixtureCommandHost(workspace, { entrypoint });
  const executor = { key: 'local', ...pluginBinding };
  const output = await inspectRegistry([executor], parseCommand(['inspect', '--executor', 'local', '--json']), {
    workspace, commandHost: host, env: process.env, platform: 'codex', attemptTimeoutMs: 1200, timeoutMs: 6000,
  });
  const result = JSON.parse(output);
  assert.equal(await readFile(counterFile, 'utf8'), '2');
  assert.equal(result.environment, 'available');
  assert.equal(result.source, 'dynamic');
  assert.deepEqual(result.models.map(({ id }) => id), ['first', 'second']);
  assert.deepEqual(result.diagnostics, []);
});

// Test Value Gate: plugin binding lookup (`aw command show`) during inspect
// must honor the per-attempt probe signal instead of turning a slow lookup
// into a non-retryable managedCommandUnavailable error.
test('a slow plugin binding lookup honors the probe deadline and retries on timeout', { timeout: 10_000 }, async (t) => {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-introspect-show-retry-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const showCountFile = path.join(workspace, 'show-attempts.txt');
  const entrypoint = path.join(workspace, 'adapter.mjs');
  await writeFile(entrypoint, `const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
    console.log(JSON.stringify(${JSON.stringify(dynamic)}));`);
  const { host } = await fixtureCommandHost(workspace, { entrypoint });
  const slowCli = path.join(workspace, 'slow-aw-cli.mjs');
  const fixtureCliUrl = pathToFileURL(host.cliEntry).href;
  await writeFile(slowCli, `import { readFileSync, writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'command' && args[1] === 'show') {
      const counter = ${JSON.stringify(showCountFile)};
      let count = 0;
      try { count = Number(readFileSync(counter, 'utf8')); } catch {}
      count++;
      writeFileSync(counter, String(count));
      if (count === 1) {
        setInterval(() => {}, 1000);
      } else {
        await import(${JSON.stringify(fixtureCliUrl)});
      }
    } else {
      await import(${JSON.stringify(fixtureCliUrl)});
    }`);
  const slowHost = { ...host, cliEntry: slowCli };
  const executor = { key: 'local', ...pluginBinding };
  const output = await inspectRegistry([executor], parseCommand(['inspect', '--executor', 'local', '--json']), {
    workspace, commandHost: slowHost, env: process.env, platform: 'codex', attemptTimeoutMs: 1200, timeoutMs: 6000,
  });
  const result = JSON.parse(output);
  assert.equal(await readFile(showCountFile, 'utf8'), '2');
  assert.equal(result.environment, 'available');
  assert.equal(result.source, 'dynamic');
  assert.deepEqual(result.models.map(({ id }) => id), ['first', 'second']);
  assert.deepEqual(result.diagnostics, []);
});

// Test Value Gate: plugin binding lookup (`aw command show`) during inspect
// must honor the upstream probe signal instead of aborting at the standalone
// managed-host fallback cap, while standalone lookups without an upstream
// signal must still abort at that cap.
test('plugin binding lookup bypasses the standalone fallback cap with an inspect signal and aborts without one', { timeout: 15_000 }, async (t) => {
  assert.equal(DEFAULT_COMMAND_METADATA_TIMEOUT_MS, 10_000);
  const legacyFallbackCapMs = 300;
  const showDelayMs = 800;
  const probeBudgetMs = 4000;
  assert.ok(legacyFallbackCapMs < showDelayMs && showDelayMs < probeBudgetMs);
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-introspect-show-cap-'));
  t.after(() => rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const entrypoint = path.join(workspace, 'adapter.mjs');
  await writeFile(entrypoint, `const chunks = []; for await (const chunk of process.stdin) chunks.push(chunk);
    console.log(JSON.stringify(${JSON.stringify(dynamic)}));`);
  const { host } = await fixtureCommandHost(workspace, { entrypoint });
  const completedMarker = path.join(workspace, 'show-completed.txt');
  const slowCli = path.join(workspace, 'slow-aw-cli.mjs');
  const fixtureCliUrl = pathToFileURL(host.cliEntry).href;
  await writeFile(slowCli, `import { writeFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'command' && args[1] === 'show') {
      await new Promise((resolve) => setTimeout(resolve, ${showDelayMs}));
      writeFileSync(${JSON.stringify(completedMarker)}, 'done');
    }
    await import(${JSON.stringify(fixtureCliUrl)});`);
  const slowHost = { ...host, cliEntry: slowCli };

  // Without an upstream signal, managedLaunch enforces its standalone fallback cap.
  await assert.rejects(
    managedLaunch(slowHost, pluginBinding.plugin, process.env, workspace, pluginBinding.subcommand, {
      fallbackTimeoutMs: 2_147_483_648,
    }),
    RangeError,
  );
  await assert.rejects(
    managedLaunch(slowHost, pluginBinding.plugin, process.env, workspace, pluginBinding.subcommand, {
      fallbackTimeoutMs: legacyFallbackCapMs,
    }),
    { code: 'managedCommandUnavailable' },
  );
  await assert.rejects(stat(completedMarker), { code: 'ENOENT' });

  // With an upstream signal from inspectRegistry, the lookup succeeds past legacyFallbackCapMs within probeBudgetMs.
  const executor = { key: 'local', ...pluginBinding };
  const output = await inspectRegistry([executor], parseCommand(['inspect', '--executor', 'local', '--json']), {
    workspace,
    commandHost: slowHost,
    env: process.env,
    platform: 'codex',
    attemptTimeoutMs: probeBudgetMs,
    timeoutMs: probeBudgetMs * 2,
    managedHostFallbackTimeoutMs: legacyFallbackCapMs,
  });
  const result = JSON.parse(output);
  assert.equal(await readFile(completedMarker, 'utf8'), 'done');
  assert.equal(result.environment, 'available');
  assert.equal(result.source, 'dynamic');
  assert.deepEqual(result.models.map(({ id }) => id), ['first', 'second']);
  assert.deepEqual(result.diagnostics, []);
});

test('inspect text disambiguates literal single-token none/unknown efforts from unsupported or unknown sentinels', async () => {
  const executor = { key: 'disambig', ...pluginBinding };
  const probe = async () => ({
    ...dynamic,
    models: [
      { id: 'opt-out', efforts: [] },
      { id: 'lit-none', efforts: ['none'] },
      { id: 'lit-unknown', efforts: ['unknown'] },
      { id: 'multi-none', efforts: ['none', 'low'] },
    ],
  });
  const text = await inspectRegistry([executor], parseCommand(['inspect', '--executor', 'disambig']), {
    env: {}, platform: 'codex', probe,
  });
  assert.match(text, /^opt-out \[efforts=none\]$/m);
  assert.match(text, /^lit-none \[efforts="none"\] \[tier_efforts=fast:none,standard:none,strong:none,frontier:none\]$/m);
  assert.match(text, /^lit-unknown \[efforts="unknown"\] \[tier_efforts=fast:unknown,standard:unknown,strong:unknown,frontier:unknown\]$/m);
  assert.match(text, /^multi-none \[efforts=none,low\]/m);

  // Hoisted common header also quotes single-token literal "none" to keep header unambiguous.
  const hoisted = await inspectRegistry([executor], parseCommand(['inspect', '--executor', 'disambig']), {
    env: {}, platform: 'codex', probe: async () => ({
      ...dynamic,
      models: [
        { id: 'shared-a', efforts: ['none'] },
        { id: 'shared-b', efforts: ['none'] },
      ],
    }),
  });
  assert.match(hoisted, /^efforts: "none"$/m);
  assert.match(hoisted, /^tier_efforts: fast:none,standard:none,strong:none,frontier:none$/m);
});
