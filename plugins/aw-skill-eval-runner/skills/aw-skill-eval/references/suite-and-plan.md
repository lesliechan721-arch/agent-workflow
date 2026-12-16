# 套件、计划与离线重评契约（v4）

校验或排错 `aw.eval-suite.v1` 套件、`aw.eval-plan.v1` 运行计划、多平台物化或 `regrade` 对齐规则时读取。字段真值以本机安装的 `@lesliechan721/agent-skill-eval` CLI 与 `aw dev eval materialize` 为准，不在文本或临时脚本中手写校验器或摘要算法。

## 1. 套件标准（`aw.eval-suite.v1`）

唯一权威校验入口为 `aw-skill-eval cases validate <suite.json...> --json`。

- **最小合法结构**：根对象含 `schemaVersion: "aw.eval-suite.v1"`、`suite: { id, title?, targetSkill?, defaults? }` 与非空 `cases[]`；`suite.id` 与 `case.id` 均禁止含 `:`，每条用例最少仅需 `id`、`prompt` 与至少含 1 条 `required: true` 检查的 `checks[]`，按需补充 `title`、`split`（`train` / `validation` / `regression` / `capability` / `sanity`）、`tags`、`applicableVariants`、`workspace`（`files` / `fixtureDir` / `setupCommands` / `pathPrepend`）、`interaction`（`single-turn` / `scripted`，默认 `maxTurns: 6`）、`stopPolicy`、`gradingPolicy` 与 `auditNotes`。
- **全局寻址与双摘要**：用例唯一键为 `suiteId::caseId`；校验时分别计算：
  - `caseExecutionDigest`：绑定 `prompt`、`workspace`（含 `fixtureDir` 与 `pathPrepend` 实际文件内容哈希）、`setupCommands`、`interaction`、`stopPolicy` 与生效默认值；
  - `gradingDigest`：绑定 `checks`（含 `expectedFile` 实际文件内容哈希）与 `gradingPolicy`。
- **8 类检查与观测边界**：
  - 7 类确定性机械检查：`file-exact`、`file-diff-scope`（支持 `unchanged: true` 测可写环境主动零写入，或 `allowedPaths`）、`file-match`、`json-assert`、`command`（声明 `runOnFrozenSnapshot: true` 可在离线重评时脱离原套件目录重放，含冻结的 `pathPrepend`）、`trigger-loaded`（单 Skill 或 `expectedLoadedSkills` 精确集合）与 `tool-trace`。
  - 1 类语义检查：`judge-rubric`（默认 `mode: "zero-tool"`，仅在 `required: true` 机械检查未短路时运行；需探索大工作区再显式声明 `mode: "readonly-agent"`）。
  - **观测与早停不变量**：`stopPolicy`（`turn-complete` 或 `after-first-skill-load`）与 `checks` 正交。凡依赖“零命中”或“全程完整尾部”的事件断言（如 `expectedLoaded: false`、`expectedLoadedSkills`、`forbidCall` 未命中、`maxCalls` 未超限），须同时满足 `effectiveObservability === "complete"`、`streamComplete === true` 且 `!truncatedByStopPolicy`，否则记 `unscored`（`observabilityGap` 或 `truncatedByStopPolicy`），绝不靠输出文本倒推。
- **唯一 Trial 终态优先级（仅看 `required: true` 检查）**：执行异常或任一必选检查 `error` → `error`；否则任一必选 `fail` → `failed`；否则任一必选 `unscored` 或必选集为空 → `unscored`（绝不空真判 `passed`）；否则 `passed`。`error` 与 `unscored` 均不计入通过率分母；有效样本 `n < k` 时 `pass@k` / `pass^k` 记为 `null`（报告显示 `—` / `样本不足`）。

## 2. 实验计划（`aw.eval-plan.v1`）与二维分离

`aw.eval-plan.v1` 严格分离 **物化平台** 与 **执行驱动**：

- `variants[]`：声明被测主体 `subject` 三选一：
  - `none`（无 Skill 基线，零依赖 `aw`）；
  - `skill-dirs`（直接加载裸 Skill 目录，零依赖 `aw`）；
  - `aw-plugins`（经 `aw dev eval materialize` 物化多插件，按需指定 `scope`、`ablateSkills` 单 Skill 全投影消融与 `runtimeMode`: `static` / `executable-aw-home` / `offline-export`）。
- `targets[]`：每个目标同时声明 `materializationPlatform`（8 标准平台之一：`codex` / `claude` / `antigravity` / `opencode` / `pi` / `copilot` / `grok` / `generic`）与 `agent`（`driver`: `codex` / `pi` / `claude` / `acp`，其中 `acp` 支持 `agy` 预设或自定义 `acpCommand`），可选 `isolation: "default" | "strict"`。
- `cells[]`：省略时自动取 `variants × targets` 笛卡尔积；用例声明 `applicableVariants` 时只为匹配变体执行，防跨配置误套 Oracle。

## 3. 离线重评（`regrade`）对齐与冻结证据

`<runDir>` 在运行准备期已冻结 `plan.snapshot.json`、`suites.snapshot.json`、`expected-files/`、`case-workspaces/`、`case-path-fixtures/` 与 `subjects/`；每次 Trial 冻结于 `trials/<caseDir>/<cellId>/attempt-<n>/` 且永不改写。每次评判独占落盘至 `grades/<gradeId>/`（`grade.json` + `summary.json`）。

- 省略 `--suite` 时，`aw-skill-eval regrade <runDir>` 完全自包含地基于冻结快照重评（即使外部原套件目录已移动或删除）。
- 传入 `--suite` 更新判据时，严格按 `suiteId::caseId` 对齐：
  1. `caseExecutionDigest` 变动 → 默认报 `caseExecutionModified` 拒评；仅显式传 `--allow-partial` 时跳过该题记 `unscored`。
  2. 新增用例（无冻结 Trial）→ 绝不伪造运行，记 `unscored`（`missingFrozenTrial`）。
  3. 删除用例 → 从新评分集剔除；`applicableVariants` 变更仅重评交集。
  4. `runOnFrozenSnapshot: false` 的活命令检查若判据本身变动 → 记 `unscored`（`liveCheckModifiedCannotReplay`）；未变动则复用原机械结果。
