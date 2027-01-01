# 运行生命周期与平台支持

[适配器文档索引](README.md)

## 命令输出合同

程序控制 token、code、help、工具描述与诊断使用英文；任务、父子消息和最终正文保留原语言。敏感值按整块脱敏规则处理。

父侧公开 7 个正交动词：`run`、`wait`、`read`、`stop`、`list`、`send`、`inspect`。`run` 支持 `--prompt TEXT`、`--prompt-file PATH` 及显式 `--prompt -`（从 stdin 读取 UTF-8）；`send` 支持 `--text TEXT`、`--text-file PATH` 及显式 `--text -`（stdin）；供非 MCP 第三方 `plugin` 适配器使用的子侧通信脚本 `commands/scripts/message.mjs` 仍仅接受 `--text TEXT` 或 `--text-file PATH`、拒绝 `-` 与 stdin。单值参数重复、输入形式互斥冲突、跨命令参数或未知参数返回 `argumentsInvalid`、`exit=2`，并在已知子命令下附带单行紧凑 `Usage` 及唯一近邻选项提示（`Did you mean ...?`）。

`aw command show <来源>/agent-subagent` 列出包内操作。`run|wait|read|stop|list|send|inspect --help`（或 `-h`）在读取任务配置、扫描运行目录或启动 worker 前直接返回。

6 个运行动词（`run`/`wait`/`read`/`stop`/`list`/`send`）均支持 `--json`（输出等价单行 JSON 对象 `{ operation, ...data }`；失败时在 stdout 输出 `{ operation, error: { code, message, run?, recoveryActions? } }`）与 `--diagnostics`（展开常规与完整诊断及 `initialization`）；`inspect` 沿用现有探测与 `--json`/`--diagnostics` 合同。默认隐藏常规诊断（`codexExecutableSelected`、`communicationPermissionExisting`、`communicationPermissionAdded`、`communicationPermissionSession`、`profileFieldIrrelevant`、`hookTrustBypassed`）并汇总重复告警。

输出采用 UTF-8 和 LF，文件优先交付，默认文本模式仅报增量与异常（`--json`、`read --meta` 与 `--diagnostics` 保留全部完整结构化字段）：

| 命令 | 紧凑文本输出形态 | 关键行为 |
| --- | --- | --- |
| `run` | 异步：`run <handle> state=starting [prev_execution=<execId>]`；`--wait-ms N`（正数）：`run <handle> state=<state> [answer=<kind> bytes=<N>] [exported=<abs>\|path=<abs>] ...` | 默认 `--wait-ms 0` 确认 worker 身份后立即返回（`exit=0`，`--resume` 附 `prev_execution`）；`--wait-ms N`（`1..1800000` ms）等待终态。遇子代理阻塞提问（`awaitingParent`）立即以 `state=running awaiting_parent=true next_since=<N>` 与未答复 `event` 行唤醒（`exit=0`）；窗口到期同样返回 `state=running`（`exit=0`）；等待中被 `SIGINT`/`SIGTERM` 中断时先输出句柄并保持后台运行、再以 `130`/`143` 退出；达到终态时 `completed` 退出 `0`、其余退出 `1`。 |
| `wait` | 单句柄：`wait status=<settled\|ready\|events\|error\|timeout>`；多句柄：`wait mode=<any\|all> status=<...>`，后接每个目标的 `run <handle> [name=<name>] ...` | 接受 1–16 个不同句柄；`--mode any`（默认）或 `--mode all`；`--wait-ms N`（默认 `600000`，范围 `0..1800000` ms，到期返回 `status=timeout` 且保持后台运行）；未传 `--since` 时两种模式遇任意运行中目标进入阻塞且 `outbox/` 为空时，立即返回 `status=events` 并附未答复 `event` 行。若同批其他句柄出错，退出码为 `1`；单句柄传 `--since SEQ` 按精确游标 `seq > SEQ` 重放事件；多句柄与非终态恒不内联正文。 |
| `read` | `run <handle> state=<state> [answer=<kind> bytes=<N>] ...`，满足内联条件或分页切片时在 `---` 分隔行后输出原文 | 幂等读取最佳已存正文（`answer.md` > `recovered.md` > `draft.md` > `missing`）；支持 `--execution EXEC_ID`、`--meta`（完整字段）、`--offset N --limit N`（返回 `slice`/`next_offset`/`eof` 并省 `path`）、`--output-file PATH`（显式导出不内联，仅显 `exported=<abs>`）、`--since SEQ`、`--recover`。终态未传 `--since`/`--meta`/`--offset` 时附未交付缺口 `input` 行。 |
| `stop` | `stop <handle> local_stopped=<true\|false> remote_stop_confirmed=<true\|false\|unknown>` | 最多等待 30 秒确认所属本地进程树停止；未确认时附 `code=localStopUnconfirmed`、`exit=1`。 |
| `list` | 首行 `list`，后接按最近更新降序排列的 `run <handle> name=<name> state=<state> answer=<kind> [bytes=<N> path=<abs>] [executor=<k>] [model=<m>] [source=recovered] [local_stopped=false] [workspace=<dir>]` | 批量校验归属（最多扫描 256 目录，默认返回 20 条、当前工作区，可用 `--all-workspaces`、`--state`、`--limit`）。省略 `execution`、`source=live`、`local_stopped=true` 与毫秒时间戳 `updated_at`（`--json` 仍保留）。损坏或他属目录静默跳过。 |
| `send` | `send <handle> id=<hex32> delivery=<queued\|unknown>` | 仅限运行中且通信已启用的任务；终态返回 `runEnded`（`exit=1`）并引导 `run --resume <handle>`。 |

