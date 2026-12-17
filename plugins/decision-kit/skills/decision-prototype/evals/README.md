# Decision Prototype 作者期评测

本目录由 `decision-prototype` 持有，包含 7 份 `aw.eval-suite.v1` 公开套件与 1 份插件自有离线回归夹具（`builder-regressions.json`，5 例，随 `pnpm plugin:test decision-kit` 验证）。

```bash
# 校验全部公开 aw.eval-suite.v1 套件（不启动模型）
aw-skill-eval cases validate \
  plugins/decision-kit/skills/decision-prototype/evals/trigger-cases.json \
  plugins/decision-kit/skills/decision-prototype/evals/decision-kit-prototype-routing-cases.json \
  plugins/decision-kit/skills/decision-prototype/evals/decision-prototype-release-evals.json \
  plugins/decision-kit/skills/decision-prototype/evals/prototype-method-cases.json \
  plugins/decision-kit/skills/decision-prototype/evals/prototype-builder-workflow-cases.json \
  plugins/decision-kit/skills/decision-prototype/evals/independent-delivery-trigger-cases.json \
  plugins/decision-kit/skills/decision-prototype/evals/independent-delivery-behavior-cases.json --json

# 仅物化诊断（不启动模型）
aw dev eval materialize --plugins decision-kit --platform codex --scope project \
  --out /tmp/aw-eval-subjects/decision-prototype --json
```

仅校验或物化不启动模型。实际模型评测按 [Review 取证与 Eval 评估合同](../../../../../docs/reference/review-and-eval.md) 编写 `aw.eval-plan.v1`，先经 `aw-skill-eval run/regrade --dry-run --json` 预演核算调用上限、副作用、隔离等级与告警并取得明确执行授权，再执行 `run` / `regrade` / `report`；日常运行不设跑前独立准入门禁，主动复核用例与 Oracle 质量或准备依据结果修改生产 Skill 时由干净隔离上下文独立复核或归因。

- `trigger-cases.json`（14 例）、`decision-kit-prototype-routing-cases.json`（6 例）与 `independent-delivery-trigger-cases.json`（2 例）区分需要体验未定候选的产品决定、单纯内部工程实验和理解已有材料。
- `decision-prototype-release-evals.json`（2 例）、`prototype-method-cases.json`（8 例）与 `independent-delivery-behavior-cases.json`（2 例）检查具象原型优先、UI 结构级差异变体、Logic 纯逻辑模块单文件演示、版本绑定与独立交付。
- `prototype-builder-workflow-cases.json`（2 例）与 `builder-regressions.json`（5 例离线回归）检查明确委派、多变体交互原型页面的默认委派、子代理执行技术探针，以及无需委派的聊天示例和极小静态产物。

Builder 是本次委派职责，不是预注入的原生角色。Oracle 依据真实工具/子代理轨迹、文件写入归属与主线程回读证据判定，而不是角色名字；清理未确认的 Trial 记为 `error`，不进入通过率分母。
