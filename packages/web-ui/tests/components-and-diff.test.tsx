import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createApiClient, type ApiClient } from '../src/api/apiClient.ts';
import { ScalarFieldControl, SetFieldControl } from '../src/features/config/FieldRenderers.tsx';
import { SuggestionsContext } from '../src/features/config/InlineSuggestions.tsx';
import { ProfileDiff } from '../src/features/profiles/ProfileDiff.tsx';
import { CustomSelect } from '../src/components/CustomSelect.tsx';
import { PathPopover } from '../src/components/PathPopover.tsx';
import { buildStructuredDiffNodes, ConfigDiffView } from '../src/features/config/ConfigDiffView.tsx';
import { TechnicalDetails } from '../src/features/lifecycle/OperationFeedback.tsx';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function clipboard() {
  const writeText = vi.fn(async (_text: string) => {});
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  return writeText;
}

it('copies exactly the displayed JSON without closing details and resets the feedback', async () => {
  vi.useFakeTimers();
  const write = clipboard();
  const outer = vi.fn();
  render(<div onClick={outer}><TechnicalDetails locale="en" value={{ ok: true }} /></div>);
  const summary = screen.getByText('View technical details');
  fireEvent.click(summary);
  outer.mockClear();
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Copy' })); });
  const details = summary.closest('details')!;
  expect(details.open).toBe(true);
  expect(details.querySelector('pre')?.textContent).toBe('{\n  "ok": true\n}');
  expect(write).toHaveBeenCalledWith(details.querySelector('pre')?.textContent);
  expect(outer).not.toHaveBeenCalled();
  expect(screen.getByText('Copied')).toBeTruthy();
  act(() => { vi.advanceTimersByTime(3000); });
  expect(screen.getByText('Copy')).toBeTruthy();
});

it.each([
  { type: 'boolean', value: false },
  { type: 'number', value: 0 },
] as const)('shows and picks a falsy $type suggestion without losing its type', ({ type, value }) => {
  const change = vi.fn();
  render(<SuggestionsContext.Provider value={() => ({
    load: vi.fn(), setOpen: vi.fn(), state: { status: 'ok', kind: 'scalar', items: [{ title: 'Off', value }] },
  })}>
    <ScalarFieldControl fieldPath="limit" field={{ type, suggestions: { provider: 'limits' } }}
      value={undefined} label="Limit" locale="en" localValues={{}} externalPluginValues={{}} onChange={change} />
  </SuggestionsContext.Provider>);
  fireEvent.click(screen.getByRole('combobox', { name: /Suggestions/ }));
  const option = screen.getByRole('option');
  expect(option.querySelector('code')?.textContent).toBe(String(value));
  fireEvent.click(option);
  expect(change).toHaveBeenCalledWith(value);
});

it('shows compact model IDs for a set and applies the original array', () => {
  const change = vi.fn();
  const value = ['gpt-6.3-astra', 'gpt-6-luna'];
  render(<SuggestionsContext.Provider value={() => ({
    load: vi.fn(), setOpen: vi.fn(), state: { status: 'ok', kind: 'set', items: [
      { title: 'Models', value, description: 'Reasoning efforts', recommended: true },
    ] },
  })}>
    <SetFieldControl fieldPath="models" label="Models" locale="en" value={[]} onChange={change}
      field={{ type: 'set', items: { type: 'string' }, suggestions: { provider: 'models' } }} />
  </SuggestionsContext.Provider>);
  fireEvent.click(screen.getByRole('combobox'));
  const option = screen.getByRole('option');
  expect(option.querySelector('code')?.textContent).toBe('gpt-6.3-astra,gpt-6-luna');
  expect(option.textContent).toBe('Modelsgpt-6.3-astra,gpt-6-lunaRecommended');
  fireEvent.click(option);
  expect(change).toHaveBeenCalledWith(value);
});

