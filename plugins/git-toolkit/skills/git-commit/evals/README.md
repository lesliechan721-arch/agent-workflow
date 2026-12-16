# Git Commit 评测

## 套件校验、物化与运行

- **`trigger-cases.json`（`aw.eval-suite.v1`，id `git-commit-trigger`，4 例）**：可通过唯一权威 CLI 校验结构与双摘要：
  ```bash
  aw-skill-eval cases validate plugins/git-toolkit/skills/git-commit/evals/trigger-cases.json --json
  ```
- **仅物化诊断（不启动模型）**：
  ```bash
  aw dev eval materialize --plugins git-toolkit --platform codex --scope project \
    --out /tmp/aw-eval-subjects/git-commit --json
  ```
- **真实模型评测与离线重评**：使用 `aw.eval-plan.v1` 运行跨宿主矩阵（详见 [Review 取证与 Eval 评估合同](../../../../../docs/reference/review-and-eval.md)）。正式准入或驱动生产 Skill 修改前，由干净隔离上下文完成独立 Oracle 审核并披露成本、外部脚本副作用与隔离等级：
  ```bash
  aw-skill-eval run --plan <plan.json> --out /tmp/aw-eval-runs/git-commit --html /tmp/aw-eval-runs/git-commit/report.html --json
  aw-skill-eval regrade /tmp/aw-eval-runs/git-commit --grade-id v2 --json
  ```

`git-commit` 仅由用户显式调用。`trigger-cases.json` 保留 4 条 validation 反例，覆盖普通提交、已暂存提交、提交并推送和只拟写 message；它们都不应隐式加载此技能。平台产物测试核对 Codex 的 `allow_implicit_invocation: false` 和 Claude 的 `disable-model-invocation: true`、`user-invocable: true`。

## 离线行为回归夹具

`offline-cases.json`（8 例）与 `run-commit-evals.mjs` 是插件自有离线回归夹具，覆盖非琐碎 body、琐碎提交、部分暂存、范围外已暂存内容、仓库 message 规范与明确门禁、提交后继续 push、进行中的 Git 操作和 hook 拒绝。

每条用例同时校验 Git 状态、提交范围、格式、remote ref 与 hook 的确定性检查，以及独立只读语义评分协议与失败传播。确定性测试中的 fake judge 只证明协议、隔离和失败传播，不能证明真实语义评分质量。

## 常规插件测试

```bash
pnpm plugin:test git-toolkit
```

常规插件测试验证：

- 手动调用策略、`trigger-cases.json` / `offline-cases.json`、Git fixture 和环境隔离；
- 独立评分输入、输出、usage、脱敏及不完整评分的失败传播；
- `pnpm plugin:test` 临时 bundle 中 Claude/Codex 的实际模板渲染结果；
- 部分暂存提交只记录 index 内容并保留未暂存 hunks；
- 普通 porcelain 状态不会明确标识已解决但尚未完成的 merge，而完整 `git status` 可以识别该状态。
