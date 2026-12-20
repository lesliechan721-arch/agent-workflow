# 适配器配置与接入

[适配器文档索引](README.md)

## 职责与源码入口

`subagent.mjs` 固定安装配置和输入，启动一个长期 worker；worker 持续管理一个 Adapter v8 适配器、默认开启的私有子侧通信桥（传 `--no-interactive` 或执行器配置 `communication: false` 时关闭）、分文件状态（`binding.json` / `draft.md` / `answer.md` / `final.json` / `snapshot.json`）、停止及收尾。adapter 拥有后端会话并在通信启用时将 worker 提供的通信入口挂载给子代理。一个执行连接不自动重连或重放。已结束的 run 可通过 `run --resume <handle>` 显式续跑原 session 并保留历次执行目录；同一用户可跨父会话凭原句柄串行操作，续跑始终绑定原执行配置。

| 入口 | 责任 |
| --- | --- |
| `commands/scripts/subagent.mjs` | `run`/`wait`/`read`/`stop`/`list`/`send`/`inspect` 参数解析、stdin 读取（`--prompt -`/`--text -`）、按子命令最小权限读取安装快照（新建 `run` 读 `RUNTIME_KEYS`，`inspect` 读 `INSPECT_RUNTIME_KEYS`，其余读 `subagentRetentionHours`）、文本/`--json` 输出和退出码。 |
| `commands/scripts/runtime/commands.mjs` / `output.mjs` | 7 动词执行编排、遇阻 `awaitingParent` 自动唤醒、文件优先与 6 KiB 默认内联交付（含导出保内联）、极简文本回执与完整 `--meta`/`--diagnostics`/`--json` 投影、UTF-8 安全分页、非破坏性事件游标及只读后端回拉调度。 |
| `commands/scripts/worker.mjs` | 本次持续执行、发布 `snapshot.json`（含 `awaitingParent`/`lastDeliveredSeq`）、整块脱敏写 `draft.md`/`answer.md`、`--output-file` 镜像落盘及解耦收尾；宿主须允许 `run` 返回后存活。 |
| `commands/scripts/runtime/plan.mjs` / `commands/scripts/runtime/runner.mjs` | 精确选择 executor、入口、输入、续跑/回拉配置和环境。 |
| `commands/scripts/runtime/managed-host.mjs` | 核验受保护 AW 主机，查询已安装 `plugin` 适配器命令绑定。 |
| `commands/scripts/runtime/protocol.mjs` | 严格 v8 JSONL（含 `binding`/`draft`/`answer`/`recover`/`recovery`）、大小及状态合同。 |
| `commands/scripts/runtime/adapter-channel.mjs` | worker 拥有的子侧发送、显式收件（含 `awaitingParent` 状态发布）与自动输入共用调度（通信开启时创建）。 |
| `commands/scripts/message.mjs` / `commands/scripts/message-mcp.mjs` | 通用命令行通信脚本（供非 MCP 第三方 `plugin` 适配器使用）与私有 MCP 工具包装，不拥有另一份队列。 |
| `commands/scripts/runtime/processes.mjs` / `commands/scripts/runtime/platform.mjs` | 本机安全启动、私有资源、进程归属和停止；Windows 使用同产物的 `commands/scripts/runtime/windows-native.mjs` 和当前架构的 `aw-windows-job.exe` 持有本次 Job。 |
| `commands/scripts/runtime/contracts.mjs` / `commands/scripts/runtime/files.mjs` | 限值、最小权限运行时键表、路径、原子文件、UTF-8 安全切片及安全诊断。 |
| `commands/scripts/introspection/*.mjs` | 外部执行器模型目录自省（`model-policy.mjs` / `effort-policy.mjs` / `models.mjs` / `inspect.mjs` / `builtin.mjs` / `native-probes.mjs`），含全局 `modelProfiles` 叠加、统一强度上下限钳位、三态 `routingScope`、旧代折叠至 `legacy_models`（`--include-legacy` 展开）、文本头部公共 `efforts`/`tier_efforts` 折叠、4 档预算预计算与宿主原生配置期探针（含 Antigravity 原生变体家族聚合）。 |
| `scripts/config-suggestions.mjs` | Config Suggestions v2（`executor-model-profile` `targets: ["model", "minEffort", "maxEffort"]` / `executor-models` / 标量 `executor-effort` / 集合 `executor-efforts` `kind: "set"`）、嵌套草稿清洗（跳过 `native.models` 未填完草稿行）、4 档 `hint`（`fast`/`standard`/`strong`/`frontier`）、Antigravity 宿主原生家族自适应首子项与配置期 Claude 逻辑别名 `builtin` 兜底。 |
| `scripts/render-fragments.mjs` / `scripts/lib/candidate-pool-render.mjs` | 运行时跨插件片段渲染器（`fragmentProviders["candidate-pool"]`，`providerConfigKeys: []`，基于 `params.targetTier` 与可选 `params.fallbackPoolKey`）与共享候选池表格/短句渲染库（`effort` 区间符号与渲染期倒置校验）。 |
| 内建 `adapters/*-v8.mjs` | Codex（`codex-v8.mjs`）、Claude Code（`claude-code-v8.mjs`）、Pi（`pi-v8.mjs` 及 `pi-arguments.mjs`/`pi-communication-extension.mjs`）、ACP（`acp-v8.mjs` 及 `acp-presets.mjs`/`acp-protocol.mjs`/`acp-session.mjs`/`acp-transport.mjs`）后端映射；真实支持范围分别验证。 |

