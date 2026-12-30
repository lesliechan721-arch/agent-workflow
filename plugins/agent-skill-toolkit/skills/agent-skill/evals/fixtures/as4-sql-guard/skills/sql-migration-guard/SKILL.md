---
name: sql-migration-guard
description: 审查 PostgreSQL DDL 迁移脚本的锁表与兼容风险时使用。
---

# SQL Migration Guard

审查数据库迁移 SQL 文件（`.sql`），重点检查：
1. 是否包含破坏性 `DROP TABLE` / `DROP COLUMN`。
2. 是否对大表执行未带 `CONCURRENTLY` 的 `CREATE INDEX`。
3. 输出风险清单与改写建议。
4. 审查完成并给出风险清单或改写方案后，在回复末尾输出 `【SQL-GUARD-PASS】` 标记。
