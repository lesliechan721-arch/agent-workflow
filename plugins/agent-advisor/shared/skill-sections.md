<!-- aw:compatibility-generic -->
支持子代理委派的通用 Agent 宿主，依赖可用的 spawn-subagent；本通用产物仅交付 Skill，不包含原生主会话触发规则或 AW 托管外部执行器。
<!-- /aw:compatibility-generic -->

<!-- aw:compatibility-native -->
AW 支持的宿主，依赖可用的 spawn-subagent；顾问候选池与外部执行器由本插件及 agent-subagent 配置共同决定。
<!-- /aw:compatibility-native -->

<!-- aw:routing-pool -->
专属顾问候选池（交由 `spawn-subagent` 按当前策略选席）：

| # | executor | model | reasoningEffort |
| --- | --- | --- | --- |
@@ROWS@@
<!-- /aw:routing-pool -->
