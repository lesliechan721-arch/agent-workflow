# 统计口径、离线重评、2×2 复核与匿名盲评

解读运行与重评报告（ITT、完成率、逐题基线对照）、基于冻结产物做离线 `regrade` 与 2×2 评判器敏感性复核，或执行与解读单/跨运行匿名双盲对比（`compare` / `--no-reveal` / `--breakdown`）时读取。套件与计划结构见 `references/suite-and-plan.md`，安全准入与续跑见 `references/execution-and-safety.md`。

## 1. 跑后首屏与逐题基线对照

**先判揭盲权限**。未获授权的匿名对照直接到第 3 节，只报匿名统计。下述来源分析仅适用于常规运行、重评及获准揭晓后的源评分。

多变体（`summary.mixesMultipleVariants` 为真或有 `variants`）先列候选，再分列其余变体的通过率及相对基线差值。只比较相同范围，缺分列证据直说。禁止在候选结论前放含无技能或消融基线的混合总 ITT。

附运行目录、评分版本、实际裁判、真实副作用与分角色用量。单列未评分、出错、机械短路、耗时变化和高影响异常。

按 `plan.metrics.primary`（`itt` 或 `valid`）核对评分摘要、各组合与逐题的 `primaryMetric`。计划缺省主口径为全样本通过率（`itt`）。汇报先报主口径，另两项并列；直接取报告值，分母为零的 `null` 报样本不足，历史记录缺字段标未采集。

| 报告字段 | 含义 |
| --- | --- |
| `ittPassRate` | 全样本通过率，`passed / plannedCount`。当前评分集的全部计划项都在分母内，含出错、超时和未评分 |
| `completionRate` | 评分完成率，`completedCount / plannedCount`。完成数为通过与失败之和 |
| `validPassRate` | 有效通过率，`passed / completedCount`。排除出错和未评分，便于排障 |

- 有效样本 `n < k` 时 `pass@k` 与 `pass^k` 为 `null`。
- 至少两个变体时，按相同目标与用例核对 `baselineIttDelta`（当前 ITT 减基线 ITT，缺可比值为 `null`）。基线取 `plan.metrics.baselineVariant`，缺省取首变体。仅两侧各计划至少 3 次且下降至少 2/3 时 `dropGeTwoThirds` 为真。
- 实报现金（`costUsd`）与按公开单价估算的 API 等价费用（`estimatedCostUsd`）严格分列，绝不混加；缺失标未知，重评复用的历史被测用量不重复计费。

### 读异常信号

- `discrimination` 比较有效通过率。`highImpactRegression` 与 `persistentHighImpactFailure` 分列，后者提示候选即使持平或改善仍有异常。`persistsInBaseline` 只说明基线也有异常，不证明同因。按 `highImpactFailureKind` 区分行为失败、出错或未评分、两者混合。
- `targetSkillLoadRate` 与 `unloadedPassCount` 分别看目标加载率和未加载却通过的次数。仅在应加载且观测完整时读数。`null` 先按预期加载规则分清不适用和缺证，不能填零。
- `trials[].checks[].evidenceTruncated` 表示裁判看见的摘要有截断或省略。按 `evidenceTruncation` 定位，回查冻结完整轨迹，不据摘要缺项断言动作没发生。

### 跨批全景账

同一任务累计至少两批正式运行或重评（含子集重评），或穿插改稿后，每次跑后汇报首屏附紧凑全景账。一次冒烟加一次正式运行本身不触发。

1. 用当前计划对全部相关运行只读对账，如 `aw dev eval reconcile --plan plan.json --run first --run retry --json`。默认不指定 `--grade`，逐尝试取全量与子集的最新匹配评分。即使新评分出错也不回退旧通过。仅当接手非 AW 外部运行记录交接时按 `EXPERIMENT.md` 与冻结记录手工逐格核对，缺证留明（旧版 `aw` / `aw-skill-eval` 缺少 `reconcile` 子命令时仍按 `SKILL.md` 第 2 节停止并提示升级）。
2. 按题与组合分列原预注册成绩、修后验证证据和当前缺口。按 `requiredTrials` 核对尝试数，重评不新增被测样本。`heterogeneousJudges` 为真时按 `gradeSources[].result` 分源展示，禁止合算通过率。
3. 末列累计 API 等价成本、实报现金与下一决定。复用旧尝试不重复计费，计入新增评判。子集成绩不能替代原全量。

