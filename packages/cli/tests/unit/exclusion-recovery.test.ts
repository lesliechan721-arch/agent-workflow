import { describe, expect, it } from 'vitest';
import { createLifecycleData, receiptResult } from '../../src/commands/public-lifecycle-result.js';
import { deriveReceiptRecoveryFrontier, deriveRecoveryFrontier, deriveStatusRecoveryFrontier, projectPublicNextAction } from '../../src/lifecycle/recovery-advisor.js';
import { projectProviderAssessment, projectRootTarget } from '../../src/lifecycle/status-evaluator.js';
import type { RecoveryReceipt, RecoveryTarget } from '../../src/recovery/receipt.js';

function target(pluginId: string, scope: RecoveryTarget['scope'], skipped = true): RecoveryTarget {
  return { pluginId, scope, agent: 'codex', delivery: { kind: 'native', platform: 'codex' },
    execution: 'no-op', observation: 'verified', content: 'satisfied', blockers: [], requiredBy: [pluginId],
    ...(skipped ? { deploymentExclusions: [{
      platform: 'codex', scope: scope === 'user' ? { kind: 'user' } : { kind: 'project', projectRoot: '/project' },
      pluginId, productId: 'codex-app', product: null, reasonCode: 'clientVersionUnsupported',
      execution: 'not-run', recoveryActions: ['Check the client version.'],
    }] } : {}) };
}

const inspect = { kind: 'command', argv: ['aw', 'target', 'list'], reason: expect.any(String), requiresConfirmation: false };
const sync = (scope: string, ...plugins: string[]) => ({
  kind: 'command', argv: ['aw', 'plugin', 'sync', ...plugins, '--context', scope, '--target', 'codex'],
  reason: expect.any(String), requiresConfirmation: true,
});

