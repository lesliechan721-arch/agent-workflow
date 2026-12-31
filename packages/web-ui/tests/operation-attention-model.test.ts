import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { createApiClient } from '../src/api/apiClient.js';
import { GridAttentionBar, OperationNodeResults, RootCauseBlockerList } from '../src/features/lifecycle/OperationDisclosure.js';
import { EffectReview } from '../src/features/lifecycle/OperationFeedback.js';
import { attentionSummary } from '../src/features/lifecycle/attention.js';
import { GlobalDependencyGraph } from '../src/features/plugins/GlobalDependencyGraph.js';
import styles from '../src/features/lifecycle/OperationProgressModal.module.css';
import { buildOperationAttentionModel, classifyConfirmationEffect } from '../src/features/lifecycle/operationAttentionModel.js';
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

it('groups six unavailable targets into one plugin action while keeping other plugins and codes separate', () => {
  const code = 'pluginUnavailable';
  const rows = (['user', 'project'] as const).flatMap(scope => (['codex', 'claude', 'generic'] as const)
    .map(target => ({ pluginId: consumer, target, scope, blockerCode: code, recoveryHintKey: code })));
  const model = buildOperationAttentionModel({ ...base, pluginDisplayNames: new Map([[consumer, 'Browser Use']]),
    result: { ...blocked, data: { skippedBlockedTargets: [...rows, rows[0], { ...rows[0], pluginId: provider },
      { ...rows[0], blockerCode: 'targetUnavailable' }] },
    diagnostics: rows.map(({ pluginId, target, scope }) => ({ code, severity: 'error', message: '', subject: { pluginId, target, scope } })) } });
  expect(model.rootCauseBlockers).toHaveLength(3);
  const [group, other, single] = model.rootCauseBlockers;
  expect(group).toMatchObject({ title: 'Browser Use', affectedCount: 6 });
  expect(new Set(group.affectedLabels).size).toBe(6);
  expect(other.issue).toEqual({ pluginId: provider, code, target: 'codex', scope: 'user' });
  expect(single.title).toBe('Browser Use · Codex · Global');
  expect(model.secondaryDiagnostics).toEqual([]);
  const onResolve = vi.fn();
  render(createElement(RootCauseBlockerList, { locale: 'en', blockers: model.rootCauseBlockers, onResolve }));
  fireEvent.click(screen.getByRole('button', { name: /^Browser Use · [^·]+$/ }));
  expect(onResolve).toHaveBeenCalledWith({ pluginId: consumer, code });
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
  expect(model.rootCauseBlockers).toHaveLength(1);
  expect(model.rootCauseBlockers[0]).toMatchObject({ kind: 'host-config', hostConfigFile: file,
    affectedCount: 4, actionKind: 'recover-host-config', issue: file });
  expect(model.rootCauseBlockers[0].affectedLabels).toHaveLength(4);
  expect(model.rootCauseBlockers[0].affectedLabels.join(' ')).toContain('Consumer');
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
  expect(model.rootCauseBlockers).toHaveLength(3);
  expect(model.rootCauseBlockers.find(b => b.hostConfigFile?.scope === 'user')).toMatchObject({ affectedCount: 1, hostConfigFile: file });
  expect(model.rootCauseBlockers.find(b => b.kind === 'target-blocker')).toMatchObject({ affectedCount: 1, issue: { ...subject, code } });
  expect(model.secondaryDiagnostics).toEqual([warning, another, elsewhere]);
});

it('classifies known effects and keeps unknown impacts and new codes visible even when disclosed', () => {
  const tiers = {
    danger: ['deletePluginConfig', 'configPurge', 'recoverHostConfig', 'removeCommandPackage',
      'deletePluginSource', 'deleteConfigProfile', 'publishRemote', 'overwriteCiWorkflow'],
    caution: ['trustHostProject', 'changeHostPermissions', 'changeRelatedProjectPermissions',
      'hostPermissionAdditionalImpact', 'futureCode', 'constructor'],
    routine: ['replaceSharedOutput', 'changeCrossScopeProvider', 'upgradePlugin', 'upgradeCommandPackage',
      'changeCommandRoutes', 'changeCommandRuntimeConfig', 'reviewCommandPackage', 'changeNativeTools',
      'replaceConfigProfile', 'pruneConfigProfile', 'updateCli', 'refreshTarget', 'writePluginConfig',
      'retainInactiveCommandRestriction', 'invocationPolicyNotApplied', 'hostPermissionRestored'],
  };
  for (const [tier, codes] of Object.entries(tiers)) {
    for (const code of codes) {
      expect(classifyConfirmationEffect({ code, impact: 'shared', message: '' }, [code]), code).toBe(tier);
      expect(classifyConfirmationEffect({ code, impact: 'unknown', message: '' }, [code]), code)
        .toBe(tier === 'danger' ? 'danger' : 'caution');
    }
  }
  for (const impact of ['selected-scope', 'shared', 'user-wide', 'unknown'] as const) {
    const source = { code: 'changeSource', impact, message: '' };
    expect(classifyConfirmationEffect(source)).toBe('caution');
    expect(classifyConfirmationEffect(source, ['changeSource'])).toBe(impact === 'unknown' ? 'caution' : 'routine');
    expect(classifyConfirmationEffect({ ...source, code: 'removeOwnedOutput' })).toBe(
      impact === 'unknown' ? 'caution' : impact === 'selected-scope' ? 'routine' : 'danger');
  }
});

