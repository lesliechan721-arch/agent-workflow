# Dev Workflow 使用与配置指南

本指南面向协助用户选型、配置与排错 `dev-workflow` 的 Agent。本插件为**零动态 Renderer（无 `artifacts`）、零必填配置**的开发工作流与工程验证插件（经构建期静态组装与跨插件 `fragments` 交付），支持全 8 平台（`generic` 仅交付通用 Skills）。

- **同源直接依赖**：`decision-kit`、`web-feedback`、`human-content`、`agent-subagent`、`agent-content-toolkit`、`agent-skill-toolkit`。
- **可选软协作插件**：`agent-orchestrate`（单 Skill `orchestrate-swarm`，单池双档；单装 `dev-workflow` 不会拉取它，未安装时自动无损降级至 `spawn-subagent`）。
- **跨插件片段绑定（`fragments`）**：消费 `agent-subagent` 的 `candidate-pool` 提供方，分别向 `dev-verify`（`verify-independent`）与 `dev-review`（`review-independent`、`review-adversarial`）渲染候选池规则。

## 入口触发分层与易混边界

各 Skill 的基础名称、简介与 `manualOnly` 标记直接以 `aw plugin guide` 的 `skills.staticItems` 为准；选型与引导时重点把握两层分工和易混边界：

- **主流程与资产维护入口（仅用户显式手动调用，不自动触发）**：
  - `dev-workflow` 为一站式总控，按目标路由至 11 条正交 Playbook：**`research`**（调研）、**`design`**（设计）、**`implement`**（按需切片实现）、**`eval`**（单次受控行为评测实验，零硬依赖外部评测插件，仅落 `<task>/eval-summary.md`）、**`bug-fix`**（故障修复）、**`refactor`**（重构简化）、**`perf`**（单次性能优化）、**`hillclimb`**（预算内持续寻优）、**`compose`**（自定义多阶段元路线）、**`backlog`**（全量分诊 `.dev-workflows/backlog.md` 5 类卡片或点名 `ID`，批准后清理、挂靠或就地开工）、**`retro`**（会话/历史复盘硬化）；需求模糊时自动先过前置设计。本插件不设独立 `dev-backlog` 命令。
  - `dev-research` 支持仓外 `$TMPDIR` 轻量隔离探针与须授权多方向竞争试验（产品代码与 `.git/` 零写入，对话直答不落 `spec.md`）；`dev-design` 与 `dev-implement` 均静态投影 `playbooks/research.md` 并具备两类独立前置分流（未证技术前提就地核验、前提被推翻或高返工大方向未定冻结实施并切入调研），`dev-design` 严格停在写代码前。
  - `dev-implement` 支持只拆片停在开工前、中断续跑与点名卡片 `ID` 消费。Gate B 按需建 `plan.md`。高影响 Agent-Facing（AF）或裁决型 Eval 无覆盖本范围的已审终版 `spec.md` 时，单切片也建计划，分列用户确认与可反证的工程基线。呈审或施工前做一次只读计划审，用户可显式豁免该审查。用户要求先审时获批后再按 Gate A 分工。
    - 续跑按剩余工作、审查阻塞按本次修复范围重新分工。多个独立切片、并行写、复杂跨模块改动、引入/改写跨 await/跨进程共享状态、锁/租约、状态机、异步取消或安全边界、跨多文件修核心阻塞、主控上下文明显受干扰、同一缺陷修后未解或前提被推翻时，须外派干净上下文实现者。其余清晰单切片默认主控直写。无法委派或用户指定直做时，主控接手并说明限制。
    - Gate C 按累计改动判断能否轻直收，曾外派不影响资格；涉及 Agent-facing 行为承诺时在 Phase 4 二选一切入 `playbooks/eval.md` 跑受控实测或诚实标注仅静态与合约验证。
  - `dev-retro` 为复盘快捷入口，与 `dev-workflow` `retro` 路线共用权威复盘正文、不随带常驻编码原则；按需读 `retro` 与 `skill` 卡片，直修仓库硬工程与仓内 Skill 事实纠偏/无损去重，常规行为规则摩擦记观察卡（达批处理阈值提示手动切入 `reflect-agent-skill`，仅严重冲突可单列待拍板经单项批准止血），不做全量 5 类分诊。
  - `dev-pr` 为受控 PR 交付入口：预检并按显式要求先本地 commit，展示紧凑预览确认后按需普通推送及创建/更新远端 PR（确认前零远端写入、禁强推与默认主分支、未显式要求时禁静默提交，离线降级本地草稿）。
  - 其余资产维护与交接入口须由用户主动点名启动：`dev-guard-author`（历史仓原生静态门禁、自缩减棘轮、行内特例与 CI 接线；维护期阶段 1 零写入暂停、跨领域漂移只探不代劳）、`dev-handoff`（脱敏交接单默认写 `$TMPDIR`）、`dev-verify-author`（建/维 `verify-*`，维护期禁改产品源码）与 `dev-formal-verify-author`（建/维 `verify-formal-*`）。
