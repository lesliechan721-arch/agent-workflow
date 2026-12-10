# Web Feedback 运行、命令与数据协议参考

需要核对 5 组托管子命令参数/输出/退出码、Chrome 扩展与离线配对流程、落盘批次 Schema、隐私脱敏规则或故障恢复时读取。

## 1. 托管子命令详细契约

所有命令通过 `{{aw.command}}` 调用，支持 `--json` 输出结构化 JSON。退出码统一约定：`0` 成功、`1` 运行失败、`2` 参数或校验无效。

### 1.1 `pack` — 打包单页或全屏多候选对比壳

```bash
# 单页模式（离线自包含，单页自动隐藏候选切换与偏好芯片）
{{aw.command}} pack --input <html-file> --out <out.html> [--title <text>] [--revision <id>] --json

# 多候选模式（≥2 个独立 HTML，每候选独立 100vw×100vh <iframe srcdoc>）
{{aw.command}} pack \
  --candidate "<ID>:<Label>=<html-file>" \
  --candidate "<ID2>:<Label2>=<html-file>" \
  [--selection-mode single|multi] \
  [--revision <id>] \
  [--title <text>] \
  --out <compare.html> --json
```

- **成功输出**：`{ "ok": true, "mode": "standalone" | "compare", "out": "<abs-path>", "candidates": ["A", "B"], "bytes": 48210 }`（单页模式为 `"candidates": []`）。
- **关键行为**：零外部 `http(s)://` 请求；多候选切换 `A↔B` 使用 `visibility: hidden` 保留各候选滚动位置与内部表单/交互状态；内联脚本与页面源文均转义 `</` → `<\/` 与 `<!--` → `<\!--`；浮层内置单行配对码入口，可选直连本机 `receiver` 一键落盘。
- **典型错误**：缺少输入文件返回 exit `1`、`code: "inputNotFound"`；`--input` 与 `--candidate` 混用、候选少于 2 个或参数缺失返回 exit `2`。

### 1.2 `overlay-path` — 获取 `overlay.js` 绝对路径

```bash
{{aw.command}} overlay-path --json
```

- **成功输出**：`{ "ok": true, "path": "<abs-path-to-overlay.js>", "version": "0.1.0" }`。
- **宿主权限**：只读命令，支持权限投影的 Native 平台默认归入 `allow`。

### 1.3 `receiver` — 短期本地回环接收器

```bash
{{aw.command}} receiver start --out <dir> [--ttl-minutes <n>] --json
{{aw.command}} receiver status --out <dir> --json
{{aw.command}} receiver extend --out <dir> [--minutes <n>] --json
{{aw.command}} receiver stop --out <dir> --json
```

- **`start`**：仅绑定 `127.0.0.1:0`（绝不绑定 `0.0.0.0`），生成 32 字节 CSPRNG Bearer token 与单行配对码 `http://127.0.0.1:<port>#<64-hex-token>`，以 POSIX `0600` 写入 `<out>/session.json`。默认空闲超时 `60` 分钟、累计硬上限 `4` 小时。
  - 成功返回：`{ "ok": true, "sessionId": "wf-...", "endpoint": "http://127.0.0.1:<port>", "pairCode": "http://127.0.0.1:<port>#<token>", "outDir": "<abs-dir>", "expiresAt": "<ISO-8601>" }`。
  - 防重入：启动前探活既有 `<out>/session.json` 并校验输出目录所有权锁；若同目录已有存活实例（即使其 `session.json` 损坏或不可探活）则 fail-closed 返回 exit `1`、`code: "receiverAlreadyRunning"`（可探活时附 `endpoint`），绝不静默覆盖旧进程。
