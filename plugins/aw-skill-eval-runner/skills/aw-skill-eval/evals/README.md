# aw-skill-eval Eval 套件

本目录使用 `aw.eval-suite.v1` 格式，由唯一权威 CLI `aw-skill-eval cases validate <suite.json...> --json` 校验。

`aw-skill-eval` 支持模型按需自动触发：
- `trigger-cases.json` 覆盖 6 类正向自然语言 Eval 场景（套件校验、执行与离线重评/报告、插件物化与消融、冻结结果跑后异常归因、纯自然消融评测、预设与驱动/模型排查）与 6 类 near-miss 负例（Oracle 与 fixture 只读审核、普通单元测试、通用项目自有 `evals/` 目录离线单测、本仓插件离线单测、验证评测 CLI 自身构建与运行面、静态评审 Skill）。
- `diagnostic-cases.json` 覆盖权威校验 fail-closed、基于最小 `plan.json` + `suite.json` 夹具的 `--dry-run --json` 机器预演披露（零模型执行）、组合调用须获用户明示授权红线、跑后 `triage` 独立归因边界与“尚未独立归因”回退标注、`host-shared` 冲突与评判安全核验红线，以及缺目标/评判时先查预设再只读探测模型、不编造模型 ID 的选型不变量。

- `fixtures/deny-cli-bin/` 为拒绝一切操作的测试替身，`fixtures/discover-cli-bin/` 为只读预设与模型发现测试替身；二者仅证明 fail-closed 与选型发现边界，不证明产品运行成功或隔离有效。
- 真实模型运行前请先通过 `aw-skill-eval cases validate` 与对应 `--dry-run --json` 预演，并取得明确授权。
