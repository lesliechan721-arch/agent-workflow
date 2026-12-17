# 常见技术栈原生静态防线与实现陷阱

仅补充 `references/static-guard-contract.md` 之外的技术栈选型、原生抑制注释桥接、测试作用域约定与易踩实现陷阱（不再复述 4 项机械合同与 CI 检查项）。下文仓内落盘路径统一使用 `<repo>/...` 前缀，落地时遵循目标仓目录习惯。

## 1. TypeScript / JavaScript

- **原生工具与抑制桥接**：优先启用 `tsc --noEmit`（`strict` / `noUncheckedIndexedAccess`）、ESLint 或 Biome（`no-restricted-imports` 与分层边界）、Knip（死代码与未引用文件）。若存量 `eslint-disable` / `@ts-expect-error` 抑制注释有蔓延风险，可附加轻量自定义脚本按合同 `1.1`/`1.2` 对抑制注释做计数棘轮或到期校验，而不替代原生检查器。
- **自定义脚本聚合落点**：零第三方依赖 Node ESM（如 `<repo>/scripts/check-guards.mjs`），在 `package.json` 收拢为单一聚合命令（如 `check:static`）。
- **特有陷阱**：
  - **词法剥离，禁裸行正则**：优先复用项目既有 `typescript` Scanner / AST 剥离注释与字符串字面量，并将检查脚本自身与测试夹具排除在自检外，防止报错提示字面量触发自咬误报。
  - **JS 日期顺延陷阱**：`new Date(Date.UTC(y, m - 1, d))` 会把 `2026-02-30` 静默顺延为 `2026-03-02`，必须回读年/月/日严格校验相等。
  - **测试作用域**：默认覆盖 `tests/`、`__tests__/`、`fixtures/` 与 `*.test.*`、`*.spec.*`。

## 2. Python

- **原生工具与抑制桥接**：优先启用 `ruff check`（`TID`/`B`/`PLC` 与自定义禁用 import）、`mypy --strict` 或 `pyright`、`import-linter`（分层边界）。目录级例外用原生配置（如 `per-file-ignores`）显式声明；需约束存量 `# noqa` / `# type: ignore` 扩张时用标准库脚本做计数棘轮或到期审计。
- **自定义脚本聚合落点**：标准库 Python 3 脚本（`ast`、`pathlib`、`datetime`、`argparse`，如 `<repo>/scripts/check_guards.py`），经 `Makefile` / `justfile` / `pyproject.toml` 聚合为单一命令。
- **测试作用域**：默认覆盖 `tests/`、`fixtures/`、`test_*.py`、`*_test.py`、`conftest.py`（行注释符 `#`）。

## 3. Go

- **原生工具与抑制桥接**：优先启用 `go vet ./...`、`golangci-lint`（`depguard`、`forbidigo`、`exhaustive`），复杂语义检查用标准库 `go/parser` + `go/ast` 或 `golang.org/x/tools/go/analysis`。原生规则排除按工具配置显式维护；需治理存量 `//nolint` 时可另加计数或到期审计。
- **自定义脚本聚合落点**：仓内独立小工具（如 `<repo>/tools/checkguards/main.go`，经 `go run ./tools/checkguards` 执行），在 `Makefile` 聚合为单一命令。
- **测试作用域**：天然按 `*_test.go` 与 `testdata/` 边界机械限定。

## 4. Rust

- **原生工具与抑制桥接**：优先启用 `cargo check --all-targets`、`cargo clippy --all-targets -- -D warnings`（配合 `clippy.toml` 的 `disallowed-methods` / `disallowed-types`）、`cargo-deny`（依赖与许可门禁）。需防 `#[allow(...)]` 在生产代码蔓延时，可通过 Clippy 规则或自定义脚本扫描并约束其范围。
- **自定义脚本聚合落点**：在 workspace 新增 `xtask`（`cargo xtask check-guards`）或轻量脚本，将 `check`、`clippy` 与自定义棘轮收拢到单一入口。
- **测试作用域陷阱**：Rust 私有函数单测惯例内联在 `src/*.rs` 的 `#[cfg(test)] mod tests` 中，**绝不能为了放行单测把整个 `src/*.rs` 文件加入路径白名单**（否则同文件生产函数会借形态 B 绕开到期报红）；形态 B 必须锚定到独立测试/夹具路径（`tests/`、`fixtures/`）或词法/AST 判定的 `#[cfg(test)]` 语法作用域内。
