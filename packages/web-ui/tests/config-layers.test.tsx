import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import { ApiClientError, type ApiClient, type ProgressListener } from '../src/api/apiClient.ts';
import { buildReceiptBanner } from '../src/features/config/configEngine.ts';
import { ConfigWorkspace } from '../src/features/config/ConfigWorkspace.tsx';
import type { ConfigSchemaField } from '../src/features/config/configTypes.ts';

afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function ok(data: object) {
  return { exitCode: 0, result: { status: 'success', data, diagnostics: [], nextActions: [] } };
}
const fields: Record<string, ConfigSchemaField> = {
  model: { type: 'string', title: 'Model', default: 'basic' },
  key: { type: 'string', title: 'Key', sensitive: true },
  size: { type: 'number', title: 'Size', default: 3, validation: { integer: true, minimum: 1 } },
};
function setup(schema = fields, suggestions: ReturnType<typeof vi.fn> = vi.fn(async () => ok({ kind: 'scalar', status: 'ok', items: [] })), legacy = false) {
  let finish!: () => void;
  const skipped = { schemaVersion: 3, state: 'skipped', reason: 'noEffectiveConfigChange', nodeResults: [], rootResults: [] };
  const patchPluginConfig = vi.fn((_s, _p, _body, _signal, progress: ProgressListener) => {
    if (legacy) return Promise.resolve(ok({ configWrite: 'succeeded', apply: skipped }));
    progress({ operationId: 'save', operationKind: 'config', protocol: 'aw.progress.v1', event: 'progress',
      stage: 'deliver', status: 'running', target: 'codex', current: 1, total: 2 });
    return new Promise(resolve => { finish = () => resolve(ok({ configWrite: 'succeeded' })); });
  });
  const previewPluginConfigPatch = vi.fn(async () => legacy ? ok({ confirmation: null, apply: skipped }) : ok({ confirmation: { required: true, effects: [
    { code: 'replaceSharedOutput', impact: 'shared', message: 'technical' },
  ] } }));
  const apiClient = {
    getPluginConfig: vi.fn(async (_s, _n, _q, _l, platform) => ({
      schema: ok({ fields: schema, configurableLayers: ['common', 'codex', 'claude'] }),
      get: ok({ fields: [
        ...(legacy ? [{ key: 'legacy', valueState: 'configured', canSet: false, canUnset: true,
          effectiveValue: '[redacted]', valid: false, storedSourceLayer: platform ? 'platform' : 'common',
          sourceLayer: platform ? 'platform' : 'common' }] : []),
        { key: 'model', effectiveValue: platform === 'codex' ? 'special' : 'base', canUnset: platform !== 'claude',
          sourceLayer: platform === 'codex' ? 'platform' : 'common', valueState: 'configured',
          fallback: platform ? { state: 'valid', sourceLayer: 'common', effectiveValue: 'base' }
            : { state: 'valid', sourceLayer: 'default', effectiveValue: 'basic' } },
        { key: 'key', effectiveValue: '[redacted]', sourceLayer: 'common', valueState: 'configured', canUnset: !platform },
      ] }),
    })),
    postPluginConfigSuggestions: suggestions, previewPluginConfigPatch, patchPluginConfig,
  };
  const props = { pluginId: 'x/y', pluginName: 'y', pluginDisplayName: 'Y', sourceId: 'x', pluginKind: 'host' as const,
    activeContext: 'user' as const, apiClient: apiClient as unknown as ApiClient, locale: 'en' as const,
    targets: [], onBack: vi.fn(), onSaved: vi.fn(), onRefreshPlugins: vi.fn(async () => {}) };
  const view = render(<ConfigWorkspace {...props} />);
  return { ...apiClient, finish: () => finish(), props, view };
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }));
const change = (element: HTMLElement, value: string) => fireEvent.change(element, { target: { value } });
const editor = () => screen.getByLabelText('Edit JSON') as HTMLTextAreaElement;

