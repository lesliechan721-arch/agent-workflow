import { nativeTest as test } from './fixtures/native-test.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fixtureCommandHost } from './fixtures/managed-adapter.mjs';
import { blocks, fixture, successful, testTimeoutMs } from './fixtures/subagent-integration.mjs';

// The adapter is external, but the private command, bridge, worker, durable
// event, and public parent commands all come from the installed Guide.
test('a managed plugin exchanges parent messages using runtime.communication.script', { timeout: testTimeoutMs }, async (t) => {
  const f = await fixture(t);
  const entrypoint = path.join(f.directory, 'command-only-adapter.mjs');
  await fs.writeFile(entrypoint, String.raw`
import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';

const runTool = promisify(execFile);
const lines = createInterface({ input: process.stdin });
const read = lines[Symbol.asyncIterator]();
const request = JSON.parse((await read.next()).value);
const { command, args } = request.runtime.communication.script;
const emit = (type, body) => console.log(JSON.stringify({ protocolVersion: 8, type, ...body }));
const initialization = {
  environment: { status: 'available' },
  capabilities: {
    communication: { status: 'enabled', transport: 'command', passiveDelivery: 'none' },
    resume: { status: 'unsupported' },
    recovery: { status: 'unsupported' },
  },
};
emit('ready', { initialization });
try {
  await runTool(command, [...args, 'send', '--text', 'Which fixture mode should I use?']);
  const { stdout } = await runTool(command, [...args, 'receive', '--timeout-ms', '15000']);
  emit('answer', { text: stdout });
  emit('closing', { reason: 'completed' });
  emit('result', { state: 'completed', generationStarted: true, backendExitCode: 0, text: stdout, initialization });
} catch (error) {
  emit('closing', { reason: 'failed' });
  emit('result', { state: 'failed', generationStarted: true, backendExitCode: error.code,
    code: 'fixtureCommandFailed', message: String(error.stderr ?? error.message), initialization });
} finally {
  lines.close();
  process.stdin.pause();
}
`);
  const { env } = await fixtureCommandHost(f.directory, { entrypoint });
  const started = await f.run({}, { env, extra: ['--interactive'] });
  successful(started, 'run');
  const event = await f.command(['wait', '--run', started.run, '--since', '0', '--timeout-ms', '10000']);
  successful(event, 'wait');
  assert.deepEqual(blocks(event.stdout, 'MESSAGE'), ['Which fixture mode should I use?']);
  successful(await f.command(['send', '--run', started.run, '--text', 'Use the exact reply.']), 'send');
  await f.stopped(started.run);
  const read = await f.command(['read', '--run', started.run, '--json']);
  successful(read, 'read');
  const result = JSON.parse(read.stdout);
  assert.equal(result.state, 'completed');
  assert.equal(result.communication, true);
  assert.match(result.text, /^receive_parent: received\nBEGIN_MESSAGE:([a-f0-9]{8})\nUse the exact reply\.\nEND_MESSAGE:\1\n$/u);
});
