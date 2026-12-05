import type { ManagedCommandRouteReview } from '../utils/managed-command-cli-review.js';

export const MANAGED_COMMAND_RECOVERY_HINT = 'Use command list to inspect package IDs, then use package sync or exact package remove.';

export function describeManagedCommandRouteReview(review: ManagedCommandRouteReview): string[] {
  const entry = (launch: ManagedCommandRouteReview['routeChanges'][number]['before']) => launch ? `${launch.route}: ${launch.runner} ${JSON.stringify([launch.entry, ...launch.args])} (cwd=${launch.cwd})` : 'unavailable';
  return [
    ...review.routeChanges.map(({ argv, before, after }) => `${argv.join(' ')}  ${entry(before)} → ${entry(after)}`),
    ...review.affectedPermissions.map(({ platform, path: file, action, argvPrefix, handlerUnavailable, resourcePattern }) =>
      platform === 'antigravity'
        ? `Antigravity CLI Global has ${action} ${JSON.stringify(resourcePattern ?? argvPrefix)} configured in ${file}.${handlerUnavailable ? ' This prefix has no executable handler.' : ''} The live approval decision remains unverified.`
        : platform === 'grok' ? `Grok Build has a configured ${action} rule ${JSON.stringify(resourcePattern)} in ${file}. Its effective decision is unverified.`
        : platform === 'codex' && resourcePattern
          ? `codex ${action} ${JSON.stringify(argvPrefix)} from pattern ${resourcePattern} in ${file}.${handlerUnavailable ? ' This prefix has no executable handler.' : ' The rule may apply to a changed route.'}`
          : `${platform} ${action} ${JSON.stringify(resourcePattern ?? argvPrefix)} in ${file}${handlerUnavailable ? ' remains enforced for this prefix, which has no executable handler.' : ' may apply to a changed route.'}`),
    ...(review.unverifiedGrokProjectPath ? [`Grok project permissions in ${review.unverifiedGrokProjectPath} were left unread because project trust could not be verified.`] : []),
    ...review.permissionReadFailures.map((file) => `Could not inspect permissions in ${file}.`),
    ...(review.existingApprovalsMayMatch ? ['Existing approvals match the invocation text and can apply to this package after a source rebind.'] : []),
    ...(review.routeChanges.length ? [review.userOnly ? 'Permission review covers user settings. Projects may carry matching approvals.'
      : 'Permission review covers user settings and the current project. Other projects may carry matching approvals.'] : []),
  ];
}

export function describeManagedCommandRuntimeConfigChanges(changes: readonly { platform: string | null; before?: unknown; after?: unknown }[]): string[] {
  return changes.map(({ platform, before, after }) =>
    `Runtime configuration for ${platform ?? 'common'}: ${JSON.stringify(before ?? null)} → ${JSON.stringify(after ?? null)}`);
}
