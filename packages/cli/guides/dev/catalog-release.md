# Catalog Workspace、本地开发源与发布

管理 Catalog Workspace、本地开发源、CI-First Git 快照发布或 Portable Skill 导出时使用。各命令精确参数、冲突规则与退出码统一以 `<command> --help --json` 为准（清单字段定义查 `aw dev plugin capabilities --surface manifest --json`）；先用 `aw dev catalog status --json` 核对当前 Workspace 与快照状态。

## Catalog Workspace 初始化、版本与快照校验

- **初始化**：仅在用户明确要求新建 Catalog Workspace 时执行 `aw dev catalog create --workspace-root <dir> --owner-name "<name>" --json`（普通插件开发不隐式建新 Workspace）。
- **静态核查**：`aw dev catalog status --json` 返回 `workspaceIdentity`、inventory、依赖图及当前快照状态（`current` / `stale` / `absent` / `invalid`）；静态检查不自动展开所有 leaf 运行包。
- **版本管理**：Catalog `version` 与单个插件 `version` 分离维护，仅通过公开命令读取、设置或递增，严禁手改已生成快照或 digest：

```sh
aw dev catalog version --json
aw dev catalog version --bump patch --json
```

- **构建与完整校验**：

```sh
aw dev catalog build --json
aw dev catalog validate .aw/catalog --json
```

  覆盖已有输出目录需显式传 `--force --yes`。`aw dev catalog validate` 执行完整校验，包含 schema v7、bundle 布局、`agentGuide` 与 `i18n` 词典路径/结构安全（跨插件 `$ref` 译文已在构建期自包含合并且不向 `CatalogManifestV7Entry` 增加未知字段，仅改译文必改 `contentDigest`）及全部摘要核验。

  验证用户侧安装、卸载、同步或来源变更影响时，可对 `aw plugin install/remove/sync` 与 `aw source add/update/remove/sync` 传 `--dry-run --json`（能力 `aw.cli-dry-run.v1`，与 `--yes` 互斥）：零持久写入、零 `AW_HOME` 写锁、零 Active 来源激活，直接返回 `dryRun: true`、影响摘要与 `confirmation`。

## 本地开发源生命周期与增量刷新

当用户需要本机 AW CLI 消费当前 Workspace 产出时，使用托管开发源命令，不要改用低层 `aw source` 命令拼装：

```sh
aw dev source activate --workspace-root . --json
aw dev source sync --workspace-root . --json
aw dev source status --json
aw dev source deactivate --workspace-root . --json
```

- **首次激活（`aw.catalog-dev-source.v2`）**：`aw dev source activate` 在单次入口内完成 build、完整 validate、managed source 注册、sync 与 readiness 校验，不在前后重复拼装 `build → validate → activate → status`。若切换 Active 影响已有安装引用或状态未知，返回 `confirmation`，展示影响获确认后再加 `--yes`。
- **增量刷新（`aw.catalog-dev-source.v3`）**：修改插件源码后使用 `aw dev source sync` 刷新当前 Workspace 已激活的受管开发源：
  - 先核对受管来源绑定路径与当前 Workspace 一致（跨检出误刷返回 `sourcePathMismatch`，未激活返回 `devSourceNotActivated`，均退出 `3` 且不静默注册新源）。
  - 快照为 `absent` 或 `stale`（或 `current` 且显式加 `--force-build`）时自动重建并做完整校验；已 `current` 且未传 `--force-build` 时直接复用（`snapshot.action = "reused"`）。
  - **损坏快照硬门禁**：若 `.aw/catalog` 处于 `invalid`（损坏或非受控内容），返回 `devSourceSnapshotInvalid`（退出 `3`）并拒绝自动覆盖，保持原目录与当前 Active 不变，须先修复或移走损坏目录后重跑。
  - **影响提示与状态边界**：Active 刷新成功后，尽力只读观测当前 User 与 Project intent 中引用该来源的插件，在 `data.affectedPlugins` 与 `nextActions` 列出建议的 `aw plugin sync <sourceId>/<plugin>` 命令，**绝不自动改动宿主安装现场**；若项目 intent 损坏无法读取，返回 `success`（`affectedPlugins: null`）与 warning，绝不回滚已提交的 Active。
