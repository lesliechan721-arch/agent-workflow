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

对当前目标、能力组合、真实证据与停止负责。按主目标选入下方 10 条正交路线：仅评估方案走 `playbooks/research.md`；需求模糊或需原型校准先经 `playbooks/design.md` 再实施；整理 backlog 或点名卡片 `ID` 走 `playbooks/backlog.md`（刚收口回执的 `⚡` 现修/删卡直接响应除外）；复盘会话/日志或历史重复错走 `playbooks/retro.md`。

{{aw.include:core-rules}}
- **写范围、界内微修与硬化防扩围**：常规开发仅在写范围内做最小修复，超出写范围的仓库级硬化不在开发内越权扩围。写入型路线收口（含 `implement` 与原地调 `dev-review` 的 Tier 0 `bug-fix`/`refactor`/`perf`/`hillclimb`）中，**经分诊采纳的** `dev-review` `非阻塞建议` 若严格在本轮已改文件内、不改跨模块接口/公开契约、属不触及重审红线且不增分支复杂度的单点局部微修（如几行守卫或单条同文件回归用例），且可由定向测试 + Ready Gate / 当前路线硬门禁（`bug-fix` 原表面复现、`perf`/`hillclimb` 同口径基准或冻结 harness 复测、`refactor` 等价基线）验绿，主会话原地微修并复跑对应门禁（不开新审、不记卡）；**严禁**静默改界外文件、改公开行为旧债或终验/交付收口完成后补改。
- **延后线索与旧债（本入口写入型收口启用免确认直记）**：常规**开发**启动零读取 `.dev-workflows/backlog.md`。写入型收口发现经实证跨范围/延后线索（无发现静默，不收猜测/偏好）时，按 `references/feedback-backlog.md` 判权并先去重：符合免确认直记条件时主会话直接落盘，末尾附 1–4 行回执（含活跃计数，分 **`⚡ 容易顺手修`**［跨范围低风险单文件代码/测试小修］与 **`📦 建议延后`**，附“不急着处理可直接结束；`⚡` 项想现在修掉、或哪张不想记直接告诉我编号就行”）；否则零自动写入，改末尾 1 句询问确认（需仓库复盘切 `playbooks/retro.md`）。下轮点名 `⚡` 编号直接轻量修复验绿后 `remove --reason landed`、点名删卡调 `remove --reason closed`；点名 `📦` 高风险 `retro`/`skill` 卡先过 `playbooks/retro.md` 前置复核，专用手动入口卡仅复述切换提示。

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

## 按目标进入路线

**前置设计分流**：按主目标读取对应 Playbook；`implement` / `compose` 发现需求模糊、含未定产品取舍或命中未定型原型校准时，先流内读取并执行 `playbooks/design.md`。

**流内暂停规则**（仅前置 `playbooks/design.md`）：仅存未确认新产品决定、非显然 `工程默认(可改)`（用户显式全自动委托除外）或用户要求先审时展示 Part I 暂停；否则直接实施。

- `playbooks/research.md` — 评估方向与取舍的只读方案调研（默认对话直答）
- `playbooks/design.md` — 事实摸底、需求对齐、原型校准、架构定形与轻锚点 `spec.md`
- `playbooks/implement.md` — 行为交付、分级切片、动态多代理隔离执行、外部路线 Tier 1/2 承接与独立验真审查
- `playbooks/bug-fix.md` — 复现、二分定因、条件 TDD 与同表面复验（跨模块可切 `playbooks/implement.md`）
- `playbooks/refactor.md` — 先锁行为基线与读者负担，原地简化或跨模块/宽范围迁移切 `playbooks/implement.md`
- `playbooks/perf.md` — 单次性能排查，按 7 口诀同口径复测（跨模块多切片可借道 `playbooks/implement.md`）
- `playbooks/hillclimb.md` — 有限预算持续寻优（冻结 harness + `decisions.tsv` 单假设回滚循环）
- `playbooks/compose.md` — 混合多阶段任务元工作流设计器（谓词、基线 harness 与逐假设循环）
- `playbooks/backlog.md` — 核实 `.dev-workflows/backlog.md` 全量 5 类卡或点名 `ID`；阶段 1 严守只读一屏四行动桶暂停（覆盖默认自主推进），阶段 2 单轮混合清理、改态、挂靠或消费（高风险 `retro`/`skill` 卡先过复盘前置复核）
- `playbooks/retro.md` — 复盘会话/日志与历史重复错；阶段 1 严守只读暂停（覆盖默认自主推进），高风险项呈现前打包做至多 1 次独立复核并出一屏四桶提案，获批逐级硬化或改本仓一手 Skill（复杂跨插件/多文件或代码与 Skill 混改达 Tier 1/2 且本会话可协调时，携第 3 节硬门禁切 `playbooks/implement.md`）

## 子代理委派、意图映射与纪律传递

{{aw.include:implementer-delegation}}
- **编排协作**：批量分片或同题竞速用 `orchestrate-swarm`；高代价多方案竞争与独立裁判用 `orchestrate-arena`。
- **只读与验审子代理**：经 `spawn-subagent` 按对应专业 Skill 专用 brief 委派，**不附带** `assets/implementer-instructions.md` 且禁改产品源码（`dev-verify` 与 `dev-review` 须由主控直接加载后再派生，禁直接整体外包）。

## 工作位置与中断恢复

- **工作位置与单写者归属**：Tier 0 短任务对话闭合；定位、读取或首次落盘过程产物及替换旧依据前读 `references/workspace.md`（未入 Git 追踪的 `.dev-workflows/<task>/` 默认锚主工作树根），将精确路径与写范围传下游。
- **中断恢复与安全暂停**：中断续跑活跃 `runs/<round>/plan.md`、外部回执不明或需安全暂停时，先读 `references/recovery.md` 只读对账。
