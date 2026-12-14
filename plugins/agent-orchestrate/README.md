# Agent Orchestrate

面向任意领域的通用多代理并发编排插件：当任务需要把批量工作拆片并行覆盖、让多路隔离 worker 同题竞速，或针对高返工代价的分歧方案并行产出独立候选再评审融合时，提供开箱即用的结构化编排方法。

## 安装

安装 `agent-orchestrate` 会自动检查同源依赖 `agent-subagent`。**零必填配置、开箱即用**，支持全部 AW 目标平台，且不向主会话注入常驻触发规则。

```bash
aw plugin install agent-orchestrate --scope user
```

## 包含的 Skill

两个 Skill 均为模型可调用，也可通过用户显式点名启动：

| Skill | 什么时候使用 |
| --- | --- |
| `orchestrate-swarm` | 需要将大批量工作按模块、目录、文档集、维度或用例分片并行覆盖，或以 `first-pass` / `rank-all` / `best-of` 同题竞速并经证据闸门聚合汇报时。 |
| `orchestrate-arena` | 面对高返工代价、有实质分歧或无先例的架构、接口、算法、产品/技术方案或复杂设计，需要并行生成 2–3 份独立竞争方案，经独立裁判打分后选定唯一基座并手工嫁接优点时。 |

## 典型用法

```text
把这 8 个服务的权限校验逻辑拆片并行检查一遍，核对是否都覆盖了租户隔离和过期令牌拒绝，基于当前 HEAD 报出明确证据和问题清单。
```

```text
使用 orchestrate-swarm，以 best-of 方式让 3 个隔离 worker 同时排查这条流水线偶发超时的根因，按实测复现证据选出最可靠的结论。
```

```text
使用 orchestrate-arena，针对多区域计费对账与幂等补偿机制发起多候选方案竞争，经独立裁判评估后选出最易演进的基座并融合亮点。
```

## 选择与边界

- **批量覆盖 / 竞速择优 vs 竞争融合**：只要分片覆盖全量对象，或同题竞速直接取胜出结果，用 `orchestrate-swarm`；需要独立裁判按隐藏评分标准评判、通读全稿选基并手工按单一心智模型嫁接亮点，用 `orchestrate-arena`。
- **不替代的单一职责场景**：单席或少量正交来源的只读事实查证、仅需只读第二意见/反例分析、仅审查已有成品，以及需要多阶段依赖规划与代码合并门禁的完整工程实施，应直接由主会话或环境中已安装的对应专项能力处理，不强行套用多代理编排。

## 候选池配置（零必填，支持 `common` 跨平台共享）

本插件不自带执行器定义，所有子代理派发、模型画像、自省与权限边界均通过 `agent-subagent` 完成。零配置即可按各角色目标档位开箱运行；如需为特定编排角色固定或优先选用成员，可按需配置以下 3 个可选池对象（支持 `common` 跨平台共享，仅给 `native` 锁模型或上下限时在目标平台层配置）：

| 配置字段 | 作用范围 | 目标档位 | 推荐边界 (`scope`) |
| --- | --- | --- | --- |
| `swarmPool` | `orchestrate-swarm` 并行 worker | `standard` | `prefer`（允许缺口回落基座） |
| `arenaPool` | `orchestrate-arena` Phase B 竞争候选 | `strong` | `prefer`（允许缺口回落基座） |
| `arenaJudgePool` | `orchestrate-arena` Phase C 独立只读裁判 | `frontier` | `strict`（仅限池内，绝不溢出） |

每条候选均沿用 `agent-subagent` 统一结构 `{ executor?, model?, minEffort?, maxEffort?, useWhen? }`（列入角色池即授权、不按 `modelProfiles.tiers` 排除，模型专长与保底统一在 `agent-subagent` 的 `modelProfiles` 中维护）：
- `scope: "prefer"` 优先匹配池内符合 `useWhen` 与模型画像专长的候选，缺口或异构补位回落到 `agent-subagent` 基座策略；
- `scope: "strict"` 在原生与本机 `generic` 平台均完全封闭，全池不可用或全被 `useWhen` 排除时停报缺口（需兜底宿主时在池内显式加入 `native`）；在离线导出（`skill.managed-commands` 为 `unsupported`）或任务禁外发剥离池内外部执行器时，受损的 `strict` 池会按 `agent-subagent` 统一防死锁规则降级为 `prefer` 仅保留原生成员。

## 边界

- **副作用**：会并行启动多个干净上下文子代理；涉及写操作时，每个写 worker 或竞争候选都必须被分配互斥路径、独立输出目录或独立 git worktree，不共享同一写入位置。
- **不自动越权**：默认不自动执行 `git push` 或修改未授权目录；不向主会话挂载常驻 `Instructions` 规则。
- **外发优先级**：严格遵守 `agent-subagent` 统一裁决优先级——任务禁外发最高，基座 `routingMode=native-only` 拦截所有候选池中的外部执行器（仅当任务允许外发且用户当轮口头点名外部执行器时放行）。
