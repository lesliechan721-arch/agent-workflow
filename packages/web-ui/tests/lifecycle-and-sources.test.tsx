import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { OperationProgressModal, type PendingOperationSpec } from '../src/features/lifecycle/OperationProgressModal.tsx';
import { SourcesView } from '../src/features/sources/SourcesView.tsx';
import type { SourceStatusEntry } from '../src/types.ts';
import { StartupAttentionModal } from '../src/features/lifecycle/StartupAttentionModal.tsx';
import { SyncAllModal } from '../src/features/plugins/SyncAllModal.js';
import { Diagnostics } from '../src/features/lifecycle/OperationFeedback.tsx';
import { AgentDeliveries } from '../src/features/plugins/AgentDeliveries.tsx';
import { GridAttentionBar } from '../src/features/lifecycle/OperationDisclosure.tsx';
import { attentionSummary } from '../src/features/lifecycle/attention.ts';
import { buildPluginSummaries } from '../src/utils/pluginStatus.ts';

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
            effects: [{ code: 'replaceSharedOutput', message: 'Updates shared output.', impact: 'shared' as const },
              { code: 'removeOwnedOutput', impact: 'shared' as const, message: 'Retire shared package' },
              { code: 'refreshTarget', message: 'Refresh', impact: 'selected-scope' as const }],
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
            { pluginId: 'official/decision-kit', target: 'codex' as const, scope: 'user' as const, execution: 'applied' as const },
            { pluginId: 'official/decision-kit', target: 'claude' as const, scope: 'user' as const, execution: 'failed' as const },
          ],
          remainingTargets: [{ pluginId: 'official/decision-kit', target: 'claude' as const, scope: 'user' as const }],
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
      title: 'Confirm installation', disclosedEffects: ['refreshTarget'],
      summary: 'Decision Kit (official/decision-kit)',
      request: { action: 'install', plugins: ['official/decision-kit'], scope: 'user', context: 'user' },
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

    await screen.findByText('Remove shared plugin files');
    expect(screen.queryByText('Replace shared files')).toBeNull();
    expect(screen.getByText('Remove shared plugin files').closest('[role=alert]')?.textContent).toContain('other projects');
    expect(screen.queryByText('Refresh Agent files')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /View details.*2/, expanded: false }));
    expect(screen.getByText('Replace shared files').closest('[role=alert]')).toBeNull();
    expect(screen.getByText('Refresh Agent files')).toBeTruthy();
    expect(screen.queryByText(/Updates shared output/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Technical details/ }));
    expect(screen.getByText(/Updates shared output/)).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm & run' }));

    await waitFor(() => {
      expect(executeLifecycle).toHaveBeenCalledWith(expect.objectContaining({ yes: true }), expect.any(AbortSignal), expect.any(Function));
    });
    expect(await screen.findByText(/Partially completed/i)).toBeTruthy();
    expect(screen.queryByText(/Claude timed out/i)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /View details/, expanded: false }));
    fireEvent.click(screen.getByRole('tab', { name: /Technical details/ }));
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

  it('picks a non-repository on add and keeps the path editable on edit with command guidance', async () => {
    const pickDirectory = vi.fn()
      .mockResolvedValueOnce({ status: 'selected', path: '/local', isRepository: false })
      .mockResolvedValueOnce({ status: 'unavailable', reason: 'noDesktopDialogTool' });
    const onRequestSourceMutation = vi.fn();
    const onCopyText = vi.fn();
    render(<SourcesView locale="zh-CN" loading={false}
      apiClient={{ ...createApiClient({ getToken: () => null }), pickDirectory }}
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
    expect(screen.getByRole('textbox', { name: '本地文件夹路径' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '选择文件夹…' }));
    await screen.findByDisplayValue('/local');
    fireEvent.click(screen.getByRole('button', { name: '检查并添加' }));
    expect(onRequestSourceMutation).toHaveBeenCalledWith({ action: 'add', id: 'new', path: '/local' });
    fireEvent.click(screen.getByRole('button', { name: '编辑' }));
    fireEvent.click(screen.getByRole('button', { name: '选择文件夹…' }));
    const path = screen.getByDisplayValue('/old');
    await waitFor(() => expect(document.activeElement).toBe(path));
    expect(screen.getByText(/请直接输入路径/)).toBeTruthy();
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
  expect(screen.queryByText(/^team\/a · Claude/)).toBeNull();
  expect(screen.getByText(/^team\/a · Codex/)).toBeTruthy();
  const details = screen.getByRole('button', { name: /View details.*5/, expanded: false });
  fireEvent.click(details);
  expect(screen.getByText(/^team\/a · Claude/)).toBeTruthy();
  expect(screen.getByText('Skipped')).toBeTruthy();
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

describe('Agent settings recovery', () => {
  afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
  const pluginId = 'team/demo';
  const path = '/home/.pi/settings.json';
  const issue = { code: 'hostConfigInvalid', severity: 'error', message: '', subject: { target: 'pi', scope: 'user' },
    detail: { path, reasonCode: 'hostConfigSyntaxInvalid', line: 2, column: 3 } } as const;
  const blocked = { exitCode: 3, result: { schemaVersion: 2 as const, command: 'plugin.sync', status: 'blocked' as const,
    diagnostics: [issue], data: { proceedable: false, skippedBlockedTargets: [
      { pluginId, scope: 'project' as const, target: 'pi' as const, blockerCode: issue.code, recoveryHintKey: '' },
    ] }, nextActions: [
      { kind: 'manual' as const, message: 'Review the file in your editor.' },
      { kind: 'command' as const, argv: ['aw', 'target', 'recover-config', 'pi', '--scope', 'user', '--apply'],
        requiresConfirmation: true, reason: '' },
      { kind: 'command' as const, argv: ['aw', 'plugin', 'status'], requiresConfirmation: false, reason: '' },
    ] } };
  it('renders one diagnostic per reason and file and never invents a location', () => {
    const { container } = render(<Diagnostics locale="zh-CN" items={[issue, issue,
      { ...issue, detail: { path, reasonCode: 'hostConfigDuplicateKey', line: 0, column: 2 } },
      { ...issue, detail: { path: '/other', reasonCode: 'hostConfigSyntaxInvalid', line: 9 } },
    ]} />);
    expect(container.textContent?.split(path)).toHaveLength(3);
    expect(container.textContent?.match(/第 2 行第 3 列/g)).toHaveLength(1);
    expect(container.textContent).toContain('第 9 行');
    expect(container.textContent).toContain('重复键');
    expect(container.textContent).not.toMatch(/第 0 行|第 2 列/);
  });

  it.each(['startup', 'sync'])('routes %s to the actual global file and retains uncovered next actions', async entry => {
    const onResolve = vi.fn();
    const apiClient = { ...createApiClient({ getToken: () => null }), previewLifecycle: async () => blocked };
    const summaries = buildPluginSummaries([{ pluginId, sourceId: 'team', name: 'demo', version: '1' }], {
      requirements: { state: 'valid', declarations: [{ scope: 'project', state: 'valid', roots: [pluginId] }] },
      inventory: [{ pluginId, sourceId: 'team', sourceState: 'ready', blockerCodes: [], targetResults: [
        { pluginId, requirementScope: 'project', target: 'pi', summary: 'blocked', blockerCodes: [issue.code] },
      ] }],
    }, 'project');
    const displayNames = new Map([[pluginId, 'Demo Plugin']]);
    render(entry === 'startup'
      ? <StartupAttentionModal apiClient={apiClient} activeContext={{ kind: 'project', projectRoot: '/project' }}
        pluginDisplayNames={displayNames}
        updates={[]} locale="en" automatic={false} attention={attentionSummary(summaries, false)} onResolve={onResolve}
        onPresent={vi.fn()} onActivated={vi.fn()} onClose={vi.fn()} onBusyChange={vi.fn()} onRefresh={vi.fn()} />
      : <SyncAllModal apiClient={apiClient} summaries={summaries} updates={[]}
        activeContext={{ kind: 'project', projectRoot: '/project' }}
        pluginDisplayNames={displayNames}
        locale="en" onResolve={onResolve} onClose={vi.fn()} onCompleted={vi.fn()} />);
    const recover = await screen.findByRole('button', { name: /Demo Plugin · Pi · Global · Recover settings/ });
    expect(recover.getAttribute('aria-label')).not.toContain(pluginId);
    expect(screen.getByRole('button', { name: 'Open containing folder' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Copy path' })).toBeTruthy();
    expect(screen.getByText('Affected items: 1')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Additional diagnostics/ })).toBeNull();
    fireEvent.click(recover);
    expect(onResolve).toHaveBeenCalledWith({ pluginId, target: 'pi', scope: 'user', path, code: issue.code });
    expect(screen.queryByText('Review the file in your editor.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /View details.*2/, expanded: false }));
    expect(screen.getByText('Review the file in your editor.')).toBeTruthy();
    expect(screen.getByText('aw plugin status')).toBeTruthy();
    expect(screen.queryByText(/^aw target recover-config/)).toBeNull();
  });

  it('combines source preview diagnostics across the startup dialog into a single actionable cause', async () => {
    const apiClient: ApiClient = { ...createApiClient({ getToken: () => null }), previewSourceMutation: async ({ id }) => ({
      exitCode: 0, result: { schemaVersion: 2, command: 'source.sync', status: 'success',
        diagnostics: [{ ...issue, subject: { ...issue.subject, pluginId: id + '/demo' } },
          { code: 'nativeStateUnreadable', message: '', severity: 'warning' }],
        data: { sourceId: id, dryRun: true }, nextActions: [] },
    }) };
    render(<StartupAttentionModal apiClient={apiClient} activeContext="user" pluginDisplayNames={undefined}
      updates={['one', 'two'].map(sourceId => ({ source: { sourceId }, remote: { sourceId, checked: true } }))}
      locale="en" automatic={false} attention={attentionSummary([], false)} onResolve={vi.fn()}
      onPresent={vi.fn()} onActivated={vi.fn()} onClose={vi.fn()} onBusyChange={vi.fn()} onRefresh={vi.fn()} />);
    expect(await screen.findAllByRole('button', { name: /Recover settings/ })).toHaveLength(1);
    expect(screen.getByText('Affected items: 2')).toBeTruthy();
    expect(screen.queryByText('Cannot read Agent state')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /View details.*1/, expanded: false }));
    expect(screen.getByText('Cannot read Agent state')).toBeTruthy();
    expect(screen.getAllByText(/Damaged Agent settings file/)).toHaveLength(1);
  });

  it.each(['partial', 'blocked', 'failed', 'moved-unverified', 'empty', 'missing'])('streams recovery, preserves the copy and avoids re-isolation after %s', async outcome => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const retained = outcome === 'moved-unverified';
    const unknownRoots = outcome === 'empty' || outcome === 'missing';
    const saved = retained ? '/repo/.pi/.retained' : '/aw/quarantine/host-config/backup.json';
    const request = { target: 'pi', context: 'project', projectRoot: '/repo', scope: 'project',
      expectedPath: '/repo/.pi/settings.json', apply: true } as const;
    const confirmation = { required: true, provided: false, effects: [
      { code: 'recoverHostConfig', impact: 'selected-scope', subject: { target: 'pi', scope: 'project' } },
    ] };
    const data = { target: 'pi', scope: 'project', operationId: 'recovery', slotPath: request.expectedPath,
      slotStatus: 'corrupted', parseError: issue.detail, confirmation, quarantineStatus: 'notStarted', applyRequested: true };
    const preview = { exitCode: 0, result: { command: 'target.recover-config', status: 'success',
      data, diagnostics: [], nextActions: [] } };
    const sync = { ...preview.result, command: 'plugin.sync', data: { request: { plugins: [pluginId] },
      confirmation: { ...confirmation, effects: [{ code: 'trustHostProject', impact: 'selected-scope' }] } } };
    const receipt = { exitCode: 4, result: { ...preview.result, status: 'partial',
      nextActions: retained ? [] : [{ kind: 'command', argv: unknownRoots ? ['aw', 'plugin', 'status', '--context', 'project']
        : ['aw', 'plugin', 'sync', pluginId, '--context', 'project', '--target', 'pi'] }],
      data: { ...data,
      quarantineStatus: retained ? 'failed' : 'succeeded', action: retained ? outcome : 'quarantined',
      backupPath: retained ? null : saved, retainedStagingPath: retained ? saved : null,
      apply: retained ? null : unknownRoots ? { ...sync, status: 'blocked',
        data: { request: outcome === 'empty' ? { plugins: [] } : {} } } : { ...sync, status: outcome },
    } } };
    let finish!: () => void;
    const fetchImpl = vi.fn<typeof fetch>(async (url, init) => {
      if (url === '/api/lifecycle/preview') return Response.json({ exitCode: 0, result: sync });
      if (url === '/api/targets/host-config/recover/preview') return Response.json(preview);
      if (url !== '/api/targets/host-config/recover' || new Headers(init?.headers).get('Accept') !== 'application/x-ndjson') throw Error();
      return new Response(new ReadableStream({ start(controller) {
        const send = (value: object) => controller.enqueue(new TextEncoder().encode(JSON.stringify(value) + '\n'));
        send({ protocol: 'aw.progress.v1', event: 'progress', operationId: 'recovery', operationKind: 'target',
          stage: 'config-write', status: 'running', target: 'pi', detailKey: 'host-config-quarantine' });
        finish = () => { send({ event: 'result', receipt }); controller.close(); };
      } }), { headers: { 'content-type': 'application/x-ndjson' } });
    });
    render(<OperationProgressModal operation={{ kind: 'host-config', title: 'Recover', summary: 'Pi', request }}
      pluginDisplayNames={undefined}
      apiClient={createApiClient({ getToken: () => null, fetchImpl })} locale="en" onClose={vi.fn()} onCompleted={vi.fn()} />);
    const confirm = await screen.findByRole('button', { name: 'Confirm & run' });
    expect(screen.getByRole('dialog').textContent).toMatch(/line 2, column 3/i);
    expect(screen.getByRole('dialog').textContent).toContain('$AW_HOME');
    const before = fetchImpl.mock.calls.length;
    fireEvent.click(confirm);
    await screen.findByText(/backing up/i);
    expect(JSON.parse(String(fetchImpl.mock.calls.at(-1)?.[1]?.body))).toEqual({ ...request, yes: true });
    await act(async () => finish());
    expect((await screen.findByText(saved)).closest('details')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Copy path' }));
    expect(writeText).toHaveBeenCalledWith(saved);
    if (retained) {
      expect(screen.getByRole('dialog').textContent).toMatch(/only copy/i);
      expect(screen.queryByRole('button', { name: /continue sync|retry|check again/i })).toBeNull();
    } else if (unknownRoots) {
      expect(screen.queryByRole('button', { name: /continue sync|retry|check again/i })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /View details.*1/, expanded: false }));
      expect(screen.getByText('aw plugin status --context project')).toBeTruthy();
      expect(fetchImpl.mock.calls.slice(before).map(([url]) => url)).toEqual(['/api/targets/host-config/recover']);
    } else {
      expect(screen.queryByText(/^aw plugin sync team/)).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Continue sync/ }));
      await screen.findByText('Will run automatically');
      expect(screen.getByText(saved)).toBeTruthy();
      expect(fetchImpl.mock.calls.slice(before).map(([url]) => url)).toEqual([
        '/api/targets/host-config/recover', '/api/lifecycle/preview',
      ]);
      expect(JSON.parse(String(fetchImpl.mock.calls.at(-1)?.[1]?.body))).toEqual({
        action: 'sync', plugins: [pluginId], targets: ['pi'], context: 'project', projectRoot: '/repo',
      });
    }
  });

  it('uses a single collapsed 3-tab details drawer, hides permissions from L1, shows calm auto-trust, and renders pure displayName in OperationProgressView', async () => {
    const previewLifecycle = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2 as const,
        command: 'plugin.sync',
        status: 'success' as const,
        data: {
          dryRun: true,
          confirmation: {
            required: true,
            provided: false,
            effects: [
              { code: 'trustHostProject', impact: 'selected-scope' as const, subject: { target: 'codex', scope: 'project' as const }, message: 'Trust Codex' },
              {
                code: 'changeHostPermissions', impact: 'selected-scope' as const,
                subject: { pluginId: 'official/web-feedback', target: 'grok', scope: 'project' as const, field: 'permissions.web-feedback-read' },
                message: 'Allow 3 read-only web-feedback rules.',
              },
              {
                code: 'hostPermissionAdditionalImpact', impact: 'selected-scope' as const,
                subject: { pluginId: 'official/web-feedback', target: 'grok', scope: 'project' as const, field: 'permissions.web-feedback-control' },
                message: 'Prefix rule may match related commands.',
              },
              { code: 'refreshTarget', impact: 'selected-scope' as const, subject: { pluginId: 'official/web-feedback', target: 'grok', scope: 'project' as const }, message: 'Refresh Grok' },
            ],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    }));
    let finish!: () => void;
    const gate = new Promise<void>(r => { finish = r; });
    const executeLifecycle = vi.fn(async (_req: unknown, _signal?: AbortSignal, progress?: (f: unknown) => void) => {
      progress?.({
        protocol: 'aw.progress.v1', event: 'progress', operationId: 'op1', operationKind: 'lifecycle',
        stage: 'deliver', status: 'running', pluginId: 'official/web-feedback', target: 'grok', current: 0, total: 1,
      });
      await gate;
      return {
        exitCode: 0,
        result: {
          schemaVersion: 2 as const,
          command: 'plugin.sync',
          status: 'success' as const,
          data: {
            nodeResults: [{ pluginId: 'official/web-feedback', target: 'grok' as const, scope: 'project' as const, execution: 'applied' as const }],
          },
          diagnostics: [{
            code: 'hostPermissionAdditionalImpact',
            severity: 'warning' as const,
            message: 'Post-exec Grok prefix note.',
            subject: { pluginId: 'official/web-feedback', target: 'grok', scope: 'project' as const },
            detail: { reasonCode: 'grok-manual-restriction-preserved' },
          }],
          nextActions: [],
        },
      };
    });

    const displayNames = new Map([['official/web-feedback', '网页批注']]);
    render(
      <OperationProgressModal
        pluginDisplayNames={displayNames}
        operation={{
          kind: 'lifecycle', level: 'L1', title: '确认同步', summary: '同步插件',
          request: { action: 'sync', plugins: ['official/web-feedback'], context: 'project', projectRoot: '/repo' },
        }}
        locale="zh-CN"
        activeContext={{ kind: 'project', projectRoot: '/repo' }}
        apiClient={{ ...createApiClient({ getToken: () => null }), previewLifecycle, executeLifecycle } as ApiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
      />,
    );

    const dialog = screen.getByRole('dialog');
    await screen.findByText('将自动完成');
    // L1 MUST NOT leak internal field names, MUST NOT have high-risk alert for permissions/trust
    expect(dialog.textContent).not.toContain('permissions.web-feedback-read');
    expect(dialog.textContent).not.toContain('高危影响');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(dialog.textContent).toContain('Codex');
    // Single collapsed details drawer with aria-expanded="false"
    const drawerToggle = screen.getByRole('button', { name: /查看详情/, expanded: false });
    fireEvent.click(drawerToggle);
    expect(drawerToggle.getAttribute('aria-expanded')).toBe('true');
    const permTab = screen.getByRole('tab', { name: /权限说明/ });
    const changesTab = screen.getByRole('tab', { name: /变更明细/ });
    const techTab = screen.getByRole('tab', { name: /技术详情/ });
    expect(changesTab).toBeTruthy();
    expect(techTab).toBeTruthy();
    fireEvent.click(permTab);
    expect(dialog.textContent).toContain('Allow 3 read-only web-feedback rules.');
    expect(dialog.textContent).toContain('Prefix rule may match related commands.');
    expect(dialog.textContent).not.toContain('permissions.web-feedback-read');

    // Execute -> OperationProgressView uses pure displayName (网页批注), NOT raw official/web-feedback
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    expect(await screen.findByText(/正在更新 网页批注.*Grok/)).toBeTruthy();
    expect(dialog.textContent).not.toContain('official/web-feedback');
    await act(async () => finish());

    // Post-execution: Permission tab still preserves post-execution permission diagnostics
    const postDrawer = await screen.findByRole('button', { name: /查看详情/, expanded: false });
    fireEvent.click(postDrawer);
    fireEvent.click(screen.getByRole('tab', { name: /权限说明/ }));
    expect(dialog.textContent).toContain('Post-exec Grok prefix note.');
  });

  it('provides a zero-side-effect "Ask an Agent to repair in place" collapsed entry inside hostConfigInvalid backup-and-reset modal', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const executeHostConfigRecovery = vi.fn();
    const previewHostConfigRecovery = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2 as const,
        command: 'target.recover-config',
        status: 'success' as const,
        data: {
          schemaVersion: 1 as const,
          operationId: 'rec-1',
          target: 'codex' as const,
          scope: 'user' as const,
          slotPath: '/home/u/.codex/config.toml',
          format: 'toml' as const,
          slotStatus: 'corrupted' as const,
          parseError: { format: 'toml' as const, reasonCode: 'hostConfigSyntaxInvalid' as const, line: 4, column: 2 },
          quarantineStatus: 'notStarted' as const,
          action: 'none' as const,
          backupPath: null,
          retainedStagingPath: null,
          dryRun: true,
          applyRequested: true,
          apply: null,
          confirmation: {
            required: true,
            provided: false,
            effects: [{ code: 'recoverHostConfig', impact: 'user-wide' as const, subject: { target: 'codex', scope: 'user' as const }, message: 'Reset global config' }],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    }));
    render(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={{
          kind: 'host-config', level: 'L2', title: '备份并重置恢复', summary: 'Codex · 全局',
          confirmLabel: '备份并重置恢复',
          request: { target: 'codex', scope: 'user', context: 'user', expectedPath: '/home/u/.codex/config.toml', apply: true },
        }}
        locale="zh-CN"
        apiClient={{ ...createApiClient({ getToken: () => null }), previewHostConfigRecovery, executeHostConfigRecovery } as unknown as ApiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
      />,
    );
    await screen.findByRole('button', { name: '备份并重置恢复' });
    const altBtn = screen.getByRole('button', { name: /交给 Agent 处理/, expanded: false });
    fireEvent.click(altBtn);
    expect(altBtn.getAttribute('aria-expanded')).toBe('true');
    const copyPrompt = screen.getByRole('button', { name: /复制提示词/ });
    fireEvent.click(copyPrompt);
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const copiedText = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(copiedText).toContain('/home/u/.codex/config.toml');
    expect(copiedText).toMatch(/原地修复|保留/);
    expect(copiedText).toMatch(/不要重置|不重置/);
    // CRITICAL: copying in-place repair prompt MUST NEVER trigger backup/quarantine/reset
    expect(executeHostConfigRecovery).not.toHaveBeenCalled();
  });

  it('wires AiHandoffCard across StartupAttentionModal, GridAttentionBar (multi-plugin), and AgentDeliveries with Agent switching and clipboard fallback', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const enabledTargets = [
      { id: 'codex' as const, selected: false, availability: 'available' as const },
      { id: 'pi' as const, selected: true, availability: 'available' as const },
      { id: 'grok' as const, selected: true, availability: 'available' as const },
    ];
    const items = [
      { pluginId: 'official/dev-workflow', sourceId: 'official', name: 'dev-workflow', version: '1.0', displayName: '研发工作流' },
      { pluginId: 'official/web-feedback', sourceId: 'official', name: 'web-feedback', version: '1.0', displayName: '网页批注' },
    ];
    const statusData = {
      requirements: { state: 'valid' as const, declarations: [{ scope: 'project' as const, state: 'valid' as const, roots: items.map(i => i.pluginId) }] },
      inventory: items.map(item => ({
        pluginId: item.pluginId, sourceId: 'official', sourceState: 'ready' as const, blockerCodes: [],
        targetResults: [{
          pluginId: item.pluginId, requirementScope: 'project' as const, target: 'grok' as const,
          summary: 'blocked' as const, blockerCodes: ['grokProjectAuthorizationDenied'],
          own: { physicalScope: 'project' as const },
        }],
      })),
    };
    const summaries = buildPluginSummaries(items, statusData, 'project');
    const grokDiags = items.map(item => ({
      code: 'grokProjectAuthorizationDenied', severity: 'error' as const, message: 'Denied in Grok',
      subject: { pluginId: item.pluginId, target: 'grok', scope: 'project' as const },
    }));

    // 1. GridAttentionBar merges both plugins into 1 root cause with full plugin set & Agent switcher
    const { unmount } = render(
      <GridAttentionBar
        summaries={summaries}
        locale="zh-CN"
        statusDiagnostics={grokDiags}
        activeContext={{ kind: 'project', projectRoot: '/repo/app' }}
        enabledTargets={enabledTargets}
        apiClient={createApiClient({ getToken: () => null })}
        onOperation={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /待处理异常.*1/, expanded: false }));
    const gridHandoff = screen.getByRole('region', { name: '需要 Agent 协助' });
    expect(gridHandoff.textContent).toContain('影响 2 个插件');
    expect(gridHandoff.textContent).toContain('研发工作流、网页批注');
    // Default agent is first enabled available Agent in canonical order (Grok)
    expect(within(gridHandoff).getByRole('button', { name: 'Grok', pressed: true })).toBeTruthy();
    // Switch to Codex -> prefix switches to $aw-help
    fireEvent.click(within(gridHandoff).getByRole('button', { name: 'Codex' }));
    fireEvent.click(within(gridHandoff).getByRole('button', { name: '复制提示词' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    expect(writeText.mock.calls[0]?.[0]).toMatch(/^\$aw-help\n/);
    expect(writeText.mock.calls[0]?.[0]).toContain('official/dev-workflow');
    expect(writeText.mock.calls[0]?.[0]).toContain('official/web-feedback');
    expect(await within(gridHandoff).findByText('已复制')).toBeTruthy();
    unmount();

    // 2. AgentDeliveries shows compact "交给 Agent 处理" on non-hostConfigInvalid blocked row + clipboard fallback
    vi.stubGlobal('navigator', { clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) } });
    render(
      <AgentDeliveries
        apiClient={createApiClient({ getToken: () => null })}
        activeContext={{ kind: 'project', projectRoot: '/repo/app' }}
        enabledTargets={enabledTargets}
        locale="zh-CN"
        summary={summaries[0]!}
        diagnostics={grokDiags}
        location="project"
        onOperation={vi.fn()}
      />,
    );
    const askBtn = screen.getByRole('button', { name: /Grok · 交给 Agent 处理/, expanded: false });
    fireEvent.click(askBtn);
    expect(askBtn.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Pi' }));
    fireEvent.click(screen.getByRole('button', { name: '复制提示词' }));
    // Clipboard unavailable/rejected -> renders selectable read-only textarea fallback
    const fallbackBox = await screen.findByRole('textbox', { name: '脱敏求助提示词' }) as HTMLTextAreaElement;
    expect(fallbackBox.readOnly).toBe(true);
    expect(fallbackBox.value).toMatch(/^\/skill:aw-help\n/);
    expect(fallbackBox.value).toContain('grokProjectAuthorizationDenied');
  });

  it('AF-A1: preserves project context + projectRoot while keeping user scope on target in OperationProgressModal in-place repair and AgentDeliveries', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const previewHostConfigRecovery = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2 as const,
        command: 'target.recover-config',
        status: 'success' as const,
        data: {
          schemaVersion: 1 as const,
          operationId: 'rec-pi',
          target: 'pi' as const,
          scope: 'user' as const,
          slotPath: '/repo/proj/pi-agent/settings.json',
          format: 'json' as const,
          slotStatus: 'corrupted' as const,
          parseError: { format: 'json' as const, reasonCode: 'hostConfigSyntaxInvalid' as const, line: 1, column: 2 },
          quarantineStatus: 'notStarted' as const,
          action: 'none' as const,
          backupPath: null,
          retainedStagingPath: null,
          dryRun: true,
          applyRequested: true,
          apply: null,
          confirmation: {
            required: true,
            provided: false,
            effects: [{ code: 'recoverHostConfig', impact: 'user-wide' as const, subject: { target: 'pi', scope: 'user' as const }, message: 'Reset Pi global config' }],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const { unmount } = render(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={{
          kind: 'host-config', level: 'L2', title: '备份并重置恢复', summary: 'Pi · 全局',
          confirmLabel: '备份并重置恢复',
          request: {
            target: 'pi',
            scope: 'user',
            context: 'project',
            projectRoot: '/repo/proj',
            expectedPath: '/repo/proj/pi-agent/settings.json',
            apply: true,
          },
        }}
        locale="zh-CN"
        activeContext={{ kind: 'project', projectRoot: '/repo/proj' }}
        apiClient={{ ...createApiClient({ getToken: () => null }), previewHostConfigRecovery } as unknown as ApiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
      />,
    );
    await screen.findByRole('button', { name: '备份并重置恢复' });
    fireEvent.click(screen.getByRole('button', { name: /交给 Agent 处理/, expanded: false }));
    fireEvent.click(screen.getByRole('button', { name: /复制提示词/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const repairPrompt = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(repairPrompt).toContain('- 上下文：当前项目（/repo/proj）');
    expect(repairPrompt).toContain('目标：Pi · 全局');
    expect(repairPrompt).toContain('文件：/repo/proj/pi-agent/settings.json');
    unmount();

    // AgentDeliveries: project activeContext with a user-scope physical delivery blocked on Pi
    writeText.mockClear();
    const items = [{ pluginId: 'official/dev-workflow', sourceId: 'official', name: 'dev-workflow', version: '1.0', displayName: '研发工作流' }];
    const statusData = {
      requirements: { state: 'valid' as const, declarations: [{ scope: 'project' as const, state: 'valid' as const, roots: ['official/dev-workflow'] }] },
      inventory: [{
        pluginId: 'official/dev-workflow', sourceId: 'official', sourceState: 'ready' as const, blockerCodes: [],
        targetResults: [{
          pluginId: 'official/dev-workflow', requirementScope: 'project' as const, target: 'pi' as const,
          summary: 'blocked' as const, blockerCodes: ['piProjectTrustDenied'],
          own: { physicalScope: 'user' as const },
        }],
      }],
    };
    const summaries = buildPluginSummaries(items, statusData, 'project');
    render(
      <AgentDeliveries
        apiClient={createApiClient({ getToken: () => null })}
        activeContext={{ kind: 'project', projectRoot: '/repo/proj' }}
        locale="zh-CN"
        summary={summaries[0]!}
        diagnostics={[{
          code: 'piProjectTrustDenied', severity: 'error' as const, message: 'Denied',
          subject: { pluginId: 'official/dev-workflow', target: 'pi', scope: 'user' as const },
        }]}
        location="project"
        onOperation={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /Pi · 交给 Agent 处理/, expanded: false }));
    fireEvent.click(screen.getByRole('button', { name: /复制提示词/ }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const deliveryPrompt = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(deliveryPrompt).toContain('- 上下文：当前项目（/repo/proj）');
    expect(deliveryPrompt).toContain('目标：Pi · 全局');
  });

  it('A-A02: renders concrete trust target paths in Changes tab without leaking subject.field and retains applied permission effects after execution', async () => {
    const previewLifecycle = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2 as const,
        command: 'plugin.sync',
        status: 'success' as const,
        data: {
          dryRun: true,
          confirmation: {
            required: true,
            provided: false,
            effects: [
              {
                code: 'trustHostProject',
                impact: 'selected-scope' as const,
                subject: { target: 'codex', scope: 'project' as const, field: 'internal.secretField' },
                message: 'Trust project /repo/app in Codex (/home/u/.codex/config.toml).',
              },
              {
                code: 'changeHostPermissions',
                impact: 'selected-scope' as const,
                subject: { pluginId: 'official/web-feedback', target: 'grok', scope: 'project' as const, field: 'permissions.web-feedback-read' },
                message: 'Configure permissions in /repo/app/.grok/config.toml\nallow shell aw-wf',
              },
            ],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    }));
    const executeLifecycle = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2 as const,
        command: 'plugin.sync',
        status: 'success' as const,
        data: {
          nodeResults: [{ pluginId: 'official/web-feedback', target: 'grok' as const, scope: 'project' as const, execution: 'applied' as const }],
          confirmation: {
            required: true,
            provided: true,
            effects: [
              {
                code: 'trustHostProject',
                impact: 'selected-scope' as const,
                subject: { target: 'codex', scope: 'project' as const },
                message: 'Trust project /repo/app in Codex (/home/u/.codex/config.toml).',
              },
              {
                code: 'changeHostPermissions',
                impact: 'selected-scope' as const,
                subject: { pluginId: 'official/web-feedback', target: 'grok', scope: 'project' as const, field: 'permissions.web-feedback-read' },
                message: 'Configure permissions in /repo/app/.grok/config.toml\nallow shell aw-wf',
              },
            ],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    }));

    render(
      <OperationProgressModal
        pluginDisplayNames={new Map([['official/web-feedback', '网页批注']])}
        operation={{
          kind: 'lifecycle', level: 'L1', title: '确认同步', summary: '同步插件',
          request: { action: 'sync', plugins: ['official/web-feedback'], context: 'project', projectRoot: '/repo/app' },
        }}
        locale="zh-CN"
        activeContext={{ kind: 'project', projectRoot: '/repo/app' }}
        apiClient={{ ...createApiClient({ getToken: () => null }), previewLifecycle, executeLifecycle } as ApiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
      />,
    );

    const dialog = screen.getByRole('dialog');
    await screen.findByText('将自动完成');
    fireEvent.click(screen.getByRole('button', { name: /查看详情/, expanded: false }));
    // Changes tab (default active) must show concrete trust target paths and never leak subject.field
    expect(dialog.textContent).toContain('/repo/app');
    expect(dialog.textContent).toContain('/home/u/.codex/config.toml');
    expect(dialog.textContent).not.toContain('internal.secretField');

    // Execute -> L1 must NOT re-show "将自动完成", while L2 Permissions tab retains applied changeHostPermissions even with diagnostics: []
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));
    await screen.findByText('已完成');
    expect(within(dialog).queryByText('将自动完成')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /查看详情/, expanded: false }));
    fireEvent.click(screen.getByRole('tab', { name: /权限说明/ }));
    expect(dialog.textContent).toContain('Configure permissions in /repo/app/.grok/config.toml');
    expect(dialog.textContent).toContain('allow shell aw-wf');
  });

  it('does not render removed trustHostPlugin as an auto-trust summary on Grok global preview', async () => {
    const previewLifecycle = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2 as const,
        command: 'plugin.sync',
        status: 'success' as const,
        data: {
          dryRun: true,
          confirmation: {
            required: true,
            provided: false,
            effects: [
              {
                code: 'trustHostPlugin',
                impact: 'selected-scope' as const,
                subject: { pluginId: 'official/web-feedback', target: 'grok', scope: 'user' as const },
                message: 'Legacy trustHostPlugin effect',
              },
            ],
          },
        },
        diagnostics: [],
        nextActions: [],
      },
    }));
    render(
      <OperationProgressModal
        pluginDisplayNames={new Map([['official/web-feedback', '网页批注']])}
        operation={{
          kind: 'lifecycle', level: 'L1', title: '确认同步', summary: '同步插件',
          request: { action: 'sync', plugins: ['official/web-feedback'], context: 'user' },
        }}
        locale="zh-CN"
        activeContext="user"
        apiClient={{ ...createApiClient({ getToken: () => null }), previewLifecycle } as ApiClient}
        onClose={vi.fn()}
        onCompleted={vi.fn(async () => {})}
      />,
    );
    const dialog = screen.getByRole('dialog');
    await screen.findByText('还有其他变更');
    expect(within(dialog).queryByText('将自动完成')).toBeNull();
    expect(dialog.textContent).not.toContain('授信并安装所选插件');
  });
});
