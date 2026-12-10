# Web Feedback 运行、命令与数据协议参考

需要核对 5 组托管子命令的完整参数/返回值、Chrome 扩展与离线配对边界、落盘批次 Schema 或故障错误码恢复时读取。

## 1. 托管子命令契约

所有命令通过 `{{aw.command}}` 调用，支持 `--help` 与 `--json`。退出码统一约定：`0` 成功、`1` 运行或状态错误、`2` 参数或载荷无效。

### 1.1 `pack` — 打包单页或全屏多候选对比壳

```bash
# 单页模式（单页自动隐藏候选切换与偏好芯片）
{{aw.command}} pack --input <html-file> --out <out.html> [--title <text>] [--revision <id>] --json

# 多候选模式（≥2 个独立 HTML，每候选独立 100vw×100vh 隔离框架）
{{aw.command}} pack \
  --candidate "<ID>:<Label>=<html-file>" \
  --candidate "<ID2>:<Label2>=<html-file>" \
  [--selection-mode single|multi] \
  [--revision <id>] \
  [--title <text>] \
  --out <compare.html> --json
```

- **默认值与约束**：`--selection-mode` 默认 `single`；候选 `ID` 必须唯一且不含 `:` 或 `=`；`--input` 与 `--candidate` 互斥，多候选至少传 2 个。输出 HTML 零外部 `http(s)://` 请求，切换候选保留各自滚动与内部交互状态，浮层内置单行配对码入口支持直连本机 `receiver`。
- **成功输出**：`{ "ok": true, "mode": "standalone" | "compare", "out": "<abs-path>", "candidates": ["A", "B"], "bytes": 48210 }`（单页模式 `"candidates": []`）。
- **典型错误**：缺少输入文件返回 exit `1`、`code: "inputNotFound"`；输入 HTML 末尾停留在未闭合标签/注释/脚本内返回 exit `1`、`code: "invalidHtmlInput"`；参数冲突或格式非法返回 exit `2`、`code: "invalidArguments"`。

### 1.2 `overlay-path` — 获取 `overlay.js` 绝对路径

```bash
{{aw.command}} overlay-path [--json]
```

- **成功输出**：不加 `--json` 直接输出 `overlay.js` 绝对路径；加 `--json` 返回 `{ "ok": true, "path": "<abs-path-to-overlay.js>", "version": "0.1.0" }`。

### 1.3 `receiver` — 短期本地回环接收器

```bash
{{aw.command}} receiver start --out <dir> [--ttl-minutes <n>] --json
{{aw.command}} receiver status --out <dir> --json
{{aw.command}} receiver extend --out <dir> [--minutes <n>] --json
{{aw.command}} receiver stop --out <dir> --json
```

- **`start`**：仅绑定 `127.0.0.1` 随机端口，默认空闲超时 `60` 分钟、累计硬上限 `4` 小时。
  - 成功返回：`{ "ok": true, "sessionId": "wf-...", "endpoint": "http://127.0.0.1:<port>", "pairCode": "http://127.0.0.1:<port>#<token>", "outDir": "<abs-dir>", "expiresAt": "<ISO-8601>" }`（不加 `--json` 直接输出 `pairCode`）。
  - 同一输出目录已有存活实例（即使其 `session.json` 损坏）时 fail-closed 返回 exit `1`、`code: "receiverAlreadyRunning"`（可探活时附 `endpoint`）。
- **`status`**（只读，**不刷新**空闲 TTL）：返回以下三态之一：
  - `state: "running"`（含 `sessionId`、`pid`、`endpoint`、`outDir`、`createdAt`、`expiresAt`、`batchCount`）
  - `state: "stopped"`（含 `reason: "user-stop" | "idle-timeout" | "hard-cap" | "not-running"`、`batchCount`）
  - `state: "stale"`（含 `detail`、`batchCount`；若 `session.json` 异源或 `outDir` 失配另附 `code: "sessionConflict"`）
- **`extend`**：延长运行中接收器的空闲超时（`--minutes` 默认 `30`，不超过 `createdAt + 4h` 硬上限），成功返回 `{ "ok": true, "expiresAt": "<ISO-8601>" }`；无法连通或已停止时报 exit `1`、`code: "receiverUnavailable"`。
- **`stop`**：优雅停止接收器并写回 `stopped` 终态（清除 `session.json` 中 `token`），**绝不删除** `batches/` 与 `attachments/`。
  - 成功或本来未运行时均幂等返回 exit `0`、`{ "ok": true, "state": "stopped", "reason": "user-stop" | "idle-timeout" | "hard-cap" | "not-running", "batchCount": <n> }`。
  - 无法鉴权或无法确认活进程退出时返回 exit `1`、`state: "stop-unconfirmed"`、`code: "stopUnconfirmed"`。

