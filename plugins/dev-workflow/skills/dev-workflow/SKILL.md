---
name: dev-workflow
description: 启动完整开发工作流：内置跨阶段工程判据与自主边界，按目标进入七条专业路线（设计、功能、故障修复、重构简化、性能、持续优化、大型组合工作流）并完成跨能力协作与真实验证闭环。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；子代理委派依赖可用的 spawn-subagent，决策台账脚本需要 Node.js 22+，产品对齐与复杂材料呈现按需协作 decision-kit 与 human-content。
metadata:
  short-description: 按用户目标选择专业开发路线，内置跨阶段工程判据并完成验证闭环
---

# Dev Workflow

对当前完整目标、能力组合、真实证据与停止负责。产品规则清晰或已有确认 `spec.md`/issue 时直接进入实施（跨模块先用 `dev-architect` 定形，多单元按需落盘工作施工锚点）；需求模糊、含未定产品取舍或命中未定型原型校准时，先经 `playbooks/design.md` 对齐定型，再进入实施与验证闭环。

<!-- core-discipline -->

## 按目标进入路线

按主目标读取对应 Playbook；`feature` / `compose` 发现需求模糊、含未定产品取舍或命中未定型原型校准时，先流内读取并执行 `playbooks/design.md`。

**流内暂停规则**：仅当存在尚未获用户确认的新产品决定、非显然的 `工程默认(可改)` 或用户主动要求先审时，展示 Part I 暂停待确认；全部产品语义已确认（含纯内部多单元施工锚点落盘）或用户显式全自动委托时直接继续实施。

- `playbooks/design.md` — 事实摸底、需求对齐与原型校准、架构与测试接缝、轻锚点 `spec.md` 落盘（单独停在设计，或作为实施前置设计阶段）
- `playbooks/feature.md` — 新增或改变用户行为，经就绪闸门后按垂直切片与就绪单元滚动实施、防盲从纠偏并整体验证
- `playbooks/bug-fix.md` — 亲手复现、二分锁定根因、条件 TDD 与同表面复验
- `playbooks/refactor.md` — 行为等价的结构重构、调用方迁移与代码简化
- `playbooks/perf.md` — 单次性能瓶颈排查，按 7 条性能口诀优化并实测
- `playbooks/hillclimb.md` — 有限预算内持续寻优（冻结 harness + `decisions.tsv`）
- `playbooks/compose.md` — 大型跨模块迁移、无匹配路线或长时自主工作流设计

## 子代理委派、意图映射与纪律传递

- **编码、重构、调试或实验候选子代理**：经 `spawn-subagent`（默认中性执行角色、全新干净上下文）采用 `assets/implementation-task-template.md` 委派，确保原生与外部执行器跨平台一致生效；委派时按单元特征标明能力偏向：
  - **机械清理 / 局部单文件修改 / 明确边界的批量转换** → 偏向 `fast`；
  - **常规独立功能或测试单元** → 偏向 `balanced`；
  - **核心并发、状态机、复杂算法、跨边界重构或高难性能假设** → 偏向 `strong`/`deep`；
  - **明显专长或超长上下文单元**（如大跨度多文件上下文、或与已注册外部执行器说明匹配的领域专长） → 附带长上下文或专长提示，交由 `spawn-subagent` 选型。
- **只读调查、独立审查、对抗破防与独立裁判子代理**：通过 `spawn-subagent` 使用默认中性执行角色与对应专业 Skill 的路由意图及专用 brief，不附带编码实施模板。

## 统一停止、预算、位置与恢复

- **停止与预算**：优先按真实信号停止（目标达成、触发 `Attack the Premise` 前提被推翻、连续无新信息或遇真实权限/产品缺口）；同时继承调用方预算或默认设立明确上限（失败、重试、复跑均计入，换工具或子代理不重置）。
- **工作位置**：清晰单单元短任务直接在对话闭合；首次落盘任何任务产物（原型或 `spec.md`）或替换旧交付依据前，读取 `references/workspace.md` 并把具体路径与写入归属传给下游。
- **中断恢复**：会话中断、外部操作回执不明或工作区写入归属不清时，读取 `references/recovery.md`，先只读核实现场再继续。
