import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { adapterDescriptor, pluginBinding, contractId, revision } from './fixtures/managed-adapter.mjs';
import { pathToFileURL } from 'node:url';
import { fixture, eventually, terminalPattern, testTimeoutMs, blocks, field, bounded, successful, windows } from './fixtures/subagent-integration.mjs';

// Test Value Gate: a copied installation must preserve caller text, argv, installed
// helpers and captured configuration after the short start command exits.
test('installed run preserves UTF-8 input, environment and one captured execution', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const instructions = 'Explicit fixture role.\r\n保留指令。\n';
  await fs.writeFile(path.join(f.directory, 'instructions.md'), instructions);
  Object.assign(f.snapshot.values.subagentCommands[0], {
    args: ['--region', 'literal; $(touch escaped)', ''], env: { SOURCE: 'replacement', EMPTY: '' },
    envFrom: { SERVICE_DATA: 'SOURCE', EMPTY_REFERENCE: 'EMPTY_HOST' },
  });
  await f.save();
  const prompt = '  原始任务 🧪\r\n$(touch escaped); `literal`\n';
  await fs.writeFile(path.join(f.directory, 'prompt.txt'), prompt);
  const started = await f.run({ communication: false, readyGate: true }, { promptFile: 'prompt.txt', cwd: f.directory,
    extra: ['--name', 'api-review_2.1', '--instructions-file', 'instructions.md', '--model', 'explicit-model', '--reasoning-effort', 'high'],
    env: { SOURCE: 'host-value', EMPTY_HOST: '', ORDINARY_HOST: 'inherited', AW_PLUGIN_CONTEXT: 'private', AW_SUBAGENT_TEMP_DIR: 'foreign' } });
  await f.initialized(started);
  assert.equal(started.code, 0);
  assert.equal(field(started.stdout, 'state'), 'starting');
  assert.deepEqual(blocks(started.stdout, 'FINAL'), []);
  const observed = await started.observed();
  assert.equal(observed.request.protocolVersion, 8); assert.equal(observed.request.type, 'start');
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
  assert.equal(run.entry.schema, 8);
  assert.equal(run.meta.schema, 8);
  const saved = JSON.parse(await fs.readFile(path.join(run.directory, 'execution.json'), 'utf8'));
  assert.equal(saved.schema, 3);
  assert.equal(saved.request.protocolVersion, 8);
  assert.deepEqual(saved.request.args, observed.request.args);
  assert.equal(saved.request.prompt, undefined);
  assert.equal(await fs.stat(path.join(f.workspace, 'escaped')).catch(() => null), null);
  await fs.writeFile(path.join(f.directory, 'instructions.md'), 'changed role');
  f.snapshot.values.subagentCommands = []; await f.save();
  const initialized = await f.command(['wait', '--run', started.run, '--wait-ms', '0']);
  successful(initialized, 'wait');
  assert.equal(field(initialized.stdout, 'communication'), 'unsupported');
  await started.finish(); await f.waitTerminal(started.run);
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read'); assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Complete final answer.']);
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
  const withDefault = await f.run({ finishImmediately: true }, { prompt });
  await f.initialized(withDefault);
  assert.equal((await withDefault.observed()).request.prompt, `Instructions:\n${defaultInstructions.toString('utf8')}\n\nTask:\n${prompt}`);
  await f.stopped(withDefault.run);

  const extraFile = path.join(f.workspace, 'extra.md');
  await fs.writeFile(extraFile, 'Extra role rules.\n');
  const emptyDisabled = await f.run({}, { prompt, extra: ['--instructions-file', ''] });
  assert.equal(field(emptyDisabled.stderr, 'code'), 'instructionsInvalid');
  assert.equal(emptyDisabled.run, undefined);

  await fs.unlink(installedAsset);
  const missing = await f.run({}, { prompt });
  assert.equal(field(missing.stderr, 'code'), 'installedRuntimeMissing');
  assert.equal(missing.run, undefined);
  const missingWithExtra = await f.run({}, { prompt, extra: ['--instructions-file', extraFile] });
  assert.equal(field(missingWithExtra.stderr, 'code'), 'installedRuntimeMissing');
  assert.equal(missingWithExtra.run, undefined);
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
});

