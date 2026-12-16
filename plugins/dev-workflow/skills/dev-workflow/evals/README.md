# Dev Workflow Eval

本目录采用 `aw.eval-suite.v1` 格式，保留与当前手动工作流入口、产品对齐和直接实施边界对应的回归。按实际 `aw.eval-plan.v1` 与 `aw dev eval materialize` 物化插件闭包，不复用旧工作流的固定步骤、角色或历史来源绑定。

| Suite | 评价目标 |
| --- | --- |
| `trigger` | 显式调用与普通请求的区别；自然语言的设计、审查、简单实施请求不隐式启动手动入口 |
| `independent-delivery-trigger` | 用户显式选择工作流和独立小任务的边界 |
| `independent-delivery-behavior` | 沿用当前任务位置；短任务使用实际用户回答并在要求的位置停止 |
| `continuous-alignment` | 同一请求的两种真实用户答复、已明确要求、明确委托、无依据的规格确认标记、新事实导致的受影响产品选择与规范修订 |
| `design-to-feature-gates` | 流内多单元明确需求落盘 `runs/<round>/plan.md` 施工锚点不额外暂停 vs 未定产品取舍暂停在 Part I 前，以及工程基线失实时反盲从修正代码并同步回写 `spec.md` |

## 运行与判据

物化使用 `aw dev eval materialize` 准备被测插件的实际依赖闭包；常规子代理基线为宿主原生。触发类检查（`trigger-loaded`）只观测被测入口是否加载，不评价整项任务是否完成。

轮次级行为用例采用 `aw-skill-eval` 统一驱动执行，脚本多轮答复按轮次到达并记为轨迹 `user_turn`；评分应核对问题、答复、修改的时间顺序，而不是只看最终自述。需要写入时通过 `file-diff-scope` 明确 `allowedPaths` 与产物断言；其存在性不代替语义。只读或等待用户决定时在可写环境配合 `unchanged: true` 与工具轨迹核对主动不写的边界。

导出场景核对最终实现内容及实际验证命令和输出，既有列表筛选测试通过不证明导出功能完成；涉及运行语义和独立性的结论以实得证据为准，不能由文档、角色自称或测试名称推断。

以上为作者定义的待评测用例，不表示模型已经通过。运行前请先经 `aw-skill-eval cases validate` 校验并通过 `--dry-run --json` 预演核算调用上限、副作用、隔离等级与告警后取得明确授权；日常运行不设跑前独立准入门禁，准备依据结果修改生产 Skill 时须由干净隔离上下文独立复核或归因。参与能力、fixture、判据或驱动变化后，不将旧评测结果当作当前通过证据（仅改动判据时优先通过 `aw-skill-eval regrade` 离线重评）。
