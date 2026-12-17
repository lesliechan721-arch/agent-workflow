import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import test from 'node:test';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { fixtureCommandHost, pluginBinding, contractId } from './fixtures/managed-adapter.mjs';
import { suggest } from './config-suggestions.mjs';

const request = { schemaVersion: 2, kind: 'scalar', provider: 'executor-models', profile: 'generic', platform: 'generic',
  dependencyValues: {}, providerConfigValues: {}, cwd: process.cwd() };
const boundRequest = { ...request, provider: 'executor-effort' };
const effortRequest = { ...request, kind: 'set', provider: 'executor-efforts' };
const objectRequest = { ...request, kind: 'object', provider: 'executor-model-profile', targets: ['model', 'minEffort', 'maxEffort'] };
const frame = (models, extra) => ({ protocolVersion: 8, type: 'introspection', status: 'supported',
  environment: { status: 'available' }, models, ...extra });
const native = (platform, overrides = {}) => ({ ...objectRequest, profile: platform, platform, ...overrides });

// Resolve the observable two-level patches and recommendation marks; a
// single probe must supply every canonical hint for the caller's shared cache.
function recommendations(response) {
  const rows = response.items.flatMap((parent) => parent.children ? parent.children.items.map((child) => ({
    ...child, set: { ...parent.set, ...child.set }, unset: [...(parent.unset ?? []), ...(child.unset ?? [])],
  })) : [parent]);
  const result = {};
  for (const row of rows) {
    for (const hint of row.recommendedHints ?? []) {
      assert.ok(!Object.hasOwn(result, hint), 'Each hint recommends exactly one leaf');
      assert.equal(row.set?.minEffort, row.set?.maxEffort);
      result[hint] = [row.set?.model, row.set?.minEffort];
    }
  }
  return result;
}

test('native directory probes are limited to supported host profiles while generic still allows external executor probes', async () => {
  for (const profile of ['common', 'generic']) {
    assert.equal((await suggest({ ...request, profile, platform: profile }, { probe: assert.fail })).status, 'no-probe');
  }
  const genericExternal = await suggest({
    ...request,
    profile: 'generic',
    platform: 'generic',
    dependencyValues: { executor: 'ext-codex' },
    providerConfigValues: { subagentCommands: [{ key: 'ext-codex', adapter: 'codex' }] },
  }, {
    env: {},
    probe: (executor) => {
      assert.equal(executor.key, 'ext-codex');
      assert.equal(executor.adapter, 'codex');
      return frame([{ id: 'gpt-generic-ext', efforts: ['medium', 'high'], defaultEffort: 'medium', isDefault: true }]);
    },
  });
  assert.equal(genericExternal.status, 'ok');
  assert.deepEqual(genericExternal.items.map((item) => item.value), ['gpt-generic-ext']);
  for (const [platform, adapter] of [['codex', 'codex'], ['claude', 'claude-code'], ['antigravity', 'antigravity'],
    ...['opencode', 'pi', 'copilot', 'grok'].map((platform) => [platform, platform])]) {
    const result = await suggest({ ...request, profile: platform, platform }, { env: {}, probe: (e) => {
      assert.equal(e.adapter, adapter);
      return { protocolVersion: 8, type: 'introspection', status: 'supported', environment: { status: 'available' }, models: [{ id: 'sample' }] };
    } });
    assert.deepEqual(result.items.map((m) => m.value), ['sample']);
  }
});

test('native model suggestions keep valid overlay rows but do not let incomplete or invalid drafts block the live directory', async () => {
  const options = { env: {}, probe: () => frame([{ id: 'dynamic' }, { id: 'overlay', description: 'from backend' }]) };
  const draft = { ...request, profile: 'codex', platform: 'codex', fieldPath: ['native', 'models', 0, 'id'], providerConfigValues: { native: { models: [{}] } } };
  const first = await suggest(draft, options);
  assert.equal(first.status, 'ok');
  assert.deepEqual(first.items.map(({ value, source }) => [value, source]), [['dynamic', 'dynamic'], ['overlay', 'dynamic']]);
  const result = await suggest({ ...draft, providerConfigValues: { native: { models: [
    {}, { id: 'overlay', reason: 'local quota' }, { id: 'overlay', reason: 'duplicate' },
    { id: 'manual', default: true, efforts: ['high'], defaultEffort: 'high' }, { id: 'second-default', default: true },
    { id: ' ' }, { id: 'bad-reason', reason: 'x'.repeat(257) }, { id: 'bad-effort', efforts: ['low'], defaultEffort: 'high' },
    { id: 'bad-default', default: 'yes' }, { id: 'bad-efforts', efforts: ['high', 'high'] }, { id: 'bad-shape', other: true },
  ] } } }, options);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items.map(({ value, source }) => [value, source]), [
    ['dynamic', 'merged'], ['overlay', 'merged'], ['manual', 'configured'], ['second-default', 'configured'], ['bad-effort', 'configured'],
  ]);
  assert.match(result.items[1].description, /from backend/);
  assert.match(result.items[1].description, /local quota/);
  assert.equal(result.items[2].recommended, true);
  assert.equal(result.items[3].recommended, undefined);
  assert.deepEqual(result.diagnostics.map(({ code }) => code), ['introspectionDefaultEffortUnsupported', 'introspectionMultipleDefaultModels']);
});

test('suggestions keep explicitly profiled legacy models available alongside current models', async () => {
  const opts = { env: {}, probe: () => frame([
    { id: 'current', isDefault: true },
    { id: 'pinned', description: 'Legacy model' },
    { id: 'retired', description: 'Legacy model' },
  ]) };
  const result = await suggest({ ...request, profile: 'codex', platform: 'codex',
    providerConfigValues: { modelProfiles: [{ id: 'pinned', tiers: ['fast'] }] } }, opts);
  assert.deepEqual(result.items.map(({ value }) => value), ['current', 'pinned']);
});

