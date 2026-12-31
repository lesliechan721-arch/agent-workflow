import type { ConfigProfileInspection } from '../../../utils/plugin-config-profiles.js';
import type { PublicConfigProfileApplyData } from '../../receipt-projection.js';
import type { ConfigApplyResult, ConfigFieldEntry, ConfigMutationReceiptBase, ConfigReceiptFieldEntry, ConfigSchemaEvidence } from '../../../types.js';
import type { ResolvedConfigRead, ResetPluginConfigStoreReceipt, summarizeEffectivePluginConfig } from '../../../utils/plugin-config.js';
import type { ConfigSuggestionItemV2, ObjectSuggestionChildItemV2, ObjectSuggestionPatch, PreparedConfigSuggestions } from '../../../utils/plugin-config-suggestions.js';
import type { PublicCommandProducerResult } from '../../public-result.js';
import { displayValue, type CellValue, type DocumentSection, type KeyValue, type ListItem, type ResultDocument, type ViewProjector } from '../document.js';
import type { RenderOptions } from '../style.js';
import type { LifecycleData } from '../../../commands/public-lifecycle-result.js';
import { commandPackageSections, nodeResultSections, rootResultSections } from '../shared.js';

// Receipt projection and the direct suggestions command are the presentation
// boundary; no renderer reads configuration files or reconstructs raw values.
type ConfigDefinition = NonNullable<ResolvedConfigRead['fieldDefinitions']>[string];
type EffectiveSummary = ReturnType<typeof summarizeEffectivePluginConfig>;
type Apply = Pick<ConfigApplyResult, 'state'> & Partial<Pick<LifecycleData, 'nodeResults' | 'rootResults'>> & {
  reason?: string;
  commandResults?: PublicCommandProducerResult[];
};
interface ConfigData {
  pluginId?: string;
  plugin?: string;
  pluginName?: string;
  context?: string | { context: string; projectRoot?: string };
  platform?: string;
  scope?: string;
  key?: string;
  schema?: ConfigSchemaEvidence;
}
interface MutationData extends ConfigData {
  configWrite?: ConfigMutationReceiptBase['configWrite'];
  apply?: Apply;
  affectedFields?: Array<ConfigReceiptFieldEntry & { layer?: string }>;
  updatedKeys?: string[];
  removedKeys?: string[];
  removedKey?: string;
  staleRemovedKeys?: string[];
  existed?: boolean;
  deleted?: boolean;
  resetDisposition?: ResetPluginConfigStoreReceipt['resetDisposition'];
  quarantineBasename?: string;
  effective?: EffectiveSummary;
  otherProjectsMayRequireSync?: boolean;
}
type SuggestionData = Pick<PreparedConfigSuggestions, 'pluginId' | 'fieldPath' | 'layer' | 'provider' | 'providerPluginId' | 'kind'> & {
  status: 'ok' | 'not-applicable' | 'unavailable' | 'no-probe';
  items: ConfigSuggestionItemV2[];
  message?: string;
};

function contextSummary(data: ConfigData, options: RenderOptions): KeyValue[] {
  const plugin = data.pluginId ?? data.pluginName ?? data.plugin;
  const context = typeof data.context === 'string' ? data.context : data.context?.context;
  const project = typeof data.context === 'object' ? data.context.projectRoot : undefined;
  return [
    ...(plugin ? [{ label: 'Plugin', value: plugin }] : []),
    ...(context ? [{ label: 'Context', value: context }] : []),
    ...(project ? [{ label: 'Project', value: project }] : []),
    ...(data.scope ? [{ label: 'Scope', value: data.scope }] : []),
    ...(data.platform ? [{ label: 'Layer', value: data.platform }] : []),
    ...(data.key ? [{ label: 'Field', value: data.key }] : []),
    ...(data.schema ? [{ label: 'Schema', value: `${data.schema.source} · ${data.schema.pluginVersion}` }] : []),
    ...(options.verbose && data.schema ? [
      { label: 'Schema identity', value: data.schema.identity },
      { label: 'Manifest digest', value: data.schema.manifestDigest },
    ] : []),
  ];
}

