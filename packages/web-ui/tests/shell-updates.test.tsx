import { Suspense } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { clearSessionToken } from '../src/api/sessionToken.js';
import { App } from '../src/App.tsx';
import { ApiClientError, createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { AddProjectModal } from '../src/features/projects/AddProjectModal.tsx';
import { OperationProgressModal } from '../src/features/lifecycle/OperationProgressModal.tsx';
import type { CliInstallMethod, CliUpdateApplyData, CliUpdateCheckData, OperationProgressFrame, UiCliUpgradeState } from '../src/types.ts';

afterEach(() => {
  cleanup();
  clearSessionToken();
  history.replaceState(null, '', '/');
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const receipt = <T extends object>(data: T) => ({
  exitCode: 0, result: { schemaVersion: 2 as const, command: null, status: 'success' as const, data, diagnostics: [], nextActions: [] },
});
const frame: OperationProgressFrame = {
  protocol: 'aw.progress.v1', operationId: 'job', event: 'progress', operationKind: 'lifecycle',
  stage: 'deliver', status: 'running', target: 'codex', pluginId: 'origin/demo', current: 1, total: 2,
};
const project = { projectRoot: '/demo', label: 'demo', pinned: false, lastOpenedAt: '', addedVia: 'manual' as const, availability: 'ready' as const };
const snapshot = (activeProjectRoot: string | null) => ({
  uiState: { schemaVersion: 1 as const, locale: 'zh-CN' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot },
  projects: [project], activeProjectRoot, cwd: '/demo', cli: { version: '1', capabilities: [], upgradeState: { kind: 'none' as const } },
});
const sources = ['origin', 'a', 'b', 'off'].map((id) => ({
  sourceId: id, active: { snapshotDigest: 'old' }, configuration: { id, type: 'git' as const, autoCheck: id === 'off' ? false : undefined },
}));
const remote = (sourceId: string) => receipt({ remote: [{ sourceId, checked: true, candidate: { snapshotDigest: sourceId === 'origin' ? 'new' : 'old' } }] });
function overview(update: boolean) {
  const pluginId = 'origin/demo';
  return {
    list: receipt({ items: [{ pluginId, sourceId: 'origin', name: 'demo', displayName: 'Demo Plugin', version: '2' }] }),
    status: receipt({
      requirements: { state: 'valid', declarations: [{ scope: 'user' as const, state: 'valid', roots: [pluginId] }] },
      inventory: [{ pluginId, sourceId: 'origin', sourceState: 'ready', blockerCodes: [], targetResults: [{
        pluginId, requirementScope: 'user' as const, target: 'codex' as const, summary: update ? 'update-available' as const : 'ready' as const, blockerCodes: [],
      }] }],
    }),
  };
}
const safe = { confirmation: { required: false, provided: false, effects: [] } };
const permissionEffect = {
  code: 'changeHostPermissions', message: 'raw message', impact: 'selected-scope' as const, subject: { pluginId: 'origin/demo' },
};
function shell() {
  const client = {
    ...createApiClient({ getToken: () => null, fetchImpl: async () => { throw new Error('Unexpected write'); } }),
    getBootstrap: async () => snapshot('/demo'),
    patchUiState: vi.fn(async (patch: { activeProjectRoot?: string | null }) => snapshot(patch.activeProjectRoot ?? null)),
    getTargets: async () => receipt({ availability: [{ id: 'codex' as const, availability: 'available' as const, selected: true }] }),
    getSources: async () => ({ ...receipt({ sources }), commands: [] }),
    getPlugins: vi.fn(async () => overview(false)),
    checkSource: vi.fn(async (id: string, _signal?: AbortSignal) => remote(id)),
    previewSourceMutation: vi.fn(async () => receipt(safe)),
    executeSourceMutation: vi.fn(async () => receipt(safe)),
    previewLifecycle: vi.fn(async () => receipt(safe)),
    executeLifecycle: vi.fn(async () => receipt(safe)),
  };
  return client;
}

it('offers four destinations and lets the selected project toggle back to global', async () => {
  const apiClient = shell();
  apiClient.checkSource.mockImplementation(async () => remote('a'));
  render(<App initialToken="token" apiClient={apiClient}/>);
  const nav = await screen.findByRole('navigation');
  expect(within(nav).getAllByRole('button').map(b => b.textContent)).toEqual(['插件', '配置方案', 'Agent', '插件源']);
  const button = await screen.findByRole('button', { name: 'demo', pressed: true });
  fireEvent.click(button);
  await waitFor(() => expect(apiClient.patchUiState).toHaveBeenCalledWith({ activeProjectRoot: null }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'demo', pressed: false })).toBeTruthy());
  expect(screen.queryByText('当前项目 · demo')).toBeNull();
  expect(within(screen.getByRole('complementary')).queryByRole('button', { name: /所有项目|全局/ })).toBeNull();
  expect(await screen.findByRole('button', { name: '全局' })).toBeTruthy();
});

it('limits automatic checks to two, skips opted-out sources and aborts stale checks when syncing', async () => {
  const apiClient = shell();
  const pending = deferred<ReturnType<typeof remote>>();
  apiClient.checkSource.mockImplementation((id) => id === 'origin' ? pending.promise : Promise.resolve(remote(id)));
  render(<App initialToken="token" apiClient={apiClient}/>);
  await waitFor(() => expect(apiClient.checkSource).toHaveBeenCalledTimes(3));
  expect(apiClient.checkSource.mock.calls.map(([id]) => id)).toEqual(['origin', 'a', 'b']);
  fireEvent.click(screen.getByRole('button', { name: '插件源' }));
  fireEvent.click((await screen.findAllByRole('button', { name: '同步源' }))[0]!);
  await waitFor(() => expect(apiClient.executeSourceMutation).toHaveBeenCalledTimes(1));
  expect(apiClient.checkSource.mock.calls[0]?.[1]?.aborted).toBe(true);
  await act(async () => { pending.resolve(remote('origin')); });
  expect(screen.queryByText('更新与异常提醒')).toBeNull();
});

it.each([true, false])('defers then activates and rechecks in one dialog, available upgrades = %s', async (upgrade) => {
  const apiClient = shell();
  const hold = deferred<void>();
  apiClient.checkSource.mockImplementation(async id => { await hold.promise; return remote(id); });
  render(<App initialToken="token" apiClient={apiClient}/>);
  await waitFor(() => expect(apiClient.checkSource).toHaveBeenCalledTimes(2));
  await act(async () => hold.resolve());
  await screen.findByRole('dialog', { name: '更新与异常提醒' });
  expect(apiClient.executeSourceMutation).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '稍后处理' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看更新与异常' }));
  const dialog = screen.getByRole('dialog');
  apiClient.getPlugins.mockResolvedValue(overview(upgrade));
  fireEvent.click(await screen.findByRole('button', { name: '启用新版插件源' }));
  await waitFor(() => expect(apiClient.executeSourceMutation).toHaveBeenCalledTimes(1));
  expect(apiClient.executeLifecycle).not.toHaveBeenCalled();
  if (upgrade) {
    const button = await screen.findByRole('button', { name: /升级所选插件/ });
    expect(screen.getByRole('dialog')).toBe(dialog);
    expect(screen.getByRole('checkbox', { name: /Demo Plugin/ })).toBeTruthy();
    apiClient.getPlugins.mockResolvedValue(overview(false));
    fireEvent.click(button);
    await waitFor(() => expect(apiClient.executeLifecycle).toHaveBeenCalledTimes(1));
  }
  expect(await screen.findByRole('dialog', { name: '更新完成' })).toBe(dialog);
  fireEvent.click(within(dialog).getByText('关闭'));
  expect(screen.queryByRole('button', { name: '查看更新与异常' })).toBeNull();
});

it('uses native folder selection, keeps a cancelled value, reports conflicts and falls back without a desktop', async () => {
  const pickDirectory = vi.fn()
    .mockResolvedValueOnce({ status: 'selected', path: '/demo', isRepository: true })
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockRejectedValueOnce(new ApiClientError(409, 'pickerInProgress'))
    .mockResolvedValueOnce({ status: 'unavailable', reason: 'noDesktopDialogTool' });
  const apiClient = { ...shell(), pickDirectory };
  render(<AddProjectModal open initialDir="/" locale="zh-CN" apiClient={apiClient} onClose={vi.fn()} onProjectAdded={vi.fn()} />);
  const choose = screen.getByRole('button', { name: '选择文件夹…' });
  fireEvent.click(choose);
  await screen.findByDisplayValue('/demo');
  await act(async () => { fireEvent.click(choose); });
  expect(screen.getByDisplayValue('/demo')).toBeTruthy();
  fireEvent.click(choose);
  await screen.findByText(/已有.*选择/);
  fireEvent.click(choose);
  await screen.findByText(/请直接输入路径/);
  expect(document.activeElement).toBe(screen.getByDisplayValue('/demo'));

  pickDirectory.mockResolvedValueOnce({ status: 'selected', path: '/other', isRepository: false });
  fireEvent.click(choose);
  const path = await screen.findByDisplayValue('/other');
  expect(screen.getByText(/未找到仓库标记/)).toBeTruthy();
  fireEvent.change(path, { target: { value: '' } });
  expect(screen.getByRole('textbox')).toBe(path);
});

it('requires a click at L0 even for a selected-scope cleanup with required false', async () => {
  const executeLifecycle = vi.fn(async () => receipt(safe));
  const effects = [{ code: 'removeOwnedOutput', message: 'Clean up', impact: 'selected-scope' as const }];
  const previewLifecycle = async () => receipt({ confirmation: { ...safe.confirmation, effects } });
  render(<OperationProgressModal operation={{
    kind: 'lifecycle', title: '测试', summary: 'Demo', level: 'L0',
    request: { action: 'sync', plugins: ['origin/demo'] },
  }} pluginDisplayNames={undefined} locale="zh-CN" apiClient={{ ...shell(), executeLifecycle, previewLifecycle }}
    onClose={vi.fn()} onRetryTargets={vi.fn()} onCompleted={vi.fn()} />);
  await act(async () => {});
  expect(executeLifecycle).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: '确认执行' }));
  await waitFor(() => expect(executeLifecycle).toHaveBeenCalledTimes(1));
});

