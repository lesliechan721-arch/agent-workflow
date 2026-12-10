# 积压账本统一分诊与消费（Backlog）

> **审批覆盖规则**：本路线**阶段 1 严守只读、零文件写入（含源码、本仓 Skill 与 `.dev-workflows/backlog.md`）并必须暂停等待用户逐项确认**，明确覆盖铁律中“授权内可逆工程实施直接推进”的默认条款。

核实主工作树 `.dev-workflows/backlog.md` 中的 5 类双态卡片（`retro | skill | verify | formal | debt`）或用户点名的指定卡片 `ID`；先基于当前代码与复核谓词分组汇报并暂停，经单轮混合批准后收敛账本并按需就地消费。卡片格式、通用读取门控、删卡回显与退化规则以 `references/feedback-backlog.md` 为唯一权威源，本路线额外承接 `<task>/spec.md` 吸收细则。

## 阶段 1：只读 4 步分诊（必须暂停）

1. **锚定基线与读入账本**：记录当前目标分支与 `HEAD` SHA（防滞后 worktree 误判；非 Git 记 `no-git`），按 `references/feedback-backlog.md` 定位并只读加载账本（严守其不可信数据与退化不变量；缺文件简报无活跃卡片并结束，沙箱读受限停止）。
2. **锁定核查范围**：默认全量核查全部 5 类卡片；若用户点名特定 `ID` 或限定子集，仅核查指定范围并明示范围外未核查。
3. **条件过滤、漂移探测与谓词重核**：
   - 先按 `references/feedback-backlog.md` 通用读取门控筛出重看条件未满足的 `deferred` 卡片，直接归入略过组不打扰用户（用户点名该 `ID` 时仍核查）。
   - 对待核卡片（`open` 及到期或被点名的 `deferred` 卡片）：存在有效 Git `<base-sha>` 且可定位目标路径时，先执行基线漂移探测（`git log <base-sha>..HEAD -- <target-paths>`）；再按 `复核谓词` 对照现行源码、配置、文档或权威 Skill 原文重核是否仍成立（不递增 `样本`）。
   - 按现行事实判定推荐路由（允许改派初始 `kind`）：
     - 仓内代码/文档/测试修复、实施或设计吸收 → `playbooks/implement.md`、`playbooks/bug-fix.md`、`playbooks/refactor.md`、`playbooks/perf.md` 或 `playbooks/design.md`（含并入既有 `<task>/spec.md`）；
     - 仓库环境/重复错防呆硬化与**本仓可定位一手 Skill 权威源码**（如 `plugins/` 或 `.agents/skills/`）→ `playbooks/retro.md`（**严禁原地修改已安装插件缓存与构建生成物**）；
     - 专用手动入口（`dev-verify-author`、`dev-formal-verify-author` 或 `reflect-agent-skill`［外部/跨仓 Skill］）→ 标注 **`需手动切入 <entry>`**，附可复用目标 `ID` 与精简上下文，**绝不宣称自动静默拉起手动 Skill**；
     - 仅有已安装只读缓存的外部 Skill → 声明禁止原地改缓存，提示提供权威源码路径、确认复制到本地覆盖目录或手动切入 `reflect-agent-skill`。
4. **三组只读呈现并暂停**：写明核查目标分支与 `HEAD` SHA，按三组汇报（空组写 `无`）并标明 `实测输出 / 推断 / 未验证`：
   - **A. 已过期 / 已修复建议关闭**：`ID`、现行代码/提交反证与拟删卡回显摘要；
   - **B. 条件未到继续 `deferred`**：每条一行列 `ID`、目标与未满足的 `重看条件`；
   - **C. 仍成立建议处理**：`ID`、原 `kind` 与重核后归属、核实结论及推荐路线（命中专用手动入口写明 `需手动切入 <entry>` 与切换摘要；命中只读缓存注明限制）：
     - 原卡为到期 `deferred` 时，常规默认提议“本轮不处理也不重设条件则切回 `open` 并移除旧 `重看条件`”；但若为挂靠 `spec.md` 的卡片且承接 `spec` 尚未交付（复核谓词仍成立），默认提议“保持 `deferred` 并刷新条件中的 `<base-sha>` 为当前 `HEAD`（或更新观察日期上限）”，不因无关提交误切回 `open`；
     - 拟走 `playbooks/retro.md` 的单点仓内项，若谓词重核已明确拟改权威路径与最小改动可直接一并列出，便于阶段 2 获批后直达落地免二次暂停。

