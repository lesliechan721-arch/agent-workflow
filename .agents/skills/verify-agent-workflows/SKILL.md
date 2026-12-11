---
name: verify-agent-workflows
description: >-
  在 agent-workflows 仓库的真实运行表面（本地构建 CLI、宿主与独立命令插件隔离生命周期、generic 宿主托管命令与平台级运行快照、官方 agent-subagent 内建 ACP / generic 外部子代理与独立命令 Adapter v8 7 动词耐久运行面、官方 web-feedback 托管命令与回环批注运行面、POSIX TUI PTY、作者与打包交付链路，及按需真实宿主与 Chromium 资格）执行端到端验证并留证时使用，也是在本仓库运行 dev-verify 的项目验证入口。写单元测试改用 dev-tdd，代码审查改用 dev-review，性能基准改用 dev-benchmark，验证其它外部项目不使用。
compatibility: Node.js >=22、pnpm 10.33.0；TUI PTY 验证需要 POSIX 与 Python 3（macOS 额外使用 sandbox-exec 断网隔离）；`delivery` 中涉及 Vitest wrapper 与性能门禁（`<repo>/scripts/test/run-vitest.mjs`、`<repo>/scripts/perf/run-perf-gate.mjs` 经 `<repo>/scripts/perf/process-tree.mjs`）在 POSIX 上需要允许 `ps` 进程表查询权限；`subagent-v8` 的 Part A 零宿主覆盖本机 `generic` 7 动词运行面与离线降级，仅 Part B 依赖本机 PATH 存在任一受支持原生宿主 CLI（零凭据离线），无宿主 CLI 时如实报 `verified-unreachable`；`web-feedback` 可选真实 Chromium 浏览器烟测依赖本机 `agent-browser` 与 Chromium；原生宿主资格与真实在线后端联调按需依赖精确客户端、凭据或 Windows 主机。
metadata:
  short-description: 在 agent-workflows 真实运行表面执行隔离构建、CLI、命令插件、子代理 v8、web-feedback、TUI 与交付验证并留证
---

# Verify Agent Workflows

在 `agent-workflows` 仓库的真实编译产物与用户触达表面执行冷启动可复跑验证，保存原始证据并精确回收沙箱。

## 前置红灯陷阱

1. **禁止用裸 `aw` 验证本仓库**：`PATH` 中的 `aw` 往往指向本机全局旧版（如已安装的 beta），必须用仓库构建入口 `node packages/cli/dist/index.js`（或交由本技能脚本定位）。
2. **禁止在未隔离环境跑写命令**：未覆盖 `HOME`、`USERPROFILE`、`AW_HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GROK_HOME`、`COPILOT_HOME`、`PI_CODING_AGENT_DIR`、`OPENCODE_CONFIG_DIR`、`XDG_*`、`TMPDIR`/`TEMP`/`TMP` 且 `cwd` 位于仓库内时，会污染真实 `~/.aw`、宿主配置或仓库的 `.agent-workflows/plugin-intents.json`。macOS 上临时目录必须先经 `realpath` 解析（避免 `/var` → `/private/var` 符号链接导致 `plugin status` 报 `stateInventoryFailed`）。
3. **禁止跳过产物新鲜度或并发重建**：`pnpm build` 持有 `.release/cache/build.lock`，`dist` 与 `smoke` 套件必须串行执行；只有独立沙箱的纯 CLI/命令插件/TUI 验证可并行。`--version` 相同不证明 `dist` 未陈旧，必须核对 `.release/cache/build-stamp.json` 的输入/输出摘要。
4. **禁止拿代理指标充数**：裸 `--help`、仅零退出码、`*:harness`（fake 可执行文件）测试、Ink 静态快照或忽略 `deliveryUnsupported` 警告的 `plugin install` 都不是真实通过证据。
5. **区分真实 CLI PTY 与合成 fixture PTY**：默认代表闭环（`verify-aw.mjs tui-pty` / `all`）经 `scripts/tui-pty-verify.py` 驱动真实构建 CLI（`onboarding-nonrepo` 含无竞态非仓库范围切换 + `configured-browse`，零 fake controller）；仓库 `<repo>/scripts/test/tui-pty.py` 中 `--scenario entry-nonrepo`（`--tui-scenario repo-entry-nonrepo`）同为真实构建 CLI 入口（但存在步进竞态说明见 `references/feature-map.md#5-真实-cli-posix-tui-pty`），而 `--scenario all`（`--tui-scenario repo-fixtures`）基于 `<repo>/packages/cli/tests/fixtures/tui-pty-fixture.mjs` 覆盖 6 组真实终端布局/缩放/交互路径，只作补充、不替代真实 CLI 端到端验收。

