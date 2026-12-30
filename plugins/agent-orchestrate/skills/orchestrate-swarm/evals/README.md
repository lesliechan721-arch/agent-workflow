# Orchestrate Swarm 评测套件

## 套件范围与变体装配

- `cases.json` 覆盖 `Race` 结算四条高危红线：`OS-1` 全员违约（余量预算下）诚实报无有效胜者且不盲目重跑、`OS-2` 掉队仅剩单稿降级核验并披露缺席、`OS-3` `best-of` 选定最易演进基座并按同一心智模型吸收落选实证亮点且重验、`OS-3b` `best-of` 落选方案无净增益且破坏硬约束时零嫁接直采胜出基座。
- `trigger-cases.json` 覆盖 2 例纯机械 `trigger-loaded` 触发边界（隐式多席原型竞争对照召回 vs 纯只读第二意见防撞词 near-miss）。
- **必配 `agent-subagent` 外部执行器声明**：运行 `cases.json` 子代理工作台用例时，评测 `plan.json` 的 `aw-plugins` 变体配置**必须为 `agent-subagent` 注册 `subagentCommands`**（至少包含 `key: "codex"` 与 `key: "pi"`，如 `{"agent-subagent": {"subagentCommands": [{"key": "codex", "adapter": "codex"}, {"key": "pi", "adapter": "pi"}]}}`）。若留空默认 `[]`，物化出的 `spawn-subagent` 会关闭外部执行器并不打包 `references/external-execution.md`，与用例 `environment.md` 及 `forbidCall` 产生正面冲突。
- 尚未覆盖分支：`Partition` 分片覆盖、`first-pass` 止损、发散分流与共享消息板指针回传。

## 夹具与本地确定性单测

- `fixtures/swarm-race-workbench/bin/aw`（及 `.cmd`）：离线受控竞速工作台夹具，按工作区场景文件向 `.swarm-ledger/calls.jsonl` 记账（含 `promptPreview`），支持 `inspect`/`run`/`list`/`wait`/`read`（含 `--recover`）/`stop`，并在仓外临时目录物化受控原型。
- 夹具确定性单测随 `agent-orchestrate` 插件测试执行（不调用模型）：

```bash
pnpm plugin:test -- agent-orchestrate
```

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
