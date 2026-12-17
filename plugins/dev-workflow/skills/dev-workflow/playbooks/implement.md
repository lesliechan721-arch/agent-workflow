# 实施与多代理交付（Implement）

负责人持续持有整体目标、共享合同、集成主线与整体验证；子代理只接手白名单写范围与验收门槛明确的切片单元。若当前环境缺少所引伙伴技能或无法委派子代理，按内联工程判据、单主控顺序推进与本地真实验证回退并在最终回复披露受限范围，**绝不将作者自查冒充独立验证或独立审查**。

## Phase 1：就绪与恢复闸门（Readiness & Recovery Gate）

1. **中断续跑与现场对账优先**：先检查任务目录下是否存在未收口的 `<task>/runs/<round>/plan.md`，或是否属于会话中断/交接接手、工作区存在未核对变动、外部操作回执不明的续跑场景。命中任一项时，**立即读取 `references/recovery.md`**，按分支 A/B 只读对账现场、`Stage` 与原累计 `Budget` 再继续（已 `verified` 切片直接继承绝不重跑，绝不越过 `awaiting_approval` 擅自开工）。
2. **新任务基线与规格核对**：读原始请求、既有 `spec.md`/issue、接受原型（`verdict.md`、不可变快照，UI 原型含 `视觉保真档位`）与现行代码，记录当前集成主线分支与起始 commit SHA。存在 `spec.md` 时，核对是否存在未决项（如 §3 `待决定(阻塞)`）或未经用户真实确认的草稿标记（模型自称“已批准”不等于用户确认）。
   - **产品边界缺口或未定型原型（绝不猜着写）**：需求模糊、含未定产品/范围/边界取舍或命中未定型 UI/复杂状态原型校准时，遵循当前入口的**前置设计分流**先完成对齐再开工。
   - **跨模块架构定形**：产品语义已清晰但改动跨越函数/模块边界、公共接口或状态所有权未定时，先调用 `dev-architect` 定出调用示例、具体类型签名、单一状态所有者与测试接缝；高返工代价或存在实质多方案分歧时调用 `orchestrate-arena`。

## Phase 2：规模分级、吞吐检查与切片规划（Tiering & Slicing）

1. **规模分级（Tier 0 / 1 / 2）**（清晰多单元且无既有 `spec.md` 时，直接以 `runs/<round>/plan.md` 作施工锚点，不必另造工作 `spec.md`）：

| 分级 | 适用范围 | 过程产物与执行方式 |
| --- | --- | --- |
| **Tier 0** | 单一原子单元（1–2 文件单点改动、无需拆片或并行） | 零落盘（不建 `runs/`），主工作树直接闭环实现并进入 Phase 4 |
| **Tier 1** | 2–3 个清晰顺序切片、无同波并发写 | 读 `references/workspace.md` 按 `assets/plan-template.md` 建轻量 `runs/<round>/plan.md`；复用主工作树按序推进；`decisions.tsv` 按需可选 |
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
2. **第 1 片探路合入**：先在主工作树完成并验真第 1 片高风险/共享基础切片（优先在真实风险表面而非仅单测验证关键假设），标 `verified`（并按需入账 `decisions.tsv`）后再放行 `Blocked by` 全为 `verified` 的就绪前沿。
3. **按需隔离与合并**：
   - **Tier 0/1 与串行切片**：直接复用主工作树，不建 worktree。
   - **同波并发写入（≥2 张就绪切片并行写代码）**：**读取 `references/parallel-worktree.md`**，严格执行先决基线提交门禁（不满足则退回主工作树串行）、临时 worktree 隔离、绝对路径与回执兜底、冲突升级及合入后集成复验清理。
4. **多代理委派与编排协作**：
   - **常规切片实现**：经 `spawn-subagent`（全新干净上下文）采用 `assets/implementation-task-template.md` 派发；4 档模型选型交由 `spawn-subagent` 单真相源裁定，调用方传入领域与复杂度提示及已落盘文件指针（含接受原型 `verdict.md` 与不可变快照路径，如有）。涉及行为新增或修改的切片须在回执中显式二选一（交付对应新增、更新或复用的有效行为测试及红/绿证据，或写明命中 `dev-tdd` 跳过条件的理由与替代实测）；若改动改变了既有 `verify-*` 依赖的公开契约，将其纳入本波消费者同步更新（严禁削弱断言换绿灯）。
   - **高保真 UI 原型切片**：涉及已接受 `高保真视觉基线` UI 原型或明确锁定视觉外观的设计稿时，直做与派发均按 `assets/implementation-task-template.md` 对应条款完成旧样式冲突清理与真实渲染截图自检并纳入切片 `VERIFIED` 门槛；若子代理沙箱缺浏览器而主控具备浏览器与看图能力，由主控补截核验后再标 `VERIFIED`；若整机均无浏览器或看图能力，核验构建、行为测试与样式契约后可解锁非视觉下游切片，同时在台账与回复显式记录 `视觉渲染未实看` 并移交 Phase 4 / 用户收口（严禁因主动省步将截图延后而放行）。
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

