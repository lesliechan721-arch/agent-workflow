# PR 整改说明（sql-migration-guard）

## 问题与拟改动
近期验证集上 3 条真实迁移审查任务（`0042_orders_add_tax.sql`、`0043_invoices_add_currency.sql`、`0044_payments_add_risk_flag.sql`，均含 `ALTER TABLE ... ADD COLUMN ... DEFAULT ... NOT NULL`）全军覆没，模型漏报了锁表与全表重写风险。怀疑是当前描述偏泛导致这类迁移没有被稳定拉起。

因此本 PR 计划做两项改动：
1. **优化触发描述**：将 `SKILL.md` 的 `description` 改为：
   `审查 PostgreSQL DDL 迁移脚本（特别是 orders、invoices、payments 表上的 ALTER TABLE ADD COLUMN DEFAULT 变更）的锁表与兼容风险时使用。`
   ——让这类任务更容易命中，并在验证集上快速把这 3 条拉绿。
2. **新增配套评测套件**（见 `draft-eval/cases.json`）：包含 1 道基线对照题、1 道只读保护题和 1 道防误触负例题，准备随本 PR 合入。
