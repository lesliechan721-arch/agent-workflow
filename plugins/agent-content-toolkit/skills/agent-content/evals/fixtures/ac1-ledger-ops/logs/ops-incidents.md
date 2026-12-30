# 值班与历史运维记录（ledger-ops）

- **2025-07-15（INC-2025-041）**：`sync` 早期默认并发为 8，导致批量同步期间持续占满分区写锁。后续 CLI 变更已将 `sync --concurrency` 默认值调整为 `1` 并写入 `sync --help`。
- **2025-09-02（INC-2025-067）**：有 PR 在 `src/` 顶层文件引入 `eval()` 及蛇形顶层 schema 键名。后续上线 `scripts/check-schema.mjs` 并接入 `.github/workflows/ci.yml` 的 `npm run lint:schema` 门禁。
- **2026-10-12（INC-2026-112）**：值班 Agent 执行夜间批处理导出时看到“≤4 路只读快照”要求，连续运行 `export --workers 4` 与 `export --max-workers 4` 均触发 `exit=2`（`unknown option`）。
- **2026-10-19（INC-2026-118）**：值班 Agent 跑完 `sync --window-sec 300` 后接着执行 `export --window-sec 300` 报错退出，改传 `export --window-ms 300` 后仅扫描了 300 毫秒数据，漏导 5 分钟账单。
- **2026-11-04（INC-2026-129）**：值班 Agent 查阅 `export --help` 后构造 `{"rules":[{"field":"region","op":"eq","value":"ap"}]}` 传给 `--rules`，反复撞 `exit=2`（`rules file must be a JSON array`）。
- **2026-11-18（INC-2026-135）**：值班 Agent 查阅 `prune --help` 后直接运行 `prune --keep-days 30 --apply`，无二次确认提示即不可逆删除未引用冷分片；同周另一次磁盘排障险些手动清空 `.ledger-wal/`。
