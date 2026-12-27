import path from 'node:path';
import type { AgentId } from '../intent/deployment-preferences.js';
import { PREVIOUS_DEPLOYMENT_RETAINED } from '../output/component-delivery.js';
import { isPlatformTarget } from '@lesliechan721/aw-plugin-core/manifest';
import { commandPackageRecoveryActions, diagnosticLocation, type Diagnostic, type NextAction } from '../output/public-result.js';
import { extractSafeParseLocation, isRecoverableHostConfigSlot } from '../platforms/host-config-slots.js';
import { redactString } from '../output/redact.js';
import {
  isRecoveryReviewStaleBeforeExecution, recoveryRetryDispositions, recoveryRootDisposition, recoveryStatusContext,
  type RecoveryDiagnostic, type RecoveryReceipt, type RecoveryRetryDisposition, type RecoveryTarget,
} from '../recovery/receipt.js';
import type { CommandProducerResult, ConfigApplyResult, ConfigApplyTargetResult, Scope } from '../types.js';
import { isConfigDiagnostic, isInstallConfigBlocked } from '../utils/plugin-config-diagnostics.js';
import { providerKey, type BoundProviderGraph, type ProviderKey } from './bound-graph.js';
import type { ProviderAssessment, RootTargetStatus } from './status-evaluator.js';

export function safeRecoveryDetail(detail: Diagnostic['detail']): Diagnostic['detail'] {
  if (!detail || typeof detail.reasonCode !== 'string' || !/^[A-Za-z][A-Za-z0-9._-]*$/u.test(detail.reasonCode)) return undefined;
  const safe = (value: unknown): value is string => typeof value === 'string' && !/[\u0000-\u001f\u007f-\u009f]/u.test(value) && redactString(value) === value;
  const fieldKeys = Array.isArray(detail.fieldKeys) ? [...new Set(detail.fieldKeys.filter((key) => typeof key === 'string' && key.length > 0 && safe(key)))].sort() : [];
  return { reasonCode: detail.reasonCode,
    ...extractSafeParseLocation({ line: detail.line, column: detail.column }),
    ...(['toml', 'json', 'jsonc'].includes(detail.format ?? '') ? { format: detail.format } : {}),
    ...(fieldKeys.length ? { fieldKeys } : {}),
    ...(detail.path && safe(detail.path) && (path.isAbsolute(detail.path) || path.win32.isAbsolute(detail.path))
      ? { path: detail.path } : {}),
    ...(detail.configKey && safe(detail.configKey) ? { configKey: detail.configKey } : {}),
  };
}

export type DeploymentRecoveryContext = { receipt: RecoveryReceipt; target: RecoveryTarget };

function matchesRecoveryPosition(subject: Diagnostic['subject'], target: Pick<RecoveryTarget, 'pluginId' | 'scope' | 'agent'>): boolean {
  return subject?.pluginId === target.pluginId && subject.target === target.agent && subject.scope === target.scope;
}

function retryCommand(root: RecoveryRetryDisposition): string[] {
  return ['aw', 'plugin', 'sync', root.pluginId, '--context', root.scope, '--target', root.agent];
}

function exactProjectRetry(root: RecoveryRetryDisposition): string {
  return `Inspect the Project location for ${root.pluginId} on ${root.agent} with aw plugin status --context project before deciding whether to run a project-context sync.`;
}

/** Native permissions belong to the physical provider. Only pending declared roots can authorize an AW retry. */
export function nativeSourceRecovery(diagnostic: Diagnostic, diagnostics: readonly Diagnostic[], context?: DeploymentRecoveryContext) {
  const { subject, detail } = diagnostic;
  if (subject?.field !== 'nativeSource' || !detail) return;
  if (subject.target !== 'grok' || diagnostic.code !== 'grokNativeInstallRecovery') return;
  if (context && (context.receipt.unconfirmedSavedState || isRecoveryReviewStaleBeforeExecution(context.receipt)
    || !matchesRecoveryPosition(subject, context.target)
    || !context.receipt.remainingTargets.some((target) => matchesRecoveryPosition(subject, target)))) return;
  const roots = context ? recoveryRetryDispositions(context.receipt, [context.target]) : [];
  const location = (field: string): Diagnostic['detail'] => diagnostics.find((entry) => entry.subject?.field === field
    && entry.subject.target === subject.target && entry.subject.pluginId === subject.pluginId && entry.subject.scope === subject.scope)?.detail;
  const workspace = location('workspace')?.path;
  const configRoot = location('nativeConfigRoot')?.path;
  const source = detail.path;
  const clientContext = `With the same Grok client and configuration root${configRoot ? ` ${JSON.stringify(configRoot)}` : ''}${workspace ? ` in workspace ${JSON.stringify(workspace)}` : ''}`;
  let nativeStep: string;
  if (detail.reasonCode === 'grokNativeRefreshWorkspaceTrust') {
    nativeStep = workspace
      ? `${clientContext}, keep the existing registered copy. If you approve this exact folder, grant folder trust in Grok. For Grok 1.0.77, review [folders.${JSON.stringify(workspace)}] in trusted_folders.toml, set trusted = true and decided_at to the current Unix timestamp in seconds, and preserve the other entries. From this workspace run grok inspect --json and verify projectRoot is null and projectTrusted is true. AW checks both your saved folder decision and the runtime result.`
      : 'Keep the existing registered copy. Check $AW_HOME/runtime/user and its ancestors for links or project configuration. Restore a safe User workspace, then review the same target again for its exact Grok folder trust step.';
  } else {
    nativeStep = `${clientContext}, ${source
      ? `check the current registration. If it is absent and you approve this source, run Grok with arguments ${JSON.stringify(['plugin', 'install', source, '--trust'])}. This grants Grok trust for the source. Keep any existing foreign or unverified registration and inspect it in Grok before retrying.`
      : 'identify the exact retained AW source and check its registration in a fresh Review before making changes.'}`;
  }
  const retries = roots.map((root) => root.kind === 'exact-project' ? exactProjectRetry(root)
    : `Then run ${retryCommand(root).join(' ')}.`);
  const message = [nativeStep, 'Continue after verifying the native registration.',
    ...(retries.length ? retries : ['Recheck the original location in AW before retrying.'])].join(' ');
  return { message, roots };
}

/** Keep exact cleanup recovery locations attached to their actual target. */
function cleanupRecoveryActions(receipt: RecoveryReceipt): RecoveryCandidate[] {
  const actions = new Map<string, RecoveryCandidate>();
  for (const target of receipt.targetResults) {
    const backend = target.backend && typeof target.backend === 'object'
      ? target.backend as { targetResults?: unknown } : undefined;
    const entries = Array.isArray(target.backend) ? target.backend.filter((entry) => entry && typeof entry === 'object'
      && Array.isArray(entry.quarantined) && Array.isArray(entry.residual)) : backend?.targetResults;
    if (!Array.isArray(entries)) continue;
    for (const value of entries) {
      if (!value || typeof value !== 'object') continue;
      const entry = value as { target?: { pluginId?: unknown; platform?: unknown; scope?: unknown }; quarantined?: unknown; residual?: unknown };
      if (entry.target?.pluginId !== target.pluginId || entry.target.platform !== target.agent
        || entry.target.scope !== target.scope) continue;
      for (const [kind, locations] of [['quarantined', entry.quarantined], ['residual', entry.residual]] as const) {
        if (!Array.isArray(locations)) continue;
        for (const location of locations) {
          if (typeof location !== 'string' || !location) continue;
          const key = `${target.pluginId}\0${target.agent}\0${target.scope}\0${kind}\0${location}`;
          actions.set(key, { kind: 'manual', reasonCode: 'cleanupRecoveryLocation', subject: subjectFor(target), message: kind === 'quarantined'
            ? `${target.pluginId} (${target.agent}/${target.scope}): Inspect quarantined output at ${JSON.stringify(location)}. Restore any needed files manually before retrying; they were not restored.`
            : `${target.pluginId} (${target.agent}/${target.scope}): Inspect retained output or recovery item ${JSON.stringify(location)}. Resolve it before retrying; it was not removed.` });
        }
      }
    }
  }
  return [...actions.values()];
}

