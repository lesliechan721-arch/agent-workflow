# aw-skill-eval Eval 套件

本目录存放 `aw-skill-eval`（支持模型按需自动触发）的 `aw.eval-suite.v1` 套件资产：

- `trigger-cases.json` 覆盖 6 类正向自然语言 Eval 场景（套件校验、执行与离线重评/报告、插件物化与消融、冻结结果跑后异常归因、纯自然消融评测、预设与驱动/模型排查）与 6 类 near-miss 负例（Oracle 与 fixture 只读审核、普通单元测试、通用项目自有 `evals/` 目录离线单测、本仓插件离线单测、验证评测 CLI 自身构建与运行面、静态评审 Skill）。
- `diagnostic-cases.json` 覆盖权威校验 fail-closed、基于最小 `plan.json` + `suite.json` 夹具的零模型预演（dry-run JSON）披露、组合调用须获用户明示授权红线、跑后 `triage` 独立归因边界与“尚未独立归因”回退标注、`host-shared` 冲突与评判安全核验红线，以及缺目标/评判时先查预设再只读探测模型、不编造模型 ID 的选型不变量。
- `fixtures/deny-cli-bin/` 为拒绝一切操作的测试替身，`fixtures/discover-cli-bin/` 为只读预设与模型发现测试替身；二者仅证明 fail-closed 与选型发现边界，不证明产品运行成功或隔离有效。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
