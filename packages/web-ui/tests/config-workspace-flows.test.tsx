import { cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../src/api/apiClient.ts';
import { ConfigWorkspace } from '../src/features/config/ConfigWorkspace.tsx';
import type { ConfigSchemaField } from '../src/features/config/configTypes.ts';
import type { TargetAvailabilityEntry } from '../src/types.ts';

const TARGETS: TargetAvailabilityEntry[] = [
  { id: 'codex', selected: true, availability: 'available' },
  { id: 'claude', selected: true, availability: 'available' },
];

const SIMPLE_FIELDS: Record<string, ConfigSchemaField> = {
  endpoint: {
    type: 'string',
    title: 'API Endpoint',
    default: 'https://api.example.com',
    suggestions: {
      provider: 'endpoints',
      hint: 'production',
      title: 'Pick endpoint',
    },
  },
  apiToken: {
    type: 'string',
    title: 'API Token',
    sensitive: true,
    validation: { minLength: 4 },
  },
};

function makeConfigResponse(overrides?: {
  tokenConfigured?: boolean;
  endpointVal?: string;
  endpointLayer?: 'default' | 'common' | 'platform';
}) {
  const tokenConfigured = overrides?.tokenConfigured ?? true;
  return {
    schema: {
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.schema',
        status: 'success' as const,
        data: { fields: SIMPLE_FIELDS },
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
              valueState: overrides?.endpointLayer === 'default' ? 'default' : 'configured',
              effectiveValue: overrides?.endpointVal ?? 'https://api.example.com',
              sourceLayer: overrides?.endpointLayer ?? 'default',
              ...(overrides?.endpointLayer && overrides.endpointLayer !== 'default'
                ? { storedSourceLayer: overrides.endpointLayer, canUnset: true }
                : { canUnset: false }),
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

describe('ConfigWorkspace critical operational flows (layer drafts, Save vs Save&Apply, sensitive 3-state, async suggestions, corrupt store)', () => {
  afterEach(() => cleanup());

  it.each([
    ['unconfirmed', 'Unconfirmed', 'Retry apply'],
    ['damaged', 'Failed', 'Retry failed targets'],
  ])('preserves drafts and limits Save & Apply retry to the %s target', async (summary, label, retryLabel) => {
    const getPluginConfig = vi.fn(async () => makeConfigResponse());
    const previewPluginConfigPatch = vi.fn(async () => ({
      exitCode: 0,
      result: {
        status: 'success', diagnostics: [], data: {
          confirmation: { required: true, provided: false, effects: [
            { code: 'replaceSharedOutput', message: 'Updates shared runtime config.', impact: 'shared' },
          ] },
        },
      },
    }));
    const patchPluginConfig = vi.fn(async (_s: string, _p: string, body: Record<string, unknown>) => {
      // 1st call: Save only
      if (body.apply === false) {
        return {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.patch',
            status: 'success' as const,
            data: { configWrite: 'succeeded', apply: { state: 'skipped' } },
            diagnostics: [],
            nextActions: [],
          },
        };
      }
      expect(body.yes).toBe(true);
      return {
        exitCode: 4,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.patch',
          status: 'partial' as const,
          data: {
            configWrite: 'succeeded',
            apply: {
              state: 'partial',
              rootResults: [
                { pluginId: 'official/demo', requirementScope: 'user', target: 'codex', summary: 'ready', blockerCodes: [] },
                { pluginId: 'official/demo', requirementScope: 'user', target: 'claude', summary, blockerCodes: ['probeTimeout'] },
              ],
            },
          },
          diagnostics: [],
          nextActions: [],
        },
      };
    });

    const applyPluginConfig = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.apply',
        status: 'success' as const,
        data: {
          apply: {
            state: 'succeeded',
            rootResults: [
              { pluginId: 'official/demo', requirementScope: 'user', target: 'claude', summary: 'ready', blockerCodes: [] },
            ],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const apiClient = {
      getPluginConfig,
      postPluginConfigSuggestions: vi.fn(),
      patchPluginConfig,
      previewPluginConfigPatch,
      applyPluginConfig,
      resetPluginConfig: vi.fn(),
    } as unknown as ApiClient;

    const onSaved = vi.fn();
    render(
      <ConfigWorkspace activeProfileName="Work"
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo Plugin"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={onSaved}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    const endpointInput = (await screen.findByLabelText('API Endpoint')) as HTMLInputElement;
    // Lightweight plugin omits tab bar
    expect(screen.queryByRole('tablist')).toBeNull();
    // Clean workspace has no unsaved changes region
    expect(screen.queryByRole('region', { name: 'Unsaved changes' })).toBeNull();

    // Edit -> dirty bar appears
    fireEvent.change(endpointInput, { target: { value: 'https://staging.example.com' } });
    expect(screen.getByRole('region', { name: 'Unsaved changes' })).toBeTruthy();

    const footer = within(screen.getByRole('region', { name: 'Unsaved changes' }));
    expect(footer.getByText(/Saving will also update active profile: Work/)).toBeTruthy();
    expect(footer.queryByRole('combobox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Codex/ }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect((await screen.findByLabelText('API Endpoint') as HTMLInputElement).value).toBe('https://staging.example.com');
    fireEvent.click(screen.getByRole('button', { name: /^Shared settings/ }));
    expect((await screen.findByLabelText('API Endpoint') as HTMLInputElement).value).toBe('https://staging.example.com');

    // Save only -> calls apply: false and explicitly reports "Saved, not yet applied"
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    expect(await screen.findByText('Saved, not yet applied')).toBeTruthy();
    expect(onSaved).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Close'));
    const banner = within((await screen.findByText('Saved, not yet applied')).parentElement!);
    expect(banner.getByRole('button', { name: 'Apply now' })).toBeTruthy();
    expect(banner.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'demo',
      expect.objectContaining({
        layers: { common: { set: { endpoint: 'https://staging.example.com' } } },
        apply: false,
      }), expect.any(AbortSignal), expect.any(Function),
    );

    // Edit again and click Save & apply -> confirmation modal -> confirm -> partial receipt + Retry apply
    fireEvent.change(screen.getByLabelText('API Endpoint'), {
      target: { value: 'https://prod.example.com' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save & apply' }));

    const confirmDialog = await screen.findByRole('dialog');
    const impacts = await within(confirmDialog).findByRole('button', { name: /Routine changes.*1/, expanded: false });
    expect(within(confirmDialog).queryByText('Replace shared files')).toBeNull();
    fireEvent.click(impacts);
    expect(within(confirmDialog).getByText('Replace shared files')).toBeTruthy();
    expect(within(confirmDialog).getByText(/Updates shared runtime config/).closest('details')?.open).toBe(false);
    fireEvent.click(within(confirmDialog).getByRole('button', { name: 'Confirm save & apply' }));

    expect(await within(confirmDialog).findByText('Saved, not yet applied')).toBeTruthy();
    const retryBanner = within(within(confirmDialog).getByText('Saved, not yet applied').parentElement!);
    if (summary === 'damaged') expect(retryBanner.getByText('1 failed')).toBeTruthy();
    expect(retryBanner.getByRole('button', { name: retryLabel })).toBeTruthy();
    expect(screen.getByText('Codex · Applied')).toBeTruthy();
    expect(screen.getByText('Claude Code · ' + label)).toBeTruthy();
    expect(previewPluginConfigPatch).toHaveBeenCalledTimes(1);
    expect(patchPluginConfig).toHaveBeenCalledTimes(2);

    // Retry apply targets ONLY the failed/unconfirmed Agent (claude)
    fireEvent.click(screen.getByRole('button', { name: retryLabel }));
    await waitFor(() => {
      expect(applyPluginConfig).toHaveBeenCalledWith(
        'official',
        'demo',
        expect.objectContaining({ targets: ['claude'] }), expect.any(AbortSignal), expect.any(Function),
      );
    });
    expect(await screen.findByText('Saved and applied to all Agents')).toBeTruthy();
  });

  it('handles sensitive:true 3-state editing, wipes input memory on submit, and supports clear override', async () => {
    const getPluginConfig = vi.fn(async () => makeConfigResponse({ tokenConfigured: true }));
    const patchPluginConfig = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success' as const,
        data: { configWrite: 'succeeded' },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const apiClient = {
      getPluginConfig,
      postPluginConfigSuggestions: vi.fn(),
      patchPluginConfig,
      applyPluginConfig: vi.fn(),
      resetPluginConfig: vi.fn(),
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo Plugin"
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

    // Displays redacted configured status, never plaintext
    expect(await screen.findByText('Configured · [redacted]')).toBeTruthy();

    // Switch to "Set new value" -> masked password input
    fireEvent.click(screen.getByRole('button', { name: 'Set new value' }));
    const secretInput = screen.getByLabelText('New value') as HTMLInputElement;
    expect(secretInput.type).toBe('password');
    fireEvent.change(secretInput, { target: { value: 'super-secret-token-999' } });

    // Submit -> sends plaintext in set payload and immediately wipes React memory
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => {
      expect(patchPluginConfig).toHaveBeenCalledWith(
        'official',
        'demo',
        expect.objectContaining({
          layers: { common: { set: { apiToken: 'super-secret-token-999' } } },
          apply: false,
        }), expect.any(AbortSignal), expect.any(Function),
      );
    });

    fireEvent.click(await screen.findByText('Close'));
    // Re-opening "Set new value" must start completely empty (plaintext wiped!)
    fireEvent.click(screen.getByRole('button', { name: 'Set new value' }));
    expect((screen.getByLabelText('New value') as HTMLInputElement).value).toBe('');

    // Clear override sends key in unset
    fireEvent.click(screen.getByRole('button', { name: 'Clear custom setting' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => {
      expect(patchPluginConfig).toHaveBeenCalledWith(
        'official',
        'demo',
        expect.objectContaining({
          layers: { common: { unset: ['apiToken'] } },
          apply: false,
        }), expect.any(AbortSignal), expect.any(Function),
      );
    });
  });

  it('guards async suggestions against stale late responses and never passes locale or alters logical deps on language switch', async () => {
    let resolveFirst!: (val: unknown) => void;
    let resolveSecond!: (val: unknown) => void;
    const postPluginConfigSuggestions = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      );

    const apiClient = {
      getPluginConfig: vi.fn(async () => makeConfigResponse()),
      postPluginConfigSuggestions,
      patchPluginConfig: vi.fn(),
      applyPluginConfig: vi.fn(),
      resetPluginConfig: vi.fn(),
    } as unknown as ApiClient;

    const { rerender } = render(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo Plugin"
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

    const input = await screen.findByLabelText('API Endpoint');
    expect(postPluginConfigSuggestions).not.toHaveBeenCalled();
    fireEvent.focus(input);
    await screen.findByText(/Loading suggestions/);
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(() => expect(postPluginConfigSuggestions).toHaveBeenCalledTimes(1));
    const firstBody = postPluginConfigSuggestions.mock.calls[0]![2] as Record<string, unknown>;
    expect(firstBody.fieldPath).toBe('endpoint');
    expect('locale' in firstBody).toBe(false);

    // Rerender with zh-CN locale while recommendations load -> does NOT fire extra locale-mutated call
    rerender(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo Plugin"
        pluginKind="host"
        activeContext="user"
        locale="zh-CN"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );
    expect(postPluginConfigSuggestions).toHaveBeenCalledTimes(1);

    // Trigger manual refresh -> creates request #2 (aborts #1)
    fireEvent.click(await screen.findByRole('button', { name: '刷新推荐' }));
    expect(postPluginConfigSuggestions).toHaveBeenCalledTimes(2);
    const secondBody = postPluginConfigSuggestions.mock.calls[1]![2] as Record<string, unknown>;
    expect(secondBody).toEqual({ ...firstBody, refresh: true });
    expect(postPluginConfigSuggestions.mock.calls[0]![3].aborted).toBe(true);

    // Resolve request #2 FIRST with fresh data
    resolveSecond({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.suggestions',
        status: 'success',
        data: {
          kind: 'scalar', status: 'ok',
          items: [
            { title: 'Fresh Endpoint', value: 'https://fresh.example.com', description: 'Long details', recommended: true },
            { title: 'localhost', value: 'localhost', description: 'Local details' },
          ],
        },
        diagnostics: [],
        nextActions: [],
      },
    });
    fireEvent.click(await screen.findByRole('combobox', { name: /Pick endpoint/ }));
    const fresh = await screen.findByRole('option', { name: /Fresh Endpoint/ });
    expect(fresh.textContent).toBe('Fresh Endpointhttps://fresh.example.com推荐');
    expect(fresh.querySelector('code')?.textContent).toBe('https://fresh.example.com');
    expect(screen.getByRole('option', { name: /localhost/ }).textContent).toBe('localhost');

    // Now resolve stale request #1 late -> MUST NOT overwrite Fresh Endpoint!
    resolveFirst({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.suggestions',
        status: 'success',
        data: {
          kind: 'scalar', status: 'ok',
          items: [{ title: 'Stale Endpoint', value: 'https://stale.example.com' }],
        },
        diagnostics: [],
        nextActions: [],
      },
    });
    await waitFor(() => {
      expect(screen.getByText('Fresh Endpoint')).toBeTruthy();
      expect(screen.queryByText('Stale Endpoint')).toBeNull();
    });
  });

  it('recovers from corrupted config store with Reset layer and locks command plugins to shared layer only', async () => {
    let corrupted = true;
    const getPluginConfig = vi.fn(async () => {
      if (corrupted) {
        return {
          schema: makeConfigResponse().schema,
          get: {
            exitCode: 3,
            result: {
              schemaVersion: 2,
              command: 'plugin.config.get',
              status: 'blocked' as const,
              data: { fields: [] },
              diagnostics: [{ code: 'configStoreInvalid', severity: 'error' as const, message: 'Corrupted store file.' }],
              nextActions: [],
            },
          },
        };
      }
      return makeConfigResponse();
    });

    const resetPluginConfig = vi.fn(async () => {
      corrupted = false;
      return {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.reset',
          status: 'success' as const,
          data: { resetDisposition: 'deleted' },
          diagnostics: [],
          nextActions: [],
        },
      };
    });

    const apiClient = {
      getPluginConfig,
      postPluginConfigSuggestions: vi.fn(),
      patchPluginConfig: vi.fn(),
      applyPluginConfig: vi.fn(),
      resetPluginConfig,
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/cmd-tool"
        sourceId="official"
        pluginName="cmd-tool"
        pluginDisplayName="Command Tool"
        pluginKind="command"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Command plugin omits platform overlay select
    expect(screen.queryByLabelText('Applies to:')).toBeNull();
    expect(screen.getByText('Standalone command plugins use shared settings only')).toBeTruthy();

    // Corrupted store recovery panel appears instead of broken field editors
    expect(await screen.findByText('Saved configuration is corrupted')).toBeTruthy();
    expect(screen.getByText('configStoreInvalid').closest('details')?.open).toBe(false);
    expect(screen.queryByLabelText('API Endpoint')).toBeNull();

    // Reset layer -> confirm -> reloads clean fields
    const resetButtons = screen.getAllByRole('button', { name: 'Clear settings here' });
    fireEvent.click(resetButtons[resetButtons.length - 1]!);
    const confirmModal = screen.getByRole('dialog');
    fireEvent.click(within(confirmModal).getByRole('button', { name: 'Clear settings here' }));

    await waitFor(() => {
      expect(resetPluginConfig).toHaveBeenCalledWith(
        'official',
        'cmd-tool',
        expect.objectContaining({ yes: true }), expect.any(AbortSignal), expect.any(Function),
      );
    });
    expect(await screen.findByLabelText('API Endpoint')).toBeTruthy();
  });
});
