import type { AwSelfCheckResult, AwSelfDescribeResult } from '../../../commands/aw-capabilities.js';
import type { CliUpdateCheckData, CliUpdateApplyData } from '../../../ui/ui-contract.js';
import type { CommandManagementResult } from '../../../commands/managed-commands.js';
import type { ManagedCommandPackageView } from '../../../utils/managed-command-store.js';
import { describeManagedCommandRouteReview, describeManagedCommandRuntimeConfigChanges, MANAGED_COMMAND_RECOVERY_HINT } from '../../managed-command-review-text.js';
import { describeNativeToolClosure } from '../../../utils/native-tool-review.js';
import { renderHelpText, type HelpData } from '../help-text.js';
import type { CellValue, DocumentSection, KeyValue, ListItem, ViewProjector } from '../document.js';
import type { RenderOptions } from '../style.js';
import { nativeToolSections } from '../shared.js';

type PublicPackageSummary = Pick<ManagedCommandPackageView,
  'selector' | 'packageId' | 'availability' | 'subcommands' | 'hasFallback' | 'requiresPlatformContext' | 'recoveryActions'>;
type ManagementData = Pick<CommandManagementResult, 'changes' | 'packageReview' | 'nativeToolChanges' | 'recoveryActions'> & {
  commands: ManagedCommandPackageView[];
  packages: PublicPackageSummary[];
  orphanedPackages: PublicPackageSummary[];
};

function availability(value: string): CellValue {
  return value === 'ready' ? { text: '✓ Ready', tone: 'success' }
    : value === 'unavailable' ? { text: '× Unavailable', tone: 'error' }
      : { text: '· ' + (value ? value.charAt(0).toUpperCase() + value.slice(1) : value), tone: 'muted' };
}

function packageList(title: string, packages: PublicPackageSummary[], options: RenderOptions): DocumentSection {
  return {
    title, blocks: [{
      kind: 'table',
      columns: [
        { key: 'selector', label: 'Package' }, { key: 'availability', label: 'Status' },
        ...(options.verbose ? [{ key: 'id', label: 'Package ID' }] : []),
        { key: 'routes' }, { key: 'platform', label: 'Platform required' },
      ],
      rows: packages.map((entry) => ({
        selector: entry.selector, availability: availability(entry.availability), id: entry.packageId,
        routes: [...entry.subcommands, ...(entry.hasFallback ? ['(fallback)'] : [])].join(', ') || '—',
        platform: entry.requiresPlatformContext === null ? 'unknown' : entry.requiresPlatformContext ? 'yes' : 'no',
      })),
    }],
  };
}

function commandDetail(entry: ManagedCommandPackageView, options: RenderOptions): DocumentSection[] {
  const metadata: KeyValue[] = [{ label: 'Status', value: availability(entry.availability) }];
  const blocks: DocumentSection[] = [];
  metadata.unshift({ label: 'Selector', value: entry.selector }, { label: 'Owner', value: 'Plugin' },
    { label: 'Plugin version', value: entry.pluginVersion ?? 'unknown' });
  metadata.push({ label: 'Platform context', value: entry.requiresPlatformContext === null ? 'unknown' : entry.requiresPlatformContext ? 'required' : 'not required' },
    { label: 'Runtime config scope', value: entry.runtimeConfigScope ?? 'none' },
    { label: 'Runtime config platforms', value: entry.runtimeConfigPlatforms.join(', ') || 'none' });
  if (options.verbose) {
    metadata.push({ label: 'Package ID', value: entry.packageId }, { label: 'Revision', value: entry.revision ?? 'unknown' });
    if (entry.sourceContentDigest) metadata.push({ label: 'Source digest', value: entry.sourceContentDigest });
  }
  const routes = entry.routes;
  if (routes) {
    const launches = [
      ...routes.subcommands.map((route) => ({ name: route.name, launch: route })),
      ...(routes.fallback ? [{ name: '(fallback)', launch: routes.fallback }] : []),
    ];
    blocks.push({ title: 'Routes', blocks: [{
      kind: 'table',
      columns: [{ key: 'name', label: 'Route' }, { key: 'runner' }, { key: 'entry' }, { key: 'cwd', label: 'Working directory' }],
      rows: launches.map(({ name, launch }) => ({ name, runner: launch.runner, entry: launch.entry, cwd: launch.cwd })),
      emptyText: 'No routes.',
    }] });
    if (options.verbose && launches.length) blocks.push({ title: 'Launch arguments', blocks: [{
      kind: 'list', items: launches.map(({ name, launch }) => ({ marker: '•', text: name, sublines: [JSON.stringify(launch.args)] })),
    }] });
  }
  if (entry.nativeTools) blocks.push({ title: 'Native Tools', blocks: [{
    kind: 'list', items: describeNativeToolClosure(entry.nativeTools).map((description) => ({ marker: '•', text: description })),
  }] });
  if (options.verbose) metadata.push({ label: 'Resource root', value: entry.resourceRoot ?? 'unknown' });
  return [{ blocks: [{ kind: 'kv', pairs: metadata }] }, ...blocks];
}

