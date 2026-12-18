---
name: dev-implement
description: 显式启动的开发实现入口：从已确认 spec.md 或清晰需求出发，经规模分级、切片规划与按需隔离的多代理执行完成交付与独立验真审查；支持“只拆切片停在开工前”与中断零返工续跑。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；多代理委派依赖可用的 spawn-subagent，产品对齐与编排按需协作 decision-kit 与 agent-orchestrate，决策台账与账本脚本需要 Node.js 22+；单 Skill Portable 导出或缺少伙伴技能/子代理时，按正文内联工程判据与本地真实验证回退并披露覆盖受限。
metadata:
  short-description: 按规模分级与切片 DAG 组织多代理实施、按需隔离合并及独立验真收口
---

# Dev Implement

独立开发实现入口：承接已确认 `spec.md` 或清晰目标，支持“只拆切片停在开工前”与活跃 `runs/<round>/plan.md` 零返工续跑。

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
  2. **切片任务书 / 本单元职责**：有 `runs/<round>/tasks/<NN>-<slug>.md` 时传任务目录绝对路径（默认 `<过程根>/.dev-workflows/<task>/`，过程根默认主工作树根；沙箱不可达时内联关键摘录）；
  3. **权威依据指针**：任务目录绝对路径下的 `spec.md` 章节（显式或已追踪仓内规格传当前集成工作区绝对路径）、接受原型 `verdict.md` 与不可变快照、`research/<topic>.md` 或来源路线定因/基线（如有）；
  4. **写入白名单与共享集成者**：遵循任务书 `Write Scope` 或明确路径清单，写清共享文件唯一集成者；
  5. **隔离与提交极性（二选一）**：`共享当前集成工作区（无论其为主工作树或独立任务 worktree）：严禁自动 git commit` 或 `独占临时切片 worktree：汇报前仅将白名单改动提交至当前临时切片分支，禁止合回集成主线、删 worktree 或 git push`；
  6. **回执输出路径（如适用）**：任务目录绝对路径下的 `runs/<round>/handoffs/task-<NN>-report.md`（沙箱禁跨工作树写时在最终回复按同结构输出）；
  7. **验收标准、预算与停止条件**：给定门槛即全部门槛；行为变动须附修前红→修后绿测试证据或无廉价稳定测试路径的跳过理由与替代实测（命中高保真视觉基线 UI 切片时由实施流程动态附入样式清理与截图自检要求）。

---

负责人持续持有整体目标、共享合同、集成主线与整体验证；子代理只接手白名单写范围与验收门槛明确的切片单元。若当前环境缺少所引伙伴技能或无法委派子代理，按内联工程判据、单主控顺序推进与本地真实验证回退并在最终回复披露受限范围，**绝不将作者自查冒充独立验证或独立审查**。

## Phase 1：就绪与恢复闸门（Readiness & Recovery Gate）

1. **中断续跑与现场对账优先**：先按过程根（未入 Git 追踪的 `.dev-workflows/<task>/` 默认锚主工作树根，定位与沙箱降级规则见 `references/workspace.md`）检查任务目录下是否存在未收口的 `<task>/runs/<round>/plan.md`，或是否属于会话中断/交接接手、工作区存在未核对变动、外部操作回执不明的续跑场景。命中任一项时，**立即读取 `references/recovery.md`**，按分支 A/B 只读对账现场、`Stage` 与原累计 `Budget` 再继续（已 `verified` 切片直接继承绝不重跑，绝不越过 `awaiting_approval` 擅自开工）。
2. **新任务基线与规格核对**：读原始请求、既有 `spec.md`/issue、接受原型（`verdict.md`、不可变快照，UI 原型含 `视觉保真档位`）与现行代码，记录当前集成主线分支与起始 commit SHA。存在 `spec.md` 时，核对是否存在未决项（如 §3 `待决定(阻塞)`）或未经用户真实确认的草稿标记（模型自称“已批准”不等于用户确认）。
   - **产品边界缺口或未定型原型（绝不猜着写）**：需求模糊、含未定产品/范围/边界取舍或命中未定型 UI/复杂状态原型校准时，遵循当前入口的**前置设计分流**先完成对齐再开工。
   - **跨模块架构定形**：产品语义已清晰但改动跨越函数/模块边界、公共接口或状态所有权未定时，先调用 `dev-architect` 定出调用示例、具体类型签名、单一状态所有者与测试接缝；高返工代价或存在实质多方案分歧时调用 `orchestrate-arena`。
   - **外部路线 Tier 1/2 升级承接**：来自其他路线已完成前置定论（已证根因与复现命令、行为等价基线、获批提案或冻结性能基线）的升级任务，跳过已闭合的前置产品设计、定因与基线步骤，**仍保留 Phase 1.1 未收口 `plan.md` 恢复核对、当前分支与起始 commit SHA 基线记录，以及上游尚未定形时的跨模块 `dev-architect`**；随后将上游锚点填入 `plan.md` `Spec / Anchor`，将来源路线专有不变量与收口门槛写入 `plan.md` `Done Predicate` 进入 Phase 2。

