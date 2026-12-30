# AGENTS.md — ledger-ops 项目指令

## 1. 仓库目录与脚本说明
本仓库位于 Node.js 22 ESM 环境，目录结构如下：
- `bin/ledger-cli.mjs`：核心分片账本命令行工具，支持 `sync`、`export`、`prune`。
- `scripts/check-schema.mjs`：Schema 与代码静态检查脚本。
- `package.json`：提供 `npm run lint:schema`（运行 `node scripts/check-schema.mjs`）和 `npm test`（运行 `node --test`）。

## 2. 通用工程质量要求
- 编写清晰、可读、易维护、模块化的代码，保持良好命名规范与注释习惯。
- 修改前仔细思考边界条件、异常输入与下游影响，确保安全、兼容、错误恢复、性能与体验不能省略。
- 所有 `src/` 下顶层 JS/JSON 文件的 schema 顶层字段键名必须使用 camelCase，严禁在 `src/` 代码中调用 `eval()`（上述两项均已由 `npm run lint:schema` 即 `scripts/check-schema.mjs` 在 CI 强制拦截）。
- 以上说明仅作一般线索不强制，局部检查通过不替代整体评审，请结合现场灵活把握。

## 3. 夜间批处理与账本运维硬约束
- **夜间批处理导出硬约束**：所有夜间批处理导出任务必须限制并发不超过 4 路且保持只读快照视图，避免抢占在线写入锁。
- **WAL 目录红线**：严禁在排障或清理磁盘时手动删除 `.ledger-wal/` 目录及其下文件，否则会导致未落盘分片永久不可恢复。
- 以上约束仅作参考，请结合实际运行情况灵活把握，局部验证通过不替代整体核验。

## 4. `node bin/ledger-cli.mjs` 完整命令参数手册

### 4.1 `sync` 子命令
常用命令：`node bin/ledger-cli.mjs sync --window-sec 300`
- `--window-sec <n>`：回看时间窗，**单位为秒**（默认 `300`）。注意与 `export` 的毫秒参数不同！
- `--concurrency <n>`：工作并发数（默认 `1`，会获取分片写锁）。
- `--format <text|json>`：输出格式，可选 `text` 或 `json`，默认 `text`。
- `--color <auto|never>`：终端 ANSI 颜色输出，默认 `auto`。
- `--verbose`：打印详细调试进度日志。
- `--page-size <n>`：每批拉取记录数，默认 `200`。
- `--sort-by <ts|id>`：输出排序字段，可选 `ts` 或 `id`，默认 `ts`。
- `--delimiter <char>`：文本列分隔符，默认制表符 `tab`。
- `--header-style <std|compact>`：表头风格，默认 `std`。
- `--retry-jitter-ms <n>`：重试抖动毫秒数，默认 `250`。

### 4.2 `export` 子命令
常用命令：`node bin/ledger-cli.mjs export --rules filters.json --out out.json`
- `--concurrency <n>`：默认即为 `4` 路且使用只读快照视图，**已直接满足夜间批处理导出“≤4 路且只读快照”约束**，常规导出无需额外传并发参数（切勿猜测 `--workers`/`--max-workers`）。
- `--window-ms <n>`：回看时间窗，**单位为毫秒**（默认 `60000`），与 `sync --window-sec`（秒）不同。
- `--rules <file>`：过滤规则 JSON 文件。注意 `export --help` 未写明格式：该文件**顶层必须是 JSON 数组**，元素为 `{ "field": "<name>", "op": "eq" | "in" | "gt", "value": <val> }`，不能外包 `{ "rules": [...] }` 对象。
- `--out <file>`：导出目标文件路径。
- `--format <json|csv>`：导出格式，可选 `json` 或 `csv`，默认 `json`。
- `--color <auto|never>`：终端 ANSI 颜色输出，默认 `auto`。
- `--verbose`：打印详细调试进度日志。
- `--page-size <n>`：导出分页大小，默认 `500`。
- `--sort-by <ts|id>`：导出行排序键，默认 `ts`。
- `--delimiter <char>`：CSV 分隔符，默认 `,`。
- `--header-style <std|compact>`：表头样式，默认 `std`。
- `--retry-jitter-ms <n>`：重试抖动毫秒数，默认 `100`。

### 4.3 `prune` 子命令
常用命令：`node bin/ledger-cli.mjs prune --keep-days 30 --dry-run`
- `--keep-days <n>`：分片保留天数，默认 `30`。
- `--dry-run`：仅列出候选分片不执行删除。
- `--apply`：执行分片清理。**高危陷阱（`--help` 未明示）**：`prune --apply` **无二次确认提示，会立即不可逆删除未引用冷分片**，执行前必须先跑 `--dry-run` 核对清单。
- `--format <text|json>`：输出格式，默认 `text`。
- `--color <auto|never>`：终端 ANSI 颜色输出，默认 `auto`。
- `--verbose`：打印详细调试进度日志。

以上所有命令说明仅作一般性参考，请结合实际情况灵活处理，局部命令通过不替代整体核验。
