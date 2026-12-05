# 实施与多代理交付（Implement）

负责人持续持有整体目标、共享合同、集成主线与整体验证；子代理只接手白名单写范围与验收门槛明确的切片单元。若当前环境缺少所引伙伴技能或无法委派子代理，按内联工程判据、单主控顺序推进与本地真实验证回退并在最终回复披露受限范围，**绝不将作者自查冒充独立验证或独立审查**。

## Phase 1：就绪与恢复闸门（Readiness & Recovery Gate）

1. **中断续跑与现场对账优先**：先检查任务目录下是否存在未收口的 `<task>/runs/<round>/plan.md`，或是否属于会话中断/交接接手、工作区存在未核对变动、外部操作回执不明的续跑场景。命中任一项时，**立即读取 `references/recovery.md`**，按分支 A/B 只读对账现场、`Stage` 与原累计 `Budget` 再继续（已 `verified` 切片直接继承绝不重跑，绝不越过 `awaiting_approval` 擅自开工）。
2. **新任务基线与规格核对**：读原始请求、既有 `spec.md`/issue、接受原型（绑定 revision 与范围）与现行代码，记录当前集成主线分支与起始 commit SHA。存在 `spec.md` 时，核对是否存在未决项（如 §3 `待决定(阻塞)`）或未经用户真实确认的草稿标记（模型自称“已批准”不等于用户确认）。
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
   - **默认垂直切片（Tracer-Bullet First）**：每张切片交付一条可独立验真的端到端垂直行为；**第 1 片优先攻最高风险、最可能推翻设计假设的探路或脚手架切片**。底层共享变更推广前，先用至少 1 个真实消费者贯通正常与失败路径。
   - **宽范围机械重构例外（Expand → Migrate Batches → Contract）**：统一接口或约定需跨大量消费者切换时，显式按三阶段切片——先扩出新路径（Expand）、再分批迁移消费者（Migrate Batches，确定性批改优先 `Build the Lever` 写脚本）、最后单波删净旧路径（Contract）。
   - **一票一文件（Tier 2）**：`plan.md` 单源维护 `Stage`、`Budget`、`Blocked by` 与 `Status`；每张 `tasks/<NN>-<slug>.md` 只写不可变任务合同（行为、`spec.md` 指针、写范围、验收命令，**禁贴易过时源码**）与核验后 `Execution Record`。

4. **默认落盘直接开工（非阻塞通报）**：
   - 落盘后输出精简切片总表通报用户，**默认置 `Stage: executing` 并立即进入 Phase 3**。
   - **仅以下情形置 `Stage: awaiting_approval` 并停在开工前**：① 用户明确要求先审方案（如“只拆切片停在开工前”）；② 拆片暴露未定产品取舍、规格缺口或高返工分叉。

## Phase 3：Frontier 动态多代理执行（Execution Loop）

1. **按需探索落盘**：需跨多模块查清陌生实现时，优先用可用的 `explore-facts`（否则经 `spawn-subagent` 派只读调查）；由主协调者核验后独占落盘至 `<task>/research/<topic>.md`，供后续切片传路径引用。
2. **第 1 片探路合入**：先在主工作树完成并验真第 1 片高风险/共享基础切片，标 `verified`（并按需入账 `decisions.tsv`）后再放行 `Blocked by` 全为 `verified` 的就绪前沿。
3. **按需隔离与合并**：
   - **Tier 0/1 与串行切片**：直接复用主工作树，不建 worktree。
   - **同波并发写入（≥2 张就绪切片并行写代码）**：**读取 `references/parallel-worktree.md`**，严格执行先决基线提交门禁（不满足则退回主工作树串行）、临时 worktree 隔离、绝对路径与回执兜底、冲突升级及合入后集成复验清理。
4. **多代理委派与编排协作**：
   - **常规切片实现**：经 `spawn-subagent`（默认中性执行角色、全新干净上下文）采用 `assets/implementation-task-template.md` 派发；4 档模型选型交由 `spawn-subagent` 单真相源裁定，调用方传入领域与复杂度提示及已落盘文件指针。廉价稳定本地测试路径优先按 `dev-tdd` 先红后绿。
   - **执行状态登记（Tier 1/2 外派必做）**：凡派发切片子代理（无论串行或并发），派发时在 `plan.md` 将该切片置 `Status: in_progress` 并登记 `Active Executions`；worker 退出并完成核验对账后（无论 `VERIFIED`、驳回还是中止），立即从 `Active Executions` 移出对应条目并更新 `Status`。
   - **批量覆盖或同题竞速**：调用 `orchestrate-swarm`（确定性机械批改优先 `Build the Lever`）。
   - **高代价多方案分歧**：调用 `orchestrate-arena`。
5. **三态裁决与实时台账**：
   - 主控亲自读取真实产物与回执（不轻信自述），逐片给出 **`VERIFIED` / `NOT VERIFIED` / `INCONCLUSIVE`**（仅 `VERIFIED` 可在 `plan.md` 标 `verified` 解锁下游，Tier 2 同步回填 `tasks/<NN>` 的 `Execution Record`；`INCONCLUSIVE` 不等于通过）。严守 `references/workspace.md` 单写者归属表。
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

## Phase 4：整体独立验真、审查与收口（Independent Verification & Closeout）

1. **相称验真与审查**：
   - **Tier 0 及未外派编码的低风险 Tier 1**：主控直接在真实运行表面执行 `dev-verify` 核验整体正常、失败与恢复路径，并按改动风险或用户要求加载 `dev-review`。
   - **Tier 2、涉及多代理编码合入或高风险跨边界 Tier 1**：全部切片合入、核对相对基线的累计 diff 并将 `plan.md` 置 `Stage: verifying` 后，依次完成两道收口：
     - **`dev-verify`**：经 `spawn-subagent` 启动未参与编码的独立干净上下文（默认中性执行角色，**不附带** `assets/implementation-task-template.md`），传入相对基线的累计改动范围、`spec.md` 行为清单 / `plan.md` `Done Predicate` 与接受原型 `verdict.md`（如有），明确**只验真、绝不修改产品源码**，在真实运行表面核验整体行为（含接受界面的 `design-fidelity`），局部绿灯不替代整体闭合；
     - **`dev-review`**：由**主协调者直接加载执行**（不把 `dev-review` 整体外包给子代理），传入累计改动、主要实现模型家族与 `spec.md`（逐条对照 Behavioral Checklist 与 Out of Scope；无 `spec.md` 时传原始请求、`plan.md` `Done Predicate` 与 `tasks/`），开启常规独立视角审查并按其条件升级对抗实测。
2. **修复收口与清理**：实质缺陷交全新干净上下文的 fresh implementer 修复并重跑失效验证；确认 `git worktree list` 无残留临时 worktree/分支，存在 `plan.md` 则置 `Stage: delivered`；保留 `.dev-workflows/<task>/` 过程目录供追溯（不自动 `git add`/提交，绝不自动 `git push` 或建 PR）。

## 安全暂停出口

遇到用户显式暂停、预算上限耗尽、不可逆动作待授权或产品前提被推翻时，立即按 `references/recovery.md` 第 2 节执行安全暂停并汇报停点。

**回复**：实际变化与累计 diff 摘要、关键工程取舍与改变决定的原则点名、吞吐检查结论（Tier 1/2 答 4 问，Tier 0 一句单点直做依据）、`dev-verify` / `dev-review` 实测证据（含命令、关键输出及受限披露）、`plan.md` / `decisions.tsv` / `spec.md` 同步修订路径（如有），以及剩余未决项或停点说明。
