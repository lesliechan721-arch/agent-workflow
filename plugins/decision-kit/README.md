# Decision Kit

在动手设计或编码之前，通过按决策树前沿推进的逐轮访谈和具象优先的低成本可丢弃原型，把未定的产品取舍、界面体验与状态规则落成清晰、可追溯的决定。

## 安装

```bash
aw target set codex claude
aw plugin install decision-kit --scope user
```

支持 Codex、Claude Code、Antigravity、Cursor、OpenCode、Pi、GitHub Copilot CLI 和 Grok Build；`generic` 只输出通用 Skills。

安装会自动检查同源依赖 `human-content` 与 `agent-subagent`，分别在复杂已有材料妨碍理解时提供 `explain-clearly`，以及在非平凡原型构建时提供 `spawn-subagent` 委派调度。普通短问题与极小原型直接处理，不强制制作阅读页或启动子代理。

## 包含的 Skill

| Skill | 什么时候使用 |
| --- | --- |
| [`decision-grill`](skills/decision-grill/README.md) | 围绕计划、业务规则或重要产品选择按决策树前沿逐轮追问并附推荐项，主动暴露分支、假设与后果；中途遇界面或未定规则手感分支及时切入原型校准 |
| [`decision-prototype`](skills/decision-prototype/README.md) | 界面布局、信息层级、交互流程或未定业务规则尚未定型时优先使用，用聚焦、低密度的可丢弃原型直观看清、收集反馈并记录接受边界 |

## 典型用法

```text
围绕新的租户退出与数据保留规则逐轮问我，先查清楚仓库现状，把遗漏分支和后果问透。
```

```text
这个审批页面的筛选和详情排布我拿不准，给我做 2–3 个结构不同的原型变体放进切换器里让我点点看。
```

```text
草稿、提交、撤回和驳回重提的状态规则我怕有漏网边界，先做一个单文件可点开的逻辑原型让我试一遍。
```

## 两个 Skill 怎么选

- **想通过问答把目标、业务规则、分支和后果想清** → `decision-grill`（中途若遇界面或未定规则手感分支，会提议并在你同意或已授权后切入 `decision-prototype` 校准后再回到决策树）
- **明确要亲手体验未定布局、交互式规则/状态演示或最小运行探针再拍板** → `decision-prototype`
- **规则基本已定、只需把已有复杂文档、规格或耦合机制讲清楚** → `explain-clearly`

## 边界

- **查事实归 Agent，拍决定归用户**：能从仓库代码、配置或最小实验中确认的事实由 Agent 自行核查或实测，不抛给用户凭直觉猜；纯内部工程选型归工程设计，不拉用户做原型仪式。
- **不自动实施产品**：两项能力停在确认共识与记录接受边界，不自动修改生产代码；原型明确标注为一次性临时产物，复用为生产实现需另行决定并按工程标准重写。
- **离线产物与版本边界**：独立 HTML 原型默认单文件离线自包含、顶层语义文档流，默认提供本地文件路径在对话收集反馈；多轮原型修订递增 revision，旧版本反馈不冒充新版本接受，无真实用户反馈绝不写入 `verdict.md`，构建子代理完成也不等于用户已接受。
- **写入边界**：持久化原型默认写入调用方指定目录或 `.dev-workflows/<decision-id>/prototypes/`，绝不修改生产源码；只读请求不触发写入。