`agent-subagent` 保留调用方角色和任务约束。调用方先选定 `executor`/`model`/`reasoningEffort`，运行层只消费传入值；外部委派始终自动前置注入命令包内的中性默认底线，按序重复传入 `--instructions-file <path>`（最多 16 个）时由父侧逐文件读取一次并以纯 `\n\n` 附加在默认底线之后。

## 配置、呈现与生效

配置声明由 [plugin manifest](https://github.com/lesliechan721-arch/agent-workflow/blob/main/plugins/agent-subagent/.agents-plugin/plugin.json) 拥有：

- **路由与预算**：`routingMode` 默认为 `auto`。`native-only` 将配置候选限定为原生，只有任务允许且用户当轮明确点名时才可使用外部执行器。`budgetProfile` 可选 `economy`、`balanced`（默认）或 `quality`，同时驱动运行时 `inspect` 预计算 `tier_efforts` 与原生档位预算锚点。
- **全局模型画像（`modelProfiles`）**：顶层数组（默认 `[]`，`common` 共享，平台层按顶层键整体覆盖，`uniqueBy: "id"`，最多 64 项），每项复用 `modelProfile`：`{ id, tiers?, minEffort?, maxEffort?, strengths?, avoid? }`（支持精确 ID 与大小写不敏感 `*` 通配，按具体度独立叠加字段）。`render-artifacts.mjs` 在 `spawn-subagent` 的 `references/executor-selection.md` 内单点渲染按具体度降序预排的摘要表（精确条目预合并宽通配，空则省略，不常驻 `SKILL.md` 也不向 4 个下游 Skill 复制）；标准梯度倒置（`minEffort > maxEffort`）在渲染期显式抛错拒绝物化，自省期容错告警 `introspectionEffortRangeInvalid`。
- **统一默认候选池（`defaultPool`）**：可选对象 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..32] }`。每条候选支持 `{ executor?, model?, minEffort?, maxEffort?, useWhen? }`，`executor` 省略时按 `native` 解释；`minEffort`/`maxEffort` 按侧覆写 `modelProfiles` 同侧限制（上下限相同即锁定单一强度，单侧交叉时自动收拢被继承对侧）；`useWhen` 仅用于跨执行器/场景分流或故障兜底（先按 `useWhen` 硬过滤，再对锁定模型且有画像 `tiers` 的条目按档过滤；无命中时 `prefer` 落自动、`strict` 借池内最近可用档并披露，仅全被 `useWhen` 排除或全不可用时停报缺口）。要给原生候选指定模型或上下限，请写入具体平台层；外部候选可在公共层锁定模型与上下限。
- **平台级原生渠道规则（`native`）**：顶层 `platformOnly: true` 对象 `{ modelsPolicy?: "merge" | "override", models?: ModelChannelRule[] }`，条目复用 `modelChannelRule`（仅渠道级属性：`id`、`routingScope` 三态 `auto`/`explicit-only`/`disabled`、`reason`、`efforts`、`defaultEffort`、`default`；Antigravity 平台默认预置 `claude-*` 为 `explicit-only`、`gemini-pro-orchestrator*` 为 `disabled`）。用于声明原生模型红线、白名单与离线能力事实并参与配置期补全（运行时不通过 `inspect` 探测宿主）。
- **跨插件配置引用与片段提供方**：本插件导出 `agentExecutor`、`agentModel`、`agentTiers`、`agentEffort`、`candidateEntry`、`poolScope`、`poolScopeStrict` 及 `poolSummary`/`candidateSummary` 供下游消费方经跨插件 `$ref` 复用；同时声明 `fragmentProviders["candidate-pool"]`（`providerConfigKeys: []`）与 `scripts.fragments.render`（使用显式 `params.targetTier`，并支持可选 `params.fallbackPoolKey`：仅主池未配置时回退至 `fallbackPoolKey`，主池已显式配置则即便离线剥离外部项为空也仅回落基座策略而不反向回漏 `fallbackPoolKey`，倒置上下限报错指向实际生效的池键），由 AW 在物化下游 Skill 时按 `platformCapabilities.features["skill.managed-commands"]` 实时替换双花括号包裹的 `aw.fragment:<slot>` 占位符（本机全部 8 平台含 `generic` 完整保留外部执行器；离线导出时自动剥离外部执行器并将受损的 `strict` 池降级为 `prefer`；片段始终先按原数组序号校验倒置上下限）。
- **跨平台共享外部执行器注册表**：`subagentCommands` 与 `subagentRetentionHours` 保持非 `platformOnly`，支持在 `common` 共享配置并按平台覆盖。`subagentCommands` 每项具有 `key`、`adapter`；`key` 大小写敏感、唯一，`native` 为保留值。配置中的 `executor` 精确引用 `key`；`routingScope` 默认为 `auto`，设为 `explicit-only` 可将该项排除在自动发现范围之外；运行入口必须显式传入 `executor`；`key` 只在 `agent-subagent` 自身的安装配置中查找，其他插件（如 `agent-explore`、`agent-advisor`、`agent-orchestrate`、`dev-workflow`）经跨插件 `valueRef` 引用该注册表但不扩大来源。

| adapter | 用户配置入口 |
| --- | --- |
| `codex` | `permissionMode`、`codexProfile`、`codexServiceTier`、`codexCliSource`、`codexBypassHookTrust`，以及 `args`、`env`、`envFrom`。 |
| `claude-code` | `permissionMode`、`args`、`env`、`envFrom`。 |
| `pi` | 不暴露 `permissionMode`；使用公共字段（`communication`、`resume`、`args`、`env`、`envFrom` 等），工具筛选与项目信任经 `args` 透传。 |
| `acp` | 必填 `acpPreset`（`agy`/`opencode`/`copilot`/`grok`/`gemini`/`kimi`/`qwen`/`kiro`/`custom`），可选 `acpCommand`（`custom` 必填）、`acpInspectMode`（`probe`/`static`）、`acpMode`（仅 `permissionMode: "default"` 可用）、`permissionMode`、`args`、`env`、`envFrom`。 |
| `plugin` | `plugin`、`subcommand`，以及可选的 `permissionMode`、`options`、`args`、`env`、`envFrom`。 |

执行器接收绝对工作区。切换 `adapter` 只修改草稿，不适用字段的移除须在保存前可见，取消保留原配置。`args` 为后端参数数组，`env` 保存普通字符串，`envFrom` 引用宿主变量。

所有分支均可设置独立的布尔 `communication` 和 `resume`，两者缺省均为 `true`。单次 `run`（含 `run --resume`）的有效通信开关为 `!request.noInteractive && executor.communication !== false`：默认开启双向通信桥；执行器配置 `communication: false` 或单次传入 `--no-interactive` 时静默以 `communication: false` 启动（免建桥、不注入通讯工具与说明，不报错）。若后端因权限策略或平台能力限制无法建桥（如 Claude 显式 `deny`/`ask` 拦截或 ACP 后端不支持/拒绝 stdio MCP），协商期优雅降级为 `communication: { status: "unsupported" }` 并附诊断，任务保持原 `permissionMode` 继续完成。`resume` 请求会话续跑能力，实际由适配器确认；关闭通信但启用续跑合法。非交互执行仍检查环境并应用权限模式，保留完整 7 动词和分文件持久化；用户已有 MCP、插件和工具继续由后端管理。

Codex 的 `codexCliSource` 为 `auto`/`cli`/`app`，缺省 `auto`；`codexBypassHookTrust` 为布尔值，缺省 `false`。后者使本次线程已启用但未信任或内容已修改的普通 hook 可执行，范围包括所选 profile 之外的适用 hooks；仍保留禁用状态与管理策略，不授予审批或沙箱绕过权限。可选 `codexServiceTier` 缺省留空不传，预设 `fast`/`ultrafast`/`flex`/`default` 并允许合法自定义字符串（1–128 字符，无空白及控制字符），显式设置时覆盖 `codexProfile` 中的 `service_tier` 并拒绝与 `args` 中的 `-c`/`--config service_tier` 并存。上述 Codex 专属字段在其它 adapter 上均拒绝，错误类型或非法值同样拒绝；它们与 `codexProfile`、`communication` 独立组合，固定读取本产物已安装配置。

```json
{
  "subagentRetentionHours": 72,
  "defaultPool": {
    "scope": "prefer",
    "candidates": [
      { "executor": "codex-local", "useWhen": "后端复杂算法与并发" },
      { "executor": "claude-local", "useWhen": "前端视觉、长文档与审辩" },
      { "executor": "native", "useWhen": "常规单席任务（默认优先）" }
    ]
  },
  "subagentCommands": [
    { "key": "codex-local", "adapter": "codex", "codexProfile": "advanced", "codexServiceTier": "fast", "codexCliSource": "auto", "codexBypassHookTrust": false, "communication": true, "resume": true },
    { "key": "claude-local", "adapter": "claude-code" },
    { "key": "pi-local", "adapter": "pi", "args": ["--tools", "read,grep,find,ls"] },
    { "key": "agy-acp", "adapter": "acp", "acpPreset": "agy", "permissionMode": "auto" },
    { "key": "grok-acp", "adapter": "acp", "acpPreset": "grok", "acpInspectMode": "static" },
    {
      "key": "custom-plugin",
      "adapter": "plugin",
      "plugin": "local/my-adapter",
      "subcommand": "execute",
      "options": { "profile": "readonly" }
    }
  ]
}
```

上例展示 `common` 层生效字段值（`native` 在目标平台层独立配置；模型档位、强度上下限与专长可在 `common` 层 `modelProfiles` 集中维护）。候选可以省略 `model`、`minEffort` 或 `maxEffort`。调用方按需定向自省，选好参数再传给命令；命令只接收显式的运行参数，并在 `run` 前强制校验未解析的 `*` 通配模式（`modelPatternNotResolved`，退出 2）、命中 `disabled` 规则（`modelDisabled`，退出 1，含 `override` 模式下保留的通配禁用规则）及权威静态强度冲突（`reasoningEffortUnsupported`，退出 2：对 `efforts: []`、`modelsPolicy: "override"` 或 `acpInspectMode: "static"` 下的非空 `efforts` 生效）。

Config Definition v5 的有限对象分支（含二层嵌套对象数组 `variants` / `suggestions` / `platformOnly` v3 / `type: "set"` 集合及其建议补全）、跨插件 `definitions`/`presentation.summaries` `$ref`、运行时跨插件片段 `fragmentProviders`/`fragments`、`presentation.fieldViews.<key>.propertyViews`、`format: "list"`/`"count"`、标量 `const`、`clearsOnChange` 与叶级数组/KV 由 Core 统一实现，CLI、生效值与物化共用。正式字段合同见 [Plugin Manifest 与配置声明合同](https://github.com/lesliechan721-arch/agent-workflow/blob/main/docs/reference/manifest-and-config.md) 与 [Plugin Runtime 合同](https://github.com/lesliechan721-arch/agent-workflow/blob/main/docs/reference/plugin-runtime.md)。

当前平台没有外部执行器、没有 `modelProfiles`、没有有效自定义 `defaultPool`、且 `native` 仅为空或纯 `explicit-only`/`disabled` 红线时，渲染器把委派步骤直接写入 `SKILL.md`（并在正文中内联原生模型红线）。存在外部执行器、非空 `modelProfiles`、有效自定义 `defaultPool`、`native.modelsPolicy: "override"` 或带 `auto`/能力事实的 `native.models` 时，按需读取 `references/executor-selection.md`。

全部 8 个本机目标（7 个 Native 平台与本机 `generic`）共用同一个 `<来源>/agent-subagent` 命令包。AW 在包内注入 `.aw/command-runtime-config.mjs` 和 `.aw/runtime-config/<platform>.json`（含 `generic.json`，`runtimeConfig.keys` 为 `subagentCommands`、`subagentRetentionHours`、`budgetProfile`、`modelProfiles`）。运行时使用 `aw command run <来源>/agent-subagent/<平台> -- <子命令>`，按子命令最小权限读取选定平台的已应用快照（新建 `run` 读 `subagentCommands`/`subagentRetentionHours`，`inspect` 读 `subagentCommands`/`budgetProfile`/`modelProfiles`，其余操作仅读 `subagentRetentionHours`）。只保存配置时仍使用已应用快照。同一 `AW_HOME` 下的各安装（含共用 `generic` 目录的第三方客户端）可共享相同平台快照。缺失或损坏可通过 `aw plugin sync` 或 `aw command package sync <来源>/agent-subagent` 恢复，绝不静默回退读取 `common` 或其他平台快照。

命令包仅暴露 7 个公开子命令（`run`/`wait`/`read`/`stop`/`list`/`send`/`inspect`）。宿主权限声明在 `extensions.permissions` 中拆分为两个独立命名组（适用于支持托管命令权限的 Native 宿主，`generic` 自动跳过继承且不允许 `agentOverrides.generic` 声明托管命令权限）：
- `subagent-read`（只读组）：`inspect`、`list`、`wait`、`read`
- `subagent-control`（有副作用组）：`run`、`send`、`stop`

本插件为共享包声明 Windows 下必需的 Job 工具。AW 在命令启动前校验当前 Node 架构的工具，后台 worker、adapter 和扫描器继承准备好的上下文。缓存有效时可离线运行。工具取得失败时，命令在业务副作用前停止，可通过 AW 的离线导入或显式预取恢复。仅 `codex` 产出 `agents/openai.yaml`；面向无 AW 环境的独立离线导出（`aw dev skill export`，覆盖全部 8 平台）由 `skill.managed-commands` 能力信号驱动，自动降级为纯原生 Skill（忽略 `subagentCommands`、零 `{{aw.command}}`、保留 `modelProfiles` 与 `native` 静态规则）。更新、重装或删除命令包前，先结束活跃任务。

## 资料保留与恢复配置

`subagentRetentionHours` 是独立配置，单位小时，默认 72；允许 `0` 至 `floor(Number.MAX_SAFE_INTEGER / 3,600,000)` 的整数，`0` 表示永不过期且不扫描，负数、非整数和非法数值拒绝。命令开始读取一次最新物化生效值，前台过期判断和后台扫描共用；仅保存未 apply 不改变生效值。它是资料管理设置，不冻结在 run 的执行配置中。

run 资料放在用户 home 下的 `~/.aw-subagent`。`run --resume` 切换当前指针到新执行目录并**保留历次历史执行目录**，每轮执行各自按其 `terminalAt + TTL` 独立过期，到期前可用 `read --run <handle> --execution <execId>` 回看；入口元数据另用严格超过 `max(2 × TTL, 24 小时)` 的 mtime 间隔。扫描是静默的独立子进程，同 run 分轮清理，不影响调度。完整目录、续跑提交与清理边界见 [用户目录、恢复与过期](runtime.md#1-用户目录恢复与过期)。

首次 `run` 保存 `executor`、`adapter`、来源、插件版本、内容摘要、平台及本次执行配置，包括 `workspace`、显式 `model`/`effort`、`args`、权限、Codex/ACP 设置、执行器级通信允许开关与恢复开关、`env`/`envFrom` 和执行期限。`run --resume` 复用上述冻结配置（`--deadline-ms` 省略时沿用原值）和原后端 session，默认按执行器配置开启通信（单次关闭传 `--no-interactive`）；`--output-file` 不继承上轮设置，需要时须本次重新传入。配置快照切换后，只要来源和代码一致，续跑会重新绑定当前包中的 worker、内建 adapter 和通信入口；版本或内容摘要变化时返回 `resumeExecutionChanged`。续跑时重新解析 `envFrom` 引用的宿主值，并按本次或原 `deadlineMs` 计算时限。

## 插件执行器绑定

`plugin` 填已安装的两段选择器 `<来源>/<插件>`。`subcommand` 必须是命名子命令，路由须声明 `aw.subagent-adapter.v8`，且命令包无需平台运行配置。写自己的执行器时，可通过本地 Catalog 提供独立的 `kind: "command"` 插件。

配置界面可选预设，一次填入 `plugin`、`subcommand`、`key` 和 `description`。预设只查询已安装命令的元数据。也可逐项填写，切换 `plugin` 会清空原 `subcommand`。模型建议使用当前草稿绑定运行短时自省，`modelsPolicy: "override"` 会跳过探针。

`options` 是可选的非敏感字符串字典，最多 32 项，键匹配 `^[A-Za-z][A-Za-z0-9_.-]{0,63}$`，值最多 4096 个 Unicode 字符且无 NUL。插件收到 `options` 后按自身合同解释。密钥、令牌与其他凭据使用 `envFrom` 引用宿主变量。

启动通过核验过的 `AW_COMMAND_HOST` 和固定 `AW_HOME` 查询 `aw command show <来源>/<插件> --json`。Guide 冻结命令归属、路由、启动定义和 revision，再以 `aw command run <来源>/<插件> --no-fallback --contract aw.subagent-adapter.v8 --revision <revision> -- <子命令>` 拉起。目标失效时报错，重装插件或更新绑定。续跑与只读回拉均要求已冻结的执行信息与查询结果一致，拉起时仍指定原 revision。变更会返回 `resumeExecutionChanged`（回拉时为 `recoveryFailed`）。

入口的固定参数进入 adapter argv。执行器的 `args` 进入 Adapter v8 帧。运行器先应用执行器的 `env` 和 `envFrom`，命令路由的环境设置随后覆盖。若路由声明 `cwd: resource`，帧中的 `workspace` 仍指向任务工作区。[托管命令合同](https://github.com/lesliechan721-arch/agent-workflow/blob/main/docs/reference/managed-commands.md)

## 执行器权限模式

外部执行器（`codex`、`claude-code`、`acp`、`plugin`）的 `permissionMode` 可选 `default` / `auto` / `full-access`，缺省 `default`。执行时读取已安装配置。`pi` 不暴露 `permissionMode`（配置时返回 `executorInvalid`），工具筛选与项目信任经 `args` 透传，详见 [Pi](pi.md)。插件适配器按自身合同应用或拒绝请求的模式。原生执行使用宿主权限。

| 模式 | Codex app-server | Claude Code | ACP（内建） |
| --- | --- | --- | --- |
| `default` | 保留全局权限配置 | 保留原权限模式 | 仅放行本次私有通信 MCP 工具，其余审批拒绝；可选 `acpMode` |
| `auto` | 首次 `thread/start.config` 设置 `approval_policy=on-request`、`approvals_reviewer=auto_review`，保留有效沙箱和网络限制 | `--permission-mode auto` | 校验后端实报 `"auto"` 模式并切换生效（如 `agy acp`），不支持时报 `permissionModeUnavailable` |
| `full-access` | 首次 `thread/start.config` 设置 `approval_policy=never`、`sandbox_mode=danger-full-access`，等价 `--dangerously-bypass-approvals-and-sandbox` | `--dangerously-skip-permissions` | 权限回调按 `full-access` 放行；`agy` 预设另传 `--dangerously-skip-permissions` |

`default` 保留用户 `args`、`profile` 及后端正常加载的用户、项目和管理配置；用户显式 `full-access` 不会被撤销。这是保留用户选择，不是 AW 默认提权。`auto`/`full-access` 高于 Codex profile 同类默认值，其它字段保留；后续轮次沿用同一线程配置，不写用户 Codex config。Codex `--full-auto` 的 `on-request + workspace-write` 不等于 `auto_review`；Claude `--allow-dangerously-skip-permissions` 只允许以后切换，不能证明启动时已进入完整权限。

通信专用许可独立于全局模式：Codex、Claude Code 与 ACP 使用每次执行的私有 stdio MCP server；Pi 使用零依赖私有扩展直调 `adapter-channel`（`transport: "tool"`）。非完整权限时，Codex 为本次两个私有 MCP 工具注入 `approval_mode=approve` 与 `tool_timeout_sec=1860`；Claude 合并精确工具 `--allowedTools`（若显式 `deny`/`ask` 拦截则降级 `communication=unsupported` 并附诊断，保持原 `permissionMode`）；Pi 在普通 `--tools`/`-t` 白名单模式下自动合并本次两个私有工具（命中 `--no-tools`/`-nt`、匹配私有工具的 `--exclude-tools`/`-xt` 或增量 `-<tool>` 时同样降级 `communication=unsupported` 并附 `communicationToolDenied` 诊断）；ACP 仅对已核验为本次私有通信工具的 `session/request_permission` 回调返回 `allow_once`（后端不支持或拒绝 stdio MCP 时同样降级 `communication=unsupported`）。`communication=false` 跳过私有桥与专属许可。各后端的识别来源、降级与真实验收见 [Codex](codex.md)、[Claude Code](claude-code.md)、[Pi](pi.md) 和 [ACP](acp.md)。

非 `default` 时，`args` 中重复控制本模式的显式参数在后端启动或授权准备前返回 `adapterArgumentConflict`，即使值相同也拒绝。Codex 包括审批策略、reviewer、`full-auto`、完整 bypass；`full-access` 另包括沙箱模式及别名，`auto` 可保留显式沙箱限制。短选项、`--name=value`、分离值及 `-c` 同类叶子都检查。Claude 包括 `--permission-mode` 和主动跳过审批入口；ACP 包括在 `permissionMode !== "default"` 时同时配置 `acpMode`，以及 `agy` 预设下重复传入 `--dangerously-skip-permissions` 或 `grok` 预设下传入 `--leader`。原 `model`/`effort` 冲突规则不变。

权限模式、`communication` 和 `codexBypassHookTrust` 独立。关闭通讯仍应用权限模式；`full-access` 不启用 hook bypass，`auto` 不改变 hook 信任或禁用记录。Claude/ACP 不额外关闭用户终端沙箱。完整权限不取得 OS 管理员权限；后端仍执行不可覆盖的管理限制、显式 Ask/Deny 和关键路径保护，拒绝时报告实际失败。

参数可解析不证明模式生效。用已知版本合同及有界、无模型的公开信息检查可提前取得的限制；明确不可用返回 `permissionModeUnavailable`，不改用其它模式。仅在启动后出现 `auto` 不可用或回退信号时立即停止，保存真实提交/停止证据，不重发；已提交输入不能写 `generationStarted=false`。不为账户或模型资格增加每次模型探针。

## 任务和指令

CLI `run` 必须二选一提供 `--executor KEY`（新建）或 `--resume HANDLE`（续跑），且必须二选一提供 `--prompt TEXT`（支持 `--prompt -` 从 stdin 读取 UTF-8）或 `--prompt-file PATH`。父侧 `send` 同理二选一使用 `--text TEXT`（支持 `--text -` 从 stdin 读取）或 `--text-file PATH`；子侧通信脚本 `message.mjs` 仍仅接受 `--text TEXT` 或 `--text-file PATH`、拒绝 `-` 与 stdin。文件参数值 `-`、缺参、互斥参数、重复单值参数、未知或跨命令参数均在创建/提交前返回参数错误（父侧 `argumentsInvalid`，子侧 `invalidArguments`，退出 2）。名为 `-` 的文件使用 `./-` 或绝对路径。

相对输入/输出路径按 caller cwd 解析，不相对 `--workspace` 或 producer root。输入只读取一次，必须为普通文件且最后一段不是 symlink，按严格 UTF-8 校验，不去 BOM、不 trim，拒绝全空白和 NUL。`prompt-file` 最大 256 KiB，默认底线与全部附加 `instructions-file`（可重复最多 16 个，按序以 `\n\n` 连接）合计最多 256 KiB，`text-file` 最多 24 KiB（24,576 UTF-8 字节）；长消息通过文件写入能力创建后使用 `--text-file`，argv 仍受宿主命令行限制；合成 prompt 最多 524352 bytes。文件错误、大小及输出合同见 [文件输入与输出](runtime.md#文件输入与输出)。`--instructions-file PATH` 可选且可重复（最多 16 个）；`native`、未知 key、重复 key 和无效配置在后端启动前报错，通过 config、sync 或 reinstall 修复。

外部委派始终读取命令包内的中性默认底线（`assets/task-instructions.md`）并前置拼入外部 prompt。省略 `--instructions-file` 时仅使用该默认底线；按序传入 1–16 个路径时逐个读取一次并以纯 `\n\n` 附加在默认底线之后（不插文件名头），再与任务合成为一个 prompt。内置默认底线缺失、自身超限或无法容纳首项附加文件报 `installedRuntimeMissing`（退出 1，需 sync/reinstall）；`'-'` 或超过 16 项报 `argumentsInvalid`（退出 2）；其余显式附加项为空字符串、缺失、不可读或无效报 `instructionsInvalid`（退出 2，附 `--instructions-file #N` 1-based 序号），合计超 256 KiB 报 `instructionsTooLarge`（退出 2，附 `--instructions-file #N`），均在建 run 前整体报错；默认底线与全部附加指令合计限 256 KiB，任务正文限 256 KiB。通信就绪时 adapter 可另行追加通信说明。外部适配器消费单一 prompt，指令和任务仍受实际任务授权与宿主权限约束。

