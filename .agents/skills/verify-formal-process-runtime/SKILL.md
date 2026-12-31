---
name: verify-formal-process-runtime
description: 检查 packages/process-runtime 的 POSIX verified-observed 进程树归属、PID/PGID 复用防误杀、租约哨兵校验、共享采样器与终止清理确认协议的形式化不变量。改动触及 process-tree-types.ts、process-tree-posix-query.ts、process-tree-posix-reconcile.ts、process-tree-posix-sampler.ts、process-tree-termination.ts 或 process.ts 时用于一键复跑 TLC 模型检查并验证不变量。
compatibility: Node.js >=22.12.0、Java >=11（脚本自动探测本机 JDK 11+）与固定版 TLA+ TLC（tlaplus v1.7.4 / TLC 2.19，SHA-256 校验，优先复用本仓已有缓存或自动缓存至 .tmp/verify-formal-process-runtime/tools/）。
metadata:
  short-description: 一键复跑 process-runtime POSIX 进程树隔离与共享采样器 TLA+/TLC 形式化检查并追踪同步基准
---

# Verify Formal · Process Runtime

对 `packages/process-runtime` 的 POSIX `verified-observed` 进程树归属判定、PID/PGID 复用防误杀、租约哨兵校验、多步 `unreadable` 标记确认、三阶段终止清理、共享采样器投递隔离及 `runProviderProcess` 评分证据门禁执行有界穷举 TLA+/TLC 模型检查（双模块 `PosixAuthorityAndCleanup.tla` + `PosixSamplerAndLease.tla`，4 组独立 profile）。

## 属性承诺与危害（人话）

- **属性（共 11 项不变量，分两组模块检验）**：
  - **进程归属、复用防误杀与清理确认（`PosixAuthorityAndCleanup.tla`，5 项）**：
    1. **绝不按 PID 误杀无辜或复用进程（`NoMisdirectedPidSignal`）**：任何单进程 `SIGTERM`/`SIGKILL`（`signalIdentity`）仅可发往授权快照中确属被测 provider 生命周期的进程，绝不发往无辜进程、错代进程，且在 Linux `procfs` 模式下绝不发往无当前 marker 或被标记为 `replacementPids` 的进程。
    2. **绝不按进程组误杀复用 PGID 中的无辜进程（`NoMisdirectedGroupSignal`）**：任何进程组信号 `kill(-pgid, SIGTERM/SIGKILL)`（`signalProcessGroup` + `safelyOwnedProcessGroup`）发出时，授权快照中 `pgid` 内绝不得包含无辜/非 provider 成员（即使原 `root` 已退出且 OS 将原 PID/PGID 复用给无辜进程组）。
    3. **禁止在未确认/共享/已复用组态下发组信号（`NoGroupSignalInBadMode`）**：当 `rootPgidMode` 为 `undefined`、`shared` 或 `reused` 时，绝不得发出进程组信号 `kill(-pgid, ...)`。
    4. **绝不误杀租约哨兵（`NoSentinelSignaled`）**：任何清理信号绝不指向 `lease.sentinel` 进程。
    5. **绝不伪报清理完成或放行存活后代正常完成（`NoFalseConfirmedCleanup`）**：只要最终核验快照中仍有存活的非僵尸 provider 进程、租约哨兵已失效、或观测到违约（丢 marker / 脱组 / 不可读未消除），`terminatePosixProcessTree` 绝不得返回清理确认成功；正常完成（`reason = "complete"`）时若 `termination-start` 快照存在已知存活非僵尸后代，同样必须拒绝确认完成。
  - **共享采样器、租约隔离与评分门禁（`PosixSamplerAndLease.tla`，6 项）**：
    6. **绝不向新租约投递租约前或未查询的共享 marker 扫描（`NoPreLeaseOrUnqueriedDelivery`）**：`acquireProcessTreeInspectionLease` 记录的 `preLeaseMarkerQueries` 及 Linux `procfs` 未包含本订阅者 marker 的在途扫描，绝不得投递给该新订阅者。
    7. **销毁后零投递污染（`NoPostDisposeDelivery`）**：观察器 `state.disposed = true` 后，任何残留的共享采样器投递不得再变更其状态。
    8. **Linux `procfs` 重叠查询必二次刷新再发信号（`OverlappingProcfsFreshAuthority`）**：存在 `overlappingProcfsQuery` 且 `termination-start` 首轮快照发现清理目标（`markerLookupAttempts === 1`）时，必须在排空在途观察后补取一次新的即时快照，绝不得直接用可能重叠的旧表发清理信号。
    9. **任何观察/清理/退租失败均阻断评分证据采信（`CleanupFailureBlocksGrading`）**：`runProviderProcess` 只要触发观察失败、终止清理失败或 `inspectionLease.release()` 失败，绝不得以 `gradingEvidenceAccepted = true` 正常返回。
    10. **终止原因单调防覆盖（`TerminationReasonMonotonicity`）**：先落锁的非 `complete` 终止原因（`abort`/`timeout`/`max-buffer`）绝不被后续 `close` 事件的 `complete` 覆盖。
    11. **已获取租约退出必释放（`LeaseAlwaysReleasedOnExit`）**：凡成功获取 `inspectionLease` 的 `runProviderProcess`，无论成功或异常退出前必完成 `inspectionLease.release()`。