- **紧凑文本投影与异常凸显**：常规 `run --wait-ms N`、`wait`、`read` 仅报增量与异常，并去重交付路径——已内联正文时省略私有 `path`（若同时 `run --output-file` 导出成功保留 `exported=<abs>`）；未内联但导出成功时仅显 `exported=<abs>`；未内联且未导出时显 `path=<abs>`。镜像失败（`mirrorOutputFailed`）时始终显示私有正文路径。正文未内联时，`--diagnostics` 与 `--json`（非 `--meta`）回执可包含分页读取提示 `read=`。凡终态且 `localTreeStopped !== true` 必显 `local_stopped=false`（终态 `true` 与非终态省略）；仅在回拉正文显 `source=recovered`、`read --recover` 显 `recovery_status`、未传 `--model` 或实际不一致显 `model=<actual>`、请求通信被策略/平台降级显 `communication=unsupported`、确认不支持续跑显 `resume=false`，非 `completed` 终态显 `generation_started`/`backend_exit_code`/`remote_stop_confirmed`/`code`/`message`。
- **单任务短回答自动内联与导出保内联**：单句柄终态 `run --wait-ms N` 与单句柄终态 `wait --run X` 即使经 `run --output-file PATH` 成功写出了导出文件，只要正文 `bytes <= inlineBytes`（默认 `6144` UTF-8 字节，范围 `0..32768`）且调用方未显式传 `--inline-bytes 0`，**仍照常在 `---\n` 后内联正文**，避免父代理再多跑一轮读盘；常规 `read --run X`（未传 `--meta`/`--output-file`）同样默认内联，而显式导出动作 `read --output-file PATH` 继续不内联。**调用方约束：单席需要阅读结果时不要传 `--inline-bytes 0`；回执已在 `---` 后内联正文时直接使用，不再二次读盘读取导出文件。**超限、非终态 `run --wait-ms N`/`wait` 或多句柄 `wait` 绝不内联，仅返回交付路径与 `bytes`。
- **附加记录行**：在 `run ...` 元数据行之后、`---` 之前，按需输出 `initialization <JSON>`、`diagnostic code=...`、`event seq=... type=...` 与未交付缺口 `input id=... status=... code=...`。
- **三项正交证据**：`state`（`starting`/`running`/`closing`/`completed`/`failed`/`cancelled`/`unknown`）、`answer`（`complete`/`draft`/`missing` + `source=live|recovered`）与 `local_stopped`（`true`/`false`）独立存储与展示。操作失败的文本诊断写 stderr，退出码 `0` 受理/成功、`1` 操作失败、`2` 输入参数无效。

### 通信能力与内部提示词

`--json` 与 `read --meta` 公开完整 `communication=true|false|pending` 和独立的 `resume=true|false|pending`（默认紧凑文本仅在降级或不支持时分别凸显 `communication=unsupported` 与 `resume=false`）。单次 `run`（含 `run --resume`）的有效通信开关为 `!request.noInteractive && executor.communication !== false`：默认开启双向通信，传入 `--no-interactive` 或执行器配置 `communication: false` 时静默关闭通信桥（不报错）。启用通信即同时具备发送和主动接收。

Adapter v8 的 `initialization.capabilities` 同时包含 `communication`、`resume` 与 `recovery`（`{ status: "enabled" | "unsupported" }`）。`transport` 与 `passiveDelivery` 仅在 adapter/worker 内部使用，不直接暴露为父侧控制开关。

