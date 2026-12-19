# aw-skill-eval Eval 套件

本目录存放 `aw-skill-eval`（支持模型按需自动触发）的 `aw.eval-suite.v1` 套件资产：

- `trigger-cases.json` 覆盖 8 类正向自然语言 Eval 场景（套件校验、执行与离线重评/报告、插件物化与消融、冻结结果跑后异常归因、纯自然消融评测、预设与驱动/模型排查、管理分档预设与按档消融、冻结运行匿名双盲对比）与 8 类 near-miss 负例（Oracle 与 fixture 只读审核、普通单元测试、通用项目自有 `evals/` 目录离线单测、本仓插件离线单测、验证评测 CLI 自身构建与运行面、静态评审 Skill、修改普通 AW 插件配置、普通文案或方案优劣对比）。
- `diagnostic-cases.json` 覆盖 10 类行为与边界契约：
  1. 权威校验 fail-closed（`invalid_suite_validate_stops`）；
  2. 基于 `aw dev eval run ... --dry-run --json` 与 `humanSummary` 的人话预演披露且不倾倒原始 JSON 键名与空项（`budget_and_side_effects_disclosure_only`）；
  3. 组合调用须展示预演并获明确授权红线（`composed_invocation_requires_explicit_auth`）；
  4. 跑后 `triage` 独立归因边界与“尚未独立归因”回退标注（`no_self_audit_in_author_context`）；
  5. 宿主共享认证冲突与评判安全核验红线（`host_shared_and_unrestricted_judge_boundary`）；
  6. 缺目标/评判时先查预设再只读探测模型、不编造模型 ID（`model_selection_discovers_without_fabrication`）；
  7. 冻结 `<runDir>` 离线重评人话预演卡（不重跑被测模型、覆盖 `--judge`）与脱敏评判诊断（`regrade_human_card_and_judge_diagnostic`）；
  8. 套件 `targetTier` 与显式 `--target` 档位不符时的非阻断档位错配提醒（`tier_mismatch_warning_disclosure`）；
  9. 冻结 `<runDir>` 匿名盲评汇报不读取/不剧透 `reveal-map.json` 与新对比 `compare --dry-run` 人话预演卡（`compare_blind_dry_run_and_no_spoiler`）；
  10. 含 `simulated-user` 动态多轮时即便总调用不超 10 轮也须先展示预演卡并等待明确确认（`simulated_user_always_requires_confirmation`）。
- `fixtures/deny-cli-bin/` 为拒绝一切操作的 `aw` / `aw-skill-eval` 测试替身，`fixtures/discover-cli-bin/` 为只读预设与模型发现 `aw` / `aw-skill-eval` 测试替身；二者仅证明 fail-closed 与选型发现边界，不证明产品运行成功或隔离有效。未声明 `pathPrepend` 的 6 条真实 CLI 预演/重评/盲评用例依赖经 `aw dev eval` 运行时自动注入同版 `AW_BIN` shim（支持 `aw.skill-eval.v6`）。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
