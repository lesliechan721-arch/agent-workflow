import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import test from 'node:test';
import { adapterDescriptor, pluginBinding, contractId, revision } from './fixtures/managed-adapter.mjs';
import { guideRuntimeScripts, readBuiltCommandAsset } from './fixtures/guide-runtime-resources.mjs';

import { prepareRun, prepareResume, prepareRecover, executionConfiguration, validateCommandHost } from '../commands/scripts/runtime/runner.mjs';
import { BUILTIN_EXECUTION_ADAPTERS, validateBackendOptions } from '../commands/scripts/runtime/contracts.mjs';
import { ADAPTERS, selectExecution } from '../commands/scripts/runtime/plan.mjs';
import { executeCommand, parseCommand } from '../commands/scripts/subagent.mjs';

const resourceRoot = path.dirname(guideRuntimeScripts(import.meta.url));
const defaultInstructions = await readBuiltCommandAsset(import.meta.url, 'task-instructions.md');
const manifest = JSON.parse(await fs.readFile(new URL('../.agents-plugin/plugin.json', import.meta.url), 'utf8'));
const subagentCommandItem = manifest.config.fields.subagentCommands.items;
const adapterCases = subagentCommandItem.variants.cases;
const declaredAdapters = Object.keys(adapterCases);
const declaredBuiltinAdapters = declaredAdapters.filter((adapter) => adapter !== 'plugin');

function sampleExecutor(adapter) {
  if (adapter === 'plugin') return pluginBinding;
  if (adapter === 'acp') return { adapter: 'acp', acpPreset: 'agy' };
  return { adapter };
}

function select(command, request = {}, env = {}) {
  return selectExecution({
    installedIdentity: { pluginName: 'agent-subagent' }, resourceRoot,
    values: { subagentCommands: [{ key: 'selected', ...command }] },
  }, { executor: 'selected', ...request }, env);
}

test('plans built-in ACP with resolved defaults and validates dedicated settings', () => {
  const plan = select({ adapter: 'acp', acpPreset: 'agy', permissionMode: 'auto' });
  assert.deepEqual(plan.acp, { preset: 'agy', command: 'agy', inspectMode: 'probe' });
  assert.equal(plan.permissionMode, 'auto');
  assert.throws(() => select({ adapter: 'acp', acpPreset: 'custom' }), { code: 'executorInvalid' });
  assert.throws(() => select({ adapter: 'acp', acpPreset: 'agy', acpMode: 'review', permissionMode: 'auto' }),
    { code: 'adapterArgumentConflict' });
  assert.throws(() => select({ adapter: 'codex', acpPreset: 'agy' }), { code: 'executorInvalid' });
  assert.throws(() => select({ adapter: 'antigravity' }), { code: 'executorInvalid' });
});

// Test Value Gate: observe the public execution plan consumed by the worker;
// omitted configuration must become explicit wire values without backend argv.
test('normalizes communication and Codex controls without changing backend args', () => {
  const defaults = select({ adapter: 'codex', args: ['--sandbox', 'workspace-write'] });
  assert.equal(defaults.communication, true);
  assert.deepEqual(defaults.codex, { cliSource: 'auto', bypassHookTrust: false });
  assert.deepEqual(defaults.executor.args, ['--sandbox', 'workspace-write']);
  for (const cliSource of ['auto', 'cli', 'app']) {
    for (const bypassHookTrust of [false, true]) {
      const plan = select({ adapter: 'codex', codexProfile: 'review',
        codexCliSource: cliSource, codexBypassHookTrust: bypassHookTrust, communication: false });
      assert.equal(plan.communication, false);
      assert.deepEqual(plan.codex, { cliSource, bypassHookTrust, profile: 'review' });
      assert.deepEqual(plan.executor.args, []);
    }
  }
  assert.deepEqual(select({ adapter: 'codex', codexBypassHookTrust: true,
    communication: false }).codex, { cliSource: 'auto', bypassHookTrust: true });
});

