# 外部执行协议

本文档用于已确定外部执行器 `key` 后的命令调用与生命周期管理。尚未完成选型、需要查看可用执行器或核对模型/推理强度时，先读取 选型与自省（`references/executor-selection.md`）；`key` 不在当前已配置清单中时立即停止并报告缺口，不私自切换执行器或材料目的地。

## 共用回执与交付规则

6 个运行动词（`run`/`wait`/`read`/`stop`/`list`/`send`）默认输出**极简键值文本**（仅报增量与异常），均支持 `--json` 输出完整单行 JSON、`--diagnostics` 展开完整字段与诊断（`read --meta` 亦输出完整元数据；`inspect` 仅在 `--executor`/`--all` 探针时支持 `--json`）。所有运行动词使用不透明句柄 `aw8-…`（区分大小写，不可用展示名代替）。

- **文件优先、短回答自动内联与导出保内联**：完整回答落盘至私有运行目录 `answer.md`，过程草稿落盘为 `draft.md`，后置收尾故障不清空已有正文。单句柄终态 `run --wait-ms N`、单句柄终态 `wait` 与常规 `read` 在 `bytes <= 6144`（可用 `--inline-bytes 0..32768` 调整）时于 `---` 后内联正文——**即使 `run --output-file PATH` 已成功导出，短回答仍照常内联**（仅显式导出动作 `read --output-file` 不内联）。**单席需要阅读结果时不要传 `--inline-bytes 0`；正文已在 `---` 后内联时直接使用，不要再二次读盘读取导出文件。**超限、非终态或多句柄 `wait` 不内联，仅返回交付路径与 `bytes`（已内联或导出成功时省略私有 `path`，未内联且未导出时给出 `path`）。
- **退出码与通道**：
  - `0`：已受理或读取成功（含异步 `run`、窗口到期仍在运行、遇阻事件唤醒及 `wait`/`read` 读到非完成终态）。
  - `1`：操作失败、`run --wait-ms N` 落入非 `completed` 终态、多句柄 `wait` 局部错误或停止未确认。
  - `2`：参数或输入校验无效；`130`/`143`：`run --wait-ms N` 被宿主信号中断（已尽量先输出句柄且后台继续运行，按原句柄续等不重跑）。
  - 无结构化回执的失败写 stderr（`--json` 时写入 stdout 的 `error` 对象）；已返回结构化回执的 `exit=1` 仍在 stdout 输出回执与 `code`/`message`（必要告警以 `diagnostic code=… message=…` 输出）。
- **正交状态与异常凸显**：回执独立报告 `state`、`answer`（`complete`/`draft`/`missing`；回拉结果附 `source=recovered`）与异常信号——终态未确认停净必显 `local_stopped=false`（停净时省略），启动未传 `--model` 或实际模型不一致显 `model=<actual>`，请求通信被策略/平台降级显 `communication=unsupported`（任务按原权限模式继续），不支持续跑显 `resume=false`，非 `completed` 终态附 `generation_started`/`backend_exit_code`/`remote_stop_confirmed`/`code`/`message`。按以下规则交叉决策，不要仅凭 `exit=1` 或 `state=unknown` 丢弃已落盘结果：

