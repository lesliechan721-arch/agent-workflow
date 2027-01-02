import { cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, type ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { buildReceiptBanner, sanitizeValueForPatch } from '../src/features/config/configEngine.ts';
import { ConfigWorkspace } from '../src/features/config/ConfigWorkspace.tsx';
import type { ConfigSchemaField } from '../src/features/config/configTypes.ts';
import { OperationProgressModal, type PendingOperationSpec } from '../src/features/lifecycle/OperationProgressModal.tsx';
import { OnboardingFlow } from '../src/features/onboarding/OnboardingFlow.tsx';
import { PluginsGridView } from '../src/features/plugins/PluginsGridView.tsx';
import { SourcesView } from '../src/features/sources/SourcesView.tsx';
import type {
  CliReceipt,
  LifecycleData,
  PluginStatusData,
  SourceStatusEntry,
  TargetAvailabilityEntry,
} from '../src/types.ts';
import { buildPluginSummaries } from '../src/utils/pluginStatus.ts';

const TARGETS: TargetAvailabilityEntry[] = [
  { id: 'codex', selected: true, availability: 'available' },
  { id: 'claude', selected: true, availability: 'available' },
];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSimpleConfig(endpointVal: string, otherVal = 'original', tokenConfigured = true) {
  const fields: Record<string, ConfigSchemaField> = {
    endpoint: { type: 'string', title: 'Endpoint', default: 'https://default.example.com' },
    other: { type: 'string', title: 'Other', default: 'original' },
    apiToken: { type: 'string', title: 'API Token', sensitive: true, validation: { minLength: 4 } },
  };
  return {
    schema: {
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.schema',
        status: 'success' as const,
        data: { fields },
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
            {
              key: 'endpoint',
              valueState: 'configured',
              effectiveValue: endpointVal,
              sourceLayer: 'common',
              storedSourceLayer: 'common',
              canUnset: true,
            },
            {
              key: 'other',
              valueState: 'configured',
              effectiveValue: otherVal,
              sourceLayer: 'common',
              storedSourceLayer: 'common',
              canUnset: true,
            },
            {
              key: 'apiToken',
              valueState: tokenConfigured ? 'configured' : 'unset',
              effectiveValue: tokenConfigured ? '[redacted]' : null,
              sourceLayer: tokenConfigured ? 'common' : null,
              storedSourceLayer: tokenConfigured ? 'common' : undefined,
              canUnset: tokenConfigured,
            },
          ],
        },
        diagnostics: [],
        nextActions: [],
      },
    },
  };
}

