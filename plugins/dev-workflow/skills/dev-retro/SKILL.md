---
name: dev-retro
description: 复盘会话环境摩擦或仓库历史重复错的快捷入口：内置完整跨阶段工程判据，高风险提案呈现前打包做独立复核并输出分桶提案，经批准后逐级硬化仓库或落地本仓一手 Skill 改进并验证。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；按需查 Git 历史，子代理委派优先经 spawn-subagent，Skill 改动依赖 agent-content-toolkit 与 agent-skill-toolkit，账本 CLI 需 Node.js 22+。
metadata:
  short-description: 复盘会话摩擦与重复错，高风险前置复核后分桶提案，获批再改
---

# Dev Retro

仓库 Agent 环境复盘快捷入口，与 `dev-workflow` 复盘路线共享权威方法与全部工程判据。

## 核心纪律

- 首句复述用户目标与最小变化，随即推进。
- 自查代码、日志或 Git 历史定案。所有硬化与改写方案在阶段 1 分桶提案交用户确认，高风险项先独立复核。
- 无高价值改进或前提不成立就直接反对并停报，不凑数。
- **消费者闭合与证据标注**：阶段 2 获批落地时沿真实消费者同步更新并严禁放宽有效断言；亲跑可执行的坏样本红绿与校验，关键结论标注实测输出、推断或未验证。
- **停止与不可逆边界**：沿用已授权累计预算（换会话不重置），绝不自动 `git commit`、`git push`、建 PR、部署或删除真实数据。
- **委派通道**。优先经 `spawn-subagent`，未安装则用可用的原生子代理。
- **Agent-Facing** 含指令、触发 `description`、工具/参数启用条件或示例、路由/门禁、跨 Skill 边界/引用及裁决用 Eval 用例/fixture/Oracle。

### 复杂改动路由

{{aw.include:gate-a-policy}}

**复杂改动执行**。阶段 1 命中强制外派则建议获批后派干净上下文实现者（限定写入白名单，禁自动提交）或带走交接。带走时按第 4 节附自包含摘要，提示显式启动 `dev-implement` 或 `dev-workflow`。未命中可获批后原地直写。主会话更新账本。复杂改动及非等义机械修正的 Agent-Facing 内容须独立 `dev-review`。

{{aw.include:decision-gate}}

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

---

{{aw.include:retro-playbook}}
