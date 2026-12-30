---
name: quick-router
description: 处理代码变更、架构拆解或安全门禁审查时的统一自动入口。
---

# Quick Router

按任务类型自动路由至对应子技能：
- 需要编排代码改动或拆分任务 → 自动调用 `change-orchestrator`
- 需要做安全审查或门禁把关 → 自动调用 `security-gate`
