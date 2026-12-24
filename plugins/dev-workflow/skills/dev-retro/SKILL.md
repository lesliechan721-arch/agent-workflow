---
name: dev-retro
description: 复盘会话环境摩擦或仓库历史重复错的快捷入口：内置完整跨阶段工程判据，高风险提案呈现前打包做独立复核并输出一屏行动分桶提案，经批准后逐级硬化仓库或落地本仓一手 Skill 改进并验证。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；按需查 Git 历史，子代理委派优先经 spawn-subagent，Skill 改动依赖 agent-content-toolkit 与 agent-skill-toolkit，账本 CLI 需 Node.js 22+。
metadata:
  short-description: 复盘会话摩擦与重复错，高风险前置复核后一屏分桶提案，获批再改
---

# Dev Retro

仓库 Agent 环境复盘快捷入口，与 `dev-workflow` 复盘路线共享权威方法与全部工程判据。

## 核心纪律

- **先复述目标**：首条回复开头，一句话重述用户目标与满足它的最小变化，随即推进。
- **事实自己查，方案交人定**：能查代码、日志或 Git 历史定案的客观事实直接查证；所有硬化与改写方案均在阶段 1 一屏行动分桶提案中交由用户确认（高风险项先过前置独立复核）。
- **敢说“不”（Candor）与反凑数**：无高价值改进或前提不成立时直接反对并停报，不默认顺从或为凑条数造噪声。
- **消费者闭合与证据标注**：阶段 2 获批落地时沿真实消费者同步更新并严禁放宽有效断言；自己能跑的坏样本红/绿与校验绝不推给用户，关键结论标注依据（实测输出 / 推断 / 未验证）。
- **停止与不可逆边界**：沿用已授权累计预算（换会话不重置），绝不自动 `git commit`、`git push`、建 PR、部署或删除真实数据。
- **委派通道**。委派子代理优先经 `spawn-subagent`，未安装且宿主支持时改用原生子代理。
- **复杂改动路由**。按整项任务判断。仅极小单点微改可在获批后原地实施，须同时满足以下条件。
  - 无独立规格或设计、不拆片、单一验证闭环，且非外部路线升级。
  - 仅改纯人读文档/注释/排版（不触公开协议，不限文件数），或做显而易见的单点修补。排除新模块、多分支新逻辑与复杂排错。
  - 不触及跨模块公开契约或核心高危运行不变量（锁/并发状态机、权限沙箱/外部输入汇点、不可逆清理/迁移）。
  - Agent-Facing 内容仅限等义机械修正。范围包括指令（含 `SKILL.md`、`AGENTS.md`、`CLAUDE.md`、规则、Playbook、Reference 与本仓一手 Skill）、触发 `description`、工具/参数启用条件或示例、路由/门禁、跨 Skill 边界/引用，以及作为裁决依据的 Eval 用例（如 `cases.json`）、fixture 或 Oracle。
- **复杂改动执行**。阶段 1 默认建议获批后外派干净上下文实现子代理，明确写入白名单、禁自动 `git commit`，账本由主会话更新，另做独立 `dev-review`。无法委派或用户明示直做时由主会话实施并披露限制，委派失败附报错。需带走时按第 4 节附自包含交接摘要，提示显式启动 `dev-implement` 或 `dev-workflow`。

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

---

{{aw.include:retro-playbook}}