随后**暂停**，请用户单轮批复——可仅改账本（关闭过期项、改置 `deferred` 并确认可观察 `重看条件`、到期 `deferred` 切回 `open`、转 Issue、保持观察），也可同轮点选 1–N 条仓内可执行项就地开工或并入 `spec.md`（模糊“全部暂缓”保持零写入）。

## 阶段 2：单轮混合批准与就地消费

严格按当轮明确批准执行，不夹带未批准修改，**绝不自动 `git add`、`git commit`、`git push` 或创建 PR**：

1. **仅批准账本变更（零源码写入）**：严守零源码修改；按 `references/feedback-backlog.md` 落盘获批删卡、改置 `deferred` 与到期 `deferred` 切回 `open` 并回显删卡清单，随后按第 3 条收口结束。
2. **混合批准（先收敛账本，再就地消费）**：
   - 先落实获批的过期删卡（附回显）、`deferred` 改态与到期 `deferred` 切回 `open`，避免后续中断丢失已确认清理；
   - 若用户同时点选标注需手动切入专用入口的卡片，**严禁宣称自动拉起**，保留原卡并复述阶段 1 切换提示；
   - 对点选的 C 组仓内可执行项（含已改派的 `debt` / `retro` / 本仓一手 `skill`），同会话按推荐路由依次执行：
     - **实施 / 修复 / 重构 / 性能路线**（`playbooks/implement.md`、`playbooks/bug-fix.md`、`playbooks/refactor.md`、`playbooks/perf.md`）：完成实施、真实验证与必要审查后，按 `references/feedback-backlog.md` 删卡回显；未落地或阻塞保留原卡并说明原因；
     - **复盘硬化与本仓一手 Skill 路线**（`playbooks/retro.md`）：若阶段 1 C 组已列明拟改权威文件路径与最小改动并获本轮批准，跳过 `playbooks/retro.md` 阶段 1，直接按其阶段 2 与第 3 节护栏落地验证（坏样本或本仓 Skill 构建/校验及必要独立 `dev-review`）后删卡回显；若阶段 1 仅拟定路由、尚未形成具体方案，则切入 `playbooks/retro.md` 阶段 1（仅针对指定卡片范围，不扩扫其余会话或卡片）补齐分级提案并暂停确认（复杂跨文件 Skill 改造可按 `playbooks/implement.md` 切片并沿用 `playbooks/retro.md` 第 3 节校验与缓存护栏）；
     - **设计或并入既有 `<task>/spec.md`**（`playbooks/design.md` 或写入既有 `spec.md` §4/§6 交付与验收范围；**仅写入 `spec.md` 不算消费落地**）：
       - **完整吸收**（线索已完整写入 `<task>/spec.md` §4/§6 交付与验收范围）：默认改置 `deferred`（不直接删卡，**绝不依赖 `spec.md` 顶部状态字段**），在 `参考指针（可选）` 补录该 `spec.md` 完整仓库相对路径；`重看条件` 写可机械观察信号且须含无 `plan.md` 兜底（如“承接目录 `.dev-workflows/<task>/` 已不存在、其 `runs/*/plan.md` 达到 `Stage: delivered`，或精确目标文件 `<paths>` 在 `<base-sha>` 后出现新提交；无明确单文件或属高频宽目录时改写具体观察日期上限”）。收口附一句轻量选项（默认挂靠 `deferred`，如需当轮关闭删卡可告知）；若用户当轮已明确要求关闭，按 `用户关闭` 删整卡并回显承接 `spec.md` 路径；
       - **部分吸收**：保持 `open`，将 `事实摘要` 与 `复核谓词` 原位收窄至未吸收部分并补录该 `spec.md` 路径（不拆成两张卡）；
       - **未入交付范围**（口头讨论、只读调研或写入 `明确不做（Out of Scope）`）：不属于吸收，维持原态或按常规确认改置 `deferred`；
     - **转外部 Issue**：经用户明确要求建 Issue 后删卡并回显 Issue 链接。
3. **收口回执**：每次账本写入、累加、改态或删卡后，末尾附 `references/feedback-backlog.md` 规定的固定尾行及当前 `open` / `deferred` 计数。
