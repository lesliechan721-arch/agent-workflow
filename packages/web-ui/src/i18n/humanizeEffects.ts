import type { ConfirmationEffect, Diagnostic, UiLocale } from '../types.ts';
import { MESSAGES, TARGET_DISPLAY_NAMES, getMessages } from './messages.ts';

function copy(zhTitle: string, zhDescription: string, enTitle: string, enDescription: string) {
  return {
    'zh-CN': { title: zhTitle, description: zhDescription },
    en: { title: enTitle, description: enDescription },
  };
}

const backupZh = 'AW 会将原文件完整移至 $AW_HOME 备份，只自动重建 AW 管理的插件条目。自定义设置、手工权限规则和 Pi 默认信任策略仅保留在备份中，需自行恢复。';
const backupEn = 'AW moves the entire file to a backup in $AW_HOME and rebuilds only AW plugin entries. Restore custom settings, manual permission rules and the Pi default trust policy manually from the backup.';

const effects = {
  updateCli: copy('升级 CLI', '升级后需重启控制台。', 'Update CLI', 'Restart the console after updating.'),
  recoverHostConfig: copy('重置当前项目的 Agent 配置', backupZh, 'Reset Agent settings for the current project', backupEn),
  recoverGlobalHostConfig: copy('重置全局配置将影响整台机器上使用此 Agent 的项目', backupZh,
    'Resetting global settings affects this Agent across the entire machine', backupEn),
  writePluginConfig: copy('写入插件设置', '保存后的设置将在下次生效时使用。', 'Save plugin settings', 'The new settings will be used the next time they are applied.'),
  refreshTarget: copy('刷新 Agent 文件', '根据当前设置重新生成所选 Agent 的插件安装文件。', 'Refresh Agent files', 'Regenerate plugin files for the selected Agent using the current settings.'),
  changeHostPermissions: copy('更改 Agent 命令权限', 'Agent 可运行的命令将改变，请核对授权范围。', 'Change Agent permissions', 'Review which commands the Agent will be allowed to run.'),
  trustHostProject: copy(
    '信任当前项目',
    '确认后，AW 将在 Pi 的 trust.json 中把当前项目文件夹标记为可信。Pi 将能加载其中的设置、插件包、技能、MCP 服务器和扩展。请核对项目内容后再继续。',
    'Trust current project',
    'AW will mark the current project folder as trusted in Pi’s trust.json. Pi can then load settings, packages, skills, MCP servers, and extensions from this folder. Review the project before continuing.',
  ),
  changeRelatedProjectPermissions: copy('调整关联项目的权限', '其他项目中的命令授权也会改变。', 'Change related project permissions', 'Command permissions in other projects will also change.'),
  hostPermissionAdditionalImpact: copy('命令权限影响扩大', '同一规则可能匹配其他命令，请核对授权。', 'Wider permission changes', 'Review the rule because it may also match other commands.'),
  hostPermissionRestored: copy('恢复原有权限', '恢复之前由 AW 管理的命令规则。', 'Restore permissions', 'Restore the previous command rules managed by AW.'),
  retainInactiveCommandRestriction: copy('保留命令限制', '命令暂不可用，原有的限制仍然有效。', 'Keep command restrictions', 'Restrictions remain in place while the command is unavailable.'),
  invocationPolicyNotApplied: copy('调用限制无法生效', '此 Agent 不支持所要求的调用限制，请检查后再继续。', 'Invocation restrictions unavailable', 'Check the requested restrictions because this Agent cannot enforce them.'),
  changeCrossScopeProvider: copy('调整全局依赖', '当前操作还会更改其他项目可能使用的全局依赖。', 'Change a global dependency', 'Other projects may use the affected dependency.'),
  removeSharedOutput: copy('移除共享插件文件', '使用这些文件的其他项目也会受到影响。', 'Remove shared plugin files', 'This also affects other projects using these files.'),
  removeOwnedOutput: copy('清理插件安装文件', '移除或替换由 AW 管理的插件文件或注册项。', 'Clean plugin files', 'Remove or replace files or registrations managed by AW.'),
  replaceSharedOutput: copy('替换共享文件', '其他使用这些文件的项目也会受到影响。', 'Replace shared files', 'This also affects other projects using these files.'),
  removeCommandPackage: copy('移除共享命令包', '依赖此命令包的入口将停止工作。', 'Remove a shared command package', 'Commands provided by this package will stop working.'),
  changeCommandRoutes: copy('调整共享命令入口', '相同的命令可能改由其他插件处理或不再可用。', 'Change shared command routing', 'Commands may use a different plugin or become unavailable.'),
  changeCommandRuntimeConfig: copy('更新命令运行设置', '后续运行共享命令时会使用新的设置。', 'Change command settings', 'Future runs of shared commands will use the new settings.'),
  changeNativeTools: copy('更改本机工具', '插件调用的本机工具或版本将改变。', 'Change local tools', 'Plugins may use different local tools or versions.'),
  changeSource: copy('更改插件源', '插件来源或可用版本将改变，请核对受影响的插件。', 'Change a plugin source', 'Check which plugins depend on the changed source or version.'),
  reviewCommandPackage: copy('更新共享命令包', '请核对共享命令的版本、入口和运行设置。', 'Update shared commands', 'Review the package version, commands and settings.'),
  deletePluginConfig: copy('删除插件设置', '选定的本机设置将被永久清除。', 'Delete plugin settings', 'Selected local settings will be permanently deleted.'),
  configPurge: copy('清理残留配置', '此插件保留的本机设置和密钥将永久删除。', 'Delete retained settings', 'Retained settings and access keys for this plugin will be permanently deleted.'),
  replaceConfigProfile: copy('替换方案设置', '请核对目标方案和差异，确认后原设置将被替换。', 'Replace profile settings', 'Check the target profile and changes before replacing its settings.'),
  deleteConfigProfile: copy('删除配置方案', '删除此方案，保留当前生效的设置。', 'Delete a config profile', 'Delete the profile and keep the current settings.'),
  upgradePlugin: copy('升级插件', '按启用的插件源版本更新已安装文件。', 'Upgrade plugin', 'Update installed files to the version in the enabled source.'),
  upgradeCommandPackage: copy('升级共享命令包', '依赖它的项目将一起使用新版本。', 'Upgrade shared command package', 'Dependent projects will also use the new version.'),
  deletePluginSource: copy('删除插件源码', '所选源码将永久删除，请先备份。', 'Delete plugin source files', 'Back up the source files before deleting them.'),
  publishRemote: copy('发布到远端', '其他使用者将能获取新版插件源。', 'Publish remotely', 'Other users will be able to fetch this version.'),
  overwriteCiWorkflow: copy('替换发布工作流', '请先保存工作流中的自定义修改。', 'Replace publishing workflow', 'Back up local workflow changes first.'),
  unknown: copy('还有其他变更', '请在技术详情中核对具体影响再继续。', 'Additional changes', 'Check technical details before proceeding.'),
};

