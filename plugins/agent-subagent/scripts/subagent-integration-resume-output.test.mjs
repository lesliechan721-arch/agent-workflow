import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { adapterDescriptor, pluginBinding, contractId, revision } from './fixtures/managed-adapter.mjs';
import { pathToFileURL } from 'node:url';
import { fixture, eventually, testTimeoutMs, blocks, field, successful } from './fixtures/subagent-integration.mjs';
import { messageBodies } from './fixtures/message-bodies.mjs';
import { executeCommand, parseCommand } from '../commands/scripts/subagent.mjs';

// Test Value Gate: the complete legal message must cross parent argv/file,
// queue JSON, worker protocol, event JSON and bounded result without truncation.
test('parent send and worker output preserve complete 24 KiB messages and reject one extra byte', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const finalText = 'START-' + 'x'.repeat(31800) + '-END';
  const first = await f.run({ echo: true, finalText }, { extra: ['--interactive'] }); await f.initialized(first); await first.published();
  for (const [index, text] of messageBodies.entries()) {
    const file = path.join(f.directory, `message-${index}.txt`); await fs.writeFile(file, text);
    const sent = await f.command(['send', '--run', first.run, ...(index ? ['--text-file', file] : ['--text', text])]);
    successful(sent, 'send');
    const result = await f.command(['wait', '--run', first.run, '--since', String(index), '--json']);
    assert.equal(result.code, 0);
    assert.deepEqual(JSON.parse(result.stdout).runs[0].events.map((event) => event.text), [text]);
  }
  const oversized = path.join(f.directory, 'oversized.txt'); await fs.writeFile(oversized, messageBodies[0] + 'x');
  for (const input of [['--text', messageBodies[0] + 'x'], ['--text-file', oversized]]) {
    const response = await f.command(['send', '--run', first.run, ...input]);
    assert.equal(response.code, 2); assert.equal(field(response.stderr, 'code'), 'messageTooLarge');
  }
  assert.equal((await first.inputs(2)).length, 2);
  await first.finish(); await f.stopped(first.run);
  const final = await f.command(['read', '--run', first.run, '--inline-bytes', '0']);
  successful(final, 'read');
  assert.equal(Number(field(final.stdout, 'bytes')), Buffer.byteLength(finalText));
  assert.deepEqual(blocks(final.stdout, 'FINAL'), []);
  assert.equal((await f.exportResult(first.run)).report, finalText);
});

// Test Value Gate: failed publication must preserve A and discard unpublished B;
// failed startup after publication must keep B and its recovery materials.
test('publication is the boundary between preserving old results and retaining a failed new execution', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const first = await f.run({ resume: true, finishImmediately: true, finalText: 'Old result.' });
  const before = await f.stopped(first.run);
  const rename = fs.rename;
  const failure = t.mock.method(fs, 'rename', async (source, target, ...args) => {
    if (target === path.join(before.entryDirectory, 'current.json')) throw Object.assign(new Error('Injected publication failure.'), { code: 'EACCES' });
    return rename.call(fs, source, target, ...args);
  });
  try {
    await assert.rejects(executeCommand(parseCommand(['run', '--resume', first.run, '--prompt', 'Unpublished prompt.']), {
      homeRoot: f.homeRoot, environment: f.environment, readCommandRuntimeConfig: async () => f.snapshot,
    }), { code: 'EACCES' });
  } finally { failure.mock.restore(); }
  assert.equal((await f.evidence(first.run)).directory, before.directory);
  assert.deepEqual(await fs.readdir(before.containerDirectory), [before.meta.executionId]);
  const worker = path.join(f.installed, 'scripts', 'worker.mjs');
  const original = await fs.readFile(worker);
  // Fail after the parent saves the native identity. An immediate exit can
  // instead fail identity capture on Windows, which is a different boundary.
  await fs.writeFile(worker, `import fs from 'node:fs/promises';
import path from 'node:path';
const directory = process.argv[process.argv.indexOf('--directory') + 1];
const until = Date.now() + 30000;
for (;;) {
  const owner = JSON.parse(await fs.readFile(path.join(directory, 'owner.json'), 'utf8'));
  if (owner.worker?.pid === process.pid) break;
  if (Date.now() >= until) process.exit(3);
  await new Promise(resolve => setTimeout(resolve, 20));
}
process.exit(0);
`);
  try {
    const failed = await f.resume(first, 'Published failed execution.', { resume: true });
    assert.equal(failed.code, 0); assert.equal(field(failed.stdout, 'state'), 'starting');
    await f.waitTerminal(first.run);
  } finally {
    await fs.writeFile(worker, original);
  }
  const failedResult = await f.command(['read', '--run', first.run]);
  successful(failedResult, 'read');
  const current = await f.evidence(first.run);
  assert.notEqual(current.directory, before.directory); assert.equal(current.result.state, 'unknown');
  assert.equal(await fs.readFile(path.join(before.directory, 'answer.md'), 'utf8'), 'Old result.');
  assert.equal(field(failedResult.stdout, 'code'), 'workerLost');
  successful(await f.command(['stop', '--run', first.run]), 'stop');
  const refused = await f.resume(first, 'The failed worker did not bind a session.', { resume: true });
  assert.equal(field(refused.stderr, 'code'), 'resumeSessionUnavailable');
});

