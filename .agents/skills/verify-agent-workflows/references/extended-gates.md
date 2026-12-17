# 扩展交付门禁与真实宿主资格

当改动触及构建/打包交付、插件脚本、Catalog 发布、性能预算、第三方宿主原生集成、真实 Chromium 浏览器烟测或 Windows Job 时读取。所有重型门禁必须**串行执行**（共享仓库构建锁与 `dist` 产物）；POSIX 下调用 `<repo>/scripts/test/run-vitest.mjs` 或 `<repo>/scripts/perf/run-perf-gate.mjs` 的门禁经 `<repo>/scripts/perf/process-tree.mjs` 依赖 `ps` 进程表查询权限，受限沙箱拒绝 `ps` 时须先解除该限制再跑。

## 1. 交付与发布 Smoke 门禁（`verify-aw.mjs delivery`）

通过 `node scripts/verify-aw.mjs delivery --gates <csv>` 串行执行并统一留证到 `.tmp/verify-aw/<run-id>/delivery/`：

| Gate 名称 | 底层命令 | 覆盖的真实表面 | 适用改动域 |
| --- | --- | --- | --- |
| `static` | `pnpm run check:static` | 统一免构建仓库静态门禁（聚合 `check:plugin-esm`、`check:plugin-skill-deps`、`check:cross-os-paths`、`check:orphan-src`、`check:repo-skills`、`check:secret-literals`，同步 Linux unit CI） | 任意 `packages/*/src`、`plugins/*` Skill/脚本/ESM 导出、`.agents/skills/*`、跨 OS 路径或插件依赖 |
| `dist` | `pnpm run test:dist` | 正式构建一次 + Eval/Core/CLI dist 契约 + build smoke（含 `--strict-requirements`）+ `browser-use` Eval 契约 | 任意 `packages/*`、构建脚本、公开 schema/导出或 `plugins/browser-use` Eval 契约 |
| `runtime-owner` | `pnpm run eval:runtime-owner:verify` | `aw-skill-eval-runner` 物化 Skill 闭包、`@lesliechan721/agent-skill-eval` 最低版本、反符号链接边界与 `aw dev eval materialize` / `aw-skill-eval`（7 子命令）公开文档/契约校核（静态与产物契约门禁，不替代真实模型 Eval） | `plugins/aw-skill-eval-runner`、`packages/agent-skill-eval`、`packages/cli/src/commands/skill-eval.ts` |
| `role-boundary` | `pnpm run eval:role-boundary:verify` | `spawn-subagent` 角色边界公共契约与发布闭包校验（同步 Linux Node 24 integration CI） | `plugins/agent-subagent`、`plugins/agent-advisor`、`plugins/agent-explore`、子代理角色边界与 Eval 契约 |
| `shipped-catalog` | `node scripts/qualification/shipped-catalog-user.mjs` | 官方 `packages/cli/plugins-dist` 8 平台能力矩阵、动态渲染与 `agent-subagent` v8 投影（离线确定性；加 `--static-only` 仅做静态结构校核） | 官方插件、manifest/schema、adapter 投影、Catalog staging |
| `cross-plugin-runtime` | `verify-aw.mjs` 内建隔离门禁（`X01`–`X04`） | 跨插件 `runtimeExports` + `skillRuntimeFiles[].import` + `cacheable: true` 与依赖闭环四段实测：脱离 `dev-workflow` 单装 `agent-skill-toolkit` 核验普通文件 SHA-256（含 `reflect-agent-skill/references/feedback-backlog.md` 与 `reflect-agent-skill/scripts/backlog.mjs` `locate`/`add --dry-run` 零落盘实跑）与删除/重装、孤立副本实跑 `inspectBuildCache` 核验仅改 provider 字节使 `inputDigest` 失效、缺失源导出拒绝 `dev catalog build` 与 `dev review prepare`（零产出）→ 修复重试（同步校验 `data.sourceBindingPath`/`data.skills[]` 字段与已存在 `--out` 退 `2` `unsafeOutput`）→ 源字节更新再物化，以及安装 `dev-workflow` 自动拉齐 `agent-skill-toolkit` → `agent-content-toolkit` 依赖闭环、孤儿清理与将 `agent-skill-toolkit` 独立声明为根后移除 `dev-workflow` 仍逐字节保留 `agent-skill-toolkit`（含跨插件导入协议与 `backlog.mjs`）与共享 `agent-content-toolkit` | 跨插件 `runtimeExports` / `skillRuntimeFiles[].import`、`cacheable: true` 构建缓存、Catalog 物化、`dev review prepare` 与跨插件依赖/共享根生命周期 |
| `pack` | `pnpm run test:smoke:pack:cli` | 非 Windows 校验 3 包 tarball（`aw`、`agent-skill-eval`、`aw-plugin-core`）内容、零 `aw`→`agent-skill-eval` 运行时依赖与隔离依赖视图下的 `aw`/`aw-skill-eval` bin 及 ESM import 闭包；Windows 额外构造对应架构的 `aw-windows-job-win32-<arch>` 平台 helper tarball | `package.json` 依赖/exports、CLI 与 Eval 打包入口 |
| `authoring` | `pnpm run test:smoke:authoring:external` | 外部全新 Workspace v1 创建→插件构建→Catalog 构建→安装完整闭环（脱离 monorepo 依赖解析） | 作者工具、Catalog/Plugin manifest、安装器 |
| `plugin-scripts` | `pnpm run test:smoke:plugin-scripts` | 真实插件脚本 staging、隔离 store 依赖闭包与 bundle 布局 | 插件脚本、`buildImports`、bundler |
| `publish-catalog` | `pnpm run test:smoke:publish:catalog` | 本地裸 Git 远端 Catalog staging、publish（含 CI-First `publish ci` / `plan` / `apply`）、fetch 与 Git provider 消费（不连公网） | Catalog publisher、CI-First 发布工作流、source fetch/sync |
| `perf-gate` | `pnpm run test:perf:gate` | 进程生命周期清理（POSIX 需允许 `ps` 进程表查询）+ 13 项确定性工作量/跨作用域/冷启动模块边界预算（`<repo>/scripts/perf/run-perf-gate.mjs` `EXPECTED_PERF_SUMMARY_NAMES`）+ fast unit 2-worker 墙钟基线（性能段串行 1 worker） | 并发/锁/跨作用域状态、启动加载边界、进程树清理 |

