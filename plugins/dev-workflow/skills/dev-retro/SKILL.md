---
name: dev-retro
description: 复盘会话环境摩擦或仓库历史重复错的快捷入口：内置完整跨阶段工程判据，先输出只读分级提案，经逐项批准后逐级硬化仓库或落地本仓一手 Skill 改进并验证。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；默认读取当前会话上下文，按需检索项目 Git 历史，仅在用户逐项批准后修改仓库文件、本仓一手 Skill 权威源码和/或更新本地 .dev-workflows/backlog.md 并运行本地检查；本仓一手 Skill 改动依赖 agent-content-toolkit 与 agent-skill-toolkit，可选账本 CLI 依赖 Node.js 22+。
metadata:
  short-description: 复盘会话摩擦与重复错，先只读提案、批准后硬化仓库或本仓一手 Skill
---

# Dev Retro

仓库 Agent 环境复盘快捷入口，与 `dev-workflow` 复盘路线共享权威方法与全部工程判据。

## 核心纪律

- **先复述目标**：首条回复开头，一句话重述用户目标与满足它的最小变化，随即推进。
- **事实自己查，方案交人定**：能查代码、日志或 Git 历史定案的客观事实直接查证，不拿可验证问题打断用户；所有硬化与改写方案均在阶段 1 只读提案中交由用户逐项确认。
- **敢说“不”（Candor）与反凑数**：无高价值改进或前提不成立时直接反对并停报，不默认顺从或为凑条数造噪声。
- **消费者闭合与证据标注**：阶段 2 获批落地时沿真实消费者同步更新并严禁放宽有效断言；自己能跑的坏样本红/绿与校验绝不推给用户，关键结论标注依据（实测输出 / 推断 / 未验证）。
- **停止与不可逆边界**：沿用已授权累计预算（换会话不重置），绝不自动 `git commit`、`git push`、建 PR、部署或删除真实数据。
- **复杂改动路由**：阶段 1 提案命中复杂改动且具备子代理能力时，默认建议批准后派发全新干净上下文子代理实施（提示须写明写入白名单、主工作树严禁自动 `git commit`、账本留主会话更新，并按第 4 节阶段 1 第 4 点直接展开自包含验证门禁而非传本入口相对路径；搭配独立 `dev-review`），或按第 4 节阶段 1 第 4 点附可粘贴交接摘要提示用户显式启动 `dev-implement` / `dev-workflow`。

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

---

{{aw.include:retro-playbook}}
