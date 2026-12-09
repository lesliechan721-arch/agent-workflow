import type { DevGuideData } from '../../../commands/dev-guide.js';
import type { PluginGuideData } from '../../../commands/plugin-guide.js';
import type { EvalProviderDoctorResult } from '@lesliechan721/agent-skill-eval';
import type { CatalogStatusReceipt } from '../../../commands/catalog-status.js';
import type { CatalogPublishApplyReceipt, CatalogPublishCiData, CatalogPublishPlanReceipt, CatalogPublicationFailureOutcome } from '../../../commands/catalog-publish.js';
import type { CatalogDevActivateReceipt, CatalogDevDeactivateReceipt, CatalogDevStatusReceipt, DevSourceSyncData } from '../../../commands/catalog-dev-source.js';
import type { CatalogInitCiData } from '../../../commands/catalog-init-ci.js';
import type { PluginRequirementsResult } from '../../../commands/aw-capabilities.js';
import { renderPluginCapabilities, type PluginCapabilitiesResult } from '../../../commands/plugin-capabilities.js';
import type { ReviewInspectionReceipt } from '../../../commands/review-inspection.js';
import type { ReviewPreparationV1 } from '../../../commands/review-preparation.js';
import type { PrepareSkillEvalReceipt } from '../../../commands/skill-eval.js';
import type { CatalogSourcePreflightInventory } from '../../../commands/catalog-source.js';
import type { PortableMaterializeReceipt } from '../../../portable/commands.js';
import type { SkillValidationResult } from '../../../utils/skill-validation.js';
import type { Diagnostic } from '../../public-result.js';
import type { CellValue, DocumentSection, KeyValue, ListItem, ResultDocument, ViewProjector } from '../document.js';
import type { RenderOptions, TableColumn } from '../style.js';

// These views consume the public receipt projection, not live service objects.
// Failed requests can contain only a subset of the success receipt.
type SummaryField = [label: string, value: string | number | boolean | null | undefined];
function summary(...fields: SummaryField[]): KeyValue[] {
  return fields.flatMap(([label, value]) => value === null || value === undefined ? [] : [{
    label, value: typeof value === 'boolean' ? (value ? 'yes' : 'no') : String(value),
  }]);
}
function joined(values: readonly string[] | undefined): string | undefined {
  return values?.length ? values.join(', ') : values ? '-' : undefined;
}
function text(value: string | null | undefined): string { return value ?? '-'; }
function table(title: string, columns: TableColumn[], rows: Array<Record<string, CellValue>>, emptyText?: string): DocumentSection {
  return { title, blocks: [{ kind: 'table', columns, rows, emptyText }] };
}
function details(title: string, pairs: KeyValue[]): DocumentSection {
  return { title, blocks: [{ kind: 'kv', pairs }] };
}
function listSection(title: string, items: ListItem[]): DocumentSection {
  return { title, blocks: [{ kind: 'list', items }] };
}
function namedList(title: string, values: readonly string[] | undefined): DocumentSection {
  return listSection(title, (values ?? []).map((value) => ({ marker: '•', text: value })));
}
function validMark(value: boolean | undefined): CellValue {
  return value === undefined ? '?' : { text: value ? '✓' : '×', tone: value ? 'success' : 'error' };
}
function stateMark(state: string): CellValue {
  if (['ready', 'current', 'completed', 'published', 'supported'].includes(state)) return { text: `✓ ${state}`, tone: 'success' };
  if (['invalid', 'failed'].includes(state)) return { text: `× ${state}`, tone: 'error' };
  if (['missing', 'stale', 'unsupported', 'partial', 'uncertain'].includes(state)) return { text: `! ${state}`, tone: 'warning' };
  return state;
}

