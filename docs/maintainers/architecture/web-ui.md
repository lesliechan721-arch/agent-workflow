# 本地 Web 控制台架构与用户术语表

本主题定义 `aw ui` 本地 Web 控制台的薄壳架构、安全与状态边界、停服协议、配置工作区交互不变量，以及面向控制台界面与全部官方/第三方插件词典的唯一中英用户术语真值表。CLI 命令参数与 JSON 外壳见[CLI 合同](../../reference/cli.md)，插件多语言声明与校验合同见[Manifest 与配置声明合同](../../reference/manifest-and-config.md#插件多语言i18n)，按 OS 浏览器启动器见[平台边界](platforms.md#6-本机浏览器启动器)。

## 1. 薄壳架构与模块边界

`aw ui` 是面向个人本机、用完即停的本地 Web 控制台，后端不持有第二套业务真值，按次启动独立 `aw ... --json` 子进程执行全部读写业务：

| 模块 | 职责与所有权 |
| --- | --- |
| `packages/cli/src/commands/ui.ts` | 解析 `aw ui` 参数（`--port`、`--cwd`、`--no-open`）、拦截非 TTY/CI（退出码 `3`）与 `--json`（退出码 `2`），并处理浏览器打开失败降级打印 |
| `packages/cli/src/ui/server.ts` | 基于 `node:http` 监听 `127.0.0.1`、执行 Host/Origin/Bearer 鉴权、托管 `packages/cli/dist/web/` 静态资源与严格 CSP、维护单飞写护栏与 3 步优雅停服；对 `POST /api/profiles/:id/apply` 按 `Accept: application/x-ndjson` 流式转发进度帧与终态 `result`/`error` 帧（前端断连仅停止响应发送，不强杀在途写子进程并保持写锁直到子进程自然退出） |
| `packages/cli/src/ui/cli-runner.ts` | 使用 `spawn(..., { detached: true, shell: false, windowsHide: true })` 流式收集子进程输出（合计上限 32 MiB）、提供 `runJsonStream` 边读取 `stderr` 边解析带 `protocol: 'aw.progress.v1'` 的 JSONL 进度帧（忽略非协议杂音，保持 `stdout` 仅收唯一 JSON 回执）、透传 `cwd`/stdin/`AbortSignal`，并在全平台隔离终端进程组信号（Windows 结合既有 Job helper 回收进程树） |
| `packages/cli/src/ui/cli-routes.ts` | 将精确 `(method, path)` 读写白名单映射为单次 CLI 命令，涵盖插件生命周期、配置、目标、来源、配置方案（只读 `GET /api/profiles{,/:id}`、`POST /api/profiles/:id/{validate,config-view,suggestions,apply/preview}` 与写入 `POST /api/profiles`、`PUT /api/profiles/:id`、`POST /api/profiles/:id/apply`、`DELETE /api/profiles/:id`）及独立共享命令包同步（`POST /api/commands/:source/:name/sync{,/preview}`） |
| `packages/cli/src/ui/ui-state-store.ts` | `$AW_HOME/ui-state.json` 唯一写者；通过 `safe-fs` 原子替换写入，拒绝 symlink，损坏/非法时 fail-open 回退默认空态 |
| `packages/cli/src/ui/fs-browse.ts` | 内置只读文件夹浏览器与仓库根校验：仅列出子目录名与 `.git`/`pnpm-workspace.yaml` 标记，绝不列出普通文件或读取文件内容 |
| `packages/cli/src/ui/browser-open.ts` | 按 OS 无 shell 唤起系统默认浏览器 |
| `packages/web-ui/`（私有包 `@lesliechan721/aw-web-ui`） | React 19 + TypeScript + Vite + CSS Modules 前端；先构建至自身 `dist/`，再由 CLI `build` 复制到 `packages/cli/dist/web/` 随 `@lesliechan721/aw` 分发（不新增公开 npm 包） |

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

- **状态所有权**：本机目标偏好、User/Project Intent、插件源配置、Config Store v6 与 `<AW_HOME>/config-profiles/*.json` 均属强配置，只允许通过 CLI 子进程写入；`$AW_HOME/ui-state.json`（`schemaVersion: 1`，记录 `locale`、`onboardingDismissed`、`recentProjects`、`lastActiveContext`）属弱状态，损坏或字段非法时自动回退默认空态，绝不阻断控制台或任何 CLI 命令。
- **仓库根校验与失效保留**：启动 `cwd`/`--cwd` 与用户添加的项目路径均先经 `fs.stat` 确认存在且为目录，再调用 `resolveRequiredCanonicalRepoRoot` 规范化到含 `.git` 或 `pnpm-workspace.yaml` 的仓库根（非仓库目录、普通文件或不存在路径直接拒绝入列）。复核历史条目时同时检查目录仍存在且自身仍等于规范仓库根（防止子仓库删掉 `.git` 后静默归并到父仓库）；失效条目不静默删除，按 `missing` 或 `notRepository` 在侧栏灰显，仅提供「移除记录」（不删磁盘文件）。
- **容量与消歧**：历史项目上限 30 条，超出时淘汰最早的未置顶项（全部 30 条均已置顶时返回 `409 allProjectsPinned`，不静默覆盖）；同名项目自动附最短唯一父路径消歧。

## 5. 界面与配置工作区不变量

- **主画布配置工作区**：保留左侧窄项目侧栏，右侧开放主画布切为插件专属配置工作区，消费 `aw plugin config schema <plugin> --locale <locale> --json`（含 `presentation` 投影）与 `aw plugin config get <plugin> --json`。嵌套 2 层对象数组采用原生 `<dialog>` 弹窗聚焦编辑，不手风琴套手风琴；未保存修改（`dirty`）严格锁定在当前所选作用域层，有未保存修改时切换「适用于」层须先确认，确保每次保存严格对应单次原子 `aw plugin config patch --value-stdin`。
- **一级「配置方案」页与离线多插件编辑**：左侧主导航提供一级入口「配置方案 / Config profiles」。列表收起态每行仅保留「切换（当前匹配）」「编辑配置」「删除」3 项操作；行内展开展示逐字段实时差异（`unset` 严格按真实回退投影展示落点，绝不笼统称「恢复默认」）及标题栏右侧「用当前配置更新 / Update from current」按钮。切换弹窗聚焦展示 `previewTargets` / `previewCommandPackages` 与实时 NDJSON 逐 Agent 进度流，清晰区分「已保存，部分未生效 · 重试生效」「配置半写中断 · 重新应用」与「连接中断，未收到最终结果 · 刷新核对」，并在版本/原生工具/独立共享命令包落后阻断态支持先显式升级同步再自动重算返回确认态。离线编辑页复用 `features/config/` 字段渲染器与建议弹窗，以独立三态草稿（`set`/`unset`/`excluded`）保留跨插件/切层未保存修改、经 `POST /api/profiles/:id/{config-view,suggestions}` 透传未保存草稿查询动态建议、支持实时跨插件联合校验并维护独立 `dirty` 离开守卫。
- **语言与动态推荐隔离**：首次打开按浏览器语言自动匹配（`zh*` → `zh-CN`，其余 → `en`），手动切换实时刷新界面文案与插件/配置展示文本；切换语言绝不改变传给配置建议脚本的逻辑 `hint` 与推荐结果。未译或部分缺失译文的插件按 `defaultLocale` 呈现轻量原文回退提示。
- **交互与可访问性底线**：正常已装项静默，仅待更新或异常轻提醒；支持键盘导航与 `:focus-visible`，弹窗/抽屉打开时对主壳设置 `inert` 且 `Esc` 归还焦点；遵守 `prefers-reduced-motion`；中英文在 `1440×900` 与 `960×760` 视口均零横向溢出；使用精简 `1.5px` 线性 SVG，零 Emoji。

---

## 用户术语表

本节是 AW 控制台界面、面向用户的文档以及官方与第三方插件双语词典（`./.agents-plugin/i18n/<locale>.json`）的**唯一中英用户术语真值表**。撰写控制台文案或插件译文时须严格遵循下表映射与后果区分词，保持中英文术语一一对应。

### 核心概念映射

| 内部/技术概念 | 简体中文（`zh-CN`） | English (`en`) | 禁止误用 / 说明 |
| --- | --- | --- | --- |
| `catalog` / `source` | 插件源 | Plugin source | 禁用「插件目录」「目录源」（避免与本地文件夹混淆） |
| 宿主 `marketplace` | 插件市场 | Marketplace | 仅指宿主原生市场登记面（如 Codex/Claude/Copilot marketplace） |
| 本地 `directory` | 文件夹 | Folder | 指本机磁盘目录与内置只读文件夹浏览器 |
| 宿主平台（`target` / `platform`） | Agent | Agent | 面向终端用户称宿主客户端为「Agent」；仅技术命令说明可保留 `--target`/`--platform` 参数名 |
| `subagent` / 执行器 | 子代理 / 执行器 | Subagent / Executor | 与宿主 Agent 区分：外部或委托运行体称「子代理」或「执行器」 |
| `project` 范围 | 项目 | Project | 指当前选中的代码仓库（`--scope project`） |
| `user` 范围 | 所有项目 | All projects | 指个人跨项目全局范围（`--scope user`），详情中可表述为「所有项目通用」/ `Available in all projects` |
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

控制台主界面、引导文案与插件用户译文中，**禁止直接露出**以下内部实现术语（仅技术命令模板折叠区或维护者文档可使用）：

- `Config v5`、`Config Store v6`
- `common`（应译为「全部 Agent」/ `All Agents` 或「通用设置」/ `Shared settings`）
- `platformOnly`（应按上下文表达为「仅当前 Agent 适用」/ `Agent-specific`）
- `subagentCommands`（按配置标题表达，如「外部执行器」/ `External executors`）
- `scope`（按上下文译为「范围」或「所有项目 / 当前项目」）
- `Active`（指已启用的插件源版本，应译为「当前已启用版本」/ `Current active version`）
- `插件目录`（历史误译，统一改为「插件源」或「插件市场」）
