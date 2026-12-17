# Implementation Plan · <task> (<round>)

> 主协调者独占写，保持 ≤60 行；是 `Stage`、`Budget`、切片 DAG 与状态的唯一真相源（具体 4 档模型选型在派发时由 `spawn-subagent` 裁定），详细任务合同留在 `spec.md` 与 `tasks/<NN>-<slug>.md`。

- **Spec / Anchor**: `<task>/spec.md (<version>) | 来源路线锚点（已证根因与复现 / 行为等价基线 / 获批提案 / 冻结性能基线）| 无独立 spec（一句话写清原始目标）`
- **Baseline**: `<branch> @ <commit-sha>`
- **Stage**: `<awaiting_approval | executing | verifying | delivered>`
- **Budget**: `<总上限与已用量（换会话或换子代理不重置）>`
- **Done Predicate**: `<可证伪的整体真实运行完成谓词；由外部路线切入时必含来源路线附加门禁>`
- **Tier**: `<Tier 1 | Tier 2>`
- **Decision Log**: `<task>/decisions.tsv（Tier 2 必建；Tier 1 按需可选，未启用写 none）>`

## Throughput Check

1. **Blocking first steps**: `<先决基础合同/脚手架或 n/a>`
2. **Independent frontier**: `<可同波并行切片或 n/a>`
3. **Shared mutable state**: `<唯一写入者与集成者或 n/a>`
4. **Smallest safe decomposition**: `<为何采用当前拆法>`

## Tasks

状态枚举：`ready` | `in_progress` | `blocked` | `verified` | `dropped`

| ID | Title | Blocked by | Domain / Risk | Isolation | Status | Commit/Report |
| --- | --- | --- | --- | --- | --- | --- |
| `01` | `<高风险探路/基础切片>` | `None` | `backend · 高风险探路` | `shared` | `ready` | `-` |
| `02` | `<并行切片 A>` | `01` | `backend · 并发状态` | `worktree` | `blocked` | `-` |
| `03` | `<并行切片 B>` | `01` | `frontend · 交互视图` | `worktree` | `blocked` | `-` |

## Active Executions

| Task | Run Handle / Worker | Worktree / Branch | Started |
| --- | --- | --- | --- |
| `-` | `-` | `-` | `-` |
