# 套件、预设、分档、计划与跑前选型契约

校验或排错 `aw.eval-suite.v1` 套件（含 `scripted` 条件分支与 `simulated-user`）、`aw.eval-config.v1` 用户预设与写预设命令、4 档确定性分档、`aw.eval-plan.v1` 运行计划、无盘草案预演、双目标跑前选型与可选实验卡时读取。统计口径、离线重评、2×2 复核与匿名盲评见 `references/analysis-and-comparison.md`。字段真值以同版 `aw dev eval`（无 AW 独立环境为 `aw-skill-eval`）与 `aw dev eval materialize` 为准，不在文本或临时脚本中手写校验器或摘要算法。

## 1. 套件标准（`aw.eval-suite.v1`）与机器告警

唯一权威校验入口为 `aw dev eval cases validate <suite.json...> --json`，返回 `{ cases, warnings }`：

- **最小合法结构**：
  - 根对象含 `schemaVersion: "aw.eval-suite.v1"`、`suite: { id, title?, targetSkill?, targetTier?, defaults? }` 与非空 `cases[]`（`suite.id` 与 `case.id` 均禁止含 `:`）；
  - 每题必填 `id`、`prompt` 和 `checks[]`。每项检查必填题内唯一的 `id`、判别键 `kind` 和该类型要求的字段。`required` 默认为 `true`，每题至少保留 1 条 `required: true` 检查。
  - 按需补充 `title`、`split`（`train` / `validation` / `regression` / `capability` / `sanity`）、`tags`、`applicableVariants`、`workspace`（`files` / `fixtureDir` / `setupCommands` / `pathPrepend` / `git`）、`interaction`（`single-turn` / `scripted` / `simulated-user`，默认 `maxTurns: 6`）、`stopPolicy`、`gradingPolicy` 与 `auditNotes`。
- **显式调用（`explicitSkill`）与指令注入**：需要显式调用时，将单个便携名写入 `explicitSkill`（`/^[a-z0-9][a-z0-9-]*$/`），`prompt` 只写任务。对应 Skill 已物化且驱动具备 `explicitSkillInjection: "native-prefix"` 时，首轮自动加上 Codex `$name`、Pi `/skill:name`、Claude `/name` 或 `acp/agy` `/name`（与正文空格分隔、已有前缀不重复）；`acp/opencode`、`acp/copilot`、`acp/custom` 不支持原生显式前缀，预演会以 `explicitSkillUnsupported` 阻断。`trigger-loaded` 看真实加载证据，含经工作区路径与正文核验的 Pi/Codex 原生展开与 `acp/agy` 运行期加载。
- **可选字段 `workspace.git`** 的结构为 `{ defaultBranch?, commits, staged?, unstaged?, setupCommands? }`，默认分支为 `main`。`commits` 为非空 `{ message, files?, delete? }[]`，消息非空。冻结静态文件与 `workspace.setupCommands` 的结果作为首提交基底，每次先删除 `delete` 列出的文件，再写 `files`，最后暂存 `staged`、再写 `unstaged`。三个文件映射均以安全相对路径为键、文本为值，禁止 `.git`、宿主保留目录、链接与路径穿越。
  - 需要分支、本地 bare remote 或 Git 钩子时，用 `workspace.git.setupCommands` 提供逐条执行的非空命令字符串数组。每次在临时工作树建仓后、注入插件和采集初态前执行，绕开 `pathPrepend`，受用例超时和取消信号约束。命令应可重复执行并只写沙箱内路径。
  - 仅本地建仓不计外部副作用。初评与重评时，`file-exact`、`file-match`、`json-assert` 或 `judge-rubric` 共用一次 Git 工作区恢复，每条 `runOnFrozenSnapshot: true` 的命令再独立恢复，每次都会重跑 Git 准备命令。其余检查（如 `git-state`、`file-diff-scope`、`trigger-loaded`、`tool-trace` 及复用活命令结果）直接读冻结产物、不重跑。核对预演 `sideEffects.setupCommands` 每题的完整清单，新运行合并列出两阶段命令，续跑和重评只列会重跑的 Git 准备命令。
