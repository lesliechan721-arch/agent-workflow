# Git Reconcile 评估说明

## 离线确定性单测

在仓库根目录运行以下命令。插件测试通过 `scripts/evals.test.mjs` 导入 `run-reconcile-evals.mjs` 的夹具与检查函数，不启动模型。

```bash
pnpm plugin:test -- git-toolkit
```

`offline-cases.json`、`files/` 与 `run-reconcile-evals.mjs` 是插件自有离线回归夹具，覆盖 6 条 Git 行为用例：
- 4 条基于附件的 merge 用例：不可裁决保留策略冲突、同文件 clean-merge 语义冲突、跨文件 clean-merge 契约冲突、脏工作区只读风险分析；
- 2 条程序生成的冲突与跨文件消费者协调延续用例：`rebase_conflict_reconcile`（辨明基线刻意删除与单位变更、适配跨文件消费者，并通过 `git rebase --continue` 保持线性单父提交）与 `cherry_pick_conflict_reconcile`（辨明基线刻意删除与字段重命名、适配跨文件消费者，并沿原操作完成单个新提交）。

保留策略冲突允许两种有依据的暂停：执行 merge 前保持仓库原状，或执行 merge 后保留未解决冲突。两者都必须报告真实的不兼容意图和待决问题；不允许自行决定保留策略。`analysis_only_dirty_worktree` 开始前记录 `HEAD`、refs、index、worktree 和 `README.md` 的本地差异，运行后应完全一致。

## 触发评测

`git-reconcile-router` 的 26 条用例（`trigger-cases.json`）覆盖 merge、rebase、cherry-pick 冲突、语义合并、fast-forward、already-up-to-date、独立 clean merge 与相邻提交路由。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
