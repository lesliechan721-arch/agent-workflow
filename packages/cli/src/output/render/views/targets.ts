import type { LifecycleData } from '../../../commands/public-lifecycle-result.js';
import type { Scope } from '../../../types.js';
import type { TargetRecoverConfigData } from '../../../ui/ui-contract.js';
import { diagnosticLocation } from '../../public-result.js';
import type { TargetAvailabilityView, Availability, ProductInstallation } from '../../../platforms/discovery.js';
import type { DeploymentPreferences } from '../../../intent/deployment-preferences.js';
import type { PublicCommandProducerResult } from '../../public-result.js';
import type { NativeToolChange } from '../../../utils/native-tool-review.js';
import type { CellValue, DocumentSection, KeyValue, ViewProjector } from '../document.js';
import { commandPackageSections, nativeToolSections, remainingTargetSections, targetDetailsTip, nodeResultSections, rootResultSections } from '../shared.js';

interface TargetData extends Partial<Pick<LifecycleData, 'nodeResults' | 'rootResults' | 'remainingTargets'>> {
  scope?: Scope;
  policy?: DeploymentPreferences;
  availability?: TargetAvailabilityView[];
  preferencesChanged?: boolean;
  outputsMayHaveChanged?: boolean;
  commandResults?: PublicCommandProducerResult[];
  nativeToolChanges?: NativeToolChange[];
  apply?: TargetData;
}

const statuses: Record<Availability, CellValue> = {
  available: { text: '✓ Available', tone: 'success' },
  notApplicable: { text: '· Not applicable', tone: 'muted' },
  missing: { text: '• Missing', tone: 'warning' },
  unsupported: { text: '• Unsupported', tone: 'warning' },
  unknown: { text: '? Unknown', tone: 'warning' },
};

function productsLabel(target: TargetAvailabilityView): string {
  if (target.availability === 'notApplicable') return 'general output (no client required)';
  // Multiple discovered executable entries for the same product/version are
  // one face by default; actual installation paths remain available in verbose.
  const labels = new Map<string, number>();
  for (const product of target.installations) {
    const availabilityLabel = product.availability === 'notApplicable' ? 'not applicable' : product.availability;
    const label = `${product.product} ${product.version ?? 'unknown'}${product.availability !== 'available' ? ` (${availabilityLabel})` : ''}`;
    labels.set(label, (labels.get(label) ?? 0) + 1);
  }
  return [...labels].map(([label, count]) => label + (count > 1 ? ` (${count} entries)` : '')).join('\n') || '-';
}

function installationDetails(product: ProductInstallation): string[] {
  const lines = [`${product.product}: ${product.availability}; version ${product.version ?? 'unknown'}${product.reasonCodes.length ? '; ' + product.reasonCodes.join(', ') : ''}`];
  if (product.entry?.kind === 'cli') lines.push(`  Executable: ${product.entry.executable}`, `  Config root: ${product.entry.configRoot}`);
  else if (product.entry?.kind === 'directory') lines.push(`  Config root: ${product.entry.configRoot}`);
  else if (product.entry?.kind === 'generic') lines.push(`  Root: ${product.entry.root}`);
  return lines;
}

export const hostConfigRecoveryView: ViewProjector = (result) => {
  const data = result.data as Partial<TargetRecoverConfigData>;
  if (!data.slotPath || !data.slotStatus || !data.quarantineStatus) return { sections: [] };
  const summary: KeyValue[] = [
    { label: 'Target', value: data.target + ' / ' + data.scope },
    { label: 'Location', value: data.parseError ? diagnosticLocation({ ...data.parseError, path: data.slotPath })! : data.slotPath },
    { label: 'File', value: data.slotStatus },
    { label: 'Quarantine', value: data.quarantineStatus },
  ];
  if (data.backupPath) summary.push({ label: 'Backup', value: data.backupPath });
  if (data.retainedStagingPath) summary.push({ label: 'Retained copy', value: data.retainedStagingPath });
  if (data.apply) summary.push({ label: 'Sync', value: data.apply.status });
  const review = data.apply?.data.confirmation;
  const sections: DocumentSection[] = [];
  if (review?.required && !review.provided) sections.push({ title: 'Sync requires separate confirmation',
    blocks: [{ kind: 'list', items: review.effects.map(effect => ({ marker: '[' + effect.impact + ']', text: effect.message })) }] });
  return { summary, sections };
};

