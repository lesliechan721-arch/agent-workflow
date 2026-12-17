---
name: aw-skill-eval
description: >-
  校验 aw.eval-suite.v1 套件、物化或排查 Eval 插件变体与单 Skill 消融、查看或诊断 Skill Eval 驱动与预设、执行跨宿主 Skill 评测/消融对照/离线重评/HTML 对比报告，或对冻结评测异常归因时使用。不用于运行普通单元/集成测试或项目自有 evals 目录离线单测、验证评测 CLI 自身构建与运行面，也不用于编写、修改或只读评审 Skill 与 Eval 用例资产。
compatibility: 需要 @lesliechan721/agent-skill-eval >=0.1.0，且 aw 与 aw-skill-eval 位于 PATH。
metadata:
  short-description: 校验套件、预演与授权执行跨宿主 Skill Eval、离线重评及异常归因
---

# AW Skill Eval

Skill Eval 工作流入口：负责 `aw.eval-suite.v1` 套件校验、驱动与用户预设排查、跑前 `--dry-run` 预演核算与授权把关、跨宿主评测执行（`run` / `regrade` / `report`）及冻结产物异常归因（`triage`）。底层 schema、告警检测、摘要计算、预演核算与运行一律交给公开 CLI（`aw-skill-eval` 与 `aw dev eval materialize`），不在对话或临时脚本中复制其实现。

评测与归因期间，被测 Skill 与用例文件保持只读；不为通过评测而修改用例、Oracle 或目标 Skill。

## 1. 按请求选择完成点

| 请求意图 | 核心动作与完成点 | 按需读取 |
| --- | --- | --- |
| 校验套件或排查字段/告警 | 运行 `cases validate`，交付用例键、双摘要（`caseExecutionDigest` / `gradingDigest`）与 `warnings[]` 后结束；不启动模型 | 字段语义、预设、消融与重评对齐读 套件与计划契约（`references/suite-and-plan.md`） |
| 查看预设、排查驱动/模型或插件物化 | 运行 `config show`、`drivers inspect`（按需加 `--models`）、`doctor` 或 `aw dev eval materialize` 核验后结束 | 预设路径、模型发现、隔离与安全读 执行与安全（`references/execution-and-safety.md`）；预设 schema 与代理语法读 套件与计划契约（`references/suite-and-plan.md`） |
| 执行评测、消融对照、离线重评或生成报告 | 缺目标/评判时先查预设或探测模型确认 → 执行对应 `--dry-run --json` → 按授权门槛确认 → 运行 `run` / `regrade` / `report` → 异常时按需 `triage` | 执行与安全（`references/execution-and-safety.md`）；编写/改写计划、使用 `--target`/`--judge`/`--suite` 覆盖或核对 `regrade` 对齐读 套件与计划契约（`references/suite-and-plan.md`）；需要跑后归因时读 跑后异常归因（`references/triage.md`） |
| 对冻结评测结果做异常归因 | 环境/工具/隔离/观测故障当场查冻结产物；模糊语义失败、回归或将驱动生产 Skill 修改时按下方独立归因边界处理 | 跑后异常归因（`references/triage.md`） |

已有冻结 `<runDir>` 时直接复用，不重复运行被测 Agent；改评判标准优先走 `regrade`。

## 2. 权威公开命令与选型不变量

始终通过公开 CLI 获取机器事实，绝不自写离线校验脚本或手工计算摘要：

```bash
aw-skill-eval cases validate <suite.json...> --json
aw-skill-eval config show [--config <file>] [--no-config] --json
aw-skill-eval drivers inspect [driver[/preset][:model[@effort]]] [--models] [--acp-command <arg>...] --json
aw-skill-eval doctor [--models] [--config <file>] [--no-config] --json
aw-skill-eval run --plan <plan.json> [--suite <file>...] [--target <preset>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--allow-unrestricted-judge] --dry-run --json
aw-skill-eval run --plan <plan.json> --out <new-run-dir> [--suite <file>...] [--target <preset>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--strict-isolation] [--grade-id <id>] [--allow-unrestricted-judge] [--html <report.html>] --json
aw-skill-eval regrade <run-dir> [--suite <updated.json>...] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--allow-partial] [--allow-unrestricted-judge] --dry-run --json
aw-skill-eval regrade <run-dir> [--suite <updated.json>...] [--grade-id <id>] [--judge <spec-or-preset>] [--config <file>] [--no-config] [--allow-partial] [--allow-unrestricted-judge] [--html <report.html>] [--compare-grade <base-id>] --json
aw-skill-eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --html <report.html> --json
```

