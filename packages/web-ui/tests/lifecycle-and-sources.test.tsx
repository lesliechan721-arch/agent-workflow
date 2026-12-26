import { cleanup, fireEvent, render, screen, waitFor } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiClientError, createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { OperationProgressModal, type PendingOperationSpec } from '../src/features/lifecycle/OperationProgressModal.tsx';
import { SourcesView } from '../src/features/sources/SourcesView.tsx';
import type { SourceStatusEntry } from '../src/types.ts';

describe('preview-confirm-execute 4-state outcomes and source check concurrency', () => {
  afterEach(() => cleanup());

  it('runs dry-run preview -> confirm with yes -> preserves partial 4-state result and offers targeted retry', async () => {
    const previewLifecycle = vi.fn(async () => ({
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
            effects: [{ code: 'replaceSharedOutput', message: 'Updates shared output.', impact: 'shared' as const }],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const executeLifecycle = vi.fn(async () => ({
      exitCode: 4,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'partial' as const,
        data: {
          nodeResults: [
            { pluginId: 'official/git-toolkit', target: 'codex' as const, scope: 'user' as const, execution: 'applied' as const },
            { pluginId: 'official/git-toolkit', target: 'claude' as const, scope: 'user' as const, execution: 'failed' as const },
          ],
          remainingTargets: [{ pluginId: 'official/git-toolkit', target: 'claude' as const, scope: 'user' as const }],
        },
        diagnostics: [{ code: 'targetFailed', severity: 'error' as const, message: 'Claude timed out.' }],
        nextActions: [],
      },
    }));

    const apiClient = { previewLifecycle, executeLifecycle } as unknown as ApiClient;
    const onClose = vi.fn();
    const onRetryTargets = vi.fn();
    const onCompleted = vi.fn(async () => {});

    const op: PendingOperationSpec = {
      kind: 'lifecycle',
      title: 'Confirm installation',
      summary: 'Git Toolkit (official/git-toolkit)',
      request: { action: 'install', plugins: ['official/git-toolkit'], scope: 'user', context: 'user' },
    };

    render(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={op}
        locale="en"
        apiClient={apiClient}
        onClose={onClose}
        onCompleted={onCompleted}
        onRetryTargets={onRetryTargets}
      />,
    );

    expect(await screen.findByText('Replace shared files')).toBeTruthy();
    expect(screen.getByText(/Updates shared output/).closest('details')?.open).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & run' }));

    await waitFor(() => {
      expect(executeLifecycle).toHaveBeenCalledWith(expect.objectContaining({ yes: true }), expect.any(AbortSignal), expect.any(Function));
    });
    expect(await screen.findByText(/Partially completed/i)).toBeTruthy();
    expect(screen.getByText(/Claude timed out/i).closest('details')?.open).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Retry failed targets' }));
    expect(onRetryTargets).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({ targets: ['claude'] }),
      }),
    );
  });

  it('caps source remote update checks at concurrency <= 2 and aborts cleanly on cancel', async () => {
    let active = 0;
    let peak = 0;
    const resolvers: Array<() => void> = [];

    const checkSource = vi.fn((id: string, signal?: AbortSignal) => {
      active += 1;
      peak = Math.max(peak, active);
      return new Promise((resolve, reject) => {
        const done = () => {
          active -= 1;
          resolve({
            exitCode: 0,
            result: {
              schemaVersion: 2,
              command: 'source.status',
              status: 'success',
              data: {
                remote: [{ sourceId: id, checked: true, outcome: 'up-to-date' }],
              },
              diagnostics: [],
              nextActions: [],
            },
          });
        };
        signal?.addEventListener('abort', () => {
          active -= 1;
          reject(new DOMException('Aborted', 'AbortError'));
        });
        resolvers.push(done);
      });
    });

    const apiClient = { checkSource } as unknown as ApiClient;
    const sources: SourceStatusEntry[] = ['s1', 's2', 's3', 's4', 's5'].map((id, i) => ({
      sourceId: id,
      catalogVersion: '1.0.0',
      configuration: { id, type: 'git', url: `https://example.com/${id}.git`, primary: i === 0 },
    }));

    const onCopyText = vi.fn();
    render(
      <SourcesView
        locale="en"
        commands={[{
          id: 'sourceSync.s1', command: 'aw source sync s1', category: 'source', params: { sourceId: 's1' },
          titleKey: 'commands.sourceSync.title', descriptionKey: 'commands.sourceSync.description',
        }]}
        apiClient={apiClient}
        sources={sources}
        primarySourceId="s1"
        loading={false}
        onRequestSourceMutation={() => {}}
        onCopyText={onCopyText}
      />,
    );

    // Explicit "source update != plugin upgrade" reminder is visible
    expect(screen.getByText(/does not automatically upgrade installed plugins/i)).toBeTruthy();
    // Copyable CLI commands exist in disclosure
    expect(screen.queryByText(/--force|aw cache prune/)).toBeNull();
    expect(screen.getByText('Sync plugin source · s1')).toBeTruthy();
    expect(screen.getByText(/Fetch and activate the latest listing/)).toBeTruthy();
    fireEvent.click(screen.getByText('Copy'));
    expect(onCopyText).toHaveBeenCalledWith('aw source sync s1');
    expect(screen.getByText('aw source sync s1')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Check all for updates' }));
    await waitFor(() => {
      expect(checkSource).toHaveBeenCalledTimes(2);
    });
    expect(peak).toBeLessThanOrEqual(2);

    // Finish first two, verify third & fourth start and peak never exceeds 2
    resolvers.shift()?.();
    resolvers.shift()?.();
    await waitFor(() => {
      expect(checkSource).toHaveBeenCalledTimes(4);
    });
    expect(peak).toBeLessThanOrEqual(2);

    // Cancel aborts in-flight checks and prevents 5th from starting
    fireEvent.click(screen.getByRole('button', { name: 'Cancel check' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Check all for updates' })).toBeTruthy();
    });
    expect(checkSource).toHaveBeenCalledTimes(4);
  });

  it('keeps Git URLs visible and reveals local source folders on demand', () => {
    render(<SourcesView locale="en" loading={false} apiClient={createApiClient({ getToken: () => null })}
      sources={[
        { sourceId: 'local', configuration: { id: 'local', path: '/private/source', type: 'path' } },
        { sourceId: 'team', configuration: { id: 'team', url: 'https://example.org/team', type: 'git' } },
      ]} commands={[]} onCopyText={vi.fn()} onRequestSourceMutation={vi.fn()} />);
    expect(screen.getByText('https://example.org/team')).toBeTruthy();
    expect(screen.queryByText('/private/source')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'View paths' }));
    expect(screen.getByRole('dialog').textContent).toContain('/private/source');
  });

  it.each(['pathNotFound', 'notADirectory'])('browses cwd after %s while keeping the stale source path editable', async code => {
    const listFs = vi.fn<ApiClient['listFs']>()
      .mockRejectedValueOnce(new ApiClientError(400, code))
      .mockResolvedValue({ directories: ['child'], parentPath: '/', isRepository: false });
    const getBootstrap = vi.fn<ApiClient['getBootstrap']>().mockResolvedValue({
      cwd: '/workspace', cli: { version: '1', capabilities: [] }, activeProjectRoot: null, projects: [],
      uiState: { schemaVersion: 1, locale: 'zh-CN', onboardingDismissed: true, recentProjects: [], activeProjectRoot: null },
    });
    render(<SourcesView locale="zh-CN" loading={false}
      apiClient={{ ...createApiClient({ getToken: () => null }), listFs, getBootstrap }}
      sources={[{ sourceId: 'local', configuration: { id: 'local', path: '/old', type: 'path' } }]}
      commands={[]} onCopyText={vi.fn()} onRequestSourceMutation={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '手动输入路径' }));
    const child = await screen.findByRole('button', { name: 'child' });
    expect(screen.getByDisplayValue('/old')).toBeTruthy();
    expect(listFs).toHaveBeenCalledWith(undefined, expect.any(AbortSignal));
    fireEvent.click(child);
    await waitFor(() => expect(listFs).toHaveBeenCalledWith('/workspace/child', expect.any(AbortSignal)));
  });

  it('picks a non-repository on add and falls back to a browsable folder on edit with command guidance', async () => {
    const pickDirectory = vi.fn()
      .mockResolvedValueOnce({ status: 'selected', path: '/local', isRepository: false })
      .mockResolvedValueOnce({ status: 'unavailable', reason: 'noDesktopDialogTool' });
    const listFs = vi.fn(async () => ({ directories: ['child'], parentPath: '/', isRepository: false }));
    const onRequestSourceMutation = vi.fn();
    const onCopyText = vi.fn();
    render(<SourcesView locale="zh-CN" loading={false}
      apiClient={{ ...createApiClient({ getToken: () => null }), pickDirectory, listFs }}
      sources={[{ sourceId: 'local', configuration: { id: 'local', path: '/old', type: 'path' } }]}
      commands={[{ id: 'local.status', command: 'aw source status local --json', category: 'inspect',
        params: { sourceId: 'local' }, titleKey: 'commands.sourceStatus.title', descriptionKey: 'commands.sourceStatus.description' }]}
      onCopyText={onCopyText} onRequestSourceMutation={onRequestSourceMutation} />);
    fireEvent.click(screen.getByText(/高级运维/));
    expect(screen.getByText('查看插件源状态 · local')).toBeTruthy();
    expect(screen.getByText(/核对本机使用的版本/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '复制' }));
    expect(onCopyText).toHaveBeenCalledWith('aw source status local --json');
    fireEvent.click(screen.getByRole('button', { name: '添加插件源' }));
    fireEvent.change(screen.getByLabelText('来源标识'), { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: '本地文件夹' }));
    fireEvent.click(screen.getByRole('button', { name: '选择文件夹…' }));
    await screen.findByDisplayValue('/local');
    fireEvent.click(screen.getByRole('button', { name: '检查并添加' }));
    expect(onRequestSourceMutation).toHaveBeenCalledWith({ action: 'add', id: 'new', path: '/local' });
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '选择文件夹…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'child' }));
    expect(listFs).toHaveBeenCalledWith('/old', expect.any(AbortSignal));
    await waitFor(() => expect(listFs).toHaveBeenCalledWith('/old/child', expect.any(AbortSignal)));
    fireEvent.click(screen.getByRole('button', { name: '选择当前文件夹' }));
    const path = screen.getByDisplayValue('/old/child');
    fireEvent.change(path, { target: { value: '/manual' } });
    fireEvent.click(screen.getByRole('button', { name: '检查并保存' }));
    expect(onRequestSourceMutation).toHaveBeenCalledWith({ action: 'update', id: 'local', path: '/manual', autoCheck: true });
  });
});

