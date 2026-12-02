import stringWidth from 'string-width';
import type { AwSelfCheckResult, AwSelfDescribeResult } from '../../../commands/aw-capabilities.js';
import type { CommandManagementResult } from '../../../commands/managed-commands.js';
import type { ManagedCommandPackageView, UserCommandView } from '../../../utils/managed-command-store.js';
import { describeManagedCommandRouteReview, describeManagedCommandRuntimeConfigChanges } from '../../../utils/managed-command-cli-review.js';
import { describeNativeToolClosure } from '../../../utils/native-tool-review.js';
import { renderShellCommand } from '../../equivalent-command.js';
import type { CellValue, DocumentSection, KeyValue, ViewProjector } from '../document.js';
import type { RenderOptions } from '../style.js';
import { nativeToolSections } from '../shared.js';

type PublicPackageSummary = Pick<ManagedCommandPackageView,
  'selector' | 'packageId' | 'availability' | 'subcommands' | 'hasFallback' | 'requiresPlatformContext'>;
type PublicPackageDetail = Omit<ManagedCommandPackageView, 'subcommands' | 'hasFallback'>;
type PublicCommand = UserCommandView | PublicPackageDetail;
type ManagementData = Pick<CommandManagementResult, 'changes' | 'packageReview' | 'nativeToolChanges' | 'recoveryActions'> & {
  commands: PublicCommand[];
  packages: PublicPackageSummary[];
  orphanedPackages: PublicPackageSummary[];
};

