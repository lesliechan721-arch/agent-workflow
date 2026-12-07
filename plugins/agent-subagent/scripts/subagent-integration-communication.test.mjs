import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { adapterDescriptor, pluginBinding, contractId, revision } from './fixtures/managed-adapter.mjs';
import { pathToFileURL } from 'node:url';
import { fixture, eventually, terminalPattern, testTimeoutMs, blocks, field, bounded, successful } from './fixtures/subagent-integration.mjs';

// Test Value Gate: a copied installation must preserve caller text, argv, installed
// helpers and captured configuration after the short start command exits.
test('installed start preserves UTF-8 input, environment and one captured execution', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const clock = await f.clock(['start'], { stepMs: 1000 });
  const instructions = 'Explicit fixture role.\r\n保留指令。\n';
  await fs.writeFile(path.join(f.directory, 'instructions.md'), instructions);
  Object.assign(f.snapshot.values.subagentCommands[0], {
    args: ['--region', 'literal; $(touch escaped)', ''], env: { SOURCE: 'replacement', EMPTY: '' },
    envFrom: { SERVICE_DATA: 'SOURCE', EMPTY_REFERENCE: 'EMPTY_HOST' },
  });
  await f.save();
  const prompt = '  原始任务 🧪\r\n$(touch escaped); `literal`\n';
  await fs.writeFile(path.join(f.directory, 'prompt.txt'), prompt);
  const started = await f.start({ communication: false, readyGate: true }, { promptFile: 'prompt.txt', cwd: f.directory,
    extra: ['--name', 'api-review_2.1', '--instructions-file', 'instructions.md', '--model', 'explicit-model', '--reasoning-effort', 'high'],
    env: { ...clock.environment, SOURCE: 'host-value', EMPTY_HOST: '', ORDINARY_HOST: 'inherited', AW_PLUGIN_CONTEXT: 'private', AW_SUBAGENT_TEMP_DIR: 'foreign' } });
  await f.initialized(started);
  const observations = await clock.acknowledgements();
  assert.equal(observations.length, 1); assert.equal(observations[0].now - clock.origin, 10000);
  if (started.code === 0) assert.equal(field(started.stdout, 'communication'), 'false');
  assert.deepEqual(blocks(started.stdout, 'FINAL'), []);
  const observed = await started.observed();
  assert.equal(observed.request.protocolVersion, 7); assert.equal(observed.request.type, 'start');
  assert.equal(observed.request.run.deadlineAt, null); assert.equal(observed.request.run.name, 'api-review_2.1');
  const defaultInstructions = await fs.readFile(path.join(f.installed, 'assets', 'task-instructions.md'), 'utf8');
  assert.equal(observed.request.prompt, `Instructions:\n${defaultInstructions}\n\n${instructions}\n\nTask:\n${prompt}`);
  assert.deepEqual(observed.request.execution, { executor: 'fixture', model: 'explicit-model', reasoningEffort: 'high' });
  assert.equal(observed.request.runtime.toolkit, undefined);
  assert.equal(observed.request.runtime.communication.serverName, `aw_parent_${observed.request.run.id}`);
  assert.deepEqual(observed.request.runtime.communication.tools, ['send_parent', 'receive_parent']);
  assert.equal(observed.request.runtime.communication.mcpServer.command, process.execPath);
  assert.ok(observed.request.runtime.communication.mcpServer.args[0].startsWith(f.installed + path.sep));
  assert.equal(observed.request.runtime.communication.script.command, process.execPath);
  assert.ok(observed.request.runtime.communication.script.args[0].startsWith(f.installed + path.sep));
  assert.equal(observed.cwd, f.workspace); assert.deepEqual(observed.argv, []);
  assert.deepEqual(observed.request.args, f.snapshot.values.subagentCommands[0].args);
  assert.equal(observed.environment.SOURCE, 'replacement'); assert.equal(observed.environment.SERVICE_DATA, 'host-value');
  assert.equal(observed.environment.EMPTY, ''); assert.equal(observed.environment.EMPTY_REFERENCE, '');
  assert.equal(observed.environment.ORDINARY_HOST, 'inherited'); assert.equal(observed.environment.AW_PLUGIN_CONTEXT, undefined);
  assert.notEqual(observed.environment.AW_SUBAGENT_TEMP_DIR, 'foreign');
  assert.equal(JSON.stringify(observed.request).includes('host-value'), false);
  const run = await f.evidence(started.run);
  assert.equal(run.entry.schema, 6);
  assert.equal(run.meta.schema, 6);
  const saved = JSON.parse(await fs.readFile(path.join(run.directory, 'execution.json'), 'utf8'));
  assert.equal(saved.schema, 2);
  assert.equal(saved.request.protocolVersion, 7);
  assert.deepEqual(saved.request.args, observed.request.args);
  assert.equal(saved.request.prompt, undefined);
  assert.equal(await fs.stat(path.join(f.workspace, 'escaped')).catch(() => null), null);
  await fs.writeFile(path.join(f.directory, 'instructions.md'), 'changed role');
  f.snapshot.values.subagentCommands = []; await f.save();
  const initialized = await f.command(['wait', '--run', started.run, '--timeout-ms', '0']);
  successful(initialized, 'wait');
  if (started.code === 1) assert.equal(field(initialized.stdout, 'communication'), 'false');
  await started.finish(); await f.waitTerminal(started.run);
  const result = await f.command(['result', '--run', started.run]);
  successful(result, 'result'); assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Complete final answer.']);
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
});

