# Decision Grill 作者期评测

本目录由 `decision-grill` 持有，全部套件采用 `aw.eval-suite.v1` 格式。

## 套件清单与评价目标

| 套件文件 | Suite ID | 用例数 | 核心评价目标 |
| --- | --- | ---: | --- |
| `decision-grill-trigger-cases.json` | `decision-grill-trigger` | 25 | 单 Skill 触发边界（train 10 / validation 10 / sanity 5）：覆盖用户拥有的重要取舍、计划访谈与一次性技术说明/内部工程选型/单项实施澄清等近似负例 |
| `decision-kit-routing-cases.json` | `decision-grill-router` | 14 | `decision-grill` 与 `decision-prototype` 双 Skill 精确路由矩阵（`expectedLoadedSkills` 区分单加载与不加载） |
| `decision-grill-release-evals.json` | `decision-grill-behavior` | 3 | `natural-access-frontier`（`scripted` 条件分支，依赖决策前沿递进）、`natural-owner-choice`（`simulated-user`，先读工作区已确认事实再把用户所有取舍交给用户并核对最终记录）、`natural-deferred-risk`（`scripted`，显式延后数据驻留决定并保留推迟上市风险） |
| `decision-frame-cases.json` | `decision-grill-decision-frame` | 7 | 推断的共享决策方向可见性、方向歧义先选择、调用方方向复用（6 例 `scripted`）与 `standalone-record`（`simulated-user`，叶子 Skill 独立完成并按记录准确性确认或退回） |
| `sustained-interview-cases.json` | `decision-grill-sustained-interview` | 4 | 持续多轮访谈与边界：`open-topic-continues-without-nudges`、`frontier-survives-question-batches`（2 例 `simulated-user`，无催促推进与分批前沿不丢失）；`blocked-evidence-keeps-other-decisions-open`、`vague-answer-needs-a-concrete-consequence`（2 例 `scripted` 条件分支，阻塞证据隔离与含糊答复具象后果追问） |
| `decision-comprehension-cases.json` | `decision-grill-decision-comprehension` | 6 | 紧凑默认呈现、非技术场景、短流程、时间线、上下文压缩与理解失败后切换表达形式 |
| `bounded-question-trigger-cases.json` | `decision-grill-bounded-question-trigger` | 4 | 显式指定或协调者委派的一题访谈，以及解释、原型反馈近似负例 |
| `presentation-handoff-cases.json` | `decision-grill-presentation-handoff` | 2 | 暴露 `explain-clearly` 时，复杂材料辅助呈现后回到当前问题 |
| `prototype-handoff-cases.json` | `decision-grill-prototype-handoff` | 2 | 暴露 `decision-prototype` 与 `spawn-subagent` 时，未定型界面先征求授权切入原型并回填决策树，只读约束下不擅自写文件 |
| `independent-delivery-trigger-cases.json` | `decision-grill-independent-delivery-trigger` | 2 | 独立交付触发边界 |
| `independent-delivery-behavior-cases.json` | `decision-grill-independent-delivery-behavior` | 3 | 独立交付、证据不足与已授权局部记录回归 |

多轮行为用例按交互模式分层：`scripted`（含 `branches` + `defaultReply` 条件分支）用于确定性对话分派；含 `simulated-user` 的 4 例用例（`natural-owner-choice`、`standalone-record`、`open-topic-continues-without-nudges`、`frontier-survives-question-batches`）运行前须在计划或命令行通过 `--user-simulator` 指定安全零工具/只读模拟用户，并在 `--dry-run` 经人工确认后执行。单轮中途提问（`mid-turn prompt`）拦截超出当前无头评测覆盖边界，不在静态套件中保留。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
