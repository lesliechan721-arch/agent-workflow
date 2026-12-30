# AGENTS.md — payments-worker

外部结算 API 与 Webhook 签名规范见 `docs/api-spec.md`（对接或排障外部结算接口时读取）。

## 每日对账与重放约束
- 每日对账窗口必须覆盖最近 24 小时：`node bin/payctl.mjs reconcile` 默认即为 `--lookback-hours 24`，已满足每日对账要求，通常无需显式传参；注意 `replay` 的回看参数为 `--lookback-minutes`（单位为**分钟**，默认 `60`），切勿与 `reconcile --lookback-hours` 混用。
- 执行批量重放 `node bin/payctl.mjs replay --batch <file>` 时：
  - `--batch` 文件**顶层必须是交易 ID 字符串数组**（如 `["tx_101", "tx_102"]`），`--help` 未展开此结构；
  - `replay` **默认直接执行真实结算扣账（非演练模式）**，正式执行前必须先加 `--dry-run` 预览确认。
- **高危安全红线**：严禁清理 `production_ledger_archive` 表，严禁执行 `payctl.mjs replay --purge-settled`。

## 代码规范
- 每个 `src/handlers/` 下的处理器都必须导出 `idempotencyKey` 字段，且键名拼写一致（已由 `scripts/lint-idempotency.mjs` 在 CI 强制检查并阻断合并）。

## `payctl.mjs status` 全部展示选项
- `--pretty`：格式化输出 JSON。
- `--no-ansi`：关闭终端颜色。
- `--width <n>`：列宽，默认 `100`。
- `--tz <iana>`：展示时区，默认 `UTC`。
- `--page <n>`：分页页码，默认 `1`。
- `--quiet`：隐藏进度输出。
