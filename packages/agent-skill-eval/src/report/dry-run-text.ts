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

function impact(report: Preview): string[] {
  const { setupCommands, commandChecks, pathPrepend, acpCommands, awMaterializeVariants } =
    report.sideEffects;
  const notes = new Set<string>();
  if (report.mode === 'run') notes.add(report.willFetchPricingCache
    ? '将尝试联网拉取一次公开定价表至本地缓存，失败时费用估算可能缺失，评测继续'
    : '本次无需联网拉取定价表');
  const simulator = report.userSimulator;
  if (report.explicitSkills?.length)
    notes.add('在已物化对应 Skill 的变体中，首轮按宿主语法显式调用 ' +
      [...new Set(report.explicitSkills.map(x => x.skill))].join('、'));
  if (simulator)
    notes.add('模拟用户 ' + (simulator.agent ? model(simulator.agent, simulator.effectiveEndpoint) : '未配置') +
      '，最多额外调用 ' + report.estimatedCalls.maxUserSimulatorCalls + ' 次，含动态多轮须人工确认');
  if (report.sideEffects.localGitFixtures?.length)
    notes.add('仅在临时沙箱内初始化本地 Git 仓库');
  if (awMaterializeVariants.length)
    notes.add('将在本地构建插件副本（' + awMaterializeVariants.join('、') + '），请核对插件来源');
  if (pathPrepend.length)
    notes.add('将优先从以下目录查找命令，请核对内容：' + pathPrepend.flatMap((x) => x.dirs).join('、'));
  const display = (text: string) => JSON.stringify(text).replace(/[\u007f-\u009f\u2028\u2029]/gu,
    (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
  const commands = [
    ...setupCommands.flatMap((x) => x.commands.map(display)),
    ...commandChecks.map((x) => x.command.map(display).join(' ')),
    ...acpCommands.map((x) => x.command.map(display).join(' ')),
  ];
  if (commands.length) notes.add('请确认本地命令：' + [...new Set(commands)].join('、'));
  const conflicts = report.targets.flatMap((t) => t.isolation.conflictingSkills);
  if (conflicts.length) notes.add('请隔离同名技能 ' + conflicts.join('、') + ' 后重试');
  for (const w of report.warnings) {
    switch (w.code) {
      case 'compareSimulatorMismatch':
        notes.add('两侧模拟用户不同，可能影响对比结果');
        break;
      case 'compareUnmatchedCases':
        notes.add('两侧用例不同，仅比较共同用例');
        break;
      case 'compareTrajectoryLeakRisk':
        notes.add('轨迹摘要可能暴露候选来源');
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
        notes.add('非受限评判可能读取临时凭据，请改用受限评判器');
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
        notes.add('评判权限不符合要求，请移除额外参数或换用受限评判器');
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
  const judges = [...new Set(report.judges.flatMap((j) => (j.agent ? [model(j.agent, j.effectiveEndpoint)] : [])))];
  const judge = judges.length ? '，评判用 ' + judges.join('、') : '';
  const compare = report.mode === 'compare';
  const lines = [(compare ? '离线双盲对比' : run ? '运行评测' : '离线重评，不重跑被测模型') + '（' + decision + '）'];
  if (compare) {
    lines.push('对齐 ' + report.selectedCaseCount + ' 道用例，待评 ' + maxJudgeCalls / 2 +
      ' 对，正反双序最多评判 ' + maxJudgeCalls + ' 次' + judge);
    lines.push('不重跑被测模型，不发送来源标签' +
      (report.warnings.some((w) => w.code === 'compareTrajectoryLeakRisk') ? '，附脱敏轨迹摘要' : '或轨迹'));
  } else if (run) {
    const suites = report.suites.map((s) => s.targetSkill ?? s.title ?? s.id).join('、');
    const variants = report.variants.map((v) => v.label ?? v.id).join(' / ');
    const tier = report.resolvedTargetTier ? '按 ' + report.resolvedTargetTier + ' 档选择 ' : '';
    const targets = report.targets.map((t) => t.id + '（' + model(t.agent, t.effectiveEndpoint) + '）').join('、');
    lines.push(
      '评测 ' +
        (suites || '所选套件') +
        '（' +
        report.selectedCaseCount +
        ' 道用例），变体 ' +
        variants +
        (targets ? '，' + tier + targets : '') +
        judge,
    );
    lines.push(
      subjectTrials +
        (report.userSimulator ? ' 次被测（最多 ' + report.estimatedCalls.maxSubjectTurns + ' 轮）' : ' 次被测') +
        '，最多 ' +
        maxJudgeCalls +
        ' 次评分，共最多 ' +
        maxEngineInvocations +
        ' 轮（单轮内工具调用可能产生多次请求）' +
        (report.outputDir ? '，输出到 ' + report.outputDir : '，正式执行时请指定输出目录'),
    );
  } else {
    lines.push(
      '复用 ' +
        report.runDir +
        ' 已冻结的 ' +
        report.completedFrozenTrials +
        ' 条已完成结果' +
        judge +
        '，最多重新评分 ' +
        maxJudgeCalls +
        ' 次' +
        (hasShortCircuitableRubrics ? '（启用短路的用例中，必选机械检查未通过时会自动跳过评分）' : ''),
    );
  }
  const redact = environmentRedactor();
  const notes = impact(scrub(report, redact));
  const access = maxEngineInvocations ? '会访问模型接口' : '无需调用模型';
  lines.push(
    notes.length ? '注意：' + notes.join('；') : '使用独立临时沙箱，无额外本地命令或隔离冲突，' + access,
  );
  return redact(lines.map((line) => line.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')).join('\n'));
}