type RecoveryPosition = Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>;
type RecoveryIssue = Pick<RecoveryDiagnostic, 'code' | 'pluginId' | 'subject' | 'detail'>;

type RecoveryCandidate = (
  | { kind: 'command'; argv: readonly [string, ...string[]]; reason: string; requiresConfirmation: boolean;
      reasonCode: string; subject?: Diagnostic['subject'] }
  | { kind: 'manual'; message: string; reasonCode: string; subject?: Diagnostic['subject'] }
) & { canonicalKey?: string; retry?: { mode: 'sync' | 'rebuild'; afterPrerequisite?: true } };

export type StructuredNextAction = Readonly<RecoveryCandidate> & { readonly canonicalKey: string; readonly order: number };

interface RecoveryRootEvidence {
  position: RecoveryRetryDisposition;
  /** Causes in dependency-first order, gathered from frozen bindings or the receipt's contribution paths. */
  causes: readonly RecoveryIssue[];
  mode?: 'rebuild';
}

export interface RecoveryEvidence {
  diagnostics?: readonly RecoveryIssue[];
  roots?: readonly RecoveryRootEvidence[];
  commandResults?: readonly CommandProducerResult[];
  attemptedArgv?: readonly string[];
}

function subjectFor({ pluginId, scope, agent }: RecoveryPosition): Diagnostic['subject'] {
  return { pluginId, target: agent, scope };
}

function issuePosition({ pluginId, subject }: RecoveryIssue): RecoveryPosition | undefined {
  const id = subject?.pluginId ?? pluginId;
  if (id && subject?.target && subject.scope) return { pluginId: id, agent: subject.target as AgentId, scope: subject.scope };
}

function located(issue: RecoveryIssue, position: RecoveryPosition): RecoveryIssue {
  return { ...issue, subject: { ...subjectFor(position), ...(issue.pluginId ? { pluginId: issue.pluginId } : {}), ...issue.subject } };
}

function issueLabel(subject: Diagnostic['subject']): string {
  return [subject?.pluginId, subject?.target, subject?.scope].filter(Boolean).join(' / ') || 'The affected inventory scope';
}

function manual(message: string, reasonCode: string, subject?: Diagnostic['subject']): RecoveryCandidate {
  return { kind: 'manual', message, reasonCode, ...(subject ? { subject } : {}) };
}

function command(argv: readonly [string, ...string[]], reason: string, reasonCode: string,
  requiresConfirmation: boolean, subject?: Diagnostic['subject']): RecoveryCandidate {
  return { kind: 'command', argv, reason, reasonCode, requiresConfirmation, ...(subject ? { subject } : {}) };
}

export function formatRecoveryFrontier(actions: readonly StructuredNextAction[]): string[] {
  return actions.map((action) => action.kind === 'manual' ? action.message : action.argv.map(shellWord).join(' '));
}

export function projectPublicNextAction(actions: readonly StructuredNextAction[]): NextAction[] {
  return actions.map((action) => action.kind === 'manual'
    ? { kind: 'manual', message: action.message }
    : { kind: 'command', argv: [...action.argv], reason: action.reason, requiresConfirmation: action.requiresConfirmation });
}