function catalogStatus(data: Partial<CatalogStatusReceipt>, { verbose }: RenderOptions): ResultDocument {
  const { catalog, workspace, git, snapshot, plugins, dependencyGraph, issues } = data;
  const catalogLabel = catalog && [catalog.displayName, catalog.version].filter(Boolean).join(' · ');
  const fields = summary(
    ['Catalog', catalog ? (catalogLabel || 'unavailable') + (catalog.channel ? ` (${catalog.channel})` : '') + (catalog.valid ? '' : ' (invalid)') : undefined],
    ['Workspace', workspace ? `${workspace.root} (${workspace.valid ? 'valid' : 'invalid'})` : data.workspaceRoot],
    ['Git', git ? (git.checked ? `${git.sourceHead?.slice(0, 7) ?? 'unknown'} · ${git.clean === null ? 'unknown' : git.clean ? 'clean' : 'dirty'}` : 'not checked') : undefined],
    ['Snapshot', snapshot?.state],
    ['Dependency graph', dependencyGraph?.valid === false ? 'invalid' : undefined],
  );
  const sections: DocumentSection[] = [];
  if (plugins) sections.push(table(`Plugins (${plugins.length})`, [
    { key: 'plugin' }, { key: 'version' }, { key: 'valid' }, { key: 'dependencies' },
  ], plugins.map((plugin) => ({ plugin: plugin.name, version: plugin.version, valid: validMark(plugin.sourceValid), dependencies: joined(plugin.dependencies) ?? '-' })), 'No plugins.'));
  // The issues themselves are promoted to the common diagnostics section by
  // projectReceipt. Show a compact issue inventory here, without repeating them.
  if (issues?.length) sections.push(details('Issues', summary(
    ['Blocking', issues.filter((issue) => issue.blocking).length], ['Advisory', issues.filter((issue) => !issue.blocking).length],
  )));
  if (verbose) sections.push(details('Catalog evidence', summary(
    ['Workspace resolution', workspace?.resolvedFrom ?? data.workspaceRootResolvedFrom], ['Workspace identity', workspace?.identity],
    ['Catalog owner', catalog?.ownerName], ['Owner URL', catalog?.ownerUrl], ['Source head', git?.sourceHead],
    ['Dependency order', joined(dependencyGraph?.order)], ['Snapshot path', snapshot?.path],
    ['Snapshot valid', snapshot?.valid], ['Snapshot version', snapshot?.catalogVersion], ['Snapshot digest', snapshot?.snapshotDigest],
    ['Source identity matches', snapshot?.sourceIdentityMatches],
  )));
  return { summary: fields, sections };
}

type PublicationData = Partial<Pick<CatalogPublishPlanReceipt, 'workspaceRoot' | 'workspaceRootResolvedFrom' | 'workspaceIdentity'
  | 'catalogVersion' | 'channel' | 'remote' | 'remoteResolvedFrom' | 'remoteUrl' | 'fetchUrl' | 'pushUrl' | 'branch' | 'branchResolvedFrom'
  | 'parent' | 'tag' | 'expectedCommit' | 'sourceHead' | 'pluginCount' | 'snapshotDigest' | 'planDigest' | 'descriptor' | 'state'>
  & Pick<CatalogPublishApplyReceipt, 'commit' | 'reconciliation'>
  & Omit<CatalogPublicationFailureOutcome, 'state' | 'journalState'>
  & { prepared: boolean; mode: 'dry-run' | 'publish'; readyToPublish: boolean; journalState: CatalogPublishCiData['journalState'] }>;
function publication(data: PublicationData, { verbose }: RenderOptions): ResultDocument {
  const fields = summary(
    ['Mode', data.mode], ['Ready to publish', data.readyToPublish],
    ['State', data.state], ['Workspace', data.workspaceRoot], ['Version', data.catalogVersion], ['Channel', data.channel],
    ['Plan digest', data.planDigest], ['Remote', data.remote], ['Branch', data.branch], ['Tag', data.tag],
    ['Expected commit', data.expectedCommit], ['Commit', data.commit], ['Journal state', data.journalState ?? (data.prepared || data.reconciliation ? data.state : undefined)],
    ['Reconciliation', data.reconciliation], ['Remote write attempted', data.remoteWriteAttempted], ['Remote verified', data.remoteVerified],
    ['Plugins', data.pluginCount], ['Prepared', data.prepared],
  );
  const sections = verbose ? [details('Publication evidence', summary(
    ['Workspace identity', data.workspaceIdentity], ['Workspace resolution', data.workspaceRootResolvedFrom],
    ['Remote resolution', data.remoteResolvedFrom], ['Remote URL', data.remoteUrl], ['Fetch URL', data.fetchUrl], ['Push URL', data.pushUrl],
    ['Branch resolution', data.branchResolvedFrom], ['Parent', data.parent], ['Source head', data.sourceHead],
    ['Snapshot digest', data.snapshotDigest], ['Remote identity', data.descriptor?.remote.identityDigest],
  ))] : [];
  return { summary: fields, sections };
}