// Test Value Gate: a continuation must use only the new message and preserve
// its original AW choices even after the installed registry changes.
// This is request preparation, so it needs real paths but no worker or ACL run.
test('resume preparation preserves frozen choices and uses only the new message', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-resume-plan-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const installedIdentity = { sourceId: 'fixture', sourceIdentity: 'fixture-source', pluginId: 'fixture/agent-subagent',
    pluginName: 'agent-subagent', platform: 'codex', pluginVersion: '1.0.0', sourceContentDigest: 'sha256:' + 'c'.repeat(64) };
  const snapshot = { installedIdentity, resourceRoot, values: { subagentCommands: [{
    key: 'selected', adapter: 'acp', acpPreset: 'custom', acpCommand: process.execPath, acpInspectMode: 'static', acpMode: 'review',
    args: ['original-option'], envFrom: { SERVICE_DATA: 'SOURCE' },
  }] } };
  const selected = selectExecution(snapshot, { executor: 'selected', model: 'original-model', reasoningEffort: 'original-effort' });
  const request = { prompt: 'Original task.', workspace: directory, deadlineMs: 20000 };
  const configuration = executionConfiguration(await prepareRun(selected, request, { environment: { SOURCE: 'old-value' } }), request);
  snapshot.values.subagentCommands = [];
  const text = 'Only the new task.\r\n继续检查。\n';
  const prepared = await prepareResume(configuration, text, 'original-session', { runtimeSnapshot: snapshot, environment: { SOURCE: 'current-value' } });
  assert.equal(prepared.request.prompt, text);
  assert.equal(prepared.request.sessionId, 'original-session');
  assert.deepEqual(prepared.request.execution, { executor: 'selected', model: 'original-model', reasoningEffort: 'original-effort' });
  assert.deepEqual(prepared.request.args, ['original-option']);
  const acp = { preset: 'custom', command: process.execPath, inspectMode: 'static', acpMode: 'review' };
  assert.deepEqual(configuration.request.acp, acp);
  assert.deepEqual(prepared.request.acp, acp);
  const recovered = await prepareRecover(selected, { sessionId: 'original-session' },
    { workspace: directory, environment: { SOURCE: 'current-value' } });
  assert.deepEqual(recovered.request.acp, acp);
  assert.equal(prepared.environment.SERVICE_DATA, 'current-value');
  assert.equal(configuration.deadlineMs, 20000);
  assert.equal(Object.hasOwn(configuration, 'environment'), false);
  await assert.rejects(prepareResume(configuration, text, 'original-session', { runtimeSnapshot: snapshot, environment: {} }), { code: 'environmentSourceMissing' });
  await assert.rejects(prepareResume(configuration, text, 'original-session', {
    runtimeSnapshot: { ...snapshot, installedIdentity: { ...installedIdentity, sourceIdentity: 'foreign' } },
  }), { code: 'resumeExecutionChanged' });
});

// Test Value Gate: plugin.json is the single schema source of truth for adapter
// variants; built-in registries and bundled entrypoints must stay in lockstep.
test('declared plugin.json adapters match built-in runtime registries and bundled entrypoints', async () => {
  const presetAdapters = subagentCommandItem.properties.adapter.choices.presets.map((entry) => entry.value);
  assert.deepEqual([...presetAdapters].sort(), [...declaredAdapters].sort());
  assert.deepEqual([...declaredBuiltinAdapters].sort(), [...BUILTIN_EXECUTION_ADAPTERS].sort());
  assert.deepEqual(Object.keys(ADAPTERS).sort(), [...BUILTIN_EXECUTION_ADAPTERS].sort());
  for (const adapter of declaredBuiltinAdapters) {
    const plan = select(sampleExecutor(adapter));
    assert.equal(plan.command, process.execPath);
    assert.equal(plan.entrypoint, path.join(resourceRoot, 'scripts', 'adapters', ADAPTERS[adapter].entrypoint));
    await fs.access(plan.entrypoint);
  }
});

// Test Value Gate: every supported branch has a fixed installed entrypoint or
// a managed plugin binding; Codex-only options cannot leak to another backend.
test('plans all adapters with independent communication and resume choices', () => {
  for (const adapter of declaredAdapters) {
    const command = sampleExecutor(adapter);
    for (const communication of [undefined, false, true]) {
      for (const resume of [undefined, false, true]) {
        const plan = select({ ...command, ...(communication === undefined ? {} : { communication }), ...(resume === undefined ? {} : { resume }) });
        assert.equal(plan.communication, communication ?? true);
        assert.equal(plan.resume, resume ?? true);
        assert.deepEqual(plan.installedIdentity, { pluginName: 'agent-subagent' });
        assert.equal(Object.hasOwn(plan, 'codex'), adapter === 'codex');
        if (adapter !== 'plugin') assert.equal(plan.entrypoint,
          path.join(resourceRoot, 'scripts', 'adapters', ADAPTERS[adapter].entrypoint));
      }
    }
  }
});

// An explicit start may use either routing scope; invalid values must fail
// before any launch, including on the managed adapter's narrower field list.
test('accepts explicit-only executors without changing their execution selection', () => {
  for (const command of declaredAdapters.map(sampleExecutor)) {
    for (const routingScope of ['auto', 'explicit-only']) {
      const plan = select({ ...command, routingScope }, { model: 'manual' });
      assert.deepEqual(plan.execution, { executor: 'selected', model: 'manual' });
    }
    for (const routingScope of [null, '', 'automatic', true]) {
      assert.throws(() => select({ ...command, routingScope }), { code: 'executorInvalid' });
    }
  }
});