function availability(value: string): CellValue {
  return value === 'ready' ? { text: '✓ ready', tone: 'success' }
    : value === 'unavailable' ? { text: '× unavailable', tone: 'error' }
      : { text: '· ' + value, tone: 'muted' };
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

function commandDetail(entry: PublicCommand, options: RenderOptions): DocumentSection[] {
  const metadata: KeyValue[] = [{ label: 'Status', value: availability(entry.availability) }];
  const blocks: DocumentSection[] = [];
  if ('id' in entry) {
    metadata.unshift({ label: 'Name', value: entry.name }, { label: 'ID', value: entry.id }, { label: 'Owner', value: 'User' });
    if (entry.launch) {
      metadata.push({ label: 'Runner', value: entry.launch.runner }, { label: 'Entry', value: entry.launch.entry },
        { label: 'Working directory', value: entry.launch.cwd });
      if (options.verbose) metadata.push({ label: 'Launch arguments', value: JSON.stringify(entry.launch.args) });
    }
  } else {
    metadata.unshift({ label: 'Selector', value: entry.selector }, { label: 'Owner', value: 'Plugin' },
      { label: 'Plugin version', value: entry.pluginVersion ?? 'unknown' });
    metadata.push({ label: 'Platform context', value: entry.requiresPlatformContext === null ? 'unknown' : entry.requiresPlatformContext ? 'required' : 'not required' },
      { label: 'Runtime config platforms', value: entry.runtimeConfigPlatforms.join(', ') || 'none' });
    if (options.verbose) {
      metadata.push({ label: 'Package ID', value: entry.packageId });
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
  }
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
    const users = commands.filter((entry): entry is UserCommandView => 'id' in entry);
    if (users.length) sections.push({ title: 'User Commands', blocks: [{
      kind: 'table', columns: [{ key: 'id' }, { key: 'name', flexWrap: true }, { key: 'status' }],
      rows: users.map((entry) => ({ id: entry.id, name: entry.name, status: availability(entry.availability) })),
    }] });
    if (result.status === 'success' && data.commands && !commands.length && !packages.length && !orphaned.length)
      sections.push({ blocks: [{ kind: 'note', tone: 'muted', text: 'No managed commands or plugin command packages.' }] });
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
  if (data.recoveryActions?.length) sections.push({ title: 'Recovery', blocks: [{
    kind: 'list', items: [...new Set(data.recoveryActions)].map((text) => ({ marker: '•', text })),
  }] });
  return { sections };
};

function capabilityGrid(capabilities: string[], options: RenderOptions): DocumentSection {
  const cellWidth = Math.max(1, ...capabilities.map((name) => stringWidth(name))) + 2;
  const count = Math.max(1, Math.floor((options.width + 2) / cellWidth));
  const lines: string[] = [];
  for (let start = 0; start < capabilities.length; start += count) {
    lines.push(capabilities.slice(start, start + count).map((name, i, row) =>
      name + (i < row.length - 1 ? ' '.repeat(cellWidth - stringWidth(name)) : '')).join(''));
  }
  return { title: 'Capabilities (' + capabilities.length + ')', blocks: [{ kind: 'raw', lines }] };
}

type SelfData = Partial<Pick<AwSelfDescribeResult, 'awVersion' | 'coreVersion' | 'capabilities'>
  & Pick<AwSelfCheckResult, 'source' | 'plugin' | 'requiredCapabilities' | 'missingCapabilities' | 'observations' | 'capabilitySetDigest'>>;

export const selfView: ViewProjector = (result, options) => {
  const data = result.data as SelfData;
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  if (data.awVersion) summary.push({ label: 'AW version', value: data.awVersion });
  if (data.coreVersion) summary.push({ label: 'Core version', value: data.coreVersion });
  if (options.verbose && data.capabilitySetDigest) summary.push({ label: 'Capability set digest', value: data.capabilitySetDigest });
  if (result.command === 'self.describe') {
    if (data.capabilities?.length) sections.push(capabilityGrid(data.capabilities, options));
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

interface HelpData {
  command: string;
  description: string;
  arguments: Array<{ name: string; required: boolean; variadic: boolean; description: string }>;
  options: Array<{ flags: string; description: string; required: boolean; choices: string[] | null }>;
  commands: Array<{ command: string; description: string }>;
  rules: string[];
  effects: string[];
  examples: string[][];
}

export const helpView: ViewProjector = (result) => {
  const data = result.data as Partial<HelpData>;
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  if (data.command) summary.push({ label: 'Command', value: data.command.replaceAll('.', ' ') });
  if (data.description) summary.push({ label: 'Description', value: data.description });
  if (data.arguments?.length) sections.push({ title: 'Arguments', blocks: [{
    kind: 'table', columns: [{ key: 'argument' }, { key: 'description', flexWrap: true }],
    rows: data.arguments.map((arg) => ({ argument: (arg.required ? '<' : '[') + arg.name + (arg.variadic ? '...' : '') + (arg.required ? '>' : ']'), description: arg.description })),
  }] });
  if (data.options?.length) sections.push({ title: 'Options', blocks: [{
    kind: 'table', columns: [{ key: 'option' }, { key: 'description', flexWrap: true }],
    rows: data.options.map((option) => ({ option: option.flags, description: [option.description, option.required ? 'Required.' : '', option.choices?.length ? 'Choices: ' + option.choices.join(', ') : ''].filter(Boolean).join(' ') })),
  }] });
  if (data.commands?.length) sections.push({ title: 'Commands', blocks: [{
    kind: 'table', columns: [{ key: 'command' }, { key: 'description', flexWrap: true }],
    rows: data.commands.map((entry) => ({ command: entry.command.replaceAll('.', ' '), description: entry.description })),
  }] });
  for (const [title, entries] of [['Rules', data.rules], ['Effects', data.effects]] as const) {
    if (entries?.length) sections.push({ title, blocks: [{ kind: 'list', items: entries.map((text) => ({ marker: '•', text })) }] });
  }
  if (data.examples?.length) sections.push({ title: 'Examples', blocks: [{
    kind: 'list', items: data.examples.map((argv) => ({ marker: '$', text: renderShellCommand(argv, 'posix') })),
  }] });
  return { summary, sections };
};

export const versionView: ViewProjector = (result) => {
  const data = result.data as { version?: string };
  return { summary: data.version ? [{ label: 'Version', value: data.version }] : [], sections: [] };
};

export const tuiView: ViewProjector = () => ({ sections: [] });