export const commandsView: ViewProjector = (result, options) => {
  const data = result.data as Partial<ManagementData>;
  const sections: DocumentSection[] = [];
  const commands = data.commands ?? [];
  const packages = data.packages ?? [];
  const orphaned = data.orphanedPackages ?? [];
  if (result.command === 'command.list') {
    if (result.status === 'success' && !packages.length && !orphaned.length)
      sections.push({ blocks: [{ kind: 'note', tone: 'muted', text: 'No plugin command packages.' }] });
  } else {
    for (const entry of commands) sections.push(...commandDetail(entry, options));
  }
  if (packages.length) sections.push(packageList('Plugin Command Packages', packages, options));
  // Exact orphan package IDs are recovery selectors, not merely metadata.
  if (orphaned.length) sections.push(packageList('Orphaned Packages', orphaned, { ...options, verbose: true }));
  if (data.changes?.length) sections.push({ title: 'Changes', blocks: [{
    kind: 'table', columns: [{ key: 'kind' }, { key: 'action' }, { key: 'id', label: 'ID' }],
    rows: data.changes.map(({ kind, action, id }) => ({ kind, action, id })),
  }] });
  if (data.packageReview) sections.push({ title: 'Package Review', blocks: [{
    kind: 'list', items: [
      ...describeManagedCommandRouteReview(data.packageReview),
      ...describeManagedCommandRuntimeConfigChanges(data.packageReview.runtimeConfigChanges ?? []),
    ].map((line) => ({ marker: '•', text: line })),
  }] });
  sections.push(...nativeToolSections(data.nativeToolChanges ?? []));
  const normalizedCommand = (text: string): string => text.trim().replace(/\s+/gu, ' ').replace(/ --yes$/u, '');
  const nextCommands = new Set(result.nextActions.flatMap((action) => action.kind === 'command'
    ? [normalizedCommand(action.argv.join(' '))] : []));
  const errors = result.diagnostics.filter(({ severity }) => severity === 'error');
  const confirmationOnly = result.status === 'blocked' && errors.length > 0 && errors.every(({ code }) => code === 'confirmationRequired');
  const recoveryActions = [...new Set([...data.recoveryActions ?? [], ...packages.flatMap((entry) => entry.recoveryActions),
    ...orphaned.flatMap((entry) => entry.recoveryActions)])].filter((text) =>
    !nextCommands.has(normalizedCommand(text)) && !(confirmationOnly && text === MANAGED_COMMAND_RECOVERY_HINT));
  if (recoveryActions.length) sections.push({ title: 'Recovery', blocks: [{
    kind: 'list', items: recoveryActions.map((text) => ({ marker: '•', text })),
  }] });
  return { sections };
};

function capabilityPrefix(capability: string): string {
  const awMatch = /^aw\.([a-z0-9]+)/iu.exec(capability);
  if (awMatch) return `aw.${awMatch[1]!.toLowerCase()}`;
  const otherMatch = /^([a-z0-9]+)/iu.exec(capability);
  return otherMatch ? otherMatch[1]!.toLowerCase() : 'other';
}

function capabilityGroups(capabilities: string[]): DocumentSection {
  const groups = new Map<string, string[]>();
  for (const capability of [...capabilities].sort((a, b) => a.localeCompare(b))) {
    const prefix = capabilityPrefix(capability);
    const list = groups.get(prefix) ?? [];
    list.push(capability);
    groups.set(prefix, list);
  }
  const items: ListItem[] = [...groups.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([prefix, entries]) => ({
      marker: '•',
      text: `${prefix} (${entries.length})`,
      sublines: entries,
    }));
  return { title: `Capabilities (${capabilities.length})`, blocks: [{ kind: 'list', items }] };
}

type SelfData = Partial<Pick<AwSelfDescribeResult, 'awVersion' | 'coreVersion' | 'capabilities'>
  & Pick<AwSelfCheckResult, 'source' | 'plugin' | 'requiredCapabilities' | 'missingCapabilities' | 'observations' | 'capabilitySetDigest'>>;

