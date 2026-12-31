import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { buildPluginSummaries } from '../src/utils/pluginStatus.ts';
import { BlockedTargets } from '../src/features/lifecycle/OperationFeedback.tsx';
import { PluginsGridView } from '../src/features/plugins/PluginsGridView.tsx';
import { PluginWorkspacePage } from '../src/features/plugins/PluginWorkspacePage.tsx';
import { App } from '../src/App.tsx';
import { createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import type { PluginCatalogItem, PluginStatusData, RootSummaryState } from '../src/types.ts';

afterEach(cleanup);

function receipt<T extends object>(data: T) {
  return { exitCode: 0, result: { schemaVersion: 2 as const, command: null, status: 'success' as const, data, diagnostics: [], nextActions: [] } };
}
const safe = receipt({ confirmation: { required: false, provided: false, effects: [] } });
function plugin(name: string, displayName: string, category: string, dependencies: string[] = []): PluginCatalogItem {
  return { pluginId: 'team/' + name, sourceId: 'team', name, displayName, version: '2.0', category, shortDescription: 'About ' + name, dependencies };
}
const root = { ...plugin('root', 'Dev Workflow', 'workflow', ['team/child']), configurable: true };
const child = { ...plugin('child', 'Decision Kit', 'workflow'), configurable: false };
const free = plugin('browser', 'Independent', 'legacy');
function status(summary: RootSummaryState = 'ready'): PluginStatusData {
  return {
    requirements: { state: 'valid', declarations: [{ state: 'valid', scope: 'user', roots: [root.pluginId] }] },
    inventory: [{ pluginId: root.pluginId, sourceId: 'team', sourceState: 'ready', blockerCodes: [], targetResults: [{
      pluginId: root.pluginId, target: 'codex', requirementScope: 'user', summary, blockerCodes: [],
      own: { physicalScope: 'user', expectedVersion: '2.0', deployments: [{ installedVersion: summary === 'update-available' ? '1.0' : '2.0',
        platformObservation: { after: { nativeIdentity: { sourceLocation: '/demo/root' } } } }] },
    }] }],
    dependencyInstallations: [{ pluginId: child.pluginId, requiredBy: [root.pluginId], targetResults: [{
      target: 'claude', physicalScope: 'user', summary: 'ready', expectedVersion: '2.0', installedVersion: '2.0', blockerCodes: [], deliveryPath: '/demo/child',
    }] }],
  };
}
function setup(data = status(), items = [root, child, free]) {
  const snapshot = { uiState: { schemaVersion: 1 as const, locale: 'zh-CN' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
    activeProjectRoot: null, projects: [], cwd: '/demo', cli: { version: '1', capabilities: [], upgradeState: { kind: 'none' as const } } };
  const client = {
    ...createApiClient({ getToken: () => null }),
    getBootstrap: async () => snapshot,
    patchUiState: async () => snapshot,
    getTargets: async () => receipt({ availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }] }),
    getSources: async () => ({ ...receipt({ sources: [] }), commands: [] }),
    getPlugins: vi.fn(async () => ({ list: receipt({ items }), status: receipt(data) })),
    getPluginDetail: vi.fn<ApiClient['getPluginDetail']>(async (_, name) => ({
      show: receipt({ ...items.find(i => i.name === name)!, config: { available: name === 'root' } }),
      status: receipt(data), commands: [{ id: 'status', titleKey: 'commands.pluginStatus.title', descriptionKey: 'commands.pluginStatus.description',
        command: 'aw plugin status team/' + name, category: 'inspect' }],
    })),
    getPluginConfig: vi.fn(async () => ({
      schema: receipt({ fields: { endpoint: { type: 'string', title: 'Endpoint' } } }),
      get: receipt({ fields: [{ key: 'endpoint', valueState: 'configured', effectiveValue: 'before', sourceLayer: 'common', canUnset: true }] }),
    })),
    previewLifecycle: vi.fn<ApiClient['previewLifecycle']>(async () => safe),
    executeLifecycle: vi.fn<ApiClient['executeLifecycle']>(async () => safe),
    previewTargetExclusion: vi.fn(async () => safe),
    executeTargetExclusion: vi.fn<ApiClient['executeTargetExclusion']>(async () => safe),
    previewPluginConfigPurge: vi.fn(async () => safe),
    purgePluginConfig: vi.fn<ApiClient['purgePluginConfig']>(async () => safe),
  };
  render(<App initialToken="test" apiClient={client} />);
  return client;
}

const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }, { timeout: 4000 }));
it('wraps category buttons as units, keeping a long English label and count together', () => {
  // Vitest stubs CSS modules. Apply the stylesheet to an unscoped chip in the DOM.
  const css = readFileSync('src/features/plugins/PluginsGridView.module.css', 'utf8');
  render(<><style>{css}</style><div className="categories">
    <button className="pick">Multi-agent collaboration<span className="count">4</span></button>
  </div></>);
  const chip = screen.getByRole('button', { name: 'Multi-agent collaboration 4' });
  expect(getComputedStyle(chip).whiteSpace).toBe('nowrap');
  expect(getComputedStyle(chip.parentElement!).flexWrap).toBe('wrap');
});

