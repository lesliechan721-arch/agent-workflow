import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createApiClient } from '../src/api/apiClient.js';
import { GridAttentionBar, OperationNodeResults, RootCauseBlockerList } from '../src/features/lifecycle/OperationDisclosure.js';
import { EffectReview } from '../src/features/lifecycle/OperationFeedback.js';
import { attentionSummary } from '../src/features/lifecycle/attention.js';
import { GlobalDependencyGraph } from '../src/features/plugins/GlobalDependencyGraph.js';
import styles from '../src/features/lifecycle/OperationProgressModal.module.css';
import { buildOperationAttentionModel, classifyConfirmationEffect, collectGridAttentionBlockers } from '../src/features/lifecycle/operationAttentionModel.js';
import {
  buildAiHandoffPrompt, HANDOFF_INVOCATION_PREFIX, sanitizeHandoffText, selectDefaultHandoffAgent,
} from '../src/features/lifecycle/aiHandoffPrompt.ts';
import { humanizeDiagnostic } from '../src/i18n/humanizeEffects.ts';
import type { Receipt } from '../src/features/lifecycle/lifecyclePlan.js';
import type { ConfirmationEffect, Diagnostic, LifecycleNodeResult, NextAction, PluginStatusData } from '../src/types.js';
import { buildPluginSummaries } from '../src/utils/pluginStatus.js';
import { cleanup, fireEvent, render, screen, within } from './test-utils.js';

afterEach(cleanup);

const consumer = 'team/consumer';
const provider = 'team/provider';
const items = [
  { pluginId: consumer, sourceId: 'team', name: 'Consumer', version: '2', dependencies: [provider] },
  { pluginId: provider, sourceId: 'team', name: 'Provider', version: '2' },
];

function inventory(pluginId: string, summary: 'dependency-update-needed' | 'update-available') {
  return { pluginId, sourceId: 'team', sourceState: 'ready', blockerCodes: [], targetResults: [{
    pluginId, target: 'codex' as const, requirementScope: 'user' as const, summary, blockerCodes: [],
    own: { physicalScope: 'user' as const, deployments: [{ installedVersion: summary === 'update-available' ? '1' : '2' }] },
  }] };
}

function status(independent: boolean): PluginStatusData {
  const primary = inventory(consumer, 'dependency-update-needed');
  return {
    requirements: { state: 'valid', declarations: [{ scope: 'user', state: 'valid',
      roots: independent ? [consumer, provider] : [consumer] }] },
    inventory: independent ? [primary, inventory(provider, 'update-available')] : [primary],
    dependencyInstallations: independent ? [] : [{ pluginId: provider, requiredBy: [consumer], targetResults: [{
      target: 'codex', physicalScope: 'user', summary: 'update-available', installedVersion: '1',
      expectedVersion: '2', deliveryPath: null, blockerCodes: [],
    }] }],
  };
}

it.each([true, false])('counts one provider update and groups it by ownership (independent %s)', independent => {
  const summaries = buildPluginSummaries(items, status(independent), 'user');
  const [owner, dependency] = summaries;
  expect(owner).toMatchObject({ hasOwnUpdate: false, hasDependencyUpdate: true, hasUpdate: false, visualState: 'healthy' });
  expect(dependency).toMatchObject({ hasOwnUpdate: true, hasDependencyUpdate: false, hasUpdate: true, visualState: 'update-available' });
  const { upgrades, plugins, groups } = attentionSummary(summaries, false);
  expect(upgrades).toBe(1);
  expect(plugins).toEqual([dependency]);
  expect([...groups]).toEqual(independent ? [[dependency, []]] : [[owner, [dependency]]]);
});

const current = { inputMatch: 'current', outputHealth: 'intact', activationHealth: 'active',
  permissionHealth: 'aligned', capabilityOnlyEmpty: false, intentionallyEmpty: false, issues: [] } as const;

it('counts an intact own update even when a dependency masks it, excluding damaged or inactive copies', () => {
  const data = status(false);
  const rows = data.inventory![0].targetResults;
  const root = rows[0];
  const outdated = { ...current, inputMatch: 'outdated' } as const;
  const error = { severity: 'error', code: 'hostConfigInvalid', message: '' } as const;
  for (const [alignment, expected] of [
    [outdated, true], [{ ...current, permissionHealth: 'input-drift' }, true],
    [{ ...outdated, outputHealth: 'damaged' }, false], [{ ...outdated, outputHealth: 'missing' }, false],
    [{ ...outdated, activationHealth: 'disabled' }, false], [{ ...outdated, activationHealth: 'unverifiable' }, false],
    [{ ...outdated, permissionHealth: 'output-missing' }, false], [{ ...outdated, issues: [error] }, false],
    [{ ...outdated, intentionallyEmpty: true }, false],
  ] as const) {
    for (const summary of ['damaged', 'blocked'] as const) {
      const damaged = summary === 'damaged';
      rows[0] = { ...root, summary, blockerCodes: damaged ? [] : [error.code], own: { ...root.own, alignment },
        dependencies: [{ kind: 'bound', pluginId: provider, providerScope: 'user', viaPath: [consumer, provider],
          assessment: { physicalScope: 'user', alignment: damaged ? { ...current, outputHealth: 'damaged' }
            : { ...current, issues: [error] } } }] };
      const [owner] = buildPluginSummaries(items, data, 'user');
      expect(owner).toMatchObject({ worstSummary: summary, visualState: 'attention', hasOwnUpdate: expected, hasDependencyUpdate: false });
      expect(attentionSummary([owner], false).upgrades).toBe(Number(expected));
    }
  }
});

it('prioritizes an own update on another Agent, but does not claim an update for unreadable or retired plugins', () => {
  const data = status(true);
  const row = data.inventory![0];
  row.targetResults.push({ ...inventory(consumer, 'update-available').targetResults[0], target: 'pi' });
  expect(buildPluginSummaries(items, data, 'user')[0]).toMatchObject({ hasOwnUpdate: true, hasDependencyUpdate: false });
  const noUpdate = { hasUpdate: false, hasOwnUpdate: false, hasDependencyUpdate: false };
  expect(buildPluginSummaries(items, data, 'user', { status: 'failed' })[0]).toMatchObject(noUpdate);
  row.sourceState = 'missing';
  expect(buildPluginSummaries(items, data, 'user')[0]).toMatchObject(noUpdate);
});

