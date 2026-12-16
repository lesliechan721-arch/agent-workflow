# 常见技术栈 L1/L2 静态防线与自缩减棘轮骨架

按目标仓技术栈选用生态原生检查器与最小自缩减棘轮骨架。全部实现均须满足 `references/static-guard-contract.md` 的 4 项机械合同（基准日环境变量示例采用 `GUARD_TODAY`，可按目标仓约定命名），**默认不生成项目 `guard-*` Skill，也不生成脱离命令的健康评分文档**。

下文中的仓库落盘路径统一使用 `<repo>/...` 前缀，实际落地时按目标仓既有目录习惯放置。

## 1. TypeScript / JavaScript

- **优先复用原生工具**：`tsc --noEmit`（开启 `strict` / `noUncheckedIndexedAccess`）、ESLint 或 Biome（启用 `no-restricted-imports` / 依赖分层规则）、Knip（死代码与未引用文件）。
- **自定义静态棘轮**：零第三方依赖 Node ESM 脚本（如 `<repo>/scripts/check-guards.mjs`），在 `package.json` 收拢为单一聚合命令 `check:static`。
- **最小骨架（双形态特例 + UTC 覆写 + 自缩减基线）**：

```js
import { parseArgs } from 'node:util';

const LEGACY_BASELINE = Object.freeze({
  // 'src/legacy/foo.ts::no-raw-sql': 1,
});
const TEST_OR_FIXTURE_RE = /(?:^|\/)(?:tests?|__tests__|fixtures)\/|\.(?:test|spec)\.[^/]+$|_test\.[^/]+$/u;
const WAIVER_PREFIX_RE = /\/\/\s*guard-ok:\s*(.+)$/u;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

function parseIsoUtcDate(value) {
  const m = DATE_RE.exec(value);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? value : null;
}

function resolveTodayUtc(cliToday) {
  const raw = cliToday ?? process.env.GUARD_TODAY ?? new Date().toISOString().slice(0, 10);
  const parsed = parseIsoUtcDate(raw);
  if (!parsed) throw new Error(`Invalid UTC date "${raw}". Expected YYYY-MM-DD.`);
  return parsed;
}

function validateWaiver(fileRel, rawLine, todayUtc) {
  const m = WAIVER_PREFIX_RE.exec(rawLine);
  if (!m) return { present: false };
  const text = m[1].trim();
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/u.exec(text);
  if (!paren || !paren[1].trim()) return { present: true, error: 'Missing reason or (...) condition.' };
  const cond = paren[2].trim();
  const untilMatch = /\buntil:\s*(\S+?)(?:;|$)/u.exec(cond);
  const approvedMatch = /\bapproved-by:\s*([^;]+)$/u.exec(cond);
  const removeMatch = /\bremove-when:\s*(.+)$/u.exec(cond);
  if (untilMatch) {
    const until = parseIsoUtcDate(untilMatch[1]);
    if (!until) return { present: true, error: `Invalid until date "${untilMatch[1]}".` };
    if (!approvedMatch || !approvedMatch[1].trim()) return { present: true, error: 'Form A requires approved-by.' };
    if (todayUtc > until) return { present: true, error: `Expired waiver (until ${until} < UTC ${todayUtc}).` };
    return { present: true, ok: true };
  }
  if (removeMatch && removeMatch[1].trim()) {
    if (!TEST_OR_FIXTURE_RE.test(fileRel)) {
      return { present: true, error: 'Form B (remove-when) is restricted to test/fixture paths; use Form A (until + approved-by).' };
    }
    return { present: true, ok: true };
  }
  return { present: true, error: 'Waiver must use Form A (until + approved-by) or Form B (remove-when in tests/fixtures).' };
}

function evaluateRatchet(findings, baseline) {
  const counts = new Map();
  const violations = [];
  for (const f of findings) {
    const key = `${f.file}::${f.rule}`;
    const seen = (counts.get(key) ?? 0) + 1;
    counts.set(key, seen);
    if (seen > (baseline[key] ?? 0)) violations.push(f);
  }
  const stale = Object.entries(baseline)
    .filter(([key, allowed]) => (counts.get(key) ?? 0) < allowed)
    .map(([key, allowed]) => `Stale baseline "${key}" (expected ${allowed}, found ${counts.get(key) ?? 0}). Shrink LEGACY_BASELINE.`);
  return { violations, stale };
}

// CLI entry: const { values } = parseArgs({ options: { today: { type: 'string' }, 'no-baseline': { type: 'boolean', default: false } } });
// const todayUtc = resolveTodayUtc(values.today);
```

