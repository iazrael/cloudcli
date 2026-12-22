# Antigravity 人设草案卡显示修复

> 状态：已完成 · 2026-12-22

## 目标

修复 Antigravity 引擎在 Bot 会话中调用 `bot_profile_propose` 时，界面无法显示人设草案卡（`BotProfileProposalCard`）的问题。

## 根因

1. **工具名与入参包装未解包**：Antigravity 通过 `call_mcp_tool` 间接调用 MCP，实际工具名和参数位于入参 `{ ServerName: "cloudcli-bot", ToolName: "bot_profile_propose", Arguments: { ... } }` 中；`ToolRenderer` 仅匹配 `bot_profile_propose` 与 `mcp__cloudcli-bot__bot_profile_propose`。
2. **连续工具调用被折叠**：`toolGrouping` 未排除 `bot_profile_propose`，导致 `bot_state_get` 与 `bot_profile_propose` 两个连续 `call_mcp_tool` 被合并折进 `MCP x2`。
3. **后端 MCP 结果未统一标准化**：`server/shared/utils.ts` 的 `isMcpToolName` 未包含 `call_mcp_tool`，导致实时流与历史加载跳过 `normalizeMcpToolResult`。

## 改动范围

- `src/modules/chat/tools/configs/managedMcpTools.ts`：新增 `isBotProfileProposalTool` 与 `unwrapBotProfileProposalInput`，识别直接名称与 `call_mcp_tool` 包装的 `bot_profile_propose` 并解包 `Arguments`。
- `src/modules/chat/tools/ToolRenderer.tsx`：改用上述 helper 识别并渲染 `BotProfileProposalCard`。
- `src/modules/chat/utils/toolGrouping.ts`：在 `isGroupableToolMessage` 中排除 `bot_profile_propose`，禁止折进工具组。
- `server/shared/utils.ts`：`isMcpToolName` 增加 `call_mcp_tool`，使实时流与历史消息对 `call_mcp_tool` 结果执行相同的 MCP 拆包。
- 对应单测：`mcp-tool-result.test.ts`、`managedMcpTools.test.tsx`、`toolGrouping.test.ts`。

## 验证与风险

- 验证：运行上述定向单测、全量客户端/服务端相关测试、`typecheck`、`lint` 与 `build`。
- 风险：`isMcpToolName('call_mcp_tool')` 会对所有 Antigravity MCP 调用结果运行 `normalizeMcpToolResult`；该函数对非 MCP envelope 文本保持原样且幂等，无破坏性影响。
