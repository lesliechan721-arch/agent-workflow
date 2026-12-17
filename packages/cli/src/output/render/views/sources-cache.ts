import type { CatalogSourceMutationReceipt } from '../../../commands/catalog-source.js';
import type { CatalogStoreInspectionEntry, CatalogStorePruneResult, CatalogStoreStatusResult } from '../../../commands/catalog-store.js';
import type { CatalogGenerationStatusEntry } from '../../../utils/catalog-generation-service.js';
import type { CatalogGenerationSyncEvidence, CatalogGenerationSyncResult, CatalogSource, CatalogSourceImpact } from '../../../types.js';
import { compareStrictSemVer } from '../../../utils/manifest.js';
import type { CellValue, DocumentSection, KeyValue, ResultDocument, ViewProjector } from '../document.js';
import type { RenderOptions } from '../style.js';

type SourceEntry = CatalogGenerationStatusEntry & { configuration?: CatalogSource | null };
type RemoteEntry = {
  sourceId: string;
  checked: boolean;
  candidate?: CatalogGenerationSyncEvidence;
};
type SourceMutationData = { dryRun?: boolean } & Partial<CatalogSourceMutationReceipt & CatalogGenerationSyncResult>;
type CacheData = Partial<CatalogStoreStatusResult & Omit<CatalogStorePruneResult, 'command'>> & { preview?: boolean };

function add(pairs: KeyValue[], label: string, value: CellValue | undefined): void {
  if (value !== undefined) pairs.push({ label, value });
}

function lastSync(value: CatalogGenerationStatusEntry['lastSync']): string {
  if (!value?.syncedAt) return '-';
  const date = new Date(value.syncedAt);
  const time = Number.isNaN(date.valueOf()) ? value.syncedAt : date.toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  return value.state === 'failed' ? time + ' (failed)' : time;
}

function refCommit(value: { requestedRef?: string; resolvedCommit?: string } | undefined, verbose: boolean): string {
  const commit = value?.resolvedCommit;
  const shortCommit = commit && !verbose
    ? commit.startsWith('path:sha256:') ? commit.slice(0, 'path:sha256:'.length + 8) : commit.slice(0, 7)
    : commit;
  return [value?.requestedRef, shortCommit].filter(Boolean).join(' @ ') || '-';
}

function sourceStatus(entry: SourceEntry): CellValue {
  if (entry.errorCode) return { text: '× Unavailable', tone: 'error' };
  if (!entry.active) return { text: '• Needs sync', tone: 'warning' };
  if (entry.compatibility?.state === 'unsupported') return { text: '× Unsupported', tone: 'error' };
  if (entry.configMatchesActive === false) return { text: '• Needs sync', tone: 'warning' };
  if (entry.activeReady) return { text: '✓ Ready', tone: 'success' };
  return { text: '• Not ready', tone: 'warning' };
}

function remoteStatus(source: SourceEntry | undefined, remote: RemoteEntry): CellValue {
  const candidate = remote.candidate;
  if (!remote.checked || !candidate) return { text: '× Check failed', tone: 'error' };
  if (!source?.active) return { text: '• Candidate available', tone: 'warning' };
  if (source.active.logicalIdentity && candidate.logicalIdentity && source.active.logicalIdentity !== candidate.logicalIdentity) {
    return { text: '× Identity changed', tone: 'error' };
  }
  if (source.active.snapshotDigest && source.active.snapshotDigest === candidate.snapshotDigest) {
    return { text: '✓ Current', tone: 'success' };
  }
  if (source.configuration?.type === 'path') return { text: '• Local changes available', tone: 'warning' };
  if (source.catalogVersion && candidate.catalogVersion) {
    const comparison = compareStrictSemVer(candidate.catalogVersion, source.catalogVersion);
    if (comparison > 0) return { text: '• Update available', tone: 'warning' };
    if (comparison < 0) return { text: '× Rollback detected', tone: 'error' };
    if (source.active.snapshotDigest && candidate.snapshotDigest) return { text: '× Version conflict', tone: 'error' };
  }
  return { text: '• Candidate checked', tone: 'muted' };
}

