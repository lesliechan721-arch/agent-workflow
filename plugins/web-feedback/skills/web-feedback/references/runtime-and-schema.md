# Web Feedback 运行、命令与数据协议参考

需要核对 5 组托管子命令的完整参数/返回值、Chrome 扩展与离线配对边界、落盘批次 Schema 或故障错误码恢复时读取。

## 1. 托管子命令契约

所有命令通过 `{{aw.command}}` 调用，支持 `--help` 与 `--json`。退出码统一约定：`0` 成功、`1` 运行或状态错误、`2` 参数或载荷无效。

### 1.1 `pack` — 打包单页或全屏多候选对比壳

```bash
# 单页模式（单页自动隐藏候选切换与候选主偏好芯片；可选 --choices 展示细项偏好）
{{aw.command}} pack --input <html-file> --out <out.html> [--choices <choices.json>] [--title <text>] [--revision <id>] --json

# 多候选模式（≥2 个独立 HTML，每候选独立 100vw×100vh 隔离框架）
{{aw.command}} pack \
  --candidate "<ID>:<Label>=<html-file>" \
  --candidate "<ID2>:<Label2>=<html-file>" \
  [--selection-mode single|multi] \
  [--choices <choices.json>] \
  [--revision <id>] \
  [--title <text>] \
  --out <compare.html> --json
```

- **默认值与约束**：`--selection-mode` 默认 `single`；候选 `ID` 必须唯一且不含 `:` 或 `=`；`--input` 与 `--candidate` 互斥，多候选至少传 2 个。输出 HTML 零外部 `http(s)://` 请求，磁盘文件始终不含接收器 token，切换候选保留各自滚动、交互状态与未保存批注草稿；浮层与落盘 Markdown 在多候选场景统一标注「方案 A / 方案 B」编号（JSON 仍保留原始 `id`），汇总卡中「连接接收器」入口支持粘贴单行配对码直连本机 `receiver`。`pack` 与 `--serve` 均仅面向**可信的本地原型 HTML**。
- **`--choices <choices.json>` 结构**（顶层非空数组，`1..20` 组维度，每组 `2..20` 项选项；维度 `id` 与组内选项 `id` 须唯一，`id` 限 `1..120` 字符、`label` 限 `1..200` 字符）：
  ```json
  [
    {
      "id": "filter-style",
      "label": "筛选区交互",
      "mode": "single",
      "options": [
        { "id": "popover", "label": "顶部弹层", "candidateId": "A", "anchor": "#filter-bar" },
        { "id": "drawer", "label": "右侧抽屉", "candidateId": "B", "anchor": "#filter-bar" },
        { "id": "shared-reset", "label": "保留重置快捷按钮", "candidateIds": ["A", "B"], "anchor": "reset-action" },
        { "id": "tweak", "label": "需局部微调（结合批注说明）" }
      ]
    },
    {
      "id": "a-density",
      "label": "方案 A 列表密度",
      "whenCandidate": "A",
      "options": [
        { "id": "compact", "label": "紧凑" },
        { "id": "comfortable", "label": "舒展" }
      ]
    }
  ]
  ```
  - **维度字段**：`mode` 可选（默认 `"single"`，可设 `"multi"`）；`whenCandidate` 仅多候选模式允许，须为单个已声明候选 `id`（单页模式须省略或 `null`），仅在顶层候选偏好为 `preferred` 且包含该候选 ID 时展开并纳入提交（不随当前浏览标签页切换，未命中维度会被排除出提交且服务端拒收）。
  - **方案归属（`candidateId` / `candidateIds`）**：二者均仅多候选模式允许（单页模式须省略或 `null`）且**互斥**（同一选项不得同时非空）。`candidateIds` 须为 `1..candidates.length` 个去重后的已声明候选 ID；仅 1 个元素时规范化归并到单方案规范态 `{ id, label, candidateId: "A" }`，`≥2` 个元素规范态为 `{ id, label, candidateId: null, candidateIds: ["A", "B"] }`，无归属为 `{ id, label, candidateId: null }`。
  - **可选锚点（`anchor?: string | null`）**：单页与多候选模式均有效。`null` 或省略时不输出该键；非空时须为字符串，trim 后剥离至多 1 个前导 `#` 得到的 `<key>` 须为 `1..120` 个字符且不含控制字符（如 `#` 加 120 字符合法，裸 `#` 拒绝）。
  - **原型锚点写法与查找规则**：目标区块需具备 `data-anchor="<key>"`、`id="<key>"` 或 `a[name="<key>"]`（依赖 `:target`/`hashchange` 显隐的区块建议用 `#` 开头）。点击汇总卡方案胶囊或「定位查看 ↗」后，浮层按 `[data-anchor]` → `#id` → `a[name]` 顺序查找（多处匹配优先首个可见元素）；若 `anchor` 以 `#` 开头且初查未命中可见元素，则切 `location.hash` 后复查；命中时平滑滚动居中并高亮，仍不可见（如位于未打开的页签或弹窗内）时保留方案切换并轻提示（不侵入原型业务脚本点开隐藏页签或弹窗）。
  - **汇总卡胶囊展示**：单方案选项右侧显示 `方案 A ↗`（当前方案无锚点显示 `当前 · 方案 A`，当前方案有锚点显示 `方案 A · 定位 ↗`）；多方案共用选项按声明顺序并列显示多颗胶囊；单页带 `anchor` 或多候选无归属（且无 `whenCandidate`）但带 `anchor` 的选项显示 `定位查看 ↗`（仅属 `whenCandidate` 维度带 `anchor` 时默认跳转该方案并定位）；无方案且无锚点的折中项不显示多余按钮。
