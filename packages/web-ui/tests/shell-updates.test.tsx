import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { App } from '../src/App.tsx';
import { ApiClientError, createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { AddProjectModal } from '../src/features/projects/AddProjectModal.tsx';
import { OperationProgressModal } from '../src/features/lifecycle/OperationProgressModal.tsx';
import type { OperationProgressFrame } from '../src/types.ts';

afterEach(cleanup);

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
  projects: [project], activeProjectRoot, cwd: '/demo', cli: { version: '1', capabilities: [] },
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
  expect(screen.queryByText('发现可用更新')).toBeNull();
});

it.each([true, false])('defers then activates and rechecks in one dialog, available upgrades = %s', async (upgrade) => {
  const apiClient = shell();
  const hold = deferred<void>();
  apiClient.checkSource.mockImplementation(async id => { await hold.promise; return remote(id); });
  render(<App initialToken="token" apiClient={apiClient}/>);
  await waitFor(() => expect(apiClient.checkSource).toHaveBeenCalledTimes(2));
  await act(async () => hold.resolve());
  await screen.findByRole('dialog', { name: '发现可用更新' });
  expect(apiClient.executeSourceMutation).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '稍后提醒' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '查看更新' }));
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
  expect(screen.queryByRole('button', { name: '查看更新' })).toBeNull();
});

it('uses native folder selection, keeps a cancelled value, reports conflicts and falls back without a desktop', async () => {
  const pickDirectory = vi.fn()
    .mockResolvedValueOnce({ status: 'selected', path: '/demo', isRepository: true })
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockRejectedValueOnce(new ApiClientError(409, 'pickerInProgress'))
    .mockResolvedValueOnce({ status: 'unavailable', reason: 'noDesktopDialogTool' });
  const listFs = vi.fn(async () => ({ parentPath: '/', directories: ['sub'], isRepository: true }));
  const apiClient = { ...shell(), pickDirectory, listFs };
  render(<AddProjectModal open initialDir="/" locale="zh-CN" apiClient={apiClient} onClose={vi.fn()} onProjectAdded={vi.fn()} />);
  const choose = screen.getByRole('button', { name: '选择文件夹…' });
  fireEvent.click(choose);
  await screen.findByDisplayValue('/demo');
  await act(async () => { fireEvent.click(choose); });
  expect(screen.getByDisplayValue('/demo')).toBeTruthy();
  expect(listFs).not.toHaveBeenCalled();
  fireEvent.click(choose);
  await screen.findByText(/已有.*选择/);
  fireEvent.click(choose);
  const sub = await screen.findByRole('button', { name: 'sub' });
  expect(sub).toBeTruthy();
  expect(screen.getByRole('textbox')).toBeTruthy();

  // Native selection after browsing must invalidate the previous directory listing.
  pickDirectory.mockResolvedValueOnce({ status: 'selected', path: '/other', isRepository: false });
  fireEvent.click(choose);
  const path = await screen.findByDisplayValue('/other');
  fireEvent.change(path, { target: { value: '/edited' } });
  expect(screen.queryByRole('button', { name: 'sub' })).toBeNull();
  expect(screen.queryByRole('button', { name: '选择当前文件夹' })).toBeNull();
  fireEvent.change(path, { target: { value: '' } });
  expect(screen.getByRole('textbox')).toBe(path);
});

it.each(['L0', 'L1', 'L2'] as const)('runs %s with translated preflight and live Agent progress', async level => {
  const effects = level === 'L1' ? [{ code: 'changeHostPermissions', message: 'raw message', impact: 'selected-scope' as const }] : [];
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
  }} locale="zh-CN" apiClient={apiClient} onClose={vi.fn()} onRetryTargets={vi.fn()} onCompleted={vi.fn()}/>);
  const dialog = screen.getByRole('dialog');
  if (level !== 'L0') {
    const button = await screen.findByRole('button', { name: '确认执行' });
    expect(executeLifecycle).not.toHaveBeenCalled();
    if (level === 'L1') {
      expect(screen.getByText('自定义内容')).toBeTruthy();
      expect(screen.getByText('额外影响提示')).toBeTruthy();
      expect(screen.getByText(/更改 Agent 命令权限/)).toBeTruthy();
      expect(screen.getByText(/raw message/).closest('details')?.open).toBe(false);
    }
    fireEvent.click(button);
  }
  expect(await screen.findByRole('progressbar', { name: /origin\/demo.*Codex/ })).toBeTruthy();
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
  const dialog = await screen.findByRole('dialog', { name: '发现可用更新' });
  const plugin = await screen.findByRole('checkbox', { name: /Demo Plugin/ });
  fireEvent.click(plugin);
  expect((await screen.findByRole('button', { name: /升级所选插件/ }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(plugin);
  fireEvent.click(await screen.findByRole('button', { name: /升级所选插件/ }));
  expect(await screen.findByRole('progressbar', { name: /origin\/demo.*Codex/ })).toBeTruthy();
  expect(apiClient.executeSourceMutation).not.toHaveBeenCalled();
  expect(execute.mock.calls[0]?.[0]).toEqual({ action: 'sync', context: 'project', projectRoot: '/demo', plugins: ['origin/demo'] });
  apiClient.getPlugins.mockResolvedValue(overview(false));
  await act(async () => hold.resolve());
  expect(await screen.findByRole('dialog', { name: '更新完成' })).toBe(dialog);
  fireEvent.click(within(dialog).getByText('关闭'));
  expect(screen.queryByRole('button', { name: '查看更新' })).toBeNull();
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
  await screen.findByRole('dialog', { name: '发现可用更新' });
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
  expect(api.checkSource.mock.calls.every(([, signal]) => signal?.aborted)).toBe(true);
  await act(async () => pending.resolve(remote('origin')));
  expect((await screen.findByRole('switch', { name: /origin.*自动检查/ })).getAttribute('aria-checked')).toBe('false');
  expect(screen.queryByText(/发现新版本/)).toBeNull();
  fireEvent.click(within(screen.getByRole('dialog')).getByText('关闭'));
  fireEvent.click(screen.getByRole('button', { name: '插件' }));
  expect(screen.queryByText('发现可用更新')).toBeNull();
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
