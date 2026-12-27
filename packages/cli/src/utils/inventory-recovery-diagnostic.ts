import type { RecoveryDiagnostic } from '../recovery/receipt.js';
import type { CatalogSourceInventoryError } from './catalog-source-references.js';
import type { Diagnostic, ReadContext } from '../platforms/contracts.js';
import { inspectHostConfigSlot, matchRecoverableHostConfigSlotByPath, resolveHostConfigSlot } from '../platforms/host-config-slots.js';
import type { PlatformName, Scope } from '../types.js';

/** Only a fresh, path-bound parser result can authorize a recovery suggestion. */
export async function hostConfigDiagnostic(ctx: ReadContext, target: PlatformName, scope: Scope,
  filePath?: string, grokScopeAuthorization?: 'granted' | 'denied' | 'unknown') {
  const slot = filePath === undefined
    ? await resolveHostConfigSlot({ ...ctx, target, scope }).catch(() => null)
    : await matchRecoverableHostConfigSlotByPath({ ...ctx, target, scope, filePath });
  if (!slot) return;
  const { status } = await inspectHostConfigSlot(slot, { ...ctx, grokScopeAuthorization });
  if (status.state !== 'corrupted') return;
  const { state: _state, ...detail } = status;
  return { code: 'hostConfigInvalid', severity: 'error', subject: { target, scope },
    message: 'The host configuration is invalid. Repair the file or back it up and reset it to rebuild AW entries.',
    detail: { path: slot.filePath, ...detail } } as const satisfies Diagnostic;
}

export function inventoryBlocksPlatform(error: CatalogSourceInventoryError, scope: Scope, platforms: readonly PlatformName[]): boolean {
  const { relevance } = error;
  if (relevance.global) return true;
  if (scope === 'user' && relevance.scope === 'project' && error.kind.startsWith('config')) return false;
  return !error.hostConfig || !relevance.platform || relevance.scope !== error.hostConfig.subject.scope
    || relevance.platform !== error.hostConfig.subject.target || platforms.includes(relevance.platform);
}

/** Scanner facts describe uncertainty. They do not authorize ownership or deletion. */
export function inventoryRecoveryDiagnostic(error: CatalogSourceInventoryError): RecoveryDiagnostic {
  if (error.hostConfig) return error.hostConfig;
  const relevance = error.relevance;
  return { code: error.kind === 'nativeStateRead' || error.kind === 'nativeProjectActivationRead' ? 'nativeStateUnreadable' : error.code, message: 'The local output inventory is incomplete. Inspect the detected location before recovery.',
    ...(!relevance.global ? { subject: {
      ...(relevance.sourceId ? { sourceId: relevance.sourceId } : {}),
      ...(relevance.sourceId && relevance.pluginName ? { pluginId: `${relevance.sourceId}/${relevance.pluginName}` } : {}),
      ...(relevance.platform ? { target: relevance.platform } : {}),
      ...(relevance.scope ? { scope: relevance.scope } : {}),
    } } : {}),
    detail: { reasonCode: error.kind, ...(error.recoveryPath ? { path: error.recoveryPath } : {}),
      ...(error.configKey ? { configKey: error.configKey } : {}) },
  };
}
