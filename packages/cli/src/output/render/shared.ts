import type { PublicTargetResult, PublicDeploymentObservation, PublicDeploymentResult } from '../../commands/public-lifecycle-result.js';
import type { ConfigApplyTargetResult } from '../../types.js';
import type { CommandResult, PublicCommandProducerResult } from '../public-result.js';
import type { ComponentUnmet } from '@lesliechan721/aw-plugin-core/manifest';
import { componentGapFeatures, componentGapOutcome, hasComponentDeliveryNotice, isInstallationAdvisory,
  safeComponentIdentity, type ComponentDelivery } from '../component-delivery.js';
import { describeNativeToolClosure, type NativeToolChange } from '../../utils/native-tool-review.js';
import { renderShellCommand } from '../equivalent-command.js';
import type { CellValue, DocumentSection, ListItem } from './document.js';
import type { RenderOptions } from './style.js';

const targetContentLabels: Record<PublicTargetResult['content'], CellValue> = {
  absent: { text: '• Missing', tone: 'warning' },
  satisfied: { text: '✓ Ready', tone: 'success' },
  drifted: { text: '• Needs sync', tone: 'warning' },
  conflict: { text: '× Conflict', tone: 'error' },
  unknown: { text: '? Unconfirmed', tone: 'warning' },
};

function matchesTarget(result: CommandResult<object>, row: Pick<PublicTargetResult, 'pluginId' | 'target' | 'scope'>, predicate: (code: string) => boolean): boolean {
  return result.diagnostics.some(({ code, subject, severity }) => severity === 'warning' && predicate(code)
    && subject?.pluginId === row.pluginId && subject.target === row.target && subject.scope === row.scope);
}

function contentLabel(result: CommandResult<object>, row: PublicTargetResult): CellValue {
  if (row.content === 'drifted' && matchesTarget(result, row, (code) => code === 'nativeActivationDisabled')) return { text: '○ Disabled', tone: 'warning' };
  if (row.satisfaction === 'not-applicable' && !['failed', 'partial'].includes(row.execution) && !row.blockerCodes?.length) return targetContentLabels.satisfied;
  if (row.content === 'satisfied' && (hasComponentDeliveryNotice(row) || matchesTarget(result, row, isInstallationAdvisory))
      && !['failed', 'partial'].includes(row.execution) && !row.blockerCodes?.length && row.satisfaction !== 'not-applicable') {
    return { text: '! Installed with notices', tone: 'warning' };
  }
  if (row.content !== 'conflict' && row.satisfaction === 'excluded') return { text: '· Excluded', tone: 'muted' };
  if (row.content !== 'conflict' && row.satisfaction === 'unsupported') return { text: '· Unsupported', tone: 'muted' };
  return targetContentLabels[row.content];
}

function executionLabel(result: CommandResult<object>, row: PublicTargetResult): CellValue {
  const content = contentLabel(result, row);
  switch (row.execution) {
    case 'failed': return { text: '× Failed', tone: 'error', suffix: { text: ' (' + (typeof content === 'string' ? content : content.text.replace(/^[^ ]+ /u, '')) + ')' } };
    case 'partial': return { text: '! Partial', tone: 'warning', suffix: { text: ' (' + (typeof content === 'string' ? content : content.text.replace(/^[^ ]+ /u, '')) + ')' } };
    case 'not-run': return { text: '· not-run', tone: 'muted', suffix: { text: ' (' + (typeof content === 'string' ? content : content.text.replace(/^[^ ]+ /u, '')) + ')' } };
    case 'no-op': return { text: '· no-op', tone: 'muted', suffix: { text: ' (' + (typeof content === 'string' ? content : content.text.replace(/^[^ ]+ /u, '')) + ')' } };
    case 'applied': return (actionLabel(result, row) === 'remove' && row.content === 'absent') ? { text: '✓ Removed', tone: 'success' } : content;
    default: return content;
  }
}

function componentsLabel(delivery: ComponentDelivery): string {
  if (delivery.satisfaction === 'not-applicable') return 'No applicable components';
  if (delivery.satisfaction === 'inherited-user') return 'Inherited User components';
  const count = delivery.installedComponentCount;
  const gaps = new Map<string, ReturnType<typeof componentGapOutcome>>();
  for (const gap of delivery.componentGaps ?? []) {
    const key = JSON.stringify([gap.providerPluginId, gap.agent, gap.renderScope, gap.componentId ?? gap.id]);
    const outcome = componentGapOutcome(gap, delivery.installedComponentIds);
    if (!gaps.has(key) || outcome === 'unmet') gaps.set(key, outcome);
  }
  const outcomes = [...gaps.values()];
  return [
    ...(count === undefined ? [] : [`${count} installed`]),
    ...(['skipped', 'limited', 'unmet'] as const).flatMap((outcome) => {
      const total = outcomes.filter((value) => value === outcome).length;
      return total ? [`${total} ${outcome}`] : [];
    }),
  ].join(', ') || '-';
}