## 2. Python

- **优先复用原生工具**：`ruff check`（含 `TID`/`B`/`PLC` 与自定义禁用 import）、`mypy --strict` 或 `pyright`、`import-linter`（分层架构边界）。
- **自定义静态棘轮**：零第三方依赖 Python 3 脚本（如 `<repo>/scripts/check_guards.py`，使用标准库 `ast`、`pathlib`、`datetime`、`argparse`），经 `Makefile` / `justfile` / `pyproject.toml` 聚合为单一命令（如 `make check-guards`）。
- **最小实现要点**：
  - 基准日期：`datetime.date.fromisoformat(raw)` 严格校验合法日历日期；默认 `datetime.datetime.now(datetime.timezone.utc).date()`；支持 `--today YYYY-MM-DD` 与基准日环境变量（如 `GUARD_TODAY`）。
  - 豁免注释：`# <guard-tag>-ok: <原因> (until: YYYY-MM-DD; approved-by: <owner-or-pr>)` 或形态 B `# <guard-tag>-ok: <原因> (remove-when: <条件>)`（机械限定在 `tests/`、`fixtures/`、`test_*.py`、`*_test.py`、`conftest.py` 路径集合内）。
  - 自缩减基线：用 `LEGACY_BASELINE: dict[str, int]` 按 `rel_path::rule` 计数；超基线或实际数 `< allowed` 均打印自解释修复指引并 `sys.exit(1)`；提供 `--no-baseline`。

## 3. Go

- **优先复用原生工具**：`go vet ./...`、`golangci-lint`（启用 `depguard` 依赖边界、`forbidigo` 禁用模式、`exhaustive`），复杂语义检查用标准库 `go/parser` + `go/ast` 或 `golang.org/x/tools/go/analysis`。
- **自定义静态棘轮**：仓内独立小工具（如 `<repo>/tools/checkguards/main.go`，经 `go run ./tools/checkguards` 执行），在 `Makefile` 聚合为 `make check-guards`。
- **最小实现要点**：
  - 基准日期：`time.Parse("2006-01-02", raw)` 严格校验日期；默认 `time.Now().UTC().Format("2006-01-02")`；支持 `-today` 与基准日环境变量（如 `GUARD_TODAY`）。
  - 豁免注释：`// <guard-tag>-ok: ...`，形态 B 机械限定在 `*_test.go` 与 `testdata/` 路径集合内；非测试源码出现形态 B 立即报红并提示改用形态 A。
  - 自缩减基线：`var legacyBaseline = map[string]int{...}`，统计每个 `relPath::rule` 出现次数，新增与陈旧基线均输出具体替代 API 与基线位置并 `os.Exit(1)`；支持 `-no-baseline`。

## 4. Rust

- **优先复用原生工具**：`cargo check --all-targets`、`cargo clippy --all-targets -- -D warnings`（配合 `clippy.toml` 的 `disallowed-methods` / `disallowed-types`）、`cargo-deny`（依赖树与许可门禁）。
- **自定义静态棘轮**：在 workspace 新增 `xtask` 二进制（`cargo xtask check-guards`）或轻量脚本，将 `check` + `clippy` + 自定义棘轮收拢到单一聚合入口（如 `cargo xtask check-guards` 或 `just check-guards`）。
- **最小实现要点**：
  - 基准日期：优先用标准库或既有日期解析逻辑严格校验 `YYYY-MM-DD` 与 UTC 今日比较；支持 `--today` 与基准日环境变量（如 `GUARD_TODAY`）。
  - 豁免注释：`// <guard-tag>-ok: ...`，形态 B 默认机械限定在独立测试/夹具路径集合（`tests/`、`fixtures/`）；若项目大量使用源码内联 `#[cfg(test)] mod tests`，仅在显式声明该范围或抽离测试夹具文件后放行，绝不对普通生产函数放行形态 B。
  - 自缩减基线：固定 `LEGACY_BASELINE` 映射表，超限与陈旧条目均非零退出并给出 `cargo clippy` / 替代 API / 基线键精确指引；支持 `--no-baseline`。

## 5. CI 接线最小检查表

- CI 必跑工作流直接调用单一聚合命令（不复制拆散的子命令清单，避免本地与 CI 漂移）。
- 不为静态防线 job 设置 `continue-on-error: true`。
- 若 CI 存在路径触发过滤，必须将静态检查脚本、工具配置、基线文件与 CI 配置自身纳入触发路径，防止修改门禁时跳过自检。