- **成功输出**：`{ "ok": true, "mode": "standalone" | "compare", "out": "<abs-path>", "candidates": ["A", "B"], "bytes": 48210 }`（单页模式 `"candidates": []`；声明 `--choices` 时附 `"choiceCount": <n>`）。
- **典型错误**：缺少输入文件或 `--choices` 文件返回 exit `1`、`code: "inputNotFound"`；`--choices` 结构、ID 唯一性、上下限、候选引用互斥/越界或 `anchor` 格式非法返回 exit `2`、`code: "invalidChoices"`（`ingest`/`receiver` 输入侧报 `invalidPayload`）；输入 HTML 末尾停留在未闭合标签/注释/脚本内返回 exit `1`、`code: "invalidHtmlInput"`；参数冲突或格式非法返回 exit `2`、`code: "invalidArguments"`。

### 1.2 `overlay-path` — 获取 `overlay.js` 绝对路径

```bash
{{aw.command}} overlay-path [--json]
```

- **成功输出**：不加 `--json` 直接输出 `overlay.js` 绝对路径；加 `--json` 返回 `{ "ok": true, "path": "<abs-path-to-overlay.js>", "version": "0.1.0" }`。

### 1.3 `receiver` — 短期本地回环接收器

```bash
{{aw.command}} receiver start --out <dir> [--serve <packed.html> [--open]] [--ttl-minutes <n>] --json
{{aw.command}} receiver wait --out <dir> [--cursor <token>] [--timeout-ms <ms>] --json
{{aw.command}} receiver status --out <dir> --json
{{aw.command}} receiver extend --out <dir> [--minutes <n>] --json
{{aw.command}} receiver stop --out <dir> --json
```