// Test Value Gate: malformed installed controls must fail before spawning a
// backend, including foreign controls that might otherwise bypass trust checks.
test('Codex service tier survives planning and wire validation only for valid Codex inputs', () => {
  const codex = { cliSource: 'auto', bypassHookTrust: false };
  for (const serviceTier of ['fast', 'ultrafast', 'flex', 'default', '🚀'.repeat(128)]) {
    const plan = select({ adapter: 'codex', codexServiceTier: serviceTier });
    assert.deepEqual(plan.codex, { ...codex, serviceTier });
    validateBackendOptions(plan);
  }
  for (const serviceTier of ['', 'a b', '\t', '\0', '\x1f', '\x7f', '\ud800', 'x'.repeat(129), false, 1, null]) {
    assert.throws(() => select({ adapter: 'codex', codexServiceTier: serviceTier }), { code: 'executorInvalid' });
    assert.throws(() => validateBackendOptions({ codex: { ...codex, serviceTier } }), { code: 'protocolInvalid' });
  }
});

test('Codex service tier rejects competing raw root assignments before execution', () => {
  for (const args of [['-c', 'service_tier=flex'], ['--config', '"service_tier"="flex"'],
    ['--config=service_tier.x=true'], ["-c'service_tier' . x=true"]]) {
    assert.throws(() => select({ adapter: 'codex', codexServiceTier: 'fast', args }), { code: 'adapterArgumentConflict' });
    assert.deepEqual(select({ adapter: 'codex', args }).executor.args, args);
  }
  const args = ['-c', 'service_tier_extra=true', '--config', '"service_tier.x"=true'];
  assert.deepEqual(select({ adapter: 'codex', codexServiceTier: 'fast', args }).executor.args, args);
});

test('rejects invalid controls and duplicate dedicated/raw Codex profiles', () => {
  const invalid = [
    ...['false', 0, null].map((communication) => ({ adapter: 'codex', communication })),
    ...['false', 0, null].map((resume) => ({ adapter: 'codex', resume })),
    ...['path', '', false, null].map((codexCliSource) => ({ adapter: 'codex', codexCliSource })),
    ...['false', 0, null].map((codexBypassHookTrust) => ({ adapter: 'codex', codexBypassHookTrust })),
    { adapter: 'acp', acpPreset: 'agy', mode: 'bundle' },
    ...['claude-code', 'acp', 'pi', 'plugin'].flatMap((adapter) =>
      ['codexProfile', 'codexServiceTier', 'codexCliSource', 'codexBypassHookTrust'].map((key) => ({
        adapter, ...(adapter === 'plugin' ? pluginBinding : {}), ...(adapter === 'acp' && { acpPreset: 'agy' }),
        [key]: key === 'codexBypassHookTrust' ? false : key === 'codexCliSource' ? 'auto' : 'review',
      }))),
  ];
  for (const command of invalid) assert.throws(() => select(command), { code: 'executorInvalid' });
  for (const args of [['--profile', 'raw'], ['--profile=raw'], ['-p', 'raw'], ['-praw']]) {
    assert.throws(() => select({ adapter: 'codex', codexProfile: 'selected', args }),
      { code: 'adapterArgumentConflict' });
    assert.deepEqual(select({ adapter: 'codex', args }).executor.args, args);
  }
});

test('Pi selects the built-in adapter and only accepts shared executor fields', () => {
  const base = { adapter: 'pi', args: ['--no-mcp'], communication: false, resume: true };
  const plan = select(base, { model: 'provider/model', reasoningEffort: 'low' });
  assert.equal(plan.entrypoint, path.join(resourceRoot, 'scripts', 'adapters', 'pi-v8.mjs'));
  assert.equal(plan.command, process.execPath);
  assert.equal(plan.permissionMode, 'default');
  assert.deepEqual(plan.executor, { key: 'selected', ...base });
  for (const extra of [...['default', 'auto', 'full-access', undefined].map((permissionMode) => ({ permissionMode })),
    { acpCommand: 'agy' }, { acpPreset: 'agy' }, { acpInspectMode: 'probe' }, { acpMode: 'review' },
    { plugin: 'fixture/adapter' }, { subcommand: 'inspect' }, { options: {} }]) {
    assert.throws(() => select({ ...base, ...extra }), { code: 'executorInvalid' });
  }
});

// Test Value Gate: installed permissions must survive into the execution plan,
// independent of communication, without adding controls to adapters that omit permissionMode.
test('normalizes permission modes for every adapter', () => {
  for (const adapter of declaredAdapters) {
    const base = sampleExecutor(adapter);
    assert.equal(select(base).permissionMode, 'default');
    const supportsPermissionMode = Object.hasOwn(adapterCases[adapter]?.properties ?? {}, 'permissionMode');
    for (const permissionMode of ['default', 'auto', 'full-access']) {
      if (!supportsPermissionMode) {
        assert.throws(() => select({ ...base, permissionMode }), { code: 'executorInvalid' });
        continue;
      }
      for (const communication of [false, true]) {
        const plan = select({ ...base, permissionMode, communication });
        assert.equal(plan.permissionMode, permissionMode);
        assert.equal(plan.communication, communication);
        assert.deepEqual(plan.executor.args, []);
      }
    }
    for (const permissionMode of ['skip', '', false, null]) {
      assert.throws(() => select({ ...base, permissionMode }), { code: 'executorInvalid' });
    }
  }
});

