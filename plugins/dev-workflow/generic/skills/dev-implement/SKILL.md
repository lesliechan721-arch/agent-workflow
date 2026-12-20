---
name: dev-implement
description: 显式启动的开发实现入口：从已确认规格或清晰需求出发，按需建立 plan.md 与多代理切片推进，完成按需隔离合并与独立验真审查；支持“只拆切片停在开工前”与中断零返工续跑。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；多代理委派依赖可用的 spawn-subagent，产品对齐与编排按需协作 decision-kit 与 agent-orchestrate，决策台账与账本脚本需要 Node.js 22+；单 Skill Portable 导出或缺少伙伴技能/子代理时，按正文内联工程判据与本地真实验证回退并披露覆盖受限。
metadata:
  short-description: 按需建 plan.md 组织实施与多代理切片交付，完成按需隔离合并与独立验真收口
---

# Dev Implement

独立开发实现入口：承接已确认规格或清晰目标，支持“只拆切片停在开工前”与活跃 `runs/<round>/plan.md` 零返工续跑。

- **前置设计分流**：局部单点缺口用 `decision-grill` 收敛；广泛模糊或需未定型 UI/复杂状态原型校准时停在写代码前，说明缺口并建议显式启动 `dev-design`（或直接补清边界）再继续。

## 铁律与自主边界

- **先复述目标**：首条回复与每个子代理 kickoff 开头，一句话重述用户目标与满足它的最小变化，随即推进。
- **事实自己查，产品归用户，执行不阻塞**：能查代码或跑最小实验定案的客观事实与纯内部工程分叉，直接查证/实测后推进或给推荐，不拿可验证问题打断用户；授权内可逆工程实施直接推进。**产品目标、业务规则、范围边界与体验方向归用户所有，不适用“可逆不阻塞”**——未明确或触及不可逆动作（部署、删真实数据、强推共享分支、对外发信、自动 `git push` 或建 PR）时必须暂停对齐。
- **敢说“不”（Candor）**：发现前提矛盾、方案得不偿失或需求不值当做时，直接反对并给理由与替代方案，不默认顺从。
- **消费者闭合与反假想抽象**：沿真实消费者同步更新接口、配置、导出、生成源与说明；不为假想未来加抽象、配置或兼容层；严禁放宽有效断言换绿灯。
- **证据标注与不转嫁检查**：自己能跑的验证绝不推给用户；回复以对用户的实际变化开头，关键结论标注依据（实测输出 / 推断 / 未验证）。
- **停止与累计预算**：优先按真实信号停止（目标达成、触发 `Attack the Premise` 前提被推翻、连续无新信息或遇真实权限/产品缺口）；同时继承调用方预算或默认设立明确上限（失败、重试与复跑均计入，换会话或换子代理不重置）。
- **写范围与硬化防扩围**：仅在写范围内做最小修复，超出写范围的仓库级硬化不在实现任务内越权扩围。
- **延后线索与旧债（收口启用免确认直记）**：常规启动零读取 `.dev-workflows/backlog.md`；点名特定卡片 `ID`（含下轮点名 `⚡` 项现修）按 `references/feedback-backlog.md` 核实，低风险仓内代码/测试项验绿后 `remove --reason landed` 删卡回显（点名删调 `remove --reason closed`；`📦` 高风险 `retro`/`skill` 卡提示切 `dev-retro`/`dev-workflow` 先过复核，手动入口卡仅复述切换提示）。收口发现实证跨范围/延后线索（无发现静默，不收猜测/偏好）按该协议判权去重：满足直记条件即落盘并附 1–4 行回执（含活跃计数，分 **`⚡ 容易顺手修`**［低风险单文件代码/测试小修］与 **`📦 建议延后`**，附“不急着处理可直接结束；`⚡` 项想现在修掉、或哪张不想记直接告诉我编号就行”）；否则零自动写入改末尾 1 句询问；需仓库复盘提示切 `dev-retro` 或经 `dev-workflow` 复盘。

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

## 实现子代理委派

