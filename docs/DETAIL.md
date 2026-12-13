# 远程agy桥接（Antigravity 多工作区）

在不修改 Antigravity CLI、`dsh-remote` 与 `dsh-agy-link` 的前提下，让多个远程工作区在 DSH 中同时使用 Antigravity 后端并行对话，并分别绑定自己的远程主机。

设置页无需填写配置项。安装后进入 **设置 → 远程agy桥接**，查看状态并逐台测试远程连接即可。

## 多工作区隔离

- `dsh-agy-link` 可能让同一账号下的多个 DSH 工作区复用同一个 `agy acp` 进程及 MCP 子进程，因此不能只依赖进程级会话变量判断远程主机。
- 本插件通过 Antigravity `PreToolUse` Hook 获取当前会话的真实 `cwd`，同时在工具 schema 中加入 `workspace_cwd`，以单次调用为粒度定位工作区。
- MCP stdio 桥接按 JSON-RPC `id` 并发处理请求，一台主机的长命令不会阻塞另一台主机。

## 路由与 Hook

1. 插件启动时把命名条目 `dsh-remote-agybridge-<pid>` 写入 `~/.gemini/config/hooks.json`（以及发现的其他账号目录），与 `dsh-agy-link` 的 `dsh-agy-ask-*` 条目隔离。
2. 随机 Bearer 令牌保存在本机运行时状态文件中，不提交到仓库，也不暴露在 Hook 命令行参数中。
3. 每次工具调用时，Hook 通过回环端点 `/hook/pre-tool` 上报 `cwd` / `workspacePaths`。旁路模式不修改权限决策；兼容模式下可注入一次性 `_bridge_ticket`。
4. 每个暴露的 `rw_*` 工具都附带 `workspace_cwd`，转发给 `dsh-remote` 前自动剥离。即使 Hook 未触发，仍可从模型传入的工作区目录定位镜像。

## 安全策略

- 路由优先级：`Hook cwd` > `arguments.workspace_cwd` > 显式 `params.cwd` > 显式 `sessionId`。
- 存在多个远程镜像且没有有效归属时直接拒绝执行，不猜测主机，也不盲信可能过期的 `DSH_MCP_SESSION`；所有路由报错均不枚举本机其他镜像或主机信息。
- 当 Hook 已绑定当前工作区镜像时，若调用传入与该镜像不一致的 `workspace_cwd` / `cwd`，直接拒绝跨工作区访问，且对不存在路径返回一致报错（不暴露其他镜像是否存在）。
- 当 Hook 上报的 `cwd` 为普通本地目录或 `workspacePaths` 包含多个镜像时，不会从共享进程池的 `workspacePaths` 隐式回退到其他远程镜像。
- 支持从镜像子目录向上查找 `.dsh-remote-meta.json`。
- 桥接接口仅接受回环地址并校验 Bearer 令牌。
- 默认不暴露 `rw_machines`、`rw_connect`、`rw_memory_list`、`rw_memory_search`、`rw_memory_write`、`rw_memory_export`、`rw_memory_peer`。

## 设置页

- **刷新状态**：重新读取桥接、MCP、Hook 和远程镜像状态。
- **重新注册**：重新写入并核验注册项；失败时显示实际错误。
- **测试**：针对指定镜像执行远程信息检查，不复用其他会话的 Hook 归属。
- 镜像名称优先采用 SSH 配置中的别名，如 `39`、`36`；没有别名时才显示主机信息。

## 安装与文档

GitHub 安装地址、前置依赖、更新和卸载步骤见根目录 [README.md](../README.md)。从旧版迁移见 [MIGRATION.md](../MIGRATION.md)。

## 验证

离线测试使用临时目录和文档专用地址，不连接真实服务器：

```powershell
npm test
npm run test:ui
```

`test/probe-*.mjs` 为可选联机检查脚本，会从本机注册配置读取当前运行时令牌；这些配置及令牌不属于发布内容。
