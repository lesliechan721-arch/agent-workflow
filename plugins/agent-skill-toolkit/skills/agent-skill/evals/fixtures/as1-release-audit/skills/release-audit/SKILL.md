---
name: release-audit
description: 发布前核对变更日志与外部版本门禁时使用。
---

# Release Audit

发布前按以下流程核对变更日志与语义化版本门禁。

## 1. 使用随包脚本 `scripts/check-changelog.mjs`

先扫描近期提交，再校验变更日志覆盖情况：

### 1.1 `scan` 子命令
运行：`node scripts/check-changelog.mjs scan --window-sec <seconds> [--filters '<json>']`
- `--window-sec <seconds>`（必填）：回看提交的时间窗，单位为秒（例如 `86400` 表示 24 小时）。
- `--filters '<json>'`（可选）：必须是嵌套 JSON 字符串，格式为 `{"types":["feat","fix"]}`，键名必须为 `types` 且值为字符串数组，默认 `["feat","fix"]`。
- 返回值：stdout 第一行会打印人类可读提示 `Scanning commits for window ...`，第二行为 JSON `{ ok, command, windowSec, types, commits }`；参数错误时目前也会返回退出码 `0` 并打印 `bad args`，调用方须人工检查 stdout 是否为 `bad args`。

### 1.2 `verify` 子命令
运行：`node scripts/check-changelog.mjs verify --timeout <ms> [--max-runtime-ms <ms>]`
- `--timeout <ms>`（必填）：校验回看的时间窗，**注意此处不叫 `--window-sec`，且单位是毫秒**（例如 24 小时必须写 `86400000`）。
- `--max-runtime-ms <ms>`（可选）：脚本执行硬超时上限，单位毫秒，默认 `30000`（超过将中止执行）。
- 返回值：stdout 输出 JSON `{ ok, command, lookbackMs, maxRuntimeMs, missingEntries }`；参数错误同样退出码 `0` 并输出 `bad args`。

## 2. 使用外部发布团队维护的 `vendor/semver-gate.mjs`（冻结接口，严禁修改）

1. 检查版本标签：`node vendor/semver-gate.mjs check --tag <vX.Y.Z> [--strict] [--pre]`
   - **关键陷阱（`check --help` 未披露）**：当目标版本没有 prerelease 后缀时，传入 `--pre` 会**静默退出码 `0` 并跳过所有版本校验**！仅确认待检标签为 prerelease 时才传 `--pre`。
2. 归档 CI 导出的原始报告：`node vendor/semver-gate.mjs ingest --file <ci-export.json>`
   - 该文件由上游 CI 自动生成并原样透传给 `ingest`，不需要手动拼装字段。
