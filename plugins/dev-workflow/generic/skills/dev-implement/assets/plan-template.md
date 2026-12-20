# Implementation Plan · <task> (<round>)

> 填写提示（生成 `plan.md` 后可删本段）：主协调者独占写，本文件是 `Stage`、`Budget`、切片 DAG 与状态的唯一真相源（模型选型由 `spawn-subagent` 裁定）。有独立规格时只留精确章节指针、写范围与验收命令，不抄写规格正文；无独立规格时将精确规则、边界与每片验收无损写入下方 `Locked Contract` 或 `tasks/<NN>`（禁贴源码）。

- **Spec / Anchor**: `<已确认规格（spec.md/设计文档/任务单）| 来源路线锚点 | 无独立规格（详见下方 Locked Contract）>`
- **Read Before Coding**: `<开工任一切片及上下文压缩/续跑前必读原文路径：spec.md Part I+II（§4–§6）、prototypes/<topic>/verdict.md、当前切片 tasks/<NN>、本文件 Locked Contract & Invariants、decisions.tsv 尾部（按实际存在填入并保留本行，禁凭压缩摘要施工）>`
- **Baseline**: `<branch> @ <commit-sha>`
- **Stage**: `<awaiting_approval | executing | verifying | delivered>`
- **Budget**: `<总上限与已用量（换会话不重置）>`
- **Done Predicate**: `<可证伪的整体真实运行完成谓词（外部路线必含来源硬门禁）>`

## Throughput Check（仅外派/并发保留，单执行者整节删去）

1. **Blocking first steps**: `<先决合同/脚手架或 n/a>`
2. **Independent frontier**: `<可并行切片或 n/a>`
3. **Shared mutable state**: `<唯一写者与集成者或 n/a>`
4. **Smallest safe decomposition**: `<当前拆法理由>`

## Tasks

状态枚举：`ready` | `in_progress` | `blocked` | `verified` | `dropped`。第 3 列必填（章节/`tasks/<NN>` 指针或简短边界 + 写范围 + 验收命令；并发外派轻注 `[worktree · domain]`；无独立规格且单切片含 ≥2 条独立行为边界或错误语义时落 `tasks/<NN>` 或在 `Locked Contract` 分条展开，不硬塞单格）。单执行者未提交时第 6 列写实测命令与结果摘要。

| ID | Title | Contract, Scope & Verify | Blocked by | Status | Evidence / Commit |
| --- | --- | --- | --- | --- | --- |
| `01` | `<高风险探路/基础切片>` | `<§4/#1 或 Locked Contract 条目；写范围；独立验收命令>` | `None` | `ready` | `-` |
| `02` | `<并行切片 A>` | `<§4/#2 或 tasks/02；写范围；独立验收命令 [worktree · backend]>` | `01` | `blocked` | `-` |
| `03` | `<并行切片 B>` | `<§4/#3 或 tasks/03；写范围；独立验收命令 [worktree · frontend]>` | `01` | `blocked` | `-` |

## Active Executions（仅外派/并发保留，单执行者整节删去）

| Task | Run Handle / Worker | Worktree / Branch | Started |
| --- | --- | --- | --- |
| `-` | `-` | `-` | `-` |

## Locked Contract & Invariants（无独立规格，或有架构/来源/跨片增量时必填；已有独立规格完整覆盖时整节删去）

- **锁定规则与边界（含 Out of Scope）**：
  - `<逐条无损列出精确阈值、业务规则、错误语义与明确不做>`
- **架构与来源基线**：`<dev-architect 定型签名/状态所有者/测试接缝，或外部路线复现命令、冻结基线与硬门禁>`
- **跨片新发现**：`<前片探路发现且后续切片须遵守的新约束；动态追加，无则删>`
