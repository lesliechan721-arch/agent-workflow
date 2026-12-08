# Subagent ACP

让 `agent-subagent` 通过 Agent Client Protocol（ACP）调用已安装的外部 Agent。可以直接选用八个常见预设，也可以填写自己的 ACP stdio 程序。

## 安装和绑定

```bash
aw plugin install official/subagent-acp --scope user --yes
```

安装 ACP 插件无需选宿主平台。要运行任务，还需要在你的宿主中安装 `agent-subagent`，并先安装、登录或配置准备使用的 Agent CLI。

在 AW 的 `agent-subagent` 配置中新增执行器，选择 `adapter: "plugin"`，再选择 `official/subagent-acp` 和需要的子命令。保存并应用配置后，用执行器的 `key` 调用它。

| 子命令 | 默认执行器 Key | 启动命令 |
| --- | --- | --- |
| `opencode` | `opencode-acp` | `opencode acp` |
| `copilot` | `copilot-acp` | `copilot --acp` |
| `grok` | `grok-acp` | `grok agent --no-leader stdio` |
| `agy` | `agy-acp` | `agy acp` |
| `gemini` | `gemini-acp` | `gemini --acp` |
| `kimi` | `kimi-acp` | `kimi acp` |
| `qwen` | `qwen-acp` | `qwen --acp` |
| `kiro` | `kiro-acp` | `kiro-cli acp` |
| `acp` | `acp` | 由 `options.command` 和 `args` 指定 |

## 使用示例

已在 Codex 对应的配置中绑定 OpenCode 时，可以探测模型并启动任务。

```bash
aw command run official/agent-subagent/codex -- inspect --executor opencode-acp
aw command run official/agent-subagent/codex -- run --executor opencode-acp --wait --prompt "阅读当前仓库的测试说明，列出需要执行的检查。"
```

使用自备 ACP 程序时，可以在 `subagentCommands` 中添加以下执行器，再用 `--executor local-acp` 调用。

```json
{
  "key": "local-acp",
  "adapter": "plugin",
  "plugin": "official/subagent-acp",
  "subcommand": "acp",
  "options": { "command": "/absolute/path/to/my-agent" },
  "args": ["--stdio"]
}
```

## 配置与边界

| `options` 键 | 用途 |
| --- | --- |
| `command` | 可执行文件名或绝对路径。通用 `acp` 必填。预设覆写时，固定启动参数仍会加在 `args` 前。 |
| `inspectMode` | `probe`（默认）打开短时会话读取模型和推理强度。`static` 只检查程序是否存在，使用你配置的静态模型项。 |
| `acpMode` | Agent 公布的模式 ID。出现拒绝时，任务会在首次提交前失败。 |

- Agent 在本地工作区启动，可使用自身配置、凭据与工具。按所选 Agent 的行为，任务可能访问网络或修改工作区。
- 探测会在 Agent 支持时删除探测会话，否则会在支持关闭时请求关闭。Agent 可能保留会话记录。
- `permissionMode: "default"` 只自动批准可核验为本次私有通信工具的一次性授权。其它审批会中止任务。`full-access` 自动批准 Agent 的授权请求。`auto` 会在提交前报错。
- Agent 支持 stdio MCP 时可以和父代理通信（启动时需显式传 `run --interactive`）。通过 `run --resume` 继续会话时，Agent 需要支持 ACP 会话续跑。Adapter v8 会保存会话绑定、定期发送可见文本草稿，并在收尾前交付最终回答。`read --recover` 的只读回拉在 ACP 中不可用。
- Grok 预设固定使用 `--no-leader`。传入 `--leader` 会在提交前报错。
