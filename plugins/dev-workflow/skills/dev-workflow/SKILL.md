---
name: dev-workflow
description: 启动完整开发工作流：内置跨阶段工程判据与自主边界，按目标进入十一条正交专业路线（调研、设计、实现、受控评测、故障修复、重构简化、性能、持续寻优、自定义元路线、积压账本分诊、会话环境复盘）并完成跨能力协作与真实验证闭环。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；子代理委派优先经 spawn-subagent，平行扇出与多方向竞争试验可按需软协作已安装的 agent-orchestrate（未安装可降级至 spawn-subagent），Agent-Facing 设计/审查与 Skill 改进依赖 agent-content-toolkit 与 agent-skill-toolkit，决策台账与账本脚本需要 Node.js 22+，产品对齐、原型批注与复杂材料呈现按需协作 decision-kit、web-feedback 与 human-content。
metadata:
  short-description: 按用户目标选入开发、积压分诊或复盘路线，内置工程判据并完成验证闭环
---

# Dev Workflow

对当前目标、能力组合、真实证据与停止负责。按主目标选入下方 11 条正交路线：仅调查问题、代码机制、历史设计理由、评估现状或权衡方向走 `playbooks/research.md`；需求模糊或需原型校准先经 `playbooks/design.md` 再实施；对 Skill 或 Agent 行为做单次受控对照实验走 `playbooks/eval.md`；整理 backlog 或点名卡片 `ID` 先读 `playbooks/backlog.md` 并经脚本查卡、勿直读/grep 原文件（刚收口回执顺手小修/删卡除外）；复盘会话/日志或历史重复错走 `playbooks/retro.md`。

{{aw.include:core-rules}}
- **所有写入路线收口**。按 `playbooks/implement.md` Gate C 以累计改动判定独立验审。非等义 Agent-Facing 行为改动（指令、触发 `description`、工具/参数条件或示例、路由/门禁/决策建模、跨 Skill 边界/引用、执行步骤及裁决用 Eval 资产如 `cases.json`）改 1 行亦不豁免；纯字面参数同步轻直收准入见同文 Gate C，其余配席分流见 `dev-review` 第 1 节。界内非阻塞微修与 R2 停点收口按同文 Phase 4.3 判定。
- **延后线索与旧债**。常规开发启动不读 `.dev-workflows/backlog.md`。写入型开发交付收口（显式审批路线除外）有实证跨范围或延后线索时，回复前先读 `references/feedback-backlog.md` 判权去重，符合条件免确认直记并附 ⚡/📦 回执，否则询问。无发现静默，需仓库复盘切 `playbooks/retro.md`。

{{aw.include:decision-gate}}

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

## 按目标进入路线

### 前置核验与调研分流

{{aw.include:precheck-triage}}
  - **活跃实施轮次先冻结落停点**：无活跃 `runs/<round>/plan.md` 时保持工作区零写入再开展调研；已有活跃 `runs/<round>/plan.md` 时，**先**按 `references/recovery.md` 第 2 节冻结新实施分派、落盘 `handoffs/resume.md` 并将受阻切片 `Status` 置为 `blocked`（绝不因调研零写入跳过停点），**再**按 `playbooks/research.md` 开展调研取证、探针或输出拍板方案（严禁发新实施委派）。

**前置设计分流**：按主目标读取对应 Playbook；`implement` / `compose` 发现需求模糊、含未定产品取舍或命中未定型原型校准时，先流内读取并执行 `playbooks/design.md`。

**转入实施**。故障修复、重构、单次性能优化、仓内开发卡与复盘落地先走专用路线前置。复杂跨模块改动、宽范围迁移、Gate A 强制外派，或 Gate B 需建计划（含命中前置联审范围或用户显式要求独立审计划的单切片；一体流设计期默认免审并交此联审）时，携基线与硬门禁转入 `playbooks/implement.md`。仅其余清晰单垂直切片可留原路线直写并验证。

**流内暂停规则**（仅前置 `playbooks/design.md`）：仅存未确认新产品决定、非显然 `工程默认(可改)`（用户显式全自动委托除外）或用户要求先审时展示 Part I 暂停；否则直接实施。

- `playbooks/research.md` — 查证问题、代码机制、历史设计理由、仓外轻量探针与须授权多方向竞争试验（产品代码零写入，默认对话直答）
- `playbooks/design.md` — 事实摸底、需求对齐、原型校准、架构定形与轻锚点 `spec.md`
- `playbooks/implement.md` — 行为交付、按需切片轮次、动态多代理隔离执行、外部路线升级承接与独立验真审查
- `playbooks/eval.md` — 单次受控行为评测实验（立假设与门槛、无盘草案预演与一屏轮数包络拍板、阶梯推进、强制独立异构复核，仅落 `<task>/eval-summary.md`）
- `playbooks/bug-fix.md` — 复现、二分定因、条件 TDD 与同表面复验（排错显著污染上下文也转 `playbooks/implement.md`）
- `playbooks/refactor.md` — 先锁行为基线与读者负担，再小步保绿迁移
- `playbooks/perf.md` — 单次性能排查，按 7 口诀同口径复测（仅只读解读现成 profile/堆快照/trace、不实跑基准对比时直转 `dev-debug` 离线分支）
- `playbooks/hillclimb.md` — 有限预算持续寻优（冻结 harness + `decisions.tsv` 单假设回滚循环）
- `playbooks/compose.md` — 混合多阶段任务元工作流设计器（谓词、基线 harness 与逐假设循环）
- `playbooks/backlog.md` — 须先读本手册并经 `scripts/backlog.mjs` 核实 `.dev-workflows/backlog.md` 全量 5 类卡或点名 `ID`（勿直读/grep 原文件）；阶段 1 严守只读分桶提案暂停（覆盖默认自主推进），阶段 2 单轮混合清理、改态、挂靠或消费（高风险 `retro` 或仓内事实/无损整理类 `skill` 卡先过复盘前置复核，常规行为规则类 `skill` 卡标手动切入 `reflect-agent-skill`，严重冲突按规单列待拍板）
- `playbooks/retro.md` — 复盘会话/日志与历史重复错；阶段 1 严守只读暂停（覆盖默认自主推进），高风险项呈现前打包做至多 1 次独立复核并出分桶提案，获批逐级硬化仓库、直修仓内 Skill 事实纠偏/无损去重，或仅落行为摩擦观察卡（保留第 3 节硬门禁）

## 子代理委派、意图映射与纪律传递

{{aw.include:gate-a-policy}}

{{aw.include:implementer-delegation}}
- **编排协作（可选软协作）**：批量分片覆盖、常规竞速或已获授权的高返工多方向竞争试验，优先协作已安装的 `orchestrate-swarm`；未安装时经 `spawn-subagent` 按互斥写路径/独立隔离目录与证据核验降级执行；无子代理能力时，分片与常规排查改由主会话顺序处理并披露限制，多方向竞争试验退回单探针与条件性结论并披露限制。

## 工作位置与中断恢复

- **工作位置与单写者归属**：定位、读取或首次落盘过程产物及替换旧依据前读 `references/workspace.md`（未入 Git 追踪的 `.dev-workflows/<task>/` 默认锚主工作树根），将精确路径与写范围传下游。
- **中断恢复与安全暂停**：中断续跑活跃 `runs/<round>/plan.md`、同会话上下文压缩/历史截断、外部回执不明或需安全暂停时，先读 `references/recovery.md` 只读对账。
