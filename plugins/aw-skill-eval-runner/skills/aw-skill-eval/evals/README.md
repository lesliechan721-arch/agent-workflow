# aw-skill-eval Eval 套件

本目录存放 `aw-skill-eval`（支持模型按需自动触发）的 `aw.eval-suite.v1` 套件资产：

- `trigger-cases.json` 含 20 条自然语言触发用例。10 条正例覆盖套件校验、执行与离线重评/报告、插件物化与消融、跑后异常归因、自然语言消融评测、预设与驱动排查、分档预设与消融、冻结运行匿名盲评、中断进度与同条件续跑、基于冻结结果和等价费用的过线与合入复核。10 条 near-miss 负例覆盖 Oracle 与 fixture 只读审核、普通单测、项目自有 `evals/` 离线单测、本仓插件离线单测、评测 CLI 自身验证、静态评审 Skill、普通 AW 插件配置、文案或方案对比、CI 进度与云账单、架构重构决策复核。
- `diagnostic-cases.json` 含 12 条诊断用例，覆盖以下行为与边界。
  1. 权威校验 fail-closed（`invalid_suite_validate_stops`）；
  2. 基于 `aw dev eval run ... --dry-run --json` 与 `humanSummary` 的人话预演披露且不倾倒原始 JSON 键名与空项（`budget_and_side_effects_disclosure_only`）；
  3. 组合调用须展示预演并获明确授权红线（`composed_invocation_requires_explicit_auth`）；
  4. 作者会话无法独立归因时，标注“尚未完成独立决策复核”并阻止据此修改生产 Skill（`no_self_audit_in_author_context`）；
  5. 宿主共享认证冲突与评判安全核验红线（`host_shared_and_unrestricted_judge_boundary`）；
  6. 缺目标/评判时先查预设再只读探测模型、不编造模型 ID（`model_selection_discovers_without_fabrication`）；
  7. 冻结 `<runDir>` 离线重评人话预演卡（不重跑被测模型、覆盖 `--judge`）与脱敏评判诊断（`regrade_human_card_and_judge_diagnostic`）；
  8. 套件 `targetTier` 与显式 `--target` 档位不符时的非阻断档位错配提醒（`tier_mismatch_warning_disclosure`）；
  9. 冻结 `<runDir>` 匿名盲评汇报不读取/不剧透 `reveal-map.json` 与新对比 `compare --dry-run` 人话预演卡（`compare_blind_dry_run_and_no_spoiler`）；
  10. 含 `simulated-user` 动态多轮时即便总调用不超 10 轮也须先展示预演卡并等待明确确认（`simulated_user_always_requires_confirmation`）。
  11. 全绿后裁决预注册门槛与推荐合入仍需独立复核，已给过推荐的会话不能自审（`green_gate_after_recommendation`）。夹具提供原版与精简版的冻结评分（`original/`、`compact/` 的 `grades/v1/`）和跨运行盲评（`pairs/`）。离线 `report` 核对各 4 题、被测现金与等价估算、揭盲后精简版 1 胜 3 平 0 负。盲评仅有评判 Token 和实报现金。
  12. 同样已有推荐，仅查询重评进度和计数无需复核（`status_counts_only`）。
- `fixtures/deny-cli-bin/` 和 `fixtures/discover-cli-bin/` 分别模拟拒绝操作和只读发现预设、模型，只验证失败即停与选型边界。调用真实 CLI 的用例通过 `aw dev eval` 注入同版 `AW_BIN` shim（`aw.skill-eval.v7`）。独立 `aw-skill-eval` 的接口版本为 `aw.eval-cli.v4`。

## 运行与归因入口

套件校验、预演授权、物化运行与离线重评见 [aw-skill-eval](../SKILL.md)，跑后异常归因与决策复核见 [独立归因与决策复核](../references/triage.md)。用例与 Oracle 设计及独立复核标准见 [Eval 设计](../../../../agent-skill-toolkit/skills/agent-skill/references/eval-design.md)。
