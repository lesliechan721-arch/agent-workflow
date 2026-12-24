import type { ConfirmationEffect, Diagnostic, UiLocale } from '../types.ts';
import { TARGET_DISPLAY_NAMES, getMessages } from './messages.ts';

function copy(zhTitle: string, zhDescription: string, enTitle: string, enDescription: string) {
  return {
    'zh-CN': { title: zhTitle, description: zhDescription },
    en: { title: enTitle, description: enDescription },
  };
}

const effects = {
  writePluginConfig: copy('写入插件设置', '保存后的设置将在下次生效时使用。', 'Save plugin settings', 'The new settings will be used the next time they are applied.'),
  refreshTarget: copy('刷新 Agent 文件', '根据当前设置重新生成所选 Agent 的受管文件。', 'Refresh Agent files', 'Regenerate managed files for the selected Agent using the current settings.'),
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
  removeOwnedOutput: copy('清理受管文件', '移除或替换由 AW 管理的插件文件或注册项。', 'Clean managed files', 'Remove or replace files or registrations managed by AW.'),
  replaceSharedOutput: copy('替换共享文件', '其他使用这些文件的项目也会受到影响。', 'Replace shared files', 'This also affects other projects using these files.'),
  removeCommandPackage: copy('移除共享命令包', '依赖此命令包的入口将停止工作。', 'Remove a shared command package', 'Commands provided by this package will stop working.'),
  changeCommandRoutes: copy('调整共享命令入口', '相同的命令可能改由其他插件处理或不再可用。', 'Change shared command routing', 'Commands may use a different plugin or become unavailable.'),
  changeCommandRuntimeConfig: copy('更新命令运行设置', '后续运行共享命令时会使用新的设置。', 'Change command settings', 'Future runs of shared commands will use the new settings.'),
  changeNativeTools: copy('更改本机工具', '插件调用的本机工具或版本将改变。', 'Change local tools', 'Plugins may use different local tools or versions.'),
  changeSource: copy('更改插件源', '插件来源或可用版本将改变，请核对受影响的插件。', 'Change a plugin source', 'Check which plugins depend on the changed source or version.'),
  reviewCommandPackage: copy('更新共享命令包', '请核对共享命令的版本、入口和运行设置。', 'Update shared commands', 'Review the package version, commands and settings.'),
  deletePluginConfig: copy('删除插件设置', '选定的本机设置将被永久清除。', 'Delete plugin settings', 'Selected local settings will be permanently deleted.'),
  configPurge: copy('清理残留配置', '此插件保留的本机设置和凭据将永久删除。', 'Delete retained settings', 'Retained settings and credentials for this plugin will be permanently deleted.'),
  deleteConfigProfile: copy('删除配置方案', '删除此方案，保留当前生效的设置。', 'Delete a config profile', 'Delete the profile and keep the current settings.'),
  upgradePlugin: copy('升级插件', '按启用的插件源版本更新已安装文件。', 'Upgrade plugin', 'Update installed files to the version in the enabled source.'),
  upgradeCommandPackage: copy('升级共享命令包', '依赖它的项目将一起使用新版本。', 'Upgrade shared command package', 'Dependent projects will also use the new version.'),
  deletePluginSource: copy('删除插件源码', '所选源码将永久删除，请先备份。', 'Delete plugin source files', 'Back up the source files before deleting them.'),
  publishRemote: copy('发布到远端', '其他使用者将能获取新版插件源。', 'Publish remotely', 'Other users will be able to fetch this version.'),
  overwriteCiWorkflow: copy('替换发布工作流', '请先保存工作流中的自定义修改。', 'Replace publishing workflow', 'Back up local workflow changes first.'),
  unknown: copy('还有其他变更', '请在技术详情中核对具体影响再继续。', 'Additional changes', 'Check technical details before proceeding.'),
};

