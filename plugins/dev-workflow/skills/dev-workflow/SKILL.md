---
name: dev-workflow
description: 启动完整开发工作流：内置跨阶段工程判据与自主边界，按目标进入十一条正交专业路线（调研、设计、实现、受控评测、故障修复、重构简化、性能、持续寻优、自定义元路线、积压账本分诊、会话环境复盘）并完成跨能力协作与真实验证闭环。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；子代理委派优先经 spawn-subagent，平行扇出与多方案竞争按需协作 agent-orchestrate，Agent-Facing 设计/审查与本仓一手 Skill 改进依赖 agent-content-toolkit 与 agent-skill-toolkit，决策台账与账本脚本需要 Node.js 22+，产品对齐、原型批注与复杂材料呈现按需协作 decision-kit、web-feedback 与 human-content。
metadata:
  short-description: 按用户目标选入开发、积压分诊或复盘路线，内置工程判据并完成验证闭环
---

# Dev Workflow

对当前目标、能力组合、真实证据与停止负责。按主目标选入下方 11 条正交路线：仅调查问题、代码机制、历史设计理由、评估现状或权衡方向走 `playbooks/research.md`；需求模糊或需原型校准先经 `playbooks/design.md` 再实施；对 Skill 或 Agent 行为做单次受控对照实验走 `playbooks/eval.md`；整理 backlog 或点名卡片 `ID` 走 `playbooks/backlog.md`（刚收口回执的顺手小修/删卡直接响应除外）；复盘会话/日志或历史重复错走 `playbooks/retro.md`。

## 铁律与自主边界

- **先复述目标**：首条回复与每个子代理 kickoff 开头，一句话重述用户目标与满足它的最小变化，随即推进。
- **事实自己查，执行不阻塞**：能查代码或跑最小实验定案的客观事实与纯内部工程分叉，直接查证/实测后推进或给推荐，不拿可验证问题打断用户；授权内可逆工程实施直接推进。
- **产品边界与不可逆动作立即暂停**：**产品目标、业务规则、范围边界与体验方向归用户所有，不适用“可逆不阻塞”**。未明确或触及不可逆动作（部署、删真实数据、强推共享分支、对外发信、自动 `git push` 或建 PR）时必须按拍板停点规则立即暂停对齐，直到收到含用户实际选择或文字的答复（空回执、已发送提示、超时或默认值不算）；开工前未决对齐零工作区写入，已开工轮次按恢复协议仅保存停点文件（产品代码零写入），用户显式全权委托或已知情的原型校准按设计流程处理。
- **敢说“不”（Candor）**：目标与痛点归用户，但双方提出的归因、解法与落点只作待检假设。推荐、删改或定架构落点前，先查能推翻它的一手事实、消费者与更简替代；前提不成立或得不偿失时直接反对并给理由，不顺从诱导。
- **消费者闭合与反假想抽象**：沿真实消费者同步更新接口、配置、导出、生成源与说明；不为假想未来加抽象、配置或兼容层；严禁放宽有效断言换绿灯。
- **证据标注与不转嫁检查**：自己能跑的验证绝不推给用户；回复以对用户的实际变化开头，关键结论标注依据（实测输出 / 推断 / 未验证）。
- **停止与累计预算**：优先按真实信号停止（目标达成、触发 `Attack the Premise` 前提被推翻、连续无新信息或遇真实权限/产品缺口）；同时继承调用方预算或默认设立明确上限（失败、重试与复跑均计入，换会话或换子代理不重置）。
- **所有写入路线**。只在获准范围内做最小修复，禁静默改界外文件、公开旧债或收口后补改。在 Git 仓动笔前核对 `git status` 与暂存区，非 Git 目录核对目标文件现状。拟改文件含无关脏改动时零写入，先请用户确认隔离方式。用户要求先审或续跑时，先只读核对审批状态、已有产物和副作用。
- **共享集成工作区**严禁自动 `git commit`。回滚仅精确撤回本轮自有改动，禁广域 `git restore`、`git reset`、`git checkout` 或 `git stash` 覆盖或移走无关改动。
- **所有写入路线收口**。按 `playbooks/implement.md` Gate C 以累计改动判定独立验审。非等义机械修正的 Agent-Facing 内容（指令、触发 `description`、工具/参数启用条件或示例、路由/门禁、跨 Skill 边界/引用，以及裁决用 Eval 用例/fixture/Oracle，如 `cases.json`）哪怕只有 1 行也不豁免。界内非阻塞微修按同文 Phase 4.3 判定并复验。
- **延后线索与旧债**。常规开发启动不读 `.dev-workflows/backlog.md`。写入型开发交付收口（显式审批路线除外）有实证跨范围或延后线索时，回复前先读 `references/feedback-backlog.md` 判权去重，符合条件免确认直记并附 ⚡/📦 回执，否则询问。无发现静默，需仓库复盘切 `playbooks/retro.md`。

