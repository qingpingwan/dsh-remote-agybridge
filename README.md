# 远程agy桥接

将 **dsh-remote** 的 `rw_*`（SSH / SFTP）工具桥接到 **dsh-agy-link** 使用的 Antigravity CLI，让多个远程工作区可以并行对话，并分别使用各自绑定的服务器。

**无需修改 Antigravity CLI、`dsh-remote` 或 `dsh-agy-link`。**

## 功能

- 多个远程工作区并行运行，互不串线、互不阻塞。
- 通过 `PreToolUse` Hook 与 `workspace_cwd` 双重定位工作区。
- 无法确定目标工作区时拒绝执行，不猜测远程主机。
- 简洁的中文设置页，可查看桥接状态、逐台测试连接。
- 远程镜像优先显示 SSH 名称，如 `39`、`36`。
- 接口仅监听回环地址，并要求随机 Bearer 令牌；不会上传 SSH 凭据或远程内容。

## 安装要求

- DeepSeek Harness（DSH）`>=0.2.2-rc.3 <0.3.0`
- Node.js 20 或更高版本
- 已安装并启用 `dsh-remote`
- 已安装并配置 `dsh-agy-link` 和 Antigravity CLI
- 已通过 `dsh-remote` 连接远程主机并创建远程工作区

本包没有第三方运行时依赖，不需要编译，也不需要配置 npm registry。

## 从 GitHub 安装（推荐）

### 方法一：DSH 插件管理界面

1. 打开 DSH Web，进入 **设置 → 插件 → 添加插件**。
2. 输入下面的 GitHub 地址：

   ```text
   github:qingpingwan/dsh-remote-agybridge
   ```

   也可以使用完整地址：

   ```text
   https://github.com/qingpingwan/dsh-remote-agybridge.git
   ```

3. 按界面提示安装并启用插件。该包没有构建脚本，如出现其他安装脚本提示，请先核对来源，不必批准未知脚本。
4. 若提示需要重启，请重启 DSH。
5. 打开 **设置 → 远程agy桥接**，确认「桥接状态」正常。
6. 在「全部远程镜像」中逐台点击「测试」，检查连接。
7. 新开 Antigravity 对话，或重启已有的 Antigravity CLI 进程，使 MCP 与 Hook 配置生效。

> 安装地址只包含公开仓库，不含任何账号令牌。请勿在插件地址中粘贴 GitHub PAT、SSH 私钥或其他凭据。

### 方法二：终端 `dsh` 命令安装

在终端（PowerShell / Shell）中直接执行：

```powershell
dsh plugin --profile web add github:qingpingwan/dsh-remote-agybridge
```

也可以使用完整 Git 地址：

```powershell
dsh plugin --profile web add https://github.com/qingpingwan/dsh-remote-agybridge.git
```

> 如使用其他 profile（例如 `tui`），请将 `--profile web` 替换为对应的 profile 名称。

安装完成后重启 DSH，并打开 **设置 → 远程agy桥接** 确认状态正常、逐台点击「测试」，然后新开 Antigravity 对话或重启已有的 Antigravity CLI 进程。

### 方法三：克隆后本地安装

适合需要审阅或修改源码的情况：

```powershell
git clone https://github.com/qingpingwan/dsh-remote-agybridge.git
dsh plugin --profile web add ./dsh-remote-agybridge
```

也可以在 DSH **设置 → 插件 → 添加插件** 中直接选择克隆得到的插件目录。

## 使用

1. 在 DSH 中通过 `dsh-remote` 连接远程主机，打开相应的远程工作区。
2. 使用 `dsh-agy-link` 提供的 Antigravity 模型开始对话。
3. 多个远程工作区可以同时对话；每次工具调用按当前会话的工作区路由。
4. 在 **设置 → 远程agy桥接** 查看状态：
   - **刷新状态**：重新读取 MCP、Hook 和远程镜像状态。
   - **重新注册**：修复 MCP 与 Hook 注册项；失败时会明确提示，不会伪报成功。
   - **测试**：只测试对应远程镜像的连接。

不需要填写额外配置项。远程主机、账号和工作区信息由 `dsh-remote` 管理。

## 更新

在终端执行：

```powershell
dsh plugin --profile web update dsh-remote-agybridge
```

也可重新执行 `dsh plugin --profile web add github:qingpingwan/dsh-remote-agybridge`，或在 DSH 插件管理界面中更新，然后重启 DSH。

更新后请重新打开 **远程agy桥接** 检查状态，并重启已有的 Antigravity CLI 会话。

## 卸载

1. 在 DSH 插件管理中禁用或移除本插件，或在终端执行：

   ```powershell
   dsh plugin --profile web remove dsh-remote-agybridge
   ```

2. 重启 DSH 和已有的 Antigravity CLI 会话。
3. 插件卸载时会按原文件状态清理自己添加的 MCP 与 Hook 条目，不会回滚其他程序随后做出的修改。

如果同时保留旧的 `dsh-remote-bridge`，请先禁用或卸载旧插件，避免出现两套同名 `rw_*` 工具。

## 隐私与安全

- 仓库不包含真实服务器地址、SSH 用户名、个人目录、访问令牌或私钥。
- 运行时令牌由本机随机生成，仅保存在本机运行时配置中，不包含在仓库或 GitHub 安装地址中。
- `/status`、`/tools`、`/call`、`/mcp` 和 Hook 等桥接接口只接受回环请求，并校验 Bearer 令牌。
- 默认不暴露 `rw_connect`、`rw_machines` 及跨机共享记忆类工具（`rw_memory_*`），且路由报错不会枚举其他服务器信息，防止单个工作区窥探或改写其他主机。
- 当 `PreToolUse` Hook 已确定当前工作区镜像时，若调用显式传入指向其他工作区的 `workspace_cwd`，桥接会直接拒绝（不返回其他服务器是否存在）。
- 插件桥接的是远程命令和文件工具；使用时仍应像操作终端一样审慎检查模型发起的命令。

## 离线测试

以下测试不访问真实服务器，使用 RFC 5737 文档地址和临时目录：

```powershell
node --test test\multi-workspace.test.mjs
node test\contrast.mjs
node test\css-audit.mjs
```

`test/probe-*.mjs` 是可选的本机联机检查脚本，需要已运行且已注册的 DSH 环境。多工作区联机脚本 `test/probe-live-multi.mjs` 还需要显式设置 `DSH_TEST_MIRROR_A/B` 和 `DSH_TEST_HOST_A/B`；未设置时会跳过。

## 工作原理

```text
Antigravity CLI
  ├─ PreToolUse Hook：上报当前会话的 cwd
  └─ stdio MCP：并发转发 rw_* 调用
        └─ DSH 远程agy桥接
             ├─ 根据 Hook cwd / workspace_cwd 定位远程镜像
             ├─ 无明确归属时 Fail-Closed
             └─ 调用 dsh-remote 的独立 SSH 连接池
```

更多实现与迁移说明见 [docs/DETAIL.md](docs/DETAIL.md) 和 [MIGRATION.md](MIGRATION.md)。

## 许可证

[MIT](LICENSE)
