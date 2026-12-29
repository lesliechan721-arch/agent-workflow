import { cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, type ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { ConfigWorkspace } from '../src/features/config/ConfigWorkspace.tsx';
import { OperationProgressModal, type PendingOperationSpec } from '../src/features/lifecycle/OperationProgressModal.tsx';
import { PluginWorkspacePage } from '../src/features/plugins/PluginWorkspacePage.tsx';
import type {
  BootstrapResponse,
  CliReceipt,
  LifecycleData,
  PluginCatalogItem,
  PluginStatusData,
  PluginsOverviewResponse,
  UiStateSnapshot,
} from '../src/types.ts';
import { buildPluginSummaries } from '../src/utils/pluginStatus.ts';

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

describe('Round 3 frontend blocking regression fixes (A2, A3, B2, B4)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  /* =========================================================================
     A2: Zero-target blocked host plugin with empty targetResults + workspace consistency + strict 6 command states
     ========================================================================= */
  it('A2: marks zero-target blocked host plugins with empty targetResults as attention/blocked, keeps workspace consistent, and rejects invented command states', async () => {
    const items: PluginCatalogItem[] = [
      { pluginId: 'probe/aw-help', sourceId: 'probe', name: 'aw-help', kind: 'host', version: '1.0.0', displayName: 'AW Help' },
      { pluginId: 'probe/cmd-installed', sourceId: 'probe', name: 'cmd-installed', kind: 'command', version: '1.0.0', displayName: 'Cmd Installed' },
      { pluginId: 'probe/cmd-unknown-ready', sourceId: 'probe', name: 'cmd-unknown-ready', kind: 'command', version: '1.0.0', displayName: 'Cmd Legacy Ready' },
      { pluginId: 'probe/cmd-unknown-update', sourceId: 'probe', name: 'cmd-unknown-update', kind: 'command', version: '1.0.0', displayName: 'Cmd Legacy Update' },
    ];

    // Exact CLI output shape when zero targets are enabled: targetResults is [] and blockerCodes is at inventory root
    const status: PluginStatusData = {
      context: 'user',
      requirements: {
        state: 'valid',
        declarations: [
          { scope: 'user', state: 'valid', roots: ['probe/aw-help', 'probe/cmd-installed', 'probe/cmd-unknown-ready', 'probe/cmd-unknown-update'] },
        ],
      },
      targetPolicy: { state: 'valid', targets: [] },
      inventory: [
        {
          pluginId: 'probe/aw-help',
          sourceId: 'probe',
          sourceState: 'ready',
          blockerCodes: ['localTargetsRequired'],
          targetResults: [],
        },
      ],
      commandPlugins: [
        { pluginId: 'probe/cmd-installed', kind: 'command', state: 'installed', scope: 'user', required: true, installedVersion: '1.0.0' },
        // Runtime unknown/invented states MUST conservatively map to 'attention', NOT 'healthy' or 'update-available'
        { pluginId: 'probe/cmd-unknown-ready', kind: 'command', state: 'ready' as never, scope: 'user', required: true },
        { pluginId: 'probe/cmd-unknown-update', kind: 'command', state: 'update-available' as never, scope: 'user', required: true },
      ],
    };
    const meta = {
      status: 'blocked' as const,
      diagnostics: [
        { code: 'targetsNotConfigured', severity: 'error' as const, message: 'No local Agent targets are configured.' },
        { code: 'localTargetsRequired', severity: 'error' as const, message: 'Enable a local target to evaluate this requirement.', subject: { pluginId: 'probe/aw-help', scope: 'user' as const } },
      ],
    };

    const summaries = buildPluginSummaries(items, status, 'user', meta);
    const byId = new Map(summaries.map((s) => [s.item.pluginId, s]));

    const hostSummary = byId.get('probe/aw-help')!;
    expect(hostSummary.installedAny).toBe(true);
    expect(hostSummary.worstSummary).toBe('blocked');
    expect(hostSummary.visualState).toBe('attention');

    // Standalone command plugin remains healthy under zero targets
    expect(byId.get('probe/cmd-installed')?.visualState).toBe('healthy');
    // Unknown / invented states conservatively map to attention
    expect(byId.get('probe/cmd-unknown-ready')?.visualState).toBe('attention');
    expect(byId.get('probe/cmd-unknown-update')?.visualState).toBe('attention');

    // PluginWorkspacePage MUST show blocked reason and NEVER contradict "Uninstall globally" with "Not installed in the current view."
    render(
      <PluginWorkspacePage
        summaries={[hostSummary]}
        route={{ pluginId: hostSummary.item.pluginId, sourceId: hostSummary.item.sourceId,
          pluginName: hostSummary.item.name, pluginKind: hostSummary.kind, destination: 'overview' }}
        targets={[]} onSaved={vi.fn()} onRefreshPlugins={vi.fn()}
        activeContext="user"
        locale="en"
        apiClient={{
          getPluginDetail: vi.fn(async () => ({
            show: {
              exitCode: 0,
              result: {
                schemaVersion: 2,
                command: 'plugin.show',
                status: 'success' as const,
                data: { pluginId: 'probe/aw-help', sourceId: 'probe', name: 'aw-help', version: '1.0.0', description: 'Help plugin' },
                diagnostics: [],
                nextActions: [],
              },
            },
            status: {
              exitCode: 3,
              result: {
                schemaVersion: 2,
                command: 'plugin.status',
                status: 'blocked' as const,
                data: status,
                diagnostics: meta.diagnostics,
                nextActions: [],
              },
            },
            commands: [],
          })),
        } as unknown as ApiClient}
        onBack={vi.fn()} onOpen={vi.fn()} onOperation={vi.fn()}
        onCopyText={vi.fn()}
      />,
    );

    expect(await screen.findByRole('button', { name: 'Uninstall globally' })).toBeTruthy();
    expect(screen.queryByText('Not installed in the current view.')).toBeNull();
    expect(screen.getByText(/No local Agents are enabled/i)).toBeTruthy();
  });

  /* =========================================================================
     A3: Locale persistence retry across Onboarding write + late 409 race
     ========================================================================= */
  it('A3-path1: retries 409 locale persist after Onboarding targets save finishes and never reverts locale on onboarding completion', async () => {
    const setTargetsDeferred = deferred<CliReceipt>();
    let serverLocale: 'en' | 'zh-CN' = 'en';
    let onboardingDismissed = false;
    let targetSaveInFlight = false;
    const patchPayloads: Array<{ patch: Record<string, unknown>; status: number }> = [];

    const apiClient = {
      getBootstrap: vi.fn(async () =>
        makeBootstrap({
          uiState: {
            schemaVersion: 1,
            locale: serverLocale,
            onboardingDismissed,
            recentProjects: [],
            activeProjectRoot: null,
          },
        }),
      ),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'target.list',
          status: 'success' as const,
          data: {
            availability: [{ id: 'generic' as const, selected: onboardingDismissed, availability: 'notApplicable' as const }],
          },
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
          result: { schemaVersion: 2, command: 'plugin.list', status: 'success', data: { items: [] }, diagnostics: [], nextActions: [] },
        },
        status: {
          exitCode: 0,
          result: { schemaVersion: 2, command: 'plugin.status', status: 'success', data: { inventory: [] }, diagnostics: [], nextActions: [] },
        },
      })),
      setTargets: vi.fn(() => {
        targetSaveInFlight = true;
        return setTargetsDeferred.promise.finally(() => {
          targetSaveInFlight = false;
        });
      }),
      patchUiState: vi.fn(async (patch: { locale?: 'zh-CN' | 'en'; onboardingDismissed?: boolean }) => {
        if (targetSaveInFlight) {
          patchPayloads.push({ patch, status: 409 });
          throw new ApiClientError(409, 'writeInProgress');
        }
        if (patch.locale) serverLocale = patch.locale;
        if (patch.onboardingDismissed !== undefined) onboardingDismissed = patch.onboardingDismissed;
        patchPayloads.push({ patch, status: 200 });
        return {
          uiState: {
            schemaVersion: 1 as const,
            locale: serverLocale,
            onboardingDismissed,
            recentProjects: [],
            activeProjectRoot: null,
          },
          projects: [],
          activeProjectRoot: null,
        };
      }),
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token" />);

    // Step 1 in English: select Generic and click Next (keep /api/targets write in flight)
    fireEvent.click(await screen.findByRole('button', { name: /Shared skills and commands/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(apiClient.setTargets).toHaveBeenCalledTimes(1));

    // Toggle locale while /api/targets is in-flight -> hits 409
    fireEvent.click(screen.getByRole('button', { name: /Switch to Chinese/i }));
    await waitFor(() => expect(patchPayloads).toEqual([{ patch: { locale: 'zh-CN' }, status: 409 }]));
    expect(document.documentElement.lang).toBe('zh-CN');

    // Finish /api/targets -> App MUST automatically retry PATCH { locale: 'zh-CN' }
    setTargetsDeferred.resolve({
      exitCode: 0,
      result: { schemaVersion: 2, command: 'target.set', status: 'success', data: {}, diagnostics: [], nextActions: [] },
    });

    await screen.findByText('第 2 步，共 2 步');
    await waitFor(() => {
      expect(patchPayloads).toContainEqual({ patch: { locale: 'zh-CN' }, status: 200 });
    });
    expect(serverLocale).toBe('zh-CN');

    // Even if bootstrap returns stale 'en', completing onboarding MUST NOT revert user's chosen 'zh-CN'
    (apiClient.getBootstrap as ReturnType<typeof vi.fn>).mockImplementationOnce(async () =>
      makeBootstrap({
        uiState: {
          schemaVersion: 1,
          locale: 'en',
          onboardingDismissed: true,
          recentProjects: [],
          activeProjectRoot: null,
        },
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: '跳过，直接进入' }));
    await screen.findByRole('heading', { name: '插件' });
    expect(document.documentElement.lang).toBe('zh-CN');
  });

  it('A3-path2: retries locale persistence when 409 arrives AFTER config write already finished (late 409 race)', async () => {
    const configPatchDeferred = deferred<CliReceipt>();
    const firstLocalePatchDeferred = deferred<UiStateSnapshot>();
    const localePatches: Array<'zh-CN' | 'en'> = [];

    const makeConfigRes = (loc: string) => ({
      schema: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.schema',
          status: 'success' as const,
          data: {
            fields: {
              endpoint: { type: 'string', title: loc === 'zh-CN' ? '地址' : 'Endpoint', default: 'https://a.example' },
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

    const patchUiState = vi.fn((patch: { locale?: 'zh-CN' | 'en' }) => {
      if (patch.locale) localePatches.push(patch.locale);
      if (localePatches.length === 1) {
        return firstLocalePatchDeferred.promise;
      }
      return Promise.resolve<UiStateSnapshot>({
        uiState: {
          schemaVersion: 1,
          locale: patch.locale ?? 'zh-CN',
          onboardingDismissed: true,
          recentProjects: [],
          activeProjectRoot: null,
        },
        projects: [],
        activeProjectRoot: null,
      });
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
      patchPluginConfig: vi.fn(() => configPatchDeferred.promise),
      patchUiState,
    } as unknown as ApiClient;

    render(<App apiClient={appClient} initialToken="test-token" />);

    fireEvent.click(await screen.findByText('Demo'));
    fireEvent.click(await screen.findByRole('tab', { name: 'Configure' }));
    const input = (await screen.findByLabelText('Endpoint')) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'https://updated.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(appClient.patchPluginConfig).toHaveBeenCalledTimes(1));

    // Toggle locale while config save is in flight, keeping the locale PATCH ALSO in flight
    fireEvent.click(screen.getByRole('button', { name: /Switch to Chinese/i }));
    await waitFor(() => expect(localePatches).toEqual(['zh-CN']));

    // Config save finishes FIRST while locale PATCH is still in-flight!
    configPatchDeferred.resolve({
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
      const applyNowBtn = screen.getByRole('button', { name: '立即生效' }) as HTMLButtonElement;
      expect(applyNowBtn.disabled).toBe(false);
    });
    // Allow App's configBusy -> false effect to commit completely BEFORE the late 409 arrives
    await new Promise((resolve) => setTimeout(resolve, 30));

    // Now the late 409 arrives AFTER configBusy already returned to false!
    firstLocalePatchDeferred.reject(new ApiClientError(409, 'writeInProgress'));

    // App MUST immediately retry PATCH { locale: 'zh-CN' } once and converge (total 2 calls, no loop)
    await waitFor(() => expect(localePatches).toEqual(['zh-CN', 'zh-CN']));
    expect(document.documentElement.lang).toBe('zh-CN');
  });

  /* =========================================================================
     B2: ModalDialog sets closedby="none" while non-dismissible, self-heals on native close, and allows subsequent modal open
     ========================================================================= */
  it('B2: sets closedby=none during execution, self-heals if native close fires (double Escape), keeps receipt visible, and reopens next operation', async () => {
    const execDeferred = deferred<CliReceipt<LifecycleData>>();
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
    const executeLifecycle = vi.fn(() => execDeferred.promise);
    const onClose = vi.fn();
    const onCompleted = vi.fn(async () => {});

    const op1: PendingOperationSpec = {
      kind: 'lifecycle',
      title: 'Confirm installation',
      summary: 'official/demo',
      request: { action: 'install', plugins: ['official/demo'], scope: 'user', context: 'user' },
    };
    const op2: PendingOperationSpec = {
      kind: 'lifecycle',
      title: 'Confirm removal',
      summary: 'official/demo',
      request: { action: 'remove', plugins: ['official/demo'], scope: 'user', context: 'user' },
    };

    const apiClient = { previewLifecycle, executeLifecycle } as unknown as ApiClient;

    const { rerender } = render(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={op1}
        locale="en"
        apiClient={apiClient}
        onClose={onClose}
        onCompleted={onCompleted}
        onRetryTargets={vi.fn()}
      />,
    );

    const confirmBtn = await screen.findByRole('button', { name: 'Confirm & run' });
    const dialog = screen.getByRole('dialog') as HTMLDialogElement;
    expect(dialog.getAttribute('closedby')).toBe('closerequest');

    fireEvent.click(confirmBtn);
    await screen.findByText('Running…');
    expect(dialog.getAttribute('closedby')).toBe('none');

    // Simulate browser CloseWatcher uncancelable 2nd Escape forcing native close
    dialog.removeAttribute('open');
    expect(dialog.open).toBe(false);
    fireEvent(dialog, new Event('close'));

    // ModalDialog MUST self-heal immediately back to open:true and NEVER call onClose
    expect(dialog.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    // Resolve execution -> receipt is visible and dialog becomes dismissible again
    execDeferred.resolve({
      exitCode: 0,
      result: { schemaVersion: 2, command: 'plugin.install', status: 'success', data: {}, diagnostics: [], nextActions: [] },
    });

    expect(await screen.findByText('Completed')).toBeTruthy();
    expect(dialog.open).toBe(true);
    expect(dialog.getAttribute('closedby')).toBe('closerequest');

    // Close first modal (footer Close button) and open a second operation -> second dialog MUST open cleanly
    const closeBtns = screen.getAllByRole('button', { name: 'Close' });
    fireEvent.click(closeBtns[closeBtns.length - 1]!);
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={null}
        locale="en"
        apiClient={apiClient}
        onClose={onClose}
        onCompleted={onCompleted}
        onRetryTargets={vi.fn()}
      />,
    );
    expect(screen.queryByRole('dialog')).toBeNull();

    rerender(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={op2}
        locale="en"
        apiClient={apiClient}
        onClose={onClose}
        onCompleted={onCompleted}
        onRetryTargets={vi.fn()}
      />,
    );
    const dialog2 = (await screen.findByRole('dialog')) as HTMLDialogElement;
    expect(dialog2.open).toBe(true);
    expect(await within(dialog2).findByRole('button', { name: 'Confirm & run' })).toBeTruthy();
  });

  it('B2-sync: updates closedby synchronously at DOM commit before MutationObserver fires and restores focus on close', async () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Trigger';
    document.body.append(trigger);
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    const execDeferred = deferred<CliReceipt<LifecycleData>>();
    const apiClient = {
      previewLifecycle: vi.fn(async () => ({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.install',
          status: 'success' as const,
          data: { dryRun: true },
          diagnostics: [],
          nextActions: [],
        },
      })),
      executeLifecycle: vi.fn(() => execDeferred.promise),
    } as unknown as ApiClient;

    const op: PendingOperationSpec = {
      kind: 'lifecycle',
      title: 'Confirm installation',
      summary: 'official/demo',
      request: { action: 'install', plugins: ['official/demo'], scope: 'user', context: 'user' },
    };

    try {
      const { container, rerender } = render(
        <OperationProgressModal
          pluginDisplayNames={undefined}
          operation={op}
          locale="en"
          apiClient={apiClient}
          onClose={vi.fn()}
          onCompleted={vi.fn(async () => {})}
          onRetryTargets={vi.fn()}
        />,
      );

      const confirmBtn = await screen.findByRole('button', { name: 'Confirm & run' });
      const dialog = screen.getByRole('dialog') as HTMLDialogElement;
      fireEvent.click(confirmBtn);
      await screen.findByText('Running…');
      expect(dialog.getAttribute('closedby')).toBe('none');

      // Capture closedby inside the MutationObserver microtask at the exact DOM commit of 'Completed'
      // (before React schedules passive useEffect flush).
      const observedAtCommit = new Promise<string | null>((resolve) => {
        const observer = new MutationObserver(() => {
          if (container.textContent?.includes('Completed')) {
            observer.disconnect();
            resolve(dialog.getAttribute('closedby'));
          }
        });
        observer.observe(container, { childList: true, subtree: true, characterData: true });
      });

      execDeferred.resolve({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'plugin.install', status: 'success', data: {}, diagnostics: [], nextActions: [] },
      });

      expect(await observedAtCommit).toBe('closerequest');

      rerender(
        <OperationProgressModal
          pluginDisplayNames={undefined}
          operation={null}
          locale="en"
          apiClient={apiClient}
          onClose={vi.fn()}
          onCompleted={vi.fn(async () => {})}
          onRetryTargets={vi.fn()}
        />,
      );
      expect(document.activeElement).toBe(trigger);
    } finally {
      trigger.remove();
    }
  });

  /* =========================================================================
     B4: KV blank key & duplicate key across section switching NEVER silently delete entries
     ========================================================================= */
  it('B4: blocks saving blank KV keys and preserves incomplete/duplicate KV rows and errors across section switches', async () => {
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
                note: {
                  type: 'string',
                  title: 'Note',
                  default: 'hello',
                },
              },
              presentation: {
                groups: [
                  { id: 'weights-sec', title: 'Weights Section', fields: ['weights'] },
                  { id: 'other-sec', title: 'Other Section', fields: ['note'] },
                ],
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
                { key: 'note', valueState: 'configured', effectiveValue: 'hello', sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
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

    // Path 1: Clear existing key 'x' -> MUST show blank-key error, keep value '2', and BLOCK Save (never silently drop 'x')!
    fireEvent.change(keyInputs[0]!, { target: { value: '' } });
    expect(screen.getByText(/Key cannot be empty/i)).toBeTruthy();
    expect((screen.getAllByPlaceholderText('Value') as HTMLInputElement[]).map((i) => i.value)).toEqual(['2', '4']);

    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();

    // Switch to Other Section and try saving -> MUST still block and jump back with blank row preserved!
    fireEvent.click(screen.getByRole('tab', { name: /Other Section/i }));
    await screen.findByLabelText('Note');
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();

    const returnedKeysAfterBlank = (await screen.findAllByPlaceholderText('Key')) as HTMLInputElement[];
    const returnedValsAfterBlank = screen.getAllByPlaceholderText('Value') as HTMLInputElement[];
    expect(returnedKeysAfterBlank.map((i) => i.value)).toEqual(['', 'y']);
    expect(returnedValsAfterBlank.map((i) => i.value)).toEqual(['2', '4']);
    expect(screen.getByText(/Key cannot be empty/i)).toBeTruthy();

    // Path 2: Type 'y' to create duplicate key -> switch section and return -> BOTH rows & errors MUST remain!
    fireEvent.change(returnedKeysAfterBlank[0]!, { target: { value: 'y' } });
    expect(screen.getAllByText(/Duplicate key/i)).toHaveLength(2);

    fireEvent.click(screen.getByRole('tab', { name: /Other Section/i }));
    await screen.findByLabelText('Note');
    fireEvent.click(screen.getByRole('tab', { name: /Weights Section/i }));

    const returnedKeysAfterDup = (await screen.findAllByPlaceholderText('Key')) as HTMLInputElement[];
    const returnedValsAfterDup = screen.getAllByPlaceholderText('Value') as HTMLInputElement[];
    expect(returnedKeysAfterDup.map((i) => i.value)).toEqual(['y', 'y']);
    expect(returnedValsAfterDup.map((i) => i.value)).toEqual(['2', '4']);
    expect(screen.getAllByText(/Duplicate key/i)).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();

    // Fix key to 'z' -> Save succeeds with BOTH entries preserved ({ z: 2, y: 4 })
    fireEvent.change(returnedKeysAfterDup[0]!, { target: { value: 'z' } });
    expect(screen.queryByText(/Duplicate key/i)).toBeNull();
    expect(screen.queryByText(/Key cannot be empty/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'math',
      expect.objectContaining({
        context: 'user',
        layers: { common: { set: { weights: { z: 2, y: 4 } } } },
        apply: false,
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });
});
