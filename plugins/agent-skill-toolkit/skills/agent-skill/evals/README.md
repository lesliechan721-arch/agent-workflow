# agent-skill Eval

本目录为 `agent-skill` 的作者期 `aw.eval-suite.v1` 测试资产，不进入通用运行期依赖。共 41 个 case，当前模型运行状态为 **NOT_RUN**（尚未执行真实模型评测与独立归因）。

| Suite ID | 用例文件 | 数量 | 变体要求 | 模型状态 |
| --- | --- | ---: | --- | --- |
| `agent-skill-trigger` | [trigger-cases.json](trigger-cases.json) | 10 | 含 `agent-skill-toolkit` 依赖闭包 | NOT_RUN |
| `agent-skill-behavior` | [behavior-cases.json](behavior-cases.json) | 14 | 含 `agent-skill-toolkit` 依赖闭包 | NOT_RUN |
| `agent-skill-applicability-and-roles` | [applicability-and-roles-cases.json](applicability-and-roles-cases.json) | 4 | 含 `agent-skill-toolkit` 依赖闭包 | NOT_RUN |
| `agent-skill-redesign-behavior` | [redesign-behavior-cases.json](redesign-behavior-cases.json) | 13 | 含 `agent-skill-toolkit` 依赖闭包 | NOT_RUN |

## 套件边界与夹具说明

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

`scoped_author_selfcheck` 检查显式要求自检时的交付边界。`local_method_default_selfcheck` 使用相同材料，但请求不提示自检；`existing_script_default_selfcheck` 检查接口与引用不变的脚本行为修复。后两例观察普通修改请求中的默认自检，并与错字修正案例形成范围对照；不要求 Author 编排专项评审或模型实验，自检结果不能冒充独立证据。新增用例尚未运行真实模型评测。

当前方法入口：[SKILL.md](../SKILL.md)。本目录不保存伪造的通过凭据。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
