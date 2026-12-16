# Pi 适配器

公共要求见 [配置与接入](configuration.md)、[Adapter v8](protocol.md) 和 [运行生命周期](runtime.md)。

> 注：本文件描述外部执行器内建适配器 `adapter: "pi"`（`commands/scripts/adapters/pi-v8.mjs`、`pi-arguments.mjs`、`pi-communication-extension.mjs`），通过 `pi --mode rpc` 调度本机 Pi CLI。Pi 宿主原生模型建议与本外部执行器的 `inspect` 共用 `introspection/builtin.mjs` 中的统一 `pi` 离线自省逻辑。

## 配置与权限边界

`subagentCommands[]` 在 `adapter: "pi"` 分支仅接受公共执行器字段（`key`、`routingScope`、`description`、`modelsPolicy`、`models`、`communication`、`resume`、`args`、`env`、`envFrom`）：

- **不暴露 `permissionMode`**：Pi schema 变体不包含 `permissionMode` 字段，`selectExecution` 收到时返回 `executorInvalid`；若直接以非 `default` 的 `permissionMode` 调用 `pi-v8.mjs`，启动前报错 `permissionModeUnavailable`。
- **不伪造沙箱或审批开关**：工具筛选（`--tools`/`-t`、`--exclude-tools`/`-xt`、`--no-tools`/`-nt`、`--no-builtin-tools`/`-nbt`）与项目信任（`--approve`/`-a`、`--no-approve`/`-na`）经 `args` 按 Pi 原生规则透传。
- **可执行入口解析**：按当前 `PATH` 解析 `pi`（Windows `.cmd` shim 支持匹配 `@earendil-works/pi-coding-agent` 与 `pi` 包名），不修改用户本机 `~/.pi` 配置。

## CLI 参数边界与多字母单横线别名

`pi-arguments.mjs` 在启动 `pi --mode rpc` 前校验 `args`，冲突统一报 `adapterArgumentConflict`（`generationStarted: false`）：

- **拒绝位置参数与子命令**：拒绝任意位置参数、`--`、`-` 以及 Pi 管理子命令（`install`/`remove`/`uninstall`/`update`/`list`/`config`/`auth`/`mcp`）。
- **拒绝适配器自持控制项**：`--mode`、`--print`/`-p`、`--continue`/`-c`、`--resume`/`-r`、`--session`、`--session-id`、`--fork`、`--export`、`--list-models`、`--tui-mode`、`--help`/`-h`、`--version`/`-v`。
- **多字母单横线别名精确匹配**：在 POSIX 短选项拆分前按完整单横线词元识别 Pi 别名，避免 `-nt`/`-np`/`-nc`/`-xt` 被拆成短选项簇误撞 `-p` 等受控项：
  - 布尔别名：`-nt`（`--no-tools`）、`-nbt`（`--no-builtin-tools`）、`-ne`（`--no-extensions`）、`-ns`（`--no-skills`）、`-np`（`--no-prompt-templates`）、`-nc`（`--no-context-files`）、`-na`（`--no-approve`）、`-a`（`--approve`）；
  - 带值别名：`-xt`（`--exclude-tools`）、`-t`（`--tools`）、`-e`（`--extension`）、`-n`（`--name`）。
- **模型、思考强度与工具列表冲突**：
  - 传入 `--model` 时拒绝 `args` 中的 `--model` 与 `--provider`；
  - 传入 `--reasoning-effort` 时拒绝 `args` 中的 `--thinking`，以及 `args` 中带 `:<thinking>` 后缀的 `--model`；
  - `--tools`/`-t` 禁止将普通工具模式与 `+name`/`-name` 增量语法混用，或对增量项使用 `*` 通配符。

## 思考强度校验与防静默钳位

