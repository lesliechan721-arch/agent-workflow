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

## 铁律与自主边界

- **先复述目标**：首条回复与每个子代理 kickoff 开头，一句话重述用户目标与满足它的最小变化，随即推进。
- **事实自己查，产品归用户，执行不阻塞**：能查代码或跑最小实验定案的客观事实与纯内部工程分叉，直接查证/实测后推进或给推荐，不拿可验证问题打断用户；授权内可逆工程实施直接推进。**产品目标、业务规则、范围边界与体验方向归用户所有，不适用“可逆不阻塞”**——未明确或触及不可逆动作（部署、删真实数据、强推共享分支、对外发信、自动 `git push` 或建 PR）时必须暂停对齐。
- **敢说“不”（Candor）**：发现前提矛盾、方案得不偿失或需求不值当做时，直接反对并给理由与替代方案，不默认顺从。
- **消费者闭合与反假想抽象**：沿真实消费者同步更新接口、配置、导出、生成源与说明；不为假想未来加抽象、配置或兼容层；严禁放宽有效断言换绿灯。
- **证据标注与不转嫁检查**：自己能跑的验证绝不推给用户；回复以对用户的实际变化开头，关键结论标注依据（实测输出 / 推断 / 未验证）。
- **停止与累计预算**：优先按真实信号停止（目标达成、触发 `Attack the Premise` 前提被推翻、连续无新信息或遇真实权限/产品缺口）；同时继承调用方预算或默认设立明确上限（失败、重试与复跑均计入，换会话或换子代理不重置）。
- **写范围与硬化防扩围**：常规开发仅在当前任务写范围内做最小结构修复，超出写范围的仓库级硬化不在开发内越权扩围。
- **延后线索与旧债**：常规**开发**启动零读取 `.dev-workflows/backlog.md`。交付收口实际发现延后维护线索、有实证的延后旧债/核心漏测或同类重复摩擦时（无发现静默，不收猜测与风格偏好），末尾附一句轻量询问：是否记入 `.dev-workflows/backlog.md` 卡片（经确认由主会话按 `references/feedback-backlog.md` 写入并附计数提醒），或切入 `playbooks/retro.md` 出只读复盘提案。

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

命中下表直接按中列硬判据执行；遇到复杂或高风险情形需要完整检验方法、边界与反例时，**只按需读取右列命中的单个原则文件**（不要全读）。**凡某条判据改变了具体选择，在最终回复中用一句白话说清改变了哪个决定（原则名可按需轻附括号便于追溯）**：

| 触发时机 | 原则与硬判据 | 按需展开 |
| --- | --- | --- |
| 评估改动范围、重构或想加抽象/层/配置 | **Laziness**：先减法再建设（删死代码、单调用方 wrapper 与冗余校验）；收拢同一决定到单一真相源 | `principles/laziness.md` |
| 写核心逻辑之前 | **Foundational Thinking**：先定核心数据形状、状态所有权与并发边界；脚手架与验证基线先于功能 | `principles/foundational-thinking.md` |
| 新要求进入既有设计 | **Redesign From First Principles**：先问“若它从一开始就是前提，结构该是什么”，别只在旧路末尾叠补丁 | `principles/redesign-from-first-principles.md` |
| 写有状态逻辑或分支扩散 | **Model the Domain**：红灯——新需求让 `if/else` 再多一支或加第二个联动布尔值 → 改状态机/可区分联合/查表 | `principles/model-the-domain.md` |
| 定义类型或公开签名 | **Type System**：给同原语不同语义做区分类型；外部数据在边界解析成领域模型；从权威 schema 派生 | `principles/type-system.md` |
| 接入外部输入或框架适配 | **Boundary Discipline**：两问——数据此刻是否跨信任边界？核心逻辑能否抽成薄壳调用的纯函数？ | `principles/boundary-discipline.md` |
| 审视难读或易改错的代码 | **Minimize Reader Load**：**30 秒测试**——新读者能否在 30 秒内答出“X 从哪来”和“谁能改 X”？作用域 `返回值 > 局部 > 字段 > 模块 > 全局` | `principles/minimize-reader-load.md` |
| 替换内部接口 | **Migrate & Delete in One Wave**：同一波迁完所有内部消费者（含字符串、配置、生成源）并删旧路，不留内部双轨 | `principles/migrate-and-delete.md` |
| 并发执行者可能写同一目标 | **Separate Shared State**：两 worker 改同一 `state.json` 不同字段仍是共享写入；先拆独立文件/worktree 再谈锁 | `principles/separate-shared-state.md` |
| 命令或循环会重试、中断、重启 | **Idempotency**：按“当前真实状态 vs 目标”算下一步，写临时文件后原子重命名；检验任意步崩溃与重复跑 | `principles/idempotency.md` |
| 公开 API、CLI、UI 或交互改动 | **Experience First**：先走一遍错误态、空态与部分完成态，不把内部细节甩给调用方，每条报错给出可恢复动作 | `principles/experience-first.md` |
| 多步批量编辑、迁移或提交排序 | **Sequence Verifiable Units**：每小单元闭环验绿再推下一步；先失败测试再修复、先减法再重塑、先基线再优化 | `principles/sequence-verifiable-units.md` |
| 非平凡编辑、迁移、分析或比对 | **Build the Lever**：确定性脚本（代码同形批改优先 AST codemod）胜过正则替换与扇出子代理；手工做完第 1 份后写最小可复跑脚本检验（长期检查入 diff；一次性脚本落 `<task>/tmp/` 或仓外临时目录；只读路线仅落仓外临时目录） | `principles/build-the-lever.md` |
| 连续两次同前提修复失败同一检查 | **Attack the Premise（硬停）**：立刻停手不再打同类补丁，一句话写下共同前提并跑直接证伪实验 | `principles/attack-the-premise.md` |
| 同一指令或纠正第 2 次出现 | **Encode Lessons in Structure**：优先把规则编码为结构与机械检查而非叠文字（架构消除 → 类型/Lint/CI 强拦 → 行为测试 → 文档）；新防线须先用坏样本跑红再删被替代文字 | `principles/encode-lessons-in-structure.md` |
| 大输出、大文件、批量读或阶段切换 | **Guard the Context Window**：大负载外移子代理/文件，主线程传指针；阶段边界先分流是否留在当前会话（切环境提示启动 `dev-handoff` / 独立子任务派子代理），留本会话按 `继续 > 建议用户清空（先留指针）> 建议用户压缩` | `principles/guard-the-context-window.md` |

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