it.each(['L0', 'L1', 'L2'] as const)('runs %s with translated preflight and live Agent progress', async level => {
  const effects = level === 'L1' ? [permissionEffect] : [];
  const hold = deferred<void>();
  const executeLifecycle = vi.fn(async (_body, _signal, progress) => {
    progress(frame);
    await hold.promise;
    return receipt(safe);
  });
  const apiClient: ApiClient = {
    ...shell(), executeLifecycle,
    previewLifecycle: async () => receipt({ confirmation: { ...safe.confirmation, required: effects.length > 0, effects } }),
  };
  render(<OperationProgressModal operation={{
    kind: 'lifecycle', title: '测试', summary: 'Demo', level, content: level === 'L1' ? <p>自定义内容</p> : null,
    request: { action: level === 'L2' ? 'remove' : 'sync', plugins: ['origin/demo'] },
  }} pluginDisplayNames={new Map([['origin/demo', 'Demo Plugin']])}
    locale="zh-CN" apiClient={apiClient} onClose={vi.fn()} onRetryTargets={vi.fn()} onCompleted={vi.fn()}/>);
  const dialog = screen.getByRole('dialog');
  if (level !== 'L0') {
    const button = await screen.findByRole('button', { name: '确认执行' });
    expect(executeLifecycle).not.toHaveBeenCalled();
    if (level === 'L1') {
      expect(screen.getByText('自定义内容')).toBeTruthy();
      expect(within(dialog).queryByRole('alert')).toBeNull();
      fireEvent.click(within(dialog).getByRole('button', { name: /查看详情/, expanded: false }));
      expect(within(dialog).getByRole('tab', { name: /权限说明/, selected: true })).toBeTruthy();
      const panel = within(dialog).getByRole('tabpanel').textContent;
      expect(panel).toContain('更改 Agent 命令权限');
      expect(panel).toContain('Demo Plugin');
      expect(panel).not.toContain('origin/demo');
    }
    fireEvent.click(button);
  }
  expect(await screen.findByText(/正在更新 Demo Plugin.*Codex/)).toBeTruthy();
  await act(async () => hold.resolve());
  expect(screen.getByRole('dialog')).toBe(dialog);
  expect(executeLifecycle).toHaveBeenCalledTimes(1);
});

it('streams split UTF-8 lines, forwards multiple layers, and distinguishes error frames from missing receipts', async () => {
  const encoded = new TextEncoder().encode(JSON.stringify({ ...frame, operationKind: 'config', pluginId: '中文' }) + '\n' +
    JSON.stringify({ event: 'result', receipt: receipt({ operationId: 'job' }) }));
  const headers = { 'content-type': 'application/x-ndjson' };
  const fetchImpl = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(new ReadableStream({ start(c) {
      for (const b of encoded) c.enqueue(Uint8Array.of(b));
      c.close();
    } }), { headers }))
    .mockResolvedValueOnce(new Response('{"event":"error","status":409,"code":"writeInProgress"}\n', { headers }))
    .mockResolvedValueOnce(new Response('', { headers }))
    .mockResolvedValueOnce(new Response('{"event":"result","receipt":{"result":{"data":{}}}}', { headers }));
  const client = createApiClient({ getToken: () => 'abc', fetchImpl });
  const onProgress = vi.fn();
  const body = { layers: { common: { set: { a: 1 } }, platforms: { codex: { unset: ['b'] } } }, apply: true };
  await expect(client.patchPluginConfig('src', 'plug', body, undefined, onProgress)).resolves.toMatchObject({ exitCode: 0 });
  expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ pluginId: '中文' }));
  expect(fetchImpl).toHaveBeenCalledWith('/api/plugins/src/plug/config', expect.objectContaining({
    headers: expect.objectContaining({ Accept: 'application/x-ndjson' }), body: JSON.stringify(body),
  }));
  await expect(client.executeLifecycle({ action: 'sync' })).rejects.toMatchObject({ code: 'writeInProgress' });
  await expect(client.executeLifecycle({ action: 'sync' })).rejects.toMatchObject({ code: 'streamDisconnected' });
  await expect(client.executeLifecycle({ action: 'sync' })).rejects.toMatchObject({ code: 'streamDisconnected' });
});