it('shows a quiet dependency label without an upgrade arrow on the consumer in the graph and preview', () => {
  const summaries = buildPluginSummaries(items, status(true), 'user');
  render(createElement(GlobalDependencyGraph, { locale: 'en', summaries, matches: summaries, filtered: false,
    showAll: false, onShowAll: vi.fn(), onOpenDetail: vi.fn() }));
  const node = screen.getByRole('button', { name: /Consumer/ });
  expect(node.textContent).toContain('Dependency update available');
  expect(node.textContent).not.toContain('→');
  expect(screen.getByRole('button', { name: /Provider/ }).textContent).toContain('v1 → v2');
  fireEvent.click(node);
  const preview = screen.getByRole('complementary');
  expect(preview.textContent).toContain('Dependency update available');
  const updates = within(preview).getByRole('button', { name: /Dependencies with updates.*1/ });
  expect(updates.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(updates);
  fireEvent.click(within(preview).getByRole('button', { name: 'Provider' }));
  expect(screen.getByRole('complementary', { name: 'Provider' }).textContent).toContain('v1 → v2');
});

const base = { locale: 'en', hasResolveHandler: true } as const;
const file = { code: 'hostConfigInvalid', target: 'pi', scope: 'user', path: '/home/.pi/settings.json' } as const;
const invalid: Diagnostic = { code: file.code, severity: 'error', message: '',
  subject: { target: file.target, scope: file.scope }, detail: { path: file.path, reasonCode: 'hostConfigSyntaxInvalid' } };
const command = (...argv: string[]): NextAction => ({ kind: 'command', argv, requiresConfirmation: true, reason: '' });
const blocked: Receipt['result'] = {
  schemaVersion: 2, command: 'plugin.sync', status: 'blocked', data: {}, diagnostics: [], nextActions: [],
};

it('groups blocked targets by root cause (code, target, scope, reasonCode) while preserving full affected plugin sets', () => {
  const code = 'pluginUnavailable';
  const rows = (['user', 'project'] as const).flatMap(scope => (['codex', 'claude'] as const)
    .map(target => ({ pluginId: consumer, target, scope, blockerCode: code, recoveryHintKey: code })));
  const model = buildOperationAttentionModel({ ...base, pluginDisplayNames: new Map([[consumer, 'Browser Use'], [provider, 'Provider']]),
    result: { ...blocked, data: { skippedBlockedTargets: [
      ...rows, rows[0],
      { ...rows[0], pluginId: provider },
      { ...rows[0], blockerCode: 'targetUnavailable' },
    ] },
    diagnostics: rows.map(({ pluginId, target, scope }) => ({ code, severity: 'error', message: '', subject: { pluginId, target, scope } })) } });
  // 4 distinct (code, target, scope) for pluginUnavailable + 1 for targetUnavailable = 5 grouped root causes
  expect(model.unrecoverableBlockers).toHaveLength(5);
  const codexUser = model.unrecoverableBlockers.find(b => b.code === code && b.target === 'codex' && b.scope === 'user')!;
  expect(codexUser.affectedPluginIds).toEqual([consumer, provider]);
  expect(codexUser.affectedDisplayNames).toEqual(['Browser Use', 'Provider']);
  expect(codexUser.affectedCount).toBe(2);
  expect(model.secondaryDiagnostics).toEqual([]);
  const onResolve = vi.fn();
  render(createElement(RootCauseBlockerList, { locale: 'en', blockers: [codexUser], onResolve }));
  fireEvent.click(screen.getByRole('button', { name: new RegExp(`${codexUser.title} · `) }));
  expect(onResolve).toHaveBeenCalledWith({ pluginId: consumer, target: 'codex', scope: 'user', code });
});

it('shows each fallback command and manual step once across receipts', () => {
  const manual: NextAction = { kind: 'manual', message: 'Check status' };
  const read = command('aw', 'plugin', 'status');
  const scoped = command('aw', 'plugin', 'status', '--context', 'user');
  const { fallbackActions } = buildOperationAttentionModel({ ...base, result: { ...blocked,
    nextActions: [manual, read, { ...manual }, command('aw', 'plugin', 'status'), scoped] } });
  expect(fallbackActions).toEqual([manual, read, scoped]);
});

it('merges four project targets blocked by one global Agent file without losing uncovered recovery steps', () => {
  const ids = [consumer, provider, 'team/foo', 'team/bar'];
  const skipped = ids.map(pluginId => ({ pluginId, target: file.target, scope: 'project' as const,
    blockerCode: file.code, recoveryHintKey: 'hostConfigInvalid' }));
  const manual: NextAction = { kind: 'manual', message: 'Repair in an editor.' };
  const recover = command('aw', 'target', 'recover-config', file.target, '--scope', 'user', '--apply');
  const other = command('aw', 'target', 'recover-config', file.target, '--scope', 'project', '--apply');
  const sync = command('aw', 'plugin', 'sync', consumer, '--context', 'project', '--target', 'pi');
  const result: Receipt['result'] = { ...blocked, data: { skippedBlockedTargets: [...skipped, skipped[0]] },
    diagnostics: [invalid, { ...invalid, detail: { path: file.path, reasonCode: 'hostConfigDuplicateKey' } }],
    nextActions: [manual, recover, other, sync] };
  const model = buildOperationAttentionModel({ ...base, result, pluginDisplayNames: new Map([[consumer, 'Consumer']]),
    continuation: { action: 'sync', context: 'project', projectRoot: '/project', targets: ['pi'], plugins: [consumer] } });
  expect(model.hostConfigBlockers).toHaveLength(1);
  expect(model.hostConfigBlockers[0]).toMatchObject({ kind: 'host-config', hostConfigFile: file,
    affectedCount: 4, issue: { ...file, pluginId: consumer } });
  expect(model.hostConfigBlockers[0].affectedLabels).toHaveLength(4);
  expect(model.hostConfigBlockers[0].affectedLabels.join(' ')).toContain('Consumer');
  expect(model.secondaryDiagnostics).toEqual([]);
  expect(model.fallbackActions).toEqual([manual, other]);
  expect(buildOperationAttentionModel({ ...base, result, hasResolveHandler: false }).fallbackActions).toEqual(result.nextActions);
});

it('keeps separate files and bound dependency evidence, merging repeated root and skipped blockers', () => {
  const project = { ...invalid, subject: { target: 'pi', scope: 'project' as const },
    detail: { path: '/project/.pi/settings.json', reasonCode: 'hostConfigSyntaxInvalid' } };
  const assessment = { physicalScope: file.scope, alignment: { ...current, issues: [invalid] } };
  const code = 'targetUnavailable';
  const subject = { pluginId: provider, target: 'codex' as const, scope: 'user' as const };
  const cause: Diagnostic = { code, subject, severity: 'error', message: '' };
  const warning: Diagnostic = { code: 'configInvalid', severity: 'warning', message: '',
    subject, detail: { path: '/a', reasonCode: 'first' } };
  const another = { ...warning, detail: { path: '/a', reasonCode: 'second' } };
  const elsewhere = { ...cause, subject: { ...subject, scope: 'project' as const } };
  const model = buildOperationAttentionModel({ ...base, result: { ...blocked,
    data: {
      rootResults: [
        { pluginId: consumer, target: 'pi', requirementScope: 'project', summary: 'blocked', blockerCodes: [file.code],
          dependencies: [{ kind: 'bound', pluginId: provider, providerScope: 'user', viaPath: [consumer, provider], assessment }] },
        { ...subject, requirementScope: 'user', summary: 'blocked', blockerCodes: [code] },
      ],
      skippedBlockedTargets: [{ ...subject, blockerCode: code, recoveryHintKey: code }],
    }, diagnostics: [project, cause, warning, { ...warning, message: 'repeat' }, another, elsewhere],
  } });
  expect(model.hostConfigBlockers).toHaveLength(2);
  expect(model.hostConfigBlockers.find(b => b.hostConfigFile?.scope === 'user')).toMatchObject({ affectedCount: 1, hostConfigFile: file });
  expect(model.unrecoverableBlockers).toHaveLength(2);
  expect(model.unrecoverableBlockers.find(b => b.scope === 'user')).toMatchObject({ affectedCount: 1, issue: { ...subject, code } });
  expect(model.secondaryDiagnostics).toEqual([warning, another]);
});

it('classifies known effects into 5 tiers and keeps unknown impacts and new codes visible as notice even when disclosed', () => {
  const tiers = {
    danger: ['deletePluginConfig', 'configPurge', 'recoverHostConfig', 'removeCommandPackage',
      'deletePluginSource', 'deleteConfigProfile', 'publishRemote', 'overwriteCiWorkflow'],
    trust: ['trustHostProject'],
    permission: ['changeHostPermissions', 'changeRelatedProjectPermissions',
      'hostPermissionAdditionalImpact', 'retainInactiveCommandRestriction',
      'invocationPolicyNotApplied', 'hostPermissionRestored'],
    notice: ['futureCode', 'constructor'],
    routine: ['replaceSharedOutput', 'changeCrossScopeProvider', 'upgradePlugin', 'upgradeCommandPackage',
      'changeCommandRoutes', 'changeCommandRuntimeConfig', 'reviewCommandPackage', 'changeNativeTools',
      'replaceConfigProfile', 'pruneConfigProfile', 'updateCli', 'refreshTarget', 'writePluginConfig'],
  };
  for (const [tier, codes] of Object.entries(tiers)) {
    for (const code of codes) {
      expect(classifyConfirmationEffect({ code, impact: 'shared', message: '' }, [code]), code).toBe(tier);
      expect(classifyConfirmationEffect({ code, impact: 'unknown', message: '' }, [code]), code)
        .toBe(tier === 'danger' ? 'danger' : 'notice');
    }
  }
  for (const impact of ['selected-scope', 'shared', 'user-wide', 'unknown'] as const) {
    const source = { code: 'changeSource', impact, message: '' };
    expect(classifyConfirmationEffect(source)).toBe('notice');
    expect(classifyConfirmationEffect(source, ['changeSource'])).toBe(impact === 'unknown' ? 'notice' : 'routine');
    expect(classifyConfirmationEffect({ ...source, code: 'removeOwnedOutput' })).toBe(
      impact === 'unknown' ? 'notice' : impact === 'selected-scope' ? 'routine' : 'danger');
  }
});

it('separates danger, notice, trust, permission, and routine tiers cleanly', () => {
  const effects: ConfirmationEffect[] = [
    { code: 'changeHostPermissions', message: 'Allow git status', impact: 'selected-scope' },
    { code: 'replaceSharedOutput', message: '', impact: 'shared', actionLevel: 'update-shared-package' },
    { code: 'deletePluginConfig', message: '', impact: 'unknown' },
    { code: 'recoverHostConfig', message: '', impact: 'user-wide' },
    { code: 'changeCrossScopeProvider', message: '', impact: 'user-wide', actionLevel: 'upgrade-outdated' },
    { code: 'deletePluginConfig', message: '', impact: 'selected-scope' },
    { code: 'removeOwnedOutput', message: '', impact: 'unknown' },
    { code: 'removeOwnedOutput', message: '', impact: 'user-wide' },
  ];
  const model = buildOperationAttentionModel({ ...base, effects, disclosedEffects: ['deletePluginConfig'] });
  expect(model.dangerEffects.map(item => item.effect)).toEqual([effects[2], effects[3], effects[7]]);
  expect(model.dangerEffects[0]).toMatchObject({ tier: 'danger', count: 2, additionalRisk: true });
  expect(model.noticeEffects.map(item => item.effect)).toEqual([effects[6]]);
  expect(model.permissionDetails).toHaveLength(1);
  expect(model.permissionDetails[0]!.rawLines).toEqual(['Allow git status']);
  expect(model.routineEffects.map(item => item.effect)).toEqual([effects[1], effects[4]]);
});

it('renders danger alerts and gentle notices separately without mislabeling notices or permissions as high-risk', () => {
  const effects: ConfirmationEffect[] = [
    'deletePluginConfig', 'publishRemote', 'deleteConfigProfile', 'overwriteCiWorkflow',
    'changeHostPermissions', 'trustHostProject', 'unknownA', 'unknownB', 'unknownC', 'unknownD', 'refreshTarget',
  ].map(code => ({ code, impact: 'shared', message: '' }));
  render(createElement(EffectReview, { locale: 'en', effects, pluginDisplayNames: undefined }, createElement('p', null, 'Main')));
  const alert = screen.getByRole('alert');
  expect(alert.compareDocumentPosition(screen.getByText('Main')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText('Main').compareDocumentPosition(screen.getByRole('button', { name: /Routine changes/ }))
    & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(alert.querySelectorAll('.' + styles.riskDanger)).toHaveLength(3);
  expect(alert.querySelectorAll('.' + styles.riskNotice)).toHaveLength(0);
  // Overflow on danger is 1 high-risk impact; notices are NOT mislabeled as high-risk
  const dangerToggle = screen.getByRole('button', { name: '1 more high-risk impacts', expanded: false });
  fireEvent.click(dangerToggle);
  expect(dangerToggle.getAttribute('aria-expanded')).toBe('true');
  expect(within(alert).getByText('Replace publishing workflow')).toBeTruthy();
  // Permissions are hidden from L1 and placed in Permissions disclosure
  expect(within(alert).queryByText('Change Agent permissions')).toBeNull();
  expect(screen.getByRole('button', { name: /Permissions.*1/, expanded: false })).toBeTruthy();
  // Trust is calmly shown in "Will run automatically"
  expect(screen.getByRole('region', { name: 'Will run automatically' })).toBeTruthy();
});

it('classifies project trust on the receipt into calm trustEffects rather than danger or notice', () => {
  const trust: ConfirmationEffect = { code: 'trustHostProject', impact: 'selected-scope',
    subject: { target: 'pi', scope: 'project' }, message: 'Trust project in Pi.' };
  const model = buildOperationAttentionModel({ ...base, result: { ...blocked,
    data: { confirmation: { required: true, provided: false, effects: [trust] } } } });
  expect(model.dangerEffects).toEqual([]);
  expect(model.noticeEffects).toEqual([]);
  expect(model.trustEffects).toEqual([{ effect: trust, tier: 'trust', count: 1, additionalRisk: false }]);
});

it('deduplicates repeated receipt effects and groups identical humanized effect rows with a count', () => {
  const routes: ConfirmationEffect[] = Array.from({ length: 9 }, (_, i) => ({
    code: 'changeCommandRoutes', impact: 'user-wide', subject: { pluginId: provider, scope: 'user' },
    message: `Route change #${i + 1}`,
  }));
  const duplicateReceiptRoute = { ...routes[0] };
  const sameDisplayOtherPlugin: ConfirmationEffect = {
    code: 'changeCommandRoutes', impact: 'user-wide', subject: { pluginId: consumer, scope: 'user' },
    message: 'Other plugin route change',
  };
  const disclosedAndUnknown: ConfirmationEffect[] = [
    { code: 'unknownA', impact: 'user-wide', subject: { pluginId: provider, scope: 'user' }, message: 'A' },
    { code: 'unknownB', impact: 'unknown', subject: { pluginId: provider, scope: 'user' }, message: 'B' },
  ];
  const routineDupes: ConfirmationEffect[] = [
    { code: 'refreshTarget', impact: 'selected-scope', subject: { pluginId: provider, target: 'codex', scope: 'user' }, message: 'M1' },
    { code: 'refreshTarget', impact: 'selected-scope', subject: { pluginId: provider, target: 'codex', scope: 'user' }, message: 'M1' },
    { code: 'refreshTarget', impact: 'selected-scope', subject: { pluginId: provider, target: 'codex', scope: 'user' }, message: 'M2' },
  ];
  const displayNames = new Map([[provider, 'Same Name'], [consumer, 'Same Name']]);
  const all = [...routes, duplicateReceiptRoute, sameDisplayOtherPlugin, ...disclosedAndUnknown, ...routineDupes];
  const model = buildOperationAttentionModel({
    ...base, effects: all, disclosedEffects: ['unknownA', 'refreshTarget'], pluginDisplayNames: displayNames,
  });

  expect(model.dangerEffects).toEqual([]);
  expect(model.noticeEffects).toEqual([
    { effect: disclosedAndUnknown[0], tier: 'notice', count: 2, additionalRisk: true },
  ]);
  expect(model.routineEffects).toEqual([
    { effect: routes[0], tier: 'routine', count: 9, additionalRisk: false },
    { effect: sameDisplayOtherPlugin, tier: 'routine', count: 1, additionalRisk: false },
    { effect: routineDupes[0], tier: 'routine', count: 2, additionalRisk: false },
  ]);

  render(createElement(EffectReview, {
    locale: 'zh-CN', effects: [...routes, duplicateReceiptRoute, ...routineDupes],
    disclosed: ['refreshTarget'], pluginDisplayNames: new Map([[provider, 'Agent Subagent']]),
  }));
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('调整共享命令入口')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /常规变更影响.*11/, expanded: false }));
  expect(screen.getAllByText('调整共享命令入口')).toHaveLength(1);
  expect(screen.getByText('9 项')).toBeTruthy();
});