interface WorkspaceData { workspaceRoot?: string; workspaceRootResolvedFrom?: string }
function workspaceDetails(data: WorkspaceData, options: RenderOptions): DocumentSection[] {
  return options.verbose ? [details('Workspace evidence', summary(['Resolved from', data.workspaceRootResolvedFrom]))] : [];
}
interface ScaffoldData extends WorkspaceData {
  pluginName?: string; skillName?: string; pluginRoot?: string; skillDirectory?: string; version?: string;
  files?: string[]; created?: string[] | boolean;
}
function scaffold(data: ScaffoldData, options: RenderOptions): ResultDocument {
  return {
    summary: summary(['Plugin', data.pluginName], ['Skill', data.skillName], ['Version', data.version], ['Workspace', data.workspaceRoot],
      ['Plugin root', data.pluginRoot], ['Skill directory', data.skillDirectory],
      ['Created', typeof data.created === 'boolean' ? data.created : data.created?.length ?? data.files?.length]),
    sections: [namedList('Created files', data.files ?? (Array.isArray(data.created) ? data.created : undefined)),
      ...workspaceDetails(data, options)],
  };
}

interface VersionIssue { code?: string; message: string }
interface VersionCheck {
  plugin: string; ok: boolean; status: string; baseVersion?: string | null; currentVersion?: string | null;
  baseTarget?: string | null; currentTarget?: string | null; productionChanged?: boolean | null;
  baseDigest?: string | null; currentDigest?: string | null; changedPaths?: string[];
  warnings?: Array<string | VersionIssue>; errors?: Array<string | VersionIssue>;
}
interface VersionReport extends WorkspaceData {
  policy?: string; base?: { requested?: string; commit?: string | null }; requestedBase?: string; baseCommit?: string;
  checkedPlugins?: number; checks?: VersionCheck[];
}
function versionReport(data: VersionReport, { verbose }: RenderOptions, diagnostics: Diagnostic[]): ResultDocument {
  const fields = summary(['Workspace', data.workspaceRoot], ['Policy', data.policy],
    ['Base', data.base?.requested ?? data.requestedBase], ['Base commit', data.base?.commit ?? data.baseCommit], ['Checked plugins', data.checkedPlugins]);
  const sections: DocumentSection[] = [];
  if (data.checks) {
    sections.push(table('Version checks', [
      { key: 'plugin' }, { key: 'base' }, { key: 'current' }, { key: 'status' }, { key: 'changed', label: 'Production changed' },
    ], data.checks.map((check) => ({ plugin: check.plugin, base: text(check.baseTarget ?? check.baseVersion),
      current: text(check.currentTarget ?? check.currentVersion), status: { text: check.status, tone: check.ok ? 'success' : 'error' },
      changed: check.productionChanged === null || check.productionChanged === undefined ? '-' : check.productionChanged ? 'yes' : 'no',
    })), 'No plugin changes to check.'));
    // Some version check observations are part of the nested report only. Do
    // not lose those, or repeat messages promoted to public diagnostics.
    const notes = data.checks.flatMap((check) => [
      ...(check.errors ?? []).map((issue) => ({ issue, severity: 'error' as const })),
      ...(check.warnings ?? []).map((issue) => ({ issue, severity: 'warning' as const })),
    ].flatMap(({ issue, severity }): ListItem[] => {
      const message = typeof issue === 'string' ? issue : issue.message;
      if (diagnostics.some((entry) => entry.severity === severity && entry.message === message
        && (!entry.subject?.pluginId || entry.subject.pluginId === check.plugin))) return [];
      const code = typeof issue === 'string' ? '' : issue.code ? `[${issue.code}] ` : '';
      return [{ marker: { text: severity === 'error' ? '×' : '!', tone: severity }, text: `${check.plugin} · ${code}${message}` }];
    }));
    sections.push(listSection('Version check notices', notes));
    if (verbose) sections.push(listSection('Version evidence', data.checks.map((check) => ({
      marker: '•', text: check.plugin, sublines: [
        ...(check.baseDigest ? [`Base digest: ${check.baseDigest}`] : []), ...(check.currentDigest ? [`Current digest: ${check.currentDigest}`] : []),
        ...(check.changedPaths ?? []).map((path) => `Changed: ${path}`),
      ],
    }))));
  }
  if (verbose) fields.push(...summary(['Workspace resolution', data.workspaceRootResolvedFrom]));
  return { summary: fields, sections };
}