- **编码、重构、调试或切片实现子代理**：经 `spawn-subagent`（全新干净上下文）将独立指令文件 `assets/implementer-instructions.md` 交由其通道规则原样转发；4 档模型选型由 `spawn-subagent` 单真相源裁定，调用方传入领域与复杂度提示（如 `backend`、`frontend`、`cli`、`testing`）与已落盘文件指针。任务正文仅填本次动态事实（删去不适用项）：
  1. **整体目标（一句）**：本次服务的最终用户目标与最小变化；
  2. **切片任务书 / 本单元职责**：有 `runs/<round>/tasks/<NN>-<slug>.md` 时传任务目录绝对路径（默认 `<过程根>/.dev-workflows/<task>/`，过程根默认主工作树根；沙箱不可达时内联关键摘录）；免建 `tasks/<NN>`（串行外派且 `spec.md`/`plan.md` 已写清范围与验收，或 Phase 4 阻塞修复）时直接传本单元职责；
  3. **权威依据指针**：任务目录绝对路径下的 `spec.md` 章节（显式或已追踪仓内规格传当前集成工作区绝对路径）、`runs/<round>/plan.md`（存在 `Locked Contract & Invariants`、跨片新发现或免建 `tasks/<NN>` 时必传）、接受原型 `verdict.md` 与不可变快照、`research/<topic>.md` 或来源路线定因/基线（如有）；
  4. **写入白名单与共享集成者**：遵循任务书 `Write Scope` 或明确路径清单，写清共享文件唯一集成者；
  5. **隔离与提交极性（二选一）**：`共享当前集成工作区（无论其为主工作树或独立任务 worktree）：严禁自动 git commit` 或 `独占临时切片 worktree：汇报前仅将白名单改动提交至当前临时切片分支，禁止合回集成主线、删 worktree 或 git push`；
  6. **回执输出路径（如适用）**：任务目录绝对路径下的 `runs/<round>/handoffs/task-<NN>-report.md`（沙箱禁跨工作树写时在最终回复按同结构输出）；
  7. **验收标准、预算与停止条件**：给定门槛即全部门槛；行为变动须附修前红→修后绿测试证据或无廉价稳定测试路径的跳过理由与替代实测（命中高保真视觉基线 UI 切片时由实施流程动态附入样式清理与截图自检要求）。

---

负责人持续持有整体目标、共享合同、集成主线与整体验证；单上下文可顺序闭环的任务默认由主控直做，仅需同波并发写、多切片大负载上下文隔离或跨专长拆分时派 Phase 3 实现子代理（仅接手白名单写范围与验收门槛明确的切片单元）。缺少伙伴技能或无法委派子代理时，按内联工程判据、单主控顺序推进与本地真实验证回退并在回复披露受限范围，**绝不将作者自查冒充独立验证或独立审查**。

## Phase 1：就绪与恢复闸门

1. **中断续跑与现场对账优先**：若属会话中断/交接接手、同会话上下文压缩/历史截断、外部回执不明、续跑遇工作区未核对变动，或目标任务目录下已存在未收口 `<task>/runs/<round>/plan.md`（定位与主工作树锚定见 `references/workspace.md`；无续跑意图且未涉目标 `<task>/` 时免读），**立即读取 `references/recovery.md`** 按分支 A/B 只读对账现场、`Stage` 与原累计 `Budget` 再继续（已 `verified` 切片绝不重跑，绝不越过 `awaiting_approval` 开工）。
2. **新任务基线与规格核对**：读原始请求、既有 `spec.md`/issue、接受原型（`verdict.md`、不可变快照，UI 含 `视觉保真档位`）与现行代码，记录当前集成主线分支与起始 commit SHA；禁静默切分支、建 worktree 或暂存/覆盖无关改动；未明示原地改且现场明显撞上归属冲突（如另有本任务 worktree、处于他项未合入分支或拟改文件有无关脏改动）时，零写入先请用户定隔离或原地继续。存在 `spec.md` 时核对无未决项（如 §3 `待决定(阻塞)`）或未经用户确认的草稿标记（模型自称“已批准”无效）。
   - **产品边界缺口或未定型原型（绝不猜着写）**：需求模糊、含未定产品取舍或命中未定型 UI/状态原型校准时，按当前入口**前置设计分流**先对齐再开工。
   - **跨模块架构定形**：产品语义已清但改动跨越模块边界/公共接口且签名或状态所有权未定时，先调 `dev-architect` 定调用示例、类型签名、单一状态所有者与测试接缝（进入实施轮次且无独立规格完整覆盖时落入 `plan.md` `Locked Contract & Invariants`）；高返工分歧调 `orchestrate-arena`。
   - **外部路线升级承接**：其他路线已完成前置定论（根因与复现、行为基线、获批提案或冻结性能基线）的多切片/分批升级，跳过已闭合前置步骤，**仍保留 Phase 1.1 恢复核对、分支/隔离与起始 SHA 记录及未定形时的跨模块 `dev-architect`**；将上游锚点写入 `plan.md` `Spec / Anchor`、来源硬门禁写入 `Done Predicate`、精确复现/基线细则写入 `Locked Contract & Invariants` 进入 Phase 2。

