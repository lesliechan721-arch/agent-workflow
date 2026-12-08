# 外部执行协议

本文档用于已确定外部执行器 `key` 后的命令调用与生命周期管理。尚未完成选型、需要查看可用执行器或核对模型/推理强度时，先读取 选型与自省（`references/executor-selection.md`）；`key` 不在当前已配置清单中时立即停止并报告缺口，不私自切换执行器或材料目的地。

## 共用回执与交付规则

6 个运行控制与读取动词（`run`/`wait`/`read`/`stop`/`list`/`send`）默认输出紧凑键值文本，均支持 `--json` 输出等价单行 JSON 与 `--diagnostics` 展开完整诊断（`inspect` 仅在 `--executor`/`--all` 探针时支持 `--json`，详见 `inspect --help`）。每条执行回执含不透明句柄 `aw8-…`（区分大小写，不可用展示名代替）与当轮执行标识 `execution=<execId>`。

- **文件优先与短回答内联**：完整回答落盘至私有运行目录 `answer.md`，过程草稿落盘为 `draft.md`，后置收尾故障不清空已有正文。仅单句柄终态 `run --wait`、单句柄终态 `wait` 或 `read` 在正文 `bytes <= 6144`（可用 `--inline-bytes 0..32768` 覆盖）时于 `---` 分隔行后输出正文；超限、非终态 `run --wait`/`wait` 或多句柄 `wait` 绝不内联，只给 `path`、`bytes` 与分段读提示 `read="read --run ..."`。
- **退出码与通道**：
  - `0`：已受理或读取成功（含 `run` 异步返回、`wait`/`run --wait` 窗口到期仍在运行、`wait`/`read` 读到非完成终态）。
  - `1`：操作失败、`run --wait` 落入非 `completed` 终态、多句柄 `wait` 局部错误或停止未确认。
  - `2`：参数或输入校验无效；`130`/`143`：`run --wait` 被宿主信号中断（已尽量先输出句柄且后台继续运行，按原句柄续等不重跑）。
  - **输出通道**：无结构化回执的失败（参数校验、前置拒收及 `send`/`read --recover` 失败等）写 stderr（`--json` 时写入 stdout 的 `error` 对象）；已返回结构化回执的 `exit=1`（如 `run --wait` 非 `completed` 终态、`stop` 未确认或多句柄 `wait` 局部错误）仍在 stdout 输出常规回执与 `code`/`message`（必要告警另以 `diagnostic code=… message=…` 输出）。
- **三项正交事实与下一步动作**：回执分别报告 `state`（`starting`/`running`/`closing`/`completed`/`failed`/`cancelled`/`unknown`）、`answer`（`complete`/`draft`/`missing`，附 `source=live|recovered`）与 `local_stopped`（`true`/`false`）；非 `completed` 终态附 `generation_started`、`backend_exit_code`、`code` 与 `message`。判断下一步动作时按以下规则交叉读取，不要仅凭 `exit=1` 或 `state=unknown` 丢弃已落盘结果：

| 回执信号 | 正确下一步动作 |
| --- | --- |
| 终态 `answer=complete`（即使 `state=unknown`、`exit=1` 或后置收尾报错；`--interactive` 任务以终态为准） | 正文已完整保存，直接采用（按 `path` / 内联 / `read` 读取），不要重跑；若同时 `local_stopped=false`，在续跑或复用同一写范围前另行 `stop`。 |
| 终态且 `answer=draft\|missing` | 不可把 `draft` 当最终结论，也绝不自动重跑。因 `code=workerLost` 或收尾异常丢失完整回答时（当前仅非 `--ephemeral` Codex 支持），先试 `read --run "<run>" --recover`（详见 `references/communication.md`）；若回拉失败或不适用（如 `cancelled`、启动/后端明确报错或非 Codex），保留 `draft.md` 与诊断报告缺口，仅在确认 `local_stopped=true`、核对既有产物与副作用且在授权与预算内时，由主代理显式决定是否另派新子代理。 |
| `state=starting\|running\|closing`（含 `run --wait` / `wait` 窗口到期） | 任务仍在运行，继续等待或按原句柄 `read`，不要重复发起新 `run`。 |
| 终态且 `local_stopped=false`（含 `workerLost` 残留进程） | 残留本地进程可能仍在写盘；在 `run --resume` 或把同一工作区写范围交给新子代理前，先执行 `stop` 确认 `local_stopped=true`。 |

