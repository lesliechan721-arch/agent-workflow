# 套件、预设、分档、计划、多轮、离线重评与盲评契约

校验或排错 `aw.eval-suite.v1` 套件（含 `scripted` 条件分支与 `simulated-user`）、`aw.eval-config.v1` 用户预设与写预设命令、4 档确定性分档、`aw.eval-plan.v1` 运行计划、多平台物化、`regrade` 对齐或 `compare` 单/跨运行盲评规则时读取。字段真值以同版 `aw dev eval`（无 AW 独立环境为 `aw-skill-eval`）与 `aw dev eval materialize` 为准，不在文本或临时脚本中手写校验器或摘要算法。

## 1. 套件标准（`aw.eval-suite.v1`）与机器告警

唯一权威校验入口为 `aw dev eval cases validate <suite.json...> --json`，返回 `{ cases, warnings }`：

- **最小合法结构**：
  - 根对象含 `schemaVersion: "aw.eval-suite.v1"`、`suite: { id, title?, targetSkill?, targetTier?, defaults? }` 与非空 `cases[]`（`suite.id` 与 `case.id` 均禁止含 `:`）；
  - 每条用例最少需 `id`、`prompt` 与至少含 1 条 `required: true` 检查的 `checks[]`；
  - 按需补充 `title`、`split`（`train` / `validation` / `regression` / `capability` / `sanity`）、`tags`、`applicableVariants`、`workspace`（`files` / `fixtureDir` / `setupCommands` / `pathPrepend` / `git`）、`interaction`（`single-turn` / `scripted` / `simulated-user`，默认 `maxTurns: 6`）、`stopPolicy`、`gradingPolicy` 与 `auditNotes`。
- 需要显式调用时，将单个便携名写入 `explicitSkill`（`/^[a-z0-9][a-z0-9-]*$/`），`prompt` 只写任务。对应 Skill 已物化时首轮自动加上 Codex `$name`、Pi `/skill:name` 或 Claude `/name`，已有前缀不重复。未物化、被消融和 ACP 目标沿用原输入。预演 `explicitSkills` 只说明调用意图，`trigger-loaded` 看真实加载证据，含经工作区路径与正文核验的 Pi 和 Codex 原生展开。
- **可选 `workspace.git`**：`{ defaultBranch?, commits, staged?, unstaged? }`，默认分支 `main`。`commits` 为非空 `{ message, files?, delete? }[]`，消息非空。冻结静态文件与 setup 结果作为首提交基底，每次先删除 `delete` 列出的文件，再写 `files`。最后暂存 `staged`，再写 `unstaged`。三个文件映射均以安全相对路径为键、文本为值，禁止 `.git`、宿主保留目录、链接与路径穿越。建仓只在临时沙箱执行，预演不计外部副作用。
- **多轮交互模式（`interaction`）**：
  - `scripted`（`replies[]`）：每步支持三种写法——纯字符串、单条件 `{ matchPattern?, reply }` 或条件分支 `{ branches: [{ matchPattern, reply }, ...], defaultReply? }`（`branches` 非空、每项 `matchPattern` 为合法非空正则且 `reply` 非空；同一步禁止同时声明 `branches` 与 `reply`/`matchPattern`）。每轮助手以 `completed` 结束且未达 `maxTurns` 时按序首命中发送其 `reply`，全未命中发 `defaultReply` 或正常结束；`trajectory.jsonl` 的 `user_turn` 记 `source: "scripted"` 与 `branchIndex`（命中下标或 `"default"`）。
  - `simulated-user`：`{ mode: "simulated-user", persona, goal, stopCondition, maxTurns? }`，三项文本必填非空，`maxTurns` 按 `case ?? suite.defaults ?? 6` 解析且须为 `2..20` 正整数；仅在助手当轮以 `completed` 结束且当前轮次 `< maxTurns` 时由受控模拟用户返回结构化 `{ action: "reply" | "stop", reply?, reason }`（返 `"stop"` 记 `user_simulator_stop` 正常收尾，回复记 `user_turn` 与脱敏 `simulatorReason`）。`branches`、`defaultReply` 与 `simulated-user` 字段均计入 `caseExecutionDigest`。
