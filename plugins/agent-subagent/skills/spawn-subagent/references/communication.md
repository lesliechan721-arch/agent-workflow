# 通讯与恢复

需要查阅完整 `run` 启动参数、极简回执规则、分段读/导出大结果或退出码细则时，读取 外部执行协议（`references/external-execution.md`）。

## 运行中双向交互（默认开桥 / `send` / 自动唤醒与 `--since`）

`run` 与 `run --resume` 默认开启双向通信（传 `--no-interactive` 或执行器配置 `communication: false` 时关闭；后端受策略或平台限制无法建桥时自动降级为 `communication=unsupported` 并按原权限模式继续运行）。

- **遇阻自动唤醒**：`run --wait`、`run --wait-ms` 与 `wait`（含单句柄和多句柄 `--mode any` / `--mode all`）在未传 `--since` 时，只要任一运行中子代理阻塞等待回复且无排队输入，即刻返回 `awaiting_parent=true`、`next_since=<SEQ>` 与全部未答复 `event` 行（`wait` 返回 `status=events`，`run --wait` 返回 `state=running`；多句柄混有局部句柄错误时仍按公开合同返回 `exit=1`）。阅读 `event` 行后用 `send` 补料，再继续 `wait`。

```text
{{aw.command}} send --run "<run>" --text "<msg>"
```

- **输入形式与上限**：`--text TEXT`、`--text-file PATH` 或 `--text -`（stdin）三选一，非空 UTF-8 无 NUL，单条上限 **24,576 UTF-8 字节**；超限重新精简必要信息，不截断或自动拆分。
- **仅限运行中且已启用通信的任务**：要求 `state=running` 且通信协商已启用（`starting` 报 `runNotReady`，关闭中报 `runClosed`，关闭或降级通信报 `communicationDisabled` / `communicationUnsupported`）。**目标已达终态时直接报 `runEnded`（`exit=1`）并引导 `run --resume <handle>`，绝不暗中续跑或删除旧结果。**
- **入队不等于送达**：返回 `send <run> id=<id> delivery=queued`（关闭竞态可能为 `delivery=unknown`）；回执丢失或 `unknown` 时不自动重发，先核对事件与投递缺口。
- **精确游标重放（`--since <SEQ>`）**：单句柄需按精确游标重读或审计过程事件时，传 `wait --run "<run>" --since <SEQ>`（`--mode any` 下有 `seq > SEQ` 新事件即以 `status=events` 返回）或 `read --run "<run>" --since <SEQ>`（首次传 `0`，后续复用 `next_since`）。事件保留至该轮过期，绝不因读取被删除。
  - `event type=message`：子代理过程消息，不替代最终结果。
  - `event type=delivery`：运行期间记录的投递缺口（`notSubmitted` 确认未提交，确认任务仍开放且支持通信后再决定是否补发；`unknown` 保留缺口上报，不自动重发）。
- **终态投递缺口核对**：任务结束或 worker 失联时滞留的未提交/未确认追加输入不出现在 `--since` 事件流，也不由 `wait` 输出；仅在终态执行**不带 `--since`、`--meta`、`--offset`** 的 `read --run "<run>"` 时以 `input status=notSubmitted|unknown` 行呈现（正文较大且只需核对状态与缺口时可加 `--inline-bytes 0`）。`state=completed` 不证明滞后或未确认的追加输入已送达。

## 终态显式续跑（`run --resume`）

仅当任务依赖原会话难以重建的上下文时使用续跑（常规后续工作仍优先新建干净上下文）。

```text
{{aw.command}} run --resume "<run>" --prompt "<text>"
```

- **前提与边界**：原执行必须已达终态、确认本地进程树已停止（`local_stopped=true`，否则先 `stop` 确认）、`resume=true` 且已有绑定 session；沿用原冻结执行配置，不可再传 `--executor`/`--model`/`--reasoning-effort`/`--workspace`/`--name`/`--instructions-file`。**续跑默认按执行器配置开启通信（单次关闭传 `--no-interactive`）；`--output-file` 不继承上轮设置；`--deadline-ms` 省略时沿用原值。**支持 `--prompt -`、`--prompt-file`、`--wait`/`--wait-ms`、`--no-interactive`、`--output-file`、`--inline-bytes`、`--deadline-ms`。
- **历史保留**：续跑切换当前指针到新执行目录，**不删除旧执行目录**；异步回执直接附带 `prev_execution=<旧execId>`，方便后续回看。历次执行各自从本轮结束起独立计算保留期（默认 **72 小时**，以已应用配置为准）。`list` 仅显示最新一轮；过期前可用 `read --run "<run>" --execution "<execId>"` 只读回看旧轮结果。

## 失联零费用只读回拉（`read --recover`）

当后台 worker 已退出（如 `code=workerLost`）且本地无完整 `answer.md`（仅留 `draft.md` 或 `missing`）时，尝试从外部后端只读拉回该轮最终回答：

```text
{{aw.command}} read --run "<run>" --recover
```

- **零费用与严格防串轮**：发起一次性只读短连接（15 秒上限，**零模型生成**），按该轮已绑定的精确轮次标识校验匹配（当前仅支持非 `--ephemeral` 的 Codex 执行，其余后端与 `--ephemeral` 显式报 `recoveryUnsupported`）。无法证明唯一轮次归属时拒绝并返回 `recoveryAmbiguous`，绝不回退读取上一轮回答。
- **幂等与不降级**：本地已有完整 `answer.md` 时直接返回原回答并标 `recovery_status=already_complete`（不连接后端）；成功回拉独立落盘且不覆盖原草稿，返回 `answer=complete source=recovered recovery_status=recovered`，且**不改写原执行的 `local_stopped` 状态与停止门禁**（续跑前仍须确认本地已停）。
- **失败处理**：`recoveryWorkerAlive`（先等结束或 `stop`）、`recoveryNotFound`、`recoveryAmbiguous`、`recoveryUnsupported`、`recoveryFailed` 均以 `exit=1` 写 stderr 且无常规回执（需要查看已保留的 `draft.md` 路径或内容时另执行普通 `read --run "<run>"`），绝不自动重发任务；确需继续交付时，先确认 `local_stopped=true` 并核对已有产物与副作用，再在授权与预算内显式决定是否另派新子代理。
