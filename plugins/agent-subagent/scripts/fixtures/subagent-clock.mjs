import { mock } from 'node:test';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

// Mock wall time and optional worker process samples. Native I/O, startup
// identities, stop confirmation and the parent's watchdog remain real.
const file = process.env.FIXTURE_CLOCK_FILE;
if (file) {
  const settings = JSON.parse(fs.readFileSync(file, 'utf8'));
  const role = path.basename(process.argv[1] ?? '') === 'worker.mjs' ? 'worker' : process.argv[2];
  if (settings.roles.includes(role)) {
    mock.timers.enable({ apis: ['Date'], now: settings.now });
    const acknowledge = () => fs.writeFileSync(`${file}.${process.pid}.ack`, JSON.stringify({ role, now: Date.now() }));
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
        try {
          const { now, failObservation } = JSON.parse(fs.readFileSync(file, 'utf8'));
          if (now === Date.now()) return;
          mock.timers.setTime(now);
          if (failObservation === undefined) return acknowledge();
          // Acknowledge this step only once the worker has sampled. Restore
          // the real observer before any subsequent stop or cleanup query.
          const spawn = childProcess.spawn;
          const sample = mock.method(childProcess, 'spawn', (command, ...args) => {
            if (command !== '/bin/ps') return spawn(command, ...args);
            sample.mock.restore();
            syncBuiltinESMExports();
            acknowledge();
            if (failObservation) throw new Error('Observer unavailable');
            return spawn(command, ...args);
          });
          syncBuiltinESMExports();
        } catch { /* The controller can be replacing its own clock file. */ }
      }, 10).unref();
    }
  }
}
