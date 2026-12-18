# 托管命令合同 v3

插件可在同一 `AW_HOME` 下发布一个由 `来源/插件` 标识的命令包。宿主伴生命令由该插件的多个平台、User 和 Project 部署共用；独立命令插件（`kind: "command"`）则以 User-only、平台无关的独立插件形态与命令包保持 1-to-1 生命周期，不依赖本机宿主目标且不投影到任何宿主 marketplace。托管命令仅支持受管插件包；个人本地执行器通过本地 Catalog 或开发源以 `kind: "command"` 插件托管（原 `cmdu_` 用户手工注册入口已移除，既有 `<AW_HOME>/commands/users/` 遗留目录不会被自动删除，可由用户手工核对清理或使用旧版 CLI 移除）。

作者在 Plugin Manifest v4 的 `requires.aw.capabilities` 声明 `aw.managed-commands.v3`（独立命令插件同时使用 `aw.command-plugin.v1`，支持本机 `generic` 的宿主命令同时使用 `aw.managed-commands-generic.v1`）。用 `aw dev plugin capabilities --surface managed-commands --json` 查询字段和限制，用 `aw command --help` 查询本机 CLI。`agent-subagent` 的业务参数和 Adapter v8 协议见 [Guide 运行生命周期](../../plugins/agent-subagent/docs/runtime.md)及[适配器协议](../../plugins/agent-subagent/docs/protocol.md)。

## 调用与路由

```text
aw command run <来源/插件> [--no-fallback] [--contract <id>] [--revision <uuid>] -- [args...]
aw command run <来源/插件/平台> [--no-fallback] [--contract <id>] [--revision <uuid>] -- [args...]
```

插件选择器由来源 ID（`[a-z][a-z0-9-]{0,31}`）和插件名（`[a-z0-9]+(?:-[a-z0-9]+)*`）组成。必须提供字面分隔符 `--`，即使业务参数为空。缺少分隔符、裸插件名、传入已移除的 `cmdu_` ID、分隔符前存在未知选项或非法 `--contract`/`--revision`，或对空参数使用 `--no-fallback`，均在启动前以 `invalidArguments` 和退出码 `2` 停止。帮助选项放在分隔符前。

仅声明平台级运行配置（`command.runtimeConfig.scope === "platform"`，`kind: "host"` 缺省）的包必须在调用时追加一个受支持平台（7 个 Native 平台或 `generic`）；省略平台时报 `commandPlatformRequired` 并列出已发布平台。无 `runtimeConfig` 或声明 `command.runtimeConfig.scope === "common"` 的包固定使用两段 `<来源/插件>` 选择器，追加 `/<平台>` 报 `commandPlatformUnexpected`。两者均在匹配路由前以退出码 `2` 停止。非法平台、空段和四段以上选择器均报 `invalidArguments`。查询、同步和移除继续使用两段包名。

AW 在单次 `current.json` revision 读取与路由解析中原子校验 `--revision` 与 `--contract`，消除 `show` 到 `run` 之间的竞态（TOCTOU）：
- 指定 `--revision <uuid>` 且与当前生效 revision 不一致时，在启动子进程前 fail-closed 返回 `commandRevisionMismatch`（退出码 `2`）。
- 指定 `--contract <id>`（匹配 `^[a-z][a-z0-9._-]{1,63}(?:\.v[1-9][0-9]*)$`）且所选路由未声明该契约时，在启动子进程前 fail-closed 返回 `commandContractMismatch`（退出码 `2`）。

AW 以 `--` 后第一个完整 argv 元素区分大小写地匹配子命令。匹配时消费该元素，再把剩余参数接到路由的固定 `args` 后面。通用入口 `fallback` 收到完整的业务 argv。空字符串、空格、Unicode 和其后的字面 `--` 均原样保留。

| 调用 `aw command run office/plugin-a -- …` | 路由（声明了 `export`、`message` 和 `fallback`） | 固定 `args` 后的参数 |
| --- | --- | --- |
| `export report.csv` | `export` | `["report.csv"]` |
| `export` | `export` | `[]` |
| `message send hello` | `message` | `["send", "hello"]` |
| `export-all report.csv` | `fallback` | `["export-all", "report.csv"]` |
| `--help` | `fallback` | `["--help"]` |
| 空参数 | `fallback` | `[]` |

程序已选定命名路由时，可将 `--no-fallback` 放在分隔符前。即使命名路由随后被移除，调用也只会尝试精确匹配。经过正常匹配仍无可用入口时，AW 写 stderr，返回 `commandRouteNotFound` 和退出码 `2`，并列出当前可用子命令。入口一旦选定，缺文件、启动失败和非零退出都直接返回该结果。

## Manifest 声明

以下是独立命令插件（`kind: "command"`）与宿主伴生命令（默认 `kind: "host"`）共用的静态 `command` 字段片段。将相应脚本放入 `./commands`，并按插件类型补齐基础声明。