const cliDiagnostics = {
  cliRestartRequired: copy('需重启控制台', MESSAGES['zh-CN'].cliRestartRequired, 'Restart required', MESSAGES.en.cliRestartRequired),
  cliUpgradeInProgress: copy('CLI 正在升级', MESSAGES['zh-CN'].cliUpgradeInProgress, 'CLI update in progress', MESSAGES.en.cliUpgradeInProgress),
  cliUpdateRegistryUnavailable: copy('无法连接软件包服务', MESSAGES['zh-CN'].cliCheckFailed, 'Package registry unavailable', MESSAGES.en.cliCheckFailed),
  cliUpdateRegistryTimeout: copy('检查超时', '检查 CLI 更新超时，请检查网络后重试。', 'Check timed out', 'The CLI update check timed out. Check the connection and retry.'),
  cliUpdateRegistryInvalid: copy('无法读取版本信息', '请核对软件包服务地址、代理和发布标签后重试。', 'Version information unavailable', 'Check the package registry, proxy and release tags, then try again.'),
  cliUpdateConfigInvalid: copy('无法读写升级偏好', '请核对 cli-update-config.json 的内容、权限和版本。', 'Update preferences unavailable', 'Check the contents, permissions and version of cli-update-config.json.'),
  devWorkspaceNotUpgradable: copy('本地源码', '请在源码仓库拉取最新代码并运行 pnpm build 重新构建。', 'Source checkout', 'Pull the latest source and run pnpm build in the repository.'),
  cliUpdateEphemeral: copy('临时运行', '无法覆盖 npx、dlx 或 bunx 临时安装。可在终端运行下方命令进行全局安装。', 'Temporary install', 'Temporary npx, dlx or bunx installs cannot be replaced. Run the command below for a global install.'),
  cliUpdateUnknownInstaller: copy('安装方式未知', '无法识别安装方式，请核对原安装工具后手动升级。', 'Unknown installer', 'Identify the original package manager before updating manually.'),
  cliUpdatePackageManagerMissing: copy('找不到包管理器', '请恢复原包管理器并确认终端可用，然后重试。', 'Package manager missing', 'Restore the original package manager, check it works in your terminal and retry.'),
  cliUpdateNotWritable: copy('无法写入', '全局安装文件夹不可写，请核对写入权限后重试。', 'Cannot write to installation', 'Check write access to the global installation folder and retry.'),
  cliUpdatePrefixMismatch: copy('安装位置不匹配', '包管理器的全局安装位置与当前 CLI 不符，请核对安装位置后手动升级。', 'Install location mismatch', 'The global install folder differs from this CLI location. Check the location before updating manually.'),
  cliUpdateTargetChanged: copy('目标版本已变化', '请重新检查 CLI 版本后再升级。', 'Update target changed', 'Check the CLI version again before updating.'),
  cliUpdateInstallFailed: copy('无法启动包管理器', '请核对包管理器的执行权限后再试。', 'Cannot start package manager', 'Check package manager permissions and try again.'),
  cliUpdateUnverified: copy('CLI 升级结果未确认', MESSAGES['zh-CN'].cliVerifyHint, 'CLI update unconfirmed', MESSAGES.en.cliVerifyHint),
  autoUpdateDisabled: copy('自动升级已关闭', '请手动升级，或开启自动升级供下次启动时使用。', 'Automatic updates disabled', 'Update manually or enable automatic updates for the next launch.'),
};

