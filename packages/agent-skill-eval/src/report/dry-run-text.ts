import type { EffectiveEndpointSummary, EvalAgentRef, EvalDryRunReportV1 } from '../types.js';
import { environmentRedactor, scrub } from '../runner/environment.js';

type Preview = Omit<EvalDryRunReportV1, 'humanSummary'>;

function model(agent: EvalAgentRef, endpoint?: EffectiveEndpointSummary): string {
  const driver = agent.acpPreset ? 'acp/' + agent.acpPreset : agent.driver;
  const channel = endpoint?.channel ?? 'unknown';
  const shared = channel === 'oauth' || channel === 'local-proxy';
  return driver + ' / ' + (agent.model ?? '默认模型') + (agent.effort ? ' @ ' + agent.effort : '（未锁定思考档位）') +
    '，' + [endpoint?.provider, channel, endpoint?.baseUrlHost].filter(Boolean).join(' / ') +
    (shared ? '，可能共享配额' : '');
}

function compact(items: readonly string[]): string {
  const unique = [...new Set(items)];
  return unique.slice(0, 3).join('、') + (unique.length > 3 ? '等 ' + unique.length + ' 项' : '');
}

function impact(report: Preview): string[] {
  const { setupCommands, commandChecks, pathPrepend, acpCommands, awMaterializeVariants } =
    report.sideEffects;
  const notes = new Set<string>();
  const simulator = report.userSimulator;
  if (report.capabilityChecks?.some(c => c.applicability === 'pending-materialization'))
    notes.add('技能或指令待物化确认');
  if (report.explicitSkills?.length)
    notes.add('显式技能请求（按变体核验）' + compact(report.explicitSkills.map(x => x.skill)));
  if (simulator)
    notes.add('模拟用户 ' + (simulator.agent ? model(simulator.agent, simulator.effectiveEndpoint) : '未配置') +
      '，最多额外调用 ' + report.estimatedCalls.maxUserSimulatorCalls + ' 次，含动态多轮须人工确认');
  if (report.sideEffects.localGitFixtures?.length)
    notes.add('仅在临时沙箱内初始化本地 Git 仓库');
  if (awMaterializeVariants.length)
    notes.add('将在本地构建插件副本（' + compact(awMaterializeVariants) + '），请核对插件来源');
  if (pathPrepend.length)
    notes.add('将优先从以下目录查找命令，请核对内容：' + compact(pathPrepend.flatMap((x) => x.dirs)));
  const display = (text: string) => JSON.stringify(text).replace(/[\u007f-\u009f\u2028\u2029]/gu,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  const commands = [
    ...setupCommands.flatMap((x) => x.commands.map(display)),
    ...commandChecks.map((x) => x.command.map(display).join(' ')),
    ...acpCommands.map((x) => x.command.map(display).join(' ')),
  ];
  if (commands.length) notes.add('请确认本地命令：' + compact(commands));
  const conflicts = report.targets.flatMap((t) => t.isolation.conflictingSkills);
  if (conflicts.length) notes.add('请隔离同名技能 ' + compact(conflicts) + ' 后重试');
  for (const w of report.warnings) {
    switch (w.code) {
      case 'compactionUnsupported':
        notes.add('驱动不支持显式压缩，请更换驱动或移除压缩步');
        break;
      case 'explicitSkillUnsupported':
        notes.add('请检查显式技能是否存在且驱动支持调用');
        break;
      case 'instructionsUnsupported':
        notes.add('驱动不支持注入指令');
        break;
      case 'unsafeOutputDirectory':
        notes.add('请将输出移到源码及配置目录之外');
        break;
      case 'unconfiguredRoleSelection':
        notes.add('未加载用户配置，请确认内联模型和预算');
        break;
      case 'extraArgsDisclosed':
        notes.add('请核对被测驱动的额外参数');
        break;
      case 'broadCommandBanMayBlockReadOnlyShell':
        notes.add('笼统禁令可能阻止只读命令');
        break;
      case 'compareMultiTurnFinalOnly':
        notes.add('多轮仅比较首轮问题和末轮回答');
        break;
      case 'judgesDifferAcrossTargets':
        notes.add('不同目标由不同评判器打分，横向比较时请留意评分尺度差异');
        break;
      case 'judgeMatchesSubsetOfTargets':
        notes.add('评判器与部分被测模型相同，留意自评偏差');
        break;
      case 'ablatedRequiredTriggerPositive':
        notes.add('必选触发检查要求加载已排除的技能');
        break;
      case 'compareSimulatorMismatch':
        notes.add('两侧模拟用户不同，可能影响对比结果');
        break;
      case 'compareUnmatchedCases':
        notes.add('两侧用例不同，仅比较共同用例');
        break;
      case 'compareTrajectoryLeakRisk':
        notes.add('轨迹摘要可能暴露候选来源');
        break;
      case 'targetJudgeOverridesCleared':
        notes.add('目标选择已移除或更改原有互评配对，请核对各目标的评判器');
        break;
      case 'targetTierMismatch': {
        const tier = report.suites.find((s) => s.id === w.ref)?.targetTier;
        notes.add(w.ref + ' 推荐 ' + tier + ' 档，与当前选择不符，可切换档位或继续');
        break;
      }
      case 'hostSharedIsolation': {
        const role = w.scope === 'userSimulator' ? '模拟用户' : w.scope === 'judge' ? '评判器' : '被测模型';
        notes.add(role + '与宿主共享认证或设置，请改用独立认证');
        break;
      }
      case 'hostIsolationConflict':
        notes.add('模拟用户与宿主隔离要求冲突，请使用独立认证或隔离同名技能');
        break;
      case 'missingUserSimulator':
        notes.add('请指定模拟用户模型');
        break;
      case 'simulatorSafetyInsufficient':
        notes.add('请换用强制禁用工具或强制只读的模拟用户');
        break;
      case 'invalidArguments':
        if (w.scope === 'userSimulator') notes.add('请移除模拟用户的额外参数');
        break;
      case 'unrestrictedJudgeCredentialRisk':
        notes.add(report.judges.some(j => j.requiresExplicitOptIn)
          ? '□ 非受限评判可能读取临时凭据，确认后请显式添加 --allow-unrestricted-judge 并重新预演'
          : '非受限评判可能读取临时凭据，请核对授权范围');
        break;
      case 'readonlyAgentEnforcementRequired':
        notes.add('请换用强制只读文件系统的评判器');
        break;
      case 'missingJudgeForRubric':
        notes.add('评分规则缺少评判器，请指定评分模型');
        break;
      case 'caseExecutionModified':
        notes.add('用例执行条件有变，请还原或重新运行评测');
        break;
      case 'missingFrozenTrial':
        notes.add('部分用例缺少冻结结果，请补跑评测');
        break;
      case 'incompleteFrozenRun':
        notes.add('冻结结果不完整，请用 --resume 续跑，或用 --allow-partial 仅评已完成项');
        break;
      case 'applicableVariantsEmptyMatch':
        notes.add('部分用例未匹配到变体，请核对适用范围');
        break;
      case 'stopPolicyMayCauseUnscored':
        notes.add('提前停止可能造成漏评，请核对停止条件');
        break;
      case 'multiTurnCostUnboundedByTurnCount':
        if (!simulator) notes.add('含多轮对话，请确认请求预算');
        break;
    }
  }
  for (const reason of report.blockingReasons) {
    switch (reason) {
      case 'emptyMatrix':
        notes.add('没有可执行的组合，请核对筛选条件和用例');
        break;
      case 'invocationLimitExceeded':
        notes.add('超过 ' + report.autoAuthorizeLimit + ' 轮免确认上限，请缩小规模或确认预算');
        break;
      case 'judgeSafetyInsufficient':
        if (report.judges.some(j => j.blocked)) notes.add('评判权限不符合要求，请移除额外参数或换用受限评判器');
        break;
      case 'allowPartial':
        notes.add('允许部分结果缺失，请确认评分范围');
        break;
      case 'allowUnrestrictedJudge':
        notes.add('已允许非受限评判，请核对凭据风险');
        break;
    }
  }
  return [...notes];
}

function estimateLine({ estimate, estimatedCalls }: Preview): string {
  if (!estimatedCalls.maxEngineInvocations) return '没有剩余模型调用';
  if (!estimate || estimate.basis === 'insufficient-history') return '历史样本不足，耗时与 API 等价费用、现金费用暂无参考';
  const range = (value: typeof estimate.durationMsRange, scale = 1) => {
    const format = (n: number) => Number((n / scale).toPrecision(3));
    return value ? format(value.min) + '–' + format(value.max) : '未知';
  };
  const partial = estimate.basis === 'partial-history' || estimate.pricedInvocationRatio < 1;
  return (partial ? '仅已知部分' : '历史参考') + '（非上限）耗时 ' + range(estimate.durationMsRange, 1000) +
    ' 秒，API 等价 ' + range(estimate.estimatedApiCostUsdRange) + ' 美元，现金 ' + range(estimate.billedCostUsdRange) + ' 美元';
}

export function dryRunText(report: Preview): string {
  const run = report.mode === 'run';
  const { subjectTrials, maxJudgeCalls, maxEngineInvocations, hasShortCircuitableRubrics } =
    report.estimatedCalls;
  const blocked =
    report.blockingReasons.includes('emptyMatrix') ||
    report.warnings.some((w) => w.severity === 'blocking') ||
    report.targets.some((t) => t.isolation.blocked) ||
    report.judges.some((j) => j.blocked);
  const decision = blocked
    ? '已阻断'
    : report.canAutoAuthorizeForExplicitUserRequest
      ? '明确请求时可直接执行'
      : '需要确认';
  const judges = compact(report.judges.flatMap(j => j.agent ? [model(j.agent, j.effectiveEndpoint)] : []));
  const targets = compact(report.targets.map(t => model(t.agent, t.effectiveEndpoint)));
  const compare = report.mode === 'compare';
  const selection = report.regradeScope;
  const regrade = selection
    ? '离线定向重评 ' + selection.coveredRunCaseCount + '/' + selection.totalRunCaseCount + ' 题' +
      (selection.addedCaseCount ? '，另含 ' + selection.addedCaseCount + ' 道新增题' : '')
    : '离线重评';
  const scope = run ? '运行评测 ' + report.selectedCaseCount + ' 题，' + report.applicableCellCount +
      ' 个适用组合，共 ' + subjectTrials + ' 次试验'
    : compare ? '离线双盲对比 ' + report.selectedCaseCount + ' 题，待评 ' + maxJudgeCalls / 2 + ' 对，不重跑被测模型'
    : regrade + '，复用 ' + report.completedFrozenTrials + ' 条已完成结果，不重跑被测模型';
  const calls = (run ? '被测最多 ' + report.estimatedCalls.maxSubjectTurns + ' 轮，模拟用户最多 ' +
    (report.estimatedCalls.maxUserSimulatorCalls ?? 0) + ' 次，' : '') +
    (report.estimatedCalls.maxCompactionCalls ? '显式压缩最多 ' + report.estimatedCalls.maxCompactionCalls + ' 次，' : '') +
    (compare ? '正反双序' : '') + '最多评分 ' + maxJudgeCalls + ' 次' +
    (hasShortCircuitableRubrics ? '（必选机械检查失败可跳过评分）' : '') +
    (run ? '，合计上限 ' + maxEngineInvocations + ' 轮，单轮可能多次请求' : '');
  const roles = [targets && '被测 ' + targets, judges && '评判 ' + judges].filter(Boolean).join('，');
  const redact = environmentRedactor();
  const notes = impact(scrub(report, redact));
  if (compare) notes.unshift(report.warnings.some(w => w.code === 'compareTrajectoryLeakRisk')
    ? '不发送来源标签，附脱敏轨迹摘要' : '不发送来源标签或轨迹');
  const lines = [
    decision + ' · ' + scope + '，' + calls,
    roles || '无需调用模型',
    estimateLine(report) +
      (run ? (report.willFetchPricingCache ? '，正式执行将尝试联网取定价' : '，无需联网取定价') : ''),
    ...(notes.length ? ['注意：' + notes.join('；')] : []),
  ];
  return redact(lines.map((line) => line.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')).join('\n'));
}
