import { commandPackagePath } from '../commands/lifecycle-command-package.js';
import { isPermissionHost } from '../platforms/host-permission-policy.js';
import { relatedOpenCodeProjectChanges } from '../platforms/opencode-related-permissions.js';
import { GROK_ADDITIONAL_RULES_UNVERIFIED, HOST_PERMISSION_ADDITIONAL_IMPACT } from '../output/component-delivery.js';
import type { Confirmation, ConfirmationEffect } from '../output/public-result.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import type { Scope } from '../types.js';
import type { OperationAction } from '../commands/operation-plan.js';
import type { PreApplyAuthorizationTarget } from '../commands/rebuild-command.js';
import { describeManagedCommandRouteReview, describeManagedCommandRuntimeConfigChanges } from '../output/managed-command-review-text.js';
import {
  describeConfigCommandPackageReviews,
  type ConfigCommandPackageEvidence,
} from '../utils/plugin-config-command-apply.js';
import type { Diagnostic, FrozenDeploymentPlan } from '../platforms/contracts.js';
import { hasSharedNativeRetirementEffect } from '../platforms/lifecycle.js';
import type { RecoveryPlan } from './operation.js';
import type { RetirePlan } from './retirement.js';
import { reviewedInactivePermissions } from '../utils/managed-command-review.js';
import type { SourceActivationNode } from './action-planner.js';

export type { Confirmation as ConfirmationSummary, ConfirmationEffect } from '../output/public-result.js';

export function inactiveCommandPermissionEffects(deployment: FrozenDeploymentPlan): Confirmation['effects'] {
  const { plugin, platform, scope } = deployment.binding;
  return reviewedInactivePermissions(deployment.binding, deployment.evidence.managedCommandReview).map(({ action, invocationSelector, argsPrefix }) => ({
    code: 'retainInactiveCommandRestriction',
    message: `Keep the ${action} rule for ${['aw', 'command', 'run', invocationSelector, '--', ...argsPrefix].join(' ')}. No handler is currently reachable for this prefix.`,
    impact: 'selected-scope',
    subject: { pluginId: plugin.pluginId, target: platform, scope: scope.kind },
  }));
}

export function relatedProjectPermissionEffects(batch: FrozenDeploymentPlan['evidence']['permissionBatch']): Confirmation['effects'] {
  return (batch?.relatedProjects ?? []).map((project) => {
    const changes = relatedOpenCodeProjectChanges(project).map(({ change, effect, resource }) =>
      `${change === 'add' ? 'Add' : 'Remove'} ${effect} shell ${resource}`);
    return { code: 'changeRelatedProjectPermissions', impact: 'shared', subject: { target: 'opencode', scope: 'project' },
      message: [project.path, ...changes].join('\n') };
  });
}

export function additionalPermissionEffects(notices: readonly Diagnostic[] = []): Confirmation['effects'] {
  return notices.map(({ code, message, subject, detail }) => ({ code, subject,
    message: [detail?.permissionResource && `${detail.permissionAction} ${detail.permissionResource}`,
      detail?.path, message].filter(Boolean).join(' · '),
    impact: subject?.scope === 'user' ? 'user-wide' : 'selected-scope' }));
}

export function deploymentAdditionalPermissionImpacts(plan: FrozenDeploymentPlan): Diagnostic[] {
  const writes = (path: string | undefined) => plan.effects.some((effect) =>
    (effect.kind === 'write-supplement' || effect.kind === 'remove-owned') && effect.destination === path);
  const writesPermissions = plan.evidence.ownership.some(({ component }) =>
    component.kind === 'shared-config' && component.locator.kind === 'host-permissions' && writes(component.locator.settingsPath));
  const result = [
    ...(writesPermissions ? plan.evidence.permissionBatch?.additionalImpacts ?? [] : []),
    ...plan.projections.flatMap(({ diagnostics }) => diagnostics.filter((notice) =>
      notice.code === HOST_PERMISSION_ADDITIONAL_IMPACT && (notice.detail?.reasonCode === GROK_ADDITIONAL_RULES_UNVERIFIED
        ? writesPermissions : writes(notice.detail?.path)))),
  ];
  return [...new Map(result.map((notice) => [JSON.stringify(notice), notice])).values()];
}

export function configApplyDeploymentUnavailable(plan: RecoveryPlan, { binding }: FrozenDeploymentPlan): boolean {
  return plan.options.existingOnly === true && plan.receipt.targetResults.some((target) =>
    target.pluginId === binding.plugin.pluginId && target.agent === binding.platform && target.scope === binding.scope.kind
    && target.blockers.some(({ code }) => code === 'configApplyRequiresExistingOutput'));
}

