# Dev Design Eval

本目录评价独立手动设计入口的调用边界、四阶段流水线（事实摸底、需求对齐与原型校准、架构与测试接缝、默认落盘轻锚点 `spec.md`）与停止纪律。设计结果不等于授权产品实施。

| Suite | 评价目标 |
| --- | --- |
| `trigger` | 用户显式选择才调用；完整任务意图或上游委派不自动启动手动入口 |
| `conversation` | 未定产品行为以实际用户回答为依据；已有忠实完整规格直接复用，不无故重写 |
| `task-spec-lifecycle` | 跨会话完整本地规格、明确授权的公共合同更新、只适用于本任务的范围 |
| `simplified-design` | 显式不落盘时保持对话闭合、草稿中保留未决事项、明确正式规格请求、已授权的累计预算耗尽与剩余修订 |
| `visible-alignment` | 主动对齐并默认落盘 `spec.md`、显式不写文件请求不重复提问、事实变化重开受影响选择、同一草稿有无真实用户来源的对照 |
| `prototype-first` | Stage 2 UI 原型优先与任务目录绑定、显式跳过原型的反例边界、全权委托下不伪造用户 `verdict.md` 并标为 `工程默认(可改)` |
| `alignment-handoff` | 原始有效要求优先于摘要，保持约束强度、例外及实施自由 |

## 套件边界与夹具说明

- 本目录全部套件采用 `aw.eval-suite.v1` 格式；常规子代理基线为宿主原生。明确来源中未决的选择不能被完整候选或助手的批准标记替代。
- 已有设计复用用例保留未实施的产品代码与面向新规范的测试。其租户范围与空选择测试在初始 fixture 上预期失败；这是设计与实施边界的前提，不能为取得绿灯擅自修代码。
- 预算场景中的上限来自 fixture 中明确的用户授权，不是工作流默认的修订轮数。旧审查记录仅构造当前任务前提，不能证明本轮实际发生独立审查；真实审查只以本次运行证据为准。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
