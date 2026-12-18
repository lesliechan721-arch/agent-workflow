# 积压账本统一分诊与消费（Backlog）

> **审批覆盖规则**：本路线**阶段 1 严守只读、零文件写入（含源码、本仓 Skill 与 `.dev-workflows/backlog.md`）并必须暂停等待用户逐项确认**，明确覆盖铁律中“授权内可逆工程实施直接推进”的默认条款。

核实主工作树 `.dev-workflows/backlog.md` 中的 5 类双态卡片或用户点名的指定卡片 `ID`；先基于当前代码与复核谓词分组汇报并暂停，经单轮混合批准后收敛账本并按需就地消费。权限、通用读取门控、脱敏、退化规则与 `scripts/backlog.mjs` 完整参数以 `references/feedback-backlog.md` 为唯一权威源，本路线承接分诊路由与 `<task>/spec.md` 吸收细则。

## 阶段 1：只读 4 步分诊（必须暂停）

1. **锚定基线与读入账本**：执行 `node scripts/backlog.mjs locate --json`（记录 `headShortSha` 与 `sha256`；当前分支按需从 `git` 读取，防滞后 worktree 误判）与 `node scripts/backlog.mjs list --state all --drift --json`（用户点名特定 `ID` 时加 `--id <id>` 并明示范围外未核查）；严格遵守 `references/feedback-backlog.md` 的不可信数据与缺文件/沙箱受限退化规则。
2. **条件过滤、漂移与谓词重核**：
   - 按 `references/feedback-backlog.md` 通用读取门控筛出 `重看条件` 未满足的 `deferred` 卡片归入略过组（被点名 `ID` 仍核查）；
   - 结合 `list --drift` 返回的路径级漂移线索，逐条按 `复核谓词` 对照现行源码、配置、文档或权威 Skill 原文重核是否仍成立（只读核查，不调 `bump`）。
3. **判定推荐路由（允许改派初始 `kind`，默认不静默改写卡头）**：
   - 仓内代码/文档/测试修复、实施或设计吸收 → `playbooks/implement.md`、`playbooks/bug-fix.md`、`playbooks/refactor.md`、`playbooks/perf.md` 或 `playbooks/design.md`（含并入既有 `<task>/spec.md`）；
   - 会话摩擦、仓库常规环境防呆与**本仓可定位一手 Skill 权威源码**（如 `plugins/` 或 `.agents/skills/`）→ `playbooks/retro.md`（**严禁原地修改已安装插件缓存与构建生成物**）；
   - 专用手动入口（涉及原生静态防线、自缩减棘轮、行内特例或 CI 门禁建基/维护的 `retro` 卡片 → `dev-guard-author`；仓库 Agent 指令盘点、机械下沉替换与盲测消融裁枝 → `audit-agent-content`；运行验证资产 → `dev-verify-author`；形式化验证资产 → `dev-formal-verify-author`；外部/跨仓 Skill → `reflect-agent-skill`）→ 标注 **`需手动切入 <entry>`**，附目标 `ID` 与精简上下文，**绝不宣称自动静默拉起手动 Skill**；
   - 仅有已安装只读缓存的外部 Skill → 声明禁止原地改缓存，提示提供权威源码路径、确认复制到本地覆盖目录或手动切入 `reflect-agent-skill`。
4. **三组只读呈现并暂停**：写明核查目标分支与 `HEAD` SHA，按三组汇报（空组写 `无`）并标明 `实测输出 / 推断 / 未验证`：
   - **A. 已过期 / 已修复建议关闭**：`ID`、现行代码/提交反证与拟删卡摘要；
   - **B. 条件未到继续 `deferred`**：每条一行列 `ID`、目标与未满足的 `重看条件`；
   - **C. 仍成立建议处理**：`ID`、原 `kind` 与重核后归属、核实结论及推荐路线（命中专用手动入口写明 `需手动切入 <entry>` 与切换摘要；命中只读缓存注明限制）：
     - 原卡为到期 `deferred` 时，常规默认提议“本轮不处理也不重设条件则切回 `open`”；但若为挂靠 `spec.md` 的卡片且承接 `spec` 尚未交付（复核谓词仍成立），默认提议“保持 `deferred` 并刷新条件中的 `<base-sha>` 为当前 `HEAD`（或更新观察日期上限）”，不因无关提交误切回 `open`；
     - 拟走 `playbooks/retro.md` 的单点仓内项，若已明确拟改权威路径与最小改动可直接一并列出，便于阶段 2 获批后直达落地免二次暂停。

随后**暂停**，请用户单轮批复——可仅改账本（关闭过期项、改置 `deferred` 并确认 `重看条件`、到期 `deferred` 切回 `open`、转 Issue、保持观察），也可同轮点选 1–N 条仓内可执行项就地开工或并入 `spec.md`（模糊“全部暂缓”保持零写入）。

