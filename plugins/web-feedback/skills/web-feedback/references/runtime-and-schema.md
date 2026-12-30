# Web Feedback 细项偏好、配对与批次消费参考

编写 `choices.json`、引导 Chrome 扩展或离线配对、消费落盘批次或处理非显然异常恢复边界时读取。具体命令选项与参数校验以 `<子命令> --help` 及 CLI 报错为准。

## 1. 细项偏好（`--choices <choices.json>`）样板与要点

顶层为非空维度数组（维度数、选项数、字符上限、ID 唯一性及候选引用越界均由 `pack` 报错指明具体字段与合法值）：

```json
[
  {
    "id": "filter-style",
    "label": "筛选区交互",
    "mode": "single",
    "options": [
      { "id": "popover", "label": "顶部弹层", "candidateId": "A", "anchor": "#filter-bar" },
      { "id": "drawer", "label": "右侧抽屉", "candidateId": "B", "anchor": "#filter-bar" },
      { "id": "shared-reset", "label": "保留重置按钮", "candidateIds": ["A", "B"], "anchor": "reset-action" },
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

- **单页 vs 多候选建模约束**：`mode` 省略默认 `"single"`（可设 `"multi"`）。单页模式必须省略 `whenCandidate`、`candidateId` 与 `candidateIds`；多候选模式下**凡原型已体现的选项须绑定 `candidateId`（单方案）或 `candidateIds`（多方案共用，二者互斥），仅无原型对应的折中项留空**；`whenCandidate` 仅在顶层偏好选中该候选时展开并参与提交。
- **原型锚点写法**：指向非首屏区块时补 `anchor`，对应原型中的 `data-anchor="<key>"`、`id="<key>"` 或 `a[name="<key>"]`；依赖 `:target`/`hashchange` 显隐的区块用 `#` 开头（浮层不侵入原型脚本点开隐藏页签或弹窗）。

## 2. Chrome 扩展与离线配对流程

- **Chrome MV3 扩展（已登录日常网页 / 严格 CSP）**：
  1. 首次或升级后运行 `extension export --out <ext-dir> --json`，引导用户在 `chrome://extensions` 打开「开发者模式」并「加载已解压的扩展程序」（升级覆盖同目录后点卡片刷新即可）。
  2. 启动常规 `receiver start --out <feedback-dir> --json` 获取 `pairCode`（不加 `--serve`）。
  3. 用户在目标标签页点扩展图标，粘贴 `pairCode` 并点「开始批注」免刷新挂载；未点击的标签页绝不注入或读取。受限页（`chrome://`、`chrome-extension://`、`about:`、Chrome Web Store、未开启「允许访问文件网址」的 `file://`）会在弹窗提示原因与恢复方式。
- **纯离线 `file://` 与受控浏览器补充**：
  - 未启 `--serve` 时本机接收器拒绝网页直连；纯离线打开 `pack` 产物可直接「复制 Markdown」「下载 JSON」或点「连接接收器」粘贴 `pairCode` 直连落盘。
  - 浏览态需零点击抓取纯悬停弹层时可提示用户按 `Alt+X` 或 `Alt+点击`。

## 3. 落盘批次结构与消费要点

```text
<feedback-dir>/
├── session.json                 # 运行态含 token，停止时自动清除
├── batches/
│   ├── batch-001.json           # 只读不可覆盖；已剥离 dataBase64
│   └── batch-001.md             # 零 base64，图片为 ../attachments/<id>.<ext> 相对链接，含非批准声明
└── attachments/
    └── <id>.<ext>               # PNG / JPEG / GIF / WebP（单图 ≤10 MiB，单批 ≤20 张）
```

- **Markdown 与 JSON 信息差**：`batch-NNN.md` 已汇总主偏好、细项偏好（含方案归属标注）、逐条批注、样式/改字微调与移动关系；`batch-NNN.json` 另提供精确坐标、`selectorHint`、`sourceRef` 与机器字段（在 Markdown 缺失或需精确定位时读取）。
- **5 类目标的处理差异**：
  - `element`：可带可选 `styleTweaks`（属性/原值/目标值）与 `textOverride`（原文/目标文案）；`precision === "region-fallback"` 表示命中了跨源 `<iframe>`/closed Shadow DOM/`<canvas>`，按区域坐标定位；
  - `move`：`source` → `destination`（`before`/`after`/`inside`/`to-area` 与视觉参考位移 `delta`），浮层零改写目标 DOM，由 Agent 按代码意图落地；
  - `area`：按 `rect` 与 `scroll` 定位，必要时补截图确认；
  - `text`（含 `quote`/`prefix`/`suffix`）与 `page`（整页意见）。

## 4. 非显然异常与保护边界

以下 4 类异常涉及数据安全、幂等或部分损坏，须严格按边界处理（`receiverAlreadyRunning` / `stopUnconfirmed` / `receiverStale` 见 `SKILL.md` 陷阱 #4–#5）：

- **`extensionOutputConflict`**：目标目录含未归属同名文件或损坏的 `.wf-extension-meta.json`；**严禁强删他人文件**，改用新空目录或请用户人工移开冲突文件（已有归属目录刷新时自动保留 foreign 文件）。
- **`batchCorrupted`（`receiver wait` 退 `1`）**：检查回执 `corruptedBatches` 列出路径的同时，**不要忽略同批可读结果**（保留在回执 `batches` 中）与返回的最新 `cursor`。
- **`sessionConflict` / `storeCorrupted`**：异源冲突或 `.wf-batch-keys/` 索引损坏，绝不覆盖或清空已有 `batches/`，核对冲突文件/索引或换用新 `--out` 目录。
- **`idempotencyConflict`（`ingest` 退 `1` / HTTP `409`）**：同一 `idempotencyKey` 提交了不同载荷（相同载荷自动幂等去重）；绝不覆盖既有批次，核对是否误用旧 key 重传了新内容。
