<!-- aw:arena-compatibility-generic -->
通用 Agent Skills 产物，依赖可用的 spawn-subagent；不依赖 AW 托管外部执行器配置。
<!-- /aw:arena-compatibility-generic -->

<!-- aw:arena-compatibility-native -->
AW 支持的宿主，依赖可用的 spawn-subagent；跨平台候选池由本插件及 agent-subagent 配置共同决定。
<!-- /aw:arena-compatibility-native -->

<!-- aw:review-compatibility-generic -->
通用 Agent Skills 产物；独立视角审查与对抗实测破防依赖可用的 spawn-subagent，不依赖 AW 托管外部执行器配置。
<!-- /aw:review-compatibility-generic -->

<!-- aw:review-compatibility-native -->
AW 支持的宿主；独立视角审查与对抗实测破防依赖可用的 spawn-subagent，审查候选池由本插件及 agent-subagent 配置共同决定。
<!-- /aw:review-compatibility-native -->

<!-- aw:arena-candidates-none -->
通过 `spawn-subagent` 选定 **2–3 席**隔离竞争候选并一次并行启动全新干净上下文子代理（能力偏向 `strong`/`deep`、默认中性执行角色）：

- **异构与单家族回退**：优先组合不同模型家族与执行器；可用范围内仅单家族时仍保留 **2–3 席**同源隔离并行并在综合说明中披露（仅当用户当轮显式硬要求跨厂商且不可满足时停报缺口）。
<!-- /aw:arena-candidates-none -->

<!-- aw:arena-candidates-prefer -->
通过 `spawn-subagent` 按以下候选池选定 **2–3 席**隔离竞争候选并一次并行启动全新干净上下文子代理（`scope: prefer`，优先池内@@USE_WHEN_CLAUSE@@、缺口回落基座；未锁模型与池外补位偏向 `strong`/`deep`、默认中性执行角色）：

@@TABLE@@

- **异构与单家族回退**：优先组合不同模型家族与执行器；允许范围内仅单家族时仍保留 **2–3 席**同源隔离并行并在综合说明中披露（仅当用户当轮显式硬要求跨厂商且不可满足时停报缺口）。
<!-- /aw:arena-candidates-prefer -->

<!-- aw:arena-candidates-strict-direct -->
通过 `spawn-subagent` 从以下候选池选定 **2–3 席**隔离竞争候选并一次并行启动全新干净上下文子代理（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；默认中性执行角色）：

@@TABLE@@

- **异构与单家族回退**：优先组合池内不同模型家族与执行器；池内仅单家族时仍保留 **2–3 席**同源隔离并行并在综合说明中披露（仅当用户当轮显式硬要求跨厂商且不可满足时停报缺口）。
<!-- /aw:arena-candidates-strict-direct -->

<!-- aw:arena-candidates-strict-guided -->
通过 `spawn-subagent` 从以下候选池选定 **2–3 席**隔离竞争候选并一次并行启动全新干净上下文子代理（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；@@GUIDANCE_SCOPE@@偏向 `strong`/`deep`、默认中性执行角色）：

@@TABLE@@

- **异构与单家族回退**：优先组合池内不同模型家族与执行器；池内仅单家族时仍保留 **2–3 席**同源隔离并行并在综合说明中披露（仅当用户当轮显式硬要求跨厂商且不可满足时停报缺口）。
<!-- /aw:arena-candidates-strict-guided -->

<!-- aw:arena-judge-none -->
全部候选完成后，通过 `spawn-subagent` 启动 **1 名**全新干净上下文独立只读裁判（能力偏向 `deep`、默认中性执行角色、复用本会话已确认的可用模型信息）：

- **避开参赛家族与匿名打分**：**优先避开 Phase B 参赛模型家族/执行器**；若可用家族均与参赛家族重合，启用干净上下文中性裁判（尽量避开主会话家族）并披露。裁判仅按匿名路径标签逐条按 Phase A 评分标准打分并推荐基座，不预读主代理倾向。
- **无子代理宿主回退**：仅当宿主完全无法委派子代理时，由主代理严格按 Phase A 评分标准裁决并披露限制。
<!-- /aw:arena-judge-none -->

