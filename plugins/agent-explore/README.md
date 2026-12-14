# Agent Explore

为各类工作提供大范围、陌生多源材料的隔离只读事实调查能力：当主会话面临海量阅读或中途搜索范围迅速膨胀时，模型可自发将只读查证卸载给低成本、低延迟的隔离探索子代理，返回带出处、冲突标注与覆盖边界的事实底稿。

## 安装

安装 `agent-explore` 会自动检查同源依赖 `agent-subagent`。**零必填配置、开箱即用**，支持全部 AW 目标平台（7 个原生平台交付 Skill 与 1 条极简主会话触发规则，`generic` 仅交付 Skill）。

```bash
aw plugin install agent-explore --scope user
```

> 若某个平台已自带满足需求的探索自发性，可通过 AW 插件平台排除功能不为该平台启用 `agent-explore`。

## 包含的能力

| 组件 | 什么时候生效 |
| --- | --- |
| `explore-facts`（Skill） | 需要在陌生代码库、大量文档、规范合同、长日志或多网页中搜索并核验可引用事实，或任务中途需要隔离卸载大范围阅读时。 |
| `explore-facts-trigger`（主会话规则） | 在支持的原生平台提醒模型识别大范围/膨胀阅读信号，主动调用 `explore-facts`，同时避免对 1–3 个已知文件误触发。 |

## 典型用法

```text
这批资料里有十几份访谈记录和多版本协议文档，帮我核验续费超时规则的演变，标出冲突说法和原始位置。
```

```text
使用 explore-facts，查清这个陌生仓库里权限开关从入口到后台任务的完整传递路径，给出可核验的文件与行号证据。
```

## 候选池配置（零必填，支持 `common` 跨平台共享）

零配置即可开箱使用（目标档位 `fast`，并按检索复杂度在基线上微调推理强度：常规检索定位偏轻，跨多源高歧义或冲突核对偏重）。如需指定专属探索成员，仅需配置 1 个可选对象字段（支持在 `common` 跨平台共享，仅给 `native` 精确锁模型或上下限时在目标平台层配置）：

- `explorePool`：可选统一候选池对象 `{ scope: "strict" | "prefer", candidates: CandidateEntry[1..16] }`。
  - 每条候选支持 `{ executor?, model?, minEffort?, maxEffort?, useWhen? }`：列入即授权，**不会因 `agent-subagent` 全局 `modelProfiles.tiers` 不含 `fast` 而被排除**（可直接放入 `strong`/`frontier` 模型实现高配低用）；`minEffort`/`maxEffort` 按侧覆写画像约束（同值即锁定单一强度）；`useWhen` 仅用于区分执行器、场景或故障兜底，留空为全场景通用候选；
  - `scope: "strict"`（推荐）完全封闭——仅限池内候选，绝不溢出池外，全池不可用或全被 `useWhen` 排除时停报缺口（需故障兜底宿主可在池内显式加入 `{ "executor": "native", "useWhen": "外部不可用时兜底" }`）；
  - `scope: "prefer"` 支持部分定制——优先匹配池内候选，无适用项或候选离线时落入基座策略补位。

> **跨技能共用建议**：如果希望 `explore-facts` 与其它技能发起的只读调查统一使用同一探索模型，优先在 `agent-subagent` 的 `modelProfiles` 标注 `tiers: ["fast"]`（按需设 `minEffort` 保底）并在 `defaultPool` 配置该候选，此处保持 `explorePool` 留空即可；仅当需要为 `explore-facts` 单独锁死封闭边界（`scope: "strict"`）或指定独立模型（含高配低用）时再配置 `explorePool`。

## 升级说明（`0.2.0 → 0.3.0`）

`0.3.0` 将原平铺数组 `exploreCandidates` 升级为统一候选池对象 `explorePool`（含必填 `scope` 与带可选 `useWhen` 的 `candidates[]`）。此前若已保存旧字段，请按需清理并重新应用：

```bash
aw plugin config reset agent-explore --yes                       # 清除 common 层旧配置
aw plugin config reset agent-explore --platform <target> --yes   # 如曾在特定平台层保存过旧配置，按平台逐一清除
```

## 边界

- 只读事实调查，不修改项目、不替主任务做最终决策或方案拍板。
- 已知 1–3 个具体文件或一步可定位的小查询直接读取，不启动子代理；需要特定领域深度专项流程（如代码提交历史追因或性能剖析）且环境已安装对应专精技能时，按其专精流程处理。
- 遵循 `agent-subagent` 统一裁决优先级（任务禁外发最高，基座 `routingMode=native-only` 全局拦外部）。