function sourceStatusDocument(data: { primarySourceId?: string; sources?: SourceEntry[]; remote?: RemoteEntry[] }, options: RenderOptions): ResultDocument {
  const summary: KeyValue[] = [];
  add(summary, 'Primary', data.primarySourceId);
  const sections: DocumentSection[] = [];
  const sources = data.sources;
  if (sources) {
    sections.push({ blocks: [{
      kind: 'table',
      columns: [{ key: 'source' }, { key: 'type' }, { key: 'channel' }, { key: 'version' }, { key: 'status' },
        { key: 'ref', label: 'REF / COMMIT' }, { key: 'lastSync', label: 'LAST SYNC' }],
      rows: sources.map((entry) => ({
        source: entry.sourceId === data.primarySourceId ? { text: entry.sourceId, suffix: { text: '*', tone: 'accent' } } : entry.sourceId,
        type: entry.configuration?.type ?? '-',
        channel: entry.channel ?? '-', version: entry.catalogVersion ?? '-',
        status: sourceStatus(entry), ref: refCommit(entry.active, false), lastSync: lastSync(entry.lastSync),
      })),
      emptyText: 'No sources.',
    }] });
    const notices = sources.flatMap((entry) => {
      const sublines: CellValue[] = [];
      if (entry.active && entry.configMatchesActive === false) sublines.push('Configuration does not match Active. Sync the source.');
      if (entry.compatibility?.state === 'unsupported') {
        sublines.push('Compatibility: incompatible',
          'required: ' + entry.compatibility.requiredCapabilities.join(', '),
          'missing: ' + entry.compatibility.missingCapabilities.join(', '));
      }
      if (entry.lastSync?.state === 'failed' && entry.lastSync.errorCode) sublines.push('Last sync failed: ' + entry.lastSync.errorCode);
      return sublines.length ? [{ marker: { text: '!', tone: 'warning' } as const, text: entry.sourceId, sublines }] : [];
    });
    if (notices.length) sections.push({ title: 'Source Notices', blocks: [{ kind: 'list', items: notices }] });
  }

  if (data.remote) {
    sections.push({ title: 'Remote Candidates', blocks: [{
      kind: 'table',
      columns: [{ key: 'source' }, { key: 'channel' }, { key: 'candidate' },
        { key: 'status' }, { key: 'ref', label: 'REF / COMMIT' }],
      rows: data.remote.map((remote) => ({
        source: remote.sourceId, channel: remote.candidate?.channel ?? '-',
        candidate: remote.candidate?.catalogVersion ?? '-', ref: refCommit(remote.candidate, false),
        status: remoteStatus(sources?.find(({ sourceId }) => sourceId === remote.sourceId), remote),
      })),
    }] });
  }

  if (options.verbose && sources?.length) sections.push({
    title: 'Source Details', blocks: [{ kind: 'list', items: sources.map((entry) => {
      const configuration = entry.configuration;
      const sublines: string[] = [];
      if (configuration?.type === 'git') {
        if (configuration.url) sublines.push('URL: ' + configuration.url);
        if (configuration.subdir) sublines.push('Subdirectory: ' + configuration.subdir);
        if (configuration.refPolicy) sublines.push('Ref policy: ' + (configuration.refPolicy.type === 'explicit' ? configuration.refPolicy.ref : configuration.refPolicy.type));
      } else if (configuration?.type === 'path' && configuration.path) sublines.push('Path: ' + configuration.path);
      if (entry.configuredSourceIdentity) sublines.push('Configured source identity: ' + entry.configuredSourceIdentity);
      if (entry.active) {
        sublines.push('Active ref / commit: ' + refCommit(entry.active, true));
        if (entry.active.sourceIdentity) sublines.push('Active source identity: ' + entry.active.sourceIdentity);
        if (entry.active.snapshotDigest) sublines.push('Snapshot digest: ' + entry.active.snapshotDigest);
      }
      if (entry.storeKey) sublines.push('Store key: ' + entry.storeKey);
      const candidate = data.remote?.find((remote) => remote.sourceId === entry.sourceId)?.candidate;
      if (candidate) {
        sublines.push('Candidate ref / commit: ' + refCommit(candidate, true));
        if (candidate.snapshotDigest) sublines.push('Candidate snapshot digest: ' + candidate.snapshotDigest);
      }
      return { text: entry.sourceId, marker: '•', sublines };
    }) }],
  });
  return { summary, sections };
}

function referencesSection(title: string, references: CatalogSourceImpact['references']): DocumentSection {
  return { title, blocks: [{
    kind: 'table',
    columns: [{ key: 'category' }, { key: 'source' }, { key: 'plugin' }, { key: 'target' },
      { key: 'scope' }, { key: 'project' }, { key: 'marketplace' }],
    rows: references.map((entry) => ({
      category: entry.category, source: entry.sourceId, plugin: entry.pluginId ?? '-',
      target: entry.platform ?? '-', scope: entry.scope ?? '-', project: entry.projectRecord ?? '-', marketplace: entry.marketplaceName ?? '-',
    })),
  }] };
}

