import { readFileSync } from 'node:fs';
import path from 'node:path';

import { cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../src/api/apiClient.ts';
import { ConfigWorkspace } from '../src/features/config/ConfigWorkspace.tsx';
import { InlineSuggestions, SuggestionsContext } from '../src/features/config/InlineSuggestions.tsx';
import type { ConfigPresentation, ConfigSchemaField } from '../src/features/config/configTypes.ts';
import type { TargetAvailabilityEntry } from '../src/types.ts';

const REPO_ROOT = path.resolve(process.cwd(), '../..');

function loadPluginConfig(name: string): Record<string, unknown> {
  const filePath = path.join(REPO_ROOT, 'plugins', name, '.agents-plugin', 'plugin.json');
  return (JSON.parse(readFileSync(filePath, 'utf8')) as { config: Record<string, unknown> }).config;
}

function expandRefs(
  node: unknown,
  ownConfig: Record<string, unknown>,
  allConfigs: Record<string, Record<string, unknown>>,
  currentOwner?: string,
  rootOwner?: string,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => expandRefs(item, ownConfig, allConfigs, currentOwner, rootOwner));
  }
  if (!node || typeof node !== 'object') return node;
  const rec = node as Record<string, unknown>;
  if (typeof rec.$ref === 'string') {
    const [pluginPart, pointerPart] = rec.$ref.split('#');
    const nextOwner = pluginPart || currentOwner;
    const targetConfig = pluginPart ? allConfigs[pluginPart] : ownConfig;
    const segments = pointerPart!.replace(/^\/config\//u, '').split('/');
    let resolved: unknown = targetConfig;
    for (const seg of segments) resolved = (resolved as Record<string, unknown>)[seg];
    const base = expandRefs(
      structuredClone(resolved),
      targetConfig!,
      allConfigs,
      nextOwner,
      rootOwner,
    ) as Record<string, unknown>;
    const { $ref: _omit, ...overrides } = rec;
    const expandedOverrides = expandRefs(
      overrides,
      ownConfig,
      allConfigs,
      currentOwner,
      rootOwner,
    ) as Record<string, unknown>;
    return {
      ...base,
      ...expandedOverrides,
      ...(base.suggestions && expandedOverrides.suggestions
        ? { suggestions: { ...(base.suggestions as object), ...(expandedOverrides.suggestions as object) } }
        : {}),
    };
  }
  const out = Object.fromEntries(
    Object.entries(rec).map(([k, v]) => [k, expandRefs(v, ownConfig, allConfigs, currentOwner, rootOwner)]),
  );
  if (
    currentOwner
    && rootOwner
    && currentOwner !== rootOwner
    && out.valueRef
    && typeof out.valueRef === 'object'
    && !(out.valueRef as Record<string, unknown>).plugin
  ) {
    (out.valueRef as Record<string, unknown>).plugin = currentOwner;
  }
  return out;
}

const ALL_CONFIGS = {
  'agent-subagent': loadPluginConfig('agent-subagent'),
  'agent-advisor': loadPluginConfig('agent-advisor'),
};

const SUBAGENT_COMMON_SCHEMA = expandRefs(
  ALL_CONFIGS['agent-subagent'],
  ALL_CONFIGS['agent-subagent'],
  ALL_CONFIGS,
  'agent-subagent',
  'agent-subagent',
) as {
  fields: Record<string, ConfigSchemaField>;
  presentation: ConfigPresentation;
  platforms: { antigravity: { fields: Record<string, ConfigSchemaField> } };
};

const ADVISOR_SCHEMA = expandRefs(
  ALL_CONFIGS['agent-advisor'],
  ALL_CONFIGS['agent-advisor'],
  ALL_CONFIGS,
  'agent-advisor',
  'agent-advisor',
) as {
  fields: Record<string, ConfigSchemaField>;
  presentation: ConfigPresentation;
};

const TARGETS: TargetAvailabilityEntry[] = [
  { id: 'antigravity', selected: true, availability: 'available' },
  { id: 'codex', selected: true, availability: 'available' },
];