- **专项工程与验证入口（模型可自动触发，也可显式调用）的高频易混分流**：

| 易混对 | 选型分界 |
| --- | --- |
| `dev-research` vs `dev-debug` | 只读查证代码机制、历史设计理由或方向评估须显式调用 `dev-research`（调研内命中现成捕获只读解读时沿用 `dev-debug` 离线分支）；故障原因未明需复现二分定因，或直接对已有日志、profile、堆快照、trace 做保真诊断用 `dev-debug` |
| `dev-review` vs `dev-verify` | 只读双轴代码/规格审查（核心高危自动并轨异构错位双席边界实测，单家族降 1 席）用 `dev-review`；在真实 CLI/API/UI/存储表面核验功能行为用 `dev-verify` |
| `dev-verify` vs `dev-verify-author` | 消费既有 `verify-*` 核验当前改动用 `dev-verify`（不自动改写资产）；新建或系统维护项目 `verify-*` 须显式调用 `dev-verify-author` |
| `dev-guard-author` vs `dev-retro` / `dev-verify-author` | 历史仓建基或常态维护原生静态门禁、自缩减棘轮、特例治理与 CI 接线（跨领域漂移只探不代劳）须显式调用 `dev-guard-author`；复盘会话环境摩擦与捕获 Skill 摩擦用 `dev-retro`（Skill 行为演进与跨仓反思用 `reflect-agent-skill`）；建/维端到端运行验证 Skill 与功能地图用 `dev-verify-author` |
| `dev-benchmark` vs `dev-verify` / `dev-tdd` | 延迟/吞吐/提速声明核验用 `dev-benchmark`；功能正确性验收用 `dev-verify`；新增/评估自动化回归测试用 `dev-tdd` |
| `dev-architect` vs `dev-design` / 局部小改 | 需求已明但改动跨函数/模块边界或公开接口，写实现前定类型签名与边界形状用 `dev-architect`；需求模糊需对齐规格用 `dev-design`；单文件局部小改无需触发 |
| `agent-skill`（依赖插件）vs `dev-review` / `dev-*-verify-author` | 纯 Skill 设计、重构或静态结构评审直接用 `agent-skill`；含代码或 Spec 对账的变更审查用 `dev-review`（AF 席采用 `agent-content` 只读标准，涉 Skill 或 Eval 资产时加用 `agent-skill`）；项目 `verify-*` / `verify-formal-*` 验证资产创建与维护须显式调用 `dev-verify-author` / `dev-formal-verify-author` |

## 验证与审查候选池配置（`verifyPool`、`reviewPool` & `adversarialReviewPool`）

