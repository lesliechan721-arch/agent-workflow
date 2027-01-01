import type { LifecycleNodeResult, PublicDeploymentExclusion, PublicDeploymentObservation, PublicDeploymentResult } from '../../commands/public-lifecycle-result.js';
import type { ProviderAssessment, RootTargetStatus } from '../../lifecycle/status-evaluator.js';
import type { Scope } from '../../types.js';
import type { PublicCommandProducerResult } from '../public-result.js';
import type { ComponentUnmet } from '@lesliechan721/aw-plugin-core/manifest';
import { componentGapFeatures, componentGapOutcome, safeComponentIdentity } from '../component-delivery.js';
import { describeNativeToolClosure, type NativeToolChange } from '../../utils/native-tool-review.js';
import { renderShellCommand } from '../equivalent-command.js';
import type { CellValue, DocumentSection, ListItem } from './document.js';
import type { RenderOptions } from './style.js';

const rootSummaryLabels: Record<RootTargetStatus['summary'], CellValue> = {
  ready: { text: '✓ Ready', tone: 'success' },
  'update-available': { text: '• Update available', tone: 'warning' },
  'dependency-update-needed': { text: '• Dependency update needed', tone: 'warning' },
  'not-installed': { text: '• Not installed', tone: 'warning' },
  'action-required': { text: '• Action required', tone: 'warning' },
  damaged: { text: '× Damaged', tone: 'error' },
  blocked: { text: '× Blocked', tone: 'error' },
  unconfirmed: { text: '? Unconfirmed', tone: 'warning' },
  excluded: { text: '· Excluded', tone: 'muted' },
  unsupported: { text: '· Unsupported', tone: 'muted' },
};

const executionLabels: Record<LifecycleNodeResult['execution'], CellValue> = {
  'not-run': { text: '· not-run', tone: 'muted' },
  'no-op': { text: '· no-op', tone: 'muted' },
  applied: { text: '✓ Applied', tone: 'success' },
  partial: { text: '! Partial', tone: 'warning' },
  failed: { text: '× Failed', tone: 'error' },
};

function installedIds(assessment?: ProviderAssessment | null): string[] {
  return [...new Set(assessment?.deployments.flatMap(({ installedComponents }) => installedComponents.map(({ id }) => id)))];
}

function componentsLabel(assessment?: ProviderAssessment | null): string {
  if (!assessment) return '-';
  if (assessment.alignment.intentionallyEmpty || assessment.alignment.capabilityOnlyEmpty) return 'No applicable components';
  const count = installedIds(assessment).length;
  return count ? `${count} installed` : '-';
}

function gapText(gap: ComponentUnmet, installedIds?: readonly string[], position?: string): string {
  const label = { skipped: 'Skipped component', limited: 'Partially supported component', unmet: 'Unmet component' }[componentGapOutcome(gap, installedIds)];
  const details = [safeComponentIdentity(gap.reasonCode), ...componentGapFeatures(gap)].join('; ');
  return `${label}${position ? ` (${position}):` : ''} ${safeComponentIdentity(gap.componentId ?? gap.id)}: ${details}`;
}

function componentGapSections(rows: readonly { gaps?: ProviderAssessment['alignment']['componentGaps']; ids: readonly string[] }[]): DocumentSection[] {
  const gaps = new Map<string, ListItem>();
  for (const row of rows) for (const gap of row.gaps ?? []) {
    const outcome = componentGapOutcome(gap, row.ids);
    const identity = `${gap.providerPluginId} · ${gap.agent}/${gap.renderScope}`;
    const text = `${identity}: ${safeComponentIdentity(gap.componentId ?? gap.id)} (${outcome}: ${safeComponentIdentity(gap.reasonCode)})`;
    gaps.set(text, { marker: { text: '!', tone: 'warning' }, text });
  }
  return gaps.size ? [{ title: 'Component Gaps', blocks: [{ kind: 'list', items: [...gaps.values()] }] }] : [];
}