function gapText(gap: ComponentUnmet, installedIds?: readonly string[], position?: string): string {
  const label = { skipped: 'Skipped component', limited: 'Partially supported component', unmet: 'Unmet component' }[componentGapOutcome(gap, installedIds)];
  const details = [safeComponentIdentity(gap.reasonCode), ...componentGapFeatures(gap)].join('; ');
  return `${label}${position ? ` (${position}):` : ''} ${safeComponentIdentity(gap.componentId ?? gap.id)}: ${details}`;
}

function componentDetails(delivery: ComponentDelivery): string[] {
  return [
    ...(delivery.installedComponentCount !== undefined ? [`Installed components: ${delivery.installedComponentCount}`] : []),
    ...(delivery.installedComponentIds?.length ? [`Installed: ${delivery.installedComponentIds.map(safeComponentIdentity).join(', ')}`] : []),
    ...(delivery.componentGaps ?? []).map((gap) => gapText(gap, delivery.installedComponentIds, `${gap.providerPluginId} / ${gap.agent} / ${gap.renderScope}`)),
  ];
}

function componentGapSections(rows: readonly ComponentDelivery[]): DocumentSection[] {
  const gaps = new Map<string, ListItem>();
  for (const row of rows) for (const gap of row.componentGaps ?? []) {
    const outcome = componentGapOutcome(gap, row.installedComponentIds);
    const text = `${gap.providerPluginId} · ${gap.agent}/${gap.renderScope}: ${safeComponentIdentity(gap.componentId ?? gap.id)} (${outcome}: ${safeComponentIdentity(gap.reasonCode)})`;
    gaps.set(text, { marker: { text: '!', tone: 'warning' }, text });
  }
  return gaps.size ? [{ title: 'Component Gaps', blocks: [{ kind: 'list', items: [...gaps.values()] }] }] : [];
}

function exclusionSections(rows: readonly PublicTargetResult[]): DocumentSection[] {
  const groups = new Map<string, { targets: Set<string>; recovery: Set<string> }>();
  for (const row of rows) for (const excluded of row.deploymentExclusions ?? []) {
    const key = `${excluded.platform} ${excluded.product?.product ?? 'product'} ${excluded.product?.version ?? 'unknown'} — ${excluded.reasonCode}`;
    const group = groups.get(key) ?? { targets: new Set(), recovery: new Set() };
    group.targets.add(`${row.pluginId} · ${row.target}/${row.scope}`);
    excluded.recoveryActions.forEach((action) => group.recovery.add(action));
    groups.set(key, group);
  }
  return groups.size ? [{ title: 'Skipped Product Faces', blocks: [{ kind: 'list', items: [...groups].map(([text, { targets, recovery }]) => ({
    marker: { text: '!', tone: 'warning' },
    text: `${text} (${targets.size} target${targets.size === 1 ? '' : 's'}${[...recovery].map((action) => `; ${action.startsWith('aw ') ? `run '${action}'` : action}`).join('')})`,
  })) }] }] : [];
}

function observationDetails(deployment: PublicDeploymentObservation | PublicDeploymentResult, installedIds?: readonly string[]): string[] {
  const { after } = deployment;
  const receipt = 'effects' in deployment ? deployment : undefined;
  const lines = deployment.products.flatMap((product) => {
    const observation = after.consumers.find((consumer) => consumer.productId === product.id);
    return [
      `${product.product}: version ${product.version ?? 'unknown'}; activation=${observation?.activation ?? 'unknown'}; load=${observation?.load ?? 'unknown'}`,
      ...after.components.map((component) => `  Component ${safeComponentIdentity(component.id)}: physical content ${component.presence}`),
      ...(receipt?.unmet ?? []).filter((gap) => !gap.productIds.length || gap.productIds.includes(product.id)).map((gap) => `  ${gapText(gap, installedIds)}`),
    ];
  });
  if (!deployment.products.length) lines.push(...(receipt?.unmet ?? []).map((gap) => gapText(gap, installedIds)));
  if (receipt) lines.push(...receipt.effects.map((effect) => `Effect ${effect.id}: ${effect.status}; mutation=${effect.mutation}`));
  lines.push(`Package: ${after.package}; registration=${after.registration}${receipt ? `; reload=${receipt.reload}` : ''}`);
  if (after.nativePackage) lines.push(`Native package: ${after.nativePackage}`);
  if (after.scopeRegistration) lines.push(`Native registration in requested scope: ${after.scopeRegistration}`);
  if (after.scopeActivation) lines.push(`Native activation in requested scope: ${after.scopeActivation}`);
  if (after.workspaceOpen) lines.push(`Workspace open: ${after.workspaceOpen}`);
  if (after.configuration) {
    lines.push(`Local configuration supplement: scope=${after.configuration.scope}; activation-entry=${after.configuration.activation}; not native effective state`);
    if (after.configuration.marketplace) lines.push(`  Marketplace: ${after.configuration.marketplace}`);
    if (after.configuration.reasonCodes.length) lines.push(`  Reasons: ${after.configuration.reasonCodes.join(', ')}`);
  }
  const sources = after.prerequisites?.nativeSources;
  if (sources) lines.push(`Native sources: ${sources.observation}`,
    ...sources.sources.map((source) => `  ${source.name}: version=${source.version ?? 'unknown'}; scope=${source.scope}; origin=${source.origin}; enabled=${source.enabled ?? 'unknown'}; components=${source.effectiveComponents.join(', ') || 'none'}`),
    ...(sources.overlaps.length ? [`  Overlapping names: ${sources.overlaps.join(', ')}`] : []));
  return lines;
}

