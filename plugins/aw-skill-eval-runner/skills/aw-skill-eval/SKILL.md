---
name: aw-skill-eval
description: >-
  手动触发的 AW Skill Eval 入口：校验 aw.eval-suite.v1 套件、在干净隔离上下文完成独立 Oracle 审核与异常归因，并经成本、副作用与隔离披露后执行跨宿主评测、离线重评与 HTML 对比报告。
user-invocable: true
disable-model-invocation: true
compatibility: 需要 @lesliechan721/agent-skill-eval >=0.1.0，且 aw 与 aw-skill-eval 位于 PATH。
metadata:
  short-description: 校验套件、独立审核与归因、执行跨宿主 Skill Eval 及离线重评
---

# AW Skill Eval

手动显式启动的 Skill Eval 工作流入口：聚焦上层校验、独立 Oracle 审核、成本/副作用/隔离披露、经授权执行（`run` / `regrade` / `report`）与异常归因。底层 schema、摘要计算、校验与运行一律交给公开 CLI（`aw-skill-eval` 与 `aw dev eval materialize`），不在对话或临时脚本中复制其实现。

审核与执行期间，被测 Skill 与用例文件保持只读；不为通过评测而修改用例、Oracle 或目标 Skill。

## 1. 按请求选择完成点

| 请求意图 | 核心动作与完成点 | 按需读取 |
| --- | --- | --- |
| 校验套件或排查套件/计划字段 | 运行下方 `cases validate`，交付校验结果、用例键与双摘要（`caseExecutionDigest` / `gradingDigest`）后结束；不启动模型 | 字段语义、消融与重评对齐规则读 套件与计划契约（`references/suite-and-plan.md`） |
| 独立 Oracle 审核或异常结果归因 | 按下方硬隔离要求在干净隔离上下文完成 `audit` 或 `triage`，交付结论与未验证项后结束 | 审核与归因（`references/audit-and-triage.md`） |
| 执行评测、离线重评或生成报告 | 依次完成：套件校验 → 按需独立审核 → 成本/副作用/隔离与评判安全披露并获授权 → 运行 `run` / `regrade` / `report` → 异常时委派独立 `triage` | 执行与安全（`references/execution-and-safety.md`）；需要审核或归因时由隔离上下文读 审核与归因（`references/audit-and-triage.md`） |
| 排查驱动、隔离或插件物化 | 运行 `drivers inspect` / `doctor` 或 `aw dev eval materialize` 核验驱动可用性、隔离级别与物化结果后结束 | 执行与安全（`references/execution-and-safety.md`） |

已有冻结 `<runDir>` 时直接复用，不重复运行被测 Agent；改评判标准优先走 `regrade`。

## 2. 权威校验与公开命令

始终通过公开 CLI 获取机器事实，绝不自写离线校验脚本或手工计算摘要：

```bash
aw-skill-eval cases validate <suite.json...> --json
aw-skill-eval drivers inspect [driver[/preset]:model] --json
aw-skill-eval run --plan <plan.json> --out <new-run-dir> [--strict-isolation] [--grade-id <id>] [--judge <driver[/preset]:model>] [--html <report.html>] --json
aw-skill-eval regrade <run-dir> [--suite <updated.json>...] [--grade-id <id>] [--judge <driver[/preset]:model>] [--allow-partial] [--html <report.html>] [--compare-grade <base-id>] --json
aw-skill-eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --html <report.html> --json
```

- `cases validate` 退出 `0` 即合法，返回每个用例的 `caseKey`（`suiteId::caseId`）、`caseDir`、`caseExecutionDigest` 与 `gradingDigest`；非零退出按 `code` / `message` 报告并停止。
- 若 `PATH` 中的 `aw-skill-eval` 缺少上述子命令或仍报旧版参数错误，停止并提示用户升级 `@lesliechan721/agent-skill-eval` 后重试。
- 单独排查多平台物化、单 Skill 消融或可执行托管命令模板时，先查 `aw dev eval materialize --help`；要求 JSON 外壳 `schemaVersion: 2` 且 `status: "success"`。

