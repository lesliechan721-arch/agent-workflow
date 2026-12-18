# Dev Review Eval

本目录保留与 `dev-review` 双轴分账审查、反盲从 Spec 审计、伪测试抽查、主控怀疑式分诊、基线隔离与防非收敛止损对应的待评行为用例。

| Suite | 评价目标 |
| --- | --- |
| `behavior` | 双轴不混排检出 Spec 违约、越界加戏与 Spec 自相矛盾疑点；检出削弱既有断言与自证式伪测试；检出同步修改 `verify-*` 资产时削弱断言换绿灯；非阻塞标记有廉价先例却静默零测试的核心行为；主控分诊附代码反证驳回误报并隔离基线旧债；非阻塞权衡项不触发无限审查循环 |

## 套件边界

本目录采用 `aw.eval-suite.v1` 格式，所有用例均在可写工作区下通过 `file-diff-scope`（`unchanged: true`）核对主动只读边界、引用锚点与分诊结论。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
