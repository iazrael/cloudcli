# Bot 卡片引擎名改为图标

> 状态：已完成 · 基准：6a6dd995 / 2026-12-25
- **范围**: `src/modules/bots/SidebarBotsList.tsx`、`src/modules/bots/tests/botsFrontend.test.tsx`

## 目标

侧边栏 Bots 列表卡片底部标签行将引擎文字替换为对应引擎 logo，释放横向空间、避免窄屏折行，并与对话列表的引擎标识保持一致。

## 方案

在 `SidebarBotsList` 的 Bot 卡片底部标签行中，将原有的 `getProviderDisplayName(bot.defaultProvider)` 文字标签替换为复用 `LLMProviderLogo` 的小图标容器（`rounded bg-muted/70 p-[3px] text-foreground`，内含 `h-3 w-3` logo），外层保留 `title={providerDisplayName}` 供桌面端悬停查看完整引擎名。不改接口与数据结构。

## 验证

- `npx vitest run src/modules/bots/tests/botsFrontend.test.tsx`（覆盖 Bot 卡片渲染引擎 logo 与 tooltip，且不展示引擎文字标签）。
- `npm run typecheck`、`npm run lint`、`npm run build:client`。
- 移动端宽度下目视截图核对。

## 风险

- 无：纯前端展示改动，不触接口与存储。