```json
{
  "kind": "command",
  "requires": { "aw": { "capabilities": ["aw.command-plugin.v1", "aw.managed-commands.v3"] } },
  "command": {
    "sourceDir": "./commands",
    "mode": "static",
    "routes": {
      "subcommands": [
        {
          "name": "export",
          "runner": "node",
          "entry": "export.mjs",
          "contracts": [
            { "id": "example.exporter.v1", "title": "Exporter", "defaultKey": "exporter" }
          ]
        }
      ],
      "fallback": { "runner": "node", "entry": "main.mjs" }
    }
  }
}
```

| 字段 | 要求 |
| --- | --- |
| 顶层 `kind` | 可选，`"host"`（缺省）或 `"command"`。`"command"` 必填 `command`，自动派生 `aw.command-plugin.v1` 与 `aw.managed-commands.v3`，禁止声明 `platforms`、`command.platforms`、`skills`、`mcpServers`、`extensions`、`artifacts`、`fragmentProviders`、`fragments`、`config.platforms`、任意 `platformOnly: true` 及 `command.runtimeConfig.scope: "platform"`；允许纯公共 `config`、`nativeTools`（仅 `plugin-command`）、`scripts.config.suggestions`、`scripts.node`、`buildConfig`，以及在 `mode: "dynamic"` 时允许 `scripts.artifacts.render` 渲染 `managed-commands` surface。 |
| `sourceDir` | 必填的 `./` 插件相对目录，内含独立运行所需的文件和依赖。只允许普通文件和目录，链接、受保护或仅供作者使用的路径、顶层 `codex`、`claude`、`agent-skills` 产物根及自带 `.aw/` 均拒绝。AW 保留 `.aw/` 用于注入运行时资源。 |
| `platforms` | 仅 `kind: "host"` 允许：插件支持目标的非空、无重复子集，缺省覆盖全部支持目标（含 `generic`，无论是否声明 `runtimeConfig.scope: "platform"`）。声明或默认包含 `generic` 时，自动派生 `aw.managed-commands-generic.v1`。选择集合外的目标时跳过命令包及其原生工具依赖。`kind: "command"` 严禁声明此字段。 |
| `mode` | `"static"` 或 `"dynamic"`，必填。 |
| `routes` | 仅静态模式必填，包含可选 `subcommands`（默认 `[]`）和至多一个 `fallback`。空表合法。子命令 `name` 在包内唯一，匹配 `[A-Za-z][A-Za-z0-9_.-]{0,63}`。 |
| `refreshKeys` | 仅动态模式必填，可为 `[]`。使用顶层 `config.fields` 中非敏感公共键，且校验依赖也须非敏感且非 `platformOnly`。 |
| `runtimeConfig` | 可选对象 `{ scope?, keys }`。`scope` 为 `"platform"` 或 `"common"`（`kind: "command"` 缺省且仅允许 `"common"`；`kind: "host"` 缺省 `"platform"`，可选 `"common"`）。`keys` 为非空、无重复、非敏感配置键数组：`scope: "common"` 在公共配置视图校验且拒绝 `platformOnly`；`scope: "platform"` 在所有 `command.platforms` 校验。见[运行配置快照](#运行配置快照)。 |

路由启动项共享下列字段。未知字段、`null`、非法 Unicode 和 NUL 均拒绝。标识、参数与环境值按原始值校验。

| 启动字段 | 要求 |
| --- | --- |
| `runner` | 必填，`node` 或 `executable`。 |
| `entry` | 必填，资源根内的普通文件路径。使用 `/` 分段，拒绝绝对路径、盘符、空段、`.`、`..`、反斜杠和控制字符。文件及路径层级必须保持在核验过的资源树内。 |
| `args` | 固定 argv，默认 `[]`。最多 128 项，每项最多 4096 个 Unicode code point。 |
| `env` / `envFrom` | 默认 `{}`。名称匹配 `[A-Za-z_][A-Za-z0-9_]*`。前者提供字面值（上限 4096 个 Unicode code point），后者引用宿主环境名。见[运行环境与退出状态](#运行环境与退出状态)。 |
| `cwd` | 默认 `caller`，使用调用目录。选择 `resource` 时使用已安装资源根。 |
| `contracts` | 可选数组，每条路由最多 8 个不重复 `id` 的契约标签 `{ id, title?, description?, defaultKey? }`：`id` 匹配 `^[a-z][a-z0-9._-]{1,63}(?:\.v[1-9][0-9]*)$`；`title` 为 1–128 Unicode code points 非空脱敏名；`description` 为 1–256 Unicode code points；`defaultKey` 匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`。 |

原生工具通过至多一条 `{ "kind": "plugin-command", "tools": […] }` 消费者声明绑定到这个包。使用能力 `aw.native-tools.v3`。详见[原生工具合同](native-tools.md)。

## 动态路由渲染

动态模式使用 `scripts.artifacts.render`。AW 运行同一个 Node renderer 的独立请求，`AW_PLUGIN_SURFACE=managed-commands`。该 surface 使用 [Artifact renderer 的隔离、超时和输出校验](plugin-runtime.md#3-动态-renderer-与-platformcomponentplan-合同)。只有动态命令需要 renderer 的插件可省略 `artifacts`，作者验证和安装会单独校验所选入口的资源闭包。

| 请求字段 | 值 |
| --- | --- |
| `event` | `install`、`refresh` 或 `materialize`。 |
| `surface` / `scope` | `{ "kind": "aw", "name": "managed-commands" }` 和 `"user"`。没有 platform、distribution、platformCapabilities 或项目字段。 |
| `plugin` | `name`、`version`、已核验的 `rootDir`。 |
| `config` | `mode: "artifact-render"`、`targetScope: "user"`，以及 `schema`、`values`、`sources`、`issues`。配置来自公共默认值和 User `common`，限于 `refreshKeys` 及非敏感校验依赖。 |
| `changedConfigKeys` | `config apply` 刷新路由时，相比上次发布发生变化的已选公共输入键，包括非敏感校验依赖。`install`、`materialize` 以及旧包缺少逐键记录时提供 `[]`。始终返回完整路由表。 |
| `requestedArtifactIds` | `["command-routes"]`。 |
| `previousArtifacts` | 当前已安装动态路由的上次产物，含当时的 `refreshKeys` 和完整 `routes`。没有旧动态产物时为 `[]`。 |
| `commandSources` | 单元素数组 `[{ "sourceDir": "<已核验命令源目录>" }]`。 |
| `artifactSources` / `runtimeImports` | 均为 `[]`，组件 renderer 使用自己的请求和资源。 |

例如，声明 `"mode": "dynamic", "refreshKeys": ["exportMode"]` 时，renderer 可以返回下列一个 ArtifactPlan v2 对象。

```json
{
  "version": 2,
  "artifacts": [
    {
      "id": "command-routes",
      "target": "aw.command-routes",
      "kind": "commandRoutes",
      "refreshKeys": ["exportMode"],
      "routes": {
        "subcommands": [{ "name": "export", "runner": "node", "entry": "export-fast.mjs" }],
        "fallback": { "runner": "node", "entry": "main.mjs" }
      }
    }
  ]
}
```

响应精确包含所请求的一条产物，`id`、`target`、`kind` 和 `refreshKeys` 必须匹配。返回的是本次完整路由表。省略 `fallback` 会撤销通用入口，空 `routes` 会撤销全部路由，使包进入 `empty`。路由只能选择 `sourceDir` 内已有文件。来源、归属、权限和原生工具由 AW 按 manifest 确定。非法响应、重复子命令、资源闭包错误、脚本失败或取消均停止发布，原有效包保留。动态命令 renderer 计入有作者脚本的安装预览路径。

## Skill 引用与宿主权限

在最终 Skill 的 Markdown 中，`{{aw.command}}` 展开为当前包的调用入口，包括代码块在内。仅当 `command.runtimeConfig.scope === "platform"` 时展开为 `aw command run <来源/插件/平台> --`（含 `generic`），无运行配置或 `scope === "common"` 时展开为 `aw command run <来源/插件> --`。本机安装时，引用要求同一插件有可运行命令且当前目标属于 `command.platforms`，包括支持共享命令与平台级快照的 `generic`。空路由导致引用该命令的 Skill 不可用，独立组件继续。面向无 AW 环境的独立离线导出 `aw dev skill export --platform <target>`（含 `generic` 与全部 7 个 Native 目标）中，`PlatformCapabilitiesV3.features['skill.managed-commands']` 为 `unsupported`，静态 Skill 遇到该占位符仍 fail-closed 返回 `commandReferenceInvalid`（动态 renderer 与 `fragments` 消费方按该能力信号降级为纯原生输出）。离线分发须提供独立可用的正文和资源。[Portable 合同](plugin-runtime.md)

`extensions.permissions[].allow/ask/deny` 可使用原有的字符串命令前缀或结构化 `{ "argsPrefix": ["export"] }`。结构化项要求 `aw.managed-commands.v3`、`kind: "host"` 插件有 `command` 且目标属于 `command.platforms`。带命令包的插件在 `generic` 上自动跳过继承的结构化权限，普通字符串权限仍参与能力检查。显式为 `generic` 配置托管权限会报错。每个 token 必须匹配 `[A-Za-z0-9_./:@%+=,-]+`。`argsPrefix` 必填。`[]` 明确匹配插件入口的所有直接调用，按实际需要缩小为命名路由或其参数前缀。

- AW 生成的结构化权限前缀是逐项 argv `["aw", "command", "run", "<调用选择器>", "--", ...argsPrefix]`。它匹配字面 `--` 紧随选择器的调用。带 `--no-fallback`、`--contract` 或 `--revision` 的调用使用不同前缀，审批由宿主自身策略决定。
- Codex 将前缀写入 `prefix_rule`，对应 `allow`、`prompt`、`forbidden`。Claude Code 将普通和托管命令的前缀以空格连接，在尾部加 ` *` 生成 `Bash(...)` 规则，覆盖零个或多个附加参数。Claude Code 匹配前可能移除 `timeout`、`time` 等已知包装，Review 会提示内部命令匹配的影响。AW 内部执行仍按实际 argv 路由。[Claude Code Bash 匹配](https://code.claude.com/docs/en/permissions#bash)
- Claude 的沙箱排除声明在 `extensions.permissions[].agentOverrides.claude.sandbox.excludedCommands`，每项为同样的结构化对象。插件同时声明 `aw.managed-commands.v3` 与 `aw.claude.sandbox-exclusions.v1`。排除规则生成同样的前缀和尾部 ` *`，位置在 Claude 沙箱设置中。沙箱排除和 Bash 审批各自生效。
- 宿主规则安装情况以本次回执为准。不能完整施加的动作报告 `invocationPolicyNotApplied`。实际会话证据见[宿主审批验证范围](#宿主审批验证范围)。

Skill 与命令权限使用同一冻结路由表。非空 `argsPrefix` 的首词须命中子命令或存在通用入口才可达。空前缀只要求有至少一个路由。部署操作会跳过不可达的 `allow` 和 Claude 沙箱排除，并在本次可触达的部署中按归属撤回对应的旧规则。仍可投影的 `ask` 和 `deny` 会保留，即使当前没有处理程序，以便其他部署恢复路由时限制继续生效。跳过动作与原因见 [CLI 诊断合同](cli.md#4-业务-payload-的边界)。

权限匹配调用文字。添加或撤去包级运行配置会改变调用前缀，Review 同时核对旧、新两种前缀。专用路由改为通用处理、新增子命令接走通用调用、入口或固定参数变化，都可能让已放行的调用执行不同代码。安装、同步、重建、命令包同步和配置应用的 Review 展示旧、新入口及可见权限影响，指出未检查的其他项目。OpenCode 的某个配置文件损坏时，Review 会标出该路径，并继续展示其他可读取层中的匹配规则。已审阅的候选或现场证据发生变化时以 `operationReviewStale` 停止相应发布。来源 ID 改绑后，旧包不可再按名称调用。安装新来源的同名插件时，残留的同文字宿主规则仍可能匹配，Review 会提示这一点。通过相应部署的同步或卸载更新其归属规则。

Codex Review 检查 User 和当前项目的规则文件，识别单行或多行的独立顶层字面 `prefix_rule`，包括参数备选项。Review 会标明无法读取或含无法判定表达式的文件。同一文件中的可判定规则仍会展示。Codex 0.171.0 的目录规则加载器跳过符号链接，Review 将链接列为未检查项。确认后的现场复核使用规则文件原始内容和符号链接的指向。

有路由变化时，Grok Review 检查 User 的 `config.toml`、`managed_config.toml` 和已授信当前项目的 `.grok/config.toml`。Review 按受影响的调用前缀查找可能匹配的 Bash 规则，并列出无法读取的配置文件。同一规则可能匹配多个受影响的调用前缀时，优先报告匹配的 `/grok` 前缀。

### 宿主审批验证范围

AW 优先投影能覆盖声明命令的宿主规则。已知宿主匹配还会放宽或收紧其他命令时，Review 会说明受影响的动作、原生规则及匹配差异，确认写入后回执保留同一提示。实际审批仍取决于客户端、会话使用的配置和运行模式。[CLI 回执](cli.md#4-业务-payload-的边界)

| 宿主 | AW 规则投影 | 已验证的审批范围 |
| --- | --- | --- |
| Codex、Claude Code | Codex 命令前缀，Claude Bash 规则及独立沙箱排除。 | 按客户端的实际配置和会话结果核对。 |
| OpenCode V2 | `shell` 规则按标准书写的命令前缀投影到 User 或 Project 的 `permissions` 数组。Windows 会折叠大小写并统一斜杠，Review 提示这些额外匹配。 | OpenCode v2.2.6，macOS 26.3.1 arm64，`opencode mini --standalone` 的 Build agent 交互新会话。22 个会话覆盖 User 和 Project 三动作、项目隔离、确认与拒绝询问，以及跨项目收紧与恢复。桌面端、热重载、Linux、Windows 和其他模式待验证。[会话和规则读回](../../scripts/qualification/evidence/native-opencode-command-permissions-2.2.6-darwin-arm64-review.json) |
| Antigravity | CLI Global 使用 `command(词前缀)`，在已知宿主需要整行匹配时追加有边界的原文规则。可识别包装的规则也会匹配内部命令的直接调用。其他范围按动作报告跳过。 | Antigravity CLI 1.5.14，macOS 26.3.1 arm64。已验证旧安装升级、保留手工规则、冲突处理、strict 模式下的投影、原生配置读回及撤回。交互会话停在登录页，三动作审批和正则或包装的实际匹配待验证。[升级、配置读回与撤回](../../scripts/qualification/evidence/native-antigravity-command-permissions-1.5.14-darwin-arm64-review.json) |
| Grok Build | 普通和托管命令按 `allow`、`ask`、`deny` 写入 User 或已授权 Project `config.toml` 的 `[permission].rules`。Review 显示实际 Bash pattern 和额外匹配范围。拼接后的文本会混合引号内和参数之间的空格。已知命令包装、词尾延长和通配符也可能匹配其他命令。 | Grok Build 1.0.77（构建 `50ca579fa996`），macOS 26.3.1 arm64，交互默认权限模式。58 个会话覆盖普通与托管命令、User 与已授信 Project 三动作、Claude 配置兼容与显式导入，以及按项目记住的批准。已记住的批准可满足后续 `ask`，显式 `deny` 仍会阻止执行。其他包装及内联脚本只有源码与定向回归证据。[58 个会话](../../scripts/qualification/evidence/native-grok-command-permissions-1.0.77-darwin-arm64-review.json) · [交互复验和状态修复](../../scripts/qualification/evidence/native-grok-command-permissions-1.0.77-darwin-arm64.json) · [规则手册](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/22-permissions-and-safety.md#rule-matching-reference) |
| Copilot CLI、Pi、`generic` | 当前没有通用命令权限投影。 | `generic` 无固定审批宿主。 |

OpenCode Project `allow` 的执行结果与空白基线相同。客户端 API 读回 AW 写入的规则，确认其排在默认允许之后。该版本按最后匹配的规则决定动作，规则命中由这两项证据推断。[原配置读回](../../scripts/qualification/evidence/native-opencode-command-permissions-2.2.6-darwin-arm64.json) · [OpenCode v2.2.6 匹配实现](https://github.com/anomalyco/opencode/blob/v2.2.6/packages/core/src/permission.ts#L84-L93)

OpenCode 匹配命令文本。标准书写使用未加引号的字面词，以单个 ASCII 空格分隔，例如 `aw command run official/demo -- export`。生成规则在前缀后加 ` *`，覆盖该写法的零个或多个附加参数。普通命令前缀中的 `?` 会匹配一个字符，包括空格。方括号、花括号和 `~` 可由 Shell 在规则匹配后展开。Review 会提示这些差异。引号、转义或不同空白写法的审批依 OpenCode 自身规则处理。OpenCode 自己保存的允许记录可满足后续 `ask`，生效的 `deny` 仍由宿主阻止。[OpenCode 匹配与审批](https://opencode.ai/docs/permissions/#approvals)

调整 OpenCode User 限制如果需要更新 AW 已知项目，Review 会逐个列出项目配置路径和待增删的规则，经确认后一起更新。规则路径、可表达的前缀范围和恢复见[平台权限投影](../maintainers/architecture/platforms.md#平台权限投影)。

## 运行配置快照

`command.runtimeConfig` 支持两种作用域：
- `scope: "common"`（`kind: "command"` 缺省且唯一允许；`kind: "host"` 可选）：AW 在不可变命令包 revision 中注入 `.aw/command-runtime-config.mjs` 与平台无关的 `.aw/runtime-config/common.json`，启动前通过受保护的 `AW_COMMAND_RUNTIME_CONFIG` 传入 `{ schemaVersion: 1, scope: "common", platform: null, packageId, revision }`。调用选择器固定为两段 `<来源/插件>`。
- `scope: "platform"`（`kind: "host"` 缺省）：AW 注入 `.aw/command-runtime-config.mjs` 与各平台的 `.aw/runtime-config/<platform>.json`，传入 `{ schemaVersion: 1, scope: "platform", platform, packageId, revision }`。调用选择器为三段 `<来源/插件/平台>`。

脚本在命令包根目录可以这样读取配置：

```js
import { readCommandRuntimeConfig } from './.aw/command-runtime-config.mjs';

const { values, scope, platform, installedIdentity, resourceRoot } =
  await readCommandRuntimeConfig({
    from: import.meta.url,
    keys: ['exportDirectory'],
  });
```

`from` 必须是同一 revision 内的普通文件。读取器按自身物理位置核对包 ID、revision、独立 owner、producer 记录（schema 3）和快照，拒绝符号链接。直接调用缺少 AW 上下文时报 `commandRuntimeConfigContextMissing`，手传 `platform`、未知选项或身份不匹配报 `commandRuntimeConfigInvalid`。所求键非空、唯一且在声明的允许列表内。读取器只返回所请求且有值的键，另附 `scope`（`'common' | 'platform'`）、`platform`（`common` 时为 `null`）、当前 revision 根和 `installedIdentity`（`sourceId`、`sourceIdentity`、`pluginId`、`pluginName`、`pluginVersion`、`sourceContentDigest`、`platform`）。

AW 只为声明了运行配置的包生成读取器与快照。调用时仅核验本次所需快照，其他平台的快照损坏不影响本次执行。读取使用已应用值。快照缺失时报 `commandRuntimeConfigMissing`，申请未授权的键时报 `commandRuntimeConfigKeyDenied`，调用文件、所有权、producer 记录缺失或快照损坏时报 `commandRuntimeConfigInvalid`。先核对调用选择器与请求键，必要时通过 `aw plugin sync` 或 `aw command package sync` 修复。Skill 目录内的已安装配置读取器及其能力见[插件运行时合同](plugin-runtime.md)。

## 包身份与发布

命令包固定在 `<AW_HOME>/commands/packages/<pkg-id>/`。pkg-id 为 `pkg_` 加规范序列化 `{schemaVersion: 2, sourceId, sourceIdentity, pluginName}` 的 UTF-8 SHA-256 完整小写 hex。规范序列化按 ECMAScript 默认字符串顺序递归排序对象键、保持数组顺序、用 `JSON.stringify` 序列化 primitive，然后无空白拼接。来源 identity 为 `sha256:` 加 64 位小写 hex。当前项目和宿主配置根均不参与命令包身份。

- `run` 和 `show` 读本机 `catalog-sources.json` 派生身份。文件缺失时按内置 `official` 来源处理，损坏时停止。两个入口均为离线读取，使用当前已核验包和 revision。
- 独立 `owner.json` 为 `{schemaVersion: 2, owner: "agent-workflows", kind: "plugin-command-package", producer: {sourceId, sourceIdentity, pluginName}}`。它证明目录归属，适用于恢复损坏包。
- `revisions/<uuid>/` 包含完整自足资源树、`.aw-command-producer.json` 和按需注入的 reader。producer 记录使用 `schemaVersion: 3`，含 `pluginKind`（`'host' | 'command'`）、`producer`、`pluginVersion`、`sourceContentDigest`、`routes`（含每条路由的 `contracts`）和 `runtimeConfigPlatforms`（`common` 或无配置时为 `[]`）。按声明保存 `nativeTools`、`dynamicRefreshKeys`、`routeConfigDigest`、逐键的 `routeConfigKeyDigests`、`runtimeConfigScope`、`runtimeConfigKeys`、`runtimeConfigCommonDigest`（`scope: "common"`）或 `runtimeConfigCommonDigests`（`scope: "platform"`）。来源内容摘要涵盖 manifest、命令源目录与 renderer 闭包。只更新配置快照时摘要保持相同。
- 完整准备和复核后，AW 在单一 `AW_HOME` 写锁内原子替换 `current.json`（`{schemaVersion: 2, revision: "<uuid>"}`）。一次读取固定在同一个 revision，路由、契约、入口和读取器来自同一版本。渲染或暂存失败时，旧版本继续可用。切换指针前记录紧邻的 `previousRevision`，清理 `revisions/` 目录时保留当前 `newRevision` 与最近 1 个旧版本 `previousRevision`（仅回收更早的历史 revision，连续发布第 3 代时回收第 1 代），降低单次配置切换中断在途外部子代理的风险；包完整性取证仍仅绑定 `current.json` 与当前活态 revision。仍被进程占用的更早旧目录可后续回收；执行整包移除或卸载时彻底删除全部 revision 目录（含保留旧版）与 `owner.json`。

## 包维护与配置应用

| 操作 | 共享命令包效果 |
| --- | --- |
| `aw plugin install` / `aw plugin sync` / `aw plugin sync --rebuild` | 对 `kind: "command"` 无需任何本机 `targets`，在无平台 User 节点发布命令包与 `common` 快照；对 `kind: "host"` 命中 `command.platforms` 时发布同一共享包及其原生工具闭包，并重新计算目标快照或 `common` 快照。`--target generic` 可单独使用，也可与 Native 目标同选。产物与已安装证据完全相同时保留当前 revision；同插件跨版本切换 `kind` 时拒绝原地转换（`pluginKindConflict`）。 |
| 卸载或清理 | 对 `kind: "command"`，`aw plugin remove --scope user`（或下架退役）与命令包保持 1-to-1 生命周期，按“先删内容、最后删 `owner.json`”可重试顺序回收整包（`--only outputs` 无需 `--target` 仅回收包；`--only requirements` 仅删 Intent 保留包供 `status` 呈现）；对 `kind: "host"` 伴生包，平台卸载或清理继续保留共享包，需删除整包时用 `aw command package remove`。 |
| `aw source sync` | 刷新 Active Catalog。已安装命令包继续使用当前 revision。 |
| 确认更新到不含 `command` 的宿主插件版本 | 在写锁内按 owner 撤销共享包，包括本次只选择 Portable 部署的更新。撤销后按名查询或执行会报 `commandNotFound`。需要清理损坏残留时，使用回执中的精确 `pkg-id`。 |
| 来源移除或改绑 | 原名称失去旧包定位。用 `aw command list` 查找孤立包的 `pkg-id`，据此精确移除。 |
| `aw command package sync <来源/插件>` | 通过本机 Active Catalog 单独同步命令包。支持 `--dry-run` 只读预检（与 `--yes` 互斥，零写入并返回 `dryRun: true`、`packageReview`、`nativeToolChanges` 与 `confirmation`）。对 `kind: "command"` 插件，不允许绕过缺失的 User Intent 凭空安装（引导改用 `aw plugin install` / `aw plugin sync`）；已有包时可用于修复同步。对 `kind: "host"` 伴生包沿用单包同步并提示权限影响。 |
| `aw command package remove <来源/插件 \| pkg-id>` | 按 owner 移除整包。对存在活跃 User Intent 或活跃依赖消费者的 `kind: "command"` 插件拒绝直接删除（报 `commandPackageManagedByPlugin` / `dependencyStillRequired`，引导 `aw plugin remove`）；对 `--only requirements` 遗留包、`host` 伴生包或孤立 `pkg-id` 放行精确移除。 |

保存配置只写 Config Store。命令读取上次应用的 snapshot 和路由。配置应用只刷新已安装且存在受影响输入的包，一次最多发布一个新 revision。配置存储分为 `common` 与 `platforms.<target>`（`kind: "command"` 仅允许 `common`）。`--context user` 检查 User 部署，`--context project` 可检查 User 与当前项目，其他项目保留未检查。

- `config apply --platform <target>` 可以刷新所选目标（包括 7 个 Native 目标与 `--platform generic`）已发布的平台快照与受影响 Skill（对 `kind: "command"` 的 `--platform` 请求继续报错，且不为从未同步过的平台凭空初始化快照）。对无依赖的静态路由命令包，仅变更 `runtimeConfig.keys` 且不影响 Skill、路由与权限证据时，直接仅刷新对应 `.aw/runtime-config/<target>.json`；共享动态路由和其他平台的已应用值保持原状。
- 没有 `--platform` 时，公共 `refreshKeys` 的变化触发一次动态重渲染，并在本次可见部署中刷新受影响的 Skill 和权限；`scope: "common"` 的运行配置键变化刷新 `common.json` 并发布新 `revision`；`scope: "platform"` 的公共键变化重算已发布且受影响的平台快照。
- 跨插件配置方案批量应用（`aw config profile apply`）同时修改同一命令包的多个平台配置层或公共配置时，将受影响平台集合与公共快照合并为单次准备、最多发布 1 个新 `revision`，未触及平台的既有已应用快照原样保留。
- 刷新前先核对当前 Active Catalog，按顺序处理 `sourceActiveUnavailable` 或 `pluginUnavailable`、原生工具闭包变更 `nativeToolSyncRequired`、版本或来源内容差异 `configApplyVersionMismatch`。核验失败时保留旧包和已保存配置。按诊断同步来源或先更新插件/共享包，再重试应用。[配置写入与回执](../maintainers/architecture/config-and-status.md)

## 命令管理与 JSON

```text
aw command list [--contract <id>] [--json]
aw command show <来源/插件> [--json]
aw command package sync <来源/插件> [--dry-run] [--yes] [--json]
aw command package remove <来源/插件 | pkg-id> [--force] [--yes] [--json]
```

管理命令使用 [CLI 统一结果 schema 2](cli.md#2-统一结果结构)。以下字段位于 `data`。写操作的确认见 `data.confirmation`，需要确认的非交互写入须显式传 `--yes`。进程退出码遵循 CLI 统一合同。

| 入口 | 公开数据 |
| --- | --- |
| `list` | `packages` 为当前配置来源的插件包，`orphanedPackages` 为来源缺失、损坏或失配的插件包。包摘要含 `selector`、`packageId`、`revision`、`pluginKind`、`availability`、`subcommands`、`hasFallback`、`contracts`、`runtimeConfigScope`、`requiresPlatformContext`。传入 `--contract <id>` 时，仅返回非孤立、`availability === "ready"` 且至少有一条路由声明 `<id>` 的包与匹配路由。 |
| `show` | `commands[0]` 为已查询插件包详情，含 `owner: { kind: "plugin", producer }`、`selector`、`packageId`、`revision`、`pluginKind`、`availability`、`resourceRoot`、`pluginVersion`、`sourceContentDigest`、`routes`（含路由级 `contracts`）、`subcommands`、`hasFallback`、`contracts`、`runtimeConfigScope`、`runtimeConfigPlatforms`、`requiresPlatformContext` 与 `nativeTools`。无法安全解析的资源或启动信息可为 `null`。 |
| 包写操作 | `changes` 列出变动项的 `kind`、`id`、`action`。变动后可查看的记录随 `packages` 返回。包同步可返回 `packageReview` 与 `nativeToolChanges`。 |

可查询但不可用的记录同时附 `errors`、`blockerCodes` 和 `recoveryActions`，并在顶层 `diagnostics` 中报告问题。包的 `ready` 表示有可用路由，`empty` 表示有效空路由表，`unavailable` 表示不可用。找不到选择器时返回 `commandNotFound`。无法核验归属的包通过诊断报告，保留其内容。`run` 采用子程序透传协议。

插件生命周期的 `data.commandResults` 和配置应用的 `data.apply.commandResults` 记录共享包结果。每项含 `producer`、`packageId`、`selector`、`action`（`created`、`updated`、`unchanged`、`removed`）、`availability`（`ready`、`empty`、`unavailable`、`removed`）、`subcommands`、`hasFallback`、`state`（`completed`、`partial`、`failed`）、`blockerCodes` 和具体 `errors`。平台自己的权限结果保留在对应部署的回执。没有命令结果时省略该字段。通过顶层 `diagnostics` 和 `nextActions` 定位未完成事项。

## 运行环境与退出状态

Node runner 使用当前 `process.execPath` 启动已核验入口。executable runner 直接启动文件。POSIX 检查执行位，Windows 需要可直接启动的原生 `.exe`。两个 runner 都按数组传入固定参数及路由后的业务参数，使用 `shell: false`。

1. AW 快照宿主环境，从传给子进程的继承值中清除 `AW_PLUGIN_*`、`AW_COMMAND_*` 与 `AW_NATIVE_*`。现有 worker 的 `AW_SUBAGENT_*` 通信变量按原值继承。
2. `envFrom` 从原宿主快照取值，来源缺失报 `commandEnvironmentSourceMissing`，空值保留。显式 `env` 和 `envFrom` 覆盖普通宿主环境变量。两者的目标键必须互异，Windows 按不区分大小写处理。禁止把 `AW_PLUGIN_*`、`AW_SUBAGENT_*`、`AW_COMMAND_*`、`AW_NATIVE_*`、`AW_AGENT_SKILL_EVAL_PROCESS_MARKER`、`AW_HOME`、`AW_CODEX_HOME` 或 `AW_CLAUDE_HOME` 用作目标或来源，禁止名称统一按 ASCII 不区分大小写校验。
3. AW 注入已解析的 `AW_HOME`、当前 `AW_COMMAND_HOST` 和按需解析的 `AW_NATIVE_TOOL_CONTEXT`。必需的原生依赖在实际业务入口启动前解析。参见[原生工具合同](native-tools.md)。

`AW_COMMAND_HOST` 是 schema 1 JSON，含绝对路径 `nodeExecutable`（当前 Node）、`cliEntry`（当前 AW JS CLI）和 `awHome`（本次 AW_HOME）。嵌套 AW 调用经核验后以该 Node 和 CLI 入口启动，避免 PATH、npm shim 和环境切换选到另一份 AW。主机描述用于启动上下文，授权仍来自宿主和调用方的实际核验。`agent-subagent` 还核对绝对路径、常规可读文件和受保护 AW_HOME，缺失报 `managedCommandHostMissing`，不合法报 `managedCommandHostInvalid`。[插件外部执行器配置](../../plugins/agent-subagent/docs/configuration.md)

stdin、stdout、stderr 与正常数值退出码直接透传。POSIX 转发 SIGINT、SIGTERM、SIGHUP 至直接子进程，子进程因信号退出时转发器使用同一信号，无法自发同信号时用 `128 + signalNumber`。Windows 尽力转发 INT 和 TERM，转发器分别返回 130 和 143。停止整个进程树或远端会话由工具自己的协议负责。

AW 执行错误在 stderr 以 `aw: <stableCode>: <safeMessage>` 报告。启动失败为退出码 1，语法、契约、revision 与路由错误为退出码 2。stderr 诊断可区分同数值的子程序退出。诊断不回显环境引用的解析值或完整环境。

| 错误码 | 恢复 |
| --- | --- |
| `commandNotFound` / `commandRouteNotFound` | 用 `list` 和 `show` 核对来源、命令包、子命令名称与通用入口。按包或平台同步。 |
| `commandContractMismatch` / `commandRevisionMismatch` | 所选路由未声明请求契约，或包已更新至新 `revision`。重新通过 `list --contract` / `show` 核对契约与当前 revision 再发起新调用。 |
| `commandPlatformRequired` / `commandPlatformUnexpected` | `scope: "platform"` 使用三段 `<来源/插件/平台>`；`scope: "common"` 或无运行配置使用两段 `<来源/插件>`。 |
| `commandPackageManagedByPlugin` | 独立命令插件（`kind: "command"`）由活跃 User Intent 管理，使用 `aw plugin remove <来源/插件> --scope user` 卸载。 |
| `commandUnavailable` | 运行前无法核验已安装包的 revision 或 producer。用 `aw command show` 查看诊断，再同步命令包。 |
| `commandDefinitionInvalid` / `commandBindingInvalid` | 核对已安装包记录，使用 `aw plugin sync` 或 `aw command package sync` 恢复。 |
| `commandIdentityConflict` / `commandOwnerMismatch` | 核对归属和身份，保留无法核验的资源。 |
| `commandResourceInvalid` / `commandRunnerUnsupported` | 修复缺失、不安全或无法直接启动的入口后更新包。 |
| `commandEnvironmentInvalid` / `commandEnvironmentSourceMissing` | 修复环境声明或提供缺失的宿主变量。 |
| `commandSpawnFailed` | 查看安全错误并解决宿主启动条件。 |
| `commandReferenceInvalid` / `managedCommandPortableUnsupported` | 检查 Skill、命令路由与目标，或提供独立 Portable 内容。 |
