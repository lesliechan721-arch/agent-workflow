import type { Scope } from '../../../types.js';
import type { LifecycleData, PublicTargetResult } from '../../../commands/public-lifecycle-result.js';
import { targetSections, targetDetailsTip, commandPackageSections, nativeToolSections, remainingTargetSections } from '../shared.js';
import { renderShellCommand } from '../../equivalent-command.js';
import type { DocumentSection, KeyValue, ViewProjector } from '../document.js';

interface PluginListItem {
  pluginId: string;
  version?: string;
  description?: string;
  direct?: boolean;
  category?: string;
  tags?: string[];
  dependencies?: string[];
}

export const pluginListView: ViewProjector = (result, options) => {
  const data = result.data as {
    scope?: string;
    requested?: boolean;
    coverage?: { scopes?: string[]; otherProjects?: string; sources?: string[]; complete?: boolean };
    items?: PluginListItem[] | null;
  };
  const summary: KeyValue[] = [];
  if (data.scope) summary.push({ label: 'Scope', value: data.scope });
  if (data.requested) summary.push({ label: 'Selection', value: 'Direct requirements' });
  if (data.coverage?.scopes?.length) summary.push({
    label: 'Coverage', value: data.coverage.scopes.join(', ') + '; other projects ' + (data.coverage.otherProjects ?? 'unobserved'),
  });
  if (data.coverage?.complete === false) summary.push({ label: 'Coverage', value: `Incomplete (${data.coverage.sources?.join(', ') || 'no ready sources'})` });
  const sections: DocumentSection[] = [];
  if (Array.isArray(data.items)) {
    sections.push({ blocks: [{
      kind: 'table',
      columns: [{ key: 'plugin' }, { key: 'version' }, { key: 'description', flexWrap: true }],
      rows: data.items.map((item) => ({ plugin: item.pluginId, version: item.version ?? '-', description: item.direct ? 'Direct requirement' : item.description ?? '' })),
      emptyText: 'No plugins.',
    }] });
    if (options.verbose) sections.push({ title: 'Plugin Details', blocks: [{
      kind: 'list',
      items: data.items.map((item) => ({ marker: '•', text: item.pluginId,
        sublines: [
          ...(item.category ? ['Category: ' + item.category] : []),
          ...(item.tags?.length ? ['Tags: ' + item.tags.join(', ')] : []),
          ...(item.dependencies ? ['Dependencies: ' + (item.dependencies.join(', ') || 'none')] : []),
        ] })),
    }] });
  }
  return { summary, sections };
};

interface Coverage {
  scopes?: Scope[];
  otherProjects?: 'unobserved';
  requestComplete?: boolean;
}

function coverageLabel(coverage?: Coverage): string | undefined {
  return coverage?.scopes?.length ? coverage.scopes.join(', ') + '; other projects ' + (coverage.otherProjects ?? 'unobserved') : undefined;
}

function contextLabel(context: Scope, coverage?: Coverage): string {
  const observed = coverageLabel(coverage);
  return observed ? `${context} (${observed})` : context;
}

export const lifecycleView: ViewProjector = (result, options) => {
  const data = result.data as Partial<LifecycleData>;
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  const { request, changes, coverage } = data;
  if (request?.plugins.length) summary.push({ label: 'Plugins', value: request.plugins.join(', ') });
  if (request?.scope) summary.push({ label: 'Scope', value: request.scope });
  if (request && (!request.scope || request.context === 'project' || request.context !== request.scope)) {
    summary.push({ label: 'Context', value: contextLabel(request.context, coverage) });
  }
  if (request?.targets.length) summary.push({ label: 'Targets', value: request.targets.join(', ') });
  if (request?.mode === 'requirements-only') summary.push({ label: 'Deployment', value: 'not requested' });
  if (request?.mode === 'outputs-only') {
    summary.push({ label: 'Requirements', value: 'kept' }, { label: 'Configuration', value: 'kept' });
    sections.push({ blocks: [{ kind: 'note', tone: 'default', text: 'A later sync can deploy the outputs again.' }] });
  }
  if (changes) {
    const labels = ['requirements', 'preferences', 'config', 'sources', 'outputs'] as const;
    const detail = labels.filter((key) => changes[key] && changes[key] !== 'none').map((key) => `${key} ${changes[key]}`);
    summary.push({ label: 'Changes', value: detail.join(', ') || 'none' });
  }
  if (data.allSatisfied === false || data.allSatisfied === null) summary.push({ label: 'All satisfied', value: data.allSatisfied === null ? 'unknown' : 'no' });
  const rows = data.targetResults ?? [];
  sections.push(...targetSections(result, rows, options, 'lifecycle'), ...targetDetailsTip(rows, options),
    ...commandPackageSections(data.commandResults ?? [], options), ...nativeToolSections(data.nativeToolChanges ?? []),
    ...remainingTargetSections(data.remainingTargets ?? []));
  return { summary, sections };
};

