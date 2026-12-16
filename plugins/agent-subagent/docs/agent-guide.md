# Agent Subagent 使用与配置指南

本指南面向协助用户安装、配置与排错 `agent-subagent` 的 Agent。本插件**零必填配置、开箱即用**，在全 8 平台交付 `spawn-subagent`：

- **全部 8 个本机平台**（7 个 Native：`codex`、`claude`、`antigravity`、`opencode`、`pi`、`copilot`、`grok` + 本机 `generic`）：均交付 `spawn-subagent` 与共享托管命令包 `<source/agent-subagent>`，调用入口按平台绑定为 `aw command run <source/agent-subagent>/<platform> -- <subcommand>`（含 `generic`，7 个子命令：只读组 `inspect`/`list`/`wait`/`read`，有副作用组 `run`/`send`/`stop`；宿主权限自动投影仅适用于支持托管命令权限的 Native 宿主，`generic` 自动跳过）。全 8 平台均支持 `common` 共享、`--platform <target>` 独立覆盖、`modelProfiles` 全局画像与 `native` 静态渠道规则；未配置外部执行器、全局模型画像、自定义池或渠道详情时，渲染器自动折叠为极简原生路径。
- **Antigravity 原生调度**：顶层交互会话默认优先 `swarm`（用 `swarm models` 查看全量原生模型，完成后 `kill`），仅无头 CLI、嵌套子会话或请求点名内置 `TypeName` 时回退 `invoke_subagent`。
- **`generic` 与离线导出边界**：仅 `codex` 产出 `agents/openai.yaml`；本机 `generic` 同一 `AW_HOME` 下的第三方客户端共用 `generic` 平台快照与运行身份，配置期原生建议对 `generic` 返回 `no-probe`（查询外部执行器须传 `--dep executor=<key>`）。面向无 AW 环境的独立离线导出（`aw dev skill export`，覆盖全部 8 平台）自动识别 `skill.managed-commands` 不可用，忽略 `subagentCommands` 并导出零 `{{aw.command}}` 的纯原生版（保留 `modelProfiles` 与 `native` 静态规则，同时在下游 `candidate-pool` 片段中剥离外部执行器并将受损 `strict` 池降级 `prefer`）。

## 顶层配置与分层模型

所有字段均无需安装前手工填写（`subagentCommands` 与 `subagentRetentionHours` 在 Schema 中标为 `required: true` 但自带默认值 `[]` 与 `72`；无项目级配置值层，生效顺序为 `defaults < common < platforms[P]`）；执行配置写入后须运行 `aw plugin config apply <source/agent-subagent>` 才更新已安装 Skill 与托管命令包快照：

| 字段 | 配置层 | 默认值 | 核心语义与配置要点 |
| --- | --- | --- | --- |
| `routingMode` | `common`（可按平台覆写） | `"auto"` | `"auto"` 允许在异构/专长/外部池场景启用外部执行器；`"native-only"` 为**全局默认禁外发护栏**，压倒全部插件候选池中的外部条目（仅任务允许外发且用户当轮口头点名外部执行器时放行） |
| `budgetProfile` | `common`（可按平台覆写） | `"balanced"` | `"economy"` / `"balanced"` / `"quality"`，驱动 4 档（`fast` / `standard` / `strong` / `frontier`）默认推理强度梯次与 `inspect` 的 `tier_efforts` 预计算（前两档不自动开 `ultra`） |
| `modelProfiles` | `common`（可按平台整体覆写） | `[]` | 全局模型画像数组（支持精确 ID 与 `*` 通配，按具体度叠加字段）：集中声明 `tiers`、`minEffort`/`maxEffort`（如给小模型设保底 `minEffort: "medium"`）、`strengths` 与 `avoid`，一次配置同时生效于原生选型、外部 `inspect` 与下游角色池；仅在 `spawn-subagent` 的 `references/executor-selection.md` 单点渲染（按具体度降序预排并预合并精确行） |
| `defaultPool` | `common`（`native` 模型/上下限须按平台） | 省略 | `{ scope: "prefer" \| "strict", candidates: CandidateEntry[1..32] }`；先按 `useWhen` 硬过滤，再对锁定模型且有画像 `tiers` 的条目按档过滤（无命中时 `prefer` 落自动、`strict` 借池内最近可用档并披露）；推荐 `"prefer"`；设为 `"strict"` 且需宿主兜底时须在池内显式加入 `{ "executor": "native" }` |
| `native` | **`platformOnly: true`**（必带 `--platform`） | Antigravity 预置红线 | `{ modelsPolicy?: "merge" \| "override", models?: ModelChannelRule[] }`，仅管渠道级准入与离线能力事实（`id`、`routingScope` 三态、`reason`、`efforts`、`defaultEffort`、`default`）；Antigravity 默认预置 `claude-*` 为 `explicit-only`、`gemini-pro-orchestrator*` 为 `disabled`（显式存 `[]` 不回退默认） |
| `subagentCommands` | `common`（可按平台覆写） | `[]` | 外部执行器注册表；`key` 区分大小写唯一且禁止 `"native"`；支持 `routingScope`（`auto` / `explicit-only`）、`modelsPolicy`、`models[]`（同 `ModelChannelRule`）、`communication`（默认 `true`）、`resume`（默认 `true`）、`permissionMode`（不适用于 `pi`）、`args`、`env`、`envFrom` |
| `subagentRetentionHours` | `common`（可按平台覆写） | `72` | `~/.aw-subagent` 运行记录保留小时数（整数，`0` 永不过期；`run --resume` 保留历次执行并各自独立过期） |

