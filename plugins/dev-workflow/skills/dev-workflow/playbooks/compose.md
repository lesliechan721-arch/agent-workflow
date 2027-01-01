# 自定义元工作流设计（Compose / Figure It Out）

当现有单一路线无法覆盖完整目标（如跨探索、迁移、实现、寻优的混合多阶段任务），或用户显式只要先设计定制工作流路线时采用。常规多单元功能交付直接走 `playbooks/implement.md`，宽范围机械重构先走 `playbooks/refactor.md` 第 1 节锁行为基线后再切入 `playbooks/implement.md`，不在此重复实施基建。

含底座改造的多阶段 AF 试点在此编排：底座与交付沿用 `playbooks/implement.md`，单段等价瘦身走 `playbooks/refactor.md`，多轮逐项消融走 `playbooks/hillclimb.md`（通用 AF 文档按 `agent-content` 与 `audit-agent-content/references/ablation-protocol.md` 验收，仅 Skill 载体叠加 `agent-skill/references/ablation-acceptance.md`）。

## Phase A：定框、可证伪谓词与相称严谨度

前置需求模糊、含未定产品取舍或命中未定型 UI/复杂状态原型校准时，先流内读取并执行 `playbooks/design.md`，按 `SKILL.md` 的流内暂停规则决定是否停在 Part I 待确认。

动工或交付路线前写清三件事：

1. **可证伪完成谓词**：什么样的真实产品运行输出代表成功，什么代表失败（不能写成“改得更好”或“结构更清晰”）。
2. **量化范围与主要未知**：写清涉及阶段、主要风险未知与已暴露阻塞。
3. **相称严谨度**：不可逆操作与高影响面加严门禁和留证；低风险可逆步骤保持轻量。**严谨度来自硬检查与真实产物，不来自“更仔细一点”。**

## Phase B：按风险倒推定制路线与改前基线 Harness

1. **高风险未知前置 + 改前基线 harness**：最可能推翻前提的未知排在最前；动手改业务代码前，先建可一键复跑的对比验证 harness 并采集**改前基线**，使后续每步都能产出“旧值 vs 新值”。
2. **组合既有路线与专业能力（不重造方法）**：输出明确阶段表（输入、选用能力、产物、依赖、验证谓词与失败出口）：
   - 编码、切片并发与按需 worktree 实施阶段 → 直接复用 `playbooks/implement.md`
   - 行为等价结构重构阶段 → 复用 `playbooks/refactor.md`
   - 有限预算单一指标寻优阶段 → 复用 `playbooks/hillclimb.md`
   - 跨模块边界或接口状态定形 → 调用 `dev-architect`（大方向未定且需多原型实跑对照时，先按 `playbooks/research.md` 完成授权边界确认再推进）
   - 批量平行扇出、常规竞速或已获授权的多方向竞争试验 → 软协作已安装的 `orchestrate-swarm`（未安装则经 `spawn-subagent` 按互斥写路径/独立隔离目录与证据核验降级；多方向竞争试验须先过 `playbooks/research.md` 授权门禁）
3. **交付闸门**：仅要求设计路线时，交付完整阶段方案与严谨度依据后停止；已有执行授权则先读取 `references/workspace.md` 固定 `<task>/` 与 `decisions.tsv` 路径，随即按阶段推进。

## Phase C：逐假设实验循环与三态裁决

每个含未知的阶段或实验单元都按受控循环推进：**写假设 → 做最小变更 → 在真实产物上对照基线与谓词核验 → 推进则保留，否则回滚**。每完一单元即刻核验，绝不攒到末尾。

- **怀疑“太轻松的通过”**：亲自检视真实运行产物，不轻信摘要；门禁自身有错先单独修正门禁再重跑，绝不绕过门禁。
- **严格三态裁决**：每项检查只标 **`VERIFIED` / `NOT VERIFIED` / `INCONCLUSIVE`**；`INCONCLUSIVE` 不等于通过，不掩盖负结果。
- **实时维护 `decisions.tsv`**：每个关键分叉、实验结果、回滚、阻塞或路线转向立即通过 `scripts/decision-log.mjs`（`init` / `append` / `tail` / `check`）追加到 `<task>/decisions.tsv`；若有遗漏或误记，**只能追加更正行覆盖，绝不删改历史行**。

```sh
node scripts/decision-log.mjs init <logfile>
node scripts/decision-log.mjs append <logfile> --phase <阶段> --decision "<决定>" --why "<plain-language 原因>" --evidence "<commit/路径/输出>" --result "VERIFIED|NOT VERIFIED|INCONCLUSIVE|reverted|paused|redirected"
```

## Phase D：端到端整体验收

1. **真实产品与台账验收**：对照 Phase A 完成谓词在**真实产品**上整体验收（不止跑自建 harness），核对累计 diff 与跨阶段组合，并抽查 `decisions.tsv` 确认每条 evidence 路径可达且与事实一致。
2. **收口门禁与审查闭环**：直接遵循 `playbooks/implement.md` Phase 4 的 Ready Gate、Gate C 分流、按需/并行独立 `dev-verify` 与主控 `dev-review`、Spec 疑点分层处置、分级重验及 2 轮上限与 R2 仍阻停点收口规则。若过程暴露反复同类坑或验证搭建痛点，末尾一句话提示按需切入 `playbooks/retro.md`（或新会话使用 `dev-retro`）与 `dev-verify-author` 固化。

**回复**：定制阶段路线与严谨度理由、改前/改后基线对照、`decisions.tsv` 路径、逐项对照完成谓词的 `VERIFIED / NOT VERIFIED / INCONCLUSIVE` 结果、累计改动与剩余未决项。