it('folds shared updates below startup plugin selection without an alert', async () => {
  const client = shell();
  client.getPlugins.mockResolvedValue(overview(true));
  client.checkSource.mockImplementation(async () => remote('a'));
  const effects = [{ code: 'replaceSharedOutput', message: 'Replace', impact: 'shared' as const }];
  const previewLifecycle = async () => receipt({ confirmation: { required: true, provided: false, effects } });
  render(<App initialToken="token" apiClient={{ ...client, previewLifecycle }} />);
  const modal = within(await screen.findByRole('dialog', { name: '更新与异常提醒' }));
  const plugin = await modal.findByRole('checkbox', { name: /Demo Plugin/ });
  expect(modal.queryByRole('alert')).toBeNull();
  const toggle = modal.getByRole('button', { name: /查看详情.*1/, expanded: false });
  expect(plugin.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(modal.queryByText('替换共享文件')).toBeNull();
  fireEvent.click(toggle);
  expect(modal.getByText('替换共享文件')).toBeTruthy();
});

it('shows the plugin display name in startup preview effects inside the Permissions tab', async () => {
  const client = shell();
  client.getPlugins.mockResolvedValue(overview(true));
  client.checkSource.mockImplementation(async () => remote('a'));
  const previewLifecycle = async () => receipt({ confirmation: { required: true, provided: false, effects: [permissionEffect] } });
  render(<App initialToken="token" apiClient={{ ...client, previewLifecycle }} />);
  const dialog = await screen.findByRole('dialog', { name: '更新与异常提醒' });
  expect(within(dialog).queryByRole('alert')).toBeNull();
  fireEvent.click(within(dialog).getByRole('button', { name: /查看详情/, expanded: false }));
  expect(within(dialog).getByRole('tab', { name: /权限说明/, selected: true })).toBeTruthy();
  const panel = within(dialog).getByRole('tabpanel').textContent;
  expect(panel).toContain('Demo Plugin');
  expect(panel).not.toContain('origin/demo');
});

it('shows plugin-only updates without syncing sources, previews selection and keeps the live dialog', async () => {
  const apiClient = shell();
  apiClient.getPlugins.mockResolvedValue(overview(true));
  apiClient.checkSource.mockImplementation(async () => remote('a'));
  const hold = deferred<void>();
  const execute = vi.fn(async (_request, _signal, progress) => {
    progress(frame);
    await hold.promise;
    return receipt(safe);
  });
  render(<App initialToken="token" apiClient={{ ...apiClient, executeLifecycle: execute }} />);
  const dialog = await screen.findByRole('dialog', { name: '更新与异常提醒' });
  const plugin = await screen.findByRole('checkbox', { name: /Demo Plugin/ });
  fireEvent.click(plugin);
  expect((await screen.findByRole('button', { name: /升级所选插件/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(plugin);
  fireEvent.click(await screen.findByRole('button', { name: /升级所选插件/ }));
  expect(await screen.findByText(/正在更新 Demo Plugin.*Codex/)).toBeTruthy();
  expect(apiClient.executeSourceMutation).not.toHaveBeenCalled();
  expect(execute.mock.calls[0]?.[0]).toEqual({ action: 'sync', context: 'project', projectRoot: '/demo', plugins: ['origin/demo'] });
  apiClient.getPlugins.mockResolvedValue(overview(false));
  await act(async () => hold.resolve());
  expect(await screen.findByRole('dialog', { name: '更新完成' })).toBe(dialog);
  fireEvent.click(within(dialog).getByText('关闭'));
  expect(screen.queryByRole('button', { name: '查看更新与异常' })).toBeNull();
});

it('sends the exact preview and write routes with approval confined to writes', async () => {
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json(receipt(safe)));
  const api = createApiClient({ getToken: () => 'token', fetchImpl });
  const target = { action: 'exclude' as const, target: 'codex' as const, pluginId: 's/p', yes: true };
  await api.pickDirectory();
  await api.getProxy();
  await api.putProxy({ mode: 'direct', agent: 'claude' });
  await api.previewTargets({ targets: ['codex'], apply: true, yes: true });
  await api.previewTargetExclusion(target);
  await api.executeTargetExclusion(target);
  await api.previewPluginConfigPatch('s', 'p', { layers: { common: { unset: ['a'] } }, yes: true });
  await api.previewPluginConfigPurge('s', 'p');
  await api.purgePluginConfig('s', 'p', { yes: true });
  expect(fetchImpl.mock.calls.map(([path, init]) => [path, init?.method])).toEqual([
    ['/api/fs/pick-directory', 'POST'], ['/api/proxy', 'GET'], ['/api/proxy', 'PUT'],
    ['/api/targets/preview', 'POST'], ['/api/targets/exclusion/preview', 'POST'], ['/api/targets/exclusion', 'POST'],
    ['/api/plugins/s/p/config/preview', 'POST'], ['/api/plugins/s/p/config/purge/preview', 'POST'],
    ['/api/plugins/s/p/config/purge', 'POST'],
  ]);
  for (const [path, init] of fetchImpl.mock.calls) {
    if (String(path).endsWith('/preview')) expect(JSON.parse(String(init?.body)).yes).toBeUndefined();
    if (String(path).endsWith('/exclusion') || String(path).endsWith('/purge')) {
      expect(JSON.parse(String(init?.body)).yes).toBe(true);
      expect(new Headers(init?.headers).get('Accept')).toBe('application/x-ndjson');
    }
  }
});

it('checks sources on demand even when startup checks are disabled, without triggering activation', async () => {
  const apiClient = shell();
  apiClient.checkSource.mockImplementation(async id => remote(id === 'origin' ? 'a' : id));
  render(<App initialToken="token" apiClient={apiClient} />);
  await screen.findByText('Demo Plugin');
  await waitFor(() => expect(apiClient.checkSource).toHaveBeenCalledTimes(3));
  apiClient.checkSource.mockImplementation(async id => remote(id));
  fireEvent.click(screen.getByRole('button', { name: '检查更新' }));
  await screen.findByRole('dialog', { name: '更新与异常提醒' });
  expect(apiClient.checkSource.mock.calls.map(([id]) => id)).toContain('off');
  expect(apiClient.executeSourceMutation).not.toHaveBeenCalled();
});

it('commits the startup check switch via preview and discards late source checks', async () => {
  const api = shell();
  const pending = deferred<ReturnType<typeof remote>>();
  api.checkSource.mockImplementation(() => pending.promise);
  const getSources = vi.fn(async () => ({ ...receipt({ sources: [{ ...sources[0]!,
    configuration: { ...sources[0]!.configuration, autoCheck: !api.executeSourceMutation.mock.calls.length },
  }] }), commands: [] }));
  render(<App initialToken="token" apiClient={{ ...api, getSources }} />);
  await waitFor(() => expect(api.checkSource).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('button', { name: '插件源' }));
  fireEvent.click(await screen.findByRole('button', { name: '检查更新' }));
  await waitFor(() => expect(api.checkSource).toHaveBeenCalledTimes(2));
  fireEvent.click(screen.getByRole('switch', { name: /origin.*自动检查/ }));
  await waitFor(() => expect(api.executeSourceMutation).toHaveBeenCalledTimes(1));
  const request = { action: 'update', id: 'origin', autoCheck: false };
  expect(api.previewSourceMutation).toHaveBeenCalledWith(request, expect.any(AbortSignal));
  expect(api.executeSourceMutation).toHaveBeenCalledWith(expect.objectContaining(request),
    expect.any(AbortSignal), expect.any(Function));
  await waitFor(() => expect(api.checkSource.mock.calls.every(([, signal]) => signal?.aborted)).toBe(true));
  await act(async () => pending.resolve(remote('origin')));
  expect((await screen.findByRole('switch', { name: /origin.*自动检查/ })).getAttribute('aria-checked')).toBe('false');
  expect(screen.queryByText(/发现新版本/)).toBeNull();
  fireEvent.click(within(screen.getByRole('dialog')).getByText('关闭'));
  fireEvent.click(screen.getByRole('button', { name: '插件' }));
  expect(screen.queryByText('更新与异常提醒')).toBeNull();
});

it('hides old Agent, proxy and source data while the new project is loading', async () => {
  const api = shell();
  api.checkSource.mockImplementation(async () => remote('a'));
  const wait = deferred<void>();
  const getProxy = vi.fn(async () => {
    if (api.patchUiState.mock.calls.length) await wait.promise;
    return receipt({ schemaVersion: 1 as const, kind: 'aw-network-proxy' as const,
      global: { mode: 'custom' as const, proxy: { hasCredentials: false, url: 'http://before' } }, agents: {} });
  });
  render(<App initialToken="token" apiClient={{ ...api, getProxy,
    getTargets: async () => { if (api.patchUiState.mock.calls.length) await wait.promise; return api.getTargets(); },
    getSources: async () => { if (api.patchUiState.mock.calls.length) await wait.promise; return api.getSources(); },
  }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Agent' }));
  await screen.findByDisplayValue('http://before');
  expect(await screen.findByRole('switch', { name: 'Codex' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'demo', pressed: true }));
  await screen.findByRole('button', { name: 'demo', pressed: false });
  expect(screen.queryByRole('switch', { name: 'Codex' })).toBeNull();
  expect(screen.queryByDisplayValue('http://before')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '插件源' }));
  expect(screen.queryByText('origin')).toBeNull();
  await act(async () => wait.resolve());
  expect(await screen.findByText('origin')).toBeTruthy();
});

it('aborts the previous locale and ignores its late proxy response on the Agent page', async () => {
  const api = shell();
  api.checkSource.mockImplementation(async () => remote('a'));
  const first = deferred<void>();
  const getProxy = vi.fn(async (_signal?: AbortSignal) => {
    const before = !api.patchUiState.mock.calls.length;
    if (before) await first.promise;
    return receipt({ schemaVersion: 1 as const, kind: 'aw-network-proxy' as const,
      global: { mode: 'custom' as const, proxy: { hasCredentials: false, url: before ? 'http://old' : 'http://new' } }, agents: {} });
  });
  render(<App initialToken="token" apiClient={{ ...api, getProxy, patchUiState: async () => api.patchUiState({ activeProjectRoot: '/demo' }) }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Agent' }));
  await screen.findByRole('switch', { name: 'Codex' });
  fireEvent.click(screen.getByRole('button', { name: '切换为英文' }));
  await screen.findByDisplayValue('http://new');
  expect(getProxy.mock.calls[0]?.[0]?.aborted).toBe(true);
  await act(async () => first.resolve());
  expect(screen.queryByDisplayValue('http://old')).toBeNull();
  expect(screen.getByDisplayValue('http://new')).toBeTruthy();
});

it('waits for the startup preview and checks selection changes in the open dialog', async () => {
  const client = shell();
  client.checkSource.mockImplementation(async () => remote('a'));
  client.getPlugins.mockResolvedValue(overview(true));
  const first = deferred<ReturnType<typeof receipt<typeof safe>>>();
  const next = deferred<ReturnType<typeof receipt<typeof safe>>>();
  client.previewLifecycle.mockImplementation(() => first.promise);
  render(<App apiClient={client} initialToken="token" />);
  await waitFor(() => expect(client.previewLifecycle).toHaveBeenCalled());
  expect(screen.queryByRole('dialog')).toBeNull();
  await act(async () => first.resolve(receipt(safe)));
  const modal = within(await screen.findByRole('dialog', { name: '更新与异常提醒' }));
  expect(modal.getByRole('button', { name: /升级所选插件/ }).matches(':enabled')).toBe(true);
  client.previewLifecycle.mockImplementation(() => next.promise);
  const toggle = modal.getByRole('checkbox', { name: /Demo Plugin/ });
  fireEvent.click(toggle);
  fireEvent.click(toggle);
  expect(modal.getByRole('progressbar', { name: '正在检查…' })).toBeTruthy();
  expect(modal.getByRole('button', { name: '正在检查…' }).matches(':disabled')).toBe(true);
  await act(async () => next.resolve(receipt(safe)));
  expect(modal.getByRole('button', { name: /升级所选插件/ }).matches(':enabled')).toBe(true);
});

it('merges source changes, dependency upgrades and repairs without excluded or unsupported deliveries', async () => {
  const api = shell();
  const data = overview(false);
  const names = ['broken', 'excluded', 'unsupported', 'helper', 'blocked-child', 'repair-child'];
  const getSources: ApiClient['getSources'] = async () => ({
    ...receipt({ sources: [{ ...sources[0]!, catalogVersion: '1.0' }] }), commands: [],
  });
  const checkSource: ApiClient['checkSource'] = async sourceId => receipt({
    remote: [{ sourceId, checked: true, candidate: { snapshotDigest: 'new', catalogVersion: '1.0' } }],
  });
  const getPlugins: ApiClient['getPlugins'] = async () => ({
    list: receipt({ items: [...data.list.result.data.items, ...names.map(name => ({
      pluginId: 'origin/' + name, sourceId: 'origin', name, version: '3',
    }))] }),
    status: receipt({
      requirements: { state: 'valid', declarations: [{ scope: 'user', state: 'valid',
        roots: ['origin/demo', ...names.slice(0, 3).map(name => 'origin/' + name)] }] },
      inventory: [...data.status.result.data.inventory, ...(['damaged', 'excluded', 'unsupported'] as const).map((summary, i) => ({
        pluginId: 'origin/' + names[i], sourceId: 'origin', sourceState: 'ready', blockerCodes: [],
        targetResults: [{ pluginId: 'origin/' + names[i], target: 'codex' as const, requirementScope: 'user' as const, summary, blockerCodes: [] }],
      }))],
      dependencyInstallations: (['update-available', 'blocked', 'damaged'] as const).map((summary, i) => ({
        pluginId: 'origin/' + names[i + 3], requiredBy: ['origin/demo'], targetResults: [{
          physicalScope: 'user', target: 'codex', summary, installedVersion: '3', expectedVersion: '3',
          deliveryPath: null, blockerCodes: [],
        }],
      })),
    }),
  });
  render(<App apiClient={{ ...api, getPlugins, getSources, checkSource }} initialToken="token" />);
  const dialog = await screen.findByRole('dialog', { name: '更新与异常提醒' });
  const modal = within(dialog);
  expect(modal.getByText('origin')).toBeTruthy();
  expect(modal.getByText('Demo Plugin')).toBeTruthy();
  expect(modal.getByText('helper')).toBeTruthy();
  expect.soft(modal.queryByText('1.0 → 1.0')).toBeNull();
  expect.soft(modal.queryByText('v3 → v3')).toBeNull();
  expect.soft(modal.getByText('blocked-child').parentElement?.textContent).toContain('受阻');
  expect.soft(modal.getByText('repair-child').parentElement?.textContent).toContain('恢复受损文件');
  expect(modal.getByText('随主插件一并更新')).toBeTruthy();
  expect(modal.getByText('broken')).toBeTruthy();
  expect(modal.queryByText(/^(excluded|unsupported)$/)).toBeNull();
  fireEvent.click(modal.getByRole('button', { name: '稍后处理' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByRole('button', { name: '查看更新与异常' })).toBeTruthy();
});

it('groups progress on demand, collapses completed groups and refreshes after disconnect without replay', async () => {
  const hold = deferred<void>();
  let emit!: (progress: OperationProgressFrame) => void;
  const executeLifecycle = vi.fn<ApiClient['executeLifecycle']>(async (_, _signal, progress) => {
    emit = progress!;
    emit({ ...frame, status: 'pending', current: 0 });
    emit({ ...frame, pluginId: 'origin/helper', status: 'verifying', current: 0 });
    emit({ ...frame, current: 0 });
    await hold.promise;
    throw new ApiClientError(0, 'streamDisconnected');
  });
  const onRefresh = vi.fn(async () => {});
  render(<OperationProgressModal operation={{ kind: 'lifecycle', request: { action: 'sync' }, title: 'Sync', summary: 'Demo' }}
    pluginDisplayNames={undefined}
    locale="en" apiClient={{ ...shell(), executeLifecycle }} onClose={vi.fn()} onCompleted={vi.fn()} onRefresh={onRefresh} />);
  expect(await screen.findByText(/Updating origin\/demo.*Codex/)).toBeTruthy();
  expect(screen.getAllByRole('progressbar')).toHaveLength(1);
  const more = screen.getByRole('button', { name: /View detailed progress \(2 items\)/ });
  expect(more.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(more);
  expect(screen.getByRole('button', { name: /origin\/demo/, expanded: true })).toBeTruthy();
  expect(screen.getByRole('button', { name: /origin\/helper/, expanded: true })).toBeTruthy();
  act(() => emit({ ...frame, status: 'done', current: 1 }));
  expect(screen.getByText(/50%.*1 \/ 2 processed/)).toBeTruthy();
  expect(screen.getByRole('button', { name: /origin\/demo/, expanded: false })).toBeTruthy();
  act(() => emit({ ...frame, pluginId: 'origin/helper', status: 'skipped', reasonCode: 'configInvalid', current: 2 }));
  expect(screen.getByText(/1 skipped/)).toBeTruthy();
  expect(screen.getByText(/Invalid settings/)).toBeTruthy();
  await act(async () => hold.resolve());
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh & check status' }));
  expect(onRefresh).toHaveBeenCalledOnce();
  expect(executeLifecycle).toHaveBeenCalledOnce();
});

it('replaces the startup selection after partial execution and retries just the failed plugin and Agent', async () => {
  const api = shell();
  api.getPlugins.mockResolvedValue(overview(true));
  api.checkSource.mockImplementation(async () => remote('a'));
  const previewLifecycle = vi.fn<ApiClient['previewLifecycle']>(async () => receipt(safe));
  const executeLifecycle = vi.fn<ApiClient['executeLifecycle']>(async () => {
    const base = receipt({ nodeResults: [
      { pluginId: 'origin/demo', scope: 'user' as const, target: 'claude' as const, execution: 'applied' as const },
      { pluginId: 'origin/demo', scope: 'user' as const, target: 'codex' as const, execution: 'failed' as const },
    ] });
    return { ...base, result: { ...base.result, status: 'partial' as const } };
  });
  render(<App apiClient={{ ...api, previewLifecycle, executeLifecycle }} initialToken="token" />);
  fireEvent.click(await screen.findByRole('button', { name: /升级所选插件/ }));
  const retry = await screen.findByRole('button', { name: '重试失败目标' });
  expect(screen.getByText(/Demo Plugin · Codex · 全局/)).toBeTruthy();
  expect(screen.queryByText(/Demo Plugin · Claude Code · 全局/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /查看详情.*2/, expanded: false }));
  expect(screen.getByText(/Demo Plugin · Claude Code · 全局/)).toBeTruthy();
  fireEvent.click(retry);
  await waitFor(() => expect(previewLifecycle).toHaveBeenLastCalledWith(expect.objectContaining({
    plugins: ['origin/demo'], targets: ['codex'],
  }), expect.any(AbortSignal)));
  api.getPlugins.mockResolvedValue(overview(false));
  fireEvent.click(await screen.findByRole('button', { name: /升级所选插件/ }));
  await waitFor(() => expect(executeLifecycle).toHaveBeenCalledTimes(2));
  expect(executeLifecycle.mock.calls[1][0]).toMatchObject({ plugins: ['origin/demo'], targets: ['codex'] });
  await waitFor(() => expect(screen.queryByRole('checkbox', { name: /Demo Plugin/ })).toBeNull());
});

it('checks again when switching projects, keeps a deferred reminder and never replays a disconnected sync', async () => {
  const api = shell();
  api.checkSource.mockImplementation(async () => remote('a'));
  api.getPlugins.mockResolvedValue(overview(true));
  api.executeLifecycle.mockRejectedValue(new ApiClientError(0, 'streamDisconnected'));
  render(<App apiClient={api} initialToken="token" />);
  fireEvent.click(await screen.findByRole('button', { name: '稍后处理' }));
  fireEvent.click(screen.getByRole('button', { name: 'Agent' }));
  fireEvent.click(screen.getByRole('button', { name: '插件' }));
  expect(screen.getByRole('button', { name: '查看更新与异常' })).toBeTruthy();
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'demo', pressed: true }));
  fireEvent.click(await screen.findByRole('button', { name: /升级所选插件/ }));
  expect(await screen.findByText(/连接中断/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '刷新核对状态' }));
  expect(await screen.findByRole('button', { name: /升级所选插件/ })).toBeTruthy();
  expect(api.executeLifecycle).toHaveBeenCalledOnce();
  expect(api.checkSource).toHaveBeenCalledTimes(6);
});

it('does not reopen the startup attention dialog if dismissed right after commit before onPresent flushes', async () => {
  const api = shell();
  api.checkSource.mockImplementation(async () => remote('a'));
  api.getPlugins.mockResolvedValue(overview(true));
  const preview = deferred<ReturnType<typeof receipt<typeof safe>>>();
  api.previewLifecycle.mockImplementation(() => preview.promise);
  render(<App apiClient={api} initialToken="token" />);
  await waitFor(() => expect(api.previewLifecycle).toHaveBeenCalled());

  let clicked = false;
  const observer = new MutationObserver(() => {
    const later = Array.from(document.querySelectorAll('button')).find((b) => b.textContent === '稍后处理');
    if (later && !clicked) {
      clicked = true;
      observer.disconnect();
      later.click();
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  try {
    preview.resolve(receipt(safe));
    await waitFor(() => expect(clicked).toBe(true));
    expect(await screen.findByRole('button', { name: '查看更新与异常' })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  } finally {
    observer.disconnect();
  }
});

const displayCommand = 'pnpm add -g @lesliechan721/aw@1.2.0';
const globalInstall: CliInstallMethod = {
  kind: 'pnpm-global', upgradable: true, packageRoot: '/pnpm/node_modules/@lesliechan721/aw',
  globalRoot: '/pnpm/node_modules', displayCommand,
};
const available: CliUpdateCheckData = {
  schemaVersion: 1, currentVersion: '1.0.0', runningServerVersion: '1.0.0',
  requestedChannel: 'auto', effectiveChannel: 'latest', latestVersion: '1.2.0',
  updateAvailable: true, availableTags: { latest: '1.2.0' }, checkedAt: '2026-12-29T00:00:00Z',
  installMethod: globalInstall, preferences: { autoUpdate: false }, fromCache: false,
  restartRequired: false, upgradeState: { kind: 'none' },
};
const automatic = { ...available, preferences: { autoUpdate: true } };
const completed = { kind: 'restart-required', runningVersion: '1.0.0', installedVersion: '1.2.0',
  restartCapability: { supported: true } } as const;
const fixed = { ...completed, restartCapability: { supported: false, reason: 'fixedPort' } } as const;
const destination = { version: '1.2.0', url: 'http://127.0.0.1:4321/#token=new-session' };
const installed: CliUpdateApplyData = {
  upgradeState: completed,
  schemaVersion: 1, previousVersion: '1.0.0', targetVersion: '1.2.0', installedVersion: '1.2.0',
  effectiveChannel: 'latest', upgraded: true, dryRun: false, installMethod: globalInstall,
  restartRequired: true, confirmation: { required: true, provided: true, effects: [] },
};
const restart = '已升级至 v1.2.0，重启控制台生效';
const uncertain = 'CLI 升级结果未确认，请停止控制台后核对版本或按指引手动复装';

function cliShell(check = available, upgradeState: UiCliUpgradeState = { kind: 'none' }, version = '1.0.0') {
  const client = shell();
  client.checkSource.mockImplementation(async () => remote('a'));
  return {
    ...client,
    getBootstrap: async () => ({ ...snapshot('/demo'), cli: { version, capabilities: [], upgradeState } }),
    getCliUpdate: vi.fn<ApiClient['getCliUpdate']>(async () => receipt(check)),
    executeCliUpdate: vi.fn<ApiClient['executeCliUpdate']>(async () => receipt(installed)),
    updateCliUpdatePreferences: vi.fn<ApiClient['updateCliUpdatePreferences']>(async ({ autoUpdate }) =>
      receipt({ schemaVersion: 1 as const, autoUpdate, ...safe })),
    restartCliSession: vi.fn<ApiClient['restartCliSession']>(async () => destination),
    openSessionEvents: vi.fn<ApiClient['openSessionEvents']>(async () => new Response(new ReadableStream())),
    shutdownSession: vi.fn(async () => ({ accepted: true, waitingForWrite: false })),
  };
}

it.each([
  ['有新版本', 'update', { kind: 'none' }],
  ['需重启生效', 'warn', completed],
  ['未确认', 'warn', { kind: 'uncertain', targetVersion: '', runningVersion: '1.0.0' }],
  ['已是最新', null, { kind: 'none' }],
] as const)('keeps the sidebar version alone on the button and announces %s', async (status, tone, state) => {
  const version = state.kind === 'none' ? '0.4.12-beta.1' : state.runningVersion;
  const api = cliShell({ ...available, currentVersion: version, runningServerVersion: version,
    latestVersion: tone ? '1.2.0' : version, updateAvailable: tone === 'update', upgradeState: state,
    restartRequired: state.kind !== 'none' }, state, version);
  render(<App apiClient={api} initialToken="cli-sidebar" />);
  const sidebar = within(await screen.findByRole('complementary'));
  const label = 'CLI 版本 · v' + version + ' · ' + status;
  const button = await sidebar.findByRole('button', { name: label });
  expect(sidebar.getByText('AW')).toBeTruthy();
  const footer = button.closest('footer')!;
  const language = sidebar.getByRole('button', { name: '切换为英文' });
  expect(language.textContent).toBe('EN');
  expect(button.nextElementSibling).toBe(language);
  expect(footer.lastElementChild).toBe(sidebar.getByRole('button', { name: '退出控制台' }));
  expect(button.title).toBe(label);
  expect(button.textContent).toBe('v' + version);
  expect(button.querySelector('strong')).toBeNull();
  const dot = button.querySelector('.status-dot');
  if (tone) {
    expect(dot?.classList.contains('status-dot-' + tone)).toBe(true);
    expect(dot?.getAttribute('aria-hidden')).toBe('true');
  } else expect(dot).toBeNull();
  fireEvent.click(button);
  expect(await screen.findByRole('dialog', { name: 'CLI 版本与升级' })).toBeTruthy();
});

async function openVersion() {
  const sidebar = within(await screen.findByRole('complementary'));
  fireEvent.click(sidebar.getByRole('button', { name: /v1\.0\.0/ }));
  return within(await screen.findByRole('dialog', { name: 'CLI 版本与升级' }));
}

it('dismisses only the CLI banner and saves auto updates without installing on toggle or recheck', async () => {
  const api = cliShell();
  api.getCliUpdate.mockResolvedValueOnce(receipt(available)).mockResolvedValue(receipt(automatic));
  render(<App apiClient={api} initialToken="cli-toggle" />);
  await screen.findByRole('complementary');
  const main = within(screen.getByRole('main'));
  expect(await main.findByText(/CLI 新版本 v1.2.0 可用/)).toBeTruthy();
  fireEvent.click(main.getByRole('button', { name: '关闭升级提醒' }));
  const dialog = await openVersion();
  expect(dialog.getByText('v1.0.0')).toBeTruthy();
  expect(dialog.getByText('v1.2.0')).toBeTruthy();
  expect(dialog.getByText(/pnpm 全局安装/)).toBeTruthy();
  fireEvent.click(dialog.getByRole('switch', { name: '自动升级', checked: false }));
  await dialog.findByRole('switch', { checked: true });
  expect(api.updateCliUpdatePreferences.mock.calls[0][0]).toEqual({ autoUpdate: true });
  await act(async () => fireEvent.click(dialog.getByRole('button', { name: '重新检查' })));
  fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
  expect(api.getCliUpdate).toHaveBeenCalledTimes(2);
  expect(main.queryByText(/CLI 新版本/)).toBeNull();
  expect(api.executeCliUpdate).not.toHaveBeenCalled();
});

it('keeps offline preferences available and only shows localized check diagnostics', async () => {
  const api = cliShell();
  const offline = receipt({ ...automatic, availableTags: {}, latestVersion: null, updateAvailable: false, checkedAt: null });
  api.getCliUpdate.mockResolvedValueOnce({ exitCode: 1, result: { ...offline.result, status: 'failed',
    diagnostics: [{ code: 'cliUpdateRegistryUnavailable', severity: 'error', message: 'raw secret' }] } });
  render(<App apiClient={api} initialToken="cli-offline" />);
  const dialog = await openVersion();
  expect(await dialog.findByText(/无法检查 CLI 更新/)).toBeTruthy();
  expect(dialog.queryByText(/raw secret/)).toBeNull();
  fireEvent.click(dialog.getByRole('switch', { name: '自动升级', checked: true }));
  await dialog.findByRole('switch', { checked: false });
  expect(api.updateCliUpdatePreferences.mock.calls[0][0]).toEqual({ autoUpdate: false });
  fireEvent.click(dialog.getByRole('button', { name: '重新检查' }));
  await dialog.findByRole('button', { name: '立即升级' });
  expect(api.executeCliUpdate).not.toHaveBeenCalled();
});

it('streams CLI progress in one non-dismissible dialog, then switches to the new console', async () => {
  const api = cliShell();
  const onNavigate = vi.fn();
  const handoff = deferred<typeof destination>();
  api.restartCliSession.mockReturnValue(handoff.promise);
  const done = deferred<void>();
  let emit!: (row: OperationProgressFrame) => void;
  const step: OperationProgressFrame = { protocol: 'aw.progress.v1', operationId: 'upgrade',
    operationKind: 'cli-update', event: 'progress', stage: 'preflight', status: 'running' };
  api.executeCliUpdate.mockImplementation(async (_, _signal, progress) => {
    emit = progress!;
    emit(step);
    await done.promise;
    return receipt(installed);
  });
  render(<App apiClient={api} initialToken="cli-manual" onNavigate={onNavigate} />);
  fireEvent.click(await screen.findByRole('button', { name: '查看升级' }));
  const dialog = within(screen.getByRole('dialog', { name: 'CLI 版本与升级' }));
  fireEvent.click(dialog.getByRole('button', { name: '立即升级' }));
  expect(api.executeCliUpdate.mock.calls[0][0]).toEqual({ trigger: 'manual' });
  expect(dialog.getByRole('button', { name: '关闭' }).matches(':disabled')).toBe(true);
  expect(dialog.getByText('检查环境')).toBeTruthy();
  act(() => { emit({ ...step, status: 'done' }); emit({ ...step, stage: 'install' }); });
  expect(dialog.getByRole('progressbar')).toBeTruthy();
  expect(dialog.getByText('安装 CLI 更新')).toBeTruthy();
  act(() => { emit({ ...step, stage: 'install', status: 'done' }); emit({ ...step, stage: 'verify', status: 'done' }); });
  expect(dialog.getByText('正在核对结果…')).toBeTruthy();
  await act(async () => done.resolve());
  expect(api.restartCliSession).toHaveBeenCalledOnce();
  expect(dialog.getByText('正在重启并切换至新版…')).toBeTruthy();
  expect(dialog.getByRole('button', { name: '关闭' }).matches(':disabled')).toBe(true);
  expect(dialog.queryByRole('button', { name: '停止当前控制台' })).toBeNull();
  expect(onNavigate).not.toHaveBeenCalled();
  expect(api.openSessionEvents.mock.calls[0][0]?.aborted).toBe(false);
  await act(async () => handoff.resolve(destination));
  expect(onNavigate).toHaveBeenCalledExactlyOnceWith(`http://${location.hostname}:4321/#token=new-session&restarted=1.2.0`);
  expect(api.openSessionEvents.mock.calls[0][0]?.aborted).toBe(true);
  expect(api.shutdownSession).not.toHaveBeenCalled();
});

async function expectRecoveryCopy(dialog: ReturnType<typeof within>) {
  const writeText = vi.fn().mockResolvedValue(undefined);
  const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  try {
    await act(async () => fireEvent.click(dialog.getByRole('button', { name: '复制命令' })));
    expect(writeText).toHaveBeenCalledWith(displayCommand);
  } finally {
    if (original) Object.defineProperty(navigator, 'clipboard', original);
    else Reflect.deleteProperty(navigator, 'clipboard');
  }
}

it.each([
  { kind: 'ephemeral', reason: 'npxOrDlxCache', displayCommand },
  { kind: 'unsupported', reason: 'prefixMismatch', displayCommand },
  { kind: 'dev-workspace', reason: 'workspaceCheckout', displayCommand: null },
] as const)('guides $kind users without running the installer', async method => {
  const api = cliShell({ ...automatic, installMethod: { ...method, packageRoot: '/demo', upgradable: false } });
  render(<App apiClient={api} initialToken="cli-degraded" />);
  const dialog = await openVersion();
  expect(dialog.queryByRole('button', { name: '立即升级' })).toBeNull();
  if (method.kind === 'dev-workspace') {
    expect(dialog.getByText(/pnpm build/)).toBeTruthy();
    expect(dialog.queryByRole('button', { name: '复制命令' })).toBeNull();
  } else {
    expect(dialog.getByText(displayCommand)).toBeTruthy();
    await expectRecoveryCopy(dialog);
  }
  expect(api.executeCliUpdate).not.toHaveBeenCalled();
});

it('reports an uncertain install with the actual recovery command and never declares success', async () => {
  const api = cliShell();
  const command = 'pnpm add -g @lesliechan721/aw@1.2.1';
  const partial = receipt({ ...installed,
    upgradeState: { kind: 'uncertain' as const, runningVersion: '1.0.0', targetVersion: '1.2.1' },
    targetVersion: '1.2.1', upgraded: false, installedVersion: null,
    restartRequired: false, installMethod: { ...globalInstall, displayCommand: command } });
  api.executeCliUpdate.mockResolvedValue({ exitCode: 4, result: { ...partial.result, status: 'partial' } });
  render(<App apiClient={api} initialToken="cli-partial" />);
  const dialog = await openVersion();
  fireEvent.click(await dialog.findByRole('button', { name: '立即升级' }));
  await dialog.findByText(uncertain);
  expect(api.restartCliSession).not.toHaveBeenCalled();
  expect(dialog.getByText(command)).toBeTruthy();
  expect(dialog.queryByText(/已升级至/)).toBeNull();
  expect(dialog.getByRole('button', { name: '停止当前控制台' })).toBeTruthy();
});

it('rechecks a disconnected update without replaying the write', async () => {
  const api = cliShell();
  api.executeCliUpdate.mockRejectedValue(new ApiClientError(0, 'streamDisconnected'));
  render(<App apiClient={api} initialToken="cli-stream" />);
  const dialog = await openVersion();
  fireEvent.click(await dialog.findByRole('button', { name: '立即升级' }));
  await dialog.findByText(/连接中断，未收到最终结果/);
  expect(dialog.queryByRole('button', { name: '立即升级' })).toBeNull();
  api.getCliUpdate.mockResolvedValue(receipt({ ...available, upgradeState: completed, restartRequired: true,
    updateAvailable: false, currentVersion: '1.2.0', latestVersion: null }));
  fireEvent.click(dialog.getByRole('button', { name: '刷新核对状态' }));
  await dialog.findByText(restart);
  expect(api.restartCliSession).not.toHaveBeenCalled();
  expect(dialog.getByRole('button', { name: '立即重启并刷新' })).toBeTruthy();
  expect(api.executeCliUpdate).toHaveBeenCalledOnce();
});

it.each([fixed, { kind: 'uncertain', targetVersion: '', runningVersion: '1.0.0' }] as const)(
  'recovers $kind from bootstrap even when checking fails after reload', async state => {
    const api = cliShell(automatic, state);
    api.getCliUpdate.mockRejectedValue(new Error('offline'));
    render(<App apiClient={api} initialToken="cli-refresh" />);
    const message = state.kind === 'uncertain' ? uncertain : /--port/;
    expect(await screen.findByText(message)).toBeTruthy();
    const dialog = await openVersion();
    expect(dialog.getByText(message)).toBeTruthy();
    expect(dialog.queryByText('v')).toBeNull();
    expect(dialog.queryByRole('button', { name: '立即升级' })).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: '停止当前控制台' }));
    await waitFor(() => expect(api.shutdownSession).toHaveBeenCalledOnce());
    expect(api.executeCliUpdate).not.toHaveBeenCalled();
  },
);

it('attempts an idle automatic update once and returns to a reminder on conflict', async () => {
  const api = cliShell(automatic);
  api.executeCliUpdate.mockRejectedValue(new ApiClientError(409, 'writeInProgress'));
  const first = render(<App apiClient={api} initialToken="cli-auto" />);
  await waitFor(() => expect(api.executeCliUpdate).toHaveBeenCalledOnce());
  expect(api.executeCliUpdate.mock.calls[0][0]).toEqual({ trigger: 'auto' });
  await screen.findByRole('button', { name: '查看升级' });
  expect(screen.queryByRole('dialog')).toBeNull();
  first.unmount();
  render(<App apiClient={api} initialToken="cli-auto" />);
  await screen.findByRole('button', { name: '查看升级' });
  await waitFor(() => expect(api.checkSource).toHaveBeenCalledTimes(6));
  expect(api.executeCliUpdate).toHaveBeenCalledOnce();
});

it.each(['startup', 'cli', 'add-project'])('checks the live %s dialog before dispatching automatic updates', async modal => {
  const api = cliShell(automatic);
  const check = deferred<void>();
  api.getCliUpdate.mockImplementation(async () => { await check.promise; return receipt(automatic); });
  if (modal === 'startup') api.getPlugins.mockResolvedValue(overview(true));
  render(<App apiClient={api} initialToken={'cli-block-' + modal} />);
  if (modal === 'cli') await openVersion();
  if (modal === 'add-project') fireEvent.click(await screen.findByRole('button', { name: '添加项目' }));
  const dialog = within(await screen.findByRole('dialog'));
  await act(async () => check.resolve());
  expect(api.executeCliUpdate).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: modal === 'startup' ? '稍后处理' : '关闭' }));
  await screen.findByRole('button', { name: '查看升级' });
  expect(api.executeCliUpdate).not.toHaveBeenCalled();
});

async function editDraft(api: ReturnType<typeof cliShell>, onNavigate = vi.fn()) {
  const apiClient: ApiClient = {
    ...api,
    getPluginDetail: async () => ({
      show: receipt({ ...overview(false).list.result.data.items[0], config: { available: true } }),
      status: overview(false).status, commands: [],
    }),
    getPluginConfig: async () => ({
      schema: receipt({ fields: { endpoint: { type: 'string', title: 'Endpoint' } } }),
      get: receipt({ fields: [{ key: 'endpoint', valueState: 'configured', effectiveValue: 'old',
        sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true }] }),
    }),
  };
  render(<App apiClient={apiClient} initialToken="cli-draft" onNavigate={onNavigate} />);
  fireEvent.click(await screen.findByText('Demo Plugin'));
  fireEvent.click(await screen.findByRole('tab', { name: '配置' }));
  fireEvent.change(await screen.findByLabelText('Endpoint'), { target: { value: 'draft' } });
}

it('protects a dirty config from automatic installation and from stopping after an external upgrade', async () => {
  const api = cliShell();
  const check = deferred<void>();
  api.getCliUpdate.mockImplementationOnce(async () => { await check.promise; return receipt(automatic); });
  await editDraft(api);
  await act(async () => check.resolve());
  expect(api.executeCliUpdate).not.toHaveBeenCalled();
  const dialog = await openVersion();
  api.getCliUpdate.mockResolvedValue(receipt({ ...automatic, currentVersion: '1.2.0', updateAvailable: false,
    latestVersion: null, restartRequired: true, upgradeState: fixed }));
  fireEvent.click(dialog.getByRole('button', { name: '重新检查' }));
  fireEvent.click(await dialog.findByRole('button', { name: '停止当前控制台' }));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  const quit = within(screen.getByRole('dialog', { name: '退出本地控制台？' }));
  expect(quit.getByRole('alert').textContent).toContain('未保存');
  expect(api.shutdownSession).not.toHaveBeenCalled();
  fireEvent.click(quit.getByRole('button', { name: '取消' }));
  expect(screen.getByDisplayValue('draft')).toBeTruthy();
  fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '停止当前控制台' }));
  fireEvent.click(await screen.findByRole('button', { name: '确认退出' }));
  await waitFor(() => expect(api.shutdownSession).toHaveBeenCalledOnce());
});

