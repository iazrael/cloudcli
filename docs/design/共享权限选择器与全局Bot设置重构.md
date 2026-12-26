---
title: 共享权限选择器与全局 Bot 设置重构
status: implemented
date: 2026-12-26
---

# 共享权限选择器与全局 Bot 设置重构

## 目标

1. 统一全站 4 处权限模式选择器的视觉语言（图标、语义色阶）与交互范式：不再平铺多张卡片，改为**只显示当前生效的权限模式，点击弹出选项列表**，让用户一眼看清当前状态。
2. 重构系统设置中的「全局 Bots 设置」（后台整理模型、向量检索、外接知识库），与单 Bot 配置页保持一致的“开关驱动展开 + `?` 提示收起说明”风格。

## 范围

- `src/shared/ui/HelpTip.tsx`（从 `bots` 模块提升为跨模块共享 UI）
- `src/shared/ui/PermissionModePicker.tsx`（共享权限模式视觉元数据 `getPermissionModeAppearance` 与弹出列表组件 `PermissionModePicker`）
- `src/shared/ui/index.ts`（导出 `HelpTip`、`PermissionModePicker`、`getPermissionModeAppearance`）
- `src/modules/chat/composer/ComposerPermissionMenu.tsx`（复用共享图标与语义色阶）
- `src/modules/bots/BotFormModal.tsx`（权限区从 2×2 平铺卡片改为 `PermissionModePicker`）
- `src/modules/settings/tabs/agents-settings/sections/content/PermissionsContent.tsx`（5 个引擎的权限列表统一复用 `PermissionModePicker`）
- `src/modules/scheduled-jobs/ScheduledJobForm.tsx`（权限 `<select>` 升级为 `PermissionModePicker`）
- `src/modules/settings/tabs/BotMemorySettingsTab.tsx`、`BotConsolidationSettingsSection.tsx`、`BotExternalMemorySection.tsx`（全局 Bots 设置重构）
- 相关前端单元测试同步与补充

## 方案

1. **共享权限元数据**：`plan`（灰蓝/Eye）、`default`（天蓝/ShieldCheck）、`acceptEdits`（翠绿/Zap）、`auto`（蓝色/Bot）、`bypassPermissions`（琥珀/ShieldAlert）统一定义于 `src/shared/ui/PermissionModePicker.tsx`。
2. **只显示当前生效项**：`PermissionModePicker` 主体为一张带语义色图标框、名称、简短说明和下拉箭头的触发卡；点击通过 Portal 弹出 `ComposerMenuSurface` 菜单列表（不被弹窗 `overflow-hidden` 裁切），选中项带明显高亮与勾选标记。
3. **全局 Bots 设置降噪**：向量检索关闭时折叠表单字段、保留一键启用预设（oMLX / Ollama）；冗余常驻说明统一收入 `HelpTip`。

## 验证

- 单元测试：运行 `botsFrontend.test.tsx`、`composerPermissionMenu.test.tsx`、`agentsPermissionsTabs.test.tsx`、`scheduledJobForm.test.tsx`、`botMemorySettings.test.tsx`。
- 静态检查与构建：`npx oxlint`、`npm run typecheck`、`npm run build:client`。
- 视觉检查：Playwright 截取 Bot 配置（权限触发卡 + 展开列表）、系统设置 → Bots（后台模型 + 检索与知识库）、系统设置 → 引擎权限画面目视确认。

## 风险与回滚

- 仅涉及前端展示层组件与本地测试，不修改后端接口和权限校验语义。
- `BotFormModal` 中权限控件由 `radiogroup` 改为触发式菜单按钮，需同步更新 `botsFrontend.test.tsx` 中对应交互断言。
