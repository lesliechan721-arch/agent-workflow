import { mock } from 'node:test';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

function withWindowsRetry(operation) {
  for (let attempt = 0; ; attempt++) {
    try { return operation(); }
    catch (error) {
      if (process.platform !== 'win32' || !['ENOENT', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** attempt);
    }
  }
}

// Mock wall time and optional worker process samples. Native I/O, startup
// identities, stop confirmation and the parent's watchdog remain real.
const entry = path.basename(process.argv[1] ?? '');
const role = entry === 'worker.mjs' ? 'worker' : entry === 'subagent.mjs' ? process.argv[2] : undefined;
const file = process.env.FIXTURE_CLOCK_FILE;
if (role && file) {
  const readClock = () => JSON.parse(withWindowsRetry(() => fs.readFileSync(file, 'utf8')));
  const settings = readClock();
  if (settings.roles.includes(role)) {
    mock.timers.enable({ apis: ['Date'], now: settings.now });
    const ackFile = `${file}.${process.pid}.ack`;
    function acknowledge() {
      const temporary = `${ackFile}.${randomUUID()}.tmp`;
      try {
        fs.writeFileSync(temporary, JSON.stringify({ role, now: Date.now() }));
        withWindowsRetry(() => fs.renameSync(temporary, ackFile));
      } catch (error) {
        try { fs.rmSync(temporary, { force: true }); } catch {}
        throw error;
      }
    }
    acknowledge();
    if (settings.stepMs) {
      const realTimeout = globalThis.setTimeout;
      globalThis.setTimeout = (callback, milliseconds, ...args) => {
        if (milliseconds > 0 && milliseconds <= 100) {
          mock.timers.setTime(Date.now() + settings.stepMs);
          acknowledge();
          return realTimeout(callback, 0, ...args);
        }
        return realTimeout(callback, milliseconds, ...args);
      };
    } else if (role === 'worker') {
      setInterval(() => {
        let step;
        try { step = readClock(); }
        catch (error) {
          if (error.code === 'ENOENT') return; // The controller removed the fixture during cleanup.
          throw error;
        }
        const { now, failObservation } = step;
        if (now === Date.now()) return;
        mock.timers.setTime(now);
        const acknowledgeWhileRunning = () => {
          try { acknowledge(); }
          catch (error) { if (error.code !== 'ENOENT') throw error; }
        };
        if (failObservation === undefined) return acknowledgeWhileRunning();
        // Restore the real observer before any subsequent stop or cleanup query.
        const spawn = childProcess.spawn;
        const sample = mock.method(childProcess, 'spawn', (command, ...args) => {
          if (command !== '/bin/ps') return spawn(command, ...args);
          sample.mock.restore();
          syncBuiltinESMExports();
          if (failObservation) {
            acknowledgeWhileRunning();
            throw new Error('Observer unavailable');
          }
          const child = spawn(command, ...args);
          function sampled() {
            child.off('close', sampled);
            child.off('error', sampled);
            acknowledgeWhileRunning();
          }
          child.once('close', sampled);
          child.once('error', sampled);
          return child;
        });
        syncBuiltinESMExports();
      }, 10).unref();
    }
  }
}
