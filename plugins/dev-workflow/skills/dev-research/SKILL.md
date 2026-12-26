---
name: dev-research
description: 结合仓库约束只读查证问题、评估现状，按需权衡方向，默认对话直答，不写 spec 或代码。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；按需复用同插件 dev-investigate 与环境可用的只读调查或顾问能力，子代理委派优先经 spawn-subagent。
metadata:
  short-description: 只读查证问题、评估现状，按需权衡方向
---

# Dev Research

{{aw.include:research-playbook}}

{{aw.include:decision-gate}}