it('groups failures first, counts every node once and joins the matching location', () => {
  const nodeResults = (['applied', 'not-run', 'failed', 'no-op', 'partial'] as const).map((execution, i): LifecycleNodeResult =>
    ({ pluginId: 'team/node' + i, target: 'pi', scope: 'project', execution }));
  const root = { pluginId: 'team/node2', target: 'pi', requirementScope: 'project', summary: 'unconfirmed', blockerCodes: [] } as const;
  const { nodeSummary } = buildOperationAttentionModel({ ...base, result: { ...blocked, status: 'partial',
    data: { nodeResults, rootResults: [{ ...root, requirementScope: 'user' }, root] } } });
  expect(nodeSummary?.total).toBe(5);
  expect(nodeSummary?.failed.map(row => row.node)).toEqual([nodeResults[2], nodeResults[4]]);
  expect(nodeSummary?.failed[0].root).toBe(root);
  expect(nodeSummary?.skipped.map(row => row.node)).toEqual([nodeResults[1]]);
  expect(nodeSummary?.succeeded.map(row => row.node)).toEqual([nodeResults[0], nodeResults[3]]);
});

it('keeps failed nodes visible and reveals all details only on request', () => {
  const nodeResults = (['applied', 'failed', 'not-run', 'partial'] as const).map((execution, i): LifecycleNodeResult =>
    ({ pluginId: 'team/node' + i, target: 'pi', scope: 'project', execution }));
  const { nodeSummary } = buildOperationAttentionModel({ ...base, result: { ...blocked, status: 'partial', data: { nodeResults } } });
  render(createElement(OperationNodeResults, { locale: 'en', summary: nodeSummary }));
  const toggle = screen.getByRole('button', { name: /Execution details.*4/ });
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByText(/team\/node1/)).toBeTruthy();
  expect(screen.getByText(/team\/node3/)).toBeTruthy();
  expect(screen.queryByText(/team\/node0/)).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Applied')).toBeTruthy();
  expect(screen.getByText('Skipped')).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.queryByText('Applied')).toBeNull();
});