## 拍板停点表达

- 仅约束人读表达，绝不覆写各路线授权边界；拍板与推荐前置或单列，明细留待展开。
- 代号、方案或实验简称本条首现按 `白话（代号）` 释义；压缩后先读落盘原文，不凭摘要猜。
- 讲清痛点与选择后果；有依据必给推荐、理由与反转条件，仅对称偏好列分水岭问句。
- 写清“按推荐”改哪些、哪些不动，支持自然中文，不造组合口令。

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

**转入实施**。故障修复、重构、单次性能优化、仓内开发卡与复盘落地先走专用路线前置。复杂跨模块改动、宽范围迁移、Gate A 强制外派或 Gate B 需建计划时，携基线与硬门禁转 `playbooks/implement.md`。无已审规格覆盖的高影响 Agent-Facing（AF）或裁决型 Eval 改动，单切片也须转入。仅其余清晰单垂直切片可留原路线直写并验证。

**流内暂停规则**（仅前置 `playbooks/design.md`）：仅存未确认新产品决定、非显然 `工程默认(可改)`（用户显式全自动委托除外）或用户要求先审时展示 Part I 暂停；否则直接实施。

- `playbooks/research.md` — 查证问题、代码机制、历史设计理由、评估现状与方向取舍的只读调研（默认对话直答）
- `playbooks/design.md` — 事实摸底、需求对齐、原型校准、架构定形与轻锚点 `spec.md`
- `playbooks/implement.md` — 行为交付、按需切片轮次、动态多代理隔离执行、外部路线升级承接与独立验真审查
- `playbooks/eval.md` — 单次受控行为评测实验（立假设与门槛、无盘草案预演与一屏轮数包络拍板、阶梯推进、强制独立异构复核，仅落 `<task>/eval-summary.md`）
- `playbooks/bug-fix.md` — 复现、二分定因、条件 TDD 与同表面复验（排错显著污染上下文也转 `playbooks/implement.md`）
- `playbooks/refactor.md` — 先锁行为基线与读者负担，再小步保绿迁移
- `playbooks/perf.md` — 单次性能排查，按 7 口诀同口径复测（仅只读解读现成 profile/堆快照/trace、不实跑基准对比时直转 `dev-debug` 离线分支）
- `playbooks/hillclimb.md` — 有限预算持续寻优（冻结 harness + `decisions.tsv` 单假设回滚循环）
- `playbooks/compose.md` — 混合多阶段任务元工作流设计器（谓词、基线 harness 与逐假设循环）
- `playbooks/backlog.md` — 核实 `.dev-workflows/backlog.md` 全量 5 类卡或点名 `ID`；阶段 1 严守只读分桶提案暂停（覆盖默认自主推进），阶段 2 单轮混合清理、改态、挂靠或消费（高风险 `retro`/`skill` 卡先过复盘前置复核）
- `playbooks/retro.md` — 复盘会话/日志与历史重复错；阶段 1 严守只读暂停（覆盖默认自主推进），高风险项呈现前打包做至多 1 次独立复核并出分桶提案，获批逐级硬化或改本仓一手 Skill（保留第 3 节硬门禁）

