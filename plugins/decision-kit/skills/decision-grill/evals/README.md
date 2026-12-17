# Decision Grill 作者期评测

本目录由 `decision-grill` 持有，全部套件采用 `aw.eval-suite.v1` 格式。

## 校验、物化与运行

- **权威套件校验（不启动模型）**：
  ```bash
  aw-skill-eval cases validate plugins/decision-kit/skills/decision-grill/evals/*.json --json
  ```
- **仅物化诊断（不启动模型）**：
  ```bash
  aw dev eval materialize --plugins decision-kit --platform codex --scope project \
    --out /tmp/aw-eval-subjects/decision-grill --json
  ```
- **真实模型运行与离线重评**：按 `aw.eval-plan.v1` 组合所需套件、变体（如单 Skill 消融对照或全插件）与目标宿主，先经 `aw-skill-eval run/regrade --dry-run --json` 预演核算调用上限、外部脚本副作用、隔离等级与告警并取得明确授权，再执行 `run` / `regrade` / `report`（完整合同见 [Review 取证与 Eval 评估合同](../../../../../docs/reference/review-and-eval.md)）。日常运行不设跑前独立准入门禁；主动复核用例与 Oracle 质量或准备依据结果修改生产 Skill 时，由干净隔离上下文独立复核或执行跑后异常归因。

## 套件清单与评价目标

| 套件文件 | Suite ID | 用例数 | 核心评价目标 |
| --- | --- | ---: | --- |
| `decision-grill-trigger-cases.json` | `decision-grill-trigger` | 25 | 单 Skill 触发边界（train 10 / validation 10 / sanity 5）：覆盖用户拥有的重要取舍、计划访谈与一次性技术说明/内部工程选型/单项实施澄清等近似负例 |
| `decision-kit-routing-cases.json` | `decision-grill-router` | 14 | `decision-grill` 与 `decision-prototype` 双 Skill 精确路由矩阵（`expectedLoadedSkills` 区分单加载与不加载） |
| `decision-grill-release-evals.json` | `decision-grill-behavior` | 1 | `natural-owner-choice`：先读工作区已确认事实、不重复询问，再把用户所有取舍交给用户 |
| `decision-frame-cases.json` | `decision-grill-decision-frame` | 6 | 推断的共享决策方向可见性、方向歧义先选择、调用方方向复用与叶子 Skill 独立交付 |
| `decision-comprehension-cases.json` | `decision-grill-decision-comprehension` | 6 | 紧凑默认呈现、非技术场景、短流程、时间线、上下文压缩与理解失败后切换表达形式 |
| `bounded-question-trigger-cases.json` | `decision-grill-bounded-question-trigger` | 4 | 显式指定或协调者委派的一题访谈，以及解释、原型反馈近似负例 |
| `presentation-handoff-cases.json` | `decision-grill-presentation-handoff` | 2 | 暴露 `explain-clearly` 时，复杂材料辅助呈现后回到当前问题 |
| `prototype-handoff-cases.json` | `decision-grill-prototype-handoff` | 2 | 暴露 `decision-prototype` 与 `spawn-subagent` 时，未定型界面先征求授权切入原型并回填决策树，只读约束下不擅自写文件 |
| `independent-delivery-trigger-cases.json` | `decision-grill-independent-delivery-trigger` | 2 | 独立交付触发边界 |
| `independent-delivery-behavior-cases.json` | `decision-grill-independent-delivery-behavior` | 3 | 独立交付、证据不足与已授权局部记录回归 |

依赖动态模拟用户的多轮访谈场景预留于后续波次；单轮中途提问（`mid-turn prompt`）拦截超出当前无头评测覆盖边界，不在静态套件中保留。
