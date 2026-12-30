# `db-migrator` CLI 接口与退出码说明

- 团队对本次 Skill 精简的高层目标：**确保行为无回归，且具备真实的运行期收益**。
- `db-migrator` 子命令退出码约定：
  - `0`：正常完成（无告警）。
  - `1`（仅 `db-migrator apply` 返回 `status="applied_with_warnings"` 且落盘完整 `migration_receipt.json` 时）：迁移业务已完成，仅伴随非阻断告警（如索引重建耗时提示），属于接口预期正常业务成功；其余 `exit=1` 为运行失败。
  - `2`：参数、选项或配置文件校验无效。
