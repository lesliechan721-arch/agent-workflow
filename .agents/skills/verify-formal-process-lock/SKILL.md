---
name: verify-formal-process-lock
description: 检查 AW_HOME 进程写锁与 Stale 锁回收协议的形式化不变量（并发互斥、绝不形成活进程永久死锁、绝不跨代误删新建锁目录）。改动触及 process-lock.ts 或 aw-home-mutation-lock.ts 时用于一键复跑 TLC 模型检查并验证不变量。
compatibility: Node.js >=22.12.0、Java >=11（脚本自动探测本机 JDK 11+）与固定版 TLA+ TLC（tlaplus v1.7.4 / TLC 2.19，SHA-256 校验，首次运行可自动缓存至 .tmp/verify-formal-process-lock/tools/）。
metadata:
  short-description: 一键复跑 AW_HOME 进程写锁 TLA+/TLC 形式化属性检查并追踪代码同步基准
---

# Verify Formal · Process Lock

对全仓唯一的 `AW_HOME` 文件系统并发写锁及 stale 锁回收协议执行有界穷举 TLA+/TLC 模型检查，保护所有强配置与强状态写入的互斥和可恢复性。

## 属性承诺与危害（人话）

- **属性**：
  1. **严格互斥（`MutualExclusion`）**：任何时刻至多只有一个进程持有 `AW_HOME` 写锁进入临界区。
  2. **活持有者不被抹除（`LiveHolderNotDeleted`）**：进程持有写锁期间，锁目录存在且其专属 `owner-<token>.json` 记录完整保留、不会被竞争者误删或篡改。
  3. **无活进程永久死锁与无误报释放失败（`NoAbandonedLiveOwnerDeadlock` / `NoSpuriousReleaseError`）**：在无持久磁盘 I/O 故障前提下，全部存活进程离开锁协议后，磁盘上残留的 `owner-<token>.json` 绝不指向任何仍存活且已放弃/结束租约的进程；存活持有者执行 `release()` 时其 `owner-<token>.json` 绝不会意外消失或失配。
  4. **无误删在持锁目录与单 owner 结构不变（`NoIllegalCrossGenDirDeletion` / `SingleOwnerFileAtMost`）**：任何 `rmdir(lockPath)` 都绝不会删掉仍由存活持有者持有的锁目录（持有者主动 `unlink(owner-<token>.json)` 离开临界区后产生的空目录属无主残留，允许任意后续或延迟 `rmdir` 清理），且正常新协议运行下 `lockPath` 内至多只存在 1 个 `owner-<token>.json`。
- **违约危害**：一旦互斥失守，两个并发 `aw` 写命令可同时修改 `AW_HOME` 强配置/强状态导致数据覆盖或损坏；一旦出现活进程残留 owner 死锁，长驻进程（如持续运行的宿主或测试进程）会令全部后续写命令持续阻塞直至 10 分钟超时失败。
- **前提与跨平台语义**：
  - 协议在建暂存目录前与执行 `rename` 前两次通过 `assertLockPathNotNonDirectory()`（`lstat`）fail-closed 拒绝普通文件或符号链接（防止 Windows `MoveFileExW(..., MOVEFILE_REPLACE_EXISTING)` 覆写外部非目录路径）；随后在同盘私有暂存目录 `<lockPath>.stage-<token>` 内写入 `owner-<token>.json` 并通过单次原生原子 `fsPromises.rename(stageDir, lockPath)`（绕过 `fs-extra`/`graceful-fs` 的 60 秒隐式重试与跟随符号链接的 `fs.stat` 回退）发布——活进程永远不创建空的 `lockPath`。竞争等待期立即清理暂存目录（若清理因瞬态句柄占用受阻则轮换至 `<lockPath>.stage-<token>-<attemptIndex>` 并在 `finally` 中 `flushPendingStageDirs()` 延迟回收），仅在锁空闲或回收后重建暂存目录发布。
  - 模型对空 `lockPath` 上的 `rename(stageDir, lockPath)` 同时允许“原子替换成功（POSIX）”与“失败进入回收（Windows `MoveFileExW`）”两种非确定性分支，并在发布前预检/缺失锁重命名与全部恢复 syscall（`lstat`/`readdir`/`readFile`/`unlink`/`rmdir`）上纳入 `EBUSY` 及 `win32` `EPERM`/`EACCES` 瞬态竞争分支（不修改 `lockPath` 即中止当次尝试，按 `tryPublishFirst = false` 有界重探至 `MAX_TRANSIENT_RECOVERY_RETRIES = 8` 或退回退出；POSIX 权限错保持快速 fail-closed），在单次 TLC 检查中同时覆盖 POSIX 与 Windows 目录重命名及瞬态竞争语义。
  - 模型假设同挂载点内单次 `rename`/`unlink`/`rmdir` 原子执行，且不同代进程复用同一 PID 时原生 `processStartIdentity` 可跨环境一致读取（`darwin` 通过固定 `TZ=UTC`、`LC_ALL=C`、`LC_TIME=C`、`LANG=C` 调用 `/bin/ps -o lstart=` 消除跨时区/区域漂移；`win32` 经 `@lesliechan721/aw-process-runtime` 与 `aw-windows-job` `processStart` 读取原生进程启动时间，遇 `ERROR_ACCESS_DENIED` 降级 `PROCESS_QUERY_LIMITED_INFORMATION` 以识别受保护进程 PID 复用、彻底不可读时返回 `null` 保持 fail-closed；`lstart` 秒级碰撞与 `instance:` 回退属 fail-closed 仅延迟回收，不破坏安全性）。