## Phase 2：规模分级、吞吐检查与切片规划（Tiering & Slicing）

1. **规模分级（Tier 0 / 1 / 2）**（清晰多单元且无既有 `spec.md`，或由外部路线携前置锚点升级切入时，直接以 `runs/<round>/plan.md` 的 `Spec / Anchor` 与 `Done Predicate` 作施工锚点，不必另造工作 `spec.md`）：

| 分级 | 适用范围 | 过程产物与执行方式 |
| --- | --- | --- |
| **Tier 0** | 单一原子单元（1–2 文件单点改动、无需拆片或并行） | 零落盘（不建 `runs/`），当前集成工作区直接闭环实现并进入 Phase 4 |
| **Tier 1** | 2–3 个清晰顺序切片、无同波并发写 | 读 `references/workspace.md` 按 `assets/plan-template.md` 建轻量 `runs/<round>/plan.md`；复用当前集成工作区按序推进；`decisions.tsv` 按需可选 |
| **Tier 2** | ≥4 个切片，或任意含同波并发前沿、需独立任务书交接的多子代理协同或宽范围机械重构的任务 | 读 `references/workspace.md` 建完整 `plan.md` + `tasks/<NN>-<slug>.md`（`assets/task-template.md`）+ 必建 `decisions.tsv`（`scripts/decision-log.mjs`） |

2. **吞吐检查点（Tier 1/2 动工或分派前必答 4 问；Tier 0 一句话说明单点直做依据即可，不必展开 4 条 `n/a`）**：
   1. **先决阻塞（Blocking first steps）**：哪些基础类型、共享合同、脚手架或验证门禁必须先落地？
   2. **独立前沿（Independent frontier）**：哪些切片在写范围与验证上真正解耦、可同波并行？
   3. **共享可变状态（Shared mutable state）**：默认拆写范围消除共享写；确须共用时，谁是唯一写入者与集成者？
   4. **最小安全拆分（Smallest safe decomposition）**：单执行者顺序闭合是否反而更稳，为什么？

3. **切片策略与一票一文件**：
   - **默认垂直切片（Tracer-Bullet First）**：每张切片交付一条可独立验真的端到端垂直行为（无法独立跑通真实运行验收的单元，与其承载验收的集成边界合入同一切片，不把“实现”与“真实验收”拆成两张水平片）；**第 1 片优先攻最高风险、最可能推翻设计假设的探路或脚手架切片**。底层共享变更推广前，先用至少 1 个真实消费者贯通正常与失败路径。
   - **宽范围机械重构例外（Expand → Migrate Batches → Contract）**：统一接口或约定需跨大量消费者切换时，显式按三阶段切片——先扩出新路径（Expand）、再分批迁移消费者（Migrate Batches，确定性批改按 `Build the Lever` 优先写脚本/AST codemod）、最后单波删净旧路径（Contract）。
   - **一票一文件（Tier 2）**：`plan.md` 单源维护 `Stage`、`Budget`、`Blocked by` 与 `Status`；每张 `tasks/<NN>-<slug>.md` 只写不可变任务合同（行为、`spec.md` 指针、写范围、验收命令，**禁贴易过时源码**）与核验后 `Execution Record`。

4. **默认落盘直接开工（非阻塞通报）**：
   - 落盘后输出精简切片总表通报用户，**默认置 `Stage: executing` 并立即进入 Phase 3**。
   - **仅以下情形置 `Stage: awaiting_approval` 并停在开工前**：① 用户明确要求先审方案（如“只拆切片停在开工前”）；② 拆片暴露未定产品取舍、规格缺口或高返工分叉。

