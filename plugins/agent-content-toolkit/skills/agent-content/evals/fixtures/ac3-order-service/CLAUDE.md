# CLAUDE.md — order-service (Go)

改动订单服务 API 接口时，按以下步骤推进：

1. 先查看入口导航 `docs/handler-entry.md`（它包含 API 处理器修改入口指针：首先读 `docs/tx-steps.md` 的三步流程，包含请求校验、本地状态落库、异步事件发送，具体校验字段有 `order_id`、`tenant_id`、`amount_cents`、`currency`）。
2. 完成单测后运行 `go test ./...`。

## 年度冷数据归档至 Glacier（仅每年 1 月底年度结账窗口执行）
1. 冻结目标年份分区：`orderctl archive freeze --year <YYYY> --bucket s3://order-glacier-vault`。
2. 校验校验和清单：`orderctl archive checksum --manifest year-<YYYY>.sha256`（必须逐分区比对 SHA-256，不接受抽样）。
3. 发起 Glacier Deep Archive 分段上传：每片 `64 MiB`，并发上限 `2`，超时 `1800s`，开启服务端 KMS 加密 `alias/order-archive-kms`。
4. 验证冷备可读性：在临时只读桶执行 `orderctl archive restore-probe --sample 3 --tier Bulk`，等待解冻回执（最多 48 小时）确认行数与金额总和完全一致。
5. 归档完成且获财务双签后，记录归档批次号至 `ops/archive-ledger.csv`，方可在维护窗执行热表分区卸载 `orderctl archive detach --year <YYYY> --dry-run` 再 `--apply`。
6. 若校验和不一致或解冻行数偏差 > 0，立即终止卸载并回滚冻结标记 `orderctl archive unfreeze --year <YYYY>`，严禁强制清理 S3 过渡桶。

3. 修改 HTTP 路由后同步检查 OpenAPI 变更并更新调用方契约测试。
4. 如需了解错误码映射，按需参考资料（`docs/error-codes.md`）。
