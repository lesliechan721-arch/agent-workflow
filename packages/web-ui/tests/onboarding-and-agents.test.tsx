import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { AgentsView } from '../src/features/agents/AgentsView.tsx';
import { OnboardingFlow } from '../src/features/onboarding/OnboardingFlow.tsx';
import type { NetworkProxyView, TargetAvailabilityEntry } from '../src/types.ts';

const SAMPLE_TARGETS: TargetAvailabilityEntry[] = [
  { id: 'codex', selected: false, availability: 'available' },
  { id: 'claude', selected: false, availability: 'missing' },
  { id: 'opencode', selected: false, availability: 'unsupported' },
  { id: 'pi', selected: false, availability: 'unknown' },
  { id: 'generic', selected: false, availability: 'notApplicable' },
];

function createStubClient() {
  return {
    getProxy: vi.fn(async () => proxyReceipt(initial)),
    previewTargets: vi.fn<ApiClient['previewTargets']>(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2, command: 'target.set', status: 'success', diagnostics: [], nextActions: [],
        data: { confirmation: { required: true, provided: false, effects: [] } },
      },
    })),
    setTargets: vi.fn(async () => ({
      exitCode: 0,
      result: { schemaVersion: 2, command: 'target.set', status: 'success' as const, data: {}, diagnostics: [], nextActions: [] },
    })),
    patchUiState: vi.fn(async () => ({
      uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
      projects: [],
      activeProjectRoot: null,
    })),
    previewLifecycle: vi.fn(),
    executeLifecycle: vi.fn(),
  } as unknown as ApiClient;
}

