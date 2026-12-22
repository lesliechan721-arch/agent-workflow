import { readFileSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { buildPluginSummaries } from '../src/utils/pluginStatus.ts';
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
const root = plugin('root', 'Dev Workflow', 'workflow', ['team/child']);
const child = plugin('child', 'Decision Kit', 'workflow');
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
function setup(data = status()) {
  const items = [root, child, free];
  const snapshot = { uiState: { schemaVersion: 1 as const, locale: 'zh-CN' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
    activeProjectRoot: null, projects: [], cwd: '/demo', cli: { version: '1', capabilities: [] } };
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

const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole('button', { name }));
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
    extraObserved: [{ pluginId: 'old/output', scope: 'user', target: 'codex', delivery: null, observation: 'verified', content: 'drifted' }],
    commandPlugins: [{ pluginId: 'old/gone', kind: 'command', scope: 'user', required: false, state: 'retired', retained: true }],
  });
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
  for (const text of ['已从源下架 · 待清理', '输出残留 · 待清理', '未安装 · 有配置残留']) expect(screen.getByText(text)).toBeTruthy();
  await click(/^old/);
  fireEvent.change(screen.getByRole('searchbox'), { target: { value: 'output' } });
  expect(screen.getAllByRole('article')).toHaveLength(1);
  await click('清理');
  await click('清理残留输出');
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
  fireEvent.click(screen.getByRole('tab', { name: /配置.*2 个配置层待保存/ }));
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
  await screen.findByText('/demo/child');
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
  ['excluded', '恢复启用', { action: 'include' }],
] as const)('executes only the intended Agent action for %s', async (state, label, request) => {
  const client = setup(status(state));
  if (state === 'update-available') await click('稍后提醒');
  fireEvent.click(await screen.findByText('Dev Workflow'));
  if (state === 'update-available') expect(await screen.findByText('v1.0 → v2.0')).toBeTruthy();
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

it.each(['仅清理此 Agent 输出', '在此 Agent 排除'])('dismisses the menu and confirms %s once', async action => {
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
    expect(dialog.textContent).toContain('保留安装声明');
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
  await screen.findByText('Dev Workflow');
  expect((screen.getByRole('button', { name: '一键同步' }) as HTMLButtonElement).disabled).toBe(false);
  await click('一键同步');
  const dialog = await screen.findByRole('dialog', { name: '一键同步全部插件' });
  if (state === 'ready') expect(dialog.textContent).toContain('已全部同步');
  else {
    expect(dialog.textContent).toContain('Dev Workflow');
    expect(dialog.textContent).toContain('Codex');
    expect(dialog.textContent).toContain('恢复受损输出');
  }
  await click(state === 'ready' ? '仍强制核对同步' : '开始同步');
  expect(client.executeLifecycle.mock.calls[0]?.[0]).toMatchObject({ action: 'sync', context: 'user' });
  expect(Boolean(client.executeLifecycle.mock.calls[0]?.[0].rebuild)).toBe(state === 'ready');
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(await within(dialog).findByRole('progressbar', { name: /Codex/ })).toBeTruthy();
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