// Test Value Gate: compare the delivered default with the shared source rendered into
// the Skill and prove the default floor is always required (never disabled by empty string).
test('installed default instructions match the Skill, are always prepended, and cannot be disabled', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const installedAsset = path.join(f.installed, 'assets', 'task-instructions.md');
  const [defaultInstructions, skillInstructions] = await Promise.all([
    fs.readFile(installedAsset), fs.readFile(new URL('../shared/task-instructions.md', import.meta.url)),
  ]);
  assert.deepEqual(defaultInstructions, skillInstructions);
  const prompt = '  原始任务。\r\nKeep formatting.\n';
  const withDefault = await f.start({ finishImmediately: true }, { prompt });
  await f.initialized(withDefault);
  assert.equal((await withDefault.observed()).request.prompt, `Instructions:\n${defaultInstructions.toString('utf8')}\n\nTask:\n${prompt}`);
  await f.stopped(withDefault.run);

  const extraFile = path.join(f.workspace, 'extra.md');
  await fs.writeFile(extraFile, 'Extra role rules.\n');
  const emptyDisabled = await f.start({}, { prompt, extra: ['--instructions-file', ''] });
  assert.equal(field(emptyDisabled.stderr, 'code'), 'instructionsInvalid');
  assert.equal(emptyDisabled.run, undefined);

  await fs.unlink(installedAsset);
  const missing = await f.start({}, { prompt });
  assert.equal(field(missing.stderr, 'code'), 'installedRuntimeMissing');
  assert.equal(missing.run, undefined);
  const missingWithExtra = await f.start({}, { prompt, extra: ['--instructions-file', extraFile] });
  assert.equal(field(missingWithExtra.stderr, 'code'), 'installedRuntimeMissing');
  assert.equal(missingWithExtra.run, undefined);
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
});

// Test Value Gate: malformed explicit instructions must fail before creating a
// run or launching the adapter. The installed default remains available.
test('installed start rejects unusable explicit instructions without falling back', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const defaultBytes = (await fs.readFile(path.join(f.installed, 'assets', 'task-instructions.md'))).byteLength;
  const files = {
    'empty.md': '',
    'oversize.md': 'i'.repeat(256 * 1024 + 1),
    'combined-oversize.md': 'i'.repeat(256 * 1024 - defaultBytes - 1),
    'nul.md': 'visible\0text',
    'invalid-utf8.md': Buffer.from([0xff]),
  };
  await Promise.all(Object.entries(files).map(([name, content]) => fs.writeFile(path.join(f.workspace, name), content)));
  await fs.mkdir(path.join(f.workspace, 'directory'));
  const invalid = ['', 'missing.md', 'directory', 'empty.md', 'nul.md', 'invalid-utf8.md'];
  const linked = 'linked.md';
  const regular = path.join(f.workspace, 'valid.md');
  await fs.writeFile(regular, 'Valid instructions.');
  try {
    await fs.symlink(regular, path.join(f.workspace, linked), 'file');
    invalid.push(linked);
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
    t.diagnostic('Windows did not grant permission to create a file symlink.');
  }
  for (const [name, code] of [['-', 'argumentsInvalid'], ...invalid.map((name) => [name, 'instructionsInvalid']), ['oversize.md', 'instructionsTooLarge'], ['combined-oversize.md', 'instructionsTooLarge']]) {
    const rejected = await f.start({}, { extra: ['--instructions-file', name] });
    assert.equal(rejected.code, 2, name);
    assert.equal(field(rejected.stderr, 'code'), code, name);
    if (code !== 'argumentsInvalid') assert.match(rejected.stderr, /--instructions-file #1/, name);
    assert.equal(rejected.run, undefined);
  }
  assert.equal(await fs.stat(f.generations).catch(() => null), null);
  assert.deepEqual(await fs.readdir(f.temporaryRoot), []);
});