it.each(['fixed', 'empty', 'error'])('keeps static policy descriptions for %s choices', mode => {
  const fixed = mode === 'fixed';
  render(<SuggestionsContext.Provider value={() => fixed ? undefined : {
    load: vi.fn(), setOpen: vi.fn(), state: mode === 'error' ? 'error' : { status: 'ok', items: [] },
  }}>
    <ScalarFieldControl fieldPath="policy" field={{
      type: 'string', suggestions: fixed ? undefined : { provider: 'policies' },
      choices: { allowCustom: !fixed, presets: [
        { id: 'auto', title: 'Auto', value: 'auto', description: 'Follow host policy' },
      ] },
    }} value={undefined} label="Policy" locale="en" localValues={{}} externalPluginValues={{}} onChange={vi.fn()} />
  </SuggestionsContext.Provider>);
  fireEvent.click(screen.getByRole('combobox'));
  expect(screen.getByRole('option', { name: /Follow host policy/ }).querySelector('code')).toBeNull();
});

it('navigates enabled options in the dialog portal and restores focus on commit or Escape', () => {
  const change = vi.fn();
  render(<dialog open><div style={{ overflow: 'hidden' }}>
    <CustomSelect options={[
      { value: 'a', label: 'A', description: 'First', badge: 'Free' },
      { value: 'b', label: 'B', disabled: true },
      { value: 'c', label: 'C' },
    ]} value="a" ariaLabel="Plan" onChange={change} />
  </div></dialog>);
  const trigger = screen.getByRole('combobox', { name: 'Plan' });
  const press = (key: string) => fireEvent.keyDown(trigger, { key });
  trigger.focus();
  press(' ');
  const list = screen.getByRole('listbox', { name: 'Plan' });
  expect(list.parentElement).toBe(screen.getByRole('dialog'));
  expect(trigger.getAttribute('aria-expanded')).toBe('true');
  const [a, b, c] = screen.getAllByRole('option');
  expect(a.getAttribute('aria-selected')).toBe('true');
  expect(a.textContent).toMatch(/First/);
  expect(a.textContent).toMatch(/Free/);
  fireEvent.click(b);
  expect(change).not.toHaveBeenCalled();
  for (const [key, expected] of [['ArrowDown', c], ['ArrowUp', a], ['End', c], ['Home', a]] as const) {
    press(key);
    expect(trigger.getAttribute('aria-activedescendant')).toBe(expected.id);
  }
  press('ArrowDown');
  press('Enter');
  expect(change).toHaveBeenCalledWith('c');
  expect(document.activeElement).toBe(trigger);
  press('ArrowUp');
  press('Escape');
  expect(change).toHaveBeenCalledTimes(1);
  expect(trigger.getAttribute('aria-expanded')).toBe('false');
  expect(document.activeElement).toBe(trigger);
});