test('explicit effort lookups find folded legacy models and legacy-only probes still supply choices', async () => {
  const old = { id: 'old', description: 'Previous generation', efforts: ['medium', 'high'] };
  const mixed = { env: {}, probe: () => frame([{ id: 'current' }, old], { supportedEfforts: ['low'] }) };
  for (const [input, dependency] of [[boundRequest, 'model'], [effortRequest, 'id']]) {
    const result = await suggest({ ...input, platform: 'codex', profile: 'codex', dependencyValues: { [dependency]: 'old' } }, mixed);
    assert.deepEqual(result.items.map(({ value }) => value), old.efforts);
  }
  const legacy = { env: {}, probe: () => frame([old]) };
  const models = await suggest({ ...request, platform: 'codex', profile: 'codex' }, legacy);
  assert.deepEqual(models.items.map(({ value }) => value), ['old']);
  assert.deepEqual(recommendations(await suggest(native('codex'), legacy)).standard, ['old', 'medium']);
});

test('Antigravity wildcard lookups include folded families alongside current models', async () => {
  const opts = { env: {}, probe: () => frame([{ id: 'new' },
    { id: 'old-high', description: 'Legacy' }, { id: 'old-low', description: 'Previous generation' }]) };
  for (const [input, dependency] of [[boundRequest, 'model'], [effortRequest, 'id']]) {
    const result = await suggest({ ...input, platform: 'antigravity', profile: 'antigravity',
      dependencyValues: { [dependency]: 'OLD-*' } }, opts);
    assert.equal(result.status, 'ok');
    assert.deepEqual(result.items.map(({ value }) => value), ['low', 'high']);
    assert.ok(result.items.every(({ recommended }) => Boolean(recommended) === (input.kind === 'set')));
  }
});

test('incomplete profile drafts cannot displace healthy models or earlier valid profiles', async () => {
  const opts = { env: {}, probe: () => frame([{ id: 'm', efforts: ['low', 'high'] }]) };
  const full = Array.from({ length: 64 }, (_, i) => ({ id: 'other' + i }));
  const high = { id: 'm', minEffort: 'high' };
  for (const modelProfiles of [[null], {}, 'bad', [...full, high],
    [{ ...high, tiers: 'fast' }, {}, { id: 'm', maxEffort: 'low' }, high]]) {
    const result = await suggest(native('codex', { providerConfigValues: { modelProfiles } }), opts);
    assert.equal(result.status, 'ok');
    assert.deepEqual(recommendations(result).fast, ['m', 'low']);
  }
  const drafts = [null, { id: 'm', tiers: [] }, high, { id: 'm', maxEffort: 'low' }];
  const result = await suggest(native('codex', { providerConfigValues: { modelProfiles: drafts } }), opts);
  assert.deepEqual(recommendations(result).fast, ['m', 'high']);
});

test('object recommendations respect profile floors for live, configured and fallback menus', async () => {
  const model = { id: 'sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'low' };
  const modelProfiles = [{ id: '*', minEffort: 'high' }];
  for (const platform of ['codex', 'claude', 'opencode']) {
    for (const override of [true, false]) {
      const providerConfigValues = { modelProfiles, ...(override && { native: { modelsPolicy: 'override', models: [model] } }) };
      const result = await suggest(native(platform, { providerConfigValues }), { env: {}, probe: override ? assert.fail : () => frame([model]) });
      const expected = Array(4).fill(['sonnet', 'high']);
      if (platform === 'claude' && !override) expected[0] = ['sonnet', undefined];
      assert.deepEqual(Object.values(recommendations(result)), expected);
      assert.ok(result.items[1].children.items.some((item) => item.set?.minEffort === 'low' && !item.recommendedHints));
    }
  }
  const offline = await suggest(native('claude', { providerConfigValues: { modelProfiles } }),
    { env: {}, probe: () => frame([]) });
  assert.deepEqual(recommendations(offline).standard, ['sonnet', 'high']);
});

test('bounded Claude fast keeps the baseline and quality Codex only locks ultra on explicit bounds', async () => {
  const choices = (platform, id, efforts, bounds) => suggest(native(platform, {
    providerConfigValues: { budgetProfile: 'quality', modelProfiles: [{ id, ...bounds }] },
  }), { env: {}, probe: () => frame([{ id, efforts }]) });
  const floor = { minEffort: 'medium' };
  const claude = await choices('claude', 'haiku', ['low', 'medium', 'high'], floor);
  assert.deepEqual(recommendations(claude).fast, ['haiku', undefined]);
  const baseline = claude.items[1].children.items.find((item) => item.recommendedHints?.includes('fast'));
  assert.deepEqual(baseline.unset, ['minEffort', 'maxEffort']);
  const menu = ['xhigh', 'ultra', 'medium', 'low'];
  const codex = await choices('codex', 'm', menu, floor);
  assert.deepEqual(recommendations(codex).frontier, ['m', 'xhigh']);
  assert.ok(codex.items[1].children.items.some((item) => item.set?.minEffort === 'ultra' && !item.recommendedHints));
  const onlyUltra = await choices('codex', 'm', ['low', 'ultra'], { minEffort: 'high' });
  assert.deepEqual(recommendations(onlyUltra).frontier, ['m', undefined]);
  const explicit = await choices('codex', 'm', menu, { maxEffort: 'ULTRA' });
  assert.deepEqual(recommendations(explicit).frontier, ['m', 'ultra']);
});

test('Antigravity recommendations use bounded family tiers and scalar hints do not recommend the whole menu', async () => {
  const models = ['low', 'high', 'xhigh'].map((level) => ({ id: 'gemini-a-' + level, efforts: [] }));
  const opts = { env: {}, probe: () => frame(models) };
  const providerConfigValues = { modelProfiles: [{ id: 'gemini-a-*', minEffort: 'high', maxEffort: 'high' }] };
  const stricter = await suggest(native('antigravity', { providerConfigValues: { modelProfiles: [
    { id: 'gemini-a-*', minEffort: 'high' }, { id: 'gemini-a-xhigh', minEffort: 'xhigh' },
  ] } }), opts);
  assert.deepEqual(recommendations(stricter).fast, ['gemini-a-high', undefined]);
  for (const description of ['Current', 'Legacy']) {
    const choices = await suggest(native('antigravity', { providerConfigValues }),
      { env: {}, probe: () => frame(models.map((model) => ({ ...model, description }))) });
    assert.deepEqual(Object.values(recommendations(choices)), Array(4).fill(['gemini-a-high', undefined]));
  }
  const scalar = await suggest({ ...boundRequest, platform: 'antigravity', profile: 'antigravity',
    dependencyValues: { model: 'gemini-a-*' } }, opts);
  assert.deepEqual(scalar.items.map((item) => item.value), ['low', 'high', 'xhigh']);
  assert.ok(scalar.items.every((item) => !item.recommended));
});

test('native suggestions fall back to the static model directory when the probe reports no support', async () => {
  const platform = 'opencode';
  const nativeConfig = { models: [{}, { id: 'manual', efforts: ['low', 'high'], default: true, defaultEffort: 'high' }, { id: 'unknown' }] };
  const input = { ...request, profile: platform, platform, providerConfigValues: { native: nativeConfig } };
  const opts = { env: {}, probe: () => frame([], { status: 'unsupported' }) };
  const result = await suggest(input, opts);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items.map(({ value, source }) => [value, source]), [['manual', 'configured'], ['unknown', 'configured']]);
  assert.deepEqual(result.diagnostics.map(({ code }) => code), ['introspectionUnsupported']);
  assert.equal(result.items[0].recommended, true);
  assert.deepEqual((await suggest({ ...input, kind: 'set', provider: 'executor-efforts', dependencyValues: { id: 'manual' } }, opts)).items,
    [{ value: 'low', source: 'configured', title: 'low' }, { value: 'high', source: 'configured', title: 'high', recommended: true }]);
  const profiles = await suggest({ ...input, kind: 'object', provider: 'executor-model-profile', targets: objectRequest.targets }, opts);
  assert.equal(profiles.status, 'ok');
  assert.deepEqual(recommendations(profiles), {
    fast: ['manual', 'low'], standard: ['manual', 'low'],
    strong: ['manual', 'high'], frontier: ['manual', 'high'],
  });
  for (const profile of ['common', 'generic']) {
    const result = await suggest({ ...request, profile, platform: 'codex', providerConfigValues: { native: { models: [{ id: 'manual' }] } } }, { env: {}, probe: assert.fail });
    assert.equal(result.status, 'no-probe');
  }
});