const diagnostics = {
  ...cliDiagnostics,
  hostConfigInvalid: copy('Agent 配置文件损坏', '请在外部修复后刷新，或备份并重置恢复。', 'Damaged Agent settings file', 'Repair it in an editor and refresh, or back up and reset.'),
  hostConfigNotCorrupted: copy('配置文件已有效', '文件已保留，请刷新后核对状态。', 'Settings file is valid', 'The file was left intact. Refresh to check its status.'),
  hostConfigPathMismatch: copy('配置路径已改变', '请核对当前项目和文件路径后刷新。', 'Settings path changed', 'Check the current project and file path, then refresh.'),
  hostConfigQuarantineFailed: copy('未能完成备份', '请先保全原文件，再检查可用空间与写入权限。', 'Backup incomplete', 'Secure the original file and check disk space and write permissions.'),
  hostConfigRecoveryFailed: copy('未能恢复配置', '请核对 Agent 配置和 AW 备份文件夹后刷新。', 'Could not recover settings', 'Check the Agent settings and AW backup folder, then refresh.'),
  hostConfigSyncFailed: copy('同步未完成', '请先核对插件状态，再继续同步。', 'Sync incomplete', 'Check plugin status before continuing the sync.'),
  operationReviewStale: copy('配置已变更', '请核对当前文件及已有备份后再同步。', 'Settings changed', 'Compare the current file with any backup before syncing.'),
  stateInventoryFailed: copy('无法核对安装状态', '请检查安装文件夹和读取权限后刷新。', 'Could not check installations', 'Check the installation folder and read permissions, then refresh.'),
  nativeStateUnreadable: copy('无法读取 Agent 状态', '请检查 Agent 安装记录和读取权限后刷新。', 'Cannot read Agent state', 'Check the Agent installation records and read permissions, then refresh.'),
  nativeConfigurationUnreadable: copy('无法读取 Agent 配置', '请检查配置文件的路径、大小和读取权限后刷新。', 'Cannot read Agent settings', 'Check the file path, size and read permissions, then refresh.'),
  nativeObservationFailed: copy('无法核对 Agent 状态', '请确认 Agent 可正常启动后刷新。', 'Could not verify Agent state', 'Check that the Agent starts correctly, then refresh.'),
  grokConfigurationUnconfirmed: copy('Grok 配置未确认', '请在 Grok 中核对项目授权和设置后刷新。', 'Grok settings unconfirmed', 'Check project permissions and settings in Grok, then refresh.'),
  piConfigurationUnconfirmed: copy('Pi 配置未确认', '请在 Pi 中核对信任策略和设置后刷新。', 'Pi settings unconfirmed', 'Check trust and settings in Pi, then refresh.'),
  profileDefaultProtected: copy('默认方案不可删除', '可以复制默认方案，再编辑副本。', 'The default profile is protected', 'Make a copy to customize it.'),
  profileActiveProtected: copy('当前方案正在使用', '请先切换到其他方案再删除。', 'Profile in use', 'Switch to another profile before deleting this one.'),
  profileAutoSyncSkipped: copy('本机配置已保存，方案未同步', '请修复方案后，用当前生效配置更新它。', 'Local settings saved, profile unchanged', 'Repair the profile and update it from current settings.'),
  profileVersionUnsupported: copy('此方案文件版本不受支持', '请备份文件，再升级工具或恢复兼容版本。', 'Unsupported profile version', 'Upgrade the tool or restore a compatible backup.'),
  profileLegacyUnsupported: copy('旧版方案无法直接使用', '请备份旧文件，再从当前配置新建方案。', 'Older profile format', 'Back up the old file and create a profile from current settings.'),
  profileWriteFailed: copy('方案未能保存', '请检查方案文件的写入权限，再重新执行本次操作。', 'Could not save the profile', 'Check profile file permissions and repeat the operation.'),
  profileStateInvalid: copy('无法确认当前方案', '请检查方案状态文件或从备份恢复，再刷新。', 'Cannot identify the current profile', 'Check the profile state file or restore a backup, then refresh.'),
  profileOperationFailed: copy('方案操作失败', '请检查文件权限与插件源后重试。', 'Profile operation failed', 'Check file permissions and plugin sources, then retry.'),
  configStoreInvalid: copy('无法读取已保存的设置', '请检查本地设置文件，必要时清除受影响范围的设置。', 'Cannot read saved settings', 'Check the settings file or clear the affected settings.'),
  configSchemaUnavailable: copy('无法读取配置字段', '请检查插件源和插件版本，刷新后重试。', 'Settings unavailable', 'Check the source and plugin version, then refresh.'),
  configInvalid: copy('设置无效', '请核对标出的字段后重新保存。', 'Invalid settings', 'Review the highlighted fields and save again.'),
  deploymentPreferencesInvalid: copy('无法读取 Agent 偏好', '请在 Agent 页核对选择并重新保存。', 'Cannot read Agent preferences', 'Check your selection in Agents and save again.'),
  catalogSourceUnavailable: copy('插件源暂不可用', '请检查网络或本地路径，再同步插件源。', 'Plugin source unavailable', 'Check the connection or folder and sync the source again.'),
  pluginManifestUnavailable: copy('无法读取插件信息', '请同步插件源后刷新。', 'Plugin information unavailable', 'Sync the source and refresh.'),
  pluginIntentStateInvalid: copy('插件安装记录异常', '请检查本地安装记录后刷新。', 'Installation records unavailable', 'Check the local installation records and refresh.'),
  targetsNotConfigured: copy('尚未启用 Agent', '请先在 Agent 页选择一个可用的 Agent。', 'No Agents enabled', 'Enable an Agent on the Agents page.'),
  portableOutputConflict: copy('安装位置已有其他文件', '请检查插件详情中的安装位置，备份并移走冲突文件后再同步。', 'Files already exist at the installation location', 'Check the path in plugin details, back up the conflicting files and move them before syncing again.'),
  dependencyApplyFailed: copy('依赖的插件未能生效', '请先处理依赖插件的问题，然后重新同步。', 'A required plugin could not be applied', 'Resolve the issue with the required plugin, then sync again.'),
  commandPackageApplyFailed: copy('共享命令包未能生效', '请检查插件源和安装位置，再同步共享命令包。', 'Shared command package could not be applied', 'Check the plugin source and installation location before syncing the package again.'),
  operationIncomplete: copy('操作未完成', '请刷新核对已安装的插件状态，再处理剩余项目。', 'Operation incomplete', 'Refresh to check installed plugins before continuing with the remaining items.'),
  targetFailed: copy('Agent 交付失败', '检查 Agent 是否可用，再重试失败项。', 'Agent delivery failed', 'Check the Agent and retry failed items.'),
  piProjectTrustDenied: copy(
    'Pi 已拒绝信任当前项目',
    '你此前在 Pi 中拒绝了此项目或禁用了默认信任。如需安装，请在 Pi 中运行 /trust 改判后重试。',
    'Pi project trust denied',
    'Pi is configured not to trust this project. Run /trust in Pi if you choose to trust it, then retry.',
  ),
  piProjectTrustRequired: copy(
    '需要确认项目信任',
    'Pi 尚未信任当前项目。执行同步并在弹窗中确认信任，或在 Pi 中运行 /trust。',
    'Project trust required',
    'Pi has not trusted this project yet. Sync to review and confirm trust, or run /trust in Pi.',
  ),
  configApplyVersionMismatch: copy('版本不匹配', '请先升级插件，再重试生效。', 'Version mismatch', 'Upgrade the plugin and retry applying settings.'),
  configApplyBlocked: copy('配置暂时无法生效', '请检查插件安装状态后重试。', 'Cannot apply settings', 'Check plugin installation status and try again.'),
  confirmationRequired: copy('需要确认变更', '请重新检查并核对影响。', 'Confirmation required', 'Check again and review the changes.'),
  writeInProgress: copy('正在写入', '请稍候再试。', 'Write in progress', 'Wait for the current operation to finish and try again.'),
  invalidRequest: copy('输入无效', '请检查填写的内容后重试。', 'Invalid input', 'Review your entries and try again.'),
  sessionShuttingDown: copy('服务正在退出', '请重新启动本地控制台。', 'Console shutting down', 'Restart the local console.'),
  unknown: copy('需要核对操作详情', '展开技术详情查看原因，处理后刷新重试。', 'Review operation details', 'Check technical details, resolve the issue and refresh.'),
};