// Status exposes the requirement inventory and a separate, non-declared observed set.
interface InventoryItem {
  pluginId: string;
  sourceId?: string;
  sourceState?: string;
  blockerCodes?: string[];
  targetResults: PublicTargetResult[];
}
interface ExtraObservation extends Pick<PublicTargetResult, 'pluginId' | 'scope' | 'content' | 'observation' | 'deploymentObservations' | 'delivery'> {
  target: string | null;
}

export const pluginStatusView: ViewProjector = (result, options) => {
  const data = result.data as { context?: Scope; coverage?: Coverage; inventory?: InventoryItem[] | null;
    extraObserved?: ExtraObservation[]; allSatisfied?: boolean | null; inSync?: boolean | null; };
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  const rows = Array.isArray(data.inventory) ? data.inventory.flatMap((item) => item.targetResults ?? []) : [];
  // Extra observations have no execution, requirement, or component-delivery claim.
  const extraRows = (data.extraObserved ?? []).map((item): PublicTargetResult => ({ ...item, target: item.target ?? '-',
    execution: 'not-run', requiredBy: [], blockerCodes: [] }));
  if (data.context) summary.push({ label: 'Context', value: contextLabel(data.context, data.coverage) });
  if (data.coverage?.requestComplete === false) summary.push({ label: 'Requested selection', value: 'incomplete' });
  if (Array.isArray(data.inventory)) {
    const ready = rows.filter((row) => row.content === 'satisfied').length;
    const pending = rows.filter((row) => row.content === 'drifted' || row.content === 'absent').length;
    const conflict = rows.filter((row) => row.content === 'conflict').length;
    const unconfirmed = rows.filter((row) => row.content === 'unknown').length;
    summary.push({ label: 'Summary', value: `${ready} ready · ${pending} pending · ${conflict} conflict · ${unconfirmed} unconfirmed` });
    if (rows.length) sections.push(...targetSections(result, rows, options, 'status'));
    const unplaced = data.inventory.filter((item) => !item.targetResults?.length);
    if (unplaced.length) sections.push({ title: 'Requirements without Targets', blocks: [{ kind: 'list', items: unplaced.map((item) => ({
      marker: '•', text: `${item.pluginId}${item.sourceState ? ` · source ${item.sourceState}` : ''}`,
      ...(options.verbose && item.blockerCodes?.length ? { sublines: [`Blockers: ${item.blockerCodes.join(', ')}`] } : {}),
    })) }] });
    if (!data.inventory.length) sections.push({ blocks: [{ kind: 'note', tone: 'muted', text: 'No requested plugins.' }] });
  } else if (data.inventory === null) summary.push({ label: 'Inventory', value: 'unconfirmed' });
  if (data.allSatisfied === false || data.allSatisfied === null) summary.push({ label: 'All satisfied', value: data.allSatisfied === null ? 'unknown' : 'no' });
  if (extraRows.length) {
    const observed = targetSections(result, extraRows, options, 'status');
    if (observed[0]) observed[0].title = 'Extra Observed';
    sections.push(...observed);
  }
  sections.push(...targetDetailsTip([...rows, ...extraRows], options));
  return { summary, sections };
};

