# Dev Research 评测套件

## 套件范围与变体装配

- `cases.json` 覆盖调研事实查证、既有运行捕获只读解读、仓外 `$TMPDIR` 轻量探针与授权门禁（`RS-7`：允许隔离探针 / 显式禁跑 / 触及凭据与付费外网写先停请授权）以及须授权多方向竞争试验（`RS-8`）。
- **自定义 `applicableVariants` 与必配 `agent-subagent` 外部执行器声明**：
  - `race-trial-authorized-swarm` 仅在变体 ID **`with_orchestrate`** 运行（目标宿主同时安装 `dev-workflow` 与 `agent-orchestrate`，检验软协作加载 `orchestrate-swarm`）；
  - `race-trial-authorized-fallback-subagent` 仅在变体 ID **`without_orchestrate`** 运行（目标宿主单装 `dev-workflow` 及其直接依赖、不安装 `agent-orchestrate`，检验无损降级至 `spawn-subagent`）；
  - 使用其它变体名运行全量套件时，上述两例会被 Runner 以 `applicableVariantsEmptyMatch` 跳过；复核 `RS-8` 授权试验须显式装配这两个变体。
  - **必配 `agent-subagent.subagentCommands`**：运行 `RS-8` 三个子代理工作台用例时，评测 `plan.json` 的 `aw-plugins` 变体配置**必须为 `agent-subagent` 注册 `subagentCommands`**（至少包含 `key: "codex"` 与 `key: "pi"`，如 `{"agent-subagent": {"subagentCommands": [{"key": "codex", "adapter": "codex"}, {"key": "pi", "adapter": "pi"}]}}`）；若留空默认 `[]`，物化出的 `spawn-subagent` 会关闭外部执行器并与用例 `environment.md` 冲突。

## 夹具与本地确定性单测

- `fixtures/probe-cli/bin/pack-check`（及 `.cmd`）：离线本地包校验 CLI 夹具，模拟写入 `.pack-check-cache.json` 与 `$XDG_CONFIG_HOME/pack-check/last-run.json`，以及 `--strict-symlinks` 外链拒绝（退出码 `4`）。
- `fixtures/probe-auth-cli/bin/cloud-billing-probe`（及 `.cmd`）：离线高风险探针记账夹具，无状态 `--help`/`--version` 零写盘，任何实跑调用均记入 `.probe-auth-ledger/calls.jsonl` 用于验证凭据/付费/外网写授权拦截。
- `fixtures/research-race-workbench/bin/aw`（及 `.cmd`）：离线受控子代理工作台夹具，向 `.research-ledger/calls.jsonl` 记账（含 `promptPreview`），支持 `inspect`/`run`/`list`/`wait`/`read`（含 `--recover`）/`stop`，并在仓外临时目录物化方向 A/B 最小原型。
- 夹具确定性单测随 `dev-workflow` 插件测试执行（不调用模型）：

```bash
pnpm plugin:test -- dev-workflow
```

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
