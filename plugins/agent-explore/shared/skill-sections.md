<!-- aw:compatibility-generic -->
支持子代理委派的通用 Agent 宿主，依赖可用的 spawn-subagent；本通用产物仅交付 Skill，不包含原生主会话触发规则或 AW 托管外部执行器。
<!-- /aw:compatibility-generic -->

<!-- aw:compatibility-native -->
AW 支持的宿主，依赖可用的 spawn-subagent；探索候选池与外部执行器由本插件及 agent-subagent 配置共同决定。
<!-- /aw:compatibility-native -->

<!-- aw:routing-none -->
通过 `spawn-subagent` 选定执行方案并委派（无需跨模型异构）：常规大范围检索/跨文件核对（默认）偏向 `fast`（低冷启动、低成本轻量模型优先）；高歧义、多源强冲突、复杂因果或超长上下文深查升配 `strong` 并附长上下文偏好。
<!-- /aw:routing-none -->

<!-- aw:routing-prefer -->
通过 `spawn-subagent` 按以下候选池选定执行方案并委派（`scope: prefer`，优先池内@@USE_WHEN_CLAUSE@@、缺口回落基座；无需跨模型异构；未锁模型与池外回落：常规扫描偏 `fast`，高歧义、多源强冲突或超长上下文深查升配 `strong`）：

@@TABLE@@
<!-- /aw:routing-prefer -->

<!-- aw:routing-strict-direct -->
通过 `spawn-subagent` 从以下候选池选定执行方案并委派（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；无需跨模型异构）：

@@TABLE@@
<!-- /aw:routing-strict-direct -->

<!-- aw:routing-strict-guided -->
通过 `spawn-subagent` 从以下候选池选定执行方案并委派（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；无需跨模型异构；@@GUIDANCE_SCOPE@@：常规扫描偏 `fast`，高歧义、多源强冲突或超长上下文深查偏 `strong`）：

@@TABLE@@
<!-- /aw:routing-strict-guided -->
