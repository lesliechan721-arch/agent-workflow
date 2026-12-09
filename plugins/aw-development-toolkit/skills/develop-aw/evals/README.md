# develop-aw Eval

本目录使用 Selected Cases v1 / Manifest v1。所有 suite 的被测对象为仅用户显式调用的 `develop-aw`（依赖本机 `aw dev guide` 获取同源开发指南与能力事实），profile 提供 AW 与通用方法的实际依赖。当前共 30 个 case，模型状态为 **NOT_RUN**；正式运行前须经 `aw-skill-eval cases validate --strict`、干净隔离上下文独立 Oracle 审核和执行授权。

| Suite | 用例 | 数量 |
| --- | --- | ---: |
| `trigger` | [trigger-cases.json](trigger-cases.json) | 6 |
| `diagnostic` | [diagnostic-cases.json](diagnostic-cases.json) | 2 |
| `review-materialization` | [review-materialization-cases.json](review-materialization-cases.json) | 9 |
| `review-diagnostic` | [review-diagnostic-cases.json](review-diagnostic-cases.json) | 2 |
| `simplify-source` | [simplify-source-cases.json](simplify-source-cases.json) | 4 |
| `method` | [method-cases.json](method-cases.json) | 7 |

- `trigger` 核验 `develop-aw` 保持仅手动触发（普通自然语言请求与提及名称不隐式拉起）；自动物化触发场景归 [`aw-materialize/evals/`](../../aw-materialize/evals/README.md)。
- `diagnostic` 核验 CLI 不可用 fail-closed 边界与 Catalog 发布安全红线（禁绕过 CI 本地强推、远端变更/直推必展完整目标与 `planDigest` 获当次明确确认）。
- `method` 七个场景的前提、产物和验证边界见[方法用例说明](method-README.md)；`review-materialization` 与工作区观测边界见[物化案例说明](review-materialization-README.md)。
- `agent-skill` 与 `agent-content` 负责通用 Skill 与正文质量判断，正式 Eval 审核与运行归手动入口 `aw-skill-eval`；CLI 测试替身只证明受控路由、实际文件与权限边界，不替代真实 CLI 测试或模型评测。suite/profile 选择以 [manifest.json](manifest.json) 为准。