// Test Value Gate: malformed explicit instructions must fail before creating a
// run or launching the adapter. The installed default remains available.
test('installed run rejects unusable explicit instructions without falling back', { timeout: testTimeoutMs }, async (t) => {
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
    const rejected = await f.run({}, { extra: ['--instructions-file', name] });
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
test('installed run composes multiple instructions files in order and enforces shared budget and fail-closed validation', { timeout: testTimeoutMs }, async (t) => {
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
  const multi = await f.run({ finishImmediately: true }, {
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
  const exact = await f.run({ finishImmediately: true }, {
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

  const overByOne = await f.run({}, {
    prompt,
    cwd: f.directory,
    extra: ['--instructions-file', 'part-a.md', '--instructions-file', 'part-b-over.md'],
  });
  assert.equal(field(overByOne.stderr, 'code'), 'instructionsTooLarge');
  assert.match(overByOne.stderr, /--instructions-file #2/);
  assert.equal(overByOne.run, undefined);

  // Previous file leaves <= 2 bytes remaining: second file must still report instructionsTooLarge, not installedRuntimeMissing.
  const noRoomForSecond = await f.run({}, {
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
    const rejected = await f.run({}, {
      prompt,
      cwd: f.directory,
      extra: ['--instructions-file', 'first.md', '--instructions-file', bad],
    });
    assert.equal(rejected.code, 2, bad);
    assert.equal(field(rejected.stderr, 'code'), 'instructionsInvalid', bad);
    assert.match(rejected.stderr, /--instructions-file #2/, bad);
    assert.equal(rejected.run, undefined, bad);
  }
  const hyphenSecond = await f.run({}, {
    prompt,
    cwd: f.directory,
    extra: ['--instructions-file', 'first.md', '--instructions-file', '-'],
  });
  assert.equal(hyphenSecond.code, 2);
  assert.equal(field(hyphenSecond.stderr, 'code'), 'argumentsInvalid');
  assert.equal(hyphenSecond.run, undefined);

  // >16 repeated entries fail argument parsing (exit 2, argumentsInvalid).
  const tooMany = await f.run({}, {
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
// pass exact managed-command argv, and send executor args only in the v8 frame.
test('plugin execution retains the fixed host and v8 arguments after run exits', { timeout: testTimeoutMs }, async (t) => {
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
  const started = await f.run({ echo: true }, { env: { AW_COMMAND_HOST: JSON.stringify(host) } });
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
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read'); assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Complete final answer.']);
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\n');
});

// Test Value Gate: one caller can gather terminal evidence for multiple runs
// without embedding either answer or dropping readable runs on a stale handle.
test('multi-target wait distinguishes any, all, timeout and unavailable runs', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const a = await f.run({ finishImmediately: true, finalText: 'A complete.' }, { extra: ['--name', 'duplicate'] });
  const b = await f.run({ finalText: 'B complete.' }, { extra: ['--name', 'duplicate'] });
  await f.stopped(a.run);
  await f.initialized(b);
  const args = ['wait', '--run', a.run, '--run', b.run, '--json'];
  const any = await f.command(args);
  assert.equal(any.code, 0);
  assert.deepEqual(JSON.parse(any.stdout).runs.map(({ run, state }) => [run, state]), [[a.run, 'completed'], [b.run, 'running']]);
  const compact = await f.command(args.slice(0, -1));
  successful(compact, 'wait');
  assert.equal(compact.stdout.split('\n')[0], 'wait mode=any status=ready');
  assert.equal(compact.stdout.split('\n')[2], `run ${b.run} name=duplicate state=running resume=false`);
  const timeout = JSON.parse((await f.command([...args, '--mode', 'all', '--wait-ms', '0'])).stdout);
  assert.equal(timeout.status, 'timeout');
  assert.equal(timeout.runs[0].bytes, Buffer.byteLength('A complete.'));
  assert.ok(path.isAbsolute(timeout.runs[0].path));
  assert.ok(timeout.runs.every((receipt) => receipt.text === undefined));
  const waiting = f.command([...args, '--mode', 'all']);
  await b.finish();
  const settled = await waiting;
  assert.equal(settled.code, 0);
  const data = JSON.parse(settled.stdout);
  assert.equal(data.status, 'settled');
  assert.deepEqual(data.runs.map(({ state }) => state), ['completed', 'completed']);
  assert.ok(data.runs.every((receipt) => receipt.text === undefined));
  const mixed = await f.command(['wait', '--run', 'unavailable', '--run', b.run, '--json']);
  assert.equal(mixed.code, 1);
  assert.equal(JSON.parse(mixed.stdout).runs[0].code, 'runUnavailable');
  assert.equal(JSON.parse(mixed.stdout).runs[1].path, data.runs[1].path);
});

// Test Value Gate: unsupported capability and an explicit deadline must remain
// independent from the parent wait window and never launch a second backend.
test('unsupported communication rejects send and explicit deadline stops one backend', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const clock = await f.clock(['worker']);
  const deadlineMs = 1200;
  const started = await f.run({ communication: false }, { extra: ['--deadline-ms', String(deadlineMs)], env: clock.environment });
  await f.initialized(started);
  const observed = await started.observed();
  assert.deepEqual(observed.request.execution, { executor: 'fixture' });
  assert.equal(observed.request.run.deadlineAt, clock.origin + deadlineMs);
  await clock.advance(deadlineMs - 1);
  const read = await f.command(['read', '--run', started.run]);
  assert.equal(field(read.stdout, 'communication'), 'unsupported');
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
// result after a parent has read the corresponding process event.
test('completed read retains unresolved input delivery exactly once per receipt', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const started = await f.run({ delivery: 'unknown' });
  await f.initialized(started);
  const input = '  追加检查。\r\nDo not retry automatically.\n';
  await fs.writeFile(path.join(f.workspace, 'reply.txt'), input);
  successful(await f.command(['send', '--run', started.run, '--text-file', 'reply.txt']), 'send');
  await started.inputs(1);
  const notification = await f.command(['wait', '--run', started.run, '--wait-ms', '1000', '--since', '0']);
  successful(notification, 'wait');
  assert.match(notification.stdout, /event .*status=unknown/);
  assert.deepEqual(blocks(notification.stdout, 'INPUT'), [input]);
  await started.finish(); await f.waitTerminal(started.run);
  for (let index = 0; index < 2; index++) {
    const result = await f.command(['read', '--run', started.run]);
    successful(result, 'read');
    assert.equal(field(result.stdout, 'state'), 'completed');
    assert.match(result.stdout, /event .*status=unknown/);
    assert.deepEqual(blocks(result.stdout, 'INPUT'), [input]);
  }
  assert.equal((await started.inputs(1)).length, 1);
});

// Test Value Gate: the installed CLI must map syntax and stdin rejection to exit
// 2 without starting a generation, scanning runs or creating an output path.
test('installed CLI rejects invalid arguments and stdin before side effects', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const unsupported = await f.command(['start']);
  assert.equal(unsupported.code, 2); assert.equal(field(unsupported.stderr, 'code'), 'operationUnsupported');
  for (const args of [['read', '--run', 'handle', '--export'], ['read', '--run', 'handle', '--export', '--output-file', 'must-not-exist']]) {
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
    const rejected = await f.command(['run', ...args, '--prompt', 'must not start']);
    assert.equal(rejected.code, 2); assert.equal(field(rejected.stderr, 'code'), code);
  }
  const entry = f.snapshot.values.subagentCommands[0];
  for (const [registry, code] of [
    [[entry, { ...entry }], 'registryInvalid'],
    [[{ ...entry, title: 'Legacy title' }], 'executorInvalid'],
    [[{ ...entry, key: 'native' }, entry], 'registryInvalid'],
  ]) {
    f.snapshot.values.subagentCommands = registry; await f.save();
    const rejected = await f.command(['run', '--executor', 'fixture', '--prompt', 'must not start']);
    assert.equal(rejected.code, 2); assert.equal(field(rejected.stderr, 'code'), code);
  }
  f.snapshot.values.subagentCommands = [entry]; await f.save();
  const prompt = await f.command(['run', '--executor', 'fixture', '--workspace', f.workspace, '--prompt', '-'], { stdin: Buffer.from([0xff]) });
  assert.equal(prompt.code, 2); assert.equal(field(prompt.stderr, 'code'), 'promptInvalid');
  const message = await f.command(['send', '--run', 'handle', '--text', '-'], { stdin: Buffer.from([0]) });
  assert.equal(message.code, 2); assert.equal(field(message.stderr, 'code'), 'messageInvalid');
  assert.equal((await f.command(['--help'])).code, 0);
  assert.equal(await fs.stat(f.generations).catch(() => null), null); assert.deepEqual(await fs.readdir(f.temporaryRoot), []);
  assert.equal(await fs.stat(path.join(f.workspace, 'must-not-exist')).catch(() => null), null);
});

// Test Value Gate: installed configuration must carry explicit false through
// plan, runner, worker and wire while public send and lifecycle remain correct.
test('installed communication opt-outs reject send and preserve result, resume and stop', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const refused = await f.run({}, { extra: ['--interactive'] });
  assert.equal(refused.code, 2);
  assert.equal(field(refused.stderr, 'code'), 'argumentsInvalid');
  assert.equal(refused.run, undefined);
  assert.equal(await fs.stat(f.generations).catch(() => null), null);
  const optedOut = await f.run({ finishImmediately: true }, { extra: ['--no-interactive'] });
  await f.initialized(optedOut);
  assert.equal((await optedOut.observed()).request.communication, false);
  await f.stopped(optedOut.run);
  f.snapshot.values.subagentCommands[0].communication = false; await f.save();
  const started = await f.run({ resume: true }); await f.initialized(started);
  const observed = await started.observed();
  assert.equal(observed.request.communication, false);
  assert.equal(observed.request.runtime.communication, undefined);
  assert.equal(observed.request.runtime.toolkit, undefined);
  const ready = await f.command(['wait', '--run', started.run, '--wait-ms', '0']);
  assert.equal(field(ready.stdout, 'communication'), undefined);
  const json = await f.command(['read', '--run', started.run, '--meta', '--json']);
  assert.equal(JSON.parse(json.stdout).communication, false);
  assert.equal(field(ready.stdout, 'communication_status'), undefined);
  assert.equal(field(ready.stdout, 'communication_transport'), undefined);
  const rejected = await f.command(['send', '--run', started.run, '--text', 'Do not submit.']);
  assert.equal(rejected.code, 1); assert.equal(field(rejected.stderr, 'code'), 'communicationDisabled');
  await started.finish(); await f.waitTerminal(started.run);
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read'); assert.deepEqual(blocks(result.stdout, 'FINAL'), ['Complete final answer.']);
  successful(await f.command(['stop', '--run', started.run]), 'stop');
  const resumed = await f.resume(started, 'Continue without communication.', { resume: true, finishImmediately: true });
  await f.initialized(resumed);
  assert.equal((await resumed.observed()).request.communication, false);
  await f.stopped(started.run);
});

// Test Value Gate: command communication must retain process messages and a
// completed result while rejecting parent input after the run has closed.
test('completed command communication retains its question and final result', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const finalText = 'Unfinished: the required parent answer is not available.';
  const started = await f.run({ descriptor: { status: 'enabled', transport: 'command', passiveDelivery: 'turn-boundary' }, messages: ['Which target is required?'], finishImmediately: true, finalText });
  await f.initialized(started); await f.waitTerminal(started.run);
  const result = await f.command(['read', '--run', started.run]);
  successful(result, 'read'); assert.equal(field(result.stdout, 'state'), 'completed');
  assert.deepEqual(blocks(result.stdout, 'MESSAGE'), ['Which target is required?']);
  assert.deepEqual(blocks(result.stdout, 'FINAL'), [finalText]);
  const send = await f.command(['send', '--run', started.run, '--text', 'A late answer.']);
  assert.equal(send.code, 1); assert.equal(field(send.stderr, 'code'), 'runEnded');
});

const require = createRequire(import.meta.url);
const acpAgentFixture = require.resolve('./fixtures/acp-agent.mjs');

test('installed ACP v1 can receive again in a second turn without ACP updates', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  f.snapshot.values.subagentCommands = [{
    key: 'fixture', adapter: 'acp', acpPreset: 'custom', acpCommand: process.execPath,
    args: [acpAgentFixture],
  }];
  await f.save();
  const waitMs = windows ? '30000' : '7500';
  for (const secondTurnEvidence of ['bridge', 'receive']) {
    const stateDir = path.join(f.directory, secondTurnEvidence);
    await fs.mkdir(stateDir);
    const started = await f.run({}, { env: {
      ACP_TEST_TRACE: path.join(stateDir, 'acp.jsonl'),
      ACP_TEST_CASE: JSON.stringify({ version: 1, bridge: 'passive', secondTurnEvidence }),
    } });
    successful(started, 'run');
    const { directory } = await f.evidence(started.run);
    const waitArgs = ['wait', '--run', started.run, '--wait-ms', waitMs];
    const first = await f.command([...waitArgs, '--since', '0']);
    assert.deepEqual(blocks(first.stdout, 'MESSAGE'), ['blocked on the parent'], first.stdout + first.stderr);
    successful(await f.command(['send', '--run', started.run, '--text', 'Start another turn.']), 'send');
    await fs.writeFile(path.join(stateDir, 'finish-turn-1.flag'), '');

    const second = await f.command(waitArgs);
    successful(second, 'wait');
    assert.equal(field(second.stdout, 'awaiting_parent'), 'true');
    assert.deepEqual(blocks(second.stdout, 'MESSAGE'), secondTurnEvidence === 'bridge' ? ['Question from turn two'] : []);
    await assert.rejects(fs.access(path.join(directory, 'answer.md')), { code: 'ENOENT' });
    successful(await f.command(['send', '--run', started.run, '--text', 'Answer from the parent.']), 'send');
    const { result, snapshot } = await f.stopped(started.run);
    assert.equal(result.state, 'completed');
    assert.equal(snapshot.awaitingParent, false);
    assert.equal(await fs.readFile(path.join(directory, 'answer.md'), 'utf8'), 'Answer from the parent.');
  }
});

test('wait ignores stale awaiting flags outside running and closing clears a live receive', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const started = await f.run({ readyGate: true, closingBeforeGate: true, answerGate: true });
  successful(started, 'run');
  const observed = await started.observed();
  const wait = (...options) => f.command(['wait', '--run', started.run, '--json', ...options]);
  const checkStaleFlag = async (state) => {
    const { directory, snapshot } = await f.evidence(started.run);
    assert.equal(snapshot.state, state);
    assert.equal(snapshot.awaitingParent, false);
    const target = path.join(directory, 'snapshot.json');
    await fs.writeFile(target, JSON.stringify({ ...snapshot, awaitingParent: true }));
    try {
      const receipt = await wait('--wait-ms', '0');
      const data = JSON.parse(receipt.stdout);
      assert.equal(data.status, 'timeout');
      assert.equal(data.runs[0].state, state);
      assert.equal(data.runs[0].awaiting_parent, undefined);
    } finally {
      await fs.writeFile(target, JSON.stringify(snapshot));
    }
  };
  await checkStaleFlag('starting');
  await f.initialized(started);

  const { command, args } = observed.request.runtime.communication.script;
  const receive = spawn(command, [...args, 'receive'], { cwd: f.workspace, stdio: 'ignore', windowsHide: true });
  const closed = new Promise((resolve, reject) => { receive.once('close', resolve); receive.once('error', reject); });
  t.after(() => { if (receive.exitCode === null) receive.kill(); });
  assert.equal(JSON.parse((await wait('--wait-ms', windows ? '30000' : '5000')).stdout).runs[0].awaiting_parent, true);
  await started.finish();
  await eventually(async () => (await f.evidence(started.run)).snapshot.state === 'closing', 'worker enters closing');
  await checkStaleFlag('closing');
  assert.equal(await closed, 0);
  await fs.writeFile(path.join(started.runDirectory, 'answer'), '');
  assert.equal((await f.stopped(started.run)).snapshot.awaitingParent, false);
});

// Test Value Gate: a zero-bridge plugin adapter mounts worker-owned
// start.runtime.communication.mcpServer verbatim and coordinates turn-boundary
// follow-ups solely via idle/drain without implementing MCP or file-bridge code.
test('worker-owned communication channel serves MCP tools and idle/drain turn-boundary end-to-end', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const other = await f.run({ readyGate: true, communication: false });
  const runStateDir = path.join(f.directory, 'zero-bridge-state');
  await fs.mkdir(runStateDir);
  const preload = path.join(f.directory, 'observe-outbox-unlink.mjs');
  await fs.writeFile(preload, `
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
if (path.basename(process.argv[1] ?? '') === 'worker.mjs') {
  const unlink = fs.unlink;
  const stateDir = process.env.ZERO_BRIDGE_STATE;
  let observed = false;
  fs.unlink = async (target) => {
    const parent = path.dirname(target);
    if (!observed && path.basename(parent) === 'outbox' && path.extname(target) === '.json') {
      observed = true;
      const snapshot = await fs.readFile(path.join(path.dirname(parent), 'snapshot.json'), 'utf8');
      await fs.writeFile(path.join(stateDir, 'before-unlink.json'), snapshot);
      while (!await fs.stat(path.join(stateDir, 'release-outbox')).catch(() => null)) await delay(10);
    }
    return unlink(target);
  };
}
`);
  const thinAdapter = path.join(f.directory, 'zero-bridge-adapter.mjs');
  await fs.writeFile(thinAdapter, String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const stateDir = process.env.ZERO_BRIDGE_STATE;
const emit = (frame) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ protocolVersion: 8, ...frame }) + '\n', (error) => (error ? reject(error) : resolve()));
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
            resume: { status: 'unsupported' }, recovery: { status: 'unsupported' },
          },
        },
      });
      const sent = await callMcp('tools/call', { name: 'send_parent', arguments: { text: 'Need parent clarification via worker MCP.' } });
      if (sent.result.isError) throw new Error('send_parent failed: ' + JSON.stringify(sent));
      const receive = async () => {
        const received = await callMcp('tools/call', { name: 'receive_parent', arguments: { timeoutMs: 180000 } });
        const raw = received.result.content[0].text;
        const match = /^receive_parent: received\nBEGIN_MESSAGE:([0-9a-f]{8})\n([\s\S]*)\nEND_MESSAGE:\1\n$/.exec(raw);
        if (!match) throw new Error('Unexpected receive_parent response: ' + raw);
        return match[2];
      };
      const midTurn = await receive();
      await fs.writeFile(path.join(stateDir, 'first-response'), '');
      const second = await callMcp('tools/call', { name: 'send_parent', arguments: { text: 'Need a second clarification.' } });
      if (second.result.isError) throw new Error('send_parent failed: ' + JSON.stringify(second));
      const followUp = await receive();
      await fs.writeFile(path.join(stateDir, 'midturn.json'), JSON.stringify({ midTurn, followUp }));
      await waitFile('end-turn-1');
      await emit({ type: 'message', text: 'A question that arrived after the reply was queued.' });
      await emit({ type: 'idle' });
      const turn2Signal = await nextTurnOrDrain();
      if (turn2Signal.type !== 'message') throw new Error('Expected message after first idle, got ' + turn2Signal.type);
      await emit({ type: 'delivery', id: turn2Signal.id, status: 'submitted' });
      const lateReply = await receive();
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
        text: JSON.stringify({ midTurn, followUp, turn2: turn2Signal.text, lateReply }),
      });
      process.exit(0);
    })().catch(async (error) => {
      process.stderr.write(String(error?.stack ?? error) + '\n');
      await stopMcp().catch(() => {});
      process.exit(1);
    });
  } else if (frame.type === 'message') {
    void fs.appendFile(path.join(stateDir, 'v8-messages.jsonl'), JSON.stringify(frame) + '\n');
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
  const env = { AW_COMMAND_HOST: JSON.stringify(host), ZERO_BRIDGE_STATE: runStateDir, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
  const waitMs = windows ? '30000' : '10000';
  const started = await f.run({}, { env, extra: ['--wait-ms', waitMs] });
  successful(started, 'run');
  assert.equal(field(started.stdout, 'state'), 'running');
  assert.equal(field(started.stdout, 'awaiting_parent'), 'true');
  assert.equal(field(started.stdout, 'next_since'), '1');
  assert.deepEqual(blocks(started.stdout, 'MESSAGE'), ['Need parent clarification via worker MCP.']);
  const wait = async (options = []) => {
    const response = await f.command(['wait', '--run', started.run, '--wait-ms', waitMs, ...options], { env });
    successful(response, 'wait');
    assert.equal(field(response.stdout, 'status'), 'events');
    return response.stdout;
  };
  for (const options of [[], ['--mode', 'all', '--run', other.run], []]) {
    const output = await wait(options);
    assert.equal(field(output, 'awaiting_parent'), 'true');
    assert.equal(field(output, 'next_since'), '1');
    assert.deepEqual(blocks(output, 'MESSAGE'), ['Need parent clarification via worker MCP.']);
  }
  const missing = 'aw8-' + 'z'.repeat(11) + '-' + 'z'.repeat(22);
  for (const mode of ['any', 'all']) {
    const mixed = await f.command(['wait', '--run', started.run, '--run', missing, '--mode', mode, '--wait-ms', '0', '--json'], { env });
    assert.equal(mixed.code, 1);
    const receipt = JSON.parse(mixed.stdout);
    assert.equal(receipt.status, 'events');
    assert.equal(receipt.runs[0].awaiting_parent, true);
    assert.equal(receipt.runs[1].code, 'runUnavailable');
  }
  try {
    successful(await f.command(['send', '--run', started.run, '--text', '-'], { env, stdin: 'Mid-turn reply via MCP.' }), 'send');
    const beforeUnlink = await eventually(async () => JSON.parse(await fs.readFile(path.join(runStateDir, 'before-unlink.json'), 'utf8')),
      'delivery snapshot before outbox unlink');
    assert.equal(beforeUnlink.awaitingParent, false);
    assert.equal(beforeUnlink.lastDeliveredSeq, 1);
    await eventually(() => fs.stat(path.join(runStateDir, 'first-response')), 'child observing its receive response');
    const pending = await f.command(['wait', '--run', started.run, '--wait-ms', '0'], { env });
    successful(pending, 'wait');
    assert.equal(field(pending.stdout, 'status'), 'timeout');
    assert.deepEqual(blocks(pending.stdout, 'MESSAGE'), []);
  } finally { await fs.writeFile(path.join(runStateDir, 'release-outbox'), ''); }
  const followUp = await wait();
  assert.equal(field(followUp, 'awaiting_parent'), 'true');
  assert.equal(field(followUp, 'next_since'), '2');
  assert.deepEqual(blocks(followUp, 'MESSAGE'), ['Need a second clarification.']);
  const replay = await wait(['--since', '0']);
  assert.equal(field(replay, 'awaiting_parent'), undefined);
  assert.deepEqual(blocks(replay, 'MESSAGE'), ['Need parent clarification via worker MCP.', 'Need a second clarification.']);
  assert.deepEqual(blocks(await wait(['--since', '1']), 'MESSAGE'), ['Need a second clarification.']);
  successful(await f.command(['send', '--run', started.run, '--text', 'Second MCP reply.'], { env }), 'send');
  const midTurnObserved = await eventually(
    async () => JSON.parse(await fs.readFile(path.join(runStateDir, 'midturn.json'), 'utf8')),
    'mid-turn MCP receive_parent',
  );
  assert.equal(midTurnObserved.midTurn, 'Mid-turn reply via MCP.');
  assert.equal(midTurnObserved.followUp, 'Second MCP reply.');
  const noWake = await f.command(['wait', '--run', started.run, '--wait-ms', '0'], { env });
  assert.equal(field(noWake.stdout, 'status'), 'timeout');
  assert.equal(field(noWake.stdout, 'state'), 'running');
  assert.equal(field(noWake.stdout, 'awaiting_parent'), undefined);
  // Send a second parent message while Turn 1 is still active (no receive_parent waiting).
  // Worker must hold it until the adapter emits idle!
  successful(await f.command(['send', '--run', started.run, '--text', 'Turn-2 follow-up via idle.'], { env }), 'send');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(await fs.stat(path.join(runStateDir, 'v8-messages.jsonl')).catch(() => null), null);
  await fs.writeFile(path.join(runStateDir, 'end-turn-1'), '');
  const lateQuestion = await wait();
  assert.equal(field(lateQuestion, 'awaiting_parent'), 'true');
  assert.equal(field(lateQuestion, 'next_since'), '3');
  assert.deepEqual(blocks(lateQuestion, 'MESSAGE'), ['A question that arrived after the reply was queued.']);
  successful(await f.command(['send', '--run', started.run, '--text', 'Answer the new question.'], { env }), 'send');
  await f.waitTerminal(started.run);
  const result = await f.command(['read', '--run', started.run], { env });
  successful(result, 'read');
  assert.equal(field(result.stdout, 'state'), 'completed');
  assert.deepEqual(JSON.parse(blocks(result.stdout, 'FINAL')[0]), {
    midTurn: 'Mid-turn reply via MCP.',
    followUp: 'Second MCP reply.',
    turn2: 'Turn-2 follow-up via idle.',
    lateReply: 'Answer the new question.',
  });
  const evidence = await f.stopped(started.run);
  assert.equal(await fs.stat(path.join(evidence.directory, 'bridge')).catch(() => null), null);
});

