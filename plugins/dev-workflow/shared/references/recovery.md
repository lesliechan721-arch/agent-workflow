# 零返工恢复与安全暂停

仅在会话中断、交接接手、同会话上下文压缩/历史截断、续跑活跃 `runs/<round>/plan.md`、外部操作回执缺失、工作区出现未核对变动，或需要安全暂停时读取。任务耗时长本身不触发恢复。

执行前先判别当前所处分支：
- **分支 A（存在活跃 `runs/<round>/plan.md`）**：实施轮次，按 `plan.md` 的 `Stage`、`Budget` 与下列锚点对账续跑，或按 `assets/resume-template.md` 写入 `handoffs/resume.md`。
- **分支 B（无活跃 `runs/<round>/plan.md`）**：非轮次或直做任务，默认**不额外新建 `runs/` 目录**；只读核对已有 `<task>/spec.md`（或独立规格）、`prototypes/<topic>/verdict.md`、`reviews/`、`evidence/`、`research/`（如有）及工作树后继续或汇报停点。
  - **唯一补锚例外**：仅当扩围命中实施流程 Gate B，或跨会话续跑/同会话压缩后仍余多步需追踪（非收口或最后单步）时，先对账磁盘原依据、现行代码与 `git diff`（严禁把压缩摘要写入锚点；关键阈值无磁盘依据且存疑则先停手问用户），再按实施流程补建 `plan.md` 转分支 A。

## 1. 零返工恢复协议（续跑或接手）

### 1.1 先停新分派，再按分支最小读取定锚

1. **冻结新分派**：先停止受影响的新子代理启动，防止叠加冲突写入者。
2. **最小读取（按 `references/workspace.md` 解析任务目录绝对路径，默认 `<过程根>/.dev-workflows/<task>/`，不重读全目录历史）**：
   - **分支 A（存在活跃 `runs/<round>/plan.md`）**：按存在只读下列锚点恢复全局态势：
     - 活跃 `<task>/runs/<round>/plan.md`（优先核对顶栏 `Required Reads` 必读清单，并读取 `Stage`、`Budget`、切片状态与 `Contract, Scope & Verify`、`Locked Contract & Invariants` 及活跃执行句柄）；
     - 独立规格与接受原型（互不前置绑定）：存在 `<task>/spec.md` 时，无论是否建 `tasks/<NN>-<slug>.md` 均读 **Part I** 及当前未完成切片对应的 **Part II（§4–§6）**（`Spec / Anchor` 指向非 `spec.md` 仓内设计文档/任务单时读对应章节）；存在 `<task>/prototypes/<topic>/verdict.md` 时无论是否有 `spec.md` 均必读；
     - `<task>/research/` 相关笔记（如有）、`<task>/decisions.tsv` 末尾记录（如有）、`<task>/runs/<round>/handoffs/resume.md`（如有），以及 `Stage: verifying` 续跑所需 `<task>/runs/<round>/evidence/`。
     仅针对未完成或异常切片（以及 `Stage: verifying` 且无独立规格时的全部切片），再按需读取对应 `tasks/<NN>-<slug>.md` 与 `handoffs/task-<NN>-report.md`。
   - **分支 B（非轮次或直做任务，无 `runs/`）**：只读已有 `<task>/spec.md`（含待续部分 Part II，或对应独立规格）、`<task>/prototypes/<topic>/verdict.md`、`reviews/`、`evidence/`、`research/`（如有）与当前集成工作区，确认停点与原累计预算（无磁盘记录时按现场显式声明剩余上限）；除顶部「唯一补锚例外」外不建 `runs/`。

### 1.2 只读对账真实工作区与外部句柄

记录只是线索，现场可能已有用户手改或仍在运行的写入者。必须先只读对账：

- **Git 与工作树**：检查 `git status`、`git log -n 10 --oneline`、`git worktree list`，核对当前集成工作区 `HEAD`、未提交改动及本轮新建的残留临时切片 worktree/分支。
- **外部 `run` 句柄（分支 A）**：对照 `plan.md` `Active Executions` 登记的句柄，沿 `spawn-subagent` 原句柄只读核对真实运行态（运行中 / 已完成 / 已失败 / 不存在），不另造生命周期协议。
- **副作用安全**：回执或外部操作结果不明时，先只读查明已发生、部分发生、仍在跑还是未发生，绝不盲目重发有副作用的操作。严禁盲目 `git reset`、清空目录或按进程名强杀。

### 1.3 闸门校验与分诊继承，绝不重头返工

- **先查 `plan.md` 的 `Stage` 与 `Budget`（分支 A）**：
  - `Stage: awaiting_approval` → 仅对账前提无飘移后继续停在开工前等待用户批准，**严禁静默越权进入代码实现**；获批后再置 `Stage: executing`；
  - `Stage: executing` → 按下列分诊继承推进未完成前沿，不另开轮次；
  - `Stage: verifying` → 核对合入基线无新增未审改动后直接续接整体独立验真与审查；
  - `Stage: delivered` → 轮次已交付结束，须获新授权另开新轮次（如 `r2`），不覆写已交付轮次。
  - 无论分支 A 或 B，均严格沿用原比较基线与**原累计预算**（换会话或换子代理不重置额度）。
- **`verified` 切片直接继承**：核对对应 commit 或产物仍在集成主线且未被后续变动破坏后直接跳过，**绝不重跑或重做已核验切片**。
- **仍在运行的句柄**：确认仍在授权写范围内则继续等待回收；已完成但未记账的句柄先亲自读取真实产物与回执再裁决入账。
- **中断、缺失或损坏的 `in_progress` 切片**：先确认原写入者已安全停止（必要时仅清理确认归属本轮新建且不再需要的残留临时切片 worktree/分支，严禁误删用户或宿主自建的任务 worktree，并保留原始证据），再交全新干净上下文重派。原写者状态不明时先隔离受影响范围，无冲突前沿可继续。
- **其余未 `verified` 单元**按 Gate A 重判执行者，遵守既有 `Budget` 和分工。新会话本身是干净上下文，不因换会话强制外派。

## 2. 安全暂停协议

遇到用户喊停、预算上限耗尽、不可逆动作待授权或产品前提被推翻时执行：

1. **停开新分派**：不再启动新子代理；正在进行的原子步尽量安全收尾，或保留活跃外部 `run` 句柄供下次恢复接手。
2. **共享当前集成工作区默认不自动建 `wip:` commit**：无论当前集成工作区为主工作树还是独立任务 worktree，均保持本地分支历史干净，不静默创建 `wip:` 提交，也不自动 `git add` 过程目录。**仅当用户明确要求提交，或独占临时切片 worktree 需跨会话保活未合并改动时**，才按需在当前临时切片分支提交并记录 commit SHA。
3. **按分支保存停点**：
   - **分支 A（存在活跃 `runs/<round>/`）**：主协调者按 `assets/resume-template.md` 独占写入任务目录绝对路径下的 `runs/<round>/handoffs/resume.md`（只记当前 `Stage`、`Budget`、停点差集、工作树/worktree 现状、活跃句柄与恢复第一动作，不重复抄写全表），并同步更新 `plan.md`，向用户汇报当前停点、`resume.md` 路径与下次续跑入口。
   - **分支 B（非轮次或直做任务，无 `runs/`）**：保留已有过程产物与当前集成工作区现状（余多步需跨会话/清空续跑则按顶部「唯一补锚例外」转分支 A，否则不建 `runs/`）；直接在回复中汇报停点、已核验事实、原累计预算与下次恢复第一动作。