| 回执信号 | 正确下一步动作 |
| --- | --- |
| `awaiting_parent=true`（附 `next_since`，通常伴随未答复 `event` 行） | 子代理已阻塞等待回复；先用下方 `send` 回复该句柄再续等（若无 `event` 行，结合已掌握上下文或按 `references/communication.md` 用 `read --since 0` 核对历史再 `send`）。**严禁对未回复的 `awaiting_parent=true` 句柄直接重跑 `wait`（会立刻空转返回）；多句柄若暂不能答复该句柄，先将其移出本批 `wait` 参数列表，等其余句柄收敛或准备好答复后再 `send` 并续等。** |
| 终态 `answer=complete`（即使 `state=unknown`、`exit=1` 或后置收尾报错） | 正文已完整保存，直接采用（内联正文或 `exported`/`path`/`read`），不要重跑；若同时 `local_stopped=false`，在续跑或复用同一写范围前另行 `stop`。 |
| 干净启动失败（`state=failed`、`answer=missing`、`generation_started=false` 且无 `local_stopped=false`） | 确认无遗留副作用后，属参数/模型拒参按下方 `run` 同执行器重试；硬要求停报缺口；其余视该候选本次不可用，回 `references/executor-selection.md` 按 Step 1 原池边界重选并披露。 |
| 其余终态且 `answer=draft\|missing` | 不把 `draft` 当最终结论，绝不自动重跑或换执行器。因 `code=workerLost` 或收尾异常丢正文时（当前仅非 `--ephemeral` Codex 与非 `--no-session` Pi 支持），先试 `read --run "<run>" --recover`（详见 `references/communication.md`）；不适用或失败时保留 `draft.md` 与诊断报告缺口，仅确认 `local_stopped=true` 并核对既有产物后由主代理显式决定是否另派新子代理。 |
| `state=starting\|running\|closing`（含窗口到期） | 任务仍在运行，继续 `wait` 或按原句柄 `read`，不重发新 `run`。 |
| 终态且 `local_stopped=false`（含 `workerLost` 残留进程） | 残留进程可能仍在写盘；在 `run --resume`、重选或复用同一写范围前，先 `stop` 确认 `local_stopped=true`。 |

## run：启动任务

默认异步返回 `run <handle> state=starting`（`exit=0`，适合并行扇出），**默认开启双向通信**（除非传 `--no-interactive` 或执行器配置 `communication: false`）。单席等待结果时加 `--wait-ms 600000`。用 `--output-file` 将正文写入工作区（短回答仍内联）。

```text
{{aw.command}} run --executor "<key>" --prompt-file "<path>"
{{aw.command}} run --executor "<key>" --prompt "<short-text>"
```