export const updateView: ViewProjector = result => {
  const data = result.data as Partial<CliUpdateCheckData & CliUpdateApplyData & CliUpdateCheckData['preferences']>;
  const summary: KeyValue[] = [];
  const current = data.currentVersion ?? data.previousVersion;
  if (current) summary.push({ label: 'Current version', value: current });
  if (data.effectiveChannel) summary.push({ label: 'Channel', value: data.effectiveChannel });
  if (data.cacheMiss) summary.push({ label: 'Cache', value: 'No fresh result. Run aw self update check.' });
  const target = data.latestVersion ?? data.targetVersion;
  if (target) summary.push({ label: 'Target version', value: target });
  if (data.updateAvailable !== undefined && target) summary.push({ label: 'Update available', value: data.updateAvailable ? 'Yes' : 'No' });
  if (data.installMethod) {
    const method = data.installMethod;
    summary.push({ label: 'Installation', value: method.kind });
    if (method.kind === 'dev-workspace') summary.push({ label: 'Update', value: 'Pull the latest source and run pnpm build.' });
    else if (!method.upgradable || data.dryRun) summary.push({ label: 'Command', value: method.displayCommand });
  }
  if (data.installedVersion) summary.push({ label: 'Installed version', value: data.installedVersion });
  if (data.restartRequired) summary.push({ label: 'Next step', value: 'Restart any open AW console.' });
  const auto = data.autoUpdate ?? data.preferences?.autoUpdate;
  if (auto !== undefined) summary.push({ label: 'Automatic updates', value: auto ? 'On' : 'Off' });
  return { summary, sections: [] };
};

export const selfView: ViewProjector = (result, options) => {
  const data = result.data as SelfData;
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  if (data.awVersion) summary.push({ label: 'AW version', value: data.awVersion });
  if (data.coreVersion) summary.push({ label: 'Core version', value: data.coreVersion });
  if (options.verbose && data.capabilitySetDigest) summary.push({ label: 'Capability set digest', value: data.capabilitySetDigest });
  if (result.command === 'self.describe') {
    if (data.capabilities?.length) sections.push(capabilityGroups(data.capabilities));
  } else {
    if (data.plugin) summary.push({ label: 'Plugin', value: data.plugin.name + ' · ' + data.plugin.version });
    if (data.source) summary.push({ label: 'Requirements source', value: data.source.kind + ' · ' + data.source.path });
    if (data.requiredCapabilities) {
      const missing = new Set(data.missingCapabilities ?? []);
      summary.push({ label: 'Summary', value: data.requiredCapabilities.length + ' required · ' + missing.size + ' missing' });
      sections.push({ title: 'Required capabilities', blocks: [{
        kind: 'table', columns: [{ key: 'capability' }, { key: 'status' }],
        rows: [...new Set([...data.requiredCapabilities, ...missing])].map((capability) => ({
          capability, status: missing.has(capability) ? { text: '× Missing', tone: 'error' } : { text: '✓ Supported', tone: 'success' },
        })),
        emptyText: 'No required capabilities.',
      }] });
    }
    if (data.observations?.length) sections.push({ title: 'Observations', blocks: [{
      kind: 'list', items: data.observations.map((observation) => ({
        marker: { text: observation.blocking ? '×' : '·', tone: observation.blocking ? 'error' : 'muted' },
        text: '[' + observation.code + '] ' + observation.message,
        sublines: [
          ...(observation.path ? ['Location: ' + observation.path] : []),
          ...(observation.capability ? ['Capability: ' + observation.capability] : []),
          ...(options.verbose && observation.provenance ? ['Provenance: ' + observation.provenance] : []),
          ...(observation.command ? ['Command: ' + observation.command] : []),
        ],
      })),
    }] });
  }
  return { summary, sections };
};

export const helpView: ViewProjector = (result) => {
  const data = result.data as Partial<HelpData>;
  if (typeof data.usage !== 'string' || typeof data.command !== 'string' || typeof data.description !== 'string'
    || !data.resultSchema || !data.resultSchema.exitCodes
    || ![data.arguments, data.options, data.commands, data.rules, data.effects, data.examples].every(Array.isArray)) {
    return { sections: [] };
  }
  // raw blocks pass through plainText(), which escapes ANSI sequences, so keep renderHelpText uncolored here.
  return {
    sections: renderHelpText(data as HelpData, { color: false }).trimEnd().split('\n\n').map((section) => ({
      blocks: [{ kind: 'raw', lines: section.split('\n') }],
    })),
  };
};

export const versionView: ViewProjector = (result) => {
  const data = result.data as { version?: string };
  return { summary: data.version ? [{ label: 'Version', value: data.version }] : [], sections: [] };
};