- **可选单题超时**按 `case.timeoutMs` > `suite.defaults.timeoutMs` > `plan.timeoutMs` > `300000` 取值，各层均限 `1..2_147_483_647` 整数毫秒。每次 Trial 的对话、压缩、模拟用户和实时命令检查共享总时限，每项 `judge-rubric` 评判单独复用该时长。
- **多轮交互模式（`interaction`）**：
  - `scripted` 的非空 `replies[]` 可编排回复和显式压缩。回复写非空字符串、`{ matchPattern?, reply }` 或 `{ branches: [{ matchPattern, reply }, ...], defaultReply? }`。分支数组非空，与同一步的 `reply` / `matchPattern` 互斥。正则须合法且非空，回复须非空。助手以 `completed` 结束且未达 `maxTurns` 时，按序发送首个命中分支的回复，未命中则发 `defaultReply` 或结束。`trajectory.jsonl` 的 `user_turn` 记 `source: "scripted"`，分支回复另记 `branchIndex`（命中下标或 `"default"`）。
  - 仅 `scripted` 可插入独立步骤 `{ action: "compact" }`，须用默认的 `turn-complete` 停止策略。禁止连续压缩或以压缩结尾，紧接的一步必须是非空字符串、无条件 `{ reply }` 或带 `defaultReply` 的分支。压缩不占对话轮，`maxTurns` 须覆盖首轮至最后一次压缩后的回复。未执行压缩、无法确认完成或缺少后续对话均判 Trial 出错。
  - `simulated-user`：`{ mode: "simulated-user", persona, goal, stopCondition, maxTurns? }`，三项文本必填非空，`maxTurns` 按 `case ?? suite.defaults ?? 6` 解析且须为 `2..20` 正整数；仅在助手当轮以 `completed` 结束且当前轮次 `< maxTurns` 时由受控模拟用户返回结构化 `{ action: "reply" | "stop", reply?, reason }`（返 `"stop"` 记 `user_simulator_stop` 正常收尾，回复记 `user_turn` 与脱敏 `simulatorReason`）。`branches`、`defaultReply` 与 `simulated-user` 字段均计入 `caseExecutionDigest`。
- **可选目标档位（`suite.targetTier`）**：取值为 `"fast"` / `"standard"` / `"strong"` / `"frontier"`；**不参与 `caseExecutionDigest` 或 `gradingDigest` 计算**，为既有套件补标档位不会破坏已有 `<runDir>` 的离线重评对齐。
- **全局寻址与双摘要**：用例唯一键为 `suiteId::caseId`；校验时分别计算 `caseExecutionDigest`（绑定 `prompt`、`explicitSkill`、`workspace` 含 `fixtureDir`/`pathPrepend`/`git`、`setupCommands`、`interaction`、`stopPolicy`、`timeoutMs` 与生效默认值）与 `gradingDigest`（绑定 `checks` 含 `expectedFile` 实际内容哈希与 `gradingPolicy`）。
- **9 类检查与确定性告警**：
  - 8 类机械检查：`git-state`、`file-exact`、`file-diff-scope`（支持 `unchanged: true` 测可写环境主动零写入，或 `allowedPaths`）、`file-match`、`json-assert`、`command`（声明 `runOnFrozenSnapshot: true` 可离线重放）、`trigger-loaded`（单 Skill 或 `expectedLoadedSkills`）与 `tool-trace`。
  - `git-state` 须同时声明 `workspace.git` 并至少指定 `headUnchanged`、`branch`、`clean`、非空 `preservePaths` 或正整数 `maxWorktrees` 之一；离线重评读冻结 `git-state.json`，缺证或畸形记 `unscored`（`missingGitStateEvidence`）。
  - 1 类语义检查：`judge-rubric`（默认 `mode: "zero-tool"`，仅在 `required: true` 机械检查未短路时运行；大工作区探索再显式声明 `mode: "readonly-agent"`）。
  - **静态告警**：`cases validate` 与 `--dry-run` 确定性检出 `stopPolicyMayCauseUnscored`（`after-first-skill-load` 与缺席/全程尾部断言同题）与 `broadCommandBanMayBlockReadOnlyShell`（用例 `prompt` 含笼统“不要运行任何命令”禁令且未限定为写入/构建/发布/业务/测试命令，可能阻断依赖只读 shell 读文件的 CLI 宿主）。
