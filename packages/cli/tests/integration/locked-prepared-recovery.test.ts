import path from 'node:path';
import fs from 'fs-extra';
import { beforeEach, expect, it } from 'vitest';
import { setTargets } from '../../src/intent/deployment-preferences.js';
import { prepareRecovery, executeRecovery } from '../../src/recovery/coordinator.js';
import type { RebuildCommandRuntime } from '../../src/commands/rebuild-command.js';
import { withAwHomeMutationLock } from '../../src/utils/aw-home-mutation-lock.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';
import { createClaudeNativeTestRuntime } from '../helpers/claude-native-fixture.js';
import { fixture } from '../helpers/joint-recovery-fixture.js';
import { installNativeTestDiscovery } from '../helpers/native-execution-fixture.js';

beforeEach(() => { installNativeTestDiscovery(); });

it.each([false, true])('reuses the staged native target only before an intervening same-lock write (%s)', async (rewrite) => {
  const f = await fixture(false, ['opencode'], false, { a: [], b: [] });
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  await setTargets(options, ['opencode']);
  await withAwHomeMutationLock({ env: options.env, action: async (token) => {
    let builds = 0;
    const runtime: RebuildCommandRuntime = {
      awHomeMutationToken: token, prepareLockedExecution: true,
      debugLogger: { log(event) {
        if (event.data?.name === 'target.build' && event.data.phase === 'success') builds++;
      } },
    };
    const plan = await prepareRecovery('sync', ['team/a'], options, runtime);
    const reviewedBuilds = builds;
    expect(reviewedBuilds).toBeGreaterThan(0);
    if (rewrite) {
      // Restore the same policy. The intervening write invalidates the staged authority.
      await setTargets({ ...options, token }, ['generic']);
      await setTargets({ ...options, token }, ['opencode']);
    }
    const receipt = await executeRecovery(plan, { yes: true, runtime });
    expect(receipt.ok, JSON.stringify(receipt.errors)).toBe(true);
    if (rewrite) expect(builds).toBeGreaterThan(reviewedBuilds);
    else expect(builds).toBe(reviewedBuilds);
    expect(await fs.readFile(path.join(f.nativeSkill('opencode', 'user', 'a'), 'SKILL.md'), 'utf8')).toContain('Use a.');
  } });
}, 30_000);

it('rechecks a plan returned from an expired lease before creating the reviewed output', async () => {
  const f = await fixture(false, ['opencode'], false, { a: [], b: [] });
  const options = { ...f.options, context: 'user' as const, scope: 'user' as const };
  await setTargets(options, ['opencode']);
  let builds = 0;
  const runtime: RebuildCommandRuntime = { debugLogger: { log(event) {
    if (event.data?.name === 'target.build' && event.data.phase === 'success') builds++;
  } } };
  const plan = await withAwHomeMutationLock({ env: options.env, action: (token) =>
    prepareRecovery('sync', ['team/a'], options, { ...runtime, awHomeMutationToken: token, prepareLockedExecution: true }) });
  const reviewedBuilds = builds;
  expect(reviewedBuilds).toBeGreaterThan(0);
  const receipt = await executeRecovery(plan, { runtime, yes: true });
  expect(receipt.ok, JSON.stringify(receipt.errors)).toBe(true);
  expect(builds).toBeGreaterThan(reviewedBuilds);
  expect(await fs.readFile(path.join(f.nativeSkill('opencode', 'user', 'a'), 'SKILL.md'), 'utf8')).toContain('Use a.');
}, 30_000);

it('reviews one complete Claude marketplace across scopes after building each target once', async () => {
  const f = await fixture(false, ['claude'], false, { a: [], b: [] });
  const claude = await createClaudeNativeTestRuntime(getCurrentSourceTestIsolation());
  await setTargets({ ...f.options, scope: 'user' }, ['claude']);
  let builds = 0;
  const plan = await prepareRecovery('sync', [], { ...f.options, context: 'project', all: true }, {
    ...claude.runtime, debugLogger: { log(event) {
      if (event.data?.name === 'target.build' && event.data.phase === 'success') builds++;
    } },
  });
  try {
    const targets = plan.joint!.children.flatMap((child) => child.nativeGroups.flatMap((group) =>
      group.preview.operationPlan?.deploymentPlans ?? []));
    expect(targets.map(({ binding }) => [binding.plugin.pluginId, binding.scope.kind])).toEqual([
      ['team/a', 'user'], ['team/b', 'project'],
    ]);
    expect(builds).toBe(2);
    for (const target of targets) {
      const descriptor = target.evidence.marketplace?.files.find((file) => file.relativePath.endsWith('marketplace.json'));
      const plugins = JSON.parse(Buffer.from(descriptor!.contentBase64, 'base64').toString('utf8')).plugins;
      expect(plugins.map((plugin: { name: string }) => plugin.name).sort()).toEqual(['a', 'b']);
    }
  } finally { await plan.context.dispose(); }
}, 30_000);
