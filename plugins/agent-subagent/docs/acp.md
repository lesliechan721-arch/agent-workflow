# ACP 适配器（内建）

公共要求见 [配置与接入](configuration.md)、[Adapter v8](protocol.md) 和 [运行生命周期](runtime.md)。

> 注：本文件描述外部执行器内建适配器 `adapter: "acp"`（通过 Agent Client Protocol stdio 调用外部 Agent，包括 `acpPreset: "agy"`）。Antigravity 宿主的**原生**子代理委派（顶层交互会话优先 `swarm`、受限时回退 `invoke_subagent`）以及配置期原生模型建议（`native.models`）由 `scripts/render-artifacts.mjs` 与 `introspection/native-probes.mjs` 独立承担，不经过本外部适配器。

内建 ACP 适配器位于 `commands/scripts/adapters/acp-v8.mjs`（配套 `acp-presets.mjs`、`acp-protocol.mjs`、`acp-session.mjs`、`acp-transport.mjs`），以工作区为后端 cwd 通过 JSON-RPC stdio 与 ACP v2 Preview 或 ACP v1 Agent 通信。

## 预设与配置字段

`subagentCommands[]` 在 `adapter: "acp"` 分支支持以下字段：

| 字段 | 要求与说明 |
| --- | --- |
| `acpPreset` | 必填，9 个内建预设之一：`agy`、`opencode`、`copilot`、`grok`、`gemini`、`kimi`、`qwen`、`kiro`、`custom`。 |
| `acpCommand` | 可执行文件名或绝对路径；`custom` 必填，其余预设可选覆盖默认可执行名（固定启动参数仍前置在 `args` 之前）。 |
| `acpInspectMode` | 可选，`probe`（默认，短时 ACP 会话探测 `configOptions` / `models`）或 `static`（仅查可执行文件，使用静态 `models[]`）。 |
| `acpMode` | 可选，后端公布的 ACP 模式 ID；**仅允许在 `permissionMode: "default"` 时配置**，与 `auto`/`full-access` 同时配置在启动前返回 `adapterArgumentConflict`。 |
| `permissionMode` | 可选，`default`（缺省）/ `auto` / `full-access`。 |

| `acpPreset` | 默认可执行名 | 固定启动参数 | 保留/受控参数边界 |
| --- | --- | --- | --- |
| `agy` | `agy` | `["acp"]` | 适配器拥有 `--dangerously-skip-permissions`（`full-access` 自动传入，`args` 重复传入报 `adapterArgumentConflict`） |
| `opencode` | `opencode` | `["acp"]` | — |
| `copilot` | `copilot` | `["--acp"]` | — |
| `grok` | `grok` | `["agent", "--no-leader", "stdio"]` | 禁止 `args` 传入 `--leader`（报 `adapterArgumentConflict`） |
| `gemini` | `gemini` | `["--acp"]` | — |
| `kimi` | `kimi` | `["acp"]` | — |
| `qwen` | `qwen` | `["--acp"]` | — |
| `kiro` | `kiro-cli` | `["acp"]` | — |
| `custom` | 由 `acpCommand` 指定 | `[]` | — |

## 会话协议、通信与 `agy` 预设行为

- **协议协商**：`initialize` 优先协商 ACP v2 Preview，遇到不支持 v2 的 v1 端点时自动回退至 ACP v1。打开会话（`session/new` 或续跑 `session/resume`/`session/load`）后立即发送 `binding` 帧；流式 `agent_message_chunk` / `agent_message` 经 2000 ms 节流与消息边界发送 `draft` 帧（绝不暴露 `agent_thought_chunk`），轮次完成后在 `idle`/`closing` 前发送 `answer` 帧。ACP 不提供离线轮次回拉，`capabilities.recovery` 固定声明为 `unsupported`（`recover` 首帧返回 `recoveryUnsupported`）。
- **私有 stdio MCP 通信与能力降级**：
  - 默认开启通信（可用 `--no-interactive` 或 `communication: false` 关闭）。当后端协商支持 stdio MCP 时，在 `session/new` 与 `session/load`/`session/resume` 中挂载本次私有 AW stdio MCP server；ACP v2 支持 `steer` 时声明 `passiveDelivery: "in-turn"`，其余为 `turn-boundary`。
  - 若后端声明不支持 stdio MCP，或在建会话时明确拒绝 `mcpServers` 字段，适配器自动重试无 MCP 会话并降级报告 `communication: { status: "unsupported" }`，同时附带 `communicationUnsupported` 或 `communicationMcpRejected` 诊断，任务按原 `permissionMode` 继续执行而不硬失败。非 MCP 拒绝类初始化错误（如无效会话、可执行文件缺失）仍按原规则明确报错。
