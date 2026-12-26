import { readFileSync } from 'node:fs';
import path from 'node:path';

import { cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApiClient } from '../src/api/apiClient.ts';
import { ConfigWorkspace } from '../src/features/config/ConfigWorkspace.tsx';
import { KvObjectControl } from '../src/features/config/FieldRenderers.tsx';
import { createRowIdentityRegistry } from '../src/features/config/rowIdentity.ts';
import type { ConfigPresentation, ConfigSchemaField } from '../src/features/config/configTypes.ts';
import { OperationProgressModal, type PendingOperationSpec } from '../src/features/lifecycle/OperationProgressModal.tsx';
import type { CliReceipt, LifecycleData, TargetAvailabilityEntry } from '../src/types.ts';

const REPO_ROOT = path.resolve(process.cwd(), '../..');

function loadPluginConfig(name: string): Record<string, unknown> {
  const filePath = path.join(REPO_ROOT, 'plugins', name, '.agents-plugin', 'plugin.json');
  return (JSON.parse(readFileSync(filePath, 'utf8')) as { config: Record<string, unknown> }).config;
}

function expandRefs(
  node: unknown,
  ownConfig: Record<string, unknown>,
  allConfigs: Record<string, Record<string, unknown>>,
): unknown {
  if (Array.isArray(node)) {
    return node.map((item) => expandRefs(item, ownConfig, allConfigs));
  }
  if (!node || typeof node !== 'object') return node;
  const rec = node as Record<string, unknown>;
  if (typeof rec.$ref === 'string') {
    const [pluginPart, pointerPart] = rec.$ref.split('#');
    const targetConfig = pluginPart ? allConfigs[pluginPart] : ownConfig;
    const segments = pointerPart!.replace(/^\/config\//u, '').split('/');
    let resolved: unknown = targetConfig;
    for (const seg of segments) resolved = (resolved as Record<string, unknown>)[seg];
    const base = expandRefs(structuredClone(resolved), targetConfig!, allConfigs) as Record<string, unknown>;
    const { $ref: _omit, ...overrides } = rec;
    const expandedOverrides = expandRefs(overrides, ownConfig, allConfigs) as Record<string, unknown>;
    return { ...base, ...expandedOverrides };
  }
  return Object.fromEntries(
    Object.entries(rec).map(([k, v]) => [k, expandRefs(v, ownConfig, allConfigs)]),
  );
}

const ALL_CONFIGS = {
  'agent-subagent': loadPluginConfig('agent-subagent'),
};

const SUBAGENT_SCHEMA = expandRefs(
  ALL_CONFIGS['agent-subagent'],
  ALL_CONFIGS['agent-subagent'],
  ALL_CONFIGS,
) as {
  fields: Record<string, ConfigSchemaField>;
  presentation: ConfigPresentation;
};

const TARGETS: TargetAvailabilityEntry[] = [
  { id: 'codex', selected: true, availability: 'available' },
];

function makeSubagentApiClient(initialCommands: Array<Record<string, unknown>>) {
  let currentCommands = structuredClone(initialCommands);
  const patchPluginConfig = vi.fn(
    async (_sourceId: string, _pluginName: string, body: { layers: { common: { set?: Record<string, unknown> } } }) => {
      if (body.layers.common.set && Array.isArray(body.layers.common.set.subagentCommands)) {
        currentCommands = structuredClone(body.layers.common.set.subagentCommands as Array<Record<string, unknown>>);
      }
      return {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.patch',
          status: 'success' as const,
          data: { configWrite: 'succeeded' },
          diagnostics: [],
          nextActions: [],
        },
      };
    },
  );

  const apiClient = {
    getPluginConfig: vi.fn(async () => ({
      schema: {
        exitCode: 0,
        result: {
          schemaVersion: 2,
          command: 'plugin.config.schema',
          status: 'success' as const,
          data: {
            fields: {
              subagentCommands: SUBAGENT_SCHEMA.fields.subagentCommands!,
            },
            presentation: SUBAGENT_SCHEMA.presentation,
            platform: 'common',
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
            platform: 'common',
            fields: [
              {
                key: 'subagentCommands',
                valueState: 'configured',
                effectiveValue: structuredClone(currentCommands),
                sourceLayer: 'common',
                storedSourceLayer: 'common',
                canUnset: true,
              },
            ],
          },
          diagnostics: [],
          nextActions: [],
        },
      },
    })),
    patchPluginConfig,
  } as unknown as ApiClient;

  return { apiClient, patchPluginConfig };
}

