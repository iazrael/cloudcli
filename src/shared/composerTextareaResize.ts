/**
 * Auto-size measurement shared by the chat composer textarea and the
 * `ExpandableTextarea` form primitive (moved here from the chat module when
 * the latter became the second consumer).
 */
export type ComposerTextareaResizeResult = {
  /** Whether the textarea content currently spans more than two lines. */
  expanded: boolean;
  /** Resolved line-height in pixels, cached by callers to avoid repeated getComputedStyle lookups. */
  lineHeight: number;
  /** True when resizing was skipped (e.g. fullscreen flex layout or already pinned at maxHeight). */
  skipped: boolean;
};

const MIN_TEXTAREA_HEIGHT_PX = 22;
const DEFAULT_LINE_HEIGHT_PX = 24;
/** Tolerance in pixels so default two-line textareas do not trigger fullscreen prematurely. */
const EXPANDED_LINE_TOLERANCE_PX = 2;

function readPositiveMaxHeightPx(target: HTMLTextAreaElement): number | null {
  const raw = window.getComputedStyle(target).maxHeight;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function readVerticalPaddingPx(target: HTMLTextAreaElement): number {
  const computed = window.getComputedStyle(target);
  const top = Number.parseFloat(computed.paddingTop);
  const bottom = Number.parseFloat(computed.paddingBottom);
  return (Number.isFinite(top) ? top : 0) + (Number.isFinite(bottom) ? bottom : 0);
}

function readVerticalBorderPx(target: HTMLTextAreaElement): number {
  const computed = window.getComputedStyle(target);
  if (computed.boxSizing !== 'border-box') {
    return 0;
  }
  const top = Number.parseFloat(computed.borderTopWidth);
  const bottom = Number.parseFloat(computed.borderBottomWidth);
  return (Number.isFinite(top) ? top : 0) + (Number.isFinite(bottom) ? bottom : 0);
}

function resolveLineHeightPx(target: HTMLTextAreaElement, cachedLineHeight: number | null): number {
  if (cachedLineHeight && Number.isFinite(cachedLineHeight) && cachedLineHeight > 0) {
    return cachedLineHeight;
  }
  const parsed = Number.parseInt(window.getComputedStyle(target).lineHeight, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_LINE_HEIGHT_PX;
}

/**
 * Auto-sizes a textarea without jittering long drafts.
 *
 * - In fullscreen mode (`data-fullscreen-editor="true"`), height is owned by flex layout.
 * - When the textarea is already pinned to its CSS `max-height` ceiling and still
 *   overflows, skip the `height = 'auto'` collapse-and-measure round-trip so typing
 *   inside long text never resets `scrollTop` or jumps the caret.
 * - Whenever measurement is required, clamp the written height to `max-height` and
 *   restore `scrollTop` immediately afterwards.
 * - `expanded` subtracts vertical padding so 1–2 lines of text stay compact and
 *   the fullscreen button only appears once content exceeds two lines.
 */
export function resizeComposerTextarea(
  target: HTMLTextAreaElement,
  cachedLineHeight: number | null = null,
): ComposerTextareaResizeResult {
  const lineHeight = resolveLineHeightPx(target, cachedLineHeight);
  const verticalPadding = readVerticalPaddingPx(target);
  const verticalBorder = readVerticalBorderPx(target);
  const twoLineThreshold = lineHeight * 2 + EXPANDED_LINE_TOLERANCE_PX;

  if (target.dataset.fullscreenEditor === 'true') {
    const expanded = target.scrollHeight - verticalPadding > twoLineThreshold;
    return { expanded, lineHeight, skipped: true };
  }

  const maxHeight = readPositiveMaxHeightPx(target);
  if (
    maxHeight !== null
    && target.clientHeight + verticalBorder >= maxHeight - 1
    && target.scrollHeight > target.clientHeight + 1
  ) {
    return {
      expanded:
        target.scrollHeight - verticalPadding > twoLineThreshold
        || maxHeight - verticalPadding - verticalBorder > twoLineThreshold,
      lineHeight,
      skipped: true,
    };
  }

  const prevScrollTop = target.scrollTop;
  target.style.height = 'auto';
  const rawHeight = Math.max(MIN_TEXTAREA_HEIGHT_PX, target.scrollHeight + verticalBorder);
  const nextHeight = maxHeight !== null ? Math.min(rawHeight, maxHeight) : rawHeight;
  target.style.height = `${nextHeight}px`;

  if (target.scrollTop !== prevScrollTop) {
    target.scrollTop = prevScrollTop;
  }

  return {
    expanded: rawHeight - verticalPadding - verticalBorder > twoLineThreshold,
    lineHeight,
    skipped: false,
  };
}