- **`status`**（只读，支持通用命令权限投影的 5 个 Native 宿主 Codex / Claude Code / Antigravity / OpenCode / Grok 默认 `allow`，Pi / Copilot 回报 `invocationPolicyNotApplied`，`generic` 跳过）：返回以下三态之一：
  - `state: "running"`（含 `sessionId`、`pid`、`endpoint`、`outDir`、`createdAt`、`expiresAt`、`batchCount`）
  - `state: "stopped"`（含 `reason: "user-stop" | "idle-timeout" | "hard-cap" | "not-running"`、`batchCount`）
  - `state: "stale"`（含 `detail`、`batchCount`；用于进程已退出但未正常落盘终态，或 `session.json` 损坏/探活失败时；若关联进程仍在运行，启动/停机仍按活进程边界 fail-closed）
  - `GET /health` 仅返回 `{ ok: true, sessionId, expiresAt, batchCount, outLabel }`，不暴露完整绝对路径，且**不刷新**空闲 TTL。
- **`extend`**：经鉴权 `POST /extend` 延长空闲超时（默认 `--minutes 30`，不超过 `createdAt + 4h` 硬上限），返回新的 `expiresAt`。
- **`stop`**：经鉴权 `POST /stop` 通知优雅停机（`≤2s` 停止监听、`≤3s` 收尾连接），退出前原子写回 `session.json` 为 `state: "stopped", reason: "user-stop"` 并彻底清除 `token`；**绝不删除** `batches/`、`attachments/` 或任何外部文件。当 `session.json` 损坏导致无法鉴权停机，或无法确认活进程已退出时，返回 exit `1`、`state: "stop-unconfirmed"`、`code: "stopUnconfirmed"`，绝不按进程名或裸 PID 强杀。

### 1.4 `ingest` — 校验并落盘 JSON 载荷

```bash
# 从 agent-browser eval 管道读取（必须用 exportRaw()，严禁外包 JSON.stringify）
agent-browser --session "$S" eval "window.__wf.exportRaw()" \
  | {{aw.command}} ingest --out <dir> --stdin --json

# 从用户离线下载的 JSON 文件导入
{{aw.command}} ingest --out <dir> --file ./feedback-export.json --json
```

- **成功输出（零 base64）**：`{ "ok": true, "batchId": "batch-001", "deduplicated": false, "jsonPath": "<abs>/batches/batch-001.json", "markdownPath": "<abs>/batches/batch-001.md", "annotationCount": 4, "attachmentCount": 1 }`。
- **幂等与冲突**：相同 `idempotencyKey` + 相同规范载荷哈希返回 exit `0`、`deduplicated: true` 并返回原 `batchId`；相同 `idempotencyKey` 但载荷不同返回 exit `1`、`code: "idempotencyConflict"`。

### 1.5 `extension` — 导出自包含 Chrome MV3 扩展

```bash
{{aw.command}} extension export --out <dir> --json
```

- 导出自包含 Manifest V3 目录（`manifest.json`、`background.js`、`popup.html`、`popup.js`、`overlay.js` 与 `.wf-extension-meta.json`）：
  - **首次导出**（目标目录不存在）：先在同级临时目录暂存全部文件与 `.wf-extension-meta.json`，再对目录执行原子重命名发布。
  - **已有目录更新**：校验 `.wf-extension-meta.json` 归属后逐文件原子更新自有文件（遇未归属同名文件返回 `extensionOutputConflict` 拒绝覆盖），**保留全部 foreign 文件**；中途失败会回滚本次新增文件并可安全重试。

## 2. 扩展、离线与受控浏览器配对流程

### 2.1 Chrome MV3 扩展（已登录日常网页 / 严格 CSP）

1. 首次使用或插件升级后执行 `extension export --out <dir>`，引导用户在 `chrome://extensions` 打开「开发者模式」并选择「加载已解压的扩展程序」（升级覆盖同目录后点扩展卡片刷新即可）。
2. 执行 `receiver start --out <feedback-dir>` 获取单行 `pairCode`。
3. 用户在目标已登录标签页点击扩展图标打开弹窗，粘贴 `pairCode`（弹窗校验 `/health` 与倒计时，凭证仅存 `chrome.storage.local`，绝不进入网页 DOM），点击「开始批注」借 `activeTab` 在 `ISOLATED` world 免刷新挂载浮层。
4. 未点击触发的其他标签页绝不被注入或读取；提交经扩展后台 Service Worker 代理（`Origin: chrome-extension://<id>` + `Authorization: Bearer <token>`），绕过目标页 `connect-src` CSP。
5. 受限页（`chrome://`、`chrome-extension://`、`about:`、Chrome Web Store、未开启「允许访问文件网址」的 `file://`）会在弹窗显示明确中文原因与恢复指引。