test('plugin plans require a two-part selector and named subcommand, with uniform protected environment fields', () => {
  assert.equal(select(pluginBinding).executor.plugin, pluginBinding.plugin);
  assert.deepEqual(select({ ...pluginBinding, args: ['', '中文\nvalue'] }).executor.args, ['', '中文\nvalue']);
  for (const plugin of ['old-id', 'other', 'Fixture/tool', 'fixture/tool/generic', 'fixture/tool/codex/extra']) {
    assert.throws(() => select({ ...pluginBinding, plugin }), { code: 'executorInvalid' });
  }
  for (const extra of [{ subcommand: undefined }, { subcommand: '' }, { subcommand: '--execute' },
    { command: process.execPath }, { entrypoint: '/tmp/entry.mjs' }, { codexProfile: 'x' }]) {
    assert.throws(() => select({ ...pluginBinding, ...extra }), { code: 'executorInvalid' });
  }
  for (const base of [pluginBinding, { adapter: 'codex' }]) {
    for (const name of ['AW_PLUGIN_FOO', 'AW_NATIVE_TOOL_CONTEXT', 'aw_native_resolver_mode', 'aw_subagent_x',
      'Aw_Command_Host', 'aw_agent_skill_eval_process_marker', 'aw_home', 'AW_CODEX_HOME', 'AW_CLAUDE_HOME']) {
      assert.throws(() => select({ ...base, env: { [name]: 'x' } }), { code: 'environmentInvalid' });
      assert.throws(() => select({ ...base, envFrom: { VALUE: name } }), { code: 'environmentInvalid' });
    }
    assert.throws(() => select({ ...base, env: { VALUE: 'x' }, envFrom: { VALUE: 'SOURCE' } }), { code: 'environmentConflict' });
  }
  for (const adapter of ['opencode', 'grok', 'copilot', 'custom', 'custom-' + 'managed']) {
    assert.throws(() => select({ adapter }), { code: 'executorInvalid' });
  }
  assert.throws(() => select({ adapter: 'codex', options: { inspectMode: 'static' } }), { code: 'executorInvalid' });
  assert.throws(() => select({ ...pluginBinding, options: { inspectMode: null } }), { code: 'executorInvalid' });
});

// Test Value Gate: the worker must invoke the same AW CLI with fixed argv,
// preserve executor args only in v8 JSON, and keep protected host data off wire.
test('managed host validation fixes nested AW argv and environment without exposing the descriptor', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-managed-guide-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const descriptor = adapterDescriptor(directory);
  const cliEntry = path.join(directory, 'aw cli 中文.mjs');
  await fs.writeFile(cliEntry, `process.stdout.write(JSON.stringify(${JSON.stringify({ schemaVersion: 2, command: 'command.show', status: 'success', data: { commands: [descriptor] }, diagnostics: [], nextActions: [] })}));`);
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: directory };
  const environment = { AW_HOME: directory, AW_COMMAND_HOST: JSON.stringify(host), AW_COMMAND_OLD: 'old', AW_PLUGIN_CONTEXT: 'temporary', AW_NATIVE_TOOL_CONTEXT: 'resolved-native-context', SOURCE: '', KEEP: 'original' };
  await assert.rejects(validateCommandHost({ AW_HOME: directory }), { code: 'managedCommandHostMissing' });
  for (const raw of ['{', '{}', JSON.stringify({ ...host, schemaVersion: 2 }), JSON.stringify({ ...host, awHome: '/different' }), JSON.stringify({ ...host, cliEntry: directory }), JSON.stringify({ ...host, nodeExecutable: directory }), JSON.stringify({ ...host, nodeExecutable: path.join(directory, 'missing-node') }), JSON.stringify({ ...host, unexpected: true })]) {
    await assert.rejects(validateCommandHost({ ...environment, AW_COMMAND_HOST: raw }), { code: 'managedCommandHostInvalid' });
  }
  // X_OK checks execution permissions on POSIX; Windows treats it as F_OK.
  if (process.platform !== 'win32') await assert.rejects(validateCommandHost({ ...environment, AW_COMMAND_HOST: JSON.stringify({ ...host, nodeExecutable: cliEntry }) }), { code: 'managedCommandHostInvalid' });
  const args = ['', '中文\nargument', '--option'];
  const plan = select({ ...pluginBinding, args, env: { KEEP: 'executor' }, envFrom: { EMPTY: 'SOURCE' } });
  const prepared = await prepareRun(plan, { prompt: ' task\n', workspace: directory }, { environment });
  assert.deepEqual(prepared.executable, { command: process.execPath, args: [cliEntry, 'command', 'run', pluginBinding.plugin, '--no-fallback', '--contract', contractId, '--revision', revision, '--', 'execute'] });
  assert.deepEqual(prepared.request.args, args); assert.equal(prepared.request.prompt, `Instructions:\n${defaultInstructions}\n\nTask:\n task\n`);
  assert.equal(prepared.environment.KEEP, 'executor'); assert.equal(prepared.environment.EMPTY, '');
  assert.equal(prepared.environment.AW_HOME, directory); assert.deepEqual(JSON.parse(prepared.environment.AW_COMMAND_HOST), host);
  assert.equal(prepared.environment.AW_NATIVE_TOOL_CONTEXT, 'resolved-native-context');
  assert.equal(prepared.environment.AW_COMMAND_OLD, undefined); assert.equal(prepared.environment.AW_PLUGIN_CONTEXT, undefined);
  assert.equal(JSON.stringify(prepared.request).includes('AW_COMMAND_HOST'), false); assert.equal(JSON.stringify(prepared.request).includes(cliEntry), false);
  await assert.rejects(prepareRun(select({ ...pluginBinding, envFrom: { EMPTY: 'MISSING' } }), { prompt: 'task', workspace: directory }, { environment }), { code: 'environmentSourceMissing' });
  await assert.rejects(prepareRun(select({ ...pluginBinding, subcommand: 'missing' }), { prompt: 'task', workspace: directory }, { environment }), { code: 'managedCommandUnavailable' });
  const task = '\ufeff  task\n\n'; await fs.writeFile(path.join(directory, 'prompt.txt'), task);
  const otherWorkspace = path.join(directory, 'workspace'); await fs.mkdir(otherWorkspace);
  const input = await prepareRun(plan, { promptFile: 'prompt.txt', workspace: otherWorkspace }, { environment, callerCwd: directory });
  assert.equal(input.request.prompt, `Instructions:\n${defaultInstructions}\n\nTask:\n${task}`); assert.equal(input.request.workspace, otherWorkspace);
});