describe('onboarding and agents selection rules', () => {
  afterEach(() => cleanup());

  it('pre-selects available targets, does not pre-select generic, and saves generic without --force or confirmation', async () => {
    const apiClient = createStubClient();
    const onCompleted = vi.fn(async () => {});

    render(
      <OnboardingFlow
        locale="en"
        targets={SAMPLE_TARGETS}
        targetsLoading={false}
        recommendedPlugins={[]}
        apiClient={apiClient}
        onToggleLocale={() => {}}
        onCompleted={onCompleted}
      />,
    );

    const codexBtn = screen.getByRole('button', { name: /Codex/i });
    const genericBtn = screen.getByRole('button', { name: /Shared skills and commands/i });

    expect(codexBtn.getAttribute('aria-pressed')).toBe('true');
    expect(genericBtn.getAttribute('aria-pressed')).toBe('false');

    // Selecting generic needs NO confirmation dialog
    fireEvent.click(genericBtn);
    expect(genericBtn.getAttribute('aria-pressed')).toBe('true');
    expect(screen.queryByText(/Enable undetected Agents/i)).toBeNull();

    // Proceed to Step 2
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => {
      expect(apiClient.setTargets).toHaveBeenCalledWith({
        context: 'user',
        targets: ['codex', 'generic'],
      });
    });

    // Skip step 2 persists onboardingDismissed: true
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    await waitFor(() => {
      expect(apiClient.patchUiState).toHaveBeenCalledWith({ onboardingDismissed: true });
      expect(onCompleted).toHaveBeenCalledTimes(1);
    });
  });

  it('shows plugin display names in Agent save preview effects and blocked targets', async () => {
    const apiClient = createStubClient();
    const pluginId = 'origin/demo';
    vi.mocked(apiClient.previewTargets).mockResolvedValue({
      exitCode: 0,
      result: {
        schemaVersion: 2, command: 'target.set', status: 'partial', diagnostics: [], nextActions: [],
        data: {
          proceedable: true,
          confirmation: { required: true, provided: false, effects: [
            { code: 'changeHostPermissions', message: 'Permission change', impact: 'selected-scope', subject: { pluginId } },
          ] },
          skippedBlockedTargets: [
            { pluginId, target: 'codex', scope: 'user', blockerCode: 'configInvalid', recoveryHintKey: 'config' },
          ],
        },
      },
    });
    render(<AgentsView locale="en" targets={SAMPLE_TARGETS} loading={false} apiClient={apiClient}
      pluginDisplayNames={new Map([[pluginId, 'Demo Plugin']])} onTargetsUpdated={vi.fn()} />);

    fireEvent.click(screen.getByRole('switch', { name: 'Codex' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const dialog = within(screen.getByRole('dialog'));
    // Blocked target appears in AiHandoffCard with pure displayName; permissions stay inside View details -> Permissions
    const handoff = await dialog.findByRole('region', { name: 'Get help from an Agent' });
    expect(handoff.textContent).toContain('Demo Plugin');
    expect(dialog.queryByRole('alert')).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: /View details/, expanded: false }));
    expect(dialog.getByRole('tab', { name: /Permissions/, selected: true })).toBeTruthy();
    const panel = dialog.getByRole('tabpanel');
    expect(panel.textContent).toContain('Demo Plugin');
    expect(panel.textContent).not.toContain(pluginId);
  });

  it('requires secondary confirmation with --force only when newly enabling missing/unsupported/unknown targets in AgentsView', async () => {
    const apiClient = createStubClient();
    const onTargetsUpdated = vi.fn(async () => {});
    let finish!: () => void;
    const gate = new Promise<void>(resolve => { finish = resolve; });
    vi.mocked(apiClient.setTargets).mockImplementationOnce(async (_req, _signal, progress) => {
      progress?.({ protocol: 'aw.progress.v1', event: 'progress', operationKind: 'target', operationId: 'apply',
        target: 'claude', stage: 'deliver', status: 'running', current: 1, total: 2 });
      await gate;
      return { exitCode: 0, result: { schemaVersion: 2, command: null, status: 'success', data: {}, diagnostics: [], nextActions: [] } };
    });

    const targets: TargetAvailabilityEntry[] = [
      { id: 'codex', selected: true, availability: 'available' },
      { id: 'claude', selected: false, availability: 'missing' },
      { id: 'generic', selected: false, availability: 'notApplicable' },
    ];

    render(
      <AgentsView
        pluginDisplayNames={undefined}
        locale="en"
        targets={targets}
        loading={false}
        apiClient={apiClient}
        onTargetsUpdated={onTargetsUpdated}
      />,
    );

    // Accurate generic copy reflects shared managed commands & platform snapshots
    expect(screen.getByText(/shared managed commands and platform configuration snapshots/i)).toBeTruthy();

    // Unchecking Codex does NOT pop confirm
    const codexSwitch = screen.getByRole('switch', { name: 'Codex' });
    fireEvent.click(codexSwitch);
    expect(codexSwitch.getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByText(/Enable undetected Agents/i)).toBeNull();

    // Enabling generic does NOT pop confirm
    const genericSwitch = screen.getByRole('switch', { name: /Shared skills and commands/i });
    fireEvent.click(genericSwitch);
    expect(genericSwitch.getAttribute('aria-checked')).toBe('true');
    expect(screen.queryByText(/Enable undetected Agents/i)).toBeNull();

    // Enabling missing Claude Code pops confirm; cancelling keeps it off
    const claudeSwitch = screen.getByRole('switch', { name: 'Claude Code' });
    fireEvent.click(claudeSwitch);
    expect(screen.getByText(/Enable undetected Agents/i)).toBeTruthy();
    expect(claudeSwitch.getAttribute('aria-checked')).toBe('false');

    // Confirming enables Claude and saves with force: true
    fireEvent.click(screen.getByRole('button', { name: 'Enable anyway' }));
    expect(claudeSwitch.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const request = { context: 'user', targets: ['generic', 'claude'], apply: true, force: true };
    const approve = await screen.findByRole('button', { name: 'Confirm & run' });
    expect(apiClient.previewTargets).toHaveBeenCalledWith(request, expect.any(AbortSignal));
    expect(apiClient.setTargets).not.toHaveBeenCalled();
    fireEvent.click(approve);
    expect(await screen.findByText(/Updating.*Claude Code/)).toBeTruthy();
    await act(async () => finish());
    await waitFor(() => expect(onTargetsUpdated).toHaveBeenCalledTimes(1));
    expect(apiClient.setTargets).toHaveBeenCalledWith({ ...request, yes: true }, expect.any(AbortSignal), expect.any(Function));
  });
});