## Phase 2：单闸门分流与按需切片

1. **零 `runs/` 直做 vs 建 `plan.md` 单闸门**：默认零 `runs/` 直做（在当前集成工作区直入 Phase 3.1 与 Phase 4，跳过 2.2–2.3 及 Phase 3.2）。命中以下任一条件，开工前即读 `references/workspace.md` 并按 `assets/plan-template.md` 建 `runs/<round>/plan.md`（可选小节留删以模板为准），进入 2.2–2.3：
   1. **需外派实现或并发写**：需派发 Phase 3 实现子代理或同波并发写；
   2. **无独立 `spec.md` 且将进独立 `dev-review` 或非局部改造**：无已确认独立 `spec.md`（或已完整覆盖行为边界与架构接缝的仓内设计规格），且改动将进入 Phase 4.2 独立 `dev-review`（含超轻直收范围或用户显式要求审查）、属外部路线多片/分批升级、产生跨模块 `dev-architect` 增量，或含多条易失忆对话规则需分片验证（单执行者写 ~15 行精简 `plan.md`，已有仓内任务单/设计文档链入 `Spec / Anchor` 与 `Read Before Coding`，精确规则与架构增量无损写入 `Locked Contract`）；
   3. **有独立规格但长链路或高负载**：已有独立 `spec.md`/设计规格，但需分多片独立验证或含重型排错/多轮视觉对图；
   4. **显式留锚或先审停点**：用户显式要求留计划/施工锚点，或要求停在开工前审阅（“只拆切片停在开工前”）。
2. **轮次可选件（仅实施轮次）**：
   - **吞吐检查（仅含 Phase 3 实现外派或同波并发写时动工前答 4 问；单执行者省略）**：① 先决阻塞（必先落地的合同/脚手架/门禁）；② 独立前沿（写范围与验证解耦可并行片）；③ 共享可变状态（默认拆写范围，确须共用定唯一写者与集成者）；④ 最小安全拆分（单执行者顺序闭合是否更稳）。
   - **`tasks/<NN>-<slug>.md`**：仅以下情形按 `assets/task-template.md` 创建（`plan.md` 单源维护 `Stage`/`Budget`/`Blocked by`/`Status`，禁贴源码；其余情形免建）：① 同波并发 worktree 外派；② 无独立规格且单切片含 **≥2 条独立行为边界或错误语义**（Phase 2 开工前一次落盘，不硬塞进 `plan.md` 表格单格）；③ 用户显式要求审任务书。串行外派且 `spec.md`/`plan.md` 已写清范围与验收时免建。
3. **切片策略与落盘即开工（仅实施轮次）**：
   - **垂直切片优先**：每片交付独立可验真的端到端垂直行为（不把实现与真实验收拆成两片），第 1 片优先攻最高风险探路/脚手架，底层共享变更先用 ≥1 个真实消费者贯通正常与失败路径；宽范围机械重构例外按 `Expand → Migrate Batches（优先脚本/AST codemod）→ Contract` 三阶段切片。
   - **落盘即开工（非阻塞通报）**：落盘后通报精简切片总表，**默认置 `Stage: executing` 立即进 Phase 3**；**仅**用户显式要求先审方案（如“只拆切片停在开工前”），或拆片暴露未定产品取舍、规格缺口或高返工分叉时置 `Stage: awaiting_approval` 停在开工前。

## Phase 3：实施执行与动态调度

### 3.1 全路径通用护栏（直做与实施轮次均必守）

