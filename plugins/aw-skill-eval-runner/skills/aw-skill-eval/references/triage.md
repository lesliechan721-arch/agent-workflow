# 独立归因与决策复核（`triage`）

先看待答问题。全程只读被测 Skill、套件、运行、评分与盲评产物。

## 1. 是否需要独立复核

按 `SKILL.md` 第 4 节区分事实、异常归因与决策。仅有预期的无 Skill 或消融基线失败时可直接报数。已批预算包络内冒烟完成后，仅当**冒烟通过率达到拍板卡预注册阈值且目标 `skill_load > 0`** 时才可按包络直推预注册批次；未达标、遇连续错误，或跑后转入门槛裁决、候选取舍、突破包络追加高成本/付费评测（冒烟除外）或修改生产资产前，均须独立复核。

例如，“计划 12 项，通过 12 项”可以直接报。“已达预注册门槛，建议合入”包含两个待复核问题。已有独立意见仅在覆盖**相同冻结版本、相同决策问题**时可复用，单独核过分数不能替代合入判断。

### 独立性与席位

至少一席全新、干净隔离的只读上下文。未参与本次被测 Skill 或 Oracle 设计、未接收作者预设结论、也未在本会话给过该结论或推荐，才具备独立性。换会话 ID 或携带原讨论的分支不能消除锚定。

当前会话满足独立条件时可直接复核。受派复核者自行完成，严禁递归派席。协调者需要另派时，若已安装 `consult-advisor`，优先交其按风险自适应选择异构 1–2 席。未安装时使用可用的其他干净隔离只读通道。

没有合格意见且无法取得隔离席位时，**只交付客观事实，显式标注“尚未完成独立决策复核”**。涉及异常时，建议补充说明归因尚未独立验证。按下方清单列出可转交的证据和待决问题。不签发因果定论、门槛裁决或行动推荐，由用户拍板。任何消费者在独立复核前不得据此修改生产 Skill、用例或 Oracle。

### 中性移交清单

只陈述待决问题和原始证据，绝不附作者推荐、推导或讨论历史。

**未揭盲时**（既非用户当轮明确要求揭晓，也非跑前拍板卡显式写明“纯盲评判完毕后自动揭盲送独立复核”并获当轮明确批准），仅可基于 `report --no-reveal --json` 复核盲评运行质量或是否追加盲评，严禁传入来源路径、实验卡、快照或 `reveal-map.json`。涉及候选胜负、预注册过线、合入取舍或修改生产资产的决策，一律待取得揭晓授权后再发起独立复核。

常规运行或已获揭晓授权时逐项核对以下材料，缺失项标明未知，不补造门槛或费用。

1. **判断标准**。给出规格、拍板卡或计划路径、预注册门槛与主口径原文，标明基线。分别问哪些条件成立、证据能否支持拟议动作。
2. **全部目录**。列出每个相关运行、评分版本与盲评目录，附套件、计划、fixture、评判器和冻结证据路径。不要只选支持某一方的批次。
3. **运行期用量与费用**。按评分摘要的被测（`usage.subject`）、评判（`usage.grader`）、模拟用户（`usage.userSimulator`）与盲评（`summary.usage`）分列未缓存输入、缓存读取、输出、思考 Token 及驱动实报现金（`costUsd`）。
   - 仅评分摘要针对被测聚合输出 API 等价估算（`estimatedCostUsd`）、计价渠道（`pricingChannel`）、取价时间（`pricingFetchedAt`）与中位耗时（`medianDurationMs`）。估算与实报现金分列，不混加，重评复用的历史用量不重复计费。
   - 单题被测工具调用数与已核验加载技能列表见 `trial-meta.json`（或 `report --json` 的 `trials[].meta`）的 `toolCallCount`、`loadedSkills`（旧存档缺省视作未采集，改查 `trajectory.jsonl`）。缺项（含评判、模拟用户与盲评未提供的等价估算或工具调用汇总）标未知或未采集，不填零，严禁手写算费脚本补造。

## 2. 冻结产物分层排错顺序

先区分**盲评异常**与**常规运行/重评异常**：排查未获揭晓授权的盲评异常（`errorPairs`、`positionBiasDetected`、`compareSessionFailed`、`compareTimedOut`、`compareSimulatorMismatch`）时仅读取匿名 `comparison.json` 与 `summary.json` 并按 `pairId` 定位，**未获揭晓授权前严禁读取 `reveal-map.json`、穿透源 Trial 或列出 `cellId`**。

其余常规运行与重评异常，优先经 `aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --json` 核对评分汇总、跨评分翻判明细（`flips`）与各题状态，并按 `.trials[].trialPath`（容忍缺失冻结 Trial 时的字段省略）直接定位具体异常 Trial 的冻结产物（`trial-meta.json`、`trajectory.jsonl`、`final-output.md`、`workspace-diff.patch`），按严格顺序逐层排错：

**用例前提 → Oracle / 判据 → 评判器与观测缺口 → 运行环境与隔离 → 模型方差 → Skill 方法**

逐项核对关键证据，不拿总通过率或自述结论代替冻结轨迹与 Diff：

