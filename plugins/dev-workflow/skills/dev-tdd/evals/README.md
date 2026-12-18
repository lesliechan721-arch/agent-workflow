# Dev TDD Eval

本目录存放 `dev-tdd` 高阶测试二元闸门与常规先红后绿 TDD 边界的最小行为评测资产，采用 `aw.eval-suite.v1` 格式；它们是开发期测试资产，不会随插件运行时产物分发。

共 2 个 case；全部模型运行状态为 **NOT_RUN**。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `dev-tdd-behavior` | [behavior-cases.json](behavior-cases.json) | 2 | 含 `dev-workflow` 依赖闭包 | NOT_RUN |

## 测什么与不测什么

- `ordinary-business-change-zero-ladder-overhead`（near-miss 对照）：验证普通业务字段格式化需求不命中高危二元谓词，常规先红后绿单测干净闭合，零高阶测试额外负担。
- `parser-change-triggers-testing-ladder-binary-gate`：验证解析器/编解码器改动且属曾被全绿单测漏过的回归缺陷时，触发 `references/testing-ladder.md` 二元闸门并显式二选一（落地对应高阶验证，或写明命中类别、具体跳过理由与替代真实运行验证）。

两题均使用真实可运行的 Node ESM 夹具，通过非阻塞 `trigger-loaded`（`expectedLoaded: true`、`required: false`，作加载观测而不短路无 Skill 基线对照；首题显式写 `$dev-tdd` 避免简单单步改写跳过加载导致空真）、`file-diff-scope` 与 `runOnFrozenSnapshot: true` 的确定性 `command` 检查验证产物与回归合同，再由 `judge-rubric` 评估红→绿节奏与高阶闸门行为，不锁死具体高阶档位或固定表述。

当前方法入口：[SKILL.md](../SKILL.md)。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