export function recoveryHostPermissionEffects(plan: RecoveryPlan): Confirmation['effects'] {
  return [...new Map([
    ...plan.nativeGroups.flatMap(({ preview }) => [
      ...preview.operationPlan?.deploymentPlans?.flatMap((deployment) => configApplyDeploymentUnavailable(plan, deployment) ? [] : [
        ...relatedProjectPermissionEffects(deployment.evidence.permissionBatch),
        ...additionalPermissionEffects(deploymentAdditionalPermissionImpacts(deployment)),
      ]) ?? [],
      ...preview.operationPlan?.actions.flatMap((action) => action.kind === 'removeOwnedArtifact'
        ? [...relatedProjectPermissionEffects(action.permissionRemoval?.batch),
          ...additionalPermissionEffects(action.permissionRemoval?.batch?.additionalImpacts)] : []) ?? [],
    ]),
    ...(plan.joint?.children ?? []).flatMap(recoveryHostPermissionEffects),
  ].map((effect) => [JSON.stringify(effect), effect])).values()];
}

export function restorationEffects(notices: Diagnostic[] = []): Confirmation['effects'] {
  return notices.map(({ code, message, subject }) => ({ code, message, subject, impact: 'selected-scope' }));
}

/** Project the reviewed physical effects without observing or changing the host. */
export function deploymentConfirmationEffects(deployment: FrozenDeploymentPlan): Confirmation['effects'] {
  const { binding, evidence } = deployment;
  const packageSlot = evidence.ownership.find((slot) => 'path' in slot.component
    && slot.component.path === evidence.layout.packageRoot);
  const sharedOutput = evidence.sharedReferences !== 'none'
    || binding.consumers.length > 1
    || packageSlot !== undefined && packageSlot.component.identity.scope !== binding.scope.kind;
  const permissions = [...restorationEffects(evidence.permissionBatch?.restorations), ...relatedProjectPermissionEffects(evidence.permissionBatch),
    ...additionalPermissionEffects(deploymentAdditionalPermissionImpacts(deployment))];
  const writesSupplement = deployment.effects.some((effect) => effect.kind === 'write-supplement');
  if (isPermissionHost(binding.platform) && writesSupplement) {
    for (const item of evidence.managedCommandReview?.permissions ?? []) {
      if (item.kind === 'claude-permissions' || item.kind === 'codex-rules' || !item.permissions.length) continue;
      if (!deployment.effects.some((effect) => effect.kind === 'write-supplement' && effect.destination === item.path)) continue;
      permissions.push({ code: 'changeHostPermissions', impact: 'selected-scope',
        subject: { pluginId: item.pluginId, target: binding.platform, scope: binding.scope.kind },
        message: [`Configure permissions in ${item.path}`, ...item.permissions.map((rule) => `${rule.effect} ${rule.action} ${rule.resource}`)].join('\n') });
    }
  }
  if (binding.platform === 'opencode' && writesSupplement || binding.platform === 'antigravity' || binding.platform === 'grok') {
    for (const diagnostic of deployment.projections.flatMap((projection) => projection.diagnostics)) {
      if (diagnostic.code === 'invocationPolicyNotApplied') permissions.push({ code: diagnostic.code, impact: 'selected-scope',
        message: diagnostic.message, subject: diagnostic.subject });
    }
  }
  return [...permissions, ...deployment.effects.flatMap((effect) => {
    if (hasSharedNativeRetirementEffect({ ...deployment, effects: [effect] })) {
      const actions = [
        ...(deployment.effects.some((entry) => entry.kind === 'unregister'
          && (binding.route !== 'claude-marketplace' || entry.nativeScope === 'user')) ? ['withdraw the shared native registration'] : []),
        ...(deployment.effects.some((entry) => entry.kind === 'remove-owned' && entry.destination === evidence.layout.packageRoot)
          ? ['delete the shared native package'] : []),
        ...(deployment.effects.some((entry) => entry.kind === 'remove-marketplace-entry') ? ['remove its marketplace entry'] : []),
      ];
      return [{ code: 'removeOwnedOutput', impact: 'shared' as const,
        message: `Retire this plugin: ${actions.join(', ')}. Other projects using the plugin will be affected; their requirements are preserved for cleanup in those projects.`,
        subject: { pluginId: binding.plugin.pluginId, target: binding.platform, scope: binding.scope.kind } }];
    }
    const replacesSharedOutput = sharedOutput && effect.physicalKey === binding.physicalKey
      && (effect.kind === 'refresh' || effect.kind === 'publish-package'
        && packageSlot !== undefined && ['present', 'partial'].includes(packageSlot.state));
    if (!effect.destructive && !replacesSharedOutput) return [];
    return [{ code: replacesSharedOutput ? 'replaceSharedOutput' : 'removeOwnedOutput',
      message: replacesSharedOutput ? 'Replace shared native output used by other scopes.' : 'Remove owned output or its activation.',
      impact: replacesSharedOutput ? 'shared' as const : 'selected-scope' as const,
      subject: { pluginId: binding.plugin.pluginId, target: binding.platform, scope: binding.scope.kind } }];
  })];
}

