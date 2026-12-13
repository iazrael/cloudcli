import { memo } from 'react';
import { useTranslation } from 'react-i18next';

import { formatTokenCount, readTokenUsageTotals } from '@/modules/chat/composer/tokenUsage';

// Occupancy past these ratios turns the bar and numbers amber, then red; the
// composer carried no usage thresholds before this line.
const USAGE_AMBER_RATIO = 0.7;
const USAGE_RED_RATIO = 0.9;

type ComposerUsageStatusLineProps = {
  tokenBudget: Record<string, unknown> | null;
  onShowTokenUsage: () => void;
};

/**
 * Rendered by chat's ChatComposer as the mobile composer's persistent
 * context-usage status line — a full-width bar plus "198K / 1.0M" between the
 * textarea and the footer tools, so the reading no longer lives only behind
 * the ＋ panel. Click opens the token breakdown.
 */
function ComposerUsageStatusLine({ tokenBudget, onShowTokenUsage }: ComposerUsageStatusLineProps) {
  const { t } = useTranslation();
  const { usedTokens, contextWindow } = readTokenUsageTotals(tokenBudget);
  // Same gate as the ＋ panel's usage row: without a known window there is
  // nothing to measure against, so the line vanishes instead of reading 0 / 0.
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
    <button
      type="button"
      onClick={onShowTokenUsage}
      aria-label={t('chat:misc.showTokenUsage', { defaultValue: 'Show token usage' })}
      title={t('chat:misc.contextTokensUsed', {
        used: formatTokenCount(usedTokens),
        total: formatTokenCount(contextWindow),
        defaultValue: 'Current context: {{used}} / {{total}} tokens',
      })}
      className="flex w-full cursor-pointer items-center gap-2.5 px-3 pb-2 text-left focus-visible:outline-none"
    >
      <span className="h-[3px] min-w-0 flex-1 overflow-hidden rounded-full bg-muted">
        <span className={`block h-full rounded-full ${fillClass}`} style={{ width: `${Math.round(ratio * 100)}%` }} />
      </span>
      <span className={`shrink-0 text-[11px] leading-none tabular-nums ${textClass}`}>
        {formatTokenCount(usedTokens)} / {formatTokenCount(contextWindow)}
      </span>
    </button>
  );
}

/** Memoized: the composer re-renders on every keystroke and these numbers only move when a turn ends. */
export default memo(ComposerUsageStatusLine);