- **`start`**：仅绑定 `127.0.0.1` 随机端口，默认空闲超时 `60` 分钟、累计硬上限 `4` 小时。
  - **常规模式**：成功返回 `{ "ok": true, "sessionId": "wf-...", "endpoint": "http://127.0.0.1:<port>", "pairCode": "http://127.0.0.1:<port>#<token>", "outDir": "<abs-dir>", "expiresAt": "<ISO-8601>", "batchCount": <n>, "cursor": "v1:..." }`（不加 `--json` 直接输出 `pairCode`）。
  - **托管预览模式（`--serve <packed.html>`，可选 `--open`）**：
    - 启动前校验 `<packed.html>` 存在（否则 exit `1`、`code: "inputNotFound"`）、体积 `≤32 MiB`（否则 exit `1`、`code: "too_large"`），且为普通文件并包含 `pack` 引导标记（否则 exit `2`、`code: "invalidServeInput"`）；未传 `--serve` 而单独传 `--open` 返回 exit `2`、`code: "invalidArguments"`。
    - 仅面向**可信的本地原型 HTML**：仅在内存中为本会话专属随机路径 `GET /s/<launchToken>/` 的响应注入**仅限健康检查与提交反馈的会话配对凭证**（`window.__WF_AUTO_PAIR__`，不可用于 `extend`/`stop`，浮层启动后立即读取并移除该变量与脚本节点），**绝不修改磁盘 HTML**；会话停止或过期后路径与凭证同步失效。每次 `GET` 实时重读磁盘文件，重跑 `pack` 覆盖同路径（递增 `--revision`）后刷新浏览器即生效，且跨修订草稿按 `revision` 隔离不串档。响应附 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: frame-ancestors 'none'`，仅放行 `Sec-Fetch-Site: none`/`same-origin` 与同源 `Origin`。
    - 返回新增字段：`previewUrl`（`http://127.0.0.1:<port>/s/<launchToken>/`）、`servedFile`（绝对路径）、`opened`（boolean，仅启动器在窗口内返回退出码 `0` 时为 `true`）；若 `--open` 唤起失败或未确认打开（如无头/沙箱环境），仍以 exit `0` 返回可用 `previewUrl` 并附 `opened: false` 与 `openError`，不加 `--json` 时输出 `previewUrl`。
  - 同一输出目录已有存活实例（即使其 `session.json` 损坏）时 fail-closed 返回 exit `1`、`code: "receiverAlreadyRunning"`（可探活时附 `endpoint`）。
- **`wait`**（只读，**不刷新**空闲 TTL，且权限位于只读白名单）：阻塞等待 `<dir>/batches/` 出现不在 `--cursor` 已见集合内的新提交批次（`--cursor` 接收 `v1:...` 区间游标，如 `receiver start`/`status`/上轮 `wait` 返回的 `cursor`，空集为 `v1:`；省略时按命令启动时当前已有批次起算；默认 `--timeout-ms` 为 `600000` 即 10 分钟，支持 `0`–`1800000`）。
  - 收到未见新批次返回 exit `0`、`{ "ok": true, "status": "batch", "batchCount": <n>, "cursor": "v1:...", "batches": [{ "batchId": "batch-NNN", "jsonPath": "<abs>", "markdownPath": "<abs|null>", "submittedAt": "...", "source": "...", "revision": ..., "annotationCount": <n>, "attachmentCount": <n>, "choiceAnswerCount": <n>, "preference": <obj|null>, "summaryNote": <str|null> }] }`（零 base64；同目录若已有未见批次立即返回，并发逆序发布不重报不漏报）。
  - 发现新到达的批次文件损坏或结构无效时返回 exit `1`、`code: "batchCorrupted"`、`status: "corrupted" | "partial"`，并在 `corruptedBatches` 列出受影响 `batchId`/`jsonPath`/`reason`，同时在 `batches` 保留同批可读结果及最新 `cursor`。
  - 接收器已停止返回 exit `0`、`{ "ok": true, "status": "stopped", "reason": "...", "batchCount": <n>, "cursor": "v1:..." }`。
  - 超时返回 exit `0`、`{ "ok": true, "status": "timeout", "state": "running", "batchCount": <n>, "cursor": "v1:..." }`（**不停止**接收器，调用方可沿原 `cursor` 继续下一轮 `wait` 或交用户操作）。
  - `session.json` 损坏/僵死返回 exit `1`、`status: "stale"`、`code: "receiverStale"`（异源冲突时 `code: "sessionConflict"`）。
