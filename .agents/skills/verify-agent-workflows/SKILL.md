---
name: verify-agent-workflows
description: >-
  在 agent-workflows 仓库的真实运行表面（本地构建 CLI、隔离生命周期、POSIX TUI PTY、作者与打包交付链路，及按需浏览器 Review/真实宿主资格）执行端到端验证并留证时使用，也是在本仓库运行 dev-verify 的项目验证入口。写单元测试改用 dev-tdd，代码审查改用 dev-review，性能基准改用 dev-benchmark，验证其它外部项目不使用。
compatibility: Node.js >=22、pnpm 10.33.0；TUI PTY 验证需要 POSIX 与 Python 3（macOS 额外使用 sandbox-exec 断网隔离）；浏览器与原生宿主资格按需依赖 Chromium 或对应精确客户端/Windows 主机。
metadata:
  short-description: 在 agent-workflows 真实运行表面执行隔离构建、CLI、TUI 与交付验证并留证
---

# Verify Agent Workflows

在 `agent-workflows` 仓库的真实编译产物与用户触达表面执行冷启动可复跑验证，保存原始证据并精确回收沙箱。

## 前置红灯陷阱（先避坑再跑）

1. **禁止用裸 `aw` 验证本仓库**：`PATH` 中的 `aw` 往往指向本机全局旧版（如已安装的 beta），必须用仓库构建入口 `node packages/cli/dist/index.js`（或交由本技能脚本定位）。
2. **禁止在未隔离环境跑写命令**：未覆盖 `HOME`、`AW_HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`XDG_*` 且 `cwd` 位于仓库内时，会直接污染真实 `~/.aw`、宿主配置或仓库的 `.agent-workflows/plugin-intents.json`。macOS 上临时目录必须先经 `realpath` 解析（避免 `/var` → `/private/var` 符号链接导致 `plugin status` 报 `stateInventoryFailed`）。
3. **禁止跳过产物新鲜度或并发重建**：`pnpm build` 持有 `.release/cache/build.lock`，`dist` 与 `smoke` 套件必须串行执行；只有独立沙箱的纯 CLI/TUI 验证可并行。`--version` 相同不证明 `dist` 未陈旧，必须核对 `.release/cache/build-stamp.json` 的输入/输出摘要。
4. **禁止拿代理指标充数**：`--help`、仅零退出码、`*:harness`（fake 可执行文件）测试、Ink 静态快照或忽略 `deliveryUnsupported` 警告的 `plugin install` 都不是真实通过证据。
5. **区分真实 CLI PTY 与合成 fixture PTY**：默认代表闭环（`verify-aw.mjs tui-pty` / `all`）经 `scripts/tui-pty-verify.py` 驱动真实构建 CLI（`onboarding-nonrepo` + `configured-browse`，零 fake controller）；仓库 `<repo>/scripts/test/tui-pty.py` 已同步当前 TUI，其中 `--scenario entry-nonrepo`（`--tui-scenario repo-entry-nonrepo`）同为真实构建 CLI 入口，而 `--scenario all`（`--tui-scenario repo-fixtures`）基于 `tui-pty-fixture.mjs` 覆盖 6 组真实终端布局/缩放/交互路径，只作补充、不替代真实 CLI 端到端验收。

## 五段闭环入口

统一通过随包确定性脚本 `scripts/verify-aw.mjs`（路径相对本 Skill 根目录，执行时按 Skill 根解析；参数细节用 `--help` 查看；退出码：`0` 通过、`1` 断言/产品失败、`2` 参数错误、`3` 环境前提阻塞；脚本自动向上定位仓库根，也可传 `--repo-root <dir>`）：

| 闭环阶段 | 执行动作与硬判据 |
| --- | --- |
| **Launch** | 未构建或源码已改动时先执行 `pnpm build`（或在脚本加 `--build` / `--ensure-build`）；每次验证在 `realpath(tmpdir)` 创建带 `.aw-verify-sandbox.json` 哨兵的隔离沙箱（位于仓库外且隔离全部 `HOME`/`AW_HOME`/`CODEX_HOME`/`CLAUDE_CONFIG_DIR`/`XDG_*`/`GIT_CONFIG_GLOBAL`/`NPM_CONFIG_USERCONFIG`）。 |
| **Doctor** | 运行 `node scripts/verify-aw.mjs doctor`：核对 9 项必需构建产物、`build-stamp.json` 输入/输出摘要新鲜度、`self describe --json`（`schemaVersion: 2` 且含 `aw.cli-output.v2`）、官方 `packages/cli/plugins-dist` 校验，并显式报告 `PATH` 全局 `aw` 与本地构建的差异。 |
| **Driver** | 按改动影响面选择真实表面（见下方能力路由表），默认代表闭环为 `node scripts/verify-aw.mjs all`。 |
| **Evidence** | 原始回执、每步 `stdout`/`stderr`、磁盘文件快照、TUI `.ansi`/`.txt`/`.stages.txt` 与汇总 `summary.json` 固定写入 `--evidence-dir`（默认 `<repo>/.tmp/verify-aw/<run-id>/`，位于沙箱外且受 `.gitignore` 忽略）。 |
| **Cleanup** | 仅校验哨兵 `runId` 匹配后删除本次自建沙箱（绝不按进程名强杀或触碰用户主目录），清理后重读 `summary.json` 确认 `evidencePersistedAfterCleanup: true`。排障需保留现场时传 `--keep-sandbox`。 |

## 按用户能力快速路由

| 改动触及的用户能力 | 首选实跑命令（相对本 Skill 根） | 深度场景与判定参考 |
| --- | --- | --- |
| 通用改动 / 冷启动代表闭环（Doctor + CLI 生命周期 + 真实 TUI PTY） | `node scripts/verify-aw.mjs all --format text` | 能力覆盖、判定与负例见 `references/feature-map.md` |
| 仅验证构建身份与官方 staging catalog | `node scripts/verify-aw.mjs doctor --ensure-build` | `references/feature-map.md` |
| CLI 命令、作者工具、配置门禁、隔离安装/卸载与 foreign 保护 | `node scripts/verify-aw.mjs cli-lifecycle` | `references/feature-map.md` |
| 交互式 Ink TUI（首次引导、非仓库清单/范围切换、真实本地目录浏览与自然退出） | `node scripts/verify-aw.mjs tui-pty`（按需加 `--tui-scenario repo-entry-nonrepo` 或 `repo-fixtures` 复用仓库 `scripts/test/tui-pty.py`） | `references/feature-map.md` |
| 构建/打包 tarball 闭包、外部作者闭环、插件脚本、Catalog 发布/拉取或性能门禁 | `node scripts/verify-aw.mjs delivery --gates <csv>` | 各门禁范围、耗时与前提见 `references/extended-gates.md` |
| 浏览器 Review UI（`decision-kit`）或真实宿主原生/Windows 资格 | 按条件先检查环境前提再执行对应命令 | 前提、隔离与反伪证边界见 `references/extended-gates.md` |

需要按能力逐项核对通过依据、检查历史实跑基线、运行可撤销负例确认检测敏感性，或判断改动是否导致场景失效时，读取 `references/feature-map.md`。

需要运行打包/发布 smoke 门禁、Playwright Chromium 浏览器 Review，或真实宿主原生/Windows 资格时，读取 `references/extended-gates.md`。

## 失败归因与收尾标准

1. **禁止降级预期换绿灯**：失败时保留首次现场日志与 `summary.json`，明确归因为以下五类之一：**产品缺陷**、**驱动/脚本错误**、**环境前提阻塞（退出码 3）**、**文档/场景漂移**或**原因未定**。确认属产品缺陷时直接报产品失败，不得删检查或放宽断言。
2. **明确未覆盖范围**：单次实跑只证明实际执行过的表面与当前 OS/架构；未跑浏览器、未跑真实第三方客户端或未在 Windows 实跑时，必须原样标为“未覆盖/环境受阻”，不得用 `*:harness` 或 macOS 结果外推。
3. **交付结论必填项**：验证对象（`git HEAD` + 脏文件数 + 构建 `generationId`/`awVersion`）、实际执行命令与退出码、逐能力判定（`通过 / 失败 / 阻塞 / 未覆盖`）、原始证据路径及清理后留证确认（`evidencePersistedAfterCleanup`）。
