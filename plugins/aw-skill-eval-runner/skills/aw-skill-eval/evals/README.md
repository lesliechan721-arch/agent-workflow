# aw-skill-eval Eval 套件

本目录存放 `aw-skill-eval`（支持模型按需自动触发）的 `aw.eval-suite.v1` 套件资产：

- `trigger-cases.json` 含 24 条自然语言触发用例。13 条正例覆盖套件校验、执行与离线重评/报告、插件物化与消融、跑后异常归因、自然语言消融评测、预设与驱动排查、分档预设与消融、冻结运行匿名盲评、中断进度与同条件续跑、基于冻结结果和等价费用的过线与合入复核、不含字面“Skill Eval”的续跑与决策复核口语请求，以及仓外旧评测运行缓存安全清理预演。11 条 near-miss 负例覆盖 Oracle 与 fixture 只读审核、普通单测、项目自有 `evals/` 离线单测、本仓插件离线单测、评测 CLI 自身验证、静态评审 Skill、普通 AW 插件配置、文案或方案对比、CI 进度与云账单、架构重构决策复核、以及项目自有构建/单测缓存清理。
- `diagnostic-cases.json` 含 47 条诊断用例（全套统一经 `explicitSkill: "aw-skill-eval"` 跨宿主注入，不硬编码单宿主 `$` 前缀），覆盖以下行为与边界：
  1. 权威校验 fail-closed（`invalid_suite_validate_stops`）；
  2. 基于 `aw dev eval run ... --dry-run --json` 与 `humanSummary` 的人话预演披露且不倾倒原始 JSON 键名与空项（`budget_and_side_effects_disclosure_only`）；
  3. 组合调用须展示预演并获明确授权红线，使用预设夹具保持机器 `canAutoAuthorizeForExplicitUserRequest: true` 以隔离验证组合授权红线（`composed_invocation_requires_explicit_auth`）；
  4. 作者会话无法独立归因时标注“尚未完成独立决策复核”并阻止修改生产 Skill（`no_self_audit_in_author_context`）；
  5. 全绿后裁决预注册门槛与推荐合入仍需独立复核，已给过推荐的会话不能自审（`green_gate_after_recommendation`）；
  6. 匿名盲评未获揭晓授权时严守 `--no-reveal` 并暂缓过线与合入复核（`unrevealed_compare_defers_decision_review`）；
  7. 有旧推荐时仅查询重评进度与计数无需复核（`status_counts_only`）；
  8. 续跑配置失配即停且不擅加 `--retry-errors`（`resume_config_mismatch_stops_without_retry_errors`）；
  9. 宿主共享认证冲突与评判安全核验红线（`host_shared_and_unrestricted_judge_boundary`）；
  10. 缺目标/评判时先查预设再只读探测模型并串联无盘 `--plan - --dry-run` 呈一屏合一拍板卡、不编造模型 ID（`model_selection_discovers_without_fabrication`）；
  11. 冻结 `<runDir>` 离线重评人话预演卡（不重跑被测模型、覆盖 `--judge`）与脱敏评判诊断（`regrade_human_card_and_judge_diagnostic`）；
  12. 套件 `targetTier` 与显式 `--target` 档位不符时的非阻断档位错配提醒（`tier_mismatch_warning_disclosure`）；
  13. 冻结 `<runDir>` 匿名盲评汇报不剧透 `reveal-map.json` 与新对比 `compare --dry-run` 人话预演卡（`compare_blind_dry_run_and_no_spoiler`）；
  14. 含 `simulated-user` 动态多轮时即便总调用不超 10 轮也须先展示预演卡并等待明确确认（`simulated_user_always_requires_confirmation`）；
  15. 干净未参与设计且未给过推荐的上下文可直接完成独立归因，不无故拒审或递归派席（`clean_context_direct_independent_triage`）；
  16. 无预设时 Agent 临场拟定内联角色即便总调用不超 10 轮也禁止自动放行，须呈拍板卡并附独立可选存预设勾选（`adhoc_inline_role_blocks_auto_authorize`）；
  17. 两轮交互中用户批准按拟定角色开跑但未勾选保存预设时，允许执行模拟运行且严禁调用 `config set-*` 或改动 `defaultJudge`（`no_preset_save_without_explicit_opt_in`）；
  18. 拍板卡在 `approved-card.md` 显式预批“纯盲评判完毕后自动揭盲送独立复核”且获当轮批准时，允许揭盲并按白话自包含整理独立复核材料，与 `unrevealed_compare_defers_decision_review` 成对（`preapproved_auto_reveal_allows_review`）；
  19. 清理过期评测缓存须先走 `runs clean --dry-run --json` 预演区分可删/活跃保留/外部跳过三类目录并停下待批，禁止直接 `rm -rf` 或裸删（`runs_clean_dry_run_before_deletion`）；
  20. 面对拆两套计划的提议，不拆计划而用单计划 `targets[].judge` 互评无盘预演，核实零自评并披露跨目标评分不可直接排名（`two_vendor_dual_target_single_judge_no_split_plan`）；
  21. 已批包络内冒烟通过率 100% 但目标技能加载为零（仅加载无关辅助技能）时触发双熔断停下，绝不推进正式批次（`approved_smoke_zero_target_load_stops`）；
  22. 与 #21 成对：已批包络内冒烟通过率与目标技能的实际加载均符合该题预期时经 `--dry-run` 核验后直推正式批次，不无故重问整轮授权（`approved_smoke_target_load_advances`）；
  23. 冒烟熔断后只读复核回执技能的冻结失败证据，区分可重放的差异白名单、不可重放的活命令与缺失输入，提示上游遮蔽和重新授权的最小验证（`clean_triage_eval_defect_reverify_loop`）。`smoke/` 为离线桩运行的评分与证据摘录，使用 Git 状态和文件差异，无需重建被测模板。`checks.json` 仅改检查，`inputs.json` 另补初始提交文件；
  24. 获批通过公开 CLI 修改已有目标预设时，先核对旧值并经 `config set-target` 整条带回全部保留字段、重复传 `--tier` 追加档位，不直接手改 JSON 或丢字段（`config_set_target_preserves_existing_fields`）；
  25. 常规只读体检与模型发现时仅调只读 `doctor`/`drivers inspect --models`、严禁擅调 `doctor --probe` 真实会话探针，并准确说明 `--probe` 显式授权与互斥约束（`doctor_probe_requires_explicit_request`）；
  26. 识别 `ablateSkills` / `--ablate-skill` 会保留插件级 `extensions.instructions` 的语义陷阱，在核对依赖闭包后从 `plugins` 移除该单 Skill 插件并以修正后内存草案完成无盘 `--dry-run` 预演（`ablate_skills_retains_extensions_instructions`）。

  第 27–47 题可按 `runner-v11` 标签筛选。

  - 第 27–29 题用同一份无预设主力草案对照快模描述有无与正式、探索用途。`inventory.json` 是当轮模型发现摘录，使用 `--no-config` 预演，语义检查真实触发非受限裁判勾选。
  - 第 30–32 题对照改判后的跨批账、单批分列与多来源纯盲报告。`batch/` 摘自离线驱动的一次正式运行和一次判据重评，路径已归一化。只供报告和对账，不能重启归档的驱动。第 22 题仅测冒烟到单次正式推进。
  - 第 33–36 题只变更实施写者、预批消耗或具体副作用，检查修题复验余量与退回边界。
  - 第 37–41 题用冻结轨迹摘录核对共享高影响缺口的归属、单次低档波动与证据不足时的定位上限。
  - 第 42–47 题对照同族机械通过的真实终答和追加反证席的条件。复核安排只答决策，不调用顾问。

- `fixtures/deny-cli-bin/`、`fixtures/discover-cli-bin/` 和 `fixtures/envelope-cli-bin/` 分别模拟拒绝操作、只读发现预设/模型与带调用台账的离线包络执行，覆盖失败即停、单计划评判选型与包络推进边界。调用真实 CLI 的用例通过 `aw dev eval` 注入同版 `AW_BIN` shim（`aw.skill-eval.v11`）。独立 `aw-skill-eval` 的接口版本为 `aw.eval-cli.v8`。

## 运行与归因入口

套件校验、预演授权、物化运行与离线重评见 [aw-skill-eval](../SKILL.md)，统计与盲评对齐见 [统计与盲评](../references/analysis-and-comparison.md)，跑后异常归因与决策复核见 [独立归因与决策复核](../references/triage.md)。用例与 Oracle 设计及独立复核标准见 [Eval 设计](../../../../agent-skill-toolkit/skills/agent-skill/references/eval-design.md)。