test('legacy outbox records without ackSeq fall back to 0 instead of swallowing later questions', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const started = await f.run({
    readyGate: true,
    descriptor: { status: 'enabled', transport: 'command', passiveDelivery: 'none' },
  });
  successful(started, 'run');
  const observed = await started.observed();
  await f.initialized(started);
  const { directory } = await f.evidence(started.run);
  const legacyId = 'a'.repeat(32);
  await fs.writeFile(
    path.join(directory, 'outbox', `${String(Date.now()).padStart(16, '0')}-0-${legacyId}.json`),
    JSON.stringify({ id: legacyId, text: 'Legacy reply without ackSeq', phase: 'queued' }),
    { mode: 0o600 },
  );
  const { command, args } = observed.request.runtime.communication.script;
  const runBridge = (bridgeArgs) => new Promise((resolve, reject) => {
    const child = spawn(command, [...args, ...bridgeArgs], { cwd: f.workspace, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout }));
  });
  const sent = await runBridge(['send', '--text', 'Question after legacy enqueue']);
  assert.equal(sent.code, 0);
  const first = await runBridge(['receive', '--timeout-ms', windows ? '30000' : '5000']);
  assert.equal(first.code, 0);
  assert.match(first.stdout, /Legacy reply without ackSeq/);
  const second = spawn(command, [...args, 'receive', '--timeout-ms', windows ? '30000' : '5000'], {
    cwd: f.workspace, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const secondDone = new Promise((resolve, reject) => { second.once('close', resolve); second.once('error', reject); });
  t.after(() => { if (second.exitCode === null) second.kill(); });
  const woke = await f.command(['wait', '--run', started.run, '--wait-ms', windows ? '30000' : '5000']);
  successful(woke, 'wait');
  assert.equal(field(woke.stdout, 'status'), 'events');
  assert.equal(field(woke.stdout, 'awaiting_parent'), 'true');
  assert.deepEqual(blocks(woke.stdout, 'MESSAGE'), ['Question after legacy enqueue']);
  assert.equal((await f.evidence(started.run)).snapshot.lastDeliveredSeq, 0);
  successful(await f.command(['send', '--run', started.run, '--text', 'Second reply']), 'send');
  assert.equal(await secondDone, 0);
  await started.finish();
  assert.equal((await f.stopped(started.run)).result.state, 'completed');
});

