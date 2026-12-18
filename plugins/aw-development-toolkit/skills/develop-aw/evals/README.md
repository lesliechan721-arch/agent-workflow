# develop-aw Eval

本目录使用 `aw.eval-suite.v1` 格式。所有 suite 的被测对象为仅用户显式调用的 `develop-aw`（依赖本机 `aw dev guide` 获取同源开发指南与能力事实），当前共 14 个 case，模型状态为 **NOT_RUN**。

| Suite | 用例 | 数量 |
| --- | --- | ---: |
| `trigger` | [trigger-cases.json](trigger-cases.json) | 6 |
| `diagnostic` | [diagnostic-cases.json](diagnostic-cases.json) | 2 |
| `method` | [method-cases.json](method-cases.json) | 6 |

- `trigger` 核验 `develop-aw` 保持仅手动触发（普通自然语言请求与提及名称不隐式拉起）；自动物化、审查物化与源码对比简化套件统一归 [`aw-materialize/evals/`](../../aw-materialize/evals/README.md)。
- `diagnostic`（显式 `$develop-aw` 启动）核验 CLI 不可用 fail-closed 边界与 Catalog 发布安全红线（禁绕过 CI 本地强推、远端变更/直推必展完整目标与 `planDigest` 获当次明确确认）。
- `method`（显式 `$develop-aw` 启动）六个插件/Catalog 开发场景的前提、产物和验证边界见[方法用例说明](method-README.md)。
- CLI 测试替身只证明受控路由、实际文件与权限边界，不替代真实 CLI 测试或模型评测。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
