# 外部执行协议

本文档用于已确定外部执行器 `key` 后的命令调用与生命周期管理。尚未完成选型、需要查看可用执行器或核对模型/推理强度时，先读取 选型与自省（`references/executor-selection.md`）；`key` 不在当前已配置清单中时立即停止并报告缺口，不私自切换执行器或材料目的地。

## 共用回执与交付规则

6 个运行控制与读取动词（`run`/`wait`/`read`/`stop`/`list`/`send`）默认输出紧凑键值文本，均支持 `--json` 输出等价单行 JSON 与 `--diagnostics` 展开完整诊断（定向 `inspect --executor`/`--all` 的 `--json` 用法见 `references/executor-selection.md`）。句柄为 `aw8-<id>-<key>`（区分大小写，不可用展示名代替）。

- **正文文件优先**：完整回答一经后端交出即脱敏原子落盘至私有运行目录 `answer.md`，过程用户文本定期脱敏存为 `draft.md`，后置收尾故障不清空已有正文。
- **单任务短回答自动内联**：单句柄 `run --wait`、`wait --run X` 或 `read --run X` 在正文 `bytes <= 6144`（可用 `--inline-bytes 0..32768` 覆盖）时，在 `---` 分隔行后输出完整原文；超过阈值或多句柄 `wait` 绝不内联，只给 `path`、`bytes` 与分段读提示 `read="read --run ..."`。
- **三项正交事实**：回执分别报告 `state`（`starting`/`running`/`closing`/`completed`/`failed`/`cancelled`/`unknown`）、`answer`（`complete`/`draft`/`missing`，附 `source=live|recovered`）与 `local_stopped`（`true`/`false`）。非 `completed` 终态附 `generation_started`、`backend_exit_code`、`code` 与 `message`；必要告警以 `diagnostic code=… message=…` 输出。
- **退出码**：`0` 已受理或读取成功（含 `run` 异步返回、`wait`/`run --wait` 窗口到期仍在运行、`read` 读到非完成终态）；`1` 操作失败、`run --wait` 落入非 `completed` 终态或停止未确认；`2` 参数或输入校验无效。操作失败诊断写 stderr（`--json` 时写入 stdout 的 `error` 对象）。

## run：启动任务

默认异步免桥、确认后台 worker 启动身份后立即返回句柄（`exit=0`），适合并行扇出；单席一步直出加 `--wait`（或 `--wait-ms N`），并可用 `--output-file` 预声明导出到工作区避开沙箱直读限制。

```text
{{aw.command}} run --executor "<key>" --prompt "<text>"
```

| 参数 | 必填或默认值 | 用途与限制 |
| --- | --- | --- |
| `--executor KEY` / `--resume HANDLE` | 二选一必填 | 新建传 `--executor`；续跑传 `--resume`（详见 `references/communication.md`，不可与新建配置项混用）。 |
| `--prompt TEXT` / `--prompt-file PATH` | 二选一必填 | 非空 UTF-8（≤256 KiB，无 NUL）；`--prompt -` 从 stdin 读取；`--prompt-file` 须为普通文件（禁末段 symlink 及 `-`）。 |
| `--wait` / `--wait-ms N` | 可选，默认 `0` | `--wait` 等价 `--wait-ms 600000`（范围 `0..1800000`）；窗口到期仍返回句柄与 `state=running`（`exit=0`），不中断任务。 |
| `--output-file PATH` | 可选 | 启动前校验父目录存在、目标不存在且非 symlink；`answer.md` 落盘后以 `wx`（0600）同步写入目标；镜像失败保留 `answer.md` 并记 `mirrorOutputFailed`。 |
| `--inline-bytes N` | 可选，默认 `6144` | 单任务自动内联上限（`0..32768`）；`0` 禁用内联，仅返回路径。 |
| `--interactive` | 可选，默认关闭 | 显式启用双向通信桥；若执行器配置 `communication=false` 则在建句柄前拒绝（`communicationDisabled`，`exit=1`）。 |
| `--workspace DIR` | 可选，默认当前目录 | 工作目录；需要子代理关注的相对或绝对路径直接写入提示。 |
| `--instructions-file FILE` | 可选（可重复，最多 16 个） | 自动前置内置中性底线（`assets/task-instructions.md`），按序逐个读取普通 UTF-8 文件（禁末段 symlink 及 `-`）并以 `\n\n` 附加（合计 ≤256 KiB，不插文件名头）；任一项无效或超限在建句柄前报错。 |
| `--model MODEL` / `--reasoning-effort EFFORT` | 可选 | 传入具体非通配模型 ID 与强度；`inspect` 标明 `[efforts=none]` 或外部变体 ID 已含强度后缀（如 `*-high`）时省略 `--reasoning-effort`。 |
| `--name NAME` / `--deadline-ms N` | 可选 | `--name` 仅展示（`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`）；`--deadline-ms` 为正整数执行总时限（默认无期限）。 |

