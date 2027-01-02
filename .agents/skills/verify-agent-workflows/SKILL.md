---
name: verify-agent-workflows
description: >-
  在 agent-workflows 仓库的真实运行表面（本地构建 CLI、宿主与独立命令插件隔离生命周期、项目输出一键撤销、generic 宿主托管命令与平台级运行快照、官方 agent-subagent 内建 ACP/Pi/Codex / generic 外部子代理与独立命令 Adapter v8 7 动词耐久运行面、官方 web-feedback 托管命令与回环批注运行面、aw dev eval 物化/同版透传与独立 aw-skill-eval CLI 运行面、本地 Web 控制台 aw ui 与 CLI 协议扩展、作者与打包交付链路，及按需真实宿主与 Chromium 资格）执行端到端验证并留证时使用，也是在本仓库运行 dev-verify 的项目验证入口。写单元测试改用 dev-tdd，代码审查改用 dev-review，性能基准改用 dev-benchmark，验证其它外部项目不使用。
compatibility: Node.js >=22.12.0、pnpm 10.33.0；POSIX 下 `eval-surface` 与 `delivery` 的 Vitest/`perf-gate` 需 `ps` 进程表权限；`subagent-v8` Part A 零宿主覆盖 ACP/Pi/Codex 协议与 `generic` 7 动词，Part B 需 PATH 任一受支持原生宿主 CLI（缺报 `verified-unreachable`）；`eval-surface` 离线隔离验证（零模型调用）；`web-feedback` 真实 Chromium 烟测与 `web-console --browser` 需 `agent-browser` 与 Chromium（`web-console --browser` 缺报 `verified-unreachable`，加 `--require-browser` 退出 `3`）；原生资格与在线联调需精确客户端、凭据或 Windows 主机。
metadata:
  short-description: 在 agent-workflows 真实运行表面执行隔离构建、CLI、命令插件、子代理 v8、web-feedback、Eval CLI、Web 控制台与交付验证并留证
---

# Verify Agent Workflows

在 `agent-workflows` 仓库的真实编译产物与用户触达表面执行冷启动可复跑验证，保存原始证据并精确回收沙箱。

## 前置红灯陷阱

1. **禁止用裸 `aw` 验证本仓库**：`PATH` 中的 `aw` 往往指向本机全局旧版（如已安装的 beta），必须用仓库构建入口 `node packages/cli/dist/index.js`（或仓库脚本别名 `pnpm aw` / `pnpm -s aw`，或交由本技能脚本定位）。
2. **禁止在未隔离环境跑写命令**：未覆盖 `HOME`、`USERPROFILE`、`AW_HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR`、`GROK_HOME`、`COPILOT_HOME`、`PI_CODING_AGENT_DIR`、`OPENCODE_CONFIG_DIR`、`XDG_*`、`TMPDIR`/`TEMP`/`TMP` 且 `cwd` 位于仓库内时，会污染真实 `~/.aw`、宿主配置或仓库的 `.agent-workflows/plugin-intents.json`。macOS 上临时目录必须先经 `realpath` 解析（避免 `/var` → `/private/var` 符号链接导致 `plugin status` 报 `stateInventoryFailed`）。
3. **禁止跳过产物新鲜度或并发重建**：`pnpm build` 持有 `.release/cache/build.lock`，`dist` 与 `smoke` 套件必须串行执行；只有独立沙箱的纯 CLI/命令插件验证可并行。`--version` 相同不证明 `dist` 未陈旧，必须核对 `.release/cache/build-stamp.json` 的输入/输出摘要。
4. **禁止拿代理指标充数**：裸 `--help`、仅零退出码、`*:harness`（fake 可执行文件）测试或忽略 `deliveryUnsupported` 警告的 `plugin install` 都不是真实通过证据。

## Launch

