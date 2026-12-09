# aw-materialize Eval

本目录使用 Selected Cases v1 / Manifest v1，被测对象为模型可自动调用的 `aw-materialize`。当前共 14 个 case，模型状态为 **NOT_RUN**；正式运行前须经 `aw-skill-eval cases validate --strict`、干净隔离上下文独立 Oracle 审核与执行授权。

| Suite | 用例 | 数量 |
| --- | --- | ---: |
| `trigger` | [trigger-cases.json](trigger-cases.json) | 10 |
| `method` | [method-cases.json](method-cases.json) | 4 |

- `trigger` 覆盖正例（含 `skillIncludes`、`fragments`、`skillRuntimeFiles`、动态 `artifacts` / Agent 占位符、缺失目标 profile final 及与 `$agent-skill` 协同评审/重构）与高价值 near-miss 负例（`kind: "command"` 命令插件、`packages/` CLI/Core 源码与夹具、纯静态标准 Skill、终端用户插件帮助，以及新建插件/配置设计/Catalog 发布）。
- `method` 覆盖核心物化与权威源映射闭环、严格只读源码禁构建边界、`stale` final 不可复用以及 CLI 不可用 fail-closed 边界。
- `fixtures/deny-cli-bin` 是显式 CLI 不可用测试替身，仅用于验证 `self check` 失败后停手，不代表真实 CLI 集成证据。
