import { describe, expect, it } from 'vitest';
import {
  LockedPreparedExecution,
  commitExpectedConfigStoreTransition,
  type ConfigStoreCommitTransitionProof,
  type ConfigStoreSnapshotState,
  type PreparedOfflineCleanupGroup,
  type PreparedRebuildGroup,
} from '../../src/lifecycle/locked-preparation.js';
import type { OperationPlan } from '../../src/commands/operation-plan.js';
import type { RecoveryPlan } from '../../src/lifecycle/operation-types.js';
import { createNativeObservationBatch } from '../../src/platforms/inspection-query.js';
import {
  advanceAwHomeMutationEpoch,
  awHomeMutationEpoch,
  withAwHomeMutationLock,
  type AwHomeMutationToken,
} from '../../src/utils/aw-home-mutation-lock.js';
import { getCurrentSourceTestIsolation } from '../setup/test-isolation.js';

function createStubRecoveryPlan(): { plan: RecoveryPlan; disposed: () => number } {
  let disposeCount = 0;
  const plan = {
    command: 'sync',
    nativeGroups: [],
    context: {
      dispose: async () => {
        disposeCount += 1;
      },
    },
  } as unknown as RecoveryPlan;
  return { plan, disposed: () => disposeCount };
}

function createStubOperationPlan(id: string): OperationPlan {
  return { planFingerprint: `fp-${id}` } as unknown as OperationPlan;
}

function createStubRebuildGroup(sealInputEpoch: number): PreparedRebuildGroup {
  return {
    context: {} as PreparedRebuildGroup['context'],
    dependencyPlan: { targets: [] },
    ownedTextTargets: new Set(),
    skillMarkerTargets: new Set(),
    sealInputEpoch,
    targetActions: [],
    configDigests: [],
    deploymentPlans: [
      { binding: { platform: 'codex' } },
    ] as unknown as PreparedRebuildGroup['deploymentPlans'],
    deploymentExclusions: [],
    preparedTargets: new Map(),
    preparedTargetErrors: new Map(),
  };
}

function createStubCleanupGroup(sealInputEpoch: number): PreparedOfflineCleanupGroup {
  return {
    sealInputEpoch,
    evidenceKey: 'cleanup-key',
    fullNativeCoverage: true,
    nativePreparation: {
      targets: new Map([
        ['t1', { identity: { platform: 'codex' } }],
      ]),
    } as unknown as PreparedOfflineCleanupGroup['nativePreparation'],
  };
}

async function setupBoundLockedPlan(
  token: AwHomeMutationToken,
  options: { withCleanup?: boolean } = {},
) {
  const batch = createNativeObservationBatch({
    phase: 'locked-execution',
    onInvalidate: (impact) => advanceAwHomeMutationEpoch(token, impact === 'all' ? 'inputs' : 'outputs'),
  });
  const owner = new LockedPreparedExecution(token, batch);
  const { plan } = createStubRecoveryPlan();
  const opPlan = createStubOperationPlan('deploy');
  const cleanupOpPlan = createStubOperationPlan('cleanup');
  const initialInputEpoch = awHomeMutationEpoch(token, 'inputs');
  LockedPreparedExecution.retainGroup(batch, opPlan, createStubRebuildGroup(initialInputEpoch));
  if (options.withCleanup) {
    LockedPreparedExecution.retainCleanupGroup(batch, cleanupOpPlan, createStubCleanupGroup(initialInputEpoch));
  }
  plan.nativeGroups = (options.withCleanup ? [opPlan, cleanupOpPlan] : [opPlan]).map((operationPlan) =>
    ({ preview: { operationPlan } })) as RecoveryPlan['nativeGroups'];
  owner.bind(plan, JSON.stringify({ id: 'reviewed' }));
  return { owner, batch, plan, opPlan, cleanupOpPlan };
}

