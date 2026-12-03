import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { createWorkloadFixture } from './workload-fixture.mjs';
import { withSandboxFsProbe } from './workload-probe.mjs';

function projectWork(projectRoot, fs, byPath) {
  const operations = Object.keys(fs);
  const projectFs = Object.fromEntries(operations.map((operation) => [operation, 0]));
  for (const [pathname, work] of byPath) {
    const relative = path.relative(projectRoot, pathname);
    if (path.isAbsolute(relative) || relative === '..' || relative.startsWith(`..${path.sep}`)) continue;
    for (const operation of operations) projectFs[operation] += work[operation];
  }
  return projectFs;
}

const [repoRoot, sandboxRoot, reportPath, ...workloads] = process.argv.slice(2);
const cases = {};
for (const name of workloads) {
  try {
    const workloadRoot = path.join(sandboxRoot, name);
    const fixture = await createWorkloadFixture({
      repoRoot, sandboxRoot: workloadRoot, mixed: true, observeFanout: true, countNativeCalls: true,
    });
    await fixture.prepare(name);
    const { result, fs, byPath } = await withSandboxFsProbe(workloadRoot, () => fixture.run(name), {
      workspaceRoot: repoRoot,
      includePaths: true,
    });
    cases[name] = {
      fs,
      projectFs: projectWork(fixture.projectRoot, fs, byPath),
      nativeRunnerCalls: fixture.getNativeRunnerCalls(),
      nativeSystemDiscoveryCalls: fixture.getNativeSystemDiscoveryCalls(),
      nativeListCalls: fixture.getNativeListCalls(),
      fanoutProviderInvocations: fixture.getFanoutProviderInvocations(),
    };
    await fixture.verify(name, result);
  } catch (cause) {
    throw new Error(`Mixed workload ${name} failed.`, { cause });
  }
}
await writeFile(reportPath, JSON.stringify(cases));