test('scalar candidate bounds and channel effort sets use their selected model and reject mismatched kinds', async () => {
  const providerConfigValues = { subagentCommands: [{
    key: 'draft', ...pluginBinding, modelsPolicy: 'override', models: [
      { id: 'other', default: true, efforts: ['low'] },
      { id: 'm', efforts: ['high', 'persistent'], defaultEffort: 'high' },
    ],
  }] };
  const opts = { env: {}, probe: assert.fail };
  const expected = [
    { value: 'high', title: 'high', source: 'configured', recommended: true },
    { value: 'persistent', title: 'persistent', source: 'configured' },
  ];
  for (const field of ['minEffort', 'maxEffort']) {
    const bound = { ...boundRequest, providerConfigValues,
      fieldPath: ['reviewPool', 'candidates', 0, field], dependencyValues: { executor: 'draft', model: 'm' } };
    assert.deepEqual((await suggest(bound, opts)).items, expected);
    assert.equal((await suggest({ ...bound, kind: 'set' }, opts)).status, 'no-probe');
  }
  const channel = { ...effortRequest, providerConfigValues,
    fieldPath: ['subagentCommands', 0, 'models', 1, 'efforts'], dependencyValues: { id: 'm' } };
  assert.deepEqual((await suggest(channel, opts)).items, expected);
});

test('model and set-effort suggestions use the same unsaved executor and its static override', async () => {
  const draft = { ...request, dependencyValues: { executor: 'draft', model: 'm' }, providerConfigValues: { subagentCommands: [
    { key: 'draft', ...pluginBinding, modelsPolicy: 'override', models: [{ id: 'm', default: true, reason: 'Local', efforts: ['high'] }] },
  ] } };
  const opts = { env: {}, probe: assert.fail };
  assert.deepEqual((await suggest(draft, opts)).items, [{ value: 'm', title: 'm', description: 'Local Reasoning efforts: high.',
    source: 'configured', recommended: true }]);
  const channel = { ...draft, kind: 'set', provider: 'executor-efforts', fieldPath: ['subagentCommands', 0, 'models', 0, 'efforts'], dependencyValues: { id: 'm' } };
  assert.deepEqual((await suggest(channel, opts)).items, [{ value: 'high', title: 'high', source: 'configured' }]);
  assert.equal((await suggest({ ...draft, providerConfigValues: {} }, opts)).status, 'unavailable');
  // scalar kind for executor-efforts is rejected cleanly
  assert.equal((await suggest({ ...channel, kind: 'scalar' }, opts)).status, 'no-probe');
});

test('saveable multiple defaults warn while structurally invalid catalogs fail all suggestion providers', async () => {
  const warnedDraft = { ...request, dependencyValues: { executor: 'draft' }, providerConfigValues: { subagentCommands: [
    { key: 'draft', ...pluginBinding, modelsPolicy: 'override', models: [
      { id: 'first', default: true, efforts: ['high'] }, { id: 'second', default: true },
    ] },
  ] } };
  for (const [provider, kind, extra] of [
    ['executor-models', 'scalar', {}],
    ['executor-efforts', 'set', {}],
    ['executor-effort', 'scalar', {}],
    ['executor-model-profile', 'object', { targets: objectRequest.targets }],
  ]) {
    const result = await suggest({ ...warnedDraft, provider, kind, ...extra }, { env: {}, probe: assert.fail });
    assert.equal(result.status, 'ok');
    assert.ok(result.items.length > 0);
    assert.deepEqual(result.diagnostics.map(({ code }) => code), ['introspectionMultipleDefaultModels']);
  }
  const invalidDraft = { ...request, dependencyValues: { executor: 'draft' }, providerConfigValues: { subagentCommands: [
    { key: 'draft', ...pluginBinding, modelsPolicy: 'override', models: [
      { id: 'dup' }, { id: 'dup' },
    ] },
  ] } };
  for (const [provider, kind, extra] of [
    ['executor-models', 'scalar', {}],
    ['executor-efforts', 'set', {}],
    ['executor-effort', 'scalar', {}],
    ['executor-model-profile', 'object', { targets: objectRequest.targets }],
  ]) {
    const result = await suggest({ ...invalidDraft, provider, kind, ...extra }, { env: {}, probe: assert.fail });
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.items, []);
    assert.equal(result.diagnostics[0].code, 'executorInvalid');
  }
});