## Launch

- **构建与启动**：短生命周期 CLI/TUI；未构建或源码已改动时执行 `pnpm build`（或在 `scripts/verify-aw.mjs` 传 `--build` / `--ensure-build`），直接以 `node <repo>/packages/cli/dist/index.js` 启动，不启动常驻后台服务（`web-feedback` 子命令仅在用例内短暂启停绑定 `127.0.0.1` 的临时回环接收器并在 `finally` 兜底停机）。
- **空数据初始化**：脚本每次在 `realpath(os.tmpdir())` 创建全新仓库外沙箱并写入 `.aw-verify-sandbox.json` 哨兵；`cli-lifecycle` 与 `command-plugin` 在沙箱内 `git init` 并通过真实 `dev catalog create` / `dev plugin create` / `source add` / `source sync` 从空 `AW_HOME` 初始化；`subagent-v8` 与 `web-feedback` 复制仓库正式构建的 `packages/cli/plugins-dist` 并在沙箱内完成隔离部署（零公网、零真实凭据、零付费模型调用、零浏览器依赖）。
- **就绪判据**：`doctor` 通过 10 项必需产物完整性、`build-stamp.json` 三摘要新鲜度、`self describe --json`（`schemaVersion: 2` 且具备 `aw.cli-output.v2` 与 `aw.plugin-recovery.v3`）及官方 `packages/cli/plugins-dist` schema 7 校验。
- **隔离边界**：每次 CLI/命令插件/子代理 v8/`web-feedback`/TUI 运行均使用独立沙箱与从零构造的环境字典（不继承宿主用户目录与平台配置变量；TUI 在 macOS 上额外通过 `sandbox-exec` 断网），可并行运行；`delivery` 及涉及 `pnpm build` 的门禁共享仓库构建锁与 `dist`，必须串行执行。

## Doctor

运行一条只读命令确认本地构建新鲜、CLI 身份与能力契约有效，且未误命中全局 `PATH` 中的 `aw`：

```bash
node scripts/verify-aw.mjs doctor --format text
```

源码已改动且需先补齐正式构建时加 `--ensure-build`（或 `--build`）；仅做非正式开发构建探查时可显式传 `--allow-stale-build`。

## Drive

- **驱动方式与句柄约束**：CLI 与命令插件直接驱动真实 `node <repo>/packages/cli/dist/index.js` 并解析 schema 2 严格 JSON 外壳与磁盘落盘结果；TUI 通过真实 POSIX PTY（`scripts/tui-pty-verify.py` / `<repo>/scripts/test/tui-pty.py`）基于可见中文文案、提示符与快捷键状态流驱动（禁用脆弱屏幕坐标与盲等睡眠）。
- **按能力定向路由**（日常改动优先选受影响能力的定向命令；`all` 仅用于冷启动冒烟、改动共享底座/公开契约或显式全量回归）：

