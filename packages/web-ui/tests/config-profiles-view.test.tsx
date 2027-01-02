import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { ProfileSwitchFooter } from '../src/features/profiles/ProfileSwitchFooter.tsx';
import { omitDraftIssues } from '../src/features/profiles/profileEditorModel.ts';
import { getMessages } from '../src/i18n/messages.ts';
import type {
  CliReceipt,
  ConfigProfileApplyData,
  ConfigProfileIssueItem,
  ConfigProfilePruneData,
  OperationProgressFrame,
  OperationStreamFrame,
  ConfigProfileDocumentDto,
  ConfigProfileFieldDiffDto,
  ConfigProfileListData,
  ConfigProfileShowData,
  ConfigProfileSummaryDto,
} from '../src/types.ts';

function checkImpactOrder(dialog: HTMLElement, title: string) {
  const warning = within(dialog).getByText('额外影响提示');
  const main = within(dialog).getByText(title);
  const routine = within(dialog).getByRole('button', { name: /常规变更影响/, expanded: false });
  expect(warning.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(main.compareDocumentPosition(routine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
}

function okReceipt<T extends object>(command: string, data: T): CliReceipt<T> {
  return {
    exitCode: 0,
    result: {
      schemaVersion: 2,
      command,
      status: 'success',
      data,
      diagnostics: [],
      nextActions: [],
    },
  };
}

function makeNdjsonResponse(frames: OperationStreamFrame<ConfigProfileApplyData>[], closeEarly = false): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
      }
      if (!closeEarly) {
        controller.close();
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8' },
  });
}

const profileIssueDefaults = {
  obsoleteCount: 0, blockingIssueCount: 0, inactiveLayerCount: 0, prunableIssueCount: 0, canEdit: true,
};

function createBaseMockApiClient(overrides: Partial<Record<keyof ApiClient, unknown>> = {}) {
  const summaries: ConfigProfileSummaryDto[] = [
    {
      id: 'full-power',
      name: '全量主力方案',
      description: '启用全部执行器与高配路由',
      status: 'matched',
      active: true, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 0,
    },
    {
      id: 'no-codex',
      name: '省额降级方案',
      description: '移除 Codex 并收窄下游候选池',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 6,
    },
    {
      id: 'broken-source',
      name: '失效来源方案',
      description: '来源已被重绑',
      status: 'invalid',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 0,
      blockingIssueCount: 1, invalidCode: 'profileSourceIdentityMismatch',
      invalidReason: '插件源 official 的来源身份与方案记录不一致',
    },
  ];

  const baseDoc: ConfigProfileDocumentDto = {
    schemaVersion: 2,
    id: 'no-codex',
    name: '省额降级方案',
    description: '移除 Codex 并收窄下游候选池',
    plugins: {
      'official/agent-subagent': {
        binding: { kind: 'source', sourceIdentity: 'git:official#main' },
        common: {
          set: { routingMode: 'conservative' },
        },
      },
      'official/dev-workflow': {
        binding: { kind: 'source', sourceIdentity: 'git:official#main' },
        common: {
          set: { reviewExecutor: 'pi-fast' },
        },
      },
    },
  };

  const fiveUnsetDiffs: ConfigProfileFieldDiffDto[] = [
    {
      pluginId: 'official/agent-subagent',
      layer: 'codex',
      fieldKey: 'routingMode',
      kind: 'unset',
      currentValue: 'aggressive',
      effectiveAfterUnset: {
        validity: 'valid',
        sourceLayer: 'common',
        value: 'balanced',
      },
    },
    {
      pluginId: 'official/agent-subagent',
      layer: 'common',
      fieldKey: 'maxConcurrency',
      kind: 'unset',
      currentValue: 4,
      effectiveAfterUnset: {
        validity: 'valid',
        sourceLayer: 'default',
        value: 2,
      },
    },
    {
      pluginId: 'official/agent-subagent',
      layer: 'common',
      fieldKey: 'customLabel',
      kind: 'unset',
      currentValue: 'nightly',
      effectiveAfterUnset: {
        validity: 'missing',
        sourceLayer: 'missing',
      },
    },
    {
      pluginId: 'official/dev-workflow',
      layer: 'codex',
      fieldKey: 'reviewExecutor',
      kind: 'unset',
      currentValue: 'codex-main',
      effectiveAfterUnset: {
        validity: 'invalid',
        sourceLayer: 'common',
        issues: [{ type: 'invalid-config', key: 'reviewExecutor', message: '引用的执行器 codex 已不存在' }],
      },
    },
    {
      pluginId: 'official/dev-workflow',
      layer: 'common',
      fieldKey: 'defaultExecutor',
      kind: 'unset',
      currentValue: 'pi-fast',
      effectiveAfterUnset: {
        validity: 'invalid',
        sourceLayer: 'default',
        issues: [{ type: 'invalid-config', key: 'defaultExecutor', message: '默认值指向已删除执行器' }],
      },
    },
    {
      pluginId: 'official/dev-workflow',
      layer: 'common',
      fieldKey: 'parallelism',
      kind: 'change',
      currentValue: 3,
      targetValue: 1,
    },
    {
      pluginId: 'official/agent-subagent',
      layer: 'common',
      fieldKey: 'unchangedMode',
      kind: 'unchanged',
      currentValue: 'auto',
      targetValue: 'auto',
    },
  ];

  const subagentSchema = {
    fields: {
      routingMode: {
        type: 'string',
        title: '路由策略',
        default: 'balanced',
        choices: {
          allowCustom: false,
          presets: [
            { id: 'balanced', title: '平衡', value: 'balanced' },
            { id: 'conservative', title: '省额', value: 'conservative' },
          ],
        },
      },
      apiSecret: {
        type: 'string',
        title: 'API 密钥',
        sensitive: true,
      },
    },
  };

  const devWorkflowSchema = {
    fields: {
      reviewExecutor: {
        type: 'string',
        title: '审查执行器',
        suggestions: {
          provider: 'executors', plugin: 'agent-subagent',
          title: '可用执行器推荐',
        },
      },
    },
  };

  const mocks = {
    getBootstrap: vi.fn(async () => ({
      cwd: '/tmp/workspace',
      uiState: {
        schemaVersion: 1 as const,
        locale: 'zh-CN' as const,
        onboardingDismissed: true,
        recentProjects: [],
        activeProjectRoot: null,
      },
      projects: [],
      activeProjectRoot: null,
      cli: { version: '0.1.0', capabilities: [], upgradeState: { kind: 'none' as const } },
    })),
    patchUiState: vi.fn(async (patch: { locale?: 'zh-CN' | 'en' }) => ({
      uiState: {
        schemaVersion: 1 as const,
        locale: patch.locale ?? 'zh-CN',
        onboardingDismissed: true,
        recentProjects: [],
        activeProjectRoot: null,
      },
      projects: [],
      activeProjectRoot: null,
    })),
    getTargets: vi.fn(async () =>
      okReceipt('target.list', {
        availability: [
          { id: 'codex' as const, selected: true, availability: 'available' as const },
          { id: 'claude' as const, selected: true, availability: 'available' as const },
        ],
      }),
    ),
    getPlugins: vi.fn(async (_ctx: unknown, locale: 'zh-CN' | 'en') => ({
      list: okReceipt('plugin.list', {
        items: [
          {
            pluginId: 'official/agent-subagent',
            sourceId: 'official',
            name: 'agent-subagent',
            kind: 'host' as const,
            version: '1.2.0',
            displayName: locale === 'en' ? 'Subagent Runner' : '子代理调度',
          },
          {
            pluginId: 'official/dev-workflow',
            sourceId: 'official',
            name: 'dev-workflow',
            kind: 'host' as const,
            version: '1.0.0',
            displayName: locale === 'en' ? 'Dev Workflow' : '开发工作流',
          },
        ],
      }),
      status: okReceipt('plugin.status', {
        requirements: {
          state: 'valid',
          declarations: [
            {
              scope: 'user' as const,
              state: 'valid',
              roots: ['official/agent-subagent', 'official/dev-workflow'],
            },
          ],
        },
        inventory: [
          {
            pluginId: 'official/agent-subagent',
            sourceId: 'official',
            sourceState: 'ready',
            blockerCodes: [],
            targetResults: [
              { pluginId: 'official/agent-subagent', requirementScope: 'user' as const, target: 'codex' as const, summary: 'ready' as const, blockerCodes: [] },
              { pluginId: 'official/agent-subagent', requirementScope: 'user' as const, target: 'claude' as const, summary: 'ready' as const, blockerCodes: [] },
            ],
          },
          {
            pluginId: 'official/dev-workflow',
            sourceId: 'official',
            sourceState: 'ready',
            blockerCodes: [],
            targetResults: [
              { pluginId: 'official/dev-workflow', requirementScope: 'user' as const, target: 'codex' as const, summary: 'ready' as const, blockerCodes: [] },
            ],
          },
        ],
      }),
    })),
    getSources: vi.fn(async () =>
      okReceipt('source.status', {
        primarySourceId: 'official',
        sources: [
          {
            sourceId: 'official',
            configuredSourceIdentity: 'git:official#main',
            activeReady: true,
          },
        ],
      }),
    ),
    getPluginConfig: vi.fn(async (_sourceId: string, pluginName: string, _ctx: unknown, _locale: string, platform?: string) => {
      if (pluginName === 'agent-subagent') {
        return {
          schema: okReceipt('plugin.config.schema', {
            ...subagentSchema,
            configurableLayers: ['common', 'codex', 'claude'],
          }),
          get: okReceipt('plugin.config.get', {
            configurableLayers: ['common', 'codex', 'claude'],
            fields: [
              {
                key: 'routingMode',
                valueState: platform ? 'default' : 'configured',
                effectiveValue: 'balanced',
                sourceLayer: platform ? 'common' : 'common',
                storedSourceLayer: platform ? undefined : 'common',
                storedValue: platform ? undefined : 'balanced',
              },
              {
                key: 'apiSecret',
                valueState: 'configured',
                effectiveValue: '[redacted]',
                sourceLayer: 'common',
                storedSourceLayer: 'common',
              },
            ],
          }),
        };
      }
      return {
        schema: okReceipt('plugin.config.schema', {
          ...devWorkflowSchema,
          configurableLayers: ['common', 'codex'],
        }),
        get: okReceipt('plugin.config.get', {
          configurableLayers: ['common', 'codex'],
          fields: [
            {
              key: 'reviewExecutor',
              valueState: 'configured',
              effectiveValue: 'codex-main',
              sourceLayer: 'common',
              storedSourceLayer: platform ? undefined : 'common',
              storedValue: platform ? undefined : 'codex-main',
            },
          ],
        }),
      };
    }),
    listProfiles: vi.fn(async () => okReceipt<ConfigProfileListData>('config.profile.list', { activeProfileId: 'full-power', profiles: summaries })),
    previewUpdateProfile: vi.fn(async () => okReceipt('config.profile.update', { diffs: fiveUnsetDiffs, isActiveTarget: false })),
    updateProfile: vi.fn(async () => okReceipt('config.profile.update', { document: baseDoc })),
    copyProfile: vi.fn(async () => okReceipt('config.profile.copy', { document: baseDoc })),
    getProfile: vi.fn(async (id: string) => {
      const summary = summaries.find((s) => s.id === id) ?? summaries[1]!;
      return okReceipt<ConfigProfileShowData>('config.profile.show', {
        ...summary,
        document: id === 'no-codex' ? baseDoc : { ...baseDoc, id: summary.id, name: summary.name },
        issues: id === 'broken-source' ? [{ kind: 'sourceIdentityMismatch', severity: 'blocking', prunable: false,
          sourceId: 'official', pluginId: 'official/agent-subagent' }] : [],
        diffs: id === 'no-codex' ? fiveUnsetDiffs : [],
      });
    }),
    saveProfile: vi.fn(async () => okReceipt('config.profile.save', { document: baseDoc, excludedSensitiveFields: [], confirmation: null })),
    validateProfile: vi.fn(async (_id: string, body: { document: ConfigProfileDocumentDto }) =>
      okReceipt('config.profile.edit', { document: body.document, dryRun: true, confirmation: null }),
    ),
    editProfile: vi.fn(async (_id: string, body: { document: ConfigProfileDocumentDto }) =>
      okReceipt('config.profile.edit', { document: body.document, created: false, confirmation: null }),
    ),
    deleteProfile: vi.fn(async (id: string) => okReceipt('config.profile.delete', { id, deleted: true, confirmation: null })),
    getProfileConfigView: vi.fn(async (_id: string, body: { pluginId: string; draft?: ConfigProfileDocumentDto }) => {
      if (body.pluginId === 'official/agent-subagent') {
        const draftRouting = body.draft?.plugins['official/agent-subagent']?.common?.set?.routingMode ?? 'conservative';
        return okReceipt('plugin.config.get', {
          fields: [
            {
              key: 'routingMode',
              valueState: 'configured',
              effectiveValue: draftRouting,
              sourceLayer: 'common',
              fallback: { state: 'valid', sourceLayer: 'default', effectiveValue: 'balanced' },
            },
            {
              key: 'apiSecret',
              valueState: 'configured',
              effectiveValue: '[redacted]',
              sourceLayer: 'common',
            },
          ],
        });
      }
      return okReceipt('plugin.config.get', {
        fields: [
          {
            key: 'reviewExecutor',
            valueState: 'configured',
            effectiveValue: 'pi-fast',
            sourceLayer: 'common',
            fallback: { state: 'missing', sourceLayer: 'missing' },
          },
        ],
      });
    }),
    postProfileSuggestions: vi.fn(async (_id: string, body: { draft?: ConfigProfileDocumentDto }) => {
      const routing = body.draft?.plugins['official/agent-subagent']?.common?.set?.routingMode;
      return okReceipt('plugin.config.suggestions', {
        layer: 'common',
        status: 'ok',
        kind: 'scalar',
        items: [
          {
            title: routing === 'balanced' ? 'Balanced Runner (from unsaved draft)' : 'Pi Fast Runner',
            value: routing === 'balanced' ? 'balanced-runner' : 'pi-fast',
            recommended: true,
          },
        ],
      });
    }),
    previewApplyProfile: vi.fn(async () =>
      okReceipt<ConfigProfileApplyData>('config.profile.apply', {
        operationId: 'op-preview-1',
        profileId: 'no-codex',
        mode: 'apply',
        configWrite: 'notStarted',
        previewTargets: [
          { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', action: 'refresh', blockerCodes: [] },
          { pluginId: 'official/agent-subagent', target: 'claude', scope: 'user', action: 'refresh', blockerCodes: [] },
        ],
        previewCommandPackages: [
          {
            packageId: 'official/subagent-cmd',
            selector: 'official/subagent-cmd',
            pluginId: 'official/agent-subagent',
            hasPluginIntent: true,
            platforms: ['codex', 'claude'],
            includeCommon: true,
            action: 'update',
            blockerCodes: [],
          },
        ],
        confirmation: { required: true, provided: false, effects: [] },
      }),
    ),
    applyProfileStream: vi.fn(async () => ({
      kind: 'receipt' as const,
      receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
        operationId: 'op-apply-1',
        profileId: 'no-codex',
        mode: 'apply',
        configWrite: 'succeeded',
        apply: {
          schemaVersion: 3,
          state: 'succeeded',
          nodeResults: [
            { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', execution: 'applied' },
            { pluginId: 'official/agent-subagent', target: 'claude', scope: 'user', execution: 'applied' },
          ],
          rootResults: [],
        },
        confirmation: null,
      }),
    })),
    previewLifecycle: vi.fn(async () =>
      okReceipt('plugin.sync', { nodeResults: [], rootResults: [], confirmation: { required: true, provided: false, effects: [] } }),
    ),
    executeLifecycle: vi.fn(async () => okReceipt('plugin.sync', { nodeResults: [], rootResults: [] })),
    previewCommandPackageSync: vi.fn(async () =>
      okReceipt('command.package.sync', { dryRun: true, packages: [], confirmation: { required: true, provided: false, effects: [] } }),
    ),
    syncCommandPackage: vi.fn(async () => okReceipt('command.package.sync', { packages: [] })),
    patchPluginConfig: vi.fn(async () => okReceipt('plugin.config.patch', {})),
    ...overrides,
  };

  return mocks as unknown as ApiClient & typeof mocks;
}