- **`status`**（只读，**不刷新**空闲 TTL，**绝不输出** `token`、`launchToken` 或 `previewUrl`）：返回以下三态之一（均含 `batchCount` 与 `cursor`）：
  - `state: "running"`（含 `sessionId`、`pid`、`endpoint`、`outDir`、`createdAt`、`expiresAt`、`batchCount`，托管模式下附 `servedFile`）
  - `state: "stopped"`（含 `reason: "user-stop" | "idle-timeout" | "hard-cap" | "not-running"`、`batchCount`）
  - `state: "stale"`（含 `detail`、`batchCount`；若 `session.json` 异源或 `outDir` 失配另附 `code: "sessionConflict"`）
- **`extend`**：延长运行中接收器的空闲超时（`--minutes` 默认 `30`，不超过 `createdAt + 4h` 硬上限），成功返回 `{ "ok": true, "expiresAt": "<ISO-8601>" }`；无法连通或已停止时报 exit `1`、`code: "receiverUnavailable"`。
- **`stop`**：优雅停止接收器并写回 `stopped` 终态（清除 `session.json` 中 `token` 与 `launchToken`），**绝不删除** `batches/` 与 `attachments/`。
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
- **离线 / 托管 `pack` 页直连 `receiver` 与离线导出降噪**：未启 `--serve` 时，本机接收器仍拒绝同源及任意跨站 `http(s)://` 页面直连（返回 `403`）；纯离线 `file://` 打开单页或 `compare.html` 时默认离线简洁态，直接展示「复制 Markdown」「下载 JSON」「预览 Markdown」与「连接接收器」（展开单行配对框粘贴 `pairCode` 一键落盘）。托管模式自动配对与安全边界见上文 §1.3。在在线直连态（托管预览 `--serve`、已配对接收器、已连接 Chrome 扩展）或受控浏览器拉取态且当前**非错误态**时，汇总卡页脚将「下载 JSON」收纳至次要「离线导出 ▾」展开区（关闭汇总卡或切换预览态时自动收起）；处于离线未配对态，或在线提交/连接失败（接收器断开、过期、`401` 或出现错误横幅）时，自动直接展开「下载 JSON」保持一键离线兜底。
- **受控浏览器（`agent-browser`）、顶层穿透与交互提示**：用户在汇总卡点击「锁定本轮」（托管/扩展模式为「发送反馈」）成功后汇总卡自动关闭（失败或离线导出保持弹窗与草稿打开）；受控模式重开汇总卡可见锁定态与「解锁编辑」（修改后自动轮换 `idempotencyKey`）。浮层默认置顶于页面高 `z-index` 层、原生 `[popover]` 下拉菜单与模态 `<dialog>` 之上，拾取期间保持页面可轻关闭弹层（`popover="auto"` / `<dialog closedby="any">`）不提前收起；需要零点击抓取纯悬停弹层时仍可在浏览态用 `Alt+X` 或 `Alt+点击`；多候选聚焦底部方案切换器后可用 `←`/`→` 切换。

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