- 单插件确定性测试直接运行 `pnpm plugin:test <plugin> | --all`（在编译前先行校验缺参/非法参数；已完成正式构建时可用 `pnpm plugin:test:built <plugin> | --all`，支持 `--progress <verbose|summary>` 摘要降噪；当前含 `scripts.tests.node` 的插件包括 `agent-content-toolkit`、`agent-skill-toolkit`、`agent-subagent`、`aw-development-toolkit`、`aw-help`、`aw-skill-eval-runner`、`decision-kit`、`dev-workflow`、`git-toolkit`、`human-content`、`web-feedback`）。
- 其他按需仓库检查与发布 smoke 入口：`pnpm aw`（本仓本地构建 CLI 别名，纯 JSON 输出用 `pnpm -s aw`）、`pnpm test:cli`（CLI 受管 Vitest 定向入口，保留隔离 `TMPDIR` 与进程树清理）、`pnpm run check:static`、`pnpm run test:types`、`pnpm run plugins:install`、`pnpm run test:workers`（含 `<repo>/scripts/test/root-test-coverage.test.mjs`、`<repo>/scripts/check-cross-os-paths.test.mjs`、`<repo>/scripts/check-secret-literals.test.mjs`、`<repo>/scripts/check-repo-skills.test.mjs` 等 13 项根脚本与 `<repo>/plugins/browser-use/scripts/fixture.test.mjs` 测试）、`pnpm --filter @lesliechan721/aw-plugin-core run generate:check`、`pnpm --filter @lesliechan721/agent-skill-eval test` / `test:dist`、`pnpm run native:windows-job:test`、`pnpm run test:smoke:publish:release`、`pnpm run test:smoke:bootstrap:catalog`、`pnpm run test:smoke:fetch`、`pnpm run test:release:automation`，以及 `pnpm run qualification:project-skills-provider` / `pnpm run qualification:project-consumers`；官方插件完整交付验证矩阵见 `<repo>/docs/maintainers/testing.md`。
- 需要对比两份正式构建的离线 A/B 性能退坡时，使用 `pnpm perf:compare --base <A> --candidate <B>`（14 项对比工作量见 `<repo>/scripts/perf/compare-worker.mjs`）并按 `dev-benchmark` 方法审查结论（不纳入常规 `delivery` 功能门禁）。

## 2. 条件分支：真实宿主原生资格、Windows Job 与实时外部后端联调

以下套件**绝不由默认构建/单测隐式触发**，且存在严格的**反伪证边界**：

> **硬规则**：`pnpm test:qualification:*:harness` 使用 fake executable，**只验证 runner 自身逻辑，不提供任何真实客户端或 Windows 兼容性证据**；离线 `verify-aw.mjs subagent-v8` 使用本地 ACP/v8 协议探针验证 `agent-subagent`（内建 `acp` 与独立命令夹具 `plugin`）真实运行代码，**不替代真实在线 LLM 后端的远端 `thread/read` 与网络行为**。缺少对应精确宿主二进制、真实凭据或 OS 时，必须直接报告 `verified-unreachable`（环境阻塞/未覆盖）。