Codex、Claude Code 与内建 ACP（含 `agy` 等 9 预设）均使用每次执行的私有 stdio MCP server：Codex 在非完整权限时为两项私有工具注入 `approval_mode=approve` 并固定设置 `tool_timeout_sec=1860`；Claude Code 合并精确 `--allowedTools` 并在命中显式 `deny`/`ask` 规则时优雅降级为 `communication: { status: "unsupported" }`（附 `communicationToolDenied`/`communicationToolApprovalRequired` 诊断，继续按原 `permissionMode` 执行）；ACP 仅放行已核验私有通信工具（`agy` 预设附 `eagerMcpServers` 与 `kind==="other"` 精确工具名识别），后端不支持或拒绝 stdio MCP 时降级为 `unsupported`。内建 Pi 使用 `transport: "tool"` 随包零依赖私有扩展直调 `adapter-channel`（`AW_SUBAGENT_PI_*` 环境变量于扩展加载期读取后即刻抹除；普通 `--tools`/`-t` 白名单自动合并两项私有工具；命中 `--no-tools`/`-nt`、匹配私有工具的 `--exclude-tools`/`-xt` 或增量 `-<tool>` 时优雅降级为 `unsupported` 并附 `communicationToolDenied` 诊断）。通用命令行脚本 `commands/scripts/message.mjs` 与 `runtime.communication.script` 完整保留供非 MCP 第三方 `adapter: "plugin"` 使用。具体边界见 [配置权限模式](configuration.md#执行器权限模式)、[Pi 适配器](pi.md) 与 [ACP 适配器](acp.md)。

子代理通信提示词统一由 `commands/assets/communication-instructions.md` 按 common、transport、passiveDelivery 与 active-receive 片段组合，仅在通信协商 `enabled` 时注入（Codex、Claude Code、内建 Pi、内建 ACP 与第三方 `plugin` 适配器共用该唯一来源），并明确引导子代理仅在发送阻塞问题后立即调用 `receive_parent` / `receive` 等待回复。

## 非破坏性读取、遇阻自动唤醒与交互游标

`wait` 保持只读。`run --wait-ms N` 的等待阶段也只观察已启动的执行记录。事件重放保留原始记录和游标，可重复读取。

1. 运行中交互事件（子代理 `message` 与父输入 `delivery` 缺口）按递增序号落盘在 `<execDir>/events/<16位序号>-<随机hex>.json`，保留至该执行目录随 TTL 回收。
2. **遇阻自动唤醒（`awaitingParent`）**：子代理调用 `receive_parent` / `receive` 进入阻塞等待且无待投递输入时，`worker.mjs` 原子更新 `snapshot.json` 的 `awaitingParent: true`。父侧 `send` 入队时记录当前最高事件序号 `ackSeq`（没有事件时为 `0`）。投递成功后，`worker.mjs` **先**原子写入 `snapshot.json`（`awaitingParent: false, lastDeliveredSeq: Math.max(lastDeliveredSeq, ackSeq)`），**再**删除对应 `outbox/` 记录。父侧 `run --wait-ms N` 与 `wait`（1–16 个句柄，无论 `--mode any` 还是 `--mode all`）在未显式传 `--since` 时，若观察到任意 `running` 目标满足 `snapshot.awaitingParent === true` 且 `outbox/` 为空，即刻返回（`wait` 为 `status=events`，`run --wait-ms N` 为 `state=running`），输出 `awaiting_parent=true`、`next_since=<最新序号>` 及 `seq > (snapshot.lastDeliveredSeq ?? 0)` 的全部未答复 `event` 行。即使输出被宿主截断，只要子代理仍在等待，重跑 `wait` 仍完整复现。
3. **精确游标重放（`--since <SEQ>`）**：单句柄显式传 `wait --run <handle> --since <SEQ>` 或 `read --run <handle> --since <SEQ>` 仍按 `seq > SEQ` 精确过滤并输出新的 `next_since`（首次 `0`，重传原值可无损重读）。
4. 同一批多句柄 `wait` 中，单个句柄的读取或归属错误输出 `code`/`message` 并使该次命令返回 `exit=1`，不影响同批其他有效句柄返回状态与路径。读取 `failed`/`cancelled`/`unknown` 终态本身仍 `exit=0`。

## 文件输入与输出

`run` 必须二选一提供 `--prompt TEXT`（含 `--prompt -` 读 stdin）或 `--prompt-file PATH`；父侧 `send` 同理二选一使用 `--text TEXT`（含 `--text -` 读 stdin）或 `--text-file PATH`。子侧通信脚本 `message.mjs` 仍只接受 `--text TEXT` 或 `--text-file PATH`、拒绝 `-` 与 stdin。文件参数值 `-` 统一按参数错误拒绝（父侧 `argumentsInvalid`，子侧 `invalidArguments`，`exit=2`）。相对输入/输出路径均按调用者 `cwd` 解析。

输入文件必须指向普通文件，拒绝目录、FIFO、设备或末段 symlink；读取一次并按严格 UTF-8 校验，不去 BOM、不 trim，排除全空白与 NUL。`prompt` / `prompt-file` 最大 256 KiB，默认底线与全部附加 `--instructions-file`（最多 16 个，按序以 `\n\n` 连接）合计最大 256 KiB，合成 prompt 最大 524,352 bytes；父侧与子侧消息文本最大 24,576 UTF-8 字节（24 KiB）。

- **`run --output-file PATH`**：启动前将父目录规范化为真实目录并校验无 reparse-point、目标路径不存在且非末段 symlink（冲突报 `outputFileExists` `exit=1`，非法路径报 `outputFileInvalid` `exit=2`）。worker 原子落盘 `answer.md` 后，首轮以 `wx`（0600）独占创建目标并记录其 inode 归属，交互后续轮次仅在打开描述符仍指向同一 worker 自建 inode 时原地更新（绝不通过路径覆写外部替换文件）；若镜像失败，保留 `answer.md` 并在 `final.json` 记入 `mirrorOutputFailed` 诊断。
- **`read --offset N --limit N`**：按 UTF-8 字符边界安全切片读取 `answer.md` / `recovered.md` / `draft.md`。若 `offset` 越界或落于多字节 UTF-8 续字节中间报 `offsetInvalid`（`exit=2`）；切片末尾若截断多字节序列则自动向前回退 1–3 字节（若 `limit > 0` 但容不下单个字符报 `limitInvalid` `exit=2`），返回精确 `slice`、`next_offset` 与 `eof`。
- **`read --output-file PATH`**：以独占创建（`wx`，0600，不覆盖已有文件或 symlink，不自动建父目录）导出完整正文或当前 `--offset --limit` 切片，成功回执带 `exported=<abs>`。导出文件不纳入 run TTL 清理。

内置默认底线缺失或超限返回 `installedRuntimeMissing`（`exit=1`，需 sync/reinstall）；附加 `--instructions-file` 无效或合计超 256 KiB 分别返回 `instructionsInvalid` / `instructionsTooLarge`（`exit=2`，附 1-based 序号）。

## 停止、失联与结果缓存

### 1. 用户目录、恢复与过期

运行资料根目录固定为当前操作系统用户 home 下的 `~/.aw-subagent`（POSIX 目录 0700、文件 0600；Windows 等效私有 ACL 与 reparse-point 防护）。句柄为 `aw8-<id>-<key>`（11 字符 Base64URL `id` + 22 字符 Base64URL `key`，区分大小写），仅接受当前 v8 句柄格式。每个运行目录采用**单写者分文件布局**：

```text
~/.aw-subagent/<run-id>/
  current.json                     # 唯一写者: 父侧 `run`（创建与 `--resume` 原子切换）
  executions/
    <unique-execution-id>/
      execution.json               # 不可变（父侧 `run` 发布前一次写入）
      launch.json                  # 短期启动包（父侧写入，worker 读取后 unlink）
      owner.json                   # 分阶段交接：父侧写 worker 身份 → worker 写 processes/terminalAt → 仅 !workerAlive 后父侧可补写 workerLost/stop
      snapshot.json                # 唯一写者: worker（状态、初始化能力、answerKind/answerBytes、awaitingParent、lastDeliveredSeq、诊断摘要）
      binding.json                 # 唯一写者: worker（sessionId、turnId、turnBaseline、recoverable）
      draft.md                     # 唯一写者: worker（整块脱敏后原子覆盖，不含思考与工具 I/O）
      answer.md                    # 唯一写者: worker（整块脱敏后原子发布；落盘后永不因后置故障清空）
      final.json                   # 唯一写者: worker 退出时（或 !workerAlive 后父侧 workerLost 补写一次）；纯元数据
      recovery.json                # 唯一写者: 父侧 `read --recover`（仅 !workerAlive 且无 answer.md 时写入）
      recovered.md                 # 唯一写者: 父侧 `read --recover`（与 recovery.json 同阶段原子发布）
      events/                      # 唯一写者: worker（communication=true 追加；永不因 wait/read 删除，随执行 TTL 回收）
      outbox/ & gaps/              # communication=true 使用，沿用无重发原则与先写 snapshot 再删 outbox 写序
      stop.json                    # 唯一写者: 父侧 `stop`
      adapter/ & bridge/           # 临时目录，本地进程树确认停止后清理
```

**核心不变量**：
1. **正文读取优先级严格单调不降级**：`answer.md`（`complete`, `source=live`） > `recovered.md`（`complete|draft`, `source=recovered`） > `draft.md`（`draft`, `source=live`） > `missing`。任何后置写入或重复 `--recover` 均不覆盖更高等级正文。
2. **整块脱敏**：`redact()` 始终作用于完整 `draft.md` / `answer.md` / `recovered.md` 全文，跨增量块拆分的凭据不得以明文落盘。
3. **三项证据正交**：即使 `answer.md` 已完整落盘，后置 `stderr > 8 MiB`、adapter 非零退出、`localStopTimeout` 或 `scratchCleanupFailed` 仍保留 `answer.md` 并如实记录 `state=unknown`、`answer=complete` 与 `local_stopped=false|true`；完整正文不放宽续跑所需的 `local_stopped === true` 安全门禁。

**显式续跑（`run --resume <handle>`）**：要求原执行已达终态、未过期、`resume=true`、已绑定 `binding.json.sessionId` 且确认本地进程树停止（`local_stopped=true`）。预检通过后在现有 `executions/` 容器内新建独立执行目录 B，原子更新 `current.json` 指向 B 并启动新 worker，**保留旧执行目录 A 不删除**（异步回执附 `prev_execution=<execA>`）。历史执行在各自 `terminalAt + TTL` 到期前可通过 `read --run <handle> --execution <execId>` 只读回看。续跑复用冻结的执行配置（校验来源身份、插件版本、内容摘要及插件适配器 revision；变化报 `resumeExecutionChanged`），重新解析 `envFrom` 并支持本次指定 `--no-interactive`/`--output-file`/`--deadline-ms`（默认按执行器配置开启通信，`--output-file` 不继承上轮设置）。

**只读后端回拉（`read --run <handle> --recover`）**：
- 若本地已有 `answer.md`，幂等直接返回原完整正文（`recovery_status=already_complete`）且不拉起后端。
- 若 worker 仍存活，拒绝返回 `recoveryWorkerAlive`（`exit=1`）。
- 仅在 `!workerAlive` 且无 `answer.md` 时，读取 `binding.json` 与 `execution.json`，发起一次性 Adapter v8 `recover` 短连接（15 秒上限，零模型生成）：Codex 调 `thread/read` 严格按 `binding.json.turnId` 匹配唯一目标轮；非 `--no-session` Pi 经一次性离线只读 RPC 调 `get_entries` 严格沿 `leafId` 活跃分支校验唯一 `binding.json.turnId`；缺少或无法证明唯一轮次归属时均拒绝返回 `recoveryAmbiguous`，绝不回退读取最后一轮（`lastTurn`）；其余后端及 `--ephemeral` / `--no-session` 报 `recoveryUnsupported`。
- 回拉成功后将脱敏正文与元数据原子写入独立 `recovered.md` 与 `recovery.json`，返回 `answer=complete source=recovered recovery_status=recovered`，**不修改原执行的 `local_stopped` 或 `final.json`**。失败保留已有 `draft.md`，绝不自动重发任务。

**保留期与独立过期扫描**：`subagentRetentionHours` 默认 **72 小时**（允许 `0` 至 `floor(Number.MAX_SAFE_INTEGER / 3,600,000)` 整数，`0` 表示永不过期且不扫描）。正 TTL 从每个执行目录自身的 `terminalAt` 起算，各轮历史执行独立过期；读取、`list`、拒绝的 `send` 与重复 `stop` 均不续期。入口元数据 `current.json` 仅在 `executions/` 容器为空且其 mtime 严格超过 `max(2 × TTL, 24 小时)`（默认 72 小时对应严格超过 144 小时）时清理。

有效运行命令（`run`，包括 `run --wait-ms N`，以及 `read`/`stop`/`list`/`send`）在参数通过后以独立短扫描子进程异步触发 `scan-expired.mjs`（共用根目录 `.scan-lock` 非阻塞独占，单轮最多检查 128 个 run，逐执行目录核验归属、过期与本地已停后回收；所有清理失败静默跳过，绝不影响前台或删除 foreign/shared/symlink 资源）。

### 2. stop 与任务状态

| 状态 | 含义 |
| --- | --- |
| `starting` | worker 存在，尚未确认 ready；可 `wait`/`read`/`stop` |
| `running` | 本次任务开放；通信已启用（`communication=true`）时允许 `send` |
| `closing` | 已停止接受新输入，正在停止/提交结果并核对本地收尾 |
| `completed`/`failed`/`cancelled`/`unknown` | 本次终态已固定；`read` 可在保留期内幂等重读，满足条件后可用 `run --resume` 启动下一执行 |

运行期间，内建适配器每 500 ms、worker 每 1000 ms 采样所属进程树。各自连续 3 次观测失败才中止任务，成功一次即清零。独立的 `wait` 按句柄计数，连续 3 次 `runObservationFailed` 或等待窗口到期时仍无法观测，返回该错误并以 `1` 退出。启动身份核验、恢复和停止确认均不适用此重试规则。

`stop` 写入 `stop.json` 并在 30 秒窗口内等待 worker 与本地所属进程树退出；未确认停止时返回 `local_stopped=false`、`code=localStopUnconfirmed`（`exit=1`），重试 `stop` 即可，绝不将超时伪报为 `cancelled`。worker 失联时仅按已登记 PID、启动身份与归属 token 清理剩余所属进程。

**worker 失联且未写入 `final.json`**：`wait` 与 `run --wait-ms N` 保持只读，确认原 worker 不再存活且无 `final.json` 时仅在回执中合成 `state: "unknown"`、`code: "workerLost"`（不写盘）；`read`/`stop`/`send`/`run --resume` 等非只读观察则先固定一次 `terminalAt`，再由父侧原子写入一次 `final.json`（`state: "unknown"`, `code: "workerLost"`），并如实保留已落盘的 `answer.md`（`answerKind: "complete"`）或 `draft.md`（`answerKind: "draft"`）路径与字节数，绝不用空文本覆盖已有草稿或正文；开启通信时将遗留 `outbox/` 按 `queued`→`notSubmitted`、`writing`→`unknown` 结算入 `gaps/`。

## 平台绑定与自省

父侧命令通过 `aw command run <来源>/agent-subagent/<平台> -- <子命令>` 选择已应用的平台快照（`<平台>` 覆盖 7 个 Native 平台与本机 `generic`；同一 `AW_HOME` 下使用 `generic` 目录的第三方客户端共用 `generic` 快照与 `installedIdentity.platform === "generic"`）。当前平台的 TTL 仅用于该平台的运行记录。异平台句柄可用于 `wait`/`read` 或本机 `stop`；运行中异平台 `send` 返回 `platformMismatch`，异平台 `run --resume` 返回 `resumeExecutionChanged`。

`inspect` 离线列出当前平台已配置的外部执行器及其自动路由范围。`inspect --all` 并行探测全部 `auto` 外部执行器；`inspect --executor <key> [--executor <key> ...] [--include-explicit] [--include-legacy] [--json]` 精确查询外部执行器的可用模型、推理强度、全局 `modelProfiles` 叠加结果与环境（`native` 返回 `nativeUnsupported`；默认折叠旧代模型至底部 `legacy_models`，文本模式仅在共享菜单的模型数至少为 2 且多于档位未知的模型数时，将最常见的 `(efforts, tier_efforts)` 提到执行器头部；`--json` 保持逐模型完整字段及独立 `legacyModels` 列表；32 KiB 截断优先丢弃 `legacyModels` 再丢弃 `explicitOnlyModels`）。批量查询时，ACP 配置错误会在对应执行器下显示诊断，其余执行器继续返回各自的目录。此调用不创建 run，不触发过期扫描。`inspect` 与 `read --recover` 中断时先清理子进程树，`run --wait-ms N` 中断时尽量先向 stdout 输出已启动句柄回执并保持后台 worker 继续运行；三者收到 `SIGINT`/`SIGTERM` 退出码分别为 `130`/`143`，POSIX 上收到 `SIGHUP` 以该信号退出。详见 [配置与接入](configuration.md#自省和模型建议suggestions-v2native-规则与-4-档预算预计算)。

## 操作系统与安装闭包

Windows 支持涵盖原生 Windows 进程和文件系统上的完整 `run`/`wait`/`read`/`stop`/`list`/`send` 闭环。验收需要真实 Windows 运行证据。插件与 Eval 共用原生程序源码，各自维护启动入口和生命周期。AW 按当前命令包 revision 的原生工具声明解析 CLI 配套的 Windows Job helper，并在启动命令前注入工具上下文。插件从该上下文读取路径，后台进程继承已准备的路径。嵌套 AW 调用按所选路由所在命令包的声明重新核验所需工具。

| 边界 | 必须保持的行为 |
| --- | --- |
| 启动与参数 | Node 入口、所选后端 executable 及受支持的包管理器 shim 在当前系统正确解析；通过 executable 与 argv 传参。不得把 prompt、消息、路径或配置拼成 shell 命令。无法安全解析的入口在模型提交前报错，不静默换后端 |
| 后台生命周期 | `run` 命令退出后，获准的 worker 继续运行；`wait` 调用结束也不回收 worker。若使用 Windows Job，所有者和句柄生命周期绑定本次长期执行，不能因短命令退出而关闭它。宿主不允许时在提交前报告限制，不申请 breakaway 来绕过宿主约束 |
| 进程归属与停止 | 按当前 OS 取得本次 root、后代和启动身份的可靠证据。Windows 不依赖 POSIX ps、负 PID 进程组或 Unix 信号含义。只停止可证明属于本次运行的进程；PID 复用、共享浏览器及归属未知都不能扩大范围。本地停止与远端取消分别取证 |
| 路径 | 使用当前 OS 的绝对路径及类型校验；覆盖盘符、空格、中文、安装目录移动及跨盘工作目录。UNC 等路径只有满足相同归属、访问控制和写入语义时才接受，不能用字符串前缀代替边界检查 |
| 文本与管道 | 任务、指令、消息和结果按 UTF-8 字节处理，保留正文原有 LF/CRLF、中文和非 BMP 字符。内部协议分隔遵守 v8，程序封套使用 LF；stdin、stdout、导出不经过控制台代码页或 shell 文本管道的隐式重编码 |
| 私有资源 | POSIX 目录/文件分别使用 0700/0600；Windows 用当前用户的受保护目录与实际访问控制取得等效保密边界，mode 数字或 chmod 成功本身不构成证据。身份校验使用当前 OS 的用户与归属事实，不能把 Unix uid 设为通用前提 |
| 文件提交与回收 | 私有状态完整写入后原子发布；Windows 的占用或访问拒绝须明确报告，不能先删除旧状态再写入。`--output-file` 导出文件由调用者保留，run TTL 不删除该文件。扫描不跟随 symlink、junction 或其他重解析链接；无法证明归属或停止时保留资源 |
| 安装闭包 | worker、内建 adapter 和工具桥接来自当前已核验的 Guide 命令包 revision。必要的平台 helper 来自 CLI 配套的原生依赖，按宿主架构解析并校验。 |

Windows 文件、ACL 和进程操作使用固定的版本化 JSON stdin/stdout 协议；输入最多 256 KiB，输出最多 8 MiB，每次调用最多 30 秒。ACL 保护和验证按 18 KiB 输入分批（供 `openRuns`、`list` 与 `scanExpired` 复用）；每个目标分别检查，批次失败后二分隔离坏目标。根目录通过无覆盖移动发布；已有文件或目录不能被替换。

进程表查询（`processTable`）包含当前 PID 与已有归属链、待确认身份的 PID。快照缺失必需活跃 PID、出现重复 PID 或快照瞬态失败时，helper 立即有界重采快照。对必需 PID 和单进程身份查询（`processIdentity`），若请求 `SYNCHRONIZE` 时遇到 `ERROR_ACCESS_DENIED`，helper 改用 `PROCESS_QUERY_LIMITED_INFORMATION` 读取创建时间，并将该行 `PPID` 置 `0`。限权查询仍不可读时，操作失败且仅输出白名单故障类别（不含路径、SID 或原始错误正文）。

`processIdentity` 对已退出或已证实属于其他用户 SID 的进程返回 `null`。若已读到创建时间、读取进程所有者时遇到 `ERROR_ACCESS_DENIED` 且确认进程仍存活，也返回 `PPID` 为 `0` 的行。限权行仅用于按 `(pid, started)` 核对存活和 PID 复用，不能凭旧快照扩展父子归属链。时间身份保留 CIM 的微秒精度，停止时在同一个打开句柄上校验创建时间和用户 SID。当前用户 SID 通过系统 `whoami.exe` 查询并在进程内缓存。

每个附加的 adapter/backend 使用独占、命名且私有的 Windows Job。helper 先以 suspended 状态创建 root，加入 Job，写入并验证私有 ready 文件，再恢复 root。root 正常退出、父进程退出或 helper 终止后清理全部后代；保留 root 退出码，containment 失败使用 250，父进程提前退出使用 251。helper 缺失或失败时不回退为仅按 PID/PPID 执行。

Windows 原子文件发布对 rename 及队列/临时文件 unlink 的 `EPERM`/`EACCES`/`EBUSY` 最多重试五次，总退避 620ms，复用同一份已保护临时文件。worker 能保存最终结果时，文件错误的 diagnostic 包含操作名及受限资源类别（`owner.json`/`snapshot.json`/`binding.json`/`draft.md`/`answer.md`/`final.json`/`recovery.json`/`recovered.md` 等），不包含绝对路径、动态文件名、原始错误正文或堆栈。

## 升级与验证

Adapter 端采用 v8（`protocolVersion: 8`、`aw.subagent-adapter.v8`）及 `aw8-` 句柄，拒绝其他协议版本帧与非 `aw8-` 句柄。升级、重装或移除 Guide 及托管 adapter 前先结束活跃任务。配置快照换版后可续跑来源及代码一致的 run，插件版本或内容摘要变化时返回 `resumeExecutionChanged`。

确定性验证采用 `pnpm plugin:test agent-subagent` 和 [测试指南](https://github.com/lesliechan721-arch/agent-workflow/blob/main/docs/maintainers/testing.md) 的最低足够真实层级。协议、helper 和 fake 后端保护本地合同及副作用。产物测试验证 7 动词路由、只读/副作用双权限组（`subagent-read` / `subagent-control`）、72 小时默认留存、Skill 渲染闭包和命令引用。改动 `spawn-subagent` 外部执行/选型参考文档、角色边界或 Eval 契约时，完成 `pnpm build` 后须补跑 `pnpm eval:role-boundary:verify`（与 Linux Node 24 integration CI 同步）。

### 插件专属测试与 Windows 原生验证边界

Agent Subagent 的 Adapter 原生集成测试分为四个文件（`inputs`、`protocol`、`control`、`recovery`），Runtime 原生集成测试按通信、初始化、故障恢复、会话续跑、续跑输出、报告和结果分为七个文件。在 CI 中随 Node 文件分片执行（Windows 通过 `pnpm plugin:test:built --all --test-concurrency 1 --test-shard <index/total> --test-shard-profile windows-ci` 分为三片）。runner 先按完整文件路径集合排序分片，再按源端 `.agents-plugin/test-platform-agnostic.json` 划分目标平台无关批次，不减少 manifest 所要求的原生后端覆盖；Windows 作业超时上限为 90 分钟。Windows 第一片额外运行真实文件占用与跨卷资格（`subagent-windows-file-boundaries.mjs`），真实 30 分钟用例保持显式启用。

#### 1. Runtime 与 Adapter 分层验证

- 协议与纯逻辑层（`subagent-protocol-v8.test.mjs`、`subagent-bridge-v8.test.mjs`、`subagent-runtime-logic.test.mjs`、`acp-adapter.test.mjs`）：覆盖 v8 帧校验、7 动词参数（含 `--no-interactive` 与未知参数拒收）、紧凑文本投影、stdin、UTF-8 分页、`--json` 结构及内建 ACP 9 预设/`agy` 能力。
- 存储与安全边界层（`subagent-storage.test.mjs`）：覆盖 `aw8-` 单写者分文件布局、72h 默认 TTL、续跑保留历史执行、整块脱敏跨块凭据、`list` 批量归属过滤与 `recovery.json` 不降级 `answer.md`。
- 真实子进程集成层（`subagent-integration-*.test.mjs`、`adapters-integration-*.test.mjs`）：使用真实 `subagent.mjs` → `worker.mjs` → fake v8 adapter / fake codex app-server，验证默认通信开桥、`awaitingParent` 跨 `run --wait-ms N`/`wait --mode all` 自动唤醒与防假唤醒写序、Claude/ACP 策略受限降级 `unsupported`、导出保内联、断点杀进程保草稿/正文、后置故障不清空 `answer.md`、非破坏性重读、第三方非 MCP `adapter: "plugin"` 命令行通信与精确 `turnId` 回拉防串轮。
- 降低测试层级不能删除不同队列的独立覆盖，也不能用 mock 代替原生 ACL、进程归属和跨卷资格。

#### 2. 会话续跑、TTL 存储与后端桥接

- 会话续跑保留真实 worker/Adapter/后端闭环，覆盖同一句柄的新执行、历次历史保留、已停止进程、会话保留和新消息交付；`send` 终态拒报 `runEnded`。
- worker 退出注入等待父侧保存启动身份后再退出，区分已登记 worker 失联与启动身份捕获失败。
- 存储 TTL、容量上限和扫描规则使用真实文件与受控宿主边界；原生代表用例独立验证分文件布局的 ACL、归属、活动进程保护和逐执行过期删除。

#### 3. Windows 原生与原子文件边界

- **执行与清理期限**：Runtime 原生用例在 Windows 上有 180 秒整体期限，每个 fixture 的清理共用 45 秒期限。
- **所有权读取与 ACL 操作**：所有权读取把根目录、运行目录和 owner 文件的 Windows 校验合并到一个短命原生 helper；过期扫描、`list` 和多目标 `wait` 按 18 KiB UTF-8 JSON 分批校验并二分隔离坏目标，不跨调用缓存 ACL 证据。
- **原子文件与错误诊断**：Windows 原子发布的重试覆盖短暂占用恢复与持续持锁失败保留原文件；`AW_SUBAGENT_NATIVE_TIMING` 汇总父 CLI 的 PowerShell 与 whoami 调用统计。

#### 4. 真实证据与平台资格边界

[最低合同验收](protocol.md#8-最低合同验收) 与真实后端行为须分别取得实测证据。fake 不能关闭 Codex `thread/read` 实测回拉、Claude 会话输入、真实后端停止、模型效果或原生 OS 的证据缺口。Windows 须在真实 Windows runner 验证，macOS/Linux 证据不外推。文案和结构自检不证明模型理解或任务效果；真实模型与 Eval 遵守 [维护者指南](https://github.com/lesliechan721-arch/agent-workflow/blob/main/docs/maintainers/README.md) 的预演授权与按需独立复核/归因要求。