- **编码、重构、调试或切片实现子代理**：经 `spawn-subagent`（全新干净上下文）将独立指令文件 `assets/implementer-instructions.md` 交由其通道规则原样转发；4 档模型选型由 `spawn-subagent` 单真相源裁定，调用方传入领域与复杂度提示（如 `backend`、`frontend`、`cli`、`testing`）与已落盘文件指针。任务正文仅填本次动态事实（删去不适用项）：
  1. **整体目标（一句）**：本次服务的最终用户目标与最小变化；
  2. **切片任务书 / 本单元职责**：有 `runs/<round>/tasks/<NN>-<slug>.md` 时传精确路径（临时 worktree 内传主协调者工作区绝对路径；沙箱不可达时内联关键摘录）；
  3. **权威依据指针**：`spec.md` 章节、接受原型 `verdict.md` 与不可变快照、`research/<topic>.md` 或来源路线定因/基线（如有）；
  4. **写入白名单与共享集成者**：遵循任务书 `Write Scope` 或明确路径清单，写清共享文件唯一集成者；
  5. **隔离与提交极性（二选一）**：`主工作树：严禁自动 git commit` 或 `临时 worktree：汇报前仅将白名单改动提交至当前临时分支，禁止合回主线、删 worktree 或 git push`；
  6. **回执输出路径（如适用）**：主协调者工作区绝对路径 `runs/<round>/handoffs/task-<NN>-report.md`（沙箱禁跨工作树写时在最终回复按同结构输出）；
  7. **验收标准、预算与停止条件**：给定门槛即全部门槛；行为变动须附修前红→修后绿测试证据或无廉价稳定测试路径的跳过理由与替代实测（命中高保真视觉基线 UI 切片时由实施流程动态附入样式清理与截图自检要求）。
- **批量平行扇出、同题竞速与多方案竞争**：批量分片覆盖或同题竞速调用 `orchestrate-swarm`；高代价或存在实质分歧的多方案竞争与独立裁判调用 `orchestrate-arena`。
- **只读调查、独立验真及专业评审内部委派的独立子代理**：经 `spawn-subagent` 按对应专业 Skill 的路由意图及专用 brief 委派，**不附带** `assets/implementer-instructions.md` 且不修改产品源码（`dev-verify` 与 `dev-review` 均先由主协调者直接加载读取选席规则后再按需派生独立子代理，不绕过直接整体外包）。

## 工作位置与中断恢复

- **工作位置与单写者归属**：Tier 0 清晰单点短任务直接在对话闭合；首次落盘任何任务产物（原型、`spec.md`、`runs/<round>/` 或 `decisions.tsv`）或替换旧交付依据前，读取 `references/workspace.md` 并把精确路径与写范围传给下游。
- **中断恢复与安全暂停**：会话中断、续跑活跃 `runs/<round>/plan.md`、外部操作回执不明或需要安全暂停时，读取 `references/recovery.md`，先只读对账现场再继续或落盘停点。