### 1.4 `ingest` — 校验并落盘 JSON 载荷

```bash
# 从 agent-browser eval 管道读取（必须用 exportRaw()，严禁外包 JSON.stringify）
agent-browser --session "$S" eval "window.__wf.exportRaw()" \
  | {{aw.command}} ingest --out <dir> --stdin --json

# 从用户离线下载的 JSON 文件导入
{{aw.command}} ingest --out <dir> --file ./feedback-export.json --json
```

- **成功输出（零 base64）**：`{ "ok": true, "batchId": "batch-001", "deduplicated": false, "jsonPath": "<abs>/batches/batch-001.json", "markdownPath": "<abs>/batches/batch-001.md", "annotationCount": 4, "attachmentCount": 1 }`。
- **幂等与冲突**：同 `idempotencyKey` + 同规范载荷返回 exit `0`、`deduplicated: true` 及原 `batchId`；同 key 异载荷返回 exit `1`、`code: "idempotencyConflict"`。

### 1.5 `extension` — 导出自包含 Chrome MV3 扩展

```bash
{{aw.command}} extension export --out <dir> --json
```

- **成功输出**：`{ "ok": true, "out": "<abs-dir>", "version": "0.1.0", "files": ["background.js", "manifest.json", "overlay.js", "popup.html", "popup.js"] }`（另写入所有权标记 `.wf-extension-meta.json`）。
- **目录保护**：更新已有目录时仅刷新自有文件并保留全部 foreign 文件；若目录含未归属同名文件，返回 exit `1`、`code: "extensionOutputConflict"` 拒绝覆盖。

## 2. 三种入口的配对与边界

- **Chrome MV3 扩展（已登录日常网页 / 严格 CSP）**：
  1. 首次或升级后跑 `extension export --out <dir>`，引导用户在 `chrome://extensions` 打开「开发者模式」并「加载已解压的扩展程序」（升级覆盖同目录后点卡片刷新即可）。
  2. 启动 `receiver start --out <feedback-dir>` 获取 `pairCode`。
  3. 用户在目标标签页点击扩展图标打开弹窗，粘贴 `pairCode`（凭证仅存 `chrome.storage.local`，绝不进入网页 DOM）并点击「开始批注」免刷新挂载；未点击的其他标签页绝不被注入或读取；提交经扩展后台代理绕过目标页 `connect-src` CSP。
  4. 受限页（`chrome://`、`chrome-extension://`、`about:`、Chrome Web Store、未开启「允许访问文件网址」的 `file://`）会在弹窗提示中文原因与恢复方式。
- **离线 `pack` 页直连 `receiver`**：单页或 `compare.html`（`file://`）可在浮层内直接粘贴同一单行 `pairCode` 一键落盘；本地接收器拒绝任意跨站 `http(s)://` 页面直连（返回 `403`）。
- **受控浏览器（`agent-browser`）**：用户在汇总卡点击「完成并锁定本轮」后告知 Agent 拉取（点「解锁继续编辑」并修改后自动轮换 `idempotencyKey`，可连续提交多批）；批注快捷键为 `⌘/Ctrl+Enter` 保存、`Enter` 换行、`Esc` 逐层关闭、`←`/`→` 切候选（输入框聚焦与 IME 组合期间均不误触发）。

## 3. 批次目录、Schema 与隐私上限

```text
<out>/
├── session.json                 # 运行态含 token，退出前清除并写回 stopped
├── batches/
│   ├── batch-001.json           # 只读不可覆盖；已剥离 dataBase64
│   └── batch-001.md             # 零 base64，图片为 ../attachments/<id>.<ext> 相对链接，含非批准声明
└── attachments/
    └── <id>.<ext>               # 经魔数校验解码的真实图片文件
```