test('the script honors longer AW deadlines and reserves time for its response', async (t) => {
  t.mock.method(Date, 'now', () => 1000);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const probe = () => ({
    protocolVersion: 8, type: 'introspection', status: 'supported', environment: { status: 'available' },
    models: [{ id: 'sample' }],
  });
  const nativeReq = { ...request, platform: 'codex', profile: 'codex' };
  for (const [deadlineAt, expectedBudget] of [[undefined, 14700], [16000, 14700], [100000, 29700]]) {
    const result = await suggest({ ...nativeReq, deadlineAt }, { env: {}, probe });
    assert.equal(result.status, 'ok');
    assert.deepEqual(timeout.mock.calls.at(-1).arguments, [expectedBudget]);
  }
  const expired = await suggest({ ...nativeReq, deadlineAt: 1300 }, { env: {}, probe: assert.fail });
  assert.equal(expired.status, 'unavailable');
  assert.equal(expired.diagnostics[0].code, 'introspectionTimeout');
});

// Test Value Gate: a model catalog may be empty while the backend can still
// verify which effort levels a manually entered model supports.
test('effort suggestions use the general menu when the model catalog is empty', async () => {
  const options = { env: {}, probe: () => ({
    protocolVersion: 8, type: 'introspection', status: 'supported', environment: { status: 'available' },
    models: [], supportedEfforts: ['low', 'high'], defaultEffort: 'high',
  }) };
  const nativeReq = { ...request, profile: 'codex', platform: 'codex', dependencyValues: { id: 'manual' } };
  assert.equal((await suggest(nativeReq, options)).status, 'no-probe');
  assert.deepEqual((await suggest({ ...nativeReq, kind: 'set', provider: 'executor-efforts' }, options)).items, [
    { value: 'low', title: 'low', source: 'dynamic' },
    { value: 'high', title: 'high', source: 'dynamic', recommended: true },
  ]);
});

// Test Value Gate: a real adapter can hold stdout open past the provider's
// budget. The selected static options must return while AW can still receive them.
test('a hanging plugin probe returns static suggestions before the outer deadline', { timeout: 5000 }, async (t) => {
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-suggestion-deadline-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const entrypoint = path.join(cwd, 'adapter.mjs');
  const started = path.join(cwd, 'started');
  await writeFile(entrypoint, `import { writeFileSync } from 'node:fs';
    writeFileSync('started', 'ready');
    setInterval(() => {}, 1000);
  `);
  const { host } = await fixtureCommandHost(cwd, { entrypoint });
  const deadlineAt = Date.now() + 1200;
  const result = await suggest({
    ...request, cwd, deadlineAt, commandHost: host, dependencyValues: { executor: 'local' }, providerConfigValues: { subagentCommands: [
      { key: 'local', ...pluginBinding, models: [{ id: 'manual' }] },
    ] },
  }, { env: process.env });
  assert.ok(Date.now() < deadlineAt);
  assert.equal(await readFile(started, 'utf8'), 'ready');
  assert.deepEqual(result.items, [{ value: 'manual', title: 'manual', source: 'configured', description: 'Reasoning effort support unknown.' }]);
  assert.equal(result.diagnostics[0].code, 'introspectionTimeout');
});

// Test Value Gate: config suggestions must stay single-attempt even when a
// backend reports timeout immediately while ample deadline budget remains.
test('config suggestions do not retry an immediate backendTimeout even with ample remaining budget', async () => {
  let attempts = 0;
  const result = await suggest({
    ...request,
    deadlineAt: Date.now() + 5000,
    dependencyValues: { executor: 'local' },
    providerConfigValues: { subagentCommands: [{ key: 'local', ...pluginBinding, models: [{ id: 'manual' }] }] },
  }, {
    env: {},
    probe: () => {
      attempts++;
      return {
        protocolVersion: 8, type: 'introspection', status: 'unsupported',
        environment: { status: 'unavailable', code: 'backendTimeout' },
      };
    },
  });
  assert.equal(attempts, 1);
  assert.equal(result.status, 'ok');
  assert.equal(result.items[0].value, 'manual');
  assert.equal(result.diagnostics[0].code, 'backendTimeout');
});

// Test Value Gate: an executable can pass path validation and still fail to
// spawn. The suggestion script must return its JSON receipt with a usable fallback.
test('the suggestions entrypoint returns JSON after spawn fails without close', { timeout: 15_000 }, async (t) => {
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-suggestion-spawn-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  // Target a missing path in cwd instead of writing a temporary .exe so Windows
  // Defender does not scan a fresh executable while still exercising a no-PID spawn error.
  const command = path.join(cwd, 'missing-probe');
  const { host } = await fixtureCommandHost(cwd);
  const bootstrap = path.join(cwd, 'omit-close.mjs');
  // Exercise the real launch error at the boundary without relying on Node
  // and libuv always closing the pipes after a failed launch.
  await writeFile(bootstrap, `import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    const { spawn } = childProcess;
    childProcess.spawn = (command, ...args) => {
      const probing = args[0]?.[1] === 'command' && args[0]?.[2] === 'run';
      const child = spawn(probing ? ${JSON.stringify(command)} : command, ...args);
      if (probing) {
        const { emit } = child;
        child.emit = (event, ...payload) => event === 'close' ? false : emit.call(child, event, ...payload);
      }
      return child;
    };
    syncBuiltinESMExports();
  `);
  const args = ['--import', pathToFileURL(bootstrap).href, fileURLToPath(new URL('./config-suggestions.mjs', import.meta.url))];
  const stdout = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, args, { cwd, timeout: 10_000 }, (error, output) => {
      if (error) reject(error);
      else resolve(output);
    });
    child.stdin.end(JSON.stringify({
      ...request, cwd, commandHost: host, dependencyValues: { executor: 'local' }, providerConfigValues: { subagentCommands: [
        { key: 'local', ...pluginBinding, models: [{ id: 'manual' }] },
      ] },
    }));
  });
  const result = JSON.parse(stdout);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items, [{ value: 'manual', title: 'manual', source: 'configured', description: 'Reasoning effort support unknown.' }]);
  assert.deepEqual(result.diagnostics.map(({ code }) => code), ['introspectionSpawnFailed']);
  assert.ok(!stdout.includes(cwd));
});

