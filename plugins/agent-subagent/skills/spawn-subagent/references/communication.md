# 通讯与恢复

共用输出格式、文件优先规则、退出码与保留边界见 外部执行协议（`references/external-execution.md`）。

## 运行中双向交互（`--interactive` / `send` / `wait --since`）

普通一次性委派默认不建立通信桥；需要运行中纠偏、补料或子代理主动提问时，必须在启动时显式传 `run --interactive`（且执行器未配置 `communication=false`）。

```text
{{aw.command}} send --run "<run>" --text "<msg>"
```

- **输入形式与上限**：`--text TEXT`、`--text-file PATH` 或 `--text -`（stdin）三选一，非空 UTF-8 无 NUL，单条上限 **24,576 UTF-8 字节**；超限重新精简必要信息，不截断或自动拆分。
- **仅限运行中交互任务**：要求任务处于 `running` 且 `communication=true`（`starting` 报 `runNotReady`，关闭中报 `runClosed`，未开交互报 `communicationDisabled` / `communicationUnsupported`）。**目标已达终态时直接报 `runEnded`（`exit=1`）并引导 `run --resume <handle>`，绝不暗中续跑或删除旧结果。**
- **入队不等于送达**：返回 `send <run> id=<id> delivery=queued`（关闭竞态可能为 `delivery=unknown`）；回执丢失或 `unknown` 时不自动重发，先读取事件与投递缺口核对。
- **非破坏性事件游标**：对单句柄用 `wait --run "<run>" --since <SEQ>` 或 `read --run "<run>" --since <SEQ>` 读取 `seq > SEQ` 的 `event` 行（首次传 `0`，后续复用回执中的 `next_since`）。事件文件保留至该执行 TTL 到期，可随时重读。
  - `event type=message`：子代理过程消息，不替代最终结果。
  - `event type=delivery` / `input status=notSubmitted|unknown`：投递缺口。`notSubmitted` 确认未提交，核对任务仍开放且支持通信后再决定是否补发；`unknown` 保留缺口上报，不自动重发。`state=completed` 不证明滞后或未确认的追加输入已送达。

## 终态显式续跑（`run --resume`）

仅当任务依赖原会话难以重建的上下文时使用续跑（常规后续工作仍优先新建干净上下文）。

```text
{{aw.command}} run --resume "<run>" --prompt "<text>"
```

- **前提与边界**：原执行必须已达终态、确认本地进程树已停止（`local_stopped=true`，否则先 `stop` 确认）、`resume=true` 且已有绑定 session；沿用原冻结执行配置，不可再传 `--executor`/`--model`/`--reasoning-effort`/`--workspace`/`--name`/`--instructions-file`。支持 `--prompt -`、`--prompt-file`、`--wait`/`--wait-ms`、`--interactive`、`--output-file`、`--inline-bytes`、`--deadline-ms`。
- **历史保留**：续跑切换当前指针到新执行目录，**不删除旧执行目录**；历次执行各自按 `terminalAt + subagentRetentionHours`（默认 **72 小时**）独立过期，过期前可用 `read --run "<run>" --execution "<execId>"` 只读回看旧轮结果。

## 失联零费用只读回拉（`read --recover`）

当后台 worker 意外退出（`!workerAlive`，如 `code=workerLost`）且本地无完整 `answer.md`（仅留 `draft.md` 或 `missing`）时，尝试从外部后端只读拉回该轮最终回答：

```text
{{aw.command}} read --run "<run>" --recover
```

- **零费用与严格防串轮**：启动一次性只读短连接（15 秒上限，**零模型生成**），严格按 `binding.json` 中绑定的精确轮次定位匹配（Codex 首发通过 `thread/read` 匹配精确 `turnId`；其余后端与 `--ephemeral` 显式报不支持）。无法证明唯一轮次归属时拒绝并返回 `recoveryAmbiguous`，绝不回退读取上一轮回答。
- **幂等与不降级**：若本地已有完整 `answer.md`，直接返回原回答并标 `recovery_status=already_complete`（不拉起后端）；成功回拉写入独立的 `recovered.md` 与 `recovery.json`，返回 `answer=complete source=recovered recovery_status=recovered`，且**不改写原执行的 `local_stopped` 状态与停止门禁**（续跑前仍须确认本地已停）。
- **失败处理**：`recoveryWorkerAlive`（先等结束或 `stop`）、`recoveryNotFound`、`recoveryAmbiguous`、`recoveryUnsupported`、`recoveryFailed` 均返回 `exit=1` 并保留已有 `draft.md`，绝不自动重发任务。