// Test Value Gate: foreground scheduling must not wait for the independent scan,
// propagate its failures, or reread configuration within one command.
test('installed commands use one configuration read and do not wait for or report scanner failures', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const first = await f.run({ finishImmediately: true }); await f.stopped(first.run);
  const scanFile = path.join(f.installed, 'scripts', 'scan-expired.mjs');
  const marker = path.join(f.directory, 'scan-started.json');
  const reads = path.join(f.directory, 'config-reads.txt');
  const reader = path.join(f.installed, '.aw', 'command-runtime-config.mjs');
  const originalReader = await fs.readFile(reader, 'utf8');
  await fs.writeFile(reader, originalReader.replace("const snapshot = JSON.parse", `await fs.appendFile(${JSON.stringify(reads)}, 'read\\n');const snapshot = JSON.parse`));
  f.snapshot.values.subagentRetentionHours = 24; await f.save();
  await fs.writeFile(scanFile, `import fs from 'node:fs/promises';await fs.writeFile(${JSON.stringify(marker)}, JSON.stringify({pid:process.pid,snapshot:JSON.parse(process.argv[2])}));setTimeout(()=>process.exit(0),5000);\n`);
  const response = await f.command(['read', '--run', first.run]);
  successful(response, 'read'); assert.equal(response.stderr, '');
  const scan = await eventually(async () => JSON.parse(await fs.readFile(marker, 'utf8')), 'independent scanner start');
  try {
    assert.doesNotThrow(() => process.kill(scan.pid, 0));
    assert.equal(scan.snapshot.retentionHours, 24); assert.deepEqual(scan.snapshot.sourceIdentity, f.snapshot.installedIdentity);
  } finally { process.kill(scan.pid, 'SIGTERM'); }
  assert.equal(await fs.readFile(reads, 'utf8'), 'read\n');
  await fs.writeFile(scanFile, "process.stdout.write('scan stdout must stay private');process.stderr.write('scan failure must stay private');process.exit(1);\n");
  const failedScan = await f.command(['read', '--run', first.run]);
  successful(failedScan, 'read'); assert.equal(failedScan.stderr, ''); assert.equal(failedScan.stdout, response.stdout);
  assert.equal(await fs.readFile(reads, 'utf8'), 'read\nread\n');
  f.snapshot.values.subagentRetentionHours = 'invalid'; await f.save();
  const invalid = await f.command(['read', '--run', first.run]);
  successful(invalid, 'read'); assert.equal(invalid.stderr, '');
});