type DeploymentExclusionRow = { pluginId: string; target: string; scope: Scope;
  deploymentExclusions?: readonly PublicDeploymentExclusion[] };

function exclusionSections(rows: readonly DeploymentExclusionRow[], options: RenderOptions): DocumentSection[] {
  const groups = new Map<string, { label: string; deployments: Map<string, Scope> }>();
  for (const row of rows) for (const excluded of row.deploymentExclusions ?? []) {
    const product = excluded.product?.product ?? 'product';
    const version = excluded.product?.version ?? 'unknown';
    const key = JSON.stringify([excluded.platform, product, version, excluded.reasonCode]);
    const label = `${excluded.platform} ${product} ${version} — ${excluded.reasonCode}`;
    const group = groups.get(key) ?? { label, deployments: new Map() };
    group.deployments.set(`${row.pluginId} · ${row.target}/${row.scope}`, row.scope);
    groups.set(key, group);
  }
  return groups.size ? [{ title: 'Skipped Product Faces', blocks: [{ kind: 'list', items: [...groups.values()].map(({ label, deployments }) => {
    const userCount = [...deployments.values()].filter((scope) => scope === 'user').length;
    const projectCount = [...deployments.values()].filter((scope) => scope === 'project').length;
    const scopeBreakdown = [
      ...(userCount ? [`user: ${userCount}`] : []),
      ...(projectCount ? [`project: ${projectCount}`] : []),
    ].join(', ');
    const total = deployments.size;
    return {
      marker: { text: '!', tone: 'warning' },
      text: label,
      sublines: [
        `Affected: ${total} deployment${total === 1 ? '' : 's'}${scopeBreakdown ? ` (${scopeBreakdown})` : ''}`,
        ...(options.verbose ? [...deployments.keys()].map((entry) => `  ${entry}`) : []),
      ],
    };
  }) }] }] : [];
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
  if (after.grokScopeAuthorization) lines.push(`Grok scope authorization: ${after.grokScopeAuthorization}`);
  if (after.hostProjectTrust) lines.push(`Host project trust: ${after.hostProjectTrust}`);
  if (after.copilotRegistration) lines.push(`Copilot registration · marketplace ${after.copilotRegistration.marketplace} · source ${after.copilotRegistration.source}`);
  if (after.antigravityLegacyProjectPackage) lines.push(`Antigravity legacy Project package: ${after.antigravityLegacyProjectPackage.state}`);
  if (after.claudeRegistrations?.managed) lines.push('Claude registration: managed');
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

function assessmentLabel(assessment: ProviderAssessment): string {
  const { inputMatch, outputHealth, activationHealth, permissionHealth } = assessment.alignment;
  return [
    inputMatch === 'outdated' ? 'outdated inputs' : undefined,
    outputHealth,
    activationHealth !== 'not-applicable' && activationHealth !== 'unverifiable' ? activationHealth : undefined,
    permissionHealth !== 'not-applicable' && permissionHealth !== 'aligned' ? `permissions ${permissionHealth}` : undefined,
  ].filter(Boolean).join(', ');
}

export function assessmentDetails(assessment: ProviderAssessment): string[] {
  const { alignment, deployments, expectedVersion } = assessment;
  const lines = [`Alignment · input ${alignment.inputMatch}, output ${alignment.outputHealth}, activation ${alignment.activationHealth}, permissions ${alignment.permissionHealth}`];
  if (expectedVersion) lines.push(`Expected version ${expectedVersion}`);
  lines.push(...exclusionDetails(assessment.exclusions));
  if (alignment.intentionallyEmpty || alignment.capabilityOnlyEmpty) lines.push('No applicable components');
  const ids = installedIds(assessment);
  if (ids.length || alignment.intentionallyEmpty || alignment.capabilityOnlyEmpty) lines.push(`Installed components: ${ids.length}`);
  if (ids.length) lines.push(`Installed: ${ids.map(safeComponentIdentity).join(', ')}`);
  for (const gap of alignment.componentGaps) lines.push(gapText(gap, ids, `${gap.providerPluginId} / ${gap.agent} / ${gap.renderScope}`));
  for (const deployment of deployments) {
    lines.push(`Deployment ${deployment.renderScope} · ${deployment.route} · ${deployment.observationStatus} · ownership ${deployment.ownership} · integrity ${deployment.integrity}`);
    if (deployment.installedVersion) lines.push(`Installed version ${deployment.installedVersion}`);
    if (deployment.nativeCopy) lines.push(`Native copy · ${deployment.nativeCopy.presence} · ${deployment.nativeCopy.integrity}`);
    for (const supplement of deployment.supplements ?? []) lines.push(`${supplement.kind} supplement in ${supplement.scope} · ${supplement.presence} · ${supplement.integrity}`);
    lines.push(...observationDetails(deployment.platformObservation));
  }
  return lines;
}

function exclusionDetails(exclusions: readonly PublicDeploymentExclusion[] = []): string[] {
  return exclusions.flatMap((excluded) => [`${excluded.product?.product ?? 'product'}: version ${excluded.product?.version ?? 'unknown'}; not-run; ${excluded.reasonCode}`,
    ...excluded.recoveryActions.map((action) => `  Recovery: ${action}`)]);
}

function planDetails(plan: NonNullable<LifecycleNodeResult['deploymentPlans']>[number]): string[] {
  const listed = plan.expected.components.map(({ id }) => id);
  return [
    ...plan.products.map((product) => `${product.product}: version ${product.version ?? 'unknown'}; ${product.availability}`),
    ...plan.expected.components.map((component) => `  Planned component ${safeComponentIdentity(component.id)}: ${component.kind}`),
    ...plan.expected.unmet.map((gap) => `  ${gapText(gap, listed)}`),
    ...plan.expected.omitted.map((component) => `  Omitted component ${safeComponentIdentity(component.id)}: ${component.reason}`),
    ...plan.effects.map((effect) => `Planned effect ${effect.kind}: ${effect.componentIds.map(safeComponentIdentity).join(', ')}${effect.destructive ? '; destructive' : ''}`),
    ...(plan.sharedReferences !== 'none' || plan.products.length > 1 ? [`Shared impact: ${plan.sharedReferences}; ${plan.products.length} product faces`] : []),
  ];
}

export function rootResultSections(rows: readonly RootTargetStatus[], options: RenderOptions, kind: 'status' | 'receipt'): DocumentSection[] {
  if (!rows.length) return [];
  const sections: DocumentSection[] = [{ title: 'Requirements', blocks: [{ kind: 'table',
    columns: [{ key: 'plugin' }, { key: 'target' }, { key: 'scope' }, { key: 'status' }, { key: 'components' }],
    rows: rows.map(({ pluginId, target, requirementScope, summary, own }) => ({ plugin: pluginId, target: target ?? 'Command',
      scope: kind === 'status' && own && own.physicalScope !== requirementScope
        ? `${requirementScope} (provider ${own.physicalScope})` : requirementScope,
      status: summary === 'action-required' && own?.alignment.activationHealth === 'disabled'
        ? { text: '○ Disabled', tone: 'warning' } : rootSummaryLabels[summary], components: componentsLabel(own) })),
  }] }];
  if (kind === 'status') {
    const assessments = new Map(rows.flatMap(({ own, dependencies, surplusCopies }) => [...(own ? [own] : []),
      ...dependencies.flatMap((dependency) => dependency.kind === 'bound' ? [dependency.assessment] : []),
      ...(surplusCopies ?? []),
    ]).map((assessment) => [assessment.key, assessment]));
    sections.push(...exclusionSections([...assessments.values()].map((assessment) => ({ pluginId: assessment.pluginId,
      target: assessment.target ?? 'Command', scope: assessment.physicalScope, deploymentExclusions: assessment.exclusions })), options),
    ...componentGapSections([...assessments.values()].map((assessment) => ({ gaps: assessment.alignment.componentGaps, ids: installedIds(assessment) }))));
  }
  if (options.verbose) {
    const items = rows.map((row) => ({ marker: '•', text: `${row.pluginId} · ${row.target}/${row.requirementScope}`,
      sublines: [...(row.blockerCodes.length ? [`Blockers: ${row.blockerCodes.join(', ')}`] : []),
        ...(row.own ? assessmentDetails(row.own) : []),
        ...(kind === 'status' ? row.contributions?.map(({ scope, path }) => `Required in ${scope} via ${path.join(' → ')}`) ?? [] : []),
        ...row.dependencies.flatMap((dependency) => dependency.kind === 'bound'
          ? [`Dependency ${dependency.pluginId} in ${dependency.providerScope} via ${dependency.viaPath.join(' → ')} · ${assessmentLabel(dependency.assessment)}`,
            ...assessmentDetails(dependency.assessment).map((line) => `  ${line}`)]
          : [`Dependency ${dependency.pluginId} via ${dependency.viaPath.join(' → ')} · ${dependency.reasonCode}`]),
        ...(row.surplusCopies ?? []).flatMap((assessment) => [`Surplus ${assessment.pluginId} in ${assessment.physicalScope}`, ...assessmentDetails(assessment)]),
      ],
    }));
    if (items.some(({ sublines }) => sublines.length)) sections.push({ title: 'Target Details', blocks: [{ kind: 'list', items }] });
  }
  return sections;
}

export function nodeResultSections(rows: readonly LifecycleNodeResult[], options: RenderOptions,
  title = 'Execution Results'): DocumentSection[] {
  if (!rows.length) return [];
  const sections: DocumentSection[] = [{ title, blocks: [{ kind: 'table',
    columns: [{ key: 'plugin' }, { key: 'target' }, { key: 'scope' }, { key: 'result' }, { key: 'observed state', flexWrap: true }],
    rows: rows.map((row) => ({ plugin: row.pluginId, target: row.target, scope: row.scope,
      result: row.partialDelivery ? { text: 'Partial (some outputs verified)', tone: 'warning' } : executionLabels[row.execution],
      'observed state': row.postAssessment ? assessmentLabel(row.postAssessment) : '-',
    })),
  }] }];
  sections.push(...exclusionSections(rows, options), ...componentGapSections(rows.map((row) => ({
    gaps: row.componentGaps ?? row.postAssessment?.alignment.componentGaps, ids: installedIds(row.postAssessment),
  }))));
  if (options.verbose) {
    const items = rows.flatMap((row) => {
      const sublines = [
        ...(row.crossScopeLevel ? [`Cross-scope effect ${row.crossScopeLevel}`] : []),
        ...(row.blockerCodes.length ? [`Blockers: ${row.blockerCodes.join(', ')}`] : []),
        ...exclusionDetails(row.postAssessment?.exclusions ? [] : row.deploymentExclusions),
        ...(row.postAssessment ? assessmentDetails(row.postAssessment) : (row.componentGaps ?? []).map((gap) => gapText(gap))),
        ...(row.deploymentPlans ?? []).flatMap(planDetails),
        ...(row.deploymentReceipts ?? []).flatMap((receipt) => observationDetails(receipt, installedIds(row.postAssessment))),
      ];
      return sublines.length ? [{ marker: '•', text: `${row.pluginId} · ${row.target}/${row.scope}`, sublines }] : [];
    });
    if (items.length) sections.push({ title: 'Execution Details', blocks: [{ kind: 'list', items }] });
  }
  return sections;
}

export function targetDetailsTip(hasDetails: boolean, options: RenderOptions): DocumentSection[] {
  return !options.verbose && hasDetails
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

export function remainingTargetSections(rows: readonly (Pick<LifecycleNodeResult, 'pluginId' | 'scope'> & { target: string })[]): DocumentSection[] {
  return rows.length ? [{ title: 'Remaining Targets', blocks: [{ kind: 'list', items: rows.map((row) => ({ marker: '•', text: `${row.pluginId} · ${row.target}/${row.scope}` })) }] }] : [];
}
