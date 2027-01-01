# 持续集成（CI）规范

本文件面向仓库维护者，定义官方 GitHub Actions 持续集成管线的职责、触发机制、矩阵配置、普通集成测试与 Windows 插件测试分片规则、自动 Beta 验证复用与产物验证边界。本地测试执行参见 [测试指南](testing.md)，官方发版流水线参见 [官方发布与失败恢复指南](release.md)；面向第三方 Catalog 作者的 CI-First 两级工作流（`aw dev catalog init-ci` / `aw dev catalog publish ci`）参见 [Catalog 作者指南](../authoring/catalog.md) 与 [外部 Catalog 参考合同](../reference/catalog.md#publication-recovery)。

---

## 1. CI 职责与触发条件

官方 CI 管线分为日常集成验证与发布候选验证两类：

1. **Pull Request 与 main 分支集成（`ci.yml`）**：
   - **触发条件**：对 `main` 分支提交 PR，或向 `main` 分支推送。
   - **职责**：运行代码风格检查（Lint）、类型检查（TypeScript 类型检查包含在 `pnpm build` 中）、单元测试、集成测试、Check-only 源码类型合同测试、Dist 契约测试（`pnpm test:dist:contracts`）以及三操作系统插件矩阵测试。
2. **自动 Beta 触发（`beta.yml`）**：
   - 只有同一 main push 的精确 SHA 在 `ci.yml` 的全部必要检查成功后才调用 `beta.yml`。
   - 规划器复查该 SHA 仍为 main tip，分别比较 CLI 五包的规范化生产输入（包括原生源码、工具链和平台包生产逻辑）与 Catalog 完整生产内容。
   - 有变化的产品自动准备 beta，版本提交和源码 tag 只放在 `release-source/<product>/<version>` 分支，**`main` 分支绝不接收自动版本提交**。默认稳定版后从下一 patch beta 开始；显式修改稳定目标可指定 major/minor。
3. **发布候选验证（Release Candidate CI）**：
   - 触发条件：发布工作流启动时准备的候选分支或 tag。
   - 职责：在全量矩阵上执行完整验证，包括两架构真实 Windows 资格测试与六平台候选 smoke，成功后方准许进入发布步骤。

### 排查 CI 失败与读取完整日志

`pnpm ci:inspect --run <id> [--failed-logs] [--job <id>] [--out-dir <dir>] [--json]`

- 默认汇总当前仓库最新一次尝试的作业状态、排队与执行秒数、失败步骤。用 `--attempt <n>` 指定尝试，用 `--repo <owner/name>` 指定仓库。
- `--failed-logs` 显示各失败作业末尾 80 行（`--tail <n>` 可调）。运行中或排队的作业须等完成后再取日志。
- `pnpm ci:inspect --job <id>` 直接输出单个作业全文。加 `--out-dir <dir>` 可将所选作业的完整日志分别保存为 `job-<id>.log`。
- 脚本通过非 TTY 管道调用 `gh`，避开 PTY spinner 和 `rtk` 截断，自动携带 `--allow-escape-sequences`，清理控制序列并脱敏。程序读取单个 JSON 对象时用 `pnpm -s ci:inspect --run <id> --json`。
- 手工读取完整日志也须带该选项，例如 `gh api --allow-escape-sequences repos/{owner}/{repo}/actions/jobs/<id>/logs`。

---

## 2. 操作系统与环境矩阵

### 2.1 基础环境与普通测试 Runner

CI 覆盖三个主流操作系统平台，固定使用 Node 24（另有 Linux Node 22 兼容验证）：

- **Linux Node 22/24 单元测试**：`jobs['linux-tests']` 保留 `node: ['22', '24']` × `suite: [unit]` 共 2 个 runner，默认最多 4 workers：
  - **Unit 入口**：名称 `Linux x64 / Node <22|24> / unit`，保留前置 `pnpm build`（部分真实作者验证单测依赖已构建的 Core 导出和 CLI dist 合同），然后运行 package 单元测试（Node 22 运行完整 `pnpm test:unit`；Node 24 运行 `pnpm test:unit:without-eval` 并将 `@lesliechan721/agent-skill-eval test:unit` 卸载至 `Linux x64 / Node 24 / plugins`，同时保持本地根 `pnpm test:unit` 全量覆盖不变）、`test:workers`，随后运行 `test:types` 与 `pnpm check:static`（统一执行 `check:plugin-esm`、`check:plugin-skill-deps`、`check:cross-os-paths`、`check:orphan-src`、`check:repo-skills`、`check:secret-literals`、`check:web-ui-boundaries`、`check:github-workflows` 与 `check:test-wiring`）。
- **Linux Node 24 普通集成测试**：经 `jobs.platform`（调用共享 `.github/actions/platform-integration`）按历史耗时分为两个独立 runner（`Linux x64 / Node 24 / integration 1 of 2` 与 `2 of 2`），默认最多 4 workers；分片 1 完成后运行 `pnpm eval:role-boundary:verify`（离线零模型 `agent-subagent` 公开角色边界契约），分片 2 随后串行运行 integration 中的 `process-lifecycle` 测试并承接 `pnpm test:qualification:harness`（并发覆盖全部离线资格 harness 测试文件，`scripts/qualification/*.test.mjs`）。
- **macOS arm64 普通测试**：普通 integration 按历史耗时分为两个独立 runner，每片默认最多 3 workers；分片 2 随后串行运行 integration 中的 `process-lifecycle` 测试。
- **Linux 插件环境与 Node 22.12.0 兼容烟测**：普通 CI 在 Linux x64 上分别使用 Node 24 和最低支持版本 Node 22.12.0 运行全量插件合同。每个作业执行一次正式构建，并将构建出的 CLI 严格配置到 `PATH` 中；随后通过 `pnpm plugin:test:built` 运行已有 runner，不重复编译。`Linux x64 / Node 24 / plugins` 在插件合同后运行 `@lesliechan721/agent-skill-eval test:unit` 与一次 shipped Catalog User capability matrix（`node scripts/qualification/shipped-catalog-user.mjs`）；`Linux x64 / Node 22.12.0 / plugins` 承接精确最低版本兼容验证，在插件合同后复用本次构建追加运行 Core 公共导出合同 `pnpm --filter @lesliechan721/aw-plugin-core test:dist`、串行 `process-lifecycle`（`tests/integration`、`process-tree`、`process-lock` 与 `vitest-process-runtime-dependency`）及核心 CLI 集成烟测 `pnpm test:integration:node22-compat`（不再运行浮动 Node 22 全量集成）。
  - 改动 CI 矩阵或最低版本兼容代码时，使用精确的 `Node 22.12.0` 复跑该作业。若本机无法完整复跑，先提交 PR，待 Hosted CI 的 `Linux x64 / Node 22.12.0 / plugins` 作业通过后再合入 `main`。浮动 Node 22 单元测试不能证明最低版本兼容性。
- **矩阵复合 Action**：普通 CI 和 release candidate 的插件矩阵均调用共享的 `.github/actions/plugin-tests` 复合 action，默认使用 Node 24。普通 CI 不再对 6 个插件作业设 `max-parallel` 限流（改由 `ci.yml` 向 `windows-job.yml` 传入 `qualification-max-parallel: 1`，使整轮峰值恒定 `<= 20` 槽位；release candidate 与独立运行沿用默认 `qualification-max-parallel: 2`），release candidate 保持 5 个 Node 24 作业。两个矩阵均覆盖 Linux x64（默认 3 workers）、macOS arm64（默认 2 workers）和 Windows x64（普通 CI 显式 2 workers，release candidate 消费 `candidate-artifact-id` 时保持显式 1 worker）。Linux/macOS 普通测试及非 Windows 插件测试的默认并发可由仓库变量 `AW_TEST_WORKERS` 覆盖；普通 Windows 集成固定 2 workers、普通 Windows 插件固定 2 workers（分片 3 `eval_suite` 步骤显式 2 workers），不受该仓库变量覆盖；显式参数与串行约束优先。
- **原生打包 smoke**：macOS arm64 的插件 job 和 Windows 插件分片 2 在插件合同完成后运行 `pnpm test:smoke:pack:cli`，复用该 job 的 Node、构建产物与 Windows native context，并保留失败诊断。Linux 的打包 smoke 继续由 release delivery 执行；集成测试 job 不再串行等待打包测试。macOS 与 Windows 的 pack job 另行缓存 npm 的 `_cacache` 下载数据，并显式向 smoke 传入该缓存目录；安装 prefix 仍每次新建，不缓存已安装产物。

### 2.2 Windows 独立测试分片与长时任务

为应对 Windows 上文件系统与子进程创建耗时较高的特点，Windows CI 分别为**普通集成测试**与**插件测试**设计了两套独立的 Runner、分片算法与超时配置。九个普通源码测试 Windows job（`.github/actions/platform-integration` 与 `candidate-artifact-id == ''` 时的 `.github/actions/plugin-tests`）使用绑定 `native-tools/windows-job/**`、`packages/cli/package.json` 与两个平台包 `package.json` 的精确键控 `actions/cache@v6`（无 `restore-keys`）缓存 `.native/windows-job`：缓存命中时跳过 `setup-go` 与 `native:windows-job:build`，直接执行 `pnpm native:windows-job:pack`（实时校验 Go 源码摘要、`goVersion`、PE machine 与 SHA-256 并重新打包核验）；未命中或校验失败时清空 `.native/windows-job` 并回退 `setup-go`（`cache: false`）与隔离临时 Go 缓存洁净重建。正式原生资格（`windows-job.yml`）与发布候选（`release-candidate.yml`）严禁启用该缓存，始终洁净编译。

#### 2.2.1 Windows 普通集成测试六路分片（Vitest Runner）

- **Job 名称**：`win32 x64 / Node 24 / integration 1 of 6` 至 `6 of 6`。
- **工作目录**：`packages/cli`。
- **执行命令**：
  ```bash
  node ../../scripts/test/run-vitest.mjs run --project integration tests/integration --config vitest.integration-shard.config.ts --shard "<index>/6"
  ```
- **并发与 Runner**：采用六个独立的 Vitest runner，普通 CI 使用固定 2 workers（不受仓库变量覆盖）。普通平台集成步骤由 `.github/actions/platform-integration` 共享，Windows 最后一片的 process-lifecycle、command-runtime-config 仍串行。整轮 CI 峰值恒定为 20 个槽位（Linux 单元测试 2、跨平台集成 10［Linux 2 + macOS 2 + Windows 6］、插件 6、release delivery 1、Windows 原生资格经 `qualification-max-parallel: 1` 串行占 1）。
- **完整互斥校验入口**：
  在 `packages/cli` 目录下执行：
  ```bash
  node ../../scripts/test/run-vitest.mjs list --project integration tests/integration --config vitest.integration-shard.config.ts --shard "<index>/6" --json
  ```
  **必须使用 `list --shard --json` 检查，严禁使用 `list --filesOnly`**。
- **分片 6 附加任务**：
  除集成测试外，分片 6 额外承接串行 `process-lifecycle` 测试（`node ../../scripts/test/run-vitest.mjs run --project process-lifecycle --pool=forks --maxWorkers=1 --no-file-parallelism tests/integration tests/unit/process-lock.test.ts tests/unit/test-command-diagnostics.test.ts`），覆盖进程锁单测与诊断回归，并运行 `tests/unit/command-runtime-config.test.ts`。
- **作业超时**：该集成测试 Job 超时上限设置为 60 分钟。
- **默认用例超时**：`packages/cli/vitest.config.ts` 仅为 Windows `integration` 项目设置 `30_000ms` 默认 `testTimeout` 余量（吸收 Windows runner 偶发数秒级 I/O 与进程创建抖动）；其它项目与 Linux/macOS 保持 `15_000ms`，显式声明超时（如 publisher 历史用例 60s/90s）仍以各自配置为准。

#### 普通集成测试的耗时分配

Linux 两片、macOS 两片与 Windows 六片均使用 `packages/cli/scripts/integration-sequencer.mjs`。它从 Vitest 实际发现的文件出发，按对应平台的历史耗时从长到短，把下一文件交给当前预计耗时最短的分片；相同耗时按相对路径排序，分配不依赖本地 Vitest cache。

`packages/cli/scripts/integration-durations.json` 保存 CI 文件级测试耗时（秒）与来源 run。新增或重命名的文件使用该平台历史耗时的中位数，已删除文件的记录不参与测试发现。通过 `node packages/cli/scripts/refresh-integration-durations.mjs --help` 从 3–5 次完整成功的 CI attempt 刷新数据并核对来源。

可选的 `shardInitialSeconds[平台][分片总数]` 按分片编号从 1 开始依次预留串行尾段的等效文件秒。缺少对应配置时各片从零开始。分片总数使用正整数键，数组长度必须与键一致，每项必须是有限非负数。平台、键或数组无效时，分片和刷新都会报错。刷新脚本保留初值，报告中的分片总秒数与比值计入预留量。

初值按尾段预计墙钟秒数乘以普通集成测试的有效 worker 并发估算，依据 5 轮完整成功 CI（`50975777797@1`、`50983232682@1`、`50987893171@1`、`51065849417@1`、`51259665834@1`）规范化中位实测核定：Windows 第 6 片尾段 `process-lifecycle`（`25.8s`）与 `command-runtime-config`（`5.9s`）合计 `31.7s`，按 2 workers 有效并发约 `1.88` 预留 `60`；macOS 第 2 片尾段 `process-lifecycle`（含启动 `12.5s`），按 3 workers 有效并发约 `2.70` 预留 `35`；Linux 分片 1 的 `role-boundary`（`55.5s`）按 4 workers 预留 `220`，Linux 分片 2 承接 `process-lifecycle`（`8.3s`）与 `test:qualification:harness`（`45.3s`）合计 `53.6s`，按 4 workers 预留 `215`。其他片为零。这些预算固定在耗时表中，覆盖 `AW_TEST_WORKERS` 不会自动换算。调整时应核对完整 CI 作业的尾段耗时与实际并发。

Linux 与 macOS 使用相同分片命令（`<index>/2`），job 名分别为 `Linux x64 / Node 24 / integration 1 of 2`、`2 of 2` 与 `darwin arm64 / Node 24 / integration 1 of 2`、`2 of 2`。Windows 分片 6、Linux 分片 2 与 macOS 分片 2 的串行生命周期步骤不参与普通 integration 分片。插件测试仍采用下面的独立算法。

CI 显式设置 `AW_TEST_SHARD_PLATFORM` 为 `win32`、`darwin` 或 `linux`；本地未设置时使用宿主平台。跨平台检查分配时可显式选择对应 profile，这只检查分配，不能代替该平台实际测试。自定义 sequencer 只允许 `--project integration`；不指定分片 config 的本地完整测试入口保持原行为。

更新分片后，对每个平台运行全部 `list --shard --json`，核对各片文件集合互斥、并集等于未分片发现的集合。Vitest 3.2.4 在 `list` 收集阶段抛出未处理错误（如非法平台或项目）时会静默退出 `0` 且输出空 stdout，`scripts/test/run-vitest.mjs` 复用 Vitest `parseCLI` 识别 `list` 调用（含前置选项与 stdout/文件 `--json` 语义），对此 fail-closed 转非零退出并校验标准输出 `--json` 为有效 JSON 数组；调用方仍应核对完整互斥与并集。`pnpm test:workers` 另用真实 Vitest fixture 验证这一边界，包括耗时表中不存在的 `.tsx` 文件以及非法平台/项目的非零拦截。

#### 2.2.2 Windows 插件测试三路分片（Node File Shard）

- **Job 名称**：`Windows x64 / Node 24 / plugins 1 of 3`、`2 of 3`、`3 of 3`。
- **复合 Action**：调用 `.github/actions/plugin-tests/action.yml`。
- **执行命令**（普通源码 CI 使用 `--test-concurrency 2`，release candidate 消费 `candidate-artifact-id` 时保持 `--test-concurrency 1`）：
  ```bash
  pnpm plugin:test:built --all --test-concurrency 2 --test-shard "$env:TEST_SHARD" --test-shard-profile windows-ci --native-mode source-candidate --native-context "$env:RUNNER_TEMP/aw-native-context.json"
  ```
- **分片分配算法**：
  默认 `--test-shard` 沿用 Node 的文件相对路径排序、轮流分配规则，由测试入口先分片，再划分目标平台无关和平台相关批次，不拆分单个文件。Windows CI 显式使用 `--test-shard-profile windows-ci`，按历史耗时对少量插件的三个 Node 片做置换；同一插件的所有目标平台与 native/portable backend 使用同一映射。该 profile 只接受 `--all` 和 `<index>/3`，无效组合在准备插件前失败。
  映射及来源 run 位于 `packages/cli/scripts/test-plugin-scripts.ts` 的 `WINDOWS_CI_NODE_TEST_SHARDS`；未列入的插件保持原片号。新增或重命名文件仍由 runner 自动纳入三片覆盖，不依赖文件 allowlist。`AW_PLUGIN_TEST` 的 `shard` 表示 CI 片号，`nodeShard` 表示 profile 生效后的 Node 片号；默认模式不增加后者。
  更新映射时按完整真实 runner 的每插件、每目标耗时测算（见[排查 CI 失败与读取完整日志](#排查-ci-失败与读取完整日志)），依据入口文件的 dequeue 间隔计算目标平台无关去重的预期收益，并同时计入分片 2 的 `pack_smoke` 与分片 3 的 `eval_suite` 耗时；不能把共享 fixture 中的叶子测试位置当成入口文件。映射注释中的预估不是端到端壁钟。目标平台无关声明、运行时隔离及保留原生后端的规则见[测试指南](testing.md#插件测试与-native-mode)。真实 runner 回归检查各片并集、互斥、平台与 backend 完整性和失败传播；所有三个 CI 分片均属于发布前的必要检查项。
- **分片 1 附加任务**：分片 1 额外承接真实文件占用与跨卷移动资格测试。
- **分片 2 打包任务**：插件测试完成后运行 Windows x64 的 `pnpm test:smoke:pack:cli`，保留当前 source-candidate helper 和 native context。
- **分片 3 Eval 套件**：插件测试完成后复用当前 source-candidate helper、native context 与 `pnpm build` 产物，在步骤级 `AW_TEST_WORKERS=2` 下运行 `pnpm --filter @lesliechan721/agent-skill-eval test:unit && pnpm --filter @lesliechan721/agent-skill-eval test:dist`。
- **作业超时与诊断**：
  插件 Job 超时上限设置为 90 分钟（此为故障观察上限，非正常等待时长）。
  每个分片均启用命令阶段耗时、PowerShell 调用次数、累计耗时及最大耗时诊断。
  真实 30 分钟长时资格用例保持显式触发，不混入普通 CI 阻塞流水线。

---

## 3. 自动 Beta 验证复用与检查同步机制

为避免在发布自动 Beta 时无谓重复耗时极长的全量源码验证，系统支持安全的 CI 验证复用机制：

### 3.1 复用证据与门禁条件

自动 Beta 的源码 tag 是 annotated tag，message 以 `Automatic beta` 开头，并包含 `AW-CI: <run-id>/<attempt>` 标记：

1. **同仓库与同 SHA**：候选发布查询同一 main SHA 的该次运行，验证运行记录确属于同仓库 `ci.yml` 的 main push，且 SHA 等于已验证的候选 main 来源。
2. **精确 Attempt 与全部必要 Job 成功**：核验该次 attempt 的全部必要 CI jobs 均为 `completed` 且 `success`（此时 main 的 beta job 本身可以仍在运行）。
3. **跳过的耗时步骤**：仅在上述条件全部严格满足时，省去重复的 `release:verify:cli|catalog` 及 Go 可复现构建。
4. **保留的候选验证**：精确候选仍必须正式 build，并必须通过六种 OS/CPU 及最低 Node 版本的候选产物 smoke。
5. **回退至全量验证**：手动候选、稳定版、证据记录缺失、必要检查失败或缺失、以及 GitHub API 查询失败时，一律执行所选产品的完整 release verify。

### 3.2 检查清单同步与 API 容错

- **Job 名称硬性同步**：CI job 名称发生变更时，**必须同步更新 `scripts/release/actions-inspection.mjs` 中的必要检查列表**和 `scripts/release/source-candidate.test.mjs` 中对应的验证。`scripts/release/actions-inspection.test.mjs` 解析 `ci.yml` 和 `windows-job.yml`，展开矩阵并逐项核对必要检查名。发布检查要求 `Linux x64 / Node 24 / release delivery` 和 `Linux x64 / Node 24 / release native evidence` 两项成功。缺少任一项（包括只有旧 `release verification` 的 main CI 证据）均安全回退至完整验证。`native-windows-job / qualified` 由 `release native evidence` 对整个 reusable workflow 的成功依赖与同次 `windows-job-qualified` 制品校验传递保护，不重复列为独立必要项；当前完整普通 CI 的 24 个非跳过作业对应 23 个显式必要检查。首次自动 Beta 的 `reuse_main_ci` 仅限 `push` 事件；显式恢复校验历史候选验证复用时（`canReuseCandidateVerification`）允许在 `workflow_dispatch` 下按同一 `AW-CI` 注解 tag 复核这 23 项 main CI 检查。
- **候选验证作业清单同步**：`.github/workflows/release-candidate.yml` 的 13 个候选验证作业名（`candidate / prepare`、6 个 `candidate / <os> <arch> / Node 24 candidate smoke`、`candidate / Linux x64 / Node 22.12.0 minimum candidate smoke` 与 CLI 的 5 项 `candidate / ... / plugins*`）集中定义在 `scripts/release/actions-inspection.mjs`，并由 `scripts/release/actions-inspection.test.mjs` 结构化解析工作流 YAML 校验同步。工作流改名时必须同步更新常量，否则 fail-closed 回退全量验证矩阵。
- **历史快照 Transport 校验**：自动 Beta 比较 Catalog 时，当前候选执行完整校验；历史基线快照只执行 transport 校验（检查快照布局、摘要与 marketplace 投影），不按当前插件合同重新校验旧插件。历史快照无法读取或完整性校验失败时，按生产内容有变化选择新版本。

---

## 4. 发布候选验证与跨平台 Smoke

CI 的 Linux Node 24 发布验证分为两个独立必要检查：

- **release delivery**：无需等待 Windows Job，按顺序执行 `release:verify:delivery`、`test:perf:gate`、`test:smoke:cli:after-delivery`、`test:smoke:bootstrap:catalog` 和 `release:verify:publish`。`delivery` 负责一次正式 strict Catalog build、dist contract 和 build smoke，后续步骤复用该构建，保留完整 Git 历史及失败诊断。CLI 的 fetch smoke 已包含 Catalog publish smoke。
- **release native evidence**：只等待 `native-windows-job` 成功；下载本次的 `windows-job-qualified`，使用 `readCandidate` 与 `assertWindowsJobCandidateEvidence` 校验候选、可复现报告及真实 Windows x64、arm64 资格证据，不重新 build。
- 自动 Beta 必须等待上述两项、原生候选工作流与其余普通 CI 检查全部成功。

`windows-job.yml` 在 Linux candidate job 中构建固定工具链候选及可复现报告，并另行构建 `process-runtime`、`plugin-core`、`agent-skill-eval` dist 和 `agent-subagent` 的命令运行时。后者通过独立 `windows-job-qualification-runtime` 制品交给两架构资格 runner；它们检出候选的精确源码 SHA、保留 `pnpm install --frozen-lockfile`、固定 Go 版本校验和 `go test ./...`，无需再执行全量 `pnpm build`。arm64 通过 `npm_config_store_dir` 将 pnpm store 固定在 Runner 临时目录、可卸载 VHD 之外，使 `setup-node` 缓存恢复、跨卷依赖安装与卸载后的缓存保存共用同一 store；x64 保持默认 store。

`qualified` 按候选输出的精确 `source-sha` 检出源码，在工作树外的 Runner 临时目录中只合并 `windows-job-candidate` 和两架构的正式资格报告。上传前依次调用 `readCandidate` 和 `assertWindowsJobCandidateEvidence` 校验候选、可复现报告及两架构通过证据，全部通过后才打包上传 `windows-job-qualified`。辅助运行时不进入正式发布制品。

正式发布候选的验证仍保留以下门禁：

- **跨平台 Smoke 消费同一候选与恢复矩阵复用**：六种 OS/CPU（Linux x64、Linux arm64、macOS x64、macOS arm64、Windows x64、Windows arm64）的 Node 24 smoke 和精确 Node 22.12.0 最低版本 smoke 消费同一恢复包，绝不重新编译源码。在显式恢复（`repair-cli`、`repair-cli-tag`、`resume`）或重跑命中已保存的不可变恢复包时，若受信任历史 Run（持有本候选未过期 `initial`/`final` 归档）中存在单次已完成 attempt（排除当前进行中 attempt）全量通过 `prepare`、全部 7 项候选 smoke 及（CLI 产品的）5 项 `plugins*` 或已核验的 `AW-CI` 23 项 main CI 检查，`inspect` 输出 `recovery_verified=true`；`prepare` 仍强制下载并校验归档 SHA-256 摘要，随后跳过重复的 `plugin-tests`、`smoke` 与 `minimum-node` 作业。任一检查缺失、未成功或 GitHub API 报错时 `recovery_verified` 均为 `false` 并回退执行完整验证矩阵。
- **安装入口版本校验**：通过已安装的 `aw` shim 执行 `--version --json`，核验输出协议版本、`command: version`、`status: success` 和 `data.version` 与候选包版本一致；不解析默认英文文本。
- **Fake 边界**：fake native runner 的 Catalog smoke 仅用于确定性参数接线测试，**绝不能冒充真实 Codex/Claude 已通过 qualification**。任一门禁未通过就不准许发布。

---

## 5. 门禁、生成物边界与测试诊断规范

### 5.1 严格要求门禁（Strict Requirements）

- 官方 CI 的 `pnpm build` 必须启用 `--strict-requirements` 语义，若插件声明了当前宿主不支持的 capability，立即阻断构建。`release:verify:catalog:core` 通过此官方 build 覆盖 strict 门禁。
- 第三方公开 `aw dev catalog build` 默认仅提供 advisory 建议，不作强阻断。

### 5.2 构建生成物与 Check-Only 源码合同测试

维护者必须严格区分**构建生成物**与**纳管源码合同**的生命周期边界：

- **构建生成物（`dist/` 与 `packages/cli/plugins-dist/`）**：
  - 这两个目录是工程构建产物，已在 `.gitignore` 中明确忽略，**绝对禁止手工修改，也绝对禁止提交到 Git 源码中**。
  - 普通 CI 在运行测试与验证前，通过 `pnpm build` 命令清理并重新生成这些目录。只消费原生证据的 `release native evidence` 不需要 build；Windows Job 资格恢复上文规定的专用运行时制品。
- **Check-Only 纳管源码合同测试与准确命令**：
  - 项目中由脚本生成的 TypeScript 类型定义、JSON Schema 与交付规范属于纳管源码（如 `packages/plugin-core/scripts/generate-manifest-types.mjs` 生成的 manifest 类型）。
  - 这些文件必须通过 Check-Only 模式验证，确保提交的源码类型与生成器定义严格一致。
  - **准确执行上下文**：脚本 `generate:check` 仅定义在 `packages/plugin-core/package.json` 中，根 `package.json` 没有该 script。维护者执行时必须指定包上下文：
    ```bash
    # 从仓库根目录执行：
    pnpm --filter @lesliechan721/aw-plugin-core run generate:check

    # 或在包目录执行：
    cd packages/plugin-core && pnpm run generate:check
    ```
    底层执行命令为 `node scripts/generate-manifest-types.mjs --check`。
  - **CI 严禁自动改写受检源码文件**：若开发者修改了源定义但未在本地重新运行生成脚本并提交更新后的纳管代码，Check-Only 测试将直接失败报错。
- **Dist 契约测试真实命令**：
  验证构建后 dist 制品与对外公开契约一致性的正式测试命令是：
  ```bash
  pnpm test:dist:contracts
  ```
  该命令对 `@lesliechan721/agent-skill-eval`（含全仓 `plugins/*/skills/*/evals/*.json` 中全部 `aw.eval-suite.v1` 套件的无告警校验与跨套件唯一性检查）、`@lesliechan721/aw-plugin-core` 和 `@lesliechan721/aw` 分别运行 `test:dist`，并执行 `test:smoke:build`。

### 5.3 CI 诊断目录与脱敏收集

- Windows Job 的 x64/arm64 资格步骤成功时上传正式制品 `windows-job-qualification-<arch>`，失败时仅上传独立诊断制品 `windows-job-qualification-failure-<arch>-attempt-<attempt>`，避免重跑时误选旧失败报告。成功时缺失报告会使上传失败，失败时缺失报告只发出警告，保留原始错误。两类上传均先于 arm64 临时卷卸载。arm64 准备临时固定卷时复制工作树而不复制 `.git`；卸载与删除 VHDX 使用有界退避重试，最终未成功仍使资格作业失败。跨卷结果读取与导出使用独立错误码，日志只记录退出码、受限状态与错误码、正文匹配和消费结果，不保存原始 stdout/stderr、正文或路径。

- CI 为 Publisher 与外部 npm 安装诊断提供 `AW_TEST_DIAGNOSTICS_DIR`。
- 测试在删除临时现场前向该目录保存脱敏 JSON；失败 job 只上传 `publisher/` 和 `npm/` 下的 JSON，保留 7 天。诊断不包含完整环境变量或原始 npm debug 日志。

### 5.4 性能阶段与时序诊断

- 恢复性能诊断通过 debug logger 发出 `performance:stage`，记录 `recovery.plan`、`recovery.lock.wait`、`recovery.locked.demand`、`recovery.locked.recheck`、`recovery.child.plan`、`recovery.child.execute` 和 `recovery.status` 的开始、成功/失败及耗时。
- **时序诊断（`AW_TEST_TIMING`）**：
  CI 通过 `AW_TEST_TIMING` 记录 `commandSequence` 时序诊断。注意：嵌套 stage 的耗时不可直接简单相加（因为包含等待与并发阶段，累计值不等于实际 wall-clock 耗时）。
  独立 CLI 子用例另外记录 `AW_TEST_CHILD_TIMING` 的 spawn、进入子用例、CLI/renderer 阶段和 exit/close。父进程最多转发64条选定阶段元数据，标记父、子及实际执行进程 PID；不复制参数、路径、receipt 正文或错误正文。父级 `elapsedMs` 与子级 `childElapsedMs` 分别使用各自进程的单调时钟起点，不能直接相减；使用接收顺序和阶段耗时区分加载、执行及退出收尾。原 receipt 捕获、行为断言和测试截止保持。
  独立 CLI 夹具在 discovery 调用边界隔离宿主 App 查询，保留真实 PATH CLI 身份、版本探测、管理命令和进程审计。仅设置后备 query runner 不足以隔离该查询，因为 CLI 会显式传入 runner；child 的受控预检覆盖这个边界，不启动宿主系统查询。
- 精确依赖移除与配置运行时同步用例使用 `AW_TEST_TIMING` 分别记录 fixture、命令、renderer 及恢复阶段；测试结束时报告尚未完成的已跟踪阶段。精确移除及 provider 切换用例在 Windows 使用 60 秒预算，配置运行时同步用例使用 30 秒预算，其它平台分别保留 30 秒与 15 秒。预算覆盖用例中的完整准备与执行，不替代阶段计时或性能门禁。

## 6. 无认证 Native 客户端资格

[`native-platform-qualification.yml`](../../.github/workflows/native-platform-qualification.yml) 是独立的每周非阻塞定时巡检与按需手动工作流，不属于普通 PR 更新、自动 Beta 或发布通过门禁。除在 Actions 手动选择固定客户端或 `all` 触发外，工作流每周日 UTC 02:00（北京时间周日 10:00，`schedule: - cron: '0 2 * * 0'`）在默认分支自动运行完整组件巡检，等价于 `client=all`、`hosts=all`、`component_matrix=true`（触发 `native-windows-job`、`candidate` 与 15 个并行资格作业，不重复启动独立 `interface-probes` 作业）。工作流保持只读权限（`contents: read`、`actions: read`），异常仅通过 GitHub Actions 默认通知感知，不申请自动建 Issue 等额外写权限。首次工作流尚未进入默认分支时，也可手动给 PR 添加 `native-qualification` 标签运行全部客户端。只有本次添加该标签才触发，普通 PR 更新不触发；`native-qualification-copilot` 标签在相同六环境中只验证 Copilot，用于定向修复验证，不代表其他客户端重验。重跑使用 Actions 的 rerun 或重新添加对应标签。

运行客户端资格矩阵时，每次都在自己的 runner 上构建 Windows helper，验证 x64 和 arm64，再上传供本次运行使用的制品。同一分支的全客户端验证和 Antigravity 专项可以同时执行这些步骤。候选制品就绪后，`qualify-posix` 中选中的 Linux、macOS 宿主立即具备启动条件，不等待 Windows helper；`qualify-windows` 还必须等待本次 Windows helper 资格作业结束并校验其制品。两组恢复同一候选，使用共享 composite action 执行宿主检查。实际启动时间取决于 GitHub runner 可用量；各宿主的失败互不取消，不取消同一分支的其他运行。只有实际运行成功的精确单元才构成证据，工作流文件存在不表示矩阵已通过。手动运行可用 `hosts=windows-x64-and-macos-x64` 选择 Windows x64 和 macOS x64，或用 `hosts=windows-x64-and-arm64` 复测两种 Windows 架构。默认 `all` 与原有 PR 标签按各自原矩阵执行。

常规 CI 和资格候选都检查本次构建的完整官方 Catalog，覆盖八个目标的 User、Project 范围，分别核对静态 Skill 以及 `agent-subagent`、`agent-explore`、`agent-advisor`、`agent-orchestrate`、`dev-workflow` 五个含动态或跨插件片段绑定插件的 Skill 与主会话 Instruction（均无原生角色，其中 `agent-orchestrate` 与 `dev-workflow` 核对其源码目录下全部 Skill 且无主会话 Instruction；Codex Project 仍验证其作用域下无 `agent` 补足产物）。检查还对官方插件的静态 Skill 目录和动态渲染或片段绑定后物化的 Skill 目录运行 `checkSkill()` 静态包校验。该检查以固定的 CLI 发现数据驱动生产 renderer 和组件准备；代表性纯静态多模式插件（`agent-content-toolkit`）的额外投影和 generic 公开安装读取正文与调用字段。Claude、Pi、OpenCode 的已安装 Skill 调用行为由各自的真实探针验证。[Catalog 检查](../../scripts/qualification/shipped-catalog-user.mjs) · [调用实测](../../scripts/qualification/evidence/native-manual-skill-invocation-2026-11-20.json)

手动运行选中 `component_matrix=true`，或给 PR 添加 `native-qualification-components` 标签，可在 `all` 的真实客户端资格中追加单组件、混合包和第一方安装检查。各检查使用独立临时 HOME 与本地 Catalog，断言安装回执、作用域、实际文件、无变化同步、更新、移除和重装。generic 还核对外来文件冲突及零产物，并在 Ubuntu x64 通过公开入口安装全部官方插件。候选目录资格同时检查官方动态插件的 Skill、两套消费者的主会话 Instruction（generic 省略）及无专用原生角色。Antigravity 通过 `client=antigravity-user-public` 加同一开关，在专用的六宿主资格中检查两个作用域。也可选择单一客户端以单独复验。[公共组件资格](../../scripts/qualification/native-platform-public-components.mjs) · [工作流](../../.github/workflows/native-platform-qualification.yml)

完整组件资格（每周日 UTC 02:00 定时 `schedule`、`all` 加 `component_matrix=true`，或标签 `native-qualification-components`）在 POSIX 宿主上并行运行 2 组（四台 POSIX 宿主合计 8 组），在 Windows 宿主上并行运行 3 组（两台 Windows 宿主合计 6 组），加上 `qualify-ubuntu-extras` 在 Ubuntu x64 独立承担的 generic 附加组件资格，全部宿主合计 15 个并行资格作业（另加 `candidate` 与可复用 `native-windows-job`；不重复启动独立 `interface-probes`，由 Ubuntu x64 `pi,claude` 组内嵌非阻塞接口观察覆盖）。每组内部独立的资格操作共用并发池：macOS arm64、Windows 与 `qualify-ubuntu-extras` 默认 2 路，Linux 常规组默认 3 路，`macos-15-intel` 多客户端分组默认 1 路；通过环境变量 `AW_QUALIFICATION_CONCURRENCY` 或手动输入 `qualification_concurrency=1|2|3` 可覆盖。合成矩阵共用组级临时作者环境与模板，采用批量安装与「1 单包 + 剩余批量」移除并逐插件核验全部文件与外来保护。

| 分组 | 每台宿主的制品 | 宿主相关检查 |
| --- | --- | --- |
| POSIX `pi,claude` | `native-qualification-<runner>` | 承接 `--mixed-native-aw`、非 Ubuntu 宿主的本机 generic 组件矩阵，以及 Ubuntu x64 单独上传的接口观察。 |
| POSIX `copilot,codex,grok,opencode` | `native-qualification-<runner>-copilot-codex-grok-opencode` | Grok 在缺少固定发行包的 macOS x64 记录为 `excluded`。 |
| Windows `pi,claude` | `native-qualification-<runner>` | 承接 `--mixed-native-aw` 与本机 generic 组件矩阵。 |
| Windows `codex,opencode` | `native-qualification-<runner>-codex-opencode` | 独立运行 Codex 与 OpenCode 资格矩阵。 |
| Windows `copilot,grok` | `native-qualification-<runner>-copilot-grok` | Grok 在缺少固定发行包的 Windows arm64 记录为 `excluded`。 |
| Ubuntu x64 generic 附加检查 | `native-qualification-ubuntu-24.04-generic` | 独立作业输出 `generic-components.json`、`generic-shipped.json`、`generic-project-inheritance.json`。仅完整组件资格且包含 Ubuntu x64 时运行。 |

从同一次 Actions 运行读取每台宿主各分组（POSIX 两组、Windows 三组）的 `report.json`、对应作业结果。Ubuntu x64 的完整组件资格还要求独立附加作业通过、三份组件报告齐全；该作业不生成主客户端 `report.json`，直接查看组件报告与步骤结果。各组报告在成功或失败后均上传，失败不取消其他组；只有实际成功的必需单元才构成通过。只选一个客户端或关闭组件矩阵时，每台宿主仍使用一个 `native-qualification-<runner>` 制品。接口观察仍由原 Ubuntu x64 客户端组单独上传，接口专项保留自己的报告。

Linux 的公开 CLI 生命周期和组件资格在启动受管插件脚本时，把本次外层 AW 的标记传给脚本的隔离环境。脚本 runner 同时生成自己的标记并管理自己的进程组。若调用已经带有另一份外层标记，资格工具会在启动前报错。组件报告用 `pluginScriptSupervision` 记录这项测试条件。观察器逐次检查标记和退出情况，当前归属无法确认时保留失败。[资格预加载器](../../scripts/qualification/native-platform-public-plugin-marker.mjs)

组件资格要求 v2 回执属于本次公开命令，并且状态符合公开退出码。`commandFailures` 保留最多 16 条失败，包含实际取得的退出和清理信息。POSIX 进程观察器会将外层 AW 正常退出时仍存活的后代判为清理失败。有观察记录时，报告附上首末快照、按 PID 和启动时间匹配的进程名、行形态和身份确认。AW 返回失败回执，或 AW 写完回执后外层清理失败时，`awReceipt` 保留受控的状态、诊断和已知夹具的目标结果。`scope` 和 `context` 分别记录命令适用的安装范围与请求上下文。`target.set` 写个人偏好，Catalog 来源命令没有插件安装范围。独立 Catalog 插件各自保留失败及已知夹具名称。[公开 CLI 退出码](../reference/cli.md#3-状态与进程退出码) · [公共组件资格](../../scripts/qualification/native-platform-public-components.mjs)

Windows 的 Copilot 和 Antigravity 组件资格在每个隔离环境第一次执行 `target set` 时记录实际探测命令的退出码、超时和清理状态。各宿主在 `target set` 失败时，从本次 AW 回执保存当前目标平台的可用性分类及固定原因码。Windows 还记录本次版本和帮助查询的有限样本。macOS 的 Claude Project 组件矩阵移除包含 `matrix/hook-only` 或 `matrix/single-hook` 的命令（对应剩余批量移除）失败时，会保留本次移除已执行的原生操作类别和已知清理原因。Windows Codex Project 的官方候选或合成矩阵（`pluginIds` 非空，涵盖批量安装与单包重装）安装，以及 User 合成矩阵中包含 `matrix/single-hook` 的安装（批量安装）失败时，`nativeCommandTrace` 记录同一次安装中经托管运行器完成的版本查询、列表查询和固定系统 PowerShell 查询，以及实际取得的耗时、退出码、超时和清理状态。Windows Copilot User 合成矩阵中包含 `matrix/single-skill` 的移除（批量剩余移除，包括原命令退出 0 而后置文件验证失败）与 User 候选批装中 `aw-skill-eval-runner` 的部署，记录有限的实际清单查询与安装或卸载等固定操作类别，含晚到的失败样本；不保留参数正文或私有路径。跟踪文件每次相关命令独立，只有受控元数据进入报告。预加载器未取得记录时保留采样状态，后续命令独立运行。公开组件套件在取得并发槽位后到完成及清理结束记录实际 `elapsedMs`，成功、失败均保留。`operationPlanStale` 有细分原因时，报告保留既有的受控分类。[公开组件资格](../../scripts/qualification/native-platform-public-components.mjs)

跨范围依赖资格在隔离环境先为 User 安装官方 `agent-skill-toolkit` 与其依赖，再为 Project 安装 `aw-development-toolkit`。检查项目首次安装完成、两项依赖的全部个人技能文件保持原样、公开项目目录只包含根插件应交付的技能、独立状态就绪及再次同步零写入。Antigravity 另核对根插件的实际目录短名。Grok 再用一条命令显式安装两个项目包，检查二者都已落盘。仅撤销这两项需求后，按根查询应指出两项待清理依赖。一次普通同步应移除两份项目副本，并保留个人和项目根原有的技能文件。[跨范围资格](../../scripts/qualification/native-platform-public-catalog.mjs)

Pi 的成对安装回归在干净 User 和已信任 Project 中，把只含 Instruction 的扩展和依赖它的单 Agent 包放进同一条公开 `plugin install`。检查两次独立发布及原生登记都已确认，Pi 设置各有一个对应路径。随后读回两个文件、执行无变化 `sync`，并核对包内容和设置的文件标识、修改时间及摘要。

原生移除资格逐个检查当前需求、实际文件和外来控制文件。同一份回执确认共享包已停用并保留时，资格还核对原生目标与 neutral 目录均未启用、包目录摘要及每份幸存文件的字节。Codex 的作用域专属角色仍须移除。[移除资格](../../scripts/qualification/native-platform-public-removal.mjs)

跨系统耗时使用独立工作流。可对同仓 PR 添加 `plugin-install-performance` 标签，或手动运行（`workflow_dispatch` 支持可选 `baseline_ref` 覆盖基准分支/提交、`scenarios` 逗号分隔覆写场景列表与 `include_opencode` 开关；PR 触发默认取 `github.event.pull_request.base.sha`，手动触发默认取 `main`）。工作流在同一 runner 上分别检出并构建基线臂与候选臂（两臂构建摘要必须不同，绝不就地篡改源码开关），在同一冻结 Catalog 与同一批固定真实客户端下执行 5 轮交错配对实测：Linux 在固定 Catalog 就绪后开始测量，Windows 等本次 Windows Job helper 通过资格后为两臂准备同一已验证 helper 再开始。默认覆盖 3×4 `install`（`human-content`、`frontend-design`、`browser-use` 安装到 Claude、Pi、Codex 和 generic，逐轮核对 12 个目标）、配对 `config-apply`（`agent-subagent` 的 `budgetProfile` 在 Claude 与 Codex 上应用并核对配置摘要与落盘）与无变更 `sync-noop`（逐项核对 `no-op` 且 `changes` 全为 `none`），并支持按需启用含动态渲染器与跨插件片段的 `dynamic-sync-noop`（`agent-subagent` + `agent-advisor`）、`--include-opencode` 及 `--plan-only` 离线规划校验。公开 `summary.json` 与 `preflight.json` 聚合按宿主、阶段与操作类别脱敏统计（`operationBreakdown`、`operationBreakdownByTarget`、`stageBreakdown`、`windowsPowerShellStarts` 与 `writeConcurrencyWaitMs`），严禁写入原始参数、密钥或私密路径。各宿主的样本及失败记录上传为 `plugin-install-performance-<runner>`。常规 CI 与发布流程均独立于这项显式资格。[安装性能工作流](../../.github/workflows/plugin-install-performance.yml)

Linux 和 Windows 运行 `all` 时，在包含 Claude 和 Pi 的作业中传入 `--mixed-native-aw`。该场景复用这两个固定入口，另建一份共用的临时 HOME、AW_HOME 和 Catalog。单条公开 `aw plugin install` 以两个 `--target` 执行同一个 User 插件，要求两个原生登记都在 v2 回执中确认应用。随后重新读取公开 status、两端在工作目录和 neutral 目录的原生登记与版本，并逐字节核对实际 Skill。资格沿用每条公开命令的 60 秒时限和已准备的 Windows Job helper。报告的 `mixedPublicAw` 记录检查、失败原因和清理，任一必需检查失败均影响作业结果。Managed trace 为两个客户端记录原生写入及有限清单查询样本，以在原上限内保留后发的写调用。`nativeInstallIntervals` 单列两个原生 `install` 托管调用的开始、进程启动、完成和开始至完成区间的交集。该区间包含后端处理及清理开销，原生清单、市场登记和启用各有独立事件，交集数值不影响资格通过。

Ubuntu x64 在 `all` 模式下随宿主附加检查一并执行 Antigravity CLI `1.3.4` 的无凭据接口观察。固定官方归档经摘要核对后提取到临时目录，使用严格 `verified-observed` 执行帮助、版本及经帮助确认的 Antigravity 空清单。隔离白名单为 Antigravity 显式设置 `AGY_CLI_DISABLE_AUTO_UPDATE=true`；通用 `DISABLE_AUTOUPDATER` 不足以关闭其后台更新器，不能因此改变固定入口或放宽后代退出要求。Antigravity 两个新目录的初始清单均为空后，另用当前 AW 投影生成隔离普通 Skill 小包，观察 User 安装、版本更新、同版本正文刷新及移除，每次读取原生清单指向的实际 Skill 文件。Project 使用空模板 Git 仓库，按当前布局发布/撤销目录，并使用已明确批准的精确 `-p /skills --output-format json` 查询目标、neutral 与移除后状态。固定版本更新日志将该命令定义为本地只读，不启动 Agent 轮次或模型请求；不提交自然语言，不放宽严格进程合同，不使用 Agent canary 代替 Skill。原始输出在其实际结构和有效状态得到核对前不构成 scope 通过。这些结果单列为 candidate-only，不运行公开 AW 链，也不提升生产 profile；Project 安装清单与原始只读 Skill 输出分开记录，缺少有效插件或 Skill scope 仍阻断该候选。报告单独保存为 `native-interface-probes-ubuntu-24.04` artifact，记录失败和清理。可用 `interfaces_only` 手动输入或 PR 标签 `native-qualification-interfaces`，仅在原 Ubuntu x64 环境重验这些接口；此路径仍构建并绑定完整候选，不运行 Windows helper 或六客户端矩阵，独立作业失败正常传播。非阻塞接口观察保留进程审计失败，不归为认证未知。每个客户端另在自己的观察字段记录实际 scope 和证据边界。

PR 标签 `native-qualification-antigravity-user` 在同一六环境矩阵内只补测 Antigravity CLI `1.3.4` 的 User 普通 Skill 直接 Native 管理，使用独立的 [`native-platform-antigravity-user.mjs`](../../scripts/qualification/native-platform-antigravity-user.mjs)。该入口复用本源候选、Windows helper 和原严格 `execute`，不进入 `all` 客户端字典，不运行接口初探、Project、`agents` 或公开 AW 场景。六份官方 GitHub release 归档及固定 SHA-256 由 [`native-platform-antigravity-distributions.mjs`](../../scripts/qualification/native-platform-antigravity-distributions.mjs) 统一选择；下载上限256MiB，tar/zip 只提取普通文件和目录，拒绝越界、link 和重复节点，展开上限768MiB／20000项。Windows ZIP 的入口为已核对归档内的 `antigravity.exe`；提取使用宿主 Python 3 标准库，并有60秒直接子进程时限。提取及下载不构成客户端进程树证据。

`native-qualification-antigravity-user-public` 标签复用同一六环境矩阵，唯一差异是显式向独立 User runner 传入 `--public-aw`；原标签及 runner 默认仍只做直接 Native。直接 User 场景通过且没有进程失败后，公开场景才通过既有 `runScope` 在新的独立临时 HOME 中执行，私有客户端 bin 位于本次 acquisition 根内。公开场景仍限定 Hosted User，并在公开 AW 写入前检查正式 V3 production profile 的 Skill 映射为 supported；不支持时保留阻断，不注入候选 profile 或使用 force。随后通过 `target set` 核对实际发现的精确 CLI `1.3.4` 与取得的入口真实路径。历史宿主资格不作为生产能力门槛，当次运行资格仍按实际证据判定。直接 Native 保持原严格观察，公开 AW 使用现有普通观察及 Windows Job 路径，均保留原截止和实际回执。结果按主资格器的 `client.publicAw` 数组单列一个 User scope；只有直接 Native、所请求公开场景及全部清理通过，整份报告才通过。公开场景必须验证 v2 status、原生清单与已安装副本。普通 Skill 加载未知独立记录，进程、公开状态或清理失败会阻断资格。 同一 User runner 的 `native-qualification-antigravity-user-windows` 仅选择原矩阵内的 Windows x64/arm64，保持直接 Native 验证和原门槛；可用于修复 Windows 夹具后的有限补测，其他宿主仍沿用各自原始报告，不重绑为该次来源。 `native-qualification-antigravity-user-remaining` 选择原矩阵内的 macOS ARM64 与两个 Windows，最多三个作业，用于补齐已知剩余单元；不重复其他宿主或提升资格。

手动触发同一 [Native 资格工作流](../../.github/workflows/native-platform-qualification.yml) 时，`client=antigravity-user-public` 会在六个环境执行 Antigravity User 原生和公开安装检查。要与常规 `all` 矩阵比较同一版本，可以用同一个固定 tag 分别运行下列命令，再核对两个 Actions run 的 head SHA。

```sh
gh workflow run native-platform-qualification.yml --ref "$TAG" -f client=all -f hosts=all
gh workflow run native-platform-qualification.yml --ref "$TAG" -f client=antigravity-user-public -f hosts=all
```

独立 User 报告绑定 source、run attempt、candidate 摘要、实际入口摘要及 acquisition／scope 清理结果。 Antigravity 的 Git 项目准备记录自己的状态。准备失败时，报告保留实际取得的退出状态、受控的进程归属诊断及查询时序，以区分准备阶段、客户端安装和临时目录清理。Linux/macOS 管理命令保留严格 `verified-observed`；Windows 走既有 Job 路径，命令保留实际 `containmentMode`、grading 和后代清理字段，Job/helper 证据单列，不按 OS 改写命令模式。每条原生命令使用 EOF 和原30秒时限。临时 HOME/AW/Agent/XDG 根中，三轮分别验证安装、版本更新和同版本正文刷新；每轮从目标与 neutral 的新管理查询确认全局 enabled，并读取原生 `path` 指向的实际副本字节和完整 AW owner。内部判定使用原始 stdout，全部内容判定完成后才对报告脱敏。卸载后双侧缺席、进程及清理均为必需检查；Skill 加载／模型采用未知单列且不阻塞。该候选取证不新增或扩大 production profile，其他环境的运行资格仍须独立验收。

资格报告格式保持 schema 2。直接 Native 报告使用 `management-content-scope-v1`。启用公开 AW 场景后，`public-status-and-native-scope-v2` 要求 v2 公开状态在适用场景中与原生登记、有效启用、实际消费字节和作用域一致。Project 在外部目录禁用或不可见，User 在两处全局可见。普通 Skill 发现和加载单列 `observations`。必测场景的证据缺失、命令失败、进程审计失败或清理失败会使对应单元无法通过。报告标明候选源码、宿主、真实客户端版本、产品面、scope 和未覆盖场景。旧报告保留原判据与来源。

候选 job 正式构建一次，运行资格执行器测试，记录源 SHA、全部 dist、Core 运行时 schema 和资格脚本文件摘要。各系统恢复同一候选的 JavaScript 和 Core schema 并校验字节，不重新编译。Windows Job helper 由同一源 SHA 的既有 `windows-job.yml` 独立构建，完成固定工具链重建和两架构真实资格后，再从 `windows-job-qualified` 恢复。Windows runner 校验该候选及资格证据，使用现有 source test preparation 将适用 EXE 放入正常 optional 平台包，并先运行资格 harness；客户端报告记录实际 helper 字节摘要。客户端包名、精确版本和官方来源集中在 [`native-platform-runtime.mjs`](../../scripts/qualification/native-platform-runtime.mjs)；通过公共 npm 在临时前缀安装，禁用安装脚本，记录 lock 摘要和 package integrity，不使用浮动 latest。Hosted npm 客户端下载通过 `AW_QUALIFICATION_NPM_CACHE` 复用缓存根：只保存和恢复 npm 的 `_cacache` 下载内容，key 包含 runner OS、CPU 及仅由所选客户端的固定包名/版本清单生成的定长摘要；各组仅恢复自己的精确 key，避免跨组命中。全部适用的所选客户端 acquisition 已完成固定包及入口验证后才尝试保存，即使其后业务断言失败仍可保存内容寻址的下载缓存；缺少 acquisition 或获取失败不保存，既有明确的官方分发排除不计下载。重新安装时仍执行原身份与完整性验证；缓存错误不改变资格结果，新 key 首次需冷填充。每次仍在新的临时前缀安装并记录实际入口摘要，不缓存已安装包、binary 或日志。每次下载使用独立的 `npm_config_logs_dir`，timing 只读本次日志；该缓存不传入客户端运行环境，也不改变 Antigravity 归档下载路径。Codex、Claude 和 OpenCode 直接选择固定官方 optional 平台包的原生入口，校验包身份、精确版本并记录实际 binary 摘要；不运行复制 binary 的 postinstall，也不通过替换进程的 Node wrapper。固定 Grok 1.0.77 的 Windows x64 npm 启动器依赖 `GROK_HOME/bin/grok.exe`；资格获取阶段在隔离前缀中核对父/可选平台包 lock integrity、压缩包路径和解压后的固定 EXE 摘要，解压一次，为每个独立 scope/suite 的临时 GROK_HOME 放置私有副本。仍禁用安装脚本、使用原 npm 启动器与真实版本、接口及管理验证，不共享运行状态、不缓存已安装 EXE。Grok 在 macOS x64、Windows arm64 没有官方分发，明确标为 `excluded`、不计应验单元；不能称该平台通过。其他获取失败或依赖安装脚本的入口仍报告未验证/失败，不静默改用其他版本。 Copilot 固定版的本地插件与 Skill 命令显式使用 `COPILOT_OFFLINE=true`、`COPILOT_AUTO_UPDATE=false`，禁用网络和自动更新入口；该路径仍会查询客户端认证存储，不能将离线配置视为跳过认证读取。真实 Copilot 资格与追加取证使用全新无凭据 Hosted 环境。Copilot Darwin 管理命令，以及 Linux 上通过固定包获取并验证为 1.0.95 的默认入口的三条本地只读命令 `plugin list --json` / `skill list --json` / `plugin marketplace list --json`，复用普通 CLI 的 observed marker/identity 观察（Linux 其他命令、版本、提供的未验证入口及额外参数不在此例）：允许独立进程组，仍要求标记、PID/启动身份、原截止、确认清理及正常完成前已归属后代退出；该模式不是 Provider 评级或 OS 隔离证明。OpenCode 2.0.0 的隔离本地插件与 scope 查询在 POSIX 复用同一限定 observed 合同；Windows 保留实际 Job 合同，不照搬 POSIX 的模式声明。Antigravity 1.3.4 的 Linux x64 Hosted `agents` 清单查询按显式批准采用同一普通 observed 观察，保留原30秒截止、随机标记与PID/启动身份、正常完成前后代退出和确认清理；仅用于无凭据临时环境的清单观察，不认证、不发 prompt、不调用模型，不作为 Provider 或 OS 隔离评级。其余 Antigravity 管理命令及其他 Native 客户端与真正 Provider 的原合同保持。命令回执保存实际 containment、grading 与后代清理声明，旧严格合同下的离组失败保留原来源。

Linux 上，资格工具启动候选 AW CLI 时，从哨兵预检、运行期轮询到各阶段清理均使用独立的 `/proc` 观察，核对 PID、启动身份和标记。直接启动第三方客户端时使用对应客户端的观察路径。

Hosted 工作流显式设置 `AW_NATIVE_QUALIFICATION_PROCESS_NAMES=1` 时，Copilot Darwin 管理命令及使用 `ps` 的 Linux/macOS 资格观察启用私有进程名取证：对原 identity `ps` 查询同次附加 `ucomm` 列，再逐行投影回原五列。它消除二次查名的进程退出竞争，但读取全部行的有限进程名，并改变原查询输出量与失败面；timeout、maxBuffer、频率、信号和原错误保持，不增加查询或重试，无法可靠恢复 identity 行时查询失败，不能丢行后报告成功。完整扩展表只在内存中处理；仅缓存最近最多32个 root/后代身份，并在 PID 与启动时间和原诊断一致时附加最多 8 项 `processNames`。适用的诊断包括离组、标记失败以及正常退出前仍存活的后代。名称来自有限进程名，可能截断或变化，不是完整可执行身份；拒绝路径、控制字符或过长名称，不保存 argv、环境、marker 或原扩展表。名称不参与归属、信号、收尾或成功判定；停止后晚到回调仍恢复 identity，但不改变已保存的名称提示。Darwin Hosted 的公开 AW 命令使用同一实际底层 `execFile` 及诊断投影的共享物理采样器；各观察器仍按自己的 root 和启动身份筛选名称，私有预检、补证、收尾查询单独执行。一次共享物理查询只记录一份计时，不把它重复记入每条命令；独立注入执行器不共用采样。未显式启用该 Hosted 开关的查询保持原样，Eval 的通用合同不变。

资格场景使用候选的真实 `projectPlatform` 和 Marketplace 投影生成普通 Skill 包，明确使用测试候选 profile，不改生产能力资格。真实客户端负责安装、更新、移除和只读发现；user/project 各有独立临时 HOME、AW/Agent/XDG 根及有效 Git 项目，neutral 工作目录位于其外。仅允许本地管理命令、Codex `skills/list`、显式项目 status 的 `config/read`、Pi `get_commands/get_state`，以及 OpenCode 隔离 loopback server 的插件激活等待、插件清单和可选 Skill 清单；OpenCode 使用每次新建的本地控制 nonce，不使用账号认证，等待激活会运行生成插件的 setup，不能称为纯清单读取。不提供凭据、不登录、不发送 prompt、不调用模型、不连接已有 server。下载阶段可访问公共 npm，并可沿用 HTTP(S) 下载代理；此类网络传输认证不会传给客户端。下载子进程禁用安装脚本并保留原180秒超时与输出上限；成功和失败均记录开始／结束时间、单调时钟耗时及固定时限。npm 显式启用 timing，仅从本次私有缓存中最后一份 timing JSON 有界读取最多256KiB加一个溢出字节；报告只投影固定 npm／install／idealTree／reify 阶段的非负有限耗时和未完成阶段名，不保留原日志、URL、路径或任意 timer 键。失败的 deadlineReached 只说明测得耗时达到固定时限，不单凭 SIGKILL 推定超时或网络原因。timing 会增加本次缓存 IO，不作无插桩性能证明；该阶段只使用有界的直接子进程管理，不声称已验证进程树。客户端阶段使用阻断代理，这不是 OS 网络防火墙。Linux/macOS 客户端进程默认使用既有 verified-observed 管理，Copilot 仅在上述范围使用限定 observed 合同；Windows 从消费包（CLI / Eval）自身可选依赖解析已准备的 helper，使用既有 Windows Job 管理后代进程，缺失 helper 时在启动前失败。两条路径均保留超时和输出上限，并在 finally 清理临时目录；这些机制不构成文件系统或网络容器隔离。

同一 Hosted 开关下，采用 `ps` 的 Linux 资格命令在原 marker 查询回调中保存有限 negative 行的 PID/PPID/PGID/state/启动时间、查询序号及开始/回调时间，并将 command 仅分类为空、defunct、括号、方括号、方括号加 defunct 或其他。精确标记匹配和标记变量是否出现仅保留布尔；不保存原 command、环境、marker 或其摘要。行形态记录不增加进程、查询或 await，原 error/stdout/回调与截止不变；解析有少量 CPU 成本，不能作无插桩性能证据。无法解析的续行不留原文，只记录数量；最多缓存32行，原失败按 PID/启动身份及回调早于诊断筛选最多8行，注明缓存丢弃及输出省略数。同一身份可能对应多次查询，因此保留候选并明确关联歧义，不把最近一条当作原判定查询证明。该形态只作私有补证，不改变 unreadable、归属、失败或 cleanup 判定。 同一开关也为 Linux Grok 原生管理命令记录上述行形态，仅从 root 的唯一有效随机标记赋值学习本次标记。上述 `ps` 观察中重复出现的缺标记行，包括普通 command 形态，可异步读取该 PID 的 `/proc/PID/environ`，每条命令最多8个 PID/启动身份候选；每次读取共用原命令与该次查询截止的较早值，停止时取消，原 `ps` 回调不等待读取。环境物理读取最多64KiB加一个溢出字节，前后读取有限 `stat` 并比较 starttime；只保存固定状态、精确 NUL 项匹配布尔、字节数、时间及身份比较，不保存环境、标记、摘要或原始 ticks。空值、权限、截断、身份变化及截止仍为未知。这个身份比较只绑定该次文件读取，不能证明它与原 `ps` 属于同一次 exec 或原判定查询；原查询序号、关联歧义和失败均保留。读取结果不参与资格通过、归属或信号判定。 观察器在 Linux 运行期对单次 marker 复查后仍不可读的候选进行独立的新身份确认时，资格工具可在同一 Hosted 开关下记录 `markerIdentityConfirmations`：每命令最多8个候选的 PID/启动时间、查询开始/完成/原截止与 absent/present/unknown，以及省略数。事件来自观察器实际确认分支，和形态补证分开；不保留 argv、环境或标记，不进入原失败诊断首尾队列，回调错误不改变门禁，也不把 absent 写成过去 marker 成功。

Hosted 工作流显式设置 `AW_NATIVE_QUALIFICATION_MANAGED_TRACE=1` 时，仅 Linux/macOS/Windows 的 Codex/Pi/Claude/Copilot 公开 AW 进程通过 Node `--import` 加载私有托管调用取证。它复用既有 NativeCliRunner 接口并保留正式默认后端与 Windows helper 准备判定；只记录本次固定客户端入口匹配的逻辑命令、有限参数、操作序号、开始/结束、AW 父 PID、正式后端启动回调提供的子 PID、退出/错误类别、是否有清理错误和宿主公开标记是否提供；子 PID 不证明最终 marker 可读性。Intel macOS Copilot 的两条精确 JSON 清单命令（`plugin list --json`、`plugin marketplace list --json`）另在原有完成记录中附加工作目录字符串与 AW 是否相同的类别、清理错误类别；缺少依据记为未知，不保存原路径或清理错误文本、不推断作用域，原判定不变。同一包装还在实际插件脚本 runner 的临时环境副本中补入当前公开 AW 随机管理标记，并记录固定 plugin-script 角色、操作序号、父子 PID 和开始/结束，不记录脚本参数或其他环境值。生产脚本环境白名单不变；这是资格 fixture 的显式环境前提，不是纯被动取证。脚本清理失败保留首末 ProcessTreeDiagnostic 的有限查询开始、原绝对截止、回调及完成状态和尝试次数，用于区分截止耗尽与查询失败；不增加查询、重试、等待或宽限。仅 Codex Marketplace 清单保留有限成功输出，失败保留有限 stderr；不记录环境，清除 marker 值与 UUID 形状。JSONL 只在本 scope 临时根新建，最多256条、256KiB，随后按原报告规则脱敏并随 scope 删除。记录错误不替代真实结果、对象或异常；这些调用仍受原截止，附加 IO/时间使其不构成无插桩性能证据。

Windows Codex 的共享 User 提供者场景在 Project 安装依赖时记录原 60 秒时限、外层 Job 调用开始至返回、AW 正常退出时刻和最多 64 个系统 PowerShell 完成样本。资格脚本从该命令的私有 debug 日志最多读取 256 KiB，报告仅保留固定的准备、写入及状态阶段与时间。超时后在还原配置前另读已选原生入口的插件清单和项目公开 status，命令回执保留原超时。

公开 AW 命令的原 stdout/stderr 预览仍受原长度限制；失败时先从完整 JSON 提取有限 target、receipt effect、diagnostic 和实际 native identity 摘要，再做同一脱敏与长度限制。 若进程执行在取得回执前抛错，组件报告的 `processFailure` 仅投影固定阶段/原因、是否取得实际结果、进程及检查租约清理状态；未启动的 AW 进程不需收尾，但预检失败不能据此证明哨兵已清理。缺少退出码或确认事实时如实保留未知，不记录原始异常文本。无效 JSON 明确标记，不从截断预览猜测结果；摘要不改变命令退出码或场景失败。 Copilot/Claude 候选剩余多插件批次另记录 `candidateBatchTiming` 的插件数、实际命令耗时及原 180 秒期限；启用 Hosted 托管调用取证时，从该批次私有 debug 日志最多读取首尾合计 256 KiB、保留最多 256 条固定阶段与时间，标明不完整或截断，不保留原始日志内容。成功与失败都记录，超时仍失败，额外取证不作为无插桩性能证明。

在同一 Hosted 进程诊断开关下，Darwin 公开 AW 包装还记录既有 identity/marker `ps` 与内核启动参数补证的查询时序：只保留前8项和末16项、序号、固定查询类别、开始/回调时间、原 timeout、有限错误类别及有单位的封顶输出长度，附省略数。尚未回调保持 pending；不记录 argv、脚本、环境或 marker，不增加查询、重试、截止或宽限。成功和原异常均携带该独立字段，原首末失败诊断不被改写。这些插桩时序不是无插桩性能证明。同一开关也将原有查询计时用于 Darwin 的直接客户端与 RPC 包装，并在成功和失败的命令回执中保留；没有额外查询、重试或截止宽限。

报告区分 Skill 发现、组件 inventory 和 activation inventory；Claude details 只证明组件清单。Copilot 项目 fixture 按固定版公开帮助显式设置 `COPILOT_ALLOW_ALL=true`，让宿主信任临时 project 与 neutral 目录；该变量还授予工具自动批准，但本 fixture 只有普通 Skill，不创建会话、发送 prompt 或请求工具，且不传给真实用户环境。project 与 neutral 仍分别要求启用/发现和禁用/不可见，不能靠用户级全局启用代替项目隔离。Copilot 的 live 来源先通过 uninstall 验证停用，再注销本测试独占的 marketplace，最后验证插件和 Skill 消失；project 管理查询未观察到配置生效时保留失败，不能直接推断宿主无 project 支持。

Windows 上，原生进程退出后，系统可能暂时占用测试目录中的可执行文件。删除本轮创建的作用域临时根和客户端下载目录时，遇到临时占用等可重试错误，对整个目录最多额外尝试五次，退避间隔共 1.5 秒。仍无法删除时，资格失败，报告保留最后的文件系统错误。

每个 scope 记录断言、退出码、有限脱敏命令输出及清理结果，更新前另记录候选 revision 与投影摘要。直接客户端和 RPC 的进程审计失败也保留命令回执、已有输出及首次/末次 observer 元数据，不因 await 抛错而丢掉该命令。RPC 的 stderr 另包含最多32个单调时钟事件，记录请求/响应类型、是否收到结果、子进程 PID、信号、exit/close 及进程组等待顺序，不记录响应正文、命令文本、环境或 marker。组检查失败另给出有限分类：查询启动/返回、输出格式、PID、自身组/缺行或组内未知状态。仅保留允许的系统错误字段、数字 PID/PGID、行数及 helper/inspector/member 角色；不记录原始进程表或状态文本。事件仅用于归因，不改变原失败退出、RPC 响应、15秒请求截止、500ms SIGKILL 后备或完成前后代退出门槛。

POSIX RPC helper 在直接客户端关闭后、输出 JSON 前，等待初始进程组内的其他活进程自然退出，不向这些后代发送新信号。每次串行查询必须成功并已关闭，包含 helper 自身且确认其 PID 等于 PGID；只排除自身、该次查询进程及明确 zombie。缺失或无效快照、未知状态及查询失败都不能视为空组。macOS 可能在进程退出时短暂返回未知状态；helper 只允许一次新快照确认，并等待该查询关闭。只有新快照明确证明组内已无活成员才成功，持续未知或无效查询仍失败。确认共用原绝对截止。等待使用 helper 本次执行起22秒的绝对截止，保留原25秒外层时限和失败清理空间；到期不输出成功 JSON。此等待只处理 helper 内部收尾，外层仍持续核对 marker、启动身份和初始进程组，离组、已锁存的观察失败及最终清理失败均不能被空组覆盖。Windows 保持原 Job 路径。它证明的是 helper 管理下的会话完成，不证明客户端独立运行时自行等待后台任务，也不提供额外 OS containment。

断言失败终止该 scope 的后续步骤，另一 scope 和客户端仍继续。Grok Project 候选夹具只在临时 GROK_HOME 写精确目录授信状态（固定1.0.77既有实测格式），安装/更新后以新的 inspect 启用状态、原生路径指向副本字节及 neutral 隔离判定；这是显式测试前提，不是产品自动授信或已验证的公开授信命令；Grok 本地更新必须按实际行为判定，不因为是已知问题而算通过。核心失败和未验证均返回非零，非阻塞 observations 与 excluded 不使核心失败；报告通过 `always()` 上传并生成 job summary，保留14天；需要长期引用的通过证据另按固定资格归档规则保存。

托管入口另启用 `--public-aw`，使用正式 production profile 验证公开创建、构建、来源、安装、更新、status 和移除。生产 profile 采用确定性平台能力；固定客户端版本、候选字节、作用域与实测证据仍由 qualification harness 独立核对。Codex CLI `0.167.0`、Pi CLI `1.5.0`、Copilot CLI `1.0.95`、Claude CLI `2.1.317`、OpenCode CLI `2.0.0` 为记录六环境的 User/Project 普通 Skill，Grok CLI `1.0.77` 为四个有官方分发环境的 User/Project；各记录分别限定 scope，其他版本、产品面及组件不继承。缺少实际证据或 scope 不可证明时，资格报告仍为 unverified，不注入候选 profile 或 force 绕过。Claude 的 Skill 发现/加载仍未知，不能借此阻断已满足的新管理验收。历史实测记录保留在 `scripts/qualification/evidence/` 供维护者、CI 与文档引用，不导入生产 CLI 或作为运行时能力判定条件。

公开场景先检查固定入口身份。Windows npm 入口经正常包、bin、路径及 shim 校验。安装后核对目标与 neutral 的新原生结果、公开就绪状态和实际消费字节。版本更新后再次核对状态，然后保留插件版本 `0.1.1`，将同一 Skill 改为 v3 投影计划生成的正文。激活新来源后、同步前必须报告待同步并保留已确认的包和启用事实。同步后核对实际消费文件字节与公开就绪状态。User 两处消费位置均核对，Project 仍验证外部关闭。移除后的新管理查询必须证明两处的有效范围关闭：独占登记消失，精确成功回执证明共享保留时才允许已禁用登记继续存在。

macOS ARM64 Hosted runner 明确报告容量不足、从未取得 runner 或执行步骤时，可按已取得的本次授权用真实本机 macOS ARM64 补验。保留原 cancelled/无报告，不改写 Actions 结论；另记录原资源诊断、候选与客户端摘要、实际本机 OS/CPU/Node、scope 断言和清理。运行过但资格失败的 macOS 单元不能借不同架构本机结果替代。

Copilot Project 仅在无凭据 Hosted 临时环境使用 `COPILOT_ALLOW_ALL=true`，该开关同时批准工具，场景不发起工具或模型请求。Grok User 首装必须保留 AW 源包，在原生同意前返回精确的 partial，公开状态随后确认登记缺失。通过宿主显式同意后再同步，核对真实刷新及不同来源无法替换。Grok Project 使用临时目录及独立登记不适用语义，验证目标范围授权和拒绝。Pi 以真实 `list` 核对包登记，Project 被隐藏时公开状态保持未确认。没有可用 Agent 消费者时保留具体缺口。

Grok User 升级资格在隔离 HOME 中给个人工作目录和调用方项目设置相反的授权。纯 Skill 用例覆盖宿主仍可能报告已信任的情况，用户拒绝时需保持原生登记和 Skill 字节不变。混合包在两个目录各自运行真实 `grok inspect --json`，检查拒绝回执中的目录，并读回旧副本的四类文件。明确授权个人目录后，普通 `sync` 应更新同一登记下的原生副本，以及该范围的独立规则。Windows 的人工宿主步骤使用经校验的原生可执行入口或 npm 包入口。

Grok Project 组件资格在独立的可信临时项目中批量安装两个包，分别检查前置包交付 Hook、前置包交付主会话规则，以及已有同名个人 Hook 时的项目安装。第二个插件依赖前置包并交付角色。每次安装须一次完成，独立状态能读回两包的文件，再同步时输出零改动。已有个人 Hook 时，资格通过 `grok inspect --json` 读回安装前后的生效路径，并核对个人与项目两份 Hook 文件的内容。七包升级场景只修改混合包，核对其余六包的回执、文件内容和修改时间。组件资格只做安装和清单查询。

Codex 普通状态依据两个作用域的原生清单。资格切换同一真实客户端的两个入口及顺序，并核对正常继承、项目独立启用、宿主拒绝项目配置与共享 User 提供者对依赖的影响。显式 Project 启用与 User 启用同时得到相同原生结果时，独立项目启用仍需证据。Claude 保留精确项目登记与 User 继承的区别。Codex User 专项以回环假 Responses 服务和假凭据运行真实 app-server，核对仅手动 Skill 的原生列表、隐式库存和显式正文，以及官方 `agent-subagent`、`agent-explore`、`agent-advisor` 三个 Skill 的原生列表与无专属原生角色输出。该场景不使用外部模型。

OpenCode 普通 status 需要保持目录就绪和可选加载 warning。现有托管调用取证核对普通查询没有进入原生服务路径，显式 `--observe-native` 启动该观察并报告运行结果。

POSIX 公开 AW 命令会管理独立的原生命令进程组，不套用 custom provider 必须共享初始进程组的合同。该包装复用现有 lease、持续 marker/启动身份观察及收尾：检查失败立即中止，正常完成时必须已无活后代，marker 丢失、检查失败、清理或 lease 释放失败都不能变为成功；取消、超时和输出超限也失败。它明确报告 `observed`、`gradingEvidenceAccepted:false`、`descendantCleanupGuaranteed:false`，不是 provider grading 或 OS 强隔离资格。失败时保留首次和最后一次 observer 的有界进程元数据，不保存命令文本、环境变量或 marker；子命令已有输出仍只按原规则限量脱敏，不能由其退出码覆盖审计失败。Windows 公开 AW 保持原 Job 路径；直接客户端除上述 Copilot 限定命令和固定 OpenCode 本地管理/scope 查询的显式普通观察范围外，与 RPC 保持原 verified-observed 合同。公开入口比较先解析文件系统规范路径，不把 Windows 扩展名大小写差异当作另一个入口，也不将全路径小写。报告同时替换普通和 JSON 嵌套身份中的转义路径。

实际通过的 scope 以新报告为准。外部模型、MCP、Hook、Instructions、未覆盖的 Agent 执行、Codex App 和其他 Desktop、最低版本矩阵都保持未验证。Antigravity App、Project 目录候选及独立 User 公开入口各自报告。工作流使用无凭据 Hosted runner。

本地复现先运行 `pnpm build` 和 `pnpm test:qualification:harness`，再创建候选清单并显式选择已安装入口或临时下载：

```bash
node scripts/qualification/native-platforms.mjs --write-candidate /tmp/aw-native-candidate.json --source-sha "$(git rev-parse HEAD)"
pnpm qualification:native-platforms --candidate /tmp/aw-native-candidate.json --client codex --executable /absolute/path/to/codex --report /tmp/aw-native-report.json
# --install 替代 --executable：明确允许在临时目录下载固定公共 npm 包。
# --public-aw：另外验证公开 AW CLI；未取得直接观察证据的 scope 在资格报告中保持 unverified。
```

本地未提交源码的 SHA 仅标识 checkout 基线，实际候选字节由清单摘要标识；不能把本地报告称为该 Git commit 的干净构建。Actions 报告另绑定 run ID、attempt、runner image 和操作系统版本。远端执行要求工作流及对应源码已经存在于 GitHub。`workflow_dispatch` 入口要求工作流先存在于默认分支（[GitHub 事件规则](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#workflow_dispatch)）；显式 PR 标签入口允许合并前验证，并绑定该次 PR 合并候选 SHA。不通过该入口提交源码、发布产品或修改真实用户配置。
