# Testing Guidelines

本文件面向仓库维护者，负责测试书写、测试层级选择和验证命令。产品行为与架构边界见[维护者指南](README.md)与相关架构说明；单插件作者合同见[Plugin Manifest 与配置声明合同](../reference/manifest-and-config.md)，Catalog 聚合与发布合同见[外部 Catalog 参考合同](../reference/catalog.md)。CI 矩阵与发布验证见 [CI 说明](ci.md) 与 [发布流程](release.md)。具体插件专属测试与平台运行边界（如 Agent Subagent 的 Windows 分片与超时细节）参见各插件维护文档（如 [Agent Subagent 运行时验证](../../plugins/agent-subagent/docs/runtime.md#插件专属测试与-windows-原生验证边界)）。

`pnpm test` 使用默认 Vitest 多项目配置，只运行 unit 和 integration 测试，但混用源码与构建产物：`@lesliechan721/aw-process-runtime` 经 `./dist/index.js` 导出（不设源码 alias 以对齐 `import.meta.resolve`），CLI 子进程集成测试（如 `ui-http.test.ts`）、作者验证与发布测试亦直跑 `packages/cli/dist/` 与 Core 产物（仅构建 Core 不足）。全新 checkout/`git worktree`，或改动 `packages/cli/src/**` 及上游源码后运行 `pnpm test:cli`、完整 `pnpm test:unit` / `pnpm test:integration` 或发布测试前，须先刷新构建（本地迭代用 `pnpm build:dev`，正式交付或复用用 `pnpm build` / `pnpm build:ensure`；仅 `pnpm install` 不足）。Performance、dist contract 和 smoke 测试使用独立命令，不在 `pnpm test` 内。

默认多项目按资源顺序运行：pure、filesystem-isolated 和 integration 默认使用最多 2 workers，process-lifecycle 使用 `forks`、1 worker 且关闭 file parallelism。Performance 和 smoke 各使用 1 worker；performance gate 先完成 process-lifecycle 自测，再运行业务性能预算。

本地和 CI 可以设置 `AW_TEST_WORKERS` 调整普通 Vitest 与插件 Node test 的文件并发。未设置或空值保留入口默认值；合法值是十进制正安全整数，例如 `1`、`2`、`4`。`0`、负数、小数、百分比、空白和非数字会在准备或启动测试前失败。普通 Vitest 的默认上限为 2，最小 worker 为 1；插件 Node test 未设置时保留 Node runner 的默认并发。`pnpm test:workers` 使用真实 Vitest 子进程验证这些边界，并验证 [CI 集成测试分片](ci.md#普通集成测试的耗时分配)的完整性与互斥性；耗时表刷新测试同时覆盖多轮速度归一、缺失测量、不完整或重复分片日志的拒绝。

定向 Vitest 命令可用 `--maxWorkers=4` 覆盖合法的环境值，`--minWorkers` 必须是正安全整数且不能超过上限。`pnpm plugin:test <plugin> --test-concurrency=4` 同样支持显式覆盖。非法环境值始终失败，即使同时提供显式值。process-lifecycle、锁/子 runner、smoke、performance 和 qualification 保持串行；通用环境变量不能解除约束，固定串行入口拒绝大于 1 的显式 worker 请求。日志中的 `AW_TEST_WORKERS` JSON 行显示生效上限和来源。worker 只控制单个 runner 的文件并发，不改变 package 执行顺序或 Actions 矩阵数量。CLI authoring 与各包 dist contract 通过 `vitest.dist.config.ts` 默认使用 2 个文件 worker（独立 `mkdtemp` 隔离）；单个 authoring 用例内部仅对具备独立 fixture 路径的子进程组使用最多 2 个并发任务，并在清理 fixture 前等待全部任务结束。

`pnpm test:perf:gate` 隔离通用 worker 环境值；性能测量固定 1 worker，被测 fast lane 固定 2 workers。普通 `pnpm test:unit:fast` 使用 `AW_TEST_WORKERS`，性能门禁中的同一 fast lane 使用固定基线。

日常开发使用以下三个入口：

- **快速反馈**：`pnpm test:unit:fast`，运行 command options、command receipt、hooks contract、platform support 和 template engine 五个稳定文件。
- **修改范围验证**：优先在仓库根目录经统一受管短入口运行 CLI 定向测试，单文件直接传路径即可自动路由至所属项目（`pure` / `filesystem-isolated` / `integration` / `process-lifecycle`），例如 `pnpm test:cli -- tests/unit/<file>.test.ts`（等价于在 `packages/cli` 中运行 `node ../../scripts/test/run-vitest.mjs run ...`，保留隔离 `TMPDIR`、`AW_TEST_WORKERS` 校验与进程树清理，沙箱环境要求见 [Test Isolation](#test-isolation)；省略 `--project` 可避免猜错 `pure` / `filesystem-isolated` 报 `No test files found`，仅按整组运行某项目时传 `--project <name>`；构建前提见文首）。4 个 `tests/integration/authoring-tools*.test.ts` 由 `vitest.config.ts` 排除并归属 `vitest.dist.config.ts`；必要时用 `-t <name>` 缩小到用例。专用配置同样经该入口传入：dist 文件使用 `--config vitest.dist.config.ts`（例如 `pnpm test:cli -- --config vitest.dist.config.ts tests/integration/authoring-tools.test.ts`；已有新鲜正式构建时直接跑 `pnpm test:dist:contracts`）；perf 文件使用 `--config vitest.perf.config.ts`（例如 `pnpm test:cli -- --config vitest.perf.config.ts tests/perf/cross-scope-workload-budget.test.ts`，运行前确保 `pnpm build` 新鲜）；smoke 文件使用 `--config vitest.smoke.config.ts`（不存在 `--project smoke`）；build smoke 需要 `npm_execpath` 读取 build launcher，已有新鲜正式构建时可免重建运行 `pnpm --filter @lesliechan721/aw test:smoke:build`（根 `pnpm test:smoke:build` 会先触发 `pnpm build`），该 script 也使用同一 wrapper。不要向 package 的 `test` 脚本追加文件名，该脚本仍会先运行全量 unit。不使用 Vitest 直接入口（如 `pnpm --dir packages/cli exec vitest`）。
- **交付验证**：按下方 [Validation Matrix](#validation-matrix) 运行所需的完整命令；默认 unit 和 integration 全量入口是 `pnpm test`。Performance、smoke 和需要 single worker 的锁测试继续使用各自的专用 Vitest 配置。

<a id="1-test-layers测试层级"></a>

## Test Layers

| 层 | 命令 | 责任 |
|----|------|------|
| Unit | `pnpm test:unit` | 纯函数、validator、renderer、source state、ownership、status、config 和编排逻辑 |
| Integration | `pnpm test:integration` | CLI 入口、写命令和平台 adapter 组合（不含 `tests/integration/authoring-tools*.test.ts`，该 4 个作者合同文件归 `vitest.dist.config.ts` / `pnpm test:dist`） |
| Performance | `pnpm test:perf` | 独立性能预算；不进入普通 unit |
| Performance gate | `pnpm test:perf:gate` | 核验正式构建、确定性工作量、冷启动模块边界和 fast unit wall-time |
| 离线 A/B | `pnpm perf:compare --base <A> --candidate <B>` | 在本机交错运行两份正式构建并报告退坡 |
| Smoke | 见下方命令表 | 真实 build、stage、pack、fetch 和插件脚本产物 |
| Qualification harness | `pnpm test:qualification:harness` | 并发运行全部离线资格 harness 测试文件（`scripts/qualification/*.test.mjs`，含 `native-platform*` 与 `windows-job-containment`），不在 `pnpm test`/`pnpm test:unit` 内（CI 归属见 [CI 说明](ci.md#21-基础环境与普通测试-runner)）；仅验证资格执行器解析、隔离、脱敏、进程监督与收尾合同，不提供真实客户端或 Windows 支持证据 |
| Native qualification | `pnpm qualification:native-platforms` | 在隔离环境中运行无认证多平台真实客户端资格；不进入普通测试或构建 |
| Windows Job qualification | `pnpm qualification:windows-job` | 在真实 Windows x64/arm64 主机验证 Eval 与插件两种 Job；tag 发布 smoke 必须运行，普通本地 test/build 不运行 |
| Plugin test | `pnpm plugin:test <plugin...> \| --all`（已 build 用 `pnpm plugin:test:built <plugin...> \| --all`，降噪加 `--progress summary`） | 插件自己的确定性 Node 测试 |
| Model eval | 见所属插件与 [Review 与 Eval 架构说明](architecture/review-eval.md) | 需要模型理解、判断、路由或完成任务的语义合同；不进入普通 CI |

### Coverage and Smoke Commands

| 命令 | 责任 |
|------|------|
| `pnpm test:coverage` | 运行默认 unit/integration 测试并生成覆盖率报告 |
| `pnpm test:dist` | 经 `scripts/test/run-dist.mjs` 原地重跑 `pnpm build`（含 `clean-dist`），再运行 `pnpm test:dist:contracts`（Eval 含全仓 `aw.eval-suite.v1` 套件校验、Core 与 CLI authoring 的 dist contract，以及 CLI build smoke）；并发约束见 [Build Reuse](#build-reuse) |
| `pnpm test:dist:contracts` | 复用已有新鲜正式 build，直接运行 Eval（含全仓 `aw.eval-suite.v1` 套件校验）、Core、CLI authoring（含 4 个 `authoring-tools*.test.ts`）的 dist contract 与 CLI build smoke，不触发 `clean-dist` 重建 |
| `pnpm test:dist:dev` | 使用弱目标缓存执行开发 build，再运行与 `test:dist` 相同的 dist contract 和 CLI build smoke；不替代 release 验证 |
| `pnpm test:smoke` | 通过 `vitest.smoke.config.ts` 运行完整 smoke suite（无 `--project smoke`） |
| `pnpm test:smoke:build` | 等价于 `pnpm test:dist`（并发约束见 [Build Reuse](#build-reuse)）；已有新鲜构建时改用 `pnpm --filter @lesliechan721/aw test:smoke:build` 仅跑 build smoke，校验正式 build 产物并证明官方入口使用 `--strict-requirements` 语义 |
| `pnpm test:smoke:pack:cli` | 校验五包 tarball 内容与 7 项内部依赖绑定，并在单向隔离视图中验证 `aw` 从同批产物解析精确同版 `agent-skill-eval`（含 `aw dev eval` 透传）及 `agent-skill-eval` 零依赖 `aw` 独立安装、bin 与关键 ESM import |
| `pnpm test:smoke:authoring:external` | 从同一版本候选工具包在全新 Workspace v1 执行 `dev catalog create → dev plugin create/validate/test/build → dev catalog build/validate → source add --path → source sync → target set generic → plugin install source/plugin --scope project`，并验证隔离 homes 内的 receipt、项目安装结果及独立 User 声明读取 |
| `pnpm test:smoke:publish:catalog` | 使用本地 bare remote 校验 catalog staging、Git publish、fetch 和 Git provider 消费 |
| `pnpm test:smoke:publish:release` | 构造 prepared descriptor 并调用 publisher，校验 `两个 Windows 平台包 → Core → Eval → CLI → CLI 完成 tag → Catalog`、显式轴和不确定远端失败 |
| `pnpm test:release:automation` | 在已有正式 build 后验证精确 source tag、临时 bare remote、artifact 恢复与真实 smoke harness 边界；不访问官方发布目标 |
| `pnpm test:smoke:fetch` | 通过本地 bare Git remote 校验 publish、fetch 和 Git provider 消费；复用 publish catalog smoke |
| `pnpm test:smoke:plugin-scripts` | 校验真实插件脚本 staging、依赖闭包和 bundle 布局 |
| `pnpm qualification:windows-job` | 在真实 Windows 主机执行两种 Job 的全部 17 项必需检查，包含 stdio、退出码、快速成功、root/parent/helper 退出、后代、生产 timeout/abort、名称碰撞和 ready 失败；mock 和非 Windows 运行不提供此证据 |

跨平台测试证据必须来自实际 runner；本机通过不表示整个矩阵通过。CI 矩阵与发布验证详情参见 [CI 说明](ci.md)。

`release:verify:cli` 包含真实 plugin-scripts staging smoke，以及使用临时本地 bare Git remote 的 `test:smoke:fetch` publish/fetch/provider smoke。该 plugin smoke 固定 packageRoot 的 pnpm 版本，通过隔离 store 视图复用 workspace install 记录的 pnpm 内容，并在移除 `npm_execpath`、PATH 中的 Corepack/pnpm 和 pnpm 在线解析后运行；fetch smoke 不访问真实网络。

Catalog build 的 unit/integration 必须覆盖第三方公开 `aw dev catalog build` 的默认 advisory，以及官方 strict scanner 对不匹配 requirement 的阻断。`pnpm test:smoke:build` 必须证明官方 `pnpm build` 使用 `--strict-requirements` 语义；`release:verify:catalog:core` 通过该 build 覆盖此门禁。

多平台有限资格证据见 [Native Skills 固定版本记录](../../scripts/qualification/evidence/README.md)。它分别记录宿主发现、scope 隔离与生命周期的实际覆盖，不代替模型调用语义或 AW adapter 端到端验证；历史版本记录不能证明当前版本行为。

Harness 的确定性测试（`pnpm test:qualification:harness`）可以使用 fake executable，但 fake 只验证 runner 本身。native kind 的 `supported` 结果、project activation 和 trust 行为只能来自显式真实 qualification。

Windows 工具的确定性测试使用显式 reader context、隔离的包依赖目录和真实临时目录，验证协议与平台选择、从各自消费包（CLI / Eval）自身依赖解析、文件缺失、optional dependency 缺失恢复提示，以及 required 失败不启动消费者。通用包 tarball 检查无 EXE、精确版本依赖及平台包 os/cpu metadata。候选安装 smoke 验证实际 helper 可解析和调用；npm 安装退出 0 不能代替 optional dependency 完整性检查。纯 Node 的 `native-tools/**/*.test.*` 契约测试（如 `native-tools/windows-job/windows-job-helper-artifacts.test.mjs`，可单独运行 `pnpm native:windows-job:test`）同时纳入 `pnpm test:workers`、`pnpm test:unit` 与 `pnpm test`，并由 `pnpm check:test-wiring` 与 `scripts/check-test-wiring.test.mjs` 双锁守卫防漏接。

Windows Job 显式生产资格使用 `pnpm native:windows-job:prepare` 构建当前 CLI 版本的两架构候选，`pnpm native:windows-job:reproduce` 按固定 Go 版本、固定环境和隔离 Go cache 重建，逐字节比较。真实 x64/arm64 runner 从本次 candidate 解包适用平台包，运行 `pnpm qualification:windows-job` 及 source-candidate 原生插件测试。timeout、AbortSignal、forced helper exit、ACL、Job 分配、进程身份和后代回收均须通过对应真实入口；交叉编译、合成 fixture 或 fake 不能关闭 Windows 资格缺口。平台包随本次 CLI 产品统一发布，没有消费者文本锁或独立发布验证。

发布自动化通过隔离 registry、本地 bare Git remote 与假 GitHub API 验证首次发布五包、单包 `npm publish` 瞬态白名单退避重试（含真实子进程脱敏 stderr 16 KiB 尾部截断、重试前查 npm 与 `treeDigest`/渠道重核、重试撞 `E403` 有界只读可见性等待及非白名单零重试）、只读远端 Git (`ls-remote`/`fetch`) 与 GitHub Actions API 的单次超时和剩余预算、HTTP 429 与响应体断流重试、其他 4xx 和无效内容立即失败（写操作零重试）、同 Run `push` 准备前失败重跑放行与 fail-closed 拦截（含缺失或过时的 attempt、遗留 `write-intent-*`、身份不明的产物、当前 Run 产物直查与过期拦截及 `release-candidate.yml` 上传步骤 YAML 合同）、部分发布与显式/同 Run 自动对账 repair、跨 Run 拦截不写回 `final-*` artifact、`publicationStarted` 单向置真、local vs Actions 恢复提示、不可变候选验证复用（CLI 双路径与 Catalog）及 `.github/workflows/release-{cli,candidate}.yml` 的 YAML 结构化合同同步，以及 repair 校验的短暂 metadata/归档不可见和时限失败。普通发布与显式/同 Run repair 在上传成功补齐缺失包后均不等待新上传包的远端下载校验；repair 仍须核验已有远端包及上传结果不确定的包，`--repair-cli-tag` 核验全部五包。可见性重试只能读取。

同批 Catalog 发布测试通过本地注解 tag 和真实 CLI 候选归档验证 `AW-CLI` 精确匹配、可选 `AW-CLI-Run` 的写入与严格解析、历史 tag 恢复、已有 Catalog 恢复包时跳过 CLI 查找，以及 `prepare` 复查完成 tag、校验下载的归档且零 Actions API 请求。假 GitHub API 与注入时钟覆盖已知 Run 直查的仓库、工作流和事件校验，合并后优先选用最终归档，`requireExisting` 遇空列表时刷新缓存、有界只读重试、时限与诊断，以及过期或身份不明时立即停止。解析 `release-candidate.yml` 的 YAML 合同测试确保仅 CLI 运行独立 `inspection` 且必须成功，Catalog 在 `inspection` 和 `native` 均跳过时仍进入 `prepare`。

Catalog 工具链测试区分同批本地五包、beta-only 和 stable-only，验证恢复使用固定版本与 tarball、渠道错误提前失败、CLI 成功后 Catalog 失败保留 CLI 成功；普通测试不访问真实 registry。

含 `buildImports` 或 `skillRuntimeFiles.import` 的 synthetic fixture 必须显式构造同一 source set 的 catalog runtime resolver。`plugin:test` 和 eval materialization 通过真实入口验证 resolver 注入；单插件 helper 缺 resolver 的 fail-closed 行为在最低 unit 层验证，不建立 sibling layout fallback。

## 插件测试与 Native Mode

用 `pnpm plugin:test <plugin...>` 测试一个或多个插件，或用 `pnpm plugin:test --all` 测试全部插件。日常入口先编译，已有新鲜正式构建时可用 `pnpm plugin:test:built <plugin...>` 或 `pnpm plugin:test:built --all` 复用产物。指定多个插件时按名称首次出现的顺序去重，分别解析依赖并依次运行。与 `--all` 一样，`--exclude-test-file` 和 `--test-shard` 对每个插件分别生效。

本仓维护官方插件时优先使用上述入口。不要用全局 `PATH` 中的 `aw` 验证本仓改动，也不要对含 `scripts.node.build` 构建生成物的插件绕过 `plugin:test` 裸跑源码 `node --test`。需执行 `dev plugin validate/build`、`dev review prepare`（如 `aw-materialize` 流程；`--out` 须指向 `realpath` 独占临时根下尚不存在的子目录）等 CLI 作者命令或单 Skill 静态包检查时，先用 `pnpm build:ensure`（或 `pnpm build`）确保 `packages/cli/dist/` 新鲜（`pnpm aw` 不自动重建），再改用本仓 `pnpm aw dev …`（纯 JSON stdout 用 `pnpm -s aw dev …`，不加 `--`）与 `node plugins/agent-skill-toolkit/tooling/src/check-skill.mjs <skill-dir> --format json`，不调用全局 `PATH` `aw` 或用户已安装缓存目录下的脚本。仓库级免构建静态门禁统一入口为 `pnpm check:static`（聚合 `check:plugin-esm`、`check:plugin-skill-deps`、`check:cross-os-paths`、`check:orphan-src`、`check:repo-skills`、`check:secret-literals`、`check:web-ui-boundaries`、`check:github-workflows`、`check:test-wiring`；`scripts/check-test-wiring.test.mjs` 同步保留在 `pnpm test:workers` 中对当前真实仓库执行独立接线断言以防守门自失效）。

构建后用 `pnpm -s plugin:check-skills --plugin decision-kit` 默认物化并检查 antigravity、codex、generic，静态 `skills` 同验源码运行时闭包（同 `packages/cli/tests/unit/bundle-layout.test.ts`）。`--plugin` 可重复，`--all` 覆盖声明 Skill 或动态组件的官方宿主插件；定向排查可重复传 `--skill <name>`，`--keep-temp --json` 保留产物并返回 `tempDir`（用后清理；不替代整插件门禁，判定以退出码与 `errors` 为准）。

- 涉及最低版本兼容或 CI 矩阵改动时，使用精确的 `Node 22.12.0` 运行[最低版本作业](ci.md#21-基础环境与普通测试-runner)。若本机无法完整复跑，须先经 PR Hosted CI 验证通过再合入 `main`。

- **全新 checkout / `git worktree` 依赖与构建**：先在新树根运行 `pnpm install --frozen-lockfile --prefer-offline`，再按文首构建（`pnpm build` / `pnpm build:ensure`）。根 workspace 仅含 `packages/*`，直接运行插件源码 `node --test` 或插件工具前先跑 `pnpm plugins:install -- --prefer-offline`（按 `scripts.node.packageRoot` 执行 `--ignore-workspace --frozen-lockfile`）。`--prefer-offline` 缺包会联网；禁网改用 `--offline`，本地 store 缺包即失败。静态校验全部 `plugins/**/*.mjs`（及最近 `package.json` 声明 `"type": "module"` 的相对 `.js` 目标）语法与相对 ESM 命名导出可执行 `pnpm check:plugin-esm`。

- **目标平台与原生后端是两条独立轴**：未声明的文件按所选目标平台全部执行（默认 `codex`、`claude`，受 staging manifest 支持平台约束）。测试运行器在 `event === 'test'` 下对平台无关批次与目标平台批次统一注入经 `realpath` 规范化的 `AW_PLUGIN_SOURCE_ROOT`（指向插件源码目录绝对路径）。只有确认不消费目标平台上下文或投影差异的文件，才能在源码插件的 `.agents-plugin/test-platform-agnostic.json` 中列出，例如 `["scripts/runtime.test.mjs"]`，并改由 `process.env.AW_PLUGIN_SOURCE_ROOT` 定位源码或离线夹具。清单为已声明 Node 测试入口的精确插件相对路径数组（使用正斜杠、不带 `./`），不允许 glob；无清单或未列出的新文件仍全平台执行。错列或已删除的路径失败。独立批次只执行一次，不生成或注入目标平台上下文；实际读取 `process.env.AW_PLUGIN_CONTEXT` 或 `process.env.AW_PLUGIN_PLATFORM` 会使对应文件失败，即使捕获错误或试图使用默认值。独立子进程自己提供的测试环境不受此读取限制。日志使用 `platform: "target-platform-agnostic"`。运行器隔离 bundle 拷贝并守卫 `AW_PLUGIN_CONTEXT`/`AW_PLUGIN_PLATFORM`，但**不在 OS 层对 `sourceRoot` 挂载只读文件系统**；作者测试按公开契约严禁向 `AW_PLUGIN_SOURCE_ROOT` 写文件（详见[插件测试运行器环境合同](../reference/plugin-runtime.md#5-插件测试运行器环境合同scriptstestsnode)）。
- **原生后端不得随目标平台去重**：对 Windows `preferred` 且就绪的原生工具，适用的 native 与 portable 两组都必须运行，目标平台无关批次仍执行两组；`required` 继续要求本次真实 native 工具。此声明只供源端测试 runner 使用，不改变发布 manifest 或运行时合同。

- **进度与心跳**：插件入口默认（`--progress verbose`）实时输出 `AW_PLUGIN_TEST` 进度，包含插件、目标平台、文件、用例开始/结果、耗时及诊断；运行中每 30 秒输出心跳。需要压缩本地或 Agent 日志行数时可传 `--progress summary`：省略逐用例 `dequeue`/`pass`/`diagnostic` 及通过时的全量 `spec` 输出，保留 `start`、30 秒心跳（附通过/失败/跳过计数）、实时 `fail`、批次 `summary` 与失败时的完整脱敏输出。进度事件在输出前脱敏。
- **环境透传限制**：测试入口只将明确为 `1` 的 `AW_SUBAGENT_COMMUNICATION_DIAGNOSTICS` 传给子测试；该例外不开放其它宿主变量或长时资格开关。
- **脱敏格式与完整保护**：敏感值替换按字段进行，数值命中敏感值时变成脱敏字符串，事件仍为有效 JSON。原始 stdout/stderr 仍在该插件进程结束后整体脱敏输出，以保留跨写入块的敏感值保护。
- **单文件与排除参数互斥**：`--test-file <plugin-relative-path>` 只运行一个已声明文件，找不到时失败；它只接受单个插件且不能与 `--exclude-test-file` 同用。`--exclude-test-file <plugin-relative-path>` 在分片前排除该精确文件；CI 必须另行运行被排除的文件。
- **分片覆盖要求**：非法分片参数在准备插件前拒绝。所有分片合并才是完整覆盖，单片可能没有分配到小插件的文件。先以完整入口集合排序分片，再按目标平台无关声明划分批次；同一文件的各目标平台和后端永远在同一片。 各批次保留分片与分类前的测试入口依赖闭包（`--test-file` / `--exclude-test-file` 同样保留筛选前全量测试入口的依赖闭包，仅缩窄实际执行文件），只执行当批文件，以免丢失其他入口引入的动态复用测试资源。CI 专用 `--test-shard-profile windows-ci` 的适用范围、映射和更新规则见 [CI 插件分片](ci.md#222-windows-插件测试三路分片node-file-shard)。
- **命令包测试**：Node 测试可经 `command.sourceDir` 中的模块使用声明所需的 AW reader，测试 runner 在隔离 bundle 中注入这些模块。测试已安装的运行配置时，用独立的命令包 revision fixture 提供快照与归属记录。
- **Native Mode 与 Context 准备**：
  `plugin:test` 的 `--native-mode` 为 `fixture|installed|source-candidate`，默认 `fixture`。Windows fixture 和 source-candidate 必须显式传 `--native-context <JSON>`；`installed` 使用消费包（CLI / Eval）自身的正常已安装依赖解析。测试入口不从 PATH、旧 AW cache 或仓库 EXE 自动发现工具，也不构建或下载。维护者使用 `node native-tools/windows-job/test-environment.mjs --candidate <directory> --context-file <file>` 从本次候选生成 context；此输入只服务测试，不构成生产路径覆盖能力。普通 build/test 不要求 Go 或真实 EXE。
- **插件专属原生验证边界**：具体插件专属的会话恢复、TTL 扫描、Windows 原子 JSON 以及长时资格等底层验证分工，由所属插件维护入口负责（参见 [Agent Subagent 运行时验证](../../plugins/agent-subagent/docs/runtime.md#插件专属测试与-windows-原生验证边界)）。

## Fixture and Assertion Rules

- Unit 使用 synthetic catalog 和 fake native runner。
- Integration 覆盖 CLI 与真实模块桥接，但不访问用户 home。
- 写命令测试只构造 Active catalog snapshot、live owner 和平台组件 fixture。
- Catalog source 测试只构造 source、state、store 和 snapshot fixture，不依赖安装状态 fixture。
- Source mutation 测试验证 add/update 只提交 config；`aw source status <id>` 失败不撤销原 Active；该命令的 `--remote` 不写 store、Active 或 lastSync。
- Offline cleanup 测试验证 source 缺失时仍能删除可证明属于 AW 的输出，且两种 scope 的普通清理都不改 Intent、偏好或配置。`cleanup --force` 测试还必须证明它只删除专属目标、保留 foreign/shared 内容，并报告 dependent 的 partial 风险。普通 remove 的停用分支测试验证健康 Active 缺席门禁、单 scope 强配置提交、默认保留设置和残留可重试。
- Platform tests 断言 MCP、apps、hooks、permissions、roles、instructions、Skill 和 command 的最终平台输出，不建立独立安装健康数据库。
- JSON 测试同时断言 schema、单一 stdout 对象、stderr 诊断边界和退出码。
- Eval 用例声明 `workspace_valid` 标签（如 `aw-development-toolkit` 的方法用例）时，contract test 必须物化工作区文件，通过公开 `aw dev catalog status --json` 验证 marker、metadata、inventory、依赖图和 snapshot evidence，并对预期有效插件运行 `aw dev plugin validate --json`。Prose 标记不能代替该 fixture validation。
- Eval 套件的 `workspace.pathPrepend` 只能引用相对套件目录的已存在无符号链接 fixture。Runner 测试必须证明路径不能逃逸或包含符号链接、只有已声明 fixture 被冻结复制和恢复至 `PATH` 前端，且不引用仓库私有 CLI。确定性 contract test 与 `cases validate` 仅验证结构、路径边界与静态陷阱告警，不运行模型 Eval，也不替代模型评测或按需在干净隔离上下文进行的 Oracle 质量复核。
- 大体积边界（如多 MiB 输出、超限警告或截断路径）优先以轻量动态生成/渲染脚本构造，避免向临时 Git 仓库或静态夹具写入多 MiB 文件；`packages/cli/vitest.config.ts` 已在顶层校准 `slowTestThreshold: 2_000`（取代默认 300ms 噪点），本地单测耗时若已达超时预算较高占比（如 >25%）或触发慢用例标黄，须警惕 2 核 Linux CI 放大超时并先收瘦夹具。
- 跨 OS 路径测试必须遵守 [编码约定 — Cross-OS Path Handling](coding-conventions.md#cross-os-path-handling)：纯路径 helper 单测同时覆盖 `path.posix` 与 `path.win32`（含跨盘、UNC、`..foo` 合法兄弟名与盘符边界）；涉及原始未折叠 `..` 与 `symlink` 组合的真实 FS 用例按 `process.platform === 'win32'` 分别断言宿主 OS 语义，且跨 OS FS 内核行为仍须以目标平台真实 CI runner 为最终证据。
- 编写独立临时 CLI/Catalog 探针脚本时，优先复用 `packages/cli/tests/helpers/catalog-source-fixture.ts`（`createCatalogSnapshotFixture`）或通过 `aw dev catalog create` / `aw dev plugin create` 起步，并遵守 4 条 Catalog Workspace 硬约束：
  1. 临时根先经 `fs.realpathSync(os.tmpdir())` 解析（避免 macOS `/var` → `/private/var` 符号链接拒收）；
  2. `dev catalog build` 的 `--out` 必须落在 Catalog Workspace 根目录内；
  3. `.agents-plugin/plugin.json`、`plugins/marketplace-source.json` 与 `catalog-manifest.json` 的 `schemaVersion` 及 `marketplace` 字段勿凭记忆手写；
  4. AW 能力 ID 与插件作者能力面分别以 `packages/plugin-core/src/aw-capabilities.ts`（`AW_CAPABILITY_IDS`）与 `packages/plugin-core/src/plugin-authoring-capabilities.ts`（`aw dev plugin capabilities`）为唯一真相源。

## Test Value Gate

每个新增或修改的确定性测试必须先证明它保护可观察风险。测试只允许锁定以下价值之一：

- **生产行为**：通过真实公共入口、helper、lifecycle、renderer、validator 或 bundle 路径观察输入、输出、副作用和状态转换。
- **失败边界**：验证无效输入、失败传播、恢复、隔离、安全或原子性合同。
- **结构化公开合同**：解析并断言对消费者公开的 JSON、manifest、schema、receipt、status、artifact plan 或平台产物。公开兼容范围必须在 package、bundle、catalog 或其它真实发布产物层验证。

以下测试不通过门禁（拒绝项）：

- 读取源码、脚本、配置或文档，再用字符串、快照或正则匹配固定文本。
- 锁定内部函数排列、私有调用顺序、局部变量、源文件布局或其它实现细节，但没有可观察风险。
- 仅镜像当前 package、plugin、release 或依赖版本。版本值只能作为验证比较、选择、迁移或拒绝行为的边界 fixture。
- 在多个层级重复同一风险。每个风险只由最低且足够真实的层级负责；跨层测试必须增加新的边界证据。
- 测试文档 prose。文档准确性由评审、链接检查或示例所调用的真实入口验证，不锁定叙述句子。

Skill 和 prompt 的确定性测试只保留结构、模板、平台元数据、关键禁止项和最小安全不变量。需要模型理解、判断、路由、措辞或任务完成质量的语义合同必须交给 eval，不得用 prose 正则或固定句子代替 eval。

只有当静态文本本身是消费者读取的公开合同，而且没有合适的行为测试时，才允许静态断言。例外必须在测试断言旁使用以下精确格式，并填写可观察风险和不适合行为测试的具体原因：

```ts
// Static contract exception: <可观察风险>; behavior test is not suitable because <原因>.
```

方便实现、已有快照或覆盖率不足都不是例外原因。

## Validation Matrix

先运行与改动直接相关的最小测试，再按下表完成交付验证。表中的产品合同只链接[维护者指南](README.md)与相关架构说明，不在本文件重复定义。

| 变更域 | 负责层级 | 交付验证 |
|--------|----------|----------|
| 纯函数、helper、validator、renderer | Unit | 相关定向 unit；交付前 `pnpm test:unit` |
| CLI 入口、write、status、config | Unit + Integration + Performance（按需） | 定向测试（改源码涉子进程集成按文首刷新构建，`pnpm test:cli -- ...`）；交付前 `pnpm build`、`pnpm test:unit`、`pnpm test:integration`；涉及配置/状态/恢复/Catalog 读路径或 CLI 启动模块边界时补跑 `pnpm test:perf:gate`（对齐 CI `release-delivery` 必跑门禁；单文件复测用 `pnpm test:cli -- --config vitest.perf.config.ts tests/perf/<file>.test.ts`） |
| Catalog source state 或 source mutation | Unit + Smoke + Performance（按需） | `packages/cli/tests/unit/catalog-providers.test.ts`、`packages/cli/tests/unit/catalog-source-command.test.ts`、`pnpm test:smoke:fetch`；改动涉及 Active 解析、读窗口复用或 Transport 校验时补跑 `pnpm test:perf:gate` |
| Offline cleanup 或 `cleanup --force` 恢复 | Unit + Integration | 对应 ownership/rebuild 定向测试；交付前 `pnpm test:unit`、`pnpm test:integration` |
| 平台输出或 adapter | Unit + Integration | 对应平台 unit/integration；插件产物按所属插件维护文档验证；涉及公开 `status`/blocker/诊断码或宿主信任/登记契约改动时，同批核对 `scripts/qualification/native-platform-public-{cases,state}.mjs` 期望与 `receiptCodes` 白名单，补齐 harness 用例后再运行 `pnpm test:qualification:harness` |
| 官方插件（`plugins/*`）Skill、脚本、manifest 或 Eval 改动 | Plugin test + Static checks + Contract/Qualification | `pnpm plugin:test <plugin>`、`pnpm check:static`，以及 `pnpm build:ensure` 后必跑的静态源码运行时闭包与多平台物化检查 `pnpm plugin:check-skills --plugin <plugin>`（或等效静态闭包定向单测 `pnpm test:cli -- --project filesystem-isolated tests/unit/bundle-layout.test.ts`，避免本地按矩阵全绿却在 CI `unit` 的 `bundle-layout.test.ts` 失败）；改动 `aw.eval-suite.v1` 套件时另跑 `pnpm --filter @lesliechan721/agent-skill-eval test:dist` 校验全仓零告警与跨套件唯一性；涉及 `pnpm build` 后公共投影/官方 Catalog 闭环时补跑 `node scripts/qualification/shipped-catalog-user.mjs`；涉及 `agent-subagent` / `agent-advisor` / `agent-explore` 角色边界或外部执行文档投影时补跑 `pnpm eval:role-boundary:verify`（完整交付留证入口见仓库技能 `verify-agent-workflows`） |
| 插件作者合同 | Dist contract + Integration + Plugin test | `pnpm test:dist`（已有新鲜构建可用 `pnpm test:dist:contracts`，覆盖 `tests/integration/authoring-tools*.test.ts`）、`pnpm test:integration`、`pnpm plugin:test <plugin>` 和专用作者工作流要求的验证 |
| Catalog 作者与 Publisher 合同 | Plugin test + Smoke | `pnpm plugin:test aw-development-toolkit`、Catalog build/publish smoke 和 [外部 Catalog 参考合同](../reference/catalog.md)要求的隔离验证；CLI 删除行为由 integration 覆盖 |
| Eval 套件/计划 schema、物化消融、驱动回放或评判/重评引擎 | Unit + Integration + Dist contract + Plugin test + Smoke / Performance（按需） | `packages/agent-skill-eval` unit/dist contract、CLI `dev eval materialize` integration、`pnpm eval:runtime-owner:verify`。涉及 Eval 套件 schema 或公共夹具结构时，用新鲜构建补跑 `pnpm plugin:test:built -- --all --progress summary`（全量内置插件，覆盖 `plugins/aw-development-toolkit/scripts/method-fixtures.test.mjs` 等跨插件消费者）和 `packages/cli/tests/integration/plugin-scaffold.test.ts`，其他改动按受影响插件运行 `pnpm plugin:test <plugin>`。涉及包依赖或模块边界变更时另跑 `pnpm test:perf:gate`；改动 CLI bin 入口或命令面时补跑 `pnpm test:smoke:pack:cli`。不运行昂贵 model Eval |
| 第三方作者公开闭环与 tarball dependency closure | Smoke | `pnpm test:smoke:authoring:external`；它不得通过 monorepo cwd、`NODE_PATH` 或 workspace symlink 取得依赖 |
| Build、bundle、staging、Git publisher 或 tarball | Smoke | 对应 build、plugin-scripts、catalog stage/publish 或 CLI pack smoke |
| 公开 JSON 或 schema | Unit + Integration | 对应 schema 测试、CLI JSON harness，并同步架构和消费者文档；涉及 `packages/plugin-core` 契约类型或 manifest schema 时补跑 `pnpm test:types` |
| 无认证 Native 托管资格 | 独立 qualification | build 后运行 `pnpm test:qualification:harness`，有精确 binary 时运行 `pnpm qualification:native-platforms`；`--public-aw` 要求受支持客户端的真实公开生命周期、v2 状态与原生作用域证据，继续使用生产 profile。远端矩阵、边界及报告见 [CI 无认证资格](ci.md#6-无认证-native-客户端资格)。Harness 不能替代真实客户端结果 |
| 宿主命令权限 | Unit + Integration + 独立资格 | 用公开 AW 入口验证 Review、配置写入、归属和撤回。交互资格在固定客户端的新会话中先观测基线，再核对 `allow`、`ask`、`deny`、启动次数与作用域。保存版本、OS、AW 构建及配置摘要。仅能读取配置或停在登录页时记录实际范围。候选变化后重做受影响的观察。已有证据及其复用边界见[命令权限资格记录](../../scripts/qualification/evidence/README.md#命令权限资格)。 |

所有 `packages/*`、`scripts/*` 或 `plugins/*` 代码改动交付前运行 `pnpm check:static`（对齐 `ci.yml` unit 必过门禁）；所有文档或代码改动最后运行 `git diff --check`。

## Build Reuse

`scripts/build/ensure-build.mjs` 只在输入、输出和 package identity 都匹配 generation stamp 时复用 build。并发 build 使用 lock；测试必须覆盖输入变化、输出变化、symlink、并发 owner 和 snapshot 隔离。`pnpm build`、`pnpm test:dist` 与 `pnpm test:smoke:build` 会触发 `clean-dist`，不得与读取 `packages/cli/dist/` 的测试或探针（含 `pnpm test:qualification:harness`）并发执行。

Pack smoke 通过 release snapshot 复用匹配的前置构建，同一文件内共享三产品 tarball；它不主动污染 `dist` 来强制重建。陈旧产物清理由 build cache unit 通过真实构建启动 helper 和隔离输出验证。外部安装继续在新 prefix 中真实执行 npm install；CI 只缓存下载数据，并保留 npm timing 和缓存命中诊断。

`pnpm build:dev` 只用于本地开发。它按 `process-runtime`、`plugin-core`、`agent-skill-eval`、`cli-typescript`、`web-ui` 和 `plugin-bundle` 六个目标分别计算生产输入与输出 identity；test、Vitest config、docs、change metadata、Eval 和 report 不进入 key。每个 TypeScript 目标使用独立 `tsBuildInfoFile`。输入文件删除、输出损坏、cache metadata 或 `tsbuildinfo` 损坏时，只 clean 并重建该目标。`agent-skill-eval` 与 `cli-typescript` 分别绑定上游 `process-runtime` 与 `plugin-core` 输出 identity，`web-ui` 保持零上游包依赖并通过 `WEB_UI_SHARED_SOURCE_PATHS` 追踪全部跨包纯叶子共享源码（由 `pnpm check:web-ui-boundaries` 静态拦截漏列与共享叶子非零导入），`plugin-bundle` 使用独立 key 和输出验证。

Release unit/integration 覆盖 schema 2 CLI target 更新的五包同步、Catalog exact version mutation、local prepared artifacts、CLI attempted marker、Catalog publication journal、启用轴的 `两个 Windows 平台包 → Core → Eval → CLI → CLI 完成 tag → Catalog` 顺序，以及 Catalog-only 只读 npm 取得工具、不发布 npm 包或创建 CLI tag 的边界。fixture 使用注入的本地 remote 或 registry 命令，不访问真实 official remote 或 npm registry。

一键发布还必须覆盖参数互斥、白名单元数据 commit、所选轴远端隔离、空远端首个 beta 候选、所选轴无候选短路，以及注解 CLI tag 的创建、幂等补发和冲突拒绝。tag integration 使用本地 bare Git remote；不得写真实 `origin`。

Catalog publisher 的取消敏感及发布历史用例通过独立 Node 子进程执行已构建的 CLI，避免在子进程内重复启动 Vitest。父测试经 `isolatedPublisherCase` 按需自动启用 `TestCommandDiagnostics`，负责隔离环境、超时、进程树收尾与带退避重试的目录清理；子进程保持路径围栏、禁用网络 fetch 和真实 native CLI 的保护，并输出各阶段耗时日志。`catalog-git-publisher-history.test.ts` 中的全部历史用例（含损坏/旧版快照校验、CRLF 字节保持、双官方通道历史规划、合并首父历史、稳定版/beta 删除恢复及历史 manifest 来源校验）统一走该边界：常规历史校验与单次多轮删除恢复在 Windows 使用 60 秒预算、其它平台保持 30 秒，全量双通道与合并历史保留 90 秒预算。超时仍须确认进程树收尾后清理目录，未确认则保留；其余 journal 轻量用例继续验证源码入口，清理同样带退避重试；运行前需完成 `pnpm build`。

Catalog publisher 测试必须覆盖 plan 的授权身份、`apply --expected-plan-digest --yes`、journal 的 `prepared|uncertain|published`、相同 journal plan 的对账或续跑、不同 plan 的 version 提升，以及 branch/tag 都存在、都缺失、只缺一个和冲突。对于 `prepared` 或 `uncertain`，journal 或隔离 repo 缺失或损坏时必须停止并提升版本；`published` journal 缺失时 immutable tag 仍占用版本。首次写入前 fixture 保留隔离 repo；成功 fixture 只保留 JSON journal。测试使用本地 bare remote，不访问真实网络。

| 发布风险 | 最低证据 |
|---|---|
| CLI target 同步五个 public package 与 workspace dependency | prepared release unit |
| beta/release 独立选择 CLI target 和 Catalog metadata beta | prepared release unit |
| CLI tag 指向 prepared source commit | CLI tag integration |
| npm 成功后 tag 可补发 | release entry unit + CLI tag integration |
| CLI 成功后 Catalog 失败保留部分成功 | release publish smoke |
| Catalog plan、journal、channel 和 immutable tag | Catalog publisher integration + smoke |

常规 unit/integration 不应隐式执行 package manager。真实依赖安装、build 后 production closure 和 tarball 内容进入 smoke。

## Performance Tests

先在工作树根目录运行 `pnpm build`，再运行 `pnpm test:perf:gate`。门禁只读校验正式构建的输入与输出摘要。缺少构建或摘要失配时会提示重建。性能 suite 串行运行，fast unit lane 固定两个 worker。

`cross-scope-mixed-workload-warm` 在同一张 User / Project 依赖图上启用 Codex、OpenCode 和 Generic，检查全量与精确 status、零依赖 no-op 与升级以及配置保存并应用。每项先核对业务结果，再比较沙箱内的文件操作、原生 runner 调用与 Catalog provider 调用。既有 `generic-cross-scope-observation-warm` 单独锁定 Generic 交付内容的读取范围。

`cli-startup-module-boundary` 在 Node 子进程执行构建后的 `aw --version --json` 和 `aw --help`，用 ESM loader 记录实际加载的文件 URL。两条命令均须成功，并满足包内及总模块数上界。Eval、lifecycle、recovery、platforms、portable、review、authoring 任一子系统被加载都会使门禁失败，错误会列出命令和模块 URL。

真实客户端复测使用 `node scripts/qualification/plugin-install-latency.mjs --build-root <已构建仓库> --catalog <固定的本地快照目录> --target <平台> --plugin <插件名>`。同一条命令可以重复 `--target` 和 `--plugin`，例如 `--target claude --target pi --plugin human-content --plugin frontend-design`。入口走公开 CLI 命令，默认使用已有 User/Project 声明，`--declarations empty` 从空声明开始。`--source <id=快照目录>` 可加入另一个来源，并以 `id/name` 选择插件。

首次记录构建产物与 Active Catalog 摘要，后续运行传 `--expected-build-digest <构建摘要>` 和 `--expected-active-digest <Catalog 摘要>`。每轮使用独立的临时 home 和项目，在同一台机器交错运行两份构建。整单耗时取准备、确认与执行之和，来源同步另计。结果包含整树扫描、实际子进程起止、Portable 文件复制和发布区间。逐目标核对回执、客户端版本、原生登记与落盘内容后再比较耗时。

性能测试位于 `packages/cli/tests/perf/`。每个预算必须输出一条具有唯一名称的结构化摘要：

```text
AW_PERF_SUMMARY {"name":"..."}
```

Performance gate 必须校验摘要名称集合。缺少、重复或未知名称都必须让门禁失败。

性能预算使用宽松、跨平台的上限。它们用于发现数量级回退，不用于比较微小波动。source 预算使用确定性的本地 path 和 bare Git fixture，覆盖至少两个 Git source 与一个 Path source、large Catalog、Active store 读取、`aw source status <id> --remote`、普通 source sync、remote deadline 失败和进程清理确认；不依赖公网。公开 install/write 与配置读取预算使用隔离 home 和受控 fake native runner，并通过结构化阶段事件（`--debug --log-file` JSONL 中 `event.type === "performance:stage"`）验证单份 state snapshot、Active validation、依赖 collision 传播和 dependency plan。普通 warm 路径 provider 调用必须为零，本地 Catalog 阶段 p95 上限为 500ms；命令总时长只使用宽松的测试 runner 门槛，不代表第三方 native CLI 保证。失败时先确认机器负载，再检查远程调用次数、重复 catalog 校验和 live component probe 数量。

状态查询的性能门禁首先核对实际调用次数与检查范围：同一只读操作内，相同客户端入口的版本与 App 身份发现至多一次，相同 Active snapshot 校验与 manifest 读取不因 User/Project 重复；不同 scope/cwd 的必要清单仍分别执行。指定插件时，无关插件不得扩大 adapter inspect、原生清单和内容字节检查集合；完整依赖、共享和碰撞关系不因选择而省略。跨命令、写入复核及写后检查必须重新取证。真实耗时用相同机器与现场的预热、交错前后样本记录，不把 fake runner 预算当第三方 CLI 保证。命令冷启动与模块边界测量单独记录。

Codex 优化的主要门禁是确定性计数，不是 500ms fake runner 断言。最低层测试分别验证：成功 native CLI 的 process-table observation/scan 为 0；20 个同 marketplace target 的 project/all-scope list 不超过 2；user-only generation 不超过 1；所有 Codex list 都是 `plugin list --marketplace <name> --json`；锁内 no-op 不超过 2，真实 mutation 的 pre/post 合计不超过 4；root 和五个同源依赖只建立并提交一个 marketplace generation；plugin validate 使用一个 `cat-file --batch`，Git 总进程不超过 5。已有 timeout、abort 和进程树清理测试负责失败路径，不在 performance suite 重复。wall-clock 只保留线性时间回退、宽松 runner deadline 和显式真实 qualification 证据。

手写隔离性能探针若直接复制 `packages/cli/plugins-dist` 作为本地 Path/Git Catalog 快照，须补齐 `.aw-generated.json`（结构以 `packages/cli/tests/integration/plugin-guide.test.ts` 或 `packages/cli/tests/helpers/catalog-source-fixture.ts` 为准，缺少标记会令 `aw source sync` 报 `catalogGenerationMetadataInvalid`）；统计 Git 子命令请设 `GIT_TRACE=<file>` 写入独立追踪文件（勿设 `GIT_TRACE=1` 污染 stderr）。

### 本地对照两份构建

在 A、B 两个工作树中分别安装依赖并运行 `pnpm build`，然后从含有对照脚本的工作树运行以下命令。

```sh
pnpm perf:compare --base . --candidate ../candidate --rounds 5 --fail-on-regression --json-out comparison.json
```

默认运行 14 项负载，覆盖 Generic 跨作用域依赖图、混合目标及真实 CLI 子进程。用 `pnpm perf:compare --help` 查看名称，或用 `--workloads status-project,cli-cold-start-version` 只运行指定项。默认允许未提交改动，报告会记录两侧的 Git HEAD、变更文件数、构建代次、构建输出摘要（`buildOutputDigest`）、CLI 入口 SHA-256 以及宿主机负载均值（`loadAvg`）。夹具模板在各臂预热阶段按固定临时路径构建一次并快照，后续每轮与变更型负载间按需原子还原到相同路径以兼顾速度与零状态污染；HOME、配置目录与原生 fake runner 均隔离在临时沙箱内，结束或中断后整体清理。

每侧先执行一次轻量预热（同时生成该臂快照模板并预热页缓存，结果丢弃），随后每轮各起独立 worker 采样一次，顺序交替为 A/B、B/A。计时包含墙钟和进程 CPU，文件操作、原生调用数及冷启动模块数在计时后单独采集。业务回执或预期落盘检查失败时，命令退出非零并报告失败工作负载。

默认在墙钟中位数变化超过 10% 且绝对变化至少 5 ms 时进一步检验分布分离：少于 4 轮要求区间零重叠；4 轮及以上采用精确双尾 Mann-Whitney U 检验（`p <= 0.02`），5 轮及以上同时允许剔除单个超出 Tukey 上围栏（且 `> 1.15×中位数`）的极端上尾毛刺后若其余样本严格分离仍可定性快慢，否则记为 `inconclusive`；未达到双阈值记为 `same`。可用 `--max-wall-regression-pct` 和 `--min-wall-delta-ms` 调整。启用 `--fail-on-regression` 后，墙钟判为 `slower` 或任一确定性计数上升都会返回 1。JSON 保留原始样本、统计量、分项计数和回归原因，便于复核。

## Test Isolation

- 使用测试构造器提供的隔离 `AW_HOME`、`CODEX_HOME`、`CLAUDE_CONFIG_DIR` 和 workspace。
- 各 workspace package（含 `process-runtime`、`plugin-core`、`agent-skill-eval`、`web-ui` 与 `cli`）的 Vitest 入口由统一进程树 wrapper 运行。正常结束、`SIGINT` 和 `SIGTERM` 会清理本次 wrapper 通过 PID 与 start identity 证实的进程树；清理期间再次收到中断信号时立即升级强制清理。只有确认清理成功时才返回标准信号退出码，清理无法验证时必须报告错误并以 `1` 退出。wrapper 自身被 `SIGKILL`、宿主崩溃或断电时不承诺清理。
- wrapper 为每次运行创建独立临时根，并将子进程的 `TMPDIR`、`TEMP`、`TMP` 指向它。临时根和这些变量指定的目录必须位于仓库树外，防止嵌套 `pnpm` 夹具向上发现 `pnpm-workspace.yaml`。用例的 `aw-test-isolation-*` 等临时目录都位于其中。成功、测试失败或中断后，确认进程树清理完成才整体删除；无法确认时保留并输出路径。各用例仍负责及时清理自己的目录，不扫描或删除其它运行的临时根。
- 普通 Windows 测试未提供原生 context 时，wrapper 使用已有系统进程身份检查和 `taskkill` 清理，不要求 Go 或候选 EXE。显式原生测试提供本次候选 context 时使用 Job；损坏或 unavailable 的显式 context 仍阻断。source 测试准备将当前架构候选接入 `cli`、`agent-skill-eval` 与 `process-runtime` 各自的依赖上下文，供生产入口解析，不让生产解析器读取测试 context。
- `cli` 与 `agent-skill-eval` 的 Vitest 配置通过 `server.deps.external` 将已构建的 `packages/process-runtime/dist/windows-job.js` 交由 Node 原生 ESM 加载，保留 `import.meta.resolve` 语义（同时保持 `index.js` 可被测试 spy），使源码测试从 workspace `process-runtime` 的 `optionalDependencies` 解析当前架构平台包；显式原生测试在完成同次 build 后，已构建产物与已安装产品各自通过嵌入其 `dist/process-runtime/` 的副本从自身 `optionalDependencies` 解析。
- 合成长驻 detached 测试子进程必须设置有界的自退出时限，防止测试宿主被强制终止后永久遗留；行为断言仍必须证明正常路径会在更短的既定期限内主动清理。
- 平台命令使用 fake native runner。默认 native guard 仅为 Codex/Claude 版本查询提供固定回复，并允许 Catalog fixture 所需的真实 Git、tar 命令；其它调用（包括其它客户端、未知命令和 Node 脚本入口）一律拒绝。需要真实受控子进程的底层测试必须显式注入 runner。
- POSIX 下 `scripts/test/run-vitest.mjs` 启动前会先预检 `ps` 进程表查询权限，禁 `ps` 沙箱直接以非零退出并跳过创建 `aw-test-run-*` 临时目录；若运行中途丧失 `ps` 权限导致收尾无法确认进程树清理，仍会报错并保留 `aw-test-run-*` 临时目录（Windows 需允许系统进程身份检查）。
- 测试结束后清理自己的临时目录和 mock。
- 不读取或改写真实 home、全局 native plugin 或真实项目配置。

## Completion Check

- 每个新增或修改的测试都能说明被保护的可观察风险。
- 同一风险由最低且足够真实的测试层负责，没有重复覆盖。
- 测试不读取或修改真实用户环境。
- 公开合同变化已同步架构说明和适用的插件作者 reference。
- 已运行 Validation Matrix 要求的命令和 `git diff --check`。