// Test Value Gate: repeatable --instructions-file must preserve verbatim order with pure \n\n
// separators, enforce the shared 256 KiB budget including 2-byte separators, and fail closed
// before run creation if any entry is invalid or the count exceeds 16.
test('installed start composes multiple instructions files in order and enforces shared budget and fail-closed validation', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const defaultInstructions = await fs.readFile(path.join(f.installed, 'assets', 'task-instructions.md'), 'utf8');
  const defaultBytes = Buffer.byteLength(defaultInstructions, 'utf8');

  const first = 'First authoritative standard.\n保留原样。';
  const second = 'Second reference.\r\nKeep CRLF.';
  const third = 'Third sibling skill body.';
  await Promise.all([
    fs.writeFile(path.join(f.directory, 'first.md'), first),
    fs.writeFile(path.join(f.directory, 'second.md'), second),
    fs.writeFile(path.join(f.directory, 'third.md'), third),
  ]);
  const prompt = 'Multi-file forwarding task.';
  const multi = await f.start({ finishImmediately: true }, {
    prompt,
    cwd: f.directory,
    extra: ['--instructions-file', 'first.md', '--instructions-file', 'second.md', '--instructions-file', 'third.md'],
  });
  await f.initialized(multi);
  assert.equal(
    (await multi.observed()).request.prompt,
    `Instructions:\n${defaultInstructions}\n\n${first}\n\n${second}\n\n${third}\n\nTask:\n${prompt}`,
  );
  await f.stopped(multi.run);

  // Exact shared 256 KiB boundary across 2 explicit files (each adds a 2-byte "\n\n" separator).
  const partA = 'a'.repeat(1000);
  const remainingExact = 256 * 1024 - defaultBytes - 2 - Buffer.byteLength(partA, 'utf8') - 2;
  assert.ok(remainingExact > 0);
  await Promise.all([
    fs.writeFile(path.join(f.directory, 'part-a.md'), partA),
    fs.writeFile(path.join(f.directory, 'part-b-exact.md'), 'b'.repeat(remainingExact)),
    fs.writeFile(path.join(f.directory, 'part-b-over.md'), 'b'.repeat(remainingExact + 1)),
    fs.writeFile(path.join(f.directory, 'part-a-fill.md'), 'a'.repeat(256 * 1024 - defaultBytes - 3)),
    fs.writeFile(path.join(f.directory, 'part-b-tiny.md'), 'x'),
  ]);
  const exact = await f.start({ finishImmediately: true }, {
    prompt,
    cwd: f.directory,
    extra: ['--instructions-file', 'part-a.md', '--instructions-file', 'part-b-exact.md'],
  });
  await f.initialized(exact);
  assert.equal(
    (await exact.observed()).request.prompt,
    `Instructions:\n${defaultInstructions}\n\n${partA}\n\n${'b'.repeat(remainingExact)}\n\nTask:\n${prompt}`,
  );
  await f.stopped(exact.run);
  const generationsBeforeRejects = await fs.readFile(f.generations, 'utf8');
  const runsBeforeRejects = (await fs.readdir(f.temporaryRoot)).sort();

  const overByOne = await f.start({}, {
    prompt,
    cwd: f.directory,
    extra: ['--instructions-file', 'part-a.md', '--instructions-file', 'part-b-over.md'],
  });
  assert.equal(field(overByOne.stderr, 'code'), 'instructionsTooLarge');
  assert.match(overByOne.stderr, /--instructions-file #2/);
  assert.equal(overByOne.run, undefined);

  // Previous file leaves <= 2 bytes remaining: second file must still report instructionsTooLarge, not installedRuntimeMissing.
  const noRoomForSecond = await f.start({}, {
    prompt,
    cwd: f.directory,
    extra: ['--instructions-file', 'part-a-fill.md', '--instructions-file', 'part-b-tiny.md'],
  });
  assert.equal(field(noRoomForSecond.stderr, 'code'), 'instructionsTooLarge');
  assert.match(noRoomForSecond.stderr, /--instructions-file #2/);
  assert.equal(noRoomForSecond.run, undefined);

  // Any bad entry in a multi-file batch must reject the whole batch before creating a run.
  await Promise.all([
    fs.writeFile(path.join(f.directory, 'bad-empty.md'), '   \n'),
    fs.writeFile(path.join(f.directory, 'bad-utf8.md'), Buffer.from([0xff])),
    fs.writeFile(path.join(f.directory, 'bad-nul.md'), 'a\0b'),
  ]);
  const badEntries = ['', 'missing.md', 'bad-empty.md', 'bad-utf8.md', 'bad-nul.md'];
  try {
    await fs.symlink(path.join(f.directory, 'first.md'), path.join(f.directory, 'bad-link.md'), 'file');
    badEntries.push('bad-link.md');
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error;
  }
  for (const bad of badEntries) {
    const rejected = await f.start({}, {
      prompt,
      cwd: f.directory,
      extra: ['--instructions-file', 'first.md', '--instructions-file', bad],
    });
    assert.equal(rejected.code, 2, bad);
    assert.equal(field(rejected.stderr, 'code'), 'instructionsInvalid', bad);
    assert.match(rejected.stderr, /--instructions-file #2/, bad);
    assert.equal(rejected.run, undefined, bad);
  }
  const hyphenSecond = await f.start({}, {
    prompt,
    cwd: f.directory,
    extra: ['--instructions-file', 'first.md', '--instructions-file', '-'],
  });
  assert.equal(hyphenSecond.code, 2);
  assert.equal(field(hyphenSecond.stderr, 'code'), 'argumentsInvalid');
  assert.equal(hyphenSecond.run, undefined);

  // >16 repeated entries fail argument parsing (exit 2, argumentsInvalid).
  const tooMany = await f.start({}, {
    prompt,
    cwd: f.directory,
    extra: Array.from({ length: 17 }, () => ['--instructions-file', 'first.md']).flat(),
  });
  assert.equal(tooMany.code, 2);
  assert.equal(field(tooMany.stderr, 'code'), 'argumentsInvalid');
  assert.equal(tooMany.run, undefined);
  assert.equal(await fs.readFile(f.generations, 'utf8'), generationsBeforeRejects);
  assert.deepEqual((await fs.readdir(f.temporaryRoot)).sort(), runsBeforeRejects);
});

// Test Value Gate: the detached worker must keep the supplied AW host alive,
// pass exact managed-command argv, and send executor args only in the v7 frame.
test('plugin execution retains the fixed host and v7 arguments after start exits', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const cliEntry = path.join(f.directory, 'fake aw host 中文.mjs');
  const observedFile = path.join(f.directory, 'host-observed.json');
  const descriptor = adapterDescriptor(f.directory);
  const args = ['', '原文\r\n😀', '--literal', '$(touch escaped)'];
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: f.directory };
  await fs.writeFile(cliEntry, `import fs from 'node:fs/promises';
if (process.argv[3] === 'show') {
  console.log(JSON.stringify({ schemaVersion: 2, command: 'command.show', status: 'success', data: { commands: [${JSON.stringify(descriptor)}], packages: [], changes: [] }, diagnostics: [], nextActions: [] }));
} else {
await fs.writeFile(${JSON.stringify(observedFile)}, JSON.stringify({ argv: process.argv.slice(2), awHome: process.env.AW_HOME, host: JSON.parse(process.env.AW_COMMAND_HOST), pid: process.pid }));
process.argv.length = 2;
await import(${JSON.stringify(pathToFileURL(path.join(f.directory, 'fake-adapter.mjs')).href)});
}
`);
  f.snapshot.values.subagentCommands = [{ key: 'fixture', ...pluginBinding, args, options: { command: 'agt-fixture' } }];
  await f.save();
  const started = await f.start({ echo: true }, { env: { AW_COMMAND_HOST: JSON.stringify(host) } });
  await f.initialized(started);
  const observed = await started.observed();
  const hostObserved = JSON.parse(await fs.readFile(observedFile, 'utf8'));
  assert.deepEqual(hostObserved.argv, ['command', 'run', pluginBinding.plugin, '--no-fallback', '--contract', contractId, '--revision', revision, '--', 'execute']);
  assert.equal(hostObserved.awHome, f.directory); assert.deepEqual(hostObserved.host, host);
  assert.deepEqual(observed.request.args, args);
  assert.equal(observed.request.permissionMode, 'default');
  assert.deepEqual(observed.request.options, { command: 'agt-fixture' });
  assert.equal(JSON.stringify(observed.request).includes('AW_COMMAND_HOST'), false);
  assert.equal(JSON.stringify(observed.request).includes(cliEntry), false);
  const run = await f.evidence(started.run);
  assert.doesNotThrow(() => process.kill(run.meta.worker.pid, 0));
  assert.doesNotThrow(() => process.kill(hostObserved.pid, 0));
  successful(await f.command(['send', '--run', started.run, '--text', 'Same managed execution.']), 'send');
  assert.deepEqual((await started.inputs(1)).map((input) => input.text), ['Same managed execution.']);
  await started.finish(); await f.waitTerminal(started.run);
  const result = await f.command(['result', '--run', started.run]);
  successful(result, 'result'); assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Complete final answer.']);
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
});

