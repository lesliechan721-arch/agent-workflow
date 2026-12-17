# 套件、预设、计划与离线重评契约（v4）

校验或排错 `aw.eval-suite.v1` 套件、`aw.eval-config.v1` 用户预设、`aw.eval-plan.v1` 运行计划、多平台物化或 `regrade` 对齐规则时读取。字段真值以本机安装的 `@lesliechan721/agent-skill-eval` CLI 与 `aw dev eval materialize` 为准，不在文本或临时脚本中手写校验器或摘要算法。

## 1. 套件标准（`aw.eval-suite.v1`）与机器告警

唯一权威校验入口为 `aw-skill-eval cases validate <suite.json...> --json`，返回 `{ cases, warnings }`：

- **最小合法结构**：根对象含 `schemaVersion: "aw.eval-suite.v1"`、`suite: { id, title?, targetSkill?, defaults? }` 与非空 `cases[]`；`suite.id` 与 `case.id` 均禁止含 `:`，每条用例最少仅需 `id`、`prompt` 与至少含 1 条 `required: true` 检查的 `checks[]`，按需补充 `title`、`split`（`train` / `validation` / `regression` / `capability` / `sanity`）、`tags`、`applicableVariants`、`workspace`（`files` / `fixtureDir` / `setupCommands` / `pathPrepend`）、`interaction`（`single-turn` / `scripted`，默认 `maxTurns: 6`）、`stopPolicy`、`gradingPolicy` 与 `auditNotes`。
- **全局寻址与双摘要**：用例唯一键为 `suiteId::caseId`；校验时分别计算：
  - `caseExecutionDigest`：绑定 `prompt`、`workspace`（含 `fixtureDir` 与 `pathPrepend` 实际文件内容哈希）、`setupCommands`、`interaction`、`stopPolicy` 与生效默认值；
  - `gradingDigest`：绑定 `checks`（含 `expectedFile` 实际文件内容哈希）与 `gradingPolicy`。
- **8 类检查与观测边界**：
  - 7 类确定性机械检查：`file-exact`、`file-diff-scope`（支持 `unchanged: true` 测可写环境主动零写入，或 `allowedPaths`）、`file-match`、`json-assert`、`command`（声明 `runOnFrozenSnapshot: true` 可在离线重评时脱离原套件目录重放，含冻结的 `pathPrepend`）、`trigger-loaded`（单 Skill 或 `expectedLoadedSkills` 精确集合）与 `tool-trace`。
  - 1 类语义检查：`judge-rubric`（默认 `mode: "zero-tool"`，仅在 `required: true` 机械检查未短路时运行；需探索大工作区再显式声明 `mode: "readonly-agent"`）。
  - **观测、早停与确定性 `warnings[]`**：`stopPolicy`（`turn-complete` 或 `after-first-skill-load`）与 `checks` 正交。`cases validate` 与 `--dry-run` 确定性检出 `stopPolicyMayCauseUnscored`（`after-first-skill-load` 与 `expectedLoaded: false` / `expectedLoadedSkills` / `forbidCall` / `maxCalls` 等缺席或全程尾部断言同题）。这类断言须满足 `effectiveObservability === "complete"`、`streamComplete === true` 且 `!truncatedByStopPolicy`，否则记 `unscored`（`observabilityGap` 或 `truncatedByStopPolicy`），绝不靠输出文本倒推。
- **唯一 Trial 终态优先级（仅看 `required: true` 检查）**：执行异常或任一必选检查 `error` → `error`；否则任一必选 `fail` → `failed`；否则任一必选 `unscored` 或必选集为空 → `unscored`（绝不空真判 `passed`）；否则 `passed`。`error` 与 `unscored` 均不计入通过率分母；有效样本 `n < k` 时 `pass@k` / `pass^k` 记为 `null`（报告显示 `—` / `样本不足`）。

## 2. 用户预设（`aw.eval-config.v1`）与代理语法

- **统一代理参数语法**：`driver[/preset]:model[@effort]`。`driver` 限 `codex` / `pi` / `claude` / `acp`；`preset` 仅限 `agy` 或 `custom`；`model` 非空且不以 `-` 开头；`effort` 按最后一个 `@` 拆分且须匹配 `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`（解析期拒绝 `-x` 等非法值；模型 ID 本身含 `@` 时在 JSON 中使用结构化 `{ model, effort }`）。
- **只读预设白名单（`aw.eval-config.v1`）**：仅允许顶层键 `schemaVersion: "aw.eval-config.v1"`、`defaultJudge?`（引用 `judges` 具名 key 或内联配置代理）、`judges?` 与 `targets?`（含 `materializationPlatform`、`agent`、`label?`、`default?`；其中 `targets.<name>.default?: boolean` 仅作为 `config show` 与人工/Skill 选型的偏好提示，不在 CLI 自动填充 `--target`）。配置代理仅允许 `driver`、`model`、`effort?` 与 `acpPreset: "agy"`，严格禁止 `custom`、`acpCommand`、`extraArgs`、`allowUnrestrictedJudge`、`allowPartial`、`isolation` 降级、自动授权阈值及任何凭据特征键名或值（命中报 `sensitiveConfigRejected` 或 `invalidConfig`）。