test('Codex recommends all four canonical hints from the active generation, without auto-selecting ultra or specialist models', async () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
  const models = [
    { id: 'gpt-previous-luna', description: 'Legacy lightweight', efforts: levels, isDefault: true },
    { id: 'gpt-main', description: 'Everyday model', efforts: levels, defaultEffort: 'low' },
    { id: 'gpt-visual-pro', description: 'Most capable visual understanding and computer use', efforts: levels },
    { id: 'gpt-main-astra', description: 'Complex coding', efforts: levels },
    { id: 'gpt-new-luna', description: 'Affordable', efforts: levels },
  ];
  let probes = 0;
  const result = await suggest(native('codex', { hint: 'frontier' }), { env: {}, probe: () => { probes++; return frame(models); } });
  assert.equal(probes, 1);
  assert.equal(result.schemaVersion, 2);
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items[0], { title: '沿用宿主默认', unset: ['model', 'minEffort', 'maxEffort'] });
  assert.deepEqual(recommendations(result), {
    fast: ['gpt-new-luna', 'low'],
    standard: ['gpt-main', 'medium'],
    strong: ['gpt-main-astra', 'high'],
    frontier: ['gpt-main-astra', 'xhigh'],
  });
  const strong = result.items.find((item) => item.set?.model === 'gpt-main-astra');
  assert.deepEqual(strong.children.items[0], { title: '沿用档位预算基线', source: 'dynamic', unset: ['minEffort', 'maxEffort'] });
  assert.ok(strong.children.items.some((item) => item.set?.minEffort === 'ultra' && item.set.maxEffort === 'ultra' && !item.recommendedHints));
  assert.deepEqual(strong.children.items.filter((item) => item.recommended).map((item) => item.set), [{ minEffort: 'xhigh', maxEffort: 'xhigh' }]);
  const renamed = await suggest(native('codex', { hint: 'unknown-hint' }), { env: {}, probe: () => frame([
    { id: 'renamed', description: 'Previous generation', efforts: ['ultra'], defaultEffort: 'ultra', isDefault: true },
  ]) });
  assert.deepEqual(Object.values(recommendations(renamed)), Array(4).fill(['renamed', undefined]));
  assert.equal(renamed.items[1].children.items[0].recommended, true);
});

test('Antigravity groups families with adaptive wildcard first child, excludes orchestrator, and supports family effort sets', async () => {
  const models = [
    { id: 'gemini-pro-orchestrator', displayName: 'Gemini Pro Orchestrator', efforts: [] },
    ...['high', 'low', 'xhigh', 'medium'].map((effort) => ({ id: `gemini-main-${effort}`,
      displayName: `Gemini Main (${effort === 'xhigh' ? 'XHigh' : effort[0].toUpperCase() + effort.slice(1)})`, efforts: [] })),
    ...['medium', 'low', 'high'].map((effort) => ({ id: `gemini-flash-${effort}`,
      displayName: `Gemini Flash (${effort[0].toUpperCase() + effort.slice(1)})`, efforts: [] })),
    { id: 'single-medium', displayName: 'Single (Medium)', efforts: [] },
  ];
  const opts = { env: {}, probe: () => frame(models) };
  const result = await suggest(native('antigravity'), opts);
  assert.deepEqual(recommendations(result), {
    fast: ['gemini-flash-low', undefined],
    standard: ['gemini-main-medium', undefined],
    strong: ['gemini-main-high', undefined],
    frontier: ['gemini-main-xhigh', undefined],
  });
  // gemini-pro-orchestrator is filtered by default AGY orchestrator disabled rule
  assert.deepEqual(result.items.map((item) => item.title), ['沿用宿主默认', 'Gemini Main', 'Gemini Flash', 'Single (Medium)']);
  assert.deepEqual(result.items[1].children.items[0], {
    title: '整个家族（按需自适应）',
    description: '按任务轻重在 low/medium/high/xhigh 变体间自动解析精确模型 ID。',
    source: 'dynamic',
    set: { model: 'gemini-main-*' },
    unset: ['minEffort', 'maxEffort'],
  });
  assert.deepEqual(
    result.items[1].children.items.slice(1).map((item) => [item.set.model, item.unset]),
    ['low', 'medium', 'high', 'xhigh'].map((effort) => [`gemini-main-${effort}`, ['minEffort', 'maxEffort']]),
  );
  const modelOnly = await suggest(native('antigravity', { targets: ['model'] }), opts);
  assert.deepEqual(modelOnly.items[0].unset, ['model']);
  assert.deepEqual(modelOnly.items[1].children.items[0].set, { model: 'gemini-main-*' });
  assert.ok(modelOnly.items[1].children.items.slice(1).every((item) => !item.unset && Object.keys(item.set).join() === 'model'));

  // executor-efforts (kind: set) supports AGY family wildcard modelId
  const familyEfforts = await suggest({
    ...effortRequest, profile: 'antigravity', platform: 'antigravity', dependencyValues: { id: 'gemini-main-*' },
  }, opts);
  assert.equal(familyEfforts.status, 'ok');
  assert.deepEqual(familyEfforts.items.map((item) => [item.value, item.recommended]), [
    ['low', true], ['medium', true], ['high', true], ['xhigh', true],
  ]);
});

test('external agy ACP suggestions use independent reasoning efforts and a static directory', async (t) => {
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-acp-suggestions-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const trace = path.join(cwd, 'acp.jsonl');
  const require = createRequire(import.meta.url);
  const agent = pathToFileURL(require.resolve('./fixtures/acp-agent.mjs')).href;
  await writeFile(path.join(cwd, 'acp'), `import(${JSON.stringify(agent)});`);
  const env = { ...process.env, ACP_TEST_TRACE: trace, ACP_TEST_CASE: '{"agyModels":true}' };
  const input = (req, settings = {}) => ({
    ...req, cwd, profile: 'antigravity', platform: 'antigravity',
    dependencyValues: { executor: 'agy', model: 'gemini-4-neon' },
    providerConfigValues: { subagentCommands: [{
      key: 'agy', adapter: 'acp', acpPreset: 'agy', acpCommand: process.execPath, ...settings,
    }] },
  });
  const models = await suggest(input(request), { env });
  assert.deepEqual(models.items.map(({ value }) => value), ['gemini-flash', 'gemini-4-neon']);
  const efforts = await suggest(input(boundRequest), { env });
  assert.deepEqual(efforts.items.map(({ value }) => value), ['low', 'medium', 'high', 'xhigh']);
  const staticResult = await suggest(input(request, { acpInspectMode: 'static', models: [{ id: 'local-only' }] }),
    { env: { ...env, ACP_TEST_TRACE: path.join(cwd, 'static.jsonl') } });
  assert.deepEqual(staticResult.items.map(({ value, source }) => [value, source]), [['local-only', 'configured']]);
  const levels = ['low', 'medium', 'high', 'xhigh'];
  const staticProfiles = await suggest(input(objectRequest, {
    acpInspectMode: 'static', models: [{ id: 'local-only', efforts: levels, defaultEffort: 'high' }],
  }), { env });
  assert.deepEqual(recommendations(staticProfiles), {
    fast: ['local-only', 'low'], standard: ['local-only', 'medium'],
    strong: ['local-only', 'high'], frontier: ['local-only', 'xhigh'],
  });
  await assert.rejects(readFile(path.join(cwd, 'static.jsonl')), { code: 'ENOENT' });
  const conflict = await suggest(input(request, { acpMode: 'review', permissionMode: 'auto' }), { env });
  assert.equal(conflict.status, 'unavailable');
  assert.equal(conflict.diagnostics[0].code, 'adapterArgumentConflict');
});