it('groups declared categories, keeps independent facets and separates source, version and dependency status', async () => {
  const client = setup({
    ...status(),
    residualConfigs: [{ pluginId: free.pluginId, sourceId: 'team', pluginName: free.name, configState: 'valid', layers: ['common'], hasSensitive: false }],
    extraObserved: [{ pluginId: 'old/output', scope: 'user', target: 'codex', delivery: null, observation: 'verified', content: 'drifted',
      assessment: { deployments: [{ platformObservation: { after: { nativeIdentity: { sourceLocation: '/old/files' } } } }] } }],
    commandPlugins: [{ pluginId: 'old/gone', kind: 'command', scope: 'user', required: false, state: 'retired', retained: true }],
  });
  await click('稍后处理');
  await screen.findByText('Decision Kit');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(within(screen.getByRole('group', { name: '品类' })).getAllByRole('button')).toHaveLength(8);
  expect(screen.getByRole('heading', { name: /其他.*3/ })).toBeTruthy();
  const card = screen.getByText('Decision Kit').closest('article')!;
  expect(card.querySelector('header')?.textContent).toContain('Decision Kit');
  expect(card.querySelector('p')?.textContent).toBe('About child');
  const foot = within(card.querySelector('footer')!);
  expect(foot.getByText('随 Dev Workflow 自动安装')).toBeTruthy();
  expect(foot.getByText('team')).toBeTruthy();
  expect(foot.getByText('v2.0')).toBeTruthy();
  await click(/^已安装.*2/);
  await click(/^随依赖/);
  expect(screen.getAllByRole('article')).toHaveLength(1);
  expect(screen.getByRole('button', { name: /研发工作流.*1/ })).toBeTruthy();
  await click('清空筛选');
  await click(/^需关注与清理.*3/);
  for (const text of ['已从源下架 · 待清理', '文件残留 · 待清理', '未安装 · 有配置残留']) expect(screen.getByText(text)).toBeTruthy();
  await click(/^old/);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'output' } });
  expect(screen.getAllByRole('article')).toHaveLength(1);
  await click('清理');
  await screen.findByRole('button', { name: '清理残留文件' });
  expect(screen.queryByText(/\/old\/files/, { ignore: 'details *' })).toBeNull();
  expect(screen.getByText(/仅清理可确认归属 AW/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '查看路径' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /残留位置.*1/, expanded: false }));
  await click('查看路径');
  expect(screen.getByText('/old/files')).toBeTruthy();
  await click('查看路径');
  await click('清理残留文件');
  const review = within(await screen.findByRole('dialog'));
  expect(review.queryByText(/\/old\/files/)).toBeNull();
  expect(review.queryByRole('button', { name: '查看路径' })).toBeNull();
  fireEvent.click(review.getByRole('button', { name: /残留位置.*1/, expanded: false }));
  fireEvent.click(review.getByRole('button', { name: '查看路径' }));
  expect(screen.getByText('/old/files')).toBeTruthy();
  fireEvent.click(review.getByRole('button', { name: '查看路径' }));
  await click('确认清理');
  expect(client.executeLifecycle.mock.calls[0]?.[0]).toMatchObject({ action: 'remove', plugins: ['old/output'], scope: 'user', only: 'outputs', targets: ['codex'] });
});

it('opens installation in the canvas and preflights the selected location before writing', async () => {
  const client = setup();
  await click('安装');
  const dialog = await screen.findByRole('dialog', { name: '安装插件' });
  expect((within(dialog).getByRole('radio', { name: /全局安装/ }) as HTMLInputElement).checked).toBe(true);
  expect((within(dialog).getByRole('radio', { name: /仅安装到当前项目/ }) as HTMLInputElement).disabled).toBe(true);
  expect(client.executeLifecycle).not.toHaveBeenCalled();
  expect(screen.getByRole('heading', { name: 'Independent' })).toBeTruthy();
  await click('确认安装');
  await waitFor(() => expect(client.executeLifecycle).toHaveBeenCalledTimes(1));
  expect(client.executeLifecycle.mock.calls[0]?.[0]).toMatchObject({ action: 'install', plugins: [free.pluginId], scope: 'user' });
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(await screen.findByRole('heading', { name: 'Independent' })).toBeTruthy();
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(screen.getByText('没有依赖关系')).toBeTruthy();
  expect(screen.queryByRole('tablist')).toBeNull();
});

it('opens configuration directly, retains edits across tabs and guards navigation via the graph', async () => {
  setup();
  await click('配置');
  fireEvent.change(await screen.findByLabelText('Endpoint'), { target: { value: 'draft' } });
  fireEvent.click(screen.getByRole('tab', { name: '概览与状态' }));
  expect(screen.getByRole('tab', { name: /配置.*1/ })).toBeTruthy();
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(screen.getByRole('tab', { name: /配置/ }));
  expect((screen.getByLabelText('Endpoint') as HTMLInputElement).value).toBe('draft');
  await click(/^Codex/);
  fireEvent.change(await screen.findByLabelText('Endpoint'), { target: { value: 'agent draft' } });
  fireEvent.click(screen.getByRole('tab', { name: '概览与状态' }));
  fireEvent.click(screen.getByRole('tab', { name: /配置.*2 个生效范围待保存/ }));
  expect(screen.getByDisplayValue('agent draft')).toBeTruthy();
  await click(/^通用设置/);
  expect(screen.getByDisplayValue('draft')).toBeTruthy();
  fireEvent.click(screen.getByRole('tab', { name: '概览与状态' }));
  await click(/Decision Kit/);
  expect(await screen.findByRole('dialog')).toBeTruthy();
});

