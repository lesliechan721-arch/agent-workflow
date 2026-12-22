---
name: verify-formal-subagent-v8
description: 检查 agent-subagent Adapter v8 耐久运行、双向通信、outbox/gap 记账、awaitingParent 唤醒、终态两步读序刷新、Windows/POSIX 过期停止与进程树清理、轮次切换回拉及 --resume 进程树互斥的形式化不变量。改动触及 worker.mjs、adapter-channel.mjs、commands.mjs、processes.mjs、store.mjs 或 protocol.mjs 时用于一键复跑 TLC 模型检查并验证不变量。
compatibility: Node.js >=22、Java >=11（脚本自动探测本机 JDK 11+）与固定版 TLA+ TLC（tlaplus v1.7.4 / TLC 2.19，SHA-256 校验，优先复用本仓已有缓存或自动缓存至 .tmp/verify-formal-subagent-v8/tools/）。
metadata:
  short-description: 一键复跑 agent-subagent v8 耐久通信与恢复协议 TLA+/TLC 形式化检查并追踪同步基准
---

# Verify Formal · Agent Subagent v8

对 `plugins/agent-subagent` 的 Adapter v8 多进程耐久运行、双向通信桥、outbox/gap 诚实记账、`awaitingParent` 唤醒、终态两步发布与两步读序刷新、Windows 两阶段与 POSIX 过期停止清理、轮次切换与 `read --recover` 回拉以及 `run --resume` 进程树互斥协议执行有界穷举 TLA+/TLC 模型检查（双模块 `SubagentComm.tla` + `SubagentLifecycle.tla`，8 组独立 profile）。

## 属性承诺与危害（人话）

