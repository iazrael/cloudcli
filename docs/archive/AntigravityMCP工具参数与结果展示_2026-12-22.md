# Antigravity MCP 工具参数与结果展示

> 已存档：已完成。现行文档见 [聊天链路](../core/chat.md)

> 状态：已完成 · 2026-12-22

## 目标

让 Antigravity 引擎的 `call_mcp_tool` 调用与其他引擎的 MCP 工具保持一致：支持折叠展开查看 `Arguments` 入参与返回结果，并对内置托管 MCP 显示本地化可读标题、来源徽章和入参语义摘要。

## 根因

1. `src/modules/chat/tools/configs/toolConfigs.ts` 将 `call_mcp_tool` 配置为 `input.type: 'one-line'` 且 `result.hideOnSuccess: true`，只渲染一行 `MCP / ServerName/ToolName`，无法展开查看参数与成功结果。
2. `src/modules/chat/tools/configs/managedMcpTools.ts` 的 `resolveMcpToolPresentation` 与 `summarizeManagedMcpToolInput` 仅解析 `mcp__<server>__<tool>` 或裸工具名，未解包 Antigravity `call_mcp_tool` 的 `{ ServerName, ToolName, Arguments }` 包装。
3. `src/modules/chat/tools/ToolRenderer.tsx` 对非托管 `call_mcp_tool` 退化调用 `formatToolDisplayName('call_mcp_tool')`，会暴露内部包装名而非实际 MCP 工具名。

## 改动范围

- `src/modules/chat/tools/configs/managedMcpTools.ts`：新增 `unwrapAntigravityMcpCall`，在 `resolveMcpToolPresentation` 与 `summarizeManagedMcpToolInput` 中解包 `call_mcp_tool` 的 `ServerName`/`ToolName`/`Arguments`，复用现有托管 MCP 元数据与第三方 MCP 展示逻辑。
- `src/modules/chat/tools/configs/toolConfigs.ts`：
  - 将 `call_mcp_tool` 改为 `collapsible`（默认折叠，展开展示 `Arguments` JSON 与内联 `Output` 结果，移除 `hideOnSuccess: true`）。
  - 保留 `label: 'MCP'` 供连续工具分组头使用，`title` 优先取 `toolAction`/`toolSummary`，其次摘要 `Arguments`，最后回退 `ServerName/ToolName`。
  - `extractToolResultText` 对 `call_mcp_tool` 同样执行 `readWrappedMcpText` 拆包兜底。
- `src/modules/chat/tools/ToolRenderer.tsx`：非托管 `call_mcp_tool` 的显示名使用解包后的工具名（`ToolName` / `ServerName/ToolName`），悬停提示展示来源 server 与真实工具名。
- 对应单测：`managedMcpTools.test.tsx`、`agyBackgroundTaskList.test.ts`。

## 验证与风险

- 验证：运行 `managedMcpTools.test.tsx`、`agyBackgroundTaskList.test.ts`、`mcpToolOutput.test.tsx`，以及 `npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build:client`。
- 风险：`call_mcp_tool` 改为 `collapsible` 后默认仍折叠，不增加聊天流纵向噪音；错误结果走既有 `ToolErrorDisplay` 红色展开路径，不受影响。
