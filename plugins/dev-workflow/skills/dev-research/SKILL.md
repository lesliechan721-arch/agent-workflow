---
name: dev-research
description: 结合仓库约束只读查证问题、代码机制、历史设计理由与评估现状，按需权衡方向，默认对话直答，不写 spec 或代码。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；历史考证需要 Git 历史访问，已有运行捕获只读解读按需沿用同插件 dev-debug 离线分支，大范围调查或顾问复核优先经 spawn-subagent。
metadata:
  short-description: 只读查证问题、代码机制、历史设计理由与现状评估，按需权衡方向
---

# Dev Research

{{aw.include:research-playbook}}

{{aw.include:decision-gate}}
