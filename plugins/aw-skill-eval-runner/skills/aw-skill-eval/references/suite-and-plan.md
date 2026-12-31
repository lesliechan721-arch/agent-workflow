# 套件、预设、分档、计划与跑前选型契约

校验或排错 `aw.eval-suite.v1` 套件、`aw.eval-config.v1` 用户预设与写预设命令、4 档确定性分档、`aw.eval-plan.v1` 运行计划、无盘草案预演、双目标跑前选型与可选实验卡时读取。统计口径、离线重评、2×2 复核与匿名盲评见 `references/analysis-and-comparison.md`。完整命令用法、选项、退出码及 JSON 骨架直接查对应子命令 `--help`（支持 `--help --json`），字段真值以同版 `aw dev eval`（无 AW 独立环境为 `aw-skill-eval`）与 `aw dev eval materialize` 为准，不在文本或临时脚本中手写校验器或摘要算法。

## 1. 套件标准（`aw.eval-suite.v1`）与机器告警

唯一权威校验入口为 `aw dev eval cases validate <suite.json...> --json`（完整 JSON 骨架与 9 类检查/交互枚举见 `cases validate --help --json`）：

- **结构与标识红线**：`suite.id` 与 `case.id` 均禁止含 `:`（全局寻址 `suiteId::caseId`）；每题至少保留 1 条 `required: true` 检查（默认 `true`）。
- **显式调用（`explicitSkill`）**：需要显式调用时仅写单个便携名，`prompt` 只写任务。`acp/opencode`、`acp/copilot`、`acp/custom` 不支持原生显式前缀，预演会以 `explicitSkillUnsupported` 阻断。
- **可选 `workspace.git` 与单题超时**：`workspace.git`（含可选 `setupCommands`：在临时工作树建仓后、注入插件前绕开 `pathPrepend` 逐条执行，须可重复且只写沙箱内路径）仅在临时沙箱建仓，本地建仓本身不计外部副作用，预演须核对 `sideEffects.setupCommands`（初评/重评对文件或 `judge-rubric` 检查共用一次恢复，每条 `runOnFrozenSnapshot: true` 命令独立恢复并重跑 Git 准备命令；禁止 `.git`、宿主保留目录、链接与路径穿越）；`git-state` 检查须配 `workspace.git`，离线重评读冻结 `git-state.json`（缺证记 `unscored` / `missingGitStateEvidence`）。超时优先级 `case.timeoutMs` > `suite.defaults.timeoutMs` > `plan.timeoutMs` > `300000`；每次 Trial 对话/压缩/模拟用户/实时命令检查共享总时限，每项 `judge-rubric` 单独复用该时长。
- **多轮交互与显式压缩（`interaction`）**：`scripted` 的 `replies[]` 支持字符串、`{ matchPattern?, reply }`、`{ branches, defaultReply? }` 与 `{ action: "compact" }`；压缩须配默认 `turn-complete`、禁止连续压缩或以压缩结尾，且不占 `maxTurns` 对话轮（未执行或无后续对话判 Trial 出错）。`simulated-user`（`persona`/`goal`/`stopCondition`）仅在助手当轮 `completed` 且未达 `maxTurns` 时介入；`branches`、`defaultReply` 与 `simulated-user` 字段均计入 `caseExecutionDigest`。
- **目标档位与双摘要**：`suite.targetTier`（`fast`/`standard`/`strong`/`frontier`）**不参与 `caseExecutionDigest` 或 `gradingDigest` 计算**，补标档位不破坏已有 `<runDir>` 离线重评对齐。`caseExecutionDigest` 绑定输入/工作区/交互/停止策略/超时，`gradingDigest` 绑定 `checks`（含 `expectedFile` 内容哈希）与 `gradingPolicy`。
- **检查与静态告警**：`command` 声明 `runOnFrozenSnapshot: true` 才可离线重放；`judge-rubric` 默认 `mode: "zero-tool"`，仅大工作区探索时显式声明 `mode: "readonly-agent"`。`cases validate` 与 `--dry-run` 确定性检出 `stopPolicyMayCauseUnscored`（`after-first-skill-load` 与尾部/缺席断言同题）与 `broadCommandBanMayBlockReadOnlyShell`（笼统“不要运行任何命令”可能阻断只读 shell）。
- **唯一 Trial 终态优先级（仅看 `required: true`）**：执行异常或任一 `error` → `error`；否则任一 `fail` → `failed`；否则任一 `unscored` 或必选集为空 → `unscored`（绝不空真判 `passed`）；否则 `passed`。