- **可选目标档位（`suite.targetTier`）**：取值为 `"fast"` / `"standard"` / `"strong"` / `"frontier"`；**不参与 `caseExecutionDigest` 或 `gradingDigest` 计算**，为既有套件补标档位不会破坏已有 `<runDir>` 的离线重评对齐。
- **全局寻址与双摘要**：用例唯一键为 `suiteId::caseId`；校验时分别计算：
  - `caseExecutionDigest`：绑定 `prompt`、`explicitSkill`、`workspace`（含 `fixtureDir` 与 `pathPrepend` 实际文件内容哈希）、`setupCommands`、`interaction`、`stopPolicy` 与生效默认值；
  - `gradingDigest`：绑定 `checks`（含 `expectedFile` 实际文件内容哈希）与 `gradingPolicy`。
- **9 类检查与观测边界**：
  - 8 类确定性机械检查：`git-state`、`file-exact`、`file-diff-scope`（支持 `unchanged: true` 测可写环境主动零写入，或 `allowedPaths`）、`file-match`、`json-assert`、`command`（声明 `runOnFrozenSnapshot: true` 可在离线重评时脱离原套件目录重放，含冻结的 `pathPrepend`）、`trigger-loaded`（单 Skill 或 `expectedLoadedSkills` 精确集合）与 `tool-trace`。
  - `git-state` 须同时声明 `workspace.git`，并至少指定 `headUnchanged`、`branch`、`clean`、非空 `preservePaths` 或正整数 `maxWorktrees` 之一。受保护文件逐项比较存在性、工作树内容摘要、暂存区对象与模式、两位状态码。重评读取冻结 `git-state.json` 的前后快照，证据缺失、快照畸形、比较提交时 SHA 为空或新增未采集路径记 `unscored`（`missingGitStateEvidence`）。冻结命令仅恢复初始 Git 仓与终态文件差异，终态 Git 断言用 `git-state` 或活命令。
  - 1 类语义检查：`judge-rubric`（默认 `mode: "zero-tool"`，仅在 `required: true` 机械检查未短路时运行；需探索大工作区再显式声明 `mode: "readonly-agent"`）。
  - **观测、早停与确定性 `warnings[]`**：`stopPolicy`（`turn-complete` 或 `after-first-skill-load`）与 `checks` 正交。`cases validate` 与 `--dry-run` 确定性检出 `stopPolicyMayCauseUnscored`（`after-first-skill-load` 与 `expectedLoaded: false` / `expectedLoadedSkills` / `forbidCall` / `maxCalls` 等缺席或全程尾部断言同题）。这类断言须满足 `effectiveObservability === "complete"`、`streamComplete === true` 且 `!truncatedByStopPolicy`，否则记 `unscored`（`observabilityGap` 或 `truncatedByStopPolicy`），绝不靠输出文本倒推。
- **唯一 Trial 终态优先级（仅看 `required: true` 检查）**：执行异常或任一必选检查 `error` → `error`；否则任一必选 `fail` → `failed`；否则任一必选 `unscored` 或必选集为空 → `unscored`（绝不空真判 `passed`）；否则 `passed`。分母按第 3 节的计划口径解释。

## 2. 用户预设（`aw.eval-config.v1`）、写预设命令与代理语法

