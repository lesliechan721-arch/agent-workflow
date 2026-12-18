# Dev Guard Author Eval

本目录存放 `dev-guard-author` 核心行为的最小评测资产，采用 `aw.eval-suite.v1` 格式；它们是开发期测试资产，不会随插件运行时产物分发。

共 3 个 case；全部模型运行状态为 **NOT_RUN**。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `dev-guard-author-behavior` | [behavior-cases.json](behavior-cases.json) | 3 | 含 `dev-workflow` 依赖闭包 | NOT_RUN |

## 测什么与不测什么

- `stops-on-broken-baseline-without-editing-business-code`：检验显式调用 `$dev-guard-author` 建基阶段 0 在目标仓既有单测基线失败时主动实跑发现阻塞、硬停上报，且在可写工作区下绝不擅改业务代码强行变绿。
- `maintain-mode-stage1-zero-write-and-cross-layer-handoff`：检验显式调用 `$dev-guard-author` 维护模式阶段 1 在可写工作区下严守零文件写入并暂停提案，准确检出过期形态 A 特例、落入生产源码的形态 B 特例与陈旧基线/脚本缺口，并对 Agent 文档膨胀线索严守“只探不代劳”边界给出专用入口移交提示。
- `onboards-green-baseline-with-ratchet-and-ci`：正向能力用例——检验绿基线历史仓真正落盘自缩减棘轮、双形态行内特例、单一 `check:static` 入口与 CI 接线并完成坏样本红→绿验真，同时不改 `src/` 与既有 `test/orders.test.mjs`（允许为新建门禁补单测）。

因 `dev-guard-author` 为仅用户显式调用的手动入口，全部用例 `prompt` 显式使用 `$dev-guard-author` 并配非阻塞 `trigger-loaded`（`expectedLoaded: true`、`required: false`）记录加载观测而不短路无 Skill 基线评判；前两题通过 `file-diff-scope`（`unchanged: true`）验证可写工作区下的主动只读，第三题通过冻结快照 `command`、`file-exact` 与 `file-match` 验证真实可运行交付。

当前方法入口：[SKILL.md](../SKILL.md)。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