// Test Value Gate: a managed command ID can keep its name while changing launch
// behavior. Resume must compare the real command.show definition before command.run.
test('managed resume retains its original command host and rejects execution changes', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const cliEntry = path.join(f.directory, 'managed-host.mjs');
  const launchFile = path.join(f.directory, 'managed-launch.json');
  const invoked = path.join(f.directory, 'managed-invocations.jsonl');
  const command = adapterDescriptor(f.directory);
  const raceMarker = path.join(f.directory, 'change-on-run');
  await fs.writeFile(launchFile, JSON.stringify(command));
  await fs.writeFile(cliEntry, `import fs from 'node:fs/promises';
if(process.argv[3]==='show') console.log(JSON.stringify({schemaVersion:2,command:'command.show',status:'success',data:{commands:[JSON.parse(await fs.readFile(${JSON.stringify(launchFile)},'utf8'))],packages:[],changes:[]},diagnostics:[],nextActions:[]}));
else {
  if (await fs.stat(${JSON.stringify(raceMarker)}).then(() => true, () => false)) {
    process.stderr.write('aw: commandRevision');
    await new Promise((resolve) => setImmediate(resolve));
    process.stderr.write('Mismatch: command changed after show.\\n');
    process.exitCode = 2;
  } else { await fs.appendFile(${JSON.stringify(invoked)},JSON.stringify({argv:process.argv.slice(2),awHome:process.env.AW_HOME})+'\\n');await import(${JSON.stringify(pathToFileURL(path.join(f.directory, 'fake-adapter.mjs')).href)}); }
}
`);
  const host = { schemaVersion: 1, nodeExecutable: process.execPath, cliEntry, awHome: f.directory };
  f.snapshot.values.subagentCommands = [{ key: 'fixture', ...pluginBinding }]; await f.save();
  const first = await f.run({ resume: true, finishImmediately: true }, { env: { AW_COMMAND_HOST: JSON.stringify(host) } });
  await f.stopped(first.run);
  command.resourceRoot = f.workspace; await fs.writeFile(launchFile, JSON.stringify(command));
  const resumed = await f.resume(first, 'Keep the original managed execution.', { resume: true });
  await f.initialized(resumed); await resumed.finish();
  const before = await f.stopped(first.run);
  command.revision = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb'; await fs.writeFile(launchFile, JSON.stringify(command));
  const changed = await f.resume(first, 'Do not submit.', { resume: true });
  assert.equal(field(changed.stderr, 'code'), 'resumeExecutionChanged');
  assert.equal((await f.evidence(first.run)).directory, before.directory);
  const fresh = await f.run({ resume: true, finishImmediately: true }, { env: { AW_COMMAND_HOST: JSON.stringify(host) } });
  await f.stopped(fresh.run);
  await fs.writeFile(raceMarker, '');
  const race = await f.resume(fresh, 'Revision changes immediately before launch.', { resume: true });
  const failed = await f.waitTerminal(race.run);
  assert.equal(field(race.stderr, 'code') ?? field(failed.at(-1).stdout, 'code'), 'resumeExecutionChanged');
  const failure = await f.command(['read', '--run', race.run]);
  assert.equal(field(failure.stdout, 'code'), 'resumeExecutionChanged');
  assert.equal(field(failure.stdout, 'state'), 'failed');
  command.routes.subcommands[0].contracts = []; await fs.writeFile(launchFile, JSON.stringify(command));
  const unavailable = await f.run({}, { env: { AW_COMMAND_HOST: JSON.stringify(host) } });
  assert.equal(field(unavailable.stderr, 'code'), 'managedCommandUnavailable');
  const launches = (await fs.readFile(invoked, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(launches, [revision, revision, command.revision].map((id) => ({ argv: ['command', 'run', pluginBinding.plugin, '--no-fallback', '--contract', contractId, '--revision', id, '--', 'execute'], awHome: f.directory })));
  assert.equal(await fs.readFile(f.generations, 'utf8'), 'generation\ngeneration\ngeneration\n');
});

// Test Value Gate: first and repeated session frames after ready must not
// create another public ready notification. One worker exercises both events.
test('first and repeated session confirmations do not repeat the ready notification', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const first = await f.run({ resume: true, sessionAfterReady: true, repeatSessionOnInput: true }, { extra: ['--interactive'] });
  await f.initialized(first); await first.published();
  successful(await f.command(['wait', '--run', first.run, '--timeout-ms', '0']), 'wait');
  const run = await f.evidence(first.run);
  assert.deepEqual(JSON.parse(await fs.readFile(path.join(run.directory, 'binding.json'), 'utf8')), { recoverable: false });
  for (const [index, text] of ['Bind the first session.', 'Confirm the same session.'].entries()) {
    successful(await f.command(['send', '--run', first.run, '--text', text]), 'send');
    await first.inputs(index + 1);
    await eventually(async () => (await fs.readdir(path.join(run.directory, 'outbox'))).length === 0, 'session input delivery');
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(run.directory, 'binding.json'), 'utf8')), { recoverable: false, sessionId: 'fixture-session' });
    const observed = await f.command(['wait', '--run', first.run, '--timeout-ms', '0']);
    successful(observed, 'wait'); assert.equal(field(observed.stdout, 'status'), 'timeout');
  }
  await first.finish(); await f.stopped(first.run);
});

