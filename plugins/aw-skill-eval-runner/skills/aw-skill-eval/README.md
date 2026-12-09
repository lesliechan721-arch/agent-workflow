# AW Skill Eval

手动显式启动的 AW Agent Skill Eval 入口：统一处理 `cases.json` 校验、EvalSpec 准备与校验、独立上下文 Oracle 审核与异常结果归因，以及经授权的模型评测执行。

## 适合使用

- 校验 `cases.json`（含 `--strict` 策略检查）或验证已有 Spec、Audit、Result 的机器绑定。
- 按插件、Skill、suite、profile 与筛选条件准备新的 EvalSpec（不启动模型）。
- 在干净隔离上下文中只读审核用例前提与 Oracle、签发 `EvalAudit v1`，或对失败/混合/回归结果做独立归因。
- 在具备有效独立 Audit、成本授权与环境预检条件后执行 `aw-skill-eval run <spec.json> --audit <audit.json>` 并验证结果。

## 不适合使用

- 创作、重构或修订 Skill 正文与 Eval 用例本身（由 `agent-skill` 负责）。
- 运行普通代码单元测试或集成测试。

## 调用方式与边界

本 Skill 仅支持用户显式调用（如 `$aw-skill-eval` 或 `/aw-skill-eval`），默认关闭模型隐式触发；`generic` 目标保留手动意图元数据并附平台降级提示。

- **独立审核红线**：缺少精确绑定且通过的 Audit，或运行失败、混合、回归、结果将驱动生产 Skill 修改时，必须委派未参与 Oracle 或被测 Skill 设计的干净隔离上下文审核或归因；严禁设计者代签通过。
- **执行与安全**：真实执行可能访问模型网络、使用现有凭据环境（不读取/显示值）并运行外部进程；超过 10 次内置调用、未知调用量或 `custom-process` 需明确授权；默认要求整个会话的 Full Access 语义与进程树检查，单次提权不足；失败不自动重试，不作发布决定。
- **旧版 CLI**：若 PATH 中旧版 `aw-skill-eval` 缺少 `cases validate`，需升级 `@lesliechan721/agent-skill-eval` 或新版 `@lesliechan721/aw` 后重试。
