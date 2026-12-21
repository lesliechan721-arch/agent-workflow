import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import {
  createMultiTargetFixture,
  createWorkloadFixture,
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
async function mixedWorkloads() {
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
          observeStages: true,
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
        targetBuilds: fixture.getTargetBuilds(),
        staticHealthyNoopSkips: fixture.getStaticHealthyNoopSkips(),
      };
      await fixture.verify(name, result);
      if (workloadMutatesFixture(name)) dirty = true;
    } catch (cause) {
      throw new Error(`Mixed workload ${name} failed.`, { cause });
    }
  }
  return cases;
}

async function publicConfig() {
  const fixture = await createWorkloadFixture({ repoRoot, sandboxRoot, mixed: true, countNativeCalls: true });
  const cases = {};
  for (const action of ['set', 'reset']) {
    const values = action === 'set' ? ['mode', '--value-json', '"public-cli-fast"'] : [];
    const { receipt, observation } = await fixture.runPublic(['plugin', 'config', action, 'local/cfg', ...values,
      '--platform', 'codex', '--context', 'project', '--apply', '--yes']);
    assert.equal(receipt.data.configWrite, 'succeeded');
    assert.equal(receipt.data.apply.state, 'succeeded');
    cases[action] = { ...observation, listCalls: fixture.getNativeListCalls() };
  }
  return cases;
}

async function publicMulti() {
  const { fixture, gitEnv } = await createMultiTargetFixture(repoRoot, sandboxRoot);
  const pathSync = async () => {
    const { fs, result } = await withSandboxFsProbe(fixture.sandboxRoot,
      () => fixture.runPublic(['source', 'sync', 'local']), { workspaceRoot: repoRoot, includeCopy: true });
    return { ...result, copies: fs.copy };
  };
  const isRemoteLsRemote = (line) => {
    const marker = 'built-in: git ls-remote ';
    const index = line.indexOf(marker);
    if (index === -1) return false;
    const tokens = line.slice(index + marker.length).trim().split(/\s+/u);
    const separator = tokens.indexOf('--');
    const options = separator === -1 ? tokens : tokens.slice(0, separator);
    return !options.includes('--get-url');
  };
  const gitSync = async () => {
    await writeFile(gitEnv.GIT_TRACE, '');
    const result = await fixture.runPublic(['source', 'sync', 'remote'], gitEnv);
    const trace = (await readFile(gitEnv.GIT_TRACE, 'utf8')).split(/\r?\n/u);
    return { ...result,
      fetches: trace.filter((line) => line.includes('built-in: git fetch ')).length,
      remoteProbes: trace.filter(isRemoteLsRemote).length };
  };

  // First activation must exercise both probes before a zero can count as a pass.
  assert((await pathSync()).copies > 0, 'Initial Path activation did not observe fs.copy.');
  assert((await gitSync()).fetches > 0, 'Initial Git activation did not observe git fetch.');
  const local = await pathSync();
  const remote = await gitSync();
  for (const { receipt } of [local, remote]) {
    assert.equal(receipt.command, 'source.sync');
    assert.equal(receipt.data.outcome, 'unchanged');
    assert.equal(receipt.data.activeChanged, false);
  }

  const plugins = ['local/cfg', 'local/consumer'];
  const run = (...args) => fixture.runPublic(['plugin', ...args, '--context', 'user', '--yes']);
  function checkDeployment({ data }, execution) {
    assert(data.allSatisfied && data.inSync);
    const targets = ['codex', 'opencode', 'generic'];
    assert.deepEqual(data.nodeResults.map((node) => {
      assert.equal(node.scope, 'user');
      assert.equal(node.execution, execution);
      return `${node.pluginId}/${node.target}`;
    }).sort(), plugins.flatMap((plugin) => targets.map((target) => `${plugin}/${target}`)).sort());
  }
  const install = await run('install', ...plugins, '--scope', 'user');
  checkDeployment(install.receipt, 'applied');
  const selectedNativeDeploymentCount = install.receipt.data.nodeResults.filter((node) => node.target !== 'generic').length;
  await fixture.checkMultiOutputs('initial');
  const config = await run('config', 'set', 'local/cfg', 'mode', '--value-json', '"changed"', '--apply');
  const listCalls = fixture.getNativeListCalls();
  assert.equal(config.receipt.data.configWrite, 'succeeded');
  assert.equal(config.receipt.data.apply.state, 'succeeded');
  await fixture.checkMultiOutputs('changed');
  await writeFile(fixture.renderLog, '');
  const sync = await run('sync');
  checkDeployment(sync.receipt, 'no-op');
  const renders = (await readFile(fixture.renderLog, 'utf8')).split('\n').filter(Boolean).sort();
  await fixture.checkMultiOutputs('changed');
  return {
    install: { ...install.observation, selectedNativeDeploymentCount },
    config: { ...config.observation, listCalls },
    sync: { ...sync.observation, renders },
    pathSync: { ...local.observation, copies: local.copies },
    gitSync: { ...remote.observation, fetches: remote.fetches, remoteProbes: remote.remoteProbes },
  };
}

const cases = workloads[0] === 'public-config' ? await publicConfig()
  : workloads[0] === 'public-multi' ? await publicMulti() : await mixedWorkloads();
await writeFile(reportPath, JSON.stringify(cases));
