# Implementation Plan · <task> (<round>)

> 填写提示（生成 `plan.md` 后可删本段）：主协调者独占写，本文件是 `Stage`、`Budget`、切片 DAG 与状态的唯一真相源。已有规格覆盖处只留章节指针、写范围与验收命令。其余精确规则、边界与逐片验收无损写入下方契约或 `tasks/<NN>`，禁贴源码。

- **Spec / Anchor**: `<已确认规格（spec.md/设计文档/任务单）| 来源路线锚点 | 无独立规格（详见下方 Contract & Invariants）>`
- **Required Reads**: `<开工/派发核对、上下文压缩或续跑前必读原文路径：spec.md Part I+II（§4–§6）、prototypes/<topic>/verdict.md、当前切片 tasks/<NN>、本文件 Contract & Invariants（按实际存在填入并保留本行，禁凭压缩摘要派发或施工）>`
- **Baseline**: `<branch> @ <commit-sha>`
- **Stage**: `<awaiting_approval | executing | verifying | delivered>`（前置联审分诊前填 `-`）
- **Budget**: `<总上限与已用量（含前置联审至多 1 次、Phase 4 审查 ≤2 轮及获批有界终态复核至多 1 次；派发前入账，换会话不重置，禁借新建 runs/r<N+1> 复活预算）>`
- **Done Predicate**: `<可证伪的整体真实运行完成谓词（外部路线必含来源硬门禁）>`

## Throughput Check（仅 ≥2 切片或同波并发写保留；单切片整节删去）

1. **Blocking first steps**: `<先决合同/脚手架或 n/a>`
2. **Independent frontier**: `<可并行切片（worktree）vs 顺序串行外派切片（共享集成工作区）>`
3. **Shared mutable state**: `<唯一写者与集成者或 n/a>`
4. **Dispatch & isolation**: `<各片按需外派 [serial · domain] / [worktree · domain] 或主控直写分工与隔离说明>`

## Tasks

状态枚举：`ready` | `in_progress` | `blocked` | `verified` | `dropped`。第 3 列必填契约条目或任务书指针、写范围（改共享契约先检索全仓含跨包/测试消费者；串行且独立模块/测试子目录无无关脏改动时优先按子目录授权，仍点明核心目标文件并列同目录禁改项）与验收命令，外派标 `[serial · domain]` 或 `[worktree · domain]`。并发 worktree 派发前按 `references/parallel-worktree.md` 建卡，用户要求审任务书时另按 `assets/task-template.md` 在开工前建 `tasks/<NN>-<slug>.md`。共享工作区未提交时第 6 列写实测命令与结果摘要。

| ID | Title | Contract, Scope & Verify | Blocked by | Status | Evidence / Commit |
| --- | --- | --- | --- | --- | --- |
| `01` | `<高风险探路/基础切片>` | `<§4/#1 或 Contract & Invariants 条目；写范围；独立验收命令 [serial · backend]>` | `None` | `ready` | `-` |
| `02` | `<并行切片 A>` | `<§4/#2 或 tasks/02；写范围；独立验收命令 [worktree · backend]>` | `01` | `blocked` | `-` |
| `03` | `<并行切片 B>` | `<§4/#3 或 tasks/03；写范围；独立验收命令 [worktree · frontend]>` | `01` | `blocked` | `-` |

## Active Executions（仅含外派切片或在途前置联审保留；无则整节删去）

| Task | Run Handle / Worker | Worktree / Branch | Started |
| --- | --- | --- | --- |
| `<切片号或 pre-plan>` | `<句柄或执行者>` | `<工作树与分支或 ->` | `<启动时间>` |

## Contract & Invariants

> 无独立规格或有架构增量、来源门禁、跨片新发现时必填。已有独立规格完整覆盖时可删本节。`Done Predicate`、`tasks/<NN>` 与跨片新发现同样按下列来源分栏或引用对应条目。保留精确阈值、例外和错误语义。

### 用户已确认（含 Out of Scope，变更须用户确认）

- `<用户逐字原话及显式拍板的产品取舍与明确不做；整案回复“确认”带入的可替换子机制、工具与跳数归下方工程基线>`

### 工程基线（可反证）

- **既有公开/外部契约**：`<出处、适用范围、复现命令或冻结基线与来源硬门禁>`
- **本轮拟定机制**：`<含整案确认带入的工程/指令子机制、接口签名、状态所有者、测试接缝及待验证假设>`
- **跨片新发现**：`<按来源补入对应栏，注明证据及受影响切片，无则删>`