| 每格新鲜度 | 可据此判断 |
| --- | --- |
| `VERIFIED_CURRENT` | 当前评分齐备，另查是否通过 |
| `NEEDS_REGRADE_ONLY` | 冻结执行足够，缺当前评分 |
| `STALE_NEED_RERUN` | 现有执行不足，按漂移原因列补跑缺口 |
| `UNRUN_GAP` | 尚无该格尝试 |

## 2. 离线重评（`regrade`）对齐、翻判明细与 2×2 敏感性复核

`<runDir>` 已冻结 `plan.snapshot.json`、`suites.snapshot.json`、`expected-files/`、`case-workspaces/`、`case-path-fixtures/` 与 `subjects/`；每次 Trial 冻结于 `trials/<caseDir>/<cellId>/attempt-<n>/`。重评先按 `references/execution-and-safety.md` 第 5 节核对逐项授权。重评零重跑被测模型，每个新评分版本独占落盘至 `grades/<gradeId>/`（`grade.json` + `summary.json`）。

- **残缺运行处理**：若 `trials.json` 已登记但缺 `trial-meta.json`，预演阻断 `incompleteFrozenRun`，正式重评退出 `1`。可按原条件 `--resume` 补齐，或经明确授权对 `regrade <run-dir> --allow-partial` 重新预演后只评已有项（缺项记 `unscored` / `missingFrozenTrial`，保留在 ITT 分母）。
- **重评沿用冻结分配**。优先级为显式 `--judge`（含 `:` 走代理语法，否则查 `config.judges[name]`）> `check.judge` > 冻结的 `targets[].judge` > 冻结的 `grader.defaultJudge`。严禁隐式读取本机当前 `config.defaultJudge`。均缺失时未短路项记 `judgeMissing`。
- **更新 `--suite` 对齐规则**（省略 `--suite` 时完全自包含基于冻结快照重评）：
  1. `caseExecutionDigest` 变动 → 默认报 `caseExecutionModified` 拒评；仅显式传 `--allow-partial` 时跳过该题记 `unscored`。
  2. 新增用例（无冻结 Trial）→ 绝不伪造运行，记 `unscored`（`missingFrozenTrial`）。
  3. 删除用例 → 从新评分集剔除；`applicableVariants` 变更仅重评交集。
  4. `runOnFrozenSnapshot: false` 的活命令检查若判据变动 → 记 `unscored`（`liveCheckModifiedCannotReplay`）；未变动则复用原机械结果。
- **跨评分版本翻判明细（`flips`）**：执行 `aw dev eval report <run-dir> [--grade <id>] [--compare-grade <base-id>] --json`（或正式 `regrade ... --compare-grade <base-id> --json`）时，JSON 顶层直接返回 Trial 级结构化 `flips[]`（含 `caseKey`、`cellId`、`attempt`、`trialPath`、`fromStatus`、`toStatus`、`changedCheckIds`），仅含共有尝试。查 `comparisonScope` 的两侧独有数，遇 `gradeScopeMismatch` 不比两版总分。
- **2×2 敏感性复核**。两位裁判都要评过两个目标的同一批输出。先核对逐检查的实际裁判与短路缺项。仅一方符合安全要求时明确披露无法做全 2×2。按 `SKILL.md` 的重评模板对同一 `<runDir>` 分次预演、授权，每次 `--judge` 全量覆写，用 `--grade-id` 指定新评分、`--compare-grade` 指向原评分，零被测重跑。
  - 单裁判主矩阵已由 A 评两边，换 B 全量重评 **1 次** 即补齐。
  - 互评主矩阵只有 A 评 B、B 评 A。用 A、B 各全量重评 **1 次，共 2 次** 才能补齐两项自评。只关心争议目标时可只覆写一次，分析该目标换裁判后的变化，预算仍按全量算。原互评出现 `judgesDifferAcrossTargets` 时不能直接跨目标排名。
  - `flips` 只列试验总状态变化。结论还要逐项核对 `checks` 与 `resolvedJudge`，翻判表为空也不能认定两家一致。

## 3. 离线匿名双盲对比（`compare`）与揭盲切片

`aw dev eval compare` 对冻结 `<runDir>` 执行零被测重跑的双盲成对评判，支持两种互斥形态（非法混用退出 `2`）：

