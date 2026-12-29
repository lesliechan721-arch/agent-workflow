import { cleanup, fireEvent, render, screen, waitFor } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';

describe('console main views, bilingual fallback, main canvas navigation, and ConfigWorkspace seam', () => {
  afterEach(() => cleanup());

  it('keeps healthy installed items silent, renders fallback language note, switches locale live, and enters ConfigWorkspace seam', async () => {
    const patchUiState = vi.fn(async (patch: { locale?: 'zh-CN' | 'en' }) => ({
      uiState: { schemaVersion: 1 as const, locale: patch.locale ?? 'en', onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
      projects: [],
      activeProjectRoot: null,
    }));

    const getPlugins = vi.fn(async (_ctx: unknown, locale: 'zh-CN' | 'en') => ({
      list: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.list',
          status: 'success' as const,
          data: {
            items: [
              {
                pluginId: 'official/agent-subagent',
                sourceId: 'official',
                name: 'agent-subagent',
                kind: 'host' as const,
                version: '1.2.0',
                displayName: locale === 'en' ? 'Subagent Runner' : '子代理执行器',
                shortDescription: locale === 'en' ? 'Run external executors' : '调度外部执行器',
                i18n: { requestedLocale: locale, resolvedLocale: locale, defaultLocale: 'zh-CN', fallbackUsed: false },
              },
              {
                pluginId: 'community/untranslated',
                sourceId: 'community',
                name: 'untranslated',
                kind: 'command' as const,
                version: '0.4.0',
                displayName: '团队规范工具',
                shortDescription: '仅提供中文说明的独立命令插件',
                i18n: { requestedLocale: locale, resolvedLocale: null, defaultLocale: 'zh-CN', fallbackUsed: locale === 'en' },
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
            requirements: {
              state: 'valid',
              declarations: [{ scope: 'user' as const, state: 'valid', roots: ['official/agent-subagent'] }],
            },
            inventory: [
              {
                pluginId: 'official/agent-subagent',
                sourceId: 'official',
                sourceState: 'ready',
                blockerCodes: [],
                targetResults: [
                  { pluginId: 'official/agent-subagent', requirementScope: 'user' as const, target: 'codex' as const, summary: 'ready' as const, blockerCodes: [] },
                ],
              },
            ],
          },
          diagnostics: [],
          nextActions: [],
        },
      },
    }));

    const getPluginDetail = vi.fn(async () => ({
      show: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.show',
          status: 'success' as const,
          data: {
            pluginId: 'official/agent-subagent',
            sourceId: 'official',
            name: 'agent-subagent',
            kind: 'host' as const,
            version: '1.2.0',
            displayName: 'Subagent Runner',
            description: 'Run external executors across tools.',
            config: { available: true },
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
          data: { inventory: [] },
          diagnostics: [],
          nextActions: [],
        },
      },
      commands: [
        { id: 'cache', titleKey: 'cache.title', descriptionKey: 'cache.description', category: 'cleanup', command: 'aw cache prune' },
        { id: 'status', titleKey: 'status.title', descriptionKey: 'status.description', category: 'inspect', command: 'aw plugin status --context user --json' },
      ],
    }));

    const apiClient = {
      getBootstrap: vi.fn(async () => ({
        cwd: '/tmp/workspace',
        uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
        projects: [],
        activeProjectRoot: null,
        cli: { version: '0.1.0', capabilities: [], upgradeState: { kind: 'none' as const } },
      })),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'target.list', status: 'success' as const, data: { availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }] }, diagnostics: [], nextActions: [] },
      })),
      getPlugins,
      getPluginDetail,
      listProfiles: vi.fn(async () => ({ result: { status: 'success', data: {
        activeProfileId: 'work', profiles: [{ id: 'work', name: 'Work', active: true, status: 'matched' }],
      } } })),
      getPluginConfig: vi.fn(async () => ({
        schema: { result: { status: 'success', diagnostics: [], data: { fields: { name: { type: 'string', title: 'Name' } } } } },
        get: { result: { status: 'success', diagnostics: [], data: { configurableLayers: ['common'], fields: [] } } },
      })),
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      patchUiState,
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token-1234567890" />);

    // Fallback note appears for untranslated Chinese plugin in English view
    expect(await screen.findByText('· Chinese original')).toBeTruthy();

    // Silence when healthy: no "Ready" badge in main plugins grid
    expect(screen.queryByText('Ready')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Subagent Runner' }));
    expect(await screen.findByRole('tab', { name: 'Overview & status', selected: true })).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('main').closest('[inert]')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Configure' }));
    expect(await screen.findByRole('heading', { name: 'Subagent Runner' })).toBeTruthy();
    expect(screen.getByRole('tabpanel', { name: 'Configure' })).toBeTruthy();
    expect(await screen.findByText('Saving will also update active profile: Work')).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Overview & status' }));
    expect(screen.getByText('official/agent-subagent')).toBeTruthy();

    // Return back to list
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }));
    expect(await screen.findByRole('heading', { name: 'Plugins' })).toBeTruthy();

    // Toggle language from EN to zh-CN live
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Chinese' }));
    await waitFor(() => {
      expect(patchUiState).toHaveBeenCalledWith({ locale: 'zh-CN' });
      expect(getPlugins).toHaveBeenCalledWith({ context: 'user' }, 'zh-CN', expect.anything());
    });
    expect(await screen.findByRole('heading', { name: '插件' })).toBeTruthy();
  });
});
