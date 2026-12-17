import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  applyObjectPropertyChange,
  buildConfigPatch,
  deriveConfigSections,
  formatObjectSummary,
  reorderList,
  resolveObjectProperties,
  validateDraftFields,
} from '../src/features/config/configEngine.ts';
import { CONFIG_MESSAGES } from '../src/features/config/configMessages.ts';
import type { ConfigPresentation, ConfigSchemaField } from '../src/features/config/configTypes.ts';

const REPO_ROOT = path.resolve(process.cwd(), '../..');

const FORBIDDEN_INTERNAL_JARGON = [
  /\bConfig v5\b/i,
  /\bplatformOnly\b/,
  /\bsubagentCommands\b/,
  /\bcommon\b/,
  /\bscope\b/i,
  /\bActive\b/,
];

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;

function loadPluginManifest(name: string): Record<string, unknown> {
  const filePath = path.join(REPO_ROOT, 'plugins', name, '.agents-plugin', 'plugin.json');
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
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
    const refStr = rec.$ref;
    const [pluginPart, pointerPart] = refStr.split('#');
    const targetConfig = pluginPart ? allConfigs[pluginPart] : ownConfig;
    if (!targetConfig || !pointerPart) throw new Error(`Unresolved ref: ${refStr}`);
    const segments = pointerPart.replace(/^\/config\//u, '').split('/');
    let resolved: unknown = targetConfig;
    for (const seg of segments) {
      resolved = (resolved as Record<string, unknown>)[seg];
    }
    const base = expandRefs(structuredClone(resolved), targetConfig, allConfigs) as Record<string, unknown>;
    const { $ref: _omit, ...overrides } = rec;
    const expandedOverrides = expandRefs(overrides, ownConfig, allConfigs) as Record<string, unknown>;
    return {
      ...base,
      ...expandedOverrides,
      ...(base.suggestions && expandedOverrides.suggestions
        ? { suggestions: { ...(base.suggestions as object), ...(expandedOverrides.suggestions as object) } }
        : {}),
    };
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = expandRefs(v, ownConfig, allConfigs);
  }
  return out;
}

describe('configMessages bilingual dictionary and terminology discipline', () => {
  it('keeps exact key parity, non-empty strings, zero Emoji, and zero forbidden internal terms', () => {
    const zhKeys = Object.keys(CONFIG_MESSAGES['zh-CN']).sort();
    const enKeys = Object.keys(CONFIG_MESSAGES.en).sort();
    expect(enKeys).toEqual(zhKeys);

    for (const locale of ['zh-CN', 'en'] as const) {
      for (const [key, value] of Object.entries(CONFIG_MESSAGES[locale])) {
        expect(value.trim().length, `${locale}.${key} empty`).toBeGreaterThan(0);
        expect(EMOJI_RE.test(value), `emoji found in ${locale}.${key}`).toBe(false);
        for (const pattern of FORBIDDEN_INTERNAL_JARGON) {
          expect(pattern.test(value), `forbidden term ${pattern} in ${locale}.${key}: ${value}`).toBe(false);
        }
      }
    }
  });
});