describe('Round 1 regression fixes (R1-F1 through R1-F8)', () => {
  afterEach(() => cleanup());

  /* =========================================================================
     R1-F1: Cross-layer & cross-operation confirmation mismatch + stale receipt
     ========================================================================= */
  it('R1-F1a: locks layer switch and draft editing while ConfigWorkspace write is in flight, and freezes confirmation payload', async () => {
    const firstPatch = deferred<CliReceipt>();
    const secondPatch = deferred<CliReceipt>();
    const previewPluginConfigPatch = vi.fn(() => firstPatch.promise);
    const patchPluginConfig = vi.fn((_s: string, _p: string, _body: Record<string, unknown>) => secondPatch.promise);

    const apiClient = {
      getPluginConfig: vi.fn(async (_s: string, _p: string, _ctx: unknown, _loc: string, platform?: string) =>
        makeSimpleConfig(platform === 'codex' ? 'codex-override' : 'common-value'),
      ),
      postPluginConfigSuggestions: vi.fn(),
      previewPluginConfigPatch,
      patchPluginConfig,
      applyPluginConfig: vi.fn(),
      resetPluginConfig: vi.fn(),
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    const endpointInput = (await screen.findByLabelText('Endpoint')) as HTMLInputElement;
    const layerButton = screen.getByRole('button', { name: /^Codex/ }) as HTMLButtonElement;

    fireEvent.change(endpointInput, { target: { value: 'new-common' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save & apply' }));

    // While in flight: layer selector and field input must be disabled and ignore edits/switches!
    expect(layerButton.disabled).toBe(true);
    expect(endpointInput.matches(':disabled')).toBe(true);
    fireEvent.click(layerButton);
    fireEvent.change(endpointInput, { target: { value: 'new-codex' } });
    expect(screen.getByRole('button', { name: /^Shared settings/, pressed: true })).toBeTruthy();
    expect(endpointInput.value).toBe('new-common');

    // Resolve the dry run with a required confirmation
    firstPatch.resolve({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success',
        data: {
          confirmation: {
            required: true,
            provided: false,
            effects: [{ code: 'shared', message: 'Affects shared layer', impact: 'shared' }],
          },
        },
        diagnostics: [{ code: 'confirmationRequired', severity: 'warning', message: 'Confirm' }],
        nextActions: [],
      },
    });

    const dialog = await screen.findByRole('dialog');
    // Confirming must send the exact frozen payload from the original request (common layer, new-common)
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Confirm save & apply' }));
    expect(layerButton.disabled).toBe(true);
    expect(endpointInput.matches(':disabled')).toBe(true);
    expect(previewPluginConfigPatch).toHaveBeenCalledOnce();
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledOnce());
    expect(patchPluginConfig).toHaveBeenNthCalledWith(
      1,
      'official',
      'demo',
      expect.objectContaining({
        context: 'user',
        layers: { common: { set: { endpoint: 'new-common' } } },
        apply: true,
        yes: true,
      }), expect.any(AbortSignal), expect.any(Function),
    );
    const secondPayload = patchPluginConfig.mock.calls[0]![2] as Record<string, unknown>;
    expect(secondPayload.platform).toBeUndefined();

    secondPatch.resolve({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success',
        data: { configWrite: 'succeeded', apply: { state: 'succeeded', rootResults: [] } },
        diagnostics: [],
        nextActions: [],
      },
    });
    await screen.findByText('Saved and applied to all Agents');
  });

  it('R1-F1b: OperationProgressModal aborts manual re-preview on close/switch and discards late preview & execution receipts', async () => {
    const aPreview1 = deferred<CliReceipt<LifecycleData>>();
    const aPreview2 = deferred<CliReceipt<LifecycleData>>();
    const bPreview1 = deferred<CliReceipt<LifecycleData>>();
    // Both initial mounts request A. Only the live request may display its receipt.
    const previewLifecycle = vi.fn((_req: unknown, _signal?: AbortSignal) => aPreview1.promise);
    const aExec = deferred<CliReceipt<LifecycleData>>();
    const bPreview2 = deferred<CliReceipt<LifecycleData>>();
    const executeLifecycle = vi.fn(() => aExec.promise);
    const apiClient = { previewLifecycle, executeLifecycle } as unknown as ApiClient;

    const opA: PendingOperationSpec = {
      kind: 'lifecycle',
      title: 'Op A',
      summary: 'official/alpha',
      request: { action: 'install', plugins: ['official/alpha'], scope: 'user', context: 'user' },
    };
    const opB: PendingOperationSpec = {
      kind: 'lifecycle',
      title: 'Op B',
      summary: 'official/beta',
      request: { action: 'install', plugins: ['official/beta'], scope: 'user', context: 'user' },
    };

    const { rerender } = render(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={opA}
        locale="en"
        apiClient={apiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
        onRetryTargets={vi.fn()}
      />,
    );

    expect(previewLifecycle.mock.calls.map(([, signal]) => signal?.aborted)).toEqual([true, false]);
    // First preview of A returns blocked
    aPreview1.resolve({
      exitCode: 3,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'blocked',
        data: { dryRun: true },
        diagnostics: [{ code: 'blockedA', severity: 'error', message: 'A blocked' }],
        nextActions: [],
      },
    });
    expect(await screen.findByText(/blockedA/)).toBeTruthy();
    expect(screen.queryByText(/A blocked/)).toBeNull();

    // User clicks manual "Preview again" on A -> starts aPreview2
    previewLifecycle.mockReturnValueOnce(aPreview2.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    expect(previewLifecycle).toHaveBeenCalledTimes(3);
    const retrySignal = previewLifecycle.mock.lastCall?.[1];
    expect(retrySignal?.aborted).toBe(false);

    // Close modal & switch to Op B while aPreview2 is still in flight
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
    expect(retrySignal?.aborted).toBe(true);

    previewLifecycle.mockReturnValueOnce(bPreview1.promise);
    rerender(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={opB}
        locale="en"
        apiClient={apiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
        onRetryTargets={vi.fn()}
      />,
    );

    // B preview returns blocked
    bPreview1.resolve({
      exitCode: 3,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'blocked',
        data: { dryRun: true },
        diagnostics: [{ code: 'blockedB', severity: 'error', message: 'B blocked' }],
        nextActions: [],
      },
    });
    expect(await screen.findByText(/blockedB/)).toBeTruthy();
    expect(screen.queryByText(/B blocked/)).toBeNull();

    // Now A's manual re-preview resolves late with confirmable success -> MUST be discarded!
    aPreview2.resolve({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'success',
        data: {
          dryRun: true,
          confirmation: {
            required: true,
            provided: false,
            effects: [{ code: 'effA', message: 'Stale effect from A', impact: 'shared' }],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    });

    await waitFor(() => {
      expect(screen.getByText(/blockedB/)).toBeTruthy();
      expect(screen.queryByText(/Stale effect from A/)).toBeNull();
      expect(screen.queryByRole('button', { name: 'Confirm & run' })).toBeNull();
    });

    // Also verify late execution receipt from Op A does not leak into Op B
    previewLifecycle.mockResolvedValueOnce({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'success',
        data: { dryRun: true },
        diagnostics: [],
        nextActions: [],
      },
    });
    rerender(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={{ ...opA, title: 'Op A Run' }}
        locale="en"
        apiClient={apiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
        onRetryTargets={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm & run' }));
    expect(executeLifecycle).toHaveBeenCalledTimes(1);

    // Switch to Op B before A's execution finishes
    previewLifecycle.mockReturnValueOnce(bPreview2.promise);
    rerender(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={{ ...opB, title: 'Op B Pending' }}
        locale="en"
        apiClient={apiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
        onRetryTargets={vi.fn()}
      />,
    );
    // Late execution result of Op A resolves -> must NOT turn Op B into "Completed"!
    aExec.resolve({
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
    await waitFor(() => {
      expect(screen.queryByText('Completed')).toBeNull();
      expect(screen.getByRole('button', { name: 'Checking…' }).matches(':disabled')).toBeTruthy();
    });
  });

  /* =========================================================================
     R1-F2: OnboardingFlow confirmation & HTTP 200 CLI business failures
     ========================================================================= */
  it('R1-F2: does not advance on target.set CLI failure, does not execute on blocked preview, and requires explicit confirmation before yes:true', async () => {
    const setTargets = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 2,
        result: {
          schemaVersion: 2,
          command: 'target.set',
          status: 'failed' as const,
          data: {},
          diagnostics: [{ code: 'targetFailed', severity: 'error' as const, message: 'Cannot write target policy.' }],
          nextActions: [],
        },
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'target.set',
          status: 'success' as const,
          data: {},
          diagnostics: [],
          nextActions: [],
        },
      });

    const previewLifecycle = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 3,
        result: {
          schemaVersion: 2,
          command: 'plugin.install',
          status: 'blocked' as const,
          data: { dryRun: true },
          diagnostics: [{ code: 'sourceDamaged', severity: 'error' as const, message: 'Catalog source damaged.' }],
          nextActions: [],
        },
      })
      .mockResolvedValueOnce({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.install',
          status: 'success' as const,
          data: {
            dryRun: true,
            confirmation: {
              required: true,
              provided: false,
              effects: [{ code: 'replaceSharedOutput', impact: 'shared', message: 'Shared files' },
                { code: 'sharedOut', message: 'Replaces shared command output.', impact: 'shared' as const }],
            },
          },
          diagnostics: [],
          nextActions: [],
        },
      });

    const executeLifecycle = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 1,
        result: {
          schemaVersion: 2,
          command: 'plugin.install',
          status: 'failed' as const,
          data: {},
          diagnostics: [{ code: 'installBoom', severity: 'error' as const, message: 'Install failed on disk.' }],
          nextActions: [],
        },
      });

    const patchUiState = vi.fn(async () => ({
      uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
      projects: [],
      activeProjectRoot: null,
    }));
    const onCompleted = vi.fn(async () => {});

    const apiClient = { setTargets, previewLifecycle, executeLifecycle, patchUiState } as unknown as ApiClient;

    render(
      <OnboardingFlow
        locale="en"
        targets={[{ id: 'codex', selected: false, availability: 'available' }]}
        targetsLoading={false}
        recommendedPlugins={[
          { pluginId: 'official/decision-kit', sourceId: 'official', name: 'decision-kit', version: '1.0.0', displayName: 'Decision Kit' },
        ]}
        apiClient={apiClient}
        onToggleLocale={vi.fn()}
        onCompleted={onCompleted}
      />,
    );

    // Step 1 fails with HTTP 200 status=failed -> stays on Step 1 & shows diagnostic
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect((await screen.findByText(/Cannot write target policy/)).closest('details')?.open).toBe(false);
    expect(screen.getByText('Step 1 of 2')).toBeTruthy();
    expect(patchUiState).not.toHaveBeenCalled();

    // Retry Step 1 -> succeeds and moves to Step 2
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Step 2 of 2')).toBeTruthy();

    // Select plugin and click install -> preview returns blocked -> must NOT call executeLifecycle or dismiss!
    fireEvent.click(screen.getByRole('button', { name: /Decision Kit/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Install selected & continue' }));
    expect((await screen.findByText(/Catalog source damaged/)).closest('details')?.open).toBe(false);
    expect(executeLifecycle).not.toHaveBeenCalled();
    expect(patchUiState).not.toHaveBeenCalled();

    // Retry -> preview returns confirmation.required=true -> MUST NOT execute silently; MUST show confirmation dialog!
    fireEvent.click(screen.getByRole('button', { name: 'Install selected & continue' }));
    const confirmDialog = await screen.findByRole('dialog');
    const warning = within(confirmDialog).getByText('Additional impact');
    const plugin = within(confirmDialog).getByText('Decision Kit');
    const routine = within(confirmDialog).getByRole('button', { name: /Routine changes/, expanded: false });
    expect(warning.compareDocumentPosition(plugin) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(plugin.compareDocumentPosition(routine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(confirmDialog).getByText(/Replaces shared command output/).closest('details')?.open).toBe(false);
    expect(executeLifecycle).not.toHaveBeenCalled();

    // User confirms -> executes with yes:true -> execute returns HTTP 200 status=failed -> MUST NOT dismiss onboarding!
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Confirm & run' }));
    await waitFor(() => {
      expect(executeLifecycle).toHaveBeenCalledWith(expect.objectContaining({ yes: true }));
    });
    expect((await screen.findByText(/Install failed on disk/)).closest('details')?.open).toBe(false);
    expect(patchUiState).not.toHaveBeenCalled();
    expect(onCompleted).not.toHaveBeenCalled();
  });

  /* =========================================================================
     R1-F3: Sensitive input cleared on failure / 409 / confirmation cancel
     ========================================================================= */
  it('R1-F3: clears sensitive plaintext after business failure, 409 writeInProgress, and confirmationRequired (requiring re-entry on retry)', async () => {
    const patchPluginConfig = vi
      .fn()
      // 1) business failure
      .mockResolvedValueOnce({
        exitCode: 2,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.patch',
          status: 'failed' as const,
          data: { configWrite: 'failed' },
          diagnostics: [{ code: 'invalidValue', severity: 'error' as const, message: 'Rejected' }],
          nextActions: [],
        },
      })
      // 2) normal save after business failure (must NOT include apiToken!)
      .mockResolvedValueOnce({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.patch',
          status: 'success' as const,
          data: { configWrite: 'succeeded', apply: { state: 'skipped', reason: 'notRequested' } },
          diagnostics: [],
          nextActions: [],
        },
      })
      // 3) HTTP 409 writeInProgress
      .mockRejectedValueOnce(new ApiClientError(409, 'writeInProgress'))
      // 4) confirmationRequired on sensitive save
      .mockResolvedValueOnce({
        exitCode: 3,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.patch',
          status: 'blocked' as const,
          data: {
            confirmation: {
              required: true,
              provided: false,
              effects: [{ code: 'shared', message: 'Needs confirm', impact: 'shared' as const }],
            },
          },
          diagnostics: [{ code: 'confirmationRequired', severity: 'warning' as const, message: 'Confirm' }],
          nextActions: [],
        },
      })
      // 5) confirm retry with re-entered secret
      .mockResolvedValueOnce({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.patch',
          status: 'success' as const,
          data: { configWrite: 'succeeded', apply: { state: 'succeeded', rootResults: [] } },
          diagnostics: [],
          nextActions: [],
        },
      });

    const apiClient = {
      getPluginConfig: vi.fn(async () => makeSimpleConfig('https://a.example.com')),
      postPluginConfigSuggestions: vi.fn(),
      previewPluginConfigPatch: vi.fn(async () => ({ result: { status: 'success', data: {} } })),
      patchPluginConfig,
      applyPluginConfig: vi.fn(),
      resetPluginConfig: vi.fn(),
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    await screen.findByLabelText('Endpoint');

    // Case 1: business failure -> wipes secret
    fireEvent.click(screen.getByRole('button', { name: 'Set new value' }));
    fireEvent.change(screen.getByLabelText('New value'), { target: { value: 'secret-one' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await screen.findByText(/Rejected/);
    fireEvent.click(screen.getByText('Close'));
    // Input must be gone (reset to keep)
    expect(screen.queryByLabelText('New value')).toBeNull();

    // Edit normal field and save -> apiToken must NOT be re-sent!
    fireEvent.change(screen.getByLabelText('Endpoint'), { target: { value: 'https://b.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(2));
    expect((patchPluginConfig.mock.calls[1]![2] as { layers: { common: { set?: Record<string, unknown> } } }).layers.common.set).toEqual({
      endpoint: 'https://b.example.com',
    });

    fireEvent.click(await screen.findByText('Close'));
    // Case 2: HTTP 409 -> wipes secret
    fireEvent.click(screen.getByRole('button', { name: 'Set new value' }));
    fireEvent.change(screen.getByLabelText('New value'), { target: { value: 'secret-two' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(3));
    expect(screen.queryByLabelText('New value')).toBeNull();

    fireEvent.click(await screen.findByText('Cancel'));
    // Case 3: confirmationRequired -> wipes form input immediately and requires re-entry in modal
    fireEvent.click(screen.getByRole('button', { name: 'Set new value' }));
    fireEvent.change(screen.getByLabelText('New value'), { target: { value: 'secret-three' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save & apply' }));
    const confirmDialog = await screen.findByRole('dialog');
    fireEvent.click(await within(confirmDialog).findByRole('button', { name: 'Confirm save & apply' }));
    await within(confirmDialog).findByLabelText(/API Token/i);
    // Main form's sensitive input is already wiped (reset to keep)
    expect(screen.queryByLabelText('New value')).toBeNull();
    // Confirm button disabled until user re-enters the sensitive value in the confirm modal
    const confirmBtn = within(confirmDialog).getByRole('button', { name: 'Confirm save & apply' }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
    const reenterInput = within(confirmDialog).getByLabelText(/API Token/i) as HTMLInputElement;
    expect(reenterInput.type).toBe('password');
    fireEvent.change(reenterInput, { target: { value: 'secret-reentered' } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(5));
    expect(patchPluginConfig).toHaveBeenNthCalledWith(
      5,
      'official',
      'demo',
      expect.objectContaining({
        layers: { common: { set: { apiToken: 'secret-reentered' } } },
        apply: true,
        yes: true,
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });

  /* =========================================================================
     R1-F4: Valid Config v5 values preserved (bool[], "" in string[], 1-prop obj, typed KV)
     ========================================================================= */
  it('R1-F4: preserves boolean[], empty strings in string[], edits single-property fixed objects cleanly, and preserves boolean/number KV values', async () => {
    // Unit checks on sanitizeValueForPatch
    expect(
      sanitizeValueForPatch(
        { type: 'array', items: { type: 'boolean' } },
        [false, false],
        true,
      ),
    ).toEqual([false, false]);

    expect(
      sanitizeValueForPatch(
        { type: 'array', items: { type: 'string' } },
        ['', 'edited'],
        true,
      ),
    ).toEqual(['', 'edited']);

    expect(
      sanitizeValueForPatch(
        { type: 'object', additionalProperties: { type: 'boolean' } },
        { featureA: false, featureB: true },
        true,
      ),
    ).toEqual({ featureA: false, featureB: true });

    const schemaFields: Record<string, ConfigSchemaField> = {
      flags: { type: 'array', title: 'Feature Flags', items: { type: 'boolean' } },
      tags: { type: 'array', title: 'Positional Tags', items: { type: 'string' } },
      singleObj: {
        type: 'object',
        title: 'Single Prop Object',
        properties: {
          name: { type: 'string', title: 'Inner Name' },
        },
      },
      boolMap: {
        type: 'object',
        title: 'Boolean Map',
        additionalProperties: { type: 'boolean' },
      },
      numMap: {
        type: 'object',
        title: 'Number Map',
        additionalProperties: { type: 'number' },
      },
    };

    const patchPluginConfig = vi.fn(async (_s: string, _p: string, _body: { set?: Record<string, unknown> }) => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success' as const,
        data: { configWrite: 'succeeded', apply: { state: 'skipped', reason: 'notRequested' } },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const apiClient = {
      getPluginConfig: vi.fn(async () => ({
        schema: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.schema',
            status: 'success' as const,
            data: { fields: schemaFields },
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
                { key: 'flags', valueState: 'configured', effectiveValue: [true, false], sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
                { key: 'tags', valueState: 'configured', effectiveValue: ['', 'test'], sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
                { key: 'singleObj', valueState: 'configured', effectiveValue: { name: 'original' }, sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
                { key: 'boolMap', valueState: 'configured', effectiveValue: { dark: true }, sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
                { key: 'numMap', valueState: 'configured', effectiveValue: { retries: 3 }, sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
              ],
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })),
      postPluginConfigSuggestions: vi.fn(),
      patchPluginConfig,
      applyPluginConfig: vi.fn(),
      resetPluginConfig: vi.fn(),
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/typed"
        sourceId="official"
        pluginName="typed"
        pluginDisplayName="Typed Plugin"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Single-property fixed object MUST NOT render "[object Object]"
    const innerNameInput = (await screen.findByLabelText('Inner Name')) as HTMLInputElement;
    expect(innerNameInput.value).toBe('original');
    expect(screen.queryByDisplayValue('[object Object]')).toBeNull();
    fireEvent.change(innerNameInput, { target: { value: 'updated' } });

    // Boolean array item #1 toggled true -> false keeps boolean[2] = [false, false]
    const flag1 = screen.getByRole('switch', { name: 'Feature Flags #1' });
    expect(flag1.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(flag1);

    // String array keeps leading empty string when editing item #2
    const tag2 = screen.getByLabelText('Positional Tags #2') as HTMLInputElement;
    fireEvent.change(tag2, { target: { value: 'edited' } });

    // Boolean KV toggles true -> false preserving boolean type
    const darkSwitch = screen.getByRole('switch', { name: /Boolean Map.*dark/i });
    fireEvent.click(darkSwitch);

    // Number KV updates preserving number type
    const retriesInput = screen.getByDisplayValue('3') as HTMLInputElement;
    expect(retriesInput.type).toBe('number');
    fireEvent.change(retriesInput, { target: { value: '5' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'typed',
      expect.objectContaining({
        layers: { common: { set: {
          flags: [false, false],
          tags: ['', 'edited'],
          singleObj: { name: 'updated' },
          boolMap: { dark: false },
          numMap: { retries: 5 },
        } } },
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });

  /* =========================================================================
     R1-F5: Status unknown, apply skipped, no-op ready, remove retry only:outputs
     ========================================================================= */
  it('R1-F5a: distinguishes unreadable status from uninstalled, reports skipped apply honestly, renders no-op as up to date, and sets only:outputs on remove retry', async () => {
    // 1) pluginStatus + PluginsGridView: null roots/inventory -> statusUnknown, NOT Install / empty Installed
    const damagedStatus: PluginStatusData = {
      context: 'user',
      requirements: {
        state: 'invalid',
        declarations: [{ scope: 'user', state: 'invalid', roots: null }],
      },
      inventory: null,
    };
    const summaries = buildPluginSummaries(
      [{ pluginId: 'official/demo', sourceId: 'official', name: 'demo', version: '1.0.0', displayName: 'Demo' }],
      damagedStatus,
      'user',
      { status: 'partial', diagnostics: [{ code: 'pluginIntentStateInvalid', severity: 'error', message: 'Intent file damaged.' }] },
    );
    expect(summaries[0]?.visualState).toBe('unknown');

    const { rerender: rerenderGrid } = render(
      <PluginsGridView

        locale="en"
        activeContext="user"
        apiClient={{} as ApiClient}
        summaries={summaries}
        loading={false}
        hasNoTargets={false}
        statusUnreadable
        statusDiagnostics={[{ code: 'pluginIntentStateInvalid', severity: 'error', message: 'Intent file damaged.' }]}
        onRefreshStatus={vi.fn()}
        onOperation={vi.fn()} onOpenDetail={vi.fn()}
        onCheckUpdates={vi.fn()}
        onSyncAll={vi.fn()}

        onGoAgents={vi.fn()}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Status unknown' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Issues to resolve.*1/, expanded: false }));
    expect(screen.getByRole('region', { name: 'Get help from an Agent' }).textContent).toContain('pluginIntentStateInvalid');
    expect(screen.getByText(/Intent file damaged/).closest('details')?.open).toBe(false);

    rerenderGrid(
      <PluginsGridView

        locale="en"
        activeContext="user"
        apiClient={{} as ApiClient}
        summaries={[]}
        loading={false}
        hasNoTargets={false}
        statusUnreadable
        statusDiagnostics={[{ code: 'pluginIntentStateInvalid', severity: 'error', message: 'Intent file damaged.' }]}
        onRefreshStatus={vi.fn()}
        onOperation={vi.fn()} onOpenDetail={vi.fn()}
        onCheckUpdates={vi.fn()}
        onSyncAll={vi.fn()}

        onGoAgents={vi.fn()}
      />,
    );
    expect(screen.queryByText('No plugins installed here yet')).toBeNull();
    expect(screen.getByText('Installation status unavailable')).toBeTruthy();
    cleanup();

    // 2) buildReceiptBanner: apply.state === 'skipped' must NOT be 'saved-applied'
    const skippedBanner = buildReceiptBanner(
      {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.patch',
          status: 'success',
          data: {
            configWrite: 'succeeded',
            apply: { state: 'skipped', reason: 'noVisibleTarget' },
          },
          diagnostics: [],
          nextActions: [],
        },
      },
      'save-and-apply',
    );
    expect(skippedBanner.kind).toBe('saved-skipped');
    expect(skippedBanner.applyReason).toBe('noVisibleTarget');

    // 3) OperationProgressModal: execution === 'no-op' with root ready -> NOT "Unconfirmed"
    const previewLifecycle = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.sync',
        status: 'success' as const,
        data: { dryRun: true },
        diagnostics: [],
        nextActions: [],
      },
    }));
    const executeLifecycle = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.sync',
          status: 'success' as const,
          data: {
            nodeResults: [
              { pluginId: 'official/demo', target: 'codex' as const, scope: 'user' as const, execution: 'no-op' as const },
            ],
            rootResults: [
              { pluginId: 'official/demo', requirementScope: 'user' as const, target: 'codex' as const, summary: 'ready' as const, satisfaction: 'satisfied' as const, blockerCodes: [] },
            ],
          },
          diagnostics: [],
          nextActions: [],
        },
      })
      .mockResolvedValueOnce({
        exitCode: 4,
        result: {
          schemaVersion: 2,
          command: 'plugin.remove',
          status: 'partial' as const,
          data: {
            nodeResults: [
              { pluginId: 'official/demo', target: 'generic' as const, scope: 'user' as const, execution: 'failed' as const },
            ],
            remainingTargets: [{ pluginId: 'official/demo', target: 'generic' as const, scope: 'user' as const }],
          },
          diagnostics: [{ code: 'removeFailed', severity: 'error' as const, message: 'Failed removing generic.' }],
          nextActions: [],
        },
      });

    const apiClient = { previewLifecycle, executeLifecycle } as unknown as ApiClient;
    const onRetryTargets = vi.fn();

    const { rerender } = render(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={{
          kind: 'lifecycle',
          title: 'Sync',
          summary: 'official/demo',
          request: { action: 'sync', plugins: ['official/demo'], context: 'user' },
        }}
        locale="en"
        apiClient={apiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
        onRetryTargets={onRetryTargets}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm & run' }));
    await screen.findByText('Completed');
    expect(screen.queryByText('Unconfirmed')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /View details.*1/, expanded: false }));
    expect(screen.getByText(/Up to date/i)).toBeTruthy();

    // 4) OperationProgressModal: remove target retry MUST include only: 'outputs'
    rerender(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={{
          kind: 'lifecycle',
          title: 'Remove',
          summary: 'official/demo',
          request: { action: 'remove', deleteConfig: true, plugins: ['official/demo'], scope: 'user', context: 'user' },
        }}
        locale="en"
        apiClient={apiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
        onRetryTargets={onRetryTargets}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Confirm & run' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry failed targets' }));
    expect(onRetryTargets.mock.calls[0]?.[0].request.deleteConfig).toBeUndefined();
    expect(onRetryTargets).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          action: 'remove',
          only: 'outputs',
          targets: ['generic'],
        }),
      }),
    );
  });

  /* =========================================================================
     R1-F6: SourcesView shared concurrency<=2 + abort, update UI, defaultRef, digest detection
     ========================================================================= */
  it('R1-F6: enforces shared <=2 concurrency & abort across single+batch checks, supports edit/update, sends defaultRef:true for empty Git ref, and detects same-version digest changes', async () => {
    let active = 0;
    let peak = 0;
    const activeSignals: Array<{ id: string; signal?: AbortSignal }> = [];
    const resolvers = new Map<string, () => void>();

    const checkSource = vi.fn((id: string, signal?: AbortSignal) => {
      active += 1;
      peak = Math.max(peak, active);
      activeSignals.push({ id, signal });
      return new Promise((resolve, reject) => {
        resolvers.set(id, () => {
          active -= 1;
          resolve({
            exitCode: 0,
            result: {
              schemaVersion: 2,
              command: 'source.status',
              status: 'success',
              data: {
                remote: [
                  {
                    sourceId: id,
                    checked: true,
                    outcome: 'checked',
                    candidate: {
                      catalogVersion: '1.0.0',
                      snapshotDigest: id === 's1' ? 'sha256:new-digest' : 'sha256:same',
                    },
                    impact: id === 's1' ? { changes: { changed: ['s1/p1'], added: [], removed: [] } } : { changes: { changed: [], added: [], removed: [] } },
                  },
                ],
              },
              diagnostics: [],
              nextActions: [],
            },
          });
        });
        signal?.addEventListener('abort', () => {
          active -= 1;
          reject(new DOMException('Aborted', 'AbortError'));
        });
      });
    });

    const onRequestSourceMutation = vi.fn();
    const sources: SourceStatusEntry[] = [
      {
        sourceId: 's1',
        catalogVersion: '1.0.0',
        active: { snapshotDigest: 'sha256:old-digest' },
        configMatchesActive: true,
        configuration: { id: 's1', type: 'path', path: '/tmp/cat', primary: true, autoCheck: true },
      },
      {
        sourceId: 's2',
        catalogVersion: '1.0.0',
        active: { snapshotDigest: 'sha256:same' },
        configMatchesActive: true,
        configuration: { id: 's2', type: 'git', url: 'https://example.com/s2.git', refPolicy: { type: 'explicit', ref: 'main' }, autoCheck: true },
      },
      {
        sourceId: 's3',
        catalogVersion: '1.0.0',
        active: { snapshotDigest: 'sha256:same' },
        configMatchesActive: true,
        configuration: { id: 's3', type: 'git', url: 'https://example.com/s3.git', refPolicy: { type: 'cliChannel' }, autoCheck: true },
      },
    ];

    const { unmount } = render(
      <SourcesView
        locale="en"
        commands={[]}
        apiClient={{ checkSource } as unknown as ApiClient}
        sources={sources}
        primarySourceId="s1"
        loading={false}
        onRequestSourceMutation={onRequestSourceMutation}
        onCopyText={vi.fn()}
      />,
    );

    // Click single "Check updates" on s1, s2, AND s3 -> shared pool caps in-flight concurrency <= 2!
    const checkButtons = screen.getAllByRole('button', { name: 'Check updates' });
    fireEvent.click(checkButtons[0]!);
    fireEvent.click(checkButtons[1]!);
    fireEvent.click(checkButtons[2]!);
    await waitFor(() => expect(checkSource).toHaveBeenCalledTimes(2));
    expect(peak).toBeLessThanOrEqual(2);
    // Cancel check button is available even for single-source checks
    expect(screen.getByRole('button', { name: 'Cancel check' })).toBeTruthy();

    // Resolve s1 -> s3 starts (still peak <= 2) AND s1 (same catalogVersion 1.0.0, different snapshotDigest + impact.changes) shows Update available & Activate update!
    resolvers.get('s1')?.();
    await waitFor(() => expect(checkSource).toHaveBeenCalledTimes(3));
    expect(peak).toBeLessThanOrEqual(2);
    expect(await screen.findByText(/Update available/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Activate update' })).toBeTruthy();

    // Add Git source with empty ref -> MUST send defaultRef: true
    fireEvent.click(screen.getByRole('button', { name: 'Add plugin source' }));
    fireEvent.change(screen.getByLabelText('Source ID'), { target: { value: 'my-git' } });
    fireEvent.change(screen.getByLabelText('Git URL'), { target: { value: 'https://example.com/cat.git' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check & add' }));
    expect(onRequestSourceMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'add',
        id: 'my-git',
        git: 'https://example.com/cat.git',
        defaultRef: true,
      }),
    );

    // Edit existing Git source (s2) -> submits action: 'update' with defaultRef: true when ref cleared
    const editButtons = screen.getAllByRole('button', { name: 'Edit' });
    fireEvent.click(editButtons[1]!);
    const refInput = screen.getByLabelText(/Branch or tag/i) as HTMLInputElement;
    expect(refInput.value).toBe('main');
    fireEvent.change(refInput, { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: /Check & save/i }));
    expect(onRequestSourceMutation).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'update',
        id: 's2',
        git: 'https://example.com/s2.git',
        defaultRef: true,
      }),
    );

    // Unmount aborts ALL active checks (including any single-source check)
    unmount();
    expect(activeSignals.every((s) => s.signal !== undefined)).toBe(true);
    expect(activeSignals.filter((s) => s.id === 's2' || s.id === 's3').every((s) => s.signal?.aborted)).toBe(true);
  });

  /* =========================================================================
     R1-F7 & R1-F8: Startup warning, locale refresh dirty-only merge, title re-localization, sidebar dirty guard
     ========================================================================= */
  it('R1-F7 & R1-F8: displays startup allProjectsPinned warning, re-localizes config title, merges only dirtyKeys on locale switch, and guards sidebar nav when dirty', async () => {
    let otherBackendValue = 'original';
    const patchPluginConfig = vi.fn(async (_s: string, _p: string, _body: { set?: Record<string, unknown> }) => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success' as const,
        data: { configWrite: 'succeeded', apply: { state: 'skipped', reason: 'notRequested' } },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const apiClient = {
      getBootstrap: vi.fn(async () => ({
        cwd: '/tmp/repo-31',
        uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
        projects: [],
        activeProjectRoot: null,
        warning: 'allProjectsPinned',
        cli: { version: '0.1.0', capabilities: [], upgradeState: { kind: 'none' as const } },
      })),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'target.list', status: 'success' as const, data: { availability: TARGETS }, diagnostics: [], nextActions: [] },
      })),
      getPlugins: vi.fn(async (_ctx: unknown, loc: 'zh-CN' | 'en') => ({
        list: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.list',
            status: 'success' as const,
            data: {
              items: [
                {
                  pluginId: 'official/demo',
                  sourceId: 'official',
                  name: 'demo',
                  kind: 'host' as const,
                  version: '1.0.0',
                  displayName: loc === 'en' ? 'Demo Plugin' : '演示插件',
                  shortDescription: loc === 'en' ? 'Demo desc' : '演示描述',
                },
              ],
            },
            diagnostics: [],
            nextActions: [],
          },
        },
        status: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.status',
            status: 'success' as const,
            data: {
              requirements: { state: 'valid', declarations: [{ scope: 'user' as const, state: 'valid', roots: ['official/demo'] }] },
              inventory: [],
            },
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
            data: { pluginId: 'official/demo', sourceId: 'official', name: 'demo', kind: 'host' as const, version: '1.0.0', displayName: 'Demo Plugin', config: { available: true } },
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
      getPluginConfig: vi.fn(async () => makeSimpleConfig('A', otherBackendValue)),
      patchPluginConfig,
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      patchUiState: vi.fn(async (patch: { locale?: 'zh-CN' | 'en' }) => ({
        uiState: { schemaVersion: 1 as const, locale: patch.locale ?? 'en', onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
        projects: [],
        activeProjectRoot: null,
      })),
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token-1234567890" />);

    // R1-F7: Startup allProjectsPinned warning MUST be displayed
    expect(await screen.findByText(/All 30 recent project slots are pinned/i)).toBeTruthy();

    // Open ConfigWorkspace for Demo Plugin
    fireEvent.click(await screen.findByRole('button', { name: /Demo Plugin/i }));
    fireEvent.click(await screen.findByRole('tab', { name: 'Configure' }));
    expect(await screen.findByRole('heading', { name: 'Demo Plugin' })).toBeTruthy();

    // User edits ONLY endpoint -> 'B', while another process externally updates `other` -> 'changed-externally'
    const endpointInput = (await screen.findByLabelText('Endpoint')) as HTMLInputElement;
    fireEvent.change(endpointInput, { target: { value: 'B' } });
    otherBackendValue = 'changed-externally';

    // Switch language EN -> zh-CN
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Chinese' }));

    expect(screen.queryByLabelText('Endpoint')).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Demo Plugin' })).toBeNull();
    // R1-F8b: Title MUST re-localize to '演示插件'
    expect(await screen.findByRole('heading', { name: '演示插件' })).toBeTruthy();
    // Untouched field `other` must reflect fresh backend value, while edited `endpoint` stays 'B'
    await waitFor(() => {
      expect((screen.getByLabelText('Other') as HTMLInputElement).value).toBe('changed-externally');
      expect((screen.getByLabelText('Endpoint') as HTMLInputElement).value).toBe('B');
    });

    // R1-F8c: Clicking sidebar nav while dirty MUST open discard confirmation dialog instead of silently leaving!
    fireEvent.click(screen.getByRole('button', { name: '插件' }));
    const navDialog = await screen.findByRole('dialog');
    expect(within(navDialog).getByText('配置有未保存的修改')).toBeTruthy();
    // Stay preserves edits
    fireEvent.click(within(navDialog).getByRole('button', { name: '留在此页' }));
    expect((screen.getByLabelText('Endpoint') as HTMLInputElement).value).toBe('B');

    // R1-F8a: Saving now MUST send ONLY { endpoint: 'B' } and MUST NOT overwrite `other`!
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    fireEvent.click(screen.getByRole('button', { name: '确认仅保存' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect((patchPluginConfig.mock.calls[0]![2] as { layers: { common: { set?: Record<string, unknown> } } }).layers.common.set).toEqual({
      endpoint: 'B',
    });
  });

  /* =========================================================================
     R3-B1: App.tsx loadPlugins() race guard + stable activeContext across snapshots
     ========================================================================= */
  it('R3-B1: discards late zh-CN plugin list after switching to EN and avoids duplicate refetch on snapshot activeContext churn', async () => {
    const projectRoot = '/tmp/repo-main';
    const makePluginsResponse = (loc: 'zh-CN' | 'en') => ({
      list: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.list',
          status: 'success' as const,
          data: {
            items: [
              {
                pluginId: 'official/demo',
                sourceId: 'official',
                name: 'demo',
                kind: 'host' as const,
                version: '1.0.0',
                displayName: loc === 'en' ? 'Demo Plugin' : '演示插件',
                shortDescription: loc === 'en' ? 'English description' : '中文简介',
              },
            ],
          },
          diagnostics: [],
          nextActions: [],
        },
      },
      status: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.status',
          status: 'success' as const,
          data: {
            requirements: { state: 'valid', declarations: [] },
            inventory: [],
          },
          diagnostics: [],
          nextActions: [],
        },
      },
    });

    const slowManualZh = deferred<ReturnType<typeof makePluginsResponse>>();
    let zhCallCount = 0;
    const enCalls: Array<{ aborted: boolean }> = [];
    const patchDeferred = deferred<{
      uiState: {
        schemaVersion: 1;
        locale: 'en';
        onboardingDismissed: boolean;
        recentProjects: [];
        activeProjectRoot: string;
      };
      projects: Array<{
        projectRoot: string;
        label: string;
        pinned: boolean;
        lastOpenedAt: string;
        addedVia: 'cli-cwd';
        availability: 'ready';
      }>;
      activeProjectRoot: string;
    }>();

    let onboardingDone = false;
    const apiClient = {
      getBootstrap: vi.fn(async () => ({
        cwd: projectRoot,
        uiState: {
          schemaVersion: 1 as const,
          locale: 'zh-CN' as const,
          onboardingDismissed: onboardingDone,
          recentProjects: [],
          activeProjectRoot: projectRoot,
        },
        projects: [
          {
            projectRoot,
            label: 'repo-main',
            pinned: false,
            lastOpenedAt: '2026-12-16T00:00:00Z',
            addedVia: 'cli-cwd' as const,
            availability: 'ready' as const,
          },
        ],
        activeProjectRoot: projectRoot,
        cli: { version: '0.1.0', capabilities: [], upgradeState: { kind: 'none' as const } },
      })),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'target.list',
          status: 'success' as const,
          data: {
            availability: [
              { id: 'codex' as const, availability: 'available' as const, selected: onboardingDone },
              { id: 'generic' as const, availability: 'available' as const, selected: false },
            ],
          },
          diagnostics: [],
          nextActions: [],
        },
      })),
      setTargets: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'target.set', status: 'success' as const, data: {}, diagnostics: [], nextActions: [] },
      })),
      getPlugins: vi.fn((_ctx: unknown, loc: 'zh-CN' | 'en', signal?: AbortSignal) => {
        if (loc === 'zh-CN') {
          zhCallCount += 1;
          // 1st zh-CN load is initial mount while onboarding; 2nd+ zh-CN load is the delayed post-onboarding load
          if (zhCallCount === 1) {
            return Promise.resolve(makePluginsResponse('zh-CN'));
          }
          return slowManualZh.promise;
        }
        const entry = { aborted: Boolean(signal?.aborted) };
        signal?.addEventListener('abort', () => {
          entry.aborted = true;
        });
        enCalls.push(entry);
        return Promise.resolve(makePluginsResponse('en'));
      }),
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      patchUiState: vi.fn((patch: { onboardingDismissed?: boolean; locale?: 'zh-CN' | 'en' }) => {
        if (patch.onboardingDismissed) {
          onboardingDone = true;
          return Promise.resolve({
            uiState: {
              schemaVersion: 1 as const,
              locale: 'zh-CN' as const,
              onboardingDismissed: true,
              recentProjects: [],
              activeProjectRoot: projectRoot,
            },
            projects: [
              {
                projectRoot,
                label: 'repo-main',
                pinned: false,
                lastOpenedAt: '2026-12-16T00:00:00Z',
                addedVia: 'cli-cwd' as const,
                availability: 'ready' as const,
              },
            ],
            activeProjectRoot: projectRoot,
          });
        }
        return patchDeferred.promise;
      }),
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token-1234567890" />);

    // Complete onboarding (Step 1 -> Step 2 -> skip) -> enters Plugins while post-onboarding zh-CN loadPlugins is in flight
    const continueBtn = await screen.findByRole('button', { name: '下一步' });
    fireEvent.click(continueBtn);
    await screen.findByText('第 2 步，共 2 步');
    const skipBtn = await screen.findByRole('button', { name: '跳过，直接进入' });
    fireEvent.click(skipBtn);

    // Plugins view mounts; immediately toggle locale to EN while slowManualZh is still pending
    await screen.findByRole('heading', { name: '插件' });
    const toggleBtn = await screen.findByRole('button', { name: '切换为英文' });
    fireEvent.click(toggleBtn);

    // EN plugin card arrives first
    expect(await screen.findByText('Demo Plugin')).toBeTruthy();

    // Resolve PATCH /api/ui-state with a brand-new activeContext object reference for the same projectRoot
    patchDeferred.resolve({
      uiState: {
        schemaVersion: 1,
        locale: 'en',
        onboardingDismissed: true,
        recentProjects: [],
        activeProjectRoot: projectRoot,
      },
      projects: [
        {
          projectRoot,
          label: 'repo-main',
          pinned: false,
          lastOpenedAt: '2026-12-16T00:00:00Z',
          addedVia: 'cli-cwd',
          availability: 'ready',
        },
      ],
      activeProjectRoot: projectRoot,
    });
    await new Promise((r) => setTimeout(r, 20));

    // Now the stale in-flight zh-CN response arrives LATE -> MUST NOT overwrite EN cards!
    slowManualZh.resolve(makePluginsResponse('zh-CN'));
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.getByText('Demo Plugin')).toBeTruthy();
    expect(screen.queryByText('演示插件')).toBeNull();
    // Snapshot with identical activeContext projectRoot must NOT have caused a duplicate EN fetch
    expect(enCalls.length).toBe(1);
    expect(enCalls[0]!.aborted).toBe(false);
  });
});
