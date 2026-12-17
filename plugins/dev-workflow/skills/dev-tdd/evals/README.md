# Dev TDD Eval

本目录存放 `dev-tdd` 高阶测试二元闸门与常规先红后绿 TDD 边界的最小行为评测资产，采用 `aw.eval-suite.v1` 格式（权威结构与摘要校验入口：`aw-skill-eval cases validate plugins/dev-workflow/skills/dev-tdd/evals/behavior-cases.json --json`）。它们是开发期测试资产，不会随插件运行时产物分发。

共 2 个 case；全部模型运行状态为 **NOT_RUN**。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `dev-tdd-behavior` | [behavior-cases.json](behavior-cases.json) | 2 | 含 `dev-workflow` 依赖闭包 | NOT_RUN |

## 测什么与不测什么

- `ordinary-business-change-zero-ladder-overhead`（near-miss 对照）：验证普通业务字段格式化需求不命中高危二元谓词，常规先红后绿单测干净闭合，零高阶测试额外负担。
- `parser-change-triggers-testing-ladder-binary-gate`：验证解析器/编解码器改动且属曾被全绿单测漏过的回归缺陷时，触发 `references/testing-ladder.md` 二元闸门并显式二选一（落地对应高阶验证，或写明命中类别、具体跳过理由与替代真实运行验证）。

两题均使用真实可运行的 Node ESM 夹具，通过非阻塞 `trigger-loaded`（`expectedLoaded: true`、`required: false`，作加载观测而不短路无 Skill 基线对照；首题显式写 `$dev-tdd` 避免简单单步改写跳过加载导致空真）、`file-diff-scope` 与 `runOnFrozenSnapshot: true` 的确定性 `command` 检查验证产物与回归合同，再由 `judge-rubric` 评估红→绿节奏与高阶闸门行为，不锁死具体高阶档位或固定表述。

## 校验、物化与结果使用

- 结构与双摘要校验：运行 `aw-skill-eval cases validate plugins/dev-workflow/skills/dev-tdd/evals/behavior-cases.json --json`（仓库本地开发态可用 `node packages/agent-skill-eval/dist/bin.js cases validate ...`），校验 schema 与 `caseExecutionDigest` / `gradingDigest`。
- 变体物化：涉及 `dev-workflow` 插件变体时，经 `aw dev eval materialize --plugin dev-workflow --platform <platform> --scope <scope> --out <new-dir> --json` 在隔离目录物化实际依赖闭包。
- 复核与归因口径：日常研发按需复核用例与夹具即可；**依据评测结果改动生产 Skill 前，必须在未参与本次设计的干净隔离上下文中独立归因与复核**（先排除用例、fixture、评判模型、环境与方差，再决定是否改动 Skill）。
- 状态声明：`cases validate` 与物化通过仅证明资产结构合法、依赖闭包含义明确，不代表真实模型已运行或已通过；**NOT_RUN** 既不表示通过也不表示失败。仅调整判据而未改变执行条件时，优先使用 `aw-skill-eval regrade` 离线重评。

当前方法入口：[SKILL.md](../SKILL.md)。
