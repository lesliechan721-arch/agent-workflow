---
name: dev-implement
description: 显式启动的开发实现入口：从已确认 spec.md 或清晰需求出发，经规模分级、切片规划与按需隔离的多代理执行完成交付与独立验真审查；支持“只拆切片停在开工前”与中断零返工续跑。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；多代理委派依赖可用的 spawn-subagent，产品对齐与编排按需协作 decision-kit 与 agent-orchestrate，决策台账脚本需要 Node.js 22+；单 Skill Portable 导出或缺少伙伴技能/子代理时，按正文内联工程判据与本地真实验证回退并披露覆盖受限。
metadata:
  short-description: 按规模分级与切片 DAG 组织多代理实施、按需隔离合并及独立验真收口
---

# Dev Implement

显式启动的独立开发实现入口：承接已确认 `spec.md` 或产品边界清晰的目标，按规模分级拆解切片、动态推进多代理实施与合并，并按风险完成真实验证与审查收口。支持显式要求“只拆切片停在开工前”，以及命中活跃 `runs/<round>/plan.md` 时零返工续跑。

- **前置设计分流**：局部单点产品缺口优先用 `decision-grill` 最小收敛；广泛需求模糊或需未定型 UI/复杂状态原型校准时，停在写代码前，说明具体缺口并建议用户先显式启动 `dev-design`（或直接补充/确认清晰的产品边界与规格）后再继续。

{{aw.include:core-rules}}

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

---

{{aw.include:implement-playbook}}