interface ValidationData extends WorkspaceData {
  pluginDirectory?: string; profile?: string; claudeSkillProfile?: string; versionCheck?: VersionReport | null;
  plugin?: { name?: string; version?: string; id?: string } | string;
  missingCapabilities?: string[]; availableCapabilities?: string[];
}
function pluginValidation(data: ValidationData, options: RenderOptions, diagnostics: Diagnostic[]): ResultDocument {
  const report = data.versionCheck ? versionReport(data.versionCheck, options, diagnostics) : { summary: [], sections: [] };
  const plugin = typeof data.plugin === 'string' ? data.plugin : data.plugin?.name ?? data.plugin?.id;
  return { summary: [
    ...summary(['Plugin', plugin], ['Version', typeof data.plugin === 'object' ? data.plugin?.version : undefined],
      ['Plugin directory', data.pluginDirectory], ['Workspace', data.workspaceRoot], ['Profile', data.profile], ['Claude Skill profile', data.claudeSkillProfile]),
    ...(report.summary ?? []),
  ], sections: [
    ...report.sections,
    namedList('Missing capabilities', data.missingCapabilities),
    ...(options.verbose ? [namedList('Available capabilities', data.availableCapabilities), details('Workspace resolution', summary(['Resolved from', data.workspaceRootResolvedFrom]))] : []),
  ] };
}

function requirements(data: Partial<PluginRequirementsResult>, { verbose }: RenderOptions): ResultDocument {
  const fields = summary(['Plugin', data.plugin?.name], ['Version', data.plugin?.version], ['Workspace', data.workspaceRoot],
    ['Action', data.mutation?.action], ['Capability', data.mutation?.capability], ['Changed', data.mutation?.changed],
    ['Observations', data.observations?.length]);
  const sections: DocumentSection[] = [
    details('Requirements', summary(['Declared', joined(data.declared)], ['Derived', joined(data.derived)],
      ['Detected', joined(data.detected)], ['Effective', joined(data.effective)], ['Unsupported', joined(data.unsupportedByCurrentAw)])),
    listSection('Observations', (data.observations ?? []).filter((entry) => verbose || entry.blocking).map((entry) => ({
      marker: { text: entry.blocking ? '×' : '·', tone: entry.blocking ? 'error' : 'muted' },
      text: `[${entry.code}] ${entry.path}`, sublines: [entry.message,
        ...summary(['Provenance', entry.provenance], ['Command', entry.code === 'aw-command-dynamic' ? undefined : entry.command], ['Capability', entry.capability]).map(({ label, value }) => `${label}: ${value}`),
      ],
    }))),
  ];
  if (verbose) sections.push(details('Requirements evidence', summary(['Plugin directory', data.pluginDirectory],
    ['Workspace resolution', data.workspaceRootResolvedFrom], ['Capability set digest', data.capabilitySetDigest])));
  else if (data.observations?.length) sections.push({ blocks: [{ kind: 'note', tone: 'muted', text: 'Tip: Run with --verbose for individual capability observations.' }] });
  return { summary: fields, sections };
}