test('Claude recommendations use only the online alias directory and share the same offline policy across consumers', async () => {
  const models = ['opus', 'sonnet', 'haiku'].map((id) => ({ id, efforts: id === 'haiku' ? [] : ['low', 'medium', 'high', 'xhigh', 'max'] }));
  const online = { env: {}, probe: () => frame(models) };
  const result = await suggest(native('claude'), online);
  assert.ok(!result.items.some((item) => item.set?.model === 'fable'));
  assert.deepEqual(recommendations(result), {
    fast: ['haiku', undefined],
    standard: ['sonnet', 'medium'],
    strong: ['opus', 'high'],
    frontier: ['opus', 'xhigh'],
  });
  const fastSeparate = await suggest(native('claude', { hint: 'fast' }), { env: {}, probe: () => frame([
    { id: 'HAIKU', efforts: ['medium'], defaultEffort: 'medium' },
  ]) });
  assert.deepEqual(recommendations(fastSeparate).fast, ['HAIKU', undefined]);
  assert.equal(fastSeparate.items[1].children.items[0].recommended, true);
  const unavailable = { env: {}, probe: () => frame([], { environment: { status: 'unavailable', code: 'notAuthenticated' } }) };
  const offline = await suggest(native('claude'), unavailable);
  assert.equal(offline.status, 'ok');
  assert.match(offline.message, /built-in Claude model aliases/);
  assert.equal(offline.diagnostics[0].code, 'notAuthenticated');
  assert.deepEqual(offline.items.slice(1).map((item) => [item.set.model, item.source]), ['haiku', 'sonnet', 'opus', 'fable']
    .map((id) => [id, 'builtin']));
  assert.deepEqual(recommendations(offline), {
    fast: ['haiku', undefined],
    standard: ['sonnet', 'medium'],
    strong: ['opus', 'high'],
    frontier: ['fable', 'xhigh'],
  });
  assert.equal(offline.items[1].unset, undefined);
  const external = { ...objectRequest, consumer: { name: 'agent-advisor' }, dependencyValues: { executor: 'external' },
    providerConfigValues: { subagentCommands: [{ key: 'external', adapter: 'claude-code' }] } };
  assert.deepEqual(recommendations(await suggest(external, online)), recommendations(result));
  assert.deepEqual(recommendations(await suggest(external, unavailable)), recommendations(offline));
  const configured = { ...external, providerConfigValues: { subagentCommands: [
    { key: 'external', adapter: 'claude-code', models: [{ id: 'haiku', efforts: [] }, { id: 'manual' }] },
  ] } };
  const mixed = await suggest(configured, unavailable);
  assert.deepEqual(mixed.items.slice(1).map((item) => [item.set.model, item.source]), [
    ['haiku', 'configured'], ['manual', 'configured'], ['sonnet', 'builtin'], ['opus', 'builtin'], ['fable', 'builtin'],
  ]);
  assert.deepEqual(mixed.items[1].unset, ['minEffort', 'maxEffort']);
  assert.equal((await suggest(native('claude'), { env: {}, probe: () => frame([]) })).items[4].set.model, 'fable');
});

test('a Claude override limits model, effort and profile suggestions to its configured directory', async () => {
  const directory = { dependencyValues: { executor: 'external' }, providerConfigValues: { subagentCommands: [
    { key: 'external', adapter: 'claude-code', modelsPolicy: 'override', models: [
      { id: 'first' }, { id: 'sonnet', default: true, efforts: ['low', 'medium'], defaultEffort: 'medium' },
    ] },
  ] } };
  const options = { env: {}, probe: assert.fail };
  const models = await suggest({ ...request, ...directory }, options);
  assert.deepEqual(models.items.map(({ value, source }) => [value, source]), [['first', 'configured'], ['sonnet', 'configured']]);
  assert.equal(models.message, undefined);

  const profile = await suggest({ ...objectRequest, ...directory }, options);
  assert.deepEqual(profile.items.slice(1).map((item) => item.set.model), ['first', 'sonnet']);
  assert.deepEqual(recommendations(profile), {
    fast: ['sonnet', 'medium'],
    standard: ['sonnet', 'medium'],
    strong: ['sonnet', 'medium'],
    frontier: ['sonnet', 'medium'],
  });
  assert.equal(profile.message, undefined);

  const efforts = { ...boundRequest, ...directory };
  assert.deepEqual((await suggest(efforts, options)).items.map((item) => item.value), ['low', 'medium']);
  const excluded = await suggest({ ...efforts, dependencyValues: { ...directory.dependencyValues, model: 'opus' } }, options);
  assert.deepEqual(excluded.items, []);
});

test('custom profiles recommend a static default and preserve unknown effort while clearing explicitly unsupported effort', async () => {
  const req = { ...objectRequest, dependencyValues: { executor: 'custom' }, providerConfigValues: { subagentCommands: [
    { key: 'custom', ...pluginBinding, modelsPolicy: 'override', models: [
      { id: 'unknown' }, { id: 'none', efforts: [] }, { id: 'preferred', efforts: ['high'], default: true, defaultEffort: 'high' },
    ] },
  ] } };
  const result = await suggest(req, { env: {}, probe: assert.fail });
  assert.deepEqual(result.items[0], { title: '自动自省/默认', unset: ['model', 'minEffort', 'maxEffort'] });
  assert.equal(result.items[1].unset, undefined);
  assert.deepEqual(result.items[2].unset, ['minEffort', 'maxEffort']);
  assert.deepEqual(Object.values(recommendations(result)), Array(4).fill(['preferred', 'high']));
  const agy = native('antigravity', { providerConfigValues: { native: { modelsPolicy: 'override', models: [
    { id: 'gemini-orchestrator', default: true, efforts: [] }, { id: 'normal', efforts: [] },
  ] } } });
  assert.deepEqual(Object.values(recommendations(await suggest(agy, { env: {}, probe: assert.fail }))), Array(4).fill(['normal', undefined]));
});

