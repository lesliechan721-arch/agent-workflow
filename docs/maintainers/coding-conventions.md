# Coding Conventions

本文件面向仓库维护者，负责 TypeScript 实现约定。系统边界和产品合同见[维护者指南](README.md)，测试书写和验证选择见[测试指南](testing.md)。

## TypeScript Style

- TypeScript strict mode；ESM import 使用 `.js` 后缀。
- 2 空格缩进，单引号，无分号省略。
- public function 和复杂边界使用明确类型。

## Functions and Modules

- 优先使用小函数和已有 helper，不为单次使用创建抽象。
- 跨模块公共数据使用现有共享类型，不创建结构相同的局部合同。
- 模块职责必须遵守架构边界。需要改变职责时，先更新架构说明，不在局部分支建立平行实现。

## Directory Scanning and OS Metadata Files

- 跨操作系统元数据文件规则由 `packages/plugin-core/schemas/os-metadata-files.json` 唯一定义（涵盖 macOS `.DS_Store`、`._*`、`Icon\r`，Windows `Thumbs.db`、`ehthumbs.db`、`ehthumbs_vista.db`、`desktop.ini`，Linux KDE `.directory`），通过轻量入口 `@lesliechan721/aw-plugin-core/fs-entries` 暴露。CLI 代码直接从该子路径导入，不经由重型主 barrel，以保持冷启动边界。
- 业务目录扫描、校验、摘要与拷贝统一使用 `readDirectoryEntries`、`readDirectoryNames` 与 `copyFilterExcludingOsMetadata`，不在业务模块手写 `.DS_Store` 等局部过滤。
- **逻辑 / 物理边界显式区分**：逻辑读取默认忽略跨 OS 元数据普通文件（`osMetadata: 'ignore'`）；涉及物理删除前安全复核、递归清理、锁目录、日志清理、Eval 物化消融后置校验（`verifyAblation`）与冻结快照遍历等物理边界必须显式传入 `{ osMetadata: 'include' }`（或保持物理遍历）。
- **安全不变量**：仅省略非符号链接的普通文件；任何同名的 symlink、目录或特殊节点（FIFO/socket/device）绝对不得省略，交由调用方既有安全校验拒绝或保留。
- **摘要与交付一致性**：所有在校验或摘要中忽略的 OS 元数据普通文件，在 `fs.copy`、快照暂存、Bundle 构建、Portable 导出、托管命令包复制与 Catalog Git 发布时同步过滤，确保逻辑摘要与交付物一致。

## Cross-OS Path Handling

