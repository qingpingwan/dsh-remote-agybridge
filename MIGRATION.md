# 从 `dsh-remote-bridge` 迁移到 `dsh-remote-agybridge`

## 迁移步骤

1. **禁用或卸载旧版 `dsh-remote-bridge`**（避免 `~/.gemini/config/mcp_config.json` 同时存在 `dsh-remote-bridge` 与 `dsh-remote-agybridge` 两个暴露相同 `rw_*` 工具的服务器）。
2. **安装 `dsh-remote-agybridge`**：在 DSH **设置 → 插件 → 添加插件** 中输入 `github:qingpingwan/dsh-remote-agybridge`，或安装已克隆的本目录。
3. **确认设置页**：打开 DSH Web → 设置 → **远程agy桥接**，确认：
   - 桥接状态显示正常；
   - 点击各 SSH 名称右侧的「测试」按钮，确认每台服务器均可独立连通。
4. **重启已打开的 Antigravity CLI 进程 / 新开对话**：使新的 MCP 与 Hook 配置生效。

## 与 `dsh-agy-link` 的兼容性

- `dsh-remote-agybridge` 在 `hooks.json` 中使用键名 `dsh-remote-agybridge-<pid>`，绝不触碰 `dsh-agy-link` 的 `dsh-agy-ask-*` 键。
- 在 `mcp_config.json` 中使用键名 `dsh-remote-agybridge`，绝不触碰 `dsh-tools-*` 键。
- 卸载或重载时按 OT 语义还原文件；若期间有其他进程修改过配置文件，仅删除自己的键，不回滚他人改动。

## v0.3.1 修复：PreToolUse Hook 空输出导致 MCP 调用被拒

- **症状**：Antigravity CLI 中调用 `rw_*` 工具报
  `tool call denied by pre-tool hook:`（冒号后为空），宿主端无任何拒绝日志。
- **根因**：`bridge.mjs --hook-pre-tool` 在 sidechannel 模式下 fail-open 输出裸 `{}`。
  但 agy 的 `PreToolUse` 契约要求 stdout 必须携带显式 `decision` 字段
  （`allow`/`deny`/`ask`/`force_ask`），部分运行时构建对缺失 `decision` 按 fail-closed
  处理，直接拒绝该次工具调用。
- **修复**：所有 fail-open 路径与 sidechannel 成功路径统一输出
  `{"decision":"allow"}`（overwrite 模式仍输出 `decision:"allow"` + `overwrite` ticket）。
  Hook 任何异常都不会阻断工具执行。
- **生效方式**：Hook 每次调用都新起 `node bridge.mjs` 进程读取最新脚本，
  **无需重启 DSH 宿主**；已打开的 agy 会话下一次工具调用即生效。