const initial: NetworkProxyView = {
  kind: 'aw-network-proxy', schemaVersion: 1, global: { mode: 'inherit' }, agents: {},
};
const proxyReceipt = (data: NetworkProxyView) => ({
  exitCode: 0, result: { schemaVersion: 2 as const, command: null, status: 'success' as const, data, diagnostics: [], nextActions: [] },
});
const detected: TargetAvailabilityEntry[] = [
  { ...SAMPLE_TARGETS[0]!, minimumVersion: '0.90.0', installations: [
    { product: 'cli', version: '0.111.0', availability: 'available',
      entry: { kind: 'cli', executable: '/bin/codex', configRoot: '/home/me/.codex' } },
    { product: 'app', version: '0.82.0', availability: 'unsupported', reasonCodes: ['clientVersionUnsupported'],
      entry: { kind: 'cli', executable: '/apps/codex', configRoot: '/home/me/.codex' } },
  ] },
  SAMPLE_TARGETS[1]!,
  { ...SAMPLE_TARGETS[2]!, minimumVersion: '2.0.0', recovery: ['更新桌面端后重启'], installations: [
    { product: 'app', version: '1.9.0', availability: 'unsupported',
      entry: { kind: 'directory', configRoot: '/home/me/.config/opencode' } },
  ] },
  SAMPLE_TARGETS[3]!, { ...SAMPLE_TARGETS[4]!, installations: [{ entry: { kind: 'generic', root: '/home/me/.agents' } }] },
  { id: 'grok', selected: false, availability: 'unsupported', minimumVersion: null,
    installations: [{ product: 'cli', availability: 'unsupported', reasonCodes: ['clientInstallInterfaceUnsupported'] }] },
];

function renderAgents(data: NetworkProxyView = initial) {
  const getProxy = vi.fn(async () => proxyReceipt(data));
  const putProxy = vi.fn<ApiClient['putProxy']>();
  const apiClient = { ...createApiClient({ getToken: () => null }), getProxy, putProxy };
  render(<AgentsView locale="zh-CN" targets={detected} loading={false} apiClient={apiClient}
    pluginDisplayNames={undefined}
    onTargetsUpdated={vi.fn()} />);
  return { getProxy, putProxy };
}

const card = (name: string | RegExp) => within(screen.getByRole('article', { name }));
const globalPanel = () => within(screen.getByRole('region', { name: '全局网络代理' }));
const click = async (panel: ReturnType<typeof within>, name: string) => {
  await act(async () => fireEvent.click(panel.getByRole('button', { name })));
};
const fill = (panel: ReturnType<typeof within>, label: string, value: string) =>
  fireEvent.change(panel.getByLabelText(label), { target: { value } });