### 2.2 离线 `pack` 页直连 `receiver`

- 单页或 `compare.html`（`file://`）无需安装扩展即可在浮层配对入口粘贴同一单行 `pairCode`；接收器放行 `Origin: null` 的 `OPTIONS` CORS + `Access-Control-Allow-Private-Network: true` 预检并校验 Bearer token，实现一键直连落盘。
- 跨站 `http(s)://` 页面发起的请求会被接收器以 `403` 拒绝（仅放行无 `Origin`、`Origin: null` 与 `Origin: chrome-extension://<id>`，全路由校验 `Host` 为 `127.0.0.1:<port>` 或 `localhost:<port>`）。

### 2.3 受控浏览器（`agent-browser`）与快捷键行为

- 浮层提供底部可拖拽暗炭单行胶囊（双击复位；单页隐藏候选切换与偏好芯片）、批注轻清单、原位编号钉（悬停预览/点击编辑）与居中发送前汇总核对卡。
- 4 类工具：单元素点选（全屏透明遮罩拦截原页面点击与跨源 `<iframe>`，提供 `↑ 选父级`；跨源 `<iframe>`/closed Shadow DOM/`<canvas>` 降级为 `precision: "region-fallback"`）、划词批注（透传选文，保留完整选文与前后各最多 40 字上下文）、框选空白区域（存视口 `rect` 与 `scroll`）、整页意见。
- 快捷键：`⌘/Ctrl+Enter` 保存、`Enter` 换行、`Esc` 逐层关闭或退出批注态、`←`/`→` 切换多候选；输入框聚焦或 IME 组合输入（`isComposing === true` / `keyCode === 229`）期间全路径不误触发。

## 3. 批次目录与 Schema 约定

```text
<out>/
├── session.json                 # POSIX 0600；运行态含 token，退出前原子改写 stopped 并清 token
├── batches/
│   ├── batch-001.json           # 只读不可覆盖；已剥离 dataBase64
│   └── batch-001.md             # 零 base64，图片为 attachments/<id>.<ext> 相对链接，含非批准声明
└── attachments/
    └── <id>.<ext>               # 经魔数校验解码的真实图片文件
```

- **`FeedbackBatch` 字段**：
  - `schemaVersion`: `1`
  - `batchId`: `"batch-001"`, `"batch-002"`, ...（进程内串行队列独占号段落盘，同一会话可连续发送多批）
  - `idempotencyKey`: 客户端按批生成的 UUID（重试保持不变，成功后清空草稿并换新 key）
  - `submittedAt`: 落盘时间 ISO-8601
  - `source`: `"offline-html" | "compare-shell" | "agent-browser" | "chrome-extension"`
  - `title` / `revision`: 字符串或 `null`
  - `candidates`: `Array<{ id, label }>` 或单页 `null`
  - `preference`: 单页 `null`；多候选为 `{ status: "unanswered" }` | `{ status: "preferred", mode: "single" | "multi", candidateIds: string[] }` | `{ status: "deferred" }` | `{ status: "none_fit" }`
  - `annotations[]`: 每项含 `id`、`createdAt`、`pagePath`、`candidateId`（单页 `null`）、`viewport: { w, h }`、`target`、`comment`、`attachments: AttachmentRef[]`
  - `summaryNote`: 汇总卡可选总备注或 `null`
  - `verdictSemantics`: 硬编码 `"feedback-only"`（绝不代表批准或接受）