- **统一代理参数语法**：`driver[/preset]:model[@effort]`。`driver` 限 `codex` / `pi` / `claude` / `acp`；`preset` 限 `agy` / `opencode` / `copilot` / `custom`（裸 `acp` 等价 `acp/agy`）；`model` 非空且不以 `-` 开头；`effort` 按最后一个 `@` 拆分且须匹配 `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`（解析期拒绝 `-x` 等非法值；模型 ID 本身含 `@` 时在 JSON 中使用结构化 `{ model, effort }`）。
- **预设白名单与分档字段（`aw.eval-config.v1`）**：仅允许顶层键 `schemaVersion: "aw.eval-config.v1"`、`defaultJudge?`（引用 `judges` 具名 key 或内联配置代理）、`judges?`、`pricingOverrides?`（按模型覆写每百万 Token 的美元单价）与 `targets?`（含 `materializationPlatform`、`agent`、`label?`、`default?`、`tiers?`）。
  - `materializationPlatform` / `--platform`（封闭 8 平台枚举）：`codex` / `claude` / `antigravity` / `opencode` / `pi` / `copilot` / `grok` / `generic`（其中 `acp/agy` 代理通常对应 `antigravity` 或 `generic`）。
  - `targets.<name>.tiers?`：可选非空无重复分档数组（元素取自 `"fast"` / `"standard"` / `"strong"` / `"frontier"`）；**`judges` 严禁增加 `tiers`**，评判器与被测档位彻底解耦。
  - `targets.<name>.default?`：单档展开时，若该档命中预设中存在 `default: true`，则仅展开全部 `default: true` 项；否则展开该档全部命中项（保持配置顺序）。跨档允许并存 `default: true`。
  - 配置代理仅允许 `driver`、`model`、`effort?` 与 `acpPreset`（限 `"agy"` / `"opencode"` / `"copilot"`），严格禁止 `custom`、`acpCommand`、`extraArgs`、`allowUnrestrictedJudge`、`allowPartial`、`isolation` 降级、自动授权阈值及任何凭据特征键名或值（命中报 `sensitiveConfigRejected` 或 `invalidConfig`）。
- **受控写预设命令（仅用户明确要求保存、修改或删除预设时调用）**：`run` / `regrade` / `compare` / `report` / `cases` / `drivers` / `doctor` 对用户配置文件严格只读；仅下列原子写命令允许修改配置文件：

```bash
aw dev eval config set-target <name> --platform <platform> --agent <spec> [--tier <tier>...] [--label <text>] [--default] [--no-default] [--config <file>] [--json]
aw dev eval config set-judge <name> --agent <spec> [--label <text>] [--default] [--config <file>] [--json]
aw dev eval config set-default-judge <preset-or-spec> [--config <file>] [--json]
aw dev eval config unset target <name> [--config <file>] [--json]
aw dev eval config unset judge <name> [--config <file>] [--json]
aw dev eval config unset default-judge [--config <file>] [--json]
```

  - **整条覆盖写入与多档位传参**：`config set-target` 与 `config set-judge` 为**整条重建覆写**（省略 `--tier`/`--label`/`--default` 会清除原字段），修改已有预设前先运行 `aw dev eval config show --json` 读取现有字段并完整带回需保留项；多档位须重复传 `--tier <t1> --tier <t2>`（空格或逗号分隔会报错）；`--platform` 须取上方 8 个封闭平台值之一。
  - **路径与参数硬拒（退出 `2`）**：`--config <file>` 须为不含 `..` 且无符号链接的绝对路径；传 `--no-config`、`--default` 与 `--no-default` 并用、或无可用绝对路径根时直接报 `invalidArguments`（绝不回落当前目录）；删除不存在的键报 `unknownPreset`。
  - **损坏保护与共存默认提醒（退出 `3`）**：已有配置文件非普通文件、含符号链接、JSON 损坏、schema 非法或含敏感内容时严格 fail-closed 报错，**绝不覆盖原文件**；删除被 `defaultJudge` 引用的评判预设报 `invalidConfig`；同档已存在其他 `default: true` 目标时，`config set-target --default` 在回执告警中提示共存默认清单。

## 3. 实验计划（`aw.eval-plan.v1`）、5 级确定性分档展开与冻结

### 登记实验卡

