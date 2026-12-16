import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';

describe('console main views, bilingual fallback, drawer inert isolation, and ConfigWorkspace seam', () => {
  afterEach(() => cleanup());

  it('keeps healthy installed items silent, renders fallback language note, switches locale live, and enters ConfigWorkspace seam', async () => {
    const patchUiState = vi.fn(async (patch: { locale?: 'zh-CN' | 'en' }) => ({
      uiState: { schemaVersion: 1 as const, locale: patch.locale ?? 'en', onboardingDismissed: true, recentProjects: [], lastActiveContext: 'user' as const },
      projects: [],
      activeContext: 'user' as const,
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
      commands: ['aw cache prune', 'aw plugin status --context user --json'],
    }));

    const apiClient = {
      getBootstrap: vi.fn(async () => ({
        cwd: '/tmp/workspace',
        uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], lastActiveContext: 'user' as const },
        projects: [],
        activeContext: 'user' as const,
        cli: { version: '0.1.0', capabilities: [] },
      })),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'target.list', status: 'success' as const, data: { availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }] }, diagnostics: [], nextActions: [] },
      })),
      getPlugins,
      getPluginDetail,
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      patchUiState,
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token-1234567890" />);

    // Fallback note appears for untranslated Chinese plugin in English view
    expect(await screen.findByText('· Chinese original')).toBeTruthy();

    // Silence when healthy: no "Ready" badge in main Explore grid
    expect(screen.queryByText('Ready')).toBeNull();

    // Open detail drawer for Subagent Runner and verify shell becomes inert
    const shellEl = screen.getByRole('main').parentElement as HTMLDivElement & { inert?: boolean };
    fireEvent.click(screen.getByRole('button', { name: /Subagent Runner/i }));
    expect(await screen.findByRole('button', { name: 'Configure' })).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(shellEl.inert).toBe(true);

    // Escape closes drawer and restores interactivity
    fireEvent.keyDown(window, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(shellEl.inert).toBe(false);
    });

    // Re-open drawer and enter dedicated ConfigWorkspace seam in main canvas
    fireEvent.click(screen.getByRole('button', { name: /Subagent Runner/i }));
    fireEvent.click(await screen.findByRole('button', { name: 'Configure' }));
    expect(await screen.findByRole('heading', { name: 'Subagent Runner' })).toBeTruthy();
    expect(screen.getByText('official/agent-subagent')).toBeTruthy();

    // Return back to list
    fireEvent.click(screen.getByRole('button', { name: 'Back to list' }));
    expect(await screen.findByRole('heading', { name: 'Explore' })).toBeTruthy();

    // Toggle language from EN to zh-CN live
    fireEvent.click(screen.getByRole('button', { name: 'Switch to Chinese' }));
    await waitFor(() => {
      expect(patchUiState).toHaveBeenCalledWith({ locale: 'zh-CN' });
      expect(getPlugins).toHaveBeenCalledWith({ context: 'user' }, 'zh-CN', expect.anything());
    });
    expect(await screen.findByRole('heading', { name: '探索' })).toBeTruthy();
  });
});
