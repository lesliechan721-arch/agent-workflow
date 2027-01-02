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
    '确认后，AW 将在对应 Agent 的信任设置中把当前项目文件夹标记为可信，以便加载其中的项目插件与设置。请核对项目内容后再继续。',
    'Trust current project',
    'AW will mark the current project folder as trusted in the Agent’s trust settings so it can load project plugins and settings. Review the project before continuing.',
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
  pruneConfigProfile: copy('清理配置方案中的失效项', '仅移除预览列出的失效项，保留其他设置和已停用 Agent 的设置。',
    'Clean up a config profile', 'Remove only the invalid entries listed in the preview. Keep other settings, including those for disabled Agents.'),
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
  cliRestartInProgress: copy('控制台正在重启', MESSAGES['zh-CN'].cliRestartInProgress, 'Console restarting', MESSAGES.en.cliRestartInProgress),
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
  grokConfigurationUnconfirmed: copy(
    'Grok 配置未确认',
    '请在 Grok 中核对当前位置的设置和权限后刷新。',
    'Grok settings unconfirmed',
    'Check Grok settings and permissions for this location, then refresh.',
  ),
  grokProjectAuthorizationUnconfirmed: copy(
    '未能确认 Grok 项目信任状态',
    '无法确认 Grok 是否已信任当前项目。请在 Grok 中核对当前项目的信任状态后刷新。',
    'Could not confirm Grok project trust',
    'Could not confirm whether Grok trusts the current project. Check project trust in Grok, then refresh.',
  ),
  configurationActivationConflict: copy(
    '插件启用状态配置冲突',
    'Agent 配置文件同时将此插件列入启用与停用列表。请清理配置文件中的冲突项后重试。',
    'Plugin activation conflict in Agent settings',
    'The Agent settings file lists this plugin as both enabled and disabled. Remove the conflicting entry from the file and retry.',
  ),
  nativeActivationDisabled: copy(
    '插件已在 Agent 中停用',
    '此插件在 Agent 配置中处于停用状态，请重新同步以恢复启用。',
    'Plugin disabled in Agent settings',
    'This plugin is disabled in the Agent settings. Sync again to re-enable it.',
  ),
  nativeCompatibilitySourcePresent: copy(
    '检测到同名兼容来源',
    'Agent 中同时存在独立于 AW 的同名兼容插件来源；AW 不会覆盖或删除该来源。',
    'Same-name compatibility source detected',
    'An independent compatibility plugin source with the same name exists in this Agent. AW will not overwrite or remove it.',
  ),
  nativeCompatibilityOverlap: copy(
    '检测到同名插件来源重叠',
    'Agent 中有多个同名插件来源同时可见，请按需核对实际生效版本。',
    'Overlapping plugin sources detected',
    'Multiple plugin sources with the same name are visible in this Agent. Review which version takes effect if needed.',
  ),
  sourceMissing: copy(
    '未配置此插件源',
    '本机未配置此插件所需的插件源。请先添加或恢复对应插件源，再重新操作。',
    'Plugin source not configured',
    'The plugin source required by this plugin is not configured locally. Add or restore the source before trying again.',
  ),
  deploymentDependencyFailed: copy(
    '前置交付步骤失败',
    '同一插件的前置交付步骤失败，其余步骤已跳过。请先处理失败项后重试。',
    'Earlier delivery step failed',
    'An earlier delivery step for this plugin failed, so the remaining steps were skipped. Resolve the failed step and retry.',
  ),
  dependencyStillRequired: copy(
    '仍有插件依赖此插件',
    '其他已安装插件仍依赖此插件。请先移除依赖方，再卸载此插件。',
    'Still required by other plugins',
    'Other installed plugins still depend on this plugin. Remove those plugins first before uninstalling it.',
  ),
  operationInterrupted: copy(
    '操作已中止',
    '本次操作在完成前被中止。请刷新核对当前状态后重试。',
    'Operation interrupted',
    'This operation was interrupted before finishing. Refresh to check the current state and retry.',
  ),
  processCleanupUnconfirmed: copy(
    '后台进程清理未确认',
    '未能确认相关后台子进程已全部退出。请核对是否仍有残留进程后再重试。',
    'Background process cleanup unconfirmed',
    'Could not confirm that all related background processes exited. Check for remaining processes before retrying.',
  ),
  permissionRelatedProjectUpdateIncomplete: copy(
    '关联项目权限更新未完成',
    '部分关联项目的 Agent 命令权限未能完整更新。请核对相关项目后重新同步。',
    'Related project permission update incomplete',
    'Agent command permissions could not be fully updated in some related projects. Review those projects and sync again.',
  ),
  commandPluginUserScopeOnly: copy(
    '命令插件仅支持全局安装',
    '共享命令插件只能安装在全局位置，无法安装到当前项目。',
    'Command plugins are global only',
    'Shared command plugins can only be installed globally, not in the current project.',
  ),
  nativeToolAuthorizationRequired: copy(
    '需要确认外部工具授权',
    '此操作需要确认外部工具授权后才能继续。请重新检查并核对授权说明。',
    'External tool authorization required',
    'Confirm authorization for the external tool before continuing. Check again and review the authorization details.',
  ),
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
  invocationPolicyNotApplied: copy(
    '部分命令权限未自动生效',
    '部分所请求的命令权限动作未能自动应用，已跳过对应规则；如有其他状态提示请一并核对。',
    'Command permissions not applied automatically',
    'Some requested command permission actions could not be applied automatically and were skipped. Check any accompanying status details if present.',
  ),
  skillInvocationPolicyNotGuaranteed: copy(
    '部分技能调用控制不受支持',
    '此 Agent 不支持该技能声明的部分调用或可见性控制；技能本身已交付，无需修复。',
    'Some skill invocation controls unavailable',
    'This Agent does not support some invocation or visibility controls declared by the skill. The skill itself is delivered; no repair is needed.',
  ),
  hostPermissionAdditionalImpact: copy(
    '命令权限匹配范围提醒',
    '已配置的命令权限规则可能同时匹配相近命令，请按需在 Agent 设置中核对。',
    'Command permission matching note',
    'A configured command permission rule may also match related commands. Review the Agent settings if needed.',
  ),
  piAgentConsumerUnavailable: copy(
    'Pi 角色执行扩展状态提示',
    'Pi 角色文件已安装，但当前未能确认可用的角色执行扩展；请检查 Pi 扩展及插件包访问设置后重载。',
    'Pi role extension status notice',
    'Pi role files are installed, but no active role extension could be confirmed. Check Pi extension and package access settings, then reload Pi.',
  ),
  opencodeNativeObservationRequired: copy(
    'OpenCode 加载状态未单独探测',
    '本地文件交付已核对；如需检查 OpenCode 进程内的加载结果，可在终端使用 --observe-native。',
    'OpenCode runtime load not probed',
    'Local file delivery is verified. Use --observe-native in the CLI if you want to probe live loading inside OpenCode.',
  ),
  configInventoryUnavailable: copy(
    '未能读取残留配置清单',
    '部分本机插件配置文件夹未能核对，请检查读取权限后刷新。',
    'Could not check retained settings',
    'Some local plugin settings folders could not be read. Check read permissions and refresh.',
  ),
  permissionOwnershipDegraded: copy(
    '无法核验命令权限归属',
    '未能确认 Agent 命令权限规则的归属或路径，已保留现有规则；请检查 Agent 设置后重新同步。',
    'Could not verify command permission ownership',
    'Could not confirm the ownership or path of Agent command permission rules; existing rules were kept. Check the Agent settings and sync again.',
  ),
  permissionConfigurationConflict: copy(
    '命令权限配置发生冲突',
    'Agent 权限文件无法安全更新或在检查后已变化，请核对文件后重试。',
    'Command permission settings conflict',
    'The Agent permission file could not be updated safely or changed after review. Check the file and retry.',
  ),
  permissionOwnershipWriteFailed: copy(
    '命令权限归属记录未保存',
    'Agent 权限文件已更新，但归属记录保存失败；请检查文件权限后重新同步。',
    'Could not save permission ownership record',
    'The Agent permission file changed, but its ownership record could not be saved. Check file permissions and sync again.',
  ),
  permissionRelatedProjectUpdated: copy(
    '已更新关联项目的命令权限',
    '已同步更新关联项目中的 Agent 命令权限规则，详情见下方变更明细。',
    'Updated related project command permissions',
    'Updated Agent command permission rules in the related project. See the changes listed below.',
  ),
  deploymentOwnershipConflict: copy(
    '安装位置存在归属冲突',
    '该 Agent 的安装位置已有非 AW 管理的插件或登记，请先在对应 Agent 中核对并处理后再同步。',
    'Ownership conflict at installation location',
    'This Agent already has a plugin or registration at the same location not managed by AW. Review and resolve it in the Agent before syncing.',
  ),
  supplementOwnershipConflict: copy(
    '补充文件存在归属冲突',
    '目标文件缺少匹配的 AW 归属标记，未自动覆盖；请先备份并核对后再同步。',
    'Ownership conflict in supplement file',
    'The target file lacks a matching AW ownership marker and was not overwritten. Back it up and review before syncing.',
  ),
  grokProjectAuthorizationDenied: copy(
    'Grok 已拒绝授权当前项目',
    '请在 Grok 中核对并允许当前项目的授权后再同步。',
    'Grok denied project authorization',
    'Review and allow this project in Grok before syncing again.',
  ),
  codexProjectTrustDenied: copy(
    'Codex 已拒绝信任当前项目',
    '你此前在 Codex 中将当前项目标记为不受信任，AW 不会擅自覆盖该决定。如需安装，请在 Codex 中重新信任当前项目后再同步。',
    'Codex denied project trust',
    'This project is marked untrusted in Codex, and AW will not override that decision. Trust the project in Codex first, then sync again.',
  ),
  nativeTrustRequired: copy(
    '需要确认宿主信任',
    '目标 Agent 尚未信任当前位置或插件，请通过同步确认自动授信，或在对应 Agent 中核对信任设置后重试。',
    'Agent trust required',
    'The target Agent has not trusted this location or plugin yet. Sync to confirm trust, or review trust settings in the Agent and retry.',
  ),
  nativeRegistrationMissing: copy(
    'Agent 插件登记缺失',
    '未在目标 Agent 的安装清单中检测到此插件登记，请重新同步以恢复登记。',
    'Agent plugin registration missing',
    'This plugin is not registered in the target Agent’s installation list. Sync again to restore its registration.',
  ),
  deploymentPostcheckFailed: copy(
    '交付后核验未通过',
    '插件写入后未能通过目标 Agent 的状态复核，请检查 Agent 状态和详情后重试。',
    'Post-delivery check failed',
    'The target Agent did not pass verification after writing the plugin. Check the Agent state and details, then retry.',
  ),
  platformComponentsUnmet: copy(
    '目标组件未就绪',
    '此插件所需的目标组件或环境条件尚未满足，请检查对应 Agent 的支持组件后重试。',
    'Required Agent components unavailable',
    'Components or environment requirements needed by this plugin are not met. Check the target Agent setup and retry.',
  ),
  nativeIdentityUnconfirmed: copy(
    '未能确认 Agent 插件身份',
    '无法确认目标 Agent 中已登记插件的来源身份，为避免误改未自动覆盖；请核对后重试。',
    'Agent plugin identity unconfirmed',
    'Could not confirm the source identity of the plugin registered in this Agent, so it was not overwritten. Review and retry.',
  ),
  nativeObservationUnknown: copy(
    'Agent 实时状态未知',
    '未能从目标 Agent 读取可靠的实时安装状态，请确认客户端可正常响应后刷新核对。',
    'Agent live state unknown',
    'Could not read a reliable live installation state from the target Agent. Confirm the client responds normally and refresh.',
  ),
  clientInstallEntryUnavailable: copy(
    '找不到 Agent 客户端入口',
    '未检测到可用的 Agent 客户端可执行文件或配置入口，请检查安装和环境变量后刷新。',
    'Agent client entry unavailable',
    'No usable executable or settings entry was found for this Agent. Check the client installation and PATH, then refresh.',
  ),
  exclusiveOwnerEvidenceInvalid: copy(
    '独占归属证据无效',
    '目标位置的 AW 归属记录缺失或与现有文件不符，为保护外部文件未自动覆盖；请核对后处理。',
    'Ownership record invalid',
    'The AW ownership record for this location is missing or does not match existing files, so nothing was overwritten. Review before continuing.',
  ),
  operationPlanStale: copy(
    '操作前状态已变化',
    '检查后目标文件或 Agent 状态发生了变化，为避免覆盖外部改动已中止本次写入；请重新检查。',
    'State changed before applying',
    'Target files or Agent state changed after checking, so this write was stopped to avoid overwriting external changes. Check again.',
  ),
  nativeActivationBlocked: copy(
    'Agent 阻止了插件启用',
    '该 Agent 阻止了当前插件的启用，请在对应 Agent 中核对策略后再同步。',
    'Agent blocked plugin activation',
    'This Agent blocked activation for this plugin. Check the Agent policy before syncing again.',
  ),
  deliveryStateUnconfirmed: copy(
    '未能完整核对交付状态',
    '未能确认部分已安装组件、激活状态或依赖片段；请检查 Agent 状态后刷新或重新同步。',
    'Could not fully verify delivery state',
    'Some installed components, activation records, or dependency fragments could not be verified. Check the Agent state, then refresh or sync again.',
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

const trustHostProjectByTarget: Record<string, ReturnType<typeof copy>> = {
  pi: copy(
    '信任当前项目',
    '确认后，AW 将在 Pi 的 trust.json 中把当前项目文件夹标记为可信。Pi 将能加载其中的设置、插件包、技能、MCP 服务器和扩展。请核对项目内容后再继续。',
    'Trust current project',
    'AW will mark the current project folder as trusted in Pi’s trust.json. Pi can then load settings, packages, skills, MCP servers, and extensions from this folder. Review the project before continuing.',
  ),
  codex: copy(
    '信任当前项目',
    '确认后，AW 将在 Codex 的 config.toml 中把当前项目文件夹标记为可信，以便 Codex 加载项目设置与插件。请核对项目内容后再继续。',
    'Trust current project',
    'AW will mark the current project folder as trusted in Codex’s config.toml so Codex can load project settings and plugins. Review the project before continuing.',
  ),
  copilot: copy(
    '信任当前项目',
    '确认后，AW 将在 GitHub Copilot 的 config.json 信任列表中加入当前项目文件夹，以便加载项目插件。请核对项目内容后再继续。',
    'Trust current project',
    'AW will add the current project folder to trusted folders in GitHub Copilot’s config.json so it can load project plugins. Review the project before continuing.',
  ),
  grok: copy(
    '信任当前项目',
    '确认后，AW 将在 Grok 的 trusted_folders.toml 中把当前项目文件夹标记为可信，以便 Grok 加载项目插件与命令权限。请核对项目内容后再继续。',
    'Trust current project',
    'AW will mark the current project folder as trusted in Grok’s trusted_folders.toml so Grok can load project plugins and command permissions. Review the project before continuing.',
  ),
};

export function humanizeEffect(effect: ConfirmationEffect, locale: UiLocale, names?: ReadonlyMap<string, string>) {
  const code = effect.code === 'recoverHostConfig' && effect.impact === 'user-wide'
    ? 'recoverGlobalHostConfig' : effect.code === 'removeOwnedOutput' && effect.impact === 'shared'
      ? 'removeSharedOutput' : effectAliases[effect.code] ?? effect.code;
  const { versionChange, subject } = effect;
  const text = code === 'trustHostProject' && subject?.target && Object.hasOwn(trustHostProjectByTarget, subject.target)
    ? trustHostProjectByTarget[subject.target]![locale]
    : lookup(effects, code, locale);
  const target = Object.entries(TARGET_DISPLAY_NAMES).find(([key]) => key === subject?.target)?.[1][locale];
  const m = getMessages(locale);
  const context = [
    subject?.pluginId ? names?.get(subject.pluginId) ?? subject.pluginId : subject?.sourceId, target,
    subject?.scope === 'user' ? m.scopeUser : subject?.scope === 'project' ? m.scopeProject : null,
    [versionChange?.from, versionChange?.to].filter(Boolean).join(' → '),
    effect.affectedLocalConsumers?.map(id => names?.get(id) ?? id).join(', '),
  ].filter(Boolean).join(' · ');
  return { ...text, context };
}

const invocationPolicyReasons: Record<string, Record<UiLocale, string>> = {
  'delivery-unavailable': {
    'zh-CN': '此 Agent 暂不支持自动应用部分或全部所请求的命令权限动作，对应动作已跳过；命令可按该 Agent 现有审批机制确认，无需修复插件安装。',
    en: 'This Agent does not support applying some or all requested command permission actions automatically, so those actions were skipped. Commands can follow this Agent’s existing approval flow; no plugin repair is needed.',
  },
  'command-route-unreachable': {
    'zh-CN': '未找到对应的共享命令入口，相关命令权限动作已跳过；请核对共享命令包安装与路由状态。',
    en: 'No matching shared command route was available, so the related command permission actions were skipped. Check the shared command package installation and routes.',
  },
  'grok-project-trust-required': {
    'zh-CN': '当前 Grok 项目尚未获得可核验授权，相关命令权限已跳过；请在 Grok 中核对项目授权后再同步。',
    en: 'This Grok project does not have verified trust yet, so these command permissions were skipped. Review project trust in Grok, then sync again.',
  },
  'grok-wrapper-target-not-covered': {
    'zh-CN': 'Grok 保留外层命令的自动放行规则。通过附加参数指定的内部命令由 Grok 单独审核。',
    en: 'Grok keeps the allow rule for the outer command. It reviews any inner command specified by additional arguments separately.',
  },
  'permission-rule-conflict': {
    'zh-CN': '已有命令权限规则与本次请求重叠，部分规则未能完整生效；请核对 Agent 现有权限设置。',
    en: 'Existing command permission rules overlap with this request, so some rules were not fully applied. Review the Agent’s existing permission settings.',
  },
  'antigravity-strict-mode': {
    'zh-CN': 'Antigravity CLI 当前处于严格审批模式，已跳过自动放行规则；命令将按 Agent 审批确认。',
    en: 'Antigravity CLI is in strict review mode, so automatic allow rules were skipped. Commands will prompt according to Agent review.',
  },
  'antigravity-cli-global-only': {
    'zh-CN': 'Antigravity 仅支持在 CLI 全局设置中写入命令权限，当前位置已跳过，无需修复插件安装。',
    en: 'Antigravity only writes command permissions in CLI global settings, so this location was skipped; no plugin repair is needed.',
  },
  'permission-config-path-unconfirmed': {
    'zh-CN': '未能确认 OpenCode 权限配置路径，请设置绝对路径的 OPENCODE_CONFIG_DIR 后重新同步。',
    en: 'Could not confirm the OpenCode permission settings path. Set an absolute OPENCODE_CONFIG_DIR, then sync again.',
  },
  'antigravity-config-path-unconfirmed': {
    'zh-CN': '未能确认 Antigravity CLI 全局设置位置，相关命令权限已跳过。',
    en: 'Could not identify the Antigravity CLI global settings location, so these command permissions were skipped.',
  },
};

const piConsumerReasons: Record<string, ReturnType<typeof copy>> = {
  piAgentConsumerMissing: copy(
    'Pi 缺少角色执行扩展',
    'Pi 角色文件已安装，但未检测到可用的角色扩展（如 pi-subagents）。如需在 Pi 中调用角色，请在 Pi 中启用兼容扩展后重载。',
    'Pi role extension not detected',
    'Pi role files are installed, but no compatible role extension (such as pi-subagents) was detected. Enable a compatible extension in Pi and reload to run roles.',
  ),
  piAgentConsumerDisabled: copy(
    'Pi 角色执行扩展已停用',
    'Pi 角色文件已安装，但检测到的角色扩展处于停用状态；请启用兼容扩展后重载 Pi。',
    'Pi role extension disabled',
    'Pi role files are installed, but the detected role extension is disabled. Enable a compatible extension and reload Pi.',
  ),
  piAgentPackageAccessDenied: copy(
    'Pi 扩展禁止访问此插件包',
    'Pi 角色文件已安装，但角色扩展未获准访问此插件包；请在 Pi 扩展设置中核对包访问权限后重载。',
    'Pi extension denied package access',
    'Pi role files are installed, but the role extension is blocked from accessing this package. Review package access in Pi extension settings and reload Pi.',
  ),
  piAgentPackageSourceUnsupported: copy(
    'Pi 扩展版本不支持此插件包来源',
    'Pi 角色文件已安装，但当前 pi-subagents 版本无法读取此包来源；请启用兼容扩展（如 @tintinweb/pi-subagents）后重载 Pi。',
    'Pi extension cannot read this package source',
    'Pi role files are installed, but the detected pi-subagents version cannot read this package source. Enable a compatible extension such as @tintinweb/pi-subagents and reload Pi.',
  ),
  piProjectTrustRequired: copy(
    'Pi 角色扩展等待项目信任',
    'Pi 角色文件已安装，但当前项目尚未在 Pi 中获得信任；请先在 Pi 中确认项目信任后重载。',
    'Pi role extension waiting on project trust',
    'Pi role files are installed, but Pi has not trusted this project yet. Review project trust in Pi and reload.',
  ),
  piConfigurationUnconfirmed: copy(
    '未能读取 Pi 角色扩展设置',
    'Pi 角色文件已安装，但无法读取角色扩展设置，执行可用性未确认；请检查设置后重载 Pi。',
    'Could not read Pi role extension settings',
    'Pi role files are installed, but Agent extension settings could not be read, so execution availability remains unknown. Check the settings and reload Pi.',
  ),
};

const hostPermissionImpactReasons: Record<string, ReturnType<typeof copy>> = {
  'opencode-manual-restriction-preserved': copy(
    '保留已有 OpenCode 手工限制',
    'OpenCode 中已有的手工限制在匹配命令时仍优先生效。',
    'Existing OpenCode restrictions preserved',
    'Existing manual OpenCode restrictions still take precedence when they match a command.',
  ),
  'opencode-additional-rules-unverified': copy(
    '部分 OpenCode 附加规则未核实',
    '未能读取部分附加的 OpenCode 权限规则，这些规则仍可能影响命令审批。',
    'Some additional OpenCode rules unverified',
    'Some additional OpenCode permission rules could not be read. They may affect command approval.',
  ),
  'antigravity-rule-precedence': copy(
    '更严格的 Antigravity 规则优先',
    'Antigravity 中已有的更严格规则在匹配命令时仍优先生效。',
    'Stricter Antigravity rule takes precedence',
    'The existing stricter Antigravity rule still takes precedence for commands it matches.',
  ),
  'antigravity-user-rule-precedence': copy(
    '用户设置的 Antigravity 规则优先',
    '用户设置的 Antigravity 规则在匹配命令时仍优先生效。',
    'Your Antigravity rule takes precedence',
    'Your Antigravity rule still takes precedence for commands it matches.',
  ),
  'grok-additional-rules-unverified': copy(
    '未能读取附加 Grok 权限设置',
    '无法读取附加的 Grok 配置文件，其中已有规则仍可能影响命令审批；请检查文件后刷新。',
    'Could not read additional Grok settings',
    'An additional Grok configuration file could not be read, and its rules may still affect command approval. Check the file and refresh.',
  ),
  'grok-manual-restriction-preserved': copy(
    '保留已有 Grok 权限限制',
    '已保留该授权位置中原有的手工权限限制，实际审批可能仍受其约束。',
    'Existing Grok restrictions preserved',
    'Existing manual permission restrictions in this location were kept and may still apply during approval.',
  ),
};

const diagnosticAliases: Record<string, keyof typeof diagnostics> = {
  dependencyInstallFailed: 'dependencyApplyFailed',
  userProviderNotSatisfied: 'dependencyApplyFailed',
  dependencyNotReady: 'dependencyApplyFailed',
  userSkillProviderNotReady: 'dependencyApplyFailed',
  commandPackageProviderNotSatisfied: 'commandPackageApplyFailed',
  managedCommandRecoveryFailed: 'commandPackageApplyFailed',
  targetApplyFailed: 'targetFailed',
  platformMutationFailed: 'targetFailed',
  targetWriteFailed: 'targetFailed',
  targetUnavailable: 'targetFailed',
  nativeRecoveryFailed: 'targetFailed',
  platformExecutionFailed: 'targetFailed',
  platformProjectionFailed: 'targetFailed',
  platformProjectionEvidenceFailed: 'targetFailed',
  codexNativeRemoveFailed: 'targetFailed',
  nativeRetireFailed: 'targetFailed',
  nativeRetirePartial: 'operationIncomplete',
  operationCancelled: 'operationInterrupted',
  nativeMutationPostcheckFailed: 'deploymentPostcheckFailed',
  nativeInstallContentPostcheckFailed: 'deploymentPostcheckFailed',
  nativeUnregisterPostcheckFailed: 'deploymentPostcheckFailed',
  nativeRetirementPostcheckFailed: 'deploymentPostcheckFailed',
  providerSwitchVerificationFailed: 'deploymentPostcheckFailed',
  providerPostcheckFailed: 'deploymentPostcheckFailed',
  marketplaceRegistrationForeign: 'deploymentOwnershipConflict',
  deploymentOwnershipUnconfirmed: 'deploymentOwnershipConflict',
  deploymentOwnerIdentityMismatch: 'deploymentOwnershipConflict',
  sharedOwnershipConflict: 'deploymentOwnershipConflict',
  foreignOutput: 'deploymentOwnershipConflict',
  projectSkillProviderConflict: 'deploymentOwnershipConflict',
  antigravityProjectPackageConflict: 'deploymentOwnershipConflict',
  crossScopeSkillCollision: 'portableOutputConflict',
  artifactCollision: 'portableOutputConflict',
  supplementOwnershipUnconfirmed: 'supplementOwnershipConflict',
  supplementPhysicalIdentityUnconfirmed: 'supplementOwnershipConflict',
  nativeIdentityMismatch: 'nativeIdentityUnconfirmed',
  nativeManagedRegistration: 'nativeIdentityUnconfirmed',
  deploymentEvidenceMismatch: 'nativeIdentityUnconfirmed',
  packageRetentionEvidenceInvalid: 'nativeIdentityUnconfirmed',
  nativeEntryUnavailable: 'clientInstallEntryUnavailable',
  nativeObservationUnavailable: 'nativeObservationUnknown',
  nativeMarketplaceUnconfirmed: 'nativeObservationUnknown',
  piNativeObservationUnconfirmed: 'nativeObservationUnknown',
  providerUnobserved: 'nativeObservationUnknown',
  preferencesStateInvalid: 'deploymentPreferencesInvalid',
  deploymentPreferencesUnavailable: 'deploymentPreferencesInvalid',
  permissionConfigurationPathUnconfirmed: 'permissionOwnershipDegraded',
  portableComponentsUnmet: 'platformComponentsUnmet',
  portableObservationFailed: 'stateInventoryFailed',
  sourceRefreshFailed: 'catalogSourceUnavailable',
  sourceActiveUnavailable: 'catalogSourceUnavailable',
  sourceUnavailable: 'catalogSourceUnavailable',
  sourceConfigInvalid: 'catalogSourceUnavailable',
  catalogReadFailed: 'catalogSourceUnavailable',
  catalogSnapshotInvalid: 'catalogSourceUnavailable',
  sourceContentMismatch: 'configApplyVersionMismatch',
  nativeToolSyncRequired: 'configApplyVersionMismatch',
  statusUnavailable: 'pluginIntentStateInvalid',
  pluginIntentStateUnavailable: 'pluginIntentStateInvalid',
  pluginIntentRootMissing: 'pluginIntentStateInvalid',
  localTargetsRequired: 'targetsNotConfigured',
  noTargetsEnabled: 'targetsNotConfigured',
  stale: 'confirmationRequired',
  sourceRefreshConfirmationRequired: 'confirmationRequired',
  invalidArguments: 'invalidRequest',
  pluginUnavailable: 'invalidRequest',
  pluginSelectorAmbiguous: 'invalidRequest',
  targetSelectionInvalid: 'invalidRequest',
  selectedTargetUnavailable: 'invalidRequest',
  invalidExactTargets: 'invalidRequest',
  syncSelectorConflict: 'invalidRequest',
  syncPluginNotDesired: 'invalidRequest',
  nativeRouteUnsupported: 'invalidRequest',
  configApplyRequiresExistingOutput: 'configApplyBlocked',
  componentOutputUnconfirmed: 'deliveryStateUnconfirmed',
  dynamicExpectationUnconfirmed: 'deliveryStateUnconfirmed',
  platformExpectationUnconfirmed: 'deliveryStateUnconfirmed',
  nativePackageContentUnconfirmed: 'deliveryStateUnconfirmed',
  nativeRegistrationUnconfirmed: 'deliveryStateUnconfirmed',
  nativeActivationUnconfirmed: 'deliveryStateUnconfirmed',
  codexProjectActivationUnconfirmed: 'deliveryStateUnconfirmed',
  platformPreparationPartial: 'deliveryStateUnconfirmed',
  fragmentProviderUnavailable: 'deliveryStateUnconfirmed',
  nativeActivationEvidenceUnknown: 'deliveryStateUnconfirmed',
  antigravityLegacyPackageUnconfirmed: 'deliveryStateUnconfirmed',
  piProjectRegistrationNotVisible: 'deliveryStateUnconfirmed',
  deploymentLayoutUnconfirmed: 'deliveryStateUnconfirmed',
};

export function humanizeDiagnostic({ code, detail }: Pick<Diagnostic, 'code' | 'detail'>, locale: UiLocale) {
  const baseText = lookup(diagnostics, diagnosticAliases[code] ?? code, locale);
  if (!detail) return baseText;
  const m = getMessages(locale);
  const { path, line, column, reasonCode } = detail;
  const overrideText = reasonCode && code === 'piAgentConsumerUnavailable' && Object.hasOwn(piConsumerReasons, reasonCode)
    ? piConsumerReasons[reasonCode][locale]
    : reasonCode && code === 'hostPermissionAdditionalImpact' && Object.hasOwn(hostPermissionImpactReasons, reasonCode)
      ? hostPermissionImpactReasons[reasonCode][locale] : undefined;
  const text = overrideText ?? baseText;
  const reason = code !== 'hostConfigInvalid' ? undefined : new Map([
    ['hostConfigSyntaxInvalid', m.syntaxInvalid], ['hostConfigDuplicateKey', m.duplicateKey],
    ['hostConfigSchemaInvalid', m.schemaInvalid], ['hostConfigEncodingInvalid', m.encodingInvalid],
  ]).get(reasonCode);
  const policyReason = code === 'invocationPolicyNotApplied' && reasonCode && Object.hasOwn(invocationPolicyReasons, reasonCode)
    ? invocationPolicyReasons[reasonCode][locale] : undefined;
  const location = line && Number.isSafeInteger(line) && line > 0
    ? m.errorLine.replace('{line}', String(line)) + (column && Number.isSafeInteger(column) && column > 0
      ? m.errorColumn.replace('{column}', String(column)) : '') : undefined;
  return { title: text.title, description: [path, location, reason, policyReason ?? text.description].filter(Boolean).join(' · ') };
}

export const HUMANIZE_COPY_TABLES = {
  effects,
  diagnostics,
  cliDiagnostics,
  invocationPolicyReasons,
  piConsumerReasons,
  hostPermissionImpactReasons,
} as const;