## 2. 用户预设（`aw.eval-config.v1`）与写预设边界

完整骨架、8 平台与 4 档位枚举、以及 `config set-target` / `set-judge` / `set-default-judge` / `unset` 命令用法直接查 `aw dev eval config --help` 与对应子命令 `--help`（JSON 骨架查 `config show --help --json`）：

- **代理简写与 JSON 对象**：命令行简写为 `driver[/preset]:model[@effort]`（按最后一个 `@` 拆 `effort`；模型 ID 本身含 `@` 时在 JSON 对象中分开填 `model` 与 `effort`）。
- **预设与分档边界**：`judges` 严禁增加 `tiers`（评判器与被测档位彻底解耦）；单档展开若存在 `default: true` 则仅展开全部默认项，否则展开该档全部命中项（跨档允许并存默认）。预设内严禁 `custom`、`acpCommand`、`extraArgs`、`allowUnrestrictedJudge`、`allowPartial`、`isolation` 降级、自动授权阈值及任何凭据特征（报 `sensitiveConfigRejected` / `invalidConfig`）。
- **受控写预设陷阱（仅用户明确要求保存/修改/删除预设时调用）**：
  - `run`/`regrade`/`compare`/`report`/`cases`/`drivers`/`doctor`/`runs` 对用户配置严格只读。
  - **`config set-target` / `set-judge` 为整条覆写**：省略 `--tier`/`--label`/`--default` 会清除原字段！修改已有预设前须先运行 `aw dev eval config show --json` 核对并带回全部需保留字段；多档位须重复传 `--tier <t1> --tier <t2>`。
  - **路径与防损坏**：`--config <file>` 须为不含 `..` 且无符号链接的绝对路径；已有配置文件损坏、非法或含敏感内容严格 fail-closed 退出 `3` 绝不覆盖；删除被 `defaultJudge` 引用的评判预设报 `invalidConfig`。

## 3. 实验计划（`aw.eval-plan.v1`）、无盘预演与跑前选型

完整顶层字段与计划骨架查 `aw dev eval run --help --json`（未知字段直接拒收）：

### 无盘草案预演与双目标单计划

- 角色未锁定时，先只读查 `config show` 与 `drivers inspect --models`，再经标准输入传给 `aw dev eval run --plan - --plan-base-dir <dir> --dry-run --json` 完成零落盘预演（上限 1 MiB UTF-8；正式 `run` 禁止 `--plan -`；正式 `run` 与跨运行 `compare` 省略 `--out` 自动落仓外默认缓存目录并写归属标记）。
- **双目标始终用一份计划**：缺第 3 家时，横向排名或仅一方合格用单一高档 `grader.defaultJudge` 并披露 `judgeMatchesSubsetOfTargets` 自评偏差；若两方均合格且要零自评（仅看同目标消融或分目标过线），在 `targets[]` 内交叉指定 `judge`（如 `[{"ref":"A","judge":"B-high"},{"ref":"B","judge":"A-high"}]`），遇 `judgesDifferAcrossTargets` 须说明两裁判尺度不同、不可直接跨目标排名（跑后同目录复核见 `references/analysis-and-comparison.md`）。
- **逐检查核对实际配对**：按 `judges[].ref` 核对来源、模型与安全准入，确认没有检查级或命令行覆写破坏互评；非受限驱动仅在无 `readonly-agent` 且用户明批 `--allow-unrestricted-judge` 时考虑。

