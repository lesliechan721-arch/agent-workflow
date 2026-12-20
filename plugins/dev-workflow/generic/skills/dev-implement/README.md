# Dev Implement

显式启动的独立开发实现入口：把已确认规格或产品边界清晰的需求依次推进过**就绪与恢复闸门 → 单闸门分流与按需切片 → 实施执行与动态多代理调度 → 整体独立验真与审查收口**四阶段。

## 适合使用

- 已由 `$dev-design`（或已有清晰 issue/规格）定清产品边界，现在要专注进入系统化切片与多代理实施交付。
- 中大型改造按需建立标准化过程目录（`runs/<round>/plan.md`，按需叠加 `tasks/` 与 `decisions.tsv`）、同波并发写入按需隔离，以及会话中断与上下文压缩后的零返工续跑。
- 希望先产出可审阅的切片计划并停在开工前确认，确认后再推进实现。

## 怎样调用

原生宿主下本 Skill 仅支持用户显式调用（如 `$dev-implement`），不会在普通对话中自动触发；导出至 `generic` 时仅在 `metadata` 记录手动调用意图，无法强制约束未支持的宿主。

```text
使用 $dev-implement 按 .dev-workflows/config-migration/spec.md 完成实现与独立验证。
使用 $dev-implement .dev-workflows/config-migration/spec.md，只拆切片落盘 plan.md 与 tasks/，停在开工前给我审阅。
使用 $dev-implement 继续推进 .dev-workflows/config-migration/ 当前未完成的实施轮次。
```

## 工作方式与边界

- **工作方式**：先核对目标任务是否存在未收口 `runs/<round>/plan.md`（有则按 `Stage`/`Budget` 零返工对账续跑，已核验切片绝不重跑）。新任务默认零 `runs/` 直做闭环；命中外派/并发写、无独立 `spec.md`/设计规格且将进独立 `dev-review` 或非局部改造、有规格长链路/高负载验证或先审停点时，开工前建 `plan.md`（顶栏保留 `Read Before Coding` 原文必读清单，无独立规格时附 `Locked Contract & Invariants`，吞吐检查、`tasks/`、`decisions.tsv` 与临时 worktree 按真实消费者正交启用），落盘通报后默认直接开工，第 1 片探路合入后再并行推进独立前沿。收口先过本地 Ready Gate，再按风险分层验审：纯文档/排版或 ≤3 文件无跨边界小改（不卡外派）由主控自测直收；其余改动按未自动化真实表面按需/并行启动 `dev-verify`，随后由主控加载 `dev-review` 完成双轴分诊与 R2 单席增量收敛（≤2 轮）。
- **不适合使用**：需求仍模糊或需要原型校准与完整设计对齐时先用 `$dev-design`；希望从模糊需求到设计、实现、验证一站式贯通或走故障修复/性能优化/持续寻优路线时使用 `$dev-workflow`。
- **权限与副作用**：可修改授权工作区代码、运行本地命令与多代理，并在同波并发写时创建临时切片 `git worktree` 与临时分支（合回集成主线后清理）；未入 Git 追踪的 `.dev-workflows/<task>/` 过程目录默认锚定主工作树根、不自动 `git add`/提交且完成后保留；常规启动零读取 `.dev-workflows/backlog.md`，仅点名卡片 `ID` 或收口在安全条件（账本已被忽略或位于非 Git 目录且已存在）下自动记卡分档回执（未忽略 Git 仓仍先询问）与删卡回显；实施轮次显式暂停写 `handoffs/resume.md`（无轮次直接对话汇报停点）且默认不自动创建 `wip:` commit；绝不自动 `git push` 或建 PR。

详细执行说明见 [SKILL.md](SKILL.md)。