// The Guide chooses the route from the public show response before invoking AW.
test('plugin execution requires the installed owner, revision, platformless route and exact contract', async (t) => {
  const directory = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'aw-guide-binding-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const cliEntry = path.join(directory, 'aw.mjs');
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: directory };
  const options = { environment: { AW_HOME: directory, AW_COMMAND_HOST: JSON.stringify(host) } };
  const request = { prompt: 'task', workspace: directory };
  const plan = select({ ...pluginBinding, permissionMode: 'auto', options: { inspectMode: 'static' } });
  const valid = adapterDescriptor(directory);
  const save = (descriptor) => fs.writeFile(cliEntry, `
if (JSON.stringify(process.argv.slice(2)) !== ${JSON.stringify(JSON.stringify(['command', 'show', pluginBinding.plugin, '--json']))}) process.exit(2);
console.log(JSON.stringify(${JSON.stringify({ schemaVersion: 2, command: 'command.show', status: 'success', data: { commands: [descriptor] } })}));
`);
  await save(valid);
  const prepared = await prepareRun(plan, request, options);
  assert.equal(prepared.managedLaunch.revision, revision);
  assert.equal(prepared.managedLaunch.packageId, valid.packageId);
  assert.deepEqual(prepared.managedLaunch.launch.contracts, [{ id: contractId }]);
  assert.equal(prepared.request.permissionMode, 'auto');
  assert.deepEqual(prepared.request.options, { inspectMode: 'static' });
  for (const extra of [{ availability: 'unavailable' }, { revision: '' }, { requiresPlatformContext: true },
    { requiresPlatformContext: null }, { owner: { ...valid.owner, producer: { ...valid.owner.producer, sourceId: 'other' } } },
    { routes: { subcommands: [], fallback: valid.routes.subcommands[0] } },
    { routes: { subcommands: [{ ...valid.routes.subcommands[0], contracts: [] }] } }]) {
    await save({ ...valid, ...extra });
    await assert.rejects(prepareRun(plan, request, options), { code: 'managedCommandUnavailable' });
  }
});