- **`FeedbackBatch` 字段**：`schemaVersion: 1`、`batchId`（`batch-001`...）、`idempotencyKey`、`submittedAt`、`source`（`"offline-html" | "compare-shell" | "agent-browser" | "chrome-extension"`）、`title`、`revision`、`candidates`（单页 `null`）、`preference`（单页 `null`；多候选为 `unanswered` / `preferred`（含 `mode` 与 `candidateIds`）/ `deferred` / `none_fit`）、`annotations[]`（`id`、`createdAt`、`pagePath`、`candidateId`、`viewport: { w, h }`、`target`、`comment`、`attachments: AttachmentRef[]`）、`summaryNote`、`verdictSemantics: "feedback-only"`。
- **`TargetSnapshot` 4 类结构**：
  - `element`：`precision`（`"element" | "region-fallback"`，跨源 `<iframe>`/closed Shadow DOM/`<canvas>` 降级为后者）、`tag`、`role`、`text`（≤120 字，密码/表单输入仅取 `aria-label`/`placeholder`）、`containerLabel`、`sourceRef`（最近 `[data-source-ref]`）、`stableId`、`selectorHint`、`rect`、`point`、`depthAdjusted`
  - `text`：`precision: "text"`、`quote`（完整选文）、`prefix`/`suffix`（各 ≤40 字）、`containerLabel`、`sourceRef`、`rect`
  - `area`：`precision: "area"`、`rect: { x, y, w, h }`、`scroll: { x, y }`
  - `page`：`precision: "page"`
- **`AttachmentRef`**：`id`、`filename`（清洗后 basename）、`mime`、`bytes`、`sha256`、`relPath`（`attachments/<id>.<ext>`）。离线复制 Markdown 图片占位：`[image: <filename> (未随纯文本复制，请通过导出 JSON 或本地接收器提交)]`（零 base64）。
- **容量与隐私上限**：仅放行魔数匹配的 PNG / JPEG / GIF / WebP（拒绝 `svg`/`html`/伪造后缀）；解码后单图 `≤10 MiB`、单批 `≤20` 张、请求体 `≤32 MiB`。`pagePath` 保留 `pathname` + 非敏感 `hash` 路由，默认剥离 query 及含敏感键名（`token`/`access_token`/`id_token`/`code`/`key`/`secret`/`auth`/`sig`/`session`/`jwt`/`password`/`apikey`/`api_key`/`bearer`）的 hash 片段；不自动采集密码或表单输入值。

## 4. 错误码与恢复表

| 现象 / 错误码 | 原因与处理 |
| --- | --- |
| `invalidHtmlInput` | `pack` 输入 HTML 末尾未闭合标签、注释、`<template>` 或 `<script>`；修复源 HTML 闭合后重试 |
| `extensionOutputConflict` | `extension export` 目标目录存在未归属同名文件或损坏的 `.wf-extension-meta.json`；不要强删他人文件，换用空目录或人工移开冲突文件 |
| `receiverAlreadyRunning` | 目标目录已有存活接收器；先跑 `receiver status --out <dir> --json`，可连通时复用或 `receiver stop` 后再启；若元数据损坏且进程仍在运行，交用户排查确认退出，不可盲杀 |
| `receiverUnavailable` | `receiver extend` 找不到运行中的可连通接收器；跑 `receiver status` 核实，已停则重新 `receiver start` 并更新 `pairCode` |
| `stopUnconfirmed` | 无法鉴权或无法确认活进程退出；如实告知用户核查端口/进程，不按进程名或裸 PID 盲杀，已有 `batches/` 完好 |
| `state: "stale"` | 已退出进程残余或损坏的自有 `session.json`；不影响读取既有 `batches/` 与 `attachments/`，确认原进程已退出后可直接重跑 `receiver start` 恢复 |
| `sessionConflict` | `session.json` 为异源文件、非普通文件或 `outDir` 与 `--out` 不匹配；`start`/`stop`/`extend` 均拒绝覆盖，需人工移开冲突文件或换用新 `--out` 目录 |
| `missingAttachments`（`exportRaw()` 抛错） | 受控浏览器发生同源硬刷新导致未提交图片二进制丢失；提示用户在页面对应批注中重新粘贴或移除缺失图片后再执行 `eval ... \| ingest` |
| `idempotencyConflict` / HTTP `409` | 同 `idempotencyKey` 提交了不同载荷；绝不覆盖既有批次，核对是否误导了改动后载荷 |
| `storeCorrupted` | `.wf-batch-keys/` 索引损坏或与 `batches/` 不匹配；保留已有批次文件，核对并修复索引后再重试 |
| 浮层提交断连 / `401` / 超时过期 | 浮层保留全部未提交批注与图片草稿；重跑 `receiver start`（或 `extend`）并重贴 `pairCode` 重试，或改用「复制 Markdown」/「下载 JSON」+ `ingest --file` |