it('copies individual paths outside clipping containers and returns focus on dismissal', async () => {
  const write = clipboard();
  render(<div style={{ overflow: 'hidden' }}>
    <PathPopover locale="zh-CN" items={[{ label: 'A', path: '/one' }, { label: 'B', path: '/two' }]} />
  </div>);
  const trigger = screen.getByRole('button', { name: '查看路径' });
  fireEvent.click(trigger);
  const panel = screen.getByRole('dialog');
  expect(panel.parentElement).toBe(document.body);
  expect(panel.textContent).toContain('/one');
  fireEvent.click(screen.getAllByRole('button', { name: '复制' })[1]);
  expect(await screen.findByText('已复制')).toBeTruthy();
  expect(screen.getByText('复制')).toBeTruthy();
  expect(write).toHaveBeenCalledWith('/two');
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  fireEvent.click(trigger);
  fireEvent.click(document.body);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it('renders changed keys, choice titles, booleans and the actual destination after clearing', () => {
  const nodes = buildStructuredDiffNodes([{
    key: 'task', oldValue: { mode: 'a', enabled: false, keep: 2 }, newValue: { mode: 'b', enabled: true, keep: 2 },
    field: { type: 'object', title: 'Task', properties: {
      mode: { type: 'string', choices: { allowCustom: true, presets: [{ id: 'a', value: 'a', title: 'Auto' }] } },
    } },
  }, {
    key: 'speed', field: { type: 'string', oneOf: [{ const: 's', title: 'Slow' }] },
    oldValue: 's', newValue: 's', op: 'unset', fallbackNote: 'Uses shared settings',
  }, {
    key: 'quality', field: { type: 'number', enum: [{ value: 0, label: 'Low' }] }, newValue: 0,
  }], 'en');
  expect(nodes).toMatchObject([
    { kind: 'object', unchangedCount: 1, children: [
      { key: 'mode', oldDisplay: 'Auto', newDisplay: 'b' },
      { key: 'enabled', oldDisplay: 'Off', newDisplay: 'On' },
    ] },
    { kind: 'scalar', op: 'unset', oldDisplay: 'Slow' },
    { kind: 'scalar', op: 'add', newDisplay: 'Low' },
  ]);
  render(<ConfigDiffView locale="en" nodes={nodes} />);
  expect(screen.getByText('Uses shared settings')).toBeTruthy();
  expect(screen.getByText('1 unchanged')).toBeTruthy();
  expect(screen.queryByText('keep')).toBeNull();
});

it('pairs array entries by identity, skips unchanged children and falls back to position', () => {
  const stable = { executor: 'local', model: 'fast' };
  const [node] = buildStructuredDiffNodes([{
    key: 'rows',
    oldValue: [{ id: 'a', name: 'before' }, stable, { name: 'old' }, { v: 1 }, { name: 'same' }],
    newValue: [stable, { name: 'same' }, { id: 'a', name: 'after' }, { v: 2 }, { name: 'new' }],
  }], 'zh-CN');
  expect(node).toMatchObject({
    kind: 'array', unchangedCount: 2, items: [
      { op: 'change', label: 'a', children: [{ key: 'name' }] },
      { op: 'change', children: [{ key: 'v' }] },
      { op: 'add', label: 'new' },
      { op: 'remove', label: 'old' },
    ],
  });
});

it('redacts all three secret actions including nested data in both the preview and clipboard', async () => {
  const write = clipboard();
  const field = { type: 'string', sensitive: true } as const;
  const changes = [
    { key: 'a', field, newValue: 'private1' },
    { key: 'b', field, oldValue: 'private2', newValue: 'private3' },
    { key: 'c', field, oldValue: 'private4' },
    { key: 'rows', field: { type: 'array', items: { type: 'object', properties: { name: field } } },
      newValue: [{ name: 'private5', count: 1 }] },
  ] as const;
  const nodes = buildStructuredDiffNodes(changes, 'zh-CN');
  expect(nodes.slice(0, 3).map(node => node.kind === 'scalar' && node.sensitive)).toEqual(['add', 'replace', 'clear']);
  expect(JSON.stringify(nodes)).not.toContain('private');
  render(<ConfigDiffView locale="zh-CN" nodes={nodes} patch={changes} />);
  expect(document.body.textContent).not.toContain('private');
  expect(document.body.textContent).toMatch(/新增密钥.*替换密钥.*清除密钥/);
  fireEvent.click(screen.getByText(/查看技术详情/));
  fireEvent.click(screen.getByRole('button', { name: '复制' }));
  await screen.findByText('已复制');
  expect(JSON.parse(write.mock.calls[0][0])).toEqual({
    set: { a: '[redacted]', b: '[redacted]', rows: [{ name: '[redacted]', count: 1 }] }, unset: ['c'],
  });
});

it('keeps the list on screen and dismisses on outside pointer press without committing', () => {
  const onChange = vi.fn();
  const props = { ariaLabelledBy: 'label', placeholder: 'Pick', value: '', onChange,
    options: [{ value: 'plan', label: 'Plan' }] };
  const { rerender } = render(<><span id="label">Billing</span><CustomSelect {...props} /></>);
  const trigger = screen.getByRole('combobox', { name: 'Billing' });
  expect(trigger.textContent).toBe('Pick');
  const top = window.innerHeight - 32;
  vi.spyOn(trigger, 'getBoundingClientRect').mockReturnValue(new DOMRect(window.innerWidth - 48, top, 44, 32));
  fireEvent.click(trigger);
  const list = screen.getByRole('listbox', { name: 'Billing' });
  expect(list.parentElement).toBe(document.body);
  expect(parseFloat(list.style.bottom)).toBeGreaterThanOrEqual(32);
  expect(parseFloat(list.style.left) + parseFloat(list.style.width)).toBeLessThanOrEqual(window.innerWidth);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole('listbox')).toBeNull();
  expect(document.activeElement).toBe(trigger);
  expect(onChange).not.toHaveBeenCalled();
  rerender(<CustomSelect {...props} disabled />);
  expect(screen.getByRole('combobox').matches(':disabled')).toBe(true);
});

it('uses the schema key for commands and exposes an order-only change in review', () => {
  const field = { type: 'array', validation: { uniqueBy: 'key' }, items: { type: 'object' } } as const;
  const first = { key: 'codex', speed: 1 };
  const second = { key: 'pi', speed: 2 };
  const nodes = buildStructuredDiffNodes([{ key: 'commands', field, oldValue: [first, second],
    newValue: [second, first] }], 'en');
  expect(nodes).toMatchObject([{ kind: 'array', items: [
    { op: 'change', label: 'pi', summary: '#2 → #1' }, { op: 'change', label: 'codex', summary: '#1 → #2' },
  ] }]);
});

it('waits for the matching profile schema before pairing items and falls back on missing sources', async () => {
  type Config = Awaited<ReturnType<ApiClient['getPluginConfig']>>;
  let resolveSchema!: (config: Config) => void;
  const pending = new Promise<Config>(resolve => { resolveSchema = resolve; });
  const getPluginConfig = vi.fn<ApiClient['getPluginConfig']>().mockReturnValueOnce(pending)
    .mockRejectedValueOnce(new Error('offline'));
  const apiClient = { ...createApiClient({ getToken: () => null }), getPluginConfig };
  const props = {
    apiClient, pluginDisplayNames: new Map<string, string>(), activeContext: 'user' as const,
    diffs: [{
      pluginId: 'team/demo', layer: 'common' as const, kind: 'change' as const, fieldKey: 'rawCommands',
      currentValue: [{ key: 'alpha', speed: 1 }, { key: 'beta' }],
      targetValue: [{ key: 'alpha', speed: 2 }, { key: 'gamma', token: '[redacted]' }],
    }],
  };
  const { container, rerender } = render(<ProfileDiff {...props} locale="en" />);
  expect(container.textContent).not.toMatch(/rawCommands|#[12]/);
  expect(screen.getByRole('status').textContent).toBe('Computing live differences…');
  const schema = { exitCode: 0, result: { schemaVersion: 2 as const, command: null, status: 'success' as const,
    diagnostics: [], nextActions: [], data: { fields: {
      rawCommands: { title: 'Command list', type: 'array', validation: { uniqueBy: 'key' }, items: { type: 'object' } },
    } } } };
  await act(async () => { resolveSchema({ schema, get: schema }); });
  expect(screen.getByText('Command list')).toBeTruthy();
  expect(container.textContent).not.toMatch(/#[12]/);
  for (const label of ['~ Changedalpha', '- Removedbeta', '+ Addedgamma']) expect(container.textContent).toContain(label);

  rerender(<ProfileDiff {...props} locale="zh-CN" />);
  expect(container.textContent).not.toMatch(/Command list|rawCommands|#[12]/);
  expect(screen.getByRole('status')).toBeTruthy();
  expect(await screen.findByText('rawCommands')).toBeTruthy();
  expect(screen.queryByRole('status')).toBeNull();
  expect(container.textContent).toContain('[redacted]');
});

it.each(['ArrowDown', 'Enter', ' '])('opens empty recommendations via %s and keeps the same popup through loading and recovery', key => {
  const onOpenChange = vi.fn();
  const onChange = vi.fn();
  const props = { allowEmptyOpen: true, options: [], value: '', onChange, onOpenChange, ariaLabel: 'Models' };
  const { rerender } = render(<CustomSelect {...props} loading statusMessage="Loading" />);
  const trigger = screen.getByRole('combobox');
  expect(trigger.matches(':disabled')).toBe(false);
  fireEvent.keyDown(trigger, { key });
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(true);
  const popup = screen.getByRole('listbox');
  expect(popup.textContent).toContain('Loading');
  fireEvent.keyDown(trigger, { key: 'Enter' });
  expect(onChange).not.toHaveBeenCalled();
  rerender(<CustomSelect {...props} options={[{ value: 'm', label: 'Model' }]} />);
  expect(screen.getByRole('listbox')).toBe(popup);
  expect(onOpenChange).toHaveBeenCalledOnce();
  fireEvent.keyDown(trigger, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledWith('m');
  expect(onOpenChange.mock.calls).toEqual([[true], [false]]);
  rerender(<CustomSelect {...props} disabled />);
  expect(trigger.matches(':disabled')).toBe(true);
});
