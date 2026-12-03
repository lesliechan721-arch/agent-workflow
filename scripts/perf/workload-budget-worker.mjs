import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  fixtureVariantForWorkload,
  openRestoredWorkloadFixture,
  prepareFixtureTemplates,
  workloadMutatesFixture,
} from './workload-fixture.mjs';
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
const liveRoot = path.join(sandboxRoot, 'mixed-live');
const templatesRoot = path.join(sandboxRoot, 'mixed-templates');
const includeV2 = workloads.some((name) => fixtureVariantForWorkload(name) === 'v2');
await prepareFixtureTemplates({
  repoRoot, liveRoot, templatesRoot, mixed: true, includeV2, observeFanout: true,
});

const cases = {};
let fixture = null;
let currentVariant = null;
let dirty = false;
for (const name of workloads) {
  try {
    const neededVariant = fixtureVariantForWorkload(name);
    if (!fixture || dirty || currentVariant !== neededVariant) {
      fixture = await openRestoredWorkloadFixture({
        repoRoot,
        liveRoot,
        templatesRoot,
        variant: neededVariant,
        mixed: true,
        observeFanout: true,
        countNativeCalls: true,
      });
      currentVariant = neededVariant;
      dirty = false;
    }
    await fixture.prepare(name);
    const { result, fs, byPath } = await withSandboxFsProbe(fixture.sandboxRoot, () => fixture.run(name), {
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
    if (workloadMutatesFixture(name)) dirty = true;
  } catch (cause) {
    throw new Error(`Mixed workload ${name} failed.`, { cause });
  }
}
await writeFile(reportPath, JSON.stringify(cases));