function frozenOutputEffects(plan: RecoveryPlan, purpose: 'lifecycle' | 'config-apply'): ConfirmationEffect[] {
  const effects: ConfirmationEffect[] = [];
  for (const child of plan.joint?.children ?? [plan]) {
    for (const { preview } of child.nativeGroups) {
      for (const deployment of preview.operationPlan?.deploymentPlans ?? []) {
        if (purpose === 'config-apply' && configApplyDeploymentUnavailable(plan, deployment)) continue;
        const deploymentEffects = deploymentConfirmationEffects(deployment);
        effects.push(...(purpose === 'lifecycle' ? deploymentEffects : deploymentEffects.filter((effect) => effect.code === 'removeOwnedOutput')),
          ...inactiveCommandPermissionEffects(deployment));
      }
      for (const action of preview.operationPlan?.actions ?? []) {
        if (action.kind === 'removeOwnedArtifact' || action.kind === 'removeNativeRegistration' || action.kind === 'setActivation' && !action.enabled) {
          effects.push({ code: 'removeOwnedOutput', message: 'Remove owned output or its activation.', impact: 'selected-scope',
            subject: { pluginId: action.pluginId, ...(action.platform ? { target: action.platform } : {}), scope: action.scope } });
        }
      }
    }
    if (child.command === 'cleanup' || child.command === 'uninstall' || child.command === 'reinstall') {
      for (const target of child.receipt.requestedTargets) {
        effects.push({ code: 'removeOwnedOutput', message: 'Remove proven owned output in the selected scope.', impact: 'selected-scope',
          subject: { pluginId: target.pluginId, target: target.agent, scope: target.scope } });
      }
    }
    for (const prepared of child.portableGroups) for (const target of prepared.targets) {
      if (target.disposition === 'remove' || purpose === 'lifecycle' && target.observation === 'drifted') {
        effects.push({ code: 'removeOwnedOutput', message: 'Remove or replace existing owned Portable output.', impact: 'selected-scope',
          subject: { pluginId: target.providerPluginId, target: target.agent, scope: child.options.scope } });
      }
    }
  }
  return effects.map((effect) => effect.code === 'removeOwnedOutput' && effect.impact === 'selected-scope'
    && plan.options.scope === 'project' && effect.subject?.scope === 'user' ? { ...effect, impact: 'user-wide' } : effect);
}

