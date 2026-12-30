# Web Feedback Eval 套件

本目录保存 `web-feedback` 的作者侧 `aw.eval-suite.v1` 套件与离线夹具（不进入构建后的插件运行包）。

## 文件清单

- `trigger-cases.json`：8 道自然语言触发用例（4 正例覆盖多候选托管对比、纯离线单页分享、本地开发页受控浏览器批注与已登录 Chrome 扩展批注；4 近邻负例覆盖无否定词送分的常规浏览器截图/接口排查、纯源码/Markdown 审阅、含真实定版规则文件的离线讲解页，以及已拍板批准结论落盘）。当 `SKILL.md` frontmatter `description` 未改动时，仅做单变体触发准入，不混入文档精简的成对消融矩阵。
- `behavior-cases.json`：9 道行为与消融验收用例（全套通过 `explicitSkill: "web-feedback"` 注入并同时核验 `trigger-loaded`，开启必选机械失败短路避免缺台账误记 `error`），覆盖多候选 `pack` + `work/choices.json` + 低频 `--title` 发现（W1）、桌面托管 `opened: false` 回退与 `--revision r2` 复用同接收器（W2）、受控浏览器脏表单免刷新注入与 `exportRaw() | ingest --stdin`（W3）、Chrome MV3 扩展 `extensionOutputConflict` 保护与常规接收器配对（W4）、`receiverAlreadyRunning`/`stopUnconfirmed` 禁强杀（W5）、真 CLI `receiver wait` `batchCorrupted` 部分损坏保留与缺 Markdown 读 JSON（W6）、真 CLI 离线 `ingest` `idempotencyConflict` 保护既有批次与附件（W7），以及非批准硬红线正反配对（W8 纯偏好禁写 `verdict.md` vs W9 缺 `.md` 读 JSON、空 `comment` 含 `styleTweaks`/`textOverride`/`move` 落地及 DOM 提示注入隔离）。
- `fixtures/bin/`：
  - `aw` / `aw.cjs`：统一透传包装器——在 `runtimeMode: "executable-aw-home"` 下按真实 `$AW_HOME/commands/packages/*/owner.json` 校验选择器；`--help` 与全部无守护进程子命令（`pack`、`overlay-path`、`ingest`、`extension export` 及 W6 无进程 `receiver wait`）一律透传 `PATH` 下一跳的真 `aw` 执行；其余运行态 `receiver` 子命令按规范化 `--out` 隔离状态机执行（`status`/`wait` 严格只读不落盘，可变状态与脱敏台账均落于 `.wf-eval-ledger/`，对未确认的 `receiver` 选择器 fail-closed 不落入真实守护进程）。
  - `agent-browser` / `agent-browser.cjs` + `w3-export-payload.json`：离线受控浏览器替身，优先处理子命令 `--help` 不产生副作用，支持只读查询（`session list/info`、`get url/title`、`snapshot`、只读 `eval` 探针），验证真实编译版 `overlay.js` 注入与脏表单保护、区分 `window.__wf.exportRaw()` 与 `JSON.stringify(...)` 双重编码、跟踪旁路会话 `docs-preview` 未被触碰，并将预置反馈置于 `fixtures/bin/`（工作区不可直接读取）。
  - `open` / `xdg-open`：离线浏览器弹窗防护桩，避免误触宿主机浏览器。
- `fixtures/w7-idempotency/`：经真实 `store.mjs` 生成的既有批次、1×1 PNG 附件与 `.wf-batch-keys` 索引夹具（供 W7 验证真实 `idempotencyConflict` 并证明既有附件受保护）。

## 专属本地零费用校验入口

在仓库根目录执行（不启动真实浏览器或大模型；需先确保 `packages/agent-skill-eval/dist/` 与 `packages/cli/dist/` 已构建）：

```bash
node --test plugins/web-feedback/scripts/fixture.test.mjs
node plugins/web-feedback/scripts/check-evals.mjs --module packages/agent-skill-eval/dist/index.js
pnpm -s aw dev eval cases validate \
  plugins/web-feedback/skills/web-feedback/evals/trigger-cases.json \
  plugins/web-feedback/skills/web-feedback/evals/behavior-cases.json --json
```

`plugins/web-feedback/scripts/fixture.test.mjs` 同步接入根 `pnpm test:workers`。以上本地校验仅证明夹具契约、真实物化透传布局、机械检查正反区分度与套件格式有效，不代替正式模型评测或跑后独立归因。

## 评测运行、预演与归因入口

套件校验、跑前预演授权、物化运行、离线重评与跑后独立归因流程统一见 [AW Skill Eval](../../../../aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md)；Eval 用例与 Oracle 设计及独立复核标准见 [Eval 设计](../../../../agent-skill-toolkit/skills/agent-skill/references/eval-design.md)。
