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

- **工作方式**：先检查是否存在活跃 `runs/<round>/plan.md`（有则按其 `Stage` 与 `Budget` 直接零返工对账续跑，已核验切片绝不重跑）；新任务按复杂度分入 Tier 0/1/2，默认落盘切片总表通报后直接开工，第 1 片高风险探路合入后再并行推进独立前沿；收口按风险分层——Tier 0 与未外派编码的低风险 Tier 1 由主控在真实表面验证并按风险加载 `dev-review`，Tier 2、多代理合入或高风险跨边界改动由未写该码的独立上下文执行 `dev-verify` 并由主控加载 `dev-review` 触发独立视角审查与按需对抗实测（单 Skill Portable 缺失同伴 Skill 时本地真实验证并披露限制）。
- **不适合使用**：需求仍模糊或需要原型校准与完整设计对齐时先用 `$dev-design`；希望从模糊需求到设计、实现、验证一站式贯通或走故障修复/性能优化/持续寻优路线时使用 `$dev-workflow`。
- **权限与副作用**：可修改授权工作区代码、运行本地命令与多代理，并在同波并发写时创建临时 `git worktree` 与临时分支（合回集成主线后清理）；`.dev-workflows/<task>/` 过程目录默认不自动 `git add`/提交且完成后保留；显式暂停写 `handoffs/resume.md` 且主分支默认不自动创建 `wip:` commit；绝不自动 `git push` 或建 PR。

详细执行说明见 [SKILL.md](SKILL.md)。
