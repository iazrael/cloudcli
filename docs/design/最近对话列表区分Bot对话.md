# 最近对话列表区分 Bot 对话

> 状态：已完成 · 基准：995c2cd2 / 2026-12-24
- **范围**: `src/modules/sidebar/SidebarRecentConversations.tsx`、`src/modules/sidebar/tests/recentConversationRowActions.test.tsx`

## 目标

侧边栏「对话」tab 的最近对话列表中，Bot 对话与普通项目对话在视觉上能够一眼区分，且不挤占标题宽度。

## 方案

后端 `GET /api/sessions/recent` 已返回每条会话的 `botId`，无需改动接口或数据结构。在 `SidebarRecentConversations` 第二行归属信息处：

- 当 `conversation.botId` 非空时，用主色淡底徽章（`bg-primary/10 text-primary`）包裹 `lucide-react` 的 `<Bot aria-label="Bot" />` 图标与 `projectDisplayName`，保持 `min-w-0` + `truncate` 防止长名称挤掉右侧时间/状态。
- 当 `conversation.botId` 为空时，维持原有纯文本 `projectDisplayName` 渲染不变。

## 验证

- `npx vitest run src/modules/sidebar/tests/recentConversationRowActions.test.tsx`（覆盖 Bot 会话渲染徽章与普通会话不渲染徽章）。
- `npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build:client`。
- 启动开发服务后浏览器截图目视核对。

## 风险

- 无：纯展示改动，不触及接口、状态或存储。