function targetDetails(row: PublicTargetResult): string[] {
  const lines: string[] = [];
  for (const excluded of row.deploymentExclusions ?? []) lines.push(
    `${excluded.product?.product ?? 'product'}: version ${excluded.product?.version ?? 'unknown'}; not-run; ${excluded.reasonCode}`,
    ...excluded.recoveryActions.map((action) => `  Recovery: ${action}`),
  );
  lines.push(...componentDetails(row));
  if (!row.deploymentReceipts?.length) for (const observation of row.deploymentObservations ?? []) lines.push(...observationDetails(observation));
  for (const plan of row.deploymentPlans ?? []) {
    lines.push(...plan.products.map((product) => `${product.product}: version ${product.version ?? 'unknown'}; ${product.availability}`),
      ...plan.expected.components.map((component) => `  Planned component ${safeComponentIdentity(component.id)}: ${component.kind}`),
      ...plan.expected.unmet.map((gap) => `  ${gapText(gap, plan.expected.components.map(({ id }) => id))}`),
      ...plan.expected.omitted.map((component) => `  Omitted component ${safeComponentIdentity(component.id)}: ${component.reason}`),
      ...plan.effects.map((effect) => `Planned effect ${effect.kind}: ${effect.componentIds.map(safeComponentIdentity).join(', ')}${effect.destructive ? '; destructive' : ''}`),
    );
    if (plan.sharedReferences !== 'none' || plan.products.length > 1) lines.push(`Shared impact: ${plan.sharedReferences}; ${plan.products.length} product faces`);
  }
  for (const receipt of row.deploymentReceipts ?? []) lines.push(...observationDetails(receipt, row.installedComponentIds));
  if (row.blockerCodes?.length) lines.push(`Blockers: ${row.blockerCodes.join(', ')}`);
  return lines;
}

function actionLabel(result: CommandResult<object>, row: PublicTargetResult): string {
  const effects = (row.deploymentPlans ?? []).flatMap(({ effects }) => effects);
  if (effects.length && effects.every(({ kind }) => ['deactivate', 'unregister', 'remove-owned', 'remove-marketplace-entry'].includes(kind))) return 'remove';
  return result.command === 'plugin.remove' ? 'remove' : result.command === 'plugin.install' ? 'install' : 'sync';
}

export function targetSections(result: CommandResult<object>, rows: readonly PublicTargetResult[], options: RenderOptions, kind: 'status' | 'lifecycle'): DocumentSection[] {
  if (!rows.length) return [];
  const columns = [{ key: 'plugin' }, { key: 'target' }, { key: 'scope' },
    ...(kind === 'lifecycle' ? [{ key: 'action' }, { key: 'result' }] : [{ key: 'status' }]), { key: 'components' }];
  const sections: DocumentSection[] = [{ blocks: [{ kind: 'table', columns, rows: rows.map((row) => ({
    plugin: row.pluginId, target: row.target ?? '-', scope: row.scope,
    ...(kind === 'lifecycle' ? { action: actionLabel(result, row), result: executionLabel(result, row) } : { status: contentLabel(result, row) }),
    components: componentsLabel(row),
  })) }] }];
  sections.push(...exclusionSections(rows), ...componentGapSections(rows));
  if (options.verbose) {
    const items = rows.flatMap((row) => {
      const sublines = targetDetails(row);
      return sublines.length ? [{ marker: '•', text: `${row.pluginId} · ${row.target}/${row.scope}`, sublines }] : [];
    });
    if (items.length) sections.push({ title: 'Target Details', blocks: [{ kind: 'list', items }] });
  }
  return sections;
}