- **违约危害**：
  - `NoMisdirectedGroupSignal` / `NoMisdirectedPidSignal` 违约会导致评估或工具清理阶段向宿主机上无关的第三方用户进程发送 `SIGTERM`/`SIGKILL` 造成进程误杀与数据丢失。
  - `NoFalseConfirmedCleanup` / `CleanupFailureBlocksGrading` 违约会导致逃逸后代仍在后台修改工作区或消耗资源的情况下，上层 Eval/调用方误判清理已确认并采信受污染的评测结果。
  - `NoPreLeaseOrUnqueriedDelivery` / `OverlappingProcfsFreshAuthority` 违约会导致共享采样器跨租约误报 `inspection-lease-invalid` 假失败或凭过期表误发清理信号。
- **前提与边界**：
  - 模型假定同一 PID 槽位上不同代次进程具有不同的 `startTime`（Linux `procfs` 为内核启动 tick，Darwin `ps` 为秒级 `lstart`；Darwin 同秒内 PID 复用属 OS 精度边界，不在本模型内）。
  - 模型仅检验基于**授权快照**的信号与确认安全性；快照采样完成后至内核执行 `kill()` 之间的 OS 级 TOCTOU 窗口属用户态观察器的固有边界（对应 `<repo>/packages/process-runtime/src/process.ts` `VERIFIED_OBSERVED_CONTAINMENT_LIMITATION`）。
  - OS 行为严格遵守 POSIX 内核进程组规则：仅当 `pgid = r` 内已无任何存活成员时，复用 PID `r` 的无辜进程才可重新建立 `pgid = r` 并向其派生无辜子进程。

## 覆盖范围与同步基准