// Test Value Gate: a legal in-flight adapter delivery arriving after worker bridge
// cancellation or closing must settle gaps/outbox with the actual adapter evidence,
// preserve cancelled/completed outcomes, invalidate superseded turn answers (without
// deleting a fresh turn-2 draft or being fooled by repeated identical turnIds), and
// fall back to unknown/inputDeliveryUnknown only when no delivery arrives before exit.
test('in-flight delivery after bridge close settles real evidence, preserves outcomes and invalidates superseded answers', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const readBinding = async (directory) => JSON.parse(await fs.readFile(path.join(directory, 'binding.json'), 'utf8'));
  const readGaps = async (directory) => {
    const dir = path.join(directory, 'gaps');
    const names = (await fs.readdir(dir).catch(() => [])).sort();
    return Promise.all(names.map(async (name) => JSON.parse(await fs.readFile(path.join(dir, name), 'utf8'))));
  };

  // Case 1: requested stop during an in-flight submitted delivery after a complete turn-1 answer.
  // Legal submitted delivery removes the parent body (no gap) and invalidates turn-1 answer/turnId.
  const cancelled = await f.run({
    resume: true,
    turnId: 'turn-1',
    initialTurnFrames: [{ type: 'answer', text: 'Turn 1 complete.', turnId: 'turn-1' }],
    deferDelivery: 'onStop',
    delivery: 'submitted',
  });
  await f.initialized(cancelled);
  successful(await f.command(['send', '--run', cancelled.run, '--text', 'Turn 2 input before stop.']), 'send');
  await cancelled.inputs(1);
  const stopResult = await f.command(['stop', '--run', cancelled.run]);
  successful(stopResult, 'stop');
  const cancelledEvidence = await f.stopped(cancelled.run);
  assert.equal(cancelledEvidence.result.state, 'cancelled');
  assert.equal(cancelledEvidence.result.remoteStopConfirmed, true);
  assert.equal(cancelledEvidence.result.answerKind, 'missing');
  assert.equal((await readBinding(cancelledEvidence.directory)).turnId, undefined);
  assert.equal(await fs.stat(path.join(cancelledEvidence.directory, 'answer.md')).catch(() => null), null);
  assert.deepEqual(await readGaps(cancelledEvidence.directory), []);
  const cancelledRead = await f.command(['read', '--run', cancelled.run]);
  successful(cancelledRead, 'read');
  assert.equal(field(cancelledRead.stdout, 'state'), 'cancelled');
  assert.equal(field(cancelledRead.stdout, 'answer'), 'missing');
  assert.doesNotMatch(cancelledRead.stdout, /inputDeliveryUnknown|Turn 2 input before stop\./);

  // Case 2: requested stop during an in-flight notSubmitted delivery keeps turn-1 answer/turnId
  // and records the exact notSubmitted/runClosed gap rather than unknown.
  const notSubmitted = await f.run({
    resume: true,
    turnId: 'turn-1',
    initialTurnFrames: [{ type: 'answer', text: 'Turn 1 retained.', turnId: 'turn-1' }],
    deferDelivery: 'onStop',
    delivery: 'notSubmitted',
    deliveryCode: 'runClosed',
  });
  await f.initialized(notSubmitted);
  successful(await f.command(['send', '--run', notSubmitted.run, '--text', 'Turn 2 unsubmitted input.']), 'send');
  await notSubmitted.inputs(1);
  successful(await f.command(['stop', '--run', notSubmitted.run]), 'stop');
  const retainedEvidence = await f.stopped(notSubmitted.run);
  assert.equal(retainedEvidence.result.state, 'cancelled');
  assert.equal(retainedEvidence.result.remoteStopConfirmed, true);
  assert.equal(retainedEvidence.result.answerKind, 'complete');
  assert.equal((await readBinding(retainedEvidence.directory)).turnId, 'turn-1');
  assert.equal(await fs.readFile(path.join(retainedEvidence.directory, 'answer.md'), 'utf8'), 'Turn 1 retained.');
  const retainedGaps = await readGaps(retainedEvidence.directory);
  assert.equal(retainedGaps.length, 1);
  assert.equal(retainedGaps[0].status, 'notSubmitted');
  assert.equal(retainedGaps[0].code, 'runClosed');
  const retainedRead = await f.command(['read', '--run', notSubmitted.run]);
  successful(retainedRead, 'read');
  assert.match(retainedRead.stdout, /status=notSubmitted code=runClosed/);
  assert.deepEqual(blocks(retainedRead.stdout, 'INPUT'), ['Turn 2 unsubmitted input.']);

  // Case 3: deadline cancellation during an in-flight submitted delivery preserves cancelled outcome with 0 gaps.
  const clock = await f.clock(['worker']);
  const deadlineMs = 1200;
  const deadlineRun = await f.run(
    { deferDelivery: 'onStop', delivery: 'submitted' },
    { extra: ['--deadline-ms', String(deadlineMs)], env: clock.environment },
  );
  await f.initialized(deadlineRun);
  successful(await f.command(['send', '--run', deadlineRun.run, '--text', 'Input before deadline.'], { env: clock.environment }), 'send');
  await deadlineRun.inputs(1);
  await clock.advance(deadlineMs);
  const deadlineEvidence = await f.stopped(deadlineRun.run);
  assert.equal(deadlineEvidence.result.state, 'cancelled');
  assert.equal(deadlineEvidence.result.remoteStopConfirmed, true);
  assert.deepEqual(await readGaps(deadlineEvidence.directory), []);

  // Case 4: closing(completed) interleaved with in-flight message followed by legal delivery(notSubmitted/runClosed).
  const completed = await f.run({
    deferDelivery: 'afterClosing',
    delivery: 'notSubmitted',
    deliveryCode: 'runClosed',
    finalText: 'Completed cleanly.',
  });
  await f.initialized(completed);
  successful(await f.command(['send', '--run', completed.run, '--text', 'Late follow-up racing closing.']), 'send');
  await completed.inputs(1);
  await completed.finish();
  const completedEvidence = await f.stopped(completed.run);
  assert.equal(completedEvidence.result.state, 'completed');
  assert.equal(completedEvidence.result.answerKind, 'complete');
  const completedGaps = await readGaps(completedEvidence.directory);
  assert.equal(completedGaps.length, 1);
  assert.equal(completedGaps[0].status, 'notSubmitted');
  assert.equal(completedGaps[0].code, 'runClosed');
  const completedRead = await f.command(['read', '--run', completed.run]);
  successful(completedRead, 'read');
  assert.equal(field(completedRead.stdout, 'state'), 'completed');
  assert.deepEqual(blocks(completedRead.stdout, 'FINAL'), ['Completed cleanly.']);
  assert.match(completedRead.stdout, /status=notSubmitted code=runClosed/);

  // Case 5: adapter exits during stop without sending any delivery -> retains unknown/inputDeliveryUnknown gap.
  const noDelivery = await f.run({
    deferDelivery: 'never',
  });
  await f.initialized(noDelivery);
  successful(await f.command(['send', '--run', noDelivery.run, '--text', 'Unconfirmed input on exit.']), 'send');
  await noDelivery.inputs(1);
  successful(await f.command(['stop', '--run', noDelivery.run]), 'stop');
  const noDeliveryEvidence = await f.stopped(noDelivery.run);
  assert.equal(noDeliveryEvidence.result.state, 'cancelled');
  const noDeliveryGaps = await readGaps(noDeliveryEvidence.directory);
  assert.equal(noDeliveryGaps.length, 1);
  assert.equal(noDeliveryGaps[0].status, 'unknown');
  assert.equal(noDeliveryGaps[0].code, 'inputDeliveryUnknown');
  const noDeliveryRead = await f.command(['read', '--run', noDelivery.run]);
  successful(noDeliveryRead, 'read');
  assert.match(noDeliveryRead.stdout, /status=unknown code=inputDeliveryUnknown/);

  // Case 6: repeating the identical turnId before late submitted must still invalidate turn-1 answer and turnId.
  const repeatedTurn = await f.run({
    resume: true,
    turnId: 'turn-1',
    initialTurnFrames: [{ type: 'answer', text: 'Turn 1 answer.', turnId: 'turn-1' }],
    beforeDelivery: [{ type: 'binding', sessionId: 'fixture-session', turnId: 'turn-1' }],
    deferDelivery: 'onStop',
    delivery: 'submitted',
  });
  await f.initialized(repeatedTurn);
  await repeatedTurn.published();
  successful(await f.command(['send', '--run', repeatedTurn.run, '--text', 'Turn 2 input with repeated binding.']), 'send');
  await repeatedTurn.inputs(1);
  successful(await f.command(['stop', '--run', repeatedTurn.run]), 'stop');
  const repeatedEvidence = await f.stopped(repeatedTurn.run);
  assert.equal(repeatedEvidence.result.state, 'cancelled');
  assert.equal(repeatedEvidence.result.answerKind, 'missing');
  assert.equal((await readBinding(repeatedEvidence.directory)).turnId, undefined);
  assert.equal(await fs.stat(path.join(repeatedEvidence.directory, 'answer.md')).catch(() => null), null);
  assert.deepEqual(await readGaps(repeatedEvidence.directory), []);

  // Case 7: a fresh turn-2 draft saved before stop+submitted survives turn-1 answer invalidation.
  const freshDraft = await f.run({
    resume: true,
    turnId: 'turn-1',
    initialTurnFrames: [{ type: 'answer', text: 'Turn 1 answer.', turnId: 'turn-1' }],
    beforeDelivery: [{ type: 'draft', text: 'Turn 2 partial draft.' }],
    deferDelivery: 'onStop',
    delivery: 'submitted',
  });
  await f.initialized(freshDraft);
  await freshDraft.published();
  successful(await f.command(['send', '--run', freshDraft.run, '--text', 'Turn 2 input producing draft.']), 'send');
  await freshDraft.inputs(1);
  const freshDraftDir = (await f.evidence(freshDraft.run)).directory;
  await eventually(
    async () => await fs.readFile(path.join(freshDraftDir, 'draft.md'), 'utf8').catch(() => null) === 'Turn 2 partial draft.',
    'turn-2 draft saved',
  );
  successful(await f.command(['stop', '--run', freshDraft.run]), 'stop');
  const freshDraftEvidence = await f.stopped(freshDraft.run);
  assert.equal(freshDraftEvidence.result.state, 'cancelled');
  assert.equal(freshDraftEvidence.result.answerKind, 'draft');
  assert.equal((await readBinding(freshDraftEvidence.directory)).turnId, undefined);
  assert.equal(await fs.stat(path.join(freshDraftEvidence.directory, 'answer.md')).catch(() => null), null);
  assert.equal(await fs.readFile(path.join(freshDraftEvidence.directory, 'draft.md'), 'utf8'), 'Turn 2 partial draft.');
  assert.deepEqual(await readGaps(freshDraftEvidence.directory), []);

  // Case 8: Turn 2 emits only a fresh turnBaseline before stop+submitted; stale turn-1 must be
  // cleared so read --recover cannot return turn-1 as turn-2 while fresh turnBaseline is preserved.
  const baselineOnly = await f.run({
    resume: true,
    recovery: true,
    turnId: 'turn-1',
    initialTurnFrames: [{ type: 'answer', text: 'Turn 1 answer.', turnId: 'turn-1' }],
    beforeDelivery: [{ type: 'binding', turnBaseline: 1796795328848 }],
    deferDelivery: 'onStop',
    delivery: 'submitted',
    recoveryText: 'Turn 1 recovered mistakenly.',
  });
  await f.initialized(baselineOnly);
  await baselineOnly.published();
  successful(await f.command(['send', '--run', baselineOnly.run, '--text', 'Turn 2 with baseline only.']), 'send');
  await baselineOnly.inputs(1);
  successful(await f.command(['stop', '--run', baselineOnly.run]), 'stop');
  const baselineEvidence = await f.stopped(baselineOnly.run);
  assert.equal(baselineEvidence.result.state, 'cancelled');
  assert.equal(baselineEvidence.result.answerKind, 'missing');
  const baselineBinding = await readBinding(baselineEvidence.directory);
  assert.equal(baselineBinding.turnId, undefined);
  assert.equal(baselineBinding.turnBaseline, 1796795328848);
  const recoverAttempt = await f.command(['read', '--run', baselineOnly.run, '--recover']);
  assert.equal(recoverAttempt.code, 1);
  assert.match(recoverAttempt.stderr, /code=recoveryFailed/);
  assert.doesNotMatch(`${recoverAttempt.stdout}\n${recoverAttempt.stderr}`, /Turn 1 recovered mistakenly\./);

  // Case 9: Turn 2 emits a fresh draft BEFORE binding(turn-2) and stop+submitted; the fresh
  // turn-2 draft must survive turn-1 invalidation triggered by binding(turn-2).
  const draftBeforeBinding = await f.run({
    resume: true,
    turnId: 'turn-1',
    initialTurnFrames: [{ type: 'answer', text: 'Turn 1 answer.', turnId: 'turn-1' }],
    beforeDelivery: [
      { type: 'draft', text: 'Turn 2 draft before binding.' },
      { type: 'binding', turnId: 'turn-2' },
    ],
    deferDelivery: 'onStop',
    delivery: 'submitted',
  });
  await f.initialized(draftBeforeBinding);
  await draftBeforeBinding.published();
  successful(await f.command(['send', '--run', draftBeforeBinding.run, '--text', 'Turn 2 draft then binding.']), 'send');
  await draftBeforeBinding.inputs(1);
  successful(await f.command(['stop', '--run', draftBeforeBinding.run]), 'stop');
  const draftBindingEvidence = await f.stopped(draftBeforeBinding.run);
  assert.equal(draftBindingEvidence.result.state, 'cancelled');
  assert.equal(draftBindingEvidence.result.answerKind, 'draft');
  assert.equal((await readBinding(draftBindingEvidence.directory)).turnId, 'turn-2');
  assert.equal(await fs.readFile(path.join(draftBindingEvidence.directory, 'draft.md'), 'utf8'), 'Turn 2 draft before binding.');
  assert.deepEqual(await readGaps(draftBindingEvidence.directory), []);

  // Case 10: a recoverable single EIO on unlink(answer.md) during submitted delivery must not hang
  // outboxSettles or drop final.json (workerLost); it must still write final.json with runStateUnavailable.
  const eioPreload = path.join(f.directory, 'inject-answer-unlink-eio.mjs');
  await fs.writeFile(eioPreload, `
import fs from 'node:fs/promises';
import path from 'node:path';
if (path.basename(process.argv[1] ?? '') === 'worker.mjs') {
  const originalUnlink = fs.unlink.bind(fs);
  let injected = false;
  fs.unlink = async (target, ...rest) => {
    if (!injected && path.basename(String(target)) === 'answer.md') {
      injected = true;
      const error = new Error('Injected EIO on answer.md');
      error.code = 'EIO';
      throw error;
    }
    return originalUnlink(target, ...rest);
  };
}
`);
  const eioEnv = { NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${pathToFileURL(eioPreload).href}`].filter(Boolean).join(' ') };
  const eioRun = await f.run({
    resume: true,
    turnId: 'turn-1',
    initialTurnFrames: [{ type: 'answer', text: 'First turn.', turnId: 'turn-1' }],
    delivery: 'submitted',
  }, { env: eioEnv });
  await f.initialized(eioRun);
  await eioRun.published();
  successful(await f.command(['send', '--run', eioRun.run, '--text', 'Trigger unlink EIO.'], { env: eioEnv }), 'send');
  await eioRun.inputs(1);
  const eioEvidence = await f.stopped(eioRun.run);
  assert.equal(eioEvidence.result.state, 'unknown');
  assert.equal(eioEvidence.result.code, 'runStateUnavailable');
  assert.equal(eioEvidence.result.localTreeStopped, true);
  assert.equal(eioEvidence.result.backendExitCode, 0);
});

// Test Value Gate: when an in-turn adapter emits delivery(m1) + closing + result in one chunk
// while m2 is already queued in the bridge, worker must not dispatch m2 into a terminal protocol
// and corrupt the clean completion into unknown/adapterInputClosed.
test('same-chunk delivery, closing and result does not dispatch queued second input into a closed protocol', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const stateDir = path.join(f.directory, 'burst-close-state');
  await fs.mkdir(stateDir);
  const burstAdapter = path.join(f.directory, 'burst-close-adapter.mjs');
  await fs.writeFile(burstAdapter, `
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
const stateDir = process.env.BURST_CLOSE_STATE;
const emitRaw = (frames) => new Promise((resolve, reject) => {
  const payload = frames.map((frame) => JSON.stringify({ protocolVersion: 8, ...frame })).join('\\n') + '\\n';
  process.stdout.write(payload, (error) => (error ? reject(error) : resolve()));
});
const lines = readline.createInterface({ input: process.stdin });
let handled = false;
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    void emitRaw([{
      type: 'ready',
      initialization: {
        environment: { status: 'available' },
        capabilities: {
          communication: { status: 'enabled', transport: 'mcp', passiveDelivery: 'in-turn' },
          resume: { status: 'unsupported' },
          recovery: { status: 'unsupported' },
        },
      },
    }]);
  } else if (frame.type === 'message' && !handled) {
    handled = true;
    void (async () => {
      while (!await fs.stat(path.join(stateDir, 'trigger-close')).catch(() => null)) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await emitRaw([
        { type: 'delivery', id: frame.id, status: 'notSubmitted', code: 'runClosed', message: 'Closing cleanly.' },
        { type: 'closing', reason: 'completed' },
        { type: 'result', state: 'completed', generationStarted: true, backendExitCode: 0, text: 'Clean completed answer.' },
      ]);
      process.exit(0);
    })();
  } else if (frame.type === 'stop') {
    process.exit(0);
  }
});
`);
  const cliEntry = path.join(f.directory, 'burst-aw-host.mjs');
  const descriptor = adapterDescriptor(f.directory);
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: f.directory };
  await fs.writeFile(cliEntry, `import { pathToFileURL } from 'node:url';