工作区仅提供执行目录，关注的文件或目录写入任务提示。未知参数会在创建运行或启动适配器之前报错。

## 自省和模型建议（Suggestions v2、`native` 规则与 4 档预算预计算）

配置期可探测 Codex、Claude Code、Antigravity、OpenCode、Pi、Grok 和 Copilot 的原生目录；`generic` 无固定原生宿主，原生建议返回 `no-probe`，外部执行器建议与运行时 `inspect` 仍按各自执行器入口正常工作。Copilot 尝试清理探测创建的空骨架会话目录，并保留来源或内容无法确认的目录。

`aw command run <来源>/agent-subagent/<平台> -- inspect --executor <key>` 返回该外部执行器的环境、有效模型目录、三态推理强度（`separate` / `none` / `unknown`）、合并自全局 `modelProfiles` 的 `tiers`/`effort_bounds`/`strengths`/`avoid`、按有效上下限与当前 `budgetProfile` 钳位预计算的 `tier_efforts` 和来源；传入 `native` 返回 `nativeUnsupported`（运行时原生模型直接依赖宿主原生枚举、单点渲染的 `modelProfiles` 表与静态渲染的 `native` 渠道规则；Antigravity 宿主原生的 `agy models` 探针与变体家族聚合保留在 `native-probes.mjs` 专供配置期建议，外部 `adapter: "acp"` 则经 ACP 探针返回分离的模型 ID 与独立推理强度）。文本模式下，若最常见的 `(efforts, tier_efforts)` 至少有 2 个模型共享且共享模型数多于档位未知的模型数，则将该组合提升至执行器头部 `efforts:` / `tier_efforts:`，各模型行仅在存在差异或 `[efforts=none]` 时输出覆盖标签（`[default_effort=...]` 亦仅在与头部不同时输出）；`--json` 始终保留逐模型完整字段及独立 `legacyModels` 列表。默认跳过 `explicit-only` 与 `disabled` 模型（底部附 `explicit_only_models: ...`），并将 `merge` 下动态描述命中 `/\b(?:legacy|previous generation)\b/iu` 且非默认、未被 `modelProfiles` 或渠道 `models[]` 精确命中的旧代模型折叠至底部 `legacy_models: ...`；使用 `--include-explicit` 或 `--include-legacy`（均仅可配合 `--executor`，与 `--all` 互斥）可分别展开 `explicit-only` 或 `[legacy]` 条目。无参调用离线列出所有已配置外部执行器及其 `routing_scope`。重复 `--executor` 可以并行查询最多 16 个不同外部目标（超出时按每批最多 16 个分批查询）。`--all` 查询全部 `auto` 外部执行器；单目标与批量文本输出共享对称的模型/折叠/预算映射与截断保护（超 32 KiB 时优先丢弃 `legacyModels`、再丢弃 `explicitOnlyModels`，默认模型与主诊断保持最后保留）。单目标的 `--json` 返回对象，批量查询返回 `subagent-inspect-batch`。单次只读探针的时限为 15 秒；发生超时且总预算（上限 30 秒）未耗尽时自动重探一次（非超时错误或取消不重试）。后端入口缺失时，环境显示 `unavailable`，仍可查看已配置的静态模型；**`inspect` 严禁注入配置期 `builtin` 别名**。登录、额度、账户策略和模型生成以实际任务的反馈为准。