- **分母与故障分层**：先区分失败、未评分（`observabilityGap` / `truncatedByStopPolicy` / `missingFrozenTrial` / `caseExecutionModified`）与出错（被测超时、`processCleanupUnconfirmed`、`judgeMissing`，及 `judge*` / `simulator*` 的 `*TimedOut`、`*SafetyInsufficient`、`*InvalidStructuredOutput`、`*Failed`）。出错与未评分仍在 ITT 分母中。对照完成率和有效通过率查观测、环境与配置证据，不能仅凭 ITT 下降就归咎于 Skill。
- **模拟用户**：对含 `simulated-user` 的多轮 Trial，核对 `trial-meta.json` 的 `userSimulator` / `usage.userSimulator` 与 `trajectory.jsonl` 的 `simulatorReason` / `user_simulator_stop` / `max-turns`，将模拟用户出错、越界或过早停止与被测 Skill 退化分开归因。
- **评判失败脱敏诊断**：`judgeFailed` 与驱动故障在 `grade.json`、终端输出与 `report --json` 中均附带先全量脱敏后截断的根因详情（含 `openSession()` 阶段失败与驱动错误；原始 stderr 超 16 KiB 时舍弃原文仅输安全摘要）。排查评判出错先看脱敏诊断，定位认证过期、模型不可用或 RPC 错误，再决定是否换用安全评判器做离线重评。
- **评判器身份与诚实模型回传**：核对 `grade.json` 与 `summary.json` 顶层的 `judgeOverride` / `resolvedJudges` 以及每条未短路 `judge-rubric` 的 `resolvedJudge`，结合 `trial-meta.json` 的 `observedModel` 与 `requestedEffort` 排查跨重评改判或模型差异。协议未显式回传实测模型 ID 时 `observedModel` 诚实记 `null`；旧版冻结 `grade.json` 缺失字段视作历史未采集。
- **宿主机隔离干扰**：检查 `trial-meta.json` 的 `isolation` 与 `diagnostics`；处于 `host-shared`（含隐式或显式 `acp/custom`）时核查轨迹是否误读本机残留用户 Skill，将宿主干扰与 Skill 自身缺陷分开。
- **机械短路与重评改判**：区分必选机械检查失败触发短路省评（`skipped-short-circuit`）与评判模型打分未过；跨版本重评（如 `v1 → v2` 或 2×2 敏感性复核）发生改判时，直接结合 `flips` 核对是判据收紧暴露真实缺陷、更换评判器差异还是新判据过拟合；若评判项标记 `unrestricted: true`，注明非受限评判风险。
- **基线公平与小样本**：确认对比变体共享一致的领域资料、模型与判据（单 Skill 消融核查 `ablatedSkills` 已清除）；小样本（如 `1/3`、`pass@k` 为 `null`）只报计数与不确定性，不为单个极端合成例给生产 Skill 叠补丁；若某用例通过但耗时/Token 明显离群，查轨迹定位多余循环。

### 冒烟或批次熔断后的最小再验证

复核期只读，保持熔断。上游 Eval 或环境故障可能遮蔽下游 Skill 行为，修后验证跑通前不得宣称已排除 Skill 缺陷。逐题指出已证实的故障层、仍未知的行为和最小验证。由主控交用户重新确认，只修已证实层。每次重评或重跑均按 `SKILL.md` 第 2、3 节模板和授权规则重新预演（`--dry-run`）并获批，不能沿用原包络自动推进。

- **可用冻结证据验证**。仅判据或机械检查有误、`caseExecutionDigest` 未变且所需证据齐全可重放时，对原 `<runDir>` 离线 `regrade`，用 `--suite` 指向修正版，以 `--compare-grade` 对照原评分。零被测重跑，另存新评分并核对实际逐项结果，严禁回写冒充原成绩。
- **必须重新取证**。前提或夹具改变执行摘要、改动不可重放的活命令检查（`runOnFrozenSnapshot: false`）、缺冻结证据或已证实 Skill 缺陷时，修后只对受影响的失败题做定向冒烟。活检查改动即使摘要未变且预演无阻断，重评仍记 `unscored`（`liveCheckModifiedCannotReplay`）。核对原失败点、预注册阈值与目标加载，确认修正有效后再拍板正式矩阵。

## 3. 交付结论

先交付事实和复核状态，且本条回复遵守 `SKILL.md` 第 4 节的跑后白话自包含（首次出现任何变体/用例/批次代号写成 `白话含义（内部代号）`）。已复核时列明覆盖的冻结版本、问题与意见分歧。按问题分别给出有依据的判断和限制，区分离线重评与实跑。每条归因用以下标签之一。

- `[实测]` 给直接证据路径与生效评判器；**先写白话对象与含义，内部定位锚点（`caseKey`/`cellId`/`attempt`）仅放括号**。未获揭晓授权时严守盲评红线，只用匿名配对编号（`pairId`）与安全用例键，绝不泄露 `cellId` 或来源。
- `[推断]` 给支持该解释的证据、替代解释和可区分它们的最小验证。仅在独立复核覆盖的范围内提出修正建议。
- `[未知]` 指出缺失的证据及受限判断，不能用总通过率、作者自述或猜测填空。
