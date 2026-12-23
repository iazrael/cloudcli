# iPhone PWA 半屏视口修复

> 已存档：方案已落地。现行文档见 [前端架构](../core/frontend.md)
> 状态：已落地 · 基准：6b9a77be / 2026-12-22
> 分支：`fix/ios-pwa-half-screen`
> 目标：修复 iPhone 独立窗口 PWA 从桌面/Spotlight/通知打开或从后台切回时，在无软键盘弹出且输入框未聚焦状态下工作区仅占上半屏（下半屏残留 `--background` 空白）的问题。

## 问题与根因

1. **iOS Standalone PWA 下 `interactive-widget=resizes-content` 在后台收起键盘或带键盘切入时卡死布局视口**
   - `index.html` 全局启用了 `interactive-widget=resizes-content`。非 PWA iOS Safari 需要它来获取底部液态玻璃浮动地址栏上方的完整 `345px` 画布；但 iOS Standalone PWA 无浏览器地址栏（`adjustedContentInset.bottom = 0`）。
   - 当用户在键盘弹起态上滑回桌面/锁屏，或从 Spotlight 搜索/系统通知（他处系统键盘尚未收完）唤起 PWA 时，WebKit 将 `WKContentView` 与 `position: fixed; inset: 0` 包含块收缩至半屏（`~377–440px`），随后键盘在后台/转场中被系统收起，WebKit 漏发回弹布局，导致 `.workspace-viewport-fixed` 的 `bottom: 0` 持续停留在半屏。
2. **`useVisualViewportKeyboardOffset` 挂起/恢复生命周期与未聚焦基线污染**
   - `visibilitychange` 未区分 `hidden` 与 `visible`：切入后台时 `activeElement` 仍停留在可编辑元素且视口尚处半屏，不仅取消了待执行的 `focusout` 恢复定时器，还把 `data-keyboard-open="true"` 与半屏 `--visual-viewport-height` 保留进后台快照；回到前台时仅在 `0ms` 同步采样一次，若 WebKit 几何尚未回弹或 `activeElement` 残留焦点，即锁死半屏高度。
   - `focusout-50ms` 或刚回前台时键盘收起动画尚未完成，`!editableFocused` 分支直接执行 `unfocusedLayoutHeight = docClientHeight`，把全屏未聚焦基线覆盖为半屏值。

## 范围与方案

1. **仅在非 iOS Standalone PWA 启用 `interactive-widget=resizes-content`（`index.html` + `src/shared/iosPwaStatusBar.ts`）**
   - `index.html` 静态 `<meta name="viewport">` 默认不含 `interactive-widget=resizes-content`，紧随其后的同步内联脚本在 `!(CSS.supports('-webkit-touch-callout', 'none') && standalone)` 时追加 `, interactive-widget=resizes-content`，保留非 PWA iOS Safari 与 Android/桌面端原行为，同时让 iOS Standalone PWA 始终维持全屏固定布局视口，由 `visualViewport` 经典路径承接键盘高度。
   - `setupIosPwaStatusBar` 初始化时兜底剥离 viewport meta 上残留的 `interactive-widget` 指令；在启动、`visibilitychange -> visible`、`pageshow` 的双帧 rAF 刷新中，若检测到 iPhone 竖屏全宽下无聚焦输入但 `screen.height - docClientHeight >= 180`（如 Spotlight 带键盘冷启动残留半屏），临时轻触 viewport meta 并在下一帧还原以触发 WebKit 重算布局视口。
2. **加固 `useVisualViewportKeyboardOffset` 挂起清理、前台多帧重采样与基线保护**
   - 切入后台（`visibilitychange -> hidden` / `pagehide`）：若软键盘正处于打开态或运行于 iOS WebKit，主动 `blur()` 当前聚焦的可编辑元素并立即 `clearKeyboardViewport()`（桌面端无软键盘标签页切换不触发 `blur`）。
   - 回到前台（`visibilitychange -> visible` / `pageshow`）：iOS WebKit 下兜底解除残留可编辑焦点，开启 `600ms` 布局恢复保护期，立即采样并按 `[50, 200, 450]ms` 多帧重采样，归零非聚焦残留 `scrollY`。
   - 基线高度保护：键盘关闭与前台恢复的 `600ms` 过渡窗口内（视口宽度未变时），`unfocusedLayoutHeight` 仅取 `Math.max(unfocusedLayoutHeight, docClientHeight)`，防止半屏过渡帧写小全屏基线；`focusout` 补采扩展为 `[50, 220, 450]ms`。

## 验证与风险

- **验证**：`iosPwaStatusBar.test.ts` 验证 viewport meta `interactive-widget` 剥离与 iPhone 竖屏半屏卡死时的双帧重排自愈；`visualViewportKeyboardOffset.test.tsx` 验证后台挂起主动清理焦点、前台延迟回弹不锁半屏、以及 `focusout` 半屏过渡帧不污染 `unfocusedLayoutHeight` 基线；跑通 `test:client`、`typecheck`、`lint`、`build:client`。
- **风险与回滚**：仅改变 iOS Standalone PWA 的 `interactive-widget` 策略与键盘视口生命周期边界，非 PWA iOS Safari 与桌面/Android 路径不变；独立分支提交，若有回归可单提交回滚。