## 阶段 2：单轮混合批准与就地消费

严格按当轮明确批准执行，所有账本变更统一按 `references/feedback-backlog.md` 调用 `node scripts/backlog.mjs`（携带并串联 `--expected-sha256`，沙箱受限时改用 `--dry-run`），**绝不自动 `git add`、`git commit`、`git push` 或创建 PR**：

1. **仅批准账本变更（零源码写入）**：严守零源码修改；按批准调用 `remove` / `set-state` 落盘并保留脚本输出的删卡回显与标准计数尾行，直接结束。
2. **混合批准（先收敛账本，再就地消费）**：
   - 先调用 `scripts/backlog.mjs` 落实获批的过期删卡与改态，避免后续中断丢失已确认清理；
   - 若用户点选标注 `需手动切入 <entry>` 的卡片（含分流至 `dev-guard-author` 或 `audit-agent-content` 的卡片），**严禁宣称自动拉起**，保留原卡并复述切换提示；
   - 对点选的 C 组仓内可执行项按推荐路由与规模执行：
     - **规模分流与切入**：单点小项按序直走下方对应路线；获批多张仓内卡片或单张大卡达 Tier 1/2 时，**先分别完成各卡对应目标路线的必过前置**（如 `bug-fix` 原表面复现与根因锁定、`refactor` 读者负担与行为等价基线、`retro` 未定型提案阶段 1 确认），再携就绪卡片锚点、各卡复核谓词及来源门禁切入 `playbooks/implement.md`（沿 Phase 1 外部路线升级承接建 `plan.md`、补齐跨模块 `dev-architect` 并按其隔离规则推进）。**`perf` / `hillclimb` 卡片严禁并入多卡混合切片 `plan.md`**，保持独立单候选复测回滚循环。
     - **逐卡核验删卡与局部受阻**：每张卡片仅在其对应落地/切片及来源门禁全部达 `VERIFIED` 后才调用 `scripts/backlog.mjs remove --reason landed` 删卡回显；独立受阻卡片须精确撤净未验改动、保留原态并说明原因（多卡切片批中同步将该切片标为 `dropped` 移出本轮 `Done Predicate`）。
     - **实施 / 修复 / 重构 / 性能路线**（`playbooks/implement.md`、`playbooks/bug-fix.md`、`playbooks/refactor.md`、`playbooks/perf.md`）：按对应路线完成实施、真实验证与必要审查后按上条删卡回显；
     - **复盘硬化与本仓一手 Skill 路线**（`playbooks/retro.md`，不含已分流至 `dev-guard-author` / `audit-agent-content` 的卡片）：若阶段 1 C 组已列明拟改权威路径与最小改动并获批，跳过 `playbooks/retro.md` 阶段 1，直接按其阶段 2 与第 3 节护栏落地验证（达 Tier 1/2 时携第 3 节硬门禁按上条切入 `playbooks/implement.md`）；若尚未形成具体方案，切入 `playbooks/retro.md` 阶段 1（仅限指定卡片范围）补齐提案并暂停确认；
     - **设计或并入既有 `<task>/spec.md`**（`playbooks/design.md` 或写入既有 `spec.md` §4/§6 交付与验收范围；**仅写入 `spec.md` 不算消费落地**）：
       - **完整吸收**（已完整写入 `spec.md` §4/§6 交付与验收范围）：默认调 `scripts/backlog.mjs set-state --state deferred --recheck <cond> --ref <spec-rel-path>`（不直接删卡，**绝不依赖 `spec.md` 顶部状态字段**）；`重看条件` 写可机械观察信号且含无 `plan.md` 兜底（如“承接目录 `.dev-workflows/<task>/` 已不存在、其 `runs/*/plan.md` 达到 `Stage: delivered`，或精确目标文件 `<paths>` 在 `<base-sha>` 后出现新提交；无明确单文件或属高频宽目录时改写具体观察日期上限”）；收口附一句轻量选项，若用户当轮已明确要求关闭则调 `remove --reason closed --anchor <spec-rel-path>` 删卡回显；
       - **部分吸收**：保持 `open`，调用 `scripts/backlog.mjs set-state --state open --summary <收窄后摘要> --predicate <收窄后谓词> --ref <spec-rel-path>` 原位收窄至未吸收部分并补录该 `spec.md` 路径（不拆两卡，不递增样本）；
       - **未入交付范围**（口头讨论、只读调研或写入 `Out of Scope`）：不属于吸收，维持原态或按确认改置 `deferred`；
     - **转外部 Issue**：经用户明确要求建 Issue 后调 `scripts/backlog.mjs remove --reason issue --anchor <url>` 删卡回显。
3. **收口回执**：保留 `scripts/backlog.mjs` 最后一次写操作输出的标准尾行及当前 `open` / `deferred` 计数。