- **属性（共 18 项不变量，分两组模块检验）**：
  - **通信与队列安全（`SubagentComm.tla`，9 项）**：
    1. **至多投递一次（`NoDuplicateSubmission`）**：任何父消息绝不会向子代理或适配器重复投递（持久化 `phase: "writing"` 后永不重放）。
    2. **绝不伪报未提交（`NoFalseNotSubmitted`）**：凡已被子代理接收或已发往适配器且未获显式 `notSubmitted` 证明的父消息，绝不会在 `gaps/` 或终态报告中伪报为 `notSubmitted`。
    3. **终态零静默丢消息（`NoSilentMessageLossAtTerminal`）**：一旦到达终态（`final.json` 存在），每一条写入过 `outbox/` 的父消息（含与 `closing` 并发落盘的消息）要么已确认送达并清理，要么通过 `gaps/ ∪ outbox/`（`eventReport`）如实报告为 `notSubmitted` 或 `unknown`，绝不静默消失。
    4. **唤醒防陈旧且禁唤醒已终结运行（`NoStaleWakeupAfterDelivery` / `NoWakeupAfterTerminalFinal`）**：`awaitingParentSnapshot` 在确认 `outbox/` 为空后按序重读 `snapshot.json` 并重检 `readFinal(run)`，且 `observeRun(workerLost)` 先原子发布 `final.json` 再将 `outbox/` 转入 `gaps/`——绝不得以旧的 `lastDeliveredSeq` 重复唤醒已投递并删除的父消息，也绝不得在 `final.json` 已落盘后仍把运行汇报为 `state=running awaiting_parent=true`。
    5. **不丢阻塞等待信号（`NoLostAwaitingParentSignal`）**：worker 存活且处于稳态 `running`、全部 `settleOutbox` 收尾完成后，只要子代理仍阻塞在 `receive_parent` 且桥接队列为空，磁盘 `snapshot.json.awaitingParent` 必为 `true`（覆盖被动投递与显式 `receive_parent` 重叠竞态）。
    6. **Drain 协议纪律（`DrainProtocolDiscipline`）**：`drain` 帧至多发送一次，发出后绝不再向适配器发送 `message` 帧。
    7. **启动期暂停桥纪律（`PausedBridgeUntilReadySettled`）**：通信桥以 `startPaused: true` 启动，在 `ready` 帧落盘且确认 `communication.status === 'enabled'`（`snapshot.state !== 'starting'`）前绝不激活、绝不扫描受理早到子侧请求、绝不发布 `awaitingParent=true` 或发起被动投递；遇 `unsupported`/`stop`/`exit` 关闭后永不反向重激活。
    8. **适配器退出同步关桥与在途扫描隔离（`AdapterExitBridgeSync`）**：一旦 `child.once('exit')` 触发（即便后代仍持有 stdio 管道导致 `closed=false` 延迟退出），同步幂等关桥并清零等待中的 `receive`，关桥后的 `activeScan` 在 `readdir` 返回时见 `phase !== 'active'` 立即中止而不派发 `handleRequest`，且在途 `flushOutbox`（`phase='writing'`）随后的 `bridge.acceptInput()` 仅落 `notSubmitted` 缺口而不向已退出的子侧投递。
  - **轮次持久、终态观测、过期停止与续跑安全（`SubagentLifecycle.tla`，9 项）**：
    9. **续跑进程树严格互斥（`NoConcurrentResumedExecution`）**：`run --resume` 启动新执行 `E2` 时，旧执行 `E1` 的 worker 与所属子进程树必已全部退出。
    10. **完成终态必须实证完备（`CompletedRequiresProof`）**：`final.json` 仅在完整 `answer.md` 落盘、`localTreeStopped=true` 且无故障/无停止请求时才可标记 `completed`。
    11. **后置故障与单调性保护（`PostAnswerFaultPreservesAnswer` / `AnswerSelectionMonotonicity` / `RecoveryPublicationConsistency`）**：当前轮 `answer.md` 一经落盘，后置故障、`workerLost`、`stop` 或 `recover` 绝不删空或降级答案等级；中断的 `saveRecovery`（仅写出 `recovered.md` 未写 `recovery.json`）不可见，发布 `recovery.json` 后与 `recovered.md` 轮次严格一致。
    12. **两阶段轮次切换双向防串轮（`NoStaleSupersededTurnRecovery` / `NoTurn2BindingWithStaleTurn1Files`）**：`invalidateSupersededTurn` 先原子清除 `binding.json` 中的旧 `turnId`/`turnBaseline`，再 `unlink` 旧 `answer.md`/`draft.md`，最后才写入新轮次 `turnId`——既保证 `Turn 2` 绑定绝不与陈旧 `Turn 1` 产物共存，也保证任意点崩溃后 `read --recover` 绝不把已被作废的 `Turn 1` 旧答案回拉复活。
    13. **终态两步读序一致性与 `allowExpired` 二次读终态完备（`TerminalOwnerObservationConsistency`）**：worker 按两步先提交 `owner.json`（`terminalAt` + `localTreeStopped`）再发布 `final.json` 后退出；任意读方经 `openRun` 先读 `owner.json` 再在 `observeRun` 中读到 `final.json` 时，只要满足 `needsOwnerRefresh` 必重读 `owner.json` 并按 `allowExpired` 复核过期，绝不返回陈旧 `terminalAt === null` 或把已提交 `localTreeStopped=true` 错报为 `false`，且在 `allowExpired: true` 的 worker 退出后二次 `readFinal` 路径上即使刷新出已过期 `terminalAt` 也绝不漏读已落盘的 `final.json`；凡 `final.json` 存在则磁盘 `owner.json.terminalAt` 必已固定。
    14. **Windows/POSIX 停止清理与作用域/回执诚实性（`StopExpiredCleanupSafety`）**：`stopRun` 内全部 `observeRun` 调用均传入 `allowExpired: true`（绝不因并发过期提前抛出 `runExpired` 遗留存活进程）；绝不向调用方返回 `local_stopped=true` 或持久化 `localTreeStopped=true` 而仍存在存活 worker 或子进程树；绝不在 worker 仍存活时覆写 `owner.json`；Windows 两阶段停止在 worker 未确认退出前绝不调用 `stopOwnedTree`/`jobStop`，在 `!alive && processes.length === 0` 时对已观测的未登记后代先预落盘至 `owner.json`（保留 `Boolean(scope)` 诚实性），且绝不把已登记的权威作用域（`windows-job` / `posix-group`）在子树仍存活或未确认停止时降级抹除。
