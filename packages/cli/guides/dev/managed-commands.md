# 托管命令、独立命令插件与宿主权限

为 Skill、终端用户或外部程序提供稳定跨平台命令入口、版本化契约或无宿主独立命令包时使用。精确路由、运行配置与权限字段按需单查 `aw dev plugin capabilities --surface managed-commands --json` / `--surface extensions --json`。

## 独立命令插件（`kind: "command"`）vs 宿主伴生命令

同一 `AW_HOME` 下每个 `<source>/<plugin>` 共享一个托管命令包，依赖自包含在 `command.sourceDir` 内，保留 `.aw/` 目录给 AW 注入元数据与快照。声明顶层 `command` 自动派生 `aw.managed-commands.v3`。宿主命令的有效目标含 `generic` 时，也派生 `aw.managed-commands-generic.v1`。

| 形态 | 适用场景 | 声明与生命周期特征 |
| --- | --- | --- |
| 独立命令插件（`"kind": "command"`） | 完全平台无关、无宿主组件与宿主市场投影的 User 级命令服务或跨插件适配器 | 自动派生 `aw.command-plugin.v1`；`targets: []`；**仅支持 `--scope user`**；由 `aw plugin install` / `aw plugin sync` / `aw plugin remove` 1-to-1 管理生命周期（活跃独立命令插件禁止用 `aw command package` 绕过依赖保护）；仅可依赖同源 `kind: "command"`，可被同源 `host`（含 Project 级）依赖 |
| 宿主伴生命令（默认 `"kind": "host"`） | 宿主插件的 Skill / 组件需要随包运行本地工具 | 无论是否声明 `runtimeConfig`（包括 `scope: "common"` 与 `scope: "platform"`），`command.platforms` 缺省均覆盖插件支持的全部目标（含 `generic`），并接受包含 `generic` 的非空子集。卸载宿主部署会保留共享命令包，需清理时先停活跃任务，再用 `aw command package remove` 移除 |

## 静态路由、动态路由与版本化契约

- **静态路由（`command.mode: "static"`）**：在 Manifest 直接声明 `command.routes`（`subcommands[]` 与可选 `fallback`），每条启动项指定 `runner`（`node` 或 `executable`）、`sourceDir` 内普通文件 `entry`、可选 `args`/`env`/`envFrom`/`cwd`（`caller` 或 `resource`）及最多 8 条版本化契约 `contracts[]`（`id`/`title`/`description`/`defaultKey`）。
  - AW 精确匹配 `--` 后的首个 argv 词作为命名子命令，并将剩余参数追加在固定 `args` 后；未命中或无参数时落入 `fallback`。
  - 程序化防竞态调用固定路由使用 `aw command run <source/plugin> --no-fallback --contract <id> --revision <uuid> -- <subcommand>`：AW 在单次 `current.json` 读取中联合核验 revision（`commandRevisionMismatch`，退出 `2`）与契约（`commandContractMismatch`，退出 `2`）。
  - 凭据与令牌经 `envFrom` 引用宿主环境变量，严禁写入 `env`，严禁覆盖受保护内部变量名或与 `env` 目标键重叠。
- **动态路由（`command.mode: "dynamic"`）**：声明 `command.refreshKeys`（非敏感 User `common` 配置键，允许显式 `[]`）与 `scripts.artifacts.render`。脚本从 `process.env.AW_PLUGIN_CONTEXT` 指向的 JSON 文件读取上下文，按 `surface.name === "managed-commands"` 分支并经 `commandSources[0].sourceDir` 读取已核验目录，向 stdout 输出 ArtifactPlan v2 顶层 JSON `{ "version": 2, "artifacts": [{ "id": "command-routes", "target": "aw.command-routes", "kind": "commandRoutes", "refreshKeys": [...], "routes": ... }] }`（不得含额外顶层键，且 `refreshKeys` 须与 manifest 声明完全一致）。空 `routes` 撤销全部路由；错误或不完整响应使发布失败并保留原有效 revision。

## 运行配置快照（`command.runtimeConfig`）