test('set effort and scalar model suggestions distinguish unsupported, inherited, missing, failed, wildcard and scoped rules', async () => {
  const models = [
    { id: 'none', efforts: [] },
    { id: 'own', efforts: ['medium'] },
    { id: 'inherited' },
    { id: 'claude-sonnet', efforts: ['high'] },
    { id: 'claude-opus', efforts: ['high'] },
    { id: 'blocked-1', efforts: ['low'] },
  ];
  const opts = { env: {}, probe: () => frame(models, { supportedEfforts: ['high'] }) };
  const nativeRules = [
    { id: 'claude-*', routingScope: 'explicit-only' },
    { id: 'blocked-*', routingScope: 'disabled' },
  ];
  const req = { ...effortRequest, profile: 'codex', platform: 'codex', providerConfigValues: { native: { models: nativeRules } } };
  const select = (id) => ({ ...req, dependencyValues: { id } });
  assert.equal((await suggest(select('none'), opts)).status, 'not-applicable');
  assert.deepEqual((await suggest(select('own'), opts)).items.map((item) => item.value), ['medium']);
  assert.deepEqual((await suggest(select('inherited'), opts)).items.map((item) => item.value), ['high']);
  assert.equal((await suggest(select('inherited'), { env: {}, probe: () => frame(models) })).status, 'no-probe');
  assert.equal((await suggest(select('inherited'), { env: {}, probe: () => { throw new Error('fixture failure'); } })).status, 'unavailable');
  assert.equal((await suggest({ ...effortRequest, profile: 'antigravity', platform: 'antigravity' }, { env: {}, probe: assert.fail })).status, 'not-applicable');
  assert.equal((await suggest({ ...effortRequest, profile: 'claude', platform: 'claude', dependencyValues: { id: 'sonnet' } },
    { env: {}, probe: () => undefined })).items.every((item) => item.source === 'builtin'), true);

  // disabled models filtered out; explicit-only visible with tag and never recommended; wildcard suggestions in models[].id
  const modelList = await suggest({
    ...request, profile: 'codex', platform: 'codex',
    fieldPath: ['native', 'models', 0, 'id'],
    providerConfigValues: { native: { models: nativeRules } },
  }, opts);
  assert.ok(!modelList.items.some((item) => item.value === 'blocked-1'));
  const claudeItem = modelList.items.find((item) => item.value === 'claude-sonnet');
  assert.ok(claudeItem);
  assert.match(claudeItem.description, /^\[explicit-only\] /);
  assert.equal(claudeItem.recommended, undefined);
  assert.ok(modelList.items.some((item) => item.value === 'claude-*'));
  const profiles = await suggest(native('codex', { providerConfigValues: { native: { models: nativeRules } } }), opts);
  assert.ok(!profiles.items.some((item) => item.set?.model === 'blocked-1'));
  const claudeProfile = profiles.items.find((item) => item.set?.model === 'claude-sonnet');
  assert.ok(claudeProfile);
  assert.equal(claudeProfile.recommendedHints, undefined);
  assert.ok(claudeProfile.children.items.every((child) => !child.recommendedHints));
});

test('large directories remain within the item limits without discarding an eligible late recommendation', async () => {
  const models = [
    ...Array.from({ length: 127 }, (_, i) => ({ id: `model-${i}` })),
    { id: 'last', isDefault: true, efforts: Array.from({ length: 64 }, (_, i) => `effort-${i}`), defaultEffort: 'effort-63' },
  ];
  const result = await suggest(native('codex'), { env: {}, probe: () => frame(models) });
  assert.equal(result.items.length, 128);
  const model = result.items.find((item) => item.set?.model === 'last');
  assert.equal(model.children.items.length, 32);
  assert.deepEqual(Object.values(recommendations(result)), Array(4).fill(['last', 'effort-63']));
  // An executor-wide menu is compact in Adapter v8, but each object-profile
  // model expands that same menu, potentially exceeding AW's byte limit.
  const menu = Array.from({ length: 128 }, (_, i) => `effort-${i}-${'x'.repeat(230)}`);
  const expanded = await suggest(native('codex'), { env: {}, probe: () => frame(
    models.map(({ id, isDefault }) => ({ id, isDefault })), { supportedEfforts: menu, defaultEffort: menu.at(-1) }) });
  assert.ok(Buffer.byteLength(JSON.stringify(expanded)) <= 1024 * 1024);
  assert.deepEqual(Object.values(recommendations(expanded)), Array(4).fill(['last', menu.at(-1)]));
});

test('sanitizes incomplete draft rows in external subagentCommands[].models[] during draft editing', async () => {
  const res = await suggest({
    ...request,
    profile: 'codex',
    platform: 'codex',
    fieldPath: ['subagentCommands', 0, 'models', 0, 'id'],
    providerConfigValues: {
      subagentCommands: [{ key: 'ext-codex', adapter: 'codex', models: [{}] }],
    },
  }, { env: {}, probe: () => frame([{ id: 'gpt-live', isDefault: true, efforts: ['medium'] }]) });
  assert.equal(res.status, 'ok');
  assert.ok(res.items.some((item) => item.value === 'gpt-live'));
});