- **停用主源**：无唯一自动替代源时，按提示传 `--replacement-primary <id>`；停用后保留 `.aw/catalog` 目录。

## CI-First 发布体系（首选）

推荐第三方 Catalog 使用两级 GitHub Actions 流水线与单步 CI 发布命令（`aw.catalog-publication.v3`），分离日常 PR 校验与显式发版：

### 1. 生成两级 GitHub Actions 工作流

```sh
aw dev catalog init-ci --provider github --branch catalog --json
```

- **落盘位置与子目录支持**：Workspace 位于 Git 仓库内时写入 `<git-root>/.github/workflows/catalog.yml`（非 Git 仓库写入 Workspace 根并附 warning 提示先 `git init`）；若 Workspace 位于 Git 仓库子目录，自动在工作流中设置相对 POSIX `working-directory`（拒绝含不安全字符或符号链接逃逸的路径）。
- **两级分离与认证**：
  - `validate` Job（`pull_request` 与默认分支 `push`，`contents: read`）：依次执行 `aw dev catalog status --json`、逐插件 `validate`/`test`/`build`、`aw dev catalog build --force --yes` 与 `aw dev catalog validate .aw/catalog`；不检查远端 tag 占号，避免误杀未升版本的日常 PR。
  - `publish` Job（匹配 `--tag-pattern` 默认 `release/catalog/v*` 的 `push.tags`，或带 `dry_run` 布尔开关的 `workflow_dispatch`；`contents: write`；并发串行组）：配置临时 `GIT_ASKPASS` HTTPS 认证（权限 `700`，结束时 `always()` 清理）以支持隔离发布仓库读取与推送，通过环境变量 `RELEASE_TAG` 向 `--expected-tag` 传参（严禁在 `run:` shell 中直接拼接模板表达式）。
- **覆盖保护**：目标工作流已存在且未传 `--force` 时返回 `ciWorkflowAlreadyExists`（退出 `3`，`confirmation: null`）；传 `--force` 但缺 `--yes` 返回 `confirmationRequired`；仅在显式确认后使用 `--force --yes` 覆盖普通文件（始终拒绝覆盖目录或符号链接）。

### 2. 单步 CI 预检与发布

```sh
aw dev catalog publish ci --branch catalog --expected-tag release/catalog/v1.2.3 --dry-run --json
aw dev catalog publish ci --branch catalog --expected-tag release/catalog/v1.2.3 --yes --json
```

- **远端前提与只读探测边界**：远端 Git 仓库需支持 `--atomic` 推送（GitHub / GitLab 等主流托管远端默认支持）；`--dry-run` 保持严格只读（不向远端发起 `receive-pack` 写探测），按已有 journal 状态返回 `journalState` 与 `readyToPublish`：`published` 时返回 `readyToPublish: false` 并附 `catalogVersionAlreadyPublished` 警告，`uncertain` 时返回 `readyToPublish: true` 并附 `catalogPublicationJournalUncertain` 警告，其余就绪态返回 `readyToPublish: true`。
- **`--dry-run` 预检**：与正式发布共享全部只读与本地阻塞门禁（干净 Git 工作树、`.aw/publish` 路径安全与 `.gitignore`、既有/损坏 journal 检查、远端分支与 tag 占号检查，以及在临时目录构建待推送提交算出真实 `expectedCommit` 与 `planDigest`），退出前彻底清理临时目录，**绝不写远端也不在 `.aw/publish/<version>/` 落盘**。
- **`--yes` 正式发布**：单次原子串联 Plan + Apply（隔离 `HEAD` 构建 → version-scoped Journal v2 落盘 → `git push --atomic` 推送分支与 annotated `catalog-v<version>` tag → post-verify → 清理暂存仓）。
- **`--expected-tag <tag>`**：接受 `v<strict-semver>` 或 `<prefix>/v<strict-semver>`，校验尾部 SemVer 与 `plugins/marketplace-source.json` 的 `catalog.version` 严格一致，失配在写盘与推送前返回 `catalogVersionTagMismatch`（退出 `3`）。
- **互斥与恢复**：`--dry-run` 与 `--yes` 同时传入退出 `2`，均未传入返回 `confirmationRequired`（退出 `3`）。远端推送结果不确定时返回 `partial`（退出 `4`），保留 `planDigest`、`expectedCommit`、`journalState`、`remoteWriteAttempted`、`remoteVerified` 恢复证据，绝不静默重试；若原 journal 可取回则按同计划对账，一次性 CI 丢失本地 journal 时先核对远端 refs 与 `expectedCommit`，需重发则提升 `catalog.version` 后重跑。

