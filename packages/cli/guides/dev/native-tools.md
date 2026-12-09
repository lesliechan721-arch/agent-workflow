# 宿主原生工具协议与消费者绑定

为托管命令或插件 Node 测试声明宿主原生工具协议、集成离线 reader 或处理缺失依赖恢复时使用。当前字段与平台限制由本机 CLI 提供——若本次读取未附带 `capabilities`，补跑 `aw dev guide native-tools --with-capabilities --json`（或单查 `aw dev plugin capabilities --surface native-tools --json`）。

## 声明 `nativeTools`（`aw.native-tools.v3`）

插件只声明**协议需求**与**受控消费者绑定**，绝不持有、复制或下载原生可执行文件。声明 `nativeTools` 自动派生 `aw.native-tools.v3`：

```json
{
  "nativeTools": {
    "reader": "./.aw/native-tool-reader.mjs",
    "definitions": [
      { "key": "windows-job", "protocol": "aw.windows-job.v1" }
    ],
    "consumers": [
      {
        "kind": "plugin-command",
        "tools": [
          { "key": "windows-job", "platforms": ["win32"], "policy": "required" }
        ]
      },
      {
        "kind": "plugin-test",
        "key": "node",
        "tools": [
          { "key": "windows-job", "platforms": ["win32"], "policy": "required" }
        ]
      }
    ]
  }
}
```

- **`definitions[]`**（1..32 项）：每项仅含插件内唯一大小写敏感 `key` 与宿主协议 ID（当前宿主提供 Windows Job 协议 `"protocol": "aw.windows-job.v1"`）。**每条定义必须被至少一个 consumer 引用**，严禁悬空定义或未定义引用。
- **`consumers[]`**（仅限受控启动边界）：
  - `kind: "plugin-command"`（省略 `key`）：要求顶层声明 `command`，作用于共享命令包全部路由；发布到 `command.platforms` 之外的目标时自动跳过该工具依赖。
  - `kind: "plugin-test"`（必填 `key: "node"`）：绑定插件声明的 Node 测试。
  - Hook、MCP 与任意 Skill 脚本路径**不属于**受控消费者；需要原生工具的业务脚本必须经托管命令暴露入口。
- **`policy` 分流（当前 `platforms` 仅支持 `["win32"]`）**：
  - `required`：严禁声明 `fallback`。工具解析失败或 optional dependency 缺失时在任何业务副作用前直接停止。Job containment、ACL 隔离或安全后代清理缺少等价后备时**必须**用 `required`。
  - `preferred`：必须声明 `fallback` 标识，且须用同一协议的双 backend 合同测试证明等价。后端在消费者启动时固定，**活跃任务运行中严禁静默切换后端**。

## Reader 集成与安全边界

- `nativeTools.reader` 缺省为 `./.aw/native-tool-reader.mjs`。构建期 AW 在运行 `scripts.node.build` 前生成离线 reader 并经环境变量 `AW_PLUGIN_NATIVE_READER` 提供路径。
- 运行脚本通过 `readNativeTool(key, protocol)` 读取当前宿主注入的 `AW_NATIVE_TOOL_CONTEXT`：
  - 就绪：`{ state: "ready", protocol, executable }`；
  - `preferred` 不可用：`{ state: "unavailable", protocol, code }`。
- **严禁违反的边界**：
  - 不在插件中保存平台包版本、descriptor、archive integrity、EXE 摘要或 PE 架构，也不复制 EXE。
  - 不自行查询 npm、下载、预取，也不搜索 `PATH`、全局包、仓库 EXE 或旧 AW cache。
  - 命令 `env` / `envFrom` 严禁覆盖受保护的 `AW_NATIVE_*` 前缀（Windows 大小写不敏感）。

## 验证、`--native-mode` 与运行恢复

```sh
aw dev plugin validate plugins/demo --json
aw dev plugin build plugins/demo --json
aw dev plugin test plugins/demo --native-mode fixture --json
```

- **作者构建零 Go 依赖**：`aw dev plugin validate`、`aw dev plugin build` 与静态物化仅校验声明、binding 与 reader，不取得真实 EXE，也不要求 Go 环境或本仓库源码。
- **`--native-mode` 区分证据边界**：
  - `fixture`（默认）：只证明声明、注入与接线正确，**绝不能当作真实 Windows ACL、Job containment 或进程树清理证据**。
  - `installed`：使用当前 CLI/Eval 已安装的对应架构平台包（`@lesliechan721/aw-windows-job-win32-x64` / `arm64`）。
  - `source-candidate`：配合显式 `--native-context <JSON>` 使用候选原生制品。
- **安装审阅与恢复**：
  - `reader`、`definitions` 与 `consumers` 作为原生声明闭包进入既有 Review 与命令包 revision；仅升级 CLI 配套工具不改变插件声明，无需重装插件。
  - 配置 `apply` 若报 `nativeToolSyncRequired`，先执行 `aw plugin sync` 或 `aw command package sync` 审阅并更新命令包闭包再重试。
  - Windows 报 `nativePackageUnavailable` 时，含 optional dependencies 重装当前 CLI 或 Eval（离线使用包管理器缓存或完整 npm 包）；更新或移除命令包前先结束活跃任务。
