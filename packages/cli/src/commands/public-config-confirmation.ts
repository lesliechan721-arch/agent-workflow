import { onAwHomeMutationRelease } from '../utils/aw-home-mutation-lock.js';
import type { Confirmation } from '../output/public-result.js';
import { CatalogPreparationReadScope } from '../utils/catalog-operation-context.js';
import { selectConfigMutationApply, type ConfigMutationApplySelection } from '../utils/plugin-config-impact.js';
import {
  deriveConfigApplyConfirmation, disposePluginConfigApply, preparePluginConfigApply,
  type ApplyPluginConfigOptions, type PreparedConfigMutationHandoff, type PreparedPluginConfigApply,
} from '../utils/plugin-config-write.js';
import { commandOnlyCandidatesMatch, prepareConfigSelectionPackages, type ConfigCommandPackageEvidence, type LockedConfigCommandCandidates } from '../utils/plugin-config-command-apply.js';
import { recoveryHostPermissionEffects } from '../lifecycle/confirmation.js';
import { resolveWorkContext } from '../intent/work-context.js';

interface ReviewedConfigApply {
  confirmation: Confirmation;
  previewBlockers?: Array<{ code: string; message: string }>;
  commandPackageEvidence: ConfigCommandPackageEvidence[];
  evidence?: unknown;
  hostPermissionEffects: Confirmation['effects'];
  selection?: ConfigMutationApplySelection;
  lockedCommands?: LockedConfigCommandCandidates;
  lockedPreparation?: PreparedPluginConfigApply;
  handoff?: PreparedConfigMutationHandoff;
}

/** Review the same candidates selected for the write, using a read-only plan for previews. */
export async function preparePublicConfigConfirmation(options: ApplyPluginConfigOptions & {
  yes?: boolean;
  dryRun?: boolean;
}): Promise<ReviewedConfigApply> {
  const token = options.awHomeMutationToken;
  const rebuildRuntime: NonNullable<ApplyPluginConfigOptions['rebuildRuntime']> = {
    ...options.rebuildRuntime, nativeObservationBatch: undefined,
  };
  if (token) {
    const { createLockedRecoveryBatch } = await import('../lifecycle/prepare-operation.js');
    const work = await resolveWorkContext({ cwd: options.cwd, context: options.context ?? options.scope });
    const batch = createLockedRecoveryBatch(token, work.projectRoot ?? options.cwd, {
      ...options.rebuildRuntime, nativeCliRunner: options.nativeCliRunner ?? options.rebuildRuntime?.nativeCliRunner,
    });
    onAwHomeMutationRelease(token, () => batch.dispose());
    rebuildRuntime.nativeObservationBatch = batch;
  }
  rebuildRuntime.catalogReadScope ??= new CatalogPreparationReadScope({
    env: options.env, signal: rebuildRuntime.signal, mutationToken: token,
  });
  options = { ...options, rebuildRuntime };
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
    if (!selection?.commandOnly && !selection?.skipReason) {
      prepared = await preparePluginConfigApply({ ...options, ...selection,
        rebuildRuntime: { ...options.rebuildRuntime, referencePlugins: selection?.referencePlugins ?? options.rebuildRuntime?.referencePlugins,
          prepareLockedExecution: options.awHomeMutationToken !== undefined } }, { comparePublishedOutputs: options.mutation === undefined, dryRun: options.dryRun });
      commandPackageEvidence = prepared.commandPackageEvidence;
    }
    const hostPermissionEffects = prepared ? recoveryHostPermissionEffects(prepared.plan) : [];
    const confirmation = deriveConfigApplyConfirmation(options, prepared, {
      commandPackageEvidence,
    });
    if (options.dryRun) {
      const receipt = prepared?.plan.receipt;
      const previewBlockers = [
        ...commandPackageEvidence.flatMap(entry => entry.blocker ? [entry.blocker] : []),
        ...(prepared?.commandDiscoveryErrors ?? []), ...(receipt?.blockers ?? []), ...(receipt?.errors ?? []),
        ...(receipt?.targetResults.flatMap(target => target.blockers) ?? []),
      ];
      if (prepared?.plan.blockExecution && !previewBlockers.length) {
        previewBlockers.push({ code: 'configApplyBlocked', message: 'Check plugin status before applying.' });
      }
      return { confirmation, selection, commandPackageEvidence, hostPermissionEffects, previewBlockers };
    }
    if (confirmation.required && !confirmation.provided) {
      const receipt = prepared?.plan.receipt;
      const onlyConfirmationRequired = !commandPackageEvidence.some(({ blocker }) => blocker)
        && (selection?.commandOnly === true || Boolean(selection?.skipReason) || Boolean(prepared && receipt && !prepared.plan.blockExecution
          && !receipt.blockers.length && !receipt.errors.length && !receipt.targetResults.some(({ blockers }) => blockers.length)
          && !prepared.commandDiscoveryErrors.length));
      throw Object.assign(new Error('Repeat the command with --yes to confirm the listed effects.'), {
        code: 'confirmationRequired', confirmation, onlyConfirmationRequired,
      });
    }
    retained = Boolean(prepared && options.awHomeMutationToken && (options.mutation === undefined || prepared.proposedStoreState !== undefined));
    if (retained && prepared && options.awHomeMutationToken) {
      const retainedPlan = prepared.plan;
      onAwHomeMutationRelease(options.awHomeMutationToken, () => disposePluginConfigApply(retainedPlan));
    }
    const handoff: PreparedConfigMutationHandoff | undefined = retained && prepared && options.awHomeMutationToken
      && options.mutation !== undefined && prepared.proposedStoreState
      ? {
          token: options.awHomeMutationToken,
          prepared,
          proposedStoreState: prepared.proposedStoreState,
          expectedEvidence: prepared.evidence,
          expectedHostPermissionEffects: hostPermissionEffects,
          expectedCommandPackageEvidence: commandPackageEvidence,
        }
      : undefined;
    return { confirmation, selection, lockedCommands, commandPackageEvidence, evidence: prepared?.evidence, hostPermissionEffects,
      lockedPreparation: retained ? prepared : undefined, handoff };
  } finally { if (prepared && !retained) await disposePluginConfigApply(prepared.plan); }
}