Pi 合法思考档位为 `off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。为避免 Pi CLI 对非法值回退默认值或对模型不支持的档位静默钳位：

1. **启动前静态校验**：显式传入 `--reasoning-effort` 且值不在上述 7 档内时，启动前报 `reasoningEffortUnsupported`（`generationStarted: false`）。
2. **发提示前实态核对**：`pi --mode rpc` 启动后、发送首次 `prompt` 前，调用 `get_state` 与 `get_available_thinking_levels`。若请求档位不在 `levels` 列表、实际 `state.thinkingLevel !== level`，或请求非 `off` 但所选模型 `model.reasoning === false`，立即终止并返回 `failed` + `reasoningEffortUnsupported`（`generationStarted: false`），不产生模型请求。
3. **省略时保留原生行为**：未传 `--reasoning-effort` 时沿用 Pi 自身默认或 `args` 中的 `--thinking` 设置。

## 双向通信（`transport: "tool"`）与工具策略

默认开启双向通信（传 `--no-interactive` 或执行器配置 `communication: false` 时关闭，不挂载扩展也不注入通信说明）。通信启用时，`pi-v8.mjs` 声明 `communication: { status: "enabled", transport: "tool", passiveDelivery: "in-turn" }`，使用 `commands/assets/communication-instructions.md` 中的 `<!-- aw:tool -->` 与 `<!-- aw:active-receive-tool -->` 片段（不提及 MCP）：

- **零依赖私有扩展桥**：通过显式 `--extension <pi-communication-extension.mjs>` 向 Pi 注册两个私有工具（`${serverName}__send_parent`、`${serverName}__receive_parent`），直接调用 `runtime/adapter-channel.mjs` 的 `invokeChildTool` 与 `formatChildResponse`。相比 Pi 内置 MCP（存在 20 KB 截断且受 `--no-mcp` 影响），扩展桥完整支持 24 KiB（24,576 字节）父子正文，且在 `--no-mcp` 或 `--no-extensions` 下仍可工作。
- **私有环境变量即时抹除**：桥接路径与工具名经 `AW_SUBAGENT_PI_BRIDGE`、`AW_SUBAGENT_PI_SEND_TOOL`、`AW_SUBAGENT_PI_RECEIVE_TOOL` 传入 `pi` 子进程；`buildPiArgs` 将私有 `--extension` 置于用户 `args` 之前，确保扩展工厂先于用户扩展加载并立即从 `process.env` 删除这些变量，不泄露给用户扩展或后续 `bash` 等工具子进程。
- **工具白名单自动合并与优雅降级**：
  - 当 `args` 使用普通白名单 `--tools`/`-t`（非 `+`/`-` 增量语法）且未排除私有工具时，`buildPiArgs` 自动将缺失的两个私有工具并入 `--tools` 列表；
  - 当 `args` 包含 `--no-tools`/`-nt`、匹配任一私有工具的 `--exclude-tools`/`-xt`（支持 `*` 通配）或增量 `-<tool>` 时，协商期优雅降级为 `communication: { status: "unsupported" }` 并附 `communicationToolDenied` 诊断，保留用户原有工具限制继续完成任务。
- **原子轮内注入**：运行中父侧 `send` 通过 RPC `prompt({ message, streamingBehavior: "steer" })` 提交——流式运行中走 steering 队列返回 `disposition: "queued"`，空闲或轮次边界原子开启新轮返回 `disposition: "started"`，避免裸 `steer` 在轮次边界静默积压。`success: false` 或 `disposition === "handled"` 返回 `notSubmitted`（`backendInputRejected`）；RPC 连接断开等结果不明情形返回 `unknown`（`backendResponseUnknown`），绝不自动重试。

## RPC 生命周期、异常与停止

- **初始化与内容过滤**：连接建立后调用 `get_state` 校验存在有效 `model`（缺省报 `backendModelUnavailable`）、`!state.isStreaming` 以及续跑 `sessionId` 匹配与思考强度实态；待全部启动前校验通过且非 `--no-session` 时再发 `binding({ sessionId })`，随后发 `ready` 并提交首次 `prompt`。`message_update` 仅聚合 `text_delta`/`text_end`，`message_end` 仅跟踪 `user`/`assistant`/`toolResult` 轮次消息（忽略 `custom` 等扩展自定义消息）且仅聚合 `role === "assistant"` 中的 `type === "text"` 块发送 `draft`，**严禁将 `thinking_delta`/`thinking_end` 写入 `draft` 或 `answer`**。
- **终态结算**：`agent_settled` 仅在 `!aborted`、最终助手消息 `stopReason === "stop"` 且文本非空时发送 `answer` 帧，再经 `idle`/`drain`（通信启用时）并关闭 stdin 等待 `pi` 以退出码 `0` 退出后报告 `completed`；否则按 `failed`（`backendFailed`）或 `unknown`（`serviceTerminalUnconfirmed`）收尾，绝不伪造 `completed`。首次 `prompt` 返回 `success: false` 或 `disposition === "handled"` 时以 `generationStarted: false` 与 `backendInputRejected` 失败退出，不空等 `agent_settled`。
- **Extension UI 请求**：收到阻塞交互弹窗（`select`/`confirm`/`input`/`editor`）时立即回复 `{ type: "extension_ui_response", id, cancelled: true }` 并以 `backendInteractionRequired` 中止（绝不隐式批准）；单向通知（`notify`/`setStatus`/`setWidget`/`setTitle`/`set_editor_text`）静默忽略。
- **停止与取消**：收到 `stop` 或 `deadline` 时依次尽力发送 `clear_queue`、`abort` 并关闭 stdin，由公共进程树回收器确认本地退出；无法确认远端停止时保留 `remoteStopConfirmed: false` 与 `unknown`。

## 续跑与零费用只读回拉

- **持久化会话与轮次绑定**：未在 `args` 中传入 `--no-session` 时，`resume` 协商为 `enabled`、`recovery` 协商为 `enabled`。每次用户消息落盘（`message_end` 且 `role === "user"`，覆盖初始提示、轮内 `steer` 注入与边界续轮）后，适配器通过 `get_entries`（优先 `since: lastLeafId` 增量查询，失败时全量回退）匹配该用户消息的持久化条目 `id` 并发送 `binding({ turnId })`。
- **`run --resume <handle>`**：复用原冻结配置并以 `--session <sessionId>` 启动 `pi --mode rpc`，在 `initializePi` 核对 `get_state.sessionId === request.sessionId`（不符报 `backendSessionMismatch`）且 `!state.isStreaming`（仍有活跃流报 `backendInputUnavailable`）后再提交本次新提示；通信开启时重新挂载当前私有扩展桥与通信说明。
- **`read --run <handle> --recover`**：仅在 `!workerAlive` 且本地无完整 `answer.md` 时启动一次性只读离线进程（`pi --mode rpc --offline --no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files --no-mcp --session <sessionId>`，仅从 `args` 提取透传 `--session-dir` 与 `--agent-dir`，**零模型生成**）：
  1. 校验 `get_state.sessionId === sessionId` 后调用 `get_entries`；
  2. 严格沿 `leafId` 回溯活跃分支校验唯一 `binding.turnId`（要求为 `role === "user"` 且其后无新 `user` 消息，拒绝断链、成环、分支漂移或缺少 `turnId`，返回 `ambiguous` / `recoveryAmbiguous`，绝不回退读取最后一轮）；
  3. 会话文件缺失（stderr 命中 `no session found`）或条目不存在返回 `not_found`（`recoveryNotFound`）；
  4. 末尾为 `user`/`toolResult` 或 `assistant` 的 `stopReason` 为 `pending`/`toolUse`/`deferred` 返回 `incomplete(in_progress)`，`aborted` 返回 `incomplete(interrupted)`，`error`/`length` 返回 `incomplete(failed)`，其余返回 `incomplete(unknown)`；
  5. 仅当末尾为 `role === "assistant"`、`stopReason === "stop"` 且可见文本非空时返回 `recovered`。
- **`--no-session` 限制**：`args` 含 `--no-session` 时，`resume` 与 `recovery` 均协商为 `unsupported`（`recover` 首帧直接返回 `recoveryUnsupported`）。

## 统一离线模型自省

`inspect --executor <key>` 与 Pi 平台配置期原生建议共用 `introspection/builtin.mjs` 中的 `piModels`：通过 `pi --mode rpc --no-session --no-extensions --no-skills --no-prompt-templates --no-themes --no-context-files --no-mcp --offline`（仅从 `args` 提取 `--agent-dir` 透传）发送 `get_state` 与 `get_available_models`，返回 `provider/id` 规范模型 ID、`displayName`、`isDefault`、基于 `reasoning` / `thinkingLevelMap` 解析的 `efforts`（不含 `off`）、`defaultModel` 与 `defaultEffort`。CLI 缺失或探针超时按通用自省合同返回 `environment: "unavailable"`。

离线协议与 fake 后端测试只验证适配器边界与协议合同；真实付费模型轮次、实际多轮工具协作、认证额度与 Windows 原生 `.cmd` shim / Job 回收须在对应真实环境独立取证。