function shellWord(value: string): string {
  return /^[A-Za-z0-9_./-]+$/u.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

function configCandidates(issue: RecoveryIssue): RecoveryCandidate[] {
  const { pluginId, target } = issue.subject ?? {};
  if (!pluginId || !target) return [];
  const fields = safeRecoveryDetail(issue.detail)?.fieldKeys;
  if (!fields?.length) return [manual(`Open aw to inspect or repair the configuration for ${pluginId} (${target}).`, issue.code, issue.subject)];
  return fields.map((field) => {
    const invocation = ['aw', 'plugin', 'config', 'set', pluginId, field, '--platform', target].map(shellWord).join(' ');
    return manual(`Set the field using ${invocation} --value-json '...' (replace '...' with valid JSON), or open aw to configure the target.`,
      issue.code, { pluginId, target, field });
  });
}

function inventoryCandidate(issue: RecoveryIssue, issues: readonly RecoveryIssue[]): RecoveryCandidate | undefined {
  const { code, subject } = issue;
  const detail = safeRecoveryDetail(issue.detail);
  if (!detail || ['workspace', 'nativeConfigRoot'].includes(subject?.field ?? '')) return;
  const identity = issueLabel(subject);
  const toDiagnostic = (value: RecoveryIssue): Diagnostic => ({ ...value, severity: 'error', message: '', detail: safeRecoveryDetail(value.detail) });
  const native = subject?.field === 'nativeSource' && nativeSourceRecovery(toDiagnostic(issue), issues.map(toDiagnostic));
  if (native) return manual(`${identity}: ${native.message}`, code, subject);
  if (code === 'nativeStateUnreadable' || detail.reasonCode.startsWith('config') || detail.reasonCode === 'permissionOwnershipRead') {
    const action = manual(`${identity}: Back up ${detail.path ? JSON.stringify(detail.path) : 'the affected configuration'} and inspect its format and permissions (${detail.reasonCode}). Repair only the invalid entries after review. Retain unrelated configuration, then run status for the same context and target.`, code, subject);
    return detail.reasonCode === 'permissionOwnershipRead' && detail.path
      ? { ...action, canonicalKey: JSON.stringify(['manual', code, detail.reasonCode, detail.path, undefined, subject?.target, subject?.scope]) }
      : action;
  }
  if (code === PREVIOUS_DEPLOYMENT_RETAINED) {
    return manual(`${identity}: Check ${detail.path ? `the previous output at ${JSON.stringify(detail.path)}` : 'the previous output'} in the affected scope before preparing the retry.`, code, subject);
  }
  if (code === 'supplementOwnershipConflict' && detail.path) {
    return manual(`Back up ${JSON.stringify(detail.path)} for ${identity} and check its owner header and local edits. If its owner confirms that the host should stop loading this file, move it outside the host scan directory. Recheck status for the same plugin, target and scope.`, code, subject);
  }
  if (detail.path && ['antigravityLegacyPackageUnconfirmed', 'antigravityProjectPackageConflict'].includes(code)) {
    return manual(`${identity}: Back up and inspect ${JSON.stringify(detail.path)}. If this copy should no longer load in the project, move that directory or link outside .agents/plugins. Run status again for the same project and plugin.`, code, subject);
  }
  if (code === 'stateInventoryFailed' || code === 'forceCleanupPathUnavailable') {
    const location = detail.path ? `the detected item ${JSON.stringify(detail.path)}` : 'the affected host output identified by the inventory scan';
    const check = detail.configKey
      ? `Check ${JSON.stringify(detail.configKey)} and remove that reference only if it still points to this exact item and you confirm it is no longer needed.`
      : 'Check configuration references to this exact item. Verify ownership independently of the owner header.';
    const action = manual(`${identity}: Automatic cleanup cannot prove exclusive ownership (${detail.reasonCode}). Back up ${location} and the related host configuration. ${check} After your confirmation, move only this item outside the host scan directories. Keep shared directories and stores. Run status again for the same plugin, target, and context. Sync only after this inventory error is gone.`, code, subject);
    // Inventory may report the same physical item both independently and through a plugin assessment.
    return detail.path ? { ...action, canonicalKey: JSON.stringify(['manual', code, detail.reasonCode, detail.path,
      detail.configKey, subject?.target, subject?.scope]) } : action;
  }
  if (code === 'portableOutputRecovery' && detail.path) {
    const shared = subject?.target === 'generic' || subject?.target === 'antigravity'
      ? 'Check which agents read this directory before moving it. ' : '';
    return manual(`${identity}: Back up and inspect the Portable output at ${JSON.stringify(detail.path)}. ${shared}Verify ownership and recheck status before preparing another Review.`, code, subject);
  }
  if (code === 'portableRetirementOutputRetained') {
    const location = detail.path ? `at ${JSON.stringify(detail.path)}` : 'for this plugin';
    return manual(`${identity}: Back up and inspect the retained Portable output ${location}. Check which agents read this directory. If you verify ownership and confirm it is no longer needed, move this directory outside the host scan locations, then recheck status.`, code, subject);
  }
  if (code === 'permissionRelatedProjectUpdateIncomplete' && detail.path) {
    const retryUserFirst = issues.some((entry) => entry.subject?.scope === 'user' && entry.subject.target === 'opencode'
      && ['platformMutationFailed', 'providerPostcheckFailed', 'nativeMutationPostcheckFailed', 'nativeInstallContentPostcheckFailed',
        'deploymentPostcheckFailed', 'permissionOwnershipWriteFailed', 'permissionConfigurationConflict',
        'dependencyApplyFailed', 'dependencyInstallFailed'].includes(entry.code));
    return manual(`OpenCode: ${retryUserFirst ? 'Retry the failed User OpenCode targets first. ' : ''}Review ${JSON.stringify(detail.path)}. In that project, inspect the Project OpenCode location with aw plugin status --context project or run aw plugin sync --context project --target opencode if the User outputs should also be visited.`, code, subject);
  }
}

const suppressedRetry = new Set([
  'stateInventoryFailed', 'forceCleanupPathUnavailable', 'sourceIdentityMismatch', 'intentUnreadable',
  'dependencyContractInvalid', 'deliveryUnsupported', 'providerUnobserved', 'nativeStateUnreadable', 'awCapabilityUnsupported',
  'codexSystemCliUnsupported', 'codexCliNotFound', 'sourceMissing', 'sourceActiveUnavailable', 'grokProjectAuthorizationDenied',
  'piProjectTrustDenied', 'hostConfigInvalid',
]);

function permissionOwnershipDegraded({ code, detail }: RecoveryIssue): boolean {
  return code === 'permissionOwnershipDegraded' || detail?.reasonCode === 'permissionOwnershipDegraded';
}

function hasForceProof(issue: RecoveryIssue): boolean {
  return issue.code === 'exclusiveOwnerEvidenceInvalid' && issue.detail?.reasonCode === 'forceExclusive'
    && safeRecoveryDetail(issue.detail)?.path !== undefined;
}

function isSourceRefreshFailed(issue: RecoveryIssue): boolean {
  return issue.code === 'sourceRefreshFailed' || issue.detail?.reasonCode === 'sourceRefreshFailed';
}

function recoveryCandidates(issue: RecoveryIssue, issues: readonly RecoveryIssue[]): RecoveryCandidate[] {
  const { code, subject } = issue;
  if (code === 'hostConfigInvalid') {
    const { target, scope } = subject ?? {};
    const detail = safeRecoveryDetail(issue.detail);
    if (!detail?.path || !target || !isPlatformTarget(target) || !scope || !isRecoverableHostConfigSlot(target, scope)) return [];
    const slot = { target, scope };
    const key = JSON.stringify([code, target, scope, detail.path]);
    // The same fault can arrive first as a public assessment, then as a raw blocker.
    const anchored = scope === 'user' && issues.some(item => item.code === code && item.subject?.target === target
      && item.subject.scope === scope && item.detail?.path === detail.path && item.detail
      && 'recoveryContext' in item.detail && item.detail.recoveryContext === 'project');
    return [
      { ...command(['aw', 'target', 'recover-config', target, '--scope', scope, '--apply',
        ...(anchored ? ['--context', 'project', '--expected-path', detail.path] : [])],
        'Back up and reset the host configuration, then rebuild AW entries. Custom settings remain in the backup.', code, true, slot),
        canonicalKey: 'command:' + key },
      { ...manual(`To keep custom settings, repair ${diagnosticLocation(detail)} in an external editor, then run aw plugin status --context ${anchored ? 'project' : scope}.`,
        code, slot), canonicalKey: 'manual:' + key },
    ];
  }
  if (isConfigDiagnostic(issue) || code === 'config-missing') return configCandidates(issue);
  const inventory = inventoryCandidate(issue, issues);
  if (inventory) return [inventory];
  const position = issuePosition(issue);
  const id = issueLabel(subject);
  if (code === 'dependencyExcluded' && position) {
    return [command(['aw', 'target', 'include', position.pluginId, '--target', position.agent],
      'Remove the local exclusion if this target should deliver the dependency.', code, true, subject)];
  }
  if (code === 'userSkillProviderNotReady' && position?.scope === 'user') {
    const unsafe = issues.some((entry) => matchesRecoveryPosition(entry.subject, position)
      && (isConfigDiagnostic(entry) || suppressedRetry.has(entry.code) || ownershipConflict.has(entry.code)
        || trustIssue(entry) || entry.code === 'exclusiveOwnerEvidenceInvalid' || entry.code === 'dependencyExcluded'));
    return unsafe ? [] : [retryCandidate({ ...position, kind: 'cli' }, code, 'Review and repair the User provider before syncing its Project consumers.')];
  }
  if (code === 'exclusiveOwnerEvidenceInvalid') {
    if (position && hasForceProof(issue)
      && !issues.some((entry) => matchesRecoveryPosition(entry.subject, position) && ownershipConflict.has(entry.code))) {
      return [command(['aw', 'plugin', 'remove', position.pluginId, '--only', 'outputs', '--force', '--scope', position.scope, '--target', position.agent],
        'Review cleanup of the verified exclusive output. Prepare a fresh rebuild after cleanup succeeds.', code, true, subject)];
    }
    return [manual(`${id}: Back up the affected output and verify its owner marker and source identity. Ask the host to identify the exact copy and keep shared or foreign files. After resolving ownership, run status again before rebuilding.`, code, subject)];
  }
  if (trustIssue(issue)) {
    if (code === 'piProjectTrustDenied') {
      return [manual(`${id}: Open this project in Pi and run /trust (or review defaultProjectTrust in ~/.pi/agent/settings.json) if you want to trust this workspace, then retry syncing.`, code, subject)];
    }
    if (code === 'piProjectTrustRequired') return [];
    if (code === 'grokProjectAuthorizationDenied') {
      return [manual(`${id}: Open this project in Grok and review its authorization. Grant trust only if you trust this workspace. Verify that Grok reports it as trusted, then recheck the same context in AW.`, code, subject)];
    }
    const described = issues.some((entry) => entry.code === 'grokNativeInstallRecovery' && entry.subject?.field === 'nativeSource'
      && (!subject?.pluginId || entry.subject.pluginId === subject.pluginId)
      && (!subject?.target || entry.subject.target === subject.target)
      && (!subject?.scope || entry.subject.scope === subject.scope));
    return described ? [] : [manual(`${id}: Open the host and verify trust for this exact workspace or retained plugin source. Approve it only if you trust it, then verify the host reports it as trusted before retrying.`, code, subject)];
  }
  if (ownershipConflict.has(code)) {
    const action = manual(`${id}: Inspect the conflicting output in the host. If it is yours and should no longer be loaded, back it up and move it out of the scan location. Keep shared or foreign output until its owner confirms how to resolve the conflict. Recheck this location before syncing.`, code, subject);
    return [position ? { ...action, canonicalKey: JSON.stringify(['manual', 'ownershipConflict',
      position.pluginId, position.agent, position.scope]) } : action];
  }
  if (code === 'sourceMissing') {
    const source = subject?.sourceId ? `Catalog source ${subject.sourceId}` : 'the Catalog source for the requested plugin';
    return [manual(`Add or restore ${source} in AW with its original Catalog identity, then sync the source before retrying its plugins.`, code, subject)];
  }
  if (subject?.sourceId && (isSourceRefreshFailed(issue)
    || ['catalogSourceUnavailable', 'sourceUnavailable', 'sourceActiveUnavailable', 'bundleUnavailable', 'codexIntentSourceUnavailable'].includes(code))) {
    return [command(['aw', 'source', 'sync', subject.sourceId], 'Review and restore this Catalog source before retrying its plugins.', isSourceRefreshFailed(issue) ? 'sourceRefreshFailed' : code, true, subject)];
  }
  if (code === 'awCapabilityUnsupported') {
    if (subject?.sourceId && issue.detail?.reasonCode === 'legacyPluginRecoveryCapability') {
      return [command(['aw', 'source', 'sync', subject.sourceId], 'Refresh this Catalog source to activate a supported recovery version before syncing its plugins.', code, true, subject)];
    }
    const source = subject?.sourceId ?? subject?.pluginId?.split('/', 1)[0];
    if (source && issues.some((peer) => peer.code === code && peer.subject?.sourceId === source
      && peer.detail?.reasonCode === 'legacyPluginRecoveryCapability')) return [];
    return [manual(`${id}: Update AW to a version that supports the Catalog requirements, then review the same target.`, code, subject)];
  }
  if (code === 'sourceIdentityMismatch') return [manual(`${id}: Verify the declared Catalog identity and restore that source before retrying.`, code, subject)];
  if (code === 'dependencyContractInvalid' || code === 'deliveryUnsupported') {
    return [manual(`${id}: Check the dependency declaration and target support in the Catalog before retrying.`, code, subject)];
  }
  if (code === 'intentUnreadable') return [manual('Inspect and restore the requirements for the affected scope before preparing another Review.', code, subject)];
  if (permissionOwnershipDegraded(issue)) {
    return [manual(`${id}: Inspect the host permission rules and their ownership. Preserve rules of unknown origin and review this target again.`, 'permissionOwnershipDegraded', subject)];
  }
  if (['providerUnobserved', 'nativeStateUnreadable', 'dependencyNotReady'].includes(code)) {
    return [manual(`${id}: Restore access to the host output and recheck the provider in status before preparing another Review.`, code, subject)];
  }
  if (code === 'forceCleanupPathUnavailable') {
    return [manual(`${id}: Back up and inspect the exact output and its ownership evidence. Prepare a new cleanup review after resolving its location.`, code, subject)];
  }
  if (code === 'codexSystemCliUnsupported' || code === 'codexCliNotFound') {
    return [manual('Install, upgrade, or repair Codex CLI/App and PATH, then retry the original operation.', code, subject)];
  }
  if (code === 'processCleanupUnconfirmed') {
    return [manual('Check that the interrupted host processes have stopped, then inspect the affected outputs before preparing another Review.', code, subject)];
  }
  if (code === 'localTargetsRequired' || code === 'targetsNotConfigured' || code === 'noTargetsEnabled') {
    return [command(['aw', 'target', 'list'], 'Inspect available targets and enable the ones this plugin should use.', code, false, subject)];
  }
  return [];
}

const ownershipConflict = new Set(['foreign', 'shared', 'artifactCollision', 'foreignOutput', 'foreignPackage', 'sharedOwnershipConflict',
  'deploymentOwnershipConflict', 'packageOwnershipConflict', 'supplementOwnershipConflict', 'projectSurplusCopyForeign', 'codexSharedNativeForeign']);

/** A backend may also roll up a collision as a summary with no target position. */
export function preferLocatedOwnershipConflicts<T extends RecoveryIssue>(issues: readonly T[]): T[] {
  const locatedIssues = issues.filter((issue) => ownershipConflict.has(issue.code) && issuePosition(issue));
  return issues.filter((issue) => {
    if (!ownershipConflict.has(issue.code) || issue.detail || issuePosition(issue)) return true;
    const { code, subject } = issue;
    const pluginId = subject?.pluginId ?? issue.pluginId;
    return !locatedIssues.some((peer) => peer.code === code
      && (!pluginId || pluginId === (peer.subject?.pluginId ?? peer.pluginId))
      && (!subject?.target || subject.target === peer.subject?.target)
      && (!subject?.scope || subject.scope === peer.subject?.scope)
      && (!subject?.field || subject.field === peer.subject?.field)
      && (!subject?.sourceId || subject.sourceId === peer.subject?.sourceId));
  });
}

function trustIssue({ code, detail }: RecoveryIssue): boolean {
  return code === 'grokProjectAuthorizationDenied' || code === 'piProjectTrustDenied'
    || [code, detail?.reasonCode].some((reason) => reason && /trust[-_ ]?required|trustMissing|TrustRequired|workspaceNotTrusted/u.test(reason));
}

function retryCandidate(root: RecoveryRetryDisposition, code: string, reason: string, rebuild = false): RecoveryCandidate {
  const action = root.kind === 'exact-project' ? manual(rebuild
    ? `Inspect the Project location of ${root.pluginId} on ${root.agent} with aw plugin status --context project before preparing a fresh rebuild.`
    : exactProjectRetry(root), code, subjectFor(root))
    : command(['aw', 'plugin', 'sync', root.pluginId, '--context', root.scope, '--target', root.agent,
        ...(rebuild ? ['--rebuild'] : [])], reason, code, true, subjectFor(root));
  return { ...action, retry: { mode: rebuild ? 'rebuild' : 'sync' } };
}

function invocationKey(argv: readonly string[]): string {
  const rest = argv.filter((item) => !['--yes', '--json', '--plain', '--quiet', '--no-color'].includes(item)).slice(argv[0] === 'aw' ? 1 : 0);
  const positionals: string[] = [];
  const options: string[] = [];
  for (let index = 0; index < rest.length; index++) {
    const item = rest[index]!;
    if (['--context', '--scope', '--target', '--only'].includes(item) && rest[index + 1]) {
      options.push(`${item}=${rest[++index]}`);
    } else if (item.startsWith('--')) options.push(item);
    else positionals.push(item);
  }
  return JSON.stringify([positionals, options.sort()]);
}

function orderedActions(candidates: readonly RecoveryCandidate[]): StructuredNextAction[] {
  const unique = new Map<string, StructuredNextAction>();
  for (const candidate of candidates) {
    const canonicalKey = candidate.canonicalKey
      ?? (candidate.kind === 'command' ? invocationKey(candidate.argv) : JSON.stringify(['manual', candidate.message]));
    const prior = unique.get(canonicalKey);
    if (!prior || candidate.kind === 'manual' && candidate.canonicalKey && !prior.subject?.pluginId && candidate.subject?.pluginId) {
      unique.set(canonicalKey, { ...candidate, canonicalKey, order: prior?.order ?? unique.size });
    }
  }
  return [...unique.values()];
}

function commandPackageCandidates(results: readonly CommandProducerResult[] | undefined): RecoveryCandidate[] {
  return commandPackageRecoveryActions(results).flatMap((action) => action.kind === 'command' && action.argv[0]
    ? [command([action.argv[0], ...action.argv.slice(1)], action.reason, 'commandPackageRecovery', action.requiresConfirmation)]
    : []);
}

export function deriveRecoveryFrontier(input: RecoveryEvidence): StructuredNextAction[] {
  const diagnostics = input.diagnostics ?? [];
  const roots = input.roots ?? [];
  const all = preferLocatedOwnershipConflicts(preferDetailedIssues([...roots.flatMap(({ causes }) => causes), ...diagnostics]));
  const forIssue = (issue: RecoveryIssue) => recoveryCandidates(issue, all);
  const attempted = input.attemptedArgv?.length ? invocationKey(input.attemptedArgv) : undefined;
  const repeats = (action: RecoveryCandidate) => action.kind === 'command' && attempted === invocationKey(action.argv);
  // A command can be revisited only after a concrete prerequisite changes its inputs.
  const available = (action: RecoveryCandidate): RecoveryCandidate => repeats(action)
    ? manual('Inspect the reported cause and prepare a fresh Review before repeating this command.', 'inspectRetry', action.subject) : action;
  const prerequisites = [...all.flatMap(forIssue), ...commandPackageCandidates(input.commandResults)].map(available);
  const retries = roots.flatMap(({ position, causes: rawCauses, mode }) => {
    const causes = preferDetailedIssues(rawCauses);
    if (causes.some((issue) => suppressedRetry.has(issue.code)
      || issue.code === 'exclusiveOwnerEvidenceInvalid' && !hasForceProof(issue))) return [];
    const local = causes.flatMap(forIssue).filter((action) => !repeats(action));
    const rebuiltAfterCleanup = local.some((action) => action.kind === 'command' && action.reasonCode === 'exclusiveOwnerEvidenceInvalid'
      && (matchesRecoveryPosition(action.subject, position) || !roots.some((root) => matchesRecoveryPosition(action.subject, root.position))));
    const retry = retryCandidate(position, 'retryRoot', causes.some(({ code }) => code === 'piProjectTrustRequired')
      ? 'Review and confirm trusting this project in Pi before syncing its packages.' : local.length
      ? 'After completing the prerequisite recovery, review the dependent target again.'
      : 'Review the incomplete target after resolving its diagnostics.', mode === 'rebuild' || rebuiltAfterCleanup);
    const alreadyIncluded = retry.kind === 'command' && local.some((action) => action.kind === 'command' && invocationKey(action.argv) === invocationKey(retry.argv));
    if (alreadyIncluded) return [];
    if (local.length && retry.retry) return [{ ...retry, retry: { ...retry.retry, afterPrerequisite: true as const } }];
    return [available(retry)];
  });
  return orderedActions([...prerequisites, ...retries]);
}

/** Narrow projections for callers that only show field or inventory diagnostics. */
export function configRecoveryActions(diagnostics: readonly RecoveryIssue[]): NextAction[] {
  return projectPublicNextAction(orderedActions(diagnostics.filter(isConfigDiagnostic).flatMap(configCandidates)));
}

export function inventoryRecoveryActions(values: readonly RecoveryIssue[]): NextAction[] {
  return projectPublicNextAction(orderedActions(values.flatMap((issue) => issue.code === 'hostConfigInvalid'
    ? recoveryCandidates(issue, values) : inventoryCandidate(issue, values) ?? [])));
}
interface StatusRecoveryEvidence {
  rootResults: readonly RootTargetStatus[];
  selectedTargets?: readonly RootTargetStatus[];
  graph?: BoundProviderGraph;
  diagnostics?: readonly RecoveryIssue[];
  declaredUserRoots?: readonly string[] | null;
  exclusionRecovery?: { complete: boolean; declaredProjectRoots?: readonly string[] | null; enabledTargets?: readonly AgentId[] };
  attemptedArgv?: readonly string[];
}

function assessmentCauses(value: ProviderAssessment): RecoveryIssue[] {
  if (value.target === null) return [...value.alignment.issues];
  const position = { pluginId: value.pluginId, agent: value.target, scope: value.physicalScope };
  const known = value.alignment.issues.map((issue) => located(issue, position));
  const physical = value.deployments.flatMap(({ ownership, integrity, supplements = [] }) => [
    { ownership, integrity }, ...supplements,
  ]);
  const issues = [...known];
  if (physical.some((unit) => unit.ownership === 'foreign') && !known.some(({ code }) => ownershipConflict.has(code))) {
    issues.push(located({ code: 'foreignOutput' }, position));
  } else if (physical.some((unit) => unit.ownership === 'shared')
    && value.alignment.outputHealth === 'conflict' && !known.some(({ code }) => ownershipConflict.has(code))) {
    issues.push(located({ code: 'sharedOwnershipConflict' }, position));
  } else if (physical.some((unit) => unit.ownership === 'unknown' && unit.integrity === 'unverifiable')
    && value.alignment.outputHealth === 'conflict' && !known.some(({ code }) => code === 'exclusiveOwnerEvidenceInvalid')) {
    issues.push(located({ code: 'exclusiveOwnerEvidenceInvalid' }, position));
  }
  return issues;
}

function preferDetailedIssues(issues: readonly RecoveryIssue[]): RecoveryIssue[] {
  const key = ({ code, subject }: RecoveryIssue) => JSON.stringify([code, subject?.pluginId, subject?.target, subject?.scope, subject?.field, subject?.sourceId]);
  const detailed = new Set(issues.filter(({ detail }) => detail).map(key));
  return issues.filter((issue) => issue.detail || !detailed.has(key(issue)));
}

function rootCauses(root: RootTargetStatus, graph: BoundProviderGraph | undefined, unconfirmedFallback = true): RecoveryIssue[] {
  if (root.target === null) return [...root.own?.alignment.issues ?? []];
  const position = { pluginId: root.pluginId, agent: root.target, scope: root.requirementScope };
  const graphRoot = graph?.roots.find(({ rootPluginId, requirementScope, target, ownProvider }) =>
    rootPluginId === root.pluginId && requirementScope === root.requirementScope && target === root.target
    && (!root.contributions?.length || ownProvider === root.own?.key));
  const dependencies = [...root.dependencies].sort((left, right) => right.viaPath.length - left.viaPath.length).flatMap<RecoveryIssue>((item) =>
    item.kind === 'unbound' ? [item.diagnostic] : assessmentCauses(item.assessment));
  const own = root.own ? assessmentCauses(root.own) : [];
  const visited = new Set<ProviderKey>();
  const assessments = new Map(root.dependencies.flatMap((entry) => entry.kind === 'bound' ? [[entry.assessment.key, entry.assessment] as const] : []));
  const walk = (key: ProviderKey): RecoveryIssue[] => {
    if (visited.has(key)) return [];
    visited.add(key);
    const provider = graph?.providers.get(key);
    if (!provider) return [];
    const assessment = assessments.get(key);
    return [...provider.edges.flatMap((edge) => edge.kind === 'bound' ? walk(edge.provider) : [edge.diagnostic]),
      ...(assessment ? assessmentCauses(assessment) : [])];
  };
  const orderedDependencies = graphRoot?.ownProvider
    ? [...walk(graphRoot.ownProvider), ...root.dependencies.flatMap((entry) => entry.kind === 'unbound' ? [entry.diagnostic] : [])]
    : dependencies;
  const known = [
    ...orderedDependencies,
    ...(root.surplusCopies ?? []).flatMap(assessmentCauses),
    ...own,
    ...(graphRoot?.blockers ?? []).map((issue) => located(issue, position)),
  ];
  const causes = [...known, ...root.blockerCodes.filter((code) => !known.some((item) => item.code === code))
    .map((code) => located({ code }, position))];
  if (unconfirmedFallback && root.summary === 'unconfirmed'
    && !causes.some((issue) => issue.code === 'piProjectTrustRequired' || suppressedRetry.has(issue.code) || permissionOwnershipDegraded(issue))) {
    causes.push(located({ code: 'providerUnobserved' }, position));
  }
  return causes;
}

function recoveryPositionKey({ pluginId, agent, scope }: RecoveryPosition): string {
  return JSON.stringify([pluginId, agent, scope]);
}

interface SkippedDeployment {
  position: RecoveryPosition;
  roots: readonly RecoveryPosition[];
}

const inspectSkippedProducts = command(['aw', 'target', 'list'],
  'Inspect skipped client product faces and their version requirements.', 'inspectSkippedProducts', false);

function skippedDeploymentRetries(
  deployments: readonly SkippedDeployment[],
  declarations: Partial<Record<Scope, readonly string[] | null>>,
  complete = false,
  enabledTargets?: readonly AgentId[],
): RecoveryCandidate[] {
  const affected = new Map<AgentId, Record<Scope, Set<string>>>();
  const unresolved = new Map<string, RecoveryPosition>();
  const covered = new Set<string>();
  for (const { position, roots } of deployments) {
    const key = recoveryPositionKey(position);
    if (!roots.length) {
      unresolved.set(key, position);
      continue;
    }
    covered.add(key);
    const scopes = affected.get(position.agent) ?? { user: new Set<string>(), project: new Set<string>() };
    for (const root of roots) scopes[root.scope].add(root.pluginId);
    affected.set(position.agent, scopes);
  }
  const actions = [...unresolved].filter(([key]) => !covered.has(key)).map(([, position]) =>
    manual(`After updating or repairing the client, verify the skipped product for ${position.pluginId} (${position.agent}/${position.scope}) with aw plugin status.`,
      'reviewSkippedProvider', subjectFor(position)));
  for (const [agent, scopes] of affected) {
    if (enabledTargets && !enabledTargets.includes(agent)) {
      actions.push(manual(`Review the skipped ${agent} product and enable ${agent} in the local target policy before synchronizing.`,
        'skippedTargetNotEnabled', { target: agent }));
      continue;
    }
    const projectHint = (pluginId: string) => {
      const position = { pluginId, agent, scope: 'project' as const, kind: 'exact-project' as const };
      return manual(exactProjectRetry(position), 'retrySkippedProduct', subjectFor(position));
    };
    const project: string[] = [];
    const user = [...scopes.user].filter((id) => !scopes.project.has(id));
    for (const pluginId of scopes.project) {
      const root = recoveryRootDisposition({ pluginId, agent, scope: 'project' }, scopes.user.has(pluginId),
        declarations.user?.includes(pluginId) !== false);
      if (root.kind === 'exact-project') {
        actions.push(projectHint(pluginId));
      } else {
        project.push(pluginId);
      }
    }
    // A Project sync can absorb User roots only when it would add no unaffected Project location.
    const scope = project.length && user.every((id) => declarations.project?.includes(id) === false) ? 'project' : 'user';
    if (scope === 'user') actions.push(...project.map(projectHint));
    const plugins = scope === 'project' ? [...project, ...user] : [...scopes.user];
    if (!plugins.length) continue;
    const includesAll = (scope: Scope) => declarations[scope]?.every((id) => scopes[scope].has(id)) === true;
    const all = complete && includesAll('user') && (scope === 'user' || includesAll('project'));
    actions.push(command(['aw', 'plugin', 'sync', ...(all ? [] : plugins.sort()), '--context', scope, '--target', agent],
      `Re-sync affected ${agent} deployments after updating or repairing the client.`, 'retrySkippedProduct', true, { target: agent, scope }));
  }
  return actions;
}

function statusSkippedDeployments(input: StatusRecoveryEvidence): SkippedDeployment[] {
  const declared = new Set(input.rootResults.flatMap(({ pluginId, target, requirementScope, requirementState }) =>
    target === null || requirementState !== 'required' ? [] : [recoveryPositionKey({ pluginId, agent: target, scope: requirementScope })]));
  return (input.selectedTargets ?? input.rootResults).flatMap((root) => {
    if (root.target === null) return [];
    const agent = root.target;
    const direct = { pluginId: root.pluginId, scope: root.requirementScope, agent };
    const roots = [
      ...(declared.has(recoveryPositionKey(direct)) ? [direct] : []),
      ...root.contributions?.map(({ root: pluginId, scope }) => ({ pluginId, scope, agent })) ?? [],
    ];
    const providers = [root.own, ...root.dependencies.flatMap((entry) => entry.kind === 'bound' ? [entry.assessment] : [])];
    return [
      ...providers.flatMap((provider) => (provider?.exclusions ?? []).map(({ pluginId, platform, scope }) => ({
        position: { pluginId, agent: platform, scope },
        roots: roots.filter((root) => root.scope === scope && root.agent === platform),
      }))),
      ...(root.surplusCopies ?? []).flatMap((copy) => (copy.exclusions ?? []).map(({ pluginId, platform, scope }) =>
        ({ position: { pluginId, agent: platform, scope }, roots: [] }))),
    ];
  });
}

export function deriveStatusRecoveryFrontier(input: StatusRecoveryEvidence): StructuredNextAction[] {
  const skipped = input.exclusionRecovery ? statusSkippedDeployments(input) : [];
  const pending = new Map<string, { position: RecoveryPosition; causes: RecoveryIssue[] }>();
  const commands: RecoveryCandidate[] = [];
  const contributed = input.selectedTargets?.filter(({ contributions }) => contributions?.length) ?? [];
  for (const root of [...input.rootResults, ...contributed]) {
    if (root.summary === 'ready' || root.summary === 'excluded' || root.summary === 'unsupported') continue;
    if (root.target === null) {
      if (root.own?.commandState !== 'retired' && !root.blockerCodes.includes('pluginKindConflict')) {
        commands.push(command(['aw', 'plugin', 'sync', root.pluginId, '--context', 'user'],
          'Synchronize the User command plugin.', 'commandPluginSyncRequired', true, { pluginId: root.pluginId, scope: 'user' }));
      }
      continue;
    }
    const agent = root.target;
    const causes = rootCauses(root, input.graph);
    // An explicit dependency status may have multiple declared consumers for its physical location.
    const positions = root.contributions?.length
      ? root.contributions.map(({ root: pluginId, scope }) => ({ pluginId, agent, scope }))
      : [{ pluginId: root.pluginId, scope: root.requirementScope, agent }];
    for (const position of positions) {
      const key = recoveryPositionKey(position);
      const prior = pending.get(key);
      if (prior) prior.causes.push(...causes);
      else pending.set(key, { position, causes: [...causes] });
    }
  }
  const roots = [...pending.values()].map(({ position, causes }): RecoveryRootEvidence => {
    const otherScope = position.scope === 'user' ? 'project' : 'user';
    const bothScopes = pending.has(recoveryPositionKey({ ...position, scope: otherScope }));
    const userMayBeVisited = input.declaredUserRoots?.includes(position.pluginId) !== false;
    return { position: recoveryRootDisposition(position, bothScopes, userMayBeVisited), causes };
  });
  return orderedActions([
    ...(skipped.length ? [inspectSkippedProducts] : []),
    ...deriveRecoveryFrontier({ diagnostics: input.diagnostics, attemptedArgv: input.attemptedArgv, roots }), ...commands,
    ...skippedDeploymentRetries(skipped, { user: input.declaredUserRoots, project: input.exclusionRecovery?.declaredProjectRoots },
      input.exclusionRecovery?.complete, input.exclusionRecovery?.enabledTargets),
  ]);
}

interface ReceiptRecoveryOptions {
  diagnostics?: readonly RecoveryIssue[];
  attemptedArgv?: readonly string[];
  includeDeploymentExclusions?: boolean;
  confirmationPreview?: boolean;
}

function receiptSkippedDeployments(receipt: RecoveryReceipt): SkippedDeployment[] {
  const declared = new Set(receipt.requestedRoots);
  const installed = receipt.command === 'install' ? new Set(receipt.intent.roots) : declared;
  const requested = new Set(receipt.requestedTargets.filter(({ pluginId }) => declared.has(pluginId) && installed.has(pluginId))
    .map(recoveryPositionKey));
  return receipt.targetResults.flatMap((target) => (target.deploymentExclusions ?? []).map((exclusion) => {
    const scope = exclusion.scope.kind;
    const agent = exclusion.platform;
    const position = { pluginId: exclusion.pluginId, scope, agent };
    if (target.satisfaction === 'unsupported' || target.satisfaction === 'excluded' || target.relation === 'residue') {
      return { position, roots: [] };
    }
    const roots = target.relation === 'dependency'
      ? (target.contributions ?? []).flatMap(({ root: pluginId, scope: requirementScope }) =>
        scope === requirementScope ? [{ pluginId, scope, agent }] : [])
      : [position];
    return { position, roots: roots.filter((root) => requested.has(recoveryPositionKey(root))) };
  }));
}

function receiptDiagnostics(receipt: RecoveryReceipt): RecoveryIssue[] {
  return [
    ...receipt.blockers, ...receipt.errors,
    ...receipt.targetResults.flatMap((target) => [
      ...target.blockers, ...(target.reasons ?? []),
      ...(target.deploymentReceipts ?? []).flatMap(({ diagnostics, effects }) =>
        [...diagnostics, ...effects.flatMap((effect) => effect.diagnostics)]),
    ].map((issue) => located(issue, target))),
  ];
}

function statusAction(scope: Scope, text: string): RecoveryCandidate {
  return command(['aw', 'plugin', 'status', '--context', scope, '--json'], text, 'inspectStatus', false, { scope });
}

function restrictedReceiptActions(receipt: RecoveryReceipt): RecoveryCandidate[] | undefined {
  if (receipt.unconfirmedSavedState) {
    return [statusAction(recoveryStatusContext(receipt), 'Inspect the current requirements and local target policy.'),
      manual(`Check the current ${receipt.unconfirmedSavedState === 'intent' ? 'requirements' : 'target policy'} before preparing the original request again.`,
        'savedStateUnconfirmed')];
  }
  if (isRecoveryReviewStaleBeforeExecution(receipt)) {
    const request = receipt.command === 'install' ? 'plugin install request' : receipt.rebuildsRequestedRoots
      ? 'plugin sync --rebuild request' : receipt.command === 'sync' ? 'plugin sync request' : 'request';
    return [manual(`Prepare the original ${request} again with the same plugins, context, scope, targets and options.`, 'operationReviewStale')];
  }
  if (isInstallConfigBlocked(receipt)) {
    return [manual('Prepare the original plugin installation again after fixing the configuration.', 'retryInstall')];
  }
  if (receipt.command === 'intent:retire') {
    const activeUnavailable = receipt.blockers.some(({ code }) => code === 'removedPluginActiveUnavailable');
    const actions: RecoveryCandidate[] = [];
    if (activeUnavailable || !receipt.requestedRoots.length) {
      actions.push(manual('Restore a healthy Active Catalog before retrying retirement. Offline output cleanup is limited to proven selected-scope outputs.', 'removedPluginActiveUnavailable'));
    } else if (receipt.remainingTargets.some(({ agent }) => agent !== 'generic')
      || receipt.blockers.some(({ code }) => code !== 'portableObservationFailed')) {
      actions.push(command(['aw', 'plugin', 'remove', ...receipt.requestedRoots, '--scope', receipt.scope],
        'Resolve the retirement diagnostics, then review the removal again to finish retiring the plugin.', 'retirementIncomplete', true));
    }
    for (const target of receipt.targetResults) {
      if (target.blockers.some(({ code }) => code === 'portableObservationFailed')) {
        const subject = subjectFor(target);
        actions.push(manual(`${issueLabel(subject)}: Check the Portable inventory and its file permissions before reviewing any retained output.`, 'portableObservationFailed', subject));
      }
    }
    if (receipt.retirementConfigDeletionPending) actions.push(manual('Review the remaining user-wide plugin configuration before requesting a new removal with --delete-config.', 'retirementConfigDeletionPending'));
    return actions;
  }
  if (receipt.command === 'cleanup' || receipt.command === 'uninstall' || receipt.command === 'remove') {
    const affected = receipt.targetResults.filter((target) => target.scope === 'user'
      && target.blockers.some(({ code }) => code === 'providerSwitchVerificationFailed'));
    return [manual('Review the remaining output ownership. Use --only requirements to cancel requirements or --only outputs with explicit targets to clean proven owned outputs.', 'cleanupIncomplete'),
      ...affected.map((target) => manual(`Restore the Project dependency and verify it with aw plugin status --context project. If the User copy is no longer needed, review aw plugin remove ${target.pluginId} --only outputs --scope user --target ${target.agent}.`,
        'providerSwitchVerificationFailed', subjectFor(target)))];
  }
}

function selectedStatusRoot(receipt: RecoveryReceipt, position: RecoveryPosition): RootTargetStatus | undefined {
  return receipt.rootResults?.find((root) => root.pluginId === position.pluginId && root.requirementScope === position.scope && root.target === position.agent);
}

function isDeclaredPersonalDependency(receipt: RecoveryReceipt, target: RecoveryTarget): boolean {
  if (target.scope !== 'user' || target.relation !== 'dependency') return false;
  const hasProjectConsumer = target.contributions?.some(({ root, scope }) => scope === 'project' && receipt.requestedRoots.includes(root))
    ?? target.requirementScope === 'project';
  if (!hasProjectConsumer) return false;
  const provider = receipt.finalGraph?.providers.get(providerKey(target.agent, target.scope, target.pluginId));
  return Boolean(receipt.reviewedUserRoots?.includes(target.pluginId)
    || provider?.declaredConsumers.some((root) => root.rootPluginId === target.pluginId && root.requirementScope === 'user'));
}

function receiptRoots(receipt: RecoveryReceipt, diagnostics: readonly RecoveryIssue[]): RecoveryRootEvidence[] {
  const roots = new Map<string, { position: RecoveryRetryDisposition; causes: RecoveryIssue[] }>();
  const pending = receipt.targetResults.filter((target) => receipt.remainingTargets.some((other) =>
    other.pluginId === target.pluginId && other.agent === target.agent && other.scope === target.scope));
  const byDepth = (target: RecoveryTarget): number => Math.max(1, ...(target.contributions ?? []).map(({ path }) => path.length));
  for (const target of [...pending].sort((left, right) => byDepth(right) - byDepth(left))) {
    const own = diagnostics.filter((entry) => matchesRecoveryPosition(entry.subject, target));
    const causes = [...own, ...target.blockers.map((issue) => located(issue, target))];
    const personal = isDeclaredPersonalDependency(receipt, target);
    const retry = recoveryRetryDispositions(receipt, [target]);
    if (personal && causes.some((issue) => hasForceProof(issue) && matchesRecoveryPosition(issue.subject, target))) {
      retry.unshift({ pluginId: target.pluginId, agent: target.agent, scope: 'user', kind: 'cli' });
    } else if (personal && (target.execution === 'failed' || target.execution === 'partial')) {
      causes.push(located({ code: 'userSkillProviderNotReady' }, target));
    }
    for (const position of retry) {
      const key = recoveryPositionKey(position);
      const existing = roots.get(key);
      if (existing) existing.causes.push(...causes);
      else roots.set(key, { position, causes: [...causes] });
    }
  }
  return [...roots.values()].map(({ position, causes }) => {
    const status = selectedStatusRoot(receipt, position);
    const sourceId = position.pluginId.split('/', 1)[0];
    const sourceCauses = diagnostics.filter((entry) => entry.subject?.sourceId === sourceId && isSourceRefreshFailed(entry));
    const processCleanup = diagnostics.filter((entry) => entry.code === 'processCleanupUnconfirmed');
    // The execution stage can establish an exact trust step even when the final status remains unconfirmed.
    const exactNativeTrustStep = causes.some((issue) => issue.code === 'grokNativeInstallRecovery'
      && issue.subject?.target === 'grok' && issue.subject.field === 'nativeSource'
      && issuePosition(issue) && safeRecoveryDetail(issue.detail)?.path);
    // After a stale execution review, a fresh sync can prepare proven missing
    // output. Uncertainty about its preparation alone adds no prerequisite.
    const staleWithMissingOutput = causes.some(({ code }) => code === 'operationReviewStale')
      && (status?.own?.alignment.outputHealth === 'missing' || status?.dependencies.some((entry) =>
        entry.kind === 'bound' && entry.assessment.alignment.outputHealth === 'missing'));
    const statusCauses = status ? rootCauses(status, receipt.finalGraph, !exactNativeTrustStep && !staleWithMissingOutput) : [];
    return { position, causes: [...processCleanup, ...sourceCauses, ...statusCauses, ...causes],
      ...(receipt.rebuildsRequestedRoots ? { mode: 'rebuild' as const } : {}) };
  });
}

function failedAttempt(receipt: RecoveryReceipt): readonly string[] | undefined {
  if (receipt.command !== 'sync' && !receipt.rebuildsRequestedRoots) return undefined;
  if (receipt.requestedRoots.length !== 1) return undefined;
  const selected = receipt.requestedTargets.filter(({ pluginId, scope }) => pluginId === receipt.requestedRoots[0] && scope === receipt.scope);
  const [target] = selected;
  if (selected.length !== 1 || !target) return undefined;
  return [...retryCommand({ ...target, kind: 'cli' }), ...(receipt.rebuildsRequestedRoots ? ['--rebuild'] : [])];
}

export function deriveReceiptRecoveryFrontier(receipt: RecoveryReceipt, options: ReceiptRecoveryOptions = {}): StructuredNextAction[] {
  const diagnostics = [...receiptDiagnostics(receipt), ...(options.diagnostics ?? [])];
  if (options.confirmationPreview) {
    const hasSkippedProducts = options.includeDeploymentExclusions
      && receipt.targetResults.some(({ deploymentExclusions }) => deploymentExclusions?.length);
    return orderedActions([
      ...(hasSkippedProducts ? [inspectSkippedProducts] : []),
      ...deriveRecoveryFrontier({ diagnostics, commandResults: receipt.commandResults }),
    ]);
  }
  const restricted = receipt.ok ? [] : restrictedReceiptActions(receipt);
  const roots = restricted ? [] : receiptRoots(receipt, diagnostics);
  const frontier = deriveRecoveryFrontier({ diagnostics, roots, commandResults: receipt.commandResults,
    attemptedArgv: options.attemptedArgv ?? failedAttempt(receipt) })
    .filter((action) => action.kind === 'manual' || !receipt.unconfirmedSavedState && !isRecoveryReviewStaleBeforeExecution(receipt));
  const cleanup = cleanupRecoveryActions(receipt);
  const terminal: RecoveryCandidate[] = [
    ...(receipt.errors.some(({ code }) => code === 'statusUnavailable')
      ? [statusAction(recoveryStatusContext(receipt), 'Recheck the current status after the completed writes.')] : []),
    ...(restricted ?? []),
    ...(!receipt.ok && !restricted && !frontier.length && receipt.remainingTargets.length
      ? [statusAction(recoveryStatusContext(receipt), 'Identify the current declared root for this dependency before retrying.')] : []),
  ];
  const skipped = options.includeDeploymentExclusions && (receipt.ok || !restricted) && !receipt.unconfirmedSavedState
    && !isRecoveryReviewStaleBeforeExecution(receipt) ? receiptSkippedDeployments(receipt) : [];
  return orderedActions([
    ...cleanup, ...(skipped.length ? [inspectSkippedProducts] : []), ...frontier, ...terminal,
    ...skippedDeploymentRetries(skipped, {
      user: receipt.scope === 'user' ? receipt.intent.roots : receipt.reviewedUserRoots,
      project: receipt.scope === 'project' ? receipt.intent.roots : undefined,
    }),
  ]);
}

export function deriveConfigRecoveryFrontier(apply: ConfigApplyResult | undefined, diagnostics: readonly RecoveryIssue[],
  attemptedArgv?: readonly string[]): StructuredNextAction[] {
  const groups = new Map<string, { position: RecoveryPosition; scopes: Record<Scope, ConfigApplyTargetResult[]> }>();
  for (const entry of apply?.targetResults ?? []) {
    const { pluginId, platform: agent, scope } = entry.target;
    if (!pluginId) continue;
    const key = JSON.stringify([pluginId, agent]);
    const group = groups.get(key) ?? { position: { pluginId, agent, scope }, scopes: { user: [], project: [] } };
    group.scopes[scope].push(entry);
    groups.set(key, group);
  }
  const pending = (entry: ConfigApplyTargetResult): boolean => entry.state === 'failed' || entry.state === 'skipped' && Boolean(entry.errorCode);
  const saved = (entry: ConfigApplyTargetResult): boolean => entry.state === 'completed' || entry.partialDelivery === true;
  const canSync = (entries: ConfigApplyTargetResult[]): boolean => entries.some(pending) && !entries.some((entry) => saved(entry) || entry.relation === 'dependency');
  const roots: RecoveryRootEvidence[] = [];
  const inspection: RecoveryCandidate[] = [];
  for (const { position, scopes } of groups.values()) {
    const bothPending = canSync(scopes.user) && canSync(scopes.project);
    const userMayBeVisited = scopes.user.some(saved) || apply?.reviewedUserRoots === null || apply?.reviewedUserRoots?.includes(position.pluginId) === true;
    for (const scope of ['user', 'project'] as const) {
      const entries = scopes[scope];
      if (!entries.some(pending)) continue;
      const retry = recoveryRootDisposition({ ...position, scope }, bothPending, userMayBeVisited);
      const subject = subjectFor({ ...position, scope });
      const location = `${position.pluginId} (${position.agent}/${scope})`;
      if (entries.some((entry) => entry.partialDelivery)) {
        inspection.push(manual(`Inspect the verified and unfinished outputs for ${location} before preparing a new apply.`, 'partialDelivery', subject));
      } else if (!entries.some((entry) => entry.state === 'completed')) {
        if (entries.some((entry) => entry.relation === 'dependency')) {
          inspection.push(manual(`Identify the declared root that requires ${location} with aw plugin status and review the affected location.`, 'identifyDeclaredRoot', subject));
        } else if (!bothPending || scope === 'project') {
          roots.push({ position: retry, causes: diagnostics.filter((entry) => matchesRecoveryPosition(entry.subject, { ...position, scope })) });
        }
      }
    }
  }
  const unavailable = new Set(inspection.map(({ subject }) => JSON.stringify([subject?.pluginId, subject?.target, subject?.scope])));
  const prepared = apply?.recoveryFrontier?.filter(({ reasonCode, subject }) => reasonCode !== 'retryRoot'
    || !unavailable.has(JSON.stringify([subject?.pluginId, subject?.target, subject?.scope])));
  const frontier = prepared ?? deriveRecoveryFrontier({ diagnostics, roots, attemptedArgv, commandResults: apply?.commandResults });
  const request = prepared ? deriveRecoveryFrontier({ diagnostics, attemptedArgv }) : [];
  return orderedActions([...inspection, ...frontier, ...request]);
}

/** The native backend can advise on its own observed failure before a joint receipt is available. */
export function deriveBackendRecoveryFrontier(
  operation: string,
  errorCode: string | undefined,
  position?: RecoveryPosition,
  diagnostics: readonly RecoveryIssue[] = [],
  relation?: 'requested' | 'dependency',
  sourceId?: string,
): StructuredNextAction[] {
  const reported = errorCode && !diagnostics.some((issue) => issue.code === errorCode)
    ? [{ code: errorCode, subject: { ...(position ? subjectFor(position) : {}), ...(sourceId ? { sourceId } : {}) } }] : [];
  const issues = [...diagnostics, ...reported];
  const resolved = position && relation !== 'dependency' && operation !== 'cleanup' && operation !== 'uninstall';
  const forceQualified = issues.some(hasForceProof);
  const roots: RecoveryRootEvidence[] = resolved && (forceQualified || operation === 'install')
    ? [{ position: { ...position, kind: 'cli' }, causes: issues }] : [];
  const frontier = deriveRecoveryFrontier({ diagnostics: issues, roots,
    ...(operation === 'reinstall' && position ? { attemptedArgv: [...retryCommand({ ...position, kind: 'cli' }), '--rebuild'] } : {}) });
  if (frontier.length) return frontier;
  if (errorCode === 'syncSelectorConflict') return orderedActions([manual('Choose plugin selectors or --all, then start a fresh sync.', errorCode)]);
  if (errorCode === 'syncSelectionRequired') return orderedActions([manual('Specify plugin selectors or --all, then start a fresh sync.', errorCode)]);
  return orderedActions([manual('Inspect the reported cause and prepare a fresh Review before retrying.', errorCode ?? 'reviewRequired',
    position ? subjectFor(position) : undefined)]);
}
