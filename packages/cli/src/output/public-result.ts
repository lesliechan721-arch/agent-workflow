import type { CommandProducerResult } from '../types.js';
import type { SkillInvocationControl } from '../utils/skill-invocation-warning.js';
import type { PermissionAction } from './component-delivery.js';
import { redactString } from './redact.js';
import type { PublicResultCommandId } from './public-command-ids.js';
import type { CrossScopeActionLevel } from '../lifecycle/action-planner.js';
import type { CommandManagementResult } from '../commands/managed-commands.js';

export { renderPublicResult } from './render/views/index.js';
export type { RenderOptions } from './render/style.js';
export const CLI_OUTPUT_SCHEMA_VERSION = 2;

export interface PermissionRuleChange {
  change: 'add' | 'remove';
  effect: Exclude<PermissionAction, 'sandbox'>;
  resource: string;
}

export interface Diagnostic {
  code: string;
  severity: 'info' | 'warning' | 'error';
  message: string;
  subject?: { pluginId?: string; sourceId?: string; target?: string; scope?: 'user' | 'project'; field?: string };
  detail?: { reasonCode: string; path?: string; configKey?: string; fieldKeys?: string[]; skillInvocationControls?: SkillInvocationControl[];
    skippedPermissionActions?: PermissionAction[]; permissionResource?: string; permissionAction?: Exclude<PermissionAction, 'sandbox'>;
    permissionChanges?: PermissionRuleChange[] };
}
export type NextAction =
  | { kind: 'command'; argv: string[]; reason: string; requiresConfirmation: boolean }
  | { kind: 'manual'; message: string };
export type PublicCommandProducerResult = Omit<CommandProducerResult, 'errors' | 'recoveryActions'> & { blockerCodes: string[] };

export function commandPackageRecoveryActions(results: readonly CommandProducerResult[] = []): NextAction[] {
  const actions = new Map<string, NextAction>();
  for (const result of results) {
    for (const [verb, selector] of [['sync', result.selector], ['remove', result.selector], ['remove', result.packageId]] as const) {
      const argv = ['aw', 'command', 'package', verb, selector];
      const command = argv.join(' ');
      const forced = verb === 'remove' && result.recoveryActions.some((entry) => entry === `${command} --force` || entry === `${command} --force --yes`);
      if (!forced && !result.recoveryActions.some((entry) => entry === command || entry === `${command} --yes`)) continue;
      actions.set(command, { kind: 'command', argv: forced ? [...argv, '--force'] : argv, requiresConfirmation: true,
        reason: verb === 'sync' ? 'Repair the affected command package after resolving its diagnostics.'
          : 'Review removal of the shared command package. This affects all projects using it.' });
    }
  }
  return [...actions.values()];
}

export async function projectManagedCommandRecovery(receipt: CommandManagementResult, nextActions: NextAction[],
  exitCode: number): Promise<CommandResult> {
  const { projectReceipt } = await import('./receipt-projection.js');
  const result = projectReceipt(receipt.command, receipt, { exitCode });
  return { ...result, nextActions };
}

export interface ConfirmationEffect {
  readonly code: string;
  readonly message: string;
  readonly subject?: Diagnostic['subject'];
  readonly impact: 'selected-scope' | 'user-wide' | 'shared' | 'unknown';
  readonly actionLevel?: CrossScopeActionLevel;
  readonly versionChange?: { readonly from?: string; readonly to?: string };
  readonly affectedLocalConsumers?: readonly string[];
}
export interface Confirmation {
  readonly required: boolean;
  readonly provided: boolean;
  readonly effects: ConfirmationEffect[];
}

export interface CommandResult<T extends object = Record<string, unknown>> {
  schemaVersion: typeof CLI_OUTPUT_SCHEMA_VERSION;
  command: string | null;
  status: 'success' | 'partial' | 'blocked' | 'failed';
  data: T | Record<string, never>;
  diagnostics: Diagnostic[];
  nextActions: NextAction[];
}
export function commandResult<T extends object>(command: PublicResultCommandId | null, data: T | Record<string, never>, options: Partial<Pick<CommandResult<T>, 'status' | 'diagnostics' | 'nextActions'>> = {}): CommandResult<T> {
  return { schemaVersion: CLI_OUTPUT_SCHEMA_VERSION, command, status: options.status ?? 'success', data, diagnostics: options.diagnostics ?? [], nextActions: options.nextActions ?? [] };
}
export function isCommandResult(value: unknown): value is CommandResult {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value instanceof Error) return false;
  const result = value as Partial<CommandResult>;
  return result.schemaVersion === CLI_OUTPUT_SCHEMA_VERSION
    && ['success', 'partial', 'blocked', 'failed'].includes(String(result.status))
    && Boolean(result.data) && Array.isArray(result.diagnostics) && Array.isArray(result.nextActions);
}
export function publicExitCode(result: CommandResult<object>, argumentError = false): number {
  return result.status === 'success' ? 0 : result.status === 'partial' ? 4 : result.status === 'blocked' ? 3 : argumentError ? 2 : 1;
}
export function safePublicMessage(message: string, code = 'commandFailed'): string {
  const messages: Record<string, string> = { confirmationRequired: 'Repeat the command with --yes to confirm the listed effects.' };
  return messages[code] ?? redactString(message);
}
