import { cleanup, render } from 'ink-testing-library';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalizePluginConfigValueForSchema,
  validatePluginConfigValue,
  type PluginConfigObjectField,
  type PluginConfigSetField,
} from '@lesliechan721/aw-plugin-core';

import { ConfigSetEditor } from '../../src/tui/config-set-editor.js';
import { applyObjectSuggestionPatch } from '../../src/tui/config-object-suggestions.js';
import { configValuesEqual } from '../../src/tui/model.js';
import { projectConfigSuggestionsResponse } from '../../src/utils/plugin-config-suggestion-runner.js';

afterEach(() => { cleanup(); vi.clearAllMocks(); });

async function turn(): Promise<void> {
  for (let index = 0; index < 4; index += 1) await new Promise((resolve) => setImmediate(resolve));
}
const down = '\u001b[B';
const enter = '\r';

const tiersDefinition: PluginConfigSetField = {
  type: 'set',
  title: '能力档位',
  items: {
    type: 'string',
    choices: {
      allowCustom: false,
      presets: [
        { id: 'fast', title: 'Fast', value: 'fast' },
        { id: 'standard', title: 'Standard', value: 'standard' },
        { id: 'strong', title: 'Strong', value: 'strong' },
      ],
    },
  },
  validation: { minItems: 1 },
};

const effortsDefinition: PluginConfigSetField = {
  type: 'set',
  title: '推理强度',
  items: {
    type: 'string',
    choices: {
      allowCustom: true,
      presets: [
        { id: 'low', title: 'Low', value: 'low' },
        { id: 'medium', title: 'Medium', value: 'medium' },
        { id: 'high', title: 'High', value: 'high' },
      ],
    },
  },
  suggestions: { provider: 'executor-efforts' },
};