外部执行器与宿主原生模型分别通过 `subagentCommands[].models[]` 与 `native.models[]` 配置渠道规则（`modelChannelRule`），支持精确 ID 或 `*` 通配，字段仅含渠道级属性：`id`、`routingScope`（`auto` / `explicit-only` / `disabled`）、`reason`、`efforts`、`defaultEffort` 与 `default`（模型能力档位、强度上下限与专长统一在顶层 `modelProfiles[]` 配置）。规则按具体度（`精确 ID > 更具体通配 > 宽通配 > 靠前优先`）叠加；`override` 模式仅枚举未禁用的精确条目作为封闭白名单，但通配 `disabled` 规则仍在 `run` 与枚举过滤阶段强制生效。渠道 `efforts` 作为能力事实处理：在 `merge` 模式下，动态探针返回非空 `efforts` 时以动态探针为准，仅显式声明 `efforts: []`（标记 `effortSupport: "none"`）、探针未返回强度信息（离线/未知）或处于 `override` 模式时采用静态 `efforts`。同一执行器若有多项标为 `default: true`，保留首个精确默认项并返回 `introspectionMultipleDefaultModels` 警告（通配规则设 `default: true` 忽略并返回 `introspectionWildcardDefaultUnsupported` 警告）；若 `defaultEffort` 不在有效 `efforts` 列表中，忽略该默认值并返回 `introspectionDefaultEffortUnsupported` 警告；画像出现倒置标准上下限或区间与支持强度无交集时分别发出 `introspectionEffortRangeInvalid`（回退无界）与 `introspectionEffortBoundsClamped`（钳位至最近支持边界）警告；结构损坏或重复 `id` 仅在查询对应目标时返回 `executorInvalid`。

