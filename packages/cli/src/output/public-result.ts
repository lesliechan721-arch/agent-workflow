import type { CommandResult, Diagnostic, NextAction } from '../ui/ui-contract.js';
import type { CommandProducerResult } from '../types.js';
import { redactString } from './redact.js';
import type { PublicResultCommandId } from './public-command-ids.js';
import type { CommandManagementResult } from '../commands/managed-commands.js';

export type { CommandResult, CommandStatus, Confirmation, ConfirmationEffect, Diagnostic, NextAction, PermissionRuleChange } from '../ui/ui-contract.js';
export type { RenderOptions } from './render/terminal.js';
export const CLI_OUTPUT_SCHEMA_VERSION = 2;

export function diagnosticLocation({ path, line, column }: NonNullable<Diagnostic['detail']>): string | undefined {
  if (!path || !line || line < 1 || !Number.isSafeInteger(line)) return path;
  return path + ':' + line + (column && column > 0 && Number.isSafeInteger(column) ? ':' + column : '');
}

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