describe('skipped product recovery', () => {
  it('aggregates only affected declared roots, including roots reached through a dependency', () => {
    const dependency = projectProviderAssessment(target('team/dep', 'user'));
    const a = projectRootTarget(target('team/a', 'user'));
    const b = projectRootTarget(target('team/b', 'user', false), [{
      kind: 'bound', pluginId: 'team/dep', providerScope: 'user', viaPath: ['team/b', 'team/dep'], assessment: dependency,
    }]);
    const c = projectRootTarget(target('team/c', 'user', false));
    const evidence = { rootResults: [a, b, c], declaredUserRoots: ['team/a', 'team/b', 'team/c'] };
    expect(projectPublicNextAction(deriveStatusRecoveryFrontier({
      ...evidence, exclusionRecovery: { complete: true },
    }))).toEqual([inspect, sync('user', 'team/a', 'team/b')]);

    const selected = { ...projectRootTarget(target('team/dep', 'user')),
      contributions: [{ root: 'team/b', scope: 'user' as const, path: ['team/b', 'team/dep'] }] };
    expect(projectPublicNextAction(deriveStatusRecoveryFrontier({
      ...evidence, rootResults: [], selectedTargets: [selected], exclusionRecovery: { complete: false },
    }))).toEqual([inspect, sync('user', 'team/b')]);
    expect(projectPublicNextAction(deriveStatusRecoveryFrontier({
      ...evidence, exclusionRecovery: { complete: true, enabledTargets: [] },
    }))).toEqual([inspect, { kind: 'manual', message: expect.stringMatching(/enable codex/u) }]);
    expect(deriveStatusRecoveryFrontier(evidence)).toEqual([]);
  });

  it('keeps unaffected User declarations and inherited providers out of Project sync', () => {
    const shared = target('team/a', 'user', false);
    const project = projectRootTarget(target('team/a', 'project'), [{
      kind: 'bound', pluginId: 'team/dep', providerScope: 'user', viaPath: ['team/a', 'team/dep'],
      assessment: projectProviderAssessment(target('team/dep', 'user')),
    }]);
    const evidence = { rootResults: [projectRootTarget(shared), project], declaredUserRoots: ['team/a'],
      exclusionRecovery: { complete: true, declaredProjectRoots: ['team/a'] } };
    const actions = projectPublicNextAction(deriveStatusRecoveryFrontier(evidence));
    expect(actions).toEqual([inspect,
      { kind: 'manual', message: expect.stringMatching(/team\/dep.*user/iu) },
      { kind: 'manual', message: expect.stringMatching(/Inspect.*Project location.*team\/a.*aw plugin status/u) },
    ]);
  });

  it('combines affected Project and User roots in a complete Project context', () => {
    const rootResults = [projectRootTarget(target('team/user', 'user')), projectRootTarget(target('team/project', 'project'))];
    const selected = { rootResults, declaredUserRoots: ['team/user'] };
    expect(projectPublicNextAction(deriveStatusRecoveryFrontier({
      ...selected, exclusionRecovery: { complete: true, declaredProjectRoots: ['team/project'] },
    }))).toEqual([inspect, sync('project')]);
    expect(projectPublicNextAction(deriveStatusRecoveryFrontier({
      ...selected, exclusionRecovery: { complete: false, declaredProjectRoots: ['team/project'] },
    }))).toEqual([inspect, sync('project', 'team/project', 'team/user')]);
    expect(projectPublicNextAction(deriveStatusRecoveryFrontier({
      ...selected, rootResults: [...rootResults, projectRootTarget(target('team/user', 'project', false))],
      exclusionRecovery: { complete: true, declaredProjectRoots: ['team/project', 'team/user'] },
    }))).toEqual([inspect, { kind: 'manual', message: expect.stringMatching(/Inspect.*Project location.*team\/project.*aw plugin status/u) }, sync('user')]);
  });

  it.each(['install', 'sync'] as const)('projects skipped faces in %s receipts without adding receipt recovery actions', (command) => {
    const selected = target('team/a', 'user', false);
    const dependency = { ...target('team/dep', 'user'), relation: 'dependency' as const,
      contributions: [{ root: 'team/a', scope: 'user' as const, path: ['team/a', 'team/dep'] }] };
    const receipt: RecoveryReceipt = {
      schemaVersion: 1, kind: 'aw-recovery', scope: 'user', command, ok: true,
      intent: { state: 'valid', roots: ['team/a', 'team/other'] }, requestedRoots: ['team/a'], requestedTargets: [selected],
      selection: { agents: ['codex'], origin: 'argument', preferences: 'valid' },
      blockers: [], errors: [], targetResults: [selected, dependency], remainingTargets: [], recoveryActions: [],
      declarationChanged: false, preferencesChanged: false, configChanged: false, outputsMayHaveChanged: false,
    };
    const data = createLifecycleData({ plugins: ['team/a'], scope: 'user', context: 'user', targets: ['codex'],
      targetOrigin: 'argument', mode: 'apply' }, receipt.intent, { scopes: ['user'], currentProject: false, otherProjects: 'unobserved' });
    expect(receiptResult(`plugin.${command}`, data, receipt)).toMatchObject({
      status: 'success', nextActions: [inspect, sync('user', 'team/a')],
    });
    expect(deriveReceiptRecoveryFrontier(receipt)).toEqual([]);
  });

  it('never suggests unsupported --target flags on aw plugin status in manual project recovery hints', () => {
    const syncHint = projectPublicNextAction(deriveRecoveryFrontier({
      roots: [{ position: { pluginId: 'team/a', agent: 'codex', scope: 'project', kind: 'exact-project' }, causes: [] }],
    }));
    const rebuildHint = projectPublicNextAction(deriveRecoveryFrontier({
      roots: [{ position: { pluginId: 'team/a', agent: 'codex', scope: 'project', kind: 'exact-project' }, causes: [], mode: 'rebuild' }],
    }));
    const opencodeHint = projectPublicNextAction(deriveRecoveryFrontier({
      diagnostics: [{ code: 'permissionRelatedProjectUpdateIncomplete', subject: { target: 'opencode', scope: 'project' },
        detail: { reasonCode: 'permissionRelatedProjectUpdateIncomplete', path: '/project/opencode.json' } }],
    }));
    for (const actions of [syncHint, rebuildHint, opencodeHint]) {
      expect(actions).toEqual([{ kind: 'manual', message: expect.stringContaining('aw plugin status --context project') }]);
      expect(actions[0]!.kind === 'manual' ? actions[0]!.message : '')
        .not.toMatch(/aw plugin status(?:(?!\bor\b|\bbefore\b|\bthen\b)[^.\n])*--target/u);
    }
  });
});