describe('Config Profiles view, switch modal, creation, snapshot editor, and i18n', () => {
  afterEach(() => cleanup());

  it('parses NDJSON progress frames and detects premature stream disconnect in createApiClient().applyProfileStream', async () => {
    const progressEvents: OperationProgressFrame[] = [];
    const terminalReceipt = okReceipt<ConfigProfileApplyData>('config.profile.apply', {
      operationId: 'op-1',
      profileId: 'no-codex',
      mode: 'apply',
      configWrite: 'succeeded',
      apply: { schemaVersion: 3, state: 'succeeded', nodeResults: [], rootResults: [] },
      confirmation: null,
    });

    const fetchMock = vi.fn()
      .mockResolvedValueOnce(
        makeNdjsonResponse([
          { event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-1', operationKind: 'profile', stage: 'config-write', status: 'running' },
          { event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-1', operationKind: 'profile', stage: 'deliver', target: 'codex', status: 'running' },
          { event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-1', operationKind: 'profile', stage: 'deliver', target: 'codex', status: 'done' },
          { event: 'result', receipt: terminalReceipt },
        ]),
      )
      .mockResolvedValueOnce(
        makeNdjsonResponse(
          [
            { event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-2', operationKind: 'profile', stage: 'config-write', status: 'running' },
          ],
          true,
        ),
      );

    const client = createApiClient({ getToken: () => 'tok', fetchImpl: fetchMock as unknown as typeof fetch });

    const okOutcome = await client.applyProfileStream(
      'no-codex',
      { context: 'user', yes: true },
      { onProgress: (ev) => progressEvents.push(ev) },
    );
    expect(okOutcome.kind).toBe('receipt');
    expect(progressEvents).toHaveLength(3);
    expect(progressEvents[1]).toMatchObject({ operationKind: 'profile', stage: 'deliver', target: 'codex', status: 'running' });

    const disconnectedOutcome = await client.applyProfileStream('no-codex', { context: 'user', yes: true });
    expect(disconnectedOutcome.kind).toBe('streamDisconnected');
  });

  it('renders primary nav, row actions, inline real-time diffs with all 5 unset fallback projections, Update this profile, and live zh-CN/en switch', async () => {
    const apiClient = createBaseMockApiClient();
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    const navBtn = await screen.findByRole('button', { name: '配置方案' });
    fireEvent.click(navBtn);

    expect(await screen.findByRole('heading', { name: '配置方案' })).toBeTruthy();
    expect(await screen.findByText('全量主力方案')).toBeTruthy();
    expect(screen.getByText('省额降级方案')).toBeTruthy();
    expect(screen.getByText('失效来源方案')).toBeTruthy();
    expect(screen.getByText('插件源待恢复')).toBeTruthy();

    const matchedRow = screen.getByText('全量主力方案').closest('li')!;
    expect(within(matchedRow).getByText('当前使用')).toBeTruthy();
    expect(within(matchedRow).getByRole('button', { name: '删除' }).matches(':disabled')).toBe(true);
    const broken = screen.getByText('失效来源方案').closest('li')!;
    expect(within(broken).getByRole('button', { name: '编辑方案' })).toBeTruthy();
    expect(within(broken).queryByRole('button', { name: '一键清理失效项' })).toBeNull();
    expect(within(broken).queryByRole('button', { name: '切换使用' })).toBeNull();
    fireEvent.click(within(broken).getByRole('button', { name: '查看恢复方法' }));
    expect(await within(broken).findByText(/来源身份与方案记录不一致，请恢复/)).toBeTruthy();
    expect(within(broken).getByRole('button', { name: '删除' }).matches(':disabled')).toBe(false);
    expect(within(broken).getByRole('button', { name: '复制方案' }).matches(':disabled')).toBe(true);
    expect(within(matchedRow).getByRole('button', { name: '编辑方案' })).toBeTruthy();
    expect(within(matchedRow).getByRole('button', { name: '删除' })).toBeTruthy();
    expect(within(matchedRow).queryByText('···')).toBeNull();

    // Expand drifted profile row inline
    fireEvent.click(screen.getByRole('button', { name: /省额降级方案/ }));

    const updateBtn = await screen.findByRole('button', { name: '更新此方案' });
    await screen.findByText(/跟随通用设置/);

    // Verify all 5 unset real fallback projections (spec §4 #4 & §5.4 #2) and ZERO blanket "恢复默认"
    expect(screen.getAllByText(/清除此项设置/).length).toBeGreaterThanOrEqual(5);
    expect(screen.getByText(/跟随通用设置/)).toBeTruthy();
    expect(screen.getByText(/使用默认值/)).toBeTruthy();
    expect(screen.getByText('清除此项设置 → 未设置')).toBeTruthy();
    expect(screen.getByText(/引用的执行器 codex 已不存在/)).toBeTruthy();
    expect(screen.getByText(/默认值指向已删除执行器/)).toBeTruthy();
    expect(screen.queryByText(/清空（恢复默认）/)).toBeNull();

    // Verify unchanged items are folded
    expect(screen.getByText(/其余 1 项/)).toBeTruthy();

    fireEvent.click(updateBtn);
    const dialog = within(await screen.findByRole('dialog'));
    expect(await dialog.findByText(/跟随通用设置/)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(apiClient.updateProfile).toHaveBeenCalledWith('no-codex',
      { context: 'user', from: 'current', yes: true }));
    expect(apiClient.applyProfileStream).not.toHaveBeenCalled();

    // Live switch to English
    fireEvent.click(screen.getByRole('button', { name: '切换为英文' }));
    expect(await screen.findByRole('heading', { name: 'Config profiles' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Update this profile' })).toBeTruthy();
    expect(screen.getAllByText(/Clear this setting/).length).toBeGreaterThanOrEqual(5);
  });

  it('handles switch modal previewTargets/previewCommandPackages, live NDJSON progress, partial retry, half-write distinction, and stream disconnect', async () => {
    let resolveApply!: (value: unknown) => void;
    let capturedOnProgress: ((ev: OperationProgressFrame) => void) | undefined;

    const applyProfileStream = vi
      .fn()
      // Call 1: partial apply (configWrite succeeded, claude failed)
      .mockImplementationOnce(
        async (
          _id: string,
          _body: unknown,
          handlers?: { onProgress?: (ev: OperationProgressFrame) => void },
        ) => {
          capturedOnProgress = handlers?.onProgress;
          return new Promise((resolve) => {
            resolveApply = resolve;
          });
        },
      )
      // Call 3: half-write interrupted (configWrite: 'partial')
      .mockResolvedValueOnce({
        kind: 'receipt',
        receipt: {
          exitCode: 1,
          result: {
            schemaVersion: 2,
            command: 'config.profile.apply',
            status: 'failed',
            data: {
              operationId: 'op-half-1',
              profileId: 'no-codex',
              mode: 'apply',
              configWrite: 'partial',
              configWriteDetails: {
                writtenPlugins: ['official/agent-subagent'],
                unchangedPlugins: [],
                unattemptedPlugins: ['official/dev-workflow'],
                failedPlugins: [{ pluginId: 'official/dev-workflow', code: 'EACCES', message: 'disk read-only' }],
              },
              confirmation: null,
            },
            diagnostics: [{ code: 'EACCES', severity: 'error', message: 'disk read-only' }],
            nextActions: [],
          },
        },
      })
      // Call 4: stream disconnected mid-flight
      .mockResolvedValueOnce({
        kind: 'streamDisconnected',
      });

    const applyPluginConfig = vi.fn(async () => okReceipt('plugin.config.apply', {
      apply: { state: 'succeeded', nodeResults: [
        { pluginId: 'official/agent-subagent', target: 'claude', scope: 'user', execution: 'applied' },
      ] },
    }));
    const apiClient = createBaseMockApiClient({ applyProfileStream, applyPluginConfig });
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换使用' }));

    // Preview includes the workspace changes alongside refresh targets.
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Codex')).toBeTruthy();
    expect(await within(dialog).findByText(/跟随通用设置/)).toBeTruthy();
    expect(within(dialog).getByText('Claude Code')).toBeTruthy();
    expect(within(dialog).getByText(/official\/subagent-cmd/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '仅保存配置' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '确认切换并生效' })).toBeTruthy();

    // Start apply and emit intermediate NDJSON progress
    fireEvent.click(within(dialog).getByRole('button', { name: '确认切换并生效' }));
    await waitFor(() => expect(capturedOnProgress).toBeDefined());

    capturedOnProgress!({
      event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-1',
      operationKind: 'profile', stage: 'config-write', status: 'running',
    });
    expect(await within(dialog).findByText('正在保存配置…')).toBeTruthy();
    capturedOnProgress!({
      event: 'progress',
      protocol: 'aw.progress.v1',
      operationId: 'op-1',
      operationKind: 'profile', stage: 'deliver',
      target: 'codex',
      status: 'running',
    });
    expect(await within(dialog).findByText(/正在更新.*Codex/)).toBeTruthy();

    // Finish with partial failure (configWrite: succeeded, claude failed)
    resolveApply({
      kind: 'receipt',
      receipt: {
        exitCode: 1,
        result: {
          schemaVersion: 2,
          command: 'config.profile.apply',
          status: 'partial',
          data: {
            operationId: 'op-1',
            profileId: 'no-codex',
            mode: 'apply',
            configWrite: 'succeeded',
            apply: {
              schemaVersion: 3,
              state: 'partial',
              nodeResults: [
                { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', execution: 'applied' },
                { pluginId: 'official/agent-subagent', target: 'claude', scope: 'user', execution: 'failed' },
              ],
              rootResults: [],
            },
            confirmation: null,
          },
          diagnostics: [{ code: 'targetWriteFailed', severity: 'error', message: 'Claude write failed' }],
          nextActions: [],
        },
      },
    });

    expect(await within(dialog).findByText('已保存，部分未生效')).toBeTruthy();
    expect(within(dialog).getByText('1 项失败')).toBeTruthy();
    expect(within(dialog).getByText(/· Claude Code · 全局/)).toBeTruthy();
    expect(within(dialog).queryByText(/· Codex · 全局/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /执行明细.*2/, expanded: false }));
    expect(within(dialog).getByText(/· Codex · 全局/)).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '重试失败目标' }));
    await waitFor(() => expect(applyPluginConfig).toHaveBeenCalledExactlyOnceWith(
      'official', 'agent-subagent', expect.objectContaining({ targets: ['claude'], yes: true }), undefined, expect.any(Function),
    ));
    expect(applyProfileStream).toHaveBeenCalledOnce();
    expect(await within(dialog).findByText('已切换并全部生效')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));

    // Reopen for Half-write interrupted test
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换使用' }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog2).findByRole('button', { name: '确认切换并生效' }));
    expect(await within(dialog2).findByText('配置半写中断')).toBeTruthy();
    expect(within(dialog2).getByText(/official\/agent-subagent/)).toBeTruthy();
    expect(within(dialog2).getAllByText(/disk read-only/).length).toBeGreaterThanOrEqual(1);
    expect(within(dialog2).getByRole('button', { name: '重新应用' })).toBeTruthy();
    expect(within(dialog2).queryByRole('button', { name: '重试生效' })).toBeNull();

    // Click Re-apply -> triggers Call 4 (streamDisconnected)
    fireEvent.click(within(dialog2).getByRole('button', { name: '重新应用' }));
    expect(await within(dialog2).findByText('连接中断，未收到最终结果')).toBeTruthy();
    expect(within(dialog2).getByRole('button', { name: '刷新核对状态' })).toBeTruthy();
  });

  it('executes upgrade-before-confirm loop including independent shared command package without plugin Intent', async () => {
    const previewApplyProfile = vi
      .fn()
      .mockResolvedValueOnce({
        exitCode: 1,
        result: {
          schemaVersion: 2,
          command: 'config.profile.apply',
          status: 'blocked',
          data: {
            operationId: 'op-blk-1',
            profileId: 'no-codex',
            mode: 'apply',
            configWrite: 'notStarted',
            previewTargets: [
              { pluginId: 'official/dev-workflow', target: 'codex', scope: 'user', action: 'blocked', blockerCodes: ['configApplyVersionMismatch'] },
            ],
            previewCommandPackages: [
              {
                packageId: 'official/standalone-cmd',
                selector: 'official/standalone-cmd',
                pluginId: 'official/standalone-cmd',
                hasPluginIntent: false,
                platforms: ['codex'],
                includeCommon: true,
                action: 'blocked',
                blockerCodes: ['nativeToolSyncRequired'],
              },
            ],
            upgradeBlockers: [
              {
                kind: 'commandPackage',
                id: 'official/standalone-cmd',
                code: 'nativeToolSyncRequired',
              },
              {
                kind: 'plugin',
                id: 'official/dev-workflow',
                code: 'configApplyVersionMismatch',
                installedVersion: '0.9.0',
                activeVersion: '1.0.0',
              },
            ],
            confirmation: null,
          },
          diagnostics: [{ code: 'nativeToolSyncRequired', severity: 'error', message: '原生工具待同步' }],
          nextActions: [],
        },
      })
      .mockResolvedValueOnce(
        okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-ready-2',
          profileId: 'no-codex',
          mode: 'apply',
          configWrite: 'notStarted',
          previewTargets: [
            { pluginId: 'official/dev-workflow', target: 'codex', scope: 'user', action: 'refresh', blockerCodes: [] },
          ],
          previewCommandPackages: [],
          confirmation: { required: true, provided: false, effects: [] },
        }),
      );

    const apiClient = createBaseMockApiClient({ previewApplyProfile, previewLifecycle: vi.fn(async () =>
      okReceipt('plugin.sync', { nodeResults: [], rootResults: [], confirmation: { required: true, provided: false,
        effects: [{ code: 'deletePluginConfig', impact: 'shared', message: 'danger' },
          { code: 'replaceSharedOutput', impact: 'shared', message: 'routine' }] } })) });
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换使用' }));

    const dialog = await screen.findByRole('dialog');
    const upgradeBtn = await within(dialog).findByRole('button', { name: '升级并同步后再切换' });
    fireEvent.click(upgradeBtn);

    // Must run preview first before confirming upgrade execution (no blind refresh: true)
    const confirmUpgradeBtn = await within(dialog).findByRole('button', { name: '确认升级并继续' });
    checkImpactOrder(dialog, '待同步插件');
    expect(apiClient.previewLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'sync',
        plugins: ['official/dev-workflow'],
      }),
    );
    expect(apiClient.previewCommandPackageSync).toHaveBeenCalledWith(
      'official',
      'standalone-cmd',
      expect.objectContaining({ context: 'user' }),
    );
    fireEvent.click(confirmUpgradeBtn);

    await waitFor(() => {
      expect(apiClient.executeLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'sync',
          plugins: ['official/dev-workflow'],
          yes: true,
        }),
        undefined, expect.any(Function),
      );
      expect(apiClient.syncCommandPackage).toHaveBeenCalledWith(
        'official',
        'standalone-cmd',
        expect.objectContaining({ yes: true }),
        undefined, expect.any(Function),
      );
      expect(previewApplyProfile).toHaveBeenCalledTimes(2);
    });

    // Returns to confirmed ready state automatically
    expect(await within(dialog).findByRole('button', { name: '确认切换并生效' })).toBeTruthy();
  });

  it('creates a whole profile and copies another without switching or sending selection data', async () => {
    const api = createBaseMockApiClient();
    render(<App apiClient={api} initialToken="tok" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '新建方案' }));
    const form = within(await screen.findByRole('dialog'));
    expect(form.getByText(/密钥/)).toBeTruthy();
    expect(form.queryByRole('checkbox')).toBeNull();
    expect(form.getByRole('button', { name: '取消' }).getAttribute('type')).toBe('button');
    expect(form.getByRole('button', { name: '保存方案' }).getAttribute('type')).toBe('submit');
    fireEvent.change(form.getByLabelText('方案名称'), { target: { value: '日常省额' } });
    fireEvent.change(form.getByLabelText('方案标识'), { target: { value: 'daily-save' } });
    fireEvent.click(form.getByRole('button', { name: '保存方案' }));
    await waitFor(() => expect(api.saveProfile).toHaveBeenCalledWith({ id: 'daily-save', name: '日常省额', context: 'user' }));
    fireEvent.click(await screen.findByRole('button', { name: /省额降级方案/ }));
    fireEvent.click(await screen.findByRole('button', { name: '复制方案' }));
    const copy = within(await screen.findByRole('dialog'));
    expect(copy.getByRole('button', { name: '取消' }).getAttribute('type')).toBe('button');
    expect(copy.getByRole('button', { name: '确认复制' }).getAttribute('type')).toBe('submit');
    fireEvent.change(copy.getByLabelText('方案名称'), { target: { value: 'Testing' } });
    fireEvent.change(copy.getByLabelText('方案标识'), { target: { value: 'test' } });
    fireEvent.click(copy.getByRole('button', { name: '确认复制' }));
    await waitFor(() => expect(api.copyProfile).toHaveBeenCalledWith('no-codex', { newId: 'test', name: 'Testing', context: 'user' }));
    expect(api.applyProfileStream).not.toHaveBeenCalled();
  });

  it('edits profile values as JSON without admitting credentials or changing live configuration', async () => {
    const apiClient = createBaseMockApiClient();
    const profile = await apiClient.getProfile('no-codex', { context: 'user' }, 'zh-CN');
    profile.result.data.document!.plugins['official/agent-subagent']!.platforms = {
      codex: { set: { routingMode: 'conservative', apiSecret: 'must-be-hidden' } },
    };
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));
    const routing = await screen.findByRole('group', { name: '路由策略' });
    fireEvent.click(within(routing).getByRole('button', { name: '平衡' }));
    expect(screen.queryByRole('button', { name: /复制.*(范围|JSON)/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }));
    const copy = vi.fn(async (_value: string) => {});
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
    try {
      fireEvent.click(screen.getByRole('button', { name: '复制当前范围' }));
      expect(JSON.parse(copy.mock.calls[0]![0])).toEqual({ routingMode: 'balanced' });
      fireEvent.click(screen.getByRole('button', { name: '按范围复制' }));
      await waitFor(() => expect(screen.getByRole('menuitem', { name: '全部范围' }).matches(':disabled')).toBe(false));
      fireEvent.click(screen.getByRole('menuitem', { name: '全部范围' }));
      expect(JSON.parse(copy.mock.calls[1]![0])).toEqual({
        通用设置: { routingMode: 'balanced' }, Codex: { routingMode: 'conservative', apiSecret: '[redacted]' },
      });
      await screen.findByText('已复制');
    } finally { Reflect.deleteProperty(navigator, 'clipboard'); }
    const input = screen.getByLabelText('编辑 JSON') as HTMLTextAreaElement;
    expect(JSON.parse(input.value)).toEqual({ routingMode: 'balanced' });
    for (const value of ['{"apiSecret":"invalid"}', '{"routingMode":"typo"}']) {
      fireEvent.change(input, { target: { value } });
      expect(screen.getAllByRole('button', { name: '保存方案修改' }).every(b => b.matches(':disabled'))).toBe(true);
    }
    fireEvent.change(input, { target: { value: '{' } });
    const fold = screen.getByRole('button', { name: '子代理调度', expanded: true });
    fireEvent.click(fold);
    expect(within(fold).getByRole('img', { name: '有错误' })).toBeTruthy();
    fireEvent.change(input, { target: { value: '{"routingMode":"conservative"}' } });
    expect(within(fold).queryByRole('img')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '表单' }));
    expect(screen.getByRole('button', { name: '省额', pressed: true })).toBeTruthy();
    expect(apiClient.patchPluginConfig).not.toHaveBeenCalled();
  });

  it('supports offline multi-plugin snapshot editor with draft-injected suggestions, joint validation, save isolation, and dirty leave guard', async () => {
    const apiClient = createBaseMockApiClient();
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '编辑方案' }));

    // Offline isolation banner
    expect(await screen.findByText(/离线编辑模式/)).toBeTruthy();
    // Sensitive field is locked/excluded (no password input)
    expect(await screen.findByText(/API 密钥/)).toBeTruthy();
    expect(screen.getAllByText(/密钥始终自动排除/).length).toBeGreaterThanOrEqual(1);

    // Warm the consumer cache before editing a different plugin in the same profile.
    fireEvent.click(screen.getByRole('button', { name: '开发工作流 · 通用设置' }));
    const picker = await screen.findByRole('combobox', { name: /可用执行器推荐/ });
    expect(apiClient.postProfileSuggestions).not.toHaveBeenCalled();
    fireEvent.click(picker);
    expect(await screen.findByRole('option', { name: /Pi Fast Runner/, selected: true })).toBeTruthy();
    fireEvent.keyDown(picker, { key: 'Escape' });
    const executor = screen.getByLabelText('审查执行器');
    fireEvent.change(executor, { target: { value: 'local' } });
    fireEvent.change(executor, { target: { value: 'pi-fast' } });
    fireEvent.click(picker);
    expect(screen.getByRole('option', { name: /Pi Fast Runner/, selected: true })).toBeTruthy();
    expect(apiClient.postProfileSuggestions).toHaveBeenCalledOnce();
    fireEvent.keyDown(picker, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: '子代理调度 · 通用设置' }));

    // Edit provider plugin field (routingMode -> balanced) using shared ConfigWorkspace segmented control
    const routingGroup = await screen.findByRole('group', { name: '路由策略' });
    fireEvent.click(within(routingGroup).getByRole('button', { name: '平衡' }));

    // Switch to consumer plugin (dev-workflow) in left rail without saving
    fireEvent.click(screen.getByRole('button', { name: '开发工作流 · 通用设置' }));
    expect(await screen.findByLabelText('审查执行器')).toBeTruthy();

    expect(apiClient.postProfileSuggestions).toHaveBeenCalledOnce();
    // Inline recommendations must see the unsaved cross-plugin draft.
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(await screen.findByRole('combobox', { name: /可用执行器推荐/ }));
    expect(await screen.findByText('Balanced Runner (from unsaved draft)')).toBeTruthy();
    expect(apiClient.postProfileSuggestions).toHaveBeenCalledWith(
      'no-codex',
      expect.objectContaining({
        pluginId: 'official/dev-workflow',
        fieldPath: 'reviewExecutor',
        draft: expect.objectContaining({
          plugins: expect.objectContaining({
            'official/agent-subagent': expect.objectContaining({
              common: expect.objectContaining({
                set: expect.objectContaining({ routingMode: 'balanced' }),
              }),
            }),
          }),
        }),
      }),
      expect.anything(),
    );
    // Apply suggestion
    fireEvent.click(screen.getByRole('option', { name: /Balanced Runner/ }));

    fireEvent.click(screen.getByRole('button', { name: '清除此项设置' }));
    expect(screen.queryByRole('button', { name: '不纳入' })).toBeNull();

    // Switch back to agent-subagent and verify unsaved edit persisted
    fireEvent.click(screen.getByRole('button', { name: '子代理调度 · 通用设置' }));
    const routingGroupAgain = await screen.findByRole('group', { name: '路由策略' });
    expect(within(routingGroupAgain).getByRole('button', { name: '平衡' }).getAttribute('aria-pressed')).toBe('true');

    // Attempt to leave via Sidebar nav -> dirty guard dialog intercepts!
    fireEvent.click(screen.getByRole('button', { name: '插件' }));
    const dirtyDialog = await screen.findByRole('dialog');
    expect(within(dirtyDialog).getByRole('heading', { name: '当前方案有未保存的修改' })).toBeTruthy();
    // Stay in editor
    fireEvent.click(within(dirtyDialog).getByRole('button', { name: '留在编辑页' }));

    // Save offline profile -> calls validateProfile + editProfile (PUT), NEVER patchPluginConfig!
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);
    await waitFor(() => {
      expect(apiClient.validateProfile).toHaveBeenCalled();
      expect(apiClient.editProfile).toHaveBeenCalledWith(
        'no-codex',
        expect.objectContaining({
          document: expect.objectContaining({
            id: 'no-codex',
          }),
        }),
      );
    });
    const sent = vi.mocked(apiClient.editProfile).mock.calls[0]![1].document;
    expect(sent.schemaVersion).toBe(2);
    expect(sent.plugins).not.toHaveProperty('official/dev-workflow');
    expect(apiClient.patchPluginConfig).not.toHaveBeenCalled();
  });

  it('blocks offline profile save when joint cross-plugin /validate returns conflicts and allows jumping to conflicting layer', async () => {
    const validateProfile = vi.fn(async (_id: string, body: { document: ConfigProfileDocumentDto }) => {
      const routing = body.document.plugins['official/agent-subagent']?.common?.set?.routingMode;
      if (routing === 'balanced') {
        return {
          exitCode: 1,
          result: {
            schemaVersion: 2 as const,
            command: 'config.profile.edit',
            status: 'failed' as const,
            data: { dryRun: true, confirmation: null },
            diagnostics: [
              {
                code: 'valueRefMissing',
                severity: 'error' as const,
                message: '开发工作流引用的执行器已被移除',
                subject: { pluginId: 'official/dev-workflow', field: 'reviewExecutor' },
              },
            ],
            nextActions: [],
          },
        };
      }
      return okReceipt('config.profile.edit', { document: body.document, dryRun: true, confirmation: null });
    });

    const apiClient = createBaseMockApiClient({ validateProfile });
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '编辑方案' }));

    const routingGroup = await screen.findByRole('group', { name: '路由策略' });
    fireEvent.click(within(routingGroup).getByRole('button', { name: '平衡' }));

    expect(await screen.findByText('跨插件联合校验未通过')).toBeTruthy();
    expect(screen.getByText('开发工作流引用的执行器已被移除')).toBeTruthy();

    // Save button is disabled while validation errors exist
    const saveButtons = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
    expect(saveButtons.every((b) => b.disabled)).toBe(true);

    const conflict = screen.getByRole('button', { name: '开发工作流', expanded: true });
    fireEvent.click(conflict);
    expect(within(conflict).getByRole('img', { name: '有错误' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '定位修改' }));
    expect(conflict.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByLabelText('审查执行器')).toBeTruthy();
  });

  it('does not duplicate profile description on expand, pluralizes English difference counts, and sets title on editor rail layers', async () => {
    const singleDiffSummary: ConfigProfileSummaryDto = {
      id: 'single-diff',
      name: 'Single Diff Profile',
      description: 'Unique profile description text',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
    };
    const multiDiffSummary: ConfigProfileSummaryDto = {
      id: 'multi-diff',
      name: 'Multi Diff Profile',
      description: 'Three diffs across two groups',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 3,
    };

    const multiDoc: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'multi-diff',
      name: 'Multi Diff Profile',
      description: 'Three diffs across two groups',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          platforms: {
            generic: { set: { routingMode: 'conservative' } },
          },
        },
      },
    };

    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [singleDiffSummary, multiDiffSummary],
        }),
      ),
      getProfile: vi.fn(async (id: string) =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          ...(id === 'single-diff' ? singleDiffSummary : multiDiffSummary),
          document: multiDoc,
          diffs: [
            {
              pluginId: 'official/agent-subagent',
              layer: 'common',
              fieldKey: 'routingMode',
              kind: 'change',
              currentValue: 'balanced',
              targetValue: 'conservative',
            },
            {
              pluginId: 'official/dev-workflow',
              layer: 'generic',
              fieldKey: 'reviewExecutor',
              kind: 'change',
              currentValue: 'alpha',
              targetValue: 'beta',
            },
            {
              pluginId: 'official/dev-workflow',
              layer: 'generic',
              fieldKey: 'parallelism',
              kind: 'add',
              targetValue: 2,
            },
          ],
        }),
      ),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    // Expand profile in zh-CN: description must appear ONLY ONCE (not duplicated in expanded panel)
    fireEvent.click(await screen.findByRole('button', { name: /Single Diff Profile/ }));
    await screen.findByRole('button', { name: '更新此方案' });
    expect(screen.getAllByText('Unique profile description text')).toHaveLength(1);

    // Switch to English and check singular/plural + no description duplication
    fireEvent.click(screen.getByRole('button', { name: '切换为英文' }));
    await screen.findByRole('button', { name: 'Update this profile' });
    expect(screen.getAllByText('Unique profile description text')).toHaveLength(1);
    expect(screen.queryByText(/\b1 differences\b/)).toBeNull();
    // Both the row summary for single-diff (1 change) and the 1-item diff group show "1 difference"
    expect(screen.getAllByText('1 difference')).toHaveLength(2);
    expect(screen.getByText('3 differences')).toBeTruthy();
    expect(screen.getByText('2 differences')).toBeTruthy();

    // Open offline editor and verify left rail layer button has full title tooltip for long layer names
    const multiRow = screen.getByText('Multi Diff Profile').closest('li')!;
    fireEvent.click(within(multiRow).getByRole('button', { name: 'Edit profile' }));
    const genericLayerBtn = await screen.findByRole('button', {
      name: 'Subagent Runner · Shared skills and commands',
    });
    expect(genericLayerBtn.getAttribute('title')).toBe('Shared skills and commands');
  });
});