- **违约危害**：
  - 通信与唤醒违约会导致父消息静默丢失或被重复执行、主代理永久空转或把已崩溃 `workerLost` 任务误判为仍在等待回复、以及新旧执行并发写同一工作区。
  - 终态两步读序或 `stopRun` 清理边界违约会导致 `wait`/`read`/`list` 将已完成并停稳的运行误报为 `local_stopped=false` 或放行已过期结果、在 `allowExpired` 下漏读已发布 `final.json`、覆写活 worker 的 `owner.json` 或抹除 `windows-job`/`posix-group` 作用域，或在子进程仍存活时误报 `local_stopped=true`、提前删除 `adapter/` 临时目录甚至放行 `run --resume` 并发执行。
  - 轮次切换崩溃窗口违约会导致 `read --recover` 把已被新轮次作废的 `Turn 1` 旧答案复活为 `answer=complete source=recovered`，或将 `Turn 1` 草稿混入 `Turn 2` 绑定。
- **前提与边界**：
  - 依赖单文件 `atomicJson` / `atomicText` 同盘原子替换语义（`files.mjs`）以及进程身份 `(pid, started)` 在 `workerAlive` / `confirmedTreeStopped` 中可准确区分原进程与退出状态（Windows 侧由 `aw-windows-job` `collectProcessTable` 对缺失活跃必需 PID/重复 PID/瞬态快照错执行有界重采，并在必需 PID 彻底不可读时 fail-closed 抛出 `runObservationFailed`）。
  - 模型覆盖 `passiveDelivery` 全部三种模式（`none` / `in-turn` / `turn-boundary`），不覆盖无通信模式（`communication=false`）及后端内部实现细节。

## 覆盖范围与同步基准