function getEnvKvInputs(container: HTMLElement): { keyInputs: HTMLInputElement[]; valInputs: HTMLInputElement[] } {
  const keyInputs = within(container).getAllByLabelText(/^env Key$/i) as HTMLInputElement[];
  const valInputs = within(container)
    .getAllByPlaceholderText('Value')
    .filter((el) => el.getAttribute('aria-label')?.startsWith('env ')) as HTMLInputElement[];
  return { keyInputs, valInputs };
}

async function expandItemByName(name: string): Promise<void> {
  const btn = await screen.findByRole('button', { name: new RegExp(`^${name}\\b`, 'i') });
  fireEvent.click(btn);
}

describe('Round 4 frontend regression fixes (B2-strictmode, B4-nested)', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  /* =========================================================================
     B2-strictmode: Late async native `close` event from StrictMode effect replay
     must NOT call onClose when dialog.open === true
     ========================================================================= */
  it('B2-strictmode: ignores late async native close event when dialog.open is true under React StrictMode', async () => {
    const previewLifecycle = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'success' as const,
        data: { dryRun: true },
        diagnostics: [],
        nextActions: [],
      },
    }));
    const executeLifecycle = vi.fn(async (): Promise<CliReceipt<LifecycleData>> => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.install',
        status: 'success',
        data: {},
        diagnostics: [],
        nextActions: [],
      },
    }));
    const onClose = vi.fn();

    const op: PendingOperationSpec = {
      kind: 'lifecycle',
      title: 'Confirm installation',
      summary: 'official/demo',
      request: { action: 'install', plugins: ['official/demo'], scope: 'user', context: 'user' },
    };

    render(
      <OperationProgressModal
        pluginDisplayNames={undefined}
        operation={op}
        locale="en"
        apiClient={{ previewLifecycle, executeLifecycle } as unknown as ApiClient}
        onClose={onClose}
        onCompleted={vi.fn(async () => {})}
        onRetryTargets={vi.fn()}
      />,
    );

    const dialog = screen.getByRole('dialog') as HTMLDialogElement;
    const lateClose = vi.fn(() => dialog.open);
    dialog.addEventListener('close', lateClose, { once: true });
    expect(dialog.open).toBe(true);

    // StrictMode's cleanup must deliver its close after the dialog reopens.
    await waitFor(() => expect(lateClose).toHaveReturnedWith(true));
    expect(onClose).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Confirm & run' })).toBeTruthy();

    // Dialog MUST remain open and onClose MUST NOT have been called
    expect(dialog.open).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Confirm & run' })).toBeTruthy();

    // Direct synthetic late close event while dialog.open === true MUST also be ignored
    fireEvent(dialog, new Event('close'));
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog.open).toBe(true);

    // Real dismiss (dialog.open === false while dismissible === true) MUST still invoke onClose
    dialog.close();
    expect(dialog.open).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  /* =========================================================================
     B4-nested Path 1: Reordering subagentCommands migrates KV draft & error with alpha,
     never overwrites beta's env, and submits exact full collection after fixing alpha
     ========================================================================= */
  it('B4-nested path 1: preserves beta env and migrates alpha KV draft when moving alpha down', async () => {
    const { apiClient, patchPluginConfig } = makeSubagentApiClient([
      { key: 'alpha', adapter: 'codex', env: { A: 'first' } },
      { key: 'beta', adapter: 'codex', env: { B: 'second' } },
    ]);

    const { container } = render(
      <ConfigWorkspace
        pluginId="official/agent-subagent"
        sourceId="official"
        pluginName="agent-subagent"
        pluginDisplayName="Agent Subagent"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // 1. Expand alpha and clear its env key 'A'
    await expandItemByName('alpha');
    const alphaEnvBefore = getEnvKvInputs(container);
    expect(alphaEnvBefore.keyInputs.map((i) => i.value)).toEqual(['A']);
    expect(alphaEnvBefore.valInputs.map((i) => i.value)).toEqual(['first']);

    fireEvent.change(alphaEnvBefore.keyInputs[0]!, { target: { value: '' } });
    expect(screen.getByText(/Key cannot be empty/i)).toBeTruthy();

    // 2. Move down alpha (alpha: 0 -> 1, beta: 1 -> 0)
    fireEvent.click(screen.getByRole('button', { name: 'Move down alpha' }));

    // 3. Expand beta (now at index 0) -> MUST still show B=second with NO blank-key error!
    await expandItemByName('beta');
    const betaEnv = getEnvKvInputs(container);
    expect(betaEnv.keyInputs.map((i) => i.value)).toEqual(['B']);
    expect(betaEnv.valInputs.map((i) => i.value)).toEqual(['second']);
    expect(screen.queryByText(/Key cannot be empty/i)).toBeNull();

    // Saving right now MUST still be blocked because alpha (at index 1) has an unfixed blank key
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();

    // 4. Expand alpha (now at index 1) -> MUST still hold its blank key & value 'first'
    await expandItemByName('alpha');
    const alphaEnvAfter = getEnvKvInputs(container);
    expect(alphaEnvAfter.keyInputs.map((i) => i.value)).toEqual(['']);
    expect(alphaEnvAfter.valInputs.map((i) => i.value)).toEqual(['first']);
    expect(screen.getByText(/Key cannot be empty/i)).toBeTruthy();

    // 5. Fix alpha's key to 'FIXED' and Save only -> full payload must preserve beta B=second and alpha FIXED=first
    fireEvent.change(alphaEnvAfter.keyInputs[0]!, { target: { value: 'FIXED' } });
    expect(screen.queryByText(/Key cannot be empty/i)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'agent-subagent',
      expect.objectContaining({
        context: 'user',
        apply: false,
        layers: { common: { set: {
          subagentCommands: [
            { key: 'beta', adapter: 'codex', env: { B: 'second' } },
            { key: 'alpha', adapter: 'codex', env: { FIXED: 'first' } },
          ],
        } } },
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });

  /* =========================================================================
     B4-nested Path 2: Deleting alpha with blank KV key drops alpha's draft,
     does NOT leak it to beta, and saves cleanly
     ========================================================================= */
  it('B4-nested path 2: deleting alpha with blank KV key preserves beta env and saves cleanly', async () => {
    const { apiClient, patchPluginConfig } = makeSubagentApiClient([
      { key: 'alpha', adapter: 'codex', env: { A: 'first' } },
      { key: 'beta', adapter: 'codex', env: { B: 'second' } },
    ]);

    const { container } = render(
      <ConfigWorkspace
        pluginId="official/agent-subagent"
        sourceId="official"
        pluginName="agent-subagent"
        pluginDisplayName="Agent Subagent"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Expand alpha and clear its env key 'A'
    await expandItemByName('alpha');
    const alphaEnv = getEnvKvInputs(container);
    fireEvent.change(alphaEnv.keyInputs[0]!, { target: { value: '' } });
    expect(screen.getByText(/Key cannot be empty/i)).toBeTruthy();

    // Delete alpha
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    // Expand beta (now at index 0) -> MUST show B=second, never alpha's blank key or 'first'
    await expandItemByName('beta');
    const betaEnv = getEnvKvInputs(container);
    expect(betaEnv.keyInputs.map((i) => i.value)).toEqual(['B']);
    expect(betaEnv.valInputs.map((i) => i.value)).toEqual(['second']);
    expect(screen.queryByText(/Key cannot be empty/i)).toBeNull();

    // Save only -> succeeds with [beta]
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'agent-subagent',
      expect.objectContaining({
        context: 'user',
        apply: false,
        layers: { common: { set: {
          subagentCommands: [
            { key: 'beta', adapter: 'codex', env: { B: 'second' } },
          ],
        } } },
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });

  /* =========================================================================
     B4-nested Path 3: Deleting last item beta with blank KV key leaves zero ghost errors
     ========================================================================= */
  it('B4-nested path 3: deleting last item beta with blank KV key leaves no ghost error and saves cleanly', async () => {
    const { apiClient, patchPluginConfig } = makeSubagentApiClient([
      { key: 'alpha', adapter: 'codex', env: { A: 'first' } },
      { key: 'beta', adapter: 'codex', env: { B: 'second' } },
    ]);

    const { container } = render(
      <ConfigWorkspace
        pluginId="official/agent-subagent"
        sourceId="official"
        pluginName="agent-subagent"
        pluginDisplayName="Agent Subagent"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Expand beta (index 1) and clear its env key 'B'
    await expandItemByName('beta');
    const betaEnv = getEnvKvInputs(container);
    expect(betaEnv.keyInputs.map((i) => i.value)).toEqual(['B']);
    fireEvent.change(betaEnv.keyInputs[0]!, { target: { value: '' } });
    expect(screen.getByText(/Key cannot be empty/i)).toBeTruthy();

    // Delete beta (the last item)
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    // Save only MUST succeed with zero ghost errors
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'agent-subagent',
      expect.objectContaining({
        context: 'user',
        apply: false,
        layers: { common: { set: {
          subagentCommands: [
            { key: 'alpha', adapter: 'codex', env: { A: 'first' } },
          ],
        } } },
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });

  /* =========================================================================
     B4-nested Path 4: Switching variant from plugin -> codex clears hidden `options`
     KV draft/error, allows clean save, and switching back does not resurrect stale draft
     ========================================================================= */
  it('B4-nested path 4: switching adapter from plugin to codex clears hidden options KV error and does not resurrect stale draft', async () => {
    const { apiClient, patchPluginConfig } = makeSubagentApiClient([
      {
        key: 'plug',
        adapter: 'plugin',
        plugin: 'official/demo',
        subcommand: 'run',
        options: { optA: 'val1' },
      },
    ]);

    render(
      <ConfigWorkspace
        pluginId="official/agent-subagent"
        sourceId="official"
        pluginName="agent-subagent"
        pluginDisplayName="Agent Subagent"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Expand plug and clear `options` key 'optA'
    await expandItemByName('plug');
    const optKeyInput = (await screen.findByLabelText(/执行器选项 Key/i)) as HTMLInputElement;
    expect(optKeyInput.value).toBe('optA');
    fireEvent.change(optKeyInput, { target: { value: '' } });
    expect(screen.getByText(/Key cannot be empty/i)).toBeTruthy();

    // Verify saving is blocked while `options` has blank key
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();

    // Switch adapter from 'plugin' to 'codex' -> `options` is hidden and its draft/error MUST be cleared
    const chooseAdapter = (name: string) => {
      fireEvent.click(screen.getByRole('combobox', { name: /^adapter/i }));
      fireEvent.click(screen.getByRole('option', { name }));
    };
    chooseAdapter('codex');
    expect(screen.queryByLabelText(/执行器选项 Key/i)).toBeNull();
    expect(screen.queryByText(/Key cannot be empty/i)).toBeNull();

    // Switch back to 'plugin' temporarily -> stale `options` draft MUST NOT resurrect
    chooseAdapter('已安装插件');
    expect(screen.queryByLabelText(/执行器选项 Key/i)).toBeNull();
    expect(screen.queryByText(/Key cannot be empty/i)).toBeNull();

    // Switch to 'codex' and Save only -> succeeds with clean payload and no ghost errors
    chooseAdapter('codex');
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'agent-subagent',
      expect.objectContaining({
        context: 'user',
        apply: false,
        layers: { common: { set: {
          subagentCommands: [
            { key: 'plug', adapter: 'codex' },
          ],
        } } },
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });

  it('preserves identity across immutable copies without attaching metadata to configuration objects', () => {
    const registry = createRowIdentityRegistry();
    const before = Object.freeze({ key: 'a' });
    const after = Object.freeze({ key: 'b' });
    expect(registry.preserveRowId(before, after)).toBe(after);
    expect(registry.getRowId(after)).toBe(registry.getRowId(before));
    expect(registry.getRowId(structuredClone(after))).not.toBe(registry.getRowId(after));
    expect(Reflect.ownKeys(before)).toEqual(['key']);
    expect(Reflect.ownKeys(after)).toEqual(['key']);
  });

  function renderProviders(providers: Array<{
    key: string;
    routes: Array<{ id: string; headers: Record<string, string> }>;
  }>) {
    const patchPluginConfig = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success' as const,
        data: { configWrite: 'succeeded' },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const apiClient = {
      getPluginConfig: vi.fn(async () => ({
        schema: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.schema',
            status: 'success' as const,
            data: {
              fields: {
                providers: {
                  type: 'array',
                  title: 'Providers',
                  items: {
                    type: 'object',
                    properties: {
                      key: { type: 'string', required: true },
                      routes: {
                        type: 'array',
                        title: 'Routes',
                        items: {
                          type: 'object',
                          properties: {
                            id: { type: 'string', required: true },
                            headers: {
                              type: 'object',
                              title: 'Headers',
                              additionalProperties: { type: 'string' },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
              platform: 'common',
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
              platform: 'common',
              fields: [
                {
                  key: 'providers',
                  valueState: 'configured',
                  effectiveValue: providers,
                  sourceLayer: 'common',
                  storedSourceLayer: 'common',
                  canUnset: true,
                },
              ],
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })),
      patchPluginConfig,
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    return patchPluginConfig;
  }

  /* =========================================================================
     B4-nested Path 5: Level-2 NestedArrayDialog reorder & delete migrates/clears KV drafts
     ========================================================================= */
  it('B4-nested path 5: migrates and clears KV drafts inside level-2 NestedArrayDialog on reorder and delete', async () => {
    const patchPluginConfig = renderProviders([{
      key: 'p1',
      routes: [
        { id: 'r1', headers: { H1: 'one' } },
        { id: 'r2', headers: { H2: 'two' } },
      ],
    }]);

    await expandItemByName('p1');
    fireEvent.click(screen.getByRole('button', { name: 'Manage rules' }));

    const dialog = await screen.findByRole('dialog');
    const initialKeys = within(dialog).getAllByLabelText(/Headers Key/i) as HTMLInputElement[];
    expect(initialKeys.map((i) => i.value)).toEqual(['H1', 'H2']);

    // Clear H1 on r1, then Move down r1 -> r2 (now idx 0) MUST keep H2=two, r1 (now idx 1) MUST keep ''=one
    fireEvent.change(initialKeys[0]!, { target: { value: '' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Move down r1' }));

    const reorderedKeys = within(dialog).getAllByLabelText(/Headers Key/i) as HTMLInputElement[];
    const reorderedVals = within(dialog).getAllByPlaceholderText('Value') as HTMLInputElement[];
    expect(reorderedKeys.map((i) => i.value)).toEqual(['H2', '']);
    expect(reorderedVals.map((i) => i.value)).toEqual(['two', 'one']);

    // Delete r1 (now last item in dialog) -> no ghost error, save succeeds with only r2
    fireEvent.click(within(dialog).getByRole('button', { name: 'Remove r1' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Done' }));

    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'demo',
      expect.objectContaining({
        context: 'user',
        apply: false,
        layers: { common: { set: {
          providers: [
            {
              key: 'p1',
              routes: [{ id: 'r2', headers: { H2: 'two' } }],
            },
          ],
        } } },
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });

  it('keeps nested drafts with edited rows through head insertion, consecutive deletions and outer moves', async () => {
    const patchPluginConfig = renderProviders([
      {
        key: 'p1',
        routes: [
          { id: 'first', headers: { A: 'one' } },
          { id: 'second', headers: { B: 'two' } },
          { id: 'third', headers: { C: 'three' } },
        ],
      },
      { key: 'p2', routes: [] },
      { key: 'p3', routes: [] },
    ]);
    await expandItemByName('p1');
    const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }));
    const change = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } });
    const keys = () => screen.getAllByLabelText<HTMLInputElement>('Headers Key');
    click('Manage rules');
    const [first, second] = keys();
    change(first, '');
    change(second, '');
    change(screen.getByDisplayValue('second'), 'edited');

    // The UI appends new entries. Move the new entry to the head before deleting its neighbors.
    click('Add entry');
    change(screen.getAllByLabelText(/^id/i)[3]!, 'head');
    click('Move up head');
    click('Move up head');
    click('Move up head');
    expect(keys()[1]).toBe(second);
    click('Remove first');
    click('Remove third');
    expect(keys()).toHaveLength(1);
    expect(keys()[0]).toBe(second);
    expect(second.value).toBe('');
    expect(screen.getByDisplayValue('two')).toBeTruthy();
    click('Done');

    change(screen.getByDisplayValue('p1'), 'renamed');
    click('Move down renamed');
    click('Move up p3');
    expect(screen.getByRole('button', { name: /^renamed/, expanded: true })).toBeTruthy();
    await expandItemByName('p2');
    await expandItemByName('renamed');
    click('Save only');
    expect(patchPluginConfig).not.toHaveBeenCalled();
    expect(screen.getByText('Fix the highlighted validation errors before saving.')).toBeTruthy();

    click('Manage rules');
    expect(keys()[0]!.value).toBe('');
    expect(screen.getByDisplayValue('two')).toBeTruthy();
    change(keys()[0]!, 'FIXED');
    click('Done');
    click('Save only');
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledExactlyOnceWith('official', 'demo', {
      context: 'user',
      apply: false,
      layers: { common: { set: {
        providers: [
          { key: 'p2', routes: [] },
          { key: 'p3', routes: [] },
          { key: 'renamed', routes: [{ id: 'head' }, { id: 'edited', headers: { FIXED: 'two' } }] },
        ],
      } } },
    }, expect.any(AbortSignal), expect.any(Function)));
  });

  /* =========================================================================
     B4-nested Path 6: Reused KvObjectControl reinitializes cleanly when fieldPath changes
     ========================================================================= */
  it('B4-nested path 6: reinitializes KvObjectControl when external fieldPath switches without leaking prior draft', () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <KvObjectControl
        fieldPath="subagentCommands.0.env"
        label="env"
        value={{ A: 'first' }}
        locale="en"
        onChange={onChange}
      />,
    );

    const keyInput = screen.getByPlaceholderText('Key') as HTMLInputElement;
    fireEvent.change(keyInput, { target: { value: '' } });
    expect((screen.getByPlaceholderText('Key') as HTMLInputElement).value).toBe('');
    expect(screen.getByText(/Key cannot be empty/i)).toBeTruthy();

    // Switch fieldPath to beta's path without unmounting -> must display beta's canonical value, never alpha's blank draft
    rerender(
      <KvObjectControl
        fieldPath="subagentCommands.1.env"
        label="env"
        value={{ B: 'second' }}
        locale="en"
        onChange={onChange}
      />,
    );

    expect((screen.getByPlaceholderText('Key') as HTMLInputElement).value).toBe('B');
    expect((screen.getByPlaceholderText('Value') as HTMLInputElement).value).toBe('second');
    expect(screen.queryByText(/Key cannot be empty/i)).toBeNull();
  });

  /* =========================================================================
     B4-nested Path 7: Fixed object with primary array migrates multiple drafts across reorder & delete
     ========================================================================= */
  it('B4-nested path 7: migrates multiple incomplete KV drafts across reorder and delete inside a fixed object primary array', async () => {
    const patchPluginConfig = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success' as const,
        data: { configWrite: 'succeeded', apply: { state: 'skipped', reason: 'notRequested' } },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const poolSchema: ConfigSchemaField = {
      type: 'object',
      title: 'Execution Pool',
      properties: {
        name: { type: 'string', title: 'Pool Name' },
        meta: {
          type: 'object',
          title: 'Pool Metadata',
          additionalProperties: { type: 'string' },
        },
        entries: {
          type: 'array',
          title: 'Entries',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', title: 'Entry ID', required: true },
              env: {
                type: 'object',
                title: 'Env',
                additionalProperties: { type: 'string' },
              },
            },
          },
        },
      },
    };

    const initialPool = {
      name: 'default-pool',
      meta: { owner: 'ops' },
      entries: [
        { id: 'e1', env: { K1: 'v1' } },
        { id: 'e2', env: { K2: 'v2' } },
        { id: 'e3', env: { K3: 'v3' } },
      ],
    };

    const apiClient = {
      getPluginConfig: vi.fn(async () => ({
        schema: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.schema',
            status: 'success' as const,
            data: {
              pluginId: 'official/demo',
              schemaVersion: 5,
              fields: { pool: poolSchema },
              presentation: {
                groups: [{ id: 'pool', title: 'Pool', fields: ['pool'] }],
              },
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
              pluginId: 'official/demo',
              platform: 'common',
              fields: [
                {
                  key: 'pool',
                  writable: true,
                  canSet: true,
                  canUnset: true,
                  valueState: 'configured',
                  sourceLayer: 'common',
                  storedSourceLayer: 'common',
                  effectiveValue: initialPool,
                  storedValue: initialPool,
                },
              ],
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })),
      patchPluginConfig,
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Clear KV key in both e1 (idx 0) and e2 (idx 1)
    await expandItemByName('e1');
    fireEvent.change(screen.getByLabelText(/Env Key/i), { target: { value: '' } });
    await expandItemByName('e2');
    fireEvent.change(screen.getByLabelText(/Env Key/i), { target: { value: '' } });

    // Move e1 down -> order becomes [e2, e1, e3] (e2 stays expanded at idx 0), then remove e2 -> order becomes [e1, e3]
    fireEvent.click(screen.getByRole('button', { name: 'Move down e1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));

    // e3 must stay untouched with K3=v3
    await expandItemByName('e3');
    expect((screen.getByLabelText(/Env Key/i) as HTMLInputElement).value).toBe('K3');
    expect((screen.getByLabelText(/Env K3/i) as HTMLInputElement).value).toBe('v3');

    // e1 (now idx 0) retains its blank draft ('': 'v1'); fix it to K1_FIXED and save
    await expandItemByName('e1');
    expect((screen.getByLabelText(/Env Key/i) as HTMLInputElement).value).toBe('');
    fireEvent.change(screen.getByLabelText(/Env Key/i), { target: { value: 'K1_FIXED' } });

    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));
    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'demo',
      expect.objectContaining({
        context: 'user',
        apply: false,
        layers: { common: { set: {
          pool: {
            name: 'default-pool',
            meta: { owner: 'ops' },
            entries: [
              { id: 'e1', env: { K1_FIXED: 'v1' } },
              { id: 'e3', env: { K3: 'v3' } },
            ],
          },
        } } },
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });

  /* =========================================================================
     B4-nested Path 8: Clearing a fixed object with both direct & child-array KV errors submits unset
     ========================================================================= */
  it('B4-nested path 8: clears direct and child-array KV errors when clearing a fixed object and submits unset', async () => {
    const patchPluginConfig = vi.fn(async () => ({
      exitCode: 0,
      result: {
        schemaVersion: 2,
        command: 'plugin.config.patch',
        status: 'success' as const,
        data: { configWrite: 'succeeded', apply: { state: 'skipped', reason: 'notRequested' } },
        diagnostics: [],
        nextActions: [],
      },
    }));

    const poolSchema: ConfigSchemaField = {
      type: 'object',
      title: 'Execution Pool',
      properties: {
        meta: {
          type: 'object',
          title: 'Pool Metadata',
          additionalProperties: { type: 'string' },
        },
        entries: {
          type: 'array',
          title: 'Entries',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string', title: 'Entry ID', required: true },
              env: {
                type: 'object',
                title: 'Env',
                additionalProperties: { type: 'string' },
              },
            },
          },
        },
      },
    };

    const initialPool = {
      meta: { owner: 'ops' },
      entries: [{ id: 'e1', env: { K1: 'v1' } }],
    };

    const apiClient = {
      getPluginConfig: vi.fn(async () => ({
        schema: {
          exitCode: 0,
          result: {
            schemaVersion: 2,
            command: 'plugin.config.schema',
            status: 'success' as const,
            data: {
              pluginId: 'official/demo',
              schemaVersion: 5,
              fields: { pool: poolSchema },
              presentation: {
                groups: [{ id: 'pool', title: 'Pool', fields: ['pool'] }],
              },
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
              pluginId: 'official/demo',
              platform: 'common',
              fields: [
                {
                  key: 'pool',
                  writable: true,
                  canSet: true,
                  canUnset: true,
                  valueState: 'configured',
                  sourceLayer: 'common',
                  storedSourceLayer: 'common',
                  effectiveValue: initialPool,
                  storedValue: initialPool,
                },
              ],
            },
            diagnostics: [],
            nextActions: [],
          },
        },
      })),
      patchPluginConfig,
    } as unknown as ApiClient;

    render(
      <ConfigWorkspace
        pluginId="official/demo"
        sourceId="official"
        pluginName="demo"
        pluginDisplayName="Demo"
        pluginKind="host"
        activeContext="user"
        locale="en"
        apiClient={apiClient}
        targets={TARGETS}
        onBack={vi.fn()}
        onSaved={vi.fn()}
        onRefreshPlugins={vi.fn(async () => {})}
      />,
    );

    // Introduce blank-key error in direct KV (`pool.meta`) AND child array KV (`pool.entries.0.env`)
    fireEvent.change(await screen.findByLabelText(/Pool Metadata Key/i), { target: { value: '' } });
    await expandItemByName('e1');
    fireEvent.change(screen.getByLabelText(/Env Key/i), { target: { value: '' } });

    // Confirm save is blocked while both errors exist
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    expect(patchPluginConfig).not.toHaveBeenCalled();

    // Clear the fixed object -> all descendant KV errors are pruned and Save submits unset: ['pool']
    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save only' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm save only' }));

    await waitFor(() => expect(patchPluginConfig).toHaveBeenCalledTimes(1));
    expect(patchPluginConfig).toHaveBeenCalledWith(
      'official',
      'demo',
      expect.objectContaining({
        context: 'user',
        apply: false,
        layers: { common: { unset: ['pool'] } },
      }), expect.any(AbortSignal), expect.any(Function),
    );
  });
});