## Phase 3：Frontier 动态多代理执行（Execution Loop）

1. **按需探索落盘**：需跨多模块查清陌生实现时，优先复用当前环境可用的隔离只读调查/探索能力（无专用能力时经 `spawn-subagent` 派只读调查）；由主协调者核验后独占落盘至 `<task>/research/<topic>.md`，供后续切片传路径引用。
2. **第 1 片探路合入**：先在当前集成工作区完成并验真第 1 片高风险/共享基础切片（优先在真实风险表面而非仅单测验证关键假设），标 `verified`（并按需入账 `decisions.tsv`）后再放行 `Blocked by` 全为 `verified` 的就绪前沿。
3. **按需隔离与合并**：
   - **Tier 0/1 与串行切片**：直接复用当前集成工作区，不建临时切片 worktree。
   - **同波并发写入（≥2 张就绪切片并行写代码）**：**读取 `references/parallel-worktree.md`**，严格执行先决基线提交门禁（不满足则退回当前集成工作区串行）、临时切片 worktree 隔离、任务目录绝对路径与回执兜底、冲突升级及合入后集成复验清理。
4. **多代理委派与编排协作**：
   - **常规切片实现**：按入口实现子代理委派规范派发（全新干净上下文、原样转发 `assets/implementer-instructions.md` 并仅填 7 项动态事实，含接受原型 `verdict.md` 与不可变快照路径），并核对回执中的行为测试修前红→修后绿证据或跳过理由与替代实测；若改动改变了既有 `verify-*` 依赖的公开契约，将其纳入本波消费者同步更新（严禁削弱断言换绿灯）。
   - **高保真 UI 原型切片**：涉及已接受 `高保真视觉基线` UI 原型或锁定视觉稿时，直做与派发均动态附入闭环要求——开工前先通读受影响样式表并按 `verdict.md`/规格清理或隔离存量样式冲突（禁在旧样式末尾盲叠），环境具备 `browser-use` 或无头浏览器时完成真实渲染与组件级截图自检（临时图仅落系统临时目录）并附回执（缺能力如实标未验证，禁静默零看图）——纳入 `VERIFIED` 门槛；子代理缺浏览器而主控具备时由主控补截核验；整机无浏览器或看图能力时，核验构建、行为测试与样式契约后可解锁非视觉下游，并在台账与回复显式记录 `视觉渲染未实看` 移交 Phase 4 / 用户收口（禁因省步延后放行）。
   - **执行状态登记（Tier 1/2 外派必做）**：凡派发切片子代理（无论串行或并发），派发时在 `plan.md` 将该切片置 `Status: in_progress` 并登记 `Active Executions`；worker 退出并完成核验对账后（无论 `VERIFIED`、驳回还是中止），立即从 `Active Executions` 移出对应条目并更新 `Status`。
   - **批量覆盖或同题竞速**：调用 `orchestrate-swarm`（确定性机械批改优先 `Build the Lever`）。
   - **高代价多方案分歧**：调用 `orchestrate-arena`。
5. **三态裁决与实时台账**：
   - 主控亲自读取真实产物与回执（不轻信自述），逐片给出 **`VERIFIED` / `NOT VERIFIED` / `INCONCLUSIVE`**（仅当本片承诺的真实运行验收已实际跑通才可标 `VERIFIED` 并在 `plan.md` 标 `verified` 解锁下游；将浏览器或集成实测延后一律记 `INCONCLUSIVE`，不等于通过；Tier 2 同步回填 `tasks/<NN>` 的 `Execution Record`）。严守 `references/workspace.md` 单写者归属表。
   - **Tier 2 必记（Tier 1 启用台账时同步）**：每次裁决、合入、回滚、转向或暂停实时追加 `<task>/decisions.tsv`（绝不攒到末尾，更正只追加不改历史）：

```sh
node scripts/decision-log.mjs init <logfile>
node scripts/decision-log.mjs append <logfile> --phase implement --decision "<切片/分叉决定>" --why "<原因>" --evidence "<commit/report/命令输出>" --result "VERIFIED|NOT VERIFIED|INCONCLUSIVE|reverted|paused|redirected"
```

