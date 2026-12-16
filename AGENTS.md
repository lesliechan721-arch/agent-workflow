# AGENTS.md

本仓库包含两部分：`aw` CLI 本地插件管理工具（`packages/*`、`native-tools/`）与独立 Agent 插件（`plugins/*`）。

## 项目基础

- 工具链版本以 `package.json` 的 `packageManager` 和 `engines` 为准。
- `pnpm build` 包含 TypeScript 类型检查，并生成 CLI、Catalog staging 和 runtime bundle；没有独立 `typecheck` 命令。

## 仓库开发原则

- **本仓开发期直奔终态**：`aw` 与内置插件自身的方案与重构直接面向正确终态，必要时推翻既有架构并同波迁净消费者，不保留旧配置或旧实现的兼容壳与双轨过渡（仅在任务明确要求兼容或触及已发布恢复契约时例外）。
- **先补通用 Core，不逼插件别扭适配**：不把“不动 Core/CLI”当默认前提；若现有 Config/Schema/CLI 能力导致插件设计别扭，直接演进通用 Core 能力，并按 `docs/maintainers/README.md#同步规则与所有权约束` 先交付 CLI 再分发插件。
- **插件与 `aw` 工具定位解耦**：`plugins/*` 面向各自声明的场景与任意类型/规模的外部目标项目（可含团队协作、高并发、CI 或历史仓），其功能范围与目标项目治理方式由该插件自身目标决定。

## AW 工具本体底线（仅限 `packages/*`、`native-tools/`）

- **恢复与安全底线**：`aw` 本地管理与发布失败必须保留恢复渠道；不得删除 foreign/shared 内容，弱状态损坏不得永久阻断清理。
- **设计约束与复杂度门禁**：改动或评审 `aw` 工具本体（尤其是并发、锁、持久/协调机制、配置/状态写入、恢复或跨系统一致性）前，先读 `docs/maintainers/README.md#aw-工具设计约束`。

## 文档维护

行为变化时更新唯一当前定义，同批更新实际消费者。维护文档或 Agent 阅读指针前，读 `docs/maintainers/README.md#文档维护`。

## 按任务读取

| 任务 | 必读路径 |
| --- | --- |
| 安装、同步、重建、移除、cleanup、共享归属 | `docs/maintainers/architecture/lifecycle.md` |
| CLI 命令、JSON 输出、退出码或非交互边界 | `docs/reference/cli.md` |
| 本地 Web 控制台（`aw ui`）、用户术语表或插件多语言文案 | `docs/maintainers/architecture/web-ui.md` |
| 配置行为、状态证据或判定 | `docs/maintainers/architecture/config-and-status.md` |
| Catalog 来源、Active、缓存或 Store | `docs/maintainers/architecture/catalog-sources.md` |
| 外部 Catalog 格式或消费语义 | `docs/reference/catalog.md` |
| 作者声明、校验或版本语义 | `docs/reference/manifest-and-config.md` |
| manifest、资源或 renderer | `docs/reference/manifest-and-config.md`、`docs/reference/plugin-runtime.md` |
| 托管命令或命令执行 | `docs/reference/managed-commands.md` |
| 原生工具或原生制品 | `docs/reference/native-tools.md` |
| 平台边界、Native/Portable 投影或 Windows helper | `docs/maintainers/architecture/platforms.md` |
| Review/Eval 准备、取证、执行或来源绑定 | `docs/maintainers/architecture/review-eval.md`、`docs/reference/review-and-eval.md` |
| 代码或跨 OS 路径改动 | `docs/maintainers/coding-conventions.md` |
| 测试改动、测试层级或验证命令选择（含修改 `plugins/*` / `.agents` Skill 后的校验与 `aw dev …` / `check-skill` 入口） | `docs/maintainers/testing.md`，先通过 Test Value Gate |
| CI 工作流 | `docs/maintainers/ci.md` |
| 本地安装、打包、发布或发布恢复 | `docs/maintainers/release.md` |
| 具体插件维护、runner 用法或插件协议 | 该插件 README、相关 SKILL 及其条件引用；本仓校验与物化入口见 `docs/maintainers/testing.md#插件测试与-native-mode`；公共合同按对应 Reference 主题读取 |
| 插件或 Skill 的用户说明 | `docs/authoring/readme-standard.md` |
| 插件基础架构、manifest/schema、adapter、scope、分发/安装或作者工具 | `docs/maintainers/README.md#同步规则与所有权约束` |