- **`FeedbackBatch` 字段**（浮层统一提交 `schemaVersion: 2`；服务端兼容接收与读取 `schemaVersion: 1 | 2`，输入侧其余版本拒绝并返回 `unsupportedSchemaVersion`，磁盘未知高版本走 `batchCorrupted` 隔离）：
  - **批次头与主偏好**：`schemaVersion`（`2`，兼容读 `1`）、`batchId`（`batch-001`...）、`idempotencyKey`、`submittedAt`、`source`（`"offline-html" | "compare-shell" | "agent-browser" | "chrome-extension"`）、`title`、`revision`、`candidates`（单页 `null`）、`preference`（单页 `null`；多候选为 `{ status: "unanswered" | "deferred" | "none_fit" }` 或 `{ status: "preferred", mode, candidateIds }`）、`summaryNote`、`verdictSemantics: "feedback-only"`
  - **细项声明与回答**：`choices`（未声明 `--choices` 时为 `null`；非空时选项按 §1.1 规范态落盘）、`choiceAnswers`（`choices` 为 `null` 时须为 `null`；按当前可见维度提交，每项含 `dimensionId` 与 `status: "unanswered" | "deferred" | "none_fit"`，或 `status: "preferred"` 附 `mode` 与 `optionIds`）。落盘 `batch-NNN.md` 与离线复制 Markdown 的 `## 细项偏好` 中，已选选项若绑定了方案且文案开头未自含对应方案编号，自动在末尾附注归属方案（如 `（方案 A）` 或 `（方案 A / 方案 B）`）
  - **批注项 `annotations[]`**：每项含 `id`、`createdAt`、`pagePath`、`candidateId`、`viewport: { w, h }`、`target`、`comment`（存在附件、`styleTweaks`、`textOverride` 或 `move` 时可为空串）、`attachments: AttachmentRef[]`；可选 `styleTweaks?: { property, original, value }[]` 与 `textOverride?: { original, value }`，二者仅允许在 `element` 精度批注上且与 `move` 互斥
- **`TargetSnapshot` 5 类结构**：
  - `element`：`precision`（`"element" | "region-fallback"`，跨源 `<iframe>`/closed Shadow DOM/`<canvas>` 降级为后者）、`tag`、`role`、`text`（≤120 字，密码/表单输入仅取 `aria-label`/`placeholder`）、`containerLabel`、`sourceRef`（最近 `[data-source-ref]`）、`stableId`、`selectorHint`、`rect`、`point`、`depthAdjusted`
  - `text`：`precision: "text"`、`quote`（完整选文）、`prefix`/`suffix`（各 ≤40 字）、`containerLabel`、`sourceRef`、`rect`
  - `area`：`precision: "area"`、`rect: { x, y, w, h }`、`scroll: { x, y }`
  - `page`：`precision: "page"`
  - `move`：`precision: "element-to-element" | "element-to-area"`、`source`（`ElementTarget`）、`destination`（`ElementTarget` 或 `AreaTarget`）、`relation`（`"before" | "after" | "inside" | "to-area"`）、`delta: { dx, dy }`（视觉参考位移；零改写目标 DOM 树）
- **`AttachmentRef`**：`id`、`filename`（清洗后 basename）、`mime`、`bytes`、`sha256`、`relPath`（`attachments/<id>.<ext>`）。离线复制 Markdown 图片占位：`[image: <filename> (未随纯文本复制，请通过导出 JSON 或本地接收器提交)]`（零 base64）。
- **容量与隐私上限**：仅放行魔数匹配的 PNG / JPEG / GIF / WebP（拒绝 `svg`/`html`/伪造后缀）；解码后单图 `≤10 MiB`、单批 `≤20` 张、请求体 `≤32 MiB`。`pagePath` 保留 `pathname` + 非敏感 `hash` 路由，默认剥离 `/s/<64-hex>` 托管令牌前缀、query 及含敏感键名（`token`/`access_token`/`id_token`/`code`/`key`/`secret`/`auth`/`sig`/`session`/`jwt`/`password`/`apikey`/`api_key`/`bearer`）的 hash 片段；不自动采集密码或表单输入值。

## 4. 错误码与恢复表

