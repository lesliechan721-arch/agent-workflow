# Catalog Workspace、本地开发源与发布

管理 Catalog Workspace、本地开发源、Git 快照发布或 Portable Skill 导出时使用。各命令精确参数与冲突规则统一以 `<command> --help --json` 为准：

```sh
aw dev guide catalog-release --with-capabilities --json
aw dev catalog status --json
```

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

  覆盖已有输出目录需显式传 `--force --yes`。`aw dev catalog validate` 执行完整校验，包含 schema v7、bundle 布局、`agentGuide` 路径与内容安全及全部摘要核验。

## 本地开发源生命周期

当用户需要本机 AW CLI 消费当前 Workspace 产出时，使用托管开发源命令，不要改用低层 `aw source` 命令拼装：

```sh
aw dev source activate --workspace-root . --json
aw dev source status --json
aw dev source deactivate --workspace-root . --json
```

- `aw dev source activate` 在单次入口内完成 build、完整 validate、managed source 注册、sync 与 readiness 校验，不在前后重复拼装 `build → validate → activate → status`。若切换 Active 影响已有安装引用或状态未知，命令返回 `confirmation`，展示影响获确认后再加 `--yes`。
- 停用主源且无唯一自动替代源时，按提示传 `--replacement-primary <id>`。
- **状态边界**：激活或刷新开发源仅更新本机 Active Catalog 快照，不会自动改动宿主已安装插件；需刷新宿主现场时另行运行 `aw plugin sync`。

## 两阶段 Git 发布（Plan → Authorize → Apply）与恢复

Catalog 发布严格分两阶段，普通开发或验证不自动触发发布：

1. **生成可核对计划**：先查 `aw dev catalog publish plan --help --json`，再运行：

```sh
aw dev catalog publish plan --json
```

   - 默认解析最近合法 Workspace、`origin`（或唯一 remote）与 `catalog` 分支（注意默认目标分支不是当前源码分支）；命令会读取远端 refs 并从已提交 `HEAD` 隔离执行插件验证/构建与 Catalog 构建。
   - 若计划失败，直接报告诊断，不请求应用授权。
2. **核对计划与当次授权**：要求 JSON `status === "success"`，完整展示并核对 `data` 中的 `workspaceRoot`、`workspaceIdentity`、`sourceHead`、`catalogVersion`、`channel`、`pluginCount`、`remote`（安全 URL 与 remote identity digest）、`branch`、`parent`、`tag`、`expectedCommit`、`snapshotDigest`、`state` 与**完整 `planDigest`**。缺少必需字段即停，严禁猜测或自行重算 `planDigest`。获得用户对这一完整计划的当次明确同意后再进入下一步。
3. **应用已授权计划**：将 plan 返回的显式目标与完整 `planDigest` 传给 apply，不再依赖缺省解析：

```sh
aw dev catalog publish apply --expected-plan-digest <planDigest> --yes --json
```

- **确认与恢复底线**：
  - 仅以 `published` journal 与已核验的远端 refs 确认发布成功；计划成功不等于远端已发布。
  - 若返回 `partial`（退出 `4`）或 `prepared` / `uncertain` 状态，保留 `.aw/publish/<version>/` 恢复证据，按 CLI 提示使用同一 `planDigest` 对账或续跑；遇 identity、branch、remote、pending repository 或 immutable tag 冲突立即停止并按规则提升版本，严禁手工删除 journal 或覆盖远端 immutable tag。

## Portable Skill 独立导出

只需交付标准 Agent Skills 目录而不走完整 Catalog 安装时，运行：

```sh
aw dev skill export <plugin-or-source-selector> --platform generic --scope user --out ./skill-export --json
```

`--platform` 必填并锁定目标能力与配置 profile；`generic` 不交付 Native 托管命令；导出不修改宿主安装态，且依赖 Skill 仍归属其真实 provider 插件。
