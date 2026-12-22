import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from './test-utils.tsx';
import type { ApiClient, ProgressListener } from '../src/api/apiClient.ts';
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
function setup(schema = fields, suggestions: ReturnType<typeof vi.fn> = vi.fn(async () => ok({ items: [] }))) {
  let finish!: () => void;
  const patchPluginConfig = vi.fn((_s, _p, _body, _signal, progress: ProgressListener) => {
    progress({ operationId: 'save', operationKind: 'config', protocol: 'aw.progress.v1', event: 'progress',
      stage: 'deliver', status: 'running', target: 'codex', current: 1, total: 2 });
    return new Promise(resolve => { finish = () => resolve(ok({ configWrite: 'succeeded' })); });
  });
  const previewPluginConfigPatch = vi.fn(async () => ok({ confirmation: { required: true, effects: [
    { code: 'replaceSharedOutput', impact: 'shared', message: 'technical' },
  ] } }));
  const apiClient = {
    getPluginConfig: vi.fn(async (_s, _n, _q, _l, platform) => ({
      schema: ok({ fields: schema, configurableLayers: ['common', 'codex', 'claude'] }),
      get: ok({ fields: [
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
  click('Restore inherited');
  expect(screen.getByDisplayValue('shared-new')).toBeTruthy();
  click(/^Claude Code/);
  change(await screen.findByLabelText('Model'), 'local');
  click(/^Shared settings/);
  expect((await screen.findByLabelText('New value') as HTMLInputElement).value).toBe('test-only-value');
  expect(screen.getByText('3 layers changed')).toBeTruthy();
  click('Save & apply');
  const dialog = await screen.findByRole('dialog');
  const review = within(dialog);
  expect(await review.findByText('Additional impact')).toBeTruthy();
  expect(review.getByText('Inherits shared settings: shared-new')).toBeTruthy();
  expect(review.getByText('New override')).toBeTruthy();
  expect(review.getByText('Replace with new value')).toBeTruthy();
  expect(review.getByText(/JSON patch/).closest('details')?.open).toBe(false);
  expect(dialog.textContent).not.toContain('test-only-value');
  expect(api.patchPluginConfig).not.toHaveBeenCalled();
  click('Confirm save & apply');
  expect(await review.findByRole('progressbar', { name: /Codex/ })).toBeTruthy();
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
  const copy = vi.fn(async () => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: copy } });
  try {
    change(await screen.findByLabelText('Model'), 'edited');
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
    click('Copy JSON');
    expect(JSON.parse(copy.mock.calls.flat().join(''))).toEqual({ ...initial, model: 'json' });
    click('All layers');
    const all = JSON.parse(editor().value);
    expect(all['Claude Code'].model).toBe('json');
    all.Codex.size = 9;
    change(editor(), JSON.stringify(all));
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

it('preloads only two probes, refreshes only changed dependencies at 350ms and reuses cached results across layers', async () => {
  const pending: (() => void)[] = [];
  const requests: { fieldPath: string; deps?: object; platform?: string }[] = [];
  const suggestions = vi.fn((_s, _p, body) => {
    requests.push(body);
    return new Promise<ReturnType<typeof ok>>(resolve => pending.push(() => resolve(ok({
      status: 'ok', items: [{ title: 'pick ' + body.fieldPath, value: 'fast' }],
    }))));
  });
  setup({ ...fields, ...Object.fromEntries(['a', 'b', 'c'].map(key => [key, {
    type: 'string', title: key, suggestions: { provider: 'demo', dependsOn: key === 'a' ? ['model'] : [] },
  }])) }, suggestions);
  const model = await screen.findByLabelText('Model');
  expect(requests).toHaveLength(2);
  expect(model.matches(':disabled')).toBe(false);
  await act(async () => pending.shift()!());
  expect(requests).toHaveLength(3);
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
  await flush();
  expect(requests.filter(r => r.platform === 'codex')).toHaveLength(3);
  click(/^Shared settings/);
  expect(requests).toHaveLength(7);
  click('pick a');
  expect(screen.getByDisplayValue('fast')).toBeTruthy();
});

it('offers a nonblocking retry and applies a combined object preview without opening a dialog', async () => {
  const suggestions = vi.fn().mockRejectedValueOnce(new Error('timeout')).mockResolvedValue(ok({
    items: [{ title: 'Preset', set: { model: 'quick' }, children: { items: [{ title: 'Large', set: { size: 7 } }] } }],
  }));
  setup({ settings: { type: 'object', title: 'Settings', default: { model: 'base', size: 3 },
    properties: { model: fields.model!, size: fields.size! }, suggestions: { provider: 'demo', targets: ['model', 'size'] } } }, suggestions);
  await screen.findByText(/Suggestions are currently unavailable/);
  expect(screen.getByDisplayValue('base').matches(':disabled')).toBe(false);
  click('Refresh suggestions');
  await screen.findByText(/Large/);
  click('Apply combination');
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(screen.getByDisplayValue('quick')).toBeTruthy();
  expect(screen.getByDisplayValue('7')).toBeTruthy();
});

it('applies child clears over parent values and previews each cleared key once', async () => {
  const suggestions = vi.fn(async () => ok({ items: [{
    title: 'Preset', set: { model: 'quick' }, unset: ['size', 'note'],
    children: { items: [{ title: 'Custom', set: { size: 7 }, unset: ['model', 'note'] }] },
  }] }));
  setup({ settings: { type: 'object', title: 'Settings', default: { model: 'base', size: 3, note: 'old' },
    properties: { model: fields.model!, size: fields.size!, note: { type: 'string', title: 'Note' } },
    suggestions: { provider: 'demo', targets: ['model', 'size', 'note'] } } }, suggestions);
  await screen.findByText(/Preset · Custom/);
  expect(screen.getAllByText('Clear · Note')).toHaveLength(1);
  expect(screen.getByText('Clear · Model')).toBeTruthy();
  click('Apply combination');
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
  expect(screen.getByText('已修改 1 个配置层')).toBeTruthy();
});

it('explains an empty shared schema and still offers the Agent layers', async () => {
  setup({});
  expect(await screen.findByText('No shared settings. Choose an Agent to edit its settings.')).toBeTruthy();
  expect(screen.getByRole('button', { name: /^Codex/ })).toBeTruthy();
});