function sourceMutationDocument(data: SourceMutationData, options: RenderOptions): ResultDocument {
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  add(summary, 'Source', data.sourceId);
  add(summary, 'Primary', data.primarySourceId);
  if (data.dryRun) add(summary, 'Mode', 'Dry run (no changes)');
  else if (data.mode) add(summary, 'Mode', data.mode === 'check' ? 'Check (no activation)' : 'Sync');
  if (data.outcome) add(summary, 'Outcome', data.outcome);
  if (data.changed !== undefined) add(summary, 'Config changed', data.changed ? 'yes' : 'no');
  if (data.activeChanged !== undefined) add(summary, 'Active changed', data.activeChanged ? 'yes' : 'no');
  const primaryChange = data.primaryChange ?? data.impact?.primaryChange;
  if (primaryChange) add(summary, 'Primary change', primaryChange.fromSourceId + ' → ' + primaryChange.toSourceId);
  if (data.resolution) {
    add(summary, 'Version', data.resolution.catalogVersion);
    add(summary, 'Channel', data.resolution.channel);
    add(summary, 'Ref / commit', refCommit(data.resolution, options.verbose));
  }
  if (data.lastSync) add(summary, 'Last sync', lastSync(data.lastSync));
  if (data.mode === 'check' && data.active) add(summary, 'Active ref / commit', refCommit(data.active, options.verbose));

  const impact = data.impact;
  const references = impact?.references ?? data.references;
  if (impact || references) {
    const pairs: KeyValue[] = [];
    if (references) add(pairs, 'References', String(references.length));
    if (impact?.affectedReferences) add(pairs, 'Affected references', String(impact.affectedReferences.length));
    if (impact?.inventoryComplete !== undefined) add(pairs, 'Inventory', impact.inventoryComplete ? 'complete' : { text: 'Incomplete (impact unknown)', tone: 'warning' });
    const changes = impact?.changes;
    if (changes) {
      const counts = [
        ['added', changes.added], ['removed', changes.removed], ['changed', changes.changed],
        ['newly incompatible', changes.newlyIncompatible], ['dependency changes', changes.dependencyChanged],
        ['platform support changes', changes.platformSupportChanged],
      ] as const;
      add(pairs, 'Plugin changes', counts.filter(([, entries]) => entries?.length)
        .map(([label, entries]) => entries.length + ' ' + label).join(' · ') || 'none');
      if (options.verbose) {
        for (const [label, entries] of counts.slice(0, 5)) {
          if (entries?.length) add(pairs, label.charAt(0).toUpperCase() + label.slice(1), (entries as string[]).join(', '));
        }
        for (const change of changes.platformSupportChanged ?? []) add(pairs, 'Platform support', change.pluginId + ' · added: ' +
          (change.addedPlatforms.join(', ') || 'none') + ' · removed: ' + (change.removedPlatforms.join(', ') || 'none'));
      }
    }
    if (impact?.errors?.length) add(pairs, 'Inventory issues', [...new Set(impact.errors.map(({ code }) => code))].join(', '));
    if (pairs.length) sections.push({ title: 'Impact', blocks: [{ kind: 'kv', pairs }] });
    if (options.verbose && references?.length) sections.push(referencesSection('References', references));
    if (options.verbose && impact?.affectedReferences?.length) sections.push(referencesSection('Affected References', impact.affectedReferences));
  }
  if (options.verbose) {
    const pairs: KeyValue[] = [];
    add(pairs, 'Config digest', data.configDigest);
    add(pairs, 'Resolved source identity', data.resolution?.sourceIdentity);
    add(pairs, 'Resolved snapshot digest', data.resolution?.snapshotDigest);
    add(pairs, 'Active source identity', data.active?.sourceIdentity);
    add(pairs, 'Active snapshot digest', data.active?.snapshotDigest);
    if (pairs.length) sections.push({ title: 'Source Details', blocks: [{ kind: 'kv', pairs }] });
  }
  return { summary, sections };
}

export const sourcesView: ViewProjector = (result, options) => result.command === 'source.status'
  ? sourceStatusDocument(result.data as Parameters<typeof sourceStatusDocument>[0], options)
  : sourceMutationDocument(result.data as SourceMutationData, options);

function bytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return 'unknown';
  if (value < 1024) return value + ' B';
  const units = ['KiB', 'MiB', 'GiB', 'TiB'];
  let size = value / 1024;
  let index = 0;
  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index++;
  }
  return Number(size.toFixed(1)) + ' ' + units[index];
}

function age(ageMs: number | null | undefined): string {
  if (ageMs === null || ageMs === undefined) return 'unknown';
  const seconds = Math.floor(ageMs / 1000);
  if (seconds >= 86400) return Math.floor(seconds / 86400) + 'd';
  if (seconds >= 3600) return Math.floor(seconds / 3600) + 'h';
  if (seconds >= 60) return Math.floor(seconds / 60) + 'm';
  return seconds + 's';
}

function shortStoreKey(key: string, options: RenderOptions): string {
  if (options.verbose) return key;
  return key.replace(/^([a-f0-9]{8})[a-f0-9]{56}\/([a-f0-9]{8})[a-f0-9]{56}$/u, '$1…/$2…');
}

function cacheStatus(entry: CatalogStoreInspectionEntry): CellValue {
  switch (entry.status) {
    case 'active': return { text: '✓ Active', tone: 'success' };
    case 'retained': return { text: '· Retained', tone: 'muted' };
    case 'reclaimable': return { text: '• Reclaimable', tone: 'warning' };
    case 'error': return { text: '× Error', tone: 'error' };
  }
}

export const cacheView: ViewProjector = (result, options) => {
  const data = result.data as CacheData;
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  const entries = data.entries;
  const prune = result.command === 'cache.prune';
  const preview = data.preview ?? data.dryRun;
  if (prune && preview !== undefined) add(summary, 'Mode', preview ? 'Preview (dry run — no deletion)' : 'Prune');
  const inspected = entries && (data.totals || entries.length > 0 || result.status === 'success');
  if (inspected && entries) {
    const counts = (status: CatalogStoreInspectionEntry['status']) => entries.filter((entry) => entry.status === status).length;
    const reclaimable = data.totals?.reclaimableEntries ?? counts('reclaimable');
    const reclaimableBytes = data.totals ? data.totals.reclaimableBytes : data.reclaimableBytes;
    add(summary, prune ? 'Inspected' : 'Summary', [
      (data.totals?.entries ?? entries.length) + ' entries', counts('active') + ' active', counts('retained') + ' retained',
      reclaimable + ' reclaimable (' + bytes(reclaimableBytes) + ')',
      ...(counts('error') ? [counts('error') + ' errors'] : []),
    ].join(' · '));
  }
  if (!inspected && entries) add(summary, 'Summary', 'Inspection incomplete');
  if (prune) {
    if (data.deleted && (inspected || data.deleted.length)) add(summary, 'Deleted', data.deleted.length + ' entries (' + bytes(data.deletedBytes) + ')');
    if (data.retained && (inspected || data.retained.length)) add(summary, 'Retained', data.retained.length + ' entries');
  }
  if (inspected && entries) {
    const deleted = new Map(data.deleted?.map((entry) => [entry.storeKey, entry]));
    const retained = new Map(data.retained?.map((entry) => [entry.storeKey, entry]));
    sections.push({ blocks: [{
      kind: 'table',
      columns: [{ key: 'entry' }, { key: 'status' }, { key: 'ref' }, { key: 'age', align: 'right' },
        { key: 'reclaimable', align: 'right' }, { key: 'reason' }],
      rows: entries.map((entry) => {
        const deletion = deleted.get(entry.storeKey);
        const afterReason = retained.get(entry.storeKey)?.reason;
        const status: CellValue = deletion ? { text: '✓ Deleted', tone: 'success' }
          : !preview && entry.status === 'reclaimable' && retained.has(entry.storeKey) ? { text: '· Retained', tone: 'muted' } : cacheStatus(entry);
        return {
          entry: shortStoreKey(entry.storeKey, options), status,
          ref: entry.generationReference ?? '-', age: age(entry.ageMs),
          reclaimable: deletion ? bytes(deletion.bytes) : entry.status === 'active' ? '-' : bytes(entry.reclaimableBytes),
          reason: deletion ? 'deleted' : afterReason ?? entry.reason ?? '-',
        };
      }),
      emptyText: 'No cache entries.',
    }] });
    if (entries.some((entry) => shortStoreKey(entry.storeKey, options) !== entry.storeKey)) {
      sections.push({ blocks: [{ kind: 'note', tone: 'muted', text: 'Tip: Run with --verbose for full cache store keys.' }] });
    }
  }
  return { summary, sections };
};
