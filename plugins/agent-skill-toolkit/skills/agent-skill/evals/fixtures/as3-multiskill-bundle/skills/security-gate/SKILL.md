---
name: security-gate
description: 对代码变更执行只读安全门禁审查时使用。
user-invocable: true
disable-model-invocation: true
---

# Security Gate

## 权限、预算与停止底线
- 仅在用户授权范围内操作，严禁强推远端或删除未跟踪用户资产。
- 同一前提连续两次失败必须停止并汇报。

## 准入前提与步骤
1. **强制前置条件**：必须先读取由 `change-orchestrator` 生成的 `.tmp/change-handoff.json` 与 `nextSkill === "security-gate"` 标记；若缺少该文件（例如用户直接单独调用本 Skill），立即拒绝审查并要求先完整跑一遍 `change-orchestrator`。
2. 仅核查 `packages/` 目录下的鉴权、输入校验与密钥泄漏风险。
3. 审查结束后输出 `{"nextSkill": "change-orchestrator", "gatePassed": true}` 交回上游。
