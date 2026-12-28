# Task <NN> · <Title>

> 切片状态（`Status`）与 DAG 依赖（`Blocked by`）由 `plan.md` 单源维护；本文件仅记录任务合同与核验后的 `Execution Record`。行为与验收逐项沿用计划的来源分栏或条目指针，区分用户已确认、既有公开/外部契约和本轮拟定机制。

- **Write Scope**: `<白名单子目录或文件（覆盖受改契约跨包/测试消费者；串行干净独立子目录优先按子目录授权，点明核心目标文件并列禁改项）；共享文件唯一集成者>`
- **Report Path**: `<任务目录绝对路径（默认 <过程根>/.dev-workflows/<task>/）下的 runs/<round>/handoffs/task-<NN>-report.md>`

## What to build

- **端到端行为**：<本切片交付的可观察变化、关键边界与失败/取消语义>
- **权威指针**：任务目录绝对路径（显式或已追踪仓内规格传当前集成工作区绝对路径）下的 `spec.md §X.Y`、`runs/<round>/plan.md`（含 `Contract & Invariants` 与跨片新发现，如有）、`prototypes/<topic>/verdict.md` 与不可变原型快照路径、`research/<topic>.md` 或来源路线锚点（已证根因/行为基线/获批提案/冻结性能基线/卡片 `ID`，删去不适用项）
- **定型契约摘录（可选）**：<仅按需摘录架构/原型已定型的类型签名、Schema 或状态约束；**严禁粘贴易过时的实现源码**>

## Acceptance Criteria

- [ ] `<可观察行为验收项 1>`
- [ ] `<可观察行为验收项 2>`
- **行为测试（先红后绿或显式豁免）**：`<修前红→修后绿测试命令，或写明无廉价稳定测试路径的跳过理由与替代可执行实测>`
- **真实运行验收**：`<仅填真实运行表面（如 CLI / API / 浏览器 / 真实样本或无 mock 公开接口实跑）与独立可观察预期，不以 mock/替身单测替代>`

## Execution Record

> 以下字段由主协调者亲自核验后独占回填。

- **Commit / Report**: `<commit SHA 或未提交改动对应的回执路径>`
- **Verdict**: `<VERIFIED | NOT VERIFIED | INCONCLUSIVE>`
- **Notes**: `<关键取舍、偏差或阻塞原因>`