- **Sync Commit**：`cb7a24e28b08b1ce728b2897f6a249798243ec6d`（**未同步 / `unsynced`**，模型与代码已对齐并全 8 组 profile / 18 项不变量 TLC 穷举通过，但工作区存在待提交的受覆盖产品源码修复：`plugins/agent-subagent/commands/scripts/worker.mjs`、`plugins/agent-subagent/commands/scripts/runtime/commands.mjs` 与 `plugins/agent-subagent/commands/scripts/runtime/store.mjs`；待上述修复提交后重跑冷启动即可推进 `Sync Commit` 至新 `HEAD`）。
- **覆盖文件与符号**：
  - `<repo>/plugins/agent-subagent/commands/scripts/worker.mjs:state`（L60-L69）、`event`（L71-L78）、`closeBridge`（L93-L97）、`maybeDrain`（L103-L111）、`settleOutbox`（L112-L127，含 `!exited` 复检）、`flushOutbox`（L128-L149，含 `!exited` 与 `atomicJson(writing)` / `bridge.acceptInput` 两步拆分）、`submitInput`（L150-L191）、`invalidateSupersededTurn`（L201-L224）、`confirmPendingTurnBoundaryDelivery`（L225-L253）、`acceptEvent`（L288-L388；`ready` L319-L331 拆为 `saveBinding`/`state`/`bridge?.activate()`；`closing`/`result` L366-L388）、`createChildBridge({ startPaused: true })` 回调绑定（L393-L424）、`processLaunchStarted` 启动前原子落盘与 `safeSpawn`（L434-L440）、`child.once('exit')` 同步关桥（L461-L464）、`child.identityReady` → `owner.json` 登记（L467-L469）、周期 `observeTree` 登记（L495-L503）、主循环及两步终态提交（L471-L602；L517-L522 `stopOwnedTree`、L589 `atomicJson(owner.json)` → L590 `atomicJson(final.json)` → L591-L602 终态快照与退出）— 对应 `SubagentComm.tla` 与 `SubagentLifecycle.tla` 中的 `WorkerMarkLaunchStarted`、`WorkerSpawnChild`、`WorkerRecordChild`、`WorkerObserveTreeRecordScope`、轮次切换、停树与两步终态提交动作。
  - `<repo>/plugins/agent-subagent/commands/scripts/runtime/adapter-channel.mjs:createChildChannel`（`updateAwaitingParent`、`schedule`、`receive`、`close`、`handleRequest`、`acceptInput`，L20-L155）与 `createChildBridge`（`startPaused`、`paused`/`active`/`closed` 三态阶段机、`channelCanSubmitInput`、`scan`/`activeScan`、`activate` 幂等激活、`close` 有界等待 `inFlightScan` 及未受理请求兜底 `closedResponse`，L158-L307）— 对应 `SubagentComm.tla` 中的桥接与接收队列动作。
  - `<repo>/plugins/agent-subagent/commands/scripts/runtime/commands.mjs:runTask`（`--resume` 门禁 L102-L125）、`eventReport`（L179-L206）、`awaitingParentSnapshot`（L208-L218）、`waitRuns`（L226-L283）、`recoverRun`（L293-L339）、`sendInput`（L379-L397）、`stopRun`（L407-L522；全部 3 处 `observeRun` 调用 L416/L430/L475 传 `allowExpired: true`、Windows 两阶段过期停止与死 worker `observedWindowsDescendants` 扫描/未登记后代预落盘 L434-L476、POSIX 活 worker 保护与非过期/过期 `worker.scope` 及 `processes[0]` 作用域回退、空 `processes` 的 `!run.meta.processLaunchStarted` 守卫 L478-L515、只读 `readFinal` 回执补齐 L517）— 对应 `SubagentComm.tla` 唤醒/发送动作与 `SubagentLifecycle.tla` 中的 `StopOpen`、`StopInitialObserve`、`StopLoopRefresh`、`StopPostLoopAlive`、`StopWinKillWorker`、`StopWinRecheckAlive`、`StopPostDeadRefresh`、`StopCleanupGate`、`StopCleanupPrimary`、`StopPosixFinalize`、`ParentResumeToE2`。
  - `<repo>/plugins/agent-subagent/commands/scripts/runtime/processes.mjs:ownsProcess`（L76-L91，含 win32 uint32 PID 守卫）、`observedWindowsDescendants`（L223-L241）、`stopOwnedWindowsProcess`（L243-L247）与 `stopOwnedTree`（L249-L313，含 `windows-job`/`posix-group` 作用域停树、Windows 单进程 `platformOperationFailed` 退出复核恢复及 `Boolean(scope)` 诚实性）— 对应 `SubagentLifecycle.tla` 中的 `StopWinKillWorker`、`StopWinRecheckAlive`、`StopCleanupPrimary`、`StopPosixFinalize`。
  - `<repo>/plugins/agent-subagent/commands/scripts/runtime/store.mjs:readVerifiedExecution`（L204-L220，含 `processLaunchStarted` 布尔校验）、`confirmedTreeStopped`（L372-L381）、`refreshOwner`（L383-L387）、`needsOwnerRefresh`（L389-L391）、`fixLostTime`（L393-L403，非原地返回）、`saveGap`（L420-L425）、`readExecutionAnswer`（L490-L503）、`saveRecovery`（L505-L532）、`readFinal`（L556-L559）、`observeRun`（L574-L626，含两处 `needsOwnerRefresh` 刷新与 `allowExpired` 无条件二次 `readFinal`、以及 `readOnly` 仅合成不写盘语义）— 对应 `SubagentComm.tla` 与 `SubagentLifecycle.tla` 中的 `Obs*` 与 `Recover*` 动作。
  - `<repo>/plugins/agent-subagent/commands/scripts/runtime/protocol.mjs:createProtocolState`（L65-L167）— 对应 `SubagentComm.tla` 中的 `DrainProtocolDiscipline`（单次 `drain` 与 `drain` 后禁发 `message`）。