describe('ConfigSetEditor and mixed set suggestions', () => {
  it('toggles closed preset options with Space on one screen, confirms canonical order, and hides custom/array controls', async () => {
    const onConfirm = vi.fn(() => true);
    const onCancel = vi.fn();
    const ui = render(
      <ConfigSetEditor
        definition={tiersDefinition}
        value={['strong']}
        columns={80}
        rowBudget={16}
        active
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    await turn();
    const initial = ui.lastFrame() ?? '';
    expect(initial).toContain('[ ] Fast');
    expect(initial).toContain('[x] Strong');
    expect(initial).not.toContain('添加自定义项');
    expect(initial).not.toContain('上移');
    expect(initial).not.toContain('下移');

    // Toggle Fast on (focus starts at 0) then confirm with Enter.
    ui.stdin.write(' ');
    await turn();
    expect(ui.lastFrame()).toContain('[x] Fast');
    ui.stdin.write(enter);
    await turn();
    expect(onConfirm).toHaveBeenCalledWith(['fast', 'strong']);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('supports custom element input, suggestion ordering, refresh, and Esc cancel', async () => {
    const onConfirm = vi.fn(() => true);
    const onCancel = vi.fn();
    const refresh = vi.fn();
    const ui = render(
      <ConfigSetEditor
        definition={effortsDefinition}
        value={['high']}
        columns={90}
        rowBudget={18}
        active
        suggestions={{
          status: 'ok',
          items: [
            { value: 'max', title: 'Max (Provider)', recommended: true, source: 'dynamic' },
            { value: 'high', title: 'High (Provider)', source: 'dynamic' },
          ],
          refresh,
        }}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    await turn();
    const frame = ui.lastFrame() ?? '';
    // Provider items appear first in provider order.
    expect(frame.indexOf('[ ] Max (Provider)')).toBeGreaterThan(-1);
    expect(frame.indexOf('[ ] Max (Provider)')).toBeLessThan(frame.indexOf('[x] High (Provider)'));

    // Refresh via 'r'.
    ui.stdin.write('r');
    await turn();
    expect(refresh).toHaveBeenCalledTimes(1);

    // Move down past 4 options (max, high, low, medium) to custom input row and add 'alpha'.
    for (let step = 0; step < 4; step += 1) {
      ui.stdin.write(down);
      await turn();
    }
    ui.stdin.write('alpha');
    await turn();
    ui.stdin.write(enter);
    await turn();
    // Confirm whole set with Enter on empty custom input.
    ui.stdin.write(enter);
    await turn();
    // Canonical order: preset order (high) then custom ascending (alpha).
    expect(onConfirm).toHaveBeenCalledWith(['high', 'alpha']);

    // Pressing Esc cancels (allow Ink's escape-sequence timeout to flush).
    ui.stdin.write('\u001b');
    await vi.waitFor(() => { expect(onCancel).toHaveBeenCalledTimes(1); }, { interval: 10, timeout: 1000 });
  });

  it('projects kind=set suggestions and mixed scalar+set object patches with canonicalization', () => {
    const setResponse = projectConfigSuggestionsResponse({
      schemaVersion: 2,
      status: 'ok',
      items: [
        { value: 'low', title: 'Low', recommended: true },
        { value: 'high', title: 'High', recommended: true },
        { value: 'high', title: 'Duplicate High' },
        { value: 123, title: 'Wrong type' },
      ],
    }, [], {
      kind: 'set',
      mode: 'field',
      isValidValue: (value) => typeof value === 'string' && value.length > 0,
    });
    expect(setResponse.items).toEqual([
      { value: 'low', title: 'Low', recommended: true },
      { value: 'high', title: 'High', recommended: true },
    ]);

    const candidateSchema: PluginConfigObjectField = {
      type: 'object',
      additionalProperties: false,
      properties: {
        executor: { type: 'string' },
        model: { type: 'string' },
        efforts: effortsDefinition,
      },
      suggestions: { provider: 'profiles', dependsOn: ['executor'], targets: ['model', 'efforts'] },
    };
    const props = candidateSchema.properties!;
    const objectResponse = projectConfigSuggestionsResponse({
      schemaVersion: 2,
      status: 'ok',
      items: [
        { title: 'Invalid duplicate set', set: { model: 'm1', efforts: ['high', 'high'] } },
        { title: 'Valid mixed patch', set: { model: 'm1', efforts: ['xhigh', 'high', 'low'] } },
        { title: 'Canonical duplicate', set: { model: 'm1', efforts: ['low', 'high', 'xhigh'] } },
      ],
    }, [], {
      kind: 'object',
      mode: 'field',
      targets: ['model', 'efforts'],
      isValidPatch: (patch) => Object.entries(patch.set ?? {}).every(([key, value]) =>
        validatePluginConfigValue(props[key]!, value).length === 0),
      normalizePatch: (patch) => ({
        ...(patch.set ? {
          set: Object.fromEntries(Object.entries(patch.set).map(([key, value]) => [
            key, canonicalizePluginConfigValueForSchema(props[key]!, value),
          ])),
        } : {}),
        ...(patch.unset ? { unset: patch.unset } : {}),
      }),
    });
    expect(objectResponse.items).toEqual([
      { title: 'Valid mixed patch', set: { model: 'm1', efforts: ['low', 'high', 'xhigh'] } },
    ]);
    const applied = applyObjectSuggestionPatch(
      { executor: 'codex-fast', efforts: ['medium'] },
      { set: { model: 'm1', efforts: ['xhigh', 'low'] } },
      props,
    );
    expect(applied).toEqual({ executor: 'codex-fast', model: 'm1', efforts: ['low', 'xhigh'] });
  });

  it('treats reordered sets as equal while keeping arrays order-sensitive', () => {
    expect(configValuesEqual(['strong', 'fast'], ['fast', 'strong'], tiersDefinition)).toBe(true);
    expect(configValuesEqual(
      ['strong', 'fast'],
      ['fast', 'strong'],
      { type: 'array', items: { type: 'string' } },
    )).toBe(false);
  });
});