- **构建与启动**：短生命周期 CLI；未构建或源码已改动时执行 `pnpm build`（或在 `scripts/verify-aw.mjs` 传 `--build` / `--ensure-build`；拉取新增 workspace 包或依赖提交后先执行 `pnpm install --frozen-lockfile --offline`），直接以 `node <repo>/packages/cli/dist/index.js`（以及 `eval-surface` 的 `node <repo>/packages/agent-skill-eval/dist/bin.js`）启动，不启动常驻后台服务（`web-feedback` 与 `web-console` 仅在用例内短暂启停绑定 `127.0.0.1` 的临时回环接收器或 `aw ui --no-open` 薄壳并在 `finally` 兜底停机）。
- **空数据初始化**：脚本每次在 `realpath(os.tmpdir())` 创建全新仓库外沙箱并写入 `.aw-verify-sandbox.json` 哨兵；`cli-lifecycle`、`command-plugin`、`eval-surface` 与 `web-console` 在沙箱内初始化隔离目录并经真实 `dev catalog create` / `dev plugin create` 从空 `AW_HOME` 起步；`subagent-v8` 与 `web-feedback` 复制仓库正式构建的 `packages/cli/plugins-dist` 并在沙箱内完成隔离部署（零公网、零真实凭据、零付费模型调用、零浏览器依赖）。
- **就绪判据**：`doctor` 通过 17 项必需产物完整性（含 `packages/web-ui/dist/index.html` 与 `packages/cli/dist/web/index.html`）、`build-stamp.json` `schemaVersion: 11` 与三摘要新鲜度、`packages/cli` 对 `@lesliechan721/agent-skill-eval/bin` 的 workspace 依赖链接校验、`self describe --json`（`schemaVersion: 2` 且具备 `aw.cli-output.v2`、`aw.cli-progress.v1`、`aw.plugin-recovery.v3`、`aw.network-proxy.v1`、`aw.plugin-config-multilayer-patch.v1`、`aw.skill-eval.v7`、`aw.skill-eval.v8`、`aw.skill-eval.v9`、`aw.skill-eval.v10` 与 `aw.skill-eval.v11`）及官方 `packages/cli/plugins-dist` schema 7 校验。
- **隔离边界**：每次 CLI/命令插件/子代理 v8/`web-feedback`/`eval-surface`/`web-console` 运行均使用独立沙箱与从零构造的环境字典（不继承宿主用户目录与平台配置变量），可并行运行；`delivery` 及涉及 `pnpm build` 的门禁共享仓库构建锁与 `dist`，必须串行执行。

## Doctor

运行一条只读命令（`scripts/verify-aw.mjs` 相对本 Skill 根，在仓库根目录执行时写 `.agents/skills/verify-agent-workflows/scripts/verify-aw.mjs`）确认本地构建新鲜、CLI 身份与能力契约有效，且未误命中全局 `PATH` 中的 `aw`：

```bash
node scripts/verify-aw.mjs doctor --format text
```

源码已改动且需先补齐正式构建时加 `--ensure-build`（或 `--build`）；仅做非正式开发构建探查时可显式传 `--allow-stale-build`。

## Drive

- **驱动方式与句柄约束**：CLI 与命令插件直接驱动真实 `node <repo>/packages/cli/dist/index.js` 并解析 schema 2 严格 JSON 外壳与磁盘落盘结果。
- **按能力定向路由**（日常改动优先选受影响能力的定向命令；`all` 仅用于冷启动冒烟、改动共享底座/公开契约或显式全量回归）：