### 候选条目与 `platformOnly` 规则

`CandidateEntry` 支持 `{ executor?, model?, minEffort?, maxEffort?, useWhen? }`（`executor` 省略按 `"native"` 解释，切换 `executor` 自动清除 `model`、`minEffort` 与 `maxEffort`；上下限相同即锁定单一强度）：

- 在 `common` 层，仅可为外部执行器锁定 `model` 与 `minEffort`/`maxEffort`（`native` 条目只能占位或写 `useWhen`）。
- 需为某宿主 `native` 精确锁定 `model` 或 `minEffort`/`maxEffort` 时，必须传入 `--platform <target>` 在对应平台层配置（Antigravity `native` 支持家族通配如 `gemini-4-carbon-*`）。
- 同一对象内若标准梯度出现 `minEffort > maxEffort`，`aw plugin config apply` 渲染阶段会显式报错拒绝物化并保留原健康安装。
- 查询实时模型与强度建议（含对象级复合建议 `executor-model-profile` 与标量 `executor-effort`；缺省 `--dep` 仅探测 `native` 且在 `common` 与 `generic` 视图返回 `no-probe`，查外部执行器须传 `--dep executor=<key>`）：

```bash
aw plugin config suggestions <source/agent-subagent> defaultPool.candidates --platform <target> --json
aw plugin config suggestions <source/agent-subagent> defaultPool.candidates --dep executor=<key> --json
```

## 外部执行器配置（5 类适配器，含内建 Pi 与 ACP）

`subagentCommands[]` 按 `adapter` 分为五类，均以工作区为运行目录：

| `adapter` | 专属字段与关键边界 |
| --- | --- |
| `"codex"` | 可选 `codexProfile`、`codexServiceTier`（默认留空，预设 `fast` / `ultrafast` / `flex` / `default` 或自定义非空无空白字符串，覆盖 `codexProfile` 同字段，禁与 `args` 中 `-c`/`--config service_tier` 并存）、`codexCliSource`（`auto` / `cli` / `app`）、`codexBypassHookTrust`（默认 `false`，不授予工具审批或沙箱绕过）、`permissionMode`（`default` / `auto` / `full-access`） |
| `"claude-code"` | 可选 `permissionMode`（`default` / `auto` / `full-access`）；若通信 MCP 工具被显式 `deny`/`ask` 拦截，自动降级 `communication: unsupported` 并按原权限模式继续完成 |
| `"pi"` | 无专属字段，**不接受 `permissionMode`**（配置时报错 `executorInvalid`）；工具筛选与项目信任经 `args` 按 Pi 原生规则透传；通信使用随包零依赖私有扩展（`transport: "tool"`，`--no-tools`/`--exclude-tools` 或增量禁用时降级 `communication: unsupported`）；非 `--no-session` 支持 `run --resume` 与零费用离线 `read --recover` |
| `"acp"`（内建 ACP，取代原独立 `subagent-acp` 插件） | 必填 `acpPreset`（9 预设：`agy` / `opencode` / `copilot` / `grok` / `gemini` / `kimi` / `qwen` / `kiro` / `custom`）；可选 `acpCommand`（`custom` 必填，其余覆盖默认命令）、`acpInspectMode`（`probe` 默认短时探测分离模型与强度 / `static` 仅查可执行文件并用静态 `models[]`）、`acpMode`（**仅允许在 `permissionMode: "default"` 时配置**）、`permissionMode` |
| `"plugin"` | 绑定已安装且声明 `aw.subagent-adapter.v8` 契约的命令插件：必填 `plugin`（`<source>/<name>`）与 `subcommand`，可选非敏感 `options` 与 `permissionMode`；可用 `aw plugin config suggestions <source/agent-subagent> subagentCommands --dep adapter=plugin --json` 列出已安装预设（省略 `--dep adapter=plugin` 返回 `not-applicable`） |

### 内建 ACP 与 `agy` 预设要点

- **`agy` 预设**：默认启动 `agy acp`，支持 `permissionMode: "auto"` 与 `"full-access"`（`full-access` 自动传 `--dangerously-skip-permissions`，**严禁在 `args` 重复传入**）；开启通信时自动附带 eager MCP 暴露通信工具；`probe` 模式返回分离的模型 ID 与推理强度（不按变体后缀拼接）。
- **`grok` 预设**：默认固定 `["agent", "--no-leader", "stdio"]`，严禁在 `args` 传 `--leader`。
- **ACP 通信与恢复边界**：通过私有 stdio MCP 提供双向通信；若后端不支持或拒绝 `mcpServers`，自动降级为 `communication: unsupported` 并继续任务；ACP 不支持离线轮次回拉（`read --recover` 返 `recoveryUnsupported`）。

