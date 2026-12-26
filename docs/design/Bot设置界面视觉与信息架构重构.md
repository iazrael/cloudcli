---
title: Bot 设置界面视觉与信息架构重构
status: implemented
date: 2026-12-26
---

# Bot 设置界面视觉与信息架构重构

## 目标

解决 Bot 配置弹窗（基本与人设、自动化与记忆、IM 连接）存在的文字堆砌、控件形态单一、开关与内容无视觉层级、整体排版平淡的问题：让布局、控件形态、状态色和图标承担主要表达，次要规则收进按需悬浮提示（Tooltip）。

## 范围

- `src/modules/bots/BotSettingsPrimitives.tsx`（新增模块内私有基础组件：`BotSettingsSwitch`、`HelpTip`）
- `src/modules/bots/BotFormModal.tsx`（统一 Tab 图标、分区卡片布局、权限模式升级为 4 档语义色阶卡片、精简人设卡与新建提示）
- `src/modules/bots/BotAutomationTab.tsx`（开关驱动折叠/展开、时段单行紧凑排布、长说明收入 `HelpTip`）
- `src/modules/bots/BotImChannelsTab.tsx`（精简头部与空态、启停改用 `BotSettingsSwitch`、Slack 高级参数折叠、连接卡片状态灯与信息分层）
- `src/modules/i18n/locales/{zh-CN,en,zh-TW}/bots.json`（补齐短标签与精简副标文案，保留旧 key 兼容）
- `src/modules/bots/tests/botsFrontend.test.tsx`、`src/modules/bots/tests/botImChannelsTab.test.tsx`（同步与补充交互测试）

## 方案

1. **信息降噪**：将原本常驻在字段下方的 30～60 字规则说明移入 `HelpTip` 悬浮提示；主界面仅保留短标题与 4～10 字状态/副标。
2. **控件语义化**：
   - 权限模式由 `<select>` 改为 2×2 `radiogroup` 视觉卡片，配图标与安全色阶（规划/默认/自动编辑/免审批）；免审批仍保留显式风险确认勾选。
   - 自动化 tab 的“定时梦境整理”与“工作台自主复查”改为开关驱动：关闭时折叠细项并视觉降噪，开启时亮起边框并展开时间与模型设置。
   - IM 连接卡片用状态灯 + `BotSettingsSwitch` 替代纯文字启停按钮；活跃会话在空态时折叠为单行摘要。
3. **布局节奏**：基本设置拆分为“身份与模型”、“权限边界”、“角色人设”三张分组卡片；Tab 栏补齐三项图标。

## 验证

- 单元测试：`npx vitest run src/modules/bots/tests/botsFrontend.test.tsx src/modules/bots/tests/botImChannelsTab.test.tsx`
- 类型检查与构建：`npm run typecheck && npm run build:client`
- 视觉检查：在 worktree 独立端口启动 dev 服务，通过浏览器打开 Bot 配置弹窗截图目视检查三个 Tab 的亮/暗模式与开关态。

## 风险与回滚

- 仅涉及前端展示层与本地测试，不修改后端接口、数据结构或权限校验逻辑。
- `BotFormModal` 中权限控件从 `<select>` 改为 `role="radiogroup"` / `role="radio"`，需同步更新前端测试中对该控件的查询方式。
