# 实施与多代理交付（Implement）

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

## Phase 4：整体分层验真、双轴审查与止损收口（Verification & Closeout）

1. **Ready Gate、来源硬门禁与机械校验前移**：迭代期跑绿定向测试、类型检查、Lint 与构建并清理调试探针；交付前按验证矩阵补齐全量门禁，**将可机械校验项（如夹具校验、包结构/静态构建核对与离线 CLI 冒烟）下沉至 Ready Gate**。**外部路线升级轮次**送审前在同版本构建跑过来源硬门禁（`perf` 同口径 `dev-benchmark` 七问复测，未超波动极差或出错整轮回滚；`bug-fix` 原表面复现；`refactor` 等价基线与读者负担净下降；`retro` 坏样本先红后绿与本仓 Skill 校验）并透传构建身份与实测输出。纯只读分析豁免重度实测。
2. **分层验真与双轴审查（轻直收 → 按需/并行 `dev-verify` → `dev-review`）**：
   - **轻直收免独立审查**：变更满足「纯文档/注释/排版（不触公开协议、脚本或实质 Agent-Facing 行为指令）」或「≤3 文件清晰小改，不触跨模块公开契约、核心高危运行不变量与实质 Agent-Facing 行为指令」（**不因曾外派编码一票否决**）时，主控亲读 diff 在真实表面自测（明标「作者/主控自测覆盖」），仅用户显式要求时加载 `dev-review`。
   - **其余改动**：切片合入、核对累计 diff 并将 `plan.md`（如有）置 `Stage: verifying` 后推进（验审均**不附带** `assets/implementer-instructions.md`；无 `spec.md` 以 `plan.md` `Done Predicate` 与原始请求为准）：
     - **按需/并行 `dev-verify`**：Ready Gate 非 mock 真实测试已覆盖全部承诺运行表面且未显式要求额外独立实测时，**跳过派生独立 `dev-verify` 子代理**，回执与盲区直传 `dev-review`；否则按 `dev-verify` 第 1 节启 1 席独立验真（传任务目录绝对路径［默认 `<过程根>/.dev-workflows/<task>/`；显式或已追踪规格传当前集成工作区绝对路径］下 `spec.md` §4/§6、`plan.md`、原型、Ready Gate 回执与 `evidence/` 绝对路径，无过程目录传系统临时目录）：
       - **高保真 UI 视觉对图**：保持 `dev-verify` **先图后审**（后端审查席可并行）；
       - **其余未自动化表面或显式要求**：与 R1 `dev-review` **并行启动**（仅用隔离临时目录且互不干扰活体实例）；**待并行验审回执汇合后统一分诊修复（禁在在途席位退出前改写共享工作区）**，若 `dev-verify` 核心行为失败须一并修复再决定是否增量复审。
     - **`dev-review`**：主控加载 `dev-review`，传入累计改动、作者模型家族、原型、实测回执、Delta/对图（先完成时；并行启动仅传 Ready Gate 回执并明示 `dev-verify` 在途）、盲区及绝对路径下的 `spec.md` §4/Out of Scope、`plan.md`/`tasks/`，按其配席与分诊规则执行。
     - **证据落盘**：回收报告后将未落盘正文存至任务目录绝对路径下 `runs/<round>/evidence/`（无过程目录存系统临时目录）并留存分诊表，下游改传路径指针。
3. **Spec 疑点、阻塞修复、R2 增量收敛与界内微修**：
   - **`需求/Spec 疑点` 与失衡扩写**：属 `工程默认(可改)` 或基线失实，回流架构/修订 `spec.md` §5；属 `用户已确认` 冲突，或**拟判 `阻塞`（或阻塞边界存疑）的非安全/非不可逆项**须越写范围、升维机制或大幅扩写代码/测试时，触发 `升级裁决` 暂停交用户拍板（已归 `非阻塞建议` 的越界加固不暂停、禁闷头扩写）。
   - **阻塞修复与测试相称性**：`阻塞` 项交干净上下文 fresh implementer 修复（只传冲突证据与目标不变量，禁逐字口述），**优先在既有测试文件追加最小行为回归断言（先红后绿），禁为单点守卫新建大段平行测试脚手架**。
   - **分级重验、R2 增量收敛与硬上限（≤ 2 轮，禁 R3）**：R1 修复是否免 R2、触发 1 席可执行增量复审（及仅触及未自动化真实表面时同步补跑定向 `dev-verify`）与 R2 唯一局部闭合例外，统一遵循 `dev-review` 第 4.2 节（局部闭合同样交 fresh implementer 执行，跑绿 R2/R1 失效探针与定向回归直收）。满 2 轮仍存阻塞（不满足该唯一例外）或同前提连败 2 次即安全暂停交用户裁决：反复阻塞默认推荐回退 `dev-architect` 或锁死 `spec.md`；获批续修沿用原轮次交 fresh implementer 修复并分级重验 1 次（再阻即停）。
   - **非阻塞与界内微修定向复验**：`非阻塞建议`（含明标「未复跑」防御项，收口一句列明；未经代码核实不微修或直记 backlog）与 `基线旧债` 不拦交付、不开修复轮与 R2。经分诊核实采纳的界内非阻塞局部微修（本轮已改文件内、不改公开契约、不触 `dev-review` 完整复审门槛、不增分支复杂度）免外派由主控原地微修并**按改动面定向复验**——改代码/测试跑受影响定向测试、编译/类型/静态检查与受影响来源硬门禁（未触共享底座/构建链路免全量 e2e）；仅改纯文档/Markdown/Skill 仅跑静态与包校验（如适用），**免全量构建与重型门禁**（不开新审、不记卡）。禁静默改界外文件、改公开旧债或收口后补改。
4. **终态复核、删卡、收口与清理**：
   - **来源门禁与局部受阻分账**（适用时）：确认修复/微修未破坏来源门禁；多卡批次某独立卡受阻时精确撤净其未验改动、保留原卡并标切片 `dropped`，放行其余已验切片收口。
   - **删卡、台账与状态收口**：已达 `VERIFIED` 的获批卡片逐卡调 `scripts/backlog.mjs remove --reason landed` 删卡回显；Tier 2 抽查 `decisions.tsv` evidence 路径可达；核对 `git worktree list` 无本轮新建残留临时切片 worktree/分支（严禁误删用户或宿主自建的任务 worktree）；存在 `plan.md` 则置 `Stage: delivered`。
   - **沉淀与过程目录**：`dev-verify` 沉淀/`Stale` 建议末尾一句提示；延后实证线索按入口规则与 `references/feedback-backlog.md` 处置。保留 `.dev-workflows/<task>/`（不自动 `git add`/提交，绝不自动 `git push` 或建 PR；沙箱降级落盘于 `<wt>` 时醒目提醒删树前无损回迁主工作树并核对一致）。

## 安全暂停出口

遇到用户显式暂停、预算耗尽、完整审查达上限仍阻塞、不可逆动作待授权或产品前提被推翻时，按 `references/recovery.md` 第 2 节执行安全暂停并汇报停点。

**回复**：实际变化与 diff 摘要、关键取舍（可轻附原则名）、吞吐检查（Tier 1/2 答 4 问，Tier 0 一句依据）、Ready Gate / `dev-verify` 实测与盲区、`dev-review` 双轴分诊（含非阻塞防御项一句提示与受限披露）、`plan.md` / `decisions.tsv` / `spec.md` 路径，以及未决项与沉淀提示。