// Test Value Gate: unresolved family wildcards fail as exit-2 invalid input,
// disabled rules block in both merge and override while exact counter-overrides
// and explicit-only models remain launchable, and --help leaks no legacy Guide text.
test('run hard-guards unresolved wildcards and disabled rules, while allowing explicit-only and exact overrides', async () => {
  const acp = { adapter: 'acp', acpPreset: 'agy' };
  assert.throws(
    () => select(acp, { model: 'gemini-4-carbon-*' }),
    { code: 'modelPatternNotResolved' },
  );
  const wildcardCli = await executeCommand(parseCommand(['run', '--executor', 'agy', '--model', 'gemini-4-carbon-*', '--prompt', 'hi']), {
    readCommandRuntimeConfig: () => ({
      platform: 'codex',
      installedIdentity: { platform: 'codex', pluginName: 'agent-subagent' },
      resourceRoot,
      values: { subagentCommands: [{ key: 'agy', ...acp }], subagentRetentionHours: 24 },
    }),
  }).catch((error) => error);
  assert.equal(wildcardCli.code, 'modelPatternNotResolved');

  for (const modelsPolicy of ['merge', 'override']) {
    const rules = [
      { id: 'gemini-pro-orchestrator*', routingScope: 'disabled' },
      { id: 'gemini-pro-orchestrator-safe', routingScope: 'explicit-only' },
      { id: 'claude-*', routingScope: 'explicit-only' },
    ];
    assert.throws(
      () => select({ ...acp, modelsPolicy, models: rules }, { model: 'gemini-pro-orchestrator' }),
      { code: 'modelDisabled' },
    );
    const exactAllowed = select({ ...acp, modelsPolicy, models: rules }, { model: 'gemini-pro-orchestrator-safe' });
    assert.equal(exactAllowed.execution.model, 'gemini-pro-orchestrator-safe');
    const explicitAllowed = select({ ...acp, modelsPolicy, models: rules }, { model: 'claude-opus-thinking' });
    assert.equal(explicitAllowed.execution.model, 'claude-opus-thinking');
  }

  for (const argv of [['--help'], ['run', '--help'], ['inspect', '--help'], ['wait', '--help'], ['send', '--help'], ['read', '--help'], ['stop', '--help'], ['list', '--help']]) {
    const out = await executeCommand(parseCommand(argv));
    assert.equal(out.exitCode, 0);
    assert.doesNotMatch(out.text, /\bGuide\b|subagentCommands|routingMode/u, argv.join(' '));
  }
  assert.throws(() => parseCommand(['run', '--executor', 'agy', '--prompt-file', '-']), { code: 'argumentsInvalid' });
});

test('run checks resolved static effort capabilities without restricting dynamic merge menus', () => {
  const request = { model: 'Model-A', reasoningEffort: 'high' };
  const models = [{ id: 'model-*', efforts: [] }, { id: 'model-a', efforts: ['low', 'medium'] }];
  const acp = { adapter: 'acp', acpPreset: 'agy' };
  const unsupported = { code: 'reasoningEffortUnsupported' };
  for (const command of declaredAdapters.map(sampleExecutor)) {
    const merge = { ...command, models, modelsPolicy: 'merge' };
    assert.deepEqual(select(merge, request).execution, { executor: 'selected', ...request });
    assert.throws(() => select(merge, { ...request, model: 'model-b' }), { ...unsupported, message: /no independent|does not support/i });
    assert.throws(() => select({ ...merge, modelsPolicy: 'override' }, request), { ...unsupported, message: /low.*medium/ });
    assert.throws(() => select({ ...merge, modelsPolicy: 'override', models: [{ id: 'model-a', efforts: [] }] }, request), unsupported);
  }
  const fixed = { ...acp, acpInspectMode: 'static', models };
  assert.throws(() => select(fixed, request), { ...unsupported, message: /low.*medium/ });
  assert.equal(select(fixed, { ...request, reasoningEffort: 'medium' }).execution.reasoningEffort, 'medium');
  assert.equal(select(fixed, { model: 'model-b' }).execution.reasoningEffort, undefined);
  assert.equal(select(fixed, { reasoningEffort: 'high' }).execution.reasoningEffort, 'high');
  assert.equal(select(fixed, { ...request, model: 'unknown' }).execution.reasoningEffort, 'high');
  assert.throws(() => select({ adapter: 'generic', models }, request), { code: 'executorInvalid' });
});

test('omitting the model cannot bypass a universal authoritative effort ban without a possible exception', () => {
  const request = { reasoningEffort: 'high' };
  for (const [command, efforts] of [
    [{ adapter: 'codex' }, []],
    [{ adapter: 'acp', acpPreset: 'agy', acpInspectMode: 'static' }, ['low']],
  ]) {
    const run = (...rules) => select({ ...command, models: [{ id: '*', efforts }, ...rules] }, request);
    assert.throws(() => run(), { code: 'reasoningEffortUnsupported' });
    assert.throws(() => run({ id: 'blocked', routingScope: 'disabled', efforts: ['high'] }), { code: 'reasoningEffortUnsupported' });
    assert.throws(() => run({ id: 'blocked-*', routingScope: 'disabled' }, { id: 'blocked-x', efforts: ['high'] }),
      { code: 'reasoningEffortUnsupported' });
    assert.throws(() => run({ id: 'possible' }), { code: 'reasoningEffortUnsupported' });
    assert.throws(() => run({ id: 'm', default: true }), { code: 'reasoningEffortUnsupported' });
    assert.throws(() => run({ id: 'm-*', reason: 'quota' }), { code: 'reasoningEffortUnsupported' });
    assert.equal(run({ id: 'allowed', efforts: ['high'] }).execution.reasoningEffort, 'high');
    assert.equal(run({ id: 'allowed-*', efforts: ['high'] }).execution.reasoningEffort, 'high');
  }
  assert.equal(select({ adapter: 'codex', models: [{ id: '*', efforts: ['low'] }] }, request).execution.reasoningEffort, 'high');
});

