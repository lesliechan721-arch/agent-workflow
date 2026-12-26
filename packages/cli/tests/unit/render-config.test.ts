import { describe, expect, it } from 'vitest';
import { commandResult } from '../../src/output/public-result.js';
import { renderPublicResult } from '../../src/output/render/views/index.js';

describe('configuration result presentation', () => {
  it('shows configured and invalid fields separately from their stored values and fallback', () => {
    const result = commandResult('plugin.config.get', {
      pluginId: 'team/demo', platform: 'codex', fields: [
        { key: 'enabled', valueState: 'configured', sourceLayer: 'platform', effectiveValue: false, storedSourceLayer: 'platform', storedValue: false },
        { key: 'limit', valueState: 'invalid', sourceLayer: null, effectiveValue: null, storedSourceLayer: 'platform',
          fallback: { state: 'valid', sourceLayer: 'common', effectiveValue: 5 } },
      ],
    });
    const printed = renderPublicResult(result);
    expect(printed).toMatch(/KEY\s+STATE\s+SOURCE\s+EFFECTIVE/u);
    expect(printed).toMatch(/enabled\s+configured\s+platform\s+false/u);
    expect(printed).toMatch(/limit\s+invalid\s+none\s+<unset>/u);
    expect(printed).toContain('Stored: platform <not displayed>');
    expect(printed).toMatch(/fallback.*common.*5/iu);
    expect(printed).not.toMatch(/limit\s+invalid\s+common\s+5/u);
  });

  it('keeps significant string whitespace, empty strings and complete file paths human-readable', () => {
    const path = '/workspace/' + 'a'.repeat(160) + '/settings.json';
    const values = [['padded', ' A  B '], ['blank', '   '], ['empty', ''], ['multiple', 'line1\n\nline3'], ['path', path]];
    const result = commandResult('plugin.config.get', { fields: values.map(([key, effectiveValue]) => ({
      key, valueState: 'default', sourceLayer: 'default', effectiveValue,
    })) });
    for (const verbose of [false, true]) {
      const output = renderPublicResult(result, { tty: true, width: 60, verbose });
      for (const [key, value] of values.slice(0, 4)) {
        const row = output.split('\n').find((line) => line.startsWith(key + ' '));
        expect(row).toContain(JSON.stringify(value));
      }
      expect(output).toContain(path);
    }
  });

  it('shows schema flags and descriptions by default and detailed presets only with verbose', () => {
    const result = commandResult('plugin.config.schema', {
      pluginId: 'team/demo', platform: 'common', fields: {
        token: { type: 'string', required: true, sensitive: true, description: 'Credential used by the provider' },
        speed: { type: 'number', description: 'Execution speed', choices: { allowCustom: true, presets: [
          { id: 'fast', title: 'Fast preset', value: 5, recommended: true },
        ] }, validation: { minimum: 1 } },
      },
    });
    const normal = renderPublicResult(result);
    expect(normal).toMatch(/Layer\s+common/u);
    expect(normal).toMatch(/KEY\s+TYPE\s+FLAGS\s+DESCRIPTION/u);
    expect(normal).toMatch(/token\s+string\s+required, sensitive\s+Credential used by the provider/u);
    expect(normal).not.toContain('Fast preset');
    const verbose = renderPublicResult(result, { verbose: true });
    expect(verbose).toContain('Validation: {"minimum":1}');
    expect(verbose).toContain('Preset fast: Fast preset (5) · recommended');
  });

  it('introduces suggestions with plugin and layer context and retains nested patches', () => {
    const result = commandResult('plugin.config.suggestions', {
      pluginId: 'team/demo', fieldPath: ['profiles', 0], layer: 'codex', status: 'ok', kind: 'object', items: [
        { title: 'Host default', unset: ['model'] },
        { title: 'Named model', set: { model: 'example' }, recommended: true, children: {
          title: 'Effort', items: [{ title: 'Fast', set: { effort: 'low' }, recommended: true }],
        } },
      ],
    });
    const printed = renderPublicResult(result);
    expect(printed).toMatch(/Plugin\s+team\/demo/u);
    expect(printed).toMatch(/Field\s+profiles\.0/u);
    expect(printed).toMatch(/Layer\s+codex/u);
    expect(printed.indexOf('team/demo')).toBeLessThan(printed.indexOf('Host default'));
    expect(printed).toContain('Host default (unset model)');
    expect(printed).toContain('Named model (set {"model":"example"}) · recommended');
    expect(printed).toMatch(/\n {4,}.*Fast \(set \{"effort":"low"\}\) · recommended/u);
  });
});

it('shows the actual fallback and pending package effects for profile users', () => {
  const show = renderPublicResult(commandResult('config.profile.show', { id: 'fast', name: 'Fast', status: 'drifted', changedFieldCount: 1,
    diffs: [{ pluginId: 'team/demo', layer: 'codex', fieldKey: 'mode', kind: 'unset',
      effectiveAfterUnset: { validity: 'valid', sourceLayer: 'common', value: 'slow' } }] }));
  expect(show).toMatch(/team\/demo.*codex.*mode.*unset.*common.*slow/iu);
  const apply = renderPublicResult(commandResult('config.profile.apply', { profileId: 'fast', configWrite: 'notStarted',
    previewCommandPackages: [{ selector: 'team/demo', action: 'upgrade' }] }));
  expect(apply).toMatch(/team\/demo.*upgrade/iu);
});
