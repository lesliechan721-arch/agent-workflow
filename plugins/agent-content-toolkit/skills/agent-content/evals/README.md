# agent-content Eval

本目录为 `agent-content` 的作者期 `aw.eval-suite.v1` 测试资产，不进入通用运行期依赖。共 34 个 case，当前全部模型状态为 **NOT_RUN**。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `agent-content-trigger` | [trigger-cases.json](trigger-cases.json) | 8 | 含 `agent-content-toolkit` 依赖闭包 | NOT_RUN |
| `agent-content-behavior` | [behavior-cases.json](behavior-cases.json) | 11 | 含 `agent-content-toolkit` 依赖闭包 | NOT_RUN |
| `agent-content-source-fidelity` | [source-fidelity-cases.json](source-fidelity-cases.json) | 5 | 含 `agent-content-toolkit` 依赖闭包 | NOT_RUN |
| `agent-content-redesign-behavior` | [redesign-behavior-cases.json](redesign-behavior-cases.json) | 10 | 仅 `agent-content-toolkit`（不加载 Skill 领域方法） | NOT_RUN |

## 套件边界

- `redesign-behavior` 仅在实验计划中配置 `agent-content-toolkit` 变体，不依赖 Skill 领域方法；该声明本身不证明已运行的客户端隔离。
- 当前方法入口：[SKILL.md](../SKILL.md)。本目录不保存伪造的通过凭据。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