- **路径基准与方法转发**：`--prompt-file`、`--instructions-file`、`--output-file` 与 `--workspace` 的相对路径按调用者 `cwd` 解析（引用 Skill 或外部标准文件传绝对路径）。调用方要求向外部转发方法来源全文时，直接按序重复传 `--instructions-file` 原样附入，不临场改写摘要或手工拼接临时文件。
- **启动前硬校验与重试边界**：`--model` 含 `*` 返回 `modelPatternNotResolved`（`exit=2`，先解析具体变体 ID），命中 `disabled` 返回 `modelDisabled`（`exit=1`，停报缺口），`explicit-only` 正常放行。后端拒绝参数时，属软偏好按 `inspect --executor "<key>"` 可用项或省略该参数重试并披露实际值（不换执行器、不越过 `strict`）；属明确硬要求直接停报缺口。创建句柄后回执丢失或非零退出不证明后端未执行，先用 `list`/`read` 核对，不自动重提。

## wait：等待任务收敛

非破坏性等待 1–16 个不同句柄，**绝不删除事件或结果文件**，同一句柄可反复等待与重读。

```text
{{aw.command}} wait --run "<run-a>" --run "<run-b>" --mode all
```

- `--mode any`（默认）：任一目标到达终态、出错或单句柄出现新交互事件即返回（`status=ready|events|settled|error|timeout`）。
- `--mode all`：并行扇出首选，等全部目标到达终态后返回 `status=settled`（超时返回 `status=timeout` 与各目标当前状态，已完成目标直接带 `path` 与 `bytes`）。
- `--timeout-ms N`：默认 `600000`（范围 `0..1800000`）；超时不终止任务，续等原句柄即可。
- 多句柄（`runs.length > 1`）恒不内联正文；单句柄终态且 `bytes <= inlineBytes` 在 `---` 后内联正文。

## read：读取、分段或导出结果

幂等读取当前或历史执行的最佳已存正文（优先级 `answer.md` > `recovered.md` > `draft.md` > `missing`），不提交新模型输入，也不消费或删除既有结果与事件（注：`--recover` 写独立恢复文件，`--output-file` 写显式新文件，发现 worker 失联时按规则固定终态），保留期内（默认 72 小时，以已应用配置为准）可随时重读。

```text
{{aw.command}} read --run "<run>"
```

- **直接读文件优先**：当回执给出 `path` 且当前宿主有权限读取私有目录时，可直接读取该 `answer.md` / `recovered.md` / `draft.md`。
- **沙箱兜底（分段读与导出）**：
  - `--offset N --limit N`：按 UTF-8 字符边界安全切片（自动回退末尾半字符，起始偏移落于多字节中间报 `offsetInvalid` `exit=2`），返回 `slice=N..M next_offset=M eof=true|false` 并在 `---` 后输出片段。
  - `--output-file PATH`：以 `wx`（0600，不覆盖已有文件）将全文或当前切片导出到工作区，成功回执带 `exported=<abs>`。
- **元数据与历史执行**：`--meta` 只返回元数据不输出正文；`--execution EXEC_ID` 读取 `run --resume` 保留下来的历次历史执行（在其自身 TTL 内有效）。
- **断连零费用回拉**：worker 已退出（`!workerAlive`）且本地无完整 `answer.md` 时，加 `--recover` 按精确绑定轮次只读回拉（详见 `references/communication.md`）。

## stop：停止任务

```text
{{aw.command}} stop --run "<run>"
```

- 最多等待 30 秒回收可证明归属的本地进程树，输出 `stop <run> local_stopped=true|false remote_stop_confirmed=true|false|unknown`。
- `local_stopped=false` 附 `code=localStopUnconfirmed`（`exit=1`），重试 `stop` 并保留未确认事项；**`local_stopped=true` 或 `remote_stop_confirmed=unknown` 不证明远端已停止**。

## list：找回近期句柄

丢失句柄或跨工具调用确认近期任务时，列出当前安装与工作区下未过期的近期运行（默认最新 20 条，按 `updated_at` 降序；可选 `--all-workspaces`、`--state STATE`、`--limit N`），返回句柄、名称、状态、正文状态、执行器、模型、字节数与路径；不按展示名猜选任务。

```text
{{aw.command}} list
```

## 交互通信、续跑与只读回拉

仅在需要**运行中发消息/收过程事件**、**终态显式续跑原会话**或**worker 失联后从后端只读回拉完整答案**时，读取 通讯与恢复（`references/communication.md`）。
