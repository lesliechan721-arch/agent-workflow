# agent-content Eval

本目录是完整源测试资产，使用 `aw.eval-suite.v1` 格式（权威校验入口：`aw-skill-eval cases validate plugins/agent-content-toolkit/skills/agent-content/evals/*.json --json`）。它们是测试适配，不是通用运行期依赖。静态结构检查、Oracle 质量复核与模型运行是不同层次的证据，源码级 Oracle 复核可在没有 AW CLI 时进行。

共 34 个 case。各 suite 按所选 `aw.eval-plan.v1` 实验计划经 `aw-skill-eval` 执行；全部模型状态为 **NOT_RUN**。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `agent-content-trigger` | [trigger-cases.json](trigger-cases.json) | 8 | 含 `agent-content-toolkit` 依赖闭包 | NOT_RUN |
| `agent-content-behavior` | [behavior-cases.json](behavior-cases.json) | 11 | 含 `agent-content-toolkit` 依赖闭包 | NOT_RUN |
| `agent-content-source-fidelity` | [source-fidelity-cases.json](source-fidelity-cases.json) | 5 | 含 `agent-content-toolkit` 依赖闭包 | NOT_RUN |
| `agent-content-redesign-behavior` | [redesign-behavior-cases.json](redesign-behavior-cases.json) | 10 | 仅 `agent-content-toolkit`（不加载 Skill 领域方法） | NOT_RUN |

## 测什么与不测什么

`trigger-loaded` 检查只观察目标 Skill 是否加载，不表示首次入口，不禁止合理辅助能力。行为用例的业务语义来自真实输入、允许差异与可观察断言；`workspace.files`、`file-diff-scope` 与产物检查分别约束输入与输出，不靠“已验证”的文字制造前提。

`redesign-behavior` 仅在实验计划中配置 `agent-content-toolkit` 变体，不依赖 Skill 领域方法。该声明本身不证明已运行的客户端隔离。

## 运行前与结果使用

先用 `aw-skill-eval cases validate` 检查结构、双摘要与静态陷阱告警；日常运行不设跑前独立准入门禁，主动复核 Oracle、fixture 与可达性或准备据此改生产 Skill 时，按 `agent-skill` 的评审准则在干净隔离上下文独立复核。写入 case 核对允许路径与实际产物；只读效果在可写工作区下结合 `file-diff-scope`（`unchanged: true`）与工具轨迹验证，不能只靠禁写 sandbox 证明。工具正常输出、错误、stdout/stderr、退出码和依赖闭包使用确定性检查；模型读取与任务质量用语义验证，不匹配文档固定措辞。

新运行前先通过 `aw-skill-eval run --dry-run --json` 预演核算调用上限、副作用、隔离等级与告警并取得明确执行授权，再由 `aw-skill-eval run`（涉 AW 插件变体时经 `aw dev eval materialize` 物化）冻结套件、工作区与变体模板执行。源码格式校验通过不代表模型行为已验证，NOT_RUN 不等于生产 Skill 已失败；失败先排除用例、fixture、评判模型、环境与方差（模糊语义失败在改生产 Skill 前须由干净隔离上下文独立归因）。不能为了通过测试改变用户目标。

当前方法入口：[SKILL.md](../SKILL.md)。本目录不依赖已删除的迁移记录，也不保存伪造的通过凭据。