describe('commitExpectedConfigStoreTransition dual-epoch continuity proof', () => {
  it('drops stale replaced previews at bind while protecting live child groups and rejecting missing groups', async () => {
    await withAwHomeMutationLock({ env: getCurrentSourceTestIsolation().env, tracksWrites: true, action: async (token) => {
      const batch = createNativeObservationBatch({ phase: 'locked-execution' });
      const owner = new LockedPreparedExecution(token, batch);
      const { plan } = createStubRecoveryPlan();
      const { plan: child } = createStubRecoveryPlan();
      const obsolete = createStubOperationPlan('obsolete');
      const active = createStubOperationPlan('current');
      const epoch = awHomeMutationEpoch(token, 'inputs');
      LockedPreparedExecution.retainGroup(batch, obsolete, createStubRebuildGroup(epoch));
      LockedPreparedExecution.retainCleanupGroup(batch, obsolete, createStubCleanupGroup(epoch));
      advanceAwHomeMutationEpoch(token, 'inputs');
      child.nativeGroups = [{ preview: { operationPlan: active } }] as RecoveryPlan['nativeGroups'];
      plan.joint = { children: [child] } as RecoveryPlan['joint'];
      LockedPreparedExecution.retainGroup(batch, active, createStubRebuildGroup(epoch + 1));
      owner.bind(plan, '{}');
      expect(LockedPreparedExecution.isFreshForToken(plan, token)).toBe(true);
      expect(LockedPreparedExecution.hasCompleteRebuildGroups(plan, token)).toBe(true);
      LockedPreparedExecution.retireGroup(batch, active);
      expect(LockedPreparedExecution.hasCompleteRebuildGroups(plan, token)).toBe(false);
      expect(LockedPreparedExecution.isFreshForToken(plan, token)).toBe(false);
    } });
  });

  it('only advances the expected input step during execution and consumes each rebuild once', async () => {
    await withAwHomeMutationLock({ env: getCurrentSourceTestIsolation().env, tracksWrites: true, action: async (token) => {
      const { owner, batch, plan, opPlan, cleanupOpPlan } = await setupBoundLockedPlan(token, { withCleanup: true });
      const before = awHomeMutationEpoch(token, 'inputs');
      owner.acceptCommittedInputEpoch(before, before + 1, 'all-groups');
      expect(LockedPreparedExecution.isFreshForToken(plan, token)).toBe(true);
      expect(LockedPreparedExecution.consume(plan, token, () => ({ id: 'reviewed' }))).toBe(owner);
      owner.acceptCommittedInputEpoch(before, before + 2, 'all-groups');
      expect(owner.peekRebuildGroup(opPlan)).toBeDefined();
      advanceAwHomeMutationEpoch(token, 'inputs');
      expect(owner.peekRebuildGroup(opPlan)).toBeUndefined();
      owner.acceptCommittedInputEpoch(before, before + 1, 'all-groups');
      expect(owner.peekRebuildGroup(opPlan)).toBeDefined();
      expect(LockedPreparedExecution.consumeCleanupGroup(batch, token, cleanupOpPlan)).toBeDefined();
      expect(LockedPreparedExecution.consumeGroup(batch, token, opPlan)).toBeDefined();
      expect(LockedPreparedExecution.consumeGroup(batch, token, opPlan)).toBeUndefined();
    } });
  });

  it('advances preparedEpoch and all retained group inputEpochs on valid single-step commit ({ exists: true })', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (token) => {
        const { batch, plan, opPlan, cleanupOpPlan } = await setupBoundLockedPlan(token, { withCleanup: true });
        const beforeWriteEpoch = awHomeMutationEpoch(token, 'all');
        const beforeInputEpoch = awHomeMutationEpoch(token, 'inputs');
        advanceAwHomeMutationEpoch(token, 'inputs');
        const afterWriteEpoch = awHomeMutationEpoch(token, 'all');
        const afterInputEpoch = awHomeMutationEpoch(token, 'inputs');
        const canonicalBytes = '{"schemaVersion":6,"common":{"mode":"fast"},"platforms":{}}\n';

        const ok = commitExpectedConfigStoreTransition(plan, {
          token,
          expectedBeforeWriteEpoch: beforeWriteEpoch,
          expectedAfterWriteEpoch: afterWriteEpoch,
          expectedBeforeInputEpoch: beforeInputEpoch,
          expectedAfterInputEpoch: afterInputEpoch,
          proposedStoreState: { exists: true, canonicalBytes },
          committedStoreState: { exists: true, canonicalBytes },
          referenceEvidenceMatches: true,
          commandEvidenceMatches: true,
        });

        expect(ok).toBe(true);
        const consumed = LockedPreparedExecution.consume(plan, token, () => ({ id: 'reviewed' }));
        expect(consumed).toBeDefined();
        expect(LockedPreparedExecution.consumeGroup(batch, token, opPlan)).toBeDefined();
        expect(LockedPreparedExecution.consumeCleanupGroup(batch, token, cleanupOpPlan)).toBeDefined();
        await plan.context.dispose();
      },
    });
  });

  it('accepts deleting the last config layer when both proposed and committed states are { exists: false }', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (token) => {
        const { batch, plan, opPlan } = await setupBoundLockedPlan(token);
        const beforeWriteEpoch = awHomeMutationEpoch(token, 'all');
        const beforeInputEpoch = awHomeMutationEpoch(token, 'inputs');
        advanceAwHomeMutationEpoch(token, 'inputs');

        const ok = commitExpectedConfigStoreTransition(plan, {
          token,
          expectedBeforeWriteEpoch: beforeWriteEpoch,
          expectedAfterWriteEpoch: awHomeMutationEpoch(token, 'all'),
          expectedBeforeInputEpoch: beforeInputEpoch,
          expectedAfterInputEpoch: awHomeMutationEpoch(token, 'inputs'),
          proposedStoreState: { exists: false },
          committedStoreState: { exists: false },
          referenceEvidenceMatches: true,
          commandEvidenceMatches: true,
        });

        expect(ok).toBe(true);
        expect(LockedPreparedExecution.consume(plan, token, () => ({ id: 'reviewed' }))).toBeDefined();
        expect(LockedPreparedExecution.consumeGroup(batch, token, opPlan)).toBeDefined();
        await plan.context.dispose();
      },
    });
  });

  it('rejects re-authorizing a stale seal after an intervening same-lock write even when preferences were restored', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (token) => {
        const { batch, plan, opPlan } = await setupBoundLockedPlan(token);
        // Simulate an intervening same-lock write (e.g., toggle preferences and restore).
        advanceAwHomeMutationEpoch(token, 'inputs');
        advanceAwHomeMutationEpoch(token, 'inputs');

        const beforeWriteEpoch = awHomeMutationEpoch(token, 'all');
        const beforeInputEpoch = awHomeMutationEpoch(token, 'inputs');
        advanceAwHomeMutationEpoch(token, 'inputs');

        const ok = commitExpectedConfigStoreTransition(plan, {
          token,
          expectedBeforeWriteEpoch: beforeWriteEpoch,
          expectedAfterWriteEpoch: awHomeMutationEpoch(token, 'all'),
          expectedBeforeInputEpoch: beforeInputEpoch,
          expectedAfterInputEpoch: awHomeMutationEpoch(token, 'inputs'),
          proposedStoreState: { exists: true, canonicalBytes: '{}\n' },
          committedStoreState: { exists: true, canonicalBytes: '{}\n' },
          referenceEvidenceMatches: true,
          commandEvidenceMatches: true,
        });

        expect(ok).toBe(false);
        expect(LockedPreparedExecution.consume(plan, token, () => ({ id: 'reviewed' }))).toBeUndefined();
        expect(LockedPreparedExecution.consumeGroup(batch, token, opPlan)).toBeUndefined();
        await plan.context.dispose();
      },
    });
  });

  it('rejects when post-commit write or input epoch does not advance by exact +1 or mismatches live epoch', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (token) => {
        // Case A: extra interleaved write during commit (+2 instead of +1).
        const first = await setupBoundLockedPlan(token);
        const beforeWriteA = awHomeMutationEpoch(token, 'all');
        const beforeInputA = awHomeMutationEpoch(token, 'inputs');
        advanceAwHomeMutationEpoch(token, 'inputs');
        advanceAwHomeMutationEpoch(token, 'inputs');
        expect(commitExpectedConfigStoreTransition(first.plan, {
          token,
          expectedBeforeWriteEpoch: beforeWriteA,
          expectedAfterWriteEpoch: beforeWriteA + 1,
          expectedBeforeInputEpoch: beforeInputA,
          expectedAfterInputEpoch: beforeInputA + 1,
          proposedStoreState: { exists: false },
          committedStoreState: { exists: false },
          referenceEvidenceMatches: true,
          commandEvidenceMatches: true,
        })).toBe(false);
        expect(commitExpectedConfigStoreTransition(first.plan, {
          token,
          expectedBeforeWriteEpoch: beforeWriteA,
          expectedAfterWriteEpoch: beforeWriteA + 2,
          expectedBeforeInputEpoch: beforeInputA,
          expectedAfterInputEpoch: beforeInputA + 2,
          proposedStoreState: { exists: false },
          committedStoreState: { exists: false },
          referenceEvidenceMatches: true,
          commandEvidenceMatches: true,
        })).toBe(false);
        await first.plan.context.dispose();

        // Case B: outputs-only write epoch advanced, input epoch did not advance.
        const second = await setupBoundLockedPlan(token);
        const beforeWriteB = awHomeMutationEpoch(token, 'all');
        const beforeInputB = awHomeMutationEpoch(token, 'inputs');
        advanceAwHomeMutationEpoch(token, 'outputs');
        expect(commitExpectedConfigStoreTransition(second.plan, {
          token,
          expectedBeforeWriteEpoch: beforeWriteB,
          expectedAfterWriteEpoch: beforeWriteB + 1,
          expectedBeforeInputEpoch: beforeInputB,
          expectedAfterInputEpoch: beforeInputB + 1,
          proposedStoreState: { exists: false },
          committedStoreState: { exists: false },
          referenceEvidenceMatches: true,
          commandEvidenceMatches: true,
        })).toBe(false);
        await second.plan.context.dispose();
      },
    });
  });

  it('rejects store byte/existence mismatch, reference mismatch, command mismatch, and external host epoch drift', async () => {
    const isolation = getCurrentSourceTestIsolation();
    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (token) => {
        const makeCase = async (
          mutate: (ctx: {
            base: ConfigStoreCommitTransitionProof;
            batch: ReturnType<typeof createNativeObservationBatch>;
          }) => ConfigStoreCommitTransitionProof,
        ) => {
          const { batch, plan } = await setupBoundLockedPlan(token);
          const beforeWrite = awHomeMutationEpoch(token, 'all');
          const beforeInput = awHomeMutationEpoch(token, 'inputs');
          advanceAwHomeMutationEpoch(token, 'inputs');
          const base: ConfigStoreCommitTransitionProof = {
            token,
            expectedBeforeWriteEpoch: beforeWrite,
            expectedAfterWriteEpoch: awHomeMutationEpoch(token, 'all'),
            expectedBeforeInputEpoch: beforeInput,
            expectedAfterInputEpoch: awHomeMutationEpoch(token, 'inputs'),
            proposedStoreState: { exists: true, canonicalBytes: '{"a":1}\n' },
            committedStoreState: { exists: true, canonicalBytes: '{"a":1}\n' },
            referenceEvidenceMatches: true,
            commandEvidenceMatches: true,
          };
          const proof = mutate({ base, batch });
          const result = commitExpectedConfigStoreTransition(plan, proof);
          await plan.context.dispose();
          return result;
        };

        // Different canonical bytes
        expect(await makeCase(({ base }) => ({
          ...base,
          committedStoreState: { exists: true, canonicalBytes: '{"a":2}\n' },
        }))).toBe(false);

        // Exists vs missing mismatch
        expect(await makeCase(({ base }) => ({
          ...base,
          committedStoreState: { exists: false } as ConfigStoreSnapshotState,
        }))).toBe(false);

        // Missing vs exists mismatch
        expect(await makeCase(({ base }) => ({
          ...base,
          proposedStoreState: { exists: false } as ConfigStoreSnapshotState,
        }))).toBe(false);

        // Reference evidence mismatch
        expect(await makeCase(({ base }) => ({
          ...base,
          referenceEvidenceMatches: false,
        }))).toBe(false);

        // Command package evidence mismatch
        expect(await makeCase(({ base }) => ({
          ...base,
          commandEvidenceMatches: false,
        }))).toBe(false);

        // External host platform epoch drift
        expect(await makeCase(({ base, batch }) => {
          batch.invalidatePlatform('codex');
          return base;
        })).toBe(false);
      },
    });
  });

  it('rejects wrong or expired token and already-consumed plans', async () => {
    const isolation = getCurrentSourceTestIsolation();
    let expiredToken!: AwHomeMutationToken;
    let expiredPlan!: RecoveryPlan;
    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (token) => {
        expiredToken = token;
        const bound = await setupBoundLockedPlan(token);
        expiredPlan = bound.plan;
      },
    });

    expect(commitExpectedConfigStoreTransition(expiredPlan, {
      token: expiredToken,
      expectedBeforeWriteEpoch: 0,
      expectedAfterWriteEpoch: 1,
      expectedBeforeInputEpoch: 0,
      expectedAfterInputEpoch: 1,
      proposedStoreState: { exists: false },
      committedStoreState: { exists: false },
      referenceEvidenceMatches: true,
      commandEvidenceMatches: true,
    })).toBe(false);

    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (token) => {
        const { plan } = await setupBoundLockedPlan(token);
        // Consume first so plan is no longer pending transition.
        expect(LockedPreparedExecution.consume(plan, token, () => ({ id: 'reviewed' }))).toBeDefined();
        const beforeWrite = awHomeMutationEpoch(token, 'all');
        const beforeInput = awHomeMutationEpoch(token, 'inputs');
        advanceAwHomeMutationEpoch(token, 'inputs');
        expect(commitExpectedConfigStoreTransition(plan, {
          token,
          expectedBeforeWriteEpoch: beforeWrite,
          expectedAfterWriteEpoch: awHomeMutationEpoch(token, 'all'),
          expectedBeforeInputEpoch: beforeInput,
          expectedAfterInputEpoch: awHomeMutationEpoch(token, 'inputs'),
          proposedStoreState: { exists: false },
          committedStoreState: { exists: false },
          referenceEvidenceMatches: true,
          commandEvidenceMatches: true,
        })).toBe(false);
        await plan.context.dispose();
      },
    });
  });

  it('LockedPreparedExecution.isFreshForToken validates active token, dual epochs, batch epoch, and group/cleanup platform epochs', async () => {
    const isolation = getCurrentSourceTestIsolation();
    let releasedToken!: AwHomeMutationToken;
    let releasedPlan!: RecoveryPlan;

    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (token) => {
        // Fresh bound plan with both rebuild and cleanup groups.
        const fresh = await setupBoundLockedPlan(token, { withCleanup: true });
        expect(LockedPreparedExecution.isFreshForToken(fresh.plan, token)).toBe(true);

        // Outputs-only epoch bump invalidates 'all' epoch.
        advanceAwHomeMutationEpoch(token, 'outputs');
        expect(LockedPreparedExecution.isFreshForToken(fresh.plan, token)).toBe(false);
        await fresh.plan.context.dispose();

        // Inputs epoch bump invalidates both 'all' and 'inputs' epochs.
        const inputStale = await setupBoundLockedPlan(token, { withCleanup: true });
        expect(LockedPreparedExecution.isFreshForToken(inputStale.plan, token)).toBe(true);
        advanceAwHomeMutationEpoch(token, 'inputs');
        expect(LockedPreparedExecution.isFreshForToken(inputStale.plan, token)).toBe(false);
        await inputStale.plan.context.dispose();

        // External host platform epoch drift invalidates batch/group freshness.
        const platformStale = await setupBoundLockedPlan(token, { withCleanup: true });
        expect(LockedPreparedExecution.isFreshForToken(platformStale.plan, token)).toBe(true);
        platformStale.batch.invalidatePlatform('codex');
        expect(LockedPreparedExecution.isFreshForToken(platformStale.plan, token)).toBe(false);
        await platformStale.plan.context.dispose();

        // Consumed (executing) plan is no longer fresh.
        const executing = await setupBoundLockedPlan(token);
        expect(LockedPreparedExecution.isFreshForToken(executing.plan, token)).toBe(true);
        expect(LockedPreparedExecution.consume(executing.plan, token, () => ({ id: 'reviewed' }))).toBeDefined();
        expect(LockedPreparedExecution.isFreshForToken(executing.plan, token)).toBe(false);
        await executing.plan.context.dispose();

        // Disposed plan is no longer fresh.
        const disposed = await setupBoundLockedPlan(token);
        expect(LockedPreparedExecution.isFreshForToken(disposed.plan, token)).toBe(true);
        await disposed.plan.context.dispose();
        expect(LockedPreparedExecution.isFreshForToken(disposed.plan, token)).toBe(false);

        // Capture a bound plan whose token will expire after lock release.
        const expiring = await setupBoundLockedPlan(token);
        releasedToken = token;
        releasedPlan = expiring.plan;
      },
    });

    // Expired token is not fresh.
    expect(LockedPreparedExecution.isFreshForToken(releasedPlan, releasedToken)).toBe(false);

    // Different active token cannot validate a plan bound to another token.
    await withAwHomeMutationLock({
      env: isolation.env,
      tracksWrites: true,
      action: async (otherToken) => {
        expect(LockedPreparedExecution.isFreshForToken(releasedPlan, otherToken)).toBe(false);
      },
    });
  });
});