- **唯一 Trial 终态优先级（仅看 `required: true` 检查）**：执行异常或任一必选检查 `error` → `error`；否则任一必选 `fail` → `failed`；否则任一必选 `unscored` 或必选集为空 → `unscored`（绝不空真判 `passed`）；否则 `passed`。

## 2. 用户预设（`aw.eval-config.v1`）、写预设命令与代理语法

- **命令行代理简写**为 `driver[/preset]:model[@effort]`。`driver` 限 `codex` / `pi` / `claude` / `acp`，仅 `acp` 可选 `agy`（默认）/ `opencode` / `copilot` / `custom`。`model` 非空，不含空白或控制字符且不以 `-` 开头。`effort` 按最后一个 `@` 拆分且须匹配 `/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/`。模型 ID 本身含 `@` 时，在 JSON 代理对象中分开填 `model` 与 `effort`。
- **预设白名单与分档字段（`aw.eval-config.v1`）**：仅允许顶层键 `schemaVersion: "aw.eval-config.v1"`、`defaultJudge?`（引用 `judges` 具名 key 或内联配置代理）、`judges?`、`pricingOverrides?`（按模型覆写每百万 Token 美元单价）与 `targets?`（含 `materializationPlatform`、`agent`、`label?`、`default?`、`tiers?`）。
  - `materializationPlatform` / `--platform`（封闭 8 平台枚举）：`codex` / `claude` / `antigravity` / `opencode` / `pi` / `copilot` / `grok` / `generic`（`acp/agy` 通常对应 `antigravity` 或 `generic`）。
  - `targets.<name>.tiers?`：可选非空无重复分档数组（`"fast"` / `"standard"` / `"strong"` / `"frontier"`）；**`judges` 严禁增加 `tiers`**，评判器与被测档位彻底解耦。
  - `targets.<name>.default?`：单档展开时，若该档命中预设中存在 `default: true`，则仅展开全部 `default: true` 项；否则展开该档全部命中项（保持配置顺序）。跨档允许并存 `default: true`。
  - 预设代理必填 `driver` 和 `model`，另可填 `effort`，ACP 可选 `acpPreset`（限 `"agy"` / `"opencode"` / `"copilot"`）。严禁 `custom`、`acpCommand`、`extraArgs`、`allowUnrestrictedJudge`、`allowPartial`、`isolation` 降级、自动授权阈值及任何凭据特征键名或值（命中报 `sensitiveConfigRejected` 或 `invalidConfig`）。
- **受控写预设命令（仅用户明确要求保存、修改或删除预设时调用）**：`run` / `regrade` / `compare` / `report` / `cases` / `drivers` / `doctor` / `runs` 对用户配置严格只读；仅下列原子写命令允许修改配置文件：

```bash
aw dev eval config set-target <name> --platform <platform> --agent <spec> [--tier <tier>...] [--label <text>] [--default] [--no-default] [--config <file>] [--json]
aw dev eval config set-judge <name> --agent <spec> [--label <text>] [--default] [--config <file>] [--json]
aw dev eval config set-default-judge <preset-or-spec> [--config <file>] [--json]
aw dev eval config unset target <name> [--config <file>] [--json]
aw dev eval config unset judge <name> [--config <file>] [--json]
aw dev eval config unset default-judge [--config <file>] [--json]
```

  - **整条覆盖与多档位传参**：`config set-target` / `set-judge` 为整条覆写（省略 `--tier`/`--label`/`--default` 会清除原字段），修改已有预设前先运行 `aw dev eval config show --json` 核对并带回需保留项；多档位须重复传 `--tier <t1> --tier <t2>`。
  - **路径、损坏与共存默认保护**：`--config <file>` 须为不含 `..` 且无符号链接的绝对路径；传 `--no-config`、`--default` 与 `--no-default` 并用、或无可用绝对路径根报 `invalidArguments`（退出 `2`）；删除不存在键报 `unknownPreset`；已有配置文件损坏、非法或含敏感内容严格 fail-closed 退出 `3` 绝不覆盖；删除被 `defaultJudge` 引用的评判预设报 `invalidConfig`；同档存在其他默认目标时在回执告警列出共存清单。

