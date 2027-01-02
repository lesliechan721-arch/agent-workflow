import { safeRecoveryDetail } from '../lifecycle/recovery-advisor.js';
import { isOpenCodePermission } from '../platforms/opencode-permissions.js';
import type { RecoveryDiagnostic } from '../recovery/receipt.js';
import { deliveryNoticeMessage, HOST_PERMISSION_ADDITIONAL_IMPACT, hostPermissionImpactMessage, INVOCATION_POLICY_NOT_APPLIED,
  isDeliveryNoticeCode, isSkippedPermissionReason, PREVIOUS_DEPLOYMENT_RETAINED, publicHostPermissionResource,
  safeComponentIdentity, safeSkippedPermissionActions } from './component-delivery.js';
import { safePublicMessage, type Diagnostic } from './public-result.js';

const messages: Record<string, string> = {
  dependencyExcluded: 'A required plugin is excluded from this target by the local deployment policy.',
  confirmationRequired: 'Repeat this request with --yes to confirm the listed effects.',
  commandPluginUserScopeOnly: 'Command plugins can only be installed or removed in User scope.',
  commandPackageManagedByPlugin: 'Manage this command package with the plugin lifecycle commands.',
  pluginKindConflict: 'Remove or retire the installed plugin before installing its new kind.',
  noTargetsEnabled: 'No effective deployment targets are enabled. Use aw target set to enable targets or pass --target for project output cleanup.',
  projectRootUnavailable: 'A valid project root is required for this request.',
  sourceMissing: 'The selected Catalog source is not configured.',
  sourceActiveUnavailable: 'The selected source has no usable Active Catalog.',
  catalogSnapshotInvalid: 'The complete Active snapshot could not be verified. Requirements and outputs were retained.',
  pluginIntentStateInvalid: 'The requirements document is invalid or cannot be read.',
  operationInterrupted: 'The command was interrupted. Completed changes are retained in the result.',
  processCleanupUnconfirmed: 'Process cleanup could not be confirmed. Check status before retrying.',
  operationReviewStale: 'The operation evidence changed. Review the current state and repeat the request.',
  pluginSelectorAmbiguous: 'The plugin name is ambiguous. Use a source-qualified plugin ID.',
  pluginUnavailable: 'The plugin is not available in the selected Active Catalog.',
  nativeActivationDisabled: 'The selected scope is disabled in the native client.',
  nativeActivationUnconfirmed: 'The native client did not confirm effective activation for the selected scope.',
  nativeActivationBlocked: 'The native client blocked activation in the selected scope.',
  grokProjectAuthorizationDenied: 'Grok denied authorization for the selected project. Review it in Grok before syncing.',
  piProjectTrustDenied: 'Pi is configured not to trust the selected project. Open this project in Pi and review /trust (or defaultProjectTrust in ~/.pi/agent/settings.json) before syncing.',
  piProjectTrustRequired: 'Pi has not trusted the selected project yet. Run aw plugin sync to review and confirm trusting this project, or run /trust in Pi.',
  codexProjectTrustDenied: 'Codex is configured not to trust the selected project. Open ~/.codex/config.toml and review trust_level for this project before syncing.',
  configurationActivationConflict: 'This plugin is both enabled and disabled. Resolve the conflicting entries in the selected Grok config.toml and retry.',
  grokConfigurationUnconfirmed: 'The Grok configuration could not be verified. Check config.toml and its permissions for the selected scope before retrying.',
  deploymentOwnershipConflict: 'The native deployment conflicts with another owner or registration.',
  platformPackageMissing: 'The required AW source package is missing.',
  nativeRegistrationMissing: 'The native client reports no required registration.',
  nativeRegistrationUnconfirmed: 'The native client did not confirm registration for the selected deployment.',
  nativePackageMissing: 'The registered native client copy is missing.',
  nativePackageContentDrift: 'The native client copy is out of date.',
  nativePackageContentUnconfirmed: 'The native client copy could not be verified.',
  platformInputDrift: 'The plugin inputs changed and its deployment needs to be synced.',
  userSkillProviderNotReady: 'Sync the declared User plugin to repair its Skill dependency, then retry the Project plugin.',
  projectSkillProviderConflict: 'Check the existing Project package, permissions and activation before reusing the User Skill dependency.',
  supplementOwnershipConflict: 'The host file has no matching AW ownership header.',
  providerSwitchVerificationFailed: 'The replacement could not be verified. The previous copy was retained.',
  platformContentDrift: 'The deployed plugin content changed and needs to be synced.',
  platformExpectationUnconfirmed: 'The package projection could not be verified.',
  platformPreparationPartial: 'The package has only a partial projection.',
  componentOutputMissing: 'A required deployed component is missing.',
  componentOutputUnconfirmed: 'The deployed component output could not be verified.',
  dynamicExpectationUnconfirmed: 'The required dynamic output could not be verified.',
  outputsRetainedRequirements: 'Requirements were retained. A later sync can deploy these outputs again.',
  stateInventoryFailed: 'The local output inventory is incomplete. Inspect the detected location before recovery.',
  hostConfigInvalid: 'The host configuration is invalid. Repair the file or back it up and reset it to rebuild AW entries.',
  hostConfigNotCorrupted: 'The host configuration is valid. Leave it in place and check plugin status again.',
  hostConfigPathMismatch: 'The host configuration path has changed. Check plugin status in the intended context before recovering.',
};

