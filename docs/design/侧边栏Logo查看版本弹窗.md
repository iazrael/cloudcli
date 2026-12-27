---
title: 侧边栏 Logo 查看版本弹窗
status: implemented
date: 2026-12-27
---

# 侧边栏 Logo 查看版本弹窗

## 目标

底部部署入口在“已是最新”时隐藏后，用户仍需能直接查看当前运行的 Git 哈希与构建时间，不必进入设置 → 关于。

## 范围

- `src/modules/sidebar/SidebarHeader.tsx`
- `src/modules/sidebar/SidebarContent.tsx`
- `src/modules/version-upgrade/modals/VersionUpgradeModal.tsx`
- `src/modules/version-upgrade/modals/SelfUpdateDialog.tsx`
- `src/modules/i18n/locales/{en,zh-CN,zh-TW}/{sidebar,common}.json`
- 对应单元测试

## 方案

1. **入口**：非平台版（`!IS_PLATFORM`）下，将 `SidebarHeader` 桌面端和移动端的「图标 + 标题 + 版本号」整体包成 `<button>`，点击复用现有 `onShowVersionModal` 打开 `VersionUpgradeModal`。平台版（`IS_PLATFORM`）保留跳转 dashboard 的链接；收起态 `SidebarCollapsed` 不变。`LogoBlock` 内部使用 `<span>` 避免 `<button>` 内嵌块级/标题元素。
2. **版本信息补齐**：
   - `VersionUpgradeModal` 默认分支将 `CloudCLI {currentVersion}` 改为 `CloudCLI {formatBuildVersion(currentVersion, BUILD_INFO.commit)}`，并在 `BUILD_INFO.buildTime` 非空时展示构建时间。
   - `SelfUpdateDialog` 在 `BUILD_INFO.buildTime` 非空时展示构建时间（`!npm` 模式放入信息列表 `<dl>`；`npm` 模式紧随版本行展示哈希与构建时间）。
3. **文案**：补充 `sidebar:tooltips.viewVersion` 和 `common:versionUpdate.buildTime`（`en` / `zh-CN` / `zh-TW`）。

## 验证

- 新增/更新 `sidebarHeaderVersionEntry.test.tsx`、`VersionUpgradeModal.test.tsx`、`SelfUpdateDialog.test.tsx`。
- 运行相关前端测试、`npm run test:client`、`npm run typecheck`、`npm run lint`、`npm run build:client`。
- 在 worktree 独立预览端口（`3011`/`3012`）启动后用浏览器目视检查桌面端、窄屏与移动端效果。