describe('Round 1 Web UI blocker regressions (Items 1-13)', () => {
  afterEach(() => cleanup());

  it('Item 1 (A1): blocks saving redacted placeholders verbatim until explicitly replaced, cleared, or layer removed', async () => {
    const repairSummary: ConfigProfileSummaryDto = {
      id: 'repair',
      name: '待修复方案',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 2,
    };
    const repairDoc: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'repair',
      name: '待修复方案',
      plugins: {
        'gone/ghost': {
          binding: { kind: 'source', sourceIdentity: 'git:gone#main' },
          common: { set: { ghostField: '[redacted]' } },
        },
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { routingMode: 'conservative' } },
        },
      },
    };

    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () => okReceipt<ConfigProfileListData>('config.profile.list', { activeProfileId: 'default', profiles: [repairSummary] })),
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          ...repairSummary,
          document: repairDoc,
          redactedFields: [
            { pluginId: 'gone/ghost', layer: 'common', fieldKey: 'ghostField' },
            { pluginId: 'official/agent-subagent', layer: 'common', fieldKey: 'routingMode' },
          ],
          diffs: [],
        }),
      ),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('待修复方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));

    // Redacted warning banner must appear and Save must remain disabled even after removing gone/ghost layer
    expect(await screen.findByText('存在 2 项已脱敏字段待处理')).toBeTruthy();
    const ghost = screen.getByRole('button', { name: 'gone/ghost', expanded: true });
    fireEvent.click(ghost);
    expect(within(ghost).getByRole('img', { name: '有错误' })).toBeTruthy();
    fireEvent.click(ghost);
    const removeGhostBtn = screen.getByRole('button', { name: /移出此范围.*gone\/ghost/ });
    fireEvent.click(removeGhostBtn);

    // Still 1 unresolved redacted field on official/agent-subagent -> Save MUST stay disabled!
    const saveButtons = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
    expect(saveButtons.every((b) => b.disabled)).toBe(true);
    expect(apiClient.editProfile).not.toHaveBeenCalled();

    // Explicitly replace the remaining redacted field with a real value -> Save unlocks and sends real value
    const routingGroup = await screen.findByRole('group', { name: '路由策略' });
    fireEvent.click(within(routingGroup).getByRole('button', { name: '平衡' }));

    await waitFor(() => {
      const enabledSave = screen.getAllByRole('button', { name: '保存方案修改' })[0] as HTMLButtonElement;
      expect(enabledSave.disabled).toBe(false);
    });
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);

    await waitFor(() => {
      expect(apiClient.editProfile).toHaveBeenCalledWith(
        'repair',
        expect.objectContaining({
          document: expect.objectContaining({
            plugins: {
              'official/agent-subagent': expect.objectContaining({
                common: { set: { routingMode: 'balanced' } },
              }),
            },
          }),
        }),
      );
    });
    const sentDoc = JSON.stringify((apiClient.editProfile as ReturnType<typeof vi.fn>).mock.calls[0]![1]);
    expect(sentDoc).not.toContain('[redacted]');
  });

  it('Item 2 (A8 + B6a): enforces upgradeBlockers guard, runs preview-before-sync without refresh, syncs syncRootPluginIds, and never treats partial sync as success', async () => {
    const previewLifecycle = vi.fn(async (_body: unknown) =>
      okReceipt('plugin.sync', {
        nodeResults: [
          { pluginId: 'official/dev-workflow', target: 'codex', scope: 'user', execution: 'planned', change: 'upgrade' },
        ],
        rootResults: [],
        confirmation: { required: true, provided: false, effects: [] },
      }),
    );
    const previewCommandPackageSync = vi.fn(async () =>
      okReceipt('command.package.sync', {
        dryRun: true,
        changes: [{ kind: 'commandPackage', id: 'official/standalone-cmd', action: 'upgrade' }],
        confirmation: { required: true, provided: false, effects: [] },
      }),
    );
    const executeLifecycle = vi
      .fn<(body: unknown) => Promise<unknown>>()
      // First attempt: partial failure -> MUST NOT declare upgrade succeeded!
      .mockResolvedValueOnce({
        exitCode: 4,
        result: {
          schemaVersion: 2,
          command: 'plugin.sync',
          status: 'partial',
          data: { nodeResults: [], rootResults: [] },
          diagnostics: [{ code: 'platformMutationFailed', severity: 'error', message: 'Codex sync failed' }],
          nextActions: [],
        },
      })
      // Second attempt: success
      .mockResolvedValueOnce(okReceipt('plugin.sync', { nodeResults: [], rootResults: [] }));

    const previewApplyProfile = vi
      .fn()
      // Call 1: generic blocked with empty upgradeBlockers (e.g. profileSourceMissing)
      .mockResolvedValueOnce({
        exitCode: 3,
        result: {
          schemaVersion: 2,
          command: 'config.profile.apply',
          status: 'blocked',
          data: {
            operationId: 'op-blk-empty',
            profileId: 'no-codex',
            mode: 'apply',
            configWrite: 'notStarted',
            upgradeBlockers: [],
            confirmation: null,
          },
          diagnostics: [{ code: 'profileSourceMissing', severity: 'error', message: 'Restore or sync the Active source' }],
          nextActions: [],
        },
      })
      // Call 2: real upgradeBlockers with dependency plugin having syncRootPluginIds + standalone command package
      .mockResolvedValueOnce({
        exitCode: 3,
        result: {
          schemaVersion: 2,
          command: 'config.profile.apply',
          status: 'blocked',
          data: {
            operationId: 'op-blk-dep',
            profileId: 'no-codex',
            mode: 'apply',
            configWrite: 'notStarted',
            previewTargets: [
              { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', action: 'blocked', blockerCodes: ['configApplyVersionMismatch'] },
            ],
            previewCommandPackages: [
              {
                packageId: 'official/standalone-cmd',
                selector: 'official/standalone-cmd',
                pluginId: 'official/standalone-cmd',
                hasPluginIntent: false,
                platforms: ['codex'],
                includeCommon: true,
                action: 'blocked',
                blockerCodes: ['nativeToolSyncRequired'],
              },
            ],
            upgradeBlockers: [
              {
                kind: 'plugin',
                id: 'official/agent-subagent',
                syncRootPluginIds: ['official/dev-workflow'],
                code: 'configApplyVersionMismatch',
                installedVersion: '1.0.0',
                activeVersion: '1.2.0',
              },
              {
                kind: 'commandPackage',
                id: 'official/standalone-cmd',
                code: 'nativeToolSyncRequired',
              },
            ],
            confirmation: null,
          },
          diagnostics: [{ code: 'configApplyVersionMismatch', severity: 'error', message: 'Sync official/agent-subagent first' }],
          nextActions: [],
        },
      })
      // Call 3: after successful upgrade -> ready
      .mockResolvedValueOnce(
        okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-ready-after',
          profileId: 'no-codex',
          mode: 'apply',
          configWrite: 'notStarted',
          configWriteDetails: {
            writtenPlugins: [],
            unchangedPlugins: [],
            unattemptedPlugins: ['official/agent-subagent'],
            failedPlugins: [],
          },
          previewTargets: [
            { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', action: 'refresh', blockerCodes: [] },
          ],
          previewCommandPackages: [],
          confirmation: { required: true, provided: false, effects: [] },
        }),
      );

    const apiClient = createBaseMockApiClient({
      previewApplyProfile,
      previewLifecycle,
      previewCommandPackageSync,
      executeLifecycle,
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;

    // 2a: Empty upgradeBlockers -> must NOT show outdated-plugin upgrade screen
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换使用' }));
    const dialog1 = await screen.findByRole('dialog');
    await waitFor(() => {
      expect(within(dialog1).queryByText('插件源已更新，已安装插件尚未升级')).toBeNull();
      expect(within(dialog1).queryByRole('button', { name: '升级并同步后再切换' })).toBeNull();
    });
    expect(within(dialog1).getByText(/插件源已不存在或尚未就绪/)).toBeTruthy();

    // Retry preview -> gets real upgradeBlockers
    fireEvent.click(within(dialog1).getByRole('button', { name: '重新加载' }));
    const upgradeEntryBtn = await within(dialog1).findByRole('button', { name: '升级并同步后再切换' });

    // 2b: Clicking upgrade entry MUST run preview first (using syncRootPluginIds & NO refresh: true!)
    fireEvent.click(upgradeEntryBtn);
    await waitFor(() => {
      expect(previewLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'sync',
          plugins: ['official/dev-workflow'],
        }),
      );
      expect(previewCommandPackageSync).toHaveBeenCalledWith(
        'official',
        'standalone-cmd',
        expect.objectContaining({ context: 'user' }),
      );
    });
    expect((previewLifecycle.mock.calls[0]![0] as Record<string, unknown>).refresh).toBeUndefined();
    expect(executeLifecycle).not.toHaveBeenCalled();

    // Confirm upgrade -> Attempt 1 returns status: 'partial' -> MUST NOT claim success or call previewApplyProfile #3!
    const confirmUpgradeBtn = await within(dialog1).findByRole('button', { name: '确认升级并继续' });
    fireEvent.click(confirmUpgradeBtn);
    await waitFor(() => {
      expect(executeLifecycle).toHaveBeenCalledTimes(1);
    });
    expect((executeLifecycle.mock.calls[0]![0] as Record<string, unknown>).refresh).toBeUndefined();
    expect(executeLifecycle.mock.calls[0]![0]).toMatchObject({
      action: 'sync',
      plugins: ['official/dev-workflow'],
      yes: true,
    });
    expect(within(dialog1).queryByText('已完成升级同步，检查已通过，请确认切换。')).toBeNull();
    expect(previewApplyProfile).toHaveBeenCalledTimes(2);

    // Retry upgrade -> preview again -> confirm -> Attempt 2 succeeds -> advances to ready!
    fireEvent.click(await within(dialog1).findByRole('button', { name: '升级并同步后再切换' }));
    fireEvent.click(await within(dialog1).findByRole('button', { name: '确认升级并继续' }));
    expect(await within(dialog1).findByText('已完成升级同步，检查已通过，请确认切换。')).toBeTruthy();
    expect(previewApplyProfile).toHaveBeenCalledTimes(3);
  });

  it('Item 3 (A2 + A11 + Core B6b): keeps apply-only partial failure in partial-apply, distinguishes configWrite failed, and preserves noApply on save-only retry', async () => {
    const applyProfileStream = vi
      .fn()
      // Call 1: apply -> partial apply
      .mockResolvedValueOnce({
        kind: 'receipt',
        receipt: {
          exitCode: 4,
          result: {
            schemaVersion: 2,
            command: 'config.profile.apply',
            status: 'partial',
            data: {
              operationId: 'op-1',
              profileId: 'no-codex',
              mode: 'apply',
              configWrite: 'succeeded',
              apply: {
                schemaVersion: 3,
                state: 'partial',
                nodeResults: [
                  { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', execution: 'failed' },
                ],
                rootResults: [],
              },
              confirmation: null,
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })
      // Call 2: retry apply-only -> STILL partial with configWrite: 'notStarted'!
      .mockResolvedValueOnce({
        kind: 'receipt',
        receipt: {
          exitCode: 4,
          result: {
            schemaVersion: 2,
            command: 'config.profile.apply',
            status: 'partial',
            data: {
              operationId: 'op-2',
              profileId: 'no-codex',
              mode: 'apply-only',
              configWrite: 'notStarted',
              apply: {
                schemaVersion: 3,
                state: 'partial',
                nodeResults: [
                  { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', execution: 'failed' },
                ],
                rootResults: [],
              },
              confirmation: null,
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })
      // Call 3: save-only -> configWrite: 'failed' (0 written)
      .mockResolvedValueOnce({
        kind: 'receipt',
        receipt: {
          exitCode: 1,
          result: {
            schemaVersion: 2,
            command: 'config.profile.apply',
            status: 'failed',
            data: {
              operationId: 'op-3',
              profileId: 'no-codex',
              mode: 'save-only',
              configWrite: 'failed',
              configWriteDetails: {
                writtenPlugins: [],
                unchangedPlugins: [],
                unattemptedPlugins: ['official/dev-workflow'],
                failedPlugins: [{ pluginId: 'official/agent-subagent', code: 'configWriteFailed', message: 'EACCES' }],
              },
              confirmation: null,
            },
            diagnostics: [{ code: 'configWriteFailed', severity: 'error', message: 'EACCES' }],
            nextActions: [],
          },
        },
      })
      // Call 4: retry of save-only failed -> half-write partial
      .mockResolvedValueOnce({
        kind: 'receipt',
        receipt: {
          exitCode: 4,
          result: {
            schemaVersion: 2,
            command: 'config.profile.apply',
            status: 'partial',
            data: {
              operationId: 'op-4',
              profileId: 'no-codex',
              mode: 'save-only',
              configWrite: 'partial',
              configWriteDetails: {
                writtenPlugins: ['official/agent-subagent'],
                unchangedPlugins: [],
                unattemptedPlugins: [],
                failedPlugins: [{ pluginId: 'official/dev-workflow', code: 'configWriteFailed', message: 'EACCES' }],
              },
              confirmation: null,
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })
      // Call 5: retry of save-only half-write -> succeeds as saved-only
      .mockResolvedValueOnce({
        kind: 'receipt',
        receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-5',
          profileId: 'no-codex',
          mode: 'save-only',
          configWrite: 'succeeded',
          apply: { schemaVersion: 3, state: 'skipped', nodeResults: [], rootResults: [] },
          confirmation: null,
        }),
      });

    const apiClient = createBaseMockApiClient({ applyProfileStream });
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换使用' }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: '确认切换并生效' }));
    expect(await within(dialog).findByText('已保存，部分未生效')).toBeTruthy();

    // Reopen saved profile recovery after dismissal. The new apply-only receipt
    // still has an explicit failure, so the next retry must be targeted.
    expect(within(dialog).getByRole('button', { name: '重试失败目标' })).toBeTruthy();
    fireEvent.click(within(dialog).getAllByRole('button', { name: '关闭' })[0]!);
    fireEvent.click(await screen.findByRole('button', { name: '重试生效' }));
    const retryModal = within(await screen.findByRole('dialog'));
    await waitFor(() => expect(applyProfileStream).toHaveBeenCalledTimes(2));
    expect(applyProfileStream.mock.calls[1][1]).toMatchObject({ applyOnly: true, yes: true });
    expect(await retryModal.findByText('已保存，部分未生效')).toBeTruthy();
    expect(retryModal.queryByText('已切换并全部生效')).toBeNull();
    expect(retryModal.getByRole('button', { name: '重试失败目标' })).toBeTruthy();
    fireEvent.click(retryModal.getAllByRole('button', { name: '关闭' })[0]!);

    // Save-only -> configWrite: 'failed' (distinct from half-write!) -> retry preserves noApply: true
    const refreshedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(refreshedRow).getByRole('button', { name: '切换使用' }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog2).findByRole('button', { name: '仅保存配置' }));
    expect(await within(dialog2).findByText('配置写入失败')).toBeTruthy();
    expect(within(dialog2).queryByText('配置半写中断')).toBeNull();

    // Click retry on write-failed -> MUST preserve noApply: true!
    fireEvent.click(within(dialog2).getByRole('button', { name: '重新仅保存' }));
    await waitFor(() => {
      expect(applyProfileStream).toHaveBeenNthCalledWith(
        4,
        'no-codex',
        expect.objectContaining({ noApply: true, yes: true }),
        expect.anything(),
      );
    });

    // Now in half-write of save-only -> retry MUST ALSO preserve noApply: true!
    expect(await within(dialog2).findByText('配置半写中断')).toBeTruthy();
    fireEvent.click(within(dialog2).getByRole('button', { name: '重新仅保存' }));
    await waitFor(() => {
      expect(applyProfileStream).toHaveBeenNthCalledWith(
        5,
        'no-codex',
        expect.objectContaining({ noApply: true, yes: true }),
        expect.anything(),
      );
    });
    expect(await within(dialog2).findByText('已保存，尚未生效')).toBeTruthy();
  });

  it('Item 4 (A3): catches pre-header fetch drop as streamDisconnected, treats mid-stream error after writing as disconnected, and keeps Retry apply available even if Store matches', async () => {
    // 4a: Pre-header network error in apiClient.applyProfileStream -> streamDisconnected
    const networkDropFetch = vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const rawClient = createApiClient({ getToken: () => 'tok', fetchImpl: networkDropFetch as unknown as typeof fetch });
    const preHeaderOutcome = await rawClient.applyProfileStream('no-codex', { context: 'user', yes: true });
    expect(preHeaderOutcome.kind).toBe('streamDisconnected');

    // 4b + 4c: Mid-stream event:'error' after writing started -> done-disconnected -> after Refresh & check, matched profile STILL has Retry apply!
    let storeMatched = false;
    const listProfiles = vi.fn(async () =>
      okReceipt<ConfigProfileListData>('config.profile.list', {
        activeProfileId: 'default', profiles: [
          {
            id: 'no-codex',
            name: '省额降级方案',
            status: storeMatched ? 'matched' : 'drifted',
            active: storeMatched, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: storeMatched ? 0 : 2,
          },
        ],
      }),
    );
    const applyProfileStream = vi
      .fn()
      .mockImplementationOnce(
        async (
          _id: string,
          _body: unknown,
          handlers?: { onProgress?: (ev: OperationProgressFrame) => void },
        ) => {
          handlers?.onProgress?.({
            event: 'progress',
            protocol: 'aw.progress.v1',
            operationId: 'op-err-1',
            operationKind: 'profile', stage: 'config-write',
            status: 'running',
          });
          storeMatched = true;
          return { kind: 'error' as const, code: 'cliFailed', status: 500, message: 'process crashed' };
        },
      )
      .mockResolvedValueOnce({
        kind: 'receipt' as const,
        receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-retry-ok',
          profileId: 'no-codex',
          mode: 'apply-only',
          configWrite: 'notStarted',
          apply: { schemaVersion: 3, state: 'succeeded', nodeResults: [], rootResults: [] },
          confirmation: null,
        }),
      });

    const apiClient = createBaseMockApiClient({ listProfiles, applyProfileStream });
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '切换使用' }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: '确认切换并生效' }));

    // Must enter done-disconnected, NOT plain done-error
    expect(await within(dialog).findByText('连接中断，未收到最终结果')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新核对状态' }));

    // After refresh, even though list says status: 'matched', row MUST offer enabled Retry apply (NOT disabled 当前使用)!
    await waitFor(() => {
      const updatedRow = screen.getByText('省额降级方案').closest('li')!;
      const retryBtn = within(updatedRow).getByRole('button', { name: '重试生效' }) as HTMLButtonElement;
      expect(retryBtn.disabled).toBe(false);
    });

    // A successful retry clears recovery actions and leaves the current badge.
    const updatedRow = screen.getByText('省额降级方案').closest('li')!;
    fireEvent.click(within(updatedRow).getByRole('button', { name: '重试生效' }));
    const retryDialog = await screen.findByRole('dialog');
    expect(await within(retryDialog).findByText('已切换并全部生效')).toBeTruthy();
    fireEvent.click(within(retryDialog).getByRole('button', { name: '完成' }));

    await waitFor(() => {
      const finalRow = screen.getByText('省额降级方案').closest('li')!;
      expect(within(finalRow).getByText('当前使用')).toBeTruthy();
      expect(within(finalRow).queryByRole('button', { name: '重试生效' })).toBeNull();
      expect(within(finalRow).queryByRole('button', { name: '切换使用' })).toBeNull();
    });
  });

  it('Item 5 (A4): checks receipt.result.status === success on list, show, delete, and update-from-current', async () => {
    // 5a: blocked list -> error banner, NOT empty state
    const blockedListApi = createBaseMockApiClient({
      listProfiles: vi.fn(async () => ({
        exitCode: 3,
        result: {
          schemaVersion: 2 as const,
          command: 'config.profile.list',
          status: 'blocked' as const,
          data: {},
          diagnostics: [{ code: 'profileInvalid', severity: 'error' as const, message: 'Bad profile' }],
          nextActions: [],
        },
      })),
    });
    render(<App apiClient={blockedListApi} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByText('还没有保存的配置方案')).toBeNull();
    cleanup();

    // 5b: blocked show / blocked delete / blocked save -> error surfaced, no fake 0-diff, no fake empty editor, no fake success toast
    const blockedOpsApi = createBaseMockApiClient({
      getProfile: vi.fn(async () => ({
        exitCode: 3,
        result: {
          schemaVersion: 2 as const,
          command: 'config.profile.show',
          status: 'blocked' as const,
          data: {},
          diagnostics: [{ code: 'profileVersionUnsupported', severity: 'error' as const, message: 'Unsupported version 3' }],
          nextActions: [],
        },
      })),
      deleteProfile: vi.fn(async () => ({
        exitCode: 3,
        result: {
          schemaVersion: 2 as const,
          command: 'config.profile.delete',
          status: 'blocked' as const,
          data: { confirmation: null },
          diagnostics: [{ code: 'profileVersionUnsupported', severity: 'error' as const, message: 'Cannot delete version 3' }],
          nextActions: [],
        },
      })),
      saveProfile: vi.fn(async () => ({
        exitCode: 3,
        result: {
          schemaVersion: 2 as const,
          command: 'config.profile.save',
          status: 'blocked' as const,
          data: { confirmation: null },
          diagnostics: [{ code: 'profileInvalid', severity: 'error' as const, message: 'Cannot overwrite' }],
          nextActions: [],
        },
      })),
    });

    render(<App apiClient={blockedOpsApi} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    // Expand -> blocked show MUST show error alert and NEVER "已与当前生效配置完全一致"
    fireEvent.click(await screen.findByRole('button', { name: /省额降级方案/ }));
    expect(await screen.findByText(/此方案文件版本不受支持/)).toBeTruthy();
    expect(screen.queryByText(/已与当前生效配置完全一致/)).toBeNull();

    // Edit -> blocked show MUST NOT open ProfileEditorView
    const row = screen.getByText('省额降级方案').closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));
    await waitFor(() => {
      expect(blockedOpsApi.getProfile).toHaveBeenCalledTimes(2);
    });
    expect(screen.queryByText(/离线编辑模式/)).toBeNull();

    // Delete -> blocked delete MUST NOT show success toast
    fireEvent.click(within(row).getByRole('button', { name: '删除' }));
    const delDialog = await screen.findByRole('dialog');
    fireEvent.click(within(delDialog).getByRole('button', { name: '确认删除' }));
    await waitFor(() => expect(blockedOpsApi.deleteProfile).toHaveBeenCalled());
    expect(screen.queryByText('已删除配置方案')).toBeNull();
  });

  it('Item 6 (B1): consecutive edits in the same session always fetch fresh show detail and never revert the first edit', async () => {
    let persistedDoc: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'no-codex',
      name: 'p1',
      description: 'initial-desc',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { routingMode: 'conservative' } },
        },
      },
    };

    const getProfile = vi.fn(async () =>
      okReceipt<ConfigProfileShowData>('config.profile.show', {
        id: persistedDoc.id,
        name: persistedDoc.name,
        description: persistedDoc.description,
        status: 'drifted',
        active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
        document: structuredClone(persistedDoc),
        diffs: [],
      }),
    );
    const listProfiles = vi.fn(async () =>
      okReceipt<ConfigProfileListData>('config.profile.list', {
        activeProfileId: 'default', profiles: [
          {
            id: persistedDoc.id,
            name: persistedDoc.name,
            description: persistedDoc.description,
            status: 'drifted',
            active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          },
        ],
      }),
    );
    const editProfile = vi.fn(async (_id: string, body: { document: ConfigProfileDocumentDto }) => {
      persistedDoc = structuredClone(body.document);
      return okReceipt('config.profile.edit', { document: persistedDoc, created: false, confirmation: null });
    });

    const apiClient = createBaseMockApiClient({ listProfiles, getProfile, editProfile });
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    // Edit 1: rename p1 -> new-p1
    const row1 = (await screen.findByText('p1')).closest('li')!;
    fireEvent.click(within(row1).getByRole('button', { name: '编辑方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑名称与备注' }));
    fireEvent.change(screen.getByLabelText('方案名称'), { target: { value: 'new-p1' } });
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);
    await waitFor(() => expect(editProfile).toHaveBeenCalledTimes(1));
    expect(persistedDoc.name).toBe('new-p1');

    // Back to list -> Edit 2 immediately from collapsed row -> edit ONLY description
    fireEvent.click(screen.getByRole('button', { name: '返回方案列表' }));
    const row2 = (await screen.findByText('new-p1')).closest('li')!;
    fireEvent.click(within(row2).getByRole('button', { name: '编辑方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑名称与备注' }));
    expect((screen.getByLabelText('方案名称') as HTMLInputElement).value).toBe('new-p1');
    fireEvent.change(screen.getByLabelText('适用场景备注（选填）'), { target: { value: 'updated-desc' } });
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);

    await waitFor(() => expect(editProfile).toHaveBeenCalledTimes(2));
    expect(getProfile).toHaveBeenCalledTimes(2);
    expect(persistedDoc.name).toBe('new-p1');
    expect(persistedDoc.description).toBe('updated-desc');
  });

  it('Item 7 (B2): stale/superseded edit click race aborts cleanly without opening an empty editor', async () => {
    let resolveP1!: (v: CliReceipt<ConfigProfileShowData>) => void;
    let resolveP2!: (v: CliReceipt<ConfigProfileShowData>) => void;

    const getProfile = vi.fn((id: string) => {
      return new Promise<CliReceipt<ConfigProfileShowData>>((resolve) => {
        if (id === 'full-power') resolveP1 = resolve;
        else resolveP2 = resolve;
      });
    });

    const apiClient = createBaseMockApiClient({ getProfile });
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    const row1 = (await screen.findByText('全量主力方案')).closest('li')!;
    const row2 = screen.getByText('省额降级方案').closest('li')!;

    // Click edit on P1, then immediately click edit on P2
    fireEvent.click(within(row1).getByRole('button', { name: '编辑方案' }));
    fireEvent.click(within(row2).getByRole('button', { name: '编辑方案' }));

    // Resolve superseded P1 first -> MUST NOT open P1 editor!
    resolveP1(
      okReceipt<ConfigProfileShowData>('config.profile.show', {
        id: 'full-power',
        name: '全量主力方案',
        status: 'matched',
        active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 0,
        document: { schemaVersion: 2, id: 'full-power', name: '全量主力方案', plugins: {} },
        diffs: [],
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(screen.queryByText(/离线编辑模式/)).toBeNull();
    expect(screen.queryByRole('heading', { name: '全量主力方案' })).toBeNull();

    // Now resolve P2 -> opens P2 with its real document (1 managed field)
    resolveP2(
      okReceipt<ConfigProfileShowData>('config.profile.show', {
        id: 'no-codex',
        name: '省额降级方案',
        status: 'drifted',
        active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
        document: {
          schemaVersion: 2,
          id: 'no-codex',
          name: '省额降级方案',
          plugins: {
            'official/agent-subagent': {
              binding: { kind: 'source', sourceIdentity: 'git:official#main' },
              common: { set: { routingMode: 'conservative' } },
            },
          },
        },
        diffs: [],
      }),
    );

    expect(await screen.findByRole('heading', { name: '省额降级方案' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '全量主力方案' })).toBeNull();
    expect(screen.getAllByText(/1 项/).length).toBeGreaterThanOrEqual(1);
  });

  it('Item 8 (B3): preserves object-array row identity so expanded rows stay open and input stays connected across typing and item additions', async () => {
    const executorsSchema = {
      fields: {
        executors: {
          type: 'array',
          title: '执行器列表',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', title: '名称', required: true },
            },
          },
        },
      },
    };
    const docWithExecutors: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'no-codex',
      name: '省额降级方案',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: {
            set: {
              executors: [{ name: 'alpha' }],
            },
          },
        },
      },
    };

    const apiClient = createBaseMockApiClient({
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id: 'no-codex',
          name: '省额降级方案',
          status: 'drifted',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          document: docWithExecutors,
          diffs: [],
        }),
      ),
      getPluginConfig: vi.fn(async () => ({
        schema: okReceipt('plugin.config.schema', executorsSchema),
        get: okReceipt('plugin.config.get', { fields: [] }),
      })),
      getProfileConfigView: vi.fn(async () =>
        okReceipt('plugin.config.get', {
          fields: [{ key: 'executors', valueState: 'configured', effectiveValue: [{ name: 'alpha' }], sourceLayer: 'common' }],
        }),
      ),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));

    // Expand executors[0]
    const expandBtn = await screen.findByRole('button', { name: 'alpha' });
    fireEvent.click(expandBtn);
    expect(expandBtn.getAttribute('aria-expanded')).toBe('true');

    const nameInput = await screen.findByDisplayValue('alpha');
    fireEvent.change(nameInput, { target: { value: 'alphax' } });
    fireEvent.change(nameInput, { target: { value: 'alphaxy' } });

    // Row MUST stay expanded and exact same input DOM node MUST stay connected!
    expect(nameInput.isConnected).toBe(true);
    expect((nameInput as HTMLInputElement).value).toBe('alphaxy');
    const updatedExpandBtn = screen.getByRole('button', { name: 'alphaxy' });
    expect(updatedExpandBtn.getAttribute('aria-expanded')).toBe('true');

    // Adding a new row MUST keep the newly added row expanded
    fireEvent.click(screen.getByRole('button', { name: '添加项' }));
    const collection = within(screen.getByRole('region', { name: '执行器列表' }));
    const expandedBtns = collection.getAllByRole('button', { expanded: true });
    expect(expandedBtns).toHaveLength(1);
    expect(expandedBtns[0]).not.toBe(updatedExpandBtn);
  });

  it('Item 9 (A5): keeps empty KV object in set mode ({}) on last-key delete, and preserves KV drafts & validation errors across layer switches while blocking Save', async () => {
    const kvSchema = {
      fields: {
        env: {
          type: 'object',
          title: '环境变量',
          additionalProperties: { type: 'string' },
        },
        mode: {
          type: 'string',
          title: '模式',
        },
      },
    };
    const kvDoc: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'no-codex',
      name: '省额降级方案',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { env: { KEY: 'a' }, mode: 'fast' } },
        },
        'official/dev-workflow': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { reviewExecutor: 'pi-fast' } },
        },
      },
    };

    const apiClient = createBaseMockApiClient({
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id: 'no-codex',
          name: '省额降级方案',
          status: 'drifted',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          document: kvDoc,
          diffs: [],
        }),
      ),
      getPluginConfig: vi.fn(async (_s: string, name: string) => {
        if (name === 'agent-subagent') {
          return {
            schema: okReceipt('plugin.config.schema', kvSchema),
            get: okReceipt('plugin.config.get', { fields: [] }),
          };
        }
        return {
          schema: okReceipt('plugin.config.schema', {
            fields: { reviewExecutor: { type: 'string', title: '审查执行器' } },
          }),
          get: okReceipt('plugin.config.get', { fields: [] }),
        };
      }),
      getProfileConfigView: vi.fn(async () => okReceipt('plugin.config.get', { fields: [] })),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));

    // 9a: Delete the only KV key -> field MUST remain in 'set' mode with {} (NEVER flip to excluded)
    expect(await screen.findByDisplayValue('KEY')).toBeTruthy();
    const deleteKvBtn = screen.getByRole('button', { name: /删除.*KEY/i });
    fireEvent.click(deleteKvBtn);

    const envModeGroup = screen.getByRole('group', { name: /环境变量/ });
    expect(within(envModeGroup).getByRole('button', { name: '配置值' }).getAttribute('aria-pressed')).toBe('true');

    // Save and verify env: {} is submitted in set (NOT dropped!)
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);
    await waitFor(() => expect(apiClient.editProfile).toHaveBeenCalledTimes(1));
    const sentPayload = (apiClient.editProfile as ReturnType<typeof vi.fn>).mock.calls[0]![1] as {
      document: ConfigProfileDocumentDto;
    };
    expect(sentPayload.document.plugins['official/agent-subagent']?.common?.set).toEqual({
      env: {},
      mode: 'fast',
    });

    // 9b: Add blank KV row -> Save MUST be disabled -> switch to dev-workflow -> Save STILL disabled -> switch back -> blank row & error preserved!
    fireEvent.click(screen.getByRole('button', { name: '添加键值' }));
    await waitFor(() => {
      const saveBtns = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
      expect(saveBtns.every((b) => b.disabled)).toBe(true);
    });

    // Switch to another plugin layer
    fireEvent.click(screen.getByRole('button', { name: '开发工作流 · 通用设置' }));
    expect(await screen.findByLabelText('审查执行器')).toBeTruthy();
    const saveBtnsOnOtherLayer = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
    expect(saveBtnsOnOtherLayer.every((b) => b.disabled)).toBe(true);

    // Switch back to agent-subagent -> blank KV row & error MUST still be there!
    const card = screen.getByRole('button', { name: '子代理调度', expanded: true });
    fireEvent.click(card);
    expect(within(card).getByRole('img', { name: '有错误' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '定位修改' }));
    expect(card.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('button', { name: '子代理调度 · 通用设置', current: true })).toBeTruthy();
    expect(await screen.findByPlaceholderText('键名')).toBeTruthy();
    const saveBtnsBack = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
    expect(saveBtnsBack.every((b) => b.disabled)).toBe(true);
  });

  it('Item 10 (A6): counts pending config writes from configWriteDetails independently of previewTargets and joins terminal commandResults by packageId', async () => {
    const previewApplyProfile = vi
      .fn()
      // Call 1: pre-configured uninstalled plugin (unattemptedPlugins has 1, previewTargets & previewCommandPackages empty)
      .mockResolvedValueOnce(
        okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-precfg-1',
          profileId: 'no-codex',
          mode: 'apply',
          configWrite: 'notStarted',
          configWriteDetails: {
            writtenPlugins: [],
            unchangedPlugins: [],
            unattemptedPlugins: ['repro/host-p'],
            failedPlugins: [],
          },
          previewTargets: [],
          previewCommandPackages: [],
          confirmation: { required: true, provided: false, effects: [] },
        }),
      )
      // Call 2: 2 plugins pending write (1 host + 1 command package)
      .mockResolvedValueOnce(
        okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-cmd-1',
          profileId: 'no-codex',
          mode: 'apply',
          configWrite: 'notStarted',
          configWriteDetails: {
            writtenPlugins: [],
            unchangedPlugins: [],
            unattemptedPlugins: ['official/agent-subagent', 'official/subagent-cmd'],
            failedPlugins: [],
          },
          previewTargets: [
            { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', action: 'refresh', blockerCodes: [] },
          ],
          previewCommandPackages: [
            {
              packageId: 'official/subagent-cmd',
              selector: 'official/subagent-cmd',
              pluginId: 'official/subagent-cmd',
              hasPluginIntent: false,
              platforms: ['codex'],
              includeCommon: true,
              action: 'update',
              blockerCodes: [],
            },
          ],
          confirmation: { required: true, provided: false, effects: [] },
        }),
      );

    const applyProfileStream = vi.fn(async () => ({
      kind: 'receipt' as const,
      receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
        operationId: 'op-cmd-apply',
        profileId: 'no-codex',
        mode: 'apply',
        configWrite: 'succeeded',
        configWriteDetails: {
          writtenPlugins: ['official/agent-subagent', 'official/subagent-cmd'],
          unchangedPlugins: [],
          unattemptedPlugins: [],
          failedPlugins: [],
        },
        apply: {
          schemaVersion: 3,
          state: 'succeeded',
          nodeResults: [
            { pluginId: 'official/agent-subagent', target: 'codex', scope: 'user', execution: 'applied' },
          ],
          rootResults: [],
          commandResults: [
            {
              packageId: 'official/subagent-cmd',
              selector: 'official/subagent-cmd',
              action: 'update',
              state: 'completed',
            },
          ],
        },
        confirmation: null,
      }),
    }));

    const apiClient = createBaseMockApiClient({ previewApplyProfile, applyProfileStream });
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('省额降级方案')).closest('li')!;

    // 10a: Pre-configured uninstalled plugin MUST NOT show "无需写入新变更"
    fireEvent.click(within(row).getByRole('button', { name: '切换使用' }));
    const dialog1 = await screen.findByRole('dialog');
    await within(dialog1).findByRole('button', { name: '确认切换并生效' });
    expect(within(dialog1).queryByText('当前配置已与该方案一致，无需写入新变更。')).toBeNull();
    expect(within(dialog1).getByText(/1 个插件配置/)).toBeTruthy();
    fireEvent.click(within(dialog1).getByRole('button', { name: '取消' }));

    // 10b: 2 plugins pending write + terminal commandResults state joined by packageId
    fireEvent.click(within(row).getByRole('button', { name: '切换使用' }));
    const dialog2 = await screen.findByRole('dialog');
    expect(await within(dialog2).findByText(/2 个插件配置/)).toBeTruthy();
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认切换并生效' }));
    expect(await within(dialog2).findByText('已切换并全部生效')).toBeTruthy();
    // Command package row MUST show terminal '已生效' (NOT stuck on '待同步'!)
    expect(within(dialog2).queryByText('待同步')).toBeNull();
    fireEvent.click(within(dialog2).getByRole('button', { name: /执行明细.*1/, expanded: false }));
    expect(within(dialog2).getAllByText('已生效').length).toBeGreaterThanOrEqual(2);
  });

  it('Item 12 (A9): localizes confirmation effects and CLI diagnostics in zh-CN main UI and confines raw CLI messages to technical details', async () => {
    const rawInvalidSummary: ConfigProfileSummaryDto = {
      id: 'raw-invalid',
      name: '失效方案',
      status: 'invalid',
      invalidCode: 'profileSourceMissing',
      invalidReason: 'Restore or sync the Active source',
      active: false, isDefault: false, ...profileIssueDefaults, blockingIssueCount: 1, pluginCount: 2, changedFieldCount: 0,
    };
    const rawEffectPreview = okReceipt<ConfigProfileApplyData>('config.profile.apply', {
      operationId: 'op-loc-1',
      profileId: 'no-codex',
      mode: 'apply',
      configWrite: 'notStarted',
      configWriteDetails: {
        writtenPlugins: [],
        unchangedPlugins: [],
        unattemptedPlugins: ['official/agent-subagent'],
        failedPlugins: [],
      },
      previewTargets: [],
      previewCommandPackages: [],
      confirmation: {
        required: true,
        provided: false,
        effects: [
          {
            code: 'replaceSharedOutput', message: 'routine', impact: 'shared',
          },
          {
            code: 'updateCommandRuntimeConfig',
            impact: 'shared',
            message: 'Runtime configuration for common: {"format":"text"}',
            subject: { pluginId: 'official/agent-subagent' },
          },
        ],
      },
    });
    const partialWithRawDiag = {
      kind: 'receipt' as const,
      receipt: {
        exitCode: 4,
        result: {
          schemaVersion: 2 as const,
          command: 'config.profile.apply',
          status: 'partial' as const,
          data: {
            operationId: 'op-loc-2',
            profileId: 'no-codex',
            mode: 'apply' as const,
            configWrite: 'succeeded' as const,
            apply: {
              schemaVersion: 3 as const,
              state: 'partial' as const,
              nodeResults: [{ pluginId: 'official/agent-subagent', target: 'codex' as const, scope: 'user' as const, execution: 'failed' as const }],
              rootResults: [],
            },
            confirmation: null,
          },
          diagnostics: [
            {
              code: 'platformMutationFailed',
              severity: 'error' as const,
              message: 'The operation reported platformMutationFailed.',
            },
          ],
          nextActions: [],
        },
      },
    };

    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [
            rawInvalidSummary,
            { id: 'no-codex', name: '省额降级方案', status: 'drifted', active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1 },
          ],
        }),
      ),
      previewApplyProfile: vi.fn(async () => rawEffectPreview),
      applyProfileStream: vi.fn(async () => partialWithRawDiag),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    // Main list row MUST show localized Chinese guidance, NOT raw English "Restore or sync the Active source"
    expect(await screen.findByText('失效方案')).toBeTruthy();
    const invalidRow = screen.getByText('失效方案').closest('li')!;
    expect(invalidRow.textContent).not.toContain('Restore or sync the Active source');
    expect(within(invalidRow).getByText('插件源待恢复')).toBeTruthy();

    // Open switch modal -> confirmation effect must be localized in main UI, raw text only inside <details>
    const driftedRow = screen.getByText('省额降级方案').closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换使用' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('button', { name: '确认切换并生效' });
    expect(within(dialog).getByText('额外影响提示')).toBeTruthy();
    checkImpactOrder(dialog, '待写入插件配置');
    expect(within(dialog).getByText('更新命令运行设置')).toBeTruthy();
    const rawEffectNode = within(dialog).queryByText(/Runtime configuration for common/);
    if (rawEffectNode) {
      expect(rawEffectNode.closest('details')).not.toBeNull();
    }

    // Apply -> partial diagnostic raw English MUST be strictly inside <details>, while main UI shows localized Chinese
    fireEvent.click(within(dialog).getByRole('button', { name: '确认切换并生效' }));
    expect(await within(dialog).findByText('已保存，部分未生效')).toBeTruthy();
    expect(within(dialog).queryByText(/部分 Agent 的插件文件写入失败/)).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /附带诊断.*1/, expanded: false }));
    expect(within(dialog).getByText(/部分 Agent 的插件文件写入失败/)).toBeTruthy();
    const rawDiagNode = within(dialog).queryByText(/The operation reported platformMutationFailed/);
    if (rawDiagNode) {
      expect(rawDiagNode.closest('details')).not.toBeNull();
    }
  });

  it('Item 13 (A10): renders 64-character unbroken profile names cleanly across list, switch modal, and offline editor without crashing or truncating identity', async () => {
    const longName = 'W'.repeat(64);
    const longDoc: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'long-name',
      name: longName,
      description: 'D'.repeat(80),
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { routingMode: 'balanced' } },
        },
      },
    };
    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [{ id: 'long-name', name: longName, status: 'drifted', active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1 }],
        }),
      ),
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id: 'long-name',
          name: longName,
          status: 'drifted',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          document: longDoc,
          diffs: [],
        }),
      ),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    expect(await screen.findByText(longName)).toBeTruthy();

    // Open switch modal -> full name rendered in dialog title
    const row = screen.getByText(longName).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '切换使用' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(new RegExp(longName))).toBeTruthy();
    fireEvent.click(await within(dialog).findByRole('button', { name: '取消' }));

    // Open offline editor -> full name rendered in editor heading
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));
    expect(await screen.findByRole('heading', { name: longName })).toBeTruthy();
  });
});

