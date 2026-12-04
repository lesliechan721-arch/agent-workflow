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
- **逻辑 / 物理边界显式区分**：逻辑读取默认忽略跨 OS 元数据普通文件（`osMetadata: 'ignore'`）；涉及物理删除前安全复核、递归清理、锁目录、日志清理与 EvalAudit 工作区物化校验等物理边界必须显式传入 `{ osMetadata: 'include' }`（或保持物理遍历）。
- **安全不变量**：仅省略非符号链接的普通文件；任何同名的 symlink、目录或特殊节点（FIFO/socket/device）绝对不得省略，交由调用方既有安全校验拒绝或保留。
- **摘要与交付一致性**：所有在校验或摘要中忽略的 OS 元数据普通文件，在 `fs.copy`、快照暂存、Bundle 构建、Portable 导出、托管命令包复制与 Catalog Git 发布时同步过滤，确保逻辑摘要与交付物一致。