本插件仅暴露 3 个可选非敏感配置字段（均在 `common` 共享配置、可按平台覆写；`native` 条目锁定具体 `model` 或 `minEffort`/`maxEffort` 须传 `--platform <target>`）。三者均复用 `agent-subagent` 的 `CandidatePool` 结构 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..16] }`（条目支持 `{ executor?, model?, minEffort?, maxEffort?, useWhen? }`；列入上游角色池即授权、不按 `modelProfiles.tiers` 排除）：

| 字段 | 消费入口与用途 | 目标档位与选席策略 | 配置陷阱 |
| --- | --- | --- | --- |
| `verifyPool` | `dev-verify` 按需独立干净上下文实测（**1 席**，仅未自动化真实表面或显式要求时触发） | 目标档位 `standard`；UI/视觉与 CLI/API 可用 `modelProfiles.strengths`/`avoid` 或 `useWhen` 分流，视觉核对避开纯文本模型 | 留空沿用 `agent-subagent` 路由与自省；推荐 `scope: "prefer"` |
| `reviewPool` | `dev-review` 常规与 R2 增量独立审查（默认 **1 席**与作者异构）。首轮 AF 另计，纯设计或计划至多 1 席。未配置 `adversarialReviewPool` 时自动回退兼任边界实测池 | 目标档位 `strong`（回退给边界实测时按 `frontier` 调度） | 若将慢速高耗深推模型放入 `reviewPool`，建议单独配置 `adversarialReviewPool` 实现结构隔离，避免靠互斥 `useWhen` 软排除 |
| `adversarialReviewPool` | `dev-review` 核心高危并轨席 B、显式边界压测与关键运行时争议定向实测（高危并轨 **1 席**与席 A 跨家族异构，显式压测双家族 **2 席**、单家族 **1 席**禁克隆） | 目标档位 `frontier`；留空自动回退复用当前平台生效的 `reviewPool`（已显式配置则与 `reviewPool` 物理隔离，因禁外发或 `routingMode=native-only` 剥离外部项后回落基座策略、不反向漏回 `reviewPool`） | 多席异构补位条目请留空 `useWhen`，避免因互斥 `useWhen` 全部排除导致 `strict` 池无可用条目 |

- **首轮 AF 配席**。遵循生效的 `reviewPool.scope` 与回落规则，按 `modelProfiles` 专长选人。常规调整（如单个 Skill 的局部映射表）由 1 席盲走。实质改变跨入口或多消费者共享路由、授权或失败恢复边界，新建或整篇重构 Skill，新增或改写裁决型 Eval 时，由 2 席分别审语义建模与契约反例。优先保证两席跨家族，可用作者家族的干净上下文。仅单家族则融合为 1 席。
- **混合改动**。高危代码叠加高影响 AF 时多家族最多 4 席，限 3 席则保留代码双席并合并 AF。单家族混合最多 1 代码席和 1 AF 席。代码边界实测与 AF 反例分开。
- **配置顺序与动态建议**：
  1. 若要在候选池使用外部执行器，必须先在 `agent-subagent` 的 `subagentCommands` 中保存该 `key`（跨插件 `valueRef` 只读上游已保存配置，不读草稿），并执行 `agent-subagent` 的 `apply` 使其运行态命令包生效。
  2. 可用 `aw plugin config suggestions <source/dev-workflow> <verifyPool|reviewPool|adversarialReviewPool>.candidates --platform <target> --json` 查询推荐组合（缺省 `--dep` 仅探测 `native`，查询外部执行器须补传 `--dep executor=<key>`）。
  3. 保存后必须运行 `aw plugin config apply <source/dev-workflow>`，AW 才会通过 `agent-subagent` 的 `candidate-pool` 片段提供方重新渲染 `dev-verify` 与 `dev-review` 的物化正文。
- **不归本插件配置的路由**：常规切片编码/调试委派沿用 `agent-subagent`（`routingMode`、`budgetProfile`、`modelProfiles`、`defaultPool`、`native`）；若另装可选插件 `agent-orchestrate`，其平行扇出、常规竞速与多方向竞争试验的统一候选池（`swarmPool`）在 `agent-orchestrate` 中配置。

## `verify-*`、`agent-subagent` 与工作区安全边界

- **`verify-*` 资产协作**：`dev-verify` 只消费项目既有 `verify-*`（按变更对账 `Hit` 跑定向命令，`Gap`/`Stale` 现场补实测，并在末尾提出沉淀建议），绝不自动改写项目验证资产；创建或系统维护 `verify-*` 与 `verify-formal-*` 分别交由用户显式调用 `dev-verify-author` 与 `dev-formal-verify-author`。
- **与 `agent-subagent` 的裁决优先级**：所有候选池均服从基座裁决——任务明确禁外发最高，`agent-subagent` 的 `routingMode: "native-only"` 全局拦截所有外部候选池成员；包括本机 `generic` 在内的全部 8 个本机目标均完整保留池内外部执行器，仅在任务禁外发或 `native-only` 剥离外部条目导致 `strict` 池受损时按基座规则回落 `prefer` 防死锁。
- **账本读写与审批边界**：
  - `.dev-workflows/backlog.md` 统一落主工作树根（含 linked worktree），常规开发启动**零读取**；仅 `dev-workflow`（全量 5 类整理/复盘或点名 `ID`）、`dev-implement`（点名 `ID`）、`dev-retro`、`dev-guard-author` 与验证作者入口按需读取。
  - 显式启用自动记卡的写入型开发收口在安全条件（账本已被忽略，或确认为非 Git 目录且账本已存在，且未涉及必过门禁失败）下由主会话免确认直记并附分档回执；Git 状态不明、只读/未授权入口及未忽略 Git 仓（含已跟踪账本）均须写前确认，独立子代理严禁写账本，严禁改动 `.gitignore`。
  - `backlog`/`retro` 路线、`dev-retro` 与 `dev-guard-author` 维护模式阶段 1 严格只读暂停（高风险复盘项呈现前打包独立复核）；命中专用手动入口（`dev-guard-author`、`audit-agent-content`、`dev-verify-author`、`dev-formal-verify-author` 或 `reflect-agent-skill`）时仅提示手动切换，**绝不宣称自动静默拉起**。
- **可写一手 Skill 与插件缓存红线**：复盘或分诊获批后直修当前仓可写一手 Skill 源码的事实纠偏、等义去重或行为等价代码下沉（仅严重冲突可单列待拍板经单项批准止血），**严禁原地修改已安装插件缓存、宿主/AW 托管安装输出与构建产物**；常规行为规则演进、批处理重构或仅见只读缓存副本时，按职责切入依赖插件 `agent-skill-toolkit` 的手动入口 `reflect-agent-skill`（只读缓存须先提供权威源码路径或确认复制到本地覆盖目录）。
- **只读、过程目录与 Git 底线**：`dev-research`、`dev-design`、`dev-review` 与自动收口中的独立 `dev-verify` 严守不改产品源码；未入 Git 追踪的 `.dev-workflows/<task>/` 过程目录与 `.dev-workflows/backlog.md` 默认锚定主工作树根且不自动 `git add`/提交（过程目录遇沙箱禁写可显式降级 `<wt>` 并在交付时提醒删树前回迁，账本永不在 `<wt>` 另建副本）；实施中绝不自动 `git push` 或建 PR，远端推送与 PR 创建/更新由用户显式调用 `dev-pr` 经预览确认后执行。

## 常见故障排错

| 症状 | 根因 | 核查与处理 |
| --- | --- | --- |
| 配置 `verifyPool` / `reviewPool` / `adversarialReviewPool` 时外部执行器 `key` 校验不通过 | 跨插件 `valueRef` 找不到上游已保存 `key` | 先查 `aw plugin config get <source/agent-subagent> subagentCommands --json`，确认已保存对应 `key`（且非未保存草稿） |
| 改完 `verifyPool` / `reviewPool` / `adversarialReviewPool` 但审查或验证仍沿用旧路由 | 保存后未 `apply`，或 `agent-subagent` 未同步 | 执行 `aw plugin config apply <source/dev-workflow>`；若片段渲染报错，先同步 `agent-subagent` |
| 候选池配了外部执行器却始终只走宿主原生 | 基座开启全局禁外发，或修改候选池后尚未 `apply` | 检查 `aw plugin config get <source/agent-subagent> routingMode --json` 是否为 `"native-only"`，并确认已执行 `aw plugin config apply <source/dev-workflow>` |
| `dev-review` 升级独立边界实测时无可用候选 | `adversarialReviewPool`（或回退的 `reviewPool`）`scope: "strict"` 且全部条目填了互斥 `useWhen`（或对应执行器不可用） | 放宽为 `"prefer"`，单独配置 `adversarialReviewPool`，或补充留空 `useWhen` 的异构候选 |
| 日常对话未自动触发 `dev-workflow` / `dev-research` / `dev-design` / `dev-implement` / `dev-retro` / `dev-guard-author` / `dev-pr`，或找不到 `dev-backlog` | 主流程、只读调研、PR 交付、复盘与资产维护入口按设计关闭了模型隐式调用，且本插件不设独立 `dev-backlog` | 提示用户显式调用（如 `$dev-workflow`、`$dev-research`、`$dev-pr`、`$dev-workflow 整理 backlog`、`$dev-retro`、`$dev-guard-author` 或 `/dev-workflow:dev-design`） |