## 3. 实验计划（`aw.eval-plan.v1`）、命令行覆盖与冻结

`aw.eval-plan.v1` 严格分离 **物化平台** 与 **执行驱动**，并支持计划模板复用（未知字段会直接拒收）：

- **闭合顶层字段**：必填 `schemaVersion: "aw.eval-plan.v1"`、`suite`（单文件路径或路径数组，相对计划文件解析）、正整数 `trials`、非空 `variants[]`（每项 `{ id, label?, subject }`）与非空 `targets[]`；可选 `filter`（`{ caseKeys?, splits?, tags? }`）、`cells[]`（`{ id, label?, variant, target }`，省略时取笛卡尔积）、`concurrency`（默认 `1`）、`timeoutMs`（默认 `300000`）与 `grader`（`{ defaultJudge?, allowUnrestrictedJudge? }`）。
- `variants[].subject`（判别键 `kind` 三选一）：
  - `{ kind: "none" }`（无 Skill 基线）；
  - `{ kind: "skill-dirs", dirs: string[], targetSkill? }`（直接加载裸 Skill 目录）；
  - `{ kind: "aw-plugins", plugins: { "<plugin>": { /* 非敏感覆盖或 {} */ } }, scope?, targetSkill?, ablateSkills?, runtimeMode?, workspaceRoot? }`（`plugins` 须为按插件名映射的对象而非数组；经 `aw dev eval materialize` 物化，`runtimeMode` 支持 `static` / `executable-aw-home` / `offline-export`）。
- `targets[]`：支持完整内联对象 `{ id, label?, materializationPlatform, agent, isolation? }`（`isolation` 为 `"default" | "strict"`）或预设引用 `{ ref: "<targetPresetName>", id?, label?, isolation? }`。
- `grader.defaultJudge`：支持内联 `EvalAgentRef`、具名评判预设名或 `driver[/preset]:model[@effort]`；缺省时在 `run` 准备期回落至 `config.defaultJudge`。
- **CLI 覆盖规则（`aw-skill-eval run`）**：
  - `--suite <file>`（可重复）：覆盖 `plan.suite`，相对路径按调用者 `cwd` 解析；
  - `--target <name>`（可重复，**严格仅接受用户预设名**）：查 `config.targets[name]` 并带出平台与代理（未命中报 `unknownPreset`；若计划已显式声明 `cells[]` 同时传入 `--target` 则以 `invalidArguments` 拒绝，避免静默丢弃手写映射）；
  - `--judge <spec-or-preset>`：含 `:` 走代理语法解析，不含 `:` 按具名键查 `config.judges[name]`（未命中报 `unknownPreset`）。
- **准备期展开与冻结**：`run` 先完成全部 `--target` / `ref` / `--judge` / `config.defaultJudge` 展开与 `acpPreset` 归一化，再执行敏感插件配置校验与 `cells` 计算，最终将展开终值写入 `<runDir>/plan.snapshot.json`。`--dry-run --json` 返回全部机器告警 `warnings[]`（含 `severity: "warn" | "blocking"`）与 `blockingReasons[]`，隔离与评判风险处置见 `references/execution-and-safety.md`。

## 4. 离线重评（`regrade`）对齐与零隐式读取

`<runDir>` 已冻结 `plan.snapshot.json`、`suites.snapshot.json`、`expected-files/`、`case-workspaces/`、`case-path-fixtures/` 与 `subjects/`；每次 Trial 冻结于 `trials/<caseDir>/<cellId>/attempt-<n>/` 且永不改写。每次评判独占落盘至 `grades/<gradeId>/`（`grade.json` + `summary.json`）。

- **零隐式配置读取不变量**：`aw-skill-eval regrade <runDir>` **严禁隐式读取本机当前 `config.defaultJudge`**。评判优先级固定为：显式 `--judge`（含 `:` 走解析，不含 `:` 时显式查 `config.judges[name]`）> `check.judge` > 冻结 `plan.snapshot.json` 中的 `grader.defaultJudge`；均缺失时直接报 `judgeMissing`，确保同一 `<runDir>` 永不因本机用户配置变化而漂移。
- 省略 `--suite` 时完全自包含地基于冻结快照重评；传入 `--suite` 更新判据时，严格按 `suiteId::caseId` 对齐：
  1. `caseExecutionDigest` 变动 → 默认报 `caseExecutionModified` 拒评；仅显式传 `--allow-partial` 时跳过该题记 `unscored`。
  2. 新增用例（无冻结 Trial）→ 绝不伪造运行，记 `unscored`（`missingFrozenTrial`）。
  3. 删除用例 → 从新评分集剔除；`applicableVariants` 变更仅重评交集。
  4. `runOnFrozenSnapshot: false` 的活命令检查若判据变动 → 记 `unscored`（`liveCheckModifiedCannotReplay`）；未变动则复用原机械结果。