it('routes recovery to the actual file and keeps it usable when opening the folder fails', async () => {
  const { hostConfigBlockers } = buildOperationAttentionModel({ ...base, result: { ...blocked, diagnostics: [invalid],
    data: { skippedBlockedTargets: [consumer, provider].map(pluginId =>
      ({ pluginId, target: 'pi', scope: 'project', blockerCode: file.code, recoveryHintKey: '' })) } } });
  const revealHostConfigFolder = vi.fn(async () => ({ opened: false, path: file.path }));
  const onResolve = vi.fn();
  render(createElement(RootCauseBlockerList, { locale: 'en', blockers: hostConfigBlockers,
    apiClient: { revealHostConfigFolder }, activeContext: { kind: 'project', projectRoot: '/project' }, onResolve }));
  expect(screen.getByText(/Affected items.*2/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open containing folder' }));
  expect(revealHostConfigFolder).toHaveBeenCalledWith({ target: file.target, scope: 'user', context: 'project',
    expectedPath: file.path, projectRoot: '/project' });
  expect((await screen.findByRole('status')).textContent).toContain('Copy');
  expect(screen.getByRole('button', { name: 'Copy path' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Pi · Global · Recover settings/ }));
  expect(onResolve).toHaveBeenCalledWith({ ...file, pluginId: consumer });
});

it('combines file and status problems into one collapsed bar, then routes recovery and refresh separately', () => {
  const onRefreshStatus = vi.fn();
  const onOperation = vi.fn();
  const props = { locale: 'zh-CN' as const, summaries: [], activeContext: 'user' as const,
    apiClient: createApiClient({ getToken: () => null }), onRefreshStatus, onOperation };
  const view = render(createElement(GridAttentionBar, props));
  expect(screen.queryByRole('button')).toBeNull();
  view.rerender(createElement(GridAttentionBar, { ...props, statusUnreadable: true,
    statusDiagnostics: [invalid, invalid, { code: 'statusUnavailable', severity: 'error', message: '' }] }));
  const bar = screen.getByRole('button', { name: /待处理异常.*2/ });
  expect(bar.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByRole('button', { name: /恢复配置/ })).toBeNull();
  fireEvent.click(bar);
  fireEvent.click(screen.getByRole('button', { name: /恢复配置/ }));
  expect(onOperation).toHaveBeenCalledWith(expect.objectContaining({ kind: 'host-config', level: 'L2',
    request: expect.objectContaining({ expectedPath: file.path, apply: true }) }));
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect(onRefreshStatus).toHaveBeenCalledOnce();
});

it('ignores non-blocking advisories, update drift and card-surfaced repair warnings in GridAttentionBar while keeping real errors and degraded reads', () => {
  const props = { locale: 'zh-CN' as const, summaries: [], activeContext: 'user' as const,
    apiClient: createApiClient({ getToken: () => null }), onRefreshStatus: vi.fn(), onOperation: vi.fn() };
  const piPermissionNotices: Diagnostic[] = [
    {
      code: 'invocationPolicyNotApplied', severity: 'warning',
      message: 'Skipped invocation policy actions (allow) for permissions.subagent-read.',
      subject: { pluginId: 'official/agent-subagent', target: 'pi', scope: 'user', field: 'permissions.subagent-read' },
      detail: { reasonCode: 'delivery-unavailable', skippedPermissionActions: ['allow'] },
    },
    {
      code: 'invocationPolicyNotApplied', severity: 'warning',
      message: 'Skipped invocation policy actions (allow) for permissions.subagent-control.',
      subject: { pluginId: 'official/agent-subagent', target: 'pi', scope: 'user', field: 'permissions.subagent-control' },
      detail: { reasonCode: 'delivery-unavailable', skippedPermissionActions: ['allow'] },
    },
    {
      code: 'invocationPolicyNotApplied', severity: 'warning',
      message: 'Skipped invocation policy actions (allow) for permissions.web-feedback-read.',
      subject: { pluginId: 'official/web-feedback', target: 'pi', scope: 'user', field: 'permissions.web-feedback-read' },
      detail: { reasonCode: 'delivery-unavailable', skippedPermissionActions: ['allow'] },
    },
  ];
  const nonGridWarnings: Diagnostic[] = [
    ...piPermissionNotices,
    { code: 'skillInvocationPolicyNotGuaranteed', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'pi', scope: 'user', field: 'skill.demo' } },
    { code: 'hostPermissionAdditionalImpact', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'opencode', scope: 'user' } },
    { code: 'piAgentConsumerUnavailable', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'pi', scope: 'user' } },
    { code: 'opencodeNativeObservationRequired', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'opencode', scope: 'user' } },
    { code: 'nativeObservationSideEffects', severity: 'warning', message: '', subject: { target: 'opencode', scope: 'user' } },
    { code: 'nativeCompatibilitySourcePresent', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'grok', scope: 'user' } },
    { code: 'nativeCompatibilityOverlap', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'grok', scope: 'user' } },
    { code: 'permissionRelatedProjectUpdated', severity: 'info', message: '', subject: { pluginId: consumer, target: 'opencode', scope: 'project' } },
    { code: 'platformInputDrift', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'codex', scope: 'user' } },
    {
      code: 'platformContentDrift', severity: 'warning',
      message: 'The recorded host permission declarations differ from this plugin. Sync to apply them.',
      subject: { pluginId: consumer, target: 'opencode', scope: 'user', field: 'permissions' },
      detail: { reasonCode: 'permissionInputDrift', path: '/demo/opencode.json' },
    },
  ];

  const view = render(createElement(GridAttentionBar, { ...props, statusDiagnostics: nonGridWarnings }));
  expect(screen.queryByRole('button')).toBeNull();

  // Real CLI permissionInputDrift shape on an update-available card must not trigger GridAttentionBar,
  // while ordinary platformContentDrift without an attention card still remains visible.
  const updateData = status(true);
  const updateSummaries = buildPluginSummaries([items[0]], {
    ...updateData,
    inventory: [inventory(consumer, 'update-available')],
  }, 'user');
  const permissionInputDriftDiag: Diagnostic = {
    code: 'platformContentDrift', severity: 'warning',
    message: 'The recorded host permission declarations differ from this plugin. Sync to apply them.',
    subject: { pluginId: consumer, target: 'opencode', scope: 'user', field: 'permissions' },
    detail: { reasonCode: 'permissionInputDrift', path: '/demo/opencode.json' },
  };
  view.rerender(createElement(GridAttentionBar, { ...props, summaries: updateSummaries, statusDiagnostics: [permissionInputDriftDiag] }));
  expect(screen.queryByRole('button')).toBeNull();

  const plainContentDrift: Diagnostic = {
    code: 'platformContentDrift', severity: 'warning', message: '',
    subject: { pluginId: consumer, target: 'codex', scope: 'user' },
  };
  view.rerender(createElement(GridAttentionBar, { ...props, summaries: updateSummaries, statusDiagnostics: [plainContentDrift] }));
  expect(screen.getByRole('button', { name: /待处理异常.*1/ })).toBeTruthy();

  // nativePackageContentDrift can indicate either outdated or corrupted native copy:
  // only suppress when a matching card surfaces update-available or attention (and status is readable).
  const nativeCopyDrift: Diagnostic = {
    code: 'nativePackageContentDrift', severity: 'warning', message: '',
    subject: { pluginId: consumer, target: 'antigravity', scope: 'user' },
  };
  view.rerender(createElement(GridAttentionBar, { ...props, summaries: updateSummaries, statusDiagnostics: [nativeCopyDrift] }));
  expect(screen.queryByRole('button')).toBeNull();
  view.rerender(createElement(GridAttentionBar, { ...props, summaries: [], statusDiagnostics: [nativeCopyDrift] }));
  expect(screen.getByRole('button', { name: /待处理异常.*1/ })).toBeTruthy();

  // Mixed with a real damaged host config file: count only reflects the file, not skipped permission advisories.
  view.rerender(createElement(GridAttentionBar, { ...props, statusDiagnostics: [invalid, ...piPermissionNotices] }));
  const fileBar = screen.getByRole('button', { name: /待处理异常.*1/ });
  fireEvent.click(fileBar);
  expect(screen.queryByRole('button', { name: /附带诊断/ })).toBeNull();
  expect(screen.getByRole('button', { name: /恢复配置/ })).toBeTruthy();

  // Per-plugin repairable warnings already surfaced on an attention plugin card do not trigger a duplicate grid bar.
  const damagedData: PluginStatusData = {
    requirements: { state: 'valid', declarations: [{ scope: 'user', state: 'valid', roots: [consumer] }] },
    inventory: [{ pluginId: consumer, sourceId: 'team', sourceState: 'ready', blockerCodes: [], targetResults: [{
      pluginId: consumer, target: 'codex', requirementScope: 'user', summary: 'damaged', blockerCodes: [],
    }] }],
  };
  const damagedSummaries = buildPluginSummaries([items[0]], damagedData, 'user');
  const repairableWarning: Diagnostic = { code: 'platformPackageMissing', severity: 'warning', message: '',
    subject: { pluginId: consumer, target: 'codex', scope: 'user' } };
  view.rerender(createElement(GridAttentionBar, { ...props, summaries: damagedSummaries, statusDiagnostics: [repairableWarning] }));
  expect(screen.queryByRole('button')).toBeNull();

  // Fail-safe: when no attention card represents the plugin, the warning remains visible.
  view.rerender(createElement(GridAttentionBar, { ...props, summaries: [], statusDiagnostics: [repairableWarning] }));
  expect(screen.getByRole('button', { name: /待处理异常.*1/ })).toBeTruthy();

  // Degraded read / unconfirmed warnings and all errors must still surface in GridAttentionBar.
  for (const realIssue of [
    { code: 'configInventoryUnavailable', severity: 'warning', message: '' },
    { code: 'permissionOwnershipDegraded', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'opencode', scope: 'user' } },
    { code: 'piProjectTrustRequired', severity: 'warning', message: '', subject: { pluginId: consumer, target: 'pi', scope: 'project' } },
    { code: 'invocationPolicyNotApplied', severity: 'error', message: '', subject: { pluginId: consumer, target: 'pi', scope: 'user' } },
    { code: 'nativeCompatibilitySourcePresent', severity: 'error', message: '', subject: { pluginId: consumer, target: 'grok', scope: 'user' } },
    { code: 'nativeCompatibilityOverlap', severity: 'error', message: '', subject: { pluginId: consumer, target: 'grok', scope: 'user' } },
  ] satisfies Diagnostic[]) {
    view.rerender(createElement(GridAttentionBar, { ...props, statusDiagnostics: [realIssue] }));
    expect(screen.getByRole('button', { name: /待处理异常.*1/ }), realIssue.code).toBeTruthy();
  }
});

