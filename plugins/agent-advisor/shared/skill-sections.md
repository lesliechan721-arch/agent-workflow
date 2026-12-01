<!-- aw:compatibility-generic -->
支持子代理委派的通用 Agent 宿主，依赖可用的 spawn-subagent；本通用产物仅交付 Skill，不包含原生主会话触发规则或 AW 托管外部执行器。
<!-- /aw:compatibility-generic -->

<!-- aw:compatibility-native -->
AW 支持的宿主，依赖可用的 spawn-subagent；顾问候选池与外部执行器由本插件及 agent-subagent 配置共同决定。
<!-- /aw:compatibility-native -->

<!-- aw:routing-none -->
通过 `spawn-subagent` 选定强推理（`deep`）独立顾问并委派，席位与边界如下：
<!-- /aw:routing-none -->

<!-- aw:routing-prefer -->
通过 `spawn-subagent` 按以下候选池选定独立顾问并委派（`scope: prefer`，优先池内@@USE_WHEN_CLAUSE@@、缺口回落基座；未锁模型与池外补位偏向 `deep`）：

@@TABLE@@
<!-- /aw:routing-prefer -->

<!-- aw:routing-strict-direct -->
通过 `spawn-subagent` 从以下候选池选定独立顾问并委派（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@）：

@@TABLE@@
<!-- /aw:routing-strict-direct -->

<!-- aw:routing-strict-guided -->
通过 `spawn-subagent` 从以下候选池选定独立顾问并委派（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；@@GUIDANCE_SCOPE@@偏向 `deep`）：

@@TABLE@@
<!-- /aw:routing-strict-guided -->
