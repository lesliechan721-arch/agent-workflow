# AW Skill Eval Runner

校验 `aw.eval-suite.v1` 用例套件、查看用户预设与排查驱动/模型能力，经 `--dry-run` 预演核算与授权执行跨宿主 Skill 评测、消融对照、离线重评及静态 HTML 对比报告，并对冻结评测结果做跑后异常归因。不依赖其他插件。

## 安装

```bash
aw target set codex
aw plugin install aw-skill-eval-runner --scope user
```

支持 Codex、Claude Code、Antigravity、OpenCode、Pi、GitHub Copilot CLI、Grok Build 与 `generic`（通用 Skills）。需要 `PATH` 中可用的 `aw-skill-eval`（`@lesliechan721/agent-skill-eval`）；涉及 AW 插件矩阵物化或单 Skill 消融时，另需兼容 `aw.skill-eval.v4` 的 `aw`。

## 包含的 Skill

| Skill | 什么时候使用 |
| --- | --- |
| `aw-skill-eval` | 校验 `aw.eval-suite.v1` 套件、查看预设与排查驱动/模型或插件消融物化、经 `--dry-run` 预演并授权执行跨宿主评测/离线重评/HTML 对比报告，或对冻结评测结果做异常归因 |

## 典型用法

支持模型按需自动触发，也可显式调用 `$aw-skill-eval` 或 `/aw-skill-eval`：

```text
帮我校验这套 aw.eval-suite.v1 套件，确认用例键和告警，先不要运行模型。
```

```text
查看我本机的 Skill Eval 预设和可用驱动/模型，再对这份消融实验计划做 --dry-run 预演，确认成本、副作用与隔离等级后运行并生成 HTML 对比报告。
```

```text
基于刚改好的判据对已有运行目录做离线重评，先预演确认改动范围，再对比 v1 与 v2 的改判变化。
```

```text
帮我结合冻结产物 summary.json 与 trial-meta.json 归因这次评测里出现的 unscored 和候选变体回归。
```

## 边界

- **职责与近邻边界**：本插件负责套件校验、预设/驱动与物化排查、预演与执行编排、离线重评及跑后归因；不编写、修改或只读评审生产 Skill 与 Eval 用例资产，不运行普通业务单测或项目自有离线单测，也不验证评测 CLI 自身构建与运行面。
- **跑前 `--dry-run` 预演与组合调用授权**：启动任何 `run` 或 `regrade` 前必先运行 `--dry-run --json`。若存在硬阻断（`severity: "blocking"`、`blocked: true` 或 `emptyMatrix`）须先修正计划或放行参数；无硬阻断时仅当用户本人在当轮直接明确请求执行且 CLI 判定允许自动授权时可直接继续；若由其他工作流/Skill 组合触发（无论调用量多少），或用户直接请求命中需确认风险（调用量上限、多轮交互、外部脚本副作用、隔离风险、非受限评判等），均须先展示预演清单并获明确授权。
- **跑后独立归因边界**：日常运行不设跑前独立审核门禁；环境、工具、隔离或观测故障可当场诊断。若出现模糊语义失败、回归或结果将驱动生产 Skill 修改，须在未参与设计的干净隔离上下文完成独立归因；无法取得独立上下文时须显式标注“尚未独立归因”，完成独立归因前不得据此修改生产 Skill。
- **隔离、外部副作用与评判安全**：绝不读取或打印凭据值；`host-shared`（含自定义 ACP）命中 `--strict-isolation` 或同名用户 Skill 冲突时直接阻断；评判宿主未实证无工具或只读沙箱时默认拒评（仅在用户明示确认提示注入与沙箱临时凭据暴露风险后才允许 `--allow-unrestricted-judge`，且 `readonly-agent` 模式永不豁免）。
