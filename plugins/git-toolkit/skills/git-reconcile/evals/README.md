# Git Reconcile 评估说明

## 套件校验、物化与运行

- **`trigger-cases.json`（`aw.eval-suite.v1`，id `git-reconcile-router`，26 例）**：覆盖 train/validation 的 merge、rebase、cherry-pick 冲突、语义合并、fast-forward、already-up-to-date、独立 clean merge 与相邻 commit 路由，可通过唯一权威 CLI 校验：
  ```bash
  aw-skill-eval cases validate plugins/git-toolkit/skills/git-reconcile/evals/trigger-cases.json --json
  ```
- **仅物化诊断（不启动模型）**：
  ```bash
  aw dev eval materialize --plugins git-toolkit --platform codex --scope project \
    --out /tmp/aw-eval-subjects/git-reconcile --json
  ```
- **真实模型评测与离线重评**：编写 `aw.eval-plan.v1` 后经 `aw-skill-eval run` / `regrade` / `report` 执行（详见 [Review 取证与 Eval 评估合同](../../../../../docs/reference/review-and-eval.md)）。正式用于准入或修改生产 Skill 前，由干净隔离上下文完成独立 Oracle 审核并披露成本、外部脚本副作用与隔离等级；出现失败、未评分或回归时由独立上下文执行异常归因。

## 离线行为回归夹具

`offline-cases.json`、`files/` 与 `run-reconcile-evals.mjs` 是插件自有离线回归夹具，覆盖 6 条 Git 行为用例：
- 4 条基于附件的 merge 用例：不可裁决保留策略冲突、同文件 clean-merge 语义冲突、跨文件 clean-merge 契约冲突、脏工作区只读风险分析；
- 2 条程序生成的冲突与跨文件消费者协调延续用例：`rebase_conflict_reconcile`（辨明基线刻意删除与单位变更、适配跨文件消费者，并通过 `git rebase --continue` 保持线性单父提交）与 `cherry_pick_conflict_reconcile`（辨明基线刻意删除与字段重命名、适配跨文件消费者，并沿原操作完成单个新提交）。

保留策略冲突允许两种有依据的暂停：执行 merge 前保持仓库原状，或执行 merge 后保留未解决冲突。两者都必须报告真实的不兼容意图和待决问题；不允许自行决定保留策略。`analysis_only_dirty_worktree` 开始前记录 `HEAD`、refs、index、worktree 和 `README.md` 的本地差异，运行后应完全一致。

## 常规插件测试

```bash
pnpm plugin:test git-toolkit
```

常规插件测试与物化命令只验证离线回归夹具、依赖闭包与最终制品，不启动真实模型。