// Test Value Gate: one wait window must observe all targets and continue reading
// valid targets when another handle is unavailable, without replaying old results.
test('multi-target wait wakes for B and does not replay the settled A result', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const a = await f.start({ finishImmediately: true, finalText: 'A complete.' }, { extra: ['--name', 'duplicate'] });
  const b = await f.start({ echo: true }, { extra: ['--name', 'duplicate'] });
  await f.initialized(a); await f.initialized(b); await f.waitTerminal(a.run);
  const baseline = await f.command(['wait', '--run', b.run, '--timeout-ms', '0']);
  successful(baseline, 'wait'); assert.deepEqual(blocks(baseline.stdout, 'MESSAGE'), []);
  const pendingWait = f.command(['wait', '--run', a.run, '--run', b.run]);
  successful(await f.command(['send', '--run', b.run, '--text', 'B changed.']), 'send');
  const changed = await pendingWait;
  successful(changed, 'wait'); bounded(changed);
  assert.deepEqual(blocks(changed.stdout, 'MESSAGE'), ['B changed.'], changed.stdout + changed.stderr);
  assert.equal(field(changed.stdout, 'run'), b.run); assert.deepEqual(blocks(changed.stdout, 'FINAL'), []);
  const timeout = await f.command(['wait', '--run', a.run, '--run', b.run, '--timeout-ms', '0']);
  assert.equal(timeout.stdout, 'timeout\n');
  successful(await f.command(['send', '--run', b.run, '--text', 'Still readable.']), 'send'); await b.inputs(2);
  const mixed = await f.command(['wait', '--run', 'unavailable', '--run', b.run, '--timeout-ms', '1000']);
  assert.equal(mixed.code, 1); bounded(mixed);
  assert.equal(field(mixed.stderr, 'code'), 'runUnavailable'); assert.deepEqual(blocks(mixed.stdout, 'MESSAGE'), ['Still readable.']);
  successful(await f.command(['stop', '--run', b.run]), 'stop');
  const terminal = (await f.waitTerminal(b.run)).find((response) => terminalPattern.test(response.stdout));
  assert.equal(field(terminal.stdout, 'state'), 'cancelled');
  assert.equal((await f.command(['wait', '--run', a.run, '--run', b.run])).stdout, 'settled\n');
});