### 关键语义陷阱与 5 级确定性目标展开

- **核心结构与冲突硬拒（`invalidArguments`，退出 `2`）**：顶层必填 `schemaVersion: "aw.eval-plan.v1"`、`suite`（单路径或数组，单数键名）、`trials`、`variants[]`（`{ id, label?, subject }`），常用可选键 `targets[]`、`grader`、`filter`、`metrics`、`concurrency`。同份计划禁同时声明 `targets` 与 `targetTier`；声明 `cells[]` 时禁声明 `targetTier`、省略 `targets` 或传 `--target`/`--tier`；CLI 禁同时传 `--target` 与 `--tier`。
- **`variants[].subject` 三态与关键边界**：`{ kind: "none" }`、`{ kind: "skill-dirs", dirs: [...], targetSkill? }`、`{ kind: "aw-plugins", plugins: { "<plugin>": {} }, scope?, targetSkill?, ablateSkills?, runtimeMode?, workspaceRoot? }`。
  - 非 `offline-export` 的常驻指令经模板根 `.aw-instructions.md` 单独传入被测会话（不进工作树）；Codex 权限投影 `.aw-codex-rules/` 仅加载至可写被测会话，绝不注入评判、盲评或模拟用户。
  - **`ablateSkills` / `--ablate-skill` 陷阱**：仅移除指定 Skill，**保留插件级 `extensions.instructions`**。要连同常驻规则一起消融单 Skill 插件，须从 `plugins` 移除该插件并核对依赖闭包（若无其余保留插件，基线改用 `{ kind: "none" }`，不可传空 `plugins: {}`）。
- **`targets[]` 与裁判优先级**：内联 `agent` 必须是 JSON 对象（不可填 CLI 字符串）；仅 ACP 可填 `acpPreset`/`acpCommand`（`acpPreset: "custom"` 必填非空 `acpCommand` 数组）。`targets[].judge` 仅写计划不写全局目标预设；运行按 `--judge` > `check.judge` > `targets[].judge` > `grader.defaultJudge` > `config.defaultJudge` 解析；用 `--target`/`--tier` 重选目标时原 `targets[].judge` 失效。
- **显式压缩预演**：`explicitCompaction` 在 Codex/Claude/Pi 为 `native`、全部 ACP 为 `unsupported`（预演报 `blocking` `compactionUnsupported`）；`estimatedCalls.maxCompactionCalls` 已计入 `maxEngineInvocations`，不占 `maxSubjectTurns`。
- **5 级确定性目标展开（零借档回退）**：先按 `plan.filter` 筛出活跃用例与套件，再唯一取源：① CLI `--target` > ② CLI `--tier` > ③ `plan.targets` > ④ `plan.targetTier` > ⑤ 活跃套件 `suite.targetTier`（0 个报 `missingTargets`，≥2 种报 `tierConflict`）。单档 0 命中报 `unknownTierTarget`（退出 `2`）；目标档位与 `suite.targetTier` 不符时发非阻断 `targetTierMismatch`。
- **模拟用户（`userSimulator` / `--user-simulator`）**：复用 `config.judges` 安全预设池（`--user-simulator` > `plan.userSimulator`）；活跃用例含 `simulated-user` 却缺失时预演阻断 `missingUserSimulator`，费用单列 `usage.userSimulator`。

### 可选极简实验卡（仅多批正式消融或用户要求留档时）

常规单次评测默认在对话输出紧凑摘要，不强制落盘。仅多批正式消融或用户要求留档时，获准后在仓外或 Git 已忽略专属目录落极简 `EXPERIMENT.md`（不写未忽略路径或 `/tmp`/`$HOME` 顶层）：记 1 句假设、白话名与内部 ID 对照、预注册门槛与主口径（无约定明记缺失，禁事后补造）及每批一行条件与输出目录指针；盲评未揭晓时隔离含来源卡片。