| 资格目标 | 真实资格命令 | 硬环境前提 | 隔离与边界 |
| --- | --- | --- | --- |
| Codex shared native 与 project activation | `pnpm qualification:codex-project-native` | `PATH` 中具备精确 `codex-cli 0.151.0` | 离线本地、隔离临时 home 与 marketplace；macOS 结果不代表 Windows |
| Codex native 安装性能（5 次中位数 `<15000ms`） | `CODEX_QUALIFICATION_VERSION=0.151.0\|0.153.0 CODEX_QUALIFICATION_CLI=<path> pnpm qualification:codex-native-performance` | 本机已安装对应精确版本 binary（不自动下载） | 每次 sample 独立临时 home/项目；缺 binary 时报未运行 |
| 多平台无认证 Native 托管资格（6 个 CLI 客户端） | `pnpm qualification:native-platforms` | 本机具备 `<repo>/scripts/qualification/native-platform-runtime.mjs` 固定的 6 个精确 CLI binary（`codex`, `pi`, `claude`, `copilot`, `grok`, `opencode`，不含已移除的 Cursor） | 分别记录宿主发现、scope 隔离与生命周期，历史版本不外推当前版本 |
| Antigravity 原生托管资格（第 7 个原生平台） | `node scripts/qualification/native-platform-antigravity-user.mjs`（项目级见同目录 `native-platform-antigravity-project.mjs`） | 本机具备对应 `agy` CLI / Antigravity 环境（固定基线详见 `<repo>/docs/maintainers/ci.md`） | 独立于 6-CLI 套件，不可仅凭 6-CLI 套件结果推断 Antigravity 兼容 |
| Windows Job 17+2 项生产资格（17 项 `WINDOWS_JOB_REQUIRED_CHECKS` 含 8 项 Eval Job + 9 项 Plugin Job，外加 `go-native-tests` 与 `plugin-files-acl-cross-volume` 共 19 项 candidate 证据） | `pnpm native:windows-job:prepare && pnpm native:windows-job:reproduce && pnpm qualification:windows-job` | **真实 Windows x64/arm64 主机** + 固定 Go 工具链 | 交叉编译、macOS/Linux 运行或 fake harness 均不能关闭 Windows 资格缺口 |
| 真实外部子代理在线联调（Codex `app-server` 精确 `turnId` 回拉与 `codexServiceTier` / Claude / Pi `pi --mode rpc` / Antigravity / 远程 ACP） | 需显式使用隔离 `HOME`/`AW_HOME`/`CODEX_HOME`/`PI_CODING_AGENT_DIR`（Codex 仅复制最小 `auth.json` + 脱敏 `config.toml` 且写入 `[projects.<workspace>] trust_level = "trusted"`）实跑 `aw command run staged/agent-subagent/<target> -- run/read --recover/run --resume` | 本机已登录对应真实后端 CLI + 网络可达 + 接受真实模型调用费用；其中 `agy acp` 缺少独立配置目录环境变量，隔离 `HOME` 下 `session/new` 必遇 `-32000 Authentication required`（`oauth-personal` 凭据绑定宿主 `$HOME`/macOS Keychain），须提供独立 `GEMINI_API_KEY` 或显式非隔离资格前提 | 不纳入默认离线 `verify-aw.mjs`；未实跑或隔离认证阻塞的后端（如 Claude/Pi/Antigravity/远程 ACP）必须原样标为 `verified-unreachable`；隔离 `CODEX_HOME` 结束后 `thread-writer-locks` 偶发延迟落盘导致 `rmSync` 报 `ENOTEMPTY`，清理时应加短重试 |
| 真实客户端端到端安装耗时复测 | `node <repo>/scripts/qualification/plugin-install-latency.mjs --build-root <repo> --catalog <本地快照目录> --target <平台> --plugin <插件名>` | 已构建仓库 + 固定本地快照 + 真实目标客户端 | 涉及多构建对照统计时同步按 `dev-benchmark` 方法核验 |
| `web-feedback` 真实 Headless Chromium 端到端烟测（14 场景：严格 CSP/Trusted Types、快捷键/IME、file:// 多候选对比与 PNA、390×844 窄屏、脏页免刷新注入、10 MiB 精确边界、多轮幂等键轮换、在途编辑保护、防伪造、零泄漏清理，以及场景 7 覆盖 `--serve` 自动免配对预览、`receiver wait` 异步唤醒与 `r2` 修订隔离） | `node <repo>/plugins/web-feedback/scripts/browser-smoke.mjs` | 本机已安装 `agent-browser` 与可用 Chromium（未纳入 `plugin.json` 的 `scripts.tests.node`） | 每次使用独立临时输出目录与命名浏览器会话，结束核验 0 泄漏会话与 0 泄漏接收器；缺 `agent-browser`/Chromium 时标 `verified-unreachable` |

详细测试层级、CI 矩阵与发布自动化核验规则继续以仓库权威文档 `<repo>/docs/maintainers/testing.md`、`<repo>/docs/maintainers/ci.md` 与 `<repo>/docs/maintainers/release.md` 为准。