function recoveryEffects(plan: RecoveryPlan, pendingSourceIds: readonly string[]): Confirmation['effects'] {
  const effects = frozenOutputEffects(plan, 'lifecycle');
  const addCommandPackageEffects = (action: Extract<OperationAction, { kind: 'syncManagedCommandPackage' | 'removeManagedCommandPackage' }>) => {
    const subject = { pluginId: action.pluginId, scope: 'user' as const };
    if (action.kind === 'removeManagedCommandPackage') effects.push({ code: 'removeCommandPackage',
      message: `Remove the shared command package for ${action.pluginId}. Its entry points will stop working in all projects.`,
      subject, impact: 'user-wide' });
    for (const message of describeManagedCommandRouteReview(action.routeReview)) effects.push({
      code: 'changeCommandRoutes', message, subject, impact: 'user-wide' });
    if (action.kind === 'syncManagedCommandPackage') {
      for (const message of describeManagedCommandRuntimeConfigChanges(action.runtimeConfigChanges)) effects.push({
        code: 'changeCommandRuntimeConfig', message, subject, impact: 'user-wide' });
    }
  };
  for (const { action, preApply } of plan.standaloneCommands?.entries ?? []) {
    const subject = { pluginId: action.pluginId, scope: 'user' as const };
    if (action.kind === 'removeManagedCommandPackage') effects.push({ code: 'removeOwnedOutput',
      message: `Remove command package ${commandPackagePath(action.packageId, plan.options.env)}.`, subject, impact: 'user-wide' });
    addCommandPackageEffects(action);
    if (preApply) effects.push({ code: 'runPreApply', message: 'Run the User command plugin preApply script.', impact: 'unknown', subject });
  }
  for (const withdrawal of plan.portableCommandWithdrawals ?? []) {
    addCommandPackageEffects(withdrawal);
    if (withdrawal.nativeToolChanges?.length) effects.push({ code: 'changeNativeTools', message: 'Change the installed native tool declarations.',
      impact: 'user-wide', subject: { pluginId: withdrawal.pluginId, scope: 'user' } });
  }
  if (pendingSourceIds.length && plan.command !== 'cleanup' && plan.command !== 'uninstall') {
    // A temporary candidate can be blocked on generation preparation. Its scripts
    // are still known effects of the request and must be authorized before Active changes.
    for (const placement of plan.joint?.demand.placements ?? []) {
      if (!placement.plugin.sourceId || !pendingSourceIds.includes(placement.plugin.sourceId)
        || !placement.plugin.manifest.scripts?.preApply || !plan.receipt.selection.agents.includes(placement.target)
        || !placement.contributions.some((entry) => plan.receipt.requestedRoots.includes(entry.root))) continue;
      effects.push({ code: 'runPreApply', message: 'Run the plugin preApply script.', impact: 'unknown', subject: { pluginId: placement.pluginId, target: placement.target, scope: placement.scope } });
    }
  }
  for (const child of plan.joint?.children ?? [plan]) {
    for (const authorization of [...child.preApplyAuthorization ?? [], ...child.nativeGroups.flatMap((group) => group.preview.preApplyAuthorization ?? [])]) {
      effects.push({ code: 'runPreApply', message: 'Run the plugin preApply script.', impact: 'unknown', subject: { pluginId: authorization.pluginId, target: authorization.platform, scope: authorization.scope } });
    }
    for (const group of child.nativeGroups) {
      for (const action of group.preview.operationPlan?.actions ?? []) {
        if (action.kind === 'removeOwnedArtifact') effects.push(...restorationEffects(action.permissionRemoval?.batch?.restorations),
          ...relatedProjectPermissionEffects(action.permissionRemoval?.batch), ...additionalPermissionEffects(action.permissionRemoval?.batch?.additionalImpacts));
        if (action.kind === 'syncManagedCommandPackage' || action.kind === 'removeManagedCommandPackage') {
          addCommandPackageEffects(action);
        }
      }
    }
    for (const change of child.receipt.nativeToolChanges ?? []) effects.push({ code: 'changeNativeTools', message: 'Change the installed native tool declarations.', impact: 'user-wide', subject: { pluginId: `${change.producer.sourceId}/${change.producer.pluginName}`, scope: 'user' } });
  }
  return [...new Map(effects.map((effect) => [JSON.stringify([effect.code, effect.subject, effect.impact,
    ...(['changeCommandRoutes', 'changeCommandRuntimeConfig', 'retainInactiveCommandRestriction', 'changeHostPermissions', 'changeRelatedProjectPermissions',
      'invocationPolicyNotApplied', HOST_PERMISSION_ADDITIONAL_IMPACT].includes(effect.code) ? [effect.message] : []),
  ]), effect])).values()];
}

type ConfirmationTarget = { readonly pluginId: string; readonly target: AgentId; readonly scope: Scope };
type ConfigResetTarget = { readonly pluginId: string; readonly target?: AgentId };

export type ConfirmationPlan =
  | {
      readonly kind: 'lifecycle';
      readonly plans?: readonly (RecoveryPlan | RetirePlan)[];
      readonly sourceActivation?: SourceActivationNode;
      readonly sourceActivationComplete?: boolean;
      readonly deleteConfigPluginIds?: readonly string[];
      readonly provided?: boolean;
    }
  | {
      readonly kind: 'config-apply';
      readonly plan?: RecoveryPlan;
      readonly commandPackageEvidence: readonly ConfigCommandPackageEvidence[];
      readonly preApplyAuthorization: readonly PreApplyAuthorizationTarget[];
      readonly sharedTargets: readonly ConfirmationTarget[];
      readonly reset?: ConfigResetTarget;
      readonly provided?: boolean;
    }
  | (ConfigResetTarget & {
      readonly kind: 'config-reset';
      readonly provided?: boolean;
    });

