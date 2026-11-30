# Agent Workflows 用户能力验证地图

本文件按**用户可感知能力**（而非源码目录）组织真实运行验证场景。仅在真实执行并核对原始证据后更新“当前覆盖”列；任何环境缺失的项保持“未覆盖/条件受阻”，不降级预期。

## 入口索引

| 用户能力 | 对应小节 | 前提与隔离 | 当前覆盖 | 最近有效实跑基线 |
| --- | --- | --- | --- | --- |
| 构建身份、能力契约与官方 staging Catalog | [1. 构建与身份自检](#1-构建与身份自检) | Node >=22、pnpm 10.33.0、已完成 `pnpm build` | 已实跑通过 | `HEAD a4de589e`（macOS arm64，Node v24.14.1，CLI `0.1.0`；`verify-aw.mjs all`） |
| 作者工具、本地 Catalog 建仓/校验与源同步 | [2. 作者工具与本地目录闭环](#2-作者工具与本地目录闭环) | 仓库外 `realpath` 临时沙箱、隔离 `AW_HOME`/`HOME` | 已实跑通过 | `HEAD a4de589e`（S01–S10 全过，含 TODO 未清理有机负例） |
| 配置门禁、脱敏写入、真实落盘安装与 foreign 保护 | [3. 隔离生命周期、确认门禁与所有权保护](#3-隔离生命周期确认门禁与所有权保护) | 独立 `generic` target（离线无需宿主 CLI）、预埋 foreign 哨兵文件 | 已实跑通过 | `HEAD a4de589e`（S11–S20b 全过 + 6 项负例敏感性实测全红） |
| 真实 Ink TUI 终端交互（引导、非仓库清单/范围切换、本地浏览与自然退出） | [4. 真实-cli-posix-tui-pty](#4-真实-cli-posix-tui-pty) | POSIX + Python 3（macOS 启用 `sandbox-exec` 断网）；Windows 不适用 | 已实跑通过（macOS） | `HEAD a4de589e`（`verify-aw.mjs tui-pty` 真实 CLI 3 会话 + 仓库 `scripts/test/tui-pty.py` `entry-nonrepo` 2 会话与 6 组 fixture 12 会话全过 + 负例实测报红） |
| Eval runtime-owner 与打包/发布交付 smoke 门禁 | [5. 构建与打包交付链路](#5-构建与打包交付链路) | 串行执行；详细分支见 `references/extended-gates.md` | 部分实跑（`runtime-owner` 已实跑；重型 tarball/发布 smoke 按需执行） | `HEAD a4de589e`（`delivery --gates runtime-owner` 通过） |
| 浏览器 Review UI（`decision-kit`） | `references/extended-gates.md` | 已安装与 Playwright 匹配的 Chromium | 本基线未运行（条件分支） | — |
| 真实宿主原生资格与 Windows Job 资格 | `references/extended-gates.md` | 精确外部客户端 binary 或真实 Windows x64/arm64 主机 | 本基线未运行（环境门控） | — |

---

## 1. 构建与身份自检

### 目标与预期来源
证明待测对象确实是当前工作区刚编译出的 `packages/cli/dist/index.js`（而非全局 `PATH` 中的旧 `aw` 或陈旧 `dist`），具备 `aw.cli-output.v2` 契约，且官方 `packages/cli/plugins-dist` 满足 schema 7 校验。契约来源：`<repo>/docs/reference/cli.md`、`<repo>/scripts/build/build-cache.mjs`。

### 准备与操作
- 执行：`node scripts/verify-aw.mjs doctor`（路径相对本 Skill 根目录，脚本自动定位仓库根；源码有改动时加 `--build` 或 `--ensure-build`）。
- 仅在明确要对非正式构建（如 `pnpm build:dev`）做临时探查时加 `--allow-stale-build`。

### 观察与判定
- **通过依据**：退出码 `0`；9 项 `REQUIRED_OUTPUTS` 完整有效；`.release/cache/build-stamp.json` 的 `inputDigest`、`outputDigest`、`cliPackageDigest` 与当前工作区一致；`self describe --json` 返回 `schemaVersion: 2`、`status: "success"` 且含 `aw.cli-output.v2`；`dev catalog validate packages/cli/plugins-dist --json` 返回 `status: "success"`。
- **失败信号**：退出码 `3` 表示产物缺失或 `dist` 相对工作区陈旧；退出码 `1` 表示 `self describe` 契约或 `plugins-dist` 校验失败。
- **安全负例**：传 `--cli-entry /nonexistent/index.js` 应报 `blocked`（退出码 `3`）；传移除 `aw.cli-output.v2` 能力的临时脚本应报 `fail`（退出码 `1`）。

### 维护触发
`<repo>/scripts/build/build-cache.mjs` 的 `REQUIRED_OUTPUTS` / `build-stamp.json` 字段变化，或 `self describe` 能力 ID 变更。

---

## 2. 作者工具与本地目录闭环

### 目标与预期来源
验证外部作者在全新 Workspace 创建 Catalog 与插件、校验拒绝未完成 TODO、通过校验与构建、产出 schema 7 快照并作为本地 `source` 添加同步的完整链路。契约来源：`<repo>/docs/reference/catalog.md`、`<repo>/docs/reference/manifest-and-config.md`。

### 准备与操作
- 包含在 `node scripts/verify-aw.mjs cli-lifecycle`（步骤 `S01`–`S10`）。
- 沙箱自动建于 `realpath(os.tmpdir())`，严格位于仓库检出目录外。

### 观察与判定
- **通过依据**：`S01` `dev catalog create`、`S02` `dev plugin create --with-config-api` 成功；**`S03` 未删 `TODO` 时 `dev plugin validate` 必须以退出码 `1` 拒绝**；补齐 `platforms: [..., "generic"]` 并替换 `TODO` 后，`S04`–`S08`（`dev plugin validate/build`、`dev catalog build/validate/status`）与 `S09`–`S10`（`source add --path`、`source sync`）全部退出码 `0` 且输出合法 schema 2 单对象 JSON，`data.outputRoot` 在磁盘真实存在。
- **已知坑**：`dev catalog build` 输出快照路径在 `data.outputRoot`（`<ws>/.aw/catalog`），不是 `outputDir`。

### 维护触发
`dev catalog` / `dev plugin` 子命令参数、`plugin create` 模板占位符规则或 schema 7 目录结构变化。

---

## 3. 隔离生命周期、确认门禁与所有权保护

### 目标与预期来源
证明配置缺失阻断提交、敏感值 `--value-stdin` 脱敏、真实 Skill 文件与 owner marker 落盘、状态回读一致、非交互写删除受 `--yes` 确认保护、确认后精确删除自有输出且**绝不误删 foreign 文件**，以及参数/非 TTY 退出码边界成立。契约来源：`<repo>/docs/reference/cli.md`、`<repo>/docs/maintainers/architecture/lifecycle.md`。

### 准备与操作
- 运行：`node scripts/verify-aw.mjs cli-lifecycle`（步骤 `S11`–`S20b`）。
- 目标固定为离线可用的 `generic`（走 AW 自有 `agent-skills` writer，不依赖外部宿主二进制），并在沙箱项目 `.agents/skills/foreign-keep/SKILL.md` 预先埋入 foreign 哨兵文件。

### 观察与判定
- **通过依据**：
  - `S12` 缺必填 `apiKey` 时 `plugin install --scope project` 返回退出码 `3`（`blocked`、`requiredConfigMissing`），且**不写入** `.agent-workflows/plugin-intents.json` 或任何 Skill 文件。
  - `S13` `plugin config set ... --value-stdin` 返回退出码 `0`，且 `stdout`/`stderr` **严禁回显**敏感明文。
  - `S14`–`S15` `plugin install` 返回 `delivery.kind === "agent-skills"`、`execution === "applied"`、`satisfaction === "installed"`，磁盘真实存在 `.agent-workflows/plugin-intents.json`、`.agents/skills/probe-skill/SKILL.md`（含预期正文）与 `.agent-workflows-owner.json`，`plugin status --context project` 返回 `allSatisfied: true`。
  - `S16` 不带 `--yes` 执行 `plugin remove --only outputs --target generic` 返回退出码 `3`（`blocked`、`confirmation.required === true`）且已部署 `SKILL.md` 仍完整留存。
  - `S17`–`S18` 带 `--yes` 删除 outputs 后 `probe-skill/SKILL.md` 与 owner marker 从磁盘消失、`plugin-intents.json` 保留、**`foreign-keep/SKILL.md` 内容逐字节不变**；再 `--only requirements --yes` 后 `intents.roots` 清空为 `[]`。
  - `S19`–`S20b` 非法 `--scope invalid` 与 `tui --json` 返回退出码 `2`；非 TTY `tui` 返回退出码 `3`。
- **安全负例（已实测有效）**：通过 `--cli-entry` 指向委托真实 CLI 的临时故障垫片，分别注入“删除 foreign 文件”、“stderr 泄露 stdin 密钥”、“返回成功 JSON 但删除落盘 SKILL.md”，三项均以退出码 `1` 精准报红并保留失败证据。
- **已知坑**：若插件 manifest 未声明 `"generic"`，`plugin install` 仍可能返回退出码 `0` 但带 `deliveryUnsupported` 警告且磁盘零落盘——必须同时断言 `delivery.kind`、`satisfaction === "installed"` 与磁盘实体文件。

### 维护触发
`plugin install/remove/status/config` 退出码或 JSON schema、`generic` writer 目标路径或 ownership marker 规则变化。

---

## 4. 真实 CLI POSIX TUI PTY

### 目标与预期来源
证明编译后的生产 Ink TUI（`node packages/cli/dist/index.js`）在真实 POSIX 伪终端下能完成启动、首次引导、非仓库降级、真实本地目录浏览与搜索，并以退出码 `0` 自然恢复终端退出（不依赖信号强杀或 fake controller）。契约来源：`<repo>/docs/maintainers/architecture/tui.md`。

### 准备与操作
- 默认真实 CLI 验证：`node scripts/verify-aw.mjs tui-pty`（可用 `--tui-scenario onboarding-nonrepo|configured-browse|all` 缩小范围），内部调用 `scripts/tui-pty-verify.py`，隔离全部环境变量并在 macOS 下经 `sandbox-exec` 断网启动真实 CLI。
- 复用仓库 PTY 套件（`<repo>/scripts/test/tui-pty.py`）：
  - 真实构建 CLI 非仓库范围切换：`node scripts/verify-aw.mjs tui-pty --tui-scenario repo-entry-nonrepo`（等价于 `python3 scripts/test/tui-pty.py --scenario entry-nonrepo`，`80x24` 与 `60x18`）。
  - 真实终端布局/缩放/交互扩展（基于 `packages/cli/tests/fixtures/tui-pty-fixture.mjs` 合成边界，不替代真实 CLI 验证）：`node scripts/verify-aw.mjs tui-pty --tui-scenario repo-fixtures`（等价于 `python3 scripts/test/tui-pty.py --scenario all`，覆盖 `browse`、`native-install`、`source-check`、`config-partial`、`scoped-inventory`、`portable-recheck` 各 `80x24`/`60x18` 共 12 会话）。

### 观察与判定
- **通过依据**：
  - `onboarding-nonrepo`（`80x24` 与 `60x18`）：空 `AW_HOME` 非仓库目录出现 `欢迎使用 AW` 引导 → 选择 `稍后再说` 进入 `AW / 首页` → 进入 `项目插件` 直接打开 `个人清单`（`清单尚未添加插件。` 且不出现 `当前项目清单`）→ `q` 确认后自然退出码 `0`。
  - `configured-browse`（`80x24`）：用真实 CLI 预先同步本地目录并设 `generic` target → 直接进入 `AW / 首页`（不弹首次引导）→ 打开 `插件` 列表看到 `TUI Probe Plugin` → `/` 过滤 `Probe` → `Enter` 进入详情页 → `q` 确认自然退出码 `0`。
  - `repo-entry-nonrepo`（`80x24` 与 `60x18`）：在 `onboarding → 首页 → 项目插件 → 个人清单` 基础上进一步切入 `切换清单范围`（`选择清单范围`），核对 `当前没有项目；个人清单仍可使用。`、仅提供 `个人` 而不提供 `当前项目`，返回 `个人清单` 并自然退出码 `0`。
  - `repo-fixtures`（6 组 × `80x24`/`60x18`）：验证右对齐搜索栏（`搜索 Review` + `[/] 搜索`）、`SIGWINCH` 缩放、统一安装范围流（`添加插件…` → `选择使用范围` → `操作汇总` → `恢复结果`）、慢来源探针失败保留 Active、多 profile（`common`/`codex`）部分保存与 `重试应用`、范围清单 `d` 技术详情与风险二次确认、以及既有 `portableInstall` 回执只读重检。
  - 所有会话在 `NO_COLOR=1` 下 `colorSgrObserved === false`，且 `.ansi`、`.txt`、`.stages.txt` 与 `tui-pty-report.json` 在沙箱清理后完整留存于 `--evidence-dir`。
- **安全负例（已实测有效）**：将 `--cli-entry` 指向输出彩色 SGR 或跳过引导页的临时故障垫片，`verify-aw.mjs tui-pty` 与 `verify-aw.mjs tui-pty --tui-scenario repo-entry-nonrepo` 均以退出码 `1` 精准报红并保存 `*-failed.txt` 原始终端抓屏。
- **环境边界**：Windows 上返回退出码 `3`（`blocked`），不伪造通过；Linux 无 `sandbox-exec` 时，`tui-pty-verify.py` 的 `networkDenied` 记为 `false` 并如实记录，`repo-entry-nonrepo` 按要求返回退出码 `3`（`blocked`）。

### 维护触发
TUI 首页卡片顺序/标题、首次引导文案、`QueryHeader` 搜索栏布局、安装/配置/范围清单 Review 流、退出确认提示或快捷键变更。

---

## 5. 构建与打包交付链路

### 目标与预期来源
证明正式构建产物、tarball 依赖闭包、外部作者隔离闭环、插件脚本 staging、本地裸仓库 Catalog 发布/拉取及 Eval runtime-owner 公共命令面完整有效。契约来源：`<repo>/docs/maintainers/testing.md`。

### 准备与操作
- 串行运行：`node scripts/verify-aw.mjs delivery --gates <csv>`（默认 `dist,runtime-owner`；完整清单与单门禁说明见 `references/extended-gates.md`）。

### 观察与判定
- **通过依据**：所选门禁全部退出码 `0`，逐门禁 `stdout`/`stderr` 日志与 `delivery/delivery.json` 完整落盘。
- **维护触发**：`package.json` 根脚本名、Vitest dist/smoke 配置或 Eval runtime-owner 合同变更。
