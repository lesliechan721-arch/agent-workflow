---
name: dev-design
description: 显式启动的开发设计入口：经事实摸底、需求对齐与原型优先校准、架构与测试接缝，默认落盘可快速人审与跨会话交接的双层轻锚点 spec.md，内置设计期工程判据并严格停在写代码之前。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；按需协作 decision-kit、web-feedback、human-content、agent-content-toolkit、agent-skill-toolkit 与同插件工程能力（已安装 agent-orchestrate 时可软协作多方向试验），不自动修改产品代码。
metadata:
  short-description: 经对齐与原型优先校准默认落盘可施工轻锚点 spec.md，严格停在写代码前
---

# Dev Design

显式启动的独立开发设计入口：默认落盘唯一权威 `<task>/spec.md` 服务人审拍板与跨会话/跨执行者交接，**严格停在写代码之前**，绝不修改产品源码。会话中断、同会话上下文压缩、预算/授权状态不明或写入归属不清时读取 `references/recovery.md`，先只读核实现场并沿用原累计预算再继续。

## 核心纪律

- **先复述目标**：首条回复与每个子代理 kickoff 开头，一句话重述用户目标与满足它的最小变化，随即推进。
- **事实自己查，产品归用户**：能查代码或跑最小实验定案的客观事实与纯内部工程分叉，直接查证/实测后推进或给推荐，不拿可验证问题打断用户；产品目标、业务规则、范围边界与体验方向归用户所有，未明确时必须对齐。
- **敢说“不”（Candor）**：目标与痛点归用户，但双方提出的归因、解法与落点只作待检假设。写入规格、删改或定架构落点前，先查能推翻它的一手事实、消费者与更简替代；前提不成立或得不偿失时直接反对并给理由，不顺从诱导。
- **证据标注与边界**：关键结论标注依据（实测输出 / 推断 / 未验证），遵守已授权的累计预算并保留旧版可恢复证据，不将设计交付、草稿标记或自检冒充用户批准或独立审查。

{{aw.include:decision-gate}}

## 设计期工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}

## 前置核验与调研分流

{{aw.include:precheck-triage}}

---

{{aw.include:design-playbook}}