<!-- aw:arena-judge-prefer -->
全部候选完成后，通过 `spawn-subagent` 按以下候选池启动 **1 名**全新干净上下文独立只读裁判（`scope: prefer`，优先池内@@USE_WHEN_CLAUSE@@、缺口回落基座；未锁模型与池外补位偏向 `deep`、默认中性执行角色、复用本会话已确认的可用模型信息）：

@@TABLE@@

- **避开参赛家族与匿名打分**：**优先避开 Phase B 参赛模型家族/执行器**；若允许范围内可用家族均与参赛家族重合，启用干净上下文中性裁判（尽量避开主会话家族）并披露。裁判仅按匿名路径标签逐条按 Phase A 评分标准打分并推荐基座，不预读主代理倾向。
- **无子代理宿主回退**：仅当宿主完全无法委派子代理时，由主代理严格按 Phase A 评分标准裁决并披露限制。
<!-- /aw:arena-judge-prefer -->

<!-- aw:arena-judge-strict-direct -->
全部候选完成后，通过 `spawn-subagent` 从以下候选池启动 **1 名**全新干净上下文独立只读裁判（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；默认中性执行角色）：

@@TABLE@@

- **避开参赛家族与匿名打分**：**优先避开 Phase B 参赛模型家族/执行器**；若池内家族均与参赛家族重合，启用池内干净上下文中性裁判并披露。裁判仅按匿名路径标签逐条按 Phase A 评分标准打分并推荐基座，不预读主代理倾向。
- **无子代理宿主回退**：仅当宿主完全无法委派子代理时，由主代理严格按 Phase A 评分标准裁决并披露限制（`scope: strict` 池全不可用按 `spawn-subagent` 停报缺口）。
<!-- /aw:arena-judge-strict-direct -->

<!-- aw:arena-judge-strict-guided -->
全部候选完成后，通过 `spawn-subagent` 从以下候选池启动 **1 名**全新干净上下文独立只读裁判（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；@@GUIDANCE_SCOPE@@偏向 `deep`、默认中性执行角色、复用本会话已确认的可用模型信息）：

@@TABLE@@

- **避开参赛家族与匿名打分**：**优先避开 Phase B 参赛模型家族/执行器**；若池内家族均与参赛家族重合，启用池内干净上下文中性裁判并披露。裁判仅按匿名路径标签逐条按 Phase A 评分标准打分并推荐基座，不预读主代理倾向。
- **无子代理宿主回退**：仅当宿主完全无法委派子代理时，由主代理严格按 Phase A 评分标准裁决并披露限制（`scope: strict` 池全不可用按 `spawn-subagent` 停报缺口）。
<!-- /aw:arena-judge-strict-guided -->

<!-- aw:review-independent-none -->
**常规审查独立视角**：仅在常规审查中、且被审对象由当前会话刚编写并需要正式独立审查时，通过 `spawn-subagent` 启动 **1 席**干净上下文独立审查者（能力偏向 `strong`/`deep`、默认中性执行角色，优先与作者模型家族异构）：
- **隔离与防递归**：不把作者私有推理喂给审查者，明确告知其直接完成本次独立审查、不再二次委派；若命中第 4 节对抗实测条件，由主会话负责升级多代理对抗。
- **环境回退**：可用范围内无异构源时，回退干净上下文独立审查并披露；仅当宿主无可用子代理委派能力时标明“作者自查覆盖”。
<!-- /aw:review-independent-none -->

<!-- aw:review-independent-prefer -->
**常规审查独立视角**：仅在常规审查中、且被审对象由当前会话刚编写并需要正式独立审查时，通过 `spawn-subagent` 按以下候选池启动 **1 席**干净上下文独立审查者（`scope: prefer`，优先池内@@USE_WHEN_CLAUSE@@、缺口回落基座；未锁模型与池外补位偏向 `strong`/`deep`、默认中性执行角色；优先与作者模型家族异构）：

@@TABLE@@

- **隔离与防递归**：不把作者私有推理喂给审查者，明确告知其直接完成本次独立审查、不再二次委派；若命中第 4 节对抗实测条件，由主会话负责升级多代理对抗。
- **环境回退**：允许范围内无异构源时，回退允许范围内的干净上下文独立审查并披露；仅当宿主无可用子代理委派能力时标明“作者自查覆盖”。
<!-- /aw:review-independent-prefer -->

