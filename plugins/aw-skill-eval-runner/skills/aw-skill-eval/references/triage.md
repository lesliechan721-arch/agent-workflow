# 跑后异常归因（`triage`）

对已有冻结 `<runDir>` 的运行或离线重评异常做分层排错与归因时读取。被测 Skill、套件与冻结 `<runDir>` 全程保持只读。

## 1. 独立归因边界与回退标注

- **可当场诊断**：环境、工具、隔离或观测故障（如 `trial-meta.json` 中的超时、进程清理未确认、`hostIsolationConflict`、`observabilityGap`、`truncatedByStopPolicy`、脱敏评判报错详情）允许在当前上下文直接查证并交付；仅含预期的无 Skill / 消融基线失败且不修改生产 Skill 时可直接交付。
- **须干净隔离上下文独立归因**：出现模糊语义失败、跨重评版本改判、相对基线回归，或结论将用于驱动生产 Skill 修改时，必须由**未参与本次被测 Skill 或 Oracle 实质设计、且未接收作者预设结论**的干净隔离上下文执行归因：
  - **当前干净上下文可直接独立归因**：未参与本次被测 Skill 或 Oracle 设计、且未接收作者预设结论的当前干净上下文（例如全新会话直接分析他人提供的冻结 `<runDir>`），本身即满足独立性要求，可直接完成独立归因。
  - **作者或受污染上下文须另启干净隔离上下文**：若当前上下文参与过设计或混入作者预设结论，须另启干净隔离上下文，且仅移交客观路径与冻结证据（套件、计划、fixture、`<runDir>` 与评判版本），不传作者预设结论；仅切换会话 ID 或携带设计讨论历史的 fork 本身不构成独立性。
- **回退红线**：仅当当前上下文参与过被测 Skill/Oracle 设计或混入作者预设结论、且无法另启干净隔离上下文时，只能做受限排错，且交付结论**必须显式标注“尚未独立归因”**；任何消费者在完成干净隔离上下文的独立归因前，严禁据此修改生产 Skill。

## 2. 冻结产物分层排错顺序

先区分**盲评异常**与**常规运行/重评异常**：排查未揭晓盲评对比异常（`errorPairs`、`positionBiasDetected`、`compareSessionFailed`、`compareSimulatorMismatch`）时仅读取匿名 `comparison.json` 与 `summary.json` 并按 `pairId` 定位，**未获用户明确要求揭晓前严禁读取 `reveal-map.json`、穿透源 Trial 或列出 `cellId`**。其余常规运行与重评异常同时检查 `<runDir>/grades/<gradeId>/summary.json`、`grade.json` 与具体异常 Trial 的冻结产物（`trial-meta.json`、`trajectory.jsonl`、`final-output.md`、`workspace-diff.patch`），按严格顺序逐层排错：

**用例前提 → Oracle / 判据 → 评判器与观测缺口 → 运行环境与隔离 → 模型方差 → Skill 方法**

逐项核对关键证据，不拿总通过率或自述结论代替冻结轨迹与 Diff：

- **分母与排除项**：先区分失败、未评分（`observabilityGap` / `truncatedByStopPolicy` / `missingFrozenTrial` / `caseExecutionModified`）与出错（超时、`processCleanupUnconfirmed`、`judgeSafetyInsufficient`、`judgeFailed`、`judgeInvalidStructuredOutput`、`judgeMissing`、`simulatorSafetyInsufficient`、`simulatorFailed`、`simulatorInvalidStructuredOutput`）。未评分与出错属于观测或运行故障，先修环境、配置或判据，不误判为 Skill 能力退化。
- **模拟用户与盲评异常边界**：对含 `simulated-user` 的多轮 Trial，核对 `trial-meta.json` 的 `userSimulator` / `usage.userSimulator` 与 `trajectory.jsonl` 的 `simulatorReason` / `user_simulator_stop` / `max-turns`，将模拟用户出错、越界或过早停止与被测 Skill 退化分开归因。排查盲评对比异常（`errorPairs`、`positionBiasDetected`、`compareSessionFailed`、`compareSimulatorMismatch`）时仅读取匿名 `comparison.json` 与 `summary.json`，**未获用户明确要求揭晓前严禁读取 `reveal-map.json` 或穿透泄露来源 `cellId`**。
- **评判失败脱敏诊断**：`judgeFailed` 与驱动故障在 `grade.json`、终端输出与 `report --json`中均附带先全量脱敏后截断的根因详情（包括 `openSession()` 阶段 RPC 失败与驱动错误；若原始 stderr 超过 16 KiB，为防凭据截断泄露会舍弃原文并输出安全摘要）。排查评判出错时先看对应检查项的脱敏诊断，定位认证过期、模型不可用或 RPC 错误，再决定是否换用安全评判器做离线重评。
- **评判器身份与诚实模型回传**：核对 `grade.json` 与 `summary.json` 顶层的 `judgeOverride` / `resolvedJudges`（含来源 `cli` / `check` / `plan` / `config` 与脱敏驱动/模型/推理强度，不含 `extraArgs`）以及每条未短路 `judge-rubric` 的 `resolvedJudge`，结合 `trial-meta.json` 的 `observedModel` 与 `requestedEffort` 排查跨重评改判或模型差异。若驱动协议未显式回传实测模型 ID，`observedModel` 会诚实记录为 `null`（不会拿请求模型冒充）；兼容读取旧版冻结 `grade.json` 时，缺失的评判器身份字段视作历史记录未采集。
- **宿主机隔离干扰**：检查 `trial-meta.json` 的 `isolation` 与 `diagnostics`；处于 `host-shared`（含隐式或显式 `acp/custom`）时核查轨迹是否误读本机残留用户 Skill，将宿主干扰与 Skill 自身缺陷明确分开。
- **机械短路与重评改判**：区分必选机械检查失败触发短路省评（`skipped-short-circuit`）与评判模型打分未过；跨版本重评（如 `v1 → v2`）发生改判时，核对是判据收紧暴露真实缺陷、更换评判器差异还是新判据过拟合；若评判项标记 `unrestricted: true`，注明非受限评判风险。
- **基线公平与小样本**：确认对比变体共享一致的领域资料、模型与判据（单 Skill 消融核查 `ablatedSkills` 已清除）；小样本（如 `1/3`、`pass@k` 为 `null`）只报计数与不确定性，不为单个极端合成例给生产 Skill 叠补丁；若某用例通过但耗时/Token 明显离群，查轨迹定位多余循环。

## 3. 交付结论

交付区分以下四项的简洁结论：① 成立的预期与直接证据路径；② 具体缺陷清单（常规运行标 `caseKey` / `cellId` / `attempt`，未揭晓盲评仅标 `pairId` / `caseKey`、归因层级、生效评判器与冻结证据位置、最小修正建议）；③ 独立性状态（已完成独立归因，或显式标注 **尚未独立归因**）；④ 剩余未知与受限范围（明确区分离线 `regrade` 与实跑结果）。