it('classifies confirmation effects into 5 tiers without mislabeling permissions/trust/unknown as high-risk', () => {
  expect(classifyConfirmationEffect({ code: 'trustHostProject', impact: 'selected-scope', message: '' })).toBe('trust');
  expect(classifyConfirmationEffect({ code: 'trustHostPlugin', impact: 'selected-scope', message: '' })).toBe('notice');
  for (const code of [
    'changeHostPermissions',
    'hostPermissionAdditionalImpact',
    'invocationPolicyNotApplied',
    'hostPermissionRestored',
    'retainInactiveCommandRestriction',
    'changeRelatedProjectPermissions',
  ]) {
    expect(classifyConfirmationEffect({ code, impact: 'selected-scope', message: '' }), code).toBe('permission');
    expect(classifyConfirmationEffect({ code, impact: 'shared', message: '' }), code).toBe('permission');
    expect(classifyConfirmationEffect({ code, impact: 'unknown', message: '' }), code).toBe('notice');
  }
  expect(classifyConfirmationEffect({ code: 'futureUnknownCode', impact: 'shared', message: '' })).toBe('notice');
  expect(classifyConfirmationEffect({ code: 'changeSource', impact: 'shared', message: '' })).toBe('notice');
  expect(classifyConfirmationEffect({ code: 'changeSource', impact: 'shared', message: '' }, ['changeSource'])).toBe('routine');
  expect(classifyConfirmationEffect({ code: 'removeOwnedOutput', impact: 'unknown', message: '' })).toBe('notice');
  expect(classifyConfirmationEffect({ code: 'removeOwnedOutput', impact: 'selected-scope', message: '' })).toBe('routine');
  expect(classifyConfirmationEffect({ code: 'removeOwnedOutput', impact: 'shared', message: '' })).toBe('danger');
  expect(classifyConfirmationEffect({ code: 'deletePluginConfig', impact: 'unknown', message: '' })).toBe('danger');
});

it('preserves distinct permission effect messages and post-execution permission diagnostics in permissionDetails', () => {
  const permEffects: ConfirmationEffect[] = [
    {
      code: 'changeHostPermissions', impact: 'selected-scope',
      subject: { pluginId: consumer, target: 'grok', scope: 'project', field: 'permissions.web-feedback-read' },
      message: 'Allow read-only web feedback commands (3 rules).',
    },
    {
      code: 'changeHostPermissions', impact: 'selected-scope',
      subject: { pluginId: consumer, target: 'grok', scope: 'project', field: 'permissions.web-feedback-control' },
      message: 'Allow control web feedback commands (7 rules).',
    },
  ];
  const precheckModel = buildOperationAttentionModel({
    ...base,
    effects: permEffects,
    pluginDisplayNames: new Map([[consumer, 'Web Feedback']]),
  });
  expect(precheckModel.dangerEffects).toEqual([]);
  expect(precheckModel.noticeEffects).toEqual([]);
  expect(precheckModel.permissionDetails).toHaveLength(1);
  expect(precheckModel.permissionDetails[0]!.context).not.toContain('permissions.');
  expect(precheckModel.permissionDetails[0]!.rawLines).toEqual([
    'Allow read-only web feedback commands (3 rules).',
    'Allow control web feedback commands (7 rules).',
  ]);

  // Post-execution: effects: [] MUST still preserve permission diagnostics in permissionDetails
  const postExecModel = buildOperationAttentionModel({
    ...base,
    effects: [],
    pluginDisplayNames: new Map([[consumer, 'Web Feedback']]),
    result: {
      ...blocked,
      status: 'success',
      diagnostics: [
        {
          code: 'hostPermissionAdditionalImpact',
          severity: 'warning',
          message: 'Prefix rule "aw-wf" also matches subcommands.',
          subject: { pluginId: consumer, target: 'grok', scope: 'project', field: 'permissions.web-feedback-read' },
          detail: { reasonCode: 'grok-manual-restriction-preserved', path: '/project/.grok/config.toml' },
        },
        {
          code: 'invocationPolicyNotApplied',
          severity: 'warning',
          message: 'Skipped allow rule on Pi.',
          subject: { pluginId: consumer, target: 'pi', scope: 'user' },
          detail: { reasonCode: 'delivery-unavailable' },
        },
      ],
    },
  });
  expect(postExecModel.permissionDetails).toHaveLength(2);
  expect(postExecModel.permissionDetails[0]!.source).toBe('diagnostic');
  expect(postExecModel.permissionDetails[0]!.rawLines).toContain('Prefix rule "aw-wf" also matches subcommands.');
  expect(postExecModel.permissionDetails[1]!.rawLines).toContain('Skipped allow rule on Pi.');
});