| 现象 / 错误码 | 原因与处理 |
| --- | --- |
| `invalidChoices` | `pack --choices` 文件 JSON 非法、维度/选项 ID 重复、数量越界、同时提供 `candidateId` 与 `candidateIds`、单页使用候选引用、`candidateIds` 重复/越界或 `anchor` 格式非法（如裸 `#`、超 120 字符或含控制字符）；修正 `choices.json` 后重试（文件不存在报 exit `1` `inputNotFound`；`ingest`/`receiver` 输入侧同类错误报 `invalidPayload`） |
| `unsupportedSchemaVersion` | 输入载荷的 `schemaVersion` 不是 `1` 或 `2`；升级接收器/CLI 或检查导出文件版本后重试（磁盘已有未知高版本批次文件按 `batchCorrupted` 隔离） |
| `invalidHtmlInput` | `pack` 输入 HTML 末尾未闭合标签、注释、`<template>` 或 `<script>`；修复源 HTML 闭合后重试 |
| `invalidServeInput` | `receiver start --serve` 指向非普通文件或并非 `pack` 生成的产物（缺文件报 `inputNotFound`、超 32 MiB 报 `too_large`）；先运行 `pack` 生成产物后再传给 `--serve` |
| `batchCorrupted` | `receiver wait` 发现新落盘的 `batch-NNN.json` 语法或结构损坏；核对 `corruptedBatches` 所列路径（同批可读批次仍保留在 `batches`），修复或排查后再按返回的 `cursor` 继续等待 |
| `extensionOutputConflict` | `extension export` 目标目录存在未归属同名文件或损坏的 `.wf-extension-meta.json`；不要强删他人文件，换用空目录或人工移开冲突文件 |
| `receiverAlreadyRunning` | 目标目录已有存活接收器；先跑 `receiver status --out <dir> --json`（绝不输出 `token`/`launchToken`/`previewUrl`）：仅当前会话仍持有原 `previewUrl`/`pairCode` 且 `servedFile` 匹配时才可复用，否则先 `receiver stop` 再重启；若元数据损坏且进程仍在运行，交用户排查确认退出，不可盲杀 |
| `receiverUnavailable` | `receiver extend` 找不到运行中的可连通接收器；跑 `receiver status` 核实，已停则重新 `receiver start` 并更新 `pairCode` |
| `receiverStale` | `receiver wait` 发现 `session.json` 损坏或进程已异常退出；核对既有 `batches/` 后重新 `receiver start` |
| `status: "stopped"`（`wait` `exit=0`） | 接收器已由用户停止、空闲超时或达 4h 硬上限；核对既有 `batches/`，需继续收集时重新 `receiver start` 并向用户更新 `previewUrl`/`pairCode` |
| `stopUnconfirmed` | 无法鉴权或无法确认活进程退出；如实告知用户核查端口/进程，不按进程名或裸 PID 盲杀，已有 `batches/` 完好 |
| `state: "stale"` | 已退出进程残余或损坏的自有 `session.json`；不影响读取既有 `batches/` 与 `attachments/`，确认原进程已退出后可直接重跑 `receiver start` 恢复 |
| `sessionConflict` | `session.json` 为异源文件、非普通文件或 `outDir` 与 `--out` 不匹配；`start`/`wait`/`stop`/`extend` 均拒绝覆盖或返回冲突，需人工移开冲突文件或换用新 `--out` 目录 |
| `missingAttachments`（`exportRaw()` 抛错） | 受控浏览器发生同源硬刷新导致未提交图片二进制丢失；提示用户在页面对应批注中重新粘贴或移除缺失图片后再执行 `eval ... \| ingest` |
| `idempotencyConflict` / HTTP `409` | 同 `idempotencyKey` 提交了不同载荷；绝不覆盖既有批次，核对是否误导了改动后载荷 |
| `storeCorrupted` | `.wf-batch-keys/` 索引损坏或与 `batches/` 不匹配；保留已有批次文件，核对并修复索引后再重试 |
| 浮层提交断连 / `401` / 超时过期 | 浮层保留全部未提交批注与图片草稿并自动直接展开「下载 JSON」；重跑 `receiver start`（或 `extend`）并重贴 `pairCode` 重试，或改用「复制 Markdown」/「下载 JSON」+ `ingest --file` |
