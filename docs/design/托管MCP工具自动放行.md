# 托管 MCP 工具自动放行

- **状态**: 已实现
- **日期**: 2026-12-22
- **范围**: `server/shared/`、`server/modules/providers/list/{antigravity,claude,zcode}/`

## 背景

CloudCLI 主动向智能体注入的三组受管 MCP（`cloudcli-bot`、`cloudcli-execution`、`cloudcli-scheduled-tasks`）均在服务端内置了自己的鉴权、租户/Bot 隔离与边界检查。在 `default` / `acceptEdits` 权限模式下，各引擎仍会对这些工具弹出“允许一次”确认卡，既打断日常对话，也会阻塞 Bot 自动巡检。

## 方案

1. `server/shared/utils.ts`（经 `server/shared/index.ts` 导出）：新增 `isAutoApprovedManagedMcpTool(toolName, input)`，识别：
   - `mcp__<server>__<tool>`（Claude / ZCode）
   - `call_mcp_tool` 且 `input.ServerName` / `input.serverName` 为受管 server（Antigravity ACP）
   - 去掉前缀的内置 Bot 工具名（`MANAGED_MCP_TOOL_NAMES`）
   受管白名单固定为 `cloudcli-bot`、`cloudcli-execution`、`cloudcli-scheduled-tasks`。
2. 三个引擎的权限拦截点接入自动放行：
   - **Antigravity** (`antigravity-runtime.provider.ts`)：`session/request_permission` 命中时直接回复 `{ outcome: { outcome: 'selected_once', optionId } }`，不发 `permission_request` 卡片。
   - **Claude** (`claude-runtime.provider.ts`)：`canUseTool` 在 `disallowedTools` 检查之后命中时直接返回 `{ behavior: 'allow', updatedInput: input }`。
   - **ZCode** (`zcode-run-lifecycle.ts`)：`interaction/requestPermission` 命中时直接返回 `{ result: { decision: 'allow' } }`。

## 验证

- 新增单元测试覆盖 `isAutoApprovedManagedMcpTool` 正反路径及 ZCode 权限回调自动放行。
- 运行相关单测、`npm run typecheck`、受改文件 `oxlint`、主仓合入 `npm run build`。