| 改动触及的用户能力 | 定向实跑命令（相对本 Skill 根） | 场景文件 / 小节（相对本 Skill 根） | 成本与前提 |
| --- | --- | --- | --- |
| 构建身份、能力契约与官方 staging Catalog | `node scripts/verify-aw.mjs doctor --ensure-build` | `references/feature-map.md#1-构建与身份自检` | 快；Node >=22.12.0、pnpm 10.33.0 |
| 作者工具、离线开发指南、CI 脚手架、本地开发源与目录同步 | `node scripts/verify-aw.mjs cli-lifecycle` | `references/feature-map.md#2-作者工具与本地目录闭环` | 快；离线，独立沙箱 |
| 宿主生命周期、Agent-First Help（含 `dev review --config` 自描述与 `target recover-config` 帮助）、`plugin guide`、8 平台偏好重置、`generic` 宿主托管命令（`common` 端到端与 `scope: "platform"` 作者校验）、省略插件列表项目输出一键撤销（`aw plugin remove --only outputs --scope project`，含只读 `--dry-run`、`partial` 隔离与外来叶节点软链保护）、单平台非法配置根隔离（`platformConfigRootInvalid` 与显式 `--target` 范围隔离）、跨宿主配置损坏隔离与零丢失恢复（`aw target recover-config` 7 原生平台 13 槽位、`--expected-path` 守卫、`0600` 隔离备份与 `--apply --progress-jsonl`）、依赖选择器 `plugin sync` 不提升 Intent root、受损目标无 `--rebuild` 自动修复、局部硬受阻 `sync --dry-run`（exit `4`/`proceedable`/`skippedBlockedTargets`）与 `--progress-jsonl` 进度流、确认重试与 foreign 保护 | `node scripts/verify-aw.mjs cli-lifecycle` | `references/feature-map.md#3-隔离宿主生命周期偏好重置与所有权保护` | 快；离线 `generic` target |
| 无宿主独立命令插件（`kind: "command"`）与 `aw command` 运行面/未知与空参 `fallback`/`--no-fallback`/`--contract` 与 `--revision` 钉选失配前检 | `node scripts/verify-aw.mjs command-plugin` | `references/feature-map.md#4-无宿主独立命令插件与托管命令运行面` | 快；离线，空 `targets` 可跑 |
| 仓库统一静态门禁（`static`）、构建/打包 5 包（7 边单向隔离 `aw`→`eval`）tarball 闭包、外部作者闭环、官方 Catalog 能力矩阵、跨插件 `runtimeExports`/`cacheable`/依赖闭环（含 `backlog.mjs` 实跑）/精准跨插件片段更新（`X05` 无关修改免重装 vs 闭包修改刷新）与 `dev review prepare`、角色边界/`aw-skill-eval-runner` runtime-owner（含 `discover-cli-bin` 替身单源对账）、插件脚本、Catalog 发布或性能门禁 | `node scripts/verify-aw.mjs delivery --gates <csv>` | `references/feature-map.md#5-构建与打包交付链路` 与 `references/extended-gates.md` | 中–重；必须串行执行（11 项门禁），POSIX 下 Vitest wrapper / `perf-gate` 需允许 `ps` 进程表查询权限 |
| 官方 `agent-subagent` 内建 ACP / 内建 Pi（`pi-v8.mjs` 防静默钳位与只读回拉）/ Codex `codexServiceTier` 与脱敏失败诊断、AW 网络代理（`AW_HOME/network-proxy.json`）子进程注入与凭据脱敏、本机 `generic` 外部子代理与 `skill.managed-commands` 离线降级、`modelProfiles`/强度上下限钳位/`--include-legacy`/静态 `efforts` 前检与 `config-suggestions`（`executor-model-profile`/`executor-effort`/`executor-efforts`）建议、独立命令 Adapter v8 联动、CLI 参数错误自愈、自省 15s/30s 超时重探与预算门禁、默认通信与 7 动词耐久运行面 | `node scripts/verify-aw.mjs subagent-v8`（按需加 `--native-target <id>` / `--require-native-host`） | `references/feature-map.md#6-官方子代理内建-acp-与-adapter-v8-运行面` | 中；零网络/零凭据；Part A 零宿主覆盖内建 ACP/Pi/Codex 协议、AW 代理注入脱敏、`generic` 7 动词、路由画像/静态前检与离线降级，仅 Part B 需本机存在任一受支持原生宿主 CLI（缺则记 `verified-unreachable`） |
| 官方 `web-feedback` 跨平台 `generic` 托管命令、离线单页/多候选打包（含 `--choices` 多候选 `candidateIds`/单元素归并/`anchor` 与负向拦截）、MV3 扩展导出、回环接收器（含 `--serve` 免配对预览与 `receiver wait` 异步等待）与 `schemaVersion: 1/2` 只读批次落盘（细项方案归属后缀/样式微调/改字/移动意图） | `node scripts/verify-aw.mjs web-feedback` | `references/feature-map.md#7-官方-web-feedback-generic-托管命令与批注运行面` | 快；零公网/零浏览器，仅本地 `127.0.0.1` 回环；真实 Chromium 烟测（20 组 / 42 检查点，支持 `--list`/`--help`/`--only`，含顶层穿透、默认收起可拖拽快捷选择浮卡与真实 Chrome CDP 鼠标/触摸回归）见 `references/extended-gates.md` |
| `aw dev eval`（物化/消融、13 条同版透传含 `reconcile`、`runs clean` 预演与实删、独立 CLI `aw.eval-cli.v8` 与 `--help --json` 19 命令结构化契约、未知键合法键提示、非评测 JSON 拒探与嵌套字段路径脱敏报错、`config set-profile`/`unset` 引用保护、`advisory` 零工具预演 opt-in 往返、`explicitCompaction` 能力矩阵与 `compactionUnsupported` 写前阻断、`trajectory-summary` 校验与按目标交叉互评 `judgesDifferAcrossTargets`、单/跨运行盲评与纯盲 JSON、完整运行目录 `compare --criteria` 文本/文件/续跑绑定与目录拒收、默认仓外缓存归属标记、无盘 `--plan -` 预演/非 dry-run 拒收与原始路径尾斜杠/点段/父段软链/文件根脱敏报错、脚本分支、模拟用户安全、Git 禁自动维护隔离环境、ACP 隔离、预设写盘、分档展开、紧凑 `humanSummary`、`effortUnset`/脱敏端点、`--allow-partial` 与 `regrade --case` 精确过滤/子集范围/`--resume` 绑定重评、`reconcile` 冻结只读对账、ITT 口径/`TrialMeta.loadedSkills`/常规报告 `cellLabels` 白话标签与揭盲 `report --breakdown`、严锁 `--resume`、`doctor --probe` 边界、只读活跃分段 `status`/离线 `pricing`、Runner 离线导出、单向门禁与 `discover-cli-bin` 替身对账）与独立 `aw-skill-eval` CLI 运行面 | `node scripts/verify-aw.mjs eval-surface` | `references/feature-map.md#8-skill-eval-物化透传与独立-aw-skill-eval-cli-运行面` | 快；零网络/零模型调用，隔离探针与本地 Pi 替身，POSIX 需 `ps`，Windows 需 .NET Framework `csc.exe` |
| CLI 协议扩展（`--dry-run`、单层与多层原子 `config patch --value-stdin`、`--locale`、`plugin list` 与 `/api/plugins` 直投影 `configurable`、`config schema` `presentation`）、网络代理（`aw proxy show/set/unset` 与 `/api/proxy` 凭据脱敏）、有状态配置方案 v2 10 动词离线 CLI（`aw config profile save/list/show/diff/copy/update/edit/apply/prune/delete`、过时宽容 `apply` 不改盘、`prune --dry-run/--yes` 脱敏与停用层保留、安全常规损坏 `default` 重建、非激活损坏删除、残留旧键 `unset` 同步、损坏 `_state.json`/v1 方案 fail-closed 不覆写及 `plugin config reset` `profileAutoSyncSkipped` 恢复）、隔离前缀零公网 CLI 自升级（`aw self update check/apply`）与 `aw ui` `/api/cli-update*`/`restart-required`/`409 cliRestartRequired` 拦写、SSE `/api/session/events` 与 `POST /api/cli-update/restart` IPC 交接闭环、`aw ui` 入口退出码与本地 `127.0.0.1` 回环薄壳（含 `/api/plugins`、`/api/profiles/:id/prune{/preview}` 与 `/api/targets/host-config/{recover/preview,recover,reveal-folder}` 宿主配置恢复与打开目录路由）及可选真实 Chromium E2E（`#restarted=` 一次性 Toast 不重放、`1440×900`/`960×760`/`900×760`/`390×844` 四视口单行版本按钮与两层侧栏底栏、`PluginsGridView` 卡片网格与 `configurable` 同步按钮、`PluginWorkspacePage` / `ConfigJsonEditor` / `ProxyEditor`、`ConfigWorkspace` 进页 0 次 `/suggestions` 按需加载、紧凑 `InlineSuggestions` 与残留旧键清除、`ProfileEditorRail` 强层级插件卡片折展、三档确认影响折叠 `OperationDisclosure`、配置方案 `U07f` 含 UI `prune`/损坏删除/损坏 `default` 重建、`U07h1` 项目上下文全局损坏配置 AI 协助分离/实时脱敏/零副作用复制、`U07h2` 真实 Grok 预览「变更明细」授信路径与执行后 L2「权限说明」保留，以及 `U07g` 带草稿单层退出弹窗全链路） | `node scripts/verify-aw.mjs web-console`（加 `--browser` 触发真实 `agent-browser` 烟测） | `references/feature-map.md#9-本地-web-控制台与-cli-协议扩展运行面` | 快；零公网/零浏览器即可验 CLI（含 `plugin list` `configurable`、多层配置、`aw proxy`、有状态 `aw config profile` v2 10 动词与全态自愈/损坏恢复、隔离前缀 `self update`）与回环服务（含 `/api/plugins`、`/api/profiles/:id/prune{/preview}`、`/api/cli-update*`/SSE/IPC 重启与宿主配置恢复 HTTP 路由）；`--browser` 需本机 `agent-browser` 与 Chromium（缺则记 `verified-unreachable`，加 `--require-browser` 退出 `3`；`U07h2` 需本机 `grok` CLI，缺则该子项记 `verified-unreachable`） |
| 真实宿主原生资格、Windows Job 资格、真实 Chromium `web-feedback` / `aw ui` 烟测与实时外部后端联调 | 按条件核对前提后执行对应资格命令 | `references/extended-gates.md` | 环境门控；需精确宿主 binary、`agent-browser` + Chromium、真实凭据或真 Windows 主机 |
| 冷启动冒烟 / 改动共享底座或公开契约的全量回扫（Doctor + CLI + 命令插件 + 子代理 v8 + `web-feedback` + `eval-surface` + `web-console` + 交付门禁） | `node scripts/verify-aw.mjs all --format text` | `references/feature-map.md` 全部核心能力 | 中–重；本地构建（串联默认 `delivery` 门禁 `dist,runtime-owner`，可加 `--gates` 调整） |

