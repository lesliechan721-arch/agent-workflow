import { cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { App } from '../src/App.tsx';
import { PROFILE_MESSAGES } from '../src/features/profiles/profileMessages.ts';
import type {
  CliReceipt,
  ConfigProfileApplyData,
  ConfigProfileApplyProgressEventDto,
  ConfigProfileApplyStreamFrame,
  ConfigProfileDocumentDto,
  ConfigProfileFieldDiffDto,
  ConfigProfileListData,
  ConfigProfileShowData,
  ConfigProfileSummaryDto,
} from '../src/types.ts';

const FORBIDDEN_GLOSSARY_PATTERNS = [
  /\bConfig v5\b/i,
  /\bConfig Store v6\b/i,
  /\bplatformOnly\b/,
  /\bsubagentCommands\b/,
  /\bcommon\b/,
  /\bscope\b/i,
  /\bActive\b/,
  /插件目录/,
];

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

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

function makeNdjsonResponse(frames: ConfigProfileApplyStreamFrame[], closeEarly = false): Response {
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

function createBaseMockApiClient(overrides: Partial<Record<keyof ApiClient, unknown>> = {}) {
  const summaries: ConfigProfileSummaryDto[] = [
    {
      id: 'full-power',
      name: '全量主力方案',
      description: '启用全部执行器与高配路由',
      status: 'matched',
      diffCount: 0,
    },
    {
      id: 'no-codex',
      name: '省额降级方案',
      description: '移除 Codex 并收窄下游候选池',
      status: 'drifted',
      diffCount: 6,
    },
    {
      id: 'broken-source',
      name: '失效来源方案',
      description: '来源已被重绑',
      status: 'invalid',
      diffCount: 0,
      code: 'profileSourceIdentityMismatch',
      message: '插件源 official 的来源身份与方案记录不一致',
    },
  ];

  const baseDoc: ConfigProfileDocumentDto = {
    schemaVersion: 1,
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
          provider: 'executors',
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
        lastActiveContext: 'user' as const,
      },
      projects: [],
      activeContext: 'user' as const,
      cli: { version: '0.1.0', capabilities: [] },
    })),
    patchUiState: vi.fn(async (patch: { locale?: 'zh-CN' | 'en' }) => ({
      uiState: {
        schemaVersion: 1 as const,
        locale: patch.locale ?? 'zh-CN',
        onboardingDismissed: true,
        recentProjects: [],
        lastActiveContext: 'user' as const,
      },
      projects: [],
      activeContext: 'user' as const,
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
          schema: okReceipt('plugin.config.schema', subagentSchema),
          get: okReceipt('plugin.config.get', {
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
        schema: okReceipt('plugin.config.schema', devWorkflowSchema),
        get: okReceipt('plugin.config.get', {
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
    listProfiles: vi.fn(async () => okReceipt<ConfigProfileListData>('config.profile.list', { profiles: summaries })),
    getProfile: vi.fn(async (id: string) => {
      const summary = summaries.find((s) => s.id === id) ?? summaries[1]!;
      return okReceipt<ConfigProfileShowData>('config.profile.show', {
        ...summary,
        document: id === 'no-codex' ? baseDoc : { ...baseDoc, id: summary.id, name: summary.name },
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
    executeLifecycle: vi.fn(async () => okReceipt('plugin.sync', { nodeResults: [], rootResults: [] })),
    syncCommandPackage: vi.fn(async () => okReceipt('command.package.sync', { packages: [] })),
    patchPluginConfig: vi.fn(async () => okReceipt('plugin.config.patch', {})),
    ...overrides,
  };

  return mocks as unknown as ApiClient & typeof mocks;
}

describe('Config Profiles view, switch modal, capture modal, offline 3-state editor, and i18n', () => {
  afterEach(() => cleanup());

  it('enforces bilingual dictionary parity, zero emojis, and zero forbidden glossary terms in PROFILE_MESSAGES', () => {
    const zhKeys = Object.keys(PROFILE_MESSAGES['zh-CN']).sort();
    const enKeys = Object.keys(PROFILE_MESSAGES.en).sort();
    expect(enKeys).toEqual(zhKeys);

    for (const locale of ['zh-CN', 'en'] as const) {
      for (const [key, value] of Object.entries(PROFILE_MESSAGES[locale])) {
        expect(value.trim().length, `${locale}.${key} empty`).toBeGreaterThan(0);
        expect(EMOJI_RE.test(value), `emoji in ${locale}.${key}`).toBe(false);
        for (const pattern of FORBIDDEN_GLOSSARY_PATTERNS) {
          expect(pattern.test(value), `forbidden glossary term ${pattern} in ${locale}.${key}: ${value}`).toBe(false);
        }
      }
    }
  });

  it('parses NDJSON progress frames and detects premature stream disconnect in createApiClient().applyProfileStream', async () => {
    const progressEvents: ConfigProfileApplyProgressEventDto[] = [];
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
          { event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-1', stage: 'writing', state: 'running' },
          { event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-1', stage: 'target', target: 'codex', state: 'running' },
          { event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-1', stage: 'target', target: 'codex', state: 'completed' },
          { event: 'result', receipt: terminalReceipt },
        ]),
      )
      .mockResolvedValueOnce(
        makeNdjsonResponse(
          [
            { event: 'progress', protocol: 'aw.progress.v1', operationId: 'op-2', stage: 'writing', state: 'running' },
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
    expect(progressEvents[1]).toMatchObject({ stage: 'target', target: 'codex', state: 'running' });

    const disconnectedOutcome = await client.applyProfileStream('no-codex', { context: 'user', yes: true });
    expect(disconnectedOutcome.kind).toBe('streamDisconnected');
  });

  it('renders primary nav, 3 row actions, inline real-time diffs with all 5 unset fallback projections, Update from current, and live zh-CN/en switch', async () => {
    const apiClient = createBaseMockApiClient();
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    const navBtn = await screen.findByRole('button', { name: '配置方案' });
    fireEvent.click(navBtn);

    expect(await screen.findByRole('heading', { name: '配置方案' })).toBeTruthy();
    expect(await screen.findByText('全量主力方案')).toBeTruthy();
    expect(screen.getByText('省额降级方案')).toBeTruthy();
    expect(screen.getByText('失效来源方案')).toBeTruthy();
    expect(screen.getByText(/来源身份与方案记录不一致/)).toBeTruthy();

    // Verify collapsed row has 3 actions (Switch/Current match, Edit, Delete) and zero overflow menu
    const matchedRow = screen.getByText('全量主力方案').closest('li')!;
    const matchedSwitchBtn = within(matchedRow).getByRole('button', { name: '当前匹配' }) as HTMLButtonElement;
    expect(matchedSwitchBtn.disabled).toBe(true);
    expect(within(matchedRow).getByRole('button', { name: '编辑配置' })).toBeTruthy();
    expect(within(matchedRow).getByRole('button', { name: '删除' })).toBeTruthy();
    expect(within(matchedRow).queryByText('···')).toBeNull();

    // Expand drifted profile row inline
    fireEvent.click(screen.getByRole('button', { name: /省额降级方案/ }));

    // Verify Update from current concise button copy (spec §5.4 #1)
    const updateBtn = await screen.findByRole('button', { name: '用当前配置更新' });
    expect(screen.queryByRole('button', { name: '用当前配置更新此方案' })).toBeNull();

    // Verify all 5 unset real fallback projections (spec §4 #4 & §5.4 #2) and ZERO blanket "恢复默认"
    expect(screen.getAllByText(/清除此层设置/).length).toBeGreaterThanOrEqual(5);
    expect(screen.getByText(/沿用通用设置/)).toBeTruthy();
    expect(screen.getByText(/使用默认值/)).toBeTruthy();
    expect(screen.getByText(/未设置/)).toBeTruthy();
    expect(screen.getByText(/引用的执行器 codex 已不存在/)).toBeTruthy();
    expect(screen.getByText(/默认值指向已删除执行器/)).toBeTruthy();
    expect(screen.queryByText(/清空（恢复默认）/)).toBeNull();

    // Verify unchanged items are folded
    expect(screen.getByText(/其余 1 项/)).toBeTruthy();

    // Confirm "用当前配置更新" calls overwrite + reuseExistingScope
    fireEvent.click(updateBtn);
    const confirmUpdateBtn = await screen.findByRole('button', { name: '确认更新' });
    fireEvent.click(confirmUpdateBtn);
    await waitFor(() => {
      expect(apiClient.saveProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'no-codex',
          overwrite: true,
          reuseExistingScope: true,
          context: 'user',
        }),
      );
    });

    // Live switch to English
    fireEvent.click(screen.getByRole('button', { name: '切换为英文' }));
    expect(await screen.findByRole('heading', { name: 'Config profiles' })).toBeTruthy();
    expect(await screen.findByRole('button', { name: 'Update from current' })).toBeTruthy();
    expect(screen.getAllByText(/Clear this layer/).length).toBeGreaterThanOrEqual(5);
  });

  it('handles switch modal previewTargets/previewCommandPackages, live NDJSON progress, partial retry, half-write distinction, and stream disconnect', async () => {
    let resolveApply!: (value: unknown) => void;
    let capturedOnProgress: ((ev: ConfigProfileApplyProgressEventDto) => void) | undefined;

    const applyProfileStream = vi
      .fn()
      // Call 1: partial apply (configWrite succeeded, claude failed)
      .mockImplementationOnce(
        async (
          _id: string,
          _body: unknown,
          handlers?: { onProgress?: (ev: ConfigProfileApplyProgressEventDto) => void },
        ) => {
          capturedOnProgress = handlers?.onProgress;
          return new Promise((resolve) => {
            resolveApply = resolve;
          });
        },
      )
      // Call 2: retry applyOnly -> succeeds
      .mockResolvedValueOnce({
        kind: 'receipt',
        receipt: okReceipt<ConfigProfileApplyData>('config.profile.apply', {
          operationId: 'op-retry-1',
          profileId: 'no-codex',
          mode: 'apply-only',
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
      })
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

    const apiClient = createBaseMockApiClient({ applyProfileStream });
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换' }));

    // Preview loads real targets & command packages, does NOT repeat field diffs
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('Codex')).toBeTruthy();
    expect(within(dialog).getByText('Claude Code')).toBeTruthy();
    expect(within(dialog).getByText(/official\/subagent-cmd/)).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '仅保存配置' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: '确认切换并生效' })).toBeTruthy();

    // Start apply and emit intermediate NDJSON progress
    fireEvent.click(within(dialog).getByRole('button', { name: '确认切换并生效' }));
    await waitFor(() => expect(capturedOnProgress).toBeDefined());

    capturedOnProgress!({
      event: 'progress',
      protocol: 'aw.progress.v1',
      operationId: 'op-1',
      stage: 'target',
      target: 'codex',
      state: 'running',
    });
    expect(await within(dialog).findByText(/同步中/)).toBeTruthy();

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
    const retryBtn = within(dialog).getByRole('button', { name: '重试生效' });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(applyProfileStream).toHaveBeenNthCalledWith(
        2,
        'no-codex',
        expect.objectContaining({ applyOnly: true, yes: true }),
        expect.anything(),
      );
    });
    expect(await within(dialog).findByText('已切换并全部生效')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));

    // Reopen for Half-write interrupted test
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换' }));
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
    expect(within(dialog2).getByRole('button', { name: '刷新核对' })).toBeTruthy();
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

    const apiClient = createBaseMockApiClient({ previewApplyProfile });
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '切换' }));

    const dialog = await screen.findByRole('dialog');
    const upgradeBtn = await within(dialog).findByRole('button', { name: '升级并同步后再切换' });
    fireEvent.click(upgradeBtn);

    await waitFor(() => {
      expect(apiClient.executeLifecycle).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'sync',
          plugins: ['official/dev-workflow'],
          refresh: true,
          yes: true,
        }),
      );
      expect(apiClient.syncCommandPackage).toHaveBeenCalledWith(
        'official',
        'standalone-cmd',
        expect.objectContaining({ yes: true }),
      );
      expect(previewApplyProfile).toHaveBeenCalledTimes(2);
    });

    // Returns to confirmed ready state automatically
    expect(await within(dialog).findByRole('button', { name: '确认切换并生效' })).toBeTruthy();
  });

  it('supports Capture modal with default stored active layers, grayed sensitive fields, and advanced per-field narrowing', async () => {
    const apiClient = createBaseMockApiClient();
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '保存当前为方案' }));

    const dialog = await screen.findByRole('dialog');
    // Sensitive credential is shown as automatically excluded
    expect(await within(dialog).findByText(/API 密钥/)).toBeTruthy();
    expect(within(dialog).getByText(/敏感凭据已自动排除/)).toBeTruthy();

    fireEvent.change(within(dialog).getByLabelText('方案名称'), { target: { value: '日常省额' } });
    fireEvent.change(within(dialog).getByLabelText('方案标识'), { target: { value: 'daily-save' } });

    // Submit capture spec
    fireEvent.click(within(dialog).getByRole('button', { name: /保存方案/ }));
    await waitFor(() => {
      expect(apiClient.saveProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          spec: expect.objectContaining({
            id: 'daily-save',
            name: '日常省额',
            selections: expect.arrayContaining([
              expect.objectContaining({ pluginId: 'official/agent-subagent' }),
            ]),
          }),
        }),
      );
    });
  });

  it('supports offline multi-plugin 3-state editor with draft-injected suggestions, joint validation, save isolation, and dirty leave guard', async () => {
    const apiClient = createBaseMockApiClient();
    render(<App apiClient={apiClient} initialToken="tok-123" />);

    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    const driftedRow = (await screen.findByText('省额降级方案')).closest('li')!;
    fireEvent.click(within(driftedRow).getByRole('button', { name: '编辑配置' }));

    // Offline isolation banner
    expect(await screen.findByText(/离线编辑模式/)).toBeTruthy();
    // Sensitive field is locked/excluded (no password input)
    expect(await screen.findByText(/API 密钥/)).toBeTruthy();
    expect(screen.getAllByText(/敏感凭据始终自动排除/).length).toBeGreaterThanOrEqual(1);

    // Edit provider plugin field (routingMode -> balanced) using shared ConfigWorkspace segmented control
    const routingGroup = await screen.findByRole('group', { name: '路由策略' });
    fireEvent.click(within(routingGroup).getByRole('button', { name: '平衡' }));

    // Switch to consumer plugin (dev-workflow) in left rail without saving
    fireEvent.click(screen.getByRole('button', { name: '开发工作流 · 通用设置' }));
    expect(await screen.findByLabelText('审查执行器')).toBeTruthy();

    // Open dynamic suggestions modal -> verify unsaved cross-plugin draft is passed!
    fireEvent.click(screen.getByRole('button', { name: '可用执行器推荐' }));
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
    fireEvent.click(screen.getByRole('button', { name: /Balanced Runner/ }));

    // Test 3-state switching (set -> unset -> excluded -> set)
    fireEvent.click(screen.getByRole('button', { name: '清除此层设置' }));
    expect(screen.getByText(/切换此方案时将清除此层设置/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '不纳入' }));
    expect(screen.getByText(/不纳入此方案/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '配置值' }));

    // Switch back to agent-subagent and verify unsaved edit persisted
    fireEvent.click(screen.getByRole('button', { name: '子代理调度 · 通用设置' }));
    const routingGroupAgain = await screen.findByRole('group', { name: '路由策略' });
    expect(within(routingGroupAgain).getByRole('button', { name: '平衡' }).getAttribute('aria-pressed')).toBe('true');

    // Attempt to leave via Sidebar nav -> dirty guard dialog intercepts!
    fireEvent.click(screen.getByRole('button', { name: '探索' }));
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
    fireEvent.click(within(driftedRow).getByRole('button', { name: '编辑配置' }));

    const routingGroup = await screen.findByRole('group', { name: '路由策略' });
    fireEvent.click(within(routingGroup).getByRole('button', { name: '平衡' }));

    expect(await screen.findByText('跨插件联合校验未通过')).toBeTruthy();
    expect(screen.getByText('开发工作流引用的执行器已被移除')).toBeTruthy();

    // Save button is disabled while validation errors exist
    const saveButtons = screen.getAllByRole('button', { name: '保存方案修改' }) as HTMLButtonElement[];
    expect(saveButtons.every((b) => b.disabled)).toBe(true);

    // Jump to conflicting layer works
    fireEvent.click(screen.getByRole('button', { name: '定位修改' }));
    expect(await screen.findByLabelText('审查执行器')).toBeTruthy();
  });

  it('captures configured dependency/non-root plugins and their excluded sensitive fields while leaving unconfigured plugins unchecked', async () => {
    const provSchema = {
      fields: {
        mode: { type: 'string', title: '执行模式', default: 'fast' },
        secretToken: { type: 'string', title: '访问密钥', sensitive: true },
      },
    };
    const consSchema = {
      fields: {
        preferredExecutor: { type: 'string', title: '首选执行器', default: 'alpha' },
      },
    };
    const unusedSchema = {
      fields: {
        unusedOpt: { type: 'string', title: '未启用项', default: 'off' },
        unusedSecret: { type: 'string', title: '未启用密钥', sensitive: true },
      },
    };

    const apiClient = createBaseMockApiClient({
      getTargets: vi.fn(async () =>
        okReceipt('target.list', {
          availability: [
            { id: 'generic' as const, selected: true, availability: 'available' as const },
            { id: 'opencode' as const, selected: true, availability: 'available' as const },
          ],
        }),
      ),
      getPlugins: vi.fn(async () => ({
        list: okReceipt('plugin.list', {
          items: [
            {
              pluginId: 'ui-local/cons',
              sourceId: 'ui-local',
              name: 'cons',
              kind: 'host' as const,
              version: '0.1.0',
              displayName: '路由消费插件',
            },
            {
              pluginId: 'ui-local/prov',
              sourceId: 'ui-local',
              name: 'prov',
              kind: 'host' as const,
              version: '0.1.0',
              displayName: '核心提供方',
            },
            {
              pluginId: 'ui-local/unused',
              sourceId: 'ui-local',
              name: 'unused',
              kind: 'host' as const,
              version: '0.1.0',
              displayName: '未配置插件',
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
                // Only `cons` is a direct root; `prov` is installed transitively as a dependency (`installedInActiveScope: false`)
                roots: ['ui-local/cons'],
              },
            ],
          },
          inventory: [
            {
              pluginId: 'ui-local/cons',
              sourceId: 'ui-local',
              sourceState: 'ready',
              blockerCodes: [],
              targetResults: [
                { pluginId: 'ui-local/cons', requirementScope: 'user' as const, target: 'generic' as const, summary: 'ready' as const, blockerCodes: [] },
              ],
            },
          ],
        }),
      })),
      getPluginConfig: vi.fn(async (_sourceId: string, pluginName: string, _ctx: unknown, _locale: string, platform?: string) => {
        if (pluginName === 'prov') {
          const isCommon = !platform;
          const isGeneric = platform === 'generic';
          return {
            schema: okReceipt('plugin.config.schema', provSchema),
            get: okReceipt('plugin.config.get', {
              fields: [
                {
                  key: 'mode',
                  valueState: isCommon || isGeneric ? 'configured' : 'default',
                  effectiveValue: isGeneric ? 'fast' : 'turbo',
                  sourceLayer: isGeneric ? 'platform' : 'common',
                  storedSourceLayer: isCommon ? 'common' : isGeneric ? 'platform' : undefined,
                  storedValue: isCommon ? 'turbo' : isGeneric ? 'fast' : undefined,
                },
                {
                  key: 'secretToken',
                  valueState: 'configured',
                  effectiveValue: '[redacted]',
                  sourceLayer: 'common',
                  storedSourceLayer: isCommon ? 'common' : undefined,
                },
              ],
            }),
          };
        }
        if (pluginName === 'cons') {
          const isGeneric = platform === 'generic';
          return {
            schema: okReceipt('plugin.config.schema', consSchema),
            get: okReceipt('plugin.config.get', {
              fields: [
                {
                  key: 'preferredExecutor',
                  valueState: isGeneric ? 'configured' : 'default',
                  effectiveValue: isGeneric ? 'alpha' : 'alpha',
                  sourceLayer: isGeneric ? 'platform' : 'default',
                  storedSourceLayer: isGeneric ? 'platform' : undefined,
                  storedValue: isGeneric ? 'alpha' : undefined,
                },
              ],
            }),
          };
        }
        return {
          schema: okReceipt('plugin.config.schema', unusedSchema),
          get: okReceipt('plugin.config.get', {
            fields: [
              {
                key: 'unusedOpt',
                valueState: 'default',
                effectiveValue: 'off',
                sourceLayer: 'default',
              },
              {
                key: 'unusedSecret',
                valueState: 'missing',
                effectiveValue: null,
                sourceLayer: 'missing',
              },
            ],
          }),
        };
      }),
    });

    render(<App apiClient={apiClient} initialToken="tok-123" />);
    fireEvent.click(await screen.findByRole('button', { name: '配置方案' }));
    fireEvent.click(await screen.findByRole('button', { name: '保存当前为方案' }));

    const dialog = await screen.findByRole('dialog');
    // Non-root dependency plugin `prov` MUST appear along with its sensitive field exclusion notice
    expect(await within(dialog).findByText('核心提供方')).toBeTruthy();
    expect(within(dialog).getByText('路由消费插件')).toBeTruthy();
    expect(within(dialog).getByText(/访问密钥/)).toBeTruthy();
    expect(within(dialog).getByText(/敏感凭据已自动排除/)).toBeTruthy();
    // Unconfigured plugin's sensitive field must NOT appear while none of its layers are selected
    expect(within(dialog).queryByText(/未启用密钥/)).toBeNull();

    // Submit capture and verify both `prov` (common + generic) and `cons` (generic) are captured, and `unused` is excluded
    fireEvent.change(within(dialog).getByLabelText('方案名称'), { target: { value: '基线方案' } });
    fireEvent.change(within(dialog).getByLabelText('方案标识'), { target: { value: 'baseline' } });
    fireEvent.click(within(dialog).getByRole('button', { name: /保存方案/ }));

    await waitFor(() => {
      expect(apiClient.saveProfile).toHaveBeenCalledWith(
        expect.objectContaining({
          spec: expect.objectContaining({
            id: 'baseline',
            name: '基线方案',
            selections: [
              { pluginId: 'ui-local/cons', layers: [{ layer: 'generic' }] },
              { pluginId: 'ui-local/prov', layers: [{ layer: 'common' }, { layer: 'generic' }] },
            ],
          }),
        }),
      );
    });
  });

  it('does not duplicate profile description on expand, pluralizes English difference counts, and sets title on editor rail layers', async () => {
    const singleDiffSummary: ConfigProfileSummaryDto = {
      id: 'single-diff',
      name: 'Single Diff Profile',
      description: 'Unique profile description text',
      status: 'drifted',
      diffCount: 1,
    };
    const multiDiffSummary: ConfigProfileSummaryDto = {
      id: 'multi-diff',
      name: 'Multi Diff Profile',
      description: 'Three diffs across two groups',
      status: 'drifted',
      diffCount: 3,
    };

    const multiDoc: ConfigProfileDocumentDto = {
      schemaVersion: 1,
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
          profiles: [singleDiffSummary, multiDiffSummary],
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
    await screen.findByRole('button', { name: '用当前配置更新' });
    expect(screen.getAllByText('Unique profile description text')).toHaveLength(1);

    // Switch to English and check singular/plural + no description duplication
    fireEvent.click(screen.getByRole('button', { name: '切换为英文' }));
    await screen.findByRole('button', { name: 'Update from current' });
    expect(screen.getAllByText('Unique profile description text')).toHaveLength(1);
    expect(screen.queryByText(/\b1 differences\b/)).toBeNull();
    // Both the row summary for single-diff (diffCount: 1) and the 1-item diff group show "1 difference"
    expect(screen.getAllByText('1 difference')).toHaveLength(2);
    expect(screen.getByText('3 differences')).toBeTruthy();
    expect(screen.getByText('2 differences')).toBeTruthy();

    // Open offline editor and verify left rail layer button has full title tooltip for long layer names
    const multiRow = screen.getByText('Multi Diff Profile').closest('li')!;
    fireEvent.click(within(multiRow).getByRole('button', { name: 'Edit settings' }));
    const genericLayerBtn = await screen.findByRole('button', {
      name: 'Subagent Runner · Generic output (Skills & shared commands)',
    });
    expect(genericLayerBtn.getAttribute('title')).toBe('Generic output (Skills & shared commands)');
  });
});
