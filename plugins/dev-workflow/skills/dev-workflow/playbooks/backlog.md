# 积压账本统一分诊与消费（Backlog）

> **审批覆盖规则**：本路线**阶段 1 严守只读、零文件写入（含源码、本仓 Skill 与 `.dev-workflows/backlog.md`）并必须暂停等待用户确认**，覆盖默认自主推进条款。

核实主工作树 `.dev-workflows/backlog.md` 全量 5 类卡或点名 `ID`；一屏四桶汇报暂停，单轮批准后收敛账本并就地消费。权限、读取门控、脱敏、退化与 `scripts/backlog.mjs` 用法以 `references/feedback-backlog.md` 为唯一权威源。

## 阶段 1：只读 4 步分诊（必须暂停）

1. **基线与读入**：运行 `node scripts/backlog.mjs locate --json`（记 `headShortSha`、`sha256` 及 git 分支）与 `node scripts/backlog.mjs list --state all --drift --json`（点名 `ID` 加 `--id <id>` 并明示范围外未核查）；遵守 `references/feedback-backlog.md` 不可信数据与退化规则。
2. **过滤与谓词重核**：按通用读取门控筛出 `重看条件` 未满足的 `deferred` 卡（点名 `ID` 仍查）；结合 `--drift` 逐条对照现行源码、配置、文档或权威 Skill 原文重核 `复核谓词`（只读，**绝不调 `bump`**）。
3. **路由判定（仅对谓词仍成立的卡判定路由，已过期/已修复卡直归 `⚪`；可改派初始 `kind`，不静默改写卡头）**：
   - 仓内代码/文档/测试/设计 → `playbooks/implement.md`、`playbooks/bug-fix.md`、`playbooks/refactor.md`、`playbooks/perf.md` 或 `playbooks/design.md`（含并入 `<task>/spec.md`）；
   - 会话摩擦、常规防呆与**本仓一手 Skill 源码**（`plugins/`、`.agents/skills/`）→ `playbooks/retro.md`（**禁改已安装插件缓存与构建产物**）；
   - 专用手动入口（原生静态防线/棘轮/特例/CI → `dev-guard-author`；仓库 Agent 指令盘点消融 → `audit-agent-content`；运行验证资产 → `dev-verify-author`；形式化验证资产 → `dev-formal-verify-author`；外部/跨仓 Skill → `reflect-agent-skill`）→ 标 **`需手动切入 <entry>`**（附 `ID` 与简明上下文，**禁宣称自动拉起**）；
   - 仅只读缓存外部 Skill → 声明禁改缓存，提示给源码路径、确认复制本地覆盖目录或切 `reflect-agent-skill`。
4. **一屏四行动桶呈现并暂停**：开头写分支、`HEAD` SHA 与证据标注（`实测输出 / 推断 / 未验证`）。消息控约 1 屏（≤35–40 行），**文末禁附大段施工命令或取证附录**；按 4 个互斥行动桶输出（空桶写 `无`）：
   - **`🟢 建议本轮直接做`（硬上限 ≤3 项）**：仅收证据确凿、边界可控、无未决高风险分叉的仓内直做项；超 3 项按杠杆顺延入 `🟡`；
   - **`🟠 待你单独拍板（高风险或有争议）`**：收命中高风险红线（Agent-facing 非机械改、新增/收紧强制门禁或 CI、跨模块契约/状态机/锁/Schema）或存在实质取舍分叉的仓内卡；单列选项与权衡，**严禁纳入一键推荐**。拟走 `playbooks/retro.md` 的高风险卡注明“**选做将先走复盘前置独立复核**”（显式点名 `--id` 命中单张高风险 `retro`/`skill` 卡时，本次暂停前即按 `playbooks/retro.md` 阶段 1 完成复核并呈现结果，免二次暂停）；
   - **`🟡 建议暂缓 / 维持延后`**：
     - 命中第 3 步专用手动入口或只读缓存外部 Skill 卡，**按目标入口或缓存限制各保留 1 行并列齐 `ID`**（不进 `🟢`/`🟠`、不吞没、“按推荐处理”零写入）；
     - 其余同质积压（如缺付费环境 `evals`）与未到期 `deferred` 按组折 1 行；缺环境 `open` 组可提议批量转 `deferred`（附可观察 `重看条件`）；
     - 到期 `deferred` 默认提议“不处理也不重设条件则切回 `open`”；挂靠未交付 `spec.md` 且谓词仍成立时，默认提议“保持 `deferred` 并刷新条件中的 `<base-sha>` 为当前 `HEAD`（或更新观察日期上限）”；
   - **`⚪ 建议关闭 / 放弃不改`**：已过期/已修复待删卡，每条 1 行写现行代码/提交反证，不静默吞没。
   - **白话条目**：`🟢`/`🟠` 每条 2–3 短行（`[编号] 标题` + 体量/风险标签如 `[顺手小修·1文件]` + `现在：… → 拟改/选项（含权威拟改路径）：…` + 默认建议）。
   - **推荐安排与自然批复**：底部 1–2 句自然中文写清推荐安排，**显式点明“按推荐处理”的全部写盘与代码动作**（落地哪些 `🟢`、删哪些 `⚪`、哪些 `🟡` 组转 `deferred`、哪些到期 `deferred` 刷新 `<base-sha>` 或切 `open`），明示其余 `🟡`（含顺延 `open`、未到期 `deferred` 及手动入口/缓存卡）零写入、`🟠` 单独表态。引导自然中文回复（如“按推荐处理”“先不做第 3 项，详细说说某条”），**不造缩写口令或回复语法**。
   - **点名展开与模糊保护**：要求“详细说说某编号/展开某条”时，仅展开该条权威路径、最小改动、反例/风险与验证命令，**保持阶段 1 零写入继续暂停**；模糊回复（如“先都放着”“全部暂缓”）零写入结束。

