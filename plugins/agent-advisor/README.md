# Agent Advisor

为各类工作提供中途自发的独立只读第二意见与多模型异构对比能力：当主会话连续受阻、陷入冲突假设或面临不可逆高代价拍板时，模型可主动整理去锚定问题包向异构顾问求助反例与盲区，并在重大分歧时自适应并行对比多个异构模型，再由主会话核验裁决。

## 安装

安装 `agent-advisor` 会自动检查同源依赖 `agent-subagent`。**零必填配置、开箱即用**，支持全部 AW 目标平台（7 个原生平台交付 Skill 与 1 条极简主会话触发规则，`generic` 仅交付 Skill）。

```bash
aw plugin install agent-advisor --scope user
```

## 包含的能力

| 组件 | 什么时候生效 |
| --- | --- |
| `consult-advisor`（Skill） | 任务遇到实质判断卡点、高代价决策拍板前，或用户显式要求独立第二意见/多模型对比时。 |
| `consult-advisor-trigger`（主会话规则） | 在支持的原生平台提醒模型识别连续受阻、冲突假设与不可逆拍板信号，主动调用 `consult-advisor`，同时拦截可直测事实与机械小改的误触发。 |

## 典型用法

```text
这两个修复方案都解释了一部分现场现象，但代价都很大。帮我找一个独立第二意见，重点找出各自最可能翻车的前提，并给一个最低成本的证伪测试。
```

```text
使用 consult-advisor，用多个异构模型并行评估这份迁移策略，对比各自指出的不可逆风险和更简替代路径。
```

## 候选池配置（零必填，支持 `common` 跨平台共享）

零配置即可开箱使用（目标档位 `frontier`，并按决策风险在基线上微调推理强度：常规卡点派 1 名优先异构顾问；不可逆高代价实质对立分歧自动升为 2 名异构对比，允许范围内无第二家族时保持 1 名独立顾问并说明限制）。如需指定专属顾问成员，仅需配置 1 个可选对象字段（支持在 `common` 跨平台共享，仅给 `native` 精确锁模型或上下限时在目标平台层配置）：

- `advisorPool`：可选统一候选池对象 `{ scope: "prefer" | "strict", candidates: CandidateEntry[1..16] }`。
  - 每条候选支持 `{ executor?, model?, minEffort?, maxEffort?, useWhen? }`：列入即授权，不按 `modelProfiles.tiers` 排除；单席排座优先匹配 `useWhen` 与 `agent-subagent` 全局 `modelProfiles` 的 `strengths`/`avoid`；`minEffort`/`maxEffort` 按侧覆写画像约束（同值即锁定单一强度）；若条目需参与 2 席异构对比补位或全场景通用请留空 `useWhen`；
  - `scope: "prefer"`（推荐）支持部分定制——优先匹配池内首选，未命中、离线或 2 席对比缺少第二模型家族时，仅对缺失席位落入基座策略补位；
  - `scope: "strict"` 完全封闭——仅限池内候选，绝不溢出池外，全池不可用或全被 `useWhen` 排除且无池内兜底时停报缺口。

## 升级说明（`0.2.0 → 0.3.0`）

`0.3.0` 将原平铺数组 `advisorCandidates` 升级为统一候选池对象 `advisorPool`（含必填 `scope` 与带可选 `useWhen` 的 `candidates[]`）。此前若已保存旧字段，请按需清理并重新应用：

```bash
aw plugin config reset agent-advisor --yes                       # 清除 common 层旧配置
aw plugin config reset agent-advisor --platform <target> --yes   # 如曾在特定平台层保存过旧配置，按平台逐一清除
```

## 边界

- 只读顾问，不直接修改项目、不替代主任务负责人做最终交付决策。
- **外部传输边界**：遵循 `agent-subagent` 统一裁决优先级——任务禁止外发时绝对限定原生；在 `agent-subagent` 将 `routingMode` 设为 `native-only` 时同样全局限定原生（仅当轮口头明确点名外部执行器且任务允许外发时放行）。
- 单次廉价实测即可确认的问题先实测不咨询；应由用户决定的需求取舍直接与用户确认；不替代针对完整交付物的全面审查或并行生产多套竞争实现。
