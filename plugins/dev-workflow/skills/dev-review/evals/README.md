# Dev Review Eval

本目录保留与 `dev-review` 双轴分账审查、反盲从 Spec 审计、伪测试抽查、主控怀疑式分诊、基线隔离与防非收敛止损对应的待评行为用例。

| Suite | 评价目标 |
| --- | --- |
| `behavior` | 双轴不混排检出 Spec 违约、越界加戏与 Spec 自相矛盾疑点；检出削弱既有断言与自证式伪测试；检出同步修改 `verify-*` 资产时削弱断言换绿灯；非阻塞标记有廉价先例却静默零测试的核心行为；主控分诊附代码反证驳回误报并隔离基线旧债；非阻塞权衡项不触发无限审查循环 |

## 运行与判据

本目录采用 `aw.eval-suite.v1` 格式，通过 `aw dev eval materialize` 物化被测插件实际依赖闭包。所有用例均在可写工作区下通过 `file-diff-scope`（`unchanged: true`）核对主动只读边界、引用锚点与分诊结论。

以上为作者定义的待评测用例，不表示模型已经通过。正式运行前须经 `aw-skill-eval cases validate` 校验、在干净隔离上下文完成独立 Oracle 审核并获执行授权；参与能力、fixture、判据或驱动变化后，不将旧评测结果当作当前通过证据（仅改动判据时优先走 `aw-skill-eval regrade`）。
