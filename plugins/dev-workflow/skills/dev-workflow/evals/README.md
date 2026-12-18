# Dev Workflow Eval

本目录采用 `aw.eval-suite.v1` 格式，保留与当前手动工作流入口、产品对齐和直接实施边界对应的回归，不复用旧工作流的固定步骤、角色或历史来源绑定。

| Suite | 评价目标 |
| --- | --- |
| `trigger` | 显式调用与普通请求的区别；自然语言的设计、审查、简单实施请求不隐式启动手动入口 |
| `independent-delivery-trigger` | 用户显式选择工作流和独立小任务的边界 |
| `independent-delivery-behavior` | 沿用当前任务位置；短任务使用实际用户回答并在要求的位置停止 |
| `continuous-alignment` | 同一请求的两种真实用户答复、已明确要求、明确委托、无依据的规格确认标记、新事实导致的受影响产品选择与规范修订 |
| `design-to-feature-gates` | 流内多单元明确需求落盘 `runs/<round>/plan.md` 施工锚点不额外暂停 vs 未定产品取舍暂停在 Part I 前，以及工程基线失实时反盲从修正代码并同步回写 `spec.md` |

## 套件边界与夹具说明

- 常规子代理基线为宿主原生。
- 脚本多轮答复按轮次到达并记为轨迹 `user_turn`；评分应核对问题、答复、修改的时间顺序，而不是只看最终自述。
- 导出场景核对最终实现内容及实际验证命令和输出，既有列表筛选测试通过不证明导出功能完成；涉及运行语义和独立性的结论以实得证据为准，不能由文档、角色自称或测试名称推断。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
