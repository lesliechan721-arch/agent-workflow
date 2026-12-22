# 适配器协议

[适配器文档索引](README.md)

## Adapter v8 完整合同

### 1. 进程、通道及版本

worker 以 `shell:false`、`detached:false` 启动 adapter。插件适配器通过同一 AW 主机的 `command run` 启动，固定参数属于 adapter argv，执行器 `args` 和 `options` 进入 v8 帧。cwd 缺省为绝对工作区，托管路由可声明 `cwd: resource`，帧里的 `workspace` 保持任务工作区。stdin 持续打开用于控制，stdout 只输出本协议，stderr 用于诊断。adapter 及后代继承本次受保护的进程归属 token，须保留该 token 和 AW 内部控制项。

本合同同时适用于 macOS、Linux 和 Windows。worker 的后台存活、进程身份、停止及私有文件保护按 [操作系统与安装闭包](runtime.md#操作系统与安装闭包) 实现；`detached:false` 只描述 worker 与 adapter 的关系，不要求 worker 随短暂的 `run` 命令退出。Windows 的归属验证不能依赖 POSIX ps 或读取 Unix 进程环境；归属 token 不替代本机进程身份或受控进程边界。后端入口按本机安全启动方法解析，协议 args 保持 argv 数据，不拼为 shell 文本。

首版支持范围要求 adapter 能观察本次后端进程的实际退出码。完全在 adapter 进程内调用 SDK/HTTP、没有独立后端进程的形态不在首版支持承诺内；不能以 adapter 自己的退出码替代 backendExitCode。null 表示实际退出情况未知，不表示不适用；本轮不新增另一套完成证据。

每行是一个 UTF-8 JSON 对象，以 LF 结束；CRLF 可作为同一分隔，正文中的换行必须 JSON 转义。解析按字节缓冲，不假定一次 read 等于一行；可以一次收到半个对象、多个对象或拆开的多字节字符。拒绝 BOM、空行、非法 UTF-8、EOF 时残缺行、数组、null、顶层非对象。接收端使用标准 JSON 对象解析语义；发送端必须由对象序列化，不手工拼接重复 key。字段名、类型及必填规则严格检查；各对象拒绝未定义字段。

每条消息必须有 `protocolVersion:8` 和 `type`。双方串行写入完整行并处理写回压，不能并发拼接 JSON 字节。一个流上的顺序是发送顺序，两个流之间没有全局顺序；不使用时间戳推测消息已经交付。

每条连接接受单一首帧：`start`（执行连接）、`introspect`（模型目录自省短连接）或 `recover`（只读后端回拉短连接）。执行连接的第一条 worker 输入必须是 `start` 且只出现一次；adapter 的首个事件可以是 `binding`、`ready` 或第 4 节允许的初始化异常 `result`。`binding` 与 `resume` 开关解耦，获得真实持久会话或轮次标识即刻发送；有效 `ready` 之后才允许提交首次生成。`ready` 只出现一次；`disabled`/`unsupported` 是明确能力描述，缺失或错误不能折算成其中任何一种。

stdout 不得透传后端日志、原始服务事件或 MCP stdout。adapter 负责转成明确的协议事件；调试信息只写 stderr。版本不符、未知事件、未知字段和顺序错误按照第 6 节结束，不猜测旧版含义。

字段名、枚举、错误码、程序生成的说明和诊断、MCP/脚本工具描述及共享 API 说明均使用英文。task/message/result.text 等数据保持原语言和原文，允许中文，不为满足输出语言而翻译。外部原始诊断若需要引用，必须与程序说明分开，向模型展示时进入 diagnostic 块，不能拼到控制字段中。显示层的省略不改变本协议字段及内部结果证据。

### 2. 类型、大小和额度

除非明确标记可选，下面字段均必填。JSON 属性顺序不重要，缺省不等于 null。

| 类型 | 精确定义 |
| --- | --- |
| `Text` | 合法 Unicode 字符串，无 NUL；按 UTF-8 字节计大小。允许换行，不 trim 或规范化；需非空时还要求不是全空白 |
| `Label` | ASCII 名称，严格匹配 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`；不 trim 或替换字符 |
| `Identifier` | 1–256 个 Unicode code point 的单行非空字符串，无控制字符；executor/model/effort 沿现有选择约束 |
| `RunId` | 64 位随机数的 11 字符无填充 Base64URL 编码，区分大小写；由运行层生成，只在本次连接或目录中使用；不是模型应填写的 ID |
| `MessageId` | 32 个小写十六进制字符，由运行层生成，只在本次连接或目录中使用；不是模型应填写的 ID |
| `Code` | 匹配 `^[A-Za-z][A-Za-z0-9]{0,63}$` 的安全错误码 |
| `AbsolutePath` | 非空 Text，在当前 OS 上是规范化绝对路径；用途对应的类型、归属、symlink 和存在性另外校验 |
| `EpochMs` | 非负安全整数，UTC Unix 毫秒；不能为 NaN、浮点数或字符串 |

| 数据 | 上限 |
| --- | --- |
| start / recover 帧 | 8 MiB 编码后字节，不含 LF/CRLF |
| task / 合并 instructions 输入 | 各 256 KiB（外部始终前置内置默认底线，可重复传入最多 16 个 `--instructions-file` 按序以纯 `\n\n` 附加） |
| 合成 prompt | 524352 UTF-8 字节，非空 |
| message.text | 24,576 UTF-8 字节（24 KiB），非空；两个方向和所有工具入口相同 |
| message 帧、含正文的桥接请求/响应及队列记录 | 256 KiB 编码后字节；容纳正文最坏 JSON 转义及封套 |
| ready / binding / idle / drain / closing / stop 帧 | 各 4 KiB 编码后字节 |
| delivery 帧 | 16 KiB 编码后字节 |
| draft.text / answer.text / result.text / recovery.text | 4 MiB UTF-8 字节；`answer` 与 `recovery(recovered)` 必须非空 |
| draft / answer / result / recovery 帧 | 32 MiB 编码后字节；考虑正文的 JSON 转义开销 |
| 可选错误 message | 4096 UTF-8 字节 |
| 两个方向的消息 | 无累计条数或累计消息字节上限；每条仍须满足 message.text 和帧大小限制 |
| stderr 诊断 | 整个执行最多 8 MiB；这是运行资源预算，超额触发第 6 节收尾并降为 `unknown`（`diagnosticLimitExceeded`），但**绝不删除或清空此前已原子落盘的 `answer.md`** |

这些是单帧、单条正文及诊断的资源限制，不给整次 run 的通信设置累计额度。每方向只检查单条字节数，不维护累计消息额度账本。worker 另行保留的全部未解决投递摘要保存在 `gaps/`，不受 `result` 帧大小上限限制。正文交付采用文件优先模型：worker 收到 `draft`/`answer` 后在完整累计文本上整块执行 `redact()` 并原子落盘为 `draft.md`/`answer.md`；单任务短回答按 `--inline-bytes`（默认 6,144 UTF-8 字节，上限 32,768）内联，超限或多任务直接给出路径、`bytes` 与 `read --offset --limit` / `read --output-file`；精确格式与交付边界见 [命令输出合同](runtime.md#命令输出合同)。超限消息拒绝，不截断或自动拆分。

实现可以在大帧尚未完整时提前拒绝超限，不得无限缓冲。通道写入等待仍受已显式设置的 deadline 和停止请求约束，不能因回压停止读取控制输入。双方应使用独立读取循环与串行写队列，不在读取循环中等待整个模型 turn 或等待用户答复。

普通名字和路径不作为敏感证明。沿用当前环境脱敏规则，控制 token、envFrom 解析值和凭据不得进入日志、诊断或协议元数据。task/message/final 的权限与已有输入输出处理保持一致，不能因通讯新增一份敏感历史。

### 3. worker → adapter

##### start

```json
{
  "protocolVersion": 8,
  "type": "start",
  "run": {
    "id": "FBRx5NKW1wI",
    "name": "api-review_2.1",
    "deadlineAt": null
  },
  "execution": {
    "executor": "codex-local",
    "model": "example-model",
    "reasoningEffort": "example-effort"
  },
  "workspace": "/absolute/project",
  "prompt": "Review the selected module. Ask the parent if needed.",
  "args": [],
  "communication": true,
  "resume": true,
  "permissionMode": "default",
  "codex": { "cliSource": "auto", "bypassHookTrust": false, "profile": "advanced" },
  "runtime": {
    "directory": "/absolute/private/run/adapter",
    "communication": {
      "serverName": "aw_parent_FBRx5NKW1wI",
      "tools": ["send_parent", "receive_parent"],
      "mcpServer": { "command": "/usr/local/bin/node", "args": ["/.../message-mcp.mjs", "--bridge", "/.../binding.json"] },
      "script": { "command": "/usr/local/bin/node", "args": ["/.../message.mjs", "--bridge", "/.../binding.json"] }
    }
  }
}
```

示例中的模型和路径只是示例；`deadlineAt` 为 `null` 表示默认不设置执行期限；`communication` 在执行器允许且未传 `--no-interactive` 时默认 `true`（并携带 `runtime.communication`），显式传 `--no-interactive` 或配置 `communication: false` 时为 `false`（且不含 `runtime.communication`）。

| 字段 | 规则 |
| --- | --- |
| run | 只含 id、name、deadlineAt；id/name 在连接内固定。deadlineAt 必填，为 null 或 EpochMs；null 表示不设置执行期限。仅显式 `run --deadline-ms N` 时，由 worker 设为本次执行启动时刻加 N；续跑默认保留原 N（允许新 `--deadline-ms` 覆盖）并计算新时刻；任何消息、等待和轮次不得重置。不能把 null 转成 0、30 分钟或其他默认计时 |
| execution | executor 必填；model、reasoningEffort 可选且只在本次明确解析到值时出现；旧 execution.profile 字段必须拒绝。全部使用 Identifier；省略沿用后端默认，不生成空值 |
| workspace | 必须为已存在的绝对目录，是 adapter 和后端的工作目录；不赋予额外访问或写权限 |
| prompt | 非空 Text，首次执行保留任务及本次适用指令合成后的完整内容；默认中性底线由父侧始终前置，是否附加额外指令文件由父侧决定；续跑时仅本次新消息；不重新打开指令文件 |
| args | Text 数组，可为空；是后端的实际 argv，不经 shell，不当作 wrapper argv。整帧上限提供累计限制 |
| communication | 必填 boolean：有效值为 `!request.noInteractive && executor.communication !== false`（默认 `true`，传 `--no-interactive` 或配置 `communication: false` 时为 `false`）；wire 不猜默认值，所有 adapter 均须识别 |
| resume | 必填 boolean，由 plan 将已安装配置缺省归一化为 true；与 communication 独立。配置 false 必须报告 disabled；true 可报告 enabled 或 unsupported |
| sessionId | 可选 Identifier；缺省表示首次执行，存在表示 `run --resume` 续跑绑定的原 session，不由主代理指定。续跑 prompt 仅为本次新消息，不重放初始任务、角色或旧输入 |
| permissionMode | 所有适配器必填，取 `default` / `auto` / `full-access`。plan 将省略的配置归一化为 `default` |
| options | 仅插件适配器可选（与 `codex`/`acp` 互斥）。非敏感字符串字典，最多 32 项。键匹配 `^[A-Za-z][A-Za-z0-9_.-]{0,63}$`，值为无 NUL 的合法 UTF-8，最多 4096 个 Unicode 字符。凭据通过环境变量交付 |
| codex | 仅 Codex 请求携带且必填（与 `acp`/`options` 互斥）；严格对象，必填 cliSource（auto/cli/app）与 bypassHookTrust（boolean），可选 profile（名称，不是路径）与 serviceTier（非空、无空白及控制字符、≤128 字符，缺省省略）。其它 adapter 不携带或解析它；缺字段、类型错误和未知值按协议错误拒绝 |
| acp | 仅内建 ACP 请求携带且必填（与 `codex`/`options` 互斥）；严格对象，必填 `preset`（9 预设之一）、`command`（解析后的可执行名或绝对路径）、`inspectMode`（`probe`/`static`），可选 `acpMode`（仅 `permissionMode: "default"` 时允许）。其它 adapter 不携带或解析它 |
| runtime.directory | worker 创建的本次专属私有目录；POSIX 为 0700，Windows 使用等效的实际访问控制。只供 adapter 及其工具临时使用，不包含父侧状态或最终结果缓存 |
| runtime.communication | 仅当 `communication: true` 时必填，`communication: false` 时禁止出现。由 worker 在启动适配器前创建本次私有子侧桥（`<execDir>/bridge`）并交付语言无关描述符：`serverName`（稳定 `Label`）、`tools`（固定 `["send_parent","receive_parent"]`）、`mcpServer: { command, args }` 与 `script: { command, args }`。适配器直接挂载对应入口，不自建 MCP/文件桥、不导入内部模块，不在运行时下载依赖 |

环境通过已解析进程环境传入，不增加 env 或 secret JSON 字段。adapter 不读取 AW store 或重新选择 executor。Codex 的 profile 选择由 codex.profile 进入 adapter，不在 plan 改写为 --profile。

runtime.directory 是 adapter 的可写临时边界；正文经 `draft`/`answer`/`result` 帧由 worker 脱敏落盘，adapter 不直接写 worker 状态目录。目录路径和 communication 描述符只供程序使用，不进入主代理回执。

##### introspect

自省使用独立连接，首帧为 `{"protocolVersion":8,"type":"introspect","executor":"plugin-local","workspace":"/absolute/project","args":[]}`。Codex 携带与 start 同形的 `codex` 对象（含可选 `serviceTier`），内建 ACP 携带与 start 同形的 `acp` 对象，插件适配器可携带与 start 同形的 `options`（三者互斥）；内建 `claude-code` 与 `pi` 不携带专属后端对象。发送完即关闭 stdin，适配器在 15 秒单次观测窗口内返回一行 `introspection`，关闭后端子进程并以 0 退出（调用方在总预算 30 秒内遇超时可自动重探一次）。该操作只查询环境和模型信息。

响应包含 `protocolVersion:8`、`type:"introspection"`、`status:"supported"|"unsupported"` 和 `environment`。环境可用为 `{status:"available"}`，不可用带稳定 `code`。可选 `models` 最多 128 个唯一模型，每项必填 `id`，可含 `displayName`、`description`、`efforts`、`defaultEffort`、`isDefault`，默认模型至多一个。响应还可带 `supportedEfforts`、`defaultModel`、`defaultEffort` 和脱敏 `diagnostics`。整行响应上限为 1 MiB，计入行尾换行。缺少有效响应时调用方可以继续使用已配置的静态模型信息。普通生命周期由独立的 start 连接承担。

##### recover

只读后端回拉使用独立一次性短连接（15 秒上限，发送完即关闭 stdin，**零模型生成**），首帧为：

```json
{
  "protocolVersion": 8,
  "type": "recover",
  "executor": "codex-local",
  "workspace": "/absolute/project",
  "args": [],
  "codex": { "cliSource": "auto", "bypassHookTrust": false },
  "binding": { "sessionId": "thread-1", "turnId": "turn-2" }
}
```

仅 Codex 携带 `codex`，内建 ACP 携带 `acp`，插件适配器可携带 `options`（三者互斥）。`binding` 必填 `sessionId`，可选 `turnId` 与 `turnBaseline`。适配器返回单条 `recovery` 帧并退出 0。

##### message

只在已收到 ready 且 initialization.capabilities.communication.status=enabled、任务仍开放时正常发送：

```json
{"protocolVersion":8,"type":"message","id":"11111111111111111111111111111111","text":"Check both callers."}
```

字段 id 为 MessageId，text 为非空 Text。同一连接内 id 不重复，不根据正文去重。每条输入应得到一次 delivery；它是适配器的提交结论，不是模型 ACK。

worker 只把每条本地待发消息写到连接一次。断线、超时、未知回执或进程重启都不重发。已经写入连接但没有 delivery 的消息在最终摘要中按 unknown 保留；尚未写入连接的按 notSubmitted 保留。

进入 closing 的事件与反向 message 可能交错。adapter 收到这类迟到消息时不得启动新 turn，应尽力回复 delivery(notSubmitted, runClosed)；连接已关闭时 worker 根据已有证据分类，不补开连接。worker 发出 `drain` 后不再发送新的 `message`。

##### drain

```json
{"protocolVersion":8,"type":"drain"}
```

仅在 `communication.status=enabled` 且 `passiveDelivery !== "none"`、任务开放且收到适配器 `idle` 后，worker 确认私有桥与 outbox 均无待交付父输入且无在途 `delivery` 时发送，且一次连接至多发送一次。发出后 worker 关闭私有通信桥、拒绝新 `send` 且不再发送 `message`；适配器收到后按正常完成进入 `closing` 和 `result`。

##### stop

```json
{"protocolVersion":8,"type":"stop","reason":"requested"}
```

reason 只能为 `requested`、`deadline`、`channelError`。在合法 start 之后任意非终态阶段都可发送，包括初始化中。重复 stop 等价于同一次停止，不能产生新生成；第一个原因用于主要诊断。

adapter 停止接受新任务输入，调用后端正式中断方法，结束子工具等待并核对停止。worker 同时保留已显式设置的 deadline 和进程归属观察。stop 不带任意 PID，不是跨任务信号接口。仅发送成功不证明后端已经停止。

### 4. adapter → worker

##### ready

```json
{"protocolVersion":8,"type":"ready","initialization":{"environment":{"status":"available"},"capabilities":{"communication":{"status":"disabled"},"resume":{"status":"enabled"},"recovery":{"status":"enabled"}}}}
```

`initialization` 是必填严格对象，只含 `environment`、`capabilities`。`environment` 只能是 `{status:"available"}` 或 `{status:"unavailable",code:Code}`。`ready` 只允许 `available`；`capabilities` 必须同时包含已确定的 `communication`、`resume` 和 `recovery`。未来只增加有定义并经验证的命名能力，不接收任意 JSON 或复制顶层布尔值。

`initialization.capabilities.communication` 允许三种描述：

| status | 完整形状与含义 |
| --- | --- |
| enabled | 必填 transport=mcp/tool/command、passiveDelivery=in-turn/turn-boundary/none；本次发送入口及声明的收件/自动输入入口已配置 |
| disabled | 仅 `{ "status": "disabled" }`；请求关闭，跳过通讯检查和准备，仍检查环境及权限模式，不建 AW 桥、不注入工具或通讯说明 |
| unsupported | 仅 `{ "status": "unsupported" }`；已查询且后端因能力或权限策略限制无法启用双向通信（如 Claude 显式 `deny`/`ask` 拦截、Pi `--no-tools`/`--exclude-tools` 禁用通信工具或 ACP 后端不支持/拒绝 stdio MCP），附清晰诊断码并按原权限/工具配置继续普通任务 |

enabled 必须同时支持子→父发送和主动接收；passiveDelivery 只控制自动输入与提示词，none 也保留 receive。disabled/unsupported 不带其它字段。communication=false 必须 disabled，不能 enabled；协议错、超时、缺字段、可执行文件缺失或用户配置损坏（如 `claudeSettingsInvalid`）都不能报 unsupported。必须在首次模型提交之前完成 ready 写入；只有 enabled 注入按实际能力生成的说明。

ready 可带 `diagnostics: [{ "code": "backendConfigWarning", "message": "Codex reported a configuration warning. Native defaults or fallback behavior may apply." }]`。每项严格为 `{code, field?, message}`：code 为 Code，field 可选且仅字段路径，message 是简短英文说明。不得包含值、令牌、header、命令参数、可信摘要或 profile 原文。按字段组汇总过量诊断并报告总数，仍须满足 ready 帧及输出预算。

接收诊断先校验原始形状，再脱敏。脱敏扩张使 message 或 field 超出单项预算时，保留 code 并明确说明省略；不能因此改写运行终态或丢失最终正文。快照保存预算内摘要，固定结果（`final.json`）保留其余完整安全诊断，可通过 `--diagnostics` 完整查看。

`initialization.capabilities.resume` 严格为 `{status:"enabled"|"disabled"|"unsupported"}`；`initialization.capabilities.recovery` 严格为 `{status:"enabled"|"unsupported"}`。`resume=false` 必须 `disabled`，`resume=true` 只能 `enabled`/`unsupported`。`recovery.status === "enabled"` 时 worker 同步将 `binding.json.recoverable` 置为 `true`。

worker 验证后进入 `running`。协议不增加 `ready` 的反向 ACK；因此 `ready` 与模型提交之间的故障仍可能形成 `unknown`，不能据未收到回执重复生成。

##### binding：会话与轮次绑定

```json
{"protocolVersion":8,"type":"binding","sessionId":"actual-backend-session","turnId":"turn-1"}
```

除 `protocolVersion` 与 `type` 外，至少携带 `sessionId`、`turnId`、`turnBaseline` 之一，沿用 4 KiB 控制帧限制。允许在 `start` 后、`closing`/`result` 前发送（包括 `ready` 前），**与 `resume` 开关解耦**：无论是否启用续跑，只要后端返回可持久会话标识或本轮精确轮次定位，适配器即刻发送。worker 立即原子合并写入 `<execDir>/binding.json`。

一次执行中 `sessionId` 一经绑定不可变更，相同 ID 重复可忽略，不同 ID 或与 `start.sessionId` 冲突为协议错误。`binding.json` 同时支撑 `run --resume` 与 `read --recover` 的精确轮次定位；主代理不可直接传入任意 session 或 turn ID。调度层不解析或复制聊天历史；后端会话不得仅存于终态删除的 `adapter/` 目录。

适配器收到 `start.sessionId`（`run --resume`）必须恢复原会话后只提交本次 prompt，并在 `communication: true` 时重新建立当前 AW 工具绑定与说明；会话不存在、无法续接、恢复到不同 ID 或原会话不接受输入时明确失败，不降级新会话、不 fork、不自动重试不明投递。

##### draft：整块累计草稿

```json
{"protocolVersion":8,"type":"draft","text":"Accumulated visible user text so far."}
```

仅含 `protocolVersion`、`type` 与 `text`（当前轮**完整累计用户可见文本**，≤ 4 MiB，非增量 delta）。适配器按消息边界或节流窗口（默认 2000 ms）发送；绝不写入思考链或工具原始 I/O。worker 在完整缓冲上整块执行 `redact()` 后原子替换 `<execDir>/draft.md`（若 `answer.md` 已落盘则不覆盖其等级），确保跨流式块拆分的凭据同样完整脱敏。

##### answer：即时完整最终回答

```json
{"protocolVersion":8,"type":"answer","text":"The complete final answer from this run.","turnId":"turn-1"}
```

必填非空 `text`（≤ 4 MiB），可选 `turnId`。当适配器收到后端本轮明确最终回答时，**必须在 `idle`/`drain`/进程退出前**立即发送 `answer` 帧；worker 整块脱敏后原子写入 `<execDir>/answer.md`（并尽力以 `wx` 镜像至 `--output-file`）。一经落盘，后续发生的 `stderr > 8 MiB`、adapter 非零退出、`localStopTimeout`、`scratchCleanupFailed` 或 `final.json` 校验降级**绝不得删除或清空 `answer.md`**。

##### recovery：只读回拉结果

```json
{"protocolVersion":8,"type":"recovery","status":"recovered","turnStatus":"completed","text":"Recovered exact turn answer."}
```

仅用于 `recover` 短连接的唯一响应帧。`status` 取 `recovered`、`incomplete`、`not_found`、`ambiguous`、`unsupported`、`failed` 之一；`status === "recovered"` 时必填非空 `text`，其余状态必填安全错误码 `code`；可选 `turnStatus`（`completed`/`in_progress`/`failed`/`interrupted`/`unknown`）、`message` 与 `diagnostics`。无法证明唯一轮次归属时必须返回 `ambiguous`，严禁回退读取会话最后一轮。

##### message：子代理发往父代理

```json
{"protocolVersion":8,"type":"message","text":"Does the first caller still need the old parameter?"}
```

只含 text；不接收模型填写的来源、目标或 id。worker 从连接绑定 run 身份，并生成递增顺序的私有事件文件。只允许 enabled ready 之后、closing 之前发送。原始 stdout、阶段日志和最终正文都不能自动变成 message。

适配器的工具调用成功只说明消息已交给此输出通道，不证明父模型已经收到。worker 不为每条子消息增加接收 ACK。通道失败时子工具明确失败，adapter 进入故障处理。

##### delivery

```json
{"protocolVersion":8,"type":"delivery","id":"11111111111111111111111111111111","status":"submitted"}
```

必填 id、status；可选 code 和 message。id 必须对应本连接已经收到的父消息。status 只能为：

| status | 证据与后续行为 |
| --- | --- |
| submitted | 后端正式输入接口已接受，或明确 receive 工具已产生本次返回；不证明模型已读或完成要求。worker 删除自己的父消息正文副本 |
| notSubmitted | 确认本次消息未提交到后端或收件工具；保留正文和原因写入 `gaps/` 并记事件通知父代理，不自动重发 |
| unknown | 接口调用或工具交接结果不明，无法证明是否提交；保留正文和原因写入 `gaps/`，不重发 |

一次 delivery 是最终分类，不能再以第二次 delivery 把 unknown 改为 submitted。内部重试只允许在有明确未提交证据且仍在本次授权任务中时进行，并在结果确定后发出一次 delivery。其他 id、重复 delivery 或不一致分类为协议错误。

非 submitted 必须提供 code；可选 message 是有界安全说明。尚未分配的消息在关闭时为 notSubmitted；已经尝试的消息必须依据实际证据，不能一律改成 notSubmitted。

##### idle：轮次边界空闲信号

```json
{"protocolVersion":8,"type":"idle"}
```

只含 `protocolVersion` 和 `type`（4 KiB 控制帧限制）。仅在 `enabled` `ready` 之后、`closing` 之前，且 `passiveDelivery !== "none"` 时允许发送。当适配器完成当前正常后端轮次、无在途父输入提交且准备结束本次任务时发送 `idle`（须先发 `answer` 帧落盘正文）；若随后收到 worker 的 `message`，则启动/继续下一轮并在下一次轮次完成后再次发送 `idle`；若收到 worker 的 `drain`，则进入 `closing(completed)` 和 `result`。对于 `passiveDelivery="turn-boundary"` 的适配器，worker 在收到 `idle` 前会将未由显式 `receive_parent` 领走的父消息保留在私有桥中，仅在 `idle` 时下发给适配器，从而避免在活跃 turn 期间抢占显式收件或触发提前续轮。

##### closing

```json
{"protocolVersion":8,"type":"closing","reason":"completed"}
```

reason 只能为 `completed`、`failed`、`cancelled`、`error`。它说明收尾原因，不是终态证明。ready 后正常结束必须恰好一次 closing，result 随后输出；worker 收到后拒绝新的 send。worker 因 stop 或故障也可先在本地进入 closing。

adapter 必须在 closing 前停止子侧新发送入口、完成已经进入串行输出队列的子消息，并决定不再开新 turn。closing 后仍可发出已有父消息的 delivery，但不得再发 ready、binding、draft 或子侧 message。控制循环仍需接收迟到父消息并拒绝。

##### result：唯一的最后结果

```json
{
  "protocolVersion": 8,
  "type": "result",
  "state": "completed",
  "generationStarted": true,
  "backendExitCode": 0
}
```

| 字段 | 规则 |
| --- | --- |
| state | completed、failed、cancelled、unknown 之一 |
| generationStarted | true 表示已确认生成，false 仅表示有证据证明尚未提交，null 表示无法确认。启动后端进程本身不等于 true |
| backendExitCode | 实际后端进程退出整数，或未知时为 null；completed 必须为 0。会话型后端须先结束本次所属会话及客户端再取得真实退出证据，不伪造 0，也不使用 adapter 的退出码代替 |
| text | 可选 Text；若此前已发 `answer` 帧可省略，否则作为兜底正文；`completed` 必须已有 `answer` 帧或非空 `text` |
| code | 可选 Code；failed/cancelled/unknown 时必填 |
| message | 可选有界 Text，解释故障与可用证据，不回显凭据 |
| sessionId / model | 可选 Identifier，只记录实际后端返回的信息；sessionId 若有绑定须一致，不单独构成恢复能力或主代理投递目标 |
| remoteStopConfirmed | 可选 boolean；只有适用的真实后端停止证据才能写 true，缺失不等于 true |
| initialization | 可选，与 ready 使用相同对象；初始化失败仍严格包含 environment 与 capabilities，只保存已确定结论，尚未知的 communication/resume/recovery 可从 capabilities 省略。环境无可靠结论时整个字段省略；有效 ready 后省略则沿用，显式携带须与已发布描述一致 |
| diagnostics | 可选数组；每项为 ready 中定义的 `{code, field?, message}`，初始化失败时也可携带；保存与补报沿用 ready 诊断规则 |

result 只有一次且是最后一条事件。它代表本次执行，不代表其中一个 turn；同一 run 的显式 `run --resume` 会建立新的独立连接与执行目录。除初始化失败/初始化中取消外，result 前必须已有 ready 和 closing。ready 前的 result 只能为 failed 或 cancelled、generationStarted=false；若适配器无法证明未提交，应使用 unknown、generationStarted=null，并说明 protocolInvalid 或实际故障。已确定的初始化结论可按 initialization 规则保存，未知通讯不填 unsupported。environment unavailable 只允许初始化失败、generationStarted=false，且不能先发 ready；code/message 和诊断提供恢复指引。协议错误不能伪装成未安装环境。运行中权限或通讯故障按实际结果报告，不改写历史 ready。

result 完整写入后 adapter 关闭自身子工具及输出，并退出 0；退出 0 只表示正常结束了协议，任务本身可能失败。无法形成合法结果的适配器退出非零。worker 不把 adapter 的 0 当作业务成功，也不把非零当作从未生成。

worker 读取 result 后仍等待 adapter 退出和本地所属进程收尾。只有结构、服务终态、完整正文（`answerKind === 'complete'`）、后端退出、adapter 退出及本地停止证据全部一致，才保存 `completed`；后置故障降为 `unknown` 时仍**完整保留已落盘的 `answer.md`**，在 `final.json` 中独立记录 `state`、`answerKind` 与 `localTreeStopped`。

### 5. 生命周期与最小序列

| 当前阶段 | 合法输入 | 合法输出/下一阶段 |
| --- | --- | --- |
| 尚无首帧 | `start` / `introspect` / `recover` | 依首帧进入执行、自省或只读回拉 |
| 初始化中（`start`） | stop；不能 message | 可先发 `binding`；`ready` → running；或初始化失败/取消 `result` → 结束 |
| running，通讯 disabled/unsupported | stop | `binding`、`draft`、`answer`；`closing` → 收尾；不允许双方 message/delivery |
| running，通讯 enabled | message、drain（仅被动能力）、stop | `binding`、`draft`、`answer`、子 message、父 delivery、`idle`（仅被动能力）；`closing` → 收尾 |
| 收尾 | 重复 stop、交错的迟到 message | delivery、`answer`，最后 `result`；不再 ready/binding/draft/子 message |
| result 已发出 | 不再接受任务输入；关闭管道 | 无后续事件，退出 |

不支持通讯的最小 adapter：读取 start、校验配置、检查环境、按请求准备或关闭通讯、`ready`（`communication: disabled|unsupported`，`resume` 与 `recovery` 已确定）、发送 `binding`/`draft`/`answer`、closing、result、退出。它仍须响应 `stop`、EOF 和已显式设置的 deadline，以及在收到 `recover` 首帧时返回 `recovery(status: "unsupported", code: "recoveryUnsupported")`。

支持通讯的典型时序（含即时落盘与轮次边界仲裁）：

```text
worker → adapter  start (communication: true, with runtime.communication)
adapter → worker  binding(sessionId, turnId; optional)
adapter → worker  ready(initialization: available, communication/resume/recovery descriptors)
adapter → worker  draft(accumulated visible user text)
[child tool → worker bridge] send_parent(child question)
worker → adapter  message(id=A, parent reply; in-turn immediately or after idle for turn-boundary)
adapter → worker  delivery(A, submitted)
adapter → worker  answer(complete final text, turnId)
adapter → worker  idle
worker → adapter  drain
adapter → worker  closing(completed)
adapter → worker  result(completed)
```

父消息恰好跨越后端轮次边界时，adapter 持有自己的会话/turn ID。只有确定未提交，且 run 仍开放、原授权及已设置的执行期限允许时，才能安排同一会话的下一轮。提交结果不明时报告 unknown。普通消息不隐含 interrupt。

不要求 closing 与父发送形成跨进程事务。worker 保存未有结论的父消息，即使 result 为 completed，也可在结果旁报告投递缺口。最终回答不证明之后到达的追加要求已完成。

### 6. 停止、断线和错误

| 事件 | adapter / worker 的处理 |
| --- | --- |
| start 输入非法或协议版本不同 | adapter 不提交模型；若无法信任完整 start，只输出安全 stderr 并非零退出。worker 保留实际未提交证据；不能靠非零退出推断 |
| 合法 start 后初始化失败 | adapter 发出合法 failed result，generationStarted=false，退出 0；可保留已确定 initialization，无可靠结论的能力未知 |
| running 协议错/通道错/超限 | 停止接受输入和新 turn，按已知提交阶段停止后端；可写时 closing(error) 和合法 result，写不了时 worker 归为 unknown |
| worker stdin EOF | adapter 将其视为父控制连接失联，停止本次任务和工具，不作为 prompt 结束继续无限运行 |
| adapter stdout EOF 或非零退出，无完整合法 result | worker 保存 unknown 及已有的有限内容；不得用日志替代最终结果，不重开 adapter |
| stop / 已设置的 deadline 到期 | adapter 调用正式中断并继续观察；显式期限存在时 worker 也设置对应截止计时，必要时只停止可证明归属的后代。deadlineAt 为 null 时不因运行时长触发停止 |
| result 后 adapter/后代仍活跃 | worker 有界收尾并保持 unknown，不能先报告 completed |
| 未得到 delivery | 已写入连接的父输入为 unknown；未写入的为 notSubmitted。不存在自动重放 |

deadlineAt 非 null 时，worker 和 adapter 的执行计时都由该固定时刻换算为本地剩余时间；新消息不能延长。deadlineAt 为 null 时，worker、adapter 和子工具桥接都不创建执行期限计时器；单次 receive/wait 的窗口仍有界。停止宽限最多 30000 ms，宽限消耗在本次收尾中，不能每次 stop 重置。未确认本地/远端停止时保存 unknown 和控制证据，而非伪造 cancelled。

cancelled 要求本次存在停止意图、本地执行已停止；已经提交时还需适用的真实远端停止证据。failed 要求确认输入/服务失败且没有仍可能活跃的冲突。unknown 表示证据不足，不授权重跑。

有限 stderr 用于诊断，不归档完整服务事件。8 MiB 限额用于停止异常高输出任务；累计超额时即使已有合法服务结果，也按资源超限降为 `unknown`（`diagnosticLimitExceeded`），但**绝不清空已原子落盘的 `answer.md`**。

正常服务 `final.json` 由存活 worker 写入，不接受 adapter 指定任意输出路径。worker 已确认丢失且没有 `final.json` 时，[停止、失联与结果缓存](runtime.md#停止失联与结果缓存)规定的父侧观察只可固化一次 `unknown`（`workerLost`），保留已有的 `answer.md` 或 `draft.md` 证据并沿用首次确认失联时固定的 `terminalAt`。仅当 `!workerAlive` 且本地无完整 `answer.md` 时，显式 `read --recover` 可发起一次性只读 `recover` 短连接，将唯一匹配的后端完成轮次原子写入独立 `recovered.md` 与 `recovery.json`，不覆写 `answer.md` 或 `final.json`。

### 7. 通用初始化与 Worker 拥有的子侧通信桥

每次 adapter 初始化均调用 `descriptor.negotiate(context)`；所有 adapter、所有 communication 值均执行。context 包含本次 workspace、安装配置、解析后的后端选项、有效环境及可检查资源。协商只读，不提交模型、不修改用户配置、不读最新 AW store。它同时返回环境与命名能力（`communication`、`resume`、`recovery`）的候选；具体 executable、准备参数及权限规则计划只留在 adapter 内存，不加入 wire。

环境检查确认所需 CLI 或插件绑定可按当前平台规则找到并执行。Codex 遵守 codexCliSource 的完整选择规则；Claude/Pi/ACP 使用有效 PATH（Pi 在 Windows `.cmd` shim 下匹配 `@earendil-works/pi-coding-agent` / `pi`，ACP 可使用显式 `acpCommand`）；插件使用已核验的命名路由和 revision。缺失、不可执行、平台不支持分别返回稳定原因；不得以通讯 unsupported 代替。选定入口固定，失败不切换来源或重发。可执行有界无模型的原生初始化/查询，不建独立能力服务或持久健康缓存；该检查不证明认证或账户/模型资格。

候选 capabilities 必须分别提供 `communication`、`resume` 与 `recovery`；`resume` 候选为 `{supported:boolean}`，`recovery` 为 `{status:"enabled"|"unsupported"}`。公共 helper 校验环境及三项能力候选，仅环境可用才进入准备。恢复按请求 resume=false 映射 disabled，否则依候选映射 enabled/unsupported；传入 sessionId 而后端不支持时明确失败。`communication=false`（传 `--no-interactive` 或配置 `communication: false`）时 worker 不创建私有桥也不传递 `runtime.communication`，适配器跳过通讯检查、挂载及说明，但不跳过环境或权限模式。权限策略或平台能力不支持通信时（如 Claude 显式 `deny`/`ask` 拦截或 ACP 后端不支持/拒绝 stdio MCP），协商期降级为 `unsupported` 并附诊断继续执行；用户配置损坏（如 `claudeSettingsInvalid`）、资源缺失或协议错误仍明确失败并收尾，不能降为 unsupported。

候选 supported 不等于 ready。准备阶段读取 `start.runtime.communication`、完成后端无模型初始化、挂载实际工具并生成说明；全部必要准备成功后才发送 enabled ready，再提交首次模型输入；若适配器报告 `unsupported` 或失败退出，worker 立即关闭并回收私有桥目录。插件适配器直接挂载 `start.runtime.communication.mcpServer` 或 `script`（支持任意语言实现），无需重复实现 MCP server 或私有文件桥；声明、实际入口及说明必须一致。

外部通讯 prose 的唯一来源为 `commands/assets/communication-instructions.md`（Codex、Claude Code、Pi、内建 ACP 与第三方 `plugin` 适配器均统一通过 `renderCommunicationInstructions` 渲染）。模板按公共、MCP/tool/command、被动输入和主动收件片段组合，不在 common 或各适配器中维护另一份文案。只在 enabled 时生成；模板或安装资源缺失按 runtime resource 错误失败，不退回旧固定文案。native 不注入这些外部桥指令。

MCP 片段使用实际注册工具名；`tool` 片段（`<!-- aw:tool -->` 与 `<!-- aw:active-receive-tool -->`）供内建 Pi 扩展工具等非 MCP 原生工具载体使用（校验 `sendTool`/`receiveTool`，禁止传 `serverName`，不提及 MCP）；command 片段供非 MCP 第三方 `adapter: "plugin"` 适配器使用 `runtime.communication.script`（`message.mjs` + `--bridge <binding.json>`）生成完整 send/receive 调用：@@SEND@@ 使用 send --text MESSAGE_TEXT，@@SENDFILE@@ 使用 send --text-file MESSAGE_FILE；保留私有 binding，不要求模型填 run ID 或路径。按实际命令工具 shell 正确引用；未知 shell 不使用伪通用引用。in-turn 明确当前上下文自动输入，turn-boundary 明确等当前轮结束，none 不承诺自动输入。通信启用时按实际载体分别选用 `active-receive-mcp`、`active-receive-tool` 或 `active-receive-command` 主动收件片段，要求子代理发送阻塞问题后**立即调用 `receive_parent` / `receive` 等待回复**（默认 600000、最高 1800000 ms），没有待处理输入及必要答复时通过 `idle` / `drain` 正常关闭，不增加 idle 保活或周期拉取。

公共片段保留 24 KiB（24,576 UTF-8 字节）单条上限、无累计额度、不自动拆分/截断/重发不明消息、自动输入不由 receive 重放、父消息不扩张授权，以及最终结果不能由过程消息替代。角色只含角色内容，初始任务组合一次；后续输入保留协作标识，不重复整份角色与说明。

私有子侧通信桥（`commands/scripts/runtime/adapter-channel.mjs`、`message-mcp.mjs`、`message.mjs`）由 `worker.mjs` 在 `communication: true` 时统一创建、调度和清理（位于 `<execDir>/bridge`）：

- **唯一队列与调度**：worker 从 outbox 读取的每条父输入都进入同一共享调度器。若子侧存在活跃的 `receive_parent` / `receive` 等待者，直接交付该调用并删除父正文副本；否则依据适配器声明的 `passiveDelivery` 决定何时通过 v8 `message` 帧下发——`in-turn` 立即下发，`turn-boundary` 保留在桥中直至适配器发送 `idle` 再下发，`none` 始终保留给显式收件。已经下发给适配器的输入绝不再交给 `receive_parent`；反之已由 `receive_parent` 领走的输入绝不再下发为 v8 `message`。
- **`awaitingParent` 阻塞态发布与防假唤醒写序**：当子代理调用 `receive_parent` / `receive` 且无待投递输入时，`worker.mjs` 原子发布 `snapshot.json.awaitingParent = true`；收到父输入、等待超时或桥关闭时原子更新为 `false`。父侧 `send` 入队时记录当前最高事件序号 `ackSeq`（没有事件时为 `0`）。投递成功后，`worker.mjs` 必须**先**原子写入 `snapshot.json`（`awaitingParent: false, lastDeliveredSeq: Math.max(lastDeliveredSeq, ackSeq)`），**之后**再 `unlink` 对应 `outbox/` 记录；父侧 `wait` / `run --wait-ms N` 仅在目标处于 `running`、`snapshot.awaitingParent === true` 且 `outbox/` 为空时触发自动唤醒。入队后的新事件仍会在下一次阻塞等待时显示。
- **子→父消息**：子侧工具调用 `send_parent` / `send` 后，经私有桥直接由 worker 落盘为 `events/` 中的递增事件文件（校验单条 24 KiB 上限，不依赖适配器转发；适配器若另发合法 v8 `message` 帧仍受协议支持）。
- **私有资源与关闭**：私有文件布局、随机绑定值和内部等待请求标识不构成适配器合同；单次工具返回后删除请求/响应，不保存工具历史。worker 在 `ready` 非 enabled、`drain`、`closing`、`stop` 或进程退出时幂等关闭桥，唤醒等待工具为 `closed`，未分配输入结算为 `notSubmitted`，在途输入等待 `delivery` 或按实际证据结算，并删除 `<execDir>/bridge` 临时目录。

对子代理公开的工具只有：

| 工具/脚本操作 | 输入 | 结果 |
| --- | --- | --- |
| `send_parent` / `send --text TEXT` / `send --text-file PATH` | 非空正文；脚本只接受文本或文件，拒绝缺参、互斥和 -，不读取 stdin | `submitted` or an explicit error; no implicit wait |
| `receive_parent` / `receive --timeout-ms N` | timeoutMs 可选，默认 600000，整数 0–1800000 | `received` with the assigned text, `timeout`, or `closed`; no cursor/history/replyTo |

receive 在一条输入可分配时提前返回；有多个显式 receive 时只允许一个活跃调用，其余返回 `receiveAlreadyPending`，避免额外多消费者合同。MCP 和脚本均使用以上语义和 24 KiB 单条正文上限。子侧保留工具输出合同：首行为 `send_parent: <outcome>` 或 `receive_parent: <outcome>`，可选 code 和 JSON 字符串 message。received 正文保留原文，使用独立 `BEGIN_MESSAGE:TOKEN` / `END_MESSAGE:TOKEN` 行包围；TOKEN 是每次输出生成且不出现在该正文中的 8 位小写十六进制值，正文前后各有 framing LF，不 trim 原文。MCP 标准 envelope 只由包装处理，不把父输入混入工具状态或说明。工具成功状态使用 submitted/received，空结果使用 timeout/closed，错误使用明确的英文 code。

MCP 始终注册 send/receive 两个工具，脚本也始终提供两个入口，不提供 send-only 模式。需要问答才能继续时保持任务开放并采用默认 10 分钟响应式收件；输入或 closed 提前返回，明确更短窗口及剩余 run 时限可缩短它，deadline 或 close 必须唤醒等待。工具 schema/help 拥有参数规则，单一模板补充生命周期和输入语义。

### 8. 最低合同验收

从真实 adapter 进程及公开 helper 入口验证，使用隔离目录及 fake backend。以下各风险只在最低足够真实的层级覆盖：

1. JSONL 的半帧、多帧、Unicode 分片、未知字段、非法 UTF-8、EOF 半帧及大小边界。
2. `start` 必填 `communication`/`resume`/`permissionMode` 及后端专属对象（`codex`/`acp`/`options` 互斥）；`ready` 必填 `communication`/`resume`/`recovery`；默认 `communication=true` 建桥并在策略/平台受限时降级 `unsupported`，`--no-interactive` 或配置 `communication: false` 跳过桥与说明但仍检查环境及权限模式；`draft`/`answer` 整块脱敏、跨块凭据保护与后置故障不清空 `answer.md`。
3. 双向正文完整且不翻译，24 KiB 正文边界及 256 KiB 编码容器有效；非破坏性事件文件按 `--since SEQ` 游标可重读；名称符合 ASCII 规则，程序输出为英文；重复正文两次、身份固定、内部 ID 关联、重复/未知 delivery 拒绝。
4. 慢输出回压下仍可接收 stop；deadlineAt 为 null 时跨过旧 30 分钟仍运行，显式 deadline、EOF、adapter 崩溃不重启任务。
5. 一个后端 turn 完成时不会误认 run 结束；closing 与父输入交错时分类可查。
6. result 唯一且必须最后；日志、非空正文、单一退出码不能替代服务和本地收尾证据；completed 使用实际后端进程退出码；stderr 超过 8 MiB 后降为 `unknown` 但完整保留已落盘 `answer.md`。
7. submitted 删除父正文；未提交/未知写入 `gaps/` 保留摘要；不存在自动重放。
8. MCP/脚本/自动输入共用调度，关闭唤醒等待，未等待的消息不被两个入口重复消费。
9. 不支持通讯与回拉的第三方只实现最小生命周期（`recover` 返回 `unsupported`）也可运行。
10. 从实际安装产物启动所有入口及工具；引用的模块/脚本闭包完整，不依赖开发源码路径。
11. 在原生 Windows 上验证 argv、UTF-8/CRLF 保真、后台存活、双向工具、真实后端退出证据、stop/显式 deadline/EOF、默认无期限及所属后代清理；覆盖私有访问控制、文件占用和 junction/重解析链接保护。共享进程与 foreign 资源不受影响。
12. `wait`/`receive` 的默认长等待和上下界有效；`wait --mode all` 收齐全部终态；`read --offset --limit` 遵守 UTF-8 字符边界。
13. `binding` 与 `resume` 解耦，在 ready 前及运行中持久保存 `sessionId`/`turnId`；冲突 sessionId 或恢复 ID 不符均按合同拒绝。`run --resume` 保留历史执行目录且各自按 72h 默认 TTL 独立过期；`send` 终态报 `runEnded` 不暗中续跑。
14. `read --recover` 仅在 `!workerAlive` 且无 `answer.md` 时发起只读短连接，严格按 `turnId` 匹配防串轮（缺或不明报 `recoveryAmbiguous`），成功写入独立 `recovered.md`/`recovery.json` 且不改写 `localTreeStopped`；真实后端回拉、会话续跑与平台支持须另取真实运行证据，fake 不构成产品支持验收。

真实后端的输入、审批、会话恢复/停止和模型是否按期望回应仍需单独验证，fake 只验证本地协议及副作用。