- **Sync Commit**：`f171604ec68ac023d28160ad6169356e77503823`（受覆盖 6 个源码文件工作区洁净；原 `authority-ps-darwin` 检出的 `NoMisdirectedGroupSignal` 缺陷已于该提交修复，全部 4 组 profile / 11 项不变量冷启动复跑全通过）。
- **覆盖文件与符号**：
  - `<repo>/packages/process-runtime/src/process-tree-types.ts:ObservationState`（L212-L240）、`identityMatches` / `posixIdentityMatches`（L315-L327）、`usesLinuxProcfs`（L329-L335）、`refreshDescendants`（L423-L466）、`refreshObservedProcesses`（L468-L517）— 对应 `PosixAuthorityAndCleanup.tla` 的 `RefreshRoot`、`RefreshDescByMarker`、`RefreshDescByParent` 与身份匹配算子。
  - `<repo>/packages/process-runtime/src/process-tree-posix-query.ts:confirmDarwinMarkers`（L437-L537）与 `validateLeaseSnapshot`（L566-L582）— 对应 `PosixAuthorityAndCleanup.tla` 的 `RecheckPsDarwin` 与哨兵有效性门禁。
  - `<repo>/packages/process-runtime/src/process-tree-posix-reconcile.ts:groupLeaderWasReused`（L138-L142）、`retainRootReuse`（L144-L155）、`expectedProcessGroup`（L160-L164）、`isRelevantPosixProcess`（L183-L190）、`acceptPosixSnapshot`（L192-L718；含 `needsConfirmation` L260、`inspectProcessGroup` L272、`inspectLeasedProcfsTable` L325、`unreadablePids` 重检与 `obs_settled` L351-L546、Darwin 确认 L547-L586、`markerlessInitialGroupPids` 与 `verifySurvivors` L653-L674）与 `latchLiveDescendantCompletionFailure`（L849-L871）— 对应 `PosixAuthorityAndCleanup.tla` 的 `RetainRootReuse`、`IsRelevantC`、`ApplyProcfsInspect`、`ApplyPsDarwinFinalize`、`RecheckProcfs`、`ObsSettledProcfs`、`RecheckPsDarwin`。
  - `<repo>/packages/process-runtime/src/process-tree-posix-sampler.ts:acquireProcessTreeInspectionLease`（L114-L195，含 `preLeaseMarkerQueries` L187）、`deferSamplerDelivery`（L256-L262）、`deliverSamplerIdentity`（L264-L336）、`deliverSamplerMarkers`（L338-L367）、`waitForSamplerDelivery`（L369-L375）、`scanSamplerIdentity`（L377-L415）、`runMarkerScan`（L417-L452）、`stopObservingPosixState`（L511-L521）、`createProcessTreeObservation`（L542-L655）— 对应 `PosixSamplerAndLease.tla` 的租约获取、订阅排除、共享扫描与投递动作。
  - `<repo>/packages/process-runtime/src/process-tree-termination.ts:readImmediatePosixSnapshot`（L50-L135）、`signalIdentity`（L138-L150）、`safelyOwnedProcessGroup`（L152-L176）、`signalProcessGroup`（L178-L187）、`terminatePosixProcessTree`（L314-L427，含 `overlappingProcfsQuery` L330、冻结 `finalSamplerQueries` L335、`signalOwned` L368-L374、二次刷新 L380-L387 及三阶段 `SIGTERM`/`SIGKILL`/`termination-verification` L397-L427）— 对应双模块的终止与发信号动作。
  - `<repo>/packages/process-runtime/src/process.ts:runProviderProcess`（L101-L420，含 `inspectionLease` 获取与释放 L161-L163/L388-L418、`performCleanup` L211-L256、`startCleanup` 单飞与 `terminationReason ??= reason` L258-L282、`onFailure -> abort` L305-L307 及 `close` 结算 L329-L369）— 对应 `PosixSamplerAndLease.tla` 的终止原因单调性、退租必达与评分门禁。
- **抽象、省略与搜索边界**：
  - **已建模规模**：
    - `PosixAuthorityAndCleanup.tla`：2 个动态 PID 槽位（`r` 根进程槽 + `c` 子进程/复用槽）+ 租约哨兵 `s`、`MaxIncarn = 2`（每槽至多 1 次 PID 复用）、`MaxObsSnaps = 1`（至多 1 次周期观测 + 3 阶段终止共 4 轮完整快照及多步重检），OS 演进严格限定于真实 `await` 边界（与 JS 单线程事件循环双模拟）：
      - `authority-procfs`：`2,406,166` 去重状态 / `11,442,465` 生成状态 / 深度 `27`（全通过，约 `36s`）；
      - `authority-ps-darwin`：`6,496,250` 去重状态 / `30,240,331` 生成状态 / 深度 `24`（全通过，约 `85s`）。
    - `PosixSamplerAndLease.tla`：2 个对称并发订阅者 `Subs = {s1, s2}`（`SYMMETRY Symmetry`）、每类采样查询 `MaxQueries = 2`：
      - `sampler-procfs`：`130,776` 去重状态 / `896,843` 生成状态 / 深度 `24`（全通过，约 `3.5s`）；
      - `sampler-ps`：`184,196` 去重状态 / `1,248,914` 生成状态 / 深度 `24`（全通过，约 `4.4s`）。
  - **明确省略**：
    1. 未建模 Windows 路径（`terminateWindowsProcessTree`、`windows-job.ts`、`windows-native.ts`）、无租约非周期模式（`coalescePosixMarkerScans` 2ms 批合并、无 `marker` 的纯 `ppid` 跟踪）以及 `linux-process-marker.ts` 内部 `/proc/self/fd` 同步/异步读字节上限与 `PROCFS_INVALID_IDENTITY` 单次重试。
    2. 未建模 Linux `ps` 专属的 `X` 僵尸占位 `UINT32_MAX` PGID 复核（`settleLinuxPsGroupDeparture`）与绝对墙钟超时预算（`deadline` 过期以非确定性失败分支抽象）。
    3. 未建模超过 2 个动态 PID 槽位、多级孙进程链（`r -> c1 -> c2`）或超过 2 代 PID 复用的无界规模。
  - **有界边界声明**：有限边界内无反例仅证明在该模型、属性、假设与进程/查询界限内未发现违约，不构成无界正确证明；抽象模型检查与真实代码的一致性依赖上述 `file:symbol` 逐 `await`/系统调用映射核对。