需要读取已应用非敏感配置时，声明 `command.runtimeConfig: { scope?, keys }`（`keys` 非空、无重复、非敏感）：

- `scope: "common"`（`kind: "command"` 默认且唯一允许；`kind: "host"` 可选）：AW 注入 `.aw/runtime-config/common.json`，调用选择器固定为两段 `<source/plugin>`（追加 `/<platform>` 报 `commandPlatformUnexpected`，退出 `2`）；仅无 `--platform` 的 `apply` 或 `sync` 刷新 `common` 快照与公共动态路由。
- `scope: "platform"`（`kind: "host"` 默认）：AW 按 `command.platforms` 注入 `.aw/runtime-config/<platform>.json`（含 `generic.json`），调用选择器为三段 `<source/plugin/platform>`（含 `<source/plugin/generic>`）；带 `--platform` 的 `apply` 仅刷新目标平台快照（含 `--platform generic`）。
- 运行脚本相对命令包 revision 导入 `.aw/command-runtime-config.mjs` 并调用 `readCommandRuntimeConfig({ from: import.meta.url, keys })`，绝不直读全局 Config Store 或调用方传入的外部配置路径。需要 Windows 原生工具时按 `aw dev guide native-tools --json` 声明 `plugin-command` consumer。

## Skill 占位符与宿主权限边界

- **Skill 占位符**：在 Skill Markdown 正文（含代码块）中用双花括号包裹 `aw.command`。AW 在 `command.runtimeConfig.scope === "platform"` 时展开为 `aw command run <source/plugin/platform> --`（含 `generic`），无运行配置或 `scope === "common"` 时展开为 `aw command run <source/plugin> --`。确保所在平台命中 `command.platforms` 且包内存在可达路由；讲解语法时分开写标识与双花括号；本机 `--target generic` 安装、同步和重建同样发布受支持的共享命令包与平台快照。面向无 AW 环境的独立 `aw dev skill export --platform <target>`（含 `generic` 与全部 Native 目标）中，`PlatformCapabilitiesV3.features['skill.managed-commands']` 为 `unsupported`，静态 Skill 遇到该占位符报 `commandReferenceInvalid`（动态 renderer 与 `fragments` 消费方按该能力降级为纯原生输出）。
- **宿主权限声明（仅 `kind: "host"`）**：
  - 在 `extensions.permissions[].allow|ask|deny` 中用 `{ "argsPrefix": ["subcmd"] }` 声明最窄前缀（每词符合安全 token `[A-Za-z0-9_./:@%+=,-]+`；`[]` 匹配全部直接调用），与 Skill 调用入口一致；带 `--no-fallback` 等额外标志的调用形式需由策略单独覆盖。
  - `generic` 自动跳过继承的结构化命令权限，并拒绝显式 `agentOverrides.generic` 中的托管权限。Claude 沙箱排除单独声明在 `agentOverrides.claude.sandbox.excludedCommands`（独立于 `allow`，另派生 `aw.claude.sandbox-exclusions.v1`）。
  - 无可达路由时部署自动撤回本次可触达的 `allow` 与沙箱例外，保留 `ask`/`deny`。
  - 平台投影差异：Antigravity 仅在可用 CLI 的 User Global 写入可表达字面前缀；Grok Build 以空格连接解析参数匹配且 Project 写入需项目已获授信；OpenCode V2 使用未加引号安全词与单空格。遇到 `invocationPolicyNotApplied`、`hostPermissionAdditionalImpact` 或 `permissionOwnershipDegraded` 时按诊断定位并核对宿主现有规则，绝不猜测旧规则归属。

## 验证与维护入口

开发期运行 `aw dev plugin validate plugins/demo --json` 与 `aw dev plugin build plugins/demo --json` 核验路由、契约与资源闭包；安装态用 `aw command list --json`（支持 `--contract <id>`）与 `aw command show <source/plugin> --json` 核对当前 revision、路由表与运行快照；仅保存配置须 `apply` 才刷新已应用 revision，更新或移除命令包前先停止活跃任务。
