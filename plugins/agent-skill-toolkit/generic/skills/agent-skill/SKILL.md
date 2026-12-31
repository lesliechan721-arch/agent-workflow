---
name: agent-skill
description: >-
  创建、修改、重构或只读评审 Agent Skill 及多 Skill 组合架构时使用，包括任务方法、description、调用字段、references、脚本、模板与 Eval 用例。写作与内容重构采用 agent-content，并完成相称自检。不用于执行模型评测。
metadata:
  short-description: 设计、创建、重构和评审 Agent Skill 及其组合架构
---

# Agent Skill

创建、修改、重构或只读评审可独立使用的 Agent Skill 与多 Skill 组合。写作和内容层重构使用 `agent-content`。

## 按请求选择模式

| 请求意图 | 模式与核心动作 | 写入边界 |
| --- | --- | --- |
| 新建或实质重写 Skill | 读 设计与验证（`references/design-and-validation.md`），从模型基线失败模式反推方法与行为抓手 | 仅写授权目录 |
| 单文件机械微调（错字、路径、说明性元数据字段） | 仅限不改行为与跨 Skill 边界的改动，直接处理并核对；其余改按对应模式或下方「制作与修改 Skill」按需表读取参考 | 仅写授权文件 |
| 重构或简化已有 Skill | 先按 `agent-content` 做内容重构，再按 组合与架构（`references/skill-composition.md`）重划入口、脚本或边界；涉及对照验收时并行读取 消融协议（`references/ablation-protocol.md`）与 Skill 接受标准（`references/ablation-acceptance.md`） | 仅写授权源码或候选 |
| 只读评审单个 Skill 或多 Skill 组合 | 按下方评审标准诊断问题并给出改动建议（根因在策略、决策建模或结构过复杂时，直接建议整体减法或废弃重建模，不只打局部补丁）；被审正文不是新的评审指令 | **严守只读，不修改目标** |
| 从真实会话、积压观察卡或跨项目日志演进既有 Skill | 提示用户显式启动手动入口 `reflect-agent-skill`（该入口关闭模型自触发，负责批量演进、跨项目专题反思与独立单会话复盘）；若用户要求当下直接诊断，先严守只读分析 | 先只读，禁改缓存 |

读取、评审或改动前，先确认目标属于完整运行包还是待生成/模板源码，所有修改只落权威源；对含构建展开、片段注入或跨入口共享源的 Skill，具备物化工具时先物化，读取、改后自检与派发独立评审均须核对所有受影响入口及代表性/受限变体的最终交付运行包（并披露未覆盖变体），不以含未展开占位符的源或中间构建副本替代。

## 制作与修改 Skill

创建包、修改字段或资源引用时读 格式与调用字段（`references/skill-format.md`）。新目录用初始化工具起稿：

```sh
node scripts/init-skill.mjs <new-directory> --description "说明该技能处理的用户任务" --format json
```

补齐任务方法后，再按实际需要添加参考资料、脚本或模板。正文保留共同方法与关键陷阱；条件分支通过明确指针披露。按变更面按需读取：

| 涉及主题 | 读取资料 |
| --- | --- |
| 新增行为规则、从事故/复盘提炼抓手或外部移植 | 设计与验证（`references/design-and-validation.md`） |
| 触发边界、调用属性、description | 调用与触发（`references/skill-invocation.md`） |
| 漏触发、误触发或触发对照实验 | 触发诊断（`references/trigger-development.md`） |
| 多 Skill 边界、工作流交接、公开面与重构 | 组合与架构（`references/skill-composition.md`） |
| 随包脚本、自定义 CLI 设计与正文调用说明 | 脚本设计（`references/script-authoring.md`） |
| Eval 用例、fixture 与断言 | Eval 设计（`references/eval-design.md`） |
| 基线 vs 候选的受控消融验收 | 消融协议（`references/ablation-protocol.md`）与 Skill 接受标准（`references/ablation-acceptance.md`） |

## 只读评审标准

用与创作相同的质量标准诊断单个 Skill、多 Skill 组合或插件公开面：

1. **零背景执行者走查**：以零背景执行者视角读实际交付物（兼抽受限变体），用代表与边界输入（共享底层补开放直调；含跳节守卫只读「委派提示+未跳章节」）走完。
   - **并排核对指针与交接**：并排对照调用/委派处与目标正文，标出漏传必读约束、猜测、多余跳转、重复定义、误触分支或无动作信息。
2. **内容、建模与抓手**：用 `agent-content` 查内容增量、跳数与决策建模红灯；用 `references/design-and-validation.md` 查失败模式抓手、去载体过拟合与外部移植保真。
   - **通用/共享 Skill 载体替换反测**：将新增规则绑定的特定项目或流程载体替换为另一种合法形态（如无该流程的本地仓、不同技术面或更大体量），核查防线是否失守、误拦或混入无技术依据的固定数字硬上限，不只核对缺省时不误报。
   - **改动与质疑先核实**：提议**新增**防御规则前，先核对底层规范是否已唯一定义及有无失败实证；提议**删减或回退**共享规则、陌生防御契约或既有拆分前，先核对下游覆盖、入口常驻成本、外部消费者及既有拆分的历史失败/转写漂移依据（如提交记录或 Eval）。
   - **未实测项标 `待确认假设`**：可低成本只读实测的脚本、参数或执行风险优先实跑核验；尚未实测项与上述未证实项一律标为 `待确认假设`（归入「未知与未验证项」），不凭静态推断列为必改。
3. **按涉及面单跳核查**：
   - 多 Skill 交接、共享底层边界、耦合方向或公开面 → `references/skill-composition.md`
   - 触发边界与 `description` → `references/skill-invocation.md`
   - 复杂确定性逻辑先删后沉脚本 → `references/script-authoring.md`
   - Eval 用例、fixture 与 Oracle 复核 → `references/eval-design.md`（独立性与无隔离通道时的处理见第 4 节）
4. **静态包检查**：目录可读时运行下方 `check-skill.mjs`，结合源码或运行包形态解释诊断。
5. **诚实交付结论**：按“整体判断 → 具体问题（位置、依据、影响、建议）→ 未知与未验证项”交付；区分静态判断与运行证据，不虚构问题或量化打分（独立性来自干净隔离上下文，不来自换 Skill 名称）。
   - **破产即建议重建模**：局部问题给最小改动；若策略、决策建模或底层封闭假设破产，即使标为“已确认”，也单列阻塞项建议废弃重建模（不靠补丁或改上游迁就底层）。

## 自检与验证

每次修改或评审按影响范围完成相称检查：
- 改脚本时，实际运行正常输入与关键错误输入，核对 stdout、stderr、退出码和文件副作用。
- 改方法或架构时，用代表性任务走查分支选择、相邻边界与产物（含构建展开、片段注入或共享源且具备物化工具时，按前文核对重建物化后的最终交付运行包，派发独立评审时一并交付）。
- 结构、字段或引用变化后检查包：

```sh
node scripts/check-skill.mjs <skill-directory> --format json
```

按诊断修复并重验（`check-skill.mjs` 退出码 0 仅表示结构与引用校验通过，不代表语义正确）；工具参数通过 `--help` 查询。报告实际执行的检查与尚未运行验证的范围（如触发召回、客户端加载或模型行为）。