it.each([401, 403, 503])('drains one presence stream, backs off on disconnect and stops on %i', async status => {
  vi.useFakeTimers();
  try {
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start(controller) { stream = controller; } });
    const openSessionEvents = vi.fn<ApiClient['openSessionEvents']>()
      .mockResolvedValueOnce(new Response(body))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockRejectedValue(new ApiClientError(status, 'unavailable'));
    const api = { ...cliShell(), openSessionEvents };
    await act(async () => { render(<App apiClient={api} initialToken="presence" />); });
    expect(openSessionEvents).toHaveBeenCalledOnce();
    stream.enqueue(new TextEncoder().encode(': connected\n\n'));
    await vi.advanceTimersByTimeAsync(5000);
    expect(stream.desiredSize).toBe(1);
    expect(openSessionEvents).toHaveBeenCalledOnce();
    stream.close();
    let attempts = 1;
    for (const delay of [500, 1000, 2000, 4000]) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(openSessionEvents).toHaveBeenCalledTimes(attempts);
      await vi.advanceTimersByTimeAsync(1);
      expect(openSessionEvents).toHaveBeenCalledTimes(++attempts);
    }
    await vi.advanceTimersByTimeAsync(20_000);
    expect(openSessionEvents).toHaveBeenCalledTimes(5);
  } finally {
    vi.useRealTimers();
  }
});

