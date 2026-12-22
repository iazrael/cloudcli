import { getIsPWA } from '@/shared/hooks/useDeviceSettings';

const MAX_IPHONE_PORTRAIT_WIDTH_PX = 460;
const MIN_STUCK_HALF_SCREEN_DEFICIT_PX = 180;

function stripInteractiveWidgetDirective(content: string): string {
  return content
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^interactive-widget\s*=/i.test(part))
    .join(', ');
}

function sanitizeIosPwaViewportMeta(): HTMLMetaElement | null {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (!meta) return null;
  const raw = meta.getAttribute('content') ?? '';
  if (/interactive-widget\s*=/i.test(raw)) {
    meta.setAttribute('content', stripInteractiveWidgetDirective(raw));
  }
  return meta;
}

function hasFocusedEditableElement(): boolean {
  let active: Element | null = document.activeElement;
  while (active?.shadowRoot?.activeElement) {
    active = active.shadowRoot.activeElement;
  }
  if (!active) return false;
  if (active instanceof HTMLInputElement) {
    const nonTextInputTypes = new Set(['button', 'checkbox', 'file', 'hidden', 'image', 'radio', 'range', 'reset', 'submit']);
    return !nonTextInputTypes.has(active.type.toLowerCase()) && !active.readOnly && !active.disabled;
  }
  if (active instanceof HTMLTextAreaElement) {
    return !active.readOnly && !active.disabled;
  }
  return active instanceof HTMLElement && active.isContentEditable;
}

function isStuckIphonePortraitHalfScreen(): boolean {
  if (hasFocusedEditableElement()) return false;
  const screenWidth = window.screen?.width ?? 0;
  const screenHeight = window.screen?.height ?? 0;
  const innerWidth = window.innerWidth;
  const docClientHeight = document.documentElement?.clientHeight ?? 0;
  if (screenWidth <= 0 || screenHeight <= 0 || innerWidth <= 0 || docClientHeight <= 0) {
    return false;
  }
  const portraitScreenWidth = Math.min(screenWidth, screenHeight);
  const portraitScreenHeight = Math.max(screenWidth, screenHeight);
  if (portraitScreenWidth > MAX_IPHONE_PORTRAIT_WIDTH_PX) {
    return false;
  }
  if (Math.abs(innerWidth - portraitScreenWidth) > 2 || docClientHeight > portraitScreenHeight) {
    return false;
  }
  return portraitScreenHeight - docClientHeight >= MIN_STUCK_HALF_SCREEN_DEFICIT_PX;
}

/** 在应用入口安装 iOS PWA 状态栏与独立窗口视口恢复兼容处理。 */
export function setupIosPwaStatusBar(): (() => void) | undefined {
  if (!window.CSS?.supports('-webkit-touch-callout', 'none') || !getIsPWA()) {
    return;
  }

  sanitizeIosPwaViewportMeta();

  const strip = document.querySelector<HTMLElement>('.ios-pwa-status-strip');
  if (!strip) return;
  strip.classList.add('is-active');

  let frame: number | undefined;
  let pendingViewportRestore: { meta: HTMLMetaElement; content: string } | null = null;

  const reset = () => {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    strip.style.removeProperty('top');
    if (pendingViewportRestore) {
      pendingViewportRestore.meta.setAttribute('content', pendingViewportRestore.content);
      pendingViewportRestore = null;
    }
  };

  const refresh = () => {
    if (document.visibilityState !== 'visible') {
      reset();
      return;
    }
    sanitizeIosPwaViewportMeta();
    if (frame !== undefined) return;

    // 让 WebKit 先看到色带离开顶边，再在下一帧重新取样；若 iPhone 竖屏无输入焦点却卡在半屏，同步轻触 viewport 触发重排。
    frame = window.requestAnimationFrame(() => {
      strip.style.top = '12px';
      if (isStuckIphonePortraitHalfScreen()) {
        const meta = sanitizeIosPwaViewportMeta();
        if (meta) {
          const cleanContent = stripInteractiveWidgetDirective(meta.getAttribute('content') ?? '');
          pendingViewportRestore = { meta, content: cleanContent };
          meta.setAttribute(
            'content',
            cleanContent ? `${cleanContent}, shrink-to-fit=no` : 'width=device-width, initial-scale=1.0',
          );
        }
      }
      frame = window.requestAnimationFrame(() => {
        strip.style.removeProperty('top');
        if (pendingViewportRestore) {
          pendingViewportRestore.meta.setAttribute('content', pendingViewportRestore.content);
          pendingViewportRestore = null;
          if (window.scrollY !== 0) {
            window.scrollTo(0, 0);
          }
        }
        frame = undefined;
      });
    });
  };

  document.addEventListener('visibilitychange', refresh);
  window.addEventListener('pageshow', refresh);
  refresh();

  return () => {
    document.removeEventListener('visibilitychange', refresh);
    window.removeEventListener('pageshow', refresh);
    reset();
    strip.classList.remove('is-active');
  };
}