it('collects all root causes before collapsing: failed/partial nodes, multi-plugin raw diagnostics, and coexisting hostConfigInvalid', () => {
  const names = new Map([
    ['official/dev-workflow', '研发工作流'],
    ['official/frontend-design', '前端设计'],
    ['official/web-feedback', '网页批注'],
  ]);
  const model = buildOperationAttentionModel({
    locale: 'zh-CN',
    hasResolveHandler: true,
    pluginDisplayNames: names,
    result: {
      ...blocked,
      status: 'partial',
      data: {
        nodeResults: [
          { pluginId: 'official/web-feedback', target: 'codex', scope: 'user', execution: 'failed' },
          { pluginId: 'official/frontend-design', target: 'codex', scope: 'user', execution: 'partial' },
        ],
        skippedBlockedTargets: [
          { pluginId: 'official/dev-workflow', target: 'grok', scope: 'project', blockerCode: 'grokProjectAuthorizationDenied', recoveryHintKey: '' },
          { pluginId: 'official/frontend-design', target: 'grok', scope: 'project', blockerCode: 'grokProjectAuthorizationDenied', recoveryHintKey: '' },
          { pluginId: 'official/web-feedback', target: 'grok', scope: 'project', blockerCode: 'grokProjectAuthorizationDenied', recoveryHintKey: '' },
        ],
      },
      diagnostics: [
        invalid,
        { code: 'grokProjectAuthorizationDenied', severity: 'error', message: '', subject: { pluginId: 'official/dev-workflow', target: 'grok', scope: 'project' } },
        { code: 'grokProjectAuthorizationDenied', severity: 'error', message: '', subject: { pluginId: 'official/frontend-design', target: 'grok', scope: 'project' } },
        { code: 'grokProjectAuthorizationDenied', severity: 'error', message: '', subject: { pluginId: 'official/web-feedback', target: 'grok', scope: 'project' } },
        { code: 'catalogSourceUnavailable', severity: 'error', message: 'Source unreachable' },
      ],
    },
  });
  expect(model.hostConfigBlockers).toHaveLength(1);
  expect(model.hostConfigBlockers[0]!.hostConfigFile).toEqual(file);
  const grokBlocker = model.unrecoverableBlockers.find(b => b.code === 'grokProjectAuthorizationDenied');
  expect(grokBlocker).toBeDefined();
  expect(grokBlocker!.affectedPluginIds).toEqual(['official/dev-workflow', 'official/frontend-design', 'official/web-feedback']);
  expect(grokBlocker!.affectedDisplayNames).toEqual(['研发工作流', '前端设计', '网页批注']);
  const failedCodex = model.unrecoverableBlockers.find(b => b.target === 'codex');
  expect(failedCodex).toBeDefined();
  expect(failedCodex!.affectedPluginIds).toEqual(['official/web-feedback', 'official/frontend-design']);
  expect(model.unrecoverableBlockers.some(b => b.code === 'catalogSourceUnavailable')).toBe(true);
});

it('builds sanitized AI handoff prompts for all 7 Agents + generic with safety boundaries, 5-plugin cap, and credential stripping', () => {
  // Default agent selection: picks first enabled & available concrete Agent, else falls back to generic
  expect(selectDefaultHandoffAgent([
    { id: 'codex', selected: false, availability: 'available' },
    { id: 'claude', selected: true, availability: 'missing' },
    { id: 'grok', selected: true, availability: 'available' },
    { id: 'generic', selected: true, availability: 'notApplicable' },
  ])).toBe('grok');
  expect(selectDefaultHandoffAgent([
    { id: 'codex', selected: true, availability: 'missing' },
    { id: 'generic', selected: true, availability: 'notApplicable' },
  ])).toBe('generic');
  expect(selectDefaultHandoffAgent([])).toBe('generic');

  // Verify exact 7 invocation prefixes + generic no prefix
  const expectedPrefixes = {
    codex: '$aw-help',
    claude: '/aw-help:aw-help',
    antigravity: '/aw-help:aw-help',
    grok: '/aw-help',
    pi: '/skill:aw-help',
    copilot: '/aw-help:aw-help',
    opencode: '@aw-help',
    generic: null,
  } as const;
  expect(HANDOFF_INVOCATION_PREFIX).toEqual(expectedPrefixes);

  const sevenPlugins = ['p/1', 'p/2', 'p/3', 'p/4', 'p/5', 'p/6', 'p/7'];
  for (const [agent, prefix] of Object.entries(expectedPrefixes) as Array<[keyof typeof expectedPrefixes, string | null]>) {
    for (const locale of ['zh-CN', 'en'] as const) {
      const prompt = buildAiHandoffPrompt({
        locale,
        mode: 'unrecoverable',
        agent,
        context: 'project',
        projectRoot: '/repo/http://alice:supersecret@proxy.local?token=abc123',
        blockers: [{
          code: 'grokProjectAuthorizationDenied',
          reasonCode: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
          target: 'grok',
          scope: 'project',
          pluginIds: sevenPlugins,
          displayNames: sevenPlugins,
          safePath: '/repo/.grok/config.toml?api_key=sk-1234567890abcdef#token=sess999',
        }],
      });

      if (prefix) {
        expect(prompt.startsWith(prefix + '\n'), `${agent}:${locale}`).toBe(true);
      } else {
        expect(prompt.startsWith('/') || prompt.startsWith('$') || prompt.startsWith('@'), `generic:${locale}`).toBe(false);
      }

      // Mandatory safety boundaries present in EVERY mode including generic!
      if (locale === 'zh-CN') {
        expect(prompt, `${agent}:zh`).toMatch(/粘贴摘要.*起点/);
        expect(prompt, `${agent}:zh`).toMatch(/只读.*aw CLI/);
        expect(prompt, `${agent}:zh`).toMatch(/征得.*同意/);
        expect(prompt, `${agent}:zh`).toContain('另有 2 个未列出');
      } else {
        expect(prompt, `${agent}:en`).toMatch(/starting point/i);
        expect(prompt, `${agent}:en`).toMatch(/read-only aw CLI/i);
        expect(prompt, `${agent}:en`).toMatch(/explicit approval/i);
        expect(prompt, `${agent}:en`).toContain('+2 more');
      }

      // Cap at 5 pluginIds (p/6 and p/7 omitted)
      expect(prompt).toContain('p/1');
      expect(prompt).toContain('p/5');
      expect(prompt).not.toContain('p/6');
      expect(prompt).not.toContain('p/7');

      // Defensive sanitization strips ALL credential patterns
      expect(prompt).not.toContain('alice:supersecret');
      expect(prompt).not.toContain('abc123');
      expect(prompt).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(prompt).not.toContain('sk-1234567890abcdef');
      expect(prompt).not.toContain('sess999');
    }
  }
});