it('quits from the sidebar in one confirmation including the draft warning and ends presence', async () => {
  const api = cliShell();
  await editDraft(api);
  fireEvent.click(screen.getByRole('button', { name: '退出控制台' }));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  const quit = within(screen.getByRole('dialog', { name: '退出本地控制台？' }));
  expect(quit.getByRole('alert').textContent).toContain('未保存');
  expect(api.shutdownSession).not.toHaveBeenCalled();
  fireEvent.click(quit.getByRole('button', { name: '确认退出' }));
  expect(api.shutdownSession).toHaveBeenCalledOnce();
  expect(api.openSessionEvents.mock.calls[0][0]?.aborted).toBe(true);
  await screen.findByText('AW 本地控制台已退出');
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('waits for a single discard confirmation before switching a dirty page after install', async () => {
  const api = cliShell();
  const navigate = vi.fn();
  await editDraft(api, navigate);
  const dialog = await openVersion();
  fireEvent.click(dialog.getByRole('button', { name: '立即升级' }));
  fireEvent.click(await dialog.findByRole('button', { name: '立即重启并刷新' }));
  expect(screen.getAllByRole('dialog')).toHaveLength(1);
  expect(api.restartCliSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '留在此页' }));
  expect(screen.getByDisplayValue('draft')).toBeTruthy();
  fireEvent.click(within(screen.getByRole('main')).getByRole('button', { name: '立即重启并刷新' }));
  expect(api.restartCliSession).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '放弃修改并继续' }));
  await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(api.restartCliSession).toHaveBeenCalledOnce();
});