function definitionDetails(key: string, definition: ConfigDefinition): ListItem {
  const details: CellValue[] = [];
  if (definition.default !== undefined) details.push(`Default: ${displayValue(definition.default)}`);
  if ('const' in definition && definition.const !== undefined) details.push(`Constant: ${displayValue(definition.const)}`);
  if ('validation' in definition && definition.validation) details.push(`Validation: ${displayValue(definition.validation)}`);
  if ('valueRef' in definition && definition.valueRef) details.push(`Value reference: ${displayValue(definition.valueRef)}`);
  if ('suggestions' in definition && definition.suggestions) details.push(`Suggestions: ${displayValue(definition.suggestions)}`);
  if (definition.choices) {
    details.push(`Custom values: ${definition.choices.allowCustom ? 'allowed' : 'not allowed'}`);
    for (const preset of definition.choices.presets) details.push({
      text: `Preset ${preset.id}: ${preset.title} (${displayValue(preset.value)})${preset.description ? ` — ${preset.description}` : ''}`,
      ...(preset.recommended ? { suffix: { text: ' · recommended', tone: 'accent' } } : {}),
    });
  }
  if ('properties' in definition && definition.properties) details.push(`Properties: ${displayValue(definition.properties)}`);
  if ('additionalProperties' in definition && definition.additionalProperties !== undefined) details.push(`Additional properties: ${displayValue(definition.additionalProperties)}`);
  if ('variants' in definition && definition.variants) details.push(`Variants: ${displayValue(definition.variants)}`);
  if ('items' in definition && definition.items) details.push(`Items: ${displayValue(definition.items)}`);
  return { marker: '•', text: key, sublines: details };
}

function schemaView(data: ConfigData & { fields?: Record<string, ConfigDefinition> }, options: RenderOptions): ResultDocument {
  const summary = contextSummary(data, options);
  if (!data.fields) return { summary, sections: [] };
  const fields = Object.entries(data.fields);
  const sections: DocumentSection[] = [{ title: `Fields (${fields.length})`, blocks: [{
    kind: 'table', columns: [{ key: 'key' }, { key: 'type' }, { key: 'flags' }, { key: 'description', flexWrap: true }],
    rows: fields.map(([key, field]) => ({
      key, type: field.type,
      flags: [field.required && 'required', field.sensitive && 'sensitive', 'platformOnly' in field && field.platformOnly && 'platform-only'].filter(Boolean).join(', ') || '—',
      description: [field.title, field.description].filter(Boolean).join(' — '),
    })), emptyText: 'No configuration fields.',
  }] }];
  if (options.verbose) sections.push({ title: 'Field definitions', blocks: [{ kind: 'list',
    items: fields.map(([key, field]) => definitionDetails(key, field)).filter((item) => item.sublines?.length),
  }] });
  return { summary, sections };
}

function readFieldsSection(fields: ConfigFieldEntry[], options: RenderOptions): DocumentSection[] {
  const rows = fields.map((field) => ({
    key: field.key,
    state: { text: field.valueState, tone: field.valueState === 'invalid' ? 'error' as const : 'default' as const },
    source: field.sourceLayer ?? 'none', effective: displayValue(field.effectiveValue),
  }));
  const details = fields.flatMap((field): ListItem[] => {
    const sublines: CellValue[] = [];
    if (field.storedSourceLayer && (options.verbose || field.storedSourceLayer !== field.sourceLayer ||
        JSON.stringify(field.storedValue) !== JSON.stringify(field.effectiveValue))) {
      // An absent stored value may deliberately have been withheld by validation.
      sublines.push(`Stored: ${field.storedSourceLayer} ${field.storedValue === undefined ? '<not displayed>' : displayValue(field.storedValue)}`);
    }
    if (field.fallback && (options.verbose || field.valueState === 'invalid')) {
      const fallback = field.fallback;
      sublines.push(`Fallback after unset: ${fallback.state === 'valid' ? `${fallback.sourceLayer} ${displayValue(fallback.effectiveValue)}`
        : fallback.state === 'invalid' ? `invalid (${fallback.sourceLayer})` : '<unset>'}`);
    }
    if (field.canSet === false && field.canUnset) sublines.push('Stored override only; unset to remove.');
    if (options.verbose && field.matchedPreset) sublines.push(`Matched preset: ${field.matchedPreset}`);
    return sublines.length ? [{ marker: '•', text: field.key, sublines }] : [];
  });
  return [{ title: `Fields (${fields.length})`, blocks: [{ kind: 'table',
    columns: [{ key: 'key' }, { key: 'state' }, { key: 'source' }, { key: 'effective' }],
    rows, emptyText: 'No configuration fields.',
  }] }, ...(details.length ? [{ title: 'Layer details', blocks: [{ kind: 'list' as const, items: details }] }] : [])];
}

