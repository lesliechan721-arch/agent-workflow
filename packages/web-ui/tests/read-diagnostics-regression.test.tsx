import { cleanup, fireEvent, render, screen, waitFor } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { AgentDeliveries } from '../src/features/plugins/AgentDeliveries.tsx';
import { PluginWorkspacePage } from '../src/features/plugins/PluginWorkspacePage.tsx';
import type {
  BootstrapResponse,
  PluginCatalogItem,
  PluginsOverviewResponse,
} from '../src/types.ts';
import { buildPluginSummaries, isPluginStatusUnreadable } from '../src/utils/pluginStatus.ts';

function makeBootstrap(overrides: Partial<BootstrapResponse> = {}): BootstrapResponse {
  return {
    cwd: '/repo/demo',
    cli: { version: '0.2.0', capabilities: ['config-v5'], upgradeState: { kind: 'none' as const } },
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
    expect(screen.getByText(/Plugin source unavailable/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Additional diagnostics.*1/, expanded: false }));
    expect(screen.getByText(/Check the connection or folder/)).toBeTruthy();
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

describe('Agent settings recovery from plugin status', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
  const item = { pluginId: 'team/demo', sourceId: 'team', name: 'demo', version: '1' };
  const issue = { code: 'hostConfigInvalid', severity: 'error', message: '', subject: { target: 'codex', scope: 'user' },
    detail: { reasonCode: 'hostConfigSyntaxInvalid', path: '/home/.codex/config.toml', line: 2, column: 3 } } as const;
  const projectIssue = { ...issue, subject: { ...issue.subject, scope: 'project' },
    detail: { ...issue.detail, path: '/repo/.codex/config.toml' } } as const;
  const data = {
    requirements: { state: 'valid', declarations: [{ scope: 'project' as const, state: 'valid', roots: [item.pluginId] }] },
    inventory: [{ pluginId: item.pluginId, sourceId: 'team', sourceState: 'ready', blockerCodes: [issue.code],
      targetResults: [{ pluginId: item.pluginId, target: 'codex' as const, requirementScope: 'project' as const,
        summary: 'blocked' as const, blockerCodes: [issue.code],
        own: { physicalScope: 'project' as const, alignment: { inputMatch: 'unverifiable', outputHealth: 'unverifiable',
          activationHealth: 'blocked', permissionHealth: 'not-applicable', capabilityOnlyEmpty: false,
          intentionallyEmpty: false, issues: [issue, projectIssue] } as const } }] }],
  };
  const meta = { status: 'blocked' as const, diagnostics: [issue] };

  it('allows only localized errors and zero-target blockers with readable requirements and inventory', () => {
    expect(isPluginStatusUnreadable(data, meta)).toBe(false);
    expect(isPluginStatusUnreadable(data, { ...meta, diagnostics: [issue, { ...issue, code: 'targetsNotConfigured' }] })).toBe(false);
    expect(isPluginStatusUnreadable({ ...data, inventory: null }, meta)).toBe(true);
    expect(isPluginStatusUnreadable({ inventory: [] }, meta)).toBe(true);
    expect(isPluginStatusUnreadable({ inventory: [] }, { ...meta, status: 'partial' })).toBe(true);
    expect(isPluginStatusUnreadable({ ...data, requirements: { state: 'unreadable', declarations: [] } }, meta)).toBe(true);
    expect(isPluginStatusUnreadable(data, { ...meta, status: 'failed' })).toBe(true);
    for (const code of ['deploymentPreferencesInvalid', 'pluginIntentStateInvalid', 'nativeStateUnreadable']) {
      expect(isPluginStatusUnreadable(data, { ...meta, diagnostics: [issue, { ...issue, code }] })).toBe(true);
    }
  });

  it.each(['unavailable', 'exception'])('keeps the grid usable and the exact path copyable when reveal returns %s', async failure => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const response = makePluginsResponse();
    Object.assign(response.status.result, meta, { data: { ...data, inventory: [] }, diagnostics: [issue, issue] });
    const fetchImpl = vi.fn<typeof fetch>(async () => failure === 'exception'
      ? Response.json({ code: 'hostConfigPathMismatch' }, { status: 400 })
      : Response.json({ opened: false, reasonCode: 'launcherUnavailable' }));
    const apiClient = {
      ...createApiClient({ getToken: () => null, fetchImpl }),
      getBootstrap: async () => makeBootstrap(),
      getPlugins: async () => response,
      getTargets: async () => ({ ...response.status, result: { ...response.status.result, status: 'success' as const,
        diagnostics: [], data: { availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }] } } }),
      getSources: async () => ({ ...response.status, result: { ...response.status.result, status: 'success' as const,
        diagnostics: [], data: { sources: [] } }, commands: [] }),
    };
    render(<App apiClient={apiClient} initialToken="test" />);
    fireEvent.click(await screen.findByRole('button', { name: /Issues to resolve.*1/, expanded: false }));
    const reveal = await screen.findByRole('button', { name: 'Open containing folder' });
    expect(screen.getByRole('button', { name: 'Sync all' }).matches(':enabled')).toBe(true);
    fireEvent.click(reveal);
    expect(await screen.findByText(/could not open.*folder/i)).toBeTruthy();
    const request = fetchImpl.mock.calls.find(([url]) => url === '/api/targets/host-config/reveal-folder');
    expect(JSON.parse(String(request?.[1]?.body))).toEqual({
      target: 'codex', scope: 'user', context: 'user', expectedPath: issue.detail.path,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    expect(writeText).toHaveBeenCalledWith(issue.detail.path);
    fireEvent.click(screen.getByRole('button', { name: 'Codex · Global · Recover settings' }));
    await waitFor(() => expect(fetchImpl.mock.calls.some(([url]) => url === '/api/targets/host-config/recover/preview')).toBe(true));
  });

  it.each([false, true])('keeps project diagnostics off the global delivery (global blocked %s)', blocked => {
    const [summary] = buildPluginSummaries([item], data, 'project', meta);
    const diagnostics = blocked ? [issue, projectIssue] : [projectIssue];
    render(<AgentDeliveries location="user" diagnostics={diagnostics} locale="zh-CN" onOperation={vi.fn()}
      activeContext={{ kind: 'project', projectRoot: '/repo' }} apiClient={createApiClient({ getToken: () => null })}
      summary={{ ...summary!, targetResults: [{ pluginId: item.pluginId, target: 'codex', requirementScope: 'user',
        physicalScope: 'user', summary: blocked ? 'blocked' : 'not-installed', blockerCodes: blocked ? [issue.code] : [] }] }} />);
    expect(screen.queryByRole('button', { name: /当前项目.*恢复配置/ })).toBeNull();
    if (blocked) {
      expect(screen.getByRole('button', { name: /全局.*恢复配置/ })).toBeTruthy();
    } else {
      expect(screen.getByRole('button', { name: 'Codex · 恢复' })).toBeTruthy();
      expect(screen.getByText('尚未交付插件文件。')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Codex · 更多操作' }));
      expect(screen.getByRole('menuitem', { name: '重新同步' }).matches(':enabled')).toBe(true);
    }
  });

  it('offers separate global and project repairs on a project delivery, deduplicating alignment issues', async () => {
    const response = makePluginsResponse([item]);
    Object.assign(response.status.result, meta, { data });
    const onOperation = vi.fn();
    render(<PluginWorkspacePage summaries={buildPluginSummaries([item], data, 'project', meta)}
      route={{ ...item, pluginName: item.name, pluginKind: 'host', destination: 'overview' }}
      targets={[]} onSaved={vi.fn()} onRefreshPlugins={vi.fn()} activeContext={{ kind: 'project', projectRoot: '/repo' }}
      locale="zh-CN" apiClient={{ ...createApiClient({ getToken: () => null }), getPluginDetail: async () => ({
        show: { ...response.list, result: { ...response.list.result, data: item } }, status: response.status, commands: [],
      }) }} onBack={vi.fn()} onOpen={vi.fn()} onOperation={onOperation} onCopyText={vi.fn()} />);
    const actions = await screen.findAllByRole('button', { name: /恢复配置/ });
    expect(actions).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Codex · 恢复' })).toBeNull();
    for (const [label, file] of [['全局', issue], ['当前项目', projectIssue]] as const) {
      fireEvent.click(screen.getByRole('button', { name: new RegExp(label + '.*恢复配置') }));
      expect(onOperation).toHaveBeenLastCalledWith(expect.objectContaining({ request: {
        target: 'codex', scope: file.subject.scope, expectedPath: file.detail.path, apply: true,
        context: 'project', projectRoot: '/repo',
      } }));
    }
  });
});