function lookup(table: Record<string, ReturnType<typeof copy>>, code: string, locale: UiLocale) {
  return (Object.hasOwn(table, code) ? table[code] : table.unknown)[locale];
}

export function cliDiagnostic(code: string, locale: UiLocale, fallback: string): string {
  return Object.hasOwn(cliDiagnostics, code) || code === 'writeInProgress' || code === 'sessionShuttingDown'
    ? lookup(diagnostics, code, locale).description : fallback;
}

const effectAliases: Record<string, keyof typeof effects> = {
  updateCommandRuntimeConfig: 'changeCommandRuntimeConfig',
  commandRuntimeConfig: 'changeCommandRuntimeConfig',
  writeConfig: 'writePluginConfig',
};

export function humanizeEffect(effect: ConfirmationEffect, locale: UiLocale, names?: ReadonlyMap<string, string>) {
  const code = effect.code === 'recoverHostConfig' && effect.impact === 'user-wide'
    ? 'recoverGlobalHostConfig' : effect.code === 'removeOwnedOutput' && effect.impact === 'shared'
      ? 'removeSharedOutput' : effectAliases[effect.code] ?? effect.code;
  const text = lookup(effects, code, locale);
  const { versionChange, subject } = effect;
  const target = Object.entries(TARGET_DISPLAY_NAMES).find(([key]) => key === subject?.target)?.[1][locale];
  const m = getMessages(locale);
  const context = [
    subject?.pluginId ? names?.get(subject.pluginId) ?? subject.pluginId : subject?.sourceId, target, subject?.field,
    subject?.scope === 'user' ? m.scopeUser : subject?.scope === 'project' ? m.scopeProject : null,
    [versionChange?.from, versionChange?.to].filter(Boolean).join(' → '),
    effect.affectedLocalConsumers?.map(id => names?.get(id) ?? id).join(', '),
  ].filter(Boolean).join(' · ');
  return { ...text, context };
}

