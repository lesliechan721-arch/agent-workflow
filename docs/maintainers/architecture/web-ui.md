# 本地 Web 控制台架构与用户术语表

本主题定义 `aw ui` 本地 Web 控制台的薄壳架构、安全与状态边界、停服协议、配置工作区交互不变量，以及面向控制台界面与全部官方/第三方插件词典的唯一中英用户术语真值表。CLI 命令参数与 JSON 外壳见[CLI 合同](../../reference/cli.md)，插件多语言声明与校验合同见[Manifest 与配置声明合同](../../reference/manifest-and-config.md#插件多语言i18n)，按 OS 浏览器启动器见[平台边界](platforms.md#6-本机浏览器启动器)。

## 1. 薄壳架构与模块边界

`aw ui` 是面向个人本机、用完即停的本地 Web 控制台，后端不持有第二套业务真值，按次启动独立 `aw ... --json` 子进程执行全部读写业务：

| 模块 | 职责与所有权 |
| --- | --- |
| `packages/cli/src/commands/ui.ts` | 解析 `aw ui` 参数（`--port`、`--cwd`、`--no-open`）、拦截非 TTY/CI（退出码 `3`）与 `--json`（退出码 `2`），并处理浏览器打开失败降级打印 |
| `packages/cli/src/ui/server.ts` | 基于 `node:http` 监听 `127.0.0.1`、执行 Host/Origin/Bearer 鉴权、托管 `packages/cli/dist/web/` 静态资源与严格 CSP、维护单飞写护栏与 3 步优雅停服；对下列十类写操作按 `Accept: application/x-ndjson` 流式转发进度帧与终态 `result`/`error` 帧（前端断连仅停止响应发送，不强杀在途写子进程并保持写锁直到子进程自然退出） |
| `packages/cli/src/ui/cli-runner.ts` | 使用 `spawn(..., { detached: true, shell: false, windowsHide: true })` 流式收集子进程输出（合计上限 32 MiB）、提供 `runJsonStream` 边读取 `stderr` 边解析带 `protocol: 'aw.progress.v1'` 的 JSONL 进度帧（忽略非协议杂音，保持 `stdout` 仅收唯一 JSON 回执）、透传 `cwd`/stdin/`AbortSignal`，并在全平台隔离终端进程组信号（Windows 结合既有 Job helper 回收进程树） |
| `packages/cli/src/ui/cli-routes.ts` | 将精确 `(method, path)` 读写白名单映射为单次 CLI 命令，涵盖插件生命周期、配置、目标、来源、配置方案（只读 `GET /api/profiles{,/:id}`、`POST /api/profiles/:id/{validate,config-view,suggestions,apply/preview}` 与写入 `POST /api/profiles`、`PUT /api/profiles/:id`、`POST /api/profiles/:id/apply`、`DELETE /api/profiles/:id`）及独立共享命令包同步（`POST /api/commands/:source/:name/sync{,/preview}`） |
| `packages/cli/src/ui/ui-state-store.ts` | `$AW_HOME/ui-state.json` 唯一写者；通过 `safe-fs` 原子替换写入，拒绝 symlink，损坏/非法时 fail-open 回退默认空态 |
| `packages/cli/src/ui/fs-browse.ts` | 内置只读文件夹浏览器与仓库根校验：仅列出子目录名与 `.git`/`pnpm-workspace.yaml` 标记，绝不列出普通文件或读取文件内容 |
| `packages/cli/src/ui/os-folder-picker.ts` | `POST /api/fs/pick-directory` 接受可选的 `prompt`、`initialDirectory`，返回 `PickDirectoryResult`。以 `shell: false` 调用 macOS 的 osascript、Windows 的 PowerShell 或 Linux 的 zenity/kdialog。进程内只允许一个选窗，120 秒超时、断连或停服时回收选窗进程 |
| `packages/cli/src/ui/browser-open.ts` | 按 OS 无 shell 唤起系统默认浏览器 |
| `packages/web-ui/`（私有包 `@lesliechan721/aw-web-ui`） | React 19 + TypeScript + Vite + CSS Modules 前端；先构建至自身 `dist/`，再由 CLI `build` 复制到 `packages/cli/dist/web/` 随 `@lesliechan721/aw` 分发（不新增公开 npm 包） |

写请求通过 `Accept: application/x-ndjson` 选择 `OperationStreamFrame<T>`。服务端为以下操作追加 `--progress-jsonl`，其余写入（如代理、方案文件编辑和界面偏好）返回普通 JSON。

- 插件生命周期与插件源变更使用 `POST /api/lifecycle/execute` 和 `POST /api/sources/execute`。
- 目标设置与单插件排除或恢复使用 `POST /api/targets` 和 `POST /api/targets/exclusion`，各自追加 `/preview` 即可只读预检。
- 插件配置使用 `POST /api/plugins/:source/:name/config`（支持多层 `layers`）、同路径下的 `/purge`、`/apply` 和 `/reset`。补丁和清理均可追加 `/preview`，清理会删除该插件全部本机配置及凭据。
- 配置方案切换和独立共享命令包同步使用上表中的方案应用与同步路由。

## 2. 安全边界、会话凭据与并发控制

- **监听与会话凭据**：服务仅绑定 `127.0.0.1`。每次启动在进程内存中生成 32 字节随机 `base64url` `sessionToken`（不落盘，进程退出即失效）。仅在传入 `--no-open` 或系统浏览器自动打开失败时，终端输出含 `#token=<sessionToken>` 的临时访问地址。
- **前端凭据隔离与过期恢复**：前端首载从 `location.hash` 提取 `#token=` 写入当前标签同源 `sessionStorage`（按 `scheme + host + port` 隔离，F5 刷新保留、关闭标签销毁），随即通过 `history.replaceState` 清除地址栏 fragment。缺少凭据或复用固定端口遇 `401` 时，自动清除陈旧 token 并提示从终端重新打开或粘贴最新地址。
- **HTTP 请求与响应防护**：所有 `/api/*` 路由强制校验单一 `Host`（仅 `127.0.0.1:<port>` 或 `localhost:<port>`）、可选精确 `Origin`（`http://127.0.0.1:<port>` 或 `http://localhost:<port>`）及经 `crypto.timingSafeEqual` 校验的 `Authorization: Bearer <sessionToken>`，不符返回 `401` 或 `403`。全部响应附 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`；静态资源附严格 CSP（`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`），禁止外网资源与内联脚本/样式。
- **单飞写护栏与无状态确认**：进程内只允许 1 个在途写请求，并发写请求直接返回 `409 writeInProgress`；跨进程互斥继续由 CLI 的唯一 `AW_HOME` 写锁保证。生命周期与插件源变更固定走「无状态 `--dry-run` 预检 → 确认 → 真实执行」，后端不缓存确认票据；真实执行由 CLI 在锁内按实盘证据重验，现场漂移时原样透传 `blocked`/`stale` 诊断。
- **敏感字段边界**：已存 `sensitive: true` 原文绝不离开 CLI/后端（读取沿用 `valueState: 'configured'`、`effectiveValue: '[redacted]'` 与 `sourceLayer`）；用户新输入值仅经 loopback 请求体与 `plugin config patch --value-stdin` 的 stdin 管道短暂驻留内存，提交或取消后立即清零可变字节缓冲并释放引用，不进入 argv、日志或诊断。

## 3. 进程组隔离与 3 步优雅停服

所有由 `cli-runner.ts` 启动的 `aw` 子进程在全平台启用独立进程组隔离（`detached: true`），防止用户在终端按首次 `Ctrl-C` 时将 `SIGINT` 直接透传至在途写子进程。收到 `POST /api/session/shutdown` 或首次 `SIGINT`/`SIGTERM` 时严格按序执行：

1. 同步标记停服状态，立即以 `503 sessionShuttingDown` 拒绝所有新的 `/api/*` 请求（`POST /api/session/shutdown` 幂等返回当前等待状态）。
2. 主动终止全部在途只读子进程组。
3. 等待当前唯一在途写子进程（如有）自然完成并释放 `AW_HOME` 写锁，随后关闭 HTTP 服务并以退出码 `0` 退出。

等待期间若收到第二次 `SIGINT`/`SIGTERM`，立即强制终止全部在途子进程组并按信号返回 `130` 或 `143`。

## 4. 弱状态与项目历史复核

- **状态所有权**：本机目标偏好、User/Project Intent、插件源配置、插件配置与 `<AW_HOME>/config-profiles/*.json` 均属强配置，只允许通过 CLI 子进程写入；`$AW_HOME/ui-state.json`（`schemaVersion: 1`，记录 `locale`、`onboardingDismissed`、`recentProjects`、`activeProjectRoot: string | null`）属弱状态，损坏或字段非法时自动回退默认空态，绝不阻断控制台或任何 CLI 命令。
- **项目选择迁移**。读盘时将旧 `lastActiveContext` 的 `user` 转为 `null`，项目对象取其 `projectRoot`。项目根须在历史列表内，复核不可用时清空选择。新旧字段同时出现视为非法，后续保存只写 `activeProjectRoot`。
- **仓库根校验与失效保留**：启动 `cwd`/`--cwd` 与用户添加的项目路径均先经 `fs.stat` 确认存在且为目录，再调用 `resolveRequiredCanonicalRepoRoot` 规范化到含 `.git` 或 `pnpm-workspace.yaml` 的仓库根（非仓库目录、普通文件或不存在路径直接拒绝入列）。复核历史条目时同时检查目录仍存在且自身仍等于规范仓库根（防止子仓库删掉 `.git` 后静默归并到父仓库）；失效条目不静默删除，按 `missing` 或 `notRepository` 在侧栏灰显，仅提供「移除记录」（不删磁盘文件）。
- **容量与消歧**：历史项目上限 30 条，超出时淘汰最早的未置顶项（全部 30 条均已置顶时返回 `409 allProjectsPinned`，不静默覆盖）；同名项目自动附最短唯一父路径消歧。

## 5. 界面与配置工作区不变量

- **导航与项目**。侧栏依次为「插件」「配置方案」「Agent」「插件源」。点击项目切换到当前项目，再次点击或清除时将 `activeProjectRoot` 置为 `null`，仅显示全局内容。项目记录可置顶或移除，移除记录保留磁盘文件。读取按实体、项目根、语言和配置层区分，切换时只展示与当前键匹配的内容。`LatestAsyncTask` 用取消信号和递增序号丢弃过期回包。
- **选择文件夹**。`FolderPickerField` 优先请求 `POST /api/fs/pick-directory`。取消保留原值，`409 pickerInProgress` 提示稍候，系统不可用时自动展开只读浏览器与手动输入。添加项目提交时仍由服务端核验仓库根。本地插件源可用 `allowAnyDirectory` 选择普通文件夹。
- **客户端与命令**。`apiClient.ts` 统一处理会话、取消和错误。`GET /api/plugins/:source/:name` 与 `GET /api/sources` 在顶层返回 `commands: RecommendedCliCommand[]`。`RecommendedCommands` 按 `titleKey`、`descriptionKey` 展示用途和适用场景，支持复制完整命令。
- **合并确认与进度**。`OperationProgressModal` 在同窗完成预检、操作和结果核对。L0 仅在低风险且预检明确免确认时直执行。L1 合入专属内容，未披露的额外高危影响在本窗高亮。L2 危险操作仅确认一次。`humanizeEffects.ts` 提供双语影响和诊断说明，原始诊断与回执收在「查看技术详情」。支持流式响应的生命周期、源变更、目标设置与排除、配置写入与生效、方案切换、共享命令包同步使用 `streamNdjson`。它按操作标识读取阶段、插件和 Agent 进度，以终态回执或错误帧结算。断流时提示刷新核对，禁止自动重放写请求。
- **启动更新**。初始化后 `useStartupUpdates` 对未关闭自动检查的源请求只读 `POST /api/sources/:id/check`，并发上限为 2。源变更时中止在途检查并推进序号，结果还须匹配当前源身份。`UpdateWizardModal` 汇总源更新和已装插件升级，可稍后从插件页提示条继续。用户确认后依次启用源，再重新读取已安装状态。同一弹窗内有升级项时进入第二步供用户选择并确认，否则直接完成。重试跳过已成功启用的源。

### 插件与 Agent 管理

- **插件网格**。按状态、搜索词、品类、生效范围和插件源筛选，按 [标准品类](../../reference/manifest-and-config.md) 分组展示双列卡片，隐藏空组。卡片分开展示主操作、描述、状态与范围、来源和版本。`dependencyInstallations` 中仅由依赖引入的插件计入已安装，可按「随依赖」筛选。`extraObserved`、遗留命令包、下架项和 `residualConfigs` 汇入「需关注与清理」。清理受管输出与删除本机配置须区分，保留的配置可在重装时复用。
- **一键同步**。预览全局与当前项目需升级、修复或刷新配置的插件和 Agent，确认后同窗同步。全部健康时可主动核对。
- **插件页**。卡片进入主画布，共用页头集中显示范围与插件级操作。可配置插件提供「概览与状态」和「配置」双标签，切换保留草稿。安装和单独安装共用范围选择窗，未选项目时禁用项目安装。移除当前项目需求与全局卸载分开，提示依赖阻断和删除个人配置的后果。概览用 SVG 连线和可跳转的 HTML 节点展示上游、当前插件和下游，省略空侧列。
- **单 Agent 操作**。每项直接显示两行，首行列出名称、状态、版本与操作，次行说明范围、路径或异常原因。待更新和异常项分别用定向同步更新或恢复，就绪项用重建重新同步，已排除项恢复启用。更多菜单按状态提供重新同步、仅清理此 Agent 输出（保留声明）和排除。
- **Agent 页**。双列卡片按 `installations[]` 展示安装形态、实测版本、最低要求 `minimumVersion` 与入口，说明缺失、不支持或无法确认时的恢复步骤。通用输出无需检测，也没有独立代理进程。
- **网络代理**。全局可跟随终端或自定义，Agent 可沿用全局、直连或自定义。直连忽略全局与终端代理。`GET /api/proxy` 返回脱敏视图，`PUT /api/proxy` 每次只改一个范围，拒绝回写 `://***@` 占位地址。自定义端点经 `--url-stdin` 交给 CLI，由 CLI 持锁原子更新强配置 `<AW_HOME>/network-proxy.json`。覆盖顺序与生效进程见 [CLI 合同](../../reference/cli.md)。

### 配置与配置方案

- **跨层草稿**。`ConfigWorkspace` 根据配置 schema 的 `presentation` 和配置读取结果渲染表单。196px 配置层边栏（Layer Rail）列出通用设置和可配置 Agent，标明沿用、已覆盖或待保存。切层保留修改，底栏汇总修改层数。嵌套对象数组通过对话框聚焦编辑。
- **内联推荐**。`ConfigSuggestionsController` 在进入或切层时后台预加载声明了推荐的字段，并发上限为 2。按插件、层、字段路径与依赖值缓存，依赖变化后防抖 350ms 再局部刷新。字段内可选择单值、预览并应用组合建议或手动刷新，失败可就地重试，表单仍可编辑。
- **双向 JSON**。表单和 JSON 共用草稿，可编辑或复制当前层或整插件各层。语法或字段校验失败时阻止保存。已配置敏感值显示和复制为 `[redacted]`，保留占位符不修改，输入其他非空字符串表示替换，删除键或设为 `null` 表示清除凭据。
- **保存差异**。「仅保存」和「保存并生效」均按层逐字段确认差异，说明清除覆盖后的实际回退值，对替换与清除凭据醒目标注，技术补丁默认折叠。确认后在同窗显示进度，以一次 `plugin config patch --value-stdin` 原子写入同一插件的全部变更层，按需执行一次 `--apply`。保存成功但刷新失败时保留配置，可重试生效。
- **配置方案**。列表展开显示逐字段差异与真实回退落点，可用当前配置更新快照。`ProfileEditorView` 复用字段渲染器、内联推荐与当前层双向 JSON 编辑器，以 `set`、`unset`、`excluded` 保留跨插件和跨层草稿。通过方案的 `config-view` 和 `suggestions` 路由传入草稿，联合校验修改，离开前保护未保存内容。
- **方案切换**。确认窗显示 `previewTargets`、`previewCommandPackages` 和逐 Agent 进度。版本、原生工具或独立共享命令包落后时，可显式升级同步后重新预检。已保存但部分未生效时重试生效，半写中断时重新应用，断流无终态时刷新核对。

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
| 本地 `directory` | 文件夹 | Folder | 指本机磁盘目录与内置只读文件夹浏览器 |
| 宿主平台（`target` / `platform`） | Agent | Agent | 面向终端用户称宿主客户端为「Agent」；仅技术命令说明可保留 `--target`/`--platform` 参数名 |
| `subagent` / 执行器 | 子代理 / 执行器 | Subagent / Executor | 与宿主 Agent 区分：外部或委托运行体称「子代理」或「执行器」 |
| `project` 范围 | 当前项目 | Current project | 仅指选中的代码仓库 |
| `user` 范围 | 全局 | Global | 指个人跨项目使用的配置或安装位置 |
| `generic` 目标 | 通用输出（Skills 与共享命令） | Generic output (Skills & shared commands) | 准确反映当前能力（通用 Skills 与本机共享托管命令及平台配置快照），不称「仅 Skills」 |
| 配置方案（`config profile`） | 配置方案 | Config profile | 外置跨插件配置快照，按值比对当前生效配置；`profile` 正式归属配置方案 |
| 配置层（`config layer`） | 通用设置 / Agent 配置层 | Shared settings / Agent layer | 取代旧「配置 profile」称谓；主界面展示「通用设置」或具体 Agent 名称 |

### 动作与后果区分词

界面与插件说明必须明确保留以下后果边界，绝不混用动词或掩盖状态：

| 后果维度 | 简体中文标准表述 | English standard wording | 必须保留的区分 |
| --- | --- | --- | --- |
| 保存配置 vs 应用生效 | `仅保存` / `保存并生效` / `已保存，尚未生效` / `重试生效` | `Save only` / `Save & apply` / `Saved, not yet applied` / `Retry apply` | 保存成功后若应用失败，保留已保存配置，绝不回报为「保存失败」或「未修改」 |
| 配置方案切换失败三态 | `已保存，部分未生效（重试生效）` / `配置半写中断（重新应用）` / `连接中断，未收到最终结果（刷新核对）` | `Saved, partially applied (Retry apply)` / `Interrupted mid-write (Reapply)` / `Connection lost before final result (Refresh & check)` | 严格区分全部已保存但刷新部分失败、写盘受控中断半写与无终态回执断流，断流不猜测半写结果 |
| 清除此层设置（`unset`）回退 | `清除此层设置 → 沿用通用设置 / 使用默认值 / 未设置 / 回退值无效（需修正）` | `Clear this layer → Inherits shared settings / Uses default / Not set / Fallback value invalid (needs fix)` | 必须按真实回退投影展示落点，严禁笼统称「恢复默认」 |
| 更新配置方案快照 | `用当前配置更新` | `Update from current` | 仅按方案既有纳管范围覆写方案文件，不修改当前生效配置或已安装输出 |
| 更新插件源 vs 升级插件 | `检查更新` / `启用新版本` / `插件源已更新，已安装插件尚未升级` | `Check for updates` / `Activate update` / `Plugin source updated; installed plugins are not upgraded automatically` | 同步/启用插件源不等于升级已安装插件 |
| 移除项目需求 vs 移除记录 vs 删除输出 | `仅从当前项目移除` / `移除记录（不删磁盘文件）` / `移除并清理已交付输出` | `Remove from current project only` / `Remove from list (keeps files on disk)` / `Remove and clean managed outputs` | 取消项目需求、移除失效历史条目与删除磁盘受管输出严格区分；永不删除 foreign/shared 内容 |
| 多目标执行结果状态 | `已生效` / `部分交付` / `受阻` / `失败` / `未确认` | `Applied` / `Partial` / `Blocked` / `Failed` / `Unconfirmed` | 保留 CLI 四态（`success`/`partial`/`blocked`/`failed`）与逐 Agent 真实结果，绝不把 `unconfirmed`/未知显示为「已就绪」或「未安装」 |
| 缺译原文回退标记 | `· 英文原文`（按 `defaultLocale` 推导） | `· Chinese original`（按 `defaultLocale` 推导） | 仅当 `fallbackUsed === true` 且原文主语言与当前界面语言不同时展示轻量纯排版提示 |

### 禁止在用户界面直出的内部源码词

控制台主界面、引导文案与插件用户译文均采用本表术语。禁词清单由 [双语术语测试](../../../packages/web-ui/tests/i18n-and-terminology.test.ts) 维护。原始命令参数和折叠技术详情保留排障所需的精确拼写。

- 避免暴露内部存储版本和字段名。通用层根据含义写作「全部 Agent / All Agents」或「通用设置 / Shared settings」，平台专属字段写作「仅当前 Agent 适用 / Agent-specific」。
- 执行器按配置标题展示，例如「外部执行器 / External executors」。
- 位置写作「全局」或「当前项目」，已启用的插件源版本写作「当前已启用版本 / Current active version」。