<!-- aw:review-independent-strict-direct -->
**常规审查独立视角**：仅在常规审查中、且被审对象由当前会话刚编写并需要正式独立审查时，通过 `spawn-subagent` 从以下候选池启动 **1 席**干净上下文独立审查者（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；默认中性执行角色；优先与作者模型家族异构）：

@@TABLE@@

- **隔离与防递归**：不把作者私有推理喂给审查者，明确告知其直接完成本次独立审查、不再二次委派；若命中第 4 节对抗实测条件，由主会话负责升级多代理对抗。
- **环境回退**：池内无异构源时，回退池内干净上下文独立审查并披露；仅当宿主无可用子代理委派能力时标明“作者自查覆盖”（`scope: strict` 池全不可用按 `spawn-subagent` 停报缺口）。
<!-- /aw:review-independent-strict-direct -->

<!-- aw:review-independent-strict-guided -->
**常规审查独立视角**：仅在常规审查中、且被审对象由当前会话刚编写并需要正式独立审查时，通过 `spawn-subagent` 从以下候选池启动 **1 席**干净上下文独立审查者（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；@@GUIDANCE_SCOPE@@偏向 `strong`/`deep`、默认中性执行角色；优先与作者模型家族异构）：

@@TABLE@@

- **隔离与防递归**：不把作者私有推理喂给审查者，明确告知其直接完成本次独立审查、不再二次委派；若命中第 4 节对抗实测条件，由主会话负责升级多代理对抗。
- **环境回退**：池内无异构源时，回退池内干净上下文独立审查并披露；仅当宿主无可用子代理委派能力时标明“作者自查覆盖”（`scope: strict` 池全不可用按 `spawn-subagent` 停报缺口）。
<!-- /aw:review-independent-strict-guided -->

<!-- aw:review-adversarial-none -->
2. 通过 `spawn-subagent` 并行启动 **2 席**彼此隔离、不互看结论且未参与被审版本编写的对抗者（能力偏向 `strong`/`deep`、默认中性执行角色）。优先跨模型家族/执行器并尽量避开作者家族；可用范围内仅单家族时仍保留 **2 席**同源隔离并行并在输出中披露。
<!-- /aw:review-adversarial-none -->

<!-- aw:review-adversarial-prefer -->
2. 通过 `spawn-subagent` 按以下候选池并行启动 **2 席**彼此隔离、不互看结论且未参与被审版本编写的对抗者（`scope: prefer`，优先池内@@USE_WHEN_CLAUSE@@、缺口回落基座；未锁模型与池外补位偏向 `strong`/`deep`、默认中性执行角色）。优先跨模型家族/执行器并尽量避开作者家族；允许范围内仅单家族时仍保留 **2 席**同源隔离并行并在输出中披露。

@@INDENTED_TABLE@@
<!-- /aw:review-adversarial-prefer -->

<!-- aw:review-adversarial-strict-direct -->
2. 通过 `spawn-subagent` 从以下候选池并行启动 **2 席**彼此隔离、不互看结论且未参与被审版本编写的对抗者（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；默认中性执行角色）。优先跨模型家族/执行器并尽量避开作者家族；池内仅单家族时仍保留 **2 席**同源隔离并行并在输出中披露。

@@INDENTED_TABLE@@
<!-- /aw:review-adversarial-strict-direct -->

<!-- aw:review-adversarial-strict-guided -->
2. 通过 `spawn-subagent` 从以下候选池并行启动 **2 席**彼此隔离、不互看结论且未参与被审版本编写的对抗者（`scope: strict`，仅限池内@@USE_WHEN_CLAUSE@@；@@GUIDANCE_SCOPE@@偏向 `strong`/`deep`、默认中性执行角色）。优先跨模型家族/执行器并尽量避开作者家族；池内仅单家族时仍保留 **2 席**同源隔离并行并在输出中披露。

@@INDENTED_TABLE@@
<!-- /aw:review-adversarial-strict-guided -->
