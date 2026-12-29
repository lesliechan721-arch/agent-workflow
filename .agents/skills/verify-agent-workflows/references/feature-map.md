# Agent Workflows Feature Map

按**用户可感知能力**（而非源码目录）组织真实运行验证场景。仅在真实执行并核对原始证据后更新“最近实跑状态”列；因环境前提缺失无法触达的项记为 `verified-unreachable`，绝不削弱场景换绿灯。

## 入口索引

| 用户能力 | 定向命令（相对 Skill 根） | 场景文件 / 小节（相对 Skill 根） | 前置条件 | 最近实跑状态 |
| --- | --- | --- | --- | --- |
| 构建身份、能力契约与官方 staging Catalog | `node scripts/verify-aw.mjs doctor --ensure-build` | [1. 构建与身份自检](#1-构建与身份自检) | Node >=22.12.0、pnpm 10.33.0、已完成 `pnpm build` | 已实跑通过（`c782788bb`，macOS arm64，Node v24.14.1，CLI `0.1.0`，17 项 `REQUIRED_OUTPUTS`、`workspace.eval-forward-link`、7 项核心能力 ID（含 `aw.cli-progress.v1`）与全局 `aw` 真实路径比对全过） |
| 作者工具、离线开发指南、CI 脚手架、本地开发源与目录同步 | `node scripts/verify-aw.mjs cli-lifecycle` | [2. 作者工具与本地目录闭环](#2-作者工具与本地目录闭环) | 仓库外 `realpath` 临时沙箱、隔离 `AW_HOME`/`HOME` | 已实跑通过（`c782788bb`，`cli-lifecycle` 106 步含 `dev guide` 8 主题、`S05b` 裸插件名目录提示、`S21a`–`S21d` 能力派生与负向校验、CI `init-ci`、`dev source activate/sync/deactivate` 与 TODO 有机负例全过） |
| 宿主生命周期、Help 契约（含 `dev review --config` 自描述与 `target recover-config`）、`plugin guide`、偏好重置、`generic` 宿主托管命令、省略插件项目输出一键撤销、单平台非法配置根隔离、跨宿主配置损坏隔离与零丢失恢复（`aw target recover-config`）、依赖选择器 `plugin sync`、受损目标自动修复、局部硬受阻 `sync` 预检与 `--progress-jsonl` 进度流、确认门禁与所有权保护 | `node scripts/verify-aw.mjs cli-lifecycle` | [3. 隔离宿主生命周期偏好重置与所有权保护](#3-隔离宿主生命周期偏好重置与所有权保护) | 独立 `generic` target（离线无需宿主 CLI）、预埋 foreign 与外来叶节点软链哨兵 | 已实跑通过（`c782788bb`，`S00`–`S24g2` 共 106 步全过，含 `S20a`–`S20d` 裸帮助与已移除 `aw tui` 边界、`S21a`–`S21m` `generic` 宿主托管命令、`S22a1`–`S22i` 省略插件项目输出一键撤销/只读 `AW_HOME` `--dry-run`/单平台非法配置根去重隔离与离线单标记损坏 `partial`、`S23a1`–`S23h` 依赖选择器 `sync`/受损目标自动修复/局部硬受阻 `sync --dry-run` 退出码 `4` 与 `--progress-jsonl` 帧流，及 `S24a`–`S24g2` `aw target recover-config` 参数校验/`hostConfigPathMismatch`/`--dry-run` 行列定位与零泄漏/确认门禁/`0600` 隔离备份 + `--apply --progress-jsonl`/`absent` 与健康文件 `hostConfigNotCorrupted` 阻断） |
| 无宿主独立命令插件与托管命令运行面 | `node scripts/verify-aw.mjs command-plugin` | [4. 无宿主独立命令插件与托管命令运行面](#4-无宿主独立命令插件与托管命令运行面) | 仓库外隔离沙箱、空 `targets`（离线无需宿主 CLI） | 已实跑通过（`c782788bb`，`C01`–`C14b` 共 20 步全过，含 `C11b`/`C11c` 未知与空参 `fallback` 路由及 `C12c`/`C12d` `--no-fallback` 分别以 `commandRouteNotFound` / `invalidArguments` 退出码 `2` 拒收） |
| 统一静态门禁、Eval runtime-owner（含 `discover-cli-bin` 替身单源对账）、角色边界、官方 Catalog 能力矩阵、跨插件 `runtimeExports`/`cacheable`/依赖闭环与 `dev review prepare`、打包/发布交付 smoke 与性能门禁 | `node scripts/verify-aw.mjs delivery --gates <csv>` | [5. 构建与打包交付链路](#5-构建与打包交付链路) | 串行执行；POSIX 下 Vitest wrapper / `perf-gate` 需允许 `ps` 进程表查询；完整 11 门禁见 `references/extended-gates.md` | 部分已实跑通过（`c782788bb`，`static`、`runtime-owner`、`role-boundary`、`shipped-catalog`、`cross-plugin-runtime` 与 `dist`（含 `repo-suites.test.ts` 全仓 `aw.eval-suite.v1` 套件零告警与跨套件唯一性校验）6 项核心交付门禁全过；其余 `perf-gate` 与 4 项打包/发布重型门禁按需串行执行） |
| 官方 `agent-subagent` 内建 ACP / 内建 Pi / Codex `codexServiceTier` 与脱敏诊断、AW 网络代理注入与凭据脱敏、`generic` 平台级外部子代理与离线导出降级、`modelProfiles`/强度上下限钳位/`--include-legacy`/静态 `efforts` 前检、独立命令 Adapter v8 联动、CLI 参数错误自愈、自省超时重探与 `config-suggestions`（含 `executor-efforts`）契约/预算门禁、默认通信与 7 动词耐久运行面 | `node scripts/verify-aw.mjs subagent-v8` | [6. 官方子代理内建 ACP 与 Adapter v8 运行面](#6-官方子代理内建-acp-与-adapter-v8-运行面) | 仓库外隔离沙箱、零网络/零凭据；Part A 零宿主覆盖内建 ACP/Pi/Codex 协议、AW 代理注入脱敏、`generic` 7 动词、路由画像/前检与离线降级，Part B 需本机 PATH 存在任一受支持原生宿主 CLI（缺则标 `verified-unreachable`） | 已实跑通过（`c782788bb`，macOS arm64，Node v24.14.1，`subagent-v8` 127 步全过：`partA=pass` 61 步含 `V09b10`–`V09b13` AW 代理注入/脱敏与 `V09e12` `executor-efforts`、`partB=pass:codex` 66 步） |
| 官方 `web-feedback` 跨平台 `generic` 托管命令、离线打包（含 `--choices` 细项偏好）、MV3 扩展导出、回环接收器（`--serve` 免配对预览与 `receiver wait` 异步等待）与 `schemaVersion: 1/2` 只读批次落盘 | `node scripts/verify-aw.mjs web-feedback` | [7. 官方 web-feedback generic 托管命令与批注运行面](#7-官方-web-feedback-generic-托管命令与批注运行面) | 仓库外隔离沙箱、零公网/零浏览器（仅本地 `127.0.0.1` 回环）；可选真实 Chromium 17 场景烟测见 `references/extended-gates.md` | 已实跑通过（`c782788bb`，macOS arm64：`web-feedback` `W01a`–`W09d` 50 步全过，含 `pack --choices` 与 `schemaVersion: 2` 细项偏好/样式改字/移动意图及负向拦截；同步实跑 `browser-smoke.mjs` 真实 Headless Chromium 17 场景与零泄漏检查全过） |
| Skill Eval 物化、透传（`aw dev eval`）与独立 `aw-skill-eval` CLI 运行面 | `node scripts/verify-aw.mjs eval-surface` | [8. Skill Eval 物化、透传与独立 aw-skill-eval CLI 运行面](#8-skill-eval-物化透传与独立-aw-skill-eval-cli-运行面) | 仓库外隔离沙箱、零网络/零模型调用、隔离 Pi 替身 | 已实跑通过（`c782788bb`，macOS arm64，Node v24.14.1，`E01`–`E27d` 共 84 步全过，含 `E09b` 未知键合法键提示、`E15i1`/`E15i2` 非评测 JSON 拒探与嵌套字段路径脱敏、`E16f`–`E16h2` 无盘 `--plan -` 预演/拒收与 `--plan-base-dir` symlink/`ENOTDIR` 脱敏标签、`E21b` ITT 口径与 `cellLabels` 白话标签回传、`E23b` `runs clean` 实删、揭盲 `report --breakdown suite`、严锁 `--resume`、`doctor --probe` 边界、只读进度与离线定价） |
| 本地 Web 控制台（`aw ui`）、网络代理（`aw proxy` / `/api/proxy`）、宿主配置恢复回环路由（`/api/targets/host-config/*`）、配置方案（`aw config profile` 9 动词 CLI、损坏恢复与 Web UI）与 CLI 协议扩展（`--dry-run`/单层与多层原子 `config patch`/`--locale`/`presentation`） | `node scripts/verify-aw.mjs web-console`（加 `--browser` 启用真实 Chromium） | [9. 本地 Web 控制台与 CLI 协议扩展运行面](#9-本地-web-控制台与-cli-协议扩展运行面) | 仓库外隔离沙箱、零公网；`--browser` 需 `agent-browser` 与 Chromium | 已实跑通过（`c782788bb`，macOS arm64，Node v24.14.1：`--browser --require-browser` 79 步全过，含基础 73 步多层原子 `config patch`/`aw proxy`/`aw config profile` 9 动词/损坏方案与 `_state.json` fail-closed 恢复/`/api/proxy` 与新增 `U06d5`–`U06d8` `/api/targets/host-config/{reveal-folder,recover/preview,recover}` 鉴权、过期路径拒收与 `0600` 隔离备份零泄漏，及真实无头 Chromium 6 步 `U07e`–`U07f` 双视口 0 报错 0 溢出） |
| 真实宿主原生资格、Windows Job 资格、真实 Chromium 烟测与实时外部后端联调 | 见 `references/extended-gates.md` | `references/extended-gates.md` | 精确外部客户端 binary、`agent-browser` + Chromium、真实凭据或真实 Windows x64/arm64 主机 | 部分已实跑 / `verified-unreachable`（`c782788bb` 本轮已实跑通过 `web-feedback` `browser-smoke.mjs` 17 场景与 `web-console --browser --require-browser` 真实 Chromium 烟测；Windows Job、精确版本原生客户端资格与在线付费 LLM 联调仍为 `verified-unreachable`） |

---

## 1. 构建与身份自检

- **契约来源**：`<repo>/docs/reference/cli.md`、`<repo>/scripts/build/build-cache.mjs`
- **维护触发**：必需构建产物清单（`REQUIRED_OUTPUTS`）、`build-stamp.json` 摘要字段、`packages/cli` 对同版 workspace 依赖（如 `@lesliechan721/agent-skill-eval/bin`）的解析边界、`self describe` 能力 ID 契约或官方 Catalog snapshot schema 版本变更。

### Sub-features

- 校验 17 项必需构建产物完整存在且与工作区输入/输出摘要一致（覆盖 `process-runtime`、`plugin-core`、`agent-skill-eval`、`web-ui`、`cli`（含 `dist/web/index.html`）及官方 Catalog staging 产物）。
- 校验 `packages/cli/dist/index.js` 可通过 workspace 链接解析 `@lesliechan721/agent-skill-eval/bin`（拉取新增 workspace 依赖提交后漏跑 `pnpm install --frozen-lockfile --offline` 时直接报退出码 `3` 阻塞，而非留到 `eval-surface` 才以模糊错误失败）。
- 校验 `self describe --json` 严格 schema 2 外壳与核心能力声明（`aw.cli-output.v2`、`aw.cli-progress.v1`、`aw.plugin-recovery.v3`、`aw.network-proxy.v1`、`aw.plugin-config-multilayer-patch.v1`、`aw.skill-eval.v7`、`aw.skill-eval.v8`、`aw.skill-eval.v9` 与 `aw.skill-eval.v10`）。
- 校验官方 `<repo>/packages/cli/plugins-dist` 满足 Catalog schema 7 校验。
- 只读披露 `PATH` 中全局 `aw` 路径、`--version` 输出及经 `realpath` 比对是否指向本仓构建入口（仅查 `--version` 作提示，绝不执行全局 `aw` 作为被测对象）。

### How to get to it (user POV)

- 在仓库任意目录通过 `node scripts/verify-aw.mjs doctor`（源码有改动时加 `--ensure-build` 或 `--build`）执行只读自检；仅对非正式开发构建做临时探查时显式传 `--allow-stale-build`。

### Driving it with `verify-aw.mjs`

- **驱动步骤**：`node scripts/verify-aw.mjs doctor --ensure-build --format text`。
- **可观察通过终态**：退出码 `0`；17 项 `REQUIRED_OUTPUTS` 有效；`.release/cache/build-stamp.json` 的 `inputDigest`/`outputDigest`/`cliPackageDigest` 与工作区匹配；`workspace.eval-forward-link` 解析至本仓 `packages/agent-skill-eval/dist/bin.js`；`self describe --json` 返回 `schemaVersion: 2`、`command: "self.describe"`、`status: "success"` 且含 `aw.cli-output.v2`、`aw.cli-progress.v1`、`aw.plugin-recovery.v3`、`aw.network-proxy.v1`、`aw.plugin-config-multilayer-patch.v1`、`aw.skill-eval.v7`、`aw.skill-eval.v8`、`aw.skill-eval.v9` 与 `aw.skill-eval.v10`；`dev catalog validate packages/cli/plugins-dist --json` 返回 `status: "success"`。
- **证据采集**：`<evidence-dir>/doctor/doctor.json`、`self-describe.stdout.json`、`official-catalog-validate.stdout.json` 及 `summary.json`。
- **安全负例**：传 `--cli-entry /nonexistent/index.js` 报 `blocked`（退出码 `3`）；传移除必需能力 ID 的临时脚本垫片报 `fail`（退出码 `1`）。

### Gotchas

- 源码修改后未重跑 `pnpm build` 时 `doctor` 必须以退出码 `3` 阻塞，绝不能以 `--version` 相同推断 `dist` 新鲜。
- `PATH` 中的全局 `aw` 往往是已发布 beta 版本，切勿直接运行裸 `aw`（需要手动运行本仓 CLI 时使用 `pnpm aw` / `pnpm -s aw` 或 `node packages/cli/dist/index.js`）。
- 拉取新增 workspace 子包（如 `packages/process-runtime`）或新增包间 workspace 依赖（如 `packages/cli` 依赖 `@lesliechan721/agent-skill-eval`）的提交后，若缺少 `node_modules` 链接导致 `pnpm build` 报 `TS2688` 或 `doctor` 报 `workspace.eval-forward-link` 阻塞，先运行 `pnpm install --frozen-lockfile --offline`（不改源码）补齐 workspace 依赖再执行 `doctor --ensure-build`。

---

## 2. 作者工具与本地目录闭环

- **契约来源**：`<repo>/docs/reference/catalog.md`、`<repo>/docs/reference/manifest-and-config.md`、`<repo>/docs/reference/cli.md`
- **维护触发**：`dev guide` 主题清单与能力投影、`dev catalog`（含 `init-ci`/`publish`）/ `dev plugin` / `dev source` 子命令参数、插件脚手架模板占位符规则、`plugin validate` 阻断规则或 Catalog snapshot schema 版本与输出路径字段变更。

### Sub-features

- 离线开发指南（`dev guide --list` 8 主题、`dev guide plugin-basics --with-capabilities` 正文与能力矩阵、未知主题退 `2` `unknownGuideTopic`）。
- 空目录建立 Workspace v1（`dev catalog create`）与带配置 API 的插件脚手架（`dev plugin create --with-config-api`）。
- 未清理模板 `TODO` 占位符时的有机负向拦截（`dev plugin validate` 必须拒绝）。
- 补齐 `generic` 平台与有效内容后完成 `dev plugin validate/build`（含传入裸插件名时的可恢复目录路径提示，不泄露原始 `ENOENT` 或宿主机绝对路径）、`dev catalog build/validate/status`、GitHub Actions CI-First 工作流生成与重复覆盖阻断（`dev catalog init-ci`）、开发源未激活阻断与激活/复用同步/停用闭环（`dev source activate/sync/deactivate`），以及普通 `source add --path` / `source sync`。

### How to get to it (user POV)

- 外部作者先查阅离线 `aw dev guide`，在仓库检出目录之外的新目录创建本地 Catalog Workspace、脚手架插件、校验并构建 schema 7 快照、生成 CI-First 工作流并验证开发源激活/同步/停用，再将其作为本地 `source` 添加并同步到 `AW_HOME`。

### Driving it with `verify-aw.mjs`

- **驱动步骤**：`node scripts/verify-aw.mjs cli-lifecycle`（步骤 `S00b`–`S00d`、`S01`–`S10`，沙箱自动建于仓库外 `realpath(os.tmpdir())`）。
- **可观察通过终态**：`S00b`–`S00d` 确认 8 个开发指南主题、`--with-capabilities` 非空且未知主题返回退出码 `2`（`unknownGuideTopic`）；`S01`–`S02` 退出码 `0`；**`S03` 未删 `TODO` 时 `dev plugin validate` 必须以退出码 `1`、`status: "failed"` 拒绝**；补齐 `platforms` 含 `"generic"` 并替换 `TODO` 后，`S04`–`S08` 退出码 `0`（其中 `S05b` 对裸插件名 `probe-plugin` 返回退出码 `1` 与指向 `plugins/probe-plugin` 的目录提示，且不含 `ENOENT` 或宿主机路径）且 `S06` 的 `data.outputRoot`（`<ws>/.aw/catalog`）在磁盘存在；`S08b`–`S08c` 生成含 `aw dev catalog publish ci` 的 `.github/workflows/catalog.yml` 并在无 `--force` 重跑时以退出码 `3`（`ciWorkflowAlreadyExists`）阻断；`S08d`–`S08g` 验证未激活 `dev source sync` 阻断（`devSourceNotActivated`）→ `activate` → `sync`（`snapshot.action: "reused"`）→ `deactivate`；随后 `S09`–`S10` 完成 `source add/sync`。
- **证据采集**：`<evidence-dir>/cli-lifecycle/S00b-*.log` 至 `S10-*.log` 与 `cli-lifecycle.json`。
- **安全负例**：通过 `--cli-entry` 临时故障垫片将 `S05b` 诊断改写为泄露原始 `ENOENT`，`verify-aw.mjs cli-lifecycle` 必须以退出码 `1` 报红并保留失败日志。

### Gotchas

- `dev catalog build` 输出快照路径字段为 `data.outputRoot`（`<ws>/.aw/catalog`），不是 `outputDir`。
- `dev plugin create` 默认生成 `platforms: ["codex", "claude"]`（不含 `generic` 也不含已移除的 `cursor`），离线走 `generic` 部署前需显式添加 `"generic"`。
- 本脚本聚焦常规 `host` 插件主链路；跨插件 `runtimeExports` / `skillRuntimeFiles[].import` 与 `dev review prepare` 见 `delivery --gates cross-plugin-runtime`，CI-First 本地裸远端发布（`publish ci` / `plan` / `apply`）见 `delivery --gates publish-catalog`。

---

## 3. 隔离宿主生命周期偏好重置与所有权保护

- **契约来源**：`<repo>/docs/reference/cli.md`、`<repo>/docs/reference/managed-commands.md`、`<repo>/docs/maintainers/architecture/lifecycle.md`、`<repo>/docs/maintainers/architecture/config-and-status.md`、`<repo>/docs/maintainers/architecture/platforms.md`
- **维护触发**：`--help --json` 契约（含 `dev review inspect/prepare --config` 嵌套形状自描述与 `target recover-config`）、支持平台集合、`target set --none` 损坏偏好重置规则、`plugin install/remove/status/config/sync` v3 业务 payload 或退出码、依赖选择器 `plugin sync <dep>` 不提升 Intent root、普通 `plugin sync` 自动修复 `damaged` 目标、局部硬受阻 `sync --dry-run`（`partial`/退出码 `4`/`proceedable`/`skippedBlockedTargets`）与 `--progress-jsonl` 进度帧协议（`aw.progress.v1`）、省略插件列表项目输出一键撤销（`aw plugin remove --only outputs --scope project` 的发现、只读 `--dry-run`、参数组合拦截、离线单标记损坏 `partial` 隔离与外来叶节点软链保护）、单平台非法配置根盘点隔离（`platformConfigRootInvalid` 与显式 `--target` 范围隔离）、跨宿主配置损坏隔离与零丢失恢复（7 大原生平台 13 个 Class-1 槽位、`hostConfigInvalid` 行列定位诊断及 `aw target recover-config` 参数/确认门禁/`0600` 隔离备份/白名单同步/退出码）、统一确认重试 `nextActions`、`kind: "host"` 在 `--target generic` 下的宿主托管命令（含 `scope: "platform"`）与 `dev skill export --platform generic` 拒绝边界、`generic` writer 路径或 ownership marker 规则变更。

### Sub-features

- Agent-First CLI Help 机器可读契约（`plugin install --help --json` 与 `dev review inspect/prepare --help --json` 的 `--config <file>` 按插件名嵌套形状 `{ "<plugin>": { "<key>": <value> } }` 自描述）、Active Catalog 离线插件手册（`plugin guide` 含 `readme-fallback`、`untrustedAuthorContent: true` 与 `config.fields[].hasDefault`）与 8 平台边界（确认已彻底移除 `cursor`）。
- 损坏 `deployment-preferences.json` 的 fail-closed 阻断（`deploymentPreferencesInvalid`）与 `target set --none` 原子空偏好重置。
- 必填配置缺失写前阻断（`requiredConfigMissing`）、敏感值 `--value-stdin` 脱敏写入、真实 Skill 与 owner marker 落盘及 `plugin status` v3 读回。
- 非交互删除 `--yes` 确认门禁、统一确认重试 `nextActions`（`requiresConfirmation: true` 且不含 `--yes`）、精确清理自有输出且逐字节保留 foreign 文件，以及非法参数、裸 `aw` 帮助输出（退出码 `0`）与已移除的 `aw tui` / `aw tui --json`（`invalidArguments` 退出码 `2`）边界。
- **`kind: "host"` 面向 `--target generic` 的托管命令全闭环（`S21a`–`S21m`）**：`aw.managed-commands-generic.v1` 能力投影与 `command.platforms` 自动扩展、接受带 `aw.managed-commands-generic.v1` 的 `runtimeConfig.scope: "platform"` + `generic` 同时拒绝显式 `agentOverrides.generic`、无 `--yes` 路由变更阻断、`plugin install/sync/sync --rebuild` 与 `command package sync`、Skill 内 `{{aw.command}}` 展开为两段选择器且跳过结构化权限投影、共用 `common` `config apply` 刷新快照而 `--platform generic` 不篡改共用快照、`dev skill export --platform generic` fail-closed 报 `commandReferenceInvalid` 且零产出，以及普通 `plugin remove` 清理 Skill 同时保留共享命令包、仅显式 `aw command package remove` 删除整包。
- **省略插件列表项目输出一键撤销、单平台非法配置根隔离与隔离负向回归（`S22a1`–`S22i`）**：拒绝非法省略参数组合（缺 `--only outputs`、`--scope user` 报 `missingArgument` 退 `2`，组合 `--force` 报 `invalidOptionValue` 退 `2`）；`--dry-run` 零写盘预演（含 POSIX 非 root 下的只读父目录 `AW_HOME` `--target generic --dry-run` 零创建 `AW_HOME`）；无 `--yes` 返回 `blocked`/`3`（`confirmationRequired` 且重试 `nextActions` 保留省略形态与 `--json`）；`--yes` 主路径清除全部自有项目输出、逐字节保留 `plugin-intents.json`、foreign 文件与 `.agents/skills/` 下无标记外来叶节点软链及其指向目标；已干净项目无 `--yes` 幂等返回 `changes.outputs === "none"`；畸形兄弟平台配置根（`PI_CODING_AGENT_DIR`/`GROK_HOME`/`COPILOT_HOME`）下全范围 `plugin status` 隔离去重报告 `platformConfigRootInvalid`（退出码 `4` `partial`）且仍完整观察健康 `generic` 为 `ready`，而显式 `--target generic --dry-run` 彻底排除未选定异常平台返回 `0`（`S22g1b`/`S22g1c`）；离线单标记损坏（无效 `pluginId`）下继续清理健康输出并精确隔离损坏项返回 `partial`（退出码 `4`、`stateInventoryFailed` 指向损坏标记且不误报 `projectSelectionInvalid`）；未启用任何偏好目标且未传 `--target` 时报 `noTargetsEnabled`（退出码 `3`）且零写盘。
- **依赖选择器 `plugin sync`、受损目标无 `--rebuild` 自动修复与局部硬受阻 `--progress-jsonl`（`S23a1`–`S23h`）**：在独立离线 Catalog 构造 `dep-parent -> dep-base` 依赖链与独立 `indep-peer`，仅安装 `dep-parent`（Intent roots 仅含 `dep-parent`）后，直接执行 `plugin sync <dep-base>` 返回退出码 `0`、不报 `syncPluginNotDesired` 且不将 `dep-base` 提升为 Intent root；篡改 `dep-base-skill/SKILL.md` 经 `plugin status` 确认出现 `damaged` 后，执行普通 `plugin sync`（不加 `--rebuild`）自动逐字节修复原内容且 `damaged` 归零；随后植入无标记外来目录替换 `dep-base-skill`（同时篡改 `indep-peer-skill`），验证 `plugin sync --dry-run` 返回退出码 `4`（`partial`、`proceedable: true`、`skippedBlockedTargets` 含 `dep-base` 与 `dep-parent` 的 `portableOutputConflict` 且零写盘），而 `plugin sync --yes --json --progress-jsonl` 在 `stderr` 依次输出 `aw.progress.v1`（`operationKind: "lifecycle"`）初始 3 目标 `pending` 帧、`dep-base`/`dep-parent` 的 `skipped(portableOutputConflict)` 帧、`indep-peer` 的 `running` → `done` 帧及 `verify(partial)` 终帧，同时逐字节保留外来 `dep-base-skill` 并逐字节修复 `indep-peer-skill`。
- **跨宿主配置损坏零丢失恢复（`aw target recover-config`，`S24a`–`S24g2`）**：验证 `target recover-config --help --json` 暴露 7 个可恢复原生平台（不含 `generic`）与核心选项；对损坏项目 `.codex/config.toml`（含密钥金丝雀与第 2 行语法错）校验非法参数组合（`generic --scope user`、`antigravity --scope project`、`--dry-run --yes`）退 `2` 且零改盘、错误 `--expected-path` 退 `3`（`hostConfigPathMismatch`）、`--apply --dry-run` 返回 `slotStatus: "corrupted"` / `parseError.line: 2` / `recoverHostConfig` 确认影响且零回显原文、`--yes` 缺失退 `3`（`confirmationRequired` 且重试 `nextActions` 不含 `--yes`）、带 `--expected-path --apply --yes --progress-jsonl` 将原文件零丢失迁至 `$AW_HOME/quarantine/host-config/`（逐字节一致、POSIX `0600` 权限、原路径删除、输出 `aw.progress.v1` `operationKind: "target"` `preflight`/`config-write(host-config-quarantine)`/`deliver`/`verify` 帧且零泄漏密钥），以及隔离后重跑 `--dry-run` 报 `absent`、写回合法 TOML 后 `--yes` 阻断报 `hostConfigNotCorrupted`（退 `3` 且不改盘）。

### How to get to it (user POV)

- 在已初始化 git 的隔离项目内，用户查询帮助与可用目标、从损坏偏好恢复并启用离线 `generic` target、先尝试无配置安装被阻断、通过 stdin 安全写入敏感密钥后成功安装、检查状态并经历确认门禁后安全移除输出与需求；并在同一沙箱验证带平台无关托管命令的 `kind: "host"` 插件在 `--target generic` 下的安装、同步、重建、共用配置刷新、便携导出拦截与卸载留包边界，以及省略插件列表的 `aw plugin remove --only outputs --scope project` 一键撤销、只读预演与损坏隔离边界。

### Driving it with `verify-aw.mjs`

- **驱动步骤**：`node scripts/verify-aw.mjs cli-lifecycle`（步骤 `S00`–`S00a3`、`S10b`、`S11a`–`S20d`、`S21a`–`S21m`、`S22a1`–`S22i`、`S23a1`–`S23h` 及 `S24a`–`S24g2`，预埋 `.agents/skills/foreign-keep/SKILL.md` 与仓外外来叶节点软链哨兵）。
- **可观察通过终态**：
  - `S00`–`S00a3` / `S10b` / `S11a`：`plugin install --help --json` 与 `target list --json` 均返回 8 个支持平台（`codex,claude,antigravity,opencode,pi,copilot,grok,generic`，不含 `cursor`）；`dev review inspect/prepare --help --json` 均在 `--config <file>` 描述中声明 `keyed by plugin name` 与 `{ "<plugin>": { "<key>": <value> } }`；`plugin guide verify-local/probe-plugin --json` 返回 `guide.source === "readme-fallback"`、`untrustedAuthorContent === true` 且 `apiKey` 字段暴露 `required: true`、`hasDefault: false`、`sensitive: true`。
  - `S11b`–`S11c`：写入非法 JSON 到 `deployment-preferences.json` 后，`target set generic` 返回退出码 `3`（`blocked`、`deploymentPreferencesInvalid`、`preferencesChanged: false`）；`target set --none` 返回退出码 `0` 并原子重建空偏好（`targets: []`, `exclusions: []`）。
  - `S12`–`S13`：缺必填 `apiKey` 时 `plugin install --scope project` 返回退出码 `3`（`blocked`、`requiredConfigMissing`）且零文件落盘；`plugin config set ... --value-stdin` 返回退出码 `0` 且 `stdout`/`stderr` 不回显明文。
  - `S14`–`S15`：`plugin install` 返回 `delivery.kind === "agent-skills"`、`execution === "applied"`、`rootResults[].summary === "ready"`、`satisfaction === "satisfied"`，磁盘存在 `.agent-workflows/plugin-intents.json`、`.agents/skills/probe-skill/SKILL.md`（含渲染正文）与 `.agent-workflows-owner.json`；`plugin status --context project` 返回 `allSatisfied: true`、`summary === "ready"`、`satisfaction === "satisfied"` 且 `skill:probe-skill` 为 `present`。
  - `S16`–`S18`：无 `--yes` 执行 `plugin remove --only outputs --target generic` 返回退出码 `3`（`blocked`、`confirmation.required === true`、`provided === false`、`confirmationRequired` 诊断，且 `nextActions` 含 `requiresConfirmation: true`、带 `--json` 且不含 `--yes` 的重试命令），`SKILL.md` 保持 intact；加 `--yes` 后自有输出与 owner marker 消失、`plugin-intents.json` 保留、**`foreign-keep/SKILL.md` 逐字节不变**；`--only requirements --yes` 后 `intents.roots` 清空为 `[]`。
  - `S19`–`S20d`：非法 `--scope invalid` 返回退出码 `2`（`S19` `data: {}`）；裸 `aw` 与 `aw --json` 输出帮助并返回退出码 `0`（不含已移除命令）；已移除的 `aw tui --json` 与 `aw tui` 均返回 `invalidArguments` 与退出码 `2`。
  - `S21a`–`S21m`：`dev plugin capabilities` 与 `dev guide managed-commands` 暴露 `aw.managed-commands-generic.v1`；`common-cmd-probe` 省略 `command.platforms` 自动扩展含 `generic` 并派生 `aw.managed-commands-generic.v1`，带 `aw.managed-commands-generic.v1` 的 `scope: "platform"` + `generic` 通过 `dev plugin validate`（`S21c2`），而显式 `agentOverrides.generic` 仍被拒绝（`S21c3`，退出码 `1`）；无 `--yes` 安装因引入命令路由退 `3`（`confirmationRequired`），加 `--yes` 安装后 `SKILL.md` 展开 `aw command run generic-cmd-local/common-cmd-probe --` 且零残留 `{{aw.command}}`、跳过 `platforms/generic/permission-ownership`、`command show/run` 返回 `greeting: "v1"`；`plugin sync`、`plugin sync --rebuild` 与 `command package sync` 通过；`plugin config set/apply` 刷新共用命令配置为 `"v2"`，而 `--platform generic` 配置应用不改变共用命令快照；`dev skill export ... --platform generic --json` 返回退出码 `1`、`command: "dev.skill.export"`、`diagnostics` 含 `commandReferenceInvalid` 且零输出目录；完整 `plugin remove ... --yes` 删净 `SKILL.md` 但保留共享命令包（`command show/run` 仍可用），随后 `aw command package remove ... --yes` 删净 `resourceRoot` 且 `command show` 报退出码 `3`（`commandNotFound`）。
  - `S22a1`–`S22i`：省略插件列表组合缺 `--only outputs` / `--scope user` 退 `2`（`missingArgument`）、组合 `--force` 退 `2`（`invalidOptionValue`）；`--dry-run`（含 POSIX 非 root 下的只读父目录 `AW_HOME` `--target generic --dry-run`）退 `0` 且 `dryRun: true`、`changes` 全 `none`、零创建 `AW_HOME`；无 `--yes` 退 `3`（`confirmationRequired`，`nextActions` 精确保留 `["aw","plugin","remove","--scope","project","--only","outputs","--json"]`）；`--yes` 退 `0`（`changes.outputs: "changed"`、`changes.requirements: "none"`），删净 `probe-skill` 且逐字节保留 `plugin-intents.json`、`foreign-keep/SKILL.md` 与无标记叶节点软链 `foreign-leaf-skill` 及仓外目标；清理后无 `--yes` 重跑退 `0`（`changes.outputs: "none"`、`nodeResults: []`）；`S22g1b`/`S22g1c` 验证注入畸形 `PI_CODING_AGENT_DIR`/`GROK_HOME`/`COPILOT_HOME` 时全范围 `plugin status` 退 `4`（`partial`、健康 `generic` 仍 `ready`/`satisfied`，且仅产出 `copilot`/`grok`/`pi` 3 条去重 `platformConfigRootInvalid`），而显式 `--target generic --dry-run` 退 `0` 且零 `stateInventoryFailed`；离线植入无效 `pluginId` 损坏单标记 `corrupt-owner-probe` 后在空 `AW_HOME` 下执行 `--target generic --yes` 退 `4`（`status: "partial"`、`stateInventoryFailed` 精确指向损坏标记且不含 `projectSelectionInvalid`），删净健康 `probe-skill` 且完好保留损坏目录、foreign 与外来软链；空 `AW_HOME` 无 `--target` 执行 `--dry-run` 退 `3`（`noTargetsEnabled`）且零创建 `AW_HOME`。
  - `S23a1`–`S23h`：`plugin install sync-gap-local/dep-parent` 安装依赖 `dep-base` 同时 Intent roots 仅保留 `dep-parent`；`plugin sync sync-gap-local/dep-base` 退 `0`、不含 `syncPluginNotDesired` 且不提升 Intent root；篡改 `dep-base-skill/SKILL.md` 后 `plugin status` 报 `damaged`，普通 `plugin sync`（无 `--rebuild`）退 `0`、`execution === "applied"` 并逐字节复原原文件、`plugin status` 回到 `allSatisfied: true` 与 `damaged === 0`；植入无标记外来目录制造 `dep-base` 硬受阻并篡改独立 `indep-peer` 后，`plugin sync --dry-run` 退 `4`（`partial`/`proceedable: true`/`skippedBlockedTargets` 含 `dep-base` 与 `dep-parent` `portableOutputConflict`、零写盘），`plugin sync --yes --json --progress-jsonl` 退 `4`（`partial`）且 `stderr` 按序输出 3 目标 `pending` → 受阻项 `skipped(portableOutputConflict)` → `indep-peer` `running`/`done` → `verify(partial)`，外来目录逐字节保留且 `indep-peer` 逐字节修复。
  - `S24a`–`S24g2`：`target recover-config --help --json` 暴露 7 原生平台选项（不含 `generic`）与完整参数；`generic --scope user`、`antigravity --scope project` 与 `--dry-run --yes` 均退 `2` 且零改盘；错误 `--expected-path` 退 `3`（`hostConfigPathMismatch`）；`--apply --dry-run` 退 `0` 返回 `slotStatus: "corrupted"`、`parseError.line: 2`、`recoverHostConfig` 确认影响且零回显原文；缺 `--yes` 退 `3`（`confirmationRequired` 且重试命令不含 `--yes`）；`--expected-path --apply --yes --progress-jsonl` 退 `0`，在 `$AW_HOME/quarantine/host-config/` 落盘逐字节一致的 POSIX `0600` 备份、移除原 `.codex/config.toml`、`apply` 返回 `plugin.sync`/`success`、`stderr` 输出 `aw.progress.v1`（`operationKind: "target"`）且零泄漏密钥；后续 `--dry-run` 报 `absent`，写回合法 TOML 后 `--yes` 退 `3`（`hostConfigNotCorrupted`）且文件不变。
- **证据采集**：`<evidence-dir>/cli-lifecycle/S00-*.log` 至 `S24g2-*.log`、`files-after-install.json`、`files-after-output-remove.json` 与 `cli-lifecycle.json`。
- **安全负例**：通过 `--cli-entry` 委托临时故障垫片分别注入“篡改 `S00a3` `dev review prepare --help --json` 的 `--config` 按插件名嵌套说明”、“放行 `S21i` `dev skill export --platform generic`（退出码 `0` 并创建导出目录）”、“在 `S22g2` 将损坏单标记 `partial`（退出码 `4`）伪装为 `status: "success"`（退出码 `0`）”、“在 `S23g` 吞掉 `--progress-jsonl` 的 `skipped` 帧”、“在 `S24d` 泄漏损坏配置文件内密钥金丝雀至 `stderr`”、“篡改 `plugin guide` 的 `apiKey.hasDefault`”、“删除 foreign 文件”、“stderr 泄露 stdin 密钥”、“返回成功 JSON 但删除落盘 `SKILL.md`”，均须以退出码 `1` 报红并留存失败日志。

### Gotchas

- 若插件 manifest 未声明 `"generic"`，`plugin install` 仍可能退出 `0` 但带 `deliveryUnsupported` 且零落盘，必须同时核对 `delivery.kind`、`summary === "ready"` 与磁盘实体文件。
- 跨平台隔离必须同时覆盖 `HOME`/`USERPROFILE`、全部平台专属 home 变量与 `TMPDIR`/`TEMP`/`TMP`，否则 Windows 上会回退真实用户主目录。
- `S22c2` 只读父目录 `AW_HOME` 探针仅在 POSIX 非 root 环境下执行（总步数 106；Windows 或 root 环境下跳过该步，总步数为 105）。
- Claude `local` 作用域卸载自愈、失效历史 `projectPath` 跳过、命名混合清理损坏项目权限 sidecar 诊断、Grok `grok-directory` 与 `grok-cli` 路由级工作区授权阻塞判定和多会话离线规则卸载记录（`bab1c890a`）、Pi 项目信任统一确认自动授信（`trustHostProject`、`piProjectTrustRequired`、`~/.pi/agent/trust.json`）与孤儿包自愈（`af8223e72`）、跨宿主 7 平台 13 个 Class-1 槽位盘点诊断 `hostConfigInvalid` 去重/行列定位及 EXDEV/写后校验/中断保留暂存与相对 `PI_CODING_AGENT_DIR` 锚定（`5faae1d5b`），以及生命周期写锁解耦/跨宿主原生写并发与锁内观测复用（`7161d8493`/`f2e61e011`/`bb5bbda2c`），分别由 CLI 单元/集成/性能门禁（`<repo>/packages/cli/tests/integration/public-lifecycle.test.ts`、`<repo>/packages/cli/tests/integration/target-availability-cli.test.ts`、`<repo>/packages/cli/tests/unit/host-config-slots.test.ts`、`<repo>/packages/cli/tests/unit/host-config-recovery.test.ts`、`<repo>/packages/cli/tests/unit/claude-shared-references.test.ts`、`<repo>/packages/cli/tests/unit/status-evaluator.test.ts`、`<repo>/packages/cli/tests/unit/recovery-native-dispatch-grok-batch.test.ts`、Pi 信任相关单测与 `delivery --gates perf-gate`）及真实原生客户端资格覆盖，不纳入单线程离线 `generic` `cli-lifecycle`（严禁伪造原生宿主二进制）。`aw proxy` 网络代理与多层原子 `plugin config patch` 归属第 9 节 `web-console`（子代理环境变量注入与脱敏联调归属第 6 节 `subagent-v8`）。

---

## 4. 无宿主独立命令插件与托管命令运行面

- **契约来源**：`<repo>/docs/reference/managed-commands.md`、`<repo>/docs/reference/cli.md`
- **维护触发**：`kind: "command"` 清单规则、`aw.command-plugin.v1` / `aw.managed-commands.v3` 能力边界、User-only 范围门禁、`aw command list/show/run` 契约、未知/空参 `fallback` 与 `--no-fallback` 路由规则或 `--contract` / `--revision` 钉选失配前检（fail-closed）变更。

### Sub-features

- 在零本机宿主目标（空 `targets`）下校验、构建并同步无宿主 `kind: "command"` 插件。
- User-only 作用域拦截（`--scope project` 必须报 `commandPluginUserScopeOnly`）。
- 首次安装路由变更确认门禁（`changeCommandRoutes`）与确认后落盘 `resourceRoot`。
- `command show` / `command list --contract` 查询、带 `--contract` 与 `--revision` 钉选的真实子进程执行与参数透传、未知子命令与 `--` 后空参数命中 `fallback` 路由、带 `--no-fallback` 拒绝未知子命令（`commandRouteNotFound` 退出码 `2`）与空参数（`invalidArguments` 退出码 `2`、均零子进程输出），以及不匹配 `--contract`/`--revision` 时启动前 fail-closed（退出码 `2`、零子进程输出）。
- 卸载确认门禁、确认移除 `resourceRoot` 与清空 `command list`。

### How to get to it (user POV)

- 用户无需启用任何宿主 Agent 目标，在本地安装一个独立命令插件（`kind: "command"`），通过 `aw command show/list` 发现其 `revision` 与 `contract`，再经 `aw command run <source/plugin> --contract <id> --revision <uuid> -- <subcommand> [args...]` 安全调用并在不用时完整卸载。

### Driving it with `verify-aw.mjs`

- **驱动步骤**：`node scripts/verify-aw.mjs command-plugin --format text`（步骤 `C01`–`C14b` 共 20 步，沙箱内不配置任何 `target`）。
- **可观察通过终态**：
  - `C01`–`C05`：构建含命名子命令 `ping` 与 `fallback` 的 `kind: "command"` 插件快照并完成本地 `source add/sync`。
  - `C06`：`plugin install --scope project` 返回退出码 `3`（`blocked`、`commandPluginUserScopeOnly`）。
  - `C07`–`C08`：无 `--yes` 的 `--scope user` 安装返回退出码 `3`（`blocked`、`confirmationRequired`）；带 `--yes` 安装在 `request.targets: []` 下返回退出码 `0`。
  - `C09`–`C10`：`command show` 与 `command list --contract aw.verify-probe.v1` 返回 `availability: "ready"`、`pluginKind: "command"` 及磁盘存在的 `resourceRoot` 与 UUID `revision`。
  - `C11`–`C11c`：`command run ... --contract aw.verify-probe.v1 --revision <rev> -- ping hello` 退出码 `0`，原样输出 `{"ok":true,"argv":["--fixed","ok","hello"]}`；`C11b` 对未知子命令 `unknown-op arg1` 路由至 `fallback` 输出 `{"ok":true,"argv":["--fallback","unknown-op","arg1"]}`；`C11c` 对 `--` 后空参数路由至 `fallback` 输出 `{"ok":true,"argv":["--fallback"]}`。
  - `C12a`–`C12d`：错误 `--contract`、错误 `--revision` 或对未知子命令/空参数加 `--no-fallback` 均在启动子进程前返回退出码 `2`、空 `stdout`，`stderr` 分别含 `commandContractMismatch`、`commandRevisionMismatch`、`commandRouteNotFound` 与 `invalidArguments`（解析与启动间的并发替换 TOCTOU 竞态由 CLI 单元/集成测试覆盖）。
  - `C13`–`C14b`：无 `--yes` 移除返回退出码 `3` 且保留 `resourceRoot`；带 `--yes` 移除返回退出码 `0`、磁盘删除 `resourceRoot`，`command list --json` 返回 `packages: []` 与 `orphanedPackages: []`。
- **证据采集**：`<evidence-dir>/command-plugin/C01-*.log` 至 `C14b-*.log` 与 `command-plugin.json`。
- **安全负例**：通过 `--cli-entry` 临时故障垫片在 `command run` 错误 `--revision` 时伪造退出码 `0` 并输出子进程 JSON，`verify-aw.mjs command-plugin` 必须以退出码 `1` 报红。

### Gotchas

- `kind: "command"` 插件禁止声明 `platforms` / `skills`，且 `marketplace.policy` 为必填字段；首次 `plugin install --scope user` 因涉及 `changeCommandRoutes`（`user-wide`）必须确认 `--yes`。
- `command run` 必须显式提供字面分隔符 `--`，选项位于 `--` 之前，业务子命令与参数位于 `--` 之后。

---

## 5. 构建与打包交付链路

- **契约来源**：`<repo>/docs/maintainers/testing.md`、`<repo>/docs/maintainers/ci.md`、`<repo>/docs/maintainers/release.md`、`<repo>/docs/reference/review-and-eval.md`
- **维护触发**：根 `package.json` 交付/smoke/性能脚本名、Vitest dist/smoke/perf 配置、Eval runtime-owner / role-boundary 公共命令面、跨插件 `runtimeExports` / `skillRuntimeFiles[].import` / `cacheable: true` 缓存契约或打包/发布闭包规则变更。

### Sub-features

- `static`（统一免构建仓库静态门禁 `pnpm run check:static`：按 `package.json` `check:static` 聚合全部 `check:*` 守门，覆盖测试接线与 `.agents/skills/*` 且与 Linux unit CI 同步）、`dist`（正式构建 + Eval（含 `<repo>/packages/agent-skill-eval/tests/dist-contract/repo-suites.test.ts` 全仓 `aw.eval-suite.v1` 套件零告警、坏 JSON/错缺 schemaVersion/symlink 拒收与跨套件身份唯一性校验）/Core/CLI dist 契约 + build smoke + `browser-use` Eval 契约）、`runtime-owner`（`aw-skill-eval-runner` 物化 Skill 闭包、`@lesliechan721/agent-skill-eval` 最低版本、反符号链接边界、`packages/cli/src/` 单向防回流门禁、`discover-cli-bin/{aw,aw-skill-eval}` 替身单源对账、要求 `aw.cli-output.v2` 与 `aw.skill-eval.v4`/`v5`/`v6`/`v7`/`v8`/`v9`/`v10`、拒绝未知 `aw.skill-eval.*` 能力 ID 并递归拒绝 JSON `$schema` 标记）、`role-boundary`（`spawn-subagent` 角色边界公共契约，与 Linux Node 24 integration CI 同源）与 `shipped-catalog`（官方 `packages/cli/plugins-dist` 8 平台能力矩阵与 `agent-subagent` v8 投影资格）。
- `cross-plugin-runtime`（`X01`–`X04` 隔离内建门禁）：脱离 provider（`dev-workflow`）单装 consumer（`agent-skill-toolkit`）验证普通文件 SHA-256（含 `reflect-agent-skill/references/feedback-backlog.md` 与 `reflect-agent-skill/scripts/backlog.mjs` 实跑 `locate --json` / `add --dry-run --json` 零落盘）与删除确认/重装；孤立构建副本实跑生产 `inspectBuildCache` 验证仅改 provider 源字节使 `cacheable: true` 输入摘要失效（恢复原字节重命中）；缺失源导出同时拒绝 `dev catalog build` 与 `dev review prepare` 且零产出，修复导出后重试落盘 v1（同步校验 `data.sourceBindingPath` 与 `data.skills[].skill/state/finalPath/evidencePath`，及向已存在 `--out` 目录调用 `dev review prepare` 以退出码 `2` `unsafeOutput` 拒绝）、仅改源字节再物化 v2；以及安装 `dev-workflow` 自动拉齐 `agent-skill-toolkit` → `agent-content-toolkit` 依赖闭环、无 `--yes` 阻断、单根卸载清理全部孤儿且保留 foreign 哨兵、显式声明 `agent-skill-toolkit` 独立根后移除 `dev-workflow` 仍逐字节保留 `agent-skill-toolkit`（含跨插件导入协议与 `backlog.mjs`）与共享 `agent-content-toolkit`（`plugin status` `allSatisfied: true`）并最终清净收尾。
- `pack`（校验 5 包 tarball 内容、7 边内部依赖绑定与单向隔离安装视图下的 `aw`/`aw dev eval`/`aw-skill-eval` bin 及 ESM import 闭包；Windows 额外构造对应架构的 `aw-windows-job-win32-<arch>` 平台 helper tarball）、`authoring`（外部全新 Workspace v1 全链路）、`plugin-scripts`（插件脚本 staging 闭包）、`publish-catalog`（本地裸 Git 远端发布/拉取与 CI-First 消费）与 `perf-gate`（进程生命周期 + 18 项跨作用域/冷启动预算 + fast unit 墙钟门禁）。

### How to get to it (user POV)

- 维护者在变更核心包、构建/打包链路、跨插件 `runtimeExports`/缓存、官方插件、插件脚本、Catalog 发布或性能敏感路径后，按改动域串行触发对应交付门禁验证发布就绪度。

### Driving it with `verify-aw.mjs delivery`

- **驱动步骤**：`node scripts/verify-aw.mjs delivery --gates <csv>`（默认 `dist,runtime-owner`；全部 11 项详见 `references/extended-gates.md`）。
- **可观察通过终态**：所选门禁全部退出码 `0`，逐门禁 stdout/stderr 日志与 `delivery/delivery.json`（含 `cross-plugin-runtime/cross-plugin-runtime.json`）完整落盘。
- **证据采集**：`<evidence-dir>/delivery/<gate>.stdout.log`、`<gate>.stderr.log`、`delivery.json`、`cross-plugin-runtime.json` 及 `summary.json`。
- **安全负例**：通过 `--cli-entry` 临时故障垫片在 `cross-plugin-runtime` 的 `X03a2` 缺失导出失败时泄漏创建 `--out` 目录，或在 `X04k` 移除 `dev-workflow` 时误删独立根 `agent-skill-toolkit` 所共享的 `agent-content/SKILL.md`，`verify-aw.mjs delivery --gates cross-plugin-runtime` 均须以退出码 `1` 报红并保留失败日志。

### Gotchas

- 所有交付门禁共享 `.release/cache/build.lock` 与 `dist` 产物，必须**串行执行**，禁止并发触发多个 `delivery` 或 `pnpm build`。
- POSIX 环境下，调用 `<repo>/scripts/test/run-vitest.mjs` 或 `<repo>/scripts/perf/run-perf-gate.mjs` 的门禁会通过 `<repo>/scripts/perf/process-tree.mjs` 执行 `ps` 进程表查询以核验子进程树回收；受限沙箱若禁止 `ps` 会导致门禁失败，执行前须确保环境允许 POSIX 进程表检查权限。
- 离线 A/B 对比（`pnpm perf:compare`）属于基准评审入口，应按 `dev-benchmark` 流程执行而非混入普通 `delivery` 门禁。
- 单插件多平台运行包与静态源码运行时闭包批量校验经 `pnpm plugin:check-skills (--plugin <name> | --all)` 独立执行（需新鲜构建，故未并入免构建 `static` 门禁，详见 `references/extended-gates.md`）。

---

## 6. 官方子代理内建 ACP 与 Adapter v8 运行面

- **契约来源**：`<repo>/plugins/agent-subagent/docs/protocol.md`、`<repo>/plugins/agent-subagent/docs/runtime.md`、`<repo>/plugins/agent-subagent/docs/acp.md`、`<repo>/plugins/agent-subagent/docs/pi.md`、`<repo>/plugins/agent-subagent/docs/codex.md`、`<repo>/plugins/agent-subagent/docs/configuration.md`、`<repo>/plugins/agent-subagent/docs/agent-guide.md`、`<repo>/docs/reference/managed-commands.md`
- **维护触发**：`aw.subagent-adapter.v8` JSONL 帧契约、内建 `adapter: "pi"`（`pi-v8.mjs` / `pi-arguments.mjs` / `pi-communication-extension.mjs` 的无 `permissionMode` schema、可见文本过滤、发提示前思考档位实态核对、扩展桥双向通信与按 `binding.turnId` 零费用只读离线回拉）、Codex `codexServiceTier`（4 预设 + 自定义、`config.service_tier` 透传、与 `-c service_tier` 冲突阻断）及 Codex `turn.error` / JSON-RPC 凭据脱敏失败诊断、AW 网络代理策略（`AW_HOME/network-proxy.json` / `AW_COMMAND_PROXY_HOME` 经 `resolveAdapterEnvironment` 注入 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY`、按代理模式直连清理与适配器/自省输出凭据脱敏）、`agent-subagent` 全局 `modelProfiles`（具体度按字段叠加）与候选/画像 `minEffort`/`maxEffort` 统一强度上下限（两步钳位与 `introspectionEffortBoundsClamped` 诊断）、`merge` 在线能力优先与旧代折叠（`--include-legacy`）、单值 `"none"`/`"unknown"` 文本消歧、`run` 对权威静态 `efforts`（`modelsPolicy: "override"`、ACP `acpInspectMode: "static"` 或显式空 `efforts: []`）的 `reasoningEffortUnsupported`（退出码 `2`）fail-closed 前检、`config-suggestions`（`executor-model-profile`/`executor-effort`/`executor-efforts` 及单次预算门禁）、7 动词（`run`/`wait`/`read`/`stop`/`list`/`send`/`inspect`）参数/CLI 参数错误自愈（单行紧凑 `Usage`、解析期未知选项唯一近邻提示 `Did you mean ...?` 及跨子命令仅词元匹配）/可重复 `--instructions-file`/默认通信/`--no-interactive`/`awaitingParent` 自动唤醒/极简回执与导出保内联/退出码、`inspect` 头部公共强度折叠、15s 单次自省超时自动重探一次 / 30s 总预算 2 次封顶 / 取消不重试、`~/.aw-subagent` 耐久分文件存储布局（`binding.json`/`draft.md`/`answer.md`/`final.json`/`recovery.json`/`recovered.md`/`events/`）、`subagentRetentionHours` 默认值（`72`）、双权限切分（`subagent-read`/`subagent-control`）、本机 `generic` 外部子代理与 `skill.managed-commands` 离线降级或内建 `acp` 9 预设与 `adapter: "plugin"` 联动变更。

### Sub-features

- **Part A（零宿主 CLI 恒可离线运行）**：
  - 核验官方 `staged/agent-subagent` 制品摘要、内建 `commands/scripts/adapters/acp-v8.mjs` 入口与全部 9 个 `acpPreset` 预设（`agy`/`opencode`/`copilot`/`grok`/`gemini`/`kimi`/`qwen`/`kiro`/`custom`），并直接驱动真实内建 ACP Adapter v8 JSONL 协议（`introspect` 模型探测、`start` `binding → ready → draft → answer → closing → result` 且不泄露 `agent_thought_chunk`、`recover` 返回 `recoveryUnsupported`）。
  - **内建 `adapter: "pi"` 与 Codex `codexServiceTier`/脱敏失败诊断离线协议验证（`V04b`、`V05d`–`V05j`）**：核验 staged `agent-subagent` 打包 `pi-v8.mjs`/`pi-arguments.mjs`/`pi-communication-extension.mjs`/`codex-v8.mjs`，`pi` schema 省略 `permissionMode`，`codex` schema 暴露 `codexServiceTier` 4 预设（`default`/`fast`/`flex`/`ultrafast`）；经跨 OS 离线 `pi` 响应器直驱 staged `pi-v8.mjs` 验证 `start` 完整帧序列（`sessionId`/`turnId` 绑定、过滤 `thinking_delta`/`thinking` 零泄露、`answer` 可见正文与 `completed` 终态）、不支持思考档位发提示前 fail-closed 报 `reasoningEffortUnsupported`（`generationStarted: false`、零 `prompt` 提交）、按 `binding.turnId` 精确回拉 `recovered` 可见正文，以及 `--no-session` 显式报 `recoveryUnsupported`；经跨 OS 离线 `codex` app-server 响应器直驱 staged `codex-v8.mjs` 验证 `codex.serviceTier: "fast"` 仅写入 `thread/start.params.config.service_tier`（无顶层 `serviceTier`）、与 `-c service_tier="flex"` 并用时启动前报 `adapterArgumentConflict`（零启动后端），以及 `turn.error` 保留安全错误标签与附加细节同时脱敏 Bearer/环境凭据。
  - 官方 `staged/agent-subagent` 在本机 `--target generic` 下的平台级托管命令与全生命周期验证（`V06a`–`V09d3`）：零配置安装折叠为纯原生 Skill 且物化 `.aw/runtime-config/generic.json`、`command show staged/agent-subagent --json` 报告 `runtimeConfigPlatforms` 含 `generic`、跳过结构化权限投影、`subagentRetentionHours` 默认 `72` 与 `plugin guide` 核验；安装独立 `kind: "command"` Adapter v8 探针（`probe-local/probe-v8-adapter`）；通过 `--platform generic` 配置 `subagentCommands` 与 `native` 静态模型规则（含 `reason`）并应用，验证 `spawn-subagent` 参考文件（`executor-selection.md` / `external-execution.md` / `communication.md`）展开 `aw command run staged/agent-subagent/generic --`（零 `{{aw.command}}`、零 `agents/openai.yaml`）、`SKILL.md` 渲染 `native` 静态规则、`subagentRetentionHours` 单独修改刷新快照并生成新 `revision`；通过 `aw command run staged/agent-subagent/generic --` 实跑全部 7 动词（`inspect`/`run`/`wait`/`send`/`read`/`stop`/`list`）并核对磁盘 `owner.json` 与 `current.json` 记录 `installedIdentity.platform === "generic"`；在 `V09b10`–`V09b13` 经真实 `aw proxy set --url-stdin`（带凭据与 `noProxy`）→ `aw command run staged/agent-subagent/generic -- run --executor acp-offline` 实测 `AW_HOME/network-proxy.json` 自动注入子进程 `HTTPS_PROXY`/`https_proxy`/`NO_PROXY`、输出与磁盘 `answer.md` 零凭据泄漏，随后 `aw proxy unset --all` 验证停止注入；同沙箱安装 `staged/agent-explore --target generic` 验证候选池（含 `minEffort`/`maxEffort`）完整保留外部执行器与 `scope: strict`；在已配外部执行器下执行离线 `aw dev skill export --platform generic` 验证 `staged/agent-subagent` 与 `staged/agent-explore` 退出 `0`、零 `{{aw.command}}`、保留 `native` 规则、剥离外部项（受损 `strict` 池降级 `prefer`），同时 `staged/web-feedback` 仍以 `commandReferenceInvalid` 非零失败且零落盘。
  - **全局 `modelProfiles`、统一强度上下限钳位、自省路由矩阵、静态 `efforts` 前检与 `config-suggestions` 全部强度 provider（`V09e1a`–`V09e12`）**：配置通配（`matrix-*`）与精确（`matrix-alpha`）全局 `modelProfiles` 并验证投影到 `spawn-subagent` 的 `executor-selection.md`；驱动 `routing-matrix` 探针核验 `inspect --json` 与文本输出的按具体度逐字段叠加、`balanced` 两步钳位（`effort_bounds=medium..high`、`tier_efforts` 钳位至 `medium..high` 及越界钳位警告 `introspectionEffortBoundsClamped`）、`merge` 在线菜单优先于静态回退、默认旧代折叠（`legacy_models: matrix-legacy`）与 `--include-legacy` 展开（及 `--all --include-legacy` 退 `2` `argumentsInvalid`）、单值字面强度 `[efforts="none"]`/`[efforts="unknown"]` 与状态标签 `[efforts=none]`/`[efforts=unknown]` 消歧；实测 `run` 对 `modelsPolicy: "override"`、ACP `acpInspectMode: "static"` 及 `merge` 显式空 `efforts: []` 拒绝越界 `--reasoning-effort`（`reasoningEffortUnsupported` 退出码 `2`），同时放行合法静态强度与 `merge` 非空回退外的在线强度；并直接驱动 staged `<repo>/plugins/agent-subagent/scripts/config-suggestions.mjs` 验证 `executor-model-profile`（`unset`/`set`/嵌套强度 `children`/`recommendedHints`）、`executor-effort` 标量菜单与 `executor-efforts` 集合菜单。
- **Part B（本机存在任一受支持原生宿主 CLI 时零凭据离线运行；缺宿主 CLI 时如实记 `verified-unreachable`）**：
  - 复用 Part A 已安装的 `probe-local/probe-v8-adapter`，安装 `staged/agent-subagent` 到自动检测（或 `--native-target` 指定）的真实原生平台，核验 7 条公开路由物化且 `runtimeConfigPlatforms` 同时保留 `generic` 与原生目标、已移除 `start`/`message` 路由报 `commandRouteNotFound`（退出码 `2`）、`run --help` 暴露 `--no-interactive`，并在 `codex`/`claude` 平台核验双权限切分（`subagent-read` 4 条读前缀 + `subagent-control` 3 条控制前缀）；并在 `V25a`–`V25d` 实测原生平台向运行中的 `generic` 任务执行 `send` 报 `platformMismatch`（退出码 `1`）。
  - 通过独立夹具 `adapter: "plugin"` 与内建 `adapter: "acp"` 联动配置，覆盖全部 7 动词与新契约：`inspect`（离线表 + 探针 JSON + 内建 ACP JSON + 头部折叠 `efforts:`/`tier_efforts:` 文本）、**自省超时弹性与 `config-suggestions` 真实子进程预算门禁**（`V14e` 15s 单次超时后自动重探一次成功且尝试计数 `=2`、`V14f` 持续超时在 30s 总预算内恰止于 `2` 次并返回恢复建议、`V14g` 运行中 `SIGTERM` 立即中止并回收探针进程且计数 `=1` 零重试、`V14h1`–`V14h3` 直接驱动 staged `<repo>/plugins/agent-subagent/scripts/config-suggestions.mjs` 验证 `backendTimeout` 保留脱敏原因与恢复建议且绝不重试、`envFrom` 凭据脱敏、严守调用方 `deadlineAt` 与已过期 `deadlineAt` 零启动探针）、**CLI 参数错误自愈**（`V15a` 拒绝已退役 `--interactive` 返回 `argumentsInvalid` 退出码 `2` 并附单行 `Usage: run (` 且不反向建议 `--no-interactive`、`V15c` 拼错选项 `--executr` 提示唯一近邻 `Did you mean --executor?`、`V15d1` 跨动词 `list --all` 仅按词元匹配提示 `--all-workspaces`、`V15d2` 跨动词 `read --timeout-ms` 无词元匹配时不给模糊提示）及 `communication: false` 静默关桥、`run --wait-ms 600000 --output-file` 耐久落盘（`aw8-`、`0600` `answer.md` 与镜像、`binding.json`、`final.json` schema 8）与导出保内联 / 异步极简 `run <handle> state=starting` / `wait` 单句柄省略 `mode=any` 及 `--inline-bytes 0` 关闭内联、可重复 `--instructions-file` 按序合成（`V16f`）与 `--resume` 搭配 `--instructions-file` 拒收（`V16g`，`argumentsInvalid` 退出码 `2`）、紧凑 `list`、`read`（`--meta`、多字节 UTF-8 边界回退拼接、非法中间偏移 `offsetInvalid` 退出码 `2` 与显式 `--output-file` 非内联导出）、终态 `send` 阻断（`runEnded` 退出码 `1`）、`read --recover`（已有答案 `already_complete` 不调用适配器 → 模拟断连回拉逐字节复原 → 重复调用严格幂等零二次拉取）、`stop`、异步 `run --resume`（`prev_execution`）+ `wait --mode all` + 历史 `--execution` 读取 + macOS `/tmp` 符号链接导出、默认开启通信（`V23a`–`V23h`：活进程 `send`、`wait --since` 非破坏重放、`events/` 与 `draft.md` 留存，以及子代理经 `message.mjs` `send`+`receive` 阻塞等待时 `run --wait-ms N` 与 `wait --mode all` 无需 `--since` 自动以 `awaiting_parent=true` 唤醒并经 `send` 补料收敛），以及内建 `adapter: "acp"` 端到端 `run`、`read --recover`（`recoveryUnsupported`）与 ACP v2 第二轮实际掉线磁盘终态（`V24d`–`V24f`：`failed/backendExited`、`answer: missing`、无残留 `draft.md`/`answer.md` 且保留首轮 `0600` 外部镜像）。

### How to get to it (user POV)

- 用户在隔离工作区安装官方 `agent-subagent`（及按需安装独立 `kind: "command"` Adapter v8 扩展插件），通过 `subagentCommands` 配置内建 `acp` 与第三方 `plugin` 执行器，使用 7 个正交动词通过 `aw command run <source>/agent-subagent/<platform> -- <verb>` 执行、显式等待（`run --wait-ms N`/`wait` 遇阻自动返回 `awaiting_parent=true`；外部 `send` 仅异步入队无自动唤醒须紧接 `wait`）、分段读取、恢复、续跑与交互。

### Driving it with `verify-aw.mjs subagent-v8`

- **驱动步骤**：`node scripts/verify-aw.mjs subagent-v8 --format text`（强制指定原生宿主用 `--native-target <platform>`；无原生宿主 CLI 时要求以退出码 `3` 阻塞而非标 `verified-unreachable` 时加 `--require-native-host`）。
- **可观察通过终态**：
  - `V01`–`V09e12`（Part A，61 条记录步骤 + `V04`/`V04b` 内联断言，无 `V03`）：`staged/agent-subagent` 制品、9 个内建 ACP 预设、内建 Pi 无 `permissionMode` schema 与 Codex `codexServiceTier` 4 预设完整，ACP（`V05a`–`V05c`）、Pi（`V05d`–`V05g`）与 Codex `codexServiceTier`/冲突/脱敏失败诊断（`V05h`–`V05j`）协议帧契约全过；`staged/agent-subagent` 本机 `--target generic` 平台级命令快照、配置覆盖、`native` 静态规则、`subagentRetentionHours` 新 revision 刷新、`aw command run staged/agent-subagent/generic --` 7 动词耐久运行（`installedIdentity.platform === "generic"`）、`V09b10`–`V09b13` AW 网络代理注入/凭据脱敏与 `proxy unset --all` 清理、`staged/agent-explore` 候选池对称与离线 `dev skill export` 纯原生降级 / `web-feedback` `commandReferenceInvalid` 拒绝，以及 `V09e1a`–`V09e12` 全局 `modelProfiles` 具体度叠加与两步钳位、`merge` 在线优先、旧代折叠/`--include-legacy`、`"none"`/`"unknown"` 文本消歧、`run` 权威静态 `efforts` 前检与 `config-suggestions` `executor-model-profile`/`executor-effort`/`executor-efforts` 全部通过。
  - `V10`–`V25d`（Part B，66 条记录步骤，总 127 步）：真实原生平台 `agent-subagent` 安装与双平台快照共存（`codex`/`claude` 双权限切分完整）、已移除 `start`/`message` 路由报 `commandRouteNotFound`（退出码 `2`）、`inspect` 15s 重探/30s 2 次封顶/SIGTERM 取消不重试与 `config-suggestions` 预算门禁（`V14e`–`V14h3`）、CLI 参数错误自愈（`V15a`/`V15c`/`V15d1`/`V15d2`）、7 动词、可重复 `--instructions-file`、默认通信/遇阻唤醒/极简回执/导出保内联/头部折叠/恢复幂等/续跑/内建 ACP 联动、ACP v2 第二轮掉线磁盘终态与首轮镜像保留，以及原生平台向 `generic` 运行任务 `send` 报 `platformMismatch`（`V25a`–`V25d`）全部通过；无原生宿主 CLI 时 `partB.status === "verified-unreachable"` 且不伪造宿主。
- **证据采集**：`<evidence-dir>/subagent-v8/V01-*.log` 至 `V25d-*.log`、`subagent-v8.json` 与 `summary.json`。
- **安全负例**：通过 `--cli-entry` 临时故障垫片在 `V09e6` 放行 `override` 静态强度越界（退出码 `0`）、`V20b` 篡改 `recovered.md` 字节、`V18e` 放行中间字节偏移（退出码 `0`）或在 `V24f` 破坏首轮外部镜像 `acp-drop-turn1-mirror.md`，`verify-aw.mjs subagent-v8` 必须以退出码 `1` 报红并保留失败证据。

### Gotchas

- `agent-subagent` 在本机 `--target generic` 下已支持平台级快照与 `aw command run <source>/agent-subagent/generic --`（跳过宿主审批投影）；无 AW 环境的离线导出 `aw dev skill export --platform generic` 会根据 `skill.managed-commands: unsupported` 自动剥离外部执行器降级为纯原生 Skill。严禁通过伪造假宿主二进制绕过 Part B 原生发现。
- 在隔离 `CODEX_HOME` 下使用真实 `codex` 安装项目级插件时，必须在隔离 `CODEX_HOME/config.toml` 中为临时项目写入 `[projects."<path>"] trust_level = "trusted"`（无需 `auth.json` 与网络），否则 `codex` 会因项目未受信任报 `scopeActivation: "disabled"`。
- 取消期在途投递证据保留（`83350b2c2`）、周期进程观测连续 3 次瞬态失败容忍（`6b7fb768a`，`processObservationFailed` / `runObservationFailed`）、`workerLost` 假唤醒与切轮崩溃防回拉旧轮次竞态（`775fc078c`）、启动期暂停子侧通信桥延迟激活与适配器退出同步关桥（`665711273`，`createChildBridge({ startPaused: true })`）、终态 `owner.json` 两步读序与并发列表重排截断（`cb7a24e28`）、Windows 过期 `stopRun` 两阶段进程树清理与 POSIX/终态回执边界（`5a662ce8f`）、死 worker 空进程表 `stopRun` `processLaunchStarted` 防误报守卫（`1c291c6ae`）、`render-fragments.mjs` 跨插件候选池 `fallbackPoolKey` 回退与 `dev-workflow` `adversarialReviewPool` 物理隔离（`0d64dce52`）以及 Antigravity 顶层 `swarm` 原生调度/唤醒（仅具自动通知的原生通道等宿主响应式唤醒）/板面隔离（`ce9e85953`）/逃生指令（`<repo>/plugins/agent-subagent/shared/skill-sections.md`）分别由 `pnpm plugin:test:built agent-subagent`（`subagent-bridge-v8.test.mjs`、`subagent-integration-communication.test.mjs`、`subagent-platform-failures.test.mjs`、`subagent-storage.test.mjs`、`subagent-integration-recovery.test.mjs`、`subagent-artifacts.test.mjs`、`render-fragments.test.mjs`）、`pnpm plugin:test:built dev-workflow`（`bundle-contract.test.mjs` 核对静态物化、候选池与体量，`decision-log.test.mjs` 和 `backlog.test.mjs` 分别实跑决策台账与反馈账本）、`<repo>/packages/cli/tests/integration/agent-subagent-composition.test.ts`、形式化技能 `verify-formal-subagent-v8`（`255dd822d`）及 `delivery --gates role-boundary` 锁定；Windows 进程表快照复用保护与白名单故障诊断（`e8101c860`）由 Windows 原生测试与 Windows Job 资格覆盖；本子命令聚焦 Adapter v8 协议与耐久运行面，**不覆盖真实在线 LLM 后端的远端 `thread/read`、付费模型调用或 Windows 原生 ACL/Job 运行面**，涉及这些范围时按 `references/extended-gates.md` 实跑或标为 `verified-unreachable`。

---

## 7. 官方 web-feedback generic 托管命令与批注运行面

- **契约来源**：`<repo>/plugins/web-feedback/skills/web-feedback/SKILL.md`、`<repo>/plugins/web-feedback/skills/web-feedback/references/runtime-and-schema.md`、`<repo>/docs/reference/managed-commands.md`
- **维护触发**：`web-feedback` 5 组托管命令路由（`pack`/`overlay-path`/`receiver start|status|wait|extend|stop`/`ingest`/`extension export`）、`pack --choices` 细项偏好与 `invalidChoices`、`--help --json`/退出码（`0`/`1`/`2`）、离线单页/多候选打包格式与 `overlay/src` 模块化构建产物 `commands/assets/overlay.js`、MV3 扩展导出与 `.wf-extension-meta.json` 归属保护、本地回环接收器 HTTP 路由（`GET /health`、`GET /s/<token>/`、`POST /batches`、`POST /extend`、`POST /stop`、CORS/Fetch Metadata `403`、`session.json` 停机清 `token`/`launchToken`）、`receiver start --serve <packed.html> [--open]` 免配对托管预览与提交专用 token 权限隔离、只读异步等待 `receiver wait [--cursor <v1:...>] [--timeout-ms <ms>]`、只读批次存储布局与 `schemaVersion: 1/2` 协议（`batches/batch-NNN.json|md`、`choices`/`choiceAnswers`、`styleTweaks`/`textOverride`、`move` 目标、`unsupportedSchemaVersion`、`attachments/`、`.wf-batch-keys/`、`verdictSemantics: "feedback-only"`、URL 脱敏）或 `generic` 托管命令与 `dev skill export --platform generic` 拒绝规则变更。

### Sub-features

- 官方 `staged/web-feedback` 在隔离 `--target generic` 下的离线部署：`SKILL.md` 中 `{{aw.command}}` 展开为 `aw command run staged/web-feedback --`（零未展开占位符）、跳过 `platforms/generic/permission-ownership`、`plugin guide` 与 `plugin status` `allSatisfied: true`。
- 通过真实 `aw command run staged/web-feedback -- ...` 验证 5 组托管命令：
  - `pack --help --json` 与 `overlay-path --json`（指向已安装命令包内的 `overlay.js`）。
  - `pack` 单页（`--input`）、多候选全屏对比壳（`--candidate` + `--selection-mode multi` + `--revision`）、未闭合 HTML 负向拒绝（`invalidHtmlInput`，零落盘）、带 `--choices`（含 `candidateId` 与 `whenCandidate` 条件联动）的多候选打包（验证 `choiceCount: 2` 与外层 `<script>window.__WF_BOOTSTRAP__`），以及单页误用 `whenCandidate` 的负向拒绝（退 `2` `invalidChoices`，零落盘）。
  - `extension export` 生成全部 5 项 MV3 资产与 `.wf-extension-meta.json`、二次刷新逐字节保留 foreign 文件，以及未归属同名文件冲突拒绝（`extensionOutputConflict`）。
  - `receiver start`（绑定 `127.0.0.1` + `pairCode`）、同目录二次启动拒绝（`receiverAlreadyRunning`）、`receiver status`（只读不刷新 `expiresAt`）、`receiver extend`（延后 `expiresAt`）、真实本地 HTTP `POST /batches`（拒绝跨站 `Origin` `403 invalidOrigin`、兼容 `schemaVersion: 1` 带 1×1 PNG 附件落盘 `batch-001.json|md` 与 `attachments/`、零 base64、URL query/敏感 hash 脱敏、`verdictSemantics: "feedback-only"`、绝不生成 `verdict.md`、同 `idempotencyKey` 幂等去重返回 `200 deduplicated: true`），以及 `receiver stop`（清 `session.json` `token`、逐字节保留 `batch-001`、二次 `stop` 幂等）。
  - `ingest --stdin` 落盘 `batch-002`（v1 兼容）、`ingest --file` 幂等去重及同 key 改载荷报 `idempotencyConflict`。
  - **本地托管免配对预览、只读异步等待与 `schemaVersion: 2` 协议闭环（`W07d1`–`W07j3`）**：拒绝无 `--serve` 的 `--open`（退 `2` `invalidArguments`）与非 `pack` 原 HTML 的 `--serve`（退 `2` `invalidServeInput`）；`receiver start --serve <compare-choices.html>` 返回 `previewUrl`（`/s/<64-hex>/`）、`cursor: "v1:1-2"`、`opened: false` 且原 HTML 磁盘 SHA-256 逐字节不变（不含注入脚本标签与 token）；`GET /s/<token>/` 拦截 `Sec-Fetch-Site: cross-site`（`403 invalidOrigin`）与错误 launch token（`404 notFound`），合法响应含 `Cache-Control: no-store` 与区别于会话 token 的提交专用 `window.__WF_AUTO_PAIR__`，且提交专用 token 调 `POST /stop` 被拒（`401 unauthorized`）；`receiver wait` 覆盖 `--timeout-ms 0` 非破坏超时、非法游标退 `2`、同源自动配对 `POST /batches` 提交完整 `schemaVersion: 2` 载荷（`choices`/`choiceAnswers` 含 `whenCandidate`、元素 `styleTweaks`+`textOverride`、零改写 DOM `move` `element-to-element` 目标）并实时唤醒 `status: "batch"`（`batch-003`、`choiceAnswerCount: 2`、`annotationCount: 2`、`cursor: "v1:1-3"`，核验磁盘 JSON 与 Markdown 渲染 `## 细项偏好`、`样式微调`、`文案改字` 与 `移动关系 放到前面`），以及 `receiver stop` 清除 `token` 及 `launchToken` 并实时唤醒 `status: "stopped"`（`reason: "user-stop"`）；随后经 `ingest --stdin` 负向拦截 `schemaVersion: 3`（退 `2` `unsupportedSchemaVersion`）、隐藏 `whenCandidate` 维度提交（退 `2` `invalidPayload`）与 `styleTweaks` 附着在 `move` 目标互斥冲突（退 `2` `invalidPayload`，零 `batch-004` 落盘）。
- `dev skill export staged/web-feedback --platform generic` 报 `commandReferenceInvalid` 且零产出；普通 `plugin remove` 删除用户 `SKILL.md` 同时保留共享命令包，显式 `aw command package remove` 删净后 `command show` 报 `commandNotFound`。

### How to get to it (user POV)

- 用户在隔离工作区或个人环境启用 `generic`（或任意原生宿主）并安装官方 `web-feedback`，直接通过展开后的 `aw command run <source>/web-feedback -- <pack|overlay-path|receiver|ingest|extension>` 打包离线单页/对比页（含 `--choices` 细项偏好）、导出 Chrome MV3 扩展、启停 `127.0.0.1` 回环接收器（含 `--serve` 免配对托管预览与 `receiver wait` 异步等待）并落盘 `schemaVersion: 1/2` 只读反馈批次。

### Driving it with `verify-aw.mjs web-feedback`

- **驱动步骤**：`node scripts/verify-aw.mjs web-feedback --format text`（零浏览器、零公网；真实 Chromium 17 场景交互烟测另见 `references/extended-gates.md`）。
- **可观察通过终态**：`W01a`–`W09d` 共 50 步全过（含 `W04d`–`W04e` `pack --choices` 正负例、`W07d1`–`W07i1` 本地托管预览与 `schemaVersion: 2` 异步等待唤醒、`W07j1`–`W07j3` `unsupportedSchemaVersion` / 隐藏 `whenCandidate` / `styleTweaks`+`move` 互斥负向拦截）；`receiver` 停机且无遗留后台进程、`session.json` 清净 `token` 与 `launchToken`、原打包 HTML 与 `batches/batch-001.json` 停机前后 SHA-256 逐字节一致、`verdict.md` 不存在、清理后 `evidencePersistedAfterCleanup: true`。
- **证据采集**：`<evidence-dir>/web-feedback/W01a-*.log` 至 `W09d-*.log`、`web-feedback.json` 与 `summary.json`。
- **安全负例**：通过 `--cli-entry` 临时故障垫片注入“`W07j1` 放行 `schemaVersion: 3` 伪造退出码 `0`”、“`W07h` `receiver wait` 伪造 `timeout` 不唤醒 `batch-003`”或“`W06f1` `receiver stop` 后 `chmod` 并篡改 `batches/batch-001.json`”，`verify-aw.mjs web-feedback` 均须以退出码 `1` 报红并保留失败证据且回收接收器。

### Gotchas

- `web-feedback` 落盘的 `batches/batch-NNN.json` 与 `batch-NNN.md` 均以只读权限（`0444`）写入防误覆写；负例篡改脚本或人工清理测试夹具时需注意权限位。
- 本子命令覆盖真实安装的 CLI 托管命令、v1/v2 协议与 `127.0.0.1` 回环接收器，**不启动浏览器验证 DOM 浮层/Shadow DOM/CSP/弹层拾取/样式改字预览/拖拽/窄屏布局**；改动 `<repo>/plugins/web-feedback/overlay/src/`（经 `<repo>/plugins/web-feedback/scripts/build-overlay.mjs` 构建为 `<repo>/plugins/web-feedback/commands/assets/overlay.js`）、MV3 扩展 UI 或 `pack.mjs` 前端壳时，须另跑 `<repo>/plugins/web-feedback/scripts/browser-smoke.mjs`（17 场景，需本机安装 `agent-browser` 与 Chromium，详见 `references/extended-gates.md`）。`waitForBatch` 虚拟时钟紧预算边界矩阵（探测停顿、超时防泄漏与收尾竞态，`d662fdd4b`）由 `pnpm plugin:test:built web-feedback`（`<repo>/plugins/web-feedback/scripts/receiver.test.mjs`）覆盖。

---

## 8. Skill Eval 物化、透传与独立 `aw-skill-eval` CLI 运行面

- **契约来源**：`<repo>/docs/reference/review-and-eval.md`、`<repo>/docs/reference/cli.md`、`<repo>/docs/maintainers/architecture/review-eval.md`、`<repo>/packages/cli/src/commands/{skill-eval,eval-forward}.ts`、`<repo>/packages/agent-skill-eval/src/bin.ts`
- **维护触发**：`aw dev eval`（`materialize` 合同与 12 条透传子命令，含 `runs`、`compare`、`status`、`pricing`）、盲评导出与揭盲 `report --breakdown` 双侧符号检验、ITT 主口径/常规报告 `cellLabels` 白话标签与 usage 分账、多轮交互、ACP 凭据与零工具纵深隔离（`agy` / OpenCode / Copilot）、`claude` 隔离与零工具准入、超时错误码拆分（`judgeTimedOut`/`simulatorTimedOut`/`compareTimedOut`）、`config set-*/unset` 原子写盘/损坏保护/非 `aw.eval-config.v1` 拒探与嵌套字段路径脱敏报错、4 档确定性分档（`--tier`/`targetTierMismatch`/`unknownTierTarget`）、无盘草案 `--plan -` / `--plan-base-dir` 脱敏路径校验与弱缓存估算、紧凑人话决策卡 `humanSummary`、预演 `effectiveEndpoint`/`effortUnset`/`--no-pricing-fetch`、20 次安全离线重评与 `--allow-partial`/`host-shared` 评判器边界、仓外默认 `--out` 与 `runs clean`、`run --resume` 严锁配置与 `doctor --probe` 隔离/错误边界、`aw-skill-eval-runner` 离线导出、`verify-eval-runtime-owner.mjs` 单向门禁或独立 `aw-skill-eval` CLI 变更。

### Sub-features

- `aw dev eval` 组帮助与同版透传（`E01`–`E01e`）：`dev eval materialize --help --json` 选项清单、`dev eval --help --json` 返回 schema 2 组帮助（列出 `materialize` 与 12 条 `passthroughExitCode: true` 透传子命令，含 `dev.eval.runs`）、`dev eval version --json` / `dev eval --version --json` / `dev eval --version` 绕过 AW 全局 `--version` 直接命中同版 `@lesliechan721/agent-skill-eval`（`aw.eval-cli.v2`、`aw.eval-cli.v3`、`aw.eval-cli.v4`、`aw.eval-cli.v5`、`aw.eval-cli.v6` 与 `aw.eval-cli.v7`）。
- 隔离物化、消融与安全拦截（`E02`–`E06`）：隔离 Catalog Workspace 的 `static` 模板物化与 `materializationDigest`、`executable-aw-home` + `--ablate-skill` 磁盘零 `SKILL.md` 残留且复制模板经 `aw command run` 实跑托管命令、敏感配置退出 `3`（`sensitiveConfigRejected`）零产出、已存在 `--out` 退出 `2`（`invalidArguments`）不破坏原模板。
- 独立 `aw-skill-eval` CLI 基础契约（`E07`–`E14`）：`--help` 列出含 `runs clean`、`compare`、`status`、`pricing sync` 和 `pricing show` 的 17 条公开命令；`cases validate --json` 校验最小套件、官方真实套件与 `stopPolicyMayCauseUnscored` 静态告警，非法套件退 `2`，且 `E09b` 对未知键返回 `field bogusKey (allowed: ...)` 合法键提示；空 `PATH` 隔离沙箱下 `doctor --json` 返回 6 个内置通道（无 Key 的 OpenCode 为 `strict/unknown`，未登录的 Copilot 为 `strict/missing`）、`drivers inspect acp/agy:fake` 返回单驱动、`acp/custom --no-config` 报不可用与 `host-shared`；`config show` 与 `run --dry-run --json` 零落盘预演；未知子命令退 `2`。
- 原子写预设、损坏保护与配置校验脱敏（`E15a`–`E15i2`）：经 `aw dev eval config set-target/set-judge/set-default-judge/unset` 写入分档目标与默认评判器，验证删除被 `defaultJudge` 引用的评判预设退出 `3`（`invalidConfig`），损坏 JSON 配置文件拒写退出 `3`（`invalidConfig`）且原文件逐字节不变，`E15i1` 对缺少 `schemaVersion: "aw.eval-config.v1"` 的外部 JSON 退出 `3`（`invalidConfig`）且不回显外来键名或密钥值，以及 `E15i2` 对合法 schema 内的非法嵌套字段定位 `targets.demo-target.materializationPlatform` 且不回显输入值。
- 确定性分档展开、单真相 `humanSummary`、预演端点/强度提醒、无盘 `--plan -` 预演与脱敏路径错误（`E16a`–`E16h2`）：`aw dev eval run --tier fast --dry-run` 校验 `targetResolutionSource: "cli-tier"`、`resolvedTargetTier: "fast"`、JSON `humanSummary` 与非 `--json` 文本输出逐字一致（零内部字段名泄漏）、显式 `--target` 错配套件 `targetTier` 发射非阻断 `targetTierMismatch` 告警、未配置档位 `--tier frontier` 退出 `2`（`unknownTierTarget`）零借档回退，未锁定强度目标（`E16e`）在 `--no-config --no-pricing-fetch --dry-run` 下返回非阻断 `effortUnset` 告警、`targets[0].effectiveEndpoint.channel` 脱敏披露与 `willFetchPricingCache: false`；`E16f`–`E16g` 校验 `--plan - --plan-base-dir <dir> --dry-run` 经 stdin 零落盘解析相对套件并输出 `humanSummary`，不带 `--dry-run` 的 `--plan -` 退出 `2`（`invalidArguments`）；`E16h1`–`E16h2` 校验 `--plan-base-dir` 传入符号链接或非目录父段时以退出码 `2`（`invalidArguments`）返回静态参数标签（`--plan-base-dir` symlink / `--plan-base-dir has a non-directory parent`）且零回显路径金丝雀。
- 20 次安全离线重评、部分运行 `--allow-partial` 与 `host-shared` 评判器边界（`E17a`–`E17e2`）：构造冻结 `<runDir>` 验证 20 条已完成试验安全离线重评满足自动放行（`autoAuthorizeLimit: 20`、`humanSummary` 与文本同源且关闭短路时不虚报自动跳过）、21 条触发 `invocationLimitExceeded` 取消自动放行、Claude `apiKeyHelper` 处于 `host-shared` 时发射 `scope: "judge"` 的 `hostSharedIsolation` 告警并取消自动放行，以及残缺冻结运行（缺 `attempt-2`）普通 `regrade --dry-run` 发阻断级 `incompleteFrozenRun`（`E17e1`）、加 `--allow-partial` 降级为警告 `missingFrozenTrial` 并将 `allowPartial` 记入 `blockingReasons`（`E17e2`）。
- Runner 离线导出与单向防回流门禁（`E18a`–`E18b`）：`aw dev eval materialize --plugin aw-skill-eval-runner --runtime-mode offline-export` 产出无 `{{aw.command}}` 占位符的独立 `SKILL.md`；`<repo>/scripts/verify-eval-runtime-owner.mjs` 退出 `0` 且证实 `packages/cli/src/` 仅 `commands/eval-forward.ts` 解析 `@lesliechan721/agent-skill-eval/bin`、`aw.skill-eval.v4`/`v5`/`v6`/`v7`/`v8`/`v9`/`v10` 能力完整及 `discover-cli-bin/{aw,aw-skill-eval}` 替身单源对账（`discoverCliStubs.verified === true`）。
- ACP 隔离（`E19`）验证 OpenCode 无 Key、Copilot 临时 Token 的 `strict/present` 与仅 JSONC 登录的 `host-shared/present`，并经预演核对 `~/.copilot/skills` 同名冲突。
- 多轮交互、ITT 口径与常规报告 `cellLabels` 白话标签（`E20`–`E21b`）在沙箱合成两例 `aw.eval-suite.v1`，用 `cases validate` 核对脚本分支和模拟用户零告警。验证 `workspace.git` 与 `git-state` 在预演中计为本地夹具、无外部副作用，缺少 Git 仓声明或写入 `.git/config` 均退 `2`。不安全模拟器即使传 `--allow-unrestricted-judge` 也退 `1` 且不建目录，安全预演核算轮次与模拟调用上限并要求确认。用本地 Pi 替身加 `--no-pricing-fetch` 跑 `scripted`（含显式变体 `label` `基线对照`/`候选方案`），从冻结轨迹核对首命中和默认答复；随后执行 `report <single>`（`E21b`）校验 `summary.primaryMetric === "itt"`、`cellLabels` 白话标签回传、双 cell `plannedCount === 1`/`completionRate === 1`/`ittPassRate` 与 `usage.{subject,userSimulator,grader}` 分账结构（并在后续 `E22` 确认 `--no-reveal` 纯盲 JSON 零泄漏该白话标签）。
- 单/跨运行 `compare` 与仓外默认缓存清理（`E22`–`E23b`）覆盖预演、双序位置偏差判平、三文件分离、同名目录同 cell 揭盲标签、可揭晓的 JSON 与 `--no-reveal` 纯盲 JSON；跨运行省略 `--out` 自动落仓外缓存并写 `.aw-eval-cache-owner.json`，经 `runs clean --older-than 0s --dry-run` 识别待清（零删盘）后再经 `runs clean --older-than 0s`（`E23b`）真实删除缓存目录且零误伤显式输出与源目录，重复 `--compare-id` 和复用已有输出目录均退 `2`。
- 离线定价、盲评/揭盲分层与双侧符号检验（`E24`–`E25b`）核对 `pricing show --no-config --json` 返回 `exists: false` 和 `overrideCount: 0`、`report <cmpDir> --no-reveal --breakdown suite --json` 以 `invalidArguments` 退出 `2`，以及揭盲 `report <cmpDir> --breakdown suite --json`（`E25b`）返回 `sources`（2 个来源）与 `breakdown`（`dimension: "suite"`、`key: "regrade-suite"`、`totalPairs: 1`、`validPairs: 1`、`ties: 1`、`netWinRate: 0`、`signTestPValue: null`）。
- 只读进度（`E26`）对已生成的运行和跨运行对比目录分别执行 `status <dir> --json`，核对完成状态、计数、错误分布、耗时和剩余时间，并比对调用前后的输出目录树、修改时间与文件摘要。
- 严锁 `--resume` 与 `doctor --probe` 隔离/错误边界（`E27a`–`E27d`）：对已完成冻结目录执行原计划 `run --resume --dry-run` 返回 `estimatedCalls.subjectTrials === 0`（`E27a`），篡改目标强度后的计划副本执行 `run --resume --dry-run` 必以 `resumeConfigMismatch` 退出 `2`（`E27b`）；`doctor --probe nonexistent-preset --no-config` 以 `unknownPreset` 退出 `2`（`E27c`）；仅存 host-shared Copilot 登录目录时 `doctor --probe acp/copilot:fake --no-config` 退出 `1`（`ok: false`、`toolRoundTripOk: false`、诊断指出 `isolated HOME` 要求，`E27d`）。

### How to get to it (user POV)

- 作者或评测维护者在隔离工作区通过 `aw dev eval` 统一入口完成同版版本核验、多平台模板物化/消融、分档预设写入与损坏防护、按档确定性展开与人话预演卡核算、离线重评、匿名对比、多轮交互、驱动隔离及 Runner 离线导出，并同时验证独立 `aw-skill-eval` CLI 与单向防回流门禁。

### Driving it with `verify-aw.mjs eval-surface`

- **驱动步骤**：`node scripts/verify-aw.mjs eval-surface --format text`（零公网、零付费模型调用、快查使用空 `PATH`，执行时仅开放本地替身与必要工具，POSIX 需 `ps` 权限，Windows 需 .NET Framework `csc.exe`）。
- **可观察通过终态**：`E01`–`E27d` 共 84 步全项通过；临时沙箱在 `finally` 精确清理且 `evidencePersistedAfterCleanup: true`。
- **证据采集**：`<evidence-dir>/eval-surface/E01-*.log` 至 `E27d-*.log`、`eval-surface.json` 与 `summary.json`。
- **安全负例**：通过 `--cli-entry` 临时故障垫片在 `E05` 放行含 `sensitive: true` 的 `--config`（伪造退出码 `0` 与 `status: "success"`）、在 `E16h2` 回显 `--plan-base-dir` 非目录父段路径金丝雀、在 `E23b` 伪造 `runs clean` 成功但保留过期目录或在 `E27b` 放行篡改计划后的 `--resume`（伪造退出码 `0`），`verify-aw.mjs eval-surface` 均须以退出码 `1` 报红并保留失败证据。

### Gotchas

- `aw dev eval materialize --out` 必须是不存在的新目录且不能位于 `workspaceRoot`、`cwd`、`AW_HOME` 或任何平台配置目录之内，否则启动前以 `invalidArguments` 拒绝。
- 本子命令覆盖离线模板物化、透传协议、预设读写与脱敏校验、分档预演、无盘 `--plan -` 预演与 `--plan-base-dir` 脱敏路径边界、常规报告 `cellLabels`、`runs clean` 预演与实删、重评安全边界、离线导出与单向门禁，**不驱动真实在线模型执行 `aw dev eval run` / `regrade` / `compare` 评测轮次**；`usage-cache` 历史弱缓存估算、普通 `run` 省略 `--out` 默认目录分配、原生 `claude` 与 `acp/agy` 禁工具纵深保护/运行期工具调用 `*SafetyInsufficient` 拦截（`ba1d4370c`）、跨平台路径与环境变量隔离校验（`a4233ee63`）、Windows `lstat ENOENT` 非目录父段与超长路径段边界（`c899e37fe`）、`judgeTimedOut`/`simulatorTimedOut`/`compareTimedOut` 超时错误码拆分与优先级（`c782788bb`）由 `packages/agent-skill-eval` 单元测试（`usage-cache.test.ts`、`cache-paths.test.ts`、`drivers.test.ts`、`compare.test.ts`、`preview.test.ts`、`pure.test.ts`、`timeout-diagnostics.test.ts`）覆盖；全仓 `aw.eval-suite.v1` 套件零告警与唯一性校验（`repo-suites.test.ts`）、包级 7 边发布闭包与完整 `aw-skill-eval-runner` 契约见 `delivery --gates dist,runtime-owner,pack`。

---

## 9. 本地 Web 控制台与 CLI 协议扩展运行面

- **契约来源**：`<repo>/docs/maintainers/architecture/web-ui.md`、`<repo>/docs/reference/cli.md`、`<repo>/docs/reference/manifest-and-config.md#插件多语言i18n`
- **维护触发**：`aw ui` 参数与非交互退出码、回环安全与 CSP、`GET /api/fs/list` 下线与项目路径解析、`GET/PUT /api/proxy` 与 `aw proxy show/set/unset`（`aw.network-proxy.v1`）、`POST /api/targets/host-config/{recover/preview,recover,reveal-folder}` 宿主配置恢复与无 shell 参数化打开目录路由、3 步优雅停服、`--dry-run` 预检、单层与多层原子 `plugin config patch --value-stdin`（`aw.plugin-config-multilayer-patch.v1`）、`--locale` 查询、`config schema` `presentation` 投影、有状态 `aw config profile` CLI（`list`/`show`/`diff`/`save`/`copy`/`update`/`edit`/`apply`/`delete`）与 `/api/profiles` 路由，或 `packages/web-ui/` 前端打包/交互/布局契约（`PluginsGridView` 卡片与 `GlobalDependencyGraph`、`PluginWorkspacePage`、`ConfigWorkspace` / `ConfigJsonEditor` / `InlineSuggestions`、`ProxyEditor`、`HostConfigRecoveryCard` / L2 恢复确认弹窗、`StartupAttentionModal`、`pluginDisplayNames` 映射与 `ProfilesView`）变更。

### Sub-features

- `aw ui` 入口退出边界：`aw ui --json` 退出 `2`（`invalidArguments`），非 TTY 环境未传 `--no-open` 退出 `3`（提示 `--no-open`），非法 `--port 0` 退出 `2`；保留 `cli-lifecycle` 的 `S20a`/`S20b` 裸 `aw` / `aw --json` 帮助退出 `0` 合同不变。
- CLI 通用协议扩展：`source add --dry-run` 与 `plugin install --dry-run` 零持久写入且 `--dry-run --yes` 互斥退 `2`；`plugin list/show/config schema --locale` 投影多语言文本与 `presentation.groups`，非法 `--locale BAD` 退 `2`；`plugin config patch --value-stdin` 覆盖单层原子多键写入含敏感字段（stdout/stderr 零原文回显，重叠 `set`/`unset` 退 `2`）与多层原子写入（`U05c2`–`U05c3`：`{ layers: { common, platforms: { generic } } }` 一次提交多配置层，与 `--platform` 混用退 `2`）；内置 `dev guide` 暴露 `aw.plugin-i18n.v1`、`aw.plugin-config-patch.v1` 与 `aw.cli-dry-run.v1`。
- 网络代理 CLI 闭环（`U05j1`–`U05j5`，`aw.network-proxy.v1`）：`aw proxy show` 初始为 `global.mode: "inherit"` 与空 `agents` → `aw proxy set --url-stdin` 写入含凭据 URL 并校验 `stdout`/`stderr` 零明文回显（脱敏为 `http://***@127.0.0.1:7890`）及磁盘 `AW_HOME/network-proxy.json` `0600` 权限 → `aw proxy set --agent codex --mode direct` 设置单 Agent 直连覆盖 → `aw proxy set --agent generic --mode direct` 拒绝非原生目标退 `2`（`invalidOptionValue`）→ `aw proxy unset --all` 还原初始状态。
- 有状态配置方案离线 CLI 闭环与损坏恢复（`U05i0`–`U05i10f`，无需浏览器）：只读 `list` 零写盘派生虚拟 `default` → `aw config profile save` 捕获全量非敏感配置且排除 `secretToken`（零明文回显）→ `copy` 复制方案 → `show` / `diff --from` 零泄露读回 → `edit --value-stdin --dry-run` 零落盘预演 → `edit --value-stdin` 落盘 → `apply --dry-run` 零改动实时配置 → `apply --yes` 真实生效并完整保留原敏感字段 → `delete default` 与删除当前激活方案阻断退 `3` → 切回 `default` 并用 `update --from` 更新后删除非激活方案，确认仅余受保护的 `default`；随后在克隆隔离 `AW_HOME` 中植入 v1 方案（`old-v1.json`）与损坏 JSON（`broken.json`），校验 `list` 标为 `invalid`（`profileVersionUnsupported`/`profileInvalid`）且原文件逐字节不变、`update old-v1` fail-closed 退 `3` 不覆写，再破坏 `_state.json` 校验 `list` 与 `plugin config patch` 均以 `profileStateInvalid` 退 `3` 不覆写，而 `plugin config reset` 返回退出码 `0`、带 `profileAutoSyncSkipped` 警告并成功清空本机配置（`mode` 回到默认 `fast`、`secretToken` 清除）且损坏 `_state.json` 仍原封不动。
- 本地 `127.0.0.1` 回环薄壳：验证 32 字节 `base64url` token、`/` 返回已构建 `dist/web/` HTML 与严格 CSP（`default-src 'none'; script-src 'self'`）、`/api/bootstrap` 鉴权（无 token `401`、错误 `Origin` `403`、合法 `200` + `no-store`/`nosniff`）、`GET /api/fs/list` 返回 `404 notFound`，`POST /api/projects/resolve` 拒绝普通文件并从子文件夹解析仓库根（`U06d`）、`GET/PUT /api/proxy` 读写凭据脱敏与重置为 `inherit`（`U06d2`–`U06d4`）、`POST /api/targets/host-config/{reveal-folder,recover/preview,recover}` 鉴权/跨站拦截/非法目标 `400`/过期 `expectedPath` 阻断（`reveal-folder` `409` fail-closed 不弹出系统文件管理器、`recover` `exitCode: 3` `hostConfigPathMismatch`）、预览第 2 行报错与零密钥泄漏及 `yes: true` 落盘 `0600` 隔离备份并移除原损坏文件（`U06d5`–`U06d8`），以及 `POST /api/session/shutdown` 优雅退出 `0`；前端视图面覆盖插件网格/工作区页、Agent 与网络代理、项目、来源、多层配置面板（含 JSON 编辑器与内联推荐）、宿主配置恢复卡片与配置方案（`<repo>/packages/web-ui/src/features/{plugins,agents,projects,sources,config,profiles,lifecycle,onboarding,sidebar}/`）。
- 可选真实 Headless Chromium（`--browser` / `--require-browser`）：经 `agent-browser` 打开真实 `aw ui --no-open` URL，验证：
  - `U07b`/`U07e`：`#token=` 抽取与地址栏清除、`1440×900` 与 `960×760` 双语往返切换、`PluginsGridView` `<article>` 卡片网格（三张已安装插件卡片、2 行垂直截断、独立命令插件异步探测后呈健康 `配置`/`Configure` 按钮且无 `[data-state]` 告警）、页面与分组零横向溢出、卡片文本不越界或遮挡按钮；
  - `U07e2`：点击插件卡片进入 `PluginWorkspacePage`（核对双 Tab `概览与状态`/`配置` 与零溢出）→ 切入 `配置` Tab 核对 `ConfigWorkspace` 生效范围栏（`nav[aria-label="生效范围"|"Applies to"]`）→ 切换 `JSON` 视图核对 `ConfigJsonEditor`（`textarea[aria-label="编辑 JSON"|"Edit JSON"]` 含实时 `thorough`）→ 切至 `Agent` 页核对 `ProxyEditor`（`全局网络代理`/`Global network proxy`）双视口零溢出；
  - `U07f`（`U07f1`–`U07f7`）：有状态配置方案完整浏览器 E2E，覆盖默认激活 `default` 与敏感字段排除、新建/复制方案、全量快照编辑器、`U07f3a` 未保存草稿经内联 `InlineSuggestions` 直接点选推荐值（无 `dialog[open]` 弹窗）、跨插件 `valueRef` 联合校验拦截与 `CustomSelect` 恢复、清除设置恢复差异、双语双视口零术语泄漏、NDJSON 切换确认与极简进度（含命令包保留 2 修订 `U07f5b`）、升级阻断→同步→重检→切换循环（`U07f6a`/`U07f6b`）、跨方案「更新此方案」与删除保护/删除非激活方案，以及零 Chromium 页面报错；缺 `agent-browser` 时默认标 `verified-unreachable`（传 `--require-browser` 退出 `3`）。

### How to get to it (user POV)

- 用户在隔离工作区经 CLI 测试 `--dry-run` 预检、`--locale` 多语言查询、单层与多层原子 `plugin config patch --value-stdin`、`aw proxy show/set/unset` 与 `aw config profile` 9 动词（`save/list/show/diff/copy/update/edit/apply/delete`）相关的方案工作流，再启动 `aw ui --no-open` 打开绑定 `127.0.0.1` 的一次性 token 本地 Web 控制台，在浏览器中切换中英文、浏览插件卡片网格与插件工作区（含多层配置与 JSON 编辑）、查看 Agent 代理配置并操作配置方案，结束后优雅关闭本地会话。

### Driving it with `verify-aw.mjs web-console`

- **驱动步骤**：`node scripts/verify-aw.mjs web-console --format text`（需同时执行真实无头浏览器烟测时加 `--browser`；缺少 `agent-browser` 时要求阻塞退 `3` 加 `--require-browser`）。
- **可观察通过终态**：基础模式 `U01a`–`U06e` 共 73 步全过（含 `U05c2`–`U05c3` 多层原子补丁、`U05d`–`U05h` 跨插件与平台层种子、`U05i0`–`U05i9` 离线 `aw config profile` 9 动词 CLI 闭环、`U05i10a`–`U05i10f` v1/损坏方案与损坏 `_state.json` fail-closed 及 `plugin config reset` `profileAutoSyncSkipped` 恢复、`U05j1`–`U05j5` `aw proxy` 闭环及 `U06b`–`U06e` 含 `/api/proxy` 与 `/api/targets/host-config/{reveal-folder,recover/preview,recover}` 回环薄壳）；传 `--browser` 时额外覆盖 `U07e2`、`U07f5b`/`U07f6a`/`U07f6b`/`U07f-config-profiles-chromium-e2e` 与 `U07-headless-chromium-e2e` 共 79 步，`aw ui` 进程经 `POST /api/session/shutdown` 正常退出 `0` 无残留，清理后 `evidencePersistedAfterCleanup: true`。
- **证据采集**：`<evidence-dir>/web-console/U01a-*.log` 至 `U06e`（加 `--browser` 含 `U07*`）、`web-console.json` 与 `summary.json`。
- **安全负例**：通过 `--cli-entry` 委托临时故障垫片在 `U05a`（`plugin config patch --value-stdin`）或 `U05j2`（`aw proxy set --url-stdin`）向 `stderr` 泄露 stdin 敏感明文、在 `U05i1`（`config profile save`）向捕获文档注入敏感字段明文，或在 `U05i10e`（`plugin config reset`）剔除 `profileAutoSyncSkipped` 警告，`verify-aw.mjs web-console` 均须以退出码 `1` 报红并留存失败证据。

### Gotchas

- `aw ui` 依赖 `packages/web-ui/dist/` 并由 `pnpm build` 复制到 `packages/cli/dist/web/index.html`；未执行完整构建时 `/` 会返回未构建占位页并被 `U06b` 拦截。
- 不传 `--browser` 时覆盖 CLI 协议（含多层原子配置、`aw proxy`、`aw config profile` 9 动词与损坏恢复）与 `127.0.0.1` HTTP 安全薄壳（`browserE2E.status === "skipped"`），但不证明前端渲染、DOM 布局、双语交互、`PluginWorkspacePage`/`ProxyEditor`/`InlineSuggestions` 或 `/api/profiles` Web UI 编排无回归；改动 `packages/web-ui/` 或多语言文案时须加 `--browser` 实跑真实 Chromium。
- `verify-aw.mjs web-console --browser` 聚焦认证、CSP、双语切换、`PluginsGridView` 卡片网格、`PluginWorkspacePage` / `ConfigJsonEditor` / `ProxyEditor`、`InlineSuggestions`、有状态配置方案 `U07f` 主链路与零报错；复杂项目管理、多层配置保存差异弹窗（`ConfigSaveDiffModal`）、`HostConfigRecoveryCard` 与 L2 宿主配置恢复确认弹窗（`5faae1d5b`）、`pluginDisplayNames` 跨视图展示名透传（`74ed06aeb`）、`StartupAttentionModal`/`SyncAllModal`（含 `1445b1aca` 被动副作用时序与方案列表异步名称状态修复）、`GlobalDependencyGraph`、`PathPopover`、`TechnicalDetails`、Pi 信任确认文案（`humanizeEffects.ts`）、孤儿状态清理提示与 `ModalDialog` `closedby`/焦点提交时序由 `packages/web-ui` 自身组件单测（`pnpm --filter @lesliechan721/aw-web-ui test`）及 `<repo>/packages/cli/tests/integration/{config-profile-cli,ui-http}.test.ts` 覆盖。