## Evidence

- **采集内容与目录**：所有步骤的原始 `stdout`/`stderr`、结构化 JSON 回执、磁盘文件快照（`files-after-*.json`）与汇总 `summary.json` 固定落盘到 `--evidence-dir`（默认 `<repo>/.tmp/verify-aw/<run-id>/`，位于待清理沙箱外且受 `.gitignore` 忽略）。
- **证明标准**：一律走真实编译入口；所有通过判定均须同时核对 CLI/协议可见结果与持久化磁盘副作用（含 owner marker、foreign/共享依赖逐字节保护、凭据与敏感值零回显、文件权限位与后台进程回收），阻断与负向路径须实测确认零未授权落盘且子进程未启动；各能力具体断言与磁盘落盘清单以 `references/feature-map.md` 对应小节为准。

## Cleanup

- **精确回收**：仅校验本次沙箱内 `.aw-verify-sandbox.json` 的 `kind` 与 `runId` 匹配后删除该临时目录；`web-feedback` 在 `finally` 优先通过 `receiver stop` 回收本次自建回环接收器，`web-console` 优先通过 `POST /api/session/shutdown` 优雅停服并关闭临时 `agent-browser` 会话，**绝不按进程名强杀或触碰用户主目录**。排障需保留现场时传 `--keep-sandbox`。
- **清理后核验**：清理完成后重新读取 `<evidence-dir>/summary.json`，确认 `runId` 一致、证据目录可读且 `evidencePersistedAfterCleanup: true`。

