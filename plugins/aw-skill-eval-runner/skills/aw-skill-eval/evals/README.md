# aw-skill-eval Eval 套件

本目录使用 `aw.eval-suite.v1` 格式，由唯一权威 CLI `aw-skill-eval cases validate <suite.json...> --json` 校验。

`aw-skill-eval` 仅由用户显式调用：`trigger-cases.json` 覆盖自然语言请求不得隐式加载的负例边界；`diagnostic-cases.json` 覆盖权威校验 fail-closed、成本与外部脚本副作用披露、禁止作者上下文自签独立审核，以及 `host-shared` 冲突与评判安全核验红线。

- `fixtures/deny-cli-bin/` 为拒绝一切操作的测试替身，仅证明 fail-closed 边界，不证明产品运行成功或隔离有效。
- 真实模型运行前请先通过 `aw-skill-eval cases validate`、在干净隔离上下文独立审核 Oracle，并完成成本与副作用授权。