type SkillExportData = Partial<PortableMaterializeReceipt> & { compatibility?: { missingCapabilities?: string[]; availableCapabilities?: string[] } };
function skillExport(data: SkillExportData, { verbose }: RenderOptions): ResultDocument {
  const fields = summary(['Plugin', data.plugin?.id], ['Version', data.plugin?.version], ['Platform', data.platform],
    ['Scope', data.scope], ['Output', data.out], ['Source binding', data.sourceBindingPath], ['Requested Skills', joined(data.requestedSkills)],
    ['Dependencies', joined(data.dependencies)]);
  const sections: DocumentSection[] = [];
  if (data.selectedSkills) sections.push(table(`Skills (${data.selectedSkills.length})`, [
    { key: 'skill' }, { key: 'provider' }, { key: 'relation' }, { key: 'dynamic' }, { key: 'description', flexWrap: true },
  ], data.selectedSkills.map((skill) => ({ skill: skill.name, provider: skill.providerPluginId,
    relation: skill.relation, dynamic: skill.dynamic ? 'yes' : 'no', description: skill.shortDescription ?? skill.description,
  })), 'No Skills exported.'));
  sections.push(namedList('Missing capabilities', data.compatibility?.missingCapabilities));
  if (verbose) sections.push(namedList('Available capabilities', data.compatibility?.availableCapabilities), details('Export evidence', summary(['Source', data.plugin?.sourceId], ['Source identity', data.plugin?.sourceIdentity],
    ['Config digest', data.configDigest], ['Materialization digest', data.materializationDigest], ['Output digest', data.outputDigest])),
  listSection('Skill evidence', (data.selectedSkills ?? []).map((skill) => ({ marker: '•', text: skill.name,
    sublines: [`Provider: ${skill.providerDisplayName}`, skill.description, `Files digest: ${skill.filesDigest}`,
      ...(skill.shortDescriptionSource ? [`Short description source: ${skill.shortDescriptionSource}`] : []),
      ...(skill.configDigest ? [`Config digest: ${skill.configDigest}`] : [])],
  }))));
  return { summary: fields, sections };
}

type ReviewData = Partial<Pick<ReviewInspectionReceipt, 'target' | 'view' | 'snapshot' | 'sources' | 'skills'>
  & Pick<ReviewPreparationV1, 'sourceBindingPath' | 'issues'>>;
function review(data: ReviewData, { verbose }: RenderOptions): ResultDocument {
  const fields = summary(['Target', data.target?.path], ['Kind', data.target?.kind], ['View', data.view], ['Snapshot', data.snapshot?.state],
    ['Source binding', data.sourceBindingPath]);
  const sections: DocumentSection[] = [];
  if (data.skills) sections.push(table(`Skills (${data.skills.length})`, [
    { key: 'skill' }, { key: 'platform' }, { key: 'scope' }, { key: 'state', label: 'Final state' },
  ], data.skills.map((skill) => ({ skill: skill.skill, platform: text(skill.profile.platform), scope: text(skill.profile.scope), state: stateMark(skill.state) })), 'No Skills selected.'));
  // These producer codes identify explicit source/output/binding locations.
  // The cleanup residue is the retained staging sibling of the requested --out,
  // intentionally public for recovery; arbitrary internal issue paths are not.
  const recoveryLocations = new Set(['cleanupResidue', 'unsafeOutput']);
  const reviewLocations = new Set(['snapshotStale', 'snapshotInvalid', 'sourceBindingDrifted', 'materializationNotSelected',
    'componentUnmet', 'requiredFinalMissing', 'dynamicComponentsUnprepared', 'sourceChanged', 'unsupportedProfile']);
  sections.push(listSection('Issue locations', (data.issues ?? []).flatMap((issue) =>
    issue.path && (recoveryLocations.has(issue.code) || verbose && reviewLocations.has(issue.code))
      ? [{ marker: '•', text: `[${issue.code}] ${issue.path}` }] : [])));
  if (verbose) sections.push(namedList('Sources', data.sources), details('Snapshot evidence', summary(['Snapshot path', data.snapshot?.path])),
    listSection('Skill evidence', (data.skills ?? []).map((skill) => ({ marker: '•', text: skill.skill, sublines: [
      `Source: ${skill.sourcePath}`, `Final: ${skill.finalPath ?? 'not available'}`, ...(skill.evidencePath ? [`Evidence: ${skill.evidencePath}`] : []),
      ...(skill.profile.inputDigest ? [`Input digest: ${skill.profile.inputDigest}`] : []), ...(skill.digest ? [`Final digest: ${skill.digest}`] : []),
    ] }))));
  else if (data.skills?.length) sections.push({ blocks: [{ kind: 'note', tone: 'muted', text: 'Tip: Run with --verbose for source, final, and binding evidence.' }] });
  return { summary: fields, sections };
}