it('restarts after an idle automatic install but never on an external update until requested', async () => {
  const api = cliShell(automatic);
  const navigate = vi.fn();
  const view = render(<App apiClient={api} initialToken="cli-auto" onNavigate={navigate} />);
  await waitFor(() => expect(navigate).toHaveBeenCalledOnce());
  expect(api.executeCliUpdate.mock.calls[0][0]).toEqual({ trigger: 'auto' });
  expect(api.restartCliSession).toHaveBeenCalledOnce();
  view.unmount();
  const external = cliShell({ ...automatic, currentVersion: '1.2.0', restartRequired: true,
    updateAvailable: false, latestVersion: null, upgradeState: completed });
  render(<App apiClient={external} initialToken="external" onNavigate={navigate} />);
  const restartButton = await screen.findByRole('button', { name: '立即重启并刷新' });
  expect(external.restartCliSession).not.toHaveBeenCalled();
  fireEvent.click(restartButton);
  await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2));
  expect(external.executeCliUpdate).not.toHaveBeenCalled();
  expect(external.restartCliSession).toHaveBeenCalledOnce();
});

it.each(['fixedPort', 'unsupportedInstall'] as const)('keeps the console online for %s', async reason => {
  const unsupported = reason === 'unsupportedInstall';
  const upgradeState = { ...completed, restartCapability: { supported: false, reason } } as const;
  const api = cliShell(unsupported ? { ...available, updateAvailable: false, restartRequired: true, upgradeState,
    currentVersion: '1.2.0', latestVersion: null, installMethod: {
      kind: 'dev-workspace', reason: 'workspaceCheckout', upgradable: false, packageRoot: '/demo', displayCommand: null,
    } } : available);
  api.executeCliUpdate.mockResolvedValue(receipt({ ...installed, upgradeState }));
  render(<App apiClient={api} initialToken="unsupported" />);
  const dialog = await openVersion();
  if (!unsupported) fireEvent.click(await dialog.findByRole('button', { name: '立即升级' }));
  const message = unsupported ? /安装方式不支持/ : /--port/;
  await dialog.findByText(message);
  expect(within(screen.getByRole('main')).getByText(message)).toBeTruthy();
  expect(api.restartCliSession).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole('button', { name: '停止当前控制台' }));
  await screen.findByText('AW 本地控制台已退出');
  expect(api.shutdownSession).toHaveBeenCalledOnce();
});