const crossScopeMessages = {
  'upgrade-outdated': 'Upgrade this personal dependency.',
  'reenable-disabled': 'Enable this personal dependency.',
  'repair-damaged': 'Repair this personal dependency.',
  'install-declared-user': 'Install this dependency declared in your personal requirements.',
  'update-shared-package': 'Update the shared native package.',
} satisfies Record<NonNullable<ConfirmationEffect['actionLevel']>, string>;

function crossScopeEffect(
  subject: ConfirmationTarget, actionLevel: NonNullable<ConfirmationEffect['actionLevel']>,
  versionChange: ConfirmationEffect['versionChange'], affectedLocalConsumers: ConfirmationEffect['affectedLocalConsumers'],
): ConfirmationEffect {
  const shared = actionLevel === 'update-shared-package';
  return {
    code: shared ? 'replaceSharedOutput' : 'changeCrossScopeProvider',
    actionLevel,
    message: `${crossScopeMessages[actionLevel]} Other projects were not observed.`,
    impact: shared ? 'shared' : 'user-wide',
    subject, versionChange, affectedLocalConsumers,
  };
}

function crossScopeEffects(plan: RecoveryPlan): ConfirmationEffect[] {
  return plan.actionGraph?.nodes.flatMap((node) => node.kind === 'unit-mutation' && node.crossScopeLevel
    ? [crossScopeEffect(node.subject, node.crossScopeLevel, node.versionChange, node.affectedLocalConsumers)]
    : []) ?? [];
}

function retireEffects(plan: RetirePlan): ConfirmationEffect[] {
  const withdrawal: ConfirmationEffect[] = plan.commandWithdrawal ? [{
    code: 'removeCommandPackage', message: `Remove command package ${commandPackagePath(plan.commandWithdrawal.packageId, plan.context.env)}.`,
    subject: { pluginId: plan.options.selector, scope: 'user' }, impact: 'user-wide',
  }] : [];
  return [
    ...withdrawal,
    ...plan.operationPlan?.deploymentPlans?.flatMap(deploymentConfirmationEffects) ?? [],
    ...plan.operationPlan?.actions.flatMap((action) => action.kind === 'removeOwnedArtifact' ? [
      ...restorationEffects(action.permissionRemoval?.batch?.restorations),
      ...relatedProjectPermissionEffects(action.permissionRemoval?.batch),
      ...additionalPermissionEffects(action.permissionRemoval?.batch?.additionalImpacts),
    ] : []) ?? [],
    ...plan.receipt.targetResults.map((target): ConfirmationEffect => ({
      code: 'removeOwnedOutput', message: 'Remove proven owned output of a retired plugin.', impact: 'selected-scope',
      subject: { pluginId: target.pluginId, target: target.agent, scope: target.scope },
    })),
    ...(plan.options.scope === 'user' && plan.plannedImpact.outputs
      && (!plan.commandWithdrawal || plan.receipt.targetResults.some((target) => target.delivery?.kind === 'native'))
      ? plan.receipt.requestedRoots.map((pluginId): ConfirmationEffect => ({
          code: 'removeOwnedOutput', message: 'Remove personal native output that may be used by other projects.',
          impact: 'user-wide', subject: { pluginId, scope: 'user' },
        }))
      : []),
    ...(plan.options.deleteConfig ? plan.receipt.requestedRoots.map(deletePluginConfigEffect) : []),
  ];
}

function configApplyEffects(review: Extract<ConfirmationPlan, { kind: 'config-apply' }>): ConfirmationEffect[] {
  const { plan, preApplyAuthorization, sharedTargets, commandPackageEvidence, reset } = review;
  const effects = reset ? [resetConfigEffect(reset)] : [];
  if (plan) effects.push(...frozenOutputEffects(plan, 'config-apply'), ...recoveryHostPermissionEffects(plan), ...crossScopeEffects(plan));
  for (const target of preApplyAuthorization) effects.push({
    code: 'runPreApply', message: 'Run the plugin preApply script before applying configuration.',
    subject: { pluginId: target.pluginId, target: target.platform, scope: target.scope }, impact: 'unknown',
  });
  for (const subject of sharedTargets) {
    effects.push({
      code: 'replaceSharedOutput', message: 'Refresh the shared native output with the proposed configuration.',
      subject, impact: 'shared',
    });
  }
  for (const { review: command, preApply } of commandPackageEvidence) {
    if (!command) continue;
    const subject = { pluginId: command.selector, scope: 'user' as const };
    effects.push({ code: 'replaceSharedOutput', message: 'Refresh the installed command package with the proposed configuration.', subject, impact: 'shared' });
    if (preApply) effects.push({ code: 'runPreApply', message: 'Run the User command plugin preApply script before applying configuration.',
      subject, impact: 'unknown' });
    for (const message of describeConfigCommandPackageReviews([command])) {
      effects.push({ code: 'reviewCommandPackage', message, subject, impact: 'shared' });
    }
  }
  return effects;
}

