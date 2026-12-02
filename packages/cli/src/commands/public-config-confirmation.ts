import { resolveInvocationPolicy } from '@lesliechan721/aw-plugin-core/manifest';
import { selectPlatformInvocationPolicy } from '../generators/permissions.js';
import { onAwHomeMutationRelease } from '../utils/aw-home-mutation-lock.js';
import { inactiveCommandPermissionEffects, type Confirmation } from '../output/public-result.js';
import { pluginSharedNativeConfigRenderUnits, selectConfigMutationApply, type ConfigMutationApplySelection } from '../utils/plugin-config-impact.js';
import {
  disposePluginConfigApply, preparePluginConfigApply, type ApplyPluginConfigOptions, type PreparedPluginConfigApply,
} from '../utils/plugin-config-write.js';
import { commandOnlyCandidatesMatch, prepareConfigSelectionPackages, describeConfigCommandPackageReviews, type ConfigCommandPackageEvidence, type LockedConfigCommandCandidates } from '../utils/plugin-config-command-apply.js';
import type { PreApplyAuthorizationTarget } from './rebuild-command.js';
import { recoveryHostPermissionEffects } from './deployment-confirmation.js';

interface ReviewedConfigApply {
  confirmation: Confirmation;
  commandPackageEvidence: ConfigCommandPackageEvidence[];
  evidence?: unknown;
  hostPermissionEffects: Confirmation['effects'];
  preApplyAuthorization: PreApplyAuthorizationTarget[];
  selection?: ConfigMutationApplySelection;
  lockedCommands?: LockedConfigCommandCandidates;
  lockedPreparation?: PreparedPluginConfigApply;
}

/** With exact Codex targets, shared output is the only possible effect when no
 * provider, hook, command candidate or inactive restriction needs review. */
function canReviewCodexConfigTargets(selection: ConfigMutationApplySelection): boolean {
  if (!selection.allNativeTargetsLive || !selection.applyTargets?.length || selection.applyGenericTargets?.length || selection.applyCommandPackages.length
    || selection.impact.impactState !== 'known' || selection.impact.invalidBefore || selection.impact.referenceBlockers?.length) return false;
  return selection.applyTargets.every((target) => {
    const owner = selection.consumers.find((plugin) => plugin.pluginId === target.pluginId);
    if (target.platform !== 'codex' || !target.pluginId || !owner || owner.manifest.dependencies?.length
      || owner.manifest.scripts?.preApply || owner.manifest.command?.mode === 'dynamic') return false;
    const policy = resolveInvocationPolicy(owner.manifest, 'codex', target.pluginId);
    // Even if every named route became unavailable, no retained restriction would appear.
    return !selectPlatformInvocationPolicy(policy, { pluginId: target.pluginId, target: 'codex', scope: target.scope }, null).inactivePermissions.length;
  });
}