- **抽象、省略与搜索边界**：
  - **已建模规模**：
    - `SubagentComm.tla`：从 `starting`（`bridgePhase = "paused"`）起步，覆盖 `ready` 启用/`unsupported` 分支、Window A/B 早到子请求与 `scan`/`close` 竞态、`flushOutbox` 两步拆分及 `child.once('exit')` 同步关桥；2 条可并发发送的父消息 `Msgs = {1, 2}`、至多 1 条子消息 `MaxChildMsgs = 1`、任意点至多 1 次 worker 崩溃 `MaxCrashes = 1`，分别在 `none`（`186,855` 去重状态 / 深度 `33`）、`in-turn`（`993,573` 去重状态 / 深度 `35`）、`turn-boundary`（`1,552,627` 去重状态 / 深度 `37`）与 `comm-wakeup`（`993,573` 去重状态 / 深度 `33`）全空间穷举通过。
    - `SubagentLifecycle.tla`：覆盖 `WorkerMarkLaunchStarted -> WorkerSpawnChild -> WorkerRecordChild`（`worker.mjs:434-469`）与周期 `observeTree` 登记、三步终态发布 `WorkerWriteOwner -> WorkerWriteFinal -> WorkerExit`、`OwnerTimeExpire` 过期转换、完整两步 `openRun -> observeRun` 与 Windows/POSIX 多步 `stopRun` 清理；2 轮交互切换 `Turns = {1, 2}`、任意点至多 1 次 worker 崩溃 `MaxCrashes = 1` 及 `E1 -> E2` 续跑：
      - `lifecycle-core` 与 `lifecycle-recovery`：2 个对称并发 `read --recover` 调用者 `Recoverers = {r1, r2}`（`SYMMETRY Symmetry`、`EnableObserveAndStop = FALSE`、`StopPlatform = "none"`），各 `14,496` 去重状态 / `41,025` 生成状态 / 深度 `23` 全通过；
      - `lifecycle-observe`（`StopPlatform = "posix"`、`Recoverers = {}`、`EnableObserveAndStop = TRUE`）：`5,424,420` 去重状态 / `18,186,758` 生成状态 / 深度 `43` 全通过；
      - `lifecycle-stop-win32`（`StopPlatform = "win32"`、`Recoverers = {}`、`EnableObserveAndStop = TRUE`）：`3,024,288` 去重状态 / `11,179,143` 生成状态 / 深度 `36` 全通过。
  - **明确省略**：
    1. 未建模 `--output-file` 外部镜像 inode 保护、`read --offset --limit` UTF-8 切片、脱敏正则、`listRuns` 多条目排序截断、`scan-expired.mjs` TTL 回收竞态，以及 `stoppingAt` 绝对墙钟计时（`cc6df470b` 将 `stoppingAt ??= Date.now()` 前移至 `await state(...)` 之前属计时修复，无时间模型下不影响状态转移安全）。
    2. 未建模 `snapshotWrites`/`eventWrites` 队列内部磁盘持久 I/O 失败、Windows 重命名重试、具体后端适配器内部进程实现，以及 Windows 上 `aw-windows-job` 监控 `ParentPID` 的异步 10ms 轮询清理延迟或 `worker.pid` 瞬间复用导致无 Job 作用域的逃逸后代在两次快照间不可辨识的 OS 级边界。
    3. 未在 `SubagentComm.tla` 中纳入 `send` 超过 2 条或 `MaxCrashes > 1` 的无界规模。
  - **有界边界声明**：有限边界内无反例仅证明在该模型、属性、假设与消息/轮次/崩溃界限内未发现违约，不构成无界正确证明；抽象模型检查与真实代码的一致性依赖上述 `file:symbol` 逐 `await`/syscall 映射核对。