1. **按需探索与条件落盘**：需跨多模块查清陌生实现时，复用隔离只读探索能力（无专用能力经 `spawn-subagent` 派只读调查）。仅存在活跃任务目录、跨切片/子代理消费或跨会话续接需要时，由主控核验后独占落盘至 `<task>/research/<topic>.md` 供路径引用；单执行者直做且无下游消费者时直接消化结论，不为此新建 `.dev-workflows/<task>/`。
2. **高保真 UI 原型闭环**：涉及已接受 `高保真视觉基线` UI 原型或锁定视觉稿时，直做与派发均开工前通读受影响样式表并按 `verdict.md`/规格清理或隔离存量样式冲突（禁末尾盲叠）；具 `browser-use` 或无头浏览器时完成真实渲染与组件级截图自检（临时图落系统临时目录，缺能力标未验证，禁静默零看图）纳入 `VERIFIED` 门槛；子代理缺浏览器而主控具备时由主控补截；整机无浏览器/看图能力时，验过构建、行为测试与样式契约可解锁非视觉下游，显式记 `视觉渲染未实看` 移交 Phase 4/用户（禁省步延后）。
3. **Spec 反盲从回环与连续 2 次硬停**：
   - `spec.md` 与 `plan.md` `Locked Contract` 均为活锚点——失实时严禁硬凑代码迁就：① **实现违约**交 fresh implementer 修复重验；② **工程基线失实**（与真实代码冲突或反复补丁）回 `dev-architect`/`Redesign From First Principles` 修正并**同步更新 `spec.md` 工程条款或 `plan.md` `Locked Contract & Invariants`** 与未开始切片；③ **产品前提失实或体验糟糕**触发 `Attack the Premise`/`Candor` 立刻停手交用户裁决。
   - **连续 2 次硬停**：同切片或同检查在同前提下连败两次，立刻停手写下共同前提并跑直接证伪实验。
4. **压缩恢复与直做中途补锚**：
   - **压缩/截断恢复**：发生同会话上下文压缩或历史截断时，**立即按 `references/recovery.md` 对账并重读必读原文**（有 `plan.md` 按其顶栏 `Read Before Coding` 逐项重读；遇关键阈值无磁盘依据且存疑时立刻停手向用户核对，绝不猜写）。
   - **直做中途补锚**：直做进 Phase 4 前若暴露扩围——需拆出 Phase 3 实现外派/并发写、无磁盘规格却超出轻直收门槛、扩成多片/多轮排错且仍余多步，或准备清空/跨会话暂停——在扩张前立即读 `references/workspace.md` 按 `assets/plan-template.md` 补建 `runs/<round>/plan.md`（入账已完成/在途改动与累计预算）：留本会话转 3.2，需暂停转「安全暂停出口」。

### 3.2 轮次调度、隔离与条件台账（仅已建 `plan.md` 时执行）

1. **第 1 片探路合入**：先在当前集成工作区完成并验真第 1 片高风险/共享基础切片（优先真实风险表面），验收通过并刷盘 `plan.md` 后再放行 `Blocked by` 全为 `verified` 的就绪前沿。
2. **按需隔离与合并**：串行切片直接复用当前集成工作区，不建临时切片 worktree；**同波并发写入（≥2 张就绪切片并行写代码）**须**读取 `references/parallel-worktree.md`**，守先决基线提交门禁（不满足退回当前集成工作区串行）、临时切片 worktree 隔离、路径传递与合入复验清理。
3. **开工必读与多代理委派**：每片开工均先在 `plan.md` 置 `Status: in_progress`。**主控直做切片时，置 `in_progress` 同步打开该片指向的 `spec.md` Part II（§4–§6）、`verdict.md`、`Locked Contract` 或 `tasks/<NN>` 原文再动工**；外派切片按入口委派规范派发（全新上下文、原样转发 `assets/implementer-instructions.md` + 7 项动态事实，核对红→绿证据并同步更新受影响 `verify-*`，禁削弱断言），登记 `Active Executions` 并在核验后立即移出。批量覆盖/竞速调 `orchestrate-swarm`（机械批改优先 `Build the Lever`）；高代价多方案分歧调 `orchestrate-arena`。
4. **三态裁决、逐片刷盘与条件台账**：
   - 每片完成后主控亲读真实产物与运行输出（外派含回执），判 **`VERIFIED` / `NOT VERIFIED` / `INCONCLUSIVE`**（仅真实运行验收跑通可标 `VERIFIED`，延后实测记 `INCONCLUSIVE`），严守 `references/workspace.md` 单写者归属表。
   - **逐片刷盘**：判 `VERIFIED` 后立即在 `plan.md` 更新 `verified`、`Evidence / Commit`（单执行者未提交时写实测命令与结果摘要）与 `Budget`，再解锁下一片；已建 `tasks/<NN>` 同步回填 `Execution Record`；前片探路发现且后续切片须遵守的新约束同步补入 `spec.md` §5 或 `plan.md` `Locked Contract & Invariants`。
   - **条件启用 `<task>/decisions.tsv`**（权威规则见 `references/workspace.md`：仅多子代理切片轮次，或转向、回滚、连败硬停时启用），每次变更实时追加（绝不攒到末尾，更正只追加不改历史）：