1. **Ready Gate 与轻量豁免**：迭代期先跑绿与本次改动直接相关的定向测试、类型检查、Lint 与必要构建并清理临时调试探针；交付前按仓库验证矩阵补齐所需全量门禁（改动共享底座、构建/打包链路或无可靠定向筛选时直接跑对应全量套件）。**纯只读分析或纯文档/注释/排版调整**（不触及公开协议、脚本或 Skill 契约）豁免重度独立实测与独立边界实测，核对链接/格式/静态检查即收口。
2. **相称验真与双轴审查（实测优先 → Fail-Fast → 盲区移交）**：
   - **低风险、无跨边界且未外派编码的 Tier 0 单点改动**：由当前执行者直接在真实运行表面执行 `dev-verify`（明标“作者自测覆盖”），仅在用户要求时加载 `dev-review`。
   - **其余改动**：全部切片合入、核对相对基线的累计 diff 并将 `plan.md`（如有）置 `Stage: verifying` 后，依次完成两道收口：
     - **`dev-verify`（主防线）**：由主协调者直接加载 `dev-verify`，按其委派模板启动 1 席独立验真（**不附带** `assets/implementation-task-template.md`），传入 `spec.md` §4/§6（含 §5 原型覆盖裁决，如有；无 `spec.md` 传 `plan.md` `Done Predicate` / 原始请求）、接受原型 `verdict.md` 与不可变快照路径或设计稿（如有）、Ready Gate 构建身份与已通过真实测试回执及本轮 `evidence/`（或系统临时目录）。**Fail-Fast**：核心用户行为判 `失败` 时先交新上下文修复并定向复验，不送入 `dev-review`；命中 `需求/Spec 疑点` 按第 3 条分层处置。
     - **`dev-review`（聚焦盲区与质量）**：`dev-verify` 通过（或次要环境受阻但核心面已验）后，由主协调者直接加载执行，传入累计改动、主要实现模型家族、接受原型 `verdict.md` 与不可变快照路径（如有）、`dev-verify` 的 Delta 对账/实测结果/裁切对图（如有）与未覆盖盲区及 `spec.md` §4/Out of Scope（含 §5 原型覆盖裁决，如有；无 `spec.md` 传原始请求与 `plan.md`/`tasks/`），完成独立双轴审查、主控分诊及按需独立边界实测。
     - **证据即时落盘**：回收独立验真、审查与边界实测报告后，将尚未落盘至本轮目录的原始正文（如子代理回复、消息板、私有目录或临时文件）即时保存至 `runs/<round>/evidence/`（无过程目录且尚未形成可读文件时存系统临时目录），分诊后同步留存分诊原表，下游修复与复审改传文件路径指针。
3. **Spec 疑点分流、阻塞修复与收敛硬停**：
   - **`需求/Spec 疑点` 分层处置**：属 `工程默认(可改)` 或技术基线失实的，主控回流架构/修订 `spec.md` §5 并推进；属 `用户已确认` 产品规则、体验或边界冲突的，**立即暂停**并将运行/代码证据交用户裁决。
   - **阻塞修复与分级重验**：仅 `dev-review` 判为 `阻塞` 的项交全新干净上下文的 fresh implementer 修复（传冲突证据与目标不变量，不逐字口述新增正文以免架空干净上下文；`非阻塞建议` 与 `基线旧债` 不拦交付、不开新审查轮，可顺手处理，有实证的延后旧债或核心漏测可在末尾经确认记入 `.dev-workflows/backlog.md` 卡片）。局部小修/单点守卫只重跑**失效验证项 + 相关回归门禁**；命中 `dev-review` 完整复审门槛（含改写并发/状态机/异步取消/安全边界逻辑或批量修复多项核心阻塞缺陷）时，**必须同步重跑独立 `dev-verify`（按变更范围定向复验）+ 第 2 轮独立 `dev-review`**，不得按“局部修复”跳过。
   - **收敛硬停**：完整审查达 2 轮上限仍检出阻塞项（按 `dev-review`「审查上限」硬停，不得自行修补收口），或同前提修复连败 2 次触发 `Attack the Premise` 证伪后仍未收拢时，立即进入安全暂停交用户裁决。
4. **收口、台账抽查与清理**：Tier 2 收口抽查 `decisions.tsv` 确认关键 evidence 路径可达；确认 `git worktree list` 无残留临时 worktree/分支，存在 `plan.md` 则置 `Stage: delivered`；若 `dev-verify` 提出沉淀、既有 `verify-*` 补录或 `Stale` 同步建议，末尾一句话提示落地脚本或启动 `dev-verify-author`；其余延后线索（含超当前写范围的仓库级静态防线/棘轮或基线缩减机会，记 `retro` 卡而不混入业务 Diff）、复盘衔接及点名卡片消费后删卡（若当前入口支持）按入口铁律与账本/分诊路线处理。保留 `.dev-workflows/<task>/` 过程目录供追溯（不自动 `git add`/提交，绝不自动 `git push` 或建 PR）。

## 安全暂停出口

遇到用户显式暂停、预算上限耗尽、完整审查达上限仍阻塞、不可逆动作待授权或产品前提被推翻时，立即按 `references/recovery.md` 第 2 节执行安全暂停并汇报停点。

**回复**：实际变化与累计 diff 摘要、关键工程取舍（可按需轻附对应原则名）、吞吐检查结论（Tier 1/2 答 4 问，Tier 0 一句单点直做依据）、`dev-verify` 真实表面实测证据与未覆盖盲区、`dev-review` 双轴分级审查与主控分诊结论（含按需边界实测复跑输出及受限披露）、`plan.md` / `decisions.tsv` / `spec.md` 同步修订路径（如有），以及剩余未决项、验证沉淀或防线固化提示。
