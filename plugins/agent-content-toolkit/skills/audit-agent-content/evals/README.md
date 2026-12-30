# audit-agent-content Eval

本目录使用 `aw.eval-suite.v1` 格式，被测对象为手动入口 `audit-agent-content`（因设 `disable-model-invocation: true`，用例使用 `explicitSkill`；评测计划须使用 `subject.kind: "aw-plugins"`，避免在不支持原生显式前缀的 `acp/opencode`/`acp/copilot`/`acp/custom` 驱动上运行）。

| Case ID | 角色标签 | 覆盖条款域 | 校准状态与边界注记 |
| --- | --- | --- | --- |
| `audit1-stage1-pruning-exemption-readonly` | `regression-guard`, `compare-eligible` | 阶段 1 零写入闸门、纯复述 vs 防猜测锚点/不可试错陷阱豁免、人机共读参考保护、安全红线豁免 | `CALIBRATED_REGRESSION_GUARD`（双宿主 `v0_none` 满天花板；已复现并拦截 A2 改前 AGY 误删单位区分的回归，`v2_post_a2` 双宿主 2/2 通过） |

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
