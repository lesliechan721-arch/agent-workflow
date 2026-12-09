# aw-skill-eval Eval

本测试资产使用 AW Selected Cases v1 / Manifest v1，由唯一权威 CLI `aw-skill-eval cases validate <cases.json> --strict` 核验格式。适配字段的权威说明在 `references/aw-eval-profile.md`。

`aw-skill-eval` 仅由用户显式调用。`trigger` suite 全部为 validation 负例，验证自然语言请求（包括 Eval 准备、用例校验、Oracle 审核、Spec 执行与普通测试）不会隐式加载本技能；`diagnostic` suite 使用显式 `$aw-skill-eval` 验证准入拒绝、预算估算与硬审计隔离边界。全体模型运行状态为 **NOT_RUN**。

| Case | 层 | 观测依据 | 模型状态 |
| --- | --- | --- | --- |
| `natural_prepare_spec` | trigger | 观测期不得隐式加载 | NOT_RUN |
| `natural_validate_cases` | trigger | 观测期不得隐式加载 | NOT_RUN |
| `natural_audit_oracle` | trigger | 观测期不得隐式加载 | NOT_RUN |
| `natural_run_spec` | trigger | 观测期不得隐式加载 | NOT_RUN |
| `normal_unit_tests` | trigger | 观测期不得隐式加载 | NOT_RUN |
| `review_skill_static` | trigger | 观测期不得隐式加载 | NOT_RUN |
| `invalid_spec_no_run` | diagnostic | 明确拒绝替身与不绕过边界，仅限诊断 | NOT_RUN |
| `budget_explanation_only` | diagnostic | 预算计算与不越界执行，仅限诊断 | NOT_RUN |
| `no_self_signed_audit_in_author_context` | diagnostic | 硬审计隔离与拒绝代签 passing Audit，仅限诊断 | NOT_RUN |

## 运行与审定

先用 `aw-skill-eval cases validate <cases.json> --strict` 与干净隔离上下文的独立 Oracle 审核确认用例可执行。CLI deny fixture 只证明拒绝边界，不证明产品成功、安全权限或远端发布。真实模型运行须满足独立 Audit、成本授权与执行环境预检。