it('reviews a cross-layer unset against the edited shared value, then streams one atomic write in place', async () => {
  const api = setup();
  change(await screen.findByLabelText('Model'), 'shared-new');
  click('Set new value');
  change(screen.getByLabelText('New value'), 'test-only-value');
  click(/^Codex/);
  expect(screen.queryByRole('dialog')).toBeNull();
  await screen.findByDisplayValue('special');
  click('Use shared settings');
  expect(screen.getByDisplayValue('shared-new')).toBeTruthy();
  click(/^Claude Code/);
  change(await screen.findByLabelText('Model'), 'local');
  click(/^Shared settings/);
  expect((await screen.findByLabelText('New value') as HTMLInputElement).value).toBe('test-only-value');
  expect(screen.getByText('3 locations changed')).toBeTruthy();
  click('Save & apply');
  const dialog = await screen.findByRole('dialog');
  const review = within(dialog);
  const impacts = await review.findByRole('button', { name: /Routine changes.*1/, expanded: false });
  expect(impacts.compareDocumentPosition(review.getByText(/JSON patch/)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(review.queryByText('Additional impact')).toBeNull();
  expect(review.getByText('New Agent setting').compareDocumentPosition(impacts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(impacts);
  expect(review.getByText('Replace shared files')).toBeTruthy();
  expect(review.getByText('Uses shared settings: shared-new')).toBeTruthy();
  expect(review.getByText('New Agent setting')).toBeTruthy();
  expect(review.getByText('Replace access key')).toBeTruthy();
  expect(review.getByText(/JSON patch/).closest('details')?.open).toBe(false);
  expect(dialog.textContent).not.toContain('test-only-value');
  expect(api.patchPluginConfig).not.toHaveBeenCalled();
  click('Confirm save & apply');
  expect(await review.findByText(/Updating.*Codex/)).toBeTruthy();
  expect(review.getByRole('heading', { name: 'Y' })).toBeTruthy();
  expect(api.previewPluginConfigPatch).toHaveBeenCalledTimes(1);
  const layers = { common: { set: { model: 'shared-new', key: 'test-only-value' } },
    platforms: { codex: { unset: ['model'] }, claude: { set: { model: 'local' } } } };
  expect(api.patchPluginConfig).toHaveBeenCalledExactlyOnceWith('x', 'y',
    { context: 'user', apply: true, yes: true, layers }, expect.any(AbortSignal), expect.any(Function));
  expect(screen.queryByLabelText('New value')).toBeNull();
  await act(async () => api.finish());
  expect(api.props.onSaved).toHaveBeenCalledOnce();
});

it('keeps valid drafts through invalid JSON, redacts replacements and edits every layer without pinning inherited fields', async () => {
  const api = setup();
  const copy = vi.fn(async (_value: string) => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  try {
    change(await screen.findByLabelText('Model'), 'edited');
    expect(screen.queryByRole('button', { name: /^Copy/ })).toBeNull();
    click('JSON');
    const initial = JSON.parse(editor().value);
    expect(initial).toEqual({ model: 'edited', key: '[redacted]', size: 3 });
    for (const text of ['{', '{"size":"7"}', '{"size":0}', '{"unexpected":true}']) {
      change(editor(), text);
      expect(screen.getByRole('alert')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Save only' }).matches(':disabled')).toBe(true);
    }
    click('Restore last valid JSON');
    expect(JSON.parse(editor().value)).toEqual(initial);
    change(editor(), JSON.stringify({ ...initial, model: 'json', key: 'replacement-secret' }));
    expect(editor().value).not.toContain('replacement-secret');
    click('Copy current location');
    expect(JSON.parse(copy.mock.calls.flat().join(''))).toEqual({ ...initial, model: 'json' });
    expect(await screen.findByText('Copied')).toBeTruthy();
    click('Copy by location');
    fireEvent.click(screen.getByRole('menuitem', { name: 'Codex' }));
    expect(JSON.parse(copy.mock.calls[1]![0])).toEqual({ ...initial, model: 'special' });
    click('All locations');
    const all = JSON.parse(editor().value);
    expect(all['Claude Code'].model).toBe('json');
    all.Codex.size = 9;
    change(editor(), JSON.stringify(all));
    click('Copy current location');
    expect(JSON.parse(copy.mock.calls[2]![0])).toEqual(all['Shared settings']);
    const menu = screen.getByRole('button', { name: 'Copy by location' });
    fireEvent.keyDown(menu, { key: 'ArrowDown' });
    fireEvent.keyDown(document.activeElement!, { key: 'End' });
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'All locations' }));
    fireEvent.click(document.activeElement!);
    expect(JSON.parse(copy.mock.calls[3]![0])).toEqual(all);
    expect(JSON.stringify(copy.mock.calls)).not.toContain('replacement-secret');
    click('Form');
    expect(screen.getByDisplayValue('json')).toBeTruthy();
    click('Save only');
    expect(screen.getByRole('dialog').textContent).not.toContain('replacement-secret');
    click('Confirm save only');
    await waitFor(() => expect(api.patchPluginConfig).toHaveBeenCalledOnce());
    expect(api.patchPluginConfig.mock.calls[0]![2].layers).toEqual({
      common: { set: { model: 'json', key: 'replacement-secret' } }, platforms: { codex: { set: { size: 9 } } },
    });
    await act(async () => api.finish());
  } finally { Reflect.deleteProperty(navigator, 'clipboard'); }
});

it.each([null, undefined])('keeps the mask inert and treats %s as an explicit credential removal', async value => {
  const api = setup();
  await screen.findByLabelText('Model');
  click('JSON');
  change(editor(), JSON.stringify(JSON.parse(editor().value)));
  expect(screen.getByRole('button', { name: 'Save only' }).matches(':disabled')).toBe(true);
  change(editor(), JSON.stringify({ key: value, model: null, size: 3 }));
  click('Save only');
  const dialog = within(await screen.findByRole('dialog'));
  expect(dialog.getByText('Uses default: basic')).toBeTruthy();
  expect(dialog.getByRole('alert').textContent).toMatch(/cannot be recovered/);
  click('Confirm save only');
  await waitFor(() => expect(api.patchPluginConfig).toHaveBeenCalledOnce());
  expect(api.patchPluginConfig.mock.calls[0]![2].layers).toEqual({ common: { unset: ['model', 'key'] } });
  await act(async () => api.finish());
});

it('loads two probes at a time on demand, refreshes only open changed dependencies at 350ms and reuses cached results across layers', async () => {
  const pending: (() => void)[] = [];
  const requests: { fieldPath: string; deps?: object; platform?: string }[] = [];
  const suggestions = vi.fn((_s, _p, body) => {
    requests.push(body);
    return new Promise<ReturnType<typeof ok>>(resolve => pending.push(() => resolve(ok({
      kind: 'scalar', status: 'ok', items: [{ title: 'pick ' + body.fieldPath, value: 'fast' }],
    }))));
  });
  setup({ ...fields, ...Object.fromEntries(['a', 'b', 'c'].map(key => [key, {
    type: 'string', title: key, suggestions: { provider: 'demo', hint: key, dependsOn: key === 'a' ? ['model'] : [] },
  }])) }, suggestions);
  const model = await screen.findByLabelText('Model');
  expect(requests).toHaveLength(0);
  for (const key of ['a', 'b', 'c']) fireEvent.focus(screen.getByLabelText(key));
  expect(requests.map(request => request.fieldPath)).toEqual(['a', 'b']);
  const picker = screen.getByRole('combobox', { name: 'a · Suggestions' });
  fireEvent.click(picker);
  const list = screen.getByRole('listbox');
  expect(list.textContent).toContain('Loading suggestions');
  expect(requests).toHaveLength(2);
  expect(model.matches(':disabled')).toBe(false);
  await act(async () => pending.shift()!());
  expect(requests).toHaveLength(3);
  expect(screen.getByRole('listbox')).toBe(list);
  expect(within(list).getByRole('option', { name: /pick a/ })).toBeTruthy();
  const flush = async () => { while (pending.length) await act(async () => pending.shift()!()); };
  await flush();
  vi.useFakeTimers();
  change(model, 'm');
  await act(() => vi.advanceTimersByTime(200));
  change(model, 'm2');
  await act(() => vi.advanceTimersByTime(349));
  expect(requests).toHaveLength(3);
  await act(() => vi.advanceTimersByTime(1));
  expect(requests).toHaveLength(4);
  expect(requests[3]).toMatchObject({ fieldPath: 'a', deps: { model: 'm2' } });
  await flush();
  vi.useRealTimers();
  click(/^Codex/);
  await screen.findByDisplayValue('special');
  expect(requests).toHaveLength(4);
  for (const key of ['a', 'b', 'c']) fireEvent.focus(screen.getByLabelText(key));
  await flush();
  expect(requests.filter(r => r.platform === 'codex')).toHaveLength(3);
  click(/^Shared settings/);
  expect(requests).toHaveLength(7);
  fireEvent.click(screen.getByRole('combobox', { name: 'a · Suggestions' }));
  expect(requests).toHaveLength(7);
  fireEvent.click(screen.getByRole('option', { name: /pick a/ }));
  expect(screen.getByDisplayValue('fast')).toBeTruthy();
});

it('shows the inapplicable hint only in the open popup and returns it to the field on close', async () => {
  setup({ model: { ...fields.model, suggestions: { provider: 'demo' } } },
    vi.fn(async () => ok({ kind: 'scalar', status: 'not-applicable', items: [] })));
  const picker = await screen.findByRole('combobox', { name: 'Model · Suggestions' });
  fireEvent.click(picker);
  const hint = await within(screen.getByRole('listbox')).findByText(/do not apply/);
  expect(screen.getAllByText(/do not apply/)).toEqual([hint]);
  fireEvent.keyDown(picker, { key: 'Escape' });
  expect(screen.getByText(/do not apply/).getAttribute('role')).toBe('status');
});

it('recovers from null and malformed candidates without losing static choices or manual input', async () => {
  const suggestions = vi.fn()
    .mockResolvedValueOnce(ok({ kind: 'scalar', status: 'ok', items: [null] }))
    .mockResolvedValueOnce(ok({ kind: 'scalar', status: 'ok', items: [{ title: 'Bad', set: { model: 'bad' } }] }))
    .mockResolvedValueOnce(ok({ kind: 'object', status: 'ok', items: [{ title: 'Wrong', unset: ['model'] }] }))
    .mockResolvedValue(ok({ kind: 'scalar', status: 'ok', items: [{ title: 'Fixed', value: 'fast' }] }));
  setup({ model: { ...fields.model, suggestions: { provider: 'demo' }, choices: { allowCustom: true,
    presets: [{ id: 'std', title: 'Standard', value: 'std' }] } } }, suggestions);
  fireEvent.click(await screen.findByRole('combobox', { name: 'Model · Suggestions' }));
  const list = within(screen.getByRole('listbox'));
  for (let i = 0; i < 3; i++) {
    await list.findByText(/currently unavailable/);
    expect(screen.getAllByText(/currently unavailable/)).toHaveLength(1);
    expect(list.getByRole('option', { name: /Standard/ })).toBeTruthy();
    expect(screen.getByLabelText('Model').matches(':disabled')).toBe(false);
    fireEvent.click(list.getByRole('button', { name: 'Retry' }));
  }
  expect(await list.findByRole('option', { name: /Fixed/ })).toBeTruthy();
  expect(suggestions).toHaveBeenCalledTimes(4);
});

it('offers a nonblocking retry and applies a combined object preview without opening a dialog', async () => {
  const suggestions = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(ok({
    status: 'ok', kind: 'object', items: [{ title: 'Preset', set: { model: 'quick' }, children: { items: [{ title: 'Large', set: { size: 7 } }] } }],
  }));
  setup({ settings: { type: 'object', title: 'Settings', default: { model: 'base', size: 3 },
    properties: { model: fields.model!, size: fields.size! }, suggestions: { provider: 'demo', targets: ['model', 'size'] } } }, suggestions);
  const trigger = await screen.findByRole('combobox', { name: 'Apply recommended preset' });
  expect(suggestions).not.toHaveBeenCalled();
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const list = screen.getByRole('listbox');
  await within(list).findByText(/Suggestions are currently unavailable/);
  expect(screen.getByDisplayValue('base').matches(':disabled')).toBe(false);
  expect(screen.queryByText(/Large/)).toBeNull();
  fireEvent.click(within(list).getByRole('button', { name: 'Retry' }));
  expect(suggestions.mock.calls[1][2]).toMatchObject({ refresh: true });
  expect((await within(list).findByRole('option', { name: /Preset · Large/ })).textContent).toContain('Size · 7');
  fireEvent.keyDown(trigger, { key: 'Enter' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByDisplayValue('quick')).toBeTruthy();
  expect(screen.getByDisplayValue('7')).toBeTruthy();
});

it('applies child clears over parent values while previewing only the surviving assignments', async () => {
  const suggestions = vi.fn(async () => ok({ status: 'ok', kind: 'object', items: [{
    title: 'Preset', set: { model: 'quick' }, unset: ['size', 'note'],
    children: { items: [{ title: 'Custom', set: { size: 7 }, unset: ['model', 'note'] }] },
  }] }));
  setup({ settings: { type: 'object', title: 'Settings', default: { model: 'base', size: 3, note: 'old' },
    properties: { model: fields.model!, size: fields.size!, note: { type: 'string', title: 'Note' } },
    suggestions: { provider: 'demo', targets: ['model', 'size', 'note'] } } }, suggestions);
  fireEvent.click(await screen.findByRole('combobox', { name: 'Apply recommended preset' }));
  const option = await screen.findByRole('option', { name: /Preset · Custom/ });
  expect(option.textContent).toContain('Size · 7');
  expect(option.textContent).not.toMatch(/Clear|Note|Model|quick/);
  fireEvent.click(option);
  click('JSON');
  expect(JSON.parse(editor().value).settings).toEqual({ size: 7 });
});

it('keeps explicit empty strings in JSON and cancels a clear when the mask is restored', async () => {
  const api = setup();
  await screen.findByLabelText('Model');
  click('JSON');
  change(editor(), JSON.stringify({ key: null, model: '', size: 3 }));
  change(editor(), JSON.stringify({ key: '[redacted]', model: '', size: 3 }));
  click('Save only');
  click('Confirm save only');
  await waitFor(() => expect(api.patchPluginConfig).toHaveBeenCalledOnce());
  expect(api.patchPluginConfig.mock.calls[0]![2].layers).toEqual({ common: { set: { model: '' } } });
  await act(async () => api.finish());
});

it('does not report a partial operation as saved if the config write never started', () => {
  const banner = buildReceiptBanner({ exitCode: 1, result: { schemaVersion: 2, command: null, status: 'partial',
    data: { configWrite: 'notStarted' }, diagnostics: [], nextActions: [] } }, 'save-only');
  expect(banner.savedOk).toBe(false);
  expect(banner.kind).toBe('error');
});

it('recovers a failed shared read after locale changes while editing an Agent', async () => {
  const api = setup();
  await screen.findByLabelText('Model');
  click(/^Codex/);
  change(await screen.findByDisplayValue('special'), 'local');
  api.getPluginConfig.mockRejectedValueOnce(new Error('offline'));
  api.view.rerender(<ConfigWorkspace {...api.props} locale="zh-CN" />);
  expect(screen.queryByLabelText('Model')).toBeNull();
  expect(await screen.findByText('无法加载此插件的配置定义')).toBeTruthy();
  click('重新加载');
  expect(await screen.findByDisplayValue('local')).toBeTruthy();
  expect(screen.getByText('已修改 1 个生效范围')).toBeTruthy();
});

it('explains an empty shared schema and still offers the Agent layers', async () => {
  setup({});
  expect(await screen.findByText('No shared settings. Choose an Agent to edit its settings.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Codex/ })).toBeTruthy();
});

it('keeps a disabled action during save checks and refreshes disconnected writes without replay', async () => {
  const api = setup();
  let release!: () => void;
  api.previewPluginConfigPatch.mockImplementationOnce(() => new Promise(resolve => {
    release = () => resolve(ok({ confirmation: { required: false, effects: [] } }));
  }));
  api.patchPluginConfig.mockRejectedValueOnce(new ApiClientError(0, 'streamDisconnected'));
  change(await screen.findByLabelText('Model'), 'changed');
  click('Save & apply');
  const modal = within(await screen.findByRole('dialog'));
  expect(modal.getByRole('progressbar', { name: 'Checking…' })).toBeTruthy();
  expect(modal.getByRole('button', { name: 'Checking…' }).matches(':disabled')).toBe(true);
  await act(async () => release());
  click('Confirm save & apply');
  fireEvent.click(await modal.findByRole('button', { name: 'Refresh & check status' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.props.onRefreshPlugins).toHaveBeenCalledOnce();
  expect(api.patchPluginConfig).toHaveBeenCalledOnce();
});

it('replaces presets with live choices, preserving custom input and recovering from empty, inapplicable and failed responses', async () => {
  const live = ok({ kind: 'scalar', status: 'ok', items: [{ title: 'Turbo', value: 'turbo', description: 'Low latency' }] });
  const suggestions = vi.fn().mockResolvedValueOnce(live).mockResolvedValueOnce(ok({ kind: 'scalar', status: 'ok', items: [] }))
    .mockResolvedValueOnce(ok({ kind: 'scalar', status: 'not-applicable', items: [] })).mockRejectedValueOnce(new Error()).mockResolvedValue(live);
  setup({ model: { ...fields.model, suggestions: { provider: 'demo' }, choices: { allowCustom: true,
    presets: [{ id: 'std', title: 'Standard', value: 'std' }] } } }, suggestions);
  const hint = /not in the current suggestions/i;
  await screen.findByLabelText('Model');
  expect(screen.queryByText(hint)).toBeNull();
  const picker = () => screen.getByRole('combobox', { name: 'Model · Suggestions' });
  fireEvent.click(picker());
  expect(screen.getByRole('option', { name: /Standard/ })).toBeTruthy();
  expect(screen.getByRole('listbox').textContent).toContain('Loading suggestions');
  await screen.findByText(hint);
  expect(screen.queryByText('Standard')).toBeNull();
  const turbo = screen.getByRole('option', { name: 'Turbo turbo' });
  expect(turbo.textContent).not.toContain('Low latency');
  fireEvent.click(turbo);
  expect(screen.queryByText(hint)).toBeNull();
  change(screen.getByDisplayValue('turbo'), 'mine');
  expect(screen.getByText(hint)).toBeTruthy();
  for (const message of [/No suggestions/, /do not apply/, /currently unavailable/]) {
    click('Refresh suggestions');
    await screen.findByText(message);
    fireEvent.click(picker());
    expect(screen.getByRole('option', { name: /Standard/ })).toBeTruthy();
    expect(screen.queryByText('Turbo')).toBeNull();
    fireEvent.keyDown(picker(), { key: 'Escape' });
    expect(screen.getByDisplayValue('mine').matches(':disabled')).toBe(false);
  }
  // Reopening after failure retries instead of retaining the failed response.
  await screen.findByText(hint);
  expect(suggestions).toHaveBeenCalledTimes(5);
  click('Refresh suggestions');
  await screen.findByText(hint);
  fireEvent.click(picker());
  expect(screen.getAllByRole('option')).toHaveLength(1);
  expect(screen.getByText('Turbo')).toBeTruthy();
});

it('reviews nested fields and keyed array edits in human terms and copies only a redacted patch', async () => {
  const item: ConfigSchemaField = { type: 'object', properties: {
    id: { type: 'string' }, enabled: { type: 'boolean', title: 'Enabled' },
    mode: { type: 'string', title: 'Mode', choices: { allowCustom: false, presets: [
      { id: 'std', title: 'Standard', value: 'std' }, { id: 'pro', title: 'Advanced', value: 'pro' },
    ] } },
  } };
  setup({ token: { type: 'string', title: 'Key', sensitive: true },
    settings: { type: 'object', title: 'Settings', default: { entries: [
      { id: 'old' }, { id: 'keep', mode: 'std', enabled: true },
    ], untouched: 'same' }, properties: {
      untouched: { type: 'string', title: 'Unmodified' }, entries: { type: 'array', title: 'Entries', items: item },
    } } });
  const copy = vi.fn(async (_value: string) => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  try {
    fireEvent.click(await screen.findByRole('button', { name: 'JSON' }));
    const settings = { entries: [{ id: 'keep', mode: 'pro', enabled: true }, { id: 'new' }], untouched: 'same' };
    change(editor(), JSON.stringify({ settings, token: 'hidden-input' }));
    click('Save only');
    const review = within(screen.getByRole('dialog'));
    for (const title of ['Standard', 'Advanced', '+ Added', '~ Changed', '- Removed', 'Add access key']) {
      expect(review.getAllByText(title).length).toBeGreaterThan(0);
    }
    expect(review.queryByText('Unmodified')).toBeNull();
    expect(review.queryByText('Enabled')).toBeNull();
    expect(screen.getByRole('dialog').textContent).not.toContain('hidden-input');
    fireEvent.click(review.getByText(/JSON patch/));
    fireEvent.click(review.getByRole('button', { name: 'Copy' }));
    expect(JSON.parse(copy.mock.calls[0]![0]).layers.common.set).toEqual({ settings, token: '[redacted]' });
    await review.findByText('Copied');
  } finally { Reflect.deleteProperty(navigator, 'clipboard'); }
});

it('masks a pasted key even while the JSON is incomplete and keeps invalid text out of the clipboard', async () => {
  setup();
  fireEvent.click(await screen.findByRole('button', { name: 'JSON' }));
  change(editor(), '{"key":"private-fragment",');
  expect(editor().value).not.toContain('private-fragment');
  expect(editor().value).toContain('[redacted]');
  expect(screen.getByRole('button', { name: 'Copy current location' }).matches(':disabled')).toBe(true);
  expect(screen.getByRole('button', { name: 'Copy by location' }).matches(':disabled')).toBe(true);
  click('Restore last valid JSON');
  expect(JSON.parse(editor().value).model).toBe('base');
});

it('keeps an explicit empty choice distinct from an unset optional field', async () => {
  setup({ choice: { type: 'string', title: 'Choice', choices: { allowCustom: false, presets: [
    { id: 'empty', value: '', title: 'Empty' }, { id: 'other', value: 'other', title: 'Other' },
  ] } } });
  const picker = await screen.findByRole('combobox', { name: 'Choice' });
  fireEvent.click(picker);
  fireEvent.click(screen.getByRole('option', { name: 'Empty' }));
  expect(picker.textContent).toBe('Empty');
  click('JSON');
  expect(JSON.parse(editor().value)).toEqual({ choice: '' });
});

it('clears live choices on save without probing again until reopened', async () => {
  const suggestions = vi.fn(async () => ok({ kind: 'scalar', status: 'ok', items: [{ title: 'Next', value: 'next' }] }));
  const api = setup({ model: { ...fields.model, suggestions: { provider: 'demo' } } }, suggestions);
  const open = async () => fireEvent.click(await screen.findByRole('combobox', { name: 'Model · Suggestions' }));
  await open();
  fireEvent.click(await screen.findByRole('option', { name: /Next/ }));
  click('Save only');
  expect(screen.getByRole('dialog').textContent).toMatch(/next/i);
  click('Confirm save only');
  await waitFor(() => expect(api.patchPluginConfig).toHaveBeenCalledOnce());
  await act(async () => api.finish());
  fireEvent.click(within(screen.getByRole('dialog')).getAllByRole('button', { name: 'Close' })[0]);
  expect(suggestions).toHaveBeenCalledOnce();
  await open();
  expect(suggestions).toHaveBeenCalledTimes(2);
});

it('localizes the removed setting mask without changing the undo value', async () => {
  const { view, props } = setup(fields, undefined, true);
  view.rerender(<ConfigWorkspace {...props} locale="zh-CN" />);
  expect(await screen.findByText('legacy')).toBeTruthy();
  expect(screen.getByText('[已脱敏]')).toBeTruthy();
  click('清除此项');
  click('撤销清除');
  expect(screen.queryByText('[redacted]')).toBeNull();
  expect(screen.getByRole('button', { name: '仅保存' }).matches(':disabled')).toBe(true);
  click('清除此项');
  click('保存并生效');
  const review = within(await screen.findByRole('dialog'));
  fireEvent.click(await review.findByRole('button', { name: '确认保存并生效' }));
  expect(await review.findByText('有效配置未发生变化，无需重新同步。')).toBeTruthy();
});

it('clears removed settings only on request and reviews masked unsets across locations', async () => {
  const api = setup(fields, undefined, true);
  await screen.findByLabelText('Model');
  expect(screen.getByText('legacy')).toBeTruthy();
  expect(screen.getByText('[redacted]')).toBeTruthy();
  click('Clear this item');
  click('Undo clear');
  expect(screen.getByRole('button', { name: 'Save only' }).matches(':disabled')).toBe(true);
  click('Clear this item');
  click(/^Codex/);
  await screen.findByDisplayValue('special');
  click('Clear this item');
  expect(screen.getByText('2 locations changed')).toBeTruthy();
  click('Save & apply');
  const review = within(await screen.findByRole('dialog'));
  expect(await review.findAllByText(/Clear removed setting · legacy/)).toHaveLength(2);
  click('Confirm save & apply');
  expect(api.patchPluginConfig.mock.calls[0][2].layers).toEqual({
    common: { unset: ['legacy'] }, platforms: { codex: { unset: ['legacy'] } },
  });
  expect(await review.findByText('Effective settings did not change, so no Agent sync was needed.')).toBeTruthy();
});

it('allows deleting and restoring masked removed settings in JSON mode while still rejecting edits or unknown keys', async () => {
  const api = setup(fields, undefined, true);
  const copy = vi.fn(async (_value: string) => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  try {
    await screen.findByLabelText('Model');
    click('JSON');
    const initial = JSON.parse(editor().value);
    expect(initial).toEqual({ model: 'base', key: '[redacted]', size: 3, legacy: '[redacted]' });
    for (const invalid of [
      { ...initial, legacy: 'overwrite' },
      { ...initial, legacy: '' },
      { ...initial, unknownKey: null },
      { ...initial, unknownKey: '[redacted]' },
    ]) {
      change(editor(), JSON.stringify(invalid));
      expect(screen.getByRole('alert').textContent).toContain('Check field names and the selected location.');
      expect(screen.getByRole('button', { name: 'Save only' }).matches(':disabled')).toBe(true);
    }
    click('Restore last valid JSON');
    expect(JSON.parse(editor().value)).toEqual(initial);
    // Delete stale key in single-layer JSON
    const { legacy: _removed, ...withoutLegacy } = initial;
    change(editor(), JSON.stringify(withoutLegacy));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save only' }).matches(':disabled')).toBe(false);
    click('Copy current location');
    expect(JSON.parse(copy.mock.calls[0]![0])).toEqual(withoutLegacy);
    // Switching to Form reflects pending clear; switching back to JSON and restoring the mask cancels clear
    click('Form');
    expect(screen.getByRole('button', { name: 'Undo clear' })).toBeTruthy();
    click('JSON');
    expect(JSON.parse(editor().value)).toEqual(withoutLegacy);
    change(editor(), JSON.stringify(initial));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: 'Save only' }).matches(':disabled')).toBe(true);
    // All-locations JSON: delete in Shared settings, set null in Codex, leave Claude Code untouched
    click('All locations');
    const all = JSON.parse(editor().value);
    expect(all['Shared settings'].legacy).toBe('[redacted]');
    expect(all.Codex.legacy).toBe('[redacted]');
    expect(all['Claude Code'].legacy).toBe('[redacted]');
    delete all['Shared settings'].legacy;
    all.Codex.legacy = null;
    change(editor(), JSON.stringify(all));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('2 locations changed')).toBeTruthy();
    click('Save & apply');
    const review = within(await screen.findByRole('dialog'));
    expect(await review.findAllByText(/Clear removed setting · legacy/)).toHaveLength(2);
    click('Confirm save & apply');
    await waitFor(() => expect(api.patchPluginConfig).toHaveBeenCalledOnce());
    expect(api.patchPluginConfig.mock.calls[0]![2].layers).toEqual({
      common: { unset: ['legacy'] }, platforms: { codex: { unset: ['legacy'] } },
    });
  } finally { Reflect.deleteProperty(navigator, 'clipboard'); }
});