function deletePluginConfigEffect(pluginId: string): ConfirmationEffect {
  return { code: 'deletePluginConfig', message: 'Delete all local common and platform configuration for this plugin.',
    impact: 'user-wide', subject: { pluginId, scope: 'user' } };
}

function lifecycleEffects(review: Extract<ConfirmationPlan, { kind: 'lifecycle' }>): ConfirmationEffect[] {
  const sources = [
    ...review.sourceActivation?.candidates ?? [],
    ...review.plans?.flatMap((plan) => 'command' in plan
      ? plan.actionGraph?.nodes.flatMap((node) => node.kind === 'source-activation' ? node.candidates : []) ?? [] : []) ?? [],
  ];
  const pendingSourceIds = review.sourceActivationComplete ? [] : sources.map(({ sourceId }) => sourceId);
  const effects = review.plans?.flatMap((plan) => 'command' in plan
    ? [...recoveryEffects(plan, pendingSourceIds), ...crossScopeEffects(plan)]
    : retireEffects(plan)) ?? [];
  for (const { sourceId, requiresConfirmation, impact } of sources) {
    if (!requiresConfirmation) continue;
    const message = 'Activate a new Catalog generation for the selected source.';
    const affectedCount = impact?.affectedReferences.length ?? 0;
    const detail = impact?.inventoryComplete === false ? ' Some local references could not be checked.'
      : affectedCount > 0 ? ` This affects ${affectedCount} known local references.` : '';
    effects.push({ code: 'changeSource', message: message + detail, impact: 'shared', subject: { sourceId } });
  }
  effects.push(...(review.deleteConfigPluginIds?.map(deletePluginConfigEffect) ?? []));
  return effects;
}

function effectKey(effect: ConfirmationEffect): string {
  const subject = effect.subject;
  return JSON.stringify([effect.code, effect.impact, subject?.pluginId, subject?.sourceId, subject?.target, subject?.scope,
    subject?.field, effect.actionLevel, effect.versionChange?.from, effect.versionChange?.to,
    effect.affectedLocalConsumers ? [...new Set(effect.affectedLocalConsumers)].sort() : null, effect.message]);
}

function resetConfigEffect({ pluginId, target }: ConfigResetTarget): ConfirmationEffect {
  return {
    code: 'deletePluginConfig', message: 'Delete the selected plugin configuration overrides.',
    subject: { pluginId, scope: 'user', ...(target ? { target } : {}) }, impact: 'user-wide',
  };
}

export function deriveConfirmation(plan: ConfirmationPlan): Confirmation {
  const effects = plan.kind === 'lifecycle' ? lifecycleEffects(plan)
    : plan.kind === 'config-apply' ? configApplyEffects(plan) : [resetConfigEffect(plan)];
  // A frozen deployment and its provider node can describe the same package write.
  // Keep the node's version and affected consumers when both descriptions exist.
  const packageKey = ({ subject }: ConfirmationEffect) => JSON.stringify([subject?.pluginId, subject?.target, subject?.scope]);
  const sharedUpdates = new Set(effects.filter((effect) => effect.actionLevel === 'update-shared-package').map(packageKey));
  const disclosed = effects.filter((effect) => effect.code !== 'replaceSharedOutput' || effect.actionLevel
    || !sharedUpdates.has(packageKey(effect)));
  const uniqueEffects = [...new Map(disclosed.map((effect) => [effectKey(effect), effect])).values()];
  return { required: uniqueEffects.length > 0, provided: plan.provided === true, effects: uniqueEffects };
}

/** A previously approved review can cover fewer effects after taking the write lock. */
export function reviewConfirmationMatches(reviewed: Confirmation, current: Confirmation): boolean {
  const approved = new Set(reviewed.effects.map(effectKey));
  return current.effects.every((effect) => approved.has(effectKey(effect)));
}
