# 编排任务 postCreate 放行、默认权限与 Codex 会话透传修复

- **状态**: 已实现
- **日期**: 2026-12-22
- **范围**: `server/modules/execution/`

## 背景与根因

1. **Codex 派发 Worker 无任务卡片且权限退回 `default`**：`execution-managed-mcp.service.ts` 注册全局 `cloudcli-execution` MCP 时未传 `envVars: ['CLOUDCLI_EXECUTION_SESSION']`，导致 Codex 写入 `env_vars = []`。Codex 按 `env_vars` 白名单过滤子进程环境变量，`execution-mcp.js` 拿不到 `CLOUDCLI_EXECUTION_SESSION`，请求退化为 `external` 调用（`coordinator_session_id = NULL`），聊天底部 `ExecutionTaskStrip` 查不到任务，也不继承总控权限。
2. **`postCreate` 逐次审批**：用户已在设置中显式开启 `allowWorktreePostCreate`（仅对可信仓库开启），但 `execution-kernel.service.ts` 仍对非 `bypassPermissions` 任务逐次弹窗审批，阻塞自动执行的 Worker。
3. **未指定权限默认偏低**：非会话入口（UI / external）未传 `permissionMode` 时默认落到 `default`，导致 Worker 频繁请求编辑授权。

## 改动方案

1. `server/modules/execution/execution-managed-mcp.service.ts`：注册 `cloudcli-execution` 时补充 `envVars: ['CLOUDCLI_EXECUTION_SESSION']`，使 Codex 等按白名单透传环境变量的引擎能把总控会话 ID 传入 MCP bridge。
2. `server/modules/execution/execution-kernel.service.ts`：
   - 开启 `allowWorktreePostCreate` 且未传 `skipWorktreeInit` 时直接执行 `postCreate`（保留设置复核、路径校验、脚本内容一致性校验、独立进程组取消与回滚）。
   - 非会话入口未传 `permissionMode` 时默认使用 `acceptEdits`。
3. 同步更新 `server/modules/execution/tests/` 对应单测，并新增 Codex `env_vars` 注册单测。

## 验证

- 运行 `server/modules/execution/tests/` 全量单测。
- 运行 `npm run typecheck`、`npm run lint`、`npm run build`。

## 风险

- `allowWorktreePostCreate` 开启后将自动执行仓库 `nexus.config.json` / `.cloudcli/worktree.json` 的 `postCreate` 命令，不再逐次弹窗；该开关默认关闭且界面已提示仅在可信仓库开启。
- Codex 用户需重启服务（或重新触发受管 MCP 同步）以更新 `~/.codex/config.toml` 中的 `env_vars`。
