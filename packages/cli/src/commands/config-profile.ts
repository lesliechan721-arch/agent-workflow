import { validateConfigProfileId } from '@lesliechan721/aw-plugin-core/manifest';
import { resolveWorkContext } from '../intent/work-context.js';
import { commandResult, type CommandResult, type Confirmation } from '../output/public-result.js';
import { projectConfigProfileApplyReceipt, projectReceipt } from '../output/receipt-projection.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import { ConfigLayerError } from '../utils/config-platforms.js';
import type { OperationProgress } from '../output/progress-jsonl.js';
import { applyPluginConfigBatch } from '../utils/plugin-config-batch-write.js';
import {
  captureConfigProfile, ConfigProfileError, deleteConfigProfile, diffConfigProfile, inspectConfigProfile, listConfigProfiles,
  parseProfileSourceRef, type ProfileSourceRef,
} from '../utils/plugin-config-profiles.js';
import type { CliExecutionContext } from './runtime.js';

export interface ProfileOptions {
  name?: string;
  description?: string;
  newId?: string;
  from?: string;
  create?: boolean;
  dryRun?: boolean;
  context?: 'user' | 'project';
  apply?: boolean;
  applyOnly?: boolean;
  sync?: boolean;
  yes?: boolean;
}

export async function runConfigProfile(verb: 'list' | 'show' | 'save' | 'copy' | 'diff' | 'update' | 'edit' | 'apply' | 'prune' | 'delete',
  id: string | undefined, raw: ProfileOptions, context: CliExecutionContext, input: unknown,
  progress?: OperationProgress): Promise<CommandResult<object>> {
  const { env, cwd, nativeCliRunner } = context;
  const command = `config.profile.${verb}` as const;
  const invalid = (message: string) => commandResult(command, {}, { status: 'failed',
    diagnostics: [{ severity: 'error', code: 'invalidArguments', message }] });
  let parsedFrom: ProfileSourceRef | undefined;
  if (id !== undefined) {
    try {
      validateConfigProfileId(id);
      if (raw.newId !== undefined) validateConfigProfileId(raw.newId);
      if (raw.from !== undefined) parsedFrom = parseProfileSourceRef(raw.from);
    }
    catch { return invalid('Use a lowercase profile ID of 1 to 64 letters, digits, dots, underscores or hyphens. Start with a letter or digit.'); }
  }
  try {
    switch (verb) {
      case 'list': return projectReceipt(command, await listConfigProfiles({ cwd, env }));
      case 'show': return projectReceipt(command, await inspectConfigProfile({ cwd, env, id: id! }));
      case 'diff': return projectReceipt(command, await diffConfigProfile({ cwd, env, id: id!, from: parsedFrom! }));
      case 'copy':
      case 'save': {
        return projectReceipt(command, await withAwHomeMutationLock({ env, signal: context.signal, action: (awHomeMutationToken) =>
          captureConfigProfile({ cwd, env, awHomeMutationToken, id: raw.newId ?? id!, name: raw.name!, description: raw.description,
            ...(verb === 'copy' && { sourceId: id }) }) }));
      }
      case 'edit':
      case 'update':
      case 'prune':
      case 'apply': {
        const work = await resolveWorkContext({ cwd, context: raw.context });
        const batch = await applyPluginConfigBatch({ profileId: id!, cwd, env, nativeCliRunner, signal: context.signal,
          mutation: verb === 'edit' ? { kind: 'edit', document: input, create: raw.create }
            : verb === 'update' ? { kind: 'update', from: parsedFrom! } : { kind: verb },
          mode: raw.apply === false ? 'save-only' : raw.applyOnly ? 'apply-only' : 'apply',
          context: work.context, allowUpgradeSync: raw.sync, dryRun: raw.dryRun, yes: raw.yes, progress });
        const result = projectConfigProfileApplyReceipt(batch, verb);
        if (batch.nextActions) result.nextActions = batch.nextActions;
        return result;
      }
      case 'delete': {
        const confirmation: Confirmation = { required: true, provided: raw.yes === true,
          effects: [{ code: 'deleteConfigProfile', impact: 'user-wide', message: `Delete configuration profile ${id}.` }] };
        if (!raw.yes) return projectReceipt(command, { id, ok: false, confirmation,
          code: 'confirmationRequired', message: 'Repeat with --yes to delete this profile.' });
        const removed = await withAwHomeMutationLock({ env, signal: context.signal, action: (awHomeMutationToken) =>
          deleteConfigProfile({ cwd, env, id: id!, awHomeMutationToken }) });
        return projectReceipt(command, { ...removed, confirmation });
      }
    }
  } catch (error) {
    const interrupted = recoveryInterruptionCode(error, context.signal);
    if (interrupted) {
      return commandResult(command, {}, { status: 'failed', diagnostics: [{ code: interrupted, severity: 'error',
        message: interrupted === 'processCleanupUnconfirmed' ? 'Process cleanup could not be confirmed.' : 'The command was interrupted.' }] });
    }
    if (error instanceof ConfigProfileError || error instanceof ConfigLayerError) {
      return commandResult(command, verb === 'show' || verb === 'list' || verb === 'diff' ? {} : { confirmation: null },
        { status: 'blocked', diagnostics: [{ code: error.code, severity: 'error', message: error.message }],
          nextActions: error instanceof ConfigLayerError ? error.nextActions : [] });
    }
    if (error instanceof Error && /^(Invalid |profileSchemaInvalid:)/u.test(error.message)) {
      return invalid('Check the profile ID, version, plugin selections and configuration fields.');
    }
    return commandResult(command, {}, { status: 'failed', diagnostics: [{ code: 'profileOperationFailed', severity: 'error',
      message: 'Check profile permissions, the Active Catalog and the selected work context, then retry.' }] });
  }
}