- **`TargetSnapshot` 4 类结构**：
  - `element`: `precision`（`"element" | "region-fallback"`）、`tag`、`role`、`text`（≤120 字，密码/表单输入仅取 `aria-label`/`placeholder`）、`containerLabel`、`sourceRef`（最近 `[data-source-ref]`）、`stableId`、`selectorHint`、`rect`、`point`、`depthAdjusted`
  - `text`: `precision: "text"`、`quote`（完整原选文）、`prefix`（≤40 字）、`suffix`（≤40 字）、`containerLabel`、`sourceRef`、`rect`
  - `area`: `precision: "area"`、`rect: { x, y, w, h }`、`scroll: { x, y }`
  - `page`: `precision: "page"`
- **`AttachmentRef` 字段**：`id`、`filename`（清洗后的 basename）、`mime`、`bytes`（解码后字节数）、`sha256`、`relPath`（`attachments/<id>.<ext>`）。
- **离线复制 Markdown 图片占位（零 base64）**：`[image: <filename> (未随纯文本复制，请通过导出 JSON 或本地接收器提交)]`。

## 4. 容量限制、隐私脱敏与失败恢复

- **图片与请求体上限**（浮层前端预校验 + 后端权威校验）：
  - 白名单格式与魔数严格匹配：PNG（`.png`）、JPEG（`.jpg`）、GIF（`.gif`）、WebP（`.webp`）；一律拒绝 `svg`、`html` 或伪造后缀。
  - 解码后单图 `≤ 10 MiB`、单批最多 `20` 张图、请求体总计 `≤ 32 MiB`。
- **URL 与表单隐私脱敏**（前端与后端双重执行）：
  - `pagePath` 保留 `pathname` + 非敏感 `hash` 路由（如 `#/orders/123`）。
  - 默认剥离全部 URL `query`（`?...`）、剥离 hash 内 `?` 后的查询串，以及含敏感键名（`token`、`access_token`、`id_token`、`code`、`key`、`secret`、`auth`、`sig`、`session`、`jwt`、`password`、`apikey`、`api_key`、`bearer`）的 hash 片段。
  - 绝不自动采集 `input[type="password"]` 或表单输入值。
- **常见失败与恢复指引**：

| 现象 / 错误码 | 原因与处理 |
| --- | --- |
| `receiverAlreadyRunning` | 目标目录已有存活接收器（或活进程元数据损坏但仍持有目录锁）；先跑 `receiver status --out <dir> --json`，可连通时复用或 `receiver stop` 后再启动；元数据已损坏且进程仍存活时需人工排查确认进程退出，不可盲杀 |
| `stopUnconfirmed` | `session.json` 损坏无法鉴权或无法确认活进程已退出；如实告知用户核查端口/进程，不按进程名或裸 PID 盲杀，已有 `batches/` 保持完好 |
| `state: "stale"`（已退出进程残余或损坏自有 `session.json`） | 弱状态损坏不阻断读取既有 `batches/` 与 `attachments/`；确认原接收器进程已退出后可直接重跑 `receiver start` 恢复（若原进程仍存活，`start` 仍返回 `receiverAlreadyRunning`、`stop` 返回 `stopUnconfirmed`） |
| `sessionConflict`（`state: "stale", code: "sessionConflict"`） | 目标目录的 `session.json` 为异源文件、符号链接/非普通文件，或 `outDir` 与当前 `--out` 目录不匹配；`start` / `stop` / `extend` 均拒绝认领且绝不覆盖原文件，需先人工检查并移开冲突文件，或换用新的 `--out` 目录 |
| `idempotencyConflict` / HTTP `409` | 同一 `idempotencyKey` 发送了不同载荷；不要覆盖既有批次，核对是否重复导入了篡改载荷 |
| 浮层提交断连 / `401` / 超时过期 | 浮层保留全部未提交批注与图片草稿；重跑 `receiver start`（或 `extend`）后重新粘贴 `pairCode` 重试，或改用「复制 Markdown」/「下载 JSON」+ `ingest --file` |
| 同源硬刷新后图片缺失 | 文字草稿经 `sessionStorage` 尽力恢复，图片二进制不跨硬刷新保留；按浮层提示重新粘贴图片或移除后再提交 |