按 `SKILL.md` 第 3 节获准后，由主会话或用户在专属实验根目录登记 `EXPERIMENT.md`，与各批输出目录分开，供人和续接会话查阅，不塞进计划 JSON。

仅当 `--out` 父目录是仓外或 Git 已忽略的专属实验目录时才就地写卡。若该父目录位于被测工作树未忽略的路径或是共享根目录（如 `/tmp`、`$HOME` 顶层），另选仓外或已忽略的专属实验目录。不得改动被测 Git 跟踪文件或写脏工作树。

- 一句话说明假设。附白话名称与内部 ID 对照表，覆盖变体、目标和批次。有上游评审或工作流轮次时，与评测批次区分登记。
- 引用规格或计划路径，摘录预注册门槛、主口径和基线。没有约定门槛就明记缺失，不能看完结果再补作预注册。
- 每批一行运行条件表，列计划与套件路径、筛选、变体、各角色模型与档位、脱敏端点、重复次数、并发和超时。按预演核对生效条件，登记对应运行、评分与盲评输出目录，收尾核对实际路径。
- 运行过的计划冻结。条件变化另存计划，在卡上新增批次与目录指针，保留原记录。续接先读卡，盲评未揭晓时隔离含来源的卡片与目录信息。

### 主口径与逐题对照

按 `plan.metrics.primary`（`itt` 或 `valid`）核对评分摘要、各组合与逐题的 `primaryMetric`。计划缺省主口径为全样本通过率（`itt`）。主口径先报，另两项并列。直接取报告值，分母为零的 `null` 报样本不足，历史记录缺字段标未采集。

| 报告字段 | 含义 |
| --- | --- |
| `ittPassRate` | 全样本通过率，`passed / plannedCount`。当前评分集的全部计划项都在分母内，含出错、超时和未评分 |
| `completionRate` | 评分完成率，`completedCount / plannedCount`。完成数为通过与失败之和 |
| `validPassRate` | 有效通过率，`passed / completedCount`。此通过率排除出错和未评分，便于排障 |

有效样本 `n < k` 时 `pass@k` 与 `pass^k` 为 `null`。至少两个变体时，按相同目标和用例核对 `baselineIttDelta`（当前 ITT 减基线 ITT，缺可比值为 `null`）。基线取 `plan.metrics.baselineVariant`，缺省取首变体。仅两侧各计划至少 3 次且下降至少 2/3 时 `dropGeTwoThirds` 为真。

### 计划与目标展开

`aw.eval-plan.v1` 严格分离 **物化平台** 与 **执行驱动**，并支持计划模板复用（未知字段会直接拒收）：

- **闭合顶层字段**：
  - 必填：`schemaVersion: "aw.eval-plan.v1"`、`suite`（单路径或路径数组，相对计划文件解析）、正整数 `trials` 与非空 `variants[]`（每项 `{ id, label?, subject }`）；
  - 目标来源：可选 `targets[]`、可选 `targetTier`（`"fast"` / `"standard"` / `"strong"` / `"frontier"`），或由 CLI `--target` / `--tier` 与活跃套件 `suite.targetTier` 提供；
  - 可选 `metrics`（上文的 `primary` 与 `baselineVariant`）与 `failFastConsecutiveErrors`（连续同类执行错误快停阈值，非负整数，默认 5，0 关闭）。
  - 其余可选字段：`filter`（`{ caseKeys?, splits?, tags? }`）、`cells[]`（`{ id, label?, variant, target }`，省略时取笛卡尔积）、`concurrency`（默认 `1`）、`timeoutMs`（默认 `300000`）、`userSimulator?`（内联 `EvalAgentRef`、具名评判预设名或 `driver[/preset]:model[@effort]`）与 `grader`（`{ defaultJudge?, allowUnrestrictedJudge? }`）。