export function uniqueLifecycleDiagnostics(entries: readonly Diagnostic[]): Diagnostic[] {
  const offlineResidualKeys = new Set(entries
    .filter(({ detail }) => detail?.reasonCode === 'grokOfflineDeactivationResidual')
    .map(({ code, subject }) => JSON.stringify([code, subject?.pluginId, subject?.target, subject?.scope])));
  const detailedHostConfigScopes = new Set(entries
    .filter(({ code, detail }) => code === 'hostConfigInvalid' && Boolean(detail))
    .map(({ subject }) => JSON.stringify([subject?.target, subject?.scope])));
  const unique = new Map<string, Diagnostic>();
  for (const entry of entries) {
    const { code, subject, detail } = entry;
    if (!detail && (offlineResidualKeys.has(JSON.stringify([code, subject?.pluginId, subject?.target, subject?.scope]))
      || code === 'hostConfigInvalid' && detailedHostConfigScopes.has(JSON.stringify([subject?.target, subject?.scope])))) continue;
    const key = code === 'hostConfigInvalid' && detail?.path
      ? JSON.stringify([code, subject?.target, subject?.scope, detail.path,
        ...(detail.reasonCode === 'grokOfflineDeactivationResidual' ? [detail.reasonCode, subject?.pluginId] : [])])
      : JSON.stringify(entry);
    const prior = unique.get(key);
    if (!prior || prior.severity !== 'error' && entry.severity === 'error') unique.set(key, entry);
  }
  return [...unique.values()];
}

