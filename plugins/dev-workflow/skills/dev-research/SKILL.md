---
name: dev-research
description: 结合仓库约束查证问题、代码机制、历史设计理由与评估现状，支持仓外轻量隔离探针与须授权多方向竞争试验，默认对话直答，不写 spec 或改产品代码。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；历史考证需要 Git 历史访问，已有运行捕获只读解读按需沿用同插件 dev-debug 离线分支，大范围调查与顾问复核优先经 spawn-subagent，授权多方向竞争试验可软协作已安装的 agent-orchestrate（未安装降级至 spawn-subagent）。
metadata:
  short-description: 查证问题与机制、仓外轻量探针及须授权多方向试验，默认直答不改代码
---

# Dev Research

{{aw.include:research-playbook}}

{{aw.include:decision-gate}}