describe('Round 2 Web UI architectural convergence & 11 blocker regressions', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('R2-1 (B-R2-1): delayed edit show never preempts active switch modal and never fires duplicate apply-only requests', async () => {
    const profileA: ConfigProfileSummaryDto = {
      id: 'prof-a',
      name: '方案 A',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
    };
    const profileB: ConfigProfileSummaryDto = {
      id: 'prof-b',
      name: '方案 B',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
    };
    const docA: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'prof-a',
      name: '方案 A',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { routingMode: 'balanced' } },
        },
      },
    };

    let resolveEditShowA!: (val: CliReceipt<ConfigProfileShowData>) => void;
    const editShowAPromise = new Promise<CliReceipt<ConfigProfileShowData>>((resolve) => {
      resolveEditShowA = resolve;
    });

    let resolveApplyOnlyB!: (val: { kind: 'receipt'; receipt: CliReceipt<ConfigProfileApplyData> }) => void;
    const applyOnlyBPromise = new Promise<{ kind: 'receipt'; receipt: CliReceipt<ConfigProfileApplyData> }>(
      (resolve) => {
        resolveApplyOnlyB = resolve;
      },
    );

    const applyCalls: Array<{ id: string; body: Record<string, unknown> }> = [];
    const applyProfileStream = vi.fn(async (id: string, body: Record<string, unknown>) => {
      applyCalls.push({ id, body });
      if (body.noApply) {
        return {
          kind: 'receipt' as const,
          receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
            operationId: 'op-save-b',
            profileId: id,
            mode: 'save-only',
            configWrite: 'succeeded',
            apply: { schemaVersion: 3, state: 'skipped', nodeResults: [], rootResults: [] },
            confirmation: null,
          }),
        };
      }
      return applyOnlyBPromise;
    });

    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [profileA, profileB],
        }),
      ),
      getProfile: vi.fn((id: string) => {
        if (id === 'prof-a') return editShowAPromise;
        return Promise.resolve(
          okReceipt<ConfigProfileShowData>('config.profile.show', {
            ...profileB,
            document: { ...docA, id: 'prof-b', name: '方案 B' },
            diffs: [],
          }),
        );
      }),
      applyProfileStream,
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    // 1. Save-only on B -> Apply later
    const rowB = (await screen.findByText('方案 B')).closest('li')!;
    fireEvent.click(within(rowB).getByRole('button', { name: '切换使用' }));
    const dialog1 = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog1).findByRole('button', { name: '仅保存配置' }));
    fireEvent.click(await within(dialog1).findByRole('button', { name: '稍后生效' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 2. Click Edit on A (in-flight show)
    const rowA = screen.getByText('方案 A').closest('li')!;
    fireEvent.click(within(rowA).getByRole('button', { name: '编辑方案' }));

    // 3. Before A's show resolves, click Apply now for B on pending banner
    fireEvent.click(screen.getByRole('button', { name: '立即生效' }));
    const dialogB = await screen.findByRole('dialog');
    expect(within(dialogB).getByText(/方案 B/)).toBeTruthy();

    // 4. Now resolve A's delayed show -> MUST NOT preempt B's active switch modal
    resolveEditShowA(
      okReceipt<ConfigProfileShowData>('config.profile.show', {
        ...profileA,
        document: docA,
        diffs: [],
      }),
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText('返回方案列表')).toBeNull();

    // 5. Complete B's apply-only -> closes cleanly and ONLY ONE applyOnly call ever occurred
    resolveApplyOnlyB({
      kind: 'receipt',
      receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
        operationId: 'op-apply-b',
        profileId: 'prof-b',
        mode: 'apply-only',
        configWrite: 'notStarted',
        apply: { schemaVersion: 3, state: 'succeeded', nodeResults: [], rootResults: [] },
        confirmation: null,
      }),
    });
    expect(await within(dialogB).findByText('已切换并全部生效')).toBeTruthy();
    fireEvent.click(within(dialogB).getByRole('button', { name: '完成' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const applyOnlyCalls = applyCalls.filter((c) => c.body.applyOnly === true);
    expect(applyOnlyCalls).toHaveLength(1);
  });

  it('R2-2 (B-R2-2): per-session modal key isolates ProfileSwitchModal so prior profile preview rows never leak into subsequent apply-only', async () => {
    const profileA: ConfigProfileSummaryDto = {
      id: 'cmd-confirm',
      name: 'Cmd Confirm',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
    };
    const profileB: ConfigProfileSummaryDto = {
      id: 'host-b',
      name: 'Host B',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 2,
    };

    const previewApplyProfile = vi.fn(async (id: string) => {
      if (id === 'cmd-confirm') {
        return okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          dryRun: true,
          profileId: 'cmd-confirm',
          previewTargets: [],
          previewCommandPackages: [
            {
              packageId: 'pkg-a',
              selector: 'local/cmd-pkg',
              pluginId: 'local/cmd-pkg',
              hasPluginIntent: false,
              platforms: [],
              includeCommon: true,
              action: 'update',
              blockerCodes: [],
            },
          ],
          upgradeBlockers: [],
          confirmation: null,
        });
      }
      return okReceipt<ConfigProfileApplyData>('config.profile.apply', {
        dryRun: true,
        profileId: 'host-b',
        previewTargets: [
          {
            pluginId: 'official/agent-subagent',
            target: 'opencode',
            scope: 'user',
            action: 'refresh',
            blockerCodes: [],
          },
          {
            pluginId: 'official/dev-workflow',
            target: 'codex',
            scope: 'user',
            action: 'refresh',
            blockerCodes: [],
          },
        ],
        previewCommandPackages: [
          {
            packageId: 'pkg-b-leak',
            selector: 'local/leaked-pkg-b',
            pluginId: 'local/leaked-pkg-b',
            hasPluginIntent: false,
            platforms: [],
            includeCommon: true,
            action: 'update',
            blockerCodes: [],
          },
        ],
        upgradeBlockers: [],
        confirmation: null,
      });
    });

    const applyProfileStream = vi.fn(async (id: string, body: Record<string, unknown>) => {
      if (body.noApply) {
        return {
          kind: 'receipt' as const,
          receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
            operationId: 'op-save-a',
            profileId: id,
            mode: 'save-only',
            configWrite: 'succeeded',
            apply: { schemaVersion: 3, state: 'skipped', nodeResults: [], rootResults: [] },
            confirmation: null,
          }),
        };
      }
      return {
        kind: 'receipt' as const,
        receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-apply-a',
          profileId: id,
          mode: 'apply-only',
          configWrite: 'notStarted',
          apply: {
            schemaVersion: 3,
            state: 'succeeded',
            nodeResults: [],
            rootResults: [],
            commandResults: [
              {
                packageId: 'pkg-a',
                selector: 'local/cmd-pkg',
                action: 'update',
                state: 'completed',
              },
            ],
          },
          confirmation: null,
        }),
      };
    });

    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [profileA, profileB],
        }),
      ),
      previewApplyProfile,
      applyProfileStream,
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    // 1. Save-only A -> Apply later
    const rowA = (await screen.findByText('Cmd Confirm')).closest('li')!;
    fireEvent.click(within(rowA).getByRole('button', { name: '切换使用' }));
    const dlgA1 = await screen.findByRole('dialog');
    fireEvent.click(await within(dlgA1).findByRole('button', { name: '仅保存配置' }));
    fireEvent.click(await within(dlgA1).findByRole('button', { name: '稍后生效' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 2. Open preview for B (populates OpenCode, Codex, leaked-pkg-b) -> Cancel
    const rowB = screen.getByText('Host B').closest('li')!;
    fireEvent.click(within(rowB).getByRole('button', { name: '切换使用' }));
    const dlgB = await screen.findByRole('dialog');
    expect(await within(dlgB).findByText('local/leaked-pkg-b')).toBeTruthy();
    fireEvent.click(within(dlgB).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // 3. Click Apply now for A -> MUST NOT contain Host B's OpenCode, Codex, or local/leaked-pkg-b!
    fireEvent.click(screen.getByRole('button', { name: '立即生效' }));
    const dlgA2 = await screen.findByRole('dialog');
    expect(await within(dlgA2).findByText('已切换并全部生效')).toBeTruthy();
    expect(within(dlgA2).getByText('local/cmd-pkg')).toBeTruthy();
    expect(within(dlgA2).queryByText('local/leaked-pkg-b')).toBeNull();
    expect(within(dlgA2).queryByText('OpenCode')).toBeNull();
    expect(within(dlgA2).queryByText('Codex')).toBeNull();
    expect(within(dlgA2).queryByText('待同步')).toBeNull();
  });

  it('R2-3 (B-R2-3): Refresh & check enters busy refreshing state, disables retry, and prevents race closing', async () => {
    let delayNextRefresh = false;
    let resolveDelayedRefresh!: (val: CliReceipt<ConfigProfileListData>) => void;
    const listProfiles = vi.fn(() => {
      if (delayNextRefresh) {
        delayNextRefresh = false;
        return new Promise<CliReceipt<ConfigProfileListData>>((resolve) => {
          resolveDelayedRefresh = resolve;
        });
      }
      return Promise.resolve(
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [{ id: 'no-codex', name: '省额降级方案', status: 'drifted', active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1 }],
        }),
      );
    });

    const applyProfileStream = vi.fn(async () => ({
      kind: 'streamDisconnected' as const,
      message: 'socket closed',
    }));

    const apiClient = createBaseMockApiClient({ listProfiles, applyProfileStream });
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '切换使用' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: '确认切换并生效' }));
    expect(await within(dialog).findByText('连接中断，未收到最终结果')).toBeTruthy();

    // Click Refresh & check -> enters refreshing phase -> Retry apply & Close MUST be disabled
    delayNextRefresh = true;
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新核对状态' }));
    await waitFor(() => {
      const retryBtn = within(dialog).getByRole('button', { name: '重试生效' }) as HTMLButtonElement;
      const closeBtns = within(dialog).getAllByRole('button', { name: '关闭' }) as HTMLButtonElement[];
      expect(retryBtn.disabled).toBe(true);
      expect(closeBtns.every((b) => b.disabled)).toBe(true);
    });

    // Clicking disabled retry MUST NOT fire a second applyProfileStream
    fireEvent.click(within(dialog).getByRole('button', { name: '重试生效' }));
    expect(applyProfileStream).toHaveBeenCalledTimes(1);

    // Completing refresh closes the dialog cleanly
    resolveDelayedRefresh(
      okReceipt<ConfigProfileListData>('config.profile.list', {
        activeProfileId: 'default', profiles: [{ id: 'no-codex', name: '省额降级方案', status: 'matched', active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 0 }],
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('R2-4 (A-R2-4): save-only stream disconnect preserves noApply:true in both modal recovery and row/banner recovery', async () => {
    const applyCalls: Array<Record<string, unknown>> = [];
    const applyProfileStream = vi.fn(async (_id: string, body: Record<string, unknown>) => {
      applyCalls.push(body);
      if (applyCalls.length <= 2) {
        return { kind: 'streamDisconnected' as const, message: 'EOF before receipt' };
      }
      return {
        kind: 'receipt' as const,
        receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-resave-ok',
          profileId: 'no-codex',
          mode: 'save-only',
          configWrite: 'succeeded',
          apply: { schemaVersion: 3, state: 'skipped', nodeResults: [], rootResults: [] },
          confirmation: null,
        }),
      };
    });

    const apiClient = createBaseMockApiClient({ applyProfileStream });
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '切换使用' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: '仅保存配置' }));

    // 1. Modal done-disconnected MUST offer 「重新仅保存」 (NOT 「重试生效」)
    expect(await within(dialog).findByText('连接中断，未收到最终结果')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: '重试生效' })).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '重新仅保存' }));

    // Second call also disconnects -> verify it sent noApply: true, NOT applyOnly: true
    expect(await within(dialog).findByText('连接中断，未收到最终结果')).toBeTruthy();
    expect(applyCalls[0]).toMatchObject({ noApply: true, yes: true });
    expect(applyCalls[1]).toMatchObject({ noApply: true, yes: true });
    expect(applyCalls[1]?.applyOnly).toBeUndefined();

    // 2. Click 「刷新核对」 -> row AND pending banner MUST offer 「重新仅保存」
    fireEvent.click(within(dialog).getByRole('button', { name: '刷新核对状态' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    const updatedRow = screen.getByText('省额降级方案').closest('li')!;
    const rowResaveBtn = within(updatedRow).getByRole('button', { name: '重新仅保存' });
    expect(within(updatedRow).queryByRole('button', { name: '重试生效' })).toBeNull();

    // Clicking row recovery runs save-only (noApply: true) and reaches done-saved-only
    fireEvent.click(rowResaveBtn);
    const dlg2 = await screen.findByRole('dialog');
    expect(await within(dlg2).findByText('已保存，尚未生效')).toBeTruthy();
    expect(applyCalls[2]).toMatchObject({ noApply: true, yes: true });
    expect(applyCalls[2]?.applyOnly).toBeUndefined();
  });

  it('R2-5 (B-R2-6): valid profile ID "constructor" expands cleanly without colliding with Object.prototype', async () => {
    const constructorProfile: ConfigProfileSummaryDto = {
      id: 'constructor',
      name: 'Constructor Profile',
      description: 'Valid profile ID matching Object.prototype key',
      status: 'drifted',
      active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
    };
    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [constructorProfile],
        }),
      ),
      getProfile: vi.fn(async (id: string) =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          ...constructorProfile,
          id,
          document: {
            schemaVersion: 2,
            id,
            name: 'Constructor Profile',
            plugins: {
              'official/agent-subagent': {
                binding: { kind: 'source', sourceIdentity: 'git:official#main' },
                common: { set: { routingMode: 'balanced' } },
              },
            },
          },
          diffs: [
            {
              pluginId: 'official/agent-subagent',
              layer: 'common',
              fieldKey: 'routingMode',
              kind: 'change',
              currentValue: 'fast',
              targetValue: 'balanced',
            },
          ],
        }),
      ),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    fireEvent.click(await screen.findByRole('button', { name: /Constructor Profile/ }));
    expect(await screen.findByText('路由策略')).toBeTruthy();
    expect(screen.getByText('平衡')).toBeTruthy();
    expect(screen.queryByText('无法读取配置方案详情')).toBeNull();
  });

  it('R2-6 (A-R2-1): clearing optional number or select in Set mode records validation error, blocks Save, and never silently drops key on JSON serialization', async () => {
    const docWithOptional: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'opt-num',
      name: '可选字段测试',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: {
            set: { note: 'hello', count: 7, optChoice: 'alpha' },
          },
        },
      },
    };
    const editProfile = vi.fn(async (_id: string, body: { document: ConfigProfileDocumentDto }) =>
      okReceipt('config.profile.edit', { document: JSON.parse(JSON.stringify(body.document)) }),
    );
    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [{ id: 'opt-num', name: '可选字段测试', status: 'drifted', active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1 }],
        }),
      ),
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id: 'opt-num',
          name: '可选字段测试',
          status: 'drifted',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          document: docWithOptional,
          diffs: [],
        }),
      ),
      getPluginConfig: vi.fn(async () => ({
        schema: okReceipt('config:schema', {
          fields: {
            note: { type: 'string', title: '备注' },
            count: { type: 'number', title: '数量' },
            optChoice: {
              type: 'string',
              title: '可选模式',
              choices: {
                allowCustom: false,
                presets: [
                  { id: 'alpha', title: 'Alpha', value: 'alpha' },
                  { id: 'beta', title: 'Beta', value: 'beta' },
                ],
              },
            },
          },
        }),
        get: okReceipt('config:get', { fields: [] }),
      })),
      getProfileConfigView: vi.fn(async () => okReceipt('config:get', { fields: [] })),
      editProfile,
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('可选字段测试')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));

    // Clear optional number input while remaining in Set mode
    const countInput = (await screen.findByLabelText('数量')) as HTMLInputElement;
    fireEvent.change(countInput, { target: { value: '' } });

    // Must display explicit validation error and disable all Save buttons
    await waitFor(() => {
      const saveBtns = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
      expect(saveBtns.length).toBeGreaterThanOrEqual(1);
      expect(saveBtns.every((b) => b.disabled)).toBe(true);
    });
    expect(screen.getByText(/请输入具体值/)).toBeTruthy();

    // Entering a valid number resolves error
    fireEvent.change(countInput, { target: { value: '12' } });
    await waitFor(() => {
      const saveBtns = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
      expect(saveBtns.every((b) => !b.disabled)).toBe(true);
    });

    // Clearing optional closed-choice select to "" (emits undefined) MUST also block Save
    fireEvent.click(screen.getByRole('combobox', { name: '可选模式' }));
    fireEvent.click(screen.getByRole('option', { name: /未设置/ }));
    await waitFor(() => {
      const saveBtns = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
      expect(saveBtns.every((b) => b.disabled)).toBe(true);
    });

    // Explicitly switching optChoice to "清除此层设置" clears error and allows Save cleanly
    const modeGroup = screen.getByRole('group', { name: '可选模式 设置方式' });
    fireEvent.click(within(modeGroup).getByRole('button', { name: '清除此项设置' }));
    await waitFor(() => {
      const saveBtns = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
      expect(saveBtns.every((b) => !b.disabled)).toBe(true);
    });

    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);
    await waitFor(() => expect(editProfile).toHaveBeenCalledTimes(1));
    const submittedDoc = editProfile.mock.calls[0]![1].document;
    expect(submittedDoc.plugins['official/agent-subagent']?.common?.set).toEqual({
      note: 'hello',
      count: 12,
    });
    expect(submittedDoc.plugins['official/agent-subagent']?.common).not.toHaveProperty('unset');
  });

  it('R2-7 (B-R2-4): locks name, description, add/remove layer, and field controls while offline profile save is in flight', async () => {
    let resolveEdit!: (val: CliReceipt<{ document: ConfigProfileDocumentDto }>) => void;
    const editPromise = new Promise<CliReceipt<{ document: ConfigProfileDocumentDto }>>((resolve) => {
      resolveEdit = resolve;
    });
    const doc: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'lock-test',
      name: '原名称',
      description: '原备注',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { routingMode: 'balanced' } },
        },
      },
    };
    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [{ id: 'lock-test', name: '原名称', status: 'drifted', active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1 }],
        }),
      ),
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id: 'lock-test',
          name: '原名称',
          status: 'drifted',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          document: doc,
          diffs: [],
        }),
      ),
      editProfile: vi.fn(() => editPromise),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('原名称')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));

    // Open meta edit and edit name
    fireEvent.click(await screen.findByRole('button', { name: '编辑名称与备注' }));
    const nameInput = document.getElementById('offline-profile-name') as HTMLInputElement;
    const descInput = document.getElementById('offline-profile-desc') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '新名称' } });

    // Start save -> all controls MUST be disabled while in-flight
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);

    await waitFor(() => {
      expect(nameInput.disabled).toBe(true);
      expect(descInput.disabled).toBe(true);
      const addLayerBtn = screen.getByRole('button', { name: '添加插件' }) as HTMLButtonElement;
      expect(addLayerBtn.disabled).toBe(true);
      const removeLayerBtn = screen.getByRole('button', { name: '移出此范围' }) as HTMLButtonElement;
      expect(removeLayerBtn.disabled).toBe(true);
    });

    resolveEdit(okReceipt('config.profile.edit', { document: { ...doc, name: '新名称' } }));
    await waitFor(() => expect(nameInput.disabled).toBe(false));
  });

  it('R2-8 (B-R2-5): deleting object-array item with invalid KV draft prunes nested KV errors across layers so switching layers does not resurrect ghost errors', async () => {
    const docWithTwoPlugins: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'kv-prune',
      name: '嵌套 KV 清理',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: {
            set: {
              executors: [
                { id: 'alpha', env: { FOO: '1' } },
                { id: 'beta', env: { BAR: '2' } },
              ],
            },
          },
        },
        'official/dev-workflow': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { reviewExecutor: 'beta' } },
        },
      },
    };

    const apiClient = createBaseMockApiClient({
      listProfiles: vi.fn(async () =>
        okReceipt<ConfigProfileListData>('config.profile.list', {
          activeProfileId: 'default', profiles: [{ id: 'kv-prune', name: '嵌套 KV 清理', status: 'drifted', active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1 }],
        }),
      ),
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id: 'kv-prune',
          name: '嵌套 KV 清理',
          status: 'drifted',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          document: docWithTwoPlugins,
          diffs: [],
        }),
      ),
      getPluginConfig: vi.fn(async (_sourceId: string, pluginName: string) => {
        if (pluginName === 'agent-subagent') {
          return {
            schema: okReceipt('config:schema', {
              fields: {
                executors: {
                  type: 'array',
                  title: '执行器',
                  items: {
                    type: 'object',
                    properties: {
                      id: { type: 'string', title: '标识', required: true },
                      env: {
                        type: 'object',
                        title: '环境变量',
                        additionalProperties: { type: 'string' },
                      },
                    },
                  },
                },
              },
            }),
            get: okReceipt('config:get', { fields: [] }),
          };
        }
        return {
          schema: okReceipt('config:schema', {
            fields: {
              reviewExecutor: { type: 'string', title: '审查执行器' },
            },
          }),
          get: okReceipt('config:get', { fields: [] }),
        };
      }),
      getProfileConfigView: vi.fn(async () => okReceipt('config:get', { fields: [] })),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('嵌套 KV 清理')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));

    // Expand alpha item, add a blank KV row (triggers blank key error)
    const alphaSummaryBtn = await screen.findByRole('button', { name: 'alpha' });
    fireEvent.click(alphaSummaryBtn);
    const addKvBtn = await screen.findByRole('button', { name: '添加键值' });
    fireEvent.click(addKvBtn);

    // Confirm blank key disables Save
    await waitFor(() => {
      const saveBtns = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
      expect(saveBtns.every((b) => b.disabled)).toBe(true);
    });

    // Delete the alpha array item
    const deleteAlphaBtn = screen.getByRole('button', { name: '删除' });
    fireEvent.click(deleteAlphaBtn);

    // Save becomes enabled on current layer
    await waitFor(() => {
      const saveBtns = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
      expect(saveBtns.every((b) => !b.disabled)).toBe(true);
    });

    // Switch to dev-workflow layer -> MUST NOT resurrect ghost KV error banner or disable Save!
    fireEvent.click(screen.getByRole('button', { name: '开发工作流 · 通用设置' }));
    await screen.findByLabelText('审查执行器');
    expect(screen.queryByText(/本地输入校验问题/)).toBeNull();
    const saveBtnsAfterSwitch = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
    expect(saveBtnsAfterSwitch.every((b) => !b.disabled)).toBe(true);
  });

  it('adds only within the folded card, then offers removed plugins before their locations', async () => {
    const api = createBaseMockApiClient();
    render(<App apiClient={api} initialToken="tok" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));
    await screen.findByRole('group', { name: '路由策略' });
    const card = screen.getByRole('button', { name: '开发工作流', expanded: true });
    expect(within(card).getByTitle('开发工作流')).toBeTruthy();
    fireEvent.click(card);
    expect(screen.queryByRole('button', { name: '开发工作流 · 通用设置' })).toBeNull();
    vi.mocked(api.getPluginConfig).mockClear();
    fireEvent.click(screen.getByRole('button', { name: '为开发工作流添加 Agent' }));
    const dialog = within(await screen.findByRole('dialog'));
    const codex = await dialog.findByRole('button', { name: 'Codex' });
    expect(vi.mocked(api.getPluginConfig).mock.calls.map(call => call[1])).toEqual(['dev-workflow']);
    expect(dialog.queryByText(/通用设置|Claude|子代理调度/)).toBeNull();
    fireEvent.click(codex);
    expect(card.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('heading', { name: '开发工作流 › Codex' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '开发工作流 · Codex', current: true })).toBeTruthy();
    expect(screen.getByRole('button', { name: /开发工作流.*已包含所有可用范围/ }).matches(':disabled')).toBe(true);
    expect(screen.getByRole('button', { name: '保存方案修改' }).matches(':disabled')).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '移出此范围: 开发工作流 · 通用设置' }));
    fireEvent.click(screen.getByRole('button', { name: '移出此范围: 开发工作流 · Codex' }));
    expect(card.isConnected).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '添加插件' }));
    const picker = within(await screen.findByRole('dialog'));
    expect(picker.queryByText('Codex')).toBeNull();
    fireEvent.click(await picker.findByRole('button', { name: '开发工作流' }));
    expect(picker.getByRole('button', { name: 'Codex' })).toBeTruthy();
    fireEvent.click(picker.getByRole('button', { name: '通用设置' }));
    expect(screen.getByRole('heading', { name: '开发工作流 › 通用设置' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);
    await waitFor(() => expect(api.editProfile).toHaveBeenCalledOnce());
    expect(vi.mocked(api.editProfile).mock.calls[0]![1].document.plugins['official/dev-workflow']).toBeUndefined();
  });

  it('R2-9 (A-R2-2): ProfileEditorView Add Layer strictly obeys configurableLayers', async () => {
    const getPluginConfig = vi.fn(
      async (_sourceId: string, pluginName: string, _q: unknown, _locale: unknown, platform?: string) => {
        if (pluginName === 'agent-subagent') {
          return {
            schema: okReceipt('config:schema', {
              configurableLayers: ['common'],
              fields: {
                routingMode: { type: 'string', title: '路由模式' },
              },
            }),
            get: okReceipt('config:get', {
              configurableLayers: ['common'],
              fields: [
                {
                  key: 'routingMode',
                  valueState: 'configured',
                  effectiveValue: platform ? 'stale-generic' : 'balanced',
                  sourceLayer: platform ? 'platform' : 'common',
                  storedValue: platform ? 'stale-generic' : 'balanced',
                  storedSourceLayer: platform ? 'platform' : 'common',
                },
              ],
            }),
          };
        }
        return {
          schema: okReceipt('config:schema', {
            configurableLayers: ['common', 'codex'],
            fields: {
              reviewExecutor: { type: 'string', title: '审查执行器' },
            },
          }),
          get: okReceipt('config:get', {
            configurableLayers: ['common', 'codex'],
            fields: [
              {
                key: 'reviewExecutor',
                valueState: 'configured',
                effectiveValue: 'pi-fast',
                sourceLayer: platform ? 'platform' : 'common',
                storedValue: 'pi-fast',
                storedSourceLayer: platform ? 'platform' : 'common',
              },
            ],
          }),
        };
      },
    );

    const apiClient = createBaseMockApiClient({ getPluginConfig });
    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    // 2. Editor Add Layer modal: agent-subagent already has common -> MUST NOT offer Codex for agent-subagent!
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '编辑方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '添加插件' }));
    const addDialog = await screen.findByRole('dialog');
    const plugin = await within(addDialog).findByRole('button', { name: '开发工作流' });
    expect(within(addDialog).queryByText('子代理调度')).toBeNull();
    fireEvent.click(plugin);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('heading', { name: '开发工作流 › Codex' })).toBeTruthy();
  });

  it('R2-10 (A-R2-3): distinguishes unverifiable effectiveAfterUnset (undefined) from real missing fallback', async () => {
    const diffs: ConfigProfileFieldDiffDto[] = [
      {
        pluginId: 'official/agent-subagent',
        layer: 'codex',
        fieldKey: 'unverifiableField',
        kind: 'unset',
        currentValue: 'slow',
        // effectiveAfterUnset intentionally omitted -> unverifiable
      },
      {
        pluginId: 'official/agent-subagent',
        layer: 'codex',
        fieldKey: 'realMissingField',
        kind: 'unset',
        currentValue: 'x',
        effectiveAfterUnset: {
          validity: 'missing',
          sourceLayer: 'missing',
        },
      },
      {
        pluginId: 'official/dev-workflow',
        layer: 'codex',
        fieldKey: 'healthyFallback',
        kind: 'unset',
        currentValue: 'slow',
        effectiveAfterUnset: {
          validity: 'valid',
          sourceLayer: 'common',
          value: 'turbo',
        },
      },
    ];
    const apiClient = createBaseMockApiClient({
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id: 'broken-source',
          name: '失效来源方案',
          status: 'invalid',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 3,
          invalidCode: 'profileSourceMissing',
          document: { schemaVersion: 2, id: 'broken-source', name: '失效来源方案', plugins: {} },
          diffs,
        }),
      ),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    fireEvent.click(await screen.findByRole('button', { name: /失效来源方案/ }));

    expect(await screen.findByText('清除此项设置 → 无法确认清除后的设置')).toBeTruthy();
    expect(screen.getByText('清除此项设置 → 未设置')).toBeTruthy();
    expect(screen.getByText('清除此项设置 → 跟随通用设置（turbo）')).toBeTruthy();

    // Switch to English -> verifies bilingual unverifiable label
    fireEvent.click(screen.getByRole('button', { name: '切换为英文' }));
    expect(await screen.findByText('Clear this setting → Restored setting unknown')).toBeTruthy();
  });

  it('R2-11 (A-R2-5): fixes all 3 i18n leaks (unset issue codes localized + raw in details, editor saved receipt live locale toggle, capture profileAlreadyExists + details)', async () => {
    const rawEnglishIssue = 'Expected an included value or a key from config "prov/executors".';
    const rawAlreadyExists = 'Profile "base" already exists on disk.';
    const apiClient = createBaseMockApiClient({
      getProfile: vi.fn(async (id: string) =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id,
          name: '省额降级方案',
          status: 'drifted',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          document: {
            schemaVersion: 2,
            id,
            name: '省额降级方案',
            plugins: {
              'official/agent-subagent': {
                binding: { kind: 'source', sourceIdentity: 'git:official#main' },
                common: { set: { routingMode: 'balanced' } },
              },
            },
          },
          diffs: [
            {
              pluginId: 'official/dev-workflow',
              layer: 'common',
              fieldKey: 'brokenDefaultRef',
              kind: 'unset',
              currentValue: 'old',
              effectiveAfterUnset: {
                validity: 'invalid',
                sourceLayer: 'default',
                issues: [
                  {
                    type: 'invalid-config',
                    code: 'valueRef',
                    key: 'brokenDefaultRef',
                    message: rawEnglishIssue,
                  },
                ],
              },
            },
          ],
        }),
      ),
      saveProfile: vi.fn(async () => ({
        exitCode: 1,
        result: {
          schemaVersion: 2 as const,
          command: 'config.profile.save',
          status: 'failed' as const,
          data: {},
          diagnostics: [
            {
              code: 'profileAlreadyExists',
              severity: 'error' as const,
              message: rawAlreadyExists,
            },
          ],
          nextActions: [],
        },
      })),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    // Leak 1: Expand profile -> Chinese main UI shows localized issue text, raw English ONLY inside <details>
    fireEvent.click(await screen.findByRole('button', { name: /省额降级方案/ }));
    expect(await screen.findByText(/引用的跨插件配置项已不存在/)).toBeTruthy();
    const rawIssueNode = screen.queryByText(rawEnglishIssue);
    if (rawIssueNode) {
      expect(rawIssueNode.closest('details')).not.toBeNull();
    }

    // Leak 3: Capture modal submitting existing ID shows localized profileAlreadyExists + <details> for rawDetails
    fireEvent.click(screen.getByRole('button', { name: '新建方案' }));
    const captureDialog = await screen.findByRole('dialog');
    fireEvent.change(within(captureDialog).getByLabelText('方案名称'), { target: { value: 'base' } });
    fireEvent.click(within(captureDialog).getByRole('button', { name: /保存方案/ }));

    expect(await within(captureDialog).findByText(/已存在相同标识的配置方案/)).toBeTruthy();
    const rawCaptureNode = within(captureDialog).getByText(rawAlreadyExists);
    expect(rawCaptureNode.closest('details')).not.toBeNull();
    fireEvent.click(within(captureDialog).getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // Leak 2: Save in offline editor in zh-CN, then toggle locale to en -> saved receipt banner MUST re-render in English!
    const driftedRow = screen.getByText('省额降级方案').closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '编辑方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑名称与备注' }));
    const descInput = document.getElementById('offline-profile-desc') as HTMLInputElement;
    fireEvent.change(descInput, { target: { value: 'updated note' } });
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);

    await waitFor(() => {
      expect(screen.getAllByText('已保存对「省额降级方案」的方案修改').length).toBeGreaterThanOrEqual(1);
    });
    fireEvent.click(screen.getByRole('button', { name: '切换为英文' }));
    const editorSection = screen.getByRole('region', { name: '省额降级方案' });
    expect(await within(editorSection).findByText('Saved changes to "省额降级方案"')).toBeTruthy();
    expect(within(editorSection).queryByText('已保存对「省额降级方案」的方案修改')).toBeNull();
  });

  it('F3 (B-FINAL-1): clears stale disconnect recovery state & banner after offline edit or update-from-current so next switch runs fresh preview', async () => {
    let currentName = '省额降级方案';
    let currentRouting = 'fast';
    const applyCalls: Array<Record<string, unknown>> = [];
    const applyProfileStream = vi.fn(async (_id: string, body: Record<string, unknown>) => {
      applyCalls.push(body);
      return { kind: 'streamDisconnected' as const, message: 'EOF before receipt' };
    });
    const previewApplyProfile = vi.fn(async () =>
      okReceipt<ConfigProfileApplyData>('config.profile.apply', {
        operationId: 'op-preview-after-edit',
        profileId: 'no-codex',
        mode: 'apply',
        configWrite: 'notStarted',
        configWriteDetails: {
          writtenPlugins: [],
          unchangedPlugins: [],
          unattemptedPlugins: ['official/agent-subagent'],
          failedPlugins: [],
        },
        previewTargets: [],
        previewCommandPackages: [],
        confirmation: { required: true, provided: false, effects: [] },
      }),
    );
    const listProfiles = vi.fn(async () =>
      okReceipt<ConfigProfileListData>('config.profile.list', {
        activeProfileId: 'default', profiles: [
          { id: 'no-codex', name: currentName, status: 'drifted', active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1 },
        ],
      }),
    );
    const getProfile = vi.fn(async (id: string) =>
      okReceipt<ConfigProfileShowData>('config.profile.show', {
        id,
        name: currentName,
        status: 'drifted',
        active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
        document: {
          schemaVersion: 2,
          id,
          name: currentName,
          plugins: {
            'official/agent-subagent': {
              binding: { kind: 'source', sourceIdentity: 'git:official#main' },
              common: { set: { routingMode: currentRouting } },
            },
          },
        },
        diffs: [
          {
            pluginId: 'official/agent-subagent',
            layer: 'common',
            fieldKey: 'routingMode',
            kind: 'change',
            currentValue: 'balanced',
            targetValue: currentRouting,
          },
        ],
      }),
    );
    const editProfile = vi.fn(async (_id: string, body: { document: ConfigProfileDocumentDto }) => {
      currentName = body.document.name;
      currentRouting = String(
        body.document.plugins['official/agent-subagent']?.common?.set?.routingMode ?? currentRouting,
      );
      return okReceipt('config.profile.edit', { document: body.document });
    });
    const updateProfile = vi.fn(async () => okReceipt('config.profile.update', {}));
    const apiClient = createBaseMockApiClient({
      listProfiles,
      getProfile,
      editProfile,
      updateProfile,
      previewApplyProfile,
      applyProfileStream,
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));

    // 1. Trigger save-only disconnect -> click 刷新核对 -> stale banner & row recovery button appear
    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '切换使用' }));
    const switchDialog = await screen.findByRole('dialog');
    fireEvent.click(await within(switchDialog).findByRole('button', { name: '仅保存配置' }));
    expect(await within(switchDialog).findByText('连接中断，未收到最终结果')).toBeTruthy();
    fireEvent.click(within(switchDialog).getByRole('button', { name: '刷新核对状态' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(screen.getByText('连接中断，结果待确认')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: '重新仅保存' }).length).toBe(2);
    expect(applyCalls).toHaveLength(1);
    expect(previewApplyProfile).toHaveBeenCalledTimes(1);

    // 2. Offline edit & rename the same profile -> save -> return to list
    const rowAfterDisconnect = screen.getByText('省额降级方案').closest('li')!;
    fireEvent.click(within(rowAfterDisconnect).getByRole('button', { name: '编辑方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑名称与备注' }));
    const nameInput = document.getElementById('offline-profile-name') as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '已改名新方案' } });
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);
    await waitFor(() => expect(editProfile).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '返回方案列表' }));

    // 3. Stale recovery banner & direct save-only button MUST be gone!
    const renamedRow = (await screen.findByText('已改名新方案')).closest('li')!;
    expect(screen.queryByText('连接中断，结果待确认')).toBeNull();
    expect(screen.queryByRole('button', { name: '重新仅保存' })).toBeNull();
    const switchBtn = within(renamedRow).getByRole('button', { name: '切换使用' });

    // Clicking Switch MUST run fresh preview (NEVER directly issue noApply: true, yes: true)
    fireEvent.click(switchBtn);
    const previewDlg = await screen.findByRole('dialog');
    expect(await within(previewDlg).findByRole('button', { name: '确认切换并生效' })).toBeTruthy();
    expect(previewApplyProfile).toHaveBeenCalledTimes(2);
    expect(applyCalls).toHaveLength(1);

    // 4. Trigger save-only disconnect again -> Update this profile MUST also clear recovery state!
    fireEvent.click(within(previewDlg).getByRole('button', { name: '仅保存配置' }));
    expect(await within(previewDlg).findByText('连接中断，未收到最终结果')).toBeTruthy();
    fireEvent.click(within(previewDlg).getByRole('button', { name: '刷新核对状态' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText('连接中断，结果待确认')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /已改名新方案/ }));
    fireEvent.click(await screen.findByRole('button', { name: '更新此方案' }));
    const updateDlg = await screen.findByRole('dialog');
    fireEvent.click(await within(updateDlg).findByRole('button', { name: '确认更新' }));
    await waitFor(() => expect(updateProfile).toHaveBeenCalledTimes(1));

    expect(screen.queryByText('连接中断，结果待确认')).toBeNull();
    expect(screen.queryByRole('button', { name: '重新仅保存' })).toBeNull();
  });

  it('F4-b (A-FINAL-1): ProfileEditorView Add Layer does not offer unverified platform layers or cache failed probes and retries cleanly on reopen', async () => {
    let devWorkflowProbeCount = 0;
    const getPluginConfig = vi.fn(async (_sourceId: string, pluginName: string) => {
      if (pluginName === 'agent-subagent') {
        return {
          schema: okReceipt('plugin.config.schema', {
            configurableLayers: ['common'],
            fields: {
              routingMode: { type: 'string', title: '路由模式' },
            },
          }),
          get: okReceipt('plugin.config.get', {
            configurableLayers: ['common'],
            fields: [
              {
                key: 'routingMode',
                valueState: 'configured',
                effectiveValue: 'balanced',
                sourceLayer: 'common',
                storedSourceLayer: 'common',
                storedValue: 'balanced',
              },
            ],
          }),
        };
      }
      devWorkflowProbeCount += 1;
      if (devWorkflowProbeCount === 1) {
        throw new Error('transient CLI probe error');
      }
      return {
        schema: okReceipt('plugin.config.schema', {
          configurableLayers: ['common'],
          fields: {
            reviewExecutor: { type: 'string', title: '审查执行器' },
          },
        }),
        get: okReceipt('plugin.config.get', {
          configurableLayers: ['common'],
          fields: [
            {
              key: 'reviewExecutor',
              valueState: 'configured',
              effectiveValue: 'pi-fast',
              sourceLayer: 'common',
              storedSourceLayer: 'common',
              storedValue: 'pi-fast',
            },
          ],
        }),
      };
    });

    const singlePluginDoc: ConfigProfileDocumentDto = {
      schemaVersion: 2,
      id: 'no-codex',
      name: '省额降级方案',
      plugins: {
        'official/agent-subagent': {
          binding: { kind: 'source', sourceIdentity: 'git:official#main' },
          common: { set: { routingMode: 'fast' } },
        },
      },
    };

    const apiClient = createBaseMockApiClient({
      getProfile: vi.fn(async () =>
        okReceipt<ConfigProfileShowData>('config.profile.show', {
          id: 'no-codex',
          name: '省额降级方案',
          status: 'drifted',
          active: false, isDefault: false, ...profileIssueDefaults, pluginCount: 2, changedFieldCount: 1,
          document: singlePluginDoc,
          diffs: [],
        }),
      ),
      getPluginConfig,
      getProfileConfigView: vi.fn(async () => okReceipt('plugin.config.get', { fields: [] })),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));
    await screen.findByText(/离线编辑模式/);

    // 1st open of Add Layer: dev-workflow probe fails transiently
    fireEvent.click(await screen.findByRole('button', { name: '添加插件' }));
    const dialog1 = await screen.findByRole('dialog');
    await waitFor(() => expect(devWorkflowProbeCount).toBe(1));

    // Must show localized warning mentioning 开发工作流 and NEVER offer global Codex / Claude layers
    const warn1 = await within(dialog1).findByRole('alert');
    expect(warn1.textContent).toMatch(/开发工作流/);
    expect(within(dialog1).queryByRole('button', { name: /开发工作流|Codex|Claude|通用设置/ })).toBeNull();

    // Close and reopen Add Layer -> MUST retry probe (failure was NOT cached!) and succeed with ONLY common
    fireEvent.click(within(dialog1).getAllByRole('button', { name: '关闭' })[0]!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: '添加插件' }));
    const dialog2 = await screen.findByRole('dialog');
    await waitFor(() => expect(devWorkflowProbeCount).toBe(2));

    const recovered = await within(dialog2).findByRole('button', { name: '开发工作流' });
    expect(within(dialog2).queryByRole('alert')).toBeNull();
    expect(within(dialog2).queryByText(/Codex|Claude/)).toBeNull();
    fireEvent.click(recovered);
    expect(screen.getByRole('heading', { name: '开发工作流 › 通用设置' })).toBeTruthy();
  });

  it('F4-c: evicts stale cached configurableLayers on degraded active read ', async () => {
    const base = createBaseMockApiClient();
    let degraded = false;
    let repaired = false;
    const probe = vi.fn(async (sourceId: string, pluginName: string, ctx: { context: 'user' | 'project'; cwd?: string }, loc: 'zh-CN' | 'en', platform?: string) => {
      if (pluginName === 'agent-subagent' && platform === 'claude') {
        throw new Error('offline');
      }
      const res = await base.getPluginConfig(sourceId, pluginName, ctx, loc, platform as never);
      const schemaData = res.schema.result.data as Record<string, unknown>;
      const getData = res.get.result.data as Record<string, unknown>;
      if (pluginName === 'agent-subagent') {
        if (degraded && !repaired) {
          delete schemaData.configurableLayers;
          delete getData.configurableLayers;
        } else {
          const layers = repaired ? ['common'] : ['common', 'codex'];
          schemaData.configurableLayers = layers;
          getData.configurableLayers = layers;
        }
      }
      return res;
    });

    const apiClient = createBaseMockApiClient({
      getPluginConfig: probe,
      saveProfile: base.saveProfile,
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));
    await screen.findByText(/离线编辑模式/);

    // Subsequent degraded read during locale switch must evict previously cached ['common', 'codex']
    degraded = true;
    fireEvent.click(screen.getByRole('button', { name: '切换为英文' }));
    await waitFor(() =>
      expect(probe.mock.calls.some((args) => args[1] === 'agent-subagent' && args[3] === 'en')).toBe(true),
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Add plugin' }));
    const dlg = await screen.findByRole('dialog');
    await within(dlg).findByRole('alert');
    expect(within(dlg).queryByRole('button', { name: /Subagent Runner|Codex/ })).toBeNull();

    // After preferences recover with ['common'], Retry re-probes agent-subagent and never offers stale Codex
    repaired = true;
    fireEvent.click(within(dlg).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(within(dlg).queryByRole('alert')).toBeNull());
    expect(within(dlg).queryByRole('button', { name: /Subagent Runner|Codex/ })).toBeNull();
    fireEvent.click(within(dlg).getAllByRole('button', { name: 'Close' })[0]!);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

  });
});