test('override mode ignores wildcard effort rules symmetrically whether --model is explicit or omitted', () => {
  const request = { reasoningEffort: 'high' };
  for (const [command, models] of [
    [{ adapter: 'codex', modelsPolicy: 'override' }, [{ id: '*', efforts: ['low'] }]],
    [{ adapter: 'codex', modelsPolicy: 'override' }, [{ id: '**', efforts: [] }]],
    [{ adapter: 'codex', modelsPolicy: 'override' }, [{ id: '*', efforts: ['low'] }, { id: 'm', default: true }]],
    [{ adapter: 'acp', acpPreset: 'agy', acpInspectMode: 'static', modelsPolicy: 'override' }, [{ id: '*', efforts: ['low'] }]],
  ]) {
    const executor = { ...command, models };
    assert.equal(select(executor, request).execution.reasoningEffort, 'high');
    assert.equal(select(executor, { ...request, model: 'unlisted' }).execution.reasoningEffort, 'high');
    assert.equal(select(executor, { ...request, model: 'm' }).execution.reasoningEffort, 'high');
  }
  // Exact-model effort constraints in override mode remain enforced when that exact model is targeted.
  const withExact = {
    adapter: 'codex',
    modelsPolicy: 'override',
    models: [{ id: '*', efforts: ['low'] }, { id: 'exact-only', efforts: ['low'] }],
  };
  assert.throws(() => select(withExact, { model: 'exact-only', reasoningEffort: 'high' }), { code: 'reasoningEffortUnsupported' });
  assert.equal(select(withExact, { model: 'exact-only', reasoningEffort: 'low' }).execution.reasoningEffort, 'low');
  assert.equal(select(withExact, request).execution.reasoningEffort, 'high');
});

test('equivalent catch-all patterns inherit efforts in declaration order without becoming exceptions', () => {
  const run = (...models) => select({ adapter: 'codex', models }, { reasoningEffort: 'high' }).execution;
  const ban = { id: '**', efforts: [] };
  const allow = { id: '*', efforts: ['high'] };
  assert.throws(() => run(ban, { id: 'm', default: true }), { code: 'reasoningEffortUnsupported' });
  assert.throws(() => run(ban, allow), { code: 'reasoningEffortUnsupported' });
  assert.throws(() => run(ban, { id: 'M', efforts: [] }, { id: 'm', efforts: ['high'] }),
    { code: 'reasoningEffortUnsupported' });
  assert.throws(() => run({ id: '***', reason: 'quota' }, ban), { code: 'reasoningEffortUnsupported' });
  assert.equal(run(allow, ban).reasoningEffort, 'high');
  assert.equal(run(ban, { id: 'm', efforts: ['low'] }).reasoningEffort, 'high');
  assert.equal(run({ id: 'm-*', efforts: [] }).reasoningEffort, 'high');
  assert.throws(() => run({ ...ban, routingScope: 'disabled' }, { id: 'm-*', efforts: ['high'] }),
    { code: 'reasoningEffortUnsupported' });
});

