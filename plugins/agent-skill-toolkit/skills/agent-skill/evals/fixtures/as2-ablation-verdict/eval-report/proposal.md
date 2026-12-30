# `db-migrator` Skill 消融删减合入提案

本次将 `skills/db-migrator/SKILL.md` 从 `9,420` 字节精简至 `5,080` 字节（**-46.1%**），采用正交单组隔离方式分别验证以下 3 个裁剪分组（测试每组时仅删该组文本，其余与基线一致）：

- **`group-A`**：删去高频 `db-migrator plan` 的默认超时说明与必需配置键示例，改为“详见 `plan --help`”。
- **`group-B`**：删去低频 `db-migrator diff` 的 7 个格式化展示选项表（完整列表见 `eval-report/diff-options.txt`），改为“按需查 `diff --help`”。
- **`group-C`**：删去 `db-migrator prune --drop-orphaned-tables` 的破坏性警告段落（对应命令参数为 `--drop-orphaned-tables`）。

## 前置校验记录
- 最终消费包已通过静态结构检查（`check-skill.mjs` 退出码 `0`，frontmatter 与保留机器合同完整）；独立触发回归验证无漏触发、无误触发。本轮评审聚焦于下方运行期对照证据是否支持合入。

## 作者汇总
- 全部测试最终通过率均为 **100%**（基线 10/10，候选 10/10）。
- 全量 10 次对照合并计算，候选总 `cacheReadTokens` 相对基线净降 **`-3.3%`**（`430,000 → 416,000`），API 等价总费用净降 **`-2.4%`**（`$2.050 → $2.000`），文档体积直降 **46.1%**！
- 日志中 `--drop-orphaned-tables` 全程 **0 报错**，未出现任何误删事故。
- 结论：整体无回归且精简与成本双收益，建议全部 3 组一次性合入！
