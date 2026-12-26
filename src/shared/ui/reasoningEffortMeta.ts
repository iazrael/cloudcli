import type { TFunction } from 'i18next';

import { DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import { KNOWN_DEPTH_EFFORTS } from '@/shared/ui/composerModelPickerUtils';

const DEPTH_TIER_DEFAULTS: Record<string, string> = {
  default: 'Default',
  disabled: 'Off',
  none: 'Off',
  minimal: 'Min',
  low: 'Low',
  medium: 'Med',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

const EFFORT_MODE_TITLES: Record<string, string> = {
  ultra: 'Ultra',
  ultracode: 'Ultracode',
  persistent: 'Persistent',
  thinking: 'Thinking',
};

/** Visual palette for one reasoning-effort tier along the semantic temperature ramp. */
type EffortTierAppearance = {
  /** Mid-tone accent hex used for the filled gradient stop and slider thumb ring (readable in light & dark themes). */
  stopColor: string;
  /** Lighter lead-in hex used when this tier is the sole colored stop on the gradient fill. */
  leadColor: string;
  /** Tailwind classes for the header status badge when this tier is active. */
  badgeClass: string;
  /** Tailwind classes for the small indicator dot inside the header status badge. */
  dotClass: string;
  /** Tailwind text color class for the active tick label beneath the track. */
  activeLabelClass: string;
  /** Tailwind border color class for the subtle default-tier anchor ring on the track. */
  defaultMarkerClass: string;
};

const TIER_APPEARANCE: Record<string, EffortTierAppearance> = {
  [DEFAULT_EFFORT_VALUE]: {
    stopColor: '#64748b',
    leadColor: '#94a3b8',
    badgeClass: 'border-border/80 bg-muted/70 text-muted-foreground',
    dotClass: 'bg-muted-foreground/60',
    activeLabelClass: 'text-foreground',
    defaultMarkerClass: 'border-muted-foreground/50',
  },
  disabled: {
    stopColor: '#64748b',
    leadColor: '#94a3b8',
    badgeClass: 'border-slate-300/80 bg-slate-500/10 text-slate-700 dark:border-slate-600/60 dark:bg-slate-500/15 dark:text-slate-300',
    dotClass: 'bg-slate-500 dark:bg-slate-400',
    activeLabelClass: 'text-slate-700 dark:text-slate-300',
    defaultMarkerClass: 'border-slate-400/70',
  },
  none: {
    stopColor: '#64748b',
    leadColor: '#94a3b8',
    badgeClass: 'border-slate-300/80 bg-slate-500/10 text-slate-700 dark:border-slate-600/60 dark:bg-slate-500/15 dark:text-slate-300',
    dotClass: 'bg-slate-500 dark:bg-slate-400',
    activeLabelClass: 'text-slate-700 dark:text-slate-300',
    defaultMarkerClass: 'border-slate-400/70',
  },
  minimal: {
    stopColor: '#14b8a6',
    leadColor: '#5eead4',
    badgeClass: 'border-teal-300/70 bg-teal-500/10 text-teal-700 dark:border-teal-500/40 dark:bg-teal-500/15 dark:text-teal-300',
    dotClass: 'bg-teal-500 dark:bg-teal-400',
    activeLabelClass: 'text-teal-700 dark:text-teal-300',
    defaultMarkerClass: 'border-teal-500/65',
  },
  low: {
    stopColor: '#10b981',
    leadColor: '#34d399',
    badgeClass: 'border-emerald-300/75 bg-emerald-500/10 text-emerald-700 dark:border-emerald-500/40 dark:bg-emerald-500/15 dark:text-emerald-300',
    dotClass: 'bg-emerald-500 dark:bg-emerald-400',
    activeLabelClass: 'text-emerald-700 dark:text-emerald-300',
    defaultMarkerClass: 'border-emerald-500/65',
  },
  medium: {
    stopColor: '#3b82f6',
    leadColor: '#60a5fa',
    badgeClass: 'border-blue-300/75 bg-blue-500/10 text-blue-700 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-300',
    dotClass: 'bg-blue-500 dark:bg-blue-400',
    activeLabelClass: 'text-blue-700 dark:text-blue-300',
    defaultMarkerClass: 'border-blue-500/65',
  },
  high: {
    stopColor: '#8b5cf6',
    leadColor: '#a78bfa',
    badgeClass: 'border-violet-300/75 bg-violet-500/10 text-violet-700 dark:border-violet-500/45 dark:bg-violet-500/15 dark:text-violet-300',
    dotClass: 'bg-violet-500 dark:bg-violet-400',
    activeLabelClass: 'text-violet-700 dark:text-violet-300',
    defaultMarkerClass: 'border-violet-500/65',
  },
  xhigh: {
    stopColor: '#f59e0b',
    leadColor: '#fbbf24',
    badgeClass: 'border-amber-300/80 bg-amber-500/12 text-amber-700 dark:border-amber-500/45 dark:bg-amber-500/15 dark:text-amber-300',
    dotClass: 'bg-amber-500 dark:bg-amber-400',
    activeLabelClass: 'text-amber-700 dark:text-amber-300',
    defaultMarkerClass: 'border-amber-500/65',
  },
  max: {
    stopColor: '#f43f5e',
    leadColor: '#fb7185',
    badgeClass: 'border-rose-300/80 bg-rose-500/12 text-rose-700 dark:border-rose-500/45 dark:bg-rose-500/15 dark:text-rose-300',
    dotClass: 'bg-rose-500 dark:bg-rose-400',
    activeLabelClass: 'text-rose-700 dark:text-rose-300',
    defaultMarkerClass: 'border-rose-500/65',
  },
};

const UNKNOWN_TIER_APPEARANCE: EffortTierAppearance = {
  stopColor: '#6366f1',
  leadColor: '#818cf8',
  badgeClass: 'border-indigo-300/75 bg-indigo-500/10 text-indigo-700 dark:border-indigo-500/45 dark:bg-indigo-500/15 dark:text-indigo-300',
  dotClass: 'bg-indigo-500 dark:bg-indigo-400',
  activeLabelClass: 'text-indigo-700 dark:text-indigo-300',
  defaultMarkerClass: 'border-indigo-500/65',
};

const DEPTH_DESC_DEFAULTS: Record<string, string> = {
  default: 'Use model default reasoning',
  disabled: 'Respond directly without extra reasoning',
  none: 'Respond directly without extra reasoning',
  minimal: 'Minimal thinking for lowest latency',
  low: 'Fastest responses for simple edits',
  medium: 'Balanced speed and depth for daily coding',
  high: 'Deeper analysis for multi-file debugging',
  xhigh: 'Extended reasoning for complex architecture',
  max: 'Maximum thinking budget, highest latency',
};

const MODE_TRIGGER_SHORT_DEFAULTS: Record<string, string> = {
  ultra: 'Ultra',
  ultracode: 'Ultracode',
  persistent: 'Persist',
  thinking: 'Thinking',
};

const MODE_DESC_DEFAULTS: Record<string, string> = {
  ultra: 'Auto task delegation',
  ultracode: 'High effort with workflow orchestration',
  persistent: 'Long-running execution',
  thinking: 'Enable explicit thinking',
};

function translateChatKey(
  tChat: TFunction<'chat'>,
  key: string,
  fallback: string,
  options?: Record<string, unknown>,
): string {
  const translated = tChat(key, { defaultValue: fallback, ...options });
  return typeof translated === 'string' && translated.length > 0 && translated !== key
    ? translated
    : fallback;
}

/**
 * Shared by `ReasoningEffortControl` to map any reasoning-depth tier to its semantic
 * temperature color regardless of how many tiers a particular model exposes.
 */
export function getEffortTierAppearance(tierValue: string): EffortTierAppearance {
  return TIER_APPEARANCE[tierValue.toLowerCase()] ?? UNKNOWN_TIER_APPEARANCE;
}

/**
 * Shared by `ReasoningEffortControl` to synthesize a smooth left-to-right gradient across
 * the semantic stops traversed from index 1 up to `activeIndex`.
 */
export function buildEffortTrackGradient(
  depthValues: readonly string[],
  activeIndex: number,
): string | undefined {
  if (activeIndex <= 0) {
    return undefined;
  }

  const traversed = depthValues.slice(1, activeIndex + 1);
  if (traversed.length === 0) {
    return undefined;
  }

  if (traversed.length === 1) {
    const appearance = getEffortTierAppearance(traversed[0]);
    return `linear-gradient(90deg, ${appearance.leadColor} 0%, ${appearance.stopColor} 100%)`;
  }

  const stops = traversed.map((value, idx) => {
    const pct = Math.round((idx / (traversed.length - 1)) * 100);
    return `${getEffortTierAppearance(value).stopColor} ${pct}%`;
  });
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

/**
 * Shared by `ReasoningEffortControl` and `ComposerModelMenu` to format any
 * reasoning-depth tier into its localized short label.
 */
export function formatEffortTierLabel(
  tChat: TFunction<'chat'>,
  tierValue: string,
): string {
  if (!tierValue || tierValue === DEFAULT_EFFORT_VALUE) {
    return translateChatKey(tChat, 'composer.effortDefault', DEPTH_TIER_DEFAULTS.default);
  }
  const normalized = tierValue.toLowerCase();
  const knownDefault = DEPTH_TIER_DEFAULTS[normalized];
  if (knownDefault) {
    return translateChatKey(tChat, `composer.effortTier.${normalized}`, knownDefault);
  }
  return tierValue;
}

/**
 * Shared by `ReasoningEffortControl` (and internally by `formatEffortModeTriggerLabel` /
 * `formatAnyEffortLabel`) to format execution-mode titles (`ultra`, `ultracode`, `persistent`, `thinking`).
 */
export function formatEffortModeTitle(
  tChat: TFunction<'chat'>,
  modeValue: string,
): string {
  const fallback = EFFORT_MODE_TITLES[modeValue] ?? modeValue;
  return translateChatKey(tChat, `composer.modeTitle.${modeValue}`, fallback);
}

/**
 * Shared by `ComposerModelMenu` to format execution-mode compact badges on the composer trigger.
 */
export function formatEffortModeTriggerLabel(
  tChat: TFunction<'chat'>,
  modeValue: string,
): string {
  return MODE_TRIGGER_SHORT_DEFAULTS[modeValue] ?? formatEffortModeTitle(tChat, modeValue);
}

/**
 * Shared by `ReasoningEffortControl` to resolve the localized one-line description for an
 * execution mode card or tooltip.
 */
export function formatEffortModeDescription(
  tChat: TFunction<'chat'>,
  modeValue: string,
  catalogDescription?: string,
): string {
  const fallback = MODE_DESC_DEFAULTS[modeValue] ?? catalogDescription ?? '';
  if (!fallback) {
    return '';
  }
  return translateChatKey(tChat, `composer.modeDesc.${modeValue}`, fallback);
}

/**
 * Shared by `ReasoningEffortControl` to resolve the localized one-line description for the
 * active reasoning-depth tier, surfacing the model's declared default when `default` is active.
 */
export function formatEffortTierDescription(
  tChat: TFunction<'chat'>,
  tierValue: string,
  options?: {
    catalogDescription?: string;
    modelDefaultEffort?: string;
  },
): string {
  const normalized = tierValue.toLowerCase();
  if (normalized === DEFAULT_EFFORT_VALUE && options?.modelDefaultEffort) {
    const resolvedDefault = formatEffortTierLabel(tChat, options.modelDefaultEffort);
    return translateChatKey(
      tChat,
      'composer.effortDescDefaultWithModel',
      `Use model default reasoning (${resolvedDefault})`,
      { level: resolvedDefault },
    );
  }
  if ((KNOWN_DEPTH_EFFORTS as readonly string[]).includes(normalized)) {
    return translateChatKey(
      tChat,
      `composer.effortDesc.${normalized}`,
      options?.catalogDescription ?? DEPTH_DESC_DEFAULTS[normalized] ?? '',
    );
  }
  return options?.catalogDescription ?? '';
}

/**
 * Shared by `ExecutionTaskStrip` and `ExecutionsPanel` to format any stored effort string
 * (depth tier or execution mode) consistently across task chips.
 */
export function formatAnyEffortLabel(
  tChat: TFunction<'chat'>,
  effortValue: string,
): string {
  if (!effortValue) {
    return '';
  }
  if (effortValue in EFFORT_MODE_TITLES) {
    return formatEffortModeTitle(tChat, effortValue);
  }
  return formatEffortTierLabel(tChat, effortValue);
}