it('prioritizes destructive changes stably and keeps identical descriptions in separate tiers', () => {
  const effects: ConfirmationEffect[] = [
    { code: 'changeHostPermissions', message: '', impact: 'selected-scope' },
    { code: 'replaceSharedOutput', message: '', impact: 'shared', actionLevel: 'update-shared-package' },
    { code: 'deletePluginConfig', message: '', impact: 'unknown' },
    { code: 'recoverHostConfig', message: '', impact: 'user-wide' },
    { code: 'changeCrossScopeProvider', message: '', impact: 'user-wide', actionLevel: 'upgrade-outdated' },
    { code: 'deletePluginConfig', message: '', impact: 'selected-scope' },
    { code: 'removeOwnedOutput', message: '', impact: 'unknown' },
    { code: 'removeOwnedOutput', message: '', impact: 'user-wide' },
  ];
  const model = buildOperationAttentionModel({ ...base, effects, disclosedEffects: ['deletePluginConfig'] });
  expect(model.highRiskEffects.map(item => item.effect)).toEqual([effects[2], effects[3], effects[7], effects[0], effects[6]]);
  expect(model.highRiskEffects[0]).toMatchObject({ tier: 'danger', count: 2, additionalRisk: true });
  expect(model.routineEffects.map(item => item.effect)).toEqual([effects[1], effects[4]]);
});

it('shows three color-coded risks before the content and toggles only the remaining risks', () => {
  const effects: ConfirmationEffect[] = ['changeHostPermissions', 'trustHostProject', 'deletePluginConfig',
    'publishRemote', 'changeRelatedProjectPermissions', 'refreshTarget'].map(code => ({ code, impact: 'shared', message: '' }));
  render(createElement(EffectReview, { locale: 'en', effects, pluginDisplayNames: undefined }, createElement('p', null, 'Main')));
  const alert = screen.getByRole('alert');
  expect(alert.compareDocumentPosition(screen.getByText('Main')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText('Main').compareDocumentPosition(screen.getByRole('button', { name: /Routine changes/ }))
    & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(alert.querySelectorAll('.' + styles.riskDanger)).toHaveLength(2);
  expect(alert.querySelectorAll('.' + styles.riskCaution)).toHaveLength(1);
  expect(within(alert).getByText('Change Agent permissions').closest('.' + styles.riskCaution)).toBeTruthy();
  expect(within(alert).getByText('Delete plugin settings').closest('.' + styles.riskDanger)).toBeTruthy();
  const toggle = screen.getByRole('button', { name: '2 more high-risk impacts', expanded: false });
  expect(screen.queryByText('Trust current project')).toBeNull();
  fireEvent.click(toggle);
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  expect(screen.getByText('Trust current project')).toBeTruthy();
  expect(screen.getByText('Change related project permissions')).toBeTruthy();
  fireEvent.click(toggle);
  expect(screen.queryByText('Trust current project')).toBeNull();
});

it('checks undisclosed project trust on the receipt when there is no explicit effect list', () => {
  const trust: ConfirmationEffect = { code: 'trustHostProject', impact: 'selected-scope',
    subject: { target: 'pi', scope: 'project' }, message: 'Trust project in Pi.' };
  const model = buildOperationAttentionModel({ ...base, result: { ...blocked,
    data: { confirmation: { required: true, provided: false, effects: [trust] } } } });
  expect(model.highRiskEffects).toEqual([{ effect: trust, tier: 'caution', count: 1, additionalRisk: true }]);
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

  expect(model.highRiskEffects).toEqual([
    { effect: disclosedAndUnknown[0], tier: 'caution', count: 2, additionalRisk: true },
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
  const { rootCauseBlockers } = buildOperationAttentionModel({ ...base, result: { ...blocked, diagnostics: [invalid],
    data: { skippedBlockedTargets: [consumer, provider].map(pluginId =>
      ({ pluginId, target: 'pi', scope: 'project', blockerCode: file.code, recoveryHintKey: '' })) } } });
  const revealHostConfigFolder = vi.fn(async () => ({ opened: false, path: file.path }));
  const onResolve = vi.fn();
  render(createElement(RootCauseBlockerList, { locale: 'en', blockers: rootCauseBlockers,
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
  ] satisfies Diagnostic[]) {
    view.rerender(createElement(GridAttentionBar, { ...props, statusDiagnostics: [realIssue] }));
    expect(screen.getByRole('button', { name: /待处理异常.*1/ }), realIssue.code).toBeTruthy();
  }
});