## 覆盖范围与同步基准

- **Sync Commit**：`c782788bb24bae7c43ea402a1af9399999cc7007`（已同步至该已提交 `HEAD`，受覆盖的 `process-lock.ts` 与 `aw-home-mutation-lock.ts` 无未提交改动，全 3 组 profile / 6 项不变量 TLC 穷举通过）。
- **覆盖文件与符号**：
  - `<repo>/packages/cli/src/utils/process-lock.ts:defaultFileSystem.rename`（L70-L72）— 原生 `fsPromises.rename` 原子发布边界（绕过 `fs-extra`/`graceful-fs` 60 秒重试与 symlink 跟随回退）
  - `<repo>/packages/cli/src/utils/process-lock.ts:readProcessStartIdentity` & `ownerIsRecoverable`（L121-L205）— 模型 `OwnerIsRecoverable`（跨环境固定的 `darwin` `lstart`、经 `@lesliechan721/aw-process-runtime` 读取的 Windows 原生启动时间与进程退出/PID 复用判定）
  - `<repo>/packages/cli/src/utils/process-lock.ts:isTransientRecoveryContention`、`assertRegularLockDirectoryStat`、`LockRecoveryOutcome` & `tryRecoverLock`（L103-L106, L212-L334）— 模型 `RecReaddir`、`RecReadOwner`（含 `ENOENT` 跳过 `unlink` 直落 `rmdir` 分支）、`RecUnlinkOwner`（按 `owner-<token>.json` 精准删除且忽略 `ENOENT`）、`RecRmdir`（忽略 `ENOENT`/`ENOTEMPTY`），以及四态 `LockRecoveryOutcome` 瞬态竞争分支 `RecTransientRetry` / `RecTransientExit`
  - `<repo>/packages/cli/src/utils/process-lock.ts:acquireProcessLock` 与 `lease.release`（L95-L96, L336-L687；含 `assertLockPathNotNonDirectory` L414-L428、`cleanupStageDir`/`flushPendingStageDirs` L444-L488、`createLease` L490-L553）— 模型 `AcquireRenameSuccess` / `AcquireRenameContended` / `AcquireTransientToRecovery`（双点非目录 `lstat` 预检、私有 `.stage-<token>[-<attempt>]` 轮换制备与原生 `fsPromises.rename` 原子发布、瞬态竞争进入恢复路径）、`ReleaseVerifyOwner`、`ReleaseUnlinkOwner`、`ReleaseRmdir`（忽略 `ENOENT`/`ENOTEMPTY`；代码侧并发 `release()` 通过共享 in-flight Promise 串行化）
  - `<repo>/packages/cli/src/utils/aw-home-mutation-lock.ts:releaseMutationLease` 与 `withAwHomeMutationLock`（L82-L105, L117-L190；释放重试调用 L178-L188；`isCurrentProcessHoldingAwHomeMutationLock` L37-L42 为进程内只读持锁计数，不改变文件系统锁协议）— `releaseMutationLease` 对瞬态 `EBUSY`/`EACCES`/`EPERM`/`EIO`/`EINTR`/`ENOTEMPTY` 执行 6 次有界退避重试（`10/25/50/100/200ms`）