test('offline Claude built-in alias fallback respects disabled and explicit-only wildcard/exact rules', async () => {
  const unavailable = { env: {}, probe: () => frame([], { environment: { status: 'unavailable', code: 'commandNotFound' } }) };
  const executor = {
    key: 'claude-offline',
    adapter: 'claude-code',
    models: [
      { id: 'opus', routingScope: 'disabled' },
      { id: 'son*', routingScope: 'disabled' },
      { id: 'fable*', routingScope: 'explicit-only', reason: 'Manual only' },
    ],
  };
  const scalarRes = await suggest({
    ...request,
    profile: 'codex',
    platform: 'codex',
    fieldPath: ['subagentCommands', 0, 'models', 0, 'id'],
    providerConfigValues: { subagentCommands: [executor] },
  }, unavailable);
  assert.equal(scalarRes.status, 'ok');
  assert.ok(!scalarRes.items.some((item) => item.value === 'opus' || item.value === 'sonnet'));
  const fableScalar = scalarRes.items.find((item) => item.value === 'fable');
  assert.ok(fableScalar);
  assert.match(fableScalar.description, /\[explicit-only\]/);
  assert.match(fableScalar.description, /Manual only/);
  assert.equal(fableScalar.recommended, undefined);

  const profileRes = await suggest({
    ...objectRequest,
    profile: 'codex',
    platform: 'codex',
    hint: 'strong',
    dependencyValues: { executor: 'claude-offline' },
    providerConfigValues: { subagentCommands: [executor] },
  }, unavailable);
  assert.equal(profileRes.status, 'ok');
  assert.ok(!profileRes.items.some((item) => item.set?.model === 'opus' || item.set?.model === 'sonnet'));
  const fableProfile = profileRes.items.find((item) => item.set?.model === 'fable');
  assert.ok(fableProfile);
  assert.equal(fableProfile.recommendedHints, undefined);
  assert.ok(fableProfile.children.items.every((child) => !child.recommendedHints));
  // Only haiku remains in autoModels, so all 4 hints recommend haiku instead of disabled/explicit-only aliases
  assert.deepEqual(recommendations(profileRes), {
    fast: ['haiku', undefined],
    standard: ['haiku', undefined],
    strong: ['haiku', undefined],
    frontier: ['haiku', undefined],
  });
});

test('plugin discovery uses only contract metadata and fills a complete noncolliding binding', async (t) => {
  const cwd = await mkdtemp(path.join(await realpath(tmpdir()), 'aw-plugin-adapter-suggestions-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const cliEntry = path.join(cwd, 'host.mjs');
  const commandHost = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: cwd };
  const calls = path.join(cwd, 'calls');
  const entry = (name, extra) => ({ route: { kind: 'subcommand', name }, contract: { id: contractId, ...extra } });
  const pkg = (selector, contracts, extra) => ({ selector, availability: 'ready', requiresPlatformContext: false, contracts, ...extra });
  const packages = [
    pkg('fixture/remote-acp', [entry('grok', { defaultKey: 'grok', title: 'Grok ACP', description: 'Grok preset' }), entry('copilot')]),
    pkg('local/adapter', [entry('execute', { defaultKey: 'chosen', title: 'Local executor' })]),
    pkg('local/fallback', [{ route: { kind: 'fallback' }, contract: { id: contractId } }]),
    pkg('local/scoped', [entry('run')], { requiresPlatformContext: true }),
    pkg('local/unknown', [entry('run')], { requiresPlatformContext: null }),
    pkg('local/other-contract', [entry('run', { id: 'other.adapter.v1' })]),
    pkg('local/unavailable', [entry('run')], { availability: 'unavailable' }),
  ];
  await writeFile(cliEntry, `import assert from 'node:assert/strict';
    import { appendFileSync } from 'node:fs';
    appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.argv.slice(2)) + '\\n');
    assert.deepEqual(process.argv.slice(2), ['command', 'list', '--contract', ${JSON.stringify(contractId)}, '--json']);
    assert.equal(process.env.AW_HOME, ${JSON.stringify(cwd)});
    console.log(JSON.stringify(${JSON.stringify({ schemaVersion: 2, command: 'command.list', status: 'success', data: { packages } })}));
  `);
  const presets = { ...request, cwd, commandHost, kind: 'object', provider: 'plugin-adapter-presets',
    fieldPath: ['subagentCommands', 1], targets: ['plugin', 'subcommand', 'key', 'description'],
    providerConfigValues: { subagentCommands: [{ key: 'grok' }, { key: 'chosen' }, { key: 'remote-acp-grok' }] } };
  assert.deepEqual(await suggest({ ...presets, dependencyValues: { adapter: 'codex' } }), { schemaVersion: 2, status: 'not-applicable', items: [] });
  await assert.rejects(readFile(calls), { code: 'ENOENT' });
  const result = await suggest({ ...presets, dependencyValues: { adapter: 'plugin' } });
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.items.map(({ set }) => set), [
    { plugin: 'fixture/remote-acp', subcommand: 'grok', key: 'grok-2', description: 'Grok preset' },
    { plugin: 'fixture/remote-acp', subcommand: 'copilot', key: 'remote-acp-copilot', description: 'fixture/remote-acp / copilot' },
    { plugin: 'local/adapter', subcommand: 'execute', key: 'chosen', description: 'Local executor' },
  ]);
  const scalar = { ...request, cwd, commandHost };
  assert.deepEqual((await suggest({ ...scalar, provider: 'plugin-adapter-plugins' })).items.map(({ value }) => value),
    ['fixture/remote-acp', 'local/adapter']);
  for (const [plugin, expected] of [['fixture/remote-acp', ['grok', 'copilot']], ['local/scoped', []]]) {
    assert.deepEqual((await suggest({ ...scalar, provider: 'plugin-adapter-subcommands', dependencyValues: { plugin } }))
      .items.map(({ value }) => value), expected);
  }
  assert.equal((await readFile(calls, 'utf8')).trim().split('\n').length, 4);
});

test('external Pi suggests the same provider-qualified models as native Pi', async () => {
  const options = { env: {}, probe: () => frame([{ id: 'provider/id', isDefault: true }]) };
  const external = await suggest({ ...request, dependencyValues: { executor: 'remote' },
    providerConfigValues: { subagentCommands: [{ key: 'remote', adapter: 'pi' }] } }, options);
  const local = await suggest({ ...request, platform: 'pi', profile: 'pi' }, options);
  assert.deepEqual(external.items.map(({ value }) => value), ['provider/id']);
  assert.deepEqual(external.items, local.items);
});

test('new native platforms recommend the available budget strength for each tier', async () => {
  for (const platform of ['opencode', 'pi', 'grok', 'copilot']) {
    const model = { id: 'example', isDefault: true, efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'low' };
    const result = await suggest(native(platform), { env: {}, probe: () => frame([model]) });
    assert.deepEqual(recommendations(result), {
      fast: ['example', 'low'], standard: ['example', 'medium'], strong: ['example', 'high'], frontier: ['example', 'xhigh'],
    });
  }
});
