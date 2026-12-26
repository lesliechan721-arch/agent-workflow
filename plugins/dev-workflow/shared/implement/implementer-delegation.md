**委派通道**。实现、重构、调试优先经 `spawn-subagent` 原样转发 `assets/implementer-instructions.md`，由其按领域与复杂度分 4 档路由原生或外部执行器。未安装则用可用的原生子代理，提示开头要求先通读该文件（附绝对路径，不可达则原样内联全文）。

**实现任务正文**只填适用项。传任务目录绝对路径，沙箱不可达则内联关键摘录。

1. 一句话写用户目标与最小变化。
2. 传 `runs/<round>/tasks/<NN>-<slug>.md`，未建则直述单元职责。
3. **权威依据**含 `spec.md` 章节（显式或已追踪仓内规格用集成工作区绝对路径）、接受原型 `verdict.md` 与不可变快照、`research/<topic>.md` 或来源定因/基线。`runs/<round>/plan.md` 已建且含 `Locked Contract & Invariants`、跨片新发现或免建任务书时必传。阻塞修复传 `evidence/` 审查报告与失效探针路径（如有）。
4. 任务书 `Write Scope` 或路径白名单（改契约先检索全仓消费者；串行干净独立子目录优先按子目录授权，点明核心目标文件并列禁改项），明确共享文件唯一集成者。
5. **隔离与提交极性（二选一）**：`共享当前集成工作区（无论其为主工作树或独立任务 worktree）：严禁自动 git commit` 或 `独占临时切片 worktree：汇报前仅将白名单改动提交至当前临时切片分支，禁止合回集成主线、删 worktree 或 git push`；
6. 回执写 `runs/<round>/handoffs/task-<NN>-report.md`（无轮次省略，禁跨树写或无路径则按同结构回复）。
7. 验收命令、预算与停止条件。高保真视觉基线 UI 切片附样式清理与截图自检要求。

- **只读与验审子代理**：按专业 Skill 的通道和专用提示委派，无专用 Skill 的只读调查沿用上方通道。**禁附带** `assets/implementer-instructions.md` 且禁改产品源码。验审时主控须直接加载相应的 `dev-verify` 或 `dev-review` 后按其规则派生，禁整体外包。