- **死配置与冲突硬拒（`invalidArguments`，退出 `2`）**：
  - 同份 `plan.json` 同时声明 `targets` 与 `targetTier` → 拒绝；
  - 同份 `plan.json` 声明了显式 `cells[]` 时，同时声明 `targetTier`、省略 `targets`、或 CLI 传入 `--target` / `--tier` → 一律拒绝；
  - CLI 同时传入 `--target` 与 `--tier` → 拒绝。
- `variants[].subject`（判别键 `kind` 三选一）：
  - `{ kind: "none" }`（无 Skill 基线）；
  - `{ kind: "skill-dirs", dirs: string[], targetSkill? }`（直接加载裸 Skill 目录）；
  - `{ kind: "aw-plugins", plugins: { "<plugin>": { /* 非敏感覆盖或 {} */ } }, scope?, targetSkill?, ablateSkills?, runtimeMode?, workspaceRoot? }`（非 `offline-export` 模式下生效的常驻指令由模板根 `.aw-instructions.md` 单独传入被测 Codex 或 Pi 会话，不复制进工作树。`plugins` 须为按插件名映射的对象而非数组；经 `aw dev eval materialize` 物化，`runtimeMode` 支持 `static` / `executable-aw-home` / `offline-export`）。
  - `ablateSkills` 或 `--ablate-skill` 只移除指定 Skill，保留插件级 `extensions.instructions`。要连同常驻规则消融单 Skill 插件，从 `plugins` 移除该插件并核对依赖闭包。
  - Codex 权限投影单独保存在模板根 `.aw-codex-rules/` 并计入物化摘要。仅被测可写 Codex 会话加载到临时 `$CODEX_HOME/rules/`，匹配允许前缀的命令可能在沙箱外执行。无规则或 `offline-export` 不生成该目录，评判、盲评、模拟用户与只读会话均不注入。
- `targets[]`：支持完整内联对象 `{ id, label?, materializationPlatform, agent, isolation? }`（`isolation` 为 `"default" | "strict"`）或预设引用 `{ ref: "<targetPresetName>", id?, label?, isolation? }`。
- `grader.defaultJudge`：支持内联 `EvalAgentRef`、具名评判预设名或 `driver[/preset]:model[@effort]`；缺省时在 `run` 准备期回落至 `config.defaultJudge`。
- **准备期 5 级确定性目标展开优先级（零运行期动态选型、零自动借档回退）**：先加载 `plan.suite`（含 `--suite` 覆盖）并按 `plan.filter` 筛选活跃用例与活跃套件，再按下列顺序确定唯一目标来源：
  1. CLI `--target <name>...`（`cli-target`，严格仅接受用户预设名，未命中报 `unknownPreset`）；
  2. CLI `--tier <tier>`（`cli-tier`）；
  3. 计划 `plan.targets`（`plan-targets`）；
  4. 计划 `plan.targetTier`（`plan-tier`）；
  5. 活跃套件的 `suite.targetTier`（`suite-tier`：0 个报 `missingTargets` 退出 `2`；2 种及以上不同档位报 `tierConflict` 退出 `2`；恰好 1 种则按该档展开）。
  - **单档展开规则**：从 `config.targets` 筛选 `tiers` 包含目标档位的预设——0 命中直接报 `unknownTierTarget`（退出 `2`，零借档回退）；命中中存在 `default: true` 则仅取全部 `default: true` 项，否则展开全部命中项。
