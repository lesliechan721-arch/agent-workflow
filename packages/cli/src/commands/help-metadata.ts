export interface HelpArgumentSpec {
  readonly description: string;
  readonly format?: string;
  readonly choices?: readonly string[];
}

export interface HelpOptionSupplement {
  readonly description?: string;
  readonly required?: boolean;
  readonly repeatable?: boolean;
  readonly conflicts?: readonly string[];
  readonly displayDefault?: string | number | boolean;
}

export interface CommandHelpMetadata {
  readonly description: string;
  readonly usage?: string;
  readonly arguments?: Readonly<Record<string, HelpArgumentSpec>>;
  readonly options?: Readonly<Record<string, HelpOptionSupplement>>;
  readonly rules?: readonly string[];
  readonly effects?: readonly string[];
  readonly examples?: readonly (readonly string[])[];
}

export const GLOBAL_OPTION_SPECS = [
  { flags: '-j, --json', description: 'Output one JSON result' },
  { flags: '-v, --verbose', description: 'Show additional details' },
  { flags: '-D, --debug', description: 'Write diagnostic logs' },
  { flags: '--log-file <path>', description: 'Write diagnostics to the specified log file' },
  { flags: '--no-color', description: 'Disable ANSI colors' },
  { flags: '--no-progress', description: 'Disable intermediate progress' },
] as const;

export const AW_EXIT_CODES = {
  0: 'success',
  1: 'failed',
  2: 'invalid arguments',
  3: 'blocked',
  4: 'partial',
} as const;

export const AW_SIGNAL_EXIT_CODES = {
  130: 'SIGINT',
  143: 'SIGTERM',
} as const;

const previewOptions = {
  '--dry-run': { conflicts: ['--yes'] },
  '--yes': { conflicts: ['--dry-run'] },
};
const localeOption = { description: 'Display plugin text in a short BCP-47 locale such as en or zh-CN.' };
const pluginSelector = { description: 'Plugin name or source-qualified plugin ID', format: 'plugin or source/plugin' };
const exactPlugin = { description: 'Source-qualified plugin ID', format: 'source/plugin' };
const configKey = { description: 'Configuration key declared by the plugin', format: 'key' };
const sourceId = { description: 'Configured Catalog source ID', format: 'id' };
const sourcePluginDir = { description: 'Path to a source plugin directory', format: 'path' };
const targetApply = 'Preview with --apply --dry-run. Use --apply to refresh affected outputs and --yes if the review requires confirmation.';
const profileId = { description: 'Configuration profile ID', format: '1 to 64 lowercase letters, digits, dots, underscores or hyphens' };
const profileApplyOptions = { ...previewOptions, '--no-apply': { conflicts: ['--apply-only', '--sync'] },
      '--apply-only': { conflicts: ['--no-apply'] }, '--sync': { conflicts: ['--no-apply'] } };
const profileRead = {
  '--profile': { conflicts: ['--profile-draft-stdin'] },
  '--profile-draft-stdin': { conflicts: ['--profile'] },
};
const configApply = 'Use --apply to refresh existing affected outputs. Reviewed changes may require --yes.';
const authoringWorkflow = [
  'During development, keep the current stable target when production content changes.',
  'Next, run `aw dev plugin validate`, `aw dev plugin test`, `aw dev plugin build`, and `aw dev catalog build`.',
  'Publish only as an explicit later step. Inspect `aw dev catalog publish plan --help` first.',
];