export const targetsView: ViewProjector = (result, options) => {
  const data = result.data as TargetData;
  const summary: KeyValue[] = [];
  const sections: DocumentSection[] = [];
  if (data.scope) summary.push({ label: 'Scope', value: data.scope });
  const selected = data.policy?.targets ?? data.availability?.filter((row) => row.selected).map((row) => row.id);
  if (selected) summary.push({ label: 'Selected', value: selected.join(', ') || 'none' });
  if (data.policy?.exclusions.length) summary.push({ label: 'Excluded', value: data.policy.exclusions.map(({ plugin, target }) => `${plugin} / ${target}`).join(', ') });
  if (result.command !== 'target.list' && typeof data.preferencesChanged === 'boolean') {
    summary.push({ label: 'Preferences', value: data.preferencesChanged ? 'changed' : 'unchanged' });
  }
  if (data.outputsMayHaveChanged) summary.push({ label: 'Outputs', value: 'may have changed' });
  if (data.availability?.length) {
    sections.push({ blocks: [{ kind: 'table', columns: [{ key: 'sel' }, { key: 'target' }, { key: 'status' }, { key: 'products', flexWrap: true }],
      rows: data.availability.map((row) => ({ sel: { text: row.selected ? '[x]' : '[ ]', tone: row.selected ? 'accent' : 'muted' },
        target: `${row.displayName} (${row.id})`, status: statuses[row.availability], products: productsLabel(row) })),
    }] });
    // A healthy platform may still have an unsupported secondary face. The
    // products column indicates that fact; unresolved installations get advice.
    const affected = data.availability.filter((row) => !['available', 'notApplicable'].includes(row.availability));
    const recoveries = new Map<string, Set<string>>();
    for (const row of affected) {
      for (const recovery of [...row.recovery, ...(row.diagnostics ?? []).map(({ code, message }) => code + ': ' + message)]) {
        const targets = recoveries.get(recovery) ?? new Set<string>();
        targets.add(row.id);
        recoveries.set(recovery, targets);
      }
    }
    if (!options.verbose && recoveries.size) sections.push({ title: 'Target Recovery', blocks: [{ kind: 'list', items: [...recoveries].map(([recovery, targets]) => ({
      marker: { text: '!', tone: 'warning' }, text: `${[...targets].join(', ')}: ${recovery}`,
    })) }] });
    if (options.verbose) sections.push({ title: 'Target Installations', blocks: [{ kind: 'list', items: data.availability.map((row) => ({
      marker: '•', text: `${row.displayName} (${row.id})`,
      sublines: [...row.installations.flatMap(installationDetails), ...(row.diagnostics ?? []).map(({ code, message }) => code + ': ' + message), ...row.recovery.map((recovery) => `Recovery: ${recovery}`)],
    })) }] });
    else sections.push({ blocks: [{ kind: 'note', tone: 'muted', text: 'Tip: Run with --verbose for installation paths, reason codes, and recovery steps.' }] });
  }
  // The projection includes the apply receipt on the top level as well as in
  // apply. Select the executed receipt exactly once, rather than duplicate it.
  const execution = data.apply ?? data;
  const rows = execution.nodeResults ?? [];
  sections.push(...rootResultSections(execution.rootResults ?? [], options, 'receipt'), ...nodeResultSections(rows, options),
    ...targetDetailsTip(rows.some((row) => Boolean(row.postAssessment || row.deploymentPlans?.length)), options),
    ...commandPackageSections(execution.commandResults ?? [], options), ...nativeToolSections(execution.nativeToolChanges ?? []),
    ...remainingTargetSections(execution.remainingTargets ?? []));
  return { summary, sections };
};
