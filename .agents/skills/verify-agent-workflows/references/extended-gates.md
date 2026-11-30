# 扩展交付门禁、浏览器 Review 与真实宿主资格

当改动触及构建/打包交付、插件脚本、Catalog 发布、`decision-kit` 浏览器 Review、第三方宿主原生集成或 Windows Job 时读取。所有重型门禁必须**串行执行**（共享仓库构建锁与 `dist` 产物）。

## 1. 交付与发布 Smoke 门禁（`verify-aw.mjs delivery`）

通过 `node scripts/verify-aw.mjs delivery --gates <csv>` 串行执行并统一留证到 `.tmp/verify-aw/<run-id>/delivery/`：

| Gate 名称 | 底层命令 | 覆盖的真实表面 | 适用改动域 |
| --- | --- | --- | --- |
| `dist` | `pnpm run test:dist` | 正式构建一次 + Eval/Core/CLI dist 契约 + build smoke（含 `--strict-requirements`） | 任意 `packages/*`、构建脚本、公开 schema/导出 |
| `runtime-owner` | `pnpm run eval:runtime-owner:verify` | Eval runtime-owner Skill 允许文件、命令形态与反符号链接边界 | `plugins/aw-skill-eval-runner`、Eval CLI 入口 |
| `pack` | `pnpm run test:smoke:pack:cli` | CLI tarball 内容与隔离依赖闭包（真实 bin + ESM import） | `package.json` 依赖/exports、CLI 打包与入口 |
| `authoring` | `pnpm run test:smoke:authoring:external` | 外部全新 Workspace v1 创建→插件构建→Catalog 构建→安装完整闭环（脱离 monorepo 依赖解析） | 作者工具、Catalog/Plugin manifest、安装器 |
| `plugin-scripts` | `pnpm run test:smoke:plugin-scripts` | 真实插件脚本 staging、隔离 store 依赖闭包与 bundle 布局 | 插件脚本、`buildImports`、bundler |
| `publish-catalog` | `pnpm run test:smoke:publish:catalog` | 本地裸 Git 远端 Catalog staging、publish、fetch 与 Git provider 消费（不连公网） | Catalog publisher、source fetch/sync |
| `perf-gate` | `pnpm run test:perf:gate` | 进程生命周期清理 + 确定性计数/性能预算门禁（串行 1 worker） | 并发/锁/TUI Review 性能、进程树清理 |
| `browser-review` | `pnpm run test:smoke:decision-kit-browser` | 见下方第 2 节 | `decision-kit` 原型 Review 浏览器交互 |

单插件确定性测试直接运行 `pnpm plugin:test <plugin>`（已完成正式构建时可用 `pnpm plugin:test:built <plugin>`）。

## 2. 条件分支：浏览器 Review（Playwright Chromium）

- **何时运行**：改动 `decision-kit`、`decision-prototype` Review 服务、前端预览/标注/提交协议或公开 Review 契约。
- **前置检查**：首次运行需先安装与当前 Playwright 版本匹配的浏览器：
  ```sh
  pnpm --filter @lesliechan721/aw exec playwright install chromium
  ```
- **执行与留证**：
  ```sh
  node scripts/verify-aw.mjs delivery --gates browser-review
  ```
- **缺失前提处理**：若无 Chromium 或环境禁启无头浏览器，保持 `阻塞/未覆盖`，严禁改用接口单测替代浏览器交互验收。

## 3. 条件分支：真实宿主原生资格与 Windows Job

以下套件**绝不由默认构建/单测隐式触发**，且存在严格的**反伪证边界**：

> **硬规则**：`pnpm test:qualification:*:harness` 使用 fake executable，**只验证 runner 自身逻辑，不提供任何真实客户端或 Windows 兼容性证据**。缺少对应精确宿主二进制或 OS 时，必须直接报告“环境阻塞/未覆盖”。

| 资格目标 | 真实资格命令 | 硬环境前提 | 隔离与边界 |
| --- | --- | --- | --- |
| Codex shared native 与 project activation | `pnpm qualification:codex-project-native` | `PATH` 中具备精确 `codex-cli 0.151.0` | 离线本地、隔离临时 home 与 marketplace；macOS 结果不代表 Windows |
| Codex native 安装性能（5 次中位数 `<15000ms`） | `CODEX_QUALIFICATION_VERSION=0.151.0\|0.153.0 CODEX_QUALIFICATION_CLI=<path> pnpm qualification:codex-native-performance` | 本机已安装对应精确版本 binary（不自动下载） | 每次 sample 独立临时 home/项目；缺 binary 时报未运行 |
| 多平台无认证 Native 托管资格 | `pnpm qualification:native-platforms` | 本机具备对应精确客户端 binary（详见 `<repo>/docs/maintainers/ci.md`） | 分别记录宿主发现、scope 隔离与生命周期，历史版本不外推当前版本 |
| Windows Job 17 项生产资格 | `pnpm native:windows-job:prepare && pnpm native:windows-job:reproduce && pnpm qualification:windows-job` | **真实 Windows x64/arm64 主机** + 固定 Go 工具链 | 交叉编译、macOS/Linux 运行或 fake harness 均不能关闭 Windows 资格缺口 |
| 真实客户端端到端安装耗时复测 | `node <repo>/scripts/qualification/plugin-install-latency.mjs --build-root <repo> --catalog <本地快照目录> --target <平台> --plugin <插件名>` | 已构建仓库 + 固定本地快照 + 真实目标客户端 | 涉及多构建对照统计时同步按 `dev-benchmark` 方法核验 |

详细测试层级、CI 矩阵与发布自动化核验规则继续以仓库权威文档 `<repo>/docs/maintainers/testing.md`、`<repo>/docs/maintainers/ci.md` 与 `<repo>/docs/maintainers/release.md` 为准。
