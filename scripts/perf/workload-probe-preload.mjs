import { writeFileSync } from 'node:fs';
import { register } from 'node:module';

const { workspaceRoot, moduleReportPath, sandboxRoot, fsReportPath } = JSON.parse(process.env.AW_PERF_PROBE);
delete process.env.AW_PERF_PROBE;

if (fsReportPath) {
  const { beginSandboxFsProbe } = await import('./workload-probe.mjs');
  const probe = beginSandboxFsProbe(sandboxRoot, { workspaceRoot });
  process.once('exit', () => {
    probe.close();
    writeFileSync(fsReportPath, JSON.stringify(probe.fs));
  });
}

if (moduleReportPath) {
  register('./esm-load-collector.mjs', {
    parentURL: import.meta.url,
    data: { moduleReportPath },
  });
}