- **`agy` 预设专项支持**：
  - 开启通信时，在 `session/new` 与 `session/load` 请求中附加 `_meta: { antigravity: { eagerMcpServers: [serverName] } }`，使 `agy 1.5.26+` 将 `send_parent` / `receive_parent` 直接暴露为首等工具（避免懒加载）。
  - 在 `session/request_permission` 回调中，除校验 ACP 标准 `source` / `_meta.mcp` 来源外，对 `agy` 预设在两者皆缺且 `kind === "other"` 时精确匹配 `name === "mcp_" + serverName + "_" + toolName` 并仅对本次私有通信工具返回 `allow_once`；严格拒绝 `execute`/`edit`/`delete`/`move` 类 `kind` 的兜底匹配。

## 权限模式与会话配置

| `permissionMode` | 行为与校验 |
| --- | --- |
| `default` | 仅自动放行可核验为本次私有通信 MCP 工具的 `allow_once` 审批，其余权限请求一律拒绝并取消当前轮（返回 `backendApprovalRequired`）；若配置了 `acpMode`，通过 `session/set_config_option`（`category: "mode"`）或 v1 `session/set_mode` 应用并校验生效。 |
| `auto` | 检查会话实报的 `configOptions`（`category: "mode"`）或 v1 `modes.availableModes` 是否包含 `"auto"`（如 `agy acp`）：包含则通过 `session/set_config_option` / `session/set_mode` 切换并验证生效；后端未暴露或未确认 `"auto"` 时在首次提交前失败并返回 `permissionModeUnavailable`。 |
| `full-access` | 在 `session/request_permission` 回调中放行后端审批请求；`agy` 预设同时自动附加 `--dangerously-skip-permissions`。 |

模型与推理强度通过 `session/set_config_option` 分别应用到 `category: "model"`（v1 兜底 `session/set_model`）与 `category: "thought_level"`；无法应用时分别返回 `modelUnavailable` 或 `reasoningEffortUnavailable`。结果帧在后端提供当前模型 ID 时附带 `model`，包括未指定模型时的后端默认值。

## 模型自省（`acpInspectMode`）

- **`probe`（默认）**：启动短时只读 ACP 会话，从 `configOptions` 的 `category: "model"` 与 `category: "thought_level"`（v1 兜底 `models`）提取分离后的模型 ID 与独立推理强度（例如 `agy acp` 返回 `gemini-4-neon` + `low/medium/high/xhigh`，不按旧后缀变体家族拼接），结束后优先调用 `session/delete`、否则调用 `session/close` 清理探测会话。
- **`static`**：跳过 ACP 会话启动，仅验证 `acpCommand` / 预设可执行文件在当前 `PATH` 可执行，模型目录完全使用执行器配置的静态 `models[]`。

## 与外部 `adapter: "plugin"` 的边界

内建 `acp` 覆盖所有标准 ACP stdio 后端与 9 个常见预设；不走 ACP 或不支持 MCP 的第三方后端（例如需要经 `runtime.communication.script` 调用 `message.mjs` 的命令行通信适配器，或自定义私有协议的独立命令包）继续通过 `adapter: "plugin"` 接入（声明 `aw.subagent-adapter.v8` 契约）。

真实后端的认证、权限策略、模型可用性、会话续跑与原生 OS 行为须在对应真实 CLI 与平台上独立取证，不能以离线 ACP 探针代替真实后端验收。