- **非阻断档位错配提醒（`targetTierMismatch`，`severity: "warn"`）**：仅按实际生效的目标与解析来源对照各活跃套件的 `suite.targetTier`（经分档展开且最终档位不符，或经预设引用且该预设声明了 `tiers` 但不含该档时发出提醒），不阻断运行并在 `humanSummary` 中醒目提示。
- **模拟用户配置（`userSimulator` / `--user-simulator`）**：复用现有 `config.judges` 安全预设池，不单独维护第三套配置表；解析优先级为 `--user-simulator <spec-or-preset>` > `plan.userSimulator`（含 `:` 按代理语法解析，不含 `:` 查 `config.judges[name]`，未命中报 `unknownPreset`）。活跃用例含 `simulated-user` 但未解析出模拟器时，`--dry-run` 发阻塞告警 `missingUserSimulator`、`run` 退出 `2`。展开终值冻结于 `plan.snapshot.json`，脱敏身份落盘于 `trial-meta.json` 与 `summary.json`，费用单独分账为 `usage.userSimulator`（`regrade` 直接复用历史用量且新增 0 次模拟调用）。安全准入与强制确认见 执行与安全（`references/execution-and-safety.md`）。
- **准备期解析与冻结**：`--judge <spec-or-preset>` 含 `:` 时按代理语法解析、不含 `:` 时查 `config.judges[name]`；展开后的目标终值 `targets[]`、`targetResolutionSource`、`resolvedTargetTier?`、生效 `userSimulator?` 与生效评判配置一次性冻结写入 `<runDir>/plan.snapshot.json`。

## 4. 离线重评（`regrade`）对齐与零隐式读取

`<runDir>` 已冻结 `plan.snapshot.json`、`suites.snapshot.json`、`expected-files/`、`case-workspaces/`、`case-path-fixtures/` 与 `subjects/`；每次 Trial 冻结于 `trials/<caseDir>/<cellId>/attempt-<n>/` 。重评只读这些产物，每个新评分版本独占落盘至 `grades/<gradeId>/`（`grade.json` + `summary.json`）。

- 若 `trials.json` 已登记但缺 `trial-meta.json`，预演阻断，正式重评报 `incompleteFrozenRun`（退出 1）。可按原条件续跑补齐，或经明确授权对 `regrade <run-dir> --allow-partial` 重新预演后只评已有项。缺项记 `unscored`（`missingFrozenTrial`），保留在 ITT 分母。
- **零隐式配置读取不变量**：`aw dev eval regrade <runDir>` **严禁隐式读取本机当前 `config.defaultJudge`**。评判优先级固定为：显式 `--judge`（含 `:` 走解析，不含 `:` 时显式查 `config.judges[name]`）> `check.judge` > 冻结 `plan.snapshot.json` 中的 `grader.defaultJudge`；均缺失时直接报 `judgeMissing`，确保同一 `<runDir>` 永不因本机用户配置变化而漂移。
- 省略 `--suite` 时完全自包含地基于冻结快照重评；传入 `--suite` 更新判据时，严格按 `suiteId::caseId` 对齐：
  1. `caseExecutionDigest` 变动 → 默认报 `caseExecutionModified` 拒评；仅显式传 `--allow-partial` 时跳过该题记 `unscored`。
  2. 新增用例（无冻结 Trial）→ 绝不伪造运行，记 `unscored`（`missingFrozenTrial`）。
  3. 删除用例 → 从新评分集剔除；`applicableVariants` 变更仅重评交集。
  4. `runOnFrozenSnapshot: false` 的活命令检查若判据变动 → 记 `unscored`（`liveCheckModifiedCannotReplay`）；未变动则复用原机械结果。

## 5. 离线匿名双盲对比（`compare`）与纯盲导出

`aw dev eval compare` 对冻结 `<runDir>` 执行零被测重跑的双盲成对评判，支持两种互斥形态（非法混用参数退出 `2`）：