// The hint belongs to the result document, not each target table.
export function targetDetailsTip(rows: readonly PublicTargetResult[], options: RenderOptions): DocumentSection[] {
  return !options.verbose && rows.some((row) => row.deploymentReceipts?.length || row.deploymentObservations?.length || row.deploymentPlans?.length || row.deploymentExclusions?.length || row.installedComponentIds?.length)
    ? [{ blocks: [{ kind: 'note', tone: 'muted', text: 'Tip: Run with --verbose for per-product activation, component presence, and native sources.' }] }]
    : [];
}

export function commandPackageSections(results: readonly PublicCommandProducerResult[], options: RenderOptions): DocumentSection[] {
  if (!results.length) return [];
  const sections: DocumentSection[] = [{ title: 'Shared Command Packages', blocks: [{ kind: 'table',
    columns: [{ key: 'package' }, { key: 'action' }, { key: 'availability' }, { key: 'result' }],
    rows: results.map(({ selector, action, availability, state }) => ({ package: selector, action, availability,
      result: { text: state, tone: state === 'completed' ? 'success' : state === 'failed' ? 'error' : 'warning' } })),
  }] }];
  const items = results.flatMap(({ selector, invocationSelectors, subcommands, hasFallback, blockerCodes, packageId }) => {
    const sublines = [
      ...(options.verbose ? [`Package ID: ${packageId}`] : []),
      ...(blockerCodes.length ? [`Blockers: ${blockerCodes.join(', ')}`] : []),
      ...(invocationSelectors ?? [selector]).flatMap((invocationSelector) => [
        ...subcommands.map((name) => renderShellCommand(['aw', 'command', 'run', invocationSelector, '--', name], 'posix')),
        ...(hasFallback ? [`Fallback · ${renderShellCommand(['aw', 'command', 'run', invocationSelector, '--'], 'posix')}`] : []),
      ]),
    ];
    return sublines.length ? [{ marker: '•', text: selector, sublines }] : [];
  });
  if (items.length) sections.push({ title: 'Command Package Routes', blocks: [{ kind: 'list', items }] });
  return sections;
}

export function nativeToolSections(changes: readonly NativeToolChange[]): DocumentSection[] {
  return changes.length ? [{ title: 'Native Tools', blocks: [{ kind: 'list', items: changes.map((change) => ({
    marker: '•', text: `${change.producer.sourceId}/${change.producer.pluginName}`,
    sublines: (['before', 'after'] as const).flatMap((phase) => {
      const closure = change[phase];
      return closure ? describeNativeToolClosure(closure).map((detail) => `${phase}: ${detail}`) : [`${phase}: none`];
    }),
  })) }] }] : [];
}

export function remainingTargetSections(rows: readonly Pick<PublicTargetResult, 'pluginId' | 'target' | 'scope'>[]): DocumentSection[] {
  return rows.length ? [{ title: 'Remaining Targets', blocks: [{ kind: 'list', items: rows.map((row) => ({ marker: '•', text: `${row.pluginId} · ${row.target}/${row.scope}` })) }] }] : [];
}

type ConfigTarget = Pick<ConfigApplyTargetResult, 'target' | 'state' | 'partialDelivery' | 'errorCode'> & ComponentDelivery;
export function configApplySections(result: CommandResult<object>, apply: { targetResults?: ConfigTarget[]; commandResults?: PublicCommandProducerResult[] }, options: RenderOptions): DocumentSection[] {
  const rows = apply.targetResults ?? [];
  const sections: DocumentSection[] = [];
  if (rows.length) {
    sections.push({ title: 'Apply Targets', blocks: [{ kind: 'table', columns: [{ key: 'plugin' }, { key: 'target' }, { key: 'scope' }, { key: 'result' }, { key: 'components' }],
      rows: rows.map((row) => {
        const position = { pluginId: row.target.pluginId ?? row.target.pluginName, target: row.target.platform, scope: row.target.scope };
        const text = row.state === 'completed' && row.satisfaction === 'not-applicable' ? 'No applicable components'
          : row.state === 'completed' && (hasComponentDeliveryNotice(row) || matchesTarget(result, position, isInstallationAdvisory)) ? 'Installed with notices' : row.state;
        return { plugin: position.pluginId, target: position.target, scope: position.scope,
          result: text + (row.partialDelivery ? ' (some outputs verified)' : '') + (row.errorCode ? ` [${row.errorCode}]` : ''), components: componentsLabel(row) };
      }),
    }] });
    sections.push(...componentGapSections(rows));
    if (options.verbose) sections.push({ title: 'Apply Details', blocks: [{ kind: 'list', items: rows.flatMap((row) => {
      const sublines = componentDetails(row);
      return sublines.length ? [{ marker: '•', text: `${row.target.pluginId ?? row.target.pluginName} · ${row.target.platform}/${row.target.scope}`, sublines }] : [];
    }) }] });
  }
  return [...sections, ...commandPackageSections(apply.commandResults ?? [], options)];
}