function getView(data: ConfigData & { fields?: ConfigFieldEntry[] }, options: RenderOptions): ResultDocument {
  return { summary: contextSummary(data, options), sections: data.fields ? readFieldsSection(data.fields, options) : [] };
}

function suggestionPatch(patch: ObjectSuggestionPatch): string {
  return [
    ...(Object.keys(patch.set ?? {}).length ? [`set ${JSON.stringify(patch.set)}`] : []),
    ...(patch.unset?.length ? [`unset ${patch.unset.join(', ')}`] : []),
  ].join(' · ');
}

function suggestionText(item: ConfigSuggestionItemV2 | ObjectSuggestionChildItemV2, prefix = ''): CellValue {
  const detail = 'value' in item ? JSON.stringify(item.value) : suggestionPatch(item);
  return {
    text: `${prefix}${item.title}${detail ? ` (${detail})` : ''}`,
    ...(item.recommended ? { suffix: { text: ' · recommended', tone: 'accent' } } : {}),
  };
}

function suggestionsView(result: Parameters<ViewProjector>[0], data: Partial<SuggestionData>, options: RenderOptions): ResultDocument {
  const summary: KeyValue[] = [
    ...(data.pluginId ? [{ label: 'Plugin', value: data.pluginId }] : []),
    ...(data.fieldPath ? [{ label: 'Field', value: data.fieldPath.join('.') }] : []),
    ...(data.layer ? [{ label: 'Layer', value: data.layer }] : []),
    ...(data.status ? [{ label: 'Status', value: { text: data.status, tone: data.status === 'ok' ? 'success' as const : data.status === 'unavailable' ? 'error' as const : 'warning' as const } }] : []),
    ...(options.verbose && data.provider ? [{ label: 'Provider', value: `${data.providerPluginId ?? ''} · ${data.provider}` }] : []),
  ];
  const sections: DocumentSection[] = [];
  // The direct result may carry a provider message independently of diagnostics.
  if (data.message && !result.diagnostics.some(({ message }) => message === data.message)) sections.push({ blocks: [{ kind: 'note', tone: 'muted', text: data.message }] });
  if (data.items) {
    const items: ListItem[] = data.items.map((item) => {
      const sublines: CellValue[] = item.description ? [item.description] : [];
      if (!('value' in item) && item.children) {
        if (item.children.title) sublines.push({ text: item.children.title, tone: 'muted' });
        for (const child of item.children.items) {
          sublines.push(suggestionText(child, '└─ '));
          if (child.description) sublines.push(`  ${child.description}`);
        }
      }
      return { marker: '•', text: suggestionText(item), sublines };
    });
    sections.push({ title: `Suggestions (${items.length})`, blocks: items.length ? [{ kind: 'list', items }]
      : [{ kind: 'note', tone: 'muted', text: 'No suggestions.' }] });
  }
  return { summary, sections };
}