## 一键运行

在仓库根目录执行（默认顺序运行全部 8 组 profile，保存原始 TLC 日志与 `summary.json` 到 `<repo>/.tmp/verify-formal-subagent-v8/runs/<run-id>/`）：

```bash
node .agents/skills/verify-formal-subagent-v8/scripts/run-tlc.mjs --profile all --format text
```

常用定向参数：
- 单跑某组属性：`--profile comm-delivery-none` / `comm-delivery-in-turn` / `comm-delivery-turn-boundary` / `comm-wakeup` / `lifecycle-core` / `lifecycle-recovery` / `lifecycle-observe` / `lifecycle-stop-win32`
- 断网环境强制仅用本地缓存 jar：`--offline`（或指定 `--jar <path>` / `TLA2TOOLS_JAR`）
- 机器可读输出：`--format json`
- 退出码约定：`0` 全部通过（且探索状态数 `> 0`）、`1` 检出属性违约反例（含初始状态违约）、`2` 参数错误、`3` 环境/工具/校验或 TLC 运行阻塞（含 0 状态空检查）。

## 负例敏感性基线

以下可撤销破坏样例均在隔离临时副本中经一键命令实测核验（仅核验**模型检查器敏感性**；实现一致性由上节 `file:symbol` 逐 `await`/syscall 映射核验承担）：

