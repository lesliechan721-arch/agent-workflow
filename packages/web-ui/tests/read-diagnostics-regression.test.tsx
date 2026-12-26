import { cleanup, fireEvent, render, screen, waitFor } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { PluginWorkspacePage } from '../src/features/plugins/PluginWorkspacePage.tsx';
import type {
  BootstrapResponse,
  PluginCatalogItem,
  PluginsOverviewResponse,
} from '../src/types.ts';
import { buildPluginSummaries } from '../src/utils/pluginStatus.ts';

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
  return {
    cwd: '/repo/demo',
    cli: { version: '0.2.0', capabilities: ['config-v5'] },
    uiState: {
      schemaVersion: 1,
      locale: 'en',
      onboardingDismissed: false,
      recentProjects: [],
      activeProjectRoot: null,
    },
    projects: [],
    activeProjectRoot: null,
    ...overrides,
  };
}

function makePluginsResponse(items: PluginCatalogItem[] = []): PluginsOverviewResponse {
  return {
    list: {
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.list',
        status: 'success',
        data: { items },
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
        data: { inventory: [] },
        diagnostics: [],
        nextActions: [],
      },
    },
  };
}

describe('B-20261219-5: read-only diagnostics retention and OnboardingFlow guard', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('displays blocked deploymentPreferencesInvalid diagnostics, preserves availability rows, and does not pop OnboardingFlow', async () => {
    let targetsBroken = true;
    const getTargets = vi.fn(async () =>
      targetsBroken
        ? {
            exitCode: 3,
            result: {
              schemaVersion: 2 as const,
              command: 'target.list',
              status: 'blocked' as const,
              data: {
                availability: [
                  { id: 'codex' as const, selected: false, availability: 'available' as const },
                  { id: 'generic' as const, selected: false, availability: 'notApplicable' as const },
                ],
              },
              diagnostics: [
                {
                  code: 'deploymentPreferencesInvalid',
                  severity: 'error' as const,
                  message: 'Deployment preferences file is corrupted and cannot be parsed.',
                },
              ],
              nextActions: [],
            },
          }
        : {
            exitCode: 0,
            result: {
              schemaVersion: 2 as const,
              command: 'target.list',
              status: 'success' as const,
              data: {
                availability: [
                  { id: 'codex' as const, selected: true, availability: 'available' as const },
                  { id: 'generic' as const, selected: false, availability: 'notApplicable' as const },
                ],
              },
              diagnostics: [],
              nextActions: [],
            },
          },
    );

    const apiClient = {
      getBootstrap: vi.fn(async () => makeBootstrap({ uiState: { schemaVersion: 1, locale: 'en', onboardingDismissed: false, recentProjects: [], activeProjectRoot: null } })),
      getTargets,
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      getPlugins: vi.fn(async () => makePluginsResponse()),
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token" />);

    // Must enter main console with diagnostic alert and MUST NOT pop OnboardingFlow
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Deployment preferences file is corrupted');
    expect(alert.textContent).toContain('deploymentPreferencesInvalid');
    expect(alert.querySelector('details:not([open])')?.textContent).toContain('deploymentPreferencesInvalid');
    expect(screen.queryByRole('heading', { name: 'Choose your Agents' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Plugins' })).toBeTruthy();
    expect(screen.queryByText(/No Agents are enabled yet/i)).toBeNull();

    // Preserved availability rows remain visible when navigating to Agents view
    fireEvent.click(screen.getByRole('button', { name: 'Agents' }));
    expect(await screen.findByRole('switch', { name: 'Codex' })).toBeTruthy();
    expect(screen.getByRole('switch', { name: /Shared skills and commands/i })).toBeTruthy();

    // Refreshing after recovery clears the diagnostic banner
    targetsBroken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    await waitFor(() => {
      expect(screen.queryByRole('alert')).toBeNull();
    });
  });

  it('displays blocked catalogSourceUnavailable diagnostics while preserving SourcesView recovery rows and actions', async () => {
    const apiClient = {
      getBootstrap: vi.fn(async () =>
        makeBootstrap({
          uiState: { schemaVersion: 1, locale: 'en', onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
        }),
      ),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'target.list',
          status: 'success' as const,
          data: {
            availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }],
          },
          diagnostics: [],
          nextActions: [],
        },
      })),
      getSources: vi.fn(async () => ({
        exitCode: 3,
        result: {
          schemaVersion: 2,
          command: 'source.status',
          status: 'blocked' as const,
          data: {
            primarySourceId: 'official',
            sources: [
              {
                sourceId: 'official',
                errorCode: 'catalogSourceUnavailable',
                configuration: {
                  id: 'official',
                  type: 'git' as const,
                  url: 'https://example.com/official.git',
                  primary: true,
                },
              },
            ],
          },
          diagnostics: [
            {
              code: 'catalogSourceUnavailable',
              severity: 'error' as const,
              message: 'Catalog source official snapshot is unavailable.',
            },
          ],
          nextActions: [],
        },
      })),
      getPlugins: vi.fn(async () => makePluginsResponse()),
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token" />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Catalog source official snapshot is unavailable.');
    expect(alert.textContent).toContain('catalogSourceUnavailable');
    expect(alert.querySelector('details:not([open])')?.textContent).toContain('catalogSourceUnavailable');

    // Navigate to Plugin sources and verify the broken source row and recovery actions are preserved
    fireEvent.click(screen.getByRole('button', { name: 'Plugin sources' }));
    expect(await screen.findByText('official')).toBeTruthy();
    expect(screen.getByText('Unavailable')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Sync source' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Check updates' })).toBeTruthy();
  });

  it('displays blocked and failed detail.show diagnostics inside PluginWorkspacePage', async () => {
    const item: PluginCatalogItem = {
      pluginId: 'official/demo',
      sourceId: 'official',
      name: 'demo',
      kind: 'host',
      version: '1.0.0',
      displayName: 'Demo Plugin',
      shortDescription: 'Fallback summary description',
    };
    const [summary] = buildPluginSummaries([item], { inventory: [] }, 'user');

    // Case 1: detail.show returns blocked
    const blockedClient = {
      getPluginDetail: vi.fn(async () => ({
        show: {
          exitCode: 3,
          result: {
            schemaVersion: 2 as const,
            command: 'plugin.show',
            status: 'blocked' as const,
            data: {},
            diagnostics: [
              {
                code: 'sourceActiveUnavailable',
                severity: 'error' as const,
                message: 'Active snapshot for source official is missing.',
              },
            ],
            nextActions: [],
          },
        },
        status: {
          exitCode: 0,
          result: {
            schemaVersion: 2 as const,
            command: 'plugin.status',
            status: 'success' as const,
            data: { inventory: [] },
            diagnostics: [],
            nextActions: [],
          },
        },
        commands: [],
      })),
    } as unknown as ApiClient;

    render(
      <PluginWorkspacePage
        summaries={[summary!]}
        route={{ pluginId: summary!.item.pluginId, sourceId: summary!.item.sourceId,
          pluginName: summary!.item.name, pluginKind: summary!.kind, destination: 'overview' }}
        targets={[]} onSaved={vi.fn()} onRefreshPlugins={vi.fn()}
        activeContext="user"
        locale="en"
        apiClient={blockedClient}
        onBack={vi.fn()} onOpen={vi.fn()} onOperation={vi.fn()}
        onCopyText={vi.fn()}
      />,
    );

    const blockedAlert = await screen.findByRole('alert');
    expect(blockedAlert.textContent).toContain('Active snapshot for source official is missing.');
    expect(blockedAlert.textContent).toContain('sourceActiveUnavailable');
    expect(blockedAlert.querySelector('details:not([open])')?.textContent).toContain('sourceActiveUnavailable');
    cleanup();

    // Case 2: detail.show returns failed
    const failedClient = {
      getPluginDetail: vi.fn(async () => ({
        show: {
          exitCode: 1,
          result: {
            schemaVersion: 2 as const,
            command: 'plugin.show',
            status: 'failed' as const,
            data: {},
            diagnostics: [
              {
                code: 'pluginManifestUnavailable',
                severity: 'error' as const,
                message: 'Failed to read plugin manifest JSON.',
              },
            ],
            nextActions: [],
          },
        },
        status: {
          exitCode: 0,
          result: {
            schemaVersion: 2 as const,
            command: 'plugin.status',
            status: 'success' as const,
            data: { inventory: [] },
            diagnostics: [],
            nextActions: [],
          },
        },
        commands: [],
      })),
    } as unknown as ApiClient;

    render(
      <PluginWorkspacePage
        summaries={[summary!]}
        route={{ pluginId: summary!.item.pluginId, sourceId: summary!.item.sourceId,
          pluginName: summary!.item.name, pluginKind: summary!.kind, destination: 'overview' }}
        targets={[]} onSaved={vi.fn()} onRefreshPlugins={vi.fn()}
        activeContext="user"
        locale="en"
        apiClient={failedClient}
        onBack={vi.fn()} onOpen={vi.fn()} onOperation={vi.fn()}
        onCopyText={vi.fn()}
      />,
    );

    const failedAlert = await screen.findByRole('alert');
    expect(failedAlert.textContent).toContain('Failed to read plugin manifest JSON.');
    expect(failedAlert.textContent).toContain('pluginManifestUnavailable');
    expect(failedAlert.querySelector('details:not([open])')?.textContent).toContain('pluginManifestUnavailable');
  });
});