```sh
node scripts/decision-log.mjs init <logfile>
node scripts/decision-log.mjs append <logfile> --phase implement --decision "<切片/分叉决定>" --why "<原因>" --evidence "<commit/report/命令输出>" --result "VERIFIED|NOT VERIFIED|INCONCLUSIVE|reverted|paused|redirected"
```

## Phase 4：整体分层验真、双轴审查与止损收口

1. **Ready Gate、来源硬门禁与机械校验前移**：迭代期跑绿定向测试、类型、Lint 与构建并清理探针；交付前补齐全量门禁，**将可机械校验项（夹具、包结构/静态构建与离线 CLI 冒烟）下沉至 Ready Gate**。**外部路线升级轮次**送审前在同版本构建跑过来源硬门禁（`perf` 同口径 `dev-benchmark` 七问复测，未超极差或出错整轮回滚；`bug-fix` 原表面复现；`refactor` 等价基线与负担净降；`retro` 坏样本先红后绿与本仓 Skill 校验）并透传构建身份与实测输出。纯只读豁免重度实测。
2. **分层验真与双轴审查（轻直收 → 按需/并行 `dev-verify` → `dev-review`）**：
   - **轻直收免独立审查**：变更属「纯文档/注释/排版（不触公开协议、脚本或实质 Agent-Facing 行为指令）」或「≤3 文件清晰小改，不触跨模块公开契约、核心高危运行不变量与实质 Agent-Facing 行为指令」（**不因曾外派编码一票否决**）时，主控亲读 diff 在真实表面自测（明标「作者/主控自测覆盖」），仅显式要求时加载 `dev-review`。
   - **其余改动**：合入变更、核对累计 diff 并将 `plan.md`（如有）置 `Stage: verifying` 后推进（验审均**不附带** `assets/implementer-instructions.md`；无独立 `spec.md`/设计规格时以 `plan.md` `Locked Contract` / `Done Predicate`、已建 `tasks/` 与原始请求为准）：
     - **按需/并行 `dev-verify`**：Ready Gate 非 mock 真实测试已覆盖全部承诺运行表面且未显式要求额外独立实测时，**跳过派生独立 `dev-verify` 子代理**，回执与盲区直传 `dev-review`；否则按 `dev-verify` 第 1 节启 1 席独立验真：
       - **传入路径**：任务目录绝对路径（默认 `<过程根>/.dev-workflows/<task>/`；显式或已追踪规格传当前集成工作区绝对路径）下的 `spec.md` §4/§6（或独立设计规格）、`plan.md`/`tasks/`（如有）、原型、Ready Gate 回执与 `evidence/` 绝对路径（按 `references/workspace.md` 选取：`runs/<round>/evidence/` → 已存在任务目录的 `<task>/evidence/` → 系统临时目录）。
       - **高保真 UI 视觉对图**：保持 `dev-verify` **先图后审**（后端审查席可并行）；
       - **其余未自动化表面或显式要求**：与 R1 `dev-review` **并行启动**（隔离临时目录、互不干扰活体实例）；**待并行验审回执汇合后统一分诊修复（禁在在途席位退出前改写共享工作区）**，`dev-verify` 核心行为失败须一并修复再定是否增量复审。
     - **`dev-review`**：主控加载 `dev-review`，传入累计改动、作者模型家族、原型、实测回执、Delta/对图（并行启动传 Ready Gate 回执并明示 `dev-verify` 在途）、盲区及绝对路径下的 `spec.md` §4/Out of Scope（或独立设计规格）、`plan.md`/`tasks/`（如有），按其配席与分诊规则执行。
     - **证据落盘**：回收报告后将未落盘正文存至上述 `evidence/` 绝对路径（无 `<task>/` 存系统临时目录或对话直出）并留存分诊表，下游传路径指针。