## 一键运行

在仓库根目录执行（默认顺序运行全部 4 组 profile，保存原始 TLC 日志与 `summary.json` 到 `<repo>/.tmp/verify-formal-process-runtime/runs/<run-id>/`）：

```bash
node .agents/skills/verify-formal-process-runtime/scripts/run-tlc.mjs --profile all --format text
```

常用定向参数：
- 单跑某组 profile：`--profile authority-procfs` / `authority-ps-darwin` / `sampler-procfs` / `sampler-ps`
- 断网环境强制仅用本地缓存 jar：`--offline`（或指定 `--jar <path>` / `TLA2TOOLS_JAR`）
- 机器可读输出：`--format json`
- 退出码约定：`0` 全部通过（且探索状态数 `> 0`）、`1` 检出属性违约反例（含初始状态违约）、`2` 参数错误、`3` 环境/工具/校验或 TLC 运行阻塞（含 0 状态空检查）。

## 负例敏感性基线

全部 4 组通过 profile 均在隔离临时副本中经一键命令实测核验（仅核验**模型检查器敏感性**；实现一致性由上节 `file:symbol` 逐 `await`/系统调用映射核验承担）：

1. **`authority-procfs`（去掉 `SafelyOwnedGroup` 的 `~unverifiedMember` 守卫）**：在隔离副本 `<临时目录>/PosixAuthorityAndCleanup.tla` 中将 `SafelyOwnedGroup` 的 `/\ (originalLeaderPresent \/ ~unverifiedMember)` 改为 `/\ TRUE`（对应删掉 `process-tree-termination.ts:170-174` 的成员核验）→ 退出码 `1`，报红 `NoMisdirectedGroupSignal`（7 步反例）。
2. **`authority-ps-darwin`（退回 `originalLeaderPresent` 为旧短路 `~StrictProcfs /\ mode = "owned"`）**：在隔离副本 `<临时目录>/PosixAuthorityAndCleanup.tla` 中删去 `originalLeaderPresent` 对原根仍在位的核验（对应删掉 `process-tree-termination.ts:169` 的 `posixIdentityMatches(state.root, snapshot)`）→ 退出码 `1`，报红 `NoMisdirectedGroupSignal`（9 步反例）。
3. **`sampler-procfs`（跳过重叠 `procfs` 查询的二次刷新 `term_snap2`）**：在隔离副本 `<临时目录>/PosixSamplerAndLease.tla` 中将 `FinishTermDrainAndSnap1` 的 `ELSE IF outcome = "targets_single_attempt" /\ overlapAtTerm[u] THEN` 改为 `ELSE IF FALSE THEN`（对应删掉 `process-tree-termination.ts:380-387`）→ 退出码 `1`，报红 `OverlappingProcfsFreshAuthority`（9 步）。
4. **`sampler-ps`（去掉 `preLeaseMarkerQueries` 排除守卫）**：在隔离副本 `<临时目录>/PosixSamplerAndLease.tla` 中从 `SubscribeObservation` 的 `excl` 删去 `mkGen = beforeLease`（对应删掉 `process-tree-posix-sampler.ts:598` `markerGeneration === beforeLease`）→ 退出码 `1`，报红 `NoPreLeaseOrUnqueriedDelivery`（8 步）。

## 失败分诊（建模错误 vs 真实产品缺陷）

1. 将反例 `<profile>.log` 中的 `State 1..N` 按步序逐条回放到 `<repo>/packages/process-runtime/src/` 对应文件：若某一步转换在当前源码中不可能发生，属**建模错误或代码漂移**（需按现行源码更新模型，不直接归为产品 bug）。
2. 若每一步均能在当前源码中真实发生，属**真实产品缺陷**——保留原始反例日志并用代码术语短步序上报，**严禁削弱属性或迁就模型换通过**。
3. 改动触及上述 6 个覆盖文件后，提示用户显式启动 `dev-formal-verify-author` 执行维护模式同步基准。