it.each([
  ['entryUnavailable', /找不到新版 CLI/], ['startFailed', /新版 CLI 启动失败/],
  ['startTimeout', /新版 CLI 启动超时/], ['versionMismatch', /版本与预期不符/],
] as const)('keeps recovery available after %s and after reload', async (reasonCode, message) => {
  const api = cliShell();
  api.restartCliSession.mockRejectedValue(new ApiClientError(502, 'cliRestartFailed', reasonCode));
  const view = render(<App apiClient={api} initialToken="failure" />);
  const dialog = await openVersion();
  fireEvent.click(await dialog.findByRole('button', { name: '立即升级' }));
  await dialog.findByText(message);
  expect(dialog.getByText(displayCommand)).toBeTruthy();
  expect(api.openSessionEvents.mock.calls[0][0]?.aborted).toBe(false);
  expect(api.shutdownSession).not.toHaveBeenCalled();
  view.unmount();
  const state = { kind: 'restart-failed', runningVersion: '1.0.0', installedVersion: '1.2.0', reasonCode } as const;
  const recovered = cliShell({ ...available, currentVersion: '1.2.0', updateAvailable: false,
    latestVersion: null, restartRequired: true, upgradeState: state }, state);
  render(<App apiClient={recovered} initialToken="failure" />);
  await screen.findByText(message);
  const refreshed = await openVersion();
  expect(refreshed.getByText(message)).toBeTruthy();
  expect(refreshed.getByRole('button', { name: '停止当前控制台' })).toBeTruthy();
  expect(recovered.restartCliSession).not.toHaveBeenCalled();
  await expectRecoveryCopy(refreshed);
});