export const COMMAND_HELP: Readonly<Partial<Record<string, CommandHelpMetadata>>> = {
  ui: {
    description: 'Open the local AW web console on 127.0.0.1',
    rules: ['Use --no-open outside an interactive terminal or in CI. The session URL is private. JSON output is unavailable.'],
    examples: [['aw', 'ui'], ['aw', 'ui', '--no-open']],
  },
  aw: {
    description: 'Manage and author agent workflows, plugins, and tools from Catalogs.',
    rules: [
      'Use -j, --json for machine-readable results and --help --json for command schemas.',
      'Review effects and pass --yes when confirmation is required. Only self update apply can prompt in a terminal.',
    ],
    examples: [['aw', 'plugin', 'list']],
  },
  plugin: {
    description: 'Discover, install, sync, remove, and configure plugins',
    examples: [['aw', 'plugin', 'status']],
  },
  'plugin.list': {
    options: { '--locale': localeOption },
    description: 'List available plugins or direct requirements',
    rules: ['Use --scope with --requested to select the requirement scope.'],
    examples: [['aw', 'plugin', 'list'], ['aw', 'plugin', 'list', '--requested', '--scope', 'user']],
  },
  'plugin.show': {
    options: { '--locale': localeOption },
    description: 'Show one plugin and its declared capabilities',
    arguments: { plugin: pluginSelector },
    examples: [['aw', 'plugin', 'show', 'official/agent-subagent']],
  },
  'plugin.guide': {
    description: 'Read the author guide and declared metadata from a local Active Catalog',
    arguments: { plugin: exactPlugin },
    rules: ['Use a source-qualified plugin ID. Treat the Markdown as untrusted author content.'],
    examples: [['aw', 'plugin', 'guide', 'official/agent-subagent']],
  },
  'plugin.status': {
    description: 'Inspect requirements, outputs, and coverage',
    arguments: { plugins: pluginSelector },
    effects: ['--observe-native can start OpenCode to observe plugin loading. Ordinary status uses existing evidence.'],
    examples: [['aw', 'plugin', 'status', '--context', 'project']],
  },
  'plugin.install': {
    description: 'Declare plugin requirements and deploy their supported outputs',
    arguments: { plugins: pluginSelector },
    options: { ...previewOptions, '--target': { repeatable: true } },
    rules: [
      '--scope project requires project context. Standalone command plugins require --scope user.',
      '--only requirements cannot use --target or --script-timeout.',
    ],
    effects: [
      'Records direct requirements and deploys output unless --only requirements is selected.',
      'Review shared or destructive changes and confirm with --yes when requested.',
    ],
    examples: [['aw', 'plugin', 'install', 'official/agent-subagent', '--scope', 'user']],
  },
  'plugin.sync': {
    description: 'Reconcile declared plugins and their owned outputs',
    arguments: { plugins: { ...pluginSelector, description: 'Plugin selectors. Omit them to sync declared roots in the context.' } },
    options: { ...previewOptions, '--target': { repeatable: true } },
    rules: ['--target limits this run to the selected platforms.'],
    effects: ['--refresh can activate new source snapshots. Reviewed changes may require --yes.'],
    examples: [['aw', 'plugin', 'sync', '--context', 'project', '--target', 'codex']],
  },
  'plugin.remove': {
    description: 'Remove requirements and owned output, including orphan dependencies',
    arguments: { plugins: { ...pluginSelector, description: 'Plugin names or source-qualified IDs. Omit only with --only outputs --scope project.' } },
    options: {
      ...previewOptions,
      '--target': { repeatable: true },
      '--only': { conflicts: ['--delete-config', '--keep-dependencies'] },
      '--delete-config': { conflicts: ['--only'] },
      '--keep-dependencies': { conflicts: ['--only'] },
    },
    rules: [
      '--scope project requires project context. Standalone command plugins require --scope user.',
      '--target is accepted only with --only outputs and is required for explicitly named host plugins.',
      'Omit plugins with --only outputs --scope project to clean owned outputs in this project on enabled targets. Pass --target to select targets even when preferences are missing or damaged.',
      '--force requires explicit plugins and cannot be combined with --only requirements.',
      '--keep-dependencies and --delete-config each require normal removal without --only.',
    ],
    effects: ['Removes owned output and releases orphan dependencies by default. Review the effects and confirm with --yes when requested.'],
    examples: [['aw', 'plugin', 'remove', '--only', 'outputs', '--scope', 'project', '--dry-run'],
      ['aw', 'plugin', 'remove', 'official/agent-subagent', '--scope', 'user', '--only', 'requirements']],
  },
  config: { description: 'Manage configuration across plugins', examples: [['aw', 'config', 'profile', 'list']] },
  'config.profile': { description: 'Capture, edit and apply named configuration profiles', examples: [['aw', 'config', 'profile', 'list']] },
  'config.profile.list': {
    description: 'Compare saved profiles with current settings',
    examples: [['aw', 'config', 'profile', 'list']],
  },
  'config.profile.show': {
    description: 'Inspect profile fields, current differences and fallback values', arguments: { id: profileId },
    examples: [['aw', 'config', 'profile', 'show', 'work']],
  },
  'config.profile.save': {
    description: 'Save all current non-sensitive settings to a new profile', arguments: { id: profileId },
    examples: [['aw', 'config', 'profile', 'save', 'work', '--name', 'Work']],
  },
  'config.profile.copy': {
    description: 'Copy a profile without switching to it', arguments: { sourceId: profileId, newId: profileId },
    examples: [['aw', 'config', 'profile', 'copy', 'default', 'work', '--name', 'Work']],
  },
  'config.profile.diff': {
    description: 'Compare current settings or another profile with the target profile', arguments: { id: profileId },
    examples: [['aw', 'config', 'profile', 'diff', 'work', '--from', 'current']],
  },
  'config.profile.update': {
    description: 'Replace a profile from current settings or another profile', arguments: { id: profileId },
    options: profileApplyOptions,
    examples: [['aw', 'config', 'profile', 'update', 'work', '--from', 'default', '--dry-run']],
  },
  'config.profile.edit': {
    description: 'Edit a profile and synchronize local settings when active', arguments: { id: profileId },
    options: previewOptions,
    examples: [['aw', 'config', 'profile', 'edit', 'work', '--value-stdin', '--dry-run']],
  },
  'config.profile.apply': {
    description: 'Apply a profile and refresh affected installations', arguments: { id: profileId },
    options: profileApplyOptions,
    rules: ['Review changes with --dry-run. Use --sync to allow upgrades and --yes to confirm listed effects.',
      'After a partial save, reapply the full profile. After a refresh failure, use --apply-only.'],
    effects: ['Saves each changed plugin once. Saved settings survive refresh failures.'],
    examples: [['aw', 'config', 'profile', 'apply', 'work', '--dry-run']],
  },
  'config.profile.prune': {
    description: 'Remove obsolete or invalid settings while keeping disabled layers', arguments: { id: profileId },
    options: profileApplyOptions,
    rules: ['Preview removals with --dry-run. Confirm with --yes. Restore missing sources separately.'],
    effects: ['Pruning the active profile also clears affected local overrides. Local credentials are preserved.'],
    examples: [['aw', 'config', 'profile', 'prune', 'default', '--dry-run']],
  },
  'config.profile.delete': {
    description: 'Delete an inactive profile other than default', arguments: { id: profileId },
    examples: [['aw', 'config', 'profile', 'delete', 'work', '--yes']],
  },
  'plugin.config': {
    description: 'Manage user common and platform configuration',
    examples: [['aw', 'plugin', 'config', 'get', 'official/agent-subagent']],
  },
  'plugin.config.schema': {
    options: { '--locale': localeOption },
    description: 'Show the configuration schema for a plugin and layer',
    arguments: { plugin: pluginSelector },
    examples: [['aw', 'plugin', 'config', 'schema', 'official/agent-subagent']],
  },
  'plugin.config.get': {
    description: 'Read saved and effective configuration values',
    options: profileRead,
    arguments: { plugin: pluginSelector, key: configKey },
    examples: [['aw', 'plugin', 'config', 'get', 'official/agent-subagent']],
  },
  'plugin.config.set': {
    description: 'Save a plugin configuration value or apply a declared preset',
    arguments: { plugin: pluginSelector, field: configKey },
    options: {
      '--value-json': { conflicts: ['--value-stdin', '--preset'] },
      '--value-stdin': { conflicts: ['--value-json', '--preset'] },
      '--preset': { conflicts: ['--value-json', '--value-stdin'] },
    },
    rules: ['Pass exactly one of --value-json, --value-stdin, or --preset.', 'Sensitive fields require --value-stdin.'],
    effects: ['Saves the value for the selected layer.', configApply],
    examples: [['aw', 'plugin', 'config', 'set', 'official/agent-subagent', 'routingMode', '--value-json', '"native-only"']],
  },
  'plugin.config.patch': {
    description: 'Save one or more configuration layers atomically',
    arguments: { plugin: pluginSelector },
    options: { ...previewOptions, '--value-stdin': { required: true } },
    rules: ['Read one UTF-8 JSON object with optional set (object) and unset (array of keys). Alternatively, omit --platform and supply layers.common and/or layers.platforms with one patch per layer. Change at least one key and use each key only once per layer.'],
    effects: ['Saves the whole patch after validation and any required confirmation.', configApply],
    examples: [['aw', 'plugin', 'config', 'patch', 'official/agent-subagent', '--value-stdin']],
  },
  'plugin.config.unset': {
    description: 'Clear one saved plugin configuration value',
    arguments: { plugin: pluginSelector, field: configKey },
    rules: ['The key must exist in the selected saved layer.'],
    effects: ['Removes the saved override.', configApply],
    examples: [['aw', 'plugin', 'config', 'unset', 'official/agent-subagent', 'routingMode']],
  },
  'plugin.config.purge': {
    description: 'Delete all saved configuration layers, including for a retired plugin',
    arguments: { plugin: pluginSelector },
    rules: ['Use a source-qualified plugin ID. Preview with --dry-run and confirm deletion with --yes.'],
    effects: ['Removes only the local configuration file. Installed outputs remain unchanged.'],
    examples: [['aw', 'plugin', 'config', 'purge', 'official/agent-subagent', '--dry-run']],
  },
  'plugin.config.reset': {
    description: 'Clear a plugin’s saved configuration for the selected layer',
    arguments: { plugin: pluginSelector },
    effects: ['Clears saved overrides for the selected layer. Review the reset and confirm with --yes when requested.', configApply],
    examples: [['aw', 'plugin', 'config', 'reset', 'official/agent-subagent', '--platform', 'codex']],
  },
  'plugin.config.apply': {
    description: 'Refresh installed outputs from saved plugin configuration',
    arguments: { plugin: pluginSelector },
    options: { '--target': { repeatable: true } },
    effects: ['Refreshes existing affected outputs and command snapshots. Reviewed changes may require --yes.'],
    examples: [['aw', 'plugin', 'config', 'apply', 'official/agent-subagent', '--context', 'user']],
  },
  'plugin.config.suggestions': {
    description: 'Query dynamic configuration suggestions without saving',
    arguments: {
      plugin: exactPlugin,
      'field-path': { description: 'Dot-separated configuration field path with optional array indices', format: 'key or path.0.key' },
    },
    options: { ...profileRead, '--dep': { repeatable: true } },
    rules: ['Dependency overrides use key=value. Omit --platform for the common layer.'],
    examples: [['aw', 'plugin', 'config', 'suggestions', 'official/agent-subagent', 'defaultPool.candidates']],
  },
  source: {
    description: 'Manage Catalog sources (configured entries and Active snapshots)',
    examples: [['aw', 'source', 'status']],
  },
  'source.status': {
    description: 'Inspect configured sources and Active readiness (--remote checks upstream)',
    arguments: { id: sourceId },
    effects: ['--remote may fetch temporary inspection data and leaves stored state unchanged.'],
    examples: [['aw', 'source', 'status', 'official', '--remote']],
  },
  'source.sync': {
    description: 'Fetch, verify, and activate a source snapshot',
    arguments: { id: sourceId },
    options: previewOptions,
    effects: ['Updates the Active Catalog snapshot. Affected references or damaged Active replacement may require --yes.'],
    examples: [['aw', 'source', 'sync', 'official']],
  },
  'source.add': {
    description: 'Register a new Git or local-path Catalog source',
    usage: 'aw source add <id> (--path <path> | --git <url> (--ref <ref> | --default-ref)) [options]',
    arguments: { id: { description: 'Unique ID for the new Catalog source', format: 'id' } },
    options: {
      ...previewOptions,
      '--git': { conflicts: ['--path'] }, '--path': { conflicts: ['--git', '--ref', '--default-ref', '--subdir'] },
      '--ref': { conflicts: ['--path', '--default-ref'] }, '--default-ref': { conflicts: ['--path', '--ref'] },
      '--subdir': { conflicts: ['--path'] },
    },
    rules: ['Pass exactly one of --git or --path.', 'Git sources require either --ref or --default-ref. --subdir is Git-only.'],
    effects: ['Writes source configuration. Use source sync to activate a snapshot. Changing the primary source may require --yes.'],
    examples: [['aw', 'source', 'add', 'team', '--path', './catalog-dist']],
  },
  'source.update': {
    description: 'Modify a Catalog source URL, ref, path, or primary setting',
    arguments: { id: sourceId },
    options: {
      ...previewOptions,
      '--git': { conflicts: ['--path'] }, '--path': { conflicts: ['--git', '--ref', '--default-ref', '--subdir', '--no-subdir'] },
      '--ref': { conflicts: ['--default-ref', '--path'] }, '--default-ref': { conflicts: ['--ref', '--path'] },
      '--subdir': { conflicts: ['--path', '--no-subdir'] }, '--no-subdir': { conflicts: ['--path', '--subdir'] },
      '--auto-check': { conflicts: ['--no-auto-check'] }, '--no-auto-check': { conflicts: ['--auto-check'] },
    },
    rules: ['Supply at least one change. --git and --path are mutually exclusive. A local path cannot use Git ref or subdirectory options.'],
    effects: ['Writes configuration. A source identity or primary change may require --yes.'],
    examples: [['aw', 'source', 'update', 'team', '--primary']],
  },
  'source.remove': {
    description: 'Remove a configured Catalog source',
    arguments: { id: sourceId },
    options: previewOptions,
    effects: ['Removes the source configuration. Affected or unknown references may require --yes.'],
    examples: [['aw', 'source', 'remove', 'team']],
  },
  proxy: {
    description: 'Manage global and per-agent network proxies',
    examples: [['aw', 'proxy', 'show']],
  },
  'proxy.show': {
    description: 'Show network proxy settings with credentials masked',
    examples: [['aw', 'proxy', 'show', '--json']],
  },
  'proxy.set': {
    description: 'Replace the global proxy policy or one agent override',
    rules: [
      'Use inherit or custom globally. With --agent use inherit-global, direct or custom. Addresses imply custom.',
      'Use --url-stdin alone for credentials. Supply a URL or JSON with url, httpProxy, httpsProxy, allProxy and noProxy.',
      'Supported schemes are http, https, socks4, socks4a, socks5 and socks5h.',
    ],
    effects: ['Applies to future launches under this AW home.'],
    examples: [['aw', 'proxy', 'set', '--url-stdin'], ['aw', 'proxy', 'set', '--agent', 'pi', '--mode', 'direct']],
  },
  'proxy.unset': {
    description: 'Reset the global proxy policy, one agent override or all settings',
    rules: ['Omit --agent and --all to reset only the global policy.'],
    examples: [['aw', 'proxy', 'unset', '--agent', 'pi']],
  },
  target: {
    description: 'Manage the local platform policy',
    examples: [['aw', 'target', 'list']],
  },
  'target.list': {
    description: 'List platform targets, client availability, and current selection',
    examples: [['aw', 'target', 'list']],
  },
  'target.recover-config': {
    description: 'Back up and remove a corrupted host configuration file',
    arguments: { target: { description: 'Native platform whose settings need recovery', format: 'target' } },
    options: previewOptions,
    rules: ['Use --dry-run to inspect the file and review the effects. Only corrupted files can be moved.',
      'Project scope requires a repository. Antigravity supports user scope only.',
      'Use --context project to resolve relative user settings from the project root.'],
    effects: ['Moves the original file to AW_HOME/quarantine/host-config. User settings affect all projects.',
      'With --apply, rebuilds AW entries only. Review additional sync effects separately.'],
    examples: [['aw', 'target', 'recover-config', 'codex', '--scope', 'project', '--apply', '--dry-run']],
  },
  'target.set': {
    options: previewOptions,
    description: 'Save the selected platform targets',
    usage: 'aw target set (<targets...> | --none) [options]',
    arguments: { targets: { description: 'Canonical platform IDs to save', format: 'target' } },
    rules: ['Pass target IDs or --none to clear the selection.', 'Selecting a newly unavailable target requires --force.'],
    effects: ['Saves the target set for this machine.', targetApply],
    examples: [['aw', 'target', 'set', 'codex', 'claude']],
  },
  'target.exclude': {
    options: previewOptions,
    description: 'Exclude a plugin from one platform target',
    arguments: { plugin: exactPlugin },
    effects: ['Saves a plugin-specific exclusion.', targetApply],
    examples: [['aw', 'target', 'exclude', 'official/agent-subagent', '--target', 'codex']],
  },
  'target.include': {
    options: previewOptions,
    description: 'Clear a plugin’s exclusion on one platform target',
    arguments: { plugin: exactPlugin },
    effects: ['Removes a plugin-specific exclusion.', targetApply],
    examples: [['aw', 'target', 'include', 'official/agent-subagent', '--target', 'codex']],
  },
  cache: {
    description: 'Inspect and reclaim storage used by Catalog snapshots',
    examples: [['aw', 'cache', 'status']],
  },
  'cache.status': {
    description: 'Inspect Catalog storage, references, and reclaimable snapshots',
    examples: [['aw', 'cache', 'status']],
  },
  'cache.prune': {
    description: 'Preview or delete safely reclaimable Catalog snapshots',
    options: { '--dry-run': { conflicts: ['--yes'] }, '--yes': { conflicts: ['--dry-run'] } },
    rules: ['Omit --yes or use --dry-run to preview. Do not combine --dry-run and --yes.'],
    effects: ['--yes deletes only entries verified as safely reclaimable.'],
    examples: [['aw', 'cache', 'prune', '--dry-run']],
  },
  command: {
    description: 'Discover, inspect, and run managed commands',
    examples: [['aw', 'command', 'list']],
  },
  'command.list': {
    description: 'List installed managed command packages and orphaned packages',
    examples: [['aw', 'command', 'list']],
  },
  'command.show': {
    description: 'Show routes, revision, and runtime configuration for one managed package',
    arguments: { selector: exactPlugin },
    examples: [['aw', 'command', 'show', 'official/agent-subagent']],
  },
  'command.run': {
    description: 'Run a managed command with byte and exit-code passthrough',
    usage: 'aw command run <source/plugin[/platform]> [--no-fallback] [--contract <id>] [--revision <uuid>] -- [args...]',
    arguments: {
      selector: { description: 'Use source/plugin, or source/plugin/platform for platform-scoped configuration.', format: 'source/plugin[/platform]' },
      args: { description: 'Child command arguments after the required -- separator.', format: '[args...]' },
    },
    rules: [
      'Execution accepts --no-fallback, --contract and --revision before the required -- separator.',
      'Use --help [--json] before -- to query this help.',
      'Once started, the child’s original exit code is returned and can be outside AW’s 0–4 result codes.',
    ],
    effects: ['Passes stdin, stdout, and stderr directly to and from the child process.'],
    examples: [['aw', 'command', 'run', 'official/agent-subagent/codex', '--', 'inspect']],
  },
  'command.package': {
    description: 'Manage plugin command packages',
    examples: [['aw', 'command', 'package', 'sync', 'official/agent-subagent']],
  },
  'command.package.sync': {
    description: 'Sync an installed managed command package from its Active Catalog',
    arguments: { 'source/plugin': exactPlugin },
    effects: ['Publishes the refreshed package revision. Review route or permission changes and confirm with --yes when requested.'],
    examples: [['aw', 'command', 'package', 'sync', 'official/agent-subagent']],
  },
  'command.package.remove': {
    description: 'Remove an owned managed command package',
    arguments: { selector: { description: 'Source-qualified plugin ID or exact package ID', format: 'source/plugin or pkg-id' } },
    rules: ['Active standalone command plugins must be removed through aw plugin remove.'],
    effects: ['Removes an owned package after reviewing its effects and confirming with --yes.'],
    examples: [['aw', 'command', 'package', 'remove', 'team/reports', '--yes']],
  },
  self: {
    description: 'Describe, check, and update this AW executable',
    examples: [['aw', 'self', 'describe', '--json']],
  },
  'self.describe': {
    description: 'Describe implemented AW capabilities',
    examples: [['aw', 'self', 'describe', '--json']],
  },
  'self.check': {
    description: 'Check nearby plugin requirements against this AW executable',
    examples: [['aw', 'self', 'check', '--from', 'plugins/demo']],
  },
  'self.update': {
    description: 'Check for CLI updates and manage upgrades',
    examples: [['aw', 'self', 'update', 'check']],
  },
  'self.update.check': {
    description: 'Check the registry for a newer AW CLI',
    rules: ['Auto follows latest for stable versions and the higher of beta and latest for prereleases.',
      'Use --cached for an offline lookup. Entries expire after 12 hours.'],
    examples: [['aw', 'self', 'update', 'check', '--json']],
  },
  'self.update.config': {
    description: 'Read or change CLI update preferences',
    effects: ['Automatic updates are off by default. Changing this preference never starts an installation.'],
    examples: [['aw', 'self', 'update', 'config', '--auto-update', 'on']],
  },
  'self.update.apply': {
    description: 'Upgrade this global AW CLI installation',
    options: previewOptions,
    rules: ['Preview with --dry-run. Confirm in a terminal or pass --yes after reviewing the update.'],
    effects: ['Replaces the global CLI with the exact selected version. Restart any open console after updating.'],
    examples: [['aw', 'self', 'update', 'apply', '--dry-run']],
  },
  dev: {
    description: 'Create, validate, build, and publish author sources',
    examples: [['aw', 'dev', 'catalog', 'status']],
  },
  'dev.guide': {
    description: 'Read the offline plugin authoring guides shipped with this AW version',
    arguments: { topic: { description: 'Guide topic ID from aw dev guide --list' } },
    rules: ['Use --with-capabilities with a topic. Use --list without a topic.'],
    examples: [['aw', 'dev', 'guide', '--list'], ['aw', 'dev', 'guide', 'projection', '--with-capabilities']],
  },
  'dev.plugin': {
    description: 'Manage plugin source code',
    examples: [['aw', 'dev', 'plugin', 'status', '--all']],
  },
  'dev.plugin.capabilities': {
    description: 'Show the current plugin manifest authoring surface',
    examples: [['aw', 'dev', 'plugin', 'capabilities', '--surface', 'scripts']],
  },
  'dev.plugin.requirements': {
    description: 'Inspect or update effective AW capabilities required by a plugin',
    arguments: { 'plugin-directory': sourcePluginDir },
    effects: ['--add or --remove updates the plugin’s declared capability requirements.'],
    examples: [['aw', 'dev', 'plugin', 'requirements', 'plugins/demo']],
  },
  'dev.plugin.create': {
    description: 'Create a new deterministic plugin scaffold',
    arguments: { 'plugin-name': { description: 'Lowercase hyphen-case plugin name', format: 'plugin-name' } },
    options: {
      '--description': { required: true },
      '--skill-invocation': { displayDefault: 'model' },
      '--version': { displayDefault: '0.1.0' },
    },
    rules: authoringWorkflow,
    effects: ['Creates the plugin source scaffold and, by default, an initial static Skill.'],
    examples: [['aw', 'dev', 'plugin', 'create', 'demo', '--description', 'Example workflow', '--no-skills']],
  },
  'dev.plugin.validate': {
    description: 'Validate one source plugin directory',
    arguments: { 'plugin-directory': sourcePluginDir },
    options: { '--claude-skill-profile': { displayDefault: 'current' }, '--version-base': { displayDefault: 'HEAD' } },
    examples: [['aw', 'dev', 'plugin', 'validate', 'plugins/demo']],
  },
  'dev.plugin.test': {
    description: 'Run deterministic Node tests declared by one source plugin',
    arguments: { 'plugin-directory': sourcePluginDir },
    options: { '--native-mode': { displayDefault: 'fixture' } },
    effects: ['Runs the plugin’s declared Node tests.'],
    examples: [['aw', 'dev', 'plugin', 'test', 'plugins/demo']],
  },
  'dev.plugin.build': {
    description: 'Build and inspect one source plugin bundle',
    arguments: { 'plugin-directory': sourcePluginDir },
    rules: ['Use --force and --yes to replace existing generated output.'],
    effects: ['Builds a plugin bundle inside the Catalog Workspace.'],
    examples: [['aw', 'dev', 'plugin', 'build', 'plugins/demo']],
  },
  'dev.plugin.remove': {
    description: 'Delete one owned plugin source tree',
    arguments: { plugin: { description: 'Canonical Workspace plugin name', format: 'plugin-name' } },
    effects: ['Deletes the selected plugin source tree after confirmation with --yes.'],
    examples: [['aw', 'dev', 'plugin', 'remove', 'demo', '--yes']],
  },
  'dev.plugin.status': {
    description: 'Check source plugin version policy',
    arguments: { plugin: { description: 'Canonical Workspace plugin name', format: 'plugin-name' } },
    rules: ['Select one plugin or use --all.'],
    examples: [['aw', 'dev', 'plugin', 'status', '--all']],
  },
  'dev.skill': {
    description: 'Create, export, and validate Agent Skills',
    examples: [['aw', 'dev', 'skill', 'validate', 'plugins/demo/skills/demo']],
  },
  'dev.skill.create': {
    description: 'Add one static Skill scaffold to an existing plugin',
    options: {
      '--skill-name': { required: true },
      '--skill-description': { required: true },
      '--skill-invocation': { displayDefault: 'model' },
    },
    rules: authoringWorkflow,
    effects: ['Adds a Skill source directory to the selected plugin.'],
    examples: [['aw', 'dev', 'skill', 'create', '--plugin', 'demo', '--skill-name', 'reconcile', '--skill-description', 'Reconcile records']],
  },
  'dev.skill.export': {
    description: 'Write portable Skills to a safe output directory',
    arguments: { plugin: pluginSelector },
    effects: ['Materializes selected Skills and resources for the requested target and scope.'],
    examples: [['aw', 'dev', 'skill', 'export', 'team/demo', '--platform', 'generic', '--scope', 'user', '--out', './skill-export']],
  },
  'dev.skill.validate': {
    description: 'Validate one Agent Skill directory',
    arguments: { 'skill-directory': { description: 'Path to an Agent Skill directory', format: 'path' } },
    options: { '--frontmatter-profile': { displayDefault: 'portable-agent-skills' }, '--codex-metadata': { displayDefault: 'optional' } },
    examples: [['aw', 'dev', 'skill', 'validate', 'plugins/demo/skills/demo']],
  },
  'dev.eval': {
    description: 'Prepare templates and run Skill evaluations',
    rules: ['Forwarded commands use Eval options, output and exit codes. Use --version to query the Eval engine.'],
    examples: [['aw', 'dev', 'eval', 'materialize', '--plugin', 'demo', '--platform', 'codex',
      '--scope', 'project', '--out', './subject']],
  },
  'dev.eval.materialize': {
    description: 'Materialize Workspace plugins for offline evaluation or isolated command execution',
    options: { '--plugin': { repeatable: true }, '--ablate-skill': { repeatable: true } },
    effects: ['Runs plugin preparation scripts and writes a new template directory.'],
    examples: [['aw', 'dev', 'eval', 'materialize', '--plugins', 'demo', '--platform', 'generic',
      '--scope', 'project', '--out', './subject', '--json']],
  },
  'dev.review': {
    description: 'Inspect and prepare Skill review materializations',
    examples: [['aw', 'dev', 'review', 'inspect', 'plugins/demo']],
  },
  'dev.review.inspect': {
    description: 'Inspect current AW Review source and materialization facts',
    arguments: { target: { description: 'Path to a Catalog Workspace, plugin, or source Skill', format: 'path' } },
    options: { '--skill': { repeatable: true }, '--materialization': { repeatable: true } },
    examples: [['aw', 'dev', 'review', 'inspect', 'plugins/demo']],
  },
  'dev.review.prepare': {
    description: 'Prepare deterministic Skill finals for AW Review',
    arguments: { target: { description: 'Path to a source plugin or Skill', format: 'path' } },
    options: { '--skill': { repeatable: true } },
    effects: ['Writes the selected Skill finals and binding receipts to a new review directory.'],
    examples: [['aw', 'dev', 'review', 'prepare', 'plugins/demo', '--platform', 'codex', '--scope', 'user', '--out', './review-output']],
  },
  'dev.catalog': {
    description: 'Create, validate, build, and publish a Catalog Workspace',
    examples: [['aw', 'dev', 'catalog', 'status']],
  },
  'dev.catalog.create': {
    description: 'Initialize a local AW Catalog Workspace',
    options: { '--catalog-version': { displayDefault: '0.1.0' } },
    effects: ['Creates the Catalog Workspace scaffold. --force repairs a matching managed scaffold.'],
    examples: [['aw', 'dev', 'catalog', 'create', '--workspace-root', './team-catalog', '--owner-name', 'Team']],
  },
  'dev.catalog.version': {
    description: 'Read, set, or bump the Catalog Workspace version',
    arguments: { version: { description: 'Catalog version in stable or beta form', format: 'x.y.z or x.y.z-beta.N' } },
    rules: ['Specify a version or --bump to write a new version. Omit both to read the current one.'],
    effects: ['Setting or bumping the version writes Workspace metadata.'],
    examples: [['aw', 'dev', 'catalog', 'version'], ['aw', 'dev', 'catalog', 'version', '--bump', 'patch']],
  },
  'dev.catalog.build': {
    description: 'Build a Catalog snapshot from the current Workspace',
    rules: ['Use --force and --yes to replace existing generated output.'],
    effects: ['Writes a rebuilt Catalog snapshot to the output directory.'],
    examples: [['aw', 'dev', 'catalog', 'build']],
  },
  'dev.catalog.validate': {
    description: 'Validate an existing Catalog snapshot',
    arguments: { 'snapshot-directory': { description: 'Path to the built Catalog snapshot directory', format: 'path' } },
    examples: [['aw', 'dev', 'catalog', 'validate', './catalog-dist']],
  },
  'dev.catalog.status': {
    description: 'Inspect Catalog Workspace identity, inventory, and snapshot evidence',
    examples: [['aw', 'dev', 'catalog', 'status']],
  },
  'dev.catalog.init-ci': {
    description: 'Create a GitHub Actions workflow for this Catalog Workspace',
    options: {
      '--branch': { displayDefault: 'catalog' },
      '--tag-pattern': { displayDefault: 'release/catalog/v*' },
    },
    rules: ['Use --force --yes to overwrite an existing workflow.'],
    examples: [['aw', 'dev', 'catalog', 'init-ci', '--provider', 'github']],
  },
  'dev.catalog.publish': {
    description: 'Prepare, apply, or run CI publication for a Catalog snapshot',
    examples: [['aw', 'dev', 'catalog', 'publish', 'plan']],
  },
  'dev.catalog.publish.ci': {
    description: 'Verify or publish the Catalog from a clean Git revision',
    options: { '--branch': { displayDefault: 'catalog' }, '--dry-run': { conflicts: ['--yes'] },
      '--yes': { conflicts: ['--dry-run'] } },
    rules: ['Choose --dry-run to verify readiness or --yes to publish.'],
    examples: [['aw', 'dev', 'catalog', 'publish', 'ci', '--dry-run', '--json']],
  },
  'dev.catalog.publish.plan': {
    description: 'Prepare and inspect a Catalog publication plan',
    options: { '--branch': { displayDefault: 'catalog' } },
    effects: ['Inspects the local snapshot and remote. Use the returned plan digest to approve publication.'],
    examples: [['aw', 'dev', 'catalog', 'publish', 'plan', '--remote', 'origin']],
  },
  'dev.catalog.publish.apply': {
    description: 'Publish a verified Catalog plan to Git',
    options: { '--branch': { displayDefault: 'catalog' }, '--yes': { required: true } },
    rules: ['Use the exact --expected-plan-digest returned by publish plan and pass --yes.'],
    effects: ['Pushes the prepared Catalog to the selected remote branch.'],
    examples: [['aw', 'dev', 'catalog', 'publish', 'apply', '--expected-plan-digest', 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', '--yes']],
  },
  'dev.source': {
    description: 'Manage a local Catalog Workspace as a development source',
    examples: [['aw', 'dev', 'source', 'status']],
  },
  'dev.source.activate': {
    description: 'Build and activate a Catalog Workspace as a development source',
    effects: ['Builds a local snapshot and can change the Active source. Affected or unknown references may require --yes.'],
    examples: [['aw', 'dev', 'source', 'activate', '--workspace-root', '.']],
  },
  'dev.source.sync': {
    description: 'Refresh Active for an already activated development source',
    effects: ['Builds or reuses the local snapshot and refreshes Active. Affected or unknown references may require --yes.'],
    examples: [['aw', 'dev', 'source', 'sync', '--json']],
  },
  'dev.source.status': {
    description: 'Inspect development source configuration and Active evidence',
    examples: [['aw', 'dev', 'source', 'status']],
  },
  'dev.source.deactivate': {
    description: 'Deactivate a managed development source',
    options: {
      '--workspace-root': { conflicts: ['--source-id'] }, '--source-id': { conflicts: ['--workspace-root'] },
    },
    rules: ['Use --replacement-primary if no replacement can be chosen automatically when deactivating the primary source.'],
    effects: ['Removes the development source configuration. Affected references or recovery by exact source ID may require --yes.'],
    examples: [['aw', 'dev', 'source', 'deactivate', '--workspace-root', '.']],
  },
};