if (process.argv[3] === 'show') {
  console.log(JSON.stringify({ schemaVersion: 2, command: 'command.show', status: 'success', data: { commands: [${JSON.stringify(descriptor)}], packages: [], changes: [] }, diagnostics: [], nextActions: [] }));
} else {
  process.argv.length = 2;
  await import(${JSON.stringify(pathToFileURL(burstAdapter).href)});
}
`);
  f.snapshot.values.subagentCommands = [{ key: 'fixture', ...pluginBinding }];
  await f.save();

  const env = { AW_COMMAND_HOST: JSON.stringify(host), BURST_CLOSE_STATE: stateDir };
  const started = await f.run({}, { env });
  successful(started, 'run');
  await eventually(async () => (await f.evidence(started.run)).snapshot.ready, 'worker ready');
  successful(await f.command(['send', '--run', started.run, '--text', 'First message m1'], { env }), 'send');
  successful(await f.command(['send', '--run', started.run, '--text', 'Second message m2'], { env }), 'send');
  await eventually(async () => {
    const outboxDir = path.join((await f.evidence(started.run)).directory, 'outbox');
    const files = await fs.readdir(outboxDir);
    if (files.length < 2) return false;
    for (const name of files) {
      if (JSON.parse(await fs.readFile(path.join(outboxDir, name), 'utf8')).phase !== 'writing') return false;
    }
    return true;
  }, 'both messages claimed by worker bridge');
  await fs.writeFile(path.join(stateDir, 'trigger-close'), '');
  await f.waitTerminal(started.run);
  const evidence = await f.stopped(started.run);
  assert.equal(evidence.result.state, 'completed');
  assert.equal(evidence.result.answerKind, 'complete');
  const gapsDir = path.join(evidence.directory, 'gaps');
  const gapFiles = (await fs.readdir(gapsDir)).sort();
  const gaps = await Promise.all(gapFiles.map(async (name) => JSON.parse(await fs.readFile(path.join(gapsDir, name), 'utf8'))));
  assert.equal(gaps.length, 2);
  assert.deepEqual(gaps.map((g) => [g.status, g.code]), [
    ['notSubmitted', 'runClosed'],
    ['notSubmitted', 'runClosed'],
  ]);
});

// Test Value Gate: 40ms poll flushOutbox() and adapter idle flushOutbox() must stay
// serialized via writes so an idle arriving mid-readRecord cannot double-claim the same outbox record.
test('poll flushOutbox and adapter idle serialize outbox reads without duplicate delivery', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const stateDir = path.join(f.directory, 'outbox-overlap-state');
  await fs.mkdir(stateDir);
  const preload = path.join(f.directory, 'observe-outbox-overlap.mjs');
  await fs.writeFile(preload, `
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
if (path.basename(process.argv[1] ?? '') === 'worker.mjs') {
  const open = fs.open;
  const stateDir = process.env.OUTBOX_OVERLAP_STATE;
  const readOnlyFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let active = 0;
  let overlaps = 0;
  let paused = false;
  fs.open = async (target, flags, ...args) => {
    const targetPath = typeof target === 'string' ? target : String(target);
    const isOutboxRead = flags === readOnlyFlags
      && path.basename(path.dirname(targetPath)) === 'outbox'
      && path.extname(targetPath) === '.json';
    if (!isOutboxRead) return open(target, flags, ...args);
    active++;
    if (active > 1) {
      overlaps++;
      await fs.writeFile(path.join(stateDir, 'overlap.json'), JSON.stringify({ overlaps }));
    }
    try {
      const handle = await open(target, flags, ...args);
      if (!paused) {
        paused = true;
        await fs.writeFile(path.join(stateDir, 'outbox-read-started'), '');
        while (!await fs.stat(path.join(stateDir, 'release-outbox-read')).catch(() => null)) await delay(10);
      }
      return handle;
    } finally {
      active--;
    }
  };
}
`);
  const thinAdapter = path.join(f.directory, 'outbox-overlap-adapter.mjs');
  await fs.writeFile(thinAdapter, String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';

const stateDir = process.env.OUTBOX_OVERLAP_STATE;
const emit = (frame) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ protocolVersion: 8, ...frame }) + '\n', (error) => (error ? reject(error) : resolve()));
});
const waitFile = async (name) => {
  const target = path.join(stateDir, name);
  while (true) {
    try { await fs.stat(target); return; } catch {}
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const received = [];
const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    void (async () => {
      await emit({
        type: 'ready',
        initialization: {
          environment: { status: 'available' },
          capabilities: {
            communication: { status: 'enabled', transport: 'mcp', passiveDelivery: 'turn-boundary' },
            resume: { status: 'unsupported' }, recovery: { status: 'unsupported' },
          },
        },
      });
      await waitFile('outbox-read-started');
      await emit({ type: 'idle' });
      await fs.writeFile(path.join(stateDir, 'idle-emitted'), '');
    })().catch((error) => {
      process.stderr.write(String(error?.stack ?? error) + '\n');
      process.exit(1);
    });
  } else if (frame.type === 'message') {
    received.push({ id: frame.id, text: frame.text });
    void (async () => {
      await fs.appendFile(path.join(stateDir, 'messages.jsonl'), JSON.stringify({ id: frame.id, text: frame.text }) + '\n');
      await emit({ type: 'delivery', id: frame.id, status: 'submitted' });
      await emit({ type: 'idle' });
    })();
  } else if (frame.type === 'drain') {
    void (async () => {
      await emit({ type: 'closing', reason: 'completed' });
      await emit({
        type: 'result',
        state: 'completed',
        generationStarted: true,
        backendExitCode: 0,
        text: JSON.stringify(received),
      });
      process.exit(0);
    })();
  } else if (frame.type === 'stop') {
    process.exit(0);
  }
});
`);
  const cliEntry = path.join(f.directory, 'overlap-aw-host.mjs');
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
  const env = {
    AW_COMMAND_HOST: JSON.stringify(host),
    OUTBOX_OVERLAP_STATE: stateDir,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  };
  const started = await f.run({}, { env });
  successful(started, 'run');
  await eventually(async () => {
    const snap = (await f.evidence(started.run)).snapshot;
    if (!snap.ready) throw new Error('not ready');
    return snap;
  }, 'worker ready');
  try {
    successful(await f.command(['send', '--run', started.run, '--text', 'Single turn-boundary follow-up.'], { env }), 'send');
    await eventually(() => fs.stat(path.join(stateDir, 'idle-emitted')), 'adapter idle emitted during outbox read');
    // Hold the first readRecord open briefly after idle is on stdout so an unserialized
    // idle handler would overlap readRecord and double-claim the queued record.
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    await fs.writeFile(path.join(stateDir, 'release-outbox-read'), '');
  }
  await f.waitTerminal(started.run);
  assert.equal(await fs.stat(path.join(stateDir, 'overlap.json')).catch(() => null), null);
  const logged = (await fs.readFile(path.join(stateDir, 'messages.jsonl'), 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(logged.length, 1);
  assert.equal(logged[0].text, 'Single turn-boundary follow-up.');
  const result = await f.command(['read', '--run', started.run], { env });
  successful(result, 'read');
  assert.equal(field(result.stdout, 'state'), 'completed');
  assert.deepEqual(JSON.parse(blocks(result.stdout, 'FINAL')[0]), logged);
  const evidence = await f.stopped(started.run);
  const gaps = await fs.readdir(path.join(evidence.directory, 'gaps')).catch(() => []);
  assert.deepEqual(gaps, []);
});