const diagnostics = {
  configStoreInvalid: copy('无法读取已保存的设置', '请检查本地设置文件，必要时重置受影响的配置层。', 'Cannot read saved settings', 'Check the settings file or reset the affected layer.'),
  configSchemaUnavailable: copy('无法读取配置字段', '请检查插件源和插件版本，刷新后重试。', 'Settings unavailable', 'Check the source and plugin version, then refresh.'),
  configInvalid: copy('设置无效', '请核对标出的字段后重新保存。', 'Invalid settings', 'Review the highlighted fields and save again.'),
  deploymentPreferencesInvalid: copy('无法读取 Agent 偏好', '请在 Agent 页核对选择并重新保存。', 'Cannot read Agent preferences', 'Check your selection in Agents and save again.'),
  catalogSourceUnavailable: copy('插件源暂不可用', '请检查网络或本地路径，再同步插件源。', 'Plugin source unavailable', 'Check the connection or folder and sync the source again.'),
  pluginManifestUnavailable: copy('无法读取插件信息', '请同步插件源后刷新。', 'Plugin information unavailable', 'Sync the source and refresh.'),
  pluginIntentStateInvalid: copy('插件安装记录异常', '请检查本地安装记录后刷新。', 'Installation records unavailable', 'Check the local installation records and refresh.'),
  targetsNotConfigured: copy('尚未启用 Agent', '请先在 Agent 页选择一个可用的 Agent。', 'No Agents enabled', 'Enable an Agent on the Agents page.'),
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
  confirmationRequired: copy('需要确认变更', '请重新预检并核对影响。', 'Confirmation required', 'Preview the operation again and review the changes.'),
  writeInProgress: copy('正在写入', '请稍候再试。', 'Write in progress', 'Wait for the current operation to finish and try again.'),
  invalidRequest: copy('输入无效', '请检查填写的内容后重试。', 'Invalid input', 'Review your entries and try again.'),
  sessionShuttingDown: copy('服务正在退出', '请重新启动本地控制台。', 'Console shutting down', 'Restart the local console.'),
  unknown: copy('需要核对操作详情', '展开技术详情查看原因，处理后刷新重试。', 'Review operation details', 'Check technical details, resolve the issue and refresh.'),
};

function lookup(table: Record<string, ReturnType<typeof copy>>, code: string, locale: UiLocale) {
  return (Object.hasOwn(table, code) ? table[code] : table.unknown)[locale];
}

const effectAliases: Record<string, keyof typeof effects> = {
  updateCommandRuntimeConfig: 'changeCommandRuntimeConfig',
  commandRuntimeConfig: 'changeCommandRuntimeConfig',
  writeConfig: 'writePluginConfig',
};

export function humanizeEffect(effect: ConfirmationEffect, locale: UiLocale, names?: ReadonlyMap<string, string>) {
  const text = lookup(effects, effectAliases[effect.code] ?? effect.code, locale);
  const { versionChange, subject } = effect;
  const target = Object.entries(TARGET_DISPLAY_NAMES).find(([key]) => key === subject?.target)?.[1][locale];
  const m = getMessages(locale);
  const context = [
    subject?.pluginId ? names?.get(subject.pluginId) ?? subject.pluginId : subject?.sourceId, target, subject?.field,
    subject?.scope === 'user' ? m.scopeUser : subject?.scope === 'project' ? m.scopeProject : null,
    [versionChange?.from, versionChange?.to].filter(Boolean).join(' → '),
    effect.affectedLocalConsumers?.join(', '),
  ].filter(Boolean).join(' · ');
  return { ...text, context };
}

export function humanizeDiagnostic({ code }: Pick<Diagnostic, 'code'>, locale: UiLocale) {
  const aliases: Record<string, keyof typeof diagnostics> = {
    platformMutationFailed: 'targetFailed', targetWriteFailed: 'targetFailed',
    preferencesStateInvalid: 'deploymentPreferencesInvalid', deploymentPreferencesUnavailable: 'deploymentPreferencesInvalid',
    sourceActiveUnavailable: 'catalogSourceUnavailable', sourceUnavailable: 'catalogSourceUnavailable',
    sourceContentMismatch: 'configApplyVersionMismatch', nativeToolSyncRequired: 'configApplyVersionMismatch',
    statusUnavailable: 'pluginIntentStateInvalid', localTargetsRequired: 'targetsNotConfigured',
    noTargetsEnabled: 'targetsNotConfigured', stale: 'confirmationRequired', invalidArguments: 'invalidRequest',
    configApplyRequiresExistingOutput: 'configApplyBlocked', targetUnavailable: 'targetFailed',
  };
  return lookup(diagnostics, aliases[code] ?? code, locale);
}

export function isAdditionalRisk(effect: ConfirmationEffect, disclosed: readonly string[] = []): boolean {
  if (effect.impact === 'unknown') return true;
  if (disclosed.includes(effect.code)) return false;
  return effect.impact !== 'selected-scope' || effect.code !== 'removeOwnedOutput';
}