// Test Value Gate: unsupported capability and an explicit deadline must remain
// independent from the parent wait window and never launch a second backend.
test('unsupported communication rejects send and explicit deadline stops one backend', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const clock = await f.clock(['worker']);
  const deadlineMs = 1200;
  const started = await f.start({ communication: false }, { extra: ['--deadline-ms', String(deadlineMs)], env: clock.environment });
  await f.initialized(started); if (started.code === 0) assert.equal(field(started.stdout, 'communication'), 'false');
  const observed = await started.observed();
  assert.deepEqual(observed.request.execution, { executor: 'fixture' });
  assert.equal(observed.request.run.deadlineAt, clock.origin + deadlineMs);
  await clock.advance(deadlineMs - 1);
  const rejected = await f.command(['send', '--run', started.run, '--text', 'Do not submit.']);
  assert.equal(rejected.code, 1); assert.equal(field(rejected.stderr, 'code'), 'communicationUnsupported');
  assert.equal((await f.evidence(started.run)).snapshot.state, 'running');
  assert.equal((await started.observed()).request.run.deadlineAt, clock.origin + deadlineMs);
  await clock.advance(1);
  const terminal = (await f.waitTerminal(started.run)).find((response) => terminalPattern.test(response.stdout));
  assert.equal(field(terminal.stdout, 'state'), 'cancelled');
  assert.equal(field(terminal.stdout, 'remote_stop_confirmed'), 'true');
  assert.throws(() => process.kill(observed.backendPid, 0), { code: 'ESRCH' });
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
});

