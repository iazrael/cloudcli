# Worker 手动接管权限切换生效

- **状态**: 已实现
- **日期**: 2026-12-22
- **范围**: `server/modules/execution/`、`server/modules/websocket/services/chat-websocket.service.ts`、`server/index.ts`

## 背景

用户在 Worker 会话聊天界面手动切换权限模式（例如切到 `bypassPermissions` / 不限制）后发起新轮次时，`chat-websocket.service.ts` 调用 `executionSessionHook` 未透传前端选择的 `permissionMode`，`execution-kernel.service.ts` 的 `beforeInteractiveSend` 无条件读取旧任务的 `taskPermission(task)` 并覆写 `runtimeOptions.permissionMode`，导致手动切换无效。

## 方案

1. `executionSessionHook` / `executionModule.beforeInteractiveSend` / `kernel.beforeInteractiveSend` 新增可选参数 `requestedPermissionMode?: string`。
2. `chat-websocket.service.ts` 在调用 `executionSessionHook` 时传入当前 `runtimeOptions.permissionMode`。
3. `beforeInteractiveSend` 中：若 `requestedPermissionMode` 通过 `permissionModeSchema` 校验，则按用户手动选择的档位生效并同步更新 worker 会话和任务记录的 `permission_mode`；未传或非法值仍回落 `taskPermission(task)`。

## 验证

- 运行 `server/modules/execution/tests/` 全量单测（含新增手动覆盖权限用例）。
- 运行 `npm run typecheck`、受改文件 `oxlint`、主仓合入 `npm run build`。
