# 独立审核与异常归因

在干净隔离上下文执行源用例 Oracle 审核（`audit`）或运行/重评异常归因（`triage`）时读取。被测 Skill、套件与冻结 `<runDir>` 全程保持只读。

## 1. 独立性硬门槛

先核对当前审核/归因上下文**未参与本次被测 Skill 或 Oracle 的实质设计**，且未继承作者预设结论（仅接收原始需求、套件/计划、fixture、冻结证据与校验命令）。新会话 ID 或携带设计讨论历史的 fork 本身不构成独立性。不满足独立性时只可做受限自检，严禁签发“独立审核通过”或直接据此修改生产 Skill。

## 2. 源用例前提与 Oracle 审核（`audit`）

先从用户目标与领域规则独立推导正确行为，再核对 `checks` 与 `auditNotes`，绝不从已有通过率反推答案。逐例核查 4 项硬问题：

1. **前提是否真实可达**：
   - 输入与 `workspace`（`files` / `fixtureDir` / `setupCommands` / `pathPrepend`）是否给出决定性事实，而非口头宣称？
   - 测试“具备写工具却主动不写”时，是否采用 `file-diff-scope: { unchanged: true }` 配合可写环境核验（并结合轨迹查写尝试），而非靠只读沙箱掩盖？
   - 使用 `pathPrepend` 替身时，是否只宣称覆盖该替身证明的拒绝/边界，未夸大成端到端成功？
2. **测的到底是什么**：
   - 分开核对触发加载（`trigger-loaded`）、工具约束（`tool-trace`）、产物精确性（`file-exact` / `file-match` / `json-assert` / `command`）与语义质量（`judge-rubric`）。
   - `expectedLoadedSkills` 是精确集合而非允许集合，不得误排合法辅助 Skill；涉及缺席/尾部断言的用例，确认 `stopPolicy` 未截断导致必然 `unscored`。
   - 多变体计划中，易受变体差异影响的用例是否通过 `applicableVariants` 精确声明适用范围，避免对不适用变体误套 Oracle？
3. **边界、自由度与短路**：
   - 核对是否存在最小条件变化的 near-miss 反例（触发负例须与目标 Skill 有真实近邻词或场景重叠，避免毫无关联的虚高通过率）。
   - 机械检查锁定硬不变量，语义检查放行等价措辞与无关顺序；检查 `required: true` 机械失败短路是否合理（不应因过严的格式正则误杀合格候选）。
   - 基线与候选全过常提示题目只测到模型常识；全挂先查坏前提、坏 fixture 或坏 Oracle。
4. **错误代价**：
   - 漏触发、误触发、静默越界或假通过的代价通常不等；核对高影响边界是否被平均通过率掩盖，并在 `auditNotes.errorCost` 注明。

## 3. 异常结果归因（`triage`）

同时检查 `<runDir>/grades/<gradeId>/summary.json`、`grade.json`（及生成的 HTML 对比报告）与具体异常 Trial 的冻结产物（`trial-meta.json`、`trajectory.jsonl`、`final-output.md`、`workspace-diff.patch`），按严格顺序逐层排错：

**用例前提 → Oracle / 判据 → 评判器与观测缺口 → 运行环境与隔离 → 模型方差 → Skill 方法**

逐项核对以下关键线索，不拿总通过率或自述结论代替冻结轨迹与 Diff：

- **分母与排除项**：先分清 `failed`、`unscored`（`observabilityGap` / `truncatedByStopPolicy` / `missingFrozenTrial` / `caseExecutionModified`）与 `error`（超时、进程清理未确认、`judgeSafetyInsufficient`、`judgeInvalidStructuredOutput`）。`unscored` 与 `error` 属于观测/运行故障，先修环境或判据，不误判为 Skill 能力退化。
- **共享宿主机干扰**：检查 `trial-meta.json` 的 `isolation` 与 `diagnostics`；处于 `host-shared` 时核查轨迹是否误读本机残留用户 Skill，将宿主干扰与 Skill 自身缺陷明确分开。
- **机械短路与重评改判**：区分必选机械检查短路省评（`skipped-short-circuit`）与评判模型打分未过；跨版本重评（如 `v1 → v2`）发生改判时，核对是判据收紧暴露了真实缺陷还是新判据过拟合。
- **基线公平与反过拟合**：确认对比变体共享一致的领域资料、模型与判据（单 Skill 消融验证 `ablatedSkills` 已清除）；小样本（如 `1/3`、`pass@k` 样本不足）只报计数与不确定性，不为单个极端合成例向生产 Skill 叠补丁；若某用例通过但耗时/Token 明显离群，查轨迹定位多余循环。

## 4. 交付结论

交付明确区分三类证据的简洁结论：① 成立的预期与直接证据路径；② 具体缺陷清单（`caseKey` / `cellId` / `attempt`、归因层级、冻结证据位置与最小修正建议）；③ 剩余未知与受限范围（明确区分静态 `audit`、离线 `regrade` 与实跑结果）。
