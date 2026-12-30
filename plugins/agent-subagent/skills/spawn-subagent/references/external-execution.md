# 外部执行协议

本文档用于已确定外部执行器 `key` 后的命令调用与生命周期管理。尚未完成选型或需核对可用执行器与模型/推理强度时，先读 选型与自省（`references/executor-selection.md`）；`key` 不在当前已配置清单中时立即停报缺口，不私自切换执行器或材料目的地。

## 常用命令与帮助指针

6 个运行动词默认输出极简键值文本（支持 `--json` 与 `--diagnostics`），全部使用区分大小写的不透明句柄 `aw8-…`（不可用展示名替代）。完整选项、范围、默认值与退出码直接查 `{{aw.command}} <verb> --help`：

```text
{{aw.command}} run --executor "<key>" --prompt-file "<path>"
{{aw.command}} run --executor "<key>" --prompt "<short-text>"
{{aw.command}} wait --run "<run-a>" --run "<run-b>" --mode all
{{aw.command}} send --run "<run>" --text-file "<path>"
{{aw.command}} send --run "<run>" --text "<msg>"
{{aw.command}} read --run "<run>"
{{aw.command}} stop --run "<run>"
{{aw.command}} list
```

## 回执信号与交叉决策

回执独立报告 `state`、`answer`（`complete`/`draft`/`missing`）与未停净标记 `local_stopped=false`（停净时省略）。按以下规则决策，不要仅凭 `exit=1` 或 `state=unknown` 丢弃已落盘结果：

| 回执信号 | 正确下一步动作 |
| --- | --- |
| `awaiting_parent=true`（附 `next_since` 与未答复 `event` 行） | 子代理已阻塞等待回复；先用 `send` 回复再续等（若无 `event` 行，结合上下文或按 `references/communication.md` 用 `read --since 0` 核对后再 `send`）。**严禁对未回复的 `awaiting_parent=true` 句柄直接重跑 `wait`（会立刻空转返回）；多句柄暂不能答复时先将其移出本批 `wait` 参数列表，等其余句柄收敛或准备好答复后再 `send` 并续等。** |
| 终态 `answer=complete`（即使 `state=unknown`、`exit=1` 或后置报错） | 完整正文已保存，直接采用（内联正文或 `exported`/`path`/`read`），严禁重跑；若同时 `local_stopped=false`，在续跑或复用同一写范围前先 `stop` 确认停净。 |
| 干净启动失败（`state=failed`、`answer=missing`、`generation_started=false` 且无 `local_stopped=false`） | 确认无遗留副作用后，拒参按下方规则同执行器重试或停报；其余视该候选本次不可用，回 `references/executor-selection.md` 按 Step 1 原池边界重选并披露。 |
| 其余终态 `answer=draft\|missing` | 不把 `draft` 当终稿，绝不自动重跑或换执行器。因 `workerLost` 或收尾异常丢正文（仅持久非 `--ephemeral` Codex 与非 `--no-session` Pi 支持）先试 `read --run "<run>" --recover`（见 `references/communication.md`）；不支持或失败时保留草稿与诊断报告缺口，确认 `local_stopped=true` 并核对已有产物后再由主控显式决定。 |
| `state=starting\|running\|closing`（含等待超时或宿主信号中断） | 任务仍在运行，按原句柄继续 `wait` 或 `read`，绝不重发新 `run`。 |
| 终态 `local_stopped=false`（含 `workerLost` 残留进程） | 残留进程可能仍在写盘；在 `run --resume`、重选或复用同一写范围前，先 `stop` 确认 `local_stopped=true`（`local_stopped=true` 与 `remote_stop_confirmed=unknown` 均不证明远端已停；遇 `localStopUnconfirmed` 重试 `stop` 并保留未确认事项）。 |

## 关键执行陷阱与操作边界

- **启动模式与短回答内联**：`run` 默认异步（多席扇出首选，配合 `wait --mode all`）且默认开启双向通信（仅显式要求非交互时加 `--no-interactive`，勿因只读任务自行关闭）；单席直等可加 `--wait-ms 600000`；`wait` 默认等待上限即为 `600000` ms（通常无需传时长），按需用 `--wait-ms N` 调短以留足宿主命令超时余量，到期按原句柄续等（`--deadline-ms` 限制任务执行本身）。单句柄终态 `run --wait-ms`、`wait` 与常规 `read` 对短回答（默认 ≤6144 B，含 `run --output-file` 成功导出时）自动在 `---` 后内联正文——**单席需要阅读结果时不要传 `--inline-bytes 0`；正文已内联时直接使用，不二次读盘。**多句柄 `wait` 与非终态不内联，按返回 `path` 或 `read` 取正文（大正文可用 `read --offset/--limit` 分段或 `--output-file` 独占导出，`--execution` 回看历史轮次）。
- **正文输入防展开与指令转发（`run` / `send` 共用）**：多行、含反引号/`$`/引号或较长正文在允许写入仓外临时文件时，**先写仓外临时 UTF-8 文件再传 `--prompt-file` / `--text-file`**（不污染工作区）；无法写入仓外临时文件时再用 `--prompt -` / `--text -` 配合单引号字面量 stdin（如 `<< 'EOF'`），勿放入会展开的双引号内联参数。相对路径按调用者 `cwd` 解析；调用方提供独立指令文件或要求转发方法全文时，按序重复传 `--instructions-file` 原样附入，不改写摘要。
- **模型校验、拒参降级与防重复提交**：`--model` 须传具体非通配 ID，外部标明 `[efforts=none]` 时省略 `--reasoning-effort`；静态强度预检失败或后端拒参时，软偏好按报错允许值、`inspect --executor "<key>"` 可用项或省略参数重试并披露（不换执行器、不越 `strict`），硬要求停报缺口。**回执丢失、截断或无结构化回执报错不证明后端未执行，先用 `list`（启动时换过 `--workspace` 或结果为空加 `--all-workspaces`）/`read` 核对，严禁自动重提 `run`。**
- **协作不扩权与异步入队（`send`）**：`send` 仅用于运行中任务在既有角色、写范围与权限内的纠偏或补料；**需扩大写范围、角色或权限时，先 `stop` 确认停净后再以新契约发起新 `run`**。`send` 返回 `queued`（或关闭竞态 `unknown`）即刻退出、**不触发宿主自动唤醒**，需收敛须紧接 `wait`（`unknown` 严禁自动重发，先按下方指针核对缺口）；目标已终态直接报 `runEnded`，绝不暗中续跑。

## 进阶交互、续跑与只读回拉

需要按 `--since` **游标重放事件或核对终态投递缺口**、**终态显式续跑原会话（`run --resume`）**或**失联零费用只读回拉（`read --recover`）**时，读取 通讯与恢复（`references/communication.md`）。