function evalCheck(data: Partial<EvalProviderDoctorResult>, { verbose }: RenderOptions): ResultDocument {
  const fields = summary(['Providers', joined(data.providers)], ['Codex executable', data.codex ? (data.codex.resolvedExecutable ? 'available' : 'not found') : undefined],
    ['Model', data.codex?.runtimeConfig.model], ['Model provider', data.codex?.runtimeConfig.modelProvider],
    ['Credential source', data.codex?.runtimeConfig.credentialSource], ['Permission', data.permission?.status],
    ['Keychain', data.keychain?.status], ['Process management', data.processManagement?.defaultMode],
    ['Cleanup', data.cleanup ? `${data.cleanup.supported ? 'supported' : 'unsupported'} (${data.cleanup.mechanism})` : undefined]);
  const sections: DocumentSection[] = [details('Provider readiness', summary(['Managed available', data.processManagement?.managedAvailable],
    ['Unmanaged available', data.processManagement?.unmanagedAvailable], ['Permission profile', data.permission?.profile],
    ['Platform', data.cleanup?.platform]))];
  if (data.credentials) sections.push(table('Credentials', [{ key: 'name' }, { key: 'status' }], data.credentials.map((entry) => ({
    name: entry.name, status: { text: entry.present ? '✓ present' : '· absent', tone: entry.present ? 'success' : 'muted' },
  })), 'No credential presence checks.'));
  if (verbose) sections.push(details('Executable evidence', summary(['Requested executable', data.codex?.requestedExecutable],
    ['Resolved executable', data.codex?.resolvedExecutable], ['Keychain platform', data.keychain?.platform])));
  return { summary: fields, sections };
}

interface DevSourceData {
  state?: CatalogDevActivateReceipt['state'];
  ready?: boolean;
  workspaceIdentity?: string | null;
  snapshot?: Partial<CatalogDevActivateReceipt['snapshot'] & CatalogDevStatusReceipt['snapshot']>;
  source?: {
    id?: string | null;
    action?: CatalogDevActivateReceipt['source']['action'] | CatalogDevDeactivateReceipt['source']['action'];
    primary?: boolean | null;
    previousPrimary?: boolean;
    exists?: boolean;
    pathMatches?: boolean | null;
  };
  active?: Partial<CatalogDevStatusReceipt['active']>;
  replacementPrimarySourceId?: string | null;
  impact?: CatalogSourcePreflightInventory | null;
}
function devSource(data: DevSourceData, { verbose }: RenderOptions): ResultDocument {
  const { source, active, snapshot, impact } = data;
  const fields = summary(['State', data.state], ['Source', source?.id], ['Ready', data.ready], ['Source action', source?.action],
    ['Source exists', source?.exists], ['Primary', source?.primary], ['Previously primary', source?.previousPrimary],
    ['Path matches workspace', source?.pathMatches], ['Snapshot', snapshot?.state], ['Snapshot action', snapshot?.action],
    ['Snapshot valid', snapshot?.valid], ['Active exists', active?.exists], ['Active ready', active?.ready], ['Digest matches snapshot', active?.digestMatchesSnapshot],
    ['Compatibility', active?.compatibility?.state], ['Replacement primary', data.replacementPrimarySourceId]);
  const sections: DocumentSection[] = [];
  if (active?.compatibility?.state === 'unsupported') sections.push(namedList('Missing capabilities', active.compatibility.missingCapabilities));
  if (impact) {
    sections.push(details('Impact', summary(['Inventory complete', impact.inventoryComplete], ['References', impact.references.length],
      ['Primary change', impact.primaryChange ? `${impact.primaryChange.fromSourceId} → ${impact.primaryChange.toSourceId}` : 'none'])));
    sections.push(listSection('Inventory issues', impact.errors.map((entry) => ({ marker: { text: '!', tone: 'warning' }, text: `${entry.code} · ${entry.kind}`,
      ...(verbose && entry.relevance ? { sublines: entry.relevance.global ? ['Scope: global'] : summary(
        ['Source', entry.relevance.sourceId], ['Plugin', entry.relevance.pluginName], ['Platform', entry.relevance.platform], ['Scope', entry.relevance.scope],
      ).map(({ label, value }) => `${label}: ${value}`) } : {}),
    }))));
    if (verbose) sections.push(table('References', [
      { key: 'category' }, { key: 'source' }, { key: 'plugin' }, { key: 'platform' }, { key: 'scope' }, { key: 'project' }, { key: 'marketplace' },
    ], impact.references.map((entry) => ({ category: entry.category, source: entry.sourceId, plugin: text(entry.pluginId),
      platform: text(entry.platform), scope: text(entry.scope), project: text(entry.projectRecord), marketplace: text(entry.marketplaceName),
    }))));
  }
  if (verbose) sections.push(details('Development source evidence', summary(['Workspace identity', data.workspaceIdentity],
    ['Snapshot digest', snapshot?.digest], ['Active digest', active?.snapshotDigest],
    ['Required capabilities', active?.compatibility?.state === 'unsupported' ? joined(active.compatibility.requiredCapabilities) : undefined])));
  return { summary: fields, sections };
}

