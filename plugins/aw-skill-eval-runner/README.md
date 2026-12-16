# AW Skill Eval Runner

校验 `aw.eval-suite.v1` 用例套件、在独立隔离上下文完成 Oracle 审核与异常归因，并在披露成本、外部脚本副作用与隔离等级后执行跨宿主 Skill 评测、离线重评及静态 HTML 对比报告。不依赖其他插件。

## 安装

```bash
aw target set codex
aw plugin install aw-skill-eval-runner --scope user
```

支持 Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI、Grok Build 与 `generic`（通用 Skills）。需要 `PATH` 中可用的 `aw-skill-eval`（`@lesliechan721/agent-skill-eval`）；涉及 AW 插件矩阵物化或单 Skill 消融时，另需兼容 `aw.skill-eval.v4` 的 `aw`。

## 包含的 Skill

| Skill | 什么时候使用 |
| --- | --- |
| `aw-skill-eval`（手动调用） | 校验 `aw.eval-suite.v1` 套件、在干净隔离上下文独立审核 Oracle 或归因异常结果、估算成本与副作用后执行 `aw-skill-eval run` / `regrade` / `report` |

## 典型用法

需用户显式调用 `$aw-skill-eval` 或 `/aw-skill-eval`：

```text
用 $aw-skill-eval 校验这套 aw.eval-suite.v1 套件，先不要运行模型。
```

```text
用 $aw-skill-eval 在干净隔离上下文独立审核这组用例的前提与 Oracle，指出可复现漏洞但不改用例。
```

```text
用 $aw-skill-eval 估算这份实验计划的调用量、外部脚本副作用与隔离等级，确认后运行并生成 HTML 对比报告。
```

```text
用 $aw-skill-eval 基于刚改好的判据离线重评已有运行目录，对比 v1 与 v2 的改判变化。
```

## 边界

- **只读与职责边界**：本插件负责校验、独立审核、执行编排、离线重评与归因，不代写或修改生产 Skill 与用例，也不作发布决定。
- **独立审核与归因**：需要正式 Oracle 审核，或运行出现失败、未评分、出错、回归、结果将驱动生产 Skill 修改时，必须在未参与本次 Skill 或 Oracle 设计的干净隔离上下文完成审核或归因，严禁设计者代签通过。
- **外部副作用与凭据**：`aw-skill-eval run` 会访问模型网络、使用现有宿主凭据环境（绝不读取或打印凭据值）并执行计划中声明的 `setupCommands`、`command` 与外部 `acpCommand`；`regrade` 零次重跑被测 Agent，但仍可能执行 `runOnFrozenSnapshot: true` 的命令检查与评判模型调用。
- **隔离与评判安全**：命中 `host-shared` 与同名用户 Skill 冲突时直接阻断；评判宿主未通过发送前无工具或只读沙箱核验时默认拒评，不静默放行或自动重试。
