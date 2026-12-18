import fs from 'node:fs/promises';
import path from 'node:path';
import childProcess from 'node:child_process';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { mock } from 'node:test';
import { adapterMain, negotiateExecutable } from '../../commands/scripts/adapters/common.mjs';

const realTimeout = setTimeout;
const realClearTimeout = clearTimeout;
// The parent controls the adapter's clock and optional process failures.
// JSONL, file validation, IPC and the independent watchdog remain real.
mock.timers.enable({ apis: ['Date', 'setTimeout', 'setInterval'], now: Number(process.env.FIXTURE_NOW) });
const clockTimeout = setTimeout;
globalThis.setTimeout = (callback, milliseconds, ...args) => {
  // Preserve Node's native range warnings, which mock timers omit.
  realClearTimeout(realTimeout(() => {}, milliseconds));
  return clockTimeout(callback, milliseconds, ...args);
};
// Node 22.0.0 MockTimers.#clearTimer throws on undefined/null handles.
const clockClearTimeout = clearTimeout;
globalThis.clearTimeout = (timer) => {
  if (timer !== undefined && timer !== null) clockClearTimeout(timer);
};
const clockClearInterval = clearInterval;
globalThis.clearInterval = (timer) => {
  if (timer !== undefined && timer !== null) clockClearInterval(timer);
};
realTimeout(() => process.exit(9), 120000).unref();

let active;
let stopCalls = 0;
let pendingPs, failPs = false;
process.on('message', async ({ id, milliseconds = 0, failObservation }) => {
  failPs = failObservation;
  mock.timers.tick(milliseconds);
  await new Promise(setImmediate);
  await pendingPs;
  await new Promise(setImmediate);
  process.send({ id, now: Date.now(), stopCalls, aborted: active?.signal.aborted ?? false });
});

adapterMain(import.meta.url, {
  async negotiate(context) {
    const executable = await negotiateExecutable(context, context.request.args.includes('environmentMissing') ? path.join(context.request.workspace, 'missing-cli') : process.execPath);
    await fs.writeFile(path.join(context.request.runtime.directory, 'environment-checked.json'), '{}');
    if (context.request.communication && context.request.args.includes('negotiationMustFail')) {
      await fs.writeFile(path.join(context.request.runtime.directory, 'queried.json'), '{}');
      throw Object.assign(new Error('Capability query failed.'), { code: 'communicationQueryFailed' });
    }
    if (context.request.args.includes('legacyNegotiation')) return { environment: { status: 'available' }, capabilities: { resume: { supported: false }, communication: { supported: true, transport: 'mcp', passiveDelivery: 'in-turn', activeReceive: true } }, executable };
    return { environment: { status: 'available' }, capabilities: { resume: { supported: false }, communication: context.request.args.includes('preparationMustFail') ? { supported: true, transport: 'mcp', passiveDelivery: 'in-turn' } : { supported: false } }, executable };
  },
  async execute(context) {
    active = context;
    context.onStop = () => {
      stopCalls++;
      context.stopped.resolve();
    };
    await context.prepareCommunication();
    if (context.request.args.includes('observeBackend')) {
      const spawn = childProcess.spawn;
      mock.method(childProcess, 'spawn', (command, ...args) => {
        if (command !== '/bin/ps') return spawn(command, ...args);
        if (failPs && !context.signal.aborted) throw new Error('Observer unavailable');
        const ps = spawn(command, ...args);
        pendingPs = once(ps, 'close');
        return ps;
      });
      syncBuiltinESMExports();
      const backend = await context.spawn(process.execPath, ['-e', 'process.stdin.resume(); setTimeout(() => process.exit(9), 30000).unref()']);
      await new Promise(setImmediate);
      await pendingPs;
      context.onStop = async () => {
        await backend.end();
        await backend.done;
        context.stopped.resolve();
      };
    }
    await fs.writeFile(path.join(context.request.runtime.directory, 'initialization.json'), JSON.stringify({ prompt: context.prompt, communication: context.communication, channelPrepared: !!context.channel }));
    await context.ready();
    context.generationStarted = true;
    if (context.request.args.includes('hungCleanupCompleted')) {
      context.backend = {
        exitCode: 0,
        cleanup() { return new Promise(() => {}); },
      };
      await context.beginClosing('completed');
      return { state: 'completed', text: 'Completed report that must not be lost.' };
    }
    await context.stopped.promise;
    return { state: 'unknown', code: 'fixtureStopped', text: '' };
  },
}, 'Adapter lifecycle fixture\n');
