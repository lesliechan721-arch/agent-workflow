# 工作位置、过程目录与单写者归属

首次定位、读取、决定任务保存位置、建立实施轮次或替换旧交付依据时读取；显式给出的绝对路径或非 `.dev-workflows/` 仓内路径直接沿用。

## 1. 位置选择顺序

1. 用户或调用者显式指定的位置；
2. 当前任务目录或仓库既有约定（已有 tracker/work 或公共合同路径直接沿用，不搬迁）；
3. 默认 `.dev-workflows/<task>/`，按实际消费者按需创建：
   - `<task>/spec.md` — 唯一权威设计规格（状态 `探索对齐中 → 待审阅 → 已确认可执行`）；
   - `<task>/prototypes/` — 上游原型产物及 `verdict.md`（按上游已有读取或按需创建）；
   - `<task>/reviews/` — 设计期或跨轮审查记录与审查预算/授权说明（按上游已有读取或按需存在）；
   - `<task>/evidence/` — 非轮次任务的运行证据摘录（无 `<task>/` 目录时验审证据落系统临时目录，不为此新建 `.dev-workflows/` 或 `runs/`）；
   - `<task>/research/` — 主协调者核验只读探索产出后独占落盘的事实笔记 `<topic>.md`；
   - `<task>/eval-summary.md` — 主协调者独占提炼的单次受控实验决策摘要（≤30 行，不写 `decisions.tsv`）；
   - `<task>/decisions.tsv` — 仅 `hillclimb` / `compose` 路线启用并必建，追加记录关键决策、实验结果与转向。
   - `<task>/runs/<round>/` — 单轮实施过程目录（如 `runs/r1/`）：
     - `plan.md` — 主协调者独占总控索引与无独立规格时的契约锚点（字段与小节留删规则见 `assets/plan-template.md`，唯一调度真相源）；
     - `tasks/<NN>-<slug>.md` — 一票一文件，含开工时冻结的任务合同与核验后回填的 `Execution Record`（建卡时机见 `assets/plan-template.md`）；
     - `handoffs/` — 跨上下文交接目录：`task-<NN>-report.md`（子代理完成回执）、`resume.md`（显式暂停或交接停点）；
     - `evidence/` — 本轮运行证据、命令日志、审查与验证摘录；
   - `<task>/tmp/` — 可重建临时产物。

### 过程根锚定与沙箱降级（`.dev-workflows/<task>/`）

- **主工作树锚定**：非子模块（`git rev-parse --show-superproject-working-tree` 为空）、非裸仓（`git worktree list --porcelain` 不含 `bare` 项）Git 仓库（含 linked worktree）中，**过程根**（承载 `.dev-workflows/` 的工作树根）默认锚定主工作树根（列表首项 `worktree`）；所有相对 `.dev-workflows/<task>/` 路径统一解析为 `<过程根>/.dev-workflows/<task>/`。
- **例外与回退**：
  - **已入 Git 追踪**：目标 `.dev-workflows/<task>/` 已被当前分支显式纳入 Git 追踪时，直接以当前工作树副本为准（主工作树可能仅检出另一分支，不触发同名合并提醒）；
  - **未追踪但 `<wt>` 已存在**：否则若当前 linked worktree `<wt>/.dev-workflows/<task>/` 磁盘已存在（如标注 `过程根：权威副本位于 <wt>` 的沙箱降级副本、原型期/`hillclimb` 产物或历史遗留目录），主工作树同时存在同名任务目录则先提醒用户核对合并再继续，仅 `<wt>` 存在则以 `<wt>` 为准（主工作树可写时提示择机回迁）；
  - **特殊仓回退**：子模块、裸仓布局回退当前工作树根，非 Git 目录回退当前目录。
- **沙箱禁写降级**：在 linked worktree 中若宿主沙箱禁止写入主工作树根 `.dev-workflows/`，按顺序执行：① 先明确告知用户并建议放开主工作树写权限或从主工作树重开会话；② 若用户选择在受限沙箱继续推进，允许落盘至 `<wt>/.dev-workflows/<task>/`，在落盘于 `<wt>` 的 `spec.md` / `plan.md`（按存在）顶部显式标注 `过程根：权威副本位于 <wt>`（供人审与交接识别，不作读取门控），并在交付回复中醒目提醒用户：移除该 worktree 前须先将其无损回迁主工作树并核对一致。
- **仓库级账本不降级**：`.dev-workflows/backlog.md` 始终按 `references/feedback-backlog.md` 锚定主工作树根；沙箱禁写时仅用 `--dry-run` 预览，严禁在 `<wt>` 或 `<task>/` 下另建副本。

## 2. 单写者归属表（强制）

严禁多方共写同一共享索引或状态文件；协调者分派下游前须传入精确路径与写范围：

| 路径 / 产物 | 唯一写者 | 其他角色权限 |
| --- | --- | --- |
| `<task>/spec.md` | 主协调者（产品边界变更须用户确认） | 子代理只读 |
| `<task>/runs/<round>/plan.md`、`<task>/decisions.tsv`、`<task>/runs/<round>/handoffs/resume.md` | 主协调者独占（`plan.md` 为 `Stage`/`Budget`/`Status`/`Blocked by` 唯一真相源） | 子代理只读 |
| `<task>/runs/<round>/tasks/<NN>-<slug>.md` | 主协调者独占写。切片未开工时可依据前置联审或实测反证同步更新工程条款。开工后冻结合同，仅由主协调者核验后回填 `Execution Record` | 子代理只读 |
| `<task>/runs/<round>/handoffs/task-<NN>-report.md` | 对应切片 `<NN>` 执行子代理写至任务目录绝对路径（默认 `<过程根>/.dev-workflows/<task>/`；沙箱禁跨工作树写时，在最终回复按同格式输出由主协调者代存） | 其余角色只读 |
| `<task>/runs/<round>/evidence/` 与非轮次 `<task>/evidence/` | 主协调者及获授权的独立 `dev-verify` 子代理写至任务目录绝对路径下的独立文件名（默认 `<过程根>/.dev-workflows/<task>/`；严禁覆写他人证据；沙箱禁跨工作树写时改在系统临时目录运行脚本并在回复附脚本正文与输出由主协调者代存） | 其余角色只读 |
| `<task>/research/<topic>.md` | 主协调者独占（核验只读探索产出后落盘） | 所有子代理只读 |
| `<task>/eval-summary.md` | 主协调者独占（提炼单次受控评测决策摘要，绝不写 `decisions.tsv`） | 所有子代理只读 |
| 代码工作区（当前集成工作区或临时切片 worktree） | 主协调者分配的白名单写者（同波并发写规则见 `references/parallel-worktree.md`） | 其余只读 |

## 3. 轮次与 Git 纪律

- **轮次归属**：中断恢复、本轮修复补验与获准调整沿用**原轮次**；前轮已交付结束后获新授权才按需开下一轮（如 `r2`）；独立目标另建 `<task>/`。
- **旧版可恢复**：改写已有规格（含送审稿与未提交或已暂存改动）前，若尚无已核对逐字节一致且改写与后续提交后仍可取回的独立副本，先逐字节另存原文至 `<task>/spec-history/` 新文件并核对后再改写（禁覆写旧历史、以摘要代原文或并行改写；归档失败则保留旧稿停改），并保持对应请求与接受原型可按原版取回。
- **本地留证不自动入库**：`.dev-workflows/<task>/` 过程目录**默认不自动 `git add`、提交或推送，且任务完成后保留在本地供追溯复核**（仅用户明确要求提交或仓库既有追踪约定时例外）。
