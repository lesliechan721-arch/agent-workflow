import { guidedFieldAvailable, guidedSetupPreflight, guidedSkipWarning, guidedSuggestionValue, type GuidedConfigTarget, type GuidedSetupPreflight } from './guided-setup.js';
import { configReferenceKey, configReferenceValues, configReferenceScalars, configReferenceSelection, configReferenceMessage, configReferenceSource, configCrossLayerDependencies, type ConfigReferenceContext } from './config-references.js';
import { arrayDraftChanged, arrayDraftValue, createConfigArrayDraft, editConfigArrayDraft, isNestedConfigObjectArray, type ConfigArrayDraft, type ConfigArrayEdit } from './config-array-draft.js';
import { formatPluginConfigIssue, PLATFORM_TARGETS, PLUGIN_CONFIG_ARRAY_MAX_ITEMS, type PlatformTarget, type PluginConfigScalarField } from '@lesliechan721/aw-plugin-core';
import { configPropertyItemSummary, presentConfigValue, safeConfigText } from './config-value-presentation.js';
import { ConfigLeafEditor, type ConfigLeafEditorDraft } from './config-leaf-editor.js';
import { configSuggestionScalar, useConfigSuggestions, useConfigSuggestionsResponse, type ConfigSuggestionLookup } from './config-suggestions.js';
import { objectSuggestionContext, objectSuggestionFallback, objectSuggestionGroupKey, applyObjectSuggestionPatch } from './config-object-suggestions.js';
import { mergeObjectSuggestionPatches, type ObjectSuggestionPatch, type ObjectSuggestionItemV2 } from '../utils/plugin-config-suggestion-runner.js';
import { Box, Text, useInput, useWindowSize } from 'ink';
import { AgentManagement } from './agent-management.js';
import type { AgentSettings } from './agent-settings.js';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import path from 'node:path';
import {
  resolvePluginConfigObjectProperties,
  validatePluginConfigValue,
} from '@lesliechan721/aw-plugin-core/manifest';

import type {
  CatalogSource,
  CommandProducerResult,
  PlatformName,
  PluginConfigAdditionalPropertiesField,
  PluginConfigObject,
  PluginConfigObjectPropertyField,
  PluginConfigScalar,
  PluginConfigValue,
  Scope,
} from '../types.js';
import {
  CATALOG_BETA_REF,
  CATALOG_LATEST_REF,
  OFFICIAL_CATALOG_SOURCE_SSH_URL,
  OFFICIAL_CATALOG_SOURCE_URL,
} from '../constants.js';
import { CATALOG_SOURCE_ID_PATTERN } from '../utils/catalog-sources.js';
import { canonicalizeCatalogGitUrl } from '../utils/catalog-source-identity.js';
import {
  normalizePortableAgents,
  SKILLS_CLI_SUPPORTED_VERSION_LABEL,
} from '../portable/commands.js';
import {
  selectLifecycleRetryAction,
} from '../commands/operation-planner.js';
import type { CatalogStoreStatusResult } from '../commands/catalog-store.js';
import {
  parseScriptTimeoutMs,
  SCRIPT_TIMEOUT_DEFAULT_MS,
  SCRIPT_TIMEOUT_MAX_MS,
  SCRIPT_TIMEOUT_MIN_MS,
} from '../commands/options.js';
import { projectCatalogSourceLocation } from '../utils/catalog-source-presentation.js';
import {
  ActionRow,
  AgentStatusText,
  ConfigTile,
  type ConfigTileProps,
  configTileHeight,
  HomeNavTile,
  KeyCap,
  ObjectCardFrame,
  ObjectCardRow,
  objectCardRowLayout,
  pluginListRowLayout,
  StatusBadge,
  diagnosticDetailLines,
  diagnosticDetailText,
  Callout,
  ChoiceRow,
  ContentViewport,
  DiagnosticSummary,
  InputCard,
  PluginListRow,
  ProgressRow,
  ResultCard,
  ResultRow,
  ReviewCard,
  ReviewChangeRow,
  ScreenFrame,
  SectionCard,
  SectionRow,
  StaticRow,
  StatusCard,
  TaskRow,
  TechnicalDetails,
  ToggleRow,
} from './components.js';
import {
  safeDiagnosticCode,
  sanitizeDiagnosticDetailText,
  sanitizeDiagnosticText,
  type DiagnosticSummaryViewModel,
} from './diagnostics.js';
import type {
  BatchPluginWriteAction,
  ExternalDraftState,
  OperationIntent,
  OperationReviewChange,
  OperationReviewModel,
  OperationResultSummary,
  PluginWriteBatchTarget,
  PluginWriteTaskCandidate,
  PluginWriteTaskGoal,
  TuiController,
  TuiControllerSnapshot,
} from './controller.js';
import {
  extractPortableError,
  TuiConfigInvalidStoreError,
  TuiOperationBlockedError,
  userIssueKey,
} from './controller.js';
import type { CatalogSourceGenerationViewModel } from './catalog-generation.js';
import type { SessionNavigation, SessionNavigationResult } from './session-host.js';
import type { CatalogSourceFreshnessViewModel } from './catalog-freshness.js';
import { pluginWriteTaskVersionEvidence } from './plugin-write-task.js';
import {
  catalogSourceFreshnessLabel,
  catalogSourceListPresentation,
} from './catalog-sources/screens.js';
import {
  operationDiagnosticText,
  operationHistoryMeta,
  operationHistoryState,
} from './operation-diagnostic-screens.js';
import { copyToClipboard } from './clipboard.js';
import { resolveTuiSizePolicy } from './layout.js';
import {
  buildDependencyGraphProjection,
  buildUnifiedDependencyGraphProjection,
  type DependencyGraphRow,
} from './dependency-graph.js';
import { DependencyGraphView, projectDependencyGraphView } from './dependency-graph-view.js';
import { agentLabel, platformLabel, scopeLabel, recoveryReason } from './glossary.js';
import { skillInvocationNotices, skillInvocationProductLabel } from '../output/skill-invocation-notices.js';
import { hasComponentDeliveryNotice, isDeliveryNoticeCode, isInstallationAdvisory, type ComponentDelivery } from '../output/component-delivery.js';
import type { Diagnostic } from '../output/public-result.js';
import { describeSkillInvocationControl, SKILL_INVOCATION_NOTICE,
  type SkillInvocationControl, type SkillInvocationNoticeReason } from '../utils/skill-invocation-warning.js';
import { deploymentPlanLines, deploymentResultLines, deploymentObservationLines, deploymentExclusionLines,
  componentDeliveryLines, deliveryNoticeText, sharedNativeRetirementImpact } from './deployment-view.js';
import { inventoryRecoveryActions, projectDeploymentNotices, projectDeploymentReceipt, projectDeploymentObservation } from '../commands/public-lifecycle-result.js';
import type { FrozenDeploymentPlan } from '../platforms/contracts.js';
import { InputDisplay, removeLastGrapheme } from './input-display.js';
import { QueryHeader, querySearchWidth } from './query-header.js';
import { Pager, Reader, paginateWrappedRows, readerPage } from './reader.js';
import { PluginDetailCard, ProjectRootCard, EntityPlacementRow, entityPlacementRowHeight,
  entityCardWindowHeight, pluginDetailCardLayout, projectRootCardLayout } from './entity-cards.js';
import { ContentItemCard, contentItemCardLayout, contentItemCardWindowHeight, contentItemHasReader,
  contentTypeLabels } from './content-item-card.js';
import { SourceDetailCard, sourceDetailCardLayout, type SourceDetailFacts } from './source-detail-card.js';
import { catalogRefPolicyForPreset } from './source-ref-presets.js';
import type {
  ConfigEditEvidence,
  ConfigFieldViewModel,
  ConfigPageViewModel,
  ConfigProfileKey,
  ConfigReadOptions,
  PlatformPlacementSummary,
  PluginDependencyItemViewModel,
  PluginDependencyOverviewViewModel,
  PluginListItemViewModel,
  UserIssueActionViewModel,
  UserIssueViewModel,
  PluginMenuAction,
  SourceDetailViewModel,
  SourceHealthViewModel,
} from './model.js';
import {
  buildPlatformActions,
  configObjectHasSensitiveChild,
  hasInstalledPlacement,
  configValuesEqual,
} from './model.js';
import type { ScopedTuiPlan } from './scoped-flow.js';
import { managedCommandRecoveryPlanChanges } from './operation-review-planner.js';
import { isRecoveryReviewStaleBeforeExecution, recoveryRetryTargets, recoverySummaryErrors,
  type RecoveryDiagnostic, type RecoveryReceipt, type RecoveryTarget } from '../recovery/receipt.js';
import type { AgentId } from '../intent/deployment-preferences.js';
import type { PluginContentItem, PluginContentType } from './plugin-content.js';
import type { ConfigRouteLayer, PluginInstallFilter, TuiPageContext, TuiRoute } from './router.js';
import { resolveTuiGlobalKeyAction, resolveTuiSessionNavigationKey } from './keys.js';
import { tuiTheme } from './theme.js';
import { contentRowBudget, rowViewport, wrapDisplayText, type RowViewport } from './viewport.js';
import {
  resolveRouteScreenId,
  routeDefinition,
  TUI_SCREEN_IDS,
  type TuiScreenId,
  unreachableTuiRoute,
} from './screen-registry.js';

export const CONSOLE_V4_SCREEN_IDS = TUI_SCREEN_IDS;
export type ConsoleV4ScreenId = TuiScreenId;
type Overlay = 'help' | 'exit' | 'discard' | 'sessionNavigation' | undefined;

interface SplitTaskContext {
  goal: PluginWriteTaskGoal;
  targets: Extract<OperationIntent, { kind: 'pluginWriteTask' }>['targets'];
  executionPolicy: 'all' | 'executableSubset';
  currentScope: Scope;
  returnRoute: TuiRoute;
}

function splitTaskLines(context: SplitTaskContext): string[] {
  const targetLabel = (target: SplitTaskContext['targets'][number]): string =>
    `${target.pluginId} · ${platformLabel(target.platform)} · ${scopeLabel(target.scope)}`;
  return [
    `完整任务请求：${context.targets.length} 个位置`,
    ...context.targets.map((target) => `请求：${targetLabel(target)}`),
    `本次范围：${scopeLabel(context.currentScope)}`,
    ...context.targets.filter((target) => target.scope !== context.currentScope)
      .map((target) => `其余范围未处理：${targetLabel(target)}`),
  ];
}

type ScopedTaskRequest = Parameters<TuiController['prepareScopedTask']>[0] & { skippedConfigTargets?: GuidedConfigTarget[] };
type ScopedRecoveryRequest = Extract<ScopedTaskRequest, { kind: 'recovery' }>;

type ScopedUiFlow =
  | { stage: 'agents'; scope: Scope; settings: AgentSettings; pluginId?: string; focus: number }
  | { stage: 'intentScope'; scope: Scope; selector: string; action: 'add' | 'remove';
      scopes: Scope[]; focus: number }
  | { stage: 'recoveryScope'; scope: Scope; selector: string; selectors?: string[]; command: 'uninstall' | 'cleanup';
      scopes: Scope[]; focus: number }
  | { stage: 'recoveryScope'; scope: Scope; selector: string; command: 'retire'; deleteConfig: boolean;
      scopes: Scope[]; focus: number }
  | { stage: 'targets'; scope: Scope; agents: AgentId[]; savedAgents: AgentId[]; focus: number }
  | { stage: 'preparing'; scope: Scope; request: 'recovery' | 'retire' | 'targets' | 'intent'; focus: number }
  | { stage: 'setup'; scope: Scope; request: ScopedRecoveryRequest; preflight: GuidedSetupPreflight; focus: number }
  | { stage: 'review'; scope: Scope; request: ScopedTaskRequest; plan: ScopedTuiPlan; focus: number }
  | { stage: 'risk'; scope: Scope; request: ScopedTaskRequest; plan: ScopedTuiPlan; focus: number }
  | { stage: 'timeout'; scope: Scope; request: ScopedRecoveryRequest; focus: number }
  | { stage: 'progress'; scope: Scope; plan: ScopedTuiPlan; focus: number }
  | { stage: 'result'; scope: Scope; plan?: ScopedTuiPlan; receipt?: RecoveryReceipt;
      request?: ScopedTaskRequest; changed?: boolean; errorCode?: string; focus: number };

function scopedDependencyCleanupTargets(plan: ScopedTuiPlan): Array<Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>> {
  if (plan.kind !== 'recovery') return [];
  const targets = new Map<string, Pick<RecoveryTarget, 'pluginId' | 'agent' | 'scope'>>();
  const visit = (entry: typeof plan.plan): void => {
    for (const target of entry.dependencyCleanupTargets ?? []) {
      const key = `${target.pluginId}\0${target.agent}\0${target.scope}`;
      targets.set(key, target);
    }
    for (const child of entry.joint?.children ?? []) visit(child);
  };
  visit(plan.plan);
  return [...targets.values()];
}

function scopedDependencyCleanupLines(plan: ScopedTuiPlan, technical = false): string[] {
  return scopedDependencyCleanupTargets(plan).flatMap((target) => [
    `− 清理不再需要的依赖：${technical ? target.pluginId : recoveryPluginLabel(target.pluginId)}`,
    `  → ${agentLabel(target.agent)} · ${scopeLabel(target.scope)}`,
  ]);
}

function scopedRiskReasons(plan: ScopedTuiPlan): string[] {
  if (plan.kind === 'targets' || plan.kind === 'intent') return [];
  if (plan.kind === 'retire') return [
    ...(plan.plan.options.deleteConfig ? ['本次会删除此插件的全部本机设置（通用与各 Agent），影响所有项目。'] : []),
    ...new Set(scopedDeploymentPlans(plan).flatMap((deployment) => {
      const impact = sharedNativeRetirementImpact(deployment);
      return impact ? [impact] : [];
    })),
    ...(plan.scope === 'user' && plan.plan.plannedImpact.outputs
      ? ['本次会清理个人原生输出，可能影响其他项目。'] : []),
  ];
  const reasons: string[] = [];
  for (const deployment of scopedDeploymentPlans(plan)) {
    if (deployment.effects.length && (deployment.binding.consumers.length > 1 || deployment.evidence.sharedReferences !== 'none')) {
      reasons.push(`${agentLabel(deployment.binding.platform)} 的原生包变更会影响所列产品面或其他共享引用，请检查具体动作。`);
    }
    if (deployment.effects.some((effect) => effect.destructive)) reasons.push(`${agentLabel(deployment.binding.platform)} 将撤销或移除所列内容。`);
  }
  const dependencyCleanup = scopedDependencyCleanupTargets(plan);
  if (dependencyCleanup.length > 0) {
    reasons.push(`本次还会清理 ${dependencyCleanup.length} 个不再需要的依赖位置；请确认所列依赖。`);
  }
  const visit = (entry: typeof plan.plan): void => {
    for (const withdrawal of entry.portableCommandWithdrawals ?? []) {
      reasons.push(`本次会撤销 ${withdrawal.selector} 的共享命令入口，影响所有项目。`);
    }
    reasons.push(...entry.nativeGroups.flatMap((group) =>
      (group.preview.codexReconcilePlans ?? []).filter((item) => item.review.requiresConfirmation)
        .map((item) => item.review.sharedImpact.warning
          ?? '本次共享原生内容变更可能影响其他使用位置。')));
    if (entry.receipt.scope === 'user' && entry.portableGroups.length > 0) {
      reasons.push('本次可能修改所选工具的个人 Skills 目录，适用于所有项目。');
    }
    for (const refresh of entry.sourceRefreshes ?? []) {
    if (!refresh.impact.inventoryComplete) {
      reasons.push(`${refresh.sourceId} 的来源影响清单不完整；必须明确确认来源变更。`);
    } else if (refresh.impact.affectedReferences.length > 0) {
      reasons.push(`${refresh.sourceId} 的来源变更会影响 ${refresh.impact.affectedReferences.length} 个已知引用。`);
    }
    }
    for (const child of entry.joint?.children ?? []) visit(child);
  };
  visit(plan.plan);
  if (plan.plan.command === 'cleanup' && plan.plan.options.force) {
    reasons.push('本次受限强制清理只删除已确认的专属目标；依赖此插件的其它目标可能需要恢复。');
  }
  return [...new Set(reasons)];
}

function scopedDeploymentPlans(plan: ScopedTuiPlan): FrozenDeploymentPlan[] {
  if (plan.kind === 'targets' || plan.kind === 'intent') return [];
  if (plan.kind === 'retire') return plan.plan.operationPlan?.deploymentPlans ?? [];
  const deployments = new Map<string, FrozenDeploymentPlan>();
  const visit = (entry: typeof plan.plan): void => {
    for (const group of entry.nativeGroups) for (const deployment of group.preview.operationPlan?.deploymentPlans ?? []) deployments.set(deployment.binding.id, deployment);
    if ('joint' in entry) for (const child of entry.joint?.children ?? []) visit(child);
  };
  visit(plan.plan); return [...deployments.values()];
}


function recoveryPluginLabel(id: string): string {
  const [source, ...name] = id.split('/');
  return name.length ? `${name.join('/')}（${source}）` : id;
}

function recoveryTargetLines(receipt: RecoveryReceipt, result: boolean): string[] {
  const groups = new Map<string, { label: string; targets: string[] }>();
  const advisories = result ? projectDeploymentNotices(receipt.targetResults) : [];
  let unchanged = 0;
  for (const target of receipt.targetResults) {
    let action: string;
    if (result) {
      const advised = advisories.some(({ code, subject, severity }) => severity === 'warning' && isInstallationAdvisory(code) && subject?.pluginId === target.pluginId
        && subject.target === target.agent && subject.scope === target.scope);
      action = target.execution === 'partial' ? '! 部分完成' : target.execution === 'failed' ? '× 执行失败'
        : target.satisfaction === 'not-applicable' ? '✓ 当前平台无适用组件'
          : target.satisfaction === 'unsupported' || target.satisfaction === 'excluded' ? '! 已跳过'
            : target.execution === 'applied' || target.execution === 'no-op'
              ? (hasComponentDeliveryNotice(target) || advised) && target.content === 'satisfied' ? '✓ 已安装 · 有提示' : '✓ 完成'
              : target.blockers.length ? '! 已跳过' : '? 尚未确认';
    } else if (target.blockers.length || target.satisfaction === 'excluded' || target.satisfaction === 'unsupported') {
      action = '! 跳过';
    } else if (target.satisfaction === 'not-applicable') {
      action = '✓ 当前平台无适用组件';
    } else if (receipt.command === 'cleanup' || receipt.command === 'uninstall' || receipt.command === 'retire') {
      action = '− 移除';
    } else if ((target.content === 'satisfied' || target.observation === 'verified') && receipt.command !== 'reinstall') {
      if (!target.deploymentExclusions?.length && !target.componentGaps?.length) { unchanged += 1; continue; }
      action = '✓ 当前输出已满足';
    } else action = target.content === 'absent' || target.observation === 'missing' ? '+ 新增安装' : '↻ 同步并修复';
    const diagnostic = target.blockers[0] ?? target.reasons?.find(({ code }) => code !== SKILL_INVOCATION_NOTICE && !isDeliveryNoticeCode(code));
    const reason = diagnostic ? recoveryReason(diagnostic.code)
      : target.satisfaction === 'excluded' ? '已关闭此 Agent'
        : target.satisfaction === 'unsupported' ? '插件不支持此 Agent' : undefined;
    const label = `${action} ${recoveryPluginLabel(target.pluginId)}  ${scopeLabel(target.scope)}`;
    const key = target.agent;
    const group = groups.get(key) ?? { label: `→ ${agentLabel(target.agent)}`, targets: [] };
    group.targets.push(`${label}${reason ? ` · ${reason}` : ''}`);
    if (result && target.deploymentReceipts) group.targets.push(...deploymentResultLines(
      target.deploymentReceipts.map((deployment) => projectDeploymentReceipt(deployment, { receipt, target })), false, target.installedComponentIds));
    else if (result && target.deploymentObservations) group.targets.push(...deploymentObservationLines(target.deploymentObservations.map(projectDeploymentObservation)));
    group.targets.push(...deploymentExclusionLines(target.deploymentExclusions ?? []), ...componentDeliveryLines(target));
    groups.set(key, group);
  }
  return [...groups.values()].flatMap((group) => [group.label, ...group.targets])
    .concat(unchanged ? [`✓ 另有 ${unchanged} 项已是最新`] : []);
}

function scopedPlanSummary(plan: ScopedTuiPlan): string {
  if (plan.kind === 'targets') return ['保存本机 Agent 选择',
    `已选 ${plan.agents.map(agentLabel).join(' · ') || '无'}`, '已有输出保持不变；保存后可单独同步。'].join('\n');
  if (plan.kind === 'intent') return [
    `${plan.action === 'add' ? '+ 加入插件清单' : '− 移出插件清单'} ${recoveryPluginLabel(plan.selector)}`,
    scopeLabel(plan.scope), '已有安装内容保持不变。',
  ].join('\n');
  const receipt = plan.plan.receipt;
  const lines = [receipt.coverage?.scopes.length === 2 ? '所有项目 + 当前项目' : scopeLabel(plan.scope),
    ...recoveryTargetLines(receipt, false), ...deploymentPlanLines(scopedDeploymentPlans(plan)), ...scopedDependencyCleanupLines(plan)];
  if (plan.kind === 'recovery' && plan.plan.sourceRefreshes?.length) {
    lines.unshift(...plan.plan.sourceRefreshes.map((refresh) => `↻ 启用来源 ${refresh.sourceId} 的候选版本`),
      '来源启用后，将重新准备插件操作汇总；本次不会直接更新插件。');
  }
  if (plan.plan.plannedImpact.declaration) lines.push('插件清单也将保存本次变化。');
  if (plan.plan.plannedImpact.config) lines.push('− 删除所选插件的全部本机设置（通用与各 Agent）');
  for (const change of receipt.nativeToolChanges ?? []) {
    lines.push(`! 原生工具变更：${recoveryPluginLabel(`${change.producer.sourceId}/${change.producer.pluginName}`)}`);
    for (const phase of ['before', 'after'] as const) {
      const closure = change[phase];
      lines.push(`  ${phase === 'before' ? '变更前' : '变更后'}：${closure?.definitions.map((tool) => tool.key).join(' · ') || '无'}`);
      for (const consumer of closure?.consumers ?? []) for (const tool of consumer.tools) {
        lines.push(`  ${consumer.kind === 'plugin-command' ? '插件命令' : consumer.key} 使用 ${tool.key}：${tool.policy === 'required' ? '必须可用' : '优先使用，可回退'}`);
      }
    }
  }
  if (plan.kind === 'recovery') lines.push(...scopedCommandPlanText(plan));
  else if (plan.kind === 'retire') for (const action of plan.plan.operationPlan?.actions ?? []) {
    if (action.kind === 'retainManagedCommandPackage') lines.push(`保留命令包 ${action.selector} · 所有项目共用`, ...action.recoveryActions);
  }
  if (plan.kind === 'recovery') {
    const scripts = new Set<string>();
    const visit = (entry: typeof plan.plan): void => {
      for (const script of [...(entry.preApplyAuthorization ?? []),
        ...entry.nativeGroups.flatMap((group) => group.preview.preApplyAuthorization ?? [])]) {
        scripts.add(`安装检查：${recoveryPluginLabel(script.pluginId)} · ${agentLabel(script.platform)} · ${scopeLabel(script.scope)}`);
      }
      for (const child of entry.joint?.children ?? []) visit(child);
    };
    visit(plan.plan); lines.push(...scripts);
  }
  lines.push(...scopedRiskReasons(plan).map((reason) => `! ${reason}`));
  for (const diagnostic of [...receipt.errors, ...receipt.blockers]) lines.push(`! ${recoveryReason(diagnostic.code)}`);
  return [...new Set(lines)].join('\n');
}

const skillInvocationExplanations: Record<SkillInvocationNoticeReason, (reader?: string) => string> = {
  noBoundExecutor: () => '通用输出没有绑定执行客户端，无法保证',
  invocationControlUnsupported: (reader) => `${reader ?? '该客户端'}不支持`,
  invocationControlDegraded: (reader) => `观察到${reader ? ` ${reader}` : '该客户端'}未执行`,
};

function skillInvocationControlLabel({ feature, values }: SkillInvocationControl): string {
  if (feature === 'skill.invocation.manual' || feature === 'skill.invocation.model') {
    const invocation = feature === 'skill.invocation.manual' ? '用户显式调用' : '模型自动调用';
    return values?.length ? values.map((value) => `${value === 'true' ? '允许' : '禁止'}${invocation}`).join('、') : invocation;
  }
  return values?.length ? values.map((value) => `${value === 'visible' ? '显示' : '隐藏'} Skill`).join('、') : 'Skill 可见性';
}

function skillInvocationResultLines(diagnostics: readonly RecoveryDiagnostic[], technical = false): string[] {
  return skillInvocationNotices(diagnostics).flatMap(({ skill, pluginId, platform, scope, reasonCode, controls, message }) => {
    const position = `! ${pluginId} · ${agentLabel(platform)} · ${scopeLabel(scope)} · ${skill} 已安装。`;
    if (!controls.length) {
      return [`${position}${skillInvocationExplanations[reasonCode]()}声明的调用限制。`, `  ${sanitizeDiagnosticDetailText(message)}`,
        ...(technical ? [`  ${SKILL_INVOCATION_NOTICE} · ${reasonCode}`] : [])];
    }
    const groups = new Map<string, string[]>();
    for (const control of controls) {
      const reader = control.product ? skillInvocationProductLabel(control.product) : undefined;
      const explanation = skillInvocationExplanations[control.reasonCode](reader);
      groups.set(explanation, [...(groups.get(explanation) ?? []), skillInvocationControlLabel(control)]);
    }
    const explanations = [...groups].map(([explanation, affected]) => `${explanation}「${affected.join('、')}」。`);
    return [`${position}${explanations.join('')}`,
      ...(technical ? [`  ${SKILL_INVOCATION_NOTICE} · ${reasonCode}`, ...controls.map((control) =>
        `  ${describeSkillInvocationControl(control)} · ${control.reasonCode}${control.product
          ? ` · ${skillInvocationProductLabel(control.product)}` : ''}`)] : [])];
  });
}

function deliveryAdvisoryLines(diagnostics: readonly Diagnostic[], technical = false): string[] {
  return diagnostics.filter(({ code }) => isDeliveryNoticeCode(code)).flatMap(({ code, subject, detail, severity, message }) => {
    const position = [subject?.pluginId, subject?.target ? agentLabel(subject.target) : undefined,
      subject?.scope ? scopeLabel(subject.scope) : undefined].filter(Boolean).join(' · ');
    return [`${severity === 'error' ? '×' : '!'} ${position} · ${deliveryNoticeText(code, detail, subject?.field, message)}`,
      ...(technical ? [`  ${code}${detail?.reasonCode ? ` · ${detail.reasonCode}` : ''}${detail?.path ? ` · ${detail.path}` : ''}`] : [])];
  });
}

function scopedResultSummary(receipt: RecoveryReceipt): string {
  const notices = projectDeploymentNotices(receipt.targetResults);
  return [receipt.coverage?.scopes.length === 2 ? '所有项目 + 当前项目' : scopeLabel(receipt.scope),
    ...skillInvocationResultLines(notices),
    ...deliveryAdvisoryLines(notices),
    ...recoveryTargetLines(receipt, true),
    ...(receipt.unconfirmedSavedState === 'intent' ? ['插件清单写入后的内容需要重新检查。']
      : receipt.declarationChanged ? ['插件清单已保存。'] : []),
    ...(receipt.unconfirmedSavedState === 'preferences' ? ['Agent 选择写入后的内容需要重新检查。']
      : receipt.preferencesChanged ? ['Agent 选择已保存。'] : []),
    ...(receipt.configChanged ? ['插件设置已保存。'] : []),
    ...[...new Set([...recoverySummaryErrors(receipt), ...receipt.blockers].map((entry) => recoveryReason(entry.code)))]
      .map((reason) => `! ${reason}`),
    ...(receipt.commandResults?.length ? [`命令包：${receipt.commandResults.filter((entry) => entry.errors.length === 0).length} 项完成，${receipt.commandResults.filter((entry) => entry.errors.length > 0).length} 项需处理；详情中可查看恢复方法。`] : []),
  ].join('\n');
}

function scopedPlanText(plan: ScopedTuiPlan, technical = false): string {
  if (!technical) return scopedPlanSummary(plan);
  if (plan.kind === 'targets') return [
    '偏好变更：', ...plan.changes, '需求变更：无', '配置变更：无', '输出变更：无',
    ...plan.warnings,
  ].join('\n');
  if (plan.kind === 'intent') return [
    `范围：${plan.scope === 'user' ? '个人（所有项目）' : '当前项目'}`,
    `完整请求：${plan.selector}`,
    `需求变更：${plan.action === 'add' ? '添加' : '移除'} ${plan.selector}`,
    '偏好变更：无', '配置变更：无', '输出变更：无',
    ...plan.warnings,
  ].join('\n');
  const { receipt } = plan.plan;
  const impact = plan.plan.plannedImpact;
  const diagnostics = [...new Map([
    ...receipt.errors.map((entry) => [`${entry.code}:${entry.message}`, `全局错误：${entry.code} · ${entry.message}`] as const),
    ...receipt.blockers.map((entry) => [`${entry.code}:${entry.message}`, `全局受阻：${entry.code} · ${entry.message}`] as const),
  ]).values()];
  const commandReview = plan.kind === 'recovery' ? managedCommandRecoveryPlanChanges(plan.plan) : [];
  return [
    `范围：${plan.scope === 'user' ? '个人（所有项目）' : '当前项目'}`,
    `完整请求：${receipt.requestedRoots.join('、') || '无'}`,
    `本机工具：${receipt.selection.agents.map(agentLabel).join('、') || '未选择'}`,
    `需求变更（计划）：${impact.declaration
      ? plan.kind === 'retire' ? '删除当前范围声明' : '保存当前范围需求' : '无'}`,
    `偏好变更（计划）：${impact.preferences
      ? plan.kind === 'retire' ? '删除当前范围本机依赖覆盖' : '保存当前范围明确选择的依赖偏好' : '无'}`,
    `配置变更（计划）：${impact.config ? '删除所选插件的全部本机配置（common 与所有平台）' : '无'}`,
    `输出变更（计划）：${impact.outputs ? '执行所列精确目标' : '无可执行输出变更'}`,
    ...scopedDependencyCleanupLines(plan, true),
    ...receipt.targetResults.map((target) => `${target.pluginId} · ${agentLabel(target.agent)} [${target.scope === 'user' ? '个人' : '当前项目'}] · ${target.delivery?.kind === 'native' ? '原生' : target.delivery?.kind === 'agent-skills' ? 'Skills' : '不支持'} · ${target.blockers.length
      ? `受阻：${target.blockers.map((blocker) => blocker.code).join('、')}` : target.observation}`),
    ...diagnostics,
    ...receipt.targetResults.flatMap((target) => target.reasons?.map((reason) => `${reason.code} · ${reason.message}`) ?? []),
    ...plan.plan.changes.filter((line) => !commandReview.some(({ title, description }) => line === title || line === description))
      .map((change) => `影响：${change}`),
    ...plan.plan.warnings.map((warning) => `注意：${warning}`),
    ...deploymentPlanLines(scopedDeploymentPlans(plan), true),
    ...commandReview.map(({ title, description }) => `${title}${description ? `：${description}` : ''}`),
    ...(plan.kind === 'retire' ? [`配置删除选项：${plan.plan.options.deleteConfig
      ? impact.config ? '已选择' : '已选择；当前没有可删除配置' : '关闭（默认）'}`] : []),
  ].join('\n');
}

function scopedCommandPlanText(plan: Extract<ScopedTuiPlan, { kind: 'recovery' }>): string[] {
  return managedCommandRecoveryPlanChanges(plan.plan)
    .map((change) => `${change.title}${change.description ? `：${change.description}` : ''}`);
}

function scopedResultText(receipt: RecoveryReceipt, technical = false): string {
  if (!technical) return scopedResultSummary(receipt);
  const diagnostics = [...new Map([
    ...recoverySummaryErrors(receipt).map((entry) => [`${entry.code}:${entry.message}`, `全局错误：${entry.code} · ${entry.message}`] as const),
    ...receipt.blockers.map((entry) => [`${entry.code}:${entry.message}`, `全局受阻：${entry.code} · ${entry.message}`] as const),
  ]).values()];
  const nativeRecovery = inventoryRecoveryActions(receipt.targetResults.flatMap((target) =>
    [...target.blockers, ...(target.reasons ?? [])].filter((entry) => entry.code === 'permissionRelatedProjectUpdateIncomplete'
      || !target.deploymentReceipts?.length && ['nativeSource', 'workspace', 'nativeConfigRoot'].includes(entry.subject?.field ?? ''))), receipt);
  const notices = projectDeploymentNotices(receipt.targetResults);
  return [
    `范围：${receipt.scope === 'user' ? '个人（所有项目）' : '当前项目'}`,
    `完整请求：${receipt.requestedRoots.join('、') || '无'}`,
    `需求变更：${receipt.declarationChanged ? '是' : '无'}`,
    `偏好变更：${receipt.preferencesChanged ? '是' : '无'}`,
    `配置变更：${receipt.configChanged ? '是' : '无'}`,
    `输出可能改变：${receipt.outputsMayHaveChanged ? '是' : '否'}`,
    ...diagnostics,
    ...skillInvocationResultLines(notices, true),
    ...deliveryAdvisoryLines(notices, true),
    ...receipt.targetResults.flatMap((target) => (target.reasons ?? []).filter(({ code }) => code !== SKILL_INVOCATION_NOTICE && !isDeliveryNoticeCode(code))
      .map((reason) => `${reason.code} · ${reason.message}`)),
    ...(isRecoveryReviewStaleBeforeExecution(receipt) ? ['本次未执行，需要重新准备。'] : []),
    ...receipt.targetResults.map((target) => `${target.pluginId} · ${agentLabel(target.agent)} [${target.scope === 'user' ? '个人' : '当前项目'}] · ${target.delivery?.kind === 'native' ? '原生' : target.delivery?.kind === 'agent-skills' ? 'Skills' : '无交付'} · ${target.execution} · ${target.observation}${target.blockers.length ? ` · 受阻 ${target.blockers.map((blocker) => blocker.code).join('、')}` : ''}`),
    ...receipt.targetResults.flatMap((target) => [
      ...(target.satisfaction === 'not-applicable' ? [`${target.pluginId} · ${agentLabel(target.agent)} · ${scopeLabel(target.scope)} · 当前平台无适用组件`] : []),
      ...componentDeliveryLines(target),
    ]),
    ...receipt.targetResults.flatMap((target) => target.deploymentReceipts ? deploymentResultLines(
      target.deploymentReceipts.map((deployment) => projectDeploymentReceipt(deployment, { receipt, target })), true, target.installedComponentIds)
      : target.deploymentObservations ? deploymentObservationLines(target.deploymentObservations.map(projectDeploymentObservation), true) : []),
    ...receipt.targetResults.flatMap((target) => target.recoveryActions?.map((action) =>
      `${target.pluginId} · ${target.agent}：${action}`) ?? []),
    ...nativeRecovery.flatMap((action) => action.kind === 'manual' ? [action.message] : []),
    ...(receipt.commandResults ?? []).flatMap((result) => commandPackageResultLines(result,
      receipt.command === 'cleanup' || receipt.command === 'uninstall')),
    ...receipt.remainingTargets.map((target) => `未完成：${target.pluginId} · ${target.agent} · ${scopeLabel(target.scope)}`),
    ...receipt.recoveryActions.map((action) => `恢复：${action}`),
  ].join('\n');
}

function commandPackageResultLines(result: CommandProducerResult, removal: boolean): string[] {
  return [
    `命令包 ${result.selector} · ${result.action} · ${result.availability} · ${result.state}`,
    ...(removal && result.action === 'unchanged' ? [`保留命令包 ${result.packageId} · 所有项目共用`] : []),
    ...(result.invocationSelectors ?? [result.selector]).flatMap((invocationSelector) => [
      ...result.subcommands.map((name) => `aw command run ${invocationSelector} -- ${name}`),
      ...(result.hasFallback ? [`通用入口 · aw command run ${invocationSelector} --`] : []),
    ]),
    ...result.errors.map(({ code, message }) => `${code} · ${message}`),
    ...result.recoveryActions,
  ];
}

const PLUGIN_FILTERS: PluginInstallFilter[] = [
  'all', 'installed', 'uninstalled', 'updateAvailable', 'attention', 'project', 'user',
];

function queryMatches(query: string, ...values: Array<string | null | undefined>): boolean {
  const normalized = query.trim().toLocaleLowerCase();
  return !normalized || values.some((value) => value?.toLocaleLowerCase().includes(normalized));
}

function contentMatches(query: string, item: PluginContentItem): boolean {
  return queryMatches(query, item.name,
    item.descriptionState === 'issue' ? undefined : item.description);
}

function pluginFilterLabel(filter: PluginInstallFilter): string {
  return {
    all: '全部',
    installed: '已安装',
    uninstalled: '未安装',
    updateAvailable: '可更新',
    attention: '需处理',
    project: '当前项目',
    user: '所有项目',
  }[filter];
}

interface ActionItem {
  role?: 'navigation';
  actionId?: string;
  label: string;
  description?: string;
  meta?: string;
  status?: 'success' | 'warning' | 'error' | 'info' | 'muted';
  disabled?: string;
  run?: () => void | Promise<void>;
  configKey?: string;
  configTile?: Omit<ConfigTileProps, 'width' | 'title' | 'focused' | 'bodyRows' | 'page'>;
  exception?: string;
  selected?: boolean;
  pluginId?: string;
  canSelectNew?: boolean;
  tags?: ReactNode;
  sourceLabel?: string;
  maxDescriptionRows?: number;
}

interface OperationConfirmationOverlay {
  reviewToken: string;
  returnFocus: number;
  returnScrollOffset: number;
  warningOffset: number;
}

interface SourceTransportOverlay {
  owner: string;
}

interface DynamicMenuFocus {
  routeKey: string;
  actionIds: string;
  focusedActionId?: string;
}

interface ConfigDraftIssue {
  profile: ConfigProfileKey;
  key: string;
  source: 'update' | 'remove' | 'object';
  referenceSources?: string[];
}

interface ConfigLayerDraft {
  editEvidence?: Record<string, ConfigEditEvidence>;
  updates: Record<string, PluginConfigValue>;
  removes: string[];
}

interface ConfigCandidate {
  layer: ConfigRouteLayer;
  editEvidence?: ConfigEditEvidence;
  pluginId: string;
  flowId?: string;
  overviewFrameId?: string;
  groupId?: string;
  fieldKey?: string;
  presetId?: string;
  mutations: Record<string, { kind: 'set'; value: PluginConfigValue } | { kind: 'unset' }>;
}

interface ConfigSaveState {
  status: 'saving' | 'saved' | 'error';
  pluginId: string;
  profiles: ConfigProfileKey[];
  context: Scope;
  error?: string;
}

interface SuspendedConfigDraft {
  drafts: Partial<Record<ConfigProfileKey, ConfigLayerDraft>>;
  candidate?: ConfigCandidate;
  arrays: Record<string, ConfigArrayDraft & { evidence?: ConfigEditEvidence }>;
  objects: Record<string, PluginConfigObject>;
  changedObjects: string[];
  dirty: boolean;
  input: string;
  externalDraft?: ExternalDraftState;
}

type SourceOperationBlockReason = NonNullable<ReturnType<TuiController['catalogSourceRecoveryBlockReason']>>;

function sourceOperationBlockLabel(reason: SourceOperationBlockReason): string {
  switch (reason) {
    case 'configDraft': return '未保存的插件设置';
    case 'sourceDraft': return '未保存的来源修改';
    case 'batchDraft': return '未完成的批量操作选择';
    case 'portableDraft': return '未完成的通用 Skills 选择';
    case 'activeReview': return '等待确认的操作';
    case 'reviewPreparation': return '正在准备确认信息的操作';
    case 'writeProgress': return '正在执行的写入操作';
  }
}

function productResultMessage(message: string): string {
  if (message === '后续：当前项目 sync') return '后续：同步当前项目位置';
  if (message === '后续：所有项目 sync') return '后续：同步所有项目位置';
  return message;
}

function pluginMenuActionId(action: PluginMenuAction): string {
  return 'scope' in action && 'platform' in action
    ? `${action.id}:${action.platform}:${action.scope}`
    : action.id === 'platform' || action.id === 'scopeConflict'
    ? `${action.id}:${action.platform}`
    : action.id;
}

interface PluginListRowViewModel {
  pluginId: string;
  name: string;
  sourceLabel: string;
  description: string;
  attention?: string;
  placementSummary: string;
  tags?: ReactNode;
  statusLabel: string;
  status: 'success' | 'warning' | 'error' | 'info' | 'muted';
  menuAction?: () => void;
}

type SemanticRowKind = 'task' | 'section' | 'choice' | 'toggle' | 'action';

interface SourceDraft {
  owner: string;
  mode: 'add' | 'update';
  sourceId: string;
  type: 'git' | 'path';
  location: string;
  refPolicy: 'cliChannel' | 'explicit';
  ref: string;
  subdir: string;
  autoCheck: boolean;
}

interface BatchDraft {
  flowId: string;
  action?: BatchPluginWriteAction;
  recommendedGoal?: 'update';
  mode: 'browse' | 'installed';
  stage: 'select' | 'task' | 'maintenance';
  selection: 'selected';
  selectedPluginIds: string[];
  frozenPluginIds?: string[];
  platform: PlatformName | 'both';
  scope: Scope;
  sourceId?: string;
  query: string;
  installFilter: PluginInstallFilter;
  showSelected: boolean;
  showSelectionTools?: boolean;
  showPlacementTargets?: boolean;
  maintenanceTargets?: PluginWriteBatchTarget[];
  selectedMaintenanceTargetKeys?: string[];
  maintenanceGoal?: PluginWriteTaskGoal;
  stageView?: Partial<Record<BatchDraft['stage'], { focusIndex: number; scrollOffset: number }>>;
}

function batchTargetKey(target: PluginWriteBatchTarget): string {
  return [target.pluginId, target.platform, target.scope].join('\0');
}

function batchPluginVersionSummary(plugin: PluginListItemViewModel): string {
  const updates = plugin.update.targets.filter((target) => target.availableVersion !== undefined);
  if (updates.length === 0) return plugin.version ? `版本 ${plugin.version}` : '版本待确认';
  const changes = [...new Set(updates.map((target) =>
    `${target.installedVersion ?? '待确认'} → ${target.availableVersion}`))];
  return changes.length === 1
    ? changes[0]!
    : `${updates.length} 个位置版本不同（Enter 查看）`;
}

interface BatchSelectionCandidate {
  pluginId: string;
  plugin?: PluginListItemViewModel;
}

interface DependencyGraphSessionContext {
  expandedPluginIds: Set<string>;
  focusedRowId?: string;
  scrollAnchorRowId?: string;
}

function isCharacterInputMode(route: TuiRoute, searchMode: boolean): boolean {
  if (searchMode) return true;
  if (routeDefinition(route).keymap !== 'menuOrTextInput') return false;
  return route.name === 'portableAgentInput'
    || route.name === 'configFieldEditor'
      && (route.editor === 'string' || route.editor === 'number')
      && route.mode !== 'choices'
    || route.name === 'configObjectPropertyEditor'
      && (route.stage === 'key' || route.stage === 'custom')
    || route.name === 'sourceAdd' && route.step !== 'type' && route.step !== 'refPolicy'
    || route.name === 'scriptTimeout';
}

function supportsScriptTimeout(
  intent: OperationIntent | undefined,
): intent is OperationIntent & { scriptTimeoutMs?: number } {
  return intent?.kind === 'pluginWrite'
    && (intent.action === 'install' || intent.action === 'sync'
      || intent.action === 'refreshAndSync' || intent.action === 'reinstall')
    || intent?.kind === 'pluginWriteBatch'
      && (intent.action === 'install' || intent.action === 'sync' || intent.action === 'reinstall')
    || intent?.kind === 'pluginWriteTask'
    || (intent?.kind === 'configSave' || intent?.kind === 'configSaveBatch') && intent.apply;
}

function helpTextForPage(help: string, busy: boolean): string {
  return [...help.split(' · ').filter((part) => part !== '? 帮助' && !/^(q|Ctrl-C) /u.test(part)),
    `q / Ctrl-C ${busy ? '操作完成后退出' : '退出控制台'}`,
    ...(!busy ? ['o 查看操作记录'] : []), 'Esc / ? 关闭帮助'].join('\n');
}

function configOwnerKey(route: Extract<TuiRoute, {
  name: 'configFields' | 'configFieldEditor' | 'configObjectPropertyEditor' | 'configFieldAction' | 'configSave';
}>): string {
  return route.pluginId;
}

function configPageMatches(
  page: ConfigPageViewModel | undefined,
  route: Extract<TuiRoute, { name: 'configFields' | 'configFieldEditor' | 'configObjectPropertyEditor' | 'configFieldAction' | 'configSave' }> | undefined,
): page is ConfigPageViewModel {
  return Boolean(page && route
    && page.pluginId === route.pluginId
    && page.profile === route.layer.profile
    && page.context === (route.layer.context ?? 'user'));
}

function configArrayItemField(
  field: ConfigFieldViewModel | undefined,
  draft: ConfigArrayDraft | undefined,
  item: { rowId?: string } | undefined,
): ConfigFieldViewModel | undefined {
  if (!item || field?.definition.type !== 'array') return field;
  const index = draft?.rows.findIndex((row) => row.rowId === item.rowId) ?? -1;
  const value = draft?.rows[index]?.value;
  const definition = field.definition.items;
  return {
    ...field,
    type: definition.type,
    definition,
    title: item.rowId === undefined ? '新增项' : `第 ${index + 1} 项`,
    description: definition.description,
    choices: definition.choices?.presets,
    allowCustom: definition.choices?.allowCustom ?? true,
    value, draftValue: value, configured: value !== undefined,
    min: definition.type === 'number' ? definition.validation?.minimum : undefined,
    max: definition.type === 'number' ? definition.validation?.maximum : undefined,
  };
}

function configObjectValue(value: unknown): PluginConfigObject | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as PluginConfigObject : undefined;
}


function configReadOptions(layer: ConfigRouteLayer): ConfigReadOptions {
  return {
    ...(layer.profile === 'common' ? {} : { platform: layer.profile }),
    context: layer.context ?? 'user',
    view: 'stored',
  };
}

function configEditorOwnerKey(pluginId: string, layer: ConfigRouteLayer): string {
  return `${pluginId}\0${layer.profile}\0${layer.context ?? 'user'}`;
}

function configFieldCanSet(field: ConfigFieldViewModel): boolean {
  return field.canSet ?? field.writable;
}

function configFieldCanUnset(field: ConfigFieldViewModel): boolean {
  return field.canUnset ?? (field.writable && field.configured);
}

function batchActionLabel(action: BatchPluginWriteAction): string {
  return {
    install: '添加',
    sync: '同步',
    reinstall: '重新安装',
    uninstall: '卸载',
    cleanup: '清理',
  }[action];
}

function pluginWriteTaskLabel(goal: PluginWriteTaskGoal): string {
  return goal === 'update' ? '更新' : '恢复';
}

function pluginWriteTaskBlockLabel(reason: PluginWriteTaskCandidate['blockReason']): string {
  return {
    catalogActivationRequired: '需要先更新并启用来源目录',
    updateEvidenceIncomplete: '更新版本证据不完整',
    updateIncompatible: '候选版本与当前 AW 不兼容',
    restoreVersionChanged: '恢复会改变版本，需要单独决定',
    restoreVersionUnverified: '当前安装版本无法验证',
    manualRecoveryRequired: '需要选择手动处理方式',
    taskActionConflict: '同一根因需要不同处理方式',
    targetUnavailable: '这个安装位置已不可用',
  }[reason ?? 'targetUnavailable'];
}

function pluginWriteTaskMethodLabel(method: PluginWriteTaskCandidate['recommendedMethod']): string {
  return method === 'reinstall' ? '重新生成缺失内容' : '同步当前使用位置';
}

function pluginWriteTaskTargetKey(candidate: PluginWriteTaskCandidate): string {
  const { pluginId, platform, scope } = candidate.target;
  return [pluginId, platform, scope].join('\0');
}

function dependencyGraphContextKey(
  pluginId: string,
  direction: 'dependencies' | 'dependents' | 'portable',
): string {
  return `${pluginId}\0${direction}`;
}

function statusText(plugin: PluginListItemViewModel): string {
  if (plugin.configOnly) return '已保存设置';
  const updateTargets = (plugin.update?.targets ?? []).filter((target) => target.availableVersion !== undefined);
  if (updateTargets.length === 1) {
    const target = updateTargets[0]!;
    return `可更新 ${target.installedVersion ?? '待确认'} → ${target.availableVersion}${target.requiresCatalogActivation ? '（需先更新来源）' : ''}`;
  }
  if (updateTargets.length > 1) return `${updateTargets.length} 个位置可更新`;
  const incompatibleCandidate = plugin.update?.targets.find((target) =>
    target.candidateVersion !== undefined && (target.missingCapabilities?.length ?? 0) > 0);
  if (incompatibleCandidate) return `新版 ${incompatibleCandidate.candidateVersion} 暂不可用`;
  return {
    available: '未添加',
    installed: '可用',
    needsAttention: '需要处理',
    unavailable: plugin.capabilityUnsupported && !plugin.sourceUnavailable
      ? '需要升级 AW CLI'
      : '来源不可用',
  }[plugin.aggregateStatus];
}

function pluginPlatformUnknown(plugin: PluginListItemViewModel, platform: PlatformName): boolean {
  const placements = plugin.installedPlacements.filter((entry) => entry.platform === platform);
  return plugin.sourceUnavailable || placements.length === 0
    || placements.some((entry) => entry.state === 'installed' && entry.sharedNative?.state === 'unobserved');
}

function pluginPlatformBadges(plugin: PluginListItemViewModel): React.JSX.Element {
  const items = plugin.supportedPlatforms.map((platform) => {
    const placements = plugin.installedPlacements.filter((entry) => entry.platform === platform);
    const installed = placements.some((entry) => entry.state === 'installed' || entry.state === 'scopeConflict');
    const unknown = pluginPlatformUnknown(plugin, platform);
    const attention = placements.some((entry) => entry.state === 'blocked' || entry.state === 'scopeConflict'
      || entry.state === 'installed' && (entry.health !== 'ready' || entry.blockingReason !== undefined));
    const update = plugin.update.targets.some((target) => target.platform === platform
      && target.availableVersion !== undefined);
    return {
      key: platform,
      label: `${platformLabel(platform)}${attention && (installed || unknown) ? ' !' : ''}${update ? ' ↑' : ''}${unknown && installed ? ' ?' : ''}`,
      symbol: installed ? '✓' as const : unknown ? '?' as const : attention ? '!' as const : '○' as const,
      status: attention ? 'warning' as const : unknown ? 'muted' as const
        : update ? 'info' as const : installed ? 'success' as const : 'muted' as const,
    };
  });
  return <Box>
    <StatusBadge items={items} />
    {plugin.portableSkills ? <Text color={tuiTheme.colors.accent}> [Skills 可选]</Text> : null}
    {plugin.configOnly ? <Text color={tuiTheme.colors.muted}>[已保存设置]</Text> : null}
  </Box>;
}


function issueMatchesTarget(
  issue: UserIssueViewModel,
  pluginId: string,
  platform?: PlatformName,
  scope?: Scope,
): boolean {
  if (!platform && !scope && issue.pluginId === pluginId) return true;
  const matches = [
    issue.rootEntity,
    ...(issue.affectedTargets ?? []),
    ...(issue.pluginId && issue.platform && issue.scope
      ? [{ pluginId: issue.pluginId, platform: issue.platform, scope: issue.scope }]
      : []),
  ].filter((target): target is { pluginId: string; platform: PlatformName; scope: Scope } =>
    target !== undefined && target.pluginId === pluginId);
  return matches.some((target) => (!platform || target.platform === platform)
    && (!scope || target.scope === scope));
}

function issueGroupLabel(group: UserIssueViewModel['group']): string {
  return {
    sourceRemoved: '来源已移除',
    artifactCollision: '输出冲突',
    sourceUnavailable: '来源不可用',
    dependency: '依赖',
    scope: '位置',
    config: '设置',
    installation: '安装',
    diagnostic: '诊断',
  }[group];
}

function pluginRowStatus(plugin: PluginListItemViewModel): PluginListRowViewModel['status'] {
  if (plugin.configOnly) return 'warning';
  if (plugin.aggregateStatus === 'needsAttention') return 'warning';
  if (plugin.aggregateStatus === 'installed') return 'success';
  if (plugin.aggregateStatus === 'unavailable') return 'error';
  return 'muted';
}

function moveFocus(actions: ActionItem[], current: number, direction: -1 | 1): number {
  if (actions.length === 0) return 0;
  for (let offset = 1; offset <= actions.length; offset += 1) {
    const next = (current + direction * offset + actions.length) % actions.length;
    if (!actions[next]?.disabled && actions[next]?.role !== 'navigation') return next;
  }
  return current;
}

function moveIndex(count: number, current: number, direction: -1 | 1): number {
  if (count === 0) return 0;
  return (current + direction + count) % count;
}

function dedupeActions(actions: ActionItem[]): ActionItem[] {
  const seen = new Set<string>();
  return actions.filter((action) => {
    const id = action.actionId ?? action.label;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

function wrapConsoleText(value: string, columns: number): string[] {
  return wrapDisplayText(value, columns);
}

function sourceRefSummary(value: string | undefined): string {
  if (!value) return '未知';
  if (/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/iu.test(value)) return value.slice(0, 8);
  return value.replace(/^refs\/(?:heads|tags)\//u, '');
}

function relativeCheckTime(value: string | undefined, now = Date.now()): string {
  if (!value) return '尚未检查';
  const checkedAt = Date.parse(value);
  if (!Number.isFinite(checkedAt)) return '时间未知';
  const elapsed = Math.max(0, now - checkedAt);
  if (elapsed < 60_000) return '刚刚';
  if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)} 分钟前`;
  if (elapsed < 86_400_000) return `${Math.floor(elapsed / 3_600_000)} 小时前`;
  return `${Math.floor(elapsed / 86_400_000)} 天前`;
}

function parseConfigNumberInput(input: string): number | undefined {
  return input.trim().length === 0 ? undefined : Number(input);
}

function changeDetailText(
  changes: ReadonlyArray<{ title: string; before?: string; after?: string; children?: Array<{ property: string; before: string; after: string }> }>,
): string {
  return changes.flatMap((change) => [
    `修改项 · ${change.title}`,
    `修改前\n  ${change.before ?? '未设置'}`,
    `修改后\n  ${change.after ?? '未设置'}`,
    ...(change.children ?? []).flatMap((child) => [
      child.property, `修改前\n  ${child.before}`, `修改后\n  ${child.after}`,
    ]),
  ]).join('\n');
}

function operationRiskWarnings(review: OperationReviewModel): string[] {
  return [...new Set([
    ...(review.sharedImpact.warning ? [review.sharedImpact.warning] : []),
    ...review.changes.filter((change) => change.kind === 'warning' || change.kind === 'remove')
      .map((change) => `${change.title}${change.description ? `：${change.description}` : ''}`),
    ...review.changes.filter((change) => change.group === 'preserved')
      .map((change) => `保留：${change.title}${change.description ? `：${change.description}` : ''}`),
  ])];
}

function operationRiskLines(review: OperationReviewModel, columns: number): string[] {
  const summaries = [
    `操作：${review.title} · ${review.subject.name}`,
    ...(review.confirmationDetails ?? []),
    ...operationRiskWarnings(review).map((warning) => `! ${warning}`),
  ];
  return summaries.flatMap((summary) => {
    const lines = wrapConsoleText(summary, Math.max(1, columns - 2));
    return lines.map((line, index) => index === 0 ? line : `  ${line}`);
  });
}

function actionViewport(
  actions: ActionItem[],
  compact: boolean,
  focus: number,
  requestedOffset: number,
  lineBudget: number,
): RowViewport {
  return rowViewport({
    rowHeights: actions.map((action) => action.role === 'navigation' ? 0 : compact || (!action.description && !action.disabled) ? 1 : 2),
    focus,
    requestedOffset,
    rowBudget: lineBudget,
  });
}





function prefixRowLimit(rowHeights: number[], rowBudget: number): number {
  let used = 0;
  let visible = 0;
  for (const rowHeight of rowHeights) {
    const hiddenSummary = visible + 1 < rowHeights.length ? 1 : 0;
    if (used + rowHeight + hiddenSummary > rowBudget) break;
    used += rowHeight;
    visible += 1;
  }
  return visible;
}

function portableScopeVariantsDiffer(
  candidate: NonNullable<TuiControllerSnapshot['portableDraft']>['candidates'][number],
): boolean {
  const project = candidate.scopeDetails.project;
  const user = candidate.scopeDetails.user;
  if (Boolean(project) !== Boolean(user)) return true;
  return Boolean(project && user && (
    project.description !== user.description
    || project.providerPluginId !== user.providerPluginId
    || project.providerDisplayName !== user.providerDisplayName
    || project.dynamic !== user.dynamic
    || project.filesDigest !== user.filesDigest
  ));
}

function portableScopeVariantLabel(
  scope: Scope,
  detail: NonNullable<TuiControllerSnapshot['portableDraft']>['candidates'][number]['scopeDetails'][Scope],
): string {
  if (!detail) return `${scope === 'project' ? '当前项目' : '所有项目'}：不可用`;
  return `${scope === 'project' ? '当前项目' : '所有项目'}：${detail.description} · ${detail.providerDisplayName}${detail.dynamic ? ' · 按设置生成' : ''}`;
}

function privatePathInput(value: string): string {
  if (!value) return '';
  const basename = value.split(/[\\/]/u).filter(Boolean).at(-1) ?? '已选择';
  return `已选择 / … / ${basename}`;
}

function sourceLocationSummary(type: 'git' | 'path', value: string | undefined): string {
  if (!value) return '不可用';
  if (type === 'path') return value;
  try {
    const url = new URL(value);
    const repository = url.pathname.split('/').filter(Boolean).at(-1);
    return repository ? `${url.hostname} / ${repository}` : url.hostname;
  } catch {
    return value.startsWith('ssh://') || value.includes('@') ? 'SSH 远程来源' : '远程来源';
  }
}

function matchingSources(
  controller: TuiController,
  query: string,
  type: 'all' | 'git' | 'path',
): ReturnType<TuiController['listSources']> {
  return controller.listSources().filter((source) => {
    const configured = controller.getConfiguredSource(source.id);
    const detail = controller.getSourceOverview(source.id).detail;
    const sourceType = configured?.type ?? detail?.type;
    return (type === 'all' || sourceType === type)
      && queryMatches(query, source.id, detail?.locationSummary,
        configured?.type === 'git' ? configured.url : configured?.path);
  });
}

function portableBlockerDiagnostic(
  route: Extract<TuiRoute, { name: 'portableBlocker' }>,
): DiagnosticSummaryViewModel {
  const cliMissing = route.code === 'portableSkillsCliMissing';
  const cliIncompatible = route.code === 'portableSkillsCliIncompatible';
  const cliUnavailable = cliMissing || cliIncompatible;
  const sensitiveOutput = route.diagnosticCode === 'portableSensitiveOutput';
  const invalidRuntimeImport = route.diagnosticCode === 'portableRuntimeImportMissing';
  const skillCollision = route.diagnosticCode === 'portableSkillCollision';
  const distributionUnavailable = route.diagnosticCode === 'portableDistributionUnavailable';
  const userMessage = route.code === 'requiredConfigMissing'
    ? '插件缺少生成内容所需的设置。'
    : route.code === 'portableScopeUnavailable'
      ? '至少一个所选 Skill 不适用于这个范围。'
      : cliMissing
        ? '没有找到已安装的 Skills CLI。'
        : cliIncompatible
          ? `已安装 Skills CLI，但版本不在支持范围 ${SKILLS_CLI_SUPPORTED_VERSION_LABEL}。`
        : sensitiveOutput
          ? '生成的 Skill 内容包含敏感配置值或未解析模板。'
          : invalidRuntimeImport
            ? '所需运行时引用未解析、缺失或无效。'
            : skillCollision
              ? '两个来源提供同名 Skill，无法安全确定写入内容。'
              : distributionUnavailable
                ? '插件没有可信的通用 Skills 分发定义。'
        : '候选 Skill 没有通过 Portable 安全校验。';
  const blocked = route.code === 'requiredConfigMissing'
    ? '缺少生成 Skill 所需的设置；没有调用 Skills CLI。'
    : cliMissing
      ? 'Skills CLI 尚未安装；当前不能开始安装。'
      : cliIncompatible
        ? '已安装的 Skills CLI 版本不兼容；当前不能开始安装。'
      : route.code === 'portableScopeUnavailable'
        ? '所选内容不能在这个范围完整生成；没有开始写入。'
        : sensitiveOutput || invalidRuntimeImport || skillCollision || distributionUnavailable
          ? '没有开始写入，也没有调用 Skills CLI。'
        : '候选内容没有通过安全校验；没有开始写入。';
  const nextStep = route.code === 'requiredConfigMissing'
    ? '完成插件设置，然后重新准备。'
    : cliMissing
      ? '安装兼容的 Skills CLI，然后重新检查。'
      : cliIncompatible
        ? '升级或切换到兼容的 Skills CLI，然后重新检查。'
      : route.code === 'portableScopeUnavailable'
        ? '返回 Skill 选择或更改范围，然后重新检查。'
        : skillCollision
          ? '返回修改 Skills，移除同名冲突后重新检查。'
          : distributionUnavailable
            ? '修复插件的通用 Skills 分发定义，然后重新检查。'
            : '修复来源内容或修改选择，然后重新检查。';
  return {
    severity: 'error',
    title: route.code === 'portableScopeUnavailable' ? '所选范围不可用'
      : cliMissing ? '未安装 Skills CLI'
        : cliIncompatible ? 'Skills CLI 版本不兼容' : '无法准备通用 Skills',
    userMessage,
    impact: [
      { state: 'blocked', message: blocked },
      { state: 'preserved', message: '现有插件、Skills、设置和 Portable 草稿保持不变。' },
    ],
    nextStep,
    technical: {
      code: safeDiagnosticCode(route.diagnosticCode, 'portableValidationFailed'),
      stage: cliUnavailable ? 'check-skills-cli' : 'prepare-portable',
      ...(cliUnavailable ? { context: [{
        key: 'compatibility' as const,
        value: `Skills CLI ${SKILLS_CLI_SUPPORTED_VERSION_LABEL}`,
      }] } : {}),
      checks: cliUnavailable
        ? ['检查 PATH 中的 Skills CLI 版本。', '安装兼容版本后运行“重新检查”。']
        : ['检查插件设置、所选范围和 Portable 来源内容。', '修复后运行“重新检查”。'],
    },
  };
}

function configUnavailableCanRecoverSource(
  route: Extract<TuiRoute, { name: 'configUnavailable' }>,
): boolean {
  if (route.storedScopes?.length) return false;
  return new Set([
    'catalogSourceUnavailable',
    'bundleUnavailable',
    'sourceMissing',
    'catalogGenerationUnavailable',
    'catalogGenerationStateInvalid',
    'catalogGenerationStoreInvalid',
    'catalogStateInvalid',
    'catalogStoreInvalid',
    'configReadFailed',
  ]).has(route.diagnosticCode ?? '');
}

function configUnavailableDiagnostic(
  route: Extract<TuiRoute, { name: 'configUnavailable' }>,
): DiagnosticSummaryViewModel {
  const invalidLayer = (route.invalidStores?.length ?? 0) > 0;
  const memoryExhausted = route.diagnosticCode === 'configValidationMemoryExhausted';
  const invalidLayerLabel = route.invalidStores?.map((store) =>
    store.scope === 'user' ? '个人默认' : '当前项目').join('、');
  return {
    severity: 'error',
    title: invalidLayer ? '设置层无效，已阻止编辑'
      : memoryExhausted ? '设置校验内存不足' : '插件定义或来源不可用',
    userMessage: invalidLayer
      ? '高优先级设置层无效，不能静默使用较低层或默认值。'
      : memoryExhausted ? '配置校验引擎的内存已耗尽，当前不能继续校验设置。'
      : '当前无法取得可信的字段定义，因此不能验证新值。',
    impact: [
      { state: 'blocked', message: invalidLayer
        ? `${invalidLayerLabel}设置层、普通 unset 和渲染都已阻止。`
        : memoryExhausted ? '重新启动 AW 前，不能编辑这个插件的字段设置。'
        : '恢复可信字段定义前，不能编辑这个插件的字段设置。' },
      { state: 'preserved', message: invalidLayer
        ? '较低层或默认值只可作为预览；当前无效层仍保持不变。'
        : '已保存的设置保持不变。' },
    ],
    nextStep: invalidLayer
      ? '确认后重置整个目标设置层；不会创建备份。'
      : memoryExhausted ? '退出并重新启动 AW，然后再次打开设置。'
      : configUnavailableCanRecoverSource(route)
        ? '重新检查来源，然后再次打开设置。'
        : '查看技术详情，确认字段定义不可用的原因。',
    technical: {
      code: safeDiagnosticCode(route.diagnosticCode, 'configUnavailable'),
      stage: safeDiagnosticCode(route.diagnosticStage, 'read-config'),
      context: [
        { key: 'pluginId', value: route.pluginId },
        ...(route.invalidStores
          ? [{ key: 'scope' as const, value: route.invalidStores.map((store) => store.scope).join(',') }]
          : route.layer ? [{ key: route.layer.profile === 'common' ? 'storeEntry' as const : 'platform' as const,
              value: route.layer.profile }] : []),
      ],
      checks: invalidLayer
        ? ['只删除所选 user 或 project 设置层。', '重置后重新读取继承值和默认值。']
        : memoryExhausted ? ['退出并重新启动 AW。', '若问题再次出现，升级 AW 后重试。']
        : ['恢复插件来源和可信插件定义。', '重新检查来源后再次打开设置。'],
    },
  };
}

function sourceDiagnostic(
  sourceId: string,
  state: SourceHealthViewModel['state'] | 'error' | 'checking' | 'update' | 'recovery' | undefined,
  detail: SourceDetailViewModel | undefined,
  generation?: CatalogSourceGenerationViewModel,
  freshness?: CatalogSourceFreshnessViewModel,
): DiagnosticSummaryViewModel | undefined {
  const unavailable = state === 'unavailable' || state === 'error';
  if (generation?.errorCode === 'catalogLogicalIdentityChanged') {
    return {
      severity: 'error',
      title: '来源发布身份已变化',
      userMessage: '待检查内容与当前来源不是同一发布身份。当前状态不能据此判定为健康。',
      impact: [
        { state: 'blocked', message: '不能把待检查内容作为当前来源的更新。' },
        { state: 'degraded', message: '旧 Active 是否仍可用需要单独验证。' },
      ],
      nextStep: '检查来源地址和发布身份，然后编辑来源，或移除后重新添加。',
      technical: {
        code: 'catalogLogicalIdentityChanged',
        stage: 'compare-source-identity',
        sourceId,
        checks: ['核对来源地址、ref 和 logical identity。', '确认后编辑来源，或移除后重新添加。'],
      },
    };
  }
  if (generation?.compatibility?.state === 'unsupported') {
    const { requiredCapabilities, missingCapabilities } = generation.compatibility;
    const missingKnown = missingCapabilities.length > 0;
    return {
      severity: 'error',
      title: '当前目录版本不兼容',
      userMessage: missingKnown
        ? `当前 AW 缺少 ${missingCapabilities.length} 项所需功能支持。`
        : '当前目录版本所需功能无法确认。',
      impact: [
        { state: 'blocked', message: '这个目录版本不能用于浏览、安装或同步。' },
        { state: 'preserved', message: '当前启用版本和已下载内容保持不变。' },
      ],
      nextStep: missingKnown
        ? '升级 AW 到支持所需能力的版本，或修改来源后重新启用。'
        : '检查来源内容和 capability 诊断，再决定修复来源或更新 AW。',
      technical: {
        code: 'awCapabilityUnsupported',
        stage: 'resolve-source',
        sourceId,
        context: [{
          key: 'compatibility',
          value: `required: ${requiredCapabilities.join('、')}; missing: ${missingCapabilities.join('、')}`,
        }],
        checks: missingKnown
          ? ['检查所需和缺少的 Catalog capability。', '升级 AW 后重新加载来源。']
          : ['检查来源的 capability 声明和验证错误。', '确认原因后重新加载来源。'],
      },
    };
  }
  if (!unavailable && freshness?.state === 'checkFailed') {
    return {
      severity: 'warning',
      title: '更新检查失败',
      userMessage: '待检查版本检查失败，但当前目录版本仍可用。',
      impact: [
        { state: 'degraded', message: '当前无法判断是否有更新。' },
        { state: 'preserved', message: '浏览、安装和当前启用版本不受影响。' },
      ],
      nextStep: '返回来源详情并选择“重新检查”。',
      technical: {
        code: safeDiagnosticCode(freshness.errorCode, 'catalogFreshnessCheckFailed'),
        stage: 'probe-source',
        sourceId,
        checks: ['检查来源连接或本地目录。', '返回来源详情并重新检查。'],
      },
    };
  }
  if (freshness?.state === 'incompatible') {
    const activeHealthy = generation?.state === 'ready' && generation.active !== undefined;
    const missingCount = freshness.missingCapabilities?.length ?? 0;
    const missingSummary = missingCount && missingCount > 0
      ? `缺少 ${missingCount} 项待检查版本所需功能`
      : '待检查版本所需功能无法确认';
    return {
      severity: 'error',
      title: '待检查版本不兼容',
      userMessage: activeHealthy
        ? `当前 AW ${missingSummary}。普通更新已阻止；已验证的当前目录版本保持不变。`
        : `当前 AW ${missingSummary}。这个来源没有已验证可用的目录版本。`,
      impact: [
        { state: 'blocked', message: '不能直接切换到这个待检查版本。' },
        ...(activeHealthy ? [{ state: 'preserved' as const, message: '已验证的当前目录版本和插件浏览仍可用。' }] : []),
      ],
      nextStep: missingCount > 0
        ? '升级 AW 到支持待检查版本所需功能的版本，或编辑来源后重新验证。'
        : '检查来源的 capability 声明和安全诊断，再决定修正来源或升级 AW。',
      technical: {
        code: safeDiagnosticCode(freshness.errorCode, 'catalogincompatible'),
        stage: 'compare-candidate',
        sourceId,
        ...(freshness.missingCapabilities?.length ? {
          context: [{ key: 'compatibility' as const, value: freshness.missingCapabilities.join('、') }],
        } : {}),
        checks: missingCount > 0
          ? ['检查缺少的 Catalog capability。', '升级 AW 后执行完整验证。']
          : ['检查来源的 capability 声明。', '查看安全错误代码后重新验证。'],
      },
    };
  }
  if (!unavailable && (freshness?.state === 'versionConflict'
    || freshness?.state === 'rollbackDetected')) {
    return {
      severity: 'error',
      title: freshness.state === 'versionConflict' ? '插件目录版本冲突'
        : '检测到插件目录版本回退',
      userMessage: '普通更新已阻止。当前目录版本保持不变。',
      impact: [
        { state: 'blocked', message: '不能直接切换到这个待检查版本。' },
        { state: 'preserved', message: '当前目录版本和插件浏览仍可用。' },
      ],
      nextStep: '检查待检查版本、来源引用和发布身份后，再决定是否修改来源。',
      technical: {
        code: safeDiagnosticCode(freshness.errorCode, `catalog${freshness.state}`),
        stage: 'compare-candidate',
        sourceId,
        checks: ['检查当前版本和待检查版本。', '检查来源引用和发布身份。'],
      },
    };
  }
  if (!unavailable) return undefined;
  const metadataInvalid = generation?.errorCode === 'catalogGenerationMetadataInvalid';
  return {
    severity: 'error',
    title: '插件来源不可用',
    userMessage: '当前无法读取这个来源。',
    impact: [
      { state: 'blocked', message: '当前不能浏览或安装这个来源中的插件。' },
      { state: 'preserved', message: '已安装插件和已保存设置不会被删除。' },
    ],
    nextStep: metadataInvalid && generation.recoveryEntryPath
      ? '在来源详情中选择“重新下载并修复”。'
      : '在来源详情中重新取得或修复目录版本；如仍失败，请编辑来源地址、路径或引用。',
    technical: {
      code: safeDiagnosticCode(
        generation?.errorCode ?? detail?.errorCode,
        'catalogSourceUnavailable',
      ),
      stage: 'resolve-source',
      sourceId,
      ...(detail?.requestedRef ? { requestedRef: detail.requestedRef } : {}),
      ...(detail?.resolvedCommit ? { resolvedCommit: detail.resolvedCommit } : {}),
      ...(metadataInvalid && generation.recoveryEntryPath
        ? { context: [{ key: 'storeEntry' as const, value: generation.recoveryEntryPath }] }
        : {}),
      checks: metadataInvalid && generation.recoveryEntryPath
        ? [
            `确认损坏条目为 AW_HOME/${generation.recoveryEntryPath}。`,
            '只删除该精确条目，不删除 Catalog store 根或其它 digest。',
            '返回来源详情并选择“重新下载并修复”。',
          ]
        : ['检查 Git URL、ref 或本地目录。', '确认当前终端具备来源授权。', '运行“重新检查来源”验证修复。'],
    },
  };
}

function SemanticRows(props: {
  actions: ActionItem[];
  focus: number;
  kind: SemanticRowKind;
  cards?: boolean;
  columns?: number;
  compact?: boolean;
  offset?: number;
  limit?: number;
}): React.JSX.Element {
  const offset = props.offset ?? 0;
  const actions = props.limit === undefined
    ? props.actions.slice(offset)
    : props.actions.slice(offset, offset + props.limit);
  return (
    <Box flexDirection="column">
      {actions.map((action, visibleIndex) => {
        if (action.role === 'navigation') return null;
        const index = visibleIndex + offset;
        // The legacy label suffix is display metadata, never an action or permission lookup.
        const keyHint = action.label.match(/ \[([a-z/?])\]$/u);
        const rowProps = {
          title: keyHint ? action.label.slice(0, -keyHint[0].length) : action.label,
          keyHint: keyHint?.[1],
          description: action.description,
          meta: action.meta ?? (props.compact ? action.disabled : undefined),
          status: action.status,
          disabled: action.disabled,
          focused: index === props.focus,
          compact: props.compact,
        };
        if (props.cards) return <ObjectCardRow key={`${action.label}:${index}`}
          width={props.columns ?? 58} title={action.label}
          description={action.disabled ?? action.description ?? ''} meta={action.meta}
          sourceLabel={action.sourceLabel} maxDescriptionRows={action.maxDescriptionRows}
          tags={action.tags} focused={index === props.focus}
          compact={props.compact} />;
        if (props.kind === 'section') return <SectionRow key={`${action.label}:${index}`} {...rowProps} />;
        if (props.kind === 'choice') {
          return <ChoiceRow key={`${action.label}:${index}`} {...rowProps} selected={Boolean(action.selected)} />;
        }
        if (props.kind === 'toggle') {
          return <ToggleRow key={`${action.label}:${index}`} {...rowProps} selected={Boolean(action.selected)} />;
        }
        if (props.kind === 'action') return <ActionRow key={`${action.label}:${index}`} {...rowProps} />;
        return <TaskRow key={`${action.label}:${index}`} {...rowProps} />;
      })}
    </Box>
  );
}

function SequenceRows(props: {
  actions: ActionItem[];
  itemCount: number;
  focus: number;
  scrollOffset: number;
  columns: number;
  rowBudget: number;
  compact: boolean;
  cards?: boolean;
  inactive?: boolean;
  wrapValues?: boolean;
  skillRows?: boolean;
  configPage?: number;
}): React.JSX.Element {
  const configLines = (action: ActionItem): string[] => [
    ...wrapConsoleText(`${action.label}${action.meta ? ` · ${action.meta}` : ''}`, Math.max(1, props.columns - 2)),
    ...(action.description ? wrapConsoleText(action.description, Math.max(1, props.columns - 2)) : []),
  ];
  const viewport = rowViewport({
    rowHeights: props.actions.map((action, index) => action.role === 'navigation' ? 0 : index < props.itemCount
      ? action.configTile ? configTileHeight({ width: props.columns, ...action.configTile,
          focused: !props.inactive && index === props.focus, bodyRows: Math.max(1, props.rowBudget - 3) })
        : props.skillRows ? 2 + (action.exception ? 1 : 0)
        : props.wrapValues ? configLines(action).length : props.cards ? objectCardRowLayout({
          width: props.columns, description: action.disabled ?? action.description ?? '',
          meta: action.meta, sourceLabel: action.sourceLabel, maxDescriptionRows: action.maxDescriptionRows,
          hasTags: action.tags !== undefined, compact: props.compact,
        }).height : action.description ? 2 : 1
      : 1),
    focus: props.focus, requestedOffset: props.scrollOffset, rowBudget: props.rowBudget,
  });
  return <ContentViewport>
    {props.actions.slice(viewport.offset, viewport.offset + viewport.limit).map((action, visibleIndex) => {
      if (action.role === 'navigation') return null;
      const index = viewport.offset + visibleIndex;
      const focused = !props.inactive && index === props.focus;
      if (index < props.itemCount && action.configTile) return <ConfigTile key={action.configKey}
        width={props.columns} title={action.label} focused={focused} {...action.configTile}
        bodyRows={Math.max(1, props.rowBudget - 3)} page={focused ? props.configPage : 1} />;
      if (index < props.itemCount && props.skillRows) return <Box key={action.actionId ?? action.label}
        flexDirection="column" backgroundColor={focused ? tuiTheme.colors.selectionBackground : undefined}>
        <Text bold={focused} color={tuiTheme.roles.primaryValue} wrap="truncate-end">{focused ? '›' : ' '} [{action.selected ? 'x' : ' '}] {action.label}</Text>
        <Text color={tuiTheme.roles.secondary} wrap="truncate-end">    {action.description || '暂无简介'}</Text>
        {action.exception ? <Text color={tuiTheme.roles.warning} wrap="truncate-end">    ! {action.exception}</Text> : null}
      </Box>;
      if (index < props.itemCount && props.wrapValues) return <Box key={action.configKey ?? action.label} flexDirection="column">
        {configLines(action).map((line, lineIndex) => <Text key={lineIndex} bold={focused && lineIndex === 0}
          color={action.status === 'error' ? 'red' : undefined}>{lineIndex === 0 ? focused ? '› ' : '  ' : '  '}{line}</Text>)}
      </Box>;
      return index < props.itemCount && props.cards
        ? <ObjectCardRow key={action.actionId ?? action.pluginId ?? action.label}
            width={props.columns}
            title={`${action.selected === undefined ? '' : action.selected ? '[x] ' : '[ ] '}${action.label}`}
            description={action.disabled ?? action.description ?? ''} meta={action.meta}
            sourceLabel={action.sourceLabel} maxDescriptionRows={action.maxDescriptionRows}
            tags={action.tags} focused={focused} compact={props.compact} />
        : <SemanticRows key={action.actionId ?? action.label} actions={[action]}
            focus={focused ? 0 : -1} kind={index < props.itemCount ? 'section' : 'action'}
            compact={index >= props.itemCount} />;
    })}
  </ContentViewport>;
}

function PluginRows(props: {
  columns: number;
  rows: PluginListRowViewModel[];
  focus: number;
  viewport: RowViewport;
  active: boolean;
}): React.JSX.Element {
  return (
    <Box flexDirection="column">
      {props.rows.slice(props.viewport.offset, props.viewport.offset + props.viewport.limit)
        .map((row, visibleIndex) => row.menuAction ? (
          <TaskRow
            key={row.pluginId}
            title={row.name}
            description={row.description}
            meta={row.statusLabel}
            status={row.status}
            focused={props.active && props.viewport.offset + visibleIndex === props.focus}
            compact
          />
        ) : (
          <PluginListRow
            width={props.columns}
            key={row.pluginId}
            name={row.name}
            sourceLabel={row.sourceLabel}
            description={row.description}
            attention={row.attention}
            placementSummary={row.placementSummary}
            tags={row.tags}
            statusLabel={row.statusLabel}
            status={row.status}
            focused={props.active && props.viewport.offset + visibleIndex === props.focus}
            anchored={!props.active && props.viewport.offset + visibleIndex === props.focus}
          />
        ))}
    </Box>
  );
}

function IssueTechnicalDetails(props: {
  details: UserIssueViewModel['technicalDetails'];
  compact: boolean;
}): React.JSX.Element | null {
  const visible = props.details.slice(0, props.compact ? 1 : 2);
  if (visible.length === 0) return null;
  const hidden = props.details.length - visible.length;
  return <TechnicalDetails>{visible.flatMap((detail, index) => [
    <StaticRow key={`${detail.code}:${index}:code`} title={detail.code} compact />,
    <StaticRow
      key={`${detail.code}:${index}:message`}
      title={detail.message}
      meta={index === visible.length - 1 && hidden > 0 ? `另有 ${hidden} 项` : undefined}
      compact
    />,
  ])}</TechnicalDetails>;
}

interface ConfigTab {
  id: string;
  label: string;
  count: number;
  kind: 'group' | 'presets';
}

function configTabs(page: ConfigPageViewModel): ConfigTab[] {
  return [
    ...page.groups.filter((group) => group.fields.length > 0).map((group) => ({
      id: group.id,
      label: group.title,
      count: group.fields.length,
      kind: 'group' as const,
    })),
    ...(page.presets.length > 0
      ? [{ id: '@presets', label: '快速方案', count: page.presets.length, kind: 'presets' as const }]
      : []),
  ];
}

function placementStatus(placement: PlatformPlacementSummary): {
  value: string;
  status: ActionItem['status'];
  description: string;
} {
  if (placement.state === 'notInstalled') {
    return { value: '未添加', status: 'muted', description: '选择使用位置后添加' };
  }
  if (placement.state === 'blocked') {
    return { value: '无法添加', status: 'error', description: '输出冲突；不会覆盖或删除占用内容' };
  }
  if (placement.state === 'scopeConflict') {
    return { value: '位置冲突', status: 'warning', description: '需要先处理两个安装位置' };
  }
  if (placement.blockingReason === 'artifactCollision') {
    return { value: '输出冲突', status: 'error', description: '只允许查看或安全移除受管内容' };
  }
  const current = placement.actualScopes?.map(scopeLabel).join('+') || '未启用';
  const state = placement.actualState === 'needsSync' ? '需要同步'
    : placement.actualState === 'blocked' ? '已阻断'
      : placement.health === 'ready' ? '可用'
        : placement.health === 'incomplete' ? '需要处理' : '不可用';
  return {
    value: placement.desiredScopes?.length
      ? `已保存 ${placement.desiredScopes.map(scopeLabel).join('+')} · 当前 ${current} · ${state}`
      : `当前 ${current} · ${state}`,
    status: placement.actualState === 'blocked' ? 'error' : placement.health === 'ready' ? 'success' : placement.health === 'incomplete' ? 'warning' : 'error',
    description: placement.actualState === 'needsSync' ? '已保存的使用设置与当前安装不同；可安全同步'
      : placement.actualState === 'blocked' ? '当前有安全阻断；查看恢复路径'
          : placement.health === 'ready' ? '当前检查正常' : '查看影响和建议操作',
  };
}

function dependencyStatus(item: PluginDependencyItemViewModel): {
  value: string;
  status: ActionItem['status'];
} {
  if (item.aggregateStatus === 'ready') return { value: '已可用', status: 'success' };
  if (item.aggregateStatus === 'notInstalled') return { value: '未添加', status: 'muted' };
  if (item.aggregateStatus === 'needsAttention') return { value: '需要处理', status: 'warning' };
  return { value: '不可用', status: 'error' };
}

function dependencyPlacementLabel(item: PluginDependencyItemViewModel): string {
  const aggregate = dependencyStatus(item);
  const installed = item.placements.filter((entry) => entry.state === 'installed');
  const modern = installed.filter((entry) => entry.state === 'installed'
    && (entry.desiredScopes !== undefined || entry.actualState !== undefined));
  if (modern.length > 0) {
    return modern.map((entry) => {
      if (entry.state !== 'installed') return '';
      const desired = entry.desiredScopes?.map(scopeLabel).join('+') || scopeLabel(entry.scope);
      const actualScopes = entry.actualScopes?.map(scopeLabel) ?? [];
      const actual = actualScopes.join('+') || '未启用';
      const state = entry.actualState === 'needsSync' ? '需同步'
        : entry.actualState === 'blocked' ? '已阻断'
            : entry.actualState === 'ready' ? '可用' : aggregate.value;
      return `${platformLabel(entry.platform)} · 已保存 ${desired} · 当前 ${actual} · ${state}`;
    }).join(' | ');
  }
  if (item.aggregateStatus !== 'ready') return aggregate.value;
  const ready = installed.filter((entry) => entry.state === 'installed' && entry.health === 'ready');
  const scopes = new Set(ready.map((entry) => entry.state === 'installed' ? entry.scope : undefined));
  return scopes.size === 1 && ready[0]?.state === 'installed'
    ? `${scopeLabel(ready[0].scope)} · ${aggregate.value}`
    : aggregate.value;
}

function dependentTargetLabel(item: PluginDependencyItemViewModel): string {
  const consumer = item.placementReferences?.[0]?.consumer;
  return consumer
    ? `${platformLabel(consumer.platform)} · ${scopeLabel(consumer.scope)}`
    : dependencyPlacementLabel(item);
}

function dependencyRelationDescription(item: PluginDependencyItemViewModel): string {
  if (item.relation === 'dependent') return '使用这个依赖的插件';
  const requiredBy = item.requiredBy.map((entry) => entry.displayName).join('、');
  return `${item.relation === 'direct' ? '直接依赖' : '间接依赖'}${requiredBy ? ` · ${requiredBy} 需要它` : ''}`;
}

function dependencyEvidenceLines(
  row: DependencyGraphRow,
  subject: ReturnType<TuiController['getPluginDetailSubject']>,
): string[] {
  const references = row.edge?.availablePlacementReferences ?? [];
  const placementLines = subject?.placements.map((placement) =>
    `安装位置 · ${placement.agent ? agentLabel(placement.agent)
      : placement.platform ? platformLabel(placement.platform) : '目标'}${placement.delivery ? ` · ${placement.delivery === 'native' ? '原生' : 'Skills'}` : ''} · ${scopeLabel(placement.scope)} · 实际安装版本 ${placement.installedVersion ?? '未确认'} · 观察 ${placement.observation === 'unknown' ? '未确认' : '已检查'}`) ?? [];
  const referenceLines = (reference: typeof references[number]): string[] => [
    `consumer · ${reference.consumer.pluginId}`,
    `consumer · platform=${platformLabel(reference.consumer.platform)} · scope=${reference.consumer.scope}`,
    `consumer · project=${reference.consumer.project ?? 'none'}`,
    `dependency · ${reference.dependency.pluginId}`,
    `dependency · platform=${platformLabel(reference.dependency.platform)} · scope=${reference.dependency.scope}`,
    `dependency · project=${reference.dependency.project ?? 'none'}`,
  ];
  const availablePath = row.relationship === 'directAvailable'
    || row.relationship === 'indirectAvailable';
  return [
    `pluginId · ${row.pluginId}`,
    `目录版本 · ${subject?.catalogVersion ?? '未确认'}`,
    ...(placementLines.length ? placementLines : ['安装位置 · 本次无位置事实']),
    `relationship · ${row.relationship}`,
    `图路径 · ${row.pathPluginIds.join(' → ')}`,
    `直接边声明 · ${row.edge?.declared ? '已声明' : '未确认'}`,
    `直接边已验证位置 · ${references.length} 个`,
    ...references.flatMap((reference, index) => [
      `直接边引用 ${index + 1}`,
      ...referenceLines(reference),
    ]),
    ...(availablePath && row.pathReferences.length
      ? row.pathReferences.flatMap((path, index) => [
        `连续已验证路径 ${index + 1} · ${path.length} 段`,
        ...path.flatMap((reference, hop) => [
          `连续路径 ${index + 1} · 第 ${hop + 1} 段`,
          ...referenceLines(reference),
        ]),
      ])
      : ['连续路径 · 未验证']),
  ];
}

function isCatalogSourcesBootstrapFlow(snapshot: TuiControllerSnapshot): boolean {
  const route = snapshot.router.current.route;
  if (route.name === 'reviewPreparing') {
    return snapshot.reviewPreparation?.operationKind === 'catalogSourcesRecovery';
  }
  if (route.name === 'review' || route.name === 'progress') {
    return snapshot.activeReview?.operationKind === 'catalogSourcesRecovery';
  }
  return route.name === 'result'
    && snapshot.result !== undefined
    && 'operationKind' in snapshot.result
    && snapshot.result.operationKind === 'catalogSourcesRecovery';
}

function isOperationHistoryRoute(route: TuiRoute): boolean {
  return route.name === 'operationHistory'
    || route.name === 'operationDiagnostic'
    || route.name === 'operationReportPreview';
}

function operationTargetStateLabel(
  state: 'completed' | 'kept' | 'failed' | 'skipped',
): { label: string; status: ActionItem['status'] } {
  const labels: Record<typeof state, { label: string; status: NonNullable<ActionItem['status']> }> = {
    completed: { label: '已完成', status: 'success' },
    kept: { label: '已保留', status: 'success' },
    failed: { label: '失败', status: 'error' },
    skipped: { label: '未执行 · 依赖未完成', status: 'warning' },
  };
  return labels[state];
}

function reviewSymbol(change: OperationReviewChange): string {
  return { add: '+', change: '~', remove: '−', keep: '✓', warning: '!' }[change.kind];
}

function isTechnicalReviewGroup(group: OperationReviewChange['group']): boolean {
  return group === 'projectIntent' || group === 'userIntent' || group === 'sharedCodexNative'
    || group === 'userActivation' || group === 'projectActivation'
    || group === 'awExtensions' || group === 'runtime';
}

function currentPlugin(controller: TuiController, route: TuiRoute): PluginListItemViewModel | undefined {
  return 'pluginId' in route ? controller.getPluginOverview(route.pluginId) : undefined;
}

export function resolveConsoleV4ScreenId(
  snapshot: TuiControllerSnapshot,
  controller: TuiController,
  overlay?: Overlay,
  tooSmall = false,
  searchMode = false,
): ConsoleV4ScreenId {
  if (tooSmall) return 'G05';
  if (overlay === 'help') return 'G03';
  if (overlay === 'discard' || overlay === 'sessionNavigation') return 'G04';
  if (snapshot.phase !== 'ready' && !isCatalogSourcesBootstrapFlow(snapshot)
    && !isOperationHistoryRoute(snapshot.router.current.route)) return 'G01';
  return resolveRouteScreenId(snapshot.router.current.route, {
    snapshot,
    controller,
    searchMode,
  });
}

export interface ConsoleExitRequest {
  code: number;
  reason: 'user' | 'initialError' | 'completed' | 'partial' | 'blocked' | 'stale' | 'interrupted';
}

export function ConsoleAppV4(props: {
  controller: TuiController;
  size?: { columns: number; rows: number };
  onExit?: (request: ConsoleExitRequest) => void;
  onScreenChange?: (screen: ConsoleV4ScreenId) => void;
  ownsController?: boolean;
  pendingSessionNavigation?: SessionNavigation;
  pendingSessionNavigationDrafts?: ExternalDraftState[];
  onSessionNavigation?: (
    navigation: SessionNavigation,
    options?: { discardDrafts?: boolean; draftConfirmation?: ExternalDraftState[] },
  ) => Promise<SessionNavigationResult>;
  onCancelPendingSessionNavigation?: () => boolean;
}): React.JSX.Element {
  const windowSize = useWindowSize();
  const size = props.size ?? windowSize;
  const policy = resolveTuiSizePolicy(size.columns, size.rows);
  const [snapshot, setSnapshot] = useState(() => props.controller.snapshot);
  const [overlay, setOverlay] = useState<Overlay>();
  const [overlayFocus, setOverlayFocus] = useState(0);
  const [helpPage, setHelpPage] = useState(1);
  const [operationConfirmation, setOperationConfirmation] = useState<OperationConfirmationOverlay>();
  const [sourceTransportOverlay, setSourceTransportOverlay] = useState<SourceTransportOverlay>();
  const [scopedFlow, setScopedFlow] = useState<ScopedUiFlow>();
  const [guidedSetup, setGuidedSetup] = useState<{ target: GuidedConfigTarget; flowId: string; request?: ScopedRecoveryRequest }>();
  const [guidedBadges, setGuidedBadges] = useState<Record<string, string>>({});
  const [guidedNotice, setGuidedNotice] = useState<string>();
  const [guidedBusy, setGuidedBusy] = useState(false);
  const guidedTouched = useRef(new Set<string>());
  const guidedPrefillKey = useRef<string | undefined>(undefined);
  const guidedAbort = useRef<AbortController | undefined>(undefined);

  const [agentSettings, setAgentSettings] = useState<AgentSettings>();
  const [agentSettingsError, setAgentSettingsError] = useState<string>();
  const [agentWelcome, setAgentWelcome] = useState(false);
  const [agentWelcomeFocus, setAgentWelcomeFocus] = useState(0);
  const [configSavedFocus, setConfigSavedFocus] = useState(0);
  const agentWelcomeSeen = useRef(false);
  const scopedFlowToken = useRef(0);
  const scopedFlowBusy = useRef(false);
  const scopedSelected = useRef<Record<string, string[]>>({});
  const scopedActiveRoot = useRef<Record<string, string>>({});
  const scopedPageContext = useRef<Record<string, TuiPageContext>>({});
  const [, setScopedSelectionRevision] = useState(0);
  const [scopedDiscardIntent, setScopedDiscardIntent] = useState<'close' | 'home' | 'reload' | 'exit'>();
  const scopedStatusRequested = useRef<Record<string, boolean>>({});
  const [splitTaskReview, setSplitTaskReview] = useState<SplitTaskContext>();
  const [discardForExit, setDiscardForExit] = useState(false);
  const [discardForSessionNavigation, setDiscardForSessionNavigation] = useState<SessionNavigation>();
  const [discardDraftConfirmation, setDiscardDraftConfirmation] = useState<ExternalDraftState[]>();
  const [focus, setFocus] = useState(0);
  const [graphEvidenceOpen, setGraphEvidenceOpen] = useState(false);
  const [graphPortableSelectionOpen, setGraphPortableSelectionOpen] = useState(false);
  const actionJumpAnchor = useRef<{ routeKey: string; index: number; entityId?: string } | undefined>(undefined);
  const detailActionAnchor = useRef<{ routeKey: string; signature: string; actionId?: string } | undefined>(undefined);
  const [searchCursor, setSearchCursor] = useState(0);
  const [scrollOffset, setScrollOffset] = useState(0);
  const [searchFocus, setSearchFocus] = useState(false);
  const [query, setQuery] = useState(
    snapshot.router.current.context.query ?? '',
  );
  const [installFilter, setInstallFilter] = useState<PluginInstallFilter>(
    snapshot.router.current.context.installFilter
      ?? (snapshot.router.current.route.name === 'pluginList'
        && snapshot.router.current.route.mode === 'installed' ? 'installed' : 'all'),
  );
  const [scope, setScope] = useState<Scope>('user');
  const [, setSelectedTargets] = useState<PlatformName[]>([]);
  const [, setInstallPlatformScopes] = useState<Partial<Record<PlatformName, Scope>>>({});
  const [uninstallTargetKeys, setUninstallTargetKeys] = useState<string[]>([]);
  const [technicalRouteKey, setTechnicalRouteKey] = useState<string>();
  const [exitAfterBusy, setExitAfterBusy] = useState(false);
  const [exitAfterPreparation, setExitAfterPreparation] = useState(false);
  const [, setClockTick] = useState(0);
  const [dirty, setDirty] = useState(false);
  const [configPage, setConfigPage] = useState<ConfigPageViewModel>();
  const [configLayerInfo, setConfigLayerInfo] = useState<Pick<ConfigPageViewModel, 'pluginId' | 'context' | 'configurableLayers' | 'residualLayers'> & { revision: number }>();
  const [configLayerPages, setConfigLayerPages] = useState<Partial<Record<ConfigProfileKey, ConfigPageViewModel>>>({});
  const [configDrafts, setConfigDrafts] = useState<Partial<Record<ConfigProfileKey, ConfigLayerDraft>>>({});
  const [referenceContexts, setReferenceContexts] = useState<Partial<Record<ConfigProfileKey, ConfigReferenceContext>>>({});
  const [configReadRevision, setConfigReadRevision] = useState(0);
  const [referenceContextError, setReferenceContextError] = useState<string>();
  const [configCandidate, setConfigCandidate] = useState<ConfigCandidate>();
  const [configSaveState, setConfigSaveState] = useState<ConfigSaveState>();
  const [arrayDrafts, setArrayDrafts] = useState<Record<string, ConfigArrayDraft & { evidence?: ConfigEditEvidence }>>({});
  const [arrayToolsOpen, setArrayToolsOpen] = useState(false);
  const [arrayToolFocus, setArrayToolFocus] = useState(0);
  const [objectDrafts, setObjectDrafts] = useState<Record<string, PluginConfigObject>>({});
  const [changedObjectDraftKeys, setChangedObjectDraftKeys] = useState<string[]>([]);
  const [objectError, setObjectError] = useState<string>();
  const [nestedPropertyRevision, setNestedPropertyRevision] = useState<string>();
  const [objectVariantPreview, setObjectVariantPreview] = useState<{
    routeKey: string;
    variantSwitch: boolean;
    value: PluginConfigObject;
    removed: Array<{ property: string; value: PluginConfigObject[string] }>;
  }>();
  const [inputValue, setInputValue] = useState('');
  const [inputError, setInputError] = useState<string>();
  const [configActionError, setConfigActionError] = useState<string>();
  const [actionError, setActionError] = useState<string>();
  const [copyFeedback, setCopyFeedback] = useState<{ routeKey: string; message: string }>();
  const [configResetAvailability, setConfigResetAvailability] = useState<Partial<Record<
    ConfigProfileKey,
    Awaited<ReturnType<TuiController['getConfigResetAvailability']>>
  >>>({});
  const [sourceDraft, setSourceDraft] = useState<SourceDraft>();
  const [batchDraft, setBatchDraft] = useState<BatchDraft>();
  const batchSelectionAnchor = useRef<{
    frameId: string; pluginId: string; index: number; scrollOffset: number;
  } | undefined>(undefined);
  const [batchTargetOffset, setBatchTargetOffset] = useState(0);
  const [configCardPage, setConfigCardPage] = useState<{ key: string; page: number }>();
  const [contentReader, setContentReader] = useState<{
    pluginId: string; itemId?: string; returnLineOffset: number;
  }>();
  const [portableResultDetailOpen, setPortableResultDetailOpen] = useState(false);
  const [portableResultDetailOffset, setPortableResultDetailOffset] = useState(0);
  const [portableRecheckBusy, setPortableRecheckBusy] = useState(false);
  const portableResultDetailPairKey = useRef<string | undefined>(undefined);
  const portableResultDetailReturnFocus = useRef(0);
  const [expandedDependencyPluginIds, setExpandedDependencyPluginIds] = useState<Set<string>>();
  const [sourceInput, setSourceInput] = useState('');
  const [sourceInputError, setSourceInputError] = useState<string>();
  const [pendingReviewIntent, setPendingReviewIntent] = useState<OperationIntent>();
  const pendingReviewIntentRef = useRef<OperationIntent | undefined>(undefined);
  const pendingActionFocus = useRef<string | undefined>(undefined);
  const [scriptTimeoutInput, setScriptTimeoutInput] = useState(String(SCRIPT_TIMEOUT_DEFAULT_MS));
  const [scriptTimeoutError, setScriptTimeoutError] = useState<string>();
  const [sourceReferenceSummary, setSourceReferenceSummary] = useState<Awaited<ReturnType<TuiController['inspectSourceRemoval']>>>();
  const [catalogStoreStatus, setCatalogStoreStatus] = useState<CatalogStoreStatusResult>();
  const [catalogStoreError, setCatalogStoreError] = useState(false);
  const [catalogStoreRefresh, setCatalogStoreRefresh] = useState(0);
  const [sourceDependenciesExpanded, setSourceDependenciesExpanded] = useState(false);
  const [portableAgentInput, setPortableAgentInput] = useState('');
  const [portableSelectionView, setPortableSelectionView] = useState<'all' | 'selected'>('all');
  const [portableToolsOpen, setPortableToolsOpen] = useState(false);
  const [portableEmptySelectionOpen, setPortableEmptySelectionOpen] = useState(false);
  const [reportSaveMode, setReportSaveMode] = useState(false);
  const [reportSavePath, setReportSavePath] = useState('');
  const [reportSaveResult, setReportSaveResult] = useState<string>();
  const [reportSaveError, setReportSaveError] = useState<string>();
  const [draftOwner, setDraftOwner] = useState<string>();
  const dynamicMenuFocus = useRef<DynamicMenuFocus | undefined>(undefined);
  const pluginListFocusId = useRef<string | undefined>(undefined);
  const listFocusAnchor = useRef<{ frameId: string; ids: string; entityId?: string } | undefined>(undefined);
  const dependencyGraphContexts = useRef(new Map<string, DependencyGraphSessionContext>());
  const externalDraftRevision = useRef({ config: 0, source: 0, batch: 0 });
  const previousExternalDraftValues = useRef({
    configDrafts, configCandidate, arrayDrafts, objectDrafts, changedObjectDraftKeys, nestedPropertyRevision, objectVariantPreview, sourceDraft, batchDraft,
  });
  const externalDraftFlowIds = useRef(new Map<string, string>());
  const configOverviewAnchors = useRef(new Map<string, { overviewFrameId: string; flowId?: string }>());
  const suspendedConfigDrafts = useRef(new Map<string, SuspendedConfigDraft>());
  const referenceLeafDrafts = useRef(new Map<string, ConfigLeafEditorDraft>());
  const exitSent = useRef(false);
  const operationBusy = useRef(false);
  const route = snapshot.router.current.route;
  useEffect(() => {
    if (snapshot.phase !== 'ready') return;
    let active = true;
    void props.controller.readAgentSettings().then((settings) => {
      if (!active) return;
      setAgentSettings(settings); setAgentSettingsError(undefined);
      if (!agentWelcomeSeen.current && settings.preferences.targets.length === 0
        && !props.controller.snapshot.router.current.route.name.startsWith('config')) {
        agentWelcomeSeen.current = true; setAgentWelcome(true);
      }
    }).catch(() => { if (active) setAgentSettingsError('无法读取 Agent 设置'); });
    return () => { active = false; };
  }, [props.controller, snapshot.phase]);
  useEffect(() => {
    if (route.name !== 'intentInventory' || scopedStatusRequested.current[route.scope]) return;
    scopedStatusRequested.current[route.scope] = true;
    void props.controller.refreshScopedInventory(route.scope);
  }, [props.controller, route.name, route.name === 'intentInventory' ? route.scope : '']);
  const platformFacts = route.name === 'platform'
    ? props.controller.getPluginDetailSubject(route.pluginId)?.placements
      .filter((entry) => entry.platform === route.platform) ?? []
    : [];
  const platformContext = snapshot.router.current.context;
  const platformSelectedScope = route.name === 'platform'
    && platformFacts.some((entry) => entry.scope === platformContext.platformSelectedScope)
    ? platformContext.platformSelectedScope : undefined;
  if (route.name === 'configFields') {
    configOverviewAnchors.current.set(route.pluginId, {
      overviewFrameId: snapshot.router.currentFrameId,
      ...(snapshot.router.currentFlowId ? { flowId: snapshot.router.currentFlowId } : {}),
    });
  }
  const configDraftCount = Object.values(configDrafts).reduce((count, draft) => {
    return count + Object.keys(draft?.updates ?? {}).length + (draft?.removes.length ?? 0);
  }, 0);
  const editingProfile = 'layer' in route && route.layer ? route.layer.profile : undefined;
  const configContext = 'layer' in route && route.layer ? route.layer.context ?? 'user' : 'user';
  const draftUpdates = editingProfile ? configDrafts[editingProfile]?.updates ?? {} : {};
  const definition = routeDefinition(route);
  const rendererFamily = definition.rendererFamily;
  const routeKey = JSON.stringify(route);
  const showTechnical = technicalRouteKey === routeKey;
  const setShowTechnical = (next: boolean | ((current: boolean) => boolean)): void => {
    const visible = typeof next === 'function' ? next(showTechnical) : next;
    setTechnicalRouteKey(visible ? routeKey : undefined);
  };
  const resetRootUiState = (): void => {
    setFocus(0);
    setScrollOffset(0);
    setSearchFocus(false);
    setQuery('');
    setShowTechnical(false);
    setSourceDependenciesExpanded(false);
    setBatchTargetOffset(0);
  };
  const plugin = currentPlugin(props.controller, route);
  const detailSubject = route.name === 'pluginDetail'
    ? props.controller.getPluginDetailSubject(route.pluginId) : undefined;
  const issue = route.name === 'issueDetail'
    ? props.controller.listUserIssues().find((entry) => entry.issueId === route.issueId)
    : undefined;
  const busy = route.name === 'progress';
  const preparationRunning = route.name === 'reviewPreparing'
    && snapshot.reviewPreparation?.state === 'running';
  useEffect(() => {
    if (route.name !== 'pluginDependencyNode' || route.view === 'references') return;
    props.controller.replace({ name: 'pluginDetail', pluginId: route.nodePluginId });
  }, [props.controller, route.name,
    route.name === 'pluginDependencyNode' ? route.nodePluginId : '',
    route.name === 'pluginDependencyNode' ? route.view : '']);
  useEffect(() => {
    if (route.name !== 'platform') return;
    const selected = snapshot.router.current.context.platformSelectedScope;
    if (!snapshot.router.current.context.platformSelectionInitialized) {
      props.controller.updatePageContext({
        platformSelectionInitialized: true,
        platformSelectedScope: platformFacts.length === 1 ? platformFacts[0]!.scope : undefined,
      });
    } else if (selected && !platformFacts.some((entry) => entry.scope === selected)) {
      props.controller.updatePageContext({ platformSelectedScope: undefined });
      setActionError('已选位置不再存在；请重新选择位置。');
    }
  }, [props.controller, route.name, route.name === 'platform' ? route.pluginId : '',
    route.name === 'platform' ? route.platform : '', snapshot.viewModel,
    snapshot.router.current.context.platformSelectionInitialized,
    snapshot.router.current.context.platformSelectedScope,
    platformFacts.map((entry) => entry.scope).join('\0')]);
  useEffect(() => {
    if (!busy) return;
    const timer = setInterval(() => setClockTick((value) => value + 1), 1_000);
    return () => clearInterval(timer);
  }, [busy, route.name === 'progress' ? route.operationId : '']);
  useEffect(() => {
    setPortableResultDetailOpen(false);
    setPortableResultDetailOffset(0);
    portableResultDetailPairKey.current = undefined;
  }, [route.name, route.name === 'result' ? route.operationId : '']);
  const tooSmall = policy.mode === 'too-small';
  const requestExit = (request: ConsoleExitRequest): void => {
    if (exitSent.current) return;
    exitSent.current = true;
    props.onExit?.(request);
  };

  useEffect(() => {
    const unsubscribe = props.controller.subscribe(setSnapshot);
    if (props.controller.snapshot.phase === 'idle') {
      void props.controller.load().catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') return;
        props.controller.recordUiFailure(error, { code: 'tuiLoadFailed', stage: 'ui-load' });
      });
    }
    return () => {
      unsubscribe();
      if (props.ownsController) props.controller.dispose();
    };
  }, [props.controller, props.ownsController]);
  useEffect(() => {
    if (route.name !== 'pluginContent' || snapshot.phase !== 'ready') return;
    void props.controller.loadPluginContent(route.pluginId);
  }, [props.controller, snapshot.phase, route.name === 'pluginContent' ? route.pluginId : undefined]);
  useEffect(() => {
    if (!exitAfterBusy || !snapshot.result) return;
    const state = snapshot.result.state;
    requestExit({
      code: state === 'blocked' || state === 'partial' ? 1 : 0,
      reason: state === 'blocked' ? 'blocked' : state === 'partial' ? 'partial'
        : state === 'stale' ? 'stale' : 'completed',
    });
  }, [exitAfterBusy, snapshot.result]);
  useEffect(() => {
    if (!exitAfterPreparation || preparationRunning) return;
    requestExit({
      code: snapshot.reviewPreparation?.state === 'failed' ? 1 : 0,
      reason: snapshot.reviewPreparation?.state === 'failed' ? 'blocked' : 'user',
    });
  }, [exitAfterPreparation, preparationRunning, snapshot.reviewPreparation?.state]);
  useEffect(() => {
    if (route.name !== 'result'
      || !snapshot.result
      || (snapshot.result.state !== 'succeeded' && snapshot.result.state !== 'partial')
      || !snapshot.result.operationKind) return;
    if (snapshot.result.operationKind === 'configSaveBatch') {
      const savedProfiles = new Set(snapshot.result.summary.configGroups
        ?.filter((group) => group.configSaved).map((group) => group.platform ?? 'common') ?? []);
      const nextDrafts = Object.fromEntries(Object.entries(configDrafts)
        .filter(([profile]) => !savedProfiles.has(profile as ConfigProfileKey))
        .map(([profile, draft]) => [profile, draft.editEvidence ? { ...draft, editEvidence: Object.fromEntries(
          Object.entries(draft.editEvidence).map(([key, evidence]) => [key, {
            ...evidence, storeDigests: {},
          }]),
        ) } : draft]));
      setConfigDrafts(nextDrafts);
      setDirty(Object.keys(nextDrafts).length > 0);
      setConfigCandidate(undefined);
      setObjectDrafts({});
      setArrayDrafts({});
      setChangedObjectDraftKeys([]);
      setObjectError(undefined);
    } else if (snapshot.result.operationKind === 'configSave'
      || snapshot.result.operationKind === 'configReset') {
      const completedProfile = snapshot.result.summary.configPlatform ?? 'common';
      const preserveAll = snapshot.result.operationKind === 'configSave'
        && snapshot.result.summary.configRetryApply === true;
      const nextDrafts = { ...configDrafts };
      if (!preserveAll) delete nextDrafts[completedProfile];
      setConfigDrafts(nextDrafts);
      setDirty(Object.keys(nextDrafts).length > 0);
      setConfigCandidate(undefined);
      setObjectDrafts({});
      setArrayDrafts({});
      setChangedObjectDraftKeys([]);
      setObjectError(undefined);
    }
    if ((snapshot.result.operationKind === 'sourceMutation'
      || snapshot.result.operationKind === 'catalogGeneration') && sourceDraft) {
      setSourceDraft(undefined);
      setDirty(configDraftCount + changedObjectDraftKeys.length > 0);
    }
  }, [
    route.name,
    snapshot.result?.operationId,
    snapshot.result?.state,
    snapshot.result?.operationKind,
  ]);
  useEffect(() => {
    if (route.name !== 'result' || snapshot.result?.operationKind !== 'pluginWriteBatch') return;
    setBatchDraft(undefined);
    setDirty(false);
  }, [route.name, snapshot.result?.operationKind]);
  useEffect(() => {
    if (route.name !== 'result'
      || snapshot.result?.state !== 'succeeded'
      || snapshot.result.operationKind !== 'pluginWriteTask'
      || !('returnRoute' in snapshot.result)
      || snapshot.result.returnRoute?.name !== 'pluginWriteTask'
      || snapshot.result.returnRoute.goal !== snapshot.result.summary.task?.goal
      || snapshot.result.returnRoute.batchOrigin?.owner !== 'batch-write'
      || snapshot.result.returnRoute.batchOrigin.flowId !== batchDraft?.flowId) return;
    setBatchDraft(undefined);
    setDirty(false);
  }, [batchDraft?.flowId, route.name, snapshot.result]);
  useEffect(() => {
    if (!batchDraft || (route.name !== 'batchSelection'
      && route.name !== 'batchInstallPlatforms'
      && route.name !== 'batchInstallScope'
      && route.name !== 'batchPlacement')) return;
    setDirty(true);
  }, [batchDraft, route.name]);
  useEffect(() => {
    if (route.name !== 'sourceAdd') setSourceInput('');
  }, [route.name]);
  useEffect(() => {
    if (route.name === 'operationReportPreview') return;
    setReportSaveMode(false);
    setReportSavePath('');
    setReportSaveResult(undefined);
    setReportSaveError(undefined);
  }, [route.name]);
  useEffect(() => {
    if (route.name !== 'home') return;
    resetRootUiState();
  }, [route.name]);
  useEffect(() => {
    if (route.name === 'portableAgentInput') {
      setPortableAgentInput(snapshot.portableDraft?.requestedAgents.join(' ') ?? '');
    } else setPortableAgentInput('');
  }, [route.name, route.name === 'portableAgentInput' ? snapshot.portableDraft?.requestedAgents.join('\0') : '']);
  useEffect(() => {
    if (route.name !== 'configFieldEditor' && route.name !== 'configObjectPropertyEditor') {
      setInputValue('');
    }
  }, [route.name]);
  const configRoute = route.name === 'configFields'
    || route.name === 'configFieldEditor'
    || route.name === 'configObjectPropertyEditor'
    || route.name === 'configFieldAction'
    || route.name === 'configSave'
    ? route
    : undefined;
  const configRouteOwner = configRoute ? configOwnerKey(configRoute) : undefined;
  const configFlowPluginId = configRoute?.pluginId
    ?? (route.name === 'configLayer' ? route.pluginId : undefined);
  const currentLayerInfo = configLayerInfo?.pluginId === configFlowPluginId && configLayerInfo?.context === configContext
    && configLayerInfo.revision === configReadRevision ? configLayerInfo : undefined;
  const activeConfigLayers = currentLayerInfo?.configurableLayers ?? [];
  const activeConfigLayerSignature = activeConfigLayers.join(',');
  const residualConfigLayers = currentLayerInfo?.residualLayers ?? [];


  useEffect(() => {
    const previous = previousExternalDraftValues.current;
    if (previous.configDrafts !== configDrafts
      || previous.configCandidate !== configCandidate
      || previous.arrayDrafts !== arrayDrafts
      || previous.objectDrafts !== objectDrafts
      || previous.changedObjectDraftKeys !== changedObjectDraftKeys
      || previous.nestedPropertyRevision !== nestedPropertyRevision
      || previous.objectVariantPreview !== objectVariantPreview) {
      externalDraftRevision.current.config += 1;
    }
    if (previous.sourceDraft !== sourceDraft) externalDraftRevision.current.source += 1;
    if (previous.batchDraft !== batchDraft) externalDraftRevision.current.batch += 1;
    previousExternalDraftValues.current = {
      configDrafts, configCandidate, arrayDrafts, objectDrafts, changedObjectDraftKeys, nestedPropertyRevision, objectVariantPreview, sourceDraft, batchDraft,
    };
    const currentFlowId = snapshot.router.currentFlowId;
    if (currentFlowId && configRouteOwner) {
      externalDraftFlowIds.current.set(configRouteOwner, currentFlowId);
    }
    if (currentFlowId && sourceDraft) externalDraftFlowIds.current.set(sourceDraft.owner, currentFlowId);
    const drafts: ExternalDraftState[] = [];
    for (const suspended of suspendedConfigDrafts.current.values()) {
      if (suspended.externalDraft) drafts.push(suspended.externalDraft);
    }
    if ((dirty || configCandidate || nestedPropertyRevision || objectVariantPreview || Object.values(arrayDrafts).some((draft) =>
      draft.initial === undefined ? draft.rows.length > 0 : arrayDraftChanged(draft)) || changedObjectDraftKeys.length > 0) && draftOwner) {
      const flowId = externalDraftFlowIds.current.get(draftOwner);
      drafts.push({
        kind: 'configDraft', owner: draftOwner, revision: externalDraftRevision.current.config,
        ...(flowId ? { flowId } : {}),
      });
    }
    if (sourceDraft) {
      const flowId = externalDraftFlowIds.current.get(sourceDraft.owner);
      drafts.push({
        kind: 'sourceDraft', owner: sourceDraft.owner, revision: externalDraftRevision.current.source,
        ...(flowId ? { flowId } : {}),
      });
    }
    if (batchDraft) {
      drafts.push({
        kind: 'batchDraft', owner: 'batch-write', revision: externalDraftRevision.current.batch,
        flowId: batchDraft.flowId,
      });
    }
    props.controller.setExternalDraftState(drafts);
  }, [
    props.controller, batchDraft, changedObjectDraftKeys, configRouteOwner, dirty, draftOwner,
    configDrafts, configCandidate, arrayDrafts, objectDrafts, nestedPropertyRevision, objectVariantPreview, route.name, snapshot.router.currentFlowId, sourceDraft,
  ]);
  useEffect(() => () => props.controller.setExternalDraftState(), [props.controller]);
  const currentLayerPage = configRoute ? configLayerPages[configRoute.layer.profile] : undefined;
  const currentConfigPage = configPageMatches(configPage, configRoute) ? configPage
    : configPageMatches(currentLayerPage, configRoute) ? currentLayerPage : undefined;
  const hasReferenceFields = [configPage, ...Object.values(configLayerPages)]
    .some((page) => page?.groups.some((group) => group.fields.some((field) => configReferenceScalars(field.definition).length > 0)));
  useEffect(() => {
    if (!configFlowPluginId || !hasReferenceFields || !activeConfigLayerSignature) return;
    const abort = new AbortController();
    setReferenceContexts({});
    setReferenceContextError(undefined);
    void Promise.allSettled(activeConfigLayers.map(async (profile) => ({ profile,
      context: await props.controller.getConfigReferenceContext(configFlowPluginId, configReadOptions({ profile, context: configContext }),
        configDrafts[profile] ?? { updates: {}, removes: [] }, abort.signal),
    }))).then((results) => {
      if (abort.signal.aborted) return;
      setReferenceContexts(Object.fromEntries(results.flatMap((result) => result.status === 'fulfilled'
        ? [[result.value.profile, result.value.context]] : [])));
      if (results.some((result) => result.status === 'rejected')) setReferenceContextError('引用来源读取失败。请返回修复来源配置后重新打开设置。');
    });
    return () => abort.abort();
  }, [props.controller, configFlowPluginId, configDrafts, configContext, hasReferenceFields, configReadRevision, activeConfigLayerSignature]);
  const crossLayerDependencies = configCrossLayerDependencies(
    Object.fromEntries(Object.entries(configLayerPages).map(([profile, page]) => [profile,
      Object.fromEntries(page.groups.flatMap((group) => group.fields.map((field) => [field.key, field.definition])))])),
    configDrafts, referenceContexts,
  );
  const referenceContext = editingProfile ? referenceContexts[editingProfile] : undefined;
  // A prefill finishes before dependent reference reads necessarily do.
  // Until those reads settle, the visible confirmation must not look ready.
  const configDraftInputsPending = Object.keys(configDrafts).some((profile) =>
    !configLayerPages[profile as ConfigProfileKey]);
  const configDraftReferencePending = activeConfigLayers.some((profile) => !referenceContexts[profile]
    && Object.keys(configDrafts[profile]?.updates ?? {}).some((key) => configLayerPages[profile]?.groups.flatMap((group) => group.fields)
      .some((field) => field.key === key && configReferenceScalars(field.definition).length)));
  const guidedSavePending = guidedSetup && (guidedBusy || configDraftInputsPending || configDraftReferencePending);
  useEffect(() => {
    if (!guidedSetup || guidedSavePending) return;
    setConfigActionError((error) => error === '正在读取引用来源，请稍后保存。' || error === '正在读取设置，请稍后保存。'
      ? undefined : error);
  }, [guidedSetup?.flowId, guidedSavePending]);


  const configDraftIssues = (() => {
    const issues: ConfigDraftIssue[] = [];
    for (const [profile, draft] of Object.entries(configDrafts) as Array<[ConfigProfileKey, ConfigLayerDraft]>) {
      if (!draft) continue;
      if (currentLayerInfo && !activeConfigLayers.includes(profile)) {
        for (const key of Object.keys(draft.updates)) issues.push({ profile, key, source: 'update' });
        for (const key of draft.removes) issues.push({ profile, key, source: 'remove' });
        continue;
      }
      const page = configLayerPages[profile];
      if (!page) continue;
      const fields = new Map(page.groups.flatMap((group) => group.fields)
        .map((field) => [field.key, field]));
      for (const [key, value] of Object.entries(draft.updates)) {
        const field = fields.get(key);
        const invalidReferences = field ? configReferenceValues(field.definition, value)
          .filter(({ scalar, value: selected }) => {
            const context = referenceContexts[profile];
            const reference = context?.selections[configReferenceKey(scalar, context.platform)];
            return reference !== undefined && (reference.issues.length > 0
              || !reference.choices.some((choice) => choice.value === selected));
          }).map(({ scalar }) => configReferenceSource(scalar)) : [];
        if (!field || !configFieldCanSet(field)
          || validatePluginConfigValue(field.definition, value, key).length > 0
          || invalidReferences.length > 0) {
          issues.push({ profile, key, source: 'update', referenceSources: invalidReferences });
        }
      }
      for (const key of draft.removes) {
        const field = fields.get(key);
        if (!field || !configFieldCanUnset(field)) {
          issues.push({ profile, key, source: 'remove' });
        }
      }
    }
    return issues;
  })();
  useEffect(() => {
    if (!configFlowPluginId) {
      setConfigLayerInfo(undefined);
      setConfigLayerPages({});
      setConfigPage(undefined);
      return;
    }
    if (!currentLayerInfo) return;
    const abort = new AbortController();
    const selected = configPage && configPage.pluginId === configFlowPluginId
      && configPage.context === configContext && activeConfigLayers.includes(configPage.profile) ? configPage : undefined;
    setConfigLayerPages(selected ? { [selected.profile]: selected } : {});
    void Promise.allSettled(activeConfigLayers.filter((profile) => profile !== selected?.profile).map(async (profile) => ({
      key: profile,
      page: await props.controller.getConfigPage(configFlowPluginId, configReadOptions({ profile, context: configContext }), abort.signal),
    }))).then((results) => {
      if (abort.signal.aborted) return;
      setConfigLayerPages((current) => ({ ...Object.fromEntries(results.flatMap((result) =>
        result.status === 'fulfilled' ? [[result.value.key, result.value.page]] : [])), ...current }));
    });
    return () => abort.abort();
  }, [props.controller, configFlowPluginId, configContext, configReadRevision, activeConfigLayerSignature, Boolean(currentLayerInfo)]);
  useEffect(() => {
    if (!configRoute) return;
    const abort = new AbortController();
    const expectedPluginId = configRoute.pluginId;
    const expectedLayer = JSON.stringify(configRoute.layer);
    const owner = configOwnerKey(configRoute);
    setConfigPage(undefined);
    if (draftOwner !== owner) {
      setDraftOwner(owner);
      if (draftOwner !== undefined) {
        const suspended = suspendedConfigDrafts.current.get(owner);
        suspendedConfigDrafts.current.delete(owner);
        setConfigDrafts(suspended?.drafts ?? {});
        setConfigCandidate(suspended?.candidate);
        setObjectDrafts(suspended?.objects ?? {});
        setArrayDrafts(suspended?.arrays ?? {});
        setChangedObjectDraftKeys(suspended?.changedObjects ?? []);
        if (suspended) setInputValue(suspended.input);
        setObjectError(undefined);
        setDirty(suspended?.dirty ?? false);
        setConfigActionError(undefined);
      }
    }
    void props.controller.getConfigPage(expectedPluginId, configReadOptions(configRoute.layer), abort.signal)
      .then((page) => {
        if (abort.signal.aborted
          || expectedPluginId !== configRoute.pluginId
          || expectedLayer !== JSON.stringify(configRoute.layer)) return;
        setConfigLayerInfo({
          pluginId: page.pluginId, context: page.context, revision: configReadRevision,
          configurableLayers: page.configurableLayers ?? [page.profile], residualLayers: page.residualLayers,
        });
        setConfigPage(page);
        const layers = page.configurableLayers ?? [page.profile];
        if (layers.includes(page.profile)) setConfigLayerPages((pages) => ({ ...pages, [page.profile]: page }));
        if (layers.length > 0 && !layers.includes(configRoute.layer.profile)) {
          props.controller.replace({ name: 'configFields', pluginId: expectedPluginId,
            layer: { ...configRoute.layer, profile: layers[0]! } });
          setFocus(0); setScrollOffset(0);
        } else if (layers.length === 0 && configRoute.name !== 'configFields') {
          props.controller.replace({ name: 'configFields', pluginId: expectedPluginId, layer: configRoute.layer });
        }
      })
      .catch((error: unknown) => {
        if (!abort.signal.aborted) {
          const invalidStores = error instanceof TuiConfigInvalidStoreError
            ? error.evidence
            : undefined;
          const layer = configRoute.layer;
          const code = typeof error === 'object' && error !== null && 'code' in error
            ? safeDiagnosticCode((error as { code?: unknown }).code, 'configUnavailable')
            : error instanceof Error
              ? safeDiagnosticCode(error.message.split(':', 1)[0], 'configUnavailable')
              : 'configUnavailable';
          const overviewAnchor = configOverviewAnchors.current.get(expectedPluginId);
          props.controller.replace({
            name: 'configUnavailable',
            pluginId: expectedPluginId,
            ...(overviewAnchor && overviewAnchor.flowId === snapshot.router.currentFlowId
              ? { overviewFrameId: overviewAnchor.overviewFrameId } : {}),
            diagnosticCode: code,
            diagnosticStage: 'read-config',
            ...(invalidStores ? { invalidStores } : {}),
            ...(layer ? { layer } : {}),
            ...(configRoute ? { resumeRoute: structuredClone(configRoute.name === 'configSave'
              ? { name: 'configFields' as const, pluginId: configRoute.pluginId, layer: configRoute.layer }
              : configRoute) } : {}),
            ...(configRoute ? { resumeContext: {
              ...(snapshot.router.current.context.configGroupId !== undefined
                ? { configGroupId: snapshot.router.current.context.configGroupId } : {}),
              ...(snapshot.router.current.context.focusIndex !== undefined
                ? { focusIndex: snapshot.router.current.context.focusIndex } : {}),
              ...(snapshot.router.current.context.scrollOffset !== undefined
                ? { scrollOffset: snapshot.router.current.context.scrollOffset } : {}),
            } } : {}),
          });
        }
      });
    return () => abort.abort();
  }, [configRoute?.pluginId, configRoute?.layer.profile, configContext, configReadRevision, props.controller]);

  useEffect(() => {
    if (guidedSetup && route.name === 'configFields' && route.pluginId === guidedSetup.target.pluginId
      && snapshot.router.currentFlowId === guidedSetup.flowId && route.layer.profile !== guidedSetup.target.profile
      && activeConfigLayers.includes(route.layer.profile)) {
      setGuidedSetup({ ...guidedSetup, target: { ...guidedSetup.target, profile: route.layer.profile } });
    }
  }, [guidedSetup, route.name, route.name === 'configFields' ? route.layer.profile : undefined, activeConfigLayers.join('\0')]);
  const guidedPage = guidedSetup && route.name === 'configFields' && !route.view
    && route.pluginId === guidedSetup.target.pluginId && route.layer.profile === guidedSetup.target.profile
    && snapshot.router.currentFlowId === guidedSetup.flowId && activeConfigLayers.includes(route.layer.profile) ? currentConfigPage : undefined;
  const prefillGuided = async (page: ConfigPageViewModel, optional: boolean, abort: AbortController): Promise<void> => {
    const guidance = guidedSetup;
    if (!guidance) return;
    setGuidedBusy(true);
    const fields = page.groups.flatMap((group) => group.fields).filter((field) =>
      guidedFieldAvailable(field) && !guidedTouched.current.has(field.key)
      && !Object.hasOwn(configDrafts[page.profile]?.updates ?? {}, field.key)
      && !configDrafts[page.profile]?.removes.includes(field.key)
      && (optional ? !field.required && 'suggestions' in field.definition && field.definition.suggestions
        : field.required || guidance.target.fieldKeys.includes(field.key)));
    try {
      for (const field of fields) {
        if (abort.signal.aborted) break;
        const suggestions = 'suggestions' in field.definition ? field.definition.suggestions : undefined;
        let response: Awaited<ReturnType<TuiController['getConfigSuggestions']>> = {
          schemaVersion: 2, status: 'no-probe', items: [],
        };
        if (suggestions) {
          try {
            response = await props.controller.getConfigSuggestions({
              pluginId: page.pluginId,
              options: configReadOptions({ profile: page.profile, context: page.context }),
              fieldPath: [field.key],
              // Unset object executor is intentionally omitted; the provider
              // interprets this as native, so all hints share one cache slot.
            }, false, abort.signal);
          } catch (error) {
            if (abort.signal.aborted || error instanceof Error && error.name === 'AbortError') return;
            response = { schemaVersion: 2, status: 'unavailable', items: [] };
          }
        }
        if (abort.signal.aborted || guidedTouched.current.has(field.key)) continue;
        if (response.message) setGuidedNotice(safeConfigText(response.message));
        const recommended = guidedSuggestionValue(field, response, !optional);
        if (!recommended) continue;
        setConfigDrafts((drafts) => {
          const previous = drafts[page.profile] ?? { updates: {}, removes: [] };
          if (guidedTouched.current.has(field.key) || Object.hasOwn(previous.updates, field.key) || previous.removes.includes(field.key)) return drafts;
          return { ...drafts, [page.profile]: { ...previous,
            updates: { ...previous.updates, [field.key]: recommended.value },
            ...(page.editEvidence ? { editEvidence: { ...previous.editEvidence, [field.key]: page.editEvidence } } : {}),
          } };
        });
        setGuidedBadges((badges) => ({ ...badges, [field.key]: recommended.badge }));
        setDirty(true);
      }
    } finally {
      if (!abort.signal.aborted) setGuidedBusy(false);
    }
  };
  useEffect(() => {
    if (!guidedPage || !guidedSetup || draftOwner !== guidedPage.pluginId
      || guidedPrefillKey.current === guidedSetup.flowId) return;
    const key = guidedSetup.flowId;
    const firstRequired = guidedPage.groups.flatMap((group) => group.fields).find((field) =>
      guidedFieldAvailable(field) && (field.required || guidedSetup.target.fieldKeys.includes(field.key)));
    if (firstRequired) {
      const target = configFieldTarget(guidedPage, firstRequired.key);
      if (target) {
        props.controller.updatePageContext({ configGroupId: target.groupId, focusIndex: target.focusIndex, scrollOffset: 0 });
        setFocus(target.focusIndex); setScrollOffset(0);
      }
    }
    const abort = new AbortController();
    guidedAbort.current = abort;
    void prefillGuided(guidedPage, false, abort).then(() => {
      if (!abort.signal.aborted) guidedPrefillKey.current = key;
    });
    return () => {
      abort.abort();
      setGuidedBusy(false);
    };
  }, [guidedPage?.pluginId, guidedPage?.profile, guidedSetup?.flowId, draftOwner]);
  useEffect(() => {
    if (guidedSetup && snapshot.router.currentFlowId !== guidedSetup.flowId
      && !configRoute) {
      guidedAbort.current?.abort();
      setGuidedSetup(undefined);
      setGuidedBusy(false);
    }
  }, [snapshot.router.currentFlowId, guidedSetup?.flowId, configRoute?.pluginId]);

  useEffect(() => {
    if (route.name !== 'configUnavailable'
      || route.diagnosticCode === 'configValidationMemoryExhausted'
      || (!route.invalidStores?.length && !route.storedScopes?.length && !route.layer)) {
      setConfigResetAvailability({});
      return;
    }
    const abort = new AbortController();
    setConfigResetAvailability({});
    const profiles = route.layer ? [route.layer.profile] : ['common' as const];
    void Promise.all(profiles.map(async (profile) => {
      try {
        return {
          profile,
          availability: await props.controller.getConfigResetAvailability(route.pluginId, configReadOptions({ profile, context: route.layer?.context })),
        };
      } catch {
        return { profile, availability: undefined };
      }
    })).then((results) => {
      if (!abort.signal.aborted) {
        setConfigResetAvailability(Object.fromEntries(results
          .filter((result) => result.availability !== undefined)
          .map((result) => [result.profile, result.availability!])));
      }
    });
    return () => abort.abort();
  }, [
    props.controller,
    route.name,
    route.name === 'configUnavailable' ? route.pluginId : '',
    route.name === 'configUnavailable' ? route.diagnosticCode : '',
    route.name === 'configUnavailable'
      ? route.invalidStores?.map((store) => `${store.scope}:${store.code}`).join('|') ?? ''
      : '',
    route.name === 'configUnavailable' ? route.storedScopes?.join('|') ?? '' : '',
    route.name === 'configUnavailable' ? route.layer?.profile ?? '' : '',
    route.name === 'configUnavailable' ? route.layer?.context ?? 'user' : '',
  ]);

  useEffect(() => {
    if (route.name !== 'configFields' || !currentConfigPage) return;
    const currentFrame = props.controller.snapshot.router.current;
    if (currentFrame.route.name !== 'configFields' || !configPageMatches(currentConfigPage, currentFrame.route)) return;
    const tabs = configTabs(currentConfigPage);
    if (tabs.length === 0) return;
    const current = currentFrame.context.configGroupId;
    if (tabs.some((tab) => tab.id === current)) return;
    props.controller.updatePageContext({ configGroupId: tabs[0]!.id });
  }, [props.controller, route.name, currentConfigPage, snapshot.router.current.context.configGroupId]);

  useEffect(() => {
    if (route.name !== 'pluginWriteTask' || route.goal !== 'update') return;
    if (snapshot.router.current.context.autoPreparedUpdate) return;
    const targetKeys = route.targetKeys;
    const versionEvidence = route.versionEvidence;
    if (!targetKeys || targetKeys.length === 0 || !versionEvidence) return;
    const allCandidates = props.controller.listPluginWriteTaskCandidates('update');
    const retainedTargetKeys = new Set(targetKeys);
    const frozenPluginIds = new Set(route.recommendedPluginIds
      ?? targetKeys.map((targetKey) => targetKey.split('\0')[0]!).filter(Boolean));
    const currentFrozenCandidates = allCandidates.filter((candidate) =>
      frozenPluginIds.has(candidate.target.pluginId));
    if (currentFrozenCandidates.length !== targetKeys.length
      || currentFrozenCandidates.some((candidate) =>
        !retainedTargetKeys.has(pluginWriteTaskTargetKey(candidate)))) return;
    const currentByKey = new Map(allCandidates.map((candidate) => [
      pluginWriteTaskTargetKey(candidate), candidate,
    ]));
    const candidates = targetKeys.flatMap((targetKey) => {
      const candidate = currentByKey.get(targetKey);
      return candidate ? [candidate] : [];
    });
    const representedPluginIds = new Set(candidates.map((candidate) => candidate.target.pluginId));
    if (candidates.length !== targetKeys.length
      || candidates.some((candidate) => !candidate.eligible
        || !frozenPluginIds.has(candidate.target.pluginId))
      || [...frozenPluginIds].some((pluginId) => !representedPluginIds.has(pluginId))) return;
    if (new Set(candidates.map((candidate) => candidate.target.scope)).size > 1) return;
    const currentVersionEvidence = Object.assign({}, ...[...frozenPluginIds].map((pluginId) => {
      const candidatePlugin = props.controller.getPluginOverview(pluginId);
      return candidatePlugin ? pluginWriteTaskVersionEvidence(
        candidatePlugin,
        candidates.filter((candidate) => candidate.target.pluginId === pluginId),
      ) : {};
    }));
    if (Object.keys(currentVersionEvidence).length !== targetKeys.length
      || Object.entries(currentVersionEvidence).some(([key, version]) => versionEvidence[key] !== version)
      || Object.keys(versionEvidence).some((key) => currentVersionEvidence[key] === undefined)) return;
    props.controller.updatePageContext({ autoPreparedUpdate: true });
    beginReview({
      kind: 'pluginWriteTask',
      goal: 'update',
      targets: candidates.map((candidate) => candidate.target),
      executionPolicy: 'all',
    }, props.controller.pluginWriteTaskReturnRoute(route));
  }, [
    props.controller,
    route.name,
    route.name === 'pluginWriteTask' ? route.goal : '',
    route.name === 'pluginWriteTask' ? route.targetKeys?.join('\0') ?? '' : '',
    route.name === 'pluginWriteTask' ? route.recommendedPluginIds?.join('\0') ?? '' : '',
    route.name === 'pluginWriteTask' ? JSON.stringify(route.versionEvidence ?? {}) : '',
    snapshot.router.current.context.autoPreparedUpdate,
    snapshot.viewModel,
  ]);

  useEffect(() => {
    if (route.name !== 'operationReportPreview') return;
    setScrollOffset(0);
  }, [route.name, route.name === 'operationReportPreview' ? route.recordId : '']);
  useEffect(() => {
    if (route.name !== 'catalogStoreOverview') return;
    let current = true;
    setCatalogStoreStatus(undefined);
    setCatalogStoreError(false);
    void props.controller.inspectCatalogStore().then((result) => {
      if (current) setCatalogStoreStatus(result);
    }).catch(() => {
      if (current) setCatalogStoreError(true);
    });
    return () => { current = false; };
  }, [props.controller, route.name, snapshot.result, catalogStoreRefresh]);
  useEffect(() => {
    if (route.name !== 'pluginDependencies' && route.name !== 'portableDependencies') return;
    if (route.name === 'pluginDependencies' && route.view === 'removeBlocked') return;
    const key = dependencyGraphContextKey(route.pluginId,
      route.name === 'portableDependencies' ? 'portable' : 'dependencies');
    const stored = dependencyGraphContexts.current.get(key);
    const overviews = props.controller.listPluginDependencyOverviews();
    const knownPluginIds = new Set(overviews.flatMap((overview) => [
      overview.pluginId,
      ...overview.dependencies.map((item) => item.pluginId),
      ...overview.dependents.map((item) => item.pluginId),
    ]));
    const expandedPluginIds = stored
      ? new Set([...stored.expandedPluginIds].filter((pluginId) => knownPluginIds.has(pluginId)))
      : undefined;
    const projection = buildUnifiedDependencyGraphProjection({
      overviews,
      rootPluginId: route.pluginId,
      ...(expandedPluginIds ? { expandedPluginIds } : {}),
    });
    const layout = projectDependencyGraphView(projection, { columns: size.columns - 2,
      rowBudget: Math.max(1, size.rows - 7),
      focusRowId: stored?.focusedRowId,
      scrollAnchorRowId: stored?.scrollAnchorRowId });
    const normalizedExpanded = expandedPluginIds ?? new Set([
      ...projection.dependencies.defaultExpandedPluginIds,
      ...projection.dependents.defaultExpandedPluginIds,
    ]);
    const nextFocus = layout.focusIndex;
    const nextScroll = layout.viewport.offset;
    setExpandedDependencyPluginIds(normalizedExpanded);
    setFocus(nextFocus);
    setScrollOffset(nextScroll);
    dependencyGraphContexts.current.set(key, {
      expandedPluginIds: normalizedExpanded,
      focusedRowId: layout.focusRowId,
      scrollAnchorRowId: layout.scrollAnchorRowId,
    });
  }, [
    props.controller,
    route.name,
    route.name === 'pluginDependencies' || route.name === 'portableDependencies' ? route.pluginId : '',
    snapshot.viewModel,
    size.columns,
    size.rows,
  ]);
  useEffect(() => {
    if (route.name !== 'pluginList' || snapshot.phase !== 'ready'
      || snapshot.router.current.context.focusIndex !== undefined) return;
    const items = props.controller.listPlugins({
      mode: route.mode,
      ...(route.sourceId ? { sourceId: route.sourceId } : {}),
      ...(query ? { query } : {}),
      installFilter,
    });
    if (items.length === 0) return;
    setFocus(0);
  }, [props.controller, route.name, route.name === 'pluginList' ? route.mode : '',
    route.name === 'pluginList' ? route.sourceId : '', snapshot.phase]);
  useLayoutEffect(() => {
    setBatchTargetOffset(snapshot.router.current.context.entityLineOffset ?? 0);
  }, [snapshot.router.currentFrameId, route.name,
    route.name === 'review' || route.name === 'result' ? route.operationId : '']);

  const activeTopField = editingProfile && activeConfigLayers.includes(editingProfile)
    && (route.name === 'configFieldEditor'
    || route.name === 'configObjectPropertyEditor'
    || route.name === 'configFieldAction')
    ? currentConfigPage?.groups.flatMap((group) => group.fields).find((field) => field.key === route.fieldKey)
    : undefined;
  const editorRoute = route.name === 'configFieldEditor' || route.name === 'configObjectPropertyEditor' ? route : undefined;
  const arrayItem = editorRoute?.arrayItem;
  const nestedArray = editorRoute?.nestedArray;
  const topFieldKey = activeTopField && configRoute
    ? `${configEditorOwnerKey(configRoute.pluginId, configRoute.layer)}\0${activeTopField.key}` : undefined;
  const topArrayKey = activeTopField?.definition.type === 'array' ? topFieldKey : undefined;
  const topArrayDraft = topArrayKey ? arrayDrafts[topArrayKey] : undefined;
  const parentItem = nestedArray ? nestedArray.parentItem : arrayItem;
  const parentField = configArrayItemField(activeTopField, topArrayDraft, parentItem);
  const parentObjectKey = parentField?.type === 'object' && topFieldKey
    ? `${topFieldKey}${parentItem ? `\0${parentItem.rowId ?? 'new'}` : ''}` : undefined;
  const activeCandidateMutation = !parentItem && activeTopField && configCandidate && configCandidate.layer.profile === editingProfile
    && (configCandidate.layer.context ?? 'user') === configContext ? configCandidate.mutations[activeTopField.key] : undefined;
  const parentObjectInitial = configObjectValue(activeCandidateMutation?.kind === 'set' ? activeCandidateMutation.value : undefined)
    ?? configObjectValue(!parentItem && activeTopField ? draftUpdates[activeTopField.key] : undefined)
    ?? configObjectValue(parentField?.draftValue);
  const parentObjectDraft = parentObjectKey ? objectDrafts[parentObjectKey] ?? parentObjectInitial ?? {} : undefined;
  const parentObjectProperties = parentField?.definition.type === 'object' && parentObjectDraft
    ? resolvePluginConfigObjectProperties(parentField.definition, parentObjectDraft, parentField.key).properties
    : undefined;
  const nestedDefinition = nestedArray ? parentObjectProperties?.[nestedArray.propertyKey] : undefined;
  const nestedValue = nestedArray ? parentObjectDraft?.[nestedArray.propertyKey] : undefined;
  const nestedField: ConfigFieldViewModel | undefined = parentField && nestedArray && isNestedConfigObjectArray(nestedDefinition)
    ? {
        ...parentField,
        type: 'array', definition: nestedDefinition,
        title: nestedDefinition.title ?? nestedArray.propertyKey,
        description: nestedDefinition.description,
        value: nestedValue, draftValue: nestedValue, configured: nestedValue !== undefined,
        choices: undefined, itemSummary: configPropertyItemSummary(parentField.propertyViews, nestedArray.propertyKey),
        summary: undefined, propertyViews: undefined,
      }
    : undefined;
  const activeArrayKey = nestedArray
    ? nestedField && `${parentObjectKey}\0property\0${nestedArray.propertyKey}` : topArrayKey;
  const activeArrayDraft = activeArrayKey ? arrayDrafts[activeArrayKey] : undefined;
  const activeField = nestedArray ? configArrayItemField(nestedField, activeArrayDraft, arrayItem) : parentField;
  const itemValue = arrayItem ? activeField?.draftValue : undefined;
  const parentPath = [activeTopField?.key ?? '', ...(parentItem ? [
    parentItem.rowId === undefined ? topArrayDraft?.rows.length ?? 0
      : Math.max(0, topArrayDraft?.rows.findIndex((row) => row.rowId === parentItem.rowId) ?? 0),
  ] : [])];
  const activeFieldPath = nestedArray ? [...parentPath, nestedArray.propertyKey, ...(arrayItem ? [
    arrayItem.rowId === undefined ? activeArrayDraft?.rows.length ?? 0
      : Math.max(0, activeArrayDraft?.rows.findIndex((row) => row.rowId === arrayItem.rowId) ?? 0),
  ] : [])] : parentPath;
  useEffect(() => {
    if (!activeArrayKey || activeArrayDraft || !activeTopField || route.name !== 'configFieldEditor') return;
    const value = nestedArray ? nestedValue : draftUpdates[activeTopField.key] ?? activeTopField.draftValue ?? activeTopField.value;
    setArrayDrafts((current) => ({ ...current, [activeArrayKey]: { ...createConfigArrayDraft(Array.isArray(value) ? value : undefined), evidence: currentConfigPage?.editEvidence } }));
  }, [activeArrayKey, activeArrayDraft, activeTopField, nestedArray, nestedValue, route.name, editingProfile]);
  useEffect(() => {
    if (route.name !== 'configFieldEditor' || route.editor !== 'array' || !activeArrayKey || !activeArrayDraft) return;
    const row = activeArrayDraft.rows[focus];
    if (row && row.rowId !== activeArrayDraft.selectedRowId) {
      setArrayDrafts((current) => ({ ...current, [activeArrayKey]: { ...activeArrayDraft, selectedRowId: row.rowId } }));
    }
  }, [route.name, route.name === 'configFieldEditor' ? route.editor : '', activeArrayKey, activeArrayDraft, focus]);
  useEffect(() => {
    if (!configRoute
      || configRoute.name === 'configFields'
      || configRoute.name === 'configSave'
      || !currentConfigPage
      || !currentLayerInfo
      || activeField) return;
    props.controller.replace({
      name: 'configFields',
      pluginId: configRoute.pluginId,
      layer: configRoute.layer,
    }, snapshot.router.current.context);
  }, [props.controller, configRoute, currentConfigPage, activeField, snapshot.router.current.context]);
  useEffect(() => {
    if (route.name === 'configFieldAction' && activeField) {
      props.controller.replace({ ...route, name: 'configFieldEditor', editor: activeField.type });
    }
  }, [props.controller, route, activeField]);
  const activeObjectKey = nestedArray
    ? arrayItem && activeArrayKey ? `${activeArrayKey}\0${arrayItem.rowId ?? 'new'}` : undefined
    : parentObjectKey;
  const activeObjectInitial = nestedArray ? configObjectValue(itemValue) : parentObjectInitial;
  const activeObjectDraft = nestedArray
    ? activeObjectKey ? objectDrafts[activeObjectKey] ?? activeObjectInitial ?? {} : undefined
    : parentObjectDraft;
  const activeObjectProperties = nestedArray
    ? activeField?.definition.type === 'object' && activeObjectDraft
      ? resolvePluginConfigObjectProperties(activeField.definition, activeObjectDraft, activeField.key).properties
      : undefined
    : parentObjectProperties;
  const activePropertyDefinition = route.name === 'configObjectPropertyEditor'
    && activeField?.definition.type === 'object' && route.propertyKey !== undefined
    ? activeObjectProperties?.[route.propertyKey]
      ?? (activeField.definition.additionalProperties === false
        ? undefined
        : activeField.definition.additionalProperties)
    : undefined;
  const activeVariantPreview = objectVariantPreview?.routeKey === routeKey ? objectVariantPreview : undefined;
  const nestedPropertyEditor = route.name === 'configObjectPropertyEditor' && route.stage === 'custom'
    && !activeVariantPreview && (activePropertyDefinition?.type === 'array' || activePropertyDefinition?.type === 'object');
  useEffect(() => { setObjectVariantPreview(undefined); }, [routeKey]);
  const activePropertySensitive = activeField?.sensitive === true
    || activePropertyDefinition?.sensitive === true;
  const activeFieldIsConst = activeField && 'const' in activeField.definition && activeField.definition.const !== undefined;
  const activePropertyIsConst = activePropertyDefinition && 'const' in activePropertyDefinition && activePropertyDefinition.const !== undefined;
  const suggestedScalar = configSuggestionScalar(
    route.name === 'configFieldEditor' ? activeField?.definition
      : route.name === 'configObjectPropertyEditor' && (route.stage === 'custom' || route.stage === 'choices')
        ? activePropertyDefinition : undefined,
  );
  const suggestionMenu = Boolean(suggestedScalar && (route.name === 'configFieldEditor' && route.mode !== 'custom'
    || route.name === 'configObjectPropertyEditor' && route.stage === 'choices'));
  const objectSuggestionDefinition = activeField?.definition.type === 'object'
    ? activeField.definition : undefined;
  const objectSuggestions = objectSuggestionDefinition && activeObjectDraft
    ? objectSuggestionContext(objectSuggestionDefinition, activeObjectDraft) : undefined;
  const objectSuggestionMenu = route.name === 'configFieldEditor' && route.mode === 'suggestions' && Boolean(objectSuggestions);
  const suggestionLookup = (() => {
    if ((!suggestedScalar && !objectSuggestionMenu) || !editorRoute || !activeTopField || !configFieldCanSet(activeTopField)) return undefined;
    const property = editorRoute.name === 'configObjectPropertyEditor' ? editorRoute.propertyKey : undefined;
    const selectedDraft = editorRoute.layer.profile === 'common' ? undefined : configDrafts[editorRoute.layer.profile];
    const commonDraft = configDrafts.common;
    const lookup: ConfigSuggestionLookup = {
      pluginId: editorRoute.pluginId,
      options: configReadOptions(editorRoute.layer),
      fieldPath: property === undefined ? activeFieldPath : [...activeFieldPath, property],
      dependencyValues: objectSuggestionMenu ? objectSuggestions?.draft : property === undefined ? {} : activeObjectDraft,
      draftLayers: {
        ...(commonDraft ? { common: { updates: commonDraft.updates, removes: commonDraft.removes } } : {}),
        ...(selectedDraft ? { platform: { updates: selectedDraft.updates, removes: selectedDraft.removes } } : {}),
      },
    };
    if ((property !== undefined || objectSuggestionMenu) && activeObjectDraft) {
      let workingObject = objectSuggestionMenu ? objectSuggestions!.draft : activeObjectDraft;
      if (nestedArray && arrayItem && activeArrayDraft && parentObjectDraft) {
        const workingArray = editConfigArrayDraft(activeArrayDraft, { kind: 'set', rowId: arrayItem.rowId, value: workingObject });
        workingObject = { ...parentObjectDraft, [nestedArray.propertyKey]: arrayDraftValue(workingArray) as PluginConfigObject[string] };
      }
      const workingValue = parentItem && topArrayDraft
        ? arrayDraftValue(editConfigArrayDraft(topArrayDraft, { kind: 'set', rowId: parentItem.rowId, value: workingObject }))
        : workingObject;
      lookup.draftValues = { [activeTopField.key]: workingValue };
    }
    return lookup;
  })();
  const suggestions = useConfigSuggestions(props.controller, snapshot.router.currentFrameId,
    objectSuggestionMenu ? undefined : suggestionLookup, suggestedScalar);
  const compositeSuggestions = useConfigSuggestionsResponse(props.controller, snapshot.router.currentFrameId,
    objectSuggestionMenu ? suggestionLookup : undefined);
  useLayoutEffect(() => {
    if (objectSuggestionMenu) { setFocus(0); setScrollOffset(0); }
  }, [compositeSuggestions.response, objectSuggestionMenu]);
  useLayoutEffect(() => {
    if (suggestionMenu) {
      setFocus(0);
      setScrollOffset(0);
    }
  }, [suggestions.items, suggestionMenu]);
  const referenceNotice = (scalar: PluginConfigScalarField, value: unknown): string | undefined => {
    const selection = referenceContext?.selections[configReferenceKey(scalar, referenceContext.platform)];
    const message = referenceContextError && !selection ? `来源 ${configReferenceSource(scalar)}：${referenceContextError}`
      : configReferenceMessage(scalar, selection, value);
    const source = 'valueRef' in scalar ? scalar.valueRef!.field : '';
    const pendingSource = !('valueRef' in scalar && scalar.valueRef?.plugin) && editingProfile !== 'common' && selection?.source !== 'platform'
      && (Object.hasOwn(configDrafts.common?.updates ?? {}, source) || configDrafts.common?.removes.includes(source));
    return [message, pendingSource ? `来源 ${source} 在公共设置有未保存修改。请先保存来源配置，再编辑或保存引用配置。` : undefined]
      .filter(Boolean).join(' ') || undefined;
  };
  const invalidReferenceNotice = (definition: ConfigFieldViewModel['definition'], value: unknown): string | undefined => {
    for (const { scalar, value: selected } of configReferenceValues(definition, value)) {
      const reference = referenceContext?.selections[configReferenceKey(scalar, referenceContext.platform)];
      if (!reference || reference.issues.length || !reference.choices.some((choice) => choice.value === selected)) {
        return referenceNotice(scalar, selected) ?? '引用选项已变化，请重新选择。';
      }
    }
    return undefined;
  };
  const openReferenceSource = (scalar: PluginConfigScalarField, leaf?: ConfigLeafEditorDraft): void => {
    const ref = 'valueRef' in scalar ? scalar.valueRef : undefined;
    if (!ref?.plugin || !configRoute || !draftOwner) return;
    props.controller.updatePageContext({ focusIndex: focus, scrollOffset });
    if (leaf) referenceLeafDrafts.current.set(snapshot.router.currentFrameId, leaf);
    suspendedConfigDrafts.current.set(draftOwner, {
      drafts: configDrafts, candidate: configCandidate, arrays: arrayDrafts, objects: objectDrafts,
      changedObjects: changedObjectDraftKeys, dirty, input: inputValue,
      externalDraft: props.controller.externalDrafts.find((draft) => draft.kind === 'configDraft' && draft.owner === draftOwner),
    });
    const sourceId = configRoute.pluginId.split('/')[0]!;
    props.controller.beginConfigReferenceSource(`${sourceId}/${ref.plugin}`, ref.field);
    setFocus(0);
    setScrollOffset(0);
  };

  useEffect(() => {
    if (route.name !== 'configFieldEditor' || !activeField) return;
    const candidate = nestedArray ? undefined : activeCandidateMutation;
    const draft = arrayItem ? itemValue : candidate?.kind === 'set' ? candidate.value : draftUpdates[activeField.key];
    setInputValue(activeField.sensitive
      ? draft === undefined ? '' : String(draft)
      : typeof (draft ?? activeField.draftValue ?? activeField.value) === 'object'
        ? ''
        : String(draft ?? activeField.draftValue ?? activeField.value ?? ''));
    setInputError(undefined);
  }, [
    route.name,
    route.name === 'configFieldEditor' ? `${route.fieldKey}:${route.mode ?? ''}:${route.arrayItem ? route.arrayItem.rowId ?? 'new' : 'field'}` : '',
    editingProfile,
    configContext,
    activeField?.key,
    configCandidate,
  ]);
  useEffect(() => {
    if (route.name !== 'configObjectPropertyEditor') return;
    const current = route.propertyKey !== undefined && activeObjectDraft
      ? activeObjectDraft[route.propertyKey]
      : undefined;
    setInputValue(route.stage === 'key' || activePropertySensitive
      ? ''
      : current === undefined ? '' : String(current));
    setInputError(undefined);
  }, [
    route.name,
    route.name === 'configObjectPropertyEditor'
      ? `${route.fieldKey}:${route.propertyKey ?? ''}:${route.stage}`
      : '',
    editingProfile,
    configContext,
  ]);
  useEffect(() => {
    if (route.name !== 'sourceAdd') return;
    const draft = sourceDraft?.owner === route.owner ? sourceDraft : undefined;
    setSourceInput(route.step === 'id' ? draft?.sourceId ?? ''
      : route.step === 'location' ? draft?.location ?? ''
        : route.step === 'ref' ? draft?.ref ?? ''
          : route.step === 'subdir' ? draft?.subdir ?? '' : '');
    setSourceInputError(undefined);
  }, [route.name, route.name === 'sourceAdd' ? `${route.owner}:${route.step}` : '', sourceDraft?.owner]);
  useEffect(() => {
    if (route.name !== 'scriptTimeout') return;
    setScriptTimeoutInput(String(pendingReviewIntent && 'scriptTimeoutMs' in pendingReviewIntent
      ? pendingReviewIntent.scriptTimeoutMs ?? SCRIPT_TIMEOUT_DEFAULT_MS
      : SCRIPT_TIMEOUT_DEFAULT_MS));
    setScriptTimeoutError(undefined);
  }, [route.name, route.name === 'scriptTimeout' ? route.owner : '']);
  useEffect(() => {
    if (route.name !== 'sourceRemoveBlocked') return;
    const abort = new AbortController();
    setSourceReferenceSummary(undefined);
    setSourceDependenciesExpanded(false);
    void props.controller.inspectSourceRemoval(route.sourceId)
      .then((summary) => { if (!abort.signal.aborted) setSourceReferenceSummary(summary); })
      .catch(() => { if (!abort.signal.aborted) setSourceReferenceSummary({ blocked: true, inventoryComplete: false, dependencies: [] }); });
    return () => abort.abort();
  }, [props.controller, route.name, route.name === 'sourceRemoveBlocked' ? route.sourceId : '']);
  useEffect(() => {
    if (route.name !== 'portableSkillSelect') setPortableToolsOpen(false);
  }, [route.name]);
  useEffect(() => {
    if (route.name !== 'portableSkillSelect') setPortableEmptySelectionOpen(false);
  }, [route.name]);

  const screenId = resolveConsoleV4ScreenId(
    snapshot,
    props.controller,
    overlay,
    tooSmall,
    searchFocus,
  );
  const portableVariantCandidates = route.name === 'portableSkillSelect' && snapshot.portableDraft
    ? snapshot.portableDraft.candidates.filter(portableScopeVariantsDiffer)
    : [];
  const portableVisibleCandidates = route.name === 'portableSkillSelect' && snapshot.portableDraft
    ? portableSelectionView === 'selected'
      ? snapshot.portableDraft.candidates.filter((candidate) => candidate.selected
        && queryMatches(query, candidate.name, candidate.shortDescription
          ?? candidate.description.split(/[。！？\n]/u)[0]))
      : snapshot.portableDraft.candidates.filter((candidate) => queryMatches(query,
        candidate.name, candidate.shortDescription ?? candidate.description.split(/[。！？\n]/u)[0]))
    : [];
  const supportsTechnicalDetails = !(route.name === 'pluginDependencies' && route.view !== 'removeBlocked'
    || route.name === 'pluginDependencyNode' || route.name === 'portableDependencies')
    && (snapshot.phase === 'error'

    || Boolean(route.name === 'intentInventory' && (snapshot.scopedInventories[route.scope]?.errors.length
      || snapshot.scopedInventories[route.scope]?.declaredRoots.length
      || snapshot.scopedInventories[route.scope]?.extraInstalledRoots.length
      || snapshot.scopedInventoryRefresh[route.scope]?.state === 'error'
      || snapshot.scopedInventories[route.scope]?.declarationState === 'invalid'
      || snapshot.scopedInventories[route.scope]?.preferenceState === 'invalid'))

    || Boolean(route.name === 'reviewPreparing' && snapshot.reviewPreparation?.code)
    || Boolean(route.name === 'progress' && snapshot.progress.messages.length > 0)
    || Boolean(route.name === 'review' && snapshot.activeReview?.technicalDetails?.length)
    || Boolean(route.name === 'issueDetail' && issue
      && issue.diagnostic.technical)
    || Boolean(route.name === 'pluginDependencies' && plugin)
    || route.name === 'catalogStoreRules'
    || portableVariantCandidates.length > 0
    || Boolean(route.name === 'portableBlocker' && plugin)
    || Boolean(route.name === 'configUnavailable' && plugin)
    || Boolean(route.name === 'result' && snapshot.result && 'operationKind' in snapshot.result
      && (snapshot.result.operationKind === 'portableInstall'
        || ('summary' in snapshot.result && snapshot.result.summary?.configDiagnostics?.length))));
  const characterInput = !activeVariantPreview && !activeFieldIsConst && !activePropertyIsConst
    && !suggestionMenu && !(suggestedScalar?.type === 'boolean' && route.name === 'configObjectPropertyEditor')
    && isCharacterInputMode(route, searchFocus)
    || route.name === 'operationReportPreview' && reportSaveMode;
  const canOpenHelp = !tooSmall && !characterInput && !preparationRunning;
  useEffect(() => {
    props.onScreenChange?.(screenId);
  }, [props.onScreenChange, screenId]);

  const dependencyOverview = (candidate: PluginListItemViewModel | undefined): PluginDependencyOverviewViewModel | undefined =>
    candidate ? props.controller.getPluginDependencyOverview(candidate.pluginId) : undefined;

  let title = '管理你的 Agent 工作流插件';
  let description: string | undefined = '为 Codex 和 Claude Code 添加、设置或移除开发能力。';
  let breadcrumb = '首页';
  let context: string | undefined;
  let help = route.name === 'home'
    ? '↑↓ 移动 · Enter 选择 · ? 帮助 · q 退出'
    : '↑↓ 移动 · Enter 选择 · Esc 返回 · ? 帮助';
  let content: React.ReactNode;
  let actions: ActionItem[] = [];
  let readingText: string | undefined;
  let readerNavigation: { page: number; pageCount: number; move: (direction: -1 | 1) => void } | undefined;
  const helpBodyRows = Math.max(1, size.rows - (props.onSessionNavigation ? 10 : 8));
  let configCardNavigation: { key: string; page: number; pageCount: number } | undefined;
  let confirmationText: string | undefined;
  let referenceDetailPagination: { total: number; pageRows: number } | undefined;
  let confirmationPagination: { total: number; pageRows: number } | undefined;
  let pluginRows: PluginListRowViewModel[] = [];
  let bottomActions: ActionItem[] = [];
  let listQueryActions: ActionItem[] = [];
  let selectAllPortableCandidates: ActionItem | undefined;
  let togglePluginListFilter: (() => void) | undefined;
  let movePluginListSource: ((direction: -1 | 1) => void) | undefined;
  let choosePluginListFilter: ((filter: PluginInstallFilter) => void) | undefined;
  let choosePluginListSource: ((sourceId: string) => void) | undefined;
  let toggleProjectStatusFilter: (() => void) | undefined;
  let moveProjectSection: ((direction: -1 | 1) => void) | undefined;
  let moveSourceType: ((direction: -1 | 1) => void) | undefined;
  let moveContentType: ((direction: -1 | 1) => void) | undefined;
  let entityCardNavigation: { itemCount: number; factRows: number[]; lineLimit: number } | undefined;
  let graphLayout: ReturnType<typeof projectDependencyGraphView> | undefined;
  let graphProjection: ReturnType<typeof buildUnifiedDependencyGraphProjection> | undefined;
  let graphRowBudget = 1;
  let returnToPreviousInstallPlatform: (() => void) | undefined;
  let visibleConfigTabs: ConfigTab[] = [];
  let activeConfigTabId: string | undefined;
  const dynamicMenu = plugin && route.name === 'platform'
        ? buildPlatformActions(plugin, route.platform).filter((action) =>
          action.id === 'addScope' || !('scope' in action) || action.scope === platformSelectedScope)
        : undefined;
  let dynamicActionIds: string[] | undefined;
  let dynamicActionSignature: string | undefined;
  let effectiveFocus = focus;
  const pageActionBudget = (staticRows = 0): number => contentRowBudget({
    terminalRows: size.rows,
    description: Boolean(actionError ?? description),
    compact: policy.mode === 'compact',
    staticRows: staticRows
      + Math.max(0, wrapConsoleText(actionError ?? description ?? '', size.columns - 2).length - 1)
      + Math.max(0, wrapConsoleText(title, size.columns - 2).length - 1),
  });
  const suggestionActions = (
    scalar: PluginConfigScalarField, current: unknown, select: (value: PluginConfigScalar) => void, custom: () => void,
  ): ActionItem[] => [
    { label: '自定义', run: custom },
    ...(suggestions.items.length ? suggestions.items
      : suggestions.status && suggestions.status !== 'not-applicable' ? scalar.choices?.presets ?? [] : []).map((item) => ({
      label: `${safeConfigText(item.title)}${item.recommended ? '（推荐）' : ''}`,
      description: item.description ? safeConfigText(item.description) : undefined,
      selected: item.value === current,
      run: () => select(item.value),
    })),
  ];
  const suggestionRows = (items: ActionItem[]): React.JSX.Element => {
    const compact = policy.mode === 'compact';
    const viewport = actionViewport(items, compact, focus, scrollOffset, pageActionBudget(2));
    return <SemanticRows actions={items} focus={focus} kind="choice" compact={compact}
      offset={viewport.offset} limit={viewport.limit} />;
  };
  let detailNavigation: { maxOffset: number; lineLimit: number } | undefined;
  const detailCardContent = (
    subject: NonNullable<ReturnType<TuiController['getPluginDetailSubject']>>,
    completionLines: string[] = [],
  ): React.JSX.Element => {
    const cardWidth = size.columns - 2;
    const card = pluginDetailCardLayout(subject, cardWidth);
    const availableRows = pageActionBudget(completionLines.length);
    const actionRows = Math.min(3, actions.filter((action) => action.role !== 'navigation').length);
    const lineLimit = Math.max(1, availableRows - actionRows - 4);
    const maxOffset = Math.max(0, card.factRows - lineLimit);
    const lineOffset = Math.min(batchTargetOffset, maxOffset);
    detailNavigation = { maxOffset, lineLimit };
    const cardHeight = entityCardWindowHeight(card, lineOffset, lineLimit);
    currentActionViewportLineBudget = Math.max(1,
      pageActionBudget(completionLines.length) - cardHeight);
    const viewport = actionViewport(actions, true, focus, scrollOffset,
      currentActionViewportLineBudget);
    help = [
      '↑↓ 连续阅读与选择', 'PgUp/PgDn 翻动',
      ...(actions[focus]?.run && !actions[focus]?.disabled ? ['Enter 选择'] : []),
      'Esc 返回',
    ].join(' · ');
    return <Box flexDirection="column">
      {completionLines.map((line, index) => <Text key={`completion:${index}`}
        color={tuiTheme.statusColors.success}>{line}</Text>)}
      <PluginDetailCard subject={subject} width={cardWidth}
        lineOffset={lineOffset} lineLimit={lineLimit} />
      <SemanticRows actions={actions} focus={focus} kind="action" compact
        offset={viewport.offset} limit={viewport.limit} />
    </Box>;
  };
  const readingPage = (
    text: string,
    columns: number,
    rows: number,
    offset: 'batch' | 'scroll' | 'portable' = 'batch',
  ): React.JSX.Element => {
    const current = offset === 'scroll' ? scrollOffset
      : offset === 'portable' ? portableResultDetailOffset : batchTargetOffset;
    const page = readerPage({ text, columns, rows, page: current + 1 });
    readerNavigation = {
      page: page.page,
      pageCount: page.pageCount,
      move: (direction) => {
        const next = Math.min(page.pageCount, Math.max(1, page.page + direction)) - 1;
        if (offset === 'scroll') setScrollOffset(next);
        else if (offset === 'portable') setPortableResultDetailOffset(next);
        else setBatchTargetOffset(next);
      },
    };
    return <Reader text={text} columns={columns} rows={rows} page={page.page}
      highlightChanges={Boolean(scopedFlow && !showTechnical)} />;
  };
  const pagedItems = (total: number, rows: number, offset = batchTargetOffset) =>
    paginateWrappedRows({
      lines: Array.from({ length: total }, (_, index) => String(index)),
      rows,
      page: Math.floor(offset / Math.max(1, rows)) + 1,
    });
  const dependencyPlacementStaticRows = (policy.mode === 'compact' ? 3 : 10)
    + (snapshot.installPlacementDraft?.exactRootTargets?.length ?? 0);
  const actionViewportStaticRows = route.name === 'dependencyPlacement'
    ? dependencyPlacementStaticRows
    : route.name === 'pluginDetail' ? policy.mode === 'compact' ? 6 : 8
    : route.name === 'operationHistory' ? 4
      : route.name === 'operationReportPreview' ? 5 : 0;
  let currentActionViewportLineBudget = pageActionBudget(actionViewportStaticRows);
  const responsiveBudget = (compactRows: number, standardRows: number): number => {
    const baseline = policy.mode === 'compact' ? 18 : 24;
    const base = policy.mode === 'compact' ? compactRows : standardRows;
    return base + Math.max(0, size.rows - baseline);
  };
  const resolveSourceTechnicalDiagnostic = (sourceId: string): DiagnosticSummaryViewModel => {
    const overview = props.controller.getSourceOverview(sourceId);
    const freshness = props.controller.getCatalogFreshness(sourceId);
    const diagnostic = sourceDiagnostic(
      sourceId,
      overview.health?.state ?? overview.source?.state,
      overview.detail,
      props.controller.getCatalogGeneration(sourceId),
      freshness,
    );
    const evidenceContext: NonNullable<DiagnosticSummaryViewModel['technical']>['context'] = [
      { key: 'sourcePolicy', value: overview.detail?.type === 'path'
        ? 'path' : overview.detail?.refPolicy === 'explicit' ? 'explicit' : 'cliChannel' },
      ...(freshness?.checkedAt
        ? [{ key: 'freshness' as const, value: freshness.checkedAt }]
        : []),
      ...(freshness?.candidate
        ? [{ key: 'candidate' as const, value: JSON.stringify({
            catalogVersion: freshness.candidate.catalogVersion,
            requestedRef: freshness.candidate.requestedRef,
            resolvedCommit: freshness.candidate.resolvedCommit,
          }) }]
        : []),
    ];
    if (diagnostic) return {
      ...diagnostic,
      ...(diagnostic.technical ? { technical: {
        ...diagnostic.technical,
        ...(diagnostic.technical.requestedRef || !overview.detail?.requestedRef
          ? {} : { requestedRef: overview.detail.requestedRef }),
        ...(diagnostic.technical.resolvedCommit || !overview.detail?.resolvedCommit
          ? {} : { resolvedCommit: overview.detail.resolvedCommit }),
        context: [...(diagnostic.technical.context ?? []), ...evidenceContext],
      } } : {}),
    };
    return {
      severity: 'warning',
      title: '来源解析详情',
      userMessage: '来源当前可用。',
      impact: [{ state: 'preserved', message: '当前来源状态没有阻止操作。' }],
      nextStep: '返回来源详情。',
      technical: {
        code: 'catalogSourceReady',
        stage: 'resolve-source',
        sourceId,
        ...(overview.detail?.requestedRef ? { requestedRef: overview.detail.requestedRef } : {}),
        ...(overview.detail?.resolvedCommit ? { resolvedCommit: overview.detail.resolvedCommit } : {}),
        context: evidenceContext,
      },
    };
  };
  const moveBatchTargetPage = (total: number, pageRows: number, direction: -1 | 1): void => {
    setBatchTargetOffset((value) => {
      const page = pagedItems(total, pageRows, value);
      return pagedItems(total, pageRows, (page.page + direction - 1) * pageRows).offset;
    });
  };
  const pluginListRowIds = (
    _mode: 'browse' | 'installed',
    items: PluginListItemViewModel[],
    _queryValue = query,
    _sourceUnavailable = false,
  ): string[] => {
    if (items.length === 0) return [];
    return items.map((item) => item.pluginId);
  };

  const go = (next: TuiRoute): void => {
    if (guidedSetup && route.name === 'configFields') {
      guidedAbort.current?.abort();
      setGuidedBusy(false);
    }
    scopedFlowToken.current += 1;
    if (scopedFlow?.stage === 'preparing') props.controller.cancelScopedPreparation();
    if (scopedFlow?.stage === 'review' || scopedFlow?.stage === 'risk')
      void props.controller.discardScopedPlan(scopedFlow.plan);
    scopedFlowBusy.current = false;
    setScopedFlow(undefined);
    const leavingContext: TuiPageContext = {
      focusIndex: route.name === 'intentInventory' || route.name === 'platform' ? effectiveFocus : focus,
      scrollOffset,
      entityLineOffset: entityCardNavigation || route.name === 'pluginDetail' ? batchTargetOffset : undefined,
      query,
      installFilter,
      sourceTabId: route.name === 'pluginList' ? route.sourceId ?? 'all' : undefined,
      focusedEntityId: route.name === 'pluginList'
        ? pluginRows[focus]?.pluginId
        : route.name === 'pluginContent' ? actions[focus]?.actionId?.replace(/^content:/u, '')
        : route.name === 'batchSelection' ? actions[focus]?.pluginId
        : route.name === 'intentInventory' ? actions[effectiveFocus]?.pluginId
          : route.name === 'sourceList' ? actions[focus]?.actionId?.replace(/^source:/u, '')
            : route.name === 'portableSkillSelect' ? actions[focus]?.actionId : undefined,
      ...(route.name === 'intentInventory' || route.name === 'platform'
        ? { focusedActionId: actions[effectiveFocus]?.actionId } : {}),
    };
    props.controller.updatePageContext(leavingContext);
    if (route.name === 'intentInventory') {
      const key = route.scope === 'project' ? `project:${route.projectKey ?? ''}` : 'user';
      scopedPageContext.current[key] = { ...snapshot.router.current.context, ...leavingContext };
    }
    const enteringContext = next.name === 'intentInventory'
      ? scopedPageContext.current[next.scope === 'project' ? `project:${next.projectKey ?? ''}` : 'user']
      : undefined;
    props.controller.push(next, enteringContext);
    if (route.name === 'pluginContent') setContentReader(undefined);
    setFocus(enteringContext?.focusIndex ?? 0);
    if (next.name === 'pluginDetail' || next.name === 'sourceDetail'
      || next.name === 'intentInventory') setBatchTargetOffset(0);
    setScrollOffset(enteringContext?.scrollOffset ?? 0);
    setQuery(enteringContext?.query ?? '');
    setSearchFocus(false);
    if (next.name === 'pluginList') {
      setInstallFilter(next.mode === 'installed' ? 'installed' : 'all');
    }
    setShowTechnical(false);
    setActionError(undefined);
  };
  const beginScopedTask = (
    request: ScopedTaskRequest,
    prepare = () => props.controller.prepareScopedTask(request),
    continueGuided = false,
  ): void => {
    if (scopedFlowBusy.current) return;
    scopedFlowBusy.current = true;
    const token = ++scopedFlowToken.current;
    setShowTechnical(false); setBatchTargetOffset(0);
    setScopedFlow({ stage: 'preparing', scope: request.scope, request: request.kind, focus: 0 });
    void prepare().then(async (plan) => {
      if (scopedFlowToken.current !== token) {
        void props.controller.discardScopedPlan(plan);
        return;
      }
      if (plan.kind === 'recovery' && request.kind === 'recovery') {
        const preflight = guidedSetupPreflight(plan.plan);
        if (preflight.targets.length) {
          await props.controller.discardScopedPlan(plan);
          if (scopedFlowToken.current !== token) return;
          scopedFlowBusy.current = false;
          if (continueGuided) {
            openGuidedSetup(preflight.targets[0]!, request);
          } else {
            setScopedFlow({ stage: 'setup', scope: request.scope, request, preflight, focus: 0 });
          }
          return;
        }
      }
      scopedFlowBusy.current = false;
      if (plan.kind === 'recovery' && request.skippedConfigTargets?.length) {
        plan.skippedConfigTargets = request.skippedConfigTargets;
      }
      setScopedFlow({ stage: 'review', scope: request.scope, request, plan, focus: 0 });
    }).catch((error) => {
      if (scopedFlowToken.current !== token) return;
      scopedFlowBusy.current = false;
      setScopedFlow({ stage: 'result', scope: request.scope,
        errorCode: safeDiagnosticCode(error instanceof TuiOperationBlockedError ? error.code : error instanceof Error ? error.message : undefined,
          'recoveryPreparationFailed'), focus: 0 });
    });
  };
  function openGuidedSetup(target: GuidedConfigTarget, request?: ScopedRecoveryRequest): void {
    setScopedFlow(undefined);
    guidedAbort.current?.abort();
    guidedTouched.current.clear();
    guidedPrefillKey.current = undefined;
    setGuidedBadges({});
    setGuidedNotice(undefined);
    setGuidedBusy(false);
    setConfigSaveState(undefined);
    setConfigActionError(undefined);
    const layer = { profile: target.profile, context: target.context };
    const flowId = props.controller.beginGuidedConfig(target.pluginId, layer);
    setGuidedSetup({ target, request, flowId });
    setFocus(0); setScrollOffset(0);
  }

  function openIssueConfig(issue: UserIssueViewModel, fallbackPluginId: string): void {
    const layer = issue.configLayer ?? { profile: issue.platform ?? 'common', context: issue.scope ?? 'user' };
    if (issue.category === 'requiredConfigMissing' && (!issue.requiredFields?.length || issue.requiredFields.some((field) =>
      field.type === 'missing-required'))) {
      openGuidedSetup({ pluginId: issue.pluginId ?? fallbackPluginId, profile: layer.profile,
        context: layer.context, fieldKeys: issue.requiredFields?.filter((field) => field.type === 'missing-required').map((field) => field.key) ?? [] });
      return;
    }
    props.controller.beginGuidedConfig(issue.pluginId ?? fallbackPluginId, layer);
    setFocus(0); setScrollOffset(0);
  }

  const agentSummaries = (pluginId?: string): Partial<Record<PlatformTarget, { symbol: string; label: string; count: number }>> => {
    const entries = pluginId ? [pluginId] : props.controller.listPlugins({ mode: 'browse' }).map((entry) => entry.pluginId);
    return Object.fromEntries((agentSettings?.preferences.targets ?? []).map((target) => {
      const facts = entries.flatMap((id) => props.controller.getPluginDetailSubject(id)?.placements
        .filter((fact) => (fact.agent ?? fact.platform) === target) ?? []);
      const count = new Set(entries.filter((id) => props.controller.getPluginDetailSubject(id)?.placements
        .some((fact) => (fact.agent ?? fact.platform) === target))).size;
      const symbol = facts.some((fact) => fact.projectState === 'blocked' || fact.statusState === 'blocked') ? '×'
        : facts.some((fact) => fact.observation === 'unknown' || fact.projectState === 'unknown') ? '?'
          : facts.some((fact) => fact.projectState === 'pending' || fact.statusState === 'needsSync'
            || fact.statusState === 'absent' || fact.statusState === 'orphaned') ? '↻'
            : facts.length ? '✓' : '?';
      return [target, { symbol, count, label: symbol === '✓' ? '已安装' : symbol === '↻' ? '待同步'
        : symbol === '×' ? '安装受阻' : '未确认' }];
    }));
  };
  const openAgentManagement = (pluginId?: string): void => {
    setAgentWelcome(false);
    void props.controller.readAgentSettings().then((settings) => {
      setAgentSettings(settings); setAgentSettingsError(undefined);
      setScopedFlow({ stage: 'agents', scope: settings.context, settings, pluginId, focus: 0 });
    }).catch(() => setAgentSettingsError('无法读取 Agent 设置，请检查本机配置。'));
  };
  const closeScopedFlow = (): void => {
    scopedFlowToken.current += 1;
    scopedFlowBusy.current = false;
    if (scopedFlow?.stage === 'preparing') props.controller.cancelScopedPreparation();
    if (scopedFlow?.stage === 'review' || scopedFlow?.stage === 'risk')
      void props.controller.discardScopedPlan(scopedFlow.plan);
    setScopedFlow(undefined);
    if (scopedFlow?.stage === 'result' && scopedFlow.receipt?.ok && route.name === 'pluginWriteTask') {
      const parent = props.controller.pluginWriteTaskReturnRoute(route);
      if (parent.name === 'pluginWriteTask' && parent.goal !== route.goal) {
        props.controller.back();
      } else {
        props.controller.replace({ name: 'pluginDetail', pluginId: route.pluginId });
      }
      setFocus(0); setScrollOffset(0); setQuery('');
    }
  };
  const executeScopedReview = (plan: ScopedTuiPlan): void => {
    if (scopedFlowBusy.current) return;
    scopedFlowBusy.current = true;
    const token = ++scopedFlowToken.current;
    const request = scopedFlow?.stage === 'review' || scopedFlow?.stage === 'risk'
      ? scopedFlow.request : undefined;
    const batchOwner = batchDraft && (route.name === 'batchSelection' || route.name === 'batchPlacement'
      || route.name === 'batchInstallScope' || route.name === 'batchInstallPlatforms'
      || route.name === 'pluginWriteTask' && route.batchOrigin?.flowId === batchDraft.flowId);
    const nestedTaskParent = route.name === 'pluginWriteTask' && route.goal === 'update'
      ? props.controller.pluginWriteTaskReturnRoute(route) : undefined;
    setScopedFlow({ stage: 'progress', scope: plan.scope, plan, focus: 0 });
    void props.controller.executeScopedTask(plan).then((outcome) => {
      if (scopedFlowToken.current !== token) return;
      scopedFlowBusy.current = false;
      if (outcome.kind === 'recoveryReview') {
        const nextRequest = request?.kind === 'recovery'
          ? { ...request, refresh: false } : request;
        if (!nextRequest) {
          setScopedFlow({ stage: 'result', scope: plan.scope,
            errorCode: 'recoveryReprepareFailed', focus: 0 });
          return;
        }
        beginScopedTask(nextRequest, async () => outcome.plan);
        return;
      }
      setScopedFlow({ stage: 'result', scope: plan.scope, plan,
        ...(request ? { request } : {}),
        ...(outcome.kind === 'recovery' ? { receipt: outcome.receipt } : { changed: outcome.changed }),
        focus: 0 });
      if (batchOwner && outcome.kind === 'recovery' && outcome.receipt.ok
        && !(route.name === 'pluginWriteTask' && nestedTaskParent?.name === 'pluginWriteTask'
          && nestedTaskParent.goal !== route.goal)) {
        setBatchDraft(undefined);
        props.controller.replace({ name: 'pluginList', mode: 'installed' });
      }
      void props.controller.load().then(() => props.controller.refreshScopedInventory(plan.scope))
        .catch((error: unknown) => props.controller.recordUiFailure(error,
          { code: 'tuiScopedStatusReloadFailed', stage: 'scoped-status-reload' }));
    }).catch((error) => {
      if (scopedFlowToken.current !== token) return;
      scopedFlowBusy.current = false;
      setScopedFlow({ stage: 'result', scope: plan.scope, plan,
        ...(request ? { request } : {}),
        errorCode: safeDiagnosticCode(error instanceof Error ? error.message : undefined,
          'recoveryFailed'), focus: 0 });
    });
  };
  const closeBatchSelectionTools = (): void => {
    if (!batchDraft) return;
    const candidates = batchCandidates(batchDraft);
    const anchor = batchSelectionAnchor.current;
    const retained = anchor?.frameId === snapshot.router.currentFrameId
      ? candidates.findIndex((candidate) => candidate.pluginId === anchor.pluginId) : -1;
    const nextFocus = retained >= 0 ? retained
      : Math.min(anchor?.index ?? 0, Math.max(0, candidates.length - 1));
    setBatchDraft((current) => current ? { ...current, showSelectionTools: false } : current);
    setFocus(nextFocus);
    setScrollOffset(Math.min(anchor?.scrollOffset ?? 0, nextFocus));
  };
  const toggleTechnical = (): void => {
    if (portableResultDetailOpen) setFocus(portableResultDetailReturnFocus.current);
    setPortableResultDetailOpen(false);
    setPortableResultDetailOffset(0);
    setShowTechnical((value) => !value);
    if (!(route.name === 'result' && snapshot.result
      && 'operationKind' in snapshot.result
      && snapshot.result.operationKind === 'portableInstall')) {
      setBatchTargetOffset(0);
    }
  };
  const restorePageContext = (): void => {
    const restoredFrame = props.controller.snapshot.router.current;
    const restored = restoredFrame.context;
    let restoredFocus = restored.focusIndex ?? 0;
    let itemCount: number | undefined;
    if (restoredFrame.route.name === 'pluginList') {
      const items = props.controller.listPlugins({
        mode: restoredFrame.route.mode,
        ...(restoredFrame.route.sourceId ? { sourceId: restoredFrame.route.sourceId } : {}),
        ...(restored.query ? { query: restored.query } : {}),
        installFilter: restored.installFilter ?? 'all',
      });
      const rowIds = pluginListRowIds(restoredFrame.route.mode, items, restored.query ?? '');
      const restoredEntityIndex = restored.focusedEntityId
        ? rowIds.indexOf(restored.focusedEntityId) : -1;
      itemCount = rowIds.length;
      restoredFocus = restoredEntityIndex >= 0
        ? restoredEntityIndex
        : Math.min(restoredFocus, Math.max(0, rowIds.length - 1));
    } else if (restoredFrame.route.name === 'intentInventory') {
      const actionId = restored.focusedActionId
        ?? (restored.focusedEntityId ? `inventory-root:${restored.focusedEntityId}`
          : 'inventory-recheck');
      dynamicMenuFocus.current = {
        routeKey: JSON.stringify(restoredFrame.route), actionIds: '', focusedActionId: actionId,
      };
    } else if (restoredFrame.route.name === 'platform') {
      dynamicMenuFocus.current = {
        routeKey: JSON.stringify(restoredFrame.route), actionIds: '',
        focusedActionId: restored.focusedActionId,
      };
    } else if (restoredFrame.route.name === 'pluginContent') {
      const overview = props.controller.getPluginContentOverview(restoredFrame.route.pluginId);
      const items = (overview?.items ?? []).filter((item) =>
        contentMatches(restored.query ?? '', item)
        && (restored.contentTypeTab === undefined || restored.contentTypeTab === 'all'
          || item.type === restored.contentTypeTab));
      const index = items.findIndex((item) => item.id === restored.focusedEntityId);
      itemCount = items.length + 2;
      restoredFocus = index >= 0 ? index : Math.min(restoredFocus, Math.max(0, itemCount - 1));
    } else if (restoredFrame.route.name === 'batchSelection' && batchDraft) {
      const candidates = batchCandidates(batchDraft);
      const entityIndex = candidates.findIndex((candidate) => candidate.pluginId === restored.focusedEntityId);
      itemCount = candidates.length + 3;
      restoredFocus = entityIndex >= 0 ? entityIndex : Math.min(restoredFocus, Math.max(0, itemCount - 1));
    } else if (restoredFrame.route.name === 'sourceList') {
      const sources = matchingSources(props.controller, restored.query ?? '', restored.sourceTypeTab ?? 'all');
      itemCount = sources.length + 3;
      const entityIndex = restored.focusedEntityId
        ? sources.findIndex((source) => source.id === restored.focusedEntityId)
        : -1;
      restoredFocus = entityIndex >= 0
        ? entityIndex
        : Math.min(restoredFocus, Math.max(0, itemCount - 1));
    } else if (restoredFrame.route.name === 'portableSkillSelect' && snapshot.portableDraft) {
      const candidates = snapshot.portableDraft.candidates.filter((candidate) =>
        queryMatches(restored.query ?? '', candidate.name,
          candidate.shortDescription ?? candidate.description.split(/[。！？\n]/u)[0]));
      const entityIndex = candidates.findIndex((candidate) =>
        `skill:${candidate.providerPluginId}:${candidate.name}` === restored.focusedEntityId);
      itemCount = candidates.length + 2;
      restoredFocus = entityIndex >= 0 ? entityIndex : Math.min(restoredFocus, Math.max(0, itemCount - 1));
    }
    const dynamicMenuRoute = restoredFrame.route.name === 'intentInventory'
      || restoredFrame.route.name === 'platform';
    let restoredScroll = dynamicMenuRoute
      ? restored.scrollOffset ?? 0
      : Math.min(restored.scrollOffset ?? 0, Math.max(0, (itemCount ?? 1) - 1));
    if (!dynamicMenuRoute) {
      if (restoredFocus < restoredScroll) restoredScroll = restoredFocus;
      else if (restoredFocus >= restoredScroll + 4) restoredScroll = Math.max(0, restoredFocus - 3);
    }
    setFocus(restoredFocus);
    setScrollOffset(restoredScroll);
    setBatchTargetOffset(restored.entityLineOffset ?? 0);
    setQuery(restored.query ?? '');
    setInstallFilter(restored.installFilter ?? 'all');
    setSearchFocus(false);
  };
  const beginConfigFlow = (pluginId: string): void => {
    props.controller.updatePageContext({
      focusIndex: focus,
      scrollOffset,
      query,
      installFilter,
      sourceTabId: route.name === 'pluginList' ? route.sourceId ?? 'all' : undefined,
    });
    props.controller.beginConfigFlow(pluginId);
    setFocus(0);
    setScrollOffset(0);
    setQuery('');
    setSearchFocus(false);
    setShowTechnical(false);
    setActionError(undefined);
  };
  const moveBatchStage = (stage: BatchDraft['stage']): void => {
    const restored = batchDraft?.stageView?.[stage];
    setBatchDraft((current) => current ? {
      ...current,
      stage,
      stageView: {
        ...current.stageView,
        [current.stage]: { focusIndex: focus, scrollOffset },
      },
    } : current);
    setFocus(restored?.focusIndex ?? 0);
    setScrollOffset(restored?.scrollOffset ?? 0);
    setActionError(undefined);
  };
  const back = (): void => {
    if (route.name === 'configFields' && guidedSetup && snapshot.router.currentFlowId === guidedSetup.flowId && !route.view) {
      guidedAbort.current?.abort();
      setGuidedSetup(undefined); setGuidedBusy(false);
      props.controller.finishGuidedConfig(guidedSetup.flowId);
      restorePageContext();
      return;
    }
    if (route.name === 'pluginContent') setContentReader(undefined);
    if (route.name === 'sourceEdit'
      && sourceDraft
      && sourceDraft.owner === route.owner
      && sourceDraftChanges(sourceDraft).length === 0) setSourceDraft(undefined);
    if (route.name === 'sourceAdd'
      && route.returnToDraft
      && sourceDraft
      && sourceDraft.owner === route.owner
      && sourceDraftChanges(sourceDraft).length === 0) setSourceDraft(undefined);
    if (route.name === 'result') props.controller.leaveResult();
    else props.controller.back();
    restorePageContext();

    setActionError(undefined);
  };
  const acceptSourceFieldAndBack = (): void => {
    props.controller.back();
    restorePageContext();
    setActionError(undefined);
  };
  const showSafeUiFailure = (error: unknown, code: string, stage: string): void => {
    if (error instanceof Error && error.name === 'AbortError') return;
    const recordId = props.controller.recordUiFailure(error, { code, stage });
    go({ name: 'operationDiagnostic', recordId });
  };
  const leaveResult = (target?: TuiRoute): void => {
    props.controller.leaveResult(target);
    restorePageContext();
    setShowTechnical(false);
    setActionError(undefined);
  };
  const beginReview = (intent: OperationIntent, returnRoute?: TuiRoute): void => {
    setSplitTaskReview(undefined);
    const agentForPlatform = (platform: PlatformName): AgentId => platform;
    if (intent.kind === 'pluginWrite') {
      const agents: AgentId[] = intent.platform === 'both' ? ['codex', 'claude']
        : [agentForPlatform(intent.platform)];
      beginScopedTask({ kind: 'recovery', scope: intent.scope,
        command: intent.action === 'refreshAndSync' ? 'sync' : intent.action,
        selectors: [intent.pluginId], targets: agents,
        exactTargets: agents.map((agent) => ({ pluginId: intent.pluginId, agent })),
        ...(intent.action === 'refreshAndSync' ? { refresh: true } : {}),
        ...(intent.force ? { force: true } : {}),
        ...(intent.dependencyScopeOverrides
          ? { dependencyScopeOverrides: intent.dependencyScopeOverrides } : {}),
        ...(intent.saveDependencyScopeOverrides ? { saveDependencyScopeOverrides: true } : {}),
        ...(intent.scriptTimeoutMs !== undefined ? { scriptTimeoutMs: intent.scriptTimeoutMs } : {}),
      });
      return;
    }
    if (intent.kind === 'pluginWriteTask') {
      const scopes = new Set(intent.targets.map((target) => target.scope));
      if (scopes.size !== 1) {
        setActionError('个人与项目目标需要分别确认，请先选择同一范围。'); return;
      }
      const exactTargets = intent.targets.map((target) => ({ pluginId: target.pluginId,
        agent: agentForPlatform(target.platform) }));
      beginScopedTask({ kind: 'recovery', scope: intent.targets[0]!.scope,
        command: intent.goal === 'update' ? 'reinstall' : 'sync',
        ...(intent.goal === 'update' ? { allowDependencySelectors: true } : {}),
        selectors: [...new Set(exactTargets.map((target) => target.pluginId))],
        targets: [...new Set(exactTargets.map((target) => target.agent))], exactTargets,
        ...(intent.scriptTimeoutMs !== undefined ? { scriptTimeoutMs: intent.scriptTimeoutMs } : {}) });
      return;
    }
    if (intent.kind === 'pluginWriteBatch') {
      const targets = intent.selection.kind === 'targets' ? intent.selection.targets
        : intent.selection.pluginIds.flatMap((pluginId) =>
          (intent.platform === 'both' ? ['codex', 'claude'] as const : [intent.platform])
            .map((platform) => ({ pluginId, platform, scope: intent.scope })));
      const scopes = new Set(targets.map((target) => target.scope));
      if (scopes.size !== 1) {
        setActionError('个人与项目目标需要分别确认，请先选择同一范围。'); return;
      }
      const exactTargets = targets.map((target) => ({ pluginId: target.pluginId,
        agent: agentForPlatform(target.platform) }));
      beginScopedTask({ kind: 'recovery', scope: targets[0]!.scope, command: intent.action,
        selectors: [...new Set(exactTargets.map((target) => target.pluginId))],
        targets: [...new Set(exactTargets.map((target) => target.agent))], exactTargets,
        ...(intent.dependencyScopeOverrides ? { dependencyScopeOverrides: intent.dependencyScopeOverrides } : {}),
        ...(intent.saveDependencyScopeOverrides ? { saveDependencyScopeOverrides: true } : {}),
        ...(intent.scriptTimeoutMs !== undefined ? { scriptTimeoutMs: intent.scriptTimeoutMs } : {}) });
      return;
    }
    pendingReviewIntentRef.current = intent;
    setPendingReviewIntent(intent);
    const underlyingResultRoute = returnRoute ?? (route.name === 'result' && snapshot.result && 'returnRoute' in snapshot.result
      ? snapshot.result.returnRoute
      : undefined);
    props.controller.updatePageContext({
      focusIndex: route.name === 'platform' ? effectiveFocus : focus,
      scrollOffset,
      query,
      installFilter,
      sourceTabId: route.name === 'pluginList' ? route.sourceId ?? 'all' : undefined,
      ...(route.name === 'platform'
        ? { focusedActionId: actions[effectiveFocus]?.actionId } : {}),
    });
    props.controller.startReviewPreparation(intent, underlyingResultRoute);
    setFocus(0);
    setScrollOffset(0);
  };
  useEffect(() => {
    if (route.name !== 'pluginWriteTask' || route.goal !== 'restore') return;
    if (snapshot.router.current.context.autoPreparedRestore) return;
    const retainedTargetKeys = route.targetKeys ? new Set(route.targetKeys) : undefined;
    const allCandidates = props.controller.listPluginWriteTaskCandidates('restore');
    const currentTargetKeys = new Set(allCandidates.map(pluginWriteTaskTargetKey));
    if (route.targetKeys?.some((targetKey) => !currentTargetKeys.has(targetKey))) return;
    const candidates = allCandidates
      .filter((candidate) => retainedTargetKeys
        ? retainedTargetKeys.has(pluginWriteTaskTargetKey(candidate))
        : candidate.target.pluginId === route.pluginId);
    if (candidates.length === 0 || candidates.some((candidate) => !candidate.eligible)) return;
    if (new Set(candidates.map((candidate) => candidate.target.scope)).size > 1) return;
    props.controller.updatePageContext({ autoPreparedRestore: true });
    beginReview({
      kind: 'pluginWriteTask',
      goal: 'restore',
      targets: candidates.map((candidate) => candidate.target),
      executionPolicy: 'all',
    }, props.controller.pluginWriteTaskReturnRoute(route));
  }, [
    props.controller,
    route.name,
    route.name === 'pluginWriteTask' ? route.goal : '',
    route.name === 'pluginWriteTask' ? route.pluginId : '',
    route.name === 'pluginWriteTask' ? route.targetKeys?.join('\0') ?? '' : '',
    snapshot.router.current.context.autoPreparedRestore,
    snapshot.viewModel,
  ]);
  const openBatchSelection = (action?: BatchPluginWriteAction): void => {
    props.controller.updatePageContext({
      focusIndex: focus,
      scrollOffset,
      query,
      installFilter,
      sourceTabId: route.name === 'pluginList' ? route.sourceId ?? 'all' : undefined,
      focusedEntityId: route.name === 'pluginList' ? pluginRows[focus]?.pluginId : undefined,
    });
    props.controller.beginPluginWriteBatch();
    const flowId = props.controller.snapshot.router.currentFlowId;
    if (!flowId) throw new Error('批量插件流程缺少 flowId。');
    setBatchDraft({
      flowId,
      ...(action ? { action } : {}),
      mode: route.name === 'pluginList' ? route.mode : action === 'install' ? 'browse' : 'installed',
      stage: 'select',
      selection: 'selected',
      selectedPluginIds: [],
      platform: 'both',
      scope: 'project',
      ...(route.name === 'pluginList' && route.sourceId ? { sourceId: route.sourceId } : {}),
      query,
      installFilter,
      showSelected: false,
    });
    setDirty(true);
    setFocus(Math.min(focus, Math.max(0, pluginRows.length - 1)));
    setSearchFocus(false);
  };
  const batchCandidates = (draft: BatchDraft): BatchSelectionCandidate[] => {
    const mode = draft.mode;
    const frozenPluginIds = draft.frozenPluginIds ? new Set(draft.frozenPluginIds) : undefined;
    const all = props.controller.listPlugins({ mode })
      .filter((candidate) => !frozenPluginIds || frozenPluginIds.has(candidate.pluginId));
    if (draft.showSelected) {
      const byId = new Map(all.map((candidate) => [candidate.pluginId, candidate]));
      return draft.selectedPluginIds.map((pluginId) => ({
        pluginId,
        ...(byId.get(pluginId) ? { plugin: byId.get(pluginId) } : {}),
      }));
    }
    return props.controller.listPlugins({
      mode,
      ...(draft.sourceId ? { sourceId: draft.sourceId } : {}),
      ...(draft.query ? { query: draft.query } : {}),
      installFilter: draft.installFilter,
    }).filter((plugin) => !frozenPluginIds || frozenPluginIds.has(plugin.pluginId))
      .map((plugin) => ({ pluginId: plugin.pluginId, plugin }));
  };
  const batchTaskPluginIds = new Set(batchDraft ? [
    ...props.controller.listPluginWriteTaskCandidates('update'),
    ...props.controller.listPluginWriteTaskCandidates('restore'),
  ].map((entry) => entry.target.pluginId) : []);
  const batchCandidateBlockReason = (
    draft: BatchDraft,
    candidate: BatchSelectionCandidate,
  ): string | undefined => !candidate.plugin
    ? '插件已不在当前状态中，可取消选择'
    : draft.action === undefined
      && !props.controller.pluginHasInstallableTarget(candidate.plugin.pluginId)
      && !candidate.plugin.portableSkills
      && !props.controller.getPluginDetailSubject(candidate.plugin.pluginId)?.placements.some((placement) =>
        placement.actual && placement.agent && placement.agent !== 'codex' && placement.agent !== 'claude')
      && props.controller.listPluginWriteBatchTargets(
        'uninstall', [candidate.plugin.pluginId],
      ).length === 0
      && props.controller.listPluginWriteBatchTargets(
        'cleanup', [candidate.plugin.pluginId],
      ).length === 0
      && !batchTaskPluginIds.has(candidate.plugin.pluginId)
      ? '没有可用于批量处理的实际目标'
    : draft.action === 'install' && candidate.plugin.catalogEntryMissing
    ? '来源中没有可信插件定义'
    : draft.action === 'install' && candidate.plugin.sourceUnavailable
      ? '插件来源不可用'
      : draft.action === 'install' && candidate.plugin.capabilityUnsupported
        ? '当前 AW CLI 不支持插件所需功能'
        : draft.action === 'install' && !candidate.plugin.portableSkills
          && !props.controller.pluginHasInstallableTarget(candidate.plugin.pluginId)
          ? '没有可信且兼容的缺失位置'
          : undefined;
  const invalidBatchSelection = (draft: BatchDraft): string[] => {
    const frozenPluginIds = draft.frozenPluginIds ? new Set(draft.frozenPluginIds) : undefined;
    const byId = new Map(props.controller.listPlugins({ mode: draft.mode })
      .filter((plugin) => !frozenPluginIds || frozenPluginIds.has(plugin.pluginId))
      .map((plugin) => [plugin.pluginId, plugin]));
    return draft.selectedPluginIds.filter((pluginId) => batchCandidateBlockReason(draft, {
      pluginId,
      ...(byId.get(pluginId) ? { plugin: byId.get(pluginId) } : {}),
    }) !== undefined);
  };
  const persistUnifiedDependencyGraphContext = (
    pluginId: string,
    layout: ReturnType<typeof projectDependencyGraphView>,
    expandedPluginIds: ReadonlySet<string>,
    focusIndex: number,
    offset: number,
    portable = false,
  ): void => {
    dependencyGraphContexts.current.set(
      dependencyGraphContextKey(pluginId, portable ? 'portable' : 'dependencies'),
      {
        expandedPluginIds: new Set(expandedPluginIds),
        ...(layout.rows[focusIndex] ? { focusedRowId: layout.rows[focusIndex]!.id } : {}),
        ...(layout.rows[offset] ? { scrollAnchorRowId: layout.rows[offset]!.id } : {}),
      },
    );
  };
  const renderDependencyGraph = (pluginId: string, portable: boolean): void => {
    graphProjection = buildUnifiedDependencyGraphProjection({
      overviews: props.controller.listPluginDependencyOverviews(),
      rootPluginId: pluginId,
      ...(expandedDependencyPluginIds ? { expandedPluginIds: expandedDependencyPluginIds } : {}),
    });
    graphRowBudget = pageActionBudget(3
      + Number(portable && snapshot.portableDraft !== undefined)
      + (graphProjection.status.state === 'invalid' ? 4 : 0));
    const ordered = projectDependencyGraphView(graphProjection, {
      columns: size.columns - 2, rowBudget: graphRowBudget,
    });
    const currentId = ordered.rows[focus]?.id;
    const anchorId = ordered.rows[scrollOffset]?.id;
    graphLayout = projectDependencyGraphView(graphProjection, {
      columns: size.columns - 2, rowBudget: graphRowBudget,
      focusRowId: currentId, scrollAnchorRowId: anchorId,
    });
    const layout = graphLayout;
    const projection = graphProjection;
    actions = layout.rows.map((row) => ({
      actionId: row.id,
      label: row.node.displayName,
      run: () => {
        persistUnifiedDependencyGraphContext(pluginId, layout,
          expandedDependencyPluginIds ?? new Set([
            ...projection.dependencies.defaultExpandedPluginIds,
            ...projection.dependents.defaultExpandedPluginIds,
          ]), focus, layout.viewport.offset, portable);
        setGraphEvidenceOpen(false);
        setGraphPortableSelectionOpen(false);
        go({ name: 'pluginDetail', pluginId: row.node.pluginId });
      },
    }));
    const selected = layout.rows[focus] ?? layout.rows[layout.focusIndex];
    if (portable && graphPortableSelectionOpen && snapshot.portableDraft) {
      readingText = [
        `本次选择 ${snapshot.portableDraft.selectedCount} 个 Skills`,
        ...snapshot.portableDraft.candidates.filter((candidate) => candidate.selected)
          .map((candidate) => `${candidate.name} · ${candidate.providerDisplayName} · ${candidate.providerPluginId}`),
        '安装位置在最终汇总中确认。',
      ].join('\n');
      content = <Box flexDirection="column">
        {readingPage(readingText, size.columns - 2, pageActionBudget(2))}
      </Box>;
      help = '←→/PgUp/PgDn 翻页 · y 复制全文 · Esc 返回关系图';
    } else if (graphEvidenceOpen && selected?.node.edge) {
      readingText = [
        `${selected.node.displayName} · ${selected.node.edge.declared ? '已声明' : '当前已验证'}`,
        ...dependencyEvidenceLines(selected.node,
          props.controller.getPluginDetailSubject(selected.node.pluginId)),
      ].join('\n');
      content = <Box flexDirection="column">
        {readingPage(readingText, size.columns - 2, pageActionBudget(2))}
      </Box>;
      help = '←→/PgUp/PgDn 翻页 · y 复制全文 · Esc 返回关系图';
    } else {
      const selectedHasEdge = selected?.node.edge !== undefined;
      help = `↑↓ 选择节点 · → 展开 · ← 收起 · Enter 插件详情${selectedHasEdge ? ' · r 引用证据' : ''}${portable ? ' · p 已选 Skills' : ''} · Esc 返回`;
      content = <Box flexDirection="column">
        <StaticRow title="检查范围" value="当前项目和个人位置；其他项目未确认" status="muted" compact />
        {projection.status.state === 'invalid'
          ? <Callout status="error" title="依赖关系无效" description={projection.status.message} /> : null}
        <DependencyGraphView projection={projection} columns={size.columns - 2}
          rowBudget={graphRowBudget}
          focusRowId={layout.focusRowId} scrollAnchorRowId={layout.scrollAnchorRowId} />
        {selectedHasEdge ? <Box width={size.columns - 2} justifyContent="space-between">
          <Text color={tuiTheme.colors.muted}>查看当前边的完整位置引用</Text><KeyCap>r</KeyCap>
        </Box> : null}
        {portable && snapshot.portableDraft ? <Text color={tuiTheme.colors.muted}>
          本次选择 {snapshot.portableDraft.selectedCount} 个 Skills；安装位置在最终汇总确认。
        </Text> : null}
      </Box>;
    }
  };
  const toggleBatchPlugin = (pluginId: string): void => {
    setBatchDraft((current) => current ? {
      ...current,
      selectedPluginIds: current.selectedPluginIds.includes(pluginId)
        ? current.selectedPluginIds.filter((candidate) => candidate !== pluginId)
        : [...current.selectedPluginIds, pluginId],
    } : current);
  };
  const openSelectedPluginTask = (
    goal: PluginWriteTaskGoal,
    pluginIds: string[],
    scopeConstraint?: Scope,
  ): void => {
    if (batchDraft && invalidBatchSelection(batchDraft).length > 0) {
      setActionError('已选插件状态已变化。请返回选择页检查并取消失效项。');
      return;
    }
    const selected = new Set(pluginIds);
    const candidates = props.controller.listPluginWriteTaskCandidates(goal)
      .filter((candidate) => selected.has(candidate.target.pluginId)
        && (!scopeConstraint || candidate.target.scope === scopeConstraint));
    const first = candidates[0];
    if (!first) {
      setActionError(goal === 'update'
        ? '所选插件没有经过版本证据确认的更新。'
        : '所选插件没有可恢复的现有位置。');
      return;
    }
    go({
      name: 'pluginWriteTask',
      pluginId: first.target.pluginId,
      goal,
      targetKeys: candidates.map(pluginWriteTaskTargetKey),
      ...(batchDraft ? {
        batchOrigin: { flowId: batchDraft.flowId, owner: 'batch-write' as const },
      } : {}),
      ...(goal === 'update'
        ? { versionEvidence: Object.assign({}, ...[...selected].map((pluginId) => {
            const candidatePlugin = props.controller.getPluginOverview(pluginId);
            return candidatePlugin ? pluginWriteTaskVersionEvidence(
              candidatePlugin,
              candidates.filter((candidate) => candidate.target.pluginId === pluginId),
            ) : {};
          })),
          ...(batchDraft?.frozenPluginIds
            ? { recommendedPluginIds: batchDraft.selectedPluginIds.slice() }
            : {}) }
        : {}),
    });
  };
  const openRecommendedUpdateTask = (pluginIds: string[]): void => {
    props.controller.updatePageContext({
      focusIndex: focus,
      scrollOffset,
      query,
      installFilter,
      sourceTabId: route.name === 'pluginList' ? route.sourceId ?? 'all' : undefined,
      focusedEntityId: route.name === 'pluginList' ? pluginRows[focus]?.pluginId : undefined,
    });
    props.controller.beginPluginWriteBatch();
    const flowId = props.controller.snapshot.router.currentFlowId;
    if (!flowId) throw new Error('推荐更新流程缺少 flowId。');
    const frozenPluginIds = [...new Set(pluginIds)];
    setBatchDraft({
      flowId,
      recommendedGoal: 'update',
      mode: 'installed',
      stage: 'select',
      selection: 'selected',
      selectedPluginIds: frozenPluginIds.slice(),
      frozenPluginIds,
      platform: 'both',
      scope: 'project',
      ...(route.name === 'pluginList' && route.sourceId ? { sourceId: route.sourceId } : {}),
      query,
      installFilter,
      showSelected: false,
    });
    setDirty(true);
    const selected = new Set(frozenPluginIds);
    const candidates = props.controller.listPluginWriteTaskCandidates('update')
      .filter((candidate) => selected.has(candidate.target.pluginId));
    const first = candidates[0];
    if (!first) {
      setActionError('推荐插件没有经过版本证据确认的更新。');
      return;
    }
    const versionEvidence = Object.assign({}, ...frozenPluginIds.map((pluginId) => {
      const candidatePlugin = props.controller.getPluginOverview(pluginId);
      return candidatePlugin ? pluginWriteTaskVersionEvidence(
        candidatePlugin,
        candidates.filter((candidate) => candidate.target.pluginId === pluginId),
      ) : {};
    }));
    props.controller.push({
      name: 'pluginWriteTask',
      pluginId: first.target.pluginId,
      goal: 'update',
      targetKeys: candidates.map(pluginWriteTaskTargetKey),
      versionEvidence,
      recommendedPluginIds: frozenPluginIds,
      batchOrigin: { flowId, owner: 'batch-write' },
    });
    setFocus(0);
    setScrollOffset(0);
    setSearchFocus(false);
  };
  const beginPortable = async (pluginId: string): Promise<void> => {
    try {
      if (route.name === 'portableBlocker' && snapshot.portableDraft?.pluginId === pluginId) {
        await props.controller.refreshPortableInstallDraft(pluginId);
        props.controller.resetPortableFlowToPreview(
          pluginId,
          { name: 'portableSkillSelect', pluginId },
          true,
        );
      } else {
        await props.controller.preparePortableInstall(
          pluginId,
          route.name === 'portableBlocker' ? 'replace' : 'push',
        );
      }
      setFocus(0);
      setPortableSelectionView('all');
      setScrollOffset(0);
      setActionError(undefined);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      const blocker = extractPortableError(error);
      const operationRecordId = props.controller.recordUiFailure(error, {
        code: blocker.diagnosticCode,
        stage: 'prepare-portable',
      });
      const target = { name: 'portableBlocker', pluginId, ...blocker, operationRecordId } as const;
      if (props.controller.snapshot.router.current.route.name === 'portableBlocker'
        || props.controller.snapshot.router.current.route.name === 'portablePreparing') {
        props.controller.replace(target);
      } else {
        go(target);
      }
    }
  };
  const beginPortableReview = (pluginId: string, selectedScope: Scope): void => {
    props.controller.setPortableScope(selectedScope);
    try {
      props.controller.updatePageContext({ focusIndex: focus, scrollOffset });
      props.controller.startPortableInstallReviewPreparation();
      setFocus(0);
      setActionError(undefined);
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return;
      const blocker = extractPortableError(error);
      go({ name: 'portableBlocker', pluginId, ...blocker });
    }
  };
  const refreshPortableDraft = async (pluginId: string): Promise<boolean> => {
    try {
      await props.controller.refreshPortableInstallDraft(pluginId);
      return true;
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return false;
      const blocker = extractPortableError(error);
      const operationRecordId = props.controller.recordUiFailure(error, {
        code: blocker.diagnosticCode,
        stage: 'prepare-portable',
      });
      const target = { name: 'portableBlocker', pluginId, ...blocker, operationRecordId } as const;
      if (route.name === 'result') leaveResult(target);
      else props.controller.replace(target);
      setFocus(0);
      setScrollOffset(0);
      return false;
    }
  };
  const beginPluginRemoval = (
    candidate: PluginListItemViewModel,
    platform: PlatformName,
    selectedScope: Scope,
  ): void => {
    if (props.controller.getBlockingDependents(candidate.pluginId, platform, selectedScope).length > 0) {
      go({ name: 'pluginDependencies', pluginId: candidate.pluginId, view: 'removeBlocked',
        platform, scope: selectedScope });
      return;
    }
    void beginReview({
      kind: 'pluginWrite',
      action: 'uninstall',
      pluginId: candidate.pluginId,
      platform,
      scope: selectedScope,
    });
  };
  const beginSecondScope = (
    candidate: PluginListItemViewModel,
    platform: PlatformName,
    selectedScope: Scope,
  ): void => {
    setScope(selectedScope);
    setSelectedTargets([platform]);
    props.controller.beginInstallFlow(candidate.pluginId, selectedScope);
    props.controller.setInstallPlatforms([platform]);
    go({ name: 'installTargets', pluginId: candidate.pluginId });
  };
  const beginScopeConflictRecovery = (
    action: Extract<PluginMenuAction, { id: 'resolveScopeConflict' }>,
  ): void => {
    void beginReview({
      kind: 'pluginWrite',
      action: 'uninstall',
      pluginId: action.pluginId,
      platform: action.platform,
      scope: action.scope,
      recoveryDescription: action.description,
    });
  };
  const beginRestrictedForceCleanup = async (
    pluginId: string,
    platform: PlatformName,
    selectedScope: Scope,
  ): Promise<void> => {
    const candidate = await props.controller.getForceCleanupCandidate(
      pluginId,
      platform,
      selectedScope,
    );
    if (!candidate) {
      setActionError('当前没有可安全确认的受限清理目标。不属于插件、被共用、符号链接和原生内容会保持不变。');
      return;
    }
    try {
      const agent = platform;
      beginScopedTask({ kind: 'recovery', command: 'cleanup', scope: selectedScope,
        selectors: [pluginId], targets: [agent], exactTargets: [{ pluginId, agent }], force: true },
      () => props.controller.startForceCleanupReview(candidate));
      setFocus(0);
      setScrollOffset(0);
      setActionError(undefined);
    } catch (error) {
      showSafeUiFailure(error, 'tuiForceCleanupReviewFailed', 'force-cleanup-review');
    }
  };
  const beginAddSource = (): void => {
    const owner = `source-add:${Date.now()}`;
    setSourceDraft({ owner, mode: 'add', sourceId: '', type: 'git', location: '', refPolicy: 'cliChannel', ref: '', subdir: '', autoCheck: true });
    setDirty(true);
    go({ name: 'sourceAdd', step: 'type', owner });
  };
  const beginIssueSourceAdd = (sourceId: string): void => {
    const owner = `source-readd:${sourceId}:${Date.now()}`;
    setSourceDraft({ owner, mode: 'add', sourceId, type: 'git', location: '', refPolicy: 'cliChannel', ref: '', subdir: '', autoCheck: true });
    setDirty(true);
    go({ name: 'sourceAdd', step: 'type', owner });
  };
  const issueWriteIntent = (
    selectedIssue: UserIssueViewModel,
    action: UserIssueActionViewModel,
  ): OperationIntent | undefined => {
    const pluginId = action.pluginId ?? selectedIssue.pluginId;
    if (!pluginId) return undefined;
    const selectedScope = action.id === 'keepUserScope'
      ? 'project'
      : action.id === 'keepProjectScope' ? 'user' : action.scope ?? selectedIssue.scope;
    const selectedPlatform = action.platform ?? selectedIssue.platform;
    const dependencyIssue = selectedIssue.category === 'dependencyMissing'
      || selectedIssue.category === 'dependencyNotReady';
    const dependencyTargetAction = action.id === 'installDependency'
      || action.id === 'reinstallDependency';
    const sourceTargetCleanup = selectedIssue.entity.kind === 'source'
      && action.id === 'cleanup'
      && action.pluginId !== undefined
      && action.platform !== undefined
      && action.scope !== undefined;
    const targetSpecificOrigin = (dependencyIssue && !dependencyTargetAction)
      || sourceTargetCleanup;
    const consumerPluginId = targetSpecificOrigin
      ? pluginId : selectedIssue.pluginId;
    const consumerPlatform = targetSpecificOrigin
      ? selectedPlatform : selectedIssue.platform;
    const consumerScope = targetSpecificOrigin
      ? selectedScope : selectedIssue.scope;
    const writeAction = action.writeAction ?? (action.id === 'sync'
      ? 'sync'
      : action.id === 'refreshAndSync'
        ? 'refreshAndSync'
        : action.id === 'install'
          ? 'install'
          : action.id === 'reinstall'
      ? 'reinstall'
      : action.id === 'cleanup'
        ? 'cleanup'
        : action.id === 'remove' || action.id === 'keepUserScope' || action.id === 'keepProjectScope'
          ? 'uninstall'
          : undefined);
    if (!selectedScope || !selectedPlatform || !writeAction) return undefined;
    return {
      kind: 'pluginWrite',
      action: writeAction,
      pluginId,
      platform: selectedPlatform,
      scope: selectedScope,
      ...(selectedIssue.category === 'scopeConflict' && action.description
        ? { recoveryDescription: action.description }
        : {}),
      originIssue: {
        issueId: selectedIssue.issueId,
        issueKey: userIssueKey(selectedIssue),
        category: selectedIssue.category,
        actionId: action.id,
        ...(targetSpecificOrigin
          ? {
              consumerPluginId,
              consumerSourceIdentity: consumerPluginId
                ? props.controller.getPluginSourceIdentity(consumerPluginId)
                : selectedIssue.sourceIdentity,
              consumerPlatform,
              consumerScope,
              ...(dependencyIssue ? {
                dependencyPluginId: selectedIssue.dependencyPluginId,
                dependencyPlatform: selectedIssue.dependencyPlatform,
                dependencyScope: selectedIssue.dependencyScope,
                dependencyProject: selectedIssue.dependencyProject,
              } : {}),
            }
          : {}),
      },
    };
  };
  const sourceFromDraft = (draft: SourceDraft): CatalogSource => draft.type === 'git'
    ? {
        id: draft.sourceId,
        type: 'git',
        primary: false,
        url: draft.location,
        refPolicy: draft.refPolicy === 'cliChannel' ? { type: 'cliChannel' } : { type: 'explicit', ref: draft.ref },
        ...(draft.subdir ? { subdir: draft.subdir } : {}),
        ...(draft.autoCheck ? {} : { autoCheck: false }),
      }
    : {
        id: draft.sourceId,
        type: 'path',
        primary: false,
        path: draft.location,
        ...(draft.autoCheck ? {} : { autoCheck: false }),
      };
  const sourceDraftFromSource = (source: CatalogSource, owner: string): SourceDraft => source.type === 'git'
    ? {
        owner,
        mode: 'update',
        sourceId: source.id,
        type: 'git',
        location: source.url,
        refPolicy: source.refPolicy.type,
        ref: source.refPolicy.type === 'explicit' ? source.refPolicy.ref : '',
        subdir: source.subdir ?? '',
        autoCheck: source.autoCheck !== false,
      }
    : {
        owner,
        mode: 'update',
        sourceId: source.id,
        type: 'path',
        location: source.path,
        refPolicy: 'cliChannel',
        ref: '',
        subdir: '',
        autoCheck: source.autoCheck !== false,
      };
  const sourceUpdateFromDraft = (
    draft: SourceDraft,
  ): NonNullable<Extract<OperationIntent, { kind: 'sourceMutation' }>['update']> => draft.type === 'git'
    ? {
        type: 'git',
        url: draft.location,
        refPolicy: draft.refPolicy === 'cliChannel'
          ? { type: 'cliChannel' }
          : { type: 'explicit', ref: draft.ref },
        subdir: draft.subdir || null,
        autoCheck: draft.autoCheck,
      }
    : { type: 'path', path: draft.location, autoCheck: draft.autoCheck };
  const sourceDraftChanges = (draft: SourceDraft): Array<{ title: string; before?: string; after: string }> => {
    const current = draft.mode === 'update' ? props.controller.getConfiguredSource(draft.sourceId) : undefined;
    const location = (source: CatalogSource | undefined): string | undefined => source
      ? projectCatalogSourceLocation(source.type === 'git' ? source.url : source.path) : undefined;
    const rawLocation = (source: CatalogSource | undefined): string | undefined => source
      ? source.type === 'git' ? source.url : source.path : undefined;
    const ref = (source: CatalogSource | undefined): string | undefined => source?.type === 'git'
      ? source.refPolicy.type === 'cliChannel' ? '跟随 AW CLI' : source.refPolicy.ref
      : undefined;
    const candidates = [
      {
        title: draft.type === 'git' ? 'Git 仓库地址' : '本地目录',
        before: location(current),
        after: location(sourceFromDraft(draft))!,
        changed: rawLocation(current) !== draft.location,
      },
      ...(draft.type === 'git' ? [
        { title: '版本引用', before: ref(current), after: draft.refPolicy === 'cliChannel' ? '跟随 AW CLI' : draft.ref, changed: ref(current) !== (draft.refPolicy === 'cliChannel' ? '跟随 AW CLI' : draft.ref) },
        { title: 'Catalog 子目录', before: current?.type === 'git' ? current.subdir ?? '仓库根目录' : undefined, after: draft.subdir || '仓库根目录', changed: current?.type !== 'git' || (current.subdir ?? '') !== draft.subdir },
      ] : []),
      { title: '自动检查更新', before: current ? current.autoCheck !== false ? '开启' : '关闭' : undefined, after: draft.autoCheck ? '开启' : '关闭', changed: !current || (current.autoCheck !== false) !== draft.autoCheck },
    ];
    return candidates.filter((change) => change.changed)
      .map(({ changed: _changed, ...change }) => change);
  };
  const beginSourceReview = (draft: SourceDraft, activate: boolean): void => {
    const mutation = draft.mode === 'add'
      ? { action: 'add' as const, source: sourceFromDraft(draft) }
      : { action: 'update' as const, update: sourceUpdateFromDraft(draft) };
    if (activate) {
      beginReview({
        kind: 'catalogGeneration',
        action: 'activate',
        sourceId: draft.sourceId,
        sourceMutation: mutation,
      });
      return;
    }
    beginReview(draft.mode === 'add' ? {
      kind: 'sourceMutation',
      action: 'add',
      sourceId: draft.sourceId,
      source: mutation.action === 'add' ? mutation.source : undefined,
      changes: sourceDraftChanges(draft),
    } : {
      kind: 'sourceMutation',
      action: 'update',
      sourceId: draft.sourceId,
      update: mutation.action === 'update' ? mutation.update : undefined,
      changes: sourceDraftChanges(draft),
    });
  };
  const openSourceEdit = (sourceId: string): void => {
    const source = props.controller.getConfiguredSource(sourceId);
    if (!source) {
      setActionError('无法读取完整来源配置。请重新加载后重试。');
      return;
    }
    const owner = `source-update:${sourceId}:${Date.now()}`;
    setSourceDraft(sourceDraftFromSource(source, owner));
    setDirty(false);
    go({ name: 'sourceEdit', sourceId, owner });
  };
  const configLayerLabel = (layer: Pick<ConfigRouteLayer, 'profile'>): string =>
    layer.profile === 'common' ? '公共设置' : agentLabel(layer.profile);
  const fieldValueText = (field: ConfigFieldViewModel, value: unknown, full = false, configured = value !== undefined): string =>
    !configFieldCanSet(field) && configFieldCanUnset(field) ? '[redacted]' : presentConfigValue({
      definition: field.definition,
      value,
      configured,
      privateValue: field.sensitive,
      summary: field.summary,
      itemSummary: field.itemSummary,
      propertyViews: field.propertyViews,
      full,
    }).text;
  const effectiveFieldDisplay = (field: ConfigFieldViewModel): string => {
    if (field.type === 'boolean' && field.effectiveValue !== undefined) {
      return field.effectiveValue ? '开启' : '关闭';
    }
    return `${field.effectiveDisplayValue}${field.unit && field.effectiveDisplayValue !== '未设置' ? ` ${field.unit}` : ''}`;
  };
  const pendingFieldDisplay = (field: ConfigFieldViewModel, profile: ConfigProfileKey): string | undefined => {
    const draft = configDrafts[profile];
    if (!draft) return undefined;
    if (draft.removes.includes(field.key)) return '将删除此位置的覆盖并恢复继承';
    if (!Object.hasOwn(draft.updates, field.key)) return undefined;
    const value = draft.updates[field.key]!;
    const targetField = configLayerPages[profile]?.groups.flatMap((group) => group.fields)
      .find((candidate) => candidate.key === field.key);
    if (!targetField || targetField.sensitive) return '将更新';
    return fieldValueText(targetField, value);
  };
  const pendingFieldTargets = (field: ConfigFieldViewModel): Array<{ profile: ConfigProfileKey; value: string }> =>
    activeConfigLayers.flatMap((profile) => {
      const value = pendingFieldDisplay(field, profile);
      return value ? [{ profile, value }] : [];
    });
  const fieldEditor = (field: ConfigFieldViewModel): Extract<TuiRoute, { name: 'configFieldEditor' }>['editor'] => {
    return field.type;
  };
  const fieldEditorMode = (field: ConfigFieldViewModel): { mode: 'choices' } | Record<string, never> =>
    (field.choices?.length ?? 0) > 0 && !(field.definition.type === 'object' && field.definition.suggestions) || 'valueRef' in field.definition && field.definition.valueRef
      || configSuggestionScalar(field.definition) ? { mode: 'choices' } : {};
  const openConfigTarget = (candidate: ConfigCandidate): void => {
    const currentFlowId = snapshot.router.currentFlowId;
    const storedAnchor = configOverviewAnchors.current.get(candidate.pluginId);
    const storedOverviewFrameId = storedAnchor && storedAnchor.flowId === currentFlowId
      ? storedAnchor.overviewFrameId : undefined;
    const overviewFrameId = storedOverviewFrameId
      ?? props.controller.configOverviewFrameId(currentFlowId, candidate.pluginId);
    const selected = {
      ...candidate,
      ...(currentFlowId ? { flowId: currentFlowId } : {}),
      ...(overviewFrameId ? { overviewFrameId } : {}),
    };
    setConfigCandidate(selected);
    openConfigLayerTarget(candidate.layer, selected);
  };
  const updateDraft = (key: string, value: PluginConfigValue): void => {
    if (!configRoute || !currentConfigPage) return;
    setConfigActionError(undefined);
    if (activeField && editingProfile) {
      const error = invalidReferenceNotice(activeField.definition, value);
      if (error) {
        setObjectError(error);
        setInputError(error);
        return;
      }
    }
    if (arrayItem && activeArrayKey && activeArrayDraft && activeField) {
      const issues = validatePluginConfigValue(activeField.definition, value, key);
      if (issues.length) { setObjectError(issues.map(objectIssueText).join('；')); return; }
      const next = editConfigArrayDraft(activeArrayDraft, { kind: 'set', rowId: arrayItem.rowId, value: value as PluginConfigScalar | PluginConfigObject });
      setArrayDrafts((current) => ({ ...current, [activeArrayKey]: { ...next, evidence: activeArrayDraft.evidence } }));
      if (activeObjectKey) setObjectDrafts((current) => Object.fromEntries(Object.entries(current).filter(([owner]) => owner !== activeObjectKey)));
      back();
      const index = next.rows.findIndex((row) => row.rowId === next.selectedRowId);
      props.controller.updatePageContext({ focusIndex: index, scrollOffset: index });
      setFocus(index);
      setScrollOffset(index);
      return;
    }
    if (activeField?.definition.type === 'array' && activeArrayKey && activeArrayDraft
      && activeArrayDraft.initial !== undefined && configValuesEqual(activeArrayDraft.initial, value)) {
      setArrayDrafts((current) => Object.fromEntries(Object.entries(current).filter(([owner]) => owner !== activeArrayKey)));
      back();
      return;
    }
    const candidate: ConfigCandidate = {
      pluginId: configRoute.pluginId,
      layer: configRoute.layer,
      fieldKey: key,
      groupId: snapshot.router.current.context.configGroupId,
      mutations: { [key]: { kind: 'set', value } },
      editEvidence: activeArrayDraft?.evidence ?? currentConfigPage.editEvidence,
    };
    openConfigTarget(candidate);
  };
  const editArray = (edit: ConfigArrayEdit): void => {
    if (!activeArrayKey || !activeArrayDraft) return;
    const next = editConfigArrayDraft(activeArrayDraft, edit);
    setArrayDrafts((current) => ({ ...current, [activeArrayKey]: { ...next, evidence: activeArrayDraft.evidence } }));
    setObjectError(undefined);
    const index = Math.max(0, next.rows.findIndex((row) => row.rowId === next.selectedRowId));
    setFocus(index);
    setScrollOffset(index);
  };
  const openArrayItem = (rowId?: string): void => {
    if (!activeField || activeField.definition.type !== 'array' || !configRoute) return;
    setObjectError(undefined);
    go({
      name: 'configFieldEditor', pluginId: configRoute.pluginId, layer: configRoute.layer,
      fieldKey: activeField.key, editor: activeField.definition.items.type,
      ...(activeField.definition.items.choices && !(activeField.definition.items.type === 'object' && activeField.definition.items.suggestions) || 'valueRef' in activeField.definition.items && activeField.definition.items.valueRef
        || configSuggestionScalar(activeField.definition.items) ? { mode: 'choices' as const } : {}),
      arrayItem: { rowId },
      ...(nestedArray ? { nestedArray } : {}),
    });
  };
  const closeNestedArray = (): void => {
    setArrayDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== activeArrayKey)));
    setObjectError(undefined);
    back();
  };
  const commitArray = (): void => {
    if (!activeField || activeField.definition.type !== 'array' || !activeArrayDraft || !activeArrayKey) return;
    const value = arrayDraftValue(activeArrayDraft);
    const issues = validatePluginConfigValue(activeField.definition, value, activeField.key);
    if (issues.length) { setObjectError(issues.slice(0, 2).map(objectIssueText).join('；')); return; }
    if (nestedArray && parentObjectKey && parentObjectDraft) {
      const error = invalidReferenceNotice(activeField.definition, value);
      if (error) { setObjectError(error); return; }
      if (arrayDraftChanged(activeArrayDraft)) writeObjectDraft(parentObjectKey, parentObjectInitial, {
        ...parentObjectDraft, [nestedArray.propertyKey]: value as PluginConfigObject[string],
      });
      closeNestedArray();
      return;
    }
    if (!arrayDraftChanged(activeArrayDraft)) {
      setArrayDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== activeArrayKey)));
      back();
      return;
    }
    updateDraft(activeField.key, value);
  };
  const removeDraft = (key: string): void => {
    if (!configRoute) return;
    setConfigActionError(undefined);
    const candidate: ConfigCandidate = {
      pluginId: configRoute.pluginId,
      layer: configRoute.layer,
      editEvidence: currentConfigPage?.editEvidence,
      fieldKey: key,
      groupId: snapshot.router.current.context.configGroupId,
      mutations: { [key]: { kind: 'unset' } },
    };
    openConfigTarget(candidate);
  };
  const writeObjectDraft = (key: string, initial: PluginConfigObject | undefined, value: PluginConfigObject): void => {
    setObjectDrafts((current) => ({ ...current, [key]: value }));
    setChangedObjectDraftKeys((current) => configValuesEqual(initial ?? {}, value)
      ? current.filter((currentKey) => currentKey !== key)
      : [...new Set([...current, key])]);
    setObjectError(undefined);
    setConfigActionError(undefined);
  };
  const updateObjectDraft = (value: PluginConfigObject): void => {
    if (activeObjectKey) writeObjectDraft(activeObjectKey, activeObjectInitial, value);
  };
  const formatNestedIssue = (issue: ReturnType<typeof validatePluginConfigValue>[number], path: (string | number)[]): string => {
    const suffix = issue.path.segments?.slice(1) ?? (issue.path.property === undefined ? [] : [issue.path.property]);
    return safeConfigText(formatPluginConfigIssue({
      ...issue, path: { ...issue.path, segments: [...path, ...suffix] },
    }));
  };
  const objectIssueText = (issue: ReturnType<typeof validatePluginConfigValue>[number]): string => {
    if (nestedArray || (issue.path.segments?.length ?? 0) > 3) {
      return formatNestedIssue(issue, activeFieldPath);
    }
    const index = issue.path.segments?.find((part) => typeof part === 'number');
    const itemDefinition = activeTopField?.definition.type === 'array' ? activeTopField.definition.items : undefined;
    const property = issue.path.property;
    const label = property && itemDefinition?.type === 'object'
      ? activeObjectProperties?.[property]?.title ?? itemDefinition.properties?.[property]?.title ?? property
      : property ? activeObjectProperties?.[property]?.title ?? property : activeField?.title ?? issue.path.field;
    return `${index === undefined ? '' : `第 ${Number(index) + 1} 项／`}${label}：${issue.message}`;
  };
  const commitObjectDraft = (): void => {
    if (!activeField || activeField.definition.type !== 'object' || !activeObjectDraft) return;
    const issues = validatePluginConfigValue(activeField.definition, activeObjectDraft, activeField.key);
    if (issues.length > 0) {
      setObjectError(issues.slice(0, 2).map(objectIssueText).join('；'));
      return;
    }
    updateDraft(activeField.key, activeObjectDraft);
    if (activeObjectKey) {
      setChangedObjectDraftKeys((current) => current.filter((key) => key !== activeObjectKey));
    }
  };
  const objectPropertyStage = (
    definition: PluginConfigObjectPropertyField | PluginConfigAdditionalPropertiesField,
  ): Extract<TuiRoute, { name: 'configObjectPropertyEditor' }>['stage'] =>
    definition.type === 'boolean' || 'choices' in definition && definition.choices
      || 'valueRef' in definition && definition.valueRef || configSuggestionScalar(definition) ? 'choices' : 'custom';
  const openObjectProperty = (propertyKey: string, dynamic: boolean): void => {
    if (!activeField || activeField.definition.type !== 'object') return;
    const definition = activeObjectProperties?.[propertyKey]
      ?? (activeField.definition.additionalProperties === false
        ? undefined
        : activeField.definition.additionalProperties);
    if (!definition || 'const' in definition && definition.const !== undefined && !('valueRef' in definition && definition.valueRef)) return;
    if (isNestedConfigObjectArray(definition)) {
      setObjectError(undefined);
      go({
        name: 'configFieldEditor',
        pluginId: configRoute!.pluginId,
        layer: configRoute!.layer,
        fieldKey: activeField.key,
        editor: 'array',
        nestedArray: { propertyKey, ...(arrayItem ? { parentItem: arrayItem } : {}) },
      });
      return;
    }
    const exists = activeObjectDraft && Object.hasOwn(activeObjectDraft, propertyKey);
    go({
      name: 'configObjectPropertyEditor',
      pluginId: configRoute!.pluginId,
      layer: configRoute!.layer,
      fieldKey: activeField.key,
      propertyKey,
      dynamic,
      stage: exists ? 'action' : objectPropertyStage(definition),
      ...(arrayItem ? { arrayItem } : {}),
      ...(nestedArray ? { nestedArray } : {}),
    });
  };
  const updateObjectProperty = (propertyKey: string, value: PluginConfigObject[string] | undefined): boolean => {
    if (!activeField || activeField.definition.type !== 'object' || !activeObjectDraft) return false;
    const definition = activeObjectProperties?.[propertyKey] ?? activeField.definition.additionalProperties;
    const referenceError = definition && value !== undefined ? invalidReferenceNotice(definition, value) : undefined;
    if (referenceError) { setInputError(referenceError); return false; }
    const candidate = { ...activeObjectDraft, [propertyKey]: value };
    if (value === undefined) delete candidate[propertyKey];
    const variants = activeField.definition.variants;
    const variantSwitch = variants?.discriminator === propertyKey && activeObjectDraft[propertyKey] !== value;
    const issues = validatePluginConfigValue(activeField.definition, candidate, activeField.key)
      .filter((issue) => issue.path.property === propertyKey && (value !== undefined || variantSwitch));
    if (issues.length > 0) {
      setInputError(issues.slice(0, 2).map(objectIssueText).join('；'));
      return false;
    }
    const removed: NonNullable<typeof objectVariantPreview>['removed'] = [];
    const removeProperty = (property: string): void => {
      if (!Object.hasOwn(candidate, property)) return;
      removed.push({ property, value: candidate[property]! });
      delete candidate[property];
    };
    const changed = activeObjectDraft[propertyKey] !== value
      && !configValuesEqual(activeObjectDraft[propertyKey], value);
    if (changed && definition && 'clearsOnChange' in definition) {
      for (const property of definition.clearsOnChange ?? []) removeProperty(property);
    }
    if (variantSwitch) {
      const resolved = resolvePluginConfigObjectProperties(activeField.definition, candidate, activeField.key);
      if (resolved.issues.length) {
        setInputError(resolved.issues.slice(0, 2).map(objectIssueText).join('；'));
        return false;
      }
      for (const property of Object.keys(candidate)) {
        const definition = resolved.properties[property];
        if (activeObjectProperties?.[property] && !definition
          || definition && 'const' in definition && definition.const !== undefined
            && Object.hasOwn(candidate, property) && candidate[property] !== definition.const) {
          removeProperty(property);
        }
      }
    }
    if (variantSwitch || removed.length) {
      setObjectVariantPreview({ routeKey, variantSwitch, value: candidate as PluginConfigObject, removed });
      setFocus(0);
      setBatchTargetOffset(0);
      return false;
    }
    updateObjectDraft(candidate as PluginConfigObject);
    return true;
  };
  const configFieldTarget = (page: ConfigPageViewModel, key: string | undefined): {
    groupId: string;
    focusIndex: number;
  } | undefined => {
    if (!key) return undefined;
    for (const group of page.groups) {
      const focusIndex = group.fields.findIndex((field) => field.key === key);
      if (focusIndex >= 0) return { groupId: group.id, focusIndex };
    }
    return undefined;
  };
  const applyConfigPreset = (page: ConfigPageViewModel, presetId: string): void => {
    const preset = page.presets.find((candidate) => candidate.id === presetId);
    if (!preset) return;
    const fields = new Map(page.groups.flatMap((group) => group.fields)
      .map((field) => [field.key, field]));
    const mutations = Object.fromEntries(Object.entries(preset.values).flatMap(([key, value]) =>
      fields.has(key) ? [[key, { kind: 'set' as const, value }]] : []));
    const target = configFieldTarget(page, Object.keys(preset.values)[0])
      ?? (page.groups[0] ? { groupId: page.groups[0].id, focusIndex: 0 } : undefined);
    if (target) {
      props.controller.updatePageContext({
        configGroupId: target.groupId,
        focusIndex: target.focusIndex,
        scrollOffset: 0,
      });
      setFocus(target.focusIndex);
      setScrollOffset(0);
    }
    setConfigActionError((preset.privateFieldTitles?.length ?? 0) > 0
      ? `${preset.privateFieldTitles!.join('、')}需手动输入。`
      : undefined);
    openConfigTarget({
      pluginId: page.pluginId,
      layer: { profile: page.profile, context: page.context },
      editEvidence: page.editEvidence,
      presetId,
      groupId: target?.groupId,
      mutations,
    });
  };
  const openConfigLayerTarget = (
    layer: ConfigRouteLayer,
    explicitCandidate?: ConfigCandidate,
  ): void => {
    const candidate = explicitCandidate ?? configCandidate;
    if (!candidate || candidate.layer.profile !== layer.profile
      || (candidate.layer.context ?? 'user') !== (layer.context ?? 'user')) return;
    const selectedCandidate = { ...candidate,
      flowId: candidate.flowId ?? snapshot.router.currentFlowId,
      overviewFrameId: candidate.overviewFrameId ?? configOverviewAnchors.current.get(candidate.pluginId)?.overviewFrameId,
    };
    const page = currentConfigPage?.pluginId === candidate.pluginId
      && currentConfigPage.profile === layer.profile && currentConfigPage.context === (layer.context ?? 'user')
      ? currentConfigPage : configLayerPages[layer.profile];
    if (!page || page.pluginId !== candidate.pluginId || page.context !== (layer.context ?? 'user')) return;
    const fields = new Map(page.groups.flatMap((group) => group.fields)
      .map((field) => [field.key, field]));
    const valid = Object.entries(selectedCandidate.mutations).every(([key, mutation]) => {
      const field = fields.get(key);
      return Boolean(field && (mutation.kind === 'set'
        ? configFieldCanSet(field) && validatePluginConfigValue(field.definition, mutation.value, key).length === 0
        : configFieldCanUnset(field)));
    });
    if (!valid) {
      setConfigActionError('此值不符合当前配置。请检查修改后的值。');
      return;
    }
    const previous = configDrafts[layer.profile] ?? { updates: {}, removes: [] };
    const updates = { ...previous.updates };
    const removes = new Set(previous.removes);
    const editEvidence = { ...previous.editEvidence };
    if (guidedSetup?.target.pluginId === candidate.pluginId && guidedSetup.target.profile === layer.profile) {
      for (const key of Object.keys(selectedCandidate.mutations)) guidedTouched.current.add(key);
      setGuidedBadges((badges) => Object.fromEntries(Object.entries(badges)
        .filter(([key]) => !guidedTouched.current.has(key))));
    }
    for (const [key, mutation] of Object.entries(selectedCandidate.mutations)) {
      const field = fields.get(key)!;
      if (selectedCandidate.editEvidence) editEvidence[key] = selectedCandidate.editEvidence;
      else delete editEvidence[key];
      if (mutation.kind === 'set') {
        removes.delete(key);
        if (field.configured && configValuesEqual(field.draftValue ?? field.value, mutation.value)) {
          delete updates[key];
          delete editEvidence[key];
        } else updates[key] = mutation.value;
      } else {
        delete updates[key];
        if (field.configured) removes.add(key);
        else removes.delete(key);
      }
    }
    const next = { ...configDrafts, [layer.profile]: { updates, removes: [...removes], editEvidence } };
    if (Object.keys(updates).length === 0 && removes.size === 0) delete next[layer.profile];
    const target = selectedCandidate.fieldKey
      ? configFieldTarget(configPage ?? page, selectedCandidate.fieldKey)
      : selectedCandidate.groupId ? { groupId: selectedCandidate.groupId, focusIndex: 0 } : undefined;
    const returned = props.controller.returnToConfigOverview(
      selectedCandidate.flowId,
      selectedCandidate.overviewFrameId,
      selectedCandidate.pluginId,
      target ? { configGroupId: target.groupId, focusIndex: target.focusIndex, scrollOffset: 0 } : undefined,
    );
    if (!returned) {
      setConfigActionError('设置总览已变化。请返回插件详情后重新打开设置。');
      return;
    }
    if (!selectedCandidate.flowId) {
      props.controller.replace(
        { name: 'configFields', pluginId: selectedCandidate.pluginId, layer },
        target ? { configGroupId: target.groupId, focusIndex: target.focusIndex, scrollOffset: 0 } : undefined,
      );
    }
    if (selectedCandidate.fieldKey) {
      const owner = `${configEditorOwnerKey(selectedCandidate.pluginId, layer)}\0${selectedCandidate.fieldKey}`;
      const belongsToField = (key: string): boolean => key === owner || key.startsWith(`${owner}\0`);
      setArrayDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== owner)));
      setObjectDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !belongsToField(key))));
      setChangedObjectDraftKeys((current) => current.filter((key) => !belongsToField(key)));
    }
    setConfigDrafts(next);
    setDirty(Object.keys(next).length > 0);
    setConfigCandidate(undefined);
    setFocus(target?.focusIndex ?? 0);
    setScrollOffset(0);
  };
  const configChanges = (
    page: ConfigPageViewModel,
    draft: ConfigLayerDraft,
  ): NonNullable<Extract<OperationIntent, { kind: 'configSaveBatch' }>['groups'][number]['changes']> => {
    const fields = page.groups.flatMap((group) => group.fields);
    return [...Object.keys(draft.updates), ...draft.removes.filter((key) => !Object.hasOwn(draft.updates, key))]
      .map((key) => {
        const field = fields.find((candidate) => candidate.key === key)!;
        const beforeObject = field?.definition.type === 'object'
          && typeof field.draftValue === 'object' && !Array.isArray(field.draftValue) ? field.draftValue : undefined;
        const updatedValue = draft.updates[key];
        const afterObject = field?.definition.type === 'object'
          && typeof updatedValue === 'object' && !Array.isArray(updatedValue) ? updatedValue : undefined;
        const childSummary = (property: string, value: PluginConfigObject[string] | undefined, object: PluginConfigObject): string => {
          if (value === undefined) return '未设置';
          if (field.sensitive || field.definition.type !== 'object') return '已设置';
          const definition = resolvePluginConfigObjectProperties(field.definition, object).properties[property]
            ?? (field.definition.additionalProperties === false
              ? undefined
              : field.definition.additionalProperties);
          if (definition?.sensitive) return '已设置';
          return definition ? presentConfigValue({ definition, value, full: true }).text
            : safeConfigText(JSON.stringify(value));
        };
        const updatedChildren = beforeObject && afterObject
          ? [...new Set([...Object.keys(beforeObject), ...Object.keys(afterObject)])]
              .sort((left, right) => {
                const fixed = field.definition.type === 'object'
                  ? Object.keys(field.definition.properties ?? {}) : [];
                const leftIndex = fixed.indexOf(left);
                const rightIndex = fixed.indexOf(right);
                if (leftIndex >= 0 || rightIndex >= 0) {
                  if (leftIndex < 0) return 1;
                  if (rightIndex < 0) return -1;
                  return leftIndex - rightIndex;
                }
                return left.localeCompare(right, 'en');
              })
              .filter((property) => !configValuesEqual(beforeObject[property], afterObject[property]))
              .map((property) => {
                const definition = field.definition.type === 'object'
                  ? field.definition.properties?.[property]
                    ?? (field.definition.additionalProperties === false
                      ? undefined
                      : field.definition.additionalProperties)
                  : undefined;
                return {
                  property,
                  before: childSummary(property, beforeObject[property], beforeObject),
                  after: childSummary(property, afterObject[property], afterObject),
                  ...(field.sensitive || definition?.sensitive ? { private: true } : {}),
                };
              })
          : undefined;
        const children = draft.removes.includes(key)
          ? field.fallbackObjectChanges
          : updatedChildren;
        const after = draft.removes.includes(key)
          ? `恢复继承（${field?.fallbackDisplayValue ?? '未设置'} · ${field?.fallbackSourceLabel ?? '未设置'}）`
          : fieldValueText(field, updatedValue, true);
        return {
          key,
          title: field?.title ?? key,
          before: field?.definition.type === 'array' && !field.configured && field.effectiveValue !== undefined
            ? `未设置（当前有效列表：${fieldValueText(field, field.effectiveValue, true)}）`
            : field ? fieldValueText(field, field.draftValue ?? field.value, true, field.configured) : '未设置',
          after,
          ...(children && children.length > 0 ? { children } : {}),
        };
      });
  };
  const discardInvalidConfigDraftChanges = (): void => {
    if (!configRoute || configDraftIssues.length === 0) return;
    const nextDrafts = Object.fromEntries((Object.keys(configDrafts) as ConfigProfileKey[]).flatMap((profile) => {
      const draft = configDrafts[profile];
      if (!draft) return [];
      const invalidForProfile = new Set(configDraftIssues
        .filter((issue) => issue.profile === profile).map((issue) => issue.key));
      const updates = Object.fromEntries(Object.entries(draft.updates)
        .filter(([key]) => !invalidForProfile.has(key)));
      const removes = draft.removes.filter((key) => !invalidForProfile.has(key));
      return Object.keys(updates).length + removes.length > 0 ? [[profile, { updates, removes,
        ...(draft.editEvidence ? { editEvidence: Object.fromEntries(Object.entries(draft.editEvidence)
          .filter(([key]) => Object.hasOwn(updates, key))) } : {}),
      }]] : [];
    })) as Partial<Record<ConfigProfileKey, ConfigLayerDraft>>;
    const invalidEditorOwners = configDraftIssues.map(({ profile, key }) =>
      `${configEditorOwnerKey(configRoute.pluginId, { profile, context: configContext })}\0${key}`);
    const invalidEditor = (key: string): boolean => invalidEditorOwners.some((owner) => key === owner || key.startsWith(`${owner}\0`));
    const nextChangedObjectKeys = changedObjectDraftKeys.filter((key) => !invalidEditor(key));
    setConfigDrafts(nextDrafts);
    setObjectDrafts((current) => Object.fromEntries(Object.entries(current)
      .filter(([key]) => !invalidEditor(key))));
    setArrayDrafts((current) => Object.fromEntries(Object.entries(current)
      .filter(([key]) => !invalidEditor(key))));
    setChangedObjectDraftKeys(nextChangedObjectKeys);
    setDirty(Object.keys(nextDrafts).length + nextChangedObjectKeys.length > 0);
    setObjectError(undefined);
    setConfigActionError(undefined);
  };
  const configSaveIntent = (
    apply = false,
  ): Extract<OperationIntent, { kind: 'configSaveBatch' }> | undefined => {
    if (!configRoute || configDraftCount === 0) return;
    const groups = activeConfigLayers.flatMap((profile) => {
      const draft = configDrafts[profile];
      const page = configLayerPages[profile];
      if (!draft || !page || page.pluginId !== configRoute.pluginId || page.context !== configContext) return [];
      const fields = page.groups.flatMap((group) => group.fields);
      return [{
        scope: 'user' as const,
        ...(profile === 'common' ? {} : { platform: profile }),
        updates: draft.updates,
        ...(draft.editEvidence ? { editEvidence: draft.editEvidence } : {}),
        removeKeys: draft.removes,
        sensitiveKeys: fields.filter((field) => field.sensitive).map((field) => field.key),
        privateKeys: fields.filter((field) => configObjectHasSensitiveChild(field.definition))
          .map((field) => field.key),
        changes: configChanges(page, draft),
      }];
    });
    if (groups.length !== Object.keys(configDrafts).length || groups.length === 0) return;
    return {
      kind: 'configSaveBatch',
      pluginId: configRoute.pluginId,
      context: configContext,
      apply,
      groups,
    };
  };
  const discardDependentConfigDrafts = (): void => {
    if (!configRoute || crossLayerDependencies.length === 0) return;
    const next = { ...configDrafts };
    for (const { profile, key } of crossLayerDependencies) {
      const previous = next[profile];
      if (!previous) continue;
      const updates = { ...previous.updates };
      delete updates[key];
      const removes = previous.removes.filter((removed) => removed !== key);
      const editEvidence = { ...previous.editEvidence };
      delete editEvidence[key];
      if (Object.keys(updates).length + removes.length === 0) delete next[profile];
      else next[profile] = { updates, removes, editEvidence };
    }
    const removedOwners = crossLayerDependencies.map(({ profile, key }) =>
      `${configEditorOwnerKey(configRoute.pluginId, { profile, context: configContext })}\0${key}`);
    const removed = (key: string): boolean => removedOwners.some((owner) => key === owner || key.startsWith(`${owner}\0`));
    const changedObjects = changedObjectDraftKeys.filter((key) => !removed(key));
    setConfigDrafts(next);
    setArrayDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !removed(key))));
    setObjectDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !removed(key))));
    setChangedObjectDraftKeys(changedObjects);
    setDirty(Object.keys(next).length + changedObjects.length > 0);
    setObjectError(undefined);
    setConfigActionError(undefined);
  };
  const onSaveConfig = async (): Promise<void> => {
    if (configSaveState?.status === 'saving') return;
    if (crossLayerDependencies.length) {
      setConfigActionError(`请先保存来源配置，再编辑或保存引用配置：${[...new Set(crossLayerDependencies.map((entry) => entry.source))].join('、')}（公共设置）。请取消相关引用草稿后保存来源。`);
      return;
    }
    if (configDraftReferencePending) {
      setConfigActionError(referenceContextError ?? '正在读取引用来源，请稍后保存。');
      return;
    }
    if (configDraftIssues.length > 0) {
      setConfigActionError('字段已变化。请先放弃失效草稿，或返回继续检查来源。');
      return;
    }
    const intent = configSaveIntent();
    if (!intent) {
      if (guidedSetup) setConfigActionError('正在读取设置，请稍后保存。');
      return;
    }
    const profiles = intent.groups.map((group) => group.platform ?? 'common');
    const context = intent.context ?? 'user';
    const previouslySaved = configSaveState?.status === 'error' && configSaveState.pluginId === intent.pluginId
      && configSaveState.context === context ? configSaveState.profiles : [];
    setConfigSaveState({ status: 'saving', pluginId: intent.pluginId, profiles, context });
    setConfigActionError(undefined);
    try {
      const result = await props.controller.saveConfigDraft(intent);
      const saved = new Set(result.savedProfiles);
      const pendingApply = activeConfigLayers.filter((profile) => saved.has(profile) || previouslySaved.includes(profile));
      const nextDrafts = Object.fromEntries(Object.entries(configDrafts)
        .filter(([profile]) => !saved.has(profile as ConfigProfileKey))
        .map(([profile, draft]) => [profile, draft.editEvidence ? { ...draft, editEvidence: Object.fromEntries(
          Object.entries(draft.editEvidence).map(([key, evidence]) => [key, { ...evidence, storeDigests: {} }]),
        ) } : draft]));
      const savedEditorOwners = result.savedProfiles.map((profile) =>
        `${configEditorOwnerKey(intent.pluginId, { profile, context })}\0`);
      const belongsToSavedProfile = (key: string): boolean => savedEditorOwners.some((owner) => key.startsWith(owner));
      const nextChangedObjects = changedObjectDraftKeys.filter((key) => !belongsToSavedProfile(key));
      setConfigDrafts(nextDrafts);
      setArrayDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !belongsToSavedProfile(key))));
      setObjectDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !belongsToSavedProfile(key))));
      setChangedObjectDraftKeys(nextChangedObjects);
      setConfigCandidate(undefined);
      setDirty(Object.keys(nextDrafts).length + nextChangedObjects.length > 0);
      if (saved.size > 0) {
        setConfigPage(undefined);
        setConfigLayerPages({});
        setReferenceContexts({});
        setConfigReadRevision((revision) => revision + 1);
      }
      if (result.status === 'succeeded') {
        if (guidedSetup?.target.pluginId === intent.pluginId && snapshot.router.currentFlowId === guidedSetup.flowId) {
          const { request, flowId } = guidedSetup;
          guidedAbort.current?.abort();
          setGuidedSetup(undefined); setGuidedBusy(false);
          setConfigSaveState(undefined);
          props.controller.finishGuidedConfig(flowId);
          restorePageContext();
          await props.controller.load();
          if (props.controller.snapshot.phase === 'ready') {
            if (request) beginScopedTask(request, undefined, true);
            else void props.controller.refreshScopedInventory(context);
          }
        } else {
          setConfigSaveState({ status: 'saved', pluginId: intent.pluginId, profiles: pendingApply, context });
        }
      } else {
        const summary = result.status === 'partial' ? '部分设置未保存。已保留未保存的草稿，请检查后重试。'
          : '设置未保存。已保留草稿，请检查后重试。';
        const failure = result.failedProfiles.find((profile) => profile.errorMessage)
          ?? result.failedProfiles.find((profile) => profile.errorCode);
        const reason = failure?.errorMessage || failure?.errorCode;
        const error = failure && reason
          ? `${summary}\n${configLayerLabel(failure)}：${reason}${result.failedProfiles.length > 1
            ? `（另有 ${result.failedProfiles.length - 1} 个设置层未保存）` : ''}`
          : summary;
        setConfigSaveState({ status: 'error', pluginId: intent.pluginId, profiles: pendingApply, context, error });
        setConfigActionError(error);
      }
    } catch (error) {
      props.controller.recordUiFailure(error, { code: 'tuiConfigSaveFailed', stage: 'config-save' });
      const message = error instanceof TuiOperationBlockedError
        ? `设置未保存。已保留草稿，请检查后重试。\n${error.message || error.code}`
        : '设置未保存。请重新检查修改后重试。';
      setConfigSaveState({ status: 'error', pluginId: intent.pluginId, profiles: previouslySaved, context, error: message });
      setConfigActionError(message);
    }
  };
  const beginConfigSave = onSaveConfig;
  const dismissConfigSaved = (): void => { setConfigSaveState(undefined); };
  const applySavedConfig = (): void => {
    if (configSaveState?.status !== 'saved' || configSaveState.profiles.length === 0) return;
    const saved = configSaveState;
    const platforms = saved.profiles.filter((profile) => profile !== 'common');
    setConfigSaveState(undefined);
    beginReview({
      kind: 'configSave', pluginId: saved.pluginId, context: saved.context,
      apply: true, retryApply: true, updates: {},
      ...(saved.profiles.includes('common') ? {}
        : platforms.length === 1 ? { platform: platforms[0] } : { targets: platforms }),
    });
  };
  useEffect(() => {
    if (route.name === 'configSave' && route.view !== 'changes' && configDraftCount > 0 && currentConfigPage) {
      props.controller.replace({ name: 'configFields', pluginId: route.pluginId, layer: route.layer });
      void beginConfigSave();
    }
  }, [route.name, route.name === 'configSave' ? route.view : undefined, currentConfigPage, configDraftCount]);
  useEffect(() => {
    if (route.name !== 'sourceSave' || route.view === 'changes' || sourceDraft?.owner !== route.owner) return;
    props.controller.replace({ name: 'sourceEdit', sourceId: sourceDraft.sourceId, owner: sourceDraft.owner });
    beginSourceReview(sourceDraft, false);
  }, [route.name, route.name === 'sourceSave' ? route.view : undefined, sourceDraft]);
  useEffect(() => {
    if (!operationConfirmation) return;
    if (route.name !== 'review'
      || snapshot.activeReview?.reviewToken !== operationConfirmation.reviewToken) {
      setOperationConfirmation(undefined);
      setOverlayFocus(0);
    }
  }, [operationConfirmation, route.name, snapshot.activeReview?.reviewToken]);

  if (!scopedFlow && snapshot.phase === 'error' && !isCatalogSourcesBootstrapFlow(snapshot)
    && !isOperationHistoryRoute(route)) {
    const sourcesConfigInvalid = snapshot.loadError?.code === 'catalogSourcesConfigInvalid';
    breadcrumb = sourcesConfigInvalid ? 'Catalog 来源恢复' : '启动失败';
    title = sourcesConfigInvalid ? 'Catalog 来源配置损坏' : '无法读取插件状态';
    description = sourcesConfigInvalid
      ? '来源配置无法安全读取。可以先备份原文件，再恢复官方默认来源。'
      : snapshot.loadError?.message ?? '当前不能安全显示插件状态。';
    help = sourcesConfigInvalid
      ? '↑↓ 移动 · Enter 选择 · d 技术详情 · q 退出'
      : 'd 技术详情 · q 退出 · Ctrl-C 退出';
    actions = sourcesConfigInvalid ? [{
      label: '备份并恢复官方默认来源',
      description: '先进入确认页；不会删除目录版本状态或本地缓存',
      run: () => beginReview({ kind: 'catalogSourcesRecovery' }),
    }] : [];
    content = <Box flexDirection="column">
      <StatusCard status="error" title="插件状态无法读取" description="没有执行任何写操作。" />
      {actions.length > 0 ? <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} /> : null}
      {showTechnical ? <TechnicalDetails><StaticRow title="安全诊断" meta={snapshot.loadError?.code ?? 'statusLoadFailed'} compact /></TechnicalDetails> : null}
    </Box>;
  } else if (!scopedFlow && snapshot.phase !== 'ready' && !isCatalogSourcesBootstrapFlow(snapshot)
    && !isOperationHistoryRoute(route)) {
    breadcrumb = '启动';
    title = '正在检查插件状态';
    description = '单个来源失败不会阻止其他来源继续加载。';
    help = 'Ctrl-C 退出';
    content = <StatusCard status="info" title="准备控制台">
      <ProgressRow title="读取插件来源" state="active" />
      <ProgressRow title="检查当前项目" state="pending" />
      <ProgressRow title="汇总可用操作" state="pending" />
    </StatusCard>;
  } else if (configSaveState?.status === 'saved') {
    title = '插件设置';
    description = undefined;
    content = <Box height={Math.max(5, size.rows - 7)} flexDirection="column" justifyContent="center">
      <Box borderStyle="round" borderColor={tuiTheme.roles.focus} paddingX={2} flexDirection="column">
        <Text bold color={tuiTheme.roles.focus}>已保存，是否更新插件？</Text>
        <Text>更新已经安装的插件，使设置生效。</Text>
        {['更新插件', '暂不更新'].map((label, index) => <Text key={label}
          color={index === configSavedFocus ? tuiTheme.roles.focus : undefined}>
          {index === configSavedFocus ? '› ' : '  '}{label}
        </Text>)}
      </Box>
    </Box>;
    help = '↑↓ 选择 · Enter 确认 · Esc 暂不更新';
  } else if (agentWelcome) {
    title = '欢迎使用 AW';
    description = undefined;
    content = <Box height={Math.max(5, size.rows - 7)} flexDirection="column" justifyContent="center">
      <Box borderStyle="round" borderColor={tuiTheme.roles.focus} paddingX={2} flexDirection="column">
        <Text bold>先选择你在这台电脑上使用的 Agent</Text>
        {['选择 Agent', '稍后再说'].map((label, index) => <Text key={label}
          color={index === agentWelcomeFocus ? tuiTheme.roles.focus : undefined}>
          {index === agentWelcomeFocus ? '› ' : '  '}{label}
        </Text>)}
      </Box>
    </Box>;
    help = '↑↓ 选择 · Enter 确认 · Esc 稍后再说';
  } else if (rendererFamily === 'home' && route.name === 'home' && !scopedFlow) {
    const home = snapshot.viewModel!.home;
    const plugins = props.controller.listPlugins({ mode: 'browse' });
    const attention = new Set(plugins.filter((entry) => entry.primaryAttention).map((entry) => entry.pluginId)).size;
    const unknown = new Set(plugins.filter((entry) => entry.supportedPlatforms.some((platform) => pluginPlatformUnknown(entry, platform))).map((entry) => entry.pluginId)).size;
    title = '管理  Agent Workflows 插件';
    description = undefined;
    context = undefined;
    const pluginState = [home.pluginUpdateCount ? `↑ ${home.pluginUpdateCount} 可更新` : '',
      attention ? `! ${attention} 需处理` : '', unknown ? `? ${unknown} 未确认` : ''].filter(Boolean).join(' · ') || '✓ 当前可用';
    const sourceState = [home.catalogUpdateCount ? `↑ ${home.catalogUpdateCount} 有更新` : '',
      home.catalogRecoveryCount ? `! ${home.catalogRecoveryCount} 检查失败` : '',
      home.unavailableSourceCount ? `! ${home.unavailableSourceCount} 不可用` : '',
      home.catalogCheckingCount ? `${home.catalogCheckingCount} 检查中` : ''].filter(Boolean).join(' · ') || '✓ 当前可用';
    actions = [
      { label: '插件', description: pluginState, run: () => go({ name: 'pluginList', mode: 'browse' }) },
      { label: '项目插件', description: (() => { const counts = snapshot.scopedInventories.project?.counts;
        return counts ? `✓ ${counts.ready} 个就绪 · ! ${counts.pending + counts.blocked + counts.unknown} 个需处理` : '查看当前项目的插件'; })(), run: () => snapshot.projectRoot
        ? go({ name: 'intentInventory', scope: 'project', projectKey: snapshot.projectRoot })
        : go({ name: 'intentInventory', scope: 'user' }) },
      { label: '插件来源', description: sourceState, run: () => go({ name: 'sourceList' }) },
      { label: 'Agent 管理', description: agentSettingsError ?? (agentSettings?.preferences.targets
        .map((target) => `${agentSummaries()[target]?.symbol ?? '?'} ${agentLabel(target)}`).join(' · ') || '请选择本机使用的 Agent'),
        run: () => openAgentManagement() },
    ];
    if (size.rows <= 18 && snapshot.projectRoot) actions[1]!.description = `当前项目  ${path.basename(snapshot.projectRoot)}`;
    if (size.rows <= 18 && wrapConsoleText(actions[3]!.description ?? '', size.columns - 4).length > 1) title = '';
    content = <Box flexDirection="column">{actions.map((action, index) => <Box key={action.label} flexShrink={0} marginBottom={size.rows >= 24 ? 1 : 0}>
      <HomeNavTile width={size.columns - 2} title={action.label} focused={focus === index}>
        {index === 3 ? <AgentStatusText text={action.description ?? ''} /> : <Text wrap="wrap">{action.description?.split(' · ').map((state, stateIndex) => <Text key={stateIndex}
          color={state.startsWith('↑') ? tuiTheme.roles.change : state.startsWith('!') || state.startsWith('↻') ? tuiTheme.roles.warning
            : state.startsWith('?') ? tuiTheme.roles.unknown : state.startsWith('✓') ? tuiTheme.roles.success : tuiTheme.roles.secondary}>
          {stateIndex > 0 ? ' ' : ''}[{state}]
        </Text>)}</Text>}
      </HomeNavTile>
    </Box>)}{snapshot.projectRoot && size.rows > 18 ? <Box flexShrink={0}><Text color={tuiTheme.roles.secondary}>当前项目  {path.basename(snapshot.projectRoot)}</Text></Box> : null}</Box>;
  } else if (route.name === 'intentScopes') {
    breadcrumb = '插件清单';
    title = '选择清单范围';
    context = undefined;
    description = undefined;
    const scopes: Scope[] = snapshot.projectRoot ? ['user', 'project'] : ['user'];
    actions = scopes.map((scope) => {
      const inventory = snapshot.scopedInventories[scope];
      const count = inventory?.counts;
      const status = !inventory ? '未检查' : inventory.declarationState !== 'ready' && inventory.declarationState !== 'absent'
        ? '需求清单需检查' : count!.blocked ? `${count!.blocked} 受阻`
          : count!.unknown ? `${count!.unknown} 未确认` : count!.pending ? `${count!.pending} 待同步`
            : inventory.allSatisfied === true ? '已就绪' : '尚未添加插件';
      return { actionId: `scope:${scope}`, label: scope === 'user' ? '个人' : `当前项目 · ${inventory?.projectName ?? path.basename(snapshot.projectRoot ?? '')}`,
        description: `${scope === 'user' ? '跨项目使用的插件需求' : '随仓库共享的插件需求'} · ${status}`,
        run: () => go({ name: 'intentInventory', scope,
          ...(scope === 'project' && snapshot.projectRoot
            ? { projectKey: snapshot.projectRoot } : {}) }),
      };
    });
    content = <Box flexDirection="column">
      {actions.map((action, index) => <Box key={action.actionId} marginBottom={1}>
        <HomeNavTile width={size.columns - 2} title={action.label} focused={focus === index}>
          <Text>{action.description}</Text>
        </HomeNavTile>
      </Box>)}
      {!snapshot.projectRoot
        ? <StaticRow title="当前没有项目；个人清单仍可使用。" status="muted" compact /> : null}
    </Box>;
  } else if (scopedFlow) {
    const flow = scopedFlow;
    const ReviewSurface = showTechnical ? TechnicalDetails : ReviewCard;
    const ResultSurface = showTechnical ? TechnicalDetails : ResultCard;
    const detailsAction: ActionItem = { label: showTechnical ? '返回摘要 [d]' : '查看详情 [d]',
      run: () => { setShowTechnical((value) => !value); setBatchTargetOffset(0); } };
    breadcrumb = `插件清单 / ${flow.scope === 'user' ? '个人' : '当前项目'}`;
    context = undefined;
    if (flow.stage === 'agents') {
      title = 'Agent 管理';
      description = flow.pluginId ? `选择 ${flow.pluginId.split('/').pop()} 在哪些 Agent 中使用`
        : '选择这台电脑上使用的 Agent';
      breadcrumb = flow.pluginId ? '插件 / Agent 管理' : '首页 / Agent 管理';
      content = <AgentManagement controller={props.controller} settings={flow.settings}
        pluginId={flow.pluginId} columns={size.columns} rows={size.rows} summaries={agentSummaries(flow.pluginId)}
        active={!overlay}
        onBack={closeScopedFlow} onExit={requestConfirmedExit} onSaved={(settings) => {
          setAgentSettings(settings);
          if (configRoute) setConfigReadRevision((revision) => revision + 1);
        }}
        onHome={() => { closeScopedFlow(); requestSessionNavigation('home'); }}
        onReload={() => { closeScopedFlow(); requestSessionNavigation('reload'); }}
        onHelp={() => { setOverlayFocus(0); setHelpPage(1); setOverlay('help'); }}
        onSync={() => beginScopedTask({ kind: 'recovery', command: 'sync', scope: flow.scope,
          selectors: flow.pluginId ? [flow.pluginId] : [], retireUnselectedTargets: true })} />;
      help = '↑↓ 移动 · Enter/Space 勾选 · s 保存 · r 重新检查 · Esc 返回';
    } else if (flow.stage === 'recoveryScope') {
      title = flow.command === 'uninstall' ? '选择卸载范围' : '选择清理范围';
      description = flow.command === 'retire'
        ? '选择要清理的范围；共享影响将在操作汇总中列出。'
        : '确认变化后处理此范围，保留其他范围仍需要的内容。';
      actions = flow.scopes.map((selectedScope) => ({ label: scopeLabel(selectedScope),
        status: 'error', run: () => flow.command === 'retire'
          ? beginScopedTask({ kind: 'retire', selector: flow.selector, scope: selectedScope, deleteConfig: flow.deleteConfig })
          : beginScopedTask({ kind: 'recovery', command: flow.command,
            scope: selectedScope, selectors: flow.selectors ?? [flow.selector] }) }));
      content = <SemanticRows actions={actions} focus={flow.focus} kind="action" compact />;
    } else if (flow.stage === 'intentScope') {
      title = flow.action === 'add' ? '选择插件需求范围' : '选择要移出的清单';
      description = flow.action === 'add' ? '保存需求不会立即安装。'
        : '移出需求后，现有安装仍会保留。';
      actions = flow.scopes
        .map((selectedScope) => ({ label: selectedScope === 'user' ? '个人（所有项目）' : '当前项目',
          run: () => beginScopedTask({ kind: 'intent', action: flow.action, scope: selectedScope,
            selector: flow.selector }) }));
      content = <SemanticRows actions={actions} focus={flow.focus} kind="action" compact />;
    } else if (flow.stage === 'targets') {
      title = flow.scope === 'user' ? '个人插件使用的工具' : '此项目在本机使用的工具';
      description = '保存后可单独准备同步任务。';
      actions = PLATFORM_TARGETS.map((agent): ActionItem => ({
        actionId: `agent:${agent}`, label: `${flow.agents.includes(agent) ? '✓' : '○'} ${agent}`,
        run: () => setScopedFlow({ ...flow,
          agents: flow.agents.includes(agent) ? flow.agents.filter((value) => value !== agent)
            : [...flow.agents, agent].sort(),
        }),
      }));
      actions.push({ actionId: 'targets-save', label: '保存选择', run: () =>
        beginScopedTask({ kind: 'targets', action: 'set', scope: flow.scope, agents: flow.agents }) });
      actions.push({ actionId: 'targets-reset', label: '重置本机部署偏好', run: () =>
        beginScopedTask({ kind: 'targets', action: 'reset', scope: flow.scope, agents: [] }) });
      content = <Box flexDirection="column"><SemanticRows actions={actions} focus={flow.focus}
        kind="action" compact limit={Math.max(1, pageActionBudget(3))} /></Box>;
      help = '↑↓ 移动 · Enter/Space 勾选 · s 保存 · Esc 返回';
    } else if (flow.stage === 'preparing' || flow.stage === 'progress') {
      title = flow.stage === 'preparing' ? '正在准备操作汇总' : '正在执行恢复';
      description = flow.stage === 'preparing' ? '正在检查当前证据。Esc 可取消准备。'
        : '操作已开始。完成后显示每个目标结果。';
      const installProgress = flow.stage === 'progress' ? snapshot.progress.installProgress : undefined;
      readingText = flow.stage === 'progress' ? [
        ...(snapshot.progress.current
          ? [`${snapshot.progress.current.target} · ${snapshot.progress.current.phase}`] : []),
        ...snapshot.progress.messages,
        ...(flow.plan.kind === 'recovery' ? scopedCommandPlanText(flow.plan) : []),
        ...deploymentPlanLines(scopedDeploymentPlans(flow.plan)),
      ].join('\n') : undefined;
      content = <Box flexDirection="column">
        <ProgressRow title={title} state="active" />
        {installProgress ? <>
          <StaticRow title={`已完成 ${installProgress.completed} · 正在执行 ${installProgress.running}`} compact />
          <StaticRow title={`等待依赖 ${installProgress.waitingForDependencies} · 待执行 ${installProgress.waiting}`} compact />
        </> : null}
        {readingText ? readingPage(readingText, size.columns - 6,
          Math.max(1, pageActionBudget(installProgress ? 6 : 4))) : null}
      </Box>;
    } else if (flow.stage === 'timeout') {
      title = '设置脚本超时';
      description = `输入 ${SCRIPT_TIMEOUT_MIN_MS}–${SCRIPT_TIMEOUT_MAX_MS} 毫秒。默认 ${SCRIPT_TIMEOUT_DEFAULT_MS} 毫秒。`;
      help = '输入 · Enter 应用并重新准备 · Ctrl-U 清空 · Esc 保留原值';
      content = <InputCard focused title={<InputDisplay value={scriptTimeoutInput}
        columns={Math.max(8, size.columns - 8)} />}
        description={scriptTimeoutError ?? '此值只用于本次任务。'}
        status={scriptTimeoutError ? 'error' : undefined} />;
    } else if (flow.stage === 'setup') {
      title = '需要初始化平台配置';
      description = '先完成所列插件的必填设置；保存后继续原安装或同步。';
      actions = [
        { label: '前往初始化配置（推荐）', run: () => openGuidedSetup(flow.preflight.targets[0]!, flow.request) },
        ...(flow.preflight.readyTargets.length > 0 ? [{
          label: '跳过未配置平台，仅继续已就绪平台',
          run: () => beginScopedTask({ ...flow.request,
            exactTargets: flow.preflight.readyTargets,
            skippedConfigTargets: [...flow.request.skippedConfigTargets ?? [], ...flow.preflight.targets],
          }),
        }] : []),
        { label: '取消', run: closeScopedFlow },
      ];
      readingText = flow.preflight.targets.map((target) =>
        `${target.pluginId} · ${target.profile === 'common' ? '公共设置' : agentLabel(target.profile)} · ${target.fieldKeys.join('、') || '缺少必填设置'}`).join('\n');
      help = '←→ 阅读 · ↑↓ 选择 · Enter 确认 · Esc 取消';
      content = <Box flexDirection="column">
        {readingPage(readingText, size.columns - 6, Math.max(1, pageActionBudget(actions.length + 4)))}
        <SemanticRows actions={actions} focus={flow.focus} kind="action" compact />
      </Box>;
    } else if (flow.stage === 'review') {
      title = '操作汇总';
      description = '确认需求、偏好、配置及输出影响。';
      readingText = [flow.request.skippedConfigTargets?.length ? guidedSkipWarning(flow.request.skippedConfigTargets) : undefined, scopedPlanText(flow.plan, showTechnical)].filter(Boolean).join('\n');
      help = '←→ 阅读 · ↑↓ 操作 · Enter 选择 · d 详情 · Esc 返回';
      actions = [
        { label: flow.plan.kind === 'targets' ? '确认保存本机工具'
          : flow.plan.kind === 'intent' ? '确认修改需求' : '确认恢复可执行目标',
          run: () => scopedRiskReasons(flow.plan).length
            ? setScopedFlow({ stage: 'risk', scope: flow.scope, request: flow.request,
              plan: flow.plan, focus: 0 }) : executeScopedReview(flow.plan) },
        { label: '返回修改', run: closeScopedFlow },
        detailsAction,
        ...(flow.request.kind === 'recovery' && batchDraft?.maintenanceTargets?.length
          && batchDraft.maintenanceTargets.every((target) => target.scope === flow.scope)
          ? [{ label: '修改处理范围', run: () => {
            void props.controller.discardScopedPlan(flow.plan);
            setScopedFlow(undefined);
            props.controller.push({ name: 'batchPlacement' });
            setFocus(0); setScrollOffset(0);
          } }] : []),
        ...(flow.request.kind === 'recovery' ? [{ label: '修改脚本超时', run: () => {
          const request = flow.request;
          if (request.kind !== 'recovery') return;
          void props.controller.discardScopedPlan(flow.plan);
          setScriptTimeoutInput(String(request.scriptTimeoutMs ?? SCRIPT_TIMEOUT_DEFAULT_MS));
          setScriptTimeoutError(undefined);
          setScopedFlow({ stage: 'timeout', scope: flow.scope, request, focus: 0 });
        } }] : []),
      ];
      content = <ReviewSurface title={showTechnical ? "技术详情" : "本次变化"}>
        {readingPage(readingText, size.columns - 6, Math.max(1, pageActionBudget(actions.length + (showTechnical ? 5 : 4))))}
        <SemanticRows actions={actions} focus={flow.focus} kind="action" compact />
      </ReviewSurface>;
    } else if (flow.stage === 'risk') {
      title = '操作汇总';
      description = '确认需求、偏好、配置及输出影响。';
      readingText = [flow.request.skippedConfigTargets?.length ? guidedSkipWarning(flow.request.skippedConfigTargets) : undefined, scopedPlanText(flow.plan, showTechnical)].filter(Boolean).join('\n');
      actions = [
        { label: '返回检查', run: () => setScopedFlow({ ...flow, stage: 'review', focus: 0 }) },
        { label: '确认并执行', run: () => executeScopedReview(flow.plan) },
        detailsAction,
      ];
      content = <ReviewSurface title={showTechnical ? "技术详情" : "本次变化"}>
        {readingPage(readingText, size.columns - 6, Math.max(1, pageActionBudget(actions.length + (showTechnical ? 5 : 4))))}
        <SemanticRows actions={actions} focus={flow.focus} kind="action" compact />
      </ReviewSurface>;
    } else {
      title = '恢复结果';
      help = '←→ 阅读 · ↑↓ 操作 · Enter 选择 · d 详情 · Esc 返回';
      description = flow.errorCode ? recoveryReason(flow.errorCode)
        : flow.receipt ? flow.receipt.ok ? flow.request?.skippedConfigTargets?.length ? '已就绪平台请求已完成；待配置平台仍保留。' : '请求已完成。' : '请求仍有未完成目标。'
          : '本机工具已保存。';
      readingText = flow.receipt ? scopedResultText(flow.receipt, showTechnical)
        : (flow.errorCode ? showTechnical ? flow.errorCode : recoveryReason(flow.errorCode) : undefined) ?? (flow.changed ? '本机工具已保存。' : '本机工具没有变化。');
      if (flow.request?.skippedConfigTargets?.length) {
        readingText = [guidedSkipWarning(flow.request.skippedConfigTargets), readingText].filter(Boolean).join('\n');
      }
      const failedPositions = flow.receipt?.targetResults.filter((target) =>
        (target.execution === 'failed' || target.execution === 'partial')
        && (target.observation === 'missing' || target.content === 'absent')) ?? [];
      const retryTargets = flow.receipt ? recoveryRetryTargets(flow.receipt, failedPositions) : [];
      const originalCommand = flow.plan?.kind === 'recovery' ? flow.plan.plan.command : undefined;
      const retryKeys = new Set(failedPositions.map((target) => `${target.pluginId}\0${target.agent}\0${target.scope}`));
      const unknownTargets = flow.receipt?.targetResults.filter((target) =>
        target.observation === 'unknown'
        && !retryKeys.has(`${target.pluginId}\0${target.agent}\0${target.scope}`)) ?? [];
      const reviewStale = flow.receipt && isRecoveryReviewStaleBeforeExecution(flow.receipt);
      actions = [
        { label: route.name === 'issueDetail' ? '返回问题详情'
          : route.name === 'pluginWriteTask' ? '返回插件任务'
            : route.name === 'pluginDetail' ? '返回插件详情'
              : route.name === 'intentInventory' ? '返回当前清单'
                : '返回插件列表', run: closeScopedFlow },
        detailsAction,
        ...(reviewStale && flow.request ? [{ label: '重新准备本次操作', run: () =>
          beginScopedTask(flow.request!) }] : []),
        ...(flow.plan?.kind === 'targets' ? [{ label: '立即同步', run: () => beginScopedTask({
          kind: 'recovery', scope: flow.scope, selectors: [],
        }) }] : []),
        ...(unknownTargets.length ? [{ label: `检查未确认项（${unknownTargets.length}）`, run: () => {
          closeScopedFlow();
          for (const scope of new Set(unknownTargets.map((target) => target.scope))) {
            void props.controller.refreshScopedInventory(scope);
          }
        } }] : []),
        ...(retryTargets.length ? [{ label: `重试明确失败项（${retryTargets.length}）`, run: () => beginScopedTask({
          kind: 'recovery', scope: flow.scope, command: originalCommand === 'install' ? 'sync' : originalCommand ?? 'sync',
          selectors: [...new Set(retryTargets.map((target) => target.pluginId))],
          targets: [...new Set(retryTargets.map((target) => target.agent))],
          exactTargets: retryTargets,
        }) }] : []),
      ];
      content = <ResultSurface status={flow.errorCode || flow.receipt && !flow.receipt.ok || flow.request?.skippedConfigTargets?.length ? 'warning' : 'success'}
        title={description}>
        {readingPage(readingText, size.columns - 6, Math.max(1, pageActionBudget(actions.length + (showTechnical ? 5 : 4))))}
        <SemanticRows actions={actions} focus={flow.focus} kind="action" compact />
      </ResultSurface>;
    }
  } else if (route.name === 'intentInventory') {
    const inventory = snapshot.scopedInventories[route.scope];
    const section = snapshot.router.current.context.inventorySection ?? 'declared';
    const statusFilter = snapshot.router.current.context.inventoryStatusFilter ?? 'all';
    const allRoots = props.controller.listScopedInventoryRoots(route.scope, section);
    const searchedRoots = allRoots.filter((root) => queryMatches(query, root.displayName, root.pluginId, root.sourceId));
    const roots = searchedRoots.filter((root) => statusFilter === 'all' || root.state === statusFilter);
    const filters = ['all', 'blocked', 'unknown', 'pending', 'ready'] as const;
    const filterLabels = { all: '全部', blocked: '受阻', unknown: '未确认', pending: '待同步', ready: '就绪' };
    const counts = Object.fromEntries(filters.map((filter) => [filter,
      filter === 'all' ? searchedRoots.length : searchedRoots.filter((root) => root.state === filter).length,
    ])) as Record<typeof filters[number], number>;
    toggleProjectStatusFilter = () => {
      const available = filters.filter((filter) => filter === 'all' || filter === statusFilter || counts[filter] > 0);
      const next = available[(available.indexOf(statusFilter) + 1) % available.length]!;
      props.controller.updatePageContext({ inventoryStatusFilter: next });
      setFocus(0); setScrollOffset(0);
    };
    moveProjectSection = () => {
      props.controller.updatePageContext({ inventorySection: section === 'declared' ? 'extraInstalled' : 'declared' });
      setFocus(0); setScrollOffset(0);
    };
    breadcrumb = `插件清单 / ${route.scope === 'user' ? '个人' : '当前项目'}`;
    title = showTechnical ? '清单安全详情' : route.scope === 'user' ? '个人清单' : '当前项目清单';
    description = snapshot.scopedInventoryRefresh[route.scope]?.errorCode === 'catalogSessionReloadRequired'
      ? 'Catalog 已变化；以下保留会话结果。请按 H 重新加载，再检查清单。'
      : snapshot.scopedInventoryRefresh[route.scope]?.state === 'error'
      ? '检查失败；以下显示上次结果，当前状态未确认。' : inventory?.declarationState === 'absent'
        ? '清单尚未添加插件。' : inventory?.declarationState === 'invalid'
          ? '无法确认需求清单；请查看详情并修正。' : !inventory ? '正在检查清单。'
            : inventory.selectedAgents.length === 0 && inventory.declaredRoots.length > 0
              ? `已有 ${inventory.declaredRoots.length} 项需求；本机工具未设置。`
              : inventory.coverage?.portable === false
                ? '通用 Skills 额外安装未完整覆盖；不会猜测无法关联的归属。' : undefined;
    actions = roots.map((root) => ({
      actionId: `inventory-root:${root.pluginId}`, pluginId: root.pluginId, label: root.displayName,
      run: () => go({ name: 'pluginDetail', pluginId: root.pluginId }),
    }));
    const selectedKey = route.scope === 'project' ? `project:${route.projectKey ?? ''}` : 'user';
    const selectedIds = scopedSelected.current[selectedKey] ?? [];
    const focusedRoot = roots.find((root) => root.pluginId === actions[effectiveFocus]?.pluginId);
    if (focusedRoot) scopedActiveRoot.current[selectedKey] = focusedRoot.pluginId;
    const activeRoot = focusedRoot ?? roots.find((root) => root.pluginId === scopedActiveRoot.current[selectedKey]);
    bottomActions = [
      { actionId: 'inventory-sync-all', label: `同步可执行项（${new Set(inventory?.syncTargets.map((target) => target.pluginId)).size}）`,
        disabled: !inventory?.syncTargets.length ? '当前没有可执行目标' : undefined,
        run: () => {
          const syncTargets = inventory?.syncTargets ?? [];
          beginScopedTask({ kind: 'recovery', scope: route.scope,
            selectors: [...new Set(syncTargets.map((target) => target.pluginId))],
            targets: [...new Set(syncTargets.map((target) => target.agent))],
            exactTargets: syncTargets.map(({ pluginId, agent }) => ({ pluginId, agent })) });
        } },
      ...(selectedIds.length ? [{ actionId: 'inventory-sync-selected', label: `同步所选插件（${selectedIds.length}）`,
        run: () => beginScopedTask({ kind: 'recovery', scope: route.scope, selectors: selectedIds }) }] : []),
      ...(section === 'declared' && activeRoot
        ? [{ actionId: 'inventory-remove-demand', label: '移除此插件需求（保留安装）',
          run: () => beginScopedTask({ kind: 'intent', action: 'remove', scope: route.scope,
            selector: activeRoot.pluginId }) }] : []),
      ...(activeRoot?.retirementCandidate && (section === 'extraInstalled'
        || activeRoot.sourceState === 'ready' && activeRoot.blockers?.some((blocker) => blocker.code === 'pluginUnavailable'))
        ? [{ actionId: 'inventory-retire', label: '停用已移除插件（保留设置）',
          run: () => beginScopedTask({ kind: 'retire', scope: route.scope,
            selector: activeRoot.pluginId, deleteConfig: false }) },
        { actionId: 'inventory-retire-config', label: '停用已移除插件并删除设置',
          run: () => beginScopedTask({ kind: 'retire', scope: route.scope,
            selector: activeRoot.pluginId, deleteConfig: true }) }] : []),
      { actionId: 'inventory-targets', label: 'Agent 管理', run: () => openAgentManagement() },
      { actionId: 'inventory-add', label: '添加插件需求', run: () => {
        setScope(route.scope); go({ name: 'pluginList', mode: 'browse' });
      } },
      { actionId: 'inventory-switch', label: '切换清单范围', run: () => go({ name: 'intentScopes' }) },
      { actionId: 'inventory-recheck', label: '重新检查', run: () => { void props.controller.refreshScopedInventory(route.scope); } },
    ];
    actions = [...actions, ...bottomActions];
    dynamicActionIds = actions.map((action) => action.actionId!);
    dynamicActionSignature = dynamicActionIds.join('\0');
    effectiveFocus = Math.min(focus, Math.max(0, actions.length - 1));
    help = '↑↓ 移动 · Enter 详情 · Space 勾选 · Esc 返回 · [a] 操作';
    const cardWidth = size.columns - 2;
    const cardSubjects = roots.map((root) => props.controller.getPluginDetailSubject(root.pluginId)!);
    const cardLayouts = roots.map((root, index) => projectRootCardLayout(root, cardSubjects[index]!, cardWidth));
    const lineLimit = Math.max(1, Math.min(3, pageActionBudget(3) - 4));
    entityCardNavigation = { itemCount: roots.length, factRows: cardLayouts.map((card) => card.factRows), lineLimit };
    const viewport = rowViewport({
      rowHeights: [...cardLayouts.map((card, index) => entityCardWindowHeight(card,
        index === effectiveFocus ? batchTargetOffset : 0, lineLimit)), ...bottomActions.map(() => 1)],
      focus: effectiveFocus, requestedOffset: scrollOffset, rowBudget: pageActionBudget(4),
    });
    content = <Box flexDirection="column">
      <QueryHeader width={size.columns - 2}
        tabs={{ items: [
          { id: 'declared', label: '声明插件', count: props.controller.listScopedInventoryRoots(route.scope, 'declared').length },
          { id: 'extraInstalled', label: '额外安装', count: props.controller.listScopedInventoryRoots(route.scope, 'extraInstalled').length },
        ], currentId: section }}
        search={{ value: query, placeholder: '名称或来源', input: searchFocus
          ? <InputDisplay value={query} cursor={searchCursor} columns={querySearchWidth(size.columns - 2)} /> : undefined }}
        filter={{ label: filterLabels[statusFilter], count: counts[statusFilter],
          currentZero: counts[statusFilter] === 0 && statusFilter !== 'all' }}
        selection={selectedIds.length ? { total: selectedIds.length,
          hidden: selectedIds.filter((id) => !roots.some((root) => root.pluginId === id)).length } : undefined} />
      <StaticRow title={`本机工具 ${inventory?.selectedAgents.map(agentLabel).join('、') || '未设置'}`} compact />
      {roots.length === 0 ? <StaticRow title={query || statusFilter !== 'all' ? '当前条件无匹配；筛选保持原样。'
        : inventory?.declarationState === 'absent' ? '清单尚未添加插件。' : '当前分区没有插件。'} compact /> : null}
      <ContentViewport>{actions.slice(viewport.offset, viewport.offset + viewport.limit).map((action, visibleIndex) => {
        const index = viewport.offset + visibleIndex;
        if (index >= roots.length) return <SemanticRows key={action.actionId} actions={actions}
          focus={searchFocus ? -1 : effectiveFocus} kind="action" compact offset={index} limit={1} />;
        return <ProjectRootCard key={action.actionId} root={roots[index]!}
          subject={{ ...cardSubjects[index]!, displayName: `${selectedIds.includes(roots[index]!.pluginId) ? '✓ ' : ''}${cardSubjects[index]!.displayName}` }}
          width={cardWidth} focused={!searchFocus && effectiveFocus === index}
          lineOffset={effectiveFocus === index ? batchTargetOffset : 0} lineLimit={lineLimit} />;
      })}</ContentViewport>
    </Box>;
    if (showTechnical) {
      readingText = [
        `范围：${route.scope === 'user' ? '个人' : '当前项目'}`,
        `需求清单：${inventory?.declarationState ?? '未检查'}`,
        `本机偏好：${inventory?.preferenceState ?? '未检查'}`,
        ...(inventory?.coverage?.portable === false ? ['通用 Skills 覆盖：未完整覆盖'] : []),
        ...(inventory?.errors.map((error) => `原因：${safeDiagnosticCode(error.code, 'inventoryUnavailable')}`) ?? []),
        ...roots.flatMap((root) => [root.pluginId,
          ...(root.blockers ?? []).map((reason) => safeDiagnosticCode(reason.code, 'inventoryUnavailable')),
          ...(root.agentResults ?? []).flatMap((target) => [
            `${target.agent} · ${target.observation} · ${target.content}`,
            ...target.blockers.map((reason) => safeDiagnosticCode(reason.code, 'targetUnavailable')),
            ...(target.reasons ?? []).map((reason) => `${reason.code} · ${reason.message}`),
          ]),
        ]),
        ...(snapshot.scopedInventoryRefresh[route.scope]?.state === 'error'
          ? [`上次快照已过期：${safeDiagnosticCode(snapshot.scopedInventoryRefresh[route.scope]?.errorCode, 'inventoryRefreshFailed')}`] : []),
        '重新检查只读取当前范围；不会安装或清理。',
      ].join('\n');
      actions = [{ label: '返回清单', run: toggleTechnical }];
      content = <Box flexDirection="column">
        {readingPage(readingText, size.columns - 2, pageActionBudget(3))}
        <SemanticRows actions={actions} focus={focus} kind="action" compact />
      </Box>;
    }
  } else if (route.name === 'pluginList') {
    const sourceId = route.sourceId ?? 'all';
    const items = props.controller.listPlugins({
      mode: route.mode,
      ...(sourceId !== 'all' ? { sourceId } : {}),
      ...(query ? { query } : {}),
      installFilter,
    });
    const filterCounts = Object.fromEntries(PLUGIN_FILTERS.map((filter) => [filter,
      props.controller.listPlugins({
        mode: route.mode,
        ...(sourceId !== 'all' ? { sourceId } : {}),
        ...(query ? { query } : {}),
        installFilter: filter,
      }).length,
    ])) as Record<PluginInstallFilter, number>;
    const sourceTabs = [{ id: 'all', label: '全部', count: props.controller.listPlugins({
      mode: route.mode, ...(query ? { query } : {}), installFilter,
    }).length }, ...props.controller.listSources().map((source) => ({
      id: source.id, label: source.label,
      count: props.controller.listPlugins({ mode: route.mode, sourceId: source.id,
        ...(query ? { query } : {}), installFilter }).length,
    }))];
    breadcrumb = '插件';
    title = `插件 · ${items.length} 个`;
    description = undefined;
    context = `${items.length} 个插件`;
    help = '↑↓ 移动 · Enter 查看 · Esc 返回';
    const sourceError = sourceId !== 'all'
      && props.controller.getSourceOverview(sourceId).health?.state === 'unavailable';
    actions = sourceError
      ? [{ label: '查看来源问题', description: '当前不能浏览这个来源', run: () => go({ name: 'issueDetail', issueId: `source:${sourceId}:unavailable` }) }]
      : [];
    choosePluginListFilter = (nextFilter) => {
      const selectedPluginId = pluginRows[focus]?.pluginId ?? pluginListFocusId.current;
      const nextItems = props.controller.listPlugins({
        mode: route.mode,
        ...(route.sourceId ? { sourceId: route.sourceId } : {}),
        ...(query ? { query } : {}),
        installFilter: nextFilter,
      });
      const nextRowIds = pluginListRowIds(route.mode, nextItems, query);
      const retained = selectedPluginId ? nextRowIds.indexOf(selectedPluginId) : -1;
      setInstallFilter(nextFilter);
      props.controller.updatePageContext({ installFilter: nextFilter });
      setFocus(retained >= 0 ? retained : Math.min(focus, Math.max(0, nextRowIds.length - 1)));
      setScrollOffset(0);
    };
    const availableFilters = PLUGIN_FILTERS.filter((filter) => filter === 'all' || filterCounts[filter] > 0 || filter === installFilter);
    togglePluginListFilter = () => {
      const nextFilter = availableFilters[(availableFilters.indexOf(installFilter) + 1)
        % availableFilters.length]!;
      choosePluginListFilter?.(nextFilter);
    };
    choosePluginListSource = (next) => {
      const selectedPluginId = pluginRows[focus]?.pluginId;
      const nextItems = props.controller.listPlugins({
        mode: route.mode,
        ...(next !== 'all' ? { sourceId: next } : {}),
        ...(query ? { query } : {}),
        installFilter,
      });
      const nextSourceUnavailable = next !== 'all'
        && props.controller.getSourceOverview(next).health?.state === 'unavailable';
      const nextRowIds = pluginListRowIds(route.mode, nextItems, query, nextSourceUnavailable);
      const retained = selectedPluginId ? nextRowIds.indexOf(selectedPluginId) : -1;
      props.controller.replace(
        { name: 'pluginList', mode: route.mode, ...(next !== 'all' ? { sourceId: next } : {}) },
        { ...snapshot.router.current.context, query, installFilter, sourceTabId: next },
      );
      const retainedFocus = retained >= 0
        ? retained
        : Math.min(focus, Math.max(0, nextRowIds.length - 1));
      setFocus(retainedFocus);
      setScrollOffset(retainedFocus >= 4 ? retainedFocus - 3 : 0);
    };
    movePluginListSource = (direction) => {
      const tabs = ['all', ...props.controller.listSources().map((source) => source.id)];
      const index = tabs.indexOf(sourceId);
      choosePluginListSource?.(tabs[(index + direction + tabs.length) % tabs.length]!);
    };
    const listedPluginIds = new Set(items.map((item) => item.pluginId));
    const recommendedUpdateCandidates = props.controller.listPluginWriteTaskCandidates('update')
      .filter((candidate) => candidate.eligible && listedPluginIds.has(candidate.target.pluginId));
    const recommendedUpdatePluginIds = [...new Set(recommendedUpdateCandidates
      .map((candidate) => candidate.target.pluginId))];
    const menuActions: ActionItem[] = [
      ...(props.controller.listUserIssues().length > 0 ? [{ actionId: 'plugin-list-issues',
        label: '需要处理', run: () => go({ name: 'issueList' }) }] : []),
      ...(recommendedUpdatePluginIds.length > 0 ? [{
        actionId: 'plugin-list-update',
        label: `更新 ${recommendedUpdatePluginIds.length} 个`,
        description: '使用已验证版本和现有安装位置，直接查看任务确认',
        status: 'info' as const,
        run: () => openRecommendedUpdateTask(recommendedUpdatePluginIds),
      }] : []),
      {
        actionId: 'plugin-list-multi',
        label: '选择多个插件 [m]',
        description: '先选择插件，再选择安装、更新、恢复、卸载或维护任务',
        run: () => openBatchSelection(),
      },
    ];
    const searchAction: ActionItem = {
      actionId: 'plugin-list-search', label: '搜索 [/]',
      run: () => { setSearchCursor([...new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        .segment(query)].length); setSearchFocus(true); },
    };
    const filterAction: ActionItem = {
      actionId: 'plugin-list-filter', label: '切换筛选 [f]', run: togglePluginListFilter,
    };
    listQueryActions = [searchAction, filterAction];
    const pluginRowsById = new Map<string, PluginListRowViewModel>([
      ...items.map((item): [string, PluginListRowViewModel] => [item.pluginId, {
      pluginId: item.pluginId,
      name: item.displayName,
      sourceLabel: item.sourceLabel,
      description: item.configOnly
        ? item.retirementCandidate ? '插件已下架；可以查看或显式清理已保存设置。'
          : '来源当前没有这个插件；可以查看已保存设置或定点重置设置层。'
        : item.description,
      placementSummary: (() => {
        const subject = props.controller.getPluginDetailSubject(item.pluginId);
        const targets = agentSettings?.preferences.targets ?? [];
        return targets.filter((target) => !subject?.supportedPlatforms
          || subject.supportedPlatforms.includes(target)
          || subject.placements.some((entry) => (entry.agent ?? entry.platform) === target)).map((target) => {
          const excluded = agentSettings?.preferences.exclusions.some((entry) => entry.plugin === item.pluginId && entry.target === target);
          const facts = subject?.placements.filter((entry) => (entry.agent ?? entry.platform) === target) ?? [];
          const symbol = excluded ? '⊘' : facts.some((entry) => entry.projectState === 'blocked' || entry.statusState === 'blocked') ? '×'
            : facts.some((entry) => entry.projectState === 'pending' || entry.statusState === 'needsSync') ? '↻'
              : facts.length && facts.every((entry) => entry.observation === 'known' && (entry.projectState === 'ready' || entry.statusState === 'ready')) ? '✓' : '?';
          return `${symbol} ${agentLabel(target)}`;
        }).join('  ');
      })(),
      tags: (() => {
        const subject = props.controller.getPluginDetailSubject(item.pluginId);
        const badges = (['user', 'project'] as const).flatMap((placementScope) => {
          const direct = subject?.declarations[placementScope].state === 'declared';
          const facts = subject?.placements.filter((entry) => entry.scope === placementScope) ?? [];
          if (!direct && !facts.length) return [];
          const ready = facts.length > 0 && facts.every((entry) => entry.observation === 'known'
            && (entry.projectState === 'ready' || entry.statusState === 'ready'));
          return [<Text key={placementScope} backgroundColor={placementScope === 'user' ? '#543e78' : '#234b70'}>
            {direct ? ready ? '■' : '□' : facts.some((entry) => entry.statusState === 'orphaned') ? '!' : '▣'} {scopeLabel(placementScope)}{direct ? ready ? '' : ' 待安装' : facts.some((entry) => entry.statusState === 'orphaned') ? ' 可清理' : ' 依赖'}
          </Text>];
        });
        return badges.length ? <Text>{badges}</Text> : <Text color={tuiTheme.roles.secondary}>○ 尚未添加</Text>;
      })(),
      statusLabel: statusText(item),
      status: pluginRowStatus(item),
      }]),
    ]);
    pluginRows = pluginListRowIds(route.mode, items, query, sourceError)
      .flatMap((rowId) => pluginRowsById.get(rowId) ?? []);
    if (pluginRows[focus]) pluginListFocusId.current = pluginRows[focus].pluginId;
    if (installFilter !== 'all' && items.length === 0 && !sourceError) {
      title = '本条件无匹配';
      description = '保留当前筛选；可切换筛选或修改搜索。';
      actions = [{
        label: '查看全部我的插件',
        description: '按 f 返回完整列表',
        run: () => {
          setInstallFilter('all');
          props.controller.updatePageContext({ installFilter: 'all' });
        },
      }];
    } else if (query && items.length === 0 && !sourceError) {
      title = '搜索没有匹配插件';
      description = `“${query}”在当前来源和状态筛选中没有匹配项。`;
      actions = [{
        label: '清除搜索',
        description: '保留当前来源和状态筛选',
        run: () => {
          setQuery('');
          props.controller.updatePageContext({ query: '' });
        },
      }];
    } else if (sourceId !== 'all' && items.length === 0 && !sourceError) {
      title = route.mode === 'installed' ? '当前来源没有已添加插件' : '当前来源没有可显示插件';
      description = `来源 ${sourceId} 在当前状态筛选中没有匹配插件。`;
      actions = [{
        label: '查看全部来源',
        description: '保留当前状态筛选',
        run: () => {
          props.controller.replace({ name: 'pluginList', mode: route.mode });
          props.controller.updatePageContext({ sourceTabId: 'all' });
          setFocus(0);
          setScrollOffset(0);
        },
      }];
    } else if (items.length === 0 && !sourceError) {
      actions = [{
        label: installFilter !== 'all' ? '查看全部插件' : '没有可显示插件',
        description: installFilter !== 'all'
          ? '当前状态筛选没有匹配插件'
          : '当前所有来源都没有可浏览的插件',
        ...(installFilter !== 'all' ? { run: () => {
          setInstallFilter('all');
          props.controller.updatePageContext({ installFilter: 'all' });
        } } : { disabled: '没有可打开的插件' }),
      }];
    }
    bottomActions = dedupeActions([
      ...(sourceError ? actions : []),
      ...actions,
      ...menuActions,
    ]);
    actions = [...pluginRows.map((row) => ({
      actionId: `plugin:${row.pluginId}`, pluginId: row.pluginId, label: row.name,
      run: () => go({ name: 'pluginDetail', pluginId: row.pluginId }),
    })), ...bottomActions];
    const viewport = rowViewport({
      rowHeights: actions.map((_, index) => index < pluginRows.length
        ? pluginListRowLayout({
            ...pluginRows[index]!, width: size.columns - 2,
            hasTags: Boolean(pluginRows[index]!.tags),
          }).height : 1),
      focus, requestedOffset: scrollOffset, rowBudget: pageActionBudget(4),
    });
    content = (
      <Box flexDirection="column">
        <QueryHeader width={size.columns - 2}
          tabs={{ label: '来源', items: sourceTabs, currentId: sourceId }}
          search={{ value: query, placeholder: '名称或用途', input: searchFocus
            ? <InputDisplay value={query} cursor={searchCursor} placeholder="输入搜索内容" columns={querySearchWidth(size.columns - 2)} /> : undefined }}
          filter={{ label: pluginFilterLabel(installFilter), count: filterCounts[installFilter],
            currentZero: installFilter !== 'all' && filterCounts[installFilter] === 0 }} />
        {sourceError
          ? <Callout status="error" title={`${sourceId} 暂时无法提供插件`} description="当前不能浏览这个来源。" />
          : route.mode === 'installed' && items.length === 0 && !query && sourceId === 'all'
            ? installFilter === 'updateAvailable'
              ? <Callout title="没有可更新插件" description="当前筛选范围内没有经过版本证据确认的更新。" />
              : <Callout title="开始添加第一个插件" description="先选择本机使用的 Agent，再添加插件。" />
            : null}
        <ContentViewport>
          <PluginRows columns={size.columns - 2} rows={pluginRows} focus={focus} viewport={viewport} active={!searchFocus} />
          <SemanticRows actions={actions} focus={searchFocus ? -1 : focus} kind="action" compact
            offset={Math.max(pluginRows.length, viewport.offset)}
            limit={Math.max(0, viewport.offset + viewport.limit - Math.max(pluginRows.length, viewport.offset))} />
        </ContentViewport>
        <Text color={tuiTheme.roles.secondary}>{size.columns < 80 ? '■ 已安装 □ 待安装 ▣ 依赖' : '■ 已安装 □ 待安装 ▣ 依赖 │ ✓ 正常 ↻ 待同步 × 失败 ? 未知 ⊘ 已关闭'}</Text>
      </Box>
    );
  } else if (route.name === 'batchSelection') {
    breadcrumb = '插件 / 选择多个';
    title = batchDraft?.stage === 'task' ? `为 ${batchDraft.selectedPluginIds.length} 个插件选择任务`
      : batchDraft?.stage === 'maintenance' ? '其他维护方式'
        : '选择插件';
    description = batchDraft?.stage === 'select'
      ? undefined
      : batchDraft?.stage === 'task'
        ? '更新和恢复沿用已经添加的位置；移除会逐项显示已有位置。'
        : '同步、重新安装和普通清理使用所选插件的已有位置。';
    if (!batchDraft) {
      actions = [{ role: 'navigation' as const, label: '返回插件列表', run: back }];
      content = <SemanticRows actions={actions} focus={focus} kind="action" compact />;
    } else if (batchDraft.stage === 'select') {
      const candidates = batchCandidates(batchDraft);
      const selected = new Set(batchDraft.selectedPluginIds);
      const currentIds = new Set(candidates.map((candidate) => candidate.pluginId));
      const hiddenSelected = batchDraft.selectedPluginIds.filter((pluginId) => !currentIds.has(pluginId)).length;
      const batchSearchDraft = { ...batchDraft, showSelected: false };
      const batchFilterCounts = Object.fromEntries(PLUGIN_FILTERS.map((filter) => [filter,
        batchCandidates({ ...batchSearchDraft, installFilter: filter }).length,
      ])) as Record<PluginInstallFilter, number>;
      const batchSourceTabs = [{ id: 'all', label: '全部', count: batchCandidates({ ...batchSearchDraft,
        sourceId: undefined }).length }, ...props.controller.listSources().map((source) => ({
        id: source.id, label: source.label,
        count: batchCandidates({ ...batchSearchDraft, sourceId: source.id }).length,
      }))];
      const candidateActions: ActionItem[] = candidates.map((candidate) => {
        const blockReason = batchCandidateBlockReason(batchDraft, candidate);
        const isSelected = selected.has(candidate.pluginId);
        const plugin = candidate.plugin;
        return {
          actionId: `batch:${candidate.pluginId}`,
          label: plugin
            ? plugin.displayName
            : `${candidate.pluginId}（已不可用，可取消选择）`,
          sourceLabel: plugin?.sourceLabel,
          maxDescriptionRows: 2,
          description: plugin
            ? `${plugin.description} · ${blockReason
                ? `${isSelected ? '可取消选择' : '不可选择'}：${blockReason}`
                : statusText(plugin)}`
            : `${isSelected ? '可取消选择' : '不可选择'}：${blockReason}`,
          meta: plugin ? batchPluginVersionSummary(plugin) : '版本待确认',
          tags: plugin ? pluginPlatformBadges(plugin) : undefined,
          selected: isSelected,
          pluginId: candidate.pluginId,
          canSelectNew: blockReason === undefined,
          status: blockReason ? 'muted' : undefined,
          run: candidate.plugin
            ? () => go({ name: 'pluginDetail', pluginId: candidate.pluginId })
            : undefined,
        };
      });
      const selectableIds = candidates
        .filter((candidate) => batchCandidateBlockReason(batchDraft, candidate) === undefined)
        .map((candidate) => candidate.pluginId);
      const continueSelection = (): void => {
        if (batchDraft.selectedPluginIds.length === 0) {
          setActionError('请至少选择一个插件。');
          return;
        }
        const invalid = invalidBatchSelection(batchDraft);
        if (invalid.length > 0) {
          setActionError(`${invalid.length} 个已选插件已不可用。请先在“查看全部已选”中取消选择。`);
          return;
        }
        if (batchDraft.recommendedGoal) {
          openSelectedPluginTask(batchDraft.recommendedGoal, batchDraft.selectedPluginIds);
          return;
        }
        moveBatchStage('task');
      };
      const continueLabel = batchDraft.recommendedGoal === 'update' ? '查看升级汇总'
        : batchDraft.recommendedGoal ? '查看恢复汇总' : '继续选择任务';
      const continueAction: ActionItem = {
        actionId: 'batch-selection-continue',
        label: `${continueLabel}（${batchDraft.selectedPluginIds.length}） [c]`,
        description: batchDraft.selectedPluginIds.length > 0
          ? batchDraft.recommendedGoal ? '重新读取更新信息并显示操作汇总' : '继续选择任务和确认范围'
          : '先选择至少一个插件',
        disabled: batchDraft.selectedPluginIds.length === 0 ? '先选择至少一个插件' : undefined,
        run: continueSelection,
      };
      const selectedSetAction: ActionItem = {
        label: batchDraft.showSelected ? '返回当前结果' : `查看全部已选（${batchDraft.selectedPluginIds.length}）`,
        description: hiddenSelected > 0 ? `${hiddenSelected} 个选择在其他筛选中` : '包括其他筛选中的选择',
        run: () => {
          setBatchDraft((current) => current ? {
            ...current,
            showSelected: !current.showSelected,
            showSelectionTools: false,
          } : current);
          setFocus(0);
          setScrollOffset(0);

        },
      };
      const selectionToolActions: ActionItem[] = [
        {
          role: 'navigation', label: '返回插件选择',
          description: '保留当前已选插件',
          run: closeBatchSelectionTools,
        },
        {
          label: '全选当前结果',
          description: `${selectableIds.length} 个当前筛选下可选结果，包括滚动范围外`,
          run: () => setBatchDraft((current) => current ? {
            ...current,
            selectedPluginIds: [...new Set([...current.selectedPluginIds, ...selectableIds])],
          } : current),
        },
        {
          label: '取消当前结果',
          description: '保留其他来源或搜索中的选择',
          run: () => setBatchDraft((current) => current ? {
            ...current,
            selectedPluginIds: current.selectedPluginIds.filter((pluginId) => !currentIds.has(pluginId)),
          } : current),
        },
        {
          label: '清空全部已选',
          run: () => setBatchDraft((current) => current ? { ...current, selectedPluginIds: [] } : current),
        },
      ];
      const selectionToolsAction: ActionItem = {
        actionId: 'batch-selection-tools',
        label: batchDraft.showSelectionTools ? '返回插件选择' : '选择工具',
        description: '全选、取消当前结果或清空全部选择',
        run: () => {
          if (batchDraft.showSelectionTools) {
            closeBatchSelectionTools();
            return;
          }
          setBatchDraft((current) => current ? { ...current, showSelectionTools: true } : current);
          setFocus(0);
          setScrollOffset(0);
        },
      };
      bottomActions = [continueAction, selectedSetAction, selectionToolsAction];
      actions = [...(batchDraft.showSelectionTools ? selectionToolActions : candidateActions), ...bottomActions];
      const batchFocus = Math.min(focus, Math.max(0, actions.length - 1));
      context = `已选 ${batchDraft.selectedPluginIds.length} 个 · 显示 ${candidates.length} 个${hiddenSelected > 0 ? ` · 隐藏 ${hiddenSelected} 个` : ''}`;
      help = batchDraft.showSelectionTools
        ? '↑↓ 移动 · Enter 执行 · Esc 返回选择'
        : '↑↓ 移动 · Space 选择 · Enter 查看 · Esc 返回';
      content = <Box flexDirection="column">
        <QueryHeader width={size.columns - 2}
          tabs={{ label: '来源', items: batchSourceTabs,
            currentId: batchDraft.showSelected ? 'all' : batchDraft.sourceId ?? 'all' }}
          search={{ value: batchDraft.query, placeholder: '名称或用途', input: searchFocus
            ? <InputDisplay value={batchDraft.query} cursor={searchCursor} placeholder="输入搜索内容" columns={querySearchWidth(size.columns - 2)} /> : undefined }}
          filter={{ label: pluginFilterLabel(batchDraft.installFilter), count: batchFilterCounts[batchDraft.installFilter],
            currentZero: batchDraft.installFilter !== 'all' && batchFilterCounts[batchDraft.installFilter] === 0 }}
          selection={{ total: selected.size, hidden: hiddenSelected }} />
        <SequenceRows actions={actions} itemCount={batchDraft.showSelectionTools ? 0 : candidateActions.length}
          focus={batchFocus} scrollOffset={scrollOffset} columns={size.columns - 2}
          rowBudget={pageActionBudget(4)} compact={policy.mode === 'compact'} cards inactive={searchFocus} />
      </Box>;
    } else {
      const selectedIds = batchDraft.selectedPluginIds;
      const taskCandidates = (goal: PluginWriteTaskGoal): PluginWriteTaskCandidate[] => {
        const selected = new Set(selectedIds);
        return props.controller.listPluginWriteTaskCandidates(goal)
          .filter((candidate) => selected.has(candidate.target.pluginId));
      };
      const startExistingBatch = (action: 'sync' | 'reinstall' | 'uninstall' | 'cleanup'): void => {
        if (invalidBatchSelection(batchDraft).length > 0) {
          setActionError('已选插件状态已变化。请返回选择页检查并取消失效项。');
          return;
        }
        const subjects = selectedIds.flatMap((id) => props.controller.getPluginDetailSubject(id) ?? []);
        if (subjects.some((subject) => subject.placements.some((placement) => placement.agent
          && placement.agent !== 'codex' && placement.agent !== 'claude' && placement.actual))) {
          const scopes = (['user', 'project'] as const).filter((candidate) => subjects.some((subject) =>
            subject.placements.some((placement) => placement.scope === candidate && placement.actual)
            || subject.declarations[candidate].state === 'declared'));
          if ((action === 'uninstall' || action === 'cleanup') && scopes.length > 1) {
            setScopedFlow({ stage: 'recoveryScope', scope, selector: selectedIds[0]!,
              selectors: selectedIds, command: action, scopes: [...scopes], focus: 0 });
          } else beginScopedTask({ kind: 'recovery', command: action,
            scope: action === 'sync' || action === 'reinstall'
              ? scopes.includes('project') ? 'project' : 'user' : scopes[0]!, selectors: selectedIds });
          return;
        }
        const exactTargets = props.controller.listPluginWriteBatchTargets(action, selectedIds);
        if (exactTargets.length === 0) {
          setActionError('所选插件没有可用的已有安装位置。');
          return;
        }
        setBatchDraft((current) => current ? {
          ...current,
          action,
          maintenanceTargets: exactTargets,
          selectedMaintenanceTargetKeys: exactTargets.map(batchTargetKey),
          showPlacementTargets: false,
        } : current);
        beginReview({
          kind: 'pluginWriteBatch', action,
          selection: { kind: 'targets', targets: exactTargets },
          platform: exactTargets[0]!.platform,
          scope: exactTargets[0]!.scope,
        });
      };
      const syncTargets = props.controller.listPluginWriteBatchTargets('sync', selectedIds);
      const uninstallTargets = props.controller.listPluginWriteBatchTargets('uninstall', selectedIds);
      const portableTargetCount = selectedIds.flatMap((id) => props.controller.getPluginDetailSubject(id)?.placements ?? [])
        .filter((placement) => placement.actual && placement.agent && placement.agent !== 'codex'
          && placement.agent !== 'claude').length;
      if (batchDraft.stage === 'maintenance') {
        actions = [
          { label: '同步已保存使用设置', status: 'info', description: `重新应用 ${syncTargets.length + portableTargetCount} 个已保存或现场目标`, run: () => startExistingBatch('sync') },
          { label: '重新安装', status: 'info', description: `重新生成 ${props.controller.listPluginWriteBatchTargets('reinstall', selectedIds).length + portableTargetCount} 个已保存或现场目标`, run: () => startExistingBatch('reinstall') },
          { label: '清理遗留内容', status: 'error', description: `${props.controller.listPluginWriteBatchTargets('cleanup', selectedIds).length + portableTargetCount} 个已核验位置；保留不属于插件或被共用的内容`, run: () => startExistingBatch('cleanup') },
          {
            role: 'navigation' as const, label: '返回任务选择',
            run: () => moveBatchStage('task'),
          },
        ];
      } else {
        const updates = taskCandidates('update');
        const restores = taskCandidates('restore');
        const updateRoots = new Set(updates.map((candidate) => candidate.target.pluginId)).size;
        const restoreRoots = new Set(restores.map((candidate) => candidate.target.pluginId)).size;
        const addTargetCount = (['project', 'user'] as const).flatMap((scope) =>
          props.controller.listPluginInstallBatchTargets(selectedIds, 'both', scope))
          .filter((target) => target.state === 'add').length;
        actions = [
          ...(updates.length > 0 ? [{
            label: `更新所选中的 ${updateRoots} 个可更新插件`,
            description: '使用已验证版本和已经添加的位置',
            status: 'info' as const,
            run: () => openSelectedPluginTask('update', selectedIds),
          }] : []),
          ...(restores.length > 0 ? [{
            label: `恢复所选中的 ${restoreRoots} 个插件`,
            description: '按当前问题检查已经添加的位置',
            status: 'warning' as const,
            run: () => openSelectedPluginTask('restore', selectedIds),
          }] : []),
          {
            label: '安装到缺失位置',
            description: `${addTargetCount} 个当前工具和范围内的可安装位置`,
            disabled: !agentSettings?.preferences.targets.length ? '请先选择 Agent' : undefined,
            run: () => {
              setBatchDraft((current) => current ? { ...current, action: 'install' } : current);
              props.controller.push({ name: 'batchInstallPlatforms' });
              setFocus(0);
              setScrollOffset(0);
            },
          },
          ...(!agentSettings?.preferences.targets.length
            ? [{ label: '打开 Agent 管理', run: () => openAgentManagement() }] : []),
          { label: '卸载所选插件', description: `${uninstallTargets.length + portableTargetCount} 个现有位置；选择范围后确认；保留设置`, status: 'error', run: () => startExistingBatch('uninstall') },
          {
            label: '其他维护方式',
            description: '同步、重新安装和普通清理',
            run: () => moveBatchStage('maintenance'),
          },
          { role: 'navigation', label: '返回调整选择', run: () => moveBatchStage('select') },
        ];
      }
      context = `${selectedIds.length} 个插件 · ${syncTargets.length} 个已保存或现场目标`;
      help = '↑↓ 移动 · Enter 选择 · Esc 返回修改';
      const viewport = actionViewport(actions, policy.mode === 'compact', focus, scrollOffset, pageActionBudget(1));
      content = <SemanticRows actions={actions} focus={focus} kind="task" compact={policy.mode === 'compact'} offset={viewport.offset} limit={viewport.limit} />;
    }
  } else if (route.name === 'batchInstallPlatforms' && batchDraft?.action === 'install') {
    breadcrumb = '插件 / 批量添加';
    title = '选择使用范围';
    description = `${batchDraft.selectedPluginIds.length} 个插件使用本机已选择的 Agent。`;
    const configured = Boolean(agentSettings?.preferences.targets.length);
    actions = (snapshot.projectRoot ? ['user', 'project'] as const : ['user'] as const).map((selectedScope) => ({
      label: selectedScope === 'user' ? '■ 所有项目' : '■ 当前项目',
      disabled: configured ? undefined : '请先选择 Agent',
      run: () => beginScopedTask({ kind: 'recovery', command: 'install', scope: selectedScope,
        selectors: batchDraft.selectedPluginIds }),
    }));
    if (!configured) actions.push({ label: '打开 Agent 管理', run: () => openAgentManagement() });
    content = <Box flexDirection="column">
      <SemanticRows actions={actions} focus={focus} kind="choice" compact />
      <Text color={tuiTheme.roles.focus} wrap="wrap">将安装到  {agentSettings?.preferences.targets
        .map((target) => `◆ ${agentLabel(target)}`).join('  ') || '请先选择 Agent'}</Text>
    </Box>;
    help = '↑↓ 移动 · Enter 选择 · Esc 返回';
  } else if (route.name === 'batchInstallScope' || route.name === 'batchPlacement') {
    breadcrumb = route.name === 'batchInstallScope'
      ? '插件 / 批量安装 / 目标' : '插件 / 批量操作 / 位置';
    const maintenanceTargets = batchDraft?.maintenanceTargets ?? [];
    const maintenanceSelection = new Set(batchDraft?.selectedMaintenanceTargetKeys ?? []);
    const maintenanceMode = (batchDraft?.maintenanceGoal !== undefined
      || batchDraft?.action !== undefined && batchDraft.action !== 'install')
      && maintenanceTargets.length > 0;
    const maintenanceLabel = batchDraft?.maintenanceGoal === 'update' ? '更新'
      : batchDraft?.maintenanceGoal === 'restore' ? '恢复'
        : batchDraft?.action ? batchActionLabel(batchDraft.action) : '处理';
    title = route.name === 'batchInstallScope' ? '选择安装目标'
      : maintenanceMode ? `确认批量${maintenanceLabel}范围`
      : `设置批量${batchDraft?.action ? batchActionLabel(batchDraft.action) : ''}位置`;
    description = route.name === 'batchInstallScope'
      ? '选择范围后检查可添加、已有和受阻的精确位置。操作汇总之后才执行。'
      : maintenanceMode
      ? '默认沿用进入此页时的现有位置。可以取消位置，也可以恢复本次集合中的位置。'
      : '分别选择使用范围和工具。操作汇总会重新读取状态；本次安装位置变化时需要重新确认。';
    let installPlacementTargets: ReturnType<TuiController['listPluginInstallBatchTargets']> = [];
    let installPlacementGroups: Array<{
      title?: string;
      kind: SemanticRowKind;
      actions: ActionItem[];
    }> = [];
    let installPlacementActions: ActionItem[] = [];
    let maintenanceTargetCount = 0;
    if (!batchDraft?.action && !batchDraft?.maintenanceGoal) {
      actions = [{ role: 'navigation' as const, label: '返回批量选择', run: back }];
    } else if (maintenanceMode) {
      const currentTargets = batchDraft.maintenanceGoal
        ? props.controller.listPluginWriteTaskCandidates(batchDraft.maintenanceGoal)
          .filter((candidate) => batchDraft.selectedPluginIds.includes(candidate.target.pluginId))
          .map((candidate) => candidate.target)
        : props.controller.listPluginWriteBatchTargets(
            batchDraft.action as Exclude<BatchPluginWriteAction, 'install'>,
            batchDraft.selectedPluginIds,
          );
      const frozenKeys = maintenanceTargets.map(batchTargetKey);
      const currentKeys = currentTargets.map(batchTargetKey);
      const targetEvidenceChanged = frozenKeys.length !== currentKeys.length
        || frozenKeys.some((key, index) => key !== currentKeys[index]);
      const selectedTargets = maintenanceTargets.filter((target) =>
        maintenanceSelection.has(batchTargetKey(target)));
      const targetActions: ActionItem[] = maintenanceTargets.map((target) => ({
        label: `${props.controller.getPluginOverview(target.pluginId)?.displayName ?? target.pluginId} · ${platformLabel(target.platform)} · ${scopeLabel(target.scope)}`,
        description: '本次处理这个现有位置',
        selected: maintenanceSelection.has(batchTargetKey(target)),
        run: () => setBatchDraft((current) => {
          if (!current) return current;
          const selectedKeys = new Set(current.selectedMaintenanceTargetKeys ?? []);
          const key = batchTargetKey(target);
          if (selectedKeys.has(key)) selectedKeys.delete(key);
          else selectedKeys.add(key);
          return { ...current, selectedMaintenanceTargetKeys: [...selectedKeys] };
        }),
      }));
      maintenanceTargetCount = targetActions.length;
      const confirmMaintenance: ActionItem = {
        actionId: 'batch-placement-confirm',
        label: `查看批量${maintenanceLabel}确认`,
        description: targetEvidenceChanged
          ? '安装位置已变化，请返回任务页重新选择'
          : `${selectedTargets.length} 个现有位置将处理`,
        disabled: targetEvidenceChanged ? '安装位置已变化，请重新确认本次范围'
          : selectedTargets.length === 0 ? '请至少保留一个处理位置' : undefined,
        run: () => beginReview(batchDraft.maintenanceGoal ? {
          kind: 'pluginWriteTask',
          goal: batchDraft.maintenanceGoal,
          targets: selectedTargets,
          executionPolicy: 'all',
        } : {
          kind: 'pluginWriteBatch',
          action: batchDraft.action as Exclude<BatchPluginWriteAction, 'install'>,
          selection: { kind: 'targets', targets: selectedTargets },
          platform: selectedTargets[0]!.platform,
          scope: selectedTargets[0]!.scope,
        }),
      };
      actions = [
        ...targetActions,
        confirmMaintenance,
        { role: 'navigation' as const, label: '返回任务选择', run: back },
      ];
      bottomActions = [confirmMaintenance];
    } else {
      installPlacementTargets = batchDraft.action === 'install'
        && batchDraft.selection === 'selected'
        ? props.controller.listPluginInstallBatchTargets(
            batchDraft.selectedPluginIds,
            batchDraft.platform,
            batchDraft.scope,
          )
        : [];
      const addTargets = installPlacementTargets.filter((target) => target.state === 'add');
      const blockedTargets = installPlacementTargets.filter((target) => target.state === 'blocked');
      const existingTargets = installPlacementTargets.filter((target) => target.state === 'existing');
      installPlacementGroups = [
        {
          title: '在哪里使用',
          kind: 'choice',
          actions: [
            {
              actionId: 'batch-placement-scope-project',
              label: '当前项目', selected: batchDraft.scope === 'project',
              run: () => setBatchDraft((current) => current ? { ...current, scope: 'project' } : current),
            },
            {
              actionId: 'batch-placement-scope-user',
              label: '所有项目', selected: batchDraft.scope === 'user',
              run: () => setBatchDraft((current) => current ? { ...current, scope: 'user' } : current),
            },
          ],
        },
        {
          kind: 'action',
          actions: [
            ...(installPlacementTargets.length > 0 ? [{
              actionId: 'batch-placement-details',
              label: '查看全部位置和受阻原因',
              description: `${addTargets.length} 个可添加 · ${existingTargets.length} 个已有 · ${blockedTargets.length} 个受阻`,
              run: () => {
                setBatchDraft((current) => current ? { ...current, showPlacementTargets: true } : current);
                setFocus(0);
                setScrollOffset(0);
              },
            }] : []),
            {
              actionId: 'batch-placement-confirm',
              label: batchDraft.action === 'install' && blockedTargets.length > 0
                ? `仅添加可执行的 ${addTargets.length} 个位置`
                : `查看批量${batchActionLabel(batchDraft.action!)}确认`,
              description: batchDraft.action === 'install'
                ? `${addTargets.length} 个可添加 · ${existingTargets.length} 个已有 · ${blockedTargets.length} 个受阻`
                : `${batchDraft.selectedPluginIds.length} 个所选插件 · ${scopeLabel(batchDraft.scope)}`,
              disabled: batchDraft.selection === 'selected' && batchDraft.selectedPluginIds.length === 0
                ? '请至少选择一个插件'
                : batchDraft.action === 'install' && addTargets.length === 0
                  ? '所选工具和位置没有可添加目标'
                  : undefined,
              run: () => {
                if (invalidBatchSelection(batchDraft).length > 0) {
                  setActionError('已选插件状态已变化。请返回选择页检查并取消失效项。');
                  return;
                }
                const intent: OperationIntent = {
                  kind: 'pluginWriteBatch',
                  action: batchDraft.action!,
                  selection: batchDraft.action === 'install'
                    ? { kind: 'targets', targets: addTargets.map(({ pluginId, platform, scope }) => ({
                        pluginId, platform, scope,
                      })) }
                    : {
                        kind: 'selected',
                        pluginIds: [...new Set(batchDraft.selectedPluginIds)]
                          .sort((left, right) => left.localeCompare(right, 'en')),
                      },
                  platform: addTargets[0]?.platform ?? batchDraft.platform,
                  scope: addTargets[0]?.scope ?? batchDraft.scope,
                };
                beginReview(intent);
                setDirty(false);
                setFocus(0);
                setScrollOffset(0);
              },
            },
          ],
        },
      ];
      installPlacementActions = installPlacementGroups.flatMap((group) => group.actions);
      if (route.name === 'batchInstallScope') {
        const confirmPlacement = installPlacementActions.find((action) =>
          action.actionId === 'batch-placement-confirm');
        if (confirmPlacement) bottomActions = [confirmPlacement];
      }
      if (batchDraft.showPlacementTargets) {
        actions = [
          ...installPlacementTargets.map((target) => ({
            label: `${target.pluginId} · ${platformLabel(target.platform)} · ${scopeLabel(target.scope)}`,
            description: target.state === 'add' ? '可添加'
              : target.state === 'existing' ? '已有，不重复添加' : `受阻：${target.reason}`,
            status: target.state === 'add' ? 'success' as const
              : target.state === 'blocked' ? 'warning' as const : 'muted' as const,
          })),
          {
            role: 'navigation' as const, label: '返回位置选择',
            run: () => {
              setBatchDraft((current) => current ? { ...current, showPlacementTargets: false } : current);
              restoreActionFocus('batch-placement-details');
            },
          },
        ];
      } else actions = installPlacementActions;
    }
    context = batchDraft?.selection === 'selected'
      ? maintenanceMode
        ? `${maintenanceSelection.size}/${maintenanceTargets.length} 个位置`
        : `${batchDraft.selectedPluginIds.length} 个插件`
      : '保存的项目目标';
    help = batchDraft?.showPlacementTargets
      ? '↑↓ 查看全部位置 · Esc 返回位置选择'
      : maintenanceMode
        ? '↑↓ 移动 · Enter 选择· c 查看确认 · Esc 返回修改'
        : '↑↓ 移动 · Enter 选择 · Esc 返回修改';
    const placementDetail = Boolean(batchDraft?.showPlacementTargets);
    const viewport = actionViewport(
      actions,
      placementDetail ? false : policy.mode === 'compact',
      focus,
      scrollOffset,
      pageActionBudget(maintenanceMode ? 4 : 1),
    );
    if (maintenanceMode) {
      const targetOffset = Math.min(viewport.offset, maintenanceTargetCount);
      const targetLimit = Math.max(0,
        Math.min(maintenanceTargetCount, viewport.offset + viewport.limit) - targetOffset);
      const actionOffset = Math.max(0, viewport.offset - maintenanceTargetCount);
      const actionLimit = Math.max(0,
        Math.min(actions.length - maintenanceTargetCount,
          viewport.offset + viewport.limit - maintenanceTargetCount) - actionOffset);
      content = <Box flexDirection="column">
        <SectionCard title="处理范围" meta={`${maintenanceSelection.size} 个位置`} compact>
          {targetLimit > 0 ? <SemanticRows
            actions={actions.slice(0, maintenanceTargetCount)}
            focus={focus}
            kind="toggle"
            compact
            offset={targetOffset}
            limit={targetLimit}
          /> : null}
        </SectionCard>
        {actionLimit > 0 ? <SemanticRows
          actions={actions.slice(maintenanceTargetCount)}
          focus={focus - maintenanceTargetCount}
          kind="action"
          compact={policy.mode === 'compact'}
          offset={actionOffset}
          limit={actionLimit}
        /> : null}
      </Box>;
    } else if (!placementDetail && batchDraft?.action === 'install') {
      content = <Box flexDirection="column">
        <ContentViewport>
        {installPlacementGroups.map((group) => {
          const groupOffset = installPlacementActions.findIndex((action) =>
            action.actionId === group.actions[0]?.actionId);
          const localOffset = Math.max(0, viewport.offset - groupOffset);
          const localLimit = Math.max(0, Math.min(
            group.actions.length - localOffset,
            viewport.offset + viewport.limit - groupOffset - localOffset,
          ));
          if (localLimit === 0) return null;
          return <Box key={group.title ?? 'actions'} flexDirection="column">
            {group.title ? <Text color={tuiTheme.colors.muted}>{group.title}</Text> : null}
            <SemanticRows actions={group.actions}
              focus={focus - groupOffset} kind={group.kind}
              compact={group.kind === 'choice' || policy.mode === 'compact'}
              offset={localOffset} limit={localLimit} />
          </Box>;
        })}
        </ContentViewport>
      </Box>;
    } else content = <SemanticRows
        actions={actions}
        focus={focus}
        kind={placementDetail ? 'action' : 'choice'}
        compact={placementDetail ? false : policy.mode === 'compact'}
        offset={viewport.offset}
        limit={viewport.limit}
      />;
  } else if (route.name === 'portableSkillSelect' && plugin && snapshot.portableDraft) {
    const draft = snapshot.portableDraft;
    breadcrumb = `${plugin.displayName} / 通用 Skills`;
    context = `${draft.selectedCount} / ${draft.totalCount} 已选择`;
    title = '选择要安装的 Skills';
    description = undefined;
    const visibleCandidates = portableSelectionView === 'selected'
      ? portableVisibleCandidates.filter((candidate) => candidate.selected)
      : portableVisibleCandidates;
    const hiddenSelected = draft.candidates.filter((candidate) => candidate.selected
      && !visibleCandidates.includes(candidate)).length;
    const continuePortableSelection = (): void => {
      if (!draft.canContinue) {
        setPortableEmptySelectionOpen(true);
        return;
      }
      go({ name: 'portableAgentMode', pluginId: plugin.pluginId });
    };
    const candidateActions: ActionItem[] = visibleCandidates.map((candidate) => ({
      actionId: `skill:${candidate.providerPluginId}:${candidate.name}`,
      label: draft.candidates.filter((entry) => entry.name === candidate.name).length > 1
        ? `${candidate.name} · ${candidate.providerDisplayName}` : candidate.name,
      selected: candidate.selected,
      description: candidate.shortDescription ?? candidate.description.split(/[。！？\n]/u)[0]?.slice(0, 160),
      exception: candidate.availableScopes.length === 0 ? '安装范围待确认'
        : portableScopeVariantsDiffer(candidate) ? '范围内容不同，继续后确认'
          : candidate.availableScopes.length === 1 ? `仅${scopeLabel(candidate.availableScopes[0]!)}` : undefined,
      run: () => props.controller.togglePortableSkill(candidate.name),
    }));
    selectAllPortableCandidates = { actionId: 'portable-selection-select-all', label: '全选当前结果', run: () => {
        for (const candidate of visibleCandidates) {
          if (!candidate.selected) props.controller.togglePortableSkill(candidate.name);
        }
        setPortableToolsOpen(false);
      } };
    const selectionToolActions: ActionItem[] = [
      selectAllPortableCandidates,
      { actionId: 'portable-selection-filter', label: portableSelectionView === 'selected' ? '查看全部候选' : `只看已选（${draft.selectedCount}）`, run: () => {
        setPortableSelectionView((current) => current === 'all' ? 'selected' : 'all');
        setPortableToolsOpen(false);
        setFocus(0);
        setScrollOffset(0);
      } },
      { actionId: 'portable-selection-clear', label: '清空选择', disabled: draft.selectedCount === 0 ? '当前没有已选 Skill' : undefined, run: () => {
        props.controller.clearPortableSkills();
        setPortableToolsOpen(false);
        setFocus(0);
        setScrollOffset(0);
      } },
      ...(plugin.dependencySummary?.totalCount ? [{ actionId: 'portable-selection-dependencies', label: '查看依赖关系', run: () => go({ name: 'portableDependencies', pluginId: plugin.pluginId }) }] : []),
      { role: 'navigation', actionId: 'portable-selection-tools-back', label: '返回 Skills 列表', run: () => {
        setPortableToolsOpen(false);
        setFocus(0);
        setScrollOffset(0);
      } },
    ];
    const continueAction: ActionItem = { actionId: 'portable-selection-continue', label: `继续（${draft.selectedCount}） [c]`, run: continuePortableSelection };
    const openToolsAction: ActionItem = { actionId: 'portable-selection-tools', label: '选择工具', run: () => {
      setPortableToolsOpen(true);

      setFocus(0);
      setScrollOffset(0);
    } };
    bottomActions = [continueAction, openToolsAction];
    actions = portableToolsOpen ? selectionToolActions : [...candidateActions, ...bottomActions];
    const visibleCandidateEntries = visibleCandidates.map((candidate, index) => ({ candidate, index }));
    const variantCandidates = portableVariantCandidates;
    const focusedVariant = variantCandidates.find((candidate) => candidate.name === visibleCandidates[focus]?.name);
    const visibleVariant = visibleCandidateEntries.find((entry) => portableScopeVariantsDiffer(entry.candidate))?.candidate;
    const technicalVariant = focusedVariant ?? visibleVariant ?? variantCandidates[0];
    help = portableToolsOpen ? '↑↓ 移动 · Enter 选择 · Esc 返回'
      : '↑↓ 移动 · Space/Enter 切换 · Esc 返回';
    content = <Box flexDirection="column">
      <QueryHeader width={size.columns - 2}
        search={{ value: query, placeholder: '名称或短描述', input: searchFocus
          ? <InputDisplay value={query} cursor={searchCursor} columns={querySearchWidth(size.columns - 2)} /> : undefined }}
        selection={{ total: draft.selectedCount, hidden: hiddenSelected }} />
      <ContentViewport>
      <SequenceRows actions={actions} itemCount={portableToolsOpen ? 0 : candidateActions.length}
        focus={focus} scrollOffset={scrollOffset} columns={size.columns - 2}
        rowBudget={pageActionBudget(2 + (variantCandidates.length > 0 ? 3 : 0) + (!draft.canContinue ? 1 : 0)
          + (showTechnical && technicalVariant ? 5 : 0))}
        compact={policy.mode === 'compact'} skillRows inactive={portableEmptySelectionOpen} />
      {!portableToolsOpen && variantCandidates.length > 0
        ? showTechnical
          ? <StaticRow title={`! ${variantCandidates.length} 个 Skill 存在范围变体`} status="warning" compact />
          : <Callout status="warning" title={`! ${variantCandidates.length} 个 Skill 在不同安装范围会生成不同内容。选择范围后会重新确认最终内容。`} />
        : null}
      {!portableToolsOpen && visibleCandidates.length === 0
        ? <StaticRow title={query ? '当前搜索没有匹配 Skill'
          : portableSelectionView === 'selected' ? '没有已选 Skill' : '当前没有可选 Skill'}
          description={query ? '清除搜索后可查看其他候选' : '选择“查看全部候选”后可继续勾选'} status="muted" compact />
        : null}
      {!portableToolsOpen && !draft.canContinue
        ? <StaticRow title="至少选择一个 Skill" status="warning" compact />
        : null}
      {!portableToolsOpen && showTechnical && technicalVariant ? <TechnicalDetails title="范围变体">
        <StaticRow key={`${technicalVariant.name}:project`} title={`${technicalVariant.name} · ${portableScopeVariantLabel('project', technicalVariant.scopeDetails.project)}`} compact />
        <StaticRow key={`${technicalVariant.name}:user`} title={`${technicalVariant.name} · ${portableScopeVariantLabel('user', technicalVariant.scopeDetails.user)}`} compact />
        {variantCandidates.length > 1 ? <StaticRow title={`另有 ${variantCandidates.length - 1} 个 Skill 的范围变体已折叠`} status="muted" compact /> : null}
      </TechnicalDetails> : null}
      </ContentViewport>
    </Box>;
  } else if (route.name === 'portablePreparing' && plugin) {
    breadcrumb = `${plugin.displayName} / 通用 Skills`;
    context = '只读检查';
    title = '正在准备可安装的 Skills';
    description = '正在检查当前项目和所有项目范围的完整依赖。此步骤不会写入文件或调用 Skills CLI。';
    content = <Box flexDirection="column">
      <StatusCard status="info" title="准备候选">
        <StaticRow title="● 检查当前项目范围" compact />
        <StaticRow title="● 检查所有项目范围" compact />
        <StaticRow title="○ 合并可选 Skill 与 Agent 信息" status="muted" compact />
      </StatusCard>
    </Box>;
    help = 'Esc 取消检查并返回目标平台';
  } else if (route.name === 'portableDependencies' && plugin && snapshot.portableDraft) {
    breadcrumb = `${plugin.displayName} / 通用 Skills / 依赖`;
    context = `${snapshot.portableDraft.selectedCount} 个 Skills`;
    title = '本次生成依赖';
    description = '关系图显示已知依赖；所选 Skills 和安装位置仍以最终汇总为准。';
    renderDependencyGraph(plugin.pluginId, true);
  } else if (route.name === 'portableAgentMode' && plugin && snapshot.portableDraft) {
    breadcrumb = `${plugin.displayName} / 通用 Skills / Agent`;
    title = '安装到哪些 Agent？';
    description = '可以自动选择检测到的 Agent，也可以限制到指定 Agent。';
    actions = [
      { label: '自动选择可用 Agent', description: '按当前环境确定可用 Agent，不承诺全部 Agent 可用', meta: '默认', selected: snapshot.portableDraft.agentMode === 'automatic', run: () => { props.controller.setPortableAgentMode('automatic'); go({ name: 'portableScope', pluginId: plugin.pluginId }); } },
      { label: '指定 Agent', description: '输入一个或多个 Agent ID', selected: snapshot.portableDraft.agentMode === 'explicit', run: () => go({ name: 'portableAgentInput', pluginId: plugin.pluginId }) },
    ];
    content = <SemanticRows actions={[...actions]} focus={focus} kind="choice" compact={policy.mode === 'compact'} />;
  } else if (route.name === 'portableAgentInput' && plugin) {
    breadcrumb = `${plugin.displayName} / 通用 Skills / Agent`;
    context = '指定';
    title = '输入 Agent ID';
    description = '多个 Agent 可使用逗号或空格分隔。';
    help = '输入 Agent ID · Enter 保存 · Ctrl-U 清空输入 · Esc 返回';
    content = <Box flexDirection="column"><InputCard focused title={<InputDisplay value={portableAgentInput} columns={Math.max(8, size.columns - 8)} />} description={inputError ?? 'Enter 保存并继续 · Esc 返回；q 和 b 会作为输入。'} status={inputError ? 'error' : undefined} /><StaticRow title="示例" meta="cursor, opencode, generic" status="muted" compact /></Box>;
  } else if (route.name === 'portableScope' && plugin && snapshot.portableDraft) {
    breadcrumb = `${plugin.displayName} / 通用 Skills / 范围`;
    title = '在哪里使用这些 Skills？';
    description = `已选择 ${snapshot.portableDraft.selectedCount} 个 Skills · Agent：${snapshot.portableDraft.agentMode === 'automatic' ? '自动选择' : snapshot.portableDraft.requestedAgents.join('、')}`;
    actions = [
      { label: '当前项目', description: '仅供当前项目中的 Agent 使用', meta: '推荐', selected: snapshot.portableDraft.scope === 'project', run: () => props.controller.setPortableScope('project') },
      { label: '所有项目', description: '安装到用户范围，供所有项目使用', selected: snapshot.portableDraft.scope === 'user', run: () => props.controller.setPortableScope('user') },
      { label: '继续', description: '按所选范围重新确认最终内容', run: () => beginPortableReview(plugin.pluginId, snapshot.portableDraft!.scope) },
    ];
    content = <Box flexDirection="column"><SemanticRows actions={actions.slice(0, 2)} focus={focus} kind="choice" compact={policy.mode === 'compact'} /><SemanticRows actions={actions} focus={focus} kind="action" compact offset={2} /></Box>;
  } else if (route.name === 'portableBlocker' && plugin) {
    breadcrumb = `${plugin.displayName} / 通用 Skills`;
    const diagnostic = portableBlockerDiagnostic(route);
    const cliUnavailable = route.code === 'portableSkillsCliMissing'
      || route.code === 'portableSkillsCliIncompatible';
    const showPortableRequirements = cliUnavailable && showTechnical;
    if (showPortableRequirements) {
      breadcrumb = `${plugin.displayName} / 通用 Skills / 环境`;
      context = '第 1 / 1 页';
      title = '准备安装工具';
      description = '完成环境准备后返回问题摘要并重新检查。';
    } else {
      title = diagnostic.title;
      description = '';
    }
    actions = showPortableRequirements ? [
      { label: '返回问题摘要', run: () => toggleTechnical() },
    ] : [
      ...(route.code === 'requiredConfigMissing' ? [{ label: '完成插件设置', run: () => {
        props.controller.replace({ name: 'configFields', pluginId: plugin.pluginId, layer: { profile: 'common' } });
        setFocus(0);
        setScrollOffset(0);
      } }] : []),
      ...(cliUnavailable
        ? [{ label: '查看准备要求', run: () => toggleTechnical() }]
        : []),
      ...(route.code === 'portableScopeUnavailable' ? [{ label: '返回 Skill 选择', run: () => {
        props.controller.resetPortableFlowToPreview(
          plugin.pluginId,
          { name: 'portableSkillSelect', pluginId: plugin.pluginId },
          true,
        );
        setFocus(0);
        setScrollOffset(0);
      } }] : []),
      { label: '重新检查', run: () => beginPortable(plugin.pluginId) },
      ...(route.operationRecordId ? [{
        label: '查看诊断与报告',
        description: `安全记录 ${route.operationRecordId}`,
        run: () => go({ name: 'operationDiagnostic', recordId: route.operationRecordId! }),
      }] : []),
      { label: snapshot.installPlacementDraft?.pluginId === plugin.pluginId ? '返回目标平台' : '返回插件详情', run: () => props.controller.resetPortableFlowToPreview(plugin.pluginId) },
      ...(cliUnavailable
        ? []
        : [{ label: showTechnical ? '返回问题摘要' : '技术详情', run: () => toggleTechnical() }]),
    ];
    const technicalPageRows = responsiveBudget(2, 4);
    if (showTechnical && !showPortableRequirements) {
      readingText = diagnosticDetailText(diagnostic);
      referenceDetailPagination = {
        total: diagnosticDetailLines(diagnostic, size.columns - 6).length,
        pageRows: technicalPageRows,
      };
      help = '←→ 或 PgUp/PgDn 阅读技术字段 · ↑↓ 移动 · Enter 选择 · Esc 返回';
    }
    const blockerActionViewport = actionViewport(actions, policy.mode === 'compact', focus, scrollOffset, responsiveBudget(2, 4));
    content = <Box flexDirection="column">
      {showPortableRequirements ? <>
        <StaticRow title="在 PATH 中提供兼容的 skills 可执行文件。" compact />
        <StaticRow title={`当前 AW adapter 支持：${SKILLS_CLI_SUPPORTED_VERSION_LABEL}`} compact />
        <StaticRow title="准备完成后返回问题摘要并重新检查。" compact />
        <StaticRow title="不会自动运行 npx latest、sudo 或在线安装脚本。" status="warning" compact />
        <StaticRow title="选定插件、安装目标和 Portable 草稿保持不变。" status="success" compact />
        <StaticRow title="AW 不会在此页安装外部依赖。" status="warning" compact />
      </> : <DiagnosticSummary diagnostic={diagnostic} technical={showTechnical} columns={size.columns}
        offset={showTechnical ? batchTargetOffset : undefined}
        limit={showTechnical ? technicalPageRows : undefined} compact={policy.mode === 'compact'} />}
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={blockerActionViewport.offset} limit={blockerActionViewport.limit} />
    </Box>;
  } else if (route.name === 'pluginDependencies' && !plugin
    && route.view !== 'removeBlocked' && props.controller.getPluginDetailSubject(route.pluginId)) {
    const subject = props.controller.getPluginDetailSubject(route.pluginId)!;
    breadcrumb = `${subject.displayName} / 依赖关系`;
    title = '已知依赖关系';
    description = 'A → B 表示 A 需要 B；未验证关系不表示当前可用。';
    context = subject.relations.checkState === 'checked' ? '已检查' : '部分未确认';
    renderDependencyGraph(route.pluginId, false);
  } else if (route.name === 'pluginDependencies' && plugin) {
    const overview = dependencyOverview(plugin);
    const visibleDependents = route.view === 'removeBlocked' && route.platform && route.scope
      ? props.controller.getBlockingDependents(plugin.pluginId, route.platform, route.scope)
      : overview?.dependents ?? [];
    const dependentCount = visibleDependents.length;
    const dependentLimit = responsiveBudget(1, 3);
    const dependencyRows = (entries: PluginDependencyItemViewModel[], limit: number, dependent = false): React.ReactNode => {
      const page = pagedItems(entries.length, limit);
      const visible = entries.slice(page.offset, page.offset + limit);
      return <>
        {visible.map((entry) => {
          const state = dependencyStatus(entry);
          return <StaticRow
            key={entry.pluginId}
            title={entry.displayName}
            description={dependencyRelationDescription(entry)}
            meta={dependent && route.view === 'removeBlocked' ? dependentTargetLabel(entry) : dependencyPlacementLabel(entry)}
            status={state.status}
            compact={policy.mode === 'compact'}
          />;
        })}
        {page.pageCount > 1 ? <Pager page={page.page} pageCount={page.pageCount} columns={size.columns - 4} /> : null}
      </>;
    };
    if (route.view === 'removeBlocked') {
      if (!showTechnical) readingText = visibleDependents.map((entry) =>
        `${entry.displayName} · ${dependencyRelationDescription(entry)} · ${dependentTargetLabel(entry)}`).join('\n');
      breadcrumb = `${plugin.displayName} / 移除`;
      context = '已阻止';
      title = `无法移除 ${plugin.displayName}`;
      description = '仍有插件依赖它。请先处理依赖者，再重新尝试。';
      const blockedRemovalActions: ActionItem[] = [
        { label: '查看完整依赖关系', run: () => {
          props.controller.replace({ name: 'pluginDependencies', pluginId: plugin.pluginId });
          setFocus(0);
          setScrollOffset(0);
        } },
        { role: 'navigation' as const, label: '返回插件详情', run: back },
        { label: showTechnical ? '隐藏技术详情' : '技术详情', run: () => toggleTechnical() },
      ];
      actions = blockedRemovalActions;
      if (!showTechnical && visibleDependents.length > dependentLimit) {
        referenceDetailPagination = { total: visibleDependents.length, pageRows: dependentLimit };
      }
      const blockedRemovalViewport = actionViewport(actions, policy.mode === 'compact', focus, scrollOffset, pageActionBudget(5));
      if (!showTechnical && visibleDependents.length > dependentLimit) {
        help = '←→ 查看全部被依赖关系 · ↑↓ 移动 · Enter 选择 · Esc 返回';
      }
      content = <Box flexDirection="column">
        <StaticRow title={`${dependentCount} 个已安装插件仍在使用`} status="error" compact />
        <StaticRow title="没有修改任何安装。" status="muted" compact />
        {showTechnical ? null : <>
          <StaticRow title="使用这个依赖的插件" meta="反向引用" compact />
          {dependencyRows(visibleDependents, dependentLimit, true)}
        </>}
        <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={blockedRemovalViewport.offset} limit={blockedRemovalViewport.limit} />
        {showTechnical ? <IssueTechnicalDetails details={[{
          code: 'dependencyStillRequired',
          message: '已安装插件仍在使用这个依赖；请先处理依赖者。',
        }]} compact={policy.mode === 'compact'} /> : null}
      </Box>;
    } else {
      breadcrumb = `${plugin.displayName} / 依赖关系`;
      context = '上下游';
      title = hasInstalledPlacement(plugin) ? '依赖与当前可用关系' : '安装所需插件';
      description = 'A → B 表示 A 需要 B；实线已验证，虚线未验证。';
      renderDependencyGraph(plugin.pluginId, false);
    }
  } else if (route.name === 'pluginDependencyNode' && route.view === 'references'
    && props.controller.getPluginDetailSubject(route.pluginId)) {
    const root = props.controller.getPluginDetailSubject(route.pluginId)!;
    const node = props.controller.getPluginDetailSubject(route.nodePluginId);
    const nodeProjection = buildDependencyGraphProjection({
      overviews: props.controller.listPluginDependencyOverviews(),
      rootPluginId: route.pluginId,
      direction: route.direction,
      expandedPluginIds: route.nodePathPluginIds ?? [route.pluginId, route.nodePluginId],
      focusPluginId: route.nodePluginId,
    });
    const selectedRow = nodeProjection.rows.find((row) =>
      row.pathPluginIds.join('\0') === route.nodePathPluginIds?.join('\0'))
      ?? nodeProjection.rows.find((row) => row.pluginId === route.nodePluginId);
    const references = selectedRow?.edge?.availablePlacementReferences ?? [];
    breadcrumb = `${root.displayName} / 依赖关系 / ${node?.displayName ?? route.nodePluginId} / 引用`;
    context = '完整引用';
    title = `当前可用依赖位置 ${references.length} 个`;
    description = references.length > 0
      ? '这些位置在本次检查中已验证；其他项目未检查。'
      : '本次没有可验证的位置引用；声明关系不表示当前可用。';
    readingText = selectedRow
      ? dependencyEvidenceLines(selectedRow, node).join('\n')
      : `pluginId · ${route.nodePluginId}\n目录版本 · ${node?.catalogVersion ?? '未确认'}\nrelationship · unknown\n连续路径 · 未验证`;
    content = <Box flexDirection="column">
      {readingPage(readingText, size.columns - 2, pageActionBudget(2))}
    </Box>;
    help = '←→/PgUp/PgDn 翻页 · y 复制全文 · Esc 返回';
  } else if ((route.name === 'installTargets' || route.name === 'installPlacement') && plugin) {
    breadcrumb = `${plugin.displayName} / 添加插件`;
    title = '选择使用范围';
    context = undefined;
    description = '插件会使用本机已选择的 Agent。';
    const configured = Boolean(agentSettings?.preferences.targets.length);
    actions = (snapshot.projectRoot ? ['user', 'project'] as const : ['user'] as const).map((selectedScope) => ({
      label: selectedScope === 'user' ? '■ 所有项目' : `■ 当前项目 · ${path.basename(snapshot.projectRoot ?? '')}`,
      description: selectedScope === 'user' ? '在你的每个项目中都能使用' : '记录到当前项目，与团队共享',
      disabled: configured ? undefined : '请先选择 Agent',
      run: () => beginScopedTask({ kind: 'recovery', command: 'install', scope: selectedScope,
        selectors: [plugin.pluginId] }),
    }));
    if (!configured) actions.push({ label: '打开 Agent 管理', run: () => openAgentManagement() });
    content = <Box flexDirection="column">
      <SemanticRows actions={actions} focus={focus} kind="choice" compact />
      <Text color={tuiTheme.roles.focus} wrap="wrap">将安装到  {agentSettings?.preferences.targets
        .map((target) => `◆ ${agentLabel(target)}`).join('  ') || '请先选择 Agent'}</Text>
    </Box>;
    help = '↑↓ 移动 · Enter 选择 · Esc 返回';
  } else if (route.name === 'uninstallTargets' && plugin) {
    breadcrumb = `${plugin.displayName} / 卸载`;
    context = '实际安装位置';
    title = '选择要卸载的位置';
    description = '只处理本页列出的实际安装位置。插件设置默认保留。';
    const targets = props.controller.listPluginWriteBatchTargets('uninstall', [plugin.pluginId]);
    const keyFor = (target: PluginWriteBatchTarget): string =>
      [target.pluginId, target.platform, target.scope].join('\0');
    const selected = targets.filter((target) => uninstallTargetKeys.includes(keyFor(target)));
    const blocked = selected.filter((target) =>
      props.controller.getBlockingDependents(target.pluginId, target.platform, target.scope).length > 0);
    const targetActions: ActionItem[] = targets.map((target) => ({
      label: `${platformLabel(target.platform)} · ${scopeLabel(target.scope)}`,
      selected: uninstallTargetKeys.includes(keyFor(target)),
      description: props.controller.getBlockingDependents(target.pluginId, target.platform, target.scope).length > 0
        ? '仍有已确认的依赖者使用这个位置'
        : '实际安装位置；配置保持不变',
      status: props.controller.getBlockingDependents(target.pluginId, target.platform, target.scope).length > 0
        ? 'warning' : undefined,
      run: () => setUninstallTargetKeys((current) => current.includes(keyFor(target))
        ? current.filter((key) => key !== keyFor(target))
        : [...current, keyFor(target)]),
    }));
    actions = [
      ...targetActions,
      {
        actionId: 'uninstall-all-targets',
        label: '全部已安装位置',
        selected: selected.length === targets.length,
        run: () => setUninstallTargetKeys(
          selected.length === targets.length ? [] : targets.map(keyFor),
        ),
      },
      {
        label: '继续到卸载确认',
        description: selected.length > 0 ? `${selected.length} 个精确目标；保留插件设置` : undefined,
        disabled: selected.length === 0 ? '请至少选择一个位置'
          : blocked.length > 0 ? '所选位置仍有依赖者' : undefined,
        status: 'error',
        run: () => {
          if (selected.length === 1) {
            const target = selected[0]!;
            beginPluginRemoval(plugin, target.platform, target.scope);
            return;
          }
          beginReview({
            kind: 'pluginWriteBatch',
            action: 'uninstall',
            selection: { kind: 'targets', targets: selected },
            platform: new Set(selected.map((target) => target.platform)).size > 1
              ? 'both' : selected[0]!.platform,
            scope: selected[0]!.scope,
          });
        },
      },
      { role: 'navigation' as const, label: '返回插件详情', run: back },
    ];
    content = <Box flexDirection="column">
      <SemanticRows actions={actions} focus={focus} kind="toggle" compact={policy.mode === 'compact'} limit={targetActions.length + 1} />
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={targetActions.length + 1} />
    </Box>;
    help = '↑↓ 移动 · Enter 选择/继续 · Esc 返回';
  } else if (route.name === 'dependencyPlacement' && plugin) {
    const draft = snapshot.installPlacementDraft?.pluginId === plugin.pluginId
      ? snapshot.installPlacementDraft : undefined;
    const rootScopeSummary = draft?.exactRootTargets ? '按平台设置'
      : draft ? scopeLabel(draft.rootScope) : '未就绪';
    const exactRootRows = draft?.exactRootTargets?.map((target) => <StaticRow
      key={target.platform} title={`${platformLabel(target.platform)} · ${scopeLabel(target.scope)}`} compact />);
    breadcrumb = `${plugin.displayName} / 添加 / 依赖位置`;
    context = '依赖位置';
    title = '选择每个平台的依赖位置';
    description = '每个直接或间接依赖都可独立设置。所有项目位置更宽，会影响其他项目和你的用户环境。';
    const dependencyActions: ActionItem[] = (draft?.targets ?? []).map((target) => ({
      label: `${target.displayName} · ${platformLabel(target.platform)}`,
      description: `${target.relation === 'direct' ? '直接依赖' : '间接依赖'} · ${target.explanation}`,
      meta: `${scopeLabel(target.scope)}${target.assignmentSource === 'consumerPromotion' ? ' · 因依赖自动调整' : ''}`,
      selected: true,
      disabled: target.locked ? '位置由平台或上游约束固定' : undefined,
      run: () => go({
        name: 'dependencyPlacementEditor',
        pluginId: plugin.pluginId,
        dependencyPluginId: target.pluginId,
        platform: target.platform,
      }),
    }));
    actions = [
      ...dependencyActions,
      {
        label: '继续到确认',
        description: draft?.canContinue ? '使用这些最终位置显示操作汇总' : undefined,
        disabled: !draft?.canContinue ? draft?.error?.message ?? '依赖位置尚未就绪' : undefined,
        run: () => beginReview(props.controller.installPlacementIntent()),
      },
      {
        label: '恢复推荐位置',
        description: '恢复依赖自动安排的建议位置',
        run: () => props.controller.resetDependencyScopes(),
      },
      { role: 'navigation' as const, label: '返回目标平台', run: back },
    ];
    const placementViewport = actionViewport(
      actions,
      policy.mode === 'compact',
      focus,
      scrollOffset,
      pageActionBudget(dependencyPlacementStaticRows),
    );
    const userCount = draft?.targets.filter((target) => target.scope === 'user').length ?? 0;
    const defaultCount = draft?.targets.filter((target) =>
      target.assignmentSource === 'default').length ?? 0;
    const reusedCount = draft?.targets.filter((target) =>
      target.assignmentSource === 'existingWiderTarget').length ?? 0;
    const promotedCount = draft?.targets.filter((target) =>
      target.assignmentSource === 'consumerPromotion').length ?? 0;
    const reasonSummary = [
      ...(defaultCount > 0 ? [`默认当前项目 ${defaultCount} 项`] : []),
      ...(reusedCount > 0 ? [`复用健康的所有项目安装 ${reusedCount} 项`] : []),
      ...(promotedCount > 0 ? [`因依赖自动调整 ${promotedCount} 项`] : []),
    ].join('；');
    content = <Box flexDirection="column">
      {policy.mode === 'compact'
        ? <>
            <StaticRow title={`根插件 · ${plugin.displayName}`} meta={rootScopeSummary} compact />
            {exactRootRows}
            <StaticRow title={`位置原因 · ${reasonSummary || '由平台或上游约束固定'}`} status={userCount > 0 ? 'warning' : 'info'} compact />
            <StaticRow title="范围提示 · 所有项目位置会影响其他项目和用户环境" status={userCount > 0 ? 'warning' : 'muted'} compact />
          </>
        : <>
            <SectionCard title="根插件位置">
              <StaticRow title={plugin.displayName} meta={rootScopeSummary} compact />
              {exactRootRows}
            </SectionCard>
            <Callout
              status={userCount > 0 ? 'warning' : 'info'}
              title={userCount > 0 ? `${userCount} 个依赖平台目标使用所有项目位置` : '位置计算原因'}
              description={`${reasonSummary || '依赖位置由平台或上游约束固定'}${userCount > 0 ? '；所有项目位置对其他项目也可见，并会改变你的用户环境' : ''}。`}
            />
          </>}
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={placementViewport.offset} limit={placementViewport.limit} />
    </Box>;
    help = '↑↓ 移动 · Enter 打开/继续 · Esc 返回';
  } else if (route.name === 'dependencyPlacementEditor' && plugin) {
    const target = snapshot.installPlacementDraft?.targets.find((entry) =>
      entry.pluginId === route.dependencyPluginId && entry.platform === route.platform);
    breadcrumb = `${plugin.displayName} / 依赖位置 / ${target?.displayName ?? route.dependencyPluginId}`;
    context = platformLabel(route.platform);
    title = `设置 ${target?.displayName ?? route.dependencyPluginId} 的位置`;
    description = target?.explanation ?? '依赖位置已变化。请返回重新检查。';
    actions = (['project', 'user'] as const).map((candidateScope): ActionItem => {
      const unavailable = !target?.allowedScopes.includes(candidateScope);
      return {
        label: scopeLabel(candidateScope),
        selected: target?.scope === candidateScope,
        description: candidateScope === 'user'
          ? '更宽：对其他项目可见，并会改变你的用户环境'
          : '仅供当前项目使用；适合随项目共享',
        disabled: unavailable ? '这个依赖或上游约束不允许此位置' : undefined,
        run: async () => {
          await props.controller.setDependencyScope(
            route.dependencyPluginId,
            route.platform,
            candidateScope,
          );
          back();
        },
      };
    });
    content = <Box flexDirection="column">
      {target?.assignmentSource === 'consumerPromotion'
        ? <Callout status="warning" title="依赖需要更大使用范围" description={`上游依赖需要至少使用${scopeLabel(target.minimumScope)}。`} />
        : null}
      <SemanticRows actions={actions} focus={focus} kind="choice" compact={policy.mode === 'compact'} />
    </Box>;
    help = '↑↓ 移动 · Enter 选择 · Esc 返回';
  } else if (route.name === 'pluginWriteTask' && plugin) {
    const retainedTargetKeys = route.targetKeys ? new Set(route.targetKeys) : undefined;
    const allTaskCandidates = props.controller.listPluginWriteTaskCandidates(route.goal);
    const currentTargetKeys = new Set(allTaskCandidates.map(pluginWriteTaskTargetKey));
    const missingTargetKeys = route.targetKeys?.filter((targetKey) => !currentTargetKeys.has(targetKey)) ?? [];
    const recommendedPluginIds = route.recommendedPluginIds
      ? new Set(route.recommendedPluginIds) : undefined;
    const addedTargetKeys = retainedTargetKeys && recommendedPluginIds
      ? allTaskCandidates.filter((candidate) =>
        recommendedPluginIds.has(candidate.target.pluginId)
        && !retainedTargetKeys.has(pluginWriteTaskTargetKey(candidate)))
        .map(pluginWriteTaskTargetKey)
      : [];
    const targetSetChanged = missingTargetKeys.length > 0 || addedTargetKeys.length > 0;
    const candidates: PluginWriteTaskCandidate[] = allTaskCandidates
      .filter((candidate) => retainedTargetKeys
        ? retainedTargetKeys.has(pluginWriteTaskTargetKey(candidate))
        : candidate.target.pluginId === route.pluginId);
    const executable = candidates.filter((candidate) => candidate.eligible);
    const blockedCandidates = candidates.filter((candidate) => !candidate.eligible);
    const taskPluginIds = [...new Set(candidates.map((candidate) => candidate.target.pluginId))];
    const currentVersionEvidence = Object.assign({}, ...taskPluginIds.map((pluginId) => {
      const candidatePlugin = props.controller.getPluginOverview(pluginId);
      return candidatePlugin ? pluginWriteTaskVersionEvidence(
        candidatePlugin,
        candidates.filter((candidate) => candidate.target.pluginId === pluginId),
      ) : {};
    }));
    const versionEvidenceChanged = route.goal === 'update' && route.versionEvidence !== undefined
      && (Object.entries(currentVersionEvidence).some(([key, version]) => route.versionEvidence?.[key] !== version)
        || Object.keys(route.versionEvidence).some((key) => currentVersionEvidence[key] === undefined));
    const activationSources = [...new Set(blockedCandidates
      .filter((candidate) => candidate.blockReason === 'catalogActivationRequired')
      .map((candidate) => candidate.sourceId))];
    const taskIssues = new Map(props.controller.listUserIssues().map((issue) => [issue.issueId, issue]));
    const recoveryActions = [...new Map(blockedCandidates.flatMap((candidate): Array<[string, ActionItem]> => {
      if (candidate.blockReason === 'catalogActivationRequired') return [];
      const target = candidate.target;
      const targetLabel = `${candidate.displayName} · ${platformLabel(target.platform)} · ${scopeLabel(target.scope)}`;
      const linkedIssue = candidate.issueIds.map((issueId) => taskIssues.get(issueId)).find(Boolean);
      const sourceIssue = linkedIssue && (linkedIssue.group === 'sourceRemoved'
        || linkedIssue.group === 'sourceUnavailable')
        ? linkedIssue
        : [...taskIssues.values()].find((entry) =>
            (entry.category === 'sourceUnavailable' || entry.category === 'sourceMissing'
              || entry.category === 'sourceIdentityChanged')
            && (entry.sourceId === candidate.sourceId || entry.pluginId === target.pluginId));
      const issue = linkedIssue ?? sourceIssue;
      const candidatePlugin = props.controller.getPluginOverview(target.pluginId);
      const configField = issue?.requiredFields?.[0];
      if (issue?.group === 'config' || configField) {
        const fieldKey = configField?.key;
        return [[`config:${target.pluginId}:${issue?.configLayer?.profile ?? target.platform}:${fieldKey ?? ''}`, {
          label: fieldKey ? `完成设置：${configField?.title ?? fieldKey}` : `检查 ${candidate.displayName} 的设置`,
          description: `${targetLabel}；保存后返回任务重新读取当前证据`,
          status: 'warning',
          run: () => {
            if (issue) openIssueConfig(issue, target.pluginId);
            else beginConfigFlow(target.pluginId);
          },
        }]];
      }
      if (candidate.blockReason === 'restoreVersionChanged') {
        const updateCandidates = props.controller.listPluginWriteTaskCandidates('update')
          .filter((entry) => pluginWriteTaskTargetKey(entry) === pluginWriteTaskTargetKey(candidate));
        const updatePlugin = props.controller.getPluginOverview(target.pluginId);
        if (updateCandidates.length > 0 && updatePlugin) {
          return [[`update:${pluginWriteTaskTargetKey(candidate)}`, {
            label: `更新并恢复 ${targetLabel}`,
            description: '改用当前候选版本建立新任务；显示操作汇总前仍会重新检查状态',
            status: 'info',
            run: () => props.controller.beginNestedPluginWriteTask({
              name: 'pluginWriteTask',
              pluginId: target.pluginId,
              goal: 'update',
              targetKeys: updateCandidates.map(pluginWriteTaskTargetKey),
              ...(route.batchOrigin ? { batchOrigin: route.batchOrigin } : {}),
              versionEvidence: pluginWriteTaskVersionEvidence(updatePlugin, updateCandidates),
            }),
          }]];
        }
      }
      if (sourceIssue || candidatePlugin?.sourceUnavailable) {
        const sourceId = sourceIssue?.sourceId ?? candidate.sourceId;
        const sourceNeedsIssue = sourceIssue?.category === 'sourceMissing'
          || sourceIssue?.category === 'sourceIdentityChanged'
          || sourceIssue?.group === 'sourceRemoved';
        if (sourceNeedsIssue && sourceIssue) {
          return [[`source-issue:${sourceIssue.issueId}`, {
            label: sourceIssue.category === 'sourceMissing'
              ? `重新添加来源 ${sourceId}` : `核对来源身份 ${sourceId}`,
            description: `${targetLabel}；先查看来源问题的安全恢复选择`,
            status: 'warning',
            run: () => go({ name: 'issueDetail', issueId: sourceIssue.issueId }),
          }]];
        }
        return [[`source:${sourceId}`, {
          label: `核对来源 ${sourceId}`,
          description: `${targetLabel}；修复或重新检查后返回任务`,
          status: 'warning',
          run: () => go({ name: 'sourceDetail', sourceId }),
        }]];
      }
      if (candidate.blockReason === 'restoreVersionUnverified'
        || candidate.blockReason === 'updateEvidenceIncomplete') {
        return [
          [`reload:${pluginWriteTaskTargetKey(candidate)}`, {
            label: `重新检查 ${targetLabel}`,
            description: '重新读取安装、版本、来源和受管内容证据',
            run: async () => {
              await props.controller.load();
              setFocus(0);
              setScrollOffset(0);
            },
          }],
          [`diagnostic:${pluginWriteTaskTargetKey(candidate)}`, {
            label: `查看 ${targetLabel} 的诊断`,
            description: '版本仍无法确认时查看组件状态和安全恢复方向',
            run: () => go({ name: 'pluginTechnical', pluginId: target.pluginId }),
          }],
        ];
      }
      if (issue) {
        return [[`issue:${issue.issueId}`, {
          label: `处理问题：${issue.title}`,
          description: `${targetLabel}；只提供该问题允许的恢复动作`,
          status: 'warning',
          run: () => go({ name: 'issueDetail', issueId: issue.issueId }),
        }]];
      }
      if (candidate.blockReason === 'targetUnavailable'
        || candidate.blockReason === 'manualRecoveryRequired'
        || candidate.blockReason === 'taskActionConflict') {
        return [[`maintenance:${pluginWriteTaskTargetKey(candidate)}`, {
          label: `维护 ${targetLabel}`,
          description: '检查这个精确平台位置可用的安全维护动作',
          status: 'warning',
          run: () => go({ name: 'platform', pluginId: target.pluginId, platform: target.platform }),
        }]];
      }
      return [[`diagnostic:${target.pluginId}`, {
        label: `查看 ${candidate.displayName} 的诊断`,
        description: `${pluginWriteTaskBlockLabel(candidate.blockReason)}；当前没有可安全自动执行的动作`,
        run: () => go({ name: 'pluginTechnical', pluginId: target.pluginId }),
      }]];
    })).values()];
    const taskLabel = pluginWriteTaskLabel(route.goal);
    const mixedScopes = new Set(candidates.map((candidate) => candidate.target.scope)).size > 1;
    const startTaskReview = (executionPolicy: 'all' | 'executableSubset', selectedScope?: Scope): void => {
      if (targetSetChanged) {
        setActionError('本次安装位置已变化。请返回调整后重新开始。');
        return;
      }
      if (selectedScope) {
        beginReview({ kind: 'pluginWriteTask', goal: route.goal,
          targets: candidates.filter((candidate) => candidate.target.scope === selectedScope)
            .map((candidate) => candidate.target), executionPolicy },
        props.controller.pluginWriteTaskReturnRoute(route));
        return;
      }
      const intent: Extract<OperationIntent, { kind: 'pluginWriteTask' }> = {
        kind: 'pluginWriteTask',
        goal: route.goal,
        targets: candidates.map((candidate) => candidate.target),
        executionPolicy,
      };
      beginReview(intent, props.controller.pluginWriteTaskReturnRoute(route));
    };
    breadcrumb = taskPluginIds.length > 1
      ? `我的插件 / ${taskLabel} ${taskPluginIds.length} 个插件`
      : `我的插件 / ${plugin.displayName} / ${taskLabel}`;
    context = '只读准备';
    title = taskPluginIds.length > 1
      ? `${taskLabel} ${taskPluginIds.length} 个插件`
      : `${taskLabel} ${plugin.displayName}`;
    description = route.goal === 'update'
      ? '只使用已验证的插件版本和精确安装位置。来源目录不会在准备时自动启用。'
      : '根据当前问题选择最小恢复方法，不自动改版本、位置或来源。';
    help = candidates.length > (policy.mode === 'compact' ? 3 : 6)
      ? 'PgUp/PgDn 查看全部位置 · ↑↓ 移动 · Enter 选择 · Esc 返回'
      : '↑↓ 移动 · Enter 选择 · Esc 返回';
    actions = [
      ...(!targetSetChanged && !versionEvidenceChanged && mixedScopes
        ? (['user', 'project'] as const).filter((selectedScope) => executable.some((candidate) =>
          candidate.target.scope === selectedScope)).map((selectedScope) => ({
          label: `先处理${scopeLabel(selectedScope)} ${executable.filter((candidate) => candidate.target.scope === selectedScope).length} 个位置`,
          description: `完整请求 ${candidates.length} 个位置；另一范围留待重新准备和确认`,
          status: 'warning' as const,
          run: () => startTaskReview(blockedCandidates.length > 0 ? 'executableSubset' : 'all', selectedScope),
        })) : []),
      ...(!mixedScopes && !targetSetChanged && !versionEvidenceChanged
        && blockedCandidates.length === 0 && executable.length > 0 ? [{
        label: `确认${taskLabel} ${executable.length} 个位置`,
        description: '进入统一影响确认；执行前再次检查当前证据',
        status: 'success' as const,
        run: () => startTaskReview('all'),
      }] : []),
      ...(!mixedScopes && !targetSetChanged && !versionEvidenceChanged
        && blockedCandidates.length > 0 && executable.length > 0 ? [{
        label: `先处理可执行的 ${executable.length} 个位置`,
        description: `${blockedCandidates.length} 个受阻位置保留，不会无声跳过`,
        status: 'warning' as const,
        run: () => startTaskReview('executableSubset'),
      }] : []),
      ...activationSources.map((sourceId) => ({
        label: `先更新来源目录 ${sourceId}`,
        description: '先单独确认目录变更；启用完成后重新准备插件更新',
        status: 'info' as const,
        run: () => beginReview({ kind: 'catalogGeneration', action: 'update', sourceId }),
      })),
      ...recoveryActions,
      ...(versionEvidenceChanged ? [{
        label: '使用当前版本重新准备',
        description: '来源启用后的插件版本与先前候选不同；先明确采用当前版本',
        status: 'warning' as const,
        run: () => {
          props.controller.replace({ ...route, versionEvidence: currentVersionEvidence });
          setFocus(0);
          setScrollOffset(0);
        },
      }] : []),
      { role: 'navigation' as const, label: route.recommendedPluginIds ? '返回调整选择' : '返回插件详情', run: back },
    ];
    const taskTargetLimit = policy.mode === 'compact' ? 3 : 6;
    readingText = candidates.map((candidate) => {
      const target = candidate.target;
      const version = target.expectedUpdate
        ? `${target.expectedUpdate.installedVersion} → ${target.expectedUpdate.activeVersion}`
        : '保持当前版本';
      return `${candidate.displayName} · ${candidate.sourceId} · ${platformLabel(target.platform)} · ${scopeLabel(target.scope)} · ${candidate.eligible
        ? pluginWriteTaskMethodLabel(candidate.recommendedMethod)
        : pluginWriteTaskBlockLabel(candidate.blockReason)} · ${version}`;
    }).join('\n');
    if (candidates.length > taskTargetLimit) {
      referenceDetailPagination = { total: candidates.length, pageRows: taskTargetLimit };
    }
    const taskPage = pagedItems(candidates.length, taskTargetLimit);
    const visibleTaskCandidates = candidates.slice(taskPage.offset, taskPage.offset + taskTargetLimit);
    const targetRows = visibleTaskCandidates.map((candidate) => {
      const target = candidate.target;
      const version = target.expectedUpdate
        ? `${target.expectedUpdate.installedVersion} → ${target.expectedUpdate.activeVersion}`
        : '保持当前版本';
      return <StaticRow
        key={`${target.pluginId}:${target.platform}:${target.scope}`}
        title={`${taskPluginIds.length > 1 ? `${candidate.displayName} · ${candidate.sourceId} · ` : ''}${platformLabel(target.platform)} · ${scopeLabel(target.scope)}${!candidate.eligible && policy.mode === 'compact'
          ? ` · ${pluginWriteTaskBlockLabel(candidate.blockReason)}` : ''}`}
        description={candidate.eligible
          ? pluginWriteTaskMethodLabel(candidate.recommendedMethod)
          : pluginWriteTaskBlockLabel(candidate.blockReason)}
        meta={candidate.eligible ? version : '需要决定'}
        status={candidate.eligible ? 'success' : 'warning'}
        compact={policy.mode === 'compact'}
      />;
    });
    const taskViewport = actionViewport(actions, policy.mode === 'compact', focus, scrollOffset,
      pageActionBudget(Math.min(candidates.length, policy.mode === 'compact' ? 3 : 6) + 3));
    content = <Box flexDirection="column">
      <SectionCard title="处理范围" meta={`${executable.length} 个可执行 · ${blockedCandidates.length} 个需决定`} compact={policy.mode === 'compact'}>
        {targetRows.length > 0 ? targetRows
          : <StaticRow title="当前没有可执行目标" status="muted" compact />}
        {taskPage.pageCount > 1
          ? <Pager page={taskPage.page} pageCount={taskPage.pageCount} columns={size.columns - 6} /> : null}
      </SectionCard>
      {blockedCandidates.length > 0 ? <Callout status="warning" title={`${blockedCandidates.length} 个位置需要先处理或决定`} description={executable.length > 0
        ? '可以先处理可执行项，或进入下方对应入口处理受阻位置。'
        : '请进入下方对应入口处理；返回后会重新读取当前证据。'} compact={policy.mode === 'compact'} /> : null}
      {missingTargetKeys.length > 0 ? <Callout status="warning"
        title={`${missingTargetKeys.length} 个本次安装位置已失效或无需处理`}
        description="不会把这些位置当作已完成，也不会自动缩小本次范围。请返回调整选择后重新开始。"
        compact={policy.mode === 'compact'} /> : null}
      {addedTargetKeys.length > 0 ? <Callout status="warning"
        title={`${addedTargetKeys.length} 个新位置需要重新确认`}
        description="不会把刷新后新增的位置自动加入本次操作。请返回调整选择后重新开始。"
        compact={policy.mode === 'compact'} /> : null}
      {versionEvidenceChanged ? <Callout status="warning" title="插件目标版本已变化" description="不会沿用来源启用前的版本证据，也不会自动执行新版本。" compact={policy.mode === 'compact'} /> : null}
      <SemanticRows actions={actions} focus={focus} kind="action" compact offset={taskViewport.offset} limit={taskViewport.limit} />
    </Box>;
  } else if (route.name === 'pluginDetail' && detailSubject && !plugin) {
    breadcrumb = `插件 / ${detailSubject.displayName}`;
    title = '';
    description = undefined;
    context = '插件详情';
    const issues = props.controller.listUserIssues().filter((entry) =>
      issueMatchesTarget(entry, detailSubject.pluginId));
    actions = [
      ...(issues.length > 0 ? [{ actionId: 'exceptional', label: '查看处理建议',
        status: 'warning' as const,
        run: () => go(issues.length === 1
          ? { name: 'issueDetail', issueId: issues[0]!.issueId } : { name: 'issueList' }) }] : []),
      ...(detailSubject.savedConfigScopes.length > 0 ? [{ actionId: 'settings',
        label: '查看已保存设置', run: () => props.controller.beginSavedConfigRecovery(detailSubject.pluginId) }] : []),
      ...(detailSubject.relations.hasKnownRelations ? [{ actionId: 'dependencies',
        label: '依赖关系', run: () => go({ name: 'pluginDependencies', pluginId: detailSubject.pluginId }) }] : []),
      ...(props.controller.getSourceOverview(detailSubject.sourceId).source ? [{ actionId: 'source',
        label: '查看插件来源', run: () => go({ name: 'sourceDetail', sourceId: detailSubject.sourceId }) }] : []),
    ];
    content = detailCardContent(detailSubject);
  } else if (route.name === 'pluginDetail' && plugin && detailSubject) {
    breadcrumb = `插件 / ${plugin.displayName}`;
    context = `${plugin.sourceLabel}${plugin.version ? ` · ${plugin.version}` : ''}`;
    title = plugin.displayName;
    description = '';
    const updateTaskCandidates: PluginWriteTaskCandidate[] = plugin.configOnly || plugin.retirementCandidate ? []
      : props.controller.listPluginWriteTaskCandidates('update')
        .filter((candidate) => candidate.target.pluginId === plugin.pluginId);
    const restoreTaskCandidates: PluginWriteTaskCandidate[] = plugin.configOnly || plugin.retirementCandidate ? []
      : props.controller.listPluginWriteTaskCandidates('restore')
        .filter((candidate) => candidate.target.pluginId === plugin.pluginId);
    const updateAction: ActionItem | undefined = updateTaskCandidates.length > 0 ? {
        label: updateTaskCandidates.length === 1 && updateTaskCandidates[0]?.target.expectedUpdate
          ? `更新到 ${updateTaskCandidates[0].target.expectedUpdate.activeVersion}`
          : updateTaskCandidates.some((candidate) => candidate.target.expectedUpdate)
            ? `更新 ${plugin.displayName}` : '准备插件更新',
        description: updateTaskCandidates.some((candidate) => candidate.blockReason === 'catalogActivationRequired')
          ? '需要先单独确认来源目录变更' : '使用精确版本和现有安装位置',
        status: 'info',
        run: () => go({
          name: 'pluginWriteTask', pluginId: plugin.pluginId, goal: 'update',
          targetKeys: updateTaskCandidates.map(pluginWriteTaskTargetKey),
          versionEvidence: pluginWriteTaskVersionEvidence(plugin, updateTaskCandidates),
        }),
      } : undefined;
    const executableRestoreCandidates = restoreTaskCandidates.filter((candidate) => candidate.eligible);
    const restoreAction: ActionItem | undefined = executableRestoreCandidates.length > 0 ? {
        label: '恢复正常',
        description: `${restoreTaskCandidates.length} 个现有位置需要检查`,
        status: 'warning',
        run: () => go({
          name: 'pluginWriteTask', pluginId: plugin.pluginId, goal: 'restore',
          targetKeys: restoreTaskCandidates.map(pluginWriteTaskTargetKey),
        }),
      } : undefined;
    const settingsAction: ActionItem | undefined = plugin.configFieldCount > 0
      || plugin.savedConfigScopes.length > 0 ? {
          label: plugin.configOnly ? '查看已保存设置' : '插件设置',
          description: plugin.configOnly
            ? '检查已保存设置，并可重置记录中的设置层'
            : '查看当前实际生效的配置和值来源',
          meta: plugin.configFieldCount > 0 ? `${plugin.configFieldCount} 项配置` : undefined,
          run: () => {
            if (plugin.configOnly) props.controller.beginSavedConfigRecovery(plugin.pluginId);
            else beginConfigFlow(plugin.pluginId);
            setFocus(0);
            setScrollOffset(0);
          },
        } : undefined;
    const issuesForPlugin = props.controller.listUserIssues().filter((candidate) =>
      issueMatchesTarget(candidate, plugin.pluginId));
    const configIssue = issuesForPlugin.find((candidate) => candidate.group === 'config');
    const exceptionalAction: ActionItem | undefined = configIssue ? {
        label: '查看处理建议',
        description: '当前插件设置问题需要先完成或修正设置',
        status: 'warning',
        run: () => go({ name: 'issueDetail', issueId: configIssue.issueId }),
      } : plugin.retirementCandidate ? undefined : plugin.aggregateStatus === 'unavailable'
      ? plugin.capabilityUnsupported && !plugin.sourceUnavailable ? {
          label: '需要升级 AW CLI',
          description: '查看缺少的功能和安全恢复方向',
          status: 'info',
          run: () => go({ name: 'pluginTechnical', pluginId: plugin.pluginId }),
        } : {
          label: '恢复插件来源',
          description: '来源恢复后再重新检查插件状态',
          status: 'warning',
          run: () => go({ name: 'sourceDetail', sourceId: plugin.sourceId }),
        }
      : plugin.aggregateStatus === 'needsAttention' && !restoreAction
        && (!updateAction || issuesForPlugin.length > 0) ? {
          label: '查看处理建议',
          description: '当前问题需要先确认原因或处理方式',
          status: 'warning',
          run: () => issuesForPlugin.length === 1
            ? go({ name: 'issueDetail', issueId: issuesForPlugin[0]!.issueId })
            : issuesForPlugin.length > 1
              ? go({ name: 'issueList' })
              : go({ name: 'pluginTechnical', pluginId: plugin.pluginId }),
        } : undefined;
    const hasPortablePlacement = detailSubject.placements.some((placement) => placement.agent
      && placement.agent !== 'codex' && placement.agent !== 'claude' && placement.actual);
    const installed = hasInstalledPlacement(plugin) || hasPortablePlacement;
    const hasInstallableTarget = props.controller.pluginHasInstallableTarget(plugin.pluginId);
    const hasInstallationOption = hasInstallableTarget || plugin.portableSkills;
    const beginInstall = (): void => {
      const initialScope = (['user', 'project'] as const).find((candidateScope) =>
        props.controller.listInstallTargets(plugin.pluginId, candidateScope)
          .some((entry) => entry.compatible)) ?? scope;
      const compatible = props.controller.listInstallTargets(plugin.pluginId, initialScope)
        .some((entry) => entry.compatible);
      setScope(initialScope);
      setSelectedTargets([]);
      setInstallPlatformScopes({});
      props.controller.beginInstallFlow(plugin.pluginId, initialScope);
      go(compatible || plugin.portableSkills
        ? { name: 'installTargets', pluginId: plugin.pluginId }
        : { name: 'installTargets', pluginId: plugin.pluginId, view: 'blocked' });
    };
    const installAction: ActionItem | undefined = !plugin.catalogEntryMissing ? {
      actionId: 'install',
      label: installed ? '添加到其他位置…' : '添加插件…',
      description: plugin.sourceUnavailable
        ? '插件来源不可用'
        : plugin.capabilityUnsupported
          ? '当前 AW CLI 不支持这个插件'
          : !hasInstallationOption
            ? '当前工具和插件没有可用的安装方式'
          : '选择工具和使用范围',
      ...(!agentSettings?.preferences.targets.length || plugin.sourceUnavailable || plugin.capabilityUnsupported || !hasInstallationOption
        ? { disabled: !agentSettings?.preferences.targets.length ? '请先选择 Agent' : plugin.sourceUnavailable ? '插件来源不可用'
          : plugin.capabilityUnsupported ? '需要升级 AW CLI' : '没有可用的安装方式' }
        : { run: beginInstall }),
    } : undefined;
    const contentOverview = props.controller.getPluginContentOverview(plugin.pluginId);
    const contentAction: ActionItem | undefined = !plugin.catalogEntryMissing
      && detailSubject.definitionAvailable ? {
      actionId: 'content',
      label: '内容详情',
      description: contentOverview
        ? `${contentOverview.items.length} 项当前目录内容`
        : '打开时读取当前目录版本的内容',
      run: () => go({ name: 'pluginContent', pluginId: plugin.pluginId }),
    } : undefined;
    const dependencyOverviewForDetail = dependencyOverview(plugin);
    const dependencyAction: ActionItem | undefined = !plugin.catalogEntryMissing
      && detailSubject.relations.hasKnownRelations ? {
          actionId: 'dependencies',
          label: '依赖关系',
          description: dependencyOverviewForDetail
            && (dependencyOverviewForDetail.dependencies.length > 0
              || dependencyOverviewForDetail.dependents.length > 0
              || dependencyOverviewForDetail.blockers.length > 0)
            ? '在同一关系图中查看使用者和所需插件'
            : '当前没有已声明的所需插件或使用者',
          run: () => go({ name: 'pluginDependencies', pluginId: plugin.pluginId }),
        } : undefined;
    const uninstallAction: ActionItem | undefined = installed && !plugin.retirementCandidate ? {
      actionId: 'uninstall',
      label: '卸载',
      description: plugin.installedPlacements.length === 1
        ? '打开现有安装位置并确认卸载范围'
        : '选择一个现有平台和实际安装位置',
      status: 'error',
      run: () => {
        if (hasPortablePlacement) {
          const scopes = (['user', 'project'] as const).filter((candidate) =>
            detailSubject.placements.some((placement) => placement.scope === candidate && placement.actual)
            || detailSubject.declarations[candidate].state === 'declared');
          if (scopes.length === 1) beginScopedTask({ kind: 'recovery', command: 'uninstall',
            scope: scopes[0]!, selectors: [plugin.pluginId] });
          else setScopedFlow({ stage: 'recoveryScope', scope, selector: plugin.pluginId,
            command: 'uninstall', scopes: [...scopes], focus: 0 });
          return;
        }
        const targets = props.controller.listPluginWriteBatchTargets('uninstall', [plugin.pluginId]);
        if (targets.length === 1) {
          const target = targets[0]!;
          beginPluginRemoval(plugin, target.platform, target.scope);
          return;
        }
        setUninstallTargetKeys(targets.map((target) => [target.pluginId, target.platform, target.scope].join('\0')));
        go({ name: 'uninstallTargets', pluginId: plugin.pluginId });
      },
    } : undefined;
    const retirementScopes = plugin.retirementCandidate ? (['user', 'project'] as const).filter((candidate) => {
      const inventory = snapshot.scopedInventories[candidate];
      return detailSubject.declarations[candidate].state === 'declared'
        || detailSubject.placements.some((placement) => placement.scope === candidate)
        || [...(inventory?.declaredRoots ?? []), ...(inventory?.extraInstalledRoots ?? [])].some((root) => root.pluginId === plugin.pluginId)
        || props.controller.listPluginWriteBatchTargets('cleanup', [plugin.pluginId]).some((target) => target.scope === candidate);
    }) : [];
    const cleanupScopes = retirementScopes.length ? retirementScopes : plugin.savedConfigScopes;
    const beginRetirement = (deleteConfig: boolean): void => {
      if (cleanupScopes.length === 1) {
        beginScopedTask({ kind: 'retire', selector: plugin.pluginId, scope: cleanupScopes[0]!, deleteConfig });
      } else {
        setScopedFlow({ stage: 'recoveryScope', scope, selector: plugin.pluginId, command: 'retire',
          deleteConfig, scopes: cleanupScopes, focus: 0 });
      }
    };
    const cleanupAction: ActionItem | undefined = plugin.retirementCandidate ? {
      actionId: 'cleanup',
      label: plugin.configOnly ? '清理已删除插件并删除设置' : '清理已删除插件',
      description: plugin.configOnly ? '显式删除全部本机设置；确认前不会写入'
        : '预览所选范围的全部残留；默认保留设置',
      disabled: cleanupScopes.length ? undefined : '当前无法确认残留范围，请重新检查',
      status: 'error',
      run: () => beginRetirement(plugin.configOnly === true),
    } : plugin.configOnly
      || plugin.removedPluginCleanupRequired ? {
      actionId: 'cleanup',
      label: plugin.removedPluginCleanupRequired ? '清理已删除插件' : '检查并清理插件残留',
      description: plugin.removedPluginCleanupRequired
        ? '预览两个平台、用户与当前项目中的残留和保存设置，再确认实际清理范围'
        : '先核验当前来源和现场，再显示可清理内容与实际范围',
      status: 'error',
      run: () => {
        const target = props.controller.listPluginWriteBatchTargets('cleanup', [plugin.pluginId])[0];
        beginReview({
          kind: 'pluginWrite', action: 'cleanup', pluginId: plugin.pluginId,
          platform: target?.platform ?? 'codex',
          scope: target?.scope ?? plugin.savedConfigScopes[0] ?? 'user',
        });
      },
    } : undefined;
    actions = dedupeActions([
      ...(exceptionalAction ? [{ ...exceptionalAction, actionId: 'exceptional' }] : []),
      ...(restoreAction ? [{ ...restoreAction, actionId: 'restore' }] : []),
      ...(hasPortablePlacement && !plugin.retirementCandidate && !restoreAction ? [{ actionId: 'sync', label: '同步并修复…',
        run: () => beginScopedTask({ kind: 'recovery', command: 'sync',
          scope: detailSubject.placements.some((placement) => placement.scope === 'project')
            || detailSubject.declarations.project.state === 'declared' ? 'project' : 'user',
          selectors: [plugin.pluginId] }) }] : []),
      ...(updateAction ? [{ ...updateAction, actionId: 'update' }] : []),
      ...(installAction ? [installAction] : []),
      ...(!agentSettings?.preferences.targets.length ? [{ actionId: 'choose-agents', label: '打开 Agent 管理', run: () => openAgentManagement() }] : []),
      ...(!plugin.catalogEntryMissing && !plugin.sourceUnavailable ? [{ actionId: 'add-demand',
        label: '加入插件清单（暂不安装）',
        run: () => snapshot.projectRoot
          ? setScopedFlow({ stage: 'intentScope', scope, selector: plugin.pluginId, action: 'add',
            scopes: ['user', 'project'],
            focus: scope === 'project' ? 1 : 0 })
          : beginScopedTask({ kind: 'intent', action: 'add', scope: 'user',
            selector: plugin.pluginId }) }] : []),
      ...((['user', 'project'] as const).some((declaredScope) =>
        detailSubject?.declarations[declaredScope].state === 'declared')
        ? [{ actionId: 'remove-demand', label: '移出插件清单（保留安装）', run: () => {
          const scopes = (['user', 'project'] as const).filter((candidate) =>
            detailSubject!.declarations[candidate].state === 'declared');
          if (scopes.length === 1) beginScopedTask({ kind: 'intent', action: 'remove',
            scope: scopes[0]!, selector: plugin.pluginId });
          else setScopedFlow({ stage: 'intentScope', scope, selector: plugin.pluginId,
            action: 'remove', scopes: [...scopes], focus: 0 });
        } }] : []),
      ...(settingsAction ? [{ ...settingsAction, actionId: 'settings' }] : []),
      ...(agentSettings?.plugins.some((entry) => entry.pluginId === plugin.pluginId)
        ? [{ actionId: 'plugin-agents', label: 'Agent 管理',
          run: () => openAgentManagement(plugin.pluginId) }] : []),
      ...(contentAction ? [contentAction] : []),
      ...(dependencyAction ? [dependencyAction] : []),
      ...(uninstallAction ? [uninstallAction] : []),
      ...(cleanupAction ? [cleanupAction] : []),
      ...(plugin.retirementCandidate && !plugin.configOnly && plugin.savedConfigScopes.length > 0
        ? [{ actionId: 'cleanup-config', label: '清理已删除插件并删除设置', status: 'error' as const,
          run: () => beginRetirement(true) }] : []),
      {
        actionId: 'more',
        label: '更多操作',
        description: '平台维护、来源和诊断',
        run: () => go({ name: 'pluginMore', pluginId: plugin.pluginId }),
      },
    ]);
    context = '插件详情';
    title = '';
    description = undefined;
    const completion = snapshot.completionNotice?.pluginId === plugin.pluginId
      ? snapshot.completionNotice : undefined;
    const completionLines = completion
      ? wrapConsoleText(`${completion.title} · ${completion.description}`, size.columns - 2) : [];
    content = detailCardContent(detailSubject, completionLines);
  } else if (route.name === 'pluginMore' && plugin) {
    breadcrumb = `插件 / ${plugin.displayName} / 更多操作`;
    context = plugin.sourceLabel;
    title = '更多操作';
    description = '选择平台可使用同步、重新安装、移除和受限清理。';
    const detail = props.controller.getPluginDetailSubject(plugin.pluginId);
    const platforms = plugin.installedPlacements.filter((placement) => placement.state !== 'notInstalled');
    const entryFacts = platforms.map((placement) => detail?.placements
      .filter((entry) => entry.platform === placement.platform) ?? []);
    actions = [
      ...platforms
        .map((placement): ActionItem => {
          return {
            actionId: `platform:${placement.platform}`,
            label: `${platformLabel(placement.platform)} 平台维护`,
            run: () => go({ name: 'platform', pluginId: plugin.pluginId, platform: placement.platform }),
          };
        }),
      { label: '查看插件来源', run: () => go({ name: 'sourceDetail', sourceId: plugin.sourceId }) },
      { label: '诊断与技术详情', description: '查看插件身份、组件状态和安全错误代码', run: () => go({ name: 'pluginTechnical', pluginId: plugin.pluginId }) },
    ];
    const cardWidth = size.columns - 2;
    const moreViewport = rowViewport({ rowHeights: actions.map((_, index) => index < platforms.length
      ? 2 + (entryFacts[index]!.length ? entryFacts[index]!.reduce((height, fact) => height
        + entityPlacementRowHeight({ ...fact, shared: fact.sharedWithCurrentProject }, cardWidth), 0) : 1)
      : 1), focus, requestedOffset: scrollOffset, rowBudget: pageActionBudget(0) });
    content = <ContentViewport>{actions.slice(moreViewport.offset, moreViewport.offset + moreViewport.limit)
      .map((action, visibleIndex) => {
        const index = moreViewport.offset + visibleIndex;
        return index < platforms.length ? <ObjectCardFrame key={action.actionId} width={cardWidth}
          title={action.label} focused={focus === index}>
          {entryFacts[index]!.length ? entryFacts[index]!.map((fact) =>
            <EntityPlacementRow key={fact.scope} placement={{ ...fact, shared: fact.sharedWithCurrentProject }}
              width={cardWidth} />) : <Text color={tuiTheme.colors.muted}>位置状态未确认</Text>}
        </ObjectCardFrame> : <SemanticRows key={index} actions={actions} focus={focus} kind="action"
          compact offset={index} limit={1} />;
      })}</ContentViewport>;
  } else if (route.name === 'platform' && plugin) {
    const aggregatePlacement = props.controller.getPlatformPlacement(plugin.pluginId, route.platform);
    const placement = aggregatePlacement?.state === 'installed' && platformSelectedScope
      ? { ...aggregatePlacement,
        ...(aggregatePlacement.scopedPlacements?.find((entry) => entry.scope === platformSelectedScope) ?? {}) }
      : aggregatePlacement;
    const platformMenu = dynamicMenu!;
    const typedIssue = platformSelectedScope
      ? props.controller.listUserIssues().find((candidate) =>
          candidate.pluginId === plugin.pluginId
          && candidate.platform === route.platform
          && candidate.scope === platformSelectedScope)
      : undefined;
    const collisionIssue = placement?.state === 'blocked'
      || placement?.state === 'installed' && placement.blockingReason === 'artifactCollision'
      ? props.controller.listUserIssues().find((candidate) =>
          candidate.pluginId === plugin.pluginId
          && candidate.platform === route.platform
          && (!platformSelectedScope || candidate.scope === platformSelectedScope)
          && candidate.category === 'artifactCollision')
      : undefined;
    const capabilityUnavailable = plugin.capabilityUnsupported && !plugin.sourceUnavailable;
    const sourceIssue = plugin.aggregateStatus === 'unavailable' && !capabilityUnavailable
      ? props.controller.listUserIssues().find((candidate) =>
          candidate.entity.kind === 'source' && candidate.sourceId === plugin.sourceId)
      : undefined;
    const platformAction = (action: PluginMenuAction): ActionItem => {
      if (action.id === 'upgradeAwCli') return {
        label: '升级 AW CLI',
        description: '升级到支持此插件的 AW CLI 版本后重试',
        status: 'info',
        run: () => go({ name: 'pluginTechnical', pluginId: plugin.pluginId,
          platform: route.platform, scope: platformSelectedScope }),
      };
      if (action.id === 'capabilityTechnical') return {
        label: '查看功能支持详情',
        description: '查看缺少的功能和安全恢复方向',
        run: () => go({ name: 'pluginTechnical', pluginId: plugin.pluginId,
          platform: route.platform, scope: platformSelectedScope }),
      };
      if (action.id === 'sourceProblem') return { label: '查看来源问题', description: `${plugin.sourceId} 当前不可用`, run: () => go({ name: 'issueDetail', issueId: `source:${plugin.sourceId}:unavailable` }) };
      if (action.id === 'refreshSource') return { label: '获取或修复来源', description: '在 TUI 中验证候选并启用', run: () => go({ name: 'sourceDetail', sourceId: plugin.sourceId }) };
      if (action.id === 'add') return { label: `添加到 ${platformLabel(route.platform)}`, description: '选择使用位置', run: () => {
        const initialScope = placement?.state === 'notInstalled'
          ? placement.supportedScopes[0] ?? scope
          : scope;
        setScope(initialScope);
        setSelectedTargets([route.platform]);
        props.controller.beginInstallFlow(plugin.pluginId, initialScope);
        props.controller.setInstallPlatforms([route.platform]);
        go({ name: 'installTargets', pluginId: plugin.pluginId });
      } };
      if (action.id === 'addScope') return {
        label: `在${scopeLabel(action.scope)}中启用`,
        description: `补充安装目标：${platformLabel(action.platform)} · ${scopeLabel(action.scope)}；在操作汇总中确认。`,
        run: () => beginSecondScope(plugin, action.platform, action.scope),
      };
      if (action.id === 'about') return { label: '查看支持信息', description: '插件定义与平台支持', run: () => go({ name: 'pluginTechnical', pluginId: plugin.pluginId, platform: route.platform, scope: platformSelectedScope }) };
      if (action.id === 'source') return { label: '查看来源', run: () => go({ name: 'sourceDetail', sourceId: plugin.sourceId }) };
      if (action.id === 'outputCollision') return {
        label: '查看输出冲突',
        description: '不会覆盖或删除占用内容',
        status: 'error',
        run: () => collisionIssue
          ? go({ name: 'issueDetail', issueId: collisionIssue.issueId })
          : go({ name: 'pluginTechnical', pluginId: plugin.pluginId,
            platform: route.platform, scope: platformSelectedScope }),
      };
      if (action.id === 'scopeConflict') return { label: '查看位置冲突问题', run: () => go({ name: 'issueDetail', issueId: `scope:${plugin.pluginId}:${route.platform}` }) };
      if (action.id === 'resolveScopeConflict') return {
        label: `保留${scopeLabel(action.keepScope)}，移除${scopeLabel(action.scope)} root`,
        description: action.description,
        status: 'error',
        run: () => beginScopeConflictRecovery(action),
      };
      if (action.id === 'refreshAndSync') return {
        label: `更新到 ${action.availableVersion}`,
        status: 'info',
        description: '使用当前启用目录中的已确认版本',
        run: () => beginReview({
          kind: 'pluginWrite', action: 'sync', pluginId: plugin.pluginId,
          platform: action.platform, scope: action.scope,
          expectedUpdate: {
            installedVersion: action.installedVersion,
            activeVersion: action.availableVersion,
            sourceIdentity: action.sourceIdentity,
            generationKey: action.generationKey,
          },
        }),
      };
      if (action.id === 'sync') return {
        label: `同步${scopeLabel(action.scope)}的使用位置`,
        status: 'info',
        description: placement?.state === 'installed'
          ? (placement.scopedPlacements?.find((entry) => entry.scope === action.scope)?.recovery
            ?? placement.recovery)?.find((entry) => entry.command === 'sync')?.description
            ?? '重新检查已保存位置，并在操作汇总中显示需要处理的项目'
          : undefined,
        run: () => placement?.state === 'installed'
          ? beginReview({ kind: 'pluginWrite', action: 'sync', pluginId: plugin.pluginId, platform: action.platform, scope: action.scope })
          : undefined,
      };
      if (action.id === 'reinstall') return { label: `重新安装${scopeLabel(action.scope)}位置`, status: 'info', description: '保留现有设置并重新生成受管内容', run: () => beginReview({ kind: 'pluginWrite', action: 'reinstall', pluginId: plugin.pluginId, platform: action.platform, scope: action.scope }) };
      if (action.id === 'remove') return { label: `从${scopeLabel(action.scope)}移除`, description: '保留插件设置', status: 'error', run: () => beginPluginRemoval(plugin, action.platform, action.scope) };
      if (action.id === 'cleanup') return { label: `清理${scopeLabel(action.scope)}中的遗留内容`, description: '先核验，再取消此位置的使用设置，并尽力清理可验证的 AW 内容', status: 'error', run: () => beginReview({ kind: 'pluginWrite', action: 'cleanup', pluginId: plugin.pluginId, platform: action.platform, scope: action.scope }) };
      if (action.id === 'technical') return typedIssue
        ? { label: '查看对应问题', description: typedIssue.explanation, run: () => go({ name: 'issueDetail', issueId: typedIssue.issueId }) }
        : { label: placement?.state === 'installed' && placement.health === 'error' ? '查看安全技术详情' : placement?.state === 'installed' && placement.health === 'incomplete' ? '查看影响' : '查看安装详情', description: '组件与诊断信息', run: () => go({ name: 'pluginTechnical', pluginId: plugin.pluginId, platform: route.platform, scope: platformSelectedScope }) };
      return { role: 'navigation' as const, label: '返回插件', run: back };
    };
    const offlineCleanupAction = typedIssue?.actions.find((action) => action.id === 'cleanup');
    const offlineCleanup = typedIssue !== undefined
      && placement?.state === 'installed'
      && placement.blockingReason === undefined
      && (placement.actualState === 'orphaned' || placement.actualState === 'blocked')
      && platformSelectedScope === placement.scope
      && offlineCleanupAction !== undefined
      && !platformMenu.some((action) => action.id === 'cleanup')
      && !platformMenu.some((action) => action.id === 'resolveScopeConflict')
      ? {
          label: `清理${scopeLabel(placement.scope)}中的遗留内容`,
          description: '先核验，再取消此位置的使用设置，并尽力清理可验证的 AW 内容；恢复需单独确认重新安装。',
          status: 'error' as const,
          run: () => {
            const intent = issueWriteIntent(typedIssue, offlineCleanupAction);
            if (intent) beginReview(intent);
          },
        }
      : undefined;
    const restrictedForceCleanup = placement?.state === 'installed'
      && placement.blockingReason === undefined
      && (placement.actualState === 'orphaned' || placement.actualState === 'blocked')
      && platformSelectedScope === placement.scope
      && !platformMenu.some((action) => action.id === 'resolveScopeConflict')
      ? {
          label: '检查受限清理',
          description: '只在当前单一位置能确认内容只属于此插件时提供；先核验，再取消使用设置并尽力清理；被共用或不属于插件的内容保留。',
          status: 'warning' as const,
          run: () => beginRestrictedForceCleanup(
            plugin.pluginId,
            route.platform,
            placement.scope,
          ),
        }
      : undefined;
    const platformActions = (): ActionItem[] => [
      ...platformMenu.filter((action) =>
        action.id === 'addScope' || !('scope' in action) || action.scope === platformSelectedScope)
        .filter((action) => platformSelectedScope !== undefined
          || !('scope' in action))
        .filter((action) => platformSelectedScope !== undefined
          || platformFacts.length === 0
          || action.id !== 'technical' && action.id !== 'outputCollision')
        .filter((action) => {
          const selectedFact = platformFacts.find((entry) => entry.scope === platformSelectedScope);
          return selectedFact?.observation !== 'unknown'
            || !['refreshAndSync', 'sync', 'reinstall', 'remove', 'cleanup'].includes(action.id);
        }).map((action) => ({ ...platformAction(action),
          actionId: pluginMenuActionId(action) })),
      ...(offlineCleanup ? [{ ...offlineCleanup,
        actionId: `offlineCleanup:${route.platform}:${platformSelectedScope}` }] : []),
      ...(restrictedForceCleanup ? [{ ...restrictedForceCleanup,
        actionId: `forceCleanup:${route.platform}:${platformSelectedScope}` }] : []),
    ];
    breadcrumb = `${plugin.displayName} / ${platformLabel(route.platform)}`;
    const selectedFact = platformFacts.find((entry) => entry.scope === platformSelectedScope);
    const selectedIssue = platformSelectedScope ? props.controller.listUserIssues().find((candidate) =>
      candidate.pluginId === plugin.pluginId && candidate.platform === route.platform
      && candidate.scope === platformSelectedScope) : undefined;
    const factActions: ActionItem[] = platformFacts.map((entry) => ({
      actionId: `placement:${route.platform}:${entry.scope}`,
      label: `${platformLabel(route.platform)} · ${scopeLabel(entry.scope)}`,
      selected: entry.scope === platformSelectedScope,
      run: () => {
        props.controller.updatePageContext({
          platformSelectionInitialized: true,
          platformSelectedScope: entry.scope,
        });
        dynamicMenuFocus.current = undefined;
        setActionError(undefined);
      },
    }));
    actions = [...factActions, ...platformActions()];
    dynamicActionIds = actions.map((action) => action.actionId!);
    dynamicActionSignature = dynamicActionIds.join('\0');
    const previousDynamicFocus = dynamicMenuFocus.current;
    if (previousDynamicFocus?.routeKey === routeKey
      && previousDynamicFocus.actionIds !== dynamicActionSignature) {
      const retained = previousDynamicFocus.focusedActionId
        ? dynamicActionIds.indexOf(previousDynamicFocus.focusedActionId) : -1;
      const selectedCard = platformSelectedScope
        ? dynamicActionIds.indexOf(`placement:${route.platform}:${platformSelectedScope}`) : -1;
      effectiveFocus = retained >= 0 ? retained : Math.max(0, selectedCard);
    }
    const cardWidth = size.columns - 2;
    const rowHeights = actions.map((action, index) => index < platformFacts.length
      ? entityPlacementRowHeight({ ...platformFacts[index]!, shared:
        platformFacts[index]!.sharedWithCurrentProject }, cardWidth) + 2
      : action.role === 'navigation' ? 0 : 1);
    title = `${platformLabel(route.platform)} 维护`;
    description = selectedFact
      ? `${scopeLabel(selectedFact.scope)} · ${selectedFact.observation === 'unknown'
        ? '位置状态未确认；普通写操作不可用。'
        : selectedIssue?.explanation ?? (placement?.state === 'installed'
          && placement.blockingReason === 'artifactCollision'
          ? '输出位置存在冲突内容；不会覆盖或删除占用内容。'
          : placement?.state === 'installed' && placement.sharedNative?.reason === 'outdated'
            ? '已安装版本与当前 Catalog 版本不一致。'
            : '仅显示此位置获许可的动作。')}`
      : platformFacts.length > 0 ? '先按 Enter 选择一个位置，再执行该位置的操作。'
        : plugin.aggregateStatus === 'unavailable'
          ? capabilityUnavailable ? '当前 AW CLI 不支持此插件所需功能。'
            : sourceIssue?.explanation ?? '来源当前不可用；请检查来源。'
          : placement?.state === 'blocked' ? '输出位置已有冲突内容；不会覆盖或删除。'
            : placement?.state === 'scopeConflict' ? '安装位置冲突；请先查看问题。'
              : '当前没有已确认的安装位置。';
    const viewport = rowViewport({ rowHeights, focus: effectiveFocus,
      requestedOffset: scrollOffset, rowBudget: pageActionBudget(1) });
    help = '↑↓ 移动焦点 · Enter 选择位置或动作 · Esc 返回';
    content = <Box flexDirection="column">
      <StaticRow title="使用位置" meta={`${platformFacts.length} 个`} compact />
      <ContentViewport>{actions.slice(viewport.offset, viewport.offset + viewport.limit)
        .map((action, visibleIndex) => {
          const index = viewport.offset + visibleIndex;
          if (index >= platformFacts.length) return <SemanticRows key={action.actionId ?? index}
            actions={actions} focus={effectiveFocus} kind="action" compact
            offset={index} limit={1} />;
          const fact = platformFacts[index]!;
          return <ObjectCardFrame key={action.actionId} width={cardWidth} focused={effectiveFocus === index}
            title={`${scopeLabel(fact.scope)} ${fact.scope === platformSelectedScope ? '[选定]' : '[选择]'}`}>
            <EntityPlacementRow placement={{ ...fact, shared: fact.sharedWithCurrentProject }}
              width={cardWidth} />
          </ObjectCardFrame>;
        })}</ContentViewport>
    </Box>;
  } else if (route.name === 'configLayer' && plugin) {
    title = '插件设置';
    description = '正在准备当前 Agent 的设置…';
    content = <ProgressRow title="读取设置字段" state="active" />;
  } else if (route.name === 'configFields' && plugin) {
    const readonly = false;
    breadcrumb = `${plugin.displayName} / 设置`;
    title = guidedSetup ? '平台初始化引导' : '插件设置';
    description = undefined;
    if (configActionError) description = configActionError;
    help = 'Esc 返回';
    if (!currentConfigPage || !currentLayerInfo) {
      content = <StatusCard status="info" title="正在读取插件设置"><ProgressRow title="读取设置字段" state="active" /></StatusCard>;
    } else if (route.view === 'residuals') {
      title = '历史残留层';
      description = '这些设置层未启用或不再可配，仅可清理整层；不会自动删除。';
      actions = residualConfigLayers.map(({ profile, keys }) => ({
        label: `重置${configLayerLabel({ profile })}`,
        description: `${keys.length} 项 · ${keys.map(safeConfigText).join('、')}`,
        status: 'error',
        run: () => beginReview({ kind: 'configReset', pluginId: plugin.pluginId, scope: 'user',
          ...configReadOptions({ profile, context: route.layer.context }),
          changes: [{ key: 'residualLayer', title: `${configLayerLabel({ profile })}历史残留`,
            before: `${keys.length} 项 · ${keys.map(safeConfigText).join('、')}`, after: '删除整层' }],
        }),
      }));
      if (actions.length === 0) description = '已无历史残留层。';
      content = suggestionRows(actions);
    } else if (activeConfigLayers.length === 0) {
      title = '没有可配置的设置层';
      description = '这个插件在当前启用的 Agent 中没有可配置项。可到 Agent 管理启用适用的目标。';
      actions = [{ label: '打开 Agent 管理', run: () => openAgentManagement() },
        ...(residualConfigLayers.length ? [{ label: `历史残留层（${residualConfigLayers.length} 个）`,
          run: () => go({ ...route, view: 'residuals' }) }] : [])];
      content = <SemanticRows actions={actions} focus={focus} kind="action" compact />;
    } else if (!activeConfigLayers.includes(route.layer.profile)) {
      content = <ProgressRow title="读取活跃设置层" state="active" />;
    } else {
      visibleConfigTabs = configTabs(currentConfigPage);
      const requestedTab = snapshot.router.current.context.configGroupId;
      const activeTab = visibleConfigTabs.find((tab) => tab.id === requestedTab) ?? visibleConfigTabs[0];
      activeConfigTabId = activeTab?.id;
      const activeGroup = activeTab?.kind === 'group'
        ? currentConfigPage.groups.find((group) => group.id === activeTab.id)
        : undefined;
      if (configDraftIssues.length > 0) {
        const sources = [...new Set(configDraftIssues.flatMap((issue) => issue.referenceSources ?? []))];
        description = `${description ?? ''} 有 ${configDraftIssues.length} 项未保存修改已不适用于当前设置。${sources.length ? ` 请检查来源 ${sources.join('、')}。` : ''}`;
      }
      const mutableLayer = route.layer;
      const tabActions: ActionItem[] = activeTab?.kind === 'presets'
        ? currentConfigPage.presets.map((preset) => ({
            label: preset.title,
            description: (preset.privateFieldTitles?.length ?? 0) > 0
              ? `${preset.description ? `${preset.description} · ` : ''}${preset.privateFieldTitles!.join('、')}需手动输入`
              : preset.description,
            run: () => applyConfigPreset(currentConfigPage, preset.id),
          }))
        : (activeGroup?.fields ?? []).filter((field) => readonly || configFieldCanSet(field) || configFieldCanUnset(field)).map((field) => ({
            label: field.title,
            description: field.invalidOverrideIssue ?? field.description,
            configTile: (() => {
              const pending = pendingFieldDisplay(field, route.layer.profile);
              const targets = pendingFieldTargets(field);
              return {
                value: pending ?? effectiveFieldDisplay(field),
                source: field.effectiveSourceLabel,
                description: field.description?.split('\n').map(safeConfigText).join('\n'),
                issue: field.invalidOverrideIssue?.split('\n').map(safeConfigText).join('\n'),
                invalid: Boolean(field.invalidOverrideIssue),
                ...(targets.length ? { pending: guidedSetup && guidedBadges[field.key] && !guidedTouched.current.has(field.key) ? guidedBadges[field.key] : '● 未保存' } : {}),
              };
            })(),
            configKey: field.key,
            run: () => go({ name: 'configFieldEditor', pluginId: plugin.pluginId, layer: mutableLayer,
                fieldKey: field.key, editor: fieldEditor(field), ...fieldEditorMode(field) }),
          }));
      const discardInvalidAction: ActionItem[] = configDraftIssues.length > 0 ? [{
        label: '放弃无法保存的修改', status: 'warning', run: discardInvalidConfigDraftChanges,
      }] : [];
      const operationActions: ActionItem[] = [
        ...(crossLayerDependencies.length ? [{ label: '取消相关引用草稿', status: 'warning' as const,
          description: '保留来源设置修改，只放弃依赖这些未保存值的引用草稿。', run: discardDependentConfigDrafts }] : []),
        ...discardInvalidAction,
        { actionId: 'config-reset-profile', label: '恢复默认值 [u]', status: 'error',
          description: '删除当前 Agent 设置中的全部覆盖值，恢复继承。',
          run: () => beginReview({ kind: 'configReset', pluginId: plugin.pluginId, scope: 'user',
            ...configReadOptions(route.layer),
            changes: currentConfigPage.groups.flatMap((group) => group.fields).filter((field) => field.configured).map((field) => ({
              key: field.key, title: field.title, before: field.displayValue,
              after: `恢复继承（${field.fallbackDisplayValue ?? '未设置'}）`,
            })),
          }) },
      ];
      const configSaveAction: ActionItem = {
        actionId: 'config-save-summary',
        label: guidedSetup ? '确认保存并继续 [s]' : '保存 [s]',
        description: guidedSetup ? '仅确认后保存草稿并重新检查。' : '保存设置后，可选择更新已安装的插件。',
        status: configDraftCount > 0 ? 'info' : 'muted',
        disabled: guidedSavePending ? '正在读取推荐或引用来源' : configDraftCount === 0 ? '没有待保存设置'
          : configDraftIssues.length > 0 ? '请先放弃失效草稿' : undefined,
        run: () => {
          setFocus(0);
          setScrollOffset(0);
          onSaveConfig();
        },
      };
      const residualAction: ActionItem[] = residualConfigLayers.length ? [{
        label: `历史残留层（${residualConfigLayers.length} 个）`, run: () => go({ ...route, view: 'residuals' }),
      }] : [];
      const optionalFields = guidedPage?.groups.flatMap((group) => group.fields)
        .filter((field) => !field.required && guidedFieldAvailable(field) && 'suggestions' in field.definition
          && field.definition.suggestions && !guidedTouched.current.has(field.key)
          && !Object.hasOwn(configDrafts[guidedPage.profile]?.updates ?? {}, field.key)) ?? [];
      const guidedActions: ActionItem[] = optionalFields.length ? [{
        actionId: 'guided-fill-optional',
        label: '按推荐预填全部可选档位',
        disabled: guidedBusy ? '正在获取推荐' : undefined,
        run: () => {
          const abort = new AbortController();
          guidedAbort.current?.abort(); guidedAbort.current = abort;
          void prefillGuided(guidedPage!, true, abort);
        },
      }] : [];
      guidedActions.push(...discardInvalidAction);
      if (guidedSetup && configDraftReferencePending && referenceContextError) {
        guidedActions.push({
          label: '重新读取引用来源',
          description: '保留所有未保存草稿。',
          run: () => setConfigReadRevision((revision) => revision + 1),
        });
      }
      bottomActions = guidedSetup ? [configSaveAction, ...guidedActions] : [configSaveAction, ...operationActions, ...residualAction, {
        label: '设置选项', run: () => go({ ...route, view: 'options' }),
      }];
      actions = [...tabActions, ...bottomActions];
      if (route.view === 'options') {
        title = '设置选项';
        description = '查看用户设置，或恢复当前 Agent 的默认值。';
        actions = [{ label: '查看当前值的来源', run: () => {
          setBatchTargetOffset(0);
          go({ ...route, view: 'values' });
        } }, ...operationActions, ...residualAction];
      }
      const effectiveConfigFocus = Math.min(focus, Math.max(0, actions.length - 1));
      const focusedConfigField = activeGroup?.fields.find((field) =>
        field.key === actions[effectiveConfigFocus]?.configKey);
      const configRowBudget = pageActionBudget(1 + Number(visibleConfigTabs.length > 1)
        + (configDraftIssues.length > 0 ? 3 : 0));
      const focusedTile = actions[effectiveConfigFocus]?.configTile;
      if (focusedTile && route.view !== 'options' && route.view !== 'values') {
        const key = `${routeKey}:${focusedConfigField?.key}`;
        const pageCount = Math.max(1, Math.ceil((configTileHeight({ width: size.columns - 2,
          ...focusedTile, focused: true }) - 2) / Math.max(1, configRowBudget - 3)));
        configCardNavigation = { key, pageCount,
          page: Math.min(pageCount, configCardPage?.key === key ? configCardPage.page : 1) };
      }
      if (!readonly) {
        const canUnsetFocused = focusedConfigField
          ? activeConfigLayers.some((profile) =>
              configLayerPages[profile]?.groups.flatMap((group) => group.fields)
                .some((field) => field.key === focusedConfigField.key && configFieldCanUnset(field)))
          : false;
        help = `↑↓ 选择 · Enter ${focusedConfigField ? '修改' : '选择'}${!route.view && visibleConfigTabs.length > 1
          ? ' · ←→ 分组' : ''}${(configCardNavigation?.pageCount ?? 1) > 1 ? ' · PgUp/PgDn 卡片全文' : ''}`
          + `${configDraftCount > 0 ? ' · s 保存' : ''}${canUnsetFocused
            ? focusedConfigField && !configFieldCanSet(focusedConfigField) ? ' · u 删除旧键' : ' · u 恢复默认值'
            : ''} · Esc 返回`;
      }
      const totalFields = currentConfigPage.groups.reduce((count, group) => count + group.fields.length, 0);
      const countLabel = `${totalFields} 项${currentConfigPage.presets.length > 0 ? ` · ${currentConfigPage.presets.length} 个方案` : ''}`;
      description = configActionError ?? (configSaveState?.status === 'error' ? configSaveState.error
        : configSaveState?.status === 'saving' ? '正在保存设置…'
        : `${configLayerLabel(route.layer)} · 用户设置${route.layer.context === 'project' ? ' · 当前项目' : ''}`);
      if (activeConfigLayers.length > 1 && !guidedSetup && !route.view) help += ' · Tab 切换 Agent';
      if (guidedSetup) {
        description = guidedBusy ? '正在获取推荐；尚未保存。'
          : configDraftInputsPending ? '正在读取设置；尚未保存。'
          : configDraftReferencePending ? referenceContextError ?? '正在读取引用来源；尚未保存。'
          : configActionError ?? guidedNotice ?? '推荐只填入草稿；确认前不会写入。';
        help += ' · u 删除可选草稿 · g 预填可选档位';
      }
      context = configDraftCount > 0 ? `${configDraftCount} 项待保存` : countLabel;
      content = route.view === 'options' ? <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />
        : route.view === 'values' ? (() => {
          title = '完整设置值与来源';
          description = '显示各保存位置的完整安全值；敏感值不回显。';
          readingText = activeConfigLayers.flatMap((profile) =>
            (configLayerPages[profile]?.groups.flatMap((group) => group.fields) ?? []).map((field) =>
              `${field.title} · ${configLayerLabel({ profile })}：${fieldValueText(field, field.draftValue ?? field.value, true, field.configured)}`)).join('\n');
          actions = [{ label: '返回设置', run: back }];
          help = '←→ 或 PgUp/PgDn 阅读 · Esc 返回';
          return <Box flexDirection="column">
            {readingPage(readingText, size.columns - 2, Math.max(1, pageActionBudget(4) - 1))}
            <SemanticRows actions={actions} focus={focus} kind="action" compact />
          </Box>;
        })() : <Box flexDirection="column">
        <Text color={tuiTheme.roles.focus} bold>
          {route.layer.profile === 'common' ? '◎ 全部 Agent' : `${configLayerLabel(route.layer)} 专用`}{activeConfigLayers.length > 1 && !guidedSetup ? '  [Tab]' : ''}
        </Text>
        {!readonly && configDraftIssues.length > 0 ? <Callout
          status="warning"
          title="有未保存修改无法继续使用"
          description="插件来源恢复后，设置内容或可用位置已变化。请放弃这些修改，或返回检查插件来源；系统不会自动保存。"
        /> : null}
        {activeTab && visibleConfigTabs.length > 1 ? <QueryHeader width={size.columns - 2}
          tabs={{ label: '分组', items: visibleConfigTabs.map((tab) => ({
            id: tab.id, label: tab.label, count: tab.count,
          })), currentId: activeTab.id }} /> : null}
        <SequenceRows actions={actions} itemCount={tabActions.length}
          focus={effectiveConfigFocus} scrollOffset={scrollOffset} columns={size.columns - 2}
          rowBudget={configRowBudget} configPage={configCardNavigation?.page}
          compact={policy.mode === 'compact'} />
      </Box>;
    }
  } else if (route.name === 'configSave' && plugin) {
    const draftGroups = activeConfigLayers.flatMap((scope) => {
      const draft = configDrafts[scope];
      const page = configLayerPages[scope];
      return draft && page ? [{ profile: scope, draft, changes: configChanges(page, draft) }] : [];
    });
    const changes = draftGroups.flatMap((group) => group.changes.map((change) => ({
      ...change,
      title: `${configLayerLabel({ profile: group.profile })} · ${change.title}`,
    })));
    if (route.view === 'changes') {
      readingText = changeDetailText(changes);
      const pageRows = Math.max(1, Math.min(
        responsiveBudget(5, 10),
        pageActionBudget(5) - 1,
      ));
      breadcrumb = `${plugin.displayName} / 设置 / 完整变化`;
      title = '完整设置变化';
      description = '逐项显示修改前和修改后的完整值。';
      help = '←→ 或 PgUp/PgDn 阅读 · ↑↓ 移动 · Enter 选择 · Esc 返回保存汇总';
      actions = [
        { label: '返回保存汇总', run: back },
      ];
      content = <Box flexDirection="column">
        {readingPage(readingText, size.columns - 2, pageRows)}
        <SemanticRows actions={actions} focus={focus} kind="action" compact />
      </Box>;
    } else {
    const visibleChanges = changes.slice(0, 2);
    breadcrumb = `${plugin.displayName} / 设置 / 保存汇总`;
    context = `${changes.length} 项未保存`;
    title = `保存 ${changes.length} 项设置修改？`;
    description = `将按当前项目、个人默认的顺序保存 ${draftGroups.length} 个设置层。每层独立提交。`;
    actions = [
      {
        label: '保存并生效',
        description: '保存全部草稿，并重新应用实际使用这些设置的目标',
        status: 'success',
        run: () => onSaveConfig(),
      },
      {
        label: '只保存，稍后应用',
        description: '保存全部设置层，不重新应用安装目标',
        run: () => onSaveConfig(),
      },
      { label: '返回修改', run: back },
    ];
    actions.splice(Math.max(0, actions.length - 1), 0, {
      label: '阅读完整设置变化',
      description: '分页查看每项修改前和修改后的完整值',
      run: () => {
        setBatchTargetOffset(0);
        go({ ...route, view: 'changes' });
      },
    });
    const summaryLines = visibleChanges.flatMap((change) => {
      const lines = wrapConsoleText(`${change.title} · ${change.before ?? '未设置'} → ${change.after}`, Math.max(1, size.columns - 4));
      return lines.length > 2 ? [lines[0]!, `${lines[1]}…`] : lines;
    });
    const configSaveActionViewport = actionViewport(actions, policy.mode === 'compact', focus,
      scrollOffset, pageActionBudget(summaryLines.length + 2));
    content = <Box flexDirection="column">
      {summaryLines.map((line, index) => <Text key={index}>{line}</Text>)}
      {changes.length > visibleChanges.length ? <Text>另有 {changes.length - visibleChanges.length} 项；完整变化中可读</Text> : null}
      <Text>每层独立提交；失败层保留草稿</Text>
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'}
        offset={configSaveActionViewport.offset} limit={configSaveActionViewport.limit} />
    </Box>;
    }
  } else if ((route.name === 'configFieldEditor' || route.name === 'configObjectPropertyEditor' || route.name === 'configFieldAction')
    && plugin && (!currentConfigPage || !currentLayerInfo)) {
    breadcrumb = `${plugin.displayName} / 设置`;
    title = '正在读取设置字段';
    help = 'Esc 返回';
    content = <ProgressRow title="读取设置定义" state="active" />;
  } else if (route.name === 'configFieldEditor' && plugin && activeField) {
    breadcrumb = `${plugin.displayName} / 设置 / ${activeField.title}`;
    const scalarReference = 'valueRef' in activeField.definition && activeField.definition.valueRef ? activeField.definition : undefined;
    const showChoices = Boolean(scalarReference) || (activeField.choices?.length ?? 0) > 0 && route.mode !== 'custom'
      && !(activeField.definition.type === 'object' && activeField.definition.suggestions);
    const targetFields = [route.layer.profile].flatMap((profile) =>
      configLayerPages[profile]?.groups.flatMap((group) => group.fields).filter((field) => field.key === activeField.key) ?? []);
    const canSet = targetFields.some(configFieldCanSet);
    const canUnset = !arrayItem && !nestedArray && targetFields.some(configFieldCanUnset);
    if (!canSet) {
      title = activeField.title;
      description = activeField.invalidOverrideIssue ?? '此旧值不允许修改；可以删除覆盖并恢复继承。';
      actions = canUnset ? [{ label: '删除此覆盖并恢复继承', run: () => removeDraft(activeField.key) }] : [];
      content = <Box flexDirection="column"><StatusCard status="warning" title="仅可删除旧值" description={description} />
        <SemanticRows actions={actions} focus={focus} kind="action" compact /></Box>;
    } else if (scalarReference) {
      const selection = configReferenceSelection(referenceContext, scalarReference);
      const current = arrayItem ? itemValue : draftUpdates[activeField.key] ?? activeField.draftValue ?? activeField.value;
      title = `选择${activeField.title}`;
      description = referenceNotice(scalarReference, current) ?? `选项来自 ${configReferenceSource(scalarReference)}；保存到${configLayerLabel(route.layer)}。`;
      help = '↑↓ 移动 · Enter 使用 · Esc 返回修复来源';
      actions = selection.choices.map((choice) => ({ label: safeConfigText(choice.title), selected: choice.value === current,
        run: () => updateDraft(activeField.key, choice.value) }));
      if (scalarReference.valueRef!.plugin) actions.push({ label: `编辑来源 ${configReferenceSource(scalarReference)}`,
        run: () => openReferenceSource(scalarReference) });
      content = <SemanticRows actions={[...actions]} focus={focus} kind="choice" compact={policy.mode === 'compact'} />;
    } else if ('const' in activeField.definition && activeField.definition.const !== undefined) {
      title = activeField.title;
      description = '这个值由插件固定，不能编辑。';
      const constant = activeField.definition.const;
      actions = activeField.definition.required && activeField.value === undefined
        ? [{ label: '写入此固定值', run: () => updateDraft(activeField.key, constant) }] : [];
      content = <Box flexDirection="column"><StaticRow title={`固定值 · ${presentConfigValue({ definition: activeField.definition, value: constant }).text}`} compact />
        <SemanticRows actions={actions} focus={focus} kind="action" compact /></Box>;
    } else if (suggestionMenu && suggestedScalar) {
      title = `选择${activeField.title}`;
      description = suggestions.notice;
      help = '↑↓ 移动 · Enter 使用 · r 刷新建议 · Esc 取消';
      actions = suggestionActions(suggestedScalar, (arrayItem ? itemValue : draftUpdates[activeField.key])
        ?? activeField.draftValue ?? activeField.value, (value) => updateDraft(activeField.key, value), () => {
        props.controller.replace({ ...route, mode: 'custom' });
        setFocus(0);
        setScrollOffset(0);
      });
      content = suggestionRows(actions);
    } else if (showChoices) {
      title = `选择${activeField.title}`;
      description = activeField.type !== 'boolean' && activeField.allowCustom
        ? '先选择插件提供的方案，也可以继续自定义。'
        : '此字段只允许使用插件提供的方案。';
      help = '↑↓ 移动 · Enter 使用 · Esc 取消';
      const current = activeCandidateMutation?.kind === 'set'
        ? activeCandidateMutation.value
        : (arrayItem ? itemValue : draftUpdates[activeField.key]) ?? activeField.draftValue ?? activeField.value;
      const booleanCustomValues = activeField.type === 'boolean' && activeField.allowCustom
        ? [true, false].filter((value) =>
            !activeField.choices?.some((preset) => preset.value === value))
        : [];
      actions = [
        ...(activeField.choices ?? []).map((preset) => ({
          label: `${preset.title}${preset.recommended ? '（推荐）' : ''}`,
          description: preset.description,
          selected: !activeField.sensitive
            && !configObjectHasSensitiveChild(activeField.definition)
            && configValuesEqual(current, preset.value),
          run: () => updateDraft(activeField.key, preset.value),
        })),
        ...booleanCustomValues.map((value) => ({
          label: value ? '开启' : '关闭',
          selected: !activeField.sensitive && current === value,
          run: () => updateDraft(activeField.key, value),
        })),
        ...(activeField.allowCustom && activeField.type !== 'boolean' ? [{
          label: '自定义',
          description: activeField.type === 'object' ? '编辑固定属性和动态键值' : '输入自定义值',
          run: () => {
            props.controller.replace({ ...route, mode: 'custom' });
            setFocus(0);
            setScrollOffset(0);
          },
        }] : []),
      ];
      content = <SemanticRows actions={[...actions]} focus={focus} kind="choice" compact={policy.mode === 'compact'} />;
    } else if (route.editor === 'array' && activeField.definition.type === 'array') {
      title = activeField.title;
      description = objectError ?? `${activeArrayDraft?.rows.length ?? 0} 项 · ${nestedArray
        ? '确认后更新当前对象草稿' : '顺序将按当前列表保存'}`;
      help = '↑↓ 移动 · Enter 编辑 · a 操作 · c 使用此列表 · Esc 取消';
      const rows = activeArrayDraft?.rows ?? [];
      const definition = activeField.definition;
      const errors = activeArrayDraft ? validatePluginConfigValue(definition, arrayDraftValue(activeArrayDraft), activeField.key) : [];
      const itemActions: ActionItem[] = rows.map((row, index) => ({
        actionId: `array:${row.rowId}`,
        label: `${String(index + 1).padStart(2, '0')}  ${presentConfigValue({
          definition: definition.items, value: row.value, summary: activeField.itemSummary, propertyViews: activeField.propertyViews,
        }).text}`,
        run: () => openArrayItem(row.rowId),
      }));
      bottomActions = [{
        label: '添加一项', run: () => openArrayItem(),
        disabled: rows.length >= (definition.validation?.maxItems ?? PLUGIN_CONFIG_ARRAY_MAX_ITEMS) ? '已达到列表最大项数' : undefined,
      }, {
        label: '调整当前项', disabled: rows.length === 0 ? '列表为空' : undefined,
        run: () => { setArrayToolFocus(0); setArrayToolsOpen(true); },
      }, { label: '使用此列表 [c]', run: commitArray }];
      if (nestedArray && parentObjectKey && parentObjectDraft && nestedValue !== undefined) {
        bottomActions.push({ label: '删除属性', status: 'error', run: () => {
          const next = { ...parentObjectDraft };
          delete next[nestedArray.propertyKey];
          writeObjectDraft(parentObjectKey, parentObjectInitial, next);
          closeNestedArray();
        } });
      }
      actions = [...itemActions, ...bottomActions];
      content = <Box flexDirection="column">
        {rows.length === 0 ? <Text>空列表；确认使用后覆盖原值。</Text> : null}
        {errors.length ? <Text color={tuiTheme.colors.warning}>{errors.slice(0, 2).map(objectIssueText).join('；')}</Text> : null}
        <SequenceRows actions={actions} itemCount={itemActions.length} focus={focus} scrollOffset={scrollOffset}
          compact columns={size.columns} rowBudget={pageActionBudget(errors.length ? 5 : 3)} />
      </Box>;
    } else if (route.editor === 'boolean') {
      title = `${activeField.title}？`;
      description = activeField.description ?? '选择开启或关闭。';
      help = '↑↓ 移动 · Enter 使用 · Esc 取消';
      const current = activeCandidateMutation?.kind === 'set'
        ? activeCandidateMutation.value
        : (arrayItem ? itemValue : draftUpdates[activeField.key]) ?? activeField.value;
      actions = [{ label: '开启', selected: !activeField.sensitive && current === true, run: () => updateDraft(activeField.key, true) }, { label: '关闭', selected: !activeField.sensitive && current === false, run: () => updateDraft(activeField.key, false) }];
      content = <SemanticRows actions={[...actions]} focus={focus} kind="choice" compact={policy.mode === 'compact'} />;
    } else if (objectSuggestionMenu && objectSuggestionDefinition && objectSuggestions) {
      const response = compositeSuggestions.response;
      const dynamicItems = response?.status === 'ok'
        ? response.items.filter((item): item is ObjectSuggestionItemV2 => !('value' in item)) : [];
      const items = dynamicItems.length ? dynamicItems
        : response && response.status !== 'not-applicable'
          ? objectSuggestionFallback(objectSuggestionDefinition, objectSuggestions) : [];
      const parent = route.suggestionParent === undefined ? undefined
        : items.find((item) => objectSuggestionGroupKey(item) === route.suggestionParent);
      title = parent?.children?.title ?? parent?.title ?? objectSuggestions.declaration.title ?? '选择推荐组合';
      description = response?.message ? safeConfigText(response.message)
        : !response ? '正在获取动态建议…'
          : response.status === 'not-applicable' ? '当前选择不支持此项，建议留空。'
            : response.status !== 'ok' ? '暂时无法获取动态建议，可使用自定义值。'
              : items.length === 0 ? '没有动态建议，可使用自定义值。' : objectSuggestions.declaration.description;
      help = '↑↓ 移动 · Enter 使用 · r 刷新建议 · Esc 返回';
      const sourceLabels = { dynamic: '动态', configured: '已配置', merged: '合并', builtin: '内置' };
      const select = (patch: ObjectSuggestionPatch): void => {
        if (![...Object.keys(patch.set ?? {}), ...patch.unset ?? []].every((key) => objectSuggestions.targets.includes(key))) {
          setObjectError('建议已不适用于当前属性。请刷新建议。'); return;
        }
        const next = applyObjectSuggestionPatch(objectSuggestions.draft, patch);
        const issues = validatePluginConfigValue(objectSuggestionDefinition, next, activeField.key)
          .filter((issue) => issue.path.property !== undefined && objectSuggestions.targets.includes(issue.path.property));
        if (issues.length) { setObjectError(issues.slice(0, 2).map(objectIssueText).join('；')); return; }
        updateObjectDraft(next);
        if (route.suggestionParent !== undefined) props.controller.back();
        back();
      };
      const itemAction = (item: ObjectSuggestionItemV2, run: () => void): ActionItem => ({
        label: `${safeConfigText(item.title)}${item.recommended ? '（推荐）' : ''}${item.children ? ' ▸' : ''}`,
        description: item.description ? safeConfigText(item.description) : undefined,
        meta: item.source ? sourceLabels[item.source] : undefined,
        run,
      });
      if (route.suggestionParent === undefined) {
        actions = [{ label: '自定义（逐项编辑）', run: back }, ...items.map((item) =>
          itemAction(item, () => item.children
            ? go({ ...route, suggestionParent: objectSuggestionGroupKey(item) }) : select(item)))];
      } else {
        actions = parent?.children?.items.map((item) => itemAction({ ...item, source: item.source ?? parent.source },
          () => select(mergeObjectSuggestionPatches(parent, item)))) ?? [{ label: '返回建议', run: back }];
      }
      if (objectError) description = objectError;
      content = suggestionRows(actions);
    } else if (route.editor === 'object' && activeField.definition.type === 'object' && activeObjectDraft) {
      const objectDefinition = activeField.definition;
      title = `编辑${activeField.title}`;
      description = arrayItem ? '确认后更新当前列表项；列表尚未保存。' : activeField.configured
        ? '保存时会提交这个顶层字段的完整对象。'
        : '草稿来自当前完整有效对象；保存后会在此层写入完整对象并覆盖继承对象。';
      if (objectError) description = objectError;
      help = '↑↓ 移动 · Enter 编辑 · Esc 取消';
      const fixedEntries = Object.entries(activeObjectProperties ?? {});
      const fixedKeys = new Set(fixedEntries.map(([property]) => property));
      const dynamicKeys = Object.keys(activeObjectDraft)
        .filter((property) => !fixedKeys.has(property))
        .sort((left, right) => left.localeCompare(right, 'en'));
      const propertySummary = (
        property: string,
        definition: PluginConfigObjectPropertyField | PluginConfigAdditionalPropertiesField,
      ): string => {
        if ('const' in definition && definition.const !== undefined) {
          const text = presentConfigValue({ definition, value: definition.const }).text;
          return `${'required' in definition && definition.required && !Object.hasOwn(activeObjectDraft, property) ? '必填 · ' : ''}固定值 · ${text}`;
        }
        const presentation = presentConfigValue({ definition,
          value: activeObjectDraft[property], privateValue: activeField.sensitive,
          configured: Object.hasOwn(activeObjectDraft, property),
          nestedArray: isNestedConfigObjectArray(definition),
          itemSummary: configPropertyItemSummary(activeField.propertyViews, property),
        });
        return presentation.state === 'unset' && 'required' in definition && definition.required
          ? '必填 · 未设置' : presentation.text;
      };
      const propertyActions: ActionItem[] = [
        ...fixedEntries.map(([property, definition]) => ({
          label: definition.title ?? property,
          description: definition.description,
          meta: propertySummary(property, definition),
          disabled: 'const' in definition && definition.const !== undefined && !('valueRef' in definition && definition.valueRef)
            && !(definition.required && !Object.hasOwn(activeObjectDraft, property)) ? '插件固定值，不能编辑' : undefined,
          run: () => {
            if ('const' in definition && definition.const !== undefined && !('valueRef' in definition && definition.valueRef)) {
              updateObjectDraft({ ...activeObjectDraft, [property]: definition.const });
            } else openObjectProperty(property, false);
          },
        })),
        ...dynamicKeys.map((property) => ({
          label: property,
          meta: objectDefinition.additionalProperties === false
            ? `不适用 · ${safeConfigText(JSON.stringify(activeObjectDraft[property]))}`
            : propertySummary(property, objectDefinition.additionalProperties!),
          run: () => {
            if (objectDefinition.additionalProperties !== false) openObjectProperty(property, true);
            else {
              const next = { ...activeObjectDraft }; delete next[property]; updateObjectDraft(next);
            }
          },
        })),
      ];
      if (objectSuggestions) {
        const dependencyKeys = new Set(objectSuggestions.declaration.dependsOn ?? []);
        const dependencyRows = propertyActions.filter((_action, index) => dependencyKeys.has(fixedEntries[index]?.[0] ?? ''));
        const remainingRows = propertyActions.filter((_action, index) => !dependencyKeys.has(fixedEntries[index]?.[0] ?? ''));
        const summary = objectSuggestions.targets.flatMap((key) =>
          Object.hasOwn(activeObjectDraft, key) ? [propertySummary(key, objectSuggestions.properties[key]!)] : []);
        const configuredDependency = [...dependencyKeys].some((key) => Object.hasOwn(activeObjectDraft, key));
        propertyActions.splice(0, propertyActions.length, ...dependencyRows, {
          label: objectSuggestions.declaration.title ?? '选择推荐组合',
          description: objectSuggestions.declaration.description,
          meta: summary.length ? summary.join(' / ') : configuredDependency
            ? (activeObjectDraft.executor === 'native' ? '宿主默认' : '自动自省/默认') : '未设置',
          run: () => {
            setObjectError(undefined);
            go({ ...route, mode: 'suggestions' });
          },
        }, ...remainingRows);
      }
      const objectOperationActions: ActionItem[] = [
        ...(objectDefinition.additionalProperties !== false ? [{
          label: '＋ 添加键值',
          run: () => go({
            name: 'configObjectPropertyEditor',
            pluginId: plugin.pluginId,
            layer: route.layer,
            fieldKey: activeField.key,
            dynamic: true,
            stage: 'key',
            ...(arrayItem ? { arrayItem } : {}),
          }),
        }] : []),
        {
          label: arrayItem ? '使用这一项 [c]' : '使用此完整对象',
          description: arrayItem ? '确认完整对象后返回列表' : `${Object.keys(activeObjectDraft).length} 个属性将作为单个顶层值保存`,
          run: commitObjectDraft,
        },
      ];
      actions = [...propertyActions, ...objectOperationActions];
      const effectiveObjectFocus = Math.min(focus, Math.max(0, actions.length - 1));
      const propertyFocus = propertyActions.length > 0
        ? effectiveObjectFocus < propertyActions.length
          ? effectiveObjectFocus
          : Math.min(scrollOffset, propertyActions.length - 1)
        : 0;
      const objectViewport = actionViewport(
        propertyActions,
        policy.mode === 'compact',
        propertyFocus,
        scrollOffset,
        pageActionBudget(3 + objectOperationActions.length),
      );
      content = <Box flexDirection="column">
        {propertyActions.length > 0 ? <SectionCard title="对象属性">
          <SemanticRows
            actions={propertyActions}
            focus={effectiveObjectFocus}
            kind="section"
            compact={policy.mode === 'compact'}
            offset={objectViewport.offset}
            limit={objectViewport.limit}
          />
        </SectionCard> : null}
        <SemanticRows
          actions={actions}
          focus={effectiveObjectFocus}
          kind="action"
          compact={policy.mode === 'compact'}
          offset={propertyActions.length}
          limit={objectOperationActions.length}
        />
      </Box>;
      if (arrayItem) {
        for (const action of propertyActions) {
          action.configKey = action.label;
          action.configTile = { value: action.meta ?? '未设置', source: '' };
        }
        content = <SequenceRows actions={actions} itemCount={propertyActions.length}
          focus={focus} scrollOffset={scrollOffset} columns={size.columns - 2}
          rowBudget={pageActionBudget(2)} compact />;
      }
    } else {
      title = activeField.sensitive ? '输入敏感值' : `输入${activeField.title}`;
      help = '输入 · Enter 使用 · Ctrl-U 清空输入 · Esc 取消';
      description = route.editor === 'number'
        ? `允许范围：${activeField.min ?? '不限'}–${activeField.max ?? '不限'}${activeField.unit ? ` ${activeField.unit}` : ''}。`
        : activeField.sensitive ? '当前值不会回显；留空不会自动删除旧值。' : suggestions.notice ?? activeField.description ?? '';
      content = <InputCard focused title={<InputDisplay value={inputValue} sensitive={activeField.sensitive} placeholder={activeField.placeholder} columns={Math.max(8, size.columns - 8)} />} description={inputError ?? (activeField.sensitive ? '输入已隐藏。' : activeField.placeholder ?? '按 Enter 使用输入值。')} status={inputError ? 'error' : undefined} />;
    }
    if (canUnset && !objectSuggestionMenu) {
      const unset: ActionItem = { label: '恢复继承', description: '选择要删除覆盖值的位置', run: () => removeDraft(activeField.key) };
      const inputEditor = canSet && !suggestionMenu && !showChoices && (route.editor === 'number' || route.editor === 'string');
      help += ' · Ctrl-R 恢复继承';
      if (!inputEditor) {
        const offset = actions.length;
        actions.push(unset);
        content = <Box flexDirection="column">{content}<SemanticRows actions={actions} offset={offset} focus={focus} kind="action" compact /></Box>;
      }
    }
  } else if (route.name === 'configObjectPropertyEditor' && plugin
    && activeField?.definition.type === 'object' && activeObjectDraft) {
    const property = route.propertyKey;
    const definition = isNestedConfigObjectArray(activePropertyDefinition) ? undefined : activePropertyDefinition;
    const propertyTitle = definition && property ? definition.title ?? property : '动态键';
    breadcrumb = `${plugin.displayName} / 设置 / ${activeField.title} / ${propertyTitle}`;
    if (activeVariantPreview) {
      title = activeVariantPreview.variantSwitch ? '确认分支切换' : '确认关联设置清理';
      description = '确认后仅更新当前对象草稿；完整设置仍需 Review 后保存。';
      const candidateIssues = validatePluginConfigValue(activeField.definition, activeVariantPreview.value, activeField.key);
      readingText = [
        activeVariantPreview.removed.length ? '将移除这些旧值：' : '没有需要移除的旧值。',
        ...activeVariantPreview.removed.map((entry) => {
          const property = activeObjectProperties?.[entry.property];
          return `${entry.property} = ${activeField.sensitive || !property || property.sensitive || configObjectHasSensitiveChild(property)
            ? '[redacted]' : safeConfigText(JSON.stringify(entry.value))}`;
        }),
        '变更后的实际配置：', safeConfigText(JSON.stringify(activeField.sensitive || configObjectHasSensitiveChild(activeField.definition)
          ? '[redacted]' : activeVariantPreview.value, null, 2)),
        ...(candidateIssues.length ? ['需要补充或修正：', ...candidateIssues.map(objectIssueText)] : []),
      ].join('\n');
      actions = [{ label: '使用此候选草稿', run: () => {
        updateObjectDraft(activeVariantPreview.value);
        if (candidateIssues.length) setObjectError(candidateIssues.slice(0, 2).map(objectIssueText).join('；'));
        setObjectVariantPreview(undefined); back();
      } }, { label: activeVariantPreview.variantSwitch ? '取消切换' : '取消修改', run: () => { setObjectVariantPreview(undefined); back(); } }];
      content = <Box flexDirection="column">
        {readingPage(readingText, size.columns - 2, Math.max(1, pageActionBudget(4)))}
        <SemanticRows actions={actions} focus={focus} kind="action" compact />
      </Box>;
    } else if (property !== undefined && definition && 'valueRef' in definition && definition.valueRef
      && route.stage !== 'action' && route.stage !== 'key') {
      const selection = configReferenceSelection(referenceContext, definition);
      const current = activeObjectDraft[property];
      title = `选择${propertyTitle}`;
      description = referenceNotice(definition, current) ?? `选项来自 ${configReferenceSource(definition)}。`;
      help = '↑↓ 移动 · Enter 使用 · Esc 返回修复来源';
      actions = selection.choices.map((choice) => ({ label: safeConfigText(choice.title), selected: choice.value === current,
        run: () => { if (updateObjectProperty(property, choice.value)) back(); } }));
      if (definition.valueRef.plugin) actions.push({ label: `编辑来源 ${configReferenceSource(definition)}`,
        run: () => openReferenceSource(definition) });
      content = <SemanticRows actions={[...actions]} focus={focus} kind="choice" compact={policy.mode === 'compact'} />;
    } else if (property !== undefined && definition && 'const' in definition && definition.const !== undefined) {
      title = propertyTitle;
      description = '这个值由插件固定，不能编辑。';
      content = <StaticRow title={`固定值 · ${presentConfigValue({ definition, value: definition.const }).text}`} compact />;
    } else if (route.stage === 'key') {
      title = '输入新键名';
      description = inputError ?? '键名和属性数量会按插件规则检查。';
      help = '输入 · Enter 继续 · Ctrl-U 清空输入 · Esc 取消';
      content = <InputCard focused title={<InputDisplay value={inputValue} columns={Math.max(8, size.columns - 8)} />} description={description} status={inputError ? 'error' : undefined} />;
    } else if (property !== undefined && definition && route.stage === 'action') {
      title = propertyTitle;
      description = '这个属性已在完整对象草稿中设置。';
      help = '↑↓ 移动 · Enter 选择 · Esc 返回';
      actions = [
        {
          label: '修改值',
          run: () => {
            props.controller.replace({
              ...route,
              stage: objectPropertyStage(definition),
            });
            setFocus(0);
          },
        },
        {
          label: route.dynamic ? '删除动态键' : '删除属性',
          status: 'error',
          run: () => {
            if (updateObjectProperty(property, undefined)) back();
          },
        },
      ];
      content = <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />;
    } else if (property !== undefined && suggestionMenu && suggestedScalar) {
      title = `选择${propertyTitle}`;
      description = suggestions.notice;
      help = '↑↓ 移动 · Enter 使用 · r 刷新建议 · Esc 取消';
      actions = suggestionActions(suggestedScalar, activeObjectDraft[property],
        (value) => { if (updateObjectProperty(property, value)) back(); }, () => {
          props.controller.replace({ ...route, stage: 'custom' });
          setFocus(0);
          setScrollOffset(0);
        });
      content = suggestionRows(actions);
    } else if (property !== undefined && suggestedScalar?.type === 'boolean' && route.stage === 'custom') {
      title = `选择${propertyTitle}`;
      actions = [true, false].map((value) => ({
        label: value ? '开启' : '关闭', selected: activeObjectDraft[property] === value,
        run: () => { if (updateObjectProperty(property, value)) back(); },
      }));
      content = <SemanticRows actions={actions} focus={focus} kind="choice" compact />;
    } else if (property !== undefined && definition && route.stage === 'choices') {
      title = `选择${propertyTitle}`;
      description = definition.type !== 'boolean' && definition.choices?.allowCustom
        ? '先选择插件提供的方案，也可以继续自定义。'
        : '只显示此属性允许的选择。';
      help = '↑↓ 移动 · Enter 使用 · Esc 取消';
      const current = activeObjectDraft[property];
      actions = definition.type === 'boolean'
        ? definition.choices
          ? [
              ...definition.choices.presets.map((preset) => ({
                label: `${preset.title}${preset.recommended ? '（推荐）' : ''}`,
                description: preset.description,
                selected: !activePropertySensitive && current === preset.value,
                run: () => { if (updateObjectProperty(property, preset.value)) back(); },
              })),
              ...(definition.choices.allowCustom
                ? [true, false]
                  .filter((value) => !definition.choices!.presets.some((preset) => preset.value === value))
                  .map((value) => ({
                    label: value ? '开启' : '关闭',
                    selected: !activePropertySensitive && current === value,
                    run: () => { if (updateObjectProperty(property, value)) back(); },
                  }))
                : []),
            ]
          : [true, false].map((value) => ({
              label: value ? '开启' : '关闭',
              selected: !activePropertySensitive && current === value,
              run: () => { if (updateObjectProperty(property, value)) back(); },
            }))
        : [
            ...(definition.choices?.presets ?? []).map((preset) => ({
              label: `${preset.title}${preset.recommended ? '（推荐）' : ''}`,
              description: preset.description,
              selected: !activePropertySensitive && configValuesEqual(current, preset.value),
              run: () => { if (updateObjectProperty(property, preset.value)) back(); },
            })),
            ...(definition.choices?.allowCustom ? [{
              label: '自定义',
              run: () => {
                props.controller.replace({ ...route, stage: 'custom' });
                setFocus(0);
              },
            }] : []),
          ];
      content = <SemanticRows actions={[...actions]} focus={focus} kind="choice" compact={policy.mode === 'compact'} />;
    } else if (property !== undefined && definition && (definition.type === 'array' || definition.type === 'object')) {
      title = `编辑${propertyTitle}`;
      description = '确认后更新当前对象草稿；Esc 取消此属性的全部修改。';
      help = '↑↓ 移动 · Enter 编辑 · a 操作 · c 使用 · Esc 取消';
      content = <ConfigLeafEditor key={`${snapshot.router.currentFrameId}:${property}`}
        definition={definition} value={activeObjectDraft[property]} propertyKey={property}
        formatIssue={nestedArray ? (issue, item) => formatNestedIssue(issue,
          [...activeFieldPath, property, ...(item === undefined ? [] : [item])]) : undefined}
        referenceContext={referenceContext} referenceNotice={referenceNotice}
        initialDraft={referenceLeafDrafts.current.get(snapshot.router.currentFrameId)}
        onOpenReferenceSource={openReferenceSource}
        columns={size.columns} rowBudget={pageActionBudget(1)} active={!overlay && !tooSmall && !busy}
        error={inputError} onDraftChange={setNestedPropertyRevision}
        onCancel={() => { referenceLeafDrafts.current.delete(snapshot.router.currentFrameId); back(); }}
        onConfirm={(value) => { if (!updateObjectProperty(property, value)) return false;
          referenceLeafDrafts.current.delete(snapshot.router.currentFrameId); back(); return true; }} />;
    } else if (property !== undefined && definition) {
      title = activePropertySensitive ? '输入敏感值' : `输入${propertyTitle}`;
      description = inputError ?? (activePropertySensitive ? '输入已隐藏。' : suggestions.notice ?? definition.description ?? '按 Enter 使用输入值。');
      help = '输入 · Enter 使用 · Ctrl-U 清空输入 · Esc 取消';
      content = <InputCard focused title={<InputDisplay value={inputValue} sensitive={activePropertySensitive} columns={Math.max(8, size.columns - 8)} />} description={description} status={inputError ? 'error' : undefined} />;
    }
  } else if (route.name === 'configUnavailable') {
    const unavailablePluginName = plugin?.displayName ?? route.pluginId.split('/').at(-1) ?? route.pluginId;
    const unavailableSourceId = plugin?.sourceId ?? route.pluginId.split('/')[0] ?? '当前来源';
    breadcrumb = `${unavailablePluginName} / 设置`;
    context = '暂时不可编辑';
    const diagnostic = configUnavailableDiagnostic(route);
    if (showTechnical) readingText = diagnosticDetailText(diagnostic);
    const invalidLayer = (route.invalidStores?.length ?? 0) > 0;
    const canRecoverSource = configUnavailableCanRecoverSource(route);
    title = diagnostic.title;
    description = '';
    const resetProfiles: ConfigProfileKey[] = route.diagnosticCode === 'configValidationMemoryExhausted' ? []
      : [route.layer?.profile ?? 'common'];
    actions = [
      ...resetProfiles.flatMap((profile) => {
        const availability = configResetAvailability[profile];
        return availability?.exists && availability.resettable !== false
          ? [{
              label: `重置${configLayerLabel({ profile })}`,
              description: '清除当前设置中的覆盖值；损坏的文档按恢复规则处理。',
              status: 'error' as const,
              run: () => beginReview({
                kind: 'configReset', pluginId: route.pluginId, scope: 'user',
                ...configReadOptions({ profile, context: route.layer?.context }),
                ...(availability.state === 'invalid' ? { expectedStoreState: 'invalid' as const } : {}),
              }),
            }]
          : [];
      }),
      ...(!invalidLayer && canRecoverSource ? [
        { label: '修复插件来源', description: `检查并恢复 ${unavailableSourceId}；完成后返回当前设置位置。`,
          run: () => props.controller.beginConfigSourceRecovery(unavailableSourceId) },
      ] : []),
      { label: showTechnical ? '返回问题摘要' : '技术详情', description: '查看脱敏错误代码和阶段', run: () => toggleTechnical() },
      { role: 'navigation' as const, label: '返回', run: back },
    ];
    const unsupportedRows = resetProfiles.filter((profile) => configResetAvailability[profile]?.resettable === false)
      .map((profile) => <StaticRow key={`unsupported-reset:${profile}`}
        title={`${configLayerLabel({ profile })}不能自动重置：特殊节点，请手动移动`}
        status="warning" compact />);
    const technicalPageRows = responsiveBudget(2, 4);
    if (showTechnical && !invalidLayer) {
      referenceDetailPagination = {
        total: diagnosticDetailLines(diagnostic, size.columns - 6).length,
        pageRows: technicalPageRows,
      };
      help = '←→ 或 PgUp/PgDn 阅读技术字段 · ↑↓ 移动 · Enter 选择 · Esc 返回';
    }
    const unavailableActionViewport = actionViewport(actions, true, focus, scrollOffset,
      pageActionBudget(technicalPageRows + 6 + unsupportedRows.length));
    content = invalidLayer
      ? <Box flexDirection="column">
          <SectionCard title="不可读取的设置层">
            {(route.invalidStores ?? []).map((store) => <StaticRow
              key={store.scope}
              title={store.scope === 'user' ? '个人默认设置' : '当前项目设置'}
              meta="需要重置或手动移开"
              status="warning"
              compact
            />)}
          </SectionCard>
          {showTechnical ? <TechnicalDetails>
            {(route.invalidStores ?? []).flatMap((store) => [
              <StaticRow key={store.scope} title={scopeLabel(store.scope)} meta={store.code} compact />,
              <StaticRow key={`${store.scope}:path`} title="path summary" meta={store.pathSummary} compact />,
            ])}
            <StaticRow title="stage" meta={safeDiagnosticCode(route.diagnosticStage, 'read-config')} compact />
          </TechnicalDetails> : null}
          {unsupportedRows}
          <SemanticRows actions={actions} focus={focus} kind="action" compact />
        </Box>
      : <Box flexDirection="column"><DiagnosticSummary diagnostic={diagnostic} technical={showTechnical}
          columns={size.columns} offset={showTechnical ? batchTargetOffset : undefined}
          limit={showTechnical ? technicalPageRows : undefined} compact={policy.mode === 'compact'} />
        {unsupportedRows}<SemanticRows actions={actions} focus={focus} kind="action"
          compact={showTechnical || policy.mode === 'compact'}
          offset={showTechnical ? unavailableActionViewport.offset : undefined}
          limit={showTechnical ? unavailableActionViewport.limit : undefined} /></Box>;
  } else if (route.name === 'sourceList') {
    breadcrumb = '插件来源';
    title = '插件来源';
    description = '单个来源失败不会阻止其他来源继续工作。';
    context = `${props.controller.listSources().length} 个来源`;
    help = '↑↓ 移动 · Enter 打开 · Esc 返回';
    const allSources = props.controller.listSources();
    const sourceKinds = new Set(allSources.map((source) =>
      props.controller.getConfiguredSource(source.id)?.type
        ?? props.controller.getSourceOverview(source.id).detail?.type));
    const hasTypeTabs = sourceKinds.has('git') && sourceKinds.has('path');
    const sourceType = hasTypeTabs ? snapshot.router.current.context.sourceTypeTab ?? 'all' : 'all';
    const visibleSources = matchingSources(props.controller, query, sourceType);
    moveSourceType = hasTypeTabs ? (direction) => {
      const tabs = ['all', 'git', 'path'] as const;
      const index = tabs.indexOf(sourceType);
      const next = tabs[(index + direction + tabs.length) % tabs.length]!;
      const nextSources = matchingSources(props.controller, query, next);
      const focusedId = actions[focus]?.actionId;
      const retained = nextSources.findIndex((source) => `source:${source.id}` === focusedId);
      props.controller.updatePageContext({ sourceTypeTab: next });
      setFocus(retained >= 0 ? retained : Math.min(focus, Math.max(0, nextSources.length - 1)));
      setScrollOffset(0);
    } : undefined;
    actions = visibleSources.map((source) => {
        const overview = props.controller.getSourceOverview(source.id);
        const generation = props.controller.getCatalogGeneration(source.id);
        const freshness = props.controller.getCatalogFreshness(source.id);
        const configured = props.controller.getConfiguredSource(source.id);
        const health = generation?.state !== undefined && generation.state !== 'ready'
          ? 'unavailable' as const
          : overview.health?.state ?? source.state;
        const presentation = catalogSourceListPresentation({
          freshness,
          activeVersion: generation?.active?.catalogVersion,
          health,
          primary: source.primary,
        });
        const transport = overview.detail?.type === 'path' ? '本地'
          : configured?.type === 'git'
            && (configured.url.startsWith('git@') || configured.url.startsWith('ssh://'))
            ? 'SSH' : 'HTTPS';
        const policy = overview.detail?.type === 'path' ? 'Path'
          : overview.detail?.refPolicy === 'explicit'
            ? `固定 ${sourceRefSummary(overview.detail.explicitRef ?? overview.detail.requestedRef)}`
            : `通道 ${sourceRefSummary(overview.detail?.requestedRef)}`;
        const version = `${generation?.active?.catalogVersion ?? '未启用'}${freshness?.candidate?.catalogVersion
          ? `→${freshness.candidate.catalogVersion}` : ''}`;
        const available = generation?.state === 'ready' || health === 'ready';
        const unavailable = health === 'unavailable' || health === 'error' || health === 'recovery';
        return {
          actionId: `source:${source.id}`,
          label: source.id,
          description: sourceLocationSummary(overview.detail?.type ?? 'git', overview.detail?.locationSummary),
          sourceLabel: policy,
          meta: `当前 ${version} · ${source.count === undefined ? '插件数未知' : `${source.count} 个插件`} · ${relativeCheckTime(freshness?.checkedAt)}`,
          tags: <Box>
            <Text color={tuiTheme.colors.muted}>[{source.primary ? '主来源' : transport}] </Text>
            <StatusBadge items={[{ key: 'health', label: available ? '可用' : unavailable ? '不可用' : '未确认',
              symbol: available ? '✓' : unavailable ? '!' : '?', status: available ? 'success' : unavailable ? 'warning' : 'muted' }]} />
            {freshness && freshness.state !== 'current' && freshness.state !== 'fixed'
              ? <Text color={tuiTheme.colors.accent}> [{freshness.state === 'updateAvailable' ? '↑ ' : ''}{presentation.label}]</Text>
              : null}
          </Box>,
          status: presentation.status,
          run: () => go({ name: 'sourceDetail', sourceId: source.id }),
        };
      });
    bottomActions = [
      { label: '＋ 添加来源', description: 'Git 仓库或本地目录', run: beginAddSource },
      {
        actionId: 'source-check-all', label: '检查全部来源 [r]',
        description: '并行检查各来源；必要时完整验证；结果不会自动启用待检查版本',
        run: () => props.controller.recheckAllCatalogSources(),
      },
      { label: 'Catalog 本地存储', description: '检查占用和预览安全清理', run: () => go({ name: 'catalogStoreOverview' }) },
    ];
    help = '↑↓ 移动 · Enter 打开 · Esc 返回';
    const sourceCount = actions.length;
    actions = [...actions, ...bottomActions];
    content = <Box flexDirection="column">
      <QueryHeader width={size.columns - 2}
        tabs={hasTypeTabs ? { label: '类型', currentId: sourceType, items: [
          { id: 'all', label: '全部', count: matchingSources(props.controller, query, 'all').length },
          { id: 'git', label: 'Git', count: matchingSources(props.controller, query, 'git').length },
          { id: 'path', label: '本地', count: matchingSources(props.controller, query, 'path').length },
        ] } : undefined}
        search={{ value: query, placeholder: '名称或地址', input: searchFocus
          ? <InputDisplay value={query} cursor={searchCursor} columns={querySearchWidth(size.columns - 2)} /> : undefined }} />
      {sourceCount === 0 && allSources.length > 0
        ? <Text color={tuiTheme.roles.secondary}>当前条件无匹配；搜索和类型保持原样。</Text> : null}
      <SequenceRows actions={actions} itemCount={sourceCount} focus={focus}
        scrollOffset={scrollOffset} columns={size.columns - 2}
        rowBudget={pageActionBudget(1 + Number(hasTypeTabs) + Number(sourceCount === 0 && allSources.length > 0))}
        compact={policy.mode === 'compact'} cards inactive={searchFocus} />
    </Box>;
  } else if (route.name === 'catalogStoreOverview') {
    breadcrumb = '插件来源 / 本地存储';
    title = 'Catalog 本地存储';
    description = '检查可重建的本地目录版本，并只清理已确认的安全项目。';
    help = '↑↓ 移动 · Enter 选择 · Esc 返回';
    const totals = catalogStoreStatus?.totals;
    const sizeText = totals?.reclaimableBytes === null
      ? '大小未知'
      : totals ? `${totals.reclaimableBytes} bytes` : '正在检查';
    actions = [
      {
        actionId: 'catalog-store-prune-preview',
        label: '预览安全清理',
        description: totals ? `${totals.reclaimableEntries} 个可回收项 · ${sizeText}` : '先读取当前存储状态',
        ...(totals && totals.reclaimableEntries > 0
          ? { run: () => beginReview({ kind: 'catalogStorePrune' }) }
          : { disabled: catalogStoreError ? '当前无法读取本地存储' : totals ? '没有可回收项' : '正在检查' }),
      },
      { actionId: 'catalog-store-rules', label: '查看保留规则', description: '了解哪些目录会保留，以及旧版本何时可以清理', run: () => go({ name: 'catalogStoreRules' }) },
      { actionId: 'catalog-store-refresh', label: '重新检查', description: '重新读取当前本地存储', run: () => setCatalogStoreRefresh((value) => value + 1) },
      { role: 'navigation' as const, actionId: 'catalog-store-back', label: '返回来源列表', run: back },
    ];
    content = <Box flexDirection="column">
      {catalogStoreError
        ? <Callout status="warning" title="本地存储检查失败" description="未执行删除。请检查 Catalog 配置和本地存储后重试。" />
        : totals
          ? <StatusCard title="存储概览" status={catalogStoreStatus?.ok ? 'success' : 'warning'}>
              <StaticRow title="全部项目" meta={`${totals.entries}`} compact />
              <StaticRow title="可回收项目" meta={`${totals.reclaimableEntries}`} compact />
              <StaticRow title="预计可回收大小" meta={sizeText} compact />
            </StatusCard>
          : <StatusCard title="正在检查本地存储" status="info"><StaticRow title="读取当前项目和保留原因" compact /></StatusCard>}
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />
    </Box>;
  } else if (route.name === 'catalogStoreRules') {
    breadcrumb = '插件来源 / 本地存储 / 保留规则';
    title = '安全清理规则';
    description = policy.mode === 'compact'
      ? '' : '清理前会再次检查每个项目，只删除能够确认安全的旧内容。';
    actions = [
      { actionId: 'catalog-store-rules-technical', label: showTechnical ? '隐藏技术详情' : '技术详情', run: () => toggleTechnical() },
      { role: 'navigation' as const, actionId: 'catalog-store-rules-back', label: '返回存储概览', run: back },
    ];
    if (showTechnical) readingText = [
      '锁 · AW_HOME 写锁内重新检查',
      '正式目录版本 · 非 Active 项保留 30 天',
      'staging、replacement、delete claim · 保留 24 小时',
      'quarantine · 保留 24 小时；对应正式目录版本必须完整健康',
      '保留节点 · foreign、符号链接、unsafe、损坏或未知项目',
    ].join('\n');
    content = <Box flexDirection="column">
      {!showTechnical ? <>
      <SectionCard title="始终保留 · 当前使用的目录不会删除">
        <StaticRow title="不属于 AW、无法确认安全或仍在使用的内容会保留" status="muted" compact />
      </SectionCard>
      <SectionCard title="满足时间和完整验证后可回收">
        <StaticRow title="旧版本满足保留期限后才清理" compact />
        <StaticRow title="未完成的下载或替换内容至少保留 24 小时" compact />
        <StaticRow title="隔离内容至少保留 24 小时" compact />
        <StaticRow title="对应正式版本完整可用后才清理" compact />
      </SectionCard>
      </> : null}
      {readingText !== undefined
        ? readingPage(readingText, size.columns - 2, Math.max(1, pageActionBudget(5) - 1)) : null}
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />
    </Box>;
  } else if (route.name === 'sourceDetail') {
    const overview = props.controller.getSourceOverview(route.sourceId);
    const detail = overview.detail;
    const generation = props.controller.getCatalogGeneration(route.sourceId);
    const freshness = props.controller.getCatalogFreshness(route.sourceId);
    const activeVersion = generation?.active?.catalogVersion;
    const candidateVersion = freshness?.candidate?.catalogVersion;
    const generationState = generation?.state ?? (generation?.active ? 'ready' : 'unavailable');
    const combinedRepairAndMismatch = generationState === 'repairRequired'
      && generation?.configMismatch === true;
    const logicalIdentityChanged = generation?.errorCode === 'catalogLogicalIdentityChanged';
    const activationBlocked = props.controller.catalogSourceRecoveryBlockReason();
    const generationMissingCount = generation?.compatibility?.state === 'unsupported'
      ? generation.compatibility.missingCapabilities.length : undefined;
    const freshnessMissingCount = freshness?.missingCapabilities?.length;
    breadcrumb = `插件来源 / ${route.sourceId}`;
    context = detail?.type === 'path' ? '本地目录' : 'Git';
    title = route.sourceId;
    description = generationState === 'incompatible'
      ? generationMissingCount && generationMissingCount > 0
        ? `当前目录版本与 AW 不兼容；缺少 ${generationMissingCount} 项功能支持。`
        : '当前目录版本与 AW 不兼容；所需功能无法确认。'
      : freshness?.state === 'incompatible'
      ? generationState === 'repairRequired'
        ? `待检查版本需要升级 AW 或修改来源后才能使用；损坏的当前启用版本仍可按旧版本精确修复。`
        : activeVersion && generationState === 'ready'
        ? freshnessMissingCount && freshnessMissingCount > 0
          ? `当前 AW 缺少 ${freshnessMissingCount} 项待检查版本所需功能；当前目录版本 ${activeVersion} 仍可浏览和使用。`
          : `待检查版本所需功能无法确认；已验证的当前目录版本 ${activeVersion} 仍可浏览和使用。`
        : freshnessMissingCount && freshnessMissingCount > 0
          ? `当前 AW 缺少 ${freshnessMissingCount} 项待检查版本所需功能；这个来源没有已验证可用的目录版本。`
          : '待检查版本所需功能无法确认；这个来源没有已验证可用的目录版本。'
      : freshness?.state === 'checkFailed' && activeVersion && generationState === 'ready'
      ? `更新检查失败，但当前目录版本 ${activeVersion} 仍可浏览和使用。`
      : freshness?.state === 'updateAvailable' && generationState === 'ready'
        ? `当前使用 ${activeVersion ?? '未启用'}；待检查版本 ${candidateVersion ?? '未知'} 可更新。`
        : freshness?.state === 'localChangesAvailable' && generationState === 'ready'
          ? '本地插件目录内容已变化；确认前仍使用当前启用版本。'
          : activeVersion && generationState === 'ready' ? `当前使用目录版本 ${activeVersion}。`
      : generationState === 'stateInvalid' ? '目录版本状态无效。确认恢复后可以重新启用这个来源。'
        : generationState === 'repairRequired' ? combinedRepairAndMismatch
          ? '当前目录版本损坏，且来源配置已变化。验证待检查版本后可精确修复同一版本，或明确切换到新版本。'
          : '当前目录版本缺失或损坏。可在这里精确修复。'
        : generationState === 'configMismatch' ? '来源配置与当前启用版本不一致。可验证待检查版本并切换。'
          : logicalIdentityChanged ? '来源发布身份已变化；旧 Active 是否仍可用需要单独验证。请编辑来源，或移除后重新添加。'
            : '来源没有可用的启用版本。可在这里取得并启用。';
    help = '↑↓ 移动 · Enter 选择 · Esc 返回';
    if (policy.mode === 'compact') description = '';
    const generationAction: ActionItem[] = logicalIdentityChanged ? []
      : generationState === 'incompatible' ? [{
          actionId: 'source-view-incompatible',
          label: '查看不兼容详情',
          description: '显示所需和缺少的功能支持',
          status: 'error',
          run: () => go({ name: 'sourceTechnical', sourceId: route.sourceId }),
        }]
      : generationState === 'repairRequired' ? [{
          actionId: 'source-repair',
          label: '重新下载旧版本并精确修复',
          description: '使用当前启用版本的精确提交；成功后保持此版本',
          disabled: activationBlocked ? `请先处理：${sourceOperationBlockLabel(activationBlocked)}` : undefined,
          run: () => beginReview({
            kind: 'catalogGeneration',
            action: 'repair',
            sourceId: route.sourceId,
          }),
        }, ...(freshness?.state === 'incompatible' ? [] : [{
          actionId: 'source-replace-damaged',
          label: '使用待检查版本替换损坏版本',
          description: '旧版本无法取得时使用；进入独立影响确认',
          disabled: activationBlocked ? `请先处理：${sourceOperationBlockLabel(activationBlocked)}` : undefined,
          run: () => beginReview({
            kind: 'catalogGeneration',
            action: 'replaceDamaged',
            sourceId: route.sourceId,
          }),
        }])]
      : freshness?.state === 'incompatible' && generationState !== 'ready' ? []
      : generationState !== 'ready' ? [{
          actionId: 'source-activate',
          label: generationState === 'stateInvalid' ? '恢复状态并启用'
              : generationState === 'configMismatch' ? '验证并切换' : '获取并启用',
          description: '先准备只读的待检查版本确认；确认后才切换当前版本',
          disabled: activationBlocked ? `请先处理：${sourceOperationBlockLabel(activationBlocked)}` : undefined,
          run: () => beginReview({
            kind: 'catalogGeneration',
            action: generationState === 'stateInvalid' ? 'recoverState'
              : generationState === 'configMismatch' ? 'update' : 'activate',
            sourceId: route.sourceId,
          }),
        }]
        : freshness?.state === 'updateAvailable' || freshness?.state === 'localChangesAvailable'
          ? [{
              actionId: 'source-update',
              status: 'info',
              label: freshness.state === 'localChangesAvailable'
                ? '应用本地内容变化' : `更新到 ${candidateVersion ?? '待检查版本'}`,
              description: '进入确认；确认前不会切换当前版本',
              disabled: activationBlocked ? `请先处理：${sourceOperationBlockLabel(activationBlocked)}` : undefined,
              run: () => beginReview({ kind: 'catalogGeneration', action: 'update', sourceId: route.sourceId }),
            }]
          : freshness?.state === 'versionConflict'
            || freshness?.state === 'rollbackDetected'
            || freshness?.state === 'incompatible'
            ? [{
                actionId: 'source-view-version-problem',
                label: freshness.state === 'versionConflict' ? '查看版本冲突'
                  : freshness.state === 'rollbackDetected' ? '查看回退详情' : '查看不兼容详情',
                description: '普通更新已阻止；当前启用版本保持不变',
                status: 'error',
                run: () => go({ name: 'sourceTechnical', sourceId: route.sourceId }),
              }]
            : [{
                actionId: 'source-check',
                label: freshness?.state === 'checking' ? '正在检查' : '检查来源 [r]',
                description: '检查这个来源；检测到变化或异常时完整验证',
                disabled: freshness?.state === 'checking' ? '检查正在进行' : undefined,
                run: () => props.controller.recheckCatalogSource(route.sourceId),
              }];
    const managementActions: ActionItem[] = [
      { actionId: 'source-settings', label: '来源设置', description: '下载方式、版本、自动检查和高级地址目录', run: () => openSourceEdit(route.sourceId) },
      ...(generationState === 'incompatible'
        || (freshness?.state === 'incompatible' && generationState !== 'ready') ? [] : [{
        actionId: 'source-set-primary',
        label: generationState === 'ready' ? '设为主来源' : '启用并设为主来源',
        description: generationState === 'ready' ? '只改变默认插件来源' : '先启用确认的待检查版本，再设为主来源',
        disabled: detail?.primary ? '当前已经是主来源'
          : logicalIdentityChanged ? '请编辑来源，或移除后重新添加' : undefined,
        run: () => generationState === 'ready'
          ? beginReview({ kind: 'sourceMutation', action: 'setPrimary', sourceId: route.sourceId, changes: [{ title: '主来源', before: snapshot.viewModel?.sourceTabs.find((source) => source.primary)?.id, after: route.sourceId }] })
          : beginReview({
              kind: 'catalogGeneration',
              action: generationState === 'stateInvalid' ? 'recoverState'
                : generationState === 'repairRequired' && !combinedRepairAndMismatch ? 'repair'
                : generationState === 'configMismatch' || combinedRepairAndMismatch ? 'update' : 'activate',
              sourceId: route.sourceId,
              setPrimaryAfterActivation: true,
            }),
      }]),
      { actionId: 'source-remove', label: '移除来源', description: '移除来源配置', status: 'error', disabled: props.controller.listSources().length <= 1 ? '至少保留一个来源' : detail?.primary ? '主来源不能直接移除' : undefined, run: () => beginReview({ kind: 'sourceMutation', action: 'remove', sourceId: route.sourceId, changes: [{ title: `移除来源 ${route.sourceId}` }] }) },
      { actionId: 'source-technical', label: '技术详情', description: '查看脱敏错误代码和当前版本证据', run: () => go({ name: 'sourceTechnical', sourceId: route.sourceId }) },
      ...(freshness?.operationRecordId ? [{
        actionId: 'source-check-diagnostic',
        label: '查看检查诊断与报告',
        description: `安全记录 ${freshness.operationRecordId}`,
        run: () => go({ name: 'operationDiagnostic', recordId: freshness.operationRecordId! }),
      }] : []),
      ...(generationState !== 'ready'
        || freshness?.state === 'updateAvailable'
        || freshness?.state === 'localChangesAvailable'
        || freshness?.state === 'versionConflict'
        || freshness?.state === 'rollbackDetected'
        || freshness?.state === 'incompatible' ? [{
        actionId: 'source-check',
        label: freshness?.state === 'checking' ? '正在检查' : '检查来源 [r]',
        description: '检查这个来源；检测到变化或异常时完整验证',
        disabled: freshness?.state === 'checking' ? '检查正在进行' : undefined,
        run: () => props.controller.recheckCatalogSource(route.sourceId),
      }] : []),
    ];
    const sourcePrimaryAction: ActionItem[] = generationAction.length === 0 ? [] : [{
      ...generationAction[0]!,
      ...(generationState === 'repairRequired' || generationState === 'stateInvalid'
        || generationState === 'unavailable'
        ? {
            label: '恢复来源',
            description: generationState === 'repairRequired'
              ? '优先取得当前版本并精确修复；不会自动切换版本'
              : '取得并验证可用目录后再启用',
            status: 'warning' as const,
          }
        : {}),
    }];
    const configuredSource = props.controller.getConfiguredSource(route.sourceId);
    const transport = detail?.type === 'path' ? '本地目录'
      : configuredSource?.type === 'git'
        && (configuredSource.url.startsWith('git@') || configuredSource.url.startsWith('ssh://'))
        ? 'SSH' : 'HTTPS';
    const versionPolicy = detail?.type === 'path' ? 'Path · 当前本地内容'
      : detail?.refPolicy === 'cliChannel' ? `跟随 AW 通道 · ${sourceRefSummary(detail.requestedRef)}`
        : `固定 ref · ${sourceRefSummary(detail?.explicitRef ?? detail?.requestedRef)}`;
    const sourceCount = snapshot.viewModel?.sourceTabs.find((source) => source.id === route.sourceId)?.count;
    const checkAction: ActionItem = {
      actionId: 'source-check',
      label: freshness?.state === 'checking' ? '正在检查' : '检查来源 [r]',
      description: '检查这个来源；检测到变化或异常时完整验证；不会自动启用更新',
      disabled: freshness?.state === 'checking' ? '检查正在进行' : undefined,
      run: () => props.controller.recheckCatalogSource(route.sourceId),
    };
    const viewPluginsAction: ActionItem = {
        actionId: 'source-view-plugins',
        label: '查看此来源插件',
        description: sourceCount === undefined ? '插件数未知' : `${sourceCount} 个插件`,
        run: () => go({ name: 'pluginList', mode: 'browse', sourceId: route.sourceId }),
      };
    const healthyWithoutUpdate = generationState === 'ready'
      && (freshness?.state === 'current' || freshness?.state === 'fixed');
    actions = [
      ...(healthyWithoutUpdate ? [viewPluginsAction] : []),
      ...sourcePrimaryAction,
      ...(sourcePrimaryAction.some((action) => action.actionId === 'source-check')
        ? [] : [checkAction]),
      ...(healthyWithoutUpdate ? [] : [viewPluginsAction]),
      managementActions[0]!,
      managementActions.find((action) => action.actionId === 'source-remove')!,
      {
        actionId: 'source-more',
        label: '更多操作',
        description: '替换候选、主来源和技术详情',
        run: () => go({ name: 'sourceMore', sourceId: route.sourceId }),
      },
    ];
    const freshnessLabel = freshness?.state === 'checkFailed' && generationState !== 'ready'
      ? '检查失败' : catalogSourceFreshnessLabel(freshness);
    const sourceStateLabel = generationState === 'ready' ? '来源可用'
      : generationState === 'repairRequired' ? '来源目录损坏，当前无法使用'
        : generationState === 'incompatible' ? '当前 AW 无法使用这个目录版本'
          : generationState === 'configMismatch' ? '来源设置与当前目录不一致'
            : generationState === 'stateInvalid' ? '来源状态需要恢复'
              : '来源尚未启用';
    const sourceFacts: SourceDetailFacts = {
      sourceId: route.sourceId, primary: detail?.primary ?? false,
      address: sourceLocationSummary(detail?.type ?? 'git', detail?.locationSummary),
      transport, versionPolicy, currentVersion: activeVersion, candidateVersion,
      pluginCount: sourceCount,
      state: { label: sourceStateLabel, status: generationState === 'ready' ? 'success' : 'warning' },
      check: { label: freshnessLabel, time: relativeCheckTime(freshness?.checkedAt) },
    };
    title = '';
    context = '来源详情';
    if (generationState === 'ready' && freshness?.state !== 'checkFailed'
      && freshness?.state !== 'incompatible') description = undefined;
    actions.unshift({ actionId: 'source-information', label: '来源信息', run: () => setFocus(1) });
    const focusedSourceDescription = actions[focus]?.disabled ?? actions[focus]?.description;
    const sourceDescriptionLines = focusedSourceDescription
      ? wrapConsoleText(focusedSourceDescription, size.columns - 2) : [];
    const sourceActionDescriptionLines = sourceDescriptionLines;
    const cardWidth = size.columns - 2;
    const sourceLayout = sourceDetailCardLayout(sourceFacts, cardWidth);
    const lineLimit = Math.max(1, pageActionBudget(sourceActionDescriptionLines.length + 2) - 4);
    const lineOffset = Math.min(batchTargetOffset, Math.max(0, sourceLayout.factRows - lineLimit));
    entityCardNavigation = { itemCount: 1, factRows: [sourceLayout.factRows], lineLimit };
    const sourceCardHeight = entityCardWindowHeight(sourceLayout, lineOffset, lineLimit);
    currentActionViewportLineBudget = Math.max(1,
      pageActionBudget(sourceCardHeight + sourceActionDescriptionLines.length));
    const detailMenuViewport = actionViewport(actions, true, focus, scrollOffset,
      currentActionViewportLineBudget);
    help = focus === 0
      ? '↑↓ 浏览信息 · PgUp/PgDn 翻信息 · a 选择动作 · Enter 选择动作 · Esc 返回'
      : '↑↓ 选择动作 · a 查看信息 · Enter 选择 · Esc 返回';
    content = <Box flexDirection="column">
      <SourceDetailCard facts={sourceFacts} width={cardWidth} focused={focus === 0}
        lineOffset={lineOffset} lineLimit={lineLimit} />
      <SemanticRows actions={actions} focus={focus} kind="action" compact
        offset={Math.max(1, detailMenuViewport.offset)}
        limit={Math.max(0, detailMenuViewport.limit - Number(detailMenuViewport.offset === 0))} />
      {sourceActionDescriptionLines.map((line, index) =>
        <Text key={index} color={tuiTheme.colors.muted}>{line}</Text>)}
    </Box>;
  } else if (route.name === 'sourceMore') {
    const overview = props.controller.getSourceOverview(route.sourceId);
    const detail = overview.detail;
    const generation = props.controller.getCatalogGeneration(route.sourceId);
    const freshness = props.controller.getCatalogFreshness(route.sourceId);
    const generationState = generation?.state ?? (generation?.active ? 'ready' : 'unavailable');
    const combinedRepairAndMismatch = generationState === 'repairRequired'
      && generation?.configMismatch === true;
    const logicalIdentityChanged = generation?.errorCode === 'catalogLogicalIdentityChanged';
    const activationBlocked = props.controller.catalogSourceRecoveryBlockReason();
    const blocked = activationBlocked ? `请先处理：${sourceOperationBlockLabel(activationBlocked)}` : undefined;
    breadcrumb = `插件来源 / ${route.sourceId} / 更多处理方式`;
    title = '管理来源';
    description = '选择精确操作。每个写入动作都会进入独立确认。';
    help = '↑↓ 移动 · Enter 选择 · Esc 返回';
    actions = [
      ...(generationState === 'repairRequired' ? [{
        label: '重新下载旧版本并精确修复',
        description: '使用当前启用版本的精确提交；成功后保持此版本',
        disabled: blocked,
        run: () => beginReview({ kind: 'catalogGeneration', action: 'repair', sourceId: route.sourceId }),
      }, ...freshness?.state === 'incompatible' ? [] : [{
        label: '使用待检查版本替换损坏版本',
        description: '旧版本无法取得时使用；这会进入独立风险确认',
        disabled: blocked,
        run: () => beginReview({ kind: 'catalogGeneration', action: 'replaceDamaged', sourceId: route.sourceId }),
      }]] : []),
      ...(generationState !== 'ready' && generationState !== 'repairRequired'
        && generationState !== 'incompatible' && !logicalIdentityChanged ? [{
        label: generationState === 'stateInvalid' ? '恢复状态并启用'
          : generationState === 'configMismatch' ? '验证并切换' : '获取并启用',
        description: '先准备只读候选；确认后才切换当前目录版本',
        disabled: blocked,
        run: () => beginReview({
          kind: 'catalogGeneration',
          action: generationState === 'stateInvalid' ? 'recoverState'
            : generationState === 'configMismatch' ? 'update' : 'activate',
          sourceId: route.sourceId,
        }),
      }] : []),
      ...(generationState === 'ready'
        && (freshness?.state === 'updateAvailable' || freshness?.state === 'localChangesAvailable') ? [{
        label: freshness.state === 'localChangesAvailable' ? '应用本地内容变化'
          : `更新到 ${freshness.candidate?.catalogVersion ?? '待检查版本'}`,
        description: '确认前不会切换当前版本',
        disabled: blocked,
        run: () => beginReview({ kind: 'catalogGeneration', action: 'update', sourceId: route.sourceId }),
      }] : []),
      {
        label: generationState === 'ready' ? '设为主来源' : '启用并设为主来源',
        description: generationState === 'ready' ? '只改变默认插件来源' : '启用已验证候选后改变默认来源',
        disabled: detail?.primary ? '当前已经是主来源'
          : logicalIdentityChanged ? '请编辑来源，或移除后重新添加' : blocked,
        run: () => generationState === 'ready'
          ? beginReview({ kind: 'sourceMutation', action: 'setPrimary', sourceId: route.sourceId,
              changes: [{ title: '主来源', before: snapshot.viewModel?.sourceTabs.find((source) => source.primary)?.id, after: route.sourceId }] })
          : beginReview({
              kind: 'catalogGeneration',
              action: generationState === 'stateInvalid' ? 'recoverState'
                : generationState === 'repairRequired' && !combinedRepairAndMismatch ? 'repair'
                  : generationState === 'configMismatch' || combinedRepairAndMismatch ? 'update' : 'activate',
              sourceId: route.sourceId,
              setPrimaryAfterActivation: true,
            }),
      },
      { label: '移除来源', description: '检查当前、历史和未知引用后再确认', status: 'error',
        disabled: props.controller.listSources().length <= 1 ? '至少保留一个来源'
          : detail?.primary ? '主来源不能直接移除' : undefined,
        run: () => beginReview({ kind: 'sourceMutation', action: 'remove', sourceId: route.sourceId,
          changes: [{ title: `移除来源 ${route.sourceId}` }] }) },
      { label: freshness?.state === 'checking' ? '正在检查' : '检查来源 [r]',
        description: '检查这个来源；检测到变化或异常时完整验证；不会自动启用更新',
        disabled: freshness?.state === 'checking' ? '检查正在进行' : undefined,
        run: () => props.controller.recheckCatalogSource(route.sourceId) },
      { label: '技术详情', description: '查看脱敏错误代码和版本证据',
        run: () => go({ name: 'sourceTechnical', sourceId: route.sourceId }) },
      ...(freshness?.operationRecordId ? [{
        label: '查看检查诊断与报告',
        description: `安全记录 ${freshness.operationRecordId}`,
        run: () => go({ name: 'operationDiagnostic', recordId: freshness.operationRecordId! }),
      }] : []),
    ];
    const viewport = actionViewport(actions, policy.mode === 'compact', focus, scrollOffset, pageActionBudget(1));
    content = <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={viewport.offset} limit={viewport.limit} />;
  } else if (route.name === 'sourceTechnical') {
    const diagnostic = resolveSourceTechnicalDiagnostic(route.sourceId);
    readingText = diagnosticDetailText(diagnostic);
    breadcrumb = `插件来源 / ${route.sourceId} / 技术详情`;
    title = '来源技术诊断';
    description = '';
    help = '←→ 或 PgUp/PgDn 翻页 · Esc 返回';
    actions = [
      { label: '返回来源详情', run: back },
    ];
    content = <Box flexDirection="column">
      {readingPage(readingText, size.columns - 2, Math.max(1, pageActionBudget(4) - 1))}
      <SemanticRows actions={actions} focus={focus} kind="action" compact />
    </Box>;
  } else if (route.name === 'sourceAdd' && sourceDraft?.owner === route.owner) {
    breadcrumb = sourceDraft.mode === 'add' ? '插件来源 / 添加' : `插件来源 / ${sourceDraft.sourceId} / 编辑`;
    const stepLabel = { type: '第 1 步，共 6 步', id: '第 2 步，共 6 步', location: '第 3 步，共 6 步', refPolicy: '第 4 步，共 6 步', ref: '第 5 步，共 6 步', subdir: '可选高级步骤' }[route.step];
    context = stepLabel;
    help = route.step === 'type' || route.step === 'refPolicy'
      ? '↑↓ 移动 · Enter 继续 · Esc 返回' : '输入 · Enter 继续 · Esc 返回';
    if (route.step === 'type') {
      title = '选择来源类型'; description = '来源类型创建后不能修改。';
      const selectType = (type: SourceDraft['type']): void => {
        setSourceDraft({ ...sourceDraft, type });
        setDirty(true);
        go({ name: 'sourceAdd', step: sourceDraft.sourceId ? 'location' : 'id', owner: route.owner });
      };
      actions = [
        { label: 'Git 仓库', description: '使用现有自动检查默认值；可在修改汇总前单独更改', run: () => selectType('git') },
        { label: '本地目录', description: '使用现有自动检查默认值；可在修改汇总前单独更改', run: () => selectType('path') },
      ]; content = <SemanticRows actions={[...actions]} focus={focus} kind="choice" compact={policy.mode === 'compact'} />;
    } else if (route.step === 'refPolicy') {
      title = '选择版本来源'; description = '选择稳定版、预览版，或指定一个版本。';
      const useRefPreset = async (refPolicy: SourceDraft['refPolicy'], ref: string): Promise<void> => {
        const next = { ...sourceDraft, refPolicy, ref };
        setSourceDraft(next);
        setDirty(true);
        if (route.returnToDraft) acceptSourceFieldAndBack();
        else go({ name: 'sourceAdd', step: 'subdir', owner: route.owner });
      };
      actions = [
        { label: '自动选择', description: `跟随当前 AW 使用${snapshot.cliChannel === 'beta' ? '预览版' : '稳定版'}目录`, selected: sourceDraft.refPolicy === 'cliChannel', run: () => { const policy = catalogRefPolicyForPreset('followCli')!; return useRefPreset(policy.type, ''); } },
        { label: '稳定版', description: '使用稳定发布的插件目录', selected: sourceDraft.refPolicy === 'explicit' && sourceDraft.ref === CATALOG_LATEST_REF, run: () => { const policy = catalogRefPolicyForPreset('release')!; return useRefPreset(policy.type, policy.type === 'explicit' ? policy.ref : ''); } },
        { label: '预览版', description: '使用预览发布的插件目录', selected: sourceDraft.refPolicy === 'explicit' && sourceDraft.ref === CATALOG_BETA_REF, run: () => { const policy = catalogRefPolicyForPreset('beta')!; return useRefPreset(policy.type, policy.type === 'explicit' ? policy.ref : ''); } },
        { label: '指定版本', description: '输入分支名、标签或完整提交标识', selected: sourceDraft.refPolicy === 'explicit' && sourceDraft.ref !== CATALOG_LATEST_REF && sourceDraft.ref !== CATALOG_BETA_REF, run: () => {
          if (route.returnToDraft) props.controller.replace({ name: 'sourceAdd', step: 'ref', owner: route.owner, returnToDraft: true });
          else go({ name: 'sourceAdd', step: 'ref', owner: route.owner });
        } },
      ]; content = <Box flexDirection="column">
        <Text color={tuiTheme.colors.muted}>自动选择：当前 AW 使用{snapshot.cliChannel === 'beta' ? '预览版' : '稳定版'}目录</Text>
        <SemanticRows actions={actions} focus={focus} kind="choice" compact={policy.mode === 'compact'} />
      </Box>;
    } else {
      title = route.step === 'id' ? '输入来源 ID' : route.step === 'location' ? `输入 ${sourceDraft.type === 'git' ? 'Git URL' : '绝对路径'}` : route.step === 'ref' ? '输入固定 Git 引用' : '输入 Catalog 子目录';
      description = route.step === 'subdir' ? '仓库根目录是 Catalog 时保持为空。' : '输入会在继续前按来源规范验证。';
      const displayedInput = route.step === 'location' && sourceDraft.type === 'git' && sourceInput
        ? projectCatalogSourceLocation(sourceInput)
        : route.step === 'location' && sourceDraft.type === 'path'
          ? privatePathInput(sourceInput)
          : sourceInput;
      content = <InputCard focused title={<InputDisplay value={displayedInput} columns={Math.max(8, size.columns - 8)} />} description={sourceInputError ?? (route.step === 'location' && sourceDraft.type === 'path' ? '已隐藏父目录；Backspace 仍会编辑原始输入。' : '按 Enter 继续。')} status={sourceInputError ? 'error' : undefined} />;
    }
  } else if (route.name === 'sourceEdit') {
    const detail = props.controller.getSourceOverview(route.sourceId).detail;
    const activeDraft = route.owner && sourceDraft?.owner === route.owner ? sourceDraft : undefined;
    const startDraftField = (step: 'location' | 'refPolicy' | 'subdir'): void => {
      let draft = activeDraft;
      if (!draft) {
        const source = props.controller.getConfiguredSource(route.sourceId);
        if (!source) return;
        const owner = `source-update:${route.sourceId}:${Date.now()}`;
        draft = sourceDraftFromSource(source, owner);
        setSourceDraft(draft);
        props.controller.replace({ name: 'sourceEdit', sourceId: route.sourceId, owner });
      }
      go({ name: 'sourceAdd', step, owner: draft.owner, returnToDraft: true });
    };
    const draft = activeDraft;
    breadcrumb = `插件来源 / ${route.sourceId} / 编辑`;
    title = draft?.mode === 'add' ? `检查新来源 ${draft.sourceId}` : `编辑 ${route.sourceId}`;
    description = '在一个草稿中修改来源设置，最后查看修改汇总。';
    const locationSummary = draft
      ? projectCatalogSourceLocation(draft.location)
      : detail?.locationSummary ?? '不可用';
    const configuredSource = props.controller.getConfiguredSource(route.sourceId);
    const currentLocation = draft?.location
      ?? (configuredSource?.type === 'git' ? configuredSource.url : undefined);
    const officialTransport = currentLocation === OFFICIAL_CATALOG_SOURCE_URL ? 'HTTPS'
      : currentLocation === OFFICIAL_CATALOG_SOURCE_SSH_URL ? 'SSH' : undefined;
    const catalogSubdir = draft ? draft.subdir : detail?.subdir;
    actions = [
      ...(route.sourceId === 'official' && officialTransport ? [{
        label: '下载方式',
        meta: officialTransport,
        description: officialTransport === 'HTTPS'
          ? '默认方式；无需预先配置 SSH 密钥'
          : '适合已配置 GitHub SSH 访问的用户',
        run: () => {
          const active = draft ?? (configuredSource
            ? sourceDraftFromSource(configuredSource, `source-update:${route.sourceId}:${Date.now()}`)
            : undefined);
          if (!active) return;
          setSourceTransportOverlay({ owner: active.owner });
          setOverlayFocus(officialTransport === 'HTTPS' ? 0 : 1);
        },
      }] : [{ label: draft?.type === 'path' || detail?.type === 'path' ? '本地目录' : 'Git 仓库地址', meta: locationSummary, run: () => startDraftField('location') }]),
      ...(draft?.type === 'git' || !draft && detail?.type === 'git' ? [
        { label: '版本引用', meta: draft ? draft.refPolicy === 'explicit' ? `固定：${draft.ref}` : '跟随 AW 版本通道' : detail?.refPolicy === 'explicit' ? `固定：${detail.explicitRef}` : '跟随 AW 版本通道', run: () => startDraftField('refPolicy') },
        { label: '高级：Catalog 子目录', meta: catalogSubdir === '' || catalogSubdir === undefined
          ? '仓库根目录' : catalogSubdir, run: () => startDraftField('subdir') },
      ] : []),
      { label: '自动检查更新', meta: (draft?.autoCheck ?? detail?.autoCheck) ? '已开启' : '已关闭', selected: draft?.autoCheck ?? detail?.autoCheck, run: () => {
        if (!draft) {
          const source = props.controller.getConfiguredSource(route.sourceId);
          if (!source) return;
          const owner = `source-update:${route.sourceId}:${Date.now()}`;
          const next = sourceDraftFromSource(source, owner);
          next.autoCheck = !next.autoCheck;
          setSourceDraft(next);
          setDirty(true);
          props.controller.replace({ name: 'sourceEdit', sourceId: route.sourceId, owner });
          return;
        }
        setSourceDraft({ ...draft, autoCheck: !draft.autoCheck });
        setDirty(true);
      } },
      { label: '查看修改汇总', description: draft && sourceDraftChanges(draft).length > 0 ? `${sourceDraftChanges(draft).length} 项未保存` : '尚无修改', disabled: draft && sourceDraftChanges(draft).length > 0 ? undefined : '请先修改来源设置', status: 'success', run: () => {
        if (!draft) return;
        setFocus(0);
        beginSourceReview(draft, false);
      } },
    ];
    content = <Box flexDirection="column"><SectionCard title="当前设置" compact={policy.mode === 'compact'}>
      <StaticRow title="来源类型" meta={(draft?.type ?? detail?.type) === 'git' ? 'Git 仓库' : '本地目录'} compact />
    </SectionCard><SemanticRows actions={actions} focus={sourceTransportOverlay ? -1 : focus} kind="section" compact={policy.mode === 'compact'} /></Box>;
  } else if (route.name === 'sourceSave' && sourceDraft?.owner === route.owner) {
    const changes = sourceDraftChanges(sourceDraft);
    if (route.view === 'changes') {
      readingText = changeDetailText(changes);
      const pageRows = Math.max(1, Math.min(
        responsiveBudget(5, 10),
        pageActionBudget(5) - 1,
      ));
      breadcrumb = `插件来源 / ${sourceDraft.sourceId} / 完整变化`;
      title = '完整来源变化';
      description = '逐项显示修改前和修改后的完整值。';
      help = '←→ 或 PgUp/PgDn 阅读 · ↑↓ 移动 · Enter 选择 · Esc 返回修改汇总';
      actions = [
        { label: '返回修改汇总', run: back },
      ];
      content = <Box flexDirection="column">
        {readingPage(readingText, size.columns - 2, pageRows)}
        <SemanticRows actions={actions} focus={focus} kind="action" compact />
      </Box>;
    } else {
    const savedSource = props.controller.getConfiguredSource(sourceDraft.sourceId);
    const protocolOnly = changes.length === 1 && changes[0]?.title === 'Git 仓库地址'
      && savedSource?.type === 'git'
      && (savedSource.url === OFFICIAL_CATALOG_SOURCE_URL
        || savedSource.url === OFFICIAL_CATALOG_SOURCE_SSH_URL)
      && (sourceDraft.location === OFFICIAL_CATALOG_SOURCE_URL
        || sourceDraft.location === OFFICIAL_CATALOG_SOURCE_SSH_URL);
    breadcrumb = `插件来源 / ${sourceDraft.sourceId} / 修改汇总`;
    context = `${changes.length} 项未保存`;
    title = sourceDraft.mode === 'add' ? `保存新来源 ${sourceDraft.sourceId}？` : `保存 ${sourceDraft.sourceId} 的修改？`;
    description = '选择是否在保存后验证候选并启用。保存成功与启用成功会分别报告。';
    actions = [
      ...(protocolOnly ? [] : [{ label: '保存并启用', description: '保存来源配置，再验证并切换当前目录版本', status: 'success' as const, run: () => beginSourceReview(sourceDraft, true) }]),
      { label: protocolOnly ? '只保存下载方式' : '只保存', description: '只保存来源配置；当前目录版本保持不变', status: protocolOnly ? 'success' : undefined, run: () => beginSourceReview(sourceDraft, false) },
      ...(protocolOnly ? [{ label: '保存并启用', description: '保存后验证并切换当前目录版本', run: () => beginSourceReview(sourceDraft, true) }] : []),
      { label: '阅读完整来源变化', description: '分页查看每项修改前和修改后的完整值', run: () => {
        setBatchTargetOffset(0);
        go({ ...route, view: 'changes' });
      } },
      { label: '返回修改', run: back },
    ];
    const sourceSummaryLimit = 1;
    const visibleChanges = changes.slice(0, sourceSummaryLimit);
    const sourceSaveActionViewport = actionViewport(actions, policy.mode === 'compact', focus,
      scrollOffset, pageActionBudget(3 + visibleChanges.length * 2));
    const changeSectionTitle = visibleChanges.length < changes.length
      ? `来源变化 · 显示 ${visibleChanges.length}/${changes.length}（另 ${changes.length - visibleChanges.length} 项）`
      : '来源变化';
    content = <Box flexDirection="column"><SectionCard title={changeSectionTitle} compact={policy.mode === 'compact'}>
      {visibleChanges.map((change) => <ReviewChangeRow key={change.title} title={`~ ${change.title}`} value={`${change.before ?? '未设置'} → ${change.after}`} compact />)}
    </SectionCard><SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'}
      offset={sourceSaveActionViewport.offset} limit={sourceSaveActionViewport.limit} /></Box>;
    }
  } else if (route.name === 'scriptTimeout' && pendingReviewIntent) {
    breadcrumb = '高级选项 / 安装前检查脚本';
    context = '毫秒';
    title = '设置脚本超时';
    description = `输入 ${SCRIPT_TIMEOUT_MIN_MS}–${SCRIPT_TIMEOUT_MAX_MS} 毫秒。默认 ${SCRIPT_TIMEOUT_DEFAULT_MS} 毫秒。`;
    help = '输入 · Enter 应用并重新显示操作汇总 · Ctrl-U 清空 · Esc 取消';
    content = <Box flexDirection="column">
      <InputCard focused title={<InputDisplay value={scriptTimeoutInput} columns={Math.max(8, size.columns - 8)} />} description={scriptTimeoutError ?? '此值只用于本次操作汇总。'} status={scriptTimeoutError ? 'error' : undefined} />
    </Box>;
  } else if (route.name === 'sourceRemoveBlocked') {
    breadcrumb = `插件来源 / ${route.sourceId} / 移除`;
    context = '已阻止'; title = `无法移除 ${route.sourceId}`;
    description = sourceReferenceSummary?.inventoryComplete === false ? '引用清单不完整，不能把未知引用当作零。' : '仍有内容依赖这个来源。';
    actions = [{ label: sourceDependenciesExpanded ? '收起依赖内容' : '查看依赖内容', description: '只显示插件、来源、平台、位置和类别聚合', run: () => {
      setSourceDependenciesExpanded((value) => !value);
      setBatchTargetOffset(0);
    } }, { role: 'navigation' as const, label: '返回来源详情', run: back }];
    const countLabel = (value: number | undefined, unit: string): string => value === undefined ? '未知' : `${value} ${unit}`;
    const referenceLimit = Math.max(1, pageActionBudget(12));
    const references = sourceReferenceSummary?.dependencies ?? [];
    if (sourceDependenciesExpanded) readingText = references.map((dependency) =>
      `${dependency.category} · ${dependency.pluginId ?? dependency.sourceId ?? '身份未知'} · ${dependency.platform ? platformLabel(dependency.platform) : ''}${dependency.scope ? ` · ${scopeLabel(dependency.scope)}` : ''}`).join('\n');
    const referencePage = pagedItems(references.length, referenceLimit);
    const visibleReferences = references.slice(referencePage.offset, referencePage.offset + referenceLimit);
    if (sourceDependenciesExpanded && references.length > referenceLimit) {
      referenceDetailPagination = { total: references.length, pageRows: referenceLimit };
      help = '←→ 查看全部引用 · ↑↓ 移动 · Enter 选择 · Esc 返回';
    }
    content = <Box flexDirection="column">
      <Callout status="error" title={sourceReferenceSummary?.inventoryComplete === false ? '引用清单不完整' : '发现活动引用'} />
      <SectionCard title={sourceDependenciesExpanded ? '引用内容' : '引用汇总'}>
        {!sourceDependenciesExpanded ? <>
          <StaticRow title="安装位置" meta={countLabel(sourceReferenceSummary?.installationCount, '个')} />
          <StaticRow title="插件设置" meta={countLabel(sourceReferenceSummary?.configCount, '份')} />
          <StaticRow title="生命周期意图" meta={countLabel(sourceReferenceSummary?.lifecycleCount, '项')} />
          <StaticRow title="Marketplace" meta={countLabel(sourceReferenceSummary?.marketplaceCount, '个')} />
        </> : null}
        {sourceDependenciesExpanded ? visibleReferences.map((dependency, index) => <StaticRow key={`${dependency.category}:${dependency.pluginId ?? dependency.sourceId ?? referencePage.offset + index}`} title={`${dependency.category} · ${dependency.pluginId ?? dependency.sourceId ?? '身份未知'}`} meta={`${dependency.platform ? platformLabel(dependency.platform) : ''}${dependency.scope ? ` · ${scopeLabel(dependency.scope)}` : ''}`} />) : null}
        {sourceDependenciesExpanded && referencePage.pageCount > 1
          ? <Pager page={referencePage.page} pageCount={referencePage.pageCount} columns={size.columns - 6} /> : null}
      </SectionCard>
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />
    </Box>;
  } else if (route.name === 'issueList') {
    const issues = props.controller.listUserIssues();
    breadcrumb = '需要处理';
    context = issues.length > 0 ? `${issues.length} 项` : '没有问题';
    title = issues.length > 0 ? '需要处理' : '当前没有需要处理的问题';
    description = issues.length > 0
      ? '选择一个问题，查看影响和真实可用的处理路径。'
      : '当前状态检查没有发现需要处理的安装、来源或设置问题。';
    if (issues.length === 0) {
      actions = [
        { role: 'navigation', label: '返回首页', run: () => requestSessionNavigation('home') },
        { label: '浏览插件', run: () => go({ name: 'pluginList', mode: 'browse' }) },
      ];
    } else {
      actions = issues.map((entry) => ({
        label: entry.category.startsWith('dependency')
          ? `${props.controller.getPluginOverview(entry.pluginId ?? '')?.displayName ?? entry.pluginId ?? entry.title}${entry.platform ? ` · ${platformLabel(entry.platform)}` : ''}`
          : entry.title,
        description: entry.category.startsWith('dependency')
          ? `${props.controller.getPluginOverview(entry.dependencyPluginId ?? '')?.displayName ?? entry.dependencyPluginId ?? entry.explanation} · ${entry.impact[0] ?? ''}`
          : `${entry.explanation} · ${entry.impact[0] ?? ''}`,
        status: 'error' as const,
        run: () => entry.category === 'dependencyStillRequired' && entry.pluginId
          ? go({ name: 'pluginDependencies', pluginId: entry.pluginId, view: 'removeBlocked',
              ...(entry.platform ? { platform: entry.platform } : {}),
              ...(entry.scope ? { scope: entry.scope } : {}) })
          : go({ name: 'issueDetail', issueId: entry.issueId }),
      }));
    }
    const viewport = actionViewport(actions, policy.mode === 'compact', focus, scrollOffset, responsiveBudget(8, 12));
    if (issues.length === 0) {
      content = <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={viewport.offset} limit={viewport.limit} />;
    } else {
      const groupCounts = new Map<UserIssueViewModel['group'], number>();
      for (const issueEntry of issues) {
        groupCounts.set(issueEntry.group, (groupCounts.get(issueEntry.group) ?? 0) + 1);
      }
      const visibleGroups: Array<{
        group: UserIssueViewModel['group'];
        startIndex: number;
        actions: ActionItem[];
      }> = [];
      const visibleEnd = Math.min(actions.length, viewport.offset + viewport.limit);
      for (let index = viewport.offset; index < visibleEnd; index += 1) {
        const group = issues[index]!.group;
        const currentGroup = visibleGroups.at(-1);
        if (!currentGroup || currentGroup.group !== group) {
          visibleGroups.push({ group, startIndex: index, actions: [actions[index]!] });
        } else currentGroup.actions.push(actions[index]!);
      }
      content = <Box flexDirection="column">{visibleGroups.map((group) => <SectionCard
        key={`${group.group}:${group.startIndex}`}
        title={issueGroupLabel(group.group)}
        meta={`${groupCounts.get(group.group) ?? group.actions.length} 项`}
        compact={policy.mode === 'compact'}
      >
        <SemanticRows
          actions={group.actions}
          focus={focus - group.startIndex}
          kind="task"
          compact={policy.mode === 'compact'}
        />
      </SectionCard>)}</Box>;
    }
  } else if (route.name === 'issueDetail' && issue) {
    breadcrumb = `需要处理 / ${issue.pluginId ?? issue.sourceId ?? issue.entity.id}`;
    context = issue.platform ? `${platformLabel(issue.platform)}${issue.scope ? ` · ${scopeLabel(issue.scope)}` : ''}` : issue.sourceId;
    title = issue.title;
    description = issue.explanation;
    const runIssueAction = async (entry: UserIssueActionViewModel): Promise<void> => {
      const intent = issueWriteIntent(issue, entry);
      if (intent) {
        await beginReview(intent);
        return;
      }
      if (entry.id === 'refreshSource' && issue.sourceId) go({ name: 'sourceDetail', sourceId: issue.sourceId });
      else if (entry.id === 'retryLater') go({ name: 'issueList' });
      else if (entry.id === 'editSource' && issue.sourceId) go(issue.entity.kind === 'source'
        ? { name: 'sourceEdit', sourceId: issue.sourceId }
        : { name: 'sourceDetail', sourceId: issue.sourceId });
      else if (entry.id === 'reAddSource' && issue.sourceId) beginIssueSourceAdd(issue.sourceId);
      else if (entry.id === 'viewSourceChange' && issue.sourceId) go({ name: 'sourceTechnical', sourceId: issue.sourceId });
      else if (entry.id === 'openConfig' && issue.pluginId) {
        openIssueConfig(issue, issue.pluginId);
      }
      else if (entry.id === 'viewDependencies' && issue.pluginId) {
        go({ name: 'pluginDependencies', pluginId: issue.pluginId });
      }
      else if (entry.id === 'viewDependencyIssue' && entry.pluginId) {
        const dependencyIssue = props.controller.listUserIssues().find((candidate) =>
          issueMatchesTarget(candidate, entry.pluginId!, issue.dependencyPlatform, issue.dependencyScope)
          && candidate.issueId !== issue.issueId);
        if (dependencyIssue) go({ name: 'issueDetail', issueId: dependencyIssue.issueId });
        else if (!showTechnical) toggleTechnical();
      }
      else toggleTechnical();
    };
    const issueHasTechnicalDetails = Boolean(issue.diagnostic.technical);
    actions = issue.actions.filter((entry) => entry.id !== 'viewTechnical' || issueHasTechnicalDetails).map((entry) => ({
      label: entry.id === 'viewTechnical' && showTechnical ? '返回问题摘要' : entry.label,
      description: entry.description,
      status: entry.id === 'remove'
        || entry.id === 'keepUserScope' || entry.id === 'keepProjectScope' ? 'error' as const : undefined,
      run: () => runIssueAction(entry),
    }));
    const issueDetailRows = diagnosticDetailLines(issue.diagnostic, size.columns - 6).length;
    if (showTechnical) readingText = diagnosticDetailText(issue.diagnostic);
    const issueDetailPageRows = policy.mode === 'compact'
      ? 1
      : Math.max(1, responsiveBudget(1, 4));
    if (showTechnical && issueDetailRows > issueDetailPageRows) {
      referenceDetailPagination = { total: issueDetailRows, pageRows: issueDetailPageRows };
      help = '←→ 或 PgUp/PgDn 阅读全部技术字段 · ↑↓ 移动 · Enter 选择 · Esc 返回';
    }
    const issuePlugin = issue.pluginId ? props.controller.getPluginOverview(issue.pluginId) : undefined;
    const issueOverview = issue.pluginId ? props.controller.getPluginDependencyOverview(issue.pluginId) : undefined;
    const issueDiagnosticSummary = <DiagnosticSummary
      diagnostic={issue.diagnostic}
      columns={size.columns}
      technical={showTechnical}
      offset={showTechnical ? batchTargetOffset : undefined}
      limit={showTechnical ? issueDetailPageRows : undefined}
      compact={policy.mode === 'compact' || issue.category.startsWith('dependency')
        || issue.category === 'scopeConflict'}
    />;
    const issueActionViewport = actionViewport(actions, policy.mode === 'compact', focus, scrollOffset, pageActionBudget(6));
    if (showTechnical) {
      const technicalActionViewport = actionViewport(actions, true, focus, scrollOffset,
        pageActionBudget(issueDetailPageRows + 6));
      content = <Box flexDirection="column">
        {issueDiagnosticSummary}
        <SemanticRows actions={actions} focus={focus} kind="action" compact
          offset={technicalActionViewport.offset} limit={technicalActionViewport.limit} />
      </Box>;
    } else if (issue.category === 'dependencyStillRequired' && issuePlugin) {
      const blockingDependents = issue.platform && issue.scope
        ? props.controller.getBlockingDependents(issuePlugin.pluginId, issue.platform, issue.scope)
        : issueOverview?.dependents ?? [];
      title = `无法移除 ${issuePlugin.displayName}`;
      description = '仍有插件依赖它。没有提供危险绕过操作。';
      actions = [
        { label: '查看完整依赖关系', run: () => go({ name: 'pluginDependencies', pluginId: issuePlugin.pluginId }) },
        { label: '返回插件详情', run: () => go({ name: 'pluginDetail', pluginId: issuePlugin.pluginId }) },
        ...(issueHasTechnicalDetails ? [{ label: showTechnical ? '隐藏技术详情' : '技术详情', run: () => toggleTechnical() }] : []),
      ];
      const dependencyBlockedViewport = policy.mode === 'compact' && showTechnical
        ? { offset: Math.min(Math.max(0, focus - 1), Math.max(0, actions.length - 2)), limit: 2 }
        : actionViewport(actions, policy.mode === 'compact', focus, scrollOffset, pageActionBudget(4));
      content = <Box flexDirection="column">{issueDiagnosticSummary}{showTechnical ? null : <SectionCard title="使用这个依赖的插件">{blockingDependents.map((dependent) => <StaticRow key={dependent.pluginId} title={dependent.displayName} meta={dependentTargetLabel(dependent)} />)}</SectionCard>}<SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={dependencyBlockedViewport.offset} limit={dependencyBlockedViewport.limit} /></Box>;
    } else if ((issue.category === 'dependencyMissing' || issue.category === 'dependencyNotReady') && issuePlugin) {
      const dependencyName = issue.dependencyPluginId
        ? props.controller.getPluginOverview(issue.dependencyPluginId)?.displayName ?? issue.dependencyPluginId
        : '必需依赖';
      const dependencyTarget = [
        issue.dependencyPlatform ? platformLabel(issue.dependencyPlatform) : undefined,
        issue.dependencyScope ? scopeLabel(issue.dependencyScope) : undefined,
      ].filter((entry): entry is string => Boolean(entry)).join(' · ');
      content = <Box flexDirection="column">
        {issueDiagnosticSummary}
        {!showTechnical && policy.mode !== 'compact' ? <StatusCard status="warning" title={dependencyName} description="受影响的依赖目标">
          <StaticRow title={issuePlugin.displayName} description="受影响的根插件" meta={issue.platform && issue.scope ? `${platformLabel(issue.platform)} · ${scopeLabel(issue.scope)}` : undefined} />
          {dependencyTarget ? <StaticRow title="依赖目标" meta={dependencyTarget} status="warning" /> : null}
        </StatusCard> : null}
        <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />
      </Box>;
    } else if (issue.category === 'dependencyTargetUnsupported' && issuePlugin) {
      const issueScope = issue.scope ?? scope;
      const compatible = props.controller.listInstallTargets(issuePlugin.pluginId, issueScope)
        .filter((entry) => entry.compatible);
      title = `无法添加到 ${issue.platform ? platformLabel(issue.platform) : '所选目标平台'}`;
      description = issue.dependencyPluginId
        ? `${props.controller.getPluginOverview(issue.dependencyPluginId)?.displayName ?? issue.dependencyPluginId} 不支持所选目标平台，因此完整插件计划不能运行。`
        : '完整插件计划不支持所选目标平台。';
      actions = [
        ...compatible.map((entry) => ({ label: `只添加到 ${platformLabel(entry.platform)}`, description: '返回目标平台页并使用完整依赖检查', run: () => {
          setScope(issueScope);
          setSelectedTargets([entry.platform]);
          props.controller.beginInstallFlow(issuePlugin.pluginId, issueScope);
          props.controller.setInstallPlatforms([entry.platform]);
          go({ name: 'installTargets', pluginId: issuePlugin.pluginId });
        } })),
        { label: '返回调整目标平台', run: () => {
          setScope(issueScope);
          setSelectedTargets([]);
          props.controller.beginInstallFlow(issuePlugin.pluginId, issueScope);
          go({ name: 'installTargets', pluginId: issuePlugin.pluginId });
        } },
        { label: '查看依赖关系', run: () => go({ name: 'pluginDependencies', pluginId: issuePlugin.pluginId }) },
        ...(issueHasTechnicalDetails ? [{ label: showTechnical ? '隐藏技术详情' : '技术详情', run: () => toggleTechnical() }] : []),
      ];
      const unsupportedTargetViewport = policy.mode === 'compact' && showTechnical
        ? { offset: Math.min(Math.max(0, focus - 1), Math.max(0, actions.length - 2)), limit: 2 }
        : actionViewport(actions, policy.mode === 'compact', focus, scrollOffset, pageActionBudget(6));
      content = <Box flexDirection="column">{issueDiagnosticSummary}<SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={unsupportedTargetViewport.offset} limit={unsupportedTargetViewport.limit} /></Box>;
    } else if (issue.category === 'dependencyGraphInvalid') {
      title = `暂时无法添加 ${issuePlugin?.displayName ?? issue.pluginId ?? '插件'}`;
      description = '来源中的依赖关系无效或安装记录不能安全验证。没有修改任何安装。';
      const sourceId = issue.sourceId;
      if (sourceId) {
        actions = [
          { label: '查看来源问题', description: '进入来源页并重新检查 Catalog', run: () => go({ name: 'sourceDetail', sourceId }) },
          ...actions,
        ];
      }
      content = <Box flexDirection="column">{issueDiagnosticSummary}<SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} /></Box>;
    } else {
      const hasRecoveryEvidence = issue.category === 'sourceIdentityChanged'
        || issue.placements || issue.requiredFields;
      const recoveryRows = <>{issue.category === 'sourceIdentityChanged' ? <StaticRow title="来源身份已变化；请确认变更或恢复原来源。" status="warning" compact /> : null}{issue.placements ? <StaticRow title="位置" meta={issue.placements.map(scopeLabel).join('、')} compact /> : null}{issue.requiredFields ? <StaticRow title="字段" meta={sanitizeDiagnosticText(issue.requiredFields.map((field) => field.title).join('、'))} compact /> : null}</>;
      content = <Box flexDirection="column">{issueDiagnosticSummary}{!showTechnical && hasRecoveryEvidence
        ? policy.mode === 'compact' ? recoveryRows : <SectionCard title="恢复证据">{recoveryRows}</SectionCard>
        : null}<SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} offset={issueActionViewport.offset} limit={issueActionViewport.limit} /></Box>;
    }
  } else if (route.name === 'operationHistory') {
    const records = snapshot.operationHistorySummaries;
    breadcrumb = '操作记录';
    context = `本次会话 · ${records.length} 项`;
    title = records.length === 0 ? '还没有操作记录' : '最近操作';
    description = records.length === 0
      ? '完成操作或遇到问题后，安全摘要会保留在这里。'
      : '记录只包含安全摘要，不携带可重放的确认票据。';
    actions = records.length === 0
      ? [{ label: '返回首页', run: () => requestSessionNavigation('home') }]
      : [
          ...records.map((record) => ({
            label: record.message,
            description: `${operationHistoryState(record).label} · ${record.diagnosticCount} 项安全诊断`,
            meta: operationHistoryMeta(record),
            status: operationHistoryState(record).status,
            run: () => go({ name: 'operationDiagnostic', recordId: record.recordId }),
          })),
          { role: 'navigation' as const, label: '返回上一页', run: back },
        ];
    const viewport = actionViewport(
      actions,
      policy.mode === 'compact',
      focus,
      scrollOffset,
      pageActionBudget(4),
    );
    content = <Box flexDirection="column">
      <StatusCard
        status={records.some((record) => record.state !== 'succeeded') ? 'warning' : 'success'}
        title={records.length === 0 ? '没有可回看的安全结果' : '操作结果与问题'}
        description="选择一项可查看完整安全详情或报告预览。"
        compact={policy.mode === 'compact'}
      />
      <SemanticRows
        actions={actions}
        focus={focus}
        kind="action"
        compact={policy.mode === 'compact'}
        offset={viewport.offset}
        limit={viewport.limit}
      />
    </Box>;
  } else if (route.name === 'operationDiagnostic') {
    const detail = props.controller.getOperationDiagnostic(route.recordId);
    breadcrumb = '操作记录 / 技术详情';
    context = '安全详情';
    title = detail ? '安全技术详情' : '操作记录已不可用';
    description = detail
      ? '可翻页查看所有目标、阶段、代码和已保留的安全原因。'
      : '这项会话记录已经不再可用。';
    const preview = detail ? props.controller.previewOperationReport(route.recordId) : undefined;
    const detailLineLimit = Math.max(1, pageActionBudget(policy.mode === 'compact' ? 1 : 5) - 1);
    if (detail) {
      readingText = operationDiagnosticText(detail);
    }
    actions = detail ? [
      preview
        ? { label: '预览安全报告', description: '确认内容后选择本地保存位置', run: () => go({ name: 'operationReportPreview', recordId: route.recordId }) }
        : { label: '报告当前不可用', disabled: '无法生成这项记录的报告' },
      { role: 'navigation' as const, label: '返回操作记录', run: back },
    ] : [{ role: 'navigation' as const, label: '返回操作记录', run: back }];
    const diagnosticActionViewport = actionViewport(actions, policy.mode === 'compact', focus, 0,
      policy.mode === 'compact' ? 2 : 3);
    content = detail && readingText !== undefined ? <Box flexDirection="column">
      {policy.mode === 'compact' ? null : <ResultCard status={operationHistoryState(detail.summary).status}
        title={detail.summary.message} meta={operationHistoryState(detail.summary).label} compact={false} />}
      <ContentViewport>{readingPage(readingText, size.columns - 2, detailLineLimit, 'scroll')}</ContentViewport>
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'}
        offset={diagnosticActionViewport.offset} limit={diagnosticActionViewport.limit} />
    </Box> : <Box flexDirection="column">
      <Callout status="warning" title="记录已不可用" description="返回操作记录后可查看仍在本次会话中的结果。" />
      <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />
    </Box>;
  } else if (route.name === 'operationReportPreview') {
    const preview = props.controller.previewOperationReport(route.recordId);
    breadcrumb = '操作记录 / 报告预览';
    context = '安全报告';
    title = reportSaveMode ? '选择报告保存位置' : preview ? '安全报告预览' : '报告已不可用';
    description = reportSaveMode
      ? '输入一个新的本地文件路径，然后按 Enter 保存。'
      : preview
        ? '保存前请确认报告内容。不会自动上传或发送。'
        : '这项会话报告已经不再可用。';
    if (reportSaveMode && preview) {
      help = 'Enter 保存 · Ctrl-U 清空输入 · Esc 返回报告预览';
      content = <Box flexDirection="column">
        <InputCard title="本地文件路径" focused compact={policy.mode === 'compact'}>
          <InputDisplay
            value={reportSavePath}
            placeholder="/tmp/aw-operation-report.md"
            columns={Math.max(12, size.columns - 10)}
          />
        </InputCard>
        {reportSaveError ? <Callout status="error" title="报告未保存" description={reportSaveError} compact={policy.mode === 'compact'} /> : null}
        <StaticRow title="仅保存当前预览中的安全内容。" status="muted" compact />
      </Box>;
    } else if (preview) {
      readingText = preview.content;
      const reportFeedbackVisible = Boolean(reportSaveResult || reportSaveError);
      const reportLineLimit = Math.max(1, pageActionBudget(
        (policy.mode === 'compact' ? 2 : 8)
          + (reportFeedbackVisible ? 4 : 0)) - 1);
      actions = [
        { label: '选择本地保存位置', description: '保存前输入明确的文件路径', run: () => {
          setReportSaveMode(true);
          setReportSaveError(undefined);
          setReportSaveResult(undefined);
        } },
        { label: '保存到临时目录', description: '使用唯一的临时文件名保存当前安全报告', run: () => {
          void props.controller.saveOperationReport(route.recordId).then(() => {
            setReportSaveResult('报告已保存到临时目录。');
            setReportSaveError(undefined);
          }).catch(() => {
            setReportSaveError('报告未保存。请检查保存位置后重试。');
          });
        } },
        { role: 'navigation' as const, label: '返回技术详情', run: back },
      ];
      const compactReportActions = policy.mode === 'compact' || reportFeedbackVisible;
      const reportActionLimit = policy.mode === 'compact' || reportFeedbackVisible ? 2 : 3;
      const reportActionOffset = Math.min(
        Math.max(0, focus - 1),
        Math.max(0, actions.length - reportActionLimit),
      );
      content = <Box flexDirection="column">
        {policy.mode === 'compact' ? null : <ResultCard status={preview.omitted ? 'warning' : 'info'}
          title="报告预览" description={preview.omitted ? '报告只包含已保留的安全内容。' : '报告只包含本页安全内容。'}
          meta={preview.fileName} compact={false} />}
        <ContentViewport>{readingPage(readingText, size.columns - 2, reportLineLimit, 'scroll')}</ContentViewport>
        {reportSaveResult ? <Callout status="success" title="报告已保存" description={reportSaveResult} compact={policy.mode === 'compact'} /> : null}
        {reportSaveError ? <Callout status="error" title="报告未保存" description={reportSaveError} compact={policy.mode === 'compact'} /> : null}
        <SemanticRows actions={actions} focus={focus} kind="action" compact={compactReportActions}
          offset={reportActionOffset} limit={reportActionLimit} />
      </Box>;
    } else {
      actions = [{ role: 'navigation' as const, label: '返回技术详情', run: back }];
      content = <Box flexDirection="column">
        <Callout status="warning" title="报告已不可用" description="返回技术详情后可查看仍在本次会话中的记录。" />
        <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />
      </Box>;
    }
  } else if (route.name === 'reviewPreparing' && snapshot.reviewPreparation) {
    const preparation = snapshot.reviewPreparation;
    const labels = preparation.operationKind === 'pluginWriteTask'
      ? ['插件任务', '正在准备任务影响确认']
      : preparation.operationKind === 'portableInstall'
      ? ['通用 Skills / 安装', '正在准备通用 Skills 安装确认']
      : preparation.operationKind === 'configSave' || preparation.operationKind === 'configSaveBatch'
        || preparation.operationKind === 'configReset'
        ? ['设置', '正在准备设置确认']
        : preparation.operationKind === 'sourceMutation' || preparation.operationKind === 'catalogGeneration'
          ? ['插件来源', '正在准备来源变更确认']
          : ['插件操作', '正在准备插件操作确认'];
    breadcrumb = `${labels[0]} / 准备确认`;
    context = '只读';
    title = preparation.state === 'failed' ? '无法准备确认信息' : labels[1]!;
    const refreshPreparation = preparation.operationKind === 'pluginWrite'
      && preparation.stages.some((stage) => stage.id === 'refresh');
    description = preparation.state === 'failed'
      ? preparation.message ?? '无法准备确认信息。请返回检查选择，或重试。'
      : refreshPreparation
        ? '先刷新相关来源的当前状态，再读取并验证新的同步计划；不会修改插件安装或设置。'
        : '这个阶段只读取和验证状态，不会修改任何安装或设置。';
    help = preparation.state === 'running'
      ? 'Esc 取消 · Ctrl-C 完成后退出'
      : '↑↓ 移动 · Enter 选择 · Esc 返回';
    actions = preparation.state === 'failed' ? [
      ...[...new Map((preparation.operationRecordId
        ? props.controller.getOperationDiagnostic(preparation.operationRecordId)?.diagnostics ?? []
        : []).flatMap((diagnostic) => diagnostic.stage === 'dependencyPlan'
          && diagnostic.target?.pluginId
          && props.controller.getPluginOverview(diagnostic.target.pluginId)
          ? [[`${diagnostic.target.pluginId}:${diagnostic.target.platform}`, diagnostic.target] as const]
          : [])).values()].map((target): ActionItem => ({
            label: `处理 ${props.controller.getPluginOverview(target.pluginId!)!.displayName}`,
            description: '查看这个依赖的问题和可用的恢复操作',
            run: () => go(target.platform === 'generic'
              ? { name: 'pluginDetail', pluginId: target.pluginId! }
              : { name: 'platform', pluginId: target.pluginId!, platform: target.platform }),
          })),
      { label: '重试', description: '重新读取和验证当前状态', run: () => {
        props.controller.retryReviewPreparation();
        setFocus(0);
        setScrollOffset(0);
      } },
      { label: '返回修改', run: back },
    ] : [];
    const stageState = (state: typeof preparation.stages[number]['state']): 'pending' | 'active' | 'complete' | 'error' =>
      state === 'running' ? 'active' : state === 'completed' ? 'complete' : state === 'failed' ? 'error' : 'pending';
    content = <Box flexDirection="column">
      <SectionCard title="准备步骤">
        {preparation.stages.map((stage) => <ProgressRow
          key={stage.id}
          title={stage.label}
          state={stageState(stage.state)}
          meta={stage.state === 'running' ? '进行中' : stage.state === 'completed' ? '完成' : stage.state === 'failed' ? '失败' : '未开始'}
          compact={policy.mode === 'compact'}
        />)}
      </SectionCard>
      {preparation.subject ? <StaticRow title="当前" meta={preparation.subject} status="muted" /> : null}
      {preparation.code && preparation.message
        ? <Callout status="error" title="确认信息未准备完成" description={preparation.message} /> : null}
      {showTechnical && preparation.code
        ? <TechnicalDetails><StaticRow title="failure code" meta={preparation.code} compact /></TechnicalDetails> : null}
      {actions.length > 0 ? <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} /> : null}
    </Box>;
  } else if (route.name === 'review' && snapshot.activeReview) {
    const review = snapshot.activeReview;
    readingText = [
      ...(review.operationKind === 'pluginWriteTask' && splitTaskReview
        ? splitTaskLines(splitTaskReview) : []),
      `${review.title} · ${review.subject.name}`,
      review.description,
      ...(review.equivalentCommand && !review.requiresConfirmation
        ? [`等价命令：${review.equivalentCommand}`] : []),
      ...(review.rootSummary ?? []).map((root) =>
        `${root.pluginId}${root.version ? ` · ${root.version}` : ''} · ${root.targets.map((target) => `${target.platform}/${target.scope}`).join('、')}`),
      ...review.changes.map((change) =>
        `${change.sourceId ? `${change.sourceId} · ` : ''}${reviewSymbol(change)} ${change.title}${change.description ? ` · ${change.description}` : ''}`),
      ...(review.technicalDetails ?? []),
      ...(review.confirmationDetails ?? []),
      ...(review.sharedImpact.warning ? [review.sharedImpact.warning] : []),
    ].join('\n');
    const technicalDetails = (review.technicalDetails ?? []).flatMap((detail) =>
      review.operationKind === 'catalogGeneration' && detail.startsWith('引用影响：')
        ? wrapConsoleText(detail, Math.max(20, size.columns - 10))
        : [detail]);
    const catalogReferenceDetailOffset = review.operationKind === 'catalogGeneration'
      ? technicalDetails.findIndex((detail) => detail.startsWith('引用影响：'))
      : -1;
    const portableUserConfirmation = review.operationKind === 'portableInstall'
      && snapshot.portableDraft?.scope === 'user';
    const requiresIndependentConfirmation = review.requiresConfirmation || portableUserConfirmation;
    const installReviewPluginId = pendingReviewIntent?.kind === 'pluginWrite'
      && pendingReviewIntent.action === 'install'
      ? pendingReviewIntent.pluginId
      : review.pluginAction === 'install' ? snapshot.installPlacementDraft?.pluginId : undefined;
    const batchReview = review.operationKind === 'pluginWriteBatch';
    const taskReview = review.operationKind === 'pluginWriteTask';
    const exactProjectSyncReview = batchReview && review.pluginAction === 'sync'
      && review.changes.some((change) => change.group === 'requested'
        && change.description?.includes('当前项目'));
    const projectPreApplyConfirmation = review.changes.some((change) =>
      change.kind === 'warning' && change.title.endsWith('当前项目同步目标将运行 preApply'));
    breadcrumb = `${review.subject.name} / ${review.title}`;
    title = `${snapshot.result?.state === 'stale' ? '状态已变化 · ' : ''}${review.operationKind === 'portableInstall' || taskReview
      ? review.title : review.title.startsWith('确认') ? review.title : `确认${review.title}`}${review.operationKind === 'catalogStorePrune' ? '' : ` ${review.subject.name}`}`;
    description = snapshot.result?.state === 'stale'
      ? '当前状态已变化。请检查新的变化后再次确认。'
      : review.description;
    if (taskReview) {
      context = '本次选择 · 用户任务';
      help = 'PgUp/PgDn 查看全部影响 · ↑↓ 移动 · Enter 选择 · Esc 返回';
    } else if (batchReview) {
      context = `${review.batch?.requestedPluginIds.length ?? 0} 个根插件 · ${review.batch?.groupCount ?? 0} 组`;
      help = 'PgUp/PgDn 查看全部根插件和依赖 · ↑↓ 移动 · Enter 选择 · Esc 返回';
    }
    const configApplyBlocked = pendingReviewIntent?.kind === 'configSaveBatch' && pendingReviewIntent.apply
      && (review.configImpact?.state === 'unknown' || review.configImpact?.affectedTargetCount === 0);
    actions = [
      { label: review.primaryLabel, disabled: configApplyBlocked ? review.configImpact?.state === 'unknown'
        ? '应用影响未确认；请选择只保存或重新检查' : '没有应用目标；请选择只保存' : undefined, description: requiresIndependentConfirmation
        ? '打开独立风险确认；执行时再次检查当前状态'
        : '执行前将再次检查当前状态', status: review.destructive ? 'error' : undefined, run: () => {
        if (requiresIndependentConfirmation) {
          setOperationConfirmation({
            reviewToken: review.reviewToken,
            returnFocus: focus,
            returnScrollOffset: scrollOffset,
            warningOffset: 0,
          });
          setOverlayFocus(0);
          return;
        }
        if (operationBusy.current) return;
        operationBusy.current = true;
        return props.controller.executeOperation(review.reviewToken).then(() => {
          setFocus(0);
          setScrollOffset(0);
        }).finally(() => {
          operationBusy.current = false;
        });
      } },
      ...(sourceDraft && (pendingReviewIntent?.kind === 'sourceMutation' || pendingReviewIntent?.kind === 'catalogGeneration')
        && pendingReviewIntent.sourceId === sourceDraft.sourceId ? [{
          label: pendingReviewIntent.kind === 'catalogGeneration' ? '改为只保存' : '改为保存并启用',
          run: () => {
            const activate = pendingReviewIntent.kind !== 'catalogGeneration';
            back();
            beginSourceReview(sourceDraft, activate);
          },
        }] : []),
      ...(pendingReviewIntent?.kind === 'configSaveBatch' && (pendingReviewIntent.apply
        || review.configImpact?.state === 'known' && review.configImpact.affectedTargetCount > 0) ? [{
        label: pendingReviewIntent.apply ? '改为只保存，稍后应用' : '改为保存并生效',
        description: '重新检查影响；此选择不写入配置',
        run: () => {
          const intent = { ...pendingReviewIntent, apply: !pendingReviewIntent.apply };
          back();
          beginReview(intent);
        },
      }] : []),
      ...(pendingReviewIntent?.kind === 'configSaveBatch' && review.configImpact?.state === 'unknown' ? [{
        label: '重新检查应用影响', run: () => { const intent = pendingReviewIntent; back(); beginReview(intent); },
      }] : []),
      ...(!showTechnical && catalogReferenceDetailOffset >= 0 ? [{
        label: '查看完整引用影响',
        description: '逐项查看安装、设置、生命周期和 Marketplace 引用',
        run: () => {
          setShowTechnical(true);
          setBatchTargetOffset(catalogReferenceDetailOffset);
          setFocus(0);
          setScrollOffset(0);
        },
      }] : []),
      ...(taskReview
        && pendingReviewIntent?.kind === 'pluginWriteTask'
        && pendingReviewIntent.goal === 'update'
        && batchDraft?.frozenPluginIds ? [{
          label: `调整选择（${new Set(pendingReviewIntent.targets
            .map((target) => target.pluginId)).size}）`,
          description: '只可删减或恢复本次推荐插件；调整后重新读取状态并显示操作汇总',
          run: () => {
            if (!props.controller.returnToPluginWriteTaskBatchSelection(batchDraft.flowId)) {
              setActionError('推荐选择已失效。请返回我的插件重新开始。');
              return;
            }
            setBatchDraft((current) => current ? {
              ...current,
              stage: 'select',
              showSelected: false,
            } : current);
            setFocus(0);
            setScrollOffset(0);
            setShowTechnical(false);
            setActionError(undefined);
          },
        }] : []),
      ...(taskReview
        && pendingReviewIntent?.kind === 'pluginWriteTask'
        && route.name === 'review'
        && batchDraft ? [{
          label: '修改处理范围',
          description: '只可删减或恢复本次已有位置；修改后重新读取证据',
          run: () => {
            const targets = pendingReviewIntent.targets;
            setBatchDraft((current) => current ? {
              ...current,
              maintenanceGoal: pendingReviewIntent.goal,
              maintenanceTargets: current.maintenanceGoal === pendingReviewIntent.goal
                && current.maintenanceTargets
                ? current.maintenanceTargets : targets,
              selectedMaintenanceTargetKeys: targets.map(batchTargetKey),
            } : current);
            back();
            props.controller.push({ name: 'batchPlacement' });
            setFocus(0);
            setScrollOffset(0);
          },
        }] : []),
      ...(batchReview
        && pendingReviewIntent?.kind === 'pluginWriteBatch'
        && pendingReviewIntent.selection.kind === 'targets'
        && pendingReviewIntent.action !== 'install'
        && batchDraft?.maintenanceTargets ? [{
          label: '修改处理范围',
          description: '只可删减或恢复本次已有位置；修改后重新读取证据',
          run: () => {
            back();
            props.controller.push({ name: 'batchPlacement' });
            setFocus(0);
            setScrollOffset(0);
          },
        }] : []),
      ...(installReviewPluginId
        && (snapshot.installPlacementDraft?.targets.length ?? 0) > 0 ? [{
          label: '查看/调整依赖位置',
          description: '当前已自动安排依赖位置；调整后会重新显示操作汇总',
          run: () => {
            props.controller.push({
              name: 'dependencyPlacement',
              pluginId: installReviewPluginId,
            });
            setFocus(0);
            setScrollOffset(0);
          },
        }] : []),
      ...(supportsScriptTimeout(pendingReviewIntent) ? [{
        label: '高级选项：脚本超时',
        description: `${pendingReviewIntent.scriptTimeoutMs ?? SCRIPT_TIMEOUT_DEFAULT_MS} 毫秒`,
        run: () => {
          back();
          go({ name: 'scriptTimeout', owner: review.reviewToken });
        },
      }] : []),
      { label: '返回修改', run: review.operationKind === 'portableInstall' && snapshot.portableDraft
        ? async () => {
            if (await refreshPortableDraft(snapshot.portableDraft!.pluginId)) back();
          }
        : back },
    ];
    const groupedChanges = review.changes.some((change) => change.group);
    const compressedReview = policy.mode === 'compact';
    const groupTitle = {
      requested: review.operationKind === 'portableInstall' ? '已选择 Skills · 当前插件' : '你选择的插件',
      dependencies: review.operationKind === 'portableInstall' ? '已选择 Skills · 来自依赖插件' : '必需依赖',
      projectIntent: '当前项目使用设置',
      userIntent: '所有项目使用设置',
      sharedCodexNative: 'Codex 平台共享内容',
      userActivation: '所有项目启用位置',
      projectActivation: '当前项目启用位置',
      awExtensions: 'AW 管理附加能力',
      runtime: '执行设置',
      portableTarget: '安装目标',
      portableInputs: '准备内容',
      portableWarnings: '覆盖冲突',
      configChanges: '设置变更',
      configImpact: '应用影响',
      preserved: '保持不变',
    } as const;
    const changeStatus = (change: OperationReviewChange): ActionItem['status'] =>
      change.kind === 'remove' ? 'error'
        : change.kind === 'warning' ? 'warning'
          : change.kind === 'keep' || change.kind === 'add' ? 'success' : undefined;
    const groupOrder = ['portableWarnings', 'portableTarget', 'configChanges', 'configImpact', 'requested', 'dependencies', 'projectIntent', 'userIntent', 'sharedCodexNative', 'userActivation', 'projectActivation', 'awExtensions', 'runtime', 'preserved', 'portableInputs'] as const;
    const groupedSpecs = groupedChanges
      ? groupOrder.map((group) => ({
          key: group,
          label: groupTitle[group],
          protectedCount: group === 'portableWarnings' || group === 'portableTarget' || group === 'preserved',
          changes: review.changes.filter((change) => (change.group ?? 'requested') === group),
        }))
      : [
          { key: 'warnings', label: '警告', protectedCount: true, changes: review.changes.filter((change) => change.kind === 'warning') },
          { key: 'kept', label: '保持不变', protectedCount: true, changes: review.changes.filter((change) => change.kind === 'keep') },
          { key: 'changes', label: undefined, protectedCount: false, changes: review.changes.filter((change) => change.kind !== 'warning' && change.kind !== 'keep') },
        ];
    const technicalGroups = new Set([
      'projectIntent', 'userIntent', 'sharedCodexNative',
      'userActivation', 'projectActivation', 'awExtensions', 'runtime',
    ]);
    const userReviewChanges = review.changes.filter((change) =>
      change.group === undefined
      || !isTechnicalReviewGroup(change.group)
      || change.kind === 'warning'
      || change.kind === 'remove');
    const visibleSpecs = groupedSpecs.map((group) => technicalGroups.has(group.key) ? {
      ...group,
      label: '风险',
      changes: group.changes.filter((change) => change.kind === 'warning' || change.kind === 'remove'),
    } : group).filter((group) => group.changes.length > 0);
    const headingLines = compressedReview ? 0 : visibleSpecs.filter((group) => group.label).length;
    const staticRowBudget = Math.max(visibleSpecs.length, responsiveBudget(7, 12) - headingLines);
    const reviewActionViewport = actionViewport(
      actions,
      true,
      focus,
      scrollOffset,
      responsiveBudget(2, 6),
    );
    const allocations = new Map<string, number>(visibleSpecs.map((group) => [group.key, 1]));
    const targetGroup = visibleSpecs.find((group) => group.key === 'portableTarget');
    if (targetGroup && targetGroup.changes.length > 1 && staticRowBudget > visibleSpecs.length) {
      allocations.set(targetGroup.key, 2);
    }
    let remainingRows = staticRowBudget - [...allocations.values()].reduce((sum, count) => sum + count, 0);
    for (const group of visibleSpecs) {
      if (remainingRows <= 0) break;
      const current = allocations.get(group.key) ?? 1;
      const added = Math.min(remainingRows, group.changes.length - current);
      allocations.set(group.key, current + added);
      remainingRows -= added;
    }
    const standardChangeGroups = visibleSpecs.map((group) => {
      const visibleCount = allocations.get(group.key) ?? 1;
      const hiddenCount = group.changes.length - visibleCount;
      return <Box key={group.key} flexDirection="column">
        {!compressedReview && group.label ? <Text bold color={tuiTheme.colors.muted}>{group.label}</Text> : null}
        {group.changes.slice(0, visibleCount).map((change, index) => {
          const retainDescription = change.kind === 'warning' || group.key === 'portableTarget'
            || group.key === 'requested' || group.key === 'dependencies'
            || group.key === 'configChanges' || group.key === 'configImpact';
          const description = retainDescription ? change.description : undefined;
          const compactGroupLabel = group.key === 'requested' ? '根插件'
            : group.key === 'dependencies' ? '依赖'
              : group.key === 'preserved' ? '保持' : group.label;
          const category = compressedReview && index === 0 && compactGroupLabel ? `${compactGroupLabel} · ` : '';
          const count = index === visibleCount - 1 && (hiddenCount > 0 || group.protectedCount)
            ? hiddenCount > 0 ? `另有 ${hiddenCount} 项` : `共 ${group.changes.length} 项`
            : undefined;
          return <ReviewChangeRow
            key={`${change.title}:${index}`}
            title={`${category}${reviewSymbol(change)} ${change.title}${description ? ` · ${description}` : ''}`}
            meta={count}
      status={changeStatus(change)}
            compact
          />;
        })}
      </Box>;
    });
    const portableReview = review.operationKind === 'portableInstall';
    const batchChangeLimit = portableReview
      ? responsiveBudget(3, 5)
      : policy.mode === 'compact' ? 1 : Math.max(1,
          responsiveBudget(6, 10) - reviewActionViewport.limit);
    const batchChangePage = paginateWrappedRows({
      lines: userReviewChanges.map((_, index) => String(index)), rows: batchChangeLimit,
      page: batchTargetOffset + 1,
    });
    const batchChanges = userReviewChanges.slice(batchChangePage.offset,
      batchChangePage.offset + batchChangeLimit);
    const prioritizedReviewChanges = portableReview ? [
      ...userReviewChanges.filter((change) => change.kind === 'warning'),
      ...userReviewChanges.filter((change) => change.kind !== 'warning'
        && change.group === 'portableTarget'),
      ...userReviewChanges.filter((change) => change.kind !== 'warning'
        && change.group !== 'portableTarget'),
    ] : [
      ...userReviewChanges.filter((change) => change.kind === 'warning'),
      ...userReviewChanges.filter((change) => change.kind !== 'warning'),
    ];
    const pagedReviewChanges = prioritizedReviewChanges.slice(batchChangePage.offset,
      batchChangePage.offset + batchChangeLimit);
    const changeGroups = portableReview || batchReview || userReviewChanges.length > staticRowBudget
      ? <Box flexDirection="column">
          {(batchReview ? batchChanges : pagedReviewChanges).map((change, index) => <ReviewChangeRow
            key={`${change.batchGroupId ?? ''}:${change.pluginId ?? change.title}:${index}`}
            title={`${[
              portableReview && change.group ? groupTitle[change.group] : undefined,
              change.sourceId,
              change.relation === 'requested' ? '根插件'
                : change.relation === 'direct' ? '直接依赖'
                  : change.relation === 'transitive' ? '间接依赖' : undefined,
            ].filter(Boolean).join(' · ')}${portableReview && change.group || change.sourceId || change.relation ? ' · ' : ''}${reviewSymbol(change)} ${change.title}`}
            description={(portableReview && change.kind !== 'warning') || exactProjectSyncReview
              ? change.description : undefined}
            meta={portableReview || exactProjectSyncReview ? undefined : change.description}
      status={changeStatus(change)}
            compact={!portableReview && !exactProjectSyncReview}
          />)}
        </Box>
      : standardChangeGroups;
    const technicalDetailLimit = responsiveBudget(1, 1);
    const technicalCardRows = 3 + Math.min(technicalDetails.length, technicalDetailLimit);
    const technicalChangeBudget = Math.max(1, Math.floor(
      (size.rows - 8 - 3 - (review.equivalentCommand ? 1 : 0)
        - reviewActionViewport.limit - technicalCardRows) / 2));
    const prioritizedTechnicalChanges = [
      ...review.changes.filter((change) => change.kind === 'warning'),
      ...review.changes.filter((change) => change.kind !== 'warning'
        && change.group !== undefined && technicalGroups.has(change.group)),
      ...review.changes.filter((change) => change.kind !== 'warning'
        && change.group === 'portableTarget'),
      ...review.changes.filter((change) => change.kind !== 'warning'
        && change.group !== 'portableTarget'
        && (change.group === undefined || !technicalGroups.has(change.group))),
    ];
    const technicalChangePageCount = Math.ceil(prioritizedTechnicalChanges.length / technicalChangeBudget);
    const technicalDetailPageCount = Math.ceil(technicalDetails.length / technicalDetailLimit);
    const reviewPageCount = showTechnical
      ? Math.max(1, technicalChangePageCount + technicalDetailPageCount)
      : portableReview || batchReview || userReviewChanges.length > staticRowBudget
        ? batchChangePage.pageCount : 1;
    const reviewCurrentPage = Math.min(reviewPageCount, batchTargetOffset + 1);
    const technicalChangePage = paginateWrappedRows({
      lines: prioritizedTechnicalChanges.map((_, index) => String(index)),
      rows: technicalChangeBudget, page: reviewCurrentPage,
    });
    const technicalDetailPage = paginateWrappedRows({
      lines: technicalDetails, rows: technicalDetailLimit,
      page: Math.max(1, reviewCurrentPage - technicalChangePageCount),
    });
    const visibleTechnicalDetails = reviewCurrentPage > technicalChangePageCount
      ? technicalDetailPage.lines : [];
    const hiddenTechnicalDetails = Math.max(0,
      technicalDetails.length - technicalDetailPage.offset - visibleTechnicalDetails.length);
    const visibleTechnicalChanges = reviewCurrentPage <= technicalChangePageCount
      ? prioritizedTechnicalChanges.slice(technicalChangePage.offset,
          technicalChangePage.offset + technicalChangeBudget) : [];
    const hiddenTechnicalChanges = Math.max(0,
      review.changes.length - technicalChangePage.offset - visibleTechnicalChanges.length);
    const technicalChanges = visibleTechnicalChanges.map((change, index) => {
      const category = change.group ? groupTitle[change.group] : undefined;
      return <ReviewChangeRow
        key={`${change.title}:${index}`}
        title={category
          ? `${category} · ${reviewSymbol(change)} ${change.title}`
          : `${reviewSymbol(change)} ${change.title}`}
        description={change.description}
        meta={index === visibleTechnicalChanges.length - 1 && hiddenTechnicalChanges > 0
          ? `另有 ${hiddenTechnicalChanges} 项` : undefined}
      status={changeStatus(change)}
        compact={false}
      />;
    });
    const showEquivalentCommand = Boolean(review.equivalentCommand && showTechnical && !review.requiresConfirmation);
    const reviewRootPluginIds = taskReview || batchReview
      ? review.rootSummary?.map((root) => root.pluginId) ?? [] : [];
    const reviewRootSummary = reviewRootPluginIds.length === 1
      ? props.controller.getPluginOverview(reviewRootPluginIds[0]!)?.displayName
        ?? reviewRootPluginIds[0]!.split('/').at(-1)!
      : reviewRootPluginIds.length > 1 ? `${reviewRootPluginIds.length} 个` : undefined;
    const reviewVersionSummary = review.rootSummary && review.rootSummary.length > 0
      ? [...new Set(review.rootSummary.map((root) => root.version ?? '未知'))].join('、')
      : undefined;
    const reviewRangeSummary = review.rootSummary && review.rootSummary.length > 0
      ? [...new Set(review.rootSummary.flatMap((root) => root.targets.map((target) =>
          `${target.platform === 'both' ? 'Codex/Claude Code' : platformLabel(target.platform)}/${scopeLabel(target.scope)}`)))].join('、')
      : undefined;
    const installDependencyTargets = installReviewPluginId
      ? snapshot.installPlacementDraft?.targets ?? [] : [];
    const installDependencyPluginIds = new Set(installDependencyTargets.map((target) => target.pluginId));
    const reusedDependencyPluginIds = new Set(installDependencyTargets
      .filter((target) => target.action === 'keep')
      .map((target) => target.pluginId));
    const newDependencyCount = [...installDependencyPluginIds]
      .filter((pluginId) => !reusedDependencyPluginIds.has(pluginId)).length;
    const widenedDependencyCount = new Set(installDependencyTargets
      .filter((target) => target.affectsOtherProjects && target.action !== 'keep')
      .map((target) => target.pluginId)).size;
    if (reviewPageCount > 1) {
      readerNavigation = {
        page: reviewCurrentPage,
        pageCount: reviewPageCount,
        move: (direction) => setBatchTargetOffset(Math.min(reviewPageCount,
          Math.max(1, reviewCurrentPage + direction)) - 1),
      };
      help = 'PgUp/PgDn 查看全部确认信息 · ↑↓ 移动 · Enter 选择 · Esc 返回';
    }
    content = <Box flexDirection="column"><ReviewCard title={reviewRootSummary ? `本次插件 · ${reviewRootSummary}` : review.subject.name} meta={reviewRootSummary ? `版本 ${reviewVersionSummary} · 范围 ${reviewRangeSummary || '未知'}` : `${review.subject.sourceLabel ?? ''} ${review.subject.version ?? ''}`} description={showEquivalentCommand ? review.description : undefined}>{review.operationKind === 'pluginWriteTask' && splitTaskReview ? <StaticRow title={`完整请求 ${splitTaskReview.targets.length} 个位置 · 本次${scopeLabel(splitTaskReview.currentScope)} ${splitTaskReview.targets.filter((target) => target.scope === splitTaskReview.currentScope).length} 个`} description={`其余${scopeLabel(splitTaskReview.currentScope === 'user' ? 'project' : 'user')}位置需另行确认；y 复制完整请求`} status="warning" compact /> : null}{showEquivalentCommand ? <Text>等价命令：{review.equivalentCommand}</Text> : null}{portableReview ? <SemanticRows actions={actions} focus={operationConfirmation ? -1 : focus} kind="action" compact offset={reviewActionViewport.offset} limit={reviewActionViewport.limit} /> : null}{showTechnical && review.catalogBinding ? <><StaticRow title={`Catalog：${review.catalogBinding.sourceId} ${review.catalogBinding.catalogVersion} · 当前使用`} meta={`generation ${review.catalogBinding.generationDigestShort}`} status="success" compact /><StaticRow title="操作期间不检查远端 Catalog" status="success" compact /></> : null}{installDependencyPluginIds.size > 0 ? <><StaticRow
      title={`需要 ${installDependencyPluginIds.size} 个额外插件；${reusedDependencyPluginIds.size} 个复用、${newDependencyCount} 个新增`}
      status="info" compact /><StaticRow
      title={widenedDependencyCount > 0 ? `${widenedDependencyCount} 个依赖会扩大到所有项目` : '没有依赖会扩大到所有项目'}
      status={widenedDependencyCount > 0 ? 'warning' : 'success'} compact /></> : null}{review.requiresConfirmation ? <StaticRow title={review.operationKind === 'catalogStorePrune' ? '! 需要确认删除本次预览的可回收项目' : projectPreApplyConfirmation ? '! 需要确认当前项目同步脚本' : '! 需要确认会影响其他项目的内容'} meta={review.sharedImpact.pluginIds.length > 0 ? `${review.sharedImpact.pluginIds.length} 个插件` : undefined} description={review.sharedImpact.warning} status="warning" compact /> : null}{showTechnical ? technicalChanges : changeGroups}{showTechnical && visibleTechnicalDetails.length > 0 ? <TechnicalDetails>{visibleTechnicalDetails.map((detail, index) => <StaticRow key={`${technicalDetailPage.offset + index}:${detail}`} title={detail} meta={catalogReferenceDetailOffset >= 0 && technicalDetailPage.offset + index >= catalogReferenceDetailOffset ? undefined : index === visibleTechnicalDetails.length - 1 && hiddenTechnicalDetails > 0 ? `另有 ${hiddenTechnicalDetails} 项` : undefined} compact />)}</TechnicalDetails> : null}{reviewPageCount > 1 ? <Pager page={reviewCurrentPage} pageCount={reviewPageCount} columns={size.columns - 6} /> : null}{portableReview ? null : <SemanticRows actions={actions} focus={operationConfirmation ? -1 : focus} kind="action" compact offset={reviewActionViewport.offset} limit={reviewActionViewport.limit} />}{compressedReview || showTechnical ? null : <StaticRow title="技术详情（d）" status="muted" />}</ReviewCard></Box>;
    if (pendingReviewIntent?.kind === 'configSaveBatch' || sourceDraft && (pendingReviewIntent?.kind === 'sourceMutation' || pendingReviewIntent?.kind === 'catalogGeneration') && pendingReviewIntent.sourceId === sourceDraft.sourceId) {
      const changesText = pendingReviewIntent.kind === 'configSaveBatch' ? pendingReviewIntent.groups.map((group) =>
        `${configLayerLabel({ profile: group.platform ?? 'common' })}\n${(group.changes ?? []).flatMap((change) => [
          `${change.title} · ${change.before ?? '未设置'} → ${change.after}${change.children?.length ? ` · ${change.children.length} 个子属性变化` : ''}`,
          ...(change.children ?? []).map((child) => `${child.property} · ${child.before} → ${child.after}`),
        ]).join('\n')}`).join('\n') : changeDetailText(sourceDraftChanges(sourceDraft!));
      const impact = review.changes.filter((change) => change.group !== 'configChanges')
        .map((change) => `${reviewSymbol(change)} ${change.title}${change.description ? ` · ${change.description}` : ''}`);
      readingText = pendingReviewIntent.kind === 'configSaveBatch'
        ? [changesText, ...new Set([...impact, ...(review.technicalDetails ?? []), ...(review.confirmationDetails ?? []),
            ...(review.sharedImpact.warning ? [review.sharedImpact.warning] : [])])].join('\n')
        : `${changesText}\n\n${readingText}`;
      if (pendingReviewIntent.kind === 'configSaveBatch') description = pendingReviewIntent.apply ? '保存并生效；每层独立提交，应用结果单独报告。' : '只保存；每层独立提交，稍后应用。';
      const pageRows = Math.max(1, pageActionBudget(actions.length + 1) - 1);
      content = <Box flexDirection="column">
        {readingPage(readingText, size.columns - 2, pageRows)}
        <SemanticRows actions={actions} focus={operationConfirmation ? -1 : focus} kind="action" compact />
      </Box>;
    }
  } else if (route.name === 'progress') {
    const taskOperation = snapshot.activeReview?.operationKind === 'pluginWriteTask';
    const portableOperation = snapshot.activeReview?.operationKind === 'portableInstall';
    const configOperation = snapshot.activeReview?.operationKind === 'configSave'
      || snapshot.activeReview?.operationKind === 'configSaveBatch'
      || snapshot.activeReview?.operationKind === 'configReset';
    const sourceOperation = snapshot.activeReview?.operationKind === 'sourceMutation'
      || snapshot.activeReview?.operationKind === 'catalogGeneration'
      || snapshot.activeReview?.operationKind === 'catalogSourcesRecovery';
    const storeOperation = snapshot.activeReview?.operationKind === 'catalogStorePrune';
    const issueOperation = snapshot.activeReview?.originIssue;
    breadcrumb = taskOperation ? '插件任务 / 进度' : portableOperation ? '通用 Skills / 进度' : issueOperation ? '需要处理 / 进度' : storeOperation ? '本地存储 / 清理' : sourceOperation ? '插件来源 / 保存' : configOperation ? '设置 / 进度' : '插件操作 / 进度';
    const configApply = (snapshot.activeReview?.operationKind === 'configSave'
      || snapshot.activeReview?.operationKind === 'configSaveBatch')
      && snapshot.activeReview.changes.some((change) => change.group === 'configImpact' && change.kind === 'change');
    const progressAction = snapshot.activeReview?.taskGoal === 'restore' ? '恢复'
      : snapshot.activeReview?.taskGoal === 'update' ? '更新'
        : configApply ? '应用设置'
          : snapshot.activeReview?.pluginAction === 'install' ? '添加'
            : snapshot.activeReview?.pluginAction === 'refreshAndSync' ? '更新'
              : snapshot.activeReview?.pluginAction === 'reinstall' ? '恢复'
                : snapshot.activeReview?.pluginAction === 'uninstall' ? '移除'
                  : snapshot.activeReview?.pluginAction === 'cleanup' ? '清理'
                    : snapshot.activeReview?.pluginAction === 'sync' ? '同步' : '处理';
    const catalogGenerationOperation = snapshot.activeReview?.operationKind === 'catalogGeneration';
    const catalogSourcesRecovery = snapshot.activeReview?.operationKind === 'catalogSourcesRecovery';
    title = taskOperation ? `正在${progressAction}插件` : portableOperation ? '正在安装通用 Skills' : issueOperation ? `正在${progressAction}插件`
      : storeOperation ? '正在清理 Catalog 本地存储'
      : catalogGenerationOperation ? '正在验证并启用目录版本'
        : catalogSourcesRecovery ? '正在恢复插件来源配置'
        : sourceOperation ? '正在保存来源配置'
          : configOperation ? configApply ? '正在保存并应用设置' : '正在保存设置'
            : `正在${progressAction}插件`;
    description = issueOperation ? '完成后会重新读取状态并检查问题。'
      : storeOperation ? '只处理确认页冻结的精确项目，并在删除前重新检查。'
      : catalogGenerationOperation ? '正在验证并应用已确认的目录版本操作。'
        : catalogSourcesRecovery ? '正在备份损坏配置并恢复官方默认来源。'
        : sourceOperation ? '只原子保存来源配置，不访问网络。'
          : configOperation ? configApply ? '先保存所选层，再重新应用当前可见安装位置。' : '只保存所选设置层。'
            : snapshot.activeReview?.operationKind === 'pluginWriteBatch'
              && snapshot.activeReview.pluginAction === 'sync'
              ? '只同步确认页中的精确目标；不会自动升级插件来源。'
              : '请勿关闭当前终端。';
    const batchProgress = snapshot.activeReview?.operationKind === 'pluginWriteBatch' || taskOperation;
    const progress = snapshot.progress;
    const elapsedSeconds = Math.max(0, Math.floor(((progress.elapsedMs
      ?? (progress.startedAtMs === undefined ? 0 : Date.now() - progress.startedAtMs))) / 1_000));
    const latestMessage = progress.messages.at(-1);
    const technicalMessageLimit = portableOperation ? responsiveBudget(1, 3) : responsiveBudget(4, 4);
    const technicalMessages = progress.messages.slice(-technicalMessageLimit);
    const hiddenTechnicalMessages = progress.messages.length - technicalMessages.length;
    const dependencyProgress = snapshot.progressTargets.length > 0;
    const currentPhase = progress.current?.phase ?? '';
    const failedProgress = snapshot.progressTargets.some((entry) => entry.state === 'failed');
    const validationActive = currentPhase.includes('检查写入结果')
      || currentPhase.includes('读取最终状态')
      || (currentPhase.includes('验证') && currentPhase !== '验证当前状态'
        && !currentPhase.includes('验证设置值'));
    const preflightActive = !validationActive && (currentPhase.includes('检查')
      || currentPhase === '验证当前状态' || currentPhase.includes('验证设置值'));
    const executionActive = Boolean(currentPhase) && !preflightActive && !validationActive && !failedProgress;
    const progressLabel = (entry: typeof snapshot.progressTargets[number]): { label: string; status: ActionItem['status'] } => {
      if (entry.state === 'kept') return { label: '已保留', status: 'success' };
      if (entry.state === 'completed') return { label: '已完成', status: 'success' };
      if (entry.state === 'running') return { label: `正在${progressAction}`, status: 'info' };
      if (entry.state === 'failed') return { label: '失败', status: 'error' };
      if (entry.state === 'skipped') return { label: '未执行 · 依赖未完成', status: 'warning' };
      return { label: entry.relation === 'requested' ? '等待依赖' : '未开始', status: 'muted' };
    };
    const prioritizedProgressTargets = [...snapshot.progressTargets].sort((left, right) => {
      const priority = (entry: typeof left): number => entry.state === 'failed' ? 0
        : entry.state === 'running' ? 1
          : entry.relation === 'requested' ? 2
            : entry.state === 'skipped' ? 3 : 4;
      return priority(left) - priority(right);
    });
    readingText = [
      title,
      ...prioritizedProgressTargets.map((entry) =>
        `${entry.pluginId} · ${platformLabel(entry.platform)} · ${scopeLabel(entry.scope)} · ${progressLabel(entry).label}`),
      ...snapshot.progress.messages.map(productResultMessage),
    ].join('\n');
    const progressStepRows = policy.mode === 'compact' ? 4 : 5;
    const progressTargetAndMessageBudget = pageActionBudget()
      - 2
      - progressStepRows
      - 3
      - (exitAfterBusy ? 3 : 0);
    const dependencyMessageLimit = progressTargetAndMessageBudget
      >= (policy.mode === 'compact' ? 2 : 3) + 1
      ? Math.min(1, showTechnical ? technicalMessages.length : latestMessage ? 1 : 0)
      : 0;
    const progressTargetBudget = progressTargetAndMessageBudget - dependencyMessageLimit;
    const progressTargetLimit = prefixRowLimit(
      prioritizedProgressTargets.map(() => policy.mode === 'compact' ? 1 : 2),
      progressTargetBudget,
    );
    help = prioritizedProgressTargets.length > progressTargetLimit
      ? '←→ 翻页 · [y] 复制全文 · Ctrl-C 完成后退出'
      : '[y] 复制全文 · Ctrl-C 完成后退出';
    if (copyFeedback?.routeKey === routeKey) description = copyFeedback.message;
    const progressTargetOffset = Math.min(batchTargetOffset,
      Math.max(0, prioritizedProgressTargets.length - 1));
    const visibleProgressTargets = prioritizedProgressTargets.slice(
      progressTargetOffset,
      progressTargetOffset + progressTargetLimit,
    );
    const hiddenProgressTargets = Math.max(
      0,
      snapshot.progressTargets.length - progressTargetOffset - visibleProgressTargets.length,
    );
    const targetStates = snapshot.progressTargets.map((entry) => entry.state);
    const executionComplete = targetStates.length > 0
      && targetStates.every((state) => state === 'completed' || state === 'kept');
    const executionStarted = targetStates.some((state) => state === 'running' || state === 'completed'
      || state === 'failed' || state === 'skipped');
    const relationStep = currentPhase === '验证当前状态' || preflightActive ? 'active' as const : 'complete' as const;
    const planStep = relationStep === 'active' ? 'pending' as const : 'complete' as const;
    const closureStep = failedProgress ? 'error' as const
      : executionComplete ? 'complete' as const
        : executionStarted || executionActive ? 'active' as const : 'pending' as const;
    const verificationStep = failedProgress && validationActive ? 'error' as const
      : validationActive ? 'active' as const : 'pending' as const;
    const portableDraft = snapshot.portableDraft;
    const portableReviewProviderIds = snapshot.activeReview?.changes
      .filter((change) => change.group === 'requested' || change.group === 'dependencies')
      .flatMap((change) => change.pluginId ? [change.pluginId] : []) ?? [];
    const portableProviderCount = new Set(portableReviewProviderIds.length > 0
      ? portableReviewProviderIds
      : portableDraft?.candidates.filter((candidate) => candidate.selected)
        .map((candidate) => candidate.providerPluginId) ?? []).size;
    const portableSelectedCount = portableDraft?.selectedCount
      ?? snapshot.activeReview?.changes.filter((change) => change.group === 'requested' || change.group === 'dependencies').length
      ?? 0;
    const portablePreparing = currentPhase.includes('检查插件依赖并生成候选');
    const portableInstalling = currentPhase.includes('安装已选择的 Skills');
    const portableVerifying = currentPhase.includes('验证安装结果');
    const portableStep = portableVerifying ? 3 : portableInstalling ? 2 : portablePreparing ? 1 : 0;
    const portableProgressState = (step: number): 'pending' | 'active' | 'complete' | 'error' => {
      if (failedProgress && step === portableStep) return 'error';
      if (step < portableStep) return 'complete';
      if (step === portableStep) return 'active';
      return 'pending';
    };
    const portableProgressMeta = (step: number): string => {
      const state = portableProgressState(step);
      if (state === 'complete') return '完成';
      if (state === 'error') return '失败';
      if (state === 'pending') return '未开始';
      return step === 2 ? '正在安装' : step === 3 ? '正在验证' : step === 1 ? '正在生成' : '正在检查';
    };
    const compactPortableProgress = policy.mode === 'compact' && showTechnical;
    content = portableOperation ? <StatusCard status={failedProgress ? 'error' : 'info'} title="Skills CLI">
      <ProgressRow title="检查插件和依赖" description={`${snapshot.activeReview?.subject.name ?? '当前插件'} · ${portableDraft?.dependencySummary?.directCount ?? 0} 个直接依赖`} meta={portableProgressMeta(0)} state={portableProgressState(0)} compact={compactPortableProgress} />
      <ProgressRow title="生成已选候选 Skills" description={`${portableProviderCount} 个来源或依赖插件提供 ${portableSelectedCount} 个 Skills`} meta={portableProgressMeta(1)} state={portableProgressState(1)} compact={compactPortableProgress} />
      <ProgressRow title={`安装已选择的 ${portableSelectedCount} 个 Skills`} description={`Agent：${portableDraft?.agentMode === 'explicit' ? portableDraft.requestedAgents.join('、') : '自动选择可用 Agent'}`} meta={portableProgressMeta(2)} state={portableProgressState(2)} compact={compactPortableProgress} />
      <ProgressRow title="验证结果" description="逐项确认所选 Skill 的安装目标" meta={portableProgressMeta(3)} state={portableProgressState(3)} compact={compactPortableProgress} />
      {showTechnical ? <TechnicalDetails>{technicalMessages.map((message, index) => <StaticRow key={`${index}:${message}`} title={message} compact />)}{hiddenTechnicalMessages > 0 ? <StaticRow title={`另有 ${hiddenTechnicalMessages} 条技术消息`} status="muted" compact /> : null}</TechnicalDetails> : null}
    </StatusCard> : <StatusCard status="info">
      {dependencyProgress ? <>
        <ProgressRow title="检查依赖关系" state={relationStep} />
        <ProgressRow title="生成执行计划" state={planStep} />
        <ProgressRow title={`${progressAction}所选插件和所需插件`} description={progress.current?.target ? `当前：${progress.current.target}` : undefined} meta={`${elapsedSeconds}s`} state={closureStep} compact={policy.mode === 'compact'} />
        <ProgressRow title="验证完整结果" state={verificationStep} />
      </> : <>
        <ProgressRow title={storeOperation ? '复核精确清理目标' : sourceOperation ? '检查来源操作输入' : configOperation ? '验证设置值' : '检查兼容性'} state={!currentPhase ? 'pending' : preflightActive ? 'active' : 'complete'} />
        <ProgressRow title={progress.current?.phase || (storeOperation ? '安全删除已确认项目' : sourceOperation ? '保存来源配置' : configOperation ? '保存设置层并重新应用' : '连接到所选目标平台')} description={progress.current?.target ? `当前：${progress.current.target}` : undefined} meta={`${elapsedSeconds}s`} state={failedProgress ? 'error' : executionActive ? 'active' : validationActive ? 'complete' : 'pending'} compact={policy.mode === 'compact'} />
        <ProgressRow title="验证结果" state={failedProgress ? 'error' : validationActive ? 'active' : 'pending'} />
      </>}
      {dependencyProgress ? <SectionCard title="执行目标" meta={`${snapshot.progressTargets.length} 个目标`}>{progressTargetOffset > 0 ? <StaticRow title={`↑ 前面还有 ${progressTargetOffset} 个目标`} status="muted" compact /> : null}{visibleProgressTargets.map((entry) => {
        const state = progressLabel(entry);
        const relation = entry.relation === 'requested' ? '你选择的插件' : entry.relation === 'direct' ? '直接依赖' : '间接依赖';
        const title = props.controller.getPluginOverview(entry.pluginId)?.displayName
          ?? entry.pluginId.split('/').at(-1);
        return <ResultRow key={`${entry.pluginId}:${entry.platform}:${entry.scope}`} title={title} description={relation} meta={state.label} status={state.status ?? 'muted'} compact={policy.mode === 'compact'} />;
      })}{hiddenProgressTargets > 0 ? <StaticRow title={`${batchProgress ? '↓ 后面还有' : '另有'} ${hiddenProgressTargets} 个目标`} status="muted" compact /> : null}</SectionCard> : null}
      {!showTechnical && latestMessage && (!dependencyProgress || dependencyMessageLimit > 0) ? <StaticRow title={latestMessage} status="muted" compact /> : null}
      {showTechnical && currentPhase ? <StaticRow title="当前技术阶段" meta={currentPhase} compact /> : null}
      {showTechnical ? (dependencyProgress
        ? dependencyMessageLimit > 0 ? technicalMessages.slice(-dependencyMessageLimit) : []
        : technicalMessages).map((message, index) => <StaticRow key={`${index}:${message}`} title={message} compact />) : null}
      {exitAfterBusy ? <Callout status="warning" title="操作完成后退出" /> : null}
    </StatusCard>;
  } else if (route.name === 'result' && snapshot.result) {
    const result = snapshot.result;
    const partial = result.state === 'partial';
    const blocked = result.state === 'blocked';
    breadcrumb = '插件操作 / 结果';
    const resultSummary = result.state === 'succeeded' || result.state === 'partial'
      ? result.summary
      : result.state === 'blocked' ? result.summary : undefined;
    const action = resultSummary?.action;
    const operationKind = 'operationKind' in result ? result.operationKind : undefined;
    const storeOperation = operationKind === 'catalogStorePrune';
    if (storeOperation) breadcrumb = '本地存储 / 结果';
    const taskOperation = operationKind === 'pluginWriteTask';
    const taskSummary = resultSummary?.task;
    const taskBlockedCount = taskSummary?.blockedTargets.length ?? 0;
    const frozenTaskReturnRoute = 'returnRoute' in result
      && result.returnRoute?.name === 'pluginWriteTask'
      ? result.returnRoute : undefined;
    const nestedTaskReturn = frozenTaskReturnRoute !== undefined
      && taskSummary !== undefined
      && frozenTaskReturnRoute.goal !== taskSummary.goal;
    const taskBatchOrigin = frozenTaskReturnRoute?.batchOrigin;
    const remainingTaskTargets = taskSummary?.blockedTargets.map((entry) => entry.target) ?? [];
    const taskReturnRoute: TuiRoute | undefined = nestedTaskReturn
      ? frozenTaskReturnRoute
      : taskSummary && remainingTaskTargets[0] ? {
      name: 'pluginWriteTask',
      pluginId: remainingTaskTargets[0].pluginId,
      goal: taskSummary.goal,
      targetKeys: remainingTaskTargets.map((target) =>
        [target.pluginId, target.platform, target.scope].join('\0')),
      ...(taskBatchOrigin ? { batchOrigin: taskBatchOrigin } : {}),
      ...(taskSummary.goal === 'update' ? {
        versionEvidence: 'returnRoute' in result
          && result.returnRoute?.name === 'pluginWriteTask'
          && result.returnRoute.versionEvidence
          ? result.returnRoute.versionEvidence
          : Object.fromEntries(remainingTaskTargets.flatMap((target) =>
              target.expectedUpdate
                ? [[[target.pluginId, target.platform, target.scope].join('\0'), JSON.stringify({
                    version: target.expectedUpdate.activeVersion,
                    sourceIdentity: target.expectedUpdate.sourceIdentity,
                    binding: target.expectedUpdate.generationKey,
                  })]]
                : [])),
      } : {}),
    } : undefined;
    const batchOperation = operationKind === 'pluginWriteBatch';
    const portableOperation = operationKind === 'portableInstall';
    const portableReceipt = result.state === 'succeeded' || result.state === 'partial'
      ? result.summary.portable : undefined;
    const portableResultScope = portableReceipt?.scope ?? result.portableIntent?.scope;
    const portableResultAgentMode = portableReceipt?.agentMode ?? result.portableIntent?.agentMode;
    const portableInstallFailed = portableReceipt?.failureCode === 'portableSkillsCliInstallFailed';
    const portableOriginIsDetail = 'returnRoute' in result
      && result.returnRoute?.name === 'pluginDetail';
    const portableOriginIsPlatform = 'returnRoute' in result
      && result.returnRoute?.name === 'installTargets';
    const portableReturnLabel = portableOriginIsPlatform ? '返回目标平台'
      : portableOriginIsDetail ? '返回插件详情' : '返回插件列表';
    const configOperation = operationKind === 'configSave' || operationKind === 'configSaveBatch'
      || operationKind === 'configReset'
      ? operationKind : undefined;
    const invalidConfigResult = resultSummary?.configApplySkippedReason === 'invalidConfig';
    const successfulConfigOperation = configOperation !== undefined && !blocked && !partial;
    const sourceOperation = operationKind === 'sourceMutation'
      || operationKind === 'catalogGeneration'
      || operationKind === 'catalogSourcesRecovery';
    const issueOperation = result.originIssue;
    const completedTitle = {
      install: '✓ 插件添加完成',
      refreshAndSync: '✓ 刷新并同步完成',
      reinstall: '✓ 插件重新安装完成',
      uninstall: '✓ 插件移除完成',
      cleanup: '✓ 插件清理完成',
      sync: '✓ 插件同步完成',
    }[action ?? 'install'];
    title = taskOperation
      ? blocked ? `× 插件${pluginWriteTaskLabel(taskSummary?.goal ?? 'restore')}没有完成`
        : partial ? `! 插件${pluginWriteTaskLabel(taskSummary?.goal ?? 'restore')}只完成了一部分`
          : `✓ 插件${pluginWriteTaskLabel(taskSummary?.goal ?? 'restore')}完成`
      : batchOperation
      ? blocked ? '× 批量操作没有完成'
        : partial ? '! 批量操作只完成了一部分' : `✓ 批量${batchActionLabel(action as BatchPluginWriteAction)}完成`
      : portableOperation
      ? blocked ? '× 通用 Skills 安装被阻止'
        : partial ? '! 通用 Skills 结果未完全完成' : '✓ 通用 Skills 已安装'
      : storeOperation
      ? blocked ? '× Catalog 本地存储清理未完成'
        : partial ? '! Catalog 本地存储只完成部分清理' : '✓ Catalog 本地存储清理完成'
      : blocked && result.writeMayHaveCompleted
      ? '× 写入结果未确认'
      : issueOperation
      ? blocked || partial ? '× 问题仍未解决' : '✓ 问题已处理'
      : sourceOperation
      ? blocked ? '× 来源操作未完成'
        : partial ? '! 来源操作只完成了一部分'
        : operationKind === 'catalogSourcesRecovery' ? '✓ Catalog 来源配置已恢复'
          : resultSummary?.catalogAction === 'update'
            ? resultSummary.catalogGeneration?.activeChanged
              && resultSummary.catalogGeneration.outcome === 'activated'
              ? '✓ Catalog 已更新' : '✓ Catalog 无需更新'
            : resultSummary?.catalogAction === 'repair' ? '✓ Catalog 已修复'
              : resultSummary?.catalogAction === 'replaceDamaged' ? '✓ 损坏的 Catalog 已替换'
              : resultSummary?.catalogAction === 'recoverState' ? '✓ Catalog 状态已恢复'
                : operationKind === 'catalogGeneration' ? '✓ Catalog 已启用'
                  : '✓ 来源配置已保存'
      : configOperation
      ? blocked
        ? resultSummary?.configRetryApply ? '× 插件应用未完成' : '× 设置未确认保存'
        : partial ? resultSummary?.configApplySkippedReason === 'invalidConfig'
          ? resultSummary.configRetryApply ? '! 配置无效，应用未完成' : '! 设置已保存，但未应用'
          : resultSummary?.configRetryApply
            ? resultSummary.configApplied ? '! 部分插件内容已就绪' : '! 插件应用未完成'
            : resultSummary?.configApplied && (resultSummary.configApplyRetryTargets !== undefined
              || resultSummary.configGroups?.some((group) => group.applyStatus === 'partial'))
              ? '! 设置已保存，部分插件内容已就绪'
              : '! 设置已保存，但部分应用失败'
          : resultSummary?.configRetryApply
            ? resultSummary.configApplied ? '✓ 已应用已保存的设置' : '✓ 应用检查完成'
            : resultSummary?.configApplied ? '✓ 设置已保存并应用' : '✓ 设置已保存'
      : partial ? '! 插件操作只完成了一部分'
        : blocked ? result.code === 'operationFailed' ? '× 插件操作没有完成' : '× 插件操作未完成'
          : completedTitle;
    description = taskOperation
      ? blocked ? '任务被安全阻止。已完成和未完成目标按实际结果保留。'
        : partial ? `${taskSummary?.retryTargets?.length ?? 0} 个失败目标可重试 · ${taskBlockedCount} 个目标需要决定。`
          : `${taskSummary?.rootResults.length ?? 0} 个所选插件已处理；下方显示使用位置。`
      : batchOperation
      ? blocked
        ? '批量写入被阻止。已完成和未完成目标按实际结果保留。'
        : partial
          ? (resultSummary?.batch?.retryTargets?.length ?? 0) > 0
            ? `${resultSummary?.batch?.failedRequestedPluginIds.length ?? 0} 个所选插件失败，涉及 ${resultSummary?.batch?.retryTargets?.length ?? 0} 个位置。成功目标不会重放。`
            : '失败目标无法精确定位。请查看本次记录后重新操作。'
          : `${resultSummary?.batch?.requestedPluginIds.length ?? 0} 个所选插件已处理；下方显示使用位置和所需插件。`
      : portableOperation
      ? blocked
        ? result.code === 'operationReviewExpired' || result.code === 'reviewTicketExpired'
          ? '确认信息已过期，写入未开始。请返回修改并重新确认。'
          : result.code === 'operationReviewStale'
            ? '安装证据已变化，写入被阻止。请返回修改并重新确认。'
            : result.writeMayHaveCompleted
              ? '写入结果无法确认。请检查外部 Skills 状态后重试。'
              : '安装在写入前被阻止。请返回修改后重试。'
        : portableInstallFailed ? 'Skills CLI 安装失败，可能已有部分目标写入。可以修改 Agent 或使用原选择重试。' : partial ? '无法确认全部已选择 Skills。' : '所选 Skills 已通过安装验证。'
      : blocked && result.writeMayHaveCompleted
      ? result.message
      : issueOperation
      ? blocked
        ? result.code === 'issueVerificationFailed'
          ? '写入可能已完成，但当前无法确认。请重新检查状态。'
          : result.code === 'issueStillPresent'
            ? '写入已完成，但重新检查后原问题仍然存在。'
            : '操作被安全阻止。可返回问题详情后重试。'
        : '状态已重新加载；原问题已确认消失。'
      : sourceOperation
      ? blocked
        ? result.writeMayHaveCompleted
          ? '来源配置可能已保存。请重新检查来源列表。'
          : '来源操作未执行。草稿已保留，可返回修改。'
        : partial ? resultSummary?.message ?? '来源配置已保存，但 Catalog 尚未启用。可立即重试。'
          : result.sourceAction === 'remove'
            ? '来源记录已移除；已安装插件和插件设置保留。'
            : resultSummary?.message ?? '来源配置已保存。'
      : blocked ? result.message
        : configOperation
          ? partial
            ? resultSummary?.message ?? '设置层已经保存；平台应用失败不会回滚设置。'
            : resultSummary?.configRetryApply ? '状态已刷新。' : '设置层已经更新。'
          : '状态已刷新。';
    if (taskOperation && splitTaskReview?.currentScope === 'user') {
      if (!blocked && !partial) title = '✓ 所有项目范围已处理';
      description += ` 当前项目的 ${splitTaskReview.targets.filter((target) => target.scope === 'project').length} 个位置尚未处理。`;
    }
    const pluginId = resultSummary?.pluginId
      ?? ('pluginId' in result ? result.pluginId : undefined);
    const configResultPluginId = pluginId ?? ('returnRoute' in result
      && result.returnRoute
      && 'pluginId' in result.returnRoute
      ? result.returnRoute.pluginId
      : undefined);
    const configRetries: Array<{ profile: ConfigProfileKey; targets?: PlatformTarget[] }> = configResultPluginId === undefined ? []
      : operationKind === 'configSaveBatch'
        ? resultSummary?.configGroups?.filter((group) => group.configSaved
          && (group.applyStatus === 'failed' || group.applyStatus === 'partial')
          && group.errorCode !== 'invalidConfig' && group.retryTargets?.length !== 0)
          .map((group) => ({ profile: group.platform ?? 'common', targets: group.retryTargets })) ?? []
        : resultSummary?.configApplyRetryAvailable === true
          ? [{ profile: resultSummary.configPlatform ?? 'common', targets: resultSummary.configApplyRetryTargets }]
          : [];
    const configOrigin = successfulConfigOperation && pluginId
      ? props.controller.configOrigin(pluginId)
      : undefined;
    const dependencyTargets = resultSummary?.targets?.some((target) =>
      target.relation !== undefined && target.relation !== 'requested') ?? false;
    const blockedDependencyFailure = blocked && result.code === 'operationFailed' && dependencyTargets;
    const dependencyRecovery = (partial && dependencyTargets) || blockedDependencyFailure;
    if (blockedDependencyFailure) {
      title = '× 依赖安装没有完成';
      description = '依赖目标失败，后续目标未执行。可以查看失败项或重试失败的依赖。';
    }
    const failedTarget = resultSummary?.targets
      ?.filter((target) => target.state === 'failed')
      .sort((left, right) => [left.pluginId ?? '', left.platform, left.scope].join('\0')
        .localeCompare([right.pluginId ?? '', right.platform, right.scope].join('\0'), 'en'))[0];
    const failedTargetPluginId = failedTarget?.pluginId;
    const failedPluginId = dependencyRecovery
      ? failedTargetPluginId
      : failedTargetPluginId && props.controller.getPluginOverview(failedTargetPluginId)
        ? failedTargetPluginId : pluginId;
    const failedPluginPlatforms = failedPluginId
      ? props.controller.getPluginOverview(failedPluginId)?.supportedPlatforms : undefined;
    const failedIssue = failedPluginId && failedTarget
      ? props.controller.listUserIssues().find((candidate) =>
          (candidate.pluginId === failedPluginId || candidate.dependencyPluginId === failedPluginId)
          && candidate.platform === failedTarget.platform
          && (candidate.pluginId === failedPluginId
            ? candidate.scope === failedTarget.scope
            : candidate.dependencyPlatform === failedTarget.platform
              && candidate.dependencyScope === failedTarget.scope)
          && (candidate.category === 'incompleteInstallation' || candidate.category === 'diagnostic'
            || candidate.category === 'dependencyNotReady' || candidate.category === 'dependencyMissing'))
      : undefined;
    const failedTargetState = failedPluginId && failedTarget
      ? props.controller.getTargetState(failedPluginId, failedTarget.platform, failedTarget.scope)
      : undefined;
    const failedPlacement = failedPluginId && failedTarget
      ? props.controller.getPlatformPlacement(failedPluginId, failedTarget.platform)
      : undefined;
    const retryAction = failedPluginId && failedTarget && failedTargetState
      ? selectLifecycleRetryAction({
          operationKind: operationKind === 'catalogSourcesRecovery' || operationKind === 'pluginWriteBatch'
            || operationKind === 'pluginWriteTask' || operationKind === 'configSaveBatch'
            || operationKind === 'catalogStorePrune'
            ? undefined : operationKind,
          originalAction: action,
          target: {
            pluginId: failedPluginId,
            platform: failedTarget.platform,
            scope: failedTarget.scope,
            state: failedTargetState,
            recoveryActions: failedPlacement?.state === 'installed'
              ? failedPlacement.recovery ?? [] : [],
            revision: failedPlacement?.state === 'installed'
              ? failedPlacement.revision : undefined,
          },
        })?.id
      : undefined;
    const retryIssueAction = retryAction
      ? failedIssue?.actions.find((candidate) => (candidate.writeAction === retryAction || candidate.id === retryAction)
        && (candidate.pluginId ?? failedIssue.pluginId) === failedPluginId
        && (candidate.platform ?? failedIssue.platform) === failedTarget?.platform
        && (candidate.scope ?? failedIssue.scope) === failedTarget?.scope)
      : undefined;
    const failedUninstallTargets = action === 'uninstall' && (partial || blocked)
      ? (resultSummary?.targets ?? []).flatMap((target) =>
          target.state === 'failed'
            && target.errorCode !== 'dependencyStillRequired'
            && (target.pluginId ?? pluginId)
            ? [{ pluginId: (target.pluginId ?? pluginId)!, platform: target.platform, scope: target.scope }]
            : [])
      : [];
    const safeCleanupKeys = new Set(
      props.controller.listPluginWriteBatchTargets(
        'cleanup',
        [...new Set(failedUninstallTargets.map((target) => target.pluginId))],
      ).map(batchTargetKey),
    );
    const failedCleanupTargets = failedUninstallTargets.filter((target) =>
      safeCleanupKeys.has(batchTargetKey(target)));
    const sourceRecoveryRoute = 'returnRoute' in result && result.returnRoute?.name === 'sourceDetail'
      ? result.returnRoute : undefined;
    const resumeConfigSourceDraft = operationKind === 'catalogGeneration'
      && sourceRecoveryRoute !== undefined
      && dirty
      && draftOwner?.startsWith(`${sourceRecoveryRoute.sourceId}/`)
      && props.controller.externalDrafts.some((draft) =>
        draft.kind === 'configDraft' && draft.owner === draftOwner);
    actions = storeOperation
      ? [
          { role: 'navigation', label: '返回存储概览', run: () => leaveResult({ name: 'catalogStoreOverview' }) },
          { label: '查看本次记录', run: () => {
            if (result.operationRecordId) go({ name: 'operationDiagnostic', recordId: result.operationRecordId });
          } },
        ]
      : taskOperation
      ? [
          ...(nestedTaskReturn && taskReturnRoute ? [{
            label: '返回剩余恢复任务',
            description: '保留父任务已选择的位置；返回后重新读取当前状态',
            status: 'success' as const,
            run: () => leaveResult(taskReturnRoute),
          }] : []),
          ...((partial || blocked) && (taskSummary?.retryTargets?.length ?? 0) > 0 ? [{
            label: `继续处理剩余 ${taskSummary!.retryTargets!.length} 项`,
            description: '重新检查失败的精确目标和必要依赖，并进入新的确认页',
            run: () => {
              props.controller.retryFailedPluginWriteTask();
              setFocus(0);
              setScrollOffset(0);
            },
          }] : []),
          ...(taskBlockedCount > 0 && taskReturnRoute ? [{
            label: `返回任务处理 ${taskBlockedCount} 个需决定项`,
            description: '受阻目标没有加入失败重试；返回后可查看原因和可用的下一步',
            status: 'warning' as const,
            run: () => leaveResult(taskReturnRoute),
          }] : []),
          ...(!nestedTaskReturn ? [{ role: result.state === 'succeeded' ? 'navigation' as const : undefined,
            label: '完成，返回我的插件', run: () => {
            if (taskBatchOrigin?.owner === 'batch-write'
              && taskBatchOrigin.flowId === batchDraft?.flowId) {
              setBatchDraft(undefined);
              setDirty(false);
            }
            leaveResult({ name: 'pluginList', mode: 'installed' });
          } }] : []),
          { label: '查看本次记录', run: () => {
            if (result.operationRecordId) go({ name: 'operationDiagnostic', recordId: result.operationRecordId });
          } },
        ]
      : batchOperation
      ? [
          ...((partial || blocked) && (resultSummary?.batch?.retryTargets?.length ?? 0) > 0 ? [{
            label: '仅重试失败目标',
            description: '重新读取失败根目标及其依赖，并进入新的确认页',
            run: () => {
              props.controller.retryFailedPluginWriteBatch();
              setFocus(0);
              setScrollOffset(0);
            },
          }] : []),
          { role: result.state === 'succeeded' ? 'navigation' : undefined,
            label: '返回我的插件', run: () => leaveResult() },
          { label: '查看本次记录', run: () => {
            if (result.operationRecordId) go({ name: 'operationDiagnostic', recordId: result.operationRecordId });
          } },
        ]
      : portableOperation
      ? blocked || partial ? [
          ...(portableReceipt?.verificationUnknown ? [{
            label: portableRecheckBusy ? '正在重新检查结果…' : '重新检查结果',
            description: portableRecheckBusy
              ? '正在读取 Skills CLI 当前状态；不会执行安装'
              : '只读取 Skills CLI 当前状态，不执行安装',
            disabled: portableRecheckBusy ? '只读检查进行中' : undefined,
            status: 'warning' as const,
            run: async () => {
              if (operationBusy.current) return;
              operationBusy.current = true;
              setPortableRecheckBusy(true);
              try {
                await props.controller.recheckPortableResult();
                setFocus(0);
                setScrollOffset(0);
              } finally {
                operationBusy.current = false;
                setPortableRecheckBusy(false);
              }
            },
          }] : []),
          ...(!portableReceipt?.verificationUnknown
            && (portableReceipt?.missing.length ?? 0) > 0
            && portableReceipt?.missing.every((target) => target.agent) ? [{
              label: '仅重试确认缺失的目标',
              description: '重新准备精确 Skill 与 Agent 组合，并进入新的确认页',
              run: () => { props.controller.startPortableRetryReviewPreparation(); },
            }] : []),
          { label: '返回修改', run: async () => {
            if (!pluginId) {
              leaveResult();
              return;
            }
            if (!await refreshPortableDraft(pluginId)) return;
            if (portableInstallFailed && portableReceipt?.agentMode === 'explicit') {
              props.controller.resetPortableFlowToPreview(
                pluginId,
                { name: 'portableAgentInput', pluginId },
                true,
              );
              return;
            }
            props.controller.resetPortableFlowToPreview(
              pluginId,
              { name: 'portableSkillSelect', pluginId },
              true,
            );
          } },
          { label: portableReturnLabel, run: () => { if (pluginId) props.controller.resetPortableFlowToPreview(pluginId); } },
        ] : [
          { role: 'navigation' as const, label: portableReturnLabel, run: () => {
            props.controller.discardPortableDraft();
            leaveResult();
          } },
          { label: '再安装其他 Skills', run: async () => {
            if (!pluginId) return;
            props.controller.resetPortableFlowToPreview(pluginId);
            await beginPortable(pluginId);
          } },
        ]
      : issueOperation && !dependencyRecovery
      ? blocked || partial
        ? [
            { label: '返回问题详情', run: () => blocked
              ? leaveResult()
              : failedIssue
                ? leaveResult({ name: 'issueDetail', issueId: failedIssue.issueId })
                : pluginId && failedTarget
                  ? leaveResult({ name: 'platform', pluginId, platform: failedTarget.platform })
                  : leaveResult() },
            { label: '重新检查问题', run: () => leaveResult({ name: 'issueList' }) },
          ]
        : [
            { role: 'navigation', label: '查看问题列表', run: () => leaveResult({ name: 'issueList' }) },
            { role: 'navigation', label: '返回首页', run: () => requestSessionNavigation('home') },
          ]
      : sourceOperation
      ? [{
          label: !blocked && 'returnRoute' in result && result.returnRoute?.name === 'pluginWriteTask'
            ? '重新准备插件更新' : blocked ? '返回修改' : partial ? '现在启用 / 重试'
              : resumeConfigSourceDraft ? '继续编辑未保存设置' : '查看来源',
          role: !blocked && !partial && !resumeConfigSourceDraft
            && !('returnRoute' in result && result.returnRoute?.name === 'pluginWriteTask')
            ? 'navigation' : undefined,
          run: () => blocked ? props.controller.resumeResultDraft() : leaveResult(),
        }, { role: !blocked && !partial ? 'navigation' : undefined,
          label: '返回首页', run: () => requestSessionNavigation('home') }]
      : configOperation && partial
      ? [
          ...configRetries.map(({ profile, targets }) => ({
            label: configRetries.length > 1 ? `重试应用 · ${configLayerLabel({ profile })}` : '重试应用',
            description: '先重新显示操作汇总，并重新读取当前状态',
            run: () => beginReview({
              kind: 'configSave',
              pluginId: configResultPluginId!,
              scope: 'user',
              ...configReadOptions({ profile, context: resultSummary?.configContext }),
              apply: true,
              retryApply: true,
              ...(targets ? { targets } : {}),
              updates: {},
              removeKeys: [],
            }),
          })),
          { label: invalidConfigResult ? '返回设置' : '返回修改', description: '重新打开已保存的设置层', run: () => leaveResult() },
          { label: '返回设置删除字段或重置设置层', description: '显式删除顶层字段或整个设置层', run: () => leaveResult() },
          { label: '保留设置并退出', run: () => requestExit({ code: 1, reason: 'partial' }) },
        ]
      : configOperation && blocked
      ? [
          { label: '返回设置', run: () => props.controller.resumeResultDraft() },
          { label: '返回首页', run: () => requestSessionNavigation('home') },
        ]
      : [{ role: !partial && !blocked && !blockedDependencyFailure ? 'navigation' : undefined,
        label: partial || blockedDependencyFailure ? '查看失败项' : successfulConfigOperation && configOrigin
        ? configOrigin.name === 'pluginPreview' ? '返回插件预览'
          : configOrigin.name === 'pluginWriteTask' ? '返回恢复任务' : '返回插件详情'
        : configOperation ? '查看插件'
          : action === 'uninstall' || action === 'cleanup' ? '返回插件详情' : '查看插件', run: () => {
      if (successfulConfigOperation && configOrigin) {
        leaveResult();
        return;
      }
      if ((partial || blockedDependencyFailure) && failedPluginId && failedTarget) {
        if (failedIssue) leaveResult({ name: 'issueDetail', issueId: failedIssue.issueId });
        else if (failedPluginPlatforms?.includes(failedTarget.platform)) {
          leaveResult({ name: 'platform', pluginId: failedPluginId, platform: failedTarget.platform });
        } else if (snapshot.viewModel?.plugins.some((entry) => entry.pluginId === failedPluginId)) {
          leaveResult({ name: 'pluginDetail', pluginId: failedPluginId });
        } else leaveResult({ name: 'pluginList', mode: 'installed' });
      } else if (pluginId && snapshot.viewModel?.plugins.some((entry) => entry.pluginId === pluginId)) {
        leaveResult({ name: 'pluginDetail', pluginId });
      }
      else leaveResult({ name: 'pluginList', mode: 'installed' });
    } }, ...((partial || blockedDependencyFailure) && failedPluginId && failedTarget && retryAction ? [{
      label: '重试失败部分',
      run: () => {
        const issueIntent = failedIssue && retryIssueAction
          ? issueWriteIntent(failedIssue, retryIssueAction)
          : undefined;
        return beginReview(issueIntent ?? {
          kind: 'pluginWrite',
          action: retryAction,
          pluginId: failedPluginId!,
          platform: failedTarget.platform,
          scope: failedTarget.scope,
        });
      },
    }] : []), { role: !partial && !blocked ? 'navigation' : undefined,
      label: '返回首页', run: () => requestSessionNavigation('home') }];
    if (snapshot.canResumeInstallDraft) {
      actions.unshift({ label: '返回修改', run: async () => {
        props.controller.resumeResultDraft();
        if (props.controller.snapshot.router.current.route.name === 'dependencyPlacement') {
          await props.controller.prepareInstallDependencyPlacement();
        }
        setFocus(0);
        setScrollOffset(0);
      } });
    }
    if (failedCleanupTargets.length > 0) {
      actions.unshift({
        label: '查看清理建议',
        description: `仅处理 ${failedCleanupTargets.length} 个有安全归属证据的失败位置；不使用强制清理`,
        status: 'warning',
        run: () => beginReview(failedCleanupTargets.length === 1 ? {
          kind: 'pluginWrite',
          action: 'cleanup',
          ...failedCleanupTargets[0]!,
        } : {
          kind: 'pluginWriteBatch',
          action: 'cleanup',
          selection: { kind: 'targets', targets: failedCleanupTargets },
          platform: failedCleanupTargets[0]!.platform,
          scope: failedCleanupTargets[0]!.scope,
        }),
      });
    }
    const visibleMessages = resultSummary?.messages?.slice(policy.mode === 'compact' ? -2 : -4) ?? [];
    const visibleChanges = resultSummary?.changes?.slice(0, policy.mode === 'compact' ? 2 : 4) ?? [];
    type ResultTarget = Omit<NonNullable<OperationResultSummary['targets']>[number], 'platform'>
      & ComponentDelivery & { platform: PlatformTarget; partialDelivery?: true };
    const resultTargetName = (target: ResultTarget): string =>
      target.pluginId
        ? props.controller.getPluginOverview(target.pluginId)?.displayName
          ?? target.pluginId.split('/').at(-1)!
        : `${agentLabel(target.platform)} · ${scopeLabel(target.scope)}`;
    const resultStatus = blocked ? 'error' : partial ? 'warning' : 'success';
    const resultTargets: ResultTarget[] = configOperation ? resultSummary?.configTargets ?? resultSummary?.targets ?? []
      : resultSummary?.targets ?? [];
    const configDiagnostics = resultSummary?.configDiagnostics ?? [];
    const permissionRecovery = inventoryRecoveryActions(configDiagnostics.filter(({ code }) =>
      code === 'permissionRelatedProjectUpdateIncomplete')).flatMap((action) => action.kind === 'manual' ? [action.message] : []);
    const configInvocationLines = [...permissionRecovery, ...skillInvocationResultLines(configDiagnostics, showTechnical),
      ...deliveryAdvisoryLines(configDiagnostics, showTechnical)];
    const configInvocationRows = configInvocationLines.flatMap((line) => wrapDisplayText(line, size.columns - 6))
      .map((line, index) => <Text key={`config-skill:${index}`} color={tuiTheme.statusColors.warning}>{line}</Text>);
    const configGroupRows = resultSummary?.configGroups?.map((group) => {
      const status = group.notStarted ? 'muted' as const : !group.configSaved ? 'error' as const
        : group.applyStatus === 'failed' || group.applyStatus === 'partial' ? 'warning' as const : 'success' as const;
      const outcome = group.notStarted ? '尚未保存' : !group.configSaved ? '保存失败'
        : group.applyStatus === 'failed' ? '已保存 · 应用失败'
        : group.applyStatus === 'partial' ? '已保存 · 部分应用'
          : group.applyStatus === 'succeeded' ? '已保存 · 已应用'
            : '已保存';
      return <ResultRow key={`config:${group.platform ?? 'common'}`} title={configLayerLabel({ profile: group.platform ?? 'common' })}
        description={group.errorCode} meta={outcome} status={status} compact />;
    }) ?? [];
    const commandResults = resultSummary?.commandResults ?? [];
    const isRemoval = resultSummary?.action === 'cleanup' || resultSummary?.action === 'uninstall';
    const retainedCommandPackage = (result: typeof commandResults[number]): boolean =>
      result.action === 'unchanged' && isRemoval;
    const commandResultRows = commandResults.map((result, index) => <ResultRow
      key={`command:${index}`}
      title={`${retainedCommandPackage(result) ? '保留' : ''}命令包 ${result.selector}`}
      description={`${result.action} · ${result.availability} · ${result.subcommands.length} 个子命令${result.hasFallback ? ' · 含通用入口' : ''}${retainedCommandPackage(result) ? ' · 所有项目共用' : ''}${result.errors[0] ? ` · ${result.errors[0].code}` : ''}`}
      meta={retainedCommandPackage(result) ? '保留' : result.state === 'completed' ? '完成' : result.state === 'partial' ? '部分完成' : '失败'}
      status={result.state === 'completed' ? 'success' : result.state === 'partial' ? 'warning' : 'error'}
      compact={policy.mode === 'compact'}
    />);
    const hasPreservedTarget = resultTargets.some((target) =>
      target.state === 'completed' || target.state === 'kept');
    const prioritizedTargets = [...resultTargets].sort((left, right) => {
      const priority = (target: typeof left): number => target.state === 'failed' ? 0
        : target.state === 'skipped' ? 1 : target.relation === 'requested' ? 2 : 3;
      return priority(left) - priority(right);
    });
    const targetResultRows = prioritizedTargets.flatMap((target) => {
      const advisory = configDiagnostics.some(({ code, subject, severity }) => severity === 'warning' && isInstallationAdvisory(code)
        && subject?.pluginId === target.pluginId && subject?.target === target.platform && subject?.scope === target.scope);
      const state = target.partialDelivery ? { label: '部分完成', status: 'warning' as const }
        : target.state !== 'failed' && !target.errorCode && target.satisfaction === 'not-applicable' ? { label: '当前平台无适用组件', status: 'success' as const }
          : (target.state === 'completed' || target.state === 'kept') && (advisory || hasComponentDeliveryNotice(target))
            ? { label: '已安装 · 有提示', status: 'success' as const } : operationTargetStateLabel(target.state);
      const relation = target.relation === 'requested' ? '你选择的插件'
        : target.relation === 'direct' ? '直接依赖' : target.relation === 'transitive' ? '间接依赖' : undefined;
      const targetDescription = configOperation
        ? [agentLabel(target.platform), scopeLabel(target.scope), target.errorCode].filter(Boolean).join(' · ')
        : relation;
      const key = `${target.pluginId ?? ''}:${target.platform}:${target.scope}`;
      return [<ResultRow key={key} title={resultTargetName(target)}
        description={targetDescription} meta={state.label} status={state.status ?? 'muted'} compact={policy.mode === 'compact'} />,
      ...componentDeliveryLines(target).flatMap((line) => wrapDisplayText(line, size.columns - 6))
        .map((line, index) => <Text key={`${key}:component:${index}`} color={tuiTheme.statusColors.muted}>{line}</Text>)];
    });
    const generalResultRows = [...configInvocationRows, ...configGroupRows, ...targetResultRows, ...commandResultRows];
    const baseResultPaginationTotal = Math.max(
      generalResultRows.length,
      taskSummary?.rootResults.reduce((count, root) =>
        count + 1 + (taskSummary.requestedTargets.filter((target) =>
          target.pluginId === root.pluginId).length), 0) ?? 0,
      (resultSummary?.batch?.rootResults.length ?? 0) + resultTargets.length,
    );
    const resultExtraRows = (resultSummary?.elapsedMs !== undefined ? 1 : 0)
      + visibleMessages.length
      + visibleChanges.length
      + (partial && hasPreservedTarget && resultTargets.some((target) => target.state === 'skipped') ? 1 : 0);
    const portableSelectedSkills = portableReceipt?.selectedSkills
      ?? snapshot.portableResultSkills
      ?? [];
    type PortableResultPair = {
      skill: string;
      agent?: string;
      state: 'verified' | 'missing' | 'unknown';
    };
    const portablePairKey = (pair: Pick<PortableResultPair, 'skill' | 'agent'>): string =>
      `${pair.skill}\0${pair.agent ?? ''}`;
    const portablePairs = new Map<string, PortableResultPair>();
    const addPortablePair = (pair: PortableResultPair): void => {
      const key = portablePairKey(pair);
      const previous = portablePairs.get(key);
      const priority = { verified: 0, missing: 1, unknown: 2 } as const;
      if (!previous || priority[pair.state] >= priority[previous.state]) portablePairs.set(key, pair);
    };
    for (const record of portableReceipt?.verified ?? []) {
      if (record.agents.length === 0) addPortablePair({ skill: record.name, state: 'verified' });
      else for (const agent of record.agents) addPortablePair({ skill: record.name, agent, state: 'verified' });
    }
    for (const target of portableReceipt?.missing ?? []) {
      addPortablePair({ skill: target.skill, ...(target.agent ? { agent: target.agent } : {}), state: 'missing' });
    }
    for (const target of portableReceipt?.unknown ?? []) {
      addPortablePair({ skill: target.skill, ...(target.agent ? { agent: target.agent } : {}), state: 'unknown' });
    }
    if (!(portableReceipt && 'attemptedTargets' in portableReceipt)) {
      for (const skill of portableSelectedSkills) {
        const represented = [...portablePairs.values()].some((pair) => pair.skill === skill);
        if (!represented) addPortablePair({ skill, state: 'unknown' });
      }
    }
    const prioritizedPortablePairs = [...portablePairs.values()].sort((left, right) => {
      const priority = { unknown: 0, missing: 1, verified: 2 } as const;
      return priority[left.state] - priority[right.state]
        || left.skill.localeCompare(right.skill, 'en')
        || (left.agent ?? '').localeCompare(right.agent ?? '', 'en');
    });
    const portableSkillLimit = 1;
    const resultPaginationTotal = result.operationKind === 'portableInstall'
      ? prioritizedPortablePairs.length
      : baseResultPaginationTotal;
    const portableSkillPage = pagedItems(prioritizedPortablePairs.length, portableSkillLimit);
    const portableSkillOffset = portableSkillPage.offset;
    const visiblePortablePairs = prioritizedPortablePairs.slice(
      portableSkillOffset,
      portableSkillOffset + portableSkillLimit,
    );
    const portableResultRange = prioritizedPortablePairs.length > 0
      ? `第 ${portableSkillOffset + 1}–${portableSkillOffset + visiblePortablePairs.length} 项，共 ${prioritizedPortablePairs.length} 项`
      : undefined;
    const portablePairStateLabel = (pair: PortableResultPair): string =>
      blocked ? result.writeMayHaveCompleted ? '结果未知' : '未执行'
        : pair.state === 'unknown' ? '结果未知'
          : pair.state === 'missing' ? '确认缺失' : '已验证';
    const selectedPortablePair = portableResultDetailOpen
      ? prioritizedPortablePairs.find((pair) =>
          portablePairKey(pair) === portableResultDetailPairKey.current)
      : visiblePortablePairs[0];
    readingText = portableResultDetailOpen ? selectedPortablePair ? [
      `Skill · ${selectedPortablePair.skill}`,
      `Agent · ${selectedPortablePair.agent ?? '无法确认'}`,
      `状态 · ${portablePairStateLabel(selectedPortablePair)}`,
      ...(portableResultScope ? [`范围 · ${scopeLabel(portableResultScope)}`] : []),
      ...(portableReceipt?.recovery ? [`安全恢复 · ${portableReceipt.recovery}`] : []),
      ...(portableReceipt?.failureCode ? [`failure code · ${portableReceipt.failureCode}`] : []),
      ...(portableReceipt ? [`verification missing · ${portableReceipt.missing.length}`,
        `Skills CLI version · ${portableReceipt.skillsCliVersion}`,
        `materialization digest · ${portableReceipt.materializationDigest}`] : []),
      ...(resultSummary?.elapsedMs !== undefined ? [`elapsed · ${resultSummary.elapsedMs} ms`] : []),
    ].join('\n') : '当前结果已变化。请返回结果摘要。' : [
      ...(taskOperation && splitTaskReview ? splitTaskLines(splitTaskReview) : []),
      resultSummary?.message ?? (blocked ? result.message : '操作结果'),
      ...configInvocationLines,
      ...(resultSummary?.messages ?? []).map(productResultMessage),
      ...(resultSummary?.changes ?? []),
      ...(resultSummary?.warnings ?? []),
      ...(resultSummary?.recoveryActions ?? []),
      ...prioritizedTargets.map((target) =>
        `${resultTargetName(target)} · ${agentLabel(target.platform)} · ${scopeLabel(target.scope)} · ${target.partialDelivery ? '部分完成' : operationTargetStateLabel(target.state).label}`),
      ...commandResults.flatMap((result) => commandPackageResultLines(result, isRemoval)),
      ...prioritizedPortablePairs.map((pair) =>
        `${pair.skill} · ${pair.agent ?? 'Agent 未确认'} · ${portablePairStateLabel(pair)}`),
      ...(taskSummary?.rootResults ?? []).map((root) => `${root.pluginId} · ${root.state}`),
      ...(resultSummary?.batch?.rootResults ?? []).map((root) => `${root.pluginId} · ${root.state}`),
    ].join('\n');
    const portableResultDetailPageRows = responsiveBudget(5, 10);
    const portableDetailPage = readerPage({ text: readingText, columns: size.columns - 2,
      rows: portableResultDetailPageRows, page: portableResultDetailOffset + 1 });
    if (portableOperation && portableResultDetailOpen) {
      title = '当前结果完整字段';
      description = '按行显示当前 Skill、Agent、状态和技术证据。';
      help = '←→ 阅读全部字段 · ↑↓ 移动 · Enter 选择 · Esc 返回结果摘要';
      actions = [
        { label: '返回结果摘要', run: () => {
          setPortableResultDetailOpen(false);
          setPortableResultDetailOffset(0);
          setFocus(portableResultDetailReturnFocus.current);
          setScrollOffset(0);
        } },
      ];
    } else if (portableOperation) {
      const detailAction: ActionItem | undefined = selectedPortablePair ? {
        actionId: 'portable-result-full-fields',
        label: '查看当前结果完整字段',
        run: () => {
          portableResultDetailPairKey.current = portablePairKey(selectedPortablePair);
          portableResultDetailReturnFocus.current = focus;
          setPortableResultDetailOpen(true);
          setPortableResultDetailOffset(0);
          setFocus(0);
          setScrollOffset(0);
        },
      } : undefined;
      actions = [
        ...actions.slice(0, 1),
        ...(detailAction ? [detailAction] : []),
        ...actions.slice(1),
      ];
    }
    const portableTechnicalFieldCount = portableReceipt
      ? 3 + (portableReceipt.failureCode ? 1 : 0)
          + (policy.mode === 'compact' ? 0 : resultSummary?.elapsedMs !== undefined ? 1 : 0)
      : 1;
    const portableFixedRows = (portableRecheckBusy ? 1 : 0) + (showTechnical
      ? 1 + portableSkillLimit + (portableResultScope && policy.mode !== 'compact' ? 1 : 0)
        + (portableResultAgentMode === 'automatic' && policy.mode !== 'compact' ? 1 : 0)
        + (portableReceipt?.recovery ? 1 : 0)
        + (policy.mode === 'compact' ? 0 : 1) + portableTechnicalFieldCount
      : 3 + portableSkillLimit + 1
        + (portableResultAgentMode === 'automatic' ? 1 : 0)
        + (portableReceipt?.recovery ? 1 : 0));
    currentActionViewportLineBudget = pageActionBudget(portableOperation
      ? portableResultDetailOpen
        ? portableDetailPage.lines.length + 1
        : portableFixedRows
      : resultPaginationTotal > 1 ? 7 : 8);
    const resultActionViewport = actionViewport(actions, true, focus, scrollOffset,
      currentActionViewportLineBudget);
    const resultTargetLimit = Math.max(1, prefixRowLimit(
      generalResultRows.map(() => policy.mode === 'compact' ? 1 : 2),
      pageActionBudget() - 3 - resultActionViewport.limit - resultExtraRows,
    ));
    const resultTargetPage = pagedItems(generalResultRows.length, resultTargetLimit);
    const visibleResultRows = generalResultRows.slice(resultTargetPage.offset, resultTargetPage.offset + resultTargetLimit);
    const portableTechnicalSummary = showTechnical;
    const portableRows = visiblePortablePairs.map((pair) => {
      const status = blocked || pair.state !== 'verified' ? 'warning' as const : 'success' as const;
      const stateLabel = portablePairStateLabel(pair);
      const meta = `${stateLabel} · Agent：${pair.agent ?? '无法确认'}`;
      return <ResultRow
        key={portablePairKey(pair)}
        title={pair.skill}
        meta={meta}
        status={status}
        compact
      />;
    });
    const portableTechnicalRows = portableReceipt
      ? [
            ...(portableReceipt.failureCode
              ? [<StaticRow key="failure-code" title="failure code" meta={portableReceipt.failureCode} compact />]
              : []),
            <StaticRow key="verification-missing" title="verification missing" meta={
              policy.mode === 'compact' && resultSummary?.elapsedMs !== undefined
                ? `${portableReceipt.missing.length} · elapsed ${resultSummary.elapsedMs} ms`
                : String(portableReceipt.missing.length)
            } compact />,
            <StaticRow key="skills-cli-version" title="Skills CLI version" meta={portableReceipt.skillsCliVersion} compact />,
            <StaticRow key="materialization-digest" title="materialization digest" meta={portableReceipt.materializationDigest} compact />,
            ...(policy.mode !== 'compact' && resultSummary?.elapsedMs !== undefined
              ? [<StaticRow key="elapsed" title="elapsed" meta={`${resultSummary.elapsedMs} ms`} compact />]
              : []),
          ]
      : [
          <StaticRow key="failure-code" title="failure code" meta={'code' in result ? result.code : 'operationFailed'} compact />,
        ];
    const resetDispositionText = resultSummary?.resetDisposition === 'absent'
      ? '设置层原本不存在；没有删除内容'
      : resultSummary?.resetDisposition === 'deletedFile'
        ? '已删除设置文件'
        : resultSummary?.resetDisposition === 'unlinkedSymlink'
          ? '已解除设置路径符号链接；链接目标未修改'
          : resultSummary?.resetDisposition === 'quarantinedDirectory'
            ? `设置路径是目录；已隔离为 ${resultSummary.quarantineBasename ?? '安全隔离目录'}`
            : undefined;
    const taskRootResults = taskSummary?.rootResults ?? [];
    const blockedTaskTargets = new Map((taskSummary?.blockedTargets ?? []).map((entry) => [
      [entry.target.pluginId, entry.target.platform, entry.target.scope].join('\0'), entry,
    ]));
    const taskRootState = (state: typeof taskRootResults[number]['state']): {
      label: string;
      status: NonNullable<ActionItem['status']>;
    } => {
      if (state === 'completed') return { label: '完成', status: 'success' };
      if (state === 'kept') return { label: '无需更改', status: 'success' };
      if (state === 'partial') return { label: '部分完成', status: 'warning' };
      if (state === 'failed') return { label: '失败', status: 'error' };
      if (state === 'notStarted') return { label: '未开始', status: 'muted' };
      return { label: '待确认', status: 'warning' };
    };
    const taskSelectedPluginRows = taskRootResults.map((root) => {
      const rootState = taskRootState(root.state);
      const rootName = props.controller.getPluginOverview(root.pluginId)?.displayName
        ?? root.pluginId.split('/').at(-1)!;
      const requestedTargets = taskSummary?.requestedTargets.filter((target) =>
        target.pluginId === root.pluginId) ?? [];
      return <ResultRow
        key={`root:${root.pluginId}`}
        title={rootName}
        description={`${requestedTargets.length} 个使用位置`}
        meta={rootState.label}
        status={rootState.status}
        compact
      />;
    });
    const taskLocationItems = taskRootResults.flatMap((root) => {
      return root.targets.map((target) => {
          const targetPluginId = target.pluginId ?? root.pluginId;
          const key = [targetPluginId, target.platform, target.scope].join('\0');
          const blockedTarget = blockedTaskTargets.get(key);
          const targetState = blockedTarget ? { label: '待确认', status: 'warning' as const }
            : target.state === 'completed' ? { label: '完成', status: 'success' as const }
              : target.state === 'kept' ? { label: '无需更改', status: 'success' as const }
                : target.state === 'failed' ? { label: '失败', status: 'error' as const }
                  : { label: '未开始', status: 'muted' as const };
          const relation = target.relation === 'direct' ? '直接依赖'
            : target.relation === 'transitive' ? '间接依赖' : '所选插件位置';
          return {
            key: `target:${root.pluginId}:${key}`,
            title: `${root.pluginId}${targetPluginId === root.pluginId ? '' : ` → ${targetPluginId}`} · ${agentLabel(target.platform)} · ${scopeLabel(target.scope)}`,
            description: blockedTarget
              ? pluginWriteTaskBlockLabel(blockedTarget.reason)
              : `${relation}${target.errorCode ? ` · ${target.errorCode}` : ''}`,
            meta: `${targetState.label}${target.errorCode ? ` · ${target.errorCode}` : ''}`,
            status: targetState.status,
            compact: !blockedTarget,
          };
        });
    });
    const taskLocationRows = taskLocationItems.map(({ key, ...item }) => <ResultRow key={key} {...item} />);
    if (taskOperation) readingText = [
      resultSummary?.message ?? (blocked ? result.message : '操作结果'),
      ...(resultSummary?.messages ?? []).map(productResultMessage),
      ...(resultSummary?.changes ?? []),
      ...(resultSummary?.warnings ?? []),
      ...(resultSummary?.recoveryActions ?? []),
      ...taskRootResults.map((root) => `${root.pluginId} · ${taskRootState(root.state).label}`),
      ...taskLocationItems.flatMap((item) => [`${item.title} · ${item.meta}`, item.description]),
    ].join('\n');
    const batchPluginResultRows = (resultSummary?.batch?.rootResults ?? []).map((root) => {
      const rootState = taskRootState(root.state);
      const rootName = props.controller.getPluginOverview(root.pluginId)?.displayName
        ?? root.pluginId.split('/').at(-1)!;
      return <ResultRow
        key={`batch-root:${root.pluginId}`}
        title={rootName}
        description={`${root.targets.length} 个使用位置`}
        meta={rootState.label}
        status={rootState.status}
        compact
      />;
    });
    const batchLocationResultRows = prioritizedTargets.map((target) => {
      const state = operationTargetStateLabel(target.state);
      const relation = target.relation === 'requested' ? '你选择的插件'
        : target.relation === 'direct' ? '直接依赖'
          : target.relation === 'transitive' ? '间接依赖' : undefined;
      return <ResultRow
        key={`batch-target:${target.pluginId ?? ''}:${target.platform}:${target.scope}`}
        title={`${resultTargetName(target)} · ${agentLabel(target.platform)} · ${scopeLabel(target.scope)}`}
        description={relation}
        meta={state.label}
        status={state.status ?? 'muted'}
        compact
      />;
    });
    const taskResultLimit = Math.max(1, pageActionBudget(5) - resultActionViewport.limit);
    const pluginResultRows = taskOperation ? taskSelectedPluginRows : batchPluginResultRows;
    const locationResultRows = [...(taskOperation ? taskLocationRows : batchLocationResultRows), ...commandResultRows];
    const combinedResultRows = [...pluginResultRows, ...locationResultRows];
    const actualResultRows = taskOperation || batchOperation ? combinedResultRows.length
      : portableOperation ? prioritizedPortablePairs.length : generalResultRows.length;
    const actualResultPageRows = taskOperation || batchOperation ? taskResultLimit
      : portableOperation ? portableSkillLimit : resultTargetLimit;
    if (!portableResultDetailOpen && actualResultRows > actualResultPageRows) {
      referenceDetailPagination = { total: actualResultRows, pageRows: actualResultPageRows };
    }
    const taskResultPage = pagedItems(combinedResultRows.length, taskResultLimit);
    const taskResultOffset = taskResultPage.offset;
    const visiblePluginResultRows = taskResultOffset < pluginResultRows.length
      ? pluginResultRows.slice(taskResultOffset, taskResultOffset + taskResultLimit) : [];
    const visibleLocationStart = Math.max(0, taskResultOffset - pluginResultRows.length);
    const remainingResultRows = taskResultLimit - visiblePluginResultRows.length;
    const visibleLocationResultRows = locationResultRows.slice(
      visibleLocationStart,
      visibleLocationStart + remainingResultRows,
    );
    if (taskOperation || batchOperation || resultTargetPage.pageCount > 1
      || prioritizedPortablePairs.length > portableSkillLimit) {
      help = '←→ 查看全部项目 · ↑↓ 移动 · Enter 选择 · Esc 返回';
    }
    content = taskOperation || batchOperation ? <Box flexDirection="column">
      {visiblePluginResultRows.length > 0 ? <ResultCard status={resultStatus} title="插件结果" meta={`${pluginResultRows.length} 个插件`}>
        {visiblePluginResultRows}
      </ResultCard> : null}
      {visibleLocationResultRows.length > 0 ? <ResultCard status={resultStatus} title="使用位置与所需插件" meta={`${locationResultRows.length} 项`}>
        {visibleLocationResultRows}
      </ResultCard> : null}
      {taskResultPage.pageCount > 1
        ? <Pager page={taskResultPage.page} pageCount={taskResultPage.pageCount} columns={size.columns - 2} /> : null}
      <SemanticRows actions={actions} focus={focus} kind="action" compact offset={resultActionViewport.offset} limit={resultActionViewport.limit} />
    </Box> : portableOperation ? <Box flexDirection="column">
      {portableRecheckBusy
        ? <ProgressRow title="正在重新检查结果" description="只读取 Skills CLI 当前状态，不执行安装"
            state="active" compact={policy.mode === 'compact'} />
        : null}
      {portableResultDetailOpen ? <>
        {readingPage(readingText, size.columns - 2, portableResultDetailPageRows, 'portable')}
      </> : portableTechnicalSummary ? <>
        <StaticRow
          title={blocked ? '安装未开始或结果未确认' : partial ? '部分 Skills 未确认' : '通用 Skills 安装结果'}
          meta={portableResultScope && policy.mode === 'compact'
            ? `${portableResultRange ?? ''} · ${scopeLabel(portableResultScope)}` : portableResultRange}
          status={resultStatus}
          compact
        />
        {portableRows}
        {portableResultScope && policy.mode !== 'compact'
          ? <StaticRow title="范围" meta={scopeLabel(portableResultScope)} compact /> : null}
        {portableResultAgentMode === 'automatic' && policy.mode !== 'compact'
          ? <StaticRow title="Agent" meta="自动选择可用 Agent" compact /> : null}
        {portableReceipt?.recovery ? <StaticRow title={`安全恢复：${portableReceipt.recovery}`} status="warning" compact /> : null}
        {policy.mode === 'compact' ? null : <StaticRow title="技术详情" status="muted" compact />}
        {portableTechnicalRows}
      </> : <>
      <ResultCard status={resultStatus} title={blocked ? '安装未开始或结果未确认' : partial ? '部分 Skills 未确认' : '通用 Skills 安装结果'}
        meta={portableResultRange}>
      {portableRows}
        {portableResultScope ? <StaticRow title="范围" meta={scopeLabel(portableResultScope)} compact /> : null}
        {portableResultAgentMode === 'automatic'
          ? <StaticRow title="Agent" meta="自动选择可用 Agent" compact /> : null}
        {portableReceipt?.recovery
          ? <StaticRow title={`安全恢复：${portableReceipt.recovery}`} status="warning" compact />
          : null}
      </ResultCard>
      </>}
      {!portableResultDetailOpen && portableSkillPage.pageCount > 1
        ? <Pager page={portableSkillPage.page} pageCount={portableSkillPage.pageCount} columns={size.columns - 2} /> : null}
      <SemanticRows actions={actions} focus={focus} kind="action" compact offset={resultActionViewport.offset} limit={resultActionViewport.limit} />
    </Box> : <Box flexDirection="column">
      <ResultCard status={resultStatus}
        title={blockedDependencyFailure ? '依赖安装没有完成'
          : blocked ? result.writeMayHaveCompleted ? '结果未确认' : '操作未完成'
            : sourceOperation ? '来源配置写入已完成'
              : dependencyTargets ? partial ? '依赖安装没有全部完成' : '操作已完成'
                : resultSummary?.message ?? '状态已变化，请重新确认'}
        meta={resultTargets.length > 0 ? `${resultTargets.length} 个目标` : undefined}>
        {resetDispositionText ? <StaticRow title={resetDispositionText} status="success" compact /> : null}
        {visibleResultRows}
        {resultTargetPage.pageCount > 1 ? <Pager page={resultTargetPage.page}
          pageCount={resultTargetPage.pageCount} columns={size.columns - 6} /> : null}
        {partial && hasPreservedTarget && resultTargets.some((target) => target.state === 'skipped')
          ? <StaticRow title="未执行的目标没有写入；已完成或已保留的目标保持可用。" status="muted" compact /> : null}
        {configOperation && partial && !invalidConfigResult && configRetries.length > 0
          ? <Callout status="warning" title="恢复指引" description="选择“重试应用”可以重新审阅未完成的平台。" /> : null}
        {resultSummary?.elapsedMs !== undefined
          ? <StaticRow title="已用时" meta={`${Math.floor(resultSummary.elapsedMs / 1_000)}s`} /> : null}
        {visibleMessages.map((message, index) => <StaticRow key={`${index}:${message}`}
          title={productResultMessage(message)} status="muted" compact />)}
      </ResultCard>
      <SemanticRows actions={actions} focus={focus} kind="action" compact offset={resultActionViewport.offset} limit={resultActionViewport.limit} />
    </Box>;
  } else if (route.name === 'pluginContent' && plugin) {
    const overview = props.controller.getPluginContentOverview(plugin.pluginId);
    const contentState = props.controller.getPluginContentState(plugin.pluginId);
    const contentAvailable = overview?.evidence === 'catalogBundle';
    breadcrumb = `${plugin.displayName} / 内容详情`;
    context = contentState === 'loading' ? '正在读取'
      : contentAvailable ? undefined : '内容不可用';
    title = '内容详情';
    description = undefined;
    const reader = contentReader?.pluginId === plugin.pluginId ? contentReader : undefined;
    const activeType = snapshot.router.current.context.contentTypeTab ?? 'all';
    const installedVersions = [...new Set((plugin.update?.targets ?? [])
      .flatMap((target) => target.installedVersion ? [target.installedVersion] : []))];
    const versionDiffers = contentAvailable
      && installedVersions.some((version) => version !== overview.pluginVersion);
    const allItems = overview?.items ?? [];
    const visibleTypes = [...new Set(allItems.map((item) => item.type))];
    const typeTabs: Array<'all' | PluginContentType> = ['all', ...visibleTypes];
    const selectedType = activeType === 'all' || visibleTypes.includes(activeType) ? activeType : 'all';
    const searchedItems = allItems.filter((item) => contentMatches(query, item));
    const items = searchedItems.filter((item) => selectedType === 'all' || item.type === selectedType);
    moveContentType = (direction) => {
      const next = typeTabs[(typeTabs.indexOf(selectedType) + direction + typeTabs.length) % typeTabs.length]!;
      const selectedId = items[focus]?.id;
      const nextItems = searchedItems.filter((item) => next === 'all' || item.type === next);
      const retained = nextItems.findIndex((item) => item.id === selectedId);
      props.controller.updatePageContext({ contentTypeTab: next });
      setFocus(retained >= 0 ? retained : 0);
      setScrollOffset(0);
      setBatchTargetOffset(0);
    };
    const itemActions: ActionItem[] = items.map((item) => ({
      actionId: `content:${item.id}`,
      label: item.name,
      ...(item.issue ? { status: 'warning' as const } : {}),
      run: () => {
        if (!contentItemHasReader(item, size.columns - 2)) return;
        setContentReader({ pluginId: plugin.pluginId, itemId: item.id,
          returnLineOffset: batchTargetOffset });
        setBatchTargetOffset(0);
      },
    }));
    bottomActions = [
      ...(overview?.coverageIssue ? [{ actionId: 'content-coverage-issue',
        label: '查看清单读取问题', status: 'warning' as const,
        run: () => { setContentReader({ pluginId: plugin.pluginId,
          returnLineOffset: batchTargetOffset }); setBatchTargetOffset(0); } }] : []),
      { actionId: 'content-technical', label: '查看技术详情',
        run: () => go({ name: 'pluginTechnical', pluginId: plugin.pluginId }) },
    ];
    actions = [...itemActions, ...bottomActions];
    if (reader) {
      const item = allItems.find((candidate) => candidate.id === reader.itemId);
      readingText = item ? [
        `名称 ${item.name}`, `类型 ${contentTypeLabels[item.type]}`,
        `适用工具 ${item.tools.length ? item.tools.join('、') : '未确认'}`,
        ...(item.descriptionState !== 'issue' && item.description ? [`简介 ${item.description}`] : []),
        ...(item.issue ? [`读取问题 ${item.issue.code}`, item.issue.message] : []),
      ].join('\n') : overview?.coverageIssue
        ? [`清单覆盖 ${overview.coverage ?? '未确认'}`,
          `读取问题 ${overview.coverageIssue.code}`, overview.coverageIssue.message].join('\n') : '';
      title = item ? item.name : '清单读取问题';
      description = undefined;
      help = '←→ 或 PgUp/PgDn 阅读 · y 复制全文 · Esc 返回清单';
      content = readingPage(readingText, size.columns - 2, pageActionBudget(1));
    } else {
      const cardWidth = size.columns - 2;
      const lineLimit = 3;
      const layouts = items.map((item) => contentItemCardLayout(item, cardWidth));
      entityCardNavigation = { itemCount: items.length, factRows: layouts.map((card) => card.factRows), lineLimit };
      const coverageState = overview?.coverage ?? (contentAvailable ? 'complete' : 'unavailable');
      const showCoverage = contentAvailable && coverageState === 'partial';
      const showUnavailable = contentState !== 'loading' && coverageState === 'unavailable';
      const emptyHint = contentAvailable && coverageState !== 'unavailable' && items.length === 0
        && (query || selectedType !== 'all');
      const viewport = rowViewport({
        rowHeights: [...layouts.map((card, index) => contentItemCardWindowHeight(card,
          index === focus ? batchTargetOffset : 0, lineLimit)), ...bottomActions.map(() => 1)],
        focus, requestedOffset: scrollOffset,
        rowBudget: pageActionBudget(1 + Number(visibleTypes.length > 0) + 1
          + Number(showCoverage) + Number(showUnavailable && contentAvailable) + Number(emptyHint)),
      });
      help = `↑↓ 浏览内容 · ←→ 切换类型 · / 搜索 · a 下方操作${items[focus]
        && contentItemHasReader(items[focus]!, cardWidth) ? ' · Enter 阅读' : ''} · Esc 返回`;
      content = <Box flexDirection="column">
        <QueryHeader width={cardWidth}
          tabs={visibleTypes.length > 0 ? { label: '类型', items: typeTabs.map((type) => ({ id: type,
            label: type === 'all' ? '全部' : contentTypeLabels[type],
            count: type === 'all' ? searchedItems.length
              : searchedItems.filter((item) => item.type === type).length })), currentId: selectedType } : undefined}
          search={{ value: query, placeholder: '名称或可信简介', input: searchFocus
            ? <InputDisplay value={query} cursor={searchCursor}
              columns={querySearchWidth(size.columns - 2)} /> : undefined }} />
        {contentAvailable ? <Box width={cardWidth} justifyContent="space-between" height={1} overflow="hidden">
          <Text color={tuiTheme.colors.muted}>内容版本 <Text color={tuiTheme.colors.text}>{overview.pluginVersion}</Text></Text>
          <Text color={versionDiffers ? tuiTheme.roles.change : tuiTheme.colors.muted} wrap="truncate-end">
            安装 {installedVersions.length ? installedVersions.join('、') : '未确认'}
          </Text>
        </Box> : contentState === 'loading'
          ? <StaticRow title="正在读取内容" status="muted" compact />
          : <StaticRow title="内容暂不可用" status="warning" compact />}
        {showCoverage ? <StaticRow title="清单覆盖不完整；数量仅含已确认条目" status="warning" compact /> : null}
        {showUnavailable && contentAvailable
          ? <StaticRow title="清单无法确认" status="warning" compact /> : null}
        {emptyHint ? <Text color={tuiTheme.colors.muted}>当前条件无匹配；查询保持原样。</Text> : null}
        {contentAvailable && allItems.length === 0 && coverageState === 'complete'
          ? <Text color={tuiTheme.colors.muted}>当前目录没有内容条目。</Text> : null}
        <ContentViewport>{actions.slice(viewport.offset, viewport.offset + viewport.limit)
          .map((action, visibleIndex) => {
            const index = viewport.offset + visibleIndex;
            if (index >= items.length) return <SemanticRows key={action.actionId} actions={actions}
              focus={searchFocus ? -1 : focus} kind="action" compact offset={index} limit={1} />;
            return <ContentItemCard key={action.actionId} item={items[index]!}
              width={cardWidth} focused={!searchFocus && focus === index}
              lineOffset={focus === index ? batchTargetOffset : 0} lineLimit={lineLimit} />;
          })}</ContentViewport>
      </Box>;
    }
  } else if (route.name === 'pluginTechnical' && plugin) {
    breadcrumb = `${plugin.displayName} / 技术详情`;
    context = '只读';
    title = plugin.capabilityUnsupported ? 'Capability 技术详情' : '安装与身份详情';
    description = plugin.capabilityUnsupported
      ? '当前 AW CLI 不支持此插件所需 capability。'
      : '默认页面不会展示这些内部信息。';
    actions = [{ role: 'navigation' as const, label: '返回插件', run: back }];
    const prioritizedComponents = plugin.technicalComponents.filter((component) =>
      !route.platform || component.platform === route.platform
        && (!route.scope || component.scope === route.scope || component.scope === undefined))
      .sort((left, right) => {
      const priority = (state: typeof left.state): number => state === 'error' ? 0
        : state === 'partial' ? 1 : state === 'absent' ? 2 : 3;
      return priority(left.state) - priority(right.state);
    });
    const technicalFields = [
      `canonical pluginId · ${plugin.pluginId}`,
      `来源 · ${plugin.sourceId}`,
      ...(route.platform ? [`目标平台 · ${platformLabel(route.platform)}`] : []),
      ...(route.scope ? [`目标位置 · ${scopeLabel(route.scope)}`] : []),
      ...prioritizedComponents.map((component) =>
        `组件 · ${component.state === 'absent' ? '缺失' : component.state}${component.errorCode ? ` · ${component.errorCode}` : ''} · ${component.key} · ${platformLabel(component.platform)} · ${component.shared ? '平台共享' : scopeLabel(component.scope!)}`),
      ...(plugin.capabilityUnsupported ? [
        'failure code · awCapabilityUnsupported',
        'capability 状态 · 当前 AW CLI 不支持',
        `缺少 capability · ${plugin.missingCapabilities?.join('、') ?? 'Status 未提供具体 capability'}`,
        `恢复方向 · ${plugin.capabilityRecovery ?? '升级 AW CLI 到支持所需 capability 的版本后重试。'}`,
      ] : []),
      ...plugin.installedPlacements.filter((placement) =>
        !route.platform || placement.platform === route.platform).flatMap((placement) => {
        if (placement.state === 'installed' && route.scope) {
          const scoped = placement.scopedPlacements?.find((entry) => entry.scope === route.scope);
          if (placement.scope !== route.scope && !scoped) return [];
          const target = scoped ? { ...placement, ...scoped, scopedPlacements: undefined } : placement;
          return [`${platformLabel(placement.platform)} · ${scopeLabel(route.scope)} target · ${placementStatus(target).value}`];
        }
        return [`${platformLabel(placement.platform)} target · ${placementStatus(placement).value}`];
      }),
      ...(route.platform && route.scope ? (props.controller.getPluginDetailSubject(plugin.pluginId)?.placements
        .filter((entry) => entry.platform === route.platform && entry.scope === route.scope)
        .map((entry) => `观察 · ${entry.observation === 'unknown' ? '未确认' : '已检查'} · 安装版本 ${entry.installedVersion ?? '未确认'}`)
        ?? []) : []),
    ];
    readingText = technicalFields.join('\n');
    content = <Box flexDirection="column">
      {readingPage(readingText, size.columns - 2, Math.max(1, pageActionBudget(4) - 1))}
      <SemanticRows actions={actions} focus={focus} kind="action" compact />
    </Box>;
  } else {
    const missingPlugin = definition.entity === 'plugin' && plugin === undefined;
    const missingIssue = definition.entity === 'issue' && issue === undefined;
    const missingConfigField = definition.rendererFamily === 'config'
      && configRoute !== undefined
      && configRoute.name !== 'configFields'
      && configRoute.name !== 'configSave'
      && currentConfigPage !== undefined
      && activeField === undefined;
    let unavailable: 'plugin' | 'issue' | 'config' | 'flow' | undefined;
    switch (route.name) {
      case 'pluginPreview': case 'pluginDependencies': case 'pluginDependencyNode': case 'installPlacement':
      case 'installTargets': case 'uninstallTargets': case 'dependencyPlacement': case 'dependencyPlacementEditor':
      case 'pluginWriteTask': case 'pluginDetail': case 'pluginContent': case 'pluginMore': case 'platform': case 'pluginTechnical':
      case 'configLayer':
        unavailable = missingPlugin ? 'plugin' : 'flow';
        break;
      case 'portablePreparing': case 'portableSkillSelect': case 'portableDependencies': case 'portableAgentMode':
      case 'portableAgentInput': case 'portableScope': case 'portableBlocker':
        unavailable = missingPlugin ? 'plugin' : 'flow';
        break;
      case 'configFields': case 'configSave': case 'configFieldAction':
      case 'configFieldEditor': case 'configObjectPropertyEditor':
        unavailable = missingPlugin ? 'plugin' : missingConfigField ? 'config' : 'flow';
        break;
      case 'issueDetail':
        unavailable = missingIssue ? 'issue' : 'flow';
        break;
      case 'sourceAdd': case 'sourceSave': case 'scriptTimeout':
      case 'batchInstallPlatforms':
      case 'reviewPreparing': case 'review': case 'result':
        unavailable = 'flow';
        break;
      case 'home':
        throw new Error(`TUI renderer invariant failed for ${route.name}`);
      default:
        unreachableTuiRoute(route);
    }
    breadcrumb = unavailable === 'plugin' ? '插件不可用'
      : unavailable === 'issue' ? '问题不可用'
        : unavailable === 'config' ? '设置已变化' : '操作已变化';
    title = unavailable === 'plugin' ? '这个插件已不在当前目录中'
      : unavailable === 'issue' ? '这个问题已经变化'
        : unavailable === 'config' ? '这个设置字段已不再可用' : '这个操作已结束或变化';
    description = '状态已变化。请返回列表并重新选择。';
    actions = [{
      label: unavailable === 'plugin' ? '返回插件列表'
        : unavailable === 'issue' ? '返回问题列表'
          : unavailable === 'config' ? '返回设置列表' : '返回首页',
      run: () => unavailable === 'flow'
        ? requestSessionNavigation('home')
        : go(unavailable === 'plugin'
          ? { name: 'pluginList', mode: 'installed' }
          : unavailable === 'issue' ? { name: 'issueList' }
            : { name: 'configFields', pluginId: configRoute!.pluginId, layer: configRoute!.layer }),
    }];
    content = <SemanticRows actions={actions} focus={focus} kind="action" compact={policy.mode === 'compact'} />;
  }

  if (snapshot.phase === 'ready' && !busy && !characterInput) {
    const hints: string[] = [];
    if (route.name === 'pluginList') hints.push('/ 搜索', 'f 筛选', '←→ 来源', 'm 多选');
    if (route.name === 'intentInventory' && !showTechnical) hints.push('/ 搜索', '←→ 分区', 'f 筛选');
    if (route.name === 'sourceList') {
      hints.push('/ 搜索');
      if (moveSourceType) hints.push('←→ 类型');
    }
    if (route.name === 'batchSelection' && batchDraft?.stage === 'select') {
      hints.push('/ 搜索', '←→ 来源', 'f 筛选');
      if (bottomActions.some((action) => action.actionId === 'batch-selection-continue' && !action.disabled)) hints.push('c 继续');
    }
    if (route.name === 'portableSkillSelect' && !portableToolsOpen) hints.push('/ 搜索', 'c 继续');
    if (bottomActions.some((action) => action.actionId === 'inventory-recheck' && !action.disabled)) hints.push('r 检查清单');
    if (bottomActions.some((action) => action.actionId === 'inventory-sync-all' && !action.disabled)) hints.push('c 同步声明');
    if (bottomActions.some((action) => action.actionId === 'source-check-all' && !action.disabled)) hints.push('r 检查全部');
    if (route.name === 'sourceDetail' || route.name === 'sourceMore') hints.push('r 检查来源');
    if (bottomActions.length > 0 && actions.length > bottomActions.length
      && bottomActions.some((action) => actions.includes(action))) hints.push('a 下方操作');
    if (entityCardNavigation && focus < entityCardNavigation.itemCount
      && (entityCardNavigation.factRows[focus] ?? 0) > entityCardNavigation.lineLimit) hints.push('PgUp/PgDn 翻信息');
    for (const hint of hints) {
      const key = hint.slice(0, hint.indexOf(' '));
      if (!help.split(' · ').some((part) => part.startsWith(`${key} `))) help += ` · ${hint}`;
    }
  }
  if (canOpenHelp && supportsTechnicalDetails) {
    const technicalHelp = showTechnical ? 'd 返回摘要' : route.name === 'progress' ? 'd 技术进度' : 'd 技术详情';
    const remainingHelp = help.split(' · ')
      .filter((item) => item !== '? 帮助' && !item.startsWith('d ')).join(' · ');
    help = `${technicalHelp} · ? 帮助 · ${remainingHelp}`;
  } else if (canOpenHelp && !help.includes('? 帮助')) {
    help = `? 帮助 · ${help}`;
  }
  if (props.onSessionNavigation && !characterInput) {
    help = busy
      ? `${props.pendingSessionNavigation === 'reload' ? '已安排完成后重载'
          : props.pendingSessionNavigation === 'home' ? '已安排完成后回首页'
            : 'h/H 完成后导航'} · Esc 撤销等待 · ${help}`
      : `h 首页 · H 重载 · ${help}`;
  }

  const helpParts = help.split(' · ');
  const isRoutineKey = (part: string): boolean => /^(↑|Enter|Space|Esc|Ctrl-C|←→|PgUp)/u.test(part);
  help = [...helpParts.filter(isRoutineKey), ...helpParts.filter((part) => !isRoutineKey(part))].join(' · ');
  if (searchFocus) help = '←→ 光标 · ↑↓ 移动结果 · Enter/Esc 完成输入';

  useEffect(() => {
    if ((bottomActions.length > 0 || route.name === 'issueList' || route.name === 'operationHistory')
      && focus >= actions.length && actions.length > 0) setFocus(actions.length - 1);
    else if (actions[focus]?.role === 'navigation') setFocus(moveFocus(actions, focus, 1));
  }, [routeKey, focus, actions.length, actions.map((action) => action.role ?? '').join(',')]);

  const listCandidates = route.name === 'pluginList'
    || route.name === 'batchSelection' && batchDraft?.stage === 'select'
    ? actions.filter((action) => action.pluginId !== undefined) : [];
  const listCandidateSignature = listCandidates.map((action) => action.pluginId).join('\0');
  const detailActionSignature = route.name === 'pluginDetail' || route.name === 'sourceDetail'
    ? actions.map((action) => action.actionId ?? action.label).join('\0') : undefined;
  useEffect(() => {
    if (detailActionSignature === undefined) {
      detailActionAnchor.current = undefined;
      return;
    }
    const previous = detailActionAnchor.current;
    if (previous?.routeKey === routeKey && previous.signature !== detailActionSignature
      && previous.actionId) {
      const index = actions.findIndex((action) => action.actionId === previous.actionId);
      if (index >= 0) {
        detailActionAnchor.current = { routeKey, signature: detailActionSignature,
          actionId: previous.actionId };
        setFocus(index);
        return;
      }
    }
    detailActionAnchor.current = { routeKey, signature: detailActionSignature,
      actionId: actions[focus]?.actionId };
  }, [routeKey, detailActionSignature, focus]);
  useEffect(() => {
    const pluginId = listCandidates[focus]?.pluginId;
    if (route.name === 'batchSelection' && batchDraft?.stage === 'select'
      && !batchDraft.showSelectionTools && pluginId) {
      batchSelectionAnchor.current = {
        frameId: snapshot.router.currentFrameId, pluginId, index: focus, scrollOffset,
      };
    }
  }, [snapshot.router.currentFrameId, route.name, batchDraft?.stage,
    batchDraft?.showSelectionTools, listCandidateSignature, focus, scrollOffset]);

  useEffect(() => {
    if (route.name !== 'pluginList' && !(route.name === 'batchSelection' && batchDraft?.stage === 'select')) {
      listFocusAnchor.current = undefined;
      return;
    }
    const previous = listFocusAnchor.current;
    let nextFocus = focus;
    if (previous?.frameId === snapshot.router.currentFrameId && previous.ids !== listCandidateSignature
      && previous.entityId) {
      const retained = listCandidates.findIndex((action) => action.pluginId === previous.entityId);
      nextFocus = retained >= 0 ? retained : Math.min(focus, Math.max(0, listCandidates.length - 1));
      if (nextFocus !== focus) setFocus(nextFocus);
    }
    listFocusAnchor.current = { frameId: snapshot.router.currentFrameId,
      ids: listCandidateSignature, entityId: listCandidates[nextFocus]?.pluginId };
  }, [snapshot.router.currentFrameId, route.name, batchDraft?.stage, listCandidateSignature, focus]);

  const targetActionSignature = route.name === 'installTargets' && route.view !== 'blocked'
    ? actions.map((action) => String(Boolean(action.disabled))).join(',')
    : '';
  const batchSelectionActionSignature = route.name === 'batchSelection'
    && batchDraft?.stage === 'select'
    ? actions.map((action) => action.pluginId ?? action.label).join('\0')
    : '';
  const portableSelectionActionSignature = route.name === 'portableSkillSelect'
    ? actions.map((action) => action.actionId ?? action.label).join('\0') : '';

  useEffect(() => {
    if (!batchSelectionActionSignature) return;
    const lastActionIndex = Math.max(0, actions.length - 1);
    if (focus > lastActionIndex) {
      setFocus(lastActionIndex);
      setScrollOffset(lastActionIndex);
      return;
    }
    if (scrollOffset > lastActionIndex) setScrollOffset(focus);
  }, [batchSelectionActionSignature, focus, scrollOffset]);

  useEffect(() => {
    if (!portableSelectionActionSignature || focus < actions.length) return;
    setFocus(Math.max(0, actions.length - 1));
    setScrollOffset(0);
  }, [portableSelectionActionSignature, focus, actions.length]);

  useEffect(() => {
    if (!pendingActionFocus.current) return;
    const nextFocus = actions.findIndex((action) => action.actionId === pendingActionFocus.current);
    if (nextFocus < 0) return;
    pendingActionFocus.current = undefined;
    setFocus(nextFocus);
    setScrollOffset(0);
  });

  useEffect(() => {
    if (!targetActionSignature || actions[focus] && !actions[focus]?.disabled) return;
    const firstEnabled = actions.findIndex((action) => !action.disabled);
    if (firstEnabled < 0) return;
    setFocus(firstEnabled);
    setScrollOffset(0);
  }, [focus, targetActionSignature]);

  useEffect(() => {
    if (!dynamicActionIds || dynamicActionSignature === undefined) {
      dynamicMenuFocus.current = undefined;
      return;
    }
    if (effectiveFocus !== focus) {
      setFocus(effectiveFocus);
    }
    dynamicMenuFocus.current = {
      routeKey,
      actionIds: dynamicActionSignature,
      focusedActionId: dynamicActionIds[effectiveFocus],
    };
  }, [dynamicActionSignature, routeKey, focus]);

  const runAction = (action: ActionItem | undefined): void => {
    if (!action || action.disabled || action.role === 'navigation') return;
    try {
      const pending = action.run?.();
      if (pending) void pending.catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') return;
        showSafeUiFailure(error, 'tuiActionFailed', 'ui-action');
      });
    } catch (error) {
      showSafeUiFailure(error, 'tuiActionFailed', 'ui-action');
    }
  };

  function requestConfirmedExit(closeModal?: () => void): void {
    closeModal?.();
    const hasDrafts = dirty || props.controller.hasSessionDraft
      || (discardDraftConfirmation?.length ?? 0) > 0;
    setOverlayFocus(0);
    setDiscardForExit(hasDrafts);
    setOverlay(hasDrafts ? 'discard' : 'exit');
  }

  function restoreActionFocus(actionId: string): void {
    pendingActionFocus.current = actionId;
    setFocus(0);
    setScrollOffset(0);
  }

  function requestSessionNavigation(
    navigation: SessionNavigation,
    discardDrafts = false,
  ): void {
    if (!props.onSessionNavigation) {
      if (navigation !== 'home') return;
      if (!props.controller.goHome({ discardDrafts })) {
        setDiscardDraftConfirmation(props.controller.externalDrafts);
        setDiscardForSessionNavigation(navigation);
        setOverlayFocus(0);
        setOverlay('sessionNavigation');
        return;
      }
      resetRootUiState();
      if (discardDrafts) clearExternalDraftValues();
      return;
    }
    const draftConfirmation = discardDrafts ? discardDraftConfirmation : undefined;
    void props.onSessionNavigation(navigation, {
      discardDrafts,
      ...(draftConfirmation ? { draftConfirmation } : {}),
    }).then((result) => {
      if (result === 'draftBlocked') {
        setDiscardDraftConfirmation(props.controller.externalDrafts);
        setDiscardForSessionNavigation(navigation);
        setOverlayFocus(0);
        setOverlay('sessionNavigation');
        return;
      }
      if (result === 'completed') {
        if (navigation === 'home') resetRootUiState();
        if (discardDrafts) clearExternalDraftValues();
        setDiscardDraftConfirmation(undefined);
      }
    }).catch((error: unknown) => showSafeUiFailure(error, 'tuiSessionNavigationFailed', 'session-navigation'));
  }

  function clearExternalDraftValues(): void {
    suspendedConfigDrafts.current.clear();
    referenceLeafDrafts.current.clear();
    setDirty(false);
    setConfigDrafts({});
    setConfigCandidate(undefined);
    setObjectDrafts({});
    setArrayDrafts({});
    setChangedObjectDraftKeys([]);
    setObjectError(undefined);
    setSourceDraft(undefined);
    setBatchDraft(undefined);
  }

  function continueEditingFromSessionNavigation(): void {
    if (props.pendingSessionNavigation) props.onCancelPendingSessionNavigation?.();
    setOverlay(undefined);
    setDiscardForSessionNavigation(undefined);
    setDiscardDraftConfirmation(undefined);
  }

  useEffect(() => {
    if (!props.pendingSessionNavigation || !props.pendingSessionNavigationDrafts) return;
    setDiscardForSessionNavigation(props.pendingSessionNavigation);
    setDiscardDraftConfirmation(props.pendingSessionNavigationDrafts);
    setOverlayFocus(0);
    setOverlay('sessionNavigation');
  }, [props.pendingSessionNavigation, props.pendingSessionNavigationDrafts]);

  const normalizedEffectiveFocus = route.name === 'batchSelection' && batchDraft?.stage === 'select'
    ? Math.min(effectiveFocus, Math.max(0, actions.length - 1))
    : effectiveFocus;
  useInput((input, key) => {
    if (scopedFlow && tooSmall && !overlay) {
      if (scopedFlow.stage !== 'progress' && (input.toLowerCase() === 'q'
        || key.ctrl && input.toLowerCase() === 'c')) requestConfirmedExit();
      return;
    }
    if (configSaveState?.status === 'saving') return;
    if (configSaveState?.status === 'saved') {
      if (tooSmall) return;
      if (key.ctrl && input.toLowerCase() === 'c') { requestConfirmedExit(); return; }
      if (key.escape) { dismissConfigSaved(); setConfigSavedFocus(0); return; }
      if (key.upArrow || key.downArrow) { setConfigSavedFocus((value) => 1 - value); return; }
      if (key.return) {
        if (configSavedFocus === 0) applySavedConfig(); else dismissConfigSaved();
        setConfigSavedFocus(0);
      }
      return;
    }
    if (agentWelcome) {
      if (tooSmall) return;
      if (key.ctrl && input.toLowerCase() === 'c') { requestConfirmedExit(); return; }
      if (key.escape) { setAgentWelcome(false); return; }
      if (key.upArrow || key.downArrow) { setAgentWelcomeFocus((value) => 1 - value); return; }
      if (key.return) {
        if (agentWelcomeFocus === 0) openAgentManagement(); else setAgentWelcome(false);
      }
      return;
    }
    if (scopedFlow?.stage === 'agents' && !overlay) return;
    if (scopedDiscardIntent) {
      if (key.escape || input.toLowerCase() === 'b' || input.toLowerCase() === 'n') {
        setScopedDiscardIntent(undefined); return;
      }
      if (input.toLowerCase() === 'y' || key.return) {
        const intent = scopedDiscardIntent;
        setScopedDiscardIntent(undefined);
        closeScopedFlow();
        if (intent === 'home' || intent === 'reload') requestSessionNavigation(intent);
        if (intent === 'exit') requestConfirmedExit();
      }
      return;
    }
    if (scopedFlow && !overlay) {
      const flow = scopedFlow;
      if (flow.stage === 'timeout') {
        if (key.escape) { beginScopedTask(flow.request); return; }
        if (key.return) {
          try {
            const scriptTimeoutMs = parseScriptTimeoutMs(scriptTimeoutInput);
            setScriptTimeoutError(undefined);
            beginScopedTask({ ...flow.request, scriptTimeoutMs });
          } catch (error) {
            setScriptTimeoutError(error instanceof Error ? error.message : '脚本超时无效。');
          }
          return;
        }
        if (input === '\u0015' || input.toLowerCase() === 'u' && key.ctrl) setScriptTimeoutInput('');
        else if (key.backspace || key.delete) setScriptTimeoutInput(removeLastGrapheme);
        else if (input && !key.ctrl && !key.meta && input >= ' ') setScriptTimeoutInput((value) => value + input);
        setScriptTimeoutError(undefined);
        return;
      }
      if (input.toLowerCase() === 'd' && (flow.stage === 'review' || flow.stage === 'risk' || flow.stage === 'result')) {
        setShowTechnical((value) => !value); setBatchTargetOffset(0); return;
      }
      const dirtyTargets = flow.stage === 'targets'
        && flow.agents.join('\0') !== flow.savedAgents.join('\0');
      const navigation = resolveTuiSessionNavigationKey({ input, key }, { characterInput: false });
      if (navigation) {
        if (flow.stage === 'progress') return;
        if (dirtyTargets) { setScopedDiscardIntent(navigation); return; }
        closeScopedFlow();
        requestSessionNavigation(navigation);
        return;
      }
      if (input.toLowerCase() === 'q' || key.ctrl && input.toLowerCase() === 'c') {
        if (flow.stage !== 'progress') {
          if (dirtyTargets) setScopedDiscardIntent('exit');
          else requestConfirmedExit();
        }
        return;
      }
      if (flow.stage === 'setup' || flow.stage === 'review' || flow.stage === 'risk' || flow.stage === 'result') {
        if (input.toLowerCase() === 'y' && readingText !== undefined) {
          void copyToClipboard(readingText).then(() =>
            setCopyFeedback({ routeKey, message: '全文已复制' })).catch(() =>
            setCopyFeedback({ routeKey, message: '复制失败，请重试' }));
          return;
        }
        if (key.pageUp || key.pageDown || key.leftArrow || key.rightArrow) {
          readerNavigation?.move(key.pageUp || key.leftArrow ? -1 : 1);
          return;
        }
      }
      if (flow.stage === 'progress') return;
      if (key.escape || input.toLowerCase() === 'b') {
        if (flow.stage === 'risk') {
          setScopedFlow({ ...flow, stage: 'review', focus: 0 }); return;
        }
        if (dirtyTargets) { setScopedDiscardIntent('close'); return; }
        closeScopedFlow(); return;
      }
      if (key.upArrow || key.downArrow || input.toLowerCase() === 'j' || input.toLowerCase() === 'k') {
        setScopedFlow({ ...flow, focus: moveIndex(actions.length, flow.focus,
          key.upArrow || input.toLowerCase() === 'k' ? -1 : 1) });
        return;
      }
      if (flow.stage === 'targets' && input.toLowerCase() === 's') {
        runAction(actions.find((action) => action.actionId === 'targets-save'));
        return;
      }
      if (key.return || input === ' ' && flow.stage === 'targets') runAction(actions[flow.focus]);
      else if (key.return) runAction(actions[flow.focus]);
      return;
    }
    if (!overlay && route.name === 'reviewPreparing' && snapshot.reviewPreparation?.state === 'failed'
      && (key.escape || input.toLowerCase() === 'b')) {
      back();
      return;
    }
    if (preparationRunning) {
      const sessionNavigation = resolveTuiSessionNavigationKey(
        { input, key },
        { characterInput: false },
      );
      if (sessionNavigation) {
        requestSessionNavigation(sessionNavigation);
      } else if (key.escape || input.toLowerCase() === 'b') {
        back();
      } else if (input.toLowerCase() === 'q' || (key.ctrl && input.toLowerCase() === 'c')) {
        setExitAfterPreparation(true);
      }
      return;
    }
    if (overlay === 'help' && (key.leftArrow || key.rightArrow || key.pageUp || key.pageDown)) {
      const current = readerPage({ text: helpTextForPage(help, busy), columns: size.columns - 6,
        rows: helpBodyRows, page: helpPage });
      setHelpPage(Math.min(current.pageCount,
        Math.max(1, current.page + (key.leftArrow || key.pageUp ? -1 : 1))));
      return;
    }
    if (busy) {
      const sessionNavigation = resolveTuiSessionNavigationKey(
        { input, key },
        { characterInput: false },
      );
      if ((key.pageUp || key.pageDown || key.leftArrow || key.rightArrow)
        && route.name === 'progress' && !overlay) {
        const total = snapshot.progressTargets.length;
        const pageRows = 1;
        setBatchTargetOffset((value) => Math.min(
          Math.max(0, total - 1),
          Math.max(0, value + (key.pageUp || key.leftArrow ? -pageRows : pageRows)),
        ));
      } else if (!overlay && input.toLowerCase() === 'y' && readingText !== undefined) {
        const currentRouteKey = routeKey;
        void copyToClipboard(readingText).then(() => {
          setCopyFeedback({ routeKey: currentRouteKey, message: '全文已复制' });
        }).catch(() => {
          setCopyFeedback({ routeKey: currentRouteKey, message: '复制失败，请重试' });
        });
      } else if (overlay === 'help') {
        if (key.escape || input.toLowerCase() === 'b' || input === '?') {
          setOverlay(undefined);
        } else if (key.upArrow || key.downArrow) {
          setOverlayFocus((value) => moveIndex(props.onSessionNavigation ? 3 : 1, value,
            key.upArrow ? -1 : 1));
        } else if (key.return) {
          setOverlay(undefined);
          if (props.onSessionNavigation && overlayFocus === 1) requestSessionNavigation('home');
          else if (props.onSessionNavigation && overlayFocus === 2) requestSessionNavigation('reload');
        } else if (input.toLowerCase() === 'q' || (key.ctrl && input.toLowerCase() === 'c')) {
          setExitAfterBusy(true);
        } else if (sessionNavigation) {
          setOverlay(undefined);
          requestSessionNavigation(sessionNavigation);
        }
      } else if (key.escape && props.pendingSessionNavigation) {
        props.onCancelPendingSessionNavigation?.();
      } else if (sessionNavigation) {
        requestSessionNavigation(sessionNavigation);
      } else if (input.toLowerCase() === 'q' || (key.ctrl && input.toLowerCase() === 'c')) {
        setExitAfterBusy(true);
      } else if (canOpenHelp && input === '?') {
        setOverlayFocus(0);
        setHelpPage(1);
        setOverlay('help');
      } else if (!tooSmall && supportsTechnicalDetails && input.toLowerCase() === 'd') {
        toggleTechnical();
      }
      return;
    }
    if (tooSmall && !overlay) {
      if (input.toLowerCase() === 'q' || (key.ctrl && input.toLowerCase() === 'c')) {
        setOperationConfirmation(undefined);
        setSourceTransportOverlay(undefined);
        requestConfirmedExit();
      }
      return;
    }
    if (nestedPropertyEditor && !overlay) {
      if (key.ctrl && input.toLowerCase() === 'c') requestConfirmedExit();
      return;
    }
    if (arrayToolsOpen && activeArrayDraft) {
      if (key.escape) setArrayToolsOpen(false);
      else if (key.upArrow) setArrayToolFocus((value) => Math.max(0, value - 1));
      else if (key.downArrow) setArrayToolFocus((value) => Math.min(2, value + 1));
      else if (key.return && activeArrayDraft.selectedRowId) {
        editArray(arrayToolFocus === 2
          ? { kind: 'remove', rowId: activeArrayDraft.selectedRowId }
          : { kind: 'move', rowId: activeArrayDraft.selectedRowId, offset: arrayToolFocus === 0 ? -1 : 1 });
        setArrayToolsOpen(false);
      }
      return;
    }
    if (portableEmptySelectionOpen) {
      const closeEmptySelection = (): void => setPortableEmptySelectionOpen(false);
      if (key.escape || key.return || input.toLowerCase() === 'b') {
        closeEmptySelection();
      } else if (input.toLowerCase() === 'q' || (key.ctrl && input.toLowerCase() === 'c')) {
        requestConfirmedExit(closeEmptySelection);
      }
      return;
    }
    if (operationConfirmation) {
      const activeReview = snapshot.activeReview;
      const closeConfirmation = (): void => {
        setOperationConfirmation(undefined);
        setFocus(operationConfirmation.returnFocus);
        setScrollOffset(operationConfirmation.returnScrollOffset);
        setOverlayFocus(0);
      };
      if (key.escape || input.toLowerCase() === 'b') {
        closeConfirmation();
      } else if (input.toLowerCase() === 'q' || (key.ctrl && input.toLowerCase() === 'c')) {
        requestConfirmedExit(closeConfirmation);
      } else if (props.onSessionNavigation && (input === 'h' || input === 'H')) {
        const navigation = input === 'H' ? 'reload' : 'home';
        closeConfirmation();
        requestSessionNavigation(navigation);
      } else if (input.toLowerCase() === 'y' && confirmationText !== undefined) {
        const currentRouteKey = `${routeKey}:confirmation`;
        void copyToClipboard(confirmationText).then(() => {
          setCopyFeedback({ routeKey: currentRouteKey, message: '全文已复制' });
        }).catch(() => {
          setCopyFeedback({ routeKey: currentRouteKey, message: '复制失败，请重试' });
        });
      } else if ((key.pageUp || key.pageDown || key.leftArrow || key.rightArrow)
        && confirmationPagination) {
        const warningCount = confirmationPagination.total;
        const warningLimit = confirmationPagination.pageRows;
        setOperationConfirmation((current) => current ? {
          ...current,
          warningOffset: pagedItems(warningCount, warningLimit,
            current.warningOffset + (key.pageUp || key.leftArrow ? -warningLimit : warningLimit)).offset,
        } : current);
      } else if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
        setOverlayFocus((value) => moveIndex(2,
          value, key.upArrow || key.leftArrow ? -1 : 1));
      } else if (key.return) {
        if (overlayFocus === 0) {
          closeConfirmation();
        } else if (activeReview?.reviewToken !== operationConfirmation.reviewToken) {
          closeConfirmation();
          setActionError('确认内容已变化。请重新检查操作汇总。');
        } else if (!operationBusy.current) {
          operationBusy.current = true;
          setOperationConfirmation(undefined);
          void props.controller.executeOperation(operationConfirmation.reviewToken).then(() => {
            setFocus(0);
            setScrollOffset(0);
          }).finally(() => {
            operationBusy.current = false;
          });
        }
      }
      return;
    }
    if (sourceTransportOverlay) {
      const closeTransportOverlay = (): void => {
        setSourceTransportOverlay(undefined);
        setOverlayFocus(0);
      };
      if (key.escape || input.toLowerCase() === 'b') {
        closeTransportOverlay();
      } else if (input.toLowerCase() === 'q' || (key.ctrl && input.toLowerCase() === 'c')) {
        requestConfirmedExit(closeTransportOverlay);
      } else if (props.onSessionNavigation && (input === 'h' || input === 'H')) {
        closeTransportOverlay();
        requestSessionNavigation(input === 'H' ? 'reload' : 'home');
      } else if (key.upArrow || key.downArrow || key.leftArrow || key.rightArrow) {
        setOverlayFocus((value) => moveIndex(2, value, key.upArrow || key.leftArrow ? -1 : 1));
      } else if (key.return && route.name === 'sourceEdit') {
        const configured = props.controller.getConfiguredSource(route.sourceId);
        const current = sourceDraft?.owner === sourceTransportOverlay.owner
          ? sourceDraft
          : configured ? sourceDraftFromSource(configured, sourceTransportOverlay.owner) : undefined;
        const location = overlayFocus === 0
          ? OFFICIAL_CATALOG_SOURCE_URL : OFFICIAL_CATALOG_SOURCE_SSH_URL;
        if (current && current.type === 'git' && current.location !== location) {
          setSourceDraft({ ...current, location });
          setDirty(true);
          props.controller.replace({ name: 'sourceEdit', sourceId: route.sourceId, owner: current.owner });
        }
        closeTransportOverlay();
      }
      return;
    }
    if (overlay) {
      if (input.toLowerCase() === 'q' || (key.ctrl && input.toLowerCase() === 'c')) {
        if (overlay === 'sessionNavigation') continueEditingFromSessionNavigation();
        setDiscardForSessionNavigation(undefined);
        setDiscardDraftConfirmation(undefined);
        requestConfirmedExit(overlay === 'help' ? () => setOverlay(undefined) : undefined);
        return;
      }
      if (overlay === 'help' && props.onSessionNavigation && (input === 'h' || input === 'H')) {
        setOverlay(undefined);
        requestSessionNavigation(input === 'H' ? 'reload' : 'home');
        return;
      }
      if (overlay === 'help' && input.toLowerCase() === 'o') {
        setOverlay(undefined);
        go({ name: 'operationHistory' });
        return;
      }
      if (key.escape || input.toLowerCase() === 'b' || input === '?') {
        if (overlay === 'sessionNavigation') {
          continueEditingFromSessionNavigation();
        } else setOverlay(undefined);
        return;
      }
      if (key.leftArrow || key.rightArrow || key.upArrow || key.downArrow) {
        const count = overlay === 'help' && props.onSessionNavigation ? 3 : overlay === 'help' ? 1 : 2;
        const direction = key.leftArrow || key.upArrow ? -1 : 1;
        setOverlayFocus((value) => moveIndex(count, value, direction));
        return;
      }
      if (key.return) {
        if (overlay === 'help') {
          setOverlay(undefined);
          if (props.onSessionNavigation && overlayFocus === 1) requestSessionNavigation('home');
          else if (props.onSessionNavigation && overlayFocus === 2) requestSessionNavigation('reload');
        } else if (overlayFocus === 0) {
          if (overlay === 'sessionNavigation') continueEditingFromSessionNavigation();
          else setOverlay(undefined);
        }
        else if (overlay === 'discard') {
          setOverlay(undefined);
          setDirty(false);
          setConfigDrafts({});
          setConfigCandidate(undefined);
          setObjectDrafts({});
          setArrayDrafts({});
          setChangedObjectDraftKeys([]);
          const discardedSourceDraft = sourceDraft;
          setSourceDraft(undefined);
          if (!guidedSetup) setBatchDraft(undefined);
          if (discardForExit) {
            requestExit({ code: 0, reason: 'user' });
          } else if (discardedSourceDraft) {
            props.controller.discardSourceDraft(
              discardedSourceDraft.owner,
              discardedSourceDraft.mode === 'update'
                ? { name: 'sourceDetail', sourceId: discardedSourceDraft.sourceId }
                : { name: 'sourceList' },
            );
          } else {
            back();
          }
        } else if (overlay === 'sessionNavigation' && discardForSessionNavigation) {
          const navigation = discardForSessionNavigation;
          setOverlay(undefined);
          setDiscardForSessionNavigation(undefined);
          requestSessionNavigation(navigation, true);
        } else requestExit({ code: snapshot.phase === 'error' ? 1 : 0, reason: snapshot.phase === 'error' ? 'initialError' : 'user' });
      }
      return;
    }
    if (key.ctrl && input.toLowerCase() === 'c') {
      requestConfirmedExit();
      return;
    }
    if (route.name === 'operationReportPreview' && reportSaveMode) {
      if (key.escape) {
        setReportSaveMode(false);
        setReportSaveError(undefined);
        return;
      }
      if (key.return) {
        const savePath = reportSavePath.trim();
        if (!savePath) {
          setReportSaveError('请输入要保存到的本地文件路径。');
          return;
        }
        void props.controller.saveOperationReport(route.recordId, savePath).then(() => {
          setReportSaveMode(false);
          setReportSaveResult('报告已保存到你选择的位置。');
          setReportSaveError(undefined);
        }).catch(() => {
          setReportSaveMode(false);
          setReportSaveError('报告未保存。请检查保存位置后重试。');
        });
        return;
      }
      if (input === '\u0015' || (input.toLowerCase() === 'u' && key.ctrl)) {
        setReportSavePath('');
        setReportSaveError(undefined);
        return;
      }
      if (key.backspace || key.delete) setReportSavePath(removeLastGrapheme);
      else if (input && !key.ctrl && !key.meta && input >= ' ') setReportSavePath((value) => value + input);
      setReportSaveError(undefined);
      return;
    }
    if (input.toLowerCase() === 'y' && readingText !== undefined) {
      const currentRouteKey = routeKey;
      void copyToClipboard(readingText).then(() => {
        setCopyFeedback({ routeKey: currentRouteKey, message: '全文已复制' });
      }).catch(() => {
        setCopyFeedback({ routeKey: currentRouteKey, message: '复制失败，请重试' });
      });
      return;
    }
    if (route.name === 'configFields' && !route.view && visibleConfigTabs.length > 1
      && (key.leftArrow || key.rightArrow)) {
      const current = Math.max(0, visibleConfigTabs.findIndex((tab) => tab.id === activeConfigTabId));
      const next = visibleConfigTabs[(current + (key.leftArrow ? -1 : 1) + visibleConfigTabs.length) % visibleConfigTabs.length]!;
      props.controller.updatePageContext({ configGroupId: next.id, focusIndex: 0, scrollOffset: 0 });
      setFocus(0); setScrollOffset(0); return;
    }
    if (readerNavigation && (key.pageUp || key.pageDown || key.leftArrow || key.rightArrow)) {
      readerNavigation.move(key.pageUp || key.leftArrow ? -1 : 1);
      return;
    }
    if (configCardNavigation && (key.pageUp || key.pageDown)) {
      setConfigCardPage({ key: configCardNavigation.key,
        page: Math.min(configCardNavigation.pageCount,
          Math.max(1, configCardNavigation.page + (key.pageUp ? -1 : 1))) });
      return;
    }
    if (route.name === 'platform' && (key.upArrow || key.downArrow
      || input.toLowerCase() === 'j' || input.toLowerCase() === 'k')) {
      const next = moveFocus(actions, effectiveFocus,
        key.upArrow || input.toLowerCase() === 'k' ? -1 : 1);
      const cardWidth = size.columns - 2;
      const viewport = rowViewport({
        rowHeights: actions.map((action, index) => index < platformFacts.length
          ? entityPlacementRowHeight({ ...platformFacts[index]!,
            shared: platformFacts[index]!.sharedWithCurrentProject }, cardWidth) + 1
          : action.role === 'navigation' ? 0 : 1),
        focus: next, requestedOffset: scrollOffset, rowBudget: pageActionBudget(3),
      });
      dynamicMenuFocus.current = dynamicActionIds && dynamicActionSignature
        ? { routeKey, actionIds: dynamicActionSignature,
          focusedActionId: actions[next]?.actionId } : undefined;
      setFocus(next);
      setScrollOffset(viewport.offset);
      return;
    }
    if (graphLayout && graphProjection) {
      const portable = route.name === 'portableDependencies';
      const graphPluginId = route.name === 'portableDependencies'
        || route.name === 'pluginDependencies' ? route.pluginId : '';
      if (graphEvidenceOpen || graphPortableSelectionOpen) {
        if (key.escape || input.toLowerCase() === 'b') {
          setGraphEvidenceOpen(false);
          setGraphPortableSelectionOpen(false);
          return;
        }
        if (input !== 'h' && input !== 'H' && input !== '?'
          && input.toLowerCase() !== 'q' && !(key.ctrl && input.toLowerCase() === 'c')) return;
      }
      const row = graphLayout.rows[focus] ?? graphLayout.rows[graphLayout.focusIndex];
      if (input.toLowerCase() === 'r' && row?.node.edge) {
        setGraphEvidenceOpen(true);
        setBatchTargetOffset(0);
        return;
      }
      if (portable && input.toLowerCase() === 'p') {
        setGraphPortableSelectionOpen(true);
        setBatchTargetOffset(0);
        return;
      }
      if (key.upArrow || key.downArrow || input.toLowerCase() === 'j'
        || input.toLowerCase() === 'k') {
        const next = moveIndex(graphLayout.rows.length, focus,
          key.upArrow || input.toLowerCase() === 'k' ? -1 : 1);
        const nextLayout = projectDependencyGraphView(graphProjection, {
          columns: size.columns - 2, rowBudget: graphRowBudget,
          focusRowId: graphLayout.rows[next]?.id,
          scrollAnchorRowId: graphLayout.rows[scrollOffset]?.id,
        });
        setFocus(nextLayout.focusIndex);
        setScrollOffset(nextLayout.viewport.offset);
        persistUnifiedDependencyGraphContext(graphPluginId, nextLayout,
          expandedDependencyPluginIds ?? new Set([
            ...graphProjection.dependencies.defaultExpandedPluginIds,
            ...graphProjection.dependents.defaultExpandedPluginIds,
          ]), nextLayout.focusIndex, nextLayout.viewport.offset, portable);
        return;
      }
      if ((key.leftArrow || key.rightArrow) && row) {
        const nextExpanded = new Set(expandedDependencyPluginIds ?? [
          ...graphProjection.dependencies.defaultExpandedPluginIds,
          ...graphProjection.dependents.defaultExpandedPluginIds,
        ]);
        if (key.rightArrow && row.node.canExpand) nextExpanded.add(row.node.pluginId);
        if (key.leftArrow && row.node.canExpand) nextExpanded.delete(row.node.pluginId);
        const nextProjection = buildUnifiedDependencyGraphProjection({
          overviews: props.controller.listPluginDependencyOverviews(),
          rootPluginId: graphPluginId, expandedPluginIds: nextExpanded,
        });
        const nextLayout = projectDependencyGraphView(nextProjection, {
          columns: size.columns - 2, rowBudget: graphRowBudget,
          focusRowId: row.id,
          scrollAnchorRowId: graphLayout.rows[scrollOffset]?.id,
        });
        setExpandedDependencyPluginIds(nextExpanded);
        setFocus(nextLayout.focusIndex);
        setScrollOffset(nextLayout.viewport.offset);
        persistUnifiedDependencyGraphContext(graphPluginId, nextLayout, nextExpanded,
          nextLayout.focusIndex, nextLayout.viewport.offset, portable);
        return;
      }
      if (key.return) {
        runAction(actions[focus]);
        return;
      }
    }
    if (route.name === 'pluginContent' && contentReader
      && !key.escape && input !== 'h' && input !== 'H' && input !== '?'
      && input.toLowerCase() !== 'q' && !(key.ctrl && input.toLowerCase() === 'c')) return;
    if (entityCardNavigation && focus < entityCardNavigation.itemCount
      && (key.pageUp || key.pageDown)) {
      const maxOffset = Math.max(0,
        (entityCardNavigation.factRows[focus] ?? 0) - entityCardNavigation.lineLimit);
      const step = entityCardNavigation.lineLimit;
      setBatchTargetOffset((value) => Math.min(maxOffset,
        Math.max(0, value + (key.pageUp || key.leftArrow
          ? -step : step))));
      return;
    }
    if ((key.pageUp || key.pageDown || key.leftArrow || key.rightArrow)
      && (route.name === 'portableDependencies' || route.name === 'pluginContent'
        || route.name === 'pluginTechnical'
        && showTechnical
        || route.name === 'issueDetail' && showTechnical
        || route.name === 'portableBlocker' && showTechnical
        || route.name === 'configUnavailable' && showTechnical
        || route.name === 'sourceRemoveBlocked' && sourceDependenciesExpanded
        || route.name === 'pluginDependencies' && route.view === 'removeBlocked' && !showTechnical
        || route.name === 'pluginDependencyNode'
        || route.name === 'pluginDetail'
        || route.name === 'configSave' && route.view === 'changes'
        || route.name === 'configFields' && route.view === 'values'
        || route.name === 'sourceSave' && route.view === 'changes'
        || route.name === 'review'
        || route.name === 'pluginWriteTask'
        || route.name === 'result')
      && referenceDetailPagination) {
      const { total, pageRows } = referenceDetailPagination;
      moveBatchTargetPage(total, pageRows,
        key.pageUp || key.leftArrow ? -1 : 1);
      return;
    }
    if ((key.pageUp || key.pageDown) && route.name === 'sourceRemoveBlocked'
      && sourceDependenciesExpanded) {
      const total = sourceReferenceSummary?.dependencies.length ?? 0;
      const pageRows = Math.max(1, pageActionBudget(10));
      setBatchTargetOffset((value) => Math.min(
        Math.max(0, total - pageRows),
        Math.max(0, value + (key.pageUp ? -pageRows : pageRows)),
      ));
      return;
    }
    if ((key.pageUp || key.pageDown) && route.name === 'pluginDependencies' && plugin) {
      const overview = dependencyOverview(plugin);
      const dependents = route.view === 'removeBlocked' && route.platform && route.scope
        ? props.controller.getBlockingDependents(plugin.pluginId, route.platform, route.scope)
        : overview?.dependents ?? [];
      const total = route.view === 'removeBlocked'
        ? dependents.length
        : (overview?.blockers.length ?? 0) + (overview?.dependencies.length ?? 0) + dependents.length;
      const pageRows = 1;
      setBatchTargetOffset((value) => Math.min(
        Math.max(0, total - pageRows),
        Math.max(0, value + (key.pageUp ? -pageRows : pageRows)),
      ));
      return;
    }
    if (route.name === 'portableAgentInput') {
      if (key.escape) {
        back();
        return;
      }
      if (key.return) {
        try {
          const normalizedInput = portableAgentInput.trim();
          const agents = normalizePortableAgents(normalizedInput ? normalizedInput.split(/[\s,]+/u) : []);
          props.controller.setPortableAgentMode('explicit', agents);
          setInputError(undefined);
          go({ name: 'portableScope', pluginId: route.pluginId });
        } catch (error) {
          setInputError(error instanceof Error ? error.message.replace(/^portableInvalidAgentSelection:\s*/u, '') : 'Agent ID 无效。');
        }
        return;
      }
      if (input === '\u0015' || (input.toLowerCase() === 'u' && key.ctrl)) {
        setPortableAgentInput('');
        setInputError(undefined);
        return;
      }
      if (key.backspace || key.delete) setPortableAgentInput(removeLastGrapheme);
      else if (input && !key.ctrl && !key.meta && input >= ' ') setPortableAgentInput((value) => value + input);
      setInputError(undefined);
      return;
    }
    if (route.name === 'scriptTimeout') {
      if (key.escape) {
        const intent = pendingReviewIntentRef.current;
        back();
        if (intent) beginReview(intent);
        return;
      }
      const pendingIntent = pendingReviewIntentRef.current;
      if (key.return && pendingIntent) {
        try {
          const scriptTimeoutMs = parseScriptTimeoutMs(scriptTimeoutInput);
          const intent = { ...pendingIntent, scriptTimeoutMs } as OperationIntent;
          setScriptTimeoutError(undefined);
          back();
          beginReview(intent);
        } catch (error) {
          setScriptTimeoutError(error instanceof Error ? error.message : '脚本超时无效。');
        }
        return;
      }
      if (input === '\u0015' || (input.toLowerCase() === 'u' && key.ctrl)) setScriptTimeoutInput('');
      else if (key.backspace || key.delete) setScriptTimeoutInput(removeLastGrapheme);
      else if (input && !key.ctrl && !key.meta && input >= ' ') setScriptTimeoutInput((value) => value + input);
      setScriptTimeoutError(undefined);
      return;
    }
    if (route.name === 'sourceAdd'
      && route.step !== 'type'
      && route.step !== 'refPolicy'
      && sourceDraft?.owner === route.owner) {
      if (key.escape) {
        back();
        return;
      }
      if (key.return) {
        let error: string | undefined;
        if (route.step === 'id') {
          if (!CATALOG_SOURCE_ID_PATTERN.test(sourceInput)) error = '格式必须是小写字母、数字或连字符，最多 32 字符。';
          else if (props.controller.listSources().some((source) => source.id === sourceInput)) error = '这个来源 ID 已存在。';
        } else if (route.step === 'location') {
          if (sourceDraft.type === 'path') {
            if (!path.isAbsolute(sourceInput)) error = '必须输入绝对路径。';
          } else {
            try { canonicalizeCatalogGitUrl(sourceInput); } catch { error = 'Git URL 不符合来源规范，或包含不允许的认证信息。'; }
          }
        } else if (route.step === 'ref') {
          if (sourceInput.trim() === '' || sourceInput !== sourceInput.trim() || /[\s\u0000-\u001f\u007f]/u.test(sourceInput)) error = '请输入分支名、标签或提交标识，不含空白或控制字符。';
        } else if (sourceInput !== '') {
          const normalized = path.posix.normalize(sourceInput);
          if (sourceInput.includes('\\') || path.posix.isAbsolute(sourceInput)
            || normalized === '.' || normalized === '..' || normalized.startsWith('../')) {
            error = '必须输入来源内部的相对 POSIX 路径。';
          }
        }
        if (error) {
          setSourceInputError(error);
          return;
        }
        const next = { ...sourceDraft };
        if (route.step === 'id') next.sourceId = sourceInput;
        else if (route.step === 'location') next.location = sourceInput;
        else if (route.step === 'ref') {
          next.refPolicy = 'explicit';
          next.ref = sourceInput;
        }
        else next.subdir = sourceInput === '' ? '' : path.posix.normalize(sourceInput).replace(/^\.\//u, '').replace(/\/$/u, '');
        setSourceDraft(next);
        setDirty(true);
        setSourceInputError(undefined);
        if (route.returnToDraft) acceptSourceFieldAndBack();
        else if (route.step === 'id') go({ name: 'sourceAdd', step: 'location', owner: route.owner });
        else if (route.step === 'location') {
          if (next.type === 'git') go({ name: 'sourceAdd', step: 'refPolicy', owner: route.owner });
          else go({ name: 'sourceEdit', sourceId: next.sourceId, owner: route.owner });
        } else if (route.step === 'ref') {
          go({ name: 'sourceAdd', step: 'subdir', owner: route.owner });
        } else go({ name: 'sourceEdit', sourceId: next.sourceId, owner: route.owner });
        return;
      }
      if (input === '\u0015' || (input.toLowerCase() === 'u' && key.ctrl)) setSourceInput('');
      else if (key.backspace || key.delete) setSourceInput(removeLastGrapheme);
      else if (input && !key.ctrl && !key.meta && input >= ' ') setSourceInput((value) => value + input);
      setSourceInputError(undefined);
      return;
    }
    if ((suggestionMenu || objectSuggestionMenu) && input.toLowerCase() === 'r' && !key.ctrl && !key.meta) {
      if (objectSuggestionMenu) { setObjectError(undefined); compositeSuggestions.refresh(); } else suggestions.refresh();
      return;
    }
    if (route.name === 'configFieldEditor' && route.mode !== 'choices' && route.mode !== 'suggestions' && input === 'c'
      && (route.editor === 'array' || route.editor === 'object')) {
      if (route.editor === 'array') commitArray();
      else commitObjectDraft();
      return;
    }
    if (route.name === 'configFieldEditor' && !objectSuggestionMenu && !arrayItem && !nestedArray && activeField && key.ctrl && input.toLowerCase() === 'r') {
      const canUnset = [route.layer.profile].some((profile) =>
        configLayerPages[profile]?.groups.flatMap((group) => group.fields)
          .some((field) => field.key === activeField.key && configFieldCanUnset(field)));
      if (canUnset) removeDraft(activeField.key);
      return;
    }
    if (route.name === 'configFieldEditor'
      && !suggestionMenu
      && !activeFieldIsConst
      && !(activeField && 'valueRef' in activeField.definition && activeField.definition.valueRef)
      && (route.editor === 'string' || route.editor === 'number')
      && ((activeField?.choices?.length ?? 0) === 0 || route.mode === 'custom')
      && [route.layer.profile].some((profile) => configLayerPages[profile]?.groups.flatMap((group) => group.fields)
        .some((field) => field.key === activeField?.key && configFieldCanSet(field)))) {
      if (key.escape) {
        setConfigCandidate(undefined);
        back();
        return;
      }
      if (input === '\u0015' || (input.toLowerCase() === 'u' && key.ctrl)) {
        setInputValue('');
        setInputError(undefined);
        return;
      }
      if (key.return && activeField) {
        if (activeField.sensitive && inputValue.length === 0) {
          back();
          return;
        }
        let candidate: PluginConfigScalar = inputValue;
        if (route.editor === 'number') {
          if (parseConfigNumberInput(inputValue) === undefined) {
            setInputError('请输入数字；空输入不会保存为 0。');
            return;
          }
          candidate = parseConfigNumberInput(inputValue)!;
        }
        const issues = validatePluginConfigValue(activeField.definition, candidate, activeField.key);
        if (issues.length > 0) {
          setInputError(issues.slice(0, 2).map(objectIssueText).join('；'));
          return;
        }
        updateDraft(activeField.key, candidate);
        return;
      }
      if (input === '\u0015' || (input.toLowerCase() === 'u' && key.ctrl)) setInputValue('');
      else if (key.backspace || key.delete) setInputValue(removeLastGrapheme);
      else if (input && !key.ctrl && !key.meta && input >= ' ') setInputValue((value) => value + input);
      setInputError(undefined);
      return;
    }
    if (route.name === 'configObjectPropertyEditor'
      && (route.stage === 'key' || route.stage === 'custom')
      && suggestedScalar?.type !== 'boolean'
      && !activeVariantPreview
      && !activePropertyIsConst
      && !(activePropertyDefinition && 'valueRef' in activePropertyDefinition && activePropertyDefinition.valueRef && route.stage !== 'key')
      && activeField?.definition.type === 'object'
      && activeObjectDraft) {
      if (key.escape) {
        back();
        return;
      }
      if (input === '\u0015' || (input.toLowerCase() === 'u' && key.ctrl)) {
        setInputValue('');
        setInputError(undefined);
        return;
      }
      if (key.return && route.stage === 'key') {
        const propertyKey = inputValue;
        if (Object.hasOwn(activeObjectDraft, propertyKey)
          || Object.hasOwn(activeField.definition.properties ?? {}, propertyKey)) {
          setInputError('这个键已存在。');
          return;
        }
        const keyIssues = activeField.definition.validation?.key
            ? validatePluginConfigValue({
              type: 'object',
              additionalProperties: { type: 'string' },
              validation: { key: activeField.definition.validation.key },
            }, { [propertyKey]: 'value' }, activeField.key)
          : [];
        const definition = activeField.definition.additionalProperties;
        if (!definition) {
          setInputError('这个设置不支持新增项目。');
          return;
        }
        const countIssues = validatePluginConfigValue(
          activeField.definition,
          { ...activeObjectDraft, [propertyKey]: definition.type === 'number'
            ? 0
            : definition.type === 'boolean' ? false : '' },
          activeField.key,
        ).filter((issue) => issue.code === 'maxProperties');
        const issues = [...keyIssues, ...countIssues];
        if (issues.length > 0) {
          setInputError(issues.slice(0, 2).map(objectIssueText).join('；'));
          return;
        }
        props.controller.replace({
          ...route,
          propertyKey,
          stage: objectPropertyStage(definition),
        });
        setFocus(0);
        return;
      }
      if (key.return && route.stage === 'custom'
        && route.propertyKey !== undefined && activePropertyDefinition) {
        if (activePropertySensitive && inputValue.length === 0) {
          back();
          return;
        }
        if (activePropertyDefinition.type === 'number' && parseConfigNumberInput(inputValue) === undefined) {
          setInputError('请输入数字；空输入不会保存为 0。');
          return;
        }
        const candidate: PluginConfigScalar = activePropertyDefinition.type === 'number'
          ? parseConfigNumberInput(inputValue)! : inputValue;
        if (updateObjectProperty(route.propertyKey, candidate)) back();
        return;
      }
      if (key.backspace || key.delete) setInputValue(removeLastGrapheme);
      else if (input && !key.ctrl && !key.meta && input >= ' ') setInputValue((value) => value + input);
      setInputError(undefined);
      return;
    }
    if (searchFocus && (route.name === 'pluginList'
      || route.name === 'intentInventory'
      || route.name === 'pluginContent'
      || route.name === 'batchSelection' || route.name === 'sourceList'
      || route.name === 'portableSkillSelect')) {
      const currentQuery = route.name !== 'batchSelection' ? query : batchDraft?.query ?? '';
      const parts = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(currentQuery)]
        .map((part) => part.segment);
      const cursor = Math.min(searchCursor, parts.length);
      if (key.escape || key.return) {
        setSearchFocus(false);
        return;
      }
      if (key.upArrow || key.downArrow) {
        setSearchFocus(false);
        const candidateCount = route.name === 'batchSelection' && batchDraft
          ? batchCandidates(batchDraft).length
          : route.name === 'intentInventory' || route.name === 'pluginContent'
            || route.name === 'portableSkillSelect'
            || route.name === 'sourceList' ? actions.length - bottomActions.length : pluginRows.length;
        setFocus((value) => moveIndex(candidateCount,
          Math.min(value, Math.max(0, candidateCount - 1)), key.upArrow ? -1 : 1));
        return;
      }
      if (key.leftArrow || key.rightArrow) {
        setSearchCursor(Math.min(parts.length, Math.max(0, cursor + (key.leftArrow ? -1 : 1))));
        return;
      }
      let nextCursor = cursor;
      if (input === '\u0015' || input.toLowerCase() === 'u' && key.ctrl) {
        parts.splice(0);
        nextCursor = 0;
      } else if (key.backspace || key.delete) {
        if (cursor > 0) parts.splice(--nextCursor, 1);
      } else if (input && !key.ctrl && !key.meta && input >= ' ') {
        const inserted = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(input)]
          .map((part) => part.segment);
        parts.splice(cursor, 0, ...inserted);
        nextCursor += inserted.length;
      }
      const nextQuery = parts.join('');
      setSearchCursor(nextCursor);
      const focusedId = actions[focus]?.actionId;
      let retained = -1;
      if (focusedId) {
        if (route.name === 'pluginList') {
          const ids = props.controller.listPlugins({ mode: route.mode,
            ...(route.sourceId ? { sourceId: route.sourceId } : {}),
            ...(nextQuery ? { query: nextQuery } : {}), installFilter }).map((item) => `plugin:${item.pluginId}`);
          retained = ids.indexOf(focusedId);
        } else if (route.name === 'intentInventory') {
          const section = snapshot.router.current.context.inventorySection ?? 'declared';
          const filter = snapshot.router.current.context.inventoryStatusFilter ?? 'all';
          retained = props.controller.listScopedInventoryRoots(route.scope, section).filter((root) =>
            queryMatches(nextQuery, root.displayName, root.pluginId, root.sourceId)
              && (filter === 'all' || root.state === filter))
            .findIndex((root) => `inventory-root:${root.pluginId}` === focusedId);
        } else if (route.name === 'pluginContent') {
          const type = snapshot.router.current.context.contentTypeTab ?? 'all';
          retained = (props.controller.getPluginContentOverview(route.pluginId)?.items ?? [])
            .filter((item) => contentMatches(nextQuery, item)
              && (type === 'all' || item.type === type))
            .findIndex((item) => `content:${item.id}` === focusedId);
        } else if (route.name === 'sourceList') {
          retained = matchingSources(props.controller, nextQuery,
            snapshot.router.current.context.sourceTypeTab ?? 'all')
            .findIndex((source) => `source:${source.id}` === focusedId);
        } else if (route.name === 'portableSkillSelect') {
          retained = (snapshot.portableDraft?.candidates ?? []).filter((candidate) =>
            (portableSelectionView === 'all' || candidate.selected)
              && queryMatches(nextQuery, candidate.name,
                candidate.shortDescription ?? candidate.description.split(/[。！？\n]/u)[0]))
            .findIndex((candidate) => `skill:${candidate.providerPluginId}:${candidate.name}` === focusedId);
        } else if (batchDraft) {
          retained = batchCandidates({ ...batchDraft, query: nextQuery, showSelected: false })
            .findIndex((candidate) => candidate.pluginId === actions[focus]?.pluginId);
        }
      }
      if (route.name !== 'batchSelection') {
        setQuery(nextQuery);
        props.controller.updatePageContext({ query: nextQuery });
        if (route.name === 'intentInventory') {
          dynamicMenuFocus.current = undefined;
          actionJumpAnchor.current = undefined;
        }
      } else {
        setBatchDraft((draft) => draft ? { ...draft, query: nextQuery, showSelected: false } : draft);
      }
      setFocus(retained >= 0 ? retained : 0);
      setScrollOffset(retained >= 0 ? Math.min(scrollOffset, retained) : 0);
      return;
    }
    // Paste and composed text are data, never multiple background commands.
    if (input.length > 1 && !key.ctrl && !key.meta) return;
    if (key.tab && !guidedSetup && route.name === 'configFields' && !route.view && activeConfigLayers.length > 1) {
      const index = activeConfigLayers.indexOf(route.layer.profile);
      const profile = activeConfigLayers[(index + (key.shift ? -1 : 1) + activeConfigLayers.length) % activeConfigLayers.length]!;
      props.controller.replace({ ...route, layer: { ...route.layer, profile } });
      setFocus(0); setScrollOffset(0); return;
    }
    if (key.tab) return;
    if ((route.name === 'intentInventory' && !showTechnical
      || route.name === 'intentInventory' && !showTechnical
      || route.name === 'pluginContent' && !contentReader
      || route.name === 'sourceList' || route.name === 'portableSkillSelect' && !portableToolsOpen) && input === '/') {
      setSearchCursor([...new Intl.Segmenter(undefined, { granularity: 'grapheme' })
        .segment(query)].length);
      setSearchFocus(true);
      return;
    }
    if (route.name === 'pluginList' && input === '/') {
      runAction(listQueryActions.find((action) => action.actionId === 'plugin-list-search'));
      return;
    }
    if (route.name === 'pluginList' && input.toLowerCase() === 'm') {
      runAction(bottomActions.find((action) => action.actionId === 'plugin-list-multi'));
      return;
    }
    if (input.toLowerCase() === 'a' && route.name === 'sourceDetail'
      && entityCardNavigation) {
      setFocus(focus === 0 ? Math.min(1, actions.length - 1) : 0);
      setScrollOffset(0);
      return;
    }
    if (input.toLowerCase() === 'a' && bottomActions.length > 0) {
      const firstAction = actions.findIndex((action) => bottomActions.includes(action));
      if (firstAction >= 0) {
        const anchor = actionJumpAnchor.current;
        if (anchor?.routeKey === routeKey && focus >= firstAction) {
          const entityIndex = anchor.entityId
            ? actions.findIndex((action) => action.pluginId === anchor.entityId) : -1;
          const next = entityIndex >= 0 ? entityIndex : Math.min(anchor.index, Math.max(0, firstAction - 1));
          if ((route.name === 'intentInventory') && dynamicActionIds && dynamicActionSignature) {
            dynamicMenuFocus.current = { routeKey, actionIds: dynamicActionSignature,
              focusedActionId: dynamicActionIds[next] };
          }
          setFocus(next);
          actionJumpAnchor.current = undefined;
        } else {
          actionJumpAnchor.current = { routeKey, index: focus, entityId: actions[focus]?.pluginId };
          if ((route.name === 'intentInventory') && dynamicActionIds && dynamicActionSignature) {
            dynamicMenuFocus.current = { routeKey, actionIds: dynamicActionSignature,
              focusedActionId: dynamicActionIds[firstAction] };
          }
          setFocus(firstAction);
        }
        setScrollOffset(0);
      }
      return;
    }
    if (key.tab && (route.name === 'configLayer'
      || route.name === 'configFields'
      || route.name === 'configFieldEditor'
      || route.name === 'configObjectPropertyEditor')) {
      return;
    }
    const sessionNavigation = resolveTuiSessionNavigationKey(
      { input, key },
      { characterInput },
    );
    const globalAction = resolveTuiGlobalKeyAction(
      { input, key },
      { mode: 'menu', allowBack: true },
    );
    if (sessionNavigation) {
      requestSessionNavigation(sessionNavigation);
    } else if (route.name === 'sourceAdd' && key.escape && route.step !== 'type') {
      back();
    } else if (input.toLowerCase() === 'o'
      && (route.name === 'home'
        || route.name === 'issueList'
        || route.name === 'issueDetail'
        || route.name === 'result')) {
      go({ name: 'operationHistory' });
    } else if (canOpenHelp && globalAction === 'help') {
      setOverlayFocus(0);
      setHelpPage(1);
      setOverlay('help');
    } else if (globalAction === 'exit') {
      requestConfirmedExit();
    } else if (input.toLowerCase() === 'd' && supportsTechnicalDetails) {
      toggleTechnical();
    } else if (globalAction === 'back' && route.name === 'pluginContent' && contentReader) {
      setContentReader(undefined);
      setBatchTargetOffset(contentReader.returnLineOffset);
    } else if (globalAction === 'back' && route.name === 'result' && portableResultDetailOpen) {
      setPortableResultDetailOpen(false);
      setPortableResultDetailOffset(0);
      setFocus(portableResultDetailReturnFocus.current);
      setScrollOffset(0);
    } else if (globalAction === 'back' && route.name === 'portableSkillSelect' && portableToolsOpen) {
      setPortableToolsOpen(false);
      setFocus(0);
      setScrollOffset(0);
    } else if (globalAction === 'back' && route.name === 'batchSelection'
      && batchDraft?.stage === 'select' && batchDraft.showSelectionTools) {
      closeBatchSelectionTools();
    } else if (globalAction === 'back' && route.name === 'installPlacement'
      && returnToPreviousInstallPlatform) {
      returnToPreviousInstallPlatform();
    } else if (globalAction === 'back'
      && (route.name === 'configSave' || route.name === 'sourceSave' && route.view === 'changes')) {
      back();
    } else if (globalAction === 'back' && route.name === 'configLayer') {
      if (configCandidate) {
        setConfigCandidate(undefined);
        const owner = `${route.pluginId}\0${route.fieldKey}`;
        setObjectDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => !key.startsWith(owner))));
        setArrayDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== owner)));
        setChangedObjectDraftKeys((current) => current.filter((key) => !key.startsWith(owner)));
      }
      back();
    } else if (globalAction === 'back'
      && route.name === 'configObjectPropertyEditor') {
      back();
    } else if (globalAction === 'back'
      && (route.name === 'configFieldEditor' || route.name === 'configFieldAction')) {
      if (route.name === 'configFieldEditor' && route.mode === 'suggestions') {
        back();
        return;
      }
      if (nestedArray && !arrayItem) {
        closeNestedArray();
        return;
      }
      const returnToReferenceScope = false;
      if (!returnToReferenceScope && !nestedArray) setConfigCandidate(undefined);
      if (nestedArray) setObjectError(undefined);
      if (activeArrayKey && !arrayItem && !returnToReferenceScope) {
        setArrayDrafts((current) => Object.fromEntries(Object.entries(current).filter(([key]) => key !== activeArrayKey)));
        setObjectError(undefined);
      }
      if (activeObjectKey && !returnToReferenceScope) {
        setObjectDrafts((current) => Object.fromEntries(Object.entries(current)
          .filter(([key]) => key !== activeObjectKey)));
        setChangedObjectDraftKeys((current) => current.filter((key) => key !== activeObjectKey));
      }
      back();
    } else if (globalAction === 'back'
      && (route.name === 'batchInstallScope' || route.name === 'batchPlacement')) {
      if (batchDraft?.showPlacementTargets) {
        setBatchDraft((current) => current ? { ...current, showPlacementTargets: false } : current);
        restoreActionFocus('batch-placement-details');
      } else back();
    } else if (globalAction === 'back'
      && route.name === 'batchSelection'
      && batchDraft
      && batchDraft.stage !== 'select'
      && snapshot.router.currentFlowId === batchDraft.flowId) {
      moveBatchStage(batchDraft.stage === 'maintenance' ? 'task' : 'select');
    } else if (globalAction === 'back'
      && batchDraft
      && route.name !== 'batchSelection'
      && snapshot.router.currentFlowId === batchDraft.flowId
      && (route.name !== 'pluginWriteTask'
        || route.batchOrigin?.flowId === batchDraft.flowId)) {
      back();
    } else if (globalAction === 'back'
      && (route.name === 'operationHistory'
        || route.name === 'operationDiagnostic'
        || route.name === 'operationReportPreview')) {
      back();
    } else if (globalAction === 'back') {
      if (dirty && route.name !== 'review') {
        setOverlayFocus(0);
        setDiscardForExit(false);
        setOverlay('discard');
      } else back();
    } else if (route.name === 'pluginList' && input.toLowerCase() === 'f') {
      runAction(listQueryActions.find((action) => action.actionId === 'plugin-list-filter'));
    } else if (route.name === 'batchSelection' && batchDraft?.stage === 'select'
      && input.toLowerCase() === 'f') {
      const filters = PLUGIN_FILTERS.filter((filter) => filter === 'all' || filter === batchDraft.installFilter
        || batchCandidates({ ...batchDraft, installFilter: filter }).length > 0);
      const nextFilter = filters[(filters.indexOf(batchDraft.installFilter) + 1) % filters.length]!;
      setBatchDraft((current) => current ? {
        ...current,
        installFilter: nextFilter,
        showSelected: false,
      } : current);
      setFocus(0);
      setScrollOffset(0);
    } else if (route.name === 'intentInventory' && input.toLowerCase() === 'f' && !showTechnical) {
      toggleProjectStatusFilter?.();
    } else if (route.name === 'intentInventory' && input.toLowerCase() === 'r') {
      runAction(bottomActions.find((action) => action.actionId === 'inventory-recheck'));
    } else if (route.name === 'intentInventory' && input.toLowerCase() === 'c') {
      runAction(bottomActions.find((action) => action.actionId === 'inventory-sync-all'));
    } else if (route.name === 'intentInventory' && input === ' ' && !showTechnical) {
      const pluginId = actions[effectiveFocus]?.pluginId;
      if (pluginId) {
        const selectedKey = route.scope === 'project' ? `project:${route.projectKey ?? ''}` : 'user';
        const selected = scopedSelected.current[selectedKey] ?? [];
        scopedSelected.current[selectedKey] = selected.includes(pluginId)
          ? selected.filter((item) => item !== pluginId) : [...selected, pluginId];
        setScopedSelectionRevision((value) => value + 1);
      }
    } else if (route.name === 'batchInstallScope' && input.toLowerCase() === 'c') {
      runAction(actions.find((action) => action.actionId === 'batch-placement-confirm'));
    } else if (route.name === 'batchPlacement' && bottomActions.length > 0
      && input.toLowerCase() === 'c') {
      runAction(actions.find((action) => action.actionId === 'batch-placement-confirm'));
    } else if (route.name === 'batchSelection' && batchDraft?.stage === 'select' && input.toLowerCase() === 'c') {
      runAction(bottomActions.find((action) => action.actionId === 'batch-selection-continue'));
    } else if (route.name === 'batchSelection' && batchDraft?.stage === 'select'
      && input === ' ') {
      const action = actions[normalizedEffectiveFocus];
      if (action?.pluginId
        && (batchDraft.selectedPluginIds.includes(action.pluginId) || action.canSelectNew)) {
        toggleBatchPlugin(action.pluginId);
      }
    } else if (route.name === 'installTargets' && route.view !== 'blocked'
      && input === ' ') {
      const action = actions[focus];
      if (action?.actionId?.startsWith('install-platform-')) runAction(action);
    } else if (route.name === 'batchInstallPlatforms'
      && input === ' ') {
      const action = actions[focus];
      if (action?.actionId === 'batch-install-platform-codex'
        || action?.actionId === 'batch-install-platform-claude') runAction(action);
    } else if (route.name === 'batchSelection' && batchDraft?.stage === 'select' && input === '/') {
      setSearchCursor([...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(batchDraft.query)].length);
      setSearchFocus(true);
    } else if (route.name === 'batchSelection' && batchDraft?.stage === 'select'
      && (key.leftArrow || key.rightArrow || input === '[' || input === ']')) {
      const tabs = ['all', ...props.controller.listSources().map((source) => source.id)];
      const current = batchDraft.sourceId ?? 'all';
      const direction = key.leftArrow || input === '[' ? -1 : 1;
      const next = tabs[(tabs.indexOf(current) + direction + tabs.length) % tabs.length]!;
      setBatchDraft((draft) => draft ? {
        ...draft,
        ...(next === 'all' ? { sourceId: undefined } : { sourceId: next }),
        showSelected: false,
      } : draft);
      setFocus(0);
      setScrollOffset(0);
    } else if (route.name === 'configFields' && guidedSetup && input.toLowerCase() === 'g') {
      runAction(bottomActions.find((action) => action.actionId === 'guided-fill-optional'));
    } else if (route.name === 'configFields' && input.toLowerCase() === 's') {
      runAction(bottomActions[0]);
    } else if (route.name === 'configFields' && input.toLowerCase() === 'u') {
      const focusedField = currentConfigPage?.groups.flatMap((group) => group.fields)
        .find((field) => field.key === actions[focus]?.configKey);
      if (guidedSetup && focusedField && !focusedField.required && configDrafts[route.layer.profile]?.updates[focusedField.key] !== undefined) {
        guidedTouched.current.add(focusedField.key);
        setGuidedBadges((badges) => Object.fromEntries(Object.entries(badges).filter(([key]) => key !== focusedField.key)));
        const previous = configDrafts[route.layer.profile]!;
        const updates = { ...previous.updates };
        delete updates[focusedField.key];
        const editEvidence = { ...previous.editEvidence };
        delete editEvidence[focusedField.key];
        const next = { ...configDrafts, [route.layer.profile]: { ...previous, updates, editEvidence } };
        if (!Object.keys(updates).length && !previous.removes.length) delete next[route.layer.profile];
        setConfigDrafts(next);
        setDirty(Object.keys(next).length + changedObjectDraftKeys.length > 0);
      } else if (focusedField && !configFieldCanSet(focusedField) && configFieldCanUnset(focusedField)) {
        removeDraft(focusedField.key);
      } else runAction(actions.find((action) => action.actionId === 'config-reset-profile'));
    } else if (route.name === 'configFields' && !route.view && visibleConfigTabs.length > 1
      && (key.leftArrow || key.rightArrow)) {
      const current = Math.max(0, visibleConfigTabs.findIndex((tab) => tab.id === activeConfigTabId));
      const direction = key.leftArrow ? -1 : 1;
      const next = visibleConfigTabs[(current + direction + visibleConfigTabs.length) % visibleConfigTabs.length]!;
      props.controller.updatePageContext({ configGroupId: next.id, focusIndex: 0, scrollOffset: 0 });
      setFocus(0);
      setScrollOffset(0);
    } else if ((route.name === 'intentInventory') && !showTechnical
      && (key.leftArrow || key.rightArrow)) {
      moveProjectSection?.(key.leftArrow ? -1 : 1);
    } else if (route.name === 'pluginContent' && !contentReader
      && (key.leftArrow || key.rightArrow)) {
      moveContentType?.(key.leftArrow ? -1 : 1);
    } else if (route.name === 'sourceList' && (key.leftArrow || key.rightArrow)) {
      moveSourceType?.(key.leftArrow ? -1 : 1);
    } else if ((input.toLowerCase() === 'r' || input.toLowerCase() === 'c')
      && (route.name === 'sourceDetail' || route.name === 'sourceMore')) {
      void props.controller.recheckCatalogSource(route.sourceId);
    } else if ((input.toLowerCase() === 'r' || input.toLowerCase() === 'c')
      && route.name === 'sourceList') {
      runAction(bottomActions.find((action) => action.actionId === 'source-check-all'));
    } else if (route.name === 'pluginList' && (key.leftArrow || key.rightArrow || input === '[' || input === ']')) {
      const direction = key.leftArrow || input === '[' ? -1 : 1;
      movePluginListSource?.(direction);
    } else if (input.toLowerCase() === 'c' && route.name === 'portableSkillSelect') {
      runAction(bottomActions.find((action) => action.actionId === 'portable-selection-continue'));

    } else if (input === ' ' && route.name === 'portableSkillSelect'
      && !portableToolsOpen) {
      const candidate = portableVisibleCandidates[focus];
      if (candidate) props.controller.togglePortableSkill(candidate.name);
    } else if (route.name === 'pluginDetail' && detailNavigation && (key.leftArrow || key.rightArrow)) {
      return;
    } else if (route.name === 'pluginDetail' && detailNavigation && (key.pageUp || key.pageDown)) {
      setBatchTargetOffset((value) => Math.max(0, Math.min(detailNavigation!.maxOffset,
        value + (key.pageUp ? -detailNavigation!.lineLimit : detailNavigation!.lineLimit))));
    } else if (route.name === 'pluginDetail' && detailNavigation && focus === 0
      && (key.upArrow || input === 'k') && batchTargetOffset > 0) {
      setBatchTargetOffset((value) => value - 1);
    } else if (route.name === 'pluginDetail' && detailNavigation
      && (key.downArrow || input === 'j') && batchTargetOffset < detailNavigation.maxOffset) {
      setBatchTargetOffset((value) => value + 1);
    } else if (entityCardNavigation && focus < entityCardNavigation.itemCount
      && (key.upArrow || input.toLowerCase() === 'k') && batchTargetOffset > 0) {
      setBatchTargetOffset((value) => value - 1);
    } else if (entityCardNavigation && focus < entityCardNavigation.itemCount
      && (key.downArrow || input.toLowerCase() === 'j')
      && batchTargetOffset < Math.max(0,
        (entityCardNavigation.factRows[focus] ?? 0) - entityCardNavigation.lineLimit)) {
      setBatchTargetOffset((value) => value + 1);
    } else if (key.upArrow || input.toLowerCase() === 'k') {
      if (entityCardNavigation) setBatchTargetOffset(0);
      if (route.name === 'pluginDependencyNode' && route.view === 'references' && !showTechnical) {
        setBatchTargetOffset(0);
      }
      setFocus((value) => {
        const current = route.name === 'batchSelection' && batchDraft?.stage === 'select'
          ? normalizedEffectiveFocus : dynamicActionIds ? effectiveFocus : value;
        const next = route.name === 'sourceDetail' ? moveIndex(actions.length, current, -1)
            : moveFocus(actions, current, -1);
        if (dynamicActionIds && dynamicActionSignature !== undefined) {
          dynamicMenuFocus.current = {
            routeKey,
            actionIds: dynamicActionSignature,
            focusedActionId: dynamicActionIds[next],
          };
        }
        const viewport = actionViewport(actions, policy.mode === 'compact', next,
          scrollOffset, currentActionViewportLineBudget);
        if (bottomActions.length === 0) setScrollOffset(viewport.offset);
        return next;
      });
    } else if (key.downArrow || input.toLowerCase() === 'j') {
      if (entityCardNavigation) setBatchTargetOffset(0);
      if (route.name === 'pluginDependencyNode' && route.view === 'references' && !showTechnical) {
        setBatchTargetOffset(0);
      }
      setFocus((value) => {
        const current = route.name === 'batchSelection' && batchDraft?.stage === 'select'
          ? normalizedEffectiveFocus : dynamicActionIds ? effectiveFocus : value;
        const next = route.name === 'sourceDetail' ? moveIndex(actions.length, current, 1)
            : moveFocus(actions, current, 1);
        if (dynamicActionIds && dynamicActionSignature !== undefined) {
          dynamicMenuFocus.current = {
            routeKey,
            actionIds: dynamicActionSignature,
            focusedActionId: dynamicActionIds[next],
          };
        }
        const viewport = actionViewport(actions, policy.mode === 'compact', next,
          scrollOffset, currentActionViewportLineBudget);
        if (bottomActions.length === 0) setScrollOffset(viewport.offset);
        return next;
      });
    } else if (key.return) {
      runAction(actions[normalizedEffectiveFocus]);
    }
  });

  if (tooSmall && !overlay) {
    return (
      <ScreenFrame title="终端空间不足" breadcrumb="终端空间不足" context={`${size.columns} × ${size.rows}`} help="q 退出" size={size}>
        <Callout status="warning" title="↔ 请将终端调整到至少 60 × 18" description="调整后会返回原页面，不会丢失当前选择。" />
      </ScreenFrame>
    );
  }

  if (readingText !== undefined && route.name !== 'progress') {
    const paginated = readerNavigation !== undefined || referenceDetailPagination !== undefined
      || route.name === 'sourceTechnical'
      || route.name === 'operationDiagnostic'
      || route.name === 'operationReportPreview'
      || route.name === 'portableDependencies';
    help = graphEvidenceOpen || graphPortableSelectionOpen
      ? '←→/PgUp/PgDn 翻页 · [y] 复制全文 · Esc 返回关系图'
      : route.name === 'pluginContent' && contentReader
      ? `${paginated ? '←→/PgUp/PgDn 翻页 · ' : ''}[y] 复制全文 · Esc 返回清单`
      : `${paginated ? '←→ 翻页 · ' : ''}[y] 复制全文 · Esc 返回${supportsTechnicalDetails
        ? showTechnical ? ' · d 返回摘要' : ' · d 技术详情' : ''}${actions.length > 0
        ? ` · ${size.columns < 80 ? '↑↓/Enter 菜单' : '↑↓ 移动 · Enter 选择'}` : ''}`;
    if (canOpenHelp) help += ' · ? 帮助';
    if (copyFeedback?.routeKey === routeKey) description = copyFeedback.message;
  }
  if (actionError) description = actionError;
  const base = (
    <ScreenFrame title={title}
      description={description}
      breadcrumb={breadcrumb} context={context}
      headerHint={route.name === 'pluginList' ? { key: 'm', label: '多选' } : undefined}
      help={portableEmptySelectionOpen ? 'Enter 返回选择 · Esc 返回' : help} size={size}>
      {sourceTransportOverlay ? null : content}
    </ScreenFrame>
  );
  if (scopedFlow?.stage === 'risk') {
    const modalWidth = Math.max(40, Math.floor(size.columns * 0.6));
    return <Box position="relative" width={size.columns} height={size.rows}>
      <Box>{base}</Box>
      <Box position="absolute" marginTop={5}
        marginLeft={Math.max(2, Math.floor((size.columns - modalWidth) / 2))}
        width={modalWidth} flexDirection="column">
        <ReviewCard title="请确认本次风险" description="确认只对当前操作汇总有效；默认返回检查。">
          {readingPage(readingText ?? '', modalWidth - 6, Math.max(1, pageActionBudget(7)))}
          <SemanticRows actions={actions} focus={scopedFlow.focus} kind="action" compact />
        </ReviewCard>
      </Box>
    </Box>;
  }
  if (scopedDiscardIntent) {
    return <Box position="relative" width={size.columns} height={size.rows}>
      <Box>{base}</Box>
      <Box position="absolute" marginTop={5} marginLeft={Math.max(2, Math.floor(size.columns / 6))}
        width={Math.max(40, Math.floor(size.columns * 2 / 3))} flexDirection="column">
        <ReviewCard title="放弃未保存的工具选择？" description="此清单的本机工具草稿尚未保存。">
          <SemanticRows actions={[{ label: '继续编辑' }, { label: '放弃修改', status: 'warning' }]}
            focus={1} kind="action" compact />
          <Text color={tuiTheme.colors.muted}>y / Enter 放弃 · Esc 返回</Text>
        </ReviewCard>
      </Box>
    </Box>;
  }
  if (portableEmptySelectionOpen) {
    const modalWidth = Math.max(40, Math.floor(size.columns * 0.6));
    return <Box position="relative" width={size.columns} height={size.rows}>
      <Box>{base}</Box>
      <Box position="absolute" marginTop={7}
        marginLeft={Math.max(2, Math.floor((size.columns - modalWidth) / 2))}
        width={modalWidth} flexDirection="column" backgroundColor={tuiTheme.colors.panelBackground}>
        <ReviewCard title="还没有选择 Skill"
          description="用 Space 勾选；也可以打开选择工具。">
          <SemanticRows actions={[{ label: '返回选择' }]} focus={0} kind="action" compact />
        </ReviewCard>
      </Box>
    </Box>;
  }
  if (arrayToolsOpen && activeArrayDraft && activeField?.definition.type === 'array') {
    const index = activeArrayDraft.rows.findIndex((row) => row.rowId === activeArrayDraft.selectedRowId);
    const row = activeArrayDraft.rows[index];
    return <Box position="relative" width={size.columns} height={size.rows}>
      <Box>{base}</Box>
      <Box position="absolute" marginTop={3} marginLeft={3} width={size.columns - 6} flexDirection="column">
        <ReviewCard title={`调整第 ${index + 1} 项`} description={row ? presentConfigValue({
          definition: activeField.definition.items, value: row.value, summary: activeField.itemSummary,
          propertyViews: activeField.propertyViews,
        }).text : ''}>
          <SemanticRows actions={[{ label: '上移' }, { label: '下移' }, { label: '删除这一项', status: 'error' }]}
            focus={arrayToolFocus} kind="action" compact />
          <Text>↑↓ 选择 · Enter 确认 · Esc 返回</Text>
        </ReviewCard>
      </Box>
    </Box>;
  }
  if (operationConfirmation && snapshot.activeReview) {
    const review = snapshot.activeReview;
    const portableUserConfirmation = review.operationKind === 'portableInstall'
      && snapshot.portableDraft?.scope === 'user';
    const confirmationRiskLines = (columns: number): string[] => portableUserConfirmation
      ? [
          '! 本次在所有项目范围安装选定 Skills。',
          '具体对象和范围以刚才的汇总为准。',
        ].flatMap((line) => wrapConsoleText(line, Math.max(1, columns - 2)))
      : operationRiskLines(review, columns);
    const modalWidth = portableUserConfirmation
      ? Math.max(40, size.columns - (policy.mode === 'compact' ? 8 : 16))
      : Math.max(40, Math.floor(size.columns * 0.6));
    const modalMarginLeft = portableUserConfirmation
      ? Math.max(2, Math.floor((size.columns - modalWidth) / 2))
      : Math.max(2, Math.floor(size.columns / 5));
    const modalWarningLines = confirmationRiskLines(Math.max(12, modalWidth - 6));
    const shortWarningLimit = policy.mode === 'compact' ? 4 : 6;
    const shortConfirmation = modalWarningLines.length <= shortWarningLimit;
    const warningLines = shortConfirmation
      ? modalWarningLines
      : confirmationRiskLines(Math.max(12, size.columns - 8));
    const warningLimit = Math.max(1, policy.mode === 'compact' ? 1 : 7);
    const warningPage = paginateWrappedRows({ lines: warningLines, rows: warningLimit,
      page: Math.floor(operationConfirmation.warningOffset / warningLimit) + 1 });
    const visibleWarnings = shortConfirmation
      ? warningLines : warningPage.lines;
    const warningPaginated = !shortConfirmation && warningLines.length > warningLimit;
    confirmationText = portableUserConfirmation
      ? '! 本次在所有项目范围安装选定 Skills。\n具体对象和范围以刚才的汇总为准。'
      : [
          `操作：${review.title} · ${review.subject.name}`,
          ...(review.confirmationDetails ?? []),
          ...operationRiskWarnings(review).map((warning) => `! ${warning}`),
        ].join('\n');
    if (warningPaginated) {
      confirmationPagination = { total: warningLines.length, pageRows: warningLimit };
    }
    const confirmationActions: ActionItem[] = [
      { label: '返回检查', description: '回到完整操作汇总' },
      {
        label: portableUserConfirmation ? '确认并执行' : `我已了解影响，${review.primaryLabel}`,
        status: 'error',
      },
    ];
    const confirmationCard = (
      <ReviewCard title={portableUserConfirmation ? '确认本次影响' : '请确认本次风险'}
        description={`${copyFeedback?.routeKey === `${routeKey}:confirmation`
          ? `${copyFeedback.message} · ` : ''}确认只对当前操作汇总有效；[y] 复制全文。`}>
        {visibleWarnings.length > 0
          ? visibleWarnings.map((warning, index) => <StaticRow key={`${warningPage.offset + index}:${warning}`} title={warning} status={warning.startsWith('! ') ? 'warning' : 'info'} compact />)
          : <StaticRow title="! 此操作需要明确授权" status="warning" compact />}
        {warningPaginated
          ? <Pager page={warningPage.page} pageCount={warningPage.pageCount} columns={modalWidth - 6} /> : null}
        <SemanticRows actions={confirmationActions} focus={overlayFocus} kind="action" compact />
      </ReviewCard>
    );
    if (shortConfirmation) {
      return <Box position="relative" width={size.columns} height={size.rows}>
        <Box>{base}</Box>
        <Box position="absolute" marginTop={5} marginLeft={modalMarginLeft}
          width={modalWidth} flexDirection="column">
          {confirmationCard}
        </Box>
      </Box>;
    }
    return <ScreenFrame
      title={review.operationKind === 'catalogStorePrune'
        ? `确认${review.title}？`
        : `确认${review.title} ${review.subject.name}？`}
      breadcrumb={`${review.subject.name} / 风险确认`}
      context="独立授权"
      help="←→/PgUp/PgDn 翻页 · [y] 复制全文 · Esc 返回"
      size={size}
    >{confirmationCard}</ScreenFrame>;
  }
  if (sourceTransportOverlay) {
    const configuredSource = route.name === 'sourceEdit'
      ? props.controller.getConfiguredSource(route.sourceId)
      : undefined;
    const currentLocation = sourceDraft?.owner === sourceTransportOverlay.owner
      && sourceDraft.type === 'git'
      ? sourceDraft.location
      : configuredSource?.type === 'git' ? configuredSource.url : undefined;
    const currentTransport = currentLocation === OFFICIAL_CATALOG_SOURCE_URL ? 'HTTPS'
      : currentLocation === OFFICIAL_CATALOG_SOURCE_SSH_URL ? 'SSH' : undefined;
    const transportActions: ActionItem[] = [
      { label: 'HTTPS', description: '默认方式；无需预先配置 SSH 密钥', selected: currentTransport === 'HTTPS' },
      { label: 'SSH', description: '适合已配置 GitHub SSH 访问的用户', selected: currentTransport === 'SSH' },
    ];
    return <Box position="relative" width={size.columns} height={size.rows}>
      <Box>{base}</Box>
      <Box position="absolute" marginTop={4} marginLeft={2}
        width={size.columns - 4} flexDirection="column">
        <ReviewCard title="选择下载方式" description={`当前草稿：${currentTransport ?? '未识别'}；仅修改草稿，保存前可查看汇总。`}>
          <SemanticRows actions={transportActions} focus={overlayFocus} kind="choice" compact={false} />
          <Text color={tuiTheme.colors.muted}>↑↓ 选择 · Enter 确认 · Esc 取消</Text>
        </ReviewCard>
      </Box>
    </Box>;
  }
  if (!overlay) return base;
  const helpText = helpTextForPage(help, busy);
  const overlayActions: ActionItem[] = overlay === 'help'
    ? [
        { label: '关闭' },
        ...(props.onSessionNavigation ? [
          { label: busy ? '操作成功后返回首页' : '返回首页' },
          { label: busy ? '操作成功后重载' : '返回首页并重新加载' },
        ] : []),
      ]
    : [
        { label: overlay === 'discard' || overlay === 'sessionNavigation' ? '继续编辑' : '继续使用' },
        { label: overlay === 'discard' || overlay === 'sessionNavigation' ? '放弃修改' : '退出', status: 'error' },
      ];
  return (
    <Box position="relative" width={size.columns} height={size.rows}>
      <Box>{overlay === 'help' ? null : base}</Box>
      <Box position="absolute" marginTop={overlay === 'help' ? 0 : 5}
        marginLeft={overlay === 'help' ? 1 : Math.max(2, Math.floor(size.columns / 5))}
        width={overlay === 'help' ? size.columns - 2 : Math.max(40, Math.floor(size.columns * 0.6))} flexDirection="column">
        <ReviewCard title={overlay === 'help' ? '当前页快捷键'
          : overlay === 'discard' || overlay === 'sessionNavigation' ? '放弃未保存修改？'
          : '退出控制台？'}>
        {overlay === 'help'
          ? <Reader text={helpText} columns={size.columns - 6} rows={helpBodyRows} page={helpPage} />
          : <StaticRow title={overlay === 'discard'
            ? discardForExit ? '放弃后将退出控制台。' : '放弃后将返回上一页。'
            : overlay === 'sessionNavigation'
              ? `放弃后将${discardForSessionNavigation === 'reload' ? '重新读取本地状态' : '返回首页'}。`
              : '进行中的写操作会先完成。'} status="muted" />}
        <SemanticRows actions={overlayActions} focus={overlayFocus} kind="action" compact />
        {overlay === 'help' ? <Text color={tuiTheme.colors.muted}>
          ←→ 翻帮助 · ↑↓ 选择操作 · Enter 确认 · Esc 关闭
        </Text> : null}
        </ReviewCard>
      </Box>
    </Box>
  );
}