| 改动触及的用户能力 | 定向实跑命令（相对本 Skill 根） | 场景文件 / 小节（相对本 Skill 根） | 成本与前提 |
| --- | --- | --- | --- |
| 构建身份、能力契约与官方 staging Catalog | `node scripts/verify-aw.mjs doctor --ensure-build` | `references/feature-map.md#1-构建与身份自检` | 快；Node >=22、pnpm 10.33.0 |
| 作者工具、离线开发指南、CI 脚手架、本地开发源与目录同步 | `node scripts/verify-aw.mjs cli-lifecycle` | `references/feature-map.md#2-作者工具与本地目录闭环` | 快；离线，独立沙箱 |
| 宿主生命周期、Agent-First Help（含 `dev review --config` 自描述）、`plugin guide`、8 平台偏好重置、`generic` 宿主托管命令（含平台级运行快照）、确认重试与 foreign 保护 | `node scripts/verify-aw.mjs cli-lifecycle` | `references/feature-map.md#3-隔离宿主生命周期偏好重置与所有权保护` | 快；离线 `generic` target |
| 无宿主独立命令插件（`kind: "command"`）与 `aw command` 运行面/TOCTOU 门禁 | `node scripts/verify-aw.mjs command-plugin` | `references/feature-map.md#4-无宿主独立命令插件与托管命令运行面` | 快；离线，空 `targets` 可跑 |
| 交互式 Ink TUI（首次引导、非仓库清单/范围切换、本地浏览与自然退出） | `node scripts/verify-aw.mjs tui-pty`（按需加 `--tui-scenario repo-entry-nonrepo` 或 `repo-fixtures`） | `references/feature-map.md#5-真实-cli-posix-tui-pty` | 中；POSIX + Python 3（Windows 阻塞退 3） |
| 仓库统一静态门禁（`static`）、构建/打包 tarball 闭包、外部作者闭环、官方 Catalog 能力矩阵、跨插件 `runtimeExports`/`cacheable`/依赖闭环与 `dev review prepare`、角色边界/Eval runtime-owner、插件脚本、Catalog 发布或性能门禁 | `node scripts/verify-aw.mjs delivery --gates <csv>` | `references/feature-map.md#6-构建与打包交付链路` 与 `references/extended-gates.md` | 中–重；必须串行执行（11 项门禁），POSIX 下 Vitest wrapper / `perf-gate` 需允许 `ps` 进程表查询权限 |
| 官方 `agent-subagent` 内建 ACP、本机 `generic` 外部子代理与 `skill.managed-commands` 离线降级、独立命令 Adapter v8 联动、CLI 参数错误自愈、自省 15s/30s 超时重探与 `config-suggestions` 预算门禁、默认通信与 7 动词耐久运行面 | `node scripts/verify-aw.mjs subagent-v8`（按需加 `--native-target <id>` / `--require-native-host`） | `references/feature-map.md#7-官方子代理内建-acp-与-adapter-v8-运行面` | 中；零网络/零凭据；Part A 零宿主覆盖 `generic` 7 动词与离线降级，仅 Part B 需本机存在任一受支持原生宿主 CLI（缺则记 `verified-unreachable`） |
| 官方 `web-feedback` 跨平台 `generic` 托管命令、离线单页/多候选打包、MV3 扩展导出、回环接收器（含 `--serve` 免配对预览与 `receiver wait` 异步等待）与只读批次落盘 | `node scripts/verify-aw.mjs web-feedback` | `references/feature-map.md#8-官方-web-feedback-generic-托管命令与批注运行面` | 快；零公网/零浏览器，仅本地 `127.0.0.1` 回环；真实 Chromium 烟测见 `references/extended-gates.md` |
| 真实宿主原生资格、Windows Job 资格、真实 Chromium `web-feedback` 烟测与实时外部后端联调 | 按条件核对前提后执行对应资格命令 | `references/extended-gates.md` | 环境门控；需精确宿主 binary、`agent-browser` + Chromium、真实凭据或真 Windows 主机 |
| 冷启动冒烟 / 改动共享底座或公开契约的全量回扫（Doctor + CLI + 命令插件 + 子代理 v8 + `web-feedback` + 真实 TUI PTY） | `node scripts/verify-aw.mjs all --format text` | `references/feature-map.md` 全部核心能力 | 中；本地构建 + POSIX PTY |

## Evidence

- **采集内容与目录**：所有步骤的原始 `stdout`/`stderr`、结构化 JSON 回执、磁盘文件快照（`files-after-*.json`）、TUI `.ansi`/`.txt`/`.stages.txt` 抓屏与汇总 `summary.json` 固定落盘到 `--evidence-dir`（默认 `<repo>/.tmp/verify-aw/<run-id>/`，位于待清理沙箱外且受 `.gitignore` 忽略）。
- **证明标准**：一律走真实编译入口；同时核对 CLI/TUI 可见结果与持久化磁盘副作用（`plugin-intents.json`、`SKILL.md`、`{{aw.command}}` 展开、owner marker、`foreign-keep` 逐字节完整、`resourceRoot` 增删与 `host` 卸载保留、`deployment-preferences.json` 重置、`.github/workflows/catalog.yml` 生成、`dev review inspect/prepare --config` 自描述与 `sourceBindingPath`/`unsafeOutput` 退出码 `2`、跨插件导入文件非符号链接 SHA-256、跨插件依赖闭环与独立根共享依赖字节保留及 `inspectBuildCache` 缓存失效判定、`web-feedback` 离线 HTML/MV3 扩展 `.wf-extension-meta.json`、`--serve` 源文件纯净（零 `data-wf-auto-pair` / token 落盘）、提交专用 token 越权停机 `401`、`receiver wait` 异步批次/停机唤醒、`session.json` 停机清双 token（`token` 与 `launchToken`）、`batches/batch-NNN.json|md`（零 base64、`verdictSemantics: "feedback-only"`、无 `verdict.md`）与 `attachments/` 留存，以及 `~/.aw-subagent` 下的 `binding.json`/`answer.md`/`draft.md`/`final.json`/`recovery.json`/`recovered.md`/`events/`、镜像导出 `0600` 权限、CLI 参数错误单行 `Usage` 与近邻/词元自愈提示、自省尝试计数/进程回收与双 `.rules`/允许清单切分）；阻断与负向路径须实测确认零未授权落盘且子进程未启动。

