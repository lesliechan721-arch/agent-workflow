# Dev Verify Author

显式启动的项目运行验证资产作者入口：为项目创建或维护可被冷启动 Agent 直接发现并执行的运行验证 Skill（五段闭环、可执行脚本与用户视角功能地图），并在交付前亲手实跑与校验负例敏感性。

## 适合使用

- 项目缺少可复跑的端到端运行验证 Skill（如 `verify-<app>`）或用户视角功能地图。
- 已有项目运行验证 Skill、驱动脚本或功能地图随业务演进发生漂移，需要全量源码核对与实跑维护。

## 怎样调用

本 Skill 声明为仅用户显式调用（如 `$dev-verify-author`）；在支持调用策略强制的宿主中不会在普通对话中自动触发（通用目录安装时由具体消费宿主决定是否强制）。

```text
使用 $dev-verify-author 为项目建立可复跑的运行验证 Skill 和功能地图，并亲手跑通代表闭环与负例检验。
使用 $dev-verify-author 巡检并更新项目现有的 verify-app 验证 Skill 与功能地图。
```

## 工作方式与边界

- **工作方式**：创建模式先访谈仓库，直接生成带 frontmatter 的可发现项目验证 Skill（`Launch / Doctor / Drive / Evidence / Cleanup / Helpers`，每个能力配定向子命令以区分冷启动全量）与 4-H2 用户视角功能地图（含契约来源与语义级维护触发，首批 3–5 项可直接 1-hop 索引），并在交付前端到端实跑且用可撤销负例验证能真实报红；维护模式对已有验证 Skill 执行按规模并行或串行的源码漂移检查与全量 live 实跑（支持用户显式限定功能子集），按 `clean / changed / blocked` 三态收口。
- **不适合使用**：为并发交错、锁租约或状态机建形式化模型验证改用手动 `$dev-formal-verify-author`；仅核验当前一次改动是否跑通改用 `dev-verify`；核验性能基准数字改用 `dev-benchmark`。
- **权限与副作用**：创建/维护仅写项目验证 Skill 自身目录（含脚本与功能地图），可选读取主工作树 `.dev-workflows/backlog.md` 的 `verify` 卡片并在覆盖完成（非阻塞）后删卡回显；维护阶段严禁修改产品源码掩盖回归；实跑仅清理自建进程与临时数据并保留证据，负例仅在隔离沙箱/试验数据或临时副本注入并精确恢复（严禁以 `git checkout`/`git reset`/`git restore` 覆盖用户未提交改动）；严禁修改已安装插件缓存与构建产物，全程绝不自动 `git add`/`git commit`/`git push` 或建 PR。

详细执行说明见 [SKILL.md](SKILL.md)。