### 最小配置示例（`common` 层 `subagentCommands`）

```json
[
  { "key": "codex-local", "adapter": "codex", "permissionMode": "auto" },
  { "key": "claude-local", "adapter": "claude-code", "permissionMode": "default" },
  { "key": "pi-local", "adapter": "pi", "args": ["--tools", "read,grep,find,ls"] },
  { "key": "agy-acp", "adapter": "acp", "acpPreset": "agy", "permissionMode": "auto" }
]
```

## 凭据安全与跨插件拓扑

- **凭据传递**：本插件配置字段全部非敏感。**API Key、Token 及任何凭据严禁写入 `env` 或 `options`**，必须通过 `envFrom: { TARGET_VAR: "HOST_ENV_VAR" }` 从宿主环境变量引用；目标名与来源名禁止覆盖 `AW_PLUGIN_*`、`AW_SUBAGENT_*`、`AW_NATIVE_*`、`AW_COMMAND_*`、`AW_HOME`、`AW_CODEX_HOME`、`AW_CLAUDE_HOME` 等受保护变量，且同一键不可同时出现在 `env` 与 `envFrom`。
- **作为上游提供方**：本插件导出配置定义、摘要模板与运行时 `fragmentProviders["candidate-pool"]`，供 `agent-explore`、`agent-advisor`、`agent-orchestrate`、`dev-workflow` 经跨插件 `$ref` / `valueRef` / `fragments` 消费。修改 `subagentCommands` 后，先保存（下游插件的 `valueRef` 校验读取上游已保存配置，不读草稿）并执行 `apply`（刷新 `agent-subagent` 运行态托管命令包），下游候选池才可同时通过校验并在运行期调度新 `key`。
- **升级与命令包维护**：升级、重装或移除命令包前先结束或 `stop` 活跃任务。

## 常见故障排错

| 症状或错误码 | 根因 | 核查与处理 |
| --- | --- | --- |
| 配置已保存，但子代理看不到新执行器或新保留时长 | 仅保存配置未刷新已应用快照 | 执行 `aw plugin config apply <source/agent-subagent>`（带 `--platform` 仅刷对应平台快照）；用 `aw command show <source/agent-subagent> --json` 核对当前 revision |
| 在 `common` 写入 `native` 或原生 `model`/`minEffort`/`maxEffort` 失败 | 字段属 `platformOnly` | 补传 `--platform <target>` 写入对应平台层 |
| `apply` 报错 `minEffort must not exceed maxEffort` | `modelProfiles[]` 或候选条目内标准梯度上下限倒置 | 修正对应路径的 `minEffort`/`maxEffort` 后重新 `apply`（原健康安装未受损） |
| `reasoningEffortUnsupported` | 传入 `--reasoning-effort` 与权威静态 `models[].efforts` 冲突（`efforts: []`、`override` 或 ACP `static`），或 Pi 静态 7 档枚举外 / 发提示前实态核对被模型拒绝（防静默钳位） | 省略 `--reasoning-effort` 或改传该模型实际允许列表内的强度 |
| `adapterArgumentConflict` | `permissionMode` 非 `default` 时同时配了 `acpMode`，或 `args` 与受控标志冲突（如 Codex `codexServiceTier` 与 `-c`/`--config service_tier` 并存、Pi 传位置参数/子命令/受控选项或与 `--model`/`--reasoning-effort` 冲突、`agy` 重复 `--dangerously-skip-permissions`、`grok` 传 `--leader`、重复传 model/effort/审批标志） | 移除冲突 `args`（或改用专属字段），或仅在 `permissionMode: "default"` 时配置 `acpMode` |
| `permissionModeUnavailable` | 后端（如部分 ACP 端点）未暴露 `"auto"` 模式 | 改用 `"default"`（可选合法 `acpMode`）或 `"full-access"` |
| `modelPatternNotResolved` / `modelDisabled` | 运行时传入未展开的 `*` 通配，或命中 `disabled` 规则（即使 `override` 模式通配禁用仍拦截） | 检查 `models[]` 中的 `disabled` 规则或先跑 `inspect` 取具体模型 ID |
| `inspect --executor native` 报 `nativeUnsupported` | `inspect` 仅探测外部执行器 | 外部执行器跑 `aw command run <source/agent-subagent>/<platform> -- inspect --all`（按需加 `--include-explicit` / `--include-legacy` 配合 `--executor`）；原生模型规则看 `native` 配置或宿主原生列表 |
| `inspect` 只读探针超时或返回 `unavailable` | 单次只读探针上限 15 秒（ACP 内部探针 12.5 秒），总预算 30 秒内仅对未取消的超时故障自动重探一次；后端冷启动慢、未登录或命令不可达仍会失败 | 按返回诊断检查 CLI/登录/网络状态；若后端暂不支持实时探测，可配置静态 `models[]`（ACP 外部执行器可设 `acpInspectMode: "static"`）作为保底目录 |
| `nativePackageUnavailable`（Windows） | 缺少当前架构的 Windows Job optional dependency | 含 optional dependencies 重装当前 `@lesliechan721/aw` |