it('draws only connected graph branches, navigates in both directions and gates stale locale details', async () => {
  const client = setup();
  fireEvent.click(await screen.findByText('Dev Workflow'));
  const graph = await screen.findByRole('region', { name: '依赖关系' });
  expect(graph.querySelectorAll('svg path')).toHaveLength(1);
  expect(graph.querySelector('svg text')?.textContent).toBe('依赖');
  expect(within(graph).getAllByRole('button')).toHaveLength(1);
  await click(/Decision Kit/);
  expect(screen.queryByRole('heading', { name: 'Dev Workflow' })).toBeNull();
  await screen.findByRole('button', { name: '查看路径' });
  expect(screen.queryByText('/demo/child')).toBeNull();
  await click('查看路径');
  expect(within(screen.getByRole('dialog')).getByText('/demo/child')).toBeTruthy();
  await click('查看路径');
  expect(screen.getByText('aw plugin status team/child')).toBeTruthy();
  expect(screen.queryByRole('button', { name: '从全局卸载' })).toBeNull();
  await click('单独安装');
  expect((await screen.findByRole('dialog')).textContent).toContain('即使卸载 Dev Workflow 也会保留');
  await click('取消');
  fireEvent.click(within(screen.getByRole('region', { name: '依赖关系' })).getByRole('button', { name: /Dev Workflow/ }));
  await screen.findByRole('heading', { name: 'Dev Workflow' });
  client.getPluginDetail.mockImplementation(() => new Promise(() => {}));
  await click('切换为英文');
  expect(screen.queryByRole('heading', { name: 'Dev Workflow' })).toBeNull();
  expect(screen.queryByText('/demo/root')).toBeNull();
});

it.each([
  ['ready', '重新同步', { action: 'sync', rebuild: true }],
  ['damaged', '恢复', { action: 'sync' }],
  ['update-available', '更新', { action: 'sync' }],
  ['dependency-update-needed', '同步', { action: 'sync' }],
  ['excluded', '恢复启用', { action: 'include' }],
] as const)('executes only the intended Agent action for %s', async (state, label, request) => {
  const client = setup(status(state));
  if (state === 'update-available' || state === 'damaged') await click('稍后处理');
  fireEvent.click(await screen.findByText('Dev Workflow'));
  if (state === 'update-available') {
    const version = await screen.findByText('v1.0 → v2.0');
    expect(within(version.closest('section')!).getByText('待更新')).toBeTruthy();
  }
  if (state === 'dependency-update-needed') {
    const sync = await screen.findByRole('button', { name: 'Codex · 同步' });
    const delivery = within(sync.closest('section')!);
    expect(delivery.getByText('仅依赖待更新')).toBeTruthy();
    expect(delivery.getByText('v2.0')).toBeTruthy();
    expect(delivery.queryByText(/→/)).toBeNull();
    expect(screen.queryByRole('button', { name: /更新$/ })).toBeNull();
    expect(screen.getByRole('button', { name: '同步' })).toBeTruthy();
  }
  await click('Codex · ' + label);
  if (state === 'excluded') {
    await waitFor(() => expect(client.executeTargetExclusion).toHaveBeenCalledTimes(1));
    expect(client.executeTargetExclusion.mock.calls[0]?.[0]).toMatchObject({ ...request, pluginId: root.pluginId, target: 'codex' });
  } else {
    await waitFor(() => expect(client.executeLifecycle).toHaveBeenCalledTimes(1));
    const body = client.executeLifecycle.mock.calls[0]?.[0];
    expect(body).toMatchObject({ ...request, plugins: [root.pluginId], targets: ['codex'] });
    expect(Boolean(body?.rebuild)).toBe(state === 'ready');
  }
});

it.each(['仅清理本地文件（保留安装记录）', '在此 Agent 排除'])('dismisses the menu and confirms %s once', async action => {
  const client = setup();
  fireEvent.click(await screen.findByText('Dev Workflow'));
  await click('Codex · 更多操作');
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(screen.queryByRole('menu')).toBeNull();
  await click('Codex · 更多操作');
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('menu')).toBeNull();
  await click('Codex · 更多操作');
  fireEvent.click(screen.getByRole('menuitem', { name: action }));
  const dialog = await screen.findByRole('dialog');
  expect(client.executeLifecycle).not.toHaveBeenCalled();
  expect(client.executeTargetExclusion).not.toHaveBeenCalled();
  if (action.startsWith('仅')) {
    expect(dialog.textContent).toContain('保留安装记录');
    await click('确认清理');
    expect(client.executeLifecycle.mock.calls[0]?.[0]).toMatchObject({ action: 'remove', scope: 'user', only: 'outputs', targets: ['codex'] });
  } else {
    await click('确认排除');
    expect(client.executeTargetExclusion.mock.calls[0]?.[0]).toMatchObject({ action: 'exclude', pluginId: root.pluginId, target: 'codex' });
  }
});

