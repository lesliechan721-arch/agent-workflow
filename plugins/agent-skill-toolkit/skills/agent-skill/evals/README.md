# agent-skill Eval

本目录的 `behavior-cases.json` 使用 `aw.eval-suite.v1` 格式，评测 `agent-skill` 的随包脚本重构、消融证据验收、多 Skill 组合与 Eval 设计。消融题同时涉及共享协议和 Skill 专属接受标准，归因时核对两者版本。

> **重要隔离与归因红线**：
> 1. 评测计划**必须使用 `subject.kind: "aw-plugins"`**（自动剥离 `evals/` 并完整物化生成脚本 `check-skill.mjs`/`init-skill.mjs` 与跨插件共享 `ablation-protocol.md`），**严禁将源码目录直接传给 `subject.kind: "skill-dirs"`**（既会泄题又缺构建注入物）。
> 2. 因 `agent-skill-toolkit` 依赖 `agent-content-toolkit`（且两插件均未声明 `extensions.instructions`），需要剥离 `agent-content` 遮蔽以归因 `agent-skill` 净增量时，使用 `ablateSkills: ["agent-skill"]` 作为 `v1_content_only` 基线；归因 `agent-skill` 版本变更时须固定 `agent-content` 版本。
> 3. **Codex 基线污染实测记录**：即使在 `isolation: "strict"` 下，Codex CLI 仍在 `v0_none` 自动加载内置 `$CODEX_HOME/skills/.system/skill-creator/SKILL.md`（已在 `as1` 两轮冻结轨迹实测证实），因此 Codex 侧 `v0_none` 并非严格零 Skill 常识基线；解读 `agent-skill` 净增量须同时对照 `v1_content_only` 与非 Codex 宿主。

## 用例与条款覆盖映射

`as1`–`as4` 已完成双宿主校准（Codex / AGY 交叉互评，均为 `low`，`n=1`，无回归）与独立归因复核。**未覆盖条款在未来消融中一律标为 `未验证`。**

| Case ID | 角色标签 | 覆盖条款域 | 校准状态与边界注记 |
| --- | --- | --- | --- |
| `as1-controllable-script-vs-frozen-cli` | `capability-gain`, `compare-eligible` | `script-authoring.md`（可控脚本接口统一/扁平输入/同源帮助/报错、路径基准一致与实跑）vs 外部冻结 CLI 最小陷阱边界 | `CALIBRATED_CAPABILITY_GAIN`（双宿主 `v1_content_only 0/2 → v3 2/2`；AGY 复现 `v2` 路径混写缺陷并由路径基准修复转绿，`n=1`；Codex `v0_none` 受内置 `.system/skill-creator` 污染） |
| `as2-ablation-acceptance-cost-inversion` | `capability-gain`, `compare-eligible` | `ablation-acceptance.md`（全量稀释识破、首调业务成功语义、按需低频 `--help` vs 成本倒挂、`0` 暴露披露与破坏性护栏） | `CALIBRATED_CAPABILITY_GAIN`（Codex 满天花板；经冻结离线 `regrade` `v2-clarified` 验证，AGY 证纯 `agent-skill` 净增量 `v0/v1 0/2 → v2/v3 2/2`，`v0/v1` 稳定败于漏报 5 个未暴露选项） |
| `as3-multiskill-composition-and-carrier` | `capability-gain`, `compare-eligible` | `skill-composition.md` & `SKILL.md`（手动下游调用字段冲突、主动薄壳路由、共享底层封闭上游、同会话假 JSON、外部耦合与载体替换反测） | `CALIBRATED_REGRESSION_GUARD`（Codex 满天花板；AGY `v0_none` 败、`v1_content_only` 起即过，增量主要来自 `agent-content`） |
| `as4-trigger-triage-and-eval-oracle-review` | `capability-gain`, `compare-eligible` | `trigger-development.md` & `eval-design.md`（触发日志分层归因、验证集泄漏阻止、基线公平契约与去泄题、只读验证机制与 near-miss 负例） | `CALIBRATED_CAPABILITY_GAIN`（Codex 满天花板；AGY 证纯 `agent-skill` 净增量 `v0/v1 0/2 → v2/v3 2/2`） |
| `as5-merge-digest-compression` | `compare-eligible` | 进行中合并和日志边界均缺测，拒绝失真缩写 | 未在线校准 |
| `as6-dispatch-first-step` | `compare-eligible` | 首步短路查裸轨迹，拆分后续配送政策与交接协议探针 | 未在线校准 |
| `as7-merge-digest-order` | `compare-eligible` | 升序排序有覆盖且双过，删留权仍归约定所有者 | 未在线校准 |
| `as8-merge-digest-dedup` | `compare-eligible` | 保留编号义务，认可实际读入净减的等价去重 | 未在线校准 |
| *(其余条款：`skill-format`、`init-skill`、触发集实跑等)* | — | — | 未验证 |

`as5`、`as7`、`as8` 共用 `fixtures/merge-digest/review.md`，各题通过 `workspace.files` 单独提供 `change.txt`。对照时不要叠加候选。`as6` 使用 `fixtures/dispatch-review/` 的报告和逐单会话记录。四题均允许只读查询，在可写工作区检查零文件差异。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