## run：启动任务

默认异步免桥、确认后台 worker 启动身份后立即返回句柄（`exit=0`），适合并行扇出；单席一步直出加 `--wait`（或 `--wait-ms N`），并可用 `--output-file` 预声明导出到工作区避开沙箱直读限制。

```text
{{aw.command}} run --executor "<key>" --prompt "<text>"
```

| 参数 | 必填或默认值 | 用途与限制 |
| --- | --- | --- |
| `--executor KEY` / `--resume HANDLE` | 二选一必填 | 新建传 `--executor`；续跑传 `--resume`（详见 `references/communication.md`，不可与新建配置项混用）。 |
| `--prompt TEXT` / `--prompt-file PATH` | 二选一必填 | 非空 UTF-8（≤256 KiB，无 NUL）；`--prompt -` 从 stdin 读取；`--prompt-file` 须为普通文件（禁末段 symlink 及 `-`）。 |
| `--wait` / `--wait-ms N` | 可选，默认 `0` | `--wait` 等价 `--wait-ms 600000`（范围 `0..1800000`）；窗口到期仍返回句柄与 `state=running`（`exit=0`），不中断任务。`--wait-ms` 须明显小于宿主命令工具超时（中途收到终止信号会尽量先输出句柄并保持后台运行）；不确定宿主超时或预计耗时更长时，先用默认异步 `run` 取句柄再分次 `wait`。 |
| `--output-file PATH` | 可选 | 启动前校验父目录存在、目标不存在且非 symlink；`answer.md` 落盘后以独占新建（不覆盖已有文件，权限 0600）同步写入目标；镜像失败保留 `answer.md` 并记 `mirrorOutputFailed`。 |
| `--inline-bytes N` | 可选，默认 `6144` | 单任务自动内联上限（`0..32768`）；`0` 禁用内联，仅返回路径。 |
| `--interactive` | 可选，默认关闭 | 显式启用双向通信桥（配置 `communication=false` 在建句柄前报 `communicationDisabled`，`exit=1`）。**不要与 `--wait` 或多句柄 `wait --mode all` 联用**（均不会因交互事件唤醒）；应默认异步启动后用单句柄 `wait --since <SEQ>` 等待（详见 `references/communication.md`）。 |
| `--workspace DIR` | 可选，默认当前目录 | 工作目录；需要子代理关注的相对或绝对路径直接写入提示。 |
| `--instructions-file FILE` | 可选（可重复，最多 16 个） | 自动前置内置中性底线（`assets/task-instructions.md`），按序逐个读取普通 UTF-8 文件（禁末段 symlink 及 `-`）并以 `\n\n` 附加（合计 ≤256 KiB，不插文件名头）；任一项无效或超限在建句柄前报错。 |
| `--model MODEL` / `--reasoning-effort EFFORT` | 可选 | 传入具体非通配模型 ID 与强度；`inspect` 标明 `[efforts=none]` 或外部变体 ID 已含强度后缀（如 `*-high`）时省略 `--reasoning-effort`。 |
| `--name NAME` / `--deadline-ms N` | 可选 | `--name` 仅展示（`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`，多席扇出建议每席起区分名便于 `list` 识别）；`--deadline-ms` 为正整数执行总时限（默认无期限）。 |

- **路径基准与方法转发**：`--prompt-file`、`--instructions-file`、`--output-file` 与 `--workspace` 的相对路径按调用者 `cwd` 解析（引用 Skill 或外部标准文件传绝对路径）。调用方要求向外部转发方法来源全文时，直接按序重复传 `--instructions-file` 原样附入，不临场改写摘要或手工拼接临时文件。
- **模型与参数硬校验**：`--model` 含 `*` 返回 `modelPatternNotResolved`（`exit=2`，先解析具体变体 ID），命中 `disabled` 返回 `modelDisabled`（`exit=1`，停报缺口），`explicit-only` 正常放行。
- **后端拒参降级**：后端拒绝参数时，属软偏好按 `inspect --executor "<key>"` 可用项或省略该参数重试并披露实际值（不换执行器、不越过 `strict`）；属明确硬要求直接停报缺口。
- **防重复提交**：创建句柄后回执丢失、被截断或返回非零退出不证明后端未执行，先用 `list`/`read` 核对，绝不自动重提。