| 参数 | 必填或默认值 | 用途与限制 |
| --- | --- | --- |
| `--executor KEY` / `--resume HANDLE` | 二选一必填 | 新建传 `--executor`；续跑传 `--resume`（详见 `references/communication.md`，不可与新建配置项混用）。 |
| `--prompt TEXT` / `--prompt-file PATH` | 二选一必填 | 非空 UTF-8（≤256 KiB，无 NUL）；`--prompt-file` 须为普通文件（禁末段 symlink 及 `-`）；多行、含反引号/`$`/引号或较长正文见表下「正文输入防展开」。 |
| `--wait-ms N` | 默认 `0`（异步） | 最多等 N 毫秒（`0..1800000`），常用 `600000`（10 分钟）。遇阻即返回 `state=running awaiting_parent=true`，到期返回 `state=running`，均 `exit=0` 且不中断任务。等待时长须明显小于宿主命令超时，不确定时用异步 `run` 再 `wait`。 |
| `--no-interactive` | 可选，默认关闭 | 关闭本次双向通信桥。仅在调用方/用户显式要求非交互或无主代理交互会话时传入（不因只读任务自行关闭；配置 `communication: false` 时自动静默关闭，不报错）。若策略或平台限制无法建桥，任务自动降级 `communication=unsupported` 并按原权限模式继续完成。 |
| `--output-file PATH` | 可选 | 启动前校验父目录存在、目标不存在且非 symlink；`answer.md` 落盘后以 `0600` 独占新建同步写出，镜像失败保留 `answer.md` 并附 `mirrorOutputFailed` 与私有 `path`。 |
| `--inline-bytes N` | 可选，默认 `6144` | 单任务自动内联上限（`0..32768`）；单席需阅读结果时保持默认，勿传 `0`。 |
| `--workspace DIR` | 可选，默认当前目录 | 工作目录；需要子代理关注的路径直接写入提示。 |
| `--instructions-file FILE` | 可选（可重复，最多 16 个） | 自动前置内置中性底线（`assets/task-instructions.md`），按序逐个读取普通 UTF-8 文件（禁末段 symlink 及 `-`）并以 `\n\n` 附加（合计 ≤256 KiB，不插文件名头）；任一项无效或超限在建句柄前报错。 |
| `--model MODEL` / `--reasoning-effort EFFORT` | 可选 | 传入具体非通配模型 ID 与独立推理强度；`inspect` 标明 `[efforts=none]` 时省略 `--reasoning-effort`。 |
| `--name NAME` / `--deadline-ms N` | 可选 | `--name` 仅展示（`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，多席扇出建议起区分名，会在多句柄 `wait` 与 `list` 中显示）；`--deadline-ms` 为正整数执行总时限（默认无期限）。 |

- **正文输入防展开（`run` / `send` 共用）**：多行、含反引号/`$`/引号或较长正文在宿主允许写入仓外临时文件时，**先用文件写工具写仓外临时 UTF-8 文件再传 `--prompt-file` / `--text-file`**（建句柄前已读入，参数失败重试可直接复用且不污染工作区）；无法写入仓外临时文件时再经 `--prompt -` / `--text -` 走 stdin，按当前 shell 采用不展开反引号/`$` 的字面量写法（如 POSIX 单引号 heredoc `<< 'EOF'`），勿将含反引号或 `$()` 的正文放入会展开的双引号内联参数。
- **路径基准与独立指令转发**：相对输入/输出路径与 `--workspace` 均按调用者 `cwd` 解析（引用 Skill 或外部标准文件传绝对路径）。调用方提供独立指令文件或要求转发方法全文时，按序重复传 `--instructions-file` 原样附入，不改写摘要或手工拼接。
- **模型与强度校验及拒参降级**：`--model` 含 `*` 返回 `modelPatternNotResolved`（`exit=2`，须传具体模型 ID），命中 `disabled` 返回 `modelDisabled`（`exit=1`，停报缺口），`explicit-only` 放行；`--reasoning-effort` 违反静态权威 `efforts` 预检返回 `reasoningEffortUnsupported`（`exit=2`，不启动后端）。静态强度预检失败或后端拒绝参数时，软偏好按报错允许值、`inspect --executor "<key>"` 可用项或省略参数重试并披露实际值（不换执行器、不越过 `strict`）；硬要求停报缺口。
- **防重复提交**：回执丢失、被截断或无结构化回执的非零退出不证明后端未执行，先用 `list`/`read` 核对，绝不自动重提；仅按上表干净启动失败例外重选。

## wait：等待任务收敛或遇阻唤醒

纯只读等待 1–16 个不同句柄，**绝不写盘或删除事件与结果文件**，同一句柄可反复等待与重读。

```text
{{aw.command}} wait --run "<run-a>" --run "<run-b>" --mode all
```

- **遇阻自动唤醒（无需 `--since`）**：未传 `--since` 时，无论单句柄、多句柄、`--mode any` 还是 `--mode all`，只要任一运行中目标 `awaiting_parent=true` 且无排队输入，立即返回 `status=events`（同批其他句柄出错时 `exit=1`），并在该目标行下输出 `awaiting_parent=true`、`next_since=<SEQ>` 与全部未答复 `event` 行（若子代理未先发消息就进入等待，可能出现 `awaiting_parent=true` 但无 `event` 行）。后续动作见上表 `awaiting_parent=true` 行。
- `--mode any`（默认，单句柄首行省略 `mode`，输出 `wait status=<...>`）：任一目标到达终态、出错或（带 `--since` 时）出现新事件即返回；返回 `status=ready` 后，续等时移除已终态句柄避免空转。
- `--mode all`：多席扇出首选，等全员终态返回 `status=settled`（遇阻仍会提前以 `status=events` 唤醒；超时返回 `status=timeout` 与各目标当前状态）。多句柄每条 `run` 行保留 `name=<name>`，恒不内联正文。
- `--timeout-ms N`：默认 `600000`（`0..1800000`），应小于宿主命令超时；到期不终止任务，续等即可。

## send：向运行中子代理发消息

```text
{{aw.command}} send --run "<run>" --text-file "<path>"
{{aw.command}} send --run "<run>" --text "<msg>"
```

- **输入形式与上限**：`--text-file PATH`、`--text TEXT` 或 `--text -`（stdin）三选一（非空 UTF-8 无 NUL，单条上限 **24,576 UTF-8 字节**，超限精简不截断或自动拆分）；多行、含 shell 元字符或较长消息同上方「正文输入防展开」优先走 `--text-file`。
- **协作不扩权**：`send` 仅用于既有角色、写范围与权限内的纠偏或补料（子代理内置底线会拒收经协作消息扩大角色、白名单或权限的要求）；需扩大写范围、角色或权限时，先 `stop` 确认停净后以新契约发起新 `run`（或由主控先行落地前置依赖）。
- **仅限运行中且已启用通信的任务**：要求 `state=running` 且通信协商已启用；目标已达终态直接报 `runEnded`（`exit=1`），绝不暗中续跑（显式续跑与非运行错误码见 `references/communication.md`）。
- **异步入队无自动唤醒**：返回 `send <run> id=<id> delivery=queued`（关闭竞态为 `delivery=unknown`）即刻退出，**不触发宿主响应式唤醒**；仍需等子代理续跑收敛时须同轮或紧接对该句柄执行 `wait`（回执丢失或 `unknown` 不自动重发，先按 `references/communication.md` 核对缺口）。

## read：读取、分段或导出结果

幂等读取当前或历史执行的最佳已存正文（`answer.md` > `recovered.md` > `draft.md` > `missing`），不提交新模型输入，保留期内（默认 72 小时）可随时重读。

```text
{{aw.command}} read --run "<run>"
```

- **直接读取与短回答内联**：常规 `read` 在 `bytes <= inlineBytes`（默认 `6144`）时直接内联正文；若回执仅给 `path` 且当前宿主有权限直读私有目录，可直接读取该文件。
- **沙箱分段与导出**：
  - `--offset N --limit N`：按 UTF-8 字符边界安全切片（末尾自动回退半字符，起始落于多字节中间报 `offsetInvalid` `exit=2`），返回 `slice=N..M next_offset=M eof=true|false` 并在 `---` 后输出片段。
  - `--output-file PATH`：以 `0600` 独占新建将全文或当前切片导出到工作区，交付路径仅显 `exported=<abs>`（省略私有 `path`，不内联正文）；导出文件不随运行过期自动清理。
- **完整元数据与历史执行**：`--meta` 返回完整元数据（含 `execution`、`path`、`communication`、`resume` 等）不输出正文；`--execution EXEC_ID` 读取 `run --resume` 保留的历次历史执行（旧轮号见异步 `run --resume` 回执的 `prev_execution`，或续跑前先通过 `read --meta` 记下 `execution`）。
- **断连零费用回拉**：worker 已退出且本地无完整 `answer.md` 时，加 `--recover` 按精确绑定轮次只读回拉（详见 `references/communication.md`）。

## stop：停止任务

```text
{{aw.command}} stop --run "<run>"
```

- 最多等待 30 秒回收可证明归属的本地进程树，输出 `stop <run> local_stopped=true|false remote_stop_confirmed=true|false|unknown`（同样适用于清理 `workerLost` 残留进程）。
- `local_stopped=false` 附 `code=localStopUnconfirmed`（`exit=1`），重试 `stop` 并保留未确认事项；**`local_stopped=true` 或 `remote_stop_confirmed=unknown` 不证明远端已停止**。

## list：找回近期句柄

丢失句柄或核对近期任务时使用。默认按最近更新降序返回当前安装且工作区等于当前 `cwd` 的最多 20 条未过期运行（每行含句柄、`name`、`state`、`answer`，按需附 `bytes`、`path`、`executor`、`model`、`source=recovered` 与终态 `local_stopped=false`；可选 `--all-workspaces`、`--state STATE`、`--limit N`）。启动时传过 `--workspace` 或默认列表为空时改加 `--all-workspaces`。按句柄与工作区核对，不凭展示名替代句柄。

```text
{{aw.command}} list
```

## 进阶交互、续跑与只读回拉

需要按 `--since` **游标重放事件或核对投递缺口**、**终态显式续跑原会话（`run --resume`）**或**失联零费用只读回拉（`read --recover`）**时，读取 通讯与恢复（`references/communication.md`）。