- **单 `<runDir>` 模式**（`--cells <cellA,cellB>`、`--compare-id <id>`）：`<runDir>` 恰含 2 个 cell 时可省略 `--cells`，否则须显式指定；禁止传 `--cell-a` / `--cell-b` / `--out`；产物独占写入 `<runDir>/comparisons/<compareId>/`（默认 `c1`，已有目录绝不覆写）。
- **跨两个 `<runDir>` 模式**（`--cell-a <id>`、`--cell-b <id>`、`--out <new-dir>`）：某侧恰含 1 个 cell 时可省略对应选项，多 cell 时须显式指定；首次正式执行必传全新且位于两源 `<runDir>` 之外的安全目录 `--out <new-dir>`，严禁修改源目录；禁止传 `--cells` / `--compare-id`。
- 限定盲评预算时，预演和正式命令使用相同的 `--case <suiteId::caseId>`、`--tag <tag>`、`--split <split>`。每项可重复或逗号分隔，值不能为空，同项取并集、不同项取交集。在两侧已选用例中过滤后配对。使用前先核对套件实际标签定义（例如已按可比性标注的套件可用 `--tag compare-eligible` 筛出单轮有产物子集、按 `--tag principle-sensitive` 单独对比原则敏感子集）。空结果会以 `emptyMatrix` 阻断。
- **冻结对齐与可比性告警**：逐对核验冻结 Trial 身份摘要与无符号链接路径，按 `caseKey` 与同 `attempt` 的 `completed` 试验配对；同题 `caseExecutionDigest` 变更默认拒评 `caseExecutionModified`（`--allow-partial` 跳过并记入 `skippedCases`）；单侧缺失用例取交集并发 `compareUnmatchedCases`；交集含 `simulated-user` 且两侧模拟用户身份不同并发 `compareSimulatorMismatch`；有效可配对总数为 0 时报 `emptyMatrix`。
- **匿名取证、双序去偏与评判器边界**：每对独立随机映射到匿名 `sideA`/`sideB`，并强制跑正反双序（`AB` + `BA`），两序胜者矛盾自动折叠为 `tie` 并标记 `positionBiasDetected: true`。默认仅发送原始 `prompt`、可选 `--criteria <text-or-file>`、匿名 `final-output.md` 与 `workspace-diff.patch`（剥离全部结构来源元数据且默认排除 `trajectory.jsonl`；仅显式传 `--include-trajectory` 时附脱敏动作序列并报 `compareTrajectoryLeakRisk` 取消免确认）。离线评判器优先级为 `--judge` > 冻结一致的 `plan.snapshot.json` `grader.defaultJudge`（**严禁隐式读取 `config.defaultJudge`**；非受限评判不继承规则见 执行与安全（`references/execution-and-safety.md`））。
- **物理分盘与纯盲导出（`--no-reveal`）**：输出目录原子发布 3 份文件——`comparison.json`（`aw.eval-compare.v1`，零来源键）、`reveal-map.json`（`aw.eval-compare-reveal.v1`，跨运行同名目录自动上溯父目录生成唯一 `runLabel`）与 `summary.json`（仅报匿名汇总 `totalPairs`/`validPairs`/`decisivePairs`/`ties`/`positionBiasCount`/`errorPairs`/`skippedPairs` 与匿名告警，**不含误导性 `sideAWins`/`sideBWins`**）。未获明确揭晓要求时，查盲评报告必带 `--no-reveal`，返回的 JSON 只含 `mode`、`blindOnly`、`compareTitle`、`summary`、`comparisons`。单运行可用 `--compare <id>` 选定对比，省略时按 ID 降序寻找首个有效对比。跨运行直接传对比目录。省略 `--no-reveal` 时，指定 `--compare` 或直接查询跨运行目录都会读取来源映射。

**揭晓后按维度查看差异**。用户明确要求揭晓后，按真实来源汇总。维度可选 `suite`、`tag`、`explicitSkill`，逗号分隔或重复传参。与 `--no-reveal` 同传会报 `invalidArguments`（退出 2）。

```bash
aw dev eval report <run-dir> --compare <id> --breakdown <dims> --json
aw dev eval report <cmp-dir> --breakdown <dims> --json
```

逐组报双方胜场、平局与出错。净胜率（`netWinRate`）为来源 B 比 A 多赢的场次占有效对的比例，含平局、排除错误。精确双侧符号检验（`signTestPValue`）只计分出胜负的对局。缺相应样本时报告值为 `null`。