export function publicDiagnostic(value: RecoveryDiagnostic | string, subject?: Diagnostic['subject'], severity: Diagnostic['severity'] = 'error'): Diagnostic {
  const code = typeof value === 'string' ? value : value.code;
  const sourceMessage = typeof value === 'string' ? undefined : value.message;
  const publicMessage = sourceMessage && !/[\u3400-\u9fff]/u.test(sourceMessage)
    && !/(?:\/(?:Users|home|tmp|private|var)\/|[A-Za-z]:[\\/])/u.test(sourceMessage)
    ? safePublicMessage(sourceMessage, code) : undefined;
  let detail = typeof value === 'string' ? undefined : safeRecoveryDetail(value.detail);
  const combinedSubject: NonNullable<Diagnostic['subject']> = { ...(typeof value !== 'string' && value.pluginId ? { pluginId: value.pluginId } : {}),
    ...(typeof value !== 'string' ? value.subject : {}), ...subject };
  if (detail?.reasonCode === 'grokOfflineDeactivationResidual') {
    const fallback = 'The owned Grok directory was removed, but AW could not finish updating config.toml. '
      + 'Cleanup can no longer verify ownership without the directory. '
      + 'Repair config.toml and manually remove any remaining entries for this plugin from [plugins].';
    return { code, severity, message: publicMessage ?? fallback,
      ...(Object.keys(combinedSubject).length ? { subject: combinedSubject } : {}), detail };
  }
  if (code === 'hostConfigInvalid') {
    const { target, scope } = (typeof value !== 'string' && value.subject) || subject || {};
    return { code, severity: 'error', message: messages.hostConfigInvalid!, subject: { target, scope }, ...(detail ? { detail } : {}) };
  }
  if (code === 'permissionRelatedProjectUpdated' && typeof value !== 'string') {
    const permissionChanges = (value.detail?.permissionChanges ?? []).flatMap(({ change, effect, resource }) =>
      (change === 'add' || change === 'remove') && isOpenCodePermission({ action: 'shell', effect, resource })
        ? [{ change, effect, resource: publicHostPermissionResource(resource)
          .replace(/(?:^|(?<=[ =]))(?:\/(?:Users|home|tmp|private|var)\/|[A-Za-z]:[\\/])[^ ]*/gu, '[local path]') }]
        : []);
    const message = ['Updated OpenCode Project permissions.', ...permissionChanges.map(({ change, effect, resource }) =>
      `${change === 'add' ? 'Add' : 'Remove'} ${effect} shell ${resource}`)].join('\n');
    return { code, severity: 'info', message, subject: combinedSubject,
      ...(detail ? { detail: { ...detail, permissionChanges } } : {}) };
  }
  if (code === HOST_PERMISSION_ADDITIONAL_IMPACT && typeof value !== 'string') {
    const action = value.detail?.permissionAction;
    const resource = value.detail?.permissionResource;
    if (detail && (action === 'allow' || action === 'ask' || action === 'deny')) detail.permissionAction = action;
    if (detail && resource) detail.permissionResource = publicHostPermissionResource(resource);
    if (combinedSubject.field && safeComponentIdentity(combinedSubject.field) !== combinedSubject.field) delete combinedSubject.field;
    const configured = detail?.permissionAction && detail.permissionResource ? detail.permissionAction + ' ' + detail.permissionResource : undefined;
    const message = [configured, hostPermissionImpactMessage(sourceMessage)].filter(Boolean).join(' · ');
    return { code, severity: 'warning', message, subject: combinedSubject, ...(detail ? { detail } : {}) };
  }
  if (isDeliveryNoticeCode(code) && code !== PREVIOUS_DEPLOYMENT_RETAINED) {
    if (detail) {
      const actions = code === INVOCATION_POLICY_NOT_APPLIED && typeof value !== 'string'
        ? safeSkippedPermissionActions(value.detail?.skippedPermissionActions) : [];
      const relatedProjectPath = code === INVOCATION_POLICY_NOT_APPLIED && detail.reasonCode === 'permission-rule-conflict'
        && combinedSubject.target === 'opencode' ? detail.path : undefined;
      detail = code === INVOCATION_POLICY_NOT_APPLIED && !isSkippedPermissionReason(detail.reasonCode) ? undefined
        : { reasonCode: detail.reasonCode, ...(actions.length ? { skippedPermissionActions: actions } : {}),
          ...(relatedProjectPath ? { path: relatedProjectPath } : {}) };
    }
    if (combinedSubject.field && safeComponentIdentity(combinedSubject.field) !== combinedSubject.field) delete combinedSubject.field;
  }
  return { code, severity, message: isDeliveryNoticeCode(code) ? deliveryNoticeMessage(code, detail, combinedSubject.field)
    : messages[code] ?? publicMessage ?? `The operation could not complete (${code}).`,
    ...(Object.keys(combinedSubject).length ? { subject: combinedSubject } : {}), ...(detail ? { detail } : {}) };
}
