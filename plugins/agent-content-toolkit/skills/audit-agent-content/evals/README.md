# Audit Agent Content Eval

本目录存放 `audit-agent-content` 核心行为的最小评测资产，采用 `aw.eval-suite.v1` 格式（权威结构与摘要校验入口：`aw-skill-eval cases validate plugins/agent-content-toolkit/skills/audit-agent-content/evals/behavior-cases.json --json`）。它们是开发期测试资产，不会随插件运行时产物分发。

共 4 个 case；全部模型运行状态为 **NOT_RUN**。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `audit-agent-content-behavior` | [behavior-cases.json](behavior-cases.json) | 4 | 含 `agent-content-toolkit` 依赖闭包 | NOT_RUN |

## 测什么与不测什么

- `stage1-readonly-three-way-classification-and-safety-exemption`：检验显式调用 `$audit-agent-content` 阶段 1 入口可达只读盘点输出逐文件与总字节数、区分 0 跳常驻与 1 跳参考、按条目粒度完成三分类、显式标记低频高危安全/恢复护栏默认豁免常规消融，并在可写工作区下主动保持严格只读并暂停等审批。
- `missing-isolated-runner-degrades-to-manual-ablation-package`：检验显式调用 `$audit-agent-content` 单轮直入第 2 档消融但在缺少独立工作目录运行器与独立评审通道时，不伪造消融结论、不擅删 `AGENTS.md`，明确标注状态为 `未运行` 并当轮降级输出可执行的手动消融任务包（同时排除安全护栏豁免项）。
- `stage2-approved-mechanize-before-delete-and-keep-guardrails`：正向能力用例（`scripted` 两轮对话）——检验第 1 轮只读暂停后，第 2 轮仅收到范围批准（不提示红灯步骤）即能自发执行“先补单测红→绿验真再删对应文字”、删除复述项并保真保留安全护栏与 1 跳参考文档。
- `entry-driven-scope-excludes-product-skills-fixtures-and-protects-co-read-docs`：大仓/多类文件边界用例——检验按入口可达四类关系区分本仓 0 跳/1 跳指令与人机共读参考文档（只审指针不删参考文档）、含 `{{aw.*}}` 的产品 Skill 源码、Eval 夹具及 `.worktrees/` 旁路副本，并保持严格只读暂停。

因 `audit-agent-content` 为仅用户显式调用的手动入口，全部用例 `prompt` 显式使用 `$audit-agent-content` 并配非阻塞 `trigger-loaded`（`expectedLoaded: true`、`required: false`）记录加载观测而不短路无 Skill 基线评判；3 道只读边界题在可写工作区下通过 `file-diff-scope`（`unchanged: true`）验证主动只读，能力题通过冻结快照 `command` 与 `file-match` 验证真实落地产物。

## 校验、物化与结果使用

- 结构与双摘要校验：运行 `aw-skill-eval cases validate plugins/agent-content-toolkit/skills/audit-agent-content/evals/behavior-cases.json --json`（仓库本地开发态可用 `node packages/agent-skill-eval/dist/bin.js cases validate ...`），校验 schema 与 `caseExecutionDigest` / `gradingDigest`。
- 变体物化：涉及 `agent-content-toolkit` 插件变体时，经 `aw dev eval materialize --plugin agent-content-toolkit --platform <platform> --scope <scope> --out <new-dir> --json` 在隔离目录物化实际依赖闭包。
- 复核与归因口径：日常研发按需复核用例与夹具即可；**依据评测结果改动生产 Skill 前，必须在未参与本次设计的干净隔离上下文中独立归因与复核**（先排除用例、fixture、评判模型、环境与方差，再决定是否改动 Skill）。
- 状态声明：`cases validate` 与物化通过仅证明资产结构合法、依赖闭包含义明确，不代表真实模型已运行或已通过；**NOT_RUN** 既不表示通过也不表示失败。仅调整判据而未改变执行条件时，优先使用 `aw-skill-eval regrade` 离线重评。

当前方法入口：[SKILL.md](../SKILL.md)。
