# Resume Handoff · <task> (<round>)

> 主协调者独占写；只记停点差集与现场句柄，直接指向 `plan.md` 与权威依据，不重复抄写全表。

- **Paused At**: `<YYYY-MM-DD HH:MM>`
- **Trigger**: `<用户显式暂停 | 预算上限 | 不可逆动作待授权 | 产品前提待裁决 | 中断交接>`
- **Stage / Budget**: `<awaiting_approval | executing | verifying | delivered>`（前置联审分诊前填 `-`）· `<原预算上限与已用量（含前置联审、Phase 4 审查及获批有界终态复核次数；换会话不重置，禁借新建 runs/r<N+1> 复活预算）>`。下表按 `plan.md` 的 `Active Executions` 摘录在途句柄。
- **Authoritative Pointers**: 任务目录绝对路径（默认 `<过程根>/.dev-workflows/<task>/`）下的 `runs/<round>/plan.md` · `spec.md` 或独立规格（如有） · `prototypes/<topic>/verdict.md`（如有） · 活跃 `tasks/<NN>`（如有）

## Stop Point & Delta

- **刚完成**：<最后一个已收口动作及已 `verified` 切片区间（详见 `<task>/runs/<round>/plan.md`）>
- **待继续 / 当前阻塞**：<下一个就绪前沿切片，及任何待用户拍板或未解决的阻塞项>

## Workspace & Git State

- **当前集成工作区**：`<path> · <branch> @ <commit-sha>`；未提交改动：`<无 / 具体文件摘要；共享当前集成工作区默认未自动创建 wip: commit>`
- **本轮临时切片 worktree / 分支**：`<无 / 路径、分支名、是否已临时提交保活及清理条件（不含用户或宿主自建任务 worktree）>`

## Active Run Handles

| Task | Run Handle / Worker | Expected Report | Last Known State |
| --- | --- | --- | --- |
| `<NN 或 pre-plan 或 None>` | `<句柄或无>` | `task-<NN>-report.md` 或前置联审回执 | `<running / completed-unmerged / unknown>` |

## First Action on Resume

1. 按 `references/recovery.md` 对账 `git status`、`git log`、`git worktree list` 与上述活跃句柄（`verified` 切片直接继承绝不重跑）。
2. <对账确认后的首个具体动作>
