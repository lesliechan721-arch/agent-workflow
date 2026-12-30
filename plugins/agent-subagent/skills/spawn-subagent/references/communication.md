# 通讯与恢复

常规运行动词、`awaiting_parent=true` 遇阻唤醒、`send` 基本用法与通用边界见 外部执行协议（`references/external-execution.md`）；完整参数与退出码查对应子命令 `--help`。本文档仅补充游标重放、终态投递缺口核对、终态显式续跑与失联只读回拉。

## 1. 游标重放与终态投递缺口

- **精确游标重放（`--since <SEQ>`）**：单句柄审计过程事件（含 `awaiting_parent=true` 但无 `event` 行时回看历史）使用 `wait --run "<run>" --since <SEQ>` 或 `read --run "<run>" --since <SEQ>`（首次传 `0`，后续复用 `next_since`；读取不删事件）。`event type=message` 仅为过程消息、不替代终稿；`event type=delivery` 中 `notSubmitted` 确认未提交（任务仍开放时再决定是否补发），`unknown` 保留缺口上报、**严禁自动重发**。
- **终态投递缺口核对**：**`state=completed` 不证明滞后或 `delivery=unknown` 的追加输入已送达**，且 `wait` 与带 `--since`/`--meta`/`--offset` 的 `read` 均不输出终态缺口；必须在终态执行**不带 `--since`、`--meta`、`--offset` 的裸 `read --run "<run>"`**（正文较大且只需查状态与缺口时可加 `--inline-bytes 0`），查看 `input status=notSubmitted|unknown` 行。

## 2. 终态显式续跑（`run --resume`）

仅当任务依赖原会话难以重建的上下文时使用（常规后续工作仍新建干净上下文）；完整选项见 `run --help`：

```text
{{aw.command}} run --resume "<run>" --prompt-file "<path>"
{{aw.command}} run --resume "<run>" --prompt "<short-text>"
```

- **前提与边界**：原执行须已达终态、确认 `local_stopped=true`（否则先 `stop`）、`resume=true` 且有绑定 session；沿用原冻结配置，**严禁混传新建配置项**（`--executor`/`--model`/`--reasoning-effort`/`--workspace`/`--name`/`--instructions-file`）。默认按执行器配置开启通信（单次关闭传 `--no-interactive`）；`--output-file` 不继承上轮设置；`--deadline-ms` 省略时沿用原值。
- **历史保留与回看**：续跑不删除旧执行目录（异步回执附 `prev_execution=<旧execId>`，或续跑前经 `read --meta` 记录 `execution`）；保留期内可用 `read --run "<run>" --execution "<execId>"` 只读回看旧轮结果。

## 3. 失联零费用只读回拉（`read --recover`）

worker 已退出（如 `workerLost`）且本地无完整 `answer.md`（仅留 `draft.md` 或 `missing`）时，尝试从后端一次性只读拉回该轮最终回答（**零模型生成费**，按精确绑定轮次防串轮；仅持久非 `--ephemeral` Codex 与非 `--no-session` Pi 支持）：

```text
{{aw.command}} read --run "<run>" --recover
```

- **不改写停止门禁**：成功返回 `answer=complete source=recovered recovery_status=recovered`（已有完整回答则返回 `already_complete`），独立落盘且**不改写 `local_stopped` 状态**——若仍为 `local_stopped=false`，在续跑或复用写范围前仍须 `stop` 确认停净。
- **失败处理**：失败或不支持时（`exit=1` 无常规回执，需看 `draft.md` 另执行普通 `read`）绝不自动重发任务；保留草稿与诊断报告缺口，确认 `local_stopped=true` 并核对既有产物后再由主控显式决定是否另派新子代理。