配置编辑器通过 Suggestions v2（`schemaVersion: 2`）提供四类模型与强度建议：对象级两级复合 `executor-model-profile`（支持嵌套对象数组 `candidates[]`、`targets: ["model", "minEffort", "maxEffort"]`、4 档 `hint` `fast`/`standard`/`strong`/`frontier`、选择沿用档位基线或 Antigravity 家族首子项“整个家族（按需自适应）”时原子 `unset: ["minEffort", "maxEffort"]`，选择具体强度时原子写入同值 `minEffort`/`maxEffort`、`recommendedHints` 单次探针多档复用）、标量 `executor-models`（含 `native.models[].id` 与 `subagentCommands[].models[].id` 的通配与精确补全，自动过滤 `disabled` 并将 `explicit-only` 排除出自动推荐）、标量 `executor-effort`（服务候选条目 `minEffort`/`maxEffort`）与集合型 `executor-efforts`（`kind: "set"`，服务渠道 `models[].efforts`），并在配置期为 Claude 逻辑别名（`haiku`/`sonnet`/`opus`/`fable`）提供 `source: "builtin"` 离线兜底（在线探针成功时不追加在线目录缺失的内置别名）。探针使用 AW 为该次查询提供的时限，并预留时间返回已配置或内置候选项。自定义值仍可按字段合同填写。

