---
title: 会话列表 IM 来源图标
status: implemented
date: 2026-12-26
---

# 会话列表 IM 来源图标

## 目标

侧边栏三处会话列表的 bot 标记按会话来源区分，行首模型 logo 不动：

| 会话来源 | 标记图标 |
| --- | --- |
| IM 渠道会话（微信 / Slack DM） | 对应平台图标（复用 `ImPlatformIcon`），不再显示 🤖 |
| 非 IM 的 Bot 会话（定时任务、手动开的 Bot 会话） | 🤖（lucide `Bot`，现状不变） |
| 普通会话 | 无标记（现状不变） |

三处列表：① 项目 tab 会话列表（`SidebarSessionItem`）② 「对话」tab 最近对话（`SidebarRecentConversations`）③ Bots tab Bot 展开的会话（同样走 `SidebarSessionItem`，`nested`）。

## 方案

数据流：`im.db`（`im_conversations × im_connections`，`status='active'`）→ hook 注入两个会话列表服务 → DTO 增加 `imChannelType` → 前端按值选图标。

1. **im db**：`createImDatabaseService` 增加 `getActiveSessionPlatforms(sessionIds): Map<sessionId, ImPlatform>`；join 取 `im_connections.platform`；库不可用/未初始化时返回空 Map（列表路径不允许抛错）。
2. **共享类型**：`server/shared/types.ts` 增加 `ImSessionPlatformLookup = (sessionIds: string[]) => Map<string, ImPlatform>`。
3. **消费服务**各自定义 hook + setter（沿用 `setSessionInvalidationHook` 的组合根注入模式，不反向 import `im-channels`）：
   - providers `sessions.service.ts`：`listRecentSessions` 每页批量查一次，`RecentSessionListItem` 增加 `imChannelType: ImPlatform | null`。
   - projects `projects-with-sessions-fetch.service.ts`：`mapSessionRowToSummary` 增加映射参数，两处 `rows.map` 前批量查一次，`SessionSummary` 增加 `imChannelType: ImPlatform | null`。
4. **组合根**：`server/index.ts` 把两个 setter 接到 `imChannelsModule.db.getActiveSessionPlatforms`。
5. **前端类型**：`ProjectSession`、`ArchivedSessionListItem`、`RecentConversationListItem`（Pick 集合）增加可选 `imChannelType?: ImPlatform | null`，API 载荷加字段即可透传。
6. **渲染**：
   - `SidebarSessionItem` 的 `botIndicator`：有 `botId` 时，`imChannelType` 有值渲染 `ImPlatformIcon`（ariaLabel 标平台名），否则渲染 `Bot`；同时去掉 `!nested` 限制，让 Bots tab 行也显示来源标记。
   - `SidebarRecentConversations` 的 bot 徽章内图标同规则替换。
   - `ImPlatformIcon` 增加可选 `ariaLabel`，设置时以 `role="img"` 暴露给无障碍树（也是测试锚点）。

## 验证

- server：im db 新方法单测（内存库 + 建连接/会话 → 断言映射；未初始化返回空 Map）；projects fetch / recent sessions 带 hook 的映射断言。
- 前端：`SidebarSessionItem` 三种来源的图标断言、`SidebarRecentConversations` 徽章图标断言。
- `npm run typecheck`、`npm run lint`、`npm run build`；worktree dev 起服务目视检查（dev 环境 IM 默认关闭，以组件测试为主要验证手段，截图尽力而为）。

## 风险与取舍

- 去掉 `!nested` 后，Bots tab 的机器会话行会新增 🤖 标记、项目树里 fork 父提示行也会带标记——均为预期效果。
- im db 未初始化或损坏时返回空 Map，IM 会话图标退化为 🤖，不影响列表加载。
- 每次列表请求对 `im.db` 多一次小表查询（仅 active 会话映射，量级极小）。
- 存档列表本次不带 `imChannelType`（存档视图不显示该标记，超出本次范围）。