// Test Value Gate: because Adapter v8 has no reverse ready ACK, a child send_parent
// call can reach worker bridge/ while worker is awaiting saveBinding in ready (Window B)
// or before worker reads ready from adapter stdout (Window A). The bridge must stay
// paused until ready settles, then serve enabled runs and return runClosed on unsupported.
test('worker holds early child bridge requests until ready settles across saveBinding and stdout races', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const waitMs = windows ? '30000' : '10000';
  const waitBudgetMs = windows ? 15000 : 5000;
  const runScenario = async (mode) => {
    const stateDir = path.join(f.directory, `ready-race-${mode}`);
    await fs.mkdir(stateDir);
    const preload = path.join(f.directory, `ready-race-preload-${mode}.mjs`);
    await fs.writeFile(preload, `
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
if (path.basename(process.argv[1] ?? '') === 'worker.mjs' && process.env.READY_RACE_MODE === 'window-b') {
  const open = fs.open;
  let held = false;
  fs.open = async (target, ...rest) => {
    if (!held && typeof target === 'string' && path.basename(target).startsWith('binding.json.') && path.basename(path.dirname(target)) !== 'bridge') {
      held = true;
      const bridgeDir = path.join(path.dirname(target), 'bridge');
      const deadline = Date.now() + ${waitBudgetMs};
      let sawRequest = false;
      while (Date.now() < deadline) {
        const entries = await fs.readdir(bridgeDir).catch(() => []);
        if (entries.some((name) => name.endsWith('.request.json'))) { sawRequest = true; break; }
        await delay(10);
      }
      // Give any unpaused 10ms bridge scanner multiple ticks to race saveBinding.
      await delay(40);
      await fs.writeFile(path.join(process.env.READY_RACE_STATE, 'window-b-observed.json'), JSON.stringify({ hit: true, sawRequest }));
    }
    return open(target, ...rest);
  };
}
`);
    const thinAdapter = path.join(f.directory, `ready-race-adapter-${mode}.mjs`);
    await fs.writeFile(thinAdapter, String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const mode = process.env.READY_RACE_MODE;
const stateDir = process.env.READY_RACE_STATE;
const emit = (frame) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ protocolVersion: 8, ...frame }) + '\n', (error) => (error ? reject(error) : resolve()));
});
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitBridgeRequest = async (bridgeDir) => {
  const deadline = Date.now() + ${waitBudgetMs};
  while (Date.now() < deadline) {
    const entries = await fs.readdir(bridgeDir).catch(() => []);
    if (entries.some((name) => name.endsWith('.request.json'))) return;
    await delay(10);
  }
  throw new Error('Timed out waiting for bridge request file.');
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

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    void (async () => {
      const comm = frame.runtime.communication;
      const bridgeDir = path.dirname(comm.mcpServer.args[2]);
      startMcp(comm.mcpServer);
      await callMcp('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'ready-race', version: '1.0.0' } });
      const readyFrame = {
        type: 'ready',
        initialization: {
          environment: { status: 'available' },
          capabilities: {
            communication: mode === 'unsupported'
              ? { status: 'unsupported' }
              : { status: 'enabled', transport: 'mcp', passiveDelivery: 'none' },
            resume: { status: 'unsupported' },
            recovery: { status: 'unsupported' },
          },
        },
      };
      let sent;
      if (mode === 'window-b') {
        await emit(readyFrame);
        sent = await callMcp('tools/call', { name: 'send_parent', arguments: { text: 'Question during saveBinding.' } });
      } else {
        let settledBeforeReady = false;
        const sentPromise = callMcp('tools/call', { name: 'send_parent', arguments: { text: 'Question before ready reaches stdout.' } });
        void sentPromise.then(() => { settledBeforeReady = true; });
        await waitBridgeRequest(bridgeDir);
        await delay(40);
        await fs.writeFile(path.join(stateDir, 'settled-before-ready.json'), JSON.stringify({ settledBeforeReady }));
        await emit(readyFrame);
        sent = await sentPromise;
      }
      if (mode === 'unsupported') {
        if (!sent.result?.isError || !/^code: runClosed$/m.test(sent.result.content?.[0]?.text ?? '')) {
          throw new Error('Expected runClosed on unsupported communication, got: ' + JSON.stringify(sent));
        }
      } else if (sent.result?.isError) {
        throw new Error('send_parent failed: ' + JSON.stringify(sent));
      }
      await stopMcp();
      await emit({ type: 'closing', reason: 'completed' });
      await emit({
        type: 'result',
        state: 'completed',
        generationStarted: true,
        backendExitCode: 0,
        text: 'Completed after ' + mode,
      });
      process.exit(0);
    })().catch(async (error) => {
      await fs.writeFile(path.join(stateDir, 'adapter-error.txt'), String(error?.stack ?? error)).catch(() => {});
      process.stderr.write(String(error?.stack ?? error) + '\n');
      await stopMcp().catch(() => {});
      process.exit(1);
    });
  } else if (frame.type === 'stop') {
    process.exit(0);
  }
});
`);
    const cliEntry = path.join(f.directory, `ready-race-host-${mode}.mjs`);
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
    const env = {
      AW_COMMAND_HOST: JSON.stringify(host),
      READY_RACE_MODE: mode,
      READY_RACE_STATE: stateDir,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    };
    const started = await f.run({}, { env, extra: ['--wait-ms', waitMs] });
    const adapterErr = await fs.readFile(path.join(stateDir, 'adapter-error.txt'), 'utf8').catch(() => '');
    assert.equal(started.code, 0, `${mode}: ${started.stdout}\n${started.stderr}\n${adapterErr}`);
    assert.equal(field(started.stdout, 'state'), 'completed');
    assert.deepEqual(blocks(started.stdout, 'FINAL'), [`Completed after ${mode}`]);
    const evidence = await f.stopped(started.run);
    const read = await f.command(['read', '--run', started.run], { env });
    successful(read, 'read');
    if (mode === 'unsupported') {
      const before = JSON.parse(await fs.readFile(path.join(stateDir, 'settled-before-ready.json'), 'utf8'));
      assert.equal(before.settledBeforeReady, false);
      assert.equal(field(read.stdout, 'communication'), 'unsupported');
      assert.deepEqual(blocks(read.stdout, 'MESSAGE'), []);
    } else {
      const expectedMessage = mode === 'window-b' ? 'Question during saveBinding.' : 'Question before ready reaches stdout.';
      assert.deepEqual(blocks(read.stdout, 'MESSAGE'), [expectedMessage]);
      if (mode === 'window-b') {
        const observed = JSON.parse(await fs.readFile(path.join(stateDir, 'window-b-observed.json'), 'utf8'));
        assert.deepEqual(observed, { hit: true, sawRequest: true });
      }
      if (mode === 'window-a') {
        const before = JSON.parse(await fs.readFile(path.join(stateDir, 'settled-before-ready.json'), 'utf8'));
        assert.equal(before.settledBeforeReady, false);
      }
    }
    assert.equal(await fs.stat(path.join(evidence.directory, 'bridge')).catch(() => null), null);
  };

  await runScenario('window-b');
  await runScenario('window-a');
  await runScenario('unsupported');
});

// Test Value Gate: if an adapter exits immediately after emitting ready while a
// descendant still holds stdio open (exited=true, closed=false), worker must not
// activate the paused bridge, accept queued send_parent, or wake run --wait-ms
// as state=running awaiting_parent=true.
test('worker does not activate paused bridge when adapter has exited with inherited pipes still open', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const waitMs = windows ? '30000' : '8000';
  const waitBudgetMs = windows ? 15000 : 5000;
  const receiveTimeoutMs = windows ? '30000' : '10000';
  const stateDir = path.join(f.directory, 'exited-before-activate');
  await fs.mkdir(stateDir);
  const preload = path.join(f.directory, 'exited-ready-preload.mjs');
  await fs.writeFile(preload, `
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
if (path.basename(process.argv[1] ?? '') === 'worker.mjs') {
  const open = fs.open;
  let held = false;
  fs.open = async (target, ...rest) => {
    if (!held && typeof target === 'string' && path.basename(target).startsWith('binding.json.') && path.basename(path.dirname(target)) !== 'bridge') {
      held = true;
      const stateDir = process.env.EXITED_RACE_STATE;
      const deadline = Date.now() + ${waitBudgetMs};
      let adapterDead = false;
      while (Date.now() < deadline) {
        const raw = await fs.readFile(path.join(stateDir, 'adapter-pid.txt'), 'utf8').catch(() => '');
        const pid = Number(raw.trim());
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); }
          catch (error) { if (error.code === 'ESRCH') { adapterDead = true; break; } }
        }
        await delay(10);
      }
      // Allow child exit event delivery before saveBinding finishes.
      await delay(process.platform === 'win32' ? 100 : 30);
      await fs.writeFile(path.join(stateDir, 'exited-observed.json'), JSON.stringify({ hit: true, adapterDead }));
    }
    return open(target, ...rest);
  };
}
`);
  const adapterFile = path.join(f.directory, 'exited-ready-adapter.mjs');
  await fs.writeFile(adapterFile, String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const stateDir = process.env.EXITED_RACE_STATE;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const writeAtomic = async (name, content) => {
  const temp = path.join(stateDir, name + '.tmp');
  await fs.writeFile(temp, content);
  await fs.rename(temp, path.join(stateDir, name));
};
const emit = (frame) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ protocolVersion: 8, ...frame }) + '\n', (error) => (error ? reject(error) : resolve()));
});
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.type !== 'start') return;
  void (async () => {
    const comm = frame.runtime.communication;
    const bridgeDir = path.dirname(comm.script.args[2]);
    // Keep stderr pipe open in a short-lived descendant on POSIX so exit precedes close.
    if (process.platform !== 'win32') {
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'ignore', 2], windowsHide: true }).unref();
    }
    await writeAtomic('bridge-script.json', JSON.stringify(comm.script));
    const deadline = Date.now() + ${waitBudgetMs};
    while (Date.now() < deadline && (await fs.readdir(bridgeDir).catch(() => [])).filter((name) => name.endsWith('.request.json')).length < 2) {
      await delay(5);
    }
    await emit({
      type: 'ready',
      initialization: {
        environment: { status: 'available' },
        capabilities: {
          communication: { status: 'enabled', transport: 'mcp', passiveDelivery: 'none' },
          resume: { status: 'unsupported' },
          recovery: { status: 'unsupported' },
        },
      },
    });
    await writeAtomic('adapter-pid.txt', String(process.pid));
    process.exit(1);
  })();
});
`);
  const cliEntry = path.join(f.directory, 'exited-ready-host.mjs');
  const descriptor = adapterDescriptor(f.directory);
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: f.directory };
  await fs.writeFile(cliEntry, `import { pathToFileURL } from 'node:url';
if (process.argv[3] === 'show') {
  console.log(JSON.stringify({ schemaVersion: 2, command: 'command.show', status: 'success', data: { commands: [${JSON.stringify(descriptor)}], packages: [], changes: [] }, diagnostics: [], nextActions: [] }));
} else {
  process.argv.length = 2;
  await import(${JSON.stringify(pathToFileURL(adapterFile).href)});
}
`);
  f.snapshot.values.subagentCommands = [{ key: 'fixture', ...pluginBinding }];
  await f.save();
  const env = {
    AW_COMMAND_HOST: JSON.stringify(host),
    EXITED_RACE_STATE: stateDir,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  };
  const startedPromise = f.run({}, { env, extra: ['--wait-ms', waitMs] });
  const script = await eventually(
    async () => JSON.parse(await fs.readFile(path.join(stateDir, 'bridge-script.json'), 'utf8')),
    'adapter bridge script',
  );
  const spawnTool = (toolArgs) => {
    const child = spawn(script.command, [...script.args, ...toolArgs], {
      cwd: f.workspace, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    return new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code) => resolve({ code, stdout, stderr }));
    });
  };
  const sendDone = spawnTool(['send', '--text', 'ghost-after-exit']);
  const recvDone = spawnTool(['receive', '--timeout-ms', receiveTimeoutMs]);
  const started = await startedPromise;
  assert.equal(started.code, 1, started.stdout + started.stderr);
  assert.equal(field(started.stdout, 'state'), 'unknown');
  assert.equal(field(started.stdout, 'code'), 'adapterExitNonzero');
  assert.equal(field(started.stdout, 'awaiting_parent'), undefined);
  const observed = JSON.parse(await fs.readFile(path.join(stateDir, 'exited-observed.json'), 'utf8'));
  assert.deepEqual(observed, { hit: true, adapterDead: true });
  const evidence = await f.stopped(started.run);
  assert.equal(evidence.result.state, 'unknown');
  assert.equal(evidence.result.code, 'adapterExitNonzero');
  assert.deepEqual(await fs.readdir(path.join(evidence.directory, 'events')).catch(() => []), []);
  assert.equal(await fs.stat(path.join(evidence.directory, 'bridge')).catch(() => null), null);
  const [sendRes, recvRes] = await Promise.all([sendDone, recvDone]);
  assert.equal(sendRes.code, 1, sendRes.stdout + sendRes.stderr);
  assert.match(sendRes.stdout.trim(), /^send_parent: error\ncode: runClosed/m);
  assert.equal(recvRes.code, 0, recvRes.stdout + recvRes.stderr);
  assert.equal(recvRes.stdout.trim(), 'receive_parent: closed');
});