describe('Agent cards and single-policy proxy writes', () => {
  afterEach(cleanup);

  it('groups paths by product and shows the minimum and recovery only for outdated installations', async () => {
    renderAgents();
    expect(await screen.findAllByRole('article')).toHaveLength(detected.length);
    const codex = card('Codex');
    for (const text of ['CLI + 桌面端', 'v0.111.0', 'v0.82.0', 'v0.90.0']) {
      expect(codex.getByText(text)).toBeTruthy();
    }
    expect(document.body.textContent).not.toContain('/home/me');
    expect(document.body.textContent).not.toContain('/bin/codex');
    await click(codex, '查看路径');
    const paths = within(screen.getByRole('dialog'));
    for (const text of ['CLI · 可执行文件', '桌面端 · 可执行文件', '/bin/codex', '/apps/codex']) {
      expect(paths.getByText(text)).toBeTruthy();
    }
    expect(paths.getAllByText('/home/me/.codex')).toHaveLength(2);
    expect(paths.getAllByRole('button', { name: '复制' })).toHaveLength(4);
    await click(codex, '查看路径');
    expect(codex.getByText(/升级.*0\.90\.0/)).toBeTruthy();
    const app = card('OpenCode');
    expect(app.getByText('更新桌面端后重启')).toBeTruthy();
    await click(app, '查看路径');
    expect(screen.getByText('/home/me/.config/opencode')).toBeTruthy();
    await click(app, '查看路径');
    expect(app.getByText('v1.9.0')).toBeTruthy();
    expect(app.getByText(/升级.*2\.0\.0/)).toBeTruthy();
    expect(card('Claude Code').getByText(/安装.*重新检测/)).toBeTruthy();
    expect(card('Pi').getByText(/权限.*重新检测/)).toBeTruthy();
    expect(card('Grok').getByText(/插件管理接口/)).toBeTruthy();
    const generic = card(/通用技能与命令/);
    expect(generic.getByText(/无需客户端检测/)).toBeTruthy();
    expect(generic.getByText(/无独立代理进程/)).toBeTruthy();
    expect(generic.queryByRole('button', { name: '直连' })).toBeNull();
    expect(generic.queryByRole('button', { name: '调整' })).toBeNull();
    await click(generic, '查看路径');
    expect(screen.getByText('/home/me/.agents')).toBeTruthy();
  });

  it('distinguishes a detected desktop app below the minimum from a missing client', async () => {
    const apiClient = { ...createApiClient({ getToken: () => null }), getProxy: async () => proxyReceipt(initial) };
    render(<AgentsView locale="en" loading={false} onTargetsUpdated={vi.fn()} apiClient={apiClient}
      pluginDisplayNames={undefined}
      targets={[{ id: 'antigravity', selected: false, minimumVersion: '1.3.4', availability: 'available',
        installations: [{ product: 'app', version: '1.3.4-beta.1', availability: 'available' }] }]} />);
    await screen.findByText('Global network proxy');
    const app = card('Antigravity');
    expect(app.getByText('Desktop')).toBeTruthy();
    expect(app.getByText(/Upgrade to 1.3.4/)).toBeTruthy();
    expect(app.queryByText('Not detected')).toBeNull();
  });

  it('uses saved global values for inheritance and writes exactly one policy in every mode', async () => {
    const { getProxy, putProxy } = renderAgents();
    await screen.findByText('全局网络代理');
    expect(getProxy).toHaveBeenCalled();
    const global = globalPanel();
    const codex = card('Codex');
    expect(codex.getByText('网络代理：跟随全局')).toBeTruthy();
    expect(codex.queryByRole('button', { name: '直连' })).toBeNull();
    await click(codex, '调整');
    expect(codex.getByText(/跟随终端环境/)).toBeTruthy();
    await click(global, '自定义代理');
    const url = 'http://127.0.0.1:7890';
    fill(global, '代理地址', url);
    expect(codex.queryByText(new RegExp('7890'))).toBeNull();
    const configured: NetworkProxyView = { ...initial, global: { mode: 'custom', proxy: { url, hasCredentials: false } } };
    putProxy.mockResolvedValueOnce(proxyReceipt(configured));
    await click(global, '保存代理');
    expect(putProxy.mock.calls[0]?.[0]).toEqual({ mode: 'custom', proxy: { url } });
    expect(codex.getByText(/跟随全局.*7890/)).toBeTruthy();

    await click(codex, '直连');
    expect(codex.getByText(/忽略全局与终端/)).toBeTruthy();
    putProxy.mockResolvedValueOnce(proxyReceipt({ ...configured, agents: { codex: { mode: 'direct' } } }));
    await click(codex, '保存');
    expect(putProxy.mock.calls[1]?.[0]).toEqual({ agent: 'codex', mode: 'direct' });

    await click(codex, '收起');
    expect(codex.getByText('网络代理：直连')).toBeTruthy();
    await click(codex, '调整');
    await click(codex, '自定义');
    const local = 'socks5h://localhost:1080';
    fill(codex, '代理地址', local);
    putProxy.mockResolvedValueOnce(proxyReceipt({ ...configured,
      agents: { codex: { mode: 'custom', proxy: { url: local, hasCredentials: false } } },
    }));
    await click(codex, '保存');
    expect(putProxy.mock.calls[2]?.[0]).toEqual({ agent: 'codex', mode: 'custom', proxy: { url: local } });
    await click(codex, '跟随全局');
    putProxy.mockResolvedValueOnce(proxyReceipt(configured));
    await click(codex, '保存');
    expect(putProxy.mock.calls[3]?.[0]).toEqual({ agent: 'codex', mode: 'inherit-global' });
    await click(global, '跟随终端环境');
    putProxy.mockResolvedValueOnce(proxyReceipt(initial));
    await click(global, '保存代理');
    expect(putProxy.mock.calls[4]?.[0]).toEqual({ mode: 'inherit' });
    expect(codex.getByText(/跟随终端环境/)).toBeTruthy();
  });

  it('preserves masked credentials on blank input and refuses partial replacement and pasted masks', async () => {
    const masked = 'https://***@example.org:8888';
    const saved = { mode: 'custom' as const, proxy: { url: masked, hasCredentials: true } };
    const { putProxy } = renderAgents({ ...initial, global: saved, agents: { pi: saved } });
    await screen.findByText('全局网络代理');
    const global = globalPanel();
    expect(global.getByText(/已保存密钥/)).toBeTruthy();
    await click(card('Codex'), '调整');
    expect(card('Codex').getByText(/https:\/\/\*\*\*@example.org/)).toBeTruthy();
    await click(global, '保存代理');
    const pi = card('Pi');
    expect(pi.getByText('网络代理：自定义')).toBeTruthy();
    await click(pi, '调整');
    fill(pi, '代理地址', masked);
    await click(pi, '保存');
    fireEvent.click(global.getByText('高级设置'));
    fill(global, 'NO_PROXY', 'localhost');
    await click(global, '保存代理');
    expect(global.getByRole('alert').textContent).toMatch(/重新输入/);
    expect(putProxy).not.toHaveBeenCalled();
    const replacement = 'socks4a://localhost:7777';
    fill(global, '代理地址', replacement);
    putProxy.mockResolvedValueOnce(proxyReceipt({ ...initial, global: {
      mode: 'custom', proxy: { url: replacement, noProxy: 'localhost', hasCredentials: false },
    }, agents: { pi: saved } }));
    await click(global, '保存代理');
    expect(putProxy.mock.calls.map(([body]) => body)).toEqual([
      { mode: 'custom', proxy: { url: replacement, noProxy: 'localhost' } },
    ]);
  });

  it('validates advanced endpoints and never reflects backend input in an error', async () => {
    const { putProxy } = renderAgents();
    await screen.findByText('全局网络代理');
    const global = globalPanel();
    await click(global, '自定义代理');
    fireEvent.click(global.getByText('高级设置'));
    fill(global, 'HTTP_PROXY', 'socks4://one:80');
    fill(global, 'HTTPS_PROXY', 'https://two:443');
    fill(global, 'NO_PROXY', 'localhost,.test');
    for (const invalid of ['ftp://host', 'http://host%0a', 'https://***@example.org', 'http://a\0b']) {
      fill(global, 'ALL_PROXY', invalid);
      await click(global, '保存代理');
      expect(global.getByRole('alert')).toBeTruthy();
    }
    expect(putProxy).not.toHaveBeenCalled();
    const raw = 'socks5://user:sample-value@host:90';
    fill(global, 'ALL_PROXY', raw);
    putProxy.mockRejectedValueOnce(new Error(raw));
    await click(global, '保存代理');
    expect(putProxy.mock.calls[0]?.[0]).toEqual({ mode: 'custom', proxy: {
      httpProxy: 'socks4://one:80', httpsProxy: 'https://two:443', allProxy: raw, noProxy: 'localhost,.test',
    } });
    expect(global.getByRole('alert').textContent).toMatch(/重试/);
    expect(document.body.textContent).not.toContain('sample-value');
  });
});