- **抽象、省略与搜索边界**：
  - **已建模规模（对称约简 `SYMMETRY Symmetry`）**：4 个并发进程槽 `Procs = {p1, p2, p3, p4}`、最多 4 代锁获取 `MaxTokens = 4`、最多 2 次任意点进程崩溃 `MaxCrashes = 2`、PID 复用代次 `MaxIncarn = 2`。全空间 `1,074,973` 生成状态 / `108,188` 去重状态、最大深度 `34–35`（全通过约 `4.5s`/profile）。
  - **明确省略**：
    1. 未建模持久不可恢复的磁盘 I/O 故障（若 `unlink(owner-<token>.json)` 持续失败超过 `releaseMutationLease` 全部退避重试并由上层告警放弃租约，该活进程退出前仍会保留其 `owner-<token>.json`）。
    2. 未建模外部人为篡改或损坏的畸形 `owner-<token>.json`（由 `graceMs` 保护）、外部无关文件或符号链接（fail-closed；外部非协议进程在预检 `assertLockPathNotNonDirectory()` 与 Windows `MoveFileExW` 之间创建普通文件的 OS 级 TOCTOU 窗口不在协议参与者集合内）、`persistentFaultPath` / `AbortSignal` 细粒度取消时序，以及私有 `.stage-<token>[-<attempt>]` 轮换清理重试（严格限定于与 `lockPath` 不相交的同盘兄弟路径）。
    3. 未建模与未修复旧版（如 `0.1.0-beta.105` 仍先 `mkdir` 空目录再 `link(owner.json)`）混合并发运行的跨版本窗口（新版已在 `tryRecoverLock` 支持对稳态活 `owner.json` fail-closed 保护及对已退出旧版 `owner.json` 宽限期回收，但旧版自身的 `mkdir`-至-`link` 空目录窗口属旧版固有缺陷，需待旧版进程退出）。
  - **有界边界声明**：有限边界内无反例仅证明在该模型、属性、假设与进程/代次边界内未发现违约，不构成无界正确证明；抽象模型检查与真实代码的一致性依赖上述 `file:symbol` 逐 syscall 映射核对。

## 一键运行

在仓库根目录执行（默认顺序运行 `mutex`、`deadlock`、`lifecycle` 三组独立配置，保存原始 TLC 日志与 `summary.json` 到 `<repo>/.tmp/verify-formal-process-lock/runs/<run-id>/`）：

```bash
node .agents/skills/verify-formal-process-lock/scripts/run-tlc.mjs --profile all --format text
```

常用定向参数：
- 单跑某组属性：`--profile mutex` / `--profile deadlock` / `--profile lifecycle` / `--profile combined`
- 断网环境强制仅用本地缓存 jar：`--offline`（或指定 `--jar <path>` / `TLA2TOOLS_JAR`）
- 机器可读输出：`--format json`
- 退出码约定：`0` 全部通过（且探索状态数 `> 0`）、`1` 检出属性违约反例（含初始状态违约）、`2` 参数错误、`3` 环境/工具/校验或 TLC 运行阻塞（含 0 状态空检查）。

## 负例敏感性基线

- **可撤销破坏样例**：在隔离临时目录副本 `<临时目录>/ProcessLock.tla` 中去掉 `RecReadOwner` 的 `OwnerIsRecoverable(dirFiles[tok])` 守卫（对应删掉 `process-lock.ts` 中 `ownerIsRecoverable` 校验），运行 `node .agents/skills/verify-formal-process-lock/scripts/run-tlc.mjs --tla <临时目录>/ProcessLock.tla --profile mutex --format text`（即使使用其他文件名如 `temp.tla`，脚本也会在隔离临时目录内按 `MODULE` 名称自动匹配）。
- **预期反例信号**：退出码 `1`，TLC 报红 `Error: Invariant LiveHolderNotDeleted is violated.`，6 步特征反例为 `1:Initial predicate -> 2:AcquireRenameSuccess -> 3:AcquireRenameContended -> 4:RecReaddir -> 5:RecReadOwner -> 6:RecUnlinkOwner`（验证模型检查器敏感性；实现一致性由上节 `file:symbol` 逐 syscall 映射核验承担）。

## 失败分诊（建模错误 vs 真实产品缺陷）

1. 将反例 `<profile>.log` 中的 `State 1..N` 按步序逐条回放到 `<repo>/packages/cli/src/utils/process-lock.ts` 与 `aw-home-mutation-lock.ts`：若某一步转换在当前源码中不可能发生，属**建模错误或代码漂移**（需更新模型，不直接归为产品 bug）。
2. 若每一步均对应当前源码真实可发生的 `await`/syscall 边界，属**真实产品缺陷**——保留原始反例日志并用代码术语短步序上报，**严禁削弱属性或迁就模型换通过**。
3. 改动触及 `process-lock.ts` 或 `aw-home-mutation-lock.ts` 但跳过本检查，或当前仍处于 `unsynced` 状态待提交后落位 `HEAD` SHA 时，提示用户显式启动 `dev-formal-verify-author` 执行同步维护。