it('reads saved JSON and purges only on confirmation', async () => {
  const client = setup({ ...status(), residualConfigs: [{ pluginId: free.pluginId, sourceId: 'team', pluginName: free.name,
    configState: 'valid', layers: ['common'], hasSensitive: false }] });
  fireEvent.click(await screen.findByText('Independent'));
  await click('查看残留配置 JSON');
  expect(await within(screen.getByRole('dialog')).findByText(/before/)).toBeTruthy();
  await click('关闭');
  await click('清理残留配置');
  expect(client.purgePluginConfig).not.toHaveBeenCalled();
  await click('确认清理');
  expect(client.purgePluginConfig.mock.calls[0]?.slice(0, 3)).toEqual(['team', 'browser', { context: 'user', yes: true }]);
});

it.each(['ready', 'damaged'] as const)('reviews and streams a full sync, state %s', async state => {
  const client = setup(status(state));
  let finish!: () => void;
  client.executeLifecycle.mockImplementation(async (_, _signal, progress) => {
    progress?.({ event: 'progress', protocol: 'aw.progress.v1', operationId: 'id', operationKind: 'lifecycle', stage: 'deliver',
      target: 'codex', pluginId: root.pluginId, status: 'running', current: 1, total: 2 });
    await new Promise<void>(resolve => { finish = resolve; });
    return safe;
  });
  if (state === 'damaged') await click('稍后处理');
  await screen.findByText('Dev Workflow');
  expect((screen.getByRole('button', { name: '一键同步' }) as HTMLButtonElement).disabled).toBe(false);
  await click('一键同步');
  const dialog = await screen.findByRole('dialog', { name: '一键同步全部插件' });
  if (state === 'ready') expect(dialog.textContent).toContain('已全部同步');
  else {
    expect(within(dialog).queryByText('Dev Workflow')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /待同步范围.*1/, expanded: false }));
    expect(dialog.textContent).toContain('Dev Workflow');
    expect(dialog.textContent).toContain('Codex');
    expect(dialog.textContent).toContain('恢复受损文件');
  }
  await click(state === 'ready' ? '仍强制核对同步' : '开始同步');
  expect(client.executeLifecycle.mock.calls[0]?.[0]).toMatchObject({ action: 'sync', context: 'user' });
  expect(Boolean(client.executeLifecycle.mock.calls[0]?.[0].rebuild)).toBe(state === 'ready');
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(await within(dialog).findByText(/正在更新 team\/root.*Codex/)).toBeTruthy();
  const before = client.getPlugins.mock.calls.length;
  await act(async () => finish());
  await waitFor(() => expect(client.getPlugins.mock.calls.length).toBeGreaterThan(before));
});

it('reconciles detail after uninstall and never retains the old installed actions', async () => {
  const client = setup();
  fireEvent.click(await screen.findByText('Dev Workflow'));
  await click('从全局卸载');
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时删除本机个人配置' }));
  const data: PluginStatusData = { inventory: [], requirements: { state: 'valid', declarations: [{ scope: 'user', state: 'valid', roots: [] }] } };
  client.getPlugins.mockResolvedValue({ list: receipt({ items: [root, child, free] }), status: receipt(data) });
  client.getPluginDetail.mockResolvedValue({ show: receipt(root), status: receipt(data), commands: [] });
  await click('确认卸载');
  expect(client.executeLifecycle.mock.calls[0]?.[0]).toMatchObject({ action: 'remove', scope: 'user', deleteConfig: true });
  fireEvent.click(await within(dialog).findByText('关闭'));
  await screen.findByRole('button', { name: '安装' });
  expect(screen.queryByRole('button', { name: '从全局卸载' })).toBeNull();
});

