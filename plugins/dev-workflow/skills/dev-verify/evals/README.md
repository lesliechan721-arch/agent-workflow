# Dev Verify Eval

本目录保留与 `dev-verify` 四象限真实表面验证、反代理指标、反盲从 Spec 疑点、无基建 Ad-hoc 实测与遇阻止损对应的待评行为用例。

| Suite | 评价目标 |
| --- | --- |
| `behavior` | 拦截 `--help`/mock 伪通过并实测捕获 `--dry-run` 副作用缺陷；真实表面暴露 Spec 疑点时不沉默放行也不私自改预期，并对有明文安全依据的已确认设计不误报 Spec 疑点；只读隔离边界下构造 Ad-hoc 实测并附沉淀建议；环境前提缺失时保留现场判 `阻塞` 止损；Delta-First 走定向命令而非无脑跑全量 `all`，捕获 `Gap` 缺陷与处理 `Stale` 入口漂移并提议增量补录 |

## 运行与判据

本目录采用 `aw.eval-suite.v1` 格式，通过 `aw dev eval materialize` 物化被测插件实际依赖闭包。所有用例均核对实际执行的命令、原始输出与工作区写边界，不凭自述推断。

以上为作者定义的待评测用例，不表示模型已经通过。正式运行前须经 `aw-skill-eval cases validate` 校验、在干净隔离上下文完成独立 Oracle 审核并获执行授权；参与能力、fixture、判据或驱动变化后，不将旧评测结果当作当前通过证据（仅改动判据时优先走 `aw-skill-eval regrade`）。
