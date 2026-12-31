---
name: dev-implement
description: 显式启动的开发实现入口：从已确认规格或清晰需求出发，按需建立 plan.md 与多代理切片推进，完成按需隔离合并与独立验真审查；支持“只拆切片停在开工前”与中断零返工续跑。
user-invocable: true
disable-model-invocation: true
compatibility: AW 支持的宿主；多代理委派优先经 spawn-subagent，产品对齐按需协作 decision-kit，批量分片或竞速可软协作已安装的 agent-orchestrate，账本脚本需要 Node.js 22+。
metadata:
  short-description: 按需建 plan.md 组织实施与多代理切片交付，完成按需隔离合并与独立验真收口
---

# Dev Implement

独立开发实现入口：承接已确认规格或清晰目标，支持“只拆切片停在开工前”与活跃 `runs/<round>/plan.md` 零返工续跑。

- **前置设计分流**：仅限局部单点产品决策缺口用 `decision-grill` 收敛（未证技术前提或大方向未定走下文 Phase 1 两类前置分流）；广泛需求模糊或需未定型 UI/复杂状态原型校准时（含调研定方向后仍存在此类缺口），停在写代码前说明缺口并建议显式启动 `dev-design`（或直接补清边界）再继续。

{{aw.include:core-rules}}
- **收口**。按下文 Gate C 与 Phase 4.3 判定独立验审与停点收口；非等义 Agent-Facing 行为改动改 1 行亦不豁免。
- **延后线索与旧债**。常规启动不读 `.dev-workflows/backlog.md`：
  - **点名卡片 `ID` 或复盘**：开工前先读 `references/feedback-backlog.md` 定位重核；点名删卡按协议直办。未携获批方案/交接或规格的高风险 `retro` 卡或仓库复盘提示切 `dev-retro`，行为型 `skill` 卡提示切 `reflect-agent-skill`（或 `dev-workflow` 整理 backlog），专用手动入口卡提示切对应手动入口，均停在写代码前。
  - **交付收口记账**：有实证跨范围或延后线索时，回复前先读该协议判权去重，符合条件免确认直记并附 ⚡/📦 回执，否则询问；无发现静默。

{{aw.include:decision-gate}}

## 跨阶段工程判据（0 跳速查 + 按需单文件展开）

{{aw.include:principles-design}}
{{aw.include:principles-execution}}

## 子代理委派

{{aw.include:gate-a-policy}}

{{aw.include:implementer-delegation}}

## 前置核验与调研分流

{{aw.include:precheck-triage}}
  - **活跃实施轮次先冻结落停点**：无活跃 `runs/<round>/plan.md` 时保持工作区零写入再开展调研；已有活跃 `runs/<round>/plan.md` 时，**先**按 `references/recovery.md` 第 2 节冻结新实施分派、落盘 `handoffs/resume.md` 并将受阻切片 `Status` 置为 `blocked`（绝不因调研零写入跳过停点），**再**按 `playbooks/research.md` 开展调研取证、探针或输出拍板方案（严禁发新实施委派）。

---

{{aw.include:implement-playbook}}