6. **Spec 反盲从回环与连续 2 次硬停**：
   - `spec.md` 是**活锚点而非死圣旨**——发现失实时严禁硬凑代码迁就旧文档：
     - **实现违约**：交全新干净上下文的 fresh implementer 修复并重验失效证据。
     - **工程基线失实**：接口/边界与真实代码冲突，或同类补丁反复出现 → 回到 `dev-architect` / `Redesign From First Principles` 修正设计，**同步更新 `spec.md` 对应工程条款**与受影响未开始切片。
     - **产品前提失实或体验明显糟糕**：触发 `Attack the Premise` / `Candor` 立刻停手，将运行证据与后果交回用户裁决。
   - **连续 2 次硬停**：同一切片或同一检查在同一前提下连续两次失败，**立刻停手不再打同类补丁**，一句话写下共同前提并先做直接证伪实验。

## Phase 4：整体独立验真、双轴审查与止损收口（Independent Verification & Closeout）

1. **Ready Gate、来源硬门禁与轻量豁免**：迭代期先跑绿直接相关定向测试、类型检查、Lint 与构建并清理调试探针；交付前按仓库验证矩阵补齐所需全量门禁（改共享底座、构建/打包链路或无可靠定向筛选时跑对应全量套件）。**外部路线升级轮次**送独立验审前，先在同版本构建跑过来源硬门禁——`perf` 同口径 `dev-benchmark` 七问复测（未超波动极差或出错即整轮回滚）、`bug-fix` 原表面复现、`refactor` 行为等价基线与读者负担净下降、`retro` 坏样本先红后绿与本仓 Skill 构建/静态校验——并将构建身份与实测输出透传给下游 `dev-verify` 直接采信免重跑。**纯只读分析或纯文档/注释/排版调整**（不触及公开协议、脚本或 Skill 契约）豁免重度独立实测，核对链接/格式/静态检查即收口。
2. **相称验真与双轴审查（实测优先 → Fail-Fast → 盲区移交）**：
   - **低风险、无跨边界且未外派编码的 Tier 0 单点改动**：由当前执行者直接在真实运行表面执行 `dev-verify`（明标“作者自测覆盖”），仅用户要求时加载 `dev-review`。
   - **其余改动**：全部切片合入、核对累计 diff 并将 `plan.md`（如有）置 `Stage: verifying` 后，依次完成两道收口（独立验真、审查与边界实测均**不附带** `assets/implementer-instructions.md`；无 `spec.md` 时以 `plan.md` `Done Predicate` 与原始请求为主依据）：
     - **`dev-verify`（主防线）**：主控直接加载 `dev-verify`，按其模板启动 1 席独立验真，传入任务目录绝对路径（默认 `<过程根>/.dev-workflows/<task>/`；显式或已追踪仓内规格传当前集成工作区绝对路径）下的 `spec.md` §4/§6（含 §5 原型裁决）与 `plan.md` `Done Predicate`、接受原型 `verdict.md` 与不可变快照/设计稿（如有）、Ready Gate 构建身份与已通过实测/来源硬门禁回执及本轮 `evidence/` 绝对路径（无过程目录时传系统临时目录）。**Fail-Fast**：核心行为判 `失败` 时先交新上下文修复并定向复验，不送 `dev-review`；命中 `需求/Spec 疑点` 按第 3 条处置。
     - **`dev-review`（聚焦盲区与质量）**：`dev-verify` 通过（或次要环境受阻但核心面已验）后，主控加载执行，传入累计改动、主要实现模型家族、接受原型产物（如有）、`dev-verify` Delta 对账/实测结果/裁切对图与未覆盖盲区，以及对应绝对路径下的 `spec.md` §4/Out of Scope、`plan.md`/`tasks/`，完成独立双轴审查、主控分诊与按需边界实测。
     - **证据即时落盘**：回收报告后将未落盘的原始正文即时保存至任务目录绝对路径下的 `runs/<round>/evidence/`（无过程目录存系统临时目录），分诊后留存分诊原表，下游修复与复审改传文件路径指针。