describe('Config Definition v5 generic engine against all 5 real configurable official plugins', () => {
  const pluginNames = [
    'agent-subagent',
    'agent-advisor',
    'agent-explore',
    'agent-orchestrate',
    'dev-workflow',
  ] as const;

  const allConfigs: Record<string, Record<string, unknown>> = {};
  for (const name of pluginNames) {
    allConfigs[name] = loadPluginManifest(name).config as Record<string, unknown>;
  }

  it('derives clean workspace sections generically for all 5 official plugins plus lightweight plugins', () => {
    const subagentExpanded = expandRefs(allConfigs['agent-subagent'], allConfigs['agent-subagent']!, allConfigs) as {
      fields: Record<string, ConfigSchemaField>;
      presentation: ConfigPresentation;
    };
    const subagentDerived = deriveConfigSections(subagentExpanded.fields, subagentExpanded.presentation, 'General');
    expect(subagentDerived.showTabs).toBe(true);
    expect(subagentDerived.sections.map((s) => s.id)).toEqual([
      'routing-policy',
      'modelProfiles',
      'defaultPool',
      'subagentCommands',
      'native',
    ]);
    expect(subagentDerived.sections[0]?.fieldKeys).toEqual([
      'routingMode',
      'budgetProfile',
      'subagentRetentionHours',
    ]);

    // Single-pool plugins omit redundant tab bar
    for (const singlePoolPlugin of ['agent-advisor', 'agent-explore'] as const) {
      const expanded = expandRefs(allConfigs[singlePoolPlugin], allConfigs[singlePoolPlugin]!, allConfigs) as {
        fields: Record<string, ConfigSchemaField>;
        presentation: ConfigPresentation;
      };
      const derived = deriveConfigSections(expanded.fields, expanded.presentation, 'General');
      expect(derived.showTabs).toBe(false);
      expect(derived.sections).toHaveLength(1);
    }

    // Multi-pool plugins get dedicated tabs for each pool
    const orchestrateExpanded = expandRefs(allConfigs['agent-orchestrate'], allConfigs['agent-orchestrate']!, allConfigs) as {
      fields: Record<string, ConfigSchemaField>;
      presentation: ConfigPresentation;
    };
    expect(deriveConfigSections(orchestrateExpanded.fields, orchestrateExpanded.presentation, 'General').sections.map((s) => s.id))
      .toEqual(['swarmPool', 'arenaPool', 'arenaJudgePool']);

    const devWorkflowExpanded = expandRefs(allConfigs['dev-workflow'], allConfigs['dev-workflow']!, allConfigs) as {
      fields: Record<string, ConfigSchemaField>;
      presentation: ConfigPresentation;
    };
    expect(deriveConfigSections(devWorkflowExpanded.fields, devWorkflowExpanded.presentation, 'General').sections.map((s) => s.id))
      .toEqual(['verifyPool', 'reviewPool']);

    // Lightweight 1-3 scalar plugin omits section bar and renders single-column
    const lightweight = deriveConfigSections(
      {
        endpoint: { type: 'string', title: 'Endpoint' },
        timeoutMs: { type: 'number', title: 'Timeout' },
        strict: { type: 'boolean', title: 'Strict' },
      },
      undefined,
      'General',
    );
    expect(lightweight.showTabs).toBe(false);
    expect(lightweight.sections[0]?.fieldKeys).toEqual(['endpoint', 'timeoutMs', 'strict']);
  });

  it('resolves conditional variants, strips stale variant properties, and cascades clearsOnChange', () => {
    const subagentExpanded = expandRefs(allConfigs['agent-subagent'], allConfigs['agent-subagent']!, allConfigs) as {
      fields: Record<string, ConfigSchemaField>;
    };
    const executorItemSchema = subagentExpanded.fields.subagentCommands!.items!;

    // Switch adapter from codex -> plugin strips codex* keys
    const codexObj = {
      key: 'my-exec',
      adapter: 'codex',
      codexProfile: 'fast',
      codexServiceTier: 'fast',
      permissionMode: 'auto',
    };
    const switched = applyObjectPropertyChange(executorItemSchema, codexObj, 'adapter', 'plugin');
    expect(switched.nextObject.codexProfile).toBeUndefined();
    expect(switched.nextObject.codexServiceTier).toBeUndefined();
    expect(switched.nextObject.permissionMode).toBe('auto');
    expect(switched.clearedKeys).toContain('codexProfile');

    // Plugin variant exposes plugin, subcommand, options
    const pluginResolved = resolveObjectProperties(executorItemSchema, switched.nextObject);
    expect(Object.keys(pluginResolved.properties)).toEqual(
      expect.arrayContaining(['plugin', 'subcommand', 'options', 'permissionMode']),
    );

    // Changing plugin triggers clearsOnChange: ['subcommand']
    const withPlugin = {
      ...switched.nextObject,
      plugin: 'acme/cursor-bridge',
      subcommand: 'agent',
    };
    const afterPluginChange = applyObjectPropertyChange(executorItemSchema, withPlugin, 'plugin', 'org/aider');
    expect(afterPluginChange.nextObject.subcommand).toBeUndefined();
    expect(afterPluginChange.clearedKeys).toEqual(['subcommand']);
  });

  it('formats Config v5 join summaries, validates uniqueBy, reorders lists, and builds disjoint patches', () => {
    const subagentExpanded = expandRefs(allConfigs['agent-subagent'], allConfigs['agent-subagent']!, allConfigs) as {
      fields: Record<string, ConfigSchemaField>;
      presentation: ConfigPresentation;
    };
    const executorItemSchema = subagentExpanded.fields.subagentCommands!.items!;
    const summary = formatObjectSummary(
      { key: 'opencode-acp', adapter: 'acp', acpPreset: 'opencode' },
      executorItemSchema,
      subagentExpanded.presentation.summaries!.executorSummary,
      '#1',
      'items',
    );
    expect(summary).toEqual({ primary: 'opencode-acp', secondary: 'acp / opencode' });

    // uniqueBy duplicate detection
    const validation = validateDraftFields(
      subagentExpanded.fields,
      {
        subagentCommands: [
          { key: 'dup', adapter: 'codex' },
          { key: 'dup', adapter: 'pi' },
        ],
      },
      new Set(['subagentCommands']),
      {},
      true,
      CONFIG_MESSAGES.en,
    );
    expect(validation.byPath['subagentCommands.0.key']).toBe(CONFIG_MESSAGES.en.errDuplicateKey);
    expect(validation.byPath['subagentCommands.1.key']).toBe(CONFIG_MESSAGES.en.errDuplicateKey);

    // Single-pointer list reorder
    expect(reorderList(['a', 'b', 'c'], 0, 1)).toEqual(['b', 'a', 'c']);
    expect(reorderList(['a', 'b', 'c'], 2, -1)).toEqual(['a', 'c', 'b']);

    // Disjoint patch respects storedSourceLayer for unset
    const patch = buildConfigPatch({
      fields: {
        routingMode: subagentExpanded.fields.routingMode!,
        budgetProfile: subagentExpanded.fields.budgetProfile!,
        secretToken: { type: 'string', sensitive: true, title: 'Token' },
      },
      entriesByKey: {
        routingMode: { key: 'routingMode', valueState: 'configured', effectiveValue: 'auto', sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
        budgetProfile: { key: 'budgetProfile', valueState: 'default', effectiveValue: 'balanced', sourceLayer: 'default', canUnset: false },
        secretToken: { key: 'secretToken', valueState: 'configured', effectiveValue: '[redacted]', sourceLayer: 'common', storedSourceLayer: 'common', canUnset: true },
      },
      baselineValues: { routingMode: 'auto', budgetProfile: 'balanced' },
      draftValues: { routingMode: 'auto', budgetProfile: 'quality' },
      unsetKeys: new Set(['routingMode', 'budgetProfile']),
      sensitiveDrafts: { secretToken: { mode: 'clear' } },
      layer: 'all',
    });
    // budgetProfile was not stored in common, so it must NOT be sent in unset
    expect(patch.unset).toEqual(['routingMode', 'secretToken']);
    expect(patch.set).toEqual({});
  });
});