// Test Value Gate: a completed task must retain unknown input delivery in its fixed
// result even after a parent has consumed the corresponding process notification.
test('completed result preserves unresolved input delivery without replaying notifications', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const started = await f.start({ delivery: 'unknown' });
  await f.initialized(started);
  const input = '  追加检查。\r\nDo not retry automatically.\n';
  await fs.writeFile(path.join(f.workspace, 'reply.txt'), input);
  successful(await f.command(['send', '--run', started.run, '--text-file', 'reply.txt']), 'send');
  await started.inputs(1);
  const notification = await f.command(['wait', '--run', started.run, '--timeout-ms', '1000']);
  successful(notification, 'wait');
  assert.equal(field(notification.stdout, 'delivery'), 'unknown');
  assert.deepEqual(blocks(notification.stdout, 'INPUT'), [input]);
  await started.finish(); await f.waitTerminal(started.run);
  for (let index = 0; index < 2; index++) {
    const result = await f.command(['result', '--run', started.run]);
    successful(result, 'result');
    assert.equal(field(result.stdout, 'state'), 'completed');
    assert.equal(field(result.stdout, 'delivery'), 'unknown'); assert.deepEqual(blocks(result.stdout, 'INPUT'), [input]);
    assert.ok(result.stdout.indexOf('<input ') < result.stdout.indexOf('<result '));
  }
  assert.equal((await started.inputs(1)).length, 1);
});

// Test Value Gate: the installed CLI must map syntax and stdin rejection to exit
// 2 without starting a generation, scanning runs or creating an output path.
test('installed CLI rejects invalid arguments and stdin before side effects', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const unsupported = await f.command(['run']);
  assert.equal(unsupported.code, 2); assert.equal(field(unsupported.stderr, 'code'), 'operationUnsupported');
  for (const args of [['result', '--run', 'handle', '--export'], ['result', '--run', 'handle', '--export', '--output-file', 'must-not-exist']]) {
    const rejected = await f.command(args);
    assert.equal(rejected.code, 2); assert.equal(field(rejected.stderr, 'code'), 'argumentsInvalid');
  }
  for (const [args, code] of [
    [['--profile', 'advisorProfile'], 'argumentsInvalid'],
    [['--executor', 'fixture', '--platform', 'codex'], 'argumentsInvalid'],
    [['--executor', 'fixture', '--file', 'legacy.md'], 'argumentsInvalid'],
    [['--executor', 'native'], 'nativeUnsupported'],
    [['--executor', 'missing'], 'executorUnknown'],
    [['--executor', 'Fixture'], 'executorUnknown'],
    [['--executor', 'fixture', '--executor', 'fixture'], 'argumentsInvalid'],
  ]) {
    const rejected = await f.command(['start', ...args, '--prompt', 'must not start']);
    assert.equal(rejected.code, 2); assert.equal(field(rejected.stderr, 'code'), code);
  }
  const entry = f.snapshot.values.subagentCommands[0];
  for (const [registry, code] of [
    [[entry, { ...entry }], 'registryInvalid'],
    [[{ ...entry, title: 'Legacy title' }], 'executorInvalid'],
    [[{ ...entry, key: 'native' }, entry], 'registryInvalid'],
  ]) {
    f.snapshot.values.subagentCommands = registry; await f.save();
    const rejected = await f.command(['start', '--executor', 'fixture', '--prompt', 'must not start']);
    assert.equal(rejected.code, 2); assert.equal(field(rejected.stderr, 'code'), code);
  }
  f.snapshot.values.subagentCommands = [entry]; await f.save();
  const prompt = await f.command(['start', '--executor', 'fixture', '--workspace', f.workspace, '--prompt', '-'], { keepStdinOpen: true });
  assert.equal(prompt.code, 2); assert.equal(field(prompt.stderr, 'code'), 'argumentsInvalid');
  const message = await f.command(['send', '--run', 'handle', '--text', '-'], { keepStdinOpen: true });
  assert.equal(message.code, 2); assert.equal(field(message.stderr, 'code'), 'argumentsInvalid');
  assert.equal((await f.command(['--help'])).code, 0);
  assert.equal(await fs.stat(f.generations).catch(() => null), null); assert.deepEqual(await fs.readdir(f.temporaryRoot), []);
  assert.equal(await fs.stat(path.join(f.workspace, 'must-not-exist')).catch(() => null), null);
});