## 3. 实验计划（`aw.eval-plan.v1`）、无盘草案预演与跑前选型

### 无盘草案预演与默认仓外输出

- 角色未锁定时，先只读查 `config show` 与 `drivers inspect --models`，再把计划草案 JSON 直接通过标准输入传给 `aw dev eval run --plan - --plan-base-dir <dir> --dry-run --json` 完成零落盘预演（上限 1 MiB UTF-8 JSON；相对 `suite`/`workspaceRoot`/`dirs` 按 `--plan-base-dir` 解析，默认当前工作目录；正式执行禁止 `--plan -`）。
- 正式 `run`（以及跨运行 `compare`）允许省略 `--out`，省略时自动写入仓外默认缓存目录并附归属标记 `.aw-eval-cache-owner.json`（详见 `references/execution-and-safety.md`）；需要长期留存特定路径时再显式指定仓外全新 `--out <new-dir>`。
- **双目标只预演一份计划**。按 `SKILL.md` 第 2 节选型。缺第 3 家时，横向排名或仅一方合格用单一高档 `grader.defaultJudge`，提示 `judgeMatchesSubsetOfTargets` 对应的自评偏差。若两方均合格且要零自评，只比较同目标变体或分目标过线，在 `targets` 内交叉指定评判预设，如 `[{"ref":"A","judge":"B-high"},{"ref":"B","judge":"A-high"}]`（仅示意，换成实际预设）。遇 `judgesDifferAcrossTargets` 须说明两边评分尺度可能不同，不直接排名。跑后同目录复核见 `references/analysis-and-comparison.md`。
- **核对实际配对**。按每个 `judges[].ref`（用例键加 `/` 和检查 ID）核对来源、模型和安全准入。同一检查的裁判等价时合并一项，分配不同则按 `targetId` 分项。若有单侧缺失先解除阻断。确认没有检查级或命令行覆写破坏互评，非受限驱动只在无 `readonly-agent` 且用户明确批准 `--allow-unrestricted-judge` 时考虑。

### 计划结构与 5 级确定性目标展开

`aw.eval-plan.v1` 严格分离 **物化平台** 与 **执行驱动**（未知字段直接拒收）：

- **闭合顶层字段**：
  - 必填：`schemaVersion: "aw.eval-plan.v1"`、`suite`（单路径或数组，相对计划文件或 `--plan-base-dir` 解析）、正整数 `trials` 与非空 `variants[]`（`{ id, label?, subject }`）；
  - 目标来源：可选 `targets[]`、可选 `targetTier`（`"fast"` / `"standard"` / `"strong"` / `"frontier"`），或由 CLI `--target` / `--tier` 与活跃套件 `suite.targetTier` 提供；
  - 可选 `metrics`（`{ primary?: "itt" | "valid", baselineVariant?: string }`）、`failFastConsecutiveErrors`（非负整数，默认 5，0 关闭）、`filter`（`{ caseKeys?, splits?, tags? }`）、`cells[]`（`{ id, label?, variant, target }`，省略取笛卡尔积）、`concurrency`（默认 `1`）、`timeoutMs`（默认 `300000`）、`userSimulator?` 与 `grader`（`{ defaultJudge?, allowUnrestrictedJudge? }`）。
- **冲突硬拒（`invalidArguments`，退出 `2`）**：同份计划同时声明 `targets` 与 `targetTier`；声明 `cells[]` 时又声明 `targetTier`、省略 `targets` 或传 `--target`/`--tier`；CLI 同时传 `--target` 与 `--tier`。
- `variants[].subject`（判别键 `kind` 三选一）：
  - `{ kind: "none" }`（无 Skill 基线）；
  - `{ kind: "skill-dirs", dirs: string[], targetSkill? }`（直接加载裸 Skill 目录）；
  - `{ kind: "aw-plugins", plugins: { "<plugin>": { /* 非敏感覆盖或 {} */ } }, scope?, targetSkill?, ablateSkills?, runtimeMode?, workspaceRoot? }`（非 `offline-export` 的常驻指令经模板根 `.aw-instructions.md` 单独传入被测 Codex、Pi、Claude 或 `acp/agy` 会话，不进工作树；`runtimeMode` 支持 `static` / `executable-aw-home` / `offline-export`）。
  - `ablateSkills` / `--ablate-skill` 只移除指定 Skill，保留插件级 `extensions.instructions`。要连同常驻规则消融单 Skill 插件，从 `plugins` 移除并核对依赖闭包。
  - Codex 权限投影保存在模板根 `.aw-codex-rules/`，仅可写被测 Codex 会话加载至临时 `$CODEX_HOME/rules/`；只读、评判、盲评与模拟用户均不注入。