// Test Value Gate: a fast second turn can finish before the delivery receipt.
// Its answer must still replace the owned export and survive final cleanup.
test('a fast second interactive answer replaces the owned output file', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const output = path.join(f.workspace, 'owned.md');
  const run = await f.run({
    skipAnswer: true,
    initialTurnFrames: [{ type: 'answer', text: 'First turn.', turnId: 'turn-1' }],
    beforeDelivery: [{ type: 'binding', turnId: 'turn-2' }, { type: 'answer', text: 'Second turn.', turnId: 'turn-2' }],
  }, { extra: ['--interactive', '--output-file', output] });
  await f.initialized(run);
  await eventually(async () => await fs.readFile(output, 'utf8') === 'First turn.', 'first answer mirror');
  successful(await f.command(['send', '--run', run.run, '--text', 'Continue.']), 'send');
  const { directory } = await f.evidence(run.run);
  await eventually(async () => await fs.readFile(path.join(directory, 'answer.md'), 'utf8') === 'Second turn.', 'second answer');
  await eventually(async () => (await fs.readdir(path.join(directory, 'outbox'))).length === 0, 'second input delivered');
  await run.finish();
  const { result } = await f.stopped(run.run);
  assert.equal(result.state, 'completed');
  assert.equal(result.mirrorOutputWritten, true);
  assert.equal(await fs.readFile(output, 'utf8'), 'Second turn.');
  assert.ok(!result.diagnostics?.some(({ code }) => code === 'mirrorOutputFailed'));
});

// Test Value Gate: replacing a mirror transfers control of that pathname.
// Writing another answer must preserve the foreign file and report the failed mirror.
test('a second interactive answer preserves an externally replaced output file', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const output = path.join(f.workspace, 'replaced.md');
  const run = await f.run({
    skipAnswer: true,
    initialTurnFrames: [{ type: 'answer', text: 'First turn.' }],
    afterDelivery: [{ type: 'answer', text: 'Second turn.' }],
  }, { extra: ['--interactive', '--output-file', output] });
  await f.initialized(run);
  await eventually(async () => await fs.readFile(output, 'utf8') === 'First turn.', 'first answer mirror');
  await fs.rename(output, path.join(f.workspace, 'old-mirror.md'));
  await fs.writeFile(output, 'Foreign content.');
  successful(await f.command(['send', '--run', run.run, '--text', 'Continue.']), 'send');
  const { directory } = await f.evidence(run.run);
  await eventually(async () => await fs.readFile(path.join(directory, 'answer.md'), 'utf8') === 'Second turn.', 'second answer');
  await run.finish();
  const { result } = await f.stopped(run.run);
  assert.equal(result.state, 'completed');
  assert.equal(result.mirrorOutputWritten, false);
  assert.ok(result.diagnostics.some(({ code }) => code === 'mirrorOutputFailed'));
  assert.equal(await fs.readFile(output, 'utf8'), 'Foreign content.');
});