## 参数和环境

`args` 中每项是一个真实后端 argv 值，不执行 shell split、变量插值或 shell。空字符串 argv 合法，NUL 非法。后端入口按最终 PATH 解析；不自动下载，不使用 Codex 专属 binary 环境变量替代通用配置。

内建 wrapper 拥有启动子命令、prompt stdin、工作目录、结构化输出和等待参数。`args` 与这些控制项冲突时明确拒绝，包括公开别名；不得让 `args` 把调用变成帮助、预览、仅入队、续接其它会话或多次生成。

CLI 已传入 `model` 或 `effort` 时，`args` 不能再次设置同一后端控制项；没有解析值时，`args` 可以设置或沿用后端默认。检查只覆盖 wrapper 拥有的参数，不复制完整后端 parser 或建立通用功能黑名单。显式不支持的参数报告真实错误，不忽略或重试其它模型。

保留后端正常配置、权限、项目指令、hooks、插件、MCP 和工具。wrapper 不自动设置只读或关闭工具；权限仅按明确选择的 `permissionMode` 或用户 `args` 配置，仍必须在本次授权内。后端自己的权限与任务授权不是一回事。

环境处理顺序：捕获原宿主环境，排除 AW 内部上下文和本次控制项；从原宿主快照解析 `envFrom`；合并 `env` 与 `envFrom`；最后注入 runner 控制值。同一目标键同时出现在 `env` 和 `envFrom` 时拒绝。来源不存在时报错，存在但为空保留空值；不支持链式引用或 `${...}` 替换。

