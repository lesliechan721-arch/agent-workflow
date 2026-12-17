import { cleanup, fireEvent, render, screen, waitFor } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../src/api/apiClient.ts';
import { OperationModal, type PendingOperationSpec } from '../src/features/lifecycle/OperationModal.tsx';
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
      <OperationModal
        operation={op}
        locale="en"
        apiClient={apiClient}
        onClose={onClose}
        onCompleted={onCompleted}
        onRetryTargets={onRetryTargets}
      />,
    );

    expect(await screen.findByText('Updates shared output.')).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & run' }));

    await waitFor(() => {
      expect(executeLifecycle).toHaveBeenCalledWith(expect.objectContaining({ yes: true }), expect.any(AbortSignal));
    });
    expect(await screen.findByText(/Partially completed/i)).toBeTruthy();
    expect(screen.getByText(/Claude timed out/i)).toBeTruthy();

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

    render(
      <SourcesView
        locale="en"
        activeContext="user"
        apiClient={apiClient}
        sources={sources}
        primarySourceId="s1"
        loading={false}
        onRequestSourceMutation={() => {}}
        onCopyText={() => {}}
      />,
    );

    // Explicit "source update != plugin upgrade" reminder is visible
    expect(screen.getByText(/does not automatically upgrade installed plugins/i)).toBeTruthy();
    // Copyable CLI commands exist in disclosure
    expect(screen.getByText('aw cache prune')).toBeTruthy();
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
});