/** Review the same candidates selected for the write, under its AW_HOME mutation lock. */
export async function preparePublicConfigConfirmation(options: ApplyPluginConfigOptions & {
  yes?: boolean;
}): Promise<ReviewedConfigApply> {
  let selection = options.mutation ? await selectConfigMutationApply(options, options.mutation) : undefined;
  let prepared: PreparedPluginConfigApply | undefined;
  let retained = false;
  let lockedCommands: LockedConfigCommandCandidates | undefined;
  let commandPackageEvidence: ConfigCommandPackageEvidence[] = [];
  if (selection?.commandOnly && options.mutation) {
    const candidates = await prepareConfigSelectionPackages(options, selection);
    try {
      if (commandOnlyCandidatesMatch(selection, candidates)) {
        commandPackageEvidence = candidates.map(({ evidence }) => evidence);
        if (options.awHomeMutationToken && options.yes) {
          lockedCommands = { token: options.awHomeMutationToken, entries: candidates };
          onAwHomeMutationRelease(options.awHomeMutationToken, async () => {
            await Promise.all(candidates.map(({ candidate }) => candidate?.cleanup()));
          });
        }
      } else selection = await selectConfigMutationApply(options, options.mutation, false);
    } finally { if (!lockedCommands) await Promise.all(candidates.map(({ candidate }) => candidate?.cleanup())); }
  }
  try {
    const reviewedCodexTargets = selection && canReviewCodexConfigTargets(selection) ? selection.applyTargets : undefined;
    if (!selection?.commandOnly && !selection?.skipReason && !reviewedCodexTargets) {
      prepared = await preparePluginConfigApply({ ...options, ...selection,
        rebuildRuntime: { ...options.rebuildRuntime, referencePlugins: selection?.referencePlugins ?? options.rebuildRuntime?.referencePlugins,
          prepareLockedExecution: options.mutation === undefined } }, { comparePublishedOutputs: options.mutation === undefined });
      commandPackageEvidence = prepared.commandPackageEvidence;
    }
    const preApplyAuthorization = prepared?.preApplyAuthorization ?? [];
    const hostPermissionEffects = prepared ? recoveryHostPermissionEffects(prepared.plan) : [];
    const effects: Confirmation['effects'] = [...hostPermissionEffects];
    for (const target of preApplyAuthorization) {
      effects.push({ code: 'runPreApply', message: 'Run the plugin preApply script before applying configuration.',
        subject: { pluginId: target.pluginId, target: target.platform, scope: target.scope }, impact: 'unknown' });
    }
    const sharedUnits = selection?.impact.sharedNativeRenderUnits ?? (prepared?.plan.runtime.referencePlugins ?? [options.plugin])
      .flatMap(pluginSharedNativeConfigRenderUnits);
    const plan = prepared?.plan;
    const requested = reviewedCodexTargets?.map((target) => ({ pluginId: target.pluginId!, agent: target.platform, scope: target.scope }))
      ?? plan?.receipt.requestedTargets.filter((target) => !plan.receipt.targetResults.some((result) =>
        result.pluginId === target.pluginId && result.agent === target.agent && result.scope === target.scope
        && (result.satisfaction === 'excluded' || result.satisfaction === 'unsupported'))) ?? [];
    for (const target of requested) {
      if (sharedUnits.some((entry) => entry.pluginName === target.pluginId.split('/').at(-1) && entry.platform === target.agent)) {
        effects.push({ code: 'replaceSharedOutput', message: 'Refresh the shared native output with the proposed configuration.',
          subject: { pluginId: target.pluginId, target: target.agent, scope: target.scope }, impact: 'shared' });
      }
    }
    if (prepared) {
      for (const child of prepared.plan.joint?.children ?? [prepared.plan]) {
        for (const group of child.nativeGroups) {
          for (const deployment of group.preview.operationPlan?.deploymentPlans ?? []) {
            effects.push(...inactiveCommandPermissionEffects(deployment));
          }
        }
      }
    }
    for (const { review } of commandPackageEvidence) {
      if (!review) continue;
      const subject = { pluginId: review.selector, scope: 'user' as const };
      effects.push({ code: 'replaceSharedOutput', message: 'Refresh the installed command package with the proposed configuration.', subject, impact: 'shared' });
      effects.push(...describeConfigCommandPackageReviews([review]).map((message) => ({ code: 'reviewCommandPackage', message, subject, impact: 'shared' as const })));
    }
    const confirmation: Confirmation = { required: effects.length > 0, provided: options.yes === true,
      effects: [...new Map(effects.map((effect) => [JSON.stringify(effect), effect])).values()] };
    if (confirmation.required && !confirmation.provided) throw Object.assign(new Error('Repeat the command with --yes to confirm the listed effects.'), { code: 'confirmationRequired', confirmation });
    retained = Boolean(prepared && !options.mutation && options.awHomeMutationToken);
    return { confirmation, selection, lockedCommands, commandPackageEvidence, evidence: prepared?.evidence, hostPermissionEffects,
      preApplyAuthorization, lockedPreparation: retained ? prepared : undefined };
  } finally { if (prepared && !retained) await disposePluginConfigApply(prepared.plan); }
}
