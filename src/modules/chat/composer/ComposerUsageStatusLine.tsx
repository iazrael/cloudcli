import { memo } from 'react';

import { formatTokenCount, readTokenUsageTotals } from '@/modules/chat/composer/tokenUsage';

// Occupancy past these ratios turns the bar and numbers amber, then red; the
// composer carried no usage thresholds before this line.
const USAGE_AMBER_RATIO = 0.7;
const USAGE_RED_RATIO = 0.9;

type ComposerUsageStatusLineProps = {
  tokenBudget: Record<string, unknown> | null;
};

/**
 * Rendered by chat's ChatComposer as the composer's persistent context-usage
 * status line on every breakpoint (2026-12-21: the desktop numeric chip folded
 * into this one shared line): "198K / 1.0M" right-aligned above a full-width
 * usage bar that doubles as the divider between the textarea and the footer
 * tools (ChatComposer drops the footer's border-t while this renders, so the
 * reading never adds a second rule). A passive reading: the full-width bar
 * sat right above the footer tools and a tap target there was constantly
 * mis-hit on phones, so the token breakdown moved to the footer's usage
 * button (ChatComposer).
 */
function ComposerUsageStatusLine({ tokenBudget }: ComposerUsageStatusLineProps) {
  const { usedTokens, contextWindow } = readTokenUsageTotals(tokenBudget);
  // Without a known window there is nothing to measure against, so the line
  // vanishes instead of reading 0 / 0.
  if (contextWindow <= 0) {
    return null;
  }

  // Clamp at 100%: a turn can overshoot the window before compaction lands.
  const ratio = Math.min(1, usedTokens / contextWindow);
  const fillClass =
    ratio >= USAGE_RED_RATIO ? 'bg-red-500' : ratio >= USAGE_AMBER_RATIO ? 'bg-amber-500' : 'bg-primary';
  const textClass =
    ratio >= USAGE_RED_RATIO
      ? 'text-red-500'
      : ratio >= USAGE_AMBER_RATIO
        ? 'text-amber-500'
        : 'text-muted-foreground';

  return (
    <div className="block w-full text-left">
      <span className="flex justify-end px-3 pb-1.5">
        <span className={`shrink-0 text-[11px] tabular-nums leading-none ${textClass}`}>
          {formatTokenCount(usedTokens)} / {formatTokenCount(contextWindow)}
        </span>
      </span>
      {/* The track doubles as the composer's divider: it sits flush against the
          footer, whose border-t is dropped while this line renders, so the
          reading never adds a second rule under the textarea. */}
      <span className="block h-[3px] w-full overflow-hidden bg-muted">
        <span className={`block h-full ${fillClass}`} style={{ width: `${Math.round(ratio * 100)}%` }} />
      </span>
    </div>
  );
}

/** Memoized: the composer re-renders on every keystroke and these numbers only move when a turn ends. */
export default memo(ComposerUsageStatusLine);