function mutationView(result: Parameters<ViewProjector>[0], data: MutationData, options: RenderOptions): ResultDocument {
  const summary = contextSummary(data, options);
  if (data.configWrite) summary.push({ label: 'Config write', value: {
    text: data.configWrite, tone: data.configWrite === 'succeeded' ? 'success' : data.configWrite === 'failed' ? 'error' : 'muted',
  } });
  if (data.apply) summary.push({ label: 'Apply', value: {
    text: `${data.apply.state}${data.apply.reason ? ` (${data.apply.reason})` : ''}`,
    tone: data.apply.state === 'succeeded' ? 'success' : data.apply.state === 'partial' || data.apply.state === 'unavailable' ? 'warning' : 'muted',
  } });
  if (data.resetDisposition) summary.push({ label: 'Reset disposition', value: data.resetDisposition });
  if (data.deleted !== undefined) summary.push({ label: 'Deleted', value: data.deleted ? 'yes' : 'no' });
  if (data.existed !== undefined) summary.push({ label: 'Existed', value: data.existed ? 'yes' : 'no' });
  if (data.quarantineBasename) summary.push({ label: 'Quarantine', value: data.quarantineBasename });
  const sections: DocumentSection[] = [];
  const changes = new Map<string, string>();
  for (const field of data.affectedFields ?? []) changes.set(field.layer ? field.layer + '/' + field.key : field.key, `${field.action}${field.stale ? ' (stale)' : ''}`);
  for (const key of data.updatedKeys ?? []) if (!changes.has(key)) changes.set(key, 'set');
  for (const key of data.removedKeys ?? (data.removedKey ? [data.removedKey] : [])) if (!changes.has(key)) changes.set(key,
    `${result.command === 'plugin.config.reset' ? 'reset' : 'unset'}${data.staleRemovedKeys?.includes(key) ? ' (stale)' : ''}`);
  if (changes.size) sections.push({ title: 'Changed fields', blocks: [{ kind: 'table', columns: [{ key: 'key' }, { key: 'action' }],
    rows: [...changes].map(([key, action]) => ({ key, action })),
  }] });
  if (data.effective && options.verbose) sections.push({ title: 'Effective configuration', blocks: [{ kind: 'table',
    columns: [{ key: 'key' }, { key: 'source' }, { key: 'effective' }],
    rows: Object.entries(data.effective.values).map(([key, value]) => ({ key, source: data.effective!.sources[key] ?? 'none', effective: displayValue(value) })),
    emptyText: 'No effective values.',
  }] });
  if (data.apply) sections.push(...rootResultSections(data.apply.rootResults ?? [], options, 'receipt'),
    ...nodeResultSections(data.apply.nodeResults ?? [], options, 'Apply Targets'),
    ...commandPackageSections(data.apply.commandResults ?? [], options));
  if (data.otherProjectsMayRequireSync) sections.push({ blocks: [{ kind: 'note', tone: 'warning', text: 'Other projects may require sync.' }] });
  return { summary, sections };
}

interface ProfileData extends Partial<ConfigProfileInspection> {
  removedIssues?: ConfigProfileInspection['issues'];
  remainingBlockingIssues?: ConfigProfileInspection['issues'];
  preservedInactiveLayers?: Array<{ pluginId: string; layer: string }>;
  profiles?: Omit<ConfigProfileInspection, 'diffs' | 'document'>[];
  profileId?: string;
  activeProfileId?: string;
  targetId?: string;
  configWrite?: PublicConfigProfileApplyData['configWrite'];
  previewTargets?: PublicConfigProfileApplyData['previewTargets'];
  previewCommandPackages?: PublicConfigProfileApplyData['previewCommandPackages'];
  apply?: Apply;
  dryRun?: boolean;
  deleted?: boolean;
  excludedSensitiveFields?: Array<{ pluginId: string; layer: string; fieldKey: string }>;
}

