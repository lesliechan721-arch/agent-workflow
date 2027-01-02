# 本地 Web 控制台架构与用户术语表

本主题定义 `aw ui` 本地 Web 控制台的薄壳架构、安全与状态边界、停服协议、配置工作区交互不变量，以及面向控制台界面与全部官方/第三方插件词典的唯一中英用户术语真值表。CLI 命令参数与 JSON 外壳见[CLI 合同](../../reference/cli.md)，插件多语言声明与校验合同见[Manifest 与配置声明合同](../../reference/manifest-and-config.md#插件多语言i18n)，按 OS 浏览器启动器见[平台边界](platforms.md#6-本机浏览器启动器)。

## 1. 薄壳架构与模块边界

`aw ui` 是面向个人本机、用完即停的本地 Web 控制台，后端不持有第二套业务真值，读写业务通过独立 `aw ... --json` 子进程执行，等价的配置推荐查询可以复用同一会话内的成功回执：

| 模块 | 职责与所有权 |
| --- | --- |
| `packages/cli/src/commands/ui.ts` | 解析 `aw ui` 参数（`--port`、`--cwd`、`--no-open`）、拦截非 TTY/CI（退出码 `3`）与 `--json`（退出码 `2`）、处理浏览器打开失败降级打印、按交互模式挂载终端快捷键，并在 `AW_UI_HANDOFF=1` 交接启动时经 IPC 上报 `ready` 并在收到 `activate` 后接管终端 |
| `packages/cli/src/ui/server.ts` | 基于 `node:http` 监听 `127.0.0.1`、执行 Host/Origin/Bearer 鉴权、托管 `packages/cli/dist/web/` 静态资源与严格 CSP、维护单飞写护栏、SSE 保活流（`GET /api/session/events`）与关页宽限期自动停服、CLI 重启交接状态机（`POST /api/cli-update/restart`）与 3 步优雅停服；对下列写操作按 `Accept: application/x-ndjson` 流式转发进度帧与终态 `result`/`error` 帧（前端断连仅停止响应发送，不强杀在途写子进程并保持写锁直到子进程自然退出） |
| `packages/cli/src/ui/cli-restart.ts` | 独占 CLI 升级后新版入口安全解析（`resolveRestartTarget`）、父子私有 IPC 握手解析（`aw.ui.handoff.v1`）、新版子进程重叠拉起与 15 秒超时/失败回收，以及父进程信号转发与退出码等待 |
| `packages/cli/src/ui/terminal-keys.ts` | 独占交互式 TTY raw-mode 单键监听（`o`/`O` 500ms 防抖重开、`\x03` 映射 `SIGINT`）与幂等 `detach()`，保证任意时刻至多一个进程读取 `stdin` |
| `packages/cli/src/ui/suggestions-cache.ts` | 每个 UI Server 持有一个 `SuggestionsSessionCache`，仅在内存中按规范化键合并插件与方案推荐请求。有效期 120 秒，按最近最少使用顺序保留最多 128 条。单个等待方取消只释放自身，最后一个离开、停服或 CLI 升级中止只读请求时才取消共享子进程。业务写请求结束时（含失败，不含界面偏好）递增 `writeEpoch` 并清空缓存，旧请求不能回写或供新请求复用。缓存不落盘 |
| `packages/cli/src/ui/cli-runner.ts` | 使用 `spawn(..., { detached: true, shell: false, windowsHide: true })` 流式收集子进程输出（合计上限 32 MiB）、提供 `runJsonStream` 边读取 `stderr` 边解析带 `protocol: 'aw.progress.v1'` 的 JSONL 进度帧（忽略非协议杂音，保持 `stdout` 仅收唯一 JSON 回执）、透传 `cwd`/stdin/`AbortSignal`，并在全平台隔离终端进程组信号（Windows 结合既有 Job helper 回收进程树） |
| `packages/cli/src/ui/cli-routes.ts` | 将精确 `(method, path)` 读写白名单映射为单次 CLI 命令，涵盖插件生命周期、配置、目标、来源、配置方案（只读 `GET /api/profiles{,/:id}`、`POST /api/profiles/:id/{validate,config-view,suggestions,prune/preview,update/preview,apply/preview}` 与写入 `POST /api/profiles`、`POST /api/profiles/:id/{copy,prune,update,apply}`、`PUT /api/profiles/:id`、`DELETE /api/profiles/:id`）、Agent 配置恢复及独立共享命令包同步（`POST /api/commands/:source/:name/sync{,/preview}`） |
| `packages/cli/src/ui/ui-state-store.ts` | `$AW_HOME/ui-state.json` 唯一写者；通过 `safe-fs` 原子替换写入，拒绝 symlink，损坏/非法时 fail-open 回退默认空态 |
| `packages/cli/src/ui/fs-browse.ts` | 解析并校验文件夹路径，定位项目仓库根，复核历史项目是否仍指向原仓库根 |
| `packages/cli/src/ui/os-folder-picker.ts` | `POST /api/fs/pick-directory` 接受可选的 `prompt`、`initialDirectory`，返回 `PickDirectoryResult`。以 `shell: false` 调用 macOS 的 osascript、Windows 的 PowerShell 或 Linux 的 zenity/kdialog。进程内只允许一个选窗，120 秒超时、断连或停服时回收选窗进程 |
| `packages/cli/src/ui/reveal-folder.ts` | 处理只读 `POST /api/targets/host-config/reveal-folder`，复用 `host-config-slots.ts` 的槽位表，核对路径和祖先链后无 shell 唤起系统文件管理器。只返回打开结果、路径与可选原因，不返回配置内容 |
| `packages/cli/src/ui/browser-open.ts` | 按 OS 无 shell 唤起系统默认浏览器 |
| `packages/web-ui/`（私有包 `@lesliechan721/aw-web-ui`） | React 19 + TypeScript + Vite + CSS Modules 前端；先构建至自身 `dist/`，再由 CLI `build` 复制到 `packages/cli/dist/web/` 随 `@lesliechan721/aw` 分发（不新增公开 npm 包） |

写请求通过 `Accept: application/x-ndjson` 选择 `OperationStreamFrame<T>`。服务端为以下操作追加 `--progress-jsonl`，其余写入（如代理、方案文件编辑和界面偏好）返回普通 JSON。

- 插件生命周期与插件源变更使用 `POST /api/lifecycle/execute` 和 `POST /api/sources/execute`。
- 目标设置与单插件排除或恢复使用 `POST /api/targets` 和 `POST /api/targets/exclusion`，各自追加 `/preview` 即可检查变更（只读）。
- Agent 配置恢复使用只读 `POST /api/targets/host-config/recover/preview` 与单飞写入 `POST /api/targets/host-config/recover`。后者通过 NDJSON 转发备份、同步和核验进度，单次 CLI 调用在同一写锁内完成移出与定向同步。
- 插件配置使用 `POST /api/plugins/:source/:name/config`（支持多层 `layers`）、同路径下的 `/purge`、`/apply` 和 `/reset`。补丁和清理均可追加 `/preview`，清理会删除该插件全部本机配置及密钥。
- 配置方案切换、清理与更新/编辑当前激活方案和独立共享命令包同步使用上表中的方案应用、清理、更新、编辑与同步路由。
- CLI 升级使用 `POST /api/cli-update/execute`，要求 NDJSON 响应。服务端调用 `aw self update apply --yes --progress-jsonl --json`，自动升级请求带 `trigger: 'auto'`，对应 CLI 的 `--auto`，并在结果回执中注入服务端权威 `upgradeState`（含 `restartCapability`）。检查和偏好使用普通 JSON，分别由 `GET /api/cli-update` 和 `PUT /api/cli-update/preferences` 调用 `aw self update check` 和 `aw self update config`。重叠重启交接由 `POST /api/cli-update/restart` 处理。

## 2. 安全边界、会话密钥与并发控制

- **监听与会话密钥**：服务仅绑定 `127.0.0.1`。每次启动在进程内存中生成 32 字节随机 `base64url` `sessionToken`（不落盘，进程退出即失效）。仅在传入 `--no-open` 或系统浏览器自动打开失败时，终端输出含 `#token=<sessionToken>` 的临时访问地址。
- **前端密钥隔离与过期恢复**：前端首载从 `location.hash` 同步提取 `#token=` 与可选 `#restarted=`，将密钥写入当前标签同源 `sessionStorage`（按 `scheme + host + port` 隔离，F5 刷新保留、关闭标签销毁），随即通过 `history.replaceState` 清除地址栏全部 fragment。缺少密钥或复用固定端口遇 `401` 时，自动清除陈旧 token 并提示从终端重新打开或粘贴最新地址。
- **HTTP 请求与响应防护**：所有 `/api/*` 路由强制校验单一 `Host`（仅 `127.0.0.1:<port>` 或 `localhost:<port>`）、可选精确 `Origin`（`http://127.0.0.1:<port>` 或 `http://localhost:<port>`）及经 `crypto.timingSafeEqual` 校验的 `Authorization: Bearer <sessionToken>`，不符返回 `401` 或 `403`。全部响应附 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；静态资源附严格 CSP（`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`），禁止外网资源与内联脚本/样式。
- **单飞写护栏与无状态确认**：进程内只允许 1 个在途写请求，并发写请求直接返回 `409 writeInProgress`；跨进程互斥继续由 CLI 的唯一 `AW_HOME` 写锁保证。生命周期与插件源变更固定走「无状态 `--dry-run` 预检 → 确认 → 真实执行」，后端不缓存确认票据；真实执行由 CLI 在锁内按实盘证据重验，现场漂移时原样透传 `blocked`/`stale` 诊断。
- **Agent 配置文件定位**。预览、执行与打开所在文件夹共用同一定位规则。前端只用诊断 `subject` 指定的 Agent、全局或当前项目范围，以及 `detail.path` 识别文件。服务端按 Agent 和范围推导白名单路径，前端始终传 `expectedPath` 作一致性断言，失配即拒绝。当前项目必须传 `context: 'project'` 和经验证可用的 `projectRoot`。在已选项目中处理全局文件也传这两个字段，确保 Pi 相对配置路径与诊断同根。纯全局传 `context: 'user'`，不传项目根。
- **敏感字段边界**：已存 `sensitive: true` 原文绝不离开 CLI/后端（读取使用 `valueState: 'configured'`、`effectiveValue: '[redacted]'` 与 `sourceLayer`）；用户新输入值仅经 loopback 请求体与 `plugin config patch --value-stdin` 的 stdin 管道短暂驻留内存，提交或取消后立即清零可变字节缓冲并释放引用，不进入 argv、日志或诊断。

### CLI 升级期间的并发控制

`server.ts` 独占进程内维护状态。偏好写入和升级执行都走单飞写护栏。升级由空闲进入 `running` 后，服务端中止并等待在途只读请求及其子进程退出，再启动升级。期间除停服外的新 API 请求返回 `409 cliUpgradeInProgress`。为允许包管理器替换 Windows Job helper，升级子进程绕过该 helper，强停时用 `taskkill.exe /PID <pid> /T /F` 回收进程树。

升级回执确认已安装新版时进入 `completed`。若检查发现磁盘版本与服务端启动版本不同，也进入该状态。部分完成或升级进程启动后缺少可信结果时进入 `uncertain`。`completed` 下依据是否随机端口与是否可升级全局安装计算 `restartCapability`（`supported: true` 或 `fixedPort` / `unsupportedInstall`）。发起 `POST /api/cli-update/restart` 时状态迁至 `restarting`（拦截其余新请求返回 `409 cliRestartInProgress`，停服或信号到达立即回收重启中的子进程），服务端经 `resolveRestartTarget` 校验全局包根、`package.json` 身份/严苛 SemVer 与 `bin.aw` 普通文件边界后，在同进程组经 Node 私有 IPC 通道（`aw.ui.handoff.v1`，不写入 argv/env/磁盘）拉起新版并等待 `ready`。校验通过并完成 `200 { url, version }` 响应刷盘后，状态不可逆迁至 `handed-off`（拒绝新请求返回 `503 sessionShuttingDown`），关闭旧 HTTP 监听与旧保活流并向子进程发送 `activate`；旧父进程释放 `stdin` raw mode 并静默等待新版退出码，同时转发 `SIGTERM`。若入口不可用、启动失败、15 秒超时或版本不符（`entryUnavailable` / `startFailed` / `startTimeout` / `versionMismatch`），服务端立即回收失控子进程、恢复父进程终端监听并将状态置为 `restart-failed`，返回 `502 { code: 'cliRestartFailed', reasonCode }` 同时保持旧 HTTP 服务在线。`completed`、`restart-failed` 与 `uncertain` 均拒绝后续业务写入（`409 cliRestartRequired`），保留只读核对和停服；`GET /api/bootstrap` 通过 `cli.upgradeState` 暴露对应状态，此时 `GET /api/cli-update` 使用进程内记录及本机信息，不依赖外部网络或新版 CLI。空闲时公开状态为 `none`。

## 3. 进程组隔离、会话保活与 3 步优雅停服

所有由 `cli-runner.ts` 启动的 `aw` 子进程在全平台启用独立进程组隔离（`detached: true`），防止用户在终端按首次 `Ctrl-C` 时将 `SIGINT` 直接透传至在途写子进程。

- **SSE 会话保活与关页自动停服**：前端鉴权就绪后通过 `fetch` 建立带 `Authorization: Bearer` 请求头的 `GET /api/session/events`（`text/event-stream`）长连接（由 `server.ts` 在鉴权后、通用 `guard()` 与 `trackRead()` 之前处理，不受升级锁或 `readers.abort()` 影响；前端断线按指数退避重试，遇 `401`/`403`/`503` 或导航交接停止重连）。默认自动打开模式（非 `--no-open`）下，仅在曾有至少 1 个已鉴权页面连入且全部连接断开后启动 20 秒宽限期计时器；宽限期内新连入或终端按 `o` 均取消/重置计时器，`restarting` 与 `handed-off` 态绝不触发旧服务自动退出；宽限期满后打印 `AW web console stopped (no active browser tabs).` 并走下方 3 步优雅停服，等待在途写操作自然完成释放锁后以退出码 `0` 退出。显式 `--no-open` 与首次连入前禁用关页自动退出。
- **终端 `o` 重开与 raw mode 单一持有者**：交互式 TTY（非 `--no-open`、非 CI）启动后挂载 `terminal-keys.ts`，按 `o`/`O`（500ms 防抖）重置宽限期并用内存地址重开浏览器（不打印 `#token=`，仅唤起失败回退打印临时地址）；按 `\x03` 触发 `SIGINT` 优雅停服（再次按强停返回 `130`）。启动新版子进程前旧进程必须先 `detach()` 恢复 raw mode 并暂停 `stdin`；重启失败时恢复挂载，交接成功后由新版收到 `activate` 后再挂载并输出重启提示。

收到 `POST /api/session/shutdown`、关页宽限期到期或首次 `SIGINT`/`SIGTERM` 时严格按序执行：

1. 同步标记停服状态，立即以 `503 sessionShuttingDown` 拒绝所有新的 `/api/*` 请求（`POST /api/session/shutdown` 幂等返回当前等待状态）并立即结束全部保活流与计时器。
2. 主动终止全部在途只读子进程组（若正处于 `restarting`，同步回收重启中的新版子进程）。
3. 等待当前唯一在途写子进程（如有）自然完成并释放 `AW_HOME` 写锁，随后关闭 HTTP 服务并以退出码 `0` 退出。

等待期间若收到第二次 `SIGINT`/`SIGTERM`，立即强制终止全部在途子进程组并按信号返回 `130` 或 `143`。交接进入 `handed-off` 后，旧父进程忽略共享进程组 `SIGINT`（由前台新版直接处理），向新版转发 `SIGTERM`，并在新版退出后返回其退出码。

## 4. 弱状态与项目历史复核

- **状态所有权**：本机目标偏好、全局/项目安装声明、插件源配置、插件配置与 `<AW_HOME>/config-profiles/{_state,<id>}.json` 均属强配置，只允许通过 CLI 子进程写入；`$AW_HOME/ui-state.json`（`schemaVersion: 1`，记录 `locale`、`onboardingDismissed`、`recentProjects`、`activeProjectRoot: string | null`，绝不存储激活方案指针）属弱状态，损坏或字段非法时自动回退默认空态，绝不阻断控制台或任何 CLI 命令。
- **项目选择迁移**。读盘时将旧 `lastActiveContext` 的 `user` 转为 `null`，项目对象取其 `projectRoot`。项目根须在历史列表内，复核不可用时清空选择。新旧字段同时出现视为非法，后续保存只写 `activeProjectRoot`。
- **仓库根校验与失效保留**：启动 `cwd`/`--cwd` 与用户添加的项目路径均先经 `fs.stat` 确认存在且为目录，再调用 `resolveRequiredCanonicalRepoRoot` 规范化到含 `.git` 或 `pnpm-workspace.yaml` 的仓库根（非仓库目录、普通文件或不存在路径直接拒绝入列）。复核历史条目时同时检查目录仍存在且自身仍等于规范仓库根（防止子仓库删掉 `.git` 后静默归并到父仓库）；失效条目不静默删除，按 `missing` 或 `notRepository` 在侧栏灰显，仅提供「移除记录」（不删磁盘文件）。
- **容量与消歧**：历史项目上限 30 条，超出时淘汰最早的未置顶项（全部 30 条均已置顶时返回 `409 allProjectsPinned`，不静默覆盖）；同名项目自动附最短唯一父路径消歧。

## 5. 界面与配置工作区不变量

- **导航与项目**。侧栏依次为「插件」「配置方案」「Agent」「插件源」。点击项目切换到当前项目，再次点击或清除时将 `activeProjectRoot` 置为 `null`，仅显示全局内容。项目记录可置顶或移除，移除记录保留磁盘文件。读取按实体、项目根、语言和生效范围区分，切换时只展示与当前键匹配的内容。`LatestAsyncTask` 用取消信号和递增序号丢弃过期回包。
- **选择文件夹**。添加项目和设置本地插件源共用 `FolderPickerField`。路径输入框常显，同排「选择文件夹」通过 `POST /api/fs/pick-directory` 打开系统选窗。选中后回填，取消保留原值和提示。系统选窗不可用时原处提示直接输入并聚焦输入框，`409 pickerInProgress` 提示稍候，出错保留已填路径。添加项目时服务端核验仓库根，本地插件源允许普通文件夹。
- **客户端与命令**。`apiClient.ts` 统一处理会话、取消和错误。`GET /api/plugins/:source/:name` 与 `GET /api/sources` 在顶层返回 `commands: RecommendedCliCommand[]`。`RecommendedCommands` 按 `titleKey`、`descriptionKey` 展示用途和适用场景，支持复制完整命令。
- **合并确认与进度**。`OperationProgressModal` 在同窗完成变更检查、操作和结果核对。手动弹窗与窗内重检期间顶部展示醒目加载条并保留「正在检查…」禁用态主按钮。确认级别控制执行时机。L0 仅在 `confirmation?.required === false && confirmation.effects.length === 0` 时直执行，L1 合入专属内容，L2 危险操作仅确认一次。局部目标受阻但存在可执行项（`proceedable: true`）时允许跳过受阻项继续并附直达处理入口。全页（待更新勾选清单、自动授信说明、变更明细、权限说明、根因摘要、单 Agent 异常行及 `OperationProgressView` 的当前活动项与分组标题）统一仅显示插件 `displayName`（不附带括号重复原名或译名）。支持流式响应的操作使用 `streamNdjson` 按操作标识消费初始清单与增量进度帧（含 `verifying`/`skipped`），默认由 `OperationProgressView` 保持简洁进度态（顶部百分比与计数 + 单条 `<progress>` 进度条 + 1 行当前更新项 `displayName` + 默认折叠「查看全部进度」明细入口，已完成组自动折叠）；部分失败提供仅重试失败目标入口，断流提示刷新核对且禁止自动重放写请求。
- **五档分层披露与三标签详情抽屉**。通用操作、一键同步、启动提醒、配置保存、引导安装与配置方案切换/清理/更新共用 `operationAttentionModel.ts`、`OperationFeedback.tsx`、`OperationDisclosure.tsx` 与 `OperationDetailsDrawer.tsx`。披露层次独立于确认级别，仅读取回执和状态；`classifyConfirmationEffect` 将确认影响分为 `danger`、`notice`、`trust`、`permission` 与 `routine` 五档（不改动 CLI 侧 `impact`/`code` 或 `--yes` 门禁），`humanizeEffects.ts` 提供按宿主参数化的双语影响说明（移出内部 `subject.field` 拼接，零内部键名泄漏）与跨宿主诊断说明。
  - L1 首屏极简呈现摘要、「将自动完成」平静概览卡（合并呈现 `trust` 档 `trustHostProject` 与待更新插件 `displayName` 清单）、真正不可逆破坏的红底「高危影响」卡（`danger`：永久删除配置/源码/方案、全局/项目 Agent 配置重置、移除共享命令包、跨范围移除插件安装文件、远端发布、覆盖 CI 工作流；同批超 3 组时内联折叠为「另有 N 项高危影响」）、温和琥珀「注意事项」（`notice`：未披露的 `changeSource`、`impact === 'unknown'` 或未识别影响码，标题与折叠入口均标示「注意事项」，严禁误标为「高危影响」）、可操作损坏配置卡（`HostConfigRecoveryCard`）及按根因归并的不可自动恢复阻塞与「需要 Agent 协助」面板（`AiHandoffCard`）。全部 `permission` 档影响（`changeHostPermissions`、`hostPermissionAdditionalImpact`、`invocationPolicyNotApplied`、`hostPermissionRestored`、`retainInactiveCommandRestriction`、`changeRelatedProjectPermissions`，同时涵盖预检影响与执行后权限诊断）默认不出现在 L1。结果先列出失败或部分交付的节点，按回执提供仅重试失败目标的入口。
  - L2/L3 在弹窗底部统一收拢为单一默认折叠（带 `aria-expanded`）的三标签详情抽屉 `OperationDetailsDrawer`（`变更明细 | 权限说明 | 技术详情`）：**`变更明细`** 收纳 `routine` 常规更新、自动授信目标路径明细、完整节点结果与附带诊断/后续建议；**`权限说明`** 保留每条实际命令授权变化、匹配差异与执行后权限提示（保留不同 `effect.message` 原文行）；**`技术详情`** 提供原始 JSON 与一键复制。所有折叠入口使用原生详情控件或带 `aria-expanded` 的按钮。
- **Agent 配置恢复与四大入口 AI 协助**。插件网格异常栏（`GridAttentionBar`）、详情页单 Agent 异常行（`AgentDeliveries`）、通用操作弹窗（`OperationProgressModal`）与启动提醒（`StartupAttentionModal`）共用根因采集与文件身份。采集先聚合原始 `rootResults`、`skippedBlockedTargets`、全部 `failed`/`partial`/`not-run` `nodeResults` 及带 `subject` 定位的原始 `diagnostics`（在 `uniqueDiagnostics` 坍缩前保留完整受影响插件集合），对 `hostConfigInvalid` 按 Agent、范围和路径合并为精确 `HostConfigRecoveryCard`（同一 Agent 的全局与当前项目文件分别列出，交付行物理位置不决定重置范围），其余不可自动恢复项按诊断码、目标 Agent、作用范围与原因码归并为紧凑根因条目并统一挂载 `AiHandoffCard`（「需要 Agent 协助」）。`AiHandoffCard` 提供紧凑 Agent 切换条（支持 `Codex` `$aw-help`、`Claude` `/aw-help:aw-help`、`Antigravity` `/aw-help:aw-help`、`Grok` `/aw-help`、`Pi` `/skill:aw-help`、`Copilot` `/aw-help:aw-help`、`OpenCode` `@aw-help` 与无前缀「通用」，默认按规范顺序选中首个已启用且可用的具体 Agent，无可用则落「通用」）与一键复制脱敏提示词（剪贴板不可用时提供可选中只读文本回退）。纯函数白名单构建器 `buildAiHandoffPrompt` 仅拼接唤醒前缀、当前语言简述、受影响上下文/路径、至多 5 个 `pluginId` 及余量计数、诊断 `code`/`reasonCode` 与自包含安全约束（含「通用」在内所有模式均要求将粘贴摘要仅作排查起点、先以只读 `aw` CLI 复核同一项目最新状态、说明影响并征得同意后再写），严禁序列化原始回执 JSON、`sessionToken`、账号密钥或插件配置值，并附防御性脱敏过滤。
- **恢复确认与后续同步**。用户可复制路径或打开所在文件夹，在外部修复后刷新。打开失败只在原处提示，仍可复制和恢复。「恢复配置」直接进入「备份并重置恢复」L2 确认，列出文件、报错位置和影响，突出全局重置的整机风险；红底高危卡下方另提供默认折叠的「不想重置？交给 Agent 处理」替代入口，展开后生成「检查并原地修复原文件、保留自定义设置、不要重置」的脱敏提示词，复制零副作用，绝不触发备份、隔离或重置。默认 `apply: true`，仅自动重建 AW 条目，自定义设置、手工权限和 Pi 默认信任策略留在 `$AW_HOME` 的原文件备份中。结果可复制 `backupPath`。备份提交后同步受阻、需追加确认或未完成时，「继续同步」进入普通 `plugin.sync` 预览，保留首次备份路径，绝不重复隔离。移出后校验失败时展示可复制的 `retainedStagingPath`，提示先保全唯一副本，禁止直接重试。
- **启动更新与异常提醒**。初始化与切换项目后，`useStartupUpdates` 对未关闭自动检查的源请求只读 `POST /api/sources/:id/check`（并发上限 2，源变更时中止旧检查并校验身份）。`StartupAttentionModal` 汇总插件源更新、可升级已安装插件与随主插件安装的依赖与已安装插件异常（排除有意的已排除与不支持项），在后台完成初始检查就绪后再弹出；点击「稍后处理」本会话不再重弹，并在插件页顶部保留提醒条。每个主插件一行勾选，依赖紧随其后标明随主插件更新或实际修复状态，不铺开逐 Agent 明细。多份预检合并展示阻塞和诊断，每个源仍单独确认执行参数。待清理项按计数提供「去处理」，超过两项时默认折叠。执行遇部分完成或失败后按最新摘要重建剩余项。

### CLI 版本与升级

- **提醒与检查**。侧栏品牌行仅保留 `AW` 标志；底栏分为紧凑两层——上行左放 CLI 版本按钮（终端图标与 `v<version>` 单行省略，右侧仅用 6px 纯色圆点指示状态：有新版或升级中为森林青，需重启、重启失败或升级结果未确认为琥珀色，完整版本与状态由 `title` 和 `aria-label` 提供）右放语言切换（`EN` / `中文`），下行独立放置全宽显性「退出控制台 / Quit console」按钮（常态浅底柔和红调细描边、图标与文字，悬停加深警示态）。`useCliUpdate` 在启动信息就绪后独立检查 CLI 更新。新版本轻横幅位于主画布顶部，本次会话可关闭，侧栏入口保留。两个入口均打开独立弹窗。正式版跟随 `latest`，预发布版取 `beta` 与 `latest` 中较高者。检查失败只在弹窗展示本地化提示，可重新检查，也可修改自动升级偏好。默认关闭的偏好由 CLI 持锁写入 `$AW_HOME/cli-update-config.json`。
- **自动升级**。只有启动检查成功、原偏好已开启、有新目标版本、安装方式允许升级且无需重启时，才考虑自动安装。待启动读取就绪，派发前再次核对页面空闲。配置和方案均无草稿或在途操作，没有待确认操作、启动提醒、同步、添加项目、退出、离开确认、CLI 升级或其他已打开的弹窗，也没有进行中的写操作。忙时跳过，关闭弹窗、重查或切换开关均不补发。当前页面历史记录只保存横幅关闭标记和已尝试版本，刷新后同一目标仍至多自动尝试一次。写冲突或普通失败退回更新提醒。
- **执行与恢复**。可升级的全局安装提供「立即升级」。弹窗在执行期间不可关闭，`OperationProgressView` 依次显示检查环境、安装 CLI 更新和核对结果的进度。源码工作区提示拉取重建，临时安装或无法确认安全覆盖的位置提示原因并提供可复制的 `installMethod.displayCommand`。断流时提示刷新核对，仅重查状态，不重放写入。
- **重启与停服**。刷新页面后直接从 `bootstrap.cli.upgradeState` 恢复横幅与弹窗内容。随机端口且可升级全局安装在本次升级完成且无未保存配置或方案草稿时，自动进入不可关闭的重启过渡态并调用 `POST /api/cli-update/restart`，校验回环地址与 token 后保留当前主机名（`127.0.0.1` 或 `localhost`）以 `window.location.replace` 原地刷新并携带 `&restarted=<version>`，落入新版且 `bootstrap.cli.version` 一致时清除 hash 并弹出一次性更新成功轻提示。存在未保存草稿或由外部升级检测进入 `restart-required` 时绝不自动跳转，提供「立即重启并刷新」（有草稿先走单层放弃草稿确认）或固定端口/不支持安装下的「停止当前控制台」。`restart-failed` 与 `uncertain` 保留当前页面在线，展示本地化失败或未确认提示、可复制的手动恢复命令与「停止当前控制台」。点击侧栏「退出控制台」打开单层退出确认弹窗，存在未保存配置或方案草稿时在同一弹窗内直接合并草稿丢失警告，确认一次即清除草稿并调用 `POST /api/session/shutdown`；从升级横幅/弹窗点击「停止当前控制台」无草稿直接停服，有草稿复用同一单层退出确认弹窗。

### 插件与 Agent 管理

- **插件网格与全局依赖关系图**。顶栏支持「卡片视图 / 依赖关系图」分段切换，可按状态、搜索词、品类、生效范围和插件源筛选。独立更新条汇总插件源更新、插件自身更新与异常数，保留查看入口。`GridAttentionBar` 将受损 Agent 配置、未启用 Agent、读取失败或降级诊断合成至多一条默认折叠的异常栏，按文件数和状态问题组计数。非阻塞能力与兼容提示（如 `invocationPolicyNotApplied`、`skillInvocationPolicyNotGuaranteed`、`piAgentConsumerUnavailable`、`nativeCompatibilitySourcePresent`、`nativeCompatibilityOverlap`）、信息类提示、仅待更新漂移以及已由异常卡片展示的插件级修复警告不触发该异常栏；展开后可恢复配置、查看诊断或刷新。卡片视图按 [标准品类](../../reference/manifest-and-config.md) 分组展示双列卡片，隐藏空组。`GlobalDependencyGraph` 直接复用已加载摘要数据做确定性分层与重心法减交叉，默认仅显已安装插件（提供「显示全部插件」开关），强区分生效范围、独立/随依赖边框、状态底色与红色异常传导链，筛选默认高亮命中节点并保留完整拓扑（提供「仅显示筛选结果」裁剪开关），点击节点在右侧展开快览面板。`dependencyInstallations` 中仅由依赖引入的插件计入已安装；`extraObserved`、遗留命令包、下架项和 `residualConfigs` 汇入「需关注与清理」。清理插件安装文件与删除本机配置须区分，保留的配置可在重装时复用。
- **更新判定**。卡片、依赖图、页头和更新提醒区分 `hasOwnUpdate` 与 `hasDependencyUpdate`。只有自身待更新（含命令插件自身过期）才显示「待更新」、进入更新筛选并计入升级数，版本确有变化才显示箭头。自身已就绪但依赖待更新时弱化显示「仅依赖待更新 / Dependency update available」，可同步，依赖图快览可跳转到有更新的上游。CLI 根目标状态和统计保持原义。
- **一键同步**。检查全局与当前项目需升级、自动修复受损或刷新配置的插件和 Agent，先显示安全摘要与插件源更新提示。展开待同步范围后按位置、主插件和 Agent 核对明细，区分自身更新、依赖更新与修复。确认后同窗同步，支持跳过硬受阻项继续处理其余目标并直达受阻/清理处理入口。全部健康时可主动核对。
- **插件页**。卡片或拓扑快览进入主画布，共用页头集中显示范围与插件级操作。可配置插件提供「概览与状态」和「配置」双标签，切换保留草稿。安装和单独安装共用范围选择窗，未选项目时禁用项目安装。移除当前项目需求与全局卸载分开，提示依赖阻断和删除个人配置的后果。插件详情读取受阻或失败时保留单行根因，将诊断默认折叠。下架或孤立残留的详情与清理窗均保留清理边界，残留位置按计数默认折叠，展开后可查看位置并通过「查看路径」逐条复制已知路径。残留配置可脱敏查看，默认保留，勾选删除后醒目提示永久删除风险。概览用 SVG 连线和可跳转的 HTML 节点展示上游、当前插件和下游，省略空侧列。
- **单 Agent 操作**。每项直接显示两行，首行列出名称、状态、版本与操作，次行说明范围、异常原因及「查看路径」浮层（`PathPopover`，逐条复制完整磁盘路径）。自身待更新行提供「更新」，仅依赖待更新行显示当前版本并提供「同步」。异常行保留根因与恢复入口：损坏的配置用紧凑恢复卡，非 `hostConfigInvalid` 阻塞行提供紧凑「交给 Agent 处理」折叠按钮与内联 `AiHandoffCard`。就绪项用重建重新同步，已排除项恢复启用。更多菜单按状态提供重新同步、仅清理本地文件（保留安装记录）和排除。
- **Agent 页**。双列卡片按 `installations[]` 展示安装形态与实测版本，版本达标时隐藏 `minimumVersion`，仅版本过低时高亮最低要求版本与升级恢复步骤；长磁盘路径（可执行文件与配置目录）收敛至「查看路径」浮层。通用技能与命令无需检测，也没有独立网络代理。
- **网络代理**。顶部完整保留全局网络代理卡片（跟随终端或自定义，含高级设置）；每张非通用 Agent 卡片默认折叠为单行代理摘要（跟随全局/直连/自定义 +「调整」按需展开）。直连忽略全局与终端代理。`GET /api/proxy` 返回脱敏视图，`PUT /api/proxy` 每次只改一个范围，拒绝回写 `://***@` 占位地址。自定义端点经 `--url-stdin` 交给 CLI，由 CLI 持锁原子更新强配置 `<AW_HOME>/network-proxy.json`。覆盖顺序与生效进程见 [CLI 合同](../../reference/cli.md)。

### 配置与配置方案

- **跨范围草稿**。`ConfigWorkspace` 根据配置 schema 的 `presentation` 和配置读取结果渲染表单。196px 生效范围边栏列出通用设置和可配置 Agent，标明跟随通用设置、已单独设置或待保存。切范围保留修改，底栏汇总修改数量并轻提示当前自动同步的配置方案（不提供跨方案目标选择器）。嵌套对象数组通过对话框聚焦编辑。全站配置与方案下拉统一使用可访问自定义下拉组件 `CustomSelect`（无系统原生下拉框）。若当前层在本机 Store 中残留插件已移除的旧字段（`canUnset`），在表单区脱敏展示（中文「`[已脱敏]`」/ 英文「`[redacted]`」）并支持单键标记或撤销清除，保存差异弹窗清楚标注已移除旧配置项，提交后复用多层补丁清除并自动同步当前激活方案。
- **内联推荐**。`ConfigSuggestionsController` 进页、切换生效范围或分区时只注册字段，零后台探测。点开下拉或聚焦配对输入框时才加载该字段，并发上限为 2。同一工作区和生效范围按提供方、推荐类型、目标、提示与依赖值跨行复用请求和结果。需要排除当前执行器行或区别模型标识的字段保留相应路径语义。方案编辑器仅在字段依赖值或提供方插件的通用设置与本范围非敏感配置发生变化时局部失效，关闭的下拉回到待加载，打开的下拉防抖 350ms 后重新查询，无关编辑不打断请求。
- **推荐刷新与失败**。手动刷新传 `refresh: true` 穿透前端和服务端缓存。同键在途请求仍合并。仅复用成功且载荷有效的结果，失败、超时、取消和不可用结果均不缓存。加载时先显示静态预设，取得非空推荐后替换候选列表，此时才提示当前值不在列表中。无推荐时保留静态预设，失败时提示重试，允许手动输入。对象级组合推荐使用对象顶部的「快捷套用推荐组合」二级选择器。
- **推荐下拉**。插件配置和方案编辑器共用 `InlineSuggestions`。动态标量与集合选项只显示名称、可选推荐标记及与名称不同的等宽值，保留 `false` 和 `0`。组合推荐按叶子自身标记，只预览实际写入的字段与值。没有写入项时省略副文，套用仍执行合并后的写入与清除。动态推荐隐藏长描述，静态预设保留简述。CLI 和插件自省仍提供完整推荐信息。
- **双向 JSON**。表单视图隐藏 JSON 复制按钮；切换到 JSON 视图后提供「复制当前范围」与「按范围复制 ▾」（任选单范围或全部范围）。语法或字段校验失败时阻止保存。已配置敏感值显示和复制始终脱敏为 `[redacted]`，保留占位符不修改，输入其他非空字符串表示替换，删除键或设为 `null` 表示清除密钥。残留的已移除旧字段与方案中已存在的非法/敏感旧键在 JSON 中同样脱敏展示，允许删除键或设为 `null` 以清除（实时配置下恢复 `[redacted]` 可撤销清除），但仍禁止为其写入新值或新增未知键。
- **保存差异**。「仅保存」和「保存并生效」均通过 Schema 感知结构化差异组件 `ConfigDiffView` 按范围逐字段确认差异（标量选项标题、布尔开关、递归对象仅展变更子键、对象数组稳定键项级增改删），说明清除单独设置后实际恢复的值，对替换与清除密钥醒目标注，技术补丁默认折叠且可一键复制。确认后在同窗显示极简进度，一次原子写入全部变更范围并自动同步当前激活方案，按需执行一次 `--apply`。保存成功但刷新失败时保留配置，可重试生效。
- **有状态配置方案**。默认存在受保护的 `default` 方案，列表单行区分四类状态：健康（已对齐或有 N 处差异）、含过时配置（温和提示且不阻断使用，提供一键清理与编辑）、需修复（阻断直接切换，提供一键清理、编辑与非默认非激活删除）及插件源待恢复（不提供一键清理，提供查看恢复方法与非默认非激活删除）；文件损坏或版本不支持时，仅路径安全的普通文件 `default.json` 在主行提供「用当前生效配置重建默认方案」。非默认安全普通文件允许确认删除，当前激活时提示先切换到其他方案。路径不安全的文件仅展示提示且禁止重建或删除。`default` 与当前激活方案永久禁止删除。展开抽屉通过 `ProfileIssues` 与 `ConfigDiffView` 逐项列明问题、停用 Agent 层保留说明与结构化差异，仅结构完好（`canEdit: true`）的方案提供「更新此方案」，无阻断项时可「复制」。一键清理先经 `/api/profiles/:id/prune/preview` 预览待移除项及保留的有效设置与停用 Agent 层（缺失必填项阻断时引导进编辑器），确认后经 `/api/profiles/:id/prune` 执行并支持局部失败重试与断流核对。
- **方案编辑器**。结构完好的健康、过时与需修复方案（`canEdit: true`）均可直接进入 `ProfileEditorView`。顶部问题栏按草稿实时汇总剩余问题，支持定位跳转与内存「一键清除过时项」；无效值字段可就地改选合法值或清除，已删字段与敏感字段提供单键清除，已下架/无配置/源缺失插件与无效生效范围支持移出；本机已停用 Agent 层在左栏弱化标为「已停用」并默认保留（右栏说明保留策略并支持可选移出，或仅清除其中敏感键）。左栏按插件展示名分组为可折叠卡片，卡内缩进排列通用设置和 Agent 生效范围，逐行展示设置项数、错误标记和移除入口。折叠时卡头保留错误标记，诊断跳转或添加范围时自动展开。卡头加号直达该插件剩余范围，底部「添加插件」先选插件再选范围，只有一个可选范围时可直接加入。右侧用「插件展示名 › 生效范围」定位。新加的空范围只改变选择，不向草稿写入空快照。全部 6 类可编辑字段（标量、集合选项、标量数组、键值映射、集合对象与对象数组）的字段说明仅由外层统一渲染一次，不重复显示，同时保持锁定占位、嵌套 `SetFieldControl` 与实时 `ConfigWorkspace` 单次描述不变。
- **方案切换**。确认窗显示结构化差异、`previewTargets`、`previewCommandPackages` 和极简增量进度，完整切换非敏感配置并保留本机访问密钥不变。版本、原生工具或独立共享命令包落后时可显式升级同步后重新检查。确认时高危影响先于完整差异或升级清单展示。结果保留横幅与失败插件，附带诊断和完整节点明细默认折叠。已保存但部分未生效时重试生效，半写中断时重新应用，断流无终态时刷新核对。

### 语言与可访问性

- **语言与动态推荐隔离**：首次打开按浏览器语言自动匹配（`zh*` → `zh-CN`，其余 → `en`），手动切换实时刷新界面文案与插件/配置展示文本；切换语言绝不改变传给配置建议脚本的逻辑 `hint` 与推荐结果。未译或部分缺失译文的插件按 `defaultLocale` 呈现轻量原文回退提示。
- **交互与可访问性底线**：正常已装项静默，仅待更新或异常轻提醒；支持键盘导航与 `:focus-visible`，弹窗打开时对主壳设置 `inert` 且 `Esc` 归还焦点；遵守 `prefers-reduced-motion`；中英文在 `1440×900` 与 `960×760` 视口均零横向溢出；使用精简 `1.5px` 线性 SVG，零 Emoji。

---

## 用户术语表

本节是 AW 控制台界面、面向用户的文档以及官方与第三方插件双语词典（`./.agents-plugin/i18n/<locale>.json`）的**唯一中英用户术语真值表**。撰写控制台文案或插件译文时须严格遵循下表映射与后果区分词，保持中英文术语一一对应。

### 核心概念映射

| 内部/技术概念 | 简体中文（`zh-CN`） | English (`en`) | 禁止误用 / 说明 |
| --- | --- | --- | --- |
| `catalog` / `source` | 插件源 | Plugin source | 与本地文件夹和宿主市场区分 |
| 宿主 `marketplace` | 插件市场 | Marketplace | 仅指宿主原生市场登记面（如 Codex/Claude/Copilot marketplace） |
| 本地 `directory` | 文件夹 | Folder | 指本机磁盘目录，可直接输入路径或使用系统选窗 |
| 宿主平台（`target` / `platform`） | Agent | Agent | 面向终端用户称宿主客户端为「Agent」；仅技术命令说明可保留 `--target`/`--platform` 参数名 |
| `subagent` / 执行器 | 子代理 / 执行器 | Subagent / Executor | 与宿主 Agent 区分：外部或委托运行体称「子代理」或「执行器」 |
| `project` 范围 | 当前项目 | Current project | 仅指选中的代码仓库 |
| `user` 范围 | 全局 | Global | 指个人跨项目使用的配置或安装位置 |
| `generic` 目标 | 通用技能与命令 | Shared skills and commands | 准确反映当前能力（通用 Skills 与本机共享托管命令及平台配置快照），不称「仅 Skills」 |
| 配置方案（`config profile`） | 配置方案 | Config profile | 有状态跨插件全量工作区配置方案，改配置自动同步当前激活方案，密钥留本机不丢失；`profile` 正式归属配置方案 |
| `config layer` | 生效范围 | Applies to | 展示「通用设置 / Shared settings」或具体 Agent 名称 |
| Agent 的设置来源 | 跟随通用设置 / 已单独设置 | Uses shared settings / Set separately | 网络代理用「跟随全局 / Use global」 |
| 敏感设置 | 密钥 | Access key | 必须区分新增、替换和清除，展示和复制都要隐藏原值 |
| 操作前的影响确认 | 检查变更 / 重新检查 | Check changes / Check again | 检查本身不执行变更 |

### 动作与后果区分词

界面与插件说明必须明确保留以下后果边界，绝不混用动词或掩盖状态：

| 后果维度 | 简体中文标准表述 | English standard wording | 必须保留的区分 |
| --- | --- | --- | --- |
| Agent 配置恢复 | `复制路径` / `打开所在文件夹` / `恢复配置` / `备份并重置恢复` / `继续同步` | `Copy path` / `Open containing folder` / `Recover settings` / `Back up and reset` / `Continue sync` | 区分外部手修、备份重置与备份后的普通同步 |
| Agent 协助与原地修复 | `需要 Agent 协助` / `交给 Agent 处理` / `交给 Agent 原地修复` / `复制提示词` | `Get help from an Agent` / `Ask an Agent` / `Ask an Agent to repair in place` / `Copy prompt` | 仅复制脱敏排查提示词，不自动代调外部 Agent，也不触发配置备份或重置 |
| 保存配置 vs 应用生效 | `仅保存` / `保存并生效` / `已保存，尚未生效` / `重试生效` | `Save only` / `Save & apply` / `Saved, not yet applied` / `Retry apply` | 保存成功后若应用失败，保留已保存配置，绝不回报为「保存失败」或「未修改」 |
| 配置方案切换失败三态 | `已保存，部分未生效（重试生效）` / `配置半写中断（重新应用）` / `连接中断，未收到最终结果（刷新核对）` | `Saved, partially applied (Retry apply)` / `Interrupted mid-write (Reapply)` / `Connection lost before final result (Refresh & check)` | 严格区分全部已保存但刷新部分失败、写盘受控中断半写与无终态回执断流，断流不猜测半写结果 |
| 清除单项设置（`unset`） | `清除此项设置 → 跟随通用设置 / 使用默认值 / 未设置 / 恢复后的设置无效（需修正）` | `Clear this setting → Uses shared settings / Uses default / Not set / Restored setting is invalid (needs fix)` | 明确展示清除后将恢复的设置，无法确认时提示核对，严禁笼统称「恢复默认」 |
| 更新配置方案 | `更新此方案` | `Update this profile` | 可选当前生效配置或任意已有方案覆写目标方案；更新非激活方案不影响当前运行配置，更新当前激活方案同步生效 |
| 更新插件源 vs 升级插件 | `检查更新` / `启用新版本` / `插件源已更新，已安装插件尚未升级` | `Check for updates` / `Activate update` / `Plugin source updated; installed plugins are not upgraded automatically` | 同步/启用插件源不等于升级已安装插件 |
| 移除项目需求 vs 移除记录 vs 清理文件 vs 卸载 | `仅从当前项目移除` / `移除记录（不删磁盘文件）` / `仅清理本地文件（保留安装记录）` / `卸载` | `Remove from current project only` / `Remove from list (keeps files on disk)` / `Clean up local files only (keep installation record)` / `Uninstall` | 卸载会取消安装记录并清理不再使用的插件安装文件，单独清理文件会保留安装记录和配置。永不删除其他程序或项目共享的文件 |
| 多目标执行结果状态 | `已生效` / `部分交付` / `受阻` / `失败` / `未确认` | `Applied` / `Partial` / `Blocked` / `Failed` / `Unconfirmed` | 保留 CLI 四态（`success`/`partial`/`blocked`/`failed`）与逐 Agent 真实结果，绝不把 `unconfirmed`/未知显示为「已就绪」或「未安装」 |
| 缺译原文回退标记 | `· 英文原文`（按 `defaultLocale` 推导） | `· Chinese original`（按 `defaultLocale` 推导） | 仅当 `fallbackUsed === true` 且原文主语言与当前界面语言不同时展示轻量纯排版提示 |

### 禁止在用户界面直出的内部源码词

控制台主界面、引导文案与插件用户译文均采用本表术语。禁词清单由 [双语术语测试](../../../packages/web-ui/tests/i18n-and-terminology.test.ts) 维护。原始命令参数和折叠技术详情保留排障所需的精确拼写。

- 避免暴露内部存储版本和字段名。通用层根据含义写作「全部 Agent / All Agents」或「通用设置 / Shared settings」，平台专属字段写作「仅当前 Agent 适用 / Agent-specific」。
- 执行器按配置标题展示，例如「外部执行器 / External executors」。
- 位置写作「全局」或「当前项目」，已启用的插件源版本写作「当前已启用版本 / Current active version」。
