import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, type ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { AddProjectModal } from '../src/features/projects/AddProjectModal.tsx';
import { joinChildPath } from '../src/utils/pathJoin.ts';

describe('project folder browser, disambiguation, and unavailable record cleanup', () => {
  afterEach(() => cleanup());

  it('joins child paths cleanly across POSIX and Windows path styles', () => {
    expect(joinChildPath('/Users/dev', 'repo')).toBe('/Users/dev/repo');
    expect(joinChildPath('/', 'tmp')).toBe('/tmp');
    expect(joinChildPath('C:\\Users\\dev', 'repo')).toBe('C:\\Users\\dev\\repo');
    expect(joinChildPath('C:\\', 'repo')).toBe('C:\\repo');
  });

  it('browses read-only subdirectories and maps invalid paths to clear human messages', async () => {
    const apiClient = {
      listFs: vi.fn(async (dir?: string) => {
        if (dir === '/workspace/app') {
          return { directories: ['src'], parentPath: '/workspace', isRepository: true };
        }
        return { directories: ['app', 'notes'], parentPath: '/', isRepository: false };
      }),
      resolveProject: vi.fn(async (inputPath: string) => {
        if (inputPath === '/not-a-repo') throw new ApiClientError(400, 'projectRootUnavailable');
        if (inputPath === '/file.txt') throw new ApiClientError(400, 'notADirectory');
        return {
          uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], lastActiveContext: { kind: 'project' as const, projectRoot: inputPath } },
          projects: [{ projectRoot: inputPath, label: 'app', pinned: false, lastOpenedAt: new Date().toISOString(), addedVia: 'browse' as const, availability: 'ready' as const }],
          activeContext: { kind: 'project' as const, projectRoot: inputPath },
        };
      }),
    } as unknown as ApiClient;

    const onProjectAdded = vi.fn();
    const onClose = vi.fn();

    render(
      <AddProjectModal
        open
        initialDir="/workspace"
        locale="en"
        apiClient={apiClient}
        onClose={onClose}
        onProjectAdded={onProjectAdded}
      />,
    );

    // Subfolder appears; drill into it
    const appFolderBtn = await screen.findByRole('button', { name: 'app' });
    fireEvent.click(appFolderBtn);

    await waitFor(() => {
      expect(apiClient.listFs).toHaveBeenCalledWith('/workspace/app', undefined);
      expect(screen.getByText('Repository')).toBeTruthy();
    });

    // Reject non-repository manual path with clear message
    const pathInput = screen.getByLabelText(/Or enter a folder path/i);
    fireEvent.change(pathInput, { target: { value: '/not-a-repo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
    expect(await screen.findByText(/not a Git or pnpm repository/i)).toBeTruthy();

    // Reject file path
    fireEvent.change(pathInput, { target: { value: '/file.txt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
    expect(await screen.findByText(/points to a file instead of a folder/i)).toBeTruthy();

    // Select current valid repository folder
    fireEvent.click(screen.getByRole('button', { name: 'Use this folder' }));
    await waitFor(() => {
      expect(onProjectAdded).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('displays disambiguated duplicate project names and removes missing project record only', async () => {
    const removeProjectRecord = vi.fn(async () => ({
      uiState: { schemaVersion: 1 as const, locale: 'zh-CN' as const, onboardingDismissed: true, recentProjects: [], lastActiveContext: 'user' as const },
      projects: [{ projectRoot: '/work/demo', label: 'demo', pinned: false, lastOpenedAt: '2026-01-01T00:00:00Z', addedVia: 'manual' as const, availability: 'ready' as const }],
      activeContext: 'user' as const,
    }));

    const apiClient = {
      getBootstrap: vi.fn(async () => ({
        cwd: '/work/demo',
        uiState: { schemaVersion: 1 as const, locale: 'zh-CN' as const, onboardingDismissed: true, recentProjects: [], lastActiveContext: 'user' as const },
        projects: [
          { projectRoot: '/work/demo', label: 'work/demo', pinned: false, lastOpenedAt: '2026-01-02T00:00:00Z', addedVia: 'manual' as const, availability: 'ready' as const },
          { projectRoot: '/archive/demo', label: 'archive/demo', pinned: false, lastOpenedAt: '2026-01-01T00:00:00Z', addedVia: 'manual' as const, availability: 'missing' as const },
        ],
        activeContext: 'user' as const,
        cli: { version: '0.1.0', capabilities: [] },
      })),
      getTargets: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'target.list', status: 'success' as const, data: { availability: [{ id: 'codex' as const, selected: true, availability: 'available' as const }] }, diagnostics: [], nextActions: [] },
      })),
      getPlugins: vi.fn(async () => ({
        list: { exitCode: 0, result: { schemaVersion: 2, command: 'plugin.list', status: 'success' as const, data: { items: [] }, diagnostics: [], nextActions: [] } },
        status: { exitCode: 0, result: { schemaVersion: 2, command: 'plugin.status', status: 'success' as const, data: { inventory: [] }, diagnostics: [], nextActions: [] } },
      })),
      getSources: vi.fn(async () => ({
        exitCode: 0,
        result: { schemaVersion: 2, command: 'source.status', status: 'success' as const, data: { sources: [] }, diagnostics: [], nextActions: [] },
      })),
      removeProjectRecord,
    } as unknown as ApiClient;

    render(<App apiClient={apiClient} initialToken="test-token-1234567890" />);

    expect(await screen.findByText('work/demo')).toBeTruthy();
    const missingBtn = await screen.findByRole('button', { name: 'archive/demo' });
    fireEvent.click(missingBtn);

    expect(await screen.findByText(/不会删除电脑上的文件/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '移除记录' }));

    await waitFor(() => {
      expect(removeProjectRecord).toHaveBeenCalledWith('/archive/demo');
    });
  });
});
