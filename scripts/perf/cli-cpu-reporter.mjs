import { writeSync } from 'node:fs';

// The CLI stays the Node entrypoint. Read its cumulative CPU time at exit so
// the sample includes Node startup and loading the CLI's module graph.
process.once('exit', (code) => {
  if (code !== 0) return;
  const { user, system } = process.cpuUsage();
  writeSync(2, `\nAW_PERF_CHILD_CPU_MS ${(user + system) / 1000}\n`);
});