interface PluginShowData extends PluginListItem {
  name?: string;
  interface?: { displayName?: string; shortDescription?: string };
  requires?: { aw?: { capabilities?: string[] } };
  targets?: string[];
  components?: {
    skill: { staticDeclared: boolean };
    mcp: { staticDeclared: boolean };
    agent: { staticDeclarations: number };
    hook: { staticDeclarations: number; nativeDeclarations: Record<string, number> };
    instruction: { staticDeclarations: number };
  };
  dynamicComponents?: {
    declared: boolean; state: 'unprepared' | 'not-declared'; configKeys: string[]; scopes: string[];
    kinds: string[] | null; names: string[] | null; count: number | null;
  };
  invocationPolicy?: { declarations: number };
  config?: { available: boolean; schemaCommand: string[] };
}

export const pluginShowView: ViewProjector = (result, options) => {
  const data = result.data as Partial<PluginShowData>;
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  const name = data.interface?.displayName ?? data.name;
  if (name) summary.push({ label: 'Name', value: name });
  if (data.pluginId) summary.push({ label: 'ID', value: data.pluginId });
  if (data.version) summary.push({ label: 'Version', value: data.version });
  if (data.category) summary.push({ label: 'Category', value: data.category });
  if (data.description) summary.push({ label: 'Description', value: data.description });
  if (options.verbose && data.tags?.length) summary.push({ label: 'Tags', value: data.tags.join(', ') });
  const compatibility: KeyValue[] = [];
  if (data.targets) compatibility.push({ label: 'Targets', value: data.targets.join(', ') || 'none' });
  if (data.dependencies) compatibility.push({ label: 'Dependencies', value: data.dependencies.join(', ') || 'none' });
  if (options.verbose && data.requires?.aw?.capabilities) compatibility.push({ label: 'AW capabilities', value: data.requires.aw.capabilities.join(', ') || 'none' });
  if (compatibility.length) sections.push({ title: 'Compatibility', blocks: [{ kind: 'kv', pairs: compatibility }] });
  const components: KeyValue[] = [];
  if (data.components) {
    const { skill, mcp, agent, hook, instruction } = data.components;
    components.push({ label: 'Skill', value: skill.staticDeclared ? 'declared' : 'not declared' },
      { label: 'MCP', value: mcp.staticDeclared ? 'declared' : 'not declared' },
      { label: 'Agent', value: String(agent.staticDeclarations) },
      { label: 'Hook', value: String(hook.staticDeclarations) + Object.entries(hook.nativeDeclarations).map(([platform, count]) => ` · ${platform}: ${count}`).join('') },
      { label: 'Instruction', value: String(instruction.staticDeclarations) });
  }
  const dynamic = data.dynamicComponents;
  if (dynamic) {
    components.push({ label: 'Dynamic', value: dynamic.state });
    if (dynamic.declared) {
      components.push({ label: 'Config keys', value: dynamic.configKeys.join(', ') || 'none' },
        { label: 'Scopes', value: dynamic.scopes.join(', ') || 'none' });
    }
    if (dynamic.count !== null && dynamic.declared) components.push({ label: 'Count', value: String(dynamic.count) });
    if (dynamic.kinds?.length) components.push({ label: 'Kinds', value: dynamic.kinds.join(', ') });
    if (dynamic.names?.length) components.push({ label: 'Names', value: dynamic.names.join(', ') });
  }
  if (data.invocationPolicy) components.push({ label: 'Invocation policy', value: `${data.invocationPolicy.declarations} declarations` });
  if (components.length) sections.push({ title: 'Components & Dynamic', blocks: [{ kind: 'kv', pairs: components }] });
  if (data.config) sections.push({ title: 'Configuration', blocks: [{ kind: 'kv', pairs: [{ label: 'Schema',
    value: data.config.available ? { text: renderShellCommand(data.config.schemaCommand, 'posix'), tone: 'accent' } : 'not declared' }] }] });
  return { summary, sections };
};