function profileView(data: ProfileData, options: RenderOptions): ResultDocument {
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  if (data.activeProfileId) summary.push({ label: 'Active profile', value: data.activeProfileId });
  const id = data.id ?? data.targetId ?? data.profileId ?? data.document?.id;
  if (id) summary.push({ label: 'Profile', value: id });
  if (data.status) summary.push({ label: 'Status', value: data.status });
  if (data.dryRun) summary.push({ label: 'Preview', value: 'No changes saved' });
  if (data.deleted) summary.push({ label: 'Deleted', value: 'yes' });
  if (data.configWrite) summary.push({ label: 'Config write', value: data.configWrite });
  if (data.invalidReason) sections.push({ blocks: [{ kind: 'note', tone: 'warning', text: data.invalidReason }] });
  if (data.profiles) sections.push({ title: 'Profiles', blocks: [{ kind: 'table',
    columns: [{ key: 'id' }, { key: 'name' }, { key: 'status' }, { key: 'differences' },
      { key: 'obsolete' }, { key: 'blocking' }, { key: 'inactive' }],
    rows: data.profiles.map(p => ({ id: p.id, name: p.name, status: p.status, differences: String(p.changedFieldCount),
      obsolete: String(p.obsoleteCount), blocking: String(p.blockingIssueCount), inactive: String(p.inactiveLayerCount) })),
    emptyText: 'No profiles saved. Use aw config profile save <id> --name <name>.',
  }] });
  for (const [title, issues] of [['Issues', data.issues], ['Prune', data.removedIssues],
    ['Remaining issues', data.remainingBlockingIssues]] as const) {
    if (issues?.length) sections.push({ title, blocks: [{ kind: 'list', items: issues.map(issue => ({
      marker: '•', text: [issue.pluginId, issue.layer, issue.fieldKey].filter(Boolean).join(' / ') + '  ' +
        [issue.kind, issue.reasonCode].filter(Boolean).join(' '),
    })) }] });
  }
  if (data.diffs) sections.push({ title: 'Fields', blocks: [{ kind: 'list', items: data.diffs.map((diff) => {
    const fallback = diff.effectiveAfterUnset;
    const value = fallback ? `${fallback.sourceLayer} (${fallback.validity}) ${displayValue(fallback.value)}` : displayValue(diff.targetValue);
    return { marker: '•', text: `${diff.pluginId} / ${diff.layer} / ${diff.fieldKey}  ${diff.kind}  ${displayValue(diff.currentValue)} → ${value}` };
  }) }] });
  const items = [
    ...data.previewTargets?.map(({ pluginId, target, scope, action }) => `${pluginId} / ${target} / ${scope}  ${action}`) ?? [],
    ...data.previewCommandPackages?.map(({ selector, action }) => `${selector}  ${action}`) ?? [],
    ...data.preservedInactiveLayers?.map(({ pluginId, layer }) => `${pluginId} / ${layer}  kept (inactive)`) ?? [],
    ...data.excludedSensitiveFields?.map(({ pluginId, layer, fieldKey }) => `${pluginId} / ${layer} / ${fieldKey}  excluded (sensitive)`) ?? [],
  ];
  if (items.length) sections.push({ blocks: [{ kind: 'list', items: items.map((text) => ({ marker: '•', text })) }] });
  if (data.apply) {
    summary.push({ label: 'Apply', value: data.apply.state });
    sections.push(...rootResultSections(data.apply.rootResults ?? [], options, 'receipt'),
      ...nodeResultSections(data.apply.nodeResults ?? [], options, 'Apply Targets'),
      ...commandPackageSections(data.apply.commandResults ?? [], options));
  }
  return { summary, sections };
}

export const configView: ViewProjector = (result, options) => {
  if (result.command?.startsWith('config.profile.')) return profileView(result.data, options);
  switch (result.command) {
    case 'plugin.config.schema': return schemaView(result.data, options);
    case 'plugin.config.get': return getView(result.data, options);
    case 'plugin.config.suggestions': return suggestionsView(result, result.data, options);
    case 'plugin.config.set': case 'plugin.config.patch': case 'plugin.config.unset': case 'plugin.config.reset': case 'plugin.config.purge': case 'plugin.config.apply':
      return mutationView(result, result.data, options);
    default: return { sections: [] };
  }
};
