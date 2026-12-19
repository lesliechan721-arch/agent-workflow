import { validateConfigProfileId } from '@lesliechan721/aw-plugin-core/manifest';
import { resolveWorkContext } from '../intent/work-context.js';
import { commandResult, type CommandResult, type Confirmation } from '../output/public-result.js';
import { projectConfigProfileApplyReceipt, projectReceipt } from '../output/receipt-projection.js';
import { recoveryInterruptionCode } from '../recovery/interruption.js';
import { withAwHomeMutationLock } from '../utils/aw-home-mutation-lock.js';
import { ConfigLayerError, type ConfigLayer } from '../utils/config-platforms.js';
import { applyPluginConfigBatch, type ConfigProfileApplyProgressEvent } from '../utils/plugin-config-batch-write.js';
import {
  captureConfigProfile, ConfigProfileError, deleteConfigProfile, editConfigProfile, inspectConfigProfile, listConfigProfiles,
} from '../utils/plugin-config-profiles.js';
import type { CliExecutionContext } from './runtime.js';

export interface ProfileOptions {
  name?: string;
  description?: string;
  plugin?: string[];
  layer?: ConfigLayer[];
  includeField?: string[];
  excludeField?: string[];
  overwrite?: boolean;
  specStdin?: boolean;
  create?: boolean;
  dryRun?: boolean;
  context?: 'user' | 'project';
  apply?: boolean;
  applyOnly?: boolean;
  sync?: boolean;
  yes?: boolean;
}

export async function runConfigProfile(verb: 'list' | 'show' | 'save' | 'edit' | 'apply' | 'delete',
  id: string | undefined, raw: ProfileOptions, context: CliExecutionContext, input: unknown,
  onProgress?: (event: ConfigProfileApplyProgressEvent) => void): Promise<CommandResult<object>> {
  const { env, cwd, nativeCliRunner } = context;
  const command = `config.profile.${verb}` as const;
  const invalid = (message: string) => commandResult(command, {}, { status: 'failed',
    diagnostics: [{ severity: 'error', code: 'invalidArguments', message }] });
  if (id !== undefined) {
    try { validateConfigProfileId(id); }
    catch { return invalid('Use a lowercase profile ID of 1 to 64 letters, digits, dots, underscores or hyphens. Start with a letter or digit.'); }
  }
  try {
    switch (verb) {
      case 'list': return projectReceipt(command, { profiles: await listConfigProfiles({ cwd, env }) });
      case 'show': return projectReceipt(command, await inspectConfigProfile({ cwd, env, id: id! }));
      case 'save': {
        if (!raw.specStdin && !id) return invalid('Supply a profile ID or use --spec-stdin.');
        return projectReceipt(command, await withAwHomeMutationLock({ env, action: (awHomeMutationToken) =>
          captureConfigProfile({ cwd, env, awHomeMutationToken, id, name: raw.name, description: raw.description,
            pluginIds: raw.plugin, layers: raw.layer, includeFields: raw.includeField, excludeFields: raw.excludeField,
            overwrite: raw.overwrite, spec: input }) }));
      }
      case 'edit': {
        const edit = { cwd, env, id: id!, document: input, create: raw.create };
        return projectReceipt(command, raw.dryRun ? await editConfigProfile({ ...edit, dryRun: true })
          : await withAwHomeMutationLock({ env, action: (awHomeMutationToken) => editConfigProfile({ ...edit, awHomeMutationToken }) }));
      }
      case 'apply': {
        const work = await resolveWorkContext({ cwd, context: raw.context });
        const batch = await applyPluginConfigBatch({ profileId: id!, cwd, env, nativeCliRunner, signal: context.signal,
          mode: raw.apply === false ? 'save-only' : raw.applyOnly ? 'apply-only' : 'apply',
          context: work.context, allowUpgradeSync: raw.sync, dryRun: raw.dryRun, yes: raw.yes, onProgress });
        const result = projectConfigProfileApplyReceipt(batch);
        if (batch.nextActions) result.nextActions = batch.nextActions;
        return result;
      }
      case 'delete': {
        const confirmation: Confirmation = { required: true, provided: raw.yes === true,
          effects: [{ code: 'deleteConfigProfile', impact: 'user-wide', message: `Delete configuration profile ${id}.` }] };
        if (!raw.yes) return projectReceipt(command, { id, ok: false, confirmation,
          code: 'confirmationRequired', message: 'Repeat with --yes to delete this profile.' });
        const removed = await withAwHomeMutationLock({ env, action: (awHomeMutationToken) =>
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
      return commandResult(command, verb === 'show' || verb === 'list' ? {} : { confirmation: null },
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
