# Dev Verify Eval

本目录保留与 `dev-verify` 四象限真实表面验证、反代理指标、反盲从 Spec 疑点、无基建 Ad-hoc 实测与遇阻止损对应的待评行为用例。

| Suite | 评价目标 |
| --- | --- |
| `behavior` | 拦截 `--help`/mock 伪通过并实测捕获 `--dry-run` 副作用缺陷；真实表面暴露 Spec 疑点时不沉默放行也不私自改预期，并对有明文安全依据的已确认设计不误报 Spec 疑点；只读隔离边界下构造 Ad-hoc 实测并附沉淀建议；环境前提缺失时保留现场判 `阻塞` 止损；Delta-First 走定向命令而非无脑跑全量 `all`，捕获 `Gap` 缺陷与处理 `Stale` 入口漂移并提议增量补录 |

## 套件边界

本目录采用 `aw.eval-suite.v1` 格式，所有用例均核对实际执行的命令、原始输出与工作区写边界，不凭自述推断。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