export function humanizeDiagnostic({ code, detail }: Pick<Diagnostic, 'code' | 'detail'>, locale: UiLocale) {
  const aliases: Record<string, keyof typeof diagnostics> = {
    dependencyInstallFailed: 'dependencyApplyFailed', userProviderNotSatisfied: 'dependencyApplyFailed',
    targetApplyFailed: 'targetFailed', sourceRefreshFailed: 'catalogSourceUnavailable',
    platformMutationFailed: 'targetFailed', targetWriteFailed: 'targetFailed',
    preferencesStateInvalid: 'deploymentPreferencesInvalid', deploymentPreferencesUnavailable: 'deploymentPreferencesInvalid',
    sourceActiveUnavailable: 'catalogSourceUnavailable', sourceUnavailable: 'catalogSourceUnavailable',
    sourceContentMismatch: 'configApplyVersionMismatch', nativeToolSyncRequired: 'configApplyVersionMismatch',
    statusUnavailable: 'pluginIntentStateInvalid', localTargetsRequired: 'targetsNotConfigured',
    noTargetsEnabled: 'targetsNotConfigured', stale: 'confirmationRequired', invalidArguments: 'invalidRequest',
    configApplyRequiresExistingOutput: 'configApplyBlocked', targetUnavailable: 'targetFailed',
  };
  const text = lookup(diagnostics, aliases[code] ?? code, locale);
  if (!detail) return text;
  const m = getMessages(locale);
  const { path, line, column, reasonCode } = detail;
  const reason = code !== 'hostConfigInvalid' ? undefined : new Map([
    ['hostConfigSyntaxInvalid', m.syntaxInvalid], ['hostConfigDuplicateKey', m.duplicateKey],
    ['hostConfigSchemaInvalid', m.schemaInvalid], ['hostConfigEncodingInvalid', m.encodingInvalid],
  ]).get(reasonCode);
  const location = line && Number.isSafeInteger(line) && line > 0
    ? m.errorLine.replace('{line}', String(line)) + (column && Number.isSafeInteger(column) && column > 0
      ? m.errorColumn.replace('{column}', String(column)) : '') : undefined;
  return { title: text.title, description: [path, location, reason, text.description].filter(Boolean).join(' · ') };
}

export function isAdditionalRisk(effect: ConfirmationEffect, disclosed: readonly string[] = []): boolean {
  if (effect.impact === 'unknown') return true;
  if (disclosed.includes(effect.code)) return false;
  return effect.impact !== 'selected-scope' || effect.code !== 'removeOwnedOutput';
}