export const devView: ViewProjector = (result, options) => {
  const data = result.data;
  switch (result.command) {
    case 'dev.catalog.status': return catalogStatus(data as Partial<CatalogStatusReceipt>, options);
    case 'dev.catalog.publish.plan': case 'dev.catalog.publish.apply': case 'dev.catalog.publish.ci':
      return publication(data as PublicationData, options);
    case 'dev.catalog.init-ci': {
      const d = data as Partial<CatalogInitCiData>;
      return { summary: summary(['Provider', d.provider], ['Workflow', d.workflowPath], ['Action', d.action],
        ['Working directory', d.workspaceWorkingDirectory], ['Branch', d.branch], ['Tag pattern', d.tagPattern]), sections: [] };
    }
    case 'dev.catalog.create': {
      const d = data as WorkspaceData & { metadataPath?: string; catalogVersion?: string };
      return { summary: summary(['Workspace', d.workspaceRoot], ['Catalog version', d.catalogVersion], ['Metadata', d.metadataPath]), sections: workspaceDetails(d, options) };
    }
    case 'dev.catalog.version': {
      const d = data as WorkspaceData & { catalogVersion?: string; changed?: boolean };
      return { summary: summary(['Workspace', d.workspaceRoot], ['Catalog version', d.catalogVersion], ['Changed', d.changed]), sections: workspaceDetails(d, options) };
    }
    case 'dev.catalog.build': {
      const d = data as WorkspaceData & { outputRoot?: string; catalogVersion?: string; channel?: string; pluginNames?: string[] };
      return { summary: summary(['Workspace', d.workspaceRoot], ['Catalog version', d.catalogVersion], ['Channel', d.channel], ['Output', d.outputRoot]),
        sections: [namedList(`Plugins (${d.pluginNames?.length ?? 0})`, d.pluginNames), ...workspaceDetails(d, options)] };
    }
    case 'dev.catalog.validate': {
      const d = data as { snapshotDirectory?: string; catalogVersion?: string; channel?: string; snapshotDigest?: string };
      return { summary: summary(['Snapshot', d.snapshotDirectory], ['Catalog version', d.catalogVersion], ['Channel', d.channel]),
        sections: options.verbose ? [details('Snapshot evidence', summary(['Snapshot digest', d.snapshotDigest]))] : [] };
    }
    case 'dev.plugin.capabilities': {
      const d = data as Partial<PluginCapabilitiesResult>;
      const sections: DocumentSection[] = d.capabilities ? [{
        title: 'Plugin authoring capabilities', blocks: [{ kind: 'raw', lines: renderPluginCapabilities({ ...d, command: 'plugin:capabilities', schemaVersion: 1 } as PluginCapabilitiesResult).slice(1) }],
      }] : [];
      if (options.verbose && d.capabilities) sections.push(listSection('Capability provenance', Object.entries(d.capabilities).flatMap(([surface, entries]) =>
        (entries ?? []).map((entry) => ({ marker: '•', text: `${surface} · ${entry.field}`, sublines: [
          `Owner: ${entry.owner}`, ...entry.provenance,
        ] })))));
      return { summary: summary(['AW version', d.awVersion], ['Core version', d.coreVersion], ['Surface', d.surface]), sections };
    }
    case 'dev.plugin.requirements': return requirements(data as Partial<PluginRequirementsResult>, options);
    case 'dev.plugin.create': case 'dev.skill.create': return scaffold(data as ScaffoldData, options);
    case 'dev.plugin.status': return versionReport(data as VersionReport, options, result.diagnostics);
    case 'dev.plugin.validate': return pluginValidation(data as ValidationData, options, result.diagnostics);
    case 'dev.plugin.build': {
      const d = data as WorkspaceData & { pluginName?: string; outputRoot?: string; dependencies?: string[]; digest?: string };
      return { summary: summary(['Plugin', d.pluginName], ['Workspace', d.workspaceRoot], ['Output', d.outputRoot], ['Dependencies', joined(d.dependencies)]),
        sections: options.verbose ? [details('Build evidence', summary(['Workspace resolution', d.workspaceRootResolvedFrom], ['Digest', d.digest]))] : [] };
    }
    case 'dev.plugin.test': {
      const d = data as WorkspaceData & { pluginName?: string; exitCode?: number };
      return { summary: summary(['Plugin', d.pluginName], ['Workspace', d.workspaceRoot], ['Exit code', d.exitCode]), sections: workspaceDetails(d, options) };
    }
    case 'dev.plugin.remove': {
      const d = data as WorkspaceData & { baseCommit?: string; plugin?: { name: string; version: string | null; root: string }; removed?: boolean };
      return { summary: summary(['Plugin', d.plugin?.name], ['Version', d.plugin?.version], ['Workspace', d.workspaceRoot], ['Plugin root', d.plugin?.root],
        ['Removed', d.removed], ['Base commit', d.baseCommit]), sections: workspaceDetails(d, options) };
    }
    case 'dev.skill.validate': {
      const d = data as Partial<SkillValidationResult>;
      return { summary: summary(['Skill directory', d.skillDirectory], ['Frontmatter profile', d.frontmatterProfile], ['Codex metadata', d.codexMetadata]), sections: [] };
    }
    case 'dev.skill.export': return skillExport(data as SkillExportData, options);
    case 'dev.source.sync': {
      const d = data as Partial<DevSourceSyncData>;
      return { summary: summary(['Source', d.sourceId], ['Snapshot action', d.snapshot?.action],
        ['New Active', d.active?.changed], ['Active digest', d.active?.snapshotDigest]),
        sections: d.affectedPlugins?.length ? [namedList('Plugins to sync', d.affectedPlugins)] : [] };
    }
    case 'dev.source.activate': case 'dev.source.status': case 'dev.source.deactivate': return devSource(data as DevSourceData, options);
    case 'dev.review.inspect': case 'dev.review.prepare': return review(data as ReviewData, options);
    case 'dev.eval.check': return evalCheck(data as Partial<EvalProviderDoctorResult>, options);
    case 'dev.eval.prepare': {
      const d = data as Partial<PrepareSkillEvalReceipt>;
      return { summary: summary(['Suite', d.suite], ['Profile', d.profile], ['Platform', d.platform], ['Spec', d.specPath],
        ['Source binding', d.sourceBindingPath], ['Workspace', d.workspacePath]), sections: options.verbose ? [details('Eval evidence', summary(
          ['Target digest', d.targetDigest], ['Corpus digest', d.corpusDigest],
        ))] : [] };
    }
    default: return { sections: [] };
  }
};

export const devGuideView: ViewProjector = (result) => {
  if (result.status !== 'success') return { sections: [] }
  const data = result.data as DevGuideData
  if (data.mode === 'list') {
    return { title: 'Authoring guides', sections: [{ blocks: [{
      kind: 'list', items: data.items.map(({ id, title, summary }) => ({ marker: id, text: title, sublines: [summary] })),
    }] }] }
  }
  return { title: data.topic.title, sections: [
    { blocks: [{ kind: 'raw', lines: [data.topic.content] }] },
    ...(data.capabilities ? [{ blocks: [{
      kind: 'raw' as const,
      lines: renderPluginCapabilities({
        command: 'plugin:capabilities', schemaVersion: 1, awVersion: data.awVersion, coreVersion: data.coreVersion,
        surface: null, capabilities: data.capabilities,
      }),
    }] }] : []),
  ] }
}

export const pluginGuideView: ViewProjector = (result) => {
  if (result.status !== 'success') return { sections: [] }
  const { pluginId, version, guide } = result.data as PluginGuideData
  return {
    title: `${pluginId} ${version}`,
    sections: [{
      title: `${guide.relativePath} (untrusted author content)`,
      blocks: [{ kind: 'raw', lines: [guide.content] }],
    }],
  }
}