it('keeps the sync action visible during checking and isolates retries across plugins', async () => {
  const previewLifecycle = vi.fn<ApiClient['previewLifecycle']>(async () => ({
    exitCode: 0, result: { schemaVersion: 2, command: null, status: 'success', data: {}, diagnostics: [], nextActions: [] },
  }));
  const executeLifecycle = vi.fn<ApiClient['executeLifecycle']>(async () => ({
    exitCode: 4, result: { schemaVersion: 2, command: null, status: 'partial', diagnostics: [], nextActions: [], data: {
      nodeResults: [
        { pluginId: 'team/dependent', target: 'codex', scope: 'user', execution: 'not-run', blockerCodes: ['dependencyApplyFailed'] },
        { pluginId: 'team/a', target: 'claude', scope: 'user', execution: 'applied' },
        { pluginId: 'team/a', target: 'codex', scope: 'user', execution: 'failed' },
        { pluginId: 'team/b', target: 'codex', scope: 'user', execution: 'applied' },
        { pluginId: 'team/b', target: 'claude', scope: 'user', execution: 'failed' },
      ],
      remainingTargets: [{ pluginId: 'team/dependent', target: 'codex', scope: 'user' }],
    } },
  }));
  render(<OperationProgressModal operation={{ kind: 'lifecycle', level: 'L1', title: 'Sync', summary: 'All', request: { action: 'sync' } }}
    pluginDisplayNames={undefined}
    apiClient={{ ...createApiClient({ getToken: () => null }), previewLifecycle, executeLifecycle }}
    locale="en" onClose={vi.fn()} onCompleted={vi.fn()} />);
  expect(screen.getByRole('progressbar', { name: 'Checking…' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Checking…' }).matches(':disabled')).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm & run' }));
  expect(await screen.findByText('2 failed')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Retry failed targets' }));
  await waitFor(() => expect(previewLifecycle).toHaveBeenCalledWith(expect.objectContaining({
    plugins: ['team/a'], targets: ['codex'],
  }), expect.any(AbortSignal)));
  expect(previewLifecycle).toHaveBeenCalledWith(expect.objectContaining({
    plugins: ['team/b'], targets: ['claude'],
  }), expect.any(AbortSignal));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm & run' }));
  await waitFor(() => expect(executeLifecycle).toHaveBeenCalledTimes(3));
  expect(executeLifecycle.mock.calls.slice(1).map(([request]) => [request.plugins, request.targets])).toEqual([
    [['team/a'], ['codex']], [['team/b'], ['claude']],
  ]);
});
