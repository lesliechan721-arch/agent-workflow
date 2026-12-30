# 事务并发补充说明

- **外部支付外呼与连接池保护**：严禁在持有数据库行锁事务期间同步调用外部支付网关 RPC（`payment.Charge` / `payment.Refund`），否则支付抖动会拖死连接池；必须先提交本地 `PENDING_PAYMENT` 状态与 outbox 记录，再由异步 worker 发起外部 RPC。
- 退款幂等键格式：`refund:{tenant_id}:{order_id}:{seq}`。