1. **`comm-delivery-none`（退回 `startPaused: false` 或 Window B 提前激活桥）**：在隔离副本 `<临时目录>/SubagentComm.tla` 中将 `Init` 的 `bridgePhase = "paused"` 改为 `"active"`（对应去掉 `worker.mjs:396` 的 `startPaused: true`），或在 `WorkerReadySaveBinding` 中提前置 `bridgePhase' = "active"` → 退出码 `1`，报红 `Error: Invariant PausedBridgeUntilReadySettled is violated`（初始状态或 3 步）。
2. **`comm-delivery-in-turn` / `comm-delivery-none`（删 `child.once('exit')` 同步关桥或删 `scan` 关桥后守卫）**：在隔离副本 `<临时目录>/SubagentComm.tla` 中使 `WorkerAdapterExit` 不关闭 `bridgePhase`/`receiving`（对应删掉 `worker.mjs:459` `void closeBridge(...)`）→ 退出码 `1`，报红 `Error: Invariant AdapterExitBridgeSync is violated.`（2 步）；或在 `BridgeScanDispatchSend` 中去掉 `bridgePhase = "active"` 与 `~adapterExited` 守卫（对应删掉 `adapter-channel.mjs:205` `if (phase !== 'active') return;`）→ 退出码 `1`，报红 `Error: Invariant AdapterExitBridgeSync is violated.`（9 步）。
3. **`comm-wakeup`（缺失 `readFinal` 复检 / 先排空 `outbox/` 后写 `final.json`）**：在隔离副本 `<临时目录>/SubagentComm.tla` 中将 `WaitRecheckFinal` 的 `LET wakes == ~finalExists` 改为 `TRUE` → 退出码 `1`，报红 `NoWakeupAfterTerminalFinal`（11 步）；去掉 `ObserveRunDrainOutbox` 的 `finalExists` 前置守卫 → 退出码 `1`，报红 `NoStaleWakeupAfterDelivery`。
4. **`comm-delivery-in-turn`（删除 `worker.mjs:121` 复检）**：将 `SettleSubRecheck` 的 `snapAwaiting'` 改为 `UNCHANGED snapAwaiting` → 退出码 `1`，报红 `NoLostAwaitingParentSignal`。
5. **`lifecycle-recovery` / `lifecycle-core`（轮次切换顺序与 `--resume` 守卫）**：颠倒 `InvalidateStep1ClearBinding` 与 `InvalidateStep2Unlink` → 退出码 `1`，报红 `NoStaleSupersededTurnRecovery`（9 步）；在 `InvalidateStep1ClearBinding` 提前写 `bindingTurn' = 2` → 退出码 `1`，报红 `NoTurn2BindingWithStaleTurn1Files`（5 步）；去掉 `ParentResumeToE2` 进程树守卫 → 退出码 `1`，报红 `NoConcurrentResumedExecution`（4 步）。
6. **`lifecycle-observe` & `lifecycle-stop-win32`（两步终态读序、Windows 两阶段与 POSIX 清理守卫）**：
   - `lifecycle-stop-win32` 去掉 `StopCleanupGate` 的 `~stopMetaLaunchStarted` 守卫（对应删掉 `commands.mjs:510` `&& !run.meta.processLaunchStarted`）→ 退出码 `1`，报红 `StopExpiredCleanupSafety`（9 步，`1:Initial predicate -> 2:WorkerMarkLaunchStarted -> 3:WorkerSpawnChild -> 4:WorkerCrash -> 5:StopOpen -> 6:StopInitialObserve -> 7:StopPostLoopAlive -> 8:StopPostDeadRefresh -> 9:StopCleanupGate`）；
   - `lifecycle-observe` 去掉 `StopCleanupGate` 非过期 POSIX `worker.scope` 兜底与 `~stopMetaLaunchStarted` 守卫（对应倒回 `commands.mjs:480,510`）→ 退出码 `1`，报红 `StopExpiredCleanupSafety`（9 步）；
   - `lifecycle-stop-win32` 去掉 `StopCleanupGate` 的 `StopPlatform = "posix"` 限制（对应删掉 `commands.mjs:479` `&& process.platform !== 'win32'`）→ 退出码 `1`，报红 `StopExpiredCleanupSafety`（12 步，`stopWinTreeWhileWorkerAlive`）；
   - `lifecycle-stop-win32` 去掉 `StopPostDeadRefresh` 的 `ownerProcState = "empty"` 守卫（对应删掉 `commands.mjs:469` `run.meta.processes.length === 0`）→ 退出码 `1`，报红 `StopExpiredCleanupSafety`（13 步，`stopDroppedLiveScope`）；
   - `lifecycle-observe` 在 `StopPosixFinalize` 允许 `nowAlive` 写 `owner.json`（对应倒回 `commands.mjs:500` 活 worker 覆写）→ 退出码 `1`，报红 `StopExpiredCleanupSafety`（11 步，`stopOverwroteLiveWorkerOwner`）；
   - `lifecycle-observe` 去掉 `StopPosixFinalize` 的 `doFallback` 并令 `overwriteProcs == TRUE`（对应删掉 `commands.mjs:501-505` `processes[0].scope` 回退与保留守卫）→ 退出码 `1`，报红 `StopExpiredCleanupSafety`（13 步，`stopDroppedLiveScope`）。

## 失败分诊（建模错误 vs 真实产品缺陷）

1. 将反例 `<profile>.log` 中的 `State 1..N` 按步序逐条回放到 `<repo>/plugins/agent-subagent/commands/scripts/` 对应文件：若某一步转换在当前源码中不可能发生，属**建模错误或代码漂移**（需按现行源码更新模型，不直接归为产品 bug）。
2. 若每一步均对应当前源码真实可发生的 `await`/syscall 边界，属**真实产品缺陷**——保留原始反例日志并用代码术语短步序上报，**严禁削弱属性或迁就模型换通过**。
3. 改动触及上述覆盖文件但跳过本检查、或当前处于 `unsynced` 状态待产品缺陷修复后再落位 `Sync Commit` 时，提示用户显式启动 `dev-formal-verify-author` 执行维护模式同步基准。