describe('ConfigWorkspace with real 1,638-line agent-subagent schema & cross-plugin $ref consumer', () => {
  afterEach(() => cleanup());

  it('previews only writes, badges only recommended leaves and applies hidden clears', () => {
    const apply = vi.fn();
    const field: ConfigSchemaField = {
      type: 'object',
      properties: {
        model: { type: 'string', title: 'Model' },
        efforts: { type: 'set', title: 'Budgets', items: { type: 'string' } },
        region: { type: 'string', title: 'Region' },
      },
    };
    render(<SuggestionsContext.Provider value={() => ({
      load: vi.fn(), setOpen: vi.fn(),
      state: { status: 'ok', kind: 'object', items: [
        { title: 'Host default', recommended: true, unset: ['model', 'efforts', 'region'] },
        { title: 'Astra', description: 'Model details', recommended: true,
          set: { model: 'gpt-6.3-astra' }, unset: ['region'], children: { items: [
            { title: 'Fast', recommended: true, description: 'Fast details', set: { efforts: ['low', 'medium'] } },
            { title: 'Auto', unset: ['efforts'] },
          ] } },
      ] },
    })}>
      <InlineSuggestions path="profile" field={field} locale="en" onApply={apply} />
    </SuggestionsContext.Provider>);
    const trigger = screen.getByRole('combobox');
    fireEvent.click(trigger);
    const [host, fast, auto] = screen.getAllByRole('option');
    expect(host.textContent).toBe('Host defaultRecommended');
    expect(host.querySelector('small')).toBeNull();
    expect(fast.textContent).toBe('Astra · FastModel · gpt-6.3-astra / Budgets · low, mediumRecommended');
    expect(auto.textContent).toBe('Astra · AutoModel · gpt-6.3-astra');
    fireEvent.click(auto);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({
      set: { model: 'gpt-6.3-astra' }, unset: ['region', 'efforts'],
    }));
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('option', { name: /Host default/ }));
    expect(apply).toHaveBeenLastCalledWith(expect.objectContaining({ unset: ['model', 'efforts', 'region'] }));
  });

  it('drives 5 adapter variants, clearsOnChange, single-item expand, ↑/↓ reorder, level-2 <dialog>, platformOnly gating, and zero inline styles', async () => {
    const getPluginConfig = vi.fn(
      async (_sourceId: string, _pluginName: string, _ctx: unknown, _locale: string, platform?: string) => {
        const mergedFields =
          platform === 'antigravity'
            ? { ...SUBAGENT_COMMON_SCHEMA.fields, ...SUBAGENT_COMMON_SCHEMA.platforms.antigravity.fields }
            : SUBAGENT_COMMON_SCHEMA.fields;

        const nativeDefault = SUBAGENT_COMMON_SCHEMA.platforms.antigravity.fields.native?.default;
        return {
          schema: {
            exitCode: 0,
            result: {
              schemaVersion: 2,
              command: 'plugin.config.schema',
              status: 'success' as const,
              data: {
                fields: mergedFields,
                presentation: SUBAGENT_COMMON_SCHEMA.presentation,
                platform: platform ?? 'common',
              },
              diagnostics: [],
              nextActions: [],
            },
          },
          get: {
            exitCode: 0,
            result: {
              schemaVersion: 2,
              command: 'plugin.config.get',
              status: 'success' as const,
              data: {
                platform: platform ?? 'common',
                fields: [
                  { key: 'routingMode', valueState: 'default', effectiveValue: 'auto', sourceLayer: 'default', canUnset: false },
                  { key: 'budgetProfile', valueState: 'default', effectiveValue: 'balanced', sourceLayer: 'default', canUnset: false },
                  { key: 'subagentRetentionHours', valueState: 'default', effectiveValue: 72, sourceLayer: 'default', canUnset: false },
                  { key: 'modelProfiles', valueState: 'default', effectiveValue: [], sourceLayer: 'default', canUnset: false },
                  {
                    key: 'defaultPool',
                    valueState: 'configured',
                    effectiveValue: {
                      scope: 'prefer',
                      candidates: [
                        { executor: 'codex', model: 'gpt-6.3-astra', minEffort: 'medium' },
                        { executor: 'native', useWhen: 'UI tasks' },
                      ],
                    },
                    sourceLayer: 'common',
                    storedSourceLayer: 'common',
                    canUnset: true,
                  },
                  {
                    key: 'subagentCommands',
                    valueState: 'configured',
                    effectiveValue: [
                      {
                        key: 'codex',
                        adapter: 'codex',
                        codexCliSource: 'auto',
                        models: [{ id: 'gpt-6.3-astra', routingScope: 'auto', efforts: ['medium', 'high'] }],
                        args: ['--quiet'],
                        env: { FOO: 'bar' },
                      },
                      {
                        key: 'pi-fast',
                        adapter: 'pi',
                      },
                    ],
                    sourceLayer: 'common',
                    storedSourceLayer: 'common',
                    canUnset: true,
                  },
                  ...(platform === 'antigravity'
                    ? [{ key: 'native', valueState: 'default', effectiveValue: nativeDefault, sourceLayer: 'default', canUnset: false }]
                    : []),
                ],
              },
              diagnostics: [],
              nextActions: [],
            },
          },
        };
      },
    );

    const apiClient = {
      getPluginConfig,
      postPluginConfigSuggestions: vi.fn(),
      patchPluginConfig: vi.fn(),
      applyPluginConfig: vi.fn(),
      resetPluginConfig: vi.fn(),
    } as unknown as ApiClient;

    const { container } = render(
      <ConfigWorkspace
        pluginId="official/agent-subagent"
        sourceId="official"
        pluginName="agent-subagent"
        pluginDisplayName="Agent Subagent"
        pluginKind="host"
        activeContext="user"
        locale="zh-CN"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Policy tab renders 3 top-level scalars and strict CSP zero inline style attributes
    expect(await screen.findByText('外部执行器策略')).toBeTruthy();
    expect(screen.getByText('费用与推理护栏')).toBeTruthy();
    expect(screen.getByText('执行记录保留小时数')).toBeTruthy();
    expect(container.querySelectorAll('[style]').length).toBe(0);

    // Switch to External Executors (subagentCommands) tab
    fireEvent.click(screen.getByRole('tab', { name: /外部执行器/ }));
    expect(screen.getAllByText('codex').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('pi-fast')).toBeTruthy();
    expect(apiClient.postPluginConfigSuggestions).not.toHaveBeenCalled();

    // Single-pointer reorder (WCAG SC 2.5.7): move pi-fast up before codex
    fireEvent.click(screen.getByRole('button', { name: '上移 pi-fast' }));
    const summaryButtons = screen.getAllByRole('button', { expanded: false });
    expect(summaryButtons[0]?.textContent).toContain('pi-fast');
    expect(summaryButtons[1]?.textContent).toContain('codex');

    // Dirty bar appears only when modified
    expect(screen.getByRole('region', { name: '未保存修改' })).toBeTruthy();

    // Single-item expand: expand pi-fast, then expand codex -> pi-fast collapses automatically
    fireEvent.click(summaryButtons[0]!);
    expect(screen.getAllByRole('button', { expanded: true })).toHaveLength(1);

    const codexRowBtn = screen.getAllByRole('button', { expanded: false }).find((b) =>
      b.textContent?.includes('codex'),
    )!;
    fireEvent.click(codexRowBtn);
    expect(screen.getAllByRole('button', { expanded: true })).toHaveLength(1);

    // Low-frequency args / env / envFrom collapsed inside a single-level <details>
    expect(container.querySelectorAll('details')).toHaveLength(1);

    // Exercise all 5 adapter variants: codex -> claude-code -> pi -> acp -> plugin
    const chooseAdapter = (name: string) => {
      fireEvent.click(screen.getByRole('combobox', { name: /^adapter/i }));
      fireEvent.click(screen.getByRole('option', { name }));
    };
    expect(screen.getByLabelText('Codex 配置 Profile')).toBeTruthy();

    chooseAdapter('claude-code');
    expect(screen.queryByLabelText('Codex 配置 Profile')).toBeNull();
    expect(screen.getByLabelText('权限模式')).toBeTruthy();

    chooseAdapter('pi');
    expect(screen.queryByLabelText('权限模式')).toBeNull();

    chooseAdapter('acp');
    expect(screen.getByLabelText(/ACP 预设/)).toBeTruthy();
    expect(screen.getByLabelText('ACP 可执行命令')).toBeTruthy();

    chooseAdapter('已安装插件');
    const pluginInput = screen.getByRole('textbox', { name: /执行器插件/ }) as HTMLInputElement;
    const subcmdInput = screen.getByRole('textbox', { name: /执行器子命令/ }) as HTMLInputElement;
    fireEvent.change(pluginInput, { target: { value: 'acme/cursor-bridge' } });
    fireEvent.change(subcmdInput, { target: { value: 'agent' } });
    expect(subcmdInput.value).toBe('agent');

    // clearsOnChange: changing plugin clears subcommand and displays inline notice
    fireEvent.change(pluginInput, { target: { value: 'org/aider-runner' } });
    expect((screen.getByRole('textbox', { name: /执行器子命令/ }) as HTMLInputElement).value).toBe('');
    expect(screen.getByText(/已自动清空关联字段：执行器子命令/)).toBeTruthy();

    // Level-2 nested object array (models) opens in native <dialog>, NOT nested accordion
    fireEvent.click(screen.getByRole('button', { name: '管理规则' }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByDisplayValue('gpt-6.3-astra')).toBeTruthy();

    // Add duplicate rule id to verify uniqueBy inside level-2 dialog
    fireEvent.click(within(dialog).getByRole('button', { name: '添加条目' }));
    const idInputs = within(dialog).getAllByRole('textbox', { name: /模型 ID 或通配模式/ });
    fireEvent.change(idInputs[1]!, { target: { value: 'gpt-6.3-astra' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '完成' }));

    // Trigger validation via Save only -> catches uniqueBy error and blocks invalid submit
    fireEvent.click(screen.getByRole('button', { name: '仅保存' }));
    expect(screen.getByText(/请先修正标红的字段错误再保存/)).toBeTruthy();

    // Discard edits to test platformOnly gating and Antigravity layer switch cleanly
    fireEvent.click(screen.getByRole('button', { name: '放弃更改' }));
    expect(screen.queryByRole('region', { name: '未保存修改' })).toBeNull();

    // Switch to native tab on All Agents layer -> platformOnly gate appears
    fireEvent.click(screen.getByRole('tab', { name: /宿主原生模型目录与规则/ }));
    expect(screen.getByText('此项需按具体 Agent 单独设置')).toBeTruthy();

    // Click quick-switch to Antigravity -> loads platform branch defaults (claude-*, gemini-pro-orchestrator*)
    fireEvent.click(screen.getByRole('button', { name: '切换到 Antigravity' }));
    await waitFor(() => {
      expect(getPluginConfig).toHaveBeenCalledWith(
        'official',
        'agent-subagent',
        { context: 'user' },
        'zh-CN',
        'antigravity',
        expect.anything(),
      );
    });
    expect(await screen.findByText('claude-*')).toBeTruthy();
    expect(screen.getByText('gemini-pro-orchestrator*')).toBeTruthy();
  });

  it('renders cross-plugin $ref consumer (agent-advisor) and resolves cross-plugin valueRef options', async () => {
    const getPluginConfig = vi.fn(async (_sourceId: string, pluginName: string) => {
      if (pluginName === 'agent-subagent') {
        return {
          schema: {
            exitCode: 0,
            result: { schemaVersion: 2, command: 'plugin.config.schema', status: 'success' as const, data: { fields: {} }, diagnostics: [], nextActions: [] },
          },
          get: {
            exitCode: 0,
            result: {
              schemaVersion: 2,
              command: 'plugin.config.get',
              status: 'success' as const,
              data: {
                fields: [
                  {
                    key: 'subagentCommands',
                    valueState: 'configured',
                    effectiveValue: [{ key: 'codex-pro', adapter: 'codex' }],
                    sourceLayer: 'common',
                  },
                ],
              },
              diagnostics: [],
              nextActions: [],
            },
          },
        };
      }
      return {
        schema: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.schema',
            status: 'success' as const,
            data: {
              fields: ADVISOR_SCHEMA.fields,
              presentation: ADVISOR_SCHEMA.presentation,
            },
            diagnostics: [],
            nextActions: [],
          },
        },
        get: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.get',
            status: 'success' as const,
            data: {
              fields: [{ key: 'advisorPool', valueState: 'unset', effectiveValue: null, sourceLayer: null }],
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      };
    });

    const apiClient = {
      getPluginConfig,
      postPluginConfigSuggestions: vi.fn(),
      patchPluginConfig: vi.fn(),
      applyPluginConfig: vi.fn(),
      resetPluginConfig: vi.fn(),
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/agent-advisor"
        sourceId="official"
        pluginName="agent-advisor"
        pluginDisplayName="Agent Advisor"
        pluginKind="host"
        activeContext="user"
        locale="zh-CN"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Single-pool plugin omits redundant tab bar
    expect(await screen.findByText('顾问候选池')).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();

    // Click Configure -> creates candidate with cross-plugin valueRef options (native + codex-pro)
    fireEvent.click(screen.getByRole('button', { name: '开始配置' }));
    const executorSelect = await screen.findByLabelText('执行器');
    fireEvent.keyDown(executorSelect, { key: 'Home' });
    expect(await screen.findByRole('option', { name: 'codex-pro' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'native' })).toBeTruthy();
    fireEvent.keyDown(executorSelect, { key: 'End' });
    fireEvent.keyDown(executorSelect, { key: 'Enter' });
    expect(executorSelect.textContent).toContain('codex-pro');
  });
});
