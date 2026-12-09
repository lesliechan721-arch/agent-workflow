# AW Skill Eval Runner

校验 AW Agent Skill Eval 用例、准备与验证 Spec、在独立隔离上下文完成 Oracle 审核与异常归因，并经授权执行评测及验证实际结果。不依赖其他插件。

```bash
aw target set codex
aw plugin install aw-skill-eval-runner --scope user
```

安装目标包括 Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI 和 Grok Build；`generic` 只输出通用 Skills。AW 按目标核对组件能力，并提示客户端无法保证的调用控制。需要 PATH 中兼容的 `aw` 和 `aw-skill-eval`。

| Skill | 用户结果 |
| --- | --- |
| `aw-skill-eval`（手动调用） | 校验 `cases.json`、准备或验证 Spec/Audit/Result、按独立隔离约束完成 Oracle 审核与异常归因，并在授权与环境预检通过后执行评测 |

例如（需用户显式调用 `$aw-skill-eval` 或 `/aw-skill-eval`）：“用严格模式校验这套 `cases.json`。”、“为这个 Skill 准备 validation EvalSpec，先不要运行模型。”、“在干净独立上下文审核这份 Spec 的 Oracle 并生成 Audit。”或“在已批准的预算内运行这个 Spec，使用其当前 Audit。”

校验、审核、准备、验证和执行各有完成点；仅校验、审核或准备时不启动模型。用例设计与生产 Skill 修改不归本插件；缺少有效 Audit，或运行失败、混合、回归、结果将驱动生产 Skill 修改时，必须在干净隔离上下文完成审核或归因，严禁参与 Oracle 或被测 Skill 设计者代签通过。

真实执行可能访问模型网络、使用现有凭据和运行外部进程。先说明成本与输出，未知成本、较多调用或自定义进程需要明确授权。默认需要整个会话的 Full Access 语义和进程树检查；单次提权不足。用户明确接受的非受管模式不保证后代清理，也不能绕过 macOS Codex/keychain 检查；不会修改用户 keychain 解除阻断。失败不自动重试；本插件不作发布决定。