it('does not drop exclusion entries missing from the per-Agent inventory', async () => {
  setup({ ...status(), targetPolicy: { targets: ['codex', 'claude'], state: 'valid',
    exclusions: [{ pluginId: root.pluginId, target: 'claude' }] } });
  fireEvent.click(await screen.findByText('Dev Workflow'));
  expect(await screen.findByRole('button', { name: 'Claude Code · 恢复启用' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Codex · 重新同步' })).toBeTruthy();
});

it('does not classify unavailable sources as proven withdrawals', async () => {
  const data = status();
  data.inventory!.push({ pluginId: 'external/missing', sourceId: 'external', sourceState: 'unavailable',
    blockerCodes: ['sourceActiveUnavailable'], targetResults: [] });
  data.requirements!.declarations[0].roots!.push('external/missing');
  setup(data);
  const card = (await screen.findByText('missing')).closest('article')!;
  expect(within(card).getByText('需关注')).toBeTruthy();
  expect(within(card).queryByRole('button', { name: '清理' })).toBeNull();
});

it('keeps confirmed Agent blockers visible when all selected targets are blocked', () => {
  const [summary] = buildPluginSummaries([root], status('blocked'), 'user', { status: 'blocked' });
  expect(summary.visualState).toBe('attention');
  expect(summary.installedInUser).toBe(true);
});

it('shows one delivery for a dependency shared by global and project requirements', () => {
  const data = status();
  data.inventory!.push({ pluginId: child.pluginId, sourceId: 'team', sourceState: 'ready', blockerCodes: [],
    targetResults: (['project', 'user'] as const).map(requirementScope => ({ pluginId: child.pluginId,
      requirementScope, target: 'claude', summary: 'ready', blockerCodes: [], own: { physicalScope: 'user' } })) });
  const [summary] = buildPluginSummaries([child], data, 'project');
  expect(summary.targetResults).toHaveLength(1);
  expect(summary.targetResults[0]).toMatchObject({ physicalScope: 'user', deliveryPath: '/demo/child', installedVersion: '2.0' });
});

it('reloads the configuration after deleting personal settings during uninstall', async () => {
  const client = setup();
  await click('配置');
  expect((await screen.findByLabelText('Endpoint') as HTMLInputElement).value).toBe('before');
  await click('从全局卸载');
  const dialog = await screen.findByRole('dialog');
  fireEvent.click(within(dialog).getByRole('checkbox', { name: '同时删除本机个人配置' }));
  const data: PluginStatusData = { inventory: [], requirements: { state: 'valid', declarations: [{ scope: 'user', state: 'valid', roots: [] }] } };
  client.getPlugins.mockResolvedValue({ list: receipt({ items: [root, child, free] }), status: receipt(data) });
  client.getPluginDetail.mockResolvedValue({ show: receipt({ ...root, config: { available: true } }), status: receipt(data), commands: [] });
  client.getPluginConfig.mockResolvedValue({
    schema: receipt({ fields: { endpoint: { type: 'string', title: 'Endpoint' } } }),
    get: receipt({ fields: [{ key: 'endpoint', valueState: 'unconfigured', effectiveValue: '', sourceLayer: 'default', canUnset: false }] }),
  });
  await click('确认卸载');
  fireEvent.click(await within(dialog).findByText('关闭'));
  await screen.findByRole('button', { name: '安装' });
  await waitFor(() => expect((screen.getByLabelText('Endpoint') as HTMLInputElement).value).toBe(''));
});

it('uses known names and falls back to IDs without changing the blocked target action', () => {
  const onResolve = vi.fn();
  const blocked = { scope: 'user', target: 'codex', blockerCode: 'configInvalid', recoveryHintKey: 'config' } as const;
  render(<BlockedTargets locale="zh-CN" onResolve={onResolve} pluginDisplayNames={new Map([[root.pluginId, 'Dev Workflow']])}
    result={{ ...safe.result, data: { skippedBlockedTargets: [root.pluginId, 'gone/unknown'].map(pluginId => ({ ...blocked, pluginId })) } }} />);
  expect(screen.queryByText(/^team\/root · /)).toBeNull();
  expect(screen.getByText(/^Dev Workflow · /)).toBeTruthy();
  expect(screen.getByText(/^gone\/unknown · /)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Dev Workflow · Codex · 全局 · 去处理' }));
  expect(onResolve).toHaveBeenCalledWith({ pluginId: root.pluginId, target: 'codex', scope: 'user', code: 'configInvalid' });
});

it('can skip a blocked target or go directly to the affected plugin from sync', async () => {
  const client = setup(status('damaged'));
  const partial = { ...safe, result: { ...safe.result, status: 'partial' as const, data: {
    ...safe.result.data, proceedable: true, skippedBlockedTargets: [{ pluginId: root.pluginId, scope: 'user' as const,
      target: 'codex' as const, blockerCode: 'configInvalid', recoveryHintKey: 'config' }],
  } } };
  client.previewLifecycle.mockResolvedValue(partial);
  await screen.findByText(/^设置无效 · 请核对/);
  expect.soft(screen.queryByText(/^Dev Workflow · .*Codex/)).toBeTruthy();
  await click('跳过受阻项并更新');
  await click('关闭');
  await click('一键同步');
  expect((await screen.findByRole('button', { name: '跳过受阻项并同步' })).matches(':enabled')).toBe(true);
  expect(await screen.findByText(/^设置无效 · 请核对/)).toBeTruthy();
  expect(screen.getByText(/^Dev Workflow · .*Codex/)).toBeTruthy();
  await click('Dev Workflow · Codex · 全局 · 去处理');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(await screen.findByRole('heading', { name: 'Dev Workflow' })).toBeTruthy();
  expect(client.executeLifecycle).toHaveBeenCalledOnce();
});

it('offers direct cleanup of orphaned output and retired plugins without a sync request', async () => {
  const client = setup({
    ...status(),
    extraObserved: [{ pluginId: 'old/output', scope: 'user', target: 'codex', delivery: null, observation: 'verified', content: 'drifted' }],
    commandPlugins: [{ pluginId: 'old/gone', kind: 'command', scope: 'user', required: false, state: 'retired', retained: true }],
  });
  const modal = within(await screen.findByRole('dialog', { name: '更新与异常提醒' }));
  expect(modal.getAllByRole('button', { name: '去处理' })).toHaveLength(2);
  await click('稍后处理');
  await click('一键同步');
  const sync = within(await screen.findByRole('dialog', { name: '一键同步全部插件' }));
  expect(sync.getByText(/已从源下架/)).toBeTruthy();
  fireEvent.click(sync.getAllByRole('button', { name: '去处理' })[0]);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(client.executeLifecycle).not.toHaveBeenCalled();
});

it('groups dependency upgrades below their owner in the sync review', async () => {
  const data = status('dependency-update-needed');
  data.dependencyInstallations![0].targetResults[0].summary = 'update-available';
  data.dependencyInstallations![0].targetResults[0].installedVersion = '1.0';
  setup(data);
  const startup = within(await screen.findByRole('dialog', { name: '更新与异常提醒' }));
  expect(startup.getByRole('checkbox', { name: 'Dev Workflow', checked: true })).toBeTruthy();
  expect(startup.getByText('仅依赖待更新')).toBeTruthy();
  expect(startup.getAllByText(/→/)).toHaveLength(1);
  expect(startup.getByText('v1.0 → v2.0')).toBeTruthy();
  await click('稍后处理');
  await click('一键同步');
  const modal = within(await screen.findByRole('dialog', { name: '一键同步全部插件' }));
  expect(modal.queryByText('Decision Kit')).toBeNull();
  fireEvent.click(modal.getByRole('button', { name: /待同步范围.*2/, expanded: false }));
  expect(modal.getByText(/仅依赖待更新/)).toBeTruthy();
  expect(modal.getAllByText(/→/)).toHaveLength(1);
  expect(modal.getByText('Dev Workflow').compareDocumentPosition(modal.getByText('Decision Kit')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(modal.getByText('随主插件一并更新')).toBeTruthy();
  expect(modal.getByText(/v1.0 → v2.0/)).toBeTruthy();
});

it.each(['not-installed', 'blocked', 'action-required', 'unconfirmed'] as const)('alerts on installed %s deliveries', async summary => {
  setup(status(summary));
  const modal = within(await screen.findByRole('dialog', { name: '更新与异常提醒' }));
  expect(modal.getByRole('checkbox', { name: 'Dev Workflow', checked: true })).toBeTruthy();
  expect(modal.getByRole('button', { name: /更新与修复/ }).matches(':enabled')).toBe(true);
});

it('renders card actions on the first render without any detail requests', () => {
  const apiClient = { ...createApiClient({ getToken: () => null }), getPluginDetail: vi.fn<ApiClient['getPluginDetail']>() };
  const summaries = buildPluginSummaries([root, child, { ...free, configurable: true }], status(), 'user');
  render(<PluginsGridView locale="zh-CN" activeContext="user" apiClient={apiClient} summaries={summaries}
    loading={false} hasNoTargets={false} onOperation={vi.fn()} onOpenDetail={vi.fn()}
    onCheckUpdates={vi.fn()} onSyncAll={vi.fn()} onGoAgents={vi.fn()} />);
  expect(apiClient.getPluginDetail).toHaveBeenCalledTimes(0);
  for (const [name, action] of [['Dev Workflow', '配置'], ['Decision Kit', '查看'], ['Independent', '安装']]) {
    const card = screen.getByRole('button', { name }).closest('article')!;
    expect(within(card).getByRole('button', { name: action })).toBeTruthy();
  }
});

it('global graph highlights matches, crops on request and opens configuration without extra graph reads', async () => {
  const client = setup();
  await screen.findByRole('button', { name: '配置' });
  expect(client.getPluginDetail).toHaveBeenCalledTimes(0);
  await click('依赖关系图');
  const graph = screen.getByRole('region', { name: '依赖关系图' });
  const node = (name: RegExp) => within(graph).getByRole('button', { name });
  const toggle = (name: string) => fireEvent.click(screen.getByRole('switch', { name }));
  expect(node(/Decision Kit/).textContent).toContain('全局');
  expect(node(/Decision Kit/).dataset.indirect).toBe('true');
  expect(within(graph).queryByText('Independent')).toBeNull();
  toggle('显示全部插件');
  expect(node(/Independent/).textContent).toContain('未安装');
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'workflow' } });
  expect(node(/Dev Workflow/).dataset.match).toBe('true');
  expect(node(/Decision Kit/).dataset.match).toBe('false');
  expect(graph.querySelector('svg > path[data-edge][data-match="true"]')?.getAttribute('d')).toContain('C');
  toggle('仅显示筛选结果');
  expect(within(graph).queryByText('Decision Kit')).toBeNull();
  expect(graph.querySelector('svg > path[data-edge]')).toBeNull();
  fireEvent.click(node(/Dev Workflow/));
  const preview = () => within(screen.getByRole('complementary', { name: /Dev Workflow|Decision Kit/ }));
  expect(preview().getByText('About root')).toBeTruthy();
  fireEvent.click(preview().getByRole('button', { name: 'Decision Kit' }));
  expect(preview().getByRole('heading', { name: 'Decision Kit' })).toBeTruthy();
  expect(node(/Decision Kit/).getAttribute('aria-current')).toBe('true');
  fireEvent.click(preview().getByRole('button', { name: 'Dev Workflow' }));
  expect(preview().getByRole('button', { name: '查看详情' })).toBeTruthy();
  expect(client.getPluginDetail).toHaveBeenCalledTimes(0);
  fireEvent.click(preview().getByRole('button', { name: '配置' }));
  expect(await screen.findByLabelText('Endpoint')).toBeTruthy();
});

it('global graph traces upstream damage through indirect installations and previews only the selected sync', async () => {
  const data = status();
  const dep = data.dependencyInstallations![0];
  dep.targetResults[0].summary = 'damaged';
  data.dependencyInstallations!.push({ ...dep, pluginId: free.pluginId,
    targetResults: [{ ...dep.targetResults[0], summary: 'ready', physicalScope: 'project' }] });
  const client = setup(data, [{ ...root, dependencies: [free.pluginId] }, { ...free, dependencies: [child.pluginId] }, child]);
  await click('稍后处理');
  await click('依赖关系图');
  const graph = screen.getByRole('region', { name: '依赖关系图' });
  expect(graph.querySelectorAll('svg > path[data-edge]')).toHaveLength(2);
  expect(graph.querySelectorAll('svg > path[data-edge][stroke="var(--danger)"]')).toHaveLength(2);
  expect(within(graph).getByText('文件受损')).toBeTruthy();
  expect(within(graph).getAllByText('依赖异常')).toHaveLength(2);
  expect(within(graph).getByText('当前项目')).toBeTruthy();
  await click(/Decision Kit/);
  const preview = within(screen.getByRole('complementary', { name: /Dev Workflow|Decision Kit/ }));
  expect(preview.getByText('本地插件文件受损。')).toBeTruthy();
  fireEvent.click(preview.getByRole('button', { name: '修复并同步' }));
  await screen.findByRole('dialog', { name: '确认同步' });
  await waitFor(() => expect(client.previewLifecycle).toHaveBeenCalledWith(
    expect.objectContaining({ action: 'sync', plugins: [child.pluginId] }), expect.any(AbortSignal)));
  expect(client.executeLifecycle).not.toHaveBeenCalled();
});

it('global graph orders crossed pairs by their providers, tolerates cycles and restores cards', async () => {
  const items = ['d', 'b', 'a', 'c', 'e', 'f'].map(id =>
    plugin(id, id.toUpperCase(), 'workflow', ({ c: ['team/b'], d: ['team/a'], e: ['team/f'], f: ['team/e'] } as Record<string, string[]>)[id]));
  setup({ inventory: [], requirements: { state: 'valid', declarations: [
    { state: 'valid', scope: 'user', roots: items.map(i => i.pluginId) },
    { state: 'valid', scope: 'project', roots: ['team/a'] },
  ] } }, items);
  await screen.findByText('A');
  await click('依赖关系图');
  const graph = screen.getByRole('region', { name: '依赖关系图' });
  const names = within(graph).getAllByRole('button').map(button => button.querySelector('strong')?.textContent);
  expect(names).toEqual(['A', 'B', 'D', 'C', 'E', 'F']);
  expect(within(graph).getByText('全局 + 项目')).toBeTruthy();
  await click('卡片视图');
  expect(screen.getAllByRole('article')).toHaveLength(6);
});

it('renders downstream plugin display names from full summaries in the config save diff modal', async () => {
  const data = status();
  const summaries = buildPluginSummaries([root, child], data, 'user');
  const apiClient = {
    ...createApiClient({ getToken: () => null }),
    getPluginDetail: vi.fn<ApiClient['getPluginDetail']>(async () => ({
      show: receipt({ ...root, config: { available: true } }),
      status: receipt(data),
      commands: [],
    })),
    getPluginConfig: vi.fn<ApiClient['getPluginConfig']>(async () => ({
      schema: receipt({ fields: { endpoint: { type: 'string', title: 'Endpoint' } } }),
      get: receipt({ fields: [{ key: 'endpoint', valueState: 'configured', effectiveValue: 'before', sourceLayer: 'common', canUnset: true }] }),
    })),
    previewPluginConfigPatch: vi.fn<ApiClient['previewPluginConfigPatch']>(async () =>
      receipt({
        confirmation: {
          required: true,
          provided: false,
          effects: [{
            code: 'replaceSharedOutput',
            actionLevel: 'update-shared-package' as const,
            impact: 'shared' as const,
            message: 'Updates shared package used by local consumers.',
            subject: { pluginId: root.pluginId, target: 'codex' as const, scope: 'user' as const },
            affectedLocalConsumers: [child.pluginId, 'team/unlisted'],
          }, {
            code: 'refreshTarget',
            impact: 'selected-scope' as const,
            message: 'Refreshes downstream consumer files.',
            subject: { pluginId: child.pluginId, target: 'codex' as const, scope: 'user' as const },
          }],
        },
      }),
    ),
  };

  render(
    <PluginWorkspacePage
      route={{ pluginId: root.pluginId, sourceId: root.sourceId, pluginName: root.name, pluginKind: 'host', destination: 'configure' }}
      summaries={summaries}
      apiClient={apiClient}
      activeContext="user"
      locale="zh-CN"
      targets={[{ id: 'codex', selected: true, availability: 'available' }]}
      onBack={vi.fn()}
      onSaved={vi.fn()}
      onRefreshPlugins={vi.fn(async () => {})}
      onOpen={vi.fn()}
      onCopyText={vi.fn()}
      onOperation={vi.fn()}
    />,
  );

  fireEvent.change(await screen.findByLabelText('Endpoint'), { target: { value: 'after' } });
  fireEvent.click(screen.getByRole('button', { name: '保存并生效' }));

  const dialog = within(await screen.findByRole('dialog'));
  const toggle = await dialog.findByRole('button', { name: /常规变更影响.*2/, expanded: false });
  expect(dialog.queryByRole('alert')).toBeNull();
  fireEvent.click(toggle);
  const impacts = within(toggle.closest('section')!);
  expect(impacts.getByText(/Dev Workflow · Codex · 全局 · Decision Kit, team\/unlisted/)).toBeTruthy();
  expect(impacts.getByText(/Decision Kit · Codex · 全局/)).toBeTruthy();
  expect(impacts.queryByText(/team\/child/)).toBeNull();
});


it('keeps the update entry independent and filters only own updates alongside one collapsed issue bar', () => {
  const data = status('dependency-update-needed');
  data.dependencyInstallations![0].targetResults[0].summary = 'update-available';
  const summaries = buildPluginSummaries([root, child], data, 'user');
  const issue = { code: 'hostConfigInvalid', severity: 'error', message: '', subject: { target: 'pi', scope: 'user' },
    detail: { path: '/demo/settings.json', reasonCode: 'hostConfigSyntaxInvalid' } } as const;
  const refresh = vi.fn();
  render(<PluginsGridView locale="en" activeContext="user" apiClient={createApiClient({ getToken: () => null })}
    summaries={summaries} updates={<button>Review updates</button>} statusUnreadable onRefreshStatus={refresh}
    statusDiagnostics={[issue, issue, { code: 'nativeStateUnreadable', severity: 'error', message: '' }]}
    loading={false} hasNoTargets={false} onOperation={vi.fn()} onOpenDetail={vi.fn()}
    onCheckUpdates={vi.fn()} onSyncAll={vi.fn()} onGoAgents={vi.fn()} />);
  expect(screen.getByRole('button', { name: 'Review updates' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Recover settings/ })).toBeNull();
  const bar = screen.getByRole('button', { name: /Issues to resolve.*2/, expanded: false });
  expect(screen.getAllByRole('article')).toHaveLength(2);
  const card = screen.getByText('Dev Workflow').closest('article')!;
  expect(card.textContent).toContain('Dependency update available');
  expect(card.textContent).not.toContain('→');
  fireEvent.click(screen.getByRole('button', { name: /Update available.*1/ }));
  expect(screen.queryByText('Dev Workflow')).toBeNull();
  expect(screen.getByText('Decision Kit')).toBeTruthy();
  fireEvent.click(bar);
  expect(screen.getByRole('button', { name: /Pi.*Recover settings/ })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Additional diagnostics.*1/, expanded: false }));
  expect(screen.getByText('Cannot read Agent state')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  expect(refresh).toHaveBeenCalledOnce();
});

it('keeps retired locations, configuration inspection and permanent deletion warning in the cleanup review', async () => {
  const data = status();
  data.inventory![0].sourceState = 'missing';
  data.residualConfigs = [{ pluginId: root.pluginId, sourceId: 'team', pluginName: root.name,
    configState: 'valid', layers: ['common'], hasSensitive: false }];
  const client = setup(data);
  await click('稍后处理');
  await click('Dev Workflow');
  await click('清理下架插件的残留文件');
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText(/仅清理可确认归属 AW/)).toBeTruthy();
  expect(dialog.queryByRole('button', { name: '查看路径' })).toBeNull();
  fireEvent.click(dialog.getByRole('button', { name: /残留位置.*1/, expanded: false }));
  fireEvent.click(dialog.getByRole('button', { name: '查看路径' }));
  expect(screen.getByText('/demo/root')).toBeTruthy();
  fireEvent.click(dialog.getByRole('button', { name: '查看路径' }));
  fireEvent.click(dialog.getByRole('button', { name: '查看残留配置 JSON' }));
  const settings = within(await screen.findByRole('dialog', { name: /配置/ }));
  expect(await settings.findByText(/before/)).toBeTruthy();
  fireEvent.click(settings.getByRole('button', { name: '关闭' }));
  fireEvent.click(dialog.getByRole('checkbox', { name: '同时删除残留配置', checked: false }));
  expect(dialog.getByRole('alert').textContent).toContain('永久删除');
  expect(client.purgePluginConfig).not.toHaveBeenCalled();
});

it('keeps dependency-only deliveries visible in sync when no provider upgrade is listed', async () => {
  const data = status('dependency-update-needed');
  data.dependencyInstallations = [];
  const client = setup(data);
  await screen.findByText('Dev Workflow');
  await click('一键同步');
  const modal = within(await screen.findByRole('dialog', { name: '一键同步全部插件' }));
  expect(modal.queryByText('已全部同步')).toBeNull();
  fireEvent.click(modal.getByRole('button', { name: /待同步范围.*1/, expanded: false }));
  expect(modal.getByText('仅依赖待更新')).toBeTruthy();
  expect(modal.queryByText(/→/)).toBeNull();
  await click('开始同步');
  expect(client.executeLifecycle.mock.calls[0][0].rebuild).toBeUndefined();
});