## wait：等待任务收敛

非破坏性等待 1–16 个不同句柄，**绝不删除事件或结果文件**，同一句柄可反复等待与重读。

```text
{{aw.command}} wait --run "<run-a>" --run "<run-b>" --mode all
```

- `--mode any`（默认）：任一目标到达终态或出错即返回（返回 `status=ready` 后，续等时移除已终态句柄，避免立即空转）；若需单句柄在运行中因新交互事件提前唤醒（`status=events`），**必须同时传 `--since <SEQ>`**（首次传 `0`，多句柄拒绝 `--since`；返回 `status=ready|events|settled|error|timeout`）。
- `--mode all`：非交互并行扇出首选，等全部目标到达终态后返回 `status=settled`（不因交互事件提前返回；超时返回 `status=timeout` 与各目标当前状态，已完成目标直接带 `path` 与 `bytes`）。
- `--timeout-ms N`：默认 `600000`（范围 `0..1800000`）；应小于宿主命令超时，到期不终止任务，续等原句柄即可。
- 多句柄与非终态 `wait`（`timeout`/`events`）恒不内联正文；单句柄终态按顶部内联规则交付。

## read：读取、分段或导出结果

幂等读取当前或历史执行的最佳已存正文（优先级 `answer.md` > `recovered.md` > `draft.md` > `missing`），不提交新模型输入，也不消费或删除既有结果与事件；保留期内（默认 72 小时，以已应用配置为准）可随时重读。

```text
{{aw.command}} read --run "<run>"
```

- **直接读文件优先**：当回执给出 `path` 且当前宿主有权限读取私有目录时，可直接读取该 `answer.md` / `recovered.md` / `draft.md`。
- **沙箱兜底（分段读与导出）**：
  - `--offset N --limit N`：按 UTF-8 字符边界安全切片（自动回退末尾半字符，起始偏移落于多字节中间报 `offsetInvalid` `exit=2`），返回 `slice=N..M next_offset=M eof=true|false` 并在 `---` 后输出片段。
  - `--output-file PATH`：以独占新建（不覆盖已有文件，权限 0600）将全文或当前切片导出到工作区，成功回执带 `exported=<abs>`；导出文件不随运行过期自动清理。
- **元数据与历史执行**：`--meta` 只返回元数据不输出正文；`--execution EXEC_ID` 传入该轮回执中的 `execution=` 值，读取 `run --resume` 保留下来的历次历史执行（在其自身保留期内有效）。
- **断连零费用回拉**：后台 worker 已退出且本地无完整 `answer.md` 时，加 `--recover` 按精确绑定轮次只读回拉（详见 `references/communication.md`）。

## stop：停止任务

```text
{{aw.command}} stop --run "<run>"
```

- 最多等待 30 秒回收可证明归属的本地进程树，输出 `stop <run> local_stopped=true|false remote_stop_confirmed=true|false|unknown`（也适用于清理 `workerLost` 后的残留本地进程）。
- `local_stopped=false` 附 `code=localStopUnconfirmed`（`exit=1`），重试 `stop` 并保留未确认事项；**`local_stopped=true` 或 `remote_stop_confirmed=unknown` 不证明远端已停止**。

## list：找回近期句柄

丢失句柄或跨工具调用确认近期任务时，默认仅列出当前安装且工作区等于当前 `cwd` 的未过期运行（默认最新 20 条，按 `updated_at` 降序；可选 `--all-workspaces`、`--state STATE`、`--limit N`）。若启动时传过 `--workspace`（如 worktree 目录）或默认结果为空，改加 `--all-workspaces` 排查。返回句柄、名称、状态、正文状态、执行器、模型、字节数与路径；按句柄与工作区核对（多席扇出配合 `--name` 识别，但绝不凭展示名猜选或替代句柄）。

```text
{{aw.command}} list
```

## 交互通信、续跑与只读回拉

仅在需要**运行中发消息/收过程事件**、**终态显式续跑原会话**或**worker 失联后从后端只读回拉完整答案**时，读取 通讯与恢复（`references/communication.md`）。
