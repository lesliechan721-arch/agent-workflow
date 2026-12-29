import { act, cleanup, fireEvent, render, screen, waitFor } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { AddProjectModal } from '../src/features/projects/AddProjectModal.tsx';

describe('project folder selection, disambiguation, and unavailable record cleanup', () => {
  afterEach(() => cleanup());

  it('keeps a visible, editable project path and validates manual submissions', async () => {
    const apiClient = {
      resolveProject: vi.fn(async (inputPath: string) => {
        if (inputPath === '/not-a-repo') throw new ApiClientError(400, 'projectRootUnavailable');
        if (inputPath === '/file.txt') throw new ApiClientError(400, 'notADirectory');
        return {
          uiState: { schemaVersion: 1 as const, locale: 'en' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: inputPath },
          projects: [{ projectRoot: inputPath, label: 'app', pinned: false, lastOpenedAt: new Date().toISOString(), addedVia: 'manual' as const, availability: 'ready' as const }],
          activeProjectRoot: inputPath,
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

    const pathInput = screen.getByRole('textbox', { name: 'Project path' });
    expect(screen.getByRole('button', { name: 'Choose folder…' })).toBeTruthy();
    fireEvent.change(pathInput, { target: { value: '/not-a-repo' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
    expect(await screen.findByText(/not a Git or pnpm repository/i)).toBeTruthy();

    // Reject file path
    fireEvent.change(pathInput, { target: { value: '/file.txt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
    expect(await screen.findByText(/points to a file instead of a folder/i)).toBeTruthy();

    fireEvent.change(pathInput, { target: { value: ' /workspace/app ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add project' }));
    expect(apiClient.resolveProject).toHaveBeenLastCalledWith('/workspace/app', 'manual');
    await waitFor(() => {
      expect(onProjectAdded).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('keeps errors on cancellation and focuses the unchanged input without a system picker', async () => {
    const pickDirectory = vi.fn<ApiClient['pickDirectory']>()
      .mockRejectedValueOnce(new ApiClientError(409, 'pickerInProgress'))
      .mockResolvedValueOnce({ status: 'cancelled' })
      .mockResolvedValueOnce({ status: 'unavailable', reason: 'noDesktopDialogTool' })
      .mockResolvedValueOnce({ status: 'selected', path: '/workspace/app', isRepository: true });
    const apiClient = { ...createApiClient({ getToken: () => null }), pickDirectory };
    render(<AddProjectModal open initialDir="/workspace" locale="en" apiClient={apiClient}
      onClose={vi.fn()} onProjectAdded={vi.fn()} />);
    const input = screen.getByRole('textbox');
    const choose = screen.getByRole('button', { name: 'Choose folder…' });
    fireEvent.change(input, { target: { value: '/draft' } });
    const pick = () => act(async () => { fireEvent.click(choose); });
    await pick();
    expect(screen.getByText(/picker is already open/)).toBeTruthy();
    expect(screen.getByDisplayValue('/draft')).toBe(input);
    await pick();
    expect(screen.getByText(/picker is already open/)).toBeTruthy();
    expect(screen.getByDisplayValue('/draft')).toBe(input);
    choose.focus();
    await pick();
    expect(screen.getByRole('status').textContent).toMatch(/enter the path directly/i);
    expect(document.activeElement).toBe(input);
    expect(screen.getByDisplayValue('/draft')).toBe(input);
    await pick();
    expect(pickDirectory).toHaveBeenLastCalledWith({ initialDirectory: '/draft', prompt: 'Add project' }, expect.any(AbortSignal));
    expect(screen.getByDisplayValue('/workspace/app')).toBe(input);
    expect(screen.getByRole('status').textContent).toBe('Repository');
    fireEvent.change(input, { target: { value: '/edited' } });
    expect(screen.queryByText('Repository')).toBeNull();
  });

  it('displays disambiguated duplicate project names and removes missing project record only', async () => {
    const removeProjectRecord = vi.fn(async () => ({
      uiState: { schemaVersion: 1 as const, locale: 'zh-CN' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
      projects: [{ projectRoot: '/work/demo', label: 'demo', pinned: false, lastOpenedAt: '2026-01-01T00:00:00Z', addedVia: 'manual' as const, availability: 'ready' as const }],
      activeProjectRoot: null,
    }));

    const apiClient = {
      getBootstrap: vi.fn(async () => ({
        cwd: '/work/demo',
        uiState: { schemaVersion: 1 as const, locale: 'zh-CN' as const, onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
        projects: [
          { projectRoot: '/work/demo', label: 'work/demo', pinned: false, lastOpenedAt: '2026-01-02T00:00:00Z', addedVia: 'manual' as const, availability: 'ready' as const },
          { projectRoot: '/archive/demo', label: 'archive/demo', pinned: false, lastOpenedAt: '2026-01-01T00:00:00Z', addedVia: 'manual' as const, availability: 'missing' as const },
        ],
        activeProjectRoot: null,
        cli: { version: '0.1.0', capabilities: [], upgradeState: { kind: 'none' } },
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
