import fs from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createInstallAdmission, INSTALL_CONCURRENCY_CAPS, installConcurrencyLimits, limitInstallNativeRunner, mapInstallReads, runInstallTasks,
  type InstallResource } from '../../src/recovery/install-concurrency.js';
import { createOperationPlan } from '../../src/commands/operation-plan.js';
import { nativeOperationWriteResources, runWithInventoryReadAdmission } from '../../src/commands/rebuild-command.js';
import { attachSafeOperationError } from '../../src/utils/safe-operation-diagnostic.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

function gate(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((resolve) => { open = resolve; });
  return { wait, open };
}

describe('operation-local install concurrency', () => {
  it('admits disjoint resource paths past a blocked ancestor and drains dependencies in receipt order', async () => {
    const root = getCurrentSourceTestIsolation().env.AW_HOME!;
    const packagePath = path.join(root, 'package');
    await fs.mkdir(packagePath, { recursive: true });
    const alias = path.join(root, 'alias');
    await fs.symlink(packagePath, alias, process.platform === 'win32' ? 'junction' : 'dir');
    const owner = gate();
    const unrelated = gate();
    const started: string[] = [];
    const write = (value: string): InstallResource => ({ kind: 'path', value });
    const result = runInstallTasks([
      { id: 'owner', resources: [write(packagePath)], run: async () => { started.push('owner'); await owner.wait; return 'one'; } },
      { id: 'dependent', dependencies: ['publish'], resources: [], run: async () => { started.push('dependent'); return 'two'; } },
      { id: 'publish', resources: [write(path.join(alias, 'child'))], run: async () => { started.push('publish'); return 'three'; } },
      { id: 'unrelated', resources: [write(packagePath + '-other')], run: async () => { started.push('unrelated'); unrelated.open(); return 'four'; } },
    ], { limit: 2 });
    await unrelated.wait;
    expect(started).toEqual(['owner', 'unrelated']);
    owner.open();
    expect(await result).toEqual(['one', 'two', 'three', 'four']);
    expect(started).toEqual(['owner', 'unrelated', 'publish', 'dependent']);
  });

  it('shares reads, excludes an opaque script, and invalidates its inputs even when it fails', async () => {
    const admission = createInstallAdmission({ limit: 3 });
    const release = gate();
    const starts: string[] = [];
    const registry = { kind: 'key', value: 'client-registry', access: 'read' } as const;
    const reads = [1, 2].map((number) => admission.run([registry], async () => {
      starts.push(`read${number}`); await release.wait;
    }));
    const script = admission.run([{ kind: 'exclusive' }], async () => { starts.push('script'); throw new Error('hook failed'); });
    const outcome = expect(script).rejects.toThrow('hook failed');
    expect(starts).toEqual(['read1', 'read2']);
    release.open();
    await Promise.all([...reads, outcome]);
    expect(admission.exclusiveGeneration).toBe(1);
    expect(starts).toEqual(['read1', 'read2', 'script']);
  });

  it('stops already queued script and native leaves before releasing an unconfirmed process', async () => {
    const admission = createInstallAdmission({ limit: 2 });
    const release = gate();
    const cleanup = attachSafeOperationError(new Error('cleanup failed'),
      { code: 'processCleanupUnconfirmed', safeMessage: 'Process cleanup could not be confirmed.' });
    const first = admission.run([{ kind: 'exclusive' }], async () => { await release.wait; throw cleanup; });
    const next = vi.fn(async () => {});
    const queuedScript = admission.run([{ kind: 'exclusive' }], next);
    const queuedNative = admission.run([{ kind: 'key', value: 'independent-host' }], next);
    release.open();
    const results = await Promise.allSettled([first, queuedScript, queuedNative]);
    expect(results).toEqual(Array(3).fill({ status: 'rejected', reason: cleanup }));
    await expect(admission.run([], next)).rejects.toBe(cleanup);
    expect(next).not.toHaveBeenCalled();
  });

  it('rejects an invalid dependency graph before starting any write', async () => {
    const run = vi.fn(async () => 1);
    await expect(runInstallTasks([{ id: 'first', resources: [], run },
      { id: 'cycle', dependencies: ['cycle'], resources: [], run }])).rejects.toThrow('dependencyContractInvalid');
    expect(run).not.toHaveBeenCalled();
  });

  it.each(['processCleanupUnconfirmed', 'pluginProcessCleanupFailed'])('drains a started sibling and preserves %s after interruption', async (code) => {
    const controller = new AbortController();
    const entered = gate();
    const release = gate();
    const started: number[] = [];
    const error = attachSafeOperationError(new Error('cleanup unconfirmed'),
      { code, safeMessage: 'Process cleanup could not be confirmed.' });
    const finish = vi.fn();
    const operation = mapInstallReads([1, 2, 3], async (number) => {
      started.push(number);
      if (number === 1) { await entered.wait; controller.abort(); return; }
      entered.open(); await release.wait; throw error;
    }, { signal: controller.signal, limit: 2 }).finally(finish);
    await entered.wait;
    expect(finish).not.toHaveBeenCalled();
    release.open();
    await expect(operation).rejects.toBe(error);
    expect(started).toEqual([1, 2]);
    expect(finish).toHaveBeenCalledOnce();
  });

  it('stops dispatching dependents when an in-flight task is interrupted', async () => {
    const controller = new AbortController();
    const confirmed = gate();
    const cancelled = vi.fn(async () => 'unexpected');
    const verified = vi.fn(async () => 'verified');
    const operation = runInstallTasks([
      { id: 'ready', resources: [], run: verified },
      { id: 'active', resources: [], dependencies: ['ready'], run: async () => {
        confirmed.open();
        await new Promise<void>((resolve) => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
        controller.signal.throwIfAborted();
        return 'unexpected';
      } },
      { id: 'waiting', resources: [], dependencies: ['active'], run: cancelled },
    ], { signal: controller.signal });
    await confirmed.wait;
    controller.abort();
    await expect(operation).rejects.toBe(controller.signal.reason);
    expect(verified).toHaveBeenCalledOnce();
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('shares one actual subprocess budget, cancels a queued invocation, and reuses a slot after a failure', async () => {
    const release = gate();
    const started: string[] = [];
    const limited = limitInstallNativeRunner(async ({ command }) => {
      started.push(command);
      if (command === 'probe') { await release.wait; throw new Error('probe error'); }
      return { exitCode: 0, stdout: command, stderr: '' };
    }, 1);
    expect(limitInstallNativeRunner(limited)).toBe(limited);
    const first = expect(limited({ command: 'probe', args: [] })).rejects.toThrow('probe error');
    const controller = new AbortController();
    const cancelled = expect(limited({ command: 'cancelled', args: [], signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    const last = limited({ command: 'last', args: [] });
    controller.abort(); await cancelled;
    expect(started).toEqual(['probe']);
    release.open(); await first;
    expect((await last).stdout).toBe('last');
    expect(started).toEqual(['probe', 'last']);
  });

  it('excludes inventory reads from OPENCODE_CONFIG_DIR and Antigravity global permission cleanup writes', async () => {
    const isolation = getCurrentSourceTestIsolation();
    const customOpenCode = path.join(isolation.layout.homeDir, 'custom-opencode-cfg');
    await fs.mkdir(customOpenCode, { recursive: true });
    const env = { ...isolation.env, OPENCODE_CONFIG_DIR: customOpenCode };
    const cwd = isolation.layout.fixtureCwd;
    const cases: Array<{ platform: 'opencode' | 'antigravity'; settingsPath: string }> = [
      { platform: 'opencode', settingsPath: path.join(customOpenCode, 'opencode.json') },
      { platform: 'antigravity', settingsPath: path.join(isolation.layout.homeDir, '.gemini', 'antigravity-cli', 'settings.json') },
    ];
    for (const entry of cases) {
      const plan = createOperationPlan({
        intentChanges: [],
        actions: [{
          kind: 'removeOwnedArtifact', pluginId: 'team/a', platform: entry.platform, scope: 'user',
          path: entry.settingsPath, ownerFingerprint: 'fp',
        }],
        changes: [], warnings: [],
        evidence: { catalogDigests: [], intentDigests: [], configDigests: [], targetOwnerFingerprints: [] },
      });
      const admission = createInstallAdmission({ limit: 2 });
      const hold = gate();
      let writeActive = false;
      let overlapped = false;
      const write = admission.run(
        nativeOperationWriteResources([plan], { cwd, env, scope: 'user', platforms: [entry.platform] }),
        async () => {
          writeActive = true;
          await hold.wait;
          writeActive = false;
        },
      );
      const read = runWithInventoryReadAdmission(admission, { cwd, env, platforms: 'all' }, async () => {
        if (writeActive) overlapped = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      hold.open();
      await Promise.all([write, read]);
      expect(overlapped).toBe(false);
    }
  });

  it('reports queue wait duration via onWait only when an admission entry actually queues', async () => {
    const waits: Array<{ label?: string; waitMs: number }> = [];
    const admission = createInstallAdmission({
      limit: 1,
      onWait: ({ label, waitMs }) => { waits.push({ label, waitMs }); },
    });
    const hold = gate();
    const first = admission.run([{ kind: 'key', value: 'a' }], async () => {
      await hold.wait;
    }, undefined, 'claude');
    const second = admission.run([{ kind: 'key', value: 'b' }], async () => undefined, undefined, 'codex');
    await new Promise((resolve) => setTimeout(resolve, 25));
    hold.open();
    await Promise.all([first, second]);
    expect(waits).toHaveLength(1);
    expect(waits[0]?.label).toBe('codex');
    expect(waits[0]!.waitMs).toBeGreaterThanOrEqual(15);
  });

  it('decouples independent native-host writes up to nativeHostLimit while capping local writes and keeping unified resource exclusion', async () => {
    const limits = installConcurrencyLimits();
    expect(INSTALL_CONCURRENCY_CAPS).toEqual({ reads: 4, writes: 2, nativeHostWrites: 4 });
    expect(limits.writes).toBeLessThanOrEqual(limits.nativeHostWrites);
    expect(limits.nativeHostWrites).toBeLessThanOrEqual(limits.reads);
    expect(() => createInstallAdmission({ limit: 3, nativeHostLimit: 2 })).toThrow(RangeError);

    const admission = createInstallAdmission({ limit: 2, nativeHostLimit: 4 });
    const releaseHosts = gate();
    const releaseLocal = gate();
    const started: string[] = [];

    // Two local tasks fill localLimit=2; a third local task must queue, while two independent
    // native-host tasks still dispatch concurrently up to totalLimit=4.
    const local1 = admission.run([{ kind: 'key', value: 'local-1' }], async () => {
      started.push('local-1'); await releaseLocal.wait;
    }, undefined, 'generic', 'local');
    const local2 = admission.run([{ kind: 'key', value: 'local-2' }], async () => {
      started.push('local-2'); await releaseLocal.wait;
    }, undefined, 'commands', 'local');
    const local3 = admission.run([{ kind: 'key', value: 'local-3' }], async () => {
      started.push('local-3');
    }, undefined, 'generic', 'local');
    const hostA = admission.run([{ kind: 'key', value: 'claude-root' }], async () => {
      started.push('claude-1'); await releaseHosts.wait;
    }, undefined, 'claude', 'native-host');
    // Same platform resource must still serialize even when nativeHostLimit has free slots.
    const hostASameResource = admission.run([{ kind: 'key', value: 'claude-root' }], async () => {
      started.push('claude-2');
    }, undefined, 'claude', 'native-host');
    const hostB = admission.run([{ kind: 'key', value: 'pi-root' }], async () => {
      started.push('pi-1'); await releaseHosts.wait;
    }, undefined, 'pi', 'native-host');
    // Slot 5 (codex) must wait because totalLimit=4 is currently occupied (2 local + 2 native-host).
    const hostC = admission.run([{ kind: 'key', value: 'codex-root' }], async () => {
      started.push('codex-1');
    }, undefined, 'codex', 'native-host');

    expect(started).toEqual(['local-1', 'local-2', 'claude-1', 'pi-1']);
    releaseLocal.open();
    await Promise.all([local1, local2, local3]);
    expect(started).toContain('local-3');
    expect(started).toContain('codex-1');
    expect(started).not.toContain('claude-2');

    releaseHosts.open();
    await Promise.all([hostA, hostASameResource, hostB, hostC]);
    expect(started).toContain('claude-2');

    // Cross-lane conflict: a native-host write touching commands must still wait for local commands write.
    const holdCmd = gate();
    const crossOrder: string[] = [];
    const localCmd = admission.run([{ kind: 'key', value: 'shared-commands' }], async () => {
      crossOrder.push('local-cmd'); await holdCmd.wait;
    }, undefined, 'commands', 'local');
    const hostCmd = admission.run([{ kind: 'key', value: 'shared-commands' }], async () => {
      crossOrder.push('host-cmd');
    }, undefined, 'claude', 'native-host');
    expect(crossOrder).toEqual(['local-cmd']);
    holdCmd.open();
    await Promise.all([localCmd, hostCmd]);
    expect(crossOrder).toEqual(['local-cmd', 'host-cmd']);
  });
});