## 3. 独立审核与执行前披露（硬门槛）

**独立上下文约束（`audit` / `triage`）。** 以下场景必须委派**未参与本次被测 Skill 或 Oracle 设计的干净隔离上下文**，读取 审核与归因（`references/audit-and-triage.md`）执行，**严禁设计者上下文代签独立通过**：

1. 用户请求正式 Oracle 审核，或本次评测将用于准入、回归结论或驱动生产 Skill 修改；
2. 运行或重评出现 `unscored`、`error`、跨重评版本改判、相对基线回归，或候选变体失败（预期的无 Skill / 消融基线失败不强制委派）。

交接给独立上下文时，只传客观材料与真实路径（套件、计划、相关 fixture、冻结产物或报告路径、验证命令），不传作者预设结论。无法取得干净隔离上下文时：审核请求立即停止（严禁自签）；归因则如实标注“尚未独立归因”且不直接据此修改生产 Skill。

**成本、副作用与隔离披露。** 启动 `run` 或含 `judge-rubric` / `runOnFrozenSnapshot: true` 命令的 `regrade` 前，先读取 执行与安全（`references/execution-and-safety.md`），完整核算并向用户披露：

1. **预计调用量**：被测试验数 `selectedCases × applicableCells × trials`、语义评判上限（注明必选机械失败会短路省评，且 `regrade` 零次重跑被测 Agent）与目标输出目录；
2. **外部脚本与副作用**：显式列出用例与计划中声明的 `workspace.setupCommands`、`workspace.pathPrepend`、`command` 检查与自定义 `acpCommand`，以及模型网络访问与现有凭据环境的使用（绝不读取或显示凭据值）；
3. **隔离分级与评判安全**：以 `aw-skill-eval drivers inspect --json` 返回的 `level` 与 `detectedUserSkills`（逐项对照目标与消融 Skill 名，不依赖空的 `conflictingSkills`）作为唯一事实源，披露目标驱动隔离级别（`strict` / `project-only` / `host-shared`）与同名用户 Skill 冲突；同时披露所选评判宿主是否满足发送前无工具或只读沙箱核验。

明确请求执行且同时满足以下条件时可直接继续：预计总调用量不超过 10 次且不含调用数难以精确预估的多轮交互、无外部脚本或自定义 `acpCommand` 副作用、目标驱动非 `host-shared` 且无同名用户 Skill 冲突、评判宿主满足默认安全核验且未请求 `--allow-unrestricted-judge` / `--allow-partial`；不满足任一项须先取得覆盖本次计划、副作用与风险的明确授权。

## 4. 执行、报告与异常交付

- **不自动重试、不绕过拒绝**：`sensitiveConfigRejected`、`hostIsolationConflict`、`ablationVerificationFailed`、`judgeSafetyInsufficient` 或 `caseExecutionModified` 均属硬阻断——保留原始 `code` 与恢复选项并停止，严禁擅自追加 `--allow-unrestricted-judge`、`--allow-partial` 或改动用户宿主目录/凭据来绕过。
- **交付实据**：报告实际 `<runDir>`、`gradeId`、HTML 报告路径（若生成）、各组合有效通过率 `validPassRate`（明确单列 `unscoredCount`、`errorCount`、`shortCircuitedCount` 与 `hostShared` 告警，绝不将未评分/出错混入通过率分母），以及实际发生的外部副作用。
- **异常分流**：若无 `unscored`、`error`、改判、相对基线回归、候选变体失败或 `host-shared` 干扰（仅含预期的无 Skill / 消融基线失败），且不据此修改生产 Skill，直接交付结果结束；否则移交干净隔离上下文按 审核与归因（`references/audit-and-triage.md`）完成 `triage`。
