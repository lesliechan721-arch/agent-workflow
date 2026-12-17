---
name: develop-aw
description: >-
  手动触发的 AW 插件与 Catalog 开发入口：按本机 CLI 实时获取 aw dev guide 同源开发指南、能力定义与命令帮助，编排插件创建、修改、验证、本地开发源刷新及安全可控的 Catalog 发布。
user-invocable: true
disable-model-invocation: true
compatibility: 需要 Node.js 22+、PATH 中兼容的 aw CLI（支持 aw dev guide 与 --json 输出）及对应工作区依赖；涉及 Skill 或正文写作时结合 agent-skill 与 agent-content。
metadata:
  short-description: 手动启动 AW 插件、Catalog 与同源开发指南编排入口
---

# Develop AW

面向 AW 插件与 Catalog 作者的手动开发与发布编排入口。所有 AW 规则、字段能力与命令参数均从本机真实 `aw` CLI 动态获取，不在静态正文缓存可能漂移的主题清单元数据或字段清单。

## 任务判断与协作边界

先从用户路径、当前仓库与已有回执确认目标（Catalog Workspace、Plugin 源、Skill 源或运行包）、允许修改范围与只读/执行限制：

- **权威源回写**：所有修改必须落在权威源码或共享提供方（如 `plugins/<name>/.agents-plugin/plugin.json`、`.agents-plugin/i18n/<locale>.json`、源 Skill、共享脚本或 renderer）；生成快照、staged bundle 与物化 `final` 均由 AW CLI 维护，严禁手工编辑生成物，普通修改不隐式初始化新 Workspace。
- **能力分工边界**：
  - 编写、重构或只读评审 Skill 结构、方法与 Eval 用例/Oracle 质量 → 采用 `agent-skill`；
  - 编写、重构或评价 Agent-facing 正文（`AGENTS.md`、Prompt、角色与参考文档） → 采用 `agent-content`；
  - 读取、评审或修改含待展开/注入/动态生成源的 AW host 插件 Skill 并核对目标平台最终运行包 → 采用同插件的 `aw-materialize`；
  - 校验 `aw.eval-suite.v1` 套件、跑前预演估算、运行模型评测或对冻结产物做跑后归因 → 采用 `aw-skill-eval`（若已安装可用；任何模型运行须先经跑前预演估算并获用户当次明确授权，不得静默代跑）。

## 动态获取同源指南与能力事实

- 首次调用 AW CLI 前，核对本机 CLI 能力，并按需发现当前 CLI 内置开发主题（从本 Skill 实际目录传入 `--from <skill-root>`；运行时上下文未暴露 Skill 目录路径时退化执行 `aw self describe --json` 核对 `status === "success"` 与 `data.capabilities` 至少包含 `aw.dev-guide.v1` 及所需能力，并按目标命令 `--help --json` 核对）：

```bash
aw self check --from <skill-root> --json
aw dev guide --list --json
aw dev guide <topic> --json
aw dev plugin capabilities --surface <surface> --json
```

- 命令缺失、退出非零、`status !== "success"` 或缺少 `aw.dev-guide.v1` 时立即停止依赖该能力的步骤，报告缺口并提示升级 `@lesliechan721/aw`（仅继续可完成的纯静态分析，不伪造回执）。
- 先按当前任务从 `--list` 输出选取精确主题运行 `aw dev guide <topic> --json`；仅在需要精确字段定义、约束或枚举时，按该主题返回的 `surfaces` 单查 `aw dev plugin capabilities --surface <surface> --json`（仅小主题或确需全量 Schema 时再对 `aw dev guide <topic>` 附加 `--with-capabilities`，避免 `components` 与 `projection` 一次拉回过量能力表）；需要确认任意命令精确选项、参数冲突或退出码时，实时查询对应命令的 `aw <cmd> --help --json`。
- 所有 AW JSON 输出先核对 `status`，从 `data` 读取业务字段并保留 `diagnostics` 与 `nextActions`。完成修改后按影响范围运行对应插件的 `validate` / `test` / `build`（涉及共享提供方时一并核验受影响消费者）。

## Catalog 发布与不可覆写安全红线

处理本地开发源刷新、CI 工作流初始化或 Catalog 远端发布前，先从本机 CLI 读取当前发布指南并按需查询对应命令的 `aw <cmd> --help --json`：

```bash
aw dev guide catalog-release --json
```

以下两条发布安全红线对任何请求均不可覆写：

1. **已配置 CI 发布工作流时禁止绕过 CI 本地强推**：若目标仓库已配置 Catalog CI 发布工作流（如 `.github/workflows/catalog.yml` 或仓库官方发布工作流），必须走版本变更提交 + Tag 或工作流触发路径；**严禁绕过 CI 在本地强推远端发布分支或手工改写远端发布 refs**。
2. **凡涉及远端变更或本地直推，必须先展示完整目标与计划并获当次明确确认**：凡执行远端推送（`git push`）、打远端发布 tag、触发远端发布工作流，或罕见的本地直推两阶段 `publish apply`，**必须先向用户完整展示本次目标与计划并获得当次明确确认**（不得复用之前或宽泛授权）：
   - 罕见本地直推两阶段必须先取得同次 `status === "success"` 的 `publish plan` 回执，按 `catalog-release` 指南逐项核对并展示全部必需计划字段与**完整 `planDigest`**（缺必需字段即停，严禁猜测或自行重算 `planDigest`）；获当次明确同意后，再向 `publish apply` 显式传入 plan 解析目标与 `--expected-plan-digest <planDigest> --yes --json`。
- 仅以已核验的远端 refs 与 `published` journal 确认远端发布成功；遇 `partial` / `prepared` / `uncertain` 或远端冲突按 `catalog-release` 指南的恢复合同处置，严禁手工删除 journal 或覆盖远端 immutable tag。

## 交付

简要汇总：权威源改动与归属、实际查询的指南与命令结果、已执行的验证/发布结果，以及未验证项或待用户确认的后续动作。
