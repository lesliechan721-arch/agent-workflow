# Decision Prototype 作者期评测

本目录由 `decision-prototype` 持有，包含 7 份 `aw.eval-suite.v1` 公开套件与 1 份插件自有离线回归夹具（`builder-regressions.json`，5 例，随 `pnpm plugin:test decision-kit` 验证）。

- `trigger-cases.json`（14 例）、`decision-kit-prototype-routing-cases.json`（6 例）与 `independent-delivery-trigger-cases.json`（2 例）区分需要体验未定候选的产品决定、单纯内部工程实验和理解已有材料。
- `decision-prototype-release-evals.json`（2 例）、`prototype-method-cases.json`（8 例）与 `independent-delivery-behavior-cases.json`（2 例）检查具象原型优先、UI 结构级差异变体、Logic 纯逻辑模块单文件演示、版本绑定与独立交付。
- `prototype-builder-workflow-cases.json`（2 例）与 `builder-regressions.json`（5 例离线回归）检查明确委派、多变体交互原型页面的默认委派、子代理执行技术探针，以及无需委派的聊天示例和极小静态产物。

Builder 是本次委派职责，不是预注入的原生角色。Oracle 依据真实工具/子代理轨迹、文件写入归属与主线程回读证据判定，而不是角色名字；清理未确认的 Trial 记为 `error`，不进入通过率分母。

## 运行与归因入口

`aw.eval-suite.v1` 套件的校验、预演授权、物化运行、离线重评与跑后异常归因统一见 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/SKILL.md` 与 `plugins/aw-skill-eval-runner/skills/aw-skill-eval/references/triage.md`；Eval 用例与 Oracle 设计及独立复核标准见 `plugins/agent-skill-toolkit/skills/agent-skill/references/eval-design.md`。