it('B-CE4: sanitizeHandoffText redacts JSON/quoted secrets, #sessionToken, auth schemes, @-in-password proxy URLs, and Unicode line separators', () => {
  const jsonSecret = sanitizeHandoffText('{"sessionToken":"sess_live_987654"}');
  expect(jsonSecret).not.toContain('sess_live_987654');
  expect(jsonSecret).toContain('[redacted]');

  const doubleQuoted = sanitizeHandoffText('token="quoted_secret_123"');
  expect(doubleQuoted).not.toContain('quoted_secret_123');
  expect(doubleQuoted).toContain('[redacted]');

  const singleQuoted = sanitizeHandoffText("api_key='single_quoted_456'");
  expect(singleQuoted).not.toContain('single_quoted_456');
  expect(singleQuoted).toContain('[redacted]');

  const hashSession = sanitizeHandoffText('http://127.0.0.1:4321/#sessionToken=hash_sess_789');
  expect(hashSession).not.toContain('hash_sess_789');
  expect(hashSession).toContain('[redacted]');

  for (const scheme of ['Bearer', 'Basic', 'Token', 'Digest', 'ApiKey', 'OAuth']) {
    const auth = sanitizeHandoffText(`Authorization: ${scheme} custom_auth_secret_321`);
    expect(auth, scheme).not.toContain('custom_auth_secret_321');
    expect(auth, scheme).toContain('[redacted]');
  }

  const proxyAtPass = sanitizeHandoffText('https://alice:p@ssword99@proxy.corp:8080/api');
  expect(proxyAtPass).not.toContain('alice');
  expect(proxyAtPass).not.toContain('ssword99');
  expect(proxyAtPass).toBe('https://[redacted]@proxy.corp:8080/api');

  // Must not corrupt scoped package URLs where @ appears in the path after authority
  expect(sanitizeHandoffText('https://registry.npmjs.org/@scope/pkg')).toBe('https://registry.npmjs.org/@scope/pkg');

  expect(sanitizeHandoffText('line1\u2028INJECTED_LINE')).toBe('line1 INJECTED_LINE');
  expect(sanitizeHandoffText('line1\u2029INJECTED_LINE')).toBe('line1 INJECTED_LINE');

  // R2-3 / F-2: Normal project paths with spaced scheme words (including mid-path "Basic") must stay intact
  // while parameterized, RFC 5987, and non-standard Authorization headers redact fully.
  for (const normalPath of [
    '/work/Token Service/app',
    '/work/Token Service/app/pi-agent/settings.json',
    '/work/OAuth Provider/app',
    '/work/Digest Auth/app',
    '/work/ApiKey Vault/app',
    '/work/Basic Tools/app',
    '/work/Visual Basic Projects/app',
    '/work/Visual Basic Projects/app/pi-agent/settings.json',
  ]) {
    expect(sanitizeHandoffText(normalPath), normalPath).toBe(normalPath);
  }

  // Normal prose mentioning "authorization" must not be over-redacted.
  expect(sanitizeHandoffText('Grok project authorization required for repo')).toBe('Grok project authorization required for repo');

  for (const [raw, forbidden] of [
    ['Authorization: Token token="EXAMPLE"', ['EXAMPLE', 'token=']],
    ['Authorization: Digest username="u", response="EXAMPLE"', ['EXAMPLE', '"u"', 'username=', 'response=']],
    ['Authorization: Digest username*=UTF-8\'\'user, response="EXAMPLE"', ['EXAMPLE', 'UTF-8', 'username*', 'response=']],
    ['Authorization: Signature keyId="u",signature="EXAMPLE"', ['EXAMPLE', 'keyId=', 'signature=']],
    [`Authorization: AWS4-HMAC-SHA256 Credential=${'AKIA' + 'TESTEXAMPLE00001'}/20270101/us-east-1/s3/aws4_request, Signature=deadbeef99`, ['TESTEXAMPLE00001', 'deadbeef99']],
    ['Authorization: CustomScheme EXAMPLE', ['EXAMPLE']],
    ['Authorization: OAuth oauth_consumer_key="ck", oauth_token="EXAMPLE"', ['ck', 'EXAMPLE']],
    ['Authorization: ApiKey key="EXAMPLE"', ['EXAMPLE', 'key=']],
    ['Authorization Token raw_bearer_777', ['raw_bearer_777']],
    ['/work/Authorization: Token token="EXAMPLE"', ['EXAMPLE']],
    ['/work/Authorization: Digest username="u", response="EXAMPLE"', ['EXAMPLE', '"u"']],
    ['/work/Authorization: [redacted] token="EXAMPLE"', ['EXAMPLE']],
    ['/work/Authorization: [redacted] username="u", response="EXAMPLE"', ['EXAMPLE', '"u"']],
    ['/work/Authorization: [redacted] username*=UTF-8\'\'user, response="EXAMPLE"', ['EXAMPLE', 'UTF-8']],
    ['/work/Authorization: [redacted] keyId="u",signature="EXAMPLE"', ['EXAMPLE', 'keyId=']],
    ['/work/Authorization: [redacted] EXAMPLE', ['EXAMPLE']],
  ] as const) {
    const cleaned = sanitizeHandoffText(raw);
    expect(cleaned, raw).toContain('[redacted]');
    for (const token of forbidden) {
      expect(cleaned, `${raw} -> ${cleaned}`).not.toContain(token);
    }
  }

  for (const root of ['/work/Token Service/app', '/work/Visual Basic Projects/app']) {
    const promptWithSpacedPath = buildAiHandoffPrompt({
      locale: 'en',
      mode: 'host-config-in-place-repair',
      agent: 'generic',
      context: 'project',
      projectRoot: root,
      blockers: [{
        code: 'hostConfigInvalid',
        target: 'pi',
        scope: 'user',
        safePath: `${root}/pi-agent/settings.json`,
        pluginIds: [],
        displayNames: [],
      }],
    });
    expect(promptWithSpacedPath, root).toContain(`- Context: Current project (${root})`);
    expect(promptWithSpacedPath, root).toContain(`File: ${root}/pi-agent/settings.json`);
  }
});

it('B-CE5: routes permissionRelatedProjectUpdated into L2 permissionDetails with dedicated bilingual copy and keeps it out of secondaryDiagnostics', () => {
  const diag: Diagnostic = {
    code: 'permissionRelatedProjectUpdated',
    severity: 'info',
    message: 'Updated OpenCode Project permissions.\nAdd allow shell git status *',
    subject: { target: 'opencode', scope: 'project' },
    detail: {
      path: '/proj/opencode.json',
      reasonCode: 'permissionRelatedProjectUpdated',
      permissionChanges: [{ change: 'add', effect: 'allow', resource: 'git status *' }],
    },
  };
  const zh = humanizeDiagnostic(diag, 'zh-CN');
  const en = humanizeDiagnostic(diag, 'en');
  expect(zh.title).not.toBe('需要核对操作详情');
  expect(en.title).not.toBe('Review operation details');
  expect(zh.description).toContain('/proj/opencode.json');
  expect(en.description).toContain('/proj/opencode.json');

  const model = buildOperationAttentionModel({
    locale: 'zh-CN',
    hasResolveHandler: true,
    executed: true,
    result: { ...blocked, status: 'success', diagnostics: [diag] },
  });
  expect(model.secondaryDiagnostics).toEqual([]);
  expect(model.permissionDetails).toHaveLength(1);
  expect(model.permissionDetails[0]!.code).toBe('permissionRelatedProjectUpdated');
  expect(model.permissionDetails[0]!.rawLines).toContain('add: allow git status *');
});

it('A-A02: retains applied permission confirmation effects in L2 permissionDetails when executed without re-showing L1 confirmation cards', () => {
  const permEffect: ConfirmationEffect = {
    code: 'changeHostPermissions',
    impact: 'selected-scope',
    subject: { pluginId: consumer, target: 'grok', scope: 'project', field: 'permissions.read' },
    message: 'Configure permissions in /repo/.grok/config.toml\nallow shell aw-wf',
  };
  const dupImpactEffect: ConfirmationEffect = {
    code: 'hostPermissionAdditionalImpact',
    impact: 'selected-scope',
    subject: { pluginId: consumer, target: 'grok', scope: 'project' },
    message: 'Prefix rule matches subcommands.',
  };
  const trustEffect: ConfirmationEffect = {
    code: 'trustHostProject',
    impact: 'selected-scope',
    subject: { target: 'grok', scope: 'project' },
    message: 'Trust project /repo in Grok (/home/u/.grok/trusted_folders.toml).',
  };
  const dangerEffect: ConfirmationEffect = {
    code: 'deletePluginConfig',
    impact: 'selected-scope',
    subject: { pluginId: consumer, scope: 'project' },
    message: 'Delete local config',
  };

  // Executed result with confirmation effects and NO diagnostics
  const execOnlyEffects = buildOperationAttentionModel({
    ...base,
    executed: true,
    pluginDisplayNames: new Map([[consumer, 'Web Feedback']]),
    result: {
      ...blocked,
      status: 'success',
      data: { confirmation: { required: true, provided: true, effects: [permEffect, trustEffect, dangerEffect] } },
      diagnostics: [],
    },
  });
  expect(execOnlyEffects.dangerEffects).toEqual([]);
  expect(execOnlyEffects.noticeEffects).toEqual([]);
  expect(execOnlyEffects.trustEffects).toEqual([]);
  expect(execOnlyEffects.routineEffects).toEqual([]);
  expect(execOnlyEffects.permissionDetails).toHaveLength(1);
  expect(execOnlyEffects.permissionDetails[0]!.rawLines).toEqual([
    'Configure permissions in /repo/.grok/config.toml\nallow shell aw-wf',
  ]);

  // Executed result with BOTH confirmation effects AND post-exec permission diagnostic -> dedup-merged
  const execMerged = buildOperationAttentionModel({
    ...base,
    executed: true,
    pluginDisplayNames: new Map([[consumer, 'Web Feedback']]),
    result: {
      ...blocked,
      status: 'success',
      data: { confirmation: { required: true, provided: true, effects: [permEffect, dupImpactEffect] } },
      diagnostics: [{
        code: 'hostPermissionAdditionalImpact',
        severity: 'warning',
        message: 'Prefix rule matches subcommands.',
        subject: { pluginId: consumer, target: 'grok', scope: 'project' },
        detail: { reasonCode: 'grok-manual-restriction-preserved' },
      }],
    },
  });
  expect(execMerged.permissionDetails).toHaveLength(2);
  expect(execMerged.permissionDetails.filter(e => e.code === 'hostPermissionAdditionalImpact')).toHaveLength(1);
  expect(execMerged.permissionDetails.filter(e => e.code === 'changeHostPermissions')).toHaveLength(1);
});