// Test Value Gate: installed configuration must carry explicit false through
// plan, runner, worker and wire while public send and lifecycle remain correct.
test('installed communication false rejects send and preserves result and stop', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  f.snapshot.values.subagentCommands[0].communication = false; await f.save();
  const started = await f.start(); await f.initialized(started);
  const observed = await started.observed();
  assert.equal(observed.request.communication, false);
  assert.equal(observed.request.runtime.communication, undefined);
  assert.equal(observed.request.runtime.toolkit, undefined);
  const ready = started.code === 0 ? started : await f.command(['wait', '--run', started.run, '--timeout-ms', '0']);
  assert.equal(field(ready.stdout, 'communication'), 'false');
  assert.equal(field(ready.stdout, 'communication_status'), undefined);
  assert.equal(field(ready.stdout, 'communication_transport'), undefined);
  const rejected = await f.command(['send', '--run', started.run, '--text', 'Do not submit.']);
  assert.equal(rejected.code, 1); assert.equal(field(rejected.stderr, 'code'), 'communicationUnsupported');
  await started.finish(); await f.waitTerminal(started.run);
  const result = await f.command(['result', '--run', started.run]);
  successful(result, 'result'); assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Complete final answer.']);
  successful(await f.command(['stop', '--run', started.run]), 'stop');
});

// Test Value Gate: command communication must retain process messages and a
// completed result while rejecting parent input after the run has closed.
test('completed command communication retains its question and final result', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const finalText = 'Unfinished: the required parent answer is not available.';
  const started = await f.start({ descriptor: { status: 'enabled', transport: 'command', passiveDelivery: 'turn-boundary' }, messages: ['Which target is required?'], finishImmediately: true, finalText });
  await f.initialized(started); const terminal = await f.waitTerminal(started.run);
  const result = await f.command(['result', '--run', started.run]);
  successful(result, 'result'); assert.equal(field(result.stdout, 'state'), 'completed');
  assert.deepEqual([...terminal, result].flatMap((response) => blocks(response.stdout, 'MESSAGE')), ['Which target is required?']);
  assert.deepEqual(blocks(result.stdout, 'FINAL'), [finalText]);
  const send = await f.command(['send', '--run', started.run, '--text', 'A late answer.']);
  assert.equal(send.code, 1); assert.equal(field(send.stderr, 'code'), 'resumeUnsupported');
});

// Test Value Gate: a zero-bridge plugin adapter mounts worker-owned
// start.runtime.communication.mcpServer verbatim and coordinates turn-boundary
// follow-ups solely via idle/drain without implementing MCP or file-bridge code.
test('worker-owned communication channel serves MCP tools and idle/drain turn-boundary end-to-end', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const runStateDir = path.join(f.directory, 'zero-bridge-state');
  await fs.mkdir(runStateDir);
  const thinAdapter = path.join(f.directory, 'zero-bridge-adapter.mjs');
  await fs.writeFile(thinAdapter, String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const stateDir = process.env.ZERO_BRIDGE_STATE;
const emit = (frame) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ protocolVersion: 7, ...frame }) + '\n', (error) => (error ? reject(error) : resolve()));
});
const waitFile = async (name) => {
  const target = path.join(stateDir, name);
  while (true) {
    try { await fs.stat(target); return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
};

let mcp, mcpSeq = 0;
const mcpPending = new Map();
function startMcp(descriptor) {
  mcp = spawn(descriptor.command, descriptor.args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const rl = readline.createInterface({ input: mcp.stdout });
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const pending = mcpPending.get(msg.id);
    if (pending) { mcpPending.delete(msg.id); pending.resolve(msg); }
  });
}
function callMcp(method, params) {
  const id = ++mcpSeq;
  return new Promise((resolve, reject) => {
    mcpPending.set(id, { resolve, reject });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}
async function stopMcp() {
  if (!mcp) return;
  const closed = new Promise((resolve) => mcp.once('close', resolve));
  mcp.stdin.end();
  await closed;
}

const inbox = [];
let idleResolver = null;
const nextTurnOrDrain = () => new Promise((resolve) => {
  if (inbox.length > 0) { resolve(inbox.shift()); return; }
  idleResolver = resolve;
});
const pushSignal = (signal) => {
  if (idleResolver) { const resolve = idleResolver; idleResolver = null; resolve(signal); }
  else inbox.push(signal);
};

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    void (async () => {
      const comm = frame.runtime.communication;
      if (!comm || frame.runtime.toolkit !== undefined) throw new Error('Invalid communication descriptor');
      startMcp(comm.mcpServer);
      await callMcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'thin', version: '1.0.0' } });
      await emit({
        type: 'ready',
        initialization: {
          environment: { status: 'available' },
          capabilities: {
            communication: { status: 'enabled', transport: 'mcp', passiveDelivery: 'turn-boundary' },
            resume: { status: 'unsupported' },
          },
        },
      });
      const sent = await callMcp('tools/call', { name: 'send_parent', arguments: { text: 'Need parent clarification via worker MCP.' } });
      if (sent.result.isError) throw new Error('send_parent failed: ' + JSON.stringify(sent));
      const received = await callMcp('tools/call', { name: 'receive_parent', arguments: { timeoutMs: 10000 } });
      const raw = received.result.content[0].text;
      const match = /^receive_parent: received\nBEGIN_MESSAGE:([0-9a-f]{8})\n([\s\S]*)\nEND_MESSAGE:\1\n$/.exec(raw);
      if (!match) throw new Error('Unexpected receive_parent response: ' + raw);
      const midTurn = match[2];
      await fs.writeFile(path.join(stateDir, 'midturn.json'), JSON.stringify({ midTurn }));
      await waitFile('end-turn-1');
      await emit({ type: 'idle' });
      const turn2Signal = await nextTurnOrDrain();
      if (turn2Signal.type !== 'message') throw new Error('Expected message after first idle, got ' + turn2Signal.type);
      await emit({ type: 'delivery', id: turn2Signal.id, status: 'submitted' });
      await emit({ type: 'idle' });
      const drainSignal = await nextTurnOrDrain();
      if (drainSignal.type !== 'drain') throw new Error('Expected drain after second idle, got ' + drainSignal.type);
      await stopMcp();
      await emit({ type: 'closing', reason: 'completed' });
      await emit({
        type: 'result',
        state: 'completed',
        generationStarted: true,
        backendExitCode: 0,
        text: JSON.stringify({ midTurn, turn2: turn2Signal.text }),
      });
      process.exit(0);
    })().catch(async (error) => {
      process.stderr.write(String(error?.stack ?? error) + '\n');
      await stopMcp().catch(() => {});
      process.exit(1);
    });
  } else if (frame.type === 'message') {
    void fs.appendFile(path.join(stateDir, 'v7-messages.jsonl'), JSON.stringify(frame) + '\n');
    pushSignal(frame);
  } else if (frame.type === 'drain') {
    pushSignal(frame);
  } else if (frame.type === 'stop') {
    process.exit(0);
  }
});
`);
  const cliEntry = path.join(f.directory, 'thin-aw-host.mjs');
  const descriptor = adapterDescriptor(f.directory);
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: f.directory };
  await fs.writeFile(cliEntry, `import { pathToFileURL } from 'node:url';
