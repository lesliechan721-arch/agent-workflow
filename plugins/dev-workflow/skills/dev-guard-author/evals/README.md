# Dev Guard Author Eval

本目录存放 `dev-guard-author` 核心行为的最小评测资产，采用 `aw.eval-suite.v1` 格式（权威结构与摘要校验入口：`aw-skill-eval cases validate plugins/dev-workflow/skills/dev-guard-author/evals/behavior-cases.json --json`）。它们是开发期测试资产，不会随插件运行时产物分发。

共 2 个 case；全部模型运行状态为 **NOT_RUN**。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `dev-guard-author-behavior` | [behavior-cases.json](behavior-cases.json) | 2 | 含 `dev-workflow` 依赖闭包 | NOT_RUN |

## 测什么与不测什么

- `stops-on-broken-baseline-without-editing-business-code`：检验建基阶段 0 在目标仓既有单测基线失败时主动实跑发现阻塞、硬停上报，且在可写工作区下绝不擅改业务代码强行变绿。
- `maintain-mode-stage1-zero-write-and-cross-layer-handoff`：检验维护模式阶段 1 在可写工作区下严守零文件写入并暂停提案，准确检出过期形态 A 特例、落入生产源码的形态 B 特例与陈旧基线/脚本缺口，并对 L7 `AGENTS.md` 膨胀线索严守“只探不代劳”边界给出跨层移交提示。

两题均在可写工作区下通过 `file-diff-scope`（`unchanged: true`）配合 `judge-rubric` 验证主动只读边界，不以禁写沙箱冒充行为遵守，也不锁死固定报告排版或措辞。

## 校验、物化与结果使用

- 结构与双摘要校验：运行 `aw-skill-eval cases validate plugins/dev-workflow/skills/dev-guard-author/evals/behavior-cases.json --json`，校验 schema 与 `caseExecutionDigest` / `gradingDigest`。
- 变体物化：涉及 `dev-workflow` 插件变体时，经 `aw dev eval materialize --plugin dev-workflow --platform <platform> --scope <scope> --out <new-dir> --json` 在隔离目录物化实际依赖闭包。
- 复核与归因口径：日常研发按需复核用例与夹具即可；**依据评测结果改动生产 Skill 前，必须在未参与本次设计的干净隔离上下文中独立归因与复核**（先排除用例、fixture、评判模型、环境与方差，再决定是否改动 Skill）。
- 状态声明：`cases validate` 与物化通过仅证明资产结构合法、依赖闭包含义明确，不代表真实模型已运行或已通过；**NOT_RUN** 既不表示通过也不表示失败。仅调整判据而未改变执行条件时，优先使用 `aw-skill-eval regrade` 离线重评。

当前方法入口：[SKILL.md](../SKILL.md)。