## 子代理委派、意图映射与纪律传递

**Gate A · 任一命中须外派干净上下文实现者**（含单切片）

- 多个独立验收切片或并行写。
- 复杂的跨模块契约或耦合改动，或引入/改写跨 `await`/跨进程共享状态、锁/租约、状态机、异步取消或安全边界，哪怕只改几行。
- 长链排查、多轮争议或已证伪假设明显污染主控上下文。
- 同一缺陷修后未解或前提被推翻。同前提连败两次先硬停证伪。

Phase 4 `阻塞` 只按本次待修单元重判，跨多文件修核心阻塞也须外派。换会话只重判未 `verified` 工作。

**其余清晰单垂直切片默认主控直写**，含已定位且无新机制的单点阻塞、既定契约机械同步。需隔离重型探索或读写可串行外派。强制外派仅因通道不可用、委派失败（附报错）或用户明示直做才由主控接手并披露限制。

直写须补先红后绿行为测试并在真实表面自测。纯文档或无廉价稳定测试路径须说明理由并做替代实测。独立验审另按 Gate C / `dev-review` 判定。Agent-Facing 新规则或分支由独立审查或 R2 把关，本身不强制外派实现。严禁以作者自查冒充独立验审。

**委派通道**。实现、重构、调试优先经 `spawn-subagent` 原样转发 `assets/implementer-instructions.md`，由其按领域与复杂度分 4 档路由原生或外部执行器。未安装则用可用的原生子代理，提示开头要求先通读该文件（附绝对路径，不可达则原样内联全文）。

**实现任务正文**只填适用项。传任务目录绝对路径，沙箱不可达则内联关键摘录。

1. 一句话写用户目标与最小变化。
2. 传 `runs/<round>/tasks/<NN>-<slug>.md`，未建则直述单元职责。
3. **权威依据**含 `spec.md` 章节（显式或已追踪仓内规格用集成工作区绝对路径）、接受原型 `verdict.md` 与不可变快照、`research/<topic>.md` 或来源定因/基线。`runs/<round>/plan.md` 已建时必传（沙箱不可达则内联相关契约与他片写范围）。转述时保留用户确认与工程基线的来源区别。阻塞修复传 `evidence/` 审查报告与失效探针路径（如有）。
4. 任务书 `Write Scope` 或路径白名单（改契约先检索全仓消费者；串行干净独立子目录优先按子目录授权，点明核心目标文件并列禁改项），明确共享文件唯一集成者。
5. **隔离与提交极性（二选一）**：`共享当前集成工作区（无论其为主工作树或独立任务 worktree）：严禁自动 git commit` 或 `独占临时切片 worktree：汇报前仅将白名单改动提交至当前临时切片分支，禁止合回集成主线、删 worktree 或 git push`；
6. 回执写 `runs/<round>/handoffs/task-<NN>-report.md`（无轮次省略，禁跨树写或无路径则按同结构回复）。
7. 验收命令、预算与停止条件。高保真视觉基线 UI 切片附样式清理与截图自检要求。

- **只读与验审子代理**：按专业 Skill 的通道和专用提示委派，无专用 Skill 的只读调查沿用上方通道。**禁附带** `assets/implementer-instructions.md` 且禁改产品源码。验审时主控须直接加载相应的 `dev-verify` 或 `dev-review` 后按其规则派生，禁整体外包。
- **编排协作**：批量分片或同题竞速用 `orchestrate-swarm`；高代价多方案竞争与独立裁判用 `orchestrate-arena`。

## 工作位置与中断恢复

- **工作位置与单写者归属**：定位、读取或首次落盘过程产物及替换旧依据前读 `references/workspace.md`（未入 Git 追踪的 `.dev-workflows/<task>/` 默认锚主工作树根），将精确路径与写范围传下游。
- **中断恢复与安全暂停**：中断续跑活跃 `runs/<round>/plan.md`、同会话上下文压缩/历史截断、外部回执不明或需安全暂停时，先读 `references/recovery.md` 只读对账。