## Helpers

- `scripts/verify-aw.mjs`：主验证执行器（可执行 Node ESM 脚本）。
  - 常用调用：`node scripts/verify-aw.mjs <doctor|cli-lifecycle|command-plugin|subagent-v8|web-feedback|eval-surface|web-console|delivery|all> [--ensure-build|--build] [--format json|text] [--native-target <platform>] [--require-native-host] [--browser] [--require-browser] [--gates <csv>] [--repo-root <dir>] [--allow-stale-build] [--cli-entry <path>] [--evidence-dir <dir>] [--keep-sandbox]`。
  - 帮助入口：`node scripts/verify-aw.mjs --help`。
  - 退出码契约：`0` 通过、`1` 断言/产品失败、`2` 参数错误、`3` 环境前提阻塞（缺失/陈旧构建、缺工具、显式 `--native-target`/`--require-native-host` 宿主缺失等）。
- 编写独立临时 CLI/Catalog 探针脚本时，先读 `<repo>/docs/maintainers/testing.md#fixture-and-assertion-rules` 的独立临时探针避坑速查，优先复用 `<repo>/packages/cli/tests/helpers/catalog-source-fixture.ts` 或 `aw dev catalog create` / `aw dev plugin create`。

## 失败归因与收尾标准

1. **禁止降级预期换绿灯**：失败时保留首次现场日志与 `summary.json`，明确归因为**产品缺陷**、**驱动/脚本错误**、**环境前提阻塞（退出码 3）**、**文档/场景漂移**或**原因未定**。确认属产品缺陷时直接报产品失败，绝不削弱断言。
2. **明确未覆盖范围**：单次实跑只证明实际执行过的表面与当前 OS/架构；未跑真实第三方客户端或未在 Windows 实跑时，必须原样标为 `verified-unreachable` / 未覆盖，不得用 `*:harness` 或 macOS 结果外推。
3. **交付结论必填项**：验证对象（`git HEAD` + 脏文件数 + 构建 `generationId`/`awVersion`）、实际执行命令与退出码、逐能力判定（`通过 / 失败 / verified-unreachable / 阻塞`）、原始证据路径及清理后留证确认（`evidencePersistedAfterCleanup`）。