- **路径包含判断与临时目录创建**：生产代码统一使用 `@lesliechan721/aw-plugin-core/fs-entries` 导出的 `isPathInside(root, candidate, { allowEqual, pathApi })` 和 `createOrdinaryTempDir(parentDir, prefix)`（`packages/agent-skill-eval` 经 `src/common.ts` 复导出）。`pnpm check:cross-os-paths` 的 `bare-mkdtemp` 规则拦截 `packages/*/src/**` 中共享实现以外的直接 `mkdtemp` 和 `mkdtempSync` 调用。独立运行的 `plugins/*/commands/**` 脚本须用 `path.toNamespacedPath(...)` 包裹创建参数，并用 `path.join(parent, path.basename(created))` 还原普通路径，门禁检查创建参数。该命令还拦截裸 `startsWith('..')`、缺 `path.isAbsolute()` 的跨盘漏判、无平台守卫的原始 `symlink` + `..` 路径构造与向 Git 传 `os.devNull` 或 Windows 空设备字面量（如 `'NUL'`）。
- **机械检查无法替代的 7 类 OS 差异红线**：
  1. **`symlink` + `..` 解析顺序**：Win32（`CreateFileW` / `GetFullPathNameW`）在进入 NTFS 重解析点前先词法折叠 `<symlink>\..`，而 POSIX 内核先展开 `<symlink>` 再解析 `..`；涉及原始未折叠 `..` 与符号链接交互的逻辑及测试断言必须按 `process.platform === 'win32'` 分别核对宿主 OS 语义。
  2. **盘符、跨盘与大小写**：Windows 跨盘 `path.relative('C:\\a', 'D:\\b')` 返回绝对路径而非 `..`；盘符相对（`C:foo`）与根相对（`\foo`）不视为有效绝对根；环境变量名在 Windows 大小写无关（参考 `packages/cli/src/utils/state-paths.ts`）。
  3. **Windows 长路径（`MAX_PATH` / `\\?\`）**：Git 长路径操作显式配置 `core.longpaths=true`。
  4. **macOS `/var` 别名**：临时 HOME、目录根与归属比较前先 `realpath`，避免 `/var` 与 `/private/var` 别名错配。
  5. **Git 空设备与换行**：Git for Windows 自行映射 `'/dev/null'`，因此 `GIT_CONFIG_GLOBAL`、`GIT_CONFIG_SYSTEM` 和 `core.hooksPath` 需要空设备时只用 `'/dev/null'`。禁止直接或通过局部变量传入 `os.devNull`、`'NUL'`（不分大小写）或 `\\.\nul` 等设备路径。通过 `GIT_CONFIG_KEY_<n>` 和 `GIT_CONFIG_VALUE_<n>` 设置 `core.hooksPath` 时同样适用。跨平台检出字节依赖 `.gitattributes` 的 LF 约定。
  6. **Windows 信号与优雅退出断言**：Windows 上 `SIGTERM`/`SIGINT` 由 libuv 直接映射为 `TerminateProcess`，不触发 JS 信号处理器或 `finally`；断言优雅清理或退出码 `130`/`143` 的测试须守卫 `process.platform !== 'win32'`，并在 Windows 改测 IPC 断开或 `AbortSignal` 等可捕获取消路径。
  7. **Windows NTFS `DELETE_PENDING` 并发删锁瞬态错**：跨进程目录/所有权锁路径的 `lstat`/`readdir`/`unlink`/`rmdir`/`rename` 须在 Windows 容忍并发释放引起的瞬态 `EPERM`/`EACCES`/`EBUSY`（含删子项后 `rmdir` 瞬态 `ENOTEMPTY`，带退避重试与持久错上限，不放宽 POSIX 权限错）。
- **单 OS 开发时的纯路径双平台测试**：纯路径解析/校验 helper 优先支持可选 `pathApi = path` 注入，在单测中同时覆盖 `path.posix` 与 `path.win32` 输入，把路径格式错误留在本地单测阶段拦截。

## File Lock Protocol

- 涉及阻塞等待与自动 stale 回收的跨进程文件锁须遵循 `packages/cli/src/utils/process-lock.ts` 的预建暂存目录原子 `rename` 发布、非目录 `lstat` 预检与按代次 `owner-<token>.json` 精准释放/回收协议，禁止自造 `O_EXCL` 单文件锁或固定名 `.reap` 回收路径（不适用于 `scripts/build/build-cache.mjs` 与 `plugins/agent-subagent/commands/scripts/runtime/store.mjs` 等无自动 stale 回收的简单排他目录锁）。
- 唯一允许的零依赖独立分发副本为 `plugins/dev-workflow/shared/scripts/backlog.mjs`（因其须随插件单独运行于外部项目而不能运行时导入 CLI 源码；该副本省略了 `processStartIdentity` 进程启动身份校验，依赖 `owner-<uuid>.json` 与超时宽限期保护）。
- 改动任一侧的锁发布、释放或 stale 回收不变量时，须双向核对另一侧实现；涉及 `process-lock.ts` / `aw-home-mutation-lock.ts`（或影响共享协议不变量）时按 `.agents/skills/verify-formal-process-lock/SKILL.md` 复跑 TLC 形式化检查（涉及模型或 `Sync Commit` 同步维护时提示显式启动 `dev-formal-verify-author`）。