- `targets[]` 支持内联 `{ id, label?, materializationPlatform, agent, isolation?, judge? }` 或引用 `{ ref, id?, label?, isolation?, judge? }`。
  - 内联 `agent` 必须是 JSON 对象，如 `{"driver":"codex"}`，不能填第 2 节的命令行字符串。通常仅 `driver` 必填，可选 `model`、`effort` 和数组 `extraArgs`（每项须为非空字符串）。仅 ACP 可填 `acpPreset` 和 `acpCommand`。指定 `acpCommand`（非空字符串数组）即选用 `custom`，显式设 `"acpPreset": "custom"` 时必填该数组。
  - `judge` 可填代理对象、代理规格或评判预设名，仅写计划，不写全局目标预设。运行按 `--judge` > `check.judge` > `targets[].judge` > `grader.defaultJudge` > `config.defaultJudge` 取值。目标裁判展开后随计划冻结，用 `--target` 或 `--tier` 重选目标时原目标覆写失效。
- **显式压缩预演**。选型时可按需用 `drivers inspect` 核对 `explicitCompaction`，Codex、Claude、Pi 为 `native`，全部 ACP 为 `unsupported`。在 `run --dry-run --json` 中核对每个适用组合和活跃压缩用例均有 `kind: "compaction"` 的 `capabilityChecks[]` 记录，遇 `compactionUnsupported` 即阻断。将 `estimatedCalls.maxCompactionCalls` 单列核对，已计入 `maxEngineInvocations`，不占 `maxSubjectTurns`。
- **5 级确定性目标展开优先级（零运行期动态选型、零借档回退）**：先按 `plan.filter` 筛选活跃用例与活跃套件，再按序取唯一来源：① CLI `--target <name>...`（`cli-target`）> ② CLI `--tier <tier>`（`cli-tier`）> ③ `plan.targets`（`plan-targets`）> ④ `plan.targetTier`（`plan-tier`）> ⑤ 活跃套件 `suite.targetTier`（`suite-tier`：0 个报 `missingTargets`，≥2 种报 `tierConflict`）。单档展开 0 命中直接报 `unknownTierTarget`（退出 `2`）；命中中含 `default: true` 仅取默认项，否则取全部命中项。
- **非阻断档位错配提醒（`targetTierMismatch`）**：按生效目标与活跃套件 `suite.targetTier` 对照发射非阻断告警，并在 `humanSummary` 提示。
- **模拟用户配置（`userSimulator` / `--user-simulator`）**：复用 `config.judges` 安全预设池，优先级 `--user-simulator` > `plan.userSimulator`；活跃用例含 `simulated-user` 而缺模拟器时预演阻断 `missingUserSimulator`、`run` 退出 `2`。展开终值冻结于 `<runDir>/plan.snapshot.json`，费用单独分账为 `usage.userSimulator`。

### 可选极简实验卡（仅多批正式消融或用户要求留档时）

常规单次评测默认在对话输出紧凑摘要（或写入调用方指定路径），**不强制落 `EXPERIMENT.md`**。仅当进行多批正式消融对照或用户明确要求留档时，获准后在仓外或 Git 已忽略的专属实验根目录落极简 `EXPERIMENT.md`（不写入被测未忽略路径、共享根目录如 `/tmp` / `$HOME` 顶层，不改跟踪文件）：

- 1 句假设、白话名称与内部 ID 对照（变体/目标/批次）、预注册门槛与主口径（无约定明记缺失，禁事后补造）；
- 每批一行记录条件摘要与输出目录指针；运行过的计划冻结，改条件另存计划并追加批次行；盲评未揭晓时隔离含来源的卡片。