it.each(['invalid-url', 'network'])('never navigates on restart error %s', async failure => {
  const api = cliShell();
  if (failure === 'invalid-url') api.restartCliSession.mockResolvedValue({ ...destination, url: 'http://example.org/#token=abc' });
  else api.restartCliSession.mockRejectedValue(new TypeError('offline'));
  const navigate = vi.fn();
  render(<App apiClient={api} initialToken="failure" onNavigate={navigate} />);
  const dialog = await openVersion();
  fireEvent.click(await dialog.findByRole('button', { name: '立即升级' }));
  await dialog.findByText(displayCommand);
  expect(dialog.getByRole('button', { name: '停止当前控制台' })).toBeTruthy();
  expect(navigate).not.toHaveBeenCalled();
});

it.each(['zh-CN', 'en'] as const)('consumes the matching restart toast once in %s', async locale => {
  const client = cliShell();
  const data = await client.getBootstrap();
  const api = { ...client, getBootstrap: async () => ({ ...data, uiState: { ...data.uiState, locale } }) };
  const toast = locale === 'en' ? 'Updated and restarted to v1.0.0' : '已更新并重启至 v1.0.0';
  history.replaceState(null, '', '/#token=handoff&restarted=1.0.0');
  const view = render(<App apiClient={api} />);
  expect(location.hash).toBe('');
  await screen.findByText(toast);
  expect(screen.getByRole('button', { name: locale === 'en' ? 'Quit console' : '退出控制台' })).toBeTruthy();
  view.unmount();
  for (const hash of ['', '#token=handoff&restarted=2.0.0']) {
    history.replaceState(null, '', '/' + hash);
    const next = render(<App apiClient={api} />);
    await screen.findByRole('complementary');
    expect(location.hash).toBe('');
    expect(screen.queryByText(/已更新并重启至|Updated and restarted to/)).toBeNull();
    next.unmount();
  }
});

it('retains the restart toast across a discarded StrictMode render and dismisses it once', async () => {
  const api = cliShell();
  const gate = deferred<void>();
  let ready = false;
  function Suspend() {
    if (!ready) throw gate.promise;
    return null;
  }
  const toast = '已更新并重启至 v1.0.0';
  history.replaceState(null, '', '/#token=handoff&restarted=1.0.0');
  vi.useFakeTimers();
  try {
    const view = render(<Suspense fallback={null}><App apiClient={api} /><Suspend /></Suspense>);
    expect(location.hash).toBe('');
    await act(async () => { ready = true; gate.resolve(); });
    expect(screen.getByText(toast)).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2800); });
    expect(screen.queryByText(toast)).toBeNull();
    view.unmount();
    await act(async () => { render(<App apiClient={api} />); });
    expect(screen.getByRole('complementary')).toBeTruthy();
    expect(screen.queryByText(toast)).toBeNull();
  } finally { vi.useRealTimers(); }
});

it('drops a pending restart notification when the session token is cleared before bootstrap', async () => {
  const api = cliShell();
  const bootstrap = deferred<Awaited<ReturnType<typeof api.getBootstrap>>>();
  history.replaceState(null, '', '/#token=handoff&restarted=1.0.0');
  render(<App apiClient={{ ...api, getBootstrap: () => bootstrap.promise }} />);
  clearSessionToken();
  await act(async () => { bootstrap.resolve(await api.getBootstrap()); });
  expect(screen.getByRole('complementary')).toBeTruthy();
  expect(screen.queryByText('已更新并重启至 v1.0.0')).toBeNull();
});

it('shows the restart confirmation even when the new console opens onboarding', async () => {
  const client = cliShell();
  const data = await client.getBootstrap();
  const api = {
    ...client,
    getBootstrap: async () => ({ ...data, uiState: { ...data.uiState, onboardingDismissed: false } }),
    getTargets: async () => receipt({ availability: [] }),
  };
  history.replaceState(null, '', '/#token=handoff&restarted=1.0.0');
  render(<App apiClient={api} />);
  await screen.findByText('选择你要使用的 Agent');
  expect(screen.getByText('已更新并重启至 v1.0.0')).toBeTruthy();
});

it('suppresses transient commandAborted errors from startup reads interrupted by a CLI upgrade', async () => {
  let rejectTargets!: (error: unknown) => void;
  let rejectSources!: (error: unknown) => void;
  const targetsPromise = new Promise<Awaited<ReturnType<ApiClient['getTargets']>>>((_resolve, reject) => { rejectTargets = reject; });
  const sourcesPromise = new Promise<Awaited<ReturnType<ApiClient['getSources']>>>((_resolve, reject) => { rejectSources = reject; });
  const base = cliShell();
  const api = {
    ...base,
    getTargets: vi.fn<ApiClient['getTargets']>(() => targetsPromise),
    getSources: vi.fn<ApiClient['getSources']>(() => sourcesPromise),
  };
  api.executeCliUpdate.mockImplementation(async () => {
    rejectTargets(new ApiClientError(503, 'commandAborted'));
    rejectSources(new ApiClientError(503, 'commandAborted'));
    return receipt({ ...installed, upgradeState: fixed });
  });
  render(<App apiClient={api} initialToken="cli-abort-suppress" />);
  const dialog = await openVersion();
  fireEvent.click(await dialog.findByRole('button', { name: '立即升级' }));
  await dialog.findByText(/固定端口/);
  fireEvent.click(dialog.getByRole('button', { name: '关闭' }));
  expect(within(screen.getByRole('main')).getByText(/固定端口/)).toBeTruthy();
  expect(screen.queryByText(/Agent 管理 · 操作失败/)).toBeNull();
  expect(screen.queryByText(/插件源 · 操作失败/)).toBeNull();
});

it('retries startup reads aborted by a failed CLI upgrade once the console returns to idle', async () => {
  let rejectTargets!: (error: unknown) => void;
  const targetsPromise = new Promise<Awaited<ReturnType<ApiClient['getTargets']>>>((_resolve, reject) => { rejectTargets = reject; });
  const base = cliShell();
  const getTargets = vi.fn<ApiClient['getTargets']>()
    .mockImplementationOnce(() => targetsPromise)
    .mockResolvedValue(receipt({ availability: [] }));
  const api = { ...base, getTargets };
  api.executeCliUpdate.mockImplementation(async () => {
    rejectTargets(new ApiClientError(503, 'commandAborted'));
    return {
      exitCode: 1,
      result: {
        ...receipt({ ...installed, upgraded: false, installedVersion: null, upgradeState: { kind: 'none' as const } }).result,
        status: 'failed' as const,
        diagnostics: [{ code: 'cliUpdateFailed', severity: 'error' as const, message: 'failed' }],
      },
    };
  });
  render(<App apiClient={api} initialToken="cli-abort-retry" />);
  const dialog = await openVersion();
  fireEvent.click(await dialog.findByRole('button', { name: '立即升级' }));
  await dialog.findByText(/CLI 升级未完成/);
  await waitFor(() => expect(getTargets).toHaveBeenCalledTimes(2));
  expect(screen.queryByText(/Agent 管理 · 操作失败/)).toBeNull();
});