// Test Value Gate: if an in-turn adapter exits while worker flushOutbox() is
// persisting outbox phase='writing' and a receive tool is waiting, worker must
// close the bridge synchronously on exit so receive gets closed and the parent
// input is preserved in gaps/ as notSubmitted/runClosed rather than delivered.
test('worker closes bridge on adapter exit during in-flight flushOutbox writing without delivering to receive', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const waitBudgetMs = windows ? 15000 : 5000;
  const receiveTimeoutMs = windows ? '30000' : '10000';
  const stateDir = path.join(f.directory, 'exit-during-flush-writing');
  await fs.mkdir(stateDir);
  const preload = path.join(f.directory, 'exit-during-flush-preload.mjs');
  await fs.writeFile(preload, `
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
if (path.basename(process.argv[1] ?? '') === 'worker.mjs') {
  const open = fs.open;
  let held = false;
  fs.open = async (target, ...rest) => {
    if (!held && typeof target === 'string' && path.basename(path.dirname(target)) === 'outbox' && path.basename(target).endsWith('.tmp')) {
      held = true;
      const stateDir = process.env.EXIT_FLUSH_STATE;
      const flagTmp = path.join(stateDir, 'flush-writing-started.tmp');
      await fs.writeFile(flagTmp, '');
      await fs.rename(flagTmp, path.join(stateDir, 'flush-writing-started'));
      const deadline = Date.now() + ${waitBudgetMs};
      let adapterDead = false;
      while (Date.now() < deadline) {
        const raw = await fs.readFile(path.join(stateDir, 'adapter-pid.txt'), 'utf8').catch(() => '');
        const pid = Number(raw.trim());
        if (Number.isSafeInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); }
          catch (error) { if (error.code === 'ESRCH') { adapterDead = true; break; } }
        }
        await delay(10);
      }
      // Allow child exit event delivery before atomicJson(phase: 'writing') completes.
      await delay(process.platform === 'win32' ? 100 : 30);
      await fs.writeFile(path.join(stateDir, 'flush-exit-observed.json'), JSON.stringify({ hit: true, adapterDead }));
    }
    return open(target, ...rest);
  };
}
`);
  const adapterFile = path.join(f.directory, 'exit-during-flush-adapter.mjs');
  await fs.writeFile(adapterFile, String.raw`
import fs from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';

const stateDir = process.env.EXIT_FLUSH_STATE;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const writeAtomic = async (name, content) => {
  const temp = path.join(stateDir, name + '.tmp');
  await fs.writeFile(temp, content);
  await fs.rename(temp, path.join(stateDir, name));
};
const emit = (frame) => new Promise((resolve, reject) => {
  process.stdout.write(JSON.stringify({ protocolVersion: 8, ...frame }) + '\n', (error) => (error ? reject(error) : resolve()));
});
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const frame = JSON.parse(line);
  if (frame.type !== 'start') return;
  void (async () => {
    await writeAtomic('bridge-script.json', JSON.stringify(frame.runtime.communication.script));
    await emit({
      type: 'ready',
      initialization: {
        environment: { status: 'available' },
        capabilities: {
          communication: { status: 'enabled', transport: 'mcp', passiveDelivery: 'in-turn' },
          resume: { status: 'unsupported' },
          recovery: { status: 'unsupported' },
        },
      },
    });
    const deadline = Date.now() + ${waitBudgetMs};
    while (Date.now() < deadline && !await fs.stat(path.join(stateDir, 'flush-writing-started')).catch(() => null)) {
      await delay(5);
    }
    if (process.platform !== 'win32') {
      spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'ignore', 2], windowsHide: true }).unref();
    }
    await writeAtomic('adapter-pid.txt', String(process.pid));
    process.exit(1);
  })();
});
`);
  const cliEntry = path.join(f.directory, 'exit-during-flush-host.mjs');
  const descriptor = adapterDescriptor(f.directory);
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: f.directory };
  await fs.writeFile(cliEntry, `import { pathToFileURL } from 'node:url';
if (process.argv[3] === 'show') {
  console.log(JSON.stringify({ schemaVersion: 2, command: 'command.show', status: 'success', data: { commands: [${JSON.stringify(descriptor)}], packages: [], changes: [] }, diagnostics: [], nextActions: [] }));
} else {
  process.argv.length = 2;
  await import(${JSON.stringify(pathToFileURL(adapterFile).href)});
}
`);
  f.snapshot.values.subagentCommands = [{ key: 'fixture', ...pluginBinding }];
  await f.save();
  const env = {
    AW_COMMAND_HOST: JSON.stringify(host),
    EXIT_FLUSH_STATE: stateDir,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  };
  const started = await f.run({}, { env });
  successful(started, 'run');
  await eventually(async () => (await f.evidence(started.run)).snapshot.ready, 'worker ready');
  const script = await eventually(
    async () => JSON.parse(await fs.readFile(path.join(stateDir, 'bridge-script.json'), 'utf8')),
    'adapter bridge script',
  );
  const recvChild = spawn(script.command, [...script.args, 'receive', '--timeout-ms', receiveTimeoutMs], {
    cwd: f.workspace, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  t.after(() => { if (recvChild.exitCode === null) recvChild.kill(); });
  let recvStdout = '';
  let recvStderr = '';
  recvChild.stdout.on('data', (chunk) => { recvStdout += chunk; });
  recvChild.stderr.on('data', (chunk) => { recvStderr += chunk; });
  const recvDone = new Promise((resolve, reject) => {
    recvChild.once('error', reject);
    recvChild.once('close', (code) => resolve({ code, stdout: recvStdout, stderr: recvStderr }));
  });
  await eventually(
    async () => (await f.evidence(started.run)).snapshot.awaitingParent === true,
    'worker awaiting parent on receive',
  );
  successful(await f.command(['send', '--run', started.run, '--text', 'Parent reply during adapter exit.']), 'send');
  const evidence = await f.stopped(started.run);
  const recvRes = await recvDone;
  const observed = JSON.parse(await fs.readFile(path.join(stateDir, 'flush-exit-observed.json'), 'utf8'));
  assert.deepEqual(observed, { hit: true, adapterDead: true });
  assert.equal(recvRes.code, 0, recvRes.stdout + recvRes.stderr);
  assert.equal(recvRes.stdout.trim(), 'receive_parent: closed');
  assert.equal(evidence.result.state, 'unknown');
  assert.equal(evidence.result.code, 'adapterExitNonzero');
  assert.equal(evidence.snapshot.awaitingParent, false);
  const gapsDir = path.join(evidence.directory, 'gaps');
  const gapFiles = (await fs.readdir(gapsDir).catch(() => [])).sort();
  const gaps = await Promise.all(gapFiles.map(async (name) => JSON.parse(await fs.readFile(path.join(gapsDir, name), 'utf8'))));
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].status, 'notSubmitted');
  assert.equal(gaps[0].code, 'runClosed');
  assert.equal(gaps[0].text, 'Parent reply during adapter exit.');
  assert.deepEqual(await fs.readdir(path.join(evidence.directory, 'outbox')).catch(() => []), []);
  assert.equal(await fs.stat(path.join(evidence.directory, 'bridge')).catch(() => null), null);
});