- **单 `<runDir>` 模式**（`--cells <cellA,cellB>`、`--compare-id <id>`）：`<runDir>` 恰含 2 个 cell 时可省略 `--cells`，否则显式指定；禁止传 `--cell-a` / `--cell-b` / `--out`；产物独占写入 `<runDir>/comparisons/<compareId>/`（默认 `c1`，不覆写已有目录）。
- **跨两个 `<runDir>` 模式**（`--cell-a <id>`、`--cell-b <id>`、`[--out <new-dir>]`）：单侧恰含 1 个 cell 时可省略对应选项，多 cell 时显式指定；省略 `--out` 时自动落仓外默认缓存目录并附归属标记，显式指定 `--out` 时须为位于两源之外的全新安全目录；严禁修改源目录，禁止传 `--cells` / `--compare-id`。
- **预算与子集筛选**：预演和正式命令使用相同的 `--case <suiteId::caseId>`、`--tag <tag>`、`--split <split>`（同项并集、不同项交集；空结果报 `emptyMatrix` 阻断）。筛选前核对套件实际标签定义（例如按可比性标注的 `--tag compare-eligible` 筛出单轮有产物子集、按 `--tag principle-sensitive` 对比原则敏感子集）。
- **冻结对齐与可比性告警**：逐对核验冻结 Trial 身份摘要与无符号链接路径，按 `caseKey` 与同 `attempt` 的 `completed` 试验配对；同题 `caseExecutionDigest` 变更默认拒评 `caseExecutionModified`（`--allow-partial` 跳过并记 `skippedCases`）；单侧缺失取交集并发 `compareUnmatchedCases`；模拟用户身份不同发 `compareSimulatorMismatch`；交集含多轮用例时发非阻断告警 `compareMultiTurnFinalOnly`（提醒裁判仅看到首轮 `prompt` 与末轮输出，不带 `ref` 防泄密）；可配对为 0 报 `emptyMatrix`。
- **匿名取证、双序去偏与评判器边界**：每对独立随机映射到匿名 `sideA`/`sideB` 并强制正反双序（`AB` + `BA`），两序矛盾自动折叠为 `tie` 并标记 `positionBiasDetected: true`。默认仅发送原始 `prompt`、可选 `--criteria <text-or-file>`、匿名 `final-output.md` 与 `workspace-diff.patch`（剥离全部来源元数据且排除 `trajectory.jsonl`；仅显式传 `--include-trajectory` 时附脱敏动作序列并报 `compareTrajectoryLeakRisk` 取消自动放行）。省略 `--judge` 时，分别取两侧冻结目标的 `judge`，缺省取对应计划的 `grader.defaultJudge`。两侧均有且一致才可复用，否则须显式指定共同评判器。严禁隐式读 `config.defaultJudge`，绝不继承冻结 `allowUnrestrictedJudge`。自评和跨目标异判告警均不落盘匿名 `summary.json`。
- **物理分盘与纯盲红线**：输出目录原子发布 `comparison.json`（`aw.eval-compare.v1`，零来源键）、`reveal-map.json`（`aw.eval-compare-reveal.v1`，跨运行同名目录自动上溯父目录生成唯一 `runLabel`）与 `summary.json`（仅匿名汇总 `totalPairs`/`validPairs`/`decisivePairs`/`ties`/`positionBiasCount`/`errorPairs`/`skippedPairs` 与匿名白名单告警，不含 `sideAWins`/`sideBWins`）。
  - 未获揭晓授权（授权条件见 `SKILL.md` 第 4 节）时，查盲评必带 `--no-reveal`，仅返回 `mode`、`blindOnly`、`compareTitle`、`summary`、`comparisons`，严禁读 `reveal-map.json` 或透露来源。
  - 获准揭晓后按真实来源切片汇总（维度可选 `suite`、`tag`、`explicitSkill`，逗号分隔或重复传参；与 `--no-reveal` 同传报 `invalidArguments` 退出 `2`）：

```bash
aw dev eval report <run-dir> --compare <id> --breakdown <dims> --json
aw dev eval report <cmp-dir> --breakdown <dims> --json
```

逐组报双方胜场、平局与出错。净胜率（`netWinRate`）为来源 B 比 A 多赢的场次占有效对的比例（含平局、排除错误）；精确双侧符号检验（`signTestPValue`）只计分出胜负的对局；缺样本时报告 `null`。
