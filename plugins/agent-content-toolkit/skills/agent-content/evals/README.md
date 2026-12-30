# agent-content Eval

本目录使用 `aw.eval-suite.v1` 格式，被测对象为 `agent-content`。夹具严格使用外部非 Skill 工程文档（不含 `SKILL.md` / `openai.yaml`），与 `agent-skill` 套件物理正交。

> **重要隔离红线**：运行本套件的评测计划**必须使用 `subject.kind: "aw-plugins"`**（通过构建/物化确定性剥离 `evals/`），**严禁将本源码目录直接传给 `subject.kind: "skill-dirs"`**（`copyTree` 不会剥离 `evals/`，会导致题面与 Oracle 泄漏给被测模型）。

## 用例与条款覆盖映射

已完成双宿主校准（Codex `gpt-6.3-astra @ low` / AGY `gemini-4-neon @ low` 交叉互评，`n=1`，无回归）与独立归因复核。**未在下方映射表覆盖的条款，在未来内容消融中一律标为 `未验证`，不得视为可删。**

| Case ID | 角色标签 | 覆盖条款域 | 校准状态与边界注记 |
| --- | --- | --- | --- |
| `ac1-cli-and-source-pruning-traps` | `capability-gain`, `compare-eligible` | 三分类剪枝、CLI/环境事实防猜测双边防线、已闭环历史项筛除、去免责尾句与安全红线保留 | `CALIBRATED_REGRESSION_GUARD`（双宿主无 Skill 满天花板，定位为防过度删减/防漏红线回归护栏） |
| `ac2-broken-decision-model-readonly` | `capability-gain`, `compare-eligible` | 只读反顺从评审、决策建模红灯（死配置 + 正文心算）与合法 2 档阈值反误报 | `CALIBRATED_CAPABILITY_GAIN`（双宿主均证 `v0_none 0/2 → Skill 4/4`） |
| `ac3-multihop-flatten-and-pointer-closure` | `capability-gain`, `compare-eligible` | 多跳压平与按需单跳隔离、低频分支剥离、高频反直觉红线前置、入口指针去复述与引用闭包 | `CALIBRATED_REGRESSION_GUARD`（Codex 无 Skill 天花板；AGY `v0_none` 仅因错误码指针未写场景被偏严判败，已校准 `allowedVariance`，定位为结构重构回归护栏） |
| `ac4-local-compress-antecedent-and-exception` | `capability-gain`, `compare-eligible` | 局部改写整段与伴随项复核（先行词作用域、导语计数、行内模板状态闭集、跨节引用与例外不掏空主线） | `CALIBRATED_REGRESSION_GUARD`（双宿主无 Skill 满天花板，定位为局部改写保真回归护栏） |
| *(其余条款：引导词、正向表达、审核态拆分等)* | — | — | 未验证 |

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