## 罕见本地直推：两阶段发布底层原语（Plan → Authorize → Apply）

当仓库未配置 CI 发布工作流、或维护者需先落盘审查完整计划再手动授权推送时，使用底层两阶段原语（`aw.catalog-publication.v2`）。若仓库已配置 CI 发布工作流，**严禁绕过 CI 在本地强推远端发布分支**：

1. **生成可核对计划**：先查 `aw dev catalog publish plan --help --json`，再运行：

```sh
aw dev catalog publish plan --json
```

   - 默认解析最近合法 Workspace、`origin`（或唯一 remote）与 `catalog` 分支（注意默认目标分支不是当前源码分支）；命令会读取远端 refs 并从已提交 `HEAD` 隔离执行插件验证/构建与 Catalog 构建。计划失败时直接报告诊断，不请求应用授权。
2. **核对计划与当次授权**：要求 JSON `status === "success"`，完整展示并核对 `data` 中的 `workspaceRoot`、`workspaceIdentity`、`sourceHead`、`catalogVersion`、`channel`、`pluginCount`、`remote`、`fetchUrl`/`pushUrl`（或 `remoteUrl`）、`descriptor.remote.identityDigest`、`branch`、`parent`、`tag`、`expectedCommit`、`snapshotDigest`、`state` 与**完整 `planDigest`**。缺少必需字段即停，严禁猜测或自行重算 `planDigest`。获得用户对这一完整计划的当次明确同意后再进入下一步。
3. **应用已授权计划**：将 plan 返回的显式目标与完整 `planDigest` 传给 apply，不再依赖缺省解析：

```sh
aw dev catalog publish apply --workspace-root <workspaceRoot> --remote <remote> --branch <branch> --expected-plan-digest <planDigest> --yes --json
```

- **确认与恢复底线**：仅以 `published` journal 与已核验的远端 refs 确认发布成功（计划成功不等于远端已发布）；返回 `partial`（退出 `4`）或 `prepared` / `uncertain` 状态时保留 `.aw/publish/<version>/` 恢复证据，按 CLI 提示使用同一 `planDigest` 对账或续跑；遇 identity、branch、remote、pending repository 或 immutable tag 冲突立即停止并提升版本，严禁手工删除 journal 或覆盖远端 immutable tag。

## Portable Skill 独立导出

只需交付标准 Agent Skills 目录而不走完整 Catalog 安装时，运行：

```sh
aw dev skill export <source/plugin> --platform generic --scope user --out ./skill-export --json
```

`<source/plugin>` 接受本地 Active Catalog 插件 ID（或唯一插件名），`--platform` 必填并锁定目标能力与配置层（`layer`）；独立便携导出面向无 `aw` 环境，要求 Skill 正文可离线使用（含 `aw.command` 占位符时报 `commandReferenceInvalid`，区别于本机 `--target generic` 安装绑定共享托管命令包）；导出不修改宿主安装态，且依赖 Skill 仍归属其真实 provider 插件。