## 阶段 2：单轮混合批准与就地消费

严格按当轮批准执行，写盘按 `references/feedback-backlog.md` 调 `node scripts/backlog.mjs`（串 `--expected-sha256`，沙箱受限用 `--dry-run`），**禁自动 `git add`/`commit`/`push` 或建 PR**：

1. **仅改账本（零源码写入）**：按批准调 `remove`/`set-state` 落盘，保留删卡回显与计数尾行后结束。
2. **混合批准（先收敛账本，再就地消费）**：
   - 先落盘获批删卡与改态（含批量转 `deferred` 与 `<base-sha>` 刷新）；点选 `需手动切入 <entry>` 卡时禁宣称自动拉起，保留原卡并复述切换提示；
   - 对获批的 `🟢` / `🟠` 仓内项按路由与规模执行：
     - **规模分流**：单执行者可顺手闭环的单卡直走对应路线；多卡合批或单大卡需多切片/外派隔离推进时，**先完成各卡必过前置**（`bug-fix` 复现定因、`refactor` 行为基线、`retro` 未定型或高风险提案阶段 1 确认），再携锚点、谓词及来源门禁切入 `playbooks/implement.md`（沿外部路线升级承接建 `plan.md` 与 `dev-architect`）。**`perf`/`hillclimb` 卡严禁混入多卡 `plan.md`**，保持独立复测回滚。
     - **逐卡验删与局部受阻**：仅当对应落地/切片与来源门禁全达 `VERIFIED` 后调 `remove --reason landed` 删卡回显；独立受阻卡撤净未验改动、留原态并说明（多卡批标 `dropped` 移出 `Done Predicate`）。
     - **实施/修复/重构/性能**（`playbooks/implement.md`、`playbooks/bug-fix.md`、`playbooks/refactor.md`、`playbooks/perf.md`）：完成实施、真实验证与必要审查后按上条删卡；
     - **复盘硬化与本仓一手 Skill**（`playbooks/retro.md`，不含已分流 `dev-guard-author`/`audit-agent-content` 卡）：**命中高风险红线且拟走 `playbooks/retro.md` 的卡严禁凭分诊页跳过前置独立复核直入施工**，获选后须先经 `playbooks/retro.md` 阶段 1 完成复核（或按退化规则）并确认再落地（点名 `--id` 已在阶段 1 完成复核并获批除外）；未命中红线且已明示路径与最小改动并获批的局部项，可直走阶段 2 与第 3 节护栏（需多切片/分批推进时携第 3 节门禁切 `playbooks/implement.md`）；
     - **设计或并入 `<task>/spec.md`**（`playbooks/design.md` 或写入 §4/§6；**仅写 `spec.md` 不算落地**）：
       - **完整吸收**：默认 `set-state --state deferred --recheck <cond> --ref <spec-rel-path>`（**禁依赖 `spec.md` 顶部状态**）；`重看条件` 写机械信号且含无 `plan.md` 兜底（承接目录不存在、`runs/*/plan.md` 达 `Stage: delivered`，或目标文件 `<paths>` 在 `<base-sha>` 后有新提交；缺精确文件或属宽目录时改写观察日期上限）；明确要求关闭时 `remove --reason closed --anchor <spec-rel-path>`；
       - **部分吸收**：保持 `open`，调 `set-state --state open --summary <收窄摘要> --predicate <收窄谓词> --ref <spec-rel-path>` 原位收窄补录（不拆卡、不增样本）；
       - **未入交付范围**（讨论、调研或 `Out of Scope`）：维持原态或按确认置 `deferred`；
     - **转外部 Issue**：经明确要求建 Issue 后 `remove --reason issue --anchor <url>` 删卡回显。
3. **收口回执**：保留末次写操作脚本标准尾行及当前 `open` / `deferred` 计数。
