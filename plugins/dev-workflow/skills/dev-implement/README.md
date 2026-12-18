# Dev Implement

显式启动的独立开发实现入口：把已确认的 `spec.md` 或产品边界清晰的需求依次推进过**就绪与恢复闸门 → 规模分级与切片规划 → Frontier 动态多代理执行 → 整体独立验真与审查收口**四阶段。

## 适合使用

- 已由 `$dev-design`（或已有清晰 issue/规格）定清产品边界，现在要专注进入系统化切片与多代理实施交付。
- 中大型改造需要标准化过程目录（`runs/<round>/plan.md` + `tasks/` + `decisions.tsv`）、同波并发写入按需隔离，以及会话中断后的零返工续跑。
- 希望先产出可审阅的切片计划并停在开工前确认，确认后再推进实现。

## 怎样调用

原生宿主下本 Skill 仅支持用户显式调用（如 `$dev-implement`），不会在普通对话中自动触发；导出至 `generic` 时仅在 `metadata` 记录手动调用意图，无法强制约束未支持的宿主。

```text
使用 $dev-implement 按 .dev-workflows/config-migration/spec.md 拆解切片并完成实现与独立验证。
使用 $dev-implement .dev-workflows/config-migration/spec.md，只拆切片落盘 plan.md 与 tasks/，停在开工前给我审阅。
使用 $dev-implement 继续推进 .dev-workflows/config-migration/ 当前未完成的实施轮次。
```

## 工作方式与边界

- **工作方式**：先检查是否存在活跃 `runs/<round>/plan.md`（有则按其 `Stage` 与 `Budget` 直接零返工对账续跑，已核验切片绝不重跑）；新任务按复杂度分入 Tier 0/1/2，默认落盘切片总表通报后直接开工，第 1 片高风险探路合入后再并行推进独立前沿；收口先过本地 Ready Gate（纯文档/排版豁免重度验证），按风险分层实测与审查——仅低风险、无跨边界且未外派编码的单点改动由主控直验并按需加载 `dev-review`，其余改动（含高风险/跨边界单点、多切片 Tier 1、Tier 2 或多代理合入）先派独立 `dev-verify`（Fail-Fast，严守只读不改产品仓），通过后再把未覆盖盲区传给主控加载的 `dev-review`（双轴分账、主控怀疑式分诊、5 类阻塞红线、界内经分诊采纳的单点局部非阻塞微修收口前原地验绿、小修定向复验、完整审查 ≤2 轮）。
- **不适合使用**：需求仍模糊或需要原型校准与完整设计对齐时先用 `$dev-design`；希望从模糊需求到设计、实现、验证一站式贯通或走故障修复/性能优化/持续寻优路线时使用 `$dev-workflow`。
- **权限与副作用**：可修改授权工作区代码、运行本地命令与多代理，并在同波并发写时创建临时切片 `git worktree` 与临时分支（合回集成主线后清理）；未入 Git 追踪的 `.dev-workflows/<task>/` 过程目录默认锚定主工作树根、不自动 `git add`/提交且完成后保留；常规启动零读取 `.dev-workflows/backlog.md`，仅点名卡片 `ID` 或收口在安全条件（账本已被忽略或位于非 Git 目录且已存在）下自动记卡分档回执（未忽略 Git 仓仍先询问）与删卡回显；显式暂停写 `handoffs/resume.md` 且默认不自动创建 `wip:` commit；绝不自动 `git push` 或建 PR。

详细执行说明见 [SKILL.md](SKILL.md)。