it('sends v2 profile requests with preview confirmation stripped and PUT progress enabled', async () => {
  const fetchImpl = vi.fn(async (_url: RequestInfo | URL, init: RequestInit = {}) =>
    new Headers(init.headers).get('Accept') === 'application/x-ndjson'
      ? makeNdjsonResponse([
          { event: 'progress', protocol: 'aw.progress.v1', operationId: 'id', operationKind: 'profile', stage: 'deliver', status: 'running' },
          { event: 'result', receipt: okReceipt('config.profile.edit', {}) },
        ])
      : Response.json(okReceipt('config.profile.update', {})));
  const api = createApiClient({ getToken: () => 'tok', fetchImpl });
  const body = { from: { profileId: 'work' }, yes: true };
  const onProgress = vi.fn();
  await api.copyProfile('work', { newId: 'home', name: 'Home' });
  await api.previewUpdateProfile('home', body);
  await api.updateProfile('home', body);
  await api.updateProfileStream('default', body, { onProgress });
  const document: ConfigProfileDocumentDto = { schemaVersion: 2, id: 'default', name: 'Home', plugins: {} };
  await api.editProfileStream('default', { document, yes: true }, { onProgress });
  await api.previewPruneProfile('work', { context: 'user' });
  await api.pruneProfileStream('work', { context: 'user', yes: true }, { onProgress });
  expect(onProgress).toHaveBeenCalledTimes(3);
  expect(fetchImpl.mock.calls.map(([url, init]) => [url, init?.method, JSON.parse(String(init?.body))])).toEqual([
    ['/api/profiles/work/copy', 'POST', { newId: 'home', name: 'Home' }],
    ['/api/profiles/home/update/preview', 'POST', { from: body.from }],
    ['/api/profiles/home/update', 'POST', body],
    ['/api/profiles/default/update', 'POST', body],
    ['/api/profiles/default', 'PUT', { document, yes: true }],
    ['/api/profiles/work/prune/preview', 'POST', { context: 'user' }],
    ['/api/profiles/work/prune', 'POST', { context: 'user', yes: true }],
  ]);
});

