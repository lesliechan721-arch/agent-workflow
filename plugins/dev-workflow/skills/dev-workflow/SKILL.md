---
name: dev-workflow
description: 启动完整开发工作流：内置跨阶段工程判据与自主边界，按目标进入十条正交专业路线（调研、设计、实现、故障修复、重构简化、性能、持续寻优、自定义元路线、积压账本分诊、会话环境复盘）并完成跨能力协作与真实验证闭环。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；子代理委派依赖可用的 spawn-subagent，平行扇出与多方案竞争按需协作 agent-orchestrate，Agent-Facing 设计/审查与本仓一手 Skill 改进依赖 agent-content-toolkit 与 agent-skill-toolkit，决策台账与账本脚本需要 Node.js 22+，产品对齐、原型批注与复杂材料呈现按需协作 decision-kit、web-feedback 与 human-content。
metadata:
  short-description: 按用户目标选入开发、积压分诊或复盘路线，内置工程判据并完成验证闭环
---

# Dev Workflow

对当前完整目标、能力组合、真实证据与停止负责。只想先评估方案、拿建议而不准备设计或编码时，先走 `playbooks/research.md`；产品规则清晰或已有确认 `spec.md`/issue 时直接进入实施；需求模糊、含未定产品取舍或命中未定型原型校准时，先经 `playbooks/design.md` 对齐定型，再进入实施与验证闭环；整理、核实 backlog 或点名特定卡片 `ID` 走 `playbooks/backlog.md`；复盘当前会话、显式日志或仓库历史重复错走 `playbooks/retro.md`。

{{aw.include:core-rules}}
- **写范围与硬化防扩围**：常规开发仅在当前任务写范围内做最小结构修复，超出写范围的仓库级硬化不在开发内越权扩围。
- **延后线索与旧债**：常规**开发**启动零读取 `.dev-workflows/backlog.md`。交付收口实际发现延后维护线索、有实证的延后旧债/核心漏测或同类重复摩擦时（无发现静默，不收猜测与风格偏好），末尾附一句轻量询问：是否记入 `.dev-workflows/backlog.md` 卡片（经确认由主会话按 `references/feedback-backlog.md` 写入并附计数提醒），或切入 `playbooks/retro.md` 出只读复盘提案。

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

## 按目标进入路线

**前置设计分流**：按主目标读取对应 Playbook；`implement` / `compose` 发现需求模糊、含未定产品取舍或命中未定型原型校准时，先流内读取并执行 `playbooks/design.md`。

**流内暂停规则**（仅适用前置设计 `playbooks/design.md`）：仅当存在尚未获用户确认的新产品决定、非显然的 `工程默认(可改)` 或用户主动要求先审时，展示 Part I 暂停待确认；全部产品语义已确认或用户显式全自动委托时直接继续实施。

- `playbooks/research.md` — 评估方向与取舍、暂不设计或编码时的只读方案调研（默认仅对话直答，按需留档）
- `playbooks/design.md` — 事实摸底、需求对齐与原型校准、架构与测试接缝、轻锚点 `spec.md` 落盘（单独停在设计，或作为实施前置设计阶段）
- `playbooks/implement.md` — 新增或改变用户行为、多单元切片交付及外部路线 Tier 1/2 升级承接：就绪与恢复闸门、Tier 0/1/2 分级切片、Frontier 动态多代理按需隔离执行及独立验真审查
- `playbooks/bug-fix.md` — 亲手复现、二分锁定根因、条件 TDD 与同表面复验（跨模块大修可按规模切入 `playbooks/implement.md`）
- `playbooks/refactor.md` — 先锁行为基线与读者负担，再按规模原地小步简化或（跨模块重构与宽范围 `expand → migrate batches → contract` 机械迁移达 Tier 1/2）携等价与降负门禁切入 `playbooks/implement.md`
- `playbooks/perf.md` — 单次性能瓶颈排查，按 7 条性能口诀同口径复测（罕见跨模块多切片方案可借道 `playbooks/implement.md`）
- `playbooks/hillclimb.md` — 有限预算内持续寻优（冻结 harness + `decisions.tsv`，保持独立假设-测量-回滚循环）
- `playbooks/compose.md` — 无匹配单一路线或显式只要先设计多阶段混合路线时的元工作流设计器（可证伪谓词、相称严谨度、改前基线 harness 与逐假设实验循环）
- `playbooks/backlog.md` — 核实 `.dev-workflows/backlog.md` 全量 5 类双态卡片或点名的指定卡片 `ID`，阶段 1 严守只读三组汇报并暂停（覆盖默认自主推进条款），阶段 2 单轮混合批准清理、挂靠或按规模就地切入对应路线执行
- `playbooks/retro.md` — 复盘当前会话/显式日志与仓库历史重复错，阶段 1 严守只读分级提案并暂停（覆盖默认自主推进条款），获批后逐级硬化仓库或落地本仓一手 Skill 改进并验证（本入口复杂改动路由：阶段 2 获批跨插件/多文件或代码与 Skill 混改达 Tier 1/2 且本会话可承接协调时，携第 3 节硬门禁切入 `playbooks/implement.md` 完成交付、校验与删卡）

## 子代理委派、意图映射与纪律传递

{{aw.include:implementer-delegation}}
- **批量平行扇出、同题竞速与多方案竞争**：批量分片覆盖或同题竞速调用 `orchestrate-swarm`；高代价或存在实质分歧的多方案竞争与独立裁判调用 `orchestrate-arena`。
- **只读调查、独立验真及专业评审内部委派的独立子代理**：经 `spawn-subagent` 按对应专业 Skill 的路由意图及专用 brief 委派，**不附带** `assets/implementer-instructions.md` 且不修改产品源码（`dev-verify` 与 `dev-review` 均先由主协调者直接加载读取选席规则后再按需派生独立子代理，不绕过直接整体外包）。

## 工作位置与中断恢复

- **工作位置与单写者归属**：Tier 0 清晰单点短任务直接在对话闭合；首次落盘任何任务产物（原型、`spec.md`、`runs/<round>/` 或 `decisions.tsv`）或替换旧交付依据前，读取 `references/workspace.md` 并把精确路径与写范围传给下游。
- **中断恢复与安全暂停**：会话中断、续跑活跃 `runs/<round>/plan.md`、外部操作回执不明或需要安全暂停时，读取 `references/recovery.md`，先只读对账现场再继续或落盘停点。