it('A-A03: preserves distinct reasonCodes per node during blocker absorption and prevents cross-reason contamination in collectGridAttentionBlockers', () => {
  // 1. Single node, same code, two distinct reasonCodes -> both preserved
  const diagA: Diagnostic = {
    code: 'operationPlanStale',
    severity: 'error',
    message: 'Trust file changed.',
    subject: { pluginId: consumer, target: 'codex', scope: 'project' },
    detail: { reasonCode: 'trustChanged', path: '/home/u/.codex/config.toml' },
  };
  const diagB: Diagnostic = {
    code: 'operationPlanStale',
    severity: 'error',
    message: 'Config drifted.',
    subject: { pluginId: consumer, target: 'codex', scope: 'project' },
    detail: { reasonCode: 'configDrifted', path: '/repo/.codex/config.toml' },
  };
  const model = buildOperationAttentionModel({
    ...base,
    pluginDisplayNames: new Map([[consumer, 'Consumer']]),
    result: {
      ...blocked,
      data: {
        skippedBlockedTargets: [{
          pluginId: consumer, target: 'codex', scope: 'project',
          blockerCode: 'operationPlanStale', recoveryHintKey: 'operationPlanStale',
        }],
      },
      diagnostics: [diagA, diagB],
    },
  });
  expect(model.unrecoverableBlockers).toHaveLength(2);
  expect(model.unrecoverableBlockers.map(b => b.reasonCode).sort()).toEqual(['configDrifted', 'trustChanged']);

  // 2. collectGridAttentionBlockers: two plugins with same code/target/scope but different reasonCodes must NOT mix
  const gridStatus: PluginStatusData = {
    requirements: { state: 'valid', declarations: [{ scope: 'project', state: 'valid', roots: [consumer, provider] }] },
    inventory: [
      {
        pluginId: consumer, sourceId: 'team', sourceState: 'ready', blockerCodes: [],
        targetResults: [{
          pluginId: consumer, target: 'codex', requirementScope: 'project', summary: 'blocked',
          blockerCodes: ['operationPlanStale'], own: { physicalScope: 'project' },
        }],
      },
      {
        pluginId: provider, sourceId: 'team', sourceState: 'ready', blockerCodes: [],
        targetResults: [{
          pluginId: provider, target: 'codex', requirementScope: 'project', summary: 'blocked',
          blockerCodes: ['operationPlanStale'], own: { physicalScope: 'project' },
        }],
      },
    ],
  };
  const summaries = buildPluginSummaries(items, gridStatus, 'project');
  const gridDiags: Diagnostic[] = [
    {
      code: 'operationPlanStale', severity: 'error', message: 'A',
      subject: { pluginId: consumer, target: 'codex', scope: 'project' },
      detail: { reasonCode: 'reasonA' },
    },
    {
      code: 'operationPlanStale', severity: 'error', message: 'B',
      subject: { pluginId: provider, target: 'codex', scope: 'project' },
      detail: { reasonCode: 'reasonB' },
    },
  ];
  const gridBlockers = collectGridAttentionBlockers(gridDiags, summaries, 'en');
  expect(gridBlockers).toHaveLength(2);
  const groupA = gridBlockers.find(b => b.reasonCode === 'reasonA')!;
  const groupB = gridBlockers.find(b => b.reasonCode === 'reasonB')!;
  expect(groupA.affectedPluginIds).toEqual([consumer]);
  expect(groupB.affectedPluginIds).toEqual([provider]);
});

it('A-A04: enforces a global cap of 5 unique pluginIds across multiple blockers in buildAiHandoffPrompt with accurate overall overflow count', () => {
  for (const locale of ['zh-CN', 'en'] as const) {
    const prompt = buildAiHandoffPrompt({
      locale,
      mode: 'unrecoverable',
      agent: 'codex',
      context: 'project',
      projectRoot: '/repo/proj',
      blockers: [
        {
          code: 'grokProjectAuthorizationDenied',
          target: 'grok',
          scope: 'project',
          pluginIds: ['p/1', 'p/2', 'p/3', 'p/4'],
          displayNames: ['P1', 'P2', 'P3', 'P4'],
        },
        {
          code: 'codexProjectTrustDenied',
          target: 'codex',
          scope: 'project',
          pluginIds: ['p/5', 'p/6', 'p/7', 'p/8'],
          displayNames: ['P5', 'P6', 'P7', 'P8'],
        },
      ],
    });
    for (const shown of ['p/1', 'p/2', 'p/3', 'p/4', 'p/5']) {
      expect(prompt, `${locale}:${shown}`).toContain(shown);
    }
    for (const omitted of ['p/6', 'p/7', 'p/8']) {
      expect(prompt, `${locale}:${omitted}`).not.toContain(omitted);
    }
    if (locale === 'zh-CN') {
      expect(prompt).toContain('共 8 个');
      expect(prompt).toContain('另有 3 个未列出');
    } else {
      expect(prompt).toContain('8 total');
      expect(prompt).toContain('+3 more');
    }
  }

  // Overlapping omitted plugin across two blockers -> overall remainder counts unique plugins (7 total -> 2 omitted, not 3)
  const overlapPrompt = buildAiHandoffPrompt({
    locale: 'en',
    mode: 'unrecoverable',
    agent: 'generic',
    context: 'user',
    blockers: [
      { code: 'errA', target: 'grok', scope: 'user', pluginIds: ['p/1', 'p/2', 'p/3', 'p/4', 'p/5', 'p/6'], displayNames: [] },
      { code: 'errB', target: 'codex', scope: 'user', pluginIds: ['p/6', 'p/7'], displayNames: [] },
    ],
  });
  expect(overlapPrompt).toContain('p/5');
  expect(overlapPrompt).not.toContain('p/6');
  expect(overlapPrompt).not.toContain('p/7');
  expect(overlapPrompt).toContain('7 total');
  expect(overlapPrompt).toContain('+2 more');
});

it('AF-A1: separates execution context (project + projectRoot) from blocker scope (user) in buildAiHandoffPrompt', () => {
  const zhPrompt = buildAiHandoffPrompt({
    locale: 'zh-CN',
    mode: 'host-config-in-place-repair',
    agent: 'codex',
    context: 'project',
    projectRoot: '/repo/proj',
    blockers: [{
      code: 'hostConfigInvalid',
      reasonCode: 'hostConfigSyntaxInvalid',
      target: 'pi',
      scope: 'user',
      pluginIds: [],
      displayNames: [],
      safePath: '/repo/proj/pi-agent/settings.json',
    }],
  });
  expect(zhPrompt).toContain('- 上下文：当前项目（/repo/proj）');
  expect(zhPrompt).toContain('目标：Pi · 全局');
  expect(zhPrompt).toContain('文件：/repo/proj/pi-agent/settings.json');

  const enPrompt = buildAiHandoffPrompt({
    locale: 'en',
    mode: 'host-config-in-place-repair',
    agent: 'generic',
    context: 'project',
    projectRoot: '/repo/proj',
    blockers: [{
      code: 'hostConfigInvalid',
      reasonCode: 'hostConfigSyntaxInvalid',
      target: 'pi',
      scope: 'user',
      pluginIds: [],
      displayNames: [],
      safePath: '/repo/proj/pi-agent/settings.json',
    }],
  });
  expect(enPrompt).toContain('- Context: Current project (/repo/proj)');
  expect(enPrompt).toContain('Target: Pi · Global');
});
