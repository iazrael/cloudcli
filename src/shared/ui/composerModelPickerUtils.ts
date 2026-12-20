import { DEFAULT_EFFORT_VALUE } from '@/shared/constants';
import type { ProviderModelOption } from '@/shared/types';

/** Ordered reasoning-depth tiers from weakest to strongest across all supported providers. */
export const KNOWN_DEPTH_EFFORTS = [
  DEFAULT_EFFORT_VALUE,
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const;

/** Execution-behavior modes that alter how the agent runs a turn rather than pure thinking depth. */
export const KNOWN_EXECUTION_MODES = [
  'ultra',
  'ultracode',
  'persistent',
  'thinking',
] as const;

/** Flat model lists longer than this threshold collapse older entries behind an expand button. */
export const FLAT_MODEL_COLLAPSE_THRESHOLD = 4;

/** Number of primary models kept visible on the first screen when a flat catalog is collapsed. */
export const PRIMARY_VISIBLE_MODELS = 3;

const DEPTH_ORDER_INDEX = new Map<string, number>(
  KNOWN_DEPTH_EFFORTS.map((tier, index) => [tier, index]),
);

const EXECUTION_MODE_ORDER_INDEX = new Map<string, number>(
  KNOWN_EXECUTION_MODES.map((mode, index) => [mode, index]),
);

type RawEffortEntry = NonNullable<ProviderModelOption['effort']>['values'][number];

/**
 * Strips any internal `<provider-scope>/` prefix from a raw model identifier so
 * account or gateway routing IDs never leak into user-facing labels.
 */
export function stripModelProviderPrefix(rawModel: string): string {
  if (!rawModel) {
    return '';
  }
  const slashIndex = rawModel.indexOf('/');
  return slashIndex >= 0 ? rawModel.slice(slashIndex + 1) : rawModel;
}

/**
 * Produces a compact trigger label from a resolved friendly model name,
 * dropping redundant `GPT-` prefixes when followed by a version number while
 * preserving other family names (`GLM-5.3-Flash`, `Opus`, `Claude Sonnet`).
 */
export function formatCompactModelLabel(displayLabel: string): string {
  const clean = stripModelProviderPrefix(displayLabel).trim();
  const gptMatch = clean.match(/^gpt-(\d.+)$/i);
  return gptMatch ? gptMatch[1] : clean;
}

/**
 * Splits a model's declared `effortOptions` dynamically into an ordered depth
 * segmented bar (prepended with `default`) and execution-mode toggle cards.
 */
export function partitionEffortOptions(
  effortOptions: readonly RawEffortEntry[],
  currentEffort: string,
): {
  depthOptions: RawEffortEntry[];
  modeOptions: RawEffortEntry[];
  activeMode: string | null;
} {
  if (effortOptions.length === 0) {
    return {
      depthOptions: [],
      modeOptions: [],
      activeMode: null,
    };
  }

  const knownDepths: RawEffortEntry[] = [];
  const unknownDepths: RawEffortEntry[] = [];
  const modes: RawEffortEntry[] = [];
  const seen = new Set<string>();

  for (const option of effortOptions) {
    if (!option.value || option.value === DEFAULT_EFFORT_VALUE || seen.has(option.value)) {
      continue;
    }
    seen.add(option.value);

    if (EXECUTION_MODE_ORDER_INDEX.has(option.value)) {
      modes.push(option);
    } else if (DEPTH_ORDER_INDEX.has(option.value)) {
      knownDepths.push(option);
    } else {
      unknownDepths.push(option);
    }
  }

  knownDepths.sort(
    (left, right) => (DEPTH_ORDER_INDEX.get(left.value) ?? 0) - (DEPTH_ORDER_INDEX.get(right.value) ?? 0),
  );
  modes.sort(
    (left, right) => (EXECUTION_MODE_ORDER_INDEX.get(left.value) ?? 0) - (EXECUTION_MODE_ORDER_INDEX.get(right.value) ?? 0),
  );

  const depthOptions: RawEffortEntry[] = [
    { value: DEFAULT_EFFORT_VALUE },
    ...knownDepths,
    ...unknownDepths,
  ];
  const activeMode = modes.some((item) => item.value === currentEffort) ? currentEffort : null;

  return {
    depthOptions,
    modeOptions: modes,
    activeMode,
  };
}

/**
 * Resolves a valid depth tier when the user turns off an active execution mode:
 * 1. `lastDepthEffort` if accepted by the active model's depth options;
 * 2. The active model's declared `effort.default` if it is a depth tier;
 * 3. `DEFAULT_EFFORT_VALUE` ('default').
 */
export function resolveFallbackDepthEffort({
  lastDepthEffort,
  depthOptions,
  modelDefaultEffort,
}: {
  lastDepthEffort: string | null;
  depthOptions: readonly RawEffortEntry[];
  modelDefaultEffort?: string;
}): string {
  const validDepths = new Set(depthOptions.map((item) => item.value));
  if (lastDepthEffort && validDepths.has(lastDepthEffort)) {
    return lastDepthEffort;
  }
  if (modelDefaultEffort && validDepths.has(modelDefaultEffort)) {
    return modelDefaultEffort;
  }
  return DEFAULT_EFFORT_VALUE;
}

/**
 * Slices an ungrouped model catalog for first-screen presentation while keeping
 * an active non-primary selection visible even before the user expands the rest.
 */
export function partitionFlatModelOptions(
  modelOptions: readonly ProviderModelOption[],
  selectedModelOption: ProviderModelOption | null | undefined,
  isExpanded: boolean,
): {
  visibleOptions: ProviderModelOption[];
  hiddenCount: number;
  canCollapse: boolean;
} {
  if (modelOptions.length <= FLAT_MODEL_COLLAPSE_THRESHOLD) {
    return {
      visibleOptions: [...modelOptions],
      hiddenCount: 0,
      canCollapse: false,
    };
  }

  if (isExpanded) {
    return {
      visibleOptions: [...modelOptions],
      hiddenCount: 0,
      canCollapse: true,
    };
  }

  const primary = modelOptions.slice(0, PRIMARY_VISIBLE_MODELS);
  const selectedInTail = selectedModelOption
    && !primary.includes(selectedModelOption)
    && modelOptions.includes(selectedModelOption);
  const visibleOptions = selectedInTail && selectedModelOption
    ? [...primary, selectedModelOption]
    : primary;

  return {
    visibleOptions,
    hiddenCount: modelOptions.length - visibleOptions.length,
    canCollapse: true,
  };
}
