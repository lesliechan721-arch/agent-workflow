// Public results have two production paths: receipt projection and direct results.
// Keep this list exhaustive with the registered CLI leaf commands.
export const PROJECTED_COMMAND_IDS = [
  'self.describe', 'self.check',
  'source.status', 'source.add', 'source.update', 'source.remove', 'source.sync',
  'cache.status', 'cache.prune',
  'target.list', 'target.set', 'target.exclude', 'target.include',
  'config.profile.copy', 'config.profile.update', 'config.profile.diff',
  'config.profile.list', 'config.profile.show', 'config.profile.save', 'config.profile.edit', 'config.profile.apply', 'config.profile.prune', 'config.profile.delete',
  'plugin.config.schema', 'plugin.config.get', 'plugin.config.set', 'plugin.config.patch',
  'plugin.config.unset', 'plugin.config.reset', 'plugin.config.apply',
  'command.list', 'command.show',
  'command.package.sync', 'command.package.remove',
  'dev.plugin.capabilities', 'dev.plugin.requirements', 'dev.plugin.create',
  'dev.plugin.validate', 'dev.plugin.test', 'dev.plugin.build',
  'dev.plugin.remove', 'dev.plugin.status',
  'dev.skill.create', 'dev.skill.export', 'dev.skill.validate',
  'dev.review.inspect', 'dev.review.prepare',
  'dev.catalog.create', 'dev.catalog.version', 'dev.catalog.build',
  'dev.catalog.validate', 'dev.catalog.status',
  'dev.catalog.publish.plan', 'dev.catalog.publish.apply',
  'dev.source.activate', 'dev.source.status', 'dev.source.deactivate',
] as const;

export const DIRECT_RESULT_COMMAND_IDS = [
  'self.update.check', 'self.update.config', 'self.update.apply',
  'target.recover-config',
  'proxy.show', 'proxy.set', 'proxy.unset',
  'plugin.install', 'plugin.remove', 'plugin.sync',
  'plugin.list', 'plugin.show', 'plugin.status', 'plugin.guide',
  'dev.eval.materialize', 'dev.guide', 'dev.source.sync', 'dev.catalog.init-ci', 'dev.catalog.publish.ci',
  'plugin.config.purge', 'plugin.config.suggestions', 'help', 'version',
] as const;

export const PUBLIC_RESULT_COMMAND_IDS = [...PROJECTED_COMMAND_IDS, ...DIRECT_RESULT_COMMAND_IDS] as const;
export const EVAL_FORWARD_COMMANDS = {
  cases: 'Validate evaluation suites',
  config: 'Inspect or manage evaluation presets',
  drivers: 'Inspect evaluation drivers and models',
  doctor: 'Check the evaluation environment',
  run: 'Preview or run an evaluation plan',
  runs: 'Clean expired evaluation runs from the cache',
  regrade: 'Score frozen results again',
  reconcile: 'Check frozen runs against the current evaluation plan',
  compare: 'Compare frozen evaluation runs blindly',
  status: 'Show progress for a run, regrade or comparison',
  pricing: 'Inspect or refresh cached model prices',
  report: 'Render an evaluation report',
  version: 'Show the Eval engine version',
} as const;
export const NON_RESULT_BYPASS_COMMAND_IDS = [
  'command.run', 'ui', ...Object.keys(EVAL_FORWARD_COMMANDS).map((name) => `dev.eval.${name}` as const),
] as const;

export type ProjectedCommandId = (typeof PROJECTED_COMMAND_IDS)[number];
export type PublicResultCommandId = (typeof PUBLIC_RESULT_COMMAND_IDS)[number];

export type ProgressKind = import('../ui/ui-contract.js').OperationProgressFrame['operationKind'];
export const PROGRESS_COMMANDS: Partial<Record<PublicResultCommandId, ProgressKind>> = {
  'self.update.apply': 'cli-update',
  'plugin.install': 'lifecycle', 'plugin.sync': 'lifecycle', 'plugin.remove': 'lifecycle',
  'source.add': 'source', 'source.update': 'source', 'source.remove': 'source', 'source.sync': 'source',
  'plugin.config.patch': 'config', 'plugin.config.apply': 'config', 'plugin.config.reset': 'config',
  'plugin.config.purge': 'config', 'config.profile.apply': 'profile', 'config.profile.prune': 'profile', 'config.profile.update': 'profile', 'config.profile.edit': 'profile',
  'target.set': 'target', 'target.exclude': 'target', 'target.include': 'target', 'target.recover-config': 'target',
  'command.package.sync': 'command-package',
};

const projected = new Set<string>(PROJECTED_COMMAND_IDS);
const publicResults = new Set<string>(PUBLIC_RESULT_COMMAND_IDS);
export function isProjectedCommandId(command: string): command is ProjectedCommandId {
  return projected.has(command);
}
export function isPublicResultCommandId(command: string | null): command is PublicResultCommandId {
  return command !== null && publicResults.has(command);
}