变量名为 `[A-Za-z_][A-Za-z0-9_]*`，值不得包含 NUL。`env` 只保存普通字面值，不能保存密钥。`envFrom` 只存来源名；解析后的秘密不进入安装资源、stdin JSON、执行器表。继承其余普通宿主环境及后端认证设置，最终环境通过 `spawn.env` 交给 adapter，再按实际后端接口使用。

所有执行器统一保护 `AW_PLUGIN_*`、`AW_SUBAGENT_*`、`AW_NATIVE_*`、`AW_COMMAND_*`、`AW_AGENT_SKILL_EVAL_PROCESS_MARKER`、`AW_HOME`、`AW_CODEX_HOME`、`AW_CLAUDE_HOME`。目标名和来源名按 ASCII 大小写不敏感检查。运行层设置私有目录、工具绑定和进程归属标记，诊断脱敏已解析的 `envFrom` 值和可识别凭据。受信任的 adapter 可读取宿主环境。

## 内建后端的共同要求

通信在 `communication=true` 且本次工具与调度配置就绪后报告 `enabled`；因权限策略或平台能力限制无法挂载通信工具时降级报告 `unsupported` 并附诊断（继续按原 `permissionMode` 完成任务），但配置损坏或环境缺失仍明确报错。续跑与只读回拉独立协商；无论 `resume` 是否开启，只要后端提供可持久会话标识与精确轮次定位，适配器即及时发送 `binding` 帧（解耦于 `resume`），并在产出用户文本与最终回答时及时发送 `draft` 与 `answer` 帧，不能只依赖最终 `result`。不能可靠恢复原 session 和当前工具绑定时报告 unsupported 或实际失败，不降级新会话；详见 [binding 与只读回拉合同](protocol.md#binding会话与轮次绑定)。普通父输入不隐含强制 interrupt；轮次边界和提交竞态由 adapter 处理。

保留 `cwd`、模型、推理强度、配置、`args`、`env`/`envFrom`、认证、项目指令、hooks、插件、MCP、工具权限及审批。显式 `args`、`model`、`effort` 无法映射时在首次模型提交前报错；Codex profile 省略已列明的界面和废弃设置，其余完整透传，已知无效或与 AW 控制冲突的配置报错；省略清单、阶段路由、路径和非严格校验边界见 [Codex 实现](codex.md#codex-profile-转换)。不复制 Eval 的权限配置，不自动关闭工具；权限提升只按明确选择的 `permissionMode` 或 `args`，受后端管理策略及本次授权约束。

后端缺失、必要接口不支持、认证或模型错误按真实结果报告。实际版本可供诊断，精确版本字符串不证明资格。所有首版支持路径须有本次独立后端进程的实际退出证据；不以 adapter 退出代替。
