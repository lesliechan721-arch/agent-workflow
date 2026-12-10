# Plugin 五类组件、调用控制与权限

为宿主插件选择并声明 Skills、Agents、Hooks、Instructions、MCP Servers 或 Permissions 时使用。精确字段与 Hook 协议定义由本机 CLI 提供，按需单查 `aw dev plugin capabilities --surface extensions --json` / `--surface mcp --json` / `--surface hook-handlers --json`（注意 `hook-handlers` 含完整原生协议表，体量较大）。

## 五类组件与权限选型

| 用户诉求 | 选择机制 | 关键核对与陷阱 |
| --- | --- | --- |
| 可复用任务方法或显式工作流入口 | Skill（`skills: "./skills"`） | 按客户端语义设 model-callable 或 manual-only；宿主自动将其暴露为 slash 入口，**不另建独立 command 组件** |
| 具名委派角色 | Agent（`extensions.agents[]`） | `tools: []` 要求强制无工具，省略沿用宿主默认；`promptMode` 取 `host-default` / `append` / `replace` |
| 响应宿主生命周期事件 | Hook（`extensions.hooks[]` / `extensions.nativeHooks.<platform>[]`） | 先查 `--surface hook-handlers` 的事件与协议支持；无响应协议时仅允许 `feedback: "notify"` |
| 向宿主注入常驻背景指令 | Instruction（`extensions.instructions[]`） | 必填 `coverage`（`main` / `plugin-agents` / `other-agents`）；**仅 Antigravity 支持 `paths` 路径限定**，其余 6 Native 平台全部全局注入，慎防用户级安装污染无关仓库 |
| 暴露外部工具服务 | MCP（`mcpServers: "./.mcp.json"`） | 仅支持 `stdio`（`command`/`args`/`env`）与 `http`/`sse`（`url`/`headers`），两种传输字段互斥 |
| 授予或限制命令执行范围 | Permissions（`extensions.permissions[]`） | 托管命令用结构化 `{ "argsPrefix": [...] }`，不要手拼宿主命令串 |

## Skill 调用控制与校验

默认 Skill 同时允许模型隐式发现与用户显式调用。仅在用户主动选定时机执行的入口（如发布、破坏性批处理、专项帮助/评测宏）须声明为仅手动触发：

- `SKILL.md` frontmatter 同时写入 `user-invocable: true` 与 `disable-model-invocation: true`。
- `agents/openai.yaml` 写入 `policy.allow_implicit_invocation: false`。
- 隐藏用户菜单但保留模型调用时设 `user-invocable: false`，**切勿与 `disable-model-invocation: true` 同设**。
- `generic` 平台无法强制执行手动开关，AW 保留元数据并输出既有降级诊断。

校验单个 Skill 的双平台 frontmatter 与 Codex 元数据：

```sh
aw dev skill validate plugins/demo/skills/my-skill --frontmatter-profile claude-current --codex-metadata required --json
```

## `agentOverrides` 与同包 Agent 引用

- **平台覆写（`extensions.<entry>.agentOverrides.<platform>`）**：支持字段级覆盖；数组字段为整体替换而非合并；设为 `null` 明确声明在该平台不提供该条目；稳定身份（`id` / 公共逻辑名）不可被覆写。
- **Agent `model` 白名单**：先查 `aw dev plugin capabilities --surface platform-capabilities --json` 中的 `agent.model.values`（例如 Antigravity 仅接受 `inherit`、`flash_lite`、`flash`、`pro`），严禁将精确第三方模型 ID 静默改写为另一档位。
- **同包 Agent 命名投影**：
  - Claude：`host-plugin`（写短名 `<role>`，调用名 `<plugin>:<role>`）。
  - Codex / Pi / Antigravity / Copilot / Grok：`aw-prefix`（文件名、文件内 name 与调用名均为 `aw-<sourceId>-<plugin>-<role>`，不含扩展名最长 128 字符）。
  - OpenCode / `generic`：`unsupported`。
- **Skill 中引用同包 Agent**：在非 author-only Skill Markdown 中以双花括号包裹 `aw.agent:<name>`，`<name>` 始终填写静态稳定公共名或动态逻辑名（即使某平台通过 `agentOverrides` 改名仍按公共名引用）。
  - 严禁在 `SKILL.md` frontmatter 的 `name` 字段中使用该占位符；其它 YAML 字符串字段使用时须加合法引号；撰写文档讲解语法时把双花括号与标识分开写，避免触发占位符解析器。
  - 静态引用自动派生 `aw.skill-agent-placeholder.v1`；动态 Renderer 输出该占位符时须在源码 Manifest 显式声明 `aw.skill-agent-placeholder.v1`。
  - 拒绝未声明角色或指向已被 `null` / `omitted` 显式省略的角色；若目标平台不支持 Agent 或该 Agent 能力缺口未满足，引用它的 Skill 整项记为 `unmet`，不回退猜测短名，绝不发布残留裸占位符。

## Hook、权限与 MCP 安全边界

- **Hook 反馈协议**：`extensions.hooks[]` 使用跨平台公共事件，`extensions.nativeHooks.<platform>[]` 使用固定平台原生事件表。仅当 `--surface hook-handlers` 中该条目的 `hookHandler.protocol` 注册了对应 `responses` 时才允许 `feedback: "context"` 或 `"block"`；`hookHandler.protocol` 为 `null` 时只允许 `notify`，严禁用通知模拟阻断。
- **托管命令权限与 Claude 沙箱**：
  - 本机 `--target generic` 部署能绑定其支持的共享命令。独立 `aw dev skill export --platform generic` 遇到命令占位符会拒绝导出。
  - `extensions.permissions[].allow|ask|deny` 中使用 `{ "argsPrefix": ["subcmd"] }` 绑定最窄安全 token 前缀（自动派生 `aw.managed-commands.v3`）；`[]` 匹配全部直接调用；`generic` 自动跳过继承的结构化命令权限，并拒绝在 `agentOverrides.generic` 中显式声明它们。
  - Claude 沙箱排除必须独立声明在 `agentOverrides.claude.sandbox.excludedCommands`（数组项为 `{ "argsPrefix": [...] }`），与 `allow` 相互独立，自动派生 `aw.claude.sandbox-exclusions.v1`（详见 `aw dev guide managed-commands --json`）。
- **MCP 凭据与文件契约**：`mcpServers` 指向的 JSON 顶层只能含 `{ "mcpServers": { ... } }`；密钥与令牌绝不写入 Skill、分发包或日志，实际启动、健康与清理以真实运行证据为准。
