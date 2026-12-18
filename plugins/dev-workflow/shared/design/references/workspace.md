# 工作位置与设计产物归属

首次定位、读取、决定保存位置、落盘原型/规格或替换旧交付依据时读取；显式给出的绝对路径或非 `.dev-workflows/` 仓内路径直接沿用，单一明确小确认且无需交接时可在对话闭合。

## 1. 位置选择顺序

1. 用户或调用者显式指定的位置；
2. 当前任务目录或仓库既有约定（已有 tracker/work 或公共合同路径直接沿用，不搬迁）；
3. 默认 `.dev-workflows/<task>/`，按实际消费者按需创建：
   - `<task>/spec.md` — 唯一权威设计规格（状态 `探索对齐中 → 待审阅 → 已确认可执行`；替换已交付旧版时按需归档到 `<task>/spec-history/`）；
   - `<task>/spec-preview.html` — 按需伴生只读交互导览页（纯派生视图）；
   - `<task>/prototypes/` — 原型产物及 `verdict.md`（仅落临时目录，绝不修改生产源码）；
   - `<task>/reviews/` — 设计审查记录与审查预算/授权说明；
   - `<task>/evidence/` — 设计期探针输出与事实取证摘录；
   - `<task>/research/` — 主协调者核验只读探索产出后独占落盘的事实笔记 `<topic>.md`；
   - `<task>/tmp/` — 可重建临时产物。

### 过程根锚定与沙箱降级（`.dev-workflows/<task>/`）

- **主工作树锚定**：非子模块（`git rev-parse --show-superproject-working-tree` 为空）、非裸仓（`git worktree list --porcelain` 不含 `bare` 项）Git 仓库（含 linked worktree）中，所有相对 `.dev-workflows/<task>/` 路径默认锚定到主工作树根（列表首项 `worktree`）。
- **例外与回退**：当目标 `.dev-workflows/<task>/` 已被当前分支显式纳入 Git 追踪，或当前 linked worktree `<wt>/.dev-workflows/<task>/` 下已存在顶部标注 `过程根：权威副本位于 <wt>` 的沙箱降级副本时，以当前工作树副本为准（若主工作树同时存在同名任务目录，先提醒用户核对合并再继续）；子模块、裸仓布局回退当前工作树根，非 Git 目录回退当前目录。
- **沙箱禁写降级**：在 linked worktree 中若宿主沙箱禁止写入主工作树根 `.dev-workflows/`，按顺序执行：① 先明确告知用户并建议放开主工作树写权限或从主工作树重开会话；② 若用户选择在受限沙箱继续推进，允许落盘至 `<wt>/.dev-workflows/<task>/`，在落盘于 `<wt>` 的 `spec.md` 顶部显式标注 `过程根：权威副本位于 <wt>`，并在交付回复中醒目提醒用户：移除该 worktree 前须先将其无损回迁主工作树并核对一致。

## 2. 写入归属与 Git 纪律

- **主协调者独占写规格与目录**：`<task>/spec.md`、`<task>/spec-preview.html` 与 `<task>/research/<topic>.md` 由主协调者维护（产品边界变更须获用户真实确认）；只读探索、审查或咨询子代理仅读不写正式规格。
- **旧版可恢复**：替换已交付过的旧版规格前，确认旧交付对应的请求、规格版本与接受原型仍可按原版取回。
- **本地留证不自动入库**：`.dev-workflows/<task>/` 过程目录**默认不自动 `git add`、提交或推送，且任务完成后保留在本地供追溯复核**（仅用户明确要求提交或仓库既有追踪约定时例外）。