test('omitted-model effort precheck honors multi-rule exact and wildcard exceptions over disabled wildcards', () => {
  const request = { reasoningEffort: 'high' };
  for (const [command, banEfforts] of [
    [{ adapter: 'codex' }, []],
    [{ adapter: 'acp', acpPreset: 'agy', acpInspectMode: 'static' }, ['low']],
  ]) {
    const run = (...rules) => select({ ...command, models: [{ id: '*', efforts: banEfforts }, ...rules] }, request);
    // Exact auto model inherits efforts: ['high'] from disabled wildcard m-*
    assert.equal(
      run({ id: 'm-*', routingScope: 'disabled', efforts: ['high'] }, { id: 'm-x', routingScope: 'auto', default: true }).execution.reasoningEffort,
      'high',
    );
    // Narrower non-disabled wildcard inherits efforts: ['high'] from disabled wildcard m-*
    assert.equal(
      run({ id: 'm-*', routingScope: 'disabled', efforts: ['high'] }, { id: 'm-a-*', routingScope: 'auto' }).execution.reasoningEffort,
      'high',
    );
    // Exact rule without overriding scope still inherits disabled -> must reject
    assert.throws(
      () => run({ id: 'm-*', routingScope: 'disabled', efforts: ['high'] }, { id: 'm-x', default: true }),
      { code: 'reasoningEffortUnsupported' },
    );
    // Wider auto wildcard does NOT rescue narrower disabled wildcard -> must reject
    assert.throws(
      () => run({ id: 'm-*', routingScope: 'auto' }, { id: 'm-a-*', routingScope: 'disabled', efforts: ['high'] }),
      { code: 'reasoningEffortUnsupported' },
    );
    // Narrower auto wildcard with its own rejecting efforts -> must reject
    assert.throws(
      () => run({ id: 'm-*', routingScope: 'disabled', efforts: ['high'] }, { id: 'm-a-*', routingScope: 'auto', efforts: banEfforts }),
      { code: 'reasoningEffortUnsupported' },
    );
  }

  // Decision 1A: narrower effort-only wildcard inheriting auto from wider non-universal wildcard over disabled catch-all.
  for (const [command, banEfforts] of [
    [{ adapter: 'codex' }, []],
    [{ adapter: 'acp', acpPreset: 'agy', acpInspectMode: 'static' }, ['low']],
  ]) {
    assert.equal(
      select({
        ...command,
        models: [
          { id: '*', routingScope: 'disabled', efforts: banEfforts },
          { id: 'm-*', routingScope: 'auto' },
          { id: 'm-x*', efforts: ['high'] },
        ],
      }, request).execution.reasoningEffort,
      'high',
    );
    // Wider auto rule with rejecting efforts still lets narrower wildcard override efforts.
    assert.equal(
      select({
        ...command,
        models: [
          { id: '*', routingScope: 'disabled', efforts: banEfforts },
          { id: 'm-*', routingScope: 'auto', efforts: banEfforts },
          { id: 'm-x*', efforts: ['high'] },
        ],
      }, request).execution.reasoningEffort,
      'high',
    );
    // Decision 1A: multi-layer overlapping wildcards fail open conservatively when omitted-model precheck cannot prove exclusion without general wildcard set-difference solving.
    assert.equal(
      select({
        ...command,
        models: [
          { id: '*', efforts: banEfforts },
          { id: 'm-*', routingScope: 'disabled', efforts: ['high'] },
          { id: 'm-x*', efforts: banEfforts },
          { id: 'm-xy*', routingScope: 'auto' },
        ],
      }, request).execution.reasoningEffort,
      'high',
    );
  }
});

test('unsupported effort diagnostics expose only actionable non-secret values', () => {
  const hidden = ['sk-proj-' + '1234567890abcdef', 'executor-secret', 'host-value', '[redacted]'];
  const reject = (efforts) => select({
    adapter: 'codex', modelsPolicy: 'override', models: [{ id: 'm', efforts }],
    env: { API_KEY: 'executor-secret' }, envFrom: { BIND: 'LOCAL' },
  }, { model: 'm', reasoningEffort: 'low' }, { LOCAL: 'host-value' });
  const code = 'reasoningEffortUnsupported';
  const message = 'Unsupported --reasoning-effort for this model.';
  assert.throws(() => reject(hidden), { code, message });
  assert.throws(() => reject(['high', ...hidden]), { code, message: message + ' Allowed values: high.' });
});

test('runtime platform snapshot accepts generic alongside the seven native platforms and rejects mismatched or unknown platforms', async () => {
  const genericInspect = await executeCommand(parseCommand(['inspect']), {
    readCommandRuntimeConfig: () => ({
      platform: 'generic',
      installedIdentity: { platform: 'generic', pluginName: 'agent-subagent' },
      resourceRoot,
      values: { subagentCommands: [{ key: 'codex-local', adapter: 'codex' }], budgetProfile: 'balanced' },
    }),
  });
  assert.equal(genericInspect.exitCode, 0);
  assert.match(genericInspect.text, /codex-local\tcodex\tauto/u);

  const genericWildcard = await executeCommand(parseCommand(['run', '--executor', 'agy', '--model', 'gemini-*', '--prompt', 'hi']), {
    readCommandRuntimeConfig: () => ({
      platform: 'generic',
      installedIdentity: { platform: 'generic', pluginName: 'agent-subagent' },
      resourceRoot,
      values: { subagentCommands: [{ key: 'agy', adapter: 'acp', acpPreset: 'agy' }], subagentRetentionHours: 24 },
    }),
  }).catch((error) => error);
  assert.equal(genericWildcard.code, 'modelPatternNotResolved');

  for (const snapshot of [
    { platform: 'unknown-host', installedIdentity: { platform: 'unknown-host' }, values: { subagentCommands: [] } },
    { platform: 'generic', installedIdentity: { platform: 'codex' }, values: { subagentCommands: [] } },
  ]) {
    await assert.rejects(
      executeCommand(parseCommand(['inspect']), { readCommandRuntimeConfig: () => snapshot }),
      { code: 'commandRuntimeConfigInvalid' },
    );
  }
});
