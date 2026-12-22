---
name: dev-research
description: 只读方案调研入口：结合当前仓库定位给出直接建议、方案对比与暂缓项，默认对话直答且不写 spec 或代码。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；按需复用同插件 dev-investigate 与环境可用的只读调查或顾问能力，子代理委派优先经 spawn-subagent。
metadata:
  short-description: 只读方案调研与取舍建议，默认对话直答，不写 spec 或代码
---

# Dev Research

{{aw.include:research-playbook}}
