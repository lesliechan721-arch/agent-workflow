# 套件、预设、分档、计划与跑前选型契约

校验或排错 `aw.eval-suite.v1` 套件、`aw.eval-config.v1` 用户预设与写预设命令、4 档确定性分档、`aw.eval-plan.v1` 运行计划、无盘草案预演、双目标跑前选型与可选实验卡时读取。统计口径、离线重评、2×2 复核与匿名盲评见 `references/analysis-and-comparison.md`。完整命令用法、选项、退出码及 JSON 骨架直接查对应子命令 `--help`（支持 `--help --json`），字段真值以同版 `aw dev eval`（无 AW 独立环境为 `aw-skill-eval`）与 `aw dev eval materialize` 为准，不在文本或临时脚本中手写校验器或摘要算法。

## 1. 套件标准（`aw.eval-suite.v1`）与机器告警

唯一权威校验入口为 `aw dev eval cases validate <suite.json...> --json`（完整 JSON 骨架与 9 类检查/交互枚举见 `cases validate --help --json`）：

- **结构与标识红线**：`suite.id` 与 `case.id` 均禁止含 `:`（全局寻址 `suiteId::caseId`）；每题至少保留 1 条 `required: true` 检查（默认 `true`）。
- **显式调用（`explicitSkill`）**：需要显式调用时仅写单个便携名，`prompt` 只写任务。若驱动不支持原生显式前缀，预演会以 `explicitSkillUnsupported` 阻断。
- **Git 准备**。`workspace.git` 仅在临时沙箱建仓，本地建仓本身不计外部副作用。可选的 Git `setupCommands` 在建仓后、注入插件前绕开 `pathPrepend` 逐条执行，必须可重复且只写沙箱内路径。拒绝 `.git`、宿主保留目录、链接和路径穿越。
- **恢复与重评**。预演核对 `sideEffects.setupCommands`。初评或重评的文件和语义检查共用一次恢复。每条 `runOnFrozenSnapshot: true` 命令独立恢复并重跑 Git 准备命令。`git-state` 检查须配 `workspace.git`，重评读冻结 `git-state.json`，缺证记 `unscored` / `missingGitStateEvidence`。
- **超时**按 `case.timeoutMs` > `suite.defaults.timeoutMs` > `plan.timeoutMs` > `300000` 毫秒取值。每次 Trial 的对话、压缩、模拟用户和实时命令检查共享总时限，每项 `judge-rubric` 单独复用该时长。
- **多轮交互与显式压缩（`interaction`）**：`scripted` 的 `replies[]` 支持字符串、`{ matchPattern?, reply }`、`{ branches, defaultReply? }` 与 `{ action: "compact" }`；压缩须配默认 `turn-complete`、禁止连续压缩或以压缩结尾，且不占 `maxTurns` 对话轮（未执行或无后续对话判 Trial 出错）。`simulated-user`（`persona`/`goal`/`stopCondition`）仅在助手当轮 `completed` 且未达 `maxTurns` 时介入；`branches`、`defaultReply` 与 `simulated-user` 字段均计入 `caseExecutionDigest`。
- **目标档位与双摘要**：`suite.targetTier`（`fast`/`standard`/`strong`/`frontier`）**不参与 `caseExecutionDigest` 或 `gradingDigest` 计算**，补标档位不破坏已有 `<runDir>` 离线重评对齐。`caseExecutionDigest` 绑定输入/工作区/交互/停止策略/超时，`gradingDigest` 绑定 `checks`（含 `expectedFile` 内容哈希）与 `gradingPolicy`。
- **检查与静态告警**：`command` 声明 `runOnFrozenSnapshot: true` 才可离线重放；`judge-rubric` 默认 `mode: "zero-tool"`，仅大工作区探索时显式声明 `mode: "readonly-agent"`。`cases validate` 与 `--dry-run` 确定性检出 `stopPolicyMayCauseUnscored`（`after-first-skill-load` 与尾部/缺席断言同题）与 `broadCommandBanMayBlockReadOnlyShell`（笼统“不要运行任何命令”可能阻断只读 shell）。
- **唯一 Trial 终态优先级（仅看 `required: true`）**：执行异常或任一 `error` → `error`；否则任一 `fail` → `failed`；否则任一 `unscored` 或必选集为空 → `unscored`（绝不空真判 `passed`）；否则 `passed`。

## 2. 用户预设（`aw.eval-config.v1`）与写预设边界

### 引导配置