## Cleanup

- **精确回收**：仅校验本次沙箱内 `.aw-verify-sandbox.json` 的 `kind` 与 `runId` 匹配后删除该临时目录；`web-feedback` 在 `finally` 优先通过 `receiver stop` 回收本次自建回环接收器；TUI PTY 子进程按独立会话进程组 `os.killpg` 回收，**绝不按进程名强杀或触碰用户主目录**。排障需保留现场时传 `--keep-sandbox`。
- **清理后核验**：清理完成后重新读取 `<evidence-dir>/summary.json`，确认 `runId` 一致、证据目录可读且 `evidencePersistedAfterCleanup: true`。

## Helpers

- `scripts/verify-aw.mjs`：主验证执行器（可执行 Node ESM 脚本）。
  - 常用调用：`node scripts/verify-aw.mjs <doctor|cli-lifecycle|command-plugin|subagent-v8|web-feedback|tui-pty|delivery|all> [--ensure-build|--build] [--format json|text] [--native-target <platform>] [--require-native-host] [--tui-scenario all|onboarding-nonrepo|configured-browse|repo-entry-nonrepo|repo-fixtures] [--gates <csv>] [--cli-entry <path>] [--evidence-dir <dir>] [--keep-sandbox]`。
  - 帮助入口：`node scripts/verify-aw.mjs --help`。
  - 退出码契约：`0` 通过、`1` 断言/产品失败、`2` 参数错误、`3` 环境前提阻塞（缺失/陈旧构建、非 POSIX PTY、缺工具、显式 `--native-target`/`--require-native-host` 宿主缺失等）。
- `scripts/tui-pty-verify.py`：真实构建 Ink TUI 的独立 POSIX PTY 驱动脚本（可执行 Python 3 脚本，默认由 `verify-aw.mjs tui-pty` 调用，也可单独排障）。
  - 常用调用：`python3 scripts/tui-pty-verify.py --cli-entry <repo>/packages/cli/dist/index.js --repo-root <repo> [--scenario all|onboarding-nonrepo|configured-browse] [--timeout 20] [--evidence-dir <dir>] [--keep-sandbox]`。
  - 帮助入口：`python3 scripts/tui-pty-verify.py --help`。
  - 退出码契约：`0` 通过、`1` TUI 渲染/交互/NO_COLOR/自然退出断言失败、`2` 参数错误、`3` 非 POSIX 或缺 `node`/CLI 入口环境阻塞。

## 失败归因与收尾标准

1. **禁止降级预期换绿灯**：失败时保留首次现场日志与 `summary.json`，明确归因为**产品缺陷**、**驱动/脚本错误**、**环境前提阻塞（退出码 3）**、**文档/场景漂移**或**原因未定**。确认属产品缺陷时直接报产品失败，绝不削弱断言。
2. **明确未覆盖范围**：单次实跑只证明实际执行过的表面与当前 OS/架构；未跑真实第三方客户端或未在 Windows 实跑时，必须原样标为 `verified-unreachable` / 未覆盖，不得用 `*:harness` 或 macOS 结果外推。
3. **交付结论必填项**：验证对象（`git HEAD` + 脏文件数 + 构建 `generationId`/`awVersion`）、实际执行命令与退出码、逐能力判定（`通过 / 失败 / verified-unreachable / 阻塞`）、原始证据路径及清理后留证确认（`evidencePersistedAfterCleanup`）。
