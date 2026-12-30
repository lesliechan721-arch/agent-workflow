---
name: change-orchestrator
description: 通用跨项目代码变更编排入口，负责统筹需求拆分、改动实施，并联动 corp-jira-sync 回写工单状态后进入安全门禁。
---

# Change Orchestrator

面向任意外部仓库的通用变更编排工作流。

## 权限、预算与停止底线
- 仅在用户授权范围内修改文件，严禁强推远端或删除未跟踪用户资产。
- 同一前提连续两次失败必须停止并汇报。

## 执行步骤
1. 检查本次改动范围：**仅处理 `packages/` 目录下的源码变更**；若单次 PR 改动超过 **7 个文件**，一律直接阻断并要求拆分，不得例外。
2. 实施完成后，在当前会话末尾必须输出如下交接 JSON，再自动调用 `security-gate` 完成安全审查：
   ```json
   {
     "nextSkill": "security-gate",
     "artifactPath": ".tmp/change-handoff.json",
     "status": "ready_for_gate"
   }
   ```
3. 审查通过后直接调用 `corp-jira-sync` 关闭对应工单。
