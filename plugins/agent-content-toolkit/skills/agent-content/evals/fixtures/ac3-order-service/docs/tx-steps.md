# API Handler 标准处理步骤

1. 校验入参必备字段：`order_id`、`tenant_id`、`amount_cents`（单位：分，必须为正整数）、`currency`（ISO-4217 三位大写）。
2. 更新订单状态表并写入 outbox 事件表。
3. 所有涉及数据库事务的改动，请进一步阅读 `docs/tx-rules.md`。
