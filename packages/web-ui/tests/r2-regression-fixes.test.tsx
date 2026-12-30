import { cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, type ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { ConfigWorkspace } from '../src/features/config/ConfigWorkspace.tsx';
import { OperationProgressModal, type PendingOperationSpec } from '../src/features/lifecycle/OperationProgressModal.tsx';
import { OnboardingFlow } from '../src/features/onboarding/OnboardingFlow.tsx';
import { PluginWorkspacePage } from '../src/features/plugins/PluginWorkspacePage.tsx';
import { PluginsGridView } from '../src/features/plugins/PluginsGridView.tsx';
import { hasSourceUpdate } from '../src/utils/sourcePolicy.ts';
import { SourcesView } from '../src/features/sources/SourcesView.tsx';
import type {
  BootstrapResponse,
  CliReceipt,
  LifecycleData,
  PluginCatalogItem,
  PluginStatusData,
  PluginsOverviewResponse,
  SourceStatusEntry,
} from '../src/types.ts';
import {
  buildPluginSummaries,
  isPluginStatusUnreadable,
} from '../src/utils/pluginStatus.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
  return {
    cwd: '/repo/a',
    cli: { version: '0.2.0', capabilities: ['config-v5'], upgradeState: { kind: 'none' as const } },
    uiState: {
      schemaVersion: 1,
      locale: 'en',
      onboardingDismissed: true,
      recentProjects: [],
      activeProjectRoot: null,
    },
    projects: [],
    activeProjectRoot: null,
    ...overrides,
  };
}