1. 用 `aw dev eval config show --json` 核对实际路径和旧值，再用 `aw dev eval drivers inspect --models --json` 盘点可用模型。按下节选型。
2. 一屏列候选预设表。逐行列名称、新旧值、平台与档位、模型与强度、用途与待核项。`targets` 只存被测配置，`judges` 存独立裁判，互评存顶层具名 `profiles`。建议不设全局 `defaultJudge`。覆盖裁判时单列原默认值与受影响组合，逐项确认保留、替换或清除。
3. 仅对当轮明确批准的变更先写 `config set-target` / `set-judge`，再引用已有名称写组合，如 `aw dev eval config set-profile cross --target a:judge-b --target b:judge-a`。用 `aw dev eval config show --json` 回读核对；仅当当前已有待跑套件时，再按第 3 节以 `aw dev eval run --plan - --profile <name> --dry-run --json` 预演核对生效组合（无套件目录时严禁强跑导致 `ENOENT`，也禁止偷造临时 `suite.json`）。删除组合用 `aw dev eval config unset profile <name>`，保留单项。删目标或裁判前先按授权解开引用。

完整骨架查 `aw dev eval config show --help --json`。

- **代理简写与 JSON 对象**：命令行简写为 `driver[/preset]:model[@effort]`（按最后一个 `@` 拆 `effort`；模型 ID 本身含 `@` 时在 JSON 对象中分开填 `model` 与 `effort`）。
- **预设与分档边界**：`judges` 严禁增加 `tiers`（评判器与被测档位彻底解耦）；单档展开若存在 `default: true` 则仅展开全部默认项，否则展开该档全部命中项（跨档允许并存默认）。预设内严禁 `custom`、`acpCommand`、`extraArgs`、`allowUnrestrictedJudge`、`allowPartial`、`isolation` 降级、自动授权阈值及任何凭据特征（报 `sensitiveConfigRejected` / `invalidConfig`）。
- **受控写预设陷阱（仅用户明确要求保存/修改/删除预设时调用）**：
  - `run`/`regrade`/`compare`/`report`/`cases`/`drivers`/`doctor`/`runs` 对用户配置严格只读。
  - 三条写入命令都整条覆写同名预设。先按上文核对旧值，带回全部需保留字段。
  - `config set-target` 省略 `--tier` 或 `--label` 会清除对应字段。多档重复传 `--tier`。不传 `--default` 也不传 `--no-default` 会清除该目标的默认标记。
  - `config set-judge` 省略 `--label` 会清除标签。传 `--default` 将该裁判设为全局默认，省略它**不会清除**全局 `defaultJudge`。如需清除，须经授权执行 `aw dev eval config unset default-judge`。
  - `config set-profile` 不接受 `--default`。修改时须逐个传回全部 `--target` 配对，省略 `--default-judge`、`--user-simulator` 或 `--label` 会分别清除组合自己的默认裁判、模拟用户或标签。
  - **路径与防损坏**：`--config <file>` 须为不含 `..` 且无符号链接的绝对路径；已有配置文件损坏、非法或含敏感内容严格 fail-closed 退出 `3` 绝不覆盖；被 `defaultJudge` 或任一 `profiles.*` 引用的预设均拒绝删除报 `invalidConfig`。

## 3. 实验计划（`aw.eval-plan.v1`）、无盘预演与跑前选型

用 `aw dev eval run --help` 查参数，计划骨架见 `aw dev eval run --help --json`（未知字段直接拒收）。

### 下限优先（Floor-First）

- **模型**按消费场景选真实代表，通用 Skill 未标档默认 `standard`。读 `displayName` 与 `description`，排除 `*orchestrator*` 和明确旧代。无描述代号只把当前会话环境画像当待核线索，不猜代际或能力。缺真快模就留空并报覆盖缺口，严禁以旗舰低思考冒充 `fast`。
- **被测强度**取该模型在目标场景能稳定理解基础任务的最低档。`efforts` 缺失表示未知，空数组表示不支持，有列表则从中选。主力或强模优先低、中档，不盲从 `defaultEffort` 的 `high`，默认禁超频顶档。弱模或快模有更高地板实证时守住该档。无把握先在卡上列 1–2 题基础语义冒烟，获批后标定。
- **裁判**独立选高能力高档，优先强制只读或强制零工具的第三家。缺第三家时，横向排名或仅一方合格用统一高档裁判，披露 `judgeMatchesSubsetOfTargets` 自评偏差。仅看各自变化或分目标过线且双方合格时，单计划用 `targets[].judge` 或具名组合交叉互评。遇 `judgesDifferAcrossTargets` 说明尺度不同，不能直接排名。

### 无盘预演与生效组合

