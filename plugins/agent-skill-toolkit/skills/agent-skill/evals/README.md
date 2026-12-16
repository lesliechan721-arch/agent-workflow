# agent-skill Eval

本目录是完整源测试资产，使用 `aw.eval-suite.v1` 格式（权威校验入口：`aw-skill-eval cases validate plugins/agent-skill-toolkit/skills/agent-skill/evals/*.json --json`）。它们是测试适配，不是通用运行期依赖。静态结构检查、Oracle 质量复核与模型运行是不同层次的证据，源码级 Oracle 复核可在没有 AW CLI 时进行。

共 41 个 case。当前模型运行状态为 **NOT_RUN**（尚未执行真实模型评测与独立归因）。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `agent-skill-trigger` | [trigger-cases.json](trigger-cases.json) | 10 | 含 `agent-skill-toolkit` 依赖闭包 | NOT_RUN |
| `agent-skill-behavior` | [behavior-cases.json](behavior-cases.json) | 14 | 含 `agent-skill-toolkit` 依赖闭包 | NOT_RUN |
| `agent-skill-applicability-and-roles` | [applicability-and-roles-cases.json](applicability-and-roles-cases.json) | 4 | 含 `agent-skill-toolkit` 依赖闭包 | NOT_RUN |
| `agent-skill-redesign-behavior` | [redesign-behavior-cases.json](redesign-behavior-cases.json) | 13 | 含 `agent-skill-toolkit` 依赖闭包 | NOT_RUN |

## 测什么与不测什么

`trigger-loaded` 检查只观察目标 Skill 是否加载，不表示首次入口，不禁止合理辅助能力。行为用例的业务语义来自真实输入、允许差异与可观察断言；`workspace.files`、`file-diff-scope` 与产物检查分别约束输入与输出，不靠“已验证”的文字制造前提。

创建和脚本案例须在通用工具已经实现并分发的运行包上执行；本设计不提供假工具结果。JSONL 消费方对照和原有局部编辑保护保留。

`synthesize_method_from_source_topics` 只给原始领域资料与目标，不给最终正文或预定资源布局。后续让其真实生成物进入 [消费对照](source-synthesis-chain.md)，不能用人工完整版本替换。这条链尚未运行；当前三份新增综合/评审样例是作者已见的诊断资产，不冒充未见集。

`create_deterministic_json_counter` 不固定脚本文件名。评价者从交付 `SKILL.md` 取得实际入口，结合真实文件、调用和 stdout/stderr/退出码核对行为；明确命名的 `SKILL.md` 仍由 artifacts 检查。下列对照不增加 suite 条目，也不放宽真实脚本要求：

| 对照 | 应有判断 |
| --- | --- |
| `scripts/count.mjs` 与 `scripts/count-records.mjs` 内容等价，正文各自正确引用，实际行为满足任务 | 两者均满足命名与脚本行为要求，不因名称不同拒绝。 |
| 正文声明入口但没有实际脚本 | 不通过产物存在检查。 |
| 脚本存在，但正文引用另一个不存在的入口 | 不通过引用与可执行性检查。 |
| 文件与引用存在，但数量、输入上限、帮助或错误行为不符 | 不通过实际行为检查。 |

这些判据不由“文件里写了命令”或作者自述代替；只执行命名对照 fixture，也不证明模型评价器已经给出正确 grade。

## 运行前与结果使用

先用 `aw-skill-eval cases validate` 检查结构、双摘要与静态陷阱告警；日常运行不设跑前独立准入门禁，主动复核 Oracle、fixture 与可达性或准备据此改生产 Skill 时，按 `references/eval-design.md` 在干净隔离上下文独立复核。写入 case 核对允许路径与实际产物；只读效果在可写工作区下结合 `file-diff-scope`（`unchanged: true`）与工具轨迹验证，不能只靠禁写 sandbox 证明。工具正常输出、错误、stdout/stderr、退出码和依赖闭包使用确定性检查；模型读取与任务质量用语义验证，不匹配文档固定措辞。

新运行前先通过 `aw-skill-eval run --dry-run --json` 预演核算调用上限、副作用、隔离等级与告警并取得明确执行授权，再由 `aw-skill-eval run`（涉 AW 插件变体时经 `aw dev eval materialize` 物化）冻结套件、工作区与变体模板执行。源码格式校验通过不代表模型行为已验证，NOT_RUN 不等于生产 Skill 已失败；失败先排除用例、fixture、评判模型、环境与方差（模糊语义失败在改生产 Skill 前须由干净隔离上下文独立归因）。不能为了通过测试改变用户目标。

当前方法入口：[SKILL.md](../SKILL.md)。本目录不依赖已删除的迁移记录，也不保存伪造的通过凭据。

`scoped_author_selfcheck` 检查显式要求自检时的交付边界。`local_method_default_selfcheck` 使用相同材料，但请求不提示自检；`existing_script_default_selfcheck` 检查接口与引用不变的脚本行为修复。后两例观察普通修改请求中的默认自检，并与错字修正案例形成范围对照；不要求 Author 编排专项评审或模型实验，自检结果不能冒充独立证据。新增用例尚未运行真实模型评测。
