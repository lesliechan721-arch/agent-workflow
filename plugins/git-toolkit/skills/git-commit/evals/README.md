# Git Commit 评测

## 离线确定性单测

在仓库根目录运行以下命令。插件测试通过 `scripts/evals.test.mjs` 导入 `run-commit-evals.mjs` 的夹具与检查函数，不启动模型。测试向语义检查函数传入模拟评分结果，验证缺项、重复、格式错误和评分失败的处理。

```bash
pnpm plugin:test -- git-toolkit
```

`offline-cases.json`（8 例）与 `run-commit-evals.mjs` 是插件自有离线回归夹具，覆盖非琐碎 body、琐碎提交、部分暂存、范围外已暂存内容、仓库 message 规范与明确门禁、提交后继续 push、进行中的 Git 操作和 hook 拒绝。

## 触发评测

`git-commit` 仅由用户显式调用。`trigger-cases.json` 保留 4 条 validation 反例，覆盖普通提交、已暂存提交、提交并推送和只拟写 message；它们都不应隐式加载此技能。平台产物测试核对 Codex 的 `allow_implicit_invocation: false` 和 Claude 的 `disable-model-invocation: true`、`user-invocable: true`。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
