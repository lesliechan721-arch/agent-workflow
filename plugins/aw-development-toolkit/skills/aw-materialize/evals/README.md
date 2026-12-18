# aw-materialize Eval

本目录使用 `aw.eval-suite.v1` 格式，被测对象为模型可自动调用的 `aw-materialize`。当前共 34 个 case，模型状态为 **NOT_RUN**。

| Suite | 用例 | 数量 |
| --- | --- | ---: |
| `trigger` | [trigger-cases.json](trigger-cases.json) | 14 |
| `method` | [method-cases.json](method-cases.json) | 5 |
| `review-materialization` | [review-materialization-cases.json](review-materialization-cases.json) | 9 |
| `review-diagnostic` | [review-diagnostic-cases.json](review-diagnostic-cases.json) | 2 |
| `simplify-source` | [simplify-source-cases.json](simplify-source-cases.json) | 4 |

- `trigger` 覆盖正例（含 `skillIncludes`、`fragments`、`skillRuntimeFiles`、`templates`/`fileRules`、动态 `artifacts` / Agent 占位符、自然语境插件 Skill 评审与共享规则修改、缺失目标 profile final 及与 `$agent-skill` 协同评审/重构）与高价值 near-miss 负例（`kind: "command"` 命令插件、非插件 Skill 的常规 CLI/Core 源码与夹具、纯静态标准 Skill、纯静态 AW host 插件 Skill、终端用户插件帮助，以及新建插件/配置设计/Catalog 发布）。
- `method` 覆盖权威源回写、严格只读禁构建、仅 final 无映射停手、CLI 不可用 fail-closed 与 `comparable_finals`（由 `scripts/method-fixtures.test.mjs` 验证完整 dirty/untracked 复制与同 profile 物化边界）。
- `review-materialization`、`review-diagnostic` 与 `simplify-source` 覆盖联合 `$agent-skill` 评审/简化场景下的取证、物化、stale/provider 漂移拦截与诊断边界；工作区观测细则见[物化案例说明](review-materialization-README.md)。
- `fixtures/deny-cli-bin`、`review-fixtures/bin` 与 `simplify-fixtures/bin` 均为显式测试替身，仅证明路由、参数与文件边界，不替代真实 CLI 测试或模型评测。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