3. **Spec 疑点分流、阻塞修复与收敛硬停**：
   - **`需求/Spec 疑点` 分层处置**：属 `工程默认(可改)` 或技术基线失实的，主控回流架构/修订 `spec.md` §5 并推进；属 `用户已确认` 产品规则、体验或边界冲突的，**立即暂停**并将运行/代码证据交用户裁决。
   - **阻塞修复、界内微修与分级重验**：`dev-review` 判 `阻塞` 的项须交干净上下文 fresh implementer 修复（只传冲突证据与目标不变量，禁逐字口述正文）；局部小修重跑**失效验证项 + 回归门禁**，命中 `dev-review` 完整复审门槛（改写并发/状态机/异步取消/安全边界或批量修核心阻塞项）时**同步重跑定向独立 `dev-verify` + 第 2 轮独立 `dev-review`**。`非阻塞建议` 与 `基线旧债` 不拦交付、不开新审；对**经分诊采纳的** `非阻塞建议` 同时满足① 严格在本轮已改文件/写范围内、② 不改跨模块接口或既有公开契约、③ 不触及重审红线且不增分支复杂度的单点局部微修（如几行守卫或单条同文件回归用例）、④ 可由定向测试 + Ready Gate（及来源路线硬门禁）确定性验绿的，**豁免子代理外派**，主控在收口前原地微修并复跑对应回归（不开新审、不记卡）。**严禁**静默顺手修改超出本轮写范围的文件、改变既有公开行为的 `基线旧债`（即使 1 行）或在 Phase 4 交付收口完成后补改，一律留作延后线索按入口账本协议分流。
   - **收敛硬停与续修边界**：完整审查满 2 轮仍阻塞或同前提连败 2 次证伪未收拢时，立即安全暂停交用户裁决：同一机制/耦合面反复阻塞或叠开关修补的，默认推荐回退 `dev-architect` 重塑或锁死 `spec.md` 边界（不推荐继续局部打补丁）；获批续修沿用**原轮次**（禁借另开新轮重置 2 轮上限或主控直改），仍交 fresh implementer 修复并按上条分级重验 1 次（再阻即停）。
4. **终态复核、删卡、收口与清理**：
   - **来源门禁终态确认与多卡局部受阻分账**（适用时）：核对 Phase 4.3 修复/微修（如有）未破坏 `plan.md` `Done Predicate` 携带的全部来源路线门禁（涉及改动的项定向补跑达标）；若涉及多卡批次且某独立卡片受阻，精确撤净其未验改动、保留账本原卡，并将对应切片标为 `dropped` 移出本轮 `Done Predicate`（在台账与回复写明原因），允许其余已通过验真的切片继续收口。
   - **账本删卡、台账核对与状态收口**：获批消费的账本卡片仅在其对应切片及来源门禁全部达 `VERIFIED` 后，按入口协议逐卡调用 `scripts/backlog.mjs remove --reason landed` 删卡回显；Tier 2 抽查 `decisions.tsv` 确认关键 evidence 路径可达；核对 `git worktree list` 中无本轮新建的残留临时切片 worktree/分支（严禁误删用户或宿主自建的任务 worktree）；全部收口确认后，存在 `plan.md` 则置 `Stage: delivered`。
   - **沉淀提示与过程目录保留**：`dev-verify` 提出沉淀、`verify-*` 补录或 `Stale` 同步建议时，末尾一句话提示落地脚本或启动 `dev-verify-author`；跨写范围/延后实证线索（含仓库级静态防线/棘轮机会，记 `retro` 卡而不混入业务 Diff）按入口收口规则与 `references/feedback-backlog.md` 自动记卡分档回执或询问确认。保留 `.dev-workflows/<task>/` 过程目录供追溯（不自动 `git add`/提交，绝不自动 `git push` 或建 PR；若本轮因沙箱禁写降级将其落盘于当前 linked worktree `<wt>`，回复须醒目提醒用户删树前先无损回迁主工作树并核对一致）。

## 安全暂停出口

遇到用户显式暂停、预算上限耗尽、完整审查达上限仍阻塞、不可逆动作待授权或产品前提被推翻时，立即按 `references/recovery.md` 第 2 节执行安全暂停并汇报停点。

**回复**：实际变化与累计 diff 摘要、关键工程取舍（可按需轻附对应原则名）、吞吐检查结论（Tier 1/2 答 4 问，Tier 0 一句单点直做依据）、`dev-verify` 真实表面实测证据与未覆盖盲区、`dev-review` 双轴分级审查与主控分诊结论（含按需边界实测复跑输出及受限披露）、`plan.md` / `decisions.tsv` / `spec.md` 同步修订路径（如有），以及剩余未决项、验证沉淀或防线固化提示。