- 缺角色先按入口查预设与模型。用 `aw dev eval run --plan - --plan-base-dir <dir> --dry-run --json` 传入内存草案（UTF-8 ≤ 1 MiB）。正式运行改用计划文件。
- 目标按 CLI `--profile` > `--target` > `--tier` > `plan.profile` > `plan.targets` > `plan.targetTier` > 活跃套件 `suite.targetTier` 唯一取源，未选中组合时原组合的默认裁判和模拟用户一并失效。
- 裁判按 `--judge` > `check.judge` > 目标配对 `judge` > `plan.grader.defaultJudge` > 生效组合 `profile.defaultJudge` > `config.defaultJudge` 解析，模拟用户按 `--user-simulator` > `plan.userSimulator` > 生效组合 `profile.userSimulator` 解析。
- 实际结果以预演为准。按 `targetResolutionSource`、`resolvedTargetTier`、`targets`、`judges[].ref` / `targetId` / `source` 和 `userSimulator` 逐检查核对目标、配对与角色。
- `targetJudgeOverridesCleared` 表示覆盖改变或清掉目标配对，停止自动放行。核对原组合默认裁判和模拟用户是否也失效，恢复预期组合或呈新方案待批。
- `ablatedRequiredTriggerPositive` 按 `ref` 与 `caseKey` 定位必选正触发与被移除技能冲突。确认是预期基线失败还是错配。后者交写者修正适用范围后再预演。
- `targetTierMismatch` 如实披露错档。`missingTargets`、`tierConflict` 或 `unknownTierTarget` 时明确补齐或选定目标，不借档回退。

### 计划构造陷阱

- 必填 `schemaVersion: "aw.eval-plan.v1"`、`suite`（路径或数组）、`trials`、`variants[]`。计划内 `profile` / `targets` / `targetTier` 互斥，命令行 `--profile` / `--target` / `--tier` 互斥。显式 `cells[]` 要求固定 `plan.targets`，禁止上述命令行覆盖（冲突退出 `2`）。
- **`variants[].subject` 三态与关键边界**：`{ kind: "none" }`、`{ kind: "skill-dirs", dirs: [...], targetSkill? }`、`{ kind: "aw-plugins", plugins: { "<plugin>": {} }, scope?, targetSkill?, ablateSkills?, runtimeMode?, workspaceRoot? }`。
  - 非 `offline-export` 的常驻指令经模板根 `.aw-instructions.md` 单独传入被测会话（不进工作树）；宿主权限规则仅加载至可写被测会话，绝不注入评判、盲评或模拟用户。
  - **`ablateSkills` / `--ablate-skill` 陷阱**：仅移除指定 Skill，**保留插件级 `extensions.instructions`**。要连同常驻规则一起消融单 Skill 插件，须从 `plugins` 移除该插件并核对依赖闭包（若无其余保留插件，基线改用 `{ kind: "none" }`，不可传空 `plugins: {}`）。
- 内联 `agent` 必须是对象。仅 ACP 可填 `acpPreset`/`acpCommand`，`custom` 要求非空命令数组。
- 预演按驱动 `explicitCompaction` 检查压缩支持，不支持报 `compactionUnsupported`。`maxCompactionCalls` 计入 `maxEngineInvocations`，不占 `maxSubjectTurns`。
- 模拟用户可复用 `config.judges`。动态多轮缺模拟用户报 `missingUserSimulator`，用量单列 `usage.userSimulator`。

### 新运行拍板卡补充（通用骨架见 `SKILL.md` 第 3 节）

- **角色与能力补充**：除 `SKILL.md` 第 3 节通用四项外，新运行额外注明共享配额、`pending-materialization`（待物化确认）、未设推理档位（`effortUnset`），以及冒烟各格预期加载与修题复验余量勾选（至多 1 次离线重评 + 1 次受影响失败题定向冒烟，默认 0）。
- **首次无预设保存提示**：仅本会话首次拍板、配置启用且 `configLoaded.exists === false`（新运行或已用 `config show` 核实缺失）时，卡尾附一句独立可选保存预设提示（如“当前无本机预设，如需保存为具名预设请单独说明”）；拒绝后同会话不再复问。

### 可选极简实验卡（仅多批正式消融或用户要求留档时）

常规单次评测默认在对话输出紧凑摘要，不强制落盘。仅多批正式消融或用户要求留档时，获准后在仓外或 Git 已忽略专属目录落极简 `EXPERIMENT.md`（不写未忽略路径或 `/tmp`/`$HOME` 顶层）：记 1 句假设、白话名与内部 ID 对照、预注册门槛与主口径（无约定明记缺失，禁事后补造）及每批一行条件与输出目录指针；盲评未揭晓时隔离含来源卡片。
