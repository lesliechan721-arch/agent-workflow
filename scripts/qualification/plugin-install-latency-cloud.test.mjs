import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { repoRoot } from './native-platform-runtime.mjs';
import { cloudCatalog } from './plugin-install-latency-catalog.mjs';

const exec = promisify(execFile);
const script = fileURLToPath(new URL('./plugin-install-latency-cloud.mjs', import.meta.url));
const cloud = (...args) => exec(process.execPath, [script, ...args]);

test('requires a baseline and rejects unknown scenarios before acquiring clients', async () => {
  await assert.rejects(cloud('out', '--plan-only'), /--baseline-build-root/);
  await assert.rejects(cloud('out', '--plan-only', '--baseline-build-root', '.', '--scenario', 'query'), /Unsupported scenario/);
});

test('offline paired plan binds each checkout independently and never rewrites builds', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aw-paired-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const baseline = path.join(root, 'base');
  const candidate = path.join(root, 'head');
  const entry = 'packages/cli/dist/src/index.js';
  for (const checkout of [baseline, candidate]) {
    await exec('git', ['clone', '--quiet', '--no-checkout', '--shared', repoRoot, checkout]);
    for (const name of ['cli', 'plugin-core', 'agent-skill-eval']) {
      const dir = path.join(checkout, 'packages', name);
      await fs.mkdir(path.join(dir, 'dist/src'), { recursive: true });
      await fs.writeFile(path.join(dir, 'package.json'), '{}');
      await fs.writeFile(path.join(dir, 'dist/src/index.js'), 'export default 1;');
    }
    for (const resource of ['packages/cli/authoring/assets', 'packages/plugin-core/schemas']) {
      await fs.mkdir(path.join(checkout, resource), { recursive: true });
    }
  }
  const plan = async (id, ...args) => {
    const output = path.join(root, id);
    await cloud(output, '--plan-only', '--baseline-build-root', baseline, '--build-root', candidate, ...args);
    return JSON.parse(await fs.readFile(path.join(output, 'plan.json'), 'utf8'));
  };
  await assert.rejects(plan('identical'), /identical-build/);
  await fs.writeFile(path.join(candidate, entry), 'export default 2;');
  const { plan: { arms, activeDigest }, schedule, caseDetails } = await plan('first');
  assert.equal(activeDigest, cloudCatalog.activeDigest);
  assert.deepEqual(Object.keys(arms), ['baseline', 'candidate']);
  assert.notEqual(arms.baseline.artifactDigest, arms.candidate.artifactDigest);
  assert.equal(arms.baseline.buildRoot, undefined);
  assert.deepEqual(caseDetails.batch.targets, ['claude', 'pi', 'codex', 'generic']);
  assert.equal(caseDetails.batch.plugins.length, 3);
  assert.deepEqual(caseDetails['config-apply'].plugins, ['agent-subagent']);
  assert.deepEqual(caseDetails['sync-noop'].plugins, caseDetails.batch.plugins);
  assert.equal(schedule.length, 30);
  for (const caseName of ['batch', 'config-apply', 'sync-noop']) {
    for (let round = 1; round <= 5; round++) {
      const pair = schedule.filter(step => step.caseName === caseName && step.round === round);
      assert.deepEqual(pair.map(step => step.name), round % 2 ? ['baseline', 'candidate'] : ['candidate', 'baseline']);
    }
  }
  await fs.writeFile(path.join(candidate, entry), 'export default 3;');
  const second = await plan('second', '--scenario', 'install');
  assert.equal(second.schedule.length, 10);
  assert.deepEqual(second.plan.arms.baseline, arms.baseline);
  assert.notEqual(second.plan.arms.candidate.artifactDigest, arms.candidate.artifactDigest);
  assert.equal(await fs.readFile(path.join(candidate, entry), 'utf8'), 'export default 3;');
});