3. **Spec 疑点、阻塞修复、R2 增量收敛与界内微修**：
   - **`需求/Spec 疑点` 与失衡扩写**：属 `工程默认(可改)` 或基线失实，回流架构/修订 `spec.md` §5 或 `plan.md` `Locked Contract & Invariants`；属 `用户已确认` 冲突，或**拟判 `阻塞`（或边界存疑）的非安全/非不可逆项**须越写范围、升维机制或大幅扩写代码/测试时，触发 `升级裁决` 暂停交用户拍板（已归 `非阻塞建议` 的越界加固不暂停、禁闷头扩写）。
   - **阻塞修复与测试相称性**：`阻塞` 项交干净上下文 fresh implementer 修复（只传冲突证据与目标不变量，禁逐字口述），**优先在既有测试文件追加最小行为回归断言（先红后绿），禁为单点守卫新建大段平行测试脚手架**。
   - **分级重验与硬上限（≤ 2 轮，禁 R3）**：R1 是否免 R2、触发 1 席增量复审（及仅触未自动化表面时补跑定向 `dev-verify`）与 R2 唯一局部闭合例外，统一遵循 `dev-review` 第 4.2 节（局部闭合交 fresh implementer 跑绿失效探针与定向回归直收）。满 2 轮仍阻塞或同前提连败 2 次即安全暂停交用户裁决（反复阻塞默认推荐回 `dev-architect` 或锁 `spec.md`；获批续修沿用原轮次重验 1 次，再阻即停）。
   - **非阻塞与界内微修定向复验**：`非阻塞建议`（含明标「未复跑」防御项，收口一句列明；未经代码核实不微修或直记 backlog）与 `基线旧债` 不拦交付、不开修复轮与 R2。经分诊核实采纳的界内非阻塞局部微修（本轮已改文件内、不改公开契约、不触 `dev-review` 完整复审门槛、不增分支复杂度）由主控原地微修并**按改动面定向复验**——改代码/测试跑受影响定向测试、编译/类型/静态检查与受影响来源硬门禁（未触共享底座/构建链路免全量 e2e）；仅改纯文档/Markdown/Skill 仅跑静态与包校验（如适用），**免全量构建与重型门禁**（不开新审、不记卡）。禁静默改界外文件、改公开旧债或收口后补改。
4. **终态复核、删卡、收口与清理**：
   - **来源门禁与局部受阻**（适用时）：确认修复/微修未破坏来源门禁；多卡批次某卡受阻时精确撤净其未验改动、保留原卡并标切片 `dropped`，放行其余已验切片收口。
   - **删卡、台账与状态收口**：已 `VERIFIED` 获批卡片逐卡调 `scripts/backlog.mjs remove --reason landed` 删卡回显；已启用 `decisions.tsv` 时抽查 evidence 路径可达；核对 `git worktree list` 无本轮新建残留临时切片 worktree/分支（严禁误删用户或宿主自建的任务 worktree）；存在 `plan.md` 则置 `Stage: delivered`。
   - **沉淀与过程目录**：`dev-verify` 沉淀/`Stale` 建议末尾一句提示；延后实证线索按入口规则与 `references/feedback-backlog.md` 处置。保留 `.dev-workflows/<task>/`（不自动 `git add`/提交，绝不自动 `git push` 或建 PR；沙箱降级落盘于 `<wt>` 时醒目提醒删树前无损回迁主工作树并核对一致）。

## 安全暂停出口

遇显式暂停、预算耗尽、审查达上限仍阻塞、不可逆动作待授权或产品前提被推翻时，按 `references/recovery.md` 第 2 节安全暂停并汇报停点。

**回复**：实际变化与 diff 摘要、关键取舍（可轻附原则名）、吞吐检查（仅含 Phase 3 实现外派或并发写时答 4 问，单执行者省略）、Ready Gate / `dev-verify` 实测与盲区、`dev-review` 双轴分诊（含非阻塞防御项一句提示与受限披露）、已落盘过程文件路径（如有），以及未决项与沉淀提示。