describe('active profiles', () => {
  afterEach(cleanup);

  it('shows structured restoration and nested array changes without flattening object values', async () => {
    const common = { pluginId: 'official/agent-subagent', layer: 'common' };
    const api = createBaseMockApiClient({
      previewUpdateProfile: vi.fn(async () => okReceipt('config.profile.update', {
        isActiveTarget: false, diffs: [
          { ...common, fieldKey: 'policy', kind: 'unset', currentValue: { level: 'strict' },
            effectiveAfterUnset: { validity: 'valid', sourceLayer: 'default', value: { level: 'relaxed' } } },
          { ...common, fieldKey: 'routes', kind: 'change',
            currentValue: [{ id: 'a', quota: 2, zone: 'unchanged-zone' }],
            targetValue: [{ id: 'a', quota: 4, zone: 'unchanged-zone' }] },
        ],
      })),
    });
    render(<App apiClient={api} initialToken="tok" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    fireEvent.click(await screen.findByRole('button', { name: /省额降级方案/ }));
    fireEvent.click(await screen.findByRole('button', { name: '更新此方案' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(await dialog.findByText('quota')).toBeTruthy();
    expect(dialog.getByText('4')).toBeTruthy();
    expect(dialog.queryByText('unchanged-zone')).toBeNull();
    expect(dialog.getByText('relaxed').closest('details')).toBeNull();
    expect(dialog.getByText(/使用默认值/).textContent).not.toContain('{');
    expect(dialog.getByText(/unchanged-zone/).closest('details')).toBeTruthy();
  });

  it('blocks an unavailable source and ignores the earlier current-settings preview', async () => {
    let finish!: (receipt: CliReceipt<{ diffs: ConfigProfileFieldDiffDto[] }>) => void;
    const earlier = new Promise<CliReceipt<{ diffs: ConfigProfileFieldDiffDto[] }>>(resolve => { finish = resolve; });
    const previewUpdateProfile = vi.fn().mockReturnValueOnce(earlier).mockResolvedValueOnce({
      exitCode: 3, result: { status: 'blocked', data: {}, diagnostics: [
        { code: 'profileNotFound', message: 'Missing profile at preview time' },
      ] },
    });
    const api = createBaseMockApiClient({ previewUpdateProfile, updateProfileStream: vi.fn() });
    render(<App apiClient={api} initialToken="tok" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    fireEvent.click(await screen.findByRole('button', { name: /省额降级方案/ }));
    fireEvent.click(await screen.findByRole('button', { name: '更新此方案' }));
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByRole('button', { name: '正在检查…' }).matches(':disabled')).toBe(true);
    fireEvent.click(dialog.getByRole('combobox', { name: '更新来源' }));
    expect(dialog.getByRole('option', { name: /失效来源方案/ }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(dialog.getByRole('option', { name: /全量主力方案/ }));
    expect(await dialog.findByRole('alert')).toBeTruthy();
    finish(okReceipt('config.profile.update', { diffs: [] }));
    await earlier;
    expect(await dialog.findByText(/来源不可用，请选择其他方案/)).toBeTruthy();
    expect(dialog.queryByRole('button', { name: '确认更新' })).toBeNull();
    expect(api.updateProfile).not.toHaveBeenCalled();
    expect(api.updateProfileStream).not.toHaveBeenCalled();
  });

  it('protects default, reconciles drift and retries refresh without repeating the update', async () => {
    const api = createBaseMockApiClient({
      listProfiles: vi.fn(async () => okReceipt('config.profile.list', {
        activeProfileId: 'default', profiles: [
          { ...profileIssueDefaults, id: 'default', name: 'Daily', active: true, isDefault: true, status: 'drifted', changedFieldCount: 1, pluginCount: 1 },
          { ...profileIssueDefaults, id: 'current', name: 'Work', active: false, isDefault: false, status: 'matched', changedFieldCount: 0, pluginCount: 1 },
        ],
      })),
      previewUpdateProfile: vi.fn(async (_id, { from }) => okReceipt('config.profile.update', {
        isActiveTarget: true, diffs: from === 'current' ? [] : [{
          pluginId: 'official/agent-subagent', layer: 'common', fieldKey: 'routingMode', kind: 'change',
          currentValue: 'balanced', targetValue: 'conservative',
        }],
      })),
      updateProfileStream: vi.fn(async () => {
        const receipt = okReceipt('config.profile.update', { configWrite: 'succeeded', apply: { state: 'partial', nodeResults: [] } });
        receipt.result.status = 'partial';
        return { kind: 'receipt', receipt };
      }),
    });
    render(<App apiClient={api} initialToken="tok" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = within((await screen.findByText('Daily')).closest('li')!);
    expect(row.getByText('默认方案')).toBeTruthy();
    expect(row.getByRole('button', { name: '删除' }).matches(':disabled')).toBe(true);
    expect(row.getByRole('button', { name: '重新应用' })).toBeTruthy();

    expect(within(screen.getByText('Work').closest('li')!).getByRole('button', { name: '切换使用' }).matches(':disabled')).toBe(false);
    fireEvent.click(row.getByRole('button', { name: /Daily/ }));
    expect((await row.findByRole('button', { name: '用当前配置对账' })).getAttribute('type')).toBe('button');
    fireEvent.click(await row.findByRole('button', { name: '更新此方案' }));
    const modal = within(await screen.findByRole('dialog'));
    fireEvent.click(modal.getByRole('combobox', { name: '更新来源' }));
    fireEvent.click(await modal.findByRole('option', { name: /Work/ }));
    expect(await modal.findByText('省额')).toBeTruthy();
    fireEvent.click(modal.getByRole('button', { name: '确认更新' }));
    fireEvent.click(await modal.findByRole('button', { name: '重试生效' }));
    await waitFor(() => expect(api.applyProfileStream).toHaveBeenCalledWith('default',
      expect.objectContaining({ applyOnly: true }), expect.anything()));
    expect(api.updateProfileStream).toHaveBeenCalledExactlyOnceWith('default',
      expect.objectContaining({ from: { profileId: 'current' }, yes: true }), expect.anything());
  });

  it('confirms and streams an edit to the active profile', async () => {
    const api = createBaseMockApiClient({
      editProfileStream: vi.fn(async () => ({ kind: 'receipt', receipt: okReceipt('config.profile.edit', { configWrite: 'succeeded' }) })),
    });
    render(<App apiClient={api} initialToken="tok" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const row = (await screen.findByText('全量主力方案')).closest('li')!;
    fireEvent.click(within(row).getByRole('button', { name: '编辑方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '编辑名称与备注' }));
    fireEvent.change(document.getElementById('offline-profile-name')!, { target: { value: 'Daily' } });
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]!);
    const modal = within(await screen.findByRole('dialog'));
    expect(api.editProfileStream).not.toHaveBeenCalled();
    fireEvent.click(await modal.findByRole('button', { name: '保存并生效' }));
    await waitFor(() => expect(api.editProfileStream).toHaveBeenCalledWith('full-power',
      expect.objectContaining({ document: expect.objectContaining({ name: 'Daily' }), yes: true }), expect.anything()));
    expect(api.editProfile).not.toHaveBeenCalled();
  });

  it('does not refetch listProfiles or expanded getProfile when background pluginSummaries resolve, while keeping fresh display names for diagnostics', async () => {
    const base = createBaseMockApiClient();
    let resolvePlugins!: (value: Awaited<ReturnType<typeof base.getPlugins>>) => void;
    const pluginsDeferred = new Promise<Awaited<ReturnType<typeof base.getPlugins>>>((resolve) => {
      resolvePlugins = resolve;
    });
    const getProfile = vi.fn()
      .mockImplementationOnce((...args: Parameters<typeof base.getProfile>) => base.getProfile(...args))
      .mockResolvedValueOnce({
        exitCode: 3,
        result: {
          schemaVersion: 2 as const,
          command: 'config.profile.show',
          status: 'blocked' as const,
          data: {},
          diagnostics: [{
            code: 'profilePluginUnavailable',
            severity: 'error' as const,
            subject: { pluginId: 'official/agent-subagent' },
            message: 'Missing official/agent-subagent',
          }],
          nextActions: [],
        },
      });
    const api = createBaseMockApiClient({
      getPlugins: vi.fn(() => pluginsDeferred),
      getProfile,
    });

    render(<App apiClient={api} initialToken="tok" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    fireEvent.click(await screen.findByRole('button', { name: /省额降级方案/ }));
    await waitFor(() => expect(api.getProfile).toHaveBeenCalledTimes(1));
    const listCallsBeforePlugins = vi.mocked(api.listProfiles).mock.calls.length;

    // Background plugin list resolves after ProfilesView is already mounted with an expanded row
    const loadedPlugins = await base.getPlugins({ context: 'user' }, 'zh-CN');
    await act(async () => {
      resolvePlugins(loadedPlugins);
      await pluginsDeferred;
    });

    expect(api.listProfiles).toHaveBeenCalledTimes(listCallsBeforePlugins);
    expect(api.getProfile).toHaveBeenCalledTimes(1);

    // Subsequent loadDetail diagnostic still resolves the newly loaded plugin display name ("子代理调度")
    fireEvent.click(screen.getByRole('button', { name: /全量主力方案/ }));
    expect(await screen.findByText(/子代理调度/)).toBeTruthy();
    expect(api.getProfile).toHaveBeenCalledTimes(2);
  });

  it('sets explicit type="button" on the disabled previewing loading button in ProfileSwitchFooter', () => {
    render(
      <ProfileSwitchFooter
        locale="zh-CN"
        phase="previewing"
        lastApplyMode="apply"
        sourceInvalid={false}
        onClose={vi.fn()}
        onPreview={vi.fn()}
        onApply={vi.fn()}
        onPreviewUpgrade={vi.fn()}
        onConfirmUpgrade={vi.fn()}
        onBack={vi.fn()}
        onRefreshCheck={vi.fn()}
      />,
    );

    const loadingBtn = screen.getByRole('button', { name: getMessages('zh-CN').previewLoading }) as HTMLButtonElement;
    expect(loadingBtn.disabled).toBe(true);
    expect(loadingBtn.getAttribute('type')).toBe('button');
  });
});

describe('profile repair', () => {
  afterEach(cleanup);
  const pluginId = 'official/agent-subagent';
  const binding = { kind: 'source' as const, sourceIdentity: 'git:official#main' };
  const old: ConfigProfileIssueItem = { pluginId, sourceId: 'official', kind: 'unknownField', layer: 'common',
    fieldKey: 'oldKey', severity: 'obsolete', prunable: true };
  const disabled: ConfigProfileIssueItem = { pluginId, sourceId: 'official', kind: 'layerDisabled', layer: 'pi',
    severity: 'inactive', prunable: false };
  const bad: ConfigProfileIssueItem = { ...old, severity: 'blocking', kind: 'invalidValue', fieldKey: 'routingMode', reasonCode: 'choice' };
  const secret: ConfigProfileIssueItem = { ...disabled, severity: 'blocking', kind: 'sensitiveField', fieldKey: 'apiSecret', prunable: true };
  const gone: ConfigProfileIssueItem = { kind: 'pluginUnavailable', pluginId: 'official/gone', sourceId: 'official',
    severity: 'blocking', prunable: true };
  const base: ConfigProfileSummaryDto = { ...profileIssueDefaults, id: 'work', name: 'Work', isDefault: false,
    active: false, status: 'matched', pluginCount: 1, changedFieldCount: 0 };
  const obsolete = { ...base, obsoleteCount: 1, inactiveLayerCount: 1, prunableIssueCount: 1 };
  const repair: ConfigProfileSummaryDto = { ...obsolete, pluginCount: 2, status: 'invalid', blockingIssueCount: 3,
    prunableIssueCount: 4, invalidCode: 'profileSchemaInvalid' };
  const detail: ConfigProfileShowData = { ...repair, issues: [old, bad, disabled, secret, gone],
    document: { schemaVersion: 2, id: 'work', name: 'Work', plugins: {
      [pluginId]: { binding, common: { set: { oldKey: '[redacted]', routingMode: '[redacted]' } },
        platforms: { pi: { set: { routingMode: '[redacted]', apiSecret: '[redacted]' } } } },
      'official/gone': { binding, common: { set: { legacy: '[redacted]' } } },
    } },
    redactedFields: [
      { pluginId, layer: 'common', fieldKey: 'oldKey' }, { pluginId, layer: 'common', fieldKey: 'routingMode' },
      { pluginId, layer: 'pi', fieldKey: 'routingMode' }, { pluginId, layer: 'pi', fieldKey: 'apiSecret' },
      { pluginId: 'official/gone', layer: 'common', fieldKey: 'legacy' },
    ] };
  const preview: ConfigProfilePruneData = { targetId: 'work', isActiveTarget: false, removedIssues: [old],
    preservedInactiveLayers: [{ pluginId, layer: 'pi' }], remainingBlockingIssues: [], configWrite: 'notStarted',
    confirmation: { required: true, provided: false, effects: [{ code: 'pruneConfigProfile', impact: 'user-wide', message: 'Prune' }] } };
  async function open(profiles: ConfigProfileSummaryDto[], overrides: Partial<Record<keyof ApiClient, unknown>> = {}) {
    const api = createBaseMockApiClient({
      listProfiles: vi.fn(async () => okReceipt('config.profile.list', { activeProfileId: 'default', profiles })),
      getProfile: vi.fn(async () => okReceipt('config.profile.show', detail)),
      ...overrides,
    });
    render(<App apiClient={api} initialToken="tok" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    await screen.findByText(profiles[0].name);
    // The shell also reads the active name on navigation. Count only post-mutation reloads.
    vi.mocked(api.listProfiles).mockClear();
    return api;
  }

  it('keeps obsolete profiles usable, previews removals and refreshes the open detail after confirmation', async () => {
    const getProfile = vi.fn(async () => okReceipt('config.profile.show', { ...obsolete, issues: [old, disabled],
      document: { schemaVersion: 2, id: 'work', name: 'Work', plugins: { [pluginId]: { binding,
        common: { set: { oldKey: '[redacted]', routingMode: 'balanced' } },
        platforms: { pi: { set: { routingMode: '[redacted]' } } } } } } }));
    const previewPruneProfile = vi.fn(async () => okReceipt('config.profile.prune', { ...preview, dryRun: true }));
    const pruneProfileStream = vi.fn(async () => ({ kind: 'receipt', receipt: okReceipt('config.profile.prune', preview) }));
    const api = await open([obsolete], { getProfile, previewPruneProfile, pruneProfileStream });
    fireEvent.click(screen.getByText('含过时配置 · 1 项'));
    expect(screen.getByRole('button', { name: '切换使用' })).toBeTruthy();
    expect(await screen.findByText(/子代理调度 · 通用设置 · oldKey/)).toBeTruthy();
    expect(screen.getByText(/已保留本机已停用/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '复制方案' }).matches(':disabled')).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '一键清理失效项' }));
    const modal = within(await screen.findByRole('dialog'));
    expect(await modal.findByText(/oldKey/)).toBeTruthy();
    expect(modal.getByText(/保留其余有效设置/)).toBeTruthy();
    expect(modal.getByText(/子代理调度 · Pi/)).toBeTruthy();
    expect(previewPruneProfile).toHaveBeenCalledOnce();
    expect(pruneProfileStream).not.toHaveBeenCalled();
    fireEvent.click(modal.getByRole('button', { name: '确认清理' }));
    await waitFor(() => expect(getProfile).toHaveBeenCalledTimes(2));
    expect(api.listProfiles).toHaveBeenCalledTimes(1);
    expect(pruneProfileStream).toHaveBeenCalledExactlyOnceWith('work', { context: 'user', yes: true }, expect.anything());
    expect(await modal.findByText('已清理失效项')).toBeTruthy();
  });

  it('guides a blocked prune into the editor without a write', async () => {
    const receipt = okReceipt('config.profile.prune', { ...preview, removedIssues: [old, bad, secret, gone],
      remainingBlockingIssues: [{ ...bad, reasonCode: 'required', prunable: false }] });
    receipt.result.status = 'blocked';
    receipt.exitCode = 3;
    receipt.result.diagnostics = [{ code: 'profileSchemaInvalid', message: 'missing-required', severity: 'error' }];
    const pruneProfileStream = vi.fn();
    await open([repair], { previewPruneProfile: async () => receipt, pruneProfileStream });
    expect(screen.getByText('需修复 · 4 项')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '切换使用' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '一键清理失效项' }));
    const modal = within(await screen.findByRole('dialog'));
    expect(await modal.findByText(/必填项缺失/)).toBeTruthy();
    expect(modal.queryByRole('button', { name: '确认清理' })).toBeNull();
    fireEvent.click(modal.getByRole('button', { name: '编辑方案' }));
    expect(await screen.findByRole('heading', { name: 'Work' })).toBeTruthy();
    expect(pruneProfileStream).not.toHaveBeenCalled();
  });

  it('ignores field removals after the whole plugin was removed from the draft', () => {
    const next = omitDraftIssues(detail.document!, [gone, { pluginId: gone.pluginId, layer: 'common', fieldKey: 'legacy' }]);
    expect(next.plugins).toEqual({ [pluginId]: detail.document!.plugins[pluginId] });
  });

  it('rebuilds only a safe default and protects default, active and unsafe files', async () => {
    const broken: ConfigProfileSummaryDto = { ...base, id: 'default', name: 'default', isDefault: true, status: 'invalid',
      canEdit: false, safeRegularFile: true, canRebuildFromCurrent: true, invalidCode: 'profileInvalid', pluginCount: 0 };
    const damaged = { ...broken, isDefault: false, canRebuildFromCurrent: false };
    const files = [broken, { ...damaged, id: 'other', name: 'other', invalidCode: 'profileVersionUnsupported' },
      { ...damaged, id: 'unsafe', name: 'unsafe', safeRegularFile: false },
      { ...damaged, id: 'work', name: 'Work', active: true }];
    const api = await open(files, { getProfile: async (id: string) => okReceipt('config.profile.show', files.find(f => f.id === id)!) });
    const row = (id: string) => within(screen.getByText(id).closest('li')!);
    expect(row('unsafe').queryByRole('button', { name: /重建|删除/ })).toBeNull();
    expect(row('unsafe').getByText(/路径/)).toBeTruthy();
    expect(row('other').queryByRole('button', { name: /重建/ })).toBeNull();
    expect(row('other').getByRole('button', { name: '删除' }).matches(':disabled')).toBe(false);
    expect(row('Work').getByRole('button', { name: '删除' }).matches(':disabled')).toBe(true);
    expect(row('Work').getByText(/先切换到其他方案再删除/)).toBeTruthy();
    expect(row('default').getByRole('button', { name: '删除' }).matches(':disabled')).toBe(true);
    fireEvent.click(screen.getByText('default'));
    expect(await row('default').findByText(/核对备份/)).toBeTruthy();
    expect(row('default').queryByRole('button', { name: '更新此方案' })).toBeNull();
    fireEvent.click(row('default').getByRole('button', { name: '用当前生效配置重建默认方案' }));
    const modal = within(await screen.findByRole('dialog'));
    expect(await modal.findByText(/核对备份/)).toBeTruthy();
    expect(modal.queryByRole('combobox')).toBeNull();
    expect(api.updateProfile).not.toHaveBeenCalled();
    fireEvent.click(modal.getByRole('button', { name: '确认重建' }));
    await waitFor(() => expect(api.updateProfile).toHaveBeenCalledWith('default', { context: 'user', from: 'current', yes: true }));
  });

  it('locates and replaces a rejected value, removes a plugin and a disabled access key, retaining other masked settings', async () => {
    const api = await open([repair]);
    fireEvent.click(screen.getByRole('button', { name: '编辑方案' }));
    const clearOld = await screen.findByRole('button', { name: '一键清除过时项' });
    fireEvent.click(clearOld);
    expect(screen.queryByText(/oldKey/)).toBeNull();
    const locate = (text: RegExp) => {
      const banner = screen.getByText('待处理的配置项').closest<HTMLElement>('[role="alert"]')!;
      const item = within(banner).getByText(text).closest('li')!;
      fireEvent.click(within(item).getByRole('button', { name: '定位修改' }));
    };
    locate(/^official\/gone$/);
    fireEvent.click(screen.getByRole('button', { name: '从方案移出' }));
    locate(/Pi · apiSecret/);
    expect(screen.getByText('已停用')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '清除此项' }));
    locate(/通用设置 · routingMode/);
    const group = await screen.findByRole('group', { name: '路由策略' });
    fireEvent.click(within(group).getByRole('button', { name: '平衡' }));
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]);
    await waitFor(() => expect(api.editProfile).toHaveBeenCalledWith('work', { context: 'user', document: {
      schemaVersion: 2, id: 'work', name: 'Work', plugins: { [pluginId]: { binding,
        common: { set: { routingMode: 'balanced' } }, platforms: { pi: { set: { routingMode: '[redacted]' } } } } },
    } }));
  });

  it('allows individual clears and explicit removal of the entire disabled location', async () => {
    const api = await open([repair]);
    fireEvent.click(screen.getByRole('button', { name: '编辑方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '清除此项' }));
    fireEvent.click(screen.getByRole('button', { name: '清除此项设置' }));
    fireEvent.click(screen.getByRole('button', { name: '子代理调度 · Pi · 已停用' }));
    fireEvent.click(screen.getByRole('button', { name: '移出此范围' }));
    fireEvent.click(screen.getByRole('button', { name: 'official/gone · 通用设置' }));
    fireEvent.click(screen.getByRole('button', { name: '从方案移出' }));
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]);
    await waitFor(() => expect(api.editProfile).toHaveBeenCalledWith('work',
      expect.objectContaining({ document: expect.objectContaining({ plugins: {} }) })));
  });

  it('retries only the failed application through prune and refreshes on disconnect', async () => {
    const data: ConfigProfilePruneData = { ...preview, isActiveTarget: true, removedIssues: [bad] };
    const receipt = okReceipt<ConfigProfilePruneData>('config.profile.prune', { ...data, configWrite: 'succeeded',
      apply: { schemaVersion: 3, state: 'partial', nodeResults: [], rootResults: [] } });
    receipt.result.status = 'partial';
    const pruneProfileStream = vi.fn().mockResolvedValueOnce({ kind: 'receipt', receipt })
      .mockResolvedValueOnce({ kind: 'streamDisconnected' });
    const api = await open([{ ...base, active: true, status: 'invalid', blockingIssueCount: 1, prunableIssueCount: 1 }],
      { previewPruneProfile: async () => okReceipt('config.profile.prune', data), pruneProfileStream });
    fireEvent.click(screen.getByRole('button', { name: '一键清理失效项' }));
    const modal = within(await screen.findByRole('dialog'));
    fireEvent.click(await modal.findByRole('button', { name: '确认清理' }));
    fireEvent.click(await modal.findByRole('button', { name: '重试生效' }));
    expect(pruneProfileStream.mock.calls[1][1]).toEqual({ context: 'user', yes: true, applyOnly: true });
    fireEvent.click(await modal.findByRole('button', { name: '刷新核对状态' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(api.applyProfileStream).not.toHaveBeenCalled();
    expect(pruneProfileStream).toHaveBeenCalledTimes(2);
    expect(api.listProfiles).toHaveBeenCalledTimes(2);
  });

  it('does not offer a write for an empty prune preview', async () => {
    const pruneProfileStream = vi.fn();
    await open([obsolete], { previewPruneProfile: async () => okReceipt('config.profile.prune',
      { ...preview, removedIssues: [], confirmation: null }), pruneProfileStream });
    fireEvent.click(screen.getByRole('button', { name: '一键清理失效项' }));
    const modal = within(await screen.findByRole('dialog'));
    expect(await modal.findByText('没有可清理的失效项。')).toBeTruthy();
    expect(modal.queryByRole('button', { name: '确认清理' })).toBeNull();
    expect(pruneProfileStream).not.toHaveBeenCalled();
  });

  it('offers safe recovery when the file became unreadable between list and edit', async () => {
    const api = await open([base], { getProfile: async () => okReceipt<ConfigProfileShowData>('config.profile.show', {
      ...base, name: 'work', status: 'invalid', canEdit: false, safeRegularFile: true, canRebuildFromCurrent: false, pluginCount: 0,
      invalidCode: 'profileVersionUnsupported', issues: [], redactedFields: [], diffs: [],
    }) });
    fireEvent.click(screen.getByRole('button', { name: '编辑方案' }));
    expect(await screen.findByText('不支持此文件版本')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /重建/ })).toBeNull();
    expect(screen.getByRole('button', { name: '删除' }).matches(':disabled')).toBe(false);
    expect(screen.queryByRole('button', { name: '编辑方案' })).toBeNull();
    expect(api.updateProfile).not.toHaveBeenCalled();
  });

  it('shows a source-only profile without a diagnostic code and lets the user remove it offline', async () => {
    const summary: ConfigProfileSummaryDto = { ...base, status: 'invalid', blockingIssueCount: 1 };
    const getPluginConfig = vi.fn();
    const api = await open([summary], { getPluginConfig, getProfile: async () => okReceipt<ConfigProfileShowData>('config.profile.show', {
      ...summary, issues: [{ kind: 'sourceMissing', sourceId: 'offline', pluginId: 'offline/tool', severity: 'blocking', prunable: false }],
      document: { schemaVersion: 2, id: 'work', name: 'Work', plugins: {
        'offline/tool': { binding: { kind: 'source', sourceIdentity: 'git:offline' }, common: { set: { option: '[redacted]' } } },
      } }, redactedFields: [{ pluginId: 'offline/tool', layer: 'common', fieldKey: 'option' }],
    }) });
    fireEvent.click(screen.getByRole('button', { name: '查看恢复方法' }));
    expect(await screen.findByText(/offline\/tool · offline/)).toBeTruthy();
    expect(screen.getByRole('button', { name: '更新此方案' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '编辑方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '从方案移出' }));
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]);
    await waitFor(() => expect(api.editProfile).toHaveBeenCalledWith('work',
      expect.objectContaining({ document: expect.objectContaining({ plugins: {} }) })));
    expect(getPluginConfig).not.toHaveBeenCalled();
  });

  it('removes obsolete plugin and Agent entries together and keeps other settings without probing retired plugins', async () => {
    const summary: ConfigProfileSummaryDto = { ...base, pluginCount: 2, obsoleteCount: 3, prunableIssueCount: 3 };
    const api = await open([summary], { getProfile: async () => okReceipt<ConfigProfileShowData>('config.profile.show', {
      ...summary, issues: [
        { ...old, kind: 'platformOnlyInCommon' },
        { ...disabled, kind: 'unknownLayer', severity: 'obsolete', prunable: true },
        { ...gone, kind: 'pluginNotConfigurable', severity: 'obsolete' },
      ],
      document: { schemaVersion: 2, id: 'work', name: 'Work', plugins: {
        'official/gone': { binding, common: { set: { old: '[redacted]' } } },
        [pluginId]: { binding, common: { set: { oldKey: '[redacted]', routingMode: 'balanced' } },
          platforms: { pi: { set: { legacy: '[redacted]' } } } },
      } },
      redactedFields: [{ pluginId: 'official/gone', layer: 'common', fieldKey: 'old' },
        { pluginId, layer: 'common', fieldKey: 'oldKey' }, { pluginId, layer: 'pi', fieldKey: 'legacy' }],
    }) });
    fireEvent.click(screen.getByRole('button', { name: '编辑方案' }));
    expect(await screen.findByRole('button', { name: '从方案移出' })).toBeTruthy();
    expect(api.getPluginConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '一键清除过时项' }));
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]);
    await waitFor(() => expect(api.editProfile).toHaveBeenCalledWith('work', { context: 'user', document: {
      schemaVersion: 2, id: 'work', name: 'Work', plugins: { [pluginId]: { binding, common: { set: { routingMode: 'balanced' } } } },
    } }));
  });

  it('keeps the remaining source warning visible and refuses to confirm an incomplete preview', async () => {
    const previewPruneProfile = vi.fn().mockResolvedValueOnce(okReceipt('config.profile.prune',
      { ...preview, remainingBlockingIssues: [{ ...gone, kind: 'sourceMissing', prunable: false }] }))
      .mockResolvedValueOnce(okReceipt('config.profile.prune', {}));
    await open([{ ...obsolete, status: 'invalid', blockingIssueCount: 1 }], { previewPruneProfile });
    const trigger = screen.getByRole('button', { name: '一键清理失效项' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/清理后仍需恢复/)).toBeTruthy();
    expect(within(dialog).getByText(/official\/gone/)).toBeTruthy();
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    const second = within(await screen.findByRole('dialog'));
    expect(await second.findByRole('alert')).toBeTruthy();
    expect(second.queryByRole('button', { name: '确认清理' })).toBeNull();
  });

  it('allows deleting existing unknown and sensitive keys in profile JSON mode while blocking edits or new unknown keys', async () => {
    const summary: ConfigProfileSummaryDto = { ...base, status: 'invalid', obsoleteCount: 1, blockingIssueCount: 1, prunableIssueCount: 2 };
    const api = await open([summary], { getProfile: async () => okReceipt<ConfigProfileShowData>('config.profile.show', {
      ...summary,
      issues: [
        old,
        { pluginId, layer: 'common', fieldKey: 'apiSecret', kind: 'sensitiveField', severity: 'blocking', prunable: true },
      ],
      document: { schemaVersion: 2, id: 'work', name: 'Work', plugins: {
        [pluginId]: { binding, common: { set: { oldKey: '[redacted]', apiSecret: '[redacted]', routingMode: 'balanced' } } },
      } },
      redactedFields: [
        { pluginId, layer: 'common', fieldKey: 'oldKey' },
        { pluginId, layer: 'common', fieldKey: 'apiSecret' },
      ],
    }) });
    fireEvent.click(screen.getByRole('button', { name: '编辑方案' }));
    await screen.findByRole('group', { name: '路由策略' });
    fireEvent.click(screen.getByRole('button', { name: 'JSON' }));
    const input = screen.getByLabelText('编辑 JSON') as HTMLTextAreaElement;
    expect(JSON.parse(input.value)).toEqual({ oldKey: '[redacted]', apiSecret: '[redacted]', routingMode: 'balanced' });
    // Editing existing bad keys or introducing new unknown keys must stay blocked
    for (const bad of [
      { oldKey: 'new-value', apiSecret: '[redacted]', routingMode: 'balanced' },
      { oldKey: '[redacted]', apiSecret: 'secret-value', routingMode: 'balanced' },
      { oldKey: '[redacted]', apiSecret: '[redacted]', routingMode: 'balanced', brandNew: null },
    ]) {
      fireEvent.change(input, { target: { value: JSON.stringify(bad) } });
      expect(screen.getByText('请检查字段名称和适用的生效范围。')).toBeTruthy();
      expect(screen.getAllByRole('button', { name: '保存方案修改' }).every(b => b.matches(':disabled'))).toBe(true);
    }
    fireEvent.click(screen.getByRole('button', { name: '还原为上次有效内容' }));
    // Deleting oldKey and setting apiSecret to null resolves both issues cleanly
    fireEvent.change(input, { target: { value: JSON.stringify({ apiSecret: null, routingMode: 'balanced' }) } });
    expect(screen.queryByText('请检查字段名称和适用的生效范围。')).toBeNull();
    // Re-adding [redacted] in profile mode must still be rejected (never writes literal mask into profile)
    fireEvent.change(input, { target: { value: JSON.stringify({ oldKey: '[redacted]', routingMode: 'balanced' }) } });
    expect(screen.getByText('请检查字段名称和适用的生效范围。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '还原为上次有效内容' }));
    expect(JSON.parse(input.value)).toEqual({ routingMode: 'balanced' });
    fireEvent.click(screen.getAllByRole('button', { name: '保存方案修改' })[0]);
    await waitFor(() => expect(api.editProfile).toHaveBeenCalledWith('work', { context: 'user', document: {
      schemaVersion: 2, id: 'work', name: 'Work', plugins: { [pluginId]: { binding, common: { set: { routingMode: 'balanced' } } } },
    } }));
  });

  it('renders each editable field description exactly once across all 6 editable field types in ProfileEditor while preserving placeholders, nested sets, and live ConfigWorkspace', async () => {
    const richSchema = {
      fields: {
        scalarField: { type: 'string', title: '标量项', description: 'UNIQUE_DESC_SCALAR' },
        setField: {
          type: 'set', title: '集合选项', description: 'UNIQUE_DESC_SET',
          items: { type: 'string', choices: { allowCustom: true, presets: [{ id: 'a', title: '选项A', value: 'a' }] } },
        },
        scalarArrayField: {
          type: 'array', title: '标量数组', description: 'UNIQUE_DESC_SCALAR_ARRAY',
          items: { type: 'string' },
        },
        kvField: {
          type: 'object', title: '键值映射', description: 'UNIQUE_DESC_KV',
          additionalProperties: { type: 'string' },
        },
        unconfiguredObj: {
          type: 'object', title: '未配置对象', description: 'UNIQUE_DESC_OBJ_EMPTY',
          properties: {
            mode: { type: 'string', title: '模式' },
            nestedSet: {
              type: 'set', title: '嵌套集合', description: 'UNIQUE_DESC_NESTED_SET',
              items: { type: 'string', choices: { allowCustom: true, presets: [{ id: 'n1', title: 'N1', value: 'n1' }] } },
            },
          },
        },
        configuredObj: {
          type: 'object', title: '已配置对象', description: 'UNIQUE_DESC_OBJ_CONFIGURED',
          properties: {
            mode: { type: 'string', title: '模式' },
            nestedSet: {
              type: 'set', title: '嵌套集合', description: 'UNIQUE_DESC_NESTED_SET_CFG',
              items: { type: 'string', choices: { allowCustom: true, presets: [{ id: 'n2', title: 'N2', value: 'n2' }] } },
            },
          },
        },
        objectArrayField: {
          type: 'array', title: '对象数组', description: 'UNIQUE_DESC_OBJ_ARRAY',
          items: {
            type: 'object',
            properties: { name: { type: 'string', title: '名称', description: 'UNIQUE_DESC_ITEM_NAME' } },
          },
        },
        secretField: { type: 'string', title: '敏感密钥', description: 'UNIQUE_DESC_SENSITIVE', sensitive: true },
        platformOnlyField: { type: 'string', title: '平台专属', description: 'UNIQUE_DESC_PLATFORM_ONLY', platformOnly: true },
      },
      presentation: {
        sections: [
          { id: 'general', title: '常规', fields: ['scalarField', 'setField', 'scalarArrayField', 'kvField', 'secretField', 'platformOnlyField'] },
          { id: 'emptyObj', title: '未配置对象区', fields: ['unconfiguredObj'] },
          { id: 'cfgObj', title: '已配置对象区', fields: ['configuredObj'] },
          { id: 'objArr', title: '对象数组区', fields: ['objectArrayField'] },
        ],
      },
    };
    const summary: ConfigProfileSummaryDto = { ...base, status: 'matched' };
    const doc: ConfigProfileDocumentDto = {
      schemaVersion: 2, id: 'work', name: 'Work',
      plugins: {
        [pluginId]: {
          binding,
          common: {
            set: {
              scalarField: 'v1',
              setField: ['a'],
              scalarArrayField: ['x'],
              kvField: { K: 'V' },
              configuredObj: { nestedSet: ['n2'] },
              objectArrayField: [{ name: 'row1' }],
              unknownLegacyKey: '[redacted]',
            },
          },
        },
      },
    };
    const getPluginConfig = vi.fn(async () => ({
      schema: okReceipt('plugin.config.schema', { ...richSchema, configurableLayers: ['common', 'codex'] }),
      get: okReceipt('plugin.config.get', {
        configurableLayers: ['common', 'codex'],
        fields: Object.keys(richSchema.fields).map((key) => ({
          key,
          valueState: key === 'unconfiguredObj' ? 'unset' : 'configured',
          effectiveValue: key === 'configuredObj' ? { nestedSet: ['n2'] }
            : key === 'objectArrayField' ? [{ name: 'row1' }]
            : key === 'setField' ? ['a']
            : key === 'scalarArrayField' ? ['x']
            : key === 'kvField' ? { K: 'V' }
            : key === 'secretField' ? '[redacted]' : 'v1',
          sourceLayer: 'common',
        })),
      }),
    }));

    const api = await open([summary], {
      getPluginConfig,
      getProfile: async () => okReceipt<ConfigProfileShowData>('config.profile.show', {
        ...summary, document: doc, issues: [], diffs: [],
        redactedFields: [{ pluginId, layer: 'common', fieldKey: 'unknownLegacyKey' }],
      }),
      getProfileConfigView: async () => okReceipt('plugin.config.get', {
        fields: Object.keys(richSchema.fields).map((key) => ({
          key, valueState: key === 'unconfiguredObj' ? 'unset' : 'configured',
          effectiveValue: key === 'secretField' ? '[redacted]' : undefined, sourceLayer: 'common',
        })),
      }),
    });

    fireEvent.click(screen.getByRole('button', { name: '编辑方案' }));
    await screen.findByText('UNIQUE_DESC_SCALAR');

    // General tab: scalar, set, scalarArray, kv MUST each appear exactly ONCE; sensitive, platformOnly & unknown placeholders preserved
    expect(screen.getAllByText('UNIQUE_DESC_SCALAR')).toHaveLength(1);
    expect(screen.getAllByText('UNIQUE_DESC_SET')).toHaveLength(1);
    expect(screen.getAllByText('UNIQUE_DESC_SCALAR_ARRAY')).toHaveLength(1);
    expect(screen.getAllByText('UNIQUE_DESC_KV')).toHaveLength(1);
    expect(screen.getByText(/敏感密钥/)).toBeTruthy();
    expect(screen.getByText(/平台专属/)).toBeTruthy();
    expect(screen.getByText('unknownLegacyKey')).toBeTruthy();

    // Unconfigured collection object tab: description appears strictly ONCE
    fireEvent.click(screen.getByRole('tab', { name: /未配置对象/ }));
    expect(screen.getAllByText('UNIQUE_DESC_OBJ_EMPTY')).toHaveLength(1);

    // Configured collection object tab: top-level description ONCE + nested SetFieldControl description ONCE!
    fireEvent.click(screen.getByRole('tab', { name: /已配置对象/ }));
    expect(screen.getAllByText('UNIQUE_DESC_OBJ_CONFIGURED')).toHaveLength(1);
    expect(screen.getAllByText('UNIQUE_DESC_NESTED_SET_CFG')).toHaveLength(1);

    // Object array collection tab: description appears strictly ONCE
    fireEvent.click(screen.getByRole('tab', { name: /对象数组/ }));
    expect(screen.getAllByText('UNIQUE_DESC_OBJ_ARRAY')).toHaveLength(1);

    // Also verify live ConfigWorkspace still renders each field description strictly once
    cleanup();
    const { ConfigWorkspace } = await import('../src/features/config/ConfigWorkspace.tsx');
    render(
      <ConfigWorkspace
        pluginId={pluginId} sourceId="official" pluginName="agent-subagent" pluginKind="host"
        pluginDisplayName="子代理调度" apiClient={api} locale="zh-CN" activeContext="user"
        targets={[{ id: 'codex', selected: true, availability: 'available' }]}
        onBack={vi.fn()} onSaved={vi.fn()} onRefreshPlugins={vi.fn(async () => {})}
      />,
    );
    await screen.findByText('UNIQUE_DESC_SCALAR');
    expect(screen.getAllByText('UNIQUE_DESC_SCALAR')).toHaveLength(1);
    expect(screen.getAllByText('UNIQUE_DESC_SET')).toHaveLength(1);
    expect(screen.getAllByText('UNIQUE_DESC_SCALAR_ARRAY')).toHaveLength(1);
    expect(screen.getAllByText('UNIQUE_DESC_KV')).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: /未配置对象/ }));
    expect(screen.getAllByText('UNIQUE_DESC_OBJ_EMPTY')).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: /已配置对象/ }));
    expect(screen.getAllByText('UNIQUE_DESC_OBJ_CONFIGURED')).toHaveLength(1);
    expect(screen.getAllByText('UNIQUE_DESC_NESTED_SET_CFG')).toHaveLength(1);
    fireEvent.click(screen.getByRole('tab', { name: /对象数组/ }));
    expect(screen.getAllByText('UNIQUE_DESC_OBJ_ARRAY')).toHaveLength(1);
  });
});