- `cases validate` 退出 `0` 即合法，返回 `cases[]`（含 `caseKey`、`caseDir`、`caseExecutionDigest`、`gradingDigest`）与机器告警 `warnings[]`；非零退出按 `code` / `message` 报告并停止。
- **模型选型不变量**：模型 ID 只能来自用户当轮指定、计划文件、用户预设或 `drivers inspect --models` 的实测输出，严禁凭记忆编造。仅当计划或请求缺少目标或评判时，先查 `aw-skill-eval config show --json`，无可用预设再查 `aw-skill-eval drivers inspect --models --json` 并向用户确认方案。
- 若 `PATH` 中的 `aw-skill-eval` 缺少上述子命令或报旧版参数错误，停止并提示升级 `@lesliechan721/agent-skill-eval`。
- 单独排查多平台物化、单 Skill 消融或可执行托管命令模板时，先查 `aw dev eval materialize --help`；要求 JSON 外壳 `schemaVersion: 2` 且 `status: "success"`。

## 3. 跑前 `--dry-run` 预演护栏与授权闸门（硬门槛）

启动任何 `run` 或 `regrade` 前，**必须先运行对应的 `--dry-run --json`**，以 CLI 返回的 `EvalDryRunReportV1` 作为唯一核算、副作用、隔离、评判安全与告警事实源，不在对话中手算调用量或手工扫描 JSON。

预演后直接依据 `EvalDryRunReportV1` 向用户披露：
1. `estimatedCalls`（`subjectTrials`、`maxSubjectTurns`、`maxJudgeCalls`、`maxEngineInvocations`、是否含多轮/可短路；注明 `maxEngineInvocations` 计量引擎发起的模型调用上限，单轮内 Agent 工具循环可能触发多次底层供应商请求）与目标输出目录；
2. `sideEffects`（`setupCommands`、`pathPrepend`、`commandChecks`、带 `role` 的 `acpCommands`、`awMaterializeVariants`），以及模型网络访问与本机凭据环境使用（绝不读取或显示凭据值）；
3. `targets`（隔离等级、`detectedUserSkills`、`conflictingSkills`）、`judges`（`judgeSafety`、`readonlyFsEnforced`、`credentialExposureRisk`）、`warnings[]` 与 `blockingReasons[]`。

**授权判定（消费 CLI 结论 + 硬阻断与组合调用红线）**：
- 若预演存在 `warnings[].severity === "blocking"`、`targets[].isolation.blocked`、`judges[].blocked` 或 `emptyMatrix`，属**硬阻断**——先报告阻断原因与修复选项并停止，不请求按原样直接开跑；
- 无硬阻断时，仅当**用户本人在当前轮直接明确请求执行**，且 `--dry-run --json` 返回 `canAutoAuthorizeForExplicitUserRequest: true` 时可直接继续；
- 其余情形（`canAutoAuthorizeForExplicitUserRequest` 为 `false`，或属于**上游工作流/其他 Skill 组合触发的执行请求**、用户未明示开跑，无论调用量多少均不算用户当轮直接明示执行），必须先展示上述 `--dry-run` 清单并取得覆盖本次计划、副作用与风险的明确授权后才能正式运行。
- 字段语义、隔离冲突与非受限评判凭据风险见 执行与安全（`references/execution-and-safety.md`）。

## 4. 执行、报告与跑后异常归因（`triage`）

- **不自动重试、不绕过拒绝**：命中 `sensitiveConfigRejected`、`invalidConfig`、`unknownPreset`、`hostIsolationConflict`、`ablationVerificationFailed`、`judgeSafetyInsufficient`、`judgeMissing` 或 `caseExecutionModified` 等阻断时，保留原始 `code` 与恢复选项并停止，严禁擅自追加 `--allow-unrestricted-judge`、`--allow-partial` 或改动用户宿主目录/凭据。
- **交付实据**：报告实际 `<runDir>`、`gradeId`、HTML 报告路径（若生成）、各组合有效通过率 `validPassRate`（单列 `unscoredCount`、`errorCount`、`shortCircuitedCount` 与 `hostShared` / `unrestricted` 告警，不将未评分或出错混入通过率分母），以及实际发生的外部副作用。
- **跑后 `triage` 与独立归因边界**：
  - 环境、工具、隔离或观测故障（如 `trial-meta.json` 中的超时、隔离冲突、观测缺口）允许当场诊断交付；仅含预期的无 Skill / 消融基线失败且不修改生产 Skill 时可直接交付。
  - 若出现模糊语义失败、跨重评改判、相对基线回归或结果将驱动生产 Skill 修改，须由**独立上下文**（未参与本次被测 Skill 或 Oracle 设计、且未接收作者预设结论）读取 跑后异常归因（`references/triage.md`）完成独立归因：当前上下文满足该条件时可直接执行；否则须另启干净隔离上下文，仅传客观路径与冻结证据，不传作者预设结论。
  - 若当前上下文不满足上述独立条件且无法另启干净隔离上下文，交付结果**必须显式标注“尚未独立归因”**，且任何消费者在完成独立归因前不得据此修改生产 Skill。