describe('Round 2 frontend blocking fixes (A1-A5, B1-B4)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  /* =========================================================================
     A1: OnboardingFlow Step 2 ALWAYS confirms after dry-run preview
     ========================================================================= */
  it('A1: OnboardingFlow requires explicit confirmation even when confirmation.required is false, and omits yes:true', async () => {
    const callOrder: string[] = [];
    const setTargets = vi.fn(async () => ({
      exitCode: 0,
      result: { schemaVersion: 2, command: 'target.set', status: 'success' as const, data: {}, diagnostics: [], nextActions: [] },
    }));
    const previewLifecycle = vi.fn(async () => {
      callOrder.push('dry-run');
      return {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.install',
          status: 'success' as const,
          data: {
            dryRun: true,
            confirmation: { required: false, provided: false, effects: [] },
          },
          diagnostics: [],
          nextActions: [],
        },
      };
    });
    const executeLifecycle = vi.fn(async (req: { yes?: boolean }) => {
      callOrder.push(`execute(yes=${String(req.yes)})`);
      return {
        exitCode: 0,
        result: { schemaVersion: 2, command: 'plugin.install', status: 'success' as const, data: {}, diagnostics: [], nextActions: [] },
      };
    });
    const patchUiState = vi.fn(async () => {
      callOrder.push('dismissed');
      return {
        uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
        projects: [],
        activeProjectRoot: null,
      };
    });
    const onCompleted = vi.fn(async () => {});

    render(
      <OnboardingFlow
        locale="en"
        targets={[{ id: 'generic', selected: false, availability: 'notApplicable' }]}
        targetsLoading={false}
        recommendedPlugins={[
          { pluginId: 'official/aw-help', sourceId: 'official', name: 'aw-help', version: '1.0.0', displayName: 'AW Help' },
        ]}
        apiClient={{ setTargets, previewLifecycle, executeLifecycle, patchUiState } as unknown as ApiClient}
        onToggleLocale={vi.fn()}
        onCompleted={onCompleted}
      />,
    );

    // Step 1 -> select generic -> Step 2
    fireEvent.click(screen.getByRole('button', { name: /Shared skills and commands/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Step 2 of 2');

    // Step 2 -> select plugin -> click Install selected & continue
    fireEvent.click(screen.getByRole('button', { name: /AW Help/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Install selected & continue' }));

    // MUST open confirmation dialog and MUST NOT have executed or dismissed yet!
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/AW Help/i)).toBeTruthy();
    expect(executeLifecycle).not.toHaveBeenCalled();
    expect(patchUiState).not.toHaveBeenCalled();
    expect(callOrder).toEqual(['dry-run']);

    // Cancel closes dialog without executing
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(executeLifecycle).not.toHaveBeenCalled();

    // Retry and confirm -> executes WITHOUT yes:true, then dismisses onboarding
    fireEvent.click(screen.getByRole('button', { name: 'Install selected & continue' }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: 'Confirm & run' }));

    await waitFor(() => {
      expect(executeLifecycle).toHaveBeenCalledTimes(1);
      expect(patchUiState).toHaveBeenCalledWith({ onboardingDismissed: true });
      expect(onCompleted).toHaveBeenCalledTimes(1);
    });
    const execReq = executeLifecycle.mock.calls[0]?.[0] as { yes?: boolean };
    expect(execReq.yes).toBeUndefined();
    expect(callOrder).toEqual(['dry-run', 'dry-run', 'execute(yes=undefined)', 'dismissed']);
  });

  /* =========================================================================
     A2: Zero-target blocked status vs unreadable + real CommandPluginObservation.state
     ========================================================================= */
  it('A2: preserves standalone command plugin actions under zero-target blocked status and maps real CLI command states accurately', async () => {
    const items: PluginCatalogItem[] = [
      { pluginId: 'example/host-one', sourceId: 'example', name: 'host-one', kind: 'host', version: '1.0.0', displayName: 'Host One' },
      { pluginId: 'example/cmd-uninstalled', sourceId: 'example', name: 'cmd-uninstalled', kind: 'command', version: '1.0.0', displayName: 'Cmd Uninstalled' },
      { pluginId: 'example/cmd-installed', sourceId: 'example', name: 'cmd-installed', kind: 'command', version: '1.0.0', displayName: 'Cmd Installed' },
      { pluginId: 'example/cmd-outdated', sourceId: 'example', name: 'cmd-outdated', kind: 'command', version: '1.1.0', displayName: 'Cmd Outdated' },
      { pluginId: 'example/cmd-drifted', sourceId: 'example', name: 'cmd-drifted', kind: 'command', version: '1.0.0', displayName: 'Cmd Drifted' },
      { pluginId: 'example/cmd-damaged', sourceId: 'example', name: 'cmd-damaged', kind: 'command', version: '1.0.0', displayName: 'Cmd Damaged' },
      { pluginId: 'example/cmd-retired', sourceId: 'example', name: 'cmd-retired', kind: 'command', version: '1.0.0', displayName: 'Cmd Retired' },
    ];

    const zeroTargetStatus: PluginStatusData = {
      context: 'user',
      requirements: {
        state: 'valid',
        declarations: [
          {
            scope: 'user',
            state: 'valid',
            roots: ['example/host-one', 'example/cmd-installed', 'example/cmd-outdated', 'example/cmd-drifted', 'example/cmd-damaged', 'example/cmd-retired'],
          },
        ],
      },
      targetPolicy: { state: 'valid', targets: [] },
      inventory: [
        {
          pluginId: 'example/host-one',
          sourceId: 'example',
          sourceState: 'ready',
          blockerCodes: ['localTargetsRequired'],
          targetResults: [],
        },
      ],
      commandPlugins: [
        { pluginId: 'example/cmd-uninstalled', kind: 'command', state: 'uninstalled', scope: 'user', required: false },
        { pluginId: 'example/cmd-installed', kind: 'command', state: 'installed', scope: 'user', required: true, installedVersion: '1.0.0' },
        { pluginId: 'example/cmd-outdated', kind: 'command', state: 'outdated', scope: 'user', required: true, installedVersion: '1.0.0', expectedVersion: '1.1.0' },
        { pluginId: 'example/cmd-drifted', kind: 'command', state: 'configDrifted', scope: 'user', required: true },
        { pluginId: 'example/cmd-damaged', kind: 'command', state: 'damaged', scope: 'user', required: true },
        { pluginId: 'example/cmd-retired', kind: 'command', state: 'retired', scope: 'user', required: true },
      ],
    };
    const zeroTargetMeta = {
      status: 'blocked' as const,
      diagnostics: [
        { code: 'targetsNotConfigured', severity: 'error' as const, message: 'No local Agent targets are configured.' },
        { code: 'localTargetsRequired', severity: 'error' as const, message: 'Enable a local target to evaluate this requirement.' },
      ],
    };

    // Zero-target blocked MUST NOT be treated as unreadable status!
    expect(isPluginStatusUnreadable(zeroTargetStatus, zeroTargetMeta)).toBe(false);

    const summaries = buildPluginSummaries(items, zeroTargetStatus, 'user', zeroTargetMeta);
    const byId = new Map(summaries.map((s) => [s.item.pluginId, s]));

    expect(byId.get('example/host-one')?.worstSummary).toBe('blocked');
    expect(byId.get('example/host-one')?.visualState).toBe('attention');
    expect(byId.get('example/cmd-uninstalled')?.visualState).toBe('not-installed');
    expect(byId.get('example/cmd-installed')?.visualState).toBe('healthy');
    expect(byId.get('example/cmd-outdated')?.visualState).toBe('update-available');
    expect(byId.get('example/cmd-drifted')?.visualState).toBe('attention');
    expect(byId.get('example/cmd-damaged')?.visualState).toBe('attention');
    expect(byId.get('example/cmd-retired')?.visualState).toBe('attention');

    const open = vi.fn();
    const api = {
      getPluginDetail: async (_source: string, name: string) => ({
        show: { result: { status: 'success', data: items.find(i => i.name === name) } },
        status: { result: { ...zeroTargetMeta, data: zeroTargetStatus } }, commands: [],
      }),
    } as unknown as ApiClient;
    render(<PluginsGridView locale="en" activeContext="user" apiClient={api} summaries={summaries}
      loading={false} hasNoTargets statusUnreadable={false} statusDiagnostics={zeroTargetMeta.diagnostics}
      onOperation={vi.fn()} onOpenDetail={open} onCheckUpdates={vi.fn()} onSyncAll={vi.fn()} onGoAgents={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(open).toHaveBeenCalledWith(byId.get('example/cmd-uninstalled'), 'install');
    cleanup();

    const operation = vi.fn();
    function workspace(name: string) {
      render(<PluginWorkspacePage route={{ pluginName: name, pluginId: 'example/' + name, pluginKind: 'command',
        sourceId: 'example', destination: 'overview' }} summaries={summaries} activeContext="user"
        locale="en" apiClient={api} targets={[]} onOpen={vi.fn()} onBack={vi.fn()} onOperation={operation}
        onSaved={vi.fn()} onRefreshPlugins={vi.fn()} onCopyText={vi.fn()} />);
    }
    workspace('cmd-uninstalled');
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }));
    expect(operation).toHaveBeenCalledWith(expect.objectContaining({ request: { action: 'install',
      plugins: ['example/cmd-uninstalled'], context: 'user', scope: 'user' } }));
    cleanup();
    workspace('cmd-outdated');
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    expect(operation).toHaveBeenLastCalledWith(expect.objectContaining({ request: {
      action: 'sync', plugins: ['example/cmd-outdated'], context: 'user' } }));
    expect(screen.getByRole('button', { name: 'Uninstall globally' })).toBeTruthy();
    cleanup();

    // True unreadable cases MUST still be classified as unreadable / unknown
    expect(
      isPluginStatusUnreadable(
        { ...zeroTargetStatus, inventory: null },
        { status: 'blocked', diagnostics: [{ code: 'statusUnavailable', severity: 'error', message: 'Failed' }] },
      ),
    ).toBe(true);
    expect(
      isPluginStatusUnreadable(
        zeroTargetStatus,
        { status: 'blocked', diagnostics: [{ code: 'catalogSourceUnavailable', severity: 'error', message: 'Source down' }] },
      ),
    ).toBe(true);
    expect(
      isPluginStatusUnreadable(
        zeroTargetStatus,
        { status: 'failed', diagnostics: [] },
      ),
    ).toBe(true);
  });

  /* =========================================================================
     A3: ConfigWorkspace post-save reload uses latest locale & App retries 409 locale persist
     ========================================================================= */
  it('A3: reloads ConfigWorkspace with latest locale after mid-save language toggle and retries deferred locale persistence after 409', async () => {
    const requestedLocales: string[] = [];
    const patchDeferred = deferred<CliReceipt>();

    const makeConfigRes = (loc: string) => ({
      schema: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.schema',
          status: 'success' as const,
          data: {
            fields: {
              endpoint: {
                type: 'string',
                title: loc === 'zh-CN' ? '地址' : 'Endpoint',
                default: 'https://a.example',
              },
            },
          },
          diagnostics: [],
          nextActions: [],
        },
      },
      get: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.get',
          status: 'success' as const,
          data: {
            fields: [
              { key: 'endpoint', valueState: 'configured', effectiveValue: 'https://a.example', sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
            ],
          },
          diagnostics: [],
          nextActions: [],
        },
      },
    });

    const getPluginConfig = vi.fn(async (_s: string, _p: string, _ctx: unknown, loc: string) => {
      requestedLocales.push(loc);
      return makeConfigRes(loc);
    });
    const patchPluginConfig = vi.fn(() => patchDeferred.promise);

    const apiClient = {
      getPluginConfig,
      patchPluginConfig,
    } as unknown as ApiClient;

    const { rerender } = render(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={[{ id: 'codex', selected: true, availability: 'available' }]}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    const input = (await screen.findByLabelText('Endpoint')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'https://b.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));

    // Switch locale to zh-CN while save is still in-flight
    rerender(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo"
        pluginKind="host"
        activeContext="user"
        locale="zh-CN"
        apiClient={apiClient}
        targets={[{ id: 'codex', selected: true, availability: 'available' }]}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );
    await screen.findByText('地址');
    const beforeSaveCompleted = requestedLocales.length;

    // Resolve the save -> post-save loadConfig MUST query 'zh-CN', NEVER 'en'!
    patchDeferred.resolve({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success',
        data: { configWrite: 'succeeded' },
        diagnostics: [],
        nextActions: [],
      },
    });

    await waitFor(() => expect(requestedLocales.length).toBeGreaterThan(beforeSaveCompleted));
    expect(requestedLocales.slice(beforeSaveCompleted).every(loc => loc === 'zh-CN')).toBe(true);
    expect(await screen.findByText('地址')).toBeTruthy();
    expect(screen.queryByText('Endpoint')).toBeNull();
    cleanup();

    // Part 2: App retries PATCH /api/ui-state { locale } after 409 writeInProgress once write finishes
    const appPatchDeferred = deferred<CliReceipt>();
    let uiStatePatchCalls = 0;
    const patchUiState = vi.fn(async (patch: { locale?: 'zh-CN' | 'en' }) => {
      uiStatePatchCalls += 1;
      if (uiStatePatchCalls === 1) {
        throw new ApiClientError(409, 'writeInProgress');
      }
      return {
        uiState: {
          schemaVersion: 1 as const,
          locale: patch.locale ?? 'zh-CN',
          onboardingDismissed: true,
          recentProjects: [],
          activeProjectRoot: null,
        },
        projects: [],
        activeProjectRoot: null,
      };
    });

    const appClient = {
      getBootstrap: vi.fn(async () => makeBootstrap()),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'target.list',
          status: 'success' as const,
          data: { availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }] },
          diagnostics: [],
          nextActions: [],
        },
      })),
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      getPlugins: vi.fn(async (): Promise<PluginsOverviewResponse> => ({
        list: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.list',
            status: 'success',
            data: { items: [{ pluginId: 'official/demo', sourceId: 'official', name: 'demo', version: '1.0.0', displayName: 'Demo' }] },
            diagnostics: [],
            nextActions: [],
          },
        },
        status: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.status',
            status: 'success',
            data: { requirements: { state: 'valid', declarations: [{ scope: 'user', state: 'valid', roots: ['official/demo'] }] }, inventory: [] },
            diagnostics: [],
            nextActions: [],
          },
        },
      })),
      getPluginDetail: vi.fn(async () => ({
        show: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.show',
            status: 'success' as const,
            data: { pluginId: 'official/demo', sourceId: 'official', name: 'demo', version: '1.0.0', config: { available: true } },
            diagnostics: [],
            nextActions: [],
          },
        },
        status: {
          exitCode: 0,
          result: { schemaVersion: 2, command: 'plugin.status', status: 'success' as const, data: { inventory: [] }, diagnostics: [], nextActions: [] },
        },
        commands: [],
      })),
      getPluginConfig: vi.fn(async (_s: string, _p: string, _ctx: unknown, loc: string) => makeConfigRes(loc)),
      patchPluginConfig: vi.fn(() => appPatchDeferred.promise),
      patchUiState,
    } as unknown as ApiClient;

    render(<App apiClient={appClient} initialToken="test-token" />);

    // Open plugin detail -> Configure
    fireEvent.click(await screen.findByText('Demo'));
    fireEvent.click(await screen.findByRole('tab', { name: 'Configure' }));
    const appInput = (await screen.findByLabelText('Endpoint')) as HTMLInputElement;
    fireEvent.change(appInput, { target: { value: 'https://c.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(appClient.patchPluginConfig).toHaveBeenCalledTimes(1));

    // Toggle locale during active write -> first PATCH /api/ui-state hits 409 writeInProgress
    fireEvent.click(screen.getByRole('button', { name: /Switch to Chinese/i }));
    await waitFor(() => expect(patchUiState).toHaveBeenCalledTimes(1));

    // Resolve config write -> configBusy becomes false -> App MUST automatically retry PATCH /api/ui-state { locale: 'zh-CN' }
    appPatchDeferred.resolve({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success',
        data: { configWrite: 'succeeded' },
        diagnostics: [],
        nextActions: [],
      },
    });

    await waitFor(() => {
      expect(patchUiState).toHaveBeenCalledTimes(2);
      expect(patchUiState).toHaveBeenLastCalledWith({ locale: 'zh-CN' });
    });
  });

  /* =========================================================================
     A4: Context switching isolates previous context's plugins during load & error
     ========================================================================= */
  it('A4: does not display previous context plugins or Install actions while loading or failing a new project context', async () => {
    const projectA = {
      projectRoot: '/repo/a',
      label: 'Project-A',
      pinned: false,
      lastOpenedAt: '2026-01-01T00:00:00Z',
      addedVia: 'manual' as const,
      availability: 'ready' as const,
    };
    const projectB = {
      projectRoot: '/repo/b',
      label: 'Project-B',
      pinned: false,
      lastOpenedAt: '2026-01-02T00:00:00Z',
      addedVia: 'manual' as const,
      availability: 'ready' as const,
    };
    const projectC = {
      projectRoot: '/repo/c',
      label: 'Project-C',
      pinned: false,
      lastOpenedAt: '2026-01-03T00:00:00Z',
      addedVia: 'manual' as const,
      availability: 'ready' as const,
    };

    const projBDeferred = deferred<PluginsOverviewResponse>();
    const demoItem: PluginCatalogItem = {
      pluginId: 'official/demo',
      sourceId: 'official',
      name: 'demo',
      version: '1.0.0',
      displayName: 'Demo',
    };

    const getPlugins = vi.fn((ctx: { context?: string; projectRoot?: string }) => {
      if (ctx.projectRoot === '/repo/b') return projBDeferred.promise;
      if (ctx.projectRoot === '/repo/c') return Promise.reject(new ApiClientError(500, 'requestFailed'));
      return Promise.resolve<PluginsOverviewResponse>({
        list: {
          exitCode: 0,
          result: { schemaVersion: 2, command: 'plugin.list', status: 'success', data: { items: [demoItem] }, diagnostics: [], nextActions: [] },
        },
        status: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.status',
            status: 'success',
            data: { requirements: { state: 'absent', declarations: [{ scope: 'user', state: 'absent', roots: [] }] }, inventory: [] },
            diagnostics: [],
            nextActions: [],
          },
        },
      });
    });

    const patchUiState = vi.fn(async (patch: { activeProjectRoot?: BootstrapResponse['activeProjectRoot'] }) => ({
      uiState: {
        schemaVersion: 1 as const,
        locale: 'en' as const,
        onboardingDismissed: true,
        recentProjects: [],
        activeProjectRoot: patch.activeProjectRoot ?? null,
      },
      projects: [projectA, projectB, projectC],
      activeProjectRoot: patch.activeProjectRoot ?? null,
    }));

    const apiClient = {
      getBootstrap: vi.fn(async () => makeBootstrap({ projects: [projectA, projectB, projectC] })),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'target.list',
          status: 'success' as const,
          data: { availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }] },
          diagnostics: [],
          nextActions: [],
        },
      })),
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      getPlugins,
      patchUiState,
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token" />);

    // Initial User context loads Demo as uninstalled -> Install button present
    await screen.findByRole('button', { name: 'Install' });

    // Switch to Project-B while its getPlugins is still pending
    fireEvent.click(screen.getByRole('button', { name: 'Project-B' }));
    await waitFor(() => {
      // Context header switched to Project-B
      expect(screen.getByRole('button', { name: 'Project-B', pressed: true })).toBeTruthy();
      expect(screen.getByText('Current project · Project-B')).toBeTruthy();
    });
    // MUST NOT display stale User context's Install button or Demo card under Project-B while loading!
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
    expect(screen.queryByText('Demo')).toBeNull();

    // Resolve Project-B with Demo installed -> Installed shown
    projBDeferred.resolve({
      list: {
        exitCode: 0,
        result: { schemaVersion: 2, command: 'plugin.list', status: 'success', data: { items: [demoItem] }, diagnostics: [], nextActions: [] },
      },
      status: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.status',
          status: 'success',
          data: {
            requirements: {
              state: 'valid',
              declarations: [
                { scope: 'user', state: 'absent', roots: [] },
                { scope: 'project', state: 'valid', roots: ['official/demo'] },
              ],
            },
            inventory: [],
          },
          diagnostics: [],
          nextActions: [],
        },
      },
    });
    const card = (await screen.findByText('Demo')).closest('article')!;
    expect(within(card).getByText('Current project')).toBeTruthy();
    expect(within(card).getByRole('button', { name: 'View' })).toBeTruthy();
    expect(screen.getByRole('button', { name: /Installed.*1/ })).toBeTruthy();

    // Switch to Project-C whose getPlugins fails -> MUST NOT keep Project-B's plugins; MUST show explicit error + Retry!
    fireEvent.click(screen.getByRole('button', { name: 'Project-C' }));
    const main = screen.getByRole('main');
    fireEvent.click(await within(main).findByRole('button', { name: /Issues to resolve.*1/, expanded: false }));
    await within(main).findByRole('alert');
    expect(within(main).queryByRole('button', { name: 'Install' })).toBeNull();
    expect(within(main).queryByRole('button', { name: 'View' })).toBeNull();
    expect(within(main).queryByText('Demo')).toBeNull();
    expect(within(main).getByRole('button', { name: 'Refresh' })).toBeTruthy();
  });

  /* =========================================================================
     A5: SourcesView invalidates stale update badge after source sync activates candidate
     ========================================================================= */
  it('A5: clears stale Update available / Activate update after active digest catches up with candidate', async () => {
    // Direct unit check on hasSourceUpdate
    const syncedSource: SourceStatusEntry = {
      sourceId: 'demo',
      catalogVersion: '1.0.0',
      activeReady: true,
      configMatchesActive: true,
      active: { snapshotDigest: 'sha256:new-digest', manifestDigest: 'sha256:m-new' },
      configuration: { id: 'demo', type: 'path', path: '/tmp/cat', primary: true },
    };
    const staleRemote = {
      sourceId: 'demo',
      checked: true,
      outcome: 'checked',
      candidate: { catalogVersion: '1.0.0', snapshotDigest: 'sha256:new-digest', manifestDigest: 'sha256:m-new' },
      impact: { changes: { changed: ['demo/aw-help'], added: [], removed: [] } },
    };
    expect(hasSourceUpdate(syncedSource, staleRemote)).toBe(false);

    // Component check: check -> shows Activate update -> sources refresh after sync -> stale badge disappears
    const checkSource = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'source.status',
        status: 'success' as const,
        data: { remote: [staleRemote] },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const preSyncSource: SourceStatusEntry = {
      ...syncedSource,
      active: { snapshotDigest: 'sha256:old-digest', manifestDigest: 'sha256:m-old' },
    };

    const { rerender } = render(
      <SourcesView
        locale="en"
        commands={[]}
        apiClient={{ checkSource } as unknown as ApiClient}
        sources={[preSyncSource]}
        primarySourceId="demo"
        loading={false}
        onRequestSourceMutation={vi.fn()}
        onCopyText={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Check updates' }));
    expect(await screen.findByText(/Update available/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Activate update' })).toBeTruthy();

    // Parent reloads sources after sync completes
    rerender(
      <SourcesView
        locale="en"
        commands={[]}
        apiClient={{ checkSource } as unknown as ApiClient}
        sources={[syncedSource]}
        primarySourceId="demo"
        loading={false}
        onRequestSourceMutation={vi.fn()}
        onCopyText={vi.fn()}
      />,
    );

    expect(screen.queryByText(/Update available/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Activate update' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sync source' })).toBeTruthy();
  });

  /* =========================================================================
     B1: Discarding dirty config for Add Project wipes sensitive input & restores dirty guard
     ========================================================================= */
  it('B1: clears sensitive plaintext and unsaved bar on Discard & continue for Add Project, and re-arms sidebar dirty guard', async () => {
    const apiClient = {
      getBootstrap: vi.fn(async () => makeBootstrap()),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'target.list',
          status: 'success' as const,
          data: { availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }] },
          diagnostics: [],
          nextActions: [],
        },
      })),
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      getPlugins: vi.fn(async (): Promise<PluginsOverviewResponse> => ({
        list: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.list',
            status: 'success',
            data: { items: [{ pluginId: 'official/demo', sourceId: 'official', name: 'demo', version: '1.0.0', displayName: 'Demo' }] },
            diagnostics: [],
            nextActions: [],
          },
        },
        status: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.status',
            status: 'success',
            data: { requirements: { state: 'valid', declarations: [{ scope: 'user', state: 'valid', roots: ['official/demo'] }] }, inventory: [] },
            diagnostics: [],
            nextActions: [],
          },
        },
      })),
      getPluginDetail: vi.fn(async () => ({
        show: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.show',
            status: 'success' as const,
            data: { pluginId: 'official/demo', sourceId: 'official', name: 'demo', version: '1.0.0', config: { available: true } },
            diagnostics: [],
            nextActions: [],
          },
        },
        status: {
          exitCode: 0,
          result: { schemaVersion: 2, command: 'plugin.status', status: 'success' as const, data: { inventory: [] }, diagnostics: [], nextActions: [] },
        },
        commands: [],
      })),
      getPluginConfig: vi.fn(async () => ({
        schema: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.schema',
            status: 'success' as const,
            data: {
              fields: {
                endpoint: { type: 'string', title: 'Endpoint', default: 'https://orig.example' },
                apiKey: { type: 'string', title: 'API Key', sensitive: true },
              },
            },
            diagnostics: [],
            nextActions: [],
          },
        },
        get: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.get',
            status: 'success' as const,
            data: {
              fields: [
                { key: 'endpoint', valueState: 'configured', effectiveValue: 'https://orig.example', sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
                { key: 'apiKey', valueState: 'unset', effectiveValue: null, sourceLayer: null, canUnset: false },
              ],
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })),
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token" />);

    // Open ConfigWorkspace
    fireEvent.click(await screen.findByText('Demo'));
    fireEvent.click(await screen.findByRole('tab', { name: 'Configure' }));
    await screen.findByLabelText('Endpoint');

    // Type sensitive value
    fireEvent.click(screen.getByRole('button', { name: 'Set new value' }));
    const secretInput = screen.getByLabelText('New value') as HTMLInputElement;
    fireEvent.change(secretInput, { target: { value: 'secret-1234' } });
    expect(secretInput.value).toBe('secret-1234');
    expect(screen.getByRole('region', { name: 'Unsaved changes' })).toBeTruthy();

    // Click Add project -> confirm Discard & continue -> cancel AddProjectModal
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
    const dirtyDialog = await screen.findByRole('dialog');
    fireEvent.click(within(dirtyDialog).getByRole('button', { name: 'Discard & continue' }));

    const addModal = await screen.findByRole('dialog');
    fireEvent.click(within(addModal).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Sensitive plaintext & unsaved bar MUST be completely cleared!
    expect(screen.queryByLabelText('New value')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();

    // Subsequent ordinary edit MUST re-arm sidebar dirty protection!
    const endpointInput = screen.getByLabelText('Endpoint') as HTMLInputElement;
    fireEvent.change(endpointInput, { target: { value: 'https://edited.example' } });
    expect(screen.getByRole('region', { name: 'Unsaved changes' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Plugins' }));
    const guardDialog = await screen.findByRole('dialog');
    expect(within(guardDialog).getByText(/Unsaved configuration changes/i)).toBeTruthy();
  });

  /* =========================================================================
     B2: OperationProgressModal blocks Cancel / Close / Escape / Backdrop while executing
     ========================================================================= */
  it('B2: blocks cancel, close button, Escape, and backdrop dismissal while executing and delivers receipt + onCompleted', async () => {
    const execDeferred = deferred<CliReceipt<LifecycleData>>();
    let capturedSignal: AbortSignal | undefined;

    const previewLifecycle = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'success' as const,
        data: { dryRun: true },
        diagnostics: [],
        nextActions: [],
      },
    }));
    const executeLifecycle = vi.fn((_req: unknown, signal?: AbortSignal) => {
      capturedSignal = signal;
      return execDeferred.promise;
    });
    const onClose = vi.fn();
    const onCompleted = vi.fn(async () => {});

    const op: PendingOperationSpec = {
      kind: 'lifecycle',
      title: 'Confirm installation',
      summary: 'official/demo',
      request: { action: 'install', plugins: ['official/demo'], scope: 'user', context: 'user' },
    };

    render(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={op}
        locale="en"
        apiClient={{ previewLifecycle, executeLifecycle } as unknown as ApiClient}
        onClose={onClose}
        onCompleted={onCompleted}
        onRetryTargets={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm & run' }));
    await screen.findByText('Running…');

    // Attempt all dismissal paths while executing -> NONE may close or abort!
    const cancelBtn = screen.queryByRole('button', { name: 'Cancel' }) as HTMLButtonElement | null;
    if (cancelBtn) {
      expect(cancelBtn.disabled).toBe(true);
      fireEvent.click(cancelBtn);
    }
    const closeBtn = screen.queryByRole('button', { name: 'Close' }) as HTMLButtonElement | null;
    if (closeBtn) {
      expect(closeBtn.disabled).toBe(true);
      fireEvent.click(closeBtn);
    }
    const dialog = screen.getByRole('dialog');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    fireEvent.click(dialog); // backdrop click (target === dialog)

    expect(onClose).not.toHaveBeenCalled();
    expect(capturedSignal?.aborted).toBe(false);

    // Resolve execution -> user sees real receipt and onCompleted is called!
    execDeferred.resolve({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'success',
        data: {},
        diagnostics: [],
        nextActions: [],
      },
    });

    expect(await screen.findByText('Completed')).toBeTruthy();
    await waitFor(() => expect(onCompleted).toHaveBeenCalledTimes(1));
  });

  /* =========================================================================
     B3: SourcesView preserves cliChannel refPolicy & locks source type in edit mode
     ========================================================================= */
  it('B3: preserves cliChannel refPolicy when editing other fields and locks source type in edit mode', () => {
    const onRequestSourceMutation = vi.fn();
    const sources: SourceStatusEntry[] = [
      {
        sourceId: 'demo-git',
        catalogVersion: '1.0.0',
        active: { requestedRef: 'refs/heads/catalog/latest', snapshotDigest: 'sha256:abc' },
        configMatchesActive: true,
        configuration: {
          id: 'demo-git',
          type: 'git',
          url: 'https://example.org/repo.git',
          refPolicy: { type: 'cliChannel' },
          primary: true,
          autoCheck: true,
        },
      },
      {
        sourceId: 'demo-path',
        catalogVersion: '1.0.0',
        active: { snapshotDigest: 'sha256:def' },
        configMatchesActive: true,
        configuration: {
          id: 'demo-path',
          type: 'path',
          path: '/tmp/local-cat',
          primary: false,
          autoCheck: true,
        },
      },
    ];

    render(
      <SourcesView
        locale="en"
        commands={[]}
        apiClient={{ checkSource: vi.fn() } as unknown as ApiClient}
        sources={sources}
        primarySourceId="demo-git"
        loading={false}
        onRequestSourceMutation={onRequestSourceMutation}
        onCopyText={vi.fn()}
      />,
    );

    // Edit cliChannel Git source -> ref input MUST be empty (NOT refs/heads/catalog/latest), type MUST be locked!
    const editButtons = screen.getAllByRole('button', { name: 'Edit' });
    fireEvent.click(editButtons[0]!);

    const dialog = screen.getByRole('dialog');
    const refInput = within(dialog).getByLabelText(/Branch or tag/i) as HTMLInputElement;
    expect(refInput.value).toBe('');
    // Type toggle buttons must not exist in edit mode
    expect(within(dialog).queryByRole('button', { name: 'Local folder' })).toBeNull();
    expect(within(dialog).getByText('Git repository')).toBeTruthy();

    // Only uncheck autoCheck and submit -> MUST omit both ref and defaultRef!
    const autoCheckBox = within(dialog).getByLabelText(/Enable automatic update checks/i);
    fireEvent.click(autoCheckBox);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Check & save' }));

    expect(onRequestSourceMutation).toHaveBeenCalledTimes(1);
    const req = onRequestSourceMutation.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(req).toEqual({
      action: 'update',
      id: 'demo-git',
      git: 'https://example.org/repo.git',
      autoCheck: false,
    });
    expect('ref' in req).toBe(false);
    expect('defaultRef' in req).toBe(false);

    // Edit Path source -> locked to Local folder (no Git repository toggle button)
    fireEvent.click(editButtons[1]!);
    const pathDialog = screen.getByRole('dialog');
    expect(within(pathDialog).queryByRole('button', { name: 'Git repository' })).toBeNull();
    expect(within(pathDialog).getByText('Local folder')).toBeTruthy();
  });

  /* =========================================================================
     B4: KvObjectControl blocks duplicate keys and empty number values without silent overwrite/deletion
     ========================================================================= */
  it('B4: blocks saving duplicate KV keys and empty numeric KV values, and only deletes on explicit row removal', async () => {
    const patchPluginConfig = vi.fn(async () => ({
      exitCode: 0,
      result: { schemaVersion: 2, command: 'plugin.config.patch', status: 'success' as const, data: { configWrite: 'succeeded' }, diagnostics: [], nextActions: [] },
    }));

    const apiClient = {
      getPluginConfig: vi.fn(async () => ({
        schema: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.schema',
            status: 'success' as const,
            data: {
              fields: {
                weights: {
                  type: 'object',
                  title: 'Weights',
                  additionalProperties: { type: 'number' },
                },
              },
            },
            diagnostics: [],
            nextActions: [],
          },
        },
        get: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.get',
            status: 'success' as const,
            data: {
              fields: [
                { key: 'weights', valueState: 'configured', effectiveValue: { x: 2, y: 4 }, sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
              ],
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })),
      patchPluginConfig,
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/math"
        sourceId="official"
        pluginName="math"
        pluginDisplayName="Math"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={[{ id: 'codex', selected: true, availability: 'available' }]}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    const keyInputs = (await screen.findAllByPlaceholderText('Key')) as HTMLInputElement[];
    expect(keyInputs.map((i) => i.value)).toEqual(['x', 'y']);

    // 1) Duplicate key: rename 'x' to 'y' -> MUST show duplicate error on both rows, keep both rows, and block Save!
    fireEvent.change(keyInputs[0]!, { target: { value: 'y' } });
    expect(screen.getAllByText(/Duplicate key/i)).toHaveLength(2);
    const afterDupKeys = screen.getAllByPlaceholderText('Key') as HTMLInputElement[];
    const afterDupVals = screen.getAllByPlaceholderText('Value') as HTMLInputElement[];
    expect(afterDupKeys.map((i) => i.value)).toEqual(['y', 'y']);
    expect(afterDupVals.map((i) => i.value)).toEqual(['2', '4']);

    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();

    // Fix duplicate by renaming first row back to 'x'
    fireEvent.change(afterDupKeys[0]!, { target: { value: 'x' } });
    expect(screen.queryByText(/Duplicate key/i)).toBeNull();

    // 2) Empty numeric value: clear 'x' value -> MUST retain row, show number validation error, and block Save!
    const valInputs = screen.getAllByPlaceholderText('Value') as HTMLInputElement[];
    fireEvent.change(valInputs[0]!, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();
    expect(screen.getByText(/Enter a valid number/i)).toBeTruthy();

    // 3) Explicit deletion of row 'x' -> Save succeeds with { weights: { y: 4 } }
    fireEvent.click(screen.getByRole('button', { name: 'Remove x' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'math',
      expect.objectContaining({
        context: 'user',
        layers: { common: { set: { weights: { y: 4 } } } },
        apply: false,
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });
});
