---
name: dev-implement
description: 显式启动的开发实现入口：从已确认 spec.md 或清晰需求出发，经规模分级、切片规划与按需隔离的多代理执行完成交付与独立验真审查；支持“只拆切片停在开工前”与中断零返工续跑。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；多代理委派依赖可用的 spawn-subagent，产品对齐与编排按需协作 decision-kit 与 agent-orchestrate，决策台账与账本脚本需要 Node.js 22+；单 Skill Portable 导出或缺少伙伴技能/子代理时，按正文内联工程判据与本地真实验证回退并披露覆盖受限。
metadata:
  short-description: 按规模分级与切片 DAG 组织多代理实施、按需隔离合并及独立验真收口
---

# Dev Implement

独立开发实现入口：承接已确认 `spec.md` 或清晰目标，支持“只拆切片停在开工前”与活跃 `runs/<round>/plan.md` 零返工续跑。

- **前置设计分流**：局部单点缺口用 `decision-grill` 收敛；广泛模糊或需未定型 UI/复杂状态原型校准时停在写代码前，说明缺口并建议显式启动 `dev-design`（或直接补清边界）再继续。

{{aw.include:core-rules}}
- **写范围与硬化防扩围**：仅在写范围内做最小修复，超出写范围的仓库级硬化不在实现任务内越权扩围。
- **延后线索与旧债（收口启用免确认直记）**：常规启动零读取 `.dev-workflows/backlog.md`；点名特定卡片 `ID`（含下轮点名 `⚡` 项现修）按 `references/feedback-backlog.md` 核实，低风险仓内代码/测试项验绿后 `remove --reason landed` 删卡回显（点名删调 `remove --reason closed`；`📦` 高风险 `retro`/`skill` 卡提示切 `dev-retro`/`dev-workflow` 先过复核，手动入口卡仅复述切换提示）。收口发现实证跨范围/延后线索（无发现静默，不收猜测/偏好）按该协议判权去重：满足直记条件即落盘并附 1–4 行回执（含活跃计数，分 **`⚡ 容易顺手修`**［低风险单文件代码/测试小修］与 **`📦 建议延后`**，附“不急着处理可直接结束；`⚡` 项想现在修掉、或哪张不想记直接告诉我编号就行”）；否则零自动写入改末尾 1 句询问；需仓库复盘提示切 `dev-retro` 或经 `dev-workflow` 复盘。

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

## 实现子代理委派

{{aw.include:implementer-delegation}}

---

{{aw.include:implement-playbook}}