if (process.argv[3] === 'show') {
  console.log(JSON.stringify({ schemaVersion: 2, command: 'command.show', status: 'success', data: { commands: [${JSON.stringify(descriptor)}], packages: [], changes: [] }, diagnostics: [], nextActions: [] }));
} else {
  process.argv.length = 2;
  await import(${JSON.stringify(pathToFileURL(thinAdapter).href)});
}
`);
  f.snapshot.values.subagentCommands = [{ key: 'fixture', ...pluginBinding }];
  await f.save();
  const env = { AW_COMMAND_HOST: JSON.stringify(host), ZERO_BRIDGE_STATE: runStateDir };
  const started = await f.start({}, { env });
  await f.initialized(started);
  const waited = await f.command(['wait', '--run', started.run, '--timeout-ms', '5000'], { env });
  successful(waited, 'wait');
  assert.deepEqual(blocks(waited.stdout, 'MESSAGE'), ['Need parent clarification via worker MCP.']);
  successful(await f.command(['send', '--run', started.run, '--text', 'Mid-turn reply via MCP.'], { env }), 'send');
  const midTurnObserved = await eventually(
    async () => JSON.parse(await fs.readFile(path.join(runStateDir, 'midturn.json'), 'utf8')),
    'mid-turn MCP receive_parent',
  );
  assert.equal(midTurnObserved.midTurn, 'Mid-turn reply via MCP.');
  // Send a second parent message while Turn 1 is still active (no receive_parent waiting).
  // Worker must hold it until the adapter emits idle!
  successful(await f.command(['send', '--run', started.run, '--text', 'Turn-2 follow-up via idle.'], { env }), 'send');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(await fs.stat(path.join(runStateDir, 'v7-messages.jsonl')).catch(() => null), null);
  await fs.writeFile(path.join(runStateDir, 'end-turn-1'), '');
  await f.waitTerminal(started.run);
  const result = await f.command(['result', '--run', started.run], { env });
  successful(result, 'result');
  assert.equal(field(result.stdout, 'state'), 'completed');
  assert.deepEqual(JSON.parse(blocks(result.stdout, 'FINAL')[0]), {
    midTurn: 'Mid-turn reply via MCP.',
    turn2: 'Turn-2 follow-up via idle.',
  });
  const evidence = await f.stopped(started.run);
  assert.equal(await fs.stat(path.join(evidence.directory, 'bridge')).catch(() => null), null);
});
